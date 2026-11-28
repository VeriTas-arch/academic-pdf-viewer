import { execFile } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import * as vscode from 'vscode';

import { assertPdfSize, MAX_PDF_BYTES } from './pdfSizeLimits';

const gitRootCache = new Map<string, string>();
const GIT_TIMEOUT_MS = 60_000;
const GIT_METADATA_MAX_BYTES = 1024 * 1024;

export interface PdfRangeFile {
    readonly size: number;
    read(begin: number, length: number): Promise<ArrayBuffer>;
    close(): Promise<void>;
}

export interface PdfDataSource {
    readonly filename: string;
    readonly size: number;
    readonly isMissingRevision?: true;
    read(token?: vscode.CancellationToken): Thenable<Uint8Array>;
}

export async function openPdfRangeFile(uri: vscode.Uri): Promise<PdfRangeFile> {
    const file = await open(uri.fsPath, 'r');
    try {
        const snapshot = await file.stat();
        assertPdfSize(snapshot.size);
        if (!snapshot.isFile() || snapshot.size === 0) {
            throw new Error('PDF range reads require a nonempty regular file.');
        }
        const checkSnapshot = async (): Promise<void> => {
            const current = await file.stat();
            if (current.size !== snapshot.size || current.mtimeMs !== snapshot.mtimeMs
                || current.ctimeMs !== snapshot.ctimeMs) {
                throw new Error('PDF changed while it was being read. Reload the PDF to open the new version.');
            }
        };
        return {
            size: snapshot.size,
            async read(begin, length) {
                if (!Number.isSafeInteger(begin) || begin < 0 || !Number.isSafeInteger(length)
                    || length <= 0 || length > snapshot.size - begin) {
                    throw new Error('PDF range is outside the file.');
                }
                const data = new ArrayBuffer(length);
                const bytes = new Uint8Array(data);
                let offset = 0;
                while (offset < length) {
                    const { bytesRead } = await file.read(bytes, offset, length - offset, begin + offset);
                    if (bytesRead === 0) {
                        throw new Error('PDF ended before the requested range was read.');
                    }
                    offset += bytesRead;
                }
                await checkSnapshot();
                return data;
            },
            close: () => file.close(),
        };
    } catch (error) {
        await file.close();
        throw error;
    }
}

export async function preparePdfData(uri: vscode.Uri, token?: vscode.CancellationToken): Promise<PdfDataSource> {
    throwIfCancellationRequested(token);
    if (uri.scheme === 'git') {
        return prepareGitBlob(uri, token);
    }
    const { size } = await vscode.workspace.fs.stat(uri);
    throwIfCancellationRequested(token);
    assertPdfSize(size);
    return { filename: basename(uri.fsPath), size, read: () => vscode.workspace.fs.readFile(uri) };
}

export async function readPdfData(
    uri: vscode.Uri,
    token?: vscode.CancellationToken,
    prepared?: PdfDataSource,
): Promise<Uint8Array> {
    throwIfCancellationRequested(token);
    const input = prepared ?? await preparePdfData(uri, token);
    const data = await input.read(token);
    throwIfCancellationRequested(token);
    assertPdfSize(data.byteLength);
    return data;
}

async function prepareGitBlob(
    uri: vscode.Uri,
    token?: vscode.CancellationToken,
): Promise<PdfDataSource> {
    const query: unknown = JSON.parse(uri.query);
    if (query === null || typeof query !== 'object' || Array.isArray(query)
        || !('path' in query) || typeof query.path !== 'string' || !isAbsolute(query.path)
        || !('ref' in query) || typeof query.ref !== 'string') {
        throw new Error(`Invalid Git URI: ${uri.toString()}`);
    }

    const repositoryRoot = await getGitRepositoryRoot(query.path, token);
    throwIfCancellationRequested(token);
    const repositoryPath = relative(repositoryRoot, query.path);
    if (repositoryPath === '..' || repositoryPath.startsWith(`..${sep}`) || isAbsolute(repositoryPath)) {
        throw new Error(`PDF is outside its Git repository: ${query.path}`);
    }

    const gitPath = repositoryPath.replace(/\\/g, '/');
    const objectName = await resolveGitObjectName(repositoryRoot, gitPath, query.ref, token);
    const filename = basename(query.path);
    if (!objectName) {
        return { filename, size: 0, isMissingRevision: true, read: async () => new Uint8Array() };
    }
    const stat = await runGit(['cat-file', '-s', '--', objectName], repositoryRoot, token);
    const objectSize = Number.parseInt(stat.toString('utf8').trim(), 10);
    if (!Number.isSafeInteger(objectSize)) {
        throw new Error(`git blob size output was invalid: ${stat.toString('utf8').trim()}`);
    }
    assertPdfSize(objectSize);

    return {
        filename,
        size: objectSize,
        read: readToken => runGit(['cat-file', 'blob', '--', objectName], repositoryRoot, readToken),
    };
}

async function resolveGitObjectName(
    repositoryRoot: string,
    gitPath: string,
    ref: string,
    token?: vscode.CancellationToken,
): Promise<string | undefined> {
    if (ref === '~' || ref === '') {
        const entry = await runGit(['ls-files', '--stage', '-z', '--', gitPath], repositoryRoot, token);
        if (entry.length === 0) {
            return undefined;
        }
        for (const record of entry.toString('utf8').split('\0')) {
            const match = /^\d+ ([0-9a-f]{40,64}) 0\t([\s\S]*)$/i.exec(record);
            if (match?.[2] === gitPath) {
                return match[1];
            }
        }
        throw new Error(`Git index has no resolved PDF entry: ${gitPath}`);
    }

    const resolvedRef = (await runGit([
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${ref}^{commit}`,
    ], repositoryRoot, token)).toString('utf8').trim();
    if (!/^[0-9a-f]{40,64}$/i.test(resolvedRef)) {
        throw new Error(`Git resolved ref output was invalid: ${resolvedRef}`);
    }
    const entry = await runGit(['ls-tree', '-z', resolvedRef, '--', gitPath], repositoryRoot, token);
    if (entry.length === 0) {
        return undefined;
    }
    const match = /^\d+ blob ([0-9a-f]{40,64})\t([\s\S]*)\0$/i.exec(entry.toString('utf8'));
    if (match?.[2] !== gitPath) {
        throw new Error(`Git revision has no PDF blob entry: ${gitPath}`);
    }
    return match[1];
}

async function getGitRepositoryRoot(
    path: string,
    token?: vscode.CancellationToken,
): Promise<string> {
    let workspacePath = dirname(path);
    for (;;) {
        throwIfCancellationRequested(token);
        try {
            if ((await stat(workspacePath)).isDirectory()) {
                break;
            }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') {
                throw error;
            }
        }
        const parent = dirname(workspacePath);
        if (parent === workspacePath) {
            throw new Error(`No existing directory for Git PDF: ${path}`);
        }
        workspacePath = parent;
    }
    throwIfCancellationRequested(token);
    const cachedRoot = gitRootCache.get(workspacePath);
    if (cachedRoot !== undefined) {
        return cachedRoot;
    }
    const repositoryRoot = (await runGit(
        ['rev-parse', '--show-toplevel'],
        workspacePath,
        token,
    )).toString('utf8').trim();
    throwIfCancellationRequested(token);
    gitRootCache.set(workspacePath, repositoryRoot);
    return repositoryRoot;
}

function runGit(
    args: string[],
    cwd: string,
    token?: vscode.CancellationToken,
): Promise<Buffer> {
    throwIfCancellationRequested(token);
    const configuredGitPath = vscode.workspace.getConfiguration('git').get<string>('path');
    return new Promise((resolve, reject) => {
        let cancellationListener: vscode.Disposable | undefined;
        const child = execFile(configuredGitPath || 'git', ['--literal-pathspecs', ...args], {
            cwd,
            encoding: null,
            maxBuffer: args[0] === 'cat-file' && args[1] === 'blob'
                ? MAX_PDF_BYTES : GIT_METADATA_MAX_BYTES,
            timeout: GIT_TIMEOUT_MS,
            windowsHide: true,
        }, (error, stdout, stderr) => {
            cancellationListener?.dispose();
            if (token?.isCancellationRequested) {
                reject(new vscode.CancellationError());
                return;
            }
            if (!error) {
                resolve(stdout);
                return;
            }
            const detail = stderr.toString('utf8').trim() || error.message;
            reject(new Error(`Git ${args[0]} failed: ${detail}`));
        });
        cancellationListener = token?.onCancellationRequested(() => {
            child.kill();
        });
        if (token?.isCancellationRequested) {
            child.kill();
        }
    });
}

function throwIfCancellationRequested(token?: vscode.CancellationToken): void {
    if (token?.isCancellationRequested) {
        throw new vscode.CancellationError();
    }
}
