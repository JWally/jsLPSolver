/**
 * @file src/sparse/sparse-worker.ts
 * @description Worker thread entry point for Multi-Core Parallel Sparse Branch-and-Bound
 */
import { parentPort } from "node:worker_threads";
import { SparseSimplexSession, type BasisSnapshot } from "./revised-simplex";
import { DomainPropagator, type PresolveMap } from "./sparse-presolve";
import {
    PseudocostTable,
    runSparseTreeSearch,
    SparseNodeHeap,
    type OriginalModelVerifier,
    type VerifiedIncumbent,
} from "./sparse-mip";
import {
    attachSparseSharedState,
    deserializeSparseNode,
    getSparseIdleWorkers,
    isSparseStopped,
    publishSparseSharedBest,
    readSparseSharedBest,
    serializeSparseNode,
    type SerializedSparseNode,
    type SparseMainToWorkerMessage,
    type SparseSharedState,
    type SparseWorkerInitMessage,
    type SparseWorkerToMainMessage,
} from "./sparse-parallel-protocol";
import type { SparseLP } from "./csc";

export interface SparseWorkerModule {
    readonly isSparseWorker: true;
}

interface WorkerRuntime {
    shared: SparseSharedState;
    lp: SparseLP;
    verifier: OriginalModelVerifier;
    map: PresolveMap;
    session: SparseSimplexSession;
    propagator: DomainPropagator;
    pc: PseudocostTable;
    heap: SparseNodeHeap;
    rootBasis: BasisSnapshot;
    origRowCount: number;
    tolerance: number;
    deadline: number;
    lastIncumbent: VerifiedIncumbent | null;
}

const port = parentPort;

function post(msg: SparseWorkerToMainMessage): void {
    port?.postMessage(msg);
}

function hydrateRuntime(msg: SparseWorkerInitMessage): WorkerRuntime {
    const shared = attachSparseSharedState(msg.sharedBuffer);
    const lp = msg.lp;
    const pm = msg.presolveMap;
    const map: PresolveMap = {
        origN: pm.origN,
        origVarNames: pm.origVarNames,
        reducedToOrig: pm.reducedToOrig,
        fixedValues: pm.fixedValues,
        unmap(xReduced: Float64Array): Float64Array {
            const full = new Float64Array(pm.origN);
            for (let j = 0; j < pm.origN; j++) {
                if (!Number.isNaN(pm.fixedValues[j])) full[j] = pm.fixedValues[j];
            }
            for (let rj = 0; rj < pm.reducedToOrig.length; rj++) {
                full[pm.reducedToOrig[rj]] = xReduced[rj];
            }
            return full;
        },
    };

    const session = new SparseSimplexSession(lp, msg.deadline);
    // Hydrate root LU factorization once per worker!
    session.restoreBasisAndBounds(
        msg.rootBasis,
        new Int32Array(0),
        new Float64Array(0),
        new Float64Array(0)
    );

    const pc = new PseudocostTable(lp.n);
    pc.upSum.set(msg.pseudocosts.upSum);
    pc.upCnt.set(msg.pseudocosts.upCnt);
    pc.downSum.set(msg.pseudocosts.downSum);
    pc.downCnt.set(msg.pseudocosts.downCnt);
    pc.totalUpSum = msg.pseudocosts.totalUpSum;
    pc.totalUpCnt = msg.pseudocosts.totalUpCnt;
    pc.totalDownSum = msg.pseudocosts.totalDownSum;
    pc.totalDownCnt = msg.pseudocosts.totalDownCnt;

    return {
        shared,
        lp,
        verifier: msg.verifier,
        map,
        session,
        propagator: new DomainPropagator(lp, msg.origRowCount),
        pc,
        heap: new SparseNodeHeap(),
        rootBasis: msg.rootBasis,
        origRowCount: msg.origRowCount,
        tolerance: msg.tolerance,
        deadline: msg.deadline,
        lastIncumbent: null,
    };
}

function processWorkBatch(rt: WorkerRuntime, batch: SerializedSparseNode[]): void {
    for (let i = 0; i < batch.length; i++) {
        // Attach root basis to the first node of a fresh batch so initial warm-start is crisp
        rt.heap.push(deserializeSparseNode(batch[i], i === 0 ? rt.rootBasis : null));
    }

    const pivotsBefore = rt.session.totalPivots;
    const res = runSparseTreeSearch(
        {
            lp: rt.lp,
            verifier: rt.verifier,
            map: rt.map,
            session: rt.session,
            propagator: rt.propagator,
            pc: rt.pc,
            heap: rt.heap,
            origRowCount: rt.origRowCount,
            initialIncumbent: rt.lastIncumbent,
            initialBestIncMin: readSparseSharedBest(rt.shared),
            tolerance: rt.tolerance,
            deadline: rt.deadline,
            startFromActiveRoot: false,
        },
        {
            pollSharedBest: () => readSparseSharedBest(rt.shared),
            isExternallyStopped: () => isSparseStopped(rt.shared),
            onIncumbent: (inc) => {
                rt.lastIncumbent = inc;
                if (publishSparseSharedBest(rt.shared, inc.objMin)) {
                    post({
                        type: "incumbent",
                        objMin: inc.objMin,
                        objReported: inc.objReported,
                        xOrigFull: new Float64Array(inc.xOrigFull),
                    });
                }
            },
            maybeDonate: (heap) => {
                if (getSparseIdleWorkers(rt.shared) <= 0 || heap.size < 2) return;
                const donateCount = Math.max(1, Math.min(8, Math.floor(heap.size / 2)));
                const donated: SerializedSparseNode[] = [];
                for (let k = 0; k < donateCount; k++) {
                    const n = heap.pop();
                    if (!n) break;
                    donated.push(serializeSparseNode(n));
                }
                if (donated.length > 0) {
                    post({ type: "donate", nodes: donated });
                }
            },
        }
    );

    if (res.incumbent) {
        rt.lastIncumbent = res.incumbent;
    }

    post({
        type: "idle",
        nodesSolved: res.nodes,
        pivots: rt.session.totalPivots - pivotsBefore,
    });
}

if (port) {
    let runtime: WorkerRuntime | null = null;
    port.on("message", (msg: SparseMainToWorkerMessage) => {
        if (msg.type === "init") {
            runtime = hydrateRuntime(msg);
            post({ type: "ready" });
        } else if (msg.type === "work") {
            if (runtime && !isSparseStopped(runtime.shared)) {
                processWorkBatch(runtime, msg.nodes);
            } else {
                post({ type: "idle", nodesSolved: 0, pivots: 0 });
            }
        } else if (msg.type === "stop") {
            port.close();
        }
    });
}
