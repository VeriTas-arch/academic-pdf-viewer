/// <reference path="./globals.d.ts" />

import type { ExtensionToWebviewMessage, NavigationDirection } from "../shared/protocol.js";
import { subscribe, vscodeApi } from "./extensionMessages.js";
import { installInverseSyncTex, setSyncTexPageContexts } from "./synctex.js";

(function () {
    const pdfjsAdapter = window.academicPdfJsAdapter;
    const config = window.academicViewerConfiguration;
    if (!config.diffRole) {
        vscodeApi.postMessage({ type: "webview.requestDocument" });
    }
    let defaultAltShortcuts = config.defaultAltShortcuts !== false;
    let mouseNavigationEnabled = config.mouseNavigationEnabled !== false;
    let mouseButtonMapping: AcademicMouseButtonMapping = config.mouseButtonMapping === "swapped" ? "swapped" : "standard";
    window.addEventListener("academic-pdf-viewer-ready", () => {
        vscodeApi.postMessage({ type: "webview.ready" });
    }, { once: true });
    window.addEventListener("keydown", handleViewerShortcutBoundary, true);
    window.addEventListener("drop", event => {
        if (event.dataTransfer?.files[0]?.type === "application/pdf") {
            // Keep a dropped file from replacing the PDF bound to this VS Code tab.
            event.preventDefault();
            event.stopPropagation();
        }
    }, true);
    for (const type of ["mousedown", "mouseup", "auxclick"] as const) {
        window.addEventListener(type, handleHistoryMouseButton, true);
    }
    installInverseSyncTex(config.syncTexMode);
    const pressedNavigationKeys = {
        back: false,
        forward: false
    };
    const minScale = 0.1;
    const maxScale = 10;
    const wheelZoomBase = 1.1;
    let pendingWheelZoomDelta = 0;
    let pendingWheelZoomPoint: WheelZoomPoint | null = null;
    let pendingWheelZoomAnimationFrame: number | null = null;
    const patchedLinkServices = new WeakSet<PdfJsLinkService>();

    interface WheelZoomPoint {
        clientX: number;
        clientY: number;
    }

    let backStack: AcademicNavigationPoint[] = [];
    let forwardStack: AcademicNavigationPoint[] = [];

    function resetHistory(state?: AcademicReaderState): void {
        backStack = state?.back ?? [];
        forwardStack = state?.forward ?? [];
    }

    function restoreHistoryEntry(direction: NavigationDirection): void {
        const from = direction === "back" ? backStack : forwardStack;
        const to = direction === "back" ? forwardStack : backStack;
        const destination = from.pop();
        if (!destination) {
            return;
        }
        const current = captureLocation();
        if (current && !locationsEqual(to.at(-1), current)) {
            to.push(current);
        }
        restoreLocation(destination);
        saveReaderState();
    }

    function locationsEqual(a: AcademicNavigationPoint | undefined | null, b: AcademicNavigationPoint | undefined | null): boolean {
        if (!a || !b) {
            return false;
        }
        return a.pageNumber === b.pageNumber
            && a.scrollTop === b.scrollTop
            && a.scrollLeft === b.scrollLeft
            && a.scaleValue === b.scaleValue
            && a.pdfLeft === b.pdfLeft
            && a.pdfTop === b.pdfTop;
    }

    function captureLocation(): AcademicNavigationPoint | null {
        const viewer = pdfjsAdapter.getViewer();
        if (!viewer) {
            return null;
        }

        const { container } = viewer;
        const pdfLocation = pdfjsAdapter.getPdfLocation(viewer);

        return {
            pageNumber: viewer.currentPageNumber,
            scrollTop: Math.round(container.scrollTop),
            scrollLeft: Math.round(container.scrollLeft),
            scaleValue: viewer.currentScaleValue || String(viewer.currentScale),
            pdfLeft: pdfLocation.left === null ? null : Math.round(pdfLocation.left),
            pdfTop: pdfLocation.top === null ? null : Math.round(pdfLocation.top)
        };
    }

    function restoreLocation(location: AcademicNavigationPoint): void {
        const viewer = pdfjsAdapter.getViewer();
        if (!viewer) {
            return;
        }

        restoring = true;
        try {
            viewer.currentPageNumber = location.pageNumber;
            viewer.currentScaleValue = location.scaleValue;
            if (location.pdfLeft !== null && location.pdfTop !== null) {
                viewer.scrollPageIntoView({
                    pageNumber: location.pageNumber,
                    destArray: [null, { name: "XYZ" }, location.pdfLeft, location.pdfTop, null],
                    allowNegativeOffset: true,
                    ignoreDestinationZoom: true
                });
            } else {
                viewer.container.scrollTop = location.scrollTop;
                viewer.container.scrollLeft = location.scrollLeft;
            }
            viewer.update();
        } finally {
            restoring = false;
        }
    }

    function recordDeparture(): void {
        if (restoring || pdfjsAdapter.restoringFindMatch || !fingerprint) {
            return;
        }
        const location = captureLocation();
        if (location && !locationsEqual(backStack.at(-1), location)) {
            backStack.push(location);
            forwardStack = [];
            saveReaderState();
        }
    }

    function patchExplicitNavigation(app: PdfJsApplication): void {
        const linkService = app.pdfLinkService;
        if (linkService && !patchedLinkServices.has(linkService)) {
            for (const method of ["goToDestination", "goToPage", "setHash"] as const) {
                const navigate = linkService[method].bind(linkService);
                linkService[method] = (...args) => {
                    recordDeparture();
                    return navigate(...args);
                };
            }
            patchedLinkServices.add(linkService);
        }

        const viewer = app.pdfViewer;
        pdfjsAdapter.interceptPageNumberChanges(viewer, (pageNumber, resetCurrentPageView) => {
            if (resetCurrentPageView && pageNumber !== viewer.currentPageNumber) {
                recordDeparture();
            }
        });
    }

    function handleNavigationMessage(data: ExtensionToWebviewMessage): void {
        if (data.type === "navigation.configure") {
            defaultAltShortcuts = data.defaultAltShortcuts;
            mouseNavigationEnabled = data.mouseButtonsEnabled;
            mouseButtonMapping = data.mouseButtonMapping;
        } else if (data.type === "navigation.back" || data.type === "navigation.forward") {
            const direction = data.type === "navigation.back" ? "back" : "forward";
            navigateHistory(direction);
        }
    }

    function navigateHistory(direction: NavigationDirection): void {
        if (!pressedNavigationKeys[direction]) {
            restoreHistoryEntry(direction);
        }
    }

    function handleViewerShortcutBoundary(event: KeyboardEvent): void {
        const key = event.key.toLowerCase();
        const primaryModifier = event.ctrlKey || event.metaKey;
        if (primaryModifier && !event.altKey && key === "p") {
            if (!event.repeat) {
                vscodeApi.postMessage({
                    type: event.shiftKey ? "workbench.showCommands" : "workbench.quickOpen"
                });
            }
            consumeEvent(event);
            return;
        }
        if (primaryModifier && !event.altKey && !event.shiftKey && key === "o") {
            if (!event.repeat) {
                vscodeApi.postMessage({ type: "workbench.openFile" });
            }
            consumeEvent(event);
            return;
        }
        if (!primaryModifier && !event.altKey && key === "r" && !isEditableKeyboardTarget(event.target)) {
            consumeEvent(event);
        }
    }

    function handleHistoryMouseButton(event: MouseEvent): void {
        if (!mouseNavigationEnabled || (event.button !== 3 && event.button !== 4)) {
            return;
        }
        consumeEvent(event);
        if (event.type === "mousedown") {
            const backButton = mouseButtonMapping === "standard" ? 3 : 4;
            navigateHistory(event.button === backButton ? "back" : "forward");
        }
    }

    function consumeEvent(event: Event): void {
        event.preventDefault();
        event.stopImmediatePropagation();
    }

    function isEditableKeyboardTarget(target: EventTarget | null): boolean {
        return target instanceof HTMLElement
            && (target instanceof HTMLInputElement
                || target instanceof HTMLTextAreaElement
                || target instanceof HTMLSelectElement
                || target.isContentEditable);
    }

    function handleKeyDown(event: KeyboardEvent): void {
        if (!defaultAltShortcuts || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
        }
        const direction = event.key === "ArrowLeft" ? "back" : event.key === "ArrowRight" ? "forward" : undefined;
        if (!direction) {
            return;
        }
        consumeEvent(event);
        if (!event.repeat && !pressedNavigationKeys[direction]) {
            pressedNavigationKeys[direction] = true;
            restoreHistoryEntry(direction);
        }
    }

    function handleKeyUp(event: KeyboardEvent): void {
        if (event.key === "ArrowLeft") {
            releaseNavigationKey("back");
        } else if (event.key === "ArrowRight") {
            releaseNavigationKey("forward");
        } else if (event.key === "Alt") {
            releaseNavigationKey("back");
            releaseNavigationKey("forward");
        }
    }

    function releaseNavigationKey(direction: NavigationDirection): void {
        if (!pressedNavigationKeys[direction]) {
            return;
        }
        pressedNavigationKeys[direction] = false;
        vscodeApi.postMessage({
            type: "navigation.keyUp",
            direction
        });
    }

    function handleWheel(event: WheelEvent): void {
        if (event.target instanceof Element
            && event.target.closest(".academic-citation-popup.is-open")) {
            return;
        }
        const app = pdfjsAdapter.getApplication();
        const viewer = app && app.pdfViewer;
        if (!viewer || viewer.isInPresentationMode) {
            return;
        }

        const isZoomWheel =
            event.ctrlKey && app.supportsMouseWheelZoomCtrlKey
            || event.metaKey && app.supportsMouseWheelZoomMetaKey;
        if (!isZoomWheel) {
            return;
        }

        event.preventDefault();
        event.stopImmediatePropagation();
        window.dispatchEvent(new CustomEvent("academic-pdf-wheel-zoom"));

        if (document.visibilityState === "hidden") {
            return;
        }

        pendingWheelZoomDelta += getWheelZoomDelta(event);
        pendingWheelZoomPoint = {
            clientX: event.clientX,
            clientY: event.clientY
        };

        if (pendingWheelZoomAnimationFrame === null) {
            pendingWheelZoomAnimationFrame = requestAnimationFrame(applyPendingWheelZoom);
        }
    }

    function getWheelZoomDelta(event: WheelEvent): number {
        const delta = normalizeWheelEventDirection(event);
        if (event.deltaMode === WheelEvent.DOM_DELTA_LINE || event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
            return Math.abs(delta) >= 1
                ? Math.sign(delta)
                : delta;
        }

        const pixelsPerLineScale = 30;
        return delta / pixelsPerLineScale;
    }

    function normalizeWheelEventDirection(event: WheelEvent): number {
        let delta = Math.hypot(event.deltaX, event.deltaY);
        const angle = Math.atan2(event.deltaY, event.deltaX);
        if (-0.25 * Math.PI < angle && angle < 0.75 * Math.PI) {
            delta = -delta;
        }
        return delta;
    }

    function applyPendingWheelZoom(): void {
        pendingWheelZoomAnimationFrame = null;
        const delta = pendingWheelZoomDelta;
        const point = pendingWheelZoomPoint;
        pendingWheelZoomDelta = 0;
        pendingWheelZoomPoint = null;

        if (!point || Math.abs(delta) < 0.001) {
            return;
        }

        const viewer = pdfjsAdapter.getViewer();
        if (!viewer || viewer.isInPresentationMode || document.visibilityState === "hidden") {
            return;
        }

        const previousScale = viewer.currentScale;
        const requestedScale = previousScale * Math.pow(wheelZoomBase, delta);
        const boundedScale = Math.min(Math.max(requestedScale, minScale), maxScale);
        const nextScale = Math.round(boundedScale * 10_000) / 10_000;
        if (Math.abs(nextScale - previousScale) < 0.0001) {
            return;
        }

        viewer.currentScaleValue = String(nextScale);
        preserveZoomCenter(viewer, point, previousScale, viewer.currentScale);
    }

    function preserveZoomCenter(viewer: PdfJsViewer, point: WheelZoomPoint, previousScale: number, currentScale: number): void {
        const container = viewer.container;
        if (!container || !previousScale) {
            return;
        }
        const scaleCorrectionFactor = currentScale / previousScale - 1;
        const rect = container.getBoundingClientRect();
        const dx = point.clientX - rect.left;
        const dy = point.clientY - rect.top;
        container.scrollLeft += dx * scaleCorrectionFactor;
        container.scrollTop += dy * scaleCorrectionFactor;
    }

    let restoring = false;
    let fingerprint: string | undefined;

    function saveReaderState(): void {
        if (fingerprint) {
            vscodeApi.setState({
                fingerprint,
                back: backStack.slice(-100),
                forward: forwardStack.slice(-100),
                find: pdfjsAdapter.captureFindState(window.PDFViewerApplication),
                sidebar: pdfjsAdapter.getSidebarState()
            });
        }
    }

    function configureFindBar(): void {
        const bar = document.getElementById("findbar")!;
        const options = document.createElement("button");
        options.id = "academicFindOptions";
        options.type = "button";
        options.className = "toolbarButton";
        options.title = "Find options";
        options.setAttribute("aria-label", options.title);
        options.setAttribute("aria-controls", "findbarOptionsOneContainer findbarOptionsTwoContainer");
        options.setAttribute("aria-expanded", "false");
        options.addEventListener("click", () => {
            options.setAttribute("aria-expanded", String(options.getAttribute("aria-expanded") === "false"));
        });
        document.getElementById("findInputContainer")!.append(options);
        // Reserve the actual height, including wrapped translations and search feedback.
        new ResizeObserver(() => {
            document.documentElement.style.setProperty("--academic-find-height", `${bar.offsetHeight}px`);
        }).observe(bar);
    }

    function closeNarrowSidebar(event: Event): void {
        if (!(event.target instanceof Element) || !window.matchMedia("(max-width: 840px)").matches) {
            return;
        }
        const thumbnail = event.target.closest("#thumbnailsView .thumbnailImageContainer");
        if (event instanceof KeyboardEvent ? !thumbnail || !["Enter", " "].includes(event.key)
            : !thumbnail && !event.target.closest('#outlinesView a[href^="#"]:not([href="#"])')) {
            return;
        }
        // The thumbnail handles navigation and stops propagation. Close after its own handler.
        setTimeout(() => {
            if (pdfjsAdapter.getSidebarState()?.isOpen) {
                document.getElementById("viewsManagerToggleButton")?.click();
                pdfjsAdapter.getViewer()?.container.focus({ preventScroll: true });
            }
        }, 0);
    }

    function initialize(app: PdfJsApplication): void {
        configureFindBar();
        const sidebar = document.getElementById("viewsManagerContent")!;
        sidebar.addEventListener("click", closeNarrowSidebar, true);
        sidebar.addEventListener("keydown", closeNarrowSidebar, true);
        // Move the already-bound Print control out of the narrow-screen group.
        const print = document.getElementById("secondaryPrint");
        if (print) {
            document.getElementById("secondaryOpenFile")?.replaceWith(print);
        }
        document.getElementById("secondaryDownload")?.remove();
        const primaryFileTools = document.getElementById("printButton")?.parentElement;
        if (primaryFileTools?.nextElementSibling?.classList.contains("verticalToolbarSeparator")) {
            primaryFileTools.nextElementSibling.remove();
        }
        primaryFileTools?.remove();

        const fitWidth = document.createElement("button");
        fitWidth.id = "academicFitWidth";
        fitWidth.type = "button";
        fitWidth.className = "toolbarButton labeled";
        const label = document.createElement("span");
        label.dataset.l10nId = "pdfjs-page-scale-width";
        fitWidth.append(label);
        fitWidth.addEventListener("click", () => {
            app.pdfViewer.currentScaleValue = "page-width";
            document.getElementById("secondaryToolbarToggleButton")?.click();
            app.pdfViewer.container.focus({ preventScroll: true });
        });
        document.getElementById("secondaryToolbarButtonContainer")?.prepend(fitWidth);
        patchExplicitNavigation(app);
        setSyncTexPageContexts(app.pdfViewer);

        app.eventBus.on("pagesinit", () => {
            fingerprint = undefined;
            setSyncTexPageContexts(app.pdfViewer);
            resetHistory();
            patchExplicitNavigation(app);
        });

        window.addEventListener("academic-pdf-document-loaded", event => {
            const detail = (event as CustomEvent<{ available: boolean; fingerprint: string }>).detail;
            const state = vscodeApi.getState();
            if (detail.available && state?.fingerprint === detail.fingerprint) {
                resetHistory(state);
                if (state.sidebar) {
                    pdfjsAdapter.restoreSidebarState(state.sidebar);
                }
                if (state.find) {
                    pdfjsAdapter.restoreFindState(app, state.find);
                }
            }
            fingerprint = detail.available ? detail.fingerprint : undefined;
        });
        app.eventBus.on("pagesdestroy", () => { fingerprint = undefined; });
        app.eventBus.on("sidebarviewchanged", saveReaderState);
        app.eventBus.on("find", saveReaderState);
        app.eventBus.on("updatefindcontrolstate", saveReaderState);
        app.eventBus.on("findbarclose", saveReaderState);
        document.getElementById("findInput")?.addEventListener("focus", saveReaderState);

        subscribe(handleNavigationMessage);
        window.addEventListener("keydown", handleKeyDown, true);
        window.addEventListener("keyup", handleKeyUp, true);
        window.addEventListener("wheel", handleWheel, { capture: true, passive: false });
    }

    void pdfjsAdapter.whenInitialized().then(initialize).catch(error => {
        console.error("Failed to initialize Academic PDF navigation layer.", error);
    });
}());
