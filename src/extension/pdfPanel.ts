import type * as vscode from 'vscode';

import {
    PDF_RANGE_CHUNK_BYTES, PDF_RANGE_CONCURRENCY, type ExtensionMessage, type ExtensionToWebviewMessage,
    type SyncTexForwardLocation, type SyncTexInverseEvent, type WebviewToExtensionMessage,
} from '../shared/protocol';
import { openPdfRangeFile, type PdfRangeFile } from './pdfDataSource';
import type { DiffPairSession } from './pdfDiffSession';
import { toArrayBuffer, type PdfDocument } from './pdfDocument';

const minimumRemoteRangeSize = 1024 * 1024;

interface PendingSyncTexForward extends SyncTexForwardLocation {
    requestId: string;
    postedLoadId?: number;
}

export class PdfPanel {
    readonly subscriptions: vscode.Disposable[] = [];
    diff?: DiffPairSession;
    diffRevision?: { data: Uint8Array; isMissingRevision: boolean };
    private ready = false;
    scale?: number;
    private readonly ranges = new Map<number, { file: PdfRangeFile; lastRequestId: number; inFlight: number }>();
    private latestDocumentLoadId?: number;
    private postedDocumentLoadId?: number;
    private readonly pendingDeliveries = new Set<number>();
    paragraphCopyRequest?: number;
    pendingSyncTexForward?: PendingSyncTexForward;
    pendingSyncTexContextMenu?: SyncTexInverseEvent;
    private reloadCancellation?: vscode.CancellationTokenSource;

    constructor(readonly view: vscode.WebviewPanel, readonly document: PdfDocument, diffData?: Uint8Array) {
        // A separate reader may reload the same document while a comparison stays on its revisions.
        if (diffData) {
            this.diffRevision = { data: diffData, isMissingRevision: document.isMissingRevision };
        }
    }

    get loadId(): number | undefined {
        return this.latestDocumentLoadId;
    }

    get readyLoadId(): number | undefined {
        return this.ready && this.postedDocumentLoadId === this.latestDocumentLoadId ? this.postedDocumentLoadId : undefined;
    }

    notify(message: ExtensionToWebviewMessage): void {
        void this.view.webview.postMessage(message).then(undefined, error => {
            console.error(`Could not send ${message.type} to the PDF viewer.`, error);
        });
    }

    markReady(): void {
        this.ready = true;
        this.pendingSyncTexContextMenu = undefined;
        this.postPendingSyncTexForward();
    }

    hide(): void {
        this.ready = false;
        this.latestDocumentLoadId = this.postedDocumentLoadId = undefined;
        this.pendingDeliveries.clear();
        this.scale = undefined;
        this.paragraphCopyRequest = undefined;
        this.pendingSyncTexContextMenu = undefined;
        this.reloadCancellation?.cancel();
        this.cancelPostedSyncTexForward();
        this.closeRanges();
    }

    beginLoad(loadId: number, cancellation?: vscode.CancellationTokenSource): void {
        this.reloadCancellation?.cancel();
        this.reloadCancellation = cancellation;
        // A hidden side has no webview. Its next ready message must start a fresh load.
        this.latestDocumentLoadId = this.view.visible ? loadId : undefined;
        this.paragraphCopyRequest = undefined;
        this.pendingSyncTexContextMenu = undefined;
        this.cancelPostedSyncTexForward();
    }

    finishReload(cancellation: vscode.CancellationTokenSource): void {
        if (this.reloadCancellation === cancellation) {
            this.reloadCancellation = undefined;
        }
    }

    resumePostedDocument(loadId: number): void {
        // A superseded read can already be in the webview's message queue.
        // Wait for its acknowledgement before resuming the last accepted load.
        if (this.latestDocumentLoadId === loadId && (this.postedDocumentLoadId || this.pendingDeliveries.size)) {
            this.latestDocumentLoadId = Math.max(this.postedDocumentLoadId ?? 0, ...this.pendingDeliveries);
            this.postPendingSyncTexForward();
        }
    }

    dispose(): void {
        for (const subscription of this.subscriptions.splice(0)) {
            subscription.dispose();
        }
        this.pendingSyncTexForward = undefined;
        this.diff = undefined;
        this.diffRevision = undefined;
        this.hide();
    }

    usesRangeReads(size: number): boolean {
        return this.document.remoteFile && !this.diff && size >= minimumRemoteRangeSize;
    }

    async postDocument(loadId: number, preserveView: boolean, replacement?: { size?: number; diffData?: Uint8Array }): Promise<void> {
        const { document } = this;
        const revision = replacement?.diffData
            ? { data: replacement.diffData, isMissingRevision: document.isMissingRevision } : this.diffRevision;
        if (!this.view.visible) {
            if (this.diff && replacement?.diffData) {
                this.diffRevision = revision;
            }
            return;
        }
        let file: PdfRangeFile | undefined;
        try {
            const fingerprint = document.uri.toString();
            const { filename } = document;
            let message: ExtensionMessage<'document.load' | 'document.loadRange'>;
            if (this.usesRangeReads(replacement?.size ?? document.size)) {
                file = await openPdfRangeFile(document.uri);
                const data = await file.read(0, Math.min(file.size, PDF_RANGE_CHUNK_BYTES));
                message = { type: 'document.loadRange', loadId, size: file.size, data, fingerprint, preserveView,
                    filename };
            } else {
                const data = revision?.data ?? await document.readBytes();
                message = { type: 'document.load', loadId, data: toArrayBuffer(data),
                    isMissingRevision: revision?.isMissingRevision ?? document.isMissingRevision, fingerprint, preserveView, filename };
            }
            if (this.latestDocumentLoadId !== loadId || !this.view.visible) {
                return;
            }
            if (file) {
                // The webview releases the previous range when its loading task closes.
                this.ranges.set(loadId, { file, lastRequestId: 0, inFlight: 0 });
                file = undefined;
            }
            // Keep the displayed load available until the webview accepts its replacement.
            this.pendingDeliveries.add(loadId);
            if (!await this.view.webview.postMessage(message)) {
                throw new Error('Could not deliver the PDF to the viewer.');
            }
            if (this.pendingDeliveries.delete(loadId) && loadId > (this.postedDocumentLoadId ?? 0)) {
                if (message.type === 'document.loadRange' && this.latestDocumentLoadId === loadId) {
                    document.size = message.size;
                    if (preserveView) {
                        document.replaceBuffer();
                    }
                } else if (this.diff) {
                    this.diffRevision = revision;
                }
                this.scale = undefined;
                this.postedDocumentLoadId = loadId;
                this.postPendingSyncTexForward();
            }
        } catch (error) {
            this.pendingDeliveries.delete(loadId);
            this.closeRanges(loadId);
            this.resumePostedDocument(loadId);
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
        const loadId = this.readyLoadId;
        if (!pending || loadId === undefined || pending.postedLoadId === loadId || !this.view.visible) {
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
