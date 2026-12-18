/**
 * @file src/sparse/sparse-parallel-protocol.ts
 * @description Lock-free SharedArrayBuffer state and message protocol for
 * Multi-Core Parallel Sparse Branch-and-Bound.
 *
 * Pure JS/TypedArray module with zero Node.js builtins.
 */
import type { SparseLP } from "./csc";
import type { BasisSnapshot } from "./revised-simplex";
import type { OriginalModelVerifier, SparseBranchNode } from "./sparse-mip";

const STOP_IDX = 0;
const IDLE_IDX = 1;

/** Atomic shared state view over a 24-byte SharedArrayBuffer. */
export interface SparseSharedState {
    buffer: SharedArrayBuffer;
    ctrl: Int32Array;
    bestBits: BigInt64Array;
    f64Scratch: Float64Array;
    i64Scratch: BigInt64Array;
}

export function createSparseSharedState(initialBestMin: number): SparseSharedState {
    const buffer = new SharedArrayBuffer(24);
    const state = attachSparseSharedState(buffer);
    state.f64Scratch[0] = initialBestMin;
    Atomics.store(state.bestBits, 0, state.i64Scratch[0]);
    return state;
}

export function attachSparseSharedState(buffer: SharedArrayBuffer): SparseSharedState {
    const scratch = new ArrayBuffer(8);
    return {
        buffer,
        ctrl: new Int32Array(buffer, 0, 2),
        bestBits: new BigInt64Array(buffer, 8, 1),
        f64Scratch: new Float64Array(scratch),
        i64Scratch: new BigInt64Array(scratch),
    };
}

export function readSparseSharedBest(state: SparseSharedState): number {
    state.i64Scratch[0] = Atomics.load(state.bestBits, 0);
    return state.f64Scratch[0];
}

/** Atomically lower the shared best minimization objective via CAS loop. Returns true if improved. */
export function publishSparseSharedBest(state: SparseSharedState, candidateMin: number): boolean {
    for (;;) {
        const curBits = Atomics.load(state.bestBits, 0);
        state.i64Scratch[0] = curBits;
        const curVal = state.f64Scratch[0];
        if (candidateMin >= curVal - 1e-7) return false;
        state.f64Scratch[0] = candidateMin;
        const nextBits = state.i64Scratch[0];
        if (Atomics.compareExchange(state.bestBits, 0, curBits, nextBits) === curBits) {
            return true;
        }
    }
}

export function isSparseStopped(state: SparseSharedState): boolean {
    return Atomics.load(state.ctrl, STOP_IDX) !== 0;
}

export function requestSparseStop(state: SparseSharedState): void {
    Atomics.store(state.ctrl, STOP_IDX, 1);
}

export function getSparseIdleWorkers(state: SparseSharedState): number {
    return Atomics.load(state.ctrl, IDLE_IDX);
}

export function setSparseIdleWorkers(state: SparseSharedState, count: number): void {
    Atomics.store(state.ctrl, IDLE_IDX, count);
}

/** Serializable frontier node (compact bound overrides, ~100-300 bytes). */
export interface SerializedSparseNode {
    lowerBound: number;
    depth: number;
    cols: Int32Array;
    lbs: Float64Array;
    ubs: Float64Array;
    branchCol: number;
    branchDir: -1 | 1;
    parentObj: number;
    parentFrac: number;
}

export function serializeSparseNode(node: SparseBranchNode): SerializedSparseNode {
    return {
        lowerBound: node.lowerBound,
        depth: node.depth,
        cols: node.cols,
        lbs: node.lbs,
        ubs: node.ubs,
        branchCol: node.branchCol,
        branchDir: node.branchDir,
        parentObj: node.parentObj,
        parentFrac: node.parentFrac,
    };
}

export function deserializeSparseNode(
    node: SerializedSparseNode,
    basisSnap: BasisSnapshot | null = null
): SparseBranchNode {
    return {
        lowerBound: node.lowerBound,
        depth: node.depth,
        cols: node.cols,
        lbs: node.lbs,
        ubs: node.ubs,
        branchCol: node.branchCol,
        branchDir: node.branchDir,
        parentObj: node.parentObj,
        parentFrac: node.parentFrac,
        basisSnap,
    };
}

export interface SerializedPresolveMap {
    origN: number;
    origVarNames: string[];
    reducedToOrig: Int32Array;
    fixedValues: Float64Array;
}

export interface SerializedPseudocosts {
    upSum: Float64Array;
    upCnt: Int32Array;
    downSum: Float64Array;
    downCnt: Int32Array;
    totalUpSum: number;
    totalUpCnt: number;
    totalDownSum: number;
    totalDownCnt: number;
}

export interface SparseWorkerInitMessage {
    type: "init";
    sharedBuffer: SharedArrayBuffer;
    lp: SparseLP;
    verifier: OriginalModelVerifier;
    presolveMap: SerializedPresolveMap;
    rootBasis: BasisSnapshot;
    pseudocosts: SerializedPseudocosts;
    origRowCount: number;
    tolerance: number;
    deadline: number;
}

export type SparseMainToWorkerMessage =
    | SparseWorkerInitMessage
    | { type: "work"; nodes: SerializedSparseNode[] }
    | { type: "stop" };

export type SparseWorkerToMainMessage =
    | { type: "ready" }
    | { type: "incumbent"; objMin: number; objReported: number; xOrigFull: Float64Array }
    | { type: "donate"; nodes: SerializedSparseNode[] }
    | { type: "idle"; nodesSolved: number; pivots: number };
