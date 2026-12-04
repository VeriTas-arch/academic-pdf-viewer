type AcademicDiffRole = import("../shared/protocol").DiffRole;
type AcademicMouseButtonMapping = import("../shared/protocol").MouseButtonMapping;
type AcademicSidebarView = import("../shared/protocol").SidebarView;

interface PdfRangeTransport {
    requestDataRange(begin: number, end: number): void;
    onDataRange(begin: number, chunk: Uint8Array): void;
    abort(): void;
}

interface PdfJsEventBus {
    on<T>(name: string, listener: (event: T) => void, options?: { signal: AbortSignal }): void;
    off<T>(name: string, listener: (event: T) => void): void;
}

/** Rectangle in PDF.js viewport coordinates, after scale and rotation. */
type ViewportRect = Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">;

interface PdfJsViewport {
    width: number;
    height: number;
    viewBox: number[];
    scale: number;
    userUnit: number;
    transform: number[];
    convertToViewportPoint(x: number, y: number): number[];
    convertToPdfPoint(x: number, y: number): number[];
}

interface PdfJsTextItem {
    dir?: string;
    fontName?: string;
    str?: string;
    transform?: number[];
    width?: number;
}

interface PdfJsTextStyle {
    vertical?: boolean;
    ascent?: number;
    descent?: number;
    fontFamily?: string;
}

interface PdfJsTextContent {
    items: PdfJsTextItem[];
    styles?: Record<string, PdfJsTextStyle>;
}

type PdfJsDestination = string | unknown[];

interface PdfJsAnnotation {
    id?: string;
    subtype?: string;
    resetForm?: unknown;
    rect?: number[];
    dest?: PdfJsDestination;
}

interface PdfJsRenderTask {
    promise: Promise<void>;
    cancel(): void;
}

interface PdfJsPage {
    readonly pageNumber: number;
    readonly commonObjs: {
        has(id: string): boolean;
        get(id: string): { systemFontInfo?: { css: string; loadedName: string; style: { style: string; weight: string } } };
    };
    cleanup(): boolean;
    streamTextContent(options?: { includeMarkedContent?: boolean; disableNormalization?: boolean }): ReadableStream<PdfJsTextContent>;
    getAnnotations(options: { intent: "display" }): Promise<PdfJsAnnotation[]>;
    getTextContent(): Promise<PdfJsTextContent>;
    getOperatorList(options: { annotationMode: number }): Promise<{ fnArray: number[]; argsArray: (unknown[] | null)[] }>;
    getViewport(options: { scale: number; offsetX?: number; offsetY?: number }): PdfJsViewport;
    render(options: {
        canvasContext: CanvasRenderingContext2D;
        viewport: PdfJsViewport;
        annotationMode?: number;
        background?: string;
    }): PdfJsRenderTask;
}

interface PdfJsDocument {
    getOutline(): Promise<PdfOutlineItem[] | null>;
    numPages: number;
    cachedPageNumber?(destinationReference: object): number | null;
    getDestination(name: string): Promise<unknown[] | null>;
    getPage(pageNumber: number): Promise<PdfJsPage>;
    getPageIndex(destinationReference: object): Promise<number>;
}

interface PdfOutlineItem {
    title: string;
    dest?: PdfJsDestination | null;
    items: PdfOutlineItem[];
}

interface PdfJsPageView {
    annotationLayer?: { renderForms: boolean } | null;
    textLayer?: { div: HTMLElement } | null;
    id: number;
    div: HTMLElement;
    pdfPage?: PdfJsPage;
    renderingState: number;
    viewport: PdfJsViewport;
    destroy(): void;
    setPdfPage(page: PdfJsPage): void;
}

interface PdfJsViewer {
    container: HTMLElement;
    currentPageNumber: number;
    currentScale: number;
    currentScaleValue: string;
    isInPresentationMode: boolean;
    scrollMode: number;
    spreadMode: number;
    pagesCount: number;
    pagesPromise: Promise<void>;
    forceRendering(): boolean;
    getPageView(index: number): PdfJsPageView | undefined;
    getCachedPageViews(): ReadonlySet<PdfJsPageView>;
    update(): void;
    updateScale(options: { scaleFactor: number; origin: [number, number]; drawingDelay: number }): void;
    scrollPageIntoView(options: {
        pageNumber: number;
        destArray: unknown[];
        allowNegativeOffset: boolean;
        ignoreDestinationZoom: boolean;
        center?: "vertical" | "horizontal" | "both";
    }): void;
}

interface PdfJsLinkService {
    goToDestination(...args: unknown[]): unknown;
    goToPage(...args: unknown[]): unknown;
    setHash(...args: unknown[]): unknown;
}

interface PdfJsApplication {
    initializedPromise: Promise<void>;
    eventBus: PdfJsEventBus;
    pdfDocument: PdfJsDocument | null;
    pdfLinkService: PdfJsLinkService;
    pdfLoadingTask: PdfJsLoadingTask | null;
    pdfViewer: PdfJsViewer;
    close(): Promise<void>;
    downloadOrSave(): Promise<void>;
    load(pdfDocument: PdfJsDocument): unknown;
    open(options: Record<string, unknown>): Promise<unknown>;
}

interface PdfJsLoadingTask {
    promise: Promise<PdfJsDocument>;
    destroy(): Promise<void>;
}

interface PdfJsViewerOptions {
    set(name: string, value: unknown): void;
}

interface PdfJsLocation {
    left: number | null;
    top: number | null;
}

interface AcademicNavigationPoint {
    pageNumber: number;
    scrollTop: number;
    scrollLeft: number;
    scaleValue: string;
    pdfLeft: number | null;
    pdfTop: number | null;
}

interface AcademicFindState {
    query: string;
    opened: boolean;
    highlightAll: boolean;
    caseSensitive: boolean;
    entireWord: boolean;
    matchDiacritics: boolean;
    pageIdx: number;
    matchIdx: number;
}

interface AcademicReaderState {
    fingerprint: string;
    darkPaper?: boolean;
    back: AcademicNavigationPoint[];
    forward: AcademicNavigationPoint[];
    find: AcademicFindState;
    sidebar?: AcademicSidebarState | null;
}

interface AcademicSidebarState {
    view: AcademicSidebarView;
    isOpen: boolean;
}

interface AcademicPdfJsAdapter {
    whenInitialized(): Promise<PdfJsApplication>;
    readonly documentOptions: Readonly<Record<string, unknown>>;
    canvasAnnotationMode(annotations?: PdfJsAnnotation[]): number;
    getApplication(): PdfJsApplication | null;
    getViewer(): PdfJsViewer | null;
    scaleLinkBorders(pageView: PdfJsPageView): void;
    getPdfLocation(viewer: PdfJsViewer): PdfJsLocation;
    setDocumentFingerprint(document: PdfJsDocument, fingerprint: string): boolean;
    coordinateHistoryWrites(application: PdfJsApplication): void;
    captureFindState(application: PdfJsApplication): AcademicFindState;
    repeatFind(application: PdfJsApplication, previous: boolean): void;
    readonly restoringFindMatch: boolean;
    restoreFindState(application: PdfJsApplication, state: AcademicFindState): void;
    getSidebarState(): AcademicSidebarState | null;
    setSidebarView(view: AcademicSidebarView): boolean;
    restoreSidebarState(state: AcademicSidebarState): boolean;
    interceptPageNumberChanges(
        viewer: PdfJsViewer,
        beforeChange: (pageNumber: number, resetCurrentPageView: boolean) => void
    ): boolean;
}

type AcademicViewerConfiguration = Partial<import("../shared/protocol").ReaderOptions> & {
    language: string;
    cMapUrl: string;
    iccUrl: string;
    imageResourcesPath: string;
    standardFontDataUrl: string;
    wasmUrl: string;
    workerSrc: string;
};

interface Window {
    academicViewerConfiguration: AcademicViewerConfiguration;
    academicPdfJsAdapter: AcademicPdfJsAdapter;
    PDFViewerApplication: PdfJsApplication;
    PDFViewerApplicationOptions?: PdfJsViewerOptions;
}

declare const pdfjsLib: {
    AnnotationEditorType: { DISABLE: number };
    AnnotationMode: { DISABLE: number; ENABLE: number; ENABLE_FORMS: number };
    OPS: Readonly<Record<string, number>>;
    normalizeUnicode(text: string): string;
    PDFDataRangeTransport: new (
        length: number, initialData: Uint8Array, progressiveDone: boolean, filename: string
    ) => PdfRangeTransport;
    getDocument(options: Record<string, unknown>): PdfJsLoadingTask;
    Util: {
        axialAlignedBoundingBox(box: number[], transform: number[], output: number[]): void;
        intersect(first: number[], second: number[]): [number, number, number, number] | null;
        transform(first: number[], second: number[]): number[];
    };
};

declare function acquireVsCodeApi(): {
    postMessage(message: import("../shared/protocol").WebviewToExtensionMessage): void;
    getState(): AcademicReaderState | undefined;
    setState(state: AcademicReaderState): void;
};
