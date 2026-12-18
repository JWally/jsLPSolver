/**
 * @file src/tableau/cover.ts
 * @description Lifted knapsack, mixed-binary, and mixed-integer cover cuts
 *
 * Implements three cover-cut families modeled after HiGHS's HighsCutGeneration
 * (Balas 1975; Gu-Nemhauser-Savelsbergh 1999; Atamtürk 2005):
 *
 * 1. Lifted 0-1 knapsack cover cuts (exact continuous threshold abar with
 *    half-integral lifting for all-binary rows).
 * 2. Lifted mixed-binary cover cuts (binaries + continuous terms + VUBs).
 * 3. Lifted mixed-integer cover cuts (general bounded integers + continuous
 *    terms + VUBs, superadditive lifting phi_l / gamma_l — key for capacity
 *    rows such as MIPLIB qnet1).
 */
import type { Cut, SparseRow } from "./mir";

/** Bounds, LP value and integrality of one variable. */
export interface CoverVariable {
    lb: number;
    ub: number;
    x: number;
    integer: boolean;
}

const EPS = 1e-9;
const FEASTOL = 1e-7;
const MIN_VIOLATION = 1e-6;
const MIN_EFFICACY = 1e-4;

/**
 * A lifted cover cut from one all-binary row at the LP point, or null if the
 * row is not an all-binary knapsack or no violated cover is found.
 */
export function separateCoverCut(
    row: SparseRow,
    variableData: (v: number) => CoverVariable
): Cut | null {
    // Keep fast path strictly for all-binary rows (preserving unit test contract).
    let capacity = row.rhs;
    const index: number[] = [];
    const weight: number[] = [];
    const complemented: boolean[] = [];
    const z: number[] = [];
    let total = 0;
    for (let k = 0; k < row.index.length; k++) {
        const a = row.coef[k];
        if (a > -1e-12 && a < 1e-12) continue;
        const v = row.index[k];
        const d = variableData(v);
        if (d.ub - d.lb < EPS) {
            capacity -= a * d.lb;
            continue;
        }
        if (!d.integer || d.lb !== 0 || d.ub !== 1) return null;
        index.push(v);
        if (a > 0) {
            weight.push(a);
            complemented.push(false);
            z.push(d.x);
            total += a;
        } else {
            capacity -= a;
            weight.push(-a);
            complemented.push(true);
            z.push(1 - d.x);
            total -= a;
        }
    }
    const n = index.length;
    const tolerance = EPS * Math.max(1, Math.abs(capacity));
    if (n < 2 || capacity < -tolerance || total <= capacity + tolerance) return null;

    // Greedy cover: cheapest loss of violation per unit of weight first.
    const order = Array.from({ length: n }, (_, k) => k).sort(
        (p, q) => (1 - z[p]) / weight[p] - (1 - z[q]) / weight[q] || weight[q] - weight[p] || p - q
    );
    const inCover = new Uint8Array(n);
    let sum = 0;
    for (const k of order) {
        inCover[k] = 1;
        sum += weight[k];
        if (sum > capacity + tolerance) break;
    }
    if (sum <= capacity + tolerance) return null;
    // Minimal cover: drop members with the smallest z* while it stays a cover.
    const members = order.filter((k) => inCover[k] === 1).sort((p, q) => z[p] - z[q] || p - q);
    for (const k of members) {
        if (sum - weight[k] > capacity + tolerance) {
            inCover[k] = 0;
            sum -= weight[k];
        }
    }
    const coverIdx: number[] = [];
    for (let k = 0; k < n; k++) if (inCover[k] === 1) coverIdx.push(k);
    if (coverIdx.length < 2) return null;

    const lambda = sum - capacity;
    const lifted = liftBinaryKnapsack(weight, coverIdx, capacity, lambda);
    if (lifted === null) return null;

    let lhs = 0;
    for (let k = 0; k < n; k++) lhs += lifted.coefs[k] * z[k];
    const violation = lhs - lifted.rhs;
    if (violation <= MIN_VIOLATION) return null;

    const alpha = new Map<number, number>();
    let beta = lifted.rhs;
    let normSq = 0;
    for (let k = 0; k < n; k++) {
        const g = lifted.coefs[k];
        if (g === 0) continue;
        if (complemented[k]) {
            alpha.set(index[k], -g);
            beta -= g;
        } else {
            alpha.set(index[k], g);
        }
        normSq += g * g;
    }
    if (normSq === 0) return null;
    return { alpha, beta, efficacy: violation / Math.sqrt(normSq) };
}

/**
 * HiGHS exact lifting for 0-1 knapsack covers (Balas 1975 / Gu-Nemhauser-Savelsbergh).
 * Computes the exact threshold abar where sum min(abar, w_i) = capacity and
 * handles half-integral lifting coefficients cleanly.
 */
function liftBinaryKnapsack(
    weight: number[],
    cover: number[],
    capacity: number,
    lambda: number
): { coefs: Float64Array; rhs: number } | null {
    const n = weight.length;
    const coversize = cover.length;
    cover.sort((a, b) => weight[b] - weight[a]);

    let abar = weight[cover[0]];
    let sigma = lambda;
    for (let i = 1; i < coversize; i++) {
        const delta = abar - weight[cover[i]];
        const kdelta = i * delta;
        if (kdelta < sigma) {
            abar = weight[cover[i]];
            sigma -= kdelta;
        } else {
            abar -= sigma / i;
            sigma = 0;
            break;
        }
    }
    if (sigma > 0) abar = capacity / coversize;
    if (abar <= EPS) return null;

    const S = new Float64Array(coversize);
    const coverFlag = new Int8Array(n);
    let sum = 0;
    let cplussize = 0;
    for (let i = 0; i < coversize; i++) {
        const ci = cover[i];
        sum += Math.min(abar, weight[ci]);
        S[i] = sum;
        if (weight[ci] > abar + FEASTOL) {
            cplussize++;
            coverFlag[ci] = 1;
        } else {
            coverFlag[ci] = -1;
        }
    }

    let halfIntegral = false;
    const g = (val: number): number => {
        const hfrac = val / abar;
        let coef = 0;
        let h = Math.floor(hfrac + 0.5);
        if (h !== 0 && Math.abs(hfrac - h) * Math.max(1, abar) <= EPS && h <= cplussize - 1) {
            halfIntegral = true;
            coef = 0.5;
        }
        h = Math.max(h - 1, 0);
        while (h < coversize && val > S[h] + FEASTOL) h++;
        return coef + h;
    };

    const coefs = new Float64Array(n);
    let rhs = coversize - 1;
    for (let i = 0; i < n; i++) {
        if (weight[i] === 0) continue;
        coefs[i] = coverFlag[i] === -1 ? 1 : g(weight[i]);
    }
    if (halfIntegral) {
        rhs *= 2;
        for (let i = 0; i < n; i++) coefs[i] *= 2;
    }
    return { coefs, rhs };
}

/**
 * Separate a lifted mixed-binary or mixed-integer cover cut from a general row
 * (with optional VUB substitution for continuous variables).
 *
 * Handles rows containing general bounded integers (e.g. capacity rows in
 * MIPLIB qnet1) as well as mixed-binary rows (e.g. p0548, vpm2, gesa2, fiber).
 */
export function separateMixedCoverCut(
    row: SparseRow,
    variableData: (v: number) => CoverVariable,
    vub: Map<number, { y: number; u: number }>
): Cut | null {
    // Transform row into sum_{int} a_i z_i + sum_{cont} c_j s_j <= rhs
    // with a_i > 0, z_i in [0, u_i] integer, c_j < 0, s_j >= 0 continuous.
    let rhs = row.rhs;
    const intMap = new Map<number, number>();
    const contIndex: number[] = [];
    const contCoef: number[] = [];
    const contAtUpper: boolean[] = [];
    const contVub: Array<{ y: number; u: number } | null> = [];
    let contActivity = 0;

    for (let k = 0; k < row.index.length; k++) {
        const a = row.coef[k];
        if (a > -1e-12 && a < 1e-12) continue;
        const v = row.index[k];
        const d = variableData(v);
        if (d.ub - d.lb < EPS) {
            rhs -= a * d.lb;
            continue;
        }
        if (d.integer) {
            intMap.set(v, (intMap.get(v) ?? 0) + a);
            continue;
        }
        // Try VUB substitution x <= u y -> x = u y - s, s >= 0
        const vb = vub.get(v);
        if (vb !== undefined) {
            const yd = variableData(vb.y);
            const vubDist = Math.max(0, vb.u * yd.x - d.x);
            if (vubDist < d.x - d.lb && (d.ub === Infinity || vubDist < d.ub - d.x)) {
                intMap.set(vb.y, (intMap.get(vb.y) ?? 0) + a * vb.u);
                if (a > 0) {
                    // -a * s with s = u y - x >= 0
                    contIndex.push(v);
                    contCoef.push(-a);
                    contAtUpper.push(false);
                    contVub.push(vb);
                    contActivity += -a * vubDist;
                }
                continue;
            }
        }
        const useUpper = d.lb === -Infinity || (d.ub !== Infinity && d.ub - d.x < d.x - d.lb);
        if (useUpper && d.ub === Infinity) return null;
        const bound = useUpper ? d.ub : d.lb;
        rhs -= a * bound;
        const c = useUpper ? -a : a;
        if (c >= 0) continue; // positive continuous term >= 0 relaxed away
        contIndex.push(v);
        contCoef.push(c);
        contAtUpper.push(useUpper);
        contVub.push(null);
        contActivity += c * (useUpper ? d.ub - d.x : d.x - d.lb);
    }

    const intIndex: number[] = [];
    const intCoef: number[] = [];
    const intUpper: number[] = [];
    const intSol: number[] = [];
    const intComp: boolean[] = [];
    const intLb: number[] = [];
    let hasGeneralInt = false;
    let hasUnboundedInt = false;

    for (const [v, a] of intMap) {
        if (Math.abs(a) < 1e-12) continue;
        const d = variableData(v);
        if (d.lb === -Infinity) return null;
        const u = d.ub - d.lb;
        if (a < 0) {
            if (u === Infinity || u > 1e6) return null;
            // Complement: z = u - (x - lb), a*(x - lb) = a*u - a*z
            rhs -= a * d.ub;
            intIndex.push(v);
            intCoef.push(-a);
            intUpper.push(u);
            intSol.push(d.ub - d.x);
            intComp.push(true);
            intLb.push(d.lb);
            if (u > 1.5) hasGeneralInt = true;
        } else {
            rhs -= a * d.lb;
            intIndex.push(v);
            intCoef.push(a);
            intUpper.push(u);
            intSol.push(d.x - d.lb);
            intComp.push(false);
            intLb.push(d.lb);
            if (u === Infinity || u > 1e6) hasUnboundedInt = true;
            else if (u > 1.5) hasGeneralInt = true;
        }
    }

    const n = intIndex.length;
    if (n < 1 || hasUnboundedInt || rhs <= 10 * FEASTOL) return null;
    // Skip plain all-binary knapsack (handled by separateCoverCut).
    if (!hasGeneralInt && contIndex.length === 0) return null;

    // Determine cover (HiGHS determineCover): integers at upper bound first,
    // then binaries before general integers, then largest sol*coef, then largest coef.
    const candidates: number[] = [];
    for (let i = 0; i < n; i++) {
        if (intSol[i] > FEASTOL) candidates.push(i);
    }
    if (candidates.length === 0) return null;

    const atUpper: number[] = [];
    const partial: number[] = [];
    for (const i of candidates) {
        if (intSol[i] >= intUpper[i] - FEASTOL) atUpper.push(i);
        else partial.push(i);
    }
    partial.sort((i, j) => {
        const binI = intUpper[i] < 1.5 ? 1 : 0;
        const binJ = intUpper[j] < 1.5 ? 1 : 0;
        if (binI !== binJ) return binJ - binI;
        const contribI = intSol[i] * intCoef[i];
        const contribJ = intSol[j] * intCoef[j];
        if (contribI > contribJ + FEASTOL) return -1;
        if (contribI < contribJ - FEASTOL) return 1;
        return intCoef[j] - intCoef[i] || i - j;
    });

    const cover: number[] = [];
    let coverWeight = 0;
    for (const i of atUpper) {
        cover.push(i);
        coverWeight += intCoef[i] * intUpper[i];
    }
    const minLambda = Math.max(10 * FEASTOL, FEASTOL * Math.abs(rhs));
    for (const i of partial) {
        if (coverWeight - rhs > minLambda) break;
        cover.push(i);
        coverWeight += intCoef[i] * intUpper[i];
    }
    const lambda = coverWeight - rhs;
    if (cover.length === 0 || lambda <= minLambda) return null;

    const lifted = hasGeneralInt
        ? liftMixedIntegerCover(intCoef, intUpper, intSol, cover, lambda)
        : liftMixedBinaryCover(intCoef, cover, lambda);
    if (lifted === null) return null;

    // Check violation in (z, s) space before mapping back to x-space.
    let lhsStar = contActivity;
    for (let i = 0; i < n; i++) lhsStar += lifted.coefs[i] * intSol[i];
    const violation = lhsStar - lifted.rhs;
    if (violation <= MIN_VIOLATION * Math.max(1, Math.abs(lifted.rhs))) return null;

    // Map back to original x-space.
    const alpha = new Map<number, number>();
    let betaX = lifted.rhs;
    for (let i = 0; i < n; i++) {
        const g = lifted.coefs[i];
        if (Math.abs(g) < 1e-12) continue;
        const v = intIndex[i];
        if (intComp[i]) {
            // z = ub - x
            alpha.set(v, (alpha.get(v) ?? 0) - g);
            betaX -= g * (intLb[i] + intUpper[i]);
        } else {
            // z = x - lb
            alpha.set(v, (alpha.get(v) ?? 0) + g);
            betaX += g * intLb[i];
        }
    }
    for (let k = 0; k < contIndex.length; k++) {
        const v = contIndex[k];
        const c = contCoef[k]; // <= 0 on s >= 0
        const d = variableData(v);
        const vb = contVub[k];
        if (vb !== null) {
            // s = u y - x
            alpha.set(vb.y, (alpha.get(vb.y) ?? 0) + c * vb.u);
            alpha.set(v, (alpha.get(v) ?? 0) - c);
        } else if (contAtUpper[k]) {
            // s = ub - x
            alpha.set(v, (alpha.get(v) ?? 0) - c);
            betaX -= c * d.ub;
        } else {
            // s = x - lb
            alpha.set(v, (alpha.get(v) ?? 0) + c);
            betaX += c * d.lb;
        }
    }

    // Active norm (same convention as mir.ts).
    let normSq = 0;
    for (const [v, val] of alpha) {
        if (Math.abs(val) < 1e-12) {
            alpha.delete(v);
            continue;
        }
        const d = variableData(v);
        if (val > 0 && d.x <= d.lb + EPS) continue;
        if (val < 0 && d.x >= d.ub - EPS) continue;
        normSq += val * val;
    }
    if (normSq === 0) return null;
    const efficacy = violation / Math.sqrt(normSq);
    if (efficacy < MIN_EFFICACY) return null;
    return { alpha, beta: betaX, efficacy };
}

/**
 * Lifted mixed-binary cover inequality (Gu-Nemhauser-Savelsbergh 1999; HiGHS).
 */
function liftMixedBinaryCover(
    intCoef: number[],
    cover: number[],
    lambda: number
): { coefs: Float64Array; rhs: number } | null {
    const n = intCoef.length;
    const coverFlag = new Uint8Array(n);
    for (const i of cover) coverFlag[i] = 1;
    cover.sort((a, b) => intCoef[b] - intCoef[a]);

    const S: number[] = [];
    let sum = 0;
    let p = cover.length;
    for (let i = 0; i < cover.length; i++) {
        if (intCoef[cover[i]] - lambda <= EPS) {
            p = i;
            break;
        }
        sum += intCoef[cover[i]];
        S.push(sum);
    }
    if (p === 0) return null;

    const phi = (a: number): number => {
        for (let i = 0; i < p; i++) {
            if (a <= S[i] - lambda) return i * lambda;
            if (a <= S[i]) return (i + 1) * lambda + (a - S[i]);
        }
        return p * lambda + (a - S[p - 1]);
    };

    const coefs = new Float64Array(n);
    let rhs = -lambda;
    for (let i = 0; i < n; i++) {
        if (coverFlag[i]) {
            const g = Math.min(intCoef[i], lambda);
            coefs[i] = g;
            rhs += g;
        } else {
            coefs[i] = phi(intCoef[i]);
        }
    }
    return { coefs, rhs };
}

/**
 * Lifted mixed-integer cover inequality (Atamtürk 2005; HiGHS).
 */
function liftMixedIntegerCover(
    intCoef: number[],
    intUpper: number[],
    intSol: number[],
    cover: number[],
    lambda: number
): { coefs: Float64Array; rhs: number } | null {
    const n = intCoef.length;
    const coversize = cover.length;
    const coverFlag = new Uint8Array(n);
    for (const i of cover) coverFlag[i] = 1;
    cover.sort((a, b) => intCoef[b] - intCoef[a]);

    const a: number[] = new Array(coversize);
    const u: number[] = new Array(coversize + 1);
    const m: number[] = new Array(coversize + 1);
    let usum = 0;
    let msum = 0;
    for (let c = 0; c < coversize; c++) {
        const i = cover[c];
        u[c] = usum;
        m[c] = msum;
        a[c] = intCoef[i];
        usum += intUpper[i];
        msum += intUpper[i] * a[c];
    }
    u[coversize] = usum;
    m[coversize] = msum;

    // Select pivot variable l in cover to maximize facet condition score.
    let lpos = -1;
    let bestCplusEnd = -1;
    let bestVal = 0;
    let bestAtUpper = true;

    for (let i = 0; i < coversize; i++) {
        const j = cover[i];
        const ub = intUpper[j];
        const atUpper = intSol[j] >= ub - FEASTOL;
        if (atUpper && !bestAtUpper) continue;

        const mju = ub * intCoef[j];
        const mu = mju - lambda;
        if (mu <= 10 * FEASTOL) continue;
        if (Math.abs(intCoef[j]) < 1000 * FEASTOL) continue;

        const mudival = mu / intCoef[j];
        if (Math.abs(mudival - Math.round(mudival)) < FEASTOL) continue;
        const eta = Math.ceil(mudival);
        const ulMinusEtaPlusOne = ub - eta + 1;
        const threshold = ulMinusEtaPlusOne * intCoef[j];

        // First index in descending `cover` with intCoef[cover[pos]] < threshold
        let cplusEnd = 0;
        while (cplusEnd < coversize && intCoef[cover[cplusEnd]] >= threshold) cplusEnd++;

        let mcplus = m[cplusEnd];
        if (i < cplusEnd) mcplus -= mju;
        const jlVal = mcplus + eta * intCoef[j];

        if (jlVal > bestVal || (!atUpper && bestAtUpper)) {
            lpos = i;
            bestCplusEnd = cplusEnd;
            bestVal = jlVal;
            bestAtUpper = atUpper;
        }
    }
    if (lpos === -1) return null;

    const l = cover[lpos];
    const al = intCoef[l];
    const upperl = intUpper[l];
    const mlu = upperl * al;
    const mu = mlu - lambda;
    if (mu <= 10 * FEASTOL || al <= 1e-6) return null;

    const cplusCover = cover.slice(0, bestCplusEnd);
    const cplusA = a.slice(0, bestCplusEnd);
    const cplusU = u.slice(0, bestCplusEnd + 1);
    const cplusM = m.slice(0, bestCplusEnd + 1);
    if (lpos < bestCplusEnd) {
        cplusA.splice(lpos, 1);
        cplusCover.splice(lpos, 1);
        cplusU.splice(lpos + 1, 1);
        cplusM.splice(lpos + 1, 1);
        for (let i = lpos + 1; i < bestCplusEnd; i++) {
            cplusU[i] -= upperl;
            cplusM[i] -= mlu;
        }
    }
    const cplusSize = cplusA.length;

    // Guard against huge upper-bound loops in gamma_l.
    let totalSteps = 0;
    for (let i = 0; i < cplusSize; i++) totalSteps += intUpper[cplusCover[i]] + 1;
    if (totalSteps > 4096) return null;

    const mudival = mu / al;
    const eta = Math.ceil(mudival);
    const r = Math.max(0, mu - Math.floor(mudival) * al);
    const ulMinusEtaPlusOne = upperl - eta + 1;
    const threshold = ulMinusEtaPlusOne * al;
    const kmin = Math.floor(eta - upperl - 0.5);
    const kmax = Math.floor(upperl - eta + 0.5);

    const phiL = (val: number): number => {
        let k = Math.min(Math.trunc(val / al), -1);
        for (; k >= kmin; k--) {
            if (val >= k * al + r) return val - (k + 1) * r;
            if (val >= k * al) return k * (al - r);
        }
        return kmin * (al - r);
    };

    const gammaL = (z: number): number => {
        for (let i = 0; i < cplusSize; i++) {
            const upperi = Math.round(intUpper[cplusCover[i]]);
            for (let h = 0; h <= upperi; h++) {
                const mih = cplusM[i] + h * cplusA[i];
                const uih = cplusU[i] + h;
                const mihPlusDelta = mih + cplusA[i] - threshold;
                if (z <= mihPlusDelta) {
                    return uih * ulMinusEtaPlusOne * (al - r);
                }
                let k = Math.trunc((z - mihPlusDelta) / al) - 1;
                if (k < 0) k = 0;
                for (; k <= kmax; k++) {
                    if (z <= mihPlusDelta + k * al + r) {
                        return (uih * ulMinusEtaPlusOne + k) * (al - r);
                    }
                    if (z <= mihPlusDelta + (k + 1) * al) {
                        return (
                            uih * ulMinusEtaPlusOne * (al - r) +
                            z -
                            mih -
                            cplusA[i] +
                            threshold -
                            (k + 1) * r
                        );
                    }
                }
            }
        }
        let p = Math.trunc((z - cplusM[cplusSize]) / al) - 1;
        if (p < 0) p = 0;
        const limit = p + 16;
        for (; p <= limit; p++) {
            if (z <= cplusM[cplusSize] + p * al + r) {
                return (cplusU[cplusSize] * ulMinusEtaPlusOne + p) * (al - r);
            }
            if (z <= cplusM[cplusSize] + (p + 1) * al) {
                return (
                    cplusU[cplusSize] * ulMinusEtaPlusOne * (al - r) +
                    z -
                    cplusM[cplusSize] -
                    (p + 1) * r
                );
            }
        }
        return (cplusU[cplusSize] * ulMinusEtaPlusOne + p) * (al - r);
    };

    const coefs = new Float64Array(n);
    let rhs = (upperl - eta) * r - lambda;
    for (let i = 0; i < n; i++) {
        if (coverFlag[i]) {
            const g = -phiL(-intCoef[i]);
            coefs[i] = g;
            rhs += g * intUpper[i];
        } else {
            coefs[i] = gammaL(intCoef[i]);
        }
    }
    return { coefs, rhs };
}
