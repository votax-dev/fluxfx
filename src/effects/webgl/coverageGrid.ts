/**
 * 32×18 (576-cell) CPU coverage grid for WebGL2 reveal effects.
 * - Wakes Layer B on pointerdown or ANY cell > 0.
 * - Pauses Layer A ONLY when EVERY cell of all 576 cells is saturated (>= 0.96).
 */
export const COVERAGE_COLS = 32;
export const COVERAGE_ROWS = 18;
export const COVERAGE_CELLS = COVERAGE_COLS * COVERAGE_ROWS;
const SATURATED_THRESH = 0.96;

export interface CoverageGrid {
    stampSegment(
        x0: number,
        y0: number,
        x1: number,
        y1: number,
        radiusNorm: number,
        aspect: number,
        weight?: number
    ): void;
    stampCircle(x: number, y: number, radiusNorm: number, aspect: number, weight?: number): void;
    decay(dtSec: number, rate: number): boolean;
    clear(): void;
    fillAll(): void;
    getVisibility(pointerDown: boolean): [boolean, boolean];
    getCounts(): { nonZero: number; saturated: number; total: number };
}

export function createCoverageGrid(): CoverageGrid {
    const cells = new Float32Array(COVERAGE_CELLS);
    let nonZero = 0;
    let saturated = 0;

    const recount = () => {
        let nz = 0;
        let sat = 0;
        for (let i = 0; i < COVERAGE_CELLS; i++) {
            const v = cells[i];
            if (v > 0.005) nz++;
            if (v >= SATURATED_THRESH) sat++;
        }
        nonZero = nz;
        saturated = sat;
    };

    const stampSegment = (
        x0: number,
        y0: number,
        x1: number,
        y1: number,
        radiusNorm: number,
        aspect: number,
        weight = 1.0
    ): void => {
        const a = Math.max(0.1, aspect);
        const r = Math.max(0.02, radiusNorm);
        const rx = r / a;
        const ry = r;
        const minX = Math.min(x0, x1) - rx;
        const maxX = Math.max(x0, x1) + rx;
        const minY = Math.min(y0, y1) - ry;
        const maxY = Math.max(y0, y1) + ry;

        const c0 = Math.max(0, Math.floor(minX * COVERAGE_COLS));
        const c1 = Math.min(COVERAGE_COLS - 1, Math.ceil(maxX * COVERAGE_COLS));
        const r0 = Math.max(0, Math.floor(minY * COVERAGE_ROWS));
        const r1 = Math.min(COVERAGE_ROWS - 1, Math.ceil(maxY * COVERAGE_ROWS));

        const ax = x0 * a;
        const ay = y0;
        const bx = x1 * a;
        const by = y1;
        const bax = bx - ax;
        const bay = by - ay;
        const baLen2 = bax * bax + bay * bay;

        for (let row = r0; row <= r1; row++) {
            const cy = (row + 0.5) / COVERAGE_ROWS;
            const rowOff = row * COVERAGE_COLS;
            for (let col = c0; col <= c1; col++) {
                const cx = ((col + 0.5) / COVERAGE_COLS) * a;
                const pax = cx - ax;
                const pay = cy - ay;
                const h = baLen2 > 1e-6 ? Math.min(1, Math.max(0, (pax * bax + pay * bay) / baLen2)) : 0;
                const dx = pax - bax * h;
                const dy = pay - bay * h;
                const dist = Math.hypot(dx, dy);
                if (dist > r) continue;

                // Inner core (>= 0.65 * r) saturates cell cleanly; outer rim marks cell non-zero
                const t = dist <= r * 0.65 ? 1.0 : Math.max(0, 1 - (dist - r * 0.65) / (r * 0.35));
                const next = Math.min(1, t * weight);
                const idx = rowOff + col;
                const prev = cells[idx];
                if (next > prev) {
                    if (prev <= 0.005 && next > 0.005) nonZero++;
                    if (prev < SATURATED_THRESH && next >= SATURATED_THRESH) saturated++;
                    cells[idx] = next;
                }
            }
        }
    };

    return {
        stampSegment,
        stampCircle(x, y, radiusNorm, aspect, weight = 1.0) {
            stampSegment(x, y, x, y, radiusNorm, aspect, weight);
        },
        decay(dtSec: number, rate: number): boolean {
            if (nonZero === 0 || rate <= 0.001) return false;
            const factor = Math.exp(-Math.min(Math.max(dtSec, 0.001), 0.05) * rate);
            let nz = 0;
            let sat = 0;
            for (let i = 0; i < COVERAGE_CELLS; i++) {
                let v = cells[i];
                if (v <= 0) continue;
                v *= factor;
                if (v < 0.01) v = 0;
                cells[i] = v;
                if (v > 0.005) nz++;
                if (v >= SATURATED_THRESH) sat++;
            }
            nonZero = nz;
            saturated = sat;
            return nonZero > 0;
        },
        clear() {
            cells.fill(0);
            nonZero = 0;
            saturated = 0;
        },
        fillAll() {
            cells.fill(1);
            recount();
        },
        getVisibility(pointerDown: boolean): [boolean, boolean] {
            return [saturated < COVERAGE_CELLS, pointerDown || nonZero > 0];
        },
        getCounts() {
            return { nonZero, saturated, total: COVERAGE_CELLS };
        },
    };
}
