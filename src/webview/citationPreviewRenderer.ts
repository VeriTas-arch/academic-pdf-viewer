import type { CitationPreviewDocument } from "./citationPreviewDocument.mjs";
import type { CitationPreviewImageCache, ImagePreview } from "./citationPreviewImageCache.mjs";
import { pdfjsAdapter } from "./pdfjsAdapter.js";

const MAX_PREVIEW_PIXELS = 25600000;
const MAX_PREVIEW_DIMENSION = 16384;

interface PreviewRenderOptions {
    app: PdfJsApplication;
    cache: CitationPreviewImageCache;
    signal: AbortSignal;
    measurePixelWidth(crop: ViewportRect): number;
}

export async function renderPreviewImage(
    source: CitationPreviewDocument, pageNumber: number,
    { app, cache, signal, measurePixelWidth }: PreviewRenderOptions
): Promise<ImagePreview | null> {
    const page = await source.pdf.getPage(pageNumber);
    if (signal.aborted) {
        return null;
    }
    const viewer = app.pdfViewer;
    const nativeFormLayer = viewer.getPageView(pageNumber - 1)?.annotationLayer?.renderForms;
    const [{ viewport: baseViewport, crop: baseCrop }, annotations] = await Promise.all([
        source.getPageText(pageNumber),
        nativeFormLayer ? source.getAnnotations(pageNumber).catch(() => undefined) : undefined
    ]);
    if (signal.aborted) {
        return null;
    }
    const maxPixelScale = Math.min(
        Math.sqrt(MAX_PREVIEW_PIXELS / (baseCrop.width * baseCrop.height)),
        MAX_PREVIEW_DIMENSION / baseCrop.width,
        MAX_PREVIEW_DIMENSION / baseCrop.height
    );
    const maxPixelWidth = Math.max(1, Math.floor(baseCrop.width * maxPixelScale));
    const pixelWidth = Math.max(1, Math.min(measurePixelWidth(baseCrop), maxPixelWidth));
    const scale = Math.min(pixelWidth / baseCrop.width, maxPixelScale);
    const pixelHeight = Math.max(1, Math.floor(baseCrop.height * scale));
    const cachedPreview = cache.get(pageNumber);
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
    const renderTask = page.render({
        canvasContext: context,
        viewport: croppedViewport,
        annotationMode: pdfjsAdapter.canvasAnnotationMode(annotations)
    });
    const cancel = () => renderTask.cancel();
    signal.addEventListener("abort", cancel);
    try {
        await renderTask.promise;
    } catch (error) {
        canvas.width = canvas.height = 0;
        if (error instanceof Error && error.name === "RenderingCancelledException") {
            return null;
        }
        throw error;
    } finally {
        signal.removeEventListener("abort", cancel);
        // Like PDF.js thumbnails, a preview owns no page resources after drawing.
        const view = viewer.getPageView(pageNumber - 1);
        if (app.pdfDocument === source.pdf && (!view || !viewer.getCachedPageViews().has(view))) {
            page.cleanup();
        }
    }
    if (signal.aborted) {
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
