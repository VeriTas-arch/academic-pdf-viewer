import { getRecentEntry } from "./recentEntries.mjs";

interface PreviewGeometry {
    pageNumber: number;
    pixelWidth: number;
    pixelHeight: number;
    maxPixelWidth: number;
    viewport: PdfJsViewport;
    crop: ViewportRect;
}

interface CanvasPreview extends PreviewGeometry {
    canvas: HTMLCanvasElement;
}

interface CachedImagePreview extends PreviewGeometry {
    blob: Blob;
    element?: HTMLImageElement;
}

export type ImagePreview = CanvasPreview | CachedImagePreview;

interface PendingPreviewEncoding {
    generation: number;
    image: CanvasPreview;
    cancelStart?: () => void;
}

const MAX_PREVIEW_CACHE_ENTRIES = 64;
const MAX_PREVIEW_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_DECODED_PREVIEW_PIXELS = 80 * 1024 * 1024;
const DECODED_PREVIEW_IDLE_MS = 15_000;
const PREVIEW_SNAPSHOT_DELAY_MS = 50;

export class CitationPreviewImageCache {
    private readonly encoded = new Map<number, CachedImagePreview>();
    private encodedBytes = 0;
    private decodedIdleTimer: number | null = null;
    private pendingEncoding: PendingPreviewEncoding | null = null;
    private displayedImage: ImagePreview | null = null;
    private generation = 0;

    get displayed(): ImagePreview | null {
        return this.displayedImage;
    }

    display(image: ImagePreview | null): HTMLCanvasElement | HTMLImageElement | null {
        const previous = this.displayedImage;
        if (previous !== image) {
            this.displayedImage = image;
            if (previous && "canvas" in previous) {
                previous.canvas.remove();
                this.releaseUnusedCanvas(previous);
            } else if (previous) {
                if (this.encoded.get(previous.pageNumber) !== previous) {
                    releaseDecodedImage(previous);
                }
                if (this.decodedIdleTimer === null) {
                    this.decodedIdleTimer = window.setTimeout(() => this.releaseDecoded(), DECODED_PREVIEW_IDLE_MS);
                }
            }
            if (image && "canvas" in image) {
                this.scheduleEncoding(image);
            }
        }
        return image && ("canvas" in image ? image.canvas : this.decodedElement(image));
    }

    get(pageNumber: number): ImagePreview | undefined {
        const cached = getRecentEntry(this.encoded, pageNumber);
        const pending = this.pendingEncoding;
        if (pending?.image.pageNumber === pageNumber && pending.generation === this.generation
            && (!cached || pending.image.pixelWidth > cached.pixelWidth)) {
            return pending.image;
        }
        return cached;
    }

    private scheduleEncoding(image: CanvasPreview): void {
        if (this.pendingEncoding) {
            return;
        }
        const pending: PendingPreviewEncoding = { generation: this.generation, image };
        this.pendingEncoding = pending;
        // Canvas readback can occupy more than a frame. Allow the first paint and immediate input to finish.
        const frame = requestAnimationFrame(() => {
            const timer = window.setTimeout(() => { void this.encode(pending); }, PREVIEW_SNAPSHOT_DELAY_MS);
            pending.cancelStart = () => window.clearTimeout(timer);
        });
        pending.cancelStart = () => cancelAnimationFrame(frame);
    }

    private async encode(pending: PendingPreviewEncoding): Promise<void> {
        pending.cancelStart = undefined;
        const { generation, image } = pending;
        const { canvas, ...geometry } = image;
        try {
            const blob = await canvasToPngBlob(canvas);
            if (this.generation !== generation || (this.encoded.get(image.pageNumber)?.pixelWidth ?? 0) > canvas.width) {
                return;
            }
            this.storeEncoded({ ...geometry, blob });
        } catch (error) {
            console.warn("Failed to cache PDF link image preview.", error);
        } finally {
            this.pendingEncoding = null;
            this.releaseUnusedCanvas(image);
            const displayed = this.displayedImage;
            if (displayed && "canvas" in displayed && displayed !== image) {
                this.scheduleEncoding(displayed);
            }
        }
    }

    cancelScheduledEncoding(): void {
        const pending = this.pendingEncoding;
        if (pending?.cancelStart) {
            pending.cancelStart();
            this.pendingEncoding = null;
            this.releaseUnusedCanvas(pending.image);
        }
    }

    private decodedElement(image: CachedImagePreview): HTMLImageElement {
        if (this.decodedIdleTimer !== null) {
            clearTimeout(this.decodedIdleTimer);
            this.decodedIdleTimer = null;
        }
        if (image.element) {
            return image.element;
        }
        // Keep the most recently viewed decoded images. Their PNGs have a separate byte limit.
        let pixels = image.pixelWidth * image.pixelHeight;
        for (const other of [...this.encoded.values()].reverse()) {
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

    private storeEncoded(image: CachedImagePreview): void {
        if (image.blob.size > MAX_PREVIEW_CACHE_BYTES) {
            return;
        }
        this.evict(image.pageNumber);
        this.encoded.set(image.pageNumber, image);
        this.encodedBytes += image.blob.size;
        while (this.encoded.size > MAX_PREVIEW_CACHE_ENTRIES
            || this.encodedBytes > MAX_PREVIEW_CACHE_BYTES) {
            this.evict(this.encoded.keys().next().value!);
        }
    }

    private evict(pageNumber: number): void {
        const image = this.encoded.get(pageNumber);
        if (!image) {
            return;
        }
        this.encoded.delete(pageNumber);
        this.encodedBytes -= image.blob.size;
        if (image !== this.displayedImage) {
            releaseDecodedImage(image);
        }
    }

    releaseDecoded(): void {
        if (this.decodedIdleTimer !== null) {
            clearTimeout(this.decodedIdleTimer);
            this.decodedIdleTimer = null;
        }
        for (const image of this.encoded.values()) {
            if (image !== this.displayedImage) {
                releaseDecodedImage(image);
            }
        }
    }

    clear(): void {
        this.generation++;
        this.cancelScheduledEncoding();
        this.releaseDecoded();
        this.encoded.clear();
        this.encodedBytes = 0;
    }

    releaseUnusedCanvas(image: CanvasPreview): void {
        if (image === this.displayedImage || this.pendingEncoding?.image === image) {
            return;
        }
        image.canvas.width = image.canvas.height = 0;
    }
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
