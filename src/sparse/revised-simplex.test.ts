/**
 * @file src/sparse/revised-simplex.test.ts
 * @description Comprehensive unit, regression, edge-case, and large-scale tests
 * for the Sparse Revised Dual Simplex (LU) engine.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import solver from "../solver";
import type { Model as ModelDefinition, SolveResult } from "../types/solver";
import { compileSparseLP, isSparseEligible, shouldUseSparseAuto } from "./csc";
import { SparseLU } from "./lu";
import { solveSparseModel } from "./revised-simplex";

const ROOT = path.resolve(__dirname, "../..");
const hasOwn = {}.hasOwnProperty;

/** Check that a SolveResult satisfies all constraints & bounds of a JSON LP. */
function assertPrimalFeasible(model: ModelDefinition, res: SolveResult, tol = 1e-5): void {
    expect(res.feasible).toBe(true);
    const unrestricted = model.unrestricted ?? {};
    const objName = model.optimize as string;
    const lhs: Record<string, number> = {};
    const absSum: Record<string, number> = {};
    for (const cName of Object.keys(model.constraints)) {
        lhs[cName] = 0;
        absSum[cName] = 0;
    }

    let obj = 0;
    const varNames = Object.keys(model.variables);
    const hasAttr = varNames.some((v) => hasOwn.call(model.variables[v], objName));
    const objIsVar = !hasAttr && varNames.includes(objName);

    for (const vName of varNames) {
        const raw = res[vName];
        const x = typeof raw === "number" ? raw : 0;
        if (!unrestricted[vName]) {
            expect(x, `${vName} >= 0`).toBeGreaterThanOrEqual(-tol);
        }
        const coeffs = model.variables[vName];
        const c = objIsVar ? (vName === objName ? 1 : 0) : coeffs[objName] || 0;
        obj += c * x;
        for (const [k, a] of Object.entries(coeffs)) {
            if (k !== objName && hasOwn.call(lhs, k)) {
                lhs[k] += a * x;
                absSum[k] += Math.abs(a * x);
            }
        }
    }

    for (const [cName, bound] of Object.entries(model.constraints)) {
        if (!bound || typeof bound !== "object") continue;
        const val = lhs[cName];
        const scale = 1 + absSum[cName];
        if (bound.equal !== undefined) {
            expect(Math.abs(val - bound.equal), `eq ${cName}`).toBeLessThanOrEqual(
                tol * (scale + Math.abs(bound.equal))
            );
        } else {
            if (bound.min !== undefined) {
                expect(val, `min ${cName}`).toBeGreaterThanOrEqual(
                    bound.min - tol * (scale + Math.abs(bound.min))
                );
            }
            if (bound.max !== undefined) {
                expect(val, `max ${cName}`).toBeLessThanOrEqual(
                    bound.max + tol * (scale + Math.abs(bound.max))
                );
            }
        }
    }

    const relObj = Math.abs(obj - res.result) / Math.max(1, Math.abs(res.result));
    expect(relObj, `objective consistency ${obj} vs ${res.result}`).toBeLessThan(1e-5);
}

/** Relax a JSON MIP model to its continuous LP relaxation (preserving binary [0,1] bounds). */
function relaxToLP(model: ModelDefinition): ModelDefinition {
    const constraints: Record<string, { min?: number; max?: number; equal?: number }> = {};
    for (const [k, v] of Object.entries(model.constraints)) {
        if (v && typeof v === "object") {
            constraints[k] = { ...v };
        }
    }
    const variables: Record<string, Record<string, number>> = {};
    for (const [vn, coeffs] of Object.entries(model.variables)) {
        variables[vn] = { ...coeffs };
    }
    if (model.binaries) {
        for (const [vn, flag] of Object.entries(model.binaries)) {
            if (!flag) continue;
            const cname = `__bin_ub_${vn}`;
            constraints[cname] = { max: 1 };
            if (variables[vn]) variables[vn][cname] = 1;
        }
    }
    return {
        optimize: model.optimize,
        opType: model.opType,
        constraints,
        variables,
        unrestricted: model.unrestricted,
    };
}

/** Deterministic generator for large sparse banded resource-allocation LPs. */
function generateLargeSparseLP(m: number, n: number, nnzPerCol = 4, seed = 42): ModelDefinition {
    let s = seed >>> 0;
    const rand = (): number => {
        s ^= s << 13;
        s ^= s >>> 17;
        s ^= s << 5;
        s = s >>> 0;
        return s / 4294967296;
    };

    const demandStart = Math.floor(m * 0.8);
    const numDemand = m - demandStart;
    const constraints: Record<string, { max?: number; min?: number }> = {};
    for (let i = 0; i < m; i++) {
        constraints[`r${i}`] =
            i < demandStart
                ? { max: 10 + Math.floor(rand() * 90) }
                : { min: 1 + Math.floor(rand() * 5) };
    }

    const variables: Record<string, Record<string, number>> = {};
    for (let j = 0; j < n; j++) {
        const col: Record<string, number> = { obj: 1 + Math.floor(rand() * 20) };
        const center = Math.floor((j / n) * demandStart);
        const band = Math.max(20, Math.floor(demandStart * 0.1));
        for (let k = 0; k < nnzPerCol; k++) {
            const r = Math.min(
                demandStart - 1,
                Math.max(0, center + Math.floor((rand() - 0.5) * band))
            );
            col[`r${r}`] = 1 + Math.floor(rand() * 5);
        }
        if (numDemand > 0) {
            col[`r${demandStart + (j % numDemand)}`] = 1 + Math.floor(rand() * 3);
        }
        const ubName = `ub_${j}`;
        constraints[ubName] = { max: 5 + Math.floor(rand() * 15) };
        col[ubName] = 1;
        variables[`x${j}`] = col;
    }

    return {
        optimize: "obj",
        opType: "max",
        constraints,
        variables,
    };
}

const NETLIB_EXPECTED: Record<string, number> = {
    afiro: -464.75314285714285,
    agg: -35991767.286576495,
    boeing2: -315.0187280152027,
    bore3d: 1373.080394208493,
    brandy: 1518.5098964881286,
    capri: 2690.0129137681606,
    e226: -18.751929066370536,
    lotfi: -25.264706061880002,
    scagr25: -14753433.060768528,
    share1b: -76589.31857918571,
    share2b: -415.7322407414195,
};

describe("SparseLU unit tests", () => {
    it("factors a non-trivial sparse basis with singleton peeling + bump and solves ftran/btran accurately", () => {
        const raw = JSON.parse(
            fs.readFileSync(path.join(ROOT, "test/netlib/afiro.json"), "utf8")
        ) as ModelDefinition;
        const comp = compileSparseLP(raw);
        expect(comp.status).toBe("ok");
        if (comp.status !== "ok") return;
        const lp = comp.lp;

        const lu = new SparseLU(lp.m);
        const bv = new Int32Array(lp.m);
        for (let i = 0; i < lp.m; i++) bv[i] = lp.n + i;
        // Replace first 5 slots with structural columns and factorize
        bv[0] = 0;
        bv[1] = 1;
        bv[2] = 2;
        const fres = lu.factorize(lp, bv);
        expect(fres.singularCount).toBe(0);

        // Apply 2 PFI eta updates
        const aVal = new Float64Array(lp.m);
        const aIdx = new Int32Array(lp.m);
        const aNnz = lu.ftranCol(lp, 3, aVal, aIdx);
        let pivotSlot = -1;
        for (let k = 0; k < aNnz; k++) {
            const r = aIdx[k];
            if (Math.abs(aVal[r]) > 0.1 && bv[r] >= lp.n) {
                pivotSlot = r;
                break;
            }
        }
        expect(pivotSlot).toBeGreaterThanOrEqual(0);
        lu.addEta(pivotSlot, aVal, aIdx, aNnz);
        bv[pivotSlot] = 3;

        // Verify B * ftran(b) = b
        const rhsVal = new Float64Array(lp.m);
        const rhsIdx = new Int32Array(lp.m);
        for (let i = 0; i < lp.m; i++) {
            rhsVal[i] = i + 1;
            rhsIdx[i] = i;
        }
        const xVal = new Float64Array(lp.m);
        const xIdx = new Int32Array(lp.m);
        lu.ftran(rhsIdx, rhsVal, lp.m, xVal, xIdx);

        const bx = new Float64Array(lp.m);
        for (let c = 0; c < lp.m; c++) {
            const v = bv[c];
            if (v >= lp.n) bx[v - lp.n] -= xVal[c];
            else {
                for (let k = lp.colPtr[v]; k < lp.colPtr[v + 1]; k++) {
                    bx[lp.rowIdx[k]] += lp.colVal[k] * xVal[c];
                }
            }
        }
        for (let i = 0; i < lp.m; i++) {
            expect(Math.abs(bx[i] - rhsVal[i])).toBeLessThan(1e-11);
        }

        // Verify B^T * btran(e_slot) = e_slot
        const yVal = new Float64Array(lp.m);
        const yIdx = new Int32Array(lp.m);
        lu.btranUnit(pivotSlot, yVal, yIdx);
        for (let c = 0; c < lp.m; c++) {
            const v = bv[c];
            let dot = 0;
            if (v >= lp.n) dot = -yVal[v - lp.n];
            else {
                for (let k = lp.colPtr[v]; k < lp.colPtr[v + 1]; k++) {
                    dot += lp.colVal[k] * yVal[lp.rowIdx[k]];
                }
            }
            expect(Math.abs(dot - (c === pivotSlot ? 1 : 0))).toBeLessThan(1e-11);
        }
    });
});

describe("Sparse Revised Dual Simplex — Netlib LP suite", () => {
    for (const [name, expected] of Object.entries(NETLIB_EXPECTED)) {
        it(`matches exact optimum on Netlib ${name} without fallback`, () => {
            const model = JSON.parse(
                fs.readFileSync(path.join(ROOT, `test/netlib/${name}.json`), "utf8")
            ) as ModelDefinition;

            const direct = solveSparseModel(model);
            expect(direct, `${name} should solve directly without fallback`).not.toBeNull();
            assertPrimalFeasible(model, direct!);
            expect(direct!.bounded).toBe(true);
            const relErr = Math.abs(direct!.result - expected) / Math.max(1, Math.abs(expected));
            expect(relErr, `${name}: ${direct!.result} vs ${expected}`).toBeLessThan(1e-6);

            // Also verify routing via public API with engine: "sparse"
            const viaApi = solver.Solve({
                ...model,
                options: { engine: "sparse" },
            }) as SolveResult;
            expect(viaApi.feasible).toBe(true);
            expect(
                Math.abs(viaApi.result - expected) / Math.max(1, Math.abs(expected))
            ).toBeLessThan(1e-6);
        });
    }
});

describe("Sparse Revised Dual Simplex — MIPLIB & sanity LP relaxations", () => {
    for (const [label, relPath] of [
        ["blend2", "test/miplib/blend2.json"],
        ["qnet1", "test/miplib/qnet1.json"],
        ["Vendor Selection", "test/test-sanity/Vendor Selection.json"],
    ]) {
        it(`matches dense solver on ${label} LP relaxation`, () => {
            const raw = JSON.parse(
                fs.readFileSync(path.join(ROOT, relPath), "utf8")
            ) as ModelDefinition;
            const lpModel = relaxToLP(raw);

            const sparseRes = solveSparseModel(lpModel);
            expect(sparseRes, `${label} should not fall back`).not.toBeNull();
            assertPrimalFeasible(lpModel, sparseRes!);

            const denseRes = solver.Solve({
                ...lpModel,
                options: { engine: "dense" },
            }) as SolveResult;
            expect(denseRes.feasible).toBe(true);
            const relErr =
                Math.abs(sparseRes!.result - denseRes.result) /
                Math.max(1, Math.abs(denseRes.result));
            expect(relErr).toBeLessThan(1e-6);
        }, 30_000);
    }
});

describe("Sparse Revised Dual Simplex — edge cases & JSON semantics", () => {
    it("handles max, min, and omitted opType (matching dense semantics)", () => {
        const base: ModelDefinition = {
            optimize: "cost",
            constraints: {
                c1: { min: 4 },
                c2: { max: 10 },
            },
            variables: {
                x: { cost: 3, c1: 1, c2: 1 },
                y: { cost: 5, c1: 2, c2: 1 },
            },
        };

        for (const opType of ["max", "min", undefined] as const) {
            const m: ModelDefinition = { ...base, opType };
            const sRes = solveSparseModel(m);
            const dRes = solver.Solve({ ...m, options: { engine: "dense" } }) as SolveResult;
            expect(sRes).not.toBeNull();
            expect(sRes!.feasible).toBe(dRes.feasible);
            expect(sRes!.result).toBeCloseTo(dRes.result, 6);
            assertPrimalFeasible(m, sRes!);
        }
    });

    it("handles equal constraints and ranged (min + max) constraints", () => {
        const model: ModelDefinition = {
            optimize: "profit",
            opType: "max",
            constraints: {
                balance: { equal: 10 },
                ranged: { min: 15, max: 25 },
                cap: { max: 8 },
            },
            variables: {
                a: { profit: 4, balance: 1, ranged: 2, cap: 1 },
                b: { profit: 7, balance: 1, ranged: 3 },
                c: { profit: 2, balance: 1, ranged: 1 },
            },
        };

        const sRes = solveSparseModel(model);
        const dRes = solver.Solve({ ...model, options: { engine: "dense" } }) as SolveResult;
        expect(sRes).not.toBeNull();
        expect(sRes!.result).toBeCloseTo(dRes.result, 6);
        assertPrimalFeasible(model, sRes!);
    });

    it("handles unrestricted (free) variables taking negative optimal values", () => {
        const model: ModelDefinition = {
            optimize: "obj",
            opType: "min",
            constraints: {
                c1: { equal: 5 },
                c2: { min: -10, max: 20 },
                c3: { max: 4 },
            },
            variables: {
                x: { obj: 2, c1: 1, c2: 1, c3: 1 },
                y: { obj: -1, c1: -1, c2: 2 },
            },
            unrestricted: { x: 1, y: 1 },
        };

        const sRes = solveSparseModel(model);
        const dRes = solver.Solve({ ...model, options: { engine: "dense" } }) as SolveResult;
        expect(sRes).not.toBeNull();
        expect(sRes!.feasible).toBe(true);
        expect(sRes!.result).toBeCloseTo(dRes.result, 6);
        assertPrimalFeasible(model, sRes!);
    });

    it("handles optimize directly naming a variable (implicit cost 1)", () => {
        const model: ModelDefinition = {
            optimize: "z",
            opType: "max",
            constraints: {
                c1: { max: 12 },
                c2: { equal: 0 },
            },
            variables: {
                x: { c1: 2, c2: 3 },
                y: { c1: 1, c2: 1 },
                z: { c2: -1 },
            },
        };

        const sRes = solveSparseModel(model);
        const dRes = solver.Solve({ ...model, options: { engine: "dense" } }) as SolveResult;
        expect(sRes).not.toBeNull();
        expect(sRes!.result).toBeCloseTo(dRes.result, 6);
    });

    it("detects infeasible LPs (trivial and multi-row Farkas infeasible)", () => {
        const trivialInfeas: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: { r: { min: 10, max: 5 } },
            variables: { x: { c: 1, r: 1 } },
        };
        expect(solveSparseModel(trivialInfeas)!.feasible).toBe(false);

        const multiRowInfeas: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: {
                r1: { max: 4 },
                r2: { min: 10 },
                r3: { max: 3 },
            },
            variables: {
                x: { c: 1, r1: 1, r2: 1, r3: 1 },
                y: { c: 2, r1: 1, r2: 2, r3: 0 },
            },
        };
        const sRes = solveSparseModel(multiRowInfeas);
        expect(sRes).not.toBeNull();
        expect(sRes!.feasible).toBe(false);
    });

    it("detects unbounded LPs for both min (-Infinity) and max (+Infinity)", () => {
        const unbMax: ModelDefinition = {
            optimize: "p",
            opType: "max",
            constraints: {
                c1: { min: 2 },
                c2: { max: 10 },
            },
            variables: {
                x: { p: 5, c1: 1, c2: -1 },
                y: { p: 1, c1: 1, c2: 1 },
            },
        };
        const sMax = solveSparseModel(unbMax);
        expect(sMax).not.toBeNull();
        expect(sMax!.feasible).toBe(true);
        expect(sMax!.bounded).toBe(false);
        expect(sMax!.result).toBe(Infinity);

        const unbMin: ModelDefinition = {
            ...unbMax,
            opType: "min",
            variables: {
                x: { p: -5, c1: 1, c2: -1 },
                y: { p: 1, c1: 1, c2: 1 },
            },
        };
        const sMin = solveSparseModel(unbMin);
        expect(sMin).not.toBeNull();
        expect(sMin!.feasible).toBe(true);
        expect(sMin!.bounded).toBe(false);
        expect(sMin!.result).toBe(-Infinity);
    });

    it("reports infeasible (not unbounded) when BOTH primal and dual are infeasible", () => {
        const bothInfeas: ModelDefinition = {
            optimize: "p",
            opType: "max",
            constraints: {
                c1: { max: 1 },
                c2: { min: 5 },
            },
            variables: {
                x: { p: 1, c1: 1, c2: 1 },
                y: { p: 10, c1: 0, c2: 0 }, // unbounded objective direction, but constraints infeasible!
            },
        };
        const sRes = solveSparseModel(bothInfeas);
        expect(sRes).not.toBeNull();
        expect(sRes!.feasible).toBe(false);
    });

    it("solves highly degenerate cycling-prone LP cleanly", () => {
        // Beale's classic cycling example
        const beale: ModelDefinition = {
            optimize: "obj",
            opType: "min",
            constraints: {
                r1: { max: 0 },
                r2: { max: 0 },
                r3: { max: 1 },
            },
            variables: {
                x1: { obj: -0.75, r1: 0.25, r2: 0.5, r3: 0 },
                x2: { obj: 20, r1: -8, r2: -12, r3: 0 },
                x3: { obj: -0.5, r1: -1, r2: -0.5, r3: 1 },
                x4: { obj: 6, r1: 9, r2: 3, r3: 0 },
            },
        };
        const sRes = solveSparseModel(beale);
        const dRes = solver.Solve({ ...beale, options: { engine: "dense" } }) as SolveResult;
        expect(sRes).not.toBeNull();
        expect(sRes!.feasible).toBe(true);
        expect(sRes!.result).toBeCloseTo(dRes.result, 6);
        assertPrimalFeasible(beale, sRes!);
    });

    it("handles trivial / zero-row / badly scaled LPs", () => {
        const zeroRow: ModelDefinition = {
            optimize: "p",
            opType: "max",
            constraints: { ub1: { max: 7 }, ub2: { max: 3 } },
            variables: {
                x: { p: 4, ub1: 1 },
                y: { p: -2, ub2: 1 },
            },
        };
        const zRes = solveSparseModel(zeroRow);
        expect(zRes).not.toBeNull();
        expect(zRes!.result).toBe(28);
        expect(zRes!.x).toBe(7);

        const badlyScaled: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: {
                r1: { min: 1e6 },
                r2: { min: 1e-4 },
            },
            variables: {
                x: { c: 1e5, r1: 1e6, r2: 1e-5 },
                y: { c: 1e-3, r1: 1e2, r2: 1e-4 },
            },
        };
        const bRes = solveSparseModel(badlyScaled);
        const dRes = solver.Solve({ ...badlyScaled, options: { engine: "dense" } }) as SolveResult;
        expect(bRes).not.toBeNull();
        expect(
            Math.abs(bRes!.result - dRes.result) / Math.max(1, Math.abs(dRes.result))
        ).toBeLessThan(1e-6);
        assertPrimalFeasible(badlyScaled, bRes!);
    });

    it("correctly excludes MIPs, soft constraints, multi-objective, and keep_solutions from sparse eligibility", () => {
        const base: ModelDefinition = {
            optimize: "p",
            opType: "max",
            constraints: { c: { max: 10 } },
            variables: { x: { p: 1, c: 1 } },
        };
        expect(isSparseEligible(base)).toBe(true);
        expect(isSparseEligible({ ...base, ints: { x: 1 } })).toBe(false);
        expect(isSparseEligible({ ...base, binaries: { x: 1 } })).toBe(false);
        expect(isSparseEligible({ ...base, options: { keep_solutions: true } })).toBe(false);
        expect(
            isSparseEligible({
                ...base,
                constraints: { c: { max: 10, weight: 5, priority: "medium" } },
            })
        ).toBe(false);
        expect(
            isSparseEligible({
                ...base,
                optimize: { p: "max", q: "min" },
            })
        ).toBe(false);
    });
});

describe("Sparse Revised Dual Simplex — large sparse LPs", () => {
    it(
        "auto-selects sparse on a 1,000x2,000 sparse LP, matches dense, and achieves major speedup",
        { timeout: 30000 },
        () => {
            const model = generateLargeSparseLP(1000, 2000, 4, 202);
            expect(shouldUseSparseAuto(model)).toBe(true);

            const tS0 = performance.now();
            const sparseRes = solver.Solve(model) as SolveResult;
            const sparseMs = performance.now() - tS0;

            const tD0 = performance.now();
            const denseRes = solver.Solve({
                ...model,
                options: { engine: "dense" },
            }) as SolveResult;
            const denseMs = performance.now() - tD0;

            assertPrimalFeasible(model, sparseRes);
            expect(denseRes.feasible).toBe(true);
            const relErr =
                Math.abs(sparseRes.result - denseRes.result) /
                Math.max(1, Math.abs(denseRes.result));
            expect(relErr).toBeLessThan(1e-6);
            expect(sparseMs).toBeLessThan(denseMs);
        }
    );

    it("solves a 2,500x5,000 sparse LP quickly and accurately", { timeout: 45000 }, () => {
        const model = generateLargeSparseLP(2500, 5000, 4, 404);
        expect(shouldUseSparseAuto(model)).toBe(true);

        const t0 = performance.now();
        const res = solver.Solve(model) as SolveResult;
        const ms = performance.now() - t0;

        assertPrimalFeasible(model, res);
        expect(res.bounded).toBe(true);
        expect(ms).toBeLessThan(30_000);
    });
});
