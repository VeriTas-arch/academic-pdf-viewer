import { config, pdfjsAdapter } from "./pdfjsAdapter.js";
import type { ExtensionToWebviewMessage, NavigationDirection } from "../shared/protocol.js";
import { subscribe, vscodeApi } from "./extensionMessages.js";
import { installInverseSyncTex, setSyncTexPageContexts } from "./synctex.js";
import { showSectionPicker } from "./sectionPicker.js";
import { installDarkPaper } from "./darkPaper.js";

(function () {
    if (!config.diffRole) {
        vscodeApi.postMessage({ type: "webview.requestDocument" });
    }
    let defaultAltShortcuts = config.defaultAltShortcuts !== false;
    let mouseNavigationEnabled = config.mouseNavigationEnabled !== false;
    let mouseButtonMapping: AcademicMouseButtonMapping = config.mouseButtonMapping === "swapped" ? "swapped" : "standard";
    window.addEventListener("academic-pdf-viewer-ready", () => initialize(window.PDFViewerApplication), { once: true });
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

    let backStack: AcademicNavigationPoint[] = [];
    let forwardStack: AcademicNavigationPoint[] = [];

    function resetHistory(state?: AcademicReaderState): void {
        // A recompiled PDF keeps its file fingerprint even if pages were removed.
        const pages = window.PDFViewerApplication.pdfViewer.pagesCount;
        const exists = (point: AcademicNavigationPoint) => point.pageNumber <= pages;
        backStack = state?.back.filter(exists) ?? [];
        forwardStack = state?.forward.filter(exists) ?? [];
    }

    function restoreHistoryEntry(direction: NavigationDirection): void {
        if (!fingerprint || document.querySelector("dialog[open]")) {
            return;
        }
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
        const viewer = window.PDFViewerApplication?.pdfViewer;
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
        const viewer = window.PDFViewerApplication?.pdfViewer;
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

    function handleNavigationMessage(data: ExtensionToWebviewMessage): void {
        const app = window.PDFViewerApplication;
        if ((data.type === "reader.action" || data.type === "reader.setZoom") && document.querySelector("dialog[open]")) {
            return;
        }
        if (data.type === "reader.action" && app.pdfDocument) {
            if (data.action === "goToPage") {
                const field = document.querySelector<HTMLInputElement>("#pageNumber");
                field?.focus();
                field?.select();
            } else if (data.action === "goToSection") {
                showSectionPicker(app);
            } else if (data.action === "findNext" || data.action === "findPrevious") {
                pdfjsAdapter.repeatFind(app, data.action === "findPrevious");
            } else if (data.action === "centerHorizontally") {
                centerHorizontally(app.pdfViewer);
            } else {
                document.getElementById(data.action + "Button")?.click();
            }
        } else if (data.type === "reader.setZoom" && app.pdfDocument) {
            const centered = isCentered(app.pdfViewer);
            app.pdfViewer.currentScaleValue = String(data.zoom);
            if (centered) {
                centerHorizontally(app.pdfViewer);
            }
        } else if (data.type === "navigation.configure") {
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
        if (primaryModifier && !event.altKey && (key === "=" || key === "+" || key === "-")
            && window.PDFViewerApplication?.pdfDocument) {
            // Let the PDF toolbar handle the key once. Otherwise VS Code also zooms the workbench.
            consumeEvent(event);
            if (!document.querySelector("dialog[open]")) {
                document.getElementById(key === "-" ? "zoomOutButton" : "zoomInButton")?.click();
            }
            return;
        }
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
            releaseNavigationKeys();
        }
    }

    function releaseNavigationKeys(): void {
        releaseNavigationKey("back");
        releaseNavigationKey("forward");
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

    function horizontalOffset(viewer: PdfJsViewer, width = viewer.container.clientWidth): number {
        const { container } = viewer;
        if (viewer.isInPresentationMode || container.scrollWidth <= width) {
            return 0;
        }
        const page = viewer.getPageView(viewer.currentPageNumber - 1)?.div.getBoundingClientRect();
        if (!page?.width) {
            return 0;
        }
        const center = container.getBoundingClientRect().left + container.clientLeft + width / 2;
        return page.left + page.width / 2 - center;
    }

    let observedWidth: number;
    let observedLeft: number;
    let centeredLeft: number | undefined;

    function isCentered(viewer: PdfJsViewer): boolean {
        // A zoom command can arrive before ResizeObserver. Test against the last layout,
        // allowing for a wider split clamping scrollLeft at the new right edge.
        const { container } = viewer;
        const width = container.clientWidth;
        const atRightEdge = Math.abs(container.scrollWidth - width - container.scrollLeft) <= 1;
        const clipped = width > observedWidth && atRightEdge ? Math.max(0, observedLeft - container.scrollLeft) : 0;
        return Math.abs(horizontalOffset(viewer, observedWidth || width) - clipped) <= 1;
    }

    function centerHorizontally(viewer: PdfJsViewer): void {
        const left = horizontalOffset(viewer);
        if (Math.abs(left) > 0.5) {
            viewer.container.scrollBy({ left, behavior: "instant" });
        }
        centeredLeft = viewer.container.scrollLeft;
    }

    function preserveHorizontalCenter({ pdfViewer: viewer, eventBus }: PdfJsApplication): void {
        // Measure before PDF.js handles a toolbar action. Wheel zoom has its own pointer anchor.
        for (const id of ["zoomInButton", "zoomOutButton", "scaleSelect"]) {
            const control = document.getElementById(id)!;
            const event = id === "scaleSelect" ? "change" : "click";
            let centered = false;
            control.addEventListener(event, () => { centered = isCentered(viewer); }, true);
            control.addEventListener(event, () => {
                if (centered) {
                    centerHorizontally(viewer);
                }
            });
        }

        const { container } = viewer;
        observedWidth = container.clientWidth;
        observedLeft = container.scrollLeft;
        container.addEventListener("scroll", () => {
            if (observedLeft !== container.scrollLeft && observedWidth === container.clientWidth) {
                observedLeft = container.scrollLeft;
                if (observedLeft !== centeredLeft) {
                    centeredLeft = undefined;
                }
            }
        }, { passive: true });
        new ResizeObserver(() => {
            const width = container.clientWidth;
            if (width && observedWidth && width !== observedWidth && isCentered(viewer)) {
                centerHorizontally(viewer);
            }
            observedWidth = width;
            observedLeft = container.scrollLeft;
        }).observe(container);

        for (const event of ["pagesdestroy", "scalechanging", "scrollmodechanged", "spreadmodechanged"]) {
            eventBus.on(event, () => { centeredLeft = undefined; });
        }
        eventBus.on("pagechanging", () => {
            // In a single vertical column the next page shares the same horizontal center.
            if (viewer.scrollMode !== 0 || viewer.spreadMode !== 0) {
                centeredLeft = undefined;
            }
        });
        // Canvas rounding can change the width of this page or a previous one in horizontal mode.
        eventBus.on("pagerendered", () => {
            if (centeredLeft !== undefined && centeredLeft === container.scrollLeft) {
                centerHorizontally(viewer);
            }
        });
    }

    function handleWheel(event: WheelEvent): void {
        if (event.target instanceof Element
            && event.target.closest(".academic-citation-popup.is-open")) {
            return;
        }
        const viewer = window.PDFViewerApplication?.pdfViewer;
        if (!viewer || viewer.isInPresentationMode || !(event.ctrlKey || event.metaKey)) {
            return;
        }
        consumeEvent(event);
        if (document.hidden || !event.deltaY || document.querySelector("dialog[open]")) {
            return;
        }

        const { clientX, clientY } = event;
        const { container } = viewer;
        const page = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>(".page");
        const before = page && container.contains(page) ? page.getBoundingClientRect() : null;
        const anchor = page && before && page.clientWidth && page.clientHeight ? {
            x: (clientX - before.left - page.clientLeft) / page.clientWidth,
            y: (clientY - before.top - page.clientTop) / page.clientHeight
        } : null;
        const previousScale = viewer.currentScale;
        window.dispatchEvent(new CustomEvent("academic-pdf-wheel-zoom"));
        // Match the VS Code PDF preview's wheel curve and redraw delay.
        const delta = Math.max(-25, Math.min(25, event.deltaY));
        viewer.updateScale({
            scaleFactor: Math.exp(-delta / 100),
            origin: [clientX, clientY],
            drawingDelay: 400
        });
        if (!page || !anchor || viewer.currentScale === previousScale || !page.isConnected) {
            return;
        }
        const after = page.getBoundingClientRect();
        const dx = after.left + page.clientLeft + page.clientWidth * anchor.x - clientX;
        const dy = after.top + page.clientTop + page.clientHeight * anchor.y - clientY;
        const oldTop = container.scrollTop;
        // The native horizontal scroll range keeps fitting pages centered and wider pages pannable to either edge.
        container.scrollBy({ left: dx, top: dy, behavior: "instant" });

        const layout = page.parentElement;
        if (!layout?.matches("#viewer:not(.scrollHorizontal, .scrollWrapped)")) {
            return;
        }
        const verticalRemainder = dy - (container.scrollTop - oldTop);
        if (verticalRemainder < -0.5) {
            layout.style.paddingTop = -verticalRemainder + "px";
        } else if (verticalRemainder > 0.5) {
            const lastPage = layout.lastElementChild!;
            const endOfFlow = lastPage.getBoundingClientRect().bottom + parseFloat(getComputedStyle(lastPage).marginBottom);
            const bottom = container.getBoundingClientRect().top + container.clientTop + container.clientHeight;
            layout.style.paddingBottom = Math.max(0, bottom - endOfFlow + verticalRemainder) + "px";
            container.scrollTop += verticalRemainder;
        }
    }

    let restoring = false;
    let fingerprint: string | undefined;
    let darkPaper = vscodeApi.getState()?.darkPaper === true;

    function saveReaderState(): void {
        if (fingerprint) {
            vscodeApi.setState({
                fingerprint,
                darkPaper,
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
                window.PDFViewerApplication?.pdfViewer?.container.focus({ preventScroll: true });
            }
        }, 0);
    }

    function initialize(app: PdfJsApplication): void {
        configureFindBar();
        preserveHorizontalCenter(app);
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

        if (!config.diffRole) {
            installDarkPaper(app, darkPaper, value => {
                darkPaper = value;
                saveReaderState();
            });
        }
        const menu = document.getElementById("secondaryToolbarButtonContainer")!;
        const fitWidth = document.createElement("button");
        fitWidth.id = "academicFitWidth";
        const label = document.createElement("span");
        label.dataset.l10nId = "pdfjs-page-scale-width";
        fitWidth.append(label);
        const center = document.createElement("button");
        center.id = "academicCenterHorizontally";
        center.setAttribute("aria-label", "Center Horizontally");
        const shortcut = document.createElement("kbd");
        shortcut.textContent = navigator.platform.startsWith("Mac") ? "Option+Home" : "Alt+Home";
        center.append("Center Horizontally", shortcut);
        for (const button of [fitWidth, center]) {
            button.type = "button";
            button.className = "toolbarButton labeled";
            button.addEventListener("click", () => {
                if (button === fitWidth) {
                    app.pdfViewer.currentScaleValue = "page-width";
                } else {
                    centerHorizontally(app.pdfViewer);
                }
                document.getElementById("secondaryToolbarToggleButton")?.click();
                app.pdfViewer.container.focus({ preventScroll: true });
            });
        }
        menu.prepend(fitWidth, center);
        pdfjsAdapter.interceptNavigation(app, recordDeparture);

        app.eventBus.on("pagesinit", () => {
            fingerprint = undefined;
            setSyncTexPageContexts(app.pdfViewer);
            resetHistory();
        });

        let scaleLoadId: number | undefined;
        const reportScale = () => {
            if (scaleLoadId !== undefined && app.pdfViewer.currentScale > 0) {
                vscodeApi.postMessage({ type: "reader.scale", loadId: scaleLoadId, scale: app.pdfViewer.currentScale });
            }
        };
        const layout = document.getElementById("viewer")!;
        const resetWheelPadding = () => {
            layout.style.paddingTop = "";
            layout.style.paddingBottom = "";
        };
        for (const event of ["scalechanging", "pagesdestroy", "resize", "scrollmodechanged", "spreadmodechanged"]) {
            app.eventBus.on(event, resetWheelPadding);
        }
        app.eventBus.on("scalechanging", reportScale);
        window.addEventListener("academic-pdf-document-loaded", event => {
            const { detail } = event;
            scaleLoadId = detail.available ? detail.loadId : undefined;
            reportScale();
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
        app.eventBus.on("pagesdestroy", () => { fingerprint = undefined; scaleLoadId = undefined; });
        for (const event of ["sidebarviewchanged", "find", "updatefindcontrolstate", "findbarclose"]) {
            app.eventBus.on(event, saveReaderState);
        }
        document.getElementById("findInput")?.addEventListener("focus", saveReaderState);

        subscribe(handleNavigationMessage);
        window.addEventListener("keydown", handleKeyDown, true);
        window.addEventListener("keyup", handleKeyUp, true);
        window.addEventListener("blur", releaseNavigationKeys);
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                releaseNavigationKeys();
            }
        });
        window.addEventListener("wheel", handleWheel, { capture: true, passive: false });
    }
}());
