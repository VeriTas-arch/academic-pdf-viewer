import { destinationPoint } from "./citationPreviewDocument.mjs";
import { CitationPreviewImageCache } from "./citationPreviewImageCache.mjs";
import { renderPreviewImage } from "./citationPreviewRenderer.js";
import { PreviewTimer, SCALE_RENDER_DEBOUNCE_MS } from "./citationPreviewTimer.js";
const MAX_PREVIEW_DISPLAY_WIDTH = 760;
const PREVIEW_VIEWPORT_MARGIN = 16;
const loadingPreview = "Loading preview…";
const noNearbyText = "No nearby text found.";
export class CitationPreviewPopup {
    app;
    element = document.createElement("div");
    imageCache = new CitationPreviewImageCache();
    header = popupPart("meta");
    copyButton = document.createElement("button");
    copyFeedbackTimer = new PreviewTimer();
    excerpt = popupPart("text");
    caption = popupPart("caption");
    refreshTimer = new PreviewTimer();
    displayWidth = 0;
    displayDensity = 0;
    request;
    constructor(app) {
        this.app = app;
        this.copyButton.type = "button";
        this.copyButton.className = "academic-citation-popup__copy";
        this.copyButton.hidden = true;
        this.setCopyFeedback("Copy excerpt");
        this.copyButton.addEventListener("click", () => { void this.copyExcerpt(); });
        this.caption.append(this.excerpt, this.copyButton);
        const popup = this.element;
        popup.className = "academic-citation-popup";
        popup.draggable = false;
        popup.addEventListener("dragstart", event => {
            event.preventDefault();
            event.stopPropagation();
        });
        popup.addEventListener("wheel", event => {
            if (!event.ctrlKey && !event.metaKey) {
                return;
            }
            const scrollTarget = event.target instanceof Element
                ? event.target.closest(".academic-citation-popup__preview, .academic-citation-popup__text") ?? popup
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
    }
    get open() {
        return this.element.classList.contains("is-open");
    }
    get interacting() {
        return this.element.matches(":hover") || this.hasExcerptSelection;
    }
    get hasExcerptSelection() {
        const selection = document.getSelection();
        return !!selection && !selection.isCollapsed && this.excerpt.contains(selection.anchorNode);
    }
    clearCache() {
        this.imageCache.clear();
    }
    releaseImages() {
        this.imageCache.cancelScheduledEncoding();
        this.imageCache.releaseDecoded();
    }
    hide() {
        this.request?.controller.abort();
        this.request = undefined;
        this.copyFeedbackTimer.cancel();
        this.setCopyFeedback("Copy excerpt");
        this.copyButton.hidden = true;
        this.refreshTimer.cancel();
        this.element.classList.remove("is-open");
        this.element.replaceChildren();
        this.excerpt.textContent = "";
        this.imageCache.display(null);
    }
    get density() {
        return this.request?.target.resolutionScale || Math.max(2, window.devicePixelRatio || 1);
    }
    refresh() {
        if (!this.open || !this.request) {
            return;
        }
        this.positionPopup(this.request.target.anchor);
        this.schedulePreviewRefresh();
    }
    schedulePreviewRefresh() {
        if (!this.open || !this.imageCache.displayed) {
            return;
        }
        const width = this.getPreviewDisplayWidth();
        const density = this.density;
        const requiredWidth = Math.min(Math.ceil(width * density), this.imageCache.displayed.maxPixelWidth);
        if (Math.abs(width - this.displayWidth) < 0.5 && density === this.displayDensity
            && this.imageCache.displayed.pixelWidth >= requiredWidth) {
            return;
        }
        this.refreshTimer.schedule(SCALE_RENDER_DEBOUNCE_MS, () => {
            if (this.request && this.open) {
                void this.show(this.request.target, true);
            }
        });
    }
    async show(target, preserveScroll = false) {
        const { source, anchor, dest } = target;
        this.request?.controller.abort();
        const controller = new AbortController();
        const { signal } = controller;
        this.request = { target, controller };
        const destination = await source.resolveDestination(dest).catch((error) => {
            console.warn("Failed to resolve PDF link destination.", error);
            return null;
        });
        if (!destination || signal.aborted) {
            return;
        }
        this.element.classList.add("is-open");
        this.header.textContent = `Page ${destination.pageNumber}`;
        const excerpt = source.getExcerpt(destination);
        const cachedImage = this.imageCache.get(destination.pageNumber);
        if (!preserveScroll && cachedImage) {
            this.renderPopupContent(destination, typeof excerpt === "string" ? excerpt : loadingPreview, cachedImage, anchor);
        }
        else if (!preserveScroll) {
            this.imageCache.display(null);
            const preview = popupPart("preview");
            const loading = popupPart("loading");
            loading.textContent = loadingPreview;
            preview.append(loading);
            this.element.replaceChildren(this.header, preview);
        }
        this.positionPopup(anchor);
        const imagePreview = cachedImage && cachedImage.pixelWidth >= Math.min(cachedImage.maxPixelWidth, Math.ceil(this.getPreviewDisplayWidth() * this.density))
            ? cachedImage
            : renderPreviewImage(source, destination.pageNumber, {
                app: this.app,
                cache: this.imageCache,
                signal,
                measurePixelWidth: crop => this.measurePixelWidth(crop)
            }).catch((error) => {
                console.warn("Failed to render PDF link image preview.", error);
                return null;
            });
        const [text, image] = await Promise.all([
            Promise.resolve(excerpt).catch((error) => {
                console.warn("Failed to render PDF link text preview.", error);
                return "";
            }),
            imagePreview
        ]);
        if (signal.aborted) {
            if (image && "canvas" in image) {
                this.imageCache.releaseUnusedCanvas(image);
            }
            return;
        }
        if (!image && this.imageCache.displayed) {
            return;
        }
        if (image && image === cachedImage && !preserveScroll) {
            this.setExcerpt(text);
            this.positionPopup(anchor);
            return;
        }
        this.renderPopupContent(destination, text, image, anchor, preserveScroll || Boolean(cachedImage));
    }
    renderPopupContent(destination, text, image, anchor, preserveScroll = false) {
        const previous = this.element.querySelector(".academic-citation-popup__preview");
        const scroll = preserveScroll && previous && this.displayWidth > 0
            ? { top: previous.scrollTop / this.displayWidth, left: previous.scrollLeft / this.displayWidth }
            : null;
        const surface = this.imageCache.display(image);
        this.setExcerpt(text);
        previous?.remove();
        if (!this.caption.isConnected) {
            this.element.append(this.caption);
        }
        if (!this.header.isConnected) {
            this.element.prepend(this.header);
        }
        if (image && surface) {
            const preview = popupPart("preview");
            const content = document.createElement("div");
            content.style.position = "relative";
            surface.className = "academic-citation-popup__image";
            surface.setAttribute("aria-hidden", "true");
            content.append(surface);
            preview.append(content);
            this.caption.before(preview);
            this.scrollPreviewToDestination(preview, surface, image, destination, anchor, scroll);
        }
        else {
            requestAnimationFrame(() => this.positionPopup(anchor));
        }
        this.displayWidth = this.getPreviewDisplayWidth();
        this.displayDensity = this.density;
    }
    setExcerpt(text) {
        const content = text || noNearbyText;
        this.copyButton.hidden = !text || text === loadingPreview;
        if (this.excerpt.textContent !== content) {
            this.excerpt.textContent = content;
            this.excerpt.scrollTop = 0;
        }
    }
    async copyExcerpt() {
        const text = this.excerpt.textContent;
        if (!text || this.copyButton.hidden) {
            return;
        }
        const request = this.request;
        let feedback;
        try {
            await navigator.clipboard.writeText(text);
            feedback = "Copied";
        }
        catch {
            feedback = "Copy failed. Select the excerpt and use the copy shortcut.";
        }
        if (request === this.request) {
            this.setCopyFeedback(feedback);
            this.copyFeedbackTimer.schedule(1800, () => this.setCopyFeedback("Copy excerpt"));
        }
    }
    setCopyFeedback(label) {
        this.copyButton.title = label;
        this.copyButton.setAttribute("aria-label", label);
        this.copyButton.classList.toggle("is-copied", label === "Copied");
    }
    scrollPreviewToDestination(preview, previewImage, image, destination, anchor, scroll = null) {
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
            if (!preview.isConnected || this.imageCache.displayed !== image) {
                return;
            }
            this.positionPopup(anchor);
            const width = this.getPreviewDisplayWidth();
            preview.scrollTop = scroll ? scroll.top * width
                : Math.max(0, preview.scrollHeight * y - preview.clientHeight * 0.32);
            preview.scrollLeft = scroll ? scroll.left * width
                : Math.max(0, preview.scrollWidth * x - preview.clientWidth * 0.5);
            this.schedulePreviewRefresh();
        };
        // Explicit image dimensions make layout available before PNG decoding completes.
        requestAnimationFrame(settlePreview);
    }
    positionPopup(anchor) {
        if (!anchor.isConnected) {
            return;
        }
        const rect = anchor.getBoundingClientRect();
        const margin = PREVIEW_VIEWPORT_MARGIN / 2;
        const width = this.element.getBoundingClientRect().width;
        const roomRight = window.innerWidth - rect.right - 2 * margin;
        const fitsBeside = width <= Math.max(roomRight, rect.left - 2 * margin);
        const above = rect.top - 2 * margin;
        const below = window.innerHeight - rect.bottom - 2 * margin;
        const verticalRoom = Math.max(above, below);
        const maxHeight = fitsBeside ? window.innerHeight - 2 * margin : verticalRoom;
        this.element.style.setProperty("--preview-available-height", `${Math.max(0, maxHeight)}px`);
        const height = this.element.getBoundingClientRect().height;
        let left = rect.left;
        let top;
        if (!fitsBeside || height <= verticalRoom) {
            top = height <= below || below >= above ? rect.bottom + margin : rect.top - margin - height;
        }
        else {
            left = width <= roomRight ? rect.right + margin : rect.left - margin - width;
            top = rect.top + (rect.height - height) / 2;
        }
        this.element.style.left = `${clamp(left, margin, Math.max(margin, window.innerWidth - width - margin))}px`;
        this.element.style.top = `${clamp(top, margin, Math.max(margin, window.innerHeight - height - margin))}px`;
    }
    measurePixelWidth(crop) {
        const loading = this.element.querySelector(".academic-citation-popup__preview > .academic-citation-popup__loading");
        if (loading) {
            // Lay out the same scrollable page height before measuring the content width.
            loading.style.boxSizing = "border-box";
            loading.style.aspectRatio = `${crop.width} / ${crop.height}`;
        }
        return Math.ceil(this.getPreviewDisplayWidth() * this.density);
    }
    getPreviewDisplayWidth() {
        const content = this.element.querySelector(".academic-citation-popup__image, .academic-citation-popup__preview > .academic-citation-popup__loading");
        return content?.getBoundingClientRect().width || this.element.clientWidth
            || Math.max(1, Math.min(MAX_PREVIEW_DISPLAY_WIDTH, window.innerWidth - PREVIEW_VIEWPORT_MARGIN));
    }
}
function popupPart(name) {
    const element = document.createElement("div");
    element.className = `academic-citation-popup__${name}`;
    return element;
}
function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}
