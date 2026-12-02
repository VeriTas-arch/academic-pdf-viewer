import { preparePageExcerpts, type MeasuredTextRow } from "./citationPreviewLines.mjs";
import { getOrLoadRecentEntry, getRecentEntry, setRecentEntry } from "./recentEntries.mjs";

const MAX_DOCUMENT_CACHE_ENTRIES = 64;
const TEXT_RADIUS_PX = 90;
const PREVIEW_MARGIN_FALLBACK_RATIO = 0.08;
const TEXT_BOUND_PADDING_PX = 28;

export interface ResolvedDestination {
    pageNumber: number;
    name?: string;
    pdfX: number | null;
    pdfY: number | null;
}

interface PreviewPageText {
    viewport: PdfJsViewport;
    excerptAt: ReturnType<typeof preparePageExcerpts>;
    crop: ViewportRect;
}

/** Caches belong to one PDF, including reads that finish after the viewer opens another one. */
export class CitationPreviewDocument {
    private readonly excerpts = new Map<string, string>();
    private readonly destinations = new Map<string, Promise<unknown[] | null>>();
    private readonly annotations = new Map<number, Promise<PdfJsAnnotation[]>>();
    private readonly text = new Map<number, Promise<PreviewPageText>>();

    constructor(readonly pdf: PdfJsDocument) {}

    async resolveDestination(dest: PdfJsDestination): Promise<ResolvedDestination | null> {
        const explicitDest = typeof dest === "string"
            ? await getOrLoadRecentEntry(this.destinations, dest, MAX_DOCUMENT_CACHE_ENTRIES, () => this.pdf.getDestination(dest))
            : dest;
        if (!Array.isArray(explicitDest) || explicitDest.length < 2) {
            return null;
        }

        const destRef = explicitDest[0];
        let pageNumber: number | null = null;
        if (typeof destRef === "number" && Number.isInteger(destRef)) {
            pageNumber = destRef + 1;
        } else if (destRef && typeof destRef === "object") {
            pageNumber = this.pdf.cachedPageNumber?.(destRef) ?? null;
            if (!pageNumber) {
                pageNumber = (await this.pdf.getPageIndex(destRef)) + 1;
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

    getAnnotations(pageNumber: number): Promise<PdfJsAnnotation[]> {
        return getOrLoadRecentEntry(this.annotations, pageNumber, MAX_DOCUMENT_CACHE_ENTRIES, async () => {
            const page = await this.pdf.getPage(pageNumber);
            return page.getAnnotations({ intent: "display" });
        });
    }

    getPageText(pageNumber: number): Promise<PreviewPageText> {
        return getOrLoadRecentEntry(this.text, pageNumber, MAX_DOCUMENT_CACHE_ENTRIES, async () => {
            const page = await this.pdf.getPage(pageNumber);
            const content = await page.getTextContent();
            return measurePageText(content.items, page.getViewport({ scale: 1 }));
        });
    }

    getExcerpt(destination: ResolvedDestination): string | Promise<string> {
        const key = `${destination.pageNumber}:${destination.pdfX}:${destination.pdfY}:${destination.name ?? ""}`;
        return getRecentEntry(this.excerpts, key) ?? this.getPageText(destination.pageNumber).then(({ viewport, excerptAt }) => {
            const point = destinationPoint(destination, viewport);
            const text = excerptAt(point.y, { textRadiusPx: TEXT_RADIUS_PX, targetX: point.x }, destination.name);
            setRecentEntry(this.excerpts, key, text, MAX_DOCUMENT_CACHE_ENTRIES);
            return text;
        });
    }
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

export function destinationPoint({ pdfX, pdfY }: ResolvedDestination, viewport: PdfJsViewport) {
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

function measurePageText(items: PdfJsTextItem[], viewport: PdfJsViewport): PreviewPageText {
    const rows: MeasuredTextRow[] = [];
    let minX = Infinity;
    let maxX = -Infinity;
    for (const item of items) {
        if (typeof item.str !== "string" || !item.str.trim() || !Array.isArray(item.transform)) {
            continue;
        }
        const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
        const x = transform[4];
        const width = Math.abs((item.width ?? 0) * viewport.scale);
        if (typeof item.width === "number") {
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x + width);
        }
        rows.push({
            text: item.str,
            x, width,
            height: Math.hypot(transform[2], transform[3]),
            y: transform[5]
        });
    }
    let margin = viewport.width * PREVIEW_MARGIN_FALLBACK_RATIO;
    if (Number.isFinite(minX) && Number.isFinite(maxX) && maxX > minX) {
        // Symmetric cropping must retain the wider side of asymmetric content.
        margin = Math.max(0, Math.min(minX - TEXT_BOUND_PADDING_PX, viewport.width - (maxX + TEXT_BOUND_PADDING_PX)));
    }
    const crop = { left: margin, top: 0, width: Math.max(1, viewport.width - margin - margin), height: viewport.height };
    return { viewport, excerptAt: preparePageExcerpts(rows), crop };
}

