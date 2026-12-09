import type { PreflightResult } from "../models/registry.ts";
import { wilson } from "../spike/report.ts";
import type { EvalRecord } from "./run.ts";

/** Deterministic PRNG so reports are reproducible. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Cluster bootstrap: resample CASES (not runs) because repeats of one case are not independent.
 * A run-level Wilson interval would look tighter than the data justify.
 */
export function clusterBootstrapCI(perCase: number[], iters = 2000, seed = 1): [number, number] {
  if (!perCase.length) return [0, 1];
  const rnd = mulberry32(seed);
  const means: number[] = [];
  for (let i = 0; i < iters; i++) {
    let s = 0;
    for (let j = 0; j < perCase.length; j++) s += perCase[Math.floor(rnd() * perCase.length)]!;
    means.push(s / perCase.length);
  }
  means.sort((x, y) => x - y);
  return [means[Math.floor(0.025 * iters)]!, means[Math.min(iters - 1, Math.floor(0.975 * iters))]!];
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export interface EvalModelSummary {
  model: string;
  family?: string;
  runs: number;
  cases: number;
  passes: number;
  /** pass@1: mean over cases of (passes / reps). */
  pass1: number;
  pass1CI: [number, number]; // cluster bootstrap over cases
  pass1WilsonRuns: [number, number]; // naive run-level, shown for comparison only
  /** Fraction of cases solved at least once in the repeats (an upper bound for best-of-N, NOT a ranked selection). */
  anyOfN: number;
  anyOfNCI: [number, number]; // Wilson over cases
  solvedCases: string[];
  testsPassButContract: number;
  regressionFails: number;
  submitRate: number;
  scopeViolationRuns: number;
  meanTurns: number;
  meanTokens: number;
  meanCostUsd: number;
  meanWallS: number;
  failures: Record<string, number>;
  usageMissing: boolean;
}

export function summarizeEval(records: EvalRecord[]): EvalModelSummary[] {
  const byModel = new Map<string, EvalRecord[]>();
  for (const r of records) (byModel.get(r.model) ?? byModel.set(r.model, []).get(r.model)!).push(r);

  const out: EvalModelSummary[] = [];
  for (const [model, rs] of byModel) {
    const byCase = new Map<string, EvalRecord[]>();
    for (const r of rs) (byCase.get(r.caseId) ?? byCase.set(r.caseId, []).get(r.caseId)!).push(r);
    const perCase = [...byCase.values()].map((g) => g.filter((r) => r.outcome.pass).length / g.length);
    const solved = [...byCase.entries()].filter(([, g]) => g.some((r) => r.outcome.pass)).map(([id]) => id);
    const passes = rs.filter((r) => r.outcome.pass).length;
    const failures: Record<string, number> = {};
    for (const r of rs) if (r.result.failure !== "none") failures[r.result.failure] = (failures[r.result.failure] ?? 0) + 1;

    out.push({
      model,
      family: rs[0]?.family,
      runs: rs.length,
      cases: byCase.size,
      passes,
      pass1: mean(perCase),
      pass1CI: clusterBootstrapCI(perCase),
      pass1WilsonRuns: wilson(passes, rs.length),
      anyOfN: byCase.size ? solved.length / byCase.size : 0,
      anyOfNCI: wilson(solved.length, byCase.size),
      solvedCases: solved,
      testsPassButContract: rs.filter((r) => r.outcome.testsPass && !r.outcome.pass && r.outcome.fullPass !== false).length,
      regressionFails: rs.filter((r) => r.outcome.fullPass === false).length,
      submitRate: rs.filter((r) => r.result.status === "submitted").length / rs.length,
      scopeViolationRuns: rs.filter((r) => r.result.scopeViolations.length > 0).length,
      meanTurns: mean(rs.map((r) => r.result.metrics.turns)),
      meanTokens: mean(rs.map((r) => r.result.metrics.tokensIn + r.result.metrics.tokensOut)),
      meanCostUsd: mean(rs.map((r) => r.result.metrics.costUsd)),
      meanWallS: mean(rs.map((r) => r.result.metrics.wallMs)) / 1000,
      failures,
      usageMissing: rs.every((r) => r.result.metrics.tokensIn + r.result.metrics.tokensOut === 0) && rs.some((r) => r.result.metrics.turns > 0),
    });
  }
  return out.sort((a, b) => b.pass1 - a.pass1 || a.meanTokens - b.meanTokens);
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const ci = (c: [number, number]) => `${pct(c[0])}–${pct(c[1])}`;

export function renderEvalMarkdown(args: { records: EvalRecord[]; summaries: EvalModelSummary[]; skipped: PreflightResult[]; meta: Record<string, string> }): string {
  const { records, summaries, skipped, meta } = args;
  const L: string[] = ["# M1 eval report (replay of mined fix commits)", ""];
  for (const [k, v] of Object.entries(meta)) L.push(`- **${k}:** ${v}`);

  const caseIds = [...new Set(records.map((r) => r.caseId))];
  const reps = Math.max(0, ...summaries.map((s) => s.runs / Math.max(1, s.cases)));
  L.push("", "## Read this first", "");
  L.push(`- ${caseIds.length} case(s) × ${reps.toFixed(0)} repeat(s). With this few cases the intervals are wide; differences smaller than the interval width are noise.`);
  L.push("- Tickets are **commit messages** (no tracker history existed) — a proxy that can be too terse or leak the answer. Hidden tests come from the real fix commit; a model can fail because the test expects names/behaviour the ticket never states.");
  L.push("- `pass` is strict: hidden tests green, no regression in the full suite (when it was green on the fix), and `submit_result` honoured.");

  L.push("", "## Results", "", "| Model | Runs | pass@1 (95% CI, over cases) | naive run-level CI | any-of-N cases (95% CI) | Submit | Scope viol. | Turns | Tokens | Cost $ | Wall s |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of summaries) {
    L.push(
      `| \`${s.model}\` | ${s.runs} | **${pct(s.pass1)}** (${ci(s.pass1CI)}) | ${ci(s.pass1WilsonRuns)} | ${s.solvedCases.length}/${s.cases} (${ci(s.anyOfNCI)}) | ${pct(s.submitRate)} | ${s.scopeViolationRuns} | ${s.meanTurns.toFixed(1)} | ${Math.round(s.meanTokens)} | ${s.meanCostUsd ? s.meanCostUsd.toFixed(4) : "n/a"} | ${s.meanWallS.toFixed(0)} |`,
    );
  }
  L.push("", "_any-of-N = solved in at least one repeat; an upper bound on best-of-N with a perfect picker (the real picker is the gate ranking)._");

  // union across models: what mixed-family best-of-N could reach at most
  const solvedBy = new Map<string, Set<string>>();
  for (const s of summaries) for (const id of s.solvedCases) (solvedBy.get(id) ?? solvedBy.set(id, new Set()).get(id)!).add(s.model);
  const union = caseIds.filter((id) => solvedBy.has(id));
  L.push("", "## Coverage across models", "");
  L.push(`- Solved by ≥1 model: **${union.length}/${caseIds.length}** (ceiling for mixed-model best-of-N).`);
  const unsolved = caseIds.filter((id) => !solvedBy.has(id));
  if (unsolved.length) {
    L.push(`- Solved by **no** model: ${unsolved.map((i) => `\`${i}\``).join(", ")} — inspect these first; some may be unfair (ticket too vague for the hidden tests).`);
  }

  L.push("", "## Per case (passes/repeats)", "", `| Case | ${summaries.map((s) => `\`${s.model.split("/").pop()}\``).join(" | ")} |`, `|---|${summaries.map(() => "---").join("|")}|`);
  for (const id of caseIds) {
    const cells = summaries.map((s) => {
      const g = records.filter((r) => r.model === s.model && r.caseId === id);
      return g.length ? `${g.filter((r) => r.outcome.pass).length}/${g.length}` : "-";
    });
    L.push(`| \`${id}\` | ${cells.join(" | ")} |`);
  }

  L.push("", "## Failure modes", "");
  for (const s of summaries) {
    const bits = [
      Object.keys(s.failures).length ? Object.entries(s.failures).map(([k, v]) => `${k}×${v}`).join(", ") : "no worker-level failures",
      s.testsPassButContract ? `tests green but contract broken ×${s.testsPassButContract}` : "",
      s.regressionFails ? `regressions ×${s.regressionFails}` : "",
      s.usageMissing ? "NO TOKEN USAGE REPORTED" : "",
    ].filter(Boolean);
    L.push(`- \`${s.model}\`: ${bits.join("; ")}`);
  }
  if (skipped.length) {
    L.push("", "## Skipped before running (preflight)", "");
    for (const s of skipped) L.push(`- \`${s.candidate.provider}/${s.candidate.id}\`: ${s.status}${s.detail ? ` — ${s.detail}` : ""}`);
  }
  return L.join("\n") + "\n";
}
