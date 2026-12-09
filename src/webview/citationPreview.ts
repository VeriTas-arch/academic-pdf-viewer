/// <reference path="./globals.d.ts" />

import { linkPreviewModifiers, normalizeLinkPreviewResolutionScale, type ExtensionMessage } from "../shared/protocol.js";
import { subscribe } from "./extensionMessages.js";
import { CitationPreviewImageCache, type ImagePreview } from "./citationPreviewImageCache.mjs";
import { CitationPreviewDocument, destinationPoint, type ResolvedDestination } from "./citationPreviewDocument.mjs";

(function () {
    interface PreviewLink {
        rect: ViewportRect;
        dest: PdfJsDestination;
    }

    type InternalLinkAnnotation = PdfJsAnnotation & {
        dest: PdfJsDestination;
        rect: number[];
    };

    interface HoveredPreview {
        anchor: HTMLElement;
        link: PreviewLink;
    }

    const OPEN_DELAY_MS = 200;
    const MAX_PREVIEW_PIXELS = 25600000;
    const MAX_PREVIEW_DIMENSION = 16384;
    const MAX_PREVIEW_DISPLAY_WIDTH = 760;
    const PREVIEW_VIEWPORT_MARGIN = 16;
    const HIT_PADDING_PX = 2;
    const MIN_HIT_HEIGHT_PX = 10;
    const SCALE_RENDER_DEBOUNCE_MS = 140;
    const WHEEL_ZOOM_SUPPRESS_HOVER_MS = 260;
    const CLOSE_DELAY_MS = 180;
    const pdfjsAdapter = window.academicPdfJsAdapter;
    const loadingPreview = "Loading preview…";
    const noNearbyText = "No nearby text found.";

    class PreviewTimer {
        private id?: number;

        get pending(): boolean {
            return this.id !== undefined;
        }

        schedule(delay: number, run: () => void): void {
            this.cancel();
            this.id = window.setTimeout(() => {
                this.id = undefined;
                run();
            }, delay);
        }

        cancel(): void {
            if (this.id !== undefined) {
                window.clearTimeout(this.id);
                this.id = undefined;
            }
        }
    }

    class CitationPreviewController {
        _app: PdfJsApplication;
        _document: CitationPreviewDocument | null = null;
        _pendingPointerMoveFrame: number | null = null;
        readonly _openTimer = new PreviewTimer();
        readonly _imageCache = new CitationPreviewImageCache();
        _loadingOverlays = new Set<PdfJsPageView>();
        _pageOverlays = new Map<HTMLElement, { layer: HTMLElement; viewport: PdfJsViewport; links: Map<HTMLElement, PreviewLink> }>();
        _previewRequestId: number = 0;
        _popup: HTMLDivElement;
        readonly _header = popupPart("meta");
        readonly _pageLabel = document.createElement("span");
        readonly _copyButton = document.createElement("button");
        readonly _copyFeedbackTimer = new PreviewTimer();
        readonly _excerpt = popupPart("text");
        readonly _caption = popupPart("caption");
        readonly _scaleRenderTimer = new PreviewTimer();
        readonly _closeTimer = new PreviewTimer();
        _suppressHoverUntil: number = 0;
        _activeRenderTask: PdfJsRenderTask | null = null;
        _enabled: boolean;
        _resolutionScale: number;
        _modifierKey: string | null;
        _triggerActive = false;
        _usedAltForPreview = false;
        _hoveredPreview: HoveredPreview | null = null;
        _pointerPosition: { x: number; y: number } | null = null;
        readonly _refreshTimer = new PreviewTimer();
        _displayWidth = 0;
        _displayDensity = 0;

        constructor(app: PdfJsApplication) {
            const config = window.academicViewerConfiguration;
            this._app = app;
            this._copyButton.type = "button";
            this._copyButton.className = "academic-citation-popup__copy";
            this._copyButton.hidden = true;
            this._setCopyFeedback("Copy excerpt");
            this._copyButton.addEventListener("click", () => { void this._copyExcerpt(); });
            this._header.append(this._pageLabel);
            this._caption.append(this._excerpt, this._copyButton);
            this._popup = this._createPopup();
            this._enabled = config.linkPreviewEnabled !== false;
            this._modifierKey = linkPreviewModifiers[config.linkPreviewTrigger ?? "ctrl"];
            this._resolutionScale = normalizeLinkPreviewResolutionScale(config.linkPreviewResolutionScale);
        }

        initialize(): void {
            const refresh = () => {
                if (this._hoveredPreview && this._popup.classList.contains("is-open")) {
                    this._positionPopup(this._hoveredPreview.anchor);
                }
                this._schedulePreviewRefresh();
            };
            const resetHover = () => {
                this._pointerPosition = null;
                this._deactivateTrigger();
            };
            const observer = new ResizeObserver(refresh);
            observer.observe(this._popup);
            window.addEventListener("resize", refresh);
            document.addEventListener("visibilitychange", () => {
                if (document.hidden) {
                    this._imageCache.cancelScheduledEncoding();
                    resetHover();
                    this._imageCache.releaseDecoded();
                }
            });
            let media: MediaQueryList;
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
                this._imageCache.clear();
            });
            const resetDocument = (pdfDocument: PdfJsDocument | null) => {
                this._document = pdfDocument && new CitationPreviewDocument(pdfDocument);
                this._loadingOverlays = new Set();
                this._hidePopup();
                this._imageCache.clear();
                this._scaleRenderTimer.cancel();
                this._hoveredPreview = null;
                this._clearAllOverlays();
                if (pdfDocument && this._enabled) {
                    this._renderCachedLinkOverlays();
                }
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
            this._app.eventBus.on("pagerendered", (event: { pageNumber: number; cssTransform?: boolean }) => {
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
                    if (this._modifierKey === null) {
                        // Keep the hover target until the pointer leaves the dismissed link.
                        this._hidePopup();
                    } else {
                        this._deactivateTrigger();
                    }
                    return;
                }
                if (!this._enabled || event.key !== this._modifierKey || event.repeat) {
                    return;
                }
                this._triggerActive = true;
                if (this._popup.matches(":hover") || this._hasExcerptSelection()) {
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

        _openHoveredPreview(immediate = false): void {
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
                if (this._triggerActive && this._hoveredPreview === hovered) {
                    this._showPopup(hovered.anchor, hovered.link);
                }
            };
            if (immediate) {
                this._openTimer.cancel();
                open();
            } else {
                this._openTimer.schedule(OPEN_DELAY_MS, open);
            }
        }

        _deactivateTrigger(allowExcerptInteraction = false): void {
            this._triggerActive = false;
            if (allowExcerptInteraction && (this._popup.matches(":hover") || this._hasExcerptSelection())) {
                return;
            }
            if (this._hoveredPreview) {
                this._setHoveredPreview(null);
            } else {
                this._hidePopup();
            }
        }

        _hasExcerptSelection(): boolean {
            const selection = document.getSelection();
            return !!selection && !selection.isCollapsed && this._excerpt.contains(selection.anchorNode);
        }

        _configure({ enabled, trigger, resolutionScale }: ExtensionMessage<"linkPreview.configure">): void {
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
                this._imageCache.clear();
            }
            if (enabledChanged) {
                this._scaleRenderTimer.cancel();
                this._clearAllOverlays();
                if (enabled) {
                    this._renderCachedLinkOverlays();
                }
            }
            if (enabled && modifier === null && document.hasFocus()) {
                this._triggerActive = true;
                this._syncPreviewTarget();
                this._openHoveredPreview();
            }
        }

        _scheduleLinkOverlays(): void {
            this._scaleRenderTimer.schedule(SCALE_RENDER_DEBOUNCE_MS, () => this._renderCachedLinkOverlays());
        }

        _renderCachedLinkOverlays(): void {
            if (!this._enabled) {
                return;
            }
            for (const { id, renderingState } of this._app.pdfViewer.getCachedPageViews()) {
                if (renderingState === 3) {
                    this._renderLinkOverlays(id);
                }
            }
        }

        async _renderLinkOverlays(pageNumber: number): Promise<void> {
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
            let annotations: PdfJsAnnotation[];
            try {
                annotations = await source.getAnnotations(pageNumber);
            } catch (error) {
                if (this._document === source) {
                    console.warn("Failed to read PDF link annotations.", error);
                }
                return;
            } finally {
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
            for (const annotation of annotations) {
                if (!isInternalLinkAnnotation(annotation)) {
                    continue;
                }
                this._appendOverlay(pageView, annotation);
            }
            if (this._triggerActive) {
                const previous = this._hoveredPreview;
                this._syncPreviewTarget();
                if (this._hoveredPreview !== previous) {
                    this._openHoveredPreview(this._modifierKey !== null);
                }
            }
        }

        _appendOverlay(pageView: PdfJsPageView, annotation: InternalLinkAnnotation): void {
            const rect = viewportRect(pageView.viewport, annotation.rect);
            if (!rect || rect.width <= 0 || rect.height <= 0) {
                return;
            }
            let pageOverlay = this._pageOverlays.get(pageView.div);
            if (!pageOverlay) {
                const layer = document.createElement("div");
                layer.className = "academic-citation-layer";
                const links = new Map<HTMLElement, PreviewLink>();
                layer.addEventListener("click", event => {
                    const anchor = event.target instanceof Element && event.target.closest<HTMLElement>(".academic-citation-link");
                    const link = anchor && links.get(anchor);
                    if (link) {
                        event.preventDefault();
                        event.stopPropagation();
                        this._hidePopup();
                        this._app.pdfLinkService.goToDestination(link.dest);
                    }
                });
                pageView.div.append(layer);
                pageOverlay = { layer, viewport: pageView.viewport, links };
                this._pageOverlays.set(pageView.div, pageOverlay);
            }

            const overlay = document.createElement("span");
            overlay.className = "academic-citation-link";
            overlay.setAttribute("aria-hidden", "true");
            if (annotation.id) {
                overlay.dataset.linkId = annotation.id;
            }
            // The paper resizes immediately, before PDF.js redraws its layers after a wheel gesture.
            const { width, height } = pageView.viewport;
            overlay.style.left = `${100 * rect.left / width}%`;
            overlay.style.top = `${100 * rect.top / height}%`;
            overlay.style.width = `${100 * rect.width / width}%`;
            overlay.style.height = `${100 * rect.height / height}%`;

            pageOverlay.links.set(overlay, { rect, dest: annotation.dest });
            pageOverlay.layer.append(overlay);
        }

        _syncPreviewTarget(): void {
            if (!this._pointerPosition && this._useFocusedLink()) {
                return;
            }
            this._syncHoveredPreviewAtPointer();
            if (!this._hoveredPreview) {
                this._useFocusedLink();
            }
        }

        _useFocusedLink(): boolean {
            const anchor = document.activeElement;
            if (!(anchor instanceof HTMLAnchorElement) || !anchor.matches(".linkAnnotation[data-internal-link] a:focus-visible")) {
                return false;
            }
            const id = anchor.closest<HTMLElement>("[data-annotation-id]")?.dataset.annotationId;
            const page = anchor.closest<HTMLElement>(".page");
            if (!id || !page) {
                return false;
            }
            const overlay = page.querySelector<HTMLElement>(`.academic-citation-link[data-link-id="${CSS.escape(id)}"]`);
            const link = overlay && this._pageOverlays.get(page)?.links.get(overlay);
            if (!link) {
                return false;
            }
            this._closeTimer.cancel();
            this._setHoveredPreview({ anchor, link });
            return true;
        }

        _syncHoveredPreviewAtPointer(): boolean {
            const point = this._pointerPosition;
            // After a focus change the cursor can already be over a link before our first pointermove.
            const elements = point ? document.elementsFromPoint(point.x, point.y)
                : [...document.querySelectorAll(".academic-citation-link:hover, .academic-citation-popup:hover")];
            const popupOpen = this._popup.classList.contains("is-open");
            if (popupOpen && elements.some(element => this._popup.contains(element))) {
                this._closeTimer.cancel();
                return false;
            }
            let anchor: HTMLElement | null = null;
            let page: HTMLElement | null = null;
            for (const element of elements) {
                anchor ??= element.closest<HTMLElement>(".academic-citation-link");
                page ??= element.closest<HTMLElement>(".page");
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

        _setHoveredPreview(hovered: HoveredPreview | null): boolean {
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

        _getPreviewDensity(): number {
            return this._resolutionScale || Math.max(2, window.devicePixelRatio || 1);
        }

        _schedulePreviewRefresh(): void {
            if (!this._popup.classList.contains("is-open") || !this._imageCache.displayed) {
                return;
            }
            const width = this._getPreviewDisplayWidth();
            const density = this._getPreviewDensity();
            const requiredWidth = Math.min(Math.ceil(width * density), this._imageCache.displayed.maxPixelWidth);
            if (Math.abs(width - this._displayWidth) < 0.5 && density === this._displayDensity
                && this._imageCache.displayed.pixelWidth >= requiredWidth) {
                return;
            }
            this._refreshTimer.schedule(SCALE_RENDER_DEBOUNCE_MS, () => {
                const hovered = this._hoveredPreview;
                if (hovered && this._popup.classList.contains("is-open")) {
                    void this._showPopup(hovered.anchor, hovered.link, true);
                }
            });
        }

        async _showPopup(anchor: HTMLElement, link: PreviewLink, preserveScroll = false): Promise<void> {
            const source = this._document;
            if (!source || this._isHoverSuppressed()) {
                return;
            }
            this._cancelActiveRenderTask();
            const requestId = ++this._previewRequestId;
            const destination = await source.resolveDestination(link.dest).catch((error: unknown): null => {
                console.warn("Failed to resolve PDF link destination.", error);
                return null;
            });
            if (!destination || requestId !== this._previewRequestId || this._isHoverSuppressed()) {
                return;
            }

            this._popup.classList.add("is-open");
            this._pageLabel.textContent = `Page ${destination.pageNumber}`;
            const excerpt = source.getExcerpt(destination);
            const cachedImage = this._imageCache.get(destination.pageNumber);
            if (!preserveScroll && cachedImage) {
                this._renderPopupContent(destination, typeof excerpt === "string" ? excerpt : loadingPreview, cachedImage, anchor);
            } else if (!preserveScroll) {
                this._imageCache.display(null);
                const preview = popupPart("preview");
                const loading = popupPart("loading");
                loading.textContent = loadingPreview;
                preview.append(loading);
                this._popup.replaceChildren(this._header, preview);
            }
            this._positionPopup(anchor);

            const [text, image] = await Promise.all([
                Promise.resolve(excerpt).catch((error: unknown): string => {
                    console.warn("Failed to render PDF link text preview.", error);
                    return "";
                }),
                this._getImagePreview(source, destination.pageNumber, requestId, cachedImage).catch((error: unknown): null => {
                    console.warn("Failed to render PDF link image preview.", error);
                    return null;
                })
            ]);
            if (requestId !== this._previewRequestId || this._isHoverSuppressed()) {
                if (image && "canvas" in image) {
                    this._imageCache.releaseUnusedCanvas(image);
                }
                return;
            }
            if (!image && this._imageCache.displayed) {
                return;
            }
            if (image && image === cachedImage && !preserveScroll) {
                this._setExcerpt(text);
                this._positionPopup(anchor);
                return;
            }
            this._renderPopupContent(
                destination,
                text,
                image,
                anchor,
                preserveScroll || Boolean(cachedImage)
            );
        }

        _renderPopupContent(
            destination: ResolvedDestination,
            text: string,
            image: ImagePreview | null,
            anchor: HTMLElement,
            preserveScroll = false
        ): void {
            const previous = this._popup.querySelector<HTMLElement>(".academic-citation-popup__preview");
            const scroll = preserveScroll && previous && this._displayWidth > 0
                ? { top: previous.scrollTop / this._displayWidth, left: previous.scrollLeft / this._displayWidth }
                : null;
            const surface = this._imageCache.display(image);
            this._setExcerpt(text);
            previous?.remove();
            if (!this._caption.isConnected) {
                this._popup.append(this._caption);
            }
            if (!this._header.isConnected) {
                this._popup.prepend(this._header);
            }
            if (image && surface) {
                const preview = popupPart("preview");
                const content = document.createElement("div");
                content.style.position = "relative";
                surface.className = "academic-citation-popup__image";
                surface.setAttribute("aria-hidden", "true");
                content.append(surface);
                preview.append(content);
                this._caption.before(preview);
                this._scrollPreviewToDestination(preview, surface, image, destination, anchor, scroll);
            } else {
                requestAnimationFrame(() => this._positionPopup(anchor));
            }
            this._displayWidth = this._getPreviewDisplayWidth();
            this._displayDensity = this._getPreviewDensity();
        }

        _setExcerpt(text: string): void {
            const content = text || noNearbyText;
            this._copyButton.hidden = !text || text === loadingPreview;
            if (this._excerpt.textContent !== content) {
                this._excerpt.textContent = content;
                this._excerpt.scrollTop = 0;
            }
        }

        async _copyExcerpt(): Promise<void> {
            const text = this._excerpt.textContent;
            if (!text || this._copyButton.hidden) {
                return;
            }
            const requestId = this._previewRequestId;
            let feedback: string;
            try {
                await navigator.clipboard.writeText(text);
                feedback = "Copied";
            } catch {
                feedback = "Copy failed. Select the excerpt and use the copy shortcut.";
            }
            if (requestId === this._previewRequestId) {
                this._setCopyFeedback(feedback);
                this._copyFeedbackTimer.schedule(1800, () => this._setCopyFeedback("Copy excerpt"));
            }
        }

        _setCopyFeedback(label: string): void {
            this._copyButton.title = label;
            this._copyButton.setAttribute("aria-label", label);
            this._copyButton.classList.toggle("is-copied", label === "Copied");
        }

        _isHoverSuppressed(): boolean {
            return performance.now() < this._suppressHoverUntil;
        }

        _hidePopup(): void {
            this._copyFeedbackTimer.cancel();
            this._setCopyFeedback("Copy excerpt");
            this._copyButton.hidden = true;
            this._refreshTimer.cancel();
            this._previewRequestId++;
            this._cancelActiveRenderTask();
            this._openTimer.cancel();
            this._closeTimer.cancel();
            this._cancelPendingPointerMoveFrame();
            this._popup.classList.remove("is-open");
            this._popup.replaceChildren();
            this._excerpt.textContent = "";
            this._imageCache.display(null);
        }

        _scheduleClose(): void {
            if (this._closeTimer.pending) {
                return;
            }
            this._closeTimer.schedule(CLOSE_DELAY_MS, () => {
                if (this._hasExcerptSelection()) {
                    return;
                }
                if (this._pointerPosition && this._popup.classList.contains("is-open")) {
                    const { x, y } = this._pointerPosition;
                    const rect = this._popup.getBoundingClientRect();
                    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
                        return;
                    }
                }
                this._setHoveredPreview(null);
            });
        }

        _cancelPendingPointerMoveFrame(): void {
            if (this._pendingPointerMoveFrame === null) {
                return;
            }
            cancelAnimationFrame(this._pendingPointerMoveFrame);
            this._pendingPointerMoveFrame = null;
        }

        _createPopup(): HTMLDivElement {
            const popup = document.createElement("div");
            popup.className = "academic-citation-popup";
            popup.draggable = false;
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
            popup.addEventListener("dragstart", preventDefaultDrag);
            popup.addEventListener("wheel", event => {
                if (!event.ctrlKey && !event.metaKey) {
                    return;
                }
                const scrollTarget = event.target instanceof Element
                    ? event.target.closest<HTMLElement>(".academic-citation-popup__preview, .academic-citation-popup__text") ?? popup
                    : popup;
                const deltaScale = event.deltaMode === WheelEvent.DOM_DELTA_LINE
                    ? 16
                    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
                        ? scrollTarget.clientHeight
                        : 1;
                scrollTarget.scrollLeft += event.deltaX * deltaScale;
                scrollTarget.scrollTop += event.deltaY * deltaScale;
                event.preventDefault();
                event.stopPropagation();
            }, { passive: false });
            document.body.append(popup);
            return popup;
        }

        _scrollPreviewToDestination(
            preview: HTMLElement,
            previewImage: HTMLElement,
            image: ImagePreview,
            destination: ResolvedDestination,
            anchor: HTMLElement,
            scroll: { top: number; left: number } | null = null
        ): void {
            const point = destinationPoint(destination, image.viewport);
            const x = point.x === null ? 0 : clamp((point.x - image.crop.left) / image.crop.width, 0, 1);
            const y = point.y === null ? 0 : clamp((point.y - image.crop.top) / image.crop.height, 0, 1);
            const target = document.createElement("div");
            target.className = "academic-citation-popup__target";
            target.setAttribute("aria-hidden", "true");
            Object.assign(target.style, {
                left: `clamp(0px, calc(${x * 100}% - 10px), 100% - 20px)`,
                top: `clamp(0px, calc(${y * 100}% - 10px), 100% - 20px)`
            });
            previewImage.after(target);
            const settlePreview = () => {
                if (!preview.isConnected || this._imageCache.displayed !== image) {
                    return;
                }
                this._positionPopup(anchor);
                const width = this._getPreviewDisplayWidth();
                preview.scrollTop = scroll ? scroll.top * width
                    : Math.max(0, preview.scrollHeight * y - preview.clientHeight * 0.32);
                preview.scrollLeft = scroll ? scroll.left * width
                    : Math.max(0, preview.scrollWidth * x - preview.clientWidth * 0.5);
                this._schedulePreviewRefresh();
            };
            // Explicit image dimensions make layout available before PNG decoding completes.
            requestAnimationFrame(settlePreview);
        }

        _positionPopup(anchor: HTMLElement): void {
            if (!anchor.isConnected) {
                return;
            }
            const rect = anchor.getBoundingClientRect();
            const margin = PREVIEW_VIEWPORT_MARGIN / 2;
            const width = this._popup.getBoundingClientRect().width;
            const roomRight = window.innerWidth - rect.right - 2 * margin;
            const fitsBeside = width <= Math.max(roomRight, rect.left - 2 * margin);
            const above = rect.top - 2 * margin;
            const below = window.innerHeight - rect.bottom - 2 * margin;
            const verticalRoom = Math.max(above, below);
            const maxHeight = fitsBeside ? window.innerHeight - 2 * margin : verticalRoom;
            this._popup.style.setProperty("--preview-available-height", `${Math.max(0, maxHeight)}px`);
            const height = this._popup.getBoundingClientRect().height;
            let left = rect.left;
            let top: number;
            if (!fitsBeside || height <= verticalRoom) {
                top = height <= below || below >= above ? rect.bottom + margin : rect.top - margin - height;
            } else {
                left = width <= roomRight ? rect.right + margin : rect.left - margin - width;
                top = rect.top + (rect.height - height) / 2;
            }
            this._popup.style.left = `${clamp(left, margin, Math.max(margin, window.innerWidth - width - margin))}px`;
            this._popup.style.top = `${clamp(top, margin, Math.max(margin, window.innerHeight - height - margin))}px`;
        }

        async _getImagePreview(source: CitationPreviewDocument, pageNumber: number,
            requestId: number, cached: ImagePreview | undefined): Promise<ImagePreview | null> {
            if (cached && cached.pixelWidth >= Math.min(cached.maxPixelWidth,
                Math.ceil(this._getPreviewDisplayWidth() * this._getPreviewDensity()))) {
                return cached;
            }
            const page = await source.pdf.getPage(pageNumber);
            if (requestId !== this._previewRequestId) {
                return null;
            }
            const viewer = this._app.pdfViewer;
            const nativeFormLayer = viewer.getPageView(pageNumber - 1)?.annotationLayer?.renderForms;
            const [{ viewport: baseViewport, crop: baseCrop }, annotations] = await Promise.all([
                source.getPageText(pageNumber),
                nativeFormLayer ? source.getAnnotations(pageNumber).catch(() => undefined) : undefined
            ]);
            if (requestId !== this._previewRequestId) {
                return null;
            }
            const loading = this._popup.querySelector<HTMLElement>(".academic-citation-popup__preview > .academic-citation-popup__loading");
            if (loading) {
                // Lay out the same scrollable page height before measuring the content width.
                loading.style.boxSizing = "border-box";
                loading.style.aspectRatio = `${baseCrop.width} / ${baseCrop.height}`;
            }
            const displayWidth = this._getPreviewDisplayWidth();
            const maxPixelScale = Math.min(
                Math.sqrt(MAX_PREVIEW_PIXELS / (baseCrop.width * baseCrop.height)),
                MAX_PREVIEW_DIMENSION / baseCrop.width,
                MAX_PREVIEW_DIMENSION / baseCrop.height
            );
            const maxPixelWidth = Math.max(1, Math.floor(baseCrop.width * maxPixelScale));
            const pixelWidth = Math.max(1, Math.min(Math.ceil(displayWidth * this._getPreviewDensity()), maxPixelWidth));
            const scale = Math.min(pixelWidth / baseCrop.width, maxPixelScale);
            const pixelHeight = Math.max(1, Math.floor(baseCrop.height * scale));
            const cachedPreview = this._imageCache.get(pageNumber);
            if (cachedPreview && cachedPreview.pixelWidth >= pixelWidth) {
                return cachedPreview;
            }
            const croppedViewport = page.getViewport({
                scale,
                offsetX: -baseCrop.left * scale,
                offsetY: -baseCrop.top * scale
            });

            const canvas = document.createElement("canvas");
            canvas.width = pixelWidth;
            canvas.height = pixelHeight;

            const context = canvas.getContext("2d", { alpha: false });
            if (!context) {
                canvas.width = canvas.height = 0;
                return null;
            }
            context.fillStyle = "#ffffff";
            context.fillRect(0, 0, canvas.width, canvas.height);
            const renderTask = page.render({
                canvasContext: context,
                viewport: croppedViewport,
                annotationMode: pdfjsAdapter.canvasAnnotationMode(annotations)
            }) as PdfJsRenderTask;
            this._activeRenderTask = renderTask;
            try {
                await renderTask.promise;
            } catch (error) {
                canvas.width = canvas.height = 0;
                if (isRenderingCancelled(error)) {
                    return null;
                }
                throw error;
            } finally {
                if (this._activeRenderTask === renderTask) {
                    this._activeRenderTask = null;
                }
                // Like PDF.js thumbnails, a preview owns no page resources after drawing.
                const view = viewer.getPageView(pageNumber - 1);
                if (this._document === source && (!view || !viewer.getCachedPageViews().has(view))) {
                    page.cleanup();
                }
            }
            if (requestId !== this._previewRequestId) {
                canvas.width = 0;
                canvas.height = 0;
                return null;
            }
            return {
                pageNumber,
                canvas,
                pixelWidth,
                pixelHeight,
                maxPixelWidth,
                viewport: baseViewport,
                crop: baseCrop
            };
        }

        _getPreviewDisplayWidth(): number {
            const content = this._popup.querySelector<HTMLElement>(
                ".academic-citation-popup__image, .academic-citation-popup__preview > .academic-citation-popup__loading"
            );
            const width = content?.getBoundingClientRect().width;
            if (width && width > 0) {
                return width;
            }
            const popupWidth = this._popup.clientWidth;
            if (popupWidth > 0) {
                return popupWidth;
            }
            return Math.max(1, Math.min(MAX_PREVIEW_DISPLAY_WIDTH, window.innerWidth - PREVIEW_VIEWPORT_MARGIN));
        }

        _cancelActiveRenderTask(): void {
            if (!this._activeRenderTask) {
                return;
            }
            this._activeRenderTask.cancel();
            this._activeRenderTask = null;
        }

        _clearAllOverlays(): void {
            for (const { layer } of this._pageOverlays.values()) {
                layer.remove();
            }
            this._pageOverlays.clear();
        }
    }

    function isInternalLinkAnnotation(
        annotation: PdfJsAnnotation
    ): annotation is InternalLinkAnnotation {
        return annotation.subtype === "Link"
            && (Array.isArray(annotation.dest)
                || typeof annotation.dest === "string" && annotation.dest.length > 0)
            && Array.isArray(annotation.rect);
    }

    function viewportRect(viewport: PdfJsViewport, pdfRect: number[]): ViewportRect {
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

    function popupPart(name: string): HTMLDivElement {
        const element = document.createElement("div");
        element.className = `academic-citation-popup__${name}`;
        return element;
    }

    function clamp(value: number, min: number, max: number): number {
        return Math.min(Math.max(value, min), max);
    }

    function isRenderingCancelled(error: unknown): boolean {
        return error instanceof Error && error.name === "RenderingCancelledException";
    }

    function preventDefaultDrag(event: DragEvent): void {
        event.preventDefault();
        event.stopPropagation();
    }

    void pdfjsAdapter.whenInitialized().then(app => new CitationPreviewController(app).initialize()).catch(error => {
        console.error("Failed to initialize Academic PDF citation preview layer.", error);
    });
}());
