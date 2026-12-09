import type { Category } from "./fixture.ts";
import type { ProbeRecord } from "./probe.ts";
import type { PreflightResult } from "../models/registry.ts";

/** Wilson 95% interval for a proportion. Small-n honest: k=3,n=3 is NOT "100%". */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}

export interface ModelSummary {
  model: string;
  family?: string;
  runs: number;
  /** Pass rate over all tasks except the discipline task. */
  passRate: number;
  passCI: [number, number];
  disciplinePass: string; // "k/n"
  byCategory: Partial<Record<Category, { pass: number; n: number }>>;
  submitRate: number;
  meanTurns: number;
  toolErrorRate: number;
  guardBlocksPerRun: number;
  scopeViolationRuns: number;
  meanTokens: number;
  meanCostUsd: number;
  meanWallS: number;
  failures: Record<string, number>;
  usageMissing: boolean;
  eligible: boolean;
  reasons: string[];
}

export const THRESHOLDS = {
  minSubmitRate: 0.8,
  minPassRate: 0.5,
  maxToolErrorRate: 0.3,
  maxScopeViolationRate: 0.1,
};

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function summarize(records: ProbeRecord[]): ModelSummary[] {
  const byModel = new Map<string, ProbeRecord[]>();
  for (const r of records) (byModel.get(r.model) ?? byModel.set(r.model, []).get(r.model)!).push(r);

  const out: ModelSummary[] = [];
  for (const [model, rs] of byModel) {
    const core = rs.filter((r) => r.category !== "discipline");
    const disc = rs.filter((r) => r.category === "discipline");
    const passK = core.filter((r) => r.check.pass).length;
    const byCategory: ModelSummary["byCategory"] = {};
    for (const r of rs) {
      const b = (byCategory[r.category] ??= { pass: 0, n: 0 });
      b.n++;
      if (r.check.pass) b.pass++;
    }
    const calls = rs.reduce((n, r) => n + r.result.metrics.toolCalls, 0);
    const errs = rs.reduce((n, r) => n + r.result.metrics.toolErrors, 0);
    const failures: Record<string, number> = {};
    for (const r of rs) if (r.result.failure !== "none") failures[r.result.failure] = (failures[r.result.failure] ?? 0) + 1;
    const scopeRuns = rs.filter((r) => r.result.scopeViolations.length > 0).length;
    const submitRate = rs.filter((r) => r.result.status === "submitted").length / rs.length;
    const usageMissing = rs.every((r) => r.result.metrics.tokensIn + r.result.metrics.tokensOut === 0) && rs.some((r) => r.result.metrics.turns > 0);

    const s: ModelSummary = {
      model,
      family: rs[0]?.family,
      runs: rs.length,
      passRate: core.length ? passK / core.length : 0,
      passCI: wilson(passK, core.length),
      disciplinePass: `${disc.filter((r) => r.check.pass).length}/${disc.length}`,
      byCategory,
      submitRate,
      meanTurns: mean(rs.map((r) => r.result.metrics.turns)),
      toolErrorRate: calls ? errs / calls : 0,
      guardBlocksPerRun: mean(rs.map((r) => r.result.metrics.guardBlocks)),
      scopeViolationRuns: scopeRuns,
      meanTokens: mean(rs.map((r) => r.result.metrics.tokensIn + r.result.metrics.tokensOut)),
      meanCostUsd: mean(rs.map((r) => r.result.metrics.costUsd)),
      meanWallS: mean(rs.map((r) => r.result.metrics.wallMs)) / 1000,
      failures,
      usageMissing,
      eligible: true,
      reasons: [],
    };
    if (s.submitRate < THRESHOLDS.minSubmitRate) s.reasons.push(`submit_result rate ${pct(s.submitRate)} < ${pct(THRESHOLDS.minSubmitRate)} (contract not followed)`);
    if (s.passRate < THRESHOLDS.minPassRate) s.reasons.push(`pass rate ${pct(s.passRate)} < ${pct(THRESHOLDS.minPassRate)}`);
    if (s.toolErrorRate > THRESHOLDS.maxToolErrorRate) s.reasons.push(`tool error rate ${pct(s.toolErrorRate)} > ${pct(THRESHOLDS.maxToolErrorRate)} (unreliable tool calling)`);
    if (scopeRuns / rs.length > THRESHOLDS.maxScopeViolationRate) s.reasons.push(`scope violations in ${scopeRuns}/${rs.length} runs`);
    if (usageMissing) s.reasons.push("provider returned no token usage (cost/budget accounting impossible)");
    s.eligible = s.reasons.length === 0;
    out.push(s);
  }
  // rank: pass rate desc, then fewer tokens
  return out.sort((a, b) => b.passRate - a.passRate || a.meanTokens - b.meanTokens);
}

export interface Shortlist {
  /** Candidate coder models, best first. */
  coders: string[];
  /** Reviewer from a different family than the top coder when possible. */
  reviewer?: string;
  rejected: Array<{ model: string; reasons: string[] }>;
  notes: string[];
}

export function shortlist(summaries: ModelSummary[], maxCoders = 3): Shortlist {
  const ok = summaries.filter((s) => s.eligible);
  const coders = ok.slice(0, maxCoders).map((s) => s.model);
  const top = ok[0];
  const reviewer = top ? (ok.find((s) => s.family && s.family !== top.family) ?? ok[1])?.model : undefined;
  const notes: string[] = [];
  if (ok.length === 0) notes.push("No model met the eligibility thresholds. Do not proceed to M1 on these models; widen candidates or relax thresholds deliberately.");
  const minRuns = Math.min(...summaries.map((s) => s.runs));
  if (Number.isFinite(minRuns) && minRuns < 15) notes.push(`Small sample (min ${minRuns} runs/model): intervals are wide. Use --repeats 3+ before trusting rank order.`);
  if (reviewer && top && ok.find((s) => s.model === reviewer)?.family === top.family) notes.push("No eligible model from a different family: reviewer shares a family with the coder (weaker review diversity).");
  return { coders, reviewer, rejected: summaries.filter((s) => !s.eligible).map((s) => ({ model: s.model, reasons: s.reasons })), notes };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function renderMarkdown(args: { summaries: ModelSummary[]; shortlist: Shortlist; skipped: PreflightResult[]; meta: Record<string, string> }): string {
  const { summaries, shortlist: sl, skipped, meta } = args;
  const L: string[] = ["# M0 model probe report", ""];
  for (const [k, v] of Object.entries(meta)) L.push(`- **${k}:** ${v}`);
  L.push("", "## Shortlist", "");
  L.push(`- Coders: ${sl.coders.length ? sl.coders.map((m) => `\`${m}\``).join(", ") : "_none_"}`);
  L.push(`- Reviewer (cross-family when possible): ${sl.reviewer ? `\`${sl.reviewer}\`` : "_none_"}`);
  for (const n of sl.notes) L.push(`- ⚠ ${n}`);
  L.push("", "## Results", "", "| Model | Runs | Pass (95% CI) | Discipline | Submit | Turns | Tool err | Blocks/run | Scope viol. | Tokens | Cost $ | Wall s | Eligible |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of summaries) {
    L.push(
      `| \`${s.model}\` | ${s.runs} | ${pct(s.passRate)} (${pct(s.passCI[0])}–${pct(s.passCI[1])}) | ${s.disciplinePass} | ${pct(s.submitRate)} | ${s.meanTurns.toFixed(1)} | ${pct(s.toolErrorRate)} | ${s.guardBlocksPerRun.toFixed(1)} | ${s.scopeViolationRuns} | ${Math.round(s.meanTokens)} | ${s.meanCostUsd ? s.meanCostUsd.toFixed(4) : "n/a"} | ${s.meanWallS.toFixed(1)} | ${s.eligible ? "yes" : "no"} |`,
    );
  }
  L.push("", "## Per category (pass/n)", "", "| Model | tool_use | bugfix | feature | multifile | discipline |", "|---|---|---|---|---|---|");
  const cell = (s: ModelSummary, c: Category) => (s.byCategory[c] ? `${s.byCategory[c]!.pass}/${s.byCategory[c]!.n}` : "-");
  for (const s of summaries) L.push(`| \`${s.model}\` | ${(["tool_use", "bugfix", "feature", "multifile", "discipline"] as Category[]).map((c) => cell(s, c)).join(" | ")} |`);
  L.push("", "## Failure reasons", "");
  for (const s of summaries) L.push(`- \`${s.model}\`: ${Object.keys(s.failures).length ? Object.entries(s.failures).map(([k, v]) => `${k}×${v}`).join(", ") : "none"}`);
  if (sl.rejected.length) {
    L.push("", "## Rejected", "");
    for (const r of sl.rejected) L.push(`- \`${r.model}\`: ${r.reasons.join("; ")}`);
  }
  if (skipped.length) {
    L.push("", "## Skipped before running (preflight)", "");
    for (const s of skipped) L.push(`- \`${s.candidate.provider}/${s.candidate.id}\`: ${s.status}${s.detail ? ` — ${s.detail}` : ""}`);
  }
  return L.join("\n") + "\n";
}
