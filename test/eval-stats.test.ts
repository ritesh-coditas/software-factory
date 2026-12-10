import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EvalCaseSchema, saveCases, type EvalCase } from "../src/eval/cases.ts";
import { createTokenBucket, type Clock } from "../src/eval/limiter.ts";
import { bucketOf, freezeHeldout, loadCasesGuarded, splitCases, verifyFrozen } from "../src/eval/split.ts";
import { clusterBootstrapCI, mcnemarExact, mulberry32, pairedCompare, percentile, rate, wilson } from "../src/eval/stats.ts";
import { computeStamp, promptHash, stableJson } from "../src/pipeline/stamp.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory eval stats "));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("stats", () => {
  it("wilson matches known values", () => {
    const [lo, hi] = wilson(12, 15);
    expect(lo).toBeCloseTo(0.5481, 3);
    expect(hi).toBeCloseTo(0.9295, 3);
    expect(wilson(0, 0)).toEqual([0, 1]);
    const r = rate(10, 24);
    expect(r.p).toBeCloseTo(0.4167, 3);
    expect(r.lo).toBeCloseTo(0.2455, 2); // the plan's "Wilson lower bound ~0.25" for 10/24
  });

  it("mcnemar exact two-sided p", () => {
    expect(mcnemarExact(0, 0)).toBe(1);
    expect(mcnemarExact(3, 3)).toBe(1);
    expect(mcnemarExact(0, 5)).toBeCloseTo(0.0625, 6);
    expect(mcnemarExact(1, 9)).toBeCloseTo(0.021484, 5);
    expect(mcnemarExact(9, 1)).toBeCloseTo(0.021484, 5);
  });

  it("prng and bootstrap are deterministic for a seed", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    const obs = Array.from({ length: 20 }, (_, i) => ({ cluster: `c${i}`, x: i % 2 }));
    expect(clusterBootstrapCI(obs, { seed: 3 })).toEqual(clusterBootstrapCI(obs, { seed: 3 }));
  });

  it("cluster bootstrap: repeats of one case do not shrink the interval", () => {
    // 10 cases, half pass; 1 run each vs 5 identical runs each: same clusters => same width, unlike a naive per-run interval
    const one = Array.from({ length: 10 }, (_, i) => ({ cluster: `c${i}`, x: i < 5 ? 1 : 0 }));
    const five = one.flatMap((o) => Array.from({ length: 5 }, () => o));
    const w1 = clusterBootstrapCI(one, { seed: 1 });
    const w5 = clusterBootstrapCI(five, { seed: 1 });
    expect(w5.clusters).toBe(10);
    expect(w5.hi - w5.lo).toBeGreaterThan(0.3);
    expect(Math.abs(w5.hi - w5.lo - (w1.hi - w1.lo))).toBeLessThan(0.1);
    expect(wilson(25, 50)[1] - wilson(25, 50)[0]).toBeLessThan(w5.hi - w5.lo); // naive Wilson over runs would be overconfident
  });

  it("pairedCompare counts concordant/discordant cases and ignores unpaired ones", () => {
    const a = new Map([["x", 1], ["y", 1], ["z", 0], ["w", 0], ["only-a", 1]]);
    const b = new Map([["x", 1], ["y", 0], ["z", 0], ["w", 1], ["only-b", 1]]);
    const p = pairedCompare(a, b, { seed: 1 });
    expect(p).toMatchObject({ n: 4, bothPass: 1, bothFail: 1, onlyA: 1, onlyB: 1 });
    expect(p.diff).toBeCloseTo(0, 6);
    expect(p.mcnemarP).toBe(1);
  });

  it("percentile interpolates", () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([5], 0.95)).toBe(5);
  });
});

describe("token bucket (fake clock)", () => {
  function fake(): Clock & { t: number; sleeps: number[] } {
    const c = {
      t: 0,
      sleeps: [] as number[],
      now: () => c.t,
      sleep: async (ms: number) => {
        c.sleeps.push(ms);
        c.t += ms;
      },
    };
    return c;
  }

  it("bursts, then spaces requests at the sustained rate", async () => {
    const clock = fake();
    const b = createTokenBucket({ perMinute: 60, burst: 2, clock }); // 1/s
    const stamps: number[] = [];
    for (let i = 0; i < 5; i++) {
      await b.acquire();
      stamps.push(clock.t);
    }
    expect(stamps.slice(0, 2)).toEqual([0, 0]); // burst of 2
    expect(stamps.slice(2)).toEqual([1000, 2000, 3000]); // then 1 per second
    expect(b.granted).toBe(5);
  });

  it("serves concurrent callers one at a time, in arrival order", async () => {
    const clock = fake();
    const b = createTokenBucket({ perMinute: 30, burst: 1, clock }); // 1 per 2 s
    const order: number[] = [];
    await Promise.all([0, 1, 2, 3].map((i) => b.acquire().then(() => order.push(i))));
    expect(order).toEqual([0, 1, 2, 3]);
    expect(clock.t).toBe(6000);
  });

  it("rejects a non-positive rate", () => {
    expect(() => createTokenBucket({ perMinute: 0 })).toThrow();
  });
});

function mkCase(repo: string, i: number): EvalCase {
  return EvalCaseSchema.parse({
    id: `${repo}-${i}`,
    repoName: repo,
    repoPath: "/x",
    baseSha: "a".repeat(40),
    fixSha: "b".repeat(40),
    subject: "fix",
    ticket: "Fix the thing that is broken in the code base.",
    srcFiles: ["src/a.js"],
    srcLines: 3,
    hiddenTests: [{ path: "test/a.test.js", status: "A" }],
    runnableTests: ["test/a.test.js"],
    testCmd: "node --test {files}",
    whitelist: ["src/**"],
    protectedFiles: [],
    validation: { baseFailed: true, fixPassed: true, baseTail: "" },
    collectedAt: "2026-12-10T00:00:00Z",
  });
}

describe("dev / held-out split + freeze", () => {
  const cases = [...Array.from({ length: 10 }, (_, i) => mkCase("alpha", i)), ...Array.from({ length: 10 }, (_, i) => mkCase("beta", i))];

  it("is deterministic, order-independent, disjoint, and gives every repo a share of both sets", () => {
    const a = splitCases(cases, { heldoutFraction: 0.4, seed: "s" });
    const b = splitCases([...cases].reverse(), { heldoutFraction: 0.4, seed: "s" });
    expect(new Set(a.heldout.map((c) => c.id))).toEqual(new Set(b.heldout.map((c) => c.id)));
    expect(a.heldout.length + a.dev.length).toBe(20);
    expect(a.heldout.filter((c) => c.repoName === "alpha")).toHaveLength(4);
    expect(a.heldout.filter((c) => c.repoName === "beta")).toHaveLength(4);
    expect(a.dev.some((c) => a.heldout.some((h) => h.id === c.id))).toBe(false);
    const other = splitCases(cases, { heldoutFraction: 0.4, seed: "different" });
    expect(new Set(other.heldout.map((c) => c.id))).not.toEqual(new Set(a.heldout.map((c) => c.id)));
    expect(bucketOf("x", "s")).toBe(bucketOf("x", "s"));
  });

  it("a single-case repo never goes entirely to held-out", () => {
    const s = splitCases([mkCase("solo", 1)], { heldoutFraction: 0.9, seed: "s" });
    expect(s.heldout).toHaveLength(0);
    expect(s.dev).toHaveLength(1);
  });

  it("freezes once with a hash; tampering and re-freezing are caught; the loader refuses it without --final", () => {
    const { heldout, dev } = splitCases(cases, { heldoutFraction: 0.4, seed: "s" });
    const hFile = path.join(tmp, "cases-heldout.jsonl");
    const dFile = path.join(tmp, "cases-dev.jsonl");
    const info = freezeHeldout(hFile, heldout);
    saveCases(dFile, dev);
    expect(info.cases).toBe(8);
    expect(verifyFrozen(hFile).ok).toBe(true);
    expect(() => freezeHeldout(hFile, heldout)).toThrow(/already frozen/);
    expect(() => loadCasesGuarded([hFile])).toThrow(/held-out set/);
    expect(loadCasesGuarded([dFile])).toHaveLength(12);
    expect(loadCasesGuarded([hFile], { allowHeldout: true })).toHaveLength(8);
    fs.appendFileSync(hFile, "\n");
    expect(verifyFrozen(hFile).ok).toBe(false);
    expect(() => loadCasesGuarded([hFile], { allowHeldout: true })).toThrow(/modified after freezing/);
  });
});

describe("run stamp", () => {
  it("stableJson ignores key order; stamp changes with config and not with order", () => {
    expect(stableJson({ a: 1, b: { c: 2, d: [1, 2] } })).toBe(stableJson({ b: { d: [1, 2], c: 2 }, a: 1 }));
    expect(computeStamp({ x: 1, y: 2 }).configHash).toBe(computeStamp({ y: 2, x: 1 }).configHash);
    expect(computeStamp({ x: 1 }).configHash).not.toBe(computeStamp({ x: 2 }).configHash);
    expect(computeStamp({}).promptHash).toMatch(/^[0-9a-f]{12}$/);
  });

  it("promptHash covers prompt files and ignores CRLF vs LF", () => {
    const d = fs.mkdtempSync(path.join(tmp, "ph"));
    fs.writeFileSync(path.join(d, "a.ts"), "line1\nline2\n");
    const lf = promptHash(d, ["a.ts"]);
    fs.writeFileSync(path.join(d, "a.ts"), "line1\r\nline2\r\n");
    expect(promptHash(d, ["a.ts"])).toBe(lf);
    fs.writeFileSync(path.join(d, "a.ts"), "line1\nCHANGED\n");
    expect(promptHash(d, ["a.ts"])).not.toBe(lf);
  });
});
