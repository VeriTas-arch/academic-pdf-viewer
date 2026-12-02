import assert from "node:assert/strict";
import test from "node:test";
import { PageAlignment } from "../assets/academic/pdfDiffPageAlignment.mjs";

function compare(original, modified) {
    const removed = [], reads = [];
    const alignment = new PageAlignment({ original: original.length, modified: modified.length }, async (side, page) => {
        reads.push([side, page]);
        return (side === "original" ? original : modified)[page - 1];
    }, (from, to) => removed.push([from, to]));
    return { alignment, removed, reads };
}

test("front and middle insertions do not shift subsequent comparisons", async () => {
    const { alignment, removed } = compare(["A", "B", "C", "D"], ["Cover", "A", "B", "Figure", "C", "D"]);
    await Promise.all([alignment.resolve("modified", 6), alignment.resolve("original", 3)]);
    assert.deepEqual(alignment.pages.modified.slice(1), [-1, 1, 2, -3, 3, 4]);
    assert.deepEqual(alignment.pages.original.slice(1), [2, 3, 5, 6]);
    assert.deepEqual(removed, []);
});

test("equal-length documents can contain separate insertions, replacements and deletions", async () => {
    const { alignment, removed } = compare(["Old A", "B", "C", "X", "D", "Y", "End"],
        ["New A", "B", "New 1", "New 2", "C", "D", "End"]);
    await alignment.resolve("original", 7);
    assert.deepEqual(alignment.pages.original.slice(1), [1, 2, 5, -6, 6, -7, 7]);
    assert.deepEqual(removed, [[4, 4], [6, 6]]);
});

test("unchanged prefixes read only requested pages and a long single insertion finds its anchor", async () => {
    const pages = Array.from({ length: 90 }, (_, i) => String(i));
    const { alignment, reads } = compare(pages, [...pages.slice(0, 20), ...Array(25).fill("Plate"), ...pages.slice(20)]);
    assert.equal(await alignment.resolve("original", 1), 1);
    assert.equal(reads.length, 2);
    assert.equal(await alignment.resolve("original", 21), 46);
    assert.equal(await alignment.resolve("modified", 25), -21);
    assert.equal(new Set(reads.map(([side, page]) => side + page)).size, reads.length);
});

test("trailing removals are available when only the last modified page is requested", async () => {
    const { alignment, removed } = compare(["A", "B", "C", "D"], ["A", "B"]);
    await alignment.resolve("modified", 2);
    assert.deepEqual(removed, [[3, 4]]);
    assert.equal(await alignment.resolve("original", 4), -2);
});

test("retrying alignment reads only the signature that failed", async () => {
    const reads = [];
    const alignment = new PageAlignment({ original: 1, modified: 1 }, async side => {
        reads.push(side);
        if (side === "modified" && reads.length === 2) throw new Error("page read failed");
        return "same page";
    }, () => {});
    await assert.rejects(alignment.resolve("original", 1), /page read failed/);
    assert.equal(await alignment.resolve("original", 1), 1);
    assert.deepEqual(reads, ["original", "modified", "modified"]);
});
