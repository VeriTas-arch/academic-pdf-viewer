const assert = require('node:assert/strict');
const vscode = require('vscode');

async function waitFor(predicate, description) {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${description}.`);
}

async function run() {
    const extension = vscode.extensions.getExtension('ovolab-veritas.academic-pdf-viewer');
    assert(extension, 'The PDF viewer extension was not loaded.');
    const api = await extension.activate();
    const proposed = extension.packageJSON.enabledApiProposals?.includes('customEditorDiffs') ?? false;
    const commands = await vscode.commands.getCommands(true);
    assert(commands.includes('academicPdfViewer.copyAsParagraph'));
    for (const command of ['goToPage', 'goToSection', 'findNext', 'findPrevious', 'zoomIn', 'zoomOut', 'selectZoom', 'centerHorizontally']) {
        assert(commands.includes('academicPdfViewer.' + command));
    }
    const { keybindings, menus, commands: contributions } = extension.packageJSON.contributes;
    const center = 'academicPdfViewer.centerHorizontally';
    assert.equal(keybindings.find(binding => binding.command === center)?.key, 'alt+home');
    assert.equal(contributions.find(item => item.command === center)?.icon, '$(layout-centered)');
    const centerButton = menus['editor/title'].find(item => item.command === center);
    assert.equal(centerButton?.when, 'activeCustomEditorId == academicPdfViewer.pdf');
    assert.match(centerButton.group, /^navigation@/);
    assert.equal(vscode.workspace.getConfiguration('academicPdfViewer').inspect('experimental.autoReload')?.defaultValue, false);
    assert.equal(vscode.workspace.getConfiguration('academicPdfViewer').inspect('copy.mode')?.defaultValue, 'paragraph');
    assert.equal(commands.includes('academicPdfViewer.toggleDiffHighlights'), proposed);

    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert(workspace, 'The fixture workspace was not opened.');
    const original = vscode.Uri.joinPath(workspace, 'original.pdf');
    const modified = vscode.Uri.joinPath(workspace, 'modified.pdf');
    const viewType = extension.packageJSON.contributes.customEditors[0].viewType;
    const request = pdfUri => ({ type: 'synctex.forward', pdfUri: pdfUri.toString(), pageNumber: 1, x: 72, y: 72 });

    const builtInPreview = vscode.extensions.getExtension('vscode.pdf-preview');
    console.log(`VS Code ${vscode.version}, built-in PDF preview ${builtInPreview ? 'present' : 'absent'}`);
    const activeEditor = () => {
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        return input instanceof vscode.TabInputCustom ? input.viewType : undefined;
    };
    await vscode.commands.executeCommand('vscode.open', original);
    await waitFor(() => activeEditor() === viewType, 'Academic PDF Viewer as the default PDF editor');
    assert.equal(await vscode.commands.executeCommand('academicPdfViewer.tex.synctexForward', request(original)), true);
    await vscode.commands.executeCommand('academicPdfViewer.reload');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !api.tex.synctexForward(request(original)), 'the PDF editor to close');

    if (builtInPreview) {
        await vscode.commands.executeCommand('vscode.openWith', modified, 'vscode.pdfPreview');
        await waitFor(() => activeEditor() === 'vscode.pdfPreview', 'the built-in PDF preview');
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }

    if (proposed) {
        await vscode.commands.executeCommand('vscode.diff', original, modified, 'PDF diff smoke');
        await waitFor(() => api.tex.synctexForward(request(original)) && api.tex.synctexForward(request(modified)),
            'both sides of the PDF diff');
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
}

module.exports = { run };
