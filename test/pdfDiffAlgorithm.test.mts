import assert from 'node:assert/strict';
import test from 'node:test';

import {
    compareRasters,
    compareTextTokenChanges,
    compareTextTokens,
    findNextDiffPage,
    maximumTextTokensPerPage,
    mergeTextAndRasterResults,
    nextDiffChangeIndex,
    type PageDiffChange,
    type PageDiffResult,
    type RasterPage,
    type TextToken,
} from '../src/webview/pdfDiffAlgorithm.mts';

test('retains behavior with long mostly unchanged front and back', () => {
    const original = Array.from({ length: 80 }, (_, index) => token(`body-${index}`, index));
    const modified = [...original.slice(0, 40), token('changed', 400), ...original.slice(41)];

    const changes = compareTextTokenChanges(original, modified);

    assert(changes);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].kind, 'replace');
    assert.deepEqual(changes[0].original?.regions.map(region => region.text), ['body-40']);
    assert.deepEqual(changes[0].modified?.regions.map(region => region.text), ['changed']);
});

test('falls back before matching pages above the semantic token limit', () => {
    const tokens = Array.from(
        { length: maximumTextTokensPerPage + 1 },
        (_, index) => token(`body-${index}`, index),
    );

    assert.equal(compareTextTokenChanges(tokens, [...tokens]), null);
});

test('aligns repeated words consistently and accepts an exact half-page match', () => {
    const compare = (a: string, b: string) => compareTextTokenChanges(Array.from(a, token), Array.from(b, token))
        ?.map(change => [change.kind, change.original?.regions.map(r => r.left), change.modified?.regions.map(r => r.left)]);
    assert.deepEqual(compare('ABAB', 'BABA'), [['insert', undefined, [0]], ['delete', [3], undefined]]);
    assert.deepEqual(compare('ABCD', 'ACXY'), [['delete', [1], undefined], ['replace', [3], [2, 3]]]);
    assert.equal(compare('ABCD', 'AXYZ'), undefined);
});

test('does not synchronize heights across unrelated deletion and insertion', () => {
    const result = compareTextTokens(
        [token('A', 0), token('removed', 20, 10, 20), token('B', 50), token('C', 100)],
        [token('A', 0), token('B', 50), token('added', 70, 8, 22), token('C', 100)],
        150,
        100,
        150,
        100,
    );

    assert(result);
    assert.deepEqual(result.changes.map(change => change.kind), ['delete', 'insert']);
    assert.equal(result.originalRegions[0].height, 0.14);
    assert.equal(result.modifiedRegions[0].height, 0.18);
});

test('selects diff changes without wrapping at page boundaries', () => {
    assert.equal(nextDiffChangeIndex(3, undefined, 'next'), 0);
    assert.equal(nextDiffChangeIndex(3, undefined, 'previous'), 2);
    assert.equal(nextDiffChangeIndex(3, 0, 'next'), 1);
    assert.equal(nextDiffChangeIndex(3, 2, 'next'), undefined);
    assert.equal(nextDiffChangeIndex(3, 2, 'previous'), 1);
    assert.equal(nextDiffChangeIndex(3, 0, 'previous'), undefined);
    assert.equal(nextDiffChangeIndex(0, undefined, 'next'), undefined);
});

test('scans diff pages on demand and stops at the first change', async () => {
    const visited: number[] = [];
    const pages = new Map([
        [1, []],
        [2, []],
        [3, ['first', 'second']],
        [4, ['later']],
    ]);
    const target = await findNextDiffPage(1, 4, 'next', async pageNumber => {
        visited.push(pageNumber);
        return pages.get(pageNumber);
    });
    assert.deepEqual(visited, [1, 2, 3]);
    assert.deepEqual(target, {
        pageNumber: 3,
        index: 0,
        changes: ['first', 'second'],
    });
});

test('scans backward without wrapping and preserves cancellation', async () => {
    const visited: number[] = [];
    const target = await findNextDiffPage(4, 4, 'previous', async pageNumber => {
        visited.push(pageNumber);
        if (pageNumber === 3) {
            return undefined;
        }
        return [];
    });
    assert.deepEqual(visited, [4, 3]);
    assert.equal(target, undefined);

    let called = false;
    assert.equal(await findNextDiffPage(5, 4, 'next', async () => {
        called = true;
        return [];
    }), null);
    assert.equal(called, false);
});

function raster(width: number, height: number, changes: [x: number, y: number, color?: number][] = []): RasterPage {
    const pixels = new Uint8ClampedArray(width * height * 4);
    pixels.fill(255);
    for (const [x, y, color = 0] of changes) {
        const offset = (y * width + x) * 4;
        pixels[offset] = color;
        pixels[offset + 1] = color;
        pixels[offset + 2] = color;
    }
    return { width, height, pixels };
}

function token(text: string, left: number, top = 10, bottom = 20): TextToken {
    return {
        text,
        left,
        top,
        right: left + 10,
        bottom,
        changedPixels: 1,
    };
}

test('ignores isolated raster noise below the region threshold', () => {
    const result = compareRasters(raster(10, 10), raster(10, 10, [[5, 5]]));
    assert.deepEqual(result.originalRegions, []);
    assert.deepEqual(result.modifiedRegions, []);
    assert.equal(result.strategy, 'raster');
});

test('keeps semantic text changes and adds uncovered visual changes', () => {
    const textResult = compareTextTokens(
        [token('A', 10), token('old', 30), token('C', 50)],
        [token('A', 10), token('new', 30), token('C', 50)],
        100,
        100,
        100,
        100,
    );
    assert(textResult);
    const coveredTextRegion = { left: 0.29, top: 0.09, width: 0.12, height: 0.12 };
    const uncoveredVisualRegion = { left: 0.7, top: 0.65, width: 0.2, height: 0.2 };
    const rasterResult: PageDiffResult = {
        changes: [coveredTextRegion, uncoveredVisualRegion].map((region, index): PageDiffChange => ({
            id: `raster-${index + 1}`,
            kind: 'replace',
            originalRegions: [region],
            modifiedRegions: [region],
            strategy: 'raster',
        })),
        originalRegions: [coveredTextRegion, uncoveredVisualRegion],
        modifiedRegions: [coveredTextRegion, uncoveredVisualRegion],
        strategy: 'raster',
    };

    const result = mergeTextAndRasterResults(textResult, rasterResult);

    assert.equal(result.changes.length, textResult.changes.length + 1);
    assert.deepEqual(result.changes.at(-1), rasterResult.changes[1]);
    assert.deepEqual(result.originalRegions.at(-1), uncoveredVisualRegion);
    assert.deepEqual(result.modifiedRegions.at(-1), uncoveredVisualRegion);
});

test('uses consistent heights for changed regions on the same text line', () => {
    const result = compareTextTokens(
        [
            token('A', 0), token('old-1', 20), token('B', 50), token('old-2', 70),
            token('C', 100), token('old-3', 120), token('D', 150),
        ],
        [
            token('A', 0), token('new-1', 20, 8, 20), token('B', 50),
            token('new-2', 70, 10, 22), token('C', 100),
            token('new-3', 120, 9, 21), token('D', 150),
        ],
        200,
        100,
        200,
        100,
    );

    assert(result);
    assert.equal(result.modifiedRegions.length, 3);
    assert.deepEqual(result.modifiedRegions.map(region => region.top), [0.06, 0.06, 0.06]);
    assert.deepEqual(result.modifiedRegions.map(region => region.height), [0.18, 0.18, 0.18]);
});

test('pairs comparable replacement heights and preserves larger headings', () => {
    const cases = [[8, 22, [0.18, 0.18]], [0, 30, [0.14, 0.32]]] as const;
    for (const [top, bottom, expectedHeights] of cases) {
        const result = compareTextTokens(
            [token('A', 0), token('body', 20), token('B', 50)],
            [token('A', 0), token('replacement', 20, top, bottom), token('B', 50)],
            100, 100, 100, 100,
        );
        assert(result);
        assert.deepEqual([...result.originalRegions, ...result.modifiedRegions].map(region => region.height), expectedHeights);
    }
});
