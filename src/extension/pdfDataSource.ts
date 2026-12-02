import { execFile } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import * as vscode from 'vscode';

import { assertPdfSize, MAX_PDF_BYTES } from './pdfSizeLimits';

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

    const { root, commit } = await resolveGitRevision(query.path, query.ref, token);
    throwIfCancellationRequested(token);
    const repositoryPath = relative(root, query.path);
    if (repositoryPath === '..' || repositoryPath.startsWith(`..${sep}`) || isAbsolute(repositoryPath)) {
        throw new Error(`PDF is outside its Git repository: ${query.path}`);
    }

    const gitPath = repositoryPath.replace(/\\/g, '/');
    const blob = await findGitBlob(root, gitPath, commit, token);
    const filename = basename(query.path);
    if (!blob) {
        return { filename, size: 0, isMissingRevision: true, read: async () => new Uint8Array() };
    }
    assertPdfSize(blob.size);
    return {
        filename,
        size: blob.size,
        read: readToken => runGit(['cat-file', 'blob', '--', blob.hash], root, readToken),
    };
}

async function findGitBlob(
    root: string,
    gitPath: string,
    commit: string | undefined,
    token?: vscode.CancellationToken,
): Promise<{ hash: string; size: number } | undefined> {
    if (!commit) {
        const entry = await runGit(['ls-files', '--stage', '-z', '--', gitPath], root, token);
        if (entry.length === 0) {
            return undefined;
        }
        for (const record of entry.toString('utf8').split('\0')) {
            const match = /^\d+ ([0-9a-f]{40,64}) 0\t([\s\S]*)$/i.exec(record);
            if (match?.[2] === gitPath) {
                const hash = match[1];
                const size = (await runGit(['cat-file', '-s', '--', hash], root, token)).toString('utf8').trim();
                if (!/^\d+$/.test(size)) {
                    throw new Error(`git blob size output was invalid: ${size}`);
                }
                return { hash, size: Number(size) };
            }
        }
        throw new Error(`Git index has no resolved PDF entry: ${gitPath}`);
    }

    const entry = await runGit(['ls-tree', '-l', '-z', commit, '--', gitPath], root, token);
    if (entry.length === 0) {
        return undefined;
    }
    const match = /^\d+ blob ([0-9a-f]{40,64}) +(\d+)\t([\s\S]*)\0$/i.exec(entry.toString('utf8'));
    if (match?.[3] !== gitPath) {
        throw new Error(`Git revision has no PDF blob entry: ${gitPath}`);
    }
    return { hash: match[1], size: Number(match[2]) };
}

async function resolveGitRevision(
    filePath: string, ref: string,
    token?: vscode.CancellationToken,
): Promise<{ root: string; commit?: string }> {
    let workspacePath = dirname(filePath);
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
            throw new Error(`No existing directory for Git PDF: ${filePath}`);
        }
        workspacePath = parent;
    }
    const indexed = ref === '' || ref === '~';
    const args = ['rev-parse', '--show-toplevel'];
    if (!indexed) {
        args.push('--verify', '--end-of-options', `${ref}^{commit}`);
    }
    const result = (await runGit(args, workspacePath, token)).toString('utf8').replace(/\r?\n$/, '');
    if (indexed) {
        return { root: result };
    }
    // Only the final line is the commit. A worktree path can itself contain a newline.
    const revision = /\r?\n([0-9a-f]{40,64})$/i.exec(result);
    if (!revision) {
        throw new Error(`Git resolved ref output was invalid: ${result}`);
    }
    return { root: result.slice(0, revision.index), commit: revision[1] };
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

export function throwIfCancellationRequested(token?: vscode.CancellationToken): void {
    if (token?.isCancellationRequested) {
        throw new vscode.CancellationError();
    }
}
