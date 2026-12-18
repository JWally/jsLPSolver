/**
 * @file src/shims/parallel.ts
 * @description Browser shim for parallel branch-and-bound
 *
 * Node.js worker_threads are unavailable in browsers; fall back cleanly to
 * the synchronous solver wrapped in a resolved Promise with zero Node builtins.
 */
import Model from "../model";
import type { TableauSolution } from "../tableau";
import type { Model as ModelDefinition, ParallelSolveOptions } from "../types/solver";

export async function solveParallel(
    modelDef: ModelDefinition,
    options?: ParallelSolveOptions
): Promise<{ model: Model; solution: TableauSolution }> {
    const model = new Model(options?.precision).loadJson(modelDef);
    if (options?.timeout !== undefined) {
        model.timeout = options.timeout;
    }
    if (options?.tolerance !== undefined) {
        model.tolerance = options.tolerance;
    }
    const solution = model.solve();
    return { model, solution };
}
