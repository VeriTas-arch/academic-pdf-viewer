import { findMarginNumbers, hasPotentialMarginNumbers, marginNumberCandidate } from "./marginNumbers.mjs";

interface TextRun {
    span: HTMLElement;
    text: string;
    rect: DOMRect;
}

interface CopyPage {
    number: number;
    label: string;
    bounds: DOMRect;
    spans: HTMLElement[];
    vocabulary?: Set<string>;
}

interface CopyLine {
    text: string;
    left: number;
    right: number;
    top: number;
    bottom: number;
    page: CopyPage;
}

function selectedText(range: Range, { span, text }: TextRun): string {
    const hasStart = span.contains(range.startContainer);
    const hasEnd = span.contains(range.endContainer);
    if (hasStart && hasEnd) {
        return range.toString();
    }
    if (!hasStart && !hasEnd) {
        return text;
    }
    const part = range.cloneRange();
    if (!hasStart) {
        part.setStart(span, 0);
    }
    if (!hasEnd) {
        part.setEnd(span, span.childNodes.length);
    }
    return part.toString();
}

function selectedLines(layer: HTMLElement, range: Range): CopyLine[] {
    const spans = [...layer.querySelectorAll<HTMLElement>("span[dir]")];
    const selected = spans.filter(span => range.intersectsNode(span));
    // Only a selected standalone number can require the rest of the page to identify margin labels.
    const checkMargins = selected.some(span => marginNumberCandidate.test(span.textContent))
        && hasPotentialMarginNumbers(spans, span => span.textContent);
    const runs = (checkMargins ? spans : selected).map(span => ({
        span, text: span.textContent, rect: span.getBoundingClientRect()
    }));
    const margins = checkMargins ? findMarginNumbers(runs) : undefined;
    const element = layer.closest<HTMLElement>(".page");
    const number = Number(element?.dataset.pageNumber);
    const page: CopyPage = {
        number, label: element?.dataset.pageLabel ?? String(number), bounds: layer.getBoundingClientRect(), spans
    };
    const lines: CopyLine[] = [];
    for (const run of runs) {
        if (margins && (margins.has(run) || !range.intersectsNode(run.span))) {
            continue;
        }
        const text = selectedText(range, run);
        const { left, right, top, bottom, height } = run.rect;
        const line = lines.at(-1);
        if (!text.trim()) {
            if (line && text) {
                line.text += " ";
            }
            continue;
        }
        const overlap = line ? Math.min(line.bottom, bottom) - Math.max(line.top, top) : 0;
        if (line && overlap > Math.min(height, line.bottom - line.top) * 0.2
            && left >= line.left - height / 2 && left - line.right < height * 2) {
            const gap = left - line.right > height * 0.15 && !/\s$/.test(line.text) && !/^\s/.test(text);
            line.text += (gap ? " " : "") + text;
            line.right = Math.max(line.right, right);
            line.top = Math.min(line.top, top);
            line.bottom = Math.max(line.bottom, bottom);
        } else {
            lines.push({ text, left, right, top, bottom, page });
        }
    }
    return lines;
}

function isInterveningPageNumber(line: CopyLine, index: number, lines: CopyLine[]): boolean {
    const label = line.text.trim();
    if (index === 0 || index === lines.length - 1 || label !== line.page.label || !/^(?:\d+|[ivxlcdm]+)$/i.test(label)) {
        return false;
    }
    const { top, height } = line.page.bounds;
    return (lines[index + 1].page !== line.page && line.top >= top + height * 0.88)
        || (lines[index - 1].page !== line.page && line.bottom <= top + height * 0.12);
}

function startsParagraph(line: CopyLine, next: CopyLine): boolean {
    const height = Math.max(line.bottom - line.top, next.bottom - next.top);
    const following = next.text.trimStart();
    if (/^(?:\d+[.)]\s|[•‣])/.test(following)) {
        return true;
    }
    if (line.page === next.page) {
        return next.top < line.top + height * 0.4 || next.top - line.bottom > height * 0.8
            || next.left - line.left > height * 1.2 || next.right < line.left || next.left > line.right;
    }
    // Join only an unfinished sentence at the foot and head of adjacent, aligned columns.
    const before = line.page.bounds, after = next.page.bounds;
    const leftOffset = (line.left - before.left) / before.width - (next.left - after.left) / after.width;
    return next.page.number !== line.page.number + 1
        || line.bottom < before.top + before.height * 0.67 || next.top > after.top + after.height * 0.33
        || Math.abs(leftOffset) * after.width > height * 0.75
        || Math.min(line.bottom - line.top, next.bottom - next.top) < height * 0.8
        || !/[\p{L}\p{M}\p{N},，、\u00ad\u2010-]$/u.test(line.text.trimEnd())
        || !/^[\p{Ll}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(following)
        || /^\(?[a-z][.)]\s/i.test(following);
}

function joinLines(lines: CopyLine[]): string {
    const output: string[] = [];
    for (const [i, line] of lines.entries()) {
        let text = line.text.trim();
        const next = lines[i + 1];
        if (next) {
            const following = next.text.trimStart();
            if (startsParagraph(line, next)) {
                text += "\n\n";
            } else if (text.endsWith("\u00ad")) {
                text = text.slice(0, -1);
            } else {
                const prefix = text.match(/(\p{L}+)[-\u2010]$/u)?.[1];
                const suffix = following.match(/^\p{Ll}\p{L}*/u)?.[0];
                if (prefix && suffix) {
                    // A printed hyphen alone cannot distinguish a wrapped word from a compound.
                    const vocabulary = line.page.vocabulary ??= new Set(line.page.spans.flatMap(span => span.textContent.toLowerCase().replaceAll("\u2010", "-")
                        .match(/\p{L}+(?:-\p{L}+)*/gu) ?? []));
                    if (vocabulary.has((prefix + suffix).toLowerCase()) && !vocabulary.has((prefix + "-" + suffix).toLowerCase())) {
                        text = text.slice(0, -1);
                    }
                } else if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(text)
                    || !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(following)) {
                    text += " ";
                }
            }
        }
        output.push(text);
    }
    return output.join("");
}

export function getSelectedParagraphText(selection: Selection): string {
    const range = selection.getRangeAt(0);
    const layers = [...document.querySelectorAll<HTMLElement>("#viewer .textLayer")].filter(layer => range.intersectsNode(layer));
    // Keep native reading order for vertical, rotated or right-to-left text.
    const nativeOrder = layers.some(layer => Number(layer.dataset.mainRotation || 0) !== 0
        || [...layer.querySelectorAll('[dir="rtl"], [style*="--rotate"]')].some(span => range.intersectsNode(span)));
    const text = nativeOrder ? selection.toString() : joinLines(layers.flatMap(layer => selectedLines(layer, range))
        .filter((line, index, lines) => !isInterveningPageNumber(line, index, lines)));
    return pdfjsLib.normalizeUnicode(text || selection.toString()).replace(/[\0\u00ad]/g, "");
}
