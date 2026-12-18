/**
 * @file src/tableau/heuristics.ts
 * @description Primal heuristics for mixed-integer programming
 *
 * Implements three complementary LP-based primal heuristics operating directly
 * on the column-bounded dense Tableau (100% deterministic, zero dependencies):
 *
 * 1. Objective Feasibility Pump (Fischetti–Glover–Lodi 2005; Achterberg–Berthold 2007):
 *    Alternates between rounding integer variables to an integral target x~ and
 *    solving a warm-started primal-feasible LP minimizing a convex blend of L1
 *    distance to x~ and the original objective. Uses deterministic hash-based
 *    cycle detection and perturbation. Especially effective on feasibility and
 *    flat-objective 0-1 MIPs (e.g. MIPLIB enigma) and hard-to-find incumbents.
 *
 * 2. Fractional Diving:
 *    Iteratively fixes the most nearly-integral fractional integer variable to
 *    its nearest integer and re-optimizes via bounded dual simplex. Fast (<2ms)
 *    incumbent finder for general MIPs.
 *
 * 3. RINS (Relaxation Induced Neighborhood Search, Danna–Rothberg–Le Pape 2005):
 *    Fixes integer variables where the current node LP agrees with the incumbent
 *    and runs a tiny bounded sub-B&B search on the remaining free integers to
 *    polish the incumbent toward optimality.
 */
import type Tableau from "./tableau";
import type { NodeSnapshot } from "./backup";
import { actualValue, lowerBoundOf, setVariableBounds, toActual, upperBoundOf } from "./bounds";

export interface HeuristicResult {
    evaluation: number;
    snapshot: NodeSnapshot;
}

interface FeasibilityPumpOptions {
    /** Maximum number of pump LP rounds. */
    maxRounds?: number;
    /** Deterministic pivot budget across the entire pump call. */
    maxPivots?: number;
    /** Initial weight on the original objective in [0, 1]. */
    initialAlpha?: number;
    /** Optional wall-clock deadline (only used when model.timeout is set). */
    terminalTime?: number;
}

interface DivingOptions {
    /** Maximum variable fixings per dive. */
    maxSteps?: number;
    /** Deterministic pivot budget for the dive. */
    maxPivots?: number;
    /** Per-step dual simplex iteration cap. */
    stepPivotLimit?: number;
    /** Optional wall-clock deadline (only used when model.timeout is set). */
    terminalTime?: number;
}

interface RinsOptions {
    /** Maximum sub-B&B nodes to explore. */
    maxNodes?: number;
    /** Deterministic pivot budget across the RINS sub-search. */
    maxPivots?: number;
    /** Minimum fraction of integer variables agreeing with incumbent to trigger RINS. */
    minAgreeFraction?: number;
    /** Optional wall-clock deadline (only used when model.timeout is set). */
    terminalTime?: number;
}

const EPS = 1e-6;

/** Deterministic 32-bit LCG step for cycle-breaking perturbations. */
function nextRand(state: number): number {
    return (Math.imul(state, 1664525) + 1013904223) | 0;
}

/**
 * Verify a candidate integer assignment `rounded` by fixing all integer variables
 * on `baseSnapshot` and solving the remaining continuous LP to exact optimality.
 * Returns a clean, verified incumbent snapshot if feasible and strictly improving.
 */
function verifyAndPolish(
    tableau: Tableau,
    baseSnapshot: NodeSnapshot,
    intIndices: Int32Array,
    rounded: Float64Array,
    bestEvaluation: number
): HeuristicResult | null {
    tableau.loadSnapshot(baseSnapshot);
    for (let i = 0; i < intIndices.length; i++) {
        const v = intIndices[i];
        const val = rounded[i];
        if (!setVariableBounds(tableau, v, val, val)) {
            return null;
        }
    }
    const prevLimit = tableau.dualIterationLimit;
    tableau.dualIterationLimit = Math.max(200, tableau.height * 2);
    tableau.simplex();
    tableau.dualIterationLimit = prevLimit;
    if (tableau.iterationLimited || !tableau.feasible || !tableau.bounded) {
        return null;
    }
    if (tableau.evaluation >= bestEvaluation - 1e-9) {
        return null;
    }
    if (!tableau.isIntegral()) {
        return null;
    }
    return {
        evaluation: tableau.evaluation,
        snapshot: tableau.snapshot(),
    };
}

/**
 * Install a linear objective to MAXIMIZE `sum_v w_v * s_v` into row 0 of `tableau`
 * relative to the current basis. Because the current basis is primal feasible,
 * calling `tableau.phase2()` immediately optimizes the new objective.
 *
 * `weights` is indexed by `varIndex` (length `<= tableau.nVars`); entries hold
 * the coefficient on the stored variable `s_v` in the maximization objective.
 */
function installStoredObjective(tableau: Tableau, weights: Float64Array): void {
    const matrix = tableau.matrix;
    const width = tableau.width;
    const colByVarIndex = tableau.colByVarIndex;
    const rowByVarIndex = tableau.rowByVarIndex;

    for (let c = 0; c < width; c++) {
        matrix[c] = 0;
    }

    const limit = weights.length;
    for (let v = 0; v < limit; v++) {
        const w = weights[v];
        if (w === 0) continue;
        const col = colByVarIndex[v];
        if (col !== -1 && col !== undefined) {
            matrix[col] += w;
        } else {
            const row = rowByVarIndex[v];
            if (row !== -1 && row !== undefined) {
                const rowOffset = row * width;
                for (let c = 0; c < width; c++) {
                    matrix[c] -= w * matrix[rowOffset + c];
                }
            }
        }
    }
}

/** Compute a deterministic 64-bit-like string fingerprint of an integer vector. */
function hashRounded(rounded: Float64Array): string {
    let h1 = 0x811c9dc5 | 0;
    let h2 = 0x9e3779b9 | 0;
    for (let i = 0; i < rounded.length; i++) {
        const v = Math.round(rounded[i]) | 0;
        h1 = Math.imul(h1 ^ v, 0x01000193);
        h2 = Math.imul(h2 ^ (v + i), 0x85ebca6b);
    }
    return `${h1}:${h2}`;
}

/**
 * Run the Objective Feasibility Pump from the optimal LP state in `startSnapshot`.
 *
 * Leaves `tableau` in an arbitrary state — callers must restore `startSnapshot`
 * (or load the returned incumbent snapshot) afterwards.
 */
export function runFeasibilityPump(
    tableau: Tableau,
    startSnapshot: NodeSnapshot,
    bestEvaluation: number,
    options: FeasibilityPumpOptions = {}
): HeuristicResult | null {
    const model = tableau.model;
    if (!model) return null;
    const intVars = model.integerVariables;
    const nInt = intVars.length;
    if (nInt === 0) return null;

    const maxRounds = options.maxRounds ?? 30;
    const maxPivots = options.maxPivots ?? 1200;
    const terminalTime = options.terminalTime ?? 1e99;
    let alpha = options.initialAlpha ?? (bestEvaluation < Infinity ? 0.15 : 0.05);

    const intIndices = new Int32Array(nInt);
    const intLb = new Float64Array(nInt);
    const intUb = new Float64Array(nInt);
    const rounded = new Float64Array(nInt);
    const curVal = new Float64Array(nInt);
    const frac = new Float64Array(nInt);

    // Load starting LP solution.
    tableau.loadSnapshot(startSnapshot);
    let anyFractional = false;
    for (let i = 0; i < nInt; i++) {
        const v = intVars[i].index;
        intIndices[i] = v;
        const lb = Math.ceil(lowerBoundOf(tableau, v) - 1e-9);
        const ub = upperBoundOf(tableau, v);
        intLb[i] = lb;
        intUb[i] = ub === Infinity ? Infinity : Math.floor(ub + 1e-9);
        const x = actualValue(tableau, v);
        curVal[i] = x;
        const r = Math.min(intUb[i], Math.max(lb, Math.round(x)));
        rounded[i] = r;
        const f = Math.abs(x - r);
        frac[i] = f;
        if (f > tableau.precision) anyFractional = true;
    }
    if (!anyFractional) return null;

    // Precompute normalized original objective weights on x-space (maximization form).
    const modelVars = model.variables;
    const objSign = model.isMinimization ? -1 : 1;
    let objNormSq = 0;
    for (let i = 0; i < modelVars.length; i++) {
        const c = modelVars[i].cost;
        if (c !== 0) objNormSq += c * c;
    }
    const objNorm = objNormSq > 0 ? Math.sqrt(objNormSq) : 0;
    if (objNorm === 0) alpha = 0;

    // Quick check: maybe the direct rounding of the LP optimum is already feasible!
    const directHit = verifyAndPolish(tableau, startSnapshot, intIndices, rounded, bestEvaluation);
    if (directHit !== null) return directHit;

    // Reload startSnapshot to begin pump LP iterations from the primal-feasible basis.
    tableau.loadSnapshot(startSnapshot);
    tableau.feasible = true;
    tableau.bounded = true;
    const weights = new Float64Array(Math.max(tableau.nVars, tableau.lastElementIndex + 1));
    const seen = new Set<string>();
    const order = new Int32Array(nInt);
    for (let i = 0; i < nInt; i++) order[i] = i;

    const startPivots = tableau.pivotCount;
    let rngState = 0x12345678;
    let perturbCount = 0;

    for (let round = 0; round < maxRounds; round++) {
        if (tableau.pivotCount - startPivots >= maxPivots) break;
        if (terminalTime < 1e90 && Date.now() >= terminalTime) break;

        // Cycle detection on rounded integer vector x~.
        let key = hashRounded(rounded);
        if (seen.has(key)) {
            perturbCount++;
            // Sort integer indices by descending distance |x - x~| so we flip the most uncertain ones.
            const candidates: number[] = [];
            for (let i = 0; i < nInt; i++) {
                if (intUb[i] - intLb[i] >= 1) candidates.push(i);
            }
            candidates.sort((a, b) => frac[b] - frac[a] || a - b);

            const flipTarget = Math.min(candidates.length, Math.max(3, 5 + (perturbCount % 12)));
            let flipped = 0;
            for (let k = 0; k < candidates.length && flipped < flipTarget; k++) {
                const i = candidates[k];
                if (frac[i] > 1e-4 || perturbCount >= 2) {
                    const lb = intLb[i];
                    const ub = intUb[i];
                    if (ub - lb === 1) {
                        rounded[i] = rounded[i] === lb ? ub : lb;
                        flipped++;
                    } else if (ub < Infinity) {
                        const dir = curVal[i] >= rounded[i] ? 1 : -1;
                        const next = rounded[i] + dir;
                        if (next >= lb && next <= ub) {
                            rounded[i] = next;
                            flipped++;
                        } else if (rounded[i] - dir >= lb && rounded[i] - dir <= ub) {
                            rounded[i] -= dir;
                            flipped++;
                        }
                    }
                }
            }
            key = hashRounded(rounded);
            // If still repeating, apply a stronger deterministic perturbation.
            if (seen.has(key) && candidates.length > 0) {
                const count = Math.min(candidates.length, Math.max(6, candidates.length >> 2));
                for (let k = 0; k < count; k++) {
                    rngState = nextRand(rngState);
                    const pick = candidates[Math.abs(rngState) % candidates.length];
                    const lb = intLb[pick];
                    const ub = intUb[pick];
                    if (ub - lb === 1) {
                        rounded[pick] = rounded[pick] === lb ? ub : lb;
                    } else if (ub < Infinity) {
                        rounded[pick] = rounded[pick] === lb ? lb + 1 : rounded[pick] - 1;
                    }
                }
                key = hashRounded(rounded);
            }
        }
        seen.add(key);

        // Build L1 distance objective (plus decayed original objective blend) in stored-variable space.
        weights.fill(0);
        let distNormSq = 0;
        for (let i = 0; i < nInt; i++) {
            const v = intIndices[i];
            const lb = intLb[i];
            const ub = intUb[i];
            const r = rounded[i];
            let d = 0; // coefficient on x_v in MINIMIZATION of L1 distance
            if (r <= lb + 0.5 && ub - lb === 1) {
                d = 1; // minimize x_v
            } else if (r >= ub - 0.5 && ub - lb === 1) {
                d = -1; // minimize (1 - x_v)
            } else if (r <= lb) {
                d = 1;
            } else if (ub < Infinity && r >= ub) {
                d = -1;
            } else if (curVal[i] > r) {
                d = 1;
            } else if (ub < Infinity) {
                d = -1;
            } else {
                d = 1;
            }
            if (d !== 0) {
                const sign = tableau.boundSign[v] ?? 1;
                // Minimize d * x_v  <=>  maximize (-d * sign) * s_v
                weights[v] += -d * sign;
                distNormSq += d * d;
            }
        }

        if (alpha > 1e-3 && objNorm > 0 && distNormSq > 0) {
            const distNorm = Math.sqrt(distNormSq);
            const scaleDist = 1 - alpha;
            const scaleObj = (alpha * distNorm) / objNorm;
            for (let v = 0; v < weights.length; v++) {
                if (weights[v] !== 0) weights[v] *= scaleDist;
            }
            for (let i = 0; i < modelVars.length; i++) {
                const mv = modelVars[i];
                if (mv.cost === 0) continue;
                const v = mv.index;
                const sign = tableau.boundSign[v] ?? 1;
                weights[v] += scaleObj * objSign * mv.cost * sign;
            }
        }
        alpha *= 0.85;

        // Install objective and optimize from the current primal-feasible basis.
        installStoredObjective(tableau, weights);
        tableau.feasible = true;
        tableau.bounded = true;
        tableau.phase2();
        if (!tableau.bounded || !tableau.feasible) {
            break;
        }

        // Read new LP point and check integrality.
        let sumFrac = 0;
        let maxFrac = 0;
        for (let i = 0; i < nInt; i++) {
            const v = intIndices[i];
            const x = actualValue(tableau, v);
            curVal[i] = x;
            const r = Math.min(intUb[i], Math.max(intLb[i], Math.round(x)));
            rounded[i] = r;
            const f = Math.abs(x - r);
            frac[i] = f;
            sumFrac += f;
            if (f > maxFrac) maxFrac = f;
        }

        if (maxFrac <= tableau.precision) {
            // Exact integral feasible point found! Polish & verify against original objective.
            const hit = verifyAndPolish(
                tableau,
                startSnapshot,
                intIndices,
                rounded,
                bestEvaluation
            );
            if (hit !== null) return hit;
            // Already feasible but didn't beat incumbent; reload and keep pumping with higher obj weight.
            tableau.loadSnapshot(startSnapshot);
            tableau.feasible = true;
            tableau.bounded = true;
            alpha = Math.min(0.4, alpha + 0.15);
            continue;
        }

        // If very close to integral, test whether direct rounding is feasible.
        if (sumFrac < 0.75) {
            const savedPumpSnap = tableau.snapshot();
            const hit = verifyAndPolish(
                tableau,
                startSnapshot,
                intIndices,
                rounded,
                bestEvaluation
            );
            if (hit !== null) return hit;
            tableau.loadSnapshot(savedPumpSnap);
            tableau.feasible = true;
            tableau.bounded = true;
        }
    }

    return null;
}

/**
 * Fast LP-based fractional diving heuristic: repeatedly fix the fractional
 * integer variable closest to an integer and re-solve with bounded dual simplex.
 */
export function runFractionalDive(
    tableau: Tableau,
    startSnapshot: NodeSnapshot,
    bestEvaluation: number,
    options: DivingOptions = {}
): HeuristicResult | null {
    const model = tableau.model;
    if (!model) return null;
    const intVars = model.integerVariables;
    const nInt = intVars.length;
    if (nInt === 0) return null;

    const maxSteps = options.maxSteps ?? Math.min(nInt, 60);
    const maxPivots = options.maxPivots ?? 400;
    const stepPivotLimit = options.stepPivotLimit ?? 40;
    const terminalTime = options.terminalTime ?? 1e99;

    tableau.loadSnapshot(startSnapshot);
    const startPivots = tableau.pivotCount;
    const prevLimit = tableau.dualIterationLimit;
    const precision = tableau.precision;
    let backtracks = 0;
    const maxBacktracks = 8;

    try {
        for (let step = 0; step < maxSteps; step++) {
            if (tableau.pivotCount - startPivots >= maxPivots) return null;
            if (terminalTime < 1e90 && Date.now() >= terminalTime) return null;

            // Find the fractional integer variable closest to an integer value.
            let bestVar = -1;
            let bestTarget = 0;
            let bestAlt = 0;
            let bestDist = Infinity;
            let nFrac = 0;

            const matrix = tableau.matrix;
            const width = tableau.width;
            const rowByVarIndex = tableau.rowByVarIndex;

            for (let i = 0; i < nInt; i++) {
                const v = intVars[i].index;
                const row = rowByVarIndex[v];
                if (row === -1) continue;
                const val = toActual(tableau, v, matrix[row * width]);
                const f = val - Math.floor(val);
                if (f <= precision || f >= 1 - precision) continue;
                nFrac++;
                const dist = f <= 0.5 ? f : 1 - f;
                if (dist < bestDist) {
                    bestDist = dist;
                    bestVar = v;
                    bestTarget = f <= 0.5 ? Math.floor(val) : Math.ceil(val);
                    bestAlt = f <= 0.5 ? Math.ceil(val) : Math.floor(val);
                }
            }

            if (nFrac === 0) {
                if (tableau.feasible && tableau.evaluation < bestEvaluation - 1e-9) {
                    return {
                        evaluation: tableau.evaluation,
                        snapshot: tableau.snapshot(),
                    };
                }
                return null;
            }

            const prevLb = lowerBoundOf(tableau, bestVar);
            const prevUb = upperBoundOf(tableau, bestVar);
            const stepSnap = backtracks < maxBacktracks ? tableau.snapshot() : null;
            const ok = setVariableBounds(tableau, bestVar, bestTarget, bestTarget);
            let stepOk = false;
            if (ok) {
                tableau.dualIterationLimit = stepPivotLimit;
                tableau.simplex();
                tableau.dualIterationLimit = 0;
                stepOk =
                    !tableau.iterationLimited &&
                    tableau.feasible &&
                    tableau.evaluation < bestEvaluation - 1e-9;
            }

            if (!stepOk) {
                if (stepSnap === null || bestAlt < prevLb - EPS || bestAlt > prevUb + EPS) {
                    return null;
                }
                backtracks++;
                tableau.loadSnapshot(stepSnap);
                tableau.feasible = true;
                tableau.bounded = true;
                if (!setVariableBounds(tableau, bestVar, bestAlt, bestAlt)) {
                    return null;
                }
                tableau.dualIterationLimit = stepPivotLimit;
                tableau.simplex();
                tableau.dualIterationLimit = 0;
                if (
                    tableau.iterationLimited ||
                    !tableau.feasible ||
                    tableau.evaluation >= bestEvaluation - 1e-9
                ) {
                    return null;
                }
            }
        }
    } finally {
        tableau.dualIterationLimit = prevLimit;
    }

    return null;
}

/**
 * RINS (Relaxation Induced Neighborhood Search): fix integer variables that
 * agree between the current LP solution and the incumbent, then explore a tiny
 * bounded sub-B&B tree to polish the incumbent.
 */
export function runRins(
    tableau: Tableau,
    startSnapshot: NodeSnapshot,
    incumbentValues: Float64Array,
    bestEvaluation: number,
    options: RinsOptions = {}
): HeuristicResult | null {
    const model = tableau.model;
    if (!model) return null;
    const intVars = model.integerVariables;
    const nInt = intVars.length;
    if (nInt < 4) return null;

    const maxNodes = options.maxNodes ?? 40;
    const maxPivots = options.maxPivots ?? 600;
    const minAgreeFraction = options.minAgreeFraction ?? 0.25;
    const terminalTime = options.terminalTime ?? 1e99;

    tableau.loadSnapshot(startSnapshot);
    const precision = tableau.precision;

    // Identify variables agreeing with the incumbent vs free fractional variables.
    const agreeVars: number[] = [];
    const agreeVals: number[] = [];
    let nFractional = 0;
    for (let i = 0; i < nInt; i++) {
        const v = intVars[i].index;
        if (v >= incumbentValues.length) continue;
        const lpVal = actualValue(tableau, v);
        const incVal = incumbentValues[v];
        const f = lpVal - Math.floor(lpVal);
        if (f > precision && f < 1 - precision) {
            nFractional++;
        } else if (Math.abs(lpVal - incVal) < 1e-5) {
            agreeVars.push(v);
            agreeVals.push(incVal);
        }
    }

    if (nFractional === 0 || agreeVars.length < nInt * minAgreeFraction) {
        return null;
    }

    // Apply agreed fixings.
    for (let i = 0; i < agreeVars.length; i++) {
        if (!setVariableBounds(tableau, agreeVars[i], agreeVals[i], agreeVals[i])) {
            return null;
        }
    }

    const startPivots = tableau.pivotCount;
    const prevLimit = tableau.dualIterationLimit;
    let bestResult: HeuristicResult | null = null;
    let localBest = bestEvaluation;

    interface SubNode {
        snap: NodeSnapshot;
        varIndex: number;
        isMin: boolean;
        bound: number;
        parentEval: number;
    }

    const stack: SubNode[] = [];
    let nodes = 0;

    try {
        tableau.dualIterationLimit = 100;
        tableau.simplex();
        tableau.dualIterationLimit = 0;
        if (
            tableau.iterationLimited ||
            !tableau.feasible ||
            tableau.evaluation >= localBest - 1e-9
        ) {
            return null;
        }

        const evaluateCurrent = (): void => {
            if (!tableau.feasible || tableau.evaluation >= localBest - 1e-9) return;

            // Find most-fractional remaining integer variable.
            let pickVar = -1;
            let pickVal = 0;
            let bestScore = -1;
            const matrix = tableau.matrix;
            const width = tableau.width;
            const rowByVarIndex = tableau.rowByVarIndex;
            for (let i = 0; i < nInt; i++) {
                const v = intVars[i].index;
                const row = rowByVarIndex[v];
                if (row === -1) continue;
                const val = toActual(tableau, v, matrix[row * width]);
                const f = val - Math.floor(val);
                if (f <= precision || f >= 1 - precision) continue;
                const score = Math.min(f, 1 - f);
                if (score > bestScore) {
                    bestScore = score;
                    pickVar = v;
                    pickVal = val;
                }
            }

            if (pickVar === -1) {
                // Integral improving solution found!
                localBest = tableau.evaluation;
                bestResult = {
                    evaluation: localBest,
                    snapshot: tableau.snapshot(),
                };
                return;
            }

            const snap = tableau.snapshot();
            const f = pickVal - Math.floor(pickVal);
            const floorVal = Math.floor(pickVal);
            const ceilVal = Math.ceil(pickVal);
            // Push worse branch first so DFS pops nearer-integer branch first.
            if (f >= 0.5) {
                stack.push({
                    snap,
                    varIndex: pickVar,
                    isMin: false,
                    bound: floorVal,
                    parentEval: tableau.evaluation,
                });
                stack.push({
                    snap,
                    varIndex: pickVar,
                    isMin: true,
                    bound: ceilVal,
                    parentEval: tableau.evaluation,
                });
            } else {
                stack.push({
                    snap,
                    varIndex: pickVar,
                    isMin: true,
                    bound: ceilVal,
                    parentEval: tableau.evaluation,
                });
                stack.push({
                    snap,
                    varIndex: pickVar,
                    isMin: false,
                    bound: floorVal,
                    parentEval: tableau.evaluation,
                });
            }
        };

        evaluateCurrent();

        while (
            stack.length > 0 &&
            nodes < maxNodes &&
            tableau.pivotCount - startPivots < maxPivots
        ) {
            if (terminalTime < 1e90 && Date.now() >= terminalTime) break;
            const node = stack.pop()!;
            if (node.parentEval >= localBest - 1e-9) continue;

            tableau.loadSnapshot(node.snap);
            const lb = lowerBoundOf(tableau, node.varIndex);
            const ub = upperBoundOf(tableau, node.varIndex);
            const ok = node.isMin
                ? setVariableBounds(tableau, node.varIndex, Math.max(lb, node.bound), ub)
                : setVariableBounds(tableau, node.varIndex, lb, Math.min(ub, node.bound));
            if (!ok) continue;

            nodes++;
            tableau.dualIterationLimit = 60;
            tableau.simplex();
            tableau.dualIterationLimit = 0;
            if (tableau.iterationLimited) continue;
            evaluateCurrent();
        }
    } finally {
        tableau.dualIterationLimit = prevLimit;
    }

    return bestResult;
}
