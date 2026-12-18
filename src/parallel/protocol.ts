/**
 * @file src/parallel/protocol.ts
 * @description Types for parallel branch-and-bound IPC messages and B&C hooks
 */
import type { BranchCut } from "../tableau/types";
import type { NodeSnapshot } from "../tableau/backup";
import type { Pseudocosts } from "../tableau/pseudocosts";

/** Serialized variable metadata for reconstructing Variable/IntegerVariable/SlackVariable in workers. */
export interface SerializedVariable {
    index: number;
    id: string;
    cost: number;
    priority: number;
    isInteger: boolean;
    isSlack: boolean;
}

/** Serialized column-bound arrays (absent when tableau.hasBounds is false). */
export interface SerializedBounds {
    offset: Float64Array;
    sign: Float64Array;
    range: Float64Array;
    lower: Float64Array;
    upper: Float64Array;
}

/** Post-root-cut Tableau + Model metadata transferred once per worker. */
export interface SerializedTableau {
    matrix: Float64Array;
    width: number;
    height: number;
    nVars: number;
    lastElementIndex: number;
    availableIndexes: number[];
    varIndexByRow: Int32Array;
    varIndexByCol: Int32Array;
    rowByVarIndex: Int32Array;
    colByVarIndex: Int32Array;
    rowScale: Float64Array;
    bounds: SerializedBounds | null;
    unrestrictedIndices: number[];
    variablesPerIndex: SerializedVariable[];
    modelVarIndices: number[];
    integerVarIndices: number[];
    precision: number;
    bestPossibleEval: number;
    evaluation: number;
    isMinimization: boolean;
    useMIRCuts: boolean;
    bestBoundEvery: number;
    guidedDive: boolean;
    aggressiveRootCuts: boolean;
    checkForCycles: boolean;
    tolerance: number;
    integralContinuous: string[];
    impliedIntegers: string[];
}

/** Compact pseudocost observation recorded during root expansion and replayed into workers. */
export type PseudocostObservation = [varIndex: number, up: boolean, distance: number, gain: number];

/** Lightweight open B&B node dispatched between coordinator and workers. */
export interface WorkNode {
    relaxedEvaluation: number;
    cuts: BranchCut[];
    lastCut?: BranchCut;
    branchFractionality?: number;
}

/** Transferable snapshot of an incumbent node's LP state. */
export interface SerializedNodeSnapshot {
    matrix: Float64Array;
    height: number;
    nVars: number;
    lastElementIndex: number;
    varIndexByRow: Int32Array;
    varIndexByCol: Int32Array;
    rowByVarIndex: Int32Array;
    colByVarIndex: Int32Array;
    availableIndexes: number[];
    bounds: SerializedBounds | null;
}

/** Messages sent from the coordinator (main thread) to a worker thread. */
export type MainToWorkerMessage =
    | {
          type: "init";
          sharedBuffer: SharedArrayBuffer;
          tableau: SerializedTableau;
          observations: PseudocostObservation[];
          workerCount: number;
          hasTimeout: boolean;
          terminalTime: number;
      }
    | {
          type: "task";
          taskId: number;
          node: WorkNode;
      }
    | {
          type: "shutdown";
      };

/** Messages sent from a worker thread back to the coordinator. */
export type WorkerToMainMessage =
    | {
          type: "ready";
      }
    | {
          type: "incumbent";
          evaluation: number;
          snapshot: SerializedNodeSnapshot;
      }
    | {
          type: "donate";
          taskId: number;
          nodes: WorkNode[];
      }
    | {
          type: "taskDone";
          taskId: number;
          iterations: number;
          stopped: boolean;
      }
    | {
          type: "error";
          message: string;
          stack?: string;
      };

/**
 * Optional parallel execution context passed to `branchAndCut`.
 *
 * When omitted, `branchAndCut` runs the exact standard single-threaded algorithm
 * with zero allocations and negligible branch overhead.
 */
export interface ParallelContext {
    /**
     * - "root": Run root presolve, root LP, root cuts, and expand a small initial
     *   frontier on the main thread, then pause and export open nodes to workers.
     * - "worker": Skip root presolve/cuts/save, start from `initialNode`, sync
     *   incumbents with shared memory, and donate open branches when workers are idle.
     */
    mode: "root" | "worker";
    /** Absolute deadline in ms (if hasTimeout is true). */
    hasTimeout?: boolean;
    terminalTime?: number;

    // --- Root mode configuration & outputs ---
    targetFrontier?: number;
    maxRootNodes?: number;
    maxRootExpandMs?: number;
    rootFrontier?: WorkNode[];
    rootObservations?: PseudocostObservation[];
    rootBestEvaluation?: number;
    rootBestSnapshot?: NodeSnapshot | null;
    rootPaused?: boolean;

    // --- Worker mode configuration & callbacks ---
    initialNode?: WorkNode;
    pseudocosts?: Pseudocosts;
    strongPivots?: number;
    workerCount?: number;
    readSharedBest?: () => number;
    shouldStop?: () => boolean;
    requestStop?: () => void;
    getIdleWorkers?: () => number;
    getQueuedWork?: () => number;
    onIncumbent?: (evaluation: number, snapshot: NodeSnapshot) => void;
    onDonate?: (nodes: WorkNode[]) => void;
    workerStopped?: boolean;
}
