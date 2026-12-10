import fs from "node:fs";
import path from "node:path";
import type { PipelineEvalRecord, Arm } from "./pipeline.ts";
import { clusterBootstrapCI, fmtRate, pairedCompare, percentile, rate, type Rate } from "./stats.ts";

export interface ArmSummary {
  arm: Arm;
  runs: number;
  /** Harness failures (excluded from yield denominators would hide problems: they are COUNTED as non-yield and reported). */
  harnessErrors: number;
  cases: number;
  /** P1: reached awaiting_merge AND mergeable, over all runs. */
  yield: Rate;
  /** P2: mergeable | reached awaiting_merge. */
  precision: Rate;
  falseAccepts: number;
  reached: number;
  escalationRate: Rate;
  escalatedAt: Record<string, number>;
  tokens: { mean: number; p50: number; p95: number };
  usd: { total: number; mean: number };
  wallS: { p50: number; p95: number };
  rateLimited: { llm: number; worker: number };
  /** Cluster-bootstrap CI of per-case yield (cases, not runs, are the resampling unit). */
  yieldBootstrap: { mean: number; lo: number; hi: number };
  perStageTokens: Record<string, { calls: number; tokens: number }>;
  /** F4: empty / cut-off replies over JSON model calls (every stage except the pi worker). */
  emptyContent: { empty: number; calls: number; rate: number };
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function summarizeArm(records: PipelineEvalRecord[], arm: Arm): ArmSummary {
  const rs = records.filter((r) => r.arm === arm);
  const reached = rs.filter((r) => r.reachedAwaitingMerge);
  const mergeable = rs.filter((r) => r.mergeable);
  const escalated = rs.filter((r) => r.terminal === "escalated");
  const escalatedAt: Record<string, number> = {};
  for (const r of escalated) escalatedAt[r.escalatedAt ?? "unknown"] = (escalatedAt[r.escalatedAt ?? "unknown"] ?? 0) + 1;
  const tok = rs.map((r) => r.tokensIn + r.tokensOut);
  const perStageTokens: ArmSummary["perStageTokens"] = {};
  for (const r of rs) for (const [s, u] of Object.entries(r.perStage)) {
    const p = (perStageTokens[s] ??= { calls: 0, tokens: 0 });
    p.calls += u.calls;
    p.tokens += u.tokensIn + u.tokensOut;
  }
  let emptyN = 0;
  let jsonCalls = 0;
  for (const r of rs) {
    for (const [stage, u] of Object.entries(r.perStage)) {
      if (stage === "implement" || stage === "worker") continue;
      jsonCalls += u.calls;
      emptyN += u.emptyContent ?? 0;
    }
  }
  const boot = clusterBootstrapCI(rs.map((r) => ({ cluster: r.caseId, x: r.mergeable ? 1 : 0 })));
  return {
    arm,
    runs: rs.length,
    harnessErrors: rs.filter((r) => r.harnessError).length,
    cases: new Set(rs.map((r) => r.caseId)).size,
    yield: rate(mergeable.length, rs.length),
    precision: rate(mergeable.length, reached.length),
    falseAccepts: reached.length - mergeable.length,
    reached: reached.length,
    escalationRate: rate(escalated.length, rs.length),
    escalatedAt,
    tokens: { mean: mean(tok), p50: percentile(tok, 0.5), p95: percentile(tok, 0.95) },
    usd: { total: rs.reduce((a, r) => a + r.usd, 0), mean: mean(rs.map((r) => r.usd)) },
    wallS: { p50: percentile(rs.map((r) => r.wallMs / 1000), 0.5), p95: percentile(rs.map((r) => r.wallMs / 1000), 0.95) },
    rateLimited: { llm: rs.reduce((a, r) => a + r.rateLimited.llm, 0), worker: rs.reduce((a, r) => a + r.rateLimited.worker, 0) },
    yieldBootstrap: { mean: boot.mean, lo: boot.lo, hi: boot.hi },
    perStageTokens,
    emptyContent: { empty: emptyN, calls: jsonCalls, rate: jsonCalls ? emptyN / jsonCalls : 0 },
  };
}

/** Per-case pass fraction for one arm (a case with several repeats contributes its fraction, never several rows). */
export function perCasePass(records: PipelineEvalRecord[], arm: Arm): Map<string, number> {
  const by = new Map<string, number[]>();
  for (const r of records) if (r.arm === arm) (by.get(r.caseId) ?? by.set(r.caseId, []).get(r.caseId)!).push(r.mergeable ? 1 : 0);
  return new Map([...by].map(([k, v]) => [k, mean(v)]));
}

export interface KCriterion {
  id: string;
  fired: boolean;
  evaluable: boolean;
  text: string;
}

/**
 * Pre-registered kill criteria that E0 can evaluate (PLAN-PHASE2 §9, K1-K3). Reported mechanically; whether to act is the
 * human's call. Never evaluated on the held-out set.
 */
export function evaluateKillCriteria(records: PipelineEvalRecord[]): KCriterion[] {
  const A = summarizeArm(records, "A");
  const B = summarizeArm(records, "B");
  const C = summarizeArm(records, "C");
  const out: KCriterion[] = [];
  const has = (s: ArmSummary) => s.runs > 0;

  if (has(A) && has(B)) {
    const fired = B.yield.p <= A.yield.p && !(B.precision.p >= A.precision.p + 0.1);
    out.push({ id: "K1", evaluable: true, fired, text: `Arm B yield ${(B.yield.p * 100).toFixed(1)}% vs Arm A pass ${(A.yield.p * 100).toFixed(1)}%; B precision ${(B.precision.p * 100).toFixed(1)}% vs A ${(A.precision.p * 100).toFixed(1)}%. Fires when B yield <= A and B precision is not >= 10 pts better.` });
  } else out.push({ id: "K1", evaluable: false, fired: false, text: "needs arms A and B" });

  if (has(C)) {
    const enough = C.cases >= 20;
    out.push({ id: "K2", evaluable: enough, fired: enough && C.yield.p < 0.25, text: `Arm C (oracle tests) yield ${fmtRate(C.yield)} on ${C.cases} cases. Fires when < 25% on >= 20 cases${enough ? "" : " (fewer than 20 cases: not evaluable yet)"}.` });
  } else out.push({ id: "K2", evaluable: false, fired: false, text: "needs arm C" });

  if (has(B) && has(C)) {
    const fired = C.yield.p >= 2 * B.yield.p && C.yield.p > 0;
    out.push({ id: "K3", evaluable: true, fired, text: `Arm C yield ${(C.yield.p * 100).toFixed(1)}% vs Arm B ${(B.yield.p * 100).toFixed(1)}%. Fires when C >= 2x B (test author / spec is the bottleneck).` });
  } else out.push({ id: "K3", evaluable: false, fired: false, text: "needs arms B and C" });
  return out;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function renderPipelineReport(records: PipelineEvalRecord[], meta: { date: string; note?: string } = { date: new Date().toISOString() }): string {
  const arms = (["A", "B", "C"] as const).filter((a) => records.some((r) => r.arm === a));
  const sums = arms.map((a) => summarizeArm(records, a));
  const L: string[] = [];
  L.push(`# Pipeline eval report`, "", `Date: ${meta.date}`, meta.note ? `Note: ${meta.note}` : "", "");
  const stamps = [...new Set(records.map((r) => (r.stamp ? `${r.stamp.configHash}/${r.stamp.promptHash}` : "none")))];
  L.push(`Config/prompt stamps seen: ${stamps.join(", ")} (a mixed report means the config changed mid-run)`, "");
  L.push(`Spec gate: **auto-approved by the harness** in arms B and C (pessimistic: a human would catch bad specs). Cost and wall time are reported, not gated.`, "");
  L.push("## Per arm", "", "| arm | runs (cases) | yield P1 | precision P2 | false accepts | escalation rate | harness errors | tokens mean / p50 / p95 | $ total | wall p50 / p95 | 429 llm/worker |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of sums) {
    L.push(`| ${s.arm} | ${s.runs} (${s.cases}) | ${fmtRate(s.yield)} | ${s.reached ? fmtRate(s.precision) : "n/a (nothing delivered)"} | ${s.falseAccepts} of ${s.reached} | ${fmtRate(s.escalationRate)} | ${s.harnessErrors} | ${Math.round(s.tokens.mean)} / ${Math.round(s.tokens.p50)} / ${Math.round(s.tokens.p95)} | ${s.usd.total.toFixed(4)} | ${s.wallS.p50.toFixed(0)}s / ${s.wallS.p95.toFixed(0)}s | ${s.rateLimited.llm}/${s.rateLimited.worker} |`);
  }
  L.push("", "Yield bootstrap (resampling unit = case): " + sums.map((s) => `${s.arm} ${pct(s.yieldBootstrap.mean)} [${pct(s.yieldBootstrap.lo)}, ${pct(s.yieldBootstrap.hi)}]`).join("; "), "");
  L.push(`Empty-content rate (JSON calls whose reply was empty / cut off at max_tokens; tune per-role maxTokens, see docs/PHASE2-E0.md): ` + sums.map((s) => `${s.arm} ${s.emptyContent.calls ? `${s.emptyContent.empty}/${s.emptyContent.calls} (${pct(s.emptyContent.rate)})` : "n/a (no JSON calls)"}`).join("; "), "");
  const valid = records.filter((r) => !r.harnessError).length;
  L.push(`Valid runs: ${valid}/${records.length} (${pct(records.length ? valid / records.length : 1)}); target >= 95%. Harness errors count as non-yield above and are never dropped.`, "");

  for (const s of sums) {
    if (s.arm === "A") continue;
    const esc = Object.entries(s.escalatedAt).sort((a, b) => b[1] - a[1]);
    L.push(`### Arm ${s.arm}: where it escalated`, "", esc.length ? esc.map(([k, v]) => `- ${k}: ${v}`).join("\n") : "- (no escalations)", "");
    const st = Object.entries(s.perStageTokens).sort((a, b) => b[1].tokens - a[1].tokens);
    if (st.length) L.push(`Tokens by stage: ${st.map(([k, v]) => `${k} ${v.tokens} (${v.calls} calls)`).join(", ")}`, "");
  }

  L.push("## Paired comparisons (same cases)", "", "| comparison | paired cases | only first passes | only second passes | diff (first - second) | bootstrap 95% | McNemar exact p |", "|---|---|---|---|---|---|---|");
  const pairs: Array<[Arm, Arm]> = [["B", "A"], ["C", "B"], ["C", "A"]];
  for (const [x, y] of pairs) {
    if (!arms.includes(x) || !arms.includes(y)) continue;
    const p = pairedCompare(perCasePass(records, x), perCasePass(records, y));
    L.push(`| ${x} vs ${y} | ${p.n} | ${p.onlyA} | ${p.onlyB} | ${(p.diff * 100).toFixed(1)} pts | [${(p.diffLo * 100).toFixed(1)}, ${(p.diffHi * 100).toFixed(1)}] | ${p.mcnemarP.toFixed(3)} |`);
  }
  L.push("", "## Kill criteria (PLAN-PHASE2 §9), mechanical reading", "");
  for (const k of evaluateKillCriteria(records)) L.push(`- **${k.id}** ${!k.evaluable ? "not evaluable" : k.fired ? "FIRED" : "not fired"}: ${k.text}`);
  L.push("", "Reads: A≈C≫B → fix spec/tests (M8); A≈B≈C≈low → model problem; B≤A → collapse the pipeline. Decisions belong in docs/PHASE2-E0.md.", "");
  return L.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

export function writePipelineReport(outDir: string, records: PipelineEvalRecord[], meta?: { date: string; note?: string }): string {
  const file = path.join(outDir, "pipeline-report.md");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(file, renderPipelineReport(records, meta));
  return file;
}

export function loadPipelineRecords(file: string): PipelineEvalRecord[] {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as PipelineEvalRecord);
}
