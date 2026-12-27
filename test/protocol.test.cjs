const assert = require('node:assert/strict');
const test = require('node:test');

const {
    PDF_RANGE_FRAME_BYTES, isExtensionToWebviewMessage, isSyncTexForwardRequest, isWebviewToExtensionMessage,
} = require('../src/shared/protocol.ts');

test('reader actions accept only the registered commands', () => {
    const accepts = action => isExtensionToWebviewMessage({ type: 'reader.action', action });
    for (const action of ['goToPage', 'goToSection', 'findNext', 'findPrevious', 'zoomIn', 'zoomOut', 'centerHorizontally']) {
        assert(accepts(action));
    }
    assert(!accepts('openFile'));
    assert(!accepts(['zoomIn']));
});

test('copy settings accept only the two supported modes', () => {
    const accepts = copyMode => isExtensionToWebviewMessage({ type: 'selection.configure', copyMode });
    assert(accepts('original'));
    assert(accepts('paragraph'));
    assert(!accepts(true));
    assert(!accepts('unknown'));
});

test('link preview configuration accepts known triggers and older messages without a trigger', () => {
    const message = { type: 'linkPreview.configure', enabled: true, resolutionScale: 1 };
    assert(isExtensionToWebviewMessage(message));
    for (const trigger of ['ctrl', 'hover', 'alt', 'shift', 'meta']) {
        assert(isExtensionToWebviewMessage({ ...message, trigger }));
    }
    assert(!isExtensionToWebviewMessage({ ...message, trigger: 'constructor' }));
});

test('navigation preferences and buffered document names are validated', () => {
    const prefs = { type: 'navigation.configure', mouseButtonsEnabled: true, mouseButtonMapping: 'standard' };
    assert(isExtensionToWebviewMessage({ ...prefs, defaultAltShortcuts: false }));
    assert(!isExtensionToWebviewMessage({ ...prefs, defaultAltShortcuts: 'false' }));
    const load = { type: 'document.load', loadId: 1, data: new Uint8Array([1]).buffer,
        isMissingRevision: false, fingerprint: 'doc', preserveView: false };
    assert(isExtensionToWebviewMessage({ ...load, filename: '论文.pdf' }));
    const empty = { ...load, filename: 'empty.pdf', data: new ArrayBuffer(0) };
    assert(isExtensionToWebviewMessage(empty));
    assert(isExtensionToWebviewMessage({ ...empty, isMissingRevision: true }));
    assert(!isExtensionToWebviewMessage({ ...load, filename: 'present.pdf', isMissingRevision: true }));
    assert(!isExtensionToWebviewMessage({ ...load, filename: '' }));
});

test('diff navigation feedback requires a known result and a current request identity', () => {
    const status = { type: 'diff.scanStatus', sessionId: 1, requestId: 2, status: 'noNext' };
    for (const check of [isWebviewToExtensionMessage, isExtensionToWebviewMessage]) {
        for (const name of ['idle', 'noPrevious', 'noNext']) assert(check({ ...status, status: name }));
        assert(!check({ ...status, requestId: 0 }));
        assert(!check({ ...status, status: 'unknown' }));
    }
});

test('PDF ranges require a valid load, bounds, and binary response', () => {
    const request = { type: 'document.rangeRequest', loadId: 1, requestId: 1, begin: 0, length: PDF_RANGE_FRAME_BYTES };
    assert(isWebviewToExtensionMessage(request));
    assert(!isWebviewToExtensionMessage({ ...request, begin: -1 }));
    assert(!isWebviewToExtensionMessage({ ...request, length: PDF_RANGE_FRAME_BYTES + 1 }));
    const response = { type: 'document.rangeData', loadId: request.loadId, requestId: request.requestId, data: new ArrayBuffer(request.length) };
    assert(isExtensionToWebviewMessage(response));
    assert(!isExtensionToWebviewMessage({ ...response, loadId: 0 }));
    assert(!isExtensionToWebviewMessage({ ...response, data: 'not binary' }));
});

test('diff scan requests retain their message direction', () => {
    const fields = { sessionId: 1, requestId: 1, direction: 'next', startPage: 2 };
    const request = { type: 'diff.navigationRequest', ...fields };
    const scan = { type: 'diff.scanForChange', ...fields };
    assert(isWebviewToExtensionMessage(request));
    assert(!isExtensionToWebviewMessage(request));
    assert(isExtensionToWebviewMessage(scan));
    assert(!isWebviewToExtensionMessage(scan));
});

test('both message boundaries reject malformed or oversized diff regions', () => {
    const region = { left: 0, top: 0, width: 0.5, height: 0.5 };
    const valid = [{ regions: [region] }];
    const hostAccepts = originalChanges => isWebviewToExtensionMessage({
        type: 'diff.pageResult', sessionId: 1, pageNumber: 1, originalChanges,
    });
    const viewerAccepts = changes => isExtensionToWebviewMessage({
        type: 'diff.applyPage', sessionId: 1, pageNumber: 1, changes,
    });
    for (const accepts of [hostAccepts, viewerAccepts]) {
        assert(accepts(valid));
        assert(!accepts([{ regions: [{ ...region, left: 0.9 }] }]));
        assert(!accepts([{ regions: Array(1) }]));
        assert(accepts([{ regions: Array(199).fill(region) }, { regions: [region] }]));
        assert(!accepts([{ regions: Array(199).fill(region) }, { regions: [region, region] }]));
        assert(!accepts([{ regions: Array(201).fill(region) }]));
    }
});

test('public SyncTeX requests require a page, finite coordinates, and a usable optional box', () => {
    const request = { type: 'synctex.forward', pdfUri: 'file:///paper.pdf', pageNumber: 1, x: 20, y: 40 };
    const targetBox = { x: request.x, y: request.y, width: 60, height: 12 };
    assert(isSyncTexForwardRequest(request));
    assert(isSyncTexForwardRequest({ ...request, targetBox }));
    assert(!isSyncTexForwardRequest({ ...request, pageNumber: 0 }));
    assert(!isSyncTexForwardRequest({ ...request, x: Infinity }));
    assert(!isSyncTexForwardRequest({ ...request, targetBox: { ...targetBox, width: 0 } }));
});
