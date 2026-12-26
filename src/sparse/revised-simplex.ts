/**
 * @file src/sparse/revised-simplex.ts
 * @description Bounded Dual Revised Simplex solver using Sparse LU factorization
 *
 * Solves pure continuous LPs in HiGHS/Clp bounded standard form:
 *   min c^T x   s.t.   A x - s = 0,   l <= [x; s] <= u
 *
 * Algorithm highlights:
 * - Dual Phase 1 via Koberstein/HiGHS boxed recession-cone formulation, giving
 *   an immediately dual-feasible starting basis for ANY problem (including free
 *   variables and negative costs).
 * - Dual Steepest-Edge (DSE) row weights updated via tau = B^{-1} rho.
 * - Hyper-sparse pivot row pricing (alpha = A^T rho via CSR of A).
 * - Iterated Harris two-pass Bound-Flipping Ratio Test (BFRT).
 * - Deterministic cost perturbation to break dual degeneracy / prevent cycling.
 * - Independent unscaled verification of optimal, infeasible (Farkas), and
 *   unbounded (feasible point + recession ray) certificates; returns null to
 *   safely fall back to the dense solver if numerical verification fails.
 */
import type { Model as ModelDefinition, SolveResult } from "../types/solver";
import {
    appendCutRowsToSparseLP,
    compileSparseLP,
    removeRowsFromSparseLP,
    type SparseCutRow,
    type SparseLP,
} from "./csc";
import { SparseLU } from "./lu";

const BASIC = 0;
export const VAR_AT_LOWER = 1;
export const VAR_AT_UPPER = 2;
export const VAR_FIXED = 3;
export const VAR_FREE_ZERO = 4;

const AT_LOWER = VAR_AT_LOWER;
const AT_UPPER = VAR_AT_UPPER;
const FIXED = VAR_FIXED;
const FREE_ZERO = VAR_FREE_ZERO;

const PRIMAL_TOL = 1e-7;
const DUAL_TOL = 1e-7;
const PIVOT_TOL = 1e-9;
const ZERO_TOL = 1e-14;
const VERIFY_TOL = 1e-5;

type PhaseOutcome = "optimal" | "infeasible" | "cutoff" | "iter_limit" | "fallback";

interface DualLoopOptions {
    cutoffScaled?: number;
    maxLoopIters?: number;
    noRefactor?: boolean;
    skipExitRefactor?: boolean;
}

/** Internal state of the bounded Dual Revised Simplex engine. */
class DualSimplexState {
    readonly lp: SparseLP;
    readonly lu: SparseLU;
    readonly m: number;
    readonly n: number;
    readonly totalVars: number;

    basicVars: Int32Array;
    basicRow: Int32Array;
    varStatus: Uint8Array;

    xBasic: Float64Array;
    dual: Float64Array;
    rc: Float64Array;
    workCost: Float64Array;
    dseWeight: Float64Array;

    // Reusable per-iteration workspaces (zeroed between steps)
    rhoVal: Float64Array;
    rhoIdx: Int32Array;
    alphaRow: Float64Array;
    alphaRowIdx: Int32Array;
    alphaRowMark: Int32Array;
    alphaRowMarkId = 1;
    alphaColVal: Float64Array;
    alphaColIdx: Int32Array;
    tauVal: Float64Array;
    tauIdx: Int32Array;
    flipRhsVal: Float64Array;
    flipRhsIdx: Int32Array;
    flipDxVal: Float64Array;
    flipDxIdx: Int32Array;

    // Ratio test candidate buffers
    candCol: Int32Array;
    candAbsA: Float64Array;
    candDj: Float64Array;
    candBoxed: Uint8Array;
    candWidth: Float64Array;
    flipBuf: Int32Array;
    flipCount = 0;

    // Anti-cycling perturbation state
    isPerturbed = false;
    prngState = 0x12345678;

    // Budgets
    totalIter = 0;
    maxIter: number;
    deadline: number;
    singularRepairs = 0;

    // Last leaving row + rho for Farkas infeasibility certificate
    lastLeaveRow = -1;
    lastLeaveSign = 0;
    lastRhoNnz = 0;
    lastRhoIdx: Int32Array;
    lastRhoVal: Float64Array;

    constructor(lp: SparseLP, timeoutMs?: number) {
        this.lp = lp;
        this.m = lp.m;
        this.n = lp.n;
        this.totalVars = lp.totalVars;
        this.lu = new SparseLU(lp.m);

        this.basicVars = new Int32Array(this.m);
        this.basicRow = new Int32Array(this.totalVars).fill(-1);
        this.varStatus = new Uint8Array(this.totalVars);

        this.xBasic = new Float64Array(this.m);
        this.dual = new Float64Array(this.m);
        this.rc = new Float64Array(this.totalVars);
        this.workCost = new Float64Array(lp.cost);
        this.dseWeight = new Float64Array(this.m).fill(1);

        this.rhoVal = new Float64Array(this.m);
        this.rhoIdx = new Int32Array(this.m);
        this.alphaRow = new Float64Array(this.totalVars);
        this.alphaRowIdx = new Int32Array(this.totalVars);
        this.alphaRowMark = new Int32Array(this.totalVars);
        this.alphaColVal = new Float64Array(this.m);
        this.alphaColIdx = new Int32Array(this.m);
        this.tauVal = new Float64Array(this.m);
        this.tauIdx = new Int32Array(this.m);
        this.flipRhsVal = new Float64Array(this.m);
        this.flipRhsIdx = new Int32Array(this.m);
        this.flipDxVal = new Float64Array(this.m);
        this.flipDxIdx = new Int32Array(this.m);

        this.candCol = new Int32Array(this.totalVars);
        this.candAbsA = new Float64Array(this.totalVars);
        this.candDj = new Float64Array(this.totalVars);
        this.candBoxed = new Uint8Array(this.totalVars);
        this.candWidth = new Float64Array(this.totalVars);
        this.flipBuf = new Int32Array(128);

        this.lastRhoIdx = new Int32Array(this.m);
        this.lastRhoVal = new Float64Array(this.m);

        this.maxIter = Math.max(20_000, Math.min(200_000, (this.m + this.n) * 15));
        this.deadline = timeoutMs && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    }

    private nextRand(): number {
        let x = this.prngState;
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        this.prngState = x >>> 0;
        return this.prngState / 4294967296;
    }

    /** Initialize all-logical basis B = -I. */
    initLogicalBasis(): void {
        const m = this.m;
        const n = this.n;
        this.basicRow.fill(-1);
        this.varStatus.fill(AT_LOWER);
        for (let i = 0; i < m; i++) {
            const lv = n + i;
            this.basicVars[i] = lv;
            this.basicRow[lv] = i;
            this.varStatus[lv] = BASIC;
        }
        this.lu.setIdentityBasis();
        this.dual.fill(0);
        this.dseWeight.fill(1);
        for (let j = 0; j < n; j++) {
            this.rc[j] = this.workCost[j];
        }
        for (let i = 0; i < m; i++) {
            this.rc[n + i] = 0;
        }
    }

    /** Value of nonbasic variable j under given bounds. */
    nonbasicVal(j: number, lower: Float64Array, upper: Float64Array): number {
        const st = this.varStatus[j];
        if (st === AT_LOWER || st === FIXED) return lower[j];
        if (st === AT_UPPER) return upper[j];
        return 0;
    }

    /** Recompute duals y = B^{-T} c_B and reduced costs d = c - A^T y from scratch. */
    recomputeDualsAndRc(): void {
        const m = this.m;
        const n = this.n;
        const lp = this.lp;
        const cB = this.flipRhsVal; // reuse zeroed buffer temporarily
        let hasCost = false;
        for (let i = 0; i < m; i++) {
            const c = this.workCost[this.basicVars[i]];
            cB[i] = c;
            if (c !== 0) hasCost = true;
        }
        this.dual.fill(0);
        if (hasCost) {
            const yNnz = this.lu.btranDense(cB, this.dual, this.rhoIdx);
            // Clear cB
            for (let i = 0; i < m; i++) cB[i] = 0;
            // Recompute rc for structural variables
            const colPtr = lp.colPtr;
            const rowIdx = lp.rowIdx;
            const colVal = lp.colVal;
            const dual = this.dual;
            for (let j = 0; j < n; j++) {
                if (this.varStatus[j] === BASIC) {
                    this.rc[j] = 0;
                    continue;
                }
                let dot = 0;
                const start = colPtr[j];
                const end = colPtr[j + 1];
                for (let k = start; k < end; k++) {
                    dot += colVal[k] * dual[rowIdx[k]];
                }
                this.rc[j] = this.workCost[j] - dot;
            }
            for (let i = 0; i < m; i++) {
                const lv = n + i;
                this.rc[lv] = this.varStatus[lv] === BASIC ? 0 : dual[i];
            }
            // Silence unused yNnz
            if (yNnz < 0) this.dual[0] = 0;
        } else {
            for (let i = 0; i < m; i++) cB[i] = 0;
            for (let j = 0; j < n; j++) {
                this.rc[j] = this.varStatus[j] === BASIC ? 0 : this.workCost[j];
            }
            for (let i = 0; i < m; i++) {
                this.rc[n + i] = 0;
            }
        }
    }

    /** Recompute primal basic values x_B = -B^{-1} (N * x_N) from scratch. */
    recomputePrimal(lower: Float64Array, upper: Float64Array): void {
        const m = this.m;
        const n = this.n;
        const lp = this.lp;
        const rhs = this.flipRhsVal;
        const rhsIdx = this.flipRhsIdx;
        let rhsNnz = 0;

        // Accumulate -N * x_N into rhs
        const colPtr = lp.colPtr;
        const rowIdx = lp.rowIdx;
        const colVal = lp.colVal;
        for (let j = 0; j < n; j++) {
            if (this.varStatus[j] === BASIC) continue;
            const xj = this.nonbasicVal(j, lower, upper);
            if (xj === 0) continue;
            const start = colPtr[j];
            const end = colPtr[j + 1];
            for (let k = start; k < end; k++) {
                rhs[rowIdx[k]] -= colVal[k] * xj;
            }
        }
        for (let i = 0; i < m; i++) {
            const lv = n + i;
            if (this.varStatus[lv] === BASIC) continue;
            const xs = this.nonbasicVal(lv, lower, upper);
            if (xs !== 0) {
                rhs[i] += xs; // -(-e_i) * xs = +xs * e_i
            }
        }

        for (let i = 0; i < m; i++) {
            if (Math.abs(rhs[i]) > ZERO_TOL) {
                rhsIdx[rhsNnz++] = i;
            } else {
                rhs[i] = 0;
            }
        }

        this.xBasic.fill(0);
        if (rhsNnz > 0) {
            this.lu.ftran(rhsIdx, rhs, rhsNnz, this.xBasic, this.alphaColIdx);
            for (let k = 0; k < rhsNnz; k++) {
                rhs[rhsIdx[k]] = 0;
            }
        }
    }

    /** Refactorize B and recompute duals, reduced costs, and primal basic values. */
    refactorAndRecompute(lower: Float64Array, upper: Float64Array): boolean {
        const res = this.lu.factorize(this.lp, this.basicVars);
        if (res.singularCount > 0) {
            this.singularRepairs += res.singularCount;
            if (this.singularRepairs > Math.max(20, this.m)) return false;
            for (let k = 0; k < res.replacements.length; k++) {
                const { slot, logicalVar } = res.replacements[k];
                const oldVar = this.basicVars[slot];
                this.basicRow[oldVar] = -1;
                const lb = lower[oldVar];
                const ub = upper[oldVar];
                if (lb === ub) this.varStatus[oldVar] = FIXED;
                else if (lb > -Infinity) this.varStatus[oldVar] = AT_LOWER;
                else if (ub < Infinity) this.varStatus[oldVar] = AT_UPPER;
                else this.varStatus[oldVar] = FREE_ZERO;

                this.basicVars[slot] = logicalVar;
                this.basicRow[logicalVar] = slot;
                this.varStatus[logicalVar] = BASIC;
            }
        }
        this.recomputeDualsAndRc();
        this.recomputePrimal(lower, upper);
        return true;
    }

    /** Check whether all nonbasics are dual feasible under `lower`/`upper` and align boxed statuses. */
    alignAndCheckDualFeasibility(lower: Float64Array, upper: Float64Array): boolean {
        const N = this.totalVars;
        let feasible = true;
        for (let j = 0; j < N; j++) {
            if (this.varStatus[j] === BASIC) continue;
            const lb = lower[j];
            const ub = upper[j];
            const dj = this.rc[j];
            if (lb === ub) {
                this.varStatus[j] = FIXED;
            } else if (lb > -Infinity && ub < Infinity) {
                // Near-zero dj fits both bounds: keep the status, so an optimal
                // basis stays primal feasible.
                if (dj < -DUAL_TOL * 10) this.varStatus[j] = AT_UPPER;
                else if (dj > DUAL_TOL * 10 || this.varStatus[j] !== AT_UPPER) {
                    this.varStatus[j] = AT_LOWER;
                }
            } else if (lb > -Infinity) {
                this.varStatus[j] = AT_LOWER;
                if (dj < -DUAL_TOL * 10) feasible = false;
            } else if (ub < Infinity) {
                this.varStatus[j] = AT_UPPER;
                if (dj > DUAL_TOL * 10) feasible = false;
            } else {
                this.varStatus[j] = FREE_ZERO;
                if (Math.abs(dj) > DUAL_TOL * 10) feasible = false;
            }
        }
        return feasible;
    }

    /** Apply deterministic dual-feasible cost perturbation to break degeneracy. */
    applyPerturbation(): void {
        if (this.isPerturbed) return;
        const N = this.totalVars;
        let maxC = 1;
        for (let j = 0; j < this.n; j++) {
            const ac = Math.abs(this.workCost[j]);
            if (ac > maxC) maxC = ac;
        }
        const scale = Math.min(1e-5, Math.max(1e-7, 1e-6 * maxC));
        for (let j = 0; j < N; j++) {
            const st = this.varStatus[j];
            if (st === AT_LOWER) {
                const psi = scale * (0.5 + this.nextRand());
                this.workCost[j] += psi;
                this.rc[j] += psi;
            } else if (st === AT_UPPER) {
                const psi = scale * (0.5 + this.nextRand());
                this.workCost[j] -= psi;
                this.rc[j] -= psi;
            }
        }
        this.isPerturbed = true;
    }

    /** Remove cost perturbation and restore original costs (or zero costs if `zeroCost`). */
    removePerturbation(zeroCost: boolean): void {
        if (!this.isPerturbed) return;
        if (zeroCost) {
            this.workCost.fill(0);
        } else {
            this.workCost.set(this.lp.cost);
        }
        this.isPerturbed = false;
        this.recomputeDualsAndRc();
    }

    /**
     * Compute a valid Lagrangian dual objective lower bound in scaled coordinates
     * from the current reduced costs `rc` and bounds `(lower, upper)`.
     * Returns `-Infinity` if any unbounded variable has a dual-infeasible reduced cost.
     */
    computeDualObjective(lower: Float64Array, upper: Float64Array, strict = false): number {
        let obj = 0;
        const N = this.totalVars;
        const tol = strict ? 1e-10 : DUAL_TOL * 10;
        for (let j = 0; j < N; j++) {
            const st = this.varStatus[j];
            if (st === BASIC) continue;
            const dj = this.rc[j];
            if (dj === 0) continue;
            const lb = lower[j];
            const ub = upper[j];
            if (lb === ub) {
                if (lb !== 0) obj += dj * lb;
            } else if (dj > 0) {
                if (lb > -Infinity) {
                    if (lb !== 0) obj += dj * lb;
                } else if (dj > tol) {
                    return -Infinity;
                }
            } else {
                if (ub < Infinity) {
                    if (ub !== 0) obj += dj * ub;
                } else if (dj < -tol) {
                    return -Infinity;
                }
            }
        }
        return obj;
    }

    /**
     * Apply a nonbasic variable value change `dx = newVal - oldVal` directly to `xBasic`
     * via a single FTRAN (zero refactorization).
     */
    applyNonbasicDelta(col: number, dx: number): void {
        if (dx === 0) return;
        const colNnz = this.lu.ftranCol(this.lp, col, this.alphaColVal, this.alphaColIdx);
        for (let k = 0; k < colNnz; k++) {
            const r = this.alphaColIdx[k];
            this.xBasic[r] -= this.alphaColVal[r] * dx;
            this.alphaColVal[r] = 0;
        }
    }

    /**
     * Extract a single sparse simplex tableau row `x_{B,i} + sum_{j in N} alpha_j x_j = 0`
     * in scaled coordinates via BTRAN + CSR pricing.
     */
    extractTableauRow(basicRowIdx: number): {
        basicVar: number;
        rhsScaled: number;
        indices: Int32Array;
        values: Float64Array;
        nnz: number;
    } | null {
        const rhoNnz = this.lu.btranUnit(basicRowIdx, this.rhoVal, this.rhoIdx);
        if (rhoNnz === 0) return null;
        const pivNnz = this.computePivotRow(rhoNnz);
        const indices = new Int32Array(pivNnz);
        const values = new Float64Array(pivNnz);
        for (let k = 0; k < pivNnz; k++) {
            const j = this.alphaRowIdx[k];
            indices[k] = j;
            values[k] = this.alphaRow[j];
        }
        this.clearSparse(this.rhoVal, this.rhoIdx, rhoNnz);
        this.clearSparse(this.alphaRow, this.alphaRowIdx, pivNnz);
        return {
            basicVar: this.basicVars[basicRowIdx],
            rhsScaled: this.xBasic[basicRowIdx],
            indices,
            values,
            nnz: pivNnz,
        };
    }

    /**
     * Core Dual Revised Simplex loop (shared by Phase 1, Phase 2, Feasibility Check,
     * warm-started B&B nodes, and strong-branching probes).
     * Assumes the current basis is dual feasible for `(lower, upper, workCost)`.
     */
    // eslint-disable-next-line max-params
    runDualLoop(
        lower: Float64Array,
        upper: Float64Array,
        isPhase1: boolean,
        allowPerturb: boolean,
        opts?: DualLoopOptions
    ): PhaseOutcome {
        const m = this.m;
        const n = this.n;
        const lp = this.lp;
        const cutoffScaled = opts?.cutoffScaled ?? Infinity;
        const maxLoopIters = opts?.maxLoopIters ?? Infinity;
        const noRefactor = opts?.noRefactor === true;
        const skipExitRefactor = opts?.skipExitRefactor === true;
        let degenerateStreak = 0;
        let refactorRetries = 0;
        let loopIter = 0;

        while (this.totalIter < this.maxIter) {
            if (loopIter >= maxLoopIters) {
                return "iter_limit";
            }
            if (
                (this.totalIter & 255) === 0 &&
                Number.isFinite(this.deadline) &&
                Date.now() > this.deadline
            ) {
                return "fallback";
            }

            // Early dual objective cutoff check (monotonically non-decreasing in unperturbed dual simplex)
            if (
                cutoffScaled < Infinity &&
                !isPhase1 &&
                !this.isPerturbed &&
                (loopIter === 0 || (loopIter & 15) === 15)
            ) {
                const dObj = this.computeDualObjective(lower, upper, false);
                if (dObj >= cutoffScaled) {
                    if (!noRefactor && this.lu.etaCount > 0) {
                        if (!this.refactorAndRecompute(lower, upper)) return "fallback";
                        if (this.fixBoxedDualDrift(lower, upper)) {
                            this.recomputePrimal(lower, upper);
                        }
                    }
                    const cleanObj = this.computeDualObjective(lower, upper, true);
                    if (cleanObj >= cutoffScaled) {
                        return "cutoff";
                    }
                }
            }

            // ---- 1. DSE Pricing: pick leaving row p maximizing violation^2 / beta_i ----
            let leaveRow = -1;
            let leaveSign = 0;
            let leaveDelta = 0;
            let bestScore = 0;
            let maxViol = 0;

            for (let i = 0; i < m; i++) {
                const v = this.basicVars[i];
                const xv = this.xBasic[i];
                const lb = lower[v];
                const ub = upper[v];
                let viol = 0;
                let s = 0;
                if (xv < lb - PRIMAL_TOL) {
                    viol = lb - xv;
                    s = -1;
                } else if (xv > ub + PRIMAL_TOL) {
                    viol = xv - ub;
                    s = 1;
                } else {
                    continue;
                }
                if (viol > maxViol) maxViol = viol;
                const score = (viol * viol) / this.dseWeight[i];
                if (score > bestScore) {
                    bestScore = score;
                    leaveRow = i;
                    leaveSign = s;
                    leaveDelta = viol;
                }
            }

            if (leaveRow === -1) {
                // Verify primal feasibility on fresh refactor if etas accumulated.
                if (!noRefactor && !skipExitRefactor && this.lu.etaCount > 0) {
                    if (!this.refactorAndRecompute(lower, upper)) return "fallback";
                    let stillViolated = false;
                    for (let i = 0; i < m; i++) {
                        const v = this.basicVars[i];
                        const xv = this.xBasic[i];
                        if (xv < lower[v] - PRIMAL_TOL || xv > upper[v] + PRIMAL_TOL) {
                            stillViolated = true;
                            break;
                        }
                    }
                    if (stillViolated) continue;
                }
                return "optimal";
            }

            // ---- 2. BTRAN: rho = B^{-T} e_{leaveRow} ----
            const rhoNnz = this.lu.btranUnit(leaveRow, this.rhoVal, this.rhoIdx);

            // Compute exact DSE norm ||rho||_2^2 and refresh beta[leaveRow]
            let rhoNorm2 = 0;
            for (let k = 0; k < rhoNnz; k++) {
                const rv = this.rhoVal[this.rhoIdx[k]];
                rhoNorm2 += rv * rv;
            }
            if (rhoNorm2 < 1e-12) {
                this.clearSparse(this.rhoVal, this.rhoIdx, rhoNnz);
                if (noRefactor) return "iter_limit";
                if (this.lu.etaCount > 0) {
                    if (!this.refactorAndRecompute(lower, upper)) return "fallback";
                    continue;
                }
                return "fallback";
            }
            this.dseWeight[leaveRow] = rhoNorm2;

            // ---- 3. Hyper-sparse pivot row: alpha_N = rho^T N via CSR of A ----
            const pivNnz = this.computePivotRow(rhoNnz);

            // ---- 4. Iterated Harris Two-Pass BFRT ----
            const enterVar = this.ratioTestBFRT(
                leaveSign,
                leaveDelta,
                pivNnz,
                lower,
                upper,
                isPhase1
            );

            if (enterVar === -1) {
                if (this.lu.etaCount > 0 && refactorRetries < 3) {
                    this.clearSparse(this.rhoVal, this.rhoIdx, rhoNnz);
                    this.clearSparse(this.alphaRow, this.alphaRowIdx, pivNnz);
                    if (noRefactor) return "iter_limit";
                    refactorRetries++;
                    if (!this.refactorAndRecompute(lower, upper)) return "fallback";
                    continue;
                }
                // Save Farkas certificate (leaveRow, leaveSign, rho) before clearing
                this.lastLeaveRow = leaveRow;
                this.lastLeaveSign = leaveSign;
                this.lastRhoNnz = rhoNnz;
                for (let k = 0; k < rhoNnz; k++) {
                    const r = this.rhoIdx[k];
                    this.lastRhoIdx[k] = r;
                    this.lastRhoVal[k] = this.rhoVal[r];
                }
                this.clearSparse(this.rhoVal, this.rhoIdx, rhoNnz);
                this.clearSparse(this.alphaRow, this.alphaRowIdx, pivNnz);
                return "infeasible";
            }
            refactorRetries = 0;

            const pivBtran = this.alphaRow[enterVar];
            const alphaTildeQ = leaveSign * pivBtran;

            // ---- 5. FTRAN: alpha_q = B^{-1} a_q ----
            const colNnz = this.lu.ftranCol(lp, enterVar, this.alphaColVal, this.alphaColIdx);
            const pivFtran = this.alphaColVal[leaveRow];

            // Numerical stability check: pivFtran must match pivBtran
            const pivScale = Math.max(1, Math.abs(pivFtran), Math.abs(pivBtran));
            if (Math.abs(pivFtran) < PIVOT_TOL || Math.abs(pivFtran - pivBtran) > 1e-4 * pivScale) {
                this.clearSparse(this.rhoVal, this.rhoIdx, rhoNnz);
                this.clearSparse(this.alphaRow, this.alphaRowIdx, pivNnz);
                this.clearSparse(this.alphaColVal, this.alphaColIdx, colNnz);
                if (noRefactor) return "iter_limit";
                if (this.lu.etaCount > 0) {
                    if (!this.refactorAndRecompute(lower, upper)) return "fallback";
                    continue;
                }
                return "fallback";
            }

            // ---- 6. DSE Weight Update: tau = B^{-1} rho ----
            const tauNnz = this.lu.ftran(
                this.rhoIdx,
                this.rhoVal,
                rhoNnz,
                this.tauVal,
                this.tauIdx
            );
            this.updateDseWeights(leaveRow, pivFtran, rhoNorm2, colNnz);
            this.clearSparse(this.tauVal, this.tauIdx, tauNnz);

            // ---- 7. Apply BFRT Flips to x_B and nonbasic statuses ----
            if (this.flipCount > 0) {
                this.applyFlips(lower, upper, isPhase1);
            }

            // ---- 8. Primal Update ----
            const leaveVar = this.basicVars[leaveRow];
            const targetLeaveVal = leaveSign < 0 ? lower[leaveVar] : upper[leaveVar];
            const oldEnterVal = this.nonbasicVal(enterVar, lower, upper);
            const deltaEnter = (this.xBasic[leaveRow] - targetLeaveVal) / pivFtran;

            for (let k = 0; k < colNnz; k++) {
                const r = this.alphaColIdx[k];
                if (r === leaveRow) continue;
                this.xBasic[r] -= this.alphaColVal[r] * deltaEnter;
            }
            this.xBasic[leaveRow] = oldEnterVal + deltaEnter;

            // ---- 9. Dual & Reduced Cost Update ----
            const rawTheta = this.rc[enterVar] / alphaTildeQ;
            const theta = this.varStatus[enterVar] === FREE_ZERO ? rawTheta : Math.max(0, rawTheta);
            const dualStep = leaveSign * theta;
            for (let k = 0; k < rhoNnz; k++) {
                const r = this.rhoIdx[k];
                this.dual[r] += dualStep * this.rhoVal[r];
            }
            for (let k = 0; k < pivNnz; k++) {
                const j = this.alphaRowIdx[k];
                this.rc[j] -= dualStep * this.alphaRow[j];
            }
            this.rc[enterVar] = 0;
            this.rc[leaveVar] = -leaveSign * theta;

            // Track dual degeneracy and activate perturbation if stalled
            if (Math.abs(theta) <= 1e-11) {
                degenerateStreak++;
                if (allowPerturb && !this.isPerturbed && degenerateStreak >= 25) {
                    this.applyPerturbation();
                    degenerateStreak = 0;
                }
            } else {
                degenerateStreak = 0;
            }

            // ---- 10. Basis & Status Update ----
            this.basicVars[leaveRow] = enterVar;
            this.basicRow[enterVar] = leaveRow;
            this.varStatus[enterVar] = BASIC;

            this.basicRow[leaveVar] = -1;
            if (lower[leaveVar] === upper[leaveVar]) {
                this.varStatus[leaveVar] = FIXED;
            } else {
                this.varStatus[leaveVar] = leaveSign < 0 ? AT_LOWER : AT_UPPER;
            }

            // In Phase 1, relax artificial bounds on entering variables so they
            // stay unbounded in the recession cone once in the basis.
            if (isPhase1) {
                if (lp.upper[enterVar] === Infinity && upper[enterVar] < Infinity) {
                    upper[enterVar] = Infinity;
                }
                if (lp.lower[enterVar] === -Infinity && lower[enterVar] > -Infinity) {
                    lower[enterVar] = -Infinity;
                }
            }

            // ---- 11. LU Eta Update & Cleanup ----
            this.lu.addEta(leaveRow, this.alphaColVal, this.alphaColIdx, colNnz);

            this.clearSparse(this.rhoVal, this.rhoIdx, rhoNnz);
            this.clearSparse(this.alphaRow, this.alphaRowIdx, pivNnz);
            this.clearSparse(this.alphaColVal, this.alphaColIdx, colNnz);

            this.totalIter++;
            loopIter++;

            if (this.lu.shouldRefactor()) {
                if (noRefactor) return "iter_limit";
                if (!this.refactorAndRecompute(lower, upper)) return "fallback";
                // Guard against drift in boxed nonbasics after refactor
                if (this.fixBoxedDualDrift(lower, upper)) {
                    this.recomputePrimal(lower, upper);
                }
            }
        }

        // Silence unused n lint
        return n >= 0 ? "fallback" : "fallback";
    }

    /** Compute sparse pivot row alpha_j = rho^T a_j for all nonbasic j via CSR of A. */
    private computePivotRow(rhoNnz: number): number {
        const lp = this.lp;
        const n = this.n;
        const rowPtr = lp.rowPtr;
        const csrColIdx = lp.csrColIdx;
        const csrVal = lp.csrVal;
        const varStatus = this.varStatus;
        const alphaRow = this.alphaRow;
        const alphaRowIdx = this.alphaRowIdx;
        const markArr = this.alphaRowMark;

        this.alphaRowMarkId++;
        if (this.alphaRowMarkId >= 0x7fffffff) {
            markArr.fill(0);
            this.alphaRowMarkId = 1;
        }
        const mark = this.alphaRowMarkId;
        let pivNnz = 0;

        for (let k = 0; k < rhoNnz; k++) {
            const r = this.rhoIdx[k];
            const rv = this.rhoVal[r];
            // Structural entries in row r
            const start = rowPtr[r];
            const end = rowPtr[r + 1];
            for (let p = start; p < end; p++) {
                const j = csrColIdx[p];
                if (varStatus[j] === BASIC) continue;
                alphaRow[j] += rv * csrVal[p];
                if (markArr[j] !== mark) {
                    markArr[j] = mark;
                    alphaRowIdx[pivNnz++] = j;
                }
            }
            // Logical column n + r has a_{n+r} = -e_r => alpha_{n+r} = -rho[r]
            const lv = n + r;
            if (varStatus[lv] !== BASIC) {
                alphaRow[lv] = -rv;
                if (markArr[lv] !== mark) {
                    markArr[lv] = mark;
                    alphaRowIdx[pivNnz++] = lv;
                }
            }
        }

        // Compact out near-zeros
        let write = 0;
        for (let k = 0; k < pivNnz; k++) {
            const j = alphaRowIdx[k];
            if (Math.abs(alphaRow[j]) > PIVOT_TOL) {
                alphaRowIdx[write++] = j;
            } else {
                alphaRow[j] = 0;
            }
        }
        return write;
    }

    /** Iterated Harris two-pass Bound-Flipping Ratio Test (BFRT). Returns entering var or -1 if infeasible. */
    // eslint-disable-next-line max-params
    private ratioTestBFRT(
        leaveSign: number,
        leaveDelta: number,
        pivNnz: number,
        lower: Float64Array,
        upper: Float64Array,
        isPhase1: boolean
    ): number {
        const varStatus = this.varStatus;
        const alphaRow = this.alphaRow;
        const alphaRowIdx = this.alphaRowIdx;
        const rc = this.rc;
        this.flipCount = 0;

        // Gather eligible candidates; check for FREE_ZERO first (ratio = 0, cannot flip).
        let bestFreeVar = -1;
        let bestFreeAbs = 0;
        let candCount = 0;

        for (let k = 0; k < pivNnz; k++) {
            const j = alphaRowIdx[k];
            const st = varStatus[j];
            if (st === FIXED || st === BASIC) continue;
            const aTilde = leaveSign * alphaRow[j];
            const absA = Math.abs(aTilde);
            if (absA <= PIVOT_TOL) continue;

            if (st === FREE_ZERO) {
                if (absA > bestFreeAbs) {
                    bestFreeAbs = absA;
                    bestFreeVar = j;
                }
                continue;
            }

            let eligible = false;
            let dj = 0;
            let boxed = 0;
            let width = 0;
            if (st === AT_LOWER && aTilde > PIVOT_TOL) {
                eligible = true;
                dj = rc[j] > 0 ? rc[j] : 0;
                if (upper[j] < Infinity) {
                    boxed = 1;
                    width = upper[j] - lower[j];
                }
            } else if (st === AT_UPPER && aTilde < -PIVOT_TOL) {
                eligible = true;
                dj = rc[j] < 0 ? -rc[j] : 0;
                if (lower[j] > -Infinity) {
                    boxed = 1;
                    width = upper[j] - lower[j];
                }
            }

            if (eligible) {
                if (isPhase1 && this.lp.lower[j] === -Infinity && this.lp.upper[j] === Infinity) {
                    boxed = 0;
                }
                this.candCol[candCount] = j;
                this.candAbsA[candCount] = absA;
                this.candDj[candCount] = dj;
                this.candBoxed[candCount] = boxed;
                this.candWidth[candCount] = width;
                candCount++;
            }
        }

        if (bestFreeVar !== -1) {
            return bestFreeVar;
        }
        if (candCount === 0) {
            return -1;
        }

        let remDelta = leaveDelta;
        const maxFlips = 64;

        while (candCount > 0) {
            // Pass 1: Harris upper bound on ratio
            let thetaMax = Infinity;
            for (let t = 0; t < candCount; t++) {
                const ratio = (this.candDj[t] + DUAL_TOL) / this.candAbsA[t];
                if (ratio < thetaMax) thetaMax = ratio;
            }

            // Collect Harris group and check if entire group can be flipped
            let allBoxed = this.flipCount < maxFlips;
            let groupFlipDelta = 0;
            let bestVar = -1;
            let bestAbs = -1;

            for (let t = 0; t < candCount; t++) {
                const absA = this.candAbsA[t];
                if (this.candDj[t] <= thetaMax * absA + 1e-14) {
                    if (absA > bestAbs) {
                        bestAbs = absA;
                        bestVar = this.candCol[t];
                    }
                    if (allBoxed) {
                        if (this.candBoxed[t] === 1) {
                            groupFlipDelta += absA * this.candWidth[t];
                        } else {
                            allBoxed = false;
                        }
                    }
                }
            }

            if (!allBoxed || groupFlipDelta >= remDelta - PRIMAL_TOL) {
                return bestVar;
            }

            // Flip every variable in the Harris group and compact remaining candidates
            let write = 0;
            for (let t = 0; t < candCount; t++) {
                const absA = this.candAbsA[t];
                if (this.candDj[t] <= thetaMax * absA + 1e-14) {
                    if (this.flipCount >= this.flipBuf.length) {
                        const grown = new Int32Array(this.flipBuf.length * 2);
                        grown.set(this.flipBuf);
                        this.flipBuf = grown;
                    }
                    this.flipBuf[this.flipCount++] = this.candCol[t];
                } else {
                    this.candCol[write] = this.candCol[t];
                    this.candAbsA[write] = absA;
                    this.candDj[write] = this.candDj[t];
                    this.candBoxed[write] = this.candBoxed[t];
                    this.candWidth[write] = this.candWidth[t];
                    write++;
                }
            }
            remDelta -= groupFlipDelta;
            candCount = write;

            if (candCount === 0) {
                return -1;
            }
        }

        return -1;
    }

    /** Apply BFRT bound flips to nonbasic statuses and update x_B with a single FTRAN. */
    private applyFlips(lower: Float64Array, upper: Float64Array, isPhase1: boolean): void {
        const lp = this.lp;
        const n = this.n;
        const rhs = this.flipRhsVal;
        const rhsIdx = this.flipRhsIdx;
        let rhsNnz = 0;

        for (let f = 0; f < this.flipCount; f++) {
            const j = this.flipBuf[f];
            let dx = 0;
            if (this.varStatus[j] === AT_LOWER) {
                dx = upper[j] - lower[j];
                this.varStatus[j] = AT_UPPER;
                if (isPhase1 && lp.lower[j] === -Infinity && lower[j] > -Infinity) {
                    lower[j] = -Infinity;
                }
            } else {
                dx = lower[j] - upper[j];
                this.varStatus[j] = AT_LOWER;
                if (isPhase1 && lp.upper[j] === Infinity && upper[j] < Infinity) {
                    upper[j] = Infinity;
                }
            }
            if (dx === 0) continue;

            if (j >= n) {
                const r = j - n;
                if (rhs[r] === 0) rhsIdx[rhsNnz++] = r;
                rhs[r] -= dx; // a_{n+r} = -e_r => a_{n+r} * dx = -dx * e_r
            } else {
                const start = lp.colPtr[j];
                const end = lp.colPtr[j + 1];
                for (let k = start; k < end; k++) {
                    const r = lp.rowIdx[k];
                    if (rhs[r] === 0) rhsIdx[rhsNnz++] = r;
                    rhs[r] += lp.colVal[k] * dx;
                }
            }
        }

        if (rhsNnz === 0) return;
        const dxNnz = this.lu.ftran(rhsIdx, rhs, rhsNnz, this.flipDxVal, this.flipDxIdx);
        for (let k = 0; k < dxNnz; k++) {
            const r = this.flipDxIdx[k];
            this.xBasic[r] -= this.flipDxVal[r];
            this.flipDxVal[r] = 0;
        }
        for (let k = 0; k < rhsNnz; k++) {
            rhs[rhsIdx[k]] = 0;
        }
    }

    /** Exact Forrest-Goldfarb Dual Steepest-Edge (DSE) weight update. */
    private updateDseWeights(
        leaveRow: number,
        pivVal: number,
        rhoNorm2: number,
        colNnz: number
    ): void {
        const invPiv = 1 / pivVal;
        const weights = this.dseWeight;
        const alphaColVal = this.alphaColVal;
        const alphaColIdx = this.alphaColIdx;
        const tauVal = this.tauVal;

        for (let k = 0; k < colNnz; k++) {
            const r = alphaColIdx[k];
            if (r === leaveRow) continue;
            const ratio = alphaColVal[r] * invPiv;
            let nw = weights[r] - 2 * ratio * tauVal[r] + ratio * ratio * rhoNorm2;
            const minW = 1e-4 + 1e-6 * ratio * ratio;
            if (nw < minW || !Number.isFinite(nw)) nw = minW;
            weights[r] = nw;
        }
        let leaveW = rhoNorm2 * invPiv * invPiv;
        if (leaveW < 1e-4 || !Number.isFinite(leaveW)) leaveW = 1e-4;
        weights[leaveRow] = leaveW;
    }

    /** Flip any boxed nonbasic whose reduced cost drifted across zero after refactor. */
    private fixBoxedDualDrift(lower: Float64Array, upper: Float64Array): boolean {
        let flipped = false;
        const N = this.totalVars;
        for (let j = 0; j < N; j++) {
            const st = this.varStatus[j];
            if (st === AT_LOWER && this.rc[j] < -DUAL_TOL * 10 && upper[j] < Infinity) {
                this.varStatus[j] = AT_UPPER;
                flipped = true;
            } else if (st === AT_UPPER && this.rc[j] > DUAL_TOL * 10 && lower[j] > -Infinity) {
                this.varStatus[j] = AT_LOWER;
                flipped = true;
            }
        }
        return flipped;
    }

    private clearSparse(vals: Float64Array, idxs: Int32Array, nnz: number): void {
        for (let k = 0; k < nnz; k++) {
            vals[idxs[k]] = 0;
        }
    }

    /** Build full scaled variable vector (length N = n + m) for given bounds. */
    extractScaledPrimal(lower: Float64Array, upper: Float64Array): Float64Array {
        const x = new Float64Array(this.totalVars);
        for (let j = 0; j < this.totalVars; j++) {
            const r = this.basicRow[j];
            x[j] = r !== -1 ? this.xBasic[r] : this.nonbasicVal(j, lower, upper);
        }
        return x;
    }

    /**
     * Run Dual Phase 1 (boxed recession cone) to obtain a dual-feasible basis
     * or certify dual infeasibility with an improving recession ray.
     */
    runDualPhase1(
        targetLower: Float64Array = this.lp.lower,
        targetUpper: Float64Array = this.lp.upper
    ):
        | { status: "dual_feasible" }
        | { status: "dual_infeasible"; ray: Float64Array }
        | { status: "fallback" } {
        const N = this.totalVars;
        const lp = this.lp;
        const p1Lower = new Float64Array(N);
        const p1Upper = new Float64Array(N);

        for (let j = 0; j < N; j++) {
            const lb = targetLower[j];
            const ub = targetUpper[j];
            const isBasic = this.varStatus[j] === BASIC;
            const dj = this.rc[j];

            if (lb > -Infinity && ub < Infinity) {
                p1Lower[j] = 0;
                p1Upper[j] = 0;
                if (!isBasic) this.varStatus[j] = FIXED;
            } else if (lb > -Infinity) {
                p1Lower[j] = 0;
                if (!isBasic && dj < -DUAL_TOL) {
                    p1Upper[j] = 1;
                    this.varStatus[j] = AT_UPPER;
                } else {
                    p1Upper[j] = Infinity;
                    if (!isBasic) this.varStatus[j] = AT_LOWER;
                }
            } else if (ub < Infinity) {
                p1Upper[j] = 0;
                if (!isBasic && dj > DUAL_TOL) {
                    p1Lower[j] = -1;
                    this.varStatus[j] = AT_LOWER;
                } else {
                    p1Lower[j] = -Infinity;
                    if (!isBasic) this.varStatus[j] = AT_UPPER;
                }
            } else {
                // Free variable: [-1, 1] when initially dual infeasible, else [-Inf, Inf]
                if (!isBasic && dj < -DUAL_TOL) {
                    p1Lower[j] = -1;
                    p1Upper[j] = 1;
                    this.varStatus[j] = AT_UPPER;
                } else if (!isBasic && dj > DUAL_TOL) {
                    p1Lower[j] = -1;
                    p1Upper[j] = 1;
                    this.varStatus[j] = AT_LOWER;
                } else {
                    p1Lower[j] = -Infinity;
                    p1Upper[j] = Infinity;
                    if (!isBasic) this.varStatus[j] = FREE_ZERO;
                }
            }
        }

        this.recomputePrimal(p1Lower, p1Upper);
        const outcome = this.runDualLoop(p1Lower, p1Upper, true, true);
        if (outcome !== "optimal") return { status: "fallback" };

        if (this.isPerturbed) {
            this.removePerturbation(false);
            // Re-tighten any residual dual infeasibility after unperturbing
            let needCleanup = false;
            for (let j = 0; j < N; j++) {
                if (this.varStatus[j] === BASIC) continue;
                const lb = targetLower[j];
                const ub = targetUpper[j];
                const dj = this.rc[j];
                if (lb > -Infinity && ub === Infinity && dj < -DUAL_TOL) {
                    p1Lower[j] = 0;
                    p1Upper[j] = 1;
                    this.varStatus[j] = AT_UPPER;
                    needCleanup = true;
                } else if (lb === -Infinity && ub < Infinity && dj > DUAL_TOL) {
                    p1Lower[j] = -1;
                    p1Upper[j] = 0;
                    this.varStatus[j] = AT_LOWER;
                    needCleanup = true;
                } else if (lb === -Infinity && ub === Infinity && Math.abs(dj) > DUAL_TOL) {
                    p1Lower[j] = -1;
                    p1Upper[j] = 1;
                    this.varStatus[j] = dj < 0 ? AT_UPPER : AT_LOWER;
                    needCleanup = true;
                }
            }
            if (needCleanup) {
                this.recomputePrimal(p1Lower, p1Upper);
                const cleanup = this.runDualLoop(p1Lower, p1Upper, true, false);
                if (cleanup !== "optimal") return { status: "fallback" };
            }
        }

        if (this.lu.etaCount > 0) {
            if (!this.refactorAndRecompute(p1Lower, p1Upper)) return { status: "fallback" };
        }

        // Compute Phase 1 objective c^T x'
        const xRay = this.extractScaledPrimal(p1Lower, p1Upper);
        let p1Obj = 0;
        let maxC = 1;
        for (let j = 0; j < this.n; j++) {
            p1Obj += lp.cost[j] * xRay[j];
            const ac = Math.abs(lp.cost[j]);
            if (ac > maxC) maxC = ac;
        }

        // Check actual dual feasibility on real bounds
        if (this.alignAndCheckDualFeasibility(targetLower, targetUpper)) {
            return { status: "dual_feasible" };
        }

        if (p1Obj < -1e-7 * maxC) {
            return { status: "dual_infeasible", ray: xRay };
        }

        return { status: "fallback" };
    }

    /**
     * Check primal feasibility using zero objective (c = 0) so initial basis is
     * trivially dual feasible. Used to distinguish Unbounded vs Infeasible.
     */
    runFeasibilityCheck(): PhaseOutcome {
        const lp = this.lp;
        this.workCost.fill(0);
        this.isPerturbed = false;
        this.initLogicalBasis();
        for (let j = 0; j < this.n; j++) {
            const lb = lp.lower[j];
            const ub = lp.upper[j];
            if (lb === ub) this.varStatus[j] = FIXED;
            else if (lb > -Infinity) this.varStatus[j] = AT_LOWER;
            else if (ub < Infinity) this.varStatus[j] = AT_UPPER;
            else this.varStatus[j] = FREE_ZERO;
        }
        this.recomputePrimal(lp.lower, lp.upper);
        const outcome = this.runDualLoop(lp.lower, lp.upper, false, true);
        if (outcome === "optimal" && this.isPerturbed) {
            this.removePerturbation(true);
            this.recomputePrimal(lp.lower, lp.upper);
            return this.runDualLoop(lp.lower, lp.upper, false, false);
        }
        return outcome;
    }

    /**
     * Verify primal feasibility, dual feasibility, and zero duality gap in
     * UNSCALED coordinates. Returns unscaled structural x and objective if valid.
     */
    verifyOptimalUnscaled(): { ok: boolean; xOrig: Float64Array; objOrig: number } {
        const lp = this.lp;
        const n = this.n;
        const m = this.m;

        // 1. Unscale structural x and compute primal objective
        const xOrig = new Float64Array(n);
        let primalObj = 0;
        for (let j = 0; j < n; j++) {
            const r = this.basicRow[j];
            let xScaled: number;
            if (r !== -1) {
                xScaled = this.xBasic[r];
            } else {
                xScaled = this.nonbasicVal(j, lp.lower, lp.upper);
            }
            const xj = xScaled * lp.colScale[j];
            if (!Number.isFinite(xj)) return { ok: false, xOrig, objOrig: 0 };
            // Check column bounds
            const lb = lp.origLower[j];
            const ub = lp.origUpper[j];
            const tolL = VERIFY_TOL * (1 + (lb > -Infinity ? Math.abs(lb) : 0));
            const tolU = VERIFY_TOL * (1 + (ub < Infinity ? Math.abs(ub) : 0));
            if (xj < lb - tolL || xj > ub + tolU) {
                return { ok: false, xOrig, objOrig: 0 };
            }
            // Clamp tiny boundary noise
            let cleanX = xj;
            if (lb > -Infinity && cleanX < lb) cleanX = lb;
            if (ub < Infinity && cleanX > ub) cleanX = ub;
            xOrig[j] = cleanX;
            primalObj += lp.origCost[j] * cleanX;
        }

        // 2. Check unscaled row feasibility: rowLb <= A_orig * xOrig <= rowUb
        const rowAct = new Float64Array(m);
        for (let j = 0; j < n; j++) {
            const xj = xOrig[j];
            if (xj === 0) continue;
            const start = lp.colPtr[j];
            const end = lp.colPtr[j + 1];
            for (let k = start; k < end; k++) {
                rowAct[lp.rowIdx[k]] += lp.origColVal[k] * xj;
            }
        }
        for (let i = 0; i < m; i++) {
            const act = rowAct[i];
            const lb = lp.origLower[n + i];
            const ub = lp.origUpper[n + i];
            const tolL = VERIFY_TOL * (1 + (lb > -Infinity ? Math.abs(lb) : 0));
            const tolU = VERIFY_TOL * (1 + (ub < Infinity ? Math.abs(ub) : 0));
            if (act < lb - tolL || act > ub + tolU) {
                return { ok: false, xOrig, objOrig: 0 };
            }
        }

        // 3. Unscale duals y_orig[i] = (rowScale[i] / costScale) * dual[i]
        // and check unscaled dual feasibility + duality gap
        const invCostScale = 1 / lp.costScale;
        const yOrig = new Float64Array(m);
        for (let i = 0; i < m; i++) {
            yOrig[i] = this.dual[i] * lp.rowScale[i] * invCostScale;
            if (!Number.isFinite(yOrig[i])) return { ok: false, xOrig, objOrig: 0 };
        }

        let dualObj = 0;
        for (let j = 0; j < n; j++) {
            let dot = 0;
            const start = lp.colPtr[j];
            const end = lp.colPtr[j + 1];
            for (let k = start; k < end; k++) {
                dot += lp.origColVal[k] * yOrig[lp.rowIdx[k]];
            }
            const dj = lp.origCost[j] - dot;
            const tol = VERIFY_TOL * (1 + Math.abs(lp.origCost[j]) + Math.abs(dot));
            const lb = lp.origLower[j];
            const ub = lp.origUpper[j];
            if (dj > 0) {
                if (lb > -Infinity) dualObj += dj * lb;
                else if (dj > tol) return { ok: false, xOrig, objOrig: 0 };
            } else if (dj < 0) {
                if (ub < Infinity) dualObj += dj * ub;
                else if (dj < -tol) return { ok: false, xOrig, objOrig: 0 };
            }
        }
        for (let i = 0; i < m; i++) {
            const ds = yOrig[i];
            const tol = VERIFY_TOL * (1 + Math.abs(ds));
            const lb = lp.origLower[n + i];
            const ub = lp.origUpper[n + i];
            if (ds > 0) {
                if (lb > -Infinity) dualObj += ds * lb;
                else if (ds > tol) return { ok: false, xOrig, objOrig: 0 };
            } else if (ds < 0) {
                if (ub < Infinity) dualObj += ds * ub;
                else if (ds < -tol) return { ok: false, xOrig, objOrig: 0 };
            }
        }

        const gap =
            Math.abs(primalObj - dualObj) / Math.max(1, Math.abs(primalObj), Math.abs(dualObj));
        if (gap > 1e-4) {
            return { ok: false, xOrig, objOrig: 0 };
        }

        return { ok: true, xOrig, objOrig: primalObj };
    }

    /**
     * Verify a Farkas infeasibility certificate in UNSCALED coordinates.
     * For y_F[i] = leaveSign * rowScale[i] * rho[i], prove:
     *   min_{x in [l_x, u_x]} (A_orig^T y_F)^T x - max_{s in [l_s, u_s]} y_F^T s > 0
     * Wait: check sign! If row p violates LOWER (s=-1): x_{B,p} + alpha_N x_N = 0,
     * multiplying by s=-1: -x_{B,p} + sum (s*alpha_j) x_j = 0.
     * In general: sum_{all j} (y_F^T a_j) x_j = 0 for every feasible x!
     * If max_{x in [l, u]} sum_j (y_F^T a_j) x_j < 0 (or min > 0), then NO feasible x exists!
     */
    verifyInfeasibleUnscaled(): boolean {
        if (this.lastRhoNnz === 0) return false;
        const lp = this.lp;
        const n = this.n;
        const m = this.m;

        // Build unscaled Farkas vector yF[i] = leaveSign * rowScale[i] * rho[i]
        const yF = new Float64Array(m);
        for (let k = 0; k < this.lastRhoNnz; k++) {
            const i = this.lastRhoIdx[k];
            yF[i] = this.lastLeaveSign * lp.rowScale[i] * this.lastRhoVal[k];
        }

        // Compute max and min of sum_j (yF^T a_orig_j) x_j over [origLower, origUpper]
        // (For logicals n+i, a_{n+i} = -e_i so coeff is -yF[i]).
        let maxSum = 0;
        let minSum = 0;
        let maxCoeff = 0;

        for (let j = 0; j < n; j++) {
            let coeff = 0;
            const start = lp.colPtr[j];
            const end = lp.colPtr[j + 1];
            for (let k = start; k < end; k++) {
                coeff += lp.origColVal[k] * yF[lp.rowIdx[k]];
            }
            const ac = Math.abs(coeff);
            if (ac > maxCoeff) maxCoeff = ac;
            if (ac <= 1e-13) continue;
            const lb = lp.origLower[j];
            const ub = lp.origUpper[j];
            if (coeff > 0) {
                maxSum += ub === Infinity ? Infinity : coeff * ub;
                minSum += lb === -Infinity ? -Infinity : coeff * lb;
            } else {
                maxSum += lb === -Infinity ? Infinity : coeff * lb;
                minSum += ub === Infinity ? -Infinity : coeff * ub;
            }
        }
        for (let i = 0; i < m; i++) {
            const coeff = -yF[i];
            const ac = Math.abs(coeff);
            if (ac > maxCoeff) maxCoeff = ac;
            if (ac <= 1e-13) continue;
            const lb = lp.origLower[n + i];
            const ub = lp.origUpper[n + i];
            if (coeff > 0) {
                maxSum += ub === Infinity ? Infinity : coeff * ub;
                minSum += lb === -Infinity ? -Infinity : coeff * lb;
            } else {
                maxSum += lb === -Infinity ? Infinity : coeff * lb;
                minSum += ub === Infinity ? -Infinity : coeff * ub;
            }
        }

        const tol = 1e-6 * Math.max(1, maxCoeff);
        return (
            (Number.isFinite(maxSum) && maxSum < -tol) || (Number.isFinite(minSum) && minSum > tol)
        );
    }

    /**
     * Verify unboundedness in UNSCALED coordinates:
     * 1. Current basis gives a primal feasible point xOrig.
     * 2. Scaled ray `rayScaled` unscales to a valid recession direction r with c^T r < 0.
     */
    verifyUnboundedUnscaled(rayScaled: Float64Array): boolean {
        const lp = this.lp;
        const n = this.n;
        const m = this.m;

        // 1. Check primal feasibility of current solution
        const xOrig = new Float64Array(n);
        for (let j = 0; j < n; j++) {
            const r = this.basicRow[j];
            const xs = r !== -1 ? this.xBasic[r] : this.nonbasicVal(j, lp.lower, lp.upper);
            const xj = xs * lp.colScale[j];
            if (!Number.isFinite(xj)) return false;
            const lb = lp.origLower[j];
            const ub = lp.origUpper[j];
            if (xj < lb - VERIFY_TOL * (1 + (lb > -Infinity ? Math.abs(lb) : 0))) return false;
            if (xj > ub + VERIFY_TOL * (1 + (ub < Infinity ? Math.abs(ub) : 0))) return false;
            xOrig[j] = xj;
        }
        const rowAct = new Float64Array(m);
        for (let j = 0; j < n; j++) {
            const xj = xOrig[j];
            if (xj === 0) continue;
            const start = lp.colPtr[j];
            const end = lp.colPtr[j + 1];
            for (let k = start; k < end; k++) {
                rowAct[lp.rowIdx[k]] += lp.origColVal[k] * xj;
            }
        }
        for (let i = 0; i < m; i++) {
            const lb = lp.origLower[n + i];
            const ub = lp.origUpper[n + i];
            if (rowAct[i] < lb - VERIFY_TOL * (1 + (lb > -Infinity ? Math.abs(lb) : 0)))
                return false;
            if (rowAct[i] > ub + VERIFY_TOL * (1 + (ub < Infinity ? Math.abs(ub) : 0)))
                return false;
        }

        // 2. Check recession ray rOrig: bounds + A_orig * rOrig in row recession cone + c^T r < 0
        const rOrig = new Float64Array(n);
        let rayCost = 0;
        let rayNorm = 0;
        for (let j = 0; j < n; j++) {
            const rj = rayScaled[j] * lp.colScale[j];
            if (!Number.isFinite(rj)) return false;
            rOrig[j] = rj;
            const ar = Math.abs(rj);
            if (ar > rayNorm) rayNorm = ar;
            rayCost += lp.origCost[j] * rj;
        }
        if (rayNorm <= 1e-12 || rayCost >= -1e-7 * rayNorm) return false;

        for (let j = 0; j < n; j++) {
            const rj = rOrig[j];
            const tol = VERIFY_TOL * Math.max(1, rayNorm);
            if (lp.origUpper[j] < Infinity && rj > tol) return false;
            if (lp.origLower[j] > -Infinity && rj < -tol) return false;
        }

        const rRow = new Float64Array(m);
        for (let j = 0; j < n; j++) {
            const rj = rOrig[j];
            if (rj === 0) continue;
            const start = lp.colPtr[j];
            const end = lp.colPtr[j + 1];
            for (let k = start; k < end; k++) {
                rRow[lp.rowIdx[k]] += lp.origColVal[k] * rj;
            }
        }
        for (let i = 0; i < m; i++) {
            const tol = VERIFY_TOL * Math.max(1, rayNorm);
            if (lp.origUpper[n + i] < Infinity && rRow[i] > tol) return false;
            if (lp.origLower[n + i] > -Infinity && rRow[i] < -tol) return false;
        }

        return true;
    }
}

function formatRounded(val: number, precision: number): number {
    if (Math.abs(val) <= precision * 0.5) return 0;
    if (Math.abs(val) >= 1e7) return val;
    const coeff = Math.round(1 / precision);
    return Math.round((Number.EPSILON + val) * coeff) / coeff;
}

function buildOptimalResult(
    lp: SparseLP,
    xOrig: Float64Array,
    objOrig: number,
    precision: number
): SolveResult {
    const reportedObj = lp.isMinimization ? objOrig : -objOrig;
    const result: SolveResult = {
        feasible: true,
        result: formatRounded(reportedObj, precision),
        bounded: true,
    };
    for (let j = 0; j < lp.n; j++) {
        const rounded = formatRounded(xOrig[j], precision);
        if (rounded !== 0) {
            result[lp.varNames[j]] = rounded;
        }
    }
    return result;
}

/** Solve trivial LP with m = 0 (all constraints empty or folded into column bounds). */
function solveZeroRowLP(lp: SparseLP, precision: number): SolveResult {
    const xOrig = new Float64Array(lp.n);
    let objOrig = 0;
    for (let j = 0; j < lp.n; j++) {
        const c = lp.origCost[j];
        const lb = lp.origLower[j];
        const ub = lp.origUpper[j];
        if (c > 0) {
            if (lb === -Infinity) {
                return {
                    feasible: true,
                    result: lp.isMinimization ? -Infinity : Infinity,
                    bounded: false,
                };
            }
            xOrig[j] = lb;
        } else if (c < 0) {
            if (ub === Infinity) {
                return {
                    feasible: true,
                    result: lp.isMinimization ? -Infinity : Infinity,
                    bounded: false,
                };
            }
            xOrig[j] = ub;
        } else {
            if (lb <= 0 && ub >= 0) xOrig[j] = 0;
            else if (lb > -Infinity) xOrig[j] = lb;
            else xOrig[j] = ub;
        }
        objOrig += c * xOrig[j];
    }
    return buildOptimalResult(lp, xOrig, objOrig, precision);
}

/**
 * Solve a pure JSON LP using the Sparse Revised Dual Simplex engine.
 * Returns a SolveResult matching `solver.Solve()`, or `null` if the problem
 * should safely fall back to the dense simplex engine.
 */
export function solveSparseModel(model: ModelDefinition, precision = 1e-8): SolveResult | null {
    const compiled = compileSparseLP(model);
    if (compiled.status === "fallback") return null;
    if (compiled.status === "infeasible") {
        return { feasible: false, result: 0, bounded: true };
    }

    const lp = compiled.lp;
    if (lp.m === 0) {
        return solveZeroRowLP(lp, precision);
    }

    const timeoutMs = model.options?.timeout ?? model.timeout;
    const state = new DualSimplexState(lp, timeoutMs);
    state.initLogicalBasis();

    // ---- Phase 1 (only if initial basis is not dual feasible) ----
    const initiallyDualFeasible = state.alignAndCheckDualFeasibility(lp.lower, lp.upper);
    if (!initiallyDualFeasible) {
        const p1 = state.runDualPhase1();
        if (p1.status === "fallback") return null;
        if (p1.status === "dual_infeasible") {
            const feas = state.runFeasibilityCheck();
            if (feas === "optimal") {
                if (state.verifyUnboundedUnscaled(p1.ray)) {
                    return {
                        feasible: true,
                        result: lp.isMinimization ? -Infinity : Infinity,
                        bounded: false,
                    };
                }
                return null;
            }
            if (feas === "infeasible") {
                if (state.verifyInfeasibleUnscaled()) {
                    return { feasible: false, result: 0, bounded: true };
                }
                return null;
            }
            return null;
        }
    }

    // ---- Phase 2 (Dual Simplex on real bounds & objective) ----
    state.recomputePrimal(lp.lower, lp.upper);

    for (let cleanAttempt = 0; cleanAttempt < 3; cleanAttempt++) {
        const outcome = state.runDualLoop(lp.lower, lp.upper, false, cleanAttempt === 0);
        if (outcome === "fallback") return null;

        if (outcome === "infeasible") {
            if (state.isPerturbed) {
                state.removePerturbation(false);
                if (!state.refactorAndRecompute(lp.lower, lp.upper)) return null;
                if (state.alignAndCheckDualFeasibility(lp.lower, lp.upper)) {
                    state.recomputePrimal(lp.lower, lp.upper);
                    continue;
                }
                return null;
            }
            if (state.verifyInfeasibleUnscaled()) {
                return { feasible: false, result: 0, bounded: true };
            }
            return null;
        }

        // Optimal reached! Unperturb if perturbation was active.
        if (state.isPerturbed) {
            state.removePerturbation(false);
            if (!state.refactorAndRecompute(lp.lower, lp.upper)) return null;
            if (state.alignAndCheckDualFeasibility(lp.lower, lp.upper)) {
                state.recomputePrimal(lp.lower, lp.upper);
                // Re-check primal feasibility (may already be optimal)
                continue;
            }
            // Unperturbing revealed slight dual infeasibility -> clean up via Phase 1
            const p1Clean = state.runDualPhase1();
            if (p1Clean.status === "dual_feasible") {
                state.recomputePrimal(lp.lower, lp.upper);
                continue;
            }
            return null;
        }

        // Final unscaled verification!
        const verified = state.verifyOptimalUnscaled();
        if (verified.ok) {
            return buildOptimalResult(lp, verified.xOrig, verified.objOrig, precision);
        }

        // One refactor+retry if verification failed
        if (cleanAttempt === 0) {
            if (!state.refactorAndRecompute(lp.lower, lp.upper)) return null;
            if (!state.alignAndCheckDualFeasibility(lp.lower, lp.upper)) return null;
            state.recomputePrimal(lp.lower, lp.upper);
            continue;
        }
        return null;
    }

    return null;
}

/** Compact basis snapshot (~4*m + N bytes) for warm-starting B&B tree nodes. */
export interface BasisSnapshot {
    basicVars: Int32Array;
    varStatus: Uint8Array;
    dseWeight?: Float64Array;
}

/** Extracted sparse simplex tableau row `x_{B,i} + sum alpha_j x_j = 0` (scaled). */
export interface TableauRow {
    basicVar: number;
    rhsScaled: number;
    indices: Int32Array;
    values: Float64Array;
    nnz: number;
}

export type RootLPStatus = "optimal" | "infeasible" | "unbounded" | "fallback";
export type WarmDualStatus = "optimal" | "infeasible" | "cutoff" | "iter_limit" | "fallback";

/** Outcome of a capped dual-simplex strong-branching probe. */
export interface ProbeResult {
    status: WarmDualStatus;
    dualBoundOrig: number;
    iters: number;
    isIntegerFeasible: boolean;
    xOrig?: Float64Array;
}

/**
 * Reusable warm-started Sparse Dual Revised Simplex session for Branch-and-Cut.
 *
 * Keeps the LU factorization, basis, reduced costs, and DSE weights hot across
 * child nodes, cut rounds, and strong-branching probes.
 */
export class SparseSimplexSession {
    lp: SparseLP;
    private state: DualSimplexState;
    workLower: Float64Array;
    workUpper: Float64Array;
    origWorkLower: Float64Array;
    origWorkUpper: Float64Array;
    totalPivots = 0;

    // Reusable zero-allocation probe backup buffers
    private probeBasicVars: Int32Array;
    private probeVarStatus: Uint8Array;
    private probeXBasic: Float64Array;
    private probeDual: Float64Array;
    private probeRc: Float64Array;
    private probeDseWeight: Float64Array;

    constructor(lp: SparseLP, deadline = Infinity) {
        this.lp = lp;
        const timeoutMs = Number.isFinite(deadline)
            ? Math.max(1, deadline - Date.now())
            : undefined;
        this.state = new DualSimplexState(lp, timeoutMs);
        this.state.deadline = deadline;

        this.workLower = new Float64Array(lp.lower);
        this.workUpper = new Float64Array(lp.upper);
        this.origWorkLower = new Float64Array(lp.origLower.subarray(0, lp.n));
        this.origWorkUpper = new Float64Array(lp.origUpper.subarray(0, lp.n));

        this.probeBasicVars = new Int32Array(lp.m);
        this.probeVarStatus = new Uint8Array(lp.totalVars);
        this.probeXBasic = new Float64Array(lp.m);
        this.probeDual = new Float64Array(lp.m);
        this.probeRc = new Float64Array(lp.totalVars);
        this.probeDseWeight = new Float64Array(lp.m);
    }

    get basicVars(): Int32Array {
        return this.state.basicVars;
    }

    get basicRow(): Int32Array {
        return this.state.basicRow;
    }

    get varStatus(): Uint8Array {
        return this.state.varStatus;
    }

    get xBasic(): Float64Array {
        return this.state.xBasic;
    }

    get etaCount(): number {
        return this.state.lu.etaCount;
    }

    setDeadline(deadline: number): void {
        this.state.deadline = deadline;
    }

    /** Solve the initial root LP from an all-logical basis. */
    solveRoot(): RootLPStatus {
        const lp = this.lp;
        const state = this.state;
        const prevIter = state.totalIter;
        state.initLogicalBasis();

        const initiallyDualFeasible = state.alignAndCheckDualFeasibility(
            this.workLower,
            this.workUpper
        );
        if (!initiallyDualFeasible) {
            const p1 = state.runDualPhase1(this.workLower, this.workUpper);
            if (p1.status === "fallback") {
                this.totalPivots += state.totalIter - prevIter;
                return "fallback";
            }
            if (p1.status === "dual_infeasible") {
                const feas = state.runFeasibilityCheck();
                this.totalPivots += state.totalIter - prevIter;
                if (feas === "optimal") {
                    return state.verifyUnboundedUnscaled(p1.ray) ? "unbounded" : "fallback";
                }
                if (feas === "infeasible") {
                    return state.verifyInfeasibleUnscaled() ? "infeasible" : "fallback";
                }
                return "fallback";
            }
        }

        state.recomputePrimal(this.workLower, this.workUpper);

        for (let cleanAttempt = 0; cleanAttempt < 3; cleanAttempt++) {
            const outcome = state.runDualLoop(
                this.workLower,
                this.workUpper,
                false,
                cleanAttempt === 0
            );
            if (outcome === "fallback" || outcome === "iter_limit") {
                this.totalPivots += state.totalIter - prevIter;
                return "fallback";
            }
            if (outcome === "infeasible") {
                if (state.isPerturbed) {
                    state.removePerturbation(false);
                    if (!state.refactorAndRecompute(this.workLower, this.workUpper)) {
                        this.totalPivots += state.totalIter - prevIter;
                        return "fallback";
                    }
                    if (state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
                        state.recomputePrimal(this.workLower, this.workUpper);
                        continue;
                    }
                    this.totalPivots += state.totalIter - prevIter;
                    return "fallback";
                }
                this.totalPivots += state.totalIter - prevIter;
                return state.verifyInfeasibleUnscaled() ? "infeasible" : "fallback";
            }

            if (state.isPerturbed) {
                state.removePerturbation(false);
                if (!state.refactorAndRecompute(this.workLower, this.workUpper)) {
                    this.totalPivots += state.totalIter - prevIter;
                    return "fallback";
                }
                if (state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
                    state.recomputePrimal(this.workLower, this.workUpper);
                    continue;
                }
                const p1Clean = state.runDualPhase1(this.workLower, this.workUpper);
                if (p1Clean.status === "dual_feasible") {
                    state.recomputePrimal(this.workLower, this.workUpper);
                    continue;
                }
                this.totalPivots += state.totalIter - prevIter;
                return "fallback";
            }

            const verified = state.verifyOptimalUnscaled();
            if (verified.ok) {
                this.totalPivots += state.totalIter - prevIter;
                return "optimal";
            }
            if (cleanAttempt === 0) {
                if (!state.refactorAndRecompute(this.workLower, this.workUpper)) {
                    this.totalPivots += state.totalIter - prevIter;
                    return "fallback";
                }
                if (!state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
                    this.totalPivots += state.totalIter - prevIter;
                    return "fallback";
                }
                state.recomputePrimal(this.workLower, this.workUpper);
                continue;
            }
            this.totalPivots += state.totalIter - prevIter;
            return "fallback";
        }
        this.totalPivots += state.totalIter - prevIter;
        return lp.m >= 0 ? "fallback" : "fallback";
    }

    /**
     * Re-optimize from the current dual-feasible basis after bound tightenings
     * or cut additions, skipping Phase 1 and supporting early dual objective cutoff.
     */
    solveWarmDual(opts?: {
        maxIters?: number;
        cutoffOrig?: number;
        skipExitRefactor?: boolean;
    }): WarmDualStatus {
        const state = this.state;
        const lp = this.lp;
        const maxIters = opts?.maxIters ?? Math.max(4000, (lp.m + lp.n) * 4);
        const cutoffScaled =
            opts?.cutoffOrig !== undefined && Number.isFinite(opts.cutoffOrig)
                ? opts.cutoffOrig * lp.costScale
                : Infinity;
        const skipExitRefactor = opts?.skipExitRefactor ?? true;

        state.singularRepairs = 0;
        const startIter = state.totalIter;
        state.maxIter = startIter + maxIters;

        for (let attempt = 0; attempt < 2; attempt++) {
            const outcome = state.runDualLoop(
                this.workLower,
                this.workUpper,
                false,
                attempt === 0,
                {
                    cutoffScaled,
                    maxLoopIters: maxIters,
                    skipExitRefactor,
                }
            );

            if (outcome === "cutoff") {
                this.totalPivots += state.totalIter - startIter;
                return "cutoff";
            }
            if (outcome === "iter_limit" || outcome === "fallback") {
                if (state.isPerturbed) {
                    state.removePerturbation(false);
                }
                this.totalPivots += state.totalIter - startIter;
                return outcome;
            }
            if (outcome === "infeasible") {
                if (state.isPerturbed) {
                    state.removePerturbation(false);
                    if (!state.refactorAndRecompute(this.workLower, this.workUpper)) {
                        this.totalPivots += state.totalIter - startIter;
                        return "fallback";
                    }
                    if (state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
                        state.recomputePrimal(this.workLower, this.workUpper);
                        continue;
                    }
                    this.totalPivots += state.totalIter - startIter;
                    return "fallback";
                }
                this.totalPivots += state.totalIter - startIter;
                return "infeasible";
            }

            // Optimal: remove perturbation if it was activated during this node
            if (state.isPerturbed) {
                state.removePerturbation(false);
                if (!state.refactorAndRecompute(this.workLower, this.workUpper)) {
                    this.totalPivots += state.totalIter - startIter;
                    return "fallback";
                }
                if (state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
                    state.recomputePrimal(this.workLower, this.workUpper);
                    continue;
                }
                const p1 = state.runDualPhase1(this.workLower, this.workUpper);
                if (p1.status === "dual_feasible") {
                    state.recomputePrimal(this.workLower, this.workUpper);
                    continue;
                }
                this.totalPivots += state.totalIter - startIter;
                return "fallback";
            }

            this.totalPivots += state.totalIter - startIter;
            return "optimal";
        }

        this.totalPivots += state.totalIter - startIter;
        return "fallback";
    }

    /** Force a clean LU refactor + primal/dual recomputation on current working bounds. */
    cleanRefactor(): boolean {
        const ok = this.state.refactorAndRecompute(this.workLower, this.workUpper);
        if (!ok) return false;
        if (!this.state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
            return false;
        }
        this.state.recomputePrimal(this.workLower, this.workUpper);
        return true;
    }

    /** Capture a lightweight basis snapshot (~4*m + N bytes). */
    snapshotBasis(includeDse = false): BasisSnapshot {
        const snap: BasisSnapshot = {
            basicVars: new Int32Array(this.state.basicVars),
            varStatus: new Uint8Array(this.state.varStatus),
        };
        if (includeDse) {
            snap.dseWeight = new Float64Array(this.state.dseWeight);
        }
        return snap;
    }

    /**
     * Reset working bounds to root bounds + node overrides and restore a basis snapshot.
     * If `snap` is null, keeps the currently factored dual-feasible basis (zero refactor!).
     * Returns `"infeasible"` if overrides conflict with root bounds, `"ok"`, or `"fallback"`.
     */
    restoreBasisAndBounds(
        snap: BasisSnapshot | null,
        cols: Int32Array,
        lbsOrig: Float64Array,
        ubsOrig: Float64Array
    ): "ok" | "infeasible" | "fallback" {
        const lp = this.lp;
        const state = this.state;
        const n = lp.n;
        const m = lp.m;

        this.workLower.set(lp.lower);
        this.workUpper.set(lp.upper);
        this.origWorkLower.set(lp.origLower.subarray(0, n));
        this.origWorkUpper.set(lp.origUpper.subarray(0, n));

        for (let k = 0; k < cols.length; k++) {
            const j = cols[k];
            const lb = lbsOrig[k] > this.origWorkLower[j] ? lbsOrig[k] : this.origWorkLower[j];
            const ub = ubsOrig[k] < this.origWorkUpper[j] ? ubsOrig[k] : this.origWorkUpper[j];
            if (lb > ub + 1e-7) return "infeasible";
            const cleanUb = lb > ub ? lb : ub;
            this.origWorkLower[j] = lb;
            this.origWorkUpper[j] = cleanUb;
            const cs = lp.colScale[j];
            this.workLower[j] = lb === -Infinity ? -Infinity : lb / cs;
            this.workUpper[j] = cleanUb === Infinity ? Infinity : cleanUb / cs;
        }

        if (state.isPerturbed) {
            state.removePerturbation(false);
        }

        if (snap !== null && snap.basicVars.length === m) {
            state.basicRow.fill(-1);
            state.basicVars.set(snap.basicVars);
            for (let i = 0; i < m; i++) {
                state.basicRow[state.basicVars[i]] = i;
            }
            state.varStatus.set(snap.varStatus);
            if (snap.dseWeight && snap.dseWeight.length === m) {
                state.dseWeight.set(snap.dseWeight);
            } else {
                state.dseWeight.fill(1);
            }

            if (!state.refactorAndRecompute(this.workLower, this.workUpper)) {
                return "fallback";
            }
            if (!state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
                const p1 = state.runDualPhase1(this.workLower, this.workUpper);
                if (p1.status !== "dual_feasible") return "fallback";
            }
            state.recomputePrimal(this.workLower, this.workUpper);
            return "ok";
        }

        // Reuse already-factored basis with zero refactorization!
        if (!state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
            if (!state.refactorAndRecompute(this.workLower, this.workUpper)) return "fallback";
            if (!state.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
                const p1 = state.runDualPhase1(this.workLower, this.workUpper);
                if (p1.status !== "dual_feasible") return "fallback";
            }
        }
        state.recomputePrimal(this.workLower, this.workUpper);
        return "ok";
    }

    /**
     * Tighten a single structural column's unscaled bounds in-place during a dive,
     * preserving dual feasibility with ZERO LU refactorization (at most 1 FTRAN).
     */
    applyColBoundOrig(col: number, newLbOrig: number, newUbOrig: number): boolean {
        const lb = newLbOrig > this.origWorkLower[col] ? newLbOrig : this.origWorkLower[col];
        const ub = newUbOrig < this.origWorkUpper[col] ? newUbOrig : this.origWorkUpper[col];
        if (lb > ub + 1e-7) return false;
        const cleanUb = lb > ub ? lb : ub;
        if (lb === this.origWorkLower[col] && cleanUb === this.origWorkUpper[col]) {
            return true;
        }

        const state = this.state;
        const cs = this.lp.colScale[col];
        const newLbS = lb === -Infinity ? -Infinity : lb / cs;
        const newUbS = cleanUb === Infinity ? Infinity : cleanUb / cs;

        const st = state.varStatus[col];
        if (st === BASIC) {
            this.origWorkLower[col] = lb;
            this.origWorkUpper[col] = cleanUb;
            this.workLower[col] = newLbS;
            this.workUpper[col] = newUbS;
            return true;
        }

        const oldVal = state.nonbasicVal(col, this.workLower, this.workUpper);
        this.origWorkLower[col] = lb;
        this.origWorkUpper[col] = cleanUb;
        this.workLower[col] = newLbS;
        this.workUpper[col] = newUbS;

        if (newLbS === newUbS) {
            state.varStatus[col] = FIXED;
        } else if (st === FREE_ZERO) {
            if (newLbS > -Infinity && newUbS < Infinity) {
                state.varStatus[col] = state.rc[col] >= 0 ? AT_LOWER : AT_UPPER;
            } else if (newLbS > -Infinity) {
                state.varStatus[col] = AT_LOWER;
            } else if (newUbS < Infinity) {
                state.varStatus[col] = AT_UPPER;
            }
        }

        const newVal = state.nonbasicVal(col, this.workLower, this.workUpper);
        const dx = newVal - oldVal;
        if (dx !== 0) {
            state.applyNonbasicDelta(col, dx);
        }
        return true;
    }

    /** Permanently tighten global root bounds for column `col` (e.g., root FBBT / RC fixing). */
    tightenRootBoundsOrig(col: number, newLbOrig: number, newUbOrig: number): boolean {
        const lp = this.lp;
        const lb = newLbOrig > lp.origLower[col] ? newLbOrig : lp.origLower[col];
        const ub = newUbOrig < lp.origUpper[col] ? newUbOrig : lp.origUpper[col];
        if (lb > ub + 1e-7) return false;
        const cleanUb = lb > ub ? lb : ub;
        lp.origLower[col] = lb;
        lp.origUpper[col] = cleanUb;
        const cs = lp.colScale[col];
        lp.lower[col] = lb === -Infinity ? -Infinity : lb / cs;
        lp.upper[col] = cleanUb === Infinity ? Infinity : cleanUb / cs;
        return this.applyColBoundOrig(col, lb, cleanUb);
    }

    /** Extract unscaled structural primal solution `x_orig[0..n-1]`. */
    getUnscaledPrimal(out?: Float64Array): Float64Array {
        const lp = this.lp;
        const n = lp.n;
        const state = this.state;
        const xOrig = out ?? new Float64Array(n);
        for (let j = 0; j < n; j++) {
            const r = state.basicRow[j];
            const xs =
                r !== -1 ? state.xBasic[r] : state.nonbasicVal(j, this.workLower, this.workUpper);
            let xj = xs * lp.colScale[j];
            const lb = this.origWorkLower[j];
            const ub = this.origWorkUpper[j];
            if (lb > -Infinity && xj < lb && lb - xj < 1e-6 * (1 + Math.abs(lb))) xj = lb;
            if (ub < Infinity && xj > ub && xj - ub < 1e-6 * (1 + Math.abs(ub))) xj = ub;
            xOrig[j] = xj;
        }
        return xOrig;
    }

    /** Current unscaled minimization objective (excluding `lp.objOffset`). */
    getUnscaledObjective(): number {
        const lp = this.lp;
        const n = lp.n;
        const state = this.state;
        let obj = 0;
        for (let j = 0; j < n; j++) {
            const c = lp.origCost[j];
            if (c === 0) continue;
            const r = state.basicRow[j];
            const xs =
                r !== -1 ? state.xBasic[r] : state.nonbasicVal(j, this.workLower, this.workUpper);
            obj += c * xs * lp.colScale[j];
        }
        return obj;
    }

    /** Compute unscaled reduced costs `rcOrig[0..n-1]`. */
    getUnscaledReducedCosts(out?: Float64Array): Float64Array {
        const lp = this.lp;
        const n = lp.n;
        const rcOrig = out ?? new Float64Array(n);
        const invCostScale = 1 / lp.costScale;
        for (let j = 0; j < n; j++) {
            rcOrig[j] = (this.state.rc[j] * invCostScale) / lp.colScale[j];
        }
        return rcOrig;
    }

    /** Extract sparse tableau row `i` via BTRAN + CSR for GMI separation. */
    getTableauRow(basicRowIdx: number): TableauRow | null {
        return this.state.extractTableauRow(basicRowIdx);
    }

    /**
     * Append global cutting planes `a^T x <= rhs` to the root LP, placing each new
     * cut's slack in the basis to preserve immediate dual feasibility.
     */
    addCutRows(cuts: SparseCutRow[]): boolean {
        if (cuts.length === 0) return true;
        const oldM = this.lp.m;
        const oldN = this.lp.n;
        const oldBasicVars = this.state.basicVars;
        const oldVarStatus = this.state.varStatus;
        const oldDse = this.state.dseWeight;
        const deadline = this.state.deadline;
        const prevIter = this.state.totalIter;

        const newLp = appendCutRowsToSparseLP(this.lp, cuts);
        const newM = newLp.m;
        const newState = new DualSimplexState(newLp);
        newState.deadline = deadline;
        newState.totalIter = prevIter;

        // Transfer basis: old basic variables in slots 0..oldM-1, new cut slacks in oldM..newM-1
        newState.basicRow.fill(-1);
        newState.varStatus.set(oldVarStatus);
        for (let i = 0; i < oldM; i++) {
            const v = oldBasicVars[i];
            newState.basicVars[i] = v;
            newState.basicRow[v] = i;
            newState.dseWeight[i] = oldDse[i];
        }
        for (let c = 0; c < cuts.length; c++) {
            const slot = oldM + c;
            const slackVar = oldN + slot;
            newState.basicVars[slot] = slackVar;
            newState.basicRow[slackVar] = slot;
            newState.varStatus[slackVar] = BASIC;
            newState.dseWeight[slot] = 1;
        }

        this.lp = newLp;
        this.state = newState;
        this.workLower = new Float64Array(newLp.lower);
        this.workUpper = new Float64Array(newLp.upper);
        this.origWorkLower = new Float64Array(newLp.origLower.subarray(0, oldN));
        this.origWorkUpper = new Float64Array(newLp.origUpper.subarray(0, oldN));
        this.resizeProbeBuffers(newM, newLp.totalVars);

        if (!newState.refactorAndRecompute(this.workLower, this.workUpper)) {
            return false;
        }
        if (!newState.alignAndCheckDualFeasibility(this.workLower, this.workUpper)) {
            const p1 = newState.runDualPhase1(this.workLower, this.workUpper);
            if (p1.status !== "dual_feasible") return false;
            newState.recomputePrimal(this.workLower, this.workUpper);
        }
        return true;
    }

    /**
     * Remove inactive cut rows (`i >= origRowCount`) whose slack is BASIC with
     * strictly positive slack, preserving dual feasibility identically.
     */
    purgeInactiveCuts(origRowCount: number, slackTol = 1e-5): number {
        const lp = this.lp;
        const oldM = lp.m;
        const n = lp.n;
        if (oldM <= origRowCount) return 0;

        const state = this.state;
        const keepMask = new Uint8Array(oldM).fill(1);
        let removed = 0;
        for (let i = origRowCount; i < oldM; i++) {
            const lv = n + i;
            const slot = state.basicRow[lv];
            if (slot !== -1) {
                const slack = this.workUpper[lv] - state.xBasic[slot];
                if (slack > slackTol) {
                    keepMask[i] = 0;
                    removed++;
                }
            }
        }
        if (removed === 0) return 0;

        const { lp: newLp, oldToNewRow } = removeRowsFromSparseLP(lp, keepMask);
        const newM = newLp.m;
        const newState = new DualSimplexState(newLp);
        newState.deadline = state.deadline;
        newState.totalIter = state.totalIter;

        // Remap surviving basic variables and nonbasic statuses
        newState.basicRow.fill(-1);
        for (let j = 0; j < n; j++) {
            newState.varStatus[j] = state.varStatus[j];
        }
        for (let i = 0; i < oldM; i++) {
            const nr = oldToNewRow[i];
            if (nr !== -1) {
                newState.varStatus[n + nr] = state.varStatus[n + i];
            }
        }

        let newSlot = 0;
        for (let slot = 0; slot < oldM; slot++) {
            const v = state.basicVars[slot];
            if (v >= n) {
                const oldRow = v - n;
                const nr = oldToNewRow[oldRow];
                if (nr === -1) continue; // dropped basic slack!
                const nv = n + nr;
                newState.basicVars[newSlot] = nv;
                newState.basicRow[nv] = newSlot;
                newState.varStatus[nv] = BASIC;
                newState.dseWeight[newSlot] = state.dseWeight[slot];
                newSlot++;
            } else {
                newState.basicVars[newSlot] = v;
                newState.basicRow[v] = newSlot;
                newState.varStatus[v] = BASIC;
                newState.dseWeight[newSlot] = state.dseWeight[slot];
                newSlot++;
            }
        }

        if (newSlot !== newM) return 0;

        this.lp = newLp;
        this.state = newState;
        this.workLower = new Float64Array(newLp.lower);
        this.workUpper = new Float64Array(newLp.upper);
        this.origWorkLower = new Float64Array(newLp.origLower.subarray(0, n));
        this.origWorkUpper = new Float64Array(newLp.origUpper.subarray(0, n));
        this.resizeProbeBuffers(newM, newLp.totalVars);

        if (!newState.refactorAndRecompute(this.workLower, this.workUpper)) {
            return 0;
        }
        newState.alignAndCheckDualFeasibility(this.workLower, this.workUpper);
        newState.recomputePrimal(this.workLower, this.workUpper);
        return removed;
    }

    /**
     * Perform a fast capped dual-simplex probe for strong branching with ZERO
     * LU refactorization on restore (via append-only PFI eta rollback).
     */
    // eslint-disable-next-line max-params
    probeBound(
        col: number,
        newLbOrig: number,
        newUbOrig: number,
        maxIters: number,
        cutoffOrig: number,
        parentObjOrig: number
    ): ProbeResult {
        const state = this.state;
        const lp = this.lp;
        const m = lp.m;

        // If too many etas are already accumulated, do one clean refactor before probing
        // so probes have plenty of headroom without hitting shouldRefactor immediately.
        if (state.lu.etaCount > Math.floor(Math.min(100, Math.max(40, Math.floor(m / 4))) * 0.5)) {
            if (!this.cleanRefactor()) {
                return {
                    status: "fallback",
                    dualBoundOrig: parentObjOrig,
                    iters: 0,
                    isIntegerFeasible: false,
                };
            }
        }

        const etaCp = state.lu.getEtaCheckpoint();
        this.probeBasicVars.set(state.basicVars);
        this.probeVarStatus.set(state.varStatus);
        this.probeXBasic.set(state.xBasic);
        this.probeDual.set(state.dual);
        this.probeRc.set(state.rc);
        this.probeDseWeight.set(state.dseWeight);

        const oldOrigLb = this.origWorkLower[col];
        const oldOrigUb = this.origWorkUpper[col];
        const oldScaledLb = this.workLower[col];
        const oldScaledUb = this.workUpper[col];

        const startIter = state.totalIter;
        let status: WarmDualStatus = "optimal";
        let dualBoundOrig = parentObjOrig;
        let isIntegerFeasible = false;
        let xOrig: Float64Array | undefined;

        if (!this.applyColBoundOrig(col, newLbOrig, newUbOrig)) {
            status = "infeasible";
            dualBoundOrig = Infinity;
        } else {
            state.maxIter = startIter + maxIters + 1;
            const cutoffScaled = Number.isFinite(cutoffOrig) ? cutoffOrig * lp.costScale : Infinity;
            const outcome = state.runDualLoop(this.workLower, this.workUpper, false, false, {
                cutoffScaled,
                maxLoopIters: maxIters,
                noRefactor: true,
                skipExitRefactor: true,
            });
            status = outcome;

            if (outcome === "infeasible") {
                dualBoundOrig = Infinity;
            } else if (outcome === "cutoff") {
                dualBoundOrig = cutoffOrig;
            } else if (outcome === "optimal") {
                dualBoundOrig = this.getUnscaledObjective();
                const intVars = lp.intVars;
                if (intVars) {
                    let allInt = true;
                    for (let k = 0; k < intVars.length; k++) {
                        const j = intVars[k];
                        const r = state.basicRow[j];
                        const xs =
                            r !== -1
                                ? state.xBasic[r]
                                : state.nonbasicVal(j, this.workLower, this.workUpper);
                        const xj = xs * lp.colScale[j];
                        if (Math.abs(xj - Math.round(xj)) > 1e-5) {
                            allInt = false;
                            break;
                        }
                    }
                    if (allInt) {
                        isIntegerFeasible = true;
                        xOrig = this.getUnscaledPrimal();
                    }
                }
            } else {
                const dObj = state.computeDualObjective(this.workLower, this.workUpper, false);
                if (dObj > -Infinity) {
                    const est = dObj / lp.costScale;
                    if (est > dualBoundOrig) dualBoundOrig = est;
                }
            }
        }

        const iters = state.totalIter - startIter;
        this.totalPivots += iters;

        // Instant zero-refactor rollback!
        this.origWorkLower[col] = oldOrigLb;
        this.origWorkUpper[col] = oldOrigUb;
        this.workLower[col] = oldScaledLb;
        this.workUpper[col] = oldScaledUb;

        for (let i = 0; i < m; i++) {
            state.basicRow[state.basicVars[i]] = -1;
        }
        state.basicVars.set(this.probeBasicVars);
        for (let i = 0; i < m; i++) {
            state.basicRow[state.basicVars[i]] = i;
        }
        state.varStatus.set(this.probeVarStatus);
        state.xBasic.set(this.probeXBasic);
        state.dual.set(this.probeDual);
        state.rc.set(this.probeRc);
        state.dseWeight.set(this.probeDseWeight);
        state.lu.rollbackEtas(etaCp.etaCount, etaCp.etaNnz);

        return { status, dualBoundOrig, iters, isIntegerFeasible, xOrig };
    }

    private resizeProbeBuffers(m: number, totalVars: number): void {
        this.probeBasicVars = new Int32Array(m);
        this.probeVarStatus = new Uint8Array(totalVars);
        this.probeXBasic = new Float64Array(m);
        this.probeDual = new Float64Array(m);
        this.probeRc = new Float64Array(totalVars);
        this.probeDseWeight = new Float64Array(m);
    }
}
