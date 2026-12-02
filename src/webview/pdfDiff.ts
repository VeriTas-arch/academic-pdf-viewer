/// <reference path="./globals.d.ts" />

import type { DiffScanRequest, DiffScrollAnchor, ExtensionMessage, PdfDiffChange } from "../shared/protocol.js";
import { subscribe, vscodeApi } from "./extensionMessages.js";
import { getRecentEntry, setRecentEntry } from "./recentEntries.mjs";
import {
    findNextDiffPage,
    fullPageRegion,
    pageChangeResult,
    nextDiffChangeIndex,
    type PageDiffResult,
} from "./pdfDiffAlgorithm.mjs";
import {
    PageComparisonScheduler,
    type ScheduledPageComparison,
} from "./pdfDiffScheduler.mjs";
import { PdfPageComparator } from "./pdfDiffPageComparison.mjs";
import { PageAlignment } from "./pdfDiffPageAlignment.mjs";

(function () {
    interface CachedPageChanges {
        changes: PdfDiffChange[];
        originalChanges?: PdfDiffChange[];
    }

    type DiffEnableMessage = Extract<ExtensionMessage<"diff.setEnabled">, { enabled: true }>;

    const maximumCachedPageResults = 64;
    const maximumConcurrentPageComparisons = 2;
    const eagerComparisonPageLimit = 16;
    const maximumQueuedPages = eagerComparisonPageLimit;
    const comparisonPrefetchRadius = 3;
    const pdfjsAdapter = window.academicPdfJsAdapter;
    const pageScheduler = new PageComparisonScheduler(
        maximumConcurrentPageComparisons,
        maximumQueuedPages
    );

    const config = window.academicViewerConfiguration;
    let enabled = false;
    let latestDocumentLoadId = 0;
    let documentState: "loading" | "ready" | "unavailable" = "loading";
    let pendingDiffEnable: DiffEnableMessage | null = null;
    let currentSessionId = 0;
    let modifiedDocumentReady = false;
    let originalIsMissingRevision = false;
    let originalLoadingTask: PdfJsLoadingTask | null = null;
    let originalDocument: PdfJsDocument | null = null;
    let navigationGeneration = 0;
    let scanGeneration = 0;
    const pageResults = new Map<number, CachedPageChanges>();
    const pendingPages = new Map<number, Promise<PageDiffResult | undefined>>();
    const activePageTasks = new Set<Promise<PageDiffResult | undefined>>();
    let alignment: PageAlignment | undefined;
    let scrollPages: PageAlignment["pages"] | undefined;
    let pageComparator = new PdfPageComparator();
    const removedPageRanges: { fromPage: number; toPage: number }[] = [];
    let selectedChange: { pageNumber: number; index: number } | null = null;
    let selectedMarkers: HTMLElement[] = [];
    let statusElement: HTMLElement | null = null;
    let scanFeedbackTimer: number | undefined;
    let scrollSyncFrame: number | null = null;
    let visiblePagesFrame: number | null = null;
    let repaintCachedPages = false;
    let comparisonDrainFrame: number | null = null;
    let remoteScrollReleaseFrame: number | null = null;
    let applyingRemoteScroll = false;
    let lastSentScrollAnchor: DiffScrollAnchor | null = null;
    let scrollRequest = 0;
    let alignmentRequested = false;
    let alignmentUnavailable = false;
    let resumeScroll: (() => void) | undefined;
    const pageDiffLayers = new Map<number, HTMLElement>();

    window.addEventListener("load", () => {
        initializeStatus();
        window.addEventListener("pagehide", () => disableDiff(currentSessionId), { once: true });
        window.addEventListener("academic-pdf-document-loaded", event => {
            const detail = (event as CustomEvent<{ loadId: number; available: boolean }>).detail;
            if (detail.loadId === latestDocumentLoadId) {
                documentState = detail.available ? "ready" : "unavailable";
                lastSentScrollAnchor = null;
                if (pendingDiffEnable) {
                    const message = pendingDiffEnable;
                    pendingDiffEnable = null;
                    void enableDiff(message);
                }
            }
        });
        subscribe(message => {
            if (message.type === "document.load") {
                resetDiffForLoad(message.loadId);
            } else if (message.type === "diff.setEnabled" && message.enabled) {
                void enableDiff(message);
            } else if (message.type === "diff.setEnabled") {
                disableDiff(message.sessionId);
            } else if (message.type === "diff.applyPage") {
                applyForwardedPage(message);
            } else if (message.type === "diff.setRemovedPageRange") {
                applyRemovedPageRange(message);
            } else if (message.type === "diff.navigate") {
                navigateChange(message);
            } else if (message.type === "diff.scanForChange") {
                scanForForwardedChange(message);
            } else if (message.type === "diff.revealChange") {
                applyForwardedNavigation(message);
            } else if (message.type === "diff.scanStatus" && config.diffRole === "original"
                && message.sessionId === currentSessionId && message.requestId === navigationGeneration) {
                updateStatus(message.status);
            } else if (message.type === "diff.applyScroll") {
                applySynchronizedScroll(message);
            } else if (message.type === "diff.alignmentSource" && config.diffRole === "modified"
                && message.loadId === latestDocumentLoadId && !enabled && alignmentRequested) {
                const loadId = latestDocumentLoadId;
                const generation = pageScheduler.currentGeneration;
                if (!message.data.byteLength) {
                    alignmentUnavailable = true;
                    resumeScroll?.();
                    return;
                }
                void loadOriginalForAlignment(message.data).then(() => {
                    if (pageScheduler.isCurrent(generation)) {
                        resumeScroll?.();
                    }
                }).catch(() => {
                    if (loadId === latestDocumentLoadId && pageScheduler.isCurrent(generation)) {
                        alignmentUnavailable = true;
                        resumeScroll?.();
                        void disposeOriginalDocument();
                    }
                });
            }
        });

        window.PDFViewerApplication.initializedPromise.then(() => {
            initializeScrollSync();
            const eventBus = window.PDFViewerApplication.eventBus;
            eventBus.on("pagesinit", () => {
                modifiedDocumentReady = config.diffRole === "modified";
                if (modifiedDocumentReady) {
                    resetPageResults();
                }
                queueVisiblePages();
            });
            eventBus.on("pagerendered", (event: { pageNumber: number }) => {
                updatePage(event.pageNumber);
            });
            eventBus.on("pagechanging", (event: { pageNumber: number }) => {
                navigationGeneration += 1;
                scanGeneration += 1;
                clearSelectedChange();
                updateStatus();
                updatePage(event.pageNumber);
            });
        });
    }, { once: true });

    function invalidateComparisons(): void {
        pendingDiffEnable = null;
        pageScheduler.invalidate();
        navigationGeneration += 1;
        scanGeneration += 1;
    }

    function resetDiffForLoad(loadId: number): void {
        if (loadId <= latestDocumentLoadId) {
            return;
        }
        latestDocumentLoadId = loadId;
        invalidateComparisons();
        void disposeOriginalDocument();
        scrollPages = undefined;
        alignmentRequested = false;
        alignmentUnavailable = false;
        resumeScroll = undefined;
        documentState = "loading";
        modifiedDocumentReady = false;
        lastSentScrollAnchor = null;
        if (config.diffRole === "modified" || !enabled) {
            resetPageResults();
        } else {
            clearOverlays();
        }
    }

    async function enableDiff(message: DiffEnableMessage): Promise<void> {
        if (message.sessionId < currentSessionId) {
            return;
        }
        currentSessionId = message.sessionId;
        invalidateComparisons();
        const generation = pageScheduler.currentGeneration;
        enabled = true;
        alignmentUnavailable = false;
        resetPageResults();
        if (message.role === "original") {
            if (message.allPagesChanged) {
                removedPageRanges.push({ fromPage: 1, toPage: Number.MAX_SAFE_INTEGER });
                queueVisiblePages();
            }
            return;
        }

        originalIsMissingRevision = !message.modifiedIsMissingRevision && message.originalIsMissingRevision;
        scrollPages = undefined;
        await disposeOriginalDocument();
        if (!enabled || !pageScheduler.isCurrent(generation)) {
            return;
        }

        if (message.modifiedIsMissingRevision) {
            return;
        }
        // A restored diff can arrive before PDF.js has configured the main document's Worker.
        if (documentState === "loading") {
            pendingDiffEnable = message;
            return;
        }
        if (documentState === "unavailable") {
            failComparison(new Error("The modified PDF could not be opened."));
            return;
        }
        if (originalIsMissingRevision) {
            queueVisiblePages();
            return;
        }

        try {
            await loadOriginalForAlignment(message.originalData);
            if (!enabled || !pageScheduler.isCurrent(generation)) {
                return;
            }
            resumeScroll?.();
            queueVisiblePages();
        } catch (error) {
            if (!pageScheduler.isCurrent(generation)) {
                return;
            }
            failComparison(error);
        }
    }

    async function loadOriginalForAlignment(data: ArrayBuffer): Promise<void> {
        const modified = window.PDFViewerApplication.pdfDocument!;
        const task = pdfjsLib.getDocument({ ...pdfjsAdapter.documentOptions, data: new Uint8Array(data) });
        originalLoadingTask = task;
        const original = await task.promise;
        if (originalLoadingTask !== task) {
            return;
        }
        originalDocument = original;
        const comparator = pageComparator;
        alignment = new PageAlignment(
            { original: original.numPages, modified: modified.numPages },
            async (side, page) => comparator.signature(await (side === "original" ? original : modified).getPage(page)),
            (fromPage, toPage) => {
                if (enabled) {
                    vscodeApi.postMessage({ type: "diff.removedPageRange", sessionId: currentSessionId, fromPage, toPage });
                }
            }
        );
        scrollPages = alignment.pages;
    }

    function disableDiff(sessionId: number): void {
        if (sessionId < currentSessionId) {
            return;
        }
        currentSessionId = sessionId;
        invalidateComparisons();
        enabled = false;
        alignmentRequested = false;
        alignmentUnavailable = false;
        resumeScroll = undefined;
        resetPageResults();
        void disposeOriginalDocument();
    }

    function failComparison(error: unknown): void {
        console.error("Could not compare PDF revisions.", error);
        disableDiff(currentSessionId);
        vscodeApi.postMessage({ type: "diff.failed", sessionId: currentSessionId });
    }

    async function disposeOriginalDocument(): Promise<void> {
        alignment?.stop();
        alignment = undefined;
        pageComparator = new PdfPageComparator();
        const loadingTask = originalLoadingTask;
        originalLoadingTask = null;
        originalDocument = null;
        if (loadingTask) {
            try {
                await loadingTask.destroy();
            } catch (error) {
                console.error("Could not close the original PDF revision.", error);
            }
        }
    }

    function resetPageResults(): void {
        pageResults.clear();
        pendingPages.clear();
        removedPageRanges.length = 0;
        selectedChange = null;
        clearOverlays();
        if (visiblePagesFrame !== null) {
            window.cancelAnimationFrame(visiblePagesFrame);
            visiblePagesFrame = null;
        }
        repaintCachedPages = false;
        if (comparisonDrainFrame !== null) {
            window.cancelAnimationFrame(comparisonDrainFrame);
            comparisonDrainFrame = null;
        }
        updateStatus();
    }

    function queueVisiblePages(repaint = true): void {
        repaintCachedPages ||= repaint;
        if (visiblePagesFrame !== null) {
            return;
        }
        visiblePagesFrame = requestAnimationFrame(() => {
            visiblePagesFrame = null;
            const repaint = repaintCachedPages;
            repaintCachedPages = false;
            updateVisiblePages(repaint);
        });
    }

    function updatePage(pageNumber: number, repaint = true): void {
        if (config.diffRole === "modified") {
            schedulePage(pageNumber, repaint);
        } else if (repaint || !pageDiffLayers.get(pageNumber)?.isConnected) {
            applyPageResult(pageNumber);
        }
    }

    function updateVisiblePages(repaint: boolean): void {
        const viewer = pdfjsAdapter.getViewer();
        if (!viewer || viewer.pagesCount < 1) {
            return;
        }
        const currentIndex = Math.min(
            viewer.pagesCount - 1,
            Math.max(0, viewer.currentPageNumber - 1)
        );
        let firstIndex = viewer.pagesCount <= eagerComparisonPageLimit
            ? 0
            : Math.max(0, currentIndex - comparisonPrefetchRadius);
        let lastIndex = viewer.pagesCount <= eagerComparisonPageLimit
            ? viewer.pagesCount - 1
            : Math.min(viewer.pagesCount - 1, currentIndex + comparisonPrefetchRadius);

        if (viewer.pagesCount > eagerComparisonPageLimit) {
            const containerRect = viewer.container.getBoundingClientRect();
            for (let index = currentIndex - 1; index >= 0; index -= 1) {
                const pageView = viewer.getPageView(index);
                if (!pageView || pageView.div.getBoundingClientRect().bottom <= containerRect.top) {
                    break;
                }
                firstIndex = Math.min(firstIndex, index);
            }
            for (let index = currentIndex + 1; index < viewer.pagesCount; index += 1) {
                const pageView = viewer.getPageView(index);
                if (!pageView || pageView.div.getBoundingClientRect().top >= containerRect.bottom) {
                    break;
                }
                lastIndex = Math.max(lastIndex, index);
            }
        }
        for (let index = firstIndex; index <= lastIndex; index += 1) {
            const pageView = viewer.getPageView(index);
            if (pageView) {
                updatePage(pageView.id, repaint);
            }
        }
    }

    function schedulePage(pageNumber: number, reapplyCached = true): void {
        if (!enabled || !modifiedDocumentReady || (!originalDocument && !originalIsMissingRevision)) {
            return;
        }

        const cached = reapplyCached ? getRecentEntry(pageResults, pageNumber) : pageResults.get(pageNumber);
        if (cached !== undefined) {
            if (!reapplyCached) {
                return;
            }
            const { originalChanges } = cached;
            const originalPage = alignment?.pages.modified[pageNumber];
            if (originalChanges !== undefined && originalPage && originalPage > 0) {
                vscodeApi.postMessage({
                    type: "diff.pageResult",
                    sessionId: currentSessionId,
                    pageNumber: originalPage,
                    originalChanges
                });
            }
            applyPageResult(pageNumber);
            return;
        }
        if (pendingPages.has(pageNumber)) {
            return;
        }

        pageScheduler.enqueue(pageNumber);
        requestDrainPageQueue();
    }

    function requestDrainPageQueue(): void {
        if (comparisonDrainFrame !== null || pageScheduler.queuedCount === 0 || pageScheduler.atCapacity) {
            return;
        }
        comparisonDrainFrame = window.requestAnimationFrame(() => {
            comparisonDrainFrame = null;
            drainPageQueue();
        });
    }

    function drainPageQueue(): void {
        for (let scheduled = pageScheduler.startNext(); scheduled; scheduled = pageScheduler.startNext()) {
            if (!enabled
                || !modifiedDocumentReady
                || (!originalDocument && !originalIsMissingRevision)) {
                pageScheduler.complete();
                continue;
            }

            startPageComparison(scheduled);
        }
    }

    function startPageComparison(scheduled: ScheduledPageComparison): Promise<PageDiffResult | undefined> {
        const { pageNumber, generation } = scheduled;
        const task = computeAndApplyPage(pageNumber, generation);
        pendingPages.set(pageNumber, task);
        activePageTasks.add(task);
        void task.finally(() => {
            pageScheduler.complete();
            activePageTasks.delete(task);
            if (pendingPages.get(pageNumber) === task) {
                pendingPages.delete(pageNumber);
            }
            requestDrainPageQueue();
        });
        return task;
    }

    async function computeAndApplyPage(
        pageNumber: number,
        currentGeneration: number
    ): Promise<PageDiffResult | undefined> {
        try {
            const originalPage = await alignment?.resolve("modified", pageNumber);
            if (!enabled || !pageScheduler.isCurrent(currentGeneration)) {
                return undefined;
            }
            const result = await computePageDiff(pageNumber, originalPage);
            if (!enabled || !pageScheduler.isCurrent(currentGeneration)) {
                return undefined;
            }
            const originalChanges = sideChanges(result, "original");
            setRecentEntry(pageResults, pageNumber, { changes: sideChanges(result, "modified"), originalChanges }, maximumCachedPageResults);
            applyPageResult(pageNumber);
            if (originalPage && originalPage > 0) {
                vscodeApi.postMessage({ type: "diff.pageResult", sessionId: currentSessionId, pageNumber: originalPage, originalChanges });
            }
            return result;
        } catch (error) {
            if (pageScheduler.isCurrent(currentGeneration)) {
                failComparison(error);
            }
            return undefined;
        }
    }

    async function computePageDiff(pageNumber: number, originalPageNumber?: number): Promise<PageDiffResult> {
        const modifiedDocument = window.PDFViewerApplication.pdfDocument;
        if (!modifiedDocument) {
            throw new Error("The modified PDF is not loaded.");
        }
        if (originalIsMissingRevision || (originalPageNumber !== undefined && originalPageNumber < 0)) {
            return pageChangeResult("insert");
        }
        if (!originalDocument || !originalPageNumber) {
            throw new Error("The original PDF is not loaded.");
        }
        const comparator = pageComparator;
        const [originalPage, modifiedPage] = await Promise.all([
            originalDocument.getPage(originalPageNumber),
            modifiedDocument.getPage(pageNumber)
        ]);
        return comparator.compare(originalPage, modifiedPage);
    }

    function sideChanges(
        result: PageDiffResult,
        side: "original" | "modified"
    ): PdfDiffChange[] {
        return result.changes
            .map(change => ({
                regions: side === "original" ? change.originalRegions : change.modifiedRegions
            }))
            .filter(change => change.regions.length > 0);
    }

    function applyForwardedPage(message: ExtensionMessage<"diff.applyPage">): void {
        if (config.diffRole !== "original" || message.sessionId !== currentSessionId) {
            return;
        }
        setRecentEntry(pageResults, message.pageNumber, { changes: message.changes }, maximumCachedPageResults);
        applyPageResult(message.pageNumber);
    }

    function applyRemovedPageRange(message: ExtensionMessage<"diff.setRemovedPageRange">): void {
        if (config.diffRole !== "original" || message.sessionId !== currentSessionId) {
            return;
        }
        removedPageRanges.push({
            fromPage: message.fromPage,
            toPage: message.toPage
        });
        queueVisiblePages();
    }

    function applyPageResult(pageNumber: number): void {
        const changes = changesForPage(pageNumber);
        if (changes !== undefined) {
            applyOverlay(pageNumber, changes);
        }
        if (selectedChange?.pageNumber === pageNumber) {
            const selectedIndex = selectedChange.index;
            window.requestAnimationFrame(() => {
                if (selectedChange?.pageNumber !== pageNumber
                    || selectedChange.index !== selectedIndex) {
                    return;
                }
                const selectedIndexKey = String(selectedIndex);
                if (selectedMarkers.length > 0
                    && selectedMarkers[0].dataset.pageNumber === String(pageNumber)
                    && selectedMarkers[0].dataset.changeIndex === selectedIndexKey) {
                    selectedMarkers[0].scrollIntoView({ block: "center", inline: "center" });
                    return;
                }
                const pageView = window.PDFViewerApplication.pdfViewer?.getPageView(pageNumber - 1);
                const marker = pageView?.div.querySelector<HTMLElement>(
                    `.academicPdfDiffRegion[data-change-index="${selectedIndexKey}"]`
                );
                marker?.scrollIntoView({ block: "center", inline: "center" });
            });
        }
    }

    function changesForPage(pageNumber: number): PdfDiffChange[] | undefined {
        if (removedPageRanges.some(range => pageNumber >= range.fromPage && pageNumber <= range.toPage)) {
            return [{
                regions: [fullPageRegion()]
            }];
        }
        return pageResults.get(pageNumber)?.changes;
    }

    function navigateChange(message: ExtensionMessage<"diff.navigate">): void {
        if (!enabled || message.sessionId !== currentSessionId || !config.diffRole) {
            return;
        }
        const viewer = window.PDFViewerApplication.pdfViewer;
        const pageNumber = viewer?.currentPageNumber;
        if (!viewer || typeof pageNumber !== "number") {
            return;
        }

        const requestId = ++navigationGeneration;
        scanGeneration += 1;
        updateStatus();
        const changes = changesForPage(pageNumber);
        const selectedIndex = selectedChange?.pageNumber === pageNumber
            ? selectedChange.index
            : undefined;
        const localIndex = nextDiffChangeIndex(changes?.length ?? 0, selectedIndex, message.direction);
        if (localIndex !== undefined && changes) {
            revealChange(pageNumber, localIndex, changes);
            return;
        }

        const step = message.direction === "next" ? 1 : -1;
        const startPage = changes === undefined ? pageNumber : pageNumber + step;
        if (config.diffRole === "original") {
            const unresolvedPage = navigateKnownOriginalPages(startPage, message.direction);
            if (unresolvedPage === undefined) {
                return;
            }
            if (unresolvedPage === null) {
                updateStatus(message.direction === "next" ? "noNext" : "noPrevious");
                return;
            }
            scheduleScanFeedback();
            vscodeApi.postMessage({
                type: "diff.navigationRequest",
                sessionId: currentSessionId,
                requestId,
                direction: message.direction,
                startPage: unresolvedPage
            });
            return;
        }

        scheduleScanFeedback();
        void scanForChange({
            sessionId: currentSessionId,
            requestId,
            direction: message.direction,
            startPage
        }, "modified");
    }

    function navigateKnownOriginalPages(
        startPage: number,
        direction: "next" | "previous"
    ): number | null | undefined {
        const viewer = window.PDFViewerApplication.pdfViewer;
        const step = direction === "next" ? 1 : -1;
        for (let pageNumber = startPage;
            pageNumber >= 1 && pageNumber <= viewer.pagesCount;
            pageNumber += step) {
            const changes = changesForPage(pageNumber);
            if (changes === undefined) {
                return pageNumber;
            }
            if (changes.length > 0) {
                revealChange(
                    pageNumber,
                    direction === "next" ? 0 : changes.length - 1,
                    changes
                );
                return undefined;
            }
        }
        return null;
    }

    function scanForForwardedChange(message: ExtensionMessage<"diff.scanForChange">): void {
        if (config.diffRole !== "modified" || message.sessionId !== currentSessionId) {
            return;
        }
        updateStatus();
        void scanForChange(message, "original");
    }

    async function scanForChange(
        request: DiffScanRequest,
        requestingSide: AcademicDiffRole
    ): Promise<void> {
        const currentScanGeneration = ++scanGeneration;
        if (originalLoadingTask && !originalDocument) {
            await originalLoadingTask.promise.catch(() => undefined);
        }
        const modifiedDocument = window.PDFViewerApplication.pdfDocument;
        const lastPage = requestingSide === "original"
            ? originalDocument?.numPages ?? 0
            : modifiedDocument?.numPages ?? 0;
        const target = await findNextDiffPage(
            request.startPage,
            lastPage,
            request.direction,
            async pageNumber => {
                const modifiedPage = requestingSide === "original"
                    ? await alignment?.resolve("original", pageNumber).catch(error => {
                        if (isCurrentScan(request.sessionId, currentScanGeneration)) {
                            failComparison(error);
                        }
                        return undefined;
                    })
                    : pageNumber;
                if (!modifiedPage || !isCurrentScan(request.sessionId, currentScanGeneration)) {
                    return undefined;
                }
                if (modifiedPage < 0) {
                    return [{ regions: [fullPageRegion()] }];
                }
                const result = await ensurePageComparison(
                    modifiedPage,
                    request.sessionId,
                    currentScanGeneration
                );
                if (!result
                    || !isCurrentScan(request.sessionId, currentScanGeneration)
                    || (requestingSide === "modified" && navigationGeneration !== request.requestId)) {
                    return undefined;
                }
                return requestingSide === "original"
                    ? result.originalChanges
                    : result.changes;
            }
        );
        const current = isCurrentScan(request.sessionId, currentScanGeneration);
        if (!target || !current) {
            const exhausted = target === null && current && lastPage > 0;
            const status = exhausted ? (request.direction === "next" ? "noNext" : "noPrevious") : "idle";
            if (requestingSide === "original") {
                vscodeApi.postMessage({ type: "diff.scanStatus", sessionId: request.sessionId, requestId: request.requestId, status });
            } else if (current && navigationGeneration === request.requestId) {
                updateStatus(status);
            }
            return;
        }
        if (requestingSide === "original") {
            vscodeApi.postMessage({
                type: "diff.navigationResult",
                sessionId: request.sessionId,
                requestId: request.requestId,
                pageNumber: target.pageNumber,
                index: target.index,
                changes: target.changes
            });
        } else {
            revealChange(target.pageNumber, target.index, target.changes);
        }
    }

    async function ensurePageComparison(
        pageNumber: number,
        sessionId: number,
        currentScanGeneration: number
    ): Promise<CachedPageChanges | undefined> {
        if (!modifiedDocumentReady || (!originalDocument && !originalIsMissingRevision)) {
            return undefined;
        }
        const completedChanges = () => {
            const cached = pageResults.get(pageNumber);
            return cached?.originalChanges !== undefined ? cached : undefined;
        };
        pageScheduler.removeQueued(pageNumber);
        while (isCurrentScan(sessionId, currentScanGeneration)) {
            const cached = completedChanges();
            if (cached) {
                return cached;
            }
            const pending = pendingPages.get(pageNumber);
            if (pending) {
                await pending;
                return isCurrentScan(sessionId, currentScanGeneration) ? completedChanges() : undefined;
            }
            const scheduled = pageScheduler.startImmediately(pageNumber);
            if (scheduled) {
                const result = await startPageComparison(scheduled);
                return result ? completedChanges() : undefined;
            }
            if (!activePageTasks.size) {
                break;
            }
            await Promise.race(activePageTasks);
        }
        return undefined;
    }

    function isCurrentScan(sessionId: number, currentScanGeneration: number): boolean {
        return enabled
            && currentSessionId === sessionId
            && scanGeneration === currentScanGeneration;
    }

    function applyForwardedNavigation(message: ExtensionMessage<"diff.revealChange">): void {
        if (config.diffRole !== "original"
            || message.sessionId !== currentSessionId
            || message.requestId !== navigationGeneration) {
            return;
        }
        setRecentEntry(pageResults, message.pageNumber, { changes: message.changes }, maximumCachedPageResults);
        revealChange(message.pageNumber, message.index, message.changes);
    }

    function revealChange(pageNumber: number, index: number, changes: PdfDiffChange[]): void {
        const viewer = window.PDFViewerApplication.pdfViewer;
        if (index < 0 || index >= changes.length || pageNumber > viewer.pagesCount) {
            return;
        }
        if (viewer.currentPageNumber !== pageNumber) {
            viewer.currentPageNumber = pageNumber;
        }
        selectedChange = { pageNumber, index };
        updateStatus();
        applyPageResult(pageNumber);
    }

    function clearSelectedChange(): void {
        selectedChange = null;
        clearSelectedMarker();
    }

    function initializeStatus(): void {
        if (!config.diffRole) {
            return;
        }
        const toolbar = document.getElementById("toolbarViewerLeft");
        if (!toolbar) {
            return;
        }

        statusElement = document.createElement("span");
        statusElement.className = `academicPdfDiffStatus academicPdfDiffStatus--${config.diffRole}`;
        statusElement.setAttribute("role", "status");
        statusElement.setAttribute("aria-live", "polite");
        const label = document.createElement("span");
        label.className = "academicPdfDiffLabel";
        const detail = document.createElement("span");
        detail.className = "academicPdfDiffDetail";
        statusElement.append(label, detail);
        toolbar.appendChild(statusElement);
        updateStatus();
    }

    function scheduleScanFeedback(): void {
        scanFeedbackTimer = window.setTimeout(() => updateStatus("searching"), 180);
    }

    function updateStatus(status: "idle" | "searching" | "noNext" | "noPrevious" = "idle"): void {
        window.clearTimeout(scanFeedbackTimer);
        if (!statusElement || !config.diffRole) {
            return;
        }
        statusElement.classList.toggle("academicPdfDiffStatus--enabled", enabled);
        const label = config.diffLabel
            ?? (config.diffRole === "original" ? "Original" : "Modified");
        const detail = status === "idle"
            ? (enabled ? "Highlights on" : "Highlights off")
            : { searching: "Searching…", noNext: "No next change", noPrevious: "No previous change" }[status];
        const title = `${label} · ${detail}`;
        if (statusElement.title === title) {
            return;
        }
        statusElement.classList.toggle("has-feedback", status !== "idle");
        statusElement.firstElementChild!.textContent = label;
        statusElement.lastElementChild!.textContent = detail;
        statusElement.title = title;
        statusElement.setAttribute("aria-label", title);
    }

    function initializeScrollSync(): void {
        if (!config.diffRole) {
            return;
        }
        const focus = () => {
            if (latestDocumentLoadId) {
                vscodeApi.postMessage({ type: "diff.focus", loadId: latestDocumentLoadId });
            }
        };
        window.addEventListener("focus", focus);
        window.addEventListener("pointerdown", focus, true);
        window.PDFViewerApplication.pdfViewer.container.addEventListener(
            "scroll",
            scheduleScrollSync,
            { passive: true }
        );
    }

    function scheduleScrollSync(): void {
        if (scrollSyncFrame !== null) {
            return;
        }
        scrollSyncFrame = window.requestAnimationFrame(() => {
            scrollSyncFrame = null;
            queueVisiblePages(false);
            if (applyingRemoteScroll || documentState !== "ready") {
                return;
            }
            const anchor = readScrollAnchor();
            if (!anchor || isSameScrollAnchor(anchor, lastSentScrollAnchor)) {
                return;
            }
            lastSentScrollAnchor = anchor;
            withScrollPage("modified", anchor.pageNumber, pageNumber => {
                vscodeApi.postMessage({ type: "diff.scroll", loadId: latestDocumentLoadId, ...anchor, pageNumber });
            });
        });
    }

    function readScrollAnchor(): DiffScrollAnchor | null {
        const viewer = window.PDFViewerApplication.pdfViewer;
        const pageCount = viewer.pagesCount;
        if (pageCount < 1) {
            return null;
        }

        const scrollTop = viewer.container.scrollTop;
        let pageNumber = Math.min(Math.max(viewer.currentPageNumber, 1), pageCount);
        let pageView = viewer.getPageView(pageNumber - 1);
        if (!pageView) {
            return null;
        }

        while (pageNumber > 1 && pageView.div.offsetTop > scrollTop + 1) {
            const previousPage = viewer.getPageView(pageNumber - 2);
            if (!previousPage) {
                break;
            }
            pageNumber -= 1;
            pageView = previousPage;
        }
        while (pageNumber < pageCount) {
            const nextPage = viewer.getPageView(pageNumber);
            if (!nextPage || nextPage.div.offsetTop > scrollTop + 1) {
                break;
            }
            pageNumber += 1;
            pageView = nextPage;
        }

        const pageHeight = pageView.div.offsetHeight;
        if (pageHeight < 1) {
            return null;
        }
        return {
            pageNumber,
            pageRatio: clampUnit((scrollTop - pageView.div.offsetTop) / pageHeight),
            documentRatio: clampUnit(
                scrollTop / Math.max(1, viewer.container.scrollHeight - viewer.container.clientHeight)
            )
        };
    }

    function isSameScrollAnchor(
        first: DiffScrollAnchor,
        second: DiffScrollAnchor | null
    ): boolean {
        return second !== null
            && first.pageNumber === second.pageNumber
            && Math.abs(first.pageRatio - second.pageRatio) < 0.0005
            && Math.abs(first.documentRatio - second.documentRatio) < 0.0005;
    }

    function applySynchronizedScroll(message: ExtensionMessage<"diff.applyScroll">): void {
        if (!config.diffRole || documentState !== "ready" || message.loadId !== latestDocumentLoadId) {
            return;
        }
        withScrollPage("original", message.pageNumber, pageNumber => scrollToAnchor(message, pageNumber));
    }

    function withScrollPage(side: AcademicDiffRole, page: number, apply: (page: number) => void): void {
        const id = ++scrollRequest;
        resumeScroll = undefined;
        const mapped = config.diffRole === "modified" ? scrollPages?.[side][page] : undefined;
        if (config.diffRole !== "modified" || mapped !== undefined || alignmentUnavailable) {
            apply(Math.abs(mapped ?? page));
            return;
        }
        if (!alignment) {
            if (!enabled && !alignmentRequested) {
                alignmentRequested = true;
                vscodeApi.postMessage({ type: "diff.requestAlignment", loadId: latestDocumentLoadId });
            }
            resumeScroll = () => {
                if (id === scrollRequest) {
                    withScrollPage(side, page, apply);
                }
            };
            return;
        }
        const current = alignment;
        void current.resolve(side, page).then(value => {
            if (id === scrollRequest && alignment === current) {
                apply(Math.abs(value ?? page));
                if (!enabled && current.complete) {
                    void disposeOriginalDocument();
                }
            }
        }).catch(error => {
            if (alignment === current && enabled) {
                failComparison(error);
            } else if (alignment === current && id === scrollRequest) {
                alignmentUnavailable = true;
                apply(page);
                void disposeOriginalDocument();
            }
        });
    }

    function scrollToAnchor(message: ExtensionMessage<"diff.applyScroll">, pageNumber: number): void {
        const viewer = window.PDFViewerApplication.pdfViewer;
        if (viewer.pagesCount < 1) {
            return;
        }

        const container = viewer.container;
        const maximumScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
        let targetScrollTop: number;
        if (pageNumber > viewer.pagesCount) {
            targetScrollTop = message.documentRatio * maximumScrollTop;
        } else {
            const pageView = viewer.getPageView(pageNumber - 1);
            if (!pageView || pageView.div.offsetHeight < 1) {
                return;
            }
            targetScrollTop = Math.min(
                maximumScrollTop,
                Math.max(
                    0,
                    pageView.div.offsetTop + message.pageRatio * pageView.div.offsetHeight
                )
            );
        }
        if (Math.abs(container.scrollTop - targetScrollTop) < 0.5) {
            return;
        }

        applyingRemoteScroll = true;
        if (remoteScrollReleaseFrame !== null) {
            window.cancelAnimationFrame(remoteScrollReleaseFrame);
        }
        container.scrollTop = targetScrollTop;
        remoteScrollReleaseFrame = window.requestAnimationFrame(() => {
            remoteScrollReleaseFrame = window.requestAnimationFrame(() => {
                applyingRemoteScroll = false;
                remoteScrollReleaseFrame = null;
            });
        });
    }

    function clampUnit(value: number): number {
        return Math.min(1, Math.max(0, value));
    }

    function applyOverlay(pageNumber: number, changes: PdfDiffChange[]): void {
        const pageView = window.PDFViewerApplication.pdfViewer?.getPageView(pageNumber - 1);
        const pageElement = pageView?.div as HTMLElement | undefined;
        if (!pageElement) {
            return;
        }
        if (selectedChange?.pageNumber === pageNumber) {
            clearSelectedMarker();
        }

        const existingLayer = pageDiffLayers.get(pageNumber);
        if (existingLayer) {
            existingLayer.remove();
        }
        pageDiffLayers.delete(pageNumber);

        if (!enabled || changes.length === 0) {
            if (selectedChange?.pageNumber === pageNumber) {
                clearSelectedMarker();
            }
            return;
        }

        const layer = document.createElement("div");
        layer.className = "academicPdfDiffLayer";
        layer.setAttribute("aria-hidden", "true");
        for (const [index, change] of changes.entries()) {
            for (const region of change.regions) {
                const marker = document.createElement("div");
                marker.className = `academicPdfDiffRegion academicPdfDiffRegion--${config.diffRole ?? "modified"}`;
                marker.dataset.pageNumber = String(pageNumber);
                marker.dataset.changeIndex = String(index);
                if (selectedChange?.pageNumber === pageNumber && selectedChange.index === index) {
                    marker.classList.add("academicPdfDiffRegion--selected");
                    selectedMarkers.push(marker);
                }
                marker.style.left = `${region.left * 100}%`;
                marker.style.top = `${region.top * 100}%`;
                marker.style.width = `${region.width * 100}%`;
                marker.style.height = `${region.height * 100}%`;
                layer.appendChild(marker);
            }
        }
        pageElement.appendChild(layer);
        pageDiffLayers.set(pageNumber, layer);
    }

    function clearOverlays(): void {
        for (const layer of pageDiffLayers.values()) {
            layer.remove();
        }
        pageDiffLayers.clear();
        clearSelectedMarker();
    }

    function clearSelectedMarker(): void {
        if (selectedMarkers.length === 0) {
            return;
        }
        for (const marker of selectedMarkers) {
            marker.classList.remove("academicPdfDiffRegion--selected");
        }
        selectedMarkers = [];
    }

}());
