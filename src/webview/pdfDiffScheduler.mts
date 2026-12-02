export interface ScheduledPageComparison {
    pageNumber: number;
    generation: number;
}

export class PageComparisonScheduler {
    private generation = 0;
    private activeComparisons = 0;
    private readonly queuedPages = new Set<number>();
    private readonly maximumConcurrentComparisons: number;
    private readonly maximumQueuedPages: number;

    constructor(
        maximumConcurrentComparisons: number,
        maximumQueuedPages: number
    ) {
        this.maximumConcurrentComparisons = maximumConcurrentComparisons;
        this.maximumQueuedPages = maximumQueuedPages;
    }

    get currentGeneration(): number {
        return this.generation;
    }

    get activeCount(): number {
        return this.activeComparisons;
    }

    get queuedCount(): number {
        return this.queuedPages.size;
    }

    get atCapacity(): boolean {
        return this.activeComparisons >= this.maximumConcurrentComparisons;
    }

    invalidate(): void {
        this.generation += 1;
        this.queuedPages.clear();
    }

    enqueue(pageNumber: number): void {
        this.queuedPages.delete(pageNumber);
        this.queuedPages.add(pageNumber);
        if (this.queuedPages.size > this.maximumQueuedPages) {
            this.queuedPages.delete(this.queuedPages.values().next().value!);
        }
    }

    removeQueued(pageNumber: number): void {
        this.queuedPages.delete(pageNumber);
    }

    startNext(): ScheduledPageComparison | undefined {
        const pageNumber = this.queuedPages.values().next().value;
        return pageNumber === undefined ? undefined : this.startImmediately(pageNumber);
    }

    startImmediately(pageNumber: number): ScheduledPageComparison | undefined {
        if (this.atCapacity) {
            return undefined;
        }
        this.removeQueued(pageNumber);
        this.activeComparisons += 1;
        return { pageNumber, generation: this.generation };
    }

    complete(): void {
        if (this.activeComparisons > 0) {
            this.activeComparisons -= 1;
        }
    }

    isCurrent(generation: number): boolean {
        return generation === this.generation;
    }
}
