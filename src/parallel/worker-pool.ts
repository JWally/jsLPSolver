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

const MAX_CACHED_WORKERS = 8;
const IDLE_WORKER_TTL_MS = 10_000;
const idleWorkers: Worker[] = [];
let idleReapTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleIdleReaper(): void {
    if (idleReapTimer !== null) {
        clearTimeout(idleReapTimer);
    }
    if (idleWorkers.length === 0) {
        idleReapTimer = null;
        return;
    }
    idleReapTimer = setTimeout(() => {
        idleReapTimer = null;
        while (idleWorkers.length > 0) {
            const w = idleWorkers.pop()!;
            void w.terminate();
        }
    }, IDLE_WORKER_TTL_MS);
    idleReapTimer.unref();
}

/** Manages a fixed-size pool of B&B worker threads for a single solve. */
export class WorkerPool {
    private readonly workers: Worker[] = [];
    private readonly cleanups: Array<() => void> = [];
    private terminated = false;

    constructor(
        public readonly size: number,
        callbacks: PoolCallbacks
    ) {
        const spec = resolveWorkerSpec();
        for (let i = 0; i < size; i++) {
            const reused = idleWorkers.pop();
            const worker =
                reused !== undefined
                    ? reused
                    : new Worker(spec.scriptPath, { execArgv: spec.execArgv });
            worker.ref();

            const onMsg = (msg: WorkerToMainMessage): void => {
                callbacks.onMessage(i, msg);
            };
            const onErr = (err: Error): void => {
                callbacks.onError(err);
            };
            const onExit = (code: number): void => {
                if (!this.terminated && code !== 0) {
                    callbacks.onError(new Error(`Parallel worker ${i} exited with code ${code}`));
                }
            };
            worker.on("message", onMsg);
            worker.on("error", onErr);
            worker.on("exit", onExit);

            this.workers.push(worker);
            this.cleanups.push(() => {
                worker.off("message", onMsg);
                worker.off("error", onErr);
                worker.off("exit", onExit);
            });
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

    /**
     * Release workers after a solve completes.
     *
     * @param recycle - When true (clean completion with all tasks idle), return
     *   workers to the unref'd warm cache so subsequent solves skip thread spawn
     *   and V8 JIT warmup while still allowing clean process exit.
     */
    async terminate(recycle = false): Promise<void> {
        if (this.terminated) return;
        this.terminated = true;
        for (let i = 0; i < this.cleanups.length; i++) {
            this.cleanups[i]();
        }
        this.cleanups.length = 0;

        const stopPromises: Array<Promise<number>> = [];
        for (let i = 0; i < this.workers.length; i++) {
            const w = this.workers[i];
            if (recycle && idleWorkers.length < MAX_CACHED_WORKERS) {
                w.unref();
                idleWorkers.push(w);
            } else {
                try {
                    w.postMessage({ type: "shutdown" } satisfies MainToWorkerMessage);
                } catch {
                    // Ignore if already closed.
                }
                stopPromises.push(w.terminate());
            }
        }
        this.workers.length = 0;
        if (recycle) {
            scheduleIdleReaper();
        }
        if (stopPromises.length > 0) {
            await Promise.allSettled(stopPromises);
        }
    }
}
