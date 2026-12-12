import { getOrLoadRecentEntry } from "./recentEntries.mts";

type Side = "original" | "modified";

const lookaheadPages = 12;

// Positive entries are paired physical pages. An unpaired page stores the
// negative of the nearest following counterpart (or the final page for a tail).
export class PageAlignment {
    readonly pages = { original: [0], modified: [0] };
    private readonly signatures = { original: new Map<number, Promise<string>>(), modified: new Map<number, Promise<string>>() };
    private pending?: Promise<void>;
    private stopped = false;

    private readonly counts: Record<Side, number>;
    private readonly read: (side: Side, page: number) => Promise<string>;
    private readonly removed: (from: number, to: number) => void;

    constructor(counts: Record<Side, number>, read: PageAlignment["read"], removed: PageAlignment["removed"]) {
        this.counts = counts;
        this.read = read;
        this.removed = removed;
    }

    stop(): void {
        this.stopped = true;
    }

    get complete(): boolean {
        return this.pages.original.length > this.counts.original && this.pages.modified.length > this.counts.modified;
    }

    async resolve(side: Side, page: number): Promise<number | undefined> {
        while (!this.stopped && page <= this.counts[side] && page >= this.pages[side].length) {
            this.pending ??= this.advance().finally(() => { this.pending = undefined; });
            try {
                await this.pending;
            } catch (error) {
                if (!this.stopped) {
                    throw error;
                }
            }
        }
        return this.pages[side][page];
    }

    private signature(side: Side, page: number): Promise<string> {
        // Keep the current lookahead and recent probes for a large insertion or deletion.
        return getOrLoadRecentEntry(this.signatures[side], page, 2 * lookaheadPages, () => this.read(side, page));
    }

    private async advance(): Promise<void> {
        const old = this.pages.original.length;
        const next = this.pages.modified.length;
        const oldLeft = this.counts.original - old + 1;
        const newLeft = this.counts.modified - next + 1;
        const oldKeys: string[] = [];
        const newKeys: string[] = [];
        // Read just the current pair in unchanged stretches. At a mismatch,
        // look for the first common anchor among the next few pages on each side.
        for (let i = 0; !this.stopped && i < Math.min(lookaheadPages, Math.max(oldLeft, newLeft)); i++) {
            const [a, b] = await Promise.all([
                i < oldLeft ? this.signature("original", old + i) : undefined,
                i < newLeft ? this.signature("modified", next + i) : undefined
            ]);
            if (a !== undefined) {
                oldKeys.push(a);
            }
            if (b !== undefined) {
                newKeys.push(b);
            }
            const oldIndex = b === undefined ? -1 : oldKeys.indexOf(b);
            const newIndex = a === undefined ? -1 : newKeys.indexOf(a);
            if (oldIndex >= 0 || newIndex >= 0) {
                const [skipOld, skipNew] = oldIndex >= 0 && (newIndex < 0 || oldIndex <= newIndex)
                    ? [oldIndex, i] : [i, newIndex];
                this.append(skipOld, skipNew);
                this.append(1, 1);
                break;
            }
        }
        if (this.stopped) {
            return;
        }
        if (this.pages.original.length === old && this.pages.modified.length === next) {
            // A single long insertion/deletion can exceed the local window.
            // Verify the offset implied by the remaining lengths before using it.
            const delta = newLeft - oldLeft;
            if (Math.abs(delta) >= lookaheadPages && oldLeft && newLeft) {
                const shifted = delta > 0 ? await this.signature("modified", next + delta)
                    : await this.signature("original", old - delta);
                if (shifted === (delta > 0 ? oldKeys[0] : newKeys[0])) {
                    this.append(Math.max(0, -delta), Math.max(0, delta));
                }
            }
            this.append(Math.min(oldLeft, 1), Math.min(newLeft, 1));
        }
        const remainingOld = this.counts.original + 1 - this.pages.original.length;
        const remainingNew = this.counts.modified + 1 - this.pages.modified.length;
        if (!remainingOld || !remainingNew) {
            this.append(remainingOld, remainingNew);
        }
    }

    private append(oldCount: number, newCount: number): void {
        if (this.stopped) {
            return;
        }
        const old = this.pages.original.length;
        const next = this.pages.modified.length;
        const paired = Math.min(oldCount, newCount);
        for (let i = 0; i < oldCount; i++) {
            this.pages.original.push(i < paired ? next + i : -Math.min(this.counts.modified, next + paired));
            this.signatures.original.delete(old + i);
        }
        for (let i = 0; i < newCount; i++) {
            this.pages.modified.push(i < paired ? old + i : -Math.min(this.counts.original, old + paired));
            this.signatures.modified.delete(next + i);
        }
        if (oldCount > paired) {
            this.removed(old + paired, old + oldCount - 1);
        }
    }
}
