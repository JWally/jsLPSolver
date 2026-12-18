/**
 * @file src/parallel/worker.ts
 * @description Worker thread entry point for multi-core parallel branch-and-bound
 *
 * Receives the post-root-cut Tableau snapshot and SharedArrayBuffer once via "init",
 * then executes dispatched B&B subtree tasks while sharing incumbents lock-free and
 * donating open branches whenever peer workers are idle.
 */
import { isMainThread, parentPort, type MessagePort } from "node:worker_threads";
import type Tableau from "../tableau/tableau";
import type { NodeSnapshot } from "../tableau/backup";
import { Pseudocosts } from "../tableau/pseudocosts";
import {
    attachSharedState,
    getIdleWorkers,
    getQueuedWork,
    isStopped,
    readSharedBest,
    requestStop,
    tryUpdateSharedBest,
    type SharedState,
} from "./shared-state";
import { cloneNodeSnapshotForTransfer, deserializeRootTableau } from "./serialize";
import type {
    MainToWorkerMessage,
    ParallelContext,
    WorkNode,
    WorkerToMainMessage,
} from "./protocol";

interface WorkerState {
    shared: SharedState;
    tableau: Tableau;
    pseudocosts: Pseudocosts;
    strongPivots: number;
    workerCount: number;
    hasTimeout: boolean;
    terminalTime: number;
}

/** Handle a single coordinator message; exported so worker logic is cleanly structured. */
function handleMessage(
    port: MessagePort,
    stateRef: { current: WorkerState | null },
    msg: MainToWorkerMessage
): void {
    if (msg.type === "shutdown") {
        port.close();
        return;
    }

    if (msg.type === "init") {
        const shared = attachSharedState(msg.sharedBuffer);
        const { tableau } = deserializeRootTableau(msg.tableau);
        const pseudocosts = new Pseudocosts(tableau.nVars);
        for (let i = 0; i < msg.observations.length; i++) {
            const obs = msg.observations[i];
            pseudocosts.record(obs[0], obs[1], obs[2], obs[3]);
        }
        stateRef.current = {
            shared,
            tableau,
            pseudocosts,
            strongPivots: 0,
            workerCount: msg.workerCount,
            hasTimeout: msg.hasTimeout,
            terminalTime: msg.terminalTime,
        };
        const readyMsg: WorkerToMainMessage = { type: "ready" };
        port.postMessage(readyMsg);
        return;
    }

    const state = stateRef.current;
    if (state === null) {
        const errMsg: WorkerToMainMessage = {
            type: "error",
            message: "Worker received task before init",
        };
        port.postMessage(errMsg);
        return;
    }

    runTask(port, state, msg.taskId, msg.node);
}

function runTask(port: MessagePort, state: WorkerState, taskId: number, node: WorkNode): void {
    const { shared, tableau, pseudocosts } = state;

    const onIncumbent = (evaluation: number, snapshot: NodeSnapshot): void => {
        if (!tryUpdateSharedBest(shared, evaluation)) {
            return;
        }
        const { snapshot: wireSnap, transfer } = cloneNodeSnapshotForTransfer(snapshot);
        const incMsg: WorkerToMainMessage = {
            type: "incumbent",
            evaluation,
            snapshot: wireSnap,
        };
        port.postMessage(incMsg, transfer);
    };

    const onDonate = (nodes: WorkNode[]): void => {
        const donateMsg: WorkerToMainMessage = {
            type: "donate",
            taskId,
            nodes,
        };
        port.postMessage(donateMsg);
    };

    const ctx: ParallelContext = {
        mode: "worker",
        hasTimeout: state.hasTimeout,
        terminalTime: state.terminalTime,
        initialNode: node,
        pseudocosts,
        strongPivots: state.strongPivots,
        workerCount: state.workerCount,
        readSharedBest: () => readSharedBest(shared),
        shouldStop: () => isStopped(shared),
        requestStop: () => requestStop(shared),
        getIdleWorkers: () => getIdleWorkers(shared),
        getQueuedWork: () => getQueuedWork(shared),
        onIncumbent,
        onDonate,
        workerStopped: false,
    };

    tableau.branchAndCutService.branchAndCut(tableau, ctx);
    state.strongPivots = ctx.strongPivots ?? state.strongPivots;

    const doneMsg: WorkerToMainMessage = {
        type: "taskDone",
        taskId,
        iterations: tableau.branchAndCutIterations,
        stopped: ctx.workerStopped === true,
    };
    port.postMessage(doneMsg);
}

function startWorker(port: MessagePort): void {
    const stateRef: { current: WorkerState | null } = { current: null };

    port.on("message", (msg: MainToWorkerMessage) => {
        try {
            handleMessage(port, stateRef, msg);
        } catch (err: unknown) {
            const error = err instanceof Error ? err : new Error(String(err));
            const errMsg: WorkerToMainMessage = {
                type: "error",
                message: error.message,
                stack: error.stack,
            };
            port.postMessage(errMsg);
        }
    });
}

/** Marker type for static dependency tracking. */
export type ParallelWorkerModule = typeof startWorker;

if (!isMainThread && parentPort !== null) {
    startWorker(parentPort);
}
