/**
 * @file src/shims/sparse-parallel.ts
 * @description Browser shim for multi-core parallel sparse branch-and-bound.
 *
 * Node.js worker_threads are unavailable in browsers; fall back cleanly to the
 * synchronous sparse MIP engine wrapped in a resolved Promise with zero Node builtins.
 */
import { solveSparseMip } from "../sparse/sparse-mip";
import type { Model as ModelDefinition, ParallelSolveOptions, SolveResult } from "../types/solver";

export async function solveSparseMipParallel(
    model: ModelDefinition,
    options?: ParallelSolveOptions
): Promise<SolveResult | null> {
    let target = model;
    if (options?.timeout !== undefined || options?.tolerance !== undefined) {
        const nextOpts = { ...(model.options ?? {}) };
        if (options.timeout !== undefined) nextOpts.timeout = options.timeout;
        if (options.tolerance !== undefined) nextOpts.tolerance = options.tolerance;
        target = {
            ...model,
            timeout: options.timeout !== undefined ? options.timeout : model.timeout,
            tolerance: options.tolerance !== undefined ? options.tolerance : model.tolerance,
            options: nextOpts,
        };
    }
    const res = solveSparseMip(target, options?.precision);
    return res ? res.result : null;
}
