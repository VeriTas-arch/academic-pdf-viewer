import { execFile } from 'node:child_process';
import * as path from 'node:path';

import type { SyncTexForwardLocation, SyncTexTargetBox, SyncTexTextHint } from '../shared/protocol';

const SYNCTEX_TIMEOUT_MS = 10_000;
const SYNCTEX_MAX_OUTPUT_BYTES = 1024 * 1024;

export interface SyncTexRunRequest {
    executable: string;
    args: string[];
    cwd: string;
    signal?: AbortSignal;
}

export interface SyncTexRunResult {
    stdout: string;
    stderr: string;
}

export type SyncTexRunner = (request: SyncTexRunRequest) => Promise<SyncTexRunResult>;

export interface SyncTexInverseResult {
    input: string;
    line: number;
    column: number;
}

export type SourceColumnResolution = {
    column: number | undefined;
    method: 'synctex' | 'hint' | 'line';
};

export const runSyncTexProcess: SyncTexRunner = request => new Promise((resolve, reject) => {
    execFile(
        request.executable,
        request.args,
        {
            cwd: request.cwd,
            encoding: 'utf8',
            maxBuffer: SYNCTEX_MAX_OUTPUT_BYTES,
            timeout: SYNCTEX_TIMEOUT_MS,
            windowsHide: true,
            signal: request.signal,
        },
        (error, stdout, stderr) => {
            if (error) {
                reject(request.signal?.aborted ? error : new Error(stderr.trim() || stdout.trim() || error.message));
            } else {
                resolve({ stdout, stderr });
            }
        },
    );
});

export async function querySyncTexForward(
    runner: SyncTexRunner,
    executable: string,
    sourcePath: string,
    pdfPath: string,
    line: number,
    column: number,
    signal?: AbortSignal,
): Promise<SyncTexForwardLocation> {
    const args = ['view', '-i', `${line}:${column}:${sourcePath}`, '-o', pdfPath];
    const fields = await querySyncTexFields(runner, executable, args, sourcePath, signal);
    const pageNumber = finiteField(fields, 'Page');
    const x = finiteField(fields, 'x');
    const y = finiteField(fields, 'y');
    if (!Number.isInteger(pageNumber) || pageNumber < 1) {
        throw new Error('SyncTeX returned an invalid Page field.');
    }

    const targetBox = readSyncTexTargetBox(fields);
    return {
        pageNumber,
        x,
        y,
        ...(targetBox ? { targetBox } : {}),
    };
}

export async function querySyncTexInverse(
    runner: SyncTexRunner,
    executable: string,
    pdfPath: string,
    pageNumber: number,
    x: number,
    y: number,
    textHint?: SyncTexTextHint,
    signal?: AbortSignal,
): Promise<SyncTexInverseResult> {
    const args = ['edit', '-o', `${pageNumber}:${x}:${y}:${pdfPath}`];
    if (textHint) {
        args.push('-h', `${textHint.offset}:${textHint.context}`);
    }
    const fields = await querySyncTexFields(runner, executable, args, pdfPath, signal);
    const input = fields.get('Input');
    const line = finiteField(fields, 'Line');
    const column = finiteField(fields, 'Column');
    if (!input || !Number.isInteger(line) || line < 1 || !Number.isInteger(column)) {
        throw new Error('SyncTeX did not return a valid source position.');
    }
    return { input, line, column };
}

export function syncTexTextHint(context: string | undefined, offset: number | undefined): SyncTexTextHint | undefined {
    return typeof context === 'string'
        && context.length > 0
        && offset !== undefined
        && Number.isSafeInteger(offset)
        && offset >= 0
        && offset <= context.length
        ? { context, offset }
        : undefined;
}

export function resolveSourceColumn(
    column: number,
    sourceText: string,
    textHint?: SyncTexTextHint,
): SourceColumnResolution {
    // SyncTeX node columns are one-based; non-positive values mean that no exact column is available.
    if (Number.isInteger(column) && column > 0 && column <= sourceText.length) {
        return { column: column - 1, method: 'synctex' };
    }

    const contextIndex = textHint ? sourceText.indexOf(textHint.context) : -1;
    if (textHint
        && contextIndex >= 0
        && sourceText.lastIndexOf(textHint.context) === contextIndex) {
        return { column: contextIndex + textHint.offset, method: 'hint' };
    }
    return { column: undefined, method: 'line' };
}

async function querySyncTexFields(
    runner: SyncTexRunner, executable: string, args: string[], inputPath: string, signal?: AbortSignal,
): Promise<Map<string, string>> {
    const { stdout } = await runner({ executable, args, cwd: path.dirname(inputPath), ...(signal ? { signal } : {}) });
    const fields = new Map<string, string>();
    for (const line of stdout.split(/\r?\n/)) {
        const separator = line.indexOf(':');
        if (separator > 0) {
            const key = line.slice(0, separator);
            if (!fields.has(key)) {
                fields.set(key, line.slice(separator + 1).trim());
            }
        }
    }
    return fields;
}

function numericField(fields: Map<string, string>, key: string): number {
    const field = fields.get(key);
    return field ? Number(field) : NaN;
}

function finiteField(fields: Map<string, string>, key: string): number {
    const value = numericField(fields, key);
    if (!Number.isFinite(value)) {
        throw new Error(`SyncTeX did not return a valid ${key} field.`);
    }
    return value;
}

function readSyncTexTargetBox(fields: Map<string, string>): SyncTexTargetBox | undefined {
    const x = numericField(fields, 'h');
    const width = numericField(fields, 'W');
    const height = numericField(fields, 'H');
    const y = numericField(fields, 'v') - height;
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
        return undefined;
    }
    return { x, y, width, height };
}
