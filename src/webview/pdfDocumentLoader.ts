import { PDF_RANGE_CHUNK_BYTES, type ExtensionMessage, type ExtensionToWebviewMessage } from "../shared/protocol.js";
import { subscribe, vscodeApi } from "./extensionMessages.js";
import { config, pdfjsAdapter } from "./pdfjsAdapter.js";
import { createPdfRangeTransport } from "./pdfRangeTransport.js";
import { clearSyncTexTarget, SyncTexForwardController } from "./synctex.js";

interface ViewerState {
    pageNumber: number;
    scale: number;
    scaleValue: string;
    scrollMode: number;
    spreadMode: number;
    pageOffsetX: number;
    pageOffsetY: number;
    sidebar: AcademicSidebarState | null;
}

type DocumentLoadMessage = ExtensionMessage<"document.load" | "document.loadRange">;
const openError = "Unable to open the PDF. Use PDF: Reload to try again.";
type DocumentStartMessage = DocumentLoadMessage | ExtensionMessage<"document.loadError">;
const nextFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

function isDocumentStart(message: ExtensionToWebviewMessage): message is DocumentStartMessage {
    return message.type === "document.load" || message.type === "document.loadRange" || message.type === "document.loadError";
}

function captureViewerState(application: PdfJsApplication): ViewerState | null {
    const viewer = application.pdfViewer;
    const container = viewer?.container;
    if (!viewer || !container || !application.pdfDocument) {
        return null;
    }
    // Earlier pages can change size when the paper is recompiled.
    const page = viewer.getPageView(viewer.currentPageNumber - 1)?.div;
    return {
        pageNumber: viewer.currentPageNumber,
        scale: viewer.currentScale,
        scaleValue: viewer.currentScaleValue,
        scrollMode: viewer.scrollMode,
        spreadMode: viewer.spreadMode,
        pageOffsetX: container.scrollLeft - (page?.offsetLeft ?? 0),
        pageOffsetY: container.scrollTop - (page?.offsetTop ?? 0),
        sidebar: pdfjsAdapter.getSidebarState()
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
        pdfjsAdapter.restoreSidebarState(state.sidebar);
    }

    await nextFrame();
    if (!isCurrentLoad()) {
        return;
    }
    if (state.scaleValue) {
        viewer.currentScaleValue = state.scaleValue;
    } else if (Number.isFinite(state.scale) && state.scale > 0) {
        viewer.currentScaleValue = String(state.scale);
    }
    const pageNumber = Math.min(state.pageNumber, viewer.pagesCount);
    viewer.currentPageNumber = pageNumber;
    await nextFrame();
    if (isCurrentLoad()) {
        const page = viewer.getPageView(pageNumber - 1)?.div;
        container.scrollLeft = (page?.offsetLeft ?? 0) + state.pageOffsetX;
        container.scrollTop = (page?.offsetTop ?? 0) + state.pageOffsetY;
    }
}

const releaseUnopenedRange = (message: ExtensionToWebviewMessage | null | undefined): void => {
    if (message?.type === "document.loadRange") {
        vscodeApi.postMessage({ type: "document.rangeClose", loadId: message.loadId });
    }
};

// Subscribe before PDF.js starts so a fast host cannot lose the first load.
export function prepareDocumentLoader(signal: AbortSignal) {
    let receive: ((message: DocumentStartMessage) => void) | undefined;
    let earlyLoad: DocumentStartMessage | undefined;
    subscribe(message => {
        if (!isDocumentStart(message)) {
            return;
        }
        if (signal.aborted) {
            releaseUnopenedRange(message);
        } else if (receive) {
            receive(message);
        } else if (!earlyLoad || message.loadId > earlyLoad.loadId) {
            releaseUnopenedRange(earlyLoad);
            earlyLoad = message;
        } else if (message.loadId < earlyLoad.loadId) {
            releaseUnopenedRange(message);
        }
    });
    signal.addEventListener("abort", () => {
        releaseUnopenedRange(earlyLoad);
        earlyLoad = undefined;
    }, { once: true });

    return (application: PdfJsApplication) => {
        receive = createLoadHandler(application, signal);
        if (earlyLoad) {
            receive(earlyLoad);
            earlyLoad = undefined;
        }
    };
}

function createLoadHandler(application: PdfJsApplication, signal: AbortSignal) {
    const firstPageMeasure = "Academic PDF Viewer: first page";
    let firstPageStart: number | undefined;
    application.eventBus.on<{ error?: unknown; cssTransform?: boolean; isDetailView?: boolean }>("pagerendered", event => {
        if (firstPageStart !== undefined && !event.error && !event.cssTransform && !event.isDetailView) {
            performance.measure(firstPageMeasure, {
                start: firstPageStart, detail: latestDocumentLoadId,
            });
            firstPageStart = undefined;
        }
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
    signal.addEventListener("abort", () => {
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
        if (signal.aborted || loadId < latestDocumentLoadId) {
            return false;
        }
        return loadId === latestDocumentLoadId ? documentAvailable : undefined;
    });
    subscribe(message => {
        if (!signal.aborted && (message.type === "synctex.forward" || message.type === "synctex.forwardCancel")) {
            syncTex.receive(message);
        }
    });
    const completeDocumentLoad = (message: DocumentLoadMessage, available: boolean): void => {
        if (message.loadId !== latestDocumentLoadId) {
            return;
        }
        documentAvailable = available;
        replacementView = null;
        window.dispatchEvent(new CustomEvent("academic-pdf-document-loaded", {
            detail: { loadId: message.loadId, fingerprint: message.fingerprint, available } satisfies WindowEventMap["academic-pdf-document-loaded"]["detail"],
        }));
        syncTex.update();
    };
    const isLatestDocumentLoad = (message: DocumentLoadMessage): boolean => (
        !signal.aborted && message.loadId === latestDocumentLoadId
    );
    const processDocumentLoad = async (message: DocumentLoadMessage): Promise<void> => {
        const startedAt = performance.now();
        const isCurrent = () => isLatestDocumentLoad(message);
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
        const restoreLoad = pdfjsAdapter.interceptDocumentLoad(application, message.fingerprint, () => {
            if (isCurrent()) {
                firstPageStart = startedAt;
            }
        });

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
            await nextFrame();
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
            restoreLoad();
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
        }
    }
    return (message: DocumentStartMessage) => {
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
        if (!loadingDocuments && documentLoadStartFrame === null) {
            documentLoadStartFrame = requestAnimationFrame(loadPendingDocuments);
        }
    };
}

export function showDocumentState(message: string | null): void {
    let state = document.getElementById("academicPdfDocumentState");
    if (!state) {
        state = document.createElement("div");
        state.id = "academicPdfDocumentState";
        state.setAttribute("role", "status");
        document.body.appendChild(state);
    }

    state.textContent = message;
    state.hidden = message === null;
    document.body.classList.toggle("academicPdfDocumentUnavailable", message !== null);
}
