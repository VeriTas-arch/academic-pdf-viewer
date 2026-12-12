import { destinationPoint, type CitationPreviewDocument, type ResolvedDestination } from "./citationPreviewDocument.mjs";
import { CitationPreviewImageCache, type ImagePreview } from "./citationPreviewImageCache.mjs";
import { renderPreviewImage } from "./citationPreviewRenderer.js";
import { PreviewTimer, SCALE_RENDER_DEBOUNCE_MS } from "./citationPreviewTimer.js";

const MAX_PREVIEW_DISPLAY_WIDTH = 760;
const PREVIEW_VIEWPORT_MARGIN = 16;
const loadingPreview = "Loading preview…";
const noNearbyText = "No nearby text found.";

interface PreviewTarget {
    source: CitationPreviewDocument;
    anchor: HTMLElement;
    dest: PdfJsDestination;
    resolutionScale: number;
}

export class CitationPreviewPopup {
    readonly element = document.createElement("div");
    private readonly imageCache = new CitationPreviewImageCache();
    private readonly header = popupPart("meta");
    private readonly copyButton = document.createElement("button");
    private readonly copyFeedbackTimer = new PreviewTimer();
    private readonly excerpt = popupPart("text");
    private readonly caption = popupPart("caption");
    private readonly refreshTimer = new PreviewTimer();
    private displayWidth = 0;
    private displayDensity = 0;
    private request?: { target: PreviewTarget; controller: AbortController };

    constructor(private readonly app: PdfJsApplication) {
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
    }

    get open(): boolean {
        return this.element.classList.contains("is-open");
    }

    get interacting(): boolean {
        return this.element.matches(":hover") || this.hasExcerptSelection;
    }

    get hasExcerptSelection(): boolean {
        const selection = document.getSelection();
        return !!selection && !selection.isCollapsed && this.excerpt.contains(selection.anchorNode);
    }

    clearCache(): void {
        this.imageCache.clear();
    }

    releaseImages(): void {
        this.imageCache.cancelScheduledEncoding();
        this.imageCache.releaseDecoded();
    }

    hide(): void {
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

    private get density(): number {
        return this.request?.target.resolutionScale || Math.max(2, window.devicePixelRatio || 1);
    }

    refresh(): void {
        if (!this.open || !this.request) {
            return;
        }
        this.positionPopup(this.request.target.anchor);
        this.schedulePreviewRefresh();
    }

    private schedulePreviewRefresh(): void {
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

    async show(target: PreviewTarget, preserveScroll = false): Promise<void> {
        const { source, anchor, dest } = target;
        this.request?.controller.abort();
        const controller = new AbortController();
        const { signal } = controller;
        this.request = { target, controller };
        const destination = await source.resolveDestination(dest).catch((error: unknown): null => {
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
        } else if (!preserveScroll) {
            this.imageCache.display(null);
            const preview = popupPart("preview");
            const loading = popupPart("loading");
            loading.textContent = loadingPreview;
            preview.append(loading);
            this.element.replaceChildren(this.header, preview);
        }
        this.positionPopup(anchor);

        const imagePreview = cachedImage && cachedImage.pixelWidth >= Math.min(cachedImage.maxPixelWidth,
            Math.ceil(this.getPreviewDisplayWidth() * this.density))
            ? cachedImage
            : renderPreviewImage(source, destination.pageNumber, {
                app: this.app,
                cache: this.imageCache,
                signal,
                measurePixelWidth: crop => this.measurePixelWidth(crop)
            }).catch((error: unknown): null => {
                console.warn("Failed to render PDF link image preview.", error);
                return null;
            });
        const [text, image] = await Promise.all([
            Promise.resolve(excerpt).catch((error: unknown): string => {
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
        this.renderPopupContent(
            destination,
            text,
            image,
            anchor,
            preserveScroll || Boolean(cachedImage)
        );
    }

    private renderPopupContent(
        destination: ResolvedDestination,
        text: string,
        image: ImagePreview | null,
        anchor: HTMLElement,
        preserveScroll = false
    ): void {
        const previous = this.element.querySelector<HTMLElement>(".academic-citation-popup__preview");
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
        } else {
            requestAnimationFrame(() => this.positionPopup(anchor));
        }
        this.displayWidth = this.getPreviewDisplayWidth();
        this.displayDensity = this.density;
    }

    private setExcerpt(text: string): void {
        const content = text || noNearbyText;
        this.copyButton.hidden = !text || text === loadingPreview;
        if (this.excerpt.textContent !== content) {
            this.excerpt.textContent = content;
            this.excerpt.scrollTop = 0;
        }
    }

    private async copyExcerpt(): Promise<void> {
        const text = this.excerpt.textContent;
        if (!text || this.copyButton.hidden) {
            return;
        }
        const request = this.request;
        let feedback: string;
        try {
            await navigator.clipboard.writeText(text);
            feedback = "Copied";
        } catch {
            feedback = "Copy failed. Select the excerpt and use the copy shortcut.";
        }
        if (request === this.request) {
            this.setCopyFeedback(feedback);
            this.copyFeedbackTimer.schedule(1800, () => this.setCopyFeedback("Copy excerpt"));
        }
    }

    private setCopyFeedback(label: string): void {
        this.copyButton.title = label;
        this.copyButton.setAttribute("aria-label", label);
        this.copyButton.classList.toggle("is-copied", label === "Copied");
    }

    private scrollPreviewToDestination(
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

    private positionPopup(anchor: HTMLElement): void {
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
        let top: number;
        if (!fitsBeside || height <= verticalRoom) {
            top = height <= below || below >= above ? rect.bottom + margin : rect.top - margin - height;
        } else {
            left = width <= roomRight ? rect.right + margin : rect.left - margin - width;
            top = rect.top + (rect.height - height) / 2;
        }
        this.element.style.left = `${clamp(left, margin, Math.max(margin, window.innerWidth - width - margin))}px`;
        this.element.style.top = `${clamp(top, margin, Math.max(margin, window.innerHeight - height - margin))}px`;
    }

    private measurePixelWidth(crop: ViewportRect): number {
        const loading = this.element.querySelector<HTMLElement>(".academic-citation-popup__preview > .academic-citation-popup__loading");
        if (loading) {
            // Lay out the same scrollable page height before measuring the content width.
            loading.style.boxSizing = "border-box";
            loading.style.aspectRatio = `${crop.width} / ${crop.height}`;
        }
        return Math.ceil(this.getPreviewDisplayWidth() * this.density);
    }

    private getPreviewDisplayWidth(): number {
        const content = this.element.querySelector<HTMLElement>(
            ".academic-citation-popup__image, .academic-citation-popup__preview > .academic-citation-popup__loading"
        );
        return content?.getBoundingClientRect().width || this.element.clientWidth
            || Math.max(1, Math.min(MAX_PREVIEW_DISPLAY_WIDTH, window.innerWidth - PREVIEW_VIEWPORT_MARGIN));
    }
}

function popupPart(name: string): HTMLDivElement {
    const element = document.createElement("div");
    element.className = `academic-citation-popup__${name}`;
    return element;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
}
