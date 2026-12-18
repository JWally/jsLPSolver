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

    // ---- Optional MIP metadata (present for compiled MIPs) ----
    /** 1 if structural column j is integer-constrained, 0 otherwise (length n). */
    isInteger?: Uint8Array;
    /** 1 if structural column j is binary (integer with bounds [0, 1]), 0 otherwise (length n). */
    isBinary?: Uint8Array;
    /** Indices of all integer structural columns. */
    intVars?: Int32Array;
    /** Unscaled CSR values corresponding to rowPtr/csrColIdx (length nnz). */
    origCsrVal?: Float64Array;
    /** Constant objective offset accumulated by presolve fixed-variable substitutions (min sense). */
    objOffset?: number;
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
 * Checks whether a JSON model is eligible for the sparse MIP branch-and-cut engine.
 */
export function isSparseMipEligible(model: ModelDefinition): boolean {
    if (typeof model.optimize !== "string") return false;
    if (model.external) return false;
    if (!model.constraints || !model.variables) return false;
    if (model.options?.keep_solutions) return false;
    if (!hasTruthyFlag(model.ints) && !hasTruthyFlag(model.binaries)) return false;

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
 * Fast heuristic for `engine: "auto"` on MIPs: routes to Sparse MIP only when
 * the instance is large and sparse enough that sparse LU B&C beats dense B&C.
 */
export function shouldUseSparseMipAuto(model: ModelDefinition): boolean {
    if (!isSparseMipEligible(model)) return false;

    const constraints = model.constraints;
    const variables = model.variables;
    const cKeys = Object.keys(constraints);
    const vKeys = Object.keys(variables);
    const numRows = cKeys.length;
    const numCols = vKeys.length;

    if (numRows < 170 || numCols < 320) return false;
    if (numRows * numCols < 90_000) return false;

    // Count active (non-singleton) rows with zero per-column array allocations.
    const objName = model.optimize as string;
    const rowCounts: Record<string, number> = Object.create(null);
    let nnz = 0;
    let activeRows = 0;
    const maxNnz = Math.floor(numRows * numCols * 0.02);

    for (let j = 0; j < numCols; j++) {
        const coeffs = variables[vKeys[j]];
        for (const key in coeffs) {
            if (key !== objName && coeffs[key] !== 0 && hasOwn.call(constraints, key)) {
                nnz++;
                const prev = rowCounts[key] || 0;
                if (prev === 1) activeRows++;
                rowCounts[key] = prev + 1;
            }
        }
        if (nnz > maxNnz) return false;
    }

    return activeRows >= 170 && activeRows * numCols >= 60_000;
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

/** A single sparse cutting plane `sum_k vals[k] * x[cols[k]] <= rhs` in unscaled coordinates. */
export interface SparseCutRow {
    cols: Int32Array;
    vals: Float64Array;
    rhs: number;
}

/** Unscaled CSC MIP data ready to be equilibrated and compiled into a SparseLP. */
export interface UnscaledMipInput {
    n: number;
    m: number;
    isMinimization: boolean;
    varNames: string[];
    colPtr: Int32Array;
    rowIdx: Int32Array;
    origColVal: Float64Array;
    origCost: Float64Array;
    varLb: Float64Array;
    varUb: Float64Array;
    rowLb: Float64Array;
    rowUb: Float64Array;
    isInteger: Uint8Array;
    isBinary: Uint8Array;
    objOffset?: number;
}

function buildCsrDual(
    n: number,
    m: number,
    colPtr: Int32Array,
    rowIdx: Int32Array,
    colVal: Float64Array,
    origColVal: Float64Array
): { rowPtr: Int32Array; csrColIdx: Int32Array; csrVal: Float64Array; origCsrVal: Float64Array } {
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
    const origCsrVal = new Float64Array(nnz);
    const cursor = new Int32Array(rowPtr);
    for (let j = 0; j < n; j++) {
        const start = colPtr[j];
        const end = colPtr[j + 1];
        for (let k = start; k < end; k++) {
            const pos = cursor[rowIdx[k]]++;
            csrColIdx[pos] = j;
            csrVal[pos] = colVal[k];
            origCsrVal[pos] = origColVal[k];
        }
    }
    return { rowPtr, csrColIdx, csrVal, origCsrVal };
}

function collectIntVars(isInteger: Uint8Array): Int32Array {
    let count = 0;
    for (let j = 0; j < isInteger.length; j++) {
        if (isInteger[j] === 1) count++;
    }
    const intVars = new Int32Array(count);
    let idx = 0;
    for (let j = 0; j < isInteger.length; j++) {
        if (isInteger[j] === 1) intVars[idx++] = j;
    }
    return intVars;
}

/**
 * Build a power-of-2 Ruiz-equilibrated SparseLP (including MIP metadata & unscaled CSR)
 * from unscaled CSC arrays. Used by both `compileSparseMip` and `sparse-presolve`.
 */
export function buildSparseLPFromUnscaled(input: UnscaledMipInput): SparseLP {
    const { n, m, colPtr, rowIdx, origColVal, origCost, varLb, varUb, rowLb, rowUb } = input;
    const totalVars = n + m;
    const nnz = origColVal.length;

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

    const { rowPtr, csrColIdx, csrVal, origCsrVal } = buildCsrDual(
        n,
        m,
        colPtr,
        rowIdx,
        colVal,
        origColVal
    );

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
        origLower[n + i] = rowLb[i];
        origUpper[n + i] = rowUb[i];
        lower[n + i] = rowLb[i] === -Infinity ? -Infinity : rowLb[i] * rs;
        upper[n + i] = rowUb[i] === Infinity ? Infinity : rowUb[i] * rs;
    }

    return {
        n,
        m,
        totalVars,
        isMinimization: input.isMinimization,
        varNames: input.varNames,
        colPtr,
        rowIdx,
        colVal,
        rowPtr,
        csrColIdx,
        csrVal,
        origCsrVal,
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
        isInteger: input.isInteger,
        isBinary: input.isBinary,
        intVars: collectIntVars(input.isInteger),
        objOffset: input.objOffset ?? 0,
    };
}

/**
 * Compile a JSON MIP ModelDefinition into a scaled SparseLP with integer/binary metadata.
 * Folds singleton constraints into variable bounds and tightens integer bounds to integers.
 */
export function compileSparseMip(model: ModelDefinition): CompileResult {
    const isMinimization = model.opType !== "max";
    const objName = model.optimize as string;
    const varNames = Object.keys(model.variables);
    const n = varNames.length;
    const cNames = Object.keys(model.constraints);
    const unrestricted = model.unrestricted ?? {};
    const intsMap = model.ints ?? {};
    const binsMap = model.binaries ?? {};

    const cMap = parseConstraintBounds(model.constraints, cNames);
    if (!cMap) return { status: "fallback" };

    let objectiveIsAttribute = false;
    for (let j = 0; j < n; j++) {
        if (hasOwn.call(model.variables[varNames[j]], objName)) {
            objectiveIsAttribute = true;
            break;
        }
    }
    const objectiveIsVariable = !objectiveIsAttribute && varNames.includes(objName);

    const origCost = new Float64Array(n);
    const varLb = new Float64Array(n);
    const varUb = new Float64Array(n);
    const isInteger = new Uint8Array(n);
    const isBinary = new Uint8Array(n);

    for (let j = 0; j < n; j++) {
        const vName = varNames[j];
        const bin = Boolean(binsMap[vName]);
        const intFlag = Boolean(intsMap[vName]) || bin;
        isInteger[j] = intFlag ? 1 : 0;
        varLb[j] = bin ? 0 : unrestricted[vName] ? -Infinity : 0;
        varUb[j] = bin ? 1 : Infinity;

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

    // Tighten integer bounds to integers and detect binary variables [0, 1].
    for (let j = 0; j < n; j++) {
        if (isInteger[j] === 1) {
            if (varLb[j] > -Infinity) varLb[j] = Math.ceil(varLb[j] - BOUND_TOL);
            if (varUb[j] < Infinity) varUb[j] = Math.floor(varUb[j] + BOUND_TOL);
        }
        if (varLb[j] > varUb[j] + BOUND_TOL) return { status: "infeasible" };
        if (varLb[j] > varUb[j]) varUb[j] = varLb[j];
        if (isInteger[j] === 1 && varLb[j] === 0 && varUb[j] === 1) {
            isBinary[j] = 1;
        }
    }

    const m = activeRowLb.length;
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

    const rowLb = Float64Array.from(activeRowLb);
    const rowUb = Float64Array.from(activeRowUb);

    return {
        status: "ok",
        lp: buildSparseLPFromUnscaled({
            n,
            m,
            isMinimization,
            varNames,
            colPtr,
            rowIdx,
            origColVal,
            origCost,
            varLb,
            varUb,
            rowLb,
            rowUb,
            isInteger,
            isBinary,
        }),
    };
}

/**
 * Append sparse cutting planes `a^T x <= rhs` to an existing SparseLP while
 * preserving exact existing `colScale`, `costScale`, and `rowScale[0..m-1]`
 * so any dual-feasible basis stays immediately dual feasible with basic cut slacks.
 */
export function appendCutRowsToSparseLP(lp: SparseLP, cuts: SparseCutRow[]): SparseLP {
    const kCuts = cuts.length;
    if (kCuts === 0) return lp;

    const n = lp.n;
    const oldM = lp.m;
    const newM = oldM + kCuts;
    const newTotal = n + newM;

    const rowScale = new Float64Array(newM);
    rowScale.set(lp.rowScale);

    // Count added nonzeros per structural column and compute power-of-2 scale per cut row.
    const addColCount = new Int32Array(n);
    let addedNnz = 0;
    for (let c = 0; c < kCuts; c++) {
        const cut = cuts[c];
        let maxAbs = 0;
        for (let p = 0; p < cut.cols.length; p++) {
            const j = cut.cols[p];
            addColCount[j]++;
            const v = Math.abs(cut.vals[p]) * lp.colScale[j];
            if (v > maxAbs) maxAbs = v;
        }
        addedNnz += cut.cols.length;
        rowScale[oldM + c] = maxAbs > 0 ? 1 / nearestPow2(maxAbs) : 1;
    }

    const oldNnz = lp.origColVal.length;
    const newNnz = oldNnz + addedNnz;
    const colPtr = new Int32Array(n + 1);
    for (let j = 0; j < n; j++) {
        colPtr[j + 1] = colPtr[j] + (lp.colPtr[j + 1] - lp.colPtr[j]) + addColCount[j];
    }

    const rowIdx = new Int32Array(newNnz);
    const colVal = new Float64Array(newNnz);
    const origColVal = new Float64Array(newNnz);
    const cursor = new Int32Array(n);

    // Copy existing CSC entries
    for (let j = 0; j < n; j++) {
        const oldStart = lp.colPtr[j];
        const oldEnd = lp.colPtr[j + 1];
        const dst = colPtr[j];
        const len = oldEnd - oldStart;
        rowIdx.set(lp.rowIdx.subarray(oldStart, oldEnd), dst);
        colVal.set(lp.colVal.subarray(oldStart, oldEnd), dst);
        origColVal.set(lp.origColVal.subarray(oldStart, oldEnd), dst);
        cursor[j] = dst + len;
    }

    // Append new cut entries
    for (let c = 0; c < kCuts; c++) {
        const cut = cuts[c];
        const r = oldM + c;
        const rs = rowScale[r];
        for (let p = 0; p < cut.cols.length; p++) {
            const j = cut.cols[p];
            const pos = cursor[j]++;
            const raw = cut.vals[p];
            rowIdx[pos] = r;
            origColVal[pos] = raw;
            colVal[pos] = raw * rs * lp.colScale[j];
        }
    }

    const { rowPtr, csrColIdx, csrVal, origCsrVal } = buildCsrDual(
        n,
        newM,
        colPtr,
        rowIdx,
        colVal,
        origColVal
    );

    const cost = new Float64Array(newTotal);
    cost.set(lp.cost);
    const lower = new Float64Array(newTotal);
    lower.set(lp.lower);
    const upper = new Float64Array(newTotal);
    upper.set(lp.upper);
    const origLower = new Float64Array(newTotal);
    origLower.set(lp.origLower);
    const origUpper = new Float64Array(newTotal);
    origUpper.set(lp.origUpper);

    for (let c = 0; c < kCuts; c++) {
        const lv = n + oldM + c;
        const rs = rowScale[oldM + c];
        const rhs = cuts[c].rhs;
        origLower[lv] = -Infinity;
        origUpper[lv] = rhs;
        lower[lv] = -Infinity;
        upper[lv] = rhs * rs;
    }

    return {
        ...lp,
        m: newM,
        totalVars: newTotal,
        colPtr,
        rowIdx,
        colVal,
        rowPtr,
        csrColIdx,
        csrVal,
        origCsrVal,
        cost,
        lower,
        upper,
        rowScale,
        origLower,
        origUpper,
        origColVal,
    };
}

/**
 * Remove inactive rows (where `keepRowMask[i] === 0`) while preserving exact
 * scaling factors for all kept rows and columns.
 */
export function removeRowsFromSparseLP(
    lp: SparseLP,
    keepRowMask: Uint8Array
): { lp: SparseLP; oldToNewRow: Int32Array } {
    const n = lp.n;
    const oldM = lp.m;
    const oldToNewRow = new Int32Array(oldM).fill(-1);
    let newM = 0;
    for (let i = 0; i < oldM; i++) {
        if (keepRowMask[i] === 1) oldToNewRow[i] = newM++;
    }
    if (newM === oldM) {
        return { lp, oldToNewRow };
    }

    const newTotal = n + newM;
    const rowScale = new Float64Array(newM);
    for (let i = 0; i < oldM; i++) {
        const nr = oldToNewRow[i];
        if (nr !== -1) rowScale[nr] = lp.rowScale[i];
    }

    const colPtr = new Int32Array(n + 1);
    for (let j = 0; j < n; j++) {
        let count = 0;
        for (let k = lp.colPtr[j]; k < lp.colPtr[j + 1]; k++) {
            if (oldToNewRow[lp.rowIdx[k]] !== -1) count++;
        }
        colPtr[j + 1] = colPtr[j] + count;
    }
    const newNnz = colPtr[n];
    const rowIdx = new Int32Array(newNnz);
    const colVal = new Float64Array(newNnz);
    const origColVal = new Float64Array(newNnz);
    for (let j = 0; j < n; j++) {
        let pos = colPtr[j];
        for (let k = lp.colPtr[j]; k < lp.colPtr[j + 1]; k++) {
            const nr = oldToNewRow[lp.rowIdx[k]];
            if (nr !== -1) {
                rowIdx[pos] = nr;
                colVal[pos] = lp.colVal[k];
                origColVal[pos] = lp.origColVal[k];
                pos++;
            }
        }
    }

    const { rowPtr, csrColIdx, csrVal, origCsrVal } = buildCsrDual(
        n,
        newM,
        colPtr,
        rowIdx,
        colVal,
        origColVal
    );

    const cost = new Float64Array(newTotal);
    const lower = new Float64Array(newTotal);
    const upper = new Float64Array(newTotal);
    const origLower = new Float64Array(newTotal);
    const origUpper = new Float64Array(newTotal);

    cost.set(lp.cost.subarray(0, n));
    lower.set(lp.lower.subarray(0, n));
    upper.set(lp.upper.subarray(0, n));
    origLower.set(lp.origLower.subarray(0, n));
    origUpper.set(lp.origUpper.subarray(0, n));

    for (let i = 0; i < oldM; i++) {
        const nr = oldToNewRow[i];
        if (nr === -1) continue;
        lower[n + nr] = lp.lower[n + i];
        upper[n + nr] = lp.upper[n + i];
        origLower[n + nr] = lp.origLower[n + i];
        origUpper[n + nr] = lp.origUpper[n + i];
    }

    return {
        oldToNewRow,
        lp: {
            ...lp,
            m: newM,
            totalVars: newTotal,
            colPtr,
            rowIdx,
            colVal,
            rowPtr,
            csrColIdx,
            csrVal,
            origCsrVal,
            cost,
            lower,
            upper,
            rowScale,
            origLower,
            origUpper,
            origColVal,
        },
    };
}
