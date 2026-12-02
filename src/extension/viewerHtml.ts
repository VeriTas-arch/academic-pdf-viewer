import { readFileSync } from 'node:fs';
import * as vscode from 'vscode';

import type { ReaderOptions } from '../shared/protocol';

const VIEWER_HTML_RELATIVE_PATH = ['assets', 'pdfviewer', 'lib', 'web', 'viewer.html'];

export function readViewerHtml(context: vscode.ExtensionContext): string {
    const viewerPath = context.asAbsolutePath(VIEWER_HTML_RELATIVE_PATH.join('/'));
    let html = readFileSync(viewerPath, 'utf8');
    if (!html.includes('<title>PDF.js viewer</title>')) {
        throw new Error('Unsupported PDF.js viewer.html: missing title marker.');
    }
    const cspPattern = /\s*<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>\s*/i;
    if (!cspPattern.test(html)) {
        throw new Error('Unsupported PDF.js viewer.html: missing Content-Security-Policy marker.');
    }
    html = html.replace(cspPattern, '\n');

    const markers = [
        '<link rel="resource" type="application/l10n" href="locale/locale.json" />',
        '<script src="../build/pdf.mjs" type="module"></script>',
        '<link rel="stylesheet" href="viewer.css" />',
        '<script src="viewer.mjs" type="module"></script>',
    ];
    for (const marker of markers) {
        if (!html.includes(marker)) {
            throw new Error(`Unsupported PDF.js viewer.html: missing marker ${marker}`);
        }
        html = html.replace(marker, '');
    }
    return html;
}

export function renderViewerHtml(
    viewerHtml: string,
    extensionUri: vscode.Uri,
    webview: vscode.Webview,
    options: ReaderOptions,
): string {
    const assetUri = (path: string): string => webview.asWebviewUri(
        vscode.Uri.joinPath(extensionUri, 'assets', path),
    ).toString();
    const libUri = (path: string): string => assetUri(`pdfviewer/lib/${path}`);
    const settings = {
        ...options,
        language: vscode.env.language,
        cMapUrl: `${libUri('web/cmaps')}/`,
        iccUrl: `${libUri('web/iccs')}/`,
        imageResourcesPath: `${libUri('web/images')}/`,
        standardFontDataUrl: `${libUri('web/standard_fonts')}/`,
        wasmUrl: `${libUri('web/wasm')}/`,
        workerSrc: libUri('build/pdf.worker.mjs'),
    };
    const config = escapeHtmlAttribute(JSON.stringify(settings));
    const attributeUri = (path: string) => escapeHtmlAttribute(assetUri(path));
    const links = (rel: 'stylesheet' | 'modulepreload', ...paths: string[]) =>
        paths.map(path => `<link rel="${rel}" href="${attributeUri(path)}">`).join('\n');
    const modules = [
        'academic/pdfViewerBootstrap.js', 'academic/reader.js',
        'pdfviewer/lib/build/pdf.mjs', 'pdfviewer/lib/web/viewer.mjs',
        'academic/textSelection.mjs', 'academic/citationPreview.js',
    ];
    if (options.diffRole) {
        modules.push('academic/pdfDiff.js');
    }

    // The webview reads the bundled worker into a blob URL before PDF.js
    // starts it, because workers cannot directly load webview resources.
    const injectedHead = `
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; connect-src ${webview.cspSource}; script-src 'wasm-unsafe-eval' blob: ${webview.cspSource}; style-src 'unsafe-inline' ${webview.cspSource}; img-src blob: data: ${webview.cspSource}; media-src blob:; font-src data: ${webview.cspSource}; worker-src blob: ${webview.cspSource}; form-action 'none';">
<meta id="pdf-preview-config" data-config="${config}">
<link rel="resource" type="application/l10n" href="${attributeUri('pdfviewer/lib/web/locale/locale.json')}">
${links('stylesheet', 'pdfviewer/lib/web/viewer.css', 'pdfviewer/lib/pdf.css', 'academic/reader.css', 'academic/citationPreview.css')}
${links('modulepreload', 'shared/protocol.js', 'academic/extensionMessages.js', 'academic/pdfRangeTransport.js')}
<script src="${attributeUri('academic/pdfjsAdapter.js')}"></script>
${modules.map(path => `<script src="${attributeUri(path)}" type="module"></script>`).join('\n')}`;

    return viewerHtml
        .replace('<title>PDF.js viewer</title>', `${injectedHead}\n<title>Academic PDF Viewer</title>`)
        .trim();
}

function escapeHtmlAttribute(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}
