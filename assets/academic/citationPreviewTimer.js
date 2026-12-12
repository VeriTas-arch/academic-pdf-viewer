export const SCALE_RENDER_DEBOUNCE_MS = 140;
export class PreviewTimer {
    id;
    get pending() {
        return this.id !== undefined;
    }
    schedule(delay, run) {
        this.cancel();
        this.id = window.setTimeout(() => {
            this.id = undefined;
            run();
        }, delay);
    }
    cancel() {
        if (this.id !== undefined) {
            window.clearTimeout(this.id);
            this.id = undefined;
        }
    }
}
