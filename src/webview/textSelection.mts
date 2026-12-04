/// <reference path="./globals.d.ts" />

import { subscribe, vscodeApi } from "./extensionMessages.js";
import { getSelectedParagraphText } from "./paragraphCopy.mjs";

let copyMode = window.academicViewerConfiguration.copyMode ?? "paragraph";

// A link lives in a different DOM layer from its printed characters. Let a
// drag hit the underlying text in either direction, keeping a tap as a link.
let pointerId: number | undefined;
type TextPoint = Pick<CaretPosition, "offsetNode" | "offset">;
let dragStart: { x: number; y: number; caret: TextPoint; link: boolean } | undefined;
let draggedLink = false;

function textCaret(x: number, y: number, requireGlyphs = false): TextPoint | null {
    const caret = document.caretPositionFromPoint(x, y);
    const span = caret?.offsetNode.nodeType === Node.TEXT_NODE
        && caret.offsetNode.parentElement?.closest<HTMLElement & { pdfGlyphEdges?: Float32Array }>(".textLayer span[dir]");
    if (!span) {
        return null;
    }
    const edges = span.pdfGlyphEdges;
    // A rotated page has a different screen axis. Keep its native caret.
    if (!edges || Number(span.closest(".textLayer")?.getAttribute("data-main-rotation"))) {
        return requireGlyphs ? null : caret;
    }
    const rect = span.getBoundingClientRect();
    const position = (x - rect.left) / rect.width;
    let lo = 0, hi = edges.length / 2;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (position > (edges[2 * mid] + edges[2 * mid + 1]) / 2) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    // Find highlights split a run into several text nodes.
    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        if (lo <= node.length) {
            return { offsetNode: node, offset: lo };
        }
        lo -= node.length;
    }
    return caret;
}

function finishDrag(): void {
    document.body.classList.remove("academicTextDrag");
    dragStart = undefined;
    pointerId = undefined;
}

window.addEventListener("pointerdown", event => {
    if (!event.isPrimary) {
        return;
    }
    draggedLink = false;
    if (pointerId !== undefined) {
        finishDrag();
    }
    if (event.button !== 0 || event.pointerType === "touch" || !(event.target instanceof Element)) {
        return;
    }
    const link = event.target.closest(".academic-citation-link, .linkAnnotation[data-internal-link]");
    if (!link && !event.target.closest("#viewer .textLayer")) {
        return;
    }
    document.body.classList.add("academicTextDrag");
    pointerId = event.pointerId;
    const caret = !event.shiftKey && textCaret(event.clientX, event.clientY, !link);
    if (link) {
        document.body.classList.remove("academicTextDrag");
    }
    if (caret) {
        dragStart = { x: event.clientX, y: event.clientY, caret, link: !!link };
    }
}, true);

window.addEventListener("mousedown", event => { if (event.detail > 1) { dragStart = undefined; } }, true);
window.addEventListener("dragstart", event => {
    if (dragStart?.link) {
        event.preventDefault();
    } else {
        finishDrag();
    }
}, true);
function updateDrag(event: PointerEvent): void {
    if (!dragStart || !dragStart.caret.offsetNode.isConnected
        || Math.hypot(event.clientX - dragStart.x, event.clientY - dragStart.y) < 3) {
        return;
    }
    const end = textCaret(event.clientX, event.clientY);
    if (end) {
        document.getSelection()?.setBaseAndExtent(dragStart.caret.offsetNode, dragStart.caret.offset, end.offsetNode, end.offset);
    }
}
window.addEventListener("pointermove", event => {
    if (event.pointerId !== pointerId) {
        return;
    }
    if (!(event.buttons & 1)) {
        finishDrag();
        return;
    }
    if (!dragStart?.link || (!draggedLink && Math.hypot(event.clientX - dragStart.x, event.clientY - dragStart.y) < 3)) {
        return;
    }
    draggedLink = true;
    document.body.classList.add("academicTextDrag");
    updateDrag(event);
}, true);
window.addEventListener("pointerup", event => {
    if (event.pointerId === pointerId) {
        // Keep native dragging and edge auto-scroll, then settle both endpoints.
        updateDrag(event);
        finishDrag();
    }
}, true);
window.addEventListener("pointercancel", event => { if (event.pointerId === pointerId) { finishDrag(); } }, true);
window.addEventListener("blur", finishDrag);
document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
        finishDrag();
    }
});
window.addEventListener("click", event => {
    if (draggedLink && event.detail > 0) {
        draggedLink = false;
        event.preventDefault();
        event.stopPropagation();
    }
}, true);

function pdfSelection(): Selection | null {
    const selection = document.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) {
        return null;
    }
    const range = selection.getRangeAt(0);
    for (const node of [range.startContainer, range.endContainer]) {
        const element = node instanceof Element ? node : node.parentElement;
        if (!element?.closest("#viewer .textLayer")) {
            return null;
        }
    }
    return selection;
}

function handleTextCopy(event: ClipboardEvent): void {
    // PDF.js writes permitted selections to this event before our text-layer listener.
    if (copyMode !== "paragraph" || !event.clipboardData?.types.includes("text/plain")) {
        return;
    }
    const selection = pdfSelection();
    if (selection) {
        event.clipboardData.setData("text/plain", getSelectedParagraphText(selection));
    }
}

window.addEventListener("keydown", event => {
    if (event.key.toLowerCase() !== "f" || event.ctrlKey === event.metaKey || event.shiftKey || event.altKey
        || event.isComposing || (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable=true],dialog"))) {
        return;
    }
    const query = pdfSelection()?.toString().trim();
    const field = document.querySelector<HTMLInputElement>("#findInput");
    if (field && query && query.length <= 256 && !/[\r\n]/.test(query) && field.value !== query) {
        field.value = query;
        field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: query }));
    }
}, true);

window.addEventListener("contextmenu", event => {
    const viewer = document.getElementById("viewer");
    if (viewer) {
        if (event.target instanceof Element && event.target.closest(".page")
            && !event.target.closest("input,textarea,select,[contenteditable=true]") && pdfSelection()) {
            viewer.dataset.vscodeContext = JSON.stringify({ academicPdfTextSelected: true });
        } else {
            delete viewer.dataset.vscodeContext;
        }
    }
}, true);

subscribe(message => {
    if (message.type === "selection.configure") {
        copyMode = message.copyMode;
    } else if (message.type === "selection.copyParagraph") {
        const selection = pdfSelection();
        vscodeApi.postMessage({
            type: "selection.paragraph",
            requestId: message.requestId,
            text: selection ? getSelectedParagraphText(selection) : ""
        });
    }
});

function installTextSelection(bus: PdfJsEventBus): void {
    const watched = new WeakSet<PdfJsPage>();
    const geometry = new WeakMap<HTMLElement, PdfJsTextContent>();
    const context = document.createElement("canvas").getContext("2d");
    if (!context) {
        return;
    }
    bus.on("pagerender", ({ source }: { source: PdfJsPageView }) => {
        const page = source.pdfPage;
        if (!page || watched.has(page)) {
            return;
        }
        watched.add(page);
        // Observe the stream the native text layer already needs. Keep geometry
        // with that layer so evicting a page also releases the text runs.
        const streamText = page.streamTextContent.bind(page);
        page.streamTextContent = options => {
            const stream = streamText(options);
            const layer = source.textLayer?.div;
            if (!layer || !options?.includeMarkedContent || !options.disableNormalization) {
                return stream;
            }
            const content: PdfJsTextContent = { items: [], styles: {} };
            geometry.set(layer, content);
            return stream.pipeThrough(new TransformStream({
                transform(chunk, controller) {
                    Object.assign(content.styles!, chunk.styles);
                    for (const item of chunk.items) {
                        if (item.str) {
                            content.items.push(item);
                        }
                    }
                    controller.enqueue(chunk);
                }
            }));
        };
    });
    bus.on("textlayerrendered", ({ source }: { source: PdfJsPageView }) => {
        const layer = source.textLayer?.div;
        layer?.addEventListener("copy", handleTextCopy);
        const content = layer && geometry.get(layer);
        if (!layer || !content) {
            return;
        }
        geometry.delete(layer);
        // PDF.js removes role="presentation" when a text run owns a link.
        // Those runs still occupy their original slot in the text stream.
        const spans = layer.querySelectorAll<HTMLElement>("span[dir]");
        const fonts = new Set(Array.from(document.fonts, face => face.family));
        const selectionFonts = new Set<string>();
        const [left, , , top] = source.viewport.viewBox;
        const width = source.viewport.viewBox[2] - left;
        const height = top - source.viewport.viewBox[1];
        const runs = [];
        for (const [i, span] of spans.entries()) {
            const item = content.items[i];
            const font = item?.fontName && content.styles?.[item.fontName];
            const tx = item?.transform;
            if (!font || !tx || !item.width || item.str !== span.textContent || item.dir !== "ltr"
                || font.vertical || tx[0] * tx[3] - tx[1] * tx[2] <= 0) {
                continue;
            }
            const advance = Math.hypot(tx[0], tx[1]);
            const size = Math.hypot(tx[2], tx[3]);
            if (Math.abs(tx[0] * tx[2] + tx[1] * tx[3]) > 0.0001 * advance * size) {
                continue; // Keep the native layout for skewed text.
            }
            const name = item.fontName!;
            const embedded = fonts.has(name);
            const objects = source.pdfPage?.commonObjs;
            const substitute = !embedded && objects?.has(name) ? objects.get(name)?.systemFontInfo : undefined;
            if (substitute) {
                selectionFonts.add(substitute.loadedName);
                span.style.fontFamily = substitute.css;
                span.style.fontStyle = substitute.style.style;
                span.style.fontWeight = substitute.style.weight;
            } else if (embedded) {
                selectionFonts.add(name);
                span.style.fontFamily = `"${name}", ${span.style.fontFamily}`;
            }
            // Shape at a stable size. Zooming then scales the same glyph advances.
            span.style.fontSize = "100px";
            runs.push({ span, font, tx, advance, size, matchedFont: embedded || !!substitute, text: item.str, width: item.width });
        }
        // Idle cleanup may release every other font. Detached layers no longer pin any faces.
        layer.dataset.pdfSelectionFonts = [...selectionFonts].join(" ");
        // The DOM and canvas can resolve spaces to different fallback glyphs.
        // Read the untransformed widths together after assigning all fonts.
        const emWidths = runs.map(({ span }) => parseFloat(getComputedStyle(span).width) / 100);
        const fontBoxes = new Map<string, number>();
        for (const [i, { span, font, tx, advance, size, matchedFont, text, width: runWidth }] of runs.entries()) {
            const natural = emWidths[i];
            if (!(natural > 0)) {
                span.style.removeProperty("font-size");
                continue;
            }
            const spaces = text.match(/ /g)?.length ?? 0;
            const spaceAdjustment = spaces ? (runWidth / advance - natural) / spaces : 0;
            // Justified text encodes the extra distance between words in the PDF.
            // Stretching every glyph to absorb it shifts carets within each word.
            const adjustSpaces = matchedFont && spaces && Math.abs(spaceAdjustment) < 0.5;
            const scaleX = adjustSpaces ? advance / size : runWidth / (natural * size);
            // Glyph positions are fractions of the PDF run's advance, including kerning.
            if ("pdfGlyphEdges" in span) {
                span.style.width = `${100 * runWidth / (size * scaleX)}px`;
            }
            let scaleY = 1;
            const canvasFont = `${span.style.fontStyle || "normal"} ${span.style.fontWeight || "normal"} 100px ${span.style.fontFamily}`;
            let fontBox = fontBoxes.get(canvasFont);
            if (fontBox === undefined) {
                context.font = canvasFont;
                const metrics = context.measureText("Mg");
                fontBox = (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent) / 100;
                fontBoxes.set(canvasFont, fontBox);
            }
            if (font.ascent && typeof font.descent === "number" && font.descent <= 0 && fontBox > 0) {
                const pdfHeight = font.ascent - font.descent;
                if (pdfHeight >= 0.5 && pdfHeight <= 1.8) {
                    scaleY = pdfHeight / fontBox;
                    span.style.lineHeight = String(fontBox);
                    span.style.left = `${(tx[4] - left - font.ascent * tx[1] * size / advance) * 100 / width}%`;
                    span.style.top = `${(top - tx[5] - font.ascent * tx[0] * size / advance) * 100 / height}%`;
                }
            }
            if (adjustSpaces) {
                span.style.wordSpacing = `${spaceAdjustment}em`;
            }
            const angle = span.style.getPropertyValue("--rotate");
            const rotation = angle ? `rotate(${angle}) ` : "";
            span.style.transform = `${rotation}scale(${scaleX}, ${scaleY}) scale(calc(var(--total-scale-factor) * ${size / 100}))`;
        }
    });
}

const app = window.PDFViewerApplication;
void app.initializedPromise.then(() => installTextSelection(app.eventBus));
