import { maximumRegionsPerPage, type PdfDiffRegion as DiffRegion } from "../shared/protocol.ts";

export type { DiffRegion };

export interface RasterPage {
    width: number;
    height: number;
    pixels: Uint8ClampedArray;
}

export type DiffChangeKind = "insert" | "delete" | "replace";
export type DiffStrategy = "page" | "raster" | "text";

export interface PageDiffChange {
    id: string;
    kind: DiffChangeKind;
    originalRegions: DiffRegion[];
    modifiedRegions: DiffRegion[];
    strategy: DiffStrategy;
}

export interface PageDiffResult {
    changes: PageDiffChange[];
    originalRegions: DiffRegion[];
    modifiedRegions: DiffRegion[];
    strategy: DiffStrategy;
}

export function nextDiffChangeIndex(
    changeCount: number,
    selectedIndex: number | undefined,
    direction: "next" | "previous"
): number | undefined {
    if (changeCount < 1) {
        return undefined;
    }
    if (selectedIndex === undefined) {
        return direction === "next" ? 0 : changeCount - 1;
    }
    const index = direction === "next" ? selectedIndex + 1 : selectedIndex - 1;
    return index >= 0 && index < changeCount ? index : undefined;
}

export interface DiffPageNavigationTarget<T> {
    pageNumber: number;
    index: number;
    changes: T[];
}

export async function findNextDiffPage<T>(
    startPage: number,
    lastPage: number,
    direction: "next" | "previous",
    loadChanges: (pageNumber: number) => Promise<T[] | undefined>
): Promise<DiffPageNavigationTarget<T> | null | undefined> {
    const step = direction === "next" ? 1 : -1;
    for (let pageNumber = startPage;
        pageNumber >= 1 && pageNumber <= lastPage;
        pageNumber += step) {
        const changes = await loadChanges(pageNumber);
        if (changes === undefined) {
            return undefined;
        }
        if (changes.length > 0) {
            return {
                pageNumber,
                index: direction === "next" ? 0 : changes.length - 1,
                changes
            };
        }
    }
    return null;
}

export interface PixelRegion {
    left: number;
    top: number;
    right: number;
    bottom: number;
    changedPixels: number;
}

export interface TextToken extends PixelRegion {
    text: string;
}

export interface TextDiffChangeSide<Region extends PixelRegion = PixelRegion> {
    regions: Region[];
}

export interface TextDiffChange<Region extends PixelRegion = PixelRegion> {
    id: string;
    kind: DiffChangeKind;
    original?: TextDiffChangeSide<Region>;
    modified?: TextDiffChangeSide<Region>;
    strategy: "text";
}

interface DifferenceRun {
    left: number;
    right: number;
    component: number;
}

interface DifferenceComponent extends PixelRegion {
    parent: number;
}

const colorDeltaThreshold = 60;
const minimumChangedPixelsPerRegion = 3;
const maximumRunsPerPage = 20000;
const maximumComponentsToMerge = 1000;
export { maximumRegionsPerPage };
const horizontalMergeDistance = 6;
const verticalMergeDistance = 3;
const regionPadding = 2;
const minimumTextMatchRatio = 0.5;
export const maximumTextTokensPerPage = 1500;
const minimumSameLineHeightRatio = 0.6;
const minimumPairedRegionHeightRatio = 0.6;

export function compareRasters(original: RasterPage, modified: RasterPage): PageDiffResult {
    if (original.width !== modified.width || original.height !== modified.height) {
        return pageChangeResult("replace");
    }

    const components: DifferenceComponent[] = [];
    let previousRuns: DifferenceRun[] = [];
    let totalRuns = 0;
    for (let y = 0; y < modified.height; y += 1) {
        const currentRuns = collectChangedRuns(original, modified, y);
        totalRuns += currentRuns.length;
        if (totalRuns > maximumRunsPerPage) {
            return pageChangeResult("replace");
        }
        connectRuns(currentRuns, previousRuns, y, components);
        previousRuns = currentRuns;
    }

    let pixelRegions = components
        .filter((component, index) => findComponent(components, index) === index
            && component.changedPixels >= minimumChangedPixelsPerRegion)
        .map(component => ({
            left: component.left,
            top: component.top,
            right: component.right,
            bottom: component.bottom,
            changedPixels: component.changedPixels
        }));
    if (pixelRegions.length === 0) {
        return rasterPageResult([]);
    }

    pixelRegions = pixelRegions.length <= maximumComponentsToMerge
        ? mergeNearbyRegions(pixelRegions)
        : [boundingPixelRegion(pixelRegions)];
    if (pixelRegions.length > maximumRegionsPerPage) {
        pixelRegions = [boundingPixelRegion(pixelRegions)];
    }
    const regions = pixelRegions.map(region => toNormalizedRegion(
        region,
        modified.width,
        modified.height
    ));
    return rasterPageResult(regions);
}

export function mergeTextAndRasterResults(
    textResult: PageDiffResult,
    rasterResult: PageDiffResult
): PageDiffResult {
    if (rasterResult.strategy === "page") {
        return rasterResult;
    }

    const semanticRegions = [
        ...textResult.originalRegions,
        ...textResult.modifiedRegions
    ];
    const visualChanges = rasterResult.changes.filter(change => [
        ...change.originalRegions,
        ...change.modifiedRegions
    ].some(region => !isRegionCovered(region, semanticRegions))).map(change => ({
        ...change,
        originalRegions: alignVisualRegionsToTextLines(
            change.originalRegions,
            textResult.originalRegions
        ),
        modifiedRegions: alignVisualRegionsToTextLines(
            change.modifiedRegions,
            textResult.modifiedRegions
        )
    }));
    if (visualChanges.length === 0) {
        return textResult;
    }

    const visualOriginalRegions = visualChanges.flatMap(change => change.originalRegions);
    const visualModifiedRegions = visualChanges.flatMap(change => change.modifiedRegions);
    if (textResult.originalRegions.length + visualOriginalRegions.length > maximumRegionsPerPage
        || textResult.modifiedRegions.length + visualModifiedRegions.length > maximumRegionsPerPage) {
        return rasterResult;
    }
    return {
        changes: [...textResult.changes, ...visualChanges],
        originalRegions: [...textResult.originalRegions, ...visualOriginalRegions],
        modifiedRegions: [...textResult.modifiedRegions, ...visualModifiedRegions],
        strategy: "text"
    };
}

function isRegionCovered(region: DiffRegion, coverage: DiffRegion[]): boolean {
    const tolerance = 0.005;
    const regionRight = region.left + region.width;
    const regionBottom = region.top + region.height;
    const clippedCoverage = coverage.map(candidate => ({
        left: Math.max(region.left, candidate.left - tolerance),
        top: Math.max(region.top, candidate.top - tolerance),
        right: Math.min(regionRight, candidate.left + candidate.width + tolerance),
        bottom: Math.min(regionBottom, candidate.top + candidate.height + tolerance)
    })).filter(candidate => candidate.right > candidate.left && candidate.bottom > candidate.top)
        .sort((first, second) => first.top - second.top);
    if (clippedCoverage.length === 0) {
        return false;
    }

    const xCoordinates = [...new Set(clippedCoverage.flatMap(candidate => [candidate.left, candidate.right]))]
        .sort((first, second) => first - second);
    let coveredArea = 0;
    for (let index = 0; index < xCoordinates.length - 1; index += 1) {
        const left = xCoordinates[index];
        const right = xCoordinates[index + 1];
        let coveredHeight = 0;
        let intervalTop = 0;
        let intervalBottom = 0;
        for (const interval of clippedCoverage) {
            if (interval.left >= right || interval.right <= left) {
                continue;
            }
            if (interval.top > intervalBottom) {
                coveredHeight += Math.max(0, intervalBottom - intervalTop);
                intervalTop = interval.top;
                intervalBottom = interval.bottom;
            } else {
                intervalBottom = Math.max(intervalBottom, interval.bottom);
            }
        }
        coveredHeight += Math.max(0, intervalBottom - intervalTop);
        coveredArea += (right - left) * coveredHeight;
    }
    const regionArea = region.width * region.height;
    return regionArea > 0 && coveredArea / regionArea >= 0.75;
}

function alignVisualRegionsToTextLines(
    regions: DiffRegion[],
    textRegions: DiffRegion[]
): DiffRegion[] {
    return regions.map(region => {
        let top = Infinity;
        let bottom = -Infinity;
        for (const text of textRegions) {
            if (normalizedRegionsShareTextLine(region, text)) {
                top = Math.min(top, text.top);
                bottom = Math.max(bottom, text.top + text.height);
            }
        }
        return top === Infinity ? region : { ...region, top, height: bottom - top };
    });
}

function normalizedRegionsShareTextLine(first: DiffRegion, second: DiffRegion): boolean {
    const firstBottom = first.top + first.height;
    const secondBottom = second.top + second.height;
    const minimumHeight = Math.min(first.height, second.height);
    const maximumHeight = Math.max(first.height, second.height);
    return minimumHeight > 0
        && minimumHeight / maximumHeight >= 0.75
        && intervalOverlap(first.top, firstBottom, second.top, secondBottom)
            >= minimumHeight * minimumSameLineHeightRatio;
}

export function compareTextTokenChanges(
    original: TextToken[],
    modified: TextToken[]
): TextDiffChange<TextToken>[] | null {
    if (original.length > maximumTextTokensPerPage || modified.length > maximumTextTokensPerPage) {
        return null;
    }
    const shorterLength = Math.min(original.length, modified.length);
    let start = 0;
    while (start < shorterLength && original[start].text === modified[start].text) {
        start++;
    }
    if (start === original.length && start === modified.length) {
        return null;
    }
    let originalEnd = original.length;
    let modifiedEnd = modified.length;
    while (originalEnd > start && modifiedEnd > start && original[originalEnd - 1].text === modified[modifiedEnd - 1].text) {
        originalEnd--;
        modifiedEnd--;
    }

    const oldTokens = original.slice(start, originalEnd);
    const newTokens = modified.slice(start, modifiedEnd);
    if (!oldTokens.length || !newTokens.length) {
        return [createTextChange(0, oldTokens, newTokens)];
    }

    const { matchCount, moveLeft } = textMatchDirections(oldTokens, newTokens);
    const unchangedEnds = start + original.length - originalEnd;
    if ((unchangedEnds + matchCount) / shorterLength < minimumTextMatchRatio) {
        return null;
    }

    const gaps: { original: TextToken[]; modified: TextToken[] }[] = [];
    let oldIndex = oldTokens.length, newIndex = newTokens.length;
    let oldGapEnd = oldIndex, newGapEnd = newIndex;
    const recordGap = (oldStart: number, newStart: number) => {
        if (oldStart < oldGapEnd || newStart < newGapEnd) {
            gaps.push({ original: oldTokens.slice(oldStart, oldGapEnd), modified: newTokens.slice(newStart, newGapEnd) });
        }
    };
    while (oldIndex > 0 && newIndex > 0) {
        if (oldTokens[oldIndex - 1].text === newTokens[newIndex - 1].text) {
            recordGap(oldIndex, newIndex);
            oldIndex--;
            newIndex--;
            oldGapEnd = oldIndex;
            newGapEnd = newIndex;
        } else if (moveLeft[(oldIndex - 1) * newTokens.length + newIndex - 1]) {
            newIndex--;
        } else {
            oldIndex--;
        }
    }
    recordGap(0, 0);
    return gaps.reverse().map((gap, index) => createTextChange(index, gap.original, gap.modified));
}

export function compareTextTokens(
    original: TextToken[],
    modified: TextToken[],
    originalPageWidth: number,
    originalPageHeight: number,
    modifiedPageWidth: number,
    modifiedPageHeight: number
): PageDiffResult | null {
    const changes = compareTextTokenChanges(original, modified);
    if (!changes) {
        return null;
    }
    const differentPageSize = Math.abs(originalPageWidth - modifiedPageWidth) > 0.5
        || Math.abs(originalPageHeight - modifiedPageHeight) > 0.5;
    const synchronizedChanges = differentPageSize ? changes : changes.map(synchronizePixelChangeHeights);
    const left = normalizeTaggedTextRegions(synchronizedChanges, "original", originalPageWidth, originalPageHeight);
    const right = normalizeTaggedTextRegions(synchronizedChanges, "modified", modifiedPageWidth, modifiedPageHeight);
    let normalizedChanges = synchronizedChanges.map(({ id, kind }): PageDiffChange => {
        const originalRegions = left.get(id) ?? [];
        const modifiedRegions = right.get(id) ?? [];
        if (!differentPageSize && kind === "replace" && originalRegions.length === modifiedRegions.length) {
            synchronizeNormalizedHeights(originalRegions, modifiedRegions, originalPageHeight, modifiedPageHeight);
        }
        return { id, kind, originalRegions, modifiedRegions, strategy: "text" };
    });
    let originalRegions = normalizedChanges.flatMap(change => change.originalRegions);
    let modifiedRegions = normalizedChanges.flatMap(change => change.modifiedRegions);
    if (originalRegions.length > maximumRegionsPerPage
        || modifiedRegions.length > maximumRegionsPerPage) {
        originalRegions = normalizeTextRegions(
            synchronizedChanges.flatMap(change => change.original?.regions ?? []),
            originalPageWidth,
            originalPageHeight
        );
        modifiedRegions = normalizeTextRegions(
            synchronizedChanges.flatMap(change => change.modified?.regions ?? []),
            modifiedPageWidth,
            modifiedPageHeight
        );
        normalizedChanges = [{
            id: "text-overflow",
            kind: originalRegions.length === 0 ? "insert" : modifiedRegions.length === 0 ? "delete" : "replace",
            originalRegions,
            modifiedRegions,
            strategy: "text"
        }];
    }
    return {
        changes: normalizedChanges,
        originalRegions,
        modifiedRegions,
        strategy: "text"
    };
}

function synchronizeNormalizedHeights(
    originalRegions: DiffRegion[],
    modifiedRegions: DiffRegion[],
    originalPageHeight: number,
    modifiedPageHeight: number
): void {
    for (let index = 0; index < originalRegions.length; index += 1) {
        const originalRegion = originalRegions[index];
        const modifiedRegion = modifiedRegions[index];
        const height = pairedRegionHeight(
            originalRegion.height * originalPageHeight, modifiedRegion.height * modifiedPageHeight,
            (originalRegion.top + originalRegion.height / 2) * originalPageHeight,
            (modifiedRegion.top + modifiedRegion.height / 2) * modifiedPageHeight
        );
        if (height !== undefined) {
            originalRegions[index] = resizeNormalizedRegionHeight(originalRegion, originalPageHeight, height);
            modifiedRegions[index] = resizeNormalizedRegionHeight(modifiedRegion, modifiedPageHeight, height);
        }
    }
}

function resizeNormalizedRegionHeight(
    region: DiffRegion,
    pageHeight: number,
    pixelHeight: number
): DiffRegion {
    const height = Math.min(1, pixelHeight / pageHeight);
    const center = region.top + region.height / 2;
    return {
        ...region,
        top: Math.max(0, Math.min(1 - height, center - height / 2)),
        height
    };
}

function normalizeTaggedTextRegions(
    changes: TextDiffChange[],
    side: "original" | "modified",
    pageWidth: number,
    pageHeight: number
): Map<string, DiffRegion[]> {
    const tagged = changes.flatMap(change => prepareTextRegions(change[side]?.regions ?? [])
        .map(region => ({ ...region, changeId: change.id })));
    const aligned = alignSameLineRegionHeights(tagged);
    const result = new Map<string, DiffRegion[]>();
    for (const region of aligned) {
        const regions = result.get(region.changeId) ?? [];
        regions.push(toNormalizedRegion(region, pageWidth, pageHeight));
        result.set(region.changeId, regions);
    }
    return result;
}

function pairedRegionHeight(firstHeight: number, secondHeight: number, firstCenter: number, secondCenter: number): number | undefined {
    const smaller = Math.min(firstHeight, secondHeight);
    const larger = Math.max(firstHeight, secondHeight);
    if (Math.abs(firstHeight - secondHeight) < 0.000001 || smaller <= 0
        || smaller / larger < minimumPairedRegionHeightRatio || Math.abs(firstCenter - secondCenter) > larger) {
        return undefined;
    }
    return larger;
}

function synchronizePixelChangeHeights(change: TextDiffChange): TextDiffChange {
    if (change.kind !== "replace" || !change.original || !change.modified) {
        return change;
    }
    const original = prepareTextRegions(change.original.regions);
    const modified = prepareTextRegions(change.modified.regions);
    if (original.length !== modified.length) {
        return change;
    }
    for (let index = 0; index < original.length; index += 1) {
        const left = original[index];
        const right = modified[index];
        const height = pairedRegionHeight(
            left.bottom - left.top, right.bottom - right.top,
            (left.top + left.bottom) / 2, (right.top + right.bottom) / 2
        );
        if (height !== undefined) {
            original[index] = resizePixelRegionHeight(left, height);
            modified[index] = resizePixelRegionHeight(right, height);
        }
    }
    return { ...change, original: { regions: original }, modified: { regions: modified } };
}

function resizePixelRegionHeight(region: PixelRegion, pixelHeight: number): PixelRegion {
    const center = (region.top + region.bottom) / 2;
    return {
        ...region,
        top: center - pixelHeight / 2,
        bottom: center + pixelHeight / 2
    };
}

function rasterPageResult(regions: DiffRegion[]): PageDiffResult {
    const changes = regions.map((region, index): PageDiffChange => ({
        id: `raster-${index + 1}`,
        kind: "replace",
        originalRegions: [region],
        modifiedRegions: [region],
        strategy: "raster"
    }));
    return {
        changes,
        originalRegions: regions,
        modifiedRegions: regions,
        strategy: "raster"
    };
}

function textMatchDirections(original: TextToken[], modified: TextToken[]) {
    // Longest common subsequence lengths need only one row. During traceback
    // equal words move diagonally, and a mismatch moves up unless left was strictly better.
    const width = modified.length;
    const lengths = new Uint16Array(width + 1);
    const moveLeft = new Uint8Array(original.length * width);
    for (let row = 0; row < original.length; row++) {
        let diagonal = 0;
        for (let column = 0; column < width; column++) {
            const above = lengths[column + 1];
            if (original[row].text === modified[column].text) {
                lengths[column + 1] = diagonal + 1;
            } else if (lengths[column] > above) {
                lengths[column + 1] = lengths[column];
                moveLeft[row * width + column] = 1;
            }
            diagonal = above;
        }
    }
    return { matchCount: lengths[width], moveLeft };
}

function createTextChange(
    index: number,
    originalRegions: TextToken[],
    modifiedRegions: TextToken[]
): TextDiffChange<TextToken> {
    return {
        id: `text-${index + 1}`,
        kind: originalRegions.length === 0
            ? "insert"
            : modifiedRegions.length === 0
                ? "delete"
                : "replace",
        ...(originalRegions.length > 0 ? { original: { regions: originalRegions } } : {}),
        ...(modifiedRegions.length > 0 ? { modified: { regions: modifiedRegions } } : {}),
        strategy: "text"
    };
}

function normalizeTextRegions(
    regions: PixelRegion[],
    pageWidth: number,
    pageHeight: number
): DiffRegion[] {
    if (regions.length === 0) {
        return [];
    }

    let merged = prepareTextRegions(regions);
    if (merged.length > maximumRegionsPerPage) {
        merged = [boundingPixelRegion(merged)];
    }
    return merged.map(region => toNormalizedRegion(region, pageWidth, pageHeight));
}

function prepareTextRegions(regions: PixelRegion[]): PixelRegion[] {
    return alignSameLineRegionHeights(mergeNearbyRegions(regions));
}

function alignSameLineRegionHeights<T extends PixelRegion>(regions: T[]): T[] {
    const groups: T[][] = [];
    for (const region of regions) {
        const group = groups.find(candidate => candidate.some(
            member => regionsShareTextLine(member, region)
        ));
        if (group) {
            group.push(region);
        } else {
            groups.push([region]);
        }
    }

    return groups.flatMap(group => {
        const top = Math.min(...group.map(region => region.top));
        const bottom = Math.max(...group.map(region => region.bottom));
        return group.map(region => ({ ...region, top, bottom }));
    }).sort(compareRegionPosition);
}

function compareRegionPosition(first: PixelRegion, second: PixelRegion): number {
    return first.top - second.top || first.left - second.left;
}

function regionsShareTextLine(first: PixelRegion, second: PixelRegion): boolean {
    const firstHeight = first.bottom - first.top;
    const secondHeight = second.bottom - second.top;
    const minimumHeight = Math.min(firstHeight, secondHeight);
    const maximumHeight = Math.max(firstHeight, secondHeight);
    return minimumHeight > 0
        && minimumHeight / maximumHeight >= minimumSameLineHeightRatio
        && intervalOverlap(first.top, first.bottom, second.top, second.bottom)
            >= minimumHeight * minimumSameLineHeightRatio;
}

export function mergeNearbyRegions(regions: PixelRegion[]): PixelRegion[] {
    const merged: PixelRegion[] = [];
    const sorted = [...regions].sort(compareRegionPosition);
    for (const region of sorted) {
        let current = region;
        for (let index = 0; index < merged.length;) {
            if (shouldMergeRegions(merged[index], current)) {
                current = unionPixelRegions(merged[index], current);
                merged.splice(index, 1);
                index = 0;
            } else {
                index += 1;
            }
        }
        merged.push(current);
    }
    return merged.sort(compareRegionPosition);
}

export function boundingPixelRegion(regions: PixelRegion[]): PixelRegion {
    return regions.reduce((result, region) => unionPixelRegions(result, region));
}

export function toNormalizedRegion(region: PixelRegion, pageWidth: number, pageHeight: number): DiffRegion {
    const paddedLeft = Math.max(0, region.left - regionPadding);
    const paddedTop = Math.max(0, region.top - regionPadding);
    const paddedRight = Math.min(pageWidth, region.right + regionPadding);
    const paddedBottom = Math.min(pageHeight, region.bottom + regionPadding);
    return {
        left: paddedLeft / pageWidth,
        top: paddedTop / pageHeight,
        width: (paddedRight - paddedLeft) / pageWidth,
        height: (paddedBottom - paddedTop) / pageHeight
    };
}

export function pageChangeResult(kind: DiffChangeKind): PageDiffResult {
    const region = fullPageRegion();
    const originalRegions = kind === "insert" ? [] : [region];
    const modifiedRegions = kind === "delete" ? [] : [region];
    return {
        changes: [{
            id: "page-1",
            kind,
            originalRegions,
            modifiedRegions,
            strategy: "page"
        }],
        originalRegions,
        modifiedRegions,
        strategy: "page"
    };
}

export function fullPageRegion(): DiffRegion {
    return { left: 0.01, top: 0.01, width: 0.98, height: 0.98 };
}

function collectChangedRuns(original: RasterPage, modified: RasterPage, row: number): DifferenceRun[] {
    const runs: DifferenceRun[] = [];
    let runStart = -1;
    for (let x = 0; x <= modified.width; x += 1) {
        let changed = false;
        if (x < modified.width) {
            const pixel = (row * modified.width + x) * 4;
            const delta = Math.abs(original.pixels[pixel] - modified.pixels[pixel])
                + Math.abs(original.pixels[pixel + 1] - modified.pixels[pixel + 1])
                + Math.abs(original.pixels[pixel + 2] - modified.pixels[pixel + 2]);
            changed = delta > colorDeltaThreshold;
        }

        if (changed) {
            if (runStart < 0) {
                runStart = x;
            }
        } else if (runStart >= 0) {
            runs.push({ left: runStart, right: x, component: -1 });
            runStart = -1;
        }
    }
    return runs;
}

function connectRuns(
    currentRuns: DifferenceRun[],
    previousRuns: DifferenceRun[],
    row: number,
    components: DifferenceComponent[]
): void {
    let firstPrevious = 0;
    for (const run of currentRuns) {
        while (firstPrevious < previousRuns.length
            && previousRuns[firstPrevious].right < run.left) {
            firstPrevious += 1;
        }

        let component = -1;
        for (let index = firstPrevious;
            index < previousRuns.length && previousRuns[index].left <= run.right;
            index += 1) {
            const previousComponent = findComponent(components, previousRuns[index].component);
            if (component < 0) {
                component = previousComponent;
            } else if (previousComponent !== component) {
                mergeComponentRoots(components, component, previousComponent);
            }
        }
        const changedPixels = run.right - run.left;
        if (component < 0) {
            component = components.length;
            components.push({ parent: component, left: run.left, right: run.right, top: row, bottom: row + 1, changedPixels });
        } else {
            const region = components[component];
            region.left = Math.min(region.left, run.left);
            region.right = Math.max(region.right, run.right);
            region.bottom = row + 1;
            region.changedPixels += changedPixels;
        }
        run.component = component;
    }
}

function findComponent(components: DifferenceComponent[], component: number): number {
    let root = component;
    while (components[root].parent !== root) {
        root = components[root].parent;
    }
    while (components[component].parent !== component) {
        const parent = components[component].parent;
        components[component].parent = root;
        component = parent;
    }
    return root;
}

function mergeComponentRoots(
    components: DifferenceComponent[],
    firstRoot: number,
    secondRoot: number
): void {
    const target = components[firstRoot];
    const source = components[secondRoot];
    source.parent = firstRoot;
    target.left = Math.min(target.left, source.left);
    target.top = Math.min(target.top, source.top);
    target.right = Math.max(target.right, source.right);
    target.bottom = Math.max(target.bottom, source.bottom);
    target.changedPixels += source.changedPixels;
}

function shouldMergeRegions(first: PixelRegion, second: PixelRegion): boolean {
    const horizontalGap = intervalGap(first.left, first.right, second.left, second.right);
    const verticalGap = intervalGap(first.top, first.bottom, second.top, second.bottom);
    const verticalOverlap = intervalOverlap(first.top, first.bottom, second.top, second.bottom);
    const horizontalOverlap = intervalOverlap(first.left, first.right, second.left, second.right);
    const minimumHeight = Math.min(first.bottom - first.top, second.bottom - second.top);
    const minimumWidth = Math.min(first.right - first.left, second.right - second.left);
    const sameLine = verticalOverlap >= minimumHeight * 0.6
        && horizontalGap <= horizontalMergeDistance;
    const sameGlyph = horizontalOverlap >= minimumWidth * 0.5
        && verticalGap <= verticalMergeDistance;
    return horizontalGap === 0 && verticalGap === 0 || sameLine || sameGlyph;
}

function intervalGap(firstStart: number, firstEnd: number, secondStart: number, secondEnd: number): number {
    return Math.max(0, Math.max(firstStart, secondStart) - Math.min(firstEnd, secondEnd));
}

function intervalOverlap(firstStart: number, firstEnd: number, secondStart: number, secondEnd: number): number {
    return Math.max(0, Math.min(firstEnd, secondEnd) - Math.max(firstStart, secondStart));
}

function unionPixelRegions(first: PixelRegion, second: PixelRegion): PixelRegion {
    return {
        left: Math.min(first.left, second.left),
        top: Math.min(first.top, second.top),
        right: Math.max(first.right, second.right),
        bottom: Math.max(first.bottom, second.bottom),
        changedPixels: first.changedPixels + second.changedPixels
    };
}
