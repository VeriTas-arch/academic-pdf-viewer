import { config } from "./pdfjsAdapter.js";
import { linkPreviewModifiers, normalizeLinkPreviewResolutionScale } from "../shared/protocol.js";
import { subscribe } from "./extensionMessages.js";
import { CitationPreviewDocument } from "./citationPreviewDocument.mjs";
import { CitationPreviewPopup } from "./citationPreviewPopup.js";
import { PreviewTimer, SCALE_RENDER_DEBOUNCE_MS } from "./citationPreviewTimer.js";
(function () {
    const OPEN_DELAY_MS = 200;
    const HIT_PADDING_PX = 2;
    const MIN_HIT_HEIGHT_PX = 10;
    const WHEEL_ZOOM_SUPPRESS_HOVER_MS = 260;
    const CLOSE_DELAY_MS = 180;
    class CitationPreviewController {
        _app;
        _document = null;
        _pendingPointerMoveFrame = null;
        _openTimer = new PreviewTimer();
        _loadingOverlays = new Set();
        _pageOverlays = new Map();
        _popup;
        _scaleRenderTimer = new PreviewTimer();
        _closeTimer = new PreviewTimer();
        _suppressHoverUntil = 0;
        _enabled;
        _resolutionScale;
        _modifierKey;
        _triggerActive = false;
        _usedAltForPreview = false;
        _hoveredPreview = null;
        _pointerPosition = null;
        constructor(app) {
            this._app = app;
            this._popup = new CitationPreviewPopup(app);
            this._enabled = config.linkPreviewEnabled !== false;
            this._modifierKey = linkPreviewModifiers[config.linkPreviewTrigger ?? "ctrl"];
            this._resolutionScale = normalizeLinkPreviewResolutionScale(config.linkPreviewResolutionScale);
        }
        initialize() {
            const popup = this._popup.element;
            popup.addEventListener("pointerenter", () => this._closeTimer.cancel());
            popup.addEventListener("pointerleave", () => {
                if (!this._triggerActive) {
                    this._scheduleClose();
                }
            });
            window.addEventListener("pointerdown", event => {
                if ((this._triggerActive || this._hoveredPreview) && event.target instanceof Node && !popup.contains(event.target)) {
                    this._deactivateTrigger();
                }
            }, true);
            const refresh = () => this._popup.refresh();
            const resetHover = () => {
                this._pointerPosition = null;
                this._deactivateTrigger();
            };
            const observer = new ResizeObserver(refresh);
            observer.observe(popup);
            window.addEventListener("resize", refresh);
            document.addEventListener("visibilitychange", () => {
                if (document.hidden) {
                    resetHover();
                    this._popup.releaseImages();
                }
            });
            let media;
            const watchDensity = () => {
                media?.removeEventListener("change", watchDensity);
                media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
                media.addEventListener("change", watchDensity);
                refresh();
            };
            watchDensity();
            window.addEventListener("pagehide", event => {
                if (event.persisted) {
                    return;
                }
                observer.disconnect();
                media.removeEventListener("change", watchDensity);
                window.removeEventListener("resize", refresh);
                this._hidePopup();
                this._popup.clearCache();
            });
            const resetDocument = (pdfDocument) => {
                this._document = pdfDocument && new CitationPreviewDocument(pdfDocument);
                this._loadingOverlays = new Set();
                this._hidePopup();
                this._popup.clearCache();
                this._hoveredPreview = null;
                this._resetLinkOverlays();
            };
            this._app.eventBus.on("pagesdestroy", () => resetDocument(null));
            this._app.eventBus.on("pagesinit", () => resetDocument(this._app.pdfDocument));
            this._app.eventBus.on("pagerender", () => {
                // PDF.js evicts old page layers when a new view enters its render buffer.
                for (const [page, { layer }] of this._pageOverlays) {
                    if (layer.parentElement !== page) {
                        this._pageOverlays.delete(page);
                    }
                }
            });
            this._app.eventBus.on("pagerendered", (event) => {
                if (!this._enabled) {
                    return;
                }
                if (event.cssTransform) {
                    this._scheduleLinkOverlays();
                    return;
                }
                this._renderLinkOverlays(event.pageNumber);
            });
            this._app.eventBus.on("scalechanged", () => {
                this._hidePopup();
                if (this._enabled) {
                    this._scheduleLinkOverlays();
                }
            });
            window.addEventListener("academic-pdf-wheel-zoom", () => {
                this._suppressHoverUntil = performance.now() + WHEEL_ZOOM_SUPPRESS_HOVER_MS;
                this._hidePopup();
                this._openHoveredPreview(true);
            });
            subscribe(message => {
                if (message.type === "linkPreview.configure") {
                    this._configure(message);
                }
            });
            window.addEventListener("keydown", event => {
                if (event.key === "Alt" && !event.repeat) {
                    this._usedAltForPreview = false;
                }
                if (event.key === "Escape" && this._hoveredPreview) {
                    if (this._popup.open) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                    if (this._modifierKey === null) {
                        // Keep the hover target until the pointer leaves the dismissed link.
                        this._hidePopup();
                    }
                    else {
                        this._deactivateTrigger();
                    }
                    return;
                }
                if (!this._enabled || event.key !== this._modifierKey || event.repeat) {
                    return;
                }
                this._triggerActive = true;
                if (this._popup.interacting) {
                    return;
                }
                this._syncPreviewTarget();
                this._openHoveredPreview(true);
            }, true);
            document.addEventListener("focusin", event => {
                if (event.target instanceof HTMLAnchorElement && event.target.matches(":focus-visible")) {
                    this._pointerPosition = null;
                    if (this._enabled && this._modifierKey === null) {
                        this._triggerActive = true;
                    }
                }
                if (this._triggerActive && this._useFocusedLink()) {
                    this._openHoveredPreview(this._modifierKey !== null);
                }
            });
            document.addEventListener("focusout", event => {
                if (event.target === this._hoveredPreview?.anchor) {
                    this._setHoveredPreview(null);
                }
            });
            window.addEventListener("keyup", event => {
                if (event.key === "Alt" && this._usedAltForPreview) {
                    // A standalone Alt release would move focus to the VS Code menu.
                    this._usedAltForPreview = false;
                    event.preventDefault();
                    event.stopPropagation();
                }
                if (event.key === this._modifierKey) {
                    this._deactivateTrigger(true);
                }
            }, true);
            window.addEventListener("blur", resetHover);
            this._app.pdfViewer.container.addEventListener("scroll", () => {
                if (this._modifierKey === null && this._triggerActive && this._pointerPosition) {
                    this._deactivateTrigger();
                }
            }, { passive: true });
            window.addEventListener("pointermove", event => {
                this._pointerPosition = { x: event.clientX, y: event.clientY };
                if (!this._enabled || event.pointerType === "touch") {
                    return;
                }
                if (this._modifierKey && !event.getModifierState(this._modifierKey)) {
                    if (this._triggerActive) {
                        this._deactivateTrigger(true);
                    }
                    return;
                }
                if (event.buttons) {
                    return;
                }
                this._triggerActive = true;
                if (this._pendingPointerMoveFrame !== null) {
                    return;
                }
                this._pendingPointerMoveFrame = requestAnimationFrame(() => {
                    this._pendingPointerMoveFrame = null;
                    if (this._triggerActive && this._syncHoveredPreviewAtPointer()) {
                        this._openHoveredPreview();
                    }
                });
            }, { capture: true, passive: true });
            window.addEventListener("pointerout", event => {
                if (event.relatedTarget === null) {
                    resetHover();
                }
            }, true);
        }
        _openHoveredPreview(immediate = false) {
            const hovered = this._hoveredPreview;
            if (!this._enabled || !this._triggerActive || !hovered?.anchor.isConnected) {
                return;
            }
            if (this._modifierKey === "Alt") {
                this._usedAltForPreview = true;
            }
            const suppressedForMs = this._suppressHoverUntil - performance.now();
            if (suppressedForMs > 0) {
                this._openTimer.schedule(Math.ceil(suppressedForMs) + 1, () => {
                    if (this._hoveredPreview === hovered) {
                        this._openHoveredPreview(true);
                    }
                });
                return;
            }
            const open = () => {
                if (this._triggerActive && this._hoveredPreview === hovered && this._document) {
                    void this._popup.show({
                        source: this._document, anchor: hovered.anchor, dest: hovered.link.dest,
                        resolutionScale: this._resolutionScale
                    });
                }
            };
            if (immediate) {
                this._openTimer.cancel();
                open();
            }
            else {
                this._openTimer.schedule(OPEN_DELAY_MS, open);
            }
        }
        _deactivateTrigger(allowExcerptInteraction = false) {
            this._triggerActive = false;
            if (allowExcerptInteraction && this._popup.interacting) {
                return;
            }
            if (this._hoveredPreview) {
                this._setHoveredPreview(null);
            }
            else {
                this._hidePopup();
            }
        }
        _configure({ enabled, trigger, resolutionScale }) {
            const modifier = trigger === undefined ? this._modifierKey : linkPreviewModifiers[trigger];
            const normalizedScale = normalizeLinkPreviewResolutionScale(resolutionScale);
            const enabledChanged = this._enabled !== enabled;
            const resolutionChanged = this._resolutionScale !== normalizedScale;
            if (!enabledChanged && !resolutionChanged && modifier === this._modifierKey) {
                return;
            }
            this._enabled = enabled;
            this._resolutionScale = normalizedScale;
            this._modifierKey = modifier;
            this._deactivateTrigger();
            if (resolutionChanged || !enabled) {
                this._popup.clearCache();
            }
            if (enabledChanged) {
                this._resetLinkOverlays();
            }
            if (enabled && modifier === null && document.hasFocus()) {
                this._triggerActive = true;
                this._syncPreviewTarget();
                this._openHoveredPreview();
            }
        }
        _scheduleLinkOverlays() {
            this._scaleRenderTimer.schedule(SCALE_RENDER_DEBOUNCE_MS, () => this._renderCachedLinkOverlays());
        }
        _renderCachedLinkOverlays() {
            if (!this._enabled || !this._document) {
                return;
            }
            for (const { id, renderingState } of this._app.pdfViewer.getCachedPageViews()) {
                if (renderingState === 3) {
                    this._renderLinkOverlays(id);
                }
            }
        }
        async _renderLinkOverlays(pageNumber) {
            const source = this._document;
            if (!this._enabled || !source) {
                return;
            }
            const pageView = this._app.pdfViewer.getPageView(pageNumber - 1);
            if (!pageView?.div || !pageView.viewport) {
                return;
            }
            const overlay = this._pageOverlays.get(pageView.div);
            if (overlay?.viewport === pageView.viewport && overlay.layer.parentElement === pageView.div) {
                return;
            }
            const loading = this._loadingOverlays;
            if (loading.has(pageView)) {
                return;
            }
            loading.add(pageView);
            let annotations;
            try {
                annotations = await source.getAnnotations(pageNumber);
            }
            catch (error) {
                if (this._document === source) {
                    console.warn("Failed to read PDF link annotations.", error);
                }
                return;
            }
            finally {
                loading.delete(pageView);
            }
            if (!this._enabled || this._document !== source || !this._app.pdfViewer.getCachedPageViews().has(pageView)) {
                return;
            }
            overlay?.layer.remove();
            this._pageOverlays.delete(pageView.div);
            if (this._hoveredPreview && !this._hoveredPreview.anchor.isConnected) {
                this._setHoveredPreview(null);
            }
            this._appendLinkLayer(pageView, annotations.filter(isInternalLinkAnnotation));
            if (this._triggerActive) {
                const previous = this._hoveredPreview;
                this._syncPreviewTarget();
                if (this._hoveredPreview !== previous) {
                    this._openHoveredPreview(this._modifierKey !== null);
                }
            }
        }
        _appendLinkLayer({ div, viewport }, annotations) {
            if (!annotations.length) {
                return;
            }
            const layer = document.createElement("div");
            layer.className = "academic-citation-layer";
            const links = new Map();
            layer.addEventListener("click", event => {
                const link = event.target instanceof HTMLElement && links.get(event.target);
                if (link) {
                    event.preventDefault();
                    event.stopPropagation();
                    this._hidePopup();
                    this._app.pdfLinkService.goToDestination(link.dest);
                }
            });
            // The paper resizes immediately, before PDF.js redraws its layers after a wheel gesture.
            const { width, height } = viewport;
            for (const { id, rect: bounds, dest } of annotations) {
                const rect = viewportRect(viewport, bounds);
                const overlay = document.createElement("span");
                overlay.className = "academic-citation-link";
                overlay.setAttribute("aria-hidden", "true");
                if (id) {
                    overlay.dataset.linkId = id;
                }
                overlay.style.left = `${100 * rect.left / width}%`;
                overlay.style.top = `${100 * rect.top / height}%`;
                overlay.style.width = `${100 * rect.width / width}%`;
                overlay.style.height = `${100 * rect.height / height}%`;
                links.set(overlay, { rect, dest });
                layer.append(overlay);
            }
            div.append(layer);
            this._pageOverlays.set(div, { layer, viewport, links });
        }
        _syncPreviewTarget() {
            if (!this._pointerPosition && this._useFocusedLink()) {
                return;
            }
            this._syncHoveredPreviewAtPointer();
            if (!this._hoveredPreview) {
                this._useFocusedLink();
            }
        }
        _useFocusedLink() {
            const anchor = document.activeElement;
            if (!(anchor instanceof HTMLAnchorElement) || !anchor.matches(".linkAnnotation[data-internal-link] a:focus-visible")) {
                return false;
            }
            const id = anchor.closest("[data-annotation-id]")?.dataset.annotationId;
            const page = anchor.closest(".page");
            if (!id || !page) {
                return false;
            }
            const overlay = page.querySelector(`.academic-citation-link[data-link-id="${CSS.escape(id)}"]`);
            const link = overlay && this._pageOverlays.get(page)?.links.get(overlay);
            if (!link) {
                return false;
            }
            this._closeTimer.cancel();
            this._setHoveredPreview({ anchor, link });
            return true;
        }
        _syncHoveredPreviewAtPointer() {
            const point = this._pointerPosition;
            // After a focus change the cursor can already be over a link before our first pointermove.
            const elements = point ? document.elementsFromPoint(point.x, point.y)
                : [...document.querySelectorAll(".academic-citation-link:hover, .academic-citation-popup:hover")];
            const popupOpen = this._popup.open;
            if (popupOpen && elements.some(element => this._popup.element.contains(element))) {
                this._closeTimer.cancel();
                return false;
            }
            let anchor = null;
            let page = null;
            for (const element of elements) {
                anchor ??= element.closest(".academic-citation-link");
                page ??= element.closest(".page");
                if (anchor && page) {
                    break;
                }
            }
            const overlay = page && this._pageOverlays.get(page);
            if (!anchor && page && overlay && point) {
                const pageRect = page.getBoundingClientRect();
                const x = (point.x - pageRect.left - page.clientLeft) * overlay.viewport.width / page.clientWidth;
                const y = (point.y - pageRect.top - page.clientTop) * overlay.viewport.height / page.clientHeight;
                for (const [candidate, { rect }] of overlay.links) {
                    if (x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height) {
                        anchor = candidate;
                        break;
                    }
                }
            }
            const link = anchor && overlay?.links.get(anchor);
            if (anchor && link) {
                this._closeTimer.cancel();
                return this._setHoveredPreview({ anchor, link });
            }
            if (popupOpen && this._hoveredPreview) {
                this._scheduleClose();
                return false;
            }
            this._closeTimer.cancel();
            return this._setHoveredPreview(null);
        }
        _setHoveredPreview(hovered) {
            if (this._hoveredPreview?.anchor === hovered?.anchor) {
                return false;
            }
            this._hoveredPreview?.anchor.classList.remove("is-pointer-over");
            if (this._hoveredPreview) {
                this._hidePopup();
            }
            this._hoveredPreview = hovered;
            hovered?.anchor.classList.add("is-pointer-over");
            return true;
        }
        _hidePopup() {
            this._popup.hide();
            this._openTimer.cancel();
            this._closeTimer.cancel();
            this._cancelPendingPointerMoveFrame();
        }
        _scheduleClose() {
            if (this._closeTimer.pending) {
                return;
            }
            this._closeTimer.schedule(CLOSE_DELAY_MS, () => {
                if (this._popup.hasExcerptSelection) {
                    return;
                }
                if (this._pointerPosition && this._popup.open) {
                    const { x, y } = this._pointerPosition;
                    const rect = this._popup.element.getBoundingClientRect();
                    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
                        return;
                    }
                }
                this._setHoveredPreview(null);
            });
        }
        _cancelPendingPointerMoveFrame() {
            if (this._pendingPointerMoveFrame === null) {
                return;
            }
            cancelAnimationFrame(this._pendingPointerMoveFrame);
            this._pendingPointerMoveFrame = null;
        }
        _resetLinkOverlays() {
            this._scaleRenderTimer.cancel();
            for (const { layer } of this._pageOverlays.values()) {
                layer.remove();
            }
            this._pageOverlays.clear();
            this._renderCachedLinkOverlays();
        }
    }
    function isInternalLinkAnnotation(annotation) {
        return annotation.subtype === "Link"
            && (Array.isArray(annotation.dest)
                || typeof annotation.dest === "string" && annotation.dest.length > 0)
            && Array.isArray(annotation.rect);
    }
    function viewportRect(viewport, pdfRect) {
        const [x1, y1] = viewport.convertToViewportPoint(pdfRect[0], pdfRect[1]);
        const [x2, y2] = viewport.convertToViewportPoint(pdfRect[2], pdfRect[3]);
        const left = Math.min(x1, x2);
        const top = Math.min(y1, y2);
        const width = Math.abs(x2 - x1);
        const height = Math.abs(y2 - y1);
        const extraHeight = Math.max(0, MIN_HIT_HEIGHT_PX - height) / 2;
        return {
            left: left - HIT_PADDING_PX,
            top: top - HIT_PADDING_PX - extraHeight,
            width: width + HIT_PADDING_PX * 2,
            height: height + HIT_PADDING_PX * 2 + extraHeight * 2
        };
    }
    window.addEventListener("academic-pdf-viewer-ready", () => {
        new CitationPreviewController(window.PDFViewerApplication).initialize();
    }, { once: true });
}());
