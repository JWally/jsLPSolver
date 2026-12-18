/**
 * @file src/sparse/sparse-presolve.ts
 * @description Sparse MIP Presolve, VUB/VLB Extraction, and Node-Level FBBT Domain Propagation
 *
 * Operates in exact unscaled coordinates on a compiled MIP SparseLP:
 * - Feasibility-Based Bound Tightening (FBBT) with integer rounding
 * - Binary coefficient strengthening on one-sided inequalities
 * - Fixed variable substitution, singleton row folding, and redundant row removal
 * - Dual sign-consistent column fixing (zero up/down lock elimination)
 * - Variable Upper/Lower Bound (VUB/VLB) extraction from 2-var and multi-var rows
 * - Zero-allocation queue-driven `DomainPropagator` for fast B&B node propagation
 */
import { buildSparseLPFromUnscaled, type SparseLP } from "./csc";

const FEAS_TOL = 1e-7;
const INT_ROUND_TOL = 1e-8;
const ZERO_TOL = 1e-12;

/** Mapping from presolved column indices back to the original compiled column space. */
export interface PresolveMap {
    origN: number;
    origVarNames: string[];
    reducedToOrig: Int32Array;
    /** Exact value for eliminated/fixed original variables; NaN for surviving variables. */
    fixedValues: Float64Array;
    /** Reconstruct full original variable vector `xFull[0..origN-1]` from presolved `xReduced`. */
    unmap(xReduced: Float64Array): Float64Array;
}

/**
 * Extracted Variable Upper Bounds (`x_j <= vubCoeff[j] * y_b + vubConst[j]`)
 * and Variable Lower Bounds (`x_j >= vlbCoeff[j] * y_b + vlbConst[j]`)
 * where `y_b` is a binary variable.
 */
export interface VubData {
    vubBin: Int32Array;
    vubCoeff: Float64Array;
    vubConst: Float64Array;
    vlbBin: Int32Array;
    vlbCoeff: Float64Array;
    vlbConst: Float64Array;
}

export type PresolveResult =
    | { status: "infeasible" }
    | { status: "solved"; xOrigFull: Float64Array; objMin: number }
    | { status: "ok"; lp: SparseLP; map: PresolveMap; vubs: VubData };

interface RowActivity {
    minAct: number;
    maxAct: number;
    infMinCount: number;
    infMaxCount: number;
    infMinPos: number;
    infMaxPos: number;
    maxAbsCoeff: number;
}

function computeRowActivity(
    cols: number[],
    vals: number[],
    varLb: Float64Array,
    varUb: Float64Array
): RowActivity {
    let minAct = 0;
    let maxAct = 0;
    let infMinCount = 0;
    let infMaxCount = 0;
    let infMinPos = -1;
    let infMaxPos = -1;
    let maxAbsCoeff = 0;

    for (let k = 0; k < cols.length; k++) {
        const j = cols[k];
        const a = vals[k];
        const absA = Math.abs(a);
        if (absA > maxAbsCoeff) maxAbsCoeff = absA;
        const lb = varLb[j];
        const ub = varUb[j];
        if (a > 0) {
            if (lb === -Infinity) {
                infMinCount++;
                infMinPos = k;
            } else {
                minAct += a * lb;
            }
            if (ub === Infinity) {
                infMaxCount++;
                infMaxPos = k;
            } else {
                maxAct += a * ub;
            }
        } else {
            if (ub === Infinity) {
                infMinCount++;
                infMinPos = k;
            } else {
                minAct += a * ub;
            }
            if (lb === -Infinity) {
                infMaxCount++;
                infMaxPos = k;
            } else {
                maxAct += a * lb;
            }
        }
    }

    return { minAct, maxAct, infMinCount, infMaxCount, infMinPos, infMaxPos, maxAbsCoeff };
}

function tightenVarBound(
    j: number,
    newLb: number,
    newUb: number,
    varLb: Float64Array,
    varUb: Float64Array,
    isInteger: Uint8Array,
    isBinary: Uint8Array
): "infeasible" | "changed" | "same" {
    let lb = newLb;
    let ub = newUb;
    if (isInteger[j] === 1) {
        if (lb > -Infinity && lb > varLb[j] + INT_ROUND_TOL) {
            lb = Math.ceil(lb - INT_ROUND_TOL);
        }
        if (ub < Infinity && ub < varUb[j] - INT_ROUND_TOL) {
            ub = Math.floor(ub + INT_ROUND_TOL);
        }
    }

    let changed = false;
    if (lb > varLb[j] + 1e-9 * Math.max(1, Math.abs(varLb[j]))) {
        varLb[j] = lb;
        changed = true;
    }
    if (ub < varUb[j] - 1e-9 * Math.max(1, Math.abs(varUb[j]))) {
        varUb[j] = ub;
        changed = true;
    }
    if (varLb[j] > varUb[j] + FEAS_TOL) {
        return "infeasible";
    }
    if (varLb[j] > varUb[j]) {
        varUb[j] = varLb[j];
    }
    if (isInteger[j] === 1 && varLb[j] === 0 && varUb[j] === 1) {
        isBinary[j] = 1;
    }
    return changed ? "changed" : "same";
}

/**
 * Extract Variable Upper Bounds (`x_c <= u * y_b + d`) and Variable Lower Bounds
 * from 2-variable and multi-variable rows of a SparseLP.
 */
function extractVubs(lp: SparseLP): VubData {
    const n = lp.n;
    const m = lp.m;
    const isBinary = lp.isBinary ?? new Uint8Array(n);
    const origCsrVal = lp.origCsrVal ?? lp.csrVal;
    const rowPtr = lp.rowPtr;
    const csrColIdx = lp.csrColIdx;
    const lb = lp.origLower;
    const ub = lp.origUpper;

    const vubBin = new Int32Array(n).fill(-1);
    const vubCoeff = new Float64Array(n);
    const vubConst = new Float64Array(n).fill(Infinity);
    const vlbBin = new Int32Array(n).fill(-1);
    const vlbCoeff = new Float64Array(n);
    const vlbConst = new Float64Array(n).fill(-Infinity);

    const recordVub = (c: number, b: number, u: number, d: number): void => {
        if (c === b || !Number.isFinite(u) || !Number.isFinite(d)) return;
        const tightVal = u >= 0 ? d : d + u;
        if (tightVal >= ub[c] - 1e-6) return;
        const prevTight =
            vubBin[c] === -1
                ? Infinity
                : vubCoeff[c] >= 0
                  ? vubConst[c]
                  : vubConst[c] + vubCoeff[c];
        const prevSpan = vubBin[c] === -1 ? Infinity : Math.abs(vubCoeff[c]);
        if (
            tightVal < prevTight - 1e-6 ||
            (Math.abs(tightVal - prevTight) <= 1e-6 && Math.abs(u) < prevSpan - 1e-6)
        ) {
            vubBin[c] = b;
            vubCoeff[c] = u;
            vubConst[c] = d;
        }
    };

    const recordVlb = (c: number, b: number, l: number, d: number): void => {
        if (c === b || !Number.isFinite(l) || !Number.isFinite(d)) return;
        const tightVal = l <= 0 ? d : d + l;
        if (tightVal <= lb[c] + 1e-6) return;
        const prevTight =
            vlbBin[c] === -1
                ? -Infinity
                : vlbCoeff[c] <= 0
                  ? vlbConst[c]
                  : vlbConst[c] + vlbCoeff[c];
        if (tightVal > prevTight + 1e-6) {
            vlbBin[c] = b;
            vlbCoeff[c] = l;
            vlbConst[c] = d;
        }
    };

    // Inspect one side `sum (sign * a_k) x_k <= rhs`
    const inspectSide = (start: number, end: number, sign: number, rhs: number): void => {
        const len = end - start;
        if (len < 2 || len > 64) return;

        // Fast exact 2-variable row
        if (len === 2) {
            const j0 = csrColIdx[start];
            const j1 = csrColIdx[start + 1];
            const a0 = sign * origCsrVal[start];
            const a1 = sign * origCsrVal[start + 1];
            if (isBinary[j1] === 1 && Math.abs(a0) > ZERO_TOL) {
                if (a0 > 0) recordVub(j0, j1, -a1 / a0, rhs / a0);
                else recordVlb(j0, j1, -a1 / a0, rhs / a0);
            }
            if (isBinary[j0] === 1 && Math.abs(a1) > ZERO_TOL) {
                if (a1 > 0) recordVub(j1, j0, -a0 / a1, rhs / a1);
                else recordVlb(j1, j0, -a0 / a1, rhs / a1);
            }
            return;
        }

        // Multi-variable row: find binary variables with negative coefficient (capacity switches)
        // and check if all other variables have finite lower contributions.
        let minActAll = 0;
        let infCount = 0;
        let infPos = -1;
        let binNegPos = -1;
        let binNegCount = 0;

        for (let p = start; p < end; p++) {
            const j = csrColIdx[p];
            const a = sign * origCsrVal[p];
            if (a < 0 && isBinary[j] === 1) {
                binNegCount++;
                binNegPos = p;
            }
            const contrib = a > 0 ? a * lb[j] : a * ub[j];
            if (!Number.isFinite(contrib)) {
                infCount++;
                infPos = p;
            } else {
                minActAll += contrib;
            }
        }

        if (binNegCount !== 1 || infCount > 1) return;
        const bCol = csrColIdx[binNegPos];
        const aB = sign * origCsrVal[binNegPos]; // negative
        // Remove binary's min contribution (aB * 1 = aB) from minActAll
        const minWithoutB = minActAll - aB;

        for (let p = start; p < end; p++) {
            if (p === binNegPos) continue;
            if (infCount === 1 && p !== infPos) continue;
            const cCol = csrColIdx[p];
            const aC = sign * origCsrVal[p];
            if (aC <= ZERO_TOL) continue;
            const cMinContrib = infCount === 1 ? 0 : aC * lb[cCol];
            const restMin = minWithoutB - cMinContrib;
            if (!Number.isFinite(restMin)) continue;
            // aC * x_c + aB * y_b <= rhs - restMin  =>  x_c <= (-aB / aC) * y_b + (rhs - restMin) / aC
            recordVub(cCol, bCol, -aB / aC, (rhs - restMin) / aC);
        }
    };

    for (let i = 0; i < m; i++) {
        const start = rowPtr[i];
        const end = rowPtr[i + 1];
        const rUb = ub[n + i];
        const rLb = lb[n + i];
        if (rUb < Infinity) inspectSide(start, end, 1, rUb);
        if (rLb > -Infinity) inspectSide(start, end, -1, -rLb);
    }

    return { vubBin, vubCoeff, vubConst, vlbBin, vlbCoeff, vlbConst };
}

/**
 * Run iterative sparse MIP presolve on a compiled SparseLP.
 * Returns a compacted, re-equilibrated SparseLP + unmap + extracted VUBs.
 */
export function presolveSparseMip(lp: SparseLP): PresolveResult {
    const origN = lp.n;
    const origM = lp.m;
    const origCsrVal = lp.origCsrVal ?? lp.csrVal;

    const varLb = new Float64Array(origN);
    const varUb = new Float64Array(origN);
    const origCost = new Float64Array(lp.origCost);
    const isInteger = new Uint8Array(lp.isInteger ?? new Uint8Array(origN));
    const isBinary = new Uint8Array(lp.isBinary ?? new Uint8Array(origN));
    for (let j = 0; j < origN; j++) {
        varLb[j] = lp.origLower[j];
        varUb[j] = lp.origUpper[j];
    }

    const rowLb = new Float64Array(origM);
    const rowUb = new Float64Array(origM);
    const rowActive = new Uint8Array(origM).fill(1);
    const rowCols: number[][] = new Array(origM);
    const rowVals: number[][] = new Array(origM);

    for (let i = 0; i < origM; i++) {
        rowLb[i] = lp.origLower[origN + i];
        rowUb[i] = lp.origUpper[origN + i];
        const start = lp.rowPtr[i];
        const end = lp.rowPtr[i + 1];
        const len = end - start;
        const cols = new Array<number>(len);
        const vals = new Array<number>(len);
        for (let p = 0; p < len; p++) {
            cols[p] = lp.csrColIdx[start + p];
            vals[p] = origCsrVal[start + p];
        }
        rowCols[i] = cols;
        rowVals[i] = vals;
    }

    const colActive = new Uint8Array(origN).fill(1);
    const fixedValues = new Float64Array(origN).fill(NaN);
    let objOffset = lp.objOffset ?? 0;

    // Helper: eliminate all fixed variables from all active rows
    const eliminateFixedVars = (): boolean => {
        let anyFixed = false;
        for (let j = 0; j < origN; j++) {
            if (colActive[j] === 0) continue;
            if (varLb[j] > varUb[j] + FEAS_TOL) return false;
            if (varUb[j] - varLb[j] <= 1e-10) {
                const v = isInteger[j] === 1 ? Math.round(varLb[j]) : 0.5 * (varLb[j] + varUb[j]);
                varLb[j] = v;
                varUb[j] = v;
                colActive[j] = 0;
                fixedValues[j] = v;
                objOffset += origCost[j] * v;
                anyFixed = true;
            }
        }
        if (!anyFixed) return true;

        for (let i = 0; i < origM; i++) {
            if (rowActive[i] === 0) continue;
            const cols = rowCols[i];
            const vals = rowVals[i];
            let write = 0;
            let shift = 0;
            for (let k = 0; k < cols.length; k++) {
                const j = cols[k];
                const a = vals[k];
                if (colActive[j] === 0) {
                    shift += a * fixedValues[j];
                } else if (Math.abs(a) > ZERO_TOL) {
                    cols[write] = j;
                    vals[write] = a;
                    write++;
                }
            }
            cols.length = write;
            vals.length = write;
            if (shift !== 0) {
                if (rowLb[i] > -Infinity) rowLb[i] -= shift;
                if (rowUb[i] < Infinity) rowUb[i] -= shift;
            }
        }
        return true;
    };

    const upLocked = new Uint8Array(origN);
    const downLocked = new Uint8Array(origN);

    for (let pass = 0; pass < 8; pass++) {
        let progress = false;

        if (!eliminateFixedVars()) return { status: "infeasible" };

        // Pass 1: Empty/Singleton rows + FBBT + Redundant row removal + Binary coeff strengthening
        for (let i = 0; i < origM; i++) {
            if (rowActive[i] === 0) continue;
            const cols = rowCols[i];
            const vals = rowVals[i];

            if (rowLb[i] > rowUb[i] + FEAS_TOL) return { status: "infeasible" };

            if (cols.length === 0) {
                if (0 < rowLb[i] - FEAS_TOL || 0 > rowUb[i] + FEAS_TOL) {
                    return { status: "infeasible" };
                }
                rowActive[i] = 0;
                progress = true;
                continue;
            }

            if (cols.length === 1) {
                const j = cols[0];
                const a = vals[0];
                let newLb = -Infinity;
                let newUb = Infinity;
                if (a > 0) {
                    if (rowLb[i] > -Infinity) newLb = rowLb[i] / a;
                    if (rowUb[i] < Infinity) newUb = rowUb[i] / a;
                } else {
                    if (rowUb[i] < Infinity) newLb = rowUb[i] / a;
                    if (rowLb[i] > -Infinity) newUb = rowLb[i] / a;
                }
                const st = tightenVarBound(j, newLb, newUb, varLb, varUb, isInteger, isBinary);
                if (st === "infeasible") return { status: "infeasible" };
                rowActive[i] = 0;
                progress = true;
                continue;
            }

            const act = computeRowActivity(cols, vals, varLb, varUb);

            // Check row feasibility
            if (
                act.infMinCount === 0 &&
                rowUb[i] < Infinity &&
                act.minAct > rowUb[i] + FEAS_TOL * Math.max(1, Math.abs(rowUb[i]))
            ) {
                return { status: "infeasible" };
            }
            if (
                act.infMaxCount === 0 &&
                rowLb[i] > -Infinity &&
                act.maxAct < rowLb[i] - FEAS_TOL * Math.max(1, Math.abs(rowLb[i]))
            ) {
                return { status: "infeasible" };
            }

            // Redundancy check
            if (act.infMaxCount === 0 && rowUb[i] < Infinity && act.maxAct <= rowUb[i] + 1e-9) {
                rowUb[i] = Infinity;
                progress = true;
            }
            if (act.infMinCount === 0 && rowLb[i] > -Infinity && act.minAct >= rowLb[i] - 1e-9) {
                rowLb[i] = -Infinity;
                progress = true;
            }
            if (rowLb[i] === -Infinity && rowUb[i] === Infinity) {
                rowActive[i] = 0;
                progress = true;
                continue;
            }

            // FBBT bound tightening (guard conditioning: maxAbsCoeff / |a_j| <= 1e6)
            const condLimit = 1e6;
            if (rowUb[i] < Infinity && act.infMinCount <= 1) {
                for (let k = 0; k < cols.length; k++) {
                    if (act.infMinCount === 1 && k !== act.infMinPos) continue;
                    const j = cols[k];
                    const a = vals[k];
                    if (act.maxAbsCoeff > condLimit * Math.abs(a)) continue;
                    const contrib = act.infMinCount === 1 ? 0 : a > 0 ? a * varLb[j] : a * varUb[j];
                    const restMin = act.minAct - contrib;
                    const implied = (rowUb[i] - restMin) / a;
                    const st =
                        a > 0
                            ? tightenVarBound(
                                  j,
                                  -Infinity,
                                  implied,
                                  varLb,
                                  varUb,
                                  isInteger,
                                  isBinary
                              )
                            : tightenVarBound(
                                  j,
                                  implied,
                                  Infinity,
                                  varLb,
                                  varUb,
                                  isInteger,
                                  isBinary
                              );
                    if (st === "infeasible") return { status: "infeasible" };
                    if (st === "changed") progress = true;
                }
            }
            if (rowLb[i] > -Infinity && act.infMaxCount <= 1) {
                for (let k = 0; k < cols.length; k++) {
                    if (act.infMaxCount === 1 && k !== act.infMaxPos) continue;
                    const j = cols[k];
                    const a = vals[k];
                    if (act.maxAbsCoeff > condLimit * Math.abs(a)) continue;
                    const contrib = act.infMaxCount === 1 ? 0 : a > 0 ? a * varUb[j] : a * varLb[j];
                    const restMax = act.maxAct - contrib;
                    const implied = (rowLb[i] - restMax) / a;
                    const st =
                        a > 0
                            ? tightenVarBound(
                                  j,
                                  implied,
                                  Infinity,
                                  varLb,
                                  varUb,
                                  isInteger,
                                  isBinary
                              )
                            : tightenVarBound(
                                  j,
                                  -Infinity,
                                  implied,
                                  varLb,
                                  varUb,
                                  isInteger,
                                  isBinary
                              );
                    if (st === "infeasible") return { status: "infeasible" };
                    if (st === "changed") progress = true;
                }
            }

            // Binary coefficient strengthening on one-sided inequalities
            if (cols.length <= 64) {
                if (rowLb[i] === -Infinity && rowUb[i] < Infinity && act.infMaxCount === 0) {
                    let maxA = act.maxAct;
                    let rhs = rowUb[i];
                    let strengthened = false;
                    for (let k = 0; k < cols.length; k++) {
                        const j = cols[k];
                        if (isBinary[j] !== 1 || varLb[j] === varUb[j]) continue;
                        const a = vals[k];
                        if (a > ZERO_TOL && maxA - a < rhs - 1e-7) {
                            const d = rhs - (maxA - a);
                            const na = a - d;
                            if (na >= -ZERO_TOL) {
                                vals[k] = na < ZERO_TOL ? 0 : na;
                                rhs -= d;
                                maxA -= d;
                                strengthened = true;
                            }
                        } else if (a < -ZERO_TOL && maxA + a < rhs - 1e-7) {
                            const d = rhs - (maxA + a);
                            const na = a + d;
                            if (na <= ZERO_TOL) {
                                vals[k] = na > -ZERO_TOL ? 0 : na;
                                strengthened = true;
                            }
                        }
                    }
                    if (strengthened) {
                        rowUb[i] = rhs;
                        let write = 0;
                        for (let k = 0; k < cols.length; k++) {
                            if (Math.abs(vals[k]) > ZERO_TOL) {
                                cols[write] = cols[k];
                                vals[write] = vals[k];
                                write++;
                            }
                        }
                        cols.length = write;
                        vals.length = write;
                        progress = true;
                    }
                } else if (rowUb[i] === Infinity && rowLb[i] > -Infinity && act.infMinCount === 0) {
                    let minA = act.minAct;
                    let lhs = rowLb[i];
                    let strengthened = false;
                    for (let k = 0; k < cols.length; k++) {
                        const j = cols[k];
                        if (isBinary[j] !== 1 || varLb[j] === varUb[j]) continue;
                        const a = vals[k];
                        if (a < -ZERO_TOL && minA - a > lhs + 1e-7) {
                            const d = minA - a - lhs;
                            const na = a + d;
                            if (na <= ZERO_TOL) {
                                vals[k] = na > -ZERO_TOL ? 0 : na;
                                lhs += d;
                                minA += d;
                                strengthened = true;
                            }
                        } else if (a > ZERO_TOL && minA + a > lhs + 1e-7) {
                            const d = minA + a - lhs;
                            const na = a - d;
                            if (na >= -ZERO_TOL) {
                                vals[k] = na < ZERO_TOL ? 0 : na;
                                strengthened = true;
                            }
                        }
                    }
                    if (strengthened) {
                        rowLb[i] = lhs;
                        let write = 0;
                        for (let k = 0; k < cols.length; k++) {
                            if (Math.abs(vals[k]) > ZERO_TOL) {
                                cols[write] = cols[k];
                                vals[write] = vals[k];
                                write++;
                            }
                        }
                        cols.length = write;
                        vals.length = write;
                        progress = true;
                    }
                }
            }
        }

        // Pass 2: Dual sign-consistent column fixing (zero up-locks or zero down-locks)
        upLocked.fill(0);
        downLocked.fill(0);
        for (let i = 0; i < origM; i++) {
            if (rowActive[i] === 0) continue;
            const hasUb = rowUb[i] < Infinity;
            const hasLb = rowLb[i] > -Infinity;
            const cols = rowCols[i];
            const vals = rowVals[i];
            for (let k = 0; k < cols.length; k++) {
                const j = cols[k];
                const a = vals[k];
                if (hasUb) {
                    if (a > 0) upLocked[j] = 1;
                    else downLocked[j] = 1;
                }
                if (hasLb) {
                    if (a > 0) downLocked[j] = 1;
                    else upLocked[j] = 1;
                }
            }
        }
        for (let j = 0; j < origN; j++) {
            if (colActive[j] === 0 || varLb[j] === varUb[j]) continue;
            const c = origCost[j];
            if (downLocked[j] === 0 && c >= -ZERO_TOL && varLb[j] > -Infinity) {
                varUb[j] = varLb[j];
                progress = true;
            } else if (upLocked[j] === 0 && c <= ZERO_TOL && varUb[j] < Infinity) {
                varLb[j] = varUb[j];
                progress = true;
            }
        }

        if (!progress) break;
    }

    if (!eliminateFixedVars()) return { status: "infeasible" };

    // Collect surviving columns and rows
    const origToRedCol = new Int32Array(origN).fill(-1);
    const reducedToOrigArr: number[] = [];
    const newVarNames: string[] = [];
    for (let j = 0; j < origN; j++) {
        if (colActive[j] === 1) {
            origToRedCol[j] = reducedToOrigArr.length;
            reducedToOrigArr.push(j);
            newVarNames.push(lp.varNames[j]);
        }
    }

    const activeRowIds: number[] = [];
    for (let i = 0; i < origM; i++) {
        if (rowActive[i] === 1 && rowCols[i].length > 0) {
            activeRowIds.push(i);
        }
    }

    const newN = reducedToOrigArr.length;
    const newM = activeRowIds.length;

    const map: PresolveMap = {
        origN,
        origVarNames: lp.varNames,
        reducedToOrig: Int32Array.from(reducedToOrigArr),
        fixedValues,
        unmap(xReduced: Float64Array): Float64Array {
            const full = new Float64Array(origN);
            for (let j = 0; j < origN; j++) {
                if (!Number.isNaN(fixedValues[j])) full[j] = fixedValues[j];
            }
            for (let rj = 0; rj < this.reducedToOrig.length; rj++) {
                full[this.reducedToOrig[rj]] = xReduced[rj];
            }
            return full;
        },
    };

    // If all rows eliminated or all columns fixed, solve trivially!
    if (newN === 0 || newM === 0) {
        const xReduced = new Float64Array(newN);
        let objMin = objOffset;
        for (let rj = 0; rj < newN; rj++) {
            const oj = reducedToOrigArr[rj];
            const c = origCost[oj];
            const lb = varLb[oj];
            const ub = varUb[oj];
            let x = 0;
            if (c > 0) {
                if (lb === -Infinity) {
                    // Unbounded: return ok with empty rows or let caller fallback
                    return {
                        status: "ok",
                        lp: buildSparseLPFromUnscaled({
                            n: newN,
                            m: 0,
                            isMinimization: lp.isMinimization,
                            varNames: newVarNames,
                            colPtr: new Int32Array(newN + 1),
                            rowIdx: new Int32Array(0),
                            origColVal: new Float64Array(0),
                            origCost: Float64Array.from(reducedToOrigArr, (k) => origCost[k]),
                            varLb: Float64Array.from(reducedToOrigArr, (k) => varLb[k]),
                            varUb: Float64Array.from(reducedToOrigArr, (k) => varUb[k]),
                            rowLb: new Float64Array(0),
                            rowUb: new Float64Array(0),
                            isInteger: Uint8Array.from(reducedToOrigArr, (k) => isInteger[k]),
                            isBinary: Uint8Array.from(reducedToOrigArr, (k) => isBinary[k]),
                            objOffset,
                        }),
                        map,
                        vubs: {
                            vubBin: new Int32Array(newN).fill(-1),
                            vubCoeff: new Float64Array(newN),
                            vubConst: new Float64Array(newN).fill(Infinity),
                            vlbBin: new Int32Array(newN).fill(-1),
                            vlbCoeff: new Float64Array(newN),
                            vlbConst: new Float64Array(newN).fill(-Infinity),
                        },
                    };
                }
                x = lb;
            } else if (c < 0) {
                if (ub === Infinity) {
                    return {
                        status: "ok",
                        lp: buildSparseLPFromUnscaled({
                            n: newN,
                            m: 0,
                            isMinimization: lp.isMinimization,
                            varNames: newVarNames,
                            colPtr: new Int32Array(newN + 1),
                            rowIdx: new Int32Array(0),
                            origColVal: new Float64Array(0),
                            origCost: Float64Array.from(reducedToOrigArr, (k) => origCost[k]),
                            varLb: Float64Array.from(reducedToOrigArr, (k) => varLb[k]),
                            varUb: Float64Array.from(reducedToOrigArr, (k) => varUb[k]),
                            rowLb: new Float64Array(0),
                            rowUb: new Float64Array(0),
                            isInteger: Uint8Array.from(reducedToOrigArr, (k) => isInteger[k]),
                            isBinary: Uint8Array.from(reducedToOrigArr, (k) => isBinary[k]),
                            objOffset,
                        }),
                        map,
                        vubs: {
                            vubBin: new Int32Array(newN).fill(-1),
                            vubCoeff: new Float64Array(newN),
                            vubConst: new Float64Array(newN).fill(Infinity),
                            vlbBin: new Int32Array(newN).fill(-1),
                            vlbCoeff: new Float64Array(newN),
                            vlbConst: new Float64Array(newN).fill(-Infinity),
                        },
                    };
                }
                x = ub;
            } else if (lb <= 0 && ub >= 0) {
                x = 0;
            } else {
                x = lb > -Infinity ? lb : ub;
            }
            if (isInteger[oj] === 1) x = Math.round(x);
            xReduced[rj] = x;
            objMin += c * x;
        }
        return { status: "solved", xOrigFull: map.unmap(xReduced), objMin };
    }

    // Build compacted unscaled CSC
    const colCounts = new Int32Array(newN);
    for (let ni = 0; ni < newM; ni++) {
        const cols = rowCols[activeRowIds[ni]];
        for (let k = 0; k < cols.length; k++) {
            colCounts[origToRedCol[cols[k]]]++;
        }
    }
    const colPtr = new Int32Array(newN + 1);
    for (let j = 0; j < newN; j++) {
        colPtr[j + 1] = colPtr[j] + colCounts[j];
    }
    const nnz = colPtr[newN];
    const rowIdx = new Int32Array(nnz);
    const origColVal = new Float64Array(nnz);
    const cursor = new Int32Array(colPtr);

    const newRowLb = new Float64Array(newM);
    const newRowUb = new Float64Array(newM);
    for (let ni = 0; ni < newM; ni++) {
        const oi = activeRowIds[ni];
        newRowLb[ni] = rowLb[oi];
        newRowUb[ni] = rowUb[oi];
        const cols = rowCols[oi];
        const vals = rowVals[oi];
        for (let k = 0; k < cols.length; k++) {
            const nj = origToRedCol[cols[k]];
            const pos = cursor[nj]++;
            rowIdx[pos] = ni;
            origColVal[pos] = vals[k];
        }
    }

    const newCost = new Float64Array(newN);
    const newLb = new Float64Array(newN);
    const newUb = new Float64Array(newN);
    const newInt = new Uint8Array(newN);
    const newBin = new Uint8Array(newN);
    for (let rj = 0; rj < newN; rj++) {
        const oj = reducedToOrigArr[rj];
        newCost[rj] = origCost[oj];
        newLb[rj] = varLb[oj];
        newUb[rj] = varUb[oj];
        newInt[rj] = isInteger[oj];
        newBin[rj] = isBinary[oj];
    }

    const presolvedLp = buildSparseLPFromUnscaled({
        n: newN,
        m: newM,
        isMinimization: lp.isMinimization,
        varNames: newVarNames,
        colPtr,
        rowIdx,
        origColVal,
        origCost: newCost,
        varLb: newLb,
        varUb: newUb,
        rowLb: newRowLb,
        rowUb: newRowUb,
        isInteger: newInt,
        isBinary: newBin,
        objOffset,
    });

    const vubs = extractVubs(presolvedLp);
    return { status: "ok", lp: presolvedLp, map, vubs };
}

/**
 * Fast, zero-allocation queue-driven FBBT Domain Propagator for B&B tree nodes.
 * Uses the unscaled CSR/CSC matrix of the root presolved LP to propagate bound
 * tightenings locally in microseconds.
 */
export class DomainPropagator {
    private lp: SparseLP;
    private origRowCount: number;
    private rowInQueue: Uint8Array;
    private rowQueue: Int32Array;
    private changedMark: Int32Array;
    private markId = 1;
    readonly changedCols: Int32Array;

    constructor(lp: SparseLP, origRowCount = lp.m) {
        this.lp = lp;
        this.origRowCount = Math.min(origRowCount, lp.m);
        this.rowInQueue = new Uint8Array(this.origRowCount);
        this.rowQueue = new Int32Array(this.origRowCount);
        this.changedMark = new Int32Array(lp.n);
        this.changedCols = new Int32Array(lp.n);
    }

    /**
     * Propagate bound tightenings starting from `seedCols[0..seedCount-1]` in-place
     * on `(lb, ub)`. Returns `{ infeasible, changedCount }` where `this.changedCols[0..changedCount-1]`
     * lists all columns whose bounds were strictly tightened (including any seeds that tightened others).
     */
    propagate(
        lb: Float64Array,
        ub: Float64Array,
        seedCols: Int32Array | number[],
        seedCount: number,
        maxRowInspections = 350
    ): { infeasible: boolean; changedCount: number } {
        const lp = this.lp;
        const n = lp.n;
        const m = this.origRowCount;
        const colPtr = lp.colPtr;
        const rowIdx = lp.rowIdx;
        const rowPtr = lp.rowPtr;
        const csrColIdx = lp.csrColIdx;
        const csrVal = lp.origCsrVal ?? lp.csrVal;
        const origLower = lp.origLower;
        const origUpper = lp.origUpper;
        const isInteger = lp.isInteger ?? new Uint8Array(n);

        const rowInQueue = this.rowInQueue;
        const rowQueue = this.rowQueue;
        let qHead = 0;
        let qTail = 0;

        this.markId++;
        if (this.markId >= 0x7fffffff) {
            this.changedMark.fill(0);
            this.markId = 1;
        }
        const mark = this.markId;
        let changedCount = 0;

        const enqueueColRows = (col: number): void => {
            const start = colPtr[col];
            const end = colPtr[col + 1];
            for (let k = start; k < end; k++) {
                const r = rowIdx[k];
                if (r < m && rowInQueue[r] === 0) {
                    rowInQueue[r] = 1;
                    rowQueue[qTail++] = r;
                    if (qTail === m) qTail = 0;
                }
            }
        };

        for (let s = 0; s < seedCount; s++) {
            enqueueColRows(seedCols[s]);
        }

        let inspections = 0;
        while (qHead !== qTail && inspections < maxRowInspections) {
            const r = rowQueue[qHead++];
            if (qHead === m) qHead = 0;
            rowInQueue[r] = 0;
            inspections++;

            const rLb = origLower[n + r];
            const rUb = origUpper[n + r];
            const start = rowPtr[r];
            const end = rowPtr[r + 1];
            if (end - start > 64) continue; // skip very dense rows for speed

            let minAct = 0;
            let maxAct = 0;
            let infMin = 0;
            let infMax = 0;
            let infMinPos = -1;
            let infMaxPos = -1;
            let maxAbs = 0;

            for (let p = start; p < end; p++) {
                const j = csrColIdx[p];
                const a = csrVal[p];
                const absA = Math.abs(a);
                if (absA > maxAbs) maxAbs = absA;
                const lj = lb[j];
                const uj = ub[j];
                if (a > 0) {
                    if (lj === -Infinity) {
                        infMin++;
                        infMinPos = p;
                    } else {
                        minAct += a * lj;
                    }
                    if (uj === Infinity) {
                        infMax++;
                        infMaxPos = p;
                    } else {
                        maxAct += a * uj;
                    }
                } else {
                    if (uj === Infinity) {
                        infMin++;
                        infMinPos = p;
                    } else {
                        minAct += a * uj;
                    }
                    if (lj === -Infinity) {
                        infMax++;
                        infMaxPos = p;
                    } else {
                        maxAct += a * lj;
                    }
                }
            }

            if (
                infMin === 0 &&
                rUb < Infinity &&
                minAct > rUb + FEAS_TOL * Math.max(1, Math.abs(rUb))
            ) {
                this.clearQueue(qHead, qTail);
                return { infeasible: true, changedCount };
            }
            if (
                infMax === 0 &&
                rLb > -Infinity &&
                maxAct < rLb - FEAS_TOL * Math.max(1, Math.abs(rLb))
            ) {
                this.clearQueue(qHead, qTail);
                return { infeasible: true, changedCount };
            }

            if (rUb < Infinity && infMin <= 1) {
                for (let p = start; p < end; p++) {
                    if (infMin === 1 && p !== infMinPos) continue;
                    const j = csrColIdx[p];
                    const a = csrVal[p];
                    if (maxAbs > 1e4 * Math.abs(a)) continue;
                    const contrib = infMin === 1 ? 0 : a > 0 ? a * lb[j] : a * ub[j];
                    const implied = (rUb - (minAct - contrib)) / a;
                    if (a > 0) {
                        let newU = implied;
                        if (isInteger[j] === 1) newU = Math.floor(newU + 1e-5);
                        if (newU < ub[j] - 1e-5 * Math.max(1, Math.abs(ub[j]))) {
                            if (newU < lb[j] - 1e-5) {
                                this.clearQueue(qHead, qTail);
                                return { infeasible: true, changedCount };
                            }
                            ub[j] = newU < lb[j] ? lb[j] : newU;
                            if (this.changedMark[j] !== mark) {
                                this.changedMark[j] = mark;
                                this.changedCols[changedCount++] = j;
                            }
                            enqueueColRows(j);
                        }
                    } else {
                        let newL = implied;
                        if (isInteger[j] === 1) newL = Math.ceil(newL - 1e-5);
                        if (newL > lb[j] + 1e-5 * Math.max(1, Math.abs(lb[j]))) {
                            if (newL > ub[j] + 1e-5) {
                                this.clearQueue(qHead, qTail);
                                return { infeasible: true, changedCount };
                            }
                            lb[j] = newL > ub[j] ? ub[j] : newL;
                            if (this.changedMark[j] !== mark) {
                                this.changedMark[j] = mark;
                                this.changedCols[changedCount++] = j;
                            }
                            enqueueColRows(j);
                        }
                    }
                }
            }

            if (rLb > -Infinity && infMax <= 1) {
                for (let p = start; p < end; p++) {
                    if (infMax === 1 && p !== infMaxPos) continue;
                    const j = csrColIdx[p];
                    const a = csrVal[p];
                    if (maxAbs > 1e4 * Math.abs(a)) continue;
                    const contrib = infMax === 1 ? 0 : a > 0 ? a * ub[j] : a * lb[j];
                    const implied = (rLb - (maxAct - contrib)) / a;
                    if (a > 0) {
                        let newL = implied;
                        if (isInteger[j] === 1) newL = Math.ceil(newL - 1e-5);
                        if (newL > lb[j] + 1e-5 * Math.max(1, Math.abs(lb[j]))) {
                            if (newL > ub[j] + 1e-5) {
                                this.clearQueue(qHead, qTail);
                                return { infeasible: true, changedCount };
                            }
                            lb[j] = newL > ub[j] ? ub[j] : newL;
                            if (this.changedMark[j] !== mark) {
                                this.changedMark[j] = mark;
                                this.changedCols[changedCount++] = j;
                            }
                            enqueueColRows(j);
                        }
                    } else {
                        let newU = implied;
                        if (isInteger[j] === 1) newU = Math.floor(newU + 1e-5);
                        if (newU < ub[j] - 1e-5 * Math.max(1, Math.abs(ub[j]))) {
                            if (newU < lb[j] - 1e-5) {
                                this.clearQueue(qHead, qTail);
                                return { infeasible: true, changedCount };
                            }
                            ub[j] = newU < lb[j] ? lb[j] : newU;
                            if (this.changedMark[j] !== mark) {
                                this.changedMark[j] = mark;
                                this.changedCols[changedCount++] = j;
                            }
                            enqueueColRows(j);
                        }
                    }
                }
            }
        }

        this.clearQueue(qHead, qTail);
        return { infeasible: false, changedCount };
    }

    private clearQueue(qHead: number, qTail: number): void {
        const m = this.origRowCount;
        let h = qHead;
        while (h !== qTail) {
            this.rowInQueue[this.rowQueue[h]] = 0;
            h++;
            if (h === m) h = 0;
        }
    }
}
