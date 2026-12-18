/**
 * @file src/parallel/shared-state.ts
 * @description Lock-free SharedArrayBuffer state for parallel branch-and-bound
 *
 * Memory layout (32 bytes):
 * - Int32Array[0]: stopFlag (0 = active, 1 = stop requested)
 * - Int32Array[1]: idleWorkers (starving idle worker count when coordinator queue is empty)
 * - Int32Array[2]: bestLock (0 = unlocked, 1 = locked; spinlock for bestEvaluation writes)
 * - Int32Array[3]: bestSeq (seqlock counter: even = stable, odd = write in progress)
 * - Float64Array[2] (byte offset 16): bestEvaluation (global best incumbent objective)
 *
 * Reads of bestEvaluation are completely lock-free via the seqlock sequence counter.
 * Writes are rare (only on global incumbent improvements) and serialized by bestLock.
 */

const SHARED_BYTE_LENGTH = 32;
const STOP_IDX = 0;
const IDLE_IDX = 1;
const LOCK_IDX = 2;
const SEQ_IDX = 3;
const BEST_FLOAT_IDX = 2;
const QUEUED_IDX = 6;

/** Views onto the shared coordination buffer. */
export interface SharedState {
    buffer: SharedArrayBuffer;
    ctrl: Int32Array;
    floats: Float64Array;
}

/** Allocate and initialize a new shared state buffer. */
export function createSharedState(initialBest = Infinity): SharedState {
    const buffer = new SharedArrayBuffer(SHARED_BYTE_LENGTH);
    const ctrl = new Int32Array(buffer);
    const floats = new Float64Array(buffer);
    ctrl[STOP_IDX] = 0;
    ctrl[IDLE_IDX] = 0;
    ctrl[LOCK_IDX] = 0;
    ctrl[SEQ_IDX] = 0;
    ctrl[QUEUED_IDX] = 0;
    floats[BEST_FLOAT_IDX] = initialBest;
    return { buffer, ctrl, floats };
}

/** Attach views to an existing SharedArrayBuffer received from the coordinator. */
export function attachSharedState(buffer: SharedArrayBuffer): SharedState {
    return {
        buffer,
        ctrl: new Int32Array(buffer),
        floats: new Float64Array(buffer),
    };
}

/** Lock-free read of the global best incumbent objective (internal minimization sign). */
export function readSharedBest(state: SharedState): number {
    const ctrl = state.ctrl;
    const floats = state.floats;
    for (;;) {
        const seq1 = Atomics.load(ctrl, SEQ_IDX);
        if ((seq1 & 1) !== 0) {
            continue;
        }
        const value = floats[BEST_FLOAT_IDX];
        const seq2 = Atomics.load(ctrl, SEQ_IDX);
        if (seq1 === seq2) {
            return value;
        }
    }
}

/**
 * Atomically publish a candidate incumbent objective if strictly better than the global best.
 * @returns True if the shared best was updated.
 */
export function tryUpdateSharedBest(state: SharedState, candidate: number): boolean {
    if (candidate >= readSharedBest(state)) {
        return false;
    }
    const ctrl = state.ctrl;
    const floats = state.floats;
    while (Atomics.compareExchange(ctrl, LOCK_IDX, 0, 1) !== 0) {
        // Spin briefly; incumbent updates are rare.
    }
    let updated = false;
    if (candidate < floats[BEST_FLOAT_IDX]) {
        const seq = Atomics.load(ctrl, SEQ_IDX);
        Atomics.store(ctrl, SEQ_IDX, seq + 1);
        floats[BEST_FLOAT_IDX] = candidate;
        Atomics.store(ctrl, SEQ_IDX, seq + 2);
        updated = true;
    }
    Atomics.store(ctrl, LOCK_IDX, 0);
    return updated;
}

/** Check whether early termination (timeout, tolerance, or abort) has been requested. */
export function isStopped(state: SharedState): boolean {
    return Atomics.load(state.ctrl, STOP_IDX) !== 0;
}

/** Signal all workers to stop exploring as soon as possible. */
export function requestStop(state: SharedState): void {
    Atomics.store(state.ctrl, STOP_IDX, 1);
}

/** Read how many workers are currently idle waiting for work (0 while coordinator queue is non-empty). */
export function getIdleWorkers(state: SharedState): number {
    return Atomics.load(state.ctrl, IDLE_IDX);
}

/** Update the starving idle worker count from the coordinator. */
export function setIdleWorkers(state: SharedState, count: number): void {
    Atomics.store(state.ctrl, IDLE_IDX, count);
}

/** Read how many unexplored frontier nodes are currently queued on the coordinator. */
export function getQueuedWork(state: SharedState): number {
    return Atomics.load(state.ctrl, QUEUED_IDX);
}

/** Update the coordinator's open frontier queue size. */
export function setQueuedWork(state: SharedState, count: number): void {
    Atomics.store(state.ctrl, QUEUED_IDX, count);
}
