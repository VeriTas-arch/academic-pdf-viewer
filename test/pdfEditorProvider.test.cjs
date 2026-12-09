const assert = require('node:assert/strict');
const test = require('node:test');
const { loadSource, EventEmitter, CancellationError, CancellationTokenSource } = require('./helpers/extensionSource.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));
async function fixture(t, reader, { rangeFile, size = rangeFile?.size ?? 1, diff = false } = {}) {
    const errors = [];
    const clipboardWrites = [];
    const settings = {};
    const documentSettings = new Map();
    const watches = [];
    const vscode = {
        EventEmitter, CancellationError, CancellationTokenSource,
        env: { clipboard: { writeText: async text => { clipboardWrites.push(text); } } },
        RelativePattern: class {},
        workspace: { createFileSystemWatcher() {
            const change = new EventEmitter(), create = new EventEmitter();
            const watch = { change, create, onDidChange: change.event, onDidCreate: create.event,
                dispose() { change.dispose(); create.dispose(); } };
            watches.push(watch);
            return watch;
        }, getConfiguration: (_section, uri) => ({
            get: (key, fallback) => documentSettings.get(uri?.fsPath)?.[key] ?? settings[key] ?? fallback,
        }) },
        commands: { executeCommand: async () => undefined },
        StatusBarAlignment: { Right: 2 },
        window: {
            createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
            showErrorMessage: message => errors.push(message),
        },
        Uri: { joinPath: () => ({}) },
    };
    const context = { subscriptions: [], extensionUri: {} };
    if (rangeFile) {
        vscode.env.remoteName = 'ssh-remote';
        vscode.ExtensionKind = { Workspace: 2 };
        vscode.workspace.fs = { stat: async () => ({ size: rangeFile.size }) };
        context.extension = { extensionKind: 2 };
    }
    const { PdfEditorProvider } = loadSource('extension/pdfEditorProvider.ts', vscode, {
        './viewerHtml': { readViewerHtml: () => '', renderViewerHtml: (_html, _uri, _view, options) => JSON.stringify(options) },
        './pdfDataSource': {
            throwIfCancellationRequested: loadSource('extension/pdfDataSource.ts', vscode).throwIfCancellationRequested,
            preparePdfData: async uri => ({ size, filename: uri.fsPath }),
            readPdfData: reader,
            openPdfRangeFile: async () => rangeFile,
        },
    });
    const provider = new PdfEditorProvider(context, diff);
    const token = { isCancellationRequested: false };
    t.after(() => { for (const item of context.subscriptions) item.dispose(); });
    async function createView(name, uncached = false) {
        const messages = [];
        const received = new EventEmitter();
        const disposed = new EventEmitter();
        const viewState = new EventEmitter();
        const uri = { scheme: 'file', fsPath: name, toString: () => `file:///${name}` };
        const document = await provider.openCustomDocument(uri, {}, token);
        if (!rangeFile && !uncached) document.data = new Uint8Array([1]);
        const panel = {
            active: true, visible: true,
            viewColumn: 2, reveal: t.mock.fn(),
            onDidDispose: disposed.event,
            onDidChangeViewState: viewState.event,
            webview: {
                onDidReceiveMessage: received.event,
                postMessage: async message => { messages.push(message); return true; },
            },
        };
        return {
            panel, document, messages, received, dispose: () => disposed.fire(),
            async ready() {
                received.fire({ type: 'webview.requestDocument' });
                received.fire({ type: 'webview.ready' });
                await tick();
                this.loadId = messages.findLast(m => m.type === 'document.load' || m.type === 'document.loadRange')?.loadId;
                if (!rangeFile && !uncached) messages.length = 0;
            },
            hide: () => { panel.visible = false; panel.active = false; viewState.fire({ webviewPanel: panel }); },
            show: () => { panel.visible = true; panel.active = true; viewState.fire({ webviewPanel: panel }); },
        };
    }
    async function open(name, uncached) {
        const view = await createView(name, uncached);
        provider.resolveCustomEditor(view.document, view.panel, token);
        await view.ready();
        return view;
    }
    if (diff) {
        const first = await createView('paper.pdf');
        const modified = await createView('modified.pdf');
        await provider.resolveCustomEditorSideBySideDiff(
            { original: first.document, modified: modified.document },
            { original: first.panel, modified: modified.panel }, token,
        );
        await Promise.all([first.ready(), modified.ready()]);
        return { provider, first, modified, errors };
    }
    const changed = (...settings) => provider.refreshConfiguration({
        affectsConfiguration: section => settings.some(key => {
            const name = `academicPdfViewer.${key}`;
            return section === name || name.startsWith(section + '.') || section.startsWith(name + '.');
        }),
    });
    return { provider, first: await open('paper.pdf'), open, errors, clipboardWrites, settings, documentSettings, changed, watches, createView, token };
}
test('only a foreground reader takes keyboard focus in its own group before the first document load', async t => {
    const f = await fixture(t);
    const reveal = f.first.panel.reveal.mock;
    assert.deepEqual(reveal.calls.map(call => call.arguments), [[2, false]]);
    await f.first.ready();
    assert.equal(reveal.callCount(), 1);
    f.first.hide();
    f.first.show();
    f.first.received.fire({ type: 'webview.requestDocument' });
    assert.equal(reveal.callCount(), 2);
    f.first.received.fire({ type: 'webview.ready' });
    assert.equal(reveal.callCount(), 2);
    const background = await f.createView('background.pdf');
    background.panel.active = false;
    f.provider.resolveCustomEditor(background.document, background.panel, f.token);
    await background.ready();
    assert.equal(background.panel.reveal.mock.callCount(), 0);
    const diff = await fixture(t, undefined, { diff: true });
    for (const side of [diff.first, diff.modified]) assert.equal(side.panel.reveal.mock.callCount(), 0);
});
test('file changes reload ordinary splits together and leave shared diff revisions pinned', async t => {
    let reads = 0;
    const f = await fixture(t, async () => new Uint8Array([++reads + 1]));
    const doc = f.first.document;
    const split = await f.createView('split');
    f.provider.resolveCustomEditor(doc, split.panel, f.token);
    await split.ready();
    const original = await f.createView('diff-original'), modified = await f.createView('diff-modified');
    await f.provider.resolveCustomEditorSideBySideDiff({ original: doc, modified: modified.document },
        { original: original.panel, modified: modified.panel }, f.token);
    await Promise.all([original.ready(), modified.ready()]);
    assert.equal(f.watches.length, 0);
    f.settings['experimental.autoReload'] = true;
    f.changed('experimental.autoReload');
    assert.equal(f.watches.length, 1);
    const [watch] = f.watches;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    watch.change.fire(modified.document.uri);
    t.mock.timers.tick(1000);
    await tick();
    assert.equal(reads, 0);
    watch.change.fire(doc.uri);
    watch.create.fire(doc.uri);
    t.mock.timers.tick(1000);
    await tick();
    assert.equal(reads, 1);
    for (const view of [f.first, split]) {
        assert.equal(view.messages.at(-1).preserveView, true);
        assert.deepEqual([...new Uint8Array(view.messages.at(-1).data)], [2]);
    }
    assert.deepEqual(original.messages, []);
    assert.deepEqual(modified.messages, []);
    await f.provider.setDiffHighlights(true);
    assert.deepEqual([...new Uint8Array(modified.messages.at(-1).originalData)], [1]);
    watch.change.fire(doc.uri);
    f.settings['experimental.autoReload'] = false;
    f.changed('experimental.autoReload');
    t.mock.timers.tick(1000);
    await tick();
    assert.equal(reads, 1);
    assert.equal(watch.change.listeners.size, 0);
});
function pendingReads() {
    const requests = [];
    const reader = (uri, token) => new Promise((resolve, reject) => {
        const listener = token.onCancellationRequested(() => reject(new CancellationError()));
        requests.push({ uri, token, resolve: data => { listener.dispose(); resolve(data); }, reject });
    });
    return { reader, requests };
}
test('open and restored PDF views receive the current copy mode', async t => {
    const f = await fixture(t);
    const second = await f.open('another.pdf');
    const paragraph = { type: 'selection.configure', copyMode: 'paragraph' };
    const original = { type: 'selection.configure', copyMode: 'original' };
    f.changed('copy.mode');
    assert.deepEqual(f.first.messages.at(-1), paragraph);
    second.hide();
    f.settings['copy.mode'] = 'original';
    f.changed('copy.mode');
    assert.deepEqual(f.first.messages.at(-1), original);
    second.messages.length = 0;
    second.show();
    second.received.fire({ type: 'webview.ready' });
    assert.deepEqual(second.messages.find(m => m.type === 'selection.configure'), original);
    delete f.settings['copy.mode'];
    f.changed('copy.mode');
    for (const panel of [f.first, second]) {
        assert.deepEqual(panel.messages.at(-1), paragraph);
    }
});

test('reader options keep document scope and update only affected controls', async t => {
    const f = await fixture(t);
    f.documentSettings.set('second.pdf', {
        'linkPreview.enabled': false, 'linkPreview.trigger': 'hover', 'linkPreview.resolutionScale': 9, 'tex.synctex': 'off',
    });
    f.settings['navigation.mouseButtonMapping'] = 'swapped';
    const second = await f.open('second.pdf');
    const initial = JSON.parse(second.panel.webview.html);
    assert.equal(initial.linkPreviewResolutionScale, 4);
    assert.equal(initial.linkPreviewEnabled, false);
    assert.equal(initial.linkPreviewTrigger, 'hover');
    assert.equal(initial.syncTexMode, 'off');
    assert.equal(initial.mouseButtonMapping, 'swapped');
    f.changed('linkPreview.enabled', 'tex.synctex', 'navigation.mouseButtonMapping');
    const expected = (enabled, trigger, resolutionScale, mode) => [
        { type: 'linkPreview.configure', enabled, trigger, resolutionScale },
        { type: 'navigation.configure', defaultAltShortcuts: true, mouseButtonsEnabled: true, mouseButtonMapping: 'swapped' },
        { type: 'synctex.configure', mode },
    ];
    assert.deepEqual(f.first.messages, expected(true, 'ctrl', 0, 'doubleclick'));
    assert.deepEqual(second.messages, expected(false, 'hover', 4, 'off'));
    f.settings['linkPreview.trigger'] = 'shift';
    f.changed('linkPreview.trigger');
    assert.deepEqual(f.first.messages.at(-1), { type: 'linkPreview.configure', enabled: true, trigger: 'shift', resolutionScale: 0 });
    second.messages.length = 0;
    f.changed('tex.bridge.enabled');
    assert.deepEqual(second.messages, []);
});

test('inverse SyncTeX uses the originating PDF and consumes the context-menu position once', async t => {
    const f = await fixture(t);
    const events = [];
    f.provider.onDidRequestInverseSyncTex(event => events.push(event));
    const point = { type: 'synctex.inverse', pageNumber: 2, x: 4, y: 7 };
    f.first.received.fire({ ...point, trigger: 'doubleClick', pdfUri: 'file:///other.pdf', extra: 1, context: 'word', offset: 2 });
    const pdfUri = f.first.document.uri.toString();
    assert.deepEqual(events, [{ ...point, pdfUri, trigger: 'doubleClick', context: 'word', offset: 2 }]);

    f.settings['tex.synctex'] = 'rightclick';
    f.changed('tex.synctex');
    f.first.received.fire({ ...point, trigger: 'rightClick' });
    assert.equal(events.length, 1);
    assert.equal(f.provider.inverseSyncTexFromContextMenu(), true);
    assert.deepEqual(events[1], { ...point, pdfUri, trigger: 'rightClick' });
    assert.equal(f.provider.inverseSyncTexFromContextMenu(), false);
    f.first.received.fire({ ...point, trigger: 'rightClick' });
    f.settings['tex.synctex'] = 'off';
    f.changed('tex.synctex');
    assert.equal(f.provider.inverseSyncTexFromContextMenu(), false);
    assert.equal(events.length, 2);
});

test('paragraph copy writes only the latest requested selection from its originating PDF', async t => {
    const f = await fixture(t);
    const second = await f.open('another.pdf');
    const reply = (view, requestId, text) => view.received.fire({ type: 'selection.paragraph', requestId, text });
    f.provider.copyAsParagraph();
    const old = second.messages.at(-1);
    assert.equal(old.type, 'selection.copyParagraph');
    f.provider.copyAsParagraph();
    const current = second.messages.at(-1);
    reply(f.first, current.requestId, 'wrong editor');
    reply(second, old.requestId, 'older selection');
    reply(second, current.requestId, 'Selected paragraph');
    reply(second, current.requestId, 'duplicate');
    f.provider.copyAsParagraph();
    reply(second, second.messages.at(-1).requestId, '');
    f.provider.copyAsParagraph();
    const beforeReload = second.messages.at(-1);
    await f.provider.reloadActive();
    reply(second, beforeReload.requestId, 'old document');
    assert.deepEqual(f.clipboardWrites, ['Selected paragraph']);
});

test('a failed initial PDF read is attempted once across both readiness messages', async t => {
    let reads = 0;
    const f = await fixture(t, async () => {
        reads++;
        throw new Error('Cannot read PDF');
    });
    const panel = await f.open('unreadable.pdf', true);
    assert.equal(reads, 1);
    assert.equal(panel.messages.filter(message => message.type === 'document.loadError').length, 1);
});

test('a shared initial read cannot overwrite the buffer installed by a later reload', async t => {
    const reads = [];
    const f = await fixture(t, () => new Promise(resolve => reads.push(resolve)));
    const view = await f.open('shared.pdf', true);
    const initial = view.document.readBytes();
    assert.equal(view.document.readBytes(), initial);
    assert.equal(reads.length, 1);

    const reload = f.provider.reloadActive();
    await tick();
    assert.equal(reads.length, 2);
    const replacement = Uint8Array.of(2, 3);
    reads[1](replacement);
    await reload;
    reads[0](Uint8Array.of(1));
    await initial;
    await tick();
    assert.equal(await view.document.readBytes(), replacement);
    assert.equal(view.document.size, replacement.byteLength);
    assert.deepEqual(view.messages.filter(m => m.type === 'document.load').map(m => [...new Uint8Array(m.data)]), [[2, 3]]);
});

test('document disposal releases buffered bytes and prevents a pending read from caching them again', async t => {
    const reads = [];
    const f = await fixture(t, () => new Promise(resolve => reads.push(resolve)));
    const view = await f.open('closing.pdf', true);
    const pending = view.document.readBytes();
    view.dispose();
    view.document.dispose();
    reads[0](Uint8Array.of(1));
    await pending;
    assert.equal(view.document.data, undefined);
    assert(f.first.document.data);
    f.first.dispose();
    f.first.document.dispose();
    assert.equal(f.first.document.data, undefined);
});

test('one cancelled editor cannot abort another reader sharing the same PDF bytes', async t => {
    const reads = pendingReads();
    const f = await fixture(t, reads.reader);
    const open = () => f.provider.openCustomDocument(f.first.document.uri, {}, new CancellationTokenSource().token);
    const document = await open();
    const closing = new CancellationTokenSource();
    const rejected = assert.rejects(document.readBytes(closing.token), CancellationError);
    const survivor = document.readBytes();
    closing.cancel();
    await rejected;
    assert.equal(reads.requests.length, 1);
    assert.equal(reads.requests[0].token.isCancellationRequested, false);
    reads.requests[0].resolve(Uint8Array.of(42));
    assert.deepEqual(await survivor, Uint8Array.of(42));

    const otherDocument = await open();
    const last = new CancellationTokenSource();
    const abandoned = assert.rejects(otherDocument.readBytes(last.token), CancellationError);
    last.cancel();
    await abandoned;
    assert.equal(reads.requests[1].token.isCancellationRequested, true);
    const reopened = otherDocument.readBytes();
    reads.requests[2].resolve(Uint8Array.of(2));
    assert.deepEqual(await reopened, Uint8Array.of(2));
});

test('buffered PDF reloads reuse dedicated storage and send only the bytes of a sliced buffer', async t => {
    const owned = new Uint8Array([1, 2]);
    const sliced = new Uint8Array([0, 3, 4, 0]).subarray(1, 3);
    const reads = [owned, sliced];
    const f = await fixture(t, async () => reads.shift());
    await f.provider.reloadActive();
    await f.provider.reloadActive();
    const [first, second] = f.first.messages.filter(message => message.type === 'document.load');
    assert.equal(first.filename, 'paper.pdf');
    assert.equal(first.data, owned.buffer);
    assert.deepEqual([...new Uint8Array(second.data)], [3, 4]);
});

test('a zero-byte local PDF is an existing file and can be reloaded after it is written', async t => {
    const reads = [new Uint8Array(), new Uint8Array([42])];
    const f = await fixture(t, async () => reads.shift());
    const view = await f.open('temporary.pdf', true);
    const initial = view.messages.find(message => message.type === 'document.load');
    assert.equal(initial.data.byteLength, 0);
    assert.equal(initial.isMissingRevision, false);
    await f.provider.reloadActive();
    const reload = view.messages.at(-1);
    assert.equal(reload.type, 'document.load');
    assert.equal(reload.isMissingRevision, false);
    assert.deepEqual([...new Uint8Array(reload.data)], [42]);
});

test('a rejected diff delivery rolls back the peer and leaves highlights disabled', async t => {
    const f = await fixture(t, () => assert.fail('read the cached PDF again'), { diff: true });
    const second = f.modified;
    second.panel.webview.postMessage = async message => {
        second.messages.push(message);
        if (message.enabled) throw new Error('Diff delivery failed');
        return true;
    };
    await assert.rejects(f.provider.setDiffHighlights(true), /Diff delivery failed/);
    assert.deepEqual(f.first.messages.map(message => message.enabled), [true, false]);
    assert.deepEqual(second.messages.map(message => message.enabled), [true, false]);
    assert.equal(f.provider.navigateDiffChange('next'), false);
});

test('closing one diff pane invalidates in-flight highlights and leaves its peer available for reading', async t => {
    const f = await fixture(t, async () => new Uint8Array([3]), { diff: true });
    const { first, modified, provider } = f;
    const delivery = Promise.withResolvers();
    modified.panel.webview.postMessage = async message => {
        modified.messages.push(message);
        return message.enabled ? delivery.promise : true;
    };
    const enabling = provider.setDiffHighlights(true);
    const { sessionId } = first.messages.at(-1);
    modified.dispose();
    delivery.resolve(true);
    assert.equal(await enabling, false);
    assert.equal(first.messages.at(-1).enabled, false);
    assert.equal(await provider.setDiffHighlights(true), undefined);
    modified.received.fire({ type: 'diff.removedPageRange', sessionId, fromPage: 1, toPage: 2 });
    assert.equal(first.messages.filter(m => m.type === 'diff.setRemovedPageRange').length, 0);
    await provider.reloadActive();
    assert.deepEqual([...new Uint8Array(first.messages.at(-1).data)], [3]);
});

test('only serves range requests for the current remote panel load', async t => {
    const reads = [];
    const closed = [];
    const rangeFile = {
        size: 2 * 1024 * 1024,
        async read(begin, length) {
            reads.push({ begin, length });
            return new ArrayBuffer(length);
        },
        async close() { closed.push(true); },
    };
    const f = await fixture(t, () => assert.fail('read the whole remote PDF'), { rangeFile });
    const initial = f.first.messages.filter(message => message.type === 'document.loadRange');
    assert.equal(initial.length, 1);
    assert.deepEqual(reads, [{ begin: 0, length: 64 * 1024 }]);
    const request = { type: 'document.rangeRequest', loadId: initial[0].loadId, requestId: 1, begin: 64 * 1024, length: 8192 };
    f.first.received.fire(request);
    await tick();
    assert.equal(f.first.messages.find(message => message.type === 'document.rangeData').data.byteLength, 8192);
    f.first.received.fire({ ...request, requestId: 2, length: 512 * 1024 + 1 });
    f.first.received.fire({ ...request, requestId: 3, loadId: request.loadId + 1 });
    assert.equal(reads.length, 2);
    f.first.dispose();
    f.first.received.fire(request);
    await tick();
    assert.equal(reads.length, 2);
    assert.equal(closed.length, 1);
});

test('a ranged replacement keeps the previous file readable until the viewer closes it', async t => {
    let closed = 0;
    const rangeFile = {
        size: 2 * 1024 * 1024,
        async read(_begin, length) { return new ArrayBuffer(length); },
        async close() { closed++; },
    };
    const f = await fixture(t, () => assert.fail('read the whole remote PDF'), { rangeFile });
    const initial = f.first.messages.find(message => message.type === 'document.loadRange');
    await f.provider.reloadActive();
    const replacement = f.first.messages.filter(message => message.type === 'document.loadRange').at(-1);
    assert.notEqual(replacement.loadId, initial.loadId);
    assert.equal(closed, 0);
    const request = { type: 'document.rangeRequest', loadId: initial.loadId, requestId: 1, begin: 65_536, length: 65_536 };
    f.first.received.fire(request);
    await tick();
    assert(f.first.messages.some(message => message.type === 'document.rangeData' && message.loadId === initial.loadId));
    f.first.received.fire({ type: 'document.rangeClose', loadId: initial.loadId });
    assert.equal(closed, 1);
});

test('diff reload rejects an oversized pair before reading either PDF', async t => {
    const f = await fixture(t, () => assert.fail('read a PDF before enforcing the pair limit'),
        { diff: true, size: 300 * 1024 * 1024 });
    await f.provider.reloadActive();
    assert.match(f.errors[0], /combined safety limit/);
});

test('a newer reload cancels its predecessor and only publishes the latest PDF', async t => {
    const reads = pendingReads();
    const f = await fixture(t, reads.reader);
    const first = f.provider.reloadActive();
    await tick();
    const second = f.provider.reloadActive();
    await tick();
    assert.equal(reads.requests[0].token.isCancellationRequested, true);
    assert.equal(reads.requests[1].token.isCancellationRequested, false);
    reads.requests[1].resolve(new Uint8Array([2]));
    await Promise.all([first, second]);
    assert.deepEqual([...f.first.document.data], [2]);
    assert.equal(f.first.messages.filter(message => message.type === 'document.load').length, 1);
    assert.deepEqual(f.errors, []);
});

test('closing a panel cancels its pending reload and suppresses late errors', async t => {
    const reads = pendingReads();
    const f = await fixture(t, reads.reader);
    const reload = f.provider.reloadActive();
    await tick();
    f.first.dispose();
    await reload;
    assert.equal(reads.requests[0].token.isCancellationRequested, true);
    assert.deepEqual(f.first.messages, []);
    assert.deepEqual(f.errors, []);
});

test('a failed diff-side read cancels the other side without replacing either document', async t => {
    const reads = pendingReads();
    const f = await fixture(t, reads.reader, { diff: true });
    const second = f.modified;
    const reload = f.provider.reloadActive();
    await tick();
    reads.requests[0].reject(new Error('fixture read failed'));
    await reload;
    assert.equal(reads.requests[1].token.isCancellationRequested, true);
    assert.deepEqual([...f.first.document.data], [1]);
    assert.deepEqual([...second.document.data], [1]);
    assert.equal(f.errors.length, 1);
});

test('diff scroll rejects stale loads and tags the target load with highlights disabled', async t => {
    const f = await fixture(t, async () => new Uint8Array([2]), { diff: true });
    const second = f.modified;
    const sourceId = f.first.loadId;
    const targetId = second.loadId;
    const scroll = { type: 'diff.scroll', pageNumber: 1, pageRatio: 0.5, documentRatio: 0.5 };
    f.first.received.fire({ ...scroll, loadId: sourceId + 100 });
    f.first.received.fire(scroll);
    assert.deepEqual(second.messages, []);
    f.first.received.fire({ ...scroll, loadId: sourceId });
    assert.deepEqual(second.messages, [{ ...scroll, type: 'diff.applyScroll', loadId: targetId }]);
    second.messages.length = 0;
    second.hide();
    second.show();
    second.received.fire({ type: 'webview.ready' });
    second.messages.length = 0;
    f.first.received.fire({ ...scroll, loadId: sourceId });
    assert.deepEqual(second.messages, []);
});

test('only serves alignment bytes once for the current modified panel and navigates the focused side', async t => {
    const f = await fixture(t, async () => new Uint8Array([2]), { diff: true });
    const modified = f.modified;
    const leftId = f.first.loadId;
    const rightId = modified.loadId;
    const request = { type: 'diff.requestAlignment', loadId: rightId };
    f.first.received.fire({ ...request, loadId: leftId });
    modified.received.fire({ ...request, loadId: leftId });
    assert.equal(modified.messages.length + f.first.messages.length, 0);
    modified.received.fire(request);
    modified.received.fire(request);
    assert.equal(modified.messages.length, 1);
    assert.equal(modified.messages[0].type, 'diff.alignmentSource');
    assert.deepEqual(new Uint8Array(modified.messages[0].data), f.first.document.data);
    await f.provider.setDiffHighlights(true);
    const { sessionId } = modified.messages.at(-1);
    f.first.received.fire({ type: 'diff.focus', loadId: leftId });
    modified.received.fire({ type: 'diff.focus', loadId: leftId });
    assert.equal(f.provider.navigateDiffChange('next'), true);
    assert.deepEqual(f.first.messages.at(-1), { type: 'diff.navigate', sessionId, direction: 'next' });
    const end = { type: 'diff.scanStatus', sessionId, requestId: 3, status: 'noNext' };
    f.first.messages.length = 0;
    f.first.received.fire(end);
    modified.received.fire({ ...end, sessionId: sessionId + 1 });
    assert.deepEqual(f.first.messages, []);
    modified.received.fire(end);
    assert.deepEqual(f.first.messages, [end]);
});

test('only the original pane requests a cross-pane scan and only the modified pane returns results', async t => {
    const { provider, first, modified } = await fixture(t, async () => new Uint8Array([2]), { diff: true });
    await provider.setDiffHighlights(true);
    const { sessionId } = first.messages.at(-1);
    first.messages.length = modified.messages.length = 0;
    const scan = { type: 'diff.navigationRequest', sessionId, requestId: 3, direction: 'next', startPage: 2 };
    const changes = [{ regions: [{ left: 0, top: 0, width: 0.3, height: 0.1 }] }];
    const result = { type: 'diff.navigationResult', sessionId, requestId: 3, pageNumber: 2, index: 0, changes };
    modified.received.fire(scan);
    first.received.fire(result);
    first.received.fire({ ...scan, sessionId: sessionId + 1 });
    modified.received.fire({ ...result, requestId: 0 });
    assert.deepEqual([first.messages, modified.messages], [[], []]);
    first.received.fire(scan);
    assert.deepEqual(modified.messages, [{ ...scan, type: 'diff.scanForChange' }]);
    modified.received.fire({ ...result, role: 'modified' });
    assert.deepEqual(first.messages, [{ ...result, type: 'diff.revealChange' }]);
    assert.equal(modified.messages.length, 1);
});

test('restores enabled highlights after both hidden diff webviews become ready again', async t => {
    const f = await fixture(t, async () => new Uint8Array([2]), { diff: true });
    const second = f.modified;
    await f.provider.setDiffHighlights(true);
    f.first.hide();
    second.hide();
    f.first.messages.length = second.messages.length = 0;
    f.first.show();
    f.first.received.fire({ type: 'webview.ready' });
    await tick();
    assert.equal(f.first.messages.some(message => message.type === 'diff.setEnabled'), false);
    second.show();
    second.received.fire({ type: 'webview.ready' });
    await tick();
    for (const side of [f.first, second]) {
        const controls = side.messages.filter(message => message.type === 'diff.setEnabled');
        assert.equal(controls.length, 1);
        assert.equal(controls[0].enabled, true);
    }
});

test('diff results only forward from the current modified panel and strip extra fields', async t => {
    const f = await fixture(t, async () => new Uint8Array([2]), { diff: true });
    const second = f.modified;
    await f.provider.setDiffHighlights(true);
    const { sessionId } = second.messages.at(-1);
    f.first.messages.length = second.messages.length = 0;
    const changes = [{ regions: [{ left: 0, top: 0, width: 0.2, height: 0.1, extra: true }], extra: true }];
    const result = { type: 'diff.pageResult', sessionId, pageNumber: 1, originalChanges: changes };
    const range = { type: 'diff.removedPageRange', sessionId, fromPage: 2, toPage: 3 };
    for (const message of [result, range]) {
        f.first.received.fire(message);
        second.received.fire({ ...message, sessionId: sessionId + 1 });
    }
    assert.deepEqual(f.first.messages, []);
    assert.deepEqual(second.messages, []);

    second.received.fire(result);
    second.received.fire(range);
    assert.deepEqual(f.first.messages, [
        { type: 'diff.applyPage', sessionId, pageNumber: 1,
            changes: [{ regions: [{ left: 0, top: 0, width: 0.2, height: 0.1 }] }] },
        { type: 'diff.setRemovedPageRange', sessionId, fromPage: 2, toPage: 3 },
    ]);
    f.first.messages.length = 0;
    f.first.dispose();
    second.received.fire(result);
    assert.deepEqual(f.first.messages, []);
});
