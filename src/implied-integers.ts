/**
 * @file src/implied-integers.ts
 * @description Detect continuous variables that can be treated as integer
 *
 * A continuous variable x is implied integer when every constraint it
 * appears in, divided by x's coefficient, has integer coefficients on
 * integer variables only and integer bounds. Fix the integer variables at
 * any feasible value: each such row then bounds x by an integer, so x's
 * feasible set is an interval with integer endpoints, and a linear objective
 * attains its optimum at an integral point of it. Some optimal solution
 * therefore has x integral, so branching and cuts may treat it as integer.
 */
import type { Model as JsonModel } from "./types/solver";

const EPS = 1e-9;
const isIntegral = (value: number): boolean => Math.abs(value - Math.round(value)) < EPS;
const hasOwn = {}.hasOwnProperty;

interface RowTerms {
    varIds: string[];
    coefs: number[];
    nContinuous: number;
}

function buildRows(
    variables: Record<string, Record<string, number>>,
    constraints: Record<string, { min?: number; max?: number; equal?: number }>,
    integers: Set<string>,
    objective: string
): Map<string, RowTerms> {
    const rows = new Map<string, RowTerms>();
    for (const variableId in variables) {
        if (!hasOwn.call(variables, variableId)) continue;
        const coefficients = variables[variableId];
        const isCont = !integers.has(variableId);
        for (const key in coefficients) {
            if (key === objective || !hasOwn.call(coefficients, key)) continue;
            if (!hasOwn.call(constraints, key)) continue;
            const coefficient = coefficients[key];
            if (coefficient === 0) continue;
            let row = rows.get(key);
            if (row === undefined) {
                row = { varIds: [], coefs: [], nContinuous: 0 };
                rows.set(key, row);
            }
            row.varIds.push(variableId);
            row.coefs.push(coefficient);
            if (isCont) row.nContinuous++;
        }
    }
    return rows;
}

function boundsIntegral(
    bound: { min?: number; max?: number; equal?: number },
    divisor: number
): boolean {
    if (bound.min !== undefined && !isIntegral(bound.min / divisor)) return false;
    if (bound.max !== undefined && !isIntegral(bound.max / divisor)) return false;
    if (bound.equal !== undefined && !isIntegral(bound.equal / divisor)) return false;
    return true;
}

/**
 * Ids marked integer in `ints` or `binaries`. A flag set to false or 0
 * (`ints: { x: false }`) leaves the variable continuous, as in loadJson.
 */
export function integerIds(model: JsonModel): Set<string> {
    const ids = new Set<string>();
    const ints = model.ints;
    if (ints) {
        for (const id in ints) {
            if (hasOwn.call(ints, id) && ints[id]) ids.add(id);
        }
    }
    const binaries = model.binaries;
    if (binaries) {
        for (const id in binaries) {
            if (hasOwn.call(binaries, id) && binaries[id]) ids.add(id);
        }
    }
    return ids;
}

/** Ids of continuous variables that can be treated as integer. */
export function findImpliedIntegers(
    model: JsonModel,
    precomputed?: { integers: Set<string>; rows: Map<string, RowTerms> }
): Set<string> {
    const implied = new Set<string>();
    const variables = model.variables as Record<string, Record<string, number>>;
    const constraints = (model.constraints ?? {}) as Record<
        string,
        { min?: number; max?: number; equal?: number }
    >;
    const integers = precomputed ? precomputed.integers : integerIds(model);
    const unrestricted = model.unrestricted ?? {};
    const objective = model.optimize as string;

    if (!precomputed) {
        let hasContinuous = false;
        for (const id in variables) {
            if (hasOwn.call(variables, id) && !integers.has(id) && !unrestricted[id]) {
                hasContinuous = true;
                break;
            }
        }
        if (!hasContinuous) return implied;
    }

    const rows = precomputed
        ? precomputed.rows
        : buildRows(variables, constraints, integers, objective);

    for (const variableId in variables) {
        if (!hasOwn.call(variables, variableId)) continue;
        if (integers.has(variableId) || unrestricted[variableId]) continue;
        const coefficients = variables[variableId];
        let appears = false;
        let ok = true;
        for (const key in coefficients) {
            if (key === objective || !hasOwn.call(coefficients, key)) continue;
            if (!hasOwn.call(constraints, key)) continue;
            const own = coefficients[key];
            if (own === 0) continue;
            appears = true;
            if (!boundsIntegral(constraints[key], own)) {
                ok = false;
                break;
            }
            const row = rows.get(key);
            if (row !== undefined) {
                // Fast reject: if more than one continuous variable is in this row,
                // another non-integer must exist.
                if (row.nContinuous > 1) {
                    ok = false;
                    break;
                }
                const varIds = row.varIds;
                const coefs = row.coefs;
                for (let i = 0; i < varIds.length; i++) {
                    if (varIds[i] === variableId) continue;
                    if (!integers.has(varIds[i]) || !isIntegral(coefs[i] / own)) {
                        ok = false;
                        break;
                    }
                }
                if (!ok) break;
            }
        }
        if (appears && ok) implied.add(variableId);
    }
    return implied;
}

/**
 * Ids of continuous variables that take integral values at some optimal
 * solution once the integer variables are fixed, by total unimodularity.
 */
export function findIntegralContinuous(
    model: JsonModel,
    precomputed?: { integers: Set<string>; rows: Map<string, RowTerms> }
): Set<string> {
    const variables = model.variables as Record<string, Record<string, number>>;
    const constraints = (model.constraints ?? {}) as Record<
        string,
        { min?: number; max?: number; equal?: number }
    >;
    const integers = precomputed ? precomputed.integers : integerIds(model);
    const unrestricted = model.unrestricted ?? {};
    const objective = model.optimize as string;

    // Only worth computing when it can decide objective integrality: every
    // objective coefficient integral and some continuous variable costed.
    let costedContinuous = false;
    for (const variableId in variables) {
        if (!hasOwn.call(variables, variableId)) continue;
        const cost = variables[variableId][objective] ?? 0;
        if (cost === 0) continue;
        if (!Number.isInteger(cost)) return new Set();
        if (!integers.has(variableId)) costedContinuous = true;
    }
    if (!costedContinuous) return new Set();

    const rows = precomputed
        ? precomputed.rows
        : buildRows(variables, constraints, integers, objective);

    const candidates = new Set<string>();
    for (const variableId in variables) {
        if (
            hasOwn.call(variables, variableId) &&
            !integers.has(variableId) &&
            !unrestricted[variableId]
        ) {
            candidates.add(variableId);
        }
    }

    // Track which rows can still participate; rows already disqualified or
    // having 0 continuous variables never need re-checking.
    const activeRows: Array<{ key: string; row: RowTerms }> = [];
    for (const [key, row] of rows) {
        if (row.nContinuous > 0) activeRows.push({ key, row });
    }

    const sharedRows = new Map<string, number>();
    let changed = true;
    while (changed) {
        changed = false;
        sharedRows.clear();
        for (let r = 0; r < activeRows.length; r++) {
            const { key, row } = activeRows[r];
            const varIds = row.varIds;
            const coefs = row.coefs;
            const len = varIds.length;

            // Check if all continuous vars in this row are still candidates and share |coef| == k
            let k = 0;
            let ok = true;
            for (let i = 0; i < len; i++) {
                const id = varIds[i];
                if (integers.has(id)) continue;
                if (!candidates.has(id)) {
                    ok = false;
                    break;
                }
                const absA = Math.abs(coefs[i]);
                if (k === 0) k = absA;
                else if (absA !== k) {
                    ok = false;
                    break;
                }
            }
            if (ok && !boundsIntegral(constraints[key], k)) ok = false;
            if (ok) {
                for (let i = 0; i < len; i++) {
                    if (integers.has(varIds[i]) && !isIntegral(coefs[i] / k)) {
                        ok = false;
                        break;
                    }
                }
            }
            if (!ok) {
                for (let i = 0; i < len; i++) {
                    const id = varIds[i];
                    if (!integers.has(id) && candidates.delete(id)) changed = true;
                }
                continue;
            }
            if (row.nContinuous >= 2) {
                for (let i = 0; i < len; i++) {
                    const id = varIds[i];
                    if (!integers.has(id)) {
                        sharedRows.set(id, (sharedRows.get(id) ?? 0) + 1);
                    }
                }
            }
        }
        for (const [id, count] of sharedRows) {
            if (count > 1 && candidates.delete(id)) changed = true;
        }
    }

    for (const id of candidates) {
        const coeffs = variables[id];
        let inAnyRow = false;
        for (const key in coeffs) {
            if (hasOwn.call(coeffs, key) && rows.has(key)) {
                inAnyRow = true;
                break;
            }
        }
        if (!inAnyRow) candidates.delete(id);
    }
    return candidates;
}

/**
 * Compute both implied integers and TU-integral continuous variables while
 * building the constraint-row index at most once.
 */
export function analyzeContinuousIntegrality(model: JsonModel): {
    impliedIntegers: Set<string>;
    integralContinuous: Set<string>;
} {
    const variables = model.variables as Record<string, Record<string, number>>;
    const constraints = (model.constraints ?? {}) as Record<
        string,
        { min?: number; max?: number; equal?: number }
    >;
    const integers = integerIds(model);
    const unrestricted = model.unrestricted ?? {};
    let hasContinuous = false;
    for (const id in variables) {
        if (hasOwn.call(variables, id) && !integers.has(id) && !unrestricted[id]) {
            hasContinuous = true;
            break;
        }
    }
    if (!hasContinuous) {
        return { impliedIntegers: new Set(), integralContinuous: new Set() };
    }
    const rows = buildRows(variables, constraints, integers, model.optimize as string);
    const shared = { integers, rows };
    return {
        impliedIntegers: findImpliedIntegers(model, shared),
        integralContinuous: findIntegralContinuous(model, shared),
    };
}
