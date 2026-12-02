import {
    compareRasters, compareTextTokens, maximumTextTokensPerPage, mergeTextAndRasterResults, pageChangeResult,
    type PageDiffResult, type RasterPage, type TextToken,
} from "./pdfDiffAlgorithm.mjs";
import { getOrLoadRecentEntry } from "./recentEntries.mjs";

const maxRenderDimension = 1200;
const maxRenderScale = 1.25;
let textMetricsContext: CanvasRenderingContext2D | null | undefined;

export class PdfPageComparator {
    private readonly text = new Map<PdfJsPage, Promise<PdfJsTextContent>>();

    async compare(originalPage: PdfJsPage, modifiedPage: PdfJsPage): Promise<PageDiffResult> {
        const originalViewport = originalPage.getViewport({ scale: 1 });
        const modifiedViewport = modifiedPage.getViewport({ scale: 1 });
        if (Math.abs(originalViewport.width - modifiedViewport.width) > 0.5
            || Math.abs(originalViewport.height - modifiedViewport.height) > 0.5) {
            return pageChangeResult("replace");
        }

        const largestDimension = Math.max(modifiedViewport.width, modifiedViewport.height);
        const scale = Math.min(maxRenderScale, maxRenderDimension / largestDimension);
        const textResult = await this.compareText(originalPage, modifiedPage, scale);
        const [originalRaster, modifiedRaster] = await Promise.all([
            renderPage(originalPage, scale),
            renderPage(modifiedPage, scale)
        ]);
        const rasterResult = compareRasters(originalRaster, modifiedRaster);
        return textResult
            ? mergeTextAndRasterResults(textResult, rasterResult)
            : rasterResult;
    }

    async signature(page: PdfJsPage): Promise<string> {
        const viewport = page.getViewport({ scale: 1 });
        const content = await this.readText(page).catch(() => null);
        let hash = 2166136261;
        let textLength = 0, bodyLength = 0;
        let bodyTop = viewport.height, bodyBottom = 0;
        const folios: { x: number; y: number; width: number; height: number }[] = [];
        for (const item of content?.items ?? []) {
            const value = item.str?.replace(/\s+/gu, "") ?? "";
            if (!value) {
                continue;
            }
            if (item.transform) {
                const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
                if (y >= viewport.height * 0.12 && y <= viewport.height * 0.88) {
                    bodyLength += value.length;
                    bodyTop = Math.min(bodyTop, y);
                    bodyBottom = Math.max(bodyBottom, y);
                } else if (/^\d+$/.test(value)) {
                    // Exclude printed page numbers from both the text and the thumbnail.
                    folios.push({ x, y, width: (item.width ?? 0) * viewport.userUnit,
                        height: Math.hypot(item.transform[2], item.transform[3]) * viewport.userUnit });
                    continue;
                }
            }
            textLength += value.length;
            for (let i = 0; i < value.length; i++) {
                hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
            }
        }
        // A running title alone cannot distinguish a sequence of figure pages.
        if (bodyLength >= 32 && bodyBottom - bodyTop >= viewport.height * 0.03) {
            return `text:${textLength}:${hash}`;
        }
        const scale = 48 / Math.max(viewport.width, viewport.height);
        const raster = await renderPage(page, scale);
        for (const { x, y, width, height } of folios) {
            const left = Math.max(0, Math.floor(x * scale) - 1);
            const right = Math.min(raster.width, Math.ceil((x + width) * scale) + 1);
            if (right <= left) {
                continue;
            }
            const bottom = Math.min(raster.height, Math.ceil((y + height * 0.3) * scale) + 1);
            for (let row = Math.max(0, Math.floor((y - height) * scale) - 1); row < bottom; row++) {
                raster.pixels.fill(255, (row * raster.width + left) * 4, (row * raster.width + right) * 4);
            }
        }
        for (const channel of raster.pixels) {
            hash = Math.imul(hash ^ channel, 16777619);
        }
        return `image:${raster.width}:${raster.height}:${hash}`;
    }

    private async compareText(
        originalPage: PdfJsPage,
        modifiedPage: PdfJsPage,
        scale: number
    ): Promise<PageDiffResult | null> {
        try {
            const [originalContent, modifiedContent] = await Promise.all([
                this.readText(originalPage),
                this.readText(modifiedPage)
            ]);
            const originalViewport = originalPage.getViewport({ scale });
            const modifiedViewport = modifiedPage.getViewport({ scale });
            const originalTokens = collectTextTokens(originalContent, originalViewport);
            if (!originalTokens) {
                return null;
            }
            const modifiedTokens = collectTextTokens(modifiedContent, modifiedViewport);
            if (!modifiedTokens) {
                return null;
            }
            return compareTextTokens(
                originalTokens,
                modifiedTokens,
                originalViewport.width,
                originalViewport.height,
                modifiedViewport.width,
                modifiedViewport.height
            );
        } catch (error) {
            console.warn("Could not compare PDF text. Falling back to page rendering.", error);
            return null;
        }
    }

    private readText(page: PdfJsPage): Promise<PdfJsTextContent> {
        return getOrLoadRecentEntry(this.text, page, 32, () => page.getTextContent());
    }
}

function readerHasBufferedPage(page: PdfJsPage): boolean {
    const viewer = window.PDFViewerApplication.pdfViewer;
    const view = viewer.getPageView(page.pageNumber - 1);
    return !!view && view.pdfPage === page && viewer.getCachedPageViews().has(view);
}

async function renderPage(page: PdfJsPage, scale: number): Promise<RasterPage> {
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    try {
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) {
            throw new Error("Could not create a canvas for PDF comparison.");
        }
        const annotations = readerHasBufferedPage(page)
            ? await page.getAnnotations({ intent: "display" }).catch(() => undefined) : undefined;
        await page.render({
            canvasContext: context,
            viewport,
            annotationMode: window.academicPdfJsAdapter.canvasAnnotationMode(annotations),
            background: "rgb(255, 255, 255)"
        }).promise;
        return { width, height, pixels: context.getImageData(0, 0, width, height).data };
    } finally {
        canvas.width = canvas.height = 0;
        if (!readerHasBufferedPage(page)) {
            page.cleanup();
        }
    }
}

function collectTextTokens(content: PdfJsTextContent, viewport: PdfJsViewport): TextToken[] | null {
    const tokens: TextToken[] = [];
    for (const item of content.items) {
        if (typeof item.str !== "string" || !item.str.trim() || !Array.isArray(item.transform)) {
            continue;
        }

        const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
        const itemWidth = Math.abs(Number(item.width) * viewport.scale);
        const fontHeight = Math.max(1, Math.hypot(transform[2], transform[3]));
        const style = item.fontName ? content.styles?.[item.fontName] : undefined;
        const ascentRatio = style?.ascent
            ?? (style?.descent !== undefined ? 1 + style.descent : 0.8);
        const fallbackTop = -fontHeight * ascentRatio;
        const fallbackBottom = fallbackTop + fontHeight;
        const context = getTextMetricsContext();
        const fontFamily = style?.fontFamily?.trim();
        if (context && fontFamily) {
            context.font = `${fontHeight}px ${fontFamily}`;
        }
        const itemMetrics = context && fontFamily ? context.measureText(item.str) : null;
        for (const match of item.str.matchAll(/\S+/gu)) {
            if (tokens.length >= maximumTextTokensPerPage) {
                return null;
            }
            const start = match.index;
            const end = start + match[0].length;
            let leftRatio = start / item.str.length;
            let rightRatio = end / item.str.length;
            let topOffset = fallbackTop;
            let bottomOffset = fallbackBottom;
            if (context && itemMetrics && itemMetrics.width > 0) {
                const prefixWidth = start === 0 ? 0 : context.measureText(item.str.slice(0, start)).width;
                const tokenMetrics = start === 0 && end === item.str.length ? itemMetrics : context.measureText(match[0]);
                const inkLeft = prefixWidth - tokenMetrics.actualBoundingBoxLeft;
                const inkRight = prefixWidth + tokenMetrics.actualBoundingBoxRight;
                if (Number.isFinite(inkLeft) && Number.isFinite(inkRight) && inkRight > inkLeft) {
                    leftRatio = inkLeft / itemMetrics.width;
                    rightRatio = inkRight / itemMetrics.width;
                } else if (tokenMetrics.width > 0) {
                    leftRatio = prefixWidth / itemMetrics.width;
                    rightRatio = (prefixWidth + tokenMetrics.width) / itemMetrics.width;
                }
                const inkTop = -tokenMetrics.actualBoundingBoxAscent;
                const inkBottom = tokenMetrics.actualBoundingBoxDescent;
                if (Number.isFinite(inkTop) && Number.isFinite(inkBottom) && inkBottom > inkTop) {
                    topOffset = inkTop;
                    bottomOffset = inkBottom;
                }
            }
            const left = transform[4] + itemWidth * leftRatio;
            const right = transform[4] + itemWidth * rightRatio;
            const top = transform[5] + topOffset;
            const bottom = transform[5] + bottomOffset;
            tokens.push({
                text: match[0].normalize(),
                left: Math.min(left, right),
                top: Math.min(top, bottom),
                right: Math.max(left, right),
                bottom: Math.max(top, bottom),
                changedPixels: 1
            });
        }
    }
    return tokens;
}

function getTextMetricsContext(): CanvasRenderingContext2D | null {
    if (textMetricsContext === undefined) {
        textMetricsContext = document.createElement("canvas").getContext("2d");
    }
    return textMetricsContext;
}
