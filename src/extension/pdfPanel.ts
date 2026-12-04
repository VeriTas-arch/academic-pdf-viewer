import type * as vscode from 'vscode';

import {
    PDF_RANGE_CHUNK_BYTES, PDF_RANGE_CONCURRENCY, type ExtensionMessage, type ExtensionToWebviewMessage,
    type SyncTexForwardLocation, type SyncTexInverseEvent, type WebviewToExtensionMessage,
} from '../shared/protocol';
import { openPdfRangeFile, type PdfRangeFile } from './pdfDataSource';
import { toArrayBuffer, type PdfDocument } from './pdfDocument';

const minimumRemoteRangeSize = 1024 * 1024;

export interface DiffPairSession {
    readonly original: PdfPanel;
    readonly modified: PdfPanel;
    highlightsEnabled: boolean;
    navigationPanel?: PdfPanel;
    sessionId?: number;
    alignmentLoadId?: number;
    restoredLoadIds?: readonly [number, number];
}

interface PendingSyncTexForward extends SyncTexForwardLocation {
    requestId: string;
    postedLoadId?: number;
}

export class PdfPanel {
    readonly subscriptions: vscode.Disposable[] = [];
    diff?: DiffPairSession;
    diffData?: Uint8Array;
    ready = false;
    scale?: number;
    startingDocument = false;
    private readonly ranges = new Map<number, { file: PdfRangeFile; lastRequestId: number; inFlight: number }>();
    latestDocumentLoadId?: number;
    postedDocumentLoadId?: number;
    paragraphCopyRequest?: number;
    pendingSyncTexForward?: PendingSyncTexForward;
    pendingSyncTexContextMenu?: SyncTexInverseEvent;
    reloadCancellation?: vscode.CancellationTokenSource;

    constructor(readonly view: vscode.WebviewPanel, readonly document: PdfDocument) {}

    get readyLoadId(): number | undefined {
        return this.ready && this.postedDocumentLoadId === this.latestDocumentLoadId ? this.postedDocumentLoadId : undefined;
    }

    notify(message: ExtensionToWebviewMessage): void {
        void this.view.webview.postMessage(message).then(undefined, error => {
            console.error(`Could not send ${message.type} to the PDF viewer.`, error);
        });
    }

    beginLoad(loadId: number): void {
        this.scale = undefined;
        this.cancelReload();
        this.latestDocumentLoadId = loadId;
        this.postedDocumentLoadId = undefined;
        this.paragraphCopyRequest = undefined;
        this.pendingSyncTexContextMenu = undefined;
        this.cancelPostedSyncTexForward();
    }

    private cancelReload(): void {
        const cancellation = this.reloadCancellation;
        this.reloadCancellation = undefined;
        cancellation?.cancel();
    }

    dispose(): void {
        for (const subscription of this.subscriptions.splice(0)) {
            subscription.dispose();
        }
        this.latestDocumentLoadId = undefined;
        this.postedDocumentLoadId = undefined;
        this.pendingSyncTexForward = undefined;
        this.diff = undefined;
        this.diffData = undefined;
        this.cancelReload();
        this.closeRanges();
    }

    usesRangeReads(size: number): boolean {
        return this.document.remoteFile && !this.diff && size >= minimumRemoteRangeSize;
    }

    async postDocument(loadId: number, preserveView: boolean, size = this.document.size): Promise<void> {
        const { document } = this;
        let file: PdfRangeFile | undefined;
        try {
            const fingerprint = document.uri.toString();
            const { filename } = document;
            let message: ExtensionMessage<'document.load' | 'document.loadRange'>;
            if (this.usesRangeReads(size)) {
                file = await openPdfRangeFile(document.uri);
                const data = await file.read(0, Math.min(file.size, PDF_RANGE_CHUNK_BYTES));
                message = { type: 'document.loadRange', loadId, size: file.size, data, fingerprint, preserveView,
                    filename };
            } else {
                const data = this.diffData ?? await document.readBytes();
                message = { type: 'document.load', loadId, data: toArrayBuffer(data),
                    isMissingRevision: document.isMissingRevision, fingerprint, preserveView, filename };
            }
            if (this.latestDocumentLoadId !== loadId || !this.view.visible) {
                return;
            }
            if (file) {
                document.size = file.size;
                if (preserveView) {
                    document.replaceBuffer();
                }
                // The webview releases the previous range when its loading task closes.
                this.ranges.set(loadId, { file, lastRequestId: 0, inFlight: 0 });
                file = undefined;
            }
            const delivered = await this.view.webview.postMessage(message);
            if (delivered) {
                if (this.latestDocumentLoadId === loadId) {
                    this.postedDocumentLoadId = loadId;
                    this.postPendingSyncTexForward();
                }
            } else {
                this.closeRanges(loadId);
            }
        } catch (error) {
            this.closeRanges(loadId);
            throw error;
        } finally {
            await file?.close();
        }
    }

    closeRanges(loadId?: number): void {
        for (const [id, { file }] of this.ranges) {
            if (loadId === undefined || id === loadId) {
                this.ranges.delete(id);
                void file.close().catch(error => console.error('Could not close the PDF range file.', error));
            }
        }
    }

    async replyToRange(message: Extract<WebviewToExtensionMessage, { type: 'document.rangeRequest' }>): Promise<void> {
        const { loadId, requestId } = message;
        const range = this.ranges.get(loadId);
        if (!range || requestId <= range.lastRequestId
            || range.inFlight >= PDF_RANGE_CONCURRENCY) {
            return;
        }
        range.lastRequestId = requestId;
        range.inFlight++;
        try {
            const data = await range.file.read(message.begin, message.length).finally(() => { range.inFlight--; });
            if (this.ranges.has(loadId)) {
                await this.view.webview.postMessage({
                    type: 'document.rangeData', loadId, requestId, data,
                } satisfies ExtensionToWebviewMessage);
            }
        } catch (error) {
            if (this.ranges.has(loadId)) {
                console.error('Could not read the PDF range.', error);
                this.closeRanges(loadId);
                await this.view.webview.postMessage({ type: 'document.rangeError', loadId })
                    .then(undefined, () => undefined);
            }
        }
    }

    postPendingSyncTexForward(): void {
        const pending = this.pendingSyncTexForward;
        const loadId = this.postedDocumentLoadId;
        if (!pending
            || loadId === undefined
            || pending.postedLoadId === loadId
            || !this.view.visible
            || !this.ready) {
            return;
        }

        pending.postedLoadId = loadId;
        void this.view.webview.postMessage({
            type: 'synctex.forward',
            requestId: pending.requestId,
            loadId,
            pageNumber: pending.pageNumber,
            x: pending.x,
            y: pending.y,
            ...(pending.targetBox ? { targetBox: pending.targetBox } : {}),
        } satisfies ExtensionToWebviewMessage).then(delivered => {
            if (!delivered && this.pendingSyncTexForward === pending && pending.postedLoadId === loadId) {
                pending.postedLoadId = undefined;
                this.ready = false;
            }
        }, error => {
            if (this.pendingSyncTexForward === pending && pending.postedLoadId === loadId) {
                pending.postedLoadId = undefined;
            }
            console.error('Could not send the SyncTeX location.', error);
        });
    }

    cancelPostedSyncTexForward(): void {
        const pending = this.pendingSyncTexForward;
        const loadId = pending?.postedLoadId;
        if (!pending || loadId === undefined) {
            return;
        }

        pending.postedLoadId = undefined;
        this.notify({
            type: 'synctex.forwardCancel',
            requestId: pending.requestId,
            loadId,
        });
    }
}
