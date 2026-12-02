import * as path from 'node:path';

import * as vscode from 'vscode';

import type { AcademicPdfViewerApi } from '../extension';
import type { SyncTexInverseEvent } from '../shared/protocol';
import {
    querySyncTexForward,
    querySyncTexInverse,
    resolveSourceColumn,
    runSyncTexProcess,
    syncTexTextHint,
    type SyncTexRunner,
} from './synctexCli';

export const SYNCTEX_FORWARD_FROM_CURSOR_COMMAND = 'academicPdfViewer.tex.synctexForwardFromCursor';

class LatestSyncTexRequest {
    private controller?: AbortController;

    begin(): AbortSignal {
        this.controller?.abort();
        this.controller = new AbortController();
        return this.controller.signal;
    }

    cancel(): void {
        this.controller?.abort();
        this.controller = undefined;
    }
}

/** Registers the optional local SyncTeX command-line bridge. */
export function registerSyncTexCliBridge(
    context: vscode.ExtensionContext,
    viewer: AcademicPdfViewerApi['tex'],
    viewType: string,
    processRunner: SyncTexRunner = runSyncTexProcess,
): void {
    const output = vscode.window.createOutputChannel('Academic PDF Viewer SyncTeX');
    const forwardRequests = new LatestSyncTexRequest();
    const inverseRequests = new LatestSyncTexRequest();
    const cancelRequests = (): void => {
        forwardRequests.cancel();
        inverseRequests.cancel();
    };
    let disposed = false;
    const runner: SyncTexRunner = async request => {
        output.appendLine([request.executable, ...request.args].map(argument => JSON.stringify(argument)).join(' '));
        const result = await processRunner(request);
        if (!disposed && !request.signal?.aborted) {
            appendProcessOutput(output, result.stdout);
            appendProcessOutput(output, result.stderr);
        }
        return result;
    };

    const reportError = (error: unknown): void => {
        const detail = error instanceof Error ? error.message : String(error);
        output.appendLine(`Error: ${detail}`);
        output.show(true);
        void vscode.window.showErrorMessage(`SyncTeX: ${detail}`);
    };

    context.subscriptions.push(
        {
            dispose: () => {
                disposed = true;
                cancelRequests();
            },
        },
        output,
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('academicPdfViewer.tex.bridge')) {
                cancelRequests();
            }
        }),
        vscode.commands.registerCommand(SYNCTEX_FORWARD_FROM_CURSOR_COMMAND, async () => {
            if (disposed) {
                return false;
            }
            const signal = forwardRequests.begin();
            try {
                return await forwardFromCursor(viewer, viewType, runner, output, signal);
            } catch (error) {
                if (!signal.aborted) {
                    reportError(error);
                }
                return false;
            }
        }),
        viewer.onDidRequestInverseSyncTex(event => {
            if (disposed) {
                return;
            }
            try {
                const pdfUri = vscode.Uri.parse(event.pdfUri, true);
                const configuration = enabledBridgeConfiguration(pdfUri);
                if (!configuration) {
                    return;
                }
                const signal = inverseRequests.begin();
                void inverseToSource(event, pdfUri, configuration, runner, output, signal).catch(error => {
                    if (!signal.aborted) {
                        reportError(error);
                    }
                });
            } catch (error) {
                reportError(error);
            }
        }),
    );
}

async function forwardFromCursor(
    viewer: AcademicPdfViewerApi['tex'],
    viewType: string,
    runner: SyncTexRunner,
    output: vscode.OutputChannel,
    signal: AbortSignal,
): Promise<boolean> {
    const editor = vscode.window.activeTextEditor;
    if (!editor
        || editor.document.uri.scheme !== 'file'
        || path.extname(editor.document.uri.fsPath).toLowerCase() !== '.tex') {
        throw new Error('Open a local .tex file and place the caret at the forward-search target.');
    }
    const sourceUri = editor.document.uri;
    const configuration = enabledBridgeConfiguration(sourceUri);
    if (!configuration) {
        throw new Error('Enable academicPdfViewer.tex.bridge.enabled to use the built-in SyncTeX bridge.');
    }
    ensureTrustedWorkspace();

    const sourcePath = sourceUri.fsPath;
    const pdfPath = resolvePdfPath(sourceUri, configuration.get<string>('tex.bridge.pdfPath', '').trim());
    const executable = syncTexExecutable(configuration);
    const pdfUri = vscode.Uri.file(pdfPath);
    const position = editor.selection.active;
    const pdfStat = await vscode.workspace.fs.stat(pdfUri);
    if ((pdfStat.type & vscode.FileType.File) === 0) {
        throw new Error(`The configured SyncTeX PDF is not a file: ${pdfPath}`);
    }
    if (signal.aborted) {
        return false;
    }

    const result = await querySyncTexForward(
        runner,
        executable,
        sourcePath,
        pdfPath,
        position.line + 1,
        position.character + 1,
        signal,
    );
    if (signal.aborted) {
        return false;
    }
    await vscode.commands.executeCommand(
        'vscode.openWith',
        pdfUri,
        viewType,
        vscode.ViewColumn.Beside,
    );
    if (signal.aborted) {
        return false;
    }
    const accepted = viewer.synctexForward({
        type: 'synctex.forward',
        pdfUri: pdfUri.toString(),
        ...result,
    });
    output.appendLine(`Forward request accepted: ${accepted}`);
    if (!accepted) {
        throw new Error('Academic PDF Viewer did not accept the forward request.');
    }
    return true;
}

async function inverseToSource(
    event: SyncTexInverseEvent,
    pdfUri: vscode.Uri,
    configuration: vscode.WorkspaceConfiguration,
    runner: SyncTexRunner,
    output: vscode.OutputChannel,
    signal: AbortSignal,
): Promise<void> {
    ensureTrustedWorkspace();
    if (pdfUri.scheme !== 'file') {
        throw new Error(`The built-in SyncTeX bridge only supports local file URIs, not ${pdfUri.scheme}: URIs.`);
    }

    const textHint = syncTexTextHint(event.context, event.offset);
    const result = await querySyncTexInverse(
        runner,
        syncTexExecutable(configuration),
        pdfUri.fsPath,
        event.pageNumber,
        event.x,
        event.y,
        textHint,
        signal,
    );
    if (signal.aborted) {
        return;
    }
    const sourcePath = path.isAbsolute(result.input)
        ? result.input
        : path.resolve(path.dirname(pdfUri.fsPath), result.input);
    const sourceDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(sourcePath));
    if (signal.aborted) {
        return;
    }
    if (result.line > sourceDocument.lineCount) {
        throw new Error(`SyncTeX returned source line ${result.line}, but the file has only ${sourceDocument.lineCount} lines.`);
    }

    const sourceLine = sourceDocument.lineAt(result.line - 1);
    const resolution = resolveSourceColumn(result.column, sourceLine.text, textHint);
    const target = resolution.column === undefined
        ? sourceLine.range
        : new vscode.Range(
            new vscode.Position(result.line - 1, resolution.column),
            new vscode.Position(result.line - 1, resolution.column),
        );
    output.appendLine(
        resolution.method === 'line'
            ? `No unique source column was available for line ${result.line}; selecting the line.`
            : `Resolved source line ${result.line}, column ${resolution.column! + 1} (${resolution.method}).`,
    );
    const sourceEditor = await vscode.window.showTextDocument(sourceDocument, {
        viewColumn: vscode.ViewColumn.One,
    });
    if (signal.aborted) {
        return;
    }
    sourceEditor.selection = new vscode.Selection(target.start, target.end);
    sourceEditor.revealRange(target, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function enabledBridgeConfiguration(resource: vscode.Uri): vscode.WorkspaceConfiguration | undefined {
    const configuration = vscode.workspace.getConfiguration('academicPdfViewer', resource);
    return configuration.get<boolean>('tex.bridge.enabled', false) ? configuration : undefined;
}

function syncTexExecutable(configuration: vscode.WorkspaceConfiguration): string {
    return configuration.get<string>('tex.bridge.executable', 'synctex').trim() || 'synctex';
}

function resolvePdfPath(sourceUri: vscode.Uri, configuredPath: string): string {
    const sourcePath = sourceUri.fsPath;
    if (!configuredPath) {
        return sourcePath.slice(0, -path.extname(sourcePath).length) + '.pdf';
    }
    if (path.isAbsolute(configuredPath)) {
        return path.normalize(configuredPath);
    }
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(sourceUri);
    if (!workspaceFolder || workspaceFolder.uri.scheme !== 'file') {
        throw new Error('A relative SyncTeX PDF path requires a local workspace folder.');
    }
    return path.resolve(workspaceFolder.uri.fsPath, configuredPath);
}

function ensureTrustedWorkspace(): void {
    if (!vscode.workspace.isTrusted) {
        throw new Error('Trust this workspace before running the built-in SyncTeX bridge.');
    }
}

function appendProcessOutput(output: vscode.OutputChannel, text: string): void {
    if (text) {
        output.append(text.endsWith('\n') ? text : `${text}\n`);
    }
}
