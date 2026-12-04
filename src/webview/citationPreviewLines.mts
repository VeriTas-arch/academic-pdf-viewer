import { findMarginNumbers, hasPotentialMarginNumbers } from "./marginNumbers.mjs";

export interface PositionedTextRow {
    text: string;
    x: number;
    y: number;
    width?: number;
    height?: number;
}

export type MeasuredTextRow = PositionedTextRow & { width: number; height: number };

const entryLabel = /^(?:\[(\d{1,4})\]|(\d{1,4})([.)])(?=\s|$))/u;
const captionPrefix = /^(?:fig(?:ure)?\.?|tab(?:le)?\.?|图|圖|表)\s*(?=[A-Z]?\d|$)/iu;
const captionLabel = /^(fig(?:ure)?\.?|tab(?:le)?\.?|图|圖|表)\s*([A-Z]?\d+(?:[.-]\d+)*[a-z]?)(?=[\s.:：|–—]|$)/iu;

export function extractPreviewText(rows: readonly MeasuredTextRow[], y: number | null,
    options: CollectNearbyLinesOptions, destinationName?: string): string {
    return preparePageExcerpts(rows)(y, options, destinationName);
}

export function preparePageExcerpts(rows: readonly MeasuredTextRow[]) {
    let body = rows;
    if (hasPotentialMarginNumbers(rows, row => row.text.trim())) {
        const runs = rows.map(row => ({
            text: row.text.trim(), row,
            rect: { top: row.y - row.height, left: row.x, right: row.x + row.width, height: row.height }
        }));
        const margins = findMarginNumbers(runs);
        if (margins.size) {
            body = runs.filter(run => !margins.has(run)).map(run => run.row);
        }
    }
    return (y: number | null, options: CollectNearbyLinesOptions, destinationName?: string): string => {
        const namedCaption = /^(fig(?:ure)?|tab(?:le)?)[.:_-](.*)/i.exec(destinationName ?? "");
        if (y !== null && (namedCaption || !destinationName)) {
            const text = captionAt(body, y, options, namedCaption);
            if (text) {
                return text;
            }
        }
        const namedCitation = /^(?:cite|bib)[.:_-]/i.test(destinationName ?? "");
        // Named figures, equations and sections can legitimately start with a number.
        const namedContext = /^(?:fig(?:ure)?|tab(?:le)?|eq(?:uation)?|(?:sub)*section|chapter|appendix|page)(?:[.:*_-]|$)/i.test(destinationName ?? "");
        if (y !== null && typeof options.targetX === "number" && !namedContext) {
            const text = numberedEntry(body, y, options.targetX, options.textRadiusPx, namedCitation);
            if (text) {
                return text;
            }
        }
        return collectNearbyLinesFromRows(body, y, options).slice(0, 4).join(" ");
    };
}

function captionAt(rows: readonly MeasuredTextRow[], y: number, options: CollectNearbyLinesOptions,
    named: RegExpExecArray | null): string {
    const candidates = rows.filter(row => captionPrefix.test(row.text.trim())
        && (named || Math.abs(row.y - y) <= row.height * 2));
    const distance = (row: MeasuredTextRow) => Math.abs(row.y - y) + Math.abs(row.x - (options.targetX ?? row.x)) * 0.25;
    for (const start of candidates.sort((a, b) => distance(a) - distance(b))) {
        const nearby = rows.filter(row => row.y >= start.y - 4 && row.y <= start.y + options.textRadiusPx);
        const [left, right] = columnBounds(nearby, start.x);
        if (!named && typeof options.targetX === "number" && (options.targetX < left || options.targetX > right)) {
            continue;
        }
        const lines = groupLines(rows.filter(row => row.y >= start.y - 4 && row.x >= left && row.x + row.width <= right));
        const first = lines[0];
        const label = first && captionLabel.exec(first.text);
        if (!label) {
            continue;
        }
        if (named) {
            const sameKind = /^fig/i.test(named[1]) === /^(?:fig|图|圖)/iu.test(label[1]);
            const numberedTarget = /^[A-Z]?\d+(?:[.-]\d+)*[a-z]?$/i.test(named[2]);
            if (!sameKind || (numberedTarget && named[2].toLowerCase() !== label[2].toLowerCase())) {
                continue;
            }
        }
        const content = [first.text];
        for (let i = 1; i < lines.length; i++) {
            const line = lines[i];
            if (line.y - lines[i - 1].y > first.height * 1.65 || line.height > first.height * 1.3
                || captionLabel.test(line.text)) {
                break;
            }
            content.push(line.text);
        }
        return joinExcerptLines(content);
    }
    return "";
}

function numberedEntry(rows: readonly MeasuredTextRow[], y: number, x: number, radius: number, namedCitation: boolean): string {
    const nearby = rows.filter(row => row.y >= y - 2 && row.y <= y + radius);
    const [left, right] = columnBounds(nearby, x);
    const lines = groupLines(rows.filter(row => row.x >= left && row.x + row.width <= right));
    const index = lines.findIndex(line => line.y >= y - 2);
    const first = lines[index];
    if (!first || first.y - y > first.height * 1.8 || Math.abs(first.x - x) > first.height * 3) {
        return "";
    }
    const label = entryLabel.exec(first.text);
    if (!label) {
        return "";
    }
    const number = Number(label[1] ?? label[2]);
    const alignedNumber = (line: typeof first) => {
        const other = entryLabel.exec(line.text);
        return other && other[3] === label[3] && Math.abs(line.x - first.x) <= first.height * 1.5
            ? Number(other[1] ?? other[2]) : null;
    };
    const result = [first.text];
    let next: number | null = null;
    for (let i = index + 1; i < lines.length; i++) {
        const line = lines[i];
        next = alignedNumber(line);
        if (next !== null || line.y - lines[i - 1].y > first.height * 1.8
            || line.height > first.height * 1.3 || line.x < first.x - first.height) {
            break;
        }
        result.push(line.text);
    }
    if (!namedCitation) {
        const before = lines.slice(0, index);
        const hasCitationContext = result.some(text => /\b(?:(?:18|19|20)\d{2}[a-z]?\b|doi\b|arxiv\b|10\.\d{4,9}\/)/i.test(text))
            || before.some(line => /^(?:references|bibliography|literature cited|参考文献|參考文獻)$/i.test(line.text));
        const previous = before.reverse().map(alignedNumber).find(value => value !== null);
        if (!hasCitationContext || (next !== number + 1 && previous !== number - 1)) {
            return "";
        }
    }
    return joinExcerptLines(result);
}

function joinExcerptLines(lines: string[]): string {
    return lines.join("\n")
        .replace(/\u00ad\n/gu, "")
        .replace(/(\p{L}[-\u2010])\n(?=\p{L})/gu, "$1")
        .replace(/\n/gu, " ");
}

export interface CollectNearbyLinesOptions {
    textRadiusPx: number;
    targetX?: number | null;
    maxCandidateRows?: number;
    maxReturnedLines?: number;
}

export function collectNearbyLinesFromRows(
    rows: ReadonlyArray<PositionedTextRow>,
    targetY: number | null,
    options: CollectNearbyLinesOptions
): string[] {
    const nearbyRows = targetY === null
        ? []
        : rows.filter(row => Math.abs(row.y - targetY) <= options.textRadiusPx);
    const isFallback = targetY !== null && nearbyRows.length === 0;
    let candidateRows = isFallback || targetY === null ? rows : nearbyRows;
    if (typeof options.targetX === "number" && targetY !== null && !isFallback) {
        // Link destinations usually sit just above the first baseline of the entry.
        const following = nearbyRows.filter(row => row.y >= targetY - 2);
        const local = following.length ? following : nearbyRows;
        const [left, right] = columnBounds(local, options.targetX);
        candidateRows = local.filter(row => row.x >= left && row.x + (row.width ?? 0) <= right);
    }
    if (candidateRows.length === 0) {
        return [];
    }

    const sortedCandidateRows = [...candidateRows];
    sortedCandidateRows.sort((a, b) => Math.abs(a.y - (targetY ?? a.y)) - Math.abs(b.y - (targetY ?? b.y)) || a.y - b.y || a.x - b.x);
    const selectedRows = sortedCandidateRows.slice(0, options.maxCandidateRows ?? 40);
    const renderedLines = groupLines(selectedRows).map(line => line.text);
    return isFallback ? renderedLines.slice(0, options.maxReturnedLines ?? 4) : renderedLines;
}

function groupLines(rows: readonly PositionedTextRow[]) {
    const lines: Array<{ y: number; parts: PositionedTextRow[] }> = [];
    for (const row of [...rows].sort((a, b) => a.y - b.y || a.x - b.x)) {
        const last = lines[lines.length - 1];
        if (!last || Math.abs(last.y - row.y) > 4) {
            lines.push({ y: row.y, parts: [row] });
        } else {
            last.parts.push(row);
        }
    }

    return lines.map(({ y, parts }) => {
        parts.sort((a, b) => a.x - b.x);
        let text = parts[0].text;
        let height = parts[0].height ?? 0;
        for (let i = 1; i < parts.length; i++) {
            const prev = parts[i - 1];
            const gap = parts[i].x - prev.x - (prev.width ?? 0);
            text += (prev.height && gap <= prev.height * 0.12 ? "" : " ") + parts[i].text;
            height = Math.max(height, parts[i].height ?? 0);
        }
        return { x: parts[0].x, y, height, text: text.replace(/\s+/gu, " ").trim() };
    }).filter(line => line.text);
}

function columnBounds(rows: readonly PositionedTextRow[], x: number): [number, number] {
    if (rows.some(row => !row.width)) {
        return [-Infinity, Infinity];
    }
    // A gutter must stay clear across the nearby lines. A short final line or
    // a hanging indent alone should not split an otherwise continuous column.
    const byX = [...rows].sort((a, b) => a.x - b.x);
    let left = -Infinity;
    let right = -Infinity;
    for (let i = 0; i < byX.length; i++) {
        const row = byX[i];
        const previous = byX[i - 1];
        const labelGap = previous && /^(?:\[\d+\]|\d+[.)])$/.test(previous.text.trim())
            ? (previous.height ?? 0) * 2.5 : 0;
        if (i && row.x - right >= Math.max(12, labelGap)) {
            const middle = (right + row.x) / 2;
            if (x < middle) {
                return [left, middle];
            }
            left = middle;
        }
        right = Math.max(right, row.x + row.width!);
    }
    return [left, Infinity];
}
