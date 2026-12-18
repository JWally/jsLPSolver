/**
 * @file src/parallel/serialize.ts
 * @description Serialization and reconstruction of post-root-cut Tableau state and NodeSnapshots
 */
import Model from "../model";
import Tableau from "../tableau/tableau";
import { IntegerVariable, SlackVariable, Variable } from "../expressions";
import { restoreBounds, type BoundState } from "../tableau/bounds";
import { allocMatrix } from "../tableau/kernel";
import type { NodeSnapshot } from "../tableau/backup";
import type {
    SerializedBounds,
    SerializedNodeSnapshot,
    SerializedTableau,
    SerializedVariable,
} from "./protocol";

function serializeBoundsFromTableau(tableau: Tableau): SerializedBounds | null {
    if (!tableau.hasBounds) return null;
    return {
        offset: tableau.boundOffset.slice(),
        sign: tableau.boundSign.slice(),
        range: tableau.boundRange.slice(),
        lower: tableau.boundLower.slice(),
        upper: tableau.boundUpper.slice(),
    };
}

function serializeVariables(tableau: Tableau): SerializedVariable[] {
    const out: SerializedVariable[] = [];
    const list = tableau.variablesPerIndex;
    for (let i = 0; i < list.length; i++) {
        const variable = list[i];
        if (variable === undefined) continue;
        out.push({
            index: variable.index,
            id: variable.id,
            cost: variable.cost,
            priority: variable.priority,
            isInteger: variable.isInteger === true,
            isSlack: variable.isSlack === true,
        });
    }
    return out;
}

/**
 * Serialize the post-root-cut tableau (`tableau.savedState`) and model metadata
 * so workers can start directly from the post-cut optimal basis without repeating
 * root presolve, root LP, or root cutting planes.
 */
export function serializeRootTableau(tableau: Tableau): SerializedTableau {
    const saved = tableau.savedState;
    const model = tableau.model;
    if (!saved || !model) {
        throw new Error("Cannot serialize tableau without savedState and model");
    }

    const cells = saved.height * saved.width;
    const unrestrictedIndices: number[] = [];
    const unrestricted = saved.unrestrictedVars;
    for (const key of Object.keys(unrestricted)) {
        if (unrestricted[Number(key)]) {
            unrestrictedIndices.push(Number(key));
        }
    }

    return {
        matrix: saved.matrix.slice(0, cells),
        width: saved.width,
        height: saved.height,
        nVars: saved.nVars,
        lastElementIndex: saved.lastElementIndex,
        availableIndexes: saved.availableIndexes.slice(),
        varIndexByRow: Int32Array.from(saved.varIndexByRow.slice(0, saved.height)),
        varIndexByCol: Int32Array.from(saved.varIndexByCol.slice(0, saved.width)),
        rowByVarIndex: Int32Array.from(saved.rowByVarIndex.slice(0, saved.nVars)),
        colByVarIndex: Int32Array.from(saved.colByVarIndex.slice(0, saved.nVars)),
        rowScale: tableau.rowScale.slice(),
        bounds: serializeBoundsFromTableau(saved),
        unrestrictedIndices,
        variablesPerIndex: serializeVariables(saved),
        modelVarIndices: model.variables.map((v) => v.index),
        integerVarIndices: model.integerVariables.map((v) => v.index),
        precision: saved.precision,
        bestPossibleEval: tableau.bestPossibleEval,
        evaluation: saved.matrix[saved.costRowIndex * saved.width + saved.rhsColumn],
        isMinimization: model.isMinimization,
        useMIRCuts: model.useMIRCuts,
        bestBoundEvery: model.bestBoundEvery,
        guidedDive: model.guidedDive,
        aggressiveRootCuts: model.aggressiveRootCuts,
        checkForCycles: model.checkForCycles,
        tolerance: model.tolerance ?? 0,
        integralContinuous: Array.from(model.integralContinuous),
        impliedIntegers: Array.from(model.impliedIntegers),
    };
}

function rebuildVariable(sv: SerializedVariable): Variable {
    if (sv.isSlack) {
        return new SlackVariable(sv.id, sv.index);
    }
    if (sv.isInteger) {
        return new IntegerVariable(sv.id, sv.cost, sv.index, sv.priority);
    }
    return new Variable(sv.id, sv.cost, sv.index, sv.priority);
}

function hydrateModel(data: SerializedTableau, tableau: Tableau): Model {
    const model = new Model(data.precision);
    model.tableau = tableau;
    model.tableauInitialized = true;
    model.isMinimization = data.isMinimization;
    model.useMIRCuts = data.useMIRCuts;
    model.bestBoundEvery = data.bestBoundEvery;
    model.guidedDive = data.guidedDive;
    model.aggressiveRootCuts = data.aggressiveRootCuts;
    model.checkForCycles = data.checkForCycles;
    model.tolerance = data.tolerance;
    model.keep_solutions = false;
    model.integralContinuous = new Set(data.integralContinuous);
    model.impliedIntegers = new Set(data.impliedIntegers);

    for (let i = 0; i < data.variablesPerIndex.length; i++) {
        const sv = data.variablesPerIndex[i];
        tableau.variablesPerIndex[sv.index] = rebuildVariable(sv);
    }
    for (let i = 0; i < data.modelVarIndices.length; i++) {
        const v = tableau.variablesPerIndex[data.modelVarIndices[i]];
        if (v !== undefined) model.variables.push(v);
    }
    for (let i = 0; i < data.integerVarIndices.length; i++) {
        const v = tableau.variablesPerIndex[data.integerVarIndices[i]];
        if (v !== undefined) model.integerVariables.push(v as IntegerVariable);
    }
    model.nVariables = model.variables.length;
    model.nConstraints = data.height - 1;
    return model;
}

/**
 * Reconstruct a worker-local `Model` and `Tableau` from a `SerializedTableau`.
 * Allocates the matrix via `allocMatrix` so the WASM SIMD pivot kernels stay active.
 */
export function deserializeRootTableau(data: SerializedTableau): {
    model: Model;
    tableau: Tableau;
} {
    const tableau = new Tableau(data.precision);
    const model = hydrateModel(data, tableau);

    tableau.model = model;
    tableau.variables = model.variables;
    tableau.width = data.width;
    tableau.height = data.height;
    tableau.nVars = data.nVars;
    tableau.lastElementIndex = data.lastElementIndex;
    tableau.availableIndexes = data.availableIndexes.slice();

    const unrestrictedVars: Record<number, boolean> = {};
    for (let i = 0; i < data.unrestrictedIndices.length; i++) {
        unrestrictedVars[data.unrestrictedIndices[i]] = true;
    }
    tableau.unrestrictedVars = unrestrictedVars;
    model.unrestrictedVariables = unrestrictedVars;

    // Allocate matrix through allocMatrix so WASM SIMD kernels attach to this buffer.
    tableau.matrix = allocMatrix(data.matrix.length, data.width);
    tableau.matrix.set(data.matrix);

    tableau.varIndexByRow = Array.from(data.varIndexByRow);
    tableau.varIndexByCol = Array.from(data.varIndexByCol);
    tableau.rowByVarIndex = Array.from(data.rowByVarIndex);
    tableau.colByVarIndex = Array.from(data.colByVarIndex);
    tableau.rowScale = data.rowScale.slice();

    if (data.bounds !== null) {
        restoreBounds(tableau, {
            hasBounds: true,
            offset: data.bounds.offset,
            sign: data.bounds.sign,
            range: data.bounds.range,
            lower: data.bounds.lower,
            upper: data.bounds.upper,
        });
    }

    tableau.bestPossibleEval = data.bestPossibleEval;
    tableau.evaluation = data.evaluation;
    tableau.feasible = true;
    tableau.bounded = true;
    tableau.simplexIters = 1;
    tableau.pivotCount = 0;

    // Save the post-root-cut basis as the worker's restore point for all tasks.
    tableau.save();
    return { model, tableau };
}

/**
 * Clone a `NodeSnapshot` into fresh owned typed arrays and return the transfer list
 * for zero-copy `postMessage` delivery from worker to coordinator.
 */
export function cloneNodeSnapshotForTransfer(snap: NodeSnapshot): {
    snapshot: SerializedNodeSnapshot;
    transfer: ArrayBuffer[];
} {
    const matrix = snap.matrix.slice();
    const varIndexByRow = Int32Array.from(snap.varIndexByRow);
    const varIndexByCol = Int32Array.from(snap.varIndexByCol);
    const rowByVarIndex = Int32Array.from(snap.rowByVarIndex);
    const colByVarIndex = Int32Array.from(snap.colByVarIndex);
    const transfer: ArrayBuffer[] = [
        matrix.buffer,
        varIndexByRow.buffer,
        varIndexByCol.buffer,
        rowByVarIndex.buffer,
        colByVarIndex.buffer,
    ];

    let bounds: SerializedBounds | null = null;
    if (snap.bounds !== null && snap.bounds.hasBounds) {
        const offset = snap.bounds.offset.slice();
        const sign = snap.bounds.sign.slice();
        const range = snap.bounds.range.slice();
        const lower = snap.bounds.lower.slice();
        const upper = snap.bounds.upper.slice();
        bounds = { offset, sign, range, lower, upper };
        transfer.push(offset.buffer, sign.buffer, range.buffer, lower.buffer, upper.buffer);
    }

    return {
        snapshot: {
            matrix,
            height: snap.height,
            nVars: snap.nVars,
            lastElementIndex: snap.lastElementIndex,
            varIndexByRow,
            varIndexByCol,
            rowByVarIndex,
            colByVarIndex,
            availableIndexes: snap.availableIndexes.slice(),
            bounds,
        },
        transfer,
    };
}

/** Convert a received `SerializedNodeSnapshot` back into a `NodeSnapshot` for `tableau.loadSnapshot`. */
export function hydrateNodeSnapshot(snap: SerializedNodeSnapshot): NodeSnapshot {
    const bounds: BoundState | null =
        snap.bounds === null
            ? null
            : {
                  hasBounds: true,
                  offset: snap.bounds.offset,
                  sign: snap.bounds.sign,
                  range: snap.bounds.range,
                  lower: snap.bounds.lower,
                  upper: snap.bounds.upper,
              };
    return {
        matrix: snap.matrix,
        height: snap.height,
        nVars: snap.nVars,
        lastElementIndex: snap.lastElementIndex,
        varIndexByRow: Array.from(snap.varIndexByRow),
        varIndexByCol: Array.from(snap.varIndexByCol),
        rowByVarIndex: Array.from(snap.rowByVarIndex),
        colByVarIndex: Array.from(snap.colByVarIndex),
        availableIndexes: snap.availableIndexes,
        bounds,
    };
}
