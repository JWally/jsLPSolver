/**
 * @file src/sparse/csc.ts
 * @description Sparse CSC/CSR LP representation and JSON model compiler
 *
 * Compiles a jsLPSolver JSON ModelDefinition into standard bounded form:
 *   min c^T x   s.t.   A x - s = 0,   l <= [x; s] <= u
 *
 * Key optimizations:
 * - Single-variable constraints are folded directly into column bounds, shrinking
 *   the basis dimension m dramatically on Netlib and MIPLIB LP relaxations.
 * - Both CSC (for LU / ftran) and CSR (for hyper-sparse dual pricing A^T * rho)
 *   are built in O(nnz).
 * - Reversible power-of-2 Ruiz equilibration improves numerical conditioning
 *   with zero IEEE-754 mantissa rounding error.
 */
import type { ConstraintBound, Model as ModelDefinition } from "../types/solver";

/** Compiled sparse LP in standard bounded form [A, -I] [x; s] = 0. */
export interface SparseLP {
    /** Number of structural variables (columns 0 .. n-1). */
    n: number;
    /** Number of active constraint rows (logical columns n .. n+m-1). */
    m: number;
    /** Total variables N = n + m. */
    totalVars: number;
    /** True if original problem was minimization, false if maximization. */
    isMinimization: boolean;
    /** Original variable names indexed 0 .. n-1. */
    varNames: string[];

    // ---- Scaled problem used during simplex ----
    /** Scaled CSC column pointers for structural matrix A (length n + 1). */
    colPtr: Int32Array;
    /** Scaled CSC row indices for A (length nnz). */
    rowIdx: Int32Array;
    /** Scaled CSC values for A (length nnz). */
    colVal: Float64Array;

    /** Scaled CSR row pointers for structural matrix A (length m + 1). */
    rowPtr: Int32Array;
    /** Scaled CSR column indices for A (length nnz). */
    csrColIdx: Int32Array;
    /** Scaled CSR values for A (length nnz). */
    csrVal: Float64Array;

    /** Scaled objective coefficients (length n + m; logicals are 0). */
    cost: Float64Array;
    /** Scaled lower bounds (length n + m). */
    lower: Float64Array;
    /** Scaled upper bounds (length n + m). */
    upper: Float64Array;

    // ---- Unscaled data for exact solution recovery & verification ----
    /** Power-of-2 row scale factors R_i (length m). Scaled A_ij = R_i * A_orig_ij * C_j. */
    rowScale: Float64Array;
    /** Power-of-2 column scale factors C_j (length n). x_orig_j = C_j * x_scaled_j. */
    colScale: Float64Array;
    /** Power-of-2 objective scalar (scaled cost = costScale * C_j * origCost_j). */
    costScale: number;
    /** Unscaled minimization objective coefficients (length n). */
    origCost: Float64Array;
    /** Unscaled variable & row lower bounds (length n + m). */
    origLower: Float64Array;
    /** Unscaled variable & row upper bounds (length n + m). */
    origUpper: Float64Array;
    /** Unscaled CSC values for A (length nnz). */
    origColVal: Float64Array;
}

export type CompileResult =
    | { status: "ok"; lp: SparseLP }
    | { status: "infeasible" }
    | { status: "fallback" };

const BOUND_TOL = 1e-9;
const hasOwn = {}.hasOwnProperty;

function hasTruthyFlag(map?: Record<string, boolean | 0 | 1>): boolean {
    if (!map) return false;
    for (const k in map) {
        if (hasOwn.call(map, k) && map[k]) return true;
    }
    return false;
}

/**
 * Checks whether a JSON model is eligible for the sparse pure-LP engine.
 */
export function isSparseEligible(model: ModelDefinition): boolean {
    if (typeof model.optimize !== "string") return false;
    if (model.external) return false;
    if (!model.constraints || !model.variables) return false;
    if (model.options?.keep_solutions) return false;
    if (hasTruthyFlag(model.ints) || hasTruthyFlag(model.binaries)) return false;

    const constraints = model.constraints;
    for (const k in constraints) {
        if (!hasOwn.call(constraints, k)) continue;
        const c = constraints[k];
        if (c && typeof c === "object") {
            if (c.weight !== undefined || c.priority !== undefined) {
                return false;
            }
        }
    }
    return true;
}

/**
 * Fast heuristic for `engine: "auto"`: routes to sparse ONLY when the problem
 * is genuinely large and sparse enough that sparse LU beats the dense tableau.
 */
export function shouldUseSparseAuto(model: ModelDefinition): boolean {
    if (!isSparseEligible(model)) return false;

    const cKeys = Object.keys(model.constraints);
    const vKeys = Object.keys(model.variables);
    const numRows = cKeys.length;
    const numCols = vKeys.length;

    // Small/medium LPs are faster in the dense WASM/SIMD tableau.
    if (numRows < 400 || numCols < 300) return false;
    if (numRows * numCols < 180_000) return false;

    // Quick nnz scan (sample or exact — scanning keys is very cheap vs solving).
    const objName = model.optimize as string;
    let nnz = 0;
    const maxNnz = Math.floor(numRows * numCols * 0.05);
    for (let j = 0; j < numCols; j++) {
        const coeffs = model.variables[vKeys[j]];
        const keys = Object.keys(coeffs);
        for (let k = 0; k < keys.length; k++) {
            const key = keys[k];
            if (key !== objName && coeffs[key] !== 0 && hasOwn.call(model.constraints, key)) {
                nnz++;
            }
        }
        if (nnz > maxNnz) return false;
    }
    return true;
}

interface ParsedConstraint {
    lb: number;
    ub: number;
    nnz: number;
    firstCol: number;
    firstCoeff: number;
}

function parseConstraintBounds(
    constraints: Record<string, ConstraintBound | string>,
    cNames: string[]
): Map<string, ParsedConstraint> | null {
    const map = new Map<string, ParsedConstraint>();
    for (let i = 0; i < cNames.length; i++) {
        const name = cNames[i];
        const raw = constraints[name];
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
        if (!Number.isFinite(lb) && lb !== -Infinity) return null;
        if (!Number.isFinite(ub) && ub !== Infinity) return null;
        map.set(name, { lb, ub, nnz: 0, firstCol: -1, firstCoeff: 0 });
    }
    return map;
}

function nearestPow2(val: number): number {
    if (!Number.isFinite(val) || val <= 0) return 1;
    const exp = Math.max(-20, Math.min(20, Math.round(Math.log2(val))));
    return Math.pow(2, exp);
}

function computeScaling(
    n: number,
    m: number,
    colPtr: Int32Array,
    rowIdx: Int32Array,
    origColVal: Float64Array,
    origCost: Float64Array
): { rowScale: Float64Array; colScale: Float64Array; costScale: number } {
    const rowScale = new Float64Array(m).fill(1);
    const colScale = new Float64Array(n).fill(1);

    let globalMin = Infinity;
    let globalMax = 0;
    for (let k = 0; k < origColVal.length; k++) {
        const a = Math.abs(origColVal[k]);
        if (a > 0) {
            if (a < globalMin) globalMin = a;
            if (a > globalMax) globalMax = a;
        }
    }

    // Skip matrix equilibration if already well-scaled.
    if (globalMax > 0 && globalMax / Math.max(globalMin, 1e-30) > 16) {
        const rowMax = new Float64Array(m);
        for (let pass = 0; pass < 4; pass++) {
            rowMax.fill(0);
            for (let j = 0; j < n; j++) {
                const cs = colScale[j];
                const start = colPtr[j];
                const end = colPtr[j + 1];
                for (let k = start; k < end; k++) {
                    const r = rowIdx[k];
                    const v = Math.abs(origColVal[k]) * rowScale[r] * cs;
                    if (v > rowMax[r]) rowMax[r] = v;
                }
            }
            for (let i = 0; i < m; i++) {
                if (rowMax[i] > 0) {
                    rowScale[i] /= nearestPow2(Math.sqrt(rowMax[i]));
                }
            }
            for (let j = 0; j < n; j++) {
                let cMax = 0;
                const cs = colScale[j];
                const start = colPtr[j];
                const end = colPtr[j + 1];
                for (let k = start; k < end; k++) {
                    const v = Math.abs(origColVal[k]) * rowScale[rowIdx[k]] * cs;
                    if (v > cMax) cMax = v;
                }
                if (cMax > 0) {
                    colScale[j] /= nearestPow2(Math.sqrt(cMax));
                }
            }
        }
    }

    // Power-of-2 cost scaling if objective magnitudes are extreme.
    let maxCost = 0;
    for (let j = 0; j < n; j++) {
        const c = Math.abs(origCost[j] * colScale[j]);
        if (c > maxCost) maxCost = c;
    }
    const costScale =
        maxCost > 1e4 || (maxCost > 0 && maxCost < 1e-3) ? 1 / nearestPow2(maxCost) : 1;

    return { rowScale, colScale, costScale };
}

function buildCsr(
    n: number,
    m: number,
    colPtr: Int32Array,
    rowIdx: Int32Array,
    colVal: Float64Array
): { rowPtr: Int32Array; csrColIdx: Int32Array; csrVal: Float64Array } {
    const nnz = colVal.length;
    const rowPtr = new Int32Array(m + 1);
    for (let k = 0; k < nnz; k++) {
        rowPtr[rowIdx[k] + 1]++;
    }
    for (let i = 0; i < m; i++) {
        rowPtr[i + 1] += rowPtr[i];
    }
    const csrColIdx = new Int32Array(nnz);
    const csrVal = new Float64Array(nnz);
    const cursor = new Int32Array(rowPtr);
    for (let j = 0; j < n; j++) {
        const start = colPtr[j];
        const end = colPtr[j + 1];
        for (let k = start; k < end; k++) {
            const pos = cursor[rowIdx[k]]++;
            csrColIdx[pos] = j;
            csrVal[pos] = colVal[k];
        }
    }
    return { rowPtr, csrColIdx, csrVal };
}

/**
 * Compile a JSON ModelDefinition into a scaled SparseLP in standard bounded form.
 */
export function compileSparseLP(model: ModelDefinition): CompileResult {
    const isMinimization = model.opType !== "max";
    const objName = model.optimize as string;
    const varNames = Object.keys(model.variables);
    const n = varNames.length;
    const cNames = Object.keys(model.constraints);
    const unrestricted = model.unrestricted ?? {};

    const cMap = parseConstraintBounds(model.constraints, cNames);
    if (!cMap) return { status: "fallback" };

    // Determine whether optimize names an attribute or directly a variable.
    let objectiveIsAttribute = false;
    for (let j = 0; j < n; j++) {
        if (hasOwn.call(model.variables[varNames[j]], objName)) {
            objectiveIsAttribute = true;
            break;
        }
    }
    const objectiveIsVariable = !objectiveIsAttribute && varNames.includes(objName);

    // First pass: count nonzeros per constraint to identify empty & singleton rows.
    const origCost = new Float64Array(n);
    const varLb = new Float64Array(n);
    const varUb = new Float64Array(n);
    for (let j = 0; j < n; j++) {
        const vName = varNames[j];
        varLb[j] = unrestricted[vName] ? -Infinity : 0;
        varUb[j] = Infinity;

        const coeffs = model.variables[vName];
        const rawCost = objectiveIsVariable ? (vName === objName ? 1 : 0) : coeffs[objName] || 0;
        if (!Number.isFinite(rawCost)) return { status: "fallback" };
        origCost[j] = isMinimization ? rawCost : -rawCost;

        const keys = Object.keys(coeffs);
        for (let k = 0; k < keys.length; k++) {
            const key = keys[k];
            if (key === objName) continue;
            const entry = cMap.get(key);
            if (!entry) continue;
            const val = coeffs[key];
            if (!Number.isFinite(val)) return { status: "fallback" };
            if (val === 0) continue;
            if (entry.nnz === 0) {
                entry.firstCol = j;
                entry.firstCoeff = val;
            }
            entry.nnz++;
        }
    }

    // Fold empty rows (check feasibility) and singleton rows (tighten column bounds).
    const activeRowId = new Map<string, number>();
    const activeRowLb: number[] = [];
    const activeRowUb: number[] = [];

    for (const [name, c] of cMap) {
        if (c.lb > c.ub + BOUND_TOL) return { status: "infeasible" };
        if (c.nnz === 0) {
            if (0 < c.lb - BOUND_TOL || 0 > c.ub + BOUND_TOL) {
                return { status: "infeasible" };
            }
            continue;
        }
        if (c.nnz === 1) {
            const col = c.firstCol;
            const a = c.firstCoeff;
            let newLb = -Infinity;
            let newUb = Infinity;
            if (a > 0) {
                if (c.lb > -Infinity) newLb = c.lb / a;
                if (c.ub < Infinity) newUb = c.ub / a;
            } else {
                if (c.ub < Infinity) newLb = c.ub / a;
                if (c.lb > -Infinity) newUb = c.lb / a;
            }
            if (newLb > varLb[col]) varLb[col] = newLb;
            if (newUb < varUb[col]) varUb[col] = newUb;
            continue;
        }
        activeRowId.set(name, activeRowLb.length);
        activeRowLb.push(c.lb);
        activeRowUb.push(c.lb > c.ub ? c.lb : c.ub);
    }

    // Verify folded column bounds are consistent.
    for (let j = 0; j < n; j++) {
        if (varLb[j] > varUb[j] + BOUND_TOL) return { status: "infeasible" };
        if (varLb[j] > varUb[j]) varUb[j] = varLb[j];
    }

    const m = activeRowLb.length;
    const totalVars = n + m;

    // Second pass: count active nnz and fill CSC for structural columns.
    const colPtr = new Int32Array(n + 1);
    for (let j = 0; j < n; j++) {
        const coeffs = model.variables[varNames[j]];
        const keys = Object.keys(coeffs);
        let count = 0;
        for (let k = 0; k < keys.length; k++) {
            const key = keys[k];
            if (key === objName) continue;
            if (coeffs[key] !== 0 && activeRowId.has(key)) count++;
        }
        colPtr[j + 1] = colPtr[j] + count;
    }

    const nnz = colPtr[n];
    const rowIdx = new Int32Array(nnz);
    const origColVal = new Float64Array(nnz);
    for (let j = 0; j < n; j++) {
        const coeffs = model.variables[varNames[j]];
        const keys = Object.keys(coeffs);
        let pos = colPtr[j];
        for (let k = 0; k < keys.length; k++) {
            const key = keys[k];
            if (key === objName) continue;
            const val = coeffs[key];
            if (val === 0) continue;
            const r = activeRowId.get(key);
            if (r !== undefined) {
                rowIdx[pos] = r;
                origColVal[pos] = val;
                pos++;
            }
        }
    }

    const { rowScale, colScale, costScale } = computeScaling(
        n,
        m,
        colPtr,
        rowIdx,
        origColVal,
        origCost
    );

    const colVal = new Float64Array(nnz);
    for (let j = 0; j < n; j++) {
        const cs = colScale[j];
        const start = colPtr[j];
        const end = colPtr[j + 1];
        for (let k = start; k < end; k++) {
            colVal[k] = origColVal[k] * rowScale[rowIdx[k]] * cs;
        }
    }

    const { rowPtr, csrColIdx, csrVal } = buildCsr(n, m, colPtr, rowIdx, colVal);

    const cost = new Float64Array(totalVars);
    const lower = new Float64Array(totalVars);
    const upper = new Float64Array(totalVars);
    const origLower = new Float64Array(totalVars);
    const origUpper = new Float64Array(totalVars);

    for (let j = 0; j < n; j++) {
        const cs = colScale[j];
        cost[j] = origCost[j] * cs * costScale;
        origLower[j] = varLb[j];
        origUpper[j] = varUb[j];
        lower[j] = varLb[j] === -Infinity ? -Infinity : varLb[j] / cs;
        upper[j] = varUb[j] === Infinity ? Infinity : varUb[j] / cs;
    }
    for (let i = 0; i < m; i++) {
        const rs = rowScale[i];
        origLower[n + i] = activeRowLb[i];
        origUpper[n + i] = activeRowUb[i];
        lower[n + i] = activeRowLb[i] === -Infinity ? -Infinity : activeRowLb[i] * rs;
        upper[n + i] = activeRowUb[i] === Infinity ? Infinity : activeRowUb[i] * rs;
    }

    return {
        status: "ok",
        lp: {
            n,
            m,
            totalVars,
            isMinimization,
            varNames,
            colPtr,
            rowIdx,
            colVal,
            rowPtr,
            csrColIdx,
            csrVal,
            cost,
            lower,
            upper,
            rowScale,
            colScale,
            costScale,
            origCost,
            origLower,
            origUpper,
            origColVal,
        },
    };
}
