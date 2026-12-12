var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { config, pdfjsAdapter } from "./pdfjsAdapter.js";
import { isSidebarView } from "../shared/protocol.js";
import { subscribe, vscodeApi } from "./extensionMessages.js";
import { prepareDocumentLoader, showDocumentState } from "./pdfDocumentLoader.js";
(function () {
    const lifetime = new AbortController();
    const startDocumentLoader = prepareDocumentLoader(lifetime.signal);
    let workerBlobUrl = null;
    const prepareWorkerSource = async () => {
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
        }
        catch (error) {
            if (lifetime.signal.aborted) {
                return;
            }
            console.warn("Could not start the bundled PDF worker. Falling back to PDF.js's main-thread worker.", error);
            await import(__rewriteRelativeImportExtension(localWorkerSrc));
        }
    };
    const workerSourceReady = prepareWorkerSource().catch((error) => ({ error }));
    window.addEventListener("pagehide", event => {
        if (event.persisted) {
            return;
        }
        lifetime.abort();
        if (workerBlobUrl) {
            URL.revokeObjectURL(workerBlobUrl);
            workerBlobUrl = null;
        }
    });
    const configureOnViewerLoaded = (event) => {
        const detail = event.detail;
        const target = detail?.source ?? window;
        pdfjsAdapter.configureViewerOptions(target.PDFViewerApplicationOptions);
        if (target.PDFViewerApplication) {
            pdfjsAdapter.disableSave(target.PDFViewerApplication);
        }
    };
    document.addEventListener("webviewerloaded", configureOnViewerLoaded, { once: true });
    try {
        if (parent.document !== document) {
            parent.document.addEventListener("webviewerloaded", configureOnViewerLoaded, { once: true });
        }
    }
    catch {
        // Cross-origin embedding dispatches the event on this document instead.
    }
    async function initializeViewer() {
        const application = window.PDFViewerApplication;
        if (!application) {
            throw new Error("PDF.js viewer application is unavailable.");
        }
        const workerFailure = await workerSourceReady;
        if (workerFailure) {
            throw workerFailure.error;
        }
        if (!pdfjsAdapter.configureViewerOptions(window.PDFViewerApplicationOptions)) {
            throw new Error("PDF.js viewer options are unavailable.");
        }
        let defaultSidebar = isSidebarView(config.defaultSidebar)
            ? config.defaultSidebar
            : "pages";
        await application.initializedPromise;
        if (lifetime.signal.aborted) {
            return;
        }
        let jumpSequence = 0;
        application.eventBus.on("pagechanging", ({ source, pageNumber, previous }) => {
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
        });
        application.eventBus.on("pagesdestroy", ({ source }) => {
            for (const view of source.getCachedPageViews()) {
                view.destroy();
            }
        });
        pdfjsAdapter.installReadOnlyForms(application.eventBus);
        application.eventBus.on("annotationlayerrendered", event => {
            pdfjsAdapter.scaleLinkBorders(event.source);
        });
        application.eventBus.on("documentinit", () => {
            pdfjsAdapter.setSidebarView(defaultSidebar);
        });
        subscribe(message => {
            if (message.type === "sidebar.configure") {
                defaultSidebar = message.defaultSidebar;
                if (application.pdfDocument) {
                    pdfjsAdapter.setSidebarView(defaultSidebar);
                }
            }
        });
        startDocumentLoader(application);
        window.dispatchEvent(new CustomEvent("academic-pdf-viewer-ready"));
        vscodeApi.postMessage({ type: "webview.ready" });
    }
    window.addEventListener("load", () => {
        void initializeViewer().catch(error => {
            lifetime.abort();
            showDocumentState("Unable to start the PDF viewer. Reopen the editor to try again.");
            console.error("Failed to initialize the PDF viewer.", error);
        });
    }, { once: true });
}());
