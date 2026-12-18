/**
 * @file src/parallel/parallel-solve.ts
 * @description Multi-core parallel tree-splitting branch-and-bound coordinator
 *
 * Pipeline:
 * 1. Root phase (main thread, ONCE): model loading, presolve, root LP, root cuts
 *    (lifted covers + sparse cut pool + Gomory), and small top-of-tree expansion.
 *    Tiny MIPs solve right here with zero worker spawn overhead.
 * 2. Parallel phase: serialize the post-root-cut tableau once per worker, share
 *    incumbent bounds lock-free via SharedArrayBuffer, dispatch best-bound frontier
 *    nodes across worker threads, and dynamically steal open branches whenever
 *    any worker becomes idle.
 */
import os from "node:os";
import Model from "../model";
import { presolve } from "../tableau/presolve";
import { BranchMinHeap } from "../tableau/min-heap";
import type { Branch } from "../tableau/types";
import type { NodeSnapshot } from "../tableau/backup";
import type { TableauSolution } from "../tableau";
import type { Model as ModelDefinition, ParallelSolveOptions } from "../types/solver";
import {
    createSharedState,
    isStopped,
    readSharedBest,
    requestStop,
    setIdleWorkers,
    setQueuedWork,
    type SharedState,
} from "./shared-state";
import { hydrateNodeSnapshot, serializeRootTableau } from "./serialize";
import { WorkerPool } from "./worker-pool";
import type {
    ParallelContext,
    PseudocostObservation,
    WorkNode,
    WorkerToMainMessage,
} from "./protocol";

/** Compute a sensible default worker count based on available CPU cores. */
function defaultWorkerCount(): number {
    const parallelism =
        typeof os.availableParallelism === "function"
            ? os.availableParallelism()
            : os.cpus().length;
    // Physical cores are typically half of SMT threads; cap at 8 to limit memory bandwidth contention.
    const physicalEstimate = parallelism >= 8 ? Math.floor(parallelism / 2) : parallelism;
    return Math.max(1, Math.min(physicalEstimate, 8));
}

function gcd(a: number, b: number): number {
    while (b !== 0) {
        const t = a % b;
        a = b;
        b = t;
    }
    return a;
}

/** Build the same objective-integrality pruning predicate used inside branch-and-cut. */
function buildObjectiveRounding(model: Model): { isIntegral: boolean; step: number } {
    let isIntegral = model.tableau.optionalObjectives.length === 0;
    let step = 0;
    const vars = model.variables;
    for (let i = 0; isIntegral && i < vars.length; i++) {
        const variable = vars[i];
        if (variable.cost === 0) continue;
        const varIntegral =
            variable.isInteger === true || model.integralContinuous.has(variable.id);
        if (!varIntegral || !Number.isInteger(variable.cost)) {
            isIntegral = false;
        } else {
            step = gcd(step, Math.abs(variable.cost));
        }
    }
    if (step === 0) isIntegral = false;
    return { isIntegral, step };
}

function buildPruneCheck(model: Model): (bound: number, bestEvaluation: number) => boolean {
    const { isIntegral, step } = buildObjectiveRounding(model);
    if (!isIntegral) {
        return (bound: number, bestEvaluation: number): boolean => bound >= bestEvaluation;
    }
    return (bound: number, bestEvaluation: number): boolean => {
        const slack = 1e-6 * Math.max(1, Math.abs(bound));
        return Math.ceil((bound - slack) / step) * step >= bestEvaluation;
    };
}

function workNodeToBranch(node: WorkNode): Branch {
    return {
        relaxedEvaluation: node.relaxedEvaluation,
        cuts: node.cuts,
        lastCut: node.lastCut,
        branchFractionality: node.branchFractionality,
    };
}

function branchToWorkNode(branch: Branch): WorkNode {
    return {
        relaxedEvaluation: branch.relaxedEvaluation,
        cuts: branch.cuts,
        lastCut: branch.lastCut,
        branchFractionality: branch.branchFractionality,
    };
}

function prepareModel(
    modelDef: ModelDefinition,
    options?: ParallelSolveOptions
): { model: Model; hasTimeout: boolean; terminalTime: number } {
    const model = new Model(options?.precision).loadJson(modelDef);
    if (options?.timeout !== undefined) {
        model.timeout = options.timeout;
    }
    if (options?.tolerance !== undefined) {
        model.tolerance = options.tolerance;
    }
    const hasTimeout = typeof model.timeout === "number" && model.timeout > 0;
    const terminalTime = hasTimeout ? Date.now() + (model.timeout as number) : 1e99;

    const shouldPresolve =
        model.usePresolve &&
        (model.presolveExplicitlyConfigured ||
            !(
                model.integerVariables.length > 0 &&
                model.nVariables > 500 &&
                model.nConstraints + model.columnBounds.size > 500
            ));

    if (shouldPresolve && model.presolveResult === null) {
        model.presolveResult = presolve(model);
        if (model.presolveResult.isInfeasible) {
            model.tableau.feasible = false;
            return { model, hasTimeout, terminalTime };
        }
        for (const [variable, value] of model.presolveResult.fixedVariables) {
            variable.value = value;
        }
    }

    if (!model.tableauInitialized) {
        model.tableau.setModel(model);
        model.tableauInitialized = true;
    }
    return { model, hasTimeout, terminalTime };
}

interface ParallelPhaseResult {
    bestEvaluation: number;
    bestSnapshot: NodeSnapshot | null;
    workerIterations: number;
}

interface CoordinatorConfig {
    model: Model;
    frontier: WorkNode[];
    observations: PseudocostObservation[];
    initialBestEval: number;
    initialBestSnapshot: NodeSnapshot | null;
    workerCount: number;
    hasTimeout: boolean;
    terminalTime: number;
}

async function runParallelWorkers(config: CoordinatorConfig): Promise<ParallelPhaseResult> {
    const { model, frontier, observations, workerCount, hasTimeout, terminalTime } = config;
    const tableau = model.tableau;
    const serializedTableau = serializeRootTableau(tableau);
    const shared: SharedState = createSharedState(config.initialBestEval);
    const cannotImprove = buildPruneCheck(model);
    const rootBound =
        tableau.savedState !== null ? tableau.savedState.matrix[0] : tableau.bestPossibleEval;
    const tolerance = model.tolerance ?? 0;
    const acceptableThreshold = model.isMinimization
        ? tableau.bestPossibleEval * (1 + tolerance)
        : tableau.bestPossibleEval * (1 - tolerance);

    const queue = new BranchMinHeap(Math.max(64, frontier.length * 2), true);
    for (let i = 0; i < frontier.length; i++) {
        queue.push(workNodeToBranch(frontier[i]));
    }

    let bestEvaluation = config.initialBestEval;
    let bestSnapshot: NodeSnapshot | null = config.initialBestSnapshot;
    let workerIterations = 0;
    let activeTasks = 0;
    let nextTaskId = 1;
    let settled = false;
    const idleStack: number[] = [];

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let graceHandle: ReturnType<typeof setTimeout> | null = null;
    let pool: WorkerPool | null = null;

    const resultPromise = new Promise<ParallelPhaseResult>((resolve, reject) => {
        const finish = (err?: Error): void => {
            if (settled) return;
            settled = true;
            if (timeoutHandle !== null) {
                clearTimeout(timeoutHandle);
                timeoutHandle = null;
            }
            if (graceHandle !== null) {
                clearTimeout(graceHandle);
                graceHandle = null;
            }
            if (err) {
                requestStop(shared);
                reject(err);
            } else {
                resolve({ bestEvaluation, bestSnapshot, workerIterations });
            }
        };

        const updateStarvingCount = (): void => {
            const qLen = queue.length;
            setQueuedWork(shared, qLen);
            const starving = qLen === 0 && !isStopped(shared) ? idleStack.length : 0;
            setIdleWorkers(shared, starving);
        };

        const dispatchPending = (): void => {
            if (settled || pool === null) return;
            const currentBest = Math.min(bestEvaluation, readSharedBest(shared));
            while (idleStack.length > 0 && !queue.isEmpty() && !isStopped(shared)) {
                const nextBranch = queue.pop();
                if (nextBranch === undefined) break;
                if (cannotImprove(nextBranch.relaxedEvaluation, currentBest)) {
                    continue;
                }
                const workerIdx = idleStack.pop() as number;
                activeTasks++;
                pool.dispatch(workerIdx, nextTaskId++, branchToWorkNode(nextBranch));
            }
            updateStarvingCount();
            if (activeTasks === 0 && (queue.isEmpty() || isStopped(shared))) {
                finish();
            }
        };

        const onWorkerMessage = (workerIdx: number, msg: WorkerToMainMessage): void => {
            if (settled) return;
            if (msg.type === "ready") {
                idleStack.push(workerIdx);
                dispatchPending();
                return;
            }
            if (msg.type === "incumbent") {
                if (msg.evaluation < bestEvaluation) {
                    bestEvaluation = msg.evaluation;
                    bestSnapshot = hydrateNodeSnapshot(msg.snapshot);
                    if (
                        cannotImprove(rootBound, bestEvaluation) ||
                        (tolerance > 0 && bestEvaluation < acceptableThreshold)
                    ) {
                        requestStop(shared);
                    }
                }
                return;
            }
            if (msg.type === "donate") {
                const currentBest = Math.min(bestEvaluation, readSharedBest(shared));
                for (let i = 0; i < msg.nodes.length; i++) {
                    const node = msg.nodes[i];
                    if (!cannotImprove(node.relaxedEvaluation, currentBest)) {
                        queue.push(workNodeToBranch(node));
                    }
                }
                dispatchPending();
                return;
            }
            if (msg.type === "taskDone") {
                workerIterations += msg.iterations;
                activeTasks--;
                idleStack.push(workerIdx);
                dispatchPending();
                return;
            }
            if (msg.type === "error") {
                const err = new Error(msg.message);
                if (msg.stack) err.stack = msg.stack;
                finish(err);
            }
        };

        if (hasTimeout) {
            const remaining = Math.max(0, terminalTime - Date.now());
            timeoutHandle = setTimeout(() => {
                requestStop(shared);
                if (activeTasks === 0) {
                    finish();
                } else {
                    // Give workers a brief grace window to exit their current node and
                    // report any final incumbent before forcefully terminating.
                    graceHandle = setTimeout(() => finish(), 50);
                }
            }, remaining);
        }

        try {
            pool = new WorkerPool(workerCount, {
                onMessage: onWorkerMessage,
                onError: (err) => finish(err),
            });
            pool.initAll({
                sharedBuffer: shared.buffer,
                tableau: serializedTableau,
                observations,
                workerCount,
                hasTimeout,
                terminalTime,
            });
        } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err)));
        }
    });

    let canRecycle = false;
    try {
        const res = await resultPromise;
        canRecycle = activeTasks === 0;
        return res;
    } finally {
        if (timeoutHandle !== null) {
            clearTimeout(timeoutHandle);
        }
        if (graceHandle !== null) {
            clearTimeout(graceHandle);
        }
        if (pool !== null) {
            await (pool as WorkerPool).terminate(canRecycle);
        }
    }
}

/**
 * Solve a MIP using root-first frontier splitting and multi-core worker threads.
 */
export async function solveParallel(
    modelDef: ModelDefinition,
    options?: ParallelSolveOptions
): Promise<{ model: Model; solution: TableauSolution }> {
    const requestedWorkers = options?.workers;
    const workerCount =
        typeof requestedWorkers === "number" && requestedWorkers >= 1
            ? Math.floor(requestedWorkers)
            : defaultWorkerCount();

    const { model, hasTimeout, terminalTime } = prepareModel(modelDef, options);
    const tableau = model.tableau;

    if (!tableau.feasible || tableau.hasEmptyColumnBound) {
        tableau.feasible = false;
        return { model, solution: tableau.getSolution() };
    }

    if (
        workerCount <= 1 ||
        model.getNumberOfIntegerVariables() === 0 ||
        tableau.optionalObjectives.length > 0
    ) {
        const solution = tableau.solve();
        return { model, solution };
    }

    // Phase 1: Root presolve + root LP + root cuts + initial top-of-tree expansion (main thread).
    const observations: PseudocostObservation[] = [];
    const rootCtx: ParallelContext = {
        mode: "root",
        hasTimeout,
        terminalTime,
        targetFrontier: Math.max(workerCount * 3, 16),
        maxRootNodes: Math.max(workerCount * 6, 36),
        maxRootExpandMs: 120,
        rootObservations: observations,
        rootPaused: false,
    };

    tableau.branchAndCutService.branchAndCut(tableau, rootCtx);

    const rootIterations = tableau.branchAndCutIterations;
    if (!rootCtx.rootPaused || !rootCtx.rootFrontier || rootCtx.rootFrontier.length < 2) {
        tableau.updateVariableValues();
        return { model, solution: tableau.getSolution() };
    }

    // Phase 2: Multi-core parallel tree exploration with lock-free incumbent & work-stealing.
    const activeWorkerCount = Math.min(workerCount, rootCtx.rootFrontier.length);
    const parallelResult = await runParallelWorkers({
        model,
        frontier: rootCtx.rootFrontier,
        observations,
        initialBestEval: rootCtx.rootBestEvaluation ?? Infinity,
        initialBestSnapshot: rootCtx.rootBestSnapshot ?? null,
        workerCount: activeWorkerCount,
        hasTimeout,
        terminalTime,
    });

    if (parallelResult.bestSnapshot !== null) {
        tableau.loadSnapshot(parallelResult.bestSnapshot);
        tableau.feasible = true;
        tableau.evaluation = parallelResult.bestEvaluation;
        tableau.__isIntegral = true;
    } else {
        tableau.feasible = false;
    }

    tableau.branchAndCutIterations = rootIterations + parallelResult.workerIterations;
    tableau.updateVariableValues();
    return { model, solution: tableau.getSolution() };
}
