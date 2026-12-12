import * as vscode from 'vscode';

import {
    sanitizePdfDiffChanges, type DiffNavigationDirection, type ExtensionToWebviewMessage, type WebviewToExtensionMessage,
} from '../shared/protocol';
import { toArrayBuffer } from './pdfDocument';
import type { PdfPanel } from './pdfPanel';

type DiffMessage = Extract<WebviewToExtensionMessage, { type: `diff.${string}` }>;

export class DiffPairSession {
    private static nextId = 1;
    private sessionId?: number;
    private pendingReload?: Promise<PromiseSettledResult<void>[]>;
    private alignmentLoadId?: number;
    private restoredLoadIds?: readonly [number, number];
    highlightsEnabled = false;
    navigationPanel?: PdfPanel;

    constructor(
        readonly original: PdfPanel,
        readonly modified: PdfPanel,
        private readonly onDidChange: () => void,
    ) {}

    private begin(): number {
        this.alignmentLoadId = undefined;
        this.sessionId = DiffPairSession.nextId++;
        return this.sessionId;
    }

    detach(panel: PdfPanel): void {
        const other = panel === this.original ? this.modified : this.original;
        other.notify({ type: 'diff.setEnabled', enabled: false, sessionId: this.begin() });
        other.diff = undefined;
        other.diffRevision = undefined;
        this.highlightsEnabled = false;
        this.sessionId = undefined;
    }

    async reload(loadId: number, originalData: Uint8Array, modifiedData: Uint8Array): Promise<void> {
        const sessionId = this.begin();
        const { original, modified } = this;
        const delivery = Promise.allSettled([
            original.postDocument(loadId, true, { diffData: originalData }),
            modified.postDocument(loadId, true, { diffData: modifiedData }),
        ]);
        this.pendingReload = delivery;
        const results = await delivery;
        if (this.pendingReload === delivery) {
            this.pendingReload = undefined;
        }
        if (this.sessionId !== sessionId) {
            return;
        }
        const failure = results.find(result => result.status === 'rejected');
        if (failure) {
            if (this.highlightsEnabled) {
                await this.setHighlights(false);
            }
            throw failure.reason;
        }
        await this.restoreHighlights();
    }

    async setHighlights(enabled = !this.highlightsEnabled): Promise<boolean | undefined> {
        // Neither side may compare against a revision still being replaced.
        while (this.pendingReload) {
            const results = await this.pendingReload;
            if (results.some(result => result.status === 'rejected')) {
                return undefined;
            }
        }
        const { modified, original } = this;
        if (!original.diffRevision || !modified.diffRevision) {
            return undefined;
        }

        const sessionId = this.begin();
        const disableMessage = { type: 'diff.setEnabled', enabled: false, sessionId } as const;
        let originalMessage: ExtensionToWebviewMessage = disableMessage;
        let modifiedMessage: ExtensionToWebviewMessage = disableMessage;
        if (enabled) {
            const enableMessage = { type: 'diff.setEnabled', enabled: true, sessionId } as const;
            const deleted = modified.diffRevision.isMissingRevision;
            originalMessage = {
                ...enableMessage, role: 'original', allPagesChanged: deleted && original.diffRevision.data.byteLength > 0,
            };
            modifiedMessage = deleted
                ? { ...enableMessage, role: 'modified', modifiedIsMissingRevision: true }
                : {
                    ...enableMessage, role: 'modified', modifiedIsMissingRevision: false,
                    originalIsMissingRevision: original.diffRevision.isMissingRevision,
                    originalData: toArrayBuffer(original.diffRevision.data),
                };
        }
        const delivery = await Promise.allSettled([
            original.view.webview.postMessage(originalMessage),
            modified.view.webview.postMessage(modifiedMessage),
        ]);
        if (this.sessionId !== sessionId) {
            return this.highlightsEnabled;
        }
        if (original.diff !== this || modified.diff !== this
            || delivery.some(result => result.status !== 'fulfilled' || !result.value)) {
            await Promise.allSettled([
                original.view.webview.postMessage(disableMessage),
                modified.view.webview.postMessage(disableMessage),
            ]);
            if (this.sessionId === sessionId) {
                this.highlightsEnabled = false;
                this.onDidChange();
            }
            const failure = delivery.find(result => result.status === 'rejected');
            if (failure) {
                throw failure.reason;
            }
            return undefined;
        }

        this.highlightsEnabled = enabled;
        this.onDidChange();
        return enabled;
    }

    async restoreHighlights(): Promise<void> {
        const originalId = this.original.readyLoadId;
        const modifiedId = this.modified.readyLoadId;
        if (!this.highlightsEnabled || originalId === undefined || modifiedId === undefined
            || (this.restoredLoadIds?.[0] === originalId && this.restoredLoadIds[1] === modifiedId)) {
            return;
        }
        this.restoredLoadIds = [originalId, modifiedId];
        await this.setHighlights(true);
    }

    navigate(panel: PdfPanel, direction: DiffNavigationDirection): boolean {
        if (this.sessionId === undefined || !this.highlightsEnabled) {
            return false;
        }
        (this.navigationPanel ?? panel).notify({ type: 'diff.navigate', sessionId: this.sessionId, direction });
        return true;
    }

    receive(panel: PdfPanel, message: DiffMessage): void {
        const { original, modified } = this;
        if (message.type === 'diff.requestAlignment' || message.type === 'diff.focus' || message.type === 'diff.scroll') {
            if (panel.readyLoadId !== message.loadId) {
                return;
            }
            if (message.type === 'diff.requestAlignment') {
                if (this.pendingReload) {
                    void this.pendingReload.then(() => this.receive(panel, message));
                } else if (panel === modified && original.diffRevision && this.alignmentLoadId !== message.loadId) {
                    this.alignmentLoadId = message.loadId;
                    panel.notify({ type: 'diff.alignmentSource', loadId: message.loadId, data: toArrayBuffer(original.diffRevision.data) });
                }
            } else if (message.type === 'diff.focus') {
                if (panel.view.visible) {
                    this.navigationPanel = panel;
                    this.onDidChange();
                }
            } else {
                const target = panel === modified ? original : modified;
                const loadId = target.readyLoadId;
                if (loadId !== undefined) {
                    target.notify({
                        type: 'diff.applyScroll', loadId, pageNumber: message.pageNumber,
                        pageRatio: message.pageRatio, documentRatio: message.documentRatio,
                    });
                }
            }
            return;
        }
        const { sessionId } = message;
        if (this.sessionId !== sessionId) {
            return;
        }
        if (message.type === 'diff.navigationRequest') {
            if (panel === original) {
                const { requestId, direction, startPage } = message;
                modified.notify({ type: 'diff.scanForChange', sessionId, requestId, direction, startPage });
            }
            return;
        }
        if (panel !== modified) {
            return;
        }
        switch (message.type) {
            case 'diff.failed':
                void this.setHighlights(false).catch(error => {
                    console.error('Could not disable PDF diff highlights.', error);
                });
                void vscode.window.showErrorMessage('Unable to compare the PDF revisions. PDF diff highlights were disabled.');
                break;
            case 'diff.pageResult':
                original.notify({ type: 'diff.applyPage', sessionId, pageNumber: message.pageNumber,
                    changes: sanitizePdfDiffChanges(message.originalChanges) });
                break;
            case 'diff.removedPageRange':
                original.notify({ type: 'diff.setRemovedPageRange', sessionId, fromPage: message.fromPage, toPage: message.toPage });
                break;
            case 'diff.scanStatus':
                original.notify({ type: 'diff.scanStatus', sessionId, requestId: message.requestId, status: message.status });
                break;
            case 'diff.navigationResult':
                original.notify({ type: 'diff.revealChange', sessionId, requestId: message.requestId,
                    pageNumber: message.pageNumber, index: message.index, changes: sanitizePdfDiffChanges(message.changes) });
                break;
        }
    }
}
