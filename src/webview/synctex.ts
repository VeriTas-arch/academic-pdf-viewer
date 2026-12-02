import type { ExtensionMessage, SyncTexForwardLocation, SyncTexMode, SyncTexPosition, SyncTexTargetBox, SyncTexTextHint } from "../shared/protocol.js";
import { subscribe, vscodeApi } from "./extensionMessages.js";

type SyncTexPointer = SyncTexPosition & Partial<SyncTexTextHint>;

export function installInverseSyncTex(initialMode: SyncTexMode = "doubleclick"): void {
    let mode: SyncTexMode = initialMode === "off" || initialMode === "rightclick" ? initialMode : "doubleclick";
    vscodeApi.postMessage({ type: "synctex.inverseClear" });
    subscribe(message => {
        if (message.type === "synctex.configure") {
            mode = message.mode;
            vscodeApi.postMessage({ type: "synctex.inverseClear" });
        }
    });
    window.addEventListener("dblclick", event => {
        if (mode === "doubleclick" && event.button === 0) {
            sendInverseSyncTex(event, "doubleClick");
        }
    }, true);
    window.addEventListener("contextmenu", event => {
        vscodeApi.postMessage({ type: "synctex.inverseClear" });
        if (mode === "rightclick" && event.button === 2) {
            sendInverseSyncTex(event, "rightClick");
        }
    }, true);
}

function sendInverseSyncTex(event: MouseEvent, trigger: "doubleClick" | "rightClick"): void {
    const point = getSyncTexPointer(event);
    if (point) {
        vscodeApi.postMessage({ type: "synctex.inverse", ...point, trigger });
    }
}

const syncTexPageContext = JSON.stringify({ webviewSection: "pdfPage" });

export function setSyncTexPageContexts(viewer: PdfJsViewer | undefined): void {
    if (!viewer) {
        return;
    }
    for (let index = 0; index < viewer.pagesCount; index++) {
        viewer.getPageView(index)?.div.setAttribute("data-vscode-context", syncTexPageContext);
    }
}

function isInteractivePointerTarget(target: EventTarget | null): boolean {
    return target instanceof Element
        && target.closest(
            "a, button, .academic-citation-link, input, textarea, select, option, [contenteditable]:not([contenteditable='false'])",
        ) !== null;
}

function getSyncTexTextHint(
    event: MouseEvent,
    pageView: PdfJsPageView,
): SyncTexTextHint | undefined {
    const textElement = document.elementsFromPoint(event.clientX, event.clientY)
        .map(element => element.closest(".textLayer span"))
        .find((element): element is HTMLElement => (
            element instanceof HTMLElement && pageView.div.contains(element)
        ));
    if (!textElement) {
        return undefined;
    }

    const caretPosition = document.caretPositionFromPoint?.(event.clientX, event.clientY);
    const caretRange = caretPosition
        ? undefined
        : document.caretRangeFromPoint?.(event.clientX, event.clientY);
    const offsetNode = caretPosition?.offsetNode ?? caretRange?.startContainer;
    const offset = caretPosition?.offset ?? caretRange?.startOffset;
    if (!offsetNode || offset === undefined || !textElement.contains(offsetNode)) {
        return undefined;
    }

    const context = textElement.textContent ?? "";
    if (!context.trim() || /[\0\r\n]/.test(context)) {
        return undefined;
    }
    const range = document.createRange();
    range.selectNodeContents(textElement);
    try {
        range.setEnd(offsetNode, offset);
    } catch {
        return undefined;
    }
    const fullOffset = range.toString().length;
    if (fullOffset > context.length) {
        return undefined;
    }

    const maximumContextLength = 256;
    const initialStart = Math.max(0, fullOffset - Math.floor(maximumContextLength / 2));
    const start = Math.min(initialStart, Math.max(0, context.length - maximumContextLength));
    return {
        context: context.slice(start, start + maximumContextLength),
        offset: fullOffset - start,
    };
}

/** Resolves the PDF position under a pointer event. */
function getSyncTexPointer(event: MouseEvent): SyncTexPointer | undefined {
    const viewer = window.academicPdfJsAdapter.getViewer();
    if (!viewer || isInteractivePointerTarget(event.target)) {
        return undefined;
    }

    for (const element of event.composedPath()) {
        if (!(element instanceof HTMLElement)) {
            continue;
        }
        const pageNumber = Number(element.dataset.pageNumber);
        if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > viewer.pagesCount) {
            continue;
        }
        const pageView = viewer.getPageView(pageNumber - 1);
        if (!pageView || pageView.div !== element) {
            continue;
        }
        pageView.div.setAttribute("data-vscode-context", syncTexPageContext);
        const bounds = pageView.div.getBoundingClientRect();
        const viewportX = event.clientX - bounds.left - pageView.div.clientLeft;
        const viewportY = event.clientY - bounds.top - pageView.div.clientTop;
        if (viewportX < 0
            || viewportX > pageView.div.clientWidth
            || viewportY < 0
            || viewportY > pageView.div.clientHeight) {
            continue;
        }

        const [x, pdfY] = pageView.viewport.convertToPdfPoint(
            viewportX,
            viewportY,
        );
        const coordinates = syncTexPageCoordinates(pageView.viewport);
        if (!coordinates) {
            continue;
        }
        const syncTexX = (x - coordinates.left) * coordinates.unit;
        const syncTexY = (coordinates.top - pdfY) * coordinates.unit;
        if (!Number.isFinite(syncTexX) || !Number.isFinite(syncTexY)) {
            continue;
        }

        return { pageNumber: pageView.id, x: syncTexX, y: syncTexY, ...getSyncTexTextHint(event, pageView) };
    }
    return undefined;
}

let syncTexTargetMarker: HTMLElement | null = null;
let syncTexTargetTimer: number | null = null;

export function clearSyncTexTarget(): void {
    syncTexTargetMarker?.remove();
    syncTexTargetMarker = null;
    if (syncTexTargetTimer !== null) {
        window.clearTimeout(syncTexTargetTimer);
        syncTexTargetTimer = null;
    }
}

interface PageCoordinates {
    left: number;
    top: number;
    unit: number;
}

function syncTexPageCoordinates({ viewBox, userUnit }: PdfJsViewport): PageCoordinates | undefined {
    if (!viewBox || viewBox.length < 4 || !viewBox.slice(0, 4).every(Number.isFinite)) {
        return undefined;
    }
    return { left: viewBox[0], top: viewBox[3], unit: Number.isFinite(userUnit) && userUnit > 0 ? userUnit : 1 };
}

function toSyncTexViewportBox(
    pageView: PdfJsPageView,
    coordinates: PageCoordinates,
    targetBox: SyncTexTargetBox,
): ViewportRect | undefined {
    const right = targetBox.x + targetBox.width;
    const bottom = targetBox.y + targetBox.height;
    if (!Number.isFinite(right) || !Number.isFinite(bottom)) {
        return undefined;
    }
    const viewportPoints = [
        [targetBox.x, targetBox.y],
        [right, targetBox.y],
        [targetBox.x, bottom],
        [right, bottom],
    ].map(([x, y]) => pageView.viewport.convertToViewportPoint(
        coordinates.left + x / coordinates.unit,
        coordinates.top - y / coordinates.unit,
    ));
    if (!viewportPoints.every(point => point.length >= 2 && point.slice(0, 2).every(Number.isFinite))) {
        return undefined;
    }
    const xCoordinates = viewportPoints.map(point => point[0]);
    const yCoordinates = viewportPoints.map(point => point[1]);
    const left = Math.min(...xCoordinates);
    const top = Math.min(...yCoordinates);
    const width = Math.max(...xCoordinates) - left;
    const height = Math.max(...yCoordinates) - top;
    return width > 0 && height > 0 ? { left, top, width, height } : undefined;
}

function showSyncTexTarget(
    pageView: PdfJsPageView,
    viewportX: number,
    viewportY: number,
    targetBox?: ViewportRect,
): void {
    clearSyncTexTarget();
    const marker = document.createElement("div");
    marker.className = "academicPdfSyncTexTarget";
    marker.setAttribute("aria-hidden", "true");
    marker.dataset.synctexTarget = targetBox ? "box" : "point";
    if (targetBox) {
        const verticalMargin = 3;
        const top = Math.max(0, targetBox.top - verticalMargin);
        const bottom = Math.min(
            pageView.viewport.height,
            targetBox.top + targetBox.height + verticalMargin,
        );
        marker.style.left = `${targetBox.left / pageView.viewport.width * 100}%`;
        marker.style.top = `${top / pageView.viewport.height * 100}%`;
        marker.style.width = `${targetBox.width / pageView.viewport.width * 100}%`;
        marker.style.height = `${(bottom - top) / pageView.viewport.height * 100}%`;
    } else {
        marker.style.left = `${viewportX / pageView.viewport.width * 100}%`;
        marker.style.top = `${viewportY / pageView.viewport.height * 100}%`;
    }
    pageView.div.appendChild(marker);
    marker.animate([
        { opacity: 0.3 },
        { opacity: 0.75 },
        { opacity: 0.65 },
    ], {
        duration: 700,
        easing: "ease-out",
        iterations: 2,
    });
    syncTexTargetMarker = marker;
    syncTexTargetTimer = window.setTimeout(() => {
        if (syncTexTargetMarker === marker) {
            marker.remove();
            syncTexTargetMarker = null;
        }
        syncTexTargetTimer = null;
    }, 4000);
}

type ForwardRequest = ExtensionMessage<"synctex.forward">;

export class SyncTexForwardController {
    private pending?: { message: ForwardRequest; started: boolean };

    constructor(
        private readonly application: PdfJsApplication,
        private readonly loadAvailable: (loadId: number) => boolean | undefined,
    ) {}

    receive(message: ForwardRequest | ExtensionMessage<"synctex.forwardCancel">): void {
        const current = this.pending;
        const sameRequest = current?.message.requestId === message.requestId && current.message.loadId === message.loadId;
        if (message.type === "synctex.forwardCancel") {
            if (sameRequest) {
                this.finish(current.message, false);
            }
            return;
        }
        if (this.loadAvailable(message.loadId) === false) {
            this.finish(message, false);
            return;
        }
        if (sameRequest) {
            current.message = message;
        } else {
            if (current) {
                this.finish(current.message, false);
            }
            this.pending = { message, started: false };
        }
        this.update();
    }

    update(): void {
        const request = this.pending;
        if (!request) {
            return;
        }
        const available = this.loadAvailable(request.message.loadId);
        if (available === false) {
            this.finish(request.message, false);
        } else if (available && !request.started) {
            request.started = true;
            const isCurrent = () => this.pending === request && this.loadAvailable(request.message.loadId) === true;
            void jumpToSyncTexLocation(request.message, this.application, isCurrent).catch(error => {
                console.error("Failed to apply SyncTeX location.", error);
                return false;
            }).then(applied => {
                if (this.pending === request) {
                    this.finish(request.message, applied);
                }
            });
        }
    }

    private finish(message: ForwardRequest, applied: boolean): void {
        if (this.pending?.message === message) {
            this.pending = undefined;
        }
        vscodeApi.postMessage({ type: "synctex.forwardResult", requestId: message.requestId,
            loadId: message.loadId, status: applied ? "applied" : "rejected" });
    }
}

/** Navigates to a SyncTeX location without changing the current zoom. */
async function jumpToSyncTexLocation(
    message: SyncTexForwardLocation,
    application: PdfJsApplication,
    isCurrentLoad: () => boolean,
): Promise<boolean> {
    await application.initializedPromise;
    const viewer = application.pdfViewer;
    if (!viewer || !application.pdfDocument || !isCurrentLoad()) {
        return false;
    }
    const pdfDocument = application.pdfDocument;

    await viewer.pagesPromise;
    if (!isCurrentLoad()
        || application.pdfDocument !== pdfDocument
        || message.pageNumber > pdfDocument.numPages
        || message.pageNumber > viewer.pagesCount) {
        return false;
    }

    const pageView = viewer.getPageView(message.pageNumber - 1);
    if (!pageView) {
        return false;
    }
    if (!pageView.pdfPage) {
        const pdfPage = await pdfDocument.getPage(message.pageNumber);
        if (!isCurrentLoad() || application.pdfDocument !== pdfDocument) {
            return false;
        }
        if (!pageView.pdfPage) {
            pageView.setPdfPage(pdfPage);
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        }
    }
    const coordinates = syncTexPageCoordinates(pageView.viewport);
    if (!coordinates) {
        return false;
    }
    const pdfX = coordinates.left + message.x / coordinates.unit;
    const pdfY = coordinates.top - message.y / coordinates.unit;
    const [viewportX, viewportY] = pageView.viewport.convertToViewportPoint(pdfX, pdfY);
    const viewportTargetBox = message.targetBox
        ? toSyncTexViewportBox(pageView, coordinates, message.targetBox)
        : undefined;
    if (!Number.isFinite(pdfX)
        || !Number.isFinite(pdfY)
        || !Number.isFinite(viewportX)
        || !Number.isFinite(viewportY)
        || !Number.isFinite(pageView.viewport.width)
        || pageView.viewport.width <= 0
        || !Number.isFinite(pageView.viewport.height)
        || pageView.viewport.height <= 0
        || !isCurrentLoad()
        || application.pdfDocument !== pdfDocument) {
        return false;
    }
    viewer.scrollPageIntoView({
        pageNumber: message.pageNumber,
        destArray: [
            null,
            { name: "XYZ" },
            pdfX,
            pdfY,
            null,
        ],
        allowNegativeOffset: true,
        ignoreDestinationZoom: true,
        center: "both",
    });
    // Prevent a following auto-zoom resize from restoring PDF.js's stale location.
    viewer.update();
    showSyncTexTarget(pageView, viewportX, viewportY, viewportTargetBox);
    return true;
}
