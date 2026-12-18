/**
 * @file src/parallel/worker-pool.ts
 * @description Worker thread lifecycle management for parallel branch-and-bound
 *
 * Resolves the worker entry point across all supported runtimes:
 * - Built CJS (`dist/index.cjs` -> `dist/parallel-worker.cjs`)
 * - Built ESM (`dist/index.mjs` -> `dist/parallel-worker.cjs`)
 * - TypeScript source under Vitest / ts-node (`src/parallel/worker.ts`)
 *
 * Ensures clean termination of all worker threads so no open handles linger.
 */
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type {
    MainToWorkerMessage,
    PseudocostObservation,
    SerializedTableau,
    WorkNode,
    WorkerToMainMessage,
} from "./protocol";
import type { ParallelWorkerModule } from "./worker";

// Injected by Rollup banner in dist/index.mjs for ESM directory resolution.
declare const __lpModuleDir: string | undefined;

// Keep type reference to worker module for static dependency tracking.
type _WorkerEntryType = ParallelWorkerModule;

function resolveModuleDir(): string {
    if (typeof __lpModuleDir === "string") {
        return __lpModuleDir;
    }
    if (typeof __dirname === "string") {
        return __dirname;
    }
    return process.cwd();
}

function resolveWorkerSpec(): { scriptPath: string; execArgv: string[] } {
    const dir = resolveModuleDir();
    const compiledWorker = path.join(dir, "parallel-worker.cjs");
    if (fs.existsSync(compiledWorker)) {
        return { scriptPath: compiledWorker, execArgv: [] };
    }

    const tsWorker = path.join(dir, "worker.ts");
    if (fs.existsSync(tsWorker)) {
        const registerPath = path.resolve(dir, "../../scripts/ts-node-register.js");
        return {
            scriptPath: tsWorker,
            execArgv: fs.existsSync(registerPath) ? ["-r", registerPath] : [],
        };
    }

    const distFallback = path.resolve(dir, "../../dist/parallel-worker.cjs");
    if (fs.existsSync(distFallback)) {
        return { scriptPath: distFallback, execArgv: [] };
    }

    throw new Error(`Unable to locate parallel worker script from directory: ${dir}`);
}

/** Callbacks invoked by the pool when workers emit events. */
export interface PoolCallbacks {
    onMessage: (workerIndex: number, msg: WorkerToMainMessage) => void;
    onError: (err: Error) => void;
}

/** Options for initializing every worker in the pool. */
export interface PoolInitPayload {
    sharedBuffer: SharedArrayBuffer;
    tableau: SerializedTableau;
    observations: PseudocostObservation[];
    workerCount: number;
    hasTimeout: boolean;
    terminalTime: number;
}

/** Manages a fixed-size pool of B&B worker threads for a single solve. */
export class WorkerPool {
    private readonly workers: Worker[] = [];
    private terminated = false;

    constructor(
        public readonly size: number,
        callbacks: PoolCallbacks
    ) {
        const spec = resolveWorkerSpec();
        for (let i = 0; i < size; i++) {
            const worker = new Worker(spec.scriptPath, { execArgv: spec.execArgv });
            worker.on("message", (msg: WorkerToMainMessage) => {
                callbacks.onMessage(i, msg);
            });
            worker.on("error", (err: Error) => {
                callbacks.onError(err);
            });
            worker.on("exit", (code: number) => {
                if (!this.terminated && code !== 0) {
                    callbacks.onError(new Error(`Parallel worker ${i} exited with code ${code}`));
                }
            });
            this.workers.push(worker);
        }
    }

    /** Send the post-root-cut tableau snapshot to every worker. */
    initAll(payload: PoolInitPayload): void {
        const initMsg: MainToWorkerMessage = {
            type: "init",
            sharedBuffer: payload.sharedBuffer,
            tableau: payload.tableau,
            observations: payload.observations,
            workerCount: payload.workerCount,
            hasTimeout: payload.hasTimeout,
            terminalTime: payload.terminalTime,
        };
        for (let i = 0; i < this.workers.length; i++) {
            this.workers[i].postMessage(initMsg);
        }
    }

    /** Dispatch a single B&B subtree task to a specific worker. */
    dispatch(workerIndex: number, taskId: number, node: WorkNode): void {
        const msg: MainToWorkerMessage = {
            type: "task",
            taskId,
            node,
        };
        this.workers[workerIndex].postMessage(msg);
    }

    /** Gracefully shut down and terminate all workers, guaranteeing no lingering handles. */
    async terminate(): Promise<void> {
        if (this.terminated) return;
        this.terminated = true;
        const stopPromises = this.workers.map((w) => {
            try {
                w.postMessage({ type: "shutdown" } satisfies MainToWorkerMessage);
            } catch {
                // Ignore if already closed.
            }
            return w.terminate();
        });
        await Promise.allSettled(stopPromises);
        this.workers.length = 0;
    }
}
