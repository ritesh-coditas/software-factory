import { wilson } from "../spike/report.ts";

export { wilson };

/** Small deterministic PRNG (mulberry32): the same seed gives the same bootstrap in tests and reports. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Rate {
  k: number;
  n: number;
  p: number;
  lo: number;
  hi: number;
}
export function rate(k: number, n: number): Rate {
  const [lo, hi] = wilson(k, n);
  return { k, n, p: n === 0 ? 0 : k / n, lo, hi };
}
export const fmtRate = (r: Rate): string => `${r.k}/${r.n} = ${(r.p * 100).toFixed(1)}% (Wilson95 ${(r.lo * 100).toFixed(1)}-${(r.hi * 100).toFixed(1)}%)`;

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const quantile = (sorted: number[], q: number) => {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
};

export interface Observation {
  /** Resampling unit: the case id. Repeated runs of one case are ONE cluster, never independent draws. */
  cluster: string;
  x: number;
}

/**
 * Cluster bootstrap CI of the mean: resample whole clusters with replacement (cases, not runs), so repeated runs on the
 * same case do not shrink the interval. Percentile interval.
 */
export function clusterBootstrapCI(obs: Observation[], opts: { iters?: number; seed?: number; alpha?: number } = {}): { mean: number; lo: number; hi: number; clusters: number } {
  const iters = opts.iters ?? 2000;
  const alpha = opts.alpha ?? 0.05;
  const rnd = mulberry32(opts.seed ?? 1);
  const by = new Map<string, number[]>();
  for (const o of obs) (by.get(o.cluster) ?? by.set(o.cluster, []).get(o.cluster)!).push(o.x);
  const groups = [...by.values()];
  if (groups.length === 0) return { mean: 0, lo: 0, hi: 0, clusters: 0 };
  const point = mean(obs.map((o) => o.x));
  const draws: number[] = [];
  for (let i = 0; i < iters; i++) {
    let sum = 0;
    let cnt = 0;
    for (let j = 0; j < groups.length; j++) {
      const g = groups[Math.floor(rnd() * groups.length)]!;
      for (const x of g) {
        sum += x;
        cnt++;
      }
    }
    draws.push(cnt ? sum / cnt : 0);
  }
  draws.sort((a, b) => a - b);
  return { mean: point, lo: quantile(draws, alpha / 2), hi: quantile(draws, 1 - alpha / 2), clusters: groups.length };
}

/** Exact two-sided McNemar test on the discordant pairs (binomial, p = 0.5). */
export function mcnemarExact(onlyA: number, onlyB: number): number {
  const n = onlyA + onlyB;
  if (n === 0) return 1;
  const k = Math.min(onlyA, onlyB);
  // P(X <= k) for X ~ Binomial(n, 0.5), doubled; computed in log space to stay stable for larger n
  let lp = -n * Math.LN2;
  let acc = 0;
  let logC = 0; // log C(n, 0)
  for (let i = 0; i <= k; i++) {
    if (i > 0) logC += Math.log((n - i + 1) / i);
    acc += Math.exp(lp + logC);
  }
  return Math.min(1, 2 * acc);
}

export interface PairedResult {
  /** Cases present in both arms. */
  n: number;
  bothPass: number;
  bothFail: number;
  onlyA: number;
  onlyB: number;
  /** passRate(A) - passRate(B) over the paired cases. */
  diff: number;
  diffLo: number;
  diffHi: number;
  mcnemarP: number;
}

/**
 * Paired comparison of two arms on the SAME cases. Each input maps caseId -> pass (a case with several runs is passed by
 * the caller as its per-case pass fraction in [0,1]; discordance is counted on `>= 0.5` vs `< 0.5` for the test, the
 * bootstrap uses the fractions themselves).
 */
export function pairedCompare(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>, opts: { iters?: number; seed?: number } = {}): PairedResult {
  const ids = [...a.keys()].filter((id) => b.has(id)).sort();
  let bothPass = 0;
  let bothFail = 0;
  let onlyA = 0;
  let onlyB = 0;
  const diffs: Observation[] = [];
  for (const id of ids) {
    const pa = a.get(id)!;
    const pb = b.get(id)!;
    const ha = pa >= 0.5;
    const hb = pb >= 0.5;
    if (ha && hb) bothPass++;
    else if (!ha && !hb) bothFail++;
    else if (ha) onlyA++;
    else onlyB++;
    diffs.push({ cluster: id, x: pa - pb });
  }
  const ci = clusterBootstrapCI(diffs, opts);
  return { n: ids.length, bothPass, bothFail, onlyA, onlyB, diff: ci.mean, diffLo: ci.lo, diffHi: ci.hi, mcnemarP: mcnemarExact(onlyA, onlyB) };
}

export function percentile(xs: number[], q: number): number {
  return quantile([...xs].sort((x, y) => x - y), q);
}
