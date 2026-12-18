/**
 * Cover cuts are checked directly: every 0/1 point that satisfies the row
 * must satisfy the cut, and the fractional point it was separated at must
 * violate it.
 */
import { describe, it, expect } from "vitest";
import { separateCoverCut, separateMixedCoverCut, type CoverVariable } from "./cover";

let seed = 20261127;
const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;

function randomRow(n: number) {
    const coef = Array.from({ length: n }, () => {
        const magnitude = 1 + Math.floor(random() * 20);
        return random() < 0.3 ? -magnitude : magnitude;
    });
    const positive = coef.filter((a) => a > 0).reduce((s, a) => s + a, 0);
    const negative = coef.filter((a) => a < 0).reduce((s, a) => s + a, 0);
    // A right-hand side strictly between the row's smallest and largest activity.
    const rhs = Math.floor(negative + (0.2 + 0.6 * random()) * (positive - negative));
    return { index: coef.map((_, k) => k), coef, rhs };
}

describe("separateCoverCut", () => {
    it("returns cuts that hold at every feasible 0/1 point and are violated at the LP point", () => {
        let found = 0;
        let lifted = 0;
        for (let trial = 0; trial < 600; trial++) {
            const n = 3 + Math.floor(random() * 8);
            const row = randomRow(n);
            // A fractional point that satisfies the row (scaled towards 0/1 corners).
            const x = Array.from({ length: n }, () => {
                const r = random();
                return r < 0.35 ? 1 : r < 0.5 ? 0 : random();
            });
            const data = (v: number): CoverVariable => ({ lb: 0, ub: 1, x: x[v], integer: true });
            const cut = separateCoverCut(row, data);
            if (cut === null) continue;
            found++;
            const lhsAt = (point: number[]): number => {
                let lhs = 0;
                for (const [v, a] of cut.alpha) lhs += a * point[v];
                return lhs;
            };
            expect(lhsAt(x), `trial ${trial}`).toBeGreaterThan(cut.beta + 1e-9);
            if ([...cut.alpha.values()].some((a) => Math.abs(a) > 1)) lifted++;
            for (let mask = 0; mask < 1 << n; mask++) {
                const point = Array.from({ length: n }, (_, k) => (mask >> k) & 1);
                const activity = row.coef.reduce((s, a, k) => s + a * point[k], 0);
                if (activity > row.rhs) continue;
                expect(lhsAt(point), `trial ${trial} mask ${mask}`).toBeLessThanOrEqual(
                    cut.beta + 1e-9
                );
            }
        }
        expect(found).toBeGreaterThan(50);
        expect(lifted).toBeGreaterThan(0);
    });

    it("moves fixed variables to the right-hand side and skips non-binary rows", () => {
        const row = { index: [0, 1, 2, 3], coef: [5, 5, 5, 4], rhs: 13 };
        const values = [1, 0.9, 0.9, 1];
        // x3 fixed at 1 leaves 5 x0 + 5 x1 + 5 x2 <= 9: any two form a cover.
        const fixed = (v: number): CoverVariable =>
            v === 3
                ? { lb: 1, ub: 1, x: 1, integer: true }
                : { lb: 0, ub: 1, x: values[v], integer: true };
        const cut = separateCoverCut(row, fixed);
        expect(cut).not.toBeNull();
        expect(cut!.alpha.has(3)).toBe(false);
        expect(cut!.beta).toBe(1);

        const continuous = (v: number): CoverVariable => ({
            lb: 0,
            ub: 1,
            x: values[v],
            integer: v !== 0,
        });
        expect(separateCoverCut(row, continuous)).toBeNull();
        const general = (v: number): CoverVariable => ({
            lb: 0,
            ub: 3,
            x: values[v],
            integer: true,
        });
        expect(separateCoverCut(row, general)).toBeNull();
    });
});

describe("separateMixedCoverCut", () => {
    it("holds for every feasible integer+continuous assignment on random mixed-binary rows", () => {
        let found = 0;
        const emptyVub = new Map<number, { y: number; u: number }>();
        for (let trial = 0; trial < 400; trial++) {
            const nInt = 3 + Math.floor(random() * 4);
            const coef: number[] = [];
            const x: number[] = [];
            for (let k = 0; k < nInt; k++) {
                const mag = 1 + Math.floor(random() * 15);
                coef.push(random() < 0.3 ? -mag : mag);
                const r = random();
                x.push(r < 0.35 ? 1 : r < 0.5 ? 0 : random());
            }
            // One nonnegative continuous slack variable with negative coef (-s)
            const contCoef = -(1 + Math.floor(random() * 5));
            coef.push(contCoef);
            x.push(random() * 0.5);

            const posSum = coef.slice(0, nInt).reduce((s, a) => s + (a > 0 ? a : 0), 0);
            const negSum = coef.slice(0, nInt).reduce((s, a) => s + (a < 0 ? a : 0), 0);
            const rhs = Math.floor(negSum + (0.25 + 0.55 * random()) * (posSum - negSum));
            const row = { index: coef.map((_, k) => k), coef, rhs };
            const data = (v: number): CoverVariable =>
                v < nInt
                    ? { lb: 0, ub: 1, x: x[v], integer: true }
                    : { lb: 0, ub: 100, x: x[v], integer: false };

            const cut = separateMixedCoverCut(row, data, emptyVub);
            if (cut === null) continue;
            found++;

            const lhsAt = (pt: number[]): number => {
                let s = 0;
                for (const [v, a] of cut.alpha) s += a * pt[v];
                return s;
            };
            expect(lhsAt(x), `mixed-bin trial ${trial}`).toBeGreaterThan(cut.beta + 1e-7);

            // Check every 0/1 assignment with minimum feasible s >= 0
            for (let mask = 0; mask < 1 << nInt; mask++) {
                const pt = Array.from({ length: nInt }, (_, k) => (mask >> k) & 1);
                const intAct = pt.reduce((s, v, k) => s + coef[k] * v, 0);
                // Minimum s >= 0 so intAct + contCoef * s <= rhs (contCoef < 0)
                const minS = Math.max(0, (intAct - rhs) / -contCoef);
                if (minS > 100) continue;
                pt.push(minS);
                expect(lhsAt(pt), `mixed-bin trial ${trial} mask ${mask}`).toBeLessThanOrEqual(
                    cut.beta + 1e-6 * Math.max(1, Math.abs(cut.beta))
                );
            }
        }
        expect(found).toBeGreaterThan(30);
    });

    it("holds for every feasible point on random general-integer + continuous rows", () => {
        let found = 0;
        const emptyVub = new Map<number, { y: number; u: number }>();
        for (let trial = 0; trial < 500; trial++) {
            const nInt = 3 + Math.floor(random() * 2); // 3 or 4 general ints
            const ubs: number[] = [];
            const coef: number[] = [];
            const x: number[] = [];
            let minAct = 0;
            let maxAct = 0;
            for (let k = 0; k < nInt; k++) {
                const ub = 1 + Math.floor(random() * 4); // 1..4
                ubs.push(ub);
                const mag = 1 + Math.floor(random() * 15);
                const a = random() < 0.3 ? -mag : mag;
                coef.push(a);
                if (a > 0) maxAct += a * ub;
                else minAct += a * ub;
                const r = random();
                x.push(r < 0.3 ? ub : r < 0.45 ? 0 : random() * ub);
            }
            const hasCont = random() < 0.7;
            const contCoef = -(1 + Math.floor(random() * 5));
            if (hasCont) {
                coef.push(contCoef);
                x.push(random() * 0.4);
            }
            const rhs = Math.floor(minAct + (0.25 + 0.55 * random()) * (maxAct - minAct));
            const row = { index: coef.map((_, k) => k), coef, rhs };
            const data = (v: number): CoverVariable =>
                v < nInt
                    ? { lb: 0, ub: ubs[v], x: x[v], integer: true }
                    : { lb: 0, ub: 100, x: x[v], integer: false };

            const cut = separateMixedCoverCut(row, data, emptyVub);
            if (cut === null) continue;
            found++;

            const lhsAt = (pt: number[]): number => {
                let s = 0;
                for (const [v, a] of cut.alpha) s += a * pt[v];
                return s;
            };
            expect(lhsAt(x), `gen-int trial ${trial}`).toBeGreaterThan(cut.beta + 1e-7);

            // Enumerate all integer assignments
            const pt = new Array<number>(nInt + (hasCont ? 1 : 0)).fill(0);
            const checkAll = (k: number, act: number): void => {
                if (k === nInt) {
                    if (hasCont) {
                        const minS = Math.max(0, (act - rhs) / -contCoef);
                        if (minS > 100) return;
                        pt[nInt] = minS;
                    } else if (act > rhs + 1e-9) {
                        return;
                    }
                    expect(
                        lhsAt(pt),
                        `gen-int trial ${trial} pt=${pt.join(",")}`
                    ).toBeLessThanOrEqual(cut.beta + 1e-6 * Math.max(1, Math.abs(cut.beta)));
                    return;
                }
                for (let val = 0; val <= ubs[k]; val++) {
                    pt[k] = val;
                    checkAll(k + 1, act + coef[k] * val);
                }
            };
            checkAll(0, 0);
        }
        expect(found).toBeGreaterThan(30);
    });
});
