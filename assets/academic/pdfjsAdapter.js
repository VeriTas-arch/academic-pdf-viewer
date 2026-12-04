/// <reference path="./globals.d.ts" />
"use strict";
(function () {
    const sidebarViews = {
        pages: 1,
        outline: 2,
        attachments: 3,
        layers: 4
    };
    function getViewsManager() {
        const manager = window.PDFViewerApplication?.viewsManager;
        return manager && typeof manager.switchView === "function" ? manager : null;
    }
    function getSidebarView(value) {
        for (const [view, id] of Object.entries(sidebarViews)) {
            if (id === value) {
                return view;
            }
        }
        return null;
    }
    function selectSidebarView(manager, view) {
        const selectedView = sidebarViews[view];
        manager.switchView(selectedView, false);
        if (manager.active === selectedView) {
            return true;
        }
        manager.switchView(sidebarViews.pages, false);
        return false;
    }
    const patchedPageViewers = new WeakSet();
    let initialized;
    const findOptions = ["highlightAll", "caseSensitive", "entireWord", "matchDiacritics"];
    let pendingFind;
    let restoringFindMatch = false;
    const adapter = {
        whenInitialized() {
            return initialized ??= new Promise((resolve, reject) => {
                const connect = () => {
                    const app = window.PDFViewerApplication;
                    if (app) {
                        document.removeEventListener("webviewerloaded", connect);
                        window.removeEventListener("load", connect);
                        void app.initializedPromise.then(() => resolve(app), reject);
                    }
                };
                document.addEventListener("webviewerloaded", connect, { once: true });
                window.addEventListener("load", connect, { once: true });
                connect();
            });
        },
        get documentOptions() {
            const { cMapUrl, iccUrl, standardFontDataUrl, wasmUrl } = window.academicViewerConfiguration;
            return { isEvalSupported: false, useWorkerFetch: false, cMapPacked: true, cMapUrl, iccUrl, standardFontDataUrl, wasmUrl };
        },
        canvasAnnotationMode(annotations) {
            // Link-only pages can reuse the reader's drawing instructions. Widgets need their appearances painted.
            return annotations?.every(annotation => annotation.subtype === "Link")
                ? pdfjsLib.AnnotationMode.ENABLE_FORMS : pdfjsLib.AnnotationMode.ENABLE;
        },
        getApplication() {
            return window.PDFViewerApplication ?? null;
        },
        getViewer() {
            return window.PDFViewerApplication?.pdfViewer ?? null;
        },
        scaleLinkBorders(pageView) {
            const layer = pageView.div.querySelector(".annotationLayer");
            if (!layer) {
                return;
            }
            // Canvas rounding changes the page's CSS size, but its rendering
            // transform still maps PDF points at the exact viewport scale. Using
            // the rounded size for percentage-based annotations causes zoom drift.
            const [x1, y1, x2, y2] = pageView.viewport.viewBox;
            layer.style.width = `calc(${x2 - x1}px * var(--total-scale-factor))`;
            layer.style.height = `calc(${y2 - y1}px * var(--total-scale-factor))`;
            for (const link of layer.querySelectorAll(".linkAnnotation")) {
                const width = link.style.borderWidth;
                // PDF.js places CSS borders inside the annotation rectangle. Draw
                // a stronger, centered stroke separately so it cannot inset the link
                // target or crowd the glyph. Keep PDF coordinates and styles intact.
                if (width.endsWith("px") && parseFloat(width) > 0) {
                    link.style.setProperty("--academic-link-stroke", `calc(${parseFloat(width) * 1.5}px * var(--total-scale-factor))`);
                    link.style.borderWidth = "0";
                    link.classList.add("academic-link-border");
                }
            }
        },
        getPdfLocation(viewer) {
            const view = viewer.getPageView(viewer.currentPageNumber - 1);
            if (!view?.div.clientHeight) {
                return { left: null, top: null };
            }
            // The toolbar's current page may differ from the first partially visible page.
            const container = viewer.container.getBoundingClientRect();
            const page = view.div.getBoundingClientRect();
            const [left, top] = view.viewport.convertToPdfPoint(container.left + viewer.container.clientLeft - page.left - view.div.clientLeft, container.top + viewer.container.clientTop - page.top - view.div.clientTop);
            return { left, top };
        },
        setDocumentFingerprint(document, fingerprint) {
            const info = document._pdfInfo;
            if (!info) {
                return false;
            }
            info.fingerprints = [fingerprint];
            return true;
        },
        coordinateHistoryWrites(application) {
            const store = application.store;
            if (!store?._writeToStorage || !store._readFromStorage) {
                return;
            }
            const write = store._writeToStorage.bind(store);
            let queued;
            const merge = async () => {
                // Each open viewer holds its own snapshot of the same 20-file PDF.js history.
                const saved = JSON.parse(await store._readFromStorage() || "{}");
                const others = Array.isArray(saved?.files) ? saved.files.filter(file => file?.fingerprint !== store.file.fingerprint) : [];
                store.database.files = [...others.slice(-19), store.file];
                queued = undefined;
                return write();
            };
            store._writeToStorage = () => {
                if (!queued) {
                    const task = navigator.locks?.request("academic-pdf-view-history", merge) ?? merge();
                    queued = task;
                    void task.catch(() => {
                        if (queued === task) {
                            queued = undefined;
                        }
                    });
                }
                return queued;
            };
        },
        get restoringFindMatch() { return restoringFindMatch; },
        captureFindState(application) {
            const { findBar: bar, findController: controller } = application;
            const query = bar.findField.value;
            const selected = pendingFind?.state.query === query ? pendingFind.state
                : controller.state?.query === query && bar.findField.dataset.status !== "pending" ? controller.selected : null;
            return {
                query,
                opened: bar.opened,
                highlightAll: bar.highlightAll.checked,
                caseSensitive: bar.caseSensitive.checked,
                entireWord: bar.entireWord.checked,
                matchDiacritics: bar.matchDiacritics.checked,
                pageIdx: selected?.pageIdx ?? -1,
                matchIdx: selected?.matchIdx ?? -1
            };
        },
        repeatFind(application, previous) {
            const { findBar: bar } = application;
            if (!bar.findField.value) {
                bar.open();
            }
            else if (pendingFind?.state.query === bar.findField.value) {
                pendingFind.repeat(previous);
            }
            else {
                bar.dispatchEvent("again", previous);
            }
        },
        restoreFindState(application, state) {
            pendingFind?.abort.abort();
            const { findBar: bar, findController: controller, eventBus } = application;
            bar.findField.value = state.query;
            for (const option of findOptions) {
                bar[option].checked = state[option];
            }
            if (state.opened) {
                bar.open();
            }
            if (!state.query) {
                return;
            }
            const abort = new AbortController();
            const options = { signal: abort.signal };
            const restored = Promise.withResolvers();
            abort.signal.addEventListener("abort", () => {
                pendingFind = undefined;
                restored.resolve(false);
            }, { once: true });
            eventBus.on("pagesdestroy", () => abort.abort(), options);
            let started = false;
            const search = () => {
                if (started) {
                    return;
                }
                started = true;
                const viewer = application.pdfViewer;
                let seeded = false;
                // PDF.js initializes its search offset just before notifying text layers.
                // Start on the saved page without walking every preceding match.
                eventBus.on("updatetextlayermatches", ({ pageIndex }) => {
                    if (!seeded && pageIndex === -1 && state.pageIdx >= 0 && state.pageIdx < viewer.pagesCount) {
                        controller._offset.pageIdx = state.pageIdx;
                        seeded = true;
                    }
                }, options);
                eventBus.on("updatefindcontrolstate", result => {
                    if (result.state === 3) { // FindState.PENDING
                        return;
                    }
                    if (state.matchIdx >= 0 && controller.selected.pageIdx === state.pageIdx) {
                        const index = Math.min(state.matchIdx, controller.pageMatches[state.pageIdx].length - 1);
                        const delta = index - controller.selected.matchIdx;
                        controller.selected.matchIdx = controller._offset.matchIdx = index;
                        if (result.matchesCount.current > 0) {
                            bar.updateResultsCount({ ...result.matchesCount, current: result.matchesCount.current + delta });
                        }
                    }
                    // PDF.js scrolls immediately after announcing a match. A resumed
                    // search should keep the place the reader had scrolled to.
                    const { currentPageNumber, container } = viewer;
                    const { scrollLeft, scrollTop } = container;
                    restoringFindMatch = true;
                    queueMicrotask(() => {
                        try {
                            if (!abort.signal.aborted) {
                                controller._scrollMatches = false;
                                if (viewer.currentPageNumber !== currentPageNumber) {
                                    viewer.currentPageNumber = currentPageNumber;
                                }
                                container.scrollTo(scrollLeft, scrollTop);
                                viewer.update();
                                restored.resolve(true);
                            }
                        }
                        finally {
                            restoringFindMatch = false;
                            abort.abort();
                        }
                    });
                }, options);
                bar.dispatchEvent("again");
                eventBus.on("find", () => abort.abort(), options);
                eventBus.on("findbarclose", () => abort.abort(), options);
            };
            // A hidden bar defers indexing. Restore its match before applying keyboard steps in order.
            let steps = restored.promise;
            pendingFind = {
                state, abort,
                repeat(previous) {
                    steps = steps.then(ready => {
                        if (ready) {
                            bar.dispatchEvent("again", previous);
                        }
                        return ready;
                    });
                    search();
                },
            };
            if (state.opened) {
                search();
            }
            else {
                bar.findField.addEventListener("focus", search, { ...options, once: true });
                eventBus.on("find", () => { if (!started) {
                    abort.abort();
                } }, options);
            }
        },
        getSidebarState() {
            const manager = getViewsManager();
            const view = manager && getSidebarView(manager.active);
            return manager && view ? { view, isOpen: manager.isOpen } : null;
        },
        setSidebarView(view) {
            const manager = getViewsManager();
            if (!manager) {
                return false;
            }
            return selectSidebarView(manager, view);
        },
        restoreSidebarState(state) {
            const manager = getViewsManager();
            if (!manager) {
                return false;
            }
            const selected = selectSidebarView(manager, state.view);
            if (state.isOpen) {
                manager.switchView(manager.active, true);
            }
            else if (manager.isOpen) {
                manager.close();
            }
            return selected;
        },
        interceptPageNumberChanges(viewer, beforeChange) {
            if (patchedPageViewers.has(viewer)) {
                return true;
            }
            const privateViewer = viewer;
            const setCurrentPageNumber = privateViewer._setCurrentPageNumber;
            if (typeof setCurrentPageNumber !== "function") {
                return false;
            }
            privateViewer._setCurrentPageNumber = function (pageNumber, resetCurrentPageView) {
                beforeChange(pageNumber, resetCurrentPageView);
                return setCurrentPageNumber.call(this, pageNumber, resetCurrentPageView);
            };
            patchedPageViewers.add(viewer);
            return true;
        }
    };
    window.academicPdfJsAdapter = adapter;
}());
