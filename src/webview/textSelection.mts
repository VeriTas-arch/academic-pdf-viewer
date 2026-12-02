/// <reference path="./globals.d.ts" />

import { subscribe, vscodeApi } from "./extensionMessages.js";
import { getSelectedParagraphText } from "./paragraphCopy.mjs";

let copyMode = window.academicViewerConfiguration.copyMode ?? "paragraph";

// A link lives in a different DOM layer from its printed characters. Let a
// drag hit the underlying text in either direction, keeping a tap as a link.
let pointerId: number | undefined;
let linkStart: { x: number; y: number; caret: CaretPosition } | undefined;
let draggedLink = false;

function textCaret(x: number, y: number): CaretPosition | null {
    const caret = document.caretPositionFromPoint(x, y);
    return caret?.offsetNode.nodeType === Node.TEXT_NODE && caret.offsetNode.parentElement?.closest(".textLayer")
        ? caret : null;
}

function finishDrag(): void {
    document.body.classList.remove("academicTextDrag");
    linkStart = undefined;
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
    if (link) {
        const caret = textCaret(event.clientX, event.clientY);
        document.body.classList.remove("academicTextDrag");
        if (caret) {
            linkStart = { x: event.clientX, y: event.clientY, caret };
        }
    }
}, true);

window.addEventListener("dragstart", event => { if (linkStart) { event.preventDefault(); } }, true);
window.addEventListener("pointermove", event => {
    if (!linkStart || event.pointerId !== pointerId ||
        (!draggedLink && Math.hypot(event.clientX - linkStart.x, event.clientY - linkStart.y) < 3)) {
        return;
    }
    draggedLink = true;
    document.body.classList.add("academicTextDrag");
    const end = textCaret(event.clientX, event.clientY);
    if (end && linkStart.caret.offsetNode.isConnected) {
        document.getSelection()?.setBaseAndExtent(linkStart.caret.offsetNode, linkStart.caret.offset, end.offsetNode, end.offset);
    }
}, true);
for (const type of ["pointerup", "pointercancel"] as const) {
    window.addEventListener(type, event => { if (event.pointerId === pointerId) { finishDrag(); } }, true);
}
window.addEventListener("blur", finishDrag);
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
        const spans = layer.querySelectorAll<HTMLElement>('span[role="presentation"][dir]');
        const fonts = new Set(Array.from(document.fonts, face => face.family));
        const [left, , , top] = source.viewport.viewBox;
        const width = source.viewport.viewBox[2] - left;
        const height = top - source.viewport.viewBox[1];
        for (const [i, span] of spans.entries()) {
            const item = content.items[i];
            const font = item?.fontName && content.styles?.[item.fontName];
            const tx = item?.transform;
            if (!font || !tx || !item.width || item.str !== span.textContent || item.dir !== "ltr"
                || font.vertical || tx[0] <= 0 || tx[3] <= 0 || tx[1] || tx[2]) {
                continue;
            }
            const embedded = fonts.has(item.fontName!);
            const family = embedded ? `"${item.fontName}", ${span.style.fontFamily}` : span.style.fontFamily;
            context.font = `100px ${family}`;
            const metrics = context.measureText(item.str);
            const natural = metrics.width / 100;
            if (!natural) {
                continue;
            }
            const size = tx[3];
            const spaces = item.str.match(/ /g)?.length ?? 0;
            const spaceAdjustment = spaces ? (item.width / tx[0] - natural) / spaces : 0;
            // Justified text encodes the extra distance between words in the PDF.
            // Stretching every glyph to absorb it shifts carets within each word.
            const adjustSpaces = embedded && spaces && Math.abs(spaceAdjustment) < 0.5;
            const scaleX = adjustSpaces ? tx[0] / size : item.width / (natural * size);
            let scaleY = 1;
            const fontBox = (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent) / 100;
            if (font.ascent && typeof font.descent === "number" && font.descent <= 0 && fontBox > 0) {
                const pdfHeight = font.ascent - font.descent;
                if (pdfHeight >= 0.5 && pdfHeight <= 1.8) {
                    scaleY = pdfHeight / fontBox;
                    span.style.lineHeight = String(fontBox);
                    span.style.top = `${(top - tx[5] - font.ascent * size) * 100 / height}%`;
                }
            }
            span.style.left = `${(tx[4] - left) * 100 / width}%`;
            span.style.fontFamily = family;
            if (adjustSpaces) {
                span.style.wordSpacing = `${spaceAdjustment}em`;
            }
            span.style.transform = `scale(${scaleX}, ${scaleY}) scale(var(--min-font-size-inv))`;
        }
    });
}

const app = window.PDFViewerApplication;
void app.initializedPromise.then(() => installTextSelection(app.eventBus));
