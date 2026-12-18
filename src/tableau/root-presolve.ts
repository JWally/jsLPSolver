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

    const runPropagationPasses = (): void => {
        for (let pass = 0; pass < MAX_PASSES; pass++) {
            let changed = false;
            for (let r = 1; r < height && result.feasible; r++) {
                if (!usable[r]) continue;
                const start = rowStart[r];
                const end = rowStart[r + 1];
                // Each call applies at most one bound (the row's data then changes).
                for (let k = 0; k < MAX_CHANGES_PER_ROW; k++) {
                    if (
                        !propagateRow(
                            tableau,
                            r,
                            rowCols,
                            start,
                            end,
                            isInteger,
                            implied,
                            result
                        ) ||
                        !result.feasible
                    ) {
                        break;
                    }
                    changed = true;
                }
            }
            if (!result.feasible || !changed) break;
        }
    };

    const runCoefficientTightening = (): void => {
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
    };

    runPropagationPasses();
    if (!result.feasible) return result;

    runCoefficientTightening();

    // Fast undo-trail CSR binary probing (Savelsbergh 1994) on sparse/medium MIPs:
    // tentatively fix each binary s_c = 0 and s_c = 1, propagate bounds, and commit
    // forced fixings or common integer bound tightenings valid on both branches.
    if (height >= 60 && height * width <= 2_000_000 && nnz > 0 && nnz <= 25_000) {
        const probeChanges = probeBinaries(
            tableau,
            rowStart,
            rowCols,
            usable,
            nnz,
            isInteger,
            implied,
            result
        );
        if (!result.feasible) return result;
        if (probeChanges > 0) {
            runPropagationPasses();
            if (!result.feasible) return result;
            runCoefficientTightening();
        }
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

const MAX_PROBE_BINARIES = 600;
const MAX_PROBE_ROW_VISITS = 25_000;
const EARLY_ABORT_VISITS = 6_000;

/**
 * Zero-allocation undo-trail binary probing over the CSR matrix of usable rows.
 * Discovers forced binary fixings (one branch infeasible) and common bound
 * tightenings implied by both s_c = 0 and s_c = 1.
 *
 * @returns Number of global bound tightenings committed.
 */
function probeBinaries(
    tableau: Tableau,
    rowStart: Int32Array,
    rowCols: Int32Array,
    usable: Uint8Array,
    nnz: number,
    isInteger: Uint8Array,
    implied: Float64Array,
    result: RootPresolveResult
): number {
    const width = tableau.width;
    const height = tableau.height;
    const matrix = tableau.matrix;
    const varIndexByCol = tableau.varIndexByCol;
    const boundRange = tableau.boundRange;
    const nRanges = boundRange.length;

    // Collect binary columns and initialize stored-variable bounds [lb, ub].
    const lb = new Float64Array(width);
    const ub = new Float64Array(width);
    const binaryCols: number[] = [];
    for (let c = 1; c < width; c++) {
        const v = varIndexByCol[c];
        const br = v < nRanges ? boundRange[v] : Infinity;
        const hi = br < implied[c] ? br : implied[c];
        lb[c] = 0;
        ub[c] = hi;
        if (isInteger[c] && hi === 1) {
            binaryCols.push(c);
        }
    }
    if (binaryCols.length < 2 || binaryCols.length > MAX_PROBE_BINARIES) {
        return 0;
    }

    // Build compact CSC index (colStart, colRows) for usable rows so propagation
    // only wakes rows touching a tightened column.
    const colCounts = new Int32Array(width);
    for (let r = 1; r < height; r++) {
        if (!usable[r]) continue;
        const start = rowStart[r];
        const end = rowStart[r + 1];
        for (let idx = start; idx < end; idx++) {
            colCounts[rowCols[idx]]++;
        }
    }
    const colStart = new Int32Array(width + 1);
    for (let c = 1; c < width; c++) {
        colStart[c + 1] = colStart[c] + colCounts[c];
    }
    const colRows = new Int32Array(nnz);
    const cursor = colStart.slice();
    for (let r = 1; r < height; r++) {
        if (!usable[r]) continue;
        const start = rowStart[r];
        const end = rowStart[r + 1];
        for (let idx = start; idx < end; idx++) {
            const c = rowCols[idx];
            colRows[cursor[c]++] = r;
        }
    }

    // Reusable propagation ring buffer & undo-trail buffers (zero per-probe allocation).
    const qCap = height + 2;
    const queue = new Int32Array(qCap);
    const inQueue = new Uint8Array(height);
    const trailCap = width * 8 + 32;
    const trailCol = new Int32Array(trailCap);
    const trailIsLb = new Uint8Array(trailCap);
    const trailOld = new Float64Array(trailCap);
    let trailLen = 0;

    // Stamp arrays to record bounds touched during s_c = 0 for O(touched) intersection.
    const stamp0 = new Int32Array(width);
    const lb0Snap = new Float64Array(width);
    const ub0Snap = new Float64Array(width);
    const touched0 = new Int32Array(width);
    let touched0Len = 0;
    let probeStamp = 0;

    const committedLb = new Float64Array(width);
    const committedUb = new Float64Array(ub);
    let rowVisits = 0;
    let trailOverflow = false;

    const pushLb = (c: number, newVal: number, recordTrail: boolean): void => {
        if (recordTrail) {
            if (trailLen >= trailCap) {
                trailOverflow = true;
                return;
            }
            trailCol[trailLen] = c;
            trailIsLb[trailLen] = 1;
            trailOld[trailLen] = lb[c];
            trailLen++;
        } else {
            committedLb[c] = newVal;
        }
        lb[c] = newVal;
    };

    const pushUb = (c: number, newVal: number, recordTrail: boolean): void => {
        if (recordTrail) {
            if (trailLen >= trailCap) {
                trailOverflow = true;
                return;
            }
            trailCol[trailLen] = c;
            trailIsLb[trailLen] = 0;
            trailOld[trailLen] = ub[c];
            trailLen++;
        } else {
            committedUb[c] = newVal;
        }
        ub[c] = newVal;
    };

    const unwindTrail = (mark: number): void => {
        while (trailLen > mark) {
            trailLen--;
            const c = trailCol[trailLen];
            if (trailIsLb[trailLen]) lb[c] = trailOld[trailLen];
            else ub[c] = trailOld[trailLen];
        }
    };

    const propagateFrom = (seedCol: number, recordTrail: boolean): boolean => {
        let qHead = 0;
        let qTail = 0;
        const enqueue = (r: number): void => {
            if (!inQueue[r]) {
                inQueue[r] = 1;
                queue[qTail] = r;
                qTail++;
                if (qTail === qCap) qTail = 0;
            }
        };
        const cStart = colStart[seedCol];
        const cEnd = colStart[seedCol + 1];
        for (let i = cStart; i < cEnd; i++) {
            enqueue(colRows[i]);
        }
        let feasible = true;
        while (qHead !== qTail) {
            const r = queue[qHead];
            qHead++;
            if (qHead === qCap) qHead = 0;
            inQueue[r] = 0;
            rowVisits++;
            if (rowVisits > MAX_PROBE_ROW_VISITS) break;

            const rowOffset = r * width;
            const rhs = matrix[rowOffset];
            const start = rowStart[r];
            const end = rowStart[r + 1];

            let minAct = 0;
            let infCnt = 0;
            for (let idx = start; idx < end; idx++) {
                const c = rowCols[idx];
                const a = matrix[rowOffset + c];
                if (a < MIN_COEFFICIENT && a > -MIN_COEFFICIENT) continue;
                const b = a > 0 ? lb[c] : ub[c];
                if (b === Infinity || b > HUGE) {
                    infCnt++;
                    if (infCnt > 1) break;
                } else {
                    minAct += a * b;
                }
            }
            if (infCnt > 1) continue;
            if (infCnt === 0 && minAct > rhs + 1e-7 * Math.max(1, Math.abs(rhs))) {
                feasible = false;
                break;
            }

            for (let idx = start; idx < end; idx++) {
                const c = rowCols[idx];
                const a = matrix[rowOffset + c];
                if (a < MIN_COEFFICIENT && a > -MIN_COEFFICIENT) continue;
                const ownInf = a < 0 && (ub[c] === Infinity || ub[c] > HUGE);
                if (infCnt - (ownInf ? 1 : 0) > 0) continue;
                const rest = minAct - (ownInf ? 0 : a * (a > 0 ? lb[c] : ub[c]));
                const slack = rhs - rest;
                if (a > 0) {
                    let nu = slack / a;
                    if (isInteger[c]) nu = Math.floor(nu + 1e-7);
                    if (nu < ub[c] - MIN_IMPROVEMENT * Math.max(1, Math.abs(nu))) {
                        if (nu < lb[c] - 1e-7) {
                            feasible = false;
                            break;
                        }
                        pushUb(c, Math.max(lb[c], nu), recordTrail);
                        const ncStart = colStart[c];
                        const ncEnd = colStart[c + 1];
                        for (let j = ncStart; j < ncEnd; j++) {
                            enqueue(colRows[j]);
                        }
                    }
                } else {
                    let nl = slack / a;
                    if (isInteger[c]) nl = Math.ceil(nl - 1e-7);
                    if (nl > lb[c] + MIN_IMPROVEMENT * Math.max(1, Math.abs(nl))) {
                        if (nl > ub[c] + 1e-7) {
                            feasible = false;
                            break;
                        }
                        pushLb(c, Math.min(ub[c], nl), recordTrail);
                        const ncStart = colStart[c];
                        const ncEnd = colStart[c + 1];
                        for (let j = ncStart; j < ncEnd; j++) {
                            enqueue(colRows[j]);
                        }
                    }
                }
            }
            if (!feasible) break;
        }
        // Clear any leftover queue flags on early break.
        while (qHead !== qTail) {
            inQueue[queue[qHead]] = 0;
            qHead++;
            if (qHead === qCap) qHead = 0;
        }
        return feasible;
    };

    let changes = 0;
    const commonCols: number[] = [];
    const commonIsLb: number[] = [];
    const commonVal: number[] = [];

    for (let bi = 0; bi < binaryCols.length; bi++) {
        if (rowVisits > MAX_PROBE_ROW_VISITS) break;
        if (changes === 0 && bi >= 48 && rowVisits > EARLY_ABORT_VISITS) break;
        const c = binaryCols[bi];
        if (ub[c] - lb[c] < 0.5) continue; // already fixed during probing

        // Probe branch 0: s_c = 0
        trailOverflow = false;
        const mark0 = trailLen;
        pushUb(c, 0, true);
        const ok0 = propagateFrom(c, true);
        if (rowVisits > MAX_PROBE_ROW_VISITS || trailOverflow) {
            unwindTrail(mark0);
            if (rowVisits > MAX_PROBE_ROW_VISITS) break;
            continue;
        }

        // Snapshot columns tightened on branch 0 before unwinding.
        probeStamp++;
        touched0Len = 0;
        if (ok0) {
            for (let t = mark0; t < trailLen; t++) {
                const j = trailCol[t];
                if (j === c || stamp0[j] === probeStamp) continue;
                stamp0[j] = probeStamp;
                lb0Snap[j] = lb[j];
                ub0Snap[j] = ub[j];
                touched0[touched0Len++] = j;
            }
        }
        unwindTrail(mark0);

        // Probe branch 1: s_c = 1
        trailOverflow = false;
        const mark1 = trailLen;
        pushLb(c, 1, true);
        const ok1 = propagateFrom(c, true);
        if (rowVisits > MAX_PROBE_ROW_VISITS || trailOverflow) {
            unwindTrail(mark1);
            if (rowVisits > MAX_PROBE_ROW_VISITS) break;
            continue;
        }

        if (!ok0 && !ok1) {
            unwindTrail(mark1);
            result.feasible = false;
            return changes;
        }

        if (!ok0) {
            unwindTrail(mark1);
            lb[c] = 1;
            committedLb[c] = 1;
            changes++;
            if (!propagateFrom(c, false)) {
                result.feasible = false;
                return changes;
            }
            continue;
        }
        if (!ok1) {
            unwindTrail(mark1);
            ub[c] = 0;
            committedUb[c] = 0;
            changes++;
            if (!propagateFrom(c, false)) {
                result.feasible = false;
                return changes;
            }
            continue;
        }

        // Both branches feasible: collect common tightenings valid on both sides.
        commonCols.length = 0;
        commonIsLb.length = 0;
        commonVal.length = 0;
        for (let k = 0; k < touched0Len; k++) {
            const j = touched0[k];
            const cLb = lb0Snap[j] < lb[j] ? lb0Snap[j] : lb[j];
            const cUb = ub0Snap[j] > ub[j] ? ub0Snap[j] : ub[j];
            if (cLb > committedLb[j] + MIN_IMPROVEMENT * Math.max(1, Math.abs(cLb))) {
                commonCols.push(j);
                commonIsLb.push(1);
                commonVal.push(cLb);
            }
            if (cUb < committedUb[j] - MIN_IMPROVEMENT * Math.max(1, Math.abs(cUb))) {
                commonCols.push(j);
                commonIsLb.push(0);
                commonVal.push(cUb);
            }
        }
        unwindTrail(mark1);

        for (let k = 0; k < commonCols.length; k++) {
            const j = commonCols[k];
            const val = commonVal[k];
            if (commonIsLb[k]) {
                if (val > lb[j] + MIN_IMPROVEMENT * Math.max(1, Math.abs(val))) {
                    lb[j] = Math.min(ub[j], val);
                    committedLb[j] = lb[j];
                    changes++;
                    if (!propagateFrom(j, false)) {
                        result.feasible = false;
                        return changes;
                    }
                }
            } else if (val < ub[j] - MIN_IMPROVEMENT * Math.max(1, Math.abs(val))) {
                ub[j] = Math.max(lb[j], val);
                committedUb[j] = ub[j];
                changes++;
                if (!propagateFrom(j, false)) {
                    result.feasible = false;
                    return changes;
                }
            }
        }
    }

    if (changes === 0) return 0;

    // Commit discovered integer bounds back to the tableau. Only trigger a
    // second presolve/coefficient-tightening pass when integer bounds moved
    // (avoiding basis perturbation when only continuous bounds were implied).
    let intApplied = 0;
    for (let c = 1; c < width; c++) {
        const v = varIndexByCol[c];
        const origRange = v < nRanges ? boundRange[v] : Infinity;
        if (!isInteger[c]) {
            continue;
        }
        const raiseLower = lb[c] > MIN_IMPROVEMENT * Math.max(1, Math.abs(lb[c]));
        const cutUpper = ub[c] < origRange - MIN_IMPROVEMENT * Math.max(1, Math.abs(ub[c]));
        if (!raiseLower && !cutUpper) continue;
        if (lb[c] > ub[c] + 1e-7) {
            result.feasible = false;
            return intApplied;
        }
        const sign = tableau.boundSign[v] ?? 1;
        const offset = tableau.boundOffset[v] ?? 0;
        let curLb = lowerBoundOf(tableau, v);
        let curUb = upperBoundOf(tableau, v);
        const newLo = raiseLower ? lb[c] : 0;
        const newHi = cutUpper ? ub[c] : origRange;
        if (sign === 1) {
            curLb = Math.max(curLb, offset + newLo);
            curUb = Math.min(curUb, offset + newHi);
        } else {
            curLb = Math.max(curLb, offset - newHi);
            curUb = Math.min(curUb, offset - newLo);
        }
        if (!setVariableBounds(tableau, v, curLb, Math.max(curLb, curUb))) {
            result.feasible = false;
            return intApplied;
        }
        result.tightenedBounds++;
        intApplied++;
    }
    return intApplied;
}
