/**
 * @file src/sparse/sparse-parallel.ts
 * @description Multi-core Parallel Sparse Branch-and-Cut coordinator using Node worker_threads.
 *
 * Pipeline:
 * 1. Main thread runs `prepareSparseMipRoot` (presolve + root LP + root cuts + root heuristics)
 *    and a tiny balanced ramp-up (`~4 * workers` frontier nodes) ONCE.
 *    Small/easy MIPs finish right here with zero worker-spawn overhead!
 * 2. Spawns `workers` Node worker threads, sends the compact post-root-cut SparseLP +
 *    root basis + warm pseudocosts (~200-400 KB), shares incumbent bounds lock-free via
 *    SharedArrayBuffer, and dynamically steals/dispatches best-bound frontier nodes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { Model as ModelDefinition, ParallelSolveOptions, SolveResult } from "../types/solver";
import {
    buildMipSolveResult,
    canPruneBound,
    prepareSparseMipRoot,
    PseudocostTable,
    runSparseTreeSearch,
    SparseNodeHeap,
    type VerifiedIncumbent,
} from "./sparse-mip";
import {
    createSparseSharedState,
    publishSparseSharedBest,
    readSparseSharedBest,
    requestSparseStop,
    serializeSparseNode,
    setSparseIdleWorkers,
    type SerializedSparseNode,
    type SparseMainToWorkerMessage,
    type SparseWorkerToMainMessage,
} from "./sparse-parallel-protocol";
import type { SparseWorkerModule } from "./sparse-worker";

// Injected by Rollup banner in dist/index.mjs for ESM directory resolution.
declare const __lpModuleDir: string | undefined;

// Static reference for dependency tracking
type _SparseWorkerRef = SparseWorkerModule;

function defaultSparseWorkerCount(): number {
    const parallelism =
        typeof os.availableParallelism === "function"
            ? os.availableParallelism()
            : os.cpus().length;
    const physicalEstimate = parallelism >= 8 ? Math.floor(parallelism / 2) : parallelism;
    return Math.max(1, Math.min(physicalEstimate, 8));
}

function resolveModuleDir(): string {
    if (typeof __lpModuleDir === "string") return __lpModuleDir;
    if (typeof __dirname === "string") return __dirname;
    return process.cwd();
}

function resolveSparseWorkerSpec(): { scriptPath: string; execArgv: string[] } {
    const dir = resolveModuleDir();
    const compiledWorker = path.join(dir, "sparse-worker.cjs");
    if (fs.existsSync(compiledWorker)) {
        return { scriptPath: compiledWorker, execArgv: [] };
    }

    const tsWorker = path.join(dir, "sparse-worker.ts");
    if (fs.existsSync(tsWorker)) {
        const registerPath = path.resolve(dir, "../../scripts/ts-node-register.js");
        return {
            scriptPath: tsWorker,
            execArgv: fs.existsSync(registerPath) ? ["-r", registerPath] : [],
        };
    }

    const distFallback = path.resolve(dir, "../../dist/sparse-worker.cjs");
    if (fs.existsSync(distFallback)) {
        return { scriptPath: distFallback, execArgv: [] };
    }

    throw new Error(`Unable to locate sparse parallel worker from directory: ${dir}`);
}

/**
 * Solve a sparse MIP using multi-core parallel branch-and-cut on Node.js.
 * Returns `SolveResult`, or `null` if the problem should fall back to dense solving.
 */
export async function solveSparseMipParallel(
    model: ModelDefinition,
    options?: ParallelSolveOptions
): Promise<SolveResult | null> {
    const precision = options?.precision ?? 1e-8;
    const timeoutMs = options?.timeout ?? model.options?.timeout ?? model.timeout;
    const hasTimeout = typeof timeoutMs === "number" && timeoutMs > 0;
    const deadline = hasTimeout ? Date.now() + timeoutMs : Infinity;
    const tolerance = options?.tolerance ?? model.options?.tolerance ?? model.tolerance ?? 0;

    const requestedWorkers =
        options?.workers !== undefined
            ? Math.max(1, Math.floor(options.workers))
            : defaultSparseWorkerCount();

    const root = prepareSparseMipRoot(model, deadline, tolerance);
    if (!root) return null;

    const { verifier, map, session, propagator } = root;

    if (root.rootStatus === "infeasible") {
        return { feasible: false, result: 0, bounded: true };
    }
    if (root.rootStatus === "unbounded") {
        return null;
    }
    if (root.rootStatus === "solved" && root.incumbent) {
        return buildMipSolveResult(verifier, root.incumbent, precision);
    }

    const lp = root.lp;
    if (!lp.intVars || lp.intVars.length === 0) return null;

    const origRowCount = root.origRowCount;
    const rootBasis = session.snapshotBasis(false);
    const pc = new PseudocostTable(lp.n);
    const rampHeap = new SparseNodeHeap();

    // Ramp up frontier on main thread (solves small/medium trees with zero thread-spawn overhead!)
    const targetFrontier = Math.max(requestedWorkers * 6, 24);
    const rampRes = runSparseTreeSearch(
        {
            lp,
            verifier,
            map,
            session,
            propagator,
            pc,
            heap: rampHeap,
            origRowCount,
            initialIncumbent: root.incumbent,
            initialBestIncMin: root.incumbent ? root.incumbent.objMin : Infinity,
            tolerance,
            deadline,
            startFromActiveRoot: true,
            rootObjMin: root.rootObjMin,
        },
        {
            rampUpTargetNodes: targetFrontier,
            maxNodes: Math.max(48, requestedWorkers * 8),
        }
    );

    let bestIncumbent: VerifiedIncumbent | null = rampRes.incumbent;
    let bestIncMin = rampRes.bestIncMin;

    // If solved or timed out during ramp-up, return immediately without spawning workers!
    if (rampHeap.size === 0 || rampRes.timedOut || (hasTimeout && Date.now() >= deadline)) {
        if (bestIncumbent) {
            return buildMipSolveResult(verifier, bestIncumbent, precision);
        }
        return { feasible: false, result: 0, bounded: true };
    }

    // Drain ramp-up frontier into sorted best-bound queue
    const centralQueue: SerializedSparseNode[] = [];
    while (rampHeap.size > 0) {
        const node = rampHeap.pop();
        if (!node) break;
        if (!canPruneBound(node.lowerBound, bestIncMin, verifier, tolerance)) {
            centralQueue.push(serializeSparseNode(node));
        }
    }

    if (centralQueue.length === 0) {
        if (bestIncumbent) {
            return buildMipSolveResult(verifier, bestIncumbent, precision);
        }
        return { feasible: false, result: 0, bounded: true };
    }

    const workerCount = Math.min(requestedWorkers, Math.max(1, centralQueue.length));
    const shared = createSparseSharedState(bestIncMin);
    const spec = resolveSparseWorkerSpec();

    const initMsg: SparseMainToWorkerMessage = {
        type: "init",
        sharedBuffer: shared.buffer,
        lp,
        verifier,
        presolveMap: {
            origN: map.origN,
            origVarNames: map.origVarNames,
            reducedToOrig: map.reducedToOrig,
            fixedValues: map.fixedValues,
        },
        rootBasis,
        pseudocosts: {
            upSum: pc.upSum,
            upCnt: pc.upCnt,
            downSum: pc.downSum,
            downCnt: pc.downCnt,
            totalUpSum: pc.totalUpSum,
            totalUpCnt: pc.totalUpCnt,
            totalDownSum: pc.totalDownSum,
            totalDownCnt: pc.totalDownCnt,
        },
        origRowCount,
        tolerance,
        deadline,
    };

    const workers: Worker[] = [];
    const readyFlags = new Uint8Array(workerCount);
    const idleFlags = new Uint8Array(workerCount).fill(1);
    let idleCount = workerCount;
    let finished = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    return await new Promise<SolveResult>((resolve, reject) => {
        const cleanupAndResolve = (): void => {
            if (finished) return;
            finished = true;
            requestSparseStop(shared);
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            const terminations = workers.map((w) => {
                try {
                    w.postMessage({ type: "stop" } satisfies SparseMainToWorkerMessage);
                } catch {
                    // ignore already closed
                }
                return w.terminate().catch(() => 0);
            });
            void Promise.all(terminations).then(() => {
                if (bestIncumbent) {
                    resolve(buildMipSolveResult(verifier, bestIncumbent, precision));
                } else {
                    resolve({ feasible: false, result: 0, bounded: true });
                }
            });
        };

        const dispatchToIdle = (): void => {
            if (finished) return;
            const curBest = readSparseSharedBest(shared);
            if (curBest < bestIncMin) bestIncMin = curBest;

            for (let wIdx = 0; wIdx < workerCount; wIdx++) {
                if (readyFlags[wIdx] !== 1 || idleFlags[wIdx] !== 1) continue;
                // Pick next unpruned best-bound node(s)
                let batch: SerializedSparseNode[] | null = null;
                while (centralQueue.length > 0) {
                    const node = centralQueue.shift() as SerializedSparseNode;
                    if (!canPruneBound(node.lowerBound, bestIncMin, verifier, tolerance)) {
                        batch = [node];
                        // Give 2 nodes initially when queue is rich
                        if (centralQueue.length >= workerCount * 2) {
                            const second = centralQueue.shift() as SerializedSparseNode;
                            if (
                                !canPruneBound(second.lowerBound, bestIncMin, verifier, tolerance)
                            ) {
                                batch.push(second);
                            }
                        }
                        break;
                    }
                }
                if (!batch) break;

                idleFlags[wIdx] = 0;
                idleCount--;
                setSparseIdleWorkers(shared, idleCount);
                workers[wIdx].postMessage({
                    type: "work",
                    nodes: batch,
                } satisfies SparseMainToWorkerMessage);
            }

            if (idleCount === workerCount && centralQueue.length === 0) {
                cleanupAndResolve();
            }
        };

        const insertCentral = (nodes: SerializedSparseNode[]): void => {
            const curBest = readSparseSharedBest(shared);
            if (curBest < bestIncMin) bestIncMin = curBest;
            for (let i = 0; i < nodes.length; i++) {
                const n = nodes[i];
                if (!canPruneBound(n.lowerBound, bestIncMin, verifier, tolerance)) {
                    centralQueue.push(n);
                }
            }
            if (centralQueue.length > 1) {
                centralQueue.sort((a, b) => a.lowerBound - b.lowerBound);
            }
        };

        if (hasTimeout) {
            const remaining = Math.max(1, deadline - Date.now());
            timeoutTimer = setTimeout(() => {
                cleanupAndResolve();
            }, remaining);
        }

        for (let i = 0; i < workerCount; i++) {
            const w = new Worker(spec.scriptPath, { execArgv: spec.execArgv });
            workers.push(w);

            w.on("message", (msg: SparseWorkerToMainMessage) => {
                if (finished) return;
                if (msg.type === "ready") {
                    readyFlags[i] = 1;
                    setSparseIdleWorkers(shared, idleCount);
                    dispatchToIdle();
                } else if (msg.type === "incumbent") {
                    if (msg.objMin < bestIncMin - 1e-7) {
                        bestIncMin = msg.objMin;
                        bestIncumbent = {
                            objMin: msg.objMin,
                            objReported: msg.objReported,
                            xOrigFull: msg.xOrigFull,
                        };
                        publishSparseSharedBest(shared, msg.objMin);
                    }
                } else if (msg.type === "donate") {
                    insertCentral(msg.nodes);
                    dispatchToIdle();
                } else if (msg.type === "idle") {
                    if (idleFlags[i] === 0) {
                        idleFlags[i] = 1;
                        idleCount++;
                        setSparseIdleWorkers(shared, idleCount);
                    }
                    dispatchToIdle();
                }
            });

            w.on("error", (err: Error) => {
                if (finished) return;
                finished = true;
                requestSparseStop(shared);
                if (timeoutTimer) clearTimeout(timeoutTimer);
                void Promise.all(workers.map((wk) => wk.terminate().catch(() => 0))).then(() => {
                    reject(err);
                });
            });

            w.postMessage(initMsg);
        }
    });
}
