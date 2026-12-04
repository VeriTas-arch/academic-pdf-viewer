import * as vscode from 'vscode';

import { readPdfData, type PdfDataSource } from './pdfDataSource';

export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
    if (data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
        return data.buffer;
    }
    const copy = new ArrayBuffer(data.byteLength);
    new Uint8Array(copy).set(data);
    return copy;
}

interface PendingRead {
    bytes: Promise<Uint8Array>;
    cancellation: vscode.CancellationTokenSource;
    readers: number;
}

export class PdfDocument implements vscode.CustomDocument {
    readonly filename: string;
    size: number;
    data?: Uint8Array;
    private source?: PdfDataSource;
    private pendingRead?: PendingRead;

    constructor(readonly uri: vscode.Uri, source: PdfDataSource, readonly remoteFile: boolean) {
        this.filename = source.filename;
        this.size = source.size;
        this.source = source;
    }

    get isMissingRevision(): boolean {
        return this.source?.isMissingRevision === true;
    }

    readBytes(token?: vscode.CancellationToken): Promise<Uint8Array> {
        if (token?.isCancellationRequested) {
            return Promise.reject(new vscode.CancellationError());
        }
        if (this.data) {
            return Promise.resolve(this.data);
        }
        const read = this.pendingRead ??= this.startRead();
        read.readers++;
        if (!token) {
            return read.bytes;
        }
        return new Promise((resolve, reject) => {
            const subscription = token.onCancellationRequested(() => {
                subscription.dispose();
                if (--read.readers === 0) {
                    if (this.pendingRead === read) {
                        this.pendingRead = undefined;
                    }
                    read.cancellation.cancel();
                }
                reject(new vscode.CancellationError());
            });
            void read.bytes.then(resolve, reject).then(() => subscription.dispose());
        });
    }

    private startRead(): PendingRead {
        const cancellation = new vscode.CancellationTokenSource();
        const bytes = readPdfData(this.uri, cancellation.token, this.source).then(data => {
            if (this.pendingRead?.bytes === bytes) {
                this.data = data;
                this.size = data.byteLength;
            }
            return data;
        }).finally(() => {
            if (this.pendingRead?.bytes === bytes) {
                this.pendingRead = undefined;
            }
            cancellation.dispose();
        });
        return { bytes, cancellation, readers: 0 };
    }

    replaceBuffer(contents?: { data?: Uint8Array; source: PdfDataSource }): void {
        this.pendingRead = undefined;
        this.data = contents?.data;
        this.source = contents?.source;
        if (contents) {
            this.size = contents.data?.byteLength ?? contents.source.size;
        }
    }

    dispose(): void {
        this.pendingRead?.cancellation.cancel();
        this.replaceBuffer();
    }
}
