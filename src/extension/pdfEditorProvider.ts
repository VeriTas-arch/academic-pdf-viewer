import * as vscode from 'vscode';

import {
    DEFAULT_LINK_PREVIEW_RESOLUTION_SCALE,
    isLinkPreviewTrigger,
    isSidebarView,
    isWebviewToExtensionMessage,
    normalizeLinkPreviewResolutionScale,
    sanitizePdfDiffChanges,
    type CopyMode,
    type DiffNavigationDirection,
    type ExtensionToWebviewMessage,
    type NavigationDirection,
    type ReaderAction,
    type ReaderZoom,
    type SidebarView,
    type SyncTexForwardRequest,
    type SyncTexInverseEvent,
    type SyncTexMode,
    type WebviewToExtensionMessage,
} from '../shared/protocol';
import { preparePdfData, readPdfData, throwIfCancellationRequested } from './pdfDataSource';
import { PdfDocument, toArrayBuffer } from './pdfDocument';
import { PdfPanel, type DiffPairSession } from './pdfPanel';
import { assertPdfDiffPairSize } from './pdfSizeLimits';
import { readViewerHtml, renderViewerHtml } from './viewerHtml';

export const PDF_VIEW_TYPE = 'academicPdfViewer.pdf';
const workbenchCommands = {
    'workbench.openFile': 'workbench.action.files.openFile',
    'workbench.quickOpen': 'workbench.action.quickOpen',
    'workbench.showCommands': 'workbench.action.showCommands',
} as const;

export class PdfEditorProvider implements vscode.CustomReadonlyEditorProvider<PdfDocument> {
    private static readonly navigationKeyFallbackReleaseMs = 800;

    private readonly panels = new Set<PdfPanel>();
    private readonly fileWatches = new Map<PdfDocument, vscode.Disposable & { cancelPending(): void }>();
    private readonly navigationKeyLocks = new Map<NavigationDirection, ReturnType<typeof setTimeout>>();
    private nextDiffSessionId = 1;
    private nextDocumentLoadId = 1;
    private lastParagraphCopyRequest = 0;
    private nextSyncTexRequestId = 1;
    private activePanel: PdfPanel | undefined;
    private readonly zoomStatus = vscode.window.createStatusBarItem('academicPdfViewer.zoom', vscode.StatusBarAlignment.Right, 100);
    private readonly diffContext = new Map<string, boolean>();
    private readonly viewerHtml: string;
    private readonly inverseSyncTexEmitter = new vscode.EventEmitter<SyncTexInverseEvent>();

    /** Emits validated inverse SyncTeX requests from the PDF webview. */
    readonly onDidRequestInverseSyncTex = this.inverseSyncTexEmitter.event;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly diffEnabled = false,
    ) {
        this.viewerHtml = readViewerHtml(context);
        this.zoomStatus.name = 'PDF Zoom';
        this.zoomStatus.command = 'academicPdfViewer.selectZoom';
        this.zoomStatus.tooltip = 'Select PDF zoom';
        context.subscriptions.push(this, this.inverseSyncTexEmitter, this.zoomStatus);
    }

    dispose(): void {
        for (const watch of this.fileWatches.values()) {
            watch.dispose();
        }
        this.fileWatches.clear();
        for (const panel of this.panels) {
            panel.dispose();
        }
        for (const timer of this.navigationKeyLocks.values()) {
            clearTimeout(timer);
        }
        this.navigationKeyLocks.clear();
        this.panels.clear();
        this.activePanel = undefined;
    }

    async openCustomDocument(
        uri: vscode.Uri,
        _openContext: vscode.CustomDocumentOpenContext,
        token: vscode.CancellationToken,
    ): Promise<PdfDocument> {
        const source = await preparePdfData(uri, token);
        const remoteFile = uri.scheme === 'file' && !!vscode.env?.remoteName
            && this.context.extension.extensionKind === vscode.ExtensionKind.Workspace;
        return new PdfDocument(uri, source, remoteFile);
    }

    resolveCustomEditor(
        document: PdfDocument,
        panel: vscode.WebviewPanel,
        token: vscode.CancellationToken,
    ): void {
        this.attachPanels([new PdfPanel(panel, document)], token);
        this.updateFileWatch(document);
    }

    private updateFileWatch(document: PdfDocument): void {
        const { uri } = document;
        const watch = this.fileWatches.get(document);
        const readers = () => [...this.panels].filter(panel => panel.document === document && !panel.diff);
        const enabled = (uri.scheme === 'file' || uri.scheme === 'vscode-remote') && readers().length > 0
            && vscode.workspace.getConfiguration('academicPdfViewer', uri).get('experimental.autoReload', false);
        if (!enabled) {
            watch?.dispose();
            this.fileWatches.delete(document);
            return;
        }
        if (watch) {
            return;
        }
        const watcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(vscode.Uri.joinPath(uri, '..'), '*'), false, false, true,
        );
        let generation = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const refresh = async (revision: number) => {
            const source = await preparePdfData(uri);
            if (generation !== revision || !source.size) {
                return;
            }
            const needsBuffer = readers().some(panel => panel.view.visible && panel.startingDocument && !panel.usesRangeReads(source.size));
            const data = needsBuffer ? await readPdfData(uri, undefined, source) : undefined;
            if (generation !== revision || data?.length === 0) {
                return;
            }
            const visible = readers().filter(panel => panel.view.visible && panel.startingDocument);
            document.replaceBuffer({ source, data });
            const loadId = this.beginDocumentLoad(visible);
            await Promise.all(visible.map(panel => panel.postDocument(loadId, true)));
        };
        const schedule = (changed: vscode.Uri) => {
            if (changed.toString() !== uri.toString()) {
                return;
            }
            const revision = ++generation;
            clearTimeout(timer);
            timer = setTimeout(() => {
                void refresh(revision).catch(error => {
                    if (revision === generation) {
                        console.warn('Could not automatically reload PDF.', error);
                    }
                });
            }, 300);
        };
        watcher.onDidChange(schedule);
        watcher.onDidCreate(schedule);
        const cancelPending = () => {
            generation++;
            clearTimeout(timer);
        };
        this.fileWatches.set(document, {
            cancelPending,
            dispose() { cancelPending(); watcher.dispose(); },
        });
    }

    private attachPanels(panels: PdfPanel[], token: vscode.CancellationToken): void {
        try {
            for (const panel of panels) {
                throwIfCancellationRequested(token);
                this.attachPanel(panel);
            }
        } catch (error) {
            for (const panel of panels) {
                this.detachPanel(panel);
            }
            throw error;
        }
    }

    private attachPanel(panel: PdfPanel): void {
        const { view, document } = panel;
        this.panels.add(panel);
        if (view.active || !this.activePanel) {
            this.setActivePanel(panel);
        }
        view.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this.context.extensionUri, 'assets'),
            ],
        };

        panel.subscriptions.push(
            view.onDidChangeViewState(() => {
                if (view.active) {
                    this.setActivePanel(panel);
                } else {
                    panel.pendingSyncTexContextMenu = undefined;
                }
                this.updateZoomStatus();
                if (!view.visible) {
                    panel.ready = false;
                    panel.startingDocument = false;
                    panel.closeRanges();
                    panel.cancelPostedSyncTexForward();
                }
            }),
            view.webview.onDidReceiveMessage((message: unknown) => {
                if (isWebviewToExtensionMessage(message)) {
                    this.handleWebviewMessage(message, panel);
                }
            }),
            view.onDidDispose(() => this.detachPanel(panel)),
        );

        const linkPreview = this.getLinkPreviewConfiguration(document.uri);
        const navigation = this.getNavigationConfiguration();
        const session = panel.diff;
        const diffRole = session && (panel === session.original ? 'original' : 'modified');
        view.webview.html = renderViewerHtml(
            this.viewerHtml,
            this.context.extensionUri,
            view.webview,
            {
                copyMode: this.getCopyMode(),
                diffRole,
                diffLabel: diffRole && describeDiffRevision(document.uri, diffRole),
                linkPreviewEnabled: linkPreview.enabled,
                linkPreviewTrigger: linkPreview.trigger,
                linkPreviewResolutionScale: linkPreview.resolutionScale,
                defaultAltShortcuts: navigation.defaultAltShortcuts,
                mouseNavigationEnabled: navigation.mouseButtonsEnabled,
                mouseButtonMapping: navigation.mouseButtonMapping,
                defaultSidebar: this.getDefaultSidebar(),
                syncTexMode: this.getSyncTexMode(document.uri),
            },
        );
    }

    async resolveCustomEditorSideBySideDiff(
        documents: vscode.CustomEditorDiffDocuments<PdfDocument>,
        panels: vscode.CustomEditorSideBySideDiffWebviewPanels,
        token: vscode.CancellationToken,
    ): Promise<void> {
        throwIfCancellationRequested(token);
        assertPdfDiffPairSize(
            documents.original.data?.byteLength ?? documents.original.size,
            documents.modified.data?.byteLength ?? documents.modified.size,
        );
        const [originalData, modifiedData] = await Promise.all([
            documents.original.readBytes(token),
            documents.modified.readBytes(token),
        ]);
        throwIfCancellationRequested(token);
        assertPdfDiffPairSize(originalData.byteLength, modifiedData.byteLength);
        const original = new PdfPanel(panels.original, documents.original);
        const modified = new PdfPanel(panels.modified, documents.modified);
        // A reader for the same URI may reload while this comparison stays on its revisions.
        original.diffData = originalData;
        modified.diffData = modifiedData;
        const session: DiffPairSession = { original, modified, highlightsEnabled: false };
        original.diff = modified.diff = session;
        this.attachPanels([original, modified], token);
        this.refreshDiffContext();
    }

    async setDiffHighlights(enabled?: boolean): Promise<boolean | undefined> {
        const session = this.activePanel?.diff;
        if (!session) {
            return undefined;
        }
        return this.setDiffHighlightsForSession(
            session,
            enabled ?? !session.highlightsEnabled,
        );
    }

    private async setDiffHighlightsForSession(
        session: DiffPairSession,
        enabled: boolean,
    ): Promise<boolean | undefined> {
        const { modified, original } = session;
        const originalDocument = original.document, modifiedDocument = modified.document;
        if (!this.isCurrentDiffPair(session) || !original.diffData) {
            return undefined;
        }

        const sessionId = this.beginDiffSession(session);
        const disableMessage = { type: 'diff.setEnabled', enabled: false, sessionId } as const;
        let originalMessage: ExtensionToWebviewMessage = disableMessage;
        let modifiedMessage: ExtensionToWebviewMessage = disableMessage;
        if (enabled) {
            const enableMessage = { type: 'diff.setEnabled', enabled: true, sessionId } as const;
            const deleted = modifiedDocument.isMissingRevision;
            originalMessage = {
                ...enableMessage, role: 'original', allPagesChanged: deleted && original.diffData.byteLength > 0,
            };
            modifiedMessage = deleted
                ? { ...enableMessage, role: 'modified', modifiedIsMissingRevision: true }
                : {
                    ...enableMessage, role: 'modified', modifiedIsMissingRevision: false,
                    originalIsMissingRevision: originalDocument.isMissingRevision,
                    originalData: toArrayBuffer(original.diffData),
                };
        }
        const delivery = await Promise.allSettled([
            original.view.webview.postMessage(originalMessage),
            modified.view.webview.postMessage(modifiedMessage),
        ]);
        if (session.sessionId !== sessionId) {
            return session.highlightsEnabled;
        }
        if (!this.isCurrentDiffPair(session)
            || delivery.some(result => result.status !== 'fulfilled' || !result.value)) {
            await Promise.allSettled([
                original.view.webview.postMessage(disableMessage),
                modified.view.webview.postMessage(disableMessage),
            ]);
            if (session.sessionId === sessionId) {
                session.highlightsEnabled = false;
                this.refreshDiffContext();
            }
            const failure = delivery.find(result => result.status === 'rejected');
            if (failure) {
                throw failure.reason;
            }
            return undefined;
        }

        session.highlightsEnabled = enabled;
        this.refreshDiffContext();
        return enabled;
    }

    navigateDiffChange(direction: DiffNavigationDirection): boolean {
        const panel = this.activePanel;
        const session = panel?.diff;
        const sessionId = session?.sessionId;
        if (!panel
            || !session
            || sessionId === undefined
            || !session.highlightsEnabled) {
            return false;
        }
        (session.navigationPanel ?? panel).notify({
            type: 'diff.navigate',
            sessionId,
            direction,
        });
        return true;
    }

    /** Queues a forward SyncTeX location for the best matching PDF editor panel. */
    synctexForward(request: SyncTexForwardRequest): boolean {
        const panel = this.findSyncTexPanel(request.pdfUri);
        if (!panel) {
            return false;
        }

        for (const candidate of this.panels) {
            if (candidate.document.uri.toString() === request.pdfUri) {
                candidate.cancelPostedSyncTexForward();
                candidate.pendingSyncTexForward = undefined;
            }
        }
        panel.pendingSyncTexForward = {
            requestId: String(this.nextSyncTexRequestId++),
            pageNumber: request.pageNumber,
            x: request.x,
            y: request.y,
            ...(request.targetBox ? { targetBox: { ...request.targetBox } } : {}),
        };
        panel.postPendingSyncTexForward();
        return true;
    }

    navigate(direction: NavigationDirection): void {
        const locked = this.navigationKeyLocks.has(direction);
        this.armNavigationKeyFallbackRelease(direction);
        const panel = this.activePanel;
        if (locked || !panel) {
            return;
        }
        panel.notify({
            type: direction === 'back' ? 'navigation.back' : 'navigation.forward',
        });
    }

    copyAsParagraph(): void {
        const active = this.activePanel;
        const panel = active?.diff?.navigationPanel ?? active;
        if (panel?.view.visible && panel.postedDocumentLoadId) {
            panel.paragraphCopyRequest = ++this.lastParagraphCopyRequest;
            panel.notify({ type: 'selection.copyParagraph', requestId: panel.paragraphCopyRequest });
        }
    }

    private get readingPanel(): PdfPanel | undefined {
        const active = this.activePanel;
        return active?.diff?.navigationPanel ?? active;
    }

    readerAction(action: ReaderAction): void {
        const panel = this.readingPanel;
        if (panel?.view.visible) {
            panel.notify({ type: 'reader.action', action });
        }
    }

    async selectZoom(): Promise<void> {
        const panel = this.readingPanel;
        if (!panel?.view.visible) {
            return;
        }
        const loadId = panel.latestDocumentLoadId;
        const options: { label: string; zoom: ReaderZoom }[] = [
            { label: 'Automatic', zoom: 'auto' }, { label: 'Page Width', zoom: 'page-width' },
            { label: 'Page Fit', zoom: 'page-fit' },
            ...[50, 75, 100, 125, 150, 200, 300, 400].map(percent => ({ label: `${percent}%`, zoom: percent / 100 })),
        ];
        const selected = await vscode.window.showQuickPick(options, { placeHolder: 'Select PDF zoom' });
        if (selected && this.readingPanel === panel && panel.view.visible && panel.latestDocumentLoadId === loadId) {
            panel.notify({ type: 'reader.setZoom', zoom: selected.zoom });
        }
    }

    private updateZoomStatus(): void {
        const panel = this.readingPanel;
        if (this.activePanel?.view.active && panel?.view.visible && panel.scale !== undefined) {
            this.zoomStatus.text = `${Math.round(panel.scale * 100)}%`;
            this.zoomStatus.show();
        } else {
            this.zoomStatus.hide();
        }
    }

    async reloadActive(): Promise<void> {
        const panel = this.activePanel;
        if (!panel) {
            return;
        }

        const session = panel.diff;
        const reloadPanels = session ? [session.original, session.modified] : [panel];
        if (!session) {
            this.fileWatches.get(panel.document)?.cancelPending();
        }
        const loadId = this.beginDocumentLoad(reloadPanels);
        const cancellation = new vscode.CancellationTokenSource();
        for (const view of reloadPanels) {
            view.reloadCancellation = cancellation;
        }

        try {
            const prepared = await Promise.all(reloadPanels.map(async ({ document }) => ({
                document, source: await preparePdfData(document.uri, cancellation.token),
            })));
            if (!this.isCurrentDocumentLoad(reloadPanels, loadId)) {
                return;
            }
            if (prepared.length === 2) {
                throwIfCancellationRequested(cancellation.token);
                assertPdfDiffPairSize(prepared[0].source.size, prepared[1].source.size);
            } else if (panel.usesRangeReads(prepared[0].source.size)) {
                await panel.postDocument(loadId, true, prepared[0].source.size);
                return;
            }
            const loaded = await Promise.all(prepared.map(async view => ({
                ...view, data: await readPdfData(view.document.uri, cancellation.token, view.source),
            })));
            if (!this.isCurrentDocumentLoad(reloadPanels, loadId)) {
                return;
            }
            if (session) {
                assertPdfDiffPairSize(loaded[0].data.byteLength, loaded[1].data.byteLength);
                this.beginDiffSession(session);
                session.original.diffData = loaded[0].data;
                session.modified.diffData = loaded[1].data;
            }
            for (const entry of loaded) {
                entry.document.replaceBuffer(entry);
            }
            await Promise.all(reloadPanels.map(view => view.postDocument(loadId, true)));
            if (session?.highlightsEnabled && this.isCurrentDocumentLoad(reloadPanels, loadId)) {
                await this.setDiffHighlightsForSession(session, true);
            }
        } catch (error) {
            if (!this.isCurrentDocumentLoad(reloadPanels, loadId)) {
                return;
            }
            const detail = error instanceof Error ? error.message : String(error);
            void vscode.window.showErrorMessage(`Unable to reload PDF: ${detail}`);
        } finally {
            cancellation.cancel();
            for (const reloadPanel of reloadPanels) {
                if (reloadPanel.reloadCancellation === cancellation) {
                    reloadPanel.reloadCancellation = undefined;
                }
            }
            cancellation.dispose();
        }
    }

    async toggleLinkPreviewActive(): Promise<boolean | undefined> {
        const document = this.activePanel?.document;
        if (!document) {
            return undefined;
        }
        const documentUri = document.uri;

        const configuration = vscode.workspace.getConfiguration('academicPdfViewer', documentUri);
        const setting = 'linkPreview.enabled';
        const enabled = configuration.get<boolean>(setting, true);
        const inspected = configuration.inspect<boolean>(setting);
        const target = inspected?.workspaceValue !== undefined
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;

        await configuration.update(setting, !enabled, target);
        return vscode.workspace.getConfiguration('academicPdfViewer', documentUri).get<boolean>(setting, true);
    }

    refreshConfiguration(event: vscode.ConfigurationChangeEvent): void {
        if (event.affectsConfiguration('academicPdfViewer.experimental.autoReload')) {
            for (const document of new Set([...this.panels].map(panel => panel.document))) {
                this.updateFileWatch(document);
            }
        }
        const affects = (...keys: string[]) => keys.some(key => event.affectsConfiguration(`academicPdfViewer.${key}`));
        if (affects('copy.mode')) {
            this.broadcast({ type: 'selection.configure', copyMode: this.getCopyMode() });
        }
        if (affects('linkPreview')) {
            for (const panel of this.panels) {
                panel.notify(this.getLinkPreviewConfiguration(panel.document.uri));
            }
        }
        if (affects('navigation.defaultAltShortcuts', 'navigation.mouseButtons', 'navigation.mouseButtonMapping')) {
            this.broadcast(this.getNavigationConfiguration());
        }
        if (affects('navigation.defaultSidebar')) {
            this.broadcast({ type: 'sidebar.configure', defaultSidebar: this.getDefaultSidebar() });
        }
        if (affects('tex.synctex')) {
            for (const panel of this.panels) {
                panel.pendingSyncTexContextMenu = undefined;
                panel.notify({ type: 'synctex.configure', mode: this.getSyncTexMode(panel.document.uri) });
            }
        }
    }

    private broadcast(message: ExtensionToWebviewMessage): void {
        for (const panel of this.panels) {
            panel.notify(message);
        }
    }

    private handleWebviewMessage(
        message: WebviewToExtensionMessage,
        panel: PdfPanel,
    ): void {
        if (!this.panels.has(panel)) {
            return;
        }
        const { document } = panel;
        if (message.type === 'reader.scale') {
            if (panel.latestDocumentLoadId === message.loadId) {
                panel.scale = message.scale;
                if (panel === this.readingPanel) {
                    this.updateZoomStatus();
                }
            }
        } else if (message.type === 'webview.ready' || message.type === 'webview.requestDocument') {
            if (message.type === 'webview.ready') {
                panel.ready = true;
                panel.pendingSyncTexContextMenu = undefined;
                panel.notify(this.getNavigationConfiguration());
                panel.notify({ type: 'selection.configure', copyMode: this.getCopyMode() });
                panel.notify({ type: 'synctex.configure', mode: this.getSyncTexMode(document.uri) });
                panel.postPendingSyncTexForward();
            } else if (panel.diff) {
                return;
            }
            if (panel.startingDocument) {
                return;
            }
            panel.startingDocument = true;
            if (!panel.diff && panel.view.active && panel.view.visible) {
                // Reopen Editor With can leave focus on the workbench. Hand it back before sending the PDF.
                panel.view.reveal(panel.view.viewColumn, false);
            }
            const loadId = this.beginDocumentLoad([panel]);
            void panel.postDocument(loadId, false).then(
                () => this.restoreDiffHighlights(panel, loadId).catch(error => {
                    console.error('Could not restore PDF diff highlights.', error);
                }),
                error => {
                    if (panel.latestDocumentLoadId === loadId) {
                        console.error('Could not open the PDF.', error);
                        panel.notify({ type: 'document.loadError', loadId });
                    }
                },
            );
        } else if (message.type === 'selection.paragraph') {
            if (panel.paragraphCopyRequest === message.requestId && this.lastParagraphCopyRequest === message.requestId) {
                panel.paragraphCopyRequest = undefined;
                if (message.text) {
                    void vscode.env.clipboard.writeText(message.text).then(undefined, () => {
                        void vscode.window.showErrorMessage('Could not copy the selected PDF text to the clipboard.');
                    });
                }
            }
        } else if (message.type === 'document.rangeRequest') {
            void panel.replyToRange(message);
        } else if (message.type === 'document.rangeClose') {
            panel.closeRanges(message.loadId);
        } else if (message.type === 'synctex.forwardResult') {
            const pending = panel.pendingSyncTexForward;
            if (!pending
                || pending.requestId !== message.requestId
                || pending.postedLoadId !== message.loadId) {
                return;
            }
            panel.pendingSyncTexForward = undefined;
        } else if (message.type === 'synctex.inverseClear') {
            panel.pendingSyncTexContextMenu = undefined;
        } else if (message.type === 'synctex.inverse') {
            const mode = this.getSyncTexMode(document.uri);
            const expectedMode = message.trigger === 'rightClick' ? 'rightclick' : 'doubleclick';
            if (mode !== expectedMode) {
                panel.pendingSyncTexContextMenu = undefined;
                return;
            }
            const { pageNumber, x, y, trigger, context, offset } = message;
            const event: SyncTexInverseEvent = {
                type: 'synctex.inverse', pdfUri: document.uri.toString(), pageNumber, x, y, trigger,
                ...(context !== undefined && offset !== undefined ? { context, offset } : {}),
            };
            if (trigger === 'rightClick') {
                panel.pendingSyncTexContextMenu = event;
            } else {
                this.inverseSyncTexEmitter.fire(event);
            }
        } else if (message.type === 'diff.requestAlignment') {
            const session = panel.diff;
            if (session?.modified === panel && session.original.diffData
                && panel.readyLoadId === message.loadId
                && session.alignmentLoadId !== message.loadId) {
                session.alignmentLoadId = message.loadId;
                panel.notify({ type: 'diff.alignmentSource', loadId: message.loadId, data: toArrayBuffer(session.original.diffData) });
            }
        } else if (message.type === 'diff.focus') {
            const session = panel.diff;
            if (session && panel.view.visible && panel.postedDocumentLoadId === message.loadId) {
                session.navigationPanel = panel;
                this.updateZoomStatus();
            }
        } else if (message.type === 'diff.scroll') {
            if (panel.readyLoadId !== message.loadId) {
                return;
            }
            const session = panel.diff;
            const targetPanel = session && panel === session.modified
                ? session.original
                : session?.modified;
            const targetLoadId = targetPanel?.readyLoadId;
            if (targetPanel && targetLoadId !== undefined) {
                targetPanel.notify({
                    type: 'diff.applyScroll',
                    loadId: targetLoadId,
                    pageNumber: message.pageNumber,
                    pageRatio: message.pageRatio,
                    documentRatio: message.documentRatio,
                });
            }
        } else if (message.type === 'navigation.keyUp') {
            this.releaseNavigationKeyLock(message.direction);
        } else if (message.type === 'workbench.openFile' || message.type === 'workbench.quickOpen'
            || message.type === 'workbench.showCommands') {
            const command = workbenchCommands[message.type];
            void vscode.commands.executeCommand(command).then(undefined, error => {
                console.error(`Could not run ${command}.`, error);
            });
        } else {
            this.handleDiffSessionMessage(panel, message);
        }
    }

    private handleDiffSessionMessage(panel: PdfPanel, message: Extract<WebviewToExtensionMessage, { sessionId: number }>): void {
        const session = panel.diff;
        const { sessionId } = message;
        if (!session || session.sessionId !== sessionId) {
            return;
        }
        if (message.type === 'diff.navigationRequest') {
            if (panel === session.original) {
                const { requestId, direction, startPage } = message;
                session.modified.notify({ type: 'diff.scanForChange', sessionId, requestId, direction, startPage });
            }
            return;
        }
        if (panel !== session.modified) {
            return;
        }
        const original = session.original;
        switch (message.type) {
            case 'diff.failed':
                void this.setDiffHighlightsForSession(session, false).catch(error => {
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

    private async restoreDiffHighlights(panel: PdfPanel, loadId: number): Promise<void> {
        if (panel.latestDocumentLoadId !== loadId) {
            return;
        }
        const session = panel.diff;
        if (!session?.highlightsEnabled) {
            return;
        }
        const originalId = session.original.readyLoadId;
        const modifiedId = session.modified.readyLoadId;
        if (originalId === undefined || modifiedId === undefined
            || (session.restoredLoadIds?.[0] === originalId && session.restoredLoadIds[1] === modifiedId)) {
            return;
        }
        session.restoredLoadIds = [originalId, modifiedId];
        await this.setDiffHighlightsForSession(session, true);
    }

    private detachPanel(panel: PdfPanel): void {
        if (!this.panels.delete(panel)) {
            return;
        }
        const session = panel.diff;
        if (session) {
            const other = panel === session.original ? session.modified : session.original;
            other.notify({ type: 'diff.setEnabled', enabled: false, sessionId: this.beginDiffSession(session) });
            other.diff = undefined;
            other.diffData = undefined;
            session.highlightsEnabled = false;
            session.sessionId = undefined;
        }
        panel.dispose();
        if (this.fileWatches.has(panel.document)) {
            this.updateFileWatch(panel.document);
        }
        if (this.activePanel === panel) {
            this.activePanel = this.findFallbackActivePanel();
        }
        this.updateZoomStatus();
        this.refreshDiffContext();
    }

    private beginDiffSession(session: DiffPairSession): number {
        session.alignmentLoadId = undefined;
        const sessionId = this.nextDiffSessionId++;
        session.sessionId = sessionId;
        return sessionId;
    }

    private beginDocumentLoad(panels: PdfPanel[]): number {
        const loadId = this.nextDocumentLoadId++;
        for (const panel of panels) {
            panel.beginLoad(loadId);
        }
        this.updateZoomStatus();
        return loadId;
    }

    private isCurrentDocumentLoad(panels: PdfPanel[], loadId: number): boolean {
        return panels.every(panel => panel.latestDocumentLoadId === loadId);
    }

    private isCurrentDiffPair(session: DiffPairSession): boolean {
        return session.original.diff === session && session.modified.diff === session;
    }

    private findFallbackActivePanel(): PdfPanel | undefined {
        const panels = [...this.panels];
        return panels.find(panel => panel.view.active)
            ?? panels.find(panel => panel.view.visible)
            ?? panels[0];
    }

    private setActivePanel(panel: PdfPanel): void {
        if (!this.panels.has(panel)) {
            return;
        }
        if (this.activePanel !== panel) {
            for (const candidate of this.panels) {
                candidate.pendingSyncTexContextMenu = undefined;
            }
        }
        this.activePanel = panel;
        this.updateZoomStatus();
        this.refreshDiffContext();
    }

    private refreshDiffContext(): void {
        if (!this.diffEnabled) {
            return;
        }
        const session = this.activePanel?.diff;
        const next = {
            'academicPdfViewer.diffActive': !!session,
            'academicPdfViewer.diffHighlightsEnabled': session?.highlightsEnabled ?? false,
        };
        for (const [key, value] of Object.entries(next)) {
            if (value !== (this.diffContext.get(key) ?? false)) {
                this.diffContext.set(key, value);
                void vscode.commands.executeCommand('setContext', key, value).then(undefined, error => {
                    console.error('Could not update the PDF diff context.', error);
                });
            }
        }
    }

    private armNavigationKeyFallbackRelease(direction: NavigationDirection): void {
        const existingTimer = this.navigationKeyLocks.get(direction);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }

        const timer = setTimeout(() => {
            this.navigationKeyLocks.delete(direction);
        }, PdfEditorProvider.navigationKeyFallbackReleaseMs);
        this.navigationKeyLocks.set(direction, timer);
    }

    private releaseNavigationKeyLock(direction: NavigationDirection): void {
        const timer = this.navigationKeyLocks.get(direction);
        if (!timer) {
            return;
        }

        clearTimeout(timer);
        this.navigationKeyLocks.delete(direction);
    }

    private getLinkPreviewConfiguration(documentUri: vscode.Uri) {
        const config = vscode.workspace.getConfiguration('academicPdfViewer', documentUri);
        const trigger = config.get('linkPreview.trigger');
        return {
            type: 'linkPreview.configure',
            enabled: config.get<boolean>('linkPreview.enabled', true),
            trigger: isLinkPreviewTrigger(trigger) ? trigger : 'ctrl',
            resolutionScale: normalizeLinkPreviewResolutionScale(
                config.get('linkPreview.resolutionScale', DEFAULT_LINK_PREVIEW_RESOLUTION_SCALE)),
        } as const;
    }

    private getCopyMode(): CopyMode {
        return vscode.workspace.getConfiguration('academicPdfViewer').get('copy.mode') === 'original' ? 'original' : 'paragraph';
    }

    private getNavigationConfiguration() {
        const config = vscode.workspace.getConfiguration('academicPdfViewer');
        return {
            type: 'navigation.configure',
            defaultAltShortcuts: config.get<boolean>('navigation.defaultAltShortcuts', true),
            mouseButtonsEnabled: config.get<boolean>('navigation.mouseButtons', true),
            mouseButtonMapping: config.get('navigation.mouseButtonMapping') === 'swapped' ? 'swapped' : 'standard',
        } as const;
    }

    private getDefaultSidebar(): SidebarView {
        const value = vscode.workspace
            .getConfiguration('academicPdfViewer')
            .get<string>('navigation.defaultSidebar', 'pages');
        return isSidebarView(value) ? value : 'pages';
    }

    /** Emits inverse SyncTeX for the position selected through the context menu. */
    inverseSyncTexFromContextMenu(): boolean {
        const panel = this.activePanel;
        if (!panel?.view.active) {
            return false;
        }

        const pending = panel.pendingSyncTexContextMenu;
        if (!pending) {
            return false;
        }
        panel.pendingSyncTexContextMenu = undefined;
        if (this.getSyncTexMode(panel.document.uri) !== 'rightclick') {
            return false;
        }
        this.inverseSyncTexEmitter.fire(pending);
        return true;
    }

    /** Returns the configured inverse SyncTeX trigger mode. */
    private getSyncTexMode(documentUri: vscode.Uri): SyncTexMode {
        const value = vscode.workspace
            .getConfiguration('academicPdfViewer', documentUri)
            .get<string>('tex.synctex', 'doubleclick');
        return value === 'off' || value === 'rightclick' ? value : 'doubleclick';
    }

    private findSyncTexPanel(pdfUri: string): PdfPanel | undefined {
        let canonicalUri: string;
        try {
            canonicalUri = vscode.Uri.parse(pdfUri, true).toString();
        } catch {
            return undefined;
        }
        if (canonicalUri !== pdfUri) {
            return undefined;
        }

        const matches = [...this.panels].filter(panel => panel.document.uri.toString() === canonicalUri);
        const recent = this.activePanel && matches.includes(this.activePanel) ? this.activePanel : undefined;
        return matches.find(panel => panel.view.active)
            ?? (recent?.view.visible ? recent : matches.find(panel => panel.view.visible))
            ?? recent ?? matches[0];
    }
}

function describeDiffRevision(uri: vscode.Uri, role: 'original' | 'modified'): string {
    const roleLabel = role === 'original' ? 'Original' : 'Modified';
    if (uri.scheme === 'file') {
        return role === 'modified' ? 'Working Tree' : roleLabel;
    }
    if (uri.scheme !== 'git') {
        return roleLabel;
    }

    try {
        const query = JSON.parse(uri.query) as Record<string, unknown>;
        if (query.ref === '~' || query.ref === '') {
            return 'Index';
        }
        if (typeof query.ref === 'string' && query.ref.length > 0) {
            return query.ref.length > 24 ? query.ref.slice(0, 12) : query.ref;
        }
    } catch {
        // Fall back to the semantic role when VS Code changes its Git URI shape.
    }
    return roleLabel;
}
