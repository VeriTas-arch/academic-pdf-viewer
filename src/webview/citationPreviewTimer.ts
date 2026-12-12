export const SCALE_RENDER_DEBOUNCE_MS = 140;

export class PreviewTimer {
    private id?: number;

    get pending(): boolean {
        return this.id !== undefined;
    }

    schedule(delay: number, run: () => void): void {
        this.cancel();
        this.id = window.setTimeout(() => {
            this.id = undefined;
            run();
        }, delay);
    }

    cancel(): void {
        if (this.id !== undefined) {
            window.clearTimeout(this.id);
            this.id = undefined;
        }
    }
}
