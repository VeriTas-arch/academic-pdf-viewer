import * as vscode from 'vscode';

import {
    DEFAULT_LINK_PREVIEW_RESOLUTION_SCALE,
    isLinkPreviewTrigger,
    isSidebarView,
    isWebviewToExtensionMessage,
    normalizeLinkPreviewResolutionScale,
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
import { openPdfRangeFile, preparePdfData, readPdfData, throwIfCancellationRequested } from './pdfDataSource';
import { DiffPairSession } from './pdfDiffSession';
import { PdfDocument } from './pdfDocument';
import { PdfPanel } from './pdfPanel';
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
                return false;
            }
            const needsBuffer = readers().some(panel => panel.view.visible && panel.loadId !== undefined && !panel.usesRangeReads(source.size));
            const data = needsBuffer ? await readPdfData(uri, undefined, source) : undefined;
            if (!await hasPdfEndMarker(uri, source.size, data) || generation !== revision) {
                return false;
            }
            const visible = readers().filter(panel => panel.view.visible && panel.loadId !== undefined);
            document.replaceBuffer({ source, data });
            const loadId = this.beginDocumentLoad(visible);
            await Promise.all(visible.map(panel => panel.postDocument(loadId, true)));
            this.updateZoomStatus();
            return true;
        };
        const queueRefresh = (revision: number, retries = 2) => {
            timer = setTimeout(async () => {
                try {
                    if (await refresh(revision)) {
                        return;
                    }
                } catch (error) {
                    if (revision === generation && !retries) {
                        console.warn('Could not automatically reload PDF.', error);
                    }
                }
                // A compiler may pause mid-write without another file event on completion.
                if (revision === generation && retries > 0) {
                    queueRefresh(revision, retries - 1);
                }
            }, 300);
        };
        const schedule = (changed: vscode.Uri) => {
            if (changed.toString() === uri.toString()) {
                clearTimeout(timer);
                queueRefresh(++generation);
            }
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

    private shouldActivatePanel({ view, diff }: PdfPanel): boolean {
        // Source Control can show a comparison while keeping keyboard focus outside both webviews.
        return view.active || (diff !== undefined && diff !== this.activePanel?.diff && view.visible
            && view.viewColumn === vscode.window.tabGroups.activeTabGroup.viewColumn);
    }

    private attachPanel(panel: PdfPanel): void {
        const { view, document } = panel;
        this.panels.add(panel);
        if (!this.activePanel || this.shouldActivatePanel(panel)) {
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
                if (this.shouldActivatePanel(panel)) {
                    this.setActivePanel(panel);
                } else {
                    panel.pendingSyncTexContextMenu = undefined;
                    this.updateZoomStatus();
                }
                if (!view.visible) {
                    panel.hide();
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
        const original = new PdfPanel(panels.original, documents.original, originalData);
        const modified = new PdfPanel(panels.modified, documents.modified, modifiedData);
        original.diff = modified.diff = new DiffPairSession(original, modified, () => {
            this.refreshDiffContext();
            this.updateZoomStatus();
        });
        this.attachPanels([original, modified], token);
        this.refreshDiffContext();
    }

    async setDiffHighlights(enabled?: boolean): Promise<boolean | undefined> {
        return this.activePanel?.diff?.setHighlights(enabled);
    }

    navigateDiffChange(direction: DiffNavigationDirection): boolean {
        const panel = this.activePanel;
        return panel?.diff?.navigate(panel, direction) ?? false;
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
        const previous = this.navigationKeyLocks.get(direction);
        clearTimeout(previous);
        this.navigationKeyLocks.set(direction, setTimeout(() => {
            this.navigationKeyLocks.delete(direction);
        }, PdfEditorProvider.navigationKeyFallbackReleaseMs));
        if (!previous) {
            this.readingPanel?.notify({ type: direction === 'back' ? 'navigation.back' : 'navigation.forward' });
        }
    }

    copyAsParagraph(): void {
        const panel = this.readingPanel;
        if (panel?.view.visible && panel.readyLoadId) {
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
        const loadId = panel.loadId;
        const options: { label: string; zoom: ReaderZoom }[] = [
            { label: 'Automatic', zoom: 'auto' }, { label: 'Page Width', zoom: 'page-width' },
            { label: 'Page Fit', zoom: 'page-fit' },
            ...[50, 75, 100, 125, 150, 200, 300, 400].map(percent => ({ label: `${percent}%`, zoom: percent / 100 })),
        ];
        const selected = await vscode.window.showQuickPick(options, { placeHolder: 'Select PDF zoom' });
        if (selected && this.readingPanel === panel && panel.view.visible && panel.loadId === loadId) {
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
        // The first webview request starts the load once its listener is installed.
        if (reloadPanels.some(view => view.view.visible && view.loadId === undefined)) {
            return;
        }
        if (!session) {
            this.fileWatches.get(panel.document)?.cancelPending();
        }
        const cancellation = new vscode.CancellationTokenSource();
        const loadId = this.beginDocumentLoad(reloadPanels, cancellation);

        try {
            const prepared = await Promise.all(reloadPanels.map(async ({ document }) => ({
                document, source: await preparePdfData(document.uri, cancellation.token),
            })));
            throwIfCancellationRequested(cancellation.token);
            if (session) {
                assertPdfDiffPairSize(prepared[0].source.size, prepared[1].source.size);
            } else if (panel.usesRangeReads(prepared[0].source.size)) {
                await panel.postDocument(loadId, true, { size: prepared[0].source.size });
                return;
            }
            const loaded = await Promise.all(prepared.map(async view => ({
                ...view, data: await readPdfData(view.document.uri, cancellation.token, view.source),
            })));
            throwIfCancellationRequested(cancellation.token);
            if (session) {
                assertPdfDiffPairSize(loaded[0].data.byteLength, loaded[1].data.byteLength);
            }
            for (const entry of loaded) {
                entry.document.replaceBuffer(entry);
            }
            if (session) {
                await session.reload(loadId, loaded[0].data, loaded[1].data);
            } else {
                await panel.postDocument(loadId, true);
            }
        } catch (error) {
            for (const view of reloadPanels) {
                view.resumePostedDocument(loadId);
            }
            if (!cancellation.token.isCancellationRequested) {
                const detail = error instanceof Error ? error.message : String(error);
                void vscode.window.showErrorMessage(`Unable to reload PDF: ${detail}`);
            }
        } finally {
            this.updateZoomStatus();
            cancellation.cancel();
            for (const reloadPanel of reloadPanels) {
                reloadPanel.finishReload(cancellation);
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
            if (panel.loadId === message.loadId) {
                panel.scale = message.scale;
                if (panel === this.readingPanel) {
                    this.updateZoomStatus();
                }
            }
        } else if (message.type === 'webview.ready' || message.type === 'webview.requestDocument') {
            if (!panel.view.visible) {
                return;
            }
            if (message.type === 'webview.ready') {
                // Switching groups can recreate a diff webview without ever hiding its panel.
                if (panel.diff && panel.readyLoadId !== undefined) {
                    panel.hide();
                }
                panel.notify(this.getNavigationConfiguration());
                panel.notify(this.getLinkPreviewConfiguration(document.uri));
                panel.notify({ type: 'sidebar.configure', defaultSidebar: this.getDefaultSidebar() });
                panel.notify({ type: 'selection.configure', copyMode: this.getCopyMode() });
                panel.notify({ type: 'synctex.configure', mode: this.getSyncTexMode(document.uri) });
                panel.markReady();
            } else if (panel.diff) {
                return;
            }
            if (panel.loadId !== undefined) {
                return;
            }
            if (!panel.diff && panel.view.active) {
                // Reopen Editor With can leave focus on the workbench. Hand it back before sending the PDF.
                panel.view.reveal(panel.view.viewColumn, false);
            }
            const loadId = this.beginDocumentLoad([panel]);
            void panel.postDocument(loadId, false).then(
                () => {
                    if (panel.readyLoadId === loadId) {
                        void panel.diff?.restoreHighlights().catch(error => {
                            console.error('Could not restore PDF diff highlights.', error);
                        });
                    }
                },
                error => {
                    if (panel.loadId === loadId) {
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
            if (pending?.requestId === message.requestId && pending.postedLoadId === message.loadId) {
                panel.pendingSyncTexForward = undefined;
            }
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
        } else if (message.type === 'navigation.keyUp') {
            clearTimeout(this.navigationKeyLocks.get(message.direction));
            this.navigationKeyLocks.delete(message.direction);
        } else if (message.type === 'workbench.openFile' || message.type === 'workbench.quickOpen'
            || message.type === 'workbench.showCommands') {
            const command = workbenchCommands[message.type];
            void vscode.commands.executeCommand(command).then(undefined, error => {
                console.error(`Could not run ${command}.`, error);
            });
        } else {
            panel.diff?.receive(panel, message);
        }
    }

    private detachPanel(panel: PdfPanel): void {
        if (!this.panels.delete(panel)) {
            return;
        }
        panel.diff?.detach(panel);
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

    private beginDocumentLoad(panels: PdfPanel[], cancellation?: vscode.CancellationTokenSource): number {
        const loadId = this.nextDocumentLoadId++;
        for (const panel of panels) {
            panel.beginLoad(loadId, cancellation);
        }
        return loadId;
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

// Only automatic updates need this guard. Explicit opens can still use PDF.js recovery.
async function hasPdfEndMarker(uri: vscode.Uri, size: number, data?: Uint8Array): Promise<boolean> {
    const length = Math.min(size, 1024);
    if (data) {
        return data.byteLength === size && Buffer.from(data.subarray(-length)).includes('%%EOF');
    }
    if (uri.scheme !== 'file') {
        // A hidden virtual document is read lazily when its editor becomes visible.
        return true;
    }
    const file = await openPdfRangeFile(uri);
    try {
        return file.size === size && Buffer.from(await file.read(size - length, length)).includes('%%EOF');
    } finally {
        await file.close();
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
