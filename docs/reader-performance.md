# Desktop reader performance

## Search from the reading position

The Windows desktop comparison used the same PDF hashes, VS Code build and viewport as the baseline below. Each cell gives the median of three fresh reader tabs. The PDF.js find controller extracts text starting on the reading page, follows the search direction and wraps. It reads one page at a time below 128 pages and up to two at a time on longer documents. Typed changes wait 120 ms for further input. Paste, drop and a selection passed to Find start immediately. Match-count updates share an animation frame.

| Action | Before | After |
| --- | ---: | ---: |
| First visible `model` highlight from page 40 of the 47-page paper | 458 ms | 137 ms |
| First visible section-heading match from page 340 of 400 | 1,740 ms | 133 ms |
| Change the query to `population` in the indexed 400-page file, through visible highlight | 282 ms | 132 ms |
| Paste the section heading into the indexed file, through visible highlight | 278 ms | 16 ms |
| Progress notifications for the 10,132 matches of `population` | 400 | 1 |

The selected page, selected occurrence and final totals agreed in every trial. For `model` the paper had 115 matches and the image-only scan had zero. The three optimized first highlights on the paper took 914, 137 and 130 ms. Full-document completion in the separate desktop runs took 521 / 503 ms on the paper and 2,020 / 897 ms on the text file. A jump to the next match still needs the destination text layer to render. [Reproduce the measurements](#reproduce).

An additional comparison interleaved the upstream controller and the two extraction strategies in a single Edge process, using four fresh tabs per mode and document. Full-text completion on the paper took 458.5 ms upstream, 489.5 ms with one current-page-first read and 590.5 ms with two. On the 400-page file the corresponding times were 926.5, 992.5 and 868.5 ms. The 128-page cutoff is a heuristic between these workloads.

## GPU memory during repeated citation previews

Opening the same twenty targets three times in the 80-page JPEG scan previously rendered and encoded sixty PNGs. The reader now encodes twenty. The first visit shows the original canvas at the requested resolution. Later visits reuse one image element and URL per cached PNG. The browser regression compares every pixel of the cached image with the initial canvas. Turning previews off, changing resolution, replacing the PDF or closing the tab releases the corresponding cached resources.

| After this many scan previews | Previous GPU process | Updated GPU process | Previous / updated PNG encodes |
| --- | ---: | ---: | ---: |
| 20 | 653.7 MiB | 551.2 MiB | 20 / 20 |
| 40 | 808.8 MiB | 649.1 MiB | 40 / 20 |
| 60 | 899.6 MiB | 642.2 MiB | 60 / 20 |

Before the first preview the two GPU processes measured 478.2 and 369.4 MiB. Growth through sixty previews was 421.4 and 272.8 MiB respectively. Thirty seconds after the scan tab closed they measured 787.9 and 424.6 MiB. From pressing Control to a decoded preview appearing, the median across the forty scan revisits fell from 106.5 to 26 ms.

The twenty cached scan PNGs occupied 28.3 MiB. The previous cache held eight totaling 11.3 MiB. In this first scan optimization the cache charged each entry the larger of its compressed size and its share of the decoded-pixel allowance. The ordinary paper ended at 244.7 MiB of GPU-process private memory (previously 280.2 MiB), and the 400-page text file ended at 238.8 MiB (previously 231.7 MiB).

The paper revisits took 48 / 50 ms. The text file cycled through twenty targets beyond its text-page cache allowance, with sixty encodes in both builds. Its revisit medians were 99 / 182.5 ms and ordinary page jumps in the same runs were 108 / 228 ms. These separate process runs also varied on the initial jump workload, before using the preview cache.

The Windows samples measure private bytes in the GPU process. Dedicated video memory and GPU utilization were outside this measurement.

## Repeated text-page previews

The 99 and 182.5 ms observations came from separate desktop processes. Both rebuilt the text preview on all sixty visits. A follow-up alternated the pre-fix preview module and the revised cache in the same VS Code window for each document. The viewport was 792 × 786 CSS pixels at device pixel ratio 1. Each version received two fresh tabs per document, with twenty links visited three times in each tab.

The pointer was already over the link when the timer started at Control key-down. Timing ended when the popup showed the expected destination and a visible canvas or loaded image. The separate hover delay for moving onto a link with Control held is outside this measurement.

The reader now shows a freshly drawn canvas and schedules its PNG snapshot 50 ms after the next animation-frame callback. It keeps up to 32 MiB of compressed snapshots across 64 destination pages. Decoded images used by active previews share an 80 × 1,048,576 pixel limit, the allowance previously available to scans. Evicting a decoded image releases its object URL while retaining the compressed snapshot. Fifteen seconds after leaving the last decoded preview, or when the tab becomes hidden, the reader releases all its decoded preview elements and URLs. The next visit can still use the compressed page at its original resolution.

The twenty text images had 62.8 million pixels in total and occupied 13.0 MiB as PNGs. The old pixel allowance discarded each compressed snapshot after about ten other pages. An intermediate implementation kept all twenty PNGs but only 32 × 1,048,576 pixels of decoded text images. Cycling through the targets made it decode the PNGs again on the third pass. The GPU process ended those two runs at 371 and 416 MiB.

| 400-page text file | Before median | After median | Before P95 | After P95 |
| --- | ---: | ---: | ---: | ---: |
| First visit, 40 samples | 67 ms | 46 ms | 95 ms | 100 ms |
| First revisit, 40 samples | 66 ms | 33 ms | 96 ms | 33 ms |
| Second revisit, 40 samples | 66 ms | 10 ms | 94 ms | 12 ms |
| All revisits, 80 samples | 66 ms | 12.5 ms | 96 ms | 33 ms |

Each 60-visit trial went from 60 PDF draws and PNG encodes to 20. On a first visit the median time from key-down to inserting the drawn canvas was 56.4 / 35.8 ms before / after. On revisits, the previous version spent 33 ms in PDF drawing alone. The revised version attached the image in 2.5 ms and had a loaded image in 5.4 ms at the median.

After sixty visits the GPU process measured 215–218 MiB for the control and 287–289 MiB for the revised version. At the idle sample about 18 seconds after closing the popup, all twenty preview URLs had been released in both revised trials. The GPU process still measured 265–271 MiB, compared with 165–166 MiB for the control. The browser regression also reopens the same compressed page after idle release and verifies that there is no new PNG encode.

In `main-v5.pdf` the twenty links led to three destination pages. Its revisit median stayed at 40 ms and its P95 was 44 / 43 ms before / after. The 80-page scan's revisit median was 11.5 / 11 ms and its P95 was 30 ms in both versions. Each version rendered three destinations in the paper trial and twenty in the scan trial.

## Citation preview comparison on 2026-12-02

The Windows VS Code 1.134.0 run compared the compiled webviews before and after the document-cache refactor. Each build opened each PDF twice. Every tab visited the same twenty links three times. The table gives the median time from pressing Control to a visible canvas or loaded image, across 40 first-round visits and 80 revisits per build and PDF.

| Document | First round before | First round after | Revisits before | Revisits after |
| --- | ---: | ---: | ---: | ---: |
| 47-page paper | 18.0 ms | 16.6 ms | 16.1 ms | 4.1 ms |
| 400-page text | 43.8 ms | 45.2 ms | 10.4 ms | 8.5 ms |
| 80-page scan | 50.5 ms | 50.6 ms | 9.2 ms | 5.8 ms |

The twenty paper links revisit three target pages even in the first round. A separate pass followed all 221 internal links in the paper and compared the destinations and excerpt text. Both builds produced identical results. Named-destination requests fell from 221 to 111 and full-page text preparations from 111 to 36.

## Cross-page navigation and reclamation

In the 47-page paper, PDF.js executed 13,409 drawing operations on page 33 and 5,300 on page 40. Those pages contain 1,964 and 2,166 path-construction operations respectively. On these destinations the cost of drawing the vector figures usually exceeds the wait for drawing to start.

A same-window comparison alternated the native scheduling and a same-turn request to PDF.js's visible-page queue. Each mode opened four fresh copies of the paper and jumped to pages 40, 9, 33, 16 and 47 in that order. The eight opens used the order A–B–B–A–B–A–A–B. The table shows medians across 20 jumps per mode.

| Paper jump | Native scheduling | Earlier queue request |
| --- | ---: | ---: |
| Before target drawing starts | 13 ms | 2 ms |
| Through the frame with the completed target | 152.5 ms | 141.5 ms |

The reader only requests earlier rendering for a jump of at least two pages to a target that has yet to draw. When several jumps occur in the same turn, only the final destination can start the queue. PDF.js still chooses the visible page and its rendering resolution.

The full before/after runs used the same three input hashes, viewport and jump sequences. Wall times varied substantially between fresh VS Code processes. The interleaved paper run above gives a closer comparison of the scheduling change.

| Input | Median jump before / after | Median wait to start drawing before / after |
| --- | ---: | ---: |
| 47-page paper | 331 / 142 ms | 36 / 3 ms |
| 400-page text | 93 / 64 ms | 24 / 1 ms |
| 80-page scan | 63 / 60 ms | 8 / 1 ms |

On the scan, each preview cycle visited twenty different pages. The original viewer kept 136.4 MiB of decoded page images outside its render buffer after every cycle, measured at four bytes per pixel. With preview-only pages cleaned after drawing, that figure stayed at zero through all three cycles. The total page-image estimate fell from 240.8 to 80.3 MiB. Both runs held eight compressed preview PNGs totaling 11.3 MiB.

The browser regressions also follow a link beyond page-buffer eviction and return to it. They check that its discarded overlay can be garbage-collected, that buffered page images can be reused, and that reloading or disposing the reader releases old page canvases and workers.

A separate scan run changed only the preview canvas's `willReadFrequently` hint. With default and readback-oriented canvases respectively, the median time from pressing Control to the preview appearing was 65.5 and 66 ms. GPU-process private bytes rose from 478.6 to 900.3 MiB with the default and from 487.6 to 945.2 MiB with the hint. The reader keeps the default canvas.

The full optimized scan run still showed GPU-process private memory rising from 479.5 to 912.4 MiB across sixty previews. Thirty seconds after closing the editor, the GPU process measured 787.9 MiB and the whole VS Code tree measured 1,521.1 MiB, compared with 1,530.2 MiB for the original process tree at the same point.

To isolate JPEG decoding, a diagnostic run reloaded each scan with PDF.js's `isImageDecoderSupported: false` document option. The default decoder produced `VideoFrame` page images and the alternative produced `ImageBitmap` images. Across the three preview cycles GPU-process private bytes measured 435, 437 and 412 MiB, then 182 MiB thirty seconds after close. On the same scan the median jump took 165 ms, compared with 62 ms in the instrumented default-decoder run. Median preview display time rose from 65.5 to 101 ms. The reader retains native image decoding for normal navigation. The process measurements include both live allocations and memory reserved by the allocator.

## Windows baseline on 2026-11-27

Both runs used VS Code 1.134.0, PDF.js 6.5.438 and Node.js 24.19.0 on Windows build 26300 with a Core i7-1360P. The PDF webview measured 792 × 786 CSS pixels at device pixel ratio 1. The generated samples used ReportLab 4.4.9 and Poppler 26.11.0.

Each timing cell gives the verification run and final run medians, in that order. Each run includes three opens and fifteen jumps per input. A bibliography line-wrap fix landed between the runs. The timing measurements finish before the preview phase begins.

| Input | Pages | File (MiB) | Open (ms) | Webview load to render (ms) | Jump (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Academic paper | 47 | 4.92 | 640 / 333 | 361 / 155 | 280 / 140 |
| Generated text | 400 | 0.68 | 552 / 294 | 260 / 135 | 93 / 57 |
| Image-only pages | 80 | 49.16 | 599 / 399 | 181 / 116 | 68 / 65 |

The paper had the slowest cross-page jumps in both runs. Page 33 took 366 / 195 ms and page 40 took 318 / 232 ms. These two destinations give concrete targets for a rendering profile.

The final run recorded the following private memory for the whole VS Code process tree, in MiB.

| Input | Warm window | Before previews | After 20 | After 40 | After 60 | 1.5 s after close | 30 s after close |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Academic paper | 1,188 | 1,490 | 1,551 | 1,562 | 1,558 | 1,375 | 914 |
| Generated text | 1,231 | 1,375 | 1,409 | 1,427 | 1,421 | 1,302 | 854 |
| Image-only pages | 1,239 | 1,680 | 1,897 | 2,063 | 2,163 | 2,084 | 1,525 |

The paper's twenty links reached three destination pages. Each generated index reached twenty. After each cycle the paper retained three PNG URLs (2.4 MiB), the text document ten (6.5 MiB) and the image-only document eight (11.3 MiB). On the image-only input, private memory rose across the three cycles in both recorded runs, then fell after the editor closed. At 30 seconds it was still 259 and 286 MiB above the respective warm-window readings. Locating those allocations requires process-level profiling beyond the PNG and JS-heap counters.

## Reproduce

From the repository root, use Node.js 24, Python with ReportLab, and Poppler's `pdftoppm` on PATH. Each run writes its JSON report to the Git-ignored `benchmark/` directory. Generated PDFs and temporary VS Code profiles use `tmp/reader-performance/`.

```sh
npm run compile
python test/performance/make_fixtures.py
npm run bench:reader -- "path/to/paper.pdf"
npm run bench:reader -- --search "path/to/paper.pdf"
npm run bench:reader -- --compare-preview "path/to/previous/assets" "path/to/paper.pdf"
```

Omitting the paper path uses the local `manual-tests/main-v5.pdf`. On a fresh checkout, pass your own paper. To measure all paper workloads, choose one with internal links on its first six pages and searchable occurrences of `model` and `network`. Use the same input files across runs when comparing timings.

The generator builds a 400-page searchable text document and an 80-page image-only document with one distinct 150-dpi JPEG per page. Both have twenty clickable index entries distributed from page 2 to the last page. To use another installed desktop build, set `VSCODE_EXECUTABLE` to its executable. The default uses VS Code 1.134.0 from the extension test cache and downloads it when needed.

For a preview comparison, supply a previous build's `assets` directory containing `academic` and `shared`. Each variant uses its own compiled webview modules and styles with the current extension host and bundled PDF.js. You can also pass a single compatible `citationPreview.js` to measure an entry-script change in isolation. For each PDF the runner opens four fresh tabs in one desktop window in the order before, after, after, before and verifies which variant loaded. It writes the comparison scope, per-visit timings, image surfaces, process memory, input hashes and entry-script hashes to `benchmark/preview-comparison.json`.

## Measurements

- **Search** starts at 85% of the document and times finding the first match, showing its text-layer highlight and matching every page. Each fresh reader then changes the query, advances to the next match and pastes the first query. The runner checks an image-only file for the no-results case and records the result page, index, final total and number of progress notifications. Each input has three trials in `benchmark/search-results.json`.
- **Open** measures the time from pressing Enter on the selected Quick Open result to PDF.js finishing the first page canvas. It includes creating the webview and the local extension host reading and sending the PDF. The runner also records the interval from the webview receiving the load to the same render event.
- **Jump** measures assigning the viewer's page number through the next animation frame after the target canvas has finished rendering in view. Each trial jumps to 85%, 20%, 70%, 35% and 100% of the document, in that order. For a newly drawn page the runner also records the wait for PDF.js's target-page `pagerender`, the time until `pagerendered`, and the remaining time until the measured frame. A previously rendered destination has only an end-to-end time.
- **Repeated previews** inspect the first six pages for internal links and use the first with twenty links, or the page with the most links. The runner opens up to twenty in PDF order, three times. It validates each destination page, waits for encoding or a cached image, releases Control and samples memory with the popup closed after 1.5 seconds idle. It records the isolated VS Code process tree's private bytes on Windows or summed RSS on macOS/Linux, the webview JS heap when available, and live PNG object URLs with their compressed size.
- **Page image memory** estimates decoded images attached to PDF.js page views, including the subset outside the viewer's page buffer. The runner uses four bytes per pixel for bitmap-backed images and the byte length for raw arrays. These numbers describe reachable image content. They cannot be added to the separately measured process private bytes. On Windows the samples also group private bytes by Electron process type, including the GPU process.

Each input gets its own VS Code process and temporary profile. A small separate PDF warms the extension, then the input opens three times under different filenames, with a fresh editor and normal OS file caching. The memory exercise runs on the third open. The runner samples the process tree 1.5 seconds after closing the warm-up tab and at 1.5 and 30 seconds after the last document closes. The full per-trial data, input hashes, viewport, DPI and machine details are written to `benchmark/results.json`. Compare runs on the same machine and build with the same input files.
