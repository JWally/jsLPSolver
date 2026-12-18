/**
 * @file src/sparse/lu.ts
 * @description Sparse LU factorization with Markowitz pivoting, hyper-sparse
 * Gilbert-Peierls triangular solves, and Product-Form (PFI) eta updates.
 *
 * Factors basis B as P * B * Q = L * U:
 * - Phase 1: Column & row singleton peeling (zero fill-in, peels 70-95% of LP bases).
 * - Phase 2: Column-oriented Markowitz elimination with degree buckets and
 *   column-wise threshold partial pivoting (u = 0.1).
 * - Solves: Iterative Gilbert-Peierls DFS for hyper-sparse ftran/btran,
 *   automatically switching to a tight dense loop when fill exceeds 12% of m.
 * - Updates: Sparse PFI eta vectors between periodic refactorizations.
 */
import type { SparseLP } from "./csc";

const PIVOT_THRESHOLD = 0.1;
const SINGULAR_TOL = 1e-13;
const DROP_TOL = 1e-13;
const ZERO_TOL = 1e-15;
const SEARCH_LIMIT = 4;

export interface FactorResult {
    singularCount: number;
    /** Pairs of (basisSlot, logicalVarIndex) where singular columns were replaced. */
    replacements: Array<{ slot: number; logicalVar: number }>;
}

/**
 * Sparse LU basis representation supporting hyper-sparse ftran/btran and PFI updates.
 */
export class SparseLU {
    readonly m: number;

    // Permutations: P * B * Q = L * U
    // rowPerm[k] = origRow, invRowPerm[origRow] = k
    // colPerm[k] = basisSlot, invColPerm[basisSlot] = k
    private rowPerm: Int32Array;
    private invRowPerm: Int32Array;
    private colPerm: Int32Array;
    private invColPerm: Int32Array;

    // L stored by columns (for ftran L w = z) and by rows (for btran L^T w = v)
    private lColPtr: Int32Array;
    private lRowIdx: Int32Array;
    private lColVal: Float64Array;
    private lRowPtr: Int32Array;
    private lColIdx: Int32Array;
    private lRowVal: Float64Array;

    // U stored by rows (for btran U^T v = z) and by columns (for ftran U y = w)
    private uDiag: Float64Array;
    private uInvDiag: Float64Array;
    private uRowPtr: Int32Array;
    private uColIdx: Int32Array;
    private uRowVal: Float64Array;
    private uColPtr: Int32Array;
    private uRowIdx: Int32Array;
    private uColVal: Float64Array;

    private luNnz = 0;

    // PFI eta vectors: B_curr = B_0 * E_0 * ... * E_{etaCount-1}
    private maxEtas: number;
    etaCount = 0;
    private etaPivot: Int32Array;
    private etaInvDiag: Float64Array;
    private etaStart: Int32Array;
    private etaIdx: Int32Array;
    private etaVal: Float64Array;
    private etaNnz = 0;
    private etaCapacity: number;

    // Reusable solve workspaces (guaranteed all-zero between calls)
    private workA: Float64Array;
    private workB: Float64Array;
    private colRhsIdx: Int32Array;
    private seedBuf: Int32Array;
    private dfsStack: Int32Array;
    private dfsEdge: Int32Array;
    private dfsMark: Int32Array;
    private topoOrder: Int32Array;
    private markCounter = 1;
    private touchedFlag: Int32Array;
    private touchedMark = 1;

    constructor(m: number) {
        this.m = m;
        this.rowPerm = new Int32Array(m);
        this.invRowPerm = new Int32Array(m);
        this.colPerm = new Int32Array(m);
        this.invColPerm = new Int32Array(m);

        this.lColPtr = new Int32Array(m + 1);
        this.lRowIdx = new Int32Array(0);
        this.lColVal = new Float64Array(0);
        this.lRowPtr = new Int32Array(m + 1);
        this.lColIdx = new Int32Array(0);
        this.lRowVal = new Float64Array(0);

        this.uDiag = new Float64Array(m);
        this.uInvDiag = new Float64Array(m);
        this.uRowPtr = new Int32Array(m + 1);
        this.uColIdx = new Int32Array(0);
        this.uRowVal = new Float64Array(0);
        this.uColPtr = new Int32Array(m + 1);
        this.uRowIdx = new Int32Array(0);
        this.uColVal = new Float64Array(0);

        this.maxEtas = Math.min(100, Math.max(40, Math.floor(m / 4)));
        this.etaPivot = new Int32Array(this.maxEtas + 4);
        this.etaInvDiag = new Float64Array(this.maxEtas + 4);
        this.etaStart = new Int32Array(this.maxEtas + 5);
        this.etaCapacity = Math.max(256, m * 8);
        this.etaIdx = new Int32Array(this.etaCapacity);
        this.etaVal = new Float64Array(this.etaCapacity);

        this.workA = new Float64Array(m);
        this.workB = new Float64Array(m);
        this.colRhsIdx = new Int32Array(m);
        this.seedBuf = new Int32Array(m);
        this.dfsStack = new Int32Array(m);
        this.dfsEdge = new Int32Array(m);
        this.dfsMark = new Int32Array(m);
        this.topoOrder = new Int32Array(m);
        this.touchedFlag = new Int32Array(m);
    }

    /** Reset to the initial all-logical basis B = -I in O(m). */
    setIdentityBasis(): void {
        const m = this.m;
        for (let i = 0; i < m; i++) {
            this.rowPerm[i] = i;
            this.invRowPerm[i] = i;
            this.colPerm[i] = i;
            this.invColPerm[i] = i;
            this.uDiag[i] = -1;
            this.uInvDiag[i] = -1;
        }
        this.lColPtr.fill(0);
        this.lRowPtr.fill(0);
        this.uRowPtr.fill(0);
        this.uColPtr.fill(0);
        this.lRowIdx = new Int32Array(0);
        this.lColVal = new Float64Array(0);
        this.lColIdx = new Int32Array(0);
        this.lRowVal = new Float64Array(0);
        this.uColIdx = new Int32Array(0);
        this.uRowVal = new Float64Array(0);
        this.uRowIdx = new Int32Array(0);
        this.uColVal = new Float64Array(0);
        this.luNnz = m;
        this.etaCount = 0;
        this.etaNnz = 0;
        this.etaStart[0] = 0;
    }

    /** Whether refactorization is recommended due to eta count or fill growth. */
    shouldRefactor(): boolean {
        if (this.etaCount >= this.maxEtas) return true;
        if (this.etaCount >= 24 && this.etaNnz > Math.max(2 * this.luNnz, 4 * this.m)) {
            return true;
        }
        return false;
    }

    /** Capture current append-only PFI eta checkpoint for zero-refactor probe rollback. */
    getEtaCheckpoint(): { etaCount: number; etaNnz: number } {
        return { etaCount: this.etaCount, etaNnz: this.etaNnz };
    }

    /** Truncate PFI etas back to a previously captured checkpoint (valid if no refactor occurred). */
    rollbackEtas(etaCount: number, etaNnz: number): void {
        this.etaCount = etaCount;
        this.etaNnz = etaNnz;
        this.etaStart[etaCount] = etaNnz;
    }

    /** Append a PFI eta vector for replacing basis column `pivotRow` with `alpha_q`. */
    addEta(pivotRow: number, colVal: Float64Array, colIdx: Int32Array, colNnz: number): void {
        const piv = colVal[pivotRow];
        const invPiv = 1 / piv;
        const needed = this.etaNnz + colNnz;
        if (needed > this.etaCapacity) {
            this.growEtaStorage(needed * 2);
        }
        if (this.etaCount >= this.etaPivot.length) {
            const newMax = this.etaPivot.length * 2;
            const nextPiv = new Int32Array(newMax);
            nextPiv.set(this.etaPivot);
            this.etaPivot = nextPiv;
            const nextInv = new Float64Array(newMax);
            nextInv.set(this.etaInvDiag);
            this.etaInvDiag = nextInv;
            const nextStart = new Int32Array(newMax + 1);
            nextStart.set(this.etaStart);
            this.etaStart = nextStart;
        }

        const idx = this.etaCount;
        this.etaPivot[idx] = pivotRow;
        this.etaInvDiag[idx] = invPiv;
        this.etaStart[idx] = this.etaNnz;

        let pos = this.etaNnz;
        for (let k = 0; k < colNnz; k++) {
            const r = colIdx[k];
            if (r === pivotRow) continue;
            const v = colVal[r];
            if (Math.abs(v) > ZERO_TOL) {
                this.etaIdx[pos] = r;
                this.etaVal[pos] = -v * invPiv;
                pos++;
            }
        }
        this.etaNnz = pos;
        this.etaCount = idx + 1;
        this.etaStart[this.etaCount] = pos;
    }

    private growEtaStorage(newCap: number): void {
        const nextIdx = new Int32Array(newCap);
        nextIdx.set(this.etaIdx);
        this.etaIdx = nextIdx;
        const nextVal = new Float64Array(newCap);
        nextVal.set(this.etaVal);
        this.etaVal = nextVal;
        this.etaCapacity = newCap;
    }

    /**
     * Factorize the current basis B defined by `basicVars[0..m-1]`.
     * Repairs any singular columns by substituting logical unit columns.
     */
    factorize(lp: SparseLP, basicVars: Int32Array): FactorResult {
        const m = this.m;
        const n = lp.n;
        this.etaCount = 0;
        this.etaNnz = 0;
        this.etaStart[0] = 0;

        if (m === 0) {
            return { singularCount: 0, replacements: [] };
        }

        // Build active column & row adjacency lists for B.
        const colRows: number[][] = new Array(m);
        const colVals: number[][] = new Array(m);
        const rowCols: number[][] = new Array(m);
        const colMax = new Float64Array(m);
        const rowActive = new Uint8Array(m).fill(1);
        const colActive = new Uint8Array(m).fill(1);

        for (let i = 0; i < m; i++) {
            rowCols[i] = [];
        }

        for (let c = 0; c < m; c++) {
            const v = basicVars[c];
            if (v >= n) {
                const r = v - n;
                colRows[c] = [r];
                colVals[c] = [-1];
                colMax[c] = 1;
                rowCols[r].push(c);
            } else {
                const start = lp.colPtr[v];
                const end = lp.colPtr[v + 1];
                const len = end - start;
                const rows = new Array<number>(len);
                const vals = new Array<number>(len);
                let mx = 0;
                for (let p = 0; p < len; p++) {
                    const r = lp.rowIdx[start + p];
                    const val = lp.colVal[start + p];
                    rows[p] = r;
                    vals[p] = val;
                    const av = Math.abs(val);
                    if (av > mx) mx = av;
                    rowCols[r].push(c);
                }
                colRows[c] = rows;
                colVals[c] = vals;
                colMax[c] = mx;
            }
        }

        // Temporary per-step storage of L columns (origRow, mult) and U rows (origCol, val).
        const rawLRows: number[][] = new Array(m);
        const rawLVals: number[][] = new Array(m);
        const rawUCols: number[][] = new Array(m);
        const rawUVals: number[][] = new Array(m);

        const colSingQ = new Int32Array(m * 2);
        const rowSingQ = new Int32Array(m * 2);
        let colSingHead = 0;
        let colSingTail = 0;
        let rowSingHead = 0;
        let rowSingTail = 0;

        for (let i = 0; i < m; i++) {
            if (colRows[i].length === 1) colSingQ[colSingTail++] = i;
            if (rowCols[i].length === 1) rowSingQ[rowSingTail++] = i;
        }

        let step = 0;

        // ---- Phase 1: Singleton peeling ----
        while (colSingHead < colSingTail || rowSingHead < rowSingTail) {
            if (colSingHead < colSingTail) {
                const c = colSingQ[colSingHead++];
                if (!colActive[c] || colRows[c].length !== 1) continue;
                const r = colRows[c][0];
                const pivVal = colVals[c][0];
                if (!rowActive[r] || Math.abs(pivVal) < SINGULAR_TOL) continue;

                this.recordPivot(step, r, c, pivVal);
                rowActive[r] = 0;
                colActive[c] = 0;
                rawLRows[step] = [];
                rawLVals[step] = [];
                const uCols: number[] = [];
                const uVals: number[] = [];

                const rCols = rowCols[r];
                for (let idx = 0; idx < rCols.length; idx++) {
                    const j = rCols[idx];
                    if (j === c || !colActive[j]) continue;
                    const uVal = removeEntryFromCol(colRows[j], colVals[j], r);
                    if (Math.abs(uVal) >= DROP_TOL) {
                        uCols.push(j);
                        uVals.push(uVal);
                    }
                    if (Math.abs(uVal) >= colMax[j]) {
                        colMax[j] = recomputeMax(colVals[j]);
                    }
                    if (colRows[j].length === 1) {
                        colSingQ[colSingTail++] = j;
                    }
                }
                rawUCols[step] = uCols;
                rawUVals[step] = uVals;
                step++;
            } else {
                const r = rowSingQ[rowSingHead++];
                if (!rowActive[r] || rowCols[r].length !== 1) continue;
                const c = rowCols[r][0];
                if (!colActive[c]) continue;
                const pivVal = removeEntryFromCol(colRows[c], colVals[c], r);
                if (Math.abs(pivVal) < SINGULAR_TOL) {
                    // Restore entry so Phase 2 / singularity repair sees it
                    colRows[c].push(r);
                    colVals[c].push(pivVal);
                    continue;
                }

                this.recordPivot(step, r, c, pivVal);
                rowActive[r] = 0;
                colActive[c] = 0;
                rawUCols[step] = [];
                rawUVals[step] = [];

                const lRows: number[] = [];
                const lVals: number[] = [];
                const cRows = colRows[c];
                const cVals = colVals[c];
                const invPiv = 1 / pivVal;
                for (let idx = 0; idx < cRows.length; idx++) {
                    const i = cRows[idx];
                    if (!rowActive[i]) continue;
                    const mult = cVals[idx] * invPiv;
                    if (Math.abs(mult) >= DROP_TOL) {
                        lRows.push(i);
                        lVals.push(mult);
                    }
                    removeFromRow(rowCols[i], c);
                    if (rowCols[i].length === 1) {
                        rowSingQ[rowSingTail++] = i;
                    }
                }
                rawLRows[step] = lRows;
                rawLVals[step] = lVals;
                step++;
            }
        }

        // ---- Phase 2: Markowitz elimination on the bump ----
        const replacements: Array<{ slot: number; logicalVar: number }> = [];
        if (step < m) {
            this.factorBump(
                step,
                n,
                colRows,
                colVals,
                rowCols,
                colMax,
                rowActive,
                colActive,
                rawLRows,
                rawLVals,
                rawUCols,
                rawUVals,
                replacements
            );
        }

        // ---- Phase 3: Build compact CSC + CSR for L and U ----
        this.buildStaticFactors(rawLRows, rawLVals, rawUCols, rawUVals);

        return { singularCount: replacements.length, replacements };
    }

    private recordPivot(step: number, r: number, c: number, pivVal: number): void {
        this.rowPerm[step] = r;
        this.invRowPerm[r] = step;
        this.colPerm[step] = c;
        this.invColPerm[c] = step;
        this.uDiag[step] = pivVal;
        this.uInvDiag[step] = 1 / pivVal;
    }

    // eslint-disable-next-line max-params
    private factorBump(
        startStep: number,
        n: number,
        colRows: number[][],
        colVals: number[][],
        rowCols: number[][],
        colMax: Float64Array,
        rowActive: Uint8Array,
        colActive: Uint8Array,
        rawLRows: number[][],
        rawLVals: number[][],
        rawUCols: number[][],
        rawUVals: number[][],
        replacements: Array<{ slot: number; logicalVar: number }>
    ): void {
        const m = this.m;

        // Degree buckets for active bump columns (doubly-linked list per degree 0..m)
        const bucketHead = new Int32Array(m + 1).fill(-1);
        const colNext = new Int32Array(m).fill(-1);
        const colPrev = new Int32Array(m).fill(-1);
        const colDeg = new Int32Array(m).fill(-1);

        const bucketInsert = (c: number, deg: number): void => {
            colDeg[c] = deg;
            const head = bucketHead[deg];
            colPrev[c] = -1;
            colNext[c] = head;
            if (head !== -1) colPrev[head] = c;
            bucketHead[deg] = c;
        };

        const bucketRemove = (c: number): void => {
            const deg = colDeg[c];
            if (deg < 0) return;
            const prev = colPrev[c];
            const next = colNext[c];
            if (prev !== -1) colNext[prev] = next;
            else bucketHead[deg] = next;
            if (next !== -1) colPrev[next] = prev;
            colPrev[c] = -1;
            colNext[c] = -1;
            colDeg[c] = -1;
        };

        let minDeg = m;
        for (let c = 0; c < m; c++) {
            if (!colActive[c]) continue;
            colMax[c] = recomputeMax(colVals[c]);
            const deg = colRows[c].length;
            bucketInsert(c, deg);
            if (deg < minDeg) minDeg = deg;
        }

        const elimWork = new Float64Array(m);
        const elimMark = new Int32Array(m);
        const visitMarkArr = new Int32Array(m);
        let mark = 1;
        let visitMark = 1;

        for (let step = startStep; step < m; step++) {
            while (minDeg <= m && bucketHead[minDeg] === -1) minDeg++;

            // Search up to SEARCH_LIMIT non-empty columns in increasing degree order.
            let bestR = -1;
            let bestC = -1;
            let bestVal = 0;
            let bestScore = Infinity;
            let bestRel = 0;
            let searched = 0;

            for (let deg = Math.max(1, minDeg); deg <= m && searched < SEARCH_LIMIT; deg++) {
                let c = bucketHead[deg];
                while (c !== -1 && searched < SEARCH_LIMIT) {
                    const mx = colMax[c];
                    if (mx >= SINGULAR_TOL) {
                        searched++;
                        const thresh = PIVOT_THRESHOLD * mx;
                        const rows = colRows[c];
                        const vals = colVals[c];
                        const cMinus1 = rows.length - 1;
                        for (let idx = 0; idx < rows.length; idx++) {
                            const val = vals[idx];
                            const av = Math.abs(val);
                            if (av < thresh || av < SINGULAR_TOL) continue;
                            const r = rows[idx];
                            const score = cMinus1 * (rowCols[r].length - 1);
                            const rel = av / mx;
                            if (score < bestScore || (score === bestScore && rel > bestRel)) {
                                bestScore = score;
                                bestR = r;
                                bestC = c;
                                bestVal = val;
                                bestRel = rel;
                            }
                        }
                        if (bestScore === 0) break;
                    }
                    c = colNext[c];
                }
                if (bestScore === 0) break;
            }

            if (bestC === -1) {
                // Singular remainder: pair remaining active rows and columns with logicals.
                this.repairSingular(
                    step,
                    n,
                    rowActive,
                    colActive,
                    rawLRows,
                    rawLVals,
                    rawUCols,
                    rawUVals,
                    replacements
                );
                return;
            }

            // Eliminate pivot (bestR, bestC, bestVal)
            this.recordPivot(step, bestR, bestC, bestVal);
            rowActive[bestR] = 0;
            colActive[bestC] = 0;
            bucketRemove(bestC);

            mark++;
            const lRows: number[] = [];
            const lVals: number[] = [];
            const invPiv = 1 / bestVal;
            const pRows = colRows[bestC];
            const pVals = colVals[bestC];
            for (let idx = 0; idx < pRows.length; idx++) {
                const i = pRows[idx];
                if (i === bestR || !rowActive[i]) continue;
                removeFromRow(rowCols[i], bestC);
                const mult = pVals[idx] * invPiv;
                if (Math.abs(mult) >= DROP_TOL) {
                    lRows.push(i);
                    lVals.push(mult);
                    elimWork[i] = mult;
                    elimMark[i] = mark;
                }
            }
            rawLRows[step] = lRows;
            rawLVals[step] = lVals;

            const uCols: number[] = [];
            const uVals: number[] = [];
            const pivRowCols = rowCols[bestR];
            const lLen = lRows.length;

            for (let idx = 0; idx < pivRowCols.length; idx++) {
                const j = pivRowCols[idx];
                if (j === bestC || !colActive[j]) continue;

                bucketRemove(j);
                const cRowsJ = colRows[j];
                const cValsJ = colVals[j];
                const uVal = removeEntryFromCol(cRowsJ, cValsJ, bestR);
                if (Math.abs(uVal) >= DROP_TOL) {
                    uCols.push(j);
                    uVals.push(uVal);
                }

                if (lLen > 0 && Math.abs(uVal) >= DROP_TOL) {
                    visitMark++;
                    // Update existing entries in column j
                    let write = 0;
                    let mx = 0;
                    for (let t = 0; t < cRowsJ.length; t++) {
                        const i = cRowsJ[t];
                        let val = cValsJ[t];
                        if (elimMark[i] === mark) {
                            val -= uVal * elimWork[i];
                            visitMarkArr[i] = visitMark;
                        }
                        const av = Math.abs(val);
                        if (av >= DROP_TOL) {
                            cRowsJ[write] = i;
                            cValsJ[write] = val;
                            write++;
                            if (av > mx) mx = av;
                        } else {
                            removeFromRow(rowCols[i], j);
                        }
                    }
                    cRowsJ.length = write;
                    cValsJ.length = write;

                    // Insert fill-in entries from L column
                    for (let t = 0; t < lLen; t++) {
                        const i = lRows[t];
                        if (visitMarkArr[i] === visitMark) continue;
                        const fillVal = -uVal * lVals[t];
                        const av = Math.abs(fillVal);
                        if (av >= DROP_TOL) {
                            cRowsJ.push(i);
                            cValsJ.push(fillVal);
                            rowCols[i].push(j);
                            if (av > mx) mx = av;
                        }
                    }
                    colMax[j] = mx;
                } else if (Math.abs(uVal) >= colMax[j]) {
                    colMax[j] = recomputeMax(cValsJ);
                }

                const newDeg = cRowsJ.length;
                bucketInsert(j, newDeg);
                if (newDeg < minDeg) minDeg = newDeg;
            }
            rawUCols[step] = uCols;
            rawUVals[step] = uVals;
        }
    }

    // eslint-disable-next-line max-params
    private repairSingular(
        startStep: number,
        n: number,
        rowActive: Uint8Array,
        colActive: Uint8Array,
        rawLRows: number[][],
        rawLVals: number[][],
        rawUCols: number[][],
        rawUVals: number[][],
        replacements: Array<{ slot: number; logicalVar: number }>
    ): void {
        const m = this.m;
        const remRows: number[] = [];
        const remCols: number[] = [];
        for (let i = 0; i < m; i++) {
            if (rowActive[i]) remRows.push(i);
            if (colActive[i]) remCols.push(i);
        }
        let step = startStep;
        for (let k = 0; k < remRows.length; k++) {
            const r = remRows[k];
            const c = remCols[k];
            this.recordPivot(step, r, c, -1);
            rawLRows[step] = [];
            rawLVals[step] = [];
            rawUCols[step] = [];
            rawUVals[step] = [];
            replacements.push({ slot: c, logicalVar: n + r });
            step++;
        }
    }

    private buildStaticFactors(
        rawLRows: number[][],
        rawLVals: number[][],
        rawUCols: number[][],
        rawUVals: number[][]
    ): void {
        const m = this.m;
        const invRowPerm = this.invRowPerm;
        const invColPerm = this.invColPerm;

        // 1. L by columns + count row entries for L by rows
        const lColPtr = this.lColPtr;
        const lRowPtr = this.lRowPtr;
        lRowPtr.fill(0);
        let lNnz = 0;
        for (let k = 0; k < m; k++) {
            lColPtr[k] = lNnz;
            lNnz += rawLRows[k].length;
        }
        lColPtr[m] = lNnz;

        const lRowIdx = new Int32Array(lNnz);
        const lColVal = new Float64Array(lNnz);
        for (let k = 0; k < m; k++) {
            const rows = rawLRows[k];
            const vals = rawLVals[k];
            let pos = lColPtr[k];
            for (let t = 0; t < rows.length; t++) {
                const pr = invRowPerm[rows[t]];
                lRowIdx[pos] = pr;
                lColVal[pos] = vals[t];
                lRowPtr[pr + 1]++;
                pos++;
            }
        }
        for (let i = 0; i < m; i++) lRowPtr[i + 1] += lRowPtr[i];
        const lColIdx = new Int32Array(lNnz);
        const lRowVal = new Float64Array(lNnz);
        const lCursor = new Int32Array(lRowPtr);
        for (let k = 0; k < m; k++) {
            const start = lColPtr[k];
            const end = lColPtr[k + 1];
            for (let p = start; p < end; p++) {
                const pos = lCursor[lRowIdx[p]]++;
                lColIdx[pos] = k;
                lRowVal[pos] = lColVal[p];
            }
        }

        // 2. U by rows + count col entries for U by columns
        const uRowPtr = this.uRowPtr;
        const uColPtr = this.uColPtr;
        uColPtr.fill(0);
        let uNnz = 0;
        for (let k = 0; k < m; k++) {
            uRowPtr[k] = uNnz;
            uNnz += rawUCols[k].length;
        }
        uRowPtr[m] = uNnz;

        const uColIdx = new Int32Array(uNnz);
        const uRowVal = new Float64Array(uNnz);
        for (let k = 0; k < m; k++) {
            const cols = rawUCols[k];
            const vals = rawUVals[k];
            let pos = uRowPtr[k];
            for (let t = 0; t < cols.length; t++) {
                const pc = invColPerm[cols[t]];
                uColIdx[pos] = pc;
                uRowVal[pos] = vals[t];
                uColPtr[pc + 1]++;
                pos++;
            }
        }
        for (let i = 0; i < m; i++) uColPtr[i + 1] += uColPtr[i];
        const uRowIdx = new Int32Array(uNnz);
        const uColVal = new Float64Array(uNnz);
        const uCursor = new Int32Array(uColPtr);
        for (let k = 0; k < m; k++) {
            const start = uRowPtr[k];
            const end = uRowPtr[k + 1];
            for (let p = start; p < end; p++) {
                const pos = uCursor[uColIdx[p]]++;
                uRowIdx[pos] = k;
                uColVal[pos] = uRowVal[p];
            }
        }

        this.lRowIdx = lRowIdx;
        this.lColVal = lColVal;
        this.lColIdx = lColIdx;
        this.lRowVal = lRowVal;
        this.uColIdx = uColIdx;
        this.uRowVal = uRowVal;
        this.uRowIdx = uRowIdx;
        this.uColVal = uColVal;
        this.luNnz = m + lNnz + uNnz;
    }

    /**
     * Iterative Gilbert-Peierls reachability DFS on a DAG represented by (ptr, adj).
     * Returns start index `topoTop` into `this.topoOrder[topoTop..m-1]`,
     * or -1 if fill exceeds sparse threshold (caller switches to dense loop).
     */
    private reachDfs(ptr: Int32Array, adj: Int32Array, seeds: Int32Array, seedNnz: number): number {
        const m = this.m;
        const limit = Math.max(16, Math.floor(m * 0.12));
        if (seedNnz > limit) return -1;

        this.markCounter++;
        if (this.markCounter >= 0x7fffffff) {
            this.dfsMark.fill(0);
            this.markCounter = 1;
        }
        const mark = this.markCounter;
        const dfsMark = this.dfsMark;
        const stack = this.dfsStack;
        const edge = this.dfsEdge;
        const topo = this.topoOrder;

        let topoTop = m;
        let visited = 0;

        for (let s = 0; s < seedNnz; s++) {
            const root = seeds[s];
            if (dfsMark[root] === mark) continue;
            dfsMark[root] = mark;
            visited++;
            if (visited > limit) return -1;

            let sp = 0;
            stack[0] = root;
            edge[0] = ptr[root];

            while (sp >= 0) {
                const u = stack[sp];
                let e = edge[sp];
                const end = ptr[u + 1];
                let pushed = false;
                while (e < end) {
                    const v = adj[e++];
                    if (dfsMark[v] !== mark) {
                        edge[sp] = e;
                        dfsMark[v] = mark;
                        visited++;
                        if (visited > limit) return -1;
                        sp++;
                        stack[sp] = v;
                        edge[sp] = ptr[v];
                        pushed = true;
                        break;
                    }
                }
                if (!pushed) {
                    topo[--topoTop] = u;
                    sp--;
                }
            }
        }
        return topoTop;
    }

    /**
     * Solve B * x = rhs (FTRAN) where rhs is given sparsely by (rhsIdx, rhsVal, rhsNnz).
     * Writes solution into `outVal` (caller guarantees `outVal` is all-zero before call)
     * and nonzero indices into `outIdx`, returning `outNnz`.
     */
    ftran(
        rhsIdx: Int32Array,
        rhsVal: Float64Array,
        rhsNnz: number,
        outVal: Float64Array,
        outIdx: Int32Array
    ): number {
        if (rhsNnz === 0) return 0;
        const m = this.m;
        const work = this.workA;
        const seeds = this.seedBuf;
        const invRowPerm = this.invRowPerm;

        // 1. Permute RHS: z[invRowPerm[i]] = rhs[i]
        for (let k = 0; k < rhsNnz; k++) {
            const origR = rhsIdx[k];
            const pr = invRowPerm[origR];
            work[pr] = rhsVal[origR];
            seeds[k] = pr;
        }

        // 2. Forward solve L * w = z
        let seedCount = rhsNnz;
        let isSparse = true;
        const lTopo = this.reachDfs(this.lColPtr, this.lRowIdx, seeds, seedCount);
        if (lTopo !== -1) {
            const lColPtr = this.lColPtr;
            const lRowIdx = this.lRowIdx;
            const lColVal = this.lColVal;
            const topo = this.topoOrder;
            seedCount = 0;
            for (let t = lTopo; t < m; t++) {
                const k = topo[t];
                const wk = work[k];
                if (wk === 0) continue;
                seeds[seedCount++] = k;
                const start = lColPtr[k];
                const end = lColPtr[k + 1];
                for (let p = start; p < end; p++) {
                    work[lRowIdx[p]] -= lColVal[p] * wk;
                }
            }
        } else {
            isSparse = false;
            const lColPtr = this.lColPtr;
            const lRowIdx = this.lRowIdx;
            const lColVal = this.lColVal;
            for (let k = 0; k < m; k++) {
                const wk = work[k];
                if (wk === 0) continue;
                const start = lColPtr[k];
                const end = lColPtr[k + 1];
                for (let p = start; p < end; p++) {
                    work[lRowIdx[p]] -= lColVal[p] * wk;
                }
            }
        }

        // 3. Backward solve U * y = w, unpermute x[colPerm[k]] = y[k]
        const uInvDiag = this.uInvDiag;
        const uColPtr = this.uColPtr;
        const uRowIdx = this.uRowIdx;
        const uColVal = this.uColVal;
        const colPerm = this.colPerm;

        let outNnz = 0;
        const uTopo = isSparse ? this.reachDfs(uColPtr, uRowIdx, seeds, seedCount) : -1;
        if (uTopo !== -1) {
            const topo = this.topoOrder;
            for (let t = uTopo; t < m; t++) {
                const k = topo[t];
                const wk = work[k];
                work[k] = 0;
                if (Math.abs(wk) <= ZERO_TOL) continue;
                const yk = wk * uInvDiag[k];
                const slot = colPerm[k];
                outVal[slot] = yk;
                outIdx[outNnz++] = slot;
                const start = uColPtr[k];
                const end = uColPtr[k + 1];
                for (let p = start; p < end; p++) {
                    work[uRowIdx[p]] -= uColVal[p] * yk;
                }
            }
        } else {
            for (let k = m - 1; k >= 0; k--) {
                const wk = work[k];
                work[k] = 0;
                if (Math.abs(wk) <= ZERO_TOL) continue;
                const yk = wk * uInvDiag[k];
                const slot = colPerm[k];
                outVal[slot] = yk;
                outIdx[outNnz++] = slot;
                const start = uColPtr[k];
                const end = uColPtr[k + 1];
                for (let p = start; p < end; p++) {
                    work[uRowIdx[p]] -= uColVal[p] * yk;
                }
            }
        }

        // 4. Apply PFI eta updates E_{K-1}^{-1} ... E_0^{-1}
        if (this.etaCount > 0) {
            outNnz = this.applyEtasFtran(outVal, outIdx, outNnz);
        }

        return outNnz;
    }

    private applyEtasFtran(outVal: Float64Array, outIdx: Int32Array, outNnz: number): number {
        this.touchedMark++;
        if (this.touchedMark >= 0x7fffffff) {
            this.touchedFlag.fill(0);
            this.touchedMark = 1;
        }
        const tMark = this.touchedMark;
        const flag = this.touchedFlag;
        for (let k = 0; k < outNnz; k++) {
            flag[outIdx[k]] = tMark;
        }

        const etaCount = this.etaCount;
        const etaPivot = this.etaPivot;
        const etaInvDiag = this.etaInvDiag;
        const etaStart = this.etaStart;
        const etaIdx = this.etaIdx;
        const etaVal = this.etaVal;

        for (let t = 0; t < etaCount; t++) {
            const p = etaPivot[t];
            const vp = outVal[p];
            if (vp === 0) continue;
            outVal[p] = vp * etaInvDiag[t];
            const start = etaStart[t];
            const end = etaStart[t + 1];
            for (let k = start; k < end; k++) {
                const r = etaIdx[k];
                outVal[r] += etaVal[k] * vp;
                if (flag[r] !== tMark) {
                    flag[r] = tMark;
                    outIdx[outNnz++] = r;
                }
            }
        }

        // Compact out near-zeros
        let write = 0;
        for (let k = 0; k < outNnz; k++) {
            const r = outIdx[k];
            if (Math.abs(outVal[r]) > ZERO_TOL) {
                outIdx[write++] = r;
            } else {
                outVal[r] = 0;
            }
        }
        return write;
    }

    /**
     * Convenience FTRAN for column `varIdx` of [A, -I].
     * Caller guarantees `outVal` is all-zero before call.
     */
    ftranCol(lp: SparseLP, varIdx: number, outVal: Float64Array, outIdx: Int32Array): number {
        const rhsWork = this.workB;
        const rhsIdx = this.colRhsIdx;
        if (varIdx >= lp.n) {
            const r = varIdx - lp.n;
            rhsWork[r] = -1;
            rhsIdx[0] = r;
            const nnz = this.ftran(rhsIdx, rhsWork, 1, outVal, outIdx);
            rhsWork[r] = 0;
            return nnz;
        }
        const start = lp.colPtr[varIdx];
        const end = lp.colPtr[varIdx + 1];
        const len = end - start;
        if (len === 0) return 0;
        for (let k = 0; k < len; k++) {
            const r = lp.rowIdx[start + k];
            rhsWork[r] = lp.colVal[start + k];
            rhsIdx[k] = r;
        }
        const nnz = this.ftran(rhsIdx, rhsWork, len, outVal, outIdx);
        for (let k = 0; k < len; k++) {
            rhsWork[lp.rowIdx[start + k]] = 0;
        }
        return nnz;
    }

    /**
     * Solve B^T * y = e_{pivotRow} (BTRAN for unit vector).
     * Writes solution into `outVal` (caller guarantees `outVal` is all-zero before call)
     * and nonzero indices into `outIdx`, returning `outNnz`.
     */
    btranUnit(pivotRow: number, outVal: Float64Array, outIdx: Int32Array): number {
        const rhsWork = this.workB;
        const rhsIdx = this.seedBuf;
        rhsWork[pivotRow] = 1;
        rhsIdx[0] = pivotRow;
        return this.btranFromWorkB(1, outVal, outIdx);
    }

    /**
     * Solve B^T * y = rhs (general BTRAN, e.g. for computing duals y = B^{-T} c_B).
     * Caller provides dense `rhs` of length m, guarantees `outVal` is all-zero.
     */
    btranDense(rhs: Float64Array, outVal: Float64Array, outIdx: Int32Array): number {
        const m = this.m;
        const rhsWork = this.workB;
        const rhsIdx = this.seedBuf;
        let nnz = 0;
        for (let i = 0; i < m; i++) {
            const v = rhs[i];
            if (Math.abs(v) > ZERO_TOL) {
                rhsWork[i] = v;
                rhsIdx[nnz++] = i;
            }
        }
        if (nnz === 0) return 0;
        return this.btranFromWorkB(nnz, outVal, outIdx);
    }

    /** Internal BTRAN consuming sparse vector in `workB` + `seedBuf[0..rhsNnz-1]`. */
    private btranFromWorkB(rhsNnz: number, outVal: Float64Array, outIdx: Int32Array): number {
        const m = this.m;
        const rhsWork = this.workB;
        const seeds = this.seedBuf;

        // 1. Apply PFI eta transposes E_0^{-T} ... E_{K-1}^{-T} in reverse order
        if (this.etaCount > 0) {
            this.touchedMark++;
            if (this.touchedMark >= 0x7fffffff) {
                this.touchedFlag.fill(0);
                this.touchedMark = 1;
            }
            const tMark = this.touchedMark;
            const flag = this.touchedFlag;
            for (let k = 0; k < rhsNnz; k++) {
                flag[seeds[k]] = tMark;
            }

            const etaPivot = this.etaPivot;
            const etaInvDiag = this.etaInvDiag;
            const etaStart = this.etaStart;
            const etaIdx = this.etaIdx;
            const etaVal = this.etaVal;

            for (let t = this.etaCount - 1; t >= 0; t--) {
                const p = etaPivot[t];
                let sum = rhsWork[p] * etaInvDiag[t];
                const start = etaStart[t];
                const end = etaStart[t + 1];
                for (let k = start; k < end; k++) {
                    const r = etaIdx[k];
                    const yr = rhsWork[r];
                    if (yr !== 0) {
                        sum += etaVal[k] * yr;
                    }
                }
                if (sum !== 0) {
                    rhsWork[p] = sum;
                    if (flag[p] !== tMark) {
                        flag[p] = tMark;
                        seeds[rhsNnz++] = p;
                    }
                } else {
                    rhsWork[p] = 0;
                }
            }
        }

        // 2. Permute into workA: z[invColPerm[slot]] = rhs[slot], clearing workB
        const work = this.workA;
        const invColPerm = this.invColPerm;
        let seedCount = 0;
        for (let k = 0; k < rhsNnz; k++) {
            const slot = seeds[k];
            const val = rhsWork[slot];
            rhsWork[slot] = 0;
            if (Math.abs(val) <= ZERO_TOL) continue;
            const pc = invColPerm[slot];
            work[pc] = val;
            seeds[seedCount++] = pc;
        }
        if (seedCount === 0) return 0;

        // 3. Forward solve U^T * v = z (using U by rows)
        const uInvDiag = this.uInvDiag;
        const uRowPtr = this.uRowPtr;
        const uColIdx = this.uColIdx;
        const uRowVal = this.uRowVal;

        let isSparse = true;
        const uTopo = this.reachDfs(uRowPtr, uColIdx, seeds, seedCount);
        if (uTopo !== -1) {
            const topo = this.topoOrder;
            seedCount = 0;
            for (let t = uTopo; t < m; t++) {
                const k = topo[t];
                const wk = work[k];
                if (Math.abs(wk) <= ZERO_TOL) {
                    work[k] = 0;
                    continue;
                }
                const vk = wk * uInvDiag[k];
                work[k] = vk;
                seeds[seedCount++] = k;
                const start = uRowPtr[k];
                const end = uRowPtr[k + 1];
                for (let p = start; p < end; p++) {
                    work[uColIdx[p]] -= uRowVal[p] * vk;
                }
            }
        } else {
            isSparse = false;
            for (let k = 0; k < m; k++) {
                const wk = work[k];
                if (Math.abs(wk) <= ZERO_TOL) {
                    work[k] = 0;
                    continue;
                }
                const vk = wk * uInvDiag[k];
                work[k] = vk;
                const start = uRowPtr[k];
                const end = uRowPtr[k + 1];
                for (let p = start; p < end; p++) {
                    work[uColIdx[p]] -= uRowVal[p] * vk;
                }
            }
        }

        // 4. Backward solve L^T * w = v (using L by rows) and unpermute y[rowPerm[k]] = w[k]
        const lRowPtr = this.lRowPtr;
        const lColIdx = this.lColIdx;
        const lRowVal = this.lRowVal;
        const rowPerm = this.rowPerm;

        let outNnz = 0;
        const lTopo = isSparse ? this.reachDfs(lRowPtr, lColIdx, seeds, seedCount) : -1;
        if (lTopo !== -1) {
            const topo = this.topoOrder;
            for (let t = lTopo; t < m; t++) {
                const k = topo[t];
                const wk = work[k];
                work[k] = 0;
                if (Math.abs(wk) <= ZERO_TOL) continue;
                const r = rowPerm[k];
                outVal[r] = wk;
                outIdx[outNnz++] = r;
                const start = lRowPtr[k];
                const end = lRowPtr[k + 1];
                for (let p = start; p < end; p++) {
                    work[lColIdx[p]] -= lRowVal[p] * wk;
                }
            }
        } else {
            for (let k = m - 1; k >= 0; k--) {
                const wk = work[k];
                work[k] = 0;
                if (Math.abs(wk) <= ZERO_TOL) continue;
                const r = rowPerm[k];
                outVal[r] = wk;
                outIdx[outNnz++] = r;
                const start = lRowPtr[k];
                const end = lRowPtr[k + 1];
                for (let p = start; p < end; p++) {
                    work[lColIdx[p]] -= lRowVal[p] * wk;
                }
            }
        }

        return outNnz;
    }
}

function removeEntryFromCol(rows: number[], vals: number[], targetRow: number): number {
    for (let i = 0; i < rows.length; i++) {
        if (rows[i] === targetRow) {
            const val = vals[i];
            const last = rows.length - 1;
            rows[i] = rows[last];
            vals[i] = vals[last];
            rows.pop();
            vals.pop();
            return val;
        }
    }
    return 0;
}

function removeFromRow(cols: number[], targetCol: number): void {
    for (let i = 0; i < cols.length; i++) {
        if (cols[i] === targetCol) {
            cols[i] = cols[cols.length - 1];
            cols.pop();
            return;
        }
    }
}

function recomputeMax(vals: number[]): number {
    let mx = 0;
    for (let i = 0; i < vals.length; i++) {
        const a = Math.abs(vals[i]);
        if (a > mx) mx = a;
    }
    return mx;
}
