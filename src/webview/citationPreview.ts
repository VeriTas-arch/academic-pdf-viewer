/// <reference path="./globals.d.ts" />

"use strict";

import { extractPreviewText, type MeasuredTextRow } from "./citationPreviewLines.mjs";

(function () {
    type Timer = ReturnType<typeof setTimeout> | null;
    interface ViewportRect {
        left: number;
        top: number;
        width: number;
        height: number;
    }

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

    interface ResolvedDestination {
        pageNumber: number;
        name?: string;
        pdfX: number | null;
        pdfY: number | null;
    }

    interface PreviewGeometry {
        pageNumber: number;
        pixelWidth: number;
        pixelHeight: number;
        maxPixelWidth: number;
        viewport: PdfJsViewport;
        crop: PreviewCrop;
    }

    interface CanvasPreview extends PreviewGeometry {
        canvas: HTMLCanvasElement;
    }

    interface CachedImagePreview extends PreviewGeometry {
        blob: Blob;
        element?: HTMLImageElement;
    }

    type ImagePreview = CanvasPreview | CachedImagePreview;

    interface PendingPreviewEncoding {
        pageNumber: number;
        generation: number;
        image: CanvasPreview;
        cancelStart?: () => void;
    }

    interface TextBounds {
        left: number;
        right: number;
    }

    interface PreviewCrop {
        left: number;
        top: number;
        width: number;
        height: number;
    }

    interface PopupPlacement {
        left: number;
        top: number;
    }

    const OPEN_DELAY_MS = 200;
    const TEXT_RADIUS_PX = 90;
    const DEFAULT_RESOLUTION_SCALE = 0;
    const MIN_RESOLUTION_SCALE = 1;
    const MAX_RESOLUTION_SCALE = 4;
    const MAX_PREVIEW_PIXELS = 25600000;
    const MAX_PREVIEW_DIMENSION = 16384;
    const MAX_PREVIEW_DISPLAY_WIDTH = 760;
    const PREVIEW_VIEWPORT_MARGIN = 16;
    const PREVIEW_MARGIN_FALLBACK_RATIO = 0.08;
    const TEXT_BOUND_PADDING_PX = 28;
    const HIT_PADDING_PX = 2;
    const MIN_HIT_HEIGHT_PX = 10;
    const SCALE_RENDER_DEBOUNCE_MS = 140;
    const MAX_PREVIEW_CACHE_ENTRIES = 64;
    const MAX_PREVIEW_CACHE_BYTES = 32 * 1024 * 1024;
    const MAX_DECODED_PREVIEW_PIXELS = 80 * 1024 * 1024;
    const DECODED_PREVIEW_IDLE_MS = 15_000;
    const PREVIEW_SNAPSHOT_DELAY_MS = 50;
    const MAX_DOCUMENT_CACHE_ENTRIES = 64;
    const WHEEL_ZOOM_SUPPRESS_HOVER_MS = 260;
    const CLOSE_DELAY_MS = 180;
    const pdfjsAdapter = window.academicPdfJsAdapter;
    const loadingPreview = "Loading preview…";
    const noNearbyText = "No nearby text found.";

    class CitationPreviewController {
        _app: PdfJsApplication;
        _eventBus: PdfJsEventBus;
        _pdfDocument: PdfJsDocument | null = null;
        _pendingPointerMoveFrame: number | null = null;
        _openTimer: Timer = null;
        _previewCache = new Map<number, CachedImagePreview>();
        _previewCacheBytes = 0;
        _decodedPreviewIdleTimer: Timer = null;
        _pendingPreviewEncoding: PendingPreviewEncoding | null = null;
        _textCache: Map<string, string> = new Map();
        _annotationCache: Map<number, Promise<PdfJsAnnotation[]>> = new Map();
        _textContentCache: Map<number, Promise<PdfJsTextContent>> = new Map();
        _pageRenderIds: Map<number, number> = new Map();
        _nextPageRenderId = 0;
        _documentGeneration: number = 0;
        _pageOverlays = new Map<HTMLElement, { layer: HTMLElement; links: Map<HTMLElement, PreviewLink> }>();
        _previewRequestId: number = 0;
        _popup: HTMLDivElement;
        _scaleRenderTimer: Timer = null;
        _suppressedOpenTimer: Timer = null;
        _closeTimer: Timer = null;
        _suppressHoverUntil: number = 0;
        _activeRenderTask: PdfJsRenderTask | null = null;
        _enabled: boolean;
        _resolutionScale: number;
        _controlPressed: boolean = false;
        _hoveredPreview: HoveredPreview | null = null;
        _pointerPosition: { x: number; y: number } | null = null;
        _displayedImage: ImagePreview | null = null;
        _previewGeneration = 0;
        _refreshTimer: Timer = null;
        _displayWidth = 0;
        _displayDensity = 0;

        constructor(app: PdfJsApplication) {
            const config = window.academicViewerConfiguration;
            this._app = app;
            this._eventBus = app.eventBus;
            this._popup = this._createPopup();
            this._enabled = config.linkPreviewEnabled !== false;
            this._resolutionScale = normalizeResolutionScale(config.linkPreviewResolutionScale);
        }

        initialize(): void {
            const refresh = () => this._schedulePreviewRefresh();
            const observer = new ResizeObserver(refresh);
            observer.observe(this._popup);
            window.addEventListener("resize", refresh);
            document.addEventListener("visibilitychange", () => {
                if (document.hidden) {
                    this._cancelScheduledEncoding();
                    this._releaseControl();
                    this._releaseDecodedPreviews();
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
                this._clearPreviewCache();
            });
            const resetDocument = (pdfDocument: PdfJsDocument | null) => {
                this._documentGeneration += 1;
                this._pdfDocument = pdfDocument;
                this._hidePopup();
                this._clearPreviewCache();
                this._textCache.clear();
                this._annotationCache.clear();
                this._textContentCache.clear();
                this._pageRenderIds.clear();
                this._cancelScheduledScaleRender();
                this._hoveredPreview = null;
                this._clearAllOverlays();
                if (pdfDocument && this._enabled) {
                    this._renderCachedPages();
                }
            };
            this._eventBus.on("pagesdestroy", () => resetDocument(null));
            this._eventBus.on("pagesinit", () => resetDocument(this._app.pdfDocument));

            this._eventBus.on("pagerender", () => {
                // PDF.js evicts old page layers when a new view enters its render buffer.
                for (const [page, { layer }] of this._pageOverlays) {
                    if (layer.parentElement !== page) {
                        this._pageOverlays.delete(page);
                    }
                }
            });
            this._eventBus.on("pagerendered", (event: { pageNumber: number; cssTransform?: boolean }) => {
                if (!this._enabled) {
                    return;
                }
                if (event.cssTransform) {
                    this._scheduleScaleRender();
                    return;
                }
                this._renderPage(event.pageNumber);
            });

            this._eventBus.on("scalechanged", () => {
                this._hidePopup();
                if (this._enabled) {
                    this._scheduleScaleRender();
                }
            });

            window.addEventListener("academic-pdf-wheel-zoom", () => {
                this._suppressHoverUntil = performance.now() + WHEEL_ZOOM_SUPPRESS_HOVER_MS;
                this._hidePopup();
                this._openHoveredPreview(true);
            });

            window.academicExtensionMessages.subscribe(message => {
                if (message.type === "linkPreview.configure") {
                    this._configure(message.enabled, message.resolutionScale);
                }
            });
            window.addEventListener("keydown", event => {
                if (event.key !== "Control" || event.repeat) {
                    return;
                }
                this._controlPressed = true;
                this._syncPreviewTarget();
                this._openHoveredPreview(true);
            }, true);
            document.addEventListener("focusin", event => {
                if (event.target instanceof HTMLAnchorElement && event.target.matches(":focus-visible")) {
                    this._pointerPosition = null;
                }
                if (this._controlPressed && this._useFocusedLink()) {
                    this._openHoveredPreview(true);
                }
            });
            document.addEventListener("focusout", event => {
                if (event.target === this._hoveredPreview?.anchor) {
                    this._setHoveredPreview(null);
                }
            });
            window.addEventListener("keyup", event => {
                if (event.key === "Control") {
                    this._releaseControl();
                }
            }, true);
            window.addEventListener("blur", () => this._releaseControl());
            window.addEventListener("pointermove", event => {
                this._pointerPosition = { x: event.clientX, y: event.clientY };
                this._controlPressed ||= event.ctrlKey;
                if (!this._controlPressed) {
                    return;
                }
                if (this._pendingPointerMoveFrame !== null) {
                    return;
                }
                this._pendingPointerMoveFrame = requestAnimationFrame(() => {
                    this._pendingPointerMoveFrame = null;
                    if (this._syncHoveredPreviewAtPointer() && this._controlPressed) {
                        this._openHoveredPreview();
                    }
                });
            }, { capture: true, passive: true });
            window.addEventListener("pointerout", event => {
                if (event.relatedTarget === null) {
                    this._pointerPosition = null;
                    this._cancelClose();
                    this._setHoveredPreview(null);
                    this._cancelPendingPointerMoveFrame();
                }
            }, true);
        }

        _openHoveredPreview(immediate = false): void {
            const hovered = this._hoveredPreview;
            if (!this._enabled || !this._controlPressed || !hovered?.anchor.isConnected) {
                return;
            }
            const suppressedForMs = this._suppressHoverUntil - performance.now();
            if (suppressedForMs > 0) {
                this._scheduleSuppressedOpen(hovered, suppressedForMs);
                return;
            }
            this._cancelSuppressedOpen();
            const open = () => {
                if (this._controlPressed && this._hoveredPreview === hovered) {
                    this._showPopup(hovered.anchor, hovered.link);
                }
            };
            this._cancelOpen();
            if (immediate) {
                open();
            } else {
                this._openTimer = setTimeout(() => {
                    this._openTimer = null;
                    open();
                }, OPEN_DELAY_MS);
            }
        }

        _cancelOpen(): void {
            if (this._openTimer === null) {
                return;
            }
            clearTimeout(this._openTimer);
            this._openTimer = null;
        }

        _scheduleSuppressedOpen(hovered: HoveredPreview, delayMs: number): void {
            this._cancelSuppressedOpen();
            this._suppressedOpenTimer = setTimeout(() => {
                this._suppressedOpenTimer = null;
                if (this._hoveredPreview === hovered) {
                    this._openHoveredPreview(true);
                }
            }, Math.ceil(delayMs) + 1);
        }

        _cancelSuppressedOpen(): void {
            if (!this._suppressedOpenTimer) {
                return;
            }
            clearTimeout(this._suppressedOpenTimer);
            this._suppressedOpenTimer = null;
        }

        _releaseControl(): void {
            this._controlPressed = false;
            if (this._hoveredPreview) {
                this._setHoveredPreview(null);
            } else {
                this._hidePopup();
            }
        }

        _configure(enabled: boolean, resolutionScale: number): void {
            const normalizedScale = normalizeResolutionScale(resolutionScale);
            const enabledChanged = this._enabled !== enabled;
            const resolutionChanged = this._resolutionScale !== normalizedScale;
            if (!enabledChanged && !resolutionChanged) {
                return;
            }
            this._enabled = enabled;
            this._resolutionScale = normalizedScale;
            this._hoveredPreview = null;
            this._hidePopup();
            if (resolutionChanged || !enabled) {
                this._clearPreviewCache();
            }
            if (!enabledChanged) {
                return;
            }
            this._cancelScheduledScaleRender();
            this._clearAllOverlays();
            if (enabled) {
                this._renderCachedPages();
            }
        }

        _scheduleScaleRender(): void {
            if (this._scaleRenderTimer) {
                clearTimeout(this._scaleRenderTimer);
            }
            this._scaleRenderTimer = setTimeout(() => {
                this._scaleRenderTimer = null;
                this._renderCachedPages();
            }, SCALE_RENDER_DEBOUNCE_MS);
        }

        _cancelScheduledScaleRender(): void {
            if (!this._scaleRenderTimer) {
                return;
            }
            clearTimeout(this._scaleRenderTimer);
            this._scaleRenderTimer = null;
        }

        _renderCachedPages(): void {
            if (!this._enabled) {
                return;
            }
            for (const { id, renderingState } of this._app.pdfViewer.getCachedPageViews()) {
                if (renderingState === 3) {
                    this._renderPage(id);
                }
            }
        }

        async _renderPage(pageNumber: number): Promise<void> {
            if (!this._enabled || !this._pdfDocument) {
                return;
            }
            const renderId = ++this._nextPageRenderId;
            const documentGeneration = this._documentGeneration;
            rememberBoundedEntry(this._pageRenderIds, pageNumber, renderId, MAX_DOCUMENT_CACHE_ENTRIES);

            const pageView = this._app.pdfViewer.getPageView(pageNumber - 1);
            if (!pageView || !pageView.div || !pageView.viewport) {
                return;
            }

            this._clearPageOverlays(pageView.div);

            let annotations: PdfJsAnnotation[];
            try {
                annotations = await this._getPageAnnotations(pageNumber);
            } catch (error) {
                if (this._documentGeneration === documentGeneration) {
                    console.warn("Failed to read PDF link annotations.", error);
                }
                return;
            }
            if (!this._enabled
                || this._documentGeneration !== documentGeneration
                || this._pageRenderIds.get(pageNumber) !== renderId
                || !this._app.pdfViewer.getCachedPageViews().has(pageView)) {
                return;
            }
            for (const annotation of annotations) {
                if (!isInternalLinkAnnotation(annotation)) {
                    continue;
                }
                this._appendOverlay(pageView, annotation);
            }
            this._syncPreviewTarget();
            this._openHoveredPreview(true);
        }

        _getPageAnnotations(pageNumber: number): Promise<PdfJsAnnotation[]> {
            return getCachedPromise(this._annotationCache, pageNumber, () => (
                this._pdfDocument!.getPage(pageNumber).then(page => page.getAnnotations({ intent: "display" }))
            ));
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
                pageView.div.append(layer);
                pageOverlay = { layer, links: new Map() };
                this._pageOverlays.set(pageView.div, pageOverlay);
            }

            const overlay = document.createElement("span");
            overlay.className = "academic-citation-link";
            overlay.setAttribute("aria-hidden", "true");
            if (annotation.id) {
                overlay.dataset.linkId = annotation.id;
            }
            overlay.style.left = `${rect.left}px`;
            overlay.style.top = `${rect.top}px`;
            overlay.style.width = `${rect.width}px`;
            overlay.style.height = `${rect.height}px`;

            const link = {
                rect,
                dest: annotation.dest
            };
            pageOverlay.links.set(overlay, link);
            overlay.addEventListener("click", (event: MouseEvent) => {
                event.preventDefault();
                event.stopPropagation();
                this._hidePopup();
                this._app.pdfLinkService.goToDestination(link.dest);
            });

            pageOverlay.layer.append(overlay);
        }

        _syncPreviewTarget(): void {
            if (this._controlPressed && !this._pointerPosition && this._useFocusedLink()) {
                return;
            }
            this._syncHoveredPreviewAtPointer();
            if (this._controlPressed && !this._hoveredPreview) {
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
            this._cancelClose();
            this._setHoveredPreview({ anchor, link });
            return true;
        }

    _syncHoveredPreviewAtPointer(): boolean {
        if (!this._pointerPosition) {
            this._cancelClose();
            return this._setHoveredPreview(null);
        }
        const { x, y } = this._pointerPosition;
        const elements = document.elementsFromPoint(x, y);
        if (this._popup.classList.contains("is-open")
            && elements.some(element => element === this._popup || this._popup.contains(element))) {
            this._cancelClose();
            return false;
        }
        let directAnchor: HTMLElement | null = null;
        let page: HTMLElement | null = null;
        for (const element of elements) {
            if (!directAnchor) {
                directAnchor = element.closest<HTMLElement>(".academic-citation-link");
            }
            if (!page) {
                page = element.closest<HTMLElement>(".page");
            }
            if (directAnchor && page) {
                break;
            }
        }
        const overlays = page ? this._pageOverlays.get(page)?.links : undefined;
        const pageRect = page && !directAnchor ? page.getBoundingClientRect() : null;
        let anchor = directAnchor;
        if (!anchor && overlays) {
            if (!pageRect) {
                return this._setHoveredPreview(null);
            }
            for (const [candidate, link] of overlays) {
                if (containsClientPointInPage(pageRect, link.rect, x, y)) {
                    anchor = candidate;
                    break;
                }
            }
        }
        const link = anchor && overlays?.get(anchor);
        if (anchor && link) {
            this._cancelClose();
            return this._setHoveredPreview({ anchor, link });
        }
        if (this._popup.classList.contains("is-open") && this._hoveredPreview) {
            this._scheduleClose();
            return false;
        }
        this._cancelClose();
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
            if (!this._popup.classList.contains("is-open") || !this._displayedImage) {
                return;
            }
            const width = this._getPreviewDisplayWidth();
            const density = this._getPreviewDensity();
            const requiredWidth = Math.min(Math.ceil(width * density), this._displayedImage.maxPixelWidth);
            if (Math.abs(width - this._displayWidth) < 0.5 && density === this._displayDensity
                && this._displayedImage.pixelWidth >= requiredWidth) {
                return;
            }
            if (this._refreshTimer) {
                clearTimeout(this._refreshTimer);
            }
            this._refreshTimer = setTimeout(() => {
                this._refreshTimer = null;
                const hovered = this._hoveredPreview;
                if (hovered && this._controlPressed && this._popup.classList.contains("is-open")) {
                    void this._showPopup(hovered.anchor, hovered.link, true);
                }
            }, SCALE_RENDER_DEBOUNCE_MS);
        }

        async _showPopup(anchor: HTMLElement, link: PreviewLink, preserveScroll = false): Promise<void> {
            if (this._isHoverSuppressed()) {
                return;
            }
            this._cancelActiveRenderTask();
            const requestId = ++this._previewRequestId;
            const destination = await this._resolveDestination(link.dest).catch((error: unknown): null => {
                console.warn("Failed to resolve PDF link destination.", error);
                return null;
            });
            if (!destination || requestId !== this._previewRequestId || this._isHoverSuppressed()) {
                return;
            }

            this._popup.classList.add("is-open");
            const cachedText = getCachedEntry(this._textCache, textPreviewKey(destination));
            const cachedImage = this._getCachedImagePreview(destination.pageNumber);
            if (!preserveScroll && cachedImage) {
                this._renderPopupContent(destination, cachedText ?? loadingPreview, cachedImage, anchor);
            } else if (!preserveScroll) {
                this._setDisplayedImage(null);
                this._popup.innerHTML = `
        <div class="academic-citation-popup__meta">${this._pageLabel(destination)}</div>
        <div class="academic-citation-popup__preview"><div class="academic-citation-popup__loading">${escapeHtml(loadingPreview)}</div></div>
      `;
            }
            this._positionPopup(anchor);

            const [text, image] = await Promise.all([
                this._getTextPreview(destination).catch((error: unknown): string => {
                    console.warn("Failed to render PDF link text preview.", error);
                    return "";
                }),
                this._getImagePreview(destination.pageNumber, requestId, cachedImage).catch((error: unknown): null => {
                    console.warn("Failed to render PDF link image preview.", error);
                    return null;
                })
            ]);
            if (requestId !== this._previewRequestId || this._isHoverSuppressed()) {
                return;
            }
            if (!image && this._displayedImage) {
                return;
            }
            if (image && image === cachedImage && !preserveScroll) {
                this._popup.querySelector(".academic-citation-popup__text")!.textContent = text || noNearbyText;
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

        _pageLabel(destination: ResolvedDestination): string {
            return `Page ${destination.pageNumber}`;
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
            this._setDisplayedImage(image);
            this._popup.innerHTML = `
        <div class="academic-citation-popup__meta">${this._pageLabel(destination)}</div>
        ${image ? '<div class="academic-citation-popup__preview"><div style="position:relative"></div></div>' : ""}
        <div class="academic-citation-popup__text">${escapeHtml(text || noNearbyText)}</div>
      `;
            const surface = image && ("canvas" in image ? image.canvas : this._getPreviewElement(image));
            if (surface) {
                surface.className = "academic-citation-popup__image";
                surface.setAttribute("aria-hidden", "true");
                this._popup.querySelector(".academic-citation-popup__preview > div")?.append(surface);
            }
            this._displayWidth = this._getPreviewDisplayWidth();
            this._displayDensity = this._getPreviewDensity();
            this._bindPreviewScroll(image, destination, anchor, scroll);
            requestAnimationFrame(() => this._positionPopup(anchor));
        }

        _setDisplayedImage(image: ImagePreview | null): void {
            if (this._displayedImage === image) {
                return;
            }
            const previous = this._displayedImage;
            this._displayedImage = image;
            if (previous && "canvas" in previous) {
                previous.canvas.remove();
                this._releasePreviewCanvas(previous);
            } else if (previous) {
                if (this._previewCache.get(previous.pageNumber) !== previous) {
                    releaseDecodedImage(previous);
                }
                if (this._decodedPreviewIdleTimer === null) {
                    this._decodedPreviewIdleTimer = window.setTimeout(() => this._releaseDecodedPreviews(), DECODED_PREVIEW_IDLE_MS);
                }
            }
        }

        _getPreviewElement(image: CachedImagePreview): HTMLImageElement {
            if (this._decodedPreviewIdleTimer !== null) {
                clearTimeout(this._decodedPreviewIdleTimer);
                this._decodedPreviewIdleTimer = null;
            }
            if (image.element) {
                return image.element;
            }
            // Keep the most recently viewed decoded images. Their PNGs have a separate byte limit.
            let pixels = image.pixelWidth * image.pixelHeight;
            for (const other of [...this._previewCache.values()].reverse()) {
                if (other === image || !other.element) {
                    continue;
                }
                pixels += other.pixelWidth * other.pixelHeight;
                if (pixels > MAX_DECODED_PREVIEW_PIXELS) {
                    releaseDecodedImage(other);
                }
            }
            const element = document.createElement("img");
            element.alt = "";
            element.draggable = false;
            element.width = image.pixelWidth;
            element.height = image.pixelHeight;
            element.src = URL.createObjectURL(image.blob);
            image.element = element;
            return element;
        }

        _isHoverSuppressed(): boolean {
            return performance.now() < this._suppressHoverUntil;
        }

        _hidePopup(): void {
            if (this._refreshTimer) {
                clearTimeout(this._refreshTimer);
                this._refreshTimer = null;
            }
            this._previewRequestId++;
            this._cancelActiveRenderTask();
            this._cancelOpen();
            this._cancelSuppressedOpen();
            this._cancelClose();
            this._cancelPendingPointerMoveFrame();
            this._popup.classList.remove("is-open");
            this._popup.innerHTML = "";
            this._setDisplayedImage(null);
        }

        _scheduleClose(): void {
            if (this._closeTimer !== null) {
                return;
            }
            this._closeTimer = setTimeout(() => {
                this._closeTimer = null;
                if (this._pointerPosition && this._popup.classList.contains("is-open")) {
                    const { x, y } = this._pointerPosition;
                    const rect = this._popup.getBoundingClientRect();
                    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
                        return;
                    }
                }
                this._setHoveredPreview(null);
            }, CLOSE_DELAY_MS);
        }

        _cancelClose(): void {
            if (this._closeTimer === null) {
                return;
            }
            clearTimeout(this._closeTimer);
            this._closeTimer = null;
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
            popup.addEventListener("dragstart", preventDefaultDrag);
            popup.addEventListener("wheel", event => {
                if (!event.ctrlKey && !event.metaKey) {
                    return;
                }
                const scrollTarget = event.target instanceof Element
                    ? event.target.closest<HTMLElement>(".academic-citation-popup__preview") ?? popup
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

        _bindPreviewScroll(
            image: ImagePreview | null,
            destination: ResolvedDestination,
            anchor: HTMLElement,
            scroll: { top: number; left: number } | null = null
        ): void {
            const preview = this._popup.querySelector<HTMLElement>(".academic-citation-popup__preview");
            if (!preview) {
                return;
            }
            if (!image) {
                return;
            }
            const previewImage = preview.querySelector<HTMLElement>(".academic-citation-popup__image");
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
            previewImage?.after(target);
            const settlePreview = () => {
                if (!preview.isConnected || this._displayedImage !== image) {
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
            if (previewImage) {
                requestAnimationFrame(settlePreview);
            }
        }

        _positionPopup(anchor: HTMLElement): void {
            const anchorRect = anchor.getBoundingClientRect();
            const popupRect = this._popup.getBoundingClientRect();
            const margin = 8;
            const placement = choosePopupPlacement(anchorRect, popupRect, margin);
            this._popup.style.left = `${placement.left}px`;
            this._popup.style.top = `${placement.top}px`;
        }

        async _resolveDestination(dest: PdfJsDestination): Promise<ResolvedDestination | null> {
            const pdfDocument = this._pdfDocument;
            if (!pdfDocument) {
                return null;
            }

            const explicitDest = typeof dest === "string"
                ? await pdfDocument.getDestination(dest)
                : dest;
            if (!Array.isArray(explicitDest) || explicitDest.length < 2) {
                return null;
            }

            const destRef = explicitDest[0];
            let pageNumber: number | null = null;
            if (typeof destRef === "number" && Number.isInteger(destRef)) {
                pageNumber = destRef + 1;
            } else if (destRef && typeof destRef === "object") {
                pageNumber = getCachedPageNumber(pdfDocument, destRef);
                if (!pageNumber) {
                    pageNumber = (await pdfDocument.getPageIndex(destRef)) + 1;
                }
            }
            if (typeof pageNumber !== "number" || !Number.isInteger(pageNumber)) {
                return null;
            }

            const position = getDestinationPosition(explicitDest);
            return {
                pageNumber,
                name: typeof dest === "string" ? dest : undefined,
                pdfX: position.x,
                pdfY: position.y
            };
        }

        async _getTextPreview(destination: ResolvedDestination): Promise<string> {
            const key = textPreviewKey(destination);
            const cachedText = getCachedEntry(this._textCache, key);
            if (cachedText !== undefined) {
                return cachedText;
            }

            const pdfDocument = this._pdfDocument!;
            const [page, textContent] = await Promise.all([
                pdfDocument.getPage(destination.pageNumber), this._getPageTextContent(destination.pageNumber)
            ]);
            if (pdfDocument !== this._pdfDocument) {
                return "";
            }
            const viewport = page.getViewport({ scale: 1 });
            const point = destinationPoint(destination, viewport);
            const text = extractPreviewText(positionedText(textContent.items, viewport), point.y,
                { textRadiusPx: TEXT_RADIUS_PX, targetX: point.x }, destination.name);
            rememberBoundedEntry(this._textCache, key, text, MAX_DOCUMENT_CACHE_ENTRIES);
            return text;
        }

        async _getImagePreview(pageNumber: number, requestId: number, cached: ImagePreview | undefined): Promise<ImagePreview | null> {
            const pdfDocument = this._pdfDocument!;
            const generation = this._previewGeneration;
            if (cached && cached.pixelWidth >= Math.min(cached.maxPixelWidth,
                Math.ceil(this._getPreviewDisplayWidth() * this._getPreviewDensity()))) {
                return cached;
            }
            const page = await pdfDocument.getPage(pageNumber);
            if (requestId !== this._previewRequestId) {
                return null;
            }
            const baseViewport = page.getViewport({ scale: 1 });
            const viewer = this._app.pdfViewer;
            const nativeFormLayer = viewer.getPageView(pageNumber - 1)?.annotationLayer?.renderForms;
            const [baseTextBounds, annotations] = await Promise.all([
                this._getPageTextBounds(pageNumber, baseViewport),
                nativeFormLayer ? this._getPageAnnotations(pageNumber).catch(() => undefined) : undefined
            ]);
            if (requestId !== this._previewRequestId || generation !== this._previewGeneration) {
                return null;
            }
            const baseCrop = getPreviewCrop(baseViewport, baseTextBounds);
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
            const cachedPreview = this._getCachedImagePreview(pageNumber);
            if (cachedPreview && cachedPreview.pixelWidth >= pixelWidth) {
                return cachedPreview;
            }
            const crop = scalePreviewCrop(baseCrop, scale);
            const croppedViewport = page.getViewport({
                scale,
                offsetX: -crop.left,
                offsetY: -crop.top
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
                // A link-only page can share the reader's drawing instructions and decoded images.
                // Widgets and other annotations need their own appearance painted into the popup.
                annotationMode: annotations?.every(annotation => annotation.subtype === "Link")
                    ? pdfjsLib.AnnotationMode.ENABLE_FORMS : pdfjsLib.AnnotationMode.ENABLE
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
                if (this._pdfDocument === pdfDocument && (!view || !viewer.getCachedPageViews().has(view))) {
                    page.cleanup();
                }
            }
            if (this._pdfDocument !== pdfDocument || generation !== this._previewGeneration
                || requestId !== this._previewRequestId) {
                canvas.width = 0;
                canvas.height = 0;
                return null;
            }
            const image = {
                pageNumber,
                canvas,
                pixelWidth,
                pixelHeight,
                maxPixelWidth,
                viewport: baseViewport,
                crop: baseCrop
            };
            this._startPreviewEncoding(image);
            return image;
        }

        _startPreviewEncoding(image: CanvasPreview): void {
            if (this._pendingPreviewEncoding) {
                return;
            }
            const pending: PendingPreviewEncoding = { pageNumber: image.pageNumber, generation: this._previewGeneration, image };
            this._pendingPreviewEncoding = pending;
            // Canvas readback can occupy more than a frame. Allow the first paint and immediate input to finish.
            const frame = requestAnimationFrame(() => {
                const timer = window.setTimeout(() => { void this._encodePreview(pending); }, PREVIEW_SNAPSHOT_DELAY_MS);
                pending.cancelStart = () => window.clearTimeout(timer);
            });
            pending.cancelStart = () => cancelAnimationFrame(frame);
        }

        async _encodePreview(pending: PendingPreviewEncoding): Promise<void> {
            pending.cancelStart = undefined;
            const { generation, pageNumber, image } = pending;
            const { canvas } = image;
            try {
                const blob = await canvasToPngBlob(canvas);
                if (this._previewGeneration !== generation || (this._previewCache.get(pageNumber)?.pixelWidth ?? 0) > canvas.width) {
                    return;
                }
                const encodedPreview = {
                    pageNumber,
                    blob,
                    pixelWidth: image.pixelWidth,
                    pixelHeight: image.pixelHeight,
                    maxPixelWidth: image.maxPixelWidth,
                    viewport: image.viewport,
                    crop: image.crop
                };
                this._rememberImagePreview(encodedPreview);
            } catch (error) {
                console.warn("Failed to cache PDF link image preview.", error);
            } finally {
                this._pendingPreviewEncoding = null;
                this._releasePreviewCanvas(image);
            }
        }

        _cancelScheduledEncoding(): void {
            const pending = this._pendingPreviewEncoding;
            if (pending?.cancelStart) {
                pending.cancelStart();
                this._pendingPreviewEncoding = null;
                this._releasePreviewCanvas(pending.image);
            }
        }

        _getCachedImagePreview(pageNumber: number): ImagePreview | undefined {
            const cached = getCachedEntry(this._previewCache, pageNumber);
            const pending = this._pendingPreviewEncoding;
            if (pending?.pageNumber === pageNumber && pending.generation === this._previewGeneration
                && (!cached || pending.image.pixelWidth > cached.pixelWidth)) {
                return pending.image;
            }
            return cached;
        }

        _getPageTextContent(pageNumber: number): Promise<PdfJsTextContent> {
            return getCachedPromise(this._textContentCache, pageNumber, () => (
                this._pdfDocument!.getPage(pageNumber).then(page => page.getTextContent())
            ));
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

        _rememberImagePreview(image: CachedImagePreview): void {
            if (image.blob.size > MAX_PREVIEW_CACHE_BYTES) {
                return;
            }
            this._evictImagePreview(image.pageNumber);
            this._previewCache.set(image.pageNumber, image);
            this._previewCacheBytes += image.blob.size;
            while (this._previewCache.size > MAX_PREVIEW_CACHE_ENTRIES
                || this._previewCacheBytes > MAX_PREVIEW_CACHE_BYTES) {
                this._evictImagePreview(this._previewCache.keys().next().value!);
            }
        }

        _evictImagePreview(pageNumber: number): void {
            const image = this._previewCache.get(pageNumber);
            if (!image) {
                return;
            }
            this._previewCache.delete(pageNumber);
            this._previewCacheBytes -= image.blob.size;
            if (image !== this._displayedImage) {
                releaseDecodedImage(image);
            }
        }

        _releaseDecodedPreviews(): void {
            if (this._decodedPreviewIdleTimer !== null) {
                clearTimeout(this._decodedPreviewIdleTimer);
                this._decodedPreviewIdleTimer = null;
            }
            for (const image of this._previewCache.values()) {
                releaseDecodedImage(image);
            }
        }

        _clearPreviewCache(): void {
            this._previewGeneration++;
            this._cancelScheduledEncoding();
            this._releaseDecodedPreviews();
            this._previewCache.clear();
            this._previewCacheBytes = 0;
        }

        _releasePreviewCanvas(image: CanvasPreview): void {
            if (image.canvas.isConnected || this._pendingPreviewEncoding?.image === image) {
                return;
            }
            image.canvas.width = image.canvas.height = 0;
        }

        _cancelActiveRenderTask(): void {
            if (!this._activeRenderTask) {
                return;
            }
            this._activeRenderTask.cancel();
            this._activeRenderTask = null;
        }

        async _getPageTextBounds(pageNumber: number, viewport: PdfJsViewport): Promise<TextBounds | null> {
            const textContent = await this._getPageTextContent(pageNumber);
            let minX = Infinity;
            let maxX = -Infinity;
            for (const item of textContent.items) {
                if (typeof item.str !== "string"
                    || !item.str.trim()
                    || !Array.isArray(item.transform)
                    || typeof item.width !== "number") {
                    continue;
                }
                const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
                const x = transform[4];
                const width = Math.abs(item.width * viewport.scale);
                minX = Math.min(minX, x);
                maxX = Math.max(maxX, x + width);
            }
            if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX <= minX) {
                return null;
            }
            return {
                left: clamp(minX - TEXT_BOUND_PADDING_PX, 0, viewport.width),
                right: clamp(maxX + TEXT_BOUND_PADDING_PX, 0, viewport.width)
            };
        }

        _clearAllOverlays(): void {
            for (const { layer } of this._pageOverlays.values()) {
                layer.remove();
            }
            this._pageOverlays.clear();
        }

        _clearPageOverlays(pageDiv: HTMLElement): void {
            const overlay = this._pageOverlays.get(pageDiv);
            if (overlay) {
                overlay.layer.textContent = "";
                pageDiv.append(overlay.layer);
                overlay.links.clear();
            }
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

    function getDestinationPosition(destArray: unknown[]): { x: number | null; y: number | null } {
        const kind = (destArray[1] as { name?: string } | undefined)?.name;
        if (kind === "XYZ") {
            return { x: numberOrNull(destArray[2]), y: numberOrNull(destArray[3]) };
        }
        if (kind === "FitH" || kind === "FitBH") {
            return { x: null, y: numberOrNull(destArray[2]) };
        }
        if (kind === "FitV" || kind === "FitBV") {
            return { x: numberOrNull(destArray[2]), y: null };
        }
        if (kind === "FitR") {
            return { x: numberOrNull(destArray[2]), y: numberOrNull(destArray[5]) };
        }
        return { x: null, y: null };
    }

    function destinationPoint({ pdfX, pdfY }: ResolvedDestination, viewport: PdfJsViewport) {
        const [x, y] = viewport.convertToViewportPoint(pdfX ?? 0, pdfY ?? 0);
        const [a, b, c, d] = viewport.transform;
        return {
            x: (pdfX === null && a !== 0) || (pdfY === null && c !== 0) ? null : x,
            y: (pdfX === null && b !== 0) || (pdfY === null && d !== 0) ? null : y
        };
    }

    function numberOrNull(value: unknown): number | null {
        return typeof value === "number" ? value : null;
    }

    function textPreviewKey(destination: ResolvedDestination): string {
        return `${destination.pageNumber}:${destination.pdfX}:${destination.pdfY}:${destination.name ?? ""}`;
    }

    function getCachedPageNumber(pdfDocument: PdfJsDocument | null, destRef: object): number | null {
        return typeof pdfDocument?.cachedPageNumber === "function"
            ? pdfDocument.cachedPageNumber(destRef)
            : null;
    }

    function positionedText(items: PdfJsTextItem[], viewport: PdfJsViewport): MeasuredTextRow[] {
        const rows: MeasuredTextRow[] = [];
        for (const item of items) {
            if (typeof item.str !== "string" || !item.str.trim() || !Array.isArray(item.transform)) {
                continue;
            }
            const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
            rows.push({
                text: item.str,
                x: transform[4],
                width: Math.abs((item.width ?? 0) * viewport.scale),
                height: Math.hypot(transform[2], transform[3]),
                y: transform[5]
            });
        }
        return rows;
    }

    function getPreviewCrop(viewport: PdfJsViewport, textBounds: TextBounds | null): PreviewCrop {
        const fallbackMargin = viewport.width * PREVIEW_MARGIN_FALLBACK_RATIO;
        let left = fallbackMargin;
        let right = viewport.width - fallbackMargin;
        if (textBounds) {
            const leftMargin = textBounds.left;
            const rightMargin = viewport.width - textBounds.right;
            // Symmetric cropping must retain the wider side of asymmetric content.
            const balancedMargin = Math.min(leftMargin, rightMargin);
            left = balancedMargin;
            right = viewport.width - balancedMargin;
        }
        return {
            left,
            top: 0,
            width: Math.max(1, right - left),
            height: viewport.height
        };
    }

    function scalePreviewCrop(crop: PreviewCrop, scale: number): PreviewCrop {
        return {
            left: crop.left * scale,
            top: crop.top * scale,
            width: crop.width * scale,
            height: crop.height * scale
        };
    }

    function escapeHtml(value: unknown): string {
        return String(value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function clamp(value: number, min: number, max: number): number {
        return Math.min(Math.max(value, min), max);
    }

    function containsClientPointInPage(pageRect: DOMRect, rect: ViewportRect, x: number, y: number): boolean {
        const left = pageRect.left + rect.left;
        const right = left + rect.width;
        const top = pageRect.top + rect.top;
        const bottom = top + rect.height;
        return x >= left && x <= right && y >= top && y <= bottom;
    }

    function normalizeResolutionScale(value: unknown): number {
        if (value === 0 || typeof value !== "number" || !Number.isFinite(value)) {
            return DEFAULT_RESOLUTION_SCALE;
        }
        return clamp(value, MIN_RESOLUTION_SCALE, MAX_RESOLUTION_SCALE);
    }

    function getCachedEntry<K, V>(cache: Map<K, V>, key: K): V | undefined {
        const value = cache.get(key);
        if (value !== undefined) {
            cache.delete(key);
            cache.set(key, value);
        }
        return value;
    }

    function rememberBoundedEntry<K, V>(cache: Map<K, V>, key: K, value: V, maximumEntries: number): void {
        cache.delete(key);
        cache.set(key, value);
        while (cache.size > maximumEntries) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey === undefined) {
                return;
            }
            cache.delete(oldestKey);
        }
    }

    function getCachedPromise<T>(cache: Map<number, Promise<T>>, pageNumber: number, load: () => Promise<T>): Promise<T> {
        const cached = getCachedEntry(cache, pageNumber);
        if (cached) {
            return cached;
        }
        const promise = load();
        rememberBoundedEntry(cache, pageNumber, promise, MAX_DOCUMENT_CACHE_ENTRIES);
        void promise.catch(() => {
            if (cache.get(pageNumber) === promise) {
                cache.delete(pageNumber);
            }
        });
        return promise;
    }

    function releaseDecodedImage(image: CachedImagePreview): void {
        if (!image.element) {
            return;
        }
        const url = image.element.src;
        image.element.removeAttribute("src");
        image.element = undefined;
        URL.revokeObjectURL(url);
    }

    function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
        return new Promise((resolve, reject) => {
            canvas.toBlob(blob => {
                if (blob) {
                    resolve(blob);
                } else {
                    reject(new Error("Could not encode the PDF link preview image."));
                }
            }, "image/png");
        });
    }

    function isRenderingCancelled(error: unknown): boolean {
        return error instanceof Error && error.name === "RenderingCancelledException";
    }

    function preventDefaultDrag(event: DragEvent): void {
        event.preventDefault();
        event.stopPropagation();
    }

    function choosePopupPlacement(anchorRect: DOMRect, popupRect: DOMRect, margin: number): PopupPlacement {
        const maxLeft = window.innerWidth - popupRect.width - margin;
        const maxTop = window.innerHeight - popupRect.height - margin;
        const candidates = [
            {
                left: anchorRect.left,
                top: anchorRect.bottom + margin
            },
            {
                left: anchorRect.left,
                top: anchorRect.top - popupRect.height - margin
            },
            {
                left: anchorRect.right + margin,
                top: anchorRect.top + anchorRect.height / 2 - popupRect.height / 2
            },
            {
                left: anchorRect.left - popupRect.width - margin,
                top: anchorRect.top + anchorRect.height / 2 - popupRect.height / 2
            }
        ];

        let best: (PopupPlacement & { score: number }) | null = null;
        for (const candidate of candidates) {
            const score = scorePlacement(candidate, popupRect, margin);
            const clamped = {
                left: clamp(candidate.left, margin, Math.max(margin, maxLeft)),
                top: clamp(candidate.top, margin, Math.max(margin, maxTop))
            };
            if (!best || score > best.score) {
                best = { ...clamped, score };
            }
        }
        return best || { left: margin, top: margin };
    }

    function scorePlacement(position: PopupPlacement, popupRect: DOMRect, margin: number): number {
        const left = position.left;
        const top = position.top;
        const right = left + popupRect.width;
        const bottom = top + popupRect.height;
        const visibleWidth = Math.max(0, Math.min(right, window.innerWidth - margin) - Math.max(left, margin));
        const visibleHeight = Math.max(0, Math.min(bottom, window.innerHeight - margin) - Math.max(top, margin));
        const overflow =
            Math.max(0, margin - left)
            + Math.max(0, margin - top)
            + Math.max(0, right - (window.innerWidth - margin))
            + Math.max(0, bottom - (window.innerHeight - margin));
        return visibleWidth * visibleHeight - overflow * 10000;
    }

    let initializationStarted = false;
    function startInitialization(): void {
        const app = pdfjsAdapter.getApplication();
        if (initializationStarted || !app) {
            return;
        }
        initializationStarted = true;
        void app.initializedPromise.then(() => {
            new CitationPreviewController(app).initialize();
        }).catch(error => {
            console.error("Failed to initialize Academic PDF citation preview layer.", error);
        });
    }

    startInitialization();
    document.addEventListener("webviewerloaded", startInitialization, { once: true });
    window.addEventListener("load", startInitialization, { once: true });
}());
