export const MAX_PDF_BYTES = 512 * 1024 * 1024;
export const PDF_RANGE_CHUNK_BYTES = 64 * 1024;
export const PDF_RANGE_FRAME_BYTES = 512 * 1024;
export const PDF_RANGE_CONCURRENCY = 4;

type DiffScanStatus = {
    type: 'diff.scanStatus';
    sessionId: number;
    requestId: number;
    status: 'noPrevious' | 'noNext' | 'idle';
};

export interface DiffScanRequest {
    sessionId: number;
    requestId: number;
    direction: DiffNavigationDirection;
    startPage: number;
}

export interface DiffScrollAnchor {
    pageNumber: number;
    pageRatio: number;
    documentRatio: number;
}

interface DiffNavigationResult {
    sessionId: number;
    requestId: number;
    pageNumber: number;
    index: number;
    changes: PdfDiffChange[];
}

export type ReaderAction = 'goToPage' | 'goToSection' | 'findNext' | 'findPrevious' | 'zoomIn' | 'zoomOut';
export type ReaderZoom = number | 'auto' | 'page-width' | 'page-fit';

export type ExtensionToWebviewMessage =
    | { type: 'reader.action'; action: ReaderAction }
    | { type: 'reader.setZoom'; zoom: ReaderZoom }
    | { type: 'selection.copyParagraph'; requestId: number }
    | { type: 'selection.configure'; copyMode: CopyMode }
    | { type: 'navigation.back' }
    | { type: 'navigation.forward' }
    | ({ type: 'synctex.forward'; requestId: string; loadId: number } & SyncTexForwardLocation)
    | { type: 'synctex.forwardCancel'; requestId: string; loadId: number }
    | { type: 'synctex.configure'; mode: SyncTexMode }
    | { type: 'navigation.configure'; defaultAltShortcuts: boolean; mouseButtonsEnabled: boolean; mouseButtonMapping: MouseButtonMapping }
    | { type: 'sidebar.configure'; defaultSidebar: SidebarView }
    | { type: 'document.load'; loadId: number; data: ArrayBuffer; isMissingRevision: boolean; fingerprint: string; preserveView: boolean; filename: string }
    | { type: 'document.loadRange'; loadId: number; size: number; data: ArrayBuffer; fingerprint: string; preserveView: boolean; filename: string }
    | { type: 'document.rangeData'; loadId: number; requestId: number; data: ArrayBuffer }
    | { type: 'document.rangeError'; loadId: number }
    | { type: 'document.loadError'; loadId: number }
    | { type: 'diff.setEnabled'; enabled: false; sessionId: number }
    | { type: 'diff.setEnabled'; enabled: true; sessionId: number; role: 'original'; allPagesChanged: boolean }
    | { type: 'diff.setEnabled'; enabled: true; sessionId: number; role: 'modified'; modifiedIsMissingRevision: true }
    | {
        type: 'diff.setEnabled';
        enabled: true;
        sessionId: number;
        role: 'modified';
        originalData: ArrayBuffer;
        originalIsMissingRevision: boolean;
        modifiedIsMissingRevision: false;
    }
    | { type: 'diff.applyPage'; sessionId: number; pageNumber: number; changes: PdfDiffChange[] }
    | { type: 'diff.setRemovedPageRange'; sessionId: number; fromPage: number; toPage: number }
    | ({ type: 'diff.applyScroll'; loadId: number } & DiffScrollAnchor)
    | { type: 'diff.alignmentSource'; loadId: number; data: ArrayBuffer }
    | { type: 'diff.navigate'; sessionId: number; direction: DiffNavigationDirection }
    | DiffScanStatus
    | ({ type: 'diff.scanForChange' } & DiffScanRequest)
    | ({ type: 'diff.revealChange' } & DiffNavigationResult)
    | {
        type: 'linkPreview.configure';
        enabled: boolean;
        trigger?: LinkPreviewTrigger;
        resolutionScale: number;
    };

export interface PdfDiffRegion {
    left: number;
    top: number;
    width: number;
    height: number;
}

export type ExtensionMessage<T extends ExtensionToWebviewMessage['type']> = Extract<ExtensionToWebviewMessage, { type: T }>;

export interface PdfDiffChange {
    regions: PdfDiffRegion[];
}

export function sanitizePdfDiffChanges(changes: readonly PdfDiffChange[]): PdfDiffChange[] {
    return changes.map(change => ({
        regions: change.regions.map(region => ({
            left: region.left,
            top: region.top,
            width: region.width,
            height: region.height,
        })),
    }));
}

export type DiffNavigationDirection = 'next' | 'previous';
export type DiffRole = 'original' | 'modified';

export const linkPreviewModifiers = { ctrl: 'Control', hover: null, alt: 'Alt', shift: 'Shift', meta: 'Meta' } as const;
export type LinkPreviewTrigger = keyof typeof linkPreviewModifiers;

export function isLinkPreviewTrigger(value: unknown): value is LinkPreviewTrigger {
    return typeof value === 'string' && Object.hasOwn(linkPreviewModifiers, value);
}

export const DEFAULT_LINK_PREVIEW_RESOLUTION_SCALE = 0;
export const MIN_LINK_PREVIEW_RESOLUTION_SCALE = 1;
export const MAX_LINK_PREVIEW_RESOLUTION_SCALE = 4;

export function normalizeLinkPreviewResolutionScale(value: unknown): number {
    if (value === 0 || !isFiniteNumber(value)) {
        return DEFAULT_LINK_PREVIEW_RESOLUTION_SCALE;
    }
    return Math.min(
        Math.max(value, MIN_LINK_PREVIEW_RESOLUTION_SCALE),
        MAX_LINK_PREVIEW_RESOLUTION_SCALE,
    );
}

export type CopyMode = 'original' | 'paragraph';
export type NavigationDirection = 'back' | 'forward';
export type MouseButtonMapping = 'standard' | 'swapped';
export type SidebarView = 'pages' | 'outline' | 'attachments' | 'layers';
export type SyncTexMode = 'off' | 'doubleclick' | 'rightclick';
export type SyncTexTrigger = 'doubleClick' | 'rightClick';

export interface ReaderOptions {
    copyMode: CopyMode;
    diffRole?: DiffRole;
    diffLabel?: string;
    linkPreviewEnabled: boolean;
    linkPreviewTrigger: LinkPreviewTrigger;
    linkPreviewResolutionScale: number;
    defaultAltShortcuts: boolean;
    mouseNavigationEnabled: boolean;
    mouseButtonMapping: MouseButtonMapping;
    defaultSidebar: SidebarView;
    syncTexMode: SyncTexMode;
}

export interface SyncTexTargetBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface SyncTexPosition {
    pageNumber: number;
    x: number;
    y: number;
}

export interface SyncTexForwardLocation extends SyncTexPosition {
    targetBox?: SyncTexTargetBox;
}

export interface SyncTexForwardRequest extends SyncTexForwardLocation {
    type: 'synctex.forward';
    pdfUri: string;
}

export interface SyncTexTextHint {
    context: string;
    offset: number;
}

export interface SyncTexInverseEvent extends SyncTexPosition, Partial<SyncTexTextHint> {
    type: 'synctex.inverse';
    pdfUri: string;
    trigger: SyncTexTrigger;
}

export type WebviewToExtensionMessage =
    | { type: 'reader.scale'; loadId: number; scale: number }
    | { type: 'selection.paragraph'; requestId: number; text: string }
    | { type: 'navigation.keyUp'; direction: NavigationDirection }
    | Omit<SyncTexInverseEvent, 'pdfUri'>
    | { type: 'synctex.inverseClear' }
    | {
        type: 'synctex.forwardResult';
        requestId: string;
        loadId: number;
        status: 'applied' | 'rejected';
    }
    | { type: 'workbench.openFile' }
    | { type: 'workbench.quickOpen' }
    | { type: 'workbench.showCommands' }
    | { type: 'webview.ready' }
    | { type: 'webview.requestDocument' }
    | { type: 'document.rangeRequest'; loadId: number; requestId: number; begin: number; length: number }
    | { type: 'document.rangeClose'; loadId: number }
    | { type: 'diff.pageResult'; sessionId: number; pageNumber: number; originalChanges: PdfDiffChange[] }
    | { type: 'diff.failed'; sessionId: number }
    | DiffScanStatus
    | { type: 'diff.focus'; loadId: number }
    | { type: 'diff.requestAlignment'; loadId: number }
    | { type: 'diff.removedPageRange'; sessionId: number; fromPage: number; toPage: number }
    | ({ type: 'diff.navigationRequest' } & DiffScanRequest)
    | ({ type: 'diff.navigationResult' } & DiffNavigationResult)
    | ({ type: 'diff.scroll'; loadId: number } & DiffScrollAnchor);

export const maximumRegionsPerPage = 200;
const maximumMessageStringLength = 8 * 1024;

export function isExtensionToWebviewMessage(value: unknown): value is ExtensionToWebviewMessage {
    if (!isRecord(value) || typeof value.type !== 'string') {
        return false;
    }

    switch (value.type) {
        case 'selection.copyParagraph':
            return isPositiveInteger(value.requestId);
        case 'reader.action':
            return value.action === 'goToPage' || value.action === 'goToSection'
                || value.action === 'findNext' || value.action === 'findPrevious'
                || value.action === 'zoomIn' || value.action === 'zoomOut';
        case 'reader.setZoom':
            return value.zoom === 'auto' || value.zoom === 'page-fit' || value.zoom === 'page-width'
                || (typeof value.zoom === 'number' && value.zoom >= 0.1 && value.zoom <= 10);
        case 'selection.configure':
            return value.copyMode === 'original' || value.copyMode === 'paragraph';
        case 'navigation.back':
        case 'navigation.forward':
            return true;
        case 'navigation.configure':
            return typeof value.defaultAltShortcuts === 'boolean' && typeof value.mouseButtonsEnabled === 'boolean'
                && (value.mouseButtonMapping === 'standard' || value.mouseButtonMapping === 'swapped');
        case 'sidebar.configure':
            return isSidebarView(value.defaultSidebar);
        case 'synctex.configure':
            return value.mode === 'off' || value.mode === 'doubleclick' || value.mode === 'rightclick';
        case 'synctex.forward':
            return hasSyncTexRequestId(value)
                && isSyncTexPosition(value)
                && isSyncTexTargetBox(value.targetBox);
        case 'synctex.forwardCancel':
            return hasSyncTexRequestId(value);
        case 'document.load':
            return hasDocumentHeader(value)
                && typeof value.isMissingRevision === 'boolean'
                && isPdfData(value.data, value.isMissingRevision);
        case 'document.loadRange':
            return hasDocumentHeader(value)
                && isPositiveInteger(value.size) && value.size <= MAX_PDF_BYTES
                && value.data instanceof ArrayBuffer && value.data.byteLength > 0
                && value.data.byteLength === Math.min(value.size, PDF_RANGE_CHUNK_BYTES);
        case 'document.rangeData':
            return isPositiveInteger(value.loadId) && isPositiveInteger(value.requestId)
                && value.data instanceof ArrayBuffer && value.data.byteLength > 0
                && value.data.byteLength <= PDF_RANGE_FRAME_BYTES;
        case 'document.rangeError':
        case 'document.loadError':
            return isPositiveInteger(value.loadId);
        case 'diff.setEnabled':
            return isDiffSetEnabledMessage(value);
        case 'diff.applyPage':
            return isPositiveInteger(value.sessionId)
                && isPositiveInteger(value.pageNumber)
                && isPdfDiffChanges(value.changes);
        case 'diff.setRemovedPageRange':
            return isDiffPageRange(value);
        case 'diff.applyScroll':
            return isDiffScroll(value);
        case 'diff.alignmentSource':
            return isPositiveInteger(value.loadId) && value.data instanceof ArrayBuffer
                && value.data.byteLength <= MAX_PDF_BYTES;
        case 'diff.navigate':
            return isPositiveInteger(value.sessionId)
                && isDiffNavigationDirection(value.direction);
        case 'diff.scanStatus':
            return isDiffScanStatus(value);
        case 'diff.scanForChange':
            return isDiffScanRequest(value);
        case 'diff.revealChange':
            return isDiffNavigationResult(value);
        case 'linkPreview.configure':
            return typeof value.enabled === 'boolean'
                && (value.trigger === undefined || isLinkPreviewTrigger(value.trigger))
                && isFiniteNumber(value.resolutionScale);
        default:
            return false;
    }
}

function isDiffSetEnabledMessage(value: Record<string, unknown>): boolean {
    if (typeof value.enabled !== 'boolean' || !isPositiveInteger(value.sessionId)) {
        return false;
    }
    if (!value.enabled) {
        return true;
    }
    if (value.role === 'original') {
        return typeof value.allPagesChanged === 'boolean';
    }
    if (value.role !== 'modified' || typeof value.modifiedIsMissingRevision !== 'boolean') {
        return false;
    }
    return value.modifiedIsMissingRevision || (
        typeof value.originalIsMissingRevision === 'boolean'
        && isPdfData(value.originalData, value.originalIsMissingRevision)
    );
}

export function isWebviewToExtensionMessage(value: unknown): value is WebviewToExtensionMessage {
    if (!isRecord(value) || typeof value.type !== 'string') {
        return false;
    }

    switch (value.type) {
        case 'selection.paragraph':
            return isPositiveInteger(value.requestId) && typeof value.text === 'string';
        case 'reader.scale':
            return isPositiveInteger(value.loadId) && typeof value.scale === 'number'
                && Number.isFinite(value.scale) && value.scale > 0;
        case 'navigation.keyUp':
            return value.direction === 'back' || value.direction === 'forward';
        case 'synctex.inverse':
            return isSyncTexPosition(value)
                && (value.trigger === 'doubleClick' || value.trigger === 'rightClick')
                && isSyncTexTextHint(value);
        case 'synctex.inverseClear':
            return true;
        case 'synctex.forwardResult':
            return hasSyncTexRequestId(value)
                && (value.status === 'applied' || value.status === 'rejected');
        case 'workbench.openFile':
        case 'workbench.quickOpen':
        case 'workbench.showCommands':
        case 'webview.ready':
        case 'webview.requestDocument':
            return true;
        case 'diff.focus':
        case 'diff.requestAlignment':
        case 'document.rangeClose':
            return isPositiveInteger(value.loadId);
        case 'document.rangeRequest':
            return isPositiveInteger(value.loadId) && isPositiveInteger(value.requestId)
                && isNonNegativeInteger(value.begin)
                && isPositiveInteger(value.length) && value.length <= PDF_RANGE_FRAME_BYTES;
        case 'diff.pageResult':
            return isPositiveInteger(value.sessionId)
                && isPositiveInteger(value.pageNumber)
                && isPdfDiffChanges(value.originalChanges);
        case 'diff.failed':
            return isPositiveInteger(value.sessionId);
        case 'diff.scanStatus':
            return isDiffScanStatus(value);
        case 'diff.removedPageRange':
            return isDiffPageRange(value);
        case 'diff.navigationRequest':
            return isDiffScanRequest(value);
        case 'diff.navigationResult':
            return isDiffNavigationResult(value);
        case 'diff.scroll':
            return isDiffScroll(value);
        default:
            return false;
    }
}

export function isSyncTexForwardRequest(value: unknown): value is SyncTexForwardRequest {
    if (!isRecord(value)) {
        return false;
    }
    return value.type === 'synctex.forward'
        && typeof value.pdfUri === 'string'
        && value.pdfUri.length > 0
        && isSyncTexPosition(value)
        && isSyncTexTargetBox(value.targetBox);
}

function isSyncTexPosition(value: Record<string, unknown>): boolean {
    return isPositiveInteger(value.pageNumber) && isFiniteNumber(value.x) && isFiniteNumber(value.y);
}

function isSyncTexTargetBox(value: unknown): value is SyncTexTargetBox | undefined {
    if (value === undefined) {
        return true;
    }
    return isRecord(value)
        && isFiniteNumber(value.x)
        && isFiniteNumber(value.y)
        && isFiniteNumber(value.width)
        && value.width > 0
        && isFiniteNumber(value.height)
        && value.height > 0;
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number'
        && Number.isSafeInteger(value)
        && value >= 1;
}

function isNonNegativeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasSyncTexRequestId({ requestId, loadId }: Record<string, unknown>): boolean {
    return typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 64 && isPositiveInteger(loadId);
}

function isSyncTexTextHint(value: Record<string, unknown>): boolean {
    if (value.context === undefined && value.offset === undefined) {
        return true;
    }
    return typeof value.context === 'string'
        && value.context.length > 0
        && value.context.length <= 256
        && !/[\0\r\n]/.test(value.context)
        && isNonNegativeInteger(value.offset)
        && value.offset <= value.context.length;
}

function isDiffNavigationDirection(value: unknown): value is DiffNavigationDirection {
    return value === 'next' || value === 'previous';
}

function isDiffScanStatus(value: Record<string, unknown>): boolean {
    return isPositiveInteger(value.sessionId) && isPositiveInteger(value.requestId)
        && (value.status === 'noPrevious' || value.status === 'noNext' || value.status === 'idle');
}

function isDiffPageRange(value: Record<string, unknown>): boolean {
    return isPositiveInteger(value.sessionId)
        && isPositiveInteger(value.fromPage)
        && isPositiveInteger(value.toPage)
        && value.fromPage <= value.toPage;
}

function isDiffScanRequest(value: Record<string, unknown>): boolean {
    return isPositiveInteger(value.sessionId)
        && isPositiveInteger(value.requestId)
        && isDiffNavigationDirection(value.direction)
        && isPositiveInteger(value.startPage);
}

function isDiffNavigationResult(value: Record<string, unknown>): boolean {
    return isPositiveInteger(value.sessionId)
        && isPositiveInteger(value.requestId)
        && isPositiveInteger(value.pageNumber)
        && isNonNegativeInteger(value.index)
        && isPdfDiffChanges(value.changes)
        && value.changes.length > value.index;
}

function isDiffScroll(value: Record<string, unknown>): boolean {
    return isPositiveInteger(value.loadId)
        && isPositiveInteger(value.pageNumber)
        && isNormalizedNumber(value.pageRatio)
        && isNormalizedNumber(value.documentRatio);
}

function hasDocumentHeader(value: Record<string, unknown>): boolean {
    return isPositiveInteger(value.loadId)
        && isBoundedNonEmptyString(value.fingerprint)
        && isBoundedNonEmptyString(value.filename)
        && typeof value.preserveView === 'boolean';
}

function isPdfData(value: unknown, isMissingRevision: boolean): value is ArrayBuffer {
    return value instanceof ArrayBuffer
        && value.byteLength <= MAX_PDF_BYTES
        && (!isMissingRevision || value.byteLength === 0);
}

function isBoundedNonEmptyString(value: unknown): value is string {
    return typeof value === 'string'
        && value.length > 0
        && value.length <= maximumMessageStringLength;
}

export function isSidebarView(value: unknown): value is SidebarView {
    return value === 'pages' || value === 'outline' || value === 'attachments' || value === 'layers';
}

function isPdfDiffRegion(value: unknown): value is PdfDiffRegion {
    if (!isRecord(value)) {
        return false;
    }
    return isNormalizedNumber(value.left)
        && isNormalizedNumber(value.top)
        && isNormalizedNumber(value.width)
        && isNormalizedNumber(value.height)
        && value.left + value.width <= 1.000001
        && value.top + value.height <= 1.000001;
}

function isPdfDiffChanges(value: unknown): value is PdfDiffChange[] {
    if (!Array.isArray(value) || value.length > maximumRegionsPerPage) {
        return false;
    }

    let regionCount = 0;
    for (const change of value) {
        if (!isRecord(change) || !Array.isArray(change.regions) || change.regions.length === 0) {
            return false;
        }
        regionCount += change.regions.length;
        if (regionCount > maximumRegionsPerPage) {
            return false;
        }
        for (const region of change.regions) {
            if (!isPdfDiffRegion(region)) {
                return false;
            }
        }
    }
    return true;
}

function isNormalizedNumber(value: unknown): value is number {
    return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}
