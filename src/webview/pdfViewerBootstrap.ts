import { isSidebarView, PDF_RANGE_CHUNK_BYTES, type ExtensionMessage, type ExtensionToWebviewMessage } from "../shared/protocol.js";
import { subscribe, vscodeApi } from "./extensionMessages.js";
import { createPdfRangeTransport } from "./pdfRangeTransport.js";
import { clearSyncTexTarget, SyncTexForwardController } from "./synctex.js";

(function () {
    interface ViewerState {
        pageNumber: number;
        scale: number;
        scaleValue: string;
        scrollMode: number;
        spreadMode: number;
        scrollLeft: number;
        scrollTop: number;
        sidebar: AcademicSidebarState | null;
    }

    type DocumentLoadMessage = ExtensionMessage<"document.load" | "document.loadRange">;
    const openError = "Unable to open the PDF. Use PDF: Reload to try again.";
    type DocumentStartMessage = DocumentLoadMessage | ExtensionMessage<"document.loadError">;

    function configureViewerOptions(options: PdfJsViewerOptions | undefined): boolean {
        if (!options) {
            return false;
        }

        options.set("disablePreferences", true);
        options.set("defaultUrl", "");
        options.set("localeProperties", { lang: config.language });
        options.set("disableHistory", true);
        options.set("enableScripting", false);
        options.set("annotationEditorMode", pdfjsLib.AnnotationEditorType.DISABLE);
        options.set("enableComment", false);
        options.set("enableSignatureEditor", false);
        for (const name of ["cMapUrl", "iccUrl", "imageResourcesPath", "standardFontDataUrl", "wasmUrl", "workerSrc"] as const) {
            options.set(name, config[name]);
        }
        options.set("cursorToolOnLoad", 0);
        if (config.diffRole) {
            // The diff synchronizes vertically. Ordinary readers use PDF.js's per-file layout history.
            options.set("scrollModeOnLoad", 0);
            options.set("spreadModeOnLoad", 0);
        }
        options.set("sidebarViewOnLoad", 0);
        return true;
    }

    function captureViewerState(application: PdfJsApplication): ViewerState | null {
        const viewer = application.pdfViewer;
        const container = viewer?.container;
        if (!viewer || !container || !application.pdfDocument) {
            return null;
        }
        return {
            pageNumber: viewer.currentPageNumber,
            scale: viewer.currentScale,
            scaleValue: viewer.currentScaleValue,
            scrollMode: viewer.scrollMode,
            spreadMode: viewer.spreadMode,
            scrollLeft: container.scrollLeft,
            scrollTop: container.scrollTop,
            sidebar: window.academicPdfJsAdapter.getSidebarState()
        };
    }

    async function restoreViewerState(
        application: PdfJsApplication,
        state: ViewerState | null,
        isCurrentLoad: () => boolean,
    ): Promise<void> {
        const viewer = application.pdfViewer;
        const container = viewer?.container;
        if (!viewer || !container || !state || !isCurrentLoad()) {
            return;
        }

        if (!config.diffRole) {
            viewer.scrollMode = state.scrollMode;
            viewer.spreadMode = state.spreadMode;
        }
        if (state.sidebar) {
            window.academicPdfJsAdapter.restoreSidebarState(state.sidebar);
        }

        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        if (!isCurrentLoad()) {
            return;
        }
        if (state.scaleValue) {
            viewer.currentScaleValue = state.scaleValue;
        } else if (Number.isFinite(state.scale) && state.scale > 0) {
            viewer.currentScaleValue = String(state.scale);
        }
        if (Number.isInteger(state.pageNumber)) {
            viewer.currentPageNumber = Math.min(state.pageNumber, viewer.pagesCount);
        }
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        if (isCurrentLoad()) {
            container.scrollLeft = state.scrollLeft;
            container.scrollTop = state.scrollTop;
        }
    }

    const value = document.getElementById("pdf-preview-config")?.getAttribute("data-config");
    if (!value) {
        throw new Error("Could not load the PDF viewer configuration.");
    }
    const config = window.academicViewerConfiguration = JSON.parse(value) as AcademicViewerConfiguration;
    const firstPageMeasure = "Academic PDF Viewer: first page";
    const pdfjsAdapter = window.academicPdfJsAdapter;
    const releaseUnopenedRange = (message: DocumentStartMessage | null | undefined): void => {
        if (message?.type === "document.loadRange") {
            vscodeApi.postMessage({ type: "document.rangeClose", loadId: message.loadId });
        }
    };
    let handleHostMessage: ((message: ExtensionToWebviewMessage) => void) | undefined;
    let earlyLoad: DocumentStartMessage | undefined;
    const lifetime = new AbortController();
    subscribe(message => {
        if (lifetime.signal.aborted) {
            if (message.type === "document.loadRange") {
                releaseUnopenedRange(message);
            }
        } else if (handleHostMessage) {
            handleHostMessage(message);
        } else if (message.type === "document.load" || message.type === "document.loadRange"
            || message.type === "document.loadError") {
            if (!earlyLoad || message.loadId > earlyLoad.loadId) {
                releaseUnopenedRange(earlyLoad);
                earlyLoad = message;
            } else if (message.loadId < earlyLoad.loadId) {
                releaseUnopenedRange(message);
            }
        }
    });
    let workerBlobUrl: string | null = null;
    const prepareWorkerSource = async (): Promise<void> => {
        const localWorkerSrc = config.workerSrc;
        try {
            const response = await fetch(localWorkerSrc, { signal: lifetime.signal });
            if (!response.ok) {
                throw new Error(`Could not read the bundled PDF worker (${response.status}).`);
            }

            const source = await response.arrayBuffer();
            if (lifetime.signal.aborted) {
                return;
            }
            workerBlobUrl = URL.createObjectURL(new Blob([source], {
                type: "text/javascript"
            }));
            config.workerSrc = workerBlobUrl;
        } catch (error) {
            if (lifetime.signal.aborted) {
                return;
            }
            console.warn("Could not start the bundled PDF worker. Falling back to PDF.js's main-thread worker.", error);
            await import(localWorkerSrc);
        }
    };
    const workerSourceReady = prepareWorkerSource().catch((error: unknown) => ({ error }));
    window.addEventListener("pagehide", event => {
        if (event.persisted) {
            return;
        }
        lifetime.abort();
        releaseUnopenedRange(earlyLoad);
        earlyLoad = undefined;
        if (workerBlobUrl) {
            URL.revokeObjectURL(workerBlobUrl);
            workerBlobUrl = null;
        }
    });
    const configureOnViewerLoaded = (event: Event): void => {
        const detail = (event as CustomEvent<{ source?: Window }>).detail;
        const target = detail?.source ?? window;
        configureViewerOptions(target.PDFViewerApplicationOptions);
        if (target.PDFViewerApplication) {
            // PDF.js binds this handler at startup for Save, SaveAs actions and close.
            target.PDFViewerApplication.downloadOrSave = () => Promise.resolve();
        }
    };
    document.addEventListener("webviewerloaded", configureOnViewerLoaded, { once: true });
    try {
        if (parent.document !== document) {
            parent.document.addEventListener("webviewerloaded", configureOnViewerLoaded, { once: true });
        }
    } catch {
        // Cross-origin embedding dispatches the event on this document instead.
    }

    async function initializeViewer(): Promise<void> {
        const application = pdfjsAdapter.getApplication();
        if (!application) {
            throw new Error("PDF.js viewer application is unavailable.");
        }
        const workerFailure = await workerSourceReady;
        if (workerFailure) {
            throw workerFailure.error;
        }
        if (!configureViewerOptions(window.PDFViewerApplicationOptions)) {
            throw new Error("PDF.js viewer options are unavailable.");
        }

        let firstPageStart: number | undefined;
        let defaultSidebar: AcademicSidebarView = isSidebarView(config.defaultSidebar)
            ? config.defaultSidebar
            : "pages";

        await application.initializedPromise;
        if (lifetime.signal.aborted) {
            return;
        }

        let jumpSequence = 0;
        application.eventBus.on<{ source: PdfJsViewer; pageNumber: number; previous: number }>(
            "pagechanging", ({ source, pageNumber, previous }) => {
                const target = source.getPageView(pageNumber - 1);
                if (Math.abs(pageNumber - previous) < 2 || target?.renderingState !== 0) {
                    return;
                }
                const sequence = ++jumpSequence;
                // PDF.js scrolls after dispatching pagechanging. Start its visible-page queue in the same turn.
                queueMicrotask(() => {
                    if (sequence === jumpSequence && source.getPageView(source.currentPageNumber - 1) === target
                        && target.renderingState === 0) {
                        source.forceRendering();
                    }
                });
            }
        );
        application.eventBus.on<{ source: PdfJsViewer }>("pagesdestroy", ({ source }) => {
            for (const view of source.getCachedPageViews()) {
                view.destroy();
            }
        });

        const readOnlyPages = new WeakSet<PdfJsPage>();
        application.eventBus.on<{ source: PdfJsPageView }>("pagerender", ({ source }) => {
            const page = source.pdfPage;
            if (!page || readOnlyPages.has(page)) {
                return;
            }
            readOnlyPages.add(page);
            const getAnnotations = page.getAnnotations.bind(page);
            page.getAnnotations = async options => {
                const annotations = await getAnnotations(options);
                for (const annotation of annotations) {
                    // PDF.js can reset even read-only fields from a PDF link.
                    if (annotation.resetForm) {
                        delete annotation.resetForm;
                    }
                }
                return annotations;
            };
        });
        const lockFormFields = ({ source }: { source: PdfJsPageView }): void => {
            // Native widgets also display values from PDFs without saved field appearances.
            for (const field of source.div.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>(
                ".annotationLayer :is(input, textarea, select)[data-element-id], .xfaLayer :is(input, textarea, select, button)"
            )) {
                if (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type === "text")) {
                    field.readOnly = true;
                } else {
                    field.disabled = true;
                }
            }
        };
        application.eventBus.on("xfalayerrendered", lockFormFields);
        application.eventBus.on("annotationlayerrendered", lockFormFields);
        application.eventBus.on<{ source: PdfJsPageView }>("annotationlayerrendered", event => {
            pdfjsAdapter.scaleLinkBorders(event.source);
        });
        application.eventBus.on<{ error?: unknown; cssTransform?: boolean; isDetailView?: boolean }>("pagerendered", event => {
            if (firstPageStart !== undefined && !event.error && !event.cssTransform && !event.isDetailView) {
                performance.measure(firstPageMeasure, {
                    start: firstPageStart, detail: latestDocumentLoadId,
                });
                firstPageStart = undefined;
            }
        });
        application.eventBus.on("documentinit", () => {
            pdfjsAdapter.setSidebarView(defaultSidebar);
        });

        let latestDocumentLoadId = 0;
        let documentAvailable: boolean | undefined;
        let pendingDocumentLoad: DocumentLoadMessage | null = null;
        let loadingDocuments = false;
        let documentLoadStartFrame: number | null = null;
        let rangeTransport: ReturnType<typeof createPdfRangeTransport> | undefined;
        let documentClosing: Promise<void> | undefined;
        let cancelLoadWait: (() => void) | undefined;
        let replacementView: ViewerState | null = null;
        const interruptDocumentLoad = (): void => {
            cancelLoadWait?.();
            if (documentClosing || (!application.pdfLoadingTask && !rangeTransport)) {
                return;
            }
            const closingRange = rangeTransport;
            documentClosing = application.close().finally(() => {
                closingRange?.abort();
                rangeTransport = undefined;
            });
            void documentClosing.catch(error => console.error("Could not close the PDF viewer.", error));
        };
        lifetime.signal.addEventListener("abort", () => {
            releaseUnopenedRange(pendingDocumentLoad);
            pendingDocumentLoad = null;
            if (documentLoadStartFrame !== null) {
                cancelAnimationFrame(documentLoadStartFrame);
            }
            rangeTransport?.abort();
            interruptDocumentLoad();
        }, { once: true });
        application.eventBus.on<{ query: unknown }>("find", event => {
            rangeTransport?.setSearchPrefetch(typeof event.query === "string" && event.query.length > 0);
        });
        application.eventBus.on("findbarclose", () => rangeTransport?.setSearchPrefetch(false));
        const syncTex = new SyncTexForwardController(application, loadId => {
            if (lifetime.signal.aborted || loadId < latestDocumentLoadId) {
                return false;
            }
            return loadId === latestDocumentLoadId ? documentAvailable : undefined;
        });
        const completeDocumentLoad = (message: DocumentLoadMessage, available: boolean): void => {
            if (message.loadId !== latestDocumentLoadId) {
                return;
            }
            documentAvailable = available;
            replacementView = null;
            window.dispatchEvent(new CustomEvent("academic-pdf-document-loaded", {
                detail: { loadId: message.loadId, fingerprint: message.fingerprint, available },
            }));
            syncTex.update();
        };
        const isLatestDocumentLoad = (message: DocumentLoadMessage): boolean => (
            !lifetime.signal.aborted && message.loadId === latestDocumentLoadId
        );
        const processDocumentLoad = async (message: DocumentLoadMessage): Promise<void> => {
            const startedAt = performance.now();
            const isCurrent = () => isLatestDocumentLoad(message);
            if (!isCurrent()) {
                releaseUnopenedRange(message);
                return;
            }
            if (documentClosing) {
                try {
                    await documentClosing;
                } catch (error) {
                    releaseUnopenedRange(message);
                    throw error;
                } finally {
                    documentClosing = undefined;
                }
            }
            if (!isCurrent()) {
                releaseUnopenedRange(message);
                return;
            }
            if (message.type === "document.load" && message.data.byteLength === 0) {
                showDocumentState(message.isMissingRevision ? "This file does not exist in this revision." : openError);
                completeDocumentLoad(message, false);
                return;
            }

            const preservedState = replacementView;
            showDocumentState(null);
            const oldLoad = application.load;
            application.load = function (pdfDocument: PdfJsDocument): unknown {
                if (isCurrent()) {
                    firstPageStart = startedAt;
                }
                pdfjsAdapter.setDocumentFingerprint(pdfDocument, message.fingerprint);
                const result = oldLoad.call(this, pdfDocument);
                pdfjsAdapter.coordinateHistoryWrites(this);
                return result;
            };

            const documentInit = Promise.withResolvers<void>();
            // Init can reject before application.open() settles.
            void documentInit.promise.catch(() => undefined);
            const onDocumentInit = (): void => {
                application.eventBus.off("documentinit", onDocumentInit);
                documentInit.resolve(restoreViewerState(application, preservedState, isCurrent));
            };
            application.eventBus.on("documentinit", onDocumentInit);

            const interrupted = Promise.withResolvers<false>();
            cancelLoadWait = () => interrupted.resolve(false);
            const waitForLoadStep = (promise: Promise<unknown>): Promise<boolean> =>
                Promise.race([promise.then(isCurrent), interrupted.promise]);
            try {
                let input: Record<string, unknown>;
                if (message.type === "document.loadRange") {
                    rangeTransport = createPdfRangeTransport(message, error => {
                        if (isCurrent()) {
                            showDocumentState("Unable to read the PDF. Use PDF: Reload to try again.");
                            console.error("Could not read the PDF range.", error);
                            completeDocumentLoad(message, false);
                            interruptDocumentLoad();
                        }
                    });
                    input = { range: rangeTransport, rangeChunkSize: PDF_RANGE_CHUNK_BYTES, disableStream: true, disableAutoFetch: true };
                } else {
                    input = { data: new Uint8Array(message.data), filename: message.filename };
                }
                if (!await waitForLoadStep(application.open({ ...input, ...pdfjsAdapter.documentOptions }))
                    || !await waitForLoadStep(documentInit.promise)
                    || !await waitForLoadStep(application.pdfViewer.pagesPromise)) {
                    return;
                }
                await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
                // Heterogeneous pages can make PDF.js correct its initial view
                // after documentinit, so reassert the preserved state once settled.
                await restoreViewerState(application, preservedState, isCurrent);
                if (isCurrent()) {
                    completeDocumentLoad(message, true);
                }
            } catch (error) {
                if (isCurrent()) {
                    firstPageStart = undefined;
                    if (message.type === "document.loadRange") {
                        interruptDocumentLoad();
                    }
                }
                throw error;
            } finally {
                cancelLoadWait = undefined;
                application.eventBus.off("documentinit", onDocumentInit);
                application.load = oldLoad;
            }
        };
        const scheduleDocumentLoad = (): void => {
            if (!loadingDocuments && documentLoadStartFrame === null) {
                documentLoadStartFrame = requestAnimationFrame(loadPendingDocuments);
            }
        };
        async function loadPendingDocuments(): Promise<void> {
            documentLoadStartFrame = null;
            loadingDocuments = true;
            try {
                while (pendingDocumentLoad) {
                    const message = pendingDocumentLoad;
                    pendingDocumentLoad = null;
                    try {
                        await processDocumentLoad(message);
                    } catch (error) {
                        if (!isLatestDocumentLoad(message)) {
                            continue;
                        }
                        console.error("Failed to load PDF document.", error);
                        if (documentAvailable === undefined) {
                            showDocumentState(openError);
                            completeDocumentLoad(message, false);
                        }
                    }
                }
            } finally {
                loadingDocuments = false;
                if (pendingDocumentLoad) {
                    scheduleDocumentLoad();
                }
            }
        }
        handleHostMessage = message => {
            if (message.type === "synctex.forward" || message.type === "synctex.forwardCancel") {
                syncTex.receive(message);
                return;
            }
            if (message.type === "sidebar.configure") {
                defaultSidebar = message.defaultSidebar;
                if (application.pdfDocument) {
                    pdfjsAdapter.setSidebarView(defaultSidebar);
                }
                return;
            }
            if (message.type !== "document.load" && message.type !== "document.loadRange"
                && message.type !== "document.loadError") {
                return;
            }
            if (message.loadId <= latestDocumentLoadId) {
                if (message.loadId < latestDocumentLoadId) {
                    releaseUnopenedRange(message);
                }
                return;
            }
            releaseUnopenedRange(pendingDocumentLoad);
            replacementView = message.type !== "document.loadError" && message.preserveView
                ? replacementView ?? captureViewerState(application) : null;
            latestDocumentLoadId = message.loadId;
            documentAvailable = message.type === "document.loadError" ? false : undefined;
            clearSyncTexTarget();
            syncTex.update();
            interruptDocumentLoad();
            firstPageStart = undefined;
            performance.clearMeasures(firstPageMeasure);
            if (message.type === "document.loadError") {
                pendingDocumentLoad = null;
                showDocumentState(openError);
                return;
            }
            pendingDocumentLoad = message;
            scheduleDocumentLoad();
        };

        if (earlyLoad) {
            handleHostMessage(earlyLoad);
            earlyLoad = undefined;
        }

        window.dispatchEvent(new CustomEvent("academic-pdf-viewer-ready"));
    }

    window.addEventListener("load", () => {
        void initializeViewer().catch(error => {
            releaseUnopenedRange(earlyLoad);
            earlyLoad = undefined;
            handleHostMessage = message => {
                if (message.type === "document.loadRange") {
                    releaseUnopenedRange(message);
                }
            };
            showDocumentState("Unable to start the PDF viewer. Reopen the editor to try again.");
            console.error("Failed to initialize the PDF viewer.", error);
        });
    }, { once: true });

    function showDocumentState(message: string | null): void {
        let state = document.getElementById("academicPdfDocumentState");
        if (!state) {
            state = document.createElement("div");
            state.id = "academicPdfDocumentState";
            state.setAttribute("role", "status");
            state.hidden = true;
            document.body.appendChild(state);
        }

        if (message === null) {
            state.hidden = true;
            document.body.classList.remove("academicPdfDocumentUnavailable");
            return;
        }

        state.textContent = message;
        state.hidden = false;
        document.body.classList.add("academicPdfDocumentUnavailable");
    }
}());
