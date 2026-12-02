interface BoundedText {
    text: string;
    rect: Pick<DOMRect, "top" | "left" | "right" | "height">;
}

export const marginNumberCandidate = /^\d+$/;
const minimumSequence = 3;

export function hasPotentialMarginNumbers<T>(items: readonly T[], textOf: (item: T) => string): boolean {
    let count = 0;
    for (const item of items) {
        if (marginNumberCandidate.test(textOf(item)) && ++count === minimumSequence) {
            return true;
        }
    }
    return false;
}

export function findMarginNumbers<Run extends BoundedText>(runs: readonly Run[]): Set<Run> {
    // A margin label must sit outside the text, in smaller type, and belong
    // to a vertically aligned sequence. An isolated number may be body text.
    const rows: Run[][] = [];
    const center = ({ rect }: Run) => rect.top + rect.height / 2;
    for (const run of runs.filter(run => run.text.trim()).sort((a, b) => center(a) - center(b))) {
        const row = rows.at(-1);
        if (row && center(run) - center(row[0]) < Math.max(row[0].rect.height, run.rect.height) * 0.45) {
            row.push(run);
        } else {
            rows.push([run]);
        }
    }
    const margins = new Set<Run>();
    for (const row of rows) {
        row.sort((a, b) => a.rect.left - b.rect.left);
    }
    for (const side of ["left", "right"] as const) {
        let sequence: Run[] = [];
        let hasProse = false;
        const finish = () => {
            if (hasProse && sequence.length >= minimumSequence) {
                sequence.forEach(run => margins.add(run));
            }
            sequence = [];
            hasProse = false;
        };
        for (const row of rows) {
            const number = side === "left" ? row[0] : row.at(-1)!;
            const neighbor = side === "left" ? row[1] : row.at(-2);
            if (!neighbor || !marginNumberCandidate.test(number.text) || number.rect.height > neighbor.rect.height * 0.82) {
                continue;
            }
            const gap = side === "left" ? neighbor.rect.left - number.rect.right : number.rect.left - neighbor.rect.right;
            if (gap < neighbor.rect.height * 0.75) {
                continue;
            }
            const last = sequence.at(-1);
            if (last && (Number(number.text) !== Number(last.text) + 1
                || Math.min(Math.abs(number.rect.left - last.rect.left), Math.abs(number.rect.right - last.rect.right)) > number.rect.height / 2
                || center(number) - center(last) > 4 * number.rect.height)) {
                finish();
            }
            sequence.push(number);
            hasProse ||= row.some(run => /\p{L}{2}/u.test(run.text));
        }
        finish();
    }
    return margins;
}
