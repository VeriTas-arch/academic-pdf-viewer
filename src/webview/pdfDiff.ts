import { config, pdfjsAdapter } from "./pdfjsAdapter.js";
import type { DiffScanRequest, ExtensionMessage, PdfDiffChange } from "../shared/protocol.js";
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
import { DiffScrollSync } from "./pdfDiffScrollSync.mjs";

(function () {
    interface CachedPageChanges {
        changes: PdfDiffChange[];
        originalChanges?: PdfDiffChange[];
    }

    type DiffEnableMessage = Extract<ExtensionMessage<"diff.setEnabled">, { enabled: true }>;

    const { diffRole } = config;
    if (!diffRole) {
        return;
    }

    const maximumCachedPageResults = 64;
    const maximumConcurrentPageComparisons = 2;
    const eagerComparisonPageLimit = 16;
    const comparisonPrefetchRadius = 3;
    const pageScheduler = new PageComparisonScheduler(
        maximumConcurrentPageComparisons,
        eagerComparisonPageLimit
    );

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
    const pageResults = new Map<number, CachedPageChanges>();
    const pendingPages = new Map<number, Promise<CachedPageChanges | undefined>>();
    // Superseded comparisons still occupy a slot until they finish.
    const activePageTasks = new Set<Promise<CachedPageChanges | undefined>>();
    let alignment: PageAlignment | undefined;
    let scrollPages: PageAlignment["pages"] | undefined;
    let pageComparator = new PdfPageComparator();
    const removedPageRanges: { fromPage: number; toPage: number }[] = [];
    let selectedChange: { pageNumber: number; index: number } | null = null;
    let statusElement: HTMLElement | null = null;
    let scanFeedbackTimer: number | undefined;
    let visiblePagesFrame: number | null = null;
    let repaintCachedPages = false;
    let comparisonDrainFrame: number | null = null;
    let scrollSync: DiffScrollSync;
    let scrollRequest = 0;
    let alignmentRequested = false;
    let alignmentUnavailable = false;
    let resumeScroll: (() => void) | undefined;
    const pageDiffLayers = new Map<number, HTMLElement>();

    window.addEventListener("academic-pdf-viewer-ready", () => {
        initializeStatus();
        const { eventBus, pdfViewer } = window.PDFViewerApplication;
        scrollSync = new DiffScrollSync(pdfViewer, withScrollPage, () => queueVisiblePages(false));
        eventBus.on("scalechanging", () => {
            scrollRequest += 1;
            resumeScroll = undefined;
            // Wheel zoom finishes adjusting the pointer anchor after PDF.js dispatches this event.
            queueMicrotask(() => scrollSync.rememberPosition());
        });
        const focus = () => {
            if (latestDocumentLoadId) {
                vscodeApi.postMessage({ type: "diff.focus", loadId: latestDocumentLoadId });
            }
        };
        window.addEventListener("focus", focus);
        window.addEventListener("pointerdown", focus, true);
        window.addEventListener("pagehide", () => {
            scrollSync.reset();
            disableDiff(currentSessionId);
        }, { once: true });
        window.addEventListener("academic-pdf-document-loaded", ({ detail }) => {
            if (detail.loadId === latestDocumentLoadId) {
                documentState = detail.available ? "ready" : "unavailable";
                scrollSync.reset(detail.available ? detail.loadId : undefined);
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
            } else if (message.type === "diff.scanForChange" && diffRole === "modified"
                && message.sessionId === currentSessionId) {
                navigationGeneration += 1;
                updateStatus();
                void scanForChange(message, "original");
            } else if (message.type === "diff.revealChange") {
                applyForwardedNavigation(message);
            } else if (message.type === "diff.scanStatus" && diffRole === "original"
                && message.sessionId === currentSessionId && message.requestId === navigationGeneration) {
                updateStatus(message.status);
            } else if (message.type === "diff.applyScroll") {
                scrollSync.apply(message);
            } else if (message.type === "diff.alignmentSource" && diffRole === "modified"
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

        eventBus.on("pagesinit", () => {
            modifiedDocumentReady = diffRole === "modified";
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
            clearSelectedChange();
            updateStatus();
            updatePage(event.pageNumber);
        });
    }, { once: true });

    function invalidateComparisons(): void {
        pendingDiffEnable = null;
        pageScheduler.invalidate();
        navigationGeneration += 1;
    }

    function resetDiffForLoad(loadId: number): void {
        if (loadId <= latestDocumentLoadId) {
            return;
        }
        latestDocumentLoadId = loadId;
        invalidateComparisons();
        void disposeOriginalDocument();
        scrollPages = undefined;
        resetScrollAlignment();
        documentState = "loading";
        modifiedDocumentReady = false;
        scrollSync.reset();
        if (diffRole === "modified" || !enabled) {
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
        resetScrollAlignment();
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
        if (!enabled) {
            return;
        }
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
        if (!enabled) {
            return;
        }
        if (diffRole === "original") {
            if (repaint || !pageDiffLayers.get(pageNumber)?.isConnected) {
                applyPageResult(pageNumber);
            }
            return;
        }
        if (!modifiedDocumentReady || (!originalDocument && !originalIsMissingRevision)) {
            return;
        }

        const cached = repaint ? getRecentEntry(pageResults, pageNumber) : pageResults.get(pageNumber);
        if (cached) {
            if (repaint) {
                publishPageResult(pageNumber, cached);
            }
        } else if (!pendingPages.has(pageNumber)) {
            pageScheduler.enqueue(pageNumber);
            requestDrainPageQueue();
        }
    }

    function updateVisiblePages(repaint: boolean): void {
        const viewer = window.PDFViewerApplication.pdfViewer;
        let firstIndex = 0;
        let lastIndex = viewer.pagesCount - 1;
        if (viewer.pagesCount > eagerComparisonPageLimit) {
            const currentIndex = Math.min(lastIndex, Math.max(0, viewer.currentPageNumber - 1));
            firstIndex = Math.max(0, currentIndex - comparisonPrefetchRadius);
            lastIndex = Math.min(lastIndex, currentIndex + comparisonPrefetchRadius);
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

    function requestDrainPageQueue(): void {
        if (comparisonDrainFrame !== null || pageScheduler.queuedCount === 0 || pageScheduler.atCapacity) {
            return;
        }
        comparisonDrainFrame = window.requestAnimationFrame(() => {
            comparisonDrainFrame = null;
            for (let scheduled = pageScheduler.startNext(); scheduled; scheduled = pageScheduler.startNext()) {
                startPageComparison(scheduled);
            }
        });
    }

    function startPageComparison(scheduled: ScheduledPageComparison): Promise<CachedPageChanges | undefined> {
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
    ): Promise<CachedPageChanges | undefined> {
        try {
            const originalPage = await alignment?.resolve("modified", pageNumber);
            if (!enabled || !pageScheduler.isCurrent(currentGeneration)) {
                return undefined;
            }
            const result = await computePageDiff(pageNumber, originalPage);
            if (!enabled || !pageScheduler.isCurrent(currentGeneration)) {
                return undefined;
            }
            const page = { changes: sideChanges(result, "modified"), originalChanges: sideChanges(result, "original") };
            setRecentEntry(pageResults, pageNumber, page, maximumCachedPageResults);
            publishPageResult(pageNumber, page);
            return page;
        } catch (error) {
            if (pageScheduler.isCurrent(currentGeneration)) {
                failComparison(error);
            }
            return undefined;
        }
    }

    function publishPageResult(pageNumber: number, { originalChanges }: CachedPageChanges): void {
        applyPageResult(pageNumber);
        const originalPage = alignment?.pages.modified[pageNumber];
        if (originalChanges && originalPage && originalPage > 0) {
            vscodeApi.postMessage({ type: "diff.pageResult", sessionId: currentSessionId, pageNumber: originalPage, originalChanges });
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
        if (diffRole !== "original" || message.sessionId !== currentSessionId) {
            return;
        }
        setRecentEntry(pageResults, message.pageNumber, { changes: message.changes }, maximumCachedPageResults);
        applyPageResult(message.pageNumber);
    }

    function applyRemovedPageRange(message: ExtensionMessage<"diff.setRemovedPageRange">): void {
        if (diffRole !== "original" || message.sessionId !== currentSessionId) {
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
        if (!enabled || message.sessionId !== currentSessionId) {
            return;
        }
        const viewer = window.PDFViewerApplication.pdfViewer;
        const requestId = ++navigationGeneration;
        updateStatus();

        const { direction } = message;
        const step = direction === "next" ? 1 : -1;
        let startPage = viewer.currentPageNumber;
        while (startPage >= 1 && startPage <= viewer.pagesCount) {
            const changes = changesForPage(startPage);
            if (!changes) {
                break;
            }
            const selected = selectedChange?.pageNumber === startPage ? selectedChange.index : undefined;
            const index = nextDiffChangeIndex(changes.length, selected, direction);
            if (index !== undefined) {
                revealChange(startPage, index, changes);
                return;
            }
            startPage += step;
        }
        if (startPage < 1 || startPage > viewer.pagesCount) {
            updateStatus(direction === "next" ? "noNext" : "noPrevious");
            return;
        }

        scanFeedbackTimer = window.setTimeout(() => updateStatus("searching"), 180);
        const request = { sessionId: currentSessionId, requestId, direction, startPage };
        if (diffRole === "original") {
            vscodeApi.postMessage({ type: "diff.navigationRequest", ...request });
        } else {
            void scanForChange(request, "modified");
        }
    }

    async function scanForChange(
        request: DiffScanRequest,
        requestingSide: AcademicDiffRole
    ): Promise<void> {
        const generation = navigationGeneration;
        const isCurrent = () => enabled && request.sessionId === currentSessionId && generation === navigationGeneration;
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
                        if (isCurrent()) {
                            failComparison(error);
                        }
                        return undefined;
                    })
                    : pageNumber;
                if (!modifiedPage || !isCurrent()) {
                    return undefined;
                }
                if (modifiedPage < 0) {
                    return [{ regions: [fullPageRegion()] }];
                }
                const result = await ensurePageComparison(modifiedPage, isCurrent);
                if (!result || !isCurrent()) {
                    return undefined;
                }
                return requestingSide === "original"
                    ? result.originalChanges
                    : result.changes;
            }
        );
        const current = isCurrent();
        if (!target || !current) {
            const exhausted = target === null && current && lastPage > 0;
            const status = exhausted ? (request.direction === "next" ? "noNext" : "noPrevious") : "idle";
            if (requestingSide === "original") {
                vscodeApi.postMessage({ type: "diff.scanStatus", sessionId: request.sessionId, requestId: request.requestId, status });
            } else if (current) {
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
        isCurrent: () => boolean
    ): Promise<CachedPageChanges | undefined> {
        if (!modifiedDocumentReady || (!originalDocument && !originalIsMissingRevision)) {
            return undefined;
        }
        pageScheduler.removeQueued(pageNumber);
        while (isCurrent()) {
            const result = pageResults.get(pageNumber) ?? pendingPages.get(pageNumber);
            if (result) {
                return result;
            }
            const scheduled = pageScheduler.startImmediately(pageNumber);
            if (scheduled) {
                return startPageComparison(scheduled);
            }
            await Promise.race(activePageTasks);
        }
        return undefined;
    }

    function applyForwardedNavigation(message: ExtensionMessage<"diff.revealChange">): void {
        if (diffRole !== "original"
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
        const selection = { pageNumber, index };
        selectedChange = selection;
        updateStatus();
        applyPageResult(pageNumber);
        // Only explicit navigation should move the viewport, never a highlight repaint after zoom.
        window.requestAnimationFrame(() => {
            if (selectedChange === selection) {
                pageDiffLayers.get(pageNumber)?.querySelector<HTMLElement>(".academicPdfDiffRegion--selected")
                    ?.scrollIntoView({ block: "center", inline: "center" });
            }
        });
    }

    function clearSelectedChange(): void {
        if (selectedChange) {
            pageDiffLayers.get(selectedChange.pageNumber)?.querySelectorAll(".academicPdfDiffRegion--selected")
                .forEach(marker => marker.classList.remove("academicPdfDiffRegion--selected"));
            selectedChange = null;
        }
    }

    function initializeStatus(): void {
        const toolbar = document.getElementById("toolbarViewerLeft");
        if (!toolbar) {
            return;
        }

        statusElement = document.createElement("span");
        statusElement.className = `academicPdfDiffStatus academicPdfDiffStatus--${diffRole}`;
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

    function updateStatus(status: "idle" | "searching" | "noNext" | "noPrevious" = "idle"): void {
        window.clearTimeout(scanFeedbackTimer);
        if (!statusElement) {
            return;
        }
        statusElement.classList.toggle("academicPdfDiffStatus--enabled", enabled);
        const label = config.diffLabel
            ?? (diffRole === "original" ? "Original" : "Modified");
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

    function resetScrollAlignment(): void {
        scrollRequest += 1;
        alignmentRequested = false;
        alignmentUnavailable = false;
        resumeScroll = undefined;
    }

    function withScrollPage(side: AcademicDiffRole, page: number, apply: (page: number) => void): void {
        const id = ++scrollRequest;
        resumeScroll = undefined;
        const mapped = diffRole === "modified" ? scrollPages?.[side][page] : undefined;
        if (diffRole !== "modified" || mapped !== undefined || alignmentUnavailable) {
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

    function applyOverlay(pageNumber: number, changes: PdfDiffChange[]): void {
        const pageElement = window.PDFViewerApplication.pdfViewer?.getPageView(pageNumber - 1)?.div;
        if (!pageElement) {
            return;
        }
        pageDiffLayers.get(pageNumber)?.remove();
        pageDiffLayers.delete(pageNumber);
        if (!enabled || changes.length === 0) {
            return;
        }

        const layer = document.createElement("div");
        layer.className = "academicPdfDiffLayer";
        layer.setAttribute("aria-hidden", "true");
        for (const [index, change] of changes.entries()) {
            for (const region of change.regions) {
                const marker = document.createElement("div");
                marker.className = `academicPdfDiffRegion academicPdfDiffRegion--${diffRole}`;
                marker.dataset.pageNumber = String(pageNumber);
                marker.dataset.changeIndex = String(index);
                if (selectedChange?.pageNumber === pageNumber && selectedChange.index === index) {
                    marker.classList.add("academicPdfDiffRegion--selected");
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
    }
}());
