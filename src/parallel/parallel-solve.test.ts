/**
 * @file src/parallel/parallel-solve.test.ts
 * @description Unit and integration tests for multi-core parallel branch-and-bound (`solver.SolveAsync`)
 */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import solver from "../solver";
import Model from "../model";
import { MilpSolution } from "../tableau/solution";
import type { Model as ModelDefinition, SolveResult } from "../types/solver";
import {
    attachSharedState,
    createSharedState,
    getIdleWorkers,
    isStopped,
    readSharedBest,
    requestStop,
    setIdleWorkers,
    tryUpdateSharedBest,
} from "./shared-state";

const SANITY_DIR = path.resolve(__dirname, "../../test/test-sanity");

function loadSanityProblem(fileName: string): ModelDefinition {
    const raw = fs.readFileSync(path.join(SANITY_DIR, fileName), "utf8");
    const parsed = JSON.parse(raw) as ModelDefinition & { expects?: unknown };
    const { expects: _expects, ...model } = parsed;
    return model;
}

/** Verify feasibility, integrality, and objective value against the original model definition. */
function verifyFeasibleSolution(model: ModelDefinition, res: SolveResult): number {
    expect(res.feasible).toBe(true);
    const objName = model.optimize as string;
    const ints = model.ints ?? {};
    const binaries = model.binaries ?? {};
    const unrestricted = model.unrestricted ?? {};
    const rowSums: Record<string, number> = {};
    let objective = 0;

    for (const [varName, coeffs] of Object.entries(model.variables)) {
        const val = Number(res[varName] ?? 0);
        if (!unrestricted[varName]) {
            expect(val, `${varName} >= 0`).toBeGreaterThanOrEqual(-1e-5);
        }
        if (binaries[varName]) {
            expect(val, `binary ${varName} in [0,1]`).toBeGreaterThanOrEqual(-1e-5);
            expect(val, `binary ${varName} in [0,1]`).toBeLessThanOrEqual(1 + 1e-5);
            expect(Math.abs(val - Math.round(val)), `binary ${varName} integral`).toBeLessThan(
                1e-4
            );
        } else if (ints[varName]) {
            expect(Math.abs(val - Math.round(val)), `int ${varName} integral`).toBeLessThan(1e-4);
        }
        for (const [key, coeff] of Object.entries(coeffs)) {
            if (key === objName) {
                objective += coeff * val;
            } else if ({}.hasOwnProperty.call(model.constraints, key)) {
                rowSums[key] = (rowSums[key] ?? 0) + coeff * val;
            }
        }
    }

    for (const [conName, bound] of Object.entries(model.constraints)) {
        if (typeof bound === "string") continue;
        const lhs = rowSums[conName] ?? 0;
        if (bound.max !== undefined) {
            expect(lhs, `${conName} <= ${bound.max}`).toBeLessThanOrEqual(
                bound.max + 1e-4 * Math.max(1, Math.abs(bound.max))
            );
        }
        if (bound.min !== undefined) {
            expect(lhs, `${conName} >= ${bound.min}`).toBeGreaterThanOrEqual(
                bound.min - 1e-4 * Math.max(1, Math.abs(bound.min))
            );
        }
        if (bound.equal !== undefined) {
            expect(Math.abs(lhs - bound.equal), `${conName} == ${bound.equal}`).toBeLessThanOrEqual(
                1e-4 * Math.max(1, Math.abs(bound.equal))
            );
        }
    }

    return objective;
}

/**
 * Build a deterministic multi-dimensional binary knapsack MIP that creates
 * hundreds of B&B nodes so parallel worker dispatch & work-stealing are exercised.
 */
function buildMultiKnapsackMip(nVars: number, nCons: number, seed = 42): ModelDefinition {
    let state = seed >>> 0;
    const nextRand = (): number => {
        state = (1664525 * state + 1013904223) >>> 0;
        return state / 0x100000000;
    };

    const constraints: Record<string, { max: number }> = {};
    const variables: Record<string, Record<string, number>> = {};
    const binaries: Record<string, 1> = {};
    const totals = new Array<number>(nCons).fill(0);

    for (let j = 0; j < nVars; j++) {
        const v: Record<string, number> = {};
        let weightSum = 0;
        for (let i = 0; i < nCons; i++) {
            const w = Math.floor(nextRand() * 25) + 5;
            v[`c${i}`] = w;
            totals[i] += w;
            weightSum += w;
        }
        // Correlated objective creates a hard fractional relaxation with many B&B nodes.
        v.profit = Math.round(weightSum / nCons + 10 + (nextRand() - 0.5) * 4);
        variables[`x${j}`] = v;
        binaries[`x${j}`] = 1;
    }

    for (let i = 0; i < nCons; i++) {
        constraints[`c${i}`] = { max: Math.floor(totals[i] * 0.48) };
    }

    return {
        optimize: "profit",
        opType: "max",
        constraints,
        variables,
        binaries,
    };
}

/** Build an infeasible binary MIP whose LP relaxation is feasible so B&B must explore a tree. */
function buildTreeInfeasibleMip(nVars: number): ModelDefinition {
    const constraints: Record<string, { equal?: number; max?: number; min?: number }> = {
        sum: { equal: Math.floor(nVars / 2) + 0.5 },
    };
    const variables: Record<string, Record<string, number>> = {};
    const binaries: Record<string, 1> = {};

    for (let i = 0; i < nVars; i++) {
        variables[`x${i}`] = {
            obj: (i % 5) + 1,
            sum: 1,
        };
        binaries[`x${i}`] = 1;
    }

    return {
        optimize: "obj",
        opType: "min",
        constraints,
        variables,
        binaries,
    };
}

describe("SharedState (lock-free SharedArrayBuffer coordination)", () => {
    it("reads and atomically updates incumbent bounds across views", () => {
        const mainState = createSharedState();
        const workerState = attachSharedState(mainState.buffer);

        expect(readSharedBest(workerState)).toBe(Infinity);
        expect(tryUpdateSharedBest(workerState, 100)).toBe(true);
        expect(readSharedBest(mainState)).toBe(100);
        expect(tryUpdateSharedBest(mainState, 120)).toBe(false);
        expect(tryUpdateSharedBest(mainState, 100)).toBe(false);
        expect(tryUpdateSharedBest(mainState, 42.5)).toBe(true);
        expect(readSharedBest(workerState)).toBe(42.5);
    });

    it("tracks stop flag and idle worker counts atomically", () => {
        const state = createSharedState();
        const peer = attachSharedState(state.buffer);

        expect(isStopped(peer)).toBe(false);
        expect(getIdleWorkers(peer)).toBe(0);

        setIdleWorkers(state, 3);
        expect(getIdleWorkers(peer)).toBe(3);

        requestStop(state);
        expect(isStopped(peer)).toBe(true);
    });
});

describe("solver.SolveAsync (parallel branch-and-bound)", () => {
    it("rejects when model is missing", async () => {
        await expect(solver.SolveAsync(null as unknown as ModelDefinition)).rejects.toThrow(
            "Solver requires a model to operate on"
        );
    });

    it("falls back cleanly for pure LPs and Model instances", async () => {
        const lpModel: ModelDefinition = {
            optimize: "profit",
            opType: "max",
            constraints: {
                wood: { max: 300 },
                labor: { max: 110 },
            },
            variables: {
                table: { wood: 30, labor: 5, profit: 1200 },
                chair: { wood: 20, labor: 10, profit: 1000 },
            },
        };

        const syncRes = solver.Solve(lpModel) as SolveResult;
        const asyncRes = (await solver.SolveAsync(lpModel, { workers: 4 })) as SolveResult;
        expect(asyncRes.feasible).toBe(true);
        expect(asyncRes.result).toBeCloseTo(syncRes.result, 6);

        const modelObj = new Model().loadJson(lpModel);
        const modelRes = (await solver.SolveAsync(modelObj, { workers: 4 })) as SolveResult;
        expect(modelRes.feasible).toBe(true);
        expect(modelRes.result).toBeCloseTo(syncRes.result, 6);
    });

    const bundledMips = [
        "LargeFarmMIP.json",
        "Monster_II.json",
        "Vendor Selection.json",
        "Knapsack 1.json",
        "Sudoku4x4.json",
    ];

    for (const fileName of bundledMips) {
        it(
            `matches solver.Solve objective and feasibility on ${fileName}`,
            { timeout: 30000 },
            async () => {
                const baseModel = loadSanityProblem(fileName);
                const syncRes = solver.Solve(loadSanityProblem(fileName)) as SolveResult;
                const asyncRes = (await solver.SolveAsync(loadSanityProblem(fileName), {
                    workers: 4,
                    // Override short fixture demo timeouts (e.g., LargeFarmMIP 3s) for ts-node worker boot under coverage
                    timeout: 25_000,
                })) as SolveResult;

                expect(asyncRes.feasible).toBe(syncRes.feasible);
                if (syncRes.feasible) {
                    const obj = verifyFeasibleSolution(loadSanityProblem(fileName), asyncRes);
                    const tol = baseModel.options?.tolerance ?? baseModel.tolerance ?? 0;
                    if (tol > 0) {
                        const relDiff =
                            Math.abs(asyncRes.result - syncRes.result) /
                            Math.max(1, Math.abs(syncRes.result));
                        expect(relDiff).toBeLessThanOrEqual(tol + 1e-4);
                        expect(obj).toBeCloseTo(asyncRes.result, 4);
                    } else {
                        expect(asyncRes.result).toBeCloseTo(syncRes.result, 4);
                        expect(obj).toBeCloseTo(syncRes.result, 4);
                    }
                }
            }
        );
    }

    it(
        "agrees across workers=1 and workers=4 on a multi-hundred-node MIP (exercises workers + work-stealing)",
        { timeout: 30000 },
        async () => {
            const model = buildMultiKnapsackMip(28, 5, 1337);
            const syncRes = solver.Solve(model) as SolveResult;
            const syncNodes = solver.lastSolvedModel?.tableau.branchAndCutIterations ?? 0;
            expect(syncNodes).toBeGreaterThan(50);

            const res1 = (await solver.SolveAsync(model, { workers: 1 })) as SolveResult;
            const res4 = (await solver.SolveAsync(model, { workers: 4 })) as SolveResult;

            expect(res1.feasible).toBe(true);
            expect(res4.feasible).toBe(true);
            expect(res1.result).toBeCloseTo(syncRes.result, 5);
            expect(res4.result).toBeCloseTo(syncRes.result, 5);

            const verifiedObj = verifyFeasibleSolution(model, res4);
            expect(verifiedObj).toBeCloseTo(syncRes.result, 5);
        }
    );

    it("detects infeasibility across parallel workers", { timeout: 20000 }, async () => {
        const rootInfeasible: ModelDefinition = {
            optimize: "x",
            opType: "max",
            constraints: {
                c1: { max: 2 },
                c2: { min: 5 },
            },
            variables: {
                x: { c1: 1, c2: 1 },
            },
            ints: { x: 1 },
        };
        const resRoot = (await solver.SolveAsync(rootInfeasible, { workers: 4 })) as SolveResult;
        expect(resRoot.feasible).toBe(false);

        const treeInfeasible = buildTreeInfeasibleMip(12);
        const resTree = (await solver.SolveAsync(treeInfeasible, { workers: 4 })) as SolveResult;
        expect(resTree.feasible).toBe(false);
    });

    it("returns full MilpSolution when full=true", { timeout: 20000 }, async () => {
        const model = buildMultiKnapsackMip(22, 4, 99);
        const fullSol = (await solver.SolveAsync(model, {
            workers: 4,
            full: true,
        })) as MilpSolution;
        const syncRes = solver.Solve(model) as SolveResult;

        expect(fullSol).toBeInstanceOf(MilpSolution);
        expect(fullSol.feasible).toBe(true);
        expect(fullSol.evaluation).toBeCloseTo(syncRes.result, 5);
        expect(fullSol.iter).toBeGreaterThan(0);
    });

    it("respects timeout option without hanging", { timeout: 15000 }, async () => {
        const hardModel = buildMultiKnapsackMip(45, 6, 777);
        const t0 = Date.now();
        const res = (await solver.SolveAsync(hardModel, {
            workers: 4,
            timeout: 250,
        })) as SolveResult;
        const elapsed = Date.now() - t0;

        expect(res).toBeDefined();
        expect(typeof res.feasible).toBe("boolean");
        // Allow worker startup + grace period overhead in ts-node/Vitest
        expect(elapsed).toBeLessThan(5000);
    });

    it("respects tolerance option for early termination", { timeout: 20000 }, async () => {
        const model = buildMultiKnapsackMip(26, 4, 2025);
        const optimal = solver.Solve(model) as SolveResult;
        const approx = (await solver.SolveAsync(model, {
            workers: 4,
            tolerance: 0.15,
        })) as SolveResult;

        expect(approx.feasible).toBe(true);
        const obj = verifyFeasibleSolution(model, approx);
        expect(obj).toBeGreaterThanOrEqual(optimal.result * 0.85 - 1e-4);
    });
});
