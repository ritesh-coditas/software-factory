import { learningsFor } from "./memory.ts";
import { actionFor, classifyGates, classifyWorkerFailure, INFRA_WORKER_CLASSES, shouldAbortWorkOrder, type FailureClass } from "./policy.ts";
import { detectNoProgress, failingTestsOf, gateFailureDigest, type RoundInfo } from "./progress.ts";
import fs from "node:fs";
import path from "node:path";
import { checkScope, DEFAULT_PROTECTED_GLOBS, rankCandidates, runGates, type RankedCandidate } from "../gates/index.ts";
import { PlanSchema, planOrder, type GateResult, type Plan, type Task } from "../schemas/index.ts";
import { branchName, changedFiles, commitAll, createWorktree, diffStat, headSha, listWorktrees, removeWorktree } from "../vcs/index.ts";
import { IDENTITY_ENV, rmDir, samePath, tryGit } from "../vcs/util.ts";
import type { WorkerResult, WorkerTask } from "../worker/types.ts";
import { clip, ensureIntegration, lastEvent, linkRepoEnv, repoShell, type Integration } from "./common.ts";
import { coderForCandidate, resolveRoles, thinkingFor, type ResolvedRoles } from "./config.ts";
import { buildContextPack } from "./context.ts";
import { baselineFor, flakyFor, taskGateDefs } from "./gatedefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type BaseArtifact, type ImplementationLedger, type LedgerEntry, type ModelRef, type PipelineDeps, type Stage, type StageContext, type StageResult } from "./types.ts";

/**
 * Implement stage (state `implementing`): per plan task, best-of-N coding-agent candidates in separate worktrees that
 * branch from the integration HEAD, per-candidate gates, deterministic ranking, fast-forward merge of the winner into the
 * integration branch, <= K gate-feedback rounds, then `implementation_failed`.
 *
 * Crash-safe resume + rework: see `ImplementationLedgerBody`. Never throws: every unexpected error becomes `escalate`.
 */

/** The stored ledger body: the contract's `ImplementationLedger` plus an optional marker used for rework detection. */
export interface ImplementationLedgerBody extends ImplementationLedger {
  /**
   * Seq of the latest `integration_failed | review_rework | merge_rejected` event whose fix-up has been merged.
   * A failure event with a higher seq than this means a fix-up is still owed (so a re-run after a crash, or after an
   * escalation + resume, redoes the fix-up instead of declaring the work done).
   */
  handledEventSeq?: number;
}

const FAILURE_EVENTS = ["integration_failed", "review_rework", "merge_rejected"] as const;
const WORKER_TIMEOUT_GRACE_MS = 10_000;

interface WorkUnit {
  /** Plan task id, or a synthetic fix-up id (`F<eventSeq>`). Used for the worktree path, branch, attempts, ledger. */
  id: string;
  goal: string;
  whitelist: string[];
  /**
   * The last unit of the plan (or a fix-up): after it the integration gates run, where the acceptance tests are REQUIRED, so for this
   * unit a red acceptance gate disqualifies the candidate here instead of being discovered one expensive loop later.
   */
  final?: boolean;
}

interface Outcome {
  candId: string;
  k: number;
  model: ModelRef;
  modelName: string;
  branch: string;
  wtPath: string;
  attemptId: number;
  gates: GateResult[];
  diff: { files: number; insertions: number; deletions: number };
  changed: string[];
  tokens: number;
  usage: { tokensIn: number; tokensOut: number; usd: number };
  workerStatus: string;
  failure: string;
  /** Models the candidate ran on, in order (more than one only when the policy switched model after infrastructure failures). */
  modelsTried: string[];
  /** infrastructure-level failure (worker threw / provider error) as opposed to a plain gate failure */
  errored: boolean;
  /** The worker submitted `status: blocked` (+ its summary): evidence for the no-progress detector. */
  workerBlocked: boolean;
  workerSummary?: string;
  /** Changed files exist but every one is outside the allowed scope. */
  outOfScopeOnly: boolean;
}

type TaskResult = { ok: true; entry: LedgerEntry } | { ok: false; reason: string };

export const implementStage: Stage = async (ctx) => {
  try {
    return await runImplement(ctx);
  } catch (e) {
    return { type: "escalate", payload: { reason: `implement stage failed unexpectedly: ${(e as Error).message}` } };
  }
};

function escalate(reason: string): StageResult {
  return { type: "escalate", payload: { reason } };
}

async function runImplement(ctx: StageContext): Promise<StageResult> {
  const { deps, wo, repo } = ctx;
  const store = deps.store;

  /* ---- preconditions ---- */
  let plan: Plan | undefined;
  try {
    plan = store.getArtifact<Plan>(wo.id, ARTIFACT.plan, undefined, { schema: PlanSchema })?.body;
  } catch (e) {
    return escalate(`implement: stored plan artifact is invalid: ${(e as Error).message}`);
  }
  if (!plan) return escalate("implement: missing precondition: no plan artifact");
  const acceptance = store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)?.body;
  if (!acceptance) return escalate("implement: missing precondition: no acceptance_tests artifact");
  const base = store.getArtifact<BaseArtifact>(wo.id, ARTIFACT.base)?.body;
  if (!base) return escalate("implement: missing precondition: no base artifact (base sha was never pinned)");

  const integ = ensureIntegration(deps, wo, repo);
  const roles = resolveRoles(deps.models, deps.config);
  const order = planOrder(plan);

  /* ---- ledger (resume) ---- */
  const stored = store.getArtifact<ImplementationLedgerBody>(wo.id, ARTIFACT.ledger)?.body;
  const ledger: ImplementationLedgerBody = { entries: [], ...(stored?.handledEventSeq !== undefined ? { handledEventSeq: stored.handledEventSeq } : {}) };
  const integHead = headSha(integ.path);
  for (const e of stored?.entries ?? []) {
    // A ledger entry only counts while its merge is still part of the integration branch; otherwise the task is redone.
    if (isAncestor(integ.path, e.mergedSha, integHead)) ledger.entries.push(e);
    else deps.log(`implement: ledger entry for ${e.taskId} (${e.mergedSha}) is not on the integration branch: redoing`);
  }
  const saveLedger = () => {
    store.putArtifact(wo.id, ARTIFACT.ledger, ledger);
  };
  const upsert = (entry: LedgerEntry, handledSeq?: number) => {
    ledger.entries = [...ledger.entries.filter((e) => e.taskId !== entry.taskId), entry];
    if (handledSeq !== undefined) ledger.handledEventSeq = handledSeq;
    saveLedger();
  };

  const unit = { deps, wo, repo, integ, roles, acceptance };

  /* ---- phase A: first pass (every plan task not yet in the ledger) ---- */
  for (const task of order) {
    if (ledger.entries.some((e) => e.taskId === task.id)) continue;
    const r = await implementUnit(unit, { id: task.id, goal: task.goal, whitelist: task.filesWhitelist, final: task.id === order[order.length - 1]?.id });
    if (!r.ok) return { type: "implementation_failed", payload: { taskId: task.id, reason: r.reason } };
    upsert(r.entry);
  }

  /* ---- phase B: fix-up owed for a newer integration_failed / review_rework / merge_rejected ---- */
  const failure = latestFailureEvent(deps, wo.id);
  if (failure && failure.seq > (ledger.handledEventSeq ?? 0)) {
    const fix = buildFixUp(deps, wo.id, order, failure);
    const r = await implementUnit(unit, fix);
    if (!r.ok) return { type: "implementation_failed", payload: { taskId: fix.id, reason: r.reason } };
    upsert(r.entry, failure.seq);
  }

  return { type: "implementation_completed", payload: { tasks: plan.tasks.length } };
}

/* ------------------------------------------------------------------ */
/* Rework / fix-up                                                     */
/* ------------------------------------------------------------------ */

function latestFailureEvent(deps: PipelineDeps, woId: string) {
  let best: ReturnType<typeof lastEvent>;
  for (const t of FAILURE_EVENTS) {
    const ev = lastEvent(deps, woId, t);
    if (ev && (!best || ev.seq > best.seq)) best = ev;
  }
  return best;
}

function gateFeedback(gates: GateResult[], maxTail = 1200): string {
  const lines: string[] = [];
  for (const g of gates) {
    if (g.status === "pass" || g.status === "skipped") continue;
    lines.push(`- gate "${g.name}" ${g.status}${g.detail ? `: ${g.detail}` : ""}`);
    if (g.outputTail) lines.push(clip(g.outputTail, maxTail));
  }
  return lines.join("\n");
}

/** The fix-up unit for a failure event: a named plan task (review_rework naming exactly one) or a synthetic task over the union of whitelists. */
function buildFixUp(deps: PipelineDeps, woId: string, order: Task[], ev: NonNullable<ReturnType<typeof lastEvent>>): WorkUnit {
  const payload = ev.payload ?? {};
  let feedback: string;
  let named: Task[] = [];
  if (ev.type === "review_rework") {
    const findings = Array.isArray(payload.findings) ? (payload.findings as unknown[]).map(String) : [];
    feedback = findings.map((f) => `- ${f}`).join("\n");
    const ids = Array.isArray(payload.taskIds) ? (payload.taskIds as unknown[]).map(String) : [];
    named = order.filter((t) => ids.includes(t.id));
  } else if (ev.type === "merge_rejected") {
    feedback = `The human reviewer rejected the merge: ${String(payload.feedback ?? "(no feedback given)")}`;
  } else {
    const integration = deps.store.getArtifact<{ gates?: GateResult[] }>(woId, ARTIFACT.integration)?.body;
    const failed = (integration?.gates ?? []).filter((g) => g.status === "fail" || g.status === "error");
    const names = Array.isArray(payload.failedGates) ? (payload.failedGates as unknown[]).map(String) : [];
    feedback = `Integration gates failed: ${names.join(", ") || "(unknown)"}\n${gateFeedback(failed)}`;
  }
  const scope = named.length > 0 ? named : order;
  const goals = scope.length === 1 ? scope[0]!.goal : scope.map((t) => `- ${t.id}: ${t.goal}`).join("\n");
  const goal = `${goals}\n\nThe change for this task was already merged into the code in your working directory, but it has problems.\nFix these problems:\n${clip(feedback, 6000)}`;
  const whitelist = [...new Set(scope.flatMap((t) => t.filesWhitelist))];
  const id = named.length === 1 && ev.type === "review_rework" ? named[0]!.id : `F${ev.seq}`;
  return { id, goal, whitelist, final: true };
}

/* ------------------------------------------------------------------ */
/* One unit of work: rounds x best-of-N                                */
/* ------------------------------------------------------------------ */

interface UnitCtx {
  deps: PipelineDeps;
  wo: StageContext["wo"];
  repo: StageContext["repo"];
  integ: Integration;
  roles: ResolvedRoles;
  acceptance: AcceptanceTestsArtifact;
}

async function implementUnit(u: UnitCtx, w: WorkUnit): Promise<TaskResult> {
  const { deps, wo } = u;
  const n = deps.config.bestOfN;
  const maxRound = deps.config.maxFixRounds;
  const run = nextRunNumber(deps, wo.id, w.id);
  const history: string[] = [];
  const progress: RoundInfo[] = [];
  let feedback = "";

  for (let round = 0; round <= maxRound; round++) {
    const goal = feedback ? `${w.goal}\n\nYour previous attempt failed the checks below and was discarded; you start from the current code again. Fix these problems:\n${feedback}` : w.goal;
    const outcomes: Outcome[] = [];
    // Sequential: deterministic, one worker at a time on a laptop; ranking does not depend on finish order anyway.
    for (let k = 0; k < n; k++) outcomes.push(await runCandidate(u, w, goal, `u${run}r${round}c${k}`, k));

    const ranked = rankCandidates(outcomes.map((o) => ({ id: o.candId, gates: o.gates, diff: o.diff, tokens: o.tokens })));
    const byId = new Map(outcomes.map((o) => [o.candId, o]));

    let entry: LedgerEntry | undefined;
    let mergeError: string | undefined;
    if (!ranked[0]!.disqualified) {
      const win = byId.get(ranked[0]!.candidate.id)!;
      const merged = mergeWinner(u.integ.path, win.branch);
      if (merged.ok) entry = { taskId: w.id, branch: win.branch, mergedSha: merged.sha, candidateId: win.candId, model: win.modelName, rounds: round };
      else mergeError = `winner ${win.candId} could not be merged into ${u.integ.branch}: ${merged.error}`;
    }

    recordRound(u, w, round, outcomes, ranked, entry?.candidateId, mergeError);
    cleanupRound(u, outcomes, entry?.candidateId);

    if (entry) return { ok: true, entry };

    for (const r of ranked) {
      const o = byId.get(r.candidate.id)!;
      history.push(`round ${round} ${o.candId} (${o.modelName}): ${r.reasons.join("; ") || mergeError || "disqualified"}`);
    }
    // a provider/config failure on every candidate (bad key, unknown model, ...) will not be fixed by another round
    const abort = shouldAbortWorkOrder(outcomes.map((o) => classifyWorkerFailure({ status: o.workerStatus as never, failure: o.failure as never, scopeViolations: [], changedFiles: o.changed })));
    if (abort) return { ok: false, reason: clip(abort + ": " + history.join(" | "), 3000) };
    // No-progress detector: decided in code from what the candidates did, never by asking a model. Escalate instead of burning rounds.
    if (!mergeError) {
      progress.push(ranked.map((r) => roundInfoOf(byId.get(r.candidate.id)!)));
      const verdict = detectNoProgress(progress, { noProgressRounds: deps.config.noProgressRounds });
      if (verdict.noProgress) {
        deps.log(`implement ${w.id}: ${verdict.reason}`);
        return { ok: false, reason: clip(`${verdict.reason} | ${history.join(" | ")}`, 3000) };
      }
    }
    // feedback for the next round comes from the BEST candidate of this round
    const best = byId.get(ranked[0]!.candidate.id)!;
    feedback = clip([mergeError ?? "", gateFeedback(best.gates)].filter(Boolean).join("\n"), 4000);
    deps.log(`implement ${w.id}: round ${round} produced no qualified candidate`);
  }
  return { ok: false, reason: clip(`no candidate passed the required gates in ${maxRound + 1} round(s): ${history.join(" | ")}`, 3000) };
}

/** What the no-progress detector needs to know about one finished candidate. */
function roundInfoOf(o: Outcome): RoundInfo[number] {
  const classes: FailureClass[] = classifyGates(o.gates);
  if (o.workerStatus !== "submitted" && o.workerStatus !== "not_run" && o.workerStatus !== "threw") {
    const c = classifyWorkerFailure({ status: o.workerStatus as never, failure: o.failure as never, scopeViolations: [], changedFiles: o.changed });
    if (!classes.includes(c)) classes.unshift(c);
  }
  const tests = failingTestsOf(o.gates);
  return {
    model: o.modelName,
    failureClasses: classes,
    ...(tests.length ? { failingTests: tests } : {}),
    changedFiles: o.changed,
    workerBlocked: o.workerBlocked,
    ...(o.workerSummary ? { workerSummary: o.workerSummary } : {}),
    outOfScopeOnly: o.outOfScopeOnly,
    errored: o.errored,
    ...(gateFailureDigest(o.gates) ? { digest: gateFailureDigest(o.gates)! } : {}),
  };
}

/** Unique per (work order, unit) across re-runs: one more than the highest `u<N>` seen in the store for this unit. */
function nextRunNumber(deps: PipelineDeps, woId: string, unitId: string): number {
  let max = -1;
  for (const a of deps.store.listAttempts(woId, { taskId: unitId })) {
    const m = /^u(\d+)r\d+c\d+$/.exec(a.candidateId);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

async function runCandidate(u: UnitCtx, w: WorkUnit, goal: string, candId: string, k: number): Promise<Outcome> {
  const { deps, wo, integ, acceptance } = u;
  const model = coderForCandidate(u.roles, k);
  const modelName = `${model.provider}/${model.id}`;
  const branch = branchName(wo.id, w.id, candId);
  const out: Outcome = {
    candId,
    k,
    model,
    modelName,
    branch,
    wtPath: "",
    attemptId: -1,
    gates: [],
    diff: { files: 0, insertions: 0, deletions: 0 },
    changed: [],
    tokens: 0,
    usage: { tokensIn: 0, tokensOut: 0, usd: 0 },
    workerStatus: "not_run",
    failure: "none",
    modelsTried: [modelName],
    errored: false,
    workerBlocked: false,
    outOfScopeOnly: false,
  };
  const fail = (detail: string): void => {
    out.gates = [{ name: "worker", status: "fail", required: true, durationMs: 0, detail }, ...out.gates.filter((g) => g.name !== "worker")];
  };

  // The attempt row is written first so a crash mid-candidate still bumps the run counter (no branch collisions on re-run).
  out.attemptId = deps.store.recordAttempt({ woId: wo.id, taskId: w.id, candidateId: candId, model: modelName, status: "running" }).id;

  let baseSha = "";
  try {
    scrubStale(integ.cache, deps.paths.workRoot, wo.id, w.id, candId);
    const wt = createWorktree({ cache: integ.cache, workRoot: deps.paths.workRoot, woId: wo.id, taskId: w.id, candId, baseRef: integ.branch });
    out.wtPath = wt.path;
    linkRepoEnv(wt.path, u.repo);
    baseSha = wt.baseSha;
  } catch (e) {
    out.errored = true;
    fail(`could not create candidate worktree: ${(e as Error).message}`);
    return out;
  }

  const protectedFiles = [...acceptance.files, ...DEFAULT_PROTECTED_GLOBS];
  const task: WorkerTask = {
    id: w.id,
    cwd: out.wtPath,
    goal,
    filesWhitelist: w.whitelist,
    protectedFiles,
    budget: { maxTurns: deps.config.worker.maxTurns, maxTokens: deps.config.worker.maxTokens, timeoutMs: deps.config.worker.timeoutMs },
  };
  task.contextPack = contextPackFor(u, w, goal, out.wtPath);

  let result: WorkerResult | undefined;
  try {
    const transcriptPath = path.join(deps.paths.transcriptsDir, wo.id, w.id, `${candId}.jsonl`);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    // Infrastructure failures (rate limit / 5xx / network) say nothing about the model's patch, so they are NOT scored as a bad
    // candidate: `actionFor` decides retry (same model, backoff) -> switch_model (next coder, same worktree) -> escalate (stop
    // retrying; the candidate is then scored as failed and `shouldAbortWorkOrder` sees the class). Usage of every attempt is summed.
    // Failures that are about the work itself (budget, stalled, no submit, gates) are deliberately left to ranking + round feedback.
    const acc = { tokensIn: 0, tokensOut: 0, costUsd: 0 };
    const failuresByClass = new Map<string, number>();
    const triedModels = new Set<string>([modelName]);
    const available = new Set(u.roles.coder.map((m) => `${m.provider}/${m.id}`)).size;
    let current = model;
    let retries = 0;
    for (;;) {
      result = await withTimeout(deps.worker(task, current, { agentDir: deps.paths.agentDir, transcriptPath, ...(u.repo.env?.vars && Object.keys(u.repo.env.vars).length > 0 ? { extraEnv: u.repo.env.vars } : {}), ...(thinkingFor(deps.config, "coder") ? { thinkingLevel: thinkingFor(deps.config, "coder") } : {}) }), task.budget.timeoutMs + WORKER_TIMEOUT_GRACE_MS, "worker");
      acc.tokensIn += result.metrics?.tokensIn ?? 0;
      acc.tokensOut += result.metrics?.tokensOut ?? 0;
      acc.costUsd += result.metrics?.costUsd ?? 0;
      if (result.status !== "error") break;
      const cls = classifyWorkerFailure(result);
      if (!INFRA_WORKER_CLASSES.includes(cls)) break;
      const attempt = (failuresByClass.get(cls) ?? 0) + 1;
      failuresByClass.set(cls, attempt);
      const decision = actionFor(cls, { attempt, modelsTried: triedModels.size, modelsAvailable: available });
      if (decision.action === "retry" && retries < deps.config.worker.transientRetries) {
        retries++;
        // the policy table says WHAT to do; the wait is configured because provider limits differ (NIM limits per minute)
        const wait = deps.config.worker.transientBackoffMs * retries;
        deps.log(`implement ${w.id}/${candId}: ${decision.reason}; retry ${retries}/${deps.config.worker.transientRetries} in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      const next = decision.action === "retry" || decision.action === "switch_model" ? u.roles.coder.find((m) => !triedModels.has(`${m.provider}/${m.id}`)) : undefined;
      if (!next) {
        deps.log(`implement ${w.id}/${candId}: ${decision.reason}; giving up on this candidate`);
        break;
      }
      current = next;
      triedModels.add(`${next.provider}/${next.id}`);
      out.modelsTried.push(`${next.provider}/${next.id}`);
      failuresByClass.clear();
      retries = 0;
      deps.log(`implement ${w.id}/${candId}: ${cls} persists; switching to ${next.provider}/${next.id}`);
    }
    result = { ...result, metrics: { ...result.metrics, tokensIn: acc.tokensIn, tokensOut: acc.tokensOut, costUsd: acc.costUsd } };
  } catch (e) {
    out.errored = true;
    out.workerStatus = "threw";
    fail(`worker threw: ${(e as Error).message}`);
  }
  if (result) {
    out.workerStatus = result.status;
    out.failure = result.failure;
    out.usage = { tokensIn: result.metrics?.tokensIn ?? 0, tokensOut: result.metrics?.tokensOut ?? 0, usd: result.metrics?.costUsd ?? 0 };
    out.tokens = out.usage.tokensIn + out.usage.tokensOut;
    if (result.status === "error") out.errored = true;
  }

  // Ground truth about the change comes from git, not from the worker's report.
  try {
    commitAll(out.wtPath, `factory: ${w.id} ${candId}`);
    out.changed = changedFiles(out.wtPath, baseSha);
    out.diff = diffStat(out.wtPath, baseSha);
    const scopeOf = (p: string) => checkScope({ changed: [p], whitelist: w.whitelist, protectedGlobs: DEFAULT_PROTECTED_GLOBS, acceptanceTests: acceptance.files }).ok;
    out.outOfScopeOnly = out.changed.length > 0 && !out.changed.some(scopeOf);
  } catch (e) {
    out.errored = true;
    fail(`could not commit the candidate's work: ${(e as Error).message}`);
    return out;
  }

  const workerProblems: string[] = [];
  if (result) {
    if (result.status !== "submitted") workerProblems.push(`worker ended with status ${result.status}${result.failure && result.failure !== "none" ? ` (${result.failure})` : ""}${result.error ? `: ${clip(result.error, 300)}` : ""}`);
    else if (result.submitted?.status === "blocked") {
      out.workerBlocked = true;
      out.workerSummary = clip(result.submitted.summary ?? "", 300);
      workerProblems.push(`worker reported it is blocked: ${out.workerSummary}`);
    }
    if (result.scopeViolations && result.scopeViolations.length > 0) workerProblems.push(`worker touched files out of scope: ${result.scopeViolations.slice(0, 10).join(", ")}`);
  }
  if (out.changed.length === 0 && !out.errored) workerProblems.push("worker produced no changes");

  if (out.changed.length > 0) {
    try {
      const gates = await runGates({
        defs: taskGateDefs(u.repo, { cmd: acceptance.cmd, cwd: acceptance.cwd, extra: acceptance.extra }, out.changed),
        cwd: out.wtPath,
        baseline: baselineFor(u.repo),
        run: repoShell(deps, u.repo),
        ctx: { baseRef: baseSha, whitelist: w.whitelist, acceptanceTests: acceptance.files, protectedGlobs: [...DEFAULT_PROTECTED_GLOBS], limits: deps.config.diffLimits, flakyByGate: flakyFor(u.repo) },
      });
      // The last unit must leave the acceptance tests green (integration requires it): a red acceptance gate disqualifies here.
      out.gates = w.final ? gates.map((g) => ((g.name === "acceptance" || g.name.startsWith("acceptance@")) && !g.required ? { ...g, required: true } : g)) : gates;
    } catch (e) {
      out.errored = true;
      fail(`gates crashed: ${(e as Error).message}`);
    }
  }
  if (workerProblems.length > 0) fail(workerProblems.join("; "));
  if (out.gates.length === 0) fail(out.changed.length === 0 ? "worker produced no changes" : "no gate results");
  return out;
}

function contextPackFor(u: UnitCtx, w: WorkUnit, goal: string, cwd: string): string | undefined {
  try {
    const pinned = w.whitelist.filter((p) => !/[*?[\]{}]/.test(p) && fs.existsSync(path.join(cwd, p)));
    const pack = buildContextPack({ repo: u.repo, source: { kind: "dir", dir: cwd }, query: goal, pinnedFiles: pinned, learnings: learningsFor(u.deps.paths.dataDir, u.repo.repoId, goal), maxChars: u.deps.config.context.maxChars, maxFiles: u.deps.config.context.maxFiles });
    return pack.text || undefined;
  } catch (e) {
    u.deps.log(`implement ${w.id}: context pack failed (${(e as Error).message}); continuing without it`);
    return undefined;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
  });
  p.catch(() => {}); // an abandoned worker promise must not become an unhandled rejection
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/* ------------------------------------------------------------------ */
/* Recording + cleanup + merge                                         */
/* ------------------------------------------------------------------ */

function recordRound(u: UnitCtx, w: WorkUnit, round: number, outcomes: Outcome[], ranked: RankedCandidate[], winnerId: string | undefined, mergeError: string | undefined): void {
  const byId = new Map(ranked.map((r) => [r.candidate.id, r]));
  for (const o of outcomes) {
    const r = byId.get(o.candId)!;
    let status: "selected" | "discarded" | "failed" | "error";
    if (o.candId === winnerId) status = "selected";
    else if (!r.disqualified && !mergeError) status = "discarded";
    else status = o.errored ? "error" : "failed";
    try {
      u.deps.store.updateAttempt(o.attemptId, {
        status,
        tokensIn: o.usage.tokensIn,
        tokensOut: o.usage.tokensOut,
        usd: o.usage.usd,
        detail: {
          taskId: w.id,
          round,
          rank: r.rank,
          gates: o.gates.map((g) => ({ name: g.name, status: g.status, required: g.required, detail: g.detail, baselineBroken: g.baselineBroken })),
          changedFiles: o.changed,
          workerStatus: o.workerStatus,
          failure: o.failure,
          ...(o.modelsTried.length > 1 ? { modelsTried: o.modelsTried } : {}),
          reasons: r.reasons,
          ...(u.deps.stamp ? { stamp: u.deps.stamp } : {}),
          ...(o.candId === winnerId ? {} : mergeError && !r.disqualified ? { mergeError } : {}),
        },
      });
    } catch (e) {
      u.deps.log(`implement ${w.id}: could not record attempt ${o.candId}: ${(e as Error).message}`);
    }
  }
}

function cleanupRound(u: UnitCtx, outcomes: Outcome[], winnerId: string | undefined): void {
  for (const o of outcomes) {
    if (!o.wtPath) continue;
    try {
      removeWorktree(u.integ.cache, { path: o.wtPath, branch: o.branch }, { deleteBranch: o.candId !== winnerId });
    } catch (e) {
      u.deps.log(`implement: could not remove worktree ${o.wtPath}: ${(e as Error).message}`);
    }
  }
}

/** Remove a leftover worktree / branch of the same candidate name (a crashed earlier run) so createWorktree cannot collide. */
function scrubStale(cache: string, workRoot: string, woId: string, taskId: string, candId: string): void {
  const branch = branchName(woId, taskId, candId);
  const wtPath = path.resolve(workRoot, woId, taskId, candId);
  const known = listWorktrees(cache).find((x) => !x.isMain && (x.branch === branch || samePath(x.path, wtPath)));
  if (known) removeWorktree(cache, known, { deleteBranch: true });
  else if (fs.existsSync(wtPath)) {
    rmDir(wtPath);
    tryGit(cache, ["worktree", "prune"]);
  }
  if (tryGit(cache, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).code === 0) tryGit(cache, ["branch", "-D", branch]);
}

function isAncestor(repo: string, sha: string, of: string): boolean {
  return tryGit(repo, ["merge-base", "--is-ancestor", sha, of]).code === 0;
}

/** Fast-forward the integration branch to the winner; fall back to a merge commit; on conflict abort so nothing is left half-merged. */
function mergeWinner(integPath: string, branch: string): { ok: true; sha: string } | { ok: false; error: string } {
  const before = headSha(integPath);
  const env = { ...IDENTITY_ENV, GIT_EDITOR: "true", GIT_TERMINAL_PROMPT: "0" };
  let r = tryGit(integPath, ["merge", "--ff-only", branch], env);
  if (r.code !== 0) r = tryGit(integPath, ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "merge", "--no-edit", "--no-verify", branch], env);
  if (r.code === 0) return { ok: true, sha: headSha(integPath) };
  const error = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ");
  if (tryGit(integPath, ["merge", "--abort"], env).code !== 0 || headSha(integPath) !== before) tryGit(integPath, ["reset", "-q", "--hard", before], env);
  return { ok: false, error };
}
