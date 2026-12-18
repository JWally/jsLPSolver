/**
 * @file src/sparse/sparse-cuts.ts
 * @description Sparse Root & Tree Cut Separator (GMI, c-MIR with VUB/2-row aggregation,
 * Lifted 0-1 Knapsack Cover Cuts, and orthogonality-filtered cut pool selection).
 *
 * All cuts are derived in exact unscaled coordinates, conservatively relaxed for
 * tiny floating-point coefficients, normalized to unit Euclidean norm, and verified
 * for violation and dynamism before admission.
 */
import type { SparseCutRow, SparseLP } from "./csc";
import {
    VAR_AT_LOWER,
    VAR_AT_UPPER,
    VAR_FIXED,
    VAR_FREE_ZERO,
    type SparseSimplexSession,
} from "./revised-simplex";
import type { VubData } from "./sparse-presolve";

const ZERO_TOL = 1e-12;
const MAX_DYNAMISM = 1e6;
const MIN_EFFICACY = 1e-4;
const RHS_SAFETY = 1e-8;

interface CandidateCut extends SparseCutRow {
    efficacy: number;
    normVals: Float64Array; // same as vals (unit norm)
}

export interface SeparateCutsOptions {
    origRowCount: number;
    maxCuts?: number;
    maxCosine?: number;
    enableTwoRowMir?: boolean;
}

/**
 * Reusable sparse accumulator for building, safely relaxing, normalizing, and
 * scoring candidate cuts with minimal heap allocation.
 */
class CutBuilder {
    readonly n: number;
    private acc: Float64Array;
    private touched: Int32Array;
    private mark: Int32Array;
    private markId = 1;
    private count = 0;

    constructor(n: number) {
        this.n = n;
        this.acc = new Float64Array(n);
        this.touched = new Int32Array(n);
        this.mark = new Int32Array(n);
    }

    reset(): void {
        for (let k = 0; k < this.count; k++) {
            this.acc[this.touched[k]] = 0;
        }
        this.count = 0;
        this.markId++;
        if (this.markId >= 0x7fffffff) {
            this.mark.fill(0);
            this.markId = 1;
        }
    }

    add(col: number, val: number): void {
        if (val === 0) return;
        if (this.mark[col] !== this.markId) {
            this.mark[col] = this.markId;
            this.touched[this.count++] = col;
            this.acc[col] = val;
        } else {
            this.acc[col] += val;
        }
    }

    /**
     * Finalize `sum acc[j] * x_j <= rawRhs` into a normalized, safely relaxed CandidateCut.
     * Always clears the accumulator before returning.
     */
    finalize(
        rawRhs: number,
        xOrig: Float64Array,
        lb: Float64Array,
        ub: Float64Array,
        maxNnz: number
    ): CandidateCut | null {
        const cnt = this.count;
        if (cnt === 0 || !Number.isFinite(rawRhs)) {
            this.reset();
            return null;
        }

        let maxAbs = 0;
        for (let k = 0; k < cnt; k++) {
            const v = Math.abs(this.acc[this.touched[k]]);
            if (!Number.isFinite(v)) {
                this.reset();
                return null;
            }
            if (v > maxAbs) maxAbs = v;
        }
        if (maxAbs <= 1e-10) {
            this.reset();
            return null;
        }

        const dropTol = Math.max(1e-9, maxAbs * 1e-8);
        let rhs = rawRhs;
        let nnz = 0;
        let minAbs = Infinity;
        let norm2Sq = 0;

        for (let k = 0; k < cnt; k++) {
            const j = this.touched[k];
            const a = this.acc[j];
            const absA = Math.abs(a);
            if (absA < dropTol) {
                // Safe bound-based relaxation instead of blindly dropping tiny terms
                if (a > 0) {
                    if (lb[j] === -Infinity) {
                        this.reset();
                        return null;
                    }
                    rhs -= a * lb[j];
                } else if (a < 0) {
                    if (ub[j] === Infinity) {
                        this.reset();
                        return null;
                    }
                    rhs -= a * ub[j];
                }
                this.acc[j] = 0;
                continue;
            }
            if (absA < minAbs) minAbs = absA;
            norm2Sq += a * a;
            nnz++;
        }

        if (nnz === 0 || nnz > maxNnz || maxAbs / minAbs > MAX_DYNAMISM || !Number.isFinite(rhs)) {
            this.reset();
            return null;
        }

        const norm2 = Math.sqrt(norm2Sq);
        if (norm2 <= 1e-12 || !Number.isFinite(norm2)) {
            this.reset();
            return null;
        }
        const invNorm = 1 / norm2;
        const normRhs = rhs * invNorm + RHS_SAFETY * Math.max(1, Math.abs(rhs * invNorm));

        // Compute actual violation at xOrig
        let lhs = 0;
        for (let k = 0; k < cnt; k++) {
            const j = this.touched[k];
            const a = this.acc[j];
            if (a !== 0) {
                lhs += a * invNorm * xOrig[j];
            }
        }
        const efficacy = lhs - normRhs;
        if (efficacy < MIN_EFFICACY || !Number.isFinite(efficacy)) {
            this.reset();
            return null;
        }

        const cols = new Int32Array(nnz);
        const vals = new Float64Array(nnz);
        let pos = 0;
        for (let k = 0; k < cnt; k++) {
            const j = this.touched[k];
            const a = this.acc[j];
            if (a !== 0) {
                cols[pos] = j;
                vals[pos] = a * invNorm;
                pos++;
                this.acc[j] = 0;
            }
        }
        this.count = 0;
        this.markId++;
        if (this.markId >= 0x7fffffff) {
            this.mark.fill(0);
            this.markId = 1;
        }

        // Sort by column index for fast sparse cosine similarity
        if (nnz > 1) {
            sortSparsePairs(cols, vals);
        }

        return { cols, vals, normVals: vals, rhs: normRhs, efficacy };
    }
}

function sortSparsePairs(cols: Int32Array, vals: Float64Array): void {
    const len = cols.length;
    for (let i = 1; i < len; i++) {
        const c = cols[i];
        const v = vals[i];
        let j = i - 1;
        while (j >= 0 && cols[j] > c) {
            cols[j + 1] = cols[j];
            vals[j + 1] = vals[j];
            j--;
        }
        cols[j + 1] = c;
        vals[j + 1] = v;
    }
}

function sparseCosine(a: CandidateCut, b: CandidateCut): number {
    const ac = a.cols;
    const av = a.normVals;
    const bc = b.cols;
    const bv = b.normVals;
    let i = 0;
    let j = 0;
    let dot = 0;
    while (i < ac.length && j < bc.length) {
        const ca = ac[i];
        const cb = bc[j];
        if (ca === cb) {
            dot += av[i] * bv[j];
            i++;
            j++;
        } else if (ca < cb) {
            i++;
        } else {
            j++;
        }
    }
    return Math.abs(dot);
}

/** Detect which original rows have guaranteed integer slack values. */
function detectIntegralSlackRows(lp: SparseLP, origRowCount: number): Uint8Array {
    const isInt = lp.isInteger ?? new Uint8Array(lp.n);
    const origCsr = lp.origCsrVal ?? lp.csrVal;
    const flags = new Uint8Array(origRowCount);
    const n = lp.n;
    for (let r = 0; r < origRowCount; r++) {
        const lb = lp.origLower[n + r];
        const ub = lp.origUpper[n + r];
        if (lb > -Infinity && Math.abs(lb - Math.round(lb)) > 1e-8) continue;
        if (ub < Infinity && Math.abs(ub - Math.round(ub)) > 1e-8) continue;
        const start = lp.rowPtr[r];
        const end = lp.rowPtr[r + 1];
        let ok = true;
        for (let p = start; p < end; p++) {
            const j = lp.csrColIdx[p];
            if (isInt[j] !== 1) {
                ok = false;
                break;
            }
            const a = origCsr[p];
            if (Math.abs(a - Math.round(a)) > 1e-8) {
                ok = false;
                break;
            }
        }
        if (ok) flags[r] = 1;
    }
    return flags;
}

/**
 * Generate Gomory Mixed-Integer (GMI) cuts directly from fractional integer rows
 * of the current sparse simplex basis.
 */
function generateGmiCuts(
    session: SparseSimplexSession,
    xOrig: Float64Array,
    origRowCount: number,
    builder: CutBuilder,
    maxNnz: number,
    out: CandidateCut[]
): void {
    const lp = session.lp;
    const n = lp.n;
    const m = lp.m;
    const isInt = lp.isInteger;
    if (!isInt) return;

    const origCsrVal = lp.origCsrVal ?? lp.csrVal;
    const rowPtr = lp.rowPtr;
    const csrColIdx = lp.csrColIdx;
    const basicVars = session.basicVars;
    const varStatus = session.varStatus;
    const xBasic = session.xBasic;
    const lb = lp.origLower;
    const ub = lp.origUpper;

    const intSlackRows = detectIntegralSlackRows(lp, origRowCount);

    // Collect fractional integer basic rows and rank by fractionality
    const fracRows: Array<{ row: number; basicVar: number; f0: number; score: number }> = [];
    for (let i = 0; i < m; i++) {
        const bv = basicVars[i];
        if (bv >= n || isInt[bv] !== 1) continue;
        const xv = xBasic[i] * lp.colScale[bv];
        const f0 = xv - Math.floor(xv);
        if (f0 < 0.015 || f0 > 0.985) continue;
        fracRows.push({ row: i, basicVar: bv, f0, score: Math.min(f0, 1 - f0) });
    }
    fracRows.sort((a, b) => b.score - a.score);

    const limit = Math.min(fracRows.length, 60);
    for (let idx = 0; idx < limit; idx++) {
        const { row, basicVar, f0 } = fracRows[idx];
        const tab = session.getTableauRow(row);
        if (!tab || tab.nnz === 0) continue;

        const bvScale = lp.colScale[basicVar];
        const invF0 = 1 / f0;
        const inv1mF0 = 1 / (1 - f0);
        let rhs = -1;
        let valid = true;

        for (let k = 0; k < tab.nnz; k++) {
            const j = tab.indices[k];
            const st = varStatus[j];
            if (st === VAR_FIXED) continue;
            const rawAlpha = tab.values[k];
            if (st === VAR_FREE_ZERO) {
                if (Math.abs(rawAlpha) > 1e-10) {
                    valid = false;
                    break;
                }
                continue;
            }

            let aUnscaled: number;
            let isIntJ: boolean;
            if (j < n) {
                aUnscaled = (rawAlpha * bvScale) / lp.colScale[j];
                isIntJ = isInt[j] === 1;
            } else {
                const r = j - n;
                aUnscaled = rawAlpha * bvScale * lp.rowScale[r];
                isIntJ = r < origRowCount && intSlackRows[r] === 1;
            }
            if (Math.abs(aUnscaled) <= ZERO_TOL) continue;

            const g = st === VAR_AT_LOWER ? aUnscaled : -aUnscaled;
            let pi: number;
            if (isIntJ) {
                const fj = g - Math.floor(g);
                pi = fj <= f0 ? fj * invF0 : (1 - fj) * inv1mF0;
            } else {
                pi = g >= 0 ? g * invF0 : -g * inv1mF0;
            }
            if (pi <= ZERO_TOL) continue;

            if (j < n) {
                if (st === VAR_AT_LOWER) {
                    const lj = lb[j];
                    if (lj === -Infinity) {
                        valid = false;
                        break;
                    }
                    builder.add(j, -pi);
                    rhs -= pi * lj;
                } else {
                    const uj = ub[j];
                    if (uj === Infinity) {
                        valid = false;
                        break;
                    }
                    builder.add(j, pi);
                    rhs += pi * uj;
                }
            } else {
                const r = j - n;
                const rStart = rowPtr[r];
                const rEnd = rowPtr[r + 1];
                if (st === VAR_AT_LOWER) {
                    const rLb = lb[j];
                    if (rLb === -Infinity) {
                        valid = false;
                        break;
                    }
                    for (let p = rStart; p < rEnd; p++) {
                        builder.add(csrColIdx[p], -pi * origCsrVal[p]);
                    }
                    rhs -= pi * rLb;
                } else {
                    const rUb = ub[j];
                    if (rUb === Infinity) {
                        valid = false;
                        break;
                    }
                    for (let p = rStart; p < rEnd; p++) {
                        builder.add(csrColIdx[p], pi * origCsrVal[p]);
                    }
                    rhs += pi * rUb;
                }
            }
        }

        if (!valid) {
            builder.reset();
            continue;
        }
        const cut = builder.finalize(rhs, xOrig, lb, ub, maxNnz);
        if (cut) out.push(cut);
    }
}

/**
 * Core c-MIR separator on a single base inequality `sum_k baseVals[k] * x[baseCols[k]] <= baseRhs`
 * with automatic VUB/VLB substitution for continuous variables and integer complementation.
 */
// eslint-disable-next-line max-params
function separateCmirOnInequality(
    baseCols: number[],
    baseVals: number[],
    baseRhs: number,
    lp: SparseLP,
    vubs: VubData,
    xOrig: Float64Array,
    builder: CutBuilder,
    maxNnz: number
): CandidateCut | null {
    const isInt = lp.isInteger;
    if (!isInt) return null;
    const lb = lp.origLower;
    const ub = lp.origUpper;

    // Step 1: Merge integer terms (including from VUB substitutions) & collect continuous slacks
    // Map col -> coeff for integer variables in the substituted inequality
    const intCols: number[] = [];
    const intCoeffs: number[] = [];
    const intPos = new Map<number, number>();
    const addInt = (col: number, val: number): void => {
        if (Math.abs(val) <= ZERO_TOL) return;
        const pos = intPos.get(col);
        if (pos === undefined) {
            intPos.set(col, intCols.length);
            intCols.push(col);
            intCoeffs.push(val);
        } else {
            intCoeffs[pos] += val;
        }
    };

    // Continuous nonnegative slack terms `gamma * s >= 0` with `gamma < 0`
    // Represented as `s = x_c - lb[c]` (type 0), `s = ub[c] - x_c` (type 1),
    // or `s = vubCoeff * y_b + vubConst - x_c` (type 2), or `s = x_c - (vlbCoeff * y_b + vlbConst)` (type 3)
    const contCols: number[] = [];
    const contGamma: number[] = []; // always < 0
    const contType: number[] = [];
    const contBin: number[] = [];
    const contVubC: number[] = [];
    const contVubD: number[] = [];

    let rhs = baseRhs;

    for (let k = 0; k < baseCols.length; k++) {
        const j = baseCols[k];
        const a = baseVals[k];
        if (Math.abs(a) <= ZERO_TOL) continue;

        if (isInt[j] === 1) {
            addInt(j, a);
            continue;
        }

        // Continuous variable j
        const lj = lb[j];
        const uj = ub[j];
        const xj = xOrig[j];
        const vb = vubs.vubBin[j];
        const vlbB = vubs.vlbBin[j];

        if (a < 0) {
            // Negative coeff on continuous var: prefer VUB substitution if x_j is closer to VUB than lb
            const vubVal = vb !== -1 ? vubs.vubCoeff[j] * xOrig[vb] + vubs.vubConst[j] : Infinity;
            const distVub = vb !== -1 ? Math.max(0, vubVal - xj) : Infinity;
            const distLb = lj > -Infinity ? Math.max(0, xj - lj) : Infinity;
            const distUb = uj < Infinity ? Math.max(0, uj - xj) : Infinity;

            if (vb !== -1 && distVub <= distLb && distVub <= distUb) {
                // Relax x_j <= u * y_b + d  =>  a * x_j >= a * u * y_b + a * d (slack drops because -a > 0!)
                addInt(vb, a * vubs.vubCoeff[j]);
                rhs -= a * vubs.vubConst[j];
            } else if (uj < Infinity && distUb < distLb) {
                // Relax x_j <= uj => a * x_j >= a * uj
                rhs -= a * uj;
            } else if (lj > -Infinity) {
                // Shift s = x_j - lj >= 0 with negative coeff a < 0
                rhs -= a * lj;
                contCols.push(j);
                contGamma.push(a);
                contType.push(0);
                contBin.push(-1);
                contVubC.push(0);
                contVubD.push(lj);
            } else {
                return null; // unbounded continuous variable with negative coeff
            }
        } else {
            // Positive coeff a > 0 on continuous var:
            // Option A: shift to VLB or lb => +a * s drops in MIR (zero penalty!)
            // Option B: complement to VUB => a*x_j = a*(u*y_b + d) - a*s_vub (useful when x_j near VUB!)
            const vubVal = vb !== -1 ? vubs.vubCoeff[j] * xOrig[vb] + vubs.vubConst[j] : Infinity;
            const vlbVal =
                vlbB !== -1 ? vubs.vlbCoeff[j] * xOrig[vlbB] + vubs.vlbConst[j] : -Infinity;
            const distVub = vb !== -1 ? Math.max(0, vubVal - xj) : Infinity;
            const distVlb = vlbB !== -1 ? Math.max(0, xj - vlbVal) : Infinity;
            const distLb = lj > -Infinity ? Math.max(0, xj - lj) : Infinity;

            if (vb !== -1 && distVub < distLb * 0.5 && xOrig[vb] > 1e-4 && xOrig[vb] < 1 - 1e-4) {
                // Flow-cover complementation: x_j = u*y_b + d - s_j
                addInt(vb, a * vubs.vubCoeff[j]);
                rhs -= a * vubs.vubConst[j];
                contCols.push(j);
                contGamma.push(-a);
                contType.push(2);
                contBin.push(vb);
                contVubC.push(vubs.vubCoeff[j]);
                contVubD.push(vubs.vubConst[j]);
            } else if (vlbB !== -1 && distVlb < distLb) {
                addInt(vlbB, a * vubs.vlbCoeff[j]);
                rhs -= a * vubs.vlbConst[j];
            } else if (lj > -Infinity) {
                // Relax x_j >= lj => a * x_j >= a * lj
                rhs -= a * lj;
            } else if (uj < Infinity) {
                // Complement s = uj - x_j >= 0 with coeff -a < 0
                rhs -= a * uj;
                contCols.push(j);
                contGamma.push(-a);
                contType.push(1);
                contBin.push(-1);
                contVubC.push(0);
                contVubD.push(uj);
            } else {
                return null;
            }
        }
    }

    if (intCols.length === 0) return null;

    // Step 2: Complement integer variables to nonnegative z_k >= 0
    const comp = new Uint8Array(intCols.length);
    const zCoeff = new Float64Array(intCols.length);
    const zVal = new Float64Array(intCols.length);
    let activeIntCount = 0;

    for (let k = 0; k < intCols.length; k++) {
        const j = intCols[k];
        const a = intCoeffs[k];
        if (Math.abs(a) <= ZERO_TOL) continue;
        const lj = lb[j];
        const uj = ub[j];
        const xj = xOrig[j];

        if (lj > -Infinity && uj < Infinity) {
            if (xj - lj <= uj - xj) {
                comp[k] = 0;
                zCoeff[k] = a;
                zVal[k] = xj - lj;
                rhs -= a * lj;
            } else {
                comp[k] = 1;
                zCoeff[k] = -a;
                zVal[k] = uj - xj;
                rhs -= a * uj;
            }
        } else if (lj > -Infinity) {
            comp[k] = 0;
            zCoeff[k] = a;
            zVal[k] = xj - lj;
            rhs -= a * lj;
        } else if (uj < Infinity) {
            comp[k] = 1;
            zCoeff[k] = -a;
            zVal[k] = uj - xj;
            rhs -= a * uj;
        } else {
            return null;
        }
        activeIntCount++;
    }
    if (activeIntCount === 0) return null;

    // Step 3: Collect candidate scaling divisors `delta > 0`
    const deltas: number[] = [];
    const seenDelta = new Set<number>();
    const pushDelta = (d: number): void => {
        if (d <= 1e-6 || !Number.isFinite(d)) return;
        const key = Math.round(d * 1e5);
        if (!seenDelta.has(key)) {
            seenDelta.add(key);
            deltas.push(d);
        }
    };

    // Prioritize |zCoeff| of fractional/interior integer variables
    for (let k = 0; k < intCols.length && deltas.length < 8; k++) {
        const a = Math.abs(zCoeff[k]);
        if (a > 1e-6 && zVal[k] > 0.01) {
            pushDelta(a);
        }
    }
    pushDelta(1);
    for (let k = 0; k < intCols.length && deltas.length < 8; k++) {
        const a = Math.abs(zCoeff[k]);
        if (a > 1e-6) pushDelta(a);
    }

    // Step 4: Try each divisor and keep the most efficacious valid MIR cut
    let bestCut: CandidateCut | null = null;

    for (let dIdx = 0; dIdx < deltas.length; dIdx++) {
        const delta = deltas[dIdx];
        const invDelta = 1 / delta;
        const beta = rhs * invDelta;
        if (!Number.isFinite(beta) || Math.abs(beta) > 1e12) continue;
        const flB = Math.floor(beta);
        const f = beta - flB;
        if (f < 1e-3 || f > 1 - 1e-3) continue;

        const inv1mF = 1 / (1 - f);
        let cutRhs = flB;

        // Integer terms: pi_k * z_k
        for (let k = 0; k < intCols.length; k++) {
            const a = zCoeff[k];
            if (Math.abs(a) <= ZERO_TOL) continue;
            const alpha = a * invDelta;
            const flA = Math.floor(alpha);
            const fj = alpha - flA;
            const pi = fj > f ? flA + (fj - f) * inv1mF : flA;
            if (Math.abs(pi) <= ZERO_TOL) continue;

            const j = intCols[k];
            if (comp[k] === 0) {
                // pi * (x_j - lb[j])
                builder.add(j, pi);
                cutRhs += pi * lb[j];
            } else {
                // pi * (ub[j] - x_j)
                builder.add(j, -pi);
                cutRhs -= pi * ub[j];
            }
        }

        // Continuous negative-coeff slack terms: (gamma / (delta * (1 - f))) * s_k
        for (let k = 0; k < contCols.length; k++) {
            const piC = contGamma[k] * invDelta * inv1mF; // < 0
            if (Math.abs(piC) <= ZERO_TOL) continue;
            const j = contCols[k];
            const type = contType[k];
            if (type === 0) {
                // piC * (x_j - lb[j])
                builder.add(j, piC);
                cutRhs += piC * contVubD[k];
            } else if (type === 1) {
                // piC * (ub[j] - x_j)
                builder.add(j, -piC);
                cutRhs -= piC * contVubD[k];
            } else {
                // piC * (vubC * y_b + vubD - x_j)
                builder.add(contBin[k], piC * contVubC[k]);
                builder.add(j, -piC);
                cutRhs -= piC * contVubD[k];
            }
        }

        const cut = builder.finalize(cutRhs, xOrig, lb, ub, maxNnz);
        if (cut && (!bestCut || cut.efficacy > bestCut.efficacy)) {
            bestCut = cut;
        }
    }

    return bestCut;
}

/** Generate c-MIR cuts from original sparse rows and promising 2-row aggregations. */
function generateCmirCuts(
    lp: SparseLP,
    vubs: VubData,
    xOrig: Float64Array,
    origRowCount: number,
    builder: CutBuilder,
    maxNnz: number,
    enableTwoRow: boolean,
    out: CandidateCut[]
): void {
    const n = lp.n;
    const origCsr = lp.origCsrVal ?? lp.csrVal;
    const rowPtr = lp.rowPtr;
    const csrColIdx = lp.csrColIdx;
    const lb = lp.origLower;
    const ub = lp.origUpper;
    const isInt = lp.isInteger ?? new Uint8Array(n);

    const rowColsBuf: number[] = [];
    const rowValsBuf: number[] = [];
    const rowAct = new Float64Array(origRowCount);
    const rowHasTightSide = new Uint8Array(origRowCount); // bit 1 = ub tight, bit 2 = lb tight

    for (let r = 0; r < origRowCount; r++) {
        const start = rowPtr[r];
        const end = rowPtr[r + 1];
        const len = end - start;
        if (len < 2 || len > 120) continue;

        let act = 0;
        for (let p = start; p < end; p++) {
            act += origCsr[p] * xOrig[csrColIdx[p]];
        }
        rowAct[r] = act;

        const rUb = ub[n + r];
        const rLb = lb[n + r];
        const ubTight = rUb < Infinity && rUb - act <= 1e-2 * Math.max(1, Math.abs(rUb));
        const lbTight = rLb > -Infinity && act - rLb <= 1e-2 * Math.max(1, Math.abs(rLb));
        if (ubTight) rowHasTightSide[r] |= 1;
        if (lbTight) rowHasTightSide[r] |= 2;

        if (ubTight) {
            rowColsBuf.length = len;
            rowValsBuf.length = len;
            for (let p = 0; p < len; p++) {
                rowColsBuf[p] = csrColIdx[start + p];
                rowValsBuf[p] = origCsr[start + p];
            }
            const cut = separateCmirOnInequality(
                rowColsBuf,
                rowValsBuf,
                rUb,
                lp,
                vubs,
                xOrig,
                builder,
                maxNnz
            );
            if (cut) out.push(cut);
        }

        if (lbTight) {
            rowColsBuf.length = len;
            rowValsBuf.length = len;
            for (let p = 0; p < len; p++) {
                rowColsBuf[p] = csrColIdx[start + p];
                rowValsBuf[p] = -origCsr[start + p];
            }
            const cut = separateCmirOnInequality(
                rowColsBuf,
                rowValsBuf,
                -rLb,
                lp,
                vubs,
                xOrig,
                builder,
                maxNnz
            );
            if (cut) out.push(cut);
        }
    }

    if (!enableTwoRow) return;

    // 2-row aggregations eliminating interior continuous variables (flow-balance + capacity rows)
    const aggMap = new Map<number, number>();
    let aggAttempts = 0;
    const maxAggAttempts = 120;

    for (let j = 0; j < n && aggAttempts < maxAggAttempts; j++) {
        if (isInt[j] === 1) continue;
        const xj = xOrig[j];
        if (xj <= lb[j] + 1e-5 || xj >= ub[j] - 1e-5) continue;

        const cStart = lp.colPtr[j];
        const cEnd = lp.colPtr[j + 1];
        if (cEnd - cStart < 2 || cEnd - cStart > 8) continue;

        // Collect tight original rows containing continuous var j
        const rows: number[] = [];
        const coeffs: number[] = [];
        for (let k = cStart; k < cEnd; k++) {
            const r = lp.rowIdx[k];
            if (r >= origRowCount || rowHasTightSide[r] === 0) continue;
            if (rowPtr[r + 1] - rowPtr[r] > 60) continue;
            rows.push(r);
            coeffs.push(lp.origColVal[k]);
        }
        if (rows.length < 2) continue;

        // Try pairing the first few tight rows to eliminate x_j
        for (let a = 0; a < rows.length && aggAttempts < maxAggAttempts; a++) {
            const r1 = rows[a];
            const c1 = coeffs[a];
            const r1Eq = lb[n + r1] === ub[n + r1];
            const s1 = (rowHasTightSide[r1] & 1) !== 0 ? 1 : -1;
            const rhs1 = s1 === 1 ? ub[n + r1] : -lb[n + r1];
            const a1 = s1 * c1;

            for (let b = a + 1; b < rows.length && aggAttempts < maxAggAttempts; b++) {
                const r2 = rows[b];
                const c2 = coeffs[b];
                const s2 = (rowHasTightSide[r2] & 1) !== 0 ? 1 : -1;
                let mult2 = -a1 / (s2 * c2);
                let useSign2 = s2;
                let rhs2 = s2 === 1 ? ub[n + r2] : -lb[n + r2];

                if (mult2 < 0) {
                    if (lb[n + r2] === ub[n + r2]) {
                        useSign2 = -s2;
                        rhs2 = -rhs2;
                        mult2 = -mult2;
                    } else if (r1Eq) {
                        // Flip r1 instead
                        aggAttempts++;
                        aggMap.clear();
                        const m1 = (-s2 * c2) / -a1;
                        if (m1 <= 0 || m1 > 1e4 || m1 < 1e-4) continue;
                        for (let p = rowPtr[r2]; p < rowPtr[r2 + 1]; p++) {
                            const col = csrColIdx[p];
                            aggMap.set(col, (aggMap.get(col) ?? 0) + s2 * origCsr[p]);
                        }
                        for (let p = rowPtr[r1]; p < rowPtr[r1 + 1]; p++) {
                            const col = csrColIdx[p];
                            aggMap.set(col, (aggMap.get(col) ?? 0) - m1 * s1 * origCsr[p]);
                        }
                        const combCols: number[] = [];
                        const combVals: number[] = [];
                        for (const [col, val] of aggMap) {
                            if (Math.abs(val) > ZERO_TOL) {
                                combCols.push(col);
                                combVals.push(val);
                            }
                        }
                        const cut = separateCmirOnInequality(
                            combCols,
                            combVals,
                            rhs2 - m1 * rhs1,
                            lp,
                            vubs,
                            xOrig,
                            builder,
                            maxNnz
                        );
                        if (cut) out.push(cut);
                        continue;
                    } else {
                        continue;
                    }
                }
                if (mult2 <= 1e-4 || mult2 > 1e4) continue;

                aggAttempts++;
                aggMap.clear();
                for (let p = rowPtr[r1]; p < rowPtr[r1 + 1]; p++) {
                    const col = csrColIdx[p];
                    aggMap.set(col, (aggMap.get(col) ?? 0) + s1 * origCsr[p]);
                }
                for (let p = rowPtr[r2]; p < rowPtr[r2 + 1]; p++) {
                    const col = csrColIdx[p];
                    aggMap.set(col, (aggMap.get(col) ?? 0) + mult2 * useSign2 * origCsr[p]);
                }
                const combCols: number[] = [];
                const combVals: number[] = [];
                for (const [col, val] of aggMap) {
                    if (Math.abs(val) > ZERO_TOL) {
                        combCols.push(col);
                        combVals.push(val);
                    }
                }
                const cut = separateCmirOnInequality(
                    combCols,
                    combVals,
                    rhs1 + mult2 * rhs2,
                    lp,
                    vubs,
                    xOrig,
                    builder,
                    maxNnz
                );
                if (cut) out.push(cut);
            }
        }
    }
}

/**
 * Generate exact sequentially-lifted 0-1 knapsack cover cuts from original rows.
 */
function generateCoverCuts(
    lp: SparseLP,
    xOrig: Float64Array,
    origRowCount: number,
    builder: CutBuilder,
    maxNnz: number,
    out: CandidateCut[]
): void {
    const n = lp.n;
    const isBin = lp.isBinary;
    if (!isBin) return;

    const origCsr = lp.origCsrVal ?? lp.csrVal;
    const rowPtr = lp.rowPtr;
    const csrColIdx = lp.csrColIdx;
    const lb = lp.origLower;
    const ub = lp.origUpper;

    const trySide = (start: number, end: number, sign: number, rawRhs: number): void => {
        const len = end - start;
        if (len < 3 || len > 80) return;

        let rhs = rawRhs;
        const items: Array<{ col: number; w: number; z: number; comp: boolean }> = [];
        let sumW = 0;

        for (let p = start; p < end; p++) {
            const j = csrColIdx[p];
            const a = sign * origCsr[p];
            if (Math.abs(a) <= ZERO_TOL) continue;

            if (isBin[j] === 1 && lb[j] === 0 && ub[j] === 1) {
                if (a > 0) {
                    items.push({ col: j, w: a, z: xOrig[j], comp: false });
                    sumW += a;
                } else {
                    const w = -a;
                    rhs -= a; // a * x = a * (1 - z) = a + w * z  => move a to rhs
                    items.push({ col: j, w, z: 1 - xOrig[j], comp: true });
                    sumW += w;
                }
            } else {
                // Relax non-binary variable to worst-case finite bound
                const bound = a > 0 ? lb[j] : ub[j];
                if (!Number.isFinite(bound)) return;
                rhs -= a * bound;
            }
        }

        if (items.length < 3 || rhs <= 1e-8 || sumW <= rhs + 1e-7) return;

        // Sort by (1 - z_i) / w_i ascending (prefers high LP value and large weight)
        items.sort((a, b) => (1 - a.z) / a.w - (1 - b.z) / b.w);

        const inCover = new Uint8Array(items.length);
        let coverSum = 0;
        let coverSize = 0;
        for (let i = 0; i < items.length; i++) {
            inCover[i] = 1;
            coverSum += items[i].w;
            coverSize++;
            if (coverSum > rhs + 1e-7) break;
        }
        if (coverSum <= rhs + 1e-7 || coverSize < 2 || coverSize > 28) return;

        // Make minimal (drop smallest z_i items if cover still exceeds rhs)
        for (let i = items.length - 1; i >= 0; i--) {
            if (inCover[i] === 1 && coverSum - items[i].w > rhs + 1e-7) {
                inCover[i] = 0;
                coverSum -= items[i].w;
                coverSize--;
            }
        }
        if (coverSize < 2 || coverSize > 28) return;

        let coverLpSum = 0;
        for (let i = 0; i < items.length; i++) {
            if (inCover[i] === 1) coverLpSum += items[i].z;
        }
        if (coverLpSum < coverSize - 1 - 0.25) return;

        // Exact sequential lifting via min-weight 1D DP:
        // W[v] = min total weight of already-included items to achieve lifted value >= v
        const cap = coverSize - 1;
        const W = new Float64Array(cap + 1).fill(Infinity);
        W[0] = 0;
        for (let i = 0; i < items.length; i++) {
            if (inCover[i] !== 1) continue;
            const wi = items[i].w;
            for (let v = cap; v >= 1; v--) {
                const cand = W[v - 1] + wi;
                if (cand < W[v]) W[v] = cand;
            }
        }

        const liftedCoeffs = new Int32Array(items.length);
        for (let i = 0; i < items.length; i++) {
            if (inCover[i] === 1) liftedCoeffs[i] = 1;
        }

        // Order non-cover items by z descending so positive LP variables get lifted first
        const outside: number[] = [];
        for (let i = 0; i < items.length; i++) {
            if (inCover[i] === 0) outside.push(i);
        }
        outside.sort((a, b) => items[b].z - items[a].z);

        const liftTol = 1e-8 * Math.max(1, Math.abs(rhs));
        for (let idx = 0; idx < outside.length; idx++) {
            const i = outside[idx];
            const wi = items[i].w;
            const rem = rhs - wi + liftTol;
            let vMax = 0;
            for (let v = cap; v >= 0; v--) {
                if (W[v] <= rem) {
                    vMax = v;
                    break;
                }
            }
            const alpha = cap - vMax;
            if (alpha > 0) {
                liftedCoeffs[i] = alpha;
                for (let v = cap; v >= 1; v--) {
                    const prev = v >= alpha ? W[v - alpha] : 0;
                    const cand = prev + wi;
                    if (cand < W[v]) W[v] = cand;
                }
            }
        }

        // Uncomplement back to original x variables: sum alpha_i z_i <= cap
        let cutRhs = cap;
        for (let i = 0; i < items.length; i++) {
            const alpha = liftedCoeffs[i];
            if (alpha === 0) continue;
            const item = items[i];
            if (!item.comp) {
                builder.add(item.col, alpha);
            } else {
                // alpha * (1 - x) <= ...  =>  -alpha * x <= ... - alpha
                builder.add(item.col, -alpha);
                cutRhs -= alpha;
            }
        }

        const cut = builder.finalize(cutRhs, xOrig, lb, ub, maxNnz);
        if (cut) out.push(cut);
    };

    for (let r = 0; r < origRowCount; r++) {
        const start = rowPtr[r];
        const end = rowPtr[r + 1];
        const rUb = ub[n + r];
        const rLb = lb[n + r];
        if (rUb < Infinity) trySide(start, end, 1, rUb);
        if (rLb > -Infinity) trySide(start, end, -1, -rLb);
    }
}

/**
 * Separate a diverse, high-efficacy batch of globally valid sparse cutting planes
 * (GMI + c-MIR with VUB/2-row aggregation + Lifted 0-1 Covers).
 */
export function separateSparseCuts(
    session: SparseSimplexSession,
    vubs: VubData,
    xOrig: Float64Array,
    opts: SeparateCutsOptions
): SparseCutRow[] {
    const lp = session.lp;
    const maxCuts = opts.maxCuts ?? 35;
    const maxCosine = opts.maxCosine ?? 0.7;
    const maxNnz = Math.max(60, Math.min(200, Math.floor(lp.n * 0.25)));

    const builder = new CutBuilder(lp.n);
    const candidates: CandidateCut[] = [];

    generateGmiCuts(session, xOrig, opts.origRowCount, builder, maxNnz, candidates);
    generateCmirCuts(
        lp,
        vubs,
        xOrig,
        opts.origRowCount,
        builder,
        maxNnz,
        opts.enableTwoRowMir ?? true,
        candidates
    );
    generateCoverCuts(lp, xOrig, opts.origRowCount, builder, maxNnz, candidates);

    if (candidates.length === 0) return [];

    // Rank by efficacy descending and filter by pairwise cosine orthogonality
    candidates.sort((a, b) => b.efficacy - a.efficacy);
    const selected: CandidateCut[] = [];
    for (let i = 0; i < candidates.length && selected.length < maxCuts; i++) {
        const cand = candidates[i];
        let parallel = false;
        for (let j = 0; j < selected.length; j++) {
            if (sparseCosine(cand, selected[j]) > maxCosine) {
                parallel = true;
                break;
            }
        }
        if (!parallel) {
            selected.push(cand);
        }
    }

    return selected.map((c) => ({ cols: c.cols, vals: c.vals, rhs: c.rhs }));
}
