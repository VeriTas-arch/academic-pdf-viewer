import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, extname, resolve, sep } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright-core";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { loadSource } = createRequire(import.meta.url)("../helpers/extensionSource.cjs");
const fixturePath = "/test/fixtures/viewer-smoke.pdf";

let server, origin, browser;

before(async () => {
    const html = buildViewerHtml();
    const diffHtml = buildViewerHtml({
        diffRole: "modified",
        diffLabel: "Working tree"
    });
    server = createServer((request, response) => {
        void serveRequest(
            request.url || "/",
            html,
            diffHtml,
            response
        );
    });
    await new Promise((resolvePromise, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolvePromise);
    });

    const address = server.address();
    assert(address && typeof address !== "string");
    origin = `http://127.0.0.1:${address.port}`;
    const executablePath = process.env.PLAYWRIGHT_BROWSER_EXECUTABLE;
    browser = await chromium.launch(executablePath ? { executablePath } : { channel: "msedge" });
});

after(async () => {
    await browser?.close();
    server?.close();
});

function viewerTest(name, run) {
    it(name, { timeout: 60_000 }, run);
}

async function openFixture(t) {
    const page = await browser.newPage();
    t.after(() => page.close());
    await openTestPdf(page, origin, "viewer-smoke");
    return page;
}

describe("Document loading and rendering", () => {
    viewerTest("opens an early document request with the bundled offline Worker", async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        const pageErrors = [];
        const failedRequests = [];
        const externalRequests = [];
        const httpErrors = [];
        page.on("pageerror", error => pageErrors.push(error.message));
        page.on("requestfailed", request => failedRequests.push(`${request.url()}: ${request.failure()?.errorText}`));
        page.on("response", response => {
            if (response.status() >= 400) {
                httpErrors.push(`${response.status()} ${response.url()}`);
            }
        });
        await page.route("**/*", route => {
            const url = route.request().url();
            if (url.startsWith(origin) || url.startsWith("blob:") || url.startsWith("data:")) {
                return route.continue();
            }
            if (!externalRequests.includes(url)) {
                externalRequests.push(url);
            }
            return route.abort("blockedbyclient");
        });
        const { promise, resolve: releaseViewer } = Promise.withResolvers();
        await page.route("**/lib/web/viewer.mjs", async route => {
            await promise;
            await route.continue();
        });
        try {
            await page.goto(`${origin}/__viewer_test__.html`, { waitUntil: "commit" });
            await page.waitForFunction(() => window.__academicTestMessages?.some(m => m.type === "webview.requestDocument"),
                undefined, { timeout: 5000 });
            assert.equal(await page.evaluate(() => !!window.PDFViewerApplication), false);
            await page.evaluate(async pdfPath => {
                const data = await (await fetch(pdfPath)).arrayBuffer();
                const delivered = new Promise(resolve => window.addEventListener("message", function onLoad(event) {
                    if (event.data?.type !== "document.load") return;
                    window.removeEventListener("message", onLoad);
                    resolve();
                }));
                window.postMessage({ type: "document.load", filename: "viewer-smoke.pdf", loadId: 1,
                    data, isMissingRevision: false, fingerprint: "viewer-smoke", preserveView: false }, "*");
                await delivered;
            }, fixturePath);
        } finally {
            releaseViewer();
        }
        await waitForFirstPage(page, 1);
        assert(await page.evaluate(() => window.__academicTestMessages.some(m => m.type === "webview.ready")));
        assert.deepEqual([...externalRequests, ...failedRequests, ...httpErrors, ...pageErrors], []);
        assert(page.workers().length > 0);
        assert.equal(await page.evaluate(() => PDFViewerApplication.pdfViewer.annotationEditorMode), -1);
        await page.locator("#secondaryToolbarToggleButton").click();
        await page.locator("#documentProperties").click();
        await page.waitForFunction(() => document.getElementById("fileNameField").textContent === "viewer-smoke.pdf");
        await page.locator("#documentPropertiesClose").click();
        assert.equal(await page.locator("#editorModeButtons").isVisible(), false);
    });

    viewerTest("prints only from More and keeps document opening and saving out of the reader", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "readonly-tools");
        await reader.evaluate(() => {
            window.__readerFileActions = [];
            window.__workbenchSaveKeys = 0;
            window.addEventListener("keydown", event => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                    window.__workbenchSaveKeys++;
                }
            });
            PDFViewerApplication.downloadManager.download = () => window.__readerFileActions.push("export");
            for (const type of ["openfile", "fileinputchange"]) {
                PDFViewerApplication.eventBus.on(type, () => window.__readerFileActions.push(type));
            }
        });
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.pageViewsReady);
        assert.equal(await reader.locator("#printButton, #downloadButton, #secondaryDownload, #secondaryOpenFile").count(), 0);
        for (const [i, width] of [1100, 398].entries()) {
            await reader.setViewportSize({ width, height: 720 });
            await reader.locator("#secondaryToolbarToggleButton").click();
            await reader.locator("#secondaryPrint").click();
            await reader.waitForFunction(n => window.__academicPrintCalls === n && !PDFViewerApplication.printService, i + 1);
        }
        for (const modifier of ["Control", "Meta"]) {
            await reader.keyboard.press(modifier + "+s");
            await reader.keyboard.press(modifier + "+o");
        }
        await reader.evaluate(() => {
            PDFViewerApplication.pdfLinkService.executeNamedAction("SaveAs");
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(new File(["dropped"], "other.pdf", { type: "application/pdf" }));
            document.getElementById("viewerContainer").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
        });
        assert.equal(await reader.evaluate(() => window.__academicTestMessages.filter(m => m.type === "workbench.openFile").length), 2);
        assert.equal(await reader.evaluate(() => window.__workbenchSaveKeys), 2);
        assert.deepEqual(await reader.evaluate(() => window.__readerFileActions), []);
        assert.equal(await reader.evaluate(() => PDFViewerApplication.pdfDocument.numPages), 2);
    });

    viewerTest("dark paper blends a compound chart's background and keeps tiles matched to its raster scale through rotation", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const figure = "1 g 0 0 160 50 re f\n0.2 0.4 0.8 rg 30 10 40 30 re f\n" +
            "0.25 g 75 10 10 30 re f\n1 g 85 10 10 30 re f\n" +
            "q 40 0 0 30 105 10 cm BI /W 2 /H 1 /BPC 8 /CS /G /F /AHx ID 40FF> EI Q";
        const pdf = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Chart 5 0 R >> >> >>\nendobj\n",
            "4 0 obj\n<< /Length 9 >>\nstream\n/Chart Do\nendstream\nendobj\n",
            `5 0 obj\n<< /Type /XObject /Subtype /Form /Group << /S /Transparency >> /BBox [0 0 160 50] /Matrix [2 0 0 2 40 520] /Resources << >> /Length ${figure.length} >>\nstream\n${figure}\nendstream\nendobj\n`
        ]);
        await openTestPdf(reader, origin, "dark-paper", [...pdf]);
        async function toggle() {
            await reader.locator("#secondaryToolbarToggleButton").click();
            await reader.getByRole("button", { name: "Dark paper" }).click();
        }
        for (const rotation of [0, 90]) {
            await reader.evaluate(angle => {
                const viewer = PDFViewerApplication.pdfViewer;
                viewer.currentScale = 0.5;
                viewer.pagesRotation = angle;
            }, rotation);
            await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.getPageView(0).renderingState === 3);
            async function sample() {
                const screenshot = await reader.screenshot();
                return reader.evaluate(async bytes => {
                    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)], { type: "image/png" }));
                    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
                    ctx.drawImage(bitmap, 0, 0);
                    bitmap.close();
                    const view = PDFViewerApplication.pdfViewer.getPageView(0);
                    const bounds = view.div.querySelector(".canvasWrapper").getBoundingClientRect();
                    return [25, 90, 140, 200, 220, 270, 310].map(x => {
                        const [left, top] = view.viewport.convertToViewportPoint(x, 570);
                        return [...ctx.getImageData(Math.round(bounds.left + left), Math.round(bounds.top + top), 1, 1).data].slice(0, 3);
                    });
                }, [...screenshot]);
            }
            const original = await sample();
            await toggle();
            await reader.locator("#viewer.academicDarkPaper .academicFigureMask").waitFor();
            const [paper, chart, blue, lowTile, highTile, shadow, highlight] = await sample();
            assert.deepEqual(chart, paper);
            assert(Math.max(...paper) < 55);
            assert(blue[2] > blue[0] + 60 && blue[2] > blue[1] + 30);
            assert.deepEqual(lowTile, shadow);
            assert.deepEqual(highTile, highlight);
            assert(shadow[0] < highlight[0] && highlight[0] < 210 && highlight[0] > 160);
            await toggle();
            assert.deepEqual(await sample(), original);
        }
        await toggle();
        await openTestPdf(reader, origin, "dark-paper");
        assert.equal(await reader.locator("#academicDarkPaper").getAttribute("aria-pressed"), "true");
        await reader.emulateMedia({ forcedColors: "active" });
        await reader.waitForFunction(() => document.getElementById("academicDarkPaper").disabled);
    });

    viewerTest("keeps a prefilled XFA field visible and read-only", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const xdp = `<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">
            <template xmlns="http://www.xfa.org/schema/xfa-template/3.3/">
                <subform name="form" layout="tb">
                    <pageSet><pageArea><medium short="612pt" long="792pt"/><contentArea w="600pt" h="780pt"/></pageArea></pageSet>
                    <field name="topic" w="160pt" h="20pt"><ui><textEdit/></ui><value><text>Existing value</text></value></field>
                </subform>
            </template>
        </xdp:xdp>`;
        const bytes = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /NeedsRendering true /AcroForm << /Fields [] /XFA 4 0 R >> >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n",
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
            `4 0 obj\n<< /Length ${xdp.length} >>\nstream\n${xdp}\nendstream\nendobj\n`
        ]);
        await openTestPdf(reader, origin, "readonly-xfa", [...bytes]);
        const field = reader.locator(".xfaLayer input");
        await field.waitFor({ timeout: 5000 });
        assert.equal(await field.inputValue(), "Existing value");
        assert.equal(await field.isEditable(), false);
    });

    viewerTest("a buffered replacement finishes while the previous open is still waiting", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        await reader.goto(origin + "/__viewer_test__.html");
        await reader.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "webview.ready"));
        await reader.evaluate(async file => {
            const data = await (await fetch(file)).arrayBuffer();
            const app = window.PDFViewerApplication;
            const open = app.open.bind(app);
            const gate = new Promise(resolve => { window.__releaseOpen = resolve; });
            app.open = async options => {
                await open(options);
                if (options.filename === "old.pdf") {
                    window.__oldTask = app.pdfLoadingTask;
                    await gate;
                }
            };
            window.__completedLoads = [];
            window.addEventListener("academic-pdf-document-loaded", event => window.__completedLoads.push(event.detail));
            window.__loadPdf = (loadId, filename) => window.postMessage({
                type: "document.load", loadId, filename, data, fingerprint: filename, isMissingRevision: false, preserveView: true
            }, "*");
            window.__loadPdf(1, "old.pdf");
        }, fixturePath);
        await reader.waitForFunction(() => window.__oldTask);
        await reader.evaluate(() => window.__loadPdf(2, "new.pdf"));
        await reader.waitForFunction(() => window.__completedLoads.some(load => load.loadId === 2), null, { timeout: 5000 });
        await reader.evaluate(() => window.__releaseOpen());
        assert(await reader.evaluate(() => window.__oldTask.destroyed));
        assert.deepEqual(await reader.evaluate(() => window.__completedLoads), [
            { loadId: 2, fingerprint: "new.pdf", available: true }
        ]);
    });

    viewerTest("renders from ranges and cancels a blocked range load on replacement", async () => {
        const rangePage = await browser.newPage();
        try {
            const padding = "x".repeat(1200 * 1024);
            const pageCommands = "0 0 0 rg 0 0 4 4 re f\n";
            const bytes = createPdfFromObjects([
                "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm 6 0 R >>\nendobj\n",
                "2 0 obj\n<< /Type /Pages /Count 2 /Kids [3 0 R 9 0 R] >>\nendobj\n",
                "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R /Annots [7 0 R 10 0 R 11 0 R 12 0 R 13 0 R 14 0 R 15 0 R] >>\nendobj\n",
                `4 0 obj\n<< /Length ${pageCommands.length} >>\nstream\n${pageCommands}endstream\nendobj\n`,
                `5 0 obj\n<< /Length ${padding.length} >>\nstream\n${padding}\nendstream\nendobj\n`,
                "6 0 obj\n<< /Fields [7 0 R 13 0 R 14 0 R] /DA (/Helv 12 Tf 0 g) /DR << /Font << /Helv 8 0 R >> >> >>\nendobj\n",
                "7 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (Topic) /V (Before) /Rect [70 690 240 720] /P 3 0 R /F 4 >>\nendobj\n",
                "8 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
                "9 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>\nendobj\n",
                "10 0 obj\n<< /Type /Annot /Subtype /Link /Rect [90 600 145 622] /Dest [9 0 R /XYZ 90 700 null] >>\nendobj\n",
                "11 0 obj\n<< /Type /Annot /Subtype /Link /Rect [170 600 225 622] /Dest [9 0 R /XYZ 355 350 null] >>\nendobj\n",
                "12 0 obj\n<< /Type /Annot /Subtype /Text /Rect [70 500 92 522] /Contents (Existing note) /Name /Note /P 3 0 R >>\nendobj\n",
                "13 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Btn /T (Reviewed) /V /Yes /AS /Yes /Rect [70 650 88 668] /P 3 0 R /F 4 >>\nendobj\n",
                "14 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Ch /Ff 131072 /T (Status) /Opt [(Draft) (Final)] /V (Final) /Rect [105 650 245 678] /P 3 0 R /F 4 >>\nendobj\n",
                "15 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /ResetForm >> /Rect [260 650 320 678] >>\nendobj\n",
            ]);
            await rangePage.route("**/__range_fixture__.pdf", route => route.fulfill({ body: bytes }));
            await rangePage.goto(`${origin}/__viewer_test__.html`);
            await rangePage.waitForFunction(() => window.__academicTestMessages.some(message => message.type === "webview.ready"));
            await rangePage.evaluate(async () => {
                const data = await (await fetch("/__range_fixture__.pdf")).arrayBuffer();
                window.__rangedFixture = data;
                window.__rangeSent = 0;
                window.__closedRanges = [];
                window.__loadCompletions = [];
                window.addEventListener("academic-pdf-document-loaded", event => window.__loadCompletions.push(event.detail));
                window.addEventListener("academic-test-message", ({ detail: request }) => {
                    if (request.type === "document.rangeClose") {
                        window.__closedRanges.push(request.loadId);
                    }
                    if (request.type === "document.rangeRequest" && !window.__blockRange
                        && !window.__closedRanges.includes(request.loadId)) {
                        window.__rangeSent += request.length;
                        window.postMessage({
                            type: "document.rangeData", loadId: request.loadId, requestId: request.requestId,
                            data: data.slice(request.begin, request.begin + request.length)
                        }, "*");
                    }
                });
                window.__loadRange = (loadId, fingerprint) => window.postMessage({
                    type: "document.loadRange", loadId, size: data.byteLength, data: data.slice(0, 65536),
                    filename: "large.pdf", fingerprint, preserveView: false
                }, "*");
                window.__loadRange(1, "large-range");
            });
            await waitForFirstPage(rangePage, 1);
            const links = rangePage.locator('.page[data-page-number="1"] .academic-citation-link');
            await links.nth(1).waitFor();
            assert(await rangePage.locator(".annotationLayer .textAnnotation").isVisible());
            await rangePage.evaluate(async () => {
                const target = await window.PDFViewerApplication.pdfDocument.getPage(2);
                const render = target.render.bind(target);
                window.__baseRenders = 0;
                window.__loadingPreviews = 0;
                new MutationObserver(records => {
                    for (const { addedNodes } of records) {
                        for (const node of addedNodes) {
                            if (node instanceof Element && node.querySelector(".academic-citation-popup__loading")) {
                                window.__loadingPreviews++;
                            }
                        }
                    }
                }).observe(document.querySelector(".academic-citation-popup"), { childList: true });
                target.render = options => {
                    const canvas = options.canvasContext?.canvas;
                    if (canvas) {
                        window.__baseRenders++;
                        // Keep the first bitmap in the interval between rendering and PNG encoding.
                        canvas.toBlob = (...args) => {
                            window.__snapshotStartedInPopup = canvas.matches(".academic-citation-popup.is-open canvas");
                            window.__finishPreviewEncoding = () => HTMLCanvasElement.prototype.toBlob.apply(canvas, args);
                        };
                    }
                    return render(options);
                };
            });
            const targets = [];
            for (const link of [links.first(), links.nth(1)]) {
                await link.hover();
                await rangePage.keyboard.down("Control");
                await waitForPreview(rangePage);
                if (!targets.length) {
                    await rangePage.waitForFunction(() => typeof window.__finishPreviewEncoding === "function");
                    assert(await rangePage.evaluate(() => window.__snapshotStartedInPopup));
                }
                targets.push(await rangePage.locator(".academic-citation-popup__target").getAttribute("style"));
                await rangePage.keyboard.up("Control");
            }
            assert.notEqual(targets[0], targets[1]);
            assert.equal(await rangePage.evaluate(() => window.__baseRenders), 1);
            await rangePage.evaluate(() => window.__finishPreviewEncoding());
            assert.equal(await rangePage.evaluate(() => window.__loadingPreviews), 1,
                "the second destination can immediately display the already-rendered canvas");
            assert(await rangePage.evaluate(() => window.__rangeSent + 65536 < window.__rangedFixture.byteLength / 2));
            await links.first().click();
            await rangePage.waitForFunction(() => window.PDFViewerApplication.pdfViewer.currentPageNumber === 2);
            await rangePage.evaluate(() => window.PDFViewerApplication.pdfDocument.getData().then(() => undefined));
            await rangePage.keyboard.press("Alt+ArrowLeft");
            await rangePage.waitForFunction(() => window.PDFViewerApplication.pdfViewer.currentPageNumber === 1);
            const topic = rangePage.locator('input[name="Topic"]');
            const reviewed = rangePage.locator('input[name="Reviewed"]');
            const status = rangePage.locator('select[name="Status"]');
            assert.equal(await topic.inputValue(), "Before");
            assert.equal(await topic.isEditable(), false);
            await topic.press("Home");
            await topic.press("Shift+End");
            assert(await topic.evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd) === "Before"
                && input.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }))));
            await topic.press("x");
            assert.equal(await topic.inputValue(), "Before");
            assert(await reviewed.isChecked());
            assert(await reviewed.isDisabled());
            assert.equal(await status.inputValue(), "Final");
            assert(await status.isDisabled());
            assert.equal(await rangePage.locator('[data-annotation-id="15R"] a').count(), 0);
            let downloads = 0;
            rangePage.on("download", () => downloads++);
            await rangePage.evaluate(() => window.__loadRange(2, "range-after-readonly-form"));
            await rangePage.waitForFunction(() => window.__loadCompletions.some(result =>
                result.loadId === 2 && result.available
            ), undefined, { timeout: 8_000 });
            assert.equal(downloads, 0);
            await rangePage.evaluate(() => window.__loadRange(3, "range-before-replacement"));
            await waitForFirstPage(rangePage, 3);
            const beforeBlockedRead = await rangePage.evaluate(() => {
                const offset = window.__academicTestMessages.length;
                window.__blockRange = true;
                window.PDFViewerApplication.pdfDocument.getData().catch(() => {});
                return offset;
            });
            await rangePage.waitForFunction(offset => window.__academicTestMessages.slice(offset).some(message =>
                message.type === "document.rangeRequest" && message.loadId === 3
            ), beforeBlockedRead);
            await rangePage.evaluate(async pdfPath => {
                const data = await (await fetch(pdfPath)).arrayBuffer();
                window.postMessage({
                    type: "document.load", filename: "viewer-smoke.pdf", loadId: 4, data, isMissingRevision: false,
                    fingerprint: "range-replacement", preserveView: false
                }, "*");
            }, fixturePath);
            await waitForFirstPage(rangePage, 4);
            assert(await rangePage.evaluate(() => window.__academicTestMessages.some(message =>
                message.type === "document.rangeClose" && message.loadId === 3
            )));
            await rangePage.evaluate(async pdfPath => {
                const data = await (await fetch(pdfPath)).arrayBuffer();
                const { pdfjsAdapter: adapter } = await import("/assets/academic/pdfjsAdapter.js");
                const restore = adapter.restoreSidebarState;
                adapter.restoreSidebarState = () => {
                    adapter.restoreSidebarState = restore;
                    throw new Error("Injected viewer state restoration failure");
                };
                window.postMessage({
                    type: "document.load", filename: "viewer-smoke.pdf", loadId: 5, data, isMissingRevision: false,
                    fingerprint: "failed-restore", preserveView: true
                }, "*");
                window.__retryAfterRestore = () => window.postMessage({
                    type: "document.load", filename: "viewer-smoke.pdf", loadId: 6, data, isMissingRevision: false,
                    fingerprint: "recovered-restore", preserveView: false
                }, "*");
            }, fixturePath);
            await rangePage.waitForFunction(() => window.__loadCompletions.some(result =>
                result.loadId === 5 && !result.available
            ), undefined, { timeout: 8_000 });
            await rangePage.evaluate(() => window.__retryAfterRestore());
            await rangePage.waitForFunction(() => window.__loadCompletions.some(result =>
                result.loadId === 6 && result.available
            ), undefined, { timeout: 8_000 });
        } finally {
            await rangePage.close();
        }
    });

    viewerTest("concurrent range requests share the search prefetch frame and deliver independent bytes", async t => {
        const page = await openFixture(t);
        const result = await page.evaluate(async () => {
            const { createPdfRangeTransport } = await import("/assets/academic/pdfRangeTransport.js");
            const chunk = 65536, loadId = 93;
            const bytes = Uint8Array.from({ length: 12 * chunk }, (_, i) => Math.floor(i / chunk) + i % 127);
            const range = createPdfRangeTransport({
                size: bytes.length, data: bytes.slice(0, chunk).buffer, loadId, filename: "ranges.pdf",
            }, error => { throw error; });
            const requests = [];
            const read = ({ detail }) => {
                if (detail.type === "document.rangeRequest" && detail.loadId === loadId) {
                    requests.push([detail.begin, detail.length]);
                    window.postMessage({ type: "document.rangeData", loadId, requestId: detail.requestId,
                        data: bytes.slice(detail.begin, detail.begin + detail.length).buffer }, "*");
                }
            };
            window.addEventListener("academic-test-message", read);
            try {
                range.setSearchPrefetch(true);
                const delivered = [];
                const done = new Promise(resolve => range.transportReady(({ begin, chunk: data }) => {
                    const copy = structuredClone(data, { transfer: [data.buffer] });
                    delivered.push([begin / chunk, copy.length, copy.every((value, i) => value === bytes[begin + i])]);
                    if (delivered.length === 3) range.requestDataRange(3 * chunk, 4 * chunk);
                    if (delivered.length === 4) resolve();
                }));
                for (const i of [1, 2, 1]) range.requestDataRange(i * chunk, (i + 1) * chunk);
                await done;
                return { requests, delivered: delivered.sort() };
            } finally {
                range.abort();
                window.removeEventListener("academic-test-message", read);
            }
        });
        assert.deepEqual(result.requests, [[65536, 8 * 65536]]);
        assert.deepEqual(result.delivered, [1, 1, 2, 3].map(n => [n, 65536, true]));
    });
});

describe("Links and text selection", () => {
    viewerTest("PDF link strokes scale around the original clickable rectangle", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const pdf = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> /Annots [4 0 R 5 0 R 6 0 R] >>\nendobj\n",
            ...["S", "D", "U"].map((style, i) =>
                `${i + 4} 0 obj\n<< /Type /Annot /Subtype /Link /Rect [20 ${50 + i * 50} 120 ${80 + i * 50}] /BS << /W 2 /S /${style} >> /C [1 0 0] /Dest [3 0 R /Fit] >>\nendobj\n`),
        ]);
        await openTestPdf(reader, origin, "border-zoom", [...pdf]);
        for (const zoom of [0.75, 1.5]) {
            await reader.evaluate(zoom => { window.PDFViewerApplication.pdfViewer.currentScale = zoom; }, zoom);
            await reader.waitForFunction(expected => {
                const links = [...document.querySelectorAll(".annotationLayer .linkAnnotation")];
                return links.length === 3 && links.every(link => {
                    const stroke = getComputedStyle(link, "::after");
                    return Math.abs(parseFloat(stroke.top) + expected / 2) < 0.01
                        && stroke.borderBottomWidth === expected + "px" && stroke.pointerEvents === "none"
                        && getComputedStyle(link).borderBottomWidth === "0px"
                        && link.querySelector("a").getBoundingClientRect().width === link.getBoundingClientRect().width;
                });
            }, zoom * 4);
            const styles = await reader.locator(".annotationLayer .linkAnnotation").evaluateAll(links => links.map(link => {
                const stroke = getComputedStyle(link, "::after");
                return [link.dataset.annotationId, stroke.borderTopStyle, stroke.borderBottomStyle, stroke.borderBottomColor];
            }).sort());
            assert.deepEqual(styles, [
                ["4R", "solid", "solid", "rgb(255, 0, 0)"],
                ["5R", "dashed", "dashed", "rgb(255, 0, 0)"],
                ["6R", "none", "solid", "rgb(255, 0, 0)"],
            ]);
        }
    });

    viewerTest("selects the same text in both drag directions at PDF word boundaries", async t => {
        const page = await openFixture(t);
        const layer = page.locator('.page[data-page-number="1"] .textLayer');
        await layer.locator('span[dir="ltr"]').first().waitFor();
        // Poppler word bounds in viewer-smoke.pdf, in unscaled PDF points.
        const bounds = await layer.evaluate(el => {
            const word = "Academic";
            const span = [...el.querySelectorAll("span[dir]")].find(run => run.textContent.includes(word));
            const range = new Range();
            const start = span.textContent.indexOf(word);
            range.setStart(span.firstChild, start);
            range.setEnd(span.firstChild, start + word.length);
            const rect = range.getBoundingClientRect(), pageRect = el.getBoundingClientRect();
            const scale = window.PDFViewerApplication.pdfViewer.getPageView(0).viewport.scale;
            return [(rect.left - pageRect.left) / scale, (rect.right - pageRect.left) / scale, rect.height / scale];
        });
        for (const [i, target] of [226.01, 274.13, 13.68].entries()) {
            assert(Math.abs(bounds[i] - target) < 1.4, `PDF word geometry: ${bounds}`);
        }
        const points = await layer.evaluate(el => {
            const { left, top } = el.getBoundingClientRect();
            const scale = window.PDFViewerApplication.pdfViewer.getPageView(0).viewport.scale;
            return [[160.5, 63.5], [135.6, 79.2]].map(([x, y]) => [left + x * scale, top + y * scale]);
        });
        for (const [start, end] of [points, [...points].reverse()]) {
            await page.evaluate(() => getSelection().removeAllRanges());
            await page.mouse.move(...start);
            await page.mouse.down();
            await page.mouse.move(...end, { steps: 10 });
            await page.mouse.up();
            assert.equal(await page.evaluate(() => getSelection().toString().trim().replace(/\s+/g, " ")),
                "exercises the Academic PDF Viewer integration without");
        }
        await page.evaluate(() => getSelection().removeAllRanges());
    });

    viewerTest("idle cleanup preserves partial-word selections and closing releases their fonts", async t => {
        const reader = await browser.newPage({ deviceScaleFactor: 1.5 });
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "selection-fonts");
        const word = reader.locator('.page[data-page-number="1"] .textLayer span[dir]').filter({ hasText: "Academic" }).first();
        await word.waitFor();
        const bounds = () => word.evaluate(span => {
            const start = span.textContent.indexOf("Academic");
            const selection = getSelection();
            selection.setBaseAndExtent(span.firstChild, start + 4, span.firstChild, start + 1);
            const rect = selection.getRangeAt(0).getBoundingClientRect();
            return [rect.left, rect.right, rect.top, rect.bottom];
        });
        const before = await bounds();
        const family = await word.evaluate(span => span.style.fontFamily.split(",")[0].replaceAll('"', ""));
        for (let cycle = 0; cycle < 2; cycle++) {
            await reader.evaluate(async () => {
                const app = PDFViewerApplication;
                app.pdfViewer.cleanup();
                app.pdfThumbnailViewer?.cleanup();
                await app.pdfDocument.cleanup();
            });
            assert.deepEqual(await bounds(), before);
            assert.equal(await reader.evaluate(name => [...document.fonts].filter(face => face.family === name).length, family), 1);
        }
        await reader.evaluate(() => PDFViewerApplication.close());
        assert.equal(await reader.evaluate(name => [...document.fonts].some(face => face.family === name), family), false);
    });

    viewerTest("dragging from and to an internal link selects the printed text with previews on or off", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "link-selection");
        const link = reader.locator('.page[data-page-number="1"] .academic-citation-link').first();
        await link.waitFor();
        await link.scrollIntoViewIfNeeded();
        const box = await link.boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        const textX = x - 52;
        const dragAfterRelease = await reader.locator('.textLayer span[dir]').first().evaluate(span => {
            const pointer = { pointerId: 7, pointerType: "mouse", isPrimary: true, bubbles: true };
            span.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, button: 0, buttons: 1 }));
            const started = document.body.classList.contains("academicTextDrag");
            // The button was released outside the webview; only the returning pointermove is delivered.
            span.dispatchEvent(new PointerEvent("pointermove", { ...pointer, buttons: 0 }));
            return [started, document.body.classList.contains("academicTextDrag")];
        });
        assert.deepEqual(dragAfterRelease, [true, false]);
        for (const enabled of [true, false]) {
            await reader.evaluate(enabled => window.dispatchEvent(new MessageEvent("message", {
                data: { type: "linkPreview.configure", enabled, trigger: "hover", resolutionScale: 1 },
            })), enabled);
            if (!enabled) {
                await link.waitFor({ state: "detached" });
            }
            let expected;
            for (const [from, to] of [[textX, x], [x, textX]]) {
                await reader.evaluate(() => getSelection().removeAllRanges());
                await reader.mouse.move(from, y);
                await reader.mouse.down();
                await reader.mouse.move(to, y, { steps: 10 });
                if (enabled && to === x) {
                    await reader.waitForTimeout(300); // Dwell over the link while still selecting text.
                    assert.equal(await reader.locator(".academic-citation-popup.is-open").count(), 0);
                }
                await reader.mouse.up();
                const text = await reader.evaluate(() => getSelection().toString());
                assert(text.length > 2 && text.length < 25 && text.includes("2"), JSON.stringify(text));
                expected ??= text;
                assert.equal(text, expected);
            }
        }
        await reader.mouse.click(x, y);
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 2);
    });
});

describe("Search and reading state", () => {
    viewerTest("find highlights the printed word after a linked text run at different zoom levels", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        // Reproduce PDF.js assigning a link to its text run before the geometry pass.
        await reader.addInitScript(() => document.addEventListener("webviewerloaded", () => {
            const app = window.PDFViewerApplication;
            void app.initializedPromise.then(() => app.eventBus.on("textlayerrendered", ({ source }) => {
                const runs = source.textLayer.div.querySelectorAll("span[dir]");
                [...runs].find(run => run.textContent === "20")?.removeAttribute("role");
            }));
        }));
        await openTestPdf(reader, origin, "find-word-bounds");
        await reader.keyboard.press("Control+f");
        await reader.locator("#findInput").fill("linked");
        const match = reader.locator('.page[data-page-number="1"] .highlight.selected');
        for (const zoom of [0.75, 2]) {
            await reader.evaluate(zoom => { PDFViewerApplication.pdfViewer.currentScale = zoom; }, zoom);
            await match.waitFor();
            const bounds = await match.evaluate(el => {
                const layer = el.closest(".textLayer").getBoundingClientRect();
                const scale = PDFViewerApplication.pdfViewer.getPageView(0).viewport.scale;
                const rect = el.getBoundingClientRect();
                return [(rect.left - layer.left) / scale, (rect.right - layer.left) / scale];
            });
            // Poppler word bounds in viewer-smoke.pdf, including tolerance for the highlight's 1px padding.
            assert(Math.abs(bounds[0] - 220.59) < 1.5 && Math.abs(bounds[1] - 251.17) < 1.5,
                `PDF search bounds at ${zoom}: ${bounds}`);
        }
    });

    viewerTest("selection and search use the PDF glyph advances inside a kerned text run", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const bytes = createTextPdf("BT /F1 12 Tf 72 704 Td [(A) -90 (B) -90 (C) -90 (D) 90 (E) 90 (F) 90 (G)] TJ ET");
        await openTestPdf(reader, origin, "kerned-selection", [...bytes]);
        await reader.evaluate(() => { PDFViewerApplication.pdfViewer.currentScale = 0.5; });
        const run = reader.locator('.textLayer span[dir]').filter({ hasText: "ABCDEFG" });
        await run.waitFor();
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.getPageView(0).textLayer.div.dataset.pdfSelectionFonts !== undefined);
        // Helvetica at 12pt: A and B advance 8.004pt each, C and D advance 8.664pt.
        // The first three TJ adjustments each insert another 1.08pt.
        const points = await run.evaluate(el => {
            const page = el.closest(".textLayer").getBoundingClientRect();
            const scale = PDFViewerApplication.pdfViewer.getPageView(0).viewport.scale;
            const y = el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2;
            return [90.3, 108.4].map(x => [page.left + x * scale, y]);
        });
        for (const [start, end] of [points, [...points].reverse()]) {
            await reader.evaluate(() => getSelection().removeAllRanges());
            await reader.mouse.move(...start);
            await reader.mouse.down();
            await reader.mouse.move(...end, { steps: 6 });
            await reader.mouse.up();
            assert.equal(await reader.evaluate(() => getSelection().toString()), "CD");
        }
        await reader.keyboard.press("Control+f");
        await reader.locator("#findInput").fill("CD");
        const match = run.locator(".highlight.selected");
        await match.waitFor();
        const [left, right] = await match.evaluate(hit => {
            const div = hit.closest("span[dir]");
            const rect = div.getBoundingClientRect();
            const css = getComputedStyle(hit, "::before");
            const scaleX = rect.width / parseFloat(getComputedStyle(div).width);
            const page = div.closest(".textLayer").getBoundingClientRect();
            const scale = PDFViewerApplication.pdfViewer.getPageView(0).viewport.scale;
            const left = (rect.left - page.left + parseFloat(css.left) * scaleX) / scale;
            return [left, left + parseFloat(css.width) * scaleX / scale];
        });
        assert(Math.abs(left - 90.168) < 0.2 && Math.abs(right - 108.576) < 0.2, `Painted match: ${left}, ${right}`);
        assert.equal(await reader.evaluate(async () => {
            const page = await PDFViewerApplication.pdfDocument.getPage(1);
            return (await page.getTextContent()).items.some(item => item.glyphEdges);
        }), false);
    });

    viewerTest("find follows a rotated baseline and highlights each line of a phrase separately", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const bytes = createTextPdf("BT /F1 12 Tf 72 704 Td (short words cross) Tj 0 -16 Td (line boundaries) Tj ET\n"
            + "BT /F1 20 Tf 0 1 -1 0 42 100 Tm (Side caption with rotated words 2026) Tj ET");
        await openTestPdf(reader, origin, "find-rotated-phrase", [...bytes]);
        await reader.keyboard.press("Control+f");
        const input = reader.locator("#findInput");
        const hits = reader.locator(".textLayer .highlight.selected");
        // Printed word boxes from Poppler, in unscaled page coordinates.
        const cases = [
            ["2026", [[27.64, 364.06, 46.14, 408.54]]],
            ["cross line", [[137.35, 79.38, 166.02, 90.48], [72, 95.38, 90.67, 106.48]]],
        ];
        for (const zoom of [1, 2]) {
            await reader.evaluate(z => { PDFViewerApplication.pdfViewer.currentScale = z; }, zoom);
            for (const [query, expected] of cases) {
                await input.fill(query);
                await reader.waitForFunction(q => [...document.querySelectorAll(".textLayer .highlight.selected")]
                    .map(hit => hit.textContent).join(" ") === q, query);
                const boxes = await hits.evaluateAll(elements => elements.map(el => {
                    const page = el.closest(".textLayer").getBoundingClientRect();
                    const scale = PDFViewerApplication.pdfViewer.getPageView(0).viewport.scale;
                    const r = el.getBoundingClientRect();
                    return [(r.left - page.left) / scale, (r.top - page.top) / scale,
                        (r.right - page.left) / scale, (r.bottom - page.top) / scale];
                }));
                for (const [i, box] of boxes.entries()) {
                    assert(box.every((edge, j) => Math.abs(edge - expected[i][j]) < 2),
                        `${query} at ${zoom}: ${box} vs ${expected[i]}`);
                }
            }
        }
    });

    viewerTest("find starts on the reading page, then wraps and completes the native match counts", async t => {
        const reader = await browser.newPage();
        reader.setDefaultTimeout(6000);
        t.after(() => reader.close());
        const content = "BT /F1 14 Tf 52 700 Td (alpha beta alpha caf\\351) Tj ET";
        const bytes = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R] /Count 5 /MediaBox [0 0 612 792] >>\nendobj\n",
            ...Array.from({ length: 5 }, (_, i) => `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 8 0 R >> >> /Contents 9 0 R >>\nendobj\n`),
            "8 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n",
            `9 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`
        ]);
        const trackSearch = async () => {
            const app = PDFViewerApplication;
            const gate = Promise.withResolvers();
            window.__readPages = [];
            window.__releaseSearch = gate.resolve;
            for (let n = 1; n <= app.pdfDocument.numPages; n++) {
                const page = await app.pdfDocument.getPage(n);
                const read = page.getTextContent.bind(page);
                page.getTextContent = async options => {
                    if (options?.disableNormalization) {
                        window.__readPages.push(n);
                        if (n === 1) await gate.promise;
                    }
                    return read(options);
                };
            }
            app.pdfViewer.currentPageNumber = 4;
            app.findBar.open();
        };
        await openTestPdf(reader, origin, "search-order", [...bytes]);
        await reader.evaluate(trackSearch);
        const find = reader.locator("#findInput");
        await find.fill("alpha");
        await reader.waitForFunction(() => window.__readPages.length > 0);
        assert.equal(await reader.evaluate(() => window.__readPages[0]), 4);
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.pageIdx === 3);
        await find.press("Enter");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.matchIdx === 1);
        await find.press("Enter");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.pageIdx === 4);
        await reader.evaluate(() => window.__releaseSearch());
        await reader.waitForFunction(() => PDFViewerApplication.findController.pageMatches.filter(Array.isArray).length === 5);
        assert.deepEqual(await reader.evaluate(() => PDFViewerApplication.findController.pageMatches.map(m => m.length)), [2, 2, 2, 2, 2]);
        const pasted = await reader.evaluate(async () => {
            const { findBar, findController, eventBus } = PDFViewerApplication;
            await new Promise(resolve => requestAnimationFrame(resolve));
            window.__countUpdates = [];
            eventBus.on("updatefindmatchescount", event => window.__countUpdates.push(event.matchesCount));
            findBar.findField.value = "cafe";
            findBar.findField.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: "cafe" }));
            await new Promise(resolve => setTimeout(resolve, 0));
            return findController.pageMatches.map(m => m.length);
        });
        assert.deepEqual(pasted, [1, 1, 1, 1, 1]);
        await reader.waitForFunction(() => window.__countUpdates.length > 0);
        assert.deepEqual(await reader.evaluate(() => window.__countUpdates), [{ current: 5, total: 5 }]);
        await find.press("Enter");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.pageIdx === 0);
        await find.press("Shift+Enter");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.pageIdx === 4);
        assert.equal(await reader.evaluate(() => window.__readPages.length), 5);

        await openTestPdf(reader, origin, "backward-search", [...bytes]);
        await reader.evaluate(trackSearch);
        await find.evaluate(field => { field.value = "alpha"; });
        await find.press("Shift+Enter");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.pageIdx === 3
            && PDFViewerApplication.findController.selected.matchIdx === 1);
        assert.deepEqual(await reader.evaluate(() => window.__readPages.slice(0, 2)), [4, 3]);
        await reader.evaluate(() => window.__releaseSearch());
    });

    viewerTest("restores a tab's find options, match and navigation after its reader is recreated", async t => {
        const reader = await browser.newPage({ viewport: { width: 850, height: 380 } });
        reader.setDefaultTimeout(6000);
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "session");
        const find = reader.locator("#findInput");
        const action = name => reader.evaluate(action => window.postMessage({ type: "reader.action", action }, "*"), name);
        await reader.keyboard.press("Control+f");
        await find.fill("the");
        await reader.locator('label[for="findEntireWord"]').click();
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.matchIdx === 0);
        await find.press("Enter");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.matchIdx === 1);
        await openTestPdf(reader, origin, "session");
        assert(await find.isVisible());
        assert.equal(await find.inputValue(), "the");
        assert(await reader.locator("#findEntireWord").isChecked());
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.matchIdx === 1);
        await find.press("Escape");
        // The workbench resolves these bindings. PDF.js must not also act on the physical key.
        for (const key of ["Control+g", "Meta+g", "Meta+Shift+g"]) {
            await reader.keyboard.press(key);
            assert.equal(await reader.evaluate(() => PDFViewerApplication.findController.selected.matchIdx), 1, key);
        }
        await action("findNext");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.matchIdx === 2);
        await action("findPrevious");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.matchIdx === 1);
        assert(await find.isHidden());
        const link = reader.locator('.page[data-page-number="1"] .academic-citation-link').first();
        await link.click();
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 2);
        await reader.waitForFunction(() => JSON.parse(localStorage.getItem("pdfjs.history") || "{}").files
            ?.some(file => file.fingerprint === "session" && file.page === 2));
        await openTestPdf(reader, origin, "session");
        assert.equal(await find.isVisible(), false);
        await reader.keyboard.press("Alt+ArrowLeft");
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 1);
        await action("findPrevious");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.pageIdx === 0
            && PDFViewerApplication.findController.selected.matchIdx === 0);
        assert(await find.isHidden());
        await action("findNext");
        await reader.keyboard.press("Control+f");
        await reader.waitForFunction(() => PDFViewerApplication.findController.selected.matchIdx === 1);
        await openTestPdf(reader, origin, "different-document");
        assert.equal(await find.inputValue(), "");
        await action("findNext");
        await find.waitFor({ state: "visible" });
        assert.equal(await reader.evaluate(() => PDFViewerApplication.findController.state), null);
    });

    viewerTest("reserves space for narrow search and restores the tab's sidebar", async t => {
        const reader = await browser.newPage({ viewport: { width: 398, height: 540 } });
        reader.setDefaultTimeout(5000);
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "sidebar-session");
        await reader.keyboard.press("Control+f");
        const find = reader.locator("#findInput");
        await find.fill("citation");
        const options = reader.getByRole("button", { name: "Find options" });
        assert(await options.evaluate(async button => {
            const mask = getComputedStyle(button, "::before").maskImage;
            const url = mask.match(/^url\("(.*)"\)$/)?.[1];
            return url && (await fetch(url)).ok;
        }));
        assert.equal(await reader.locator('label[for="findEntireWord"]').isVisible(), false);
        const uncovered = () => reader.waitForFunction(() => {
            const bar = document.getElementById("findbar").getBoundingClientRect();
            const match = document.querySelector(".textLayer .highlight.selected")?.getBoundingClientRect();
            return match && match.top >= bar.bottom && match.bottom < innerHeight && bar.right <= innerWidth;
        });
        await uncovered();
        await options.click();
        assert(await reader.locator('label[for="findEntireWord"]').isVisible());
        await uncovered();
        await find.press("Escape");
        await reader.locator("#viewsManagerToggleButton").click();
        await reader.locator('#thumbnailsView .thumbnailImageContainer[page-number="2"]').press("Enter");
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 2
            && !PDFViewerApplication.viewsManager.isOpen);
        await reader.locator("#viewsManagerToggleButton").click();
        await reader.locator("#viewsManagerSelectorButton").click();
        await reader.locator("#outlinesViewMenu").click();
        await openTestPdf(reader, origin, "sidebar-session");
        const sidebarState = () => reader.evaluate(async () => (await import("/assets/academic/pdfjsAdapter.js")).pdfjsAdapter.getSidebarState());
        assert.deepEqual(await sidebarState(), { view: "outline", isOpen: true });
        await reader.locator("#outlinesView a").first().click();
        await reader.waitForFunction(() => !PDFViewerApplication.viewsManager.isOpen);
        await openTestPdf(reader, origin, "different-sidebar-session");
        assert.deepEqual(await sidebarState(), { view: "pages", isOpen: false });
    });

    viewerTest("starts find with a selected term and reuses the query with no selection", async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        await openTestPdf(page, origin, "find-selection");
        const find = page.locator("#findInput");
        await page.keyboard.press("Control+f");
        await find.fill("network");
        await page.keyboard.press("Escape");
        await page.evaluate(() => {
            const container = document.getElementById("viewerContainer");
            container.focus();
            const walker = document.createTreeWalker(container.querySelector(".textLayer"), NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
                const node = walker.currentNode;
                const offset = node.textContent.indexOf("Academic");
                if (offset !== -1) {
                    getSelection().setBaseAndExtent(node, offset + 8, node, offset);
                    return;
                }
            }
            throw Error("Missing test word");
        });
        await page.keyboard.press("Control+f");
        assert.equal(await find.inputValue(), "Academic");
        await page.waitForFunction(() => PDFViewerApplication.findController.state?.query === "Academic"
            && Number(JSON.parse(document.querySelector("#findResultsCount").dataset.l10nArgs || "{}").total) > 0);
        await page.keyboard.press("Escape");
        await page.evaluate(() => getSelection().removeAllRanges());
        await page.keyboard.press("Control+f");
        assert.equal(await find.inputValue(), "Academic");
        await page.keyboard.press("Escape");
    });

    viewerTest("restores each file's zoom, scrolling and spread when the webview is recreated", async t => {
        const context = await browser.newContext();
        t.after(() => context.close());
        const reader = await context.newPage();
        async function setZoom(target, file, mode, stored) {
            await target.locator("#scaleSelect").selectOption(mode);
            await target.waitForFunction(([file, stored]) => JSON.parse(localStorage.getItem("pdfjs.history")).files
                .some(entry => entry.fingerprint === file && entry.zoom === stored), [file, stored]);
        }
        assert.equal(await openTestPdf(reader, origin, "reader-A"), "auto");
        const side = await context.newPage();
        assert.equal(await openTestPdf(side, origin, "reader-B"), "auto");
        await setZoom(side, "reader-B", "page-width", "page-width");
        await reader.bringToFront();
        await setZoom(reader, "reader-A", "2", 200);
        for (const id of ["scrollPage", "spreadOdd"]) {
            await reader.locator("#secondaryToolbarToggleButton").click();
            await reader.locator("#" + id).click();
        }
        await reader.waitForFunction(() => JSON.parse(localStorage.getItem("pdfjs.history")).files
            .some(entry => entry.fingerprint === "reader-A" && entry.scrollMode === 3 && entry.spreadMode === 1));
        const layout = page => page.evaluate(() => {
            const { scrollMode, spreadMode } = PDFViewerApplication.pdfViewer;
            return [scrollMode, spreadMode];
        });
        await side.bringToFront();
        assert.equal(await openTestPdf(side, origin, "reader-B"), "page-width");
        assert.deepEqual(await layout(side), [0, 0]);
        await reader.bringToFront();
        assert.equal(await openTestPdf(reader, origin, "reader-A"), "2");
        assert.deepEqual(await layout(reader), [3, 1]);
    });

    viewerTest("keeps fit-to-width and the PDF reading position when returning to a resized editor", async t => {
        const page = await browser.newPage({ viewport: { width: 1100, height: 390 } });
        t.after(() => page.close());
        await openTestPdf(page, origin, "resized-history");
        await page.locator("#scaleSelect").selectOption("page-width");
        const link = page.locator('.page[data-page-number="1"] .academic-citation-link').first();
        await link.scrollIntoViewIfNeeded();
        await link.evaluate(anchor => {
            const { container } = PDFViewerApplication.pdfViewer;
            container.scrollTop += anchor.getBoundingClientRect().top - container.getBoundingClientRect().top - 40;
        });
        const location = () => page.evaluate(() => {
            const viewer = PDFViewerApplication.pdfViewer;
            viewer.update();
            return { scale: viewer.currentScale, mode: viewer.currentScaleValue, top: viewer._location.top, scroll: viewer.container.scrollTop,
                overflow: viewer.container.scrollWidth - viewer.container.clientWidth };
        });
        const before = await location();
        assert(before.scroll > 0);
        await link.click();
        await page.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 2);
        await page.setViewportSize({ width: 700, height: 390 });
        await page.waitForFunction(old => PDFViewerApplication.pdfViewer.currentScale < old, before.scale);
        await page.keyboard.press("Alt+ArrowLeft");
        await page.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 1);
        const back = await location();
        assert.equal(back.mode, "page-width");
        assert.equal(back.overflow, 0);
        assert(Math.abs(back.top - before.top) < 2, JSON.stringify({ before, back }));
        await page.setViewportSize({ width: 850, height: 390 });
        await page.waitForFunction(old => PDFViewerApplication.pdfViewer.currentScale > old, back.scale);
        await page.keyboard.press("Alt+ArrowRight");
        await page.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 2);
    });
});

describe("Copy and navigation", () => {
    viewerTest("copies wrapped prose without margin labels and preserves ambiguous hyphens and body numbers", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const line = (x, y, size, text) => "BT /F1 " + size + " Tf " + x + " " + y + " Td (" + text + ") Tj ET\n";
        const stream = line(90, 730, 12, "An experimental observation.") +
            line(90, 690, 12, "The result was Ex-") + line(45, 690, 7, "1") +
            line(90, 675, 12, "perimental evidence at low-") + line(45, 675, 7, "2") +
            line(90, 660, 12, "dimensional scale.") + line(45, 660, 7, "3") +
            line(90, 615, 12, "2. Equation x = 17.") +
            line(340, 690, 12, "Second column.");
        await openTestPdf(reader, origin, "wrapped-words", [...createTextPdf(stream)]);
        await reader.waitForFunction(() => document.querySelector(".textLayer")?.textContent.includes("Second column."));
        const raw = await reader.evaluate(() => {
            const spans = [...document.querySelectorAll(".textLayer span[dir]")];
            const start = spans.find(span => span.textContent.includes("Ex-")).firstChild;
            const end = spans.find(span => span.textContent.includes("Second column.")).firstChild;
            // PDF.js removes this role when associating a text span with an accessible link.
            start.parentElement.removeAttribute("role");
            getSelection().setBaseAndExtent(end, end.length, start, start.textContent.indexOf("Ex-"));
            start.parentElement.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
            return getSelection().toString();
        });
        assert(raw.includes("Ex-") && raw.includes("1"));
        assert.equal(await reader.locator("#viewer").evaluate(el => JSON.parse(el.dataset.vscodeContext || "{}").academicPdfTextSelected), true);
        await reader.evaluate(() => window.postMessage({ type: "selection.copyParagraph", requestId: 1 }, "*"));
        const result = await reader.waitForFunction(() => window.__academicTestMessages.find(m => m.type === "selection.paragraph"));
        const paragraph = "Experimental evidence at low-dimensional scale.\n\n2. Equation x = 17.\n\nSecond column.";
        assert.equal((await result.jsonValue()).text, paragraph);
        const copy = () => reader.evaluate(() => {
            const data = new DataTransfer();
            getSelection().getRangeAt(0).startContainer.parentElement.dispatchEvent(new ClipboardEvent("copy", {
                bubbles: true, cancelable: true, clipboardData: data
            }));
            return data.getData("text/plain");
        });
        const setMode = copyMode => reader.evaluate(mode => window.dispatchEvent(new MessageEvent("message", {
            data: { type: "selection.configure", copyMode: mode }
        })), copyMode);
        assert.equal(await copy(), paragraph);
        // The search box still owns its copy operation even with a PDF range present.
        assert(await reader.locator("#findInput").evaluate(input => input.dispatchEvent(new ClipboardEvent("copy", {
            bubbles: true, cancelable: true, clipboardData: new DataTransfer()
        }))));
        await setMode("original");
        assert.equal(await copy(), raw);
        await setMode("paragraph");
        assert.equal(await copy(), paragraph);
        assert.equal(await reader.evaluate(() => getSelection().toString()), raw);
    });

    viewerTest("joins a sentence across pages and keeps paragraph, column and list boundaries", async t => {
        const reader = await browser.newPage({ viewport: { width: 900, height: 1000 } });
        t.after(() => reader.close());
        const line = (x, y, text) => `BT /F1 15 Tf ${x} ${y} Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET\n`;
        await openTestPdf(reader, origin, "cross-page-copy", [...createTextPdf(
            line(60, 55, "The result is") + line(302, 20, "1"),
            line(60, 740, "statistically significant.") + line(60, 55, "End of paragraph."),
            line(60, 740, "another paragraph.") + line(60, 55, "At the column break"),
            line(310, 740, "another column begins.") + line(60, 55, "Items include"),
            line(60, 740, "a) an example.")
        )]);
        await reader.evaluate(() => { PDFViewerApplication.pdfViewer.currentScale = 0.5; });
        for (const [i, expected] of [
            "The result is statistically significant.", "End of paragraph.\n\nanother paragraph.",
            "At the column break\n\nanother column begins.", "Items include\n\na) an example."
        ].entries()) {
            await reader.evaluate(n => { PDFViewerApplication.pdfViewer.currentPageNumber = n; }, i + 1);
            const first = reader.locator(`.page[data-page-number="${i + 1}"] .textLayer span[dir]`).filter({ hasText: /[a-z]/i }).last();
            const last = reader.locator(`.page[data-page-number="${i + 2}"] .textLayer span[dir]`).first();
            await first.waitFor();
            await last.waitFor();
            assert.equal(await first.evaluate((span, end) => {
                getSelection().setBaseAndExtent(span.firstChild, 0, end.firstChild, end.firstChild.length);
                const data = new DataTransfer();
                span.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: data }));
                return data.getData("text/plain");
            }, await last.elementHandle()), expected);
        }
    });

    viewerTest("shows a parse failure and clears it on a successful reload", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "valid-before-truncation");
        await reader.evaluate(() => window.postMessage({ type: "document.load", filename: "paper.pdf", loadId: 2,
            data: new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog").buffer,
            fingerprint: "truncated", isMissingRevision: false, preserveView: true }, "*"));
        const status = reader.locator("#academicPdfDocumentState");
        await status.waitFor();
        assert.equal(await status.textContent(), "Unable to open the PDF. Use PDF: Reload to try again.");
        await reader.evaluate(async file => window.postMessage({ type: "document.load", filename: "paper.pdf", loadId: 3,
            data: await (await fetch(file)).arrayBuffer(), fingerprint: "restored", isMissingRevision: false, preserveView: true
        }, "*"), fixturePath);
        await waitForFirstPage(reader, 3);
        assert(await status.isHidden());
        await reader.evaluate(() => {
            window.postMessage({ type: "synctex.forward", requestId: "failed-load", loadId: 4, pageNumber: 1, x: 72, y: 72 }, "*");
            window.postMessage({ type: "document.loadError", loadId: 4 }, "*");
        });
        await reader.waitForFunction(() => window.__academicTestMessages.some(m =>
            m.type === "synctex.forwardResult" && m.requestId === "failed-load" && m.status === "rejected"));
    });

    viewerTest("reader commands select a page, search the PDF outline and change zoom", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const pdf = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [0 << /S /r >>] >> /Outlines 5 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 612 792] >>\nendobj\n",
            "3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n",
            "4 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n",
            "5 0 obj\n<< /Type /Outlines /First 6 0 R /Last 6 0 R /Count 1 >>\nendobj\n",
            "6 0 obj\n<< /Title (Compatibility) /Parent 5 0 R /Dest [3 0 R /Fit] >>\nendobj\n",
        ]);
        await openTestPdf(reader, origin, "reader-commands", [...pdf]);
        const action = action => reader.evaluate(action => window.postMessage({ type: "reader.action", action }, "*"), action);
        await action("goToPage");
        await reader.waitForFunction(() => document.activeElement?.id === "pageNumber");
        await reader.locator("#pageNumber").fill("ii");
        await reader.keyboard.press("Enter");
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 2);
        await action("goToSection");
        await reader.getByRole("searchbox").fill("compatibility");
        await reader.waitForFunction(() => document.querySelector(".academic-section-picker select")?.options.length === 1);
        await reader.keyboard.press("Enter");
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 1);
        await reader.evaluate(() => window.postMessage({ type: "reader.setZoom", zoom: 1.5 }, "*"));
        await reader.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "reader.scale" && m.scale === 1.5));
        await action("zoomIn");
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentScale > 1.5);
        await action("zoomOut");
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentScale <= 1.5);
    });

    const pagePosition = reader => reader.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const viewer = PDFViewerApplication.pdfViewer;
        const { container, currentPageNumber, currentScale } = viewer;
        const page = viewer.getPageView(currentPageNumber - 1).div.getBoundingClientRect();
        const left = container.getBoundingClientRect().left + container.clientLeft;
        const offset = page.left + page.width / 2 - (left + container.clientWidth / 2);
        return { offset, currentPageNumber, currentScale, top: container.scrollTop };
    });

    viewerTest("centers the current page horizontally without changing zoom, vertical position or history", async t => {
        const reader = await openFixture(t);
        for (const mode of [0, 1]) { // Vertical and horizontal scrolling.
            await reader.evaluate(mode => {
                const viewer = PDFViewerApplication.pdfViewer;
                viewer.scrollMode = mode;
                viewer.currentScale = 3;
                viewer.currentPageNumber = 2;
                viewer.container.scrollTop += 100;
                viewer.container.scrollLeft = viewer.container.scrollWidth;
            }, mode);
            const { offset, ...before } = await pagePosition(reader);
            assert(Math.abs(offset) > 50 && before.currentPageNumber === 2 && before.top > 0);
            await reader.evaluate(() => window.dispatchEvent(new MessageEvent("message", {
                data: { type: "reader.action", action: "centerHorizontally" }
            })));
            const { offset: centered, ...after } = await pagePosition(reader);
            assert(Math.abs(centered) < 1, `horizontal offset: ${centered}`);
            assert.deepEqual(after, before);
            await reader.keyboard.press("Alt+ArrowLeft");
            assert.equal(await reader.evaluate(() => PDFViewerApplication.pdfViewer.currentPageNumber), 1);
        }
    });

    viewerTest("preserves horizontal centering through zoom controls, split resizing and the sidebar", async t => {
        const reader = await openFixture(t);
        const centered = async () => {
            const position = await pagePosition(reader);
            assert(Math.abs(position.offset) <= 1, JSON.stringify(position));
        };
        await reader.locator("#scaleSelect").selectOption("3");
        await centered();
        await reader.evaluate(() => {
            window.forwardedZoomKeys = [];
            window.addEventListener("keydown", event => {
                if (event.ctrlKey && ["=", "+", "-"].includes(event.key)) window.forwardedZoomKeys.push(event.key);
            });
        });
        await reader.keyboard.press("Control+=");
        assert((await pagePosition(reader)).currentScale > 3);
        await centered();
        await reader.keyboard.press("Control+-");
        assert.equal((await pagePosition(reader)).currentScale, 3);
        await centered();
        assert.deepEqual(await reader.evaluate(() => window.forwardedZoomKeys), []);
        await reader.locator("#zoomInButton").click();
        await centered();
        await reader.evaluate(() => window.postMessage({ type: "reader.setZoom", zoom: 4 }, "*"));
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentScale === 4
            && PDFViewerApplication.pdfViewer.getPageView(0).renderingState === 3);
        await centered();
        for (const width of [900, 1280, 512, 1600, 1280]) {
            await reader.setViewportSize({ width, height: 720 });
            await centered();
        }
        const fullWidth = await reader.locator("#viewerContainer").evaluate(container => container.clientWidth);
        for (const open of [true, false]) {
            await reader.locator("#viewsManagerToggleButton").click();
            const width = await reader.locator("#viewerContainer").evaluate(async container => {
                await Promise.all(container.getAnimations().map(animation => animation.finished));
                return container.clientWidth;
            });
            assert.equal(width < fullWidth, open);
            await centered();
        }
        await reader.locator("#scaleSelect").selectOption("2");
        await reader.setViewportSize({ width: 800, height: 720 });
        await centered();
    });

    viewerTest("widening a split distinguishes a centered page from reading at the right edge", async t => {
        const reader = await openFixture(t);
        // Zoom and scroll in the same turn as the split, before layout and canvas rounding settle.
        await reader.evaluate(() => {
            const viewer = PDFViewerApplication.pdfViewer;
            viewer.container.style.width = "512px";
            window.dispatchEvent(new MessageEvent("message", { data: { type: "reader.setZoom", zoom: 3 } }));
            viewer.container.scrollTop = viewer.getPageView(1).div.offsetTop + 100;
            viewer.update();
        });
        await reader.setViewportSize({ width: 512, height: 720 });
        await reader.evaluate(() => { PDFViewerApplication.pdfViewer.container.style.width = ""; });
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.getPageView(1).renderingState === 3);
        const position = await pagePosition(reader);
        assert.equal(position.currentPageNumber, 2);
        assert.equal(position.currentScale, 3);
        assert(Math.abs(position.offset) <= 1, JSON.stringify(position));
        await reader.setViewportSize({ width: 1330, height: 720 });
        assert(Math.abs((await pagePosition(reader)).offset) <= 1);

        await reader.setViewportSize({ width: 512, height: 720 });
        await pagePosition(reader);
        const width = await reader.evaluate(() => {
            const { container } = PDFViewerApplication.pdfViewer;
            container.scrollLeft = container.scrollWidth;
            // The new right edge coincides with the old center position.
            return Math.round((container.scrollWidth + container.clientWidth) / 2);
        });
        await pagePosition(reader);
        await reader.setViewportSize({ width, height: 720 });
        assert((await pagePosition(reader)).offset < -100);
    });

    viewerTest("preserves a manual pan and offers horizontal centering in More at both widths", async t => {
        const reader = await openFixture(t);
        await reader.locator("#scaleSelect").selectOption("3");
        for (const width of [1100, 398]) {
            await reader.evaluate(() => { PDFViewerApplication.pdfViewer.container.scrollLeft = 60; });
            await reader.setViewportSize({ width, height: 720 });
            const panned = await pagePosition(reader);
            assert(Math.abs(panned.offset) > 100);
            assert.equal(await reader.evaluate(() => PDFViewerApplication.pdfViewer.container.scrollLeft), 60);
            await reader.evaluate(() => window.dispatchEvent(new MessageEvent("message", {
                data: { type: "reader.action", action: "zoomIn" }
            })));
            const { offset, ...before } = await pagePosition(reader);
            assert(before.currentScale > panned.currentScale);
            assert(Math.abs(offset) > 100);
            await reader.locator("#secondaryToolbarToggleButton").click();
            const button = reader.getByRole("button", { name: "Center Horizontally", exact: true });
            assert(await reader.locator("#academicFitWidth").isVisible());
            assert.equal(await button.locator("kbd").textContent(), process.platform === "darwin" ? "Option+Home" : "Alt+Home");
            await button.click();
            assert.equal(await reader.locator("#secondaryToolbar").isVisible(), false);
            const { offset: centered, ...after } = await pagePosition(reader);
            assert(Math.abs(centered) <= 1);
            assert.deepEqual(after, before);
            assert(await reader.locator("#viewerContainer").evaluate(el => document.activeElement === el));
        }
    });

    viewerTest("skips removed pages in both directions after a shorter PDF replaces the original", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const pdf = count => [...createTextPdf(...Array(count).fill("BT /F1 12 Tf 72 720 Td (Text) Tj ET"))];
        await openTestPdf(reader, origin, "recompiled", pdf(5));
        await reader.evaluate(() => {
            for (const n of [2, 5, 3, 4, 1]) PDFViewerApplication.pdfLinkService.goToPage(n);
        });
        await reader.keyboard.press("Alt+ArrowLeft");
        await reader.keyboard.press("Alt+ArrowLeft");
        await reader.evaluate(bytes => {
            window.__opened = false;
            window.postMessage({ type: "document.load", filename: "paper.pdf", loadId: 2, data: Uint8Array.from(bytes).buffer,
                fingerprint: "recompiled", isMissingRevision: false, preserveView: true }, "*");
        }, pdf(3));
        await reader.waitForFunction(() => window.__opened);
        const current = () => reader.evaluate(() => PDFViewerApplication.pdfViewer.currentPageNumber);
        assert.equal(await current(), 3);
        await reader.keyboard.press("Alt+ArrowLeft");
        assert.equal(await current(), 2);
        await reader.locator("#pageNumber").fill("99");
        await reader.keyboard.press("Enter");
        assert.equal(await current(), 2);
        await reader.keyboard.press("Alt+ArrowRight");
        assert.equal(await current(), 3);
        await reader.keyboard.press("Alt+ArrowRight");
        assert.equal(await current(), 1);
    });

    viewerTest("keeps the document still while the section picker is open", async t => {
        const reader = await openFixture(t);
        await reader.locator("#next").click();
        const before = await pagePosition(reader);
        await reader.evaluate(() => window.postMessage({ type: "reader.action", action: "goToSection" }, "*"));
        const input = reader.getByRole("searchbox");
        await input.waitFor();
        await reader.keyboard.press("Control+f");
        await reader.keyboard.press("Control+=");
        assert(await reader.locator("#findInput").isHidden());
        await reader.keyboard.press("Alt+ArrowLeft");
        await input.dispatchEvent("wheel", { ctrlKey: true, deltaY: -25 });
        await reader.evaluate(() => {
            for (const data of [{ type: "reader.setZoom", zoom: 2 }, { type: "reader.action", action: "zoomIn" }]) {
                window.dispatchEvent(new MessageEvent("message", { data }));
            }
        });
        assert.deepEqual(await pagePosition(reader), before);
        await reader.keyboard.press("Escape");
        await input.waitFor({ state: "hidden" });
        await reader.keyboard.press("Alt+ArrowLeft");
        assert.equal((await pagePosition(reader)).currentPageNumber, 1);
    });

    viewerTest("routes workbench shortcuts and restores PDF navigation history", async t => {
        const page = await openFixture(t);
        await page.keyboard.press("Control+P");
        await page.waitForFunction(() => window.__academicTestMessages.some(message => message.type === "workbench.quickOpen"));
        await page.keyboard.press("Control+Shift+P");
        await page.waitForFunction(() => window.__academicTestMessages.some(message => message.type === "workbench.showCommands"));
        assert.equal(await page.evaluate(() => window.__academicPrintCalls), 0);
        await page.locator("#next").click();
        await page.waitForFunction(() => window.PDFViewerApplication.pdfViewer.currentPageNumber === 2);
        await page.evaluate(() => {
            window.__forwardedNavigationKeys = [];
            window.addEventListener("keydown", event => {
                if (event.altKey && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
                    window.__forwardedNavigationKeys.push(event.key);
                    event.preventDefault(); // Simulate the workbench handling a custom binding.
                }
            });
        });
        await page.keyboard.down("Alt");
        await page.keyboard.down("ArrowLeft");
        await page.waitForFunction(() => window.PDFViewerApplication.pdfViewer.currentPageNumber === 1);
        await page.evaluate(() => document.body.appendChild(document.createElement("iframe")).contentWindow.focus());
        await page.keyboard.up("ArrowLeft");
        await page.keyboard.up("Alt");
        await page.evaluate(() => document.body.querySelector(":scope > iframe").remove());
        await page.locator("#viewerContainer").focus();
        assert(await page.evaluate(() => window.__academicTestMessages.some(m => m.type === "navigation.keyUp" && m.direction === "back")));
        await page.keyboard.press("Alt+ArrowRight");
        await page.waitForFunction(() => window.PDFViewerApplication.pdfViewer.currentPageNumber === 2);
        assert.deepEqual(await page.evaluate(() => window.__forwardedNavigationKeys), []);
        await configureNavigation(page, { defaultAltShortcuts: false });
        await page.keyboard.press("Alt+ArrowLeft");
        assert.equal(await page.evaluate(() => PDFViewerApplication.pdfViewer.currentPageNumber), 2);
        assert.deepEqual(await page.evaluate(() => window.__forwardedNavigationKeys), ["ArrowLeft"]);
        await configureNavigation(page, { defaultAltShortcuts: true });
        await page.locator("#previous").click();
        await page.waitForFunction(() => window.PDFViewerApplication.pdfViewer.currentPageNumber === 1);
    });

    viewerTest("mouse side buttons use local history and follow live mapping and enablement", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "mouse-history");
        await reader.locator("#next").click();
        const press = button => reader.evaluate(button => ["mousedown", "mouseup", "auxclick"].map(type => {
            const event = new MouseEvent(type, { button, bubbles: true, cancelable: true });
            document.getElementById("viewerContainer").dispatchEvent(event);
            return event.defaultPrevented;
        }), button);
        const atPage = number => reader.waitForFunction(n => PDFViewerApplication.pdfViewer.currentPageNumber === n,
            number, { timeout: 3000 });
        await atPage(2);
        assert.deepEqual(await press(3), [true, true, true]);
        await atPage(1);
        await configureNavigation(reader, { mouseButtonMapping: "swapped" });
        await press(3);
        await atPage(2);
        await configureNavigation(reader, { mouseButtonsEnabled: false, mouseButtonMapping: "swapped" });
        assert.deepEqual(await press(4), [false, false, false]);
        await atPage(2);
        await configureNavigation(reader, { mouseButtonMapping: "swapped" });
        await press(4);
        await atPage(1);
    });
});

describe("Reference previews", () => {
    viewerTest("Escape dismisses a visible preview before closing Find", async t => {
        const reader = await openFixture(t);
        await reader.keyboard.press("Control+f");
        const find = reader.locator("#findInput");
        await find.waitFor();
        await reader.evaluate(() => window.postMessage({
            type: "linkPreview.configure", enabled: true, trigger: "hover", resolutionScale: 1
        }, "*"));
        await reader.locator(".academic-citation-link").first().hover();
        await waitForPreview(reader);
        await reader.keyboard.press("Escape");
        assert(await reader.locator(".academic-citation-popup").isHidden());
        assert(await find.isVisible());
        await reader.keyboard.press("Escape");
        assert(await find.isHidden());
    });

    viewerTest("opens an internal link preview in either Control-hover order", async t => {
        const page = await openFixture(t);
        const link = page.locator(".academic-citation-link").first();
        await link.hover();
        await page.keyboard.down("Control");
        await waitForPreview(page);
        const popup = page.locator(".academic-citation-popup.is-open");
        const zoom = () => page.evaluate(() => window.dispatchEvent(new Event("academic-pdf-wheel-zoom")));
        await zoom();
        await popup.waitFor({ state: "hidden" });
        await waitForPreview(page);
        await zoom();
        await page.keyboard.up("Control");
        await page.waitForTimeout(350);
        assert.equal(await popup.count(), 0);
        await page.mouse.move(4, 4);
        await page.keyboard.down("Control");
        await link.hover();
        await waitForPreview(page);
        const excerpt = popup.locator(".academic-citation-popup__text");
        await excerpt.hover();
        await page.keyboard.up("Control");
        const word = await excerpt.evaluate(el => {
            const text = el.firstChild;
            const match = /\S+/.exec(text.textContent);
            const range = document.createRange();
            range.setStart(text, match.index);
            range.setEnd(text, match.index + match[0].length);
            const rect = range.getClientRects()[0];
            return { text: match[0], left: rect.left, right: rect.right, y: rect.top + rect.height / 2 };
        });
        await page.mouse.move(word.left + 0.2, word.y);
        await page.mouse.down();
        await page.mouse.move(word.right - 0.2, word.y, { steps: 6 });
        await page.mouse.up();
        assert.equal(await page.evaluate(() => getSelection().toString()), word.text);
        await page.keyboard.press("Control+c");
        assert.equal(await page.evaluate(() => getSelection().toString()), word.text);
        await page.evaluate(() => document.body.append(document.createElement("textarea")));
        const paste = page.locator("body > textarea");
        await paste.focus();
        await page.keyboard.press("Control+v");
        assert.equal(await paste.inputValue(), word.text);
        const fullExcerpt = await excerpt.textContent();
        await popup.locator(".academic-citation-popup__caption").getByRole("button", { name: "Copy excerpt" }).click();
        await popup.getByRole("button", { name: "Copied", exact: true }).waitFor();
        await paste.fill("");
        await page.keyboard.press("Control+v");
        assert.equal(await paste.inputValue(), fullExcerpt);
        await paste.evaluate(el => el.remove());
        await page.keyboard.press("Escape");
        await popup.waitFor({ state: "hidden" });
        await page.mouse.move(4, 4);
        const native = page.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a').first();
        assert.equal(await link.evaluate(el => el.tabIndex), -1);
        await page.locator("#viewerContainer").focus();
        await page.keyboard.press("Tab");
        await native.focus();
        await page.keyboard.down("Control");
        await waitForPreview(page);
        assert.equal(await popup.locator(".academic-citation-popup__meta").textContent(), "Page 2");
        await page.keyboard.up("Control");
        await native.press("Enter");
        await page.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 2);
    });

    viewerTest("switches open readers between hover and modifier previews", async t => {
        const reader = await browser.newPage();
        reader.setDefaultTimeout(4000);
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "preview-triggers");
        const link = reader.locator(".academic-citation-link").first();
        const popup = reader.locator(".academic-citation-popup.is-open");
        const configure = trigger => reader.evaluate(trigger => window.dispatchEvent(new MessageEvent("message", {
            data: { type: "linkPreview.configure", enabled: true, trigger, resolutionScale: 1 },
        })), trigger);

        await link.hover();
        await configure("hover");
        await waitForPreview(reader);
        await reader.keyboard.press("Escape");
        await link.hover({ position: { x: 2, y: 2 } });
        await reader.waitForTimeout(300);
        assert.equal(await popup.count(), 0);
        await reader.mouse.move(4, 4);
        await link.hover();
        await waitForPreview(reader);
        await popup.getByRole("button", { name: "Copy excerpt" }).click();
        await popup.getByRole("button", { name: "Copied", exact: true }).waitFor();

        await reader.evaluate(() => {
            window.forwardedAltReleases = 0;
            window.addEventListener("keyup", event => {
                if (event.key === "Alt") window.forwardedAltReleases++;
            });
        });
        for (const [trigger, key] of [["alt", "Alt"], ["shift", "Shift"], ["meta", "Meta"]]) {
            await configure(trigger);
            await popup.waitFor({ state: "hidden" });
            await link.hover();
            await reader.keyboard.down("Control");
            await reader.waitForTimeout(300);
            assert.equal(await popup.count(), 0);
            await reader.keyboard.up("Control");
            // Use both input orders to exercise the keyboard and pointer modifier paths.
            if (trigger === "shift") await reader.mouse.move(4, 4);
            await reader.keyboard.down(key);
            if (trigger === "shift") await link.hover();
            await waitForPreview(reader);
            if (key === "Alt") {
                await reader.mouse.move(4, 4);
                await popup.waitFor({ state: "hidden" });
            }
            await reader.keyboard.up(key);
            await popup.waitFor({ state: "hidden" });
            if (key === "Alt") {
                assert.equal(await reader.evaluate(() => window.forwardedAltReleases), 0);
                await reader.keyboard.press("Alt"); // A separate tap away from a link still belongs to VS Code.
                assert.equal(await reader.evaluate(() => window.forwardedAltReleases), 1);
            }
        }

        await reader.mouse.move(4, 4);
        await configure("hover");
        await reader.locator("#viewerContainer").focus();
        await reader.keyboard.press("Tab");
        const native = reader.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a').first();
        await native.focus();
        await waitForPreview(reader);
        await native.press("Enter");
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 2);
    });

    viewerTest("page renders preserve a hovered citation and pointer movement recovers a missed Control release", async t => {
        const reader = await browser.newPage();
        reader.setDefaultTimeout(5000);
        t.after(() => reader.close());
        await reader.addInitScript(() => window.addEventListener("keyup", event => {
            if (event.key === "Control") event.stopImmediatePropagation();
        }, true));
        await openTestPdf(reader, origin, "interrupted-hover");
        const link = reader.locator(".academic-citation-link").first();
        await link.hover();
        await reader.keyboard.down("Control");
        await waitForPreview(reader);
        const retained = await link.evaluate(async anchor => {
            const preview = document.querySelector(".academic-citation-popup__preview");
            const app = window.PDFViewerApplication;
            for (const page of app.pdfViewer.getCachedPageViews()) {
                page.dispatchPageRendered(false, true);
            }
            await new Promise(requestAnimationFrame);
            return anchor.isConnected && preview.isConnected;
        });
        await reader.keyboard.up("Control");
        const box = await link.boundingBox();
        await reader.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2);
        await reader.locator(".academic-citation-popup.is-open").waitFor({ state: "hidden", timeout: 1500 });
        assert(retained, "rendering the same viewport must preserve the link and the open preview");
        // Return keyboard focus while the pointer remains stationary over the citation.
        await reader.evaluate(() => {
            const frame = document.body.appendChild(document.createElement("iframe"));
            frame.contentWindow.focus();
            frame.remove();
            document.getElementById("viewerContainer").focus({ preventScroll: true });
        });
        await reader.keyboard.down("Control");
        await waitForPreview(reader);
        for (const width of [1280, 560]) {
            await reader.setViewportSize({ width, height: 720 });
            await link.hover();
            await waitForPreview(reader);
            await reader.waitForFunction(() => {
                const anchor = document.querySelector(".academic-citation-link.is-pointer-over")?.getBoundingClientRect();
                const popup = document.querySelector(".academic-citation-popup.is-open")?.getBoundingClientRect();
                return anchor && popup && popup.left >= 0 && popup.right <= innerWidth && popup.top >= 0 && popup.bottom <= innerHeight
                    && (popup.bottom <= anchor.top || popup.top >= anchor.bottom || popup.left >= anchor.right || popup.right <= anchor.left);
            }, undefined, { timeout: 2000 });
        }
        await reader.keyboard.up("Control");
    });

    viewerTest("a late excerpt from the previous PDF cannot replace the current preview", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "before-reload");
        await reader.evaluate(async () => {
            const page = await PDFViewerApplication.pdfDocument.getPage(2);
            const content = await page.getTextContent();
            for (const item of content.items) {
                if (item.str) item.str = "obsolete";
            }
            page.getTextContent = () => new Promise(resolve => {
                window.releaseOldExcerpt = () => resolve(content);
            });
        });
        const link = reader.locator(".academic-citation-link").first();
        const excerpt = reader.locator(".academic-citation-popup.is-open .academic-citation-popup__text");
        await link.hover();
        await reader.keyboard.down("Control");
        await reader.waitForFunction(() => typeof window.releaseOldExcerpt === "function");
        await reader.keyboard.up("Control");
        await reader.evaluate(async file => window.postMessage({ type: "document.load", filename: "paper.pdf", loadId: 2,
            data: await (await fetch(file)).arrayBuffer(), fingerprint: "after-reload", isMissingRevision: false, preserveView: false
        }, "*"), fixturePath);
        await waitForFirstPage(reader, 2);
        await link.hover();
        await reader.keyboard.down("Control");
        await waitForPreview(reader);
        const expected = await excerpt.textContent();
        assert.match(expected, /preview/i);
        await reader.evaluate(() => {
            window.releaseOldExcerpt();
            return new Promise(requestAnimationFrame);
        });
        assert.equal(await excerpt.textContent(), expected);
        await reader.keyboard.up("Control");
        await reader.keyboard.down("Control");
        await waitForPreview(reader);
        assert.equal(await excerpt.textContent(), expected);
    });

    viewerTest("extracts a numbered citation and keeps figure context at the same PDF coordinates", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const caption = ["Figure 2: Results.", ...Array.from({ length: 12 }, (_, i) =>
            `Panel ${i + 1} shows the mean response and its standard deviation.`)];
        const stream = [
            [55, 716, 12, "Citation"], [155, 716, 12, "Figure"], [215, 716, 12, "Caption"],
            [80, 565, 10, "[9] Authors. A title."], [96, 553, 10, "Journal of Examples,"],
            [96, 541, 10, "27:12-15, 2007."], [75, 522, 10, "[10] Another title."],
            ...[565, 553, 541, 522].map((y, i) => [53, y, 6, 378 + i]),
            ...caption.map((text, i) => [80, 400 - i * 12, 10, text])
        ].map(([x, y, size, text]) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET`).join("\n");
        const dest = "[3 0 R /XYZ 80 576 null]";
        const bytes = createPdfFromObjects([
            `1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Names << /Dests << /Names [(cite.sample) ${dest} (figure.1) ${dest} (figure.2) [3 0 R /XYZ 80 410 null]] >> >> >>\nendobj\n`,
            "2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n",
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R /Annots [6 0 R 7 0 R 8 0 R] >>\nendobj\n",
            `4 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
            "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
            "6 0 obj\n<< /Type /Annot /Subtype /Link /Rect [55 713 100 727] /Dest (cite.sample) >>\nendobj\n",
            "7 0 obj\n<< /Type /Annot /Subtype /Link /Rect [155 713 195 727] /Dest (figure.1) >>\nendobj\n",
            "8 0 obj\n<< /Type /Annot /Subtype /Link /Rect [215 713 260 727] /Dest (figure.2) >>\nendobj\n"
        ]);
        await openTestPdf(reader, origin, "bibliography", [...bytes]);
        const excerpt = "[9] Authors. A title. Journal of Examples, 27:12-15, 2007.";
        for (const [i, expected] of [excerpt, excerpt + " [10] Another title.", caption.join(" ")].entries()) {
            if (i === 2) {
                await reader.setViewportSize({ width: 540, height: 640 });
            }
            await reader.locator(".academic-citation-link").nth(i).hover();
            await reader.keyboard.down("Control");
            await waitForPreview(reader);
            await reader.waitForFunction(text => document.querySelector(".academic-citation-popup__text")?.textContent === text, expected);
            if (i === 2) {
                const text = reader.locator(".academic-citation-popup__text");
                assert(await text.evaluate(el => el.clientHeight <= 4 * parseFloat(getComputedStyle(el).lineHeight) + 1));
                await text.hover();
                await text.dispatchEvent("wheel", { deltaY: 2000, ctrlKey: true, bubbles: true, cancelable: true });
                assert(await text.evaluate(el => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 1));
                assert(await reader.getByRole("button", { name: "Copy excerpt" }).isVisible());
            }
            await reader.keyboard.up("Control");
        }
    });
});

describe("SyncTeX", () => {
    viewerTest("SyncTeX uses the same crop origin and units in both directions on a rotated page", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const pdf = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [20 40 320 500] /CropBox [40 60 280 460] /Rotate 90 /UserUnit 2 /Resources << >> >>\nendobj\n",
        ]);
        await openTestPdf(reader, origin, "synctex-rotated", [...pdf]);
        const targetBox = { x: 76, y: 36, width: 48, height: 24 };
        await reader.evaluate(targetBox => window.postMessage({
            type: "synctex.forward", requestId: "rotated", loadId: 1, pageNumber: 1, x: 100, y: 48, targetBox,
        }, "*"), targetBox);
        const marker = reader.locator('.academicPdfSyncTexTarget[data-synctex-target="box"]');
        await marker.waitFor();
        const { actual, expected, pointer } = await marker.evaluate((element, box) => {
            const page = window.PDFViewerApplication.pdfViewer.getPageView(0);
            const v = page.viewport;
            const point = (x, y) => v.convertToViewportPoint(40 + x / 2, 460 - y / 2);
            const [a, b] = point(box.x, box.y), [c, d] = point(box.x + box.width, box.y + box.height);
            const [x, y] = point(100, 48);
            const bounds = page.div.getBoundingClientRect();
            return {
                actual: ["left", "top", "width", "height"].map(k => parseFloat(element.style[k])),
                expected: [Math.min(a, c) / v.width, (Math.min(b, d) - 3) / v.height,
                    Math.abs(a - c) / v.width, (Math.abs(b - d) + 6) / v.height].map(n => n * 100),
                pointer: { x: bounds.left + page.div.clientLeft + x, y: bounds.top + page.div.clientTop + y },
            };
        }, targetBox);
        actual.forEach((value, i) => assert(Math.abs(value - expected[i]) < 0.001));
        await reader.mouse.dblclick(pointer.x, pointer.y);
        const inverse = await reader.waitForFunction(() => window.__academicTestMessages.find(m => m.type === "synctex.inverse"));
        const position = await inverse.jsonValue();
        assert.equal(position.pageNumber, 1);
        assert(Math.abs(position.x - 100) < 2 && Math.abs(position.y - 48) < 2);
    });

    viewerTest("an in-flight SyncTeX jump yields to the latest request and acknowledges each once", async t => {
        const page = await openFixture(t);
        await page.evaluate(() => {
            const viewer = window.PDFViewerApplication.pdfViewer;
            const pages = viewer.pagesPromise;
            const gate = new Promise(resolve => { window.__releaseSyncTex = resolve; });
            window.__syncTexWaits = 0;
            Object.defineProperty(viewer, "pagesPromise", {
                configurable: true,
                get() {
                    return ++window.__syncTexWaits <= 2 ? gate : pages;
                },
            });
        });
        const jump = (id, pageNumber) => page.evaluate(({ id, pageNumber }) => window.postMessage({
            type: "synctex.forward", loadId: 1, requestId: id, pageNumber, x: 72, y: 72,
        }, "*"), { id, pageNumber });
        try {
            await jump("old-jump", 1);
            await page.waitForFunction(() => window.__syncTexWaits === 1);
            await jump("cancelled-jump", 1);
            await page.waitForFunction(() => window.__syncTexWaits === 2);
            await page.evaluate(() => window.postMessage({ type: "synctex.forwardCancel", loadId: 1, requestId: "cancelled-jump" }, "*"));
            await jump("latest-jump", 2);
            await page.waitForFunction(() => window.__academicTestMessages.some(m => m.requestId === "latest-jump"));
        } finally {
            await page.evaluate(() => {
                delete window.PDFViewerApplication.pdfViewer.pagesPromise;
                window.__releaseSyncTex();
            });
        }
        assert.deepEqual(await page.evaluate(() => window.__academicTestMessages
            .filter(m => m.type === "synctex.forwardResult" && m.requestId.endsWith("-jump"))
            .map(m => [m.requestId, m.status])), [
            ["old-jump", "rejected"], ["cancelled-jump", "rejected"], ["latest-jump", "applied"],
        ]);
        assert.equal(await page.evaluate(() => window.PDFViewerApplication.pdfViewer.currentPageNumber), 2);
        await page.locator('.page[data-page-number="2"]').dblclick({ position: { x: 20, y: 20 } });
        await page.waitForFunction(() => window.__academicTestMessages.some(m =>
            m.type === "synctex.inverse" && m.pageNumber === 2));
    });
});

describe("PDF comparison", () => {
    viewerTest("keeps zoom and horizontal panning local while syncing vertical scroll and change navigation", async t => {
        const diff = await browser.newPage({ viewport: { width: 720, height: 560 } });
        t.after(() => diff.close());
        await diff.goto(origin + "/__viewer_diff_test__.html");
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "webview.ready"));
        const paper = text => [...createTextPdf(`BT /F1 18 Tf 180 390 Td (${text}) Tj ET`, "")];
        await diff.evaluate(([old, next]) => {
            window.postMessage({ type: "document.load", filename: "paper.pdf", loadId: 1, data: Uint8Array.from(next).buffer,
                isMissingRevision: false, fingerprint: "diff-zoom", preserveView: false }, "*");
            window.postMessage({ type: "diff.setEnabled", sessionId: 1, enabled: true, role: "modified",
                originalData: Uint8Array.from(old).buffer, originalIsMissingRevision: false, modifiedIsMissingRevision: false }, "*");
        }, [paper("Original"), paper("Modified")]);
        await diff.locator('.academicPdfDiffRegion[data-page-number="1"]').first().waitFor();
        const snapshot = () => diff.evaluate(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const { currentScale, container } = PDFViewerApplication.pdfViewer;
            const scrolls = window.__academicTestMessages.filter(m => m.type === "diff.scroll");
            return { scale: currentScale, top: container.scrollTop, left: container.scrollLeft, scrolls };
        });
        await diff.evaluate(() => window.postMessage({ type: "diff.navigate", sessionId: 1, direction: "next" }, "*"));
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "diff.scroll"));
        const before = await snapshot();
        await diff.mouse.move(520, 450);
        await diff.keyboard.down("Control");
        await diff.mouse.wheel(0, -80);
        await diff.keyboard.up("Control");
        await diff.waitForFunction(scale => PDFViewerApplication.pdfViewer.currentScale > scale, before.scale);
        const zoomed = await snapshot();
        assert(zoomed.top > before.top);
        assert.deepEqual(zoomed.scrolls, before.scrolls);
        await diff.evaluate(() => window.postMessage({ type: "reader.setZoom", zoom: 2 }, "*"));
        await diff.waitForFunction(() => PDFViewerApplication.pdfViewer.currentScale === 2
            && PDFViewerApplication.pdfViewer.getPageView(0).renderingState === 3);
        await diff.evaluate(() => { PDFViewerApplication.pdfViewer.container.scrollLeft = 120; });
        const panned = await snapshot();
        assert.equal(panned.left, 120);
        assert.deepEqual(panned.scrolls, before.scrolls);
        await diff.mouse.wheel(0, 90);
        await diff.waitForFunction(top => PDFViewerApplication.pdfViewer.container.scrollTop > top, panned.top);
        assert((await snapshot()).scrolls.length > before.scrolls.length);
    });

    viewerTest("aligns textless pages and retains a graphic change after an insertion", async t => {
        const diff = await browser.newPage();
        t.after(() => diff.close());
        const graphic = x => `${x} 460 70 70 re f`;
        const original = [graphic(50), graphic(180), graphic(310)];
        const modified = [original[0], graphic(90), original[1], original[2] + "\n60 130 24 24 re f"];
        const makePdf = graphics => createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            `2 0 obj\n<< /Type /Pages /Count ${graphics.length} /Kids [${graphics.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}] >>\nendobj\n`,
            ...graphics.flatMap((stream, i) => [
                `${3 + 2 * i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents ${4 + 2 * i} 0 R >>\nendobj\n`,
                `${4 + 2 * i} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`
            ])
        ]);
        await diff.goto(`${origin}/__viewer_diff_test__.html`);
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "webview.ready"));
        await diff.evaluate(([old, next]) => {
            window.postMessage({ type: "document.load", filename: "viewer-smoke.pdf", loadId: 1, data: Uint8Array.from(next).buffer,
                isMissingRevision: false, fingerprint: "graphics", preserveView: false }, "*");
            window.postMessage({ type: "diff.setEnabled", sessionId: 1, enabled: true, role: "modified",
                originalData: Uint8Array.from(old).buffer, originalIsMissingRevision: false, modifiedIsMissingRevision: false }, "*");
        }, [[...makePdf(original)], [...makePdf(modified)]]);
        await diff.waitForFunction(() => new Set(window.__academicTestMessages.filter(m => m.type === "diff.pageResult")
            .map(m => m.pageNumber)).size === 3 && document.querySelector('.academicPdfDiffRegion[data-page-number="2"]'));
        assert.deepEqual(await diff.evaluate(() => [...new Set([...document.querySelectorAll(".academicPdfDiffRegion")]
            .map(marker => Number(marker.dataset.pageNumber)))].sort()), [2, 4]);
        assert.deepEqual(await diff.evaluate(() => [...new Set(window.__academicTestMessages
            .filter(m => m.type === "diff.pageResult" && m.originalChanges.length).map(m => m.pageNumber))]), [3]);
        await diff.evaluate(() => window.postMessage({
            type: "diff.scanForChange", sessionId: 1, requestId: 42, startPage: 1, direction: "next"
        }, "*"));
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.requestId === 42));
        assert.deepEqual(await diff.evaluate(() => window.__academicTestMessages.filter(m => m.requestId === 42)
            .map(m => [m.type, m.pageNumber, m.index])), [["diff.navigationResult", 3, 0]]);
        await diff.setViewportSize({ width: 398, height: 580 });
        const more = diff.locator("#secondaryToolbarToggleButton");
        const box = await more.boundingBox();
        assert(box.x >= 0 && box.x + box.width <= 398);
        await more.click();
        await diff.locator("#academicFitWidth").click();
        assert.equal(await diff.evaluate(() => PDFViewerApplication.pdfViewer.currentScaleValue), "page-width");
        assert.equal(await diff.locator("#secondaryToolbar").isVisible(), false);
        const status = diff.locator(".academicPdfDiffStatus");
        const navigate = direction => diff.evaluate(direction => window.postMessage({ type: "diff.navigate", sessionId: 1, direction }, "*"), direction);
        await navigate("previous");
        await diff.waitForFunction(() => document.querySelector(".academicPdfDiffStatus").title.endsWith("No previous change"));
        await navigate("next");
        await diff.locator('.academicPdfDiffRegion--selected[data-page-number="2"]').first().waitFor();
        assert((await status.getAttribute("title")).endsWith("Highlights on"));
        await navigate("next");
        await diff.locator('.academicPdfDiffRegion--selected[data-page-number="4"]').first().waitFor();
        assert.equal(await diff.locator('.academicPdfDiffRegion--selected[data-page-number="2"]').count(), 0);
        await navigate("next");
        await diff.waitForFunction(() => document.querySelector(".academicPdfDiffStatus").title.endsWith("No next change"));
    });

    viewerTest("aligns scanned figures with a shared header and releases comparison-only page images", async t => {
        const diff = await browser.newPage();
        t.after(() => diff.close());
        const scans = colors => createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            `2 0 obj\n<< /Type /Pages /Kids [${colors.map((_, i) => `${4 + 3 * i} 0 R`).join(" ")}] /Count ${colors.length} >>\nendobj\n`,
            "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
            ...colors.flatMap((color, i) => {
                const id = 4 + 3 * i, pixels = color.repeat(16 * 16) + ">";
                const stream = "BT /F1 15 Tf 65 720 Td (Results) Tj ET\nq 300 0 0 300 140 230 cm /Scan Do Q";
                return [
                    `${id} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Scan ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>\nendobj\n`,
                    `${id + 1} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
                    `${id + 2} 0 obj\n<< /Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream\nendobj\n`
                ];
            })
        ]);
        const original = [...scans(["ff0000", "00ff00", "0000ff"])];
        await diff.goto(origin + "/__viewer_diff_test__.html");
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "webview.ready"));
        await diff.evaluate(data => {
            window.addEventListener("academic-pdf-document-loaded", e => { window.__opened = e.detail.available; }, { once: true });
            window.postMessage({ type: "document.load", loadId: 1, filename: "scan.pdf",
                data: Uint8Array.from(data).buffer, fingerprint: "scans", isMissingRevision: false, preserveView: false }, "*");
        }, [...scans(["ff0000", "ff9900", "00ff00", "0000ff"])]);
        await diff.waitForFunction(() => window.__opened);
        await waitForFirstPage(diff, 1);
        await diff.evaluate(() => {
            const lib = window.pdfjsLib;
            window.pdfjsLib = { ...lib, getDocument(options) {
                const task = lib.getDocument(options);
                task.promise.then(doc => { window.__comparedOriginal = doc; });
                return task;
            } };
            window.postMessage({ type: "diff.applyScroll", loadId: 1, pageNumber: 2, pageRatio: 0, documentRatio: 0.5 }, "*");
        });
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "diff.requestAlignment"));
        await diff.evaluate(data => window.postMessage({ type: "diff.alignmentSource", loadId: 1,
            data: Uint8Array.from(data).buffer }, "*"), original);
        await diff.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 3
            && PDFViewerApplication.pdfViewer.getPageView(2).renderingState === 3);
        // Applying a peer's scroll must not bounce the same anchor back.
        assert.equal(await diff.evaluate(() => window.__academicTestMessages.some(m =>
            m.type === "diff.scroll" && m.pageNumber === 2)), false);
        const retainedImages = () => diff.evaluate(async () => {
            const count = page => [...page.objs].filter(([, image]) => image?.width === 16 && image.height === 16).length;
            const doc = window.__comparedOriginal;
            const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
            return { original: pages.reduce((sum, page) => sum + count(page), 0),
                visible: count(await PDFViewerApplication.pdfDocument.getPage(3)) };
        });
        assert.deepEqual(await retainedImages(), { original: 0, visible: 1 });
        await diff.evaluate(data => window.postMessage({ type: "diff.setEnabled", enabled: true, sessionId: 1, role: "modified",
            originalData: Uint8Array.from(data).buffer, originalIsMissingRevision: false, modifiedIsMissingRevision: false }, "*"), original);
        await diff.waitForFunction(() => new Set(window.__academicTestMessages.filter(m => m.type === "diff.pageResult").map(m => m.pageNumber)).size === 3
            && document.querySelector('.academicPdfDiffRegion[data-page-number="2"]'));
        assert.deepEqual(await diff.evaluate(() => ({
            original: window.__academicTestMessages.filter(m => m.type === "diff.pageResult" && m.originalChanges.length).map(m => m.pageNumber),
            modified: [...new Set([...document.querySelectorAll(".academicPdfDiffRegion")].map(m => m.dataset.pageNumber))]
        })), { original: [], modified: ["2"] });
        assert.deepEqual(await retainedImages(), { original: 0, visible: 1 });
    });

    viewerTest("zoom cancels a scroll waiting for page alignment with highlights off", async t => {
        const diff = await browser.newPage({ viewport: { width: 720, height: 480 } });
        t.after(() => diff.close());
        await diff.goto(origin + "/__viewer_diff_test__.html");
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "webview.ready"));
        await diff.evaluate(async path => {
            window.addEventListener("academic-pdf-document-loaded", e => { window.__opened = e.detail.available; }, { once: true });
            window.postMessage({ type: "document.load", loadId: 1, filename: "paper.pdf",
                data: await (await fetch(path)).arrayBuffer(), fingerprint: "pending-scroll", isMissingRevision: false,
                preserveView: false }, "*");
        }, fixturePath);
        await diff.waitForFunction(() => window.__opened);
        await diff.evaluate(() => { PDFViewerApplication.pdfViewer.container.scrollTop = 120; });
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "diff.requestAlignment"));
        await diff.evaluate(() => {
            window.postMessage({ type: "reader.action", action: "zoomIn" }, "*");
            window.postMessage({ type: "diff.alignmentSource", loadId: 1, data: new ArrayBuffer(0) }, "*");
        });
        await diff.waitForFunction(() => PDFViewerApplication.pdfViewer.container.scrollTop > 120);
        await diff.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await diff.evaluate(() => window.__academicTestMessages.some(m => m.type === "diff.scroll")), false);
        await diff.evaluate(() => { PDFViewerApplication.pdfViewer.container.scrollTop += 60; });
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "diff.scroll"));
    });

    viewerTest("a delayed alignment cannot scroll a replacement PDF", async t => {
        const diff = await browser.newPage();
        t.after(() => diff.close());
        await diff.goto(origin + "/__viewer_diff_test__.html");
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "webview.ready"));
        await diff.evaluate(async path => {
            const data = await (await fetch(path)).arrayBuffer();
            window.__load = loadId => new Promise(resolve => {
                window.addEventListener("academic-pdf-document-loaded", () => resolve(), { once: true });
                window.postMessage({ type: "document.load", loadId, filename: "paper.pdf", data,
                    fingerprint: "paper-" + loadId, isMissingRevision: false, preserveView: false }, "*");
            });
            await window.__load(1);
            const { PageAlignment } = await import("/assets/academic/pdfDiffPageAlignment.mjs");
            const resolvePage = PageAlignment.prototype.resolve;
            PageAlignment.prototype.resolve = function () {
                PageAlignment.prototype.resolve = resolvePage;
                return new Promise(resolve => { window.__finishAlignment = () => resolve(2); });
            };
            window.postMessage({ type: "diff.applyScroll", loadId: 1, pageNumber: 2, pageRatio: 0, documentRatio: 1 }, "*");
        }, fixturePath);
        await diff.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "diff.requestAlignment"));
        await diff.evaluate(async path => window.postMessage({ type: "diff.alignmentSource", loadId: 1,
            data: await (await fetch(path)).arrayBuffer() }, "*"), fixturePath);
        await diff.waitForFunction(() => !!window.__finishAlignment);
        await diff.evaluate(() => window.__load(2));
        const result = await diff.evaluate(async () => {
            const viewer = PDFViewerApplication.pdfViewer;
            const top = viewer.container.scrollTop;
            window.__finishAlignment();
            window.postMessage({ type: "diff.applyScroll", loadId: 1, pageNumber: 2, pageRatio: 0, documentRatio: 1 }, "*");
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return [viewer.currentPageNumber, viewer.container.scrollTop - top];
        });
        assert.deepEqual(result, [1, 0]);
    });

    viewerTest("shows real PDF revision changes and clears them after a failed comparison", async t => {
        const diffPage = await browser.newPage();
        t.after(() => diffPage.close());
        await diffPage.goto(`${origin}/__viewer_diff_test__.html`);
        await diffPage.waitForFunction(() => window.__academicTestMessages.some(message => message.type === "webview.ready"));
        await diffPage.evaluate(async ({ pdfPath, original }) => {
            const modified = await (await fetch(pdfPath)).arrayBuffer();
            const pdfjs = window.pdfjsLib;
            window.pdfjsLib = { ...pdfjs, getDocument(options) {
                window.pdfjsLib = pdfjs;
                const task = pdfjs.getDocument(options);
                const gate = new Promise(resolve => { window.__continueComparison = resolve; });
                return { promise: gate.then(() => task.promise), destroy: () => task.destroy() };
            } };
            window.postMessage({
                type: "document.load", filename: "viewer-smoke.pdf", loadId: 1, data: modified,
                fingerprint: "modified", isMissingRevision: false, preserveView: false
            }, "*");
            window.__compare = (sessionId, data = original) => window.postMessage({
                type: "diff.setEnabled", enabled: true, sessionId, role: "modified",
                originalData: Uint8Array.from(data).buffer,
                originalIsMissingRevision: false, modifiedIsMissingRevision: false
            }, "*");
            window.__compare(1);
        }, { pdfPath: fixturePath, original: [...createTextPdf("BT /F1 24 Tf 72 700 Td (Original text) Tj ET")] });

        await diffPage.waitForFunction(() => typeof window.__continueComparison === "function");
        const showedChangesBeforeOriginal = await diffPage.evaluate(async () => {
            window.postMessage({ type: "diff.scanForChange", sessionId: 1, requestId: 73, startPage: 1, direction: "next" }, "*");
            window.postMessage({ type: "diff.navigate", sessionId: 1, direction: "next" }, "*");
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return window.__academicTestMessages.some(message => message.type === "diff.pageResult");
        });
        assert.equal(showedChangesBeforeOriginal, false);
        await diffPage.waitForFunction(() => document.querySelector(".academicPdfDiffStatus").title.endsWith("Searching…"));
        await diffPage.evaluate(() => window.__continueComparison());
        const region = diffPage.locator(".academicPdfDiffRegion").first();
        await region.waitFor({ state: "visible" });
        await diffPage.locator(".academicPdfDiffRegion--selected").first().waitFor();
        assert.deepEqual(await diffPage.evaluate(() => window.__academicTestMessages.filter(m => m.requestId === 73)), [
            { type: "diff.scanStatus", sessionId: 1, requestId: 73, status: "idle" },
        ]);
        const waitForFailure = sessionId => diffPage.waitForFunction(id => window.__academicTestMessages.some(
            message => message.type === "diff.failed" && message.sessionId === id), sessionId);
        await diffPage.evaluate(() => window.__compare(2, [1]));
        await waitForFailure(2);
        await region.waitFor({ state: "hidden" });
        assert(await diffPage.evaluate(() => window.PDFViewerApplication.pdfDocument !== null));

        await diffPage.evaluate(() => {
            window.postMessage({ type: "document.load", filename: "temporary.pdf", loadId: 2,
                data: new ArrayBuffer(0), fingerprint: "empty", isMissingRevision: false, preserveView: true }, "*");
            window.__compare(3);
        });
        const status = diffPage.locator("#academicPdfDocumentState");
        await status.waitFor();
        assert.equal(await status.textContent(), "Unable to open the PDF. Use PDF: Reload to try again.");
        await waitForFailure(3);
        await diffPage.evaluate(() => window.__compare(4));
        await waitForFailure(4);
        await diffPage.evaluate(async file => window.postMessage({ type: "document.load", filename: "temporary.pdf",
            loadId: 3, data: await (await fetch(file)).arrayBuffer(), fingerprint: "rewritten",
            isMissingRevision: false, preserveView: true }, "*"), fixturePath);
        await waitForFirstPage(diffPage, 3);
        assert(await status.isHidden());
        await diffPage.evaluate(() => window.__compare(5));
        await region.waitFor({ state: "visible" });
    });
});

describe("Wheel zoom and reload", () => {
    viewerTest("keeps the reading position when an earlier page changes height on reload", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const pdf = height => [...createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
            `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${height}] >>\nendobj\n`,
            "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n"
        ])];
        await openTestPdf(reader, origin, "layout-change", pdf(792));
        await reader.evaluate(() => {
            const viewer = PDFViewerApplication.pdfViewer;
            viewer.currentScaleValue = "2";
            viewer.currentPageNumber = 2;
            viewer.container.scrollBy(120, 240);
            viewer.update();
        });
        const position = () => reader.evaluate(() => {
            const viewer = PDFViewerApplication.pdfViewer;
            const { left, top } = viewer.getPageView(1).div.getBoundingClientRect();
            return { page: viewer.currentPageNumber, left, top };
        });
        const before = await position();
        assert.equal(before.page, 2);
        await reader.evaluate(bytes => {
            window.__opened = false;
            window.postMessage({ type: "document.load", filename: "paper.pdf", loadId: 2, data: Uint8Array.from(bytes).buffer,
                fingerprint: "layout-change", isMissingRevision: false, preserveView: true }, "*");
        }, pdf(1500));
        await reader.waitForFunction(() => window.__opened);
        assert.deepEqual(await position(), before);
    });

    viewerTest("preserves the current layout and wheel zoom through a PDF reload", async t => {
        const page = await openFixture(t);
        await page.evaluate(() => {
            PDFViewerApplication.pdfViewer.scrollMode = 3;
            PDFViewerApplication.pdfViewer.spreadMode = 2;
        });
        const previousScale = await page.evaluate(() => window.PDFViewerApplication.pdfViewer.currentScale);
        await page.mouse.move(150, 150);
        await page.keyboard.down("Control");
        await page.mouse.wheel(0, -60);
        await page.keyboard.up("Control");
        await page.waitForFunction(previous => window.PDFViewerApplication.pdfViewer.currentScale > previous, previousScale);
        const scale = await page.evaluate(() => window.PDFViewerApplication.pdfViewer.currentScale);
        assert.equal(scale, Math.round(previousScale * Math.exp(0.25) * 100) / 100);
        await page.evaluate(async pdfPath => {
            const loaded = new Promise(resolve => window.addEventListener("academic-pdf-document-loaded", resolve, { once: true }));
            const data = await (await fetch(pdfPath)).arrayBuffer();
            window.postMessage({
                type: "document.load", filename: "viewer-smoke.pdf", loadId: 2, data,
                isMissingRevision: false, fingerprint: "zoom-reload", preserveView: true
            }, "*");
            await loaded;
        }, fixturePath);
        assert.equal(await page.evaluate(() => window.PDFViewerApplication.pdfViewer.currentScale), scale);
        assert.deepEqual(await page.evaluate(() => {
            const { scrollMode, spreadMode } = PDFViewerApplication.pdfViewer;
            return [scrollMode, spreadMode];
        }), [3, 2]);
    });

    viewerTest("wheel zoom crosses the horizontal scrollbar in both directions without accumulating drift", async t => {
        const reader = await browser.newPage({ viewport: { width: 1100, height: 720 }, deviceScaleFactor: 1.25 });
        t.after(() => reader.close());
        const pdf = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 612 792] /Resources << >> >>\nendobj\n",
            ...[3, 4, 5].map(id => `${id} 0 obj\n<< /Type /Page /Parent 2 0 R ${id === 4 ? "/Annots [6 0 R]" : ""} >>\nendobj\n`),
            "6 0 obj\n<< /Type /Annot /Subtype /Link /Rect [580 365 610 395] /Dest [3 0 R /Fit] >>\nendobj\n"
        ]);
        await openTestPdf(reader, origin, "wheel-scrollbar", [...pdf]);
        await reader.evaluate(() => {
            const viewer = PDFViewerApplication.pdfViewer;
            viewer.currentScale = 1;
            viewer.currentScale = Math.round(1.4 * viewer.container.clientWidth / viewer.getPageView(1).div.clientWidth * 100) / 100;
            viewer.currentPageNumber = 2;
        });
        await reader.locator('.page[data-page-number="2"] .academic-citation-link').waitFor({ state: "attached" });
        const steps = await reader.evaluate(async () => {
            const viewer = PDFViewerApplication.pdfViewer;
            const { container } = viewer;
            const page = viewer.getPageView(1).div;
            const initialScale = viewer.currentScale;
            const steps = [];
            for (const pan of [0, 0.5, 1]) {
                viewer.currentScale = initialScale;
                viewer.currentPageNumber = 2;
                const frame = container.getBoundingClientRect();
                const left = frame.left + container.clientLeft;
                const y = Math.round(frame.top + container.clientHeight * 0.45);
                container.scrollTop += page.getBoundingClientRect().top + page.clientTop + page.clientHeight * 0.4 - y;
                container.scrollLeft = (container.scrollWidth - container.clientWidth) * pan;
                await new Promise(requestAnimationFrame);
                for (let cycle = 0; cycle < 3; cycle++) {
                    for (const deltaY of [120, 120, 120, -120, -120, -120]) {
                        const x = Math.round(left + container.clientWidth * (deltaY > 0 ? 0.7 : 0.3));
                        const before = page.getBoundingClientRect();
                        const fraction = (x - before.left - page.clientLeft) / page.clientWidth;
                        document.elementFromPoint(x, y).dispatchEvent(new WheelEvent("wheel", {
                            clientX: x, clientY: y, deltaY, ctrlKey: true, bubbles: true, cancelable: true
                        }));
                        await new Promise(requestAnimationFrame);
                        const after = page.getBoundingClientRect();
                        const free = container.clientWidth - after.width;
                        // Include native page gutters in the available scroll range.
                        const range = container.scrollWidth - container.clientWidth;
                        const unscrolled = after.left + container.scrollLeft;
                        const anchored = x - page.clientLeft - page.clientWidth * fraction;
                        const expected = free >= 0 ? left + free / 2 : Math.max(unscrolled - range, Math.min(unscrolled, anchored));
                        const link = page.querySelector(".academic-citation-link")?.getBoundingClientRect();
                        const linkError = link && link.left + link.width / 2 - (after.left + page.clientLeft + page.clientWidth * 595 / 612);
                        steps.push({ fits: free >= 0, range, error: after.left - expected, linkError, scale: viewer.currentScale, pan, cycle });
                    }
                }
            }
            return steps;
        });
        assert(steps.some(s => s.fits) && steps.some(s => !s.fits));
        assert(steps.some(s => s.fits && s.linkError !== undefined));
        for (const step of steps) {
            assert(Math.abs(step.error) < 2 && (!step.fits || step.range === 0) && Math.abs(step.linkError ?? 0) < 2, JSON.stringify(step));
        }
    });

    viewerTest("low wheel zoom centers the page and keeps the reading line under the cursor", async t => {
        const reader = await browser.newPage({ deviceScaleFactor: 1.25 });
        t.after(() => reader.close());
        await openTestPdf(reader, origin, "wheel-anchor", [...createTextPdf(...Array(9).fill(""))]);
        for (const number of [1, 5, 9]) {
            const errors = await reader.evaluate(async number => {
                const viewer = PDFViewerApplication.pdfViewer;
                const { container } = viewer;
                viewer.currentScaleValue = "0.26";
                viewer.currentPageNumber = number;
                const page = viewer.getPageView(number - 1).div;
                container.scrollTop += page.getBoundingClientRect().top - 120;
                await new Promise(requestAnimationFrame);
                const point = () => {
                    const rect = page.getBoundingClientRect();
                    return [rect.left + page.clientLeft + page.clientWidth * (number === 5 ? 0.2 : 0.8),
                        rect.top + page.clientTop + page.clientHeight * 0.6];
                };
                const [x, y] = point();
                const errors = [];
                for (const deltaY of [120, 120, -120]) {
                    document.elementFromPoint(x, y).dispatchEvent(new WheelEvent("wheel", {
                        clientX: x, clientY: y, deltaY, ctrlKey: true, bubbles: true, cancelable: true
                    }));
                    await new Promise(requestAnimationFrame);
                    const rect = page.getBoundingClientRect();
                    const center = container.getBoundingClientRect().left + container.clientLeft + container.clientWidth / 2;
                    errors.push([viewer.currentScale, rect.left + rect.width / 2 - center, point()[1] - y]);
                }
                return errors;
            }, number);
            assert.deepEqual(errors.map(([scale]) => scale), [0.2, 0.16, 0.21]);
            for (const [scale, dx, dy] of errors) {
                assert(Math.abs(dx) < 2 && Math.abs(dy) < 2, `page ${number} at ${scale}: drift (${dx}, ${dy})`);
            }
        }
        const centered = await reader.evaluate(() => {
            const viewer = PDFViewerApplication.pdfViewer;
            viewer.currentScaleValue = "page-fit";
            const rect = viewer.getPageView(0).div.getBoundingClientRect();
            const { container } = viewer;
            return Math.abs(rect.left + rect.width / 2 -
                (container.getBoundingClientRect().left + container.clientLeft + container.clientWidth / 2)) < 1;
        });
        assert(centered, "choosing a zoom preset should center the page again");
    });
});

describe("Preview resource lifetime", () => {
    viewerTest("releases detached link overlays as distant pages displace them", async t => {
        const reader = await browser.newPage();
        t.after(() => reader.close());
        const ids = Array.from({ length: 15 }, (_, i) => i + 3);
        const bytes = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            `2 0 obj\n<< /Type /Pages /Count 15 /Kids [${ids.map(id => id + " 0 R").join(" ")}] /MediaBox [0 0 612 792] >>\nendobj\n`,
            ...ids.map(id => `${id} 0 obj\n<< /Type /Page /Parent 2 0 R ${id === 3 ? "/Annots [18 0 R]" : ""} >>\nendobj\n`),
            "18 0 obj\n<< /Type /Annot /Subtype /Link /Rect [55 710 150 730] /Dest [17 0 R /Fit] >>\nendobj\n"
        ]);
        await openTestPdf(reader, origin, "evict-links", [...bytes]);
        const firstLink = reader.locator('.page[data-page-number="1"] .academic-citation-link');
        await firstLink.waitFor();
        await reader.evaluate(() => { window.__oldLink = new WeakRef(document.querySelector(".academic-citation-link")); });
        for (const n of [3, 5, 7, 9, 11, 13, 15, 4, 6, 8, 10, 12, 14]) {
            await reader.evaluate(n => { PDFViewerApplication.pdfViewer.currentPageNumber = n; }, n);
            await reader.waitForFunction(n => PDFViewerApplication.pdfViewer.getPageView(n - 1).renderingState === 3, n);
        }
        await firstLink.waitFor({ state: "detached" });
        const cdp = await reader.context().newCDPSession(reader);
        await cdp.send("HeapProfiler.collectGarbage");
        assert(await reader.evaluate(() => window.__oldLink.deref() === undefined));
        await cdp.detach();
        await reader.evaluate(() => { PDFViewerApplication.pdfViewer.currentPageNumber = 1; });
        await firstLink.click();
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.currentPageNumber === 15);
    });

    viewerTest("reclaims preview-only page images and renders the final jump destination immediately", async t => {
        const reader = await browser.newPage({ viewport: { width: 900, height: 900 } });
        t.after(() => reader.close());
        const drawing = "q 200 0 0 160 80 510 cm /Scan Do Q";
        const pixels = "ff0000".repeat(16 * 16) + ">";
        const appearance = "1 0 1 rg 0 0 40 40 re f";
        const bytes = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [13 0 R] >> >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Count 6 /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R 8 0 R] /MediaBox [0 0 612 792] >>\nendobj\n",
            ...["/Annots [9 0 R]", "", "", "", "/Annots [12 0 R 13 0 R]",
                "/Annots [15 0 R] /Contents 10 0 R /Resources << /XObject << /Scan 11 0 R >> >>"]
                .map((entries, i) => `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R ${entries} >>\nendobj\n`),
            "9 0 obj\n<< /Type /Annot /Subtype /Link /Rect [55 710 150 730] /Dest [8 0 R /XYZ 0 792 null] >>\nendobj\n",
            `10 0 obj\n<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream\nendobj\n`,
            `11 0 obj\n<< /Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream\nendobj\n`,
            "12 0 obj\n<< /Type /Annot /Subtype /Link /Rect [55 710 150 730] /Dest [7 0 R /Fit] >>\nendobj\n",
            "13 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (Field) /Rect [286 376 326 416] /AP << /N 14 0 R >> >>\nendobj\n",
            `14 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 40 40] /Length ${appearance.length} >>\nstream\n${appearance}\nendstream\nendobj\n`,
            "15 0 obj\n<< /Type /Annot /Subtype /Link /Rect [55 710 150 730] /Dest [8 0 R /Fit] >>\nendobj\n"
        ]);
        await openTestPdf(reader, origin, "preview-image-resources", [...bytes]);
        const hoverLink = async pageNumber => {
            await reader.locator(`.page[data-page-number="${pageNumber}"] .academic-citation-link`).first().hover();
            await reader.keyboard.down("Control");
            await waitForPreview(reader);
        };
        const imageCount = () => reader.evaluate(async () => [...(await PDFViewerApplication.pdfDocument.getPage(6)).objs]
            .filter(([, value]) => value?.width === 16 && value.height === 16).length);
        await hoverLink(1);
        assert.equal(await imageCount(), 0);
        await reader.keyboard.up("Control");
        const starts = await reader.evaluate(async () => {
            const viewer = PDFViewerApplication.pdfViewer;
            const force = viewer.forceRendering, pages = [];
            viewer.forceRendering = function (...args) {
                if (!args.length) pages.push(this.currentPageNumber);
                return force.apply(this, args);
            };
            try {
                viewer.currentPageNumber = 3;
                viewer.currentPageNumber = 6;
                viewer.currentPageNumber = 3;
                viewer.currentPageNumber = 6;
                await Promise.resolve();
                return pages;
            } finally {
                viewer.forceRendering = force;
            }
        });
        assert.deepEqual(starts, [6]);
        await reader.waitForFunction(() => PDFViewerApplication.pdfViewer.getPageView(5).renderingState === 3);
        const redPixel = await reader.evaluate(() => {
            const { canvas, viewport } = PDFViewerApplication.pdfViewer.getPageView(5);
            const [x, y] = viewport.convertToViewportPoint(100, 550);
            return [...canvas.getContext("2d").getImageData(x * canvas.width / viewport.width, y * canvas.height / viewport.height, 1, 1).data];
        });
        assert.deepEqual(redPixel, [255, 0, 0, 255]);
        assert.equal(await imageCount(), 1);
        await reader.evaluate(() => window.postMessage({ type: "linkPreview.configure", enabled: true, resolutionScale: 2 }, "*"));
        await hoverLink(6);
        assert.equal(await imageCount(), 1);
        await reader.keyboard.up("Control");
        await reader.evaluate(() => { PDFViewerApplication.pdfViewer.currentPageNumber = 5; });
        await hoverLink(5);
        const fieldPixel = await reader.locator("canvas.academic-citation-popup__image").evaluate(canvas =>
            [...canvas.getContext("2d").getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data]);
        assert.deepEqual(fieldPixel, [255, 0, 255, 255]);
        await reader.keyboard.up("Control");
    });

    viewerTest("reopens compressed text previews after their decoded images are evicted", async t => {
        const reader = await browser.newPage({ viewport: { width: 900, height: 900 } });
        t.after(() => reader.close());
        const targets = [4, 5, 6, 7];
        const drawing = "BT /F1 16 Tf 48 720 Td (Citation text) Tj ET";
        const bytes = createPdfFromObjects([
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Count 5 /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R] /MediaBox [0 0 612 792] >>\nendobj\n",
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /Annots [8 0 R 9 0 R 10 0 R 11 0 R] >>\nendobj\n",
            ...targets.map(id => `${id} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 1600] /Resources << /Font << /F1 12 0 R >> >> /Contents 13 0 R >>\nendobj\n`),
            ...targets.map((id, i) => `${8 + i} 0 obj\n<< /Type /Annot /Subtype /Link /Rect [55 ${690 - i * 40} 180 ${710 - i * 40}] /Dest [${id} 0 R /Fit] >>\nendobj\n`),
            "12 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
            `13 0 obj\n<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream\nendobj\n`
        ]);
        await openTestPdf(reader, origin, "preview-cache-pressure", [...bytes]);
        await reader.evaluate(() => {
            window.__pngCount = 0;
            const toBlob = HTMLCanvasElement.prototype.toBlob;
            HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
                return toBlob.call(this, blob => {
                    if (blob && type === "image/png") window.__pngCount++;
                    callback(blob);
                }, type, quality);
            };
            window.postMessage({ type: "linkPreview.configure", enabled: true, resolutionScale: 4 }, "*");
        });
        const links = reader.locator('.page[data-page-number="1"] .academic-citation-link');
        const popup = reader.locator(".academic-citation-popup.is-open");
        await reader.evaluate(() => {
            const popup = document.querySelector(".academic-citation-popup");
            const observer = new MutationObserver(() => {
                const canvas = popup.querySelector("canvas");
                if (!canvas) return;
                observer.disconnect();
                window.__cancelledCanvas = canvas;
                window.postMessage({ type: "linkPreview.configure", enabled: false, resolutionScale: 4 }, "*");
            });
            observer.observe(popup, { childList: true, subtree: true });
        });
        await links.first().hover({ force: true });
        await reader.keyboard.down("Control");
        await reader.waitForFunction(() => window.__cancelledCanvas?.width === 0);
        await reader.keyboard.up("Control");
        assert.equal(await reader.evaluate(() => window.__pngCount), 0);
        await reader.evaluate(() => window.postMessage({ type: "linkPreview.configure", enabled: true, resolutionScale: 4 }, "*"));
        const visits = [...targets.keys(), ...targets.keys(), 0];
        for (const [visit, index] of visits.entries()) {
            await links.nth(index).hover({ force: true });
            await reader.keyboard.down("Control");
            await popup.getByText(`Page ${index + 2}`, { exact: true }).waitFor();
            await waitForPreview(reader);
            if (visit < targets.length) {
                await reader.waitForFunction(count => window.__pngCount === count, visit + 1);
            } else {
                const preview = popup.locator(".academic-citation-popup__image");
                assert.equal(await preview.evaluate(el => el.tagName), "IMG");
                await reader.waitForFunction(() => document.querySelector(".academic-citation-popup img")?.naturalWidth > 0);
                if (visit === targets.length) await preview.evaluate(img => { window.__firstDecoded = img; });
                if (visit === visits.length - 1) {
                    await preview.evaluate(img => { window.__lastDecoded = img; });
                    await reader.clock.install();
                }
            }
            await reader.keyboard.up("Control");
            await popup.waitFor({ state: "hidden" });
            if (visit === visits.length - 2) assert.equal(await reader.evaluate(() => window.__firstDecoded.hasAttribute("src")), false);
        }
        await reader.clock.fastForward(16_000);
        assert.equal(await reader.evaluate(() => window.__lastDecoded.hasAttribute("src")), false);
        await reader.keyboard.down("Control");
        await reader.waitForFunction(() => document.querySelector(".academic-citation-popup.is-open img")?.naturalWidth > 0);
        assert(await reader.evaluate(() => {
            const image = document.querySelector(".academic-citation-popup.is-open img");
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
            return !image.hasAttribute("src");
        }));
        await popup.waitFor({ state: "hidden" });
        assert.equal(await reader.evaluate(() => window.__pngCount), targets.length);
    });

    viewerTest("a displayed preview keeps its URL when a higher resolution replaces its cache entry", async t => {
        const page = await openFixture(t);
        const result = await page.evaluate(async () => {
            const { CitationPreviewImageCache } = await import("/assets/academic/citationPreviewImageCache.mjs");
            const cache = new CitationPreviewImageCache();
            const preview = width => {
                const canvas = document.createElement("canvas");
                canvas.width = canvas.height = width;
                return { canvas, pageNumber: 1, pixelWidth: width, pixelHeight: width, maxPixelWidth: 64 };
            };
            const encoded = async width => {
                const deadline = performance.now() + 3000;
                while (performance.now() < deadline) {
                    const image = cache.get(1);
                    if (image && "blob" in image && image.pixelWidth === width) return image;
                    await new Promise(resolve => requestAnimationFrame(resolve));
                }
                throw new Error("Preview encoding did not finish");
            };
            try {
                cache.display(preview(16));
                const first = await encoded(16);
                cache.display(preview(32));
                const visible = cache.display(first);
                const upgraded = await encoded(32);
                await visible.decode();
                const visibleWidth = visible.naturalWidth;
                cache.display(null);
                return [visibleWidth, upgraded.pixelWidth, visible.hasAttribute("src")];
            } finally {
                cache.display(null);
                cache.clear();
            }
        });
        assert.deepEqual(result, [16, 32, false]);
    });

    viewerTest("releases preview URLs, canvases and old Workers through repeated reload and close", async t => {
        const resourcePage = await browser.newPage({ viewport: { width: 900, height: 900 } });
        resourcePage.setDefaultTimeout(5_000);
        t.after(() => resourcePage.close());
        const workers = new Set();
        resourcePage.on("worker", worker => {
            workers.add(worker);
            worker.on("close", () => workers.delete(worker));
        });
        await resourcePage.addInitScript(() => {
            window.__liveUrls = new Set();
            window.__previewCanvases = [];
            const create = URL.createObjectURL.bind(URL);
            const revoke = URL.revokeObjectURL.bind(URL);
            URL.createObjectURL = blob => {
                const url = create(blob);
                window.__liveUrls.add(url);
                return url;
            };
            URL.revokeObjectURL = url => { window.__liveUrls.delete(url); revoke(url); };
            const toBlob = HTMLCanvasElement.prototype.toBlob;
            HTMLCanvasElement.prototype.toBlob = function (...args) {
                window.__previewCanvases.push(this);
                return toBlob.apply(this, args);
            };
            window.__completedLoads = [];
            window.addEventListener("academic-pdf-document-loaded", event => window.__completedLoads.push(event.detail));
        });
        await resourcePage.goto(`${origin}/__viewer_test__.html`);
        await resourcePage.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "webview.ready"));
        for (let loadId = 1; loadId <= 2; loadId++) {
            await resourcePage.evaluate(async ({ loadId, path }) => {
                const data = await (await fetch(path)).arrayBuffer();
                window.postMessage({ type: "document.load", filename: "viewer-smoke.pdf", loadId, data, isMissingRevision: false,
                    fingerprint: `resource-${loadId}`, preserveView: false }, "*");
            }, { loadId, path: fixturePath });
            await resourcePage.waitForFunction(id => window.__completedLoads.some(load => load.loadId === id && load.available), loadId);
            await resourcePage.waitForFunction(() => window.__liveUrls.size === 1);
            assert(await resourcePage.evaluate(() => (window.__pageCanvases ?? []).every(c => !c.width && !c.height)));
            const previousCanvases = await resourcePage.evaluate(() => window.__previewCanvases.length);
            const link = resourcePage.locator(".academic-citation-link").first();
            await link.waitFor();
            const rect = await link.boundingBox();
            assert(rect);
            await resourcePage.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
            await resourcePage.keyboard.down("Control");
            await waitForPreview(resourcePage);
            await resourcePage.waitForFunction(count => window.__previewCanvases.length > count, previousCanvases);
            const pixels = await resourcePage.locator(".academic-citation-popup canvas").evaluate(previewPixelDigest);
            await resourcePage.keyboard.up("Control");
            await resourcePage.waitForFunction(() => window.__previewCanvases.every(canvas => canvas.width === 0 && canvas.height === 0));
            assert.equal(await resourcePage.evaluate(() => window.__liveUrls.size), 1);
            const encodes = await resourcePage.evaluate(() => window.__previewCanvases.length);
            await resourcePage.keyboard.down("Control");
            await resourcePage.waitForFunction(() => {
                const img = document.querySelector(".academic-citation-popup.is-open img");
                return img?.complete && img.naturalWidth > 0 && window.__liveUrls.has(img.src);
            });
            const cached = resourcePage.locator(".academic-citation-popup.is-open img");
            await cached.evaluate(img => { window.__cachedImage = img; });
            assert.equal(await resourcePage.evaluate(() => window.__previewCanvases.length), encodes);
            assert.deepEqual(await cached.evaluate(previewPixelDigest), pixels);
            await resourcePage.keyboard.up("Control");
            await cached.waitFor({ state: "detached" });
            await resourcePage.keyboard.down("Control");
            await cached.waitFor();
            assert(await cached.evaluate(img => img === window.__cachedImage));
            assert.equal(await resourcePage.evaluate(() => window.__liveUrls.size), 2);
            await resourcePage.keyboard.up("Control");
            if (loadId === 1) {
                await resourcePage.evaluate(() => window.postMessage({ type: "linkPreview.configure", enabled: false, resolutionScale: 2 }, "*"));
                await resourcePage.waitForFunction(() => window.__liveUrls.size === 1);
                assert.equal(await resourcePage.evaluate(() => window.__cachedImage.hasAttribute("src")), false);
                await resourcePage.evaluate(() => window.postMessage({ type: "linkPreview.configure", enabled: true, resolutionScale: 2 }, "*"));
            }
            assert(await resourcePage.evaluate(() => {
                window.__pageCanvases = [...document.querySelectorAll(".canvasWrapper canvas")];
                return window.__pageCanvases.some(c => c.width && c.height);
            }));
            assert.equal(workers.size, 1);
        }
        await resourcePage.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
        assert(await resourcePage.evaluate(() => PDFViewerApplication.pdfDocument && window.__liveUrls.size > 0));
        const closed = [...workers][0].waitForEvent("close", { timeout: 5_000 });
        await resourcePage.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
        assert.equal(await resourcePage.evaluate(() => window.__liveUrls.size), 0);
        assert(await resourcePage.evaluate(() => window.__pageCanvases.every(c => !c.width && !c.height)));
        await closed;
        assert.equal(workers.size, 0);
    });
});

function waitForPreview(page) {
    return page.locator(".academic-citation-popup.is-open .academic-citation-popup__image").waitFor();
}

async function previewPixelDigest(image) {
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth ?? image.width;
    canvas.height = image.naturalHeight ?? image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [canvas.width, canvas.height, ...new Uint8Array(digest)];
}

async function openTestPdf(page, origin, fingerprint, bytes) {
    await page.goto(origin + "/__viewer_test__.html");
    await page.waitForFunction(() => window.__academicTestMessages.some(m => m.type === "webview.ready"));
    await page.evaluate(async ({ file, fingerprint, bytes }) => {
        window.addEventListener("academic-pdf-document-loaded", e => { window.__opened = e.detail.available; });
        const data = bytes ? Uint8Array.from(bytes).buffer : await (await fetch(file)).arrayBuffer();
        window.postMessage({ type: "document.load", filename: "viewer-smoke.pdf", loadId: 1, data, isMissingRevision: false, fingerprint, preserveView: false }, "*");
    }, { file: fixturePath, fingerprint, bytes });
    await page.waitForFunction(() => window.__opened);
    return page.evaluate(() => PDFViewerApplication.pdfViewer.currentScaleValue);
}

function configureNavigation(page, options) {
    return page.evaluate(async options => {
        const { subscribe } = await import("/assets/academic/extensionMessages.js");
        return new Promise(resolve => {
            const unsubscribe = subscribe(message => {
                if (message.type === "navigation.configure") {
                    unsubscribe();
                    resolve();
                }
            });
            window.postMessage({ type: "navigation.configure", defaultAltShortcuts: true,
                mouseButtonsEnabled: true, mouseButtonMapping: "standard", ...options }, "*");
        });
    }, options);
}

function waitForFirstPage(page, loadId) {
    return page.waitForFunction(id => performance.getEntriesByName("Academic PDF Viewer: first page")
        .some(entry => entry.detail === id), loadId, { timeout: 8_000 });
}

function buildViewerHtml(configOverrides = {}) {
    const { readViewerHtml, renderViewerHtml } = loadSource("extension/viewerHtml.ts", {
        Uri: { joinPath: (_root, ...parts) => ({ toString: () => `/${parts.join("/")}` }) }
    });
    const source = readViewerHtml({ asAbsolutePath: relative => resolve(projectRoot, relative) });
    const html = renderViewerHtml(source, {}, {
        cspSource: "'self'", asWebviewUri: value => value
    }, {
        linkPreviewEnabled: true,
        linkPreviewResolutionScale: 1,
        mouseNavigationEnabled: true,
        mouseButtonMapping: "standard",
        defaultSidebar: "pages",
        syncTexMode: "doubleclick",
        ...configOverrides
    });
    // The extension HTML and CSP remain intact; only the VS Code API is simulated.
    return html.replace(/(?=<script\s)/, '<script src="/test/viewer/harnessPrelude.js"></script>\n');
}

async function serveRequest(
    requestUrl,
    viewerHtml,
    diffViewerHtml,
    response
) {
    try {
        const pathname = decodeURIComponent(new URL(requestUrl, "http://127.0.0.1").pathname);
        if (pathname === "/__viewer_test__.html" || pathname === "/__viewer_diff_test__.html") {
            response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            response.end(pathname === "/__viewer_test__.html" ? viewerHtml : diffViewerHtml);
            return;
        }
        const path = resolve(projectRoot, pathname.replace(/^\/+/, ""));
        if (path !== projectRoot && !path.startsWith(`${projectRoot}${sep}`)) {
            response.writeHead(403).end();
            return;
        }
        const data = await readFile(path);
        response.writeHead(200, { "Content-Type": contentType(path) });
        response.end(data);
    } catch {
        response.writeHead(404).end();
    }
}

function contentType(path) {
    return ({
        ".bcmap": "application/octet-stream",
        ".css": "text/css; charset=utf-8",
        ".ftl": "text/plain; charset=utf-8",
        ".gif": "image/gif",
        ".html": "text/html; charset=utf-8",
        ".icc": "application/octet-stream",
        ".js": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".pdf": "application/pdf",
        ".pfb": "application/octet-stream",
        ".svg": "image/svg+xml",
        ".ttf": "font/ttf",
        ".wasm": "application/wasm"
    })[extname(path)] || "application/octet-stream";
}


function createTextPdf(...streams) {
    const font = 3 + streams.length * 2;
    return createPdfFromObjects([
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        `2 0 obj\n<< /Type /Pages /Kids [${streams.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${streams.length} >>\nendobj\n`,
        ...streams.flatMap((stream, i) => [
            `${3 + i * 2} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${4 + i * 2} 0 R >>\nendobj\n`,
            `${4 + i * 2} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`
        ]),
        `${font} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
    ]);
}

function createPdfFromObjects(objects) {
    let body = "%PDF-1.4\n";
    const offsets = [0];
    for (const object of objects) {
        offsets.push(Buffer.byteLength(body, "ascii"));
        body += object;
    }
    const xrefOffset = Buffer.byteLength(body, "ascii");
    body += `xref\n0 ${objects.length + 1}\n`;
    body += "0000000000 65535 f \n";
    for (const offset of offsets.slice(1)) {
        body += `${String(offset).padStart(10, "0")} 00000 n \n`;
    }
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
    body += `startxref\n${xrefOffset}\n%%EOF\n`;
    return Buffer.from(body, "ascii");
}
