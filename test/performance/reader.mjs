import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { cpus, platform, release, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../..");
const workDir = join(root, "tmp", "reader-performance");
const searchOnly = process.argv.includes("--search");
const comparePreviews = process.argv[2] === "--compare-preview";
if (comparePreviews && !process.argv[3]) throw new Error("--compare-preview requires a previous assets directory or citationPreview.js");
const baseline = comparePreviews && resolve(process.argv[3]);
const compareAssets = baseline && (await stat(baseline)).isDirectory();
const previewScript = "assets/academic/citationPreview.js";
const previewVariants = comparePreviews && {
    before: await readFile(compareAssets ? join(baseline, "academic/citationPreview.js") : baseline, "utf8"),
    after: await readFile(join(root, previewScript), "utf8")
};
const comparisonOrder = ["before", "after", "after", "before"];
const samples = {
    paper: resolve(process.argv.slice(comparePreviews ? 4 : 2).find(arg => arg !== "--search") ?? join(root, "manual-tests/main-v5.pdf")),
    text: join(workDir, "long-text.pdf"),
    scan: join(workDir, "image-only.pdf")
};
const mib = bytes => Number((bytes / (1024 * 1024)).toFixed(1));
const report = {
    date: new Date().toISOString(), os: `${platform()} ${release()}`, cpu: cpus()[0].model,
    ramMiB: mib(totalmem()), node: process.version,
    pdfjs: JSON.parse(await readFile(join(root, "assets/pdfviewer/vendor.json"), "utf8")).version, inputs: {}
};
if (comparePreviews) {
    report.previewComparisonScope = compareAssets ? "webview" : "script";
    report.previewScriptSha256 = Object.fromEntries(Object.entries(previewVariants)
        .map(([variant, script]) => [variant, createHash("sha256").update(script).digest("hex")]));
}

async function until(label, read) {
    for (const deadline = Date.now() + 40_000; Date.now() < deadline; await delay(60)) {
        const value = await read();
        if (value) return value;
    }
    throw new Error(`Timed out waiting for ${label}`);
}

async function openReader(workbench, filename) {
    await workbench.keyboard.press(process.platform === "darwin" ? "Meta+p" : "Control+p");
    const input = workbench.locator(".quick-input-widget input:visible").first();
    await input.fill(filename);
    await workbench.locator(".quick-input-widget .monaco-list-row:visible").filter({ hasText: filename }).first().waitFor();
    await workbench.evaluate(() => {
        window.addEventListener("keydown", () => { window.openStarted = performance.timeOrigin + performance.now(); },
            { once: true, capture: true });
    });
    await input.press("Enter");
    const frame = await until(filename, async () => {
        for (const frame of workbench.frames()) {
            const ready = await frame.evaluate(() => performance.getEntriesByName("Academic PDF Viewer: first page").length
                && window.PDFViewerApplication?.pdfViewer?.getPageView(0)?.canvas?.width).catch(() => false);
            if (ready) return frame;
        }
    });
    const start = await workbench.evaluate(() => window.openStarted);
    const stats = await frame.evaluate(start => {
        const entry = performance.getEntriesByName("Academic PDF Viewer: first page")[0];
        return { openMs: Math.round(performance.timeOrigin + entry.startTime + entry.duration - start),
            renderMs: Math.round(entry.duration), pages: PDFViewerApplication.pdfDocument.numPages,
            viewport: [innerWidth, innerHeight, devicePixelRatio] };
    }, start);
    if (!(stats.openMs > 0)) throw new Error("Invalid cross-window open timestamp");
    return { frame, stats };
}

async function jump(frame, target) {
    return frame.evaluate(async target => {
        const v = PDFViewerApplication.pdfViewer;
        const events = PDFViewerApplication.eventBus;
        const watch = new AbortController();
        let drawing, rendered;
        events.on("pagerender", e => {
            if (e.pageNumber === target && !e.isDetailView) drawing ??= performance.now();
        }, { signal: watch.signal });
        events.on("pagerendered", e => {
            if (e.pageNumber === target && !e.isDetailView && !e.cssTransform && !e.error) rendered ??= performance.now();
        }, { signal: watch.signal });
        const paint = () => new Promise(resolve => requestAnimationFrame(resolve));
        const start = performance.now();
        v.currentPageNumber = target;
        while (performance.now() - start < 15000) {
            await paint();
            const view = v.getPageView(target - 1);
            const rect = view.canvas?.getBoundingClientRect();
            if (v.currentPageNumber === target && view.renderingState === 3 && rect?.width
                && rect.bottom > 0 && rect.top < innerHeight) {
                await paint();
                const end = performance.now();
                watch.abort();
                return { ms: Math.round(end - start), ...(drawing !== undefined && rendered !== undefined && {
                    queueMs: Math.round(drawing - start), drawMs: Math.round(rendered - drawing),
                    paintMs: Math.round(end - rendered)
                }) };
            }
        }
        watch.abort();
        throw new Error(`Page ${target} failed to render`);
    }, target);
}

async function searchTrial(frame, name, pages) {
    const startPage = Math.max(1, Math.round(pages * 0.85));
    await jump(frame, startPage);
    await frame.locator("#viewFindButton").click();
    const coldQuery = name === "text" ? `Reading study, section ${startPage}` : "model";
    const warmQuery = name === "text" ? "population" : "network";
    const steps = name === "scan" ? [["cold", coldQuery]]
        : [["cold", coldQuery], ["edit", warmQuery], ["next", warmQuery], ["paste", coldQuery]];
    const results = {};
    for (const [step, query] of steps) {
        results[step] = await frame.evaluate(async ({ step, query }) => {
            const app = PDFViewerApplication;
            const field = app.findBar.findField;
            const controller = app.findController;
            const watch = new AbortController();
            let firstMs, visibleMs, allMs, matchPage;
            let countUpdates = 0;
            const start = performance.now();
            app.eventBus.on("updatefindmatchescount", () => countUpdates++, { signal: watch.signal });
            app.eventBus.on("updatefindcontrolstate", e => {
                if (e.rawQuery === query && e.state !== 3 && firstMs === undefined) {
                    firstMs = Math.round(performance.now() - start);
                    matchPage = controller.selected.pageIdx + 1;
                }
            }, { signal: watch.signal });
            try {
                if (step === "next") {
                    app.findBar.findNextButton.click();
                } else {
                    field.value = query;
                    field.dispatchEvent(new InputEvent("input", { bubbles: true,
                        inputType: step === "paste" ? "insertFromPaste" : "insertText", data: query }));
                }
                while (performance.now() - start < 30000) {
                    await new Promise(r => requestAnimationFrame(r));
                    if (firstMs === undefined) continue;
                    const elapsed = Math.round(performance.now() - start);
                    if (visibleMs === undefined && (!matchPage || app.pdfViewer.getPageView(matchPage - 1)?.div.querySelector(".textLayer .highlight.selected"))) {
                        visibleMs = matchPage ? elapsed : null;
                    }
                    if (allMs === undefined && controller.pageMatches.filter(Array.isArray).length === app.pdfDocument.numPages) allMs = elapsed;
                    if (visibleMs !== undefined && allMs !== undefined) {
                        // Include the final animation frame's progress notification.
                        await new Promise(r => requestAnimationFrame(r));
                        return { query, firstMs, visibleMs, allMs, matchPage, matchIdx: controller.selected.matchIdx,
                            total: controller.pageMatches.reduce((sum, matches) => sum + matches.length, 0), countUpdates };
                    }
                }
                throw new Error(`Search timed out at ${step}: first=${firstMs} visible=${visibleMs} all=${allMs} page=${matchPage}`);
            } finally {
                watch.abort();
            }
        }, { step, query });
    }
    return { startPage, results };
}

function processMemory(pid) {
    const windows = process.platform === "win32";
    const raw = windows
        ? execFileSync("powershell.exe", ["-NoProfile", "-Command",
            'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,PrivatePageCount,CommandLine | ForEach-Object { $role = if ($_.CommandLine -match "(?:^| )--type=([\\w-]+)") { $Matches[1] } else { "other" }; "{0} {1} {2} {3}" -f $_.ProcessId,$_.ParentProcessId,$_.PrivatePageCount,$role }'],
        { windowsHide: true, encoding: "utf8" })
        : execFileSync("ps", ["-e", "-o", "pid=,ppid=,rss="], { encoding: "utf8" });
    const processes = raw.trim().split(/\r?\n/).map(line => {
        const [id, parent, bytes, role] = line.trim().split(/\s+/);
        return { id: Number(id), parent: Number(parent), bytes: Number(bytes), role };
    });
    const owned = new Set([pid]);
    for (const parent of owned) {
        for (const p of processes) if (p.parent === parent) owned.add(p.id);
    }
    const children = processes.filter(p => owned.has(p.id));
    const total = children.reduce((sum, p) => sum + p.bytes, 0);
    if (!total) throw new Error("Could not sample the VS Code process tree");
    const byRole = {};
    if (windows) {
        for (const p of children) {
            const role = p.id === pid ? "main" : p.role;
            byRole[role] = (byRole[role] ?? 0) + p.bytes;
        }
        for (const role of Object.keys(byRole)) byRole[role] = mib(byRole[role]);
    }
    return { [windows ? "privateMiB" : "rssMiB"]: mib(windows ? total : total * 1024), processes: owned.size,
        ...(windows && { privateMiBByRole: byRole }) };
}

async function memory(pid, frame) {
    await delay(1500);
    const processStats = processMemory(pid);
    const { heap, urls, bytes, imageBytes, offscreenImageBytes, encodedPreviews } = await frame.evaluate(() => {
        const viewer = PDFViewerApplication.pdfViewer;
        const buffered = viewer.getCachedPageViews();
        let imageBytes = 0, offscreenImageBytes = 0;
        for (let i = 0; i < viewer.pagesCount; i++) {
            const view = viewer.getPageView(i);
            for (const [, object] of view.pdfPage?.objs ?? []) {
                if (!(object?.width > 0 && object.height > 0)) continue;
                // PDF.js supplies the dimensions for both VideoFrame and ImageBitmap images.
                const size = object.bitmap ? object.width * object.height * 4 : object.data?.byteLength ?? 0;
                imageBytes += size;
                if (!buffered.has(view)) offscreenImageBytes += size;
            }
        }
        return { heap: performance.memory?.usedJSHeapSize, urls: window.previewBlobs.size, encodedPreviews: window.encodedPreviews,
            bytes: [...window.previewBlobs.values()].reduce((a, b) => a + b, 0), imageBytes, offscreenImageBytes };
    });
    return { ...processStats, heapMiB: heap && mib(heap), pngUrls: urls, pngMiB: mib(bytes),
        pageImageMiB: mib(imageBytes), unbufferedPageImageMiB: mib(offscreenImageBytes), encodedPreviews };
}

async function previewCycles(workbench, frame, pid, measureIdle = false) {
    const sourcePage = await frame.evaluate(async () => {
        const doc = PDFViewerApplication.pdfDocument;
        let best = { page: 0, count: 0 };
        for (let n = 1; n <= Math.min(doc.numPages, 6); n++) {
            const anns = await (await doc.getPage(n)).getAnnotations({ intent: "display" });
            const count = anns.filter(a => a.subtype === "Link" && a.dest).length;
            if (count > best.count) best = { page: n, count };
            if (count >= 20) break;
        }
        return best.page;
    });
    if (!sourcePage) return { sourcePage, links: 0, snapshots: [] };
    await jump(frame, sourcePage);
    const links = frame.locator(`.page[data-page-number="${sourcePage}"] .academic-citation-link`);
    await links.first().waitFor({ state: "attached" });
    const count = Math.min(20, await links.count());
    await frame.locator("#viewerContainer").focus();
    await frame.evaluate(async compare => {
        const blobs = window.previewBlobs = new Map();
        window.encodedPreviews = 0;
        if (compare) {
            const traces = window.previewTraces = [];
            window.addEventListener("keydown", e => {
                if (e.key === "Control" && !e.repeat && traces.length) traces.at(-1).start = e.timeStamp;
            }, true);
            const proto = Object.getPrototypeOf(await PDFViewerApplication.pdfDocument.getPage(1));
            const render = proto.render;
            proto.render = function (options) {
                const trace = traces.at(-1);
                const start = performance.now();
                const task = render.call(this, options);
                if (trace && options.canvasContext) {
                    trace.drawStart = start;
                    task.promise.then(() => { trace.drawMs = performance.now() - start; }, () => {});
                }
                return task;
            };
            let lastSurface;
            new MutationObserver(() => {
                const trace = traces.at(-1);
                const surface = document.querySelector(".academic-citation-popup.is-open .academic-citation-popup__image");
                if (lastSurface === surface) return;
                lastSurface = surface;
                if (!surface || !trace) return;
                trace.surface = surface.tagName;
                trace.pixels = Number(surface.getAttribute("width")) * Number(surface.getAttribute("height"));
                trace.attached = performance.now();
                if (surface instanceof HTMLImageElement && !(surface.complete && surface.naturalWidth)) {
                    surface.addEventListener("load", () => {
                        if (surface.isConnected) trace.ready = performance.now();
                    }, { once: true });
                } else {
                    trace.ready = trace.attached;
                }
            }).observe(document.querySelector(".academic-citation-popup"), { childList: true, subtree: true });
        }
        const toBlob = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function(callback, type, quality) {
            const trace = type === "image/png" && window.previewTraces?.at(-1);
            const start = trace && performance.now();
            toBlob.call(this, blob => {
                if (blob && type === "image/png") window.encodedPreviews++;
                callback(blob);
            }, type, quality);
            if (trace) trace.encodeSetupMs = performance.now() - start;
        };
        const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
        URL.createObjectURL = object => {
            const url = create(object);
            if (object.type === "image/png") {
                blobs.set(url, object.size);
            }
            return url;
        };
        URL.revokeObjectURL = url => { blobs.delete(url); revoke(url); };
    }, comparePreviews);
    const result = { sourcePage, links: count, targetPages: [], displayMs: [], snapshots: [await memory(pid, frame)] };
    const popup = frame.locator(".academic-citation-popup.is-open");
    const targets = await frame.evaluate(async n => {
        const doc = PDFViewerApplication.pdfDocument;
        const annotations = await (await doc.getPage(n)).getAnnotations({ intent: "display" });
        const pages = {};
        for (const a of annotations.filter(a => a.dest)) {
            const dest = typeof a.dest === "string" ? await doc.getDestination(a.dest) : a.dest;
            if (dest) pages[a.id] = (typeof dest[0] === "number" ? dest[0] : await doc.getPageIndex(dest[0])) + 1;
        }
        return pages;
    }, sourcePage);
    let lastClosed;
    for (let cycle = 1; cycle <= 3; cycle++) {
        for (let i = 0; i < count; i++) {
            const link = links.nth(i);
            const target = targets[await link.getAttribute("data-link-id")];
            await link.hover({ force: true });
            const before = await frame.evaluate(compare => {
                if (compare) window.previewTraces.push({});
                return window.encodedPreviews;
            }, comparePreviews);
            const start = performance.now();
            await workbench.keyboard.down("Control");
            await popup.getByText(`Page ${target}`, { exact: true }).waitFor();
            await popup.locator(".academic-citation-popup__image").waitFor();
            await frame.waitForFunction(() => {
                const img = document.querySelector(".academic-citation-popup.is-open img");
                return !img || (img.complete && img.naturalWidth > 0);
            });
            result.displayMs.push(Math.round(performance.now() - start));
            if (!result.targetPages.includes(target)) result.targetPages.push(target);
            // Let the normal asynchronous PNG encoder finish before releasing Control.
            await frame.waitForFunction(before => window.encodedPreviews > before
                || document.querySelector(".academic-citation-popup.is-open img")?.complete, before);
            await workbench.keyboard.up("Control");
            await popup.waitFor({ state: "hidden" });
            lastClosed = performance.now();
        }
        result.snapshots.push(await memory(pid, frame));
        console.log(`  preview cycle ${cycle}:`, result.snapshots.at(-1));
    }
    if (measureIdle) {
        await delay(Math.max(0, lastClosed + 16_000 - performance.now()));
        result.idle = await memory(pid, frame);
        result.idle.seconds = Math.round((performance.now() - lastClosed) / 100) / 10;
    }
    if (comparePreviews) result.phases = await frame.evaluate(() => window.previewTraces.map(
        ({ start, attached, ready, drawStart, ...timings }) => {
            if (![start, attached, ready].every(Number.isFinite)) throw new Error("Missing preview event timing");
            return { ...timings, attachedMs: attached - start, readyMs: ready - start,
                ...(drawStart !== undefined && { drawStartMs: drawStart - start }) };
        }));
    return result;
}

await mkdir(workDir, { recursive: true });
for (const [name, path] of Object.entries(samples)) {
    const bytes = await readFile(path);
    report.inputs[name] = { file: basename(path), bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"), trials: [] };
}
const exe = process.env.VSCODE_EXECUTABLE || await downloadAndUnzipVSCode({ version: "1.134.0", cachePath: join(root, ".vscode-test") });
const resultPath = join(root, "benchmark", comparePreviews ? "preview-comparison.json" : searchOnly ? "search-results.json" : "results.json");
await mkdir(dirname(resultPath), { recursive: true });
for (const name of comparePreviews ? ["text", "scan", "paper"] : Object.keys(samples)) {
    const path = samples[name];
    const session = await mkdtemp(join(workDir, "session-"));
    const workspace = join(session, "workspace"), profile = join(session, "profile");
    let child, browser;
    try {
        await mkdir(workspace);
        await mkdir(join(profile, "User"), { recursive: true });
        await writeFile(join(profile, "User/settings.json"), JSON.stringify({
            "workbench.startupEditor": "none", "workbench.tips.enabled": false, "window.restoreWindows": "none",
            "update.mode": "none", "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false,
            "telemetry.telemetryLevel": "off", "git.enabled": false, "chat.disableAIFeatures": true,
            "chat.agentHost.claudeAgent.enabled": false, "chat.agentHost.codexAgent.enabled": false
        }));
        const extensionPath = comparePreviews ? join(session, "extension") : root;
        if (comparePreviews) {
            await mkdir(extensionPath);
            for (const entry of ["package.json", "out", "assets", "image/icon.png"]) {
                await cp(join(root, entry), join(extensionPath, entry), { recursive: true });
            }
        }
        const trials = comparePreviews ? comparisonOrder.length : 3;
        await copyFile(join(root, "test/fixtures/viewer-smoke.pdf"), join(workspace, "warmup.pdf"));
        for (let i = 0; i < trials; i++) await copyFile(path, join(workspace, `${name}-${i}.pdf`));
        const env = { ...process.env };
        for (const key of ["ELECTRON_RUN_AS_NODE", "VSCODE_IPC_HOOK_CLI", "VSCODE_IPC_HOOK", "VSCODE_PORTABLE"]) delete env[key];
        child = spawn(exe, [workspace, "--new-window", "--locale=en-US", "--disable-extensions", "--disable-workspace-trust",
            "--skip-welcome", "--skip-release-notes", "--disable-updates", "--window-size=1280,900", "--force-device-scale-factor=1", "--enable-precise-memory-info",
            `--user-data-dir=${profile}`, `--extensions-dir=${join(session, "extensions")}`, `--extensionDevelopmentPath=${extensionPath}`,
            "--enable-proposed-api=ovolab-veritas.academic-pdf-viewer", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
        { cwd: workspace, env, windowsHide: true, stdio: "ignore" });
        const port = await until("isolated VS Code", async () => Number((await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0]));
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
        const workbench = await until("workbench", () => browser.contexts()[0].pages().find(p => p.url().includes("workbench")));
        await workbench.locator(".monaco-workbench").waitFor();
        workbench.setDefaultTimeout(12000);
        report.browser = browser.version();
        report.executable = basename(dirname(exe));
        const close = async frame => {
            await workbench.locator(".tab.active").getByRole("button", { name: /close/i }).click();
            await until("reader disposal", () => frame.isDetached());
        };
        await close((await openReader(workbench, "warmup.pdf")).frame);
        await delay(1500);
        const sample = report.inputs[name];
        sample.warmWindow = processMemory(child.pid);
        for (let trial = 0; trial < trials; trial++) {
            const variant = comparisonOrder[trial];
            if (comparePreviews) {
                if (compareAssets && variant !== comparisonOrder[trial - 1]) {
                    const source = variant === "before" ? baseline : join(root, "assets");
                    // Each tab gets matching imports and styles from one build.
                    const assets = await realpath(join(extensionPath, "assets"));
                    for (const name of ["academic", "shared"]) {
                        const destination = await realpath(join(assets, name));
                        if (dirname(destination) !== assets) throw new Error("Unexpected benchmark asset directory");
                        await rm(destination, { recursive: true });
                        await cp(join(source, name), destination, { recursive: true });
                    }
                }
                await writeFile(join(extensionPath, previewScript),
                    previewVariants[variant] + `\nwindow.previewBenchmarkVariant = "${variant}";\n`);
            }
            const { frame, stats } = await openReader(workbench, `${name}-${trial}.pdf`);
            if (comparePreviews) {
                if (await frame.evaluate(() => window.previewBenchmarkVariant) !== variant) {
                    throw new Error("Preview benchmark loaded the wrong script");
                }
                console.log(name, trial + 1, variant);
                sample.trials.push({ ...stats, variant, previews: await previewCycles(workbench, frame, child.pid, name === "text") });
                await close(frame);
                await writeFile(resultPath, JSON.stringify(report, null, 2) + "\n");
                continue;
            }
            if (searchOnly) {
                const search = await searchTrial(frame, name, stats.pages);
                sample.trials.push({ ...stats, ...search });
                console.log(name, trial + 1, search.results);
                await close(frame);
                continue;
            }
            const jumps = [];
            for (const fraction of [0.85, 0.2, 0.7, 0.35, 1]) {
                const page = Math.max(1, Math.round(stats.pages * fraction));
                jumps.push({ page, ...await jump(frame, page) });
            }
            sample.trials.push({ ...stats, jumps });
            console.log(name, trial + 1, stats, jumps);
            if (trial === 2) sample.previews = await previewCycles(workbench, frame, child.pid);
            await close(frame);
        }
        const closedAt = performance.now();
        sample.afterClose = [];
        for (const seconds of searchOnly || comparePreviews ? [] : [1.5, 30]) {
            await delay(Math.max(0, closedAt + seconds * 1000 - performance.now()));
            sample.afterClose.push({ seconds, ...processMemory(child.pid) });
        }
    } finally {
        await browser?.close().catch(() => {});
        if (child && child.exitCode === null) {
            const stopped = once(child, "exit");
            child.kill();
            await Promise.race([stopped, delay(3000)]);
        }
        const resolved = await realpath(session);
        if (dirname(resolved) === await realpath(workDir) && basename(resolved).startsWith("session-")) {
            await rm(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        }
    }
}
await writeFile(resultPath, JSON.stringify(report, null, 2) + "\n");
console.log(resultPath);
