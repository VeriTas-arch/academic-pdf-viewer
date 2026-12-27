const value = document.getElementById("pdf-preview-config")?.getAttribute("data-config");
if (!value) {
    throw new Error("Could not load the PDF viewer configuration.");
}
export const config = JSON.parse(value);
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
    if (manager.active !== selectedView) {
        manager.switchView(sidebarViews.pages, false);
    }
}
const findOptions = ["highlightAll", "caseSensitive", "entireWord", "matchDiacritics"];
let pendingFind;
let restoringFindMatch = false;
function coordinateHistoryWrites(application) {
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
}
export const pdfjsAdapter = {
    configureViewerOptions(options) {
        if (!options) {
            return false;
        }
        options.set("disablePreferences", true);
        options.set("defaultUrl", "");
        options.set("localeProperties", { lang: config.language });
        options.set("disableHistory", true);
        options.set("enableScripting", false);
        options.set("annotationEditorMode", pdfjsLib.AnnotationEditorType.DISABLE);
        options.set("enableComment", false);
        options.set("enableSignatureEditor", false);
        for (const name of ["cMapUrl", "iccUrl", "imageResourcesPath", "standardFontDataUrl", "wasmUrl", "workerSrc"]) {
            options.set(name, config[name]);
        }
        options.set("cursorToolOnLoad", 0);
        if (config.diffRole) {
            // The diff synchronizes vertically. Ordinary readers use PDF.js's per-file layout history.
            options.set("scrollModeOnLoad", 0);
            options.set("spreadModeOnLoad", 0);
        }
        options.set("sidebarViewOnLoad", 0);
        return true;
    },
    disableSave(application) {
        // PDF.js binds this handler at startup for Save, SaveAs actions and close.
        application.downloadOrSave = () => Promise.resolve();
    },
    get documentOptions() {
        const { cMapUrl, iccUrl, standardFontDataUrl, wasmUrl } = config;
        return { isEvalSupported: false, useWorkerFetch: false, cMapPacked: true, cMapUrl, iccUrl, standardFontDataUrl, wasmUrl };
    },
    canvasAnnotationMode(annotations) {
        // Link-only pages can reuse the reader's drawing instructions. Widgets need their appearances painted.
        return annotations?.every(annotation => annotation.subtype === "Link")
            ? pdfjsLib.AnnotationMode.ENABLE_FORMS : pdfjsLib.AnnotationMode.ENABLE;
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
    interceptDocumentLoad(application, fingerprint, onLoad) {
        const load = application.load;
        application.load = function (document) {
            onLoad();
            const info = document._pdfInfo;
            if (info) {
                info.fingerprints = [fingerprint];
            }
            const result = load.call(this, document);
            coordinateHistoryWrites(this);
            return result;
        };
        return () => { application.load = load; };
    },
    installReadOnlyForms(bus) {
        const readOnlyPages = new WeakSet();
        bus.on("pagerender", ({ source }) => {
            const page = source.pdfPage;
            if (!page || readOnlyPages.has(page)) {
                return;
            }
            readOnlyPages.add(page);
            const getAnnotations = page.getAnnotations.bind(page);
            page.getAnnotations = async (options) => {
                const annotations = await getAnnotations(options);
                for (const annotation of annotations) {
                    // PDF.js can reset even read-only fields from a PDF link.
                    if (annotation.resetForm) {
                        delete annotation.resetForm;
                    }
                }
                return annotations;
            };
        });
        const lockFormFields = ({ source }) => {
            // Native widgets also display values from PDFs without saved field appearances.
            for (const field of source.div.querySelectorAll(".annotationLayer :is(input, textarea, select)[data-element-id], .xfaLayer :is(input, textarea, select, button)")) {
                if (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type === "text")) {
                    field.readOnly = true;
                }
                else {
                    field.disabled = true;
                }
            }
        };
        bus.on("xfalayerrendered", lockFormFields);
        bus.on("annotationlayerrendered", lockFormFields);
    },
    observeTextLayers(bus) {
        const watched = new WeakSet();
        const geometry = new WeakMap();
        bus.on("pagerender", ({ source }) => {
            const page = source.pdfPage;
            if (!page || watched.has(page)) {
                return;
            }
            watched.add(page);
            // Observe the stream the native text layer already needs. Keep geometry
            // with that layer so evicting a page also releases the text runs.
            const streamText = page.streamTextContent.bind(page);
            page.streamTextContent = options => {
                const stream = streamText(options);
                const layer = source.textLayer?.div;
                if (!layer || !options?.includeMarkedContent || !options.disableNormalization) {
                    return stream;
                }
                const content = { items: [], styles: {} };
                geometry.set(layer, content);
                return stream.pipeThrough(new TransformStream({
                    transform(chunk, controller) {
                        Object.assign(content.styles, chunk.styles);
                        for (const item of chunk.items) {
                            if (item.str) {
                                content.items.push(item);
                            }
                        }
                        controller.enqueue(chunk);
                    }
                }));
            };
        });
        return geometry;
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
        if (manager) {
            selectSidebarView(manager, view);
        }
    },
    restoreSidebarState(state) {
        const manager = getViewsManager();
        if (!manager) {
            return;
        }
        selectSidebarView(manager, state.view);
        if (state.isOpen) {
            manager.switchView(manager.active, true);
        }
        else if (manager.isOpen) {
            manager.close();
        }
    },
    interceptNavigation(app, recordDeparture) {
        const linkService = app.pdfLinkService;
        // goToPage reaches _setCurrentPageNumber below only after PDF.js validates the page or label.
        for (const method of ["goToDestination", "setHash"]) {
            const navigate = linkService[method].bind(linkService);
            linkService[method] = (...args) => {
                recordDeparture();
                return navigate(...args);
            };
        }
        const viewer = app.pdfViewer;
        const setCurrentPageNumber = viewer._setCurrentPageNumber;
        if (typeof setCurrentPageNumber === "function") {
            viewer._setCurrentPageNumber = function (pageNumber, resetCurrentPageView) {
                if (resetCurrentPageView && pageNumber !== viewer.currentPageNumber) {
                    recordDeparture();
                }
                return setCurrentPageNumber.call(this, pageNumber, resetCurrentPageView);
            };
        }
    }
};
