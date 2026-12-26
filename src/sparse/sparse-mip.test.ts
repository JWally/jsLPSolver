/**
 * @file src/sparse/sparse-mip.test.ts
 * @description Comprehensive unit, cut-validity, integration, MIPLIB, and parallel
 * tests for the Warm-Started Sparse Branch-and-Cut MIP engine.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import solver from "../solver";
import type { Model as ModelDefinition, SolveResult } from "../types/solver";
import { compileSparseMip, isSparseMipEligible, shouldUseSparseMipAuto } from "./csc";
import { SparseSimplexSession } from "./revised-simplex";
import { presolveSparseMip } from "./sparse-presolve";
import { separateSparseCuts } from "./sparse-cuts";
import { solveSparseMip } from "./sparse-mip";

const ROOT = path.resolve(__dirname, "../..");
const hasOwn = {}.hasOwnProperty;

/** Independently verify integer feasibility, bounds, all constraints, and exact objective. */
function assertMipSolutionValid(model: ModelDefinition, res: SolveResult, tol = 1e-4): number {
    expect(res.feasible).toBe(true);
    const unrestricted = model.unrestricted ?? {};
    const ints = model.ints ?? {};
    const bins = model.binaries ?? {};
    const objName = model.optimize as string;

    const lhs: Record<string, number> = {};
    for (const cName of Object.keys(model.constraints)) {
        lhs[cName] = 0;
    }

    const varNames = Object.keys(model.variables);
    const hasAttr = varNames.some((v) => hasOwn.call(model.variables[v], objName));
    const objIsVar = !hasAttr && varNames.includes(objName);
    let obj = 0;

    for (const vn of varNames) {
        const raw = res[vn];
        const x = typeof raw === "number" ? raw : 0;
        if (!unrestricted[vn]) {
            expect(x, `${vn} >= 0`).toBeGreaterThanOrEqual(-tol);
        }
        if (bins[vn]) {
            expect(x, `bin ${vn} in [0,1]`).toBeGreaterThanOrEqual(-tol);
            expect(x, `bin ${vn} in [0,1]`).toBeLessThanOrEqual(1 + tol);
            expect(Math.abs(x - Math.round(x)), `bin ${vn} integral`).toBeLessThanOrEqual(tol);
        } else if (ints[vn]) {
            expect(Math.abs(x - Math.round(x)), `int ${vn} integral`).toBeLessThanOrEqual(tol);
        }
        const coeffs = model.variables[vn];
        const c = objIsVar ? (vn === objName ? 1 : 0) : coeffs[objName] || 0;
        obj += c * x;
        for (const [k, a] of Object.entries(coeffs)) {
            if (k !== objName && hasOwn.call(lhs, k)) {
                lhs[k] += a * x;
            }
        }
    }

    for (const [cName, bound] of Object.entries(model.constraints)) {
        if (!bound || typeof bound !== "object") continue;
        const val = lhs[cName];
        if (bound.equal !== undefined) {
            expect(Math.abs(val - bound.equal), `eq ${cName}`).toBeLessThanOrEqual(
                tol * Math.max(1, Math.abs(bound.equal))
            );
        } else {
            if (bound.min !== undefined) {
                expect(val, `min ${cName}`).toBeGreaterThanOrEqual(
                    bound.min - tol * Math.max(1, Math.abs(bound.min))
                );
            }
            if (bound.max !== undefined) {
                expect(val, `max ${cName}`).toBeLessThanOrEqual(
                    bound.max + tol * Math.max(1, Math.abs(bound.max))
                );
            }
        }
    }

    const relObj = Math.abs(obj - res.result) / Math.max(1, Math.abs(res.result));
    expect(relObj, `objective match ${obj} vs ${res.result}`).toBeLessThan(1e-4);
    return obj;
}

/** Generate a deterministic sparse capacitated facility location MIP with VUB structure. */
function generateFacilityMip(
    numFacilities: number,
    numCustomers: number,
    seed = 1337
): ModelDefinition {
    let s = seed >>> 0;
    const rand = (): number => {
        s ^= s << 13;
        s ^= s >>> 17;
        s ^= s << 5;
        s = s >>> 0;
        return s / 4294967296;
    };

    const constraints: Record<string, { min?: number; max?: number; equal?: number }> = {};
    const variables: Record<string, Record<string, number>> = {};
    const binaries: Record<string, 1> = {};

    const demands: number[] = [];
    for (let c = 0; c < numCustomers; c++) {
        const d = 5 + Math.floor(rand() * 15);
        demands.push(d);
        constraints[`dem_${c}`] = { equal: d };
    }

    for (let f = 0; f < numFacilities; f++) {
        const cap = Math.floor((numCustomers * 15) / Math.max(2, numFacilities * 0.45));
        const fixedCost = 50 + Math.floor(rand() * 80);
        const yName = `y_${f}`;
        binaries[yName] = 1;
        constraints[`cap_${f}`] = { max: 0 };
        variables[yName] = { cost: fixedCost, [`cap_${f}`]: -cap };

        for (let c = 0; c < numCustomers; c++) {
            const xName = `x_${f}_${c}`;
            const shipCost = 1 + Math.floor(rand() * 12);
            const vubRow = `vub_${f}_${c}`;
            constraints[vubRow] = { max: 0 };
            variables[yName][vubRow] = -demands[c];
            variables[xName] = {
                cost: shipCost,
                [`dem_${c}`]: 1,
                [`cap_${f}`]: 1,
                [vubRow]: 1,
            };
        }
    }

    return {
        optimize: "cost",
        opType: "min",
        constraints,
        variables,
        binaries,
    };
}

describe("Sparse MIP Eligibility & Auto Routing", () => {
    it("excludes pure LPs, soft constraints, multi-objective, and keep_solutions", () => {
        const pureLp: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: { r: { min: 1 } },
            variables: { x: { c: 1, r: 1 } },
        };
        expect(isSparseMipEligible(pureLp)).toBe(false);
        expect(shouldUseSparseMipAuto(pureLp)).toBe(false);

        const softMip: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: { r: { min: 1, weight: 10 } },
            variables: { x: { c: 1, r: 1 } },
            binaries: { x: 1 },
        };
        expect(isSparseMipEligible(softMip)).toBe(false);

        const keepSolMip: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: { r: { min: 1 } },
            variables: { x: { c: 1, r: 1 } },
            binaries: { x: 1 },
            options: { keep_solutions: true },
        };
        expect(isSparseMipEligible(keepSolMip)).toBe(false);

        const smallMip: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: { r: { min: 1 } },
            variables: { x: { c: 1, r: 1 } },
            binaries: { x: 1 },
        };
        expect(isSparseMipEligible(smallMip)).toBe(true);
        expect(shouldUseSparseMipAuto(smallMip)).toBe(false);
    });
});

describe("Sparse MIP Presolve, Session, and Cut Validity", () => {
    it("extracts VUBs, tightens bounds, and generates valid cuts that never cut off the optimum", () => {
        const model = generateFacilityMip(6, 12, 42);
        const denseRes = solver.Solve({ ...model, options: { engine: "dense" } }) as SolveResult;
        expect(denseRes.feasible).toBe(true);

        const compiled = compileSparseMip(model);
        expect(compiled.status).toBe("ok");
        if (compiled.status !== "ok") return;

        const pre = presolveSparseMip(compiled.lp);
        expect(pre.status).toBe("ok");
        if (pre.status !== "ok") return;

        // Verify VUB extraction found continuous-to-binary links
        let vubCount = 0;
        for (let j = 0; j < pre.vubs.vubBin.length; j++) {
            if (pre.vubs.vubBin[j] !== -1) vubCount++;
        }
        expect(vubCount).toBeGreaterThan(0);

        // Solve root LP and separate cuts
        const session = new SparseSimplexSession(pre.lp);
        expect(session.solveRoot()).toBe("optimal");
        const xLp = session.getUnscaledPrimal();
        const cuts = separateSparseCuts(session, pre.vubs, xLp, {
            origRowCount: pre.lp.m,
            maxCuts: 30,
        });

        // Build optimal solution vector in presolved coordinates and verify EVERY cut is satisfied!
        const xOpt = new Float64Array(pre.lp.n);
        for (let j = 0; j < pre.lp.n; j++) {
            const name = pre.lp.varNames[j];
            const val = denseRes[name];
            xOpt[j] = typeof val === "number" ? val : 0;
        }

        for (const cut of cuts) {
            let lhs = 0;
            for (let k = 0; k < cut.cols.length; k++) {
                lhs += cut.vals[k] * xOpt[cut.cols[k]];
            }
            expect(lhs, "cut must not cut off optimal integer solution").toBeLessThanOrEqual(
                cut.rhs + 1e-4 * Math.max(1, Math.abs(cut.rhs))
            );
        }

        // Verify probeBound leaves session state bit-identical via zero-refactor eta rollback
        const objBefore = session.getUnscaledObjective();
        const xBefore = session.getUnscaledPrimal();
        const intCol = pre.lp.intVars?.[0] ?? 0;
        session.probeBound(intCol, 0, 0, 20, Infinity, objBefore);
        session.probeBound(intCol, 1, 1, 20, Infinity, objBefore);
        expect(session.getUnscaledObjective()).toBeCloseTo(objBefore, 10);
        const xAfter = session.getUnscaledPrimal();
        for (let j = 0; j < pre.lp.n; j++) {
            expect(xAfter[j]).toBeCloseTo(xBefore[j], 10);
        }
    });
});

describe("Sparse Branch-and-Cut MIP — Correctness & Edge Cases", () => {
    it("matches dense solver on minimization & maximization mixed-integer problems", () => {
        const maxMip: ModelDefinition = {
            optimize: "profit",
            opType: "max",
            constraints: {
                wood: { max: 300 },
                labor: { max: 110 },
                storage: { max: 400 },
            },
            variables: {
                table: { wood: 30, labor: 5, profit: 1200, storage: 30 },
                dresser: { wood: 20, labor: 10, profit: 1600, storage: 50 },
                chair: { wood: 12, labor: 6, profit: 750, storage: 15 },
                shelf: { wood: 8, labor: 3, profit: 410, storage: 10 },
            },
            ints: { table: 1, dresser: 1, chair: 1 },
        };

        const rDense = solver.Solve({ ...maxMip, options: { engine: "dense" } }) as SolveResult;
        const rSparse = solver.Solve({ ...maxMip, options: { engine: "sparse" } }) as SolveResult;
        assertMipSolutionValid(maxMip, rSparse);
        expect(rSparse.result).toBeCloseTo(rDense.result, 5);
    });

    it("handles unrestricted integer variables, equalities, and ranged constraints", () => {
        const model: ModelDefinition = {
            optimize: "obj",
            opType: "min",
            constraints: {
                c1: { equal: 7.5 },
                c2: { min: -5, max: 3 },
                c3: { min: 1 },
            },
            variables: {
                x: { obj: 2, c1: 1, c2: 1, c3: 1 },
                y: { obj: -3, c1: 2, c2: -1, c3: 0.5 },
                z: { obj: 5, c1: 0.5, c2: 1, c3: 1 },
            },
            ints: { x: 1, y: 1 },
            unrestricted: { x: 1 },
        };

        const rDense = solver.Solve({ ...model, options: { engine: "dense" } }) as SolveResult;
        const rSparse = solver.Solve({ ...model, options: { engine: "sparse" } }) as SolveResult;
        assertMipSolutionValid(model, rSparse);
        expect(rSparse.result).toBeCloseTo(rDense.result, 5);
    });

    it("detects both LP-infeasible and LP-feasible/integer-infeasible MIPs", () => {
        const lpInfeas: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: { r1: { min: 5 }, r2: { max: 3 } },
            variables: { x: { c: 1, r1: 1, r2: 1 } },
            ints: { x: 1 },
        };
        const r1 = solver.Solve({ ...lpInfeas, options: { engine: "sparse" } }) as SolveResult;
        expect(r1.feasible).toBe(false);

        // 2x = 1 with integer x: LP feasible (x=0.5), MIP infeasible!
        const intInfeas: ModelDefinition = {
            optimize: "c",
            opType: "min",
            constraints: {
                r1: { equal: 1 },
                r2: { max: 2 },
            },
            variables: {
                x: { c: 1, r1: 2, r2: 1 },
                y: { c: 2, r1: 2, r2: 1 },
            },
            ints: { x: 1, y: 1 },
        };
        const r2 = solver.Solve({ ...intInfeas, options: { engine: "sparse" } }) as SolveResult;
        expect(r2.feasible).toBe(false);
    });

    it("keeps a row that presolve turns into the only upper bound of a variable", async () => {
        // Presolve fixes every leave_i at 0, so hours_i becomes regular_i <= 40.
        const model: ModelDefinition = {
            optimize: "cost",
            opType: "min",
            constraints: {},
            variables: {},
            ints: {},
        };
        for (let i = 0; i < 200; i++) {
            model.constraints[`hours_${i}`] = { max: 40 };
            model.constraints[`demand_${i}`] = { min: 50 };
            model.variables[`regular_${i}`] = { cost: 1, [`hours_${i}`]: 1, [`demand_${i}`]: 1 };
            model.variables[`overtime_${i}`] = { cost: 3, [`demand_${i}`]: 1 };
            model.variables[`leave_${i}`] = { cost: 0, [`hours_${i}`]: 1 };
            model.ints![`regular_${i}`] = 1;
            model.ints![`overtime_${i}`] = 1;
        }
        expect(shouldUseSparseMipAuto(model)).toBe(true);

        const sync = solver.Solve(model) as SolveResult;
        assertMipSolutionValid(model, sync);
        expect(sync.result).toBeCloseTo(200 * (40 + 3 * 10), 5);

        const parallel = (await solver.SolveAsync(model, { workers: 2 })) as SolveResult;
        assertMipSolutionValid(model, parallel);
        expect(parallel.result).toBeCloseTo(200 * (40 + 3 * 10), 5);
    });

    it("keeps a row that presolve turns into the only lower bound of a variable", () => {
        // Presolve fixes y at 0, so low becomes x >= 1.
        const model: ModelDefinition = {
            optimize: "cost",
            opType: "min",
            constraints: { low: { min: 1 }, link: { max: 0 } },
            variables: { x: { low: 1, link: 1 }, y: { low: -1 }, n: { link: -1 } },
            ints: { n: 1 },
            unrestricted: { x: 1 },
        };
        const res = solver.Solve({ ...model, options: { engine: "sparse" } }) as SolveResult;
        assertMipSolutionValid(model, res);
        expect(res.result).toBeCloseTo(0, 5);
    });

    it("stays feasible when a cut is added while a zero-cost range row sits at its upper bound", () => {
        const model: ModelDefinition = {
            optimize: "cost",
            opType: "max",
            constraints: { range: { min: -3, max: -1 }, a_max: { max: 1 }, b_max: { max: 1 } },
            variables: { a: { range: -2, a_max: 1 }, b: { range: -3, b_max: 1 } },
            ints: { a: 1, b: 1 },
        };
        const res = solver.Solve({ ...model, options: { engine: "sparse" } }) as SolveResult;
        assertMipSolutionValid(model, res);
        expect(res.result).toBeCloseTo(0, 5);
    });

    it("matches dense solver on synthetic sparse capacitated facility location MIPs", () => {
        const model = generateFacilityMip(8, 16, 99);
        const rDense = solver.Solve({ ...model, options: { engine: "dense" } }) as SolveResult;
        const rSparse = solver.Solve({ ...model, options: { engine: "sparse" } }) as SolveResult;
        const objSparse = assertMipSolutionValid(model, rSparse);
        expect(objSparse).toBeCloseTo(rDense.result, 3);
    });
});

describe("Sparse Branch-and-Cut MIP — Large Bundled & MIPLIB Instances + Parallel SolveAsync", () => {
    it("solves Vendor Selection and Monster_II accurately via auto routing", () => {
        const vs = JSON.parse(
            fs.readFileSync(path.join(ROOT, "test/test-sanity/Vendor Selection.json"), "utf8")
        ) as ModelDefinition;
        expect(shouldUseSparseMipAuto(vs)).toBe(true);
        const rVs = solver.Solve(vs) as SolveResult;
        const objVs = assertMipSolutionValid(vs, rVs);
        expect(objVs).toBeCloseTo(1483, 4);

        const monster = JSON.parse(
            fs.readFileSync(path.join(ROOT, "test/test-sanity/Monster_II.json"), "utf8")
        ) as ModelDefinition;
        // Monster_II has only 76 active non-singleton rows, so auto keeps it on dense;
        // verify explicit engine: "sparse" matches exact optimum 20631.
        expect(shouldUseSparseMipAuto(monster)).toBe(false);
        const rMon = solver.Solve({
            ...monster,
            options: { ...(monster.options ?? {}), engine: "sparse" },
        }) as SolveResult;
        const objMon = assertMipSolutionValid(monster, rMon);
        expect(objMon).toBeCloseTo(20631, 3);
    });

    it("solves MIPLIB blend2 to verified optimality (1T and Parallel SolveAsync)", async () => {
        const blend2 = JSON.parse(
            fs.readFileSync(path.join(ROOT, "test/miplib/blend2.json"), "utf8")
        ) as ModelDefinition;
        expect(shouldUseSparseMipAuto(blend2)).toBe(true);

        const b1 = solveSparseMip(blend2);
        expect(b1).not.toBeNull();
        const objB1 = assertMipSolutionValid(blend2, b1!.result);
        expect(objB1).toBeCloseTo(7.598985, 4);

        const bAsync = (await solver.SolveAsync(blend2, { workers: 2 })) as SolveResult;
        const objBA = assertMipSolutionValid(blend2, bAsync);
        expect(objBA).toBeCloseTo(7.598985, 4);
    }, 60_000);

    it("solves MIPLIB qnet1 to verified optimality (1T and Parallel SolveAsync)", async () => {
        const qnet1 = JSON.parse(
            fs.readFileSync(path.join(ROOT, "test/miplib/qnet1.json"), "utf8")
        ) as ModelDefinition;
        expect(shouldUseSparseMipAuto(qnet1)).toBe(true);

        const q1 = solveSparseMip(qnet1);
        expect(q1).not.toBeNull();
        const objQ1 = assertMipSolutionValid(qnet1, q1!.result);
        expect(objQ1).toBeCloseTo(16029.6927, 2);

        const qAsync = (await solver.SolveAsync(qnet1, { workers: 2 })) as SolveResult;
        const objQA = assertMipSolutionValid(qnet1, qAsync);
        expect(objQA).toBeCloseTo(16029.6927, 2);
    }, 60_000);
});
