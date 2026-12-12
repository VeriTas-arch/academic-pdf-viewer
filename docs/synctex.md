# SyncTeX integration

Use the [built-in bridge](#built-in-bridge) to jump between a local TeX source and its PDF. If a TeX extension already handles SyncTeX through the [extension API](#extension-api), leave the bridge disabled so only one handler opens the source.

## Built-in bridge

1. Open a trusted workspace with a local `.tex` file. Set `academicPdfViewer.tex.bridge.enabled` to `true` in the workspace settings.
2. Compile with SyncTeX enabled. For example, run `pdflatex -synctex=1 paper.tex` in the source directory. Keep `paper.pdf` and the matching `paper.synctex.gz` or `paper.synctex` from the same build.
3. Place the caret in the source and run **TeX: SyncTeX Forward Search** from the editor title bar, context menu or Command Palette. The PDF opens beside the source. You can assign a shortcut in Keyboard Shortcuts.
4. Double-click ordinary page text to return to the source. Avoid links and form controls. For a context menu, set `academicPdfViewer.tex.synctex` to `rightclick`, right-click the page and choose **PDF: SyncTeX Inverse Search**. The default is `doubleclick`. Choosing `off` disables only inverse search.

### Paths and troubleshooting

- **Wrong PDF.** Forward search looks for a sibling PDF with the source file's base name. To jump from `chapters/intro.tex` to your project's main PDF, set `academicPdfViewer.tex.bridge.pdfPath` to `build/paper.pdf`. Relative paths start at the workspace folder containing the source. Absolute paths also work. Inverse search resolves relative source paths returned by SyncTeX from the PDF directory.
- **Command fails.** Check **Academic PDF Viewer SyncTeX** in the Output panel. The bridge runs `synctex` from `PATH` by default. Set `academicPdfViewer.tex.bridge.executable` to an executable name or path without arguments. The bridge expects the MiKTeX `synctex.exe` protocol for `view` and `edit`. ConTeXt's `mtxrun --script synctex` needs a separate integration.
- **Only a line is selected.** MiKTeX can return the same PDF line box for several source columns. For inverse search, the bridge uses the reported one-based column if it falls within the line. Otherwise it looks for a unique match for the PDF text hint on that line. Without a unique match, it selects the whole line.

## Extension API

The API works with the bridge disabled. Your extension runs SyncTeX and resolves project paths. Call `connectViewer` once from your extension's `activate` function with its context and your inverse-search handler. Keep the returned `tex` object for your source editor command.

```ts
import * as vscode from 'vscode';

interface SyncTexForwardRequest {
    type: 'synctex.forward';
    pdfUri: string;
    pageNumber: number;
    x: number;
    y: number;
    targetBox?: {
        x: number;
        y: number;
        width: number;
        height: number;
    };
}

interface SyncTexInverseEvent extends Omit<SyncTexForwardRequest, 'type' | 'targetBox'> {
    type: 'synctex.inverse';
    trigger: 'doubleClick' | 'rightClick';
    context?: string;
    offset?: number;
}

interface AcademicPdfViewerApi {
    readonly tex: {
        readonly onDidRequestInverseSyncTex: vscode.Event<SyncTexInverseEvent>;
        synctexForward(request: SyncTexForwardRequest): boolean;
    };
}

export async function connectViewer(
    context: vscode.ExtensionContext,
    onInverse: (event: SyncTexInverseEvent) => void,
) {
    const extension = vscode.extensions.getExtension<AcademicPdfViewerApi>(
        'ovolab-veritas.academic-pdf-viewer',
    );
    if (!extension) {
        throw new Error('Install Academic PDF Viewer to use SyncTeX.');
    }
    const { tex } = await extension.activate();
    context.subscriptions.push(tex.onDidRequestInverseSyncTex(onInverse));
    return tex;
}

export async function showPosition(
    tex: AcademicPdfViewerApi['tex'],
    pdfUri: vscode.Uri,
    position: Omit<SyncTexForwardRequest, 'type' | 'pdfUri'>,
) {
    await vscode.commands.executeCommand(
        'vscode.openWith', pdfUri, 'academicPdfViewer.pdf', vscode.ViewColumn.Beside,
    );
    return tex.synctexForward({
        ...position,
        type: 'synctex.forward',
        pdfUri: pdfUri.toString(),
    });
}
```

For a target on page 3, call `await showPosition(tex, pdfUri, { pageNumber: 3, x: 144, y: 216 })`. You can also pass the complete request to `await vscode.commands.executeCommand<boolean>('academicPdfViewer.tex.synctexForward', request)`. Both calls return the same boolean.

### Request and event fields

- **Document.** Use `pdfUri.toString()` with the scheme, query and fragment intact. A result of `true` means the open document queued the request. The latest pending request wins. Rendering can still fail, for example if the page is out of range. A result of `false` means the request was invalid or no matching document was open.
- **Position.** Count physical pages from 1. Measure `x` rightward and `y` downward from the top-left corner of the unrotated PDF.js `viewBox`, in points (72 per inch). The viewer accounts for the PDF's user unit, rotation and zoom. An optional `targetBox` uses the same origin and units, with positive width and height. The viewer briefly highlights this box or marks the point if the box is absent.
- **Inverse text hint.** With a reliable text-layer hit, the event includes both `context` (up to 256 UTF-16 code units) and `offset` (a zero-based caret position from 0 through `context.length`). Otherwise both fields are absent. Keep inverse search enabled to receive these events.

[Reader settings](./user-guide.md#settings) · [Back to README](../README.md)
