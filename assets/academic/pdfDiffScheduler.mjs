export class PageComparisonScheduler {
    generation = 0;
    activeComparisons = 0;
    queuedPages = new Set();
    maximumConcurrentComparisons;
    maximumQueuedPages;
    constructor(maximumConcurrentComparisons, maximumQueuedPages) {
        this.maximumConcurrentComparisons = maximumConcurrentComparisons;
        this.maximumQueuedPages = maximumQueuedPages;
    }
    get currentGeneration() {
        return this.generation;
    }
    get activeCount() {
        return this.activeComparisons;
    }
    get queuedCount() {
        return this.queuedPages.size;
    }
    get atCapacity() {
        return this.activeComparisons >= this.maximumConcurrentComparisons;
    }
    invalidate() {
        this.generation += 1;
        this.queuedPages.clear();
    }
    enqueue(pageNumber) {
        this.queuedPages.delete(pageNumber);
        this.queuedPages.add(pageNumber);
        if (this.queuedPages.size > this.maximumQueuedPages) {
            this.queuedPages.delete(this.queuedPages.values().next().value);
        }
    }
    removeQueued(pageNumber) {
        this.queuedPages.delete(pageNumber);
    }
    startNext() {
        const pageNumber = this.queuedPages.values().next().value;
        return pageNumber === undefined ? undefined : this.startImmediately(pageNumber);
    }
    startImmediately(pageNumber) {
        if (this.atCapacity) {
            return undefined;
        }
        this.removeQueued(pageNumber);
        this.activeComparisons += 1;
        return { pageNumber, generation: this.generation };
    }
    complete() {
        if (this.activeComparisons > 0) {
            this.activeComparisons -= 1;
        }
    }
    isCurrent(generation) {
        return generation === this.generation;
    }
}
