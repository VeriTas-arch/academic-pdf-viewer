import assert from "node:assert/strict";
import test from "node:test";

import { collectNearbyLinesFromRows, extractPreviewText } from "../assets/academic/citationPreviewLines.mjs";
import { CitationPreviewDocument } from "../assets/academic/citationPreviewDocument.mjs";

test("named citation lookups coalesce, retry a worker failure, and belong to a single PDF", async () => {
    const calls = [];
    const pdf = new CitationPreviewDocument({ getDestination: () => {
        const result = Promise.withResolvers();
        calls.push(result);
        return result.promise;
    } });
    const name = "cite.example";
    const first = pdf.resolveDestination(name), second = pdf.resolveDestination(name);
    assert.equal(calls.length, 1);
    calls[0].reject(new Error("worker read failed"));
    await Promise.all([first, second].map(request => assert.rejects(request, /worker read failed/)));

    const retry = pdf.resolveDestination(name);
    calls[1].resolve([4, { name: "XYZ" }, 12, 34]);
    const target = { pageNumber: 5, name, pdfX: 12, pdfY: 34 };
    assert.deepEqual(await retry, target);
    assert.deepEqual(await pdf.resolveDestination(name), target);
    assert.equal(calls.length, 2);
    const next = new CitationPreviewDocument({ getDestination: async () => [8, { name: "Fit" }] });
    assert.deepEqual(await next.resolveDestination(name), { pageNumber: 9, name, pdfX: null, pdfY: null });
});

test("same-height destinations select their own column and skip the running header", () => {
    const rows = [
        { text: "Header", x: 20, y: 35, width: 340 },
        { text: "Left entry", x: 30, y: 60, width: 140 },
        { text: "Right entry", x: 190, y: 61, width: 150 },
        { text: "Left continuation", x: 40, y: 72, width: 130 },
        { text: "Right continuation", x: 200, y: 73, width: 140 }
    ];
    const textAt = targetX => collectNearbyLinesFromRows(rows, 54, { textRadiusPx: 90, targetX });
    assert.deepEqual(textAt(25), ["Left entry", "Left continuation"]);
    assert.deepEqual(textAt(185), ["Right entry", "Right continuation"]);
});

test("collectNearbyLinesFromRows keeps fallback behavior at 40-row cap and 4-line return", () => {
    const rows = Array.from({ length: 80 }, (_, index) => ({
        text: `token-${index + 1}`,
        x: index % 10,
        y: Math.floor(index / 10) * 10
    }));

    const lines = collectNearbyLinesFromRows(rows, 10000, {
        textRadiusPx: 10
    });
    assert.equal(lines.length, 4);
    assert.equal(lines[0].startsWith("token-41 "), true);
    assert.equal(lines[3].endsWith(" token-80"), true);
    assert.equal(lines.join(" ").includes("token-40"), false);
});

const run = (text, x, y, width, height = 10) => ({ text, x, y, width, height });
const preview = (runs, y, x, name) => extractPreviewText(runs, y, { textRadiusPx: 90, targetX: x }, name);

test("a numbered bibliography excerpt excludes manuscript line numbers and the next reference", () => {
    // Baselines, margin and font changes follow reference [9] on the sample manuscript's page 10.
    const runs = [
        run("[9] Authors. From numerosity to ordinal rank: a gain-field", 113, 393.5, 391),
        run("model of serial order representation.", 129.6, 404.4, 166),
        run("Journal of Neuroscience", 299, 404.4, 97.5), run(", 27", 396.5, 404.4, 15),
        run("(32):8636–8642, 2007.", 129.3, 415.3, 91.6),
        run("[10] Next authors.", 108, 434.3, 200),
        ...[393.5, 404.4, 415.3, 434.3].map((y, i) => run(String(378 + i), 88.1, y, 10, 6))
    ];
    const expected = "[9] Authors. From numerosity to ordinal rank: a gain-field model of serial order representation. Journal of Neuroscience, 27 (32):8636–8642, 2007.";
    assert.equal(preview(runs, 382.55, 112.98, "cite.botvinick2007numerosity"), expected);
    assert.equal(preview(runs, 382.55, 112.98), expected);
});

test("multi-column bibliography keeps a long entry, detached label, DOI and body numbers", () => {
    const runs = [
        run("9.", 18, 32, 9), run("A long title", 41, 32, 120),
        ...["part two", "part three", "part four", "part five", "2024. doi:10.1/example"].map(
            (text, i) => run(text, 41, 44 + 12 * i, 110)),
        run("10. Next author", 14, 112, 150),
        ...Array.from({ length: 7 }, (_, i) => run(i ? "Right column" : "21. Other author", 190, 32 + i * 12, 145))
    ];
    assert.equal(preview(runs, 25, 18), "9. A long title part two part three part four part five 2024. doi:10.1/example");
    assert.equal(preview(runs, 25, 190, "bib.other").includes("part two"), false);
});

test("long captions reach their end without taking the next caption, column or body paragraph", () => {
    const caption = ["Figure S6: Results.", ...Array.from({ length: 12 }, (_, i) => `Panel ${i + 1} results.`)];
    const runs = caption.flatMap((text, i) => [
        run(text, 45, 130 + i * 12, 140),
        run("Other column.", 220, 130 + i * 12, 140)
    ]);
    runs.push(run("Figure S7: Another result.", 45, 286, 140), run("Body text.", 45, 320, 140));
    assert.equal(preview(runs, 22, 45, "figure.S6"), caption.join(" "));
    assert.equal(preview(runs, 122, 45), caption.join(" "));
    assert.equal(preview(runs, 210, 45, "figure.S7"), "Figure S7: Another result.");
});

test("unidentified figures, equations and uncertain labels retain the four-line context", () => {
    const runs = ["[2] Panel A", "Samples", "[3] Panel B", "Results", "Other"].map(
        (text, i) => run(text, 45, 30 + 12 * i, 170));
    for (const name of ["figure.1", "equation.2", "section*.1"]) {
        assert.equal(preview(runs, 22, 45, name), "[2] Panel A Samples [3] Panel B Results");
    }
    assert.equal(preview(runs, 22, 45), "[2] Panel A Samples [3] Panel B Results");
    runs[2].text = "Results";
    assert.equal(preview(runs, 22, 45), "[2] Panel A Samples Results Results");
    assert.equal(preview([], 22, 45), "");
});

test("a last reference excludes a footer and right-hand line numbers, retaining an isolated year", () => {
    const runs = [run("18) Previous entry", 30, 32, 160), run("19) Last entry", 30, 51, 160),
        run("2024", 45, 63, 26), run("Final line.", 45, 75, 50),
        ...[51, 63, 75].map((y, i) => run(String(90 + i), 240, y, 7, 6)), run("15", 120, 115, 9)];
    assert.equal(preview(runs, 44, 30), "19) Last entry 2024 Final line.");
});

test("wrapped names keep a printed hyphen and discretionary hyphens disappear", () => {
    const runs = ["[3] Xiao-", "Jing Wang. Repre\u00ad", "sentations, 2024."].map(
        (text, i) => run(text, 40, 30 + 12 * i, 160));
    assert.equal(preview(runs, 22, 40, "cite.yang"), "[3] Xiao-Jing Wang. Representations, 2024.");
});
