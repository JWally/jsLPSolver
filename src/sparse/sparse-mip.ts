/**
 * @file src/sparse/sparse-mip.ts
 * @description Warm-Started Sparse Branch-and-Cut MIP Solver
 *
 * Pipeline:
 * 1. Sparse MIP compilation & iterative presolve (FBBT, binary coeff strengthening,
 *    fixed/singleton/dual elimination, VUB/VLB extraction).
 * 2. Root LP via Sparse Dual Revised Simplex + multi-round root cutting planes
 *    (GMI + c-MIR with VUB/2-row aggregation + Lifted 0-1 Covers) with inactive cut purging.
 * 3. Root Reduced-Cost Fixing + Primal Heuristics (lock rounding + FBBT fractional diving).
 * 4. Warm-started Branch-and-Bound tree search with Reliability Pseudocost Branching
 *    (zero-refactor eta-rollback strong branching), Plunging + Best-Bound Hybrid node
 *    selection, local FBBT domain propagation, dual objective cutoff, and periodic RINS.
 * 5. Independent unpresolved verification of every incumbent against the original JSON model.
 */
import type { Model as ModelDefinition, SolveResult } from "../types/solver";
import { analyzeContinuousIntegrality } from "../implied-integers";
import { compileSparseMip, type SparseLP } from "./csc";
import {
    SparseSimplexSession,
    VAR_AT_LOWER,
    VAR_AT_UPPER,
    type BasisSnapshot,
} from "./revised-simplex";
import {
    DomainPropagator,
    presolveSparseMip,
    type PresolveMap,
    type VubData,
} from "./sparse-presolve";
import { separateSparseCuts } from "./sparse-cuts";

const hasOwn = {}.hasOwnProperty;
const INT_TOL = 1e-5;
const VERIFY_TOL = 5e-5;

/** Pre-parsed original JSON model data for fast, exact incumbent verification. */
export interface OriginalModelVerifier {
    isMinimization: boolean;
    varNames: string[];
    n: number;
    origCost: Float64Array; // in reported (original) sense
    isInteger: Uint8Array;
    isBinary: Uint8Array;
    isUnrestricted: Uint8Array;
    rowCount: number;
    rowLb: Float64Array;
    rowUb: Float64Array;
    // CSC of original constraints for O(nnz) verification
    colPtr: Int32Array;
    rowIdx: Int32Array;
    colVal: Float64Array;
    objIsIntegral: boolean;
    objStep: number;
}

export interface VerifiedIncumbent {
    xOrigFull: Float64Array;
    objMin: number;
    objReported: number;
}

/** Node in the sparse B&B search tree. */
export interface SparseBranchNode {
    lowerBound: number;
    depth: number;
    cols: Int32Array;
    lbs: Float64Array;
    ubs: Float64Array;
    branchCol: number;
    branchDir: -1 | 1;
    parentObj: number;
    parentFrac: number;
    basisSnap: BasisSnapshot | null;
}

/** Optional metadata returned alongside SolveResult for diagnostics / parallel coordination. */
export interface SparseMipStats {
    nodes: number;
    pivots: number;
    rootCuts: number;
    rootBoundMin: number;
    bestBoundMin: number;
    timedOut: boolean;
}

/** Post-root state shared between single-threaded search and parallel worker coordinator. */
export interface PreparedSparseRoot {
    verifier: OriginalModelVerifier;
    lp: SparseLP;
    map: PresolveMap;
    vubs: VubData;
    session: SparseSimplexSession;
    propagator: DomainPropagator;
    origRowCount: number;
    rootObjMin: number;
    rootCutsAdded: number;
    incumbent: VerifiedIncumbent | null;
    rootStatus: "solved" | "infeasible" | "unbounded" | "open" | "fallback";
}

function gcdInt(a: number, b: number): number {
    let x = Math.abs(Math.round(a));
    let y = Math.abs(Math.round(b));
    while (y !== 0) {
        const t = x % y;
        x = y;
        y = t;
    }
    return x;
}

/** Compile a fast typed-array verifier directly from the unpresolved JSON model. */
function buildOriginalVerifier(model: ModelDefinition): OriginalModelVerifier {
    const isMinimization = model.opType !== "max";
    const objName = model.optimize as string;
    const varNames = Object.keys(model.variables);
    const n = varNames.length;
    const cNames = Object.keys(model.constraints);
    const intsMap = model.ints ?? {};
    const binsMap = model.binaries ?? {};
    const unresMap = model.unrestricted ?? {};

    let objectiveIsAttribute = false;
    for (let j = 0; j < n; j++) {
        if (hasOwn.call(model.variables[varNames[j]], objName)) {
            objectiveIsAttribute = true;
            break;
        }
    }
    const objectiveIsVariable = !objectiveIsAttribute && varNames.includes(objName);

    const rowId = new Map<string, number>();
    const rowLbArr: number[] = [];
    const rowUbArr: number[] = [];
    for (let i = 0; i < cNames.length; i++) {
        const name = cNames[i];
        const raw = model.constraints[name];
        if (!raw || typeof raw !== "object") continue;
        let lb = -Infinity;
        let ub = Infinity;
        if (raw.equal !== undefined) {
            lb = raw.equal;
            ub = raw.equal;
        } else {
            if (raw.min !== undefined) lb = raw.min;
            if (raw.max !== undefined) ub = raw.max;
        }
        if (lb === -Infinity && ub === Infinity) continue;
        rowId.set(name, rowLbArr.length);
        rowLbArr.push(lb);
        rowUbArr.push(ub);
    }

    const origCost = new Float64Array(n);
    const isInteger = new Uint8Array(n);
    const isBinary = new Uint8Array(n);
    const isUnrestricted = new Uint8Array(n);
    const colPtr = new Int32Array(n + 1);

    for (let j = 0; j < n; j++) {
        const vn = varNames[j];
        const bin = Boolean(binsMap[vn]);
        isBinary[j] = bin ? 1 : 0;
        isInteger[j] = Boolean(intsMap[vn]) || bin ? 1 : 0;
        isUnrestricted[j] = unresMap[vn] ? 1 : 0;

        const coeffs = model.variables[vn];
        origCost[j] = objectiveIsVariable ? (vn === objName ? 1 : 0) : coeffs[objName] || 0;

        let count = 0;
        const keys = Object.keys(coeffs);
        for (let k = 0; k < keys.length; k++) {
            const key = keys[k];
            if (key !== objName && coeffs[key] !== 0 && rowId.has(key)) count++;
        }
        colPtr[j + 1] = colPtr[j] + count;
    }

    const nnz = colPtr[n];
    const rowIdx = new Int32Array(nnz);
    const colVal = new Float64Array(nnz);
    for (let j = 0; j < n; j++) {
        const coeffs = model.variables[varNames[j]];
        const keys = Object.keys(coeffs);
        let pos = colPtr[j];
        for (let k = 0; k < keys.length; k++) {
            const key = keys[k];
            if (key === objName) continue;
            const val = coeffs[key];
            if (val === 0) continue;
            const r = rowId.get(key);
            if (r !== undefined) {
                rowIdx[pos] = r;
                colVal[pos] = val;
                pos++;
            }
        }
    }

    // Detect guaranteed rational objective step (e.g., 1, 0.25 on vpm2, 0.02 on fiber)
    // when all non-zero objective variables are integer or implied integer.
    const { impliedIntegers, integralContinuous } = analyzeContinuousIntegrality(model);
    let allObjVarsInt = true;
    const nonZeroCosts: number[] = [];
    for (let j = 0; j < n; j++) {
        const c = origCost[j];
        if (c === 0) continue;
        const vn = varNames[j];
        const varInt = isInteger[j] === 1 || impliedIntegers.has(vn) || integralContinuous.has(vn);
        if (!varInt) {
            allObjVarsInt = false;
            break;
        }
        nonZeroCosts.push(c);
    }

    let objIsIntegral = false;
    let objStep = 0;
    if (allObjVarsInt && nonZeroCosts.length > 0) {
        const denoms = [1, 2, 4, 5, 8, 10, 20, 25, 50, 100];
        for (let dIdx = 0; dIdx < denoms.length; dIdx++) {
            const denom = denoms[dIdx];
            let ok = true;
            let g = 0;
            for (let k = 0; k < nonZeroCosts.length; k++) {
                const scaled = nonZeroCosts[k] * denom;
                const rounded = Math.round(scaled);
                if (
                    Math.abs(scaled - rounded) > 1e-9 * Math.max(1, Math.abs(scaled)) ||
                    Math.abs(rounded) > 1e12
                ) {
                    ok = false;
                    break;
                }
                g = gcdInt(g, rounded);
            }
            if (ok && g > 0) {
                objIsIntegral = true;
                objStep = g / denom;
                break;
            }
        }
    }

    return {
        isMinimization,
        varNames,
        n,
        origCost,
        isInteger,
        isBinary,
        isUnrestricted,
        rowCount: rowLbArr.length,
        rowLb: Float64Array.from(rowLbArr),
        rowUb: Float64Array.from(rowUbArr),
        colPtr,
        rowIdx,
        colVal,
        objIsIntegral,
        objStep,
    };
}

/**
 * Independently verify a candidate full solution vector against the original
 * unpresolved JSON model (integrality, bounds, all constraints, exact objective).
 */
function verifyOriginalSolution(
    verifier: OriginalModelVerifier,
    xRaw: Float64Array
): VerifiedIncumbent | null {
    const n = verifier.n;
    const xClean = new Float64Array(n);

    for (let j = 0; j < n; j++) {
        let x = xRaw[j];
        if (!Number.isFinite(x)) return null;
        if (verifier.isInteger[j] === 1) {
            const r = Math.round(x);
            if (Math.abs(x - r) > VERIFY_TOL) return null;
            x = r;
        }
        if (verifier.isBinary[j] === 1) {
            if (x < 0 || x > 1) return null;
        } else if (verifier.isUnrestricted[j] === 0) {
            if (x < -VERIFY_TOL) return null;
            if (x < 0) x = 0;
        }
        xClean[j] = x;
    }

    const rowCount = verifier.rowCount;
    const rowAct = new Float64Array(rowCount);
    let objReported = 0;

    for (let j = 0; j < n; j++) {
        const x = xClean[j];
        if (x === 0) continue;
        objReported += verifier.origCost[j] * x;
        const start = verifier.colPtr[j];
        const end = verifier.colPtr[j + 1];
        for (let k = start; k < end; k++) {
            rowAct[verifier.rowIdx[k]] += verifier.colVal[k] * x;
        }
    }

    for (let r = 0; r < rowCount; r++) {
        const act = rowAct[r];
        const lb = verifier.rowLb[r];
        const ub = verifier.rowUb[r];
        if (ub < Infinity) {
            const tol = VERIFY_TOL * Math.max(1, Math.abs(ub));
            if (act > ub + tol) return null;
        }
        if (lb > -Infinity) {
            const tol = VERIFY_TOL * Math.max(1, Math.abs(lb));
            if (act < lb - tol) return null;
        }
    }

    const objMin = verifier.isMinimization ? objReported : -objReported;
    return { xOrigFull: xClean, objMin, objReported };
}

function formatRounded(val: number, precision: number): number {
    if (Math.abs(val) <= precision * 0.5) return 0;
    if (Math.abs(val) >= 1e7) return val;
    const coeff = Math.round(1 / precision);
    return Math.round((Number.EPSILON + val) * coeff) / coeff;
}

/** Build a public `SolveResult` object from a verified incumbent. */
export function buildMipSolveResult(
    verifier: OriginalModelVerifier,
    incumbent: VerifiedIncumbent,
    precision: number
): SolveResult {
    const result: SolveResult = {
        feasible: true,
        result: formatRounded(incumbent.objReported, precision),
        bounded: true,
        isIntegral: true,
    };
    const x = incumbent.xOrigFull;
    for (let j = 0; j < verifier.n; j++) {
        const v = verifier.isInteger[j] === 1 ? Math.round(x[j]) : formatRounded(x[j], precision);
        if (v !== 0) {
            result[verifier.varNames[j]] = v;
        }
    }
    return result;
}

/** Check whether a node with LP lower bound `boundMin` can be pruned against `bestIncMin`. */
export function canPruneBound(
    boundMin: number,
    bestIncMin: number,
    verifier: OriginalModelVerifier,
    tolerance: number
): boolean {
    if (!Number.isFinite(bestIncMin)) return false;
    if (tolerance > 0) {
        const gap = (bestIncMin - boundMin) / Math.max(1, Math.abs(bestIncMin));
        if (gap <= tolerance) return true;
    }
    if (verifier.objIsIntegral && verifier.objStep > 0) {
        const slack = 1e-6 * Math.max(1, Math.abs(boundMin));
        const rounded = Math.ceil((boundMin - slack) / verifier.objStep) * verifier.objStep;
        return rounded >= bestIncMin - 1e-7;
    }
    return boundMin >= bestIncMin - 1e-7 * Math.max(1, Math.abs(bestIncMin));
}

/** Compute a mathematically sound dual-simplex cutoff in presolved LP objective space. */
function computeDualCutoffOrig(
    bestIncMin: number,
    objOffset: number,
    verifier: OriginalModelVerifier,
    tolerance: number
): number {
    if (!Number.isFinite(bestIncMin)) return Infinity;
    let cutoffMin = bestIncMin + 1e-6 * Math.max(1, Math.abs(bestIncMin));
    if (verifier.objIsIntegral && verifier.objStep > 0) {
        const intCut = bestIncMin - verifier.objStep + 1e-3 * Math.min(1, verifier.objStep);
        if (intCut < cutoffMin) cutoffMin = intCut;
    }
    if (tolerance > 0) {
        const tolCut = bestIncMin - tolerance * Math.max(1, Math.abs(bestIncMin)) + 1e-5;
        if (tolCut < cutoffMin) cutoffMin = tolCut;
    }
    return cutoffMin - objOffset;
}

/** Binary min-heap of open B&B nodes ordered by `lowerBound` ascending. */
export class SparseNodeHeap {
    private data: SparseBranchNode[] = [];

    get size(): number {
        return this.data.length;
    }

    peekMinBound(): number {
        return this.data.length > 0 ? this.data[0].lowerBound : Infinity;
    }

    push(node: SparseBranchNode): void {
        const arr = this.data;
        let idx = arr.length;
        arr.push(node);
        while (idx > 0) {
            const parent = (idx - 1) >> 1;
            if (arr[parent].lowerBound <= node.lowerBound) break;
            arr[idx] = arr[parent];
            idx = parent;
        }
        arr[idx] = node;
    }

    pop(): SparseBranchNode | undefined {
        const arr = this.data;
        const len = arr.length;
        if (len === 0) return undefined;
        const top = arr[0];
        const last = arr.pop() as SparseBranchNode;
        if (len > 1) {
            let idx = 0;
            const half = (len - 1) >> 1;
            while (idx < half) {
                let child = (idx << 1) + 1;
                const right = child + 1;
                if (right < len - 1 && arr[right].lowerBound < arr[child].lowerBound) {
                    child = right;
                }
                if (last.lowerBound <= arr[child].lowerBound) break;
                arr[idx] = arr[child];
                idx = child;
            }
            arr[idx] = last;
        }
        return top;
    }

    /** Prune dominated nodes from the heap when incumbent improves significantly. */
    prune(bestIncMin: number, verifier: OriginalModelVerifier, tolerance: number): void {
        const kept: SparseBranchNode[] = [];
        for (let i = 0; i < this.data.length; i++) {
            const node = this.data[i];
            if (!canPruneBound(node.lowerBound, bestIncMin, verifier, tolerance)) {
                kept.push(node);
            }
        }
        if (kept.length === this.data.length) return;
        this.data = [];
        for (let i = 0; i < kept.length; i++) {
            this.push(kept[i]);
        }
    }
}

/** Check if all integer variables in `xOrig` are integral; return count of fractional ints. */
function countFractionalInts(lp: SparseLP, xOrig: Float64Array): number {
    const intVars = lp.intVars;
    if (!intVars) return 0;
    let count = 0;
    for (let k = 0; k < intVars.length; k++) {
        const j = intVars[k];
        const xj = xOrig[j];
        if (Math.abs(xj - Math.round(xj)) > INT_TOL) count++;
    }
    return count;
}

/** Compute up-lock and down-lock counts for every variable in `lp` (original rows). */
function computeVarLocks(lp: SparseLP, origRowCount: number): { up: Int32Array; down: Int32Array } {
    const n = lp.n;
    const up = new Int32Array(n);
    const down = new Int32Array(n);
    const lb = lp.origLower;
    const ub = lp.origUpper;
    for (let j = 0; j < n; j++) {
        const start = lp.colPtr[j];
        const end = lp.colPtr[j + 1];
        for (let k = start; k < end; k++) {
            const r = lp.rowIdx[k];
            if (r >= origRowCount) continue;
            const a = lp.origColVal[k];
            if (ub[n + r] < Infinity) {
                if (a > 0) up[j]++;
                else down[j]++;
            }
            if (lb[n + r] > -Infinity) {
                if (a > 0) down[j]++;
                else up[j]++;
            }
        }
    }
    return { up, down };
}

/** Fast lock-based rounding heuristic (O(n) — tries nearest and lock-guided rounding). */
function trySimpleRounding(
    lp: SparseLP,
    map: PresolveMap,
    verifier: OriginalModelVerifier,
    xOrig: Float64Array,
    locks: { up: Int32Array; down: Int32Array },
    bestIncMin: number
): VerifiedIncumbent | null {
    const intVars = lp.intVars;
    if (!intVars) return null;
    let best: VerifiedIncumbent | null = null;
    let bestObj = bestIncMin;

    // Strategy 0: nearest integer; Strategy 1: fewer locks
    const cand = new Float64Array(xOrig);
    for (let strat = 0; strat < 2; strat++) {
        cand.set(xOrig);
        for (let k = 0; k < intVars.length; k++) {
            const j = intVars[k];
            const xj = xOrig[j];
            const fl = Math.floor(xj);
            const ce = Math.ceil(xj);
            if (xj - fl <= INT_TOL) {
                cand[j] = fl;
            } else if (ce - xj <= INT_TOL) {
                cand[j] = ce;
            } else if (strat === 0) {
                cand[j] = Math.round(xj);
            } else {
                cand[j] = locks.down[j] <= locks.up[j] ? fl : ce;
            }
        }
        const verified = verifyOriginalSolution(verifier, map.unmap(cand));
        if (verified && verified.objMin < bestObj - 1e-7) {
            best = verified;
            bestObj = verified.objMin;
        }
    }
    return best;
}

/**
 * Run FBBT domain propagation on scratch bound copies and apply every tightened
 * bound through `session.applyColBoundOrig` (or `tightenRootBoundsOrig` at root)
 * so scaled bounds (`workLower`/`workUpper`) and `xBasic` stay 100% synchronized.
 */
// eslint-disable-next-line max-params
function propagateAndApply(
    session: SparseSimplexSession,
    propagator: DomainPropagator,
    seedCols: Int32Array | number[],
    seedCount: number,
    maxInspections: number,
    propLb: Float64Array,
    propUb: Float64Array,
    isGlobalRoot = false
): boolean {
    propLb.set(session.origWorkLower);
    propUb.set(session.origWorkUpper);
    const prop = propagator.propagate(propLb, propUb, seedCols, seedCount, maxInspections);
    if (prop.infeasible) return false;
    for (let p = 0; p < prop.changedCount; p++) {
        const c = propagator.changedCols[p];
        const ok = isGlobalRoot
            ? session.tightenRootBoundsOrig(c, propLb[c], propUb[c])
            : session.applyColBoundOrig(c, propLb[c], propUb[c]);
        if (!ok) return false;
    }
    return true;
}

/**
 * Warm-started Fractional Diving Heuristic with FBBT propagation and 1-step backtrack.
 * Mutates `session` bounds during the dive and restores `(savedSnap, savedLbs, savedUbs)` cleanly.
 */
// eslint-disable-next-line max-params
function runFractionalDive(
    session: SparseSimplexSession,
    propagator: DomainPropagator,
    map: PresolveMap,
    verifier: OriginalModelVerifier,
    locks: { up: Int32Array; down: Int32Array },
    mode: "frac" | "coeff" | "obj" | "rins",
    incumbentRef: VerifiedIncumbent | null,
    bestIncMin: number,
    tolerance: number,
    deadline: number,
    maxSteps = 60
): VerifiedIncumbent | null {
    const lp = session.lp;
    const n = lp.n;
    const intVars = lp.intVars;
    if (!intVars || intVars.length === 0) return null;

    const savedSnap = session.snapshotBasis(false);
    const savedLbs = new Float64Array(session.origWorkLower);
    const savedUbs = new Float64Array(session.origWorkUpper);
    const xBuf = new Float64Array(n);
    const seedBuf = new Int32Array(n);
    const propLb = new Float64Array(n);
    const propUb = new Float64Array(n);
    const objOffset = lp.objOffset ?? 0;

    let best: VerifiedIncumbent | null = null;
    let curBestMin = bestIncMin;

    // For RINS mode, fix all integer variables where x_lp agrees with incumbent
    if (mode === "rins" && incumbentRef) {
        session.getUnscaledPrimal(xBuf);
        let seedCount = 0;
        const incFull = incumbentRef.xOrigFull;
        for (let k = 0; k < intVars.length; k++) {
            const j = intVars[k];
            const incVal = Math.round(incFull[map.reducedToOrig[j]]);
            if (
                Math.abs(xBuf[j] - incVal) < 1e-4 &&
                session.origWorkLower[j] < session.origWorkUpper[j]
            ) {
                if (!session.applyColBoundOrig(j, incVal, incVal)) {
                    restoreDiveState(session, savedSnap, savedLbs, savedUbs);
                    return null;
                }
                seedBuf[seedCount++] = j;
            }
        }
        if (seedCount === 0 || seedCount >= intVars.length) {
            restoreDiveState(session, savedSnap, savedLbs, savedUbs);
            return null;
        }
        if (!propagateAndApply(session, propagator, seedBuf, seedCount, 300, propLb, propUb)) {
            restoreDiveState(session, savedSnap, savedLbs, savedUbs);
            return null;
        }
        const st = session.solveWarmDual({
            maxIters: 400,
            cutoffOrig: computeDualCutoffOrig(curBestMin, objOffset, verifier, tolerance),
        });
        if (st !== "optimal") {
            restoreDiveState(session, savedSnap, savedLbs, savedUbs);
            return null;
        }
    }

    for (let step = 0; step < maxSteps; step++) {
        if (Number.isFinite(deadline) && Date.now() > deadline) break;
        session.getUnscaledPrimal(xBuf);

        // Quick rounding check at every dive step
        const rounded = trySimpleRounding(lp, map, verifier, xBuf, locks, curBestMin);
        if (rounded) {
            best = rounded;
            curBestMin = rounded.objMin;
        }

        // Find best fractional integer variable to fix according to dive mode
        let bestCol = -1;
        let bestDir = 0; // -1 = down (floor), +1 = up (ceil)
        let bestScore = Infinity;
        let fracCount = 0;

        for (let k = 0; k < intVars.length; k++) {
            const j = intVars[k];
            const xj = xBuf[j];
            const fl = Math.floor(xj);
            const ce = Math.ceil(xj);
            const fDown = xj - fl;
            const fUp = ce - xj;
            if (fDown <= INT_TOL || fUp <= INT_TOL) continue;
            fracCount++;

            let dir: -1 | 1;
            let score: number;
            if (mode === "frac" || mode === "rins") {
                dir = fDown <= fUp ? -1 : 1;
                score = Math.min(fDown, fUp);
            } else if (mode === "coeff") {
                const lDown = locks.down[j];
                const lUp = locks.up[j];
                if (lDown < lUp) {
                    dir = -1;
                    score = fDown * (1 + lDown * 0.1);
                } else if (lUp < lDown) {
                    dir = 1;
                    score = fUp * (1 + lUp * 0.1);
                } else {
                    dir = fDown <= fUp ? -1 : 1;
                    score = Math.min(fDown, fUp) * (1 + lDown * 0.1);
                }
            } else {
                // obj mode: prefer fixing toward better objective direction
                const c = lp.origCost[j];
                if (c > 0) {
                    dir = -1;
                    score = fDown / (1 + Math.abs(c));
                } else if (c < 0) {
                    dir = 1;
                    score = fUp / (1 + Math.abs(c));
                } else {
                    dir = fDown <= fUp ? -1 : 1;
                    score = Math.min(fDown, fUp);
                }
            }

            if (score < bestScore) {
                bestScore = score;
                bestCol = j;
                bestDir = dir;
            }
        }

        if (fracCount === 0) {
            const verified = verifyOriginalSolution(verifier, map.unmap(xBuf));
            if (verified && verified.objMin < curBestMin - 1e-7) {
                best = verified;
                curBestMin = verified.objMin;
            }
            break;
        }
        if (bestCol === -1) break;

        // Save step bounds in case we need 1-step backtrack to opposite side
        const stepSnap = session.snapshotBasis(false);
        const stepLbs = new Float64Array(session.origWorkLower);
        const stepUbs = new Float64Array(session.origWorkUpper);
        const xVal = xBuf[bestCol];
        const firstLb = bestDir === 1 ? Math.ceil(xVal) : session.origWorkLower[bestCol];
        const firstUb = bestDir === -1 ? Math.floor(xVal) : session.origWorkUpper[bestCol];

        const trySide = (lb: number, ub: number): boolean => {
            if (!session.applyColBoundOrig(bestCol, lb, ub)) return false;
            seedBuf[0] = bestCol;
            if (!propagateAndApply(session, propagator, seedBuf, 1, 200, propLb, propUb)) {
                return false;
            }
            const status = session.solveWarmDual({
                maxIters: 250,
                cutoffOrig: computeDualCutoffOrig(curBestMin, objOffset, verifier, tolerance),
            });
            return status === "optimal";
        };

        if (!trySide(firstLb, firstUb)) {
            // 1-step backtrack to opposite branch
            restoreDiveState(session, stepSnap, stepLbs, stepUbs);
            const oppLb = bestDir === -1 ? Math.ceil(xVal) : session.origWorkLower[bestCol];
            const oppUb = bestDir === 1 ? Math.floor(xVal) : session.origWorkUpper[bestCol];
            if (!trySide(oppLb, oppUb)) {
                break;
            }
        }
    }

    restoreDiveState(session, savedSnap, savedLbs, savedUbs);
    return best;
}

function restoreDiveState(
    session: SparseSimplexSession,
    snap: BasisSnapshot,
    lbs: Float64Array,
    ubs: Float64Array
): void {
    const n = session.lp.n;
    const cols: number[] = [];
    const colLbs: number[] = [];
    const colUbs: number[] = [];
    for (let j = 0; j < n; j++) {
        if (lbs[j] > session.lp.origLower[j] || ubs[j] < session.lp.origUpper[j]) {
            cols.push(j);
            colLbs.push(lbs[j]);
            colUbs.push(ubs[j]);
        }
    }
    session.restoreBasisAndBounds(
        snap,
        Int32Array.from(cols),
        Float64Array.from(colLbs),
        Float64Array.from(colUbs)
    );
}

/** Root Reduced-Cost Fixing: tighten global root integer bounds using incumbent gap. */
function applyRootReducedCostFixing(
    session: SparseSimplexSession,
    propagator: DomainPropagator,
    rootObjMin: number,
    bestIncMin: number
): number {
    if (!Number.isFinite(bestIncMin)) return 0;
    const lp = session.lp;
    const intVars = lp.intVars;
    if (!intVars) return 0;
    const gap = bestIncMin - rootObjMin;
    if (gap < -1e-6) return 0;
    const safeGap = Math.max(0, gap) + 1e-6 * Math.max(1, Math.abs(bestIncMin));

    const rcOrig = session.getUnscaledReducedCosts();
    const varStatus = session.varStatus;
    const fixedCols: number[] = [];

    for (let k = 0; k < intVars.length; k++) {
        const j = intVars[k];
        const lb = lp.origLower[j];
        const ub = lp.origUpper[j];
        if (lb >= ub) continue;
        const st = varStatus[j];
        const dj = rcOrig[j];

        if (st === VAR_AT_LOWER && dj > 1e-6 && lb > -Infinity) {
            const maxSteps = Math.floor(safeGap / dj + 1e-7);
            const newUb = lb + maxSteps;
            if (newUb < ub) {
                if (session.tightenRootBoundsOrig(j, lb, newUb)) {
                    fixedCols.push(j);
                }
            }
        } else if (st === VAR_AT_UPPER && dj < -1e-6 && ub < Infinity) {
            const maxSteps = Math.floor(safeGap / -dj + 1e-7);
            const newLb = ub - maxSteps;
            if (newLb > lb) {
                if (session.tightenRootBoundsOrig(j, newLb, ub)) {
                    fixedCols.push(j);
                }
            }
        }
    }

    if (fixedCols.length > 0) {
        const propLb = new Float64Array(lp.n);
        const propUb = new Float64Array(lp.n);
        propagateAndApply(
            session,
            propagator,
            fixedCols,
            fixedCols.length,
            400,
            propLb,
            propUb,
            true
        );
    }

    return fixedCols.length;
}

/**
 * Execute the full root phase: compilation, presolve, root LP, multi-round
 * cutting planes, inactive cut purging, root heuristics, and reduced-cost fixing.
 */
export function prepareSparseMipRoot(
    model: ModelDefinition,
    deadline: number,
    tolerance: number
): PreparedSparseRoot | null {
    const compiled = compileSparseMip(model);
    if (compiled.status === "fallback") return null;

    const verifier = buildOriginalVerifier(model);
    if (compiled.status === "infeasible") {
        return {
            verifier,
            lp: null as unknown as SparseLP,
            map: null as unknown as PresolveMap,
            vubs: null as unknown as VubData,
            session: null as unknown as SparseSimplexSession,
            propagator: null as unknown as DomainPropagator,
            origRowCount: 0,
            rootObjMin: Infinity,
            rootCutsAdded: 0,
            incumbent: null,
            rootStatus: "infeasible",
        };
    }

    const presolved = presolveSparseMip(compiled.lp);
    if (presolved.status === "infeasible") {
        return {
            verifier,
            lp: compiled.lp,
            map: null as unknown as PresolveMap,
            vubs: null as unknown as VubData,
            session: null as unknown as SparseSimplexSession,
            propagator: null as unknown as DomainPropagator,
            origRowCount: 0,
            rootObjMin: Infinity,
            rootCutsAdded: 0,
            incumbent: null,
            rootStatus: "infeasible",
        };
    }

    if (presolved.status === "solved") {
        const verified = verifyOriginalSolution(verifier, presolved.xOrigFull);
        if (!verified) return null;
        return {
            verifier,
            lp: compiled.lp,
            map: null as unknown as PresolveMap,
            vubs: null as unknown as VubData,
            session: null as unknown as SparseSimplexSession,
            propagator: null as unknown as DomainPropagator,
            origRowCount: 0,
            rootObjMin: verified.objMin,
            rootCutsAdded: 0,
            incumbent: verified,
            rootStatus: "solved",
        };
    }

    const { lp, map, vubs } = presolved;
    if (lp.m === 0) return null; // unbounded zero-row case -> safe fallback

    const session = new SparseSimplexSession(lp, deadline);
    const rootLpStatus = session.solveRoot();
    if (rootLpStatus === "fallback") return null;
    if (rootLpStatus === "infeasible") {
        return {
            verifier,
            lp,
            map,
            vubs,
            session,
            propagator: new DomainPropagator(lp),
            origRowCount: lp.m,
            rootObjMin: Infinity,
            rootCutsAdded: 0,
            incumbent: null,
            rootStatus: "infeasible",
        };
    }
    if (rootLpStatus === "unbounded") {
        return {
            verifier,
            lp,
            map,
            vubs,
            session,
            propagator: new DomainPropagator(lp),
            origRowCount: lp.m,
            rootObjMin: -Infinity,
            rootCutsAdded: 0,
            incumbent: null,
            rootStatus: "unbounded",
        };
    }

    const origRowCount = lp.m;
    const objOffset = lp.objOffset ?? 0;
    const propagator = new DomainPropagator(lp);
    const locks = computeVarLocks(lp, origRowCount);

    let rootObjMin = session.getUnscaledObjective() + objOffset;
    let xOrig = session.getUnscaledPrimal();
    let incumbent: VerifiedIncumbent | null = null;

    // Check if initial root LP is already integer feasible!
    if (countFractionalInts(session.lp, xOrig) === 0) {
        const verified = verifyOriginalSolution(verifier, map.unmap(xOrig));
        if (verified) {
            return {
                verifier,
                lp: session.lp,
                map,
                vubs,
                session,
                propagator,
                origRowCount,
                rootObjMin: verified.objMin,
                rootCutsAdded: 0,
                incumbent: verified,
                rootStatus: "solved",
            };
        }
    }

    // Try instant lock rounding before cuts
    incumbent = trySimpleRounding(session.lp, map, verifier, xOrig, locks, Infinity);

    // ---- Multi-Round Root Cutting Plane Loop ----
    const smallBasis = origRowCount <= 400;
    const baseCutRounds = smallBasis ? 14 : 10;
    const maxCutRounds = model.options?.aggressiveRootCuts ? baseCutRounds + 4 : baseCutRounds;
    const hasDeadline = Number.isFinite(deadline);
    const cutDeadline = hasDeadline
        ? Date.now() + Math.min(2000, Math.max(200, (deadline - Date.now()) * 0.2))
        : Infinity;
    let totalCutsAdded = 0;
    let stallRounds = 0;

    for (let round = 0; round < maxCutRounds; round++) {
        if (hasDeadline && (Date.now() > cutDeadline || Date.now() > deadline)) break;
        if (session.lp.m > origRowCount + 250) break;

        const cuts = separateSparseCuts(session, vubs, xOrig, {
            origRowCount,
            maxCuts: smallBasis ? (round < 4 ? 40 : 30) : round < 3 ? 35 : 25,
            maxCosine: smallBasis ? 0.72 : 0.7,
            enableTwoRowMir: round < (smallBasis ? 8 : 6),
        });
        if (cuts.length === 0) break;

        if (!session.addCutRows(cuts)) break;
        totalCutsAdded += cuts.length;

        const reoptStatus = session.solveWarmDual({
            maxIters: Math.max(3000, session.lp.m * 3),
            skipExitRefactor: false,
        });

        if (reoptStatus === "infeasible") {
            return {
                verifier,
                lp: session.lp,
                map,
                vubs,
                session,
                propagator,
                origRowCount,
                rootObjMin: Infinity,
                rootCutsAdded: totalCutsAdded,
                incumbent,
                rootStatus: incumbent ? "solved" : "infeasible",
            };
        }
        if (reoptStatus !== "optimal") break;

        const newObjMin = session.getUnscaledObjective() + objOffset;
        const improvement = newObjMin - rootObjMin;
        const relImp = improvement / Math.max(1, Math.abs(newObjMin));
        if (newObjMin > rootObjMin) rootObjMin = newObjMin;

        xOrig = session.getUnscaledPrimal();

        if (countFractionalInts(session.lp, xOrig) === 0) {
            const verified = verifyOriginalSolution(verifier, map.unmap(xOrig));
            if (verified && (!incumbent || verified.objMin < incumbent.objMin)) {
                incumbent = verified;
            }
            if (incumbent && canPruneBound(rootObjMin, incumbent.objMin, verifier, tolerance)) {
                return {
                    verifier,
                    lp: session.lp,
                    map,
                    vubs,
                    session,
                    propagator,
                    origRowCount,
                    rootObjMin,
                    rootCutsAdded: totalCutsAdded,
                    incumbent,
                    rootStatus: "solved",
                };
            }
        }

        const rCand = trySimpleRounding(
            session.lp,
            map,
            verifier,
            xOrig,
            locks,
            incumbent ? incumbent.objMin : Infinity
        );
        if (rCand) incumbent = rCand;

        if (incumbent && canPruneBound(rootObjMin, incumbent.objMin, verifier, tolerance)) {
            return {
                verifier,
                lp: session.lp,
                map,
                vubs,
                session,
                propagator,
                origRowCount,
                rootObjMin,
                rootCutsAdded: totalCutsAdded,
                incumbent,
                rootStatus: "solved",
            };
        }

        // Purge inactive slack cuts every 2 rounds to keep LU lean
        if ((round & 1) === 1) {
            session.purgeInactiveCuts(origRowCount, 1e-4);
        }

        if (relImp < 1e-4) {
            stallRounds++;
            if (stallRounds >= 2) break;
        } else {
            stallRounds = 0;
        }
    }

    // Final purge of inactive root cuts before entering B&B tree
    session.purgeInactiveCuts(origRowCount, 1e-4);
    if (session.etaCount > 0) {
        session.cleanRefactor();
    }

    // ---- Root Primal Diving Heuristics (if still unsolved) ----
    if (!hasDeadline || Date.now() < deadline) {
        const diveModes: Array<"frac" | "coeff" | "obj"> = ["frac", "coeff", "obj"];
        for (let mIdx = 0; mIdx < diveModes.length; mIdx++) {
            if (hasDeadline && Date.now() > deadline) break;
            // Skip extra dives if we already have an incumbent close to root bound
            if (
                mIdx >= 2 &&
                incumbent &&
                (incumbent.objMin - rootObjMin) / Math.max(1, Math.abs(incumbent.objMin)) < 0.02
            ) {
                break;
            }
            const diveInc = runFractionalDive(
                session,
                propagator,
                map,
                verifier,
                locks,
                diveModes[mIdx],
                incumbent,
                incumbent ? incumbent.objMin : Infinity,
                tolerance,
                deadline,
                110
            );
            if (diveInc && (!incumbent || diveInc.objMin < incumbent.objMin)) {
                incumbent = diveInc;
            }
            if (incumbent && canPruneBound(rootObjMin, incumbent.objMin, verifier, tolerance)) {
                return {
                    verifier,
                    lp: session.lp,
                    map,
                    vubs,
                    session,
                    propagator,
                    origRowCount,
                    rootObjMin,
                    rootCutsAdded: totalCutsAdded,
                    incumbent,
                    rootStatus: "solved",
                };
            }
        }
    }

    // ---- Root Reduced-Cost Fixing ----
    if (incumbent) {
        applyRootReducedCostFixing(session, propagator, rootObjMin, incumbent.objMin);
    }

    return {
        verifier,
        lp: session.lp,
        map,
        vubs,
        session,
        propagator,
        origRowCount,
        rootObjMin,
        rootCutsAdded: totalCutsAdded,
        incumbent,
        rootStatus: "open",
    };
}

/** Pseudocost table for Reliability Pseudocost Branching. */
export class PseudocostTable {
    readonly upSum: Float64Array;
    readonly upCnt: Int32Array;
    readonly downSum: Float64Array;
    readonly downCnt: Int32Array;
    totalUpSum = 0;
    totalUpCnt = 0;
    totalDownSum = 0;
    totalDownCnt = 0;

    constructor(n: number) {
        this.upSum = new Float64Array(n);
        this.upCnt = new Int32Array(n);
        this.downSum = new Float64Array(n);
        this.downCnt = new Int32Array(n);
    }

    observe(col: number, dir: -1 | 1, gain: number, frac: number): void {
        if (frac < 1e-6 || !Number.isFinite(gain)) return;
        const unit = Math.max(0, gain) / frac;
        if (dir === 1) {
            this.upSum[col] += unit;
            this.upCnt[col]++;
            this.totalUpSum += unit;
            this.totalUpCnt++;
        } else {
            this.downSum[col] += unit;
            this.downCnt[col]++;
            this.totalDownSum += unit;
            this.totalDownCnt++;
        }
    }

    predictDown(col: number, fracDown: number): number {
        const avg =
            this.downCnt[col] > 0
                ? this.downSum[col] / this.downCnt[col]
                : this.totalDownCnt > 0
                  ? this.totalDownSum / this.totalDownCnt
                  : 1;
        return avg * fracDown;
    }

    predictUp(col: number, fracUp: number): number {
        const avg =
            this.upCnt[col] > 0
                ? this.upSum[col] / this.upCnt[col]
                : this.totalUpCnt > 0
                  ? this.totalUpSum / this.totalUpCnt
                  : 1;
        return avg * fracUp;
    }

    reliability(col: number): number {
        return Math.min(this.upCnt[col], this.downCnt[col]);
    }
}

/** Capture compact bound overrides `(cols, lbs, ubs)` relative to global root LP bounds. */
function captureBoundOverrides(
    lp: SparseLP,
    curLb: Float64Array,
    curUb: Float64Array,
    extraCol = -1,
    extraLb = -Infinity,
    extraUb = Infinity
): { cols: Int32Array; lbs: Float64Array; ubs: Float64Array } {
    const n = lp.n;
    const rLb = lp.origLower;
    const rUb = lp.origUpper;
    let count = 0;
    for (let j = 0; j < n; j++) {
        let lb = curLb[j];
        let ub = curUb[j];
        if (j === extraCol) {
            if (extraLb > lb) lb = extraLb;
            if (extraUb < ub) ub = extraUb;
        }
        if (lb > rLb[j] + 1e-9 || ub < rUb[j] - 1e-9) count++;
    }
    const cols = new Int32Array(count);
    const lbs = new Float64Array(count);
    const ubs = new Float64Array(count);
    let pos = 0;
    for (let j = 0; j < n; j++) {
        let lb = curLb[j];
        let ub = curUb[j];
        if (j === extraCol) {
            if (extraLb > lb) lb = extraLb;
            if (extraUb < ub) ub = extraUb;
        }
        if (lb > rLb[j] + 1e-9 || ub < rUb[j] - 1e-9) {
            cols[pos] = j;
            lbs[pos] = lb;
            ubs[pos] = ub;
            pos++;
        }
    }
    return { cols, lbs, ubs };
}

/** Hooks enabling `runSparseTreeSearch` to power both single-threaded B&B, parallel ramp-up, and parallel workers. */
export interface SparseSearchHooks {
    /** Stop early once `heap.size >= rampUpTargetNodes` (used by parallel coordinator ramp-up). */
    rampUpTargetNodes?: number;
    /** Hard cap on nodes processed in this search invocation. */
    maxNodes?: number;
    /** Poll external shared incumbent bound (returns min-sense objective or Infinity). */
    pollSharedBest?: () => number;
    /** Check external stop signal (returns true if workers should exit immediately). */
    isExternallyStopped?: () => boolean;
    /** Notify coordinator when a strictly better verified incumbent is found. */
    onIncumbent?: (inc: VerifiedIncumbent) => void;
    /** Periodically called so workers can donate best-bound nodes when peers are idle. */
    maybeDonate?: (heap: SparseNodeHeap) => void;
}

/** Shared search state passed into `runSparseTreeSearch`. */
export interface SparseSearchContext {
    lp: SparseLP;
    verifier: OriginalModelVerifier;
    map: PresolveMap;
    session: SparseSimplexSession;
    propagator: DomainPropagator;
    pc: PseudocostTable;
    heap: SparseNodeHeap;
    origRowCount: number;
    initialIncumbent: VerifiedIncumbent | null;
    initialBestIncMin: number;
    tolerance: number;
    deadline: number;
    startFromActiveRoot?: boolean;
    rootObjMin?: number;
}

/** Result of a `runSparseTreeSearch` invocation. */
export interface SparseSearchResult {
    incumbent: VerifiedIncumbent | null;
    bestIncMin: number;
    nodes: number;
    timedOut: boolean;
}

/**
 * Core warm-started Sparse Branch-and-Bound tree search loop.
 * Shared identically by single-threaded `solveSparseMip`, parallel ramp-up, and parallel workers.
 */
export function runSparseTreeSearch(
    ctx: SparseSearchContext,
    hooks?: SparseSearchHooks
): SparseSearchResult {
    const { lp, verifier, map, session, propagator, pc, heap, tolerance, deadline } = ctx;
    const n = lp.n;
    const intVars = lp.intVars;
    if (!intVars || intVars.length === 0) {
        return {
            incumbent: ctx.initialIncumbent,
            bestIncMin: ctx.initialBestIncMin,
            nodes: 0,
            timedOut: false,
        };
    }

    const objOffset = lp.objOffset ?? 0;
    const locks = computeVarLocks(lp, Math.max(0, ctx.origRowCount));

    let incumbent: VerifiedIncumbent | null = ctx.initialIncumbent;
    let bestIncMin = ctx.initialBestIncMin;
    if (incumbent && incumbent.objMin < bestIncMin) bestIncMin = incumbent.objMin;

    let nodes = 0;
    let sbPivots = 0;
    let lpPivots = Math.max(1, session.totalPivots);
    let timedOut = false;

    const xBuf = new Float64Array(n);
    const seedBuf = new Int32Array(n);
    const propLb = new Float64Array(n);
    const propUb = new Float64Array(n);
    const maxSnapshots = 4000;
    const etaRel = 4;
    const maxPlungeRun = 14;

    const rampTarget = hooks?.rampUpTargetNodes;
    const maxNodes = hooks?.maxNodes ?? Infinity;
    const pollSharedBest = hooks?.pollSharedBest;
    const isExternallyStopped = hooks?.isExternallyStopped;
    const onIncumbent = hooks?.onIncumbent;
    const maybeDonate = hooks?.maybeDonate;

    let activeNode: SparseBranchNode | null = ctx.startFromActiveRoot
        ? {
              lowerBound: ctx.rootObjMin ?? 0,
              depth: 0,
              cols: new Int32Array(0),
              lbs: new Float64Array(0),
              ubs: new Float64Array(0),
              branchCol: -1,
              branchDir: 1,
              parentObj: ctx.rootObjMin ?? 0,
              parentFrac: 0,
              basisSnap: null,
          }
        : null;
    let activeAlreadySolved = Boolean(ctx.startFromActiveRoot);
    let activeObjMin = ctx.rootObjMin ?? 0;
    let plungeRun = 0;
    let lastRinsNode = 0;

    const acceptIncumbent = (cand: VerifiedIncumbent): boolean => {
        if (cand.objMin < bestIncMin - 1e-7) {
            incumbent = cand;
            bestIncMin = cand.objMin;
            heap.prune(bestIncMin, verifier, tolerance);
            if (onIncumbent) onIncumbent(cand);
            return true;
        }
        return false;
    };

    const syncSharedBest = (): void => {
        if (!pollSharedBest) return;
        const shared = pollSharedBest();
        if (shared < bestIncMin - 1e-7) {
            bestIncMin = shared;
            heap.prune(bestIncMin, verifier, tolerance);
        }
    };

    const hasDeadline = Number.isFinite(deadline);
    const isOverDeadline = (): boolean => hasDeadline && Date.now() > deadline;

    while (activeNode !== null || heap.size > 0) {
        if (activeNode === null && nodes >= maxNodes) break;
        if (isExternallyStopped && isExternallyStopped()) break;
        if (isOverDeadline()) {
            timedOut = true;
            break;
        }

        if ((nodes & 7) === 0) {
            syncSharedBest();
            if (maybeDonate && heap.size >= 2) {
                maybeDonate(heap);
            }
        }

        // Pop next node from heap if we aren't plunging directly into a child
        if (activeNode === null) {
            plungeRun = 0;
            const next = heap.pop();
            if (!next) break;
            if (canPruneBound(next.lowerBound, bestIncMin, verifier, tolerance)) {
                continue;
            }
            const restStatus = session.restoreBasisAndBounds(
                next.basisSnap,
                next.cols,
                next.lbs,
                next.ubs
            );
            if (restStatus === "infeasible") continue;
            if (restStatus === "fallback") {
                const retry = session.restoreBasisAndBounds(null, next.cols, next.lbs, next.ubs);
                if (retry !== "ok") continue;
            }

            if (next.branchCol !== -1) {
                seedBuf[0] = next.branchCol;
                if (!propagateAndApply(session, propagator, seedBuf, 1, 250, propLb, propUb)) {
                    continue;
                }
            }
            activeNode = next;
            activeAlreadySolved = false;
        }

        const node = activeNode;
        activeNode = null;
        nodes++;

        if (!activeAlreadySolved) {
            if (canPruneBound(node.lowerBound, bestIncMin, verifier, tolerance)) {
                continue;
            }
            const pivBefore = session.totalPivots;
            const cutoffOrig = computeDualCutoffOrig(bestIncMin, objOffset, verifier, tolerance);
            const solveStatus = session.solveWarmDual({
                maxIters: Math.max(4000, (lp.m + n) * 2),
                cutoffOrig,
                skipExitRefactor: true,
            });
            lpPivots += session.totalPivots - pivBefore;

            if (solveStatus === "infeasible" || solveStatus === "cutoff") {
                continue;
            }
            if (solveStatus !== "optimal") {
                if (!session.cleanRefactor()) continue;
                const retryStatus = session.solveWarmDual({
                    maxIters: Math.max(4000, (lp.m + n) * 2),
                    cutoffOrig,
                    skipExitRefactor: false,
                });
                if (retryStatus !== "optimal") continue;
            }

            activeObjMin = session.getUnscaledObjective() + objOffset;
            if (node.branchCol !== -1) {
                pc.observe(
                    node.branchCol,
                    node.branchDir,
                    activeObjMin - node.parentObj,
                    node.parentFrac
                );
            }
            if (canPruneBound(activeObjMin, bestIncMin, verifier, tolerance)) {
                continue;
            }
        }

        session.getUnscaledPrimal(xBuf);

        const fracCols: number[] = [];
        const fracVals: number[] = [];
        for (let k = 0; k < intVars.length; k++) {
            const j = intVars[k];
            const xj = xBuf[j];
            const fDown = xj - Math.floor(xj);
            if (fDown > INT_TOL && 1 - fDown > INT_TOL) {
                fracCols.push(j);
                fracVals.push(xj);
            }
        }

        if (fracCols.length === 0) {
            if (session.etaCount > 0) {
                if (session.cleanRefactor()) {
                    const recheck = session.solveWarmDual({
                        maxIters: 500,
                        skipExitRefactor: false,
                    });
                    if (recheck !== "optimal") continue;
                    activeObjMin = session.getUnscaledObjective() + objOffset;
                    session.getUnscaledPrimal(xBuf);
                    if (countFractionalInts(lp, xBuf) > 0) {
                        activeNode = node;
                        activeAlreadySolved = true;
                        continue;
                    }
                }
            }
            let verified = verifyOriginalSolution(verifier, map.unmap(xBuf));
            if (!verified && intVars.length < n) {
                // Polish continuous variables with all integers fixed to exact Math.round(x)
                // so continuous equality residuals snap from ~1e-5 to machine precision (~1e-13).
                let allFixed = true;
                for (let k = 0; k < intVars.length; k++) {
                    const j = intVars[k];
                    const r = Math.round(xBuf[j]);
                    if (!session.applyColBoundOrig(j, r, r)) {
                        allFixed = false;
                        break;
                    }
                }
                if (allFixed) {
                    const polStatus = session.solveWarmDual({
                        maxIters: 300,
                        skipExitRefactor: false,
                    });
                    if (polStatus === "optimal") {
                        session.getUnscaledPrimal(xBuf);
                        verified = verifyOriginalSolution(verifier, map.unmap(xBuf));
                    }
                }
            }
            if (verified) {
                acceptIncumbent(verified);
            }
            continue;
        }

        const rounded = trySimpleRounding(lp, map, verifier, xBuf, locks, bestIncMin);
        if (rounded) {
            acceptIncumbent(rounded);
            if (canPruneBound(activeObjMin, bestIncMin, verifier, tolerance)) {
                continue;
            }
        }

        if (incumbent && nodes - lastRinsNode >= 150 && !isOverDeadline() && !rampTarget) {
            lastRinsNode = nodes;
            const rinsInc = runFractionalDive(
                session,
                propagator,
                map,
                verifier,
                locks,
                "rins",
                incumbent,
                bestIncMin,
                tolerance,
                deadline,
                30
            );
            if (rinsInc) {
                acceptIncumbent(rinsInc);
                if (canPruneBound(activeObjMin, bestIncMin, verifier, tolerance)) {
                    continue;
                }
            }
        }

        // ---- Reliability Pseudocost Branching ----
        const allowSB =
            node.depth <= 10 && sbPivots < Math.max(3000, lpPivots * 1.5) && !isOverDeadline();

        let domainFixed = false;
        let nodePruned = false;
        const probeDownBound = new Map<number, number>();
        const probeUpBound = new Map<number, number>();

        if (allowSB) {
            const unInit: number[] = [];
            for (let idx = 0; idx < fracCols.length; idx++) {
                const col = fracCols[idx];
                if (pc.reliability(col) < etaRel) {
                    unInit.push(idx);
                }
            }
            if (unInit.length > 0) {
                unInit.sort((a, b) => {
                    const fa = fracVals[a] - Math.floor(fracVals[a]);
                    const fb = fracVals[b] - Math.floor(fracVals[b]);
                    return Math.min(fb, 1 - fb) - Math.min(fa, 1 - fa);
                });
                const maxProbes = node.depth <= 2 ? 12 : 7;
                const probeLimit = Math.min(unInit.length, maxProbes);
                const probeIters = node.depth <= 2 ? 45 : 30;
                const cutoffOrig = computeDualCutoffOrig(
                    bestIncMin,
                    objOffset,
                    verifier,
                    tolerance
                );
                const nodeObjRaw = activeObjMin - objOffset;

                for (let p = 0; p < probeLimit; p++) {
                    if (isOverDeadline()) break;
                    const idx = unInit[p];
                    const col = fracCols[idx];
                    const xVal = fracVals[idx];
                    const fl = Math.floor(xVal);
                    const ce = Math.ceil(xVal);
                    const fDown = xVal - fl;
                    const fUp = ce - xVal;

                    const pDown = session.probeBound(
                        col,
                        session.origWorkLower[col],
                        fl,
                        probeIters,
                        cutoffOrig,
                        nodeObjRaw
                    );
                    sbPivots += pDown.iters;
                    if (pDown.isIntegerFeasible && pDown.xOrig) {
                        const v = verifyOriginalSolution(verifier, map.unmap(pDown.xOrig));
                        if (v) acceptIncumbent(v);
                    }

                    const pUp = session.probeBound(
                        col,
                        ce,
                        session.origWorkUpper[col],
                        probeIters,
                        cutoffOrig,
                        nodeObjRaw
                    );
                    sbPivots += pUp.iters;
                    if (pUp.isIntegerFeasible && pUp.xOrig) {
                        const v = verifyOriginalSolution(verifier, map.unmap(pUp.xOrig));
                        if (v) acceptIncumbent(v);
                    }

                    const downDead =
                        pDown.status === "infeasible" ||
                        pDown.status === "cutoff" ||
                        canPruneBound(
                            pDown.dualBoundOrig + objOffset,
                            bestIncMin,
                            verifier,
                            tolerance
                        );
                    const upDead =
                        pUp.status === "infeasible" ||
                        pUp.status === "cutoff" ||
                        canPruneBound(
                            pUp.dualBoundOrig + objOffset,
                            bestIncMin,
                            verifier,
                            tolerance
                        );

                    if (downDead && upDead) {
                        nodePruned = true;
                        break;
                    }
                    if (downDead) {
                        if (!session.applyColBoundOrig(col, ce, session.origWorkUpper[col])) {
                            nodePruned = true;
                            break;
                        }
                        seedBuf[0] = col;
                        if (
                            !propagateAndApply(session, propagator, seedBuf, 1, 200, propLb, propUb)
                        ) {
                            nodePruned = true;
                            break;
                        }
                        domainFixed = true;
                        break;
                    }
                    if (upDead) {
                        if (!session.applyColBoundOrig(col, session.origWorkLower[col], fl)) {
                            nodePruned = true;
                            break;
                        }
                        seedBuf[0] = col;
                        if (
                            !propagateAndApply(session, propagator, seedBuf, 1, 200, propLb, propUb)
                        ) {
                            nodePruned = true;
                            break;
                        }
                        domainFixed = true;
                        break;
                    }

                    const dGain = Math.max(0, pDown.dualBoundOrig - nodeObjRaw);
                    const uGain = Math.max(0, pUp.dualBoundOrig - nodeObjRaw);
                    pc.observe(col, -1, dGain, fDown);
                    pc.observe(col, 1, uGain, fUp);
                    probeDownBound.set(
                        col,
                        Math.max(activeObjMin, pDown.dualBoundOrig + objOffset)
                    );
                    probeUpBound.set(col, Math.max(activeObjMin, pUp.dualBoundOrig + objOffset));
                }
            }
        }

        if (nodePruned) continue;
        if (domainFixed) {
            activeNode = {
                ...node,
                lowerBound: activeObjMin,
                branchCol: -1,
            };
            activeAlreadySolved = false;
            continue;
        }

        let bestCol = fracCols[0];
        let bestVal = fracVals[0];
        let bestScore = -1;
        let bestDownPred = 0;
        let bestUpPred = 0;

        for (let idx = 0; idx < fracCols.length; idx++) {
            const col = fracCols[idx];
            const xv = fracVals[idx];
            const fDown = xv - Math.floor(xv);
            const fUp = 1 - fDown;
            const gDown = probeDownBound.has(col)
                ? (probeDownBound.get(col) as number) - activeObjMin
                : pc.predictDown(col, fDown);
            const gUp = probeUpBound.has(col)
                ? (probeUpBound.get(col) as number) - activeObjMin
                : pc.predictUp(col, fUp);
            const score = Math.max(gDown, 1e-6) * Math.max(gUp, 1e-6);
            if (score > bestScore) {
                bestScore = score;
                bestCol = col;
                bestVal = xv;
                bestDownPred = gDown;
                bestUpPred = gUp;
            }
        }

        const fl = Math.floor(bestVal);
        const ce = Math.ceil(bestVal);
        const fDown = bestVal - fl;
        const fUp = ce - bestVal;
        const downBound = probeDownBound.get(bestCol) ?? activeObjMin;
        const upBound = probeUpBound.get(bestCol) ?? activeObjMin;

        const diveDownFirst = bestDownPred <= bestUpPred;
        const diveDir: -1 | 1 = diveDownFirst ? -1 : 1;
        const sibDir: -1 | 1 = diveDownFirst ? 1 : -1;
        const sibBound = diveDownFirst ? upBound : downBound;
        const diveBound = diveDownFirst ? downBound : upBound;
        const sibLb = sibDir === 1 ? ce : session.origWorkLower[bestCol];
        const sibUb = sibDir === -1 ? fl : session.origWorkUpper[bestCol];
        const diveLb = diveDir === 1 ? ce : session.origWorkLower[bestCol];
        const diveUb = diveDir === -1 ? fl : session.origWorkUpper[bestCol];

        // During ramp-up, push BOTH children to heap so frontier stays balanced and no node is dropped!
        const forcePushBoth = rampTarget !== undefined;

        if (!canPruneBound(sibBound, bestIncMin, verifier, tolerance)) {
            const sibOverrides = captureBoundOverrides(
                lp,
                session.origWorkLower,
                session.origWorkUpper,
                bestCol,
                sibLb,
                sibUb
            );
            heap.push({
                lowerBound: sibBound,
                depth: node.depth + 1,
                cols: sibOverrides.cols,
                lbs: sibOverrides.lbs,
                ubs: sibOverrides.ubs,
                branchCol: bestCol,
                branchDir: sibDir,
                parentObj: activeObjMin,
                parentFrac: sibDir === -1 ? fDown : fUp,
                basisSnap:
                    !rampTarget && heap.size < maxSnapshots ? session.snapshotBasis(false) : null,
            });
        }

        if (
            !forcePushBoth &&
            plungeRun < maxPlungeRun &&
            !canPruneBound(diveBound, bestIncMin, verifier, tolerance)
        ) {
            if (session.applyColBoundOrig(bestCol, diveLb, diveUb)) {
                seedBuf[0] = bestCol;
                if (propagateAndApply(session, propagator, seedBuf, 1, 250, propLb, propUb)) {
                    plungeRun++;
                    activeNode = {
                        lowerBound: diveBound,
                        depth: node.depth + 1,
                        cols: new Int32Array(0),
                        lbs: new Float64Array(0),
                        ubs: new Float64Array(0),
                        branchCol: bestCol,
                        branchDir: diveDir,
                        parentObj: activeObjMin,
                        parentFrac: diveDir === -1 ? fDown : fUp,
                        basisSnap: null,
                    };
                    activeAlreadySolved = false;
                }
            }
        } else if (!canPruneBound(diveBound, bestIncMin, verifier, tolerance)) {
            const diveOverrides = captureBoundOverrides(
                lp,
                session.origWorkLower,
                session.origWorkUpper,
                bestCol,
                diveLb,
                diveUb
            );
            heap.push({
                lowerBound: diveBound,
                depth: node.depth + 1,
                cols: diveOverrides.cols,
                lbs: diveOverrides.lbs,
                ubs: diveOverrides.ubs,
                branchCol: bestCol,
                branchDir: diveDir,
                parentObj: activeObjMin,
                parentFrac: diveDir === -1 ? fDown : fUp,
                basisSnap:
                    !rampTarget && heap.size < maxSnapshots ? session.snapshotBasis(false) : null,
            });
        }

        if (rampTarget !== undefined && activeNode === null && heap.size >= rampTarget) {
            break;
        }
    }

    return { incumbent, bestIncMin, nodes, timedOut };
}

/**
 * Solve a JSON MIP ModelDefinition using the Warm-Started Sparse Branch-and-Cut engine.
 * Returns `{ result, stats }` or `null` if the problem should safely fall back to dense B&C.
 */
export function solveSparseMip(
    model: ModelDefinition,
    precision = 1e-8
): { result: SolveResult; stats: SparseMipStats } | null {
    const timeoutMs = model.options?.timeout ?? model.timeout;
    const hasTimeout = typeof timeoutMs === "number" && timeoutMs > 0;
    const deadline = hasTimeout ? Date.now() + timeoutMs : Infinity;
    const tolerance = model.options?.tolerance ?? model.tolerance ?? 0;

    const root = prepareSparseMipRoot(model, deadline, tolerance);
    if (!root) return null;

    const { verifier, map, session, propagator } = root;

    if (root.rootStatus === "infeasible") {
        return {
            result: { feasible: false, result: 0, bounded: true },
            stats: {
                nodes: 0,
                pivots: session ? session.totalPivots : 0,
                rootCuts: root.rootCutsAdded,
                rootBoundMin: Infinity,
                bestBoundMin: Infinity,
                timedOut: false,
            },
        };
    }

    if (root.rootStatus === "unbounded") {
        return null; // delegate unbounded MIP edge cases to dense solver
    }

    if (root.rootStatus === "solved" && root.incumbent) {
        return {
            result: buildMipSolveResult(verifier, root.incumbent, precision),
            stats: {
                nodes: 1,
                pivots: session ? session.totalPivots : 0,
                rootCuts: root.rootCutsAdded,
                rootBoundMin: root.rootObjMin,
                bestBoundMin: root.rootObjMin,
                timedOut: false,
            },
        };
    }

    const lp = root.lp;
    const n = lp.n;
    if (!lp.intVars || lp.intVars.length === 0) return null;

    const origRowCount = root.origRowCount;
    const pc = new PseudocostTable(n);
    const heap = new SparseNodeHeap();

    const searchRes = runSparseTreeSearch({
        lp,
        verifier,
        map,
        session,
        propagator,
        pc,
        heap,
        origRowCount,
        initialIncumbent: root.incumbent,
        initialBestIncMin: root.incumbent ? root.incumbent.objMin : Infinity,
        tolerance,
        deadline,
        startFromActiveRoot: true,
        rootObjMin: root.rootObjMin,
    });

    const bestBoundMin =
        heap.size > 0 ? Math.min(heap.peekMinBound(), searchRes.bestIncMin) : searchRes.bestIncMin;
    const stats: SparseMipStats = {
        nodes: searchRes.nodes,
        pivots: session.totalPivots,
        rootCuts: root.rootCutsAdded,
        rootBoundMin: root.rootObjMin,
        bestBoundMin,
        timedOut: searchRes.timedOut,
    };

    if (searchRes.incumbent) {
        return {
            result: buildMipSolveResult(verifier, searchRes.incumbent, precision),
            stats,
        };
    }

    return {
        result: { feasible: false, result: 0, bounded: true },
        stats,
    };
}
