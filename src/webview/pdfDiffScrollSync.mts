import type { DiffScrollAnchor, ExtensionMessage } from "../shared/protocol.js";
import { vscodeApi } from "./extensionMessages.js";

export class DiffScrollSync {
    private loadId?: number;
    private scrollFrame?: number;
    private releaseFrame?: number;
    private lastSent: DiffScrollAnchor | null = null;

    constructor(
        private readonly viewer: PdfJsViewer,
        private readonly withScrollPage: (side: AcademicDiffRole, page: number, apply: (page: number) => void) => void,
        onScroll: () => void
    ) {
        viewer.container.addEventListener("scroll", () => {
            if (this.scrollFrame !== undefined) {
                return;
            }
            this.scrollFrame = requestAnimationFrame(() => {
                this.scrollFrame = undefined;
                onScroll();
                this.send();
            });
        }, { passive: true });
    }

    reset(loadId?: number): void {
        if (this.scrollFrame !== undefined) {
            cancelAnimationFrame(this.scrollFrame);
            this.scrollFrame = undefined;
        }
        if (this.releaseFrame !== undefined) {
            cancelAnimationFrame(this.releaseFrame);
            this.releaseFrame = undefined;
        }
        this.lastSent = null;
        this.loadId = loadId;
    }

    apply(message: ExtensionMessage<"diff.applyScroll">): void {
        if (message.loadId === this.loadId) {
            this.withScrollPage("original", message.pageNumber, page => this.scrollToAnchor(message, page));
        }
    }

    private send(): void {
        const { loadId } = this;
        if (loadId === undefined || this.releaseFrame !== undefined) {
            return;
        }
        const anchor = readScrollAnchor(this.viewer);
        if (!anchor || isSameScrollAnchor(anchor, this.lastSent)) {
            return;
        }
        this.lastSent = anchor;
        this.withScrollPage("modified", anchor.pageNumber, pageNumber => {
            vscodeApi.postMessage({ type: "diff.scroll", loadId, ...anchor, pageNumber });
        });
    }

    private scrollToAnchor(message: DiffScrollAnchor, pageNumber: number): void {
        const viewer = this.viewer;
        if (viewer.pagesCount < 1) {
            return;
        }

        const container = viewer.container;
        const maximumScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
        let targetScrollTop: number;
        if (pageNumber > viewer.pagesCount) {
            targetScrollTop = message.documentRatio * maximumScrollTop;
        } else {
            const pageView = viewer.getPageView(pageNumber - 1);
            if (!pageView || pageView.div.offsetHeight < 1) {
                return;
            }
            targetScrollTop = Math.min(
                maximumScrollTop,
                Math.max(
                    0,
                    pageView.div.offsetTop + message.pageRatio * pageView.div.offsetHeight
                )
            );
        }
        if (Math.abs(container.scrollTop - targetScrollTop) < 0.5) {
            return;
        }

        if (this.releaseFrame !== undefined) {
            cancelAnimationFrame(this.releaseFrame);
        }
        container.scrollTop = targetScrollTop;
        // Suppress the scroll event and its deferred send after applying a remote anchor.
        this.releaseFrame = requestAnimationFrame(() => {
            this.releaseFrame = requestAnimationFrame(() => {
                this.releaseFrame = undefined;
            });
        });
    }
}

function readScrollAnchor(viewer: PdfJsViewer): DiffScrollAnchor | null {
    const pageCount = viewer.pagesCount;
    if (pageCount < 1) {
        return null;
    }

    const scrollTop = viewer.container.scrollTop;
    let pageNumber = Math.min(Math.max(viewer.currentPageNumber, 1), pageCount);
    let pageView = viewer.getPageView(pageNumber - 1);
    if (!pageView) {
        return null;
    }

    while (pageNumber > 1 && pageView.div.offsetTop > scrollTop + 1) {
        const previousPage = viewer.getPageView(pageNumber - 2);
        if (!previousPage) {
            break;
        }
        pageNumber -= 1;
        pageView = previousPage;
    }
    while (pageNumber < pageCount) {
        const nextPage = viewer.getPageView(pageNumber);
        if (!nextPage || nextPage.div.offsetTop > scrollTop + 1) {
            break;
        }
        pageNumber += 1;
        pageView = nextPage;
    }

    const pageHeight = pageView.div.offsetHeight;
    if (pageHeight < 1) {
        return null;
    }
    return {
        pageNumber,
        pageRatio: clampUnit((scrollTop - pageView.div.offsetTop) / pageHeight),
        documentRatio: clampUnit(
            scrollTop / Math.max(1, viewer.container.scrollHeight - viewer.container.clientHeight)
        )
    };
}

function isSameScrollAnchor(
    first: DiffScrollAnchor,
    second: DiffScrollAnchor | null
): boolean {
    return second !== null
        && first.pageNumber === second.pageNumber
        && Math.abs(first.pageRatio - second.pageRatio) < 0.0005
        && Math.abs(first.documentRatio - second.documentRatio) < 0.0005;
}

function clampUnit(value: number): number {
    return Math.min(1, Math.max(0, value));
}
