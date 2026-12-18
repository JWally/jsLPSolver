/**
 * Interleaved A/B performance comparison.
 *
 * Why this exists instead of a threshold gate
 * -------------------------------------------
 * Absolute millisecond caps are not reproducible. The same commit measured
 * 410ms and 1362ms for Vendor Selection an hour apart, differing only in
 * background load (see LESSONS.md → Benchmarking Methodology). Calibration-based
 * normalization was attempted and failed: the calibration loop swung 2.6x
 * between runs at constant load, because the contending job was bursty.
 *
 * What does hold up — within limits — is comparing two checkouts in alternating
 * order and reasoning about the *ratio* rather than absolute times. Both sides
 * see the same machine, so systematic differences cancel. At load average 1-2.5
 * this held to ±1% across three rounds while absolute times were inflated ~3x,
 * which is the measurement that validated the two perf commits now on this
 * branch.
 *
 * That cancellation has a limit, and it was found the hard way. At load ~15 a
 * bursty competing job hits each side at a different phase, so nothing cancels:
 * two identical runs disagreed by ~6 percentage points and Monster_II flipped
 * sign between estimators. The harness therefore abstains above 0.75 load per
 * core, the same threshold the ratchet uses.
 *
 * Two independent estimators are reported per case, and their disagreement is
 * the trust signal:
 *
 *   min delta    min-of-N per round. Tracks uncontended speed, but only for
 *                tasks short enough to fit a scheduling gap — a 417ms solve
 *                spans many quanta and stays inflated.
 *   med delta    median over all pooled samples. Stable but inflated by
 *                contention on both sides.
 *
 * When they agree the measurement is believable. When they diverge by more than
 * DIVERGENCE_LIMIT_PP the case is reported as DIVERGED and no verdict is given.
 *
 * Usage:
 *   npm run perf:ab                       # working tree vs origin/master
 *   npm run perf:ab -- --base HEAD~2      # against an arbitrary ref
 *   npm run perf:ab -- --rounds 5         # more rounds, tighter spread
 *   npm run perf:ab -- --threshold 1.02   # fail above 2% regression
 *   npm run perf:ab -- --force            # measure anyway on a busy machine
 *
 * A verdict requires at least 2 rounds (spread is undefined with one), tight
 * spread, and estimator agreement. Otherwise results are printed for
 * information and the exit code stays 0.
 */
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const REPO = path.resolve(__dirname, "..");
const WORKTREE_ROOT = path.join(os.tmpdir(), "jslp-perf-ab");
const RUNNER_NAME = ".perf-ab-runner.ts";
const SENTINEL = "__PERF_AB_RESULT__";

const CASES = ["Vendor Selection.json", "Monster_II.json", "LargeFarmMIP.json"];
const WARMUPS = 2;
const SAMPLES = 5;

/**
 * Maximum tolerated disagreement, in percentage points, between the min-based
 * and median-based delta before a case is considered unmeasurable.
 *
 * Measured in delta space, not ratio space. The first implementation used
 * |ratioA - ratioB| / max(...), which compresses differences near 1.0: a sign
 * flip on Monster_II (+2.59% min vs -6.28% median) scored only 0.086 and was
 * reported as "ok". In percentage points the same disagreement is 8.87pp and
 * is obviously fatal.
 *
 * Calibration points, all at load ~15 on a 12-core box:
 * Monster_II 8.87pp, Vendor Selection 4.82pp, LargeFarmMIP 3.48pp. The same
 * harness at load 1-2.5 reproduced idle deltas within ~1%.
 */
const DIVERGENCE_LIMIT_PP = 3;

interface Args {
    base: string;
    rounds: number;
    threshold: number;
    force: boolean;
}

/** Above this much load per core, interleaving no longer cancels contention. */
const MAX_LOAD_PER_CORE = 0.75;

function parseArgs(argv: string[]): Args {
    const args: Args = { base: "origin/master", rounds: 3, threshold: 1.05, force: false };
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === "--force") {
            args.force = true;
        } else if (token === "--base") {
            args.base = argv[++i] ?? args.base;
        } else if (token.startsWith("--base=")) {
            args.base = token.slice("--base=".length);
        } else if (token === "--rounds") {
            args.rounds = Number.parseInt(argv[++i] ?? "", 10) || args.rounds;
        } else if (token.startsWith("--rounds=")) {
            args.rounds = Number.parseInt(token.slice("--rounds=".length), 10) || args.rounds;
        } else if (token === "--threshold") {
            args.threshold = Number.parseFloat(argv[++i] ?? "") || args.threshold;
        } else if (token.startsWith("--threshold=")) {
            args.threshold =
                Number.parseFloat(token.slice("--threshold=".length)) || args.threshold;
        }
    }
    return args;
}

/**
 * Body written into each checkout as a standalone runner.
 *
 * It has to be generated rather than committed: the baseline checkout is an
 * arbitrary git ref and will not contain this file. It imports only
 * `../src/solver`, a path that has been stable across the refs we compare.
 */
function runnerSource(): string {
    return `
import fs from "fs";
import path from "path";
import solver from "../src/solver";

const cases: string[] = JSON.parse(process.argv[2]);
const samples = Number.parseInt(process.argv[3], 10);
const warmups = Number.parseInt(process.argv[4], 10);
const suitePath = path.join(__dirname, "..", "test", "test-sanity");

const timings: Record<string, number[]> = {};

for (const file of cases) {
    const raw = fs.readFileSync(path.join(suitePath, file), "utf8");
    const parsed = JSON.parse(raw) as {
        expects?: { result?: number };
        tolerance?: number;
        options?: { tolerance?: number };
        [key: string]: unknown;
    };
    const tol = parsed.options?.tolerance ?? parsed.tolerance ?? 0;

    for (let i = 0; i < warmups; i++) {
        solver.Solve(JSON.parse(raw) as never);
    }

    const times: number[] = [];
    for (let i = 0; i < samples; i++) {
        const model = JSON.parse(raw);
        const startedAt = performance.now();
        const result = solver.Solve(model as never) as {
            feasible?: boolean;
            result?: number;
        };
        times.push(performance.now() - startedAt);

        if (!result.feasible) {
            throw new Error(file + ": expected a feasible solution");
        }
        const expected = parsed.expects?.result;
        if (expected !== undefined) {
            const bound = Math.max(1e-6, Math.abs(expected) * tol + 1e-6);
            if (Math.abs((result.result ?? NaN) - expected) > bound) {
                throw new Error(file + ": expected " + expected + " (±" + bound + "), got " + result.result);
            }
        }
    }
    timings[file] = times;
}

// Sentinel-prefixed so solver warnings on stdout cannot corrupt the payload.
console.log("${SENTINEL}" + JSON.stringify(timings));
`;
}

function git(args: string[]): string {
    return execFileSync("git", args, { cwd: REPO, encoding: "utf8" }).trim();
}

function createBaselineWorktree(ref: string): string {
    const directory = path.join(WORKTREE_ROOT, ref.replace(/[^a-zA-Z0-9._-]/g, "_"));
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(WORKTREE_ROOT, { recursive: true });

    git(["worktree", "add", "--detach", directory, ref]);

    // Reuse the installed toolchain; the baseline ref needs ts-node and
    // typescript to run at all, and installing a second copy would take
    // minutes and change nothing about the measurement.
    fs.symlinkSync(path.join(REPO, "node_modules"), path.join(directory, "node_modules"), "dir");

    return directory;
}

function removeBaselineWorktree(directory: string): void {
    try {
        fs.rmSync(path.join(directory, "node_modules"), { force: true });
    } catch {
        /* best effort */
    }
    try {
        git(["worktree", "remove", directory, "--force"]);
        git(["worktree", "prune"]);
    } catch {
        /* best effort */
    }
}

function runSide(root: string): Record<string, number[]> {
    const stdout = execFileSync(
        process.execPath,
        [
            "-r",
            "./scripts/ts-node-register.js",
            `./scripts/${RUNNER_NAME}`,
            JSON.stringify(CASES),
            String(SAMPLES),
            String(WARMUPS),
        ],
        { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
    );

    const marker = stdout.lastIndexOf(SENTINEL);
    if (marker === -1) {
        throw new Error(`runner in ${root} produced no ${SENTINEL} payload:\n${stdout}`);
    }
    return JSON.parse(stdout.slice(marker + SENTINEL.length)) as Record<string, number[]>;
}

function min(values: number[]): number {
    return Math.min(...values);
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function main(): void {
    const args = parseArgs(process.argv.slice(2));

    const [oneMinuteLoad] = os.loadavg();
    const cores = os.cpus().length;

    console.log("jsLPSolver interleaved A/B");
    console.log("=".repeat(96));
    console.log(
        `base=${args.base}  candidate=working tree  rounds=${args.rounds} ` +
            `samples=${SAMPLES} warmups=${WARMUPS}`
    );
    console.log(
        `host: ${cores} cores, load(1m)=${oneMinuteLoad.toFixed(2)} ` +
            `(${(oneMinuteLoad / cores).toFixed(2)}x per core)`
    );
    if (oneMinuteLoad > cores * MAX_LOAD_PER_CORE && !args.force) {
        console.log("=".repeat(96));
        console.log("SKIP — machine is too busy for a ratio to mean anything.");
        console.log(
            `  load(1m) ${oneMinuteLoad.toFixed(2)} exceeds ${MAX_LOAD_PER_CORE} per core ` +
                `(${(cores * MAX_LOAD_PER_CORE).toFixed(2)})`
        );
        console.log("");
        console.log("Interleaving cancels *systematic* differences between sides, but a bursty");
        console.log("competing job hits each side at a different phase and does not cancel.");
        console.log("Measured at load 15: Monster_II flipped sign between the min and median");
        console.log("estimators (+2.59% vs -6.28%), and two identical runs disagreed by ~6pp.");
        console.log("At load 1-2.5 the same harness held ±1%. Re-run when the machine is idle,");
        console.log("or pass --force to measure anyway (numbers will be reported, not trusted).");
        process.exit(0);
    }

    if (oneMinuteLoad > cores * MAX_LOAD_PER_CORE && args.force) {
        console.log(
            "note: --force on a saturated machine. Both estimators are reported; expect them " +
                "to disagree, and treat every number below as untrustworthy."
        );
    }
    console.log("=".repeat(96));

    const baseRoot = createBaselineWorktree(args.base);
    const runnerFiles: string[] = [];

    try {
        const source = runnerSource();
        for (const root of [REPO, baseRoot]) {
            const target = path.join(root, "scripts", RUNNER_NAME);
            fs.writeFileSync(target, source);
            runnerFiles.push(target);
        }

        // Per-round minima, so spread can be reported alongside the verdict.
        const baseRounds: Record<string, number[]> = {};
        const candRounds: Record<string, number[]> = {};
        // Every raw sample pooled, so a median-based ratio can cross-check the
        // min-based one. They diverge when min-of-N stops working, which is
        // exactly what happens to long tasks on a busy machine.
        const basePool: Record<string, number[]> = {};
        const candPool: Record<string, number[]> = {};
        for (const file of CASES) {
            baseRounds[file] = [];
            candRounds[file] = [];
            basePool[file] = [];
            candPool[file] = [];
        }

        for (let round = 1; round <= args.rounds; round++) {
            // Alternate which side runs first each round, so any monotonic
            // drift (thermal, cache, competing job ramping) penalizes each
            // side equally over the whole run.
            const baseFirst = round % 2 === 1;
            const order = baseFirst
                ? ([
                      ["base", baseRoot],
                      ["cand", REPO],
                  ] as const)
                : ([
                      ["cand", REPO],
                      ["base", baseRoot],
                  ] as const);

            for (const [side, root] of order) {
                const timings = runSide(root);
                for (const file of CASES) {
                    const times = timings[file] ?? [];
                    const value = min(times);
                    if (!Number.isFinite(value)) {
                        throw new Error(`${side}: no timing for ${file}`);
                    }
                    (side === "base" ? baseRounds : candRounds)[file].push(value);
                    (side === "base" ? basePool : candPool)[file].push(...times);
                }
            }
            process.stdout.write(`  round ${round}/${args.rounds} complete\n`);
        }

        console.log("=".repeat(96));
        console.log(
            `${"problem".padEnd(22)}${"base min".padStart(11)}${"cand min".padStart(11)}` +
                `${"min delta".padStart(10)}${"med delta".padStart(10)}${"spread".padStart(9)}` +
                `${"agree".padStart(9)}`
        );
        console.log("-".repeat(96));

        let worstSpread = 1;
        let worstRatio = 0;
        let worstDivergence = 0;

        for (const file of CASES) {
            const baseValues = baseRounds[file];
            const candValues = candRounds[file];

            const baseBest = min(baseValues);
            const candBest = min(candValues);
            const ratio = candBest / baseBest;
            const delta = (ratio - 1) * 100;

            // Independent estimate from pooled medians. min-of-N only tracks
            // uncontended speed for tasks short enough to fit in a scheduling
            // gap, so on a busy machine a long task's min-ratio drifts toward
            // 1.0 while its median-ratio still reflects the real difference.
            const baseMedian = median(basePool[file]);
            const candMedian = median(candPool[file]);
            const medianRatio = candMedian / baseMedian;
            const medianDelta = (medianRatio - 1) * 100;

            const divergencePp = Math.abs(delta - medianDelta);

            const spreadOf = (values: number[]): number =>
                values.length > 1 ? Math.max(...values) / Math.min(...values) : 1;
            const spread = Math.max(spreadOf(baseValues), spreadOf(candValues));

            worstSpread = Math.max(worstSpread, spread);
            worstRatio = Math.max(worstRatio, ratio);
            worstDivergence = Math.max(worstDivergence, divergencePp);

            const signed = (value: number): string =>
                `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;

            console.log(
                `${file.replace(/\.json$/, "").padEnd(22)}` +
                    `${(baseBest.toFixed(2) + "ms").padStart(11)}` +
                    `${(candBest.toFixed(2) + "ms").padStart(11)}` +
                    `${signed(delta).padStart(10)}` +
                    `${signed(medianDelta).padStart(10)}` +
                    `${(spread.toFixed(3) + "x").padStart(9)}` +
                    `${(divergencePp <= DIVERGENCE_LIMIT_PP ? "ok" : "DIVERGED").padStart(9)}`
            );
        }

        console.log("=".repeat(96));

        const SPREAD_LIMIT = 1.1;
        // Spread is meaningless with a single round per side: spreadOf()
        // returns 1.0 by construction, which would falsely report
        // "trustworthy" and enforce the threshold on one unreplicated sample.
        const enoughRounds = args.rounds >= 2;
        const trustworthy =
            enoughRounds && worstSpread <= SPREAD_LIMIT && worstDivergence <= DIVERGENCE_LIMIT_PP;

        console.log(
            `worst round-to-round spread:  ${worstSpread.toFixed(3)}x ` +
                `(trustworthy <= ${SPREAD_LIMIT.toFixed(2)}x)`
        );
        console.log(
            `worst min-vs-median divergence: ${worstDivergence.toFixed(2)}pp ` +
                `(trustworthy <= ${DIVERGENCE_LIMIT_PP.toFixed(1)}pp)`
        );
        console.log(`worst candidate/base ratio:   ${worstRatio.toFixed(4)}x`);

        if (!enoughRounds) {
            console.log("");
            console.log(
                "NO VERDICT — at least 2 rounds are required to estimate spread. " +
                    `Got ${args.rounds}.`
            );
            console.log("Ratios above are a smoke test only.");
            return;
        }

        if (!trustworthy) {
            console.log("");
            console.log("NO VERDICT — spread too wide to distinguish a regression from noise.");
            console.log(
                `Re-run on a quieter machine, or raise --rounds (currently ${args.rounds}).`
            );
            console.log("Ratios above are reported for information only.");
            return;
        }

        if (worstRatio > args.threshold) {
            console.log("");
            console.log(
                `REGRESSION — worst ratio ${worstRatio.toFixed(4)}x exceeds threshold ` +
                    `${args.threshold.toFixed(2)}x with trustworthy spread.`
            );
            process.exitCode = 1;
            return;
        }

        console.log("");
        console.log(
            `OK — no case exceeds the ${args.threshold.toFixed(2)}x threshold ` +
                `at ${worstSpread.toFixed(3)}x spread.`
        );
    } finally {
        for (const file of runnerFiles) {
            try {
                fs.rmSync(file, { force: true });
            } catch {
                /* best effort */
            }
        }
        removeBaselineWorktree(baseRoot);
    }
}

main();
