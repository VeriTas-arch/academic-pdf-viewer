type Box = [number, number, number, number];

function transformedBox(matrix: number[], box: Box): Box {
    const bounds: Box = [Infinity, Infinity, -Infinity, -Infinity];
    pdfjsLib.Util.axialAlignedBoundingBox(box, matrix, bounds);
    return bounds;
}

// A filled PDF path may close implicitly, use closePath, or repeat its first vertex.
function isFilledRectangle(path: ArrayLike<number> | undefined): boolean {
    if (!path || path[0] !== 0 || path[3] !== 1 || path[6] !== 1 || path[9] !== 1) {
        return false;
    }
    const end = path.length - (path[path.length - 1] === 4 && path.length % 3 === 1 ? 1 : 0);
    if (end !== 12 && !(end === 15 && path[12] === 1 && path[13] === path[1] && path[14] === path[2])) {
        return false;
    }
    return (path[1] === path[4] && path[5] === path[8] && path[7] === path[10] && path[11] === path[2]) ||
        (path[2] === path[5] && path[4] === path[7] && path[8] === path[11] && path[10] === path[1]);
}

// Join only along a complete shared edge; whitespace between panels stays dark.
function joinBoxes(a: Box, b: Box): Box | undefined {
    const close = (x: number, y: number) => Math.abs(x - y) < 0.001;
    if ((close(a[0], b[0]) && close(a[2], b[2]) && (close(a[1], b[3]) || close(a[3], b[1]))) ||
        (close(a[1], b[1]) && close(a[3], b[3]) && (close(a[0], b[2]) || close(a[2], b[0])))) {
        return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
    }
    return undefined;
}

async function continuousToneBounds(page: PdfJsPage): Promise<Box[] | null> {
    const { OPS, AnnotationMode, Util } = pdfjsLib;
    const { fnArray, argsArray } = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
    const boxes: Box[] = [];
    const state = {
        matrix: [1, 0, 0, 1, 0, 0], clip: page.getViewport({ scale: 1 }).viewBox as Box | null,
        patternedFill: false, patternedStroke: false
    };
    const stack: (typeof state)[] = [];
    let clipNextPath = false;
    let lastTile: Box | undefined;
    let strip: Box | undefined;

    function finishStrip(): void {
        if (strip) {
            const previous = boxes.at(-1);
            const joined = previous && joinBoxes(previous, strip);
            if (joined) {
                boxes[boxes.length - 1] = joined;
            } else {
                boxes.push(strip);
            }
        }
        strip = lastTile = undefined;
    }

    function protectImage(matrix: number[]): void {
        const image = state.clip && Util.intersect(state.clip, transformedBox(matrix, [0, 0, 1, 1]));
        if (image) {
            boxes.push(image);
        }
    }

    for (let i = 0; i < fnArray.length; i++) {
        const op = fnArray[i];
        const args = argsArray[i] ?? [];
        if (op === OPS.save || op === OPS.beginGroup || op === OPS.paintFormXObjectBegin) {
            stack.push({ ...state });
            if (op !== OPS.save) {
                const group = op === OPS.beginGroup ? args[0] as { matrix?: number[]; bbox?: Box } : undefined;
                const transform = group ? group.matrix : args[0] as number[] | null;
                const box = group ? group.bbox : args[1] as Box | null;
                const local = transform ? Util.transform(state.matrix, transform) : state.matrix;
                if (box && state.clip) {
                    state.clip = Util.intersect(state.clip, transformedBox(local, box));
                }
                // The form immediately inside a transparency group applies its matrix.
                if (!group) {
                    state.matrix = local;
                }
            }
        } else if (op === OPS.restore || op === OPS.endGroup || op === OPS.paintFormXObjectEnd) {
            Object.assign(state, stack.pop());
        } else if (op === OPS.transform) {
            state.matrix = Util.transform(state.matrix, args as number[]);
        } else if (op === OPS.clip || op === OPS.eoClip) {
            clipNextPath = true;
        } else if (op === OPS.setFillColorN || op === OPS.setFillRGBColor || op === OPS.setFillTransparent) {
            state.patternedFill = op === OPS.setFillColorN;
        } else if (op === OPS.setStrokeColorN || op === OPS.setStrokeRGBColor || op === OPS.setStrokeTransparent) {
            state.patternedStroke = op === OPS.setStrokeColorN;
        } else if (op === OPS.constructPath) {
            const paint = args[0] as number;
            const fillOnly = paint === OPS.fill || paint === OPS.eoFill;
            const fillStroke = paint >= OPS.fillStroke && paint <= OPS.closeEOFillStroke;
            const patterned = (state.patternedFill && (fillOnly || fillStroke)) ||
                (state.patternedStroke && (paint === OPS.stroke || paint === OPS.closeStroke || fillStroke));
            const tile = fillOnly && isFilledRectangle((args[1] as ArrayLike<number>[] | null)?.[0]);
            const box = (clipNextPath || tile || patterned) && state.clip && args[2]
                ? Util.intersect(state.clip, transformedBox(state.matrix, args[2] as Box)) : null;
            if (clipNextPath) {
                state.clip = box;
                clipNextPath = false;
            }
            if (patterned && box) {
                finishStrip();
                boxes.push(box);
            } else if (tile && box) {
                const joined = lastTile && Math.abs((box[2] - box[0]) - (lastTile[2] - lastTile[0])) < 0.001 &&
                    Math.abs((box[3] - box[1]) - (lastTile[3] - lastTile[1])) < 0.001 && joinBoxes(strip ?? lastTile, box);
                if (joined) {
                    strip = joined;
                } else {
                    finishStrip();
                }
                lastTile = box;
            } else {
                finishStrip();
            }
        } else if (op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject) {
            protectImage(state.matrix);
        } else if (op === OPS.paintImageXObjectRepeat) {
            const [, sx, sy, positions] = args as [unknown, number, number, ArrayLike<number>];
            for (let j = 0; j < positions.length && boxes.length <= 256; j += 2) {
                protectImage(Util.transform(state.matrix, [sx, 0, 0, sy, positions[j], positions[j + 1]]));
            }
        } else if (op === OPS.paintInlineImageXObjectGroup) {
            for (const { transform } of args[1] as { transform: number[] }[]) {
                protectImage(Util.transform(state.matrix, transform));
                if (boxes.length > 256) {
                    return null;
                }
            }
        } else if (state.clip && op === OPS.shadingFill) {
            boxes.push(state.clip);
        }
        if (boxes.length > 256) {
            return null;
        }
    }
    finishStrip();
    return boxes;
}

export function installDarkPaper(app: PdfJsApplication, enabled: boolean, save: (value: boolean) => void): void {
    // Shift each sRGB channel by 0.85 - 1.7 * mean(R,G,B). This reverses
    // neutral ink and paper while preserving channel differences until clipping.
    document.body.insertAdjacentHTML("beforeend", `<svg width="0" height="0" style="position:absolute" aria-hidden="true">
        <filter id="academicPaperInk" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
            <feColorMatrix values=".43333 -.56667 -.56666 0 .85
                -.56667 .43333 -.56666 0 .85
                -.56667 -.56666 .43333 0 .85
                0 0 0 1 0"/>
        </filter></svg>`);
    const button = document.createElement("button");
    button.id = "academicDarkPaper";
    button.type = "button";
    button.className = "toolbarButton labeled";
    const label = document.createElement("span");
    label.textContent = "Dark paper";
    button.append(label);
    document.getElementById("secondaryToolbarButtonContainer")!.prepend(button);
    const bounds = new WeakMap<PdfJsPage, Promise<Box[] | null>>();
    const screen = matchMedia("screen and (forced-colors: none)");

    async function apply(view: PdfJsPageView): Promise<void> {
        if (!enabled || !screen.matches) {
            return;
        }
        const page = view.pdfPage;
        const wrapper = view.div.querySelector<HTMLElement>(".canvasWrapper");
        if (!page || !wrapper?.querySelector("canvas")) {
            return;
        }
        let pending = bounds.get(page);
        if (!pending) {
            pending = continuousToneBounds(page).catch(() => null);
            bounds.set(page, pending);
        }
        const boxes = await pending;
        if (!enabled || !wrapper.isConnected || page !== view.pdfPage) {
            return;
        }
        if (!boxes) {
            wrapper.classList.add("academicImagePage");
            return;
        }
        const viewport = view.viewport;
        const holes = boxes.map(box => {
            const [l, t, r, b] = transformedBox(viewport.transform, box);
            return `<rect x="${l}" y="${t}" width="${r - l}" height="${b - t}"/>`;
        }).join("");
        if (holes) {
            const mask = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewport.width} ${viewport.height}" preserveAspectRatio="none"><rect width="100%" height="100%" fill="white"/>${holes}</svg>`;
            wrapper.style.setProperty("--academic-paper-mask", `url("data:image/svg+xml,${encodeURIComponent(mask)}")`);
        } else {
            wrapper.style.removeProperty("--academic-paper-mask");
        }
        wrapper.classList.toggle("academicFigureMask", !!holes);
        wrapper.classList.add("academicDarkSurface");
    }
    function update(): void {
        button.disabled = !screen.matches;
        button.setAttribute("aria-pressed", String(enabled));
        button.classList.toggle("toggled", enabled);
        document.getElementById("viewer")!.classList.toggle("academicDarkPaper", enabled);
        if (enabled && screen.matches) {
            for (const view of app.pdfViewer.getCachedPageViews()) {
                void apply(view);
            }
        }
    }
    button.addEventListener("click", () => {
        enabled = !enabled;
        update();
        save(enabled);
        document.getElementById("secondaryToolbarToggleButton")?.click();
        app.pdfViewer.container.focus({ preventScroll: true });
    });
    app.eventBus.on("pagerendered", ({ source, isDetailView }: { source: PdfJsPageView; isDetailView: boolean }) => {
        if (!isDetailView) {
            void apply(source);
        }
    });
    screen.addEventListener("change", update);
    update();
}
