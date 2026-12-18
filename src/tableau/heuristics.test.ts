/**
 * @file src/tableau/heuristics.test.ts
 * @description Unit tests for MIP primal heuristics (Objective Feasibility Pump, Fractional Diving, RINS)
 */
import { describe, it, expect } from "vitest";
import Model from "../model";
import type { Model as ModelDefinition } from "../types/solver";
import { actualValue } from "./bounds";
import { runFeasibilityPump, runFractionalDive, runRins } from "./heuristics";

function solveRootLp(def: ModelDefinition) {
    const model = new Model().loadJson(def);
    model.tableau.setModel(model);
    model.tableau.simplex();
    return { model, tableau: model.tableau };
}

function buildBinaryKnapsack(nVars = 12, seed = 101): ModelDefinition {
    let s = seed >>> 0;
    const rand = (): number => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 0x100000000;
    };
    const constraints: Record<string, { max?: number; min?: number }> = {};
    const variables: Record<string, Record<string, number>> = {};
    const binaries: Record<string, 1> = {};
    let totalW1 = 0;
    let totalW2 = 0;
    for (let i = 0; i < nVars; i++) {
        const w1 = Math.floor(rand() * 15) + 3;
        const w2 = Math.floor(rand() * 15) + 3;
        const cost = Math.floor(rand() * 20) + 5;
        totalW1 += w1;
        totalW2 += w2;
        variables[`x${i}`] = { cost, c1: w1, c2: w2 };
        binaries[`x${i}`] = 1;
    }
    constraints.c1 = { min: Math.floor(totalW1 * 0.45) };
    constraints.c2 = { min: Math.floor(totalW2 * 0.45) };
    return {
        optimize: "cost",
        opType: "min",
        constraints,
        variables,
        binaries,
    };
}

function verifyIntegralSolution(model: Model, def: ModelDefinition): number {
    const tab = model.tableau;
    expect(tab.feasible).toBe(true);
    expect(tab.isIntegral()).toBe(true);
    let obj = 0;
    const rowSum: Record<string, number> = {};
    for (const v of model.variables) {
        const val = actualValue(tab, v.index);
        if (v.isInteger) {
            expect(Math.abs(val - Math.round(val))).toBeLessThan(1e-5);
        }
        const coeffs = def.variables[v.id];
        for (const [k, a] of Object.entries(coeffs)) {
            if (k === def.optimize) obj += a * val;
            else if ({}.hasOwnProperty.call(def.constraints, k)) {
                rowSum[k] = (rowSum[k] ?? 0) + a * val;
            }
        }
    }
    for (const [cname, bound] of Object.entries(def.constraints)) {
        if (typeof bound === "string") continue;
        const lhs = rowSum[cname] ?? 0;
        if (bound.max !== undefined) expect(lhs).toBeLessThanOrEqual(bound.max + 1e-4);
        if (bound.min !== undefined) expect(lhs).toBeGreaterThanOrEqual(bound.min - 1e-4);
        if (bound.equal !== undefined) expect(Math.abs(lhs - bound.equal)).toBeLessThan(1e-4);
    }
    return obj;
}

describe("primal heuristics", () => {
    it("runFractionalDive finds a verified feasible incumbent and is deterministic", () => {
        const def = buildBinaryKnapsack(14, 77);
        const { model: m1, tableau: t1 } = solveRootLp(def);
        const snap1 = t1.snapshot();
        const hit1 = runFractionalDive(t1, snap1, Infinity);
        expect(hit1).not.toBeNull();
        t1.loadSnapshot(hit1!.snapshot);
        t1.feasible = true;
        const obj1 = verifyIntegralSolution(m1, def);
        expect(hit1!.evaluation).toBeCloseTo(obj1, 5);

        // Determinism check: identical second run yields identical objective.
        const { tableau: t2 } = solveRootLp(def);
        const snap2 = t2.snapshot();
        const hit2 = runFractionalDive(t2, snap2, Infinity);
        expect(hit2).not.toBeNull();
        expect(hit2!.evaluation).toBe(hit1!.evaluation);
    });

    it("runFractionalDive respects bestEvaluation cutoff", () => {
        const def = buildBinaryKnapsack(10, 33);
        const { tableau } = solveRootLp(def);
        const snap = tableau.snapshot();
        // Cutoff below root LP evaluation makes improvement impossible.
        const hit = runFractionalDive(tableau, snap, tableau.evaluation - 1);
        expect(hit).toBeNull();
    });

    it("runFeasibilityPump finds a verified feasible solution on fractional binary MIPs", () => {
        const def = buildBinaryKnapsack(14, 123);
        const { model, tableau } = solveRootLp(def);
        const snap = tableau.snapshot();
        const hit = runFeasibilityPump(tableau, snap, Infinity, {
            maxRounds: 30,
            maxPivots: 1000,
        });
        expect(hit).not.toBeNull();
        tableau.loadSnapshot(hit!.snapshot);
        tableau.feasible = true;
        const obj = verifyIntegralSolution(model, def);
        expect(hit!.evaluation).toBeCloseTo(obj, 5);
    });

    it("runRins polishes a suboptimal incumbent toward a strictly better integer solution", () => {
        const def = buildBinaryKnapsack(16, 202);
        const { model, tableau } = solveRootLp(def);
        const snap = tableau.snapshot();

        // Construct a valid but deliberately poor incumbent (all binaries = 1).
        const incumbent = new Float64Array(tableau.lastElementIndex + 1);
        let allOnesCost = 0;
        for (const v of model.integerVariables) {
            incumbent[v.index] = 1;
            allOnesCost += v.cost;
        }
        // Set a few variables that are 0 in the LP to 0 in the incumbent as well so agreement >= 25%.
        let agreed = 0;
        for (const v of model.integerVariables) {
            const lpVal = actualValue(tableau, v.index);
            if (lpVal > 0.999) {
                incumbent[v.index] = 1;
                agreed++;
            } else if (lpVal < 0.001 && agreed < 5) {
                incumbent[v.index] = 0;
                allOnesCost -= v.cost;
                agreed++;
            }
        }

        const hit = runRins(tableau, snap, incumbent, allOnesCost, {
            maxNodes: 40,
            maxPivots: 600,
            minAgreeFraction: 0.2,
        });
        expect(hit).not.toBeNull();
        expect(hit!.evaluation).toBeLessThan(allOnesCost);
        tableau.loadSnapshot(hit!.snapshot);
        tableau.feasible = true;
        const obj = verifyIntegralSolution(model, def);
        expect(hit!.evaluation).toBeCloseTo(obj, 5);
    });
});
