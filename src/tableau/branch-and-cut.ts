/**
 * @file src/tableau/branch-and-cut.ts
 * @description Branch-and-cut algorithm for mixed-integer programming
 *
 * Implements the branch-and-bound algorithm with cutting planes to find
 * integer-optimal solutions. Uses a priority queue (min-heap) to explore
 * promising branches first based on relaxed objective values.
 *
 * Key features:
 * - Branching on fractional integer variables
 * - Gomory cuts to tighten LP relaxation
 * - Best-first node selection
 * - Early termination via tolerance
 */
import type Tableau from "./tableau";
import type { Branch, BranchCut } from "./types";
import type { NodeSnapshot } from "./backup";
import type { ParallelContext, WorkNode } from "../parallel/protocol";
import { BranchMinHeap } from "./min-heap";
import {
    actualValue,
    lowerBoundOf,
    rangeOf,
    setVariableBounds,
    toActual,
    upperBoundOf,
} from "./bounds";
import { Pseudocosts, RELIABILITY, productScore } from "./pseudocosts";
import { addGomoryCuts, removeSlackCuts, takeRangeRejections } from "./gomory";
import { presolveRootTableau } from "./root-presolve";
import {
    SparseCutPool,
    addMirCuts,
    captureOriginalRows,
    selectAndAddCuts,
    separateMirCuts,
    type OriginalRows,
} from "./mir";
import { runFeasibilityPump, runFractionalDive, runRins, type HeuristicResult } from "./heuristics";

/**
 * Interface for branch-and-cut solver services.
 * Implementations provide the strategy for exploring the B&B tree.
 */
export interface BranchAndCutService {
    /** Apply bound cuts and re-solve the LP relaxation. */
    applyCuts(tableau: Tableau, branchingCuts: BranchCut[]): void;
    /** Run the full branch-and-cut algorithm to find an integer-optimal solution. */
    branchAndCut(tableau: Tableau, parallelCtx?: ParallelContext): void;
}

/** Helper to create a BranchCut object. */
function createCut(type: BranchCut["type"], varIndex: number, value: number): BranchCut {
    return { type, varIndex, value };
}

/** Helper to create a Branch node. */
function createBranch(relaxedEvaluation: number, cuts: BranchCut[]): Branch {
    return { relaxedEvaluation, cuts };
}

/**
 * Create the default (basic) branch-and-cut service.
 *
 * Uses best-first node selection via a min-heap, most-fractional branching,
 * and optional MIR cuts. Suitable for small-to-medium MIP instances.
 *
 * @returns A BranchAndCutService with applyCuts and branchAndCut methods.
 */
export function createBranchAndCutService(): BranchAndCutService {
    const applyMIRCuts = (tableau: Tableau): void => {
        if (tableau.model?.useMIRCuts) {
            // Optimization: reuse previous "after" as next "before" to avoid redundant computation
            let fractionalVolume = tableau.computeFractionalVolume(true);
            while (fractionalVolume > 0) {
                tableau.applyMIRCuts();
                tableau.simplex();
                const fractionalVolumeAfter = tableau.computeFractionalVolume(true);
                if (fractionalVolumeAfter >= 0.9 * fractionalVolume) {
                    break;
                }
                fractionalVolume = fractionalVolumeAfter;
            }
        }
    };

    // Branching bounds become column bounds (bounds.ts) instead of added
    // rows: the tableau keeps its size at every depth and the parent basis
    // stays dual feasible. MIR cuts read raw tableau rows and optional
    // objectives carry extra pivoted state, so those keep the row path.
    const usesBoundBranching = (tableau: Tableau): boolean => {
        const model = tableau.model;
        if (!model || model.useMIRCuts || tableau.optionalObjectives.length > 0) return false;
        const integerVariables = model.integerVariables;
        for (let i = 0; i < integerVariables.length; i++) {
            if (tableau.unrestrictedVars[integerVariables[i].index] === true) return false;
        }
        return true;
    };

    /** Tighten one variable bound; false if the bounds became empty. */
    const tightenBound = (tableau: Tableau, cut: BranchCut): boolean => {
        let lb = lowerBoundOf(tableau, cut.varIndex);
        let ub = upperBoundOf(tableau, cut.varIndex);
        if (cut.type === "min") {
            lb = Math.max(lb, cut.value);
        } else {
            ub = Math.min(ub, cut.value);
        }
        return setVariableBounds(tableau, cut.varIndex, lb, ub);
    };

    const solveNode = (tableau: Tableau, boundsOk: boolean, cycleGuard = false): void => {
        if (!boundsOk) {
            tableau.feasible = false;
            return;
        }
        if (cycleGuard && tableau.dualIterationLimit === 0) {
            // Guard against degenerate phase1Fast cycling when initialRHS >> cycling RHS:
            // interrupting once resets initialRHS to the cycle's own RHS so phase1Fast's
            // built-in stall detector cleanly falls back to phase1Robust.
            const safetyLimit = 4 * Math.max(tableau.height, tableau.width);
            tableau.dualIterationLimit = safetyLimit;
            tableau.simplex();
            tableau.dualIterationLimit = 0;
            if (tableau.iterationLimited) {
                tableau.iterationLimited = false;
                tableau.simplex();
            }
        } else {
            tableau.simplex();
        }
        applyMIRCuts(tableau);
    };

    const applyCuts = (tableau: Tableau, branchingCuts: BranchCut[], cycleGuard = false): void => {
        tableau.restore();

        if (usesBoundBranching(tableau)) {
            let boundsOk = true;
            for (let c = 0; boundsOk && c < branchingCuts.length; c++) {
                boundsOk = tightenBound(tableau, branchingCuts[c]);
            }
            solveNode(tableau, boundsOk, cycleGuard);
            return;
        }
        tableau.addCutConstraints(branchingCuts);
        solveNode(tableau, true, cycleGuard);
    };

    // Plunging: solve one child directly from its parent's optimal tableau by
    // adding only the new bound row. The parent basis stays dual feasible, so
    // phase 1 runs as a dual simplex and usually needs a pivot or two, instead
    // of restoring the root and re-solving every bound on the path.
    const applyCutInPlace = (tableau: Tableau, cut: BranchCut, cycleGuard = false): void => {
        if (usesBoundBranching(tableau)) {
            solveNode(tableau, tightenBound(tableau, cut), cycleGuard);
            return;
        }
        tableau.addCutConstraints([cut]);
        solveNode(tableau, true, cycleGuard);
    };

    const branchAndCut = (tableau: Tableau, parallelCtx?: ParallelContext): void => {
        const isRootParallel = parallelCtx?.mode === "root";
        const isWorkerParallel = parallelCtx?.mode === "worker";
        const branches = new BranchMinHeap();
        let iterations = 0;
        const tolerance = tableau.model?.tolerance ?? 0;
        let toleranceFlag = true;
        const hasTimeout =
            parallelCtx?.hasTimeout !== undefined
                ? parallelCtx.hasTimeout
                : !!tableau.model?.timeout;
        let terminalTime = 1e99;

        if (hasTimeout) {
            terminalTime =
                parallelCtx?.terminalTime !== undefined
                    ? parallelCtx.terminalTime
                    : Date.now() + (tableau.model?.timeout ?? 0);
        }

        let bestEvaluation =
            isWorkerParallel && parallelCtx?.readSharedBest
                ? parallelCtx.readSharedBest()
                : Infinity;
        let incumbentValues: Float64Array | null = null;
        // On the column-bounds path the incumbent's tableau is kept as a
        // snapshot: re-solving its node from the root by its branching bounds
        // would miss reduced-cost fixings and could return a fractional
        // vertex of the same LP. The rows path re-solves as before.
        let bestBranch: Branch | null = null;
        let bestSnapshot: NodeSnapshot | null = null;
        const bestOptionalObjectivesEvaluations: number[] = [];
        // Cache optionalObjectives reference to avoid repeated property lookups in hot loop
        const optionalObjectives = tableau.optionalObjectives;
        const nOptionalObjectives = optionalObjectives.length;
        for (let oInit = 0; oInit < nOptionalObjectives; oInit += 1) {
            bestOptionalObjectivesEvaluations.push(Infinity);
        }

        // Objective integrality: if every variable with a nonzero objective
        // coefficient is integer and every such coefficient is integral, any
        // integer-feasible objective value is integral, so a node whose LP
        // bound rounds up to the incumbent cannot improve on it. Rounding is
        // to multiples of the coefficients' GCD (e.g. all costs multiples of 5).
        let objectiveIsIntegral = nOptionalObjectives === 0;
        let objectiveStep = 0;
        const gcd = (a: number, b: number): number => {
            while (b !== 0) {
                const t = a % b;
                a = b;
                b = t;
            }
            return a;
        };
        const modelVariables = tableau.model?.variables ?? [];
        for (let v = 0; objectiveIsIntegral && v < modelVariables.length; v++) {
            const variable = modelVariables[v];
            if (variable.cost === 0) continue;
            const integral =
                variable.isInteger || tableau.model?.integralContinuous?.has(variable.id) === true;
            if (!integral || !Number.isInteger(variable.cost)) {
                objectiveIsIntegral = false;
            } else {
                objectiveStep = gcd(objectiveStep, Math.abs(variable.cost));
            }
        }
        if (objectiveStep === 0) objectiveIsIntegral = false;
        const cannotImprove = (bound: number): boolean => {
            if (!objectiveIsIntegral) return bound >= bestEvaluation;
            // Subtracting a tolerance only makes the rounding more conservative.
            const slack = 1e-6 * Math.max(1, Math.abs(bound));
            return Math.ceil((bound - slack) / objectiveStep) * objectiveStep >= bestEvaluation;
        };

        // Root presolve on the fresh tableau (bound propagation and big-M
        // coefficient tightening); only on the column-bounds path, before the
        // first pivot.
        // The (presolved) original rows are kept for c-MIR and cover separation.
        const hasObjective = modelVariables.some((variable) => variable.cost !== 0);
        let originalRows: OriginalRows | null = null;
        if (!isWorkerParallel && usesBoundBranching(tableau) && tableau.pivotCount === 0) {
            if (!presolveRootTableau(tableau).feasible) {
                tableau.feasible = false;
                tableau.branchAndCutIterations = 0;
                return;
            }
            originalRows = captureOriginalRows(tableau);
        }

        const initialNode = isWorkerParallel ? parallelCtx?.initialNode : undefined;
        const branch =
            initialNode !== undefined
                ? (() => {
                      const b = createBranch(initialNode.relaxedEvaluation, initialNode.cuts);
                      b.lastCut = initialNode.lastCut;
                      b.branchFractionality = initialNode.branchFractionality;
                      return b;
                  })()
                : createBranch(-Infinity, []);
        let acceptableThreshold: number;

        branches.push(branch);
        let liveOpen = 1;
        let nodesSinceSplit = 0;

        // Child to solve next in place (see applyCutInPlace), with its new cut.
        let diveBranch: Branch | null = null;
        let diveCut: BranchCut | null = null;

        // Queued siblings keep a snapshot of their parent's optimal tableau so
        // they resume with one added row instead of re-solving from the root.
        // Optional objectives carry extra pivoted state, so they opt out.
        const SNAPSHOT_BUDGET_BYTES = 256 * 1024 * 1024;
        const useSnapshots = nOptionalObjectives === 0;

        // Whether a snapshot pays off depends on how pivot cost compares with
        // a matrix copy, which varies with size and sparsity. Estimate both
        // routes as we go, in deterministic work units (never the clock, so
        // the tree does not depend on machine speed): a pivot costs one unit
        // per tableau cell, a copy COPY_COST per cell. Track the average cost
        // per path row when re-solving from the root, and the full cost of the
        // snapshot route (copy, load, in-place solve). Snapshot a sibling only
        // when re-solving its path is expected to cost more. Until both are
        // measured, snapshot (see shouldSnapshot).
        const COPY_COST = 0.1;
        const EMA_WEIGHT = 0.1;
        let restoreWorkPerCut = -1;
        let snapshotRouteWork = -1;
        const ema = (avg: number, sample: number): number =>
            avg < 0 ? sample : avg + EMA_WEIGHT * (sample - avg);
        const shouldSnapshot = (depth: number): boolean => {
            // Until both routes are measured, snapshot: a copy costs about
            // 0.2 pivots' worth of work, while a restore re-solves every bound
            // on the path. Sampling restores first cost Vendor Selection
            // (1692x1641) ~600 pivots for nothing.
            if (restoreWorkPerCut < 0 || snapshotRouteWork < 0) return true;
            return restoreWorkPerCut * depth > snapshotRouteWork;
        };
        let snapshotBytes = 0;
        // Consumed or discarded snapshots are recycled: on small tableaus
        // allocating one per queued sibling made garbage collection ~9% of
        // the run (MIPLIB mas76, ~300k nodes).
        const snapshotPool: NodeSnapshot[] = [];
        const SNAPSHOT_POOL_SIZE = 32;
        const takeSnapshot = (): NodeSnapshot => tableau.snapshot(snapshotPool.pop() ?? null);
        const releaseSnapshot = (snap: NodeSnapshot): void => {
            if (snapshotPool.length < SNAPSHOT_POOL_SIZE) snapshotPool.push(snap);
        };

        // Node selection: plunge, then backtrack to the most recent sibling
        // (cheap, since its parent snapshot is fresh), and every
        // BEST_BOUND_EVERY selections jump to the best-bound node so the
        // global bound keeps moving. Pure depth-first is fast on some
        // instances but stalls badly on others (MIPLIB bell3a); pure
        // best-first loses the warm start. Siblings live in both the heap
        // and this stack; `done` marks the copy already processed.
        const BEST_BOUND_EVERY = tableau.model.bestBoundEvery;
        const guidedDive = tableau.model.guidedDive;
        const recentSiblings: Branch[] = [];
        let selections = 0;
        const nextFromHeap = (): Branch | undefined => {
            let b = branches.pop();
            while (b !== undefined && b.done) b = branches.pop();
            return b;
        };
        const selectNode = (): Branch | undefined => {
            selections++;
            if (selections % BEST_BOUND_EVERY !== 0) {
                while (recentSiblings.length > 0) {
                    const candidate = recentSiblings.pop()!;
                    if (!candidate.done) return candidate;
                }
            }
            return nextFromHeap();
        };

        // Branching-variable selection: reliability branching (Achterberg,
        // Koch and Martin 2005). Score fractional candidates by pseudocosts;
        // a candidate whose pseudocosts rest on fewer than RELIABILITY
        // observations is strong branched instead: both children are solved
        // from a snapshot of this node, and the measured gains score it and
        // seed its pseudocosts. Strong branching stops after LOOKAHEAD
        // candidates in a row fail to beat the best, and its pivots are
        // capped relative to the search's (deterministic work, no clock).
        // The rows path (MIR cuts, optional objectives) keeps the
        // most-fractional rule.
        const pseudocosts = parallelCtx?.pseudocosts ?? new Pseudocosts(tableau.nVars);
        const recordPseudocost = (
            varIndex: number,
            up: boolean,
            distance: number,
            gain: number
        ): void => {
            pseudocosts.record(varIndex, up, distance, gain);
            if (isRootParallel && parallelCtx?.rootObservations !== undefined) {
                parallelCtx.rootObservations.push([varIndex, up, distance, gain]);
            }
        };
        const strongBranching = usesBoundBranching(tableau);
        const LOOKAHEAD = 4;
        const MAX_STRONG_CANDIDATES = 10;
        let strongPivots = parallelCtx?.strongPivots ?? 0;
        const strongAllowance =
            isWorkerParallel && parallelCtx?.workerCount
                ? Math.max(2e8 / parallelCtx.workerCount, 6e7)
                : 2e8;
        const candidateIndex: number[] = [];
        const candidateValue: number[] = [];
        const candidateFraction: number[] = [];
        const candidateScore: number[] = [];
        const candidateOrder: number[] = [];

        // Strong-branching child LPs stop after STRONG_PIVOT_FACTOR times the
        // average in-place node solve, at least STRONG_MIN_PIVOTS (SCIP limits
        // them similarly): from the node's dual-feasible basis the objective
        // reached is still a valid bound. Tighter caps lose infeasibility
        // proofs (MIPLIB enigma: 10x the nodes at 2x/10); no cap leaves
        // mod010-size tableaus spending most pivots in strong branching.
        // 4x/50 had the best shifted geometric mean over MIPLIB 3.
        const STRONG_PIVOT_FACTOR = 4;
        const STRONG_WORK_ALLOWANCE = strongAllowance;
        const STRONG_MIN_PIVOTS = 50;
        let nodePivotAverage = -1;
        const strongBranchGain = (cut: BranchCut, nodeEvaluation: number): number => {
            const pivotsBefore = tableau.pivotCount;
            tableau.dualIterationLimit =
                nodePivotAverage < 0
                    ? 0
                    : Math.max(
                          STRONG_MIN_PIVOTS,
                          Math.ceil(STRONG_PIVOT_FACTOR * nodePivotAverage)
                      );
            applyCutInPlace(tableau, cut);
            tableau.dualIterationLimit = 0;
            strongPivots += tableau.pivotCount - pivotsBefore;
            return tableau.feasible ? tableau.evaluation - nodeEvaluation : Infinity;
        };

        // Children strong branching proved infeasible or bound-pruned for the chosen variable.
        let chosenDownInfeasible = false;
        let chosenUpInfeasible = false;
        // Reuse the snapshot taken for strong branching as the sibling's parentSnapshot
        // instead of discarding it and copying the entire matrix again immediately after.
        let recycledNodeSnapshot: NodeSnapshot | null = null;
        const selectBranchVariable = (
            nodeEvaluation: number
        ): { varIndex: number; value: number } | null => {
            chosenDownInfeasible = false;
            chosenUpInfeasible = false;
            if (recycledNodeSnapshot !== null) {
                releaseSnapshot(recycledNodeSnapshot);
                recycledNodeSnapshot = null;
            }
            if (!strongBranching || !hasObjective) {
                const variable = tableau.getMostFractionalVar();
                return { varIndex: variable.index as number, value: variable.value as number };
            }
            const integerVariables = tableau.model.integerVariables;
            const matrix = tableau.matrix;
            const width = tableau.width;
            const rowByVarIndex = tableau.rowByVarIndex;
            const precision = tableau.precision;
            candidateIndex.length = 0;
            candidateValue.length = 0;
            candidateFraction.length = 0;
            for (let v = 0; v < integerVariables.length; v++) {
                const varIndex = integerVariables[v].index;
                const row = rowByVarIndex[varIndex];
                if (row === -1) continue;
                const value = toActual(tableau, varIndex, matrix[row * width]);
                const f = value - Math.floor(value);
                if (f <= precision || f >= 1 - precision) continue;
                candidateIndex.push(varIndex);
                candidateValue.push(value);
                candidateFraction.push(f);
            }
            const n = candidateIndex.length;
            let best = 0;
            let bestScore = -Infinity;
            candidateScore.length = n;
            candidateOrder.length = 0;
            for (let i = 0; i < n; i++) {
                candidateScore[i] = pseudocosts.score(candidateIndex[i], candidateFraction[i]);
                if (pseudocosts.reliability(candidateIndex[i]) < RELIABILITY) {
                    candidateOrder.push(i);
                } else if (candidateScore[i] > bestScore) {
                    bestScore = candidateScore[i];
                    best = i;
                }
            }
            // Strong branching may use half the pivots of the rest of the
            // search plus a fixed allowance of work (pivots x cells), so a
            // large dense tableau gets proportionally fewer free pivots:
            // a flat 1000 cost seconds on Vendor Selection (1691x1641).
            const strongBudget =
                0.5 * (tableau.pivotCount - strongPivots) +
                STRONG_WORK_ALLOWANCE / (tableau.height * tableau.width);
            if (n > 1 && candidateOrder.length > 0 && strongPivots < strongBudget) {
                // Most promising unreliable candidates first.
                candidateOrder.sort((i, j) => candidateScore[j] - candidateScore[i] || i - j);
                const nodeSnapshot = takeSnapshot();
                let sinceImprovement = 0;
                let tried = 0;
                for (let k = 0; k < candidateOrder.length; k++) {
                    if (tried >= MAX_STRONG_CANDIDATES || sinceImprovement >= LOOKAHEAD) break;
                    if (strongPivots >= strongBudget) break;
                    const i = candidateOrder[k];
                    const varIndex = candidateIndex[i];
                    const value = candidateValue[i];
                    const f = candidateFraction[i];
                    tried++;
                    let downGain = strongBranchGain(
                        createCut("max", varIndex, Math.floor(value)),
                        nodeEvaluation
                    );
                    if (
                        !tableau.iterationLimited &&
                        tableau.feasible &&
                        tableau.evaluation < bestEvaluation &&
                        tableau.isIntegral()
                    ) {
                        const prevBest = bestSnapshot;
                        bestSnapshot = takeSnapshot();
                        if (prevBest !== null) releaseSnapshot(prevBest);
                        bestEvaluation = tableau.evaluation;
                        tableau.__isIntegral = true;
                        if (isWorkerParallel && parallelCtx?.onIncumbent) {
                            parallelCtx.onIncumbent(bestEvaluation, bestSnapshot);
                        }
                        if (cannotImprove(nodeEvaluation)) {
                            releaseSnapshot(nodeSnapshot);
                            return null;
                        }
                    }
                    if (
                        bestEvaluation < Infinity &&
                        tableau.feasible &&
                        cannotImprove(tableau.evaluation)
                    ) {
                        downGain = Infinity;
                    }
                    tableau.loadSnapshot(nodeSnapshot);
                    let upGain = strongBranchGain(
                        createCut("min", varIndex, Math.ceil(value)),
                        nodeEvaluation
                    );
                    if (
                        !tableau.iterationLimited &&
                        tableau.feasible &&
                        tableau.evaluation < bestEvaluation &&
                        tableau.isIntegral()
                    ) {
                        const prevBest = bestSnapshot;
                        bestSnapshot = takeSnapshot();
                        if (prevBest !== null) releaseSnapshot(prevBest);
                        bestEvaluation = tableau.evaluation;
                        tableau.__isIntegral = true;
                        if (isWorkerParallel && parallelCtx?.onIncumbent) {
                            parallelCtx.onIncumbent(bestEvaluation, bestSnapshot);
                        }
                        if (cannotImprove(nodeEvaluation)) {
                            releaseSnapshot(nodeSnapshot);
                            return null;
                        }
                    }
                    if (
                        bestEvaluation < Infinity &&
                        tableau.feasible &&
                        cannotImprove(tableau.evaluation)
                    ) {
                        upGain = Infinity;
                    }
                    tableau.loadSnapshot(nodeSnapshot);
                    recordPseudocost(varIndex, false, f, downGain);
                    recordPseudocost(varIndex, true, 1 - f, upGain);
                    if (downGain === Infinity && upGain === Infinity) {
                        releaseSnapshot(nodeSnapshot);
                        return null;
                    }
                    const score = productScore(downGain, upGain);
                    if (score > bestScore) {
                        bestScore = score;
                        best = i;
                        chosenDownInfeasible = downGain === Infinity;
                        chosenUpInfeasible = upGain === Infinity;
                        sinceImprovement = 0;
                    } else {
                        sinceImprovement++;
                    }
                }
                recycledNodeSnapshot = nodeSnapshot;
                tableau.feasible = true;
                tableau.evaluation = nodeEvaluation;
            } else {
                for (let k = 0; k < candidateOrder.length; k++) {
                    const i = candidateOrder[k];
                    if (candidateScore[i] > bestScore) {
                        bestScore = candidateScore[i];
                        best = i;
                    }
                }
            }
            return { varIndex: candidateIndex[best], value: candidateValue[best] };
        };

        // Reduced-cost fixing: at an optimal node LP every nonbasic column c
        // has reduced cost d_c <= 0, and raising its stored variable s_c by t
        // raises the node bound by at least |d_c| t. Once an incumbent
        // exists, any s_c whose move by k units already cannot improve on it
        // is limited to k - 1 for this subtree. Nonbasic variables sit at
        // s = 0, so only their range changes (no tableau update), and the LP
        // stays optimal. Dives and snapshot-resumed siblings inherit the
        // fixings; nodes re-solved from the root do not, which is weaker but
        // still valid.
        const fixByReducedCost = (nodeEvaluation: number): void => {
            const matrix = tableau.matrix;
            const lastColumn = tableau.width - 1;
            const precision = tableau.precision;
            for (let c = 1; c <= lastColumn; c++) {
                const d = matrix[c];
                if (d >= -precision) continue;
                const v = tableau.varIndexByCol[c];
                const variable = tableau.variablesPerIndex[v];
                if (variable?.isInteger !== true || tableau.unrestrictedVars[v] === true) continue;
                // The stored variable is integral only with an integer offset.
                if (!Number.isInteger(tableau.boundOffset[v])) continue;
                const range = rangeOf(tableau, v);
                if (range <= precision) continue;
                // Largest integer move k that might still improve.
                let keep = 0;
                const limit = Math.min(range, 1e9);
                while (keep + 1 <= limit && !cannotImprove(nodeEvaluation - d * (keep + 1))) {
                    keep++;
                    if (keep > 64) {
                        keep = limit;
                        break;
                    }
                }
                if (keep >= range) continue;
                const offset = tableau.boundOffset[v];
                if (tableau.boundSign[v] === 1) {
                    setVariableBounds(tableau, v, lowerBoundOf(tableau, v), offset + keep);
                } else {
                    setVariableBounds(tableau, v, offset - keep, upperBoundOf(tableau, v));
                }
            }
        };

        // Root cutting planes: up to ROOT_CUT_ROUNDS rounds of Gomory
        // mixed-integer cuts from the optimal root tableau, re-optimized by
        // dual simplex, until the bound stops moving; then cuts that ended
        // up slack are deleted. They are added before the root is saved, so
        // every node inherits them. Total cuts are capped at the original
        // row count. More rounds tighten further but enlarge every node's
        // tableau; 3 had the best shifted geometric mean over MIPLIB 3
        // (10 rounds lost gt2 entirely).
        const ROOT_CUT_ROUNDS = 3;
        const ROOT_CUT_MIN_GAIN = 1e-4;
        // options.aggressiveRootCuts: probe for many rounds, aging out slack
        // cuts each round, and keep the result even when it is not integral.
        const aggressiveRootCuts = tableau.model.aggressiveRootCuts;
        const PROBE_ROUNDS = aggressiveRootCuts ? 40 : ROOT_CUT_ROUNDS;
        const PROBE_STALL = 3;
        /**
         * Cut rounds from the current tableau. Returns false if a re-solve
         * came back infeasible (the cuts are valid, so the MIP is infeasible).
         */
        const runCutRounds = (
            firstCutRow: number,
            relaxNoise: boolean,
            rounds = ROOT_CUT_ROUNDS,
            age = false,
            includeMir = true,
            maxStall = PROBE_STALL,
            maxActive = Infinity,
            minGainFactor = ROOT_CUT_MIN_GAIN
        ): boolean => {
            const cutBudget = Math.min(firstCutRow - 1, maxActive);
            let total = 0;
            let stalled = 0;
            for (let round = 0; round < rounds && total < cutBudget; round++) {
                if (hasTimeout && Date.now() >= terminalTime) break;
                if (age) total = tableau.height - firstCutRow;
                if (total >= cutBudget) break;
                const before = tableau.evaluation;
                const perRound = Math.min(cutBudget - total, Math.max(10, cutBudget >> 2));
                let added = addGomoryCuts(tableau, perRound, relaxNoise);
                if (includeMir && originalRows !== null && total + added < cutBudget) {
                    added += addMirCuts(
                        tableau,
                        originalRows,
                        Math.min(cutBudget - total - added, perRound)
                    );
                }
                if (added === 0) break;
                total += added;
                tableau.simplex();
                if (!tableau.feasible) return false;
                const gain = tableau.evaluation - before;
                const relThreshold = minGainFactor * Math.max(1, Math.abs(tableau.evaluation));
                if (age) {
                    if (tableau.isIntegral()) break;
                    removeSlackCuts(tableau, firstCutRow);
                    if (gain < relThreshold) {
                        if (++stalled >= maxStall) break;
                    } else {
                        stalled = 0;
                    }
                    continue;
                }
                if (gain < relThreshold) break;
            }
            return true;
        };
        /**
         * Sparse-only root separation loop (c-MIR + lifted knapsack/mixed-binary/
         * mixed-integer covers) with a reusable cut pool and per-round slack aging.
         * Unlike dense Gomory cuts, original-row sparse cuts stay small and well-
         * conditioned across many rounds, allowing multiple covers per capacity row
         * to close the root gap (MIPLIB qnet1, p0548, fiber, vpm2, gesa2).
         */
        const runSparseCutLoop = (firstCutRow: number, rootEvaluation: number): boolean => {
            if (originalRows === null) return true;
            const SPARSE_MAX_ROUNDS = 8;
            const SPARSE_PARALLELISM = 0.5;
            const cutBudget = Math.min(firstCutRow - 1, 80);
            const pool = new SparseCutPool();
            let stalled = 0;
            for (let round = 0; round < SPARSE_MAX_ROUNDS; round++) {
                if (hasTimeout && Date.now() >= terminalTime) break;
                const activeCuts = tableau.height - firstCutRow;
                if (activeCuts >= cutBudget) break;
                const before = tableau.evaluation;
                const fresh = separateMirCuts(tableau, originalRows);
                pool.addCuts(fresh);
                const candidates = pool.separateViolated(tableau);
                const perRound = Math.min(cutBudget - activeCuts, Math.max(15, cutBudget >> 2));
                const added = selectAndAddCuts(tableau, candidates, perRound, SPARSE_PARALLELISM);
                if (added === 0) break;
                tableau.simplex();
                if (!tableau.feasible) return false;
                if (tableau.isIntegral()) break;
                removeSlackCuts(tableau, firstCutRow);
                const totalGain = tableau.evaluation - rootEvaluation;
                const roundGain = tableau.evaluation - before;
                const minGain = Math.max(
                    totalGain * 0.01,
                    1e-5 * Math.max(1, Math.abs(tableau.evaluation))
                );
                if (roundGain <= minGain) {
                    if (++stalled >= 2) break;
                } else {
                    stalled = 0;
                }
            }
            return true;
        };

        const addRootCuts = (): void => {
            const firstCutRow = tableau.height;
            const rootEvaluation = tableau.evaluation;
            const beforeCuts = takeSnapshot();

            // Phase A: for medium/large MIPs (excluding tiny models and huge
            // dense-cost tableaus), run an aged sparse-only cut pool loop first.
            const useSparseLoop =
                originalRows !== null &&
                firstCutRow >= 60 &&
                firstCutRow * tableau.width <= 2_000_000;
            if (useSparseLoop) {
                if (!runSparseCutLoop(firstCutRow, rootEvaluation)) {
                    releaseSnapshot(beforeCuts);
                    return;
                }
                if (tableau.isIntegral()) {
                    releaseSnapshot(beforeCuts);
                    return;
                }
            }

            // Phase B: dense Gomory cuts (+ optional probe for noise-relaxed Gomory cuts).
            const afterSparseRow = tableau.height;
            const afterSparseEval = tableau.evaluation;
            const beforeGomory = afterSparseRow > firstCutRow ? takeSnapshot() : null;
            const isFlatRoot = Math.abs(rootEvaluation) < 1e-9;
            let ranAgedRelaxed = false;
            takeRangeRejections();
            if (isFlatRoot) {
                // Zero/flat-objective MIP (e.g. pure 0-1 feasibility): run aged GMI
                // rounds with noise relaxation to tighten the fractional relaxation
                // even though the objective bound cannot rise above 0.
                ranAgedRelaxed = true;
                if (
                    !runCutRounds(
                        afterSparseRow,
                        true,
                        10,
                        true,
                        !useSparseLoop,
                        3,
                        32,
                        ROOT_CUT_MIN_GAIN
                    )
                ) {
                    if (beforeGomory !== null) releaseSnapshot(beforeGomory);
                    releaseSnapshot(beforeCuts);
                    return;
                }
            } else {
                if (!runCutRounds(afterSparseRow, false, ROOT_CUT_ROUNDS, false, !useSparseLoop)) {
                    if (beforeGomory !== null) releaseSnapshot(beforeGomory);
                    releaseSnapshot(beforeCuts);
                    return;
                }
                // Adaptive extension: if the initial 3 rounds closed substantial
                // relative bound (> 10%), continue aged GMI rounds while each
                // round still improves the bound by >= 0.05% (e.g. p0548), keeping
                // slack cuts aged out so fast instances (bell5, p0282) stay lean.
                const initialGain = tableau.evaluation - afterSparseEval;
                if (
                    useSparseLoop &&
                    !tableau.isIntegral() &&
                    initialGain >= 0.1 * Math.max(1, Math.abs(afterSparseEval))
                ) {
                    ranAgedRelaxed = true;
                    removeSlackCuts(tableau, afterSparseRow);
                    if (
                        !runCutRounds(
                            afterSparseRow,
                            true,
                            16,
                            true,
                            false,
                            3,
                            120,
                            ROOT_CUT_MIN_GAIN
                        )
                    ) {
                        if (beforeGomory !== null) releaseSnapshot(beforeGomory);
                        releaseSnapshot(beforeCuts);
                        return;
                    }
                }
            }
            const lostMostCuts =
                !ranAgedRelaxed && takeRangeRejections() > tableau.height - afterSparseRow;
            if ((lostMostCuts || aggressiveRootCuts) && !tableau.isIntegral()) {
                const plain = takeSnapshot();
                const plainEvaluation = tableau.evaluation;
                const plainHeight = tableau.height;
                const plainPivots = tableau.pivotCount;
                tableau.loadSnapshot(beforeGomory ?? beforeCuts);
                tableau.feasible = true;
                tableau.evaluation = afterSparseEval;
                const feasible = runCutRounds(
                    afterSparseRow,
                    true,
                    PROBE_ROUNDS,
                    aggressiveRootCuts || lostMostCuts,
                    !useSparseLoop
                );
                const relaxedImproved =
                    feasible &&
                    (tableau.isIntegral() ||
                        aggressiveRootCuts ||
                        (lostMostCuts &&
                            (tableau.evaluation >
                                plainEvaluation + 1e-5 * Math.max(1, Math.abs(plainEvaluation)) ||
                                (tableau.height < plainHeight &&
                                    tableau.evaluation >=
                                        plainEvaluation -
                                            0.01 * Math.max(1, Math.abs(plainEvaluation))))));
                if (!feasible || relaxedImproved) {
                    if (feasible && !tableau.isIntegral()) {
                        removeSlackCuts(tableau, firstCutRow);
                    }
                    releaseSnapshot(plain);
                    if (beforeGomory !== null) releaseSnapshot(beforeGomory);
                    releaseSnapshot(beforeCuts);
                    return;
                }
                tableau.loadSnapshot(plain);
                tableau.feasible = true;
                tableau.evaluation = plainEvaluation;
                tableau.pivotCount = plainPivots;
                releaseSnapshot(plain);
            }
            if (beforeGomory !== null) releaseSnapshot(beforeGomory);
            const roundedUp = (bound: number): number => {
                const slack = 1e-6 * Math.max(1, Math.abs(bound));
                return Math.ceil((bound - slack) / objectiveStep) * objectiveStep;
            };
            if (
                objectiveIsIntegral &&
                !isFlatRoot &&
                roundedUp(tableau.evaluation) <= roundedUp(rootEvaluation)
            ) {
                tableau.loadSnapshot(beforeCuts);
                tableau.feasible = true;
                tableau.evaluation = rootEvaluation;
            } else {
                removeSlackCuts(tableau, firstCutRow);
            }
            releaseSnapshot(beforeCuts);
        };

        const toWorkNode = (b: Branch): WorkNode => ({
            relaxedEvaluation: b.relaxedEvaluation,
            cuts: b.cuts,
            lastCut: b.lastCut,
            branchFractionality: b.branchFractionality,
        });

        const syncSharedBest = (): void => {
            if (isWorkerParallel && parallelCtx?.readSharedBest) {
                const sharedBest = parallelCtx.readSharedBest();
                if (sharedBest < bestEvaluation) {
                    bestEvaluation = sharedBest;
                }
            }
        };

        const donateOpenNodes = (): void => {
            const idleCount = parallelCtx?.getIdleWorkers ? parallelCtx.getIdleWorkers() : 0;
            if (idleCount <= 0) return;
            const maxDonate =
                diveBranch !== null
                    ? Math.min(Math.ceil(liveOpen / 2), idleCount)
                    : liveOpen >= 2
                      ? Math.min(Math.floor(liveOpen / 2), idleCount)
                      : 0;
            if (maxDonate <= 0) return;
            const donated: WorkNode[] = [];
            while (donated.length < maxDonate && (diveBranch !== null || liveOpen > 1)) {
                const candidate = nextFromHeap();
                if (candidate === undefined) {
                    liveOpen = 0;
                    break;
                }
                candidate.done = true;
                liveOpen--;
                if (candidate.parentSnapshot) {
                    snapshotBytes -= candidate.parentSnapshot.matrix.byteLength;
                    releaseSnapshot(candidate.parentSnapshot);
                    candidate.parentSnapshot = null;
                }
                if (!cannotImprove(candidate.relaxedEvaluation)) {
                    donated.push(toWorkNode(candidate));
                }
            }
            nodesSinceSplit = 0;
            if (donated.length > 0 && parallelCtx?.onDonate) {
                parallelCtx.onDonate(donated);
            }
        };

        const yieldAllOpenNodes = (): void => {
            const donated: WorkNode[] = [];
            if (diveBranch !== null && !cannotImprove(diveBranch.relaxedEvaluation)) {
                donated.push(toWorkNode(diveBranch));
            }
            diveBranch = null;
            diveCut = null;
            let candidate = nextFromHeap();
            while (candidate !== undefined) {
                candidate.done = true;
                liveOpen--;
                if (candidate.parentSnapshot) {
                    snapshotBytes -= candidate.parentSnapshot.matrix.byteLength;
                    releaseSnapshot(candidate.parentSnapshot);
                    candidate.parentSnapshot = null;
                }
                if (!cannotImprove(candidate.relaxedEvaluation)) {
                    donated.push(toWorkNode(candidate));
                }
                candidate = nextFromHeap();
            }
            recentSiblings.length = 0;
            liveOpen = 0;
            if (donated.length > 0 && parallelCtx?.onDonate) {
                parallelCtx.onDonate(donated);
            }
        };

        let ranFallbackPump = false;
        const recordIncumbentValues = (): void => {
            const integerVariables = tableau.model.integerVariables;
            if (incumbentValues === null || incumbentValues.length <= tableau.lastElementIndex) {
                incumbentValues = new Float64Array(tableau.lastElementIndex + 1);
            }
            for (let i = 0; i < integerVariables.length; i++) {
                const index = integerVariables[i].index;
                incumbentValues[index] = Math.round(actualValue(tableau, index));
            }
        };
        const installHeuristicHit = (hit: HeuristicResult): void => {
            const prevBest = bestSnapshot;
            bestSnapshot = hit.snapshot;
            if (prevBest !== null) releaseSnapshot(prevBest);
            bestEvaluation = hit.evaluation;
            tableau.__isIntegral = true;
            tableau.loadSnapshot(hit.snapshot);
            recordIncumbentValues();
            if (isWorkerParallel && parallelCtx?.onIncumbent) {
                parallelCtx.onIncumbent(bestEvaluation, bestSnapshot);
            }
        };
        const runRootDive = (nodeEvaluation: number): boolean => {
            if (!strongBranching || nOptionalObjectives > 0 || bestEvaluation < Infinity) {
                return false;
            }
            const h = tableau.height;
            if (h < 60 || h * tableau.width > 600_000) return false;
            const savedPivotCount = tableau.pivotCount;
            const nodeSnap = takeSnapshot();
            const hit = runFractionalDive(tableau, nodeSnap, bestEvaluation, {
                maxSteps: 80,
                maxPivots: 500,
                stepPivotLimit: 50,
                terminalTime: hasTimeout ? terminalTime : 1e99,
            });
            let pruned = false;
            if (hit !== null && hit.evaluation < bestEvaluation) {
                installHeuristicHit(hit);
                if (cannotImprove(nodeEvaluation)) pruned = true;
            }
            tableau.loadSnapshot(nodeSnap);
            releaseSnapshot(nodeSnap);
            tableau.feasible = true;
            tableau.bounded = true;
            tableau.evaluation = nodeEvaluation;
            tableau.pivotCount = savedPivotCount;
            return pruned;
        };
        const runTreeHeuristics = (nodeEvaluation: number): boolean => {
            if (!strongBranching || nOptionalObjectives > 0 || isRootParallel) return false;
            const h = tableau.height;
            const cells = h * tableau.width;
            const wantPump =
                !ranFallbackPump &&
                !isWorkerParallel &&
                bestEvaluation === Infinity &&
                iterations === 80 &&
                h >= 60 &&
                cells <= 500_000 &&
                tableau.savedState !== null;
            const wantRins =
                incumbentValues !== null &&
                bestEvaluation < Infinity &&
                iterations >= 500 &&
                iterations % 500 === 0 &&
                h >= 120 &&
                cells <= 400_000;
            if (!wantPump && !wantRins) return false;

            const savedPivotCount = tableau.pivotCount;
            const nodeSnap = takeSnapshot();
            let pruned = false;

            if (wantPump) {
                ranFallbackPump = true;
                tableau.restore();
                tableau.feasible = true;
                tableau.bounded = true;
                const rootSnap = takeSnapshot();
                const hit = runFeasibilityPump(tableau, rootSnap, bestEvaluation, {
                    maxRounds: 25,
                    maxPivots: 1200,
                    terminalTime: hasTimeout ? terminalTime : 1e99,
                });
                releaseSnapshot(rootSnap);
                if (hit !== null && hit.evaluation < bestEvaluation) {
                    installHeuristicHit(hit);
                    if (cannotImprove(nodeEvaluation)) pruned = true;
                }
            } else if (wantRins) {
                const hit = runRins(tableau, nodeSnap, incumbentValues!, bestEvaluation, {
                    maxNodes: 30,
                    maxPivots: 450,
                    terminalTime: hasTimeout ? terminalTime : 1e99,
                });
                if (hit !== null && hit.evaluation < bestEvaluation) {
                    installHeuristicHit(hit);
                    if (cannotImprove(nodeEvaluation)) pruned = true;
                }
            }

            tableau.loadSnapshot(nodeSnap);
            releaseSnapshot(nodeSnap);
            tableau.feasible = true;
            tableau.bounded = true;
            tableau.evaluation = nodeEvaluation;
            tableau.pivotCount = savedPivotCount;
            return pruned;
        };

        let rootExpandStartTime = 0;
        while (
            (diveBranch !== null || !branches.isEmpty() || recentSiblings.length > 0) &&
            toleranceFlag === true &&
            (!hasTimeout || Date.now() < terminalTime)
        ) {
            if (isWorkerParallel) {
                if (parallelCtx?.shouldStop && parallelCtx.shouldStop()) {
                    parallelCtx.workerStopped = true;
                    break;
                }
                if ((iterations & 3) === 0) {
                    syncSharedBest();
                }
                if (nodesSinceSplit >= 8 && liveOpen > 0) {
                    donateOpenNodes();
                }
                // Cooperative feasibility slicing: on zero/flat-objective MIPs (where
                // every node shares bound 0 and any feasible solution proves optimality),
                // yield after 300 nodes if other unexplored frontier subtrees are waiting
                // so workers sweep the whole frontier instead of stalling in one empty subtree.
                if (
                    bestEvaluation === Infinity &&
                    Math.abs(tableau.bestPossibleEval) < 1e-9 &&
                    iterations >= 300 &&
                    iterations % 300 === 0 &&
                    liveOpen > 0 &&
                    parallelCtx?.getQueuedWork &&
                    parallelCtx.getQueuedWork() > 0
                ) {
                    yieldAllOpenNodes();
                    break;
                }
            } else if (
                isRootParallel &&
                iterations >= 1 &&
                tableau.savedState !== null &&
                tableau.bounded
            ) {
                if (rootExpandStartTime === 0) {
                    rootExpandStartTime = Date.now();
                }
                const totalOpen = liveOpen + (diveBranch !== null ? 1 : 0);
                const targetFrontier = parallelCtx?.targetFrontier ?? 12;
                const maxRootNodes = parallelCtx?.maxRootNodes ?? 24;
                const maxRootExpandMs = parallelCtx?.maxRootExpandMs ?? 120;
                const workerMinOpen = Math.max(2, targetFrontier >> 1);
                const rootTimeExceeded =
                    iterations >= 2 &&
                    totalOpen >= workerMinOpen &&
                    Date.now() - rootExpandStartTime >= maxRootExpandMs;
                if (
                    totalOpen >= targetFrontier ||
                    (iterations >= maxRootNodes && totalOpen >= 2) ||
                    rootTimeExceeded
                ) {
                    const exported: WorkNode[] = [];
                    if (diveBranch !== null && !cannotImprove(diveBranch.relaxedEvaluation)) {
                        exported.push(toWorkNode(diveBranch));
                    }
                    let popped = nextFromHeap();
                    while (popped !== undefined) {
                        popped.done = true;
                        liveOpen--;
                        if (popped.parentSnapshot) {
                            snapshotBytes -= popped.parentSnapshot.matrix.byteLength;
                            releaseSnapshot(popped.parentSnapshot);
                            popped.parentSnapshot = null;
                        }
                        if (!cannotImprove(popped.relaxedEvaluation)) {
                            exported.push(toWorkNode(popped));
                        }
                        popped = nextFromHeap();
                    }
                    diveBranch = null;
                    diveCut = null;
                    recentSiblings.length = 0;
                    liveOpen = 0;
                    if (exported.length >= 2) {
                        parallelCtx!.rootFrontier = exported;
                        parallelCtx!.rootBestEvaluation = bestEvaluation;
                        parallelCtx!.rootBestSnapshot = bestSnapshot;
                        parallelCtx!.rootPaused = true;
                        break;
                    }
                    if (exported.length === 1) {
                        const sole = createBranch(exported[0].relaxedEvaluation, exported[0].cuts);
                        sole.lastCut = exported[0].lastCut;
                        sole.branchFractionality = exported[0].branchFractionality;
                        branches.push(sole);
                        liveOpen = 1;
                    } else {
                        break;
                    }
                }
            }

            if (tableau.model?.isMinimization) {
                acceptableThreshold = tableau.bestPossibleEval * (1 + tolerance);
            } else {
                acceptableThreshold = tableau.bestPossibleEval * (1 - tolerance);
            }

            if (tolerance > 0) {
                if (bestEvaluation < acceptableThreshold) {
                    toleranceFlag = false;
                    if (isWorkerParallel && parallelCtx?.requestStop) {
                        parallelCtx.requestStop();
                        parallelCtx.workerStopped = true;
                    }
                    break;
                }
            }

            let activeBranch: Branch;
            if (diveBranch !== null) {
                activeBranch = diveBranch;
                const pivotsBefore = tableau.pivotCount;
                applyCutInPlace(tableau, diveCut!, isWorkerParallel);
                nodePivotAverage = ema(nodePivotAverage, tableau.pivotCount - pivotsBefore);
                diveBranch = null;
                diveCut = null;
            } else {
                const selected = selectNode();
                if (selected === undefined) break;
                activeBranch = selected;
                activeBranch.done = true;
                liveOpen--;
                const parentSnapshot = activeBranch.parentSnapshot;
                if (parentSnapshot) {
                    snapshotBytes -= parentSnapshot.matrix.byteLength;
                    activeBranch.parentSnapshot = null;
                }
                if (cannotImprove(activeBranch.relaxedEvaluation)) {
                    if (parentSnapshot) releaseSnapshot(parentSnapshot);
                    continue;
                }
                const pivotsBefore = tableau.pivotCount;
                if (parentSnapshot) {
                    tableau.loadSnapshot(parentSnapshot);
                    releaseSnapshot(parentSnapshot);
                    applyCutInPlace(tableau, activeBranch.lastCut!, isWorkerParallel);
                    const cells = tableau.height * tableau.width;
                    // snapshot taken at push + loaded now, then the in-place solve
                    snapshotRouteWork = ema(
                        snapshotRouteWork,
                        2 * COPY_COST * cells + (tableau.pivotCount - pivotsBefore) * cells
                    );
                } else {
                    applyCuts(tableau, activeBranch.cuts, isWorkerParallel);
                    if (activeBranch.cuts.length > 0) {
                        const cells = tableau.height * tableau.width;
                        restoreWorkPerCut = ema(
                            restoreWorkPerCut,
                            (COPY_COST * cells + (tableau.pivotCount - pivotsBefore) * cells) /
                                activeBranch.cuts.length
                        );
                    }
                }
            }

            const cuts = activeBranch.cuts;

            iterations++;
            nodesSinceSplit++;
            if (tableau.feasible === false) {
                continue;
            }
            if (
                iterations === 1 &&
                !isWorkerParallel &&
                strongBranching &&
                hasObjective &&
                !tableau.isIntegral()
            ) {
                addRootCuts();
                // addRootCuts re-solves, so re-read feasibility (TS narrowed it).
                if ((tableau.feasible as boolean) === false) continue;
            }
            if (iterations === 1 && !isWorkerParallel && !tableau.bounded) {
                tableau.branchAndCutIterations = iterations;
                return;
            }

            const evaluation = tableau.evaluation;
            const branchedOn = activeBranch.lastCut;
            if (branchedOn !== undefined && activeBranch.branchFractionality !== undefined) {
                const f = activeBranch.branchFractionality;
                const up = branchedOn.type === "min";
                recordPseudocost(
                    branchedOn.varIndex,
                    up,
                    up ? 1 - f : f,
                    evaluation - activeBranch.relaxedEvaluation
                );
            }
            if (isWorkerParallel) {
                syncSharedBest();
            }
            if (evaluation > bestEvaluation) {
                continue;
            }
            if (objectiveIsIntegral && cannotImprove(evaluation)) {
                continue;
            }

            if (evaluation === bestEvaluation) {
                let isCurrentEvaluationWorse = true;
                for (let o = 0; o < nOptionalObjectives; o += 1) {
                    const currentCost = optionalObjectives[o].reducedCosts[0];
                    const bestCost = bestOptionalObjectivesEvaluations[o];
                    if (currentCost > bestCost) {
                        break;
                    } else if (currentCost < bestCost) {
                        isCurrentEvaluationWorse = false;
                        break;
                    }
                }

                if (isCurrentEvaluationWorse) {
                    continue;
                }
            }

            if (tableau.isIntegral() === true) {
                tableau.__isIntegral = true;

                if (iterations === 1 && !isWorkerParallel) {
                    tableau.branchAndCutIterations = iterations;
                    return;
                }
                bestBranch = activeBranch;
                // Keep the incumbent's tableau: re-solving its cuts from the
                // root can stop at another optimal vertex that is not integral.
                const prevBest = bestSnapshot;
                bestSnapshot = takeSnapshot();
                if (prevBest !== null) releaseSnapshot(prevBest);
                bestEvaluation = evaluation;
                if (isWorkerParallel && parallelCtx?.onIncumbent) {
                    parallelCtx.onIncumbent(bestEvaluation, bestSnapshot);
                }
                if (guidedDive || strongBranching) {
                    recordIncumbentValues();
                }
                for (let oCopy = 0; oCopy < nOptionalObjectives; oCopy += 1) {
                    bestOptionalObjectivesEvaluations[oCopy] =
                        optionalObjectives[oCopy].reducedCosts[0];
                }

                if (tableau.model?.keep_solutions) {
                    const nowSolution = tableau.model.tableau.getSolution();
                    const store = nowSolution.generateSolutionSet();
                    store.result = nowSolution.evaluation;

                    if (!tableau.model.solutions) {
                        tableau.model.solutions = [];
                    }

                    tableau.model.solutions.push(store);
                }
            } else {
                if (iterations === 1 && !isWorkerParallel) {
                    tableau.save();
                    if (runRootDive(evaluation)) {
                        continue;
                    }
                } else if (runTreeHeuristics(evaluation)) {
                    continue;
                }

                if (strongBranching && bestEvaluation < Infinity) {
                    fixByReducedCost(evaluation);
                }
                const choice = selectBranchVariable(evaluation);
                if (choice === null) {
                    // Strong branching proved both children of every
                    // candidate's best split infeasible: prune this node.
                    continue;
                }
                const varIndex = choice.varIndex;
                const varValue = choice.value;

                const cutsHigh: BranchCut[] = [];
                const cutsLow: BranchCut[] = [];

                const nCuts = cuts.length;
                for (let c = 0; c < nCuts; c += 1) {
                    const cut = cuts[c];
                    if (cut.varIndex === varIndex) {
                        if (cut.type === "min") {
                            cutsLow.push(cut);
                        } else {
                            cutsHigh.push(cut);
                        }
                    } else {
                        cutsHigh.push(cut);
                        cutsLow.push(cut);
                    }
                }

                const cutHigh = createCut("min", varIndex, Math.ceil(varValue));
                cutsHigh.push(cutHigh);

                const cutLow = createCut("max", varIndex, Math.floor(varValue));
                cutsLow.push(cutLow);

                const branchHigh = createBranch(evaluation, cutsHigh);
                branchHigh.lastCut = cutHigh;
                branchHigh.branchFractionality = varValue - Math.floor(varValue);
                const branchLow = createBranch(evaluation, cutsLow);
                branchLow.lastCut = cutLow;
                branchLow.branchFractionality = branchHigh.branchFractionality;

                // Dive toward the nearer integer; queue the sibling.
                let sibling: Branch;
                if (chosenDownInfeasible || chosenUpInfeasible) {
                    if (recycledNodeSnapshot !== null) {
                        releaseSnapshot(recycledNodeSnapshot);
                        recycledNodeSnapshot = null;
                    }
                    // Strong branching already proved the other child
                    // infeasible: create only the feasible one.
                    diveBranch = chosenDownInfeasible ? branchHigh : branchLow;
                    diveCut = chosenDownInfeasible ? cutHigh : cutLow;
                    continue;
                }
                if (isRootParallel) {
                    // Best-first balanced expansion during the tiny root split phase
                    // so every worker receives a shallow, evenly sized subtree.
                    if (useSnapshots && snapshotBytes < SNAPSHOT_BUDGET_BYTES) {
                        const snapLow =
                            recycledNodeSnapshot !== null ? recycledNodeSnapshot : takeSnapshot();
                        recycledNodeSnapshot = null;
                        const snapHigh = takeSnapshot();
                        snapshotBytes += snapLow.matrix.byteLength + snapHigh.matrix.byteLength;
                        branchLow.parentSnapshot = snapLow;
                        branchHigh.parentSnapshot = snapHigh;
                    } else if (recycledNodeSnapshot !== null) {
                        releaseSnapshot(recycledNodeSnapshot);
                        recycledNodeSnapshot = null;
                    }
                    branches.push(branchLow);
                    branches.push(branchHigh);
                    liveOpen += 2;
                    continue;
                }
                // Guided diving: with an incumbent, dive toward its value of the
                // branching variable; otherwise toward the nearer integer.
                const diveUp =
                    guidedDive && incumbentValues !== null && varIndex < incumbentValues.length
                        ? incumbentValues[varIndex] > varValue
                        : varValue - Math.floor(varValue) >= 0.5;
                if (diveUp) {
                    diveBranch = branchHigh;
                    diveCut = cutHigh;
                    sibling = branchLow;
                } else {
                    diveBranch = branchLow;
                    diveCut = cutLow;
                    sibling = branchHigh;
                }
                if (
                    useSnapshots &&
                    snapshotBytes < SNAPSHOT_BUDGET_BYTES &&
                    shouldSnapshot(sibling.cuts.length)
                ) {
                    const parentSnapshot =
                        recycledNodeSnapshot !== null ? recycledNodeSnapshot : takeSnapshot();
                    recycledNodeSnapshot = null;
                    snapshotBytes += parentSnapshot.matrix.byteLength;
                    sibling.parentSnapshot = parentSnapshot;
                } else if (recycledNodeSnapshot !== null) {
                    releaseSnapshot(recycledNodeSnapshot);
                    recycledNodeSnapshot = null;
                }
                branches.push(sibling);
                recentSiblings.push(sibling);
                liveOpen++;
            }
        }

        if (isWorkerParallel && parallelCtx) {
            parallelCtx.strongPivots = strongPivots;
        }

        if (
            isWorkerParallel &&
            hasTimeout &&
            Date.now() >= terminalTime &&
            parallelCtx?.requestStop
        ) {
            parallelCtx.requestStop();
            parallelCtx.workerStopped = true;
        }

        if (!isWorkerParallel && !(isRootParallel && parallelCtx?.rootPaused)) {
            if (bestSnapshot !== null) {
                tableau.loadSnapshot(bestSnapshot);
                tableau.feasible = true;
                tableau.evaluation = bestEvaluation;
            } else if (bestBranch !== null) {
                applyCuts(tableau, bestBranch.cuts);
            }
        }
        tableau.branchAndCutIterations = iterations;
    };

    return { applyCuts, branchAndCut };
}
