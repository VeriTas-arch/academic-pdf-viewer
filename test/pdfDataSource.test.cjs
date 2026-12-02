const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const test = require('node:test');
const { loadSource, CancellationError, CancellationTokenSource } = require('./helpers/extensionSource.cjs');

const vscode = {
    workspace: { getConfiguration: () => ({ get: () => undefined }) },
    CancellationError,
};
function fixture(t) {
    const temporaryBase = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temporaryBase, 'academic-pdf-git-test-'));
    t.after(() => {
        const resolved = fs.realpathSync(root);
        assert.equal(path.dirname(resolved), temporaryBase);
        assert(path.basename(resolved).startsWith('academic-pdf-git-test-'));
        fs.rmSync(resolved, { recursive: true, force: true });
    });
    const git = args => execFileSync('git', args, { cwd: root, windowsHide: true });
    const write = (name, content = '%PDF-fixture') => {
        const target = path.join(root, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    };
    const uri = (name, ref = 'HEAD') => ({
        scheme: 'git', fsPath: path.join(root, name),
        query: JSON.stringify({ path: path.join(root, name), ref }),
        toString: () => `git:${path.join(root, name)}`,
    });
    git(['init', '-q']);
    return { root, git, write, uri };
}

test('reads exact ranges and rejects ranges from an edited file', async t => {
    const { root, write } = fixture(t);
    const filename = path.join(root, 'paper.pdf');
    const contents = '%PDF-range-fixture';
    write('paper.pdf', contents);
    const { openPdfRangeFile } = loadSource('extension/pdfDataSource.ts', vscode);
    const source = await openPdfRangeFile({ fsPath: filename });
    try {
        assert.equal(source.size, contents.length);
        const marker = 'range';
        assert.equal(Buffer.from(await source.read(contents.indexOf(marker), marker.length)).toString(), marker);
        await assert.rejects(source.read(contents.length - 1, 2), /outside the file/);
        fs.appendFileSync(filename, '\n');
        await assert.rejects(source.read(0, 5), /changed while it was being read/);
    } finally {
        await source.close();
    }
});

test('reads HEAD and index PDFs after their entire parent directory is deleted', async t => {
    const { root, git, write, uri } = fixture(t);
    write('retired/nested/paper.pdf');
    git(['add', '--all']);
    git(['-c', 'user.name=PDF Test', '-c', 'user.email=pdf-test@localhost', 'commit', '-qm', 'fixture']);
    fs.unlinkSync(path.join(root, 'retired/nested/paper.pdf'));
    fs.rmdirSync(path.join(root, 'retired/nested'));
    fs.rmdirSync(path.join(root, 'retired'));
    for (const ref of ['HEAD', '', '~']) {
        const { preparePdfData, readPdfData } = loadSource('extension/pdfDataSource.ts', vscode);
        const revision = uri('retired/nested/paper.pdf', ref);
        revision.fsPath += '.git';
        const source = await preparePdfData(revision);
        assert.equal(source.filename, 'paper.pdf');
        assert.equal(Buffer.from(await readPdfData(revision, undefined, source)).toString(), '%PDF-fixture');
    }
});

test('a new nested repository owns future PDF revisions while an earlier prepared blob keeps its original repository', async t => {
    const { git, write, uri } = fixture(t);
    const commit = ['-c', 'user.name=PDF Test', '-c', 'user.email=pdf-test@localhost', 'commit', '-qm', 'fixture'];
    write('nested/paper.pdf', 'outer PDF');
    git(['add', '--all']);
    git(commit);
    const { preparePdfData, readPdfData } = loadSource('extension/pdfDataSource.ts', vscode);
    const revision = uri('nested/paper.pdf');
    const original = await preparePdfData(revision);

    git(['-C', 'nested', 'init', '-q']);
    write('nested/paper.pdf', 'inner PDF');
    git(['-C', 'nested', 'add', '--all']);
    git(['-C', 'nested', ...commit]);
    for (const ref of ['HEAD', '~']) {
        assert.equal(Buffer.from(await readPdfData(uri('nested/paper.pdf', ref))).toString(), 'inner PDF');
    }
    assert.equal(Buffer.from(await readPdfData(revision, undefined, original)).toString(), 'outer PDF');
});

test('uses literal Git paths and preserves missing-revision versus invalid-ref behavior', async t => {
    const { git, write, uri } = fixture(t);
    for (const name of ['论文 space [1].pdf', 'missing1.pdf', 'paper.pdf']) write(name, name);
    write('empty.pdf', '');
    git(['add', '--all']);
    git(['-c', 'user.name=PDF Test', '-c', 'user.email=pdf-test@localhost', 'commit', '-qm', 'fixture']);
    const { preparePdfData, readPdfData } = loadSource('extension/pdfDataSource.ts', vscode);
    for (const ref of ['HEAD', '~']) {
        for (const name of ['论文 space [1].pdf', 'paper.pdf']) {
            assert.equal(Buffer.from(await readPdfData(uri(name, ref))).toString(), name);
        }
        for (const [name, missing] of [['empty.pdf', false], ['missing[1].pdf', true]]) {
            const revision = uri(name, ref);
            const source = await preparePdfData(revision);
            assert.equal(source.isMissingRevision === true, missing);
            assert.equal((await readPdfData(revision, undefined, source)).byteLength, 0);
        }
        assert.equal((await readPdfData(uri(':(glob)paper.pdf', ref))).byteLength, 0);
    }
    await assert.rejects(readPdfData(uri('absent.pdf', 'refs/heads/not-a-real-ref')), /Git rev-parse failed/);
    for (const query of ['null', '[]', '{"path":"relative.pdf","ref":"HEAD"}']) {
        await assert.rejects(readPdfData({ ...uri('absent.pdf'), query }), /Invalid Git URI/);
    }
});

test('rejects unresolved index entries instead of treating them as missing', async t => {
    const { git, write, uri } = fixture(t);
    write('paper.pdf');
    const hash = git(['hash-object', '-w', 'paper.pdf']).toString().trim();
    execFileSync('git', ['update-index', '--index-info'], {
        cwd: path.dirname(uri('paper.pdf').fsPath), windowsHide: true,
        input: `100644 ${hash} 1\tpaper.pdf\n100644 ${hash} 2\tpaper.pdf\n`,
    });
    const { readPdfData } = loadSource('extension/pdfDataSource.ts', vscode);
    await assert.rejects(readPdfData(uri('paper.pdf', '~')), /no resolved PDF entry/);
});

test('cancels an active Git child', async t => {
    const { uri } = fixture(t);
    let child;
    let started;
    const spawned = new Promise(resolve => { started = resolve; });
    const { readPdfData } = loadSource('extension/pdfDataSource.ts', vscode, {
        'node:child_process': {
            execFile: (_executable, _args, requestOptions, callback) => {
                child = execFile(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], requestOptions, callback);
                child.once('spawn', started);
                return child;
            },
        },
    });
    t.after(() => child?.kill());
    const cancellation = new CancellationTokenSource();
    const read = readPdfData(uri('paper.pdf'), cancellation.token);
    const rejected = assert.rejects(read, CancellationError);
    await spawned;
    cancellation.cancel();
    await rejected;
    assert.equal(child.killed, true);
    assert.equal(cancellation.emitter.listeners.size, 0);
});
