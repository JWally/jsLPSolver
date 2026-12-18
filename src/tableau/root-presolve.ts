/**
 * @file src/tableau/root-presolve.ts
 * @description Bound propagation and coefficient tightening on the root tableau
 *
 * Runs on a freshly built tableau (every structural variable nonbasic, every
 * row slack basic), where row r reads sum_j a_rj s_j <= b_r over stored
 * variables s_j in [0, range_j] (bounds.ts shifts and complements each
 * variable so it sits at zero).
 *
 * - Bound propagation (activity-based, as in every MIP presolve): the row's
 *   minimum activity without s_j bounds s_j above (a_rj > 0) or below
 *   (a_rj < 0). Integer bounds are rounded inward. Implied bounds never change
 *   the feasible set, only make it explicit.
 * - Coefficient tightening (Savelsbergh 1994): for a binary s_k whose row is
 *   redundant at one of its values, the coefficient (and right-hand side) can
 *   shrink so the row stays the same at both values while the LP relaxation
 *   tightens. The classic case is a big-M row x - M y <= 0 with x <= u:
 *   M shrinks to u.
 *
 * Uses a single-pass CSR sparsity index over the fresh tableau rows so all
 * propagation and tightening passes touch only non-zero entries (bit-identical
 * to dense sweeps, orders of magnitude faster on sparse tableaus).
 */
import type Tableau from "./tableau";
import { lowerBoundOf, rangeOf, setVariableBounds, upperBoundOf } from "./bounds";

const MAX_PASSES = 10;
const MAX_CHANGES_PER_ROW = 50;
/** Coefficients smaller than this are ignored (too weak to propagate safely). */
const MIN_COEFFICIENT = 1e-9;
/** A bound must move by at least this (relative to max(1, |bound|)) to be applied. */
const MIN_IMPROVEMENT = 1e-6;
/** Activities beyond this are treated as unbounded. */
const HUGE = 1e15;

export interface RootPresolveResult {
    /** False if propagation proved the bounds empty. */
    feasible: boolean;
    tightenedBounds: number;
    tightenedCoefficients: number;
}

/**
 * Tighten bounds and big-M coefficients of a fresh tableau in place.
 * Does nothing unless every structural column is nonbasic.
 */
export function presolveRootTableau(tableau: Tableau): RootPresolveResult {
    const result: RootPresolveResult = {
        feasible: true,
        tightenedBounds: 0,
        tightenedCoefficients: 0,
    };
    const model = tableau.model;
    if (!model) return result;
    const width = tableau.width;
    const height = tableau.height;
    const colByVarIndex = tableau.colByVarIndex;
    const modelVariables = model.variables;
    for (let i = 0; i < modelVariables.length; i++) {
        if (colByVarIndex[modelVariables[i].index] === -1) return result; // not fresh
    }

    const varIndexByCol = tableau.varIndexByCol;
    const varIndexByRow = tableau.varIndexByRow;
    const variablesPerIndex = tableau.variablesPerIndex;
    const unrestrictedVars = tableau.unrestrictedVars;
    const boundOffset = tableau.boundOffset;
    const matrix = tableau.matrix;

    const isInteger = new Uint8Array(width);
    const isFreeCol = new Uint8Array(width);
    let hasFreeCols = false;
    for (let c = 1; c < width; c++) {
        const v = varIndexByCol[c];
        const offset = v < boundOffset.length ? boundOffset[v] : 0;
        if (variablesPerIndex[v]?.isInteger === true && Number.isInteger(offset)) {
            isInteger[c] = 1;
        }
        if (unrestrictedVars[v] === true) {
            isFreeCol[c] = 1;
            hasFreeCols = true;
        }
    }

    // Build a compact CSR index of non-zero entries for all usable rows in one
    // pass. Neither setVariableBounds nor tightenRowCoefficients introduces new
    // non-zeros, so this sparsity structure stays exact across all passes.
    const rowStart = new Int32Array(height + 1);
    const usable = new Uint8Array(height);
    let rowCols = new Int32Array(Math.max(width * 4, 256));
    let nnz = 0;

    for (let r = 1; r < height; r++) {
        rowStart[r] = nnz;
        const rv = varIndexByRow[r];
        if (unrestrictedVars[rv] === true || rangeOf(tableau, rv) !== Infinity) continue;
        const rowOffset = r * width;
        const start = nnz;
        let touchesFree = false;
        for (let c = 1; c < width; c++) {
            const a = matrix[rowOffset + c];
            if (a === 0) continue;
            if (hasFreeCols && isFreeCol[c]) {
                touchesFree = true;
                break;
            }
            if (a >= MIN_COEFFICIENT || a <= -MIN_COEFFICIENT) {
                if (nnz === rowCols.length) {
                    const next = new Int32Array(rowCols.length * 2);
                    next.set(rowCols);
                    rowCols = next;
                }
                rowCols[nnz++] = c;
            }
        }
        if (touchesFree) {
            nnz = start;
        } else if (nnz > start) {
            usable[r] = 1;
        }
    }
    rowStart[height] = nnz;

    // Implied upper bounds (stored-variable space) of continuous columns.
    const implied = new Float64Array(width).fill(Infinity);

    for (let pass = 0; pass < MAX_PASSES; pass++) {
        let changed = false;
        for (let r = 1; r < height && result.feasible; r++) {
            if (!usable[r]) continue;
            const start = rowStart[r];
            const end = rowStart[r + 1];
            // Each call applies at most one bound (the row's data then changes).
            for (let k = 0; k < MAX_CHANGES_PER_ROW; k++) {
                if (
                    !propagateRow(tableau, r, rowCols, start, end, isInteger, implied, result) ||
                    !result.feasible
                ) {
                    break;
                }
                changed = true;
            }
        }
        if (!result.feasible || !changed) break;
    }
    if (!result.feasible) return result;

    for (let r = 1; r < height; r++) {
        if (!usable[r]) continue;
        tightenRowCoefficients(
            tableau,
            r,
            rowCols,
            rowStart[r],
            rowStart[r + 1],
            isInteger,
            implied,
            result
        );
    }
    return result;
}

/** One propagation sweep over sparse row r; returns whether any bound moved. */
function propagateRow(
    tableau: Tableau,
    r: number,
    rowCols: Int32Array,
    start: number,
    end: number,
    isInteger: Uint8Array,
    implied: Float64Array,
    result: RootPresolveResult
): boolean {
    const width = tableau.width;
    const matrix = tableau.matrix;
    const rowOffset = r * width;
    const varIndexByCol = tableau.varIndexByCol;
    const boundRange = tableau.boundRange;
    const nRanges = boundRange.length;

    // Minimum activity over s in [0, range]: only negative coefficients count.
    let minActivity = 0;
    let infinite = 0;
    for (let idx = start; idx < end; idx++) {
        const c = rowCols[idx];
        const a = matrix[rowOffset + c];
        if (a >= -MIN_COEFFICIENT) continue;
        const v = varIndexByCol[c];
        const br = v < nRanges ? boundRange[v] : Infinity;
        const range = br < implied[c] ? br : implied[c];
        if (range === Infinity || range > HUGE) {
            infinite++;
            if (infinite > 1) return false;
        } else {
            minActivity += a * range;
        }
    }

    let changed = false;
    for (let idx = start; idx < end; idx++) {
        const c = rowCols[idx];
        const a = matrix[rowOffset + c];
        if (a < MIN_COEFFICIENT && a > -MIN_COEFFICIENT) continue;
        const v = varIndexByCol[c];
        const br = v < nRanges ? boundRange[v] : Infinity;
        const range = br < implied[c] ? br : implied[c];
        const ownInfinite = a < 0 && (range === Infinity || range > HUGE);
        if (infinite - (ownInfinite ? 1 : 0) > 0) continue;
        const rest = minActivity - (a < 0 && !ownInfinite ? a * range : 0);
        const slack = matrix[rowOffset] - rest; // sum_{this} a s <= slack
        let lower = 0;
        let upper = range;
        if (a > 0) upper = Math.min(upper, slack / a);
        else lower = slack / a;
        if (isInteger[c]) {
            upper = Math.floor(upper + 1e-9);
            lower = Math.ceil(lower - 1e-9);
        }
        const raiseLower = lower > MIN_IMPROVEMENT * Math.max(1, Math.abs(lower));
        const cutUpper = upper < range - MIN_IMPROVEMENT * Math.max(1, Math.abs(upper));
        if (!isInteger[c]) {
            // Continuous: record the implied upper bound only.
            if (!cutUpper) continue;
            implied[c] = Math.max(upper, 0);
            changed = true;
            continue;
        }
        if (!raiseLower && !cutUpper) continue;
        if (lower > upper + 1e-9) {
            result.feasible = false;
            return changed;
        }
        // Stored s maps to x = offset + sign * s.
        const sign = tableau.boundSign[v] ?? 1;
        const offset = tableau.boundOffset[v] ?? 0;
        let lb = lowerBoundOf(tableau, v);
        let ub = upperBoundOf(tableau, v);
        const newLo = raiseLower ? lower : 0;
        const newHi = cutUpper ? upper : range;
        if (sign === 1) {
            lb = Math.max(lb, offset + newLo);
            ub = Math.min(ub, offset + newHi);
        } else {
            lb = Math.max(lb, offset - newHi);
            ub = Math.min(ub, offset - newLo);
        }
        if (!setVariableBounds(tableau, v, lb, Math.max(lb, ub))) {
            result.feasible = false;
            return changed;
        }
        result.tightenedBounds++;
        changed = true;
        return changed; // row data changed; the next pass recomputes it
    }
    return changed;
}

/** Shrink big-M coefficients of binary columns in sparse row r (one per pass). */
function tightenRowCoefficients(
    tableau: Tableau,
    r: number,
    rowCols: Int32Array,
    start: number,
    end: number,
    isInteger: Uint8Array,
    implied: Float64Array,
    result: RootPresolveResult
): void {
    const width = tableau.width;
    const matrix = tableau.matrix;
    const rowOffset = r * width;
    const varIndexByCol = tableau.varIndexByCol;
    const boundRange = tableau.boundRange;
    const nRanges = boundRange.length;
    const rowLen = end - start;

    for (let round = 0; round < rowLen; round++) {
        // Maximum activity over s in [0, range]: only positive coefficients count.
        let maxActivity = 0;
        for (let idx = start; idx < end; idx++) {
            const c = rowCols[idx];
            const a = matrix[rowOffset + c];
            if (a <= MIN_COEFFICIENT) continue;
            const v = varIndexByCol[c];
            const br = v < nRanges ? boundRange[v] : Infinity;
            const range = br < implied[c] ? br : implied[c];
            if (range === Infinity || range > HUGE) return;
            maxActivity += a * range;
        }
        const b = matrix[rowOffset];
        let applied = false;
        for (let idx = start; idx < end && !applied; idx++) {
            const c = rowCols[idx];
            const a = matrix[rowOffset + c];
            if (!isInteger[c] || (a < MIN_COEFFICIENT && a > -MIN_COEFFICIENT)) continue;
            const v = varIndexByCol[c];
            if ((v < nRanges ? boundRange[v] : Infinity) !== 1) continue;
            const tol = 1e-9 * Math.max(1, Math.abs(b));
            if (a > 0) {
                const rest = maxActivity - a;
                // Row redundant at s_k = 0 but binding at s_k = 1.
                if (rest < b - tol && rest + a > b + tol) {
                    const d = b - rest;
                    matrix[rowOffset + c] = a - d;
                    matrix[rowOffset] = b - d;
                    applied = true;
                }
            } else {
                // Row redundant at s_k = 1: shrink |a| until it just is.
                const tightened = b - maxActivity;
                if (maxActivity > b + tol && tightened > a + tol) {
                    matrix[rowOffset + c] = tightened;
                    applied = true;
                }
            }
        }
        if (!applied) return;
        result.tightenedCoefficients++;
    }
}
