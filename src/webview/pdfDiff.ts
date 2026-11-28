/// <reference path="./globals.d.ts" />

import {
    compareRasters,
    compareTextTokens,
    findNextDiffPage,
    fullPageRegion,
    maximumTextTokensPerPage,
    mergeTextAndRasterResults,
    nextDiffRegionIndex,
    type DiffChangeKind,
    type PageDiffResult,
    type RasterPage,
    type TextToken,
} from "./pdfDiffAlgorithm.mjs";
import {
    PageComparisonScheduler,
    type ScheduledPageComparison,
} from "./pdfDiffScheduler.mjs";
import { PageAlignment } from "./pdfDiffPageAlignment.mjs";

"use strict";

(function () {
    type OriginalDiffEnableMessage = Extract<
        AcademicExtensionToWebviewMessage,
        { type: "diff.setEnabled"; enabled: true; role: "original" }
    >;
    type EmptyModifiedDiffEnableMessage = Extract<
        AcademicExtensionToWebviewMessage,
        { type: "diff.setEnabled"; enabled: true; role: "modified"; modifiedIsEmptyRevision: true }
    >;
    type ComparableModifiedDiffEnableMessage = Extract<
        AcademicExtensionToWebviewMessage,
        { type: "diff.setEnabled"; enabled: true; role: "modified"; modifiedIsEmptyRevision: false }
    >;
    type ModifiedDiffEnableMessage = EmptyModifiedDiffEnableMessage | ComparableModifiedDiffEnableMessage;
    type DiffEnableMessage = OriginalDiffEnableMessage | ModifiedDiffEnableMessage;
    type DocumentLoadMessage = Extract<AcademicExtensionToWebviewMessage, { type: "document.load" }>;
    type DiffApplyPageMessage = Extract<AcademicExtensionToWebviewMessage, { type: "diff.applyPage" }>;
    type DiffRemovedPageRangeMessage = Extract<
        AcademicExtensionToWebviewMessage,
        { type: "diff.setRemovedPageRange" }
    >;
    type DiffNavigateMessage = Extract<AcademicExtensionToWebviewMessage, { type: "diff.navigate" }>;
    type DiffScanForChangeMessage = Extract<
        AcademicExtensionToWebviewMessage,
        { type: "diff.scanForChange" }
    >;
    type DiffRevealChangeMessage = Extract<
        AcademicExtensionToWebviewMessage,
        { type: "diff.revealChange" }
    >;
    type DiffApplyScrollMessage = Extract<AcademicExtensionToWebviewMessage, { type: "diff.applyScroll" }>;

    interface DiffScrollAnchor {
        pageNumber: number;
        pageRatio: number;
        documentRatio: number;
    }

    type DiffSideChange = AcademicPdfDiffChange;

    const maxRenderDimension = 1200;
    const maxRenderScale = 1.25;
    const maximumCachedPageResults = 64;
    const maximumConcurrentPageComparisons = 2;
    const eagerComparisonPageLimit = 16;
    const maximumQueuedPages = eagerComparisonPageLimit;
    const comparisonPrefetchRadius = 3;
    const pdfjsAdapter = window.academicPdfJsAdapter;
    const { post } = window.academicExtensionMessages;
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
    let originalIsEmptyRevision = false;
    let originalLoadingTask: PdfJsLoadingTask | null = null;
    let originalDocument: PdfJsDocument | null = null;
    let comparisonGeneration = 0;
    let navigationGeneration = 0;
    let scanGeneration = 0;
    const pageResults = new Map<number, { changes: DiffSideChange[]; counterpartChanges?: DiffSideChange[] }>();
    const pendingPages = new Map<number, Promise<PageDiffResult | undefined>>();
    const activePageTasks = new Set<Promise<PageDiffResult | undefined>>();
    let alignment: PageAlignment | undefined;
    let scrollPages: PageAlignment["pages"] | undefined;
    const comparisonText = new Map<PdfJsPage, Promise<PdfJsTextContent>>();
    const removedPageRanges: { fromPage: number; toPage: number }[] = [];
    let selectedChange: { pageNumber: number; index: number } | null = null;
    let selectedMarkers: HTMLElement[] = [];
    let statusElement: HTMLElement | null = null;
    let scanFeedbackTimer: number | undefined;
    let scrollSyncFrame: number | null = null;
    let comparisonScheduleFrame: number | null = null;
    let comparisonReapplyCacheRequest: boolean = false;
    let pageComparisonApplyFrame: number | null = null;
    let applyOnlyMissingRequest: boolean | null = null;
    let comparisonDrainFrame: number | null = null;
    let remoteScrollReleaseFrame: number | null = null;
    let applyingRemoteScroll = false;
    let lastSentScrollAnchor: DiffScrollAnchor | null = null;
    let scrollRequest = 0;
    let alignmentRequested = false;
    let alignmentUnavailable = false;
    let resumeScroll: (() => void) | undefined;
    let textMetricsContext: CanvasRenderingContext2D | null | undefined;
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
        window.academicExtensionMessages.subscribe(message => {
            if (message.type === "document.load") {
                handleDocumentLoad(message);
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
                const generation = comparisonGeneration;
                if (!message.data.byteLength) {
                    alignmentUnavailable = true;
                    resumeScroll?.();
                    return;
                }
                void loadOriginalForAlignment(message.data).then(() => {
                    if (generation === comparisonGeneration) {
                        resumeScroll?.();
                    }
                }).catch(() => {
                    if (loadId === latestDocumentLoadId && generation === comparisonGeneration) {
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
                if (config.diffRole === "modified") {
                    resetPageResults();
                    requestScheduledComparisonPages();
                } else {
                    requestApplyComparisonPages(false);
                }
            });
            eventBus.on("pagerendered", (event: { pageNumber: number }) => {
                if (config.diffRole === "modified") {
                    schedulePage(event.pageNumber);
                } else {
                    applyPageResult(event.pageNumber);
                }
            });
            eventBus.on("pagechanging", (event: { pageNumber: number }) => {
                navigationGeneration += 1;
                scanGeneration += 1;
                clearSelectedChange();
                updateStatus();
                if (config.diffRole === "modified") {
                    schedulePage(event.pageNumber);
                } else {
                    applyPageResult(event.pageNumber);
                }
            });
        });
    }, { once: true });

    function handleDocumentLoad(message: DocumentLoadMessage): void {
        if (message.loadId <= latestDocumentLoadId) {
            return;
        }
        latestDocumentLoadId = message.loadId;
        comparisonGeneration += 1;
        void disposeOriginalDocument();
        scrollPages = undefined;
        alignmentRequested = false;
        alignmentUnavailable = false;
        resumeScroll = undefined;
        documentState = "loading";
        pendingDiffEnable = null;
        pageScheduler.invalidate();
        navigationGeneration += 1;
        scanGeneration += 1;
        modifiedDocumentReady = false;
        lastSentScrollAnchor = null;
        if (config.diffRole === "modified" || !enabled) {
            resetPageResults();
        } else {
            clearOverlays();
        }
        if (message.isEmptyRevision) {
            clearOverlays();
        }
    }

    async function enableDiff(message: DiffEnableMessage): Promise<void> {
        if (message.sessionId < currentSessionId) {
            return;
        }
        currentSessionId = message.sessionId;
        pendingDiffEnable = null;
        const currentComparisonGeneration = ++comparisonGeneration;
        pageScheduler.invalidate();
        navigationGeneration += 1;
        scanGeneration += 1;
        enabled = true;
        alignmentUnavailable = false;
        resetPageResults();
        if (message.role === "original") {
            if (message.allPagesChanged) {
                removedPageRanges.push({ fromPage: 1, toPage: Number.MAX_SAFE_INTEGER });
                requestApplyComparisonPages(false);
            }
            return;
        }

        originalIsEmptyRevision = !message.modifiedIsEmptyRevision && message.originalIsEmptyRevision;
        scrollPages = undefined;
        await disposeOriginalDocument();
        if (!enabled || comparisonGeneration !== currentComparisonGeneration) {
            return;
        }

        if (message.modifiedIsEmptyRevision) {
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
        if (originalIsEmptyRevision) {
            requestScheduledComparisonPages();
            return;
        }

        try {
            await loadOriginalForAlignment(message.originalData);
            if (!enabled || comparisonGeneration !== currentComparisonGeneration) {
                return;
            }
            resumeScroll?.();
            requestScheduledComparisonPages();
        } catch (error) {
            if (comparisonGeneration !== currentComparisonGeneration) {
                return;
            }
            failComparison(error);
        }
    }

    async function loadOriginalForAlignment(data: ArrayBuffer): Promise<void> {
        const modified = window.PDFViewerApplication.pdfDocument!;
        const task = pdfjsLib.getDocument({
            data: new Uint8Array(data), isEvalSupported: false, useWorkerFetch: false,
            cMapUrl: config.cMapUrl, cMapPacked: true, iccUrl: config.iccUrl,
            standardFontDataUrl: config.standardFontDataUrl, wasmUrl: config.wasmUrl
        });
        originalLoadingTask = task;
        const original = await task.promise;
        if (originalLoadingTask !== task) {
            return;
        }
        originalDocument = original;
        alignment = new PageAlignment(
            { original: original.numPages, modified: modified.numPages },
            async (side, page) => pageSignature(await (side === "original" ? original : modified).getPage(page)),
            (fromPage, toPage) => {
                if (enabled) {
                    post({ type: "diff.removedPageRange", sessionId: currentSessionId, fromPage, toPage });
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
        pendingDiffEnable = null;
        comparisonGeneration += 1;
        pageScheduler.invalidate();
        navigationGeneration += 1;
        scanGeneration += 1;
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
        post({ type: "diff.failed", sessionId: currentSessionId });
    }

    async function disposeOriginalDocument(): Promise<void> {
        alignment?.stop();
        alignment = undefined;
        comparisonText.clear();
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
        clearSelectedChange();
        clearOverlays();
        if (comparisonScheduleFrame !== null) {
            window.cancelAnimationFrame(comparisonScheduleFrame);
            comparisonScheduleFrame = null;
        }
        comparisonReapplyCacheRequest = false;
        if (pageComparisonApplyFrame !== null) {
            window.cancelAnimationFrame(pageComparisonApplyFrame);
            pageComparisonApplyFrame = null;
        }
        applyOnlyMissingRequest = null;
        if (comparisonDrainFrame !== null) {
            window.cancelAnimationFrame(comparisonDrainFrame);
            comparisonDrainFrame = null;
        }
        updateStatus();
    }

    function requestScheduledComparisonPages(reapplyCached = true): void {
        comparisonReapplyCacheRequest = comparisonReapplyCacheRequest || reapplyCached;
        if (comparisonScheduleFrame !== null) {
            return;
        }
        comparisonScheduleFrame = window.requestAnimationFrame(() => {
            comparisonScheduleFrame = null;
            const requestReapplyCached = comparisonReapplyCacheRequest;
            comparisonReapplyCacheRequest = false;
            scheduleComparisonPages(requestReapplyCached);
        });
    }

    function requestApplyComparisonPages(onlyMissing: boolean): void {
        applyOnlyMissingRequest = applyOnlyMissingRequest === null
            ? onlyMissing
            : applyOnlyMissingRequest && onlyMissing;
        if (pageComparisonApplyFrame !== null) {
            return;
        }
        pageComparisonApplyFrame = window.requestAnimationFrame(() => {
            pageComparisonApplyFrame = null;
            const requestOnlyMissing = applyOnlyMissingRequest ?? false;
            applyOnlyMissingRequest = null;
            applyComparisonPages(requestOnlyMissing);
        });
    }

    function scheduleComparisonPages(reapplyCached = true): void {
        const viewer = pdfjsAdapter.getViewer();
        if (!viewer) {
            return;
        }
        const range = comparisonPageRange(viewer);
        if (!range) {
            return;
        }

        for (let index = range.firstIndex; index <= range.lastIndex; index += 1) {
            const pageView = viewer.getPageView(index);
            if (pageView) {
                schedulePage(pageView.id, reapplyCached);
            }
        }
    }

    function comparisonPageRange(viewer: PdfJsViewer): { firstIndex: number; lastIndex: number } | null {
        if (viewer.pagesCount < 1) {
            return null;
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
        return { firstIndex, lastIndex };
    }

    function applyComparisonPages(onlyMissing = false): void {
        const viewer = pdfjsAdapter.getViewer();
        if (!viewer) {
            return;
        }
        const range = comparisonPageRange(viewer);
        if (!range) {
            return;
        }

        for (let index = range.firstIndex; index <= range.lastIndex; index += 1) {
            const pageView = viewer.getPageView(index);
            if (!pageView
                || (onlyMissing && (pageDiffLayers.get(pageView.id)?.isConnected ?? false))) {
                continue;
            }
            applyPageResult(pageView.id);
        }
    }

    function schedulePage(pageNumber: number, reapplyCached = true): void {
        if (!enabled || !modifiedDocumentReady || (!originalDocument && !originalIsEmptyRevision)) {
            return;
        }

        const cached = pageResults.get(pageNumber);
        if (cached !== undefined) {
            if (!reapplyCached) {
                return;
            }
            pageResults.delete(pageNumber);
            pageResults.set(pageNumber, cached);
            const counterpart = cached.counterpartChanges;
            const originalPage = alignment?.pages.modified[pageNumber];
            if (counterpart !== undefined && originalPage && originalPage > 0) {
                post({
                    type: "diff.pageResult",
                    sessionId: currentSessionId,
                    pageNumber: originalPage,
                    originalChanges: counterpart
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
        if (comparisonDrainFrame !== null || pageScheduler.queuedCount === 0) {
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
                || !pageScheduler.isCurrent(scheduled.generation)
                || (!originalDocument && !originalIsEmptyRevision)) {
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
            rememberPageResult(pageNumber, sideChanges(result, "modified"), originalChanges);
            applyPageResult(pageNumber);
            if (originalPage && originalPage > 0) {
                post({ type: "diff.pageResult", sessionId: currentSessionId, pageNumber: originalPage, originalChanges });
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
        if (originalIsEmptyRevision || (originalPageNumber !== undefined && originalPageNumber < 0)) {
            return pageChangeResult("insert");
        }
        if (!originalDocument || !originalPageNumber) {
            throw new Error("The original PDF is not loaded.");
        }
        const [originalPage, modifiedPage] = await Promise.all([
            originalDocument.getPage(originalPageNumber),
            modifiedDocument.getPage(pageNumber)
        ]);
        const originalViewport = originalPage.getViewport({ scale: 1 });
        const modifiedViewport = modifiedPage.getViewport({ scale: 1 });
        if (Math.abs(originalViewport.width - modifiedViewport.width) > 0.5
            || Math.abs(originalViewport.height - modifiedViewport.height) > 0.5) {
            return pageChangeResult("replace");
        }

        const largestDimension = Math.max(modifiedViewport.width, modifiedViewport.height);
        const scale = Math.min(maxRenderScale, maxRenderDimension / largestDimension);
        const textResult = await comparePageText(originalPage, modifiedPage, scale);
        const [originalRaster, modifiedRaster] = await Promise.all([
            renderPage(originalPage, scale),
            renderPage(modifiedPage, scale)
        ]);
        const rasterResult = compareRasters(originalRaster, modifiedRaster);
        return textResult
            ? mergeTextAndRasterResults(textResult, rasterResult)
            : rasterResult;
    }

    function pageChangeResult(kind: DiffChangeKind): PageDiffResult {
        const region = fullPageRegion();
        const originalRegions = kind === "insert" ? [] : [region];
        const modifiedRegions = kind === "delete" ? [] : [region];
        return {
            changes: [{
                id: "page-1",
                kind,
                originalRegions,
                modifiedRegions,
                strategy: "page"
            }],
            originalRegions,
            modifiedRegions,
            strategy: "page"
        };
    }

    function rememberPageResult(
        pageNumber: number,
        changes: DiffSideChange[],
        counterpartChanges?: DiffSideChange[]
    ): void {
        pageResults.delete(pageNumber);
        pageResults.set(pageNumber, { changes, counterpartChanges });
        while (pageResults.size > maximumCachedPageResults) {
            const oldestPage = pageResults.keys().next().value;
            if (oldestPage === undefined) {
                return;
            }
            pageResults.delete(oldestPage);
        }
    }

    function sideChanges(
        result: PageDiffResult,
        side: "original" | "modified"
    ): DiffSideChange[] {
        return result.changes
            .map(change => ({
                regions: side === "original" ? change.originalRegions : change.modifiedRegions
            }))
            .filter(change => change.regions.length > 0);
    }

    function readerHasBufferedPage(page: PdfJsPage): boolean {
        const viewer = window.PDFViewerApplication.pdfViewer;
        const view = viewer.getPageView(page.pageNumber - 1);
        return !!view && view.pdfPage === page && viewer.getCachedPageViews().has(view);
    }

    async function renderPage(page: PdfJsPage, scale: number): Promise<RasterPage> {
        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.ceil(viewport.width));
        const height = Math.max(1, Math.ceil(viewport.height));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        try {
            const context = canvas.getContext("2d", { willReadFrequently: true });
            if (!context) {
                throw new Error("Could not create a canvas for PDF comparison.");
            }
            const annotations = readerHasBufferedPage(page)
                ? await page.getAnnotations({ intent: "display" }).catch(() => undefined) : undefined;
            await page.render({
                canvasContext: context,
                viewport,
                // Share the reader's decoded images when no separate annotation appearances need painting.
                annotationMode: annotations?.every(annotation => annotation.subtype === "Link")
                    ? pdfjsLib.AnnotationMode.ENABLE_FORMS : pdfjsLib.AnnotationMode.ENABLE,
                background: "rgb(255, 255, 255)"
            }).promise;
            return { width, height, pixels: context.getImageData(0, 0, width, height).data };
        } finally {
            canvas.width = canvas.height = 0;
            if (!readerHasBufferedPage(page)) {
                page.cleanup();
            }
        }
    }

    function getComparisonText(page: PdfJsPage): Promise<PdfJsTextContent> {
        let text = comparisonText.get(page);
        if (!text) {
            text = page.getTextContent();
            comparisonText.set(page, text);
            if (comparisonText.size > 32) {
                comparisonText.delete(comparisonText.keys().next().value!);
            }
        }
        return text;
    }

    async function pageSignature(page: PdfJsPage): Promise<string> {
        const viewport = page.getViewport({ scale: 1 });
        const content = await getComparisonText(page).catch(() => null);
        let hash = 2166136261;
        let textLength = 0, bodyLength = 0;
        let bodyTop = viewport.height, bodyBottom = 0;
        const folios: { x: number; y: number; width: number; height: number }[] = [];
        for (const item of content?.items ?? []) {
            const value = item.str?.replace(/\s+/gu, "") ?? "";
            if (!value) {
                continue;
            }
            if (item.transform) {
                const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
                if (y >= viewport.height * 0.12 && y <= viewport.height * 0.88) {
                    bodyLength += value.length;
                    bodyTop = Math.min(bodyTop, y);
                    bodyBottom = Math.max(bodyBottom, y);
                } else if (/^\d+$/.test(value)) {
                    // Exclude printed page numbers from both the text and the thumbnail.
                    folios.push({ x, y, width: (item.width ?? 0) * viewport.userUnit,
                        height: Math.hypot(item.transform[2], item.transform[3]) * viewport.userUnit });
                    continue;
                }
            }
            textLength += value.length;
            for (let i = 0; i < value.length; i++) {
                hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
            }
        }
        // A running title alone cannot distinguish a sequence of figure pages.
        if (bodyLength >= 32 && bodyBottom - bodyTop >= viewport.height * 0.03) {
            return `text:${textLength}:${hash}`;
        }
        const scale = 48 / Math.max(viewport.width, viewport.height);
        const raster = await renderPage(page, scale);
        for (const { x, y, width, height } of folios) {
            const left = Math.max(0, Math.floor(x * scale) - 1);
            const right = Math.min(raster.width, Math.ceil((x + width) * scale) + 1);
            if (right <= left) {
                continue;
            }
            const bottom = Math.min(raster.height, Math.ceil((y + height * 0.3) * scale) + 1);
            for (let row = Math.max(0, Math.floor((y - height) * scale) - 1); row < bottom; row++) {
                raster.pixels.fill(255, (row * raster.width + left) * 4, (row * raster.width + right) * 4);
            }
        }
        for (const channel of raster.pixels) {
            hash = Math.imul(hash ^ channel, 16777619);
        }
        return `image:${raster.width}:${raster.height}:${hash}`;
    }

    async function comparePageText(
        originalPage: PdfJsPage,
        modifiedPage: PdfJsPage,
        scale: number
    ): Promise<PageDiffResult | null> {
        try {
            const [originalContent, modifiedContent] = await Promise.all([
                getComparisonText(originalPage),
                getComparisonText(modifiedPage)
            ]);
            const originalViewport = originalPage.getViewport({ scale });
            const modifiedViewport = modifiedPage.getViewport({ scale });
            const originalTokens = collectTextTokens(originalContent, originalViewport);
            if (!originalTokens) {
                return null;
            }
            const modifiedTokens = collectTextTokens(modifiedContent, modifiedViewport);
            if (!modifiedTokens) {
                return null;
            }
            return compareTextTokens(
                originalTokens,
                modifiedTokens,
                originalViewport.width,
                originalViewport.height,
                modifiedViewport.width,
                modifiedViewport.height
            );
        } catch (error) {
            console.warn("Could not compare PDF text. Falling back to page rendering.", error);
            return null;
        }
    }

    function collectTextTokens(content: PdfJsTextContent, viewport: PdfJsViewport): TextToken[] | null {
        const tokens: TextToken[] = [];
        for (const item of content.items) {
            if (typeof item.str !== "string" || !item.str.trim() || !Array.isArray(item.transform)) {
                continue;
            }

            const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
            const itemWidth = Math.abs(Number(item.width) * viewport.scale);
            const fontHeight = Math.max(1, Math.hypot(transform[2], transform[3]));
            const style = item.fontName ? content.styles?.[item.fontName] : undefined;
            const ascentRatio = style?.ascent
                ?? (style?.descent !== undefined ? 1 + style.descent : 0.8);
            const fallbackTop = -fontHeight * ascentRatio;
            const fallbackBottom = fallbackTop + fontHeight;
            const context = getTextMetricsContext();
            const fontFamily = style?.fontFamily?.trim();
            if (context && fontFamily) {
                context.font = `${fontHeight}px ${fontFamily}`;
            }
            const measuredWidth = context && fontFamily
                ? context.measureText(item.str).width
                : 0;
            const matches = item.str.matchAll(/\S+/gu);
            for (const match of matches) {
                if (tokens.length >= maximumTextTokensPerPage) {
                    return null;
                }
                const start = match.index;
                const end = start + match[0].length;
                let leftRatio = start / item.str.length;
                let rightRatio = end / item.str.length;
                let topOffset = fallbackTop;
                let bottomOffset = fallbackBottom;
                if (context && measuredWidth > 0) {
                    const prefixWidth = context.measureText(item.str.slice(0, start)).width;
                    const tokenMetrics = context.measureText(match[0]);
                    const inkLeft = prefixWidth - tokenMetrics.actualBoundingBoxLeft;
                    const inkRight = prefixWidth + tokenMetrics.actualBoundingBoxRight;
                    if (Number.isFinite(inkLeft) && Number.isFinite(inkRight) && inkRight > inkLeft) {
                        leftRatio = inkLeft / measuredWidth;
                        rightRatio = inkRight / measuredWidth;
                    } else if (tokenMetrics.width > 0) {
                        leftRatio = prefixWidth / measuredWidth;
                        rightRatio = (prefixWidth + tokenMetrics.width) / measuredWidth;
                    }
                    const inkTop = -tokenMetrics.actualBoundingBoxAscent;
                    const inkBottom = tokenMetrics.actualBoundingBoxDescent;
                    if (Number.isFinite(inkTop) && Number.isFinite(inkBottom) && inkBottom > inkTop) {
                        topOffset = inkTop;
                        bottomOffset = inkBottom;
                    }
                }
                const left = transform[4] + itemWidth * leftRatio;
                const right = transform[4] + itemWidth * rightRatio;
                const top = transform[5] + topOffset;
                const bottom = transform[5] + bottomOffset;
                tokens.push({
                    text: match[0].normalize(),
                    left: Math.min(left, right),
                    top: Math.min(top, bottom),
                    right: Math.max(left, right),
                    bottom: Math.max(top, bottom),
                    changedPixels: 1
                });
            }
        }
        return tokens;
    }

    function getTextMetricsContext(): CanvasRenderingContext2D | null {
        if (textMetricsContext === undefined) {
            textMetricsContext = document.createElement("canvas").getContext("2d");
        }
        return textMetricsContext;
    }

    function applyForwardedPage(message: DiffApplyPageMessage): void {
        if (config.diffRole !== "original" || message.sessionId !== currentSessionId) {
            return;
        }
        rememberPageResult(message.pageNumber, message.changes);
        applyPageResult(message.pageNumber);
    }

    function applyRemovedPageRange(message: DiffRemovedPageRangeMessage): void {
        if (config.diffRole !== "original" || message.sessionId !== currentSessionId) {
            return;
        }
        removedPageRanges.push({
            fromPage: message.fromPage,
            toPage: message.toPage
        });
        requestApplyComparisonPages(false);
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

    function changesForPage(pageNumber: number): DiffSideChange[] | undefined {
        if (removedPageRanges.some(range => pageNumber >= range.fromPage && pageNumber <= range.toPage)) {
            return [{
                regions: [fullPageRegion()]
            }];
        }
        return pageResults.get(pageNumber)?.changes;
    }

    function navigateChange(message: DiffNavigateMessage): void {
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
        const localIndex = nextDiffRegionIndex(changes?.length ?? 0, selectedIndex, message.direction);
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
            post({
                type: "diff.navigationRequest",
                sessionId: currentSessionId,
                requestId,
                role: "original",
                direction: message.direction,
                startPage: unresolvedPage
            });
            return;
        }

        scheduleScanFeedback();
        void scanForChange({
            sessionId: currentSessionId,
            requestId,
            role: "modified",
            direction: message.direction,
            startPage
        }, false);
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

    function scanForForwardedChange(message: DiffScanForChangeMessage): void {
        if (config.diffRole !== "modified" || message.sessionId !== currentSessionId) {
            return;
        }
        updateStatus();
        void scanForChange(message, true);
    }

    async function scanForChange(
        request: Omit<DiffScanForChangeMessage, "type">,
        forwardResult: boolean
    ): Promise<void> {
        const currentScanGeneration = ++scanGeneration;
        if (originalLoadingTask && !originalDocument) {
            await originalLoadingTask.promise.catch(() => undefined);
        }
        const modifiedDocument = window.PDFViewerApplication.pdfDocument;
        const lastPage = request.role === "original"
            ? originalDocument?.numPages ?? 0
            : modifiedDocument?.numPages ?? 0;
        const target = await findNextDiffPage(
            request.startPage,
            lastPage,
            request.direction,
            async pageNumber => {
                const modifiedPage = request.role === "original"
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
                    || (!forwardResult && navigationGeneration !== request.requestId)) {
                    return undefined;
                }
                return request.role === "original"
                    ? result.originalChanges
                    : result.modifiedChanges;
            }
        );
        const current = isCurrentScan(request.sessionId, currentScanGeneration);
        if (!target || !current) {
            const exhausted = target === null && current && lastPage > 0;
            const status = exhausted ? (request.direction === "next" ? "noNext" : "noPrevious") : "idle";
            if (forwardResult) {
                post({ type: "diff.scanStatus", sessionId: request.sessionId, requestId: request.requestId, status });
            } else if (current && navigationGeneration === request.requestId) {
                updateStatus(status);
            }
            return;
        }
        if (forwardResult) {
            post({
                type: "diff.navigationResult",
                sessionId: request.sessionId,
                requestId: request.requestId,
                role: request.role,
                pageNumber: target.pageNumber,
                index: target.index,
                changes: target.regions
            });
        } else {
            revealChange(target.pageNumber, target.index, target.regions);
        }
    }

    async function ensurePageComparison(
        pageNumber: number,
        sessionId: number,
        currentScanGeneration: number
    ): Promise<{
        originalChanges: DiffSideChange[];
        modifiedChanges: DiffSideChange[];
    } | undefined> {
        if (!modifiedDocumentReady || (!originalDocument && !originalIsEmptyRevision)) {
            return undefined;
        }
        pageScheduler.removeQueued(pageNumber);
        while (isCurrentScan(sessionId, currentScanGeneration)) {
            const cached = cachedComparison(pageNumber);
            if (cached) {
                return cached;
            }
            const pending = pendingPages.get(pageNumber);
            if (pending) {
                await pending;
                return isCurrentScan(sessionId, currentScanGeneration) ? cachedComparison(pageNumber) : undefined;
            }
            const scheduled = pageScheduler.startImmediately(pageNumber);
            if (scheduled) {
                const result = await startPageComparison(scheduled);
                return result ? cachedComparison(pageNumber) : undefined;
            }
            if (!activePageTasks.size) {
                break;
            }
            await Promise.race(activePageTasks);
        }
        return undefined;
    }

    function cachedComparison(
        pageNumber: number
    ): { originalChanges: DiffSideChange[]; modifiedChanges: DiffSideChange[] } | undefined {
        const cached = pageResults.get(pageNumber);
        return cached?.counterpartChanges !== undefined
            ? { originalChanges: cached.counterpartChanges, modifiedChanges: cached.changes }
            : undefined;
    }

    function isCurrentScan(sessionId: number, currentScanGeneration: number): boolean {
        return enabled
            && currentSessionId === sessionId
            && scanGeneration === currentScanGeneration;
    }

    function applyForwardedNavigation(message: DiffRevealChangeMessage): void {
        if (config.diffRole !== "original"
            || message.sessionId !== currentSessionId
            || message.requestId !== navigationGeneration) {
            return;
        }
        rememberPageResult(message.pageNumber, message.changes);
        revealChange(message.pageNumber, message.index, message.changes);
    }

    function revealChange(pageNumber: number, index: number, changes: DiffSideChange[]): void {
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
                post({ type: "diff.focus", loadId: latestDocumentLoadId });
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
            if (config.diffRole === "modified") {
                requestScheduledComparisonPages(false);
            } else if (config.diffRole === "original") {
                requestApplyComparisonPages(true);
            }
            if (applyingRemoteScroll || documentState !== "ready") {
                return;
            }
            const anchor = readScrollAnchor();
            if (!anchor || isSameScrollAnchor(anchor, lastSentScrollAnchor)) {
                return;
            }
            lastSentScrollAnchor = anchor;
            withScrollPage("modified", anchor.pageNumber, pageNumber => {
                post({ type: "diff.scroll", loadId: latestDocumentLoadId, ...anchor, pageNumber });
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

    function applySynchronizedScroll(message: DiffApplyScrollMessage): void {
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
                post({ type: "diff.requestAlignment", loadId: latestDocumentLoadId });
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

    function scrollToAnchor(message: DiffApplyScrollMessage, pageNumber: number): void {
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

    function applyOverlay(pageNumber: number, changes: DiffSideChange[]): void {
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
