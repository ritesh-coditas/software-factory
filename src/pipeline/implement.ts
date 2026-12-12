import { allPlanTasks } from "./followup.ts";
import { learningsFor } from "./memory.ts";
import { classifyWorkerFailure, shouldAbortWorkOrder } from "./policy.ts";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PROTECTED_GLOBS, rankCandidates, runGates, type RankedCandidate } from "../gates/index.ts";
import { PlanSchema, planOrder, type GateResult, type Plan, type Spec, type Task } from "../schemas/index.ts";
import { matchesAny } from "../worker/scope.ts";
import { scoutArtifact, type ScoutReport } from "./scout.ts";
import { isTestPath } from "./testauthor.ts";
import { renderTestCmd } from "../eval/testcmd.ts";
import { keepFormattingNear } from "./formatscope.ts";
import { loadExploration } from "./explore.ts";
import { branchName, changedFiles, commitAll, createWorktree, diffStat, headSha, listWorktrees, removeWorktree } from "../vcs/index.ts";
import { IDENTITY_ENV, rmDir, samePath, tryGit } from "../vcs/util.ts";
import type { WorkerResult, WorkerTask } from "../worker/types.ts";
import { clip, earlierFailuresBlock, ensureIntegration, envFor, humanNotesBlock, lastEvent, linkSpecFor, reportLinks, type Integration } from "./common.ts";
import { coderForCandidate, resolveRoles, type ResolvedRoles } from "./config.ts";
import { buildContextPack } from "./context.ts";
import { uiGapOf } from "../uikit/rules.ts";
import { baseDiagnosticsFor, baselineFor, loadBaseGates, taskGateDefs, uiKitGateCtx } from "./gatedefs.ts";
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
  /** Where this unit sits in the plan (shown to the worker so it does not try to do other tasks' work). */
  planNote?: string;
  /** Acceptance criteria ids this unit covers (plan task `covers`); empty/undefined = all. */
  covers?: string[];
  /** Existing test files this fix-up may edit (see pinnedTestFiles); recorded in the ledger for the reviewer. */
  pinnedTests?: string[];
  /**
   * Fix-ups run after every plan task is merged, so the acceptance tests must be GREEN for a candidate to qualify. Left
   * optional (as for plan tasks), a fix-up that kept acceptance red was merged and integration failed the same way again.
   */
  requireAcceptance?: boolean;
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
  /** infrastructure-level failure (worker threw / provider error) as opposed to a plain gate failure */
  errored: boolean;
  /** Head of the candidate branch after its work was committed ("" when nothing was committed). */
  headSha: string;
  /** Files the worker read (from its transcript): handed to the next attempt so it does not re-explore. */
  readFiles: string[];
  /** Set when the locked acceptance tests pass on this change only WITHOUT the repo's formatting: they depend on layout. */
  layoutDependentTests?: string;
}

/**
 * Work carried from a failed attempt into the next one, so a failure continues where it stopped instead of starting
 * over: the next round's worktree starts at `sha` (the failed attempt's commits on top of the integration head), and
 * the files it read are pinned into the context. Persisted per task, so it also survives an escalation + resume.
 */
export interface CarryState {
  /** Branch (in the cache clone) holding the partial work; absent when the attempt changed nothing. */
  branch?: string;
  sha?: string;
  changed: string[];
  readFiles: string[];
  /** Gate feedback for the next attempt. */
  feedback: string;
}
const CARRY_ARTIFACT = "implement_carry";
type CarryMap = Record<string, CarryState>;

type TaskResult = { ok: true; entry: LedgerEntry } | { ok: false; reason: string; cause?: FailureCause };

/** Why a unit of work failed, for escalation advice (Phase 5): the pipeline's cause, not just "no candidate passed". */
export type FailureCause = "tests_broken" | "repeated_failure" | "explore_exhausted" | "budget" | "environment" | "candidate" | "provider";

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

  const unit: UnitCtx = { deps, wo, repo, integ, roles, acceptance, ...(ctx.signal ? { signal: ctx.signal } : {}) };

  /* ---- phase A: first pass (every plan task not yet in the ledger) ---- */
  for (const task of order) {
    if (ledger.entries.some((e) => e.taskId === task.id)) continue;
    const note = planNoteFor(order, task, acceptance);
    const r = await implementUnit(unit, { id: task.id, goal: task.goal, whitelist: task.filesWhitelist, covers: task.covers, ...(note ? { planNote: note } : {}) });
    if (!r.ok) return { type: "implementation_failed", payload: { taskId: task.id, reason: r.reason, ...(r.cause ? { cause: r.cause } : {}) } };
    upsert(r.entry);
  }

  /* ---- phase B: fix-up owed for a newer integration_failed / review_rework / merge_rejected ---- */
  const failure = latestFailureEvent(deps, wo.id);
  if (failure && failure.seq > (ledger.handledEventSeq ?? 0)) {
    // Fix-ups may touch every file any validated plan allowed (an amendment's plan lists only the new tasks).
    const known = new Set(order.map((t) => t.id));
    const everyTask = [...order, ...allPlanTasks(deps, wo.id).filter((t) => !known.has(t.id))];
    const fix = buildFixUp(deps, wo.id, everyTask, failure, {
      acceptance: acceptance.files,
      testDirs: repo.map?.testDirs ?? [],
      exists: (p) => fs.existsSync(path.join(integ.path, p)),
    });
    const r = await implementUnit(unit, fix);
    if (!r.ok) return { type: "implementation_failed", payload: { taskId: fix.id, reason: r.reason, ...(r.cause ? { cause: r.cause } : {}) } };
    upsert(fix.pinnedTests?.length ? { ...r.entry, pinnedTests: fix.pinnedTests } : r.entry, failure.seq);
  }

  return { type: "implementation_completed", payload: { tasks: plan.tasks.length } };
}

/**
 * Tell the worker where its task sits in the plan. Without it a worker on task 1 of 3 reads ALL the acceptance tests,
 * sees some need files outside its whitelist, and burns its budget on work that belongs to a later task.
 * undefined for a single-task plan (nothing to add).
 */
export function planNoteFor(order: Task[], task: Task, acceptance: AcceptanceTestsArtifact): string | undefined {
  if (order.length <= 1) return undefined;
  const idx = order.findIndex((t) => t.id === task.id);
  const lines = [`This is task ${task.id} (${idx + 1} of ${order.length}). Do ONLY this task; the others are done separately.`];
  if (task.covers.length) lines.push(`It covers acceptance criteria: ${task.covers.join(", ")}.`);
  lines.push(
    `The acceptance tests (${acceptance.files.join(", ")}) check the whole plan. Tests that need another task's files may still fail after your change; that is expected. Make the parts this task owns pass and do not break anything else.`,
    "Other tasks (not yours):",
  );
  for (const t of order) if (t.id !== task.id) lines.push(`- ${t.id}: ${clip(t.goal, 300)}`);
  return lines.join("\n");
}

/** Extra guidance when the best candidate of a round changed nothing: the gate output alone ("no changes") says nothing. */
function noChangeAdvice(o: { workerStatus: string; failure: string; changed: string[] }): string {
  if (o.changed.length > 0) return "";
  if (o.failure === "explore_exhausted")
    return "Your previous attempt spent its budget reading and never edited a file. The files you need are pinned in the context below: start editing in your first turns, read nothing else unless an edit fails.";
  if (o.workerStatus === "timeout" || o.failure === "budget_turns" || o.failure === "budget_tokens")
    return "Your previous attempt ran out of time or turns while still reading code and changed nothing. This time read only the few files you need (the context below lists the most relevant ones) and start editing within your first few turns.";
  if (o.failure.startsWith("provider_")) return "Your previous attempt was cut off by a provider error before it changed anything. Start editing early.";
  return "";
}

/* ------------------------------------------------------------------ */
/* Rework / fix-up                                                     */
/* ------------------------------------------------------------------ */

function latestFailureEvent(deps: PipelineDeps, woId: string) {
  let best: ReturnType<typeof lastEvent>;
  // A failure from before the current plan was validated (e.g. before a follow-up amendment re-planned) is not owed.
  const planned = lastEvent(deps, woId, "plan_validated")?.seq ?? 0;
  for (const t of FAILURE_EVENTS) {
    const ev = lastEvent(deps, woId, t);
    if (ev && ev.seq > planned && (!best || ev.seq > best.seq)) best = ev;
  }
  return best;
}

function gateFeedback(gates: GateResult[], maxTail = 3000): string {
  const lines: string[] = [];
  for (const g of gates) {
    if (g.status === "pass" || g.status === "skipped") continue;
    // A gate already red on base with nothing new from this candidate is not its problem: one line, no output to chase.
    if (g.baselineBroken) {
      lines.push(`- gate "${g.name}" ${g.status} only with errors that already exist on the base (ignore them; do not try to fix unrelated files)`);
      continue;
    }
    lines.push(`- gate "${g.name}" ${g.status}${g.detail ? `: ${g.detail}` : ""}`);
    if (g.outputTail) lines.push(clip(g.outputTail, maxTail));
  }
  return lines.join("\n");
}

/** The fix-up unit for a failure event: a named plan task (review_rework naming exactly one) or a synthetic task over the union of whitelists. */
/**
 * Existing (pre-WO) test files that an integration gate reports failing: paths in the gate output that are test files,
 * exist in the integration tree and are not the WO's locked acceptance tests. Run 5: an existing test pinned the exact
 * list of Reports cards; the spec deliberately adds one, the fix-up could not touch that test, and the WO escalated
 * with a correct change.
 */
export function pinnedTestFiles(outputs: readonly string[], opts: { acceptance: readonly string[]; testDirs: readonly string[]; exists: (p: string) => boolean }): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s"'(|>])((?:[\w@.-]+[\\/])+[\w@.-]+\.[A-Za-z0-9]+)/g;
  for (const out of outputs) {
    for (const m of out.matchAll(re)) {
      const p = m[1]!.replace(/\\/g, "/").replace(/^\.\//, "");
      if (p.includes("node_modules/") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) continue;
      if (!isTestPath(p, opts.testDirs) || opts.acceptance.includes(p)) continue;
      if (opts.exists(p)) found.add(p);
    }
  }
  return [...found].sort();
}

/** The rule a fix-up gets when it may edit existing tests (see pinnedTestFiles). */
export function pinnedTestRule(files: readonly string[]): string {
  return [
    `Existing tests that now fail: ${files.join(", ")}. You may edit ONLY these test files, and only where an expectation pins the`,
    "old behaviour that the spec deliberately changes (for example a list that must now include the new item). Do not delete,",
    "skip or weaken any other assertion, and do not touch the locked acceptance tests. If such a test fails for any other reason,",
    "fix the source code instead.",
  ].join("\n");
}

function buildFixUp(
  deps: PipelineDeps,
  woId: string,
  order: Task[],
  ev: NonNullable<ReturnType<typeof lastEvent>>,
  tests?: { acceptance: readonly string[]; testDirs: readonly string[]; exists: (p: string) => boolean },
): WorkUnit {
  const payload = ev.payload ?? {};
  let feedback: string;
  let named: Task[] = [];
  let pinned: string[] = [];
  if (ev.type === "review_rework") {
    const findings = Array.isArray(payload.findings) ? (payload.findings as unknown[]).map(String) : [];
    feedback = findings.map((f) => `- ${f}`).join("\n");
    const ids = Array.isArray(payload.taskIds) ? (payload.taskIds as unknown[]).map(String) : [];
    named = order.filter((t) => ids.includes(t.id));
  } else if (ev.type === "merge_rejected") {
    feedback = `The human reviewer rejected the merge. Their feedback may ask for a different approach, not only small fixes: do what it asks.\n${String(payload.feedback ?? "(no feedback given)")}`;
  } else {
    const integration = deps.store.getArtifact<{ gates?: GateResult[] }>(woId, ARTIFACT.integration)?.body;
    const failed = (integration?.gates ?? []).filter((g) => g.status === "fail" || g.status === "error");
    const names = Array.isArray(payload.failedGates) ? (payload.failedGates as unknown[]).map(String) : [];
    feedback = `Integration gates failed: ${names.join(", ") || "(unknown)"}\n${gateFeedback(failed)}`;
    if (tests) pinned = pinnedTestFiles(failed.map((g) => g.outputTail ?? ""), tests);
    if (pinned.length) feedback += `\n\n${pinnedTestRule(pinned)}`;
  }
  const scope = named.length > 0 ? named : order;
  const goals = scope.length === 1 ? scope[0]!.goal : scope.map((t) => `- ${t.id}: ${t.goal}`).join("\n");
  // Every earlier send-back of this plan, not only the latest: a fix-up that sees one problem at a time fixes it, brings
  // back the previous one, and the work order loops between integration/review and implementing until the budget is gone.
  const earlier = earlierFailuresBlock([...sendBacksSincePlan(deps, woId).filter((e) => e.seq !== ev.seq).map(sendBackText), sendBackText(ev)]);
  const goal = [
    goals,
    `The change for this task was already merged into the code in your working directory, but it was sent back (${ev.type.replace(/_/g, " ")}).\nFix these problems:\n${clip(feedback, 6000)}`,
    ...(earlier ? [earlier] : []),
    "The locked acceptance tests must pass when you are done.",
  ].join("\n\n");
  const whitelist = [...new Set([...scope.flatMap((t) => t.filesWhitelist), ...pinned])];
  const id = named.length === 1 && ev.type === "review_rework" ? named[0]!.id : `F${ev.seq}`;
  return { id, goal, whitelist, requireAcceptance: true, ...(pinned.length ? { pinnedTests: pinned } : {}) };
}

/** integration_failed / review_rework / merge_rejected since the current plan was validated, oldest first. */
function sendBacksSincePlan(deps: PipelineDeps, woId: string) {
  const planned = lastEvent(deps, woId, "plan_validated")?.seq ?? 0;
  return deps.store.listEvents(woId).filter((e) => e.seq > planned && (FAILURE_EVENTS as readonly string[]).includes(e.type));
}

/** One line of text per send-back, for the retry memory (comparable across rounds). */
export function sendBackText(e: { type: string; payload?: unknown }): string {
  const p = (e.payload ?? {}) as { findings?: unknown; feedback?: unknown; failedGates?: unknown; reason?: unknown };
  if (e.type === "review_rework") return `review: ${(Array.isArray(p.findings) ? p.findings.map(String) : []).join(" | ")}`;
  if (e.type === "merge_rejected") return `merge rejected: ${String(p.feedback ?? "")}`;
  const gates = Array.isArray(p.failedGates) ? p.failedGates.map(String).join(", ") : "?";
  return `integration failed (${gates})${typeof p.reason === "string" && p.reason ? `: ${p.reason}` : ""}`;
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
  /** Interrupt (the work order changed underneath this stage): stop before starting more candidates. */
  signal?: AbortSignal;
}

async function implementUnit(u: UnitCtx, w: WorkUnit): Promise<TaskResult> {
  const { deps, wo } = u;
  const n = deps.config.bestOfN;
  const maxRound = deps.config.maxFixRounds;
  const run = nextRunNumber(deps, wo.id, w.id);
  const history: string[] = [];
  /** Gate feedback of every failed round of this unit (retry memory: the model sees what earlier rounds broke too). */
  const roundFeedback: string[] = [];
  // Continue from an earlier failed run of this task (escalation + resume, or a crash), when its work still applies.
  let carry = loadCarry(u, w.id);
  if (carry) deps.log(`implement ${w.id}: continuing from the previous attempt${carry.sha ? ` (${carry.changed.length} changed file(s) kept)` : " (no file changes; its notes are kept)"}`);
  let feedback = carry?.feedback ?? "";
  let lastSignature: string | undefined;
  const protectedGlobs = [...u.acceptance.files, ...DEFAULT_PROTECTED_GLOBS];

  for (let round = 0; round <= maxRound; round++) {
    const notes = humanNotesBlock(deps, wo.id);
    const goal = goalWithFeedback(notes ? `${w.goal}\n\n${notes}` : w.goal, feedback, carry);
    const outcomes: Outcome[] = [];
    // Sequential: deterministic, one worker at a time on a laptop; ranking does not depend on finish order anyway.
    for (let k = 0; k < n; k++) {
      if (u.signal?.aborted) return { ok: false, reason: "interrupted: the work order changed while this task was running (follow-up amendment or cancel)" };
      outcomes.push(await runCandidate(u, w, goal, `u${run}r${round}c${k}`, k, carry));
    }
    if (u.signal?.aborted) return { ok: false, reason: "interrupted: the work order changed while this task was running (follow-up amendment or cancel)" };

    const ranked = rankCandidates(outcomes.map((o) => ({ id: o.candId, gates: o.gates, diff: o.diff, tokens: o.tokens })));
    const byId = new Map(outcomes.map((o) => [o.candId, o]));

    let entry: LedgerEntry | undefined;
    let mergeError: string | undefined;
    // Acceptance is advisory per task but required at integration: a winner whose locked tests pass only on code the
    // repository's formatter rejects would fail integration and come straight back. Stop it here (tests_broken below).
    const layoutBlocked = !ranked[0]!.disqualified && !!byId.get(ranked[0]!.candidate.id)!.layoutDependentTests;
    if (!ranked[0]!.disqualified && !layoutBlocked) {
      const win = byId.get(ranked[0]!.candidate.id)!;
      const merged = mergeWinner(u.integ.path, win.branch);
      if (merged.ok) entry = { taskId: w.id, branch: win.branch, mergedSha: merged.sha, candidateId: win.candId, model: win.modelName, rounds: round };
      else mergeError = `winner ${win.candId} could not be merged into ${u.integ.branch}: ${merged.error}`;
    }

    // The best candidate of a failed round is carried into the next one (its work, its reading, its feedback).
    const best = byId.get(ranked[0]!.candidate.id)!;
    const keep = !entry && !mergeError ? carryFrom(best) : undefined;

    recordRound(u, w, round, outcomes, ranked, entry?.candidateId, mergeError);
    cleanupRound(u, outcomes, entry?.candidateId, keep?.branch);

    if (entry) {
      dropCarry(u, w.id, carry);
      return { ok: true, entry };
    }

    for (const r of ranked) {
      const o = byId.get(r.candidate.id)!;
      history.push(`round ${round} ${o.candId} (${o.modelName}): ${r.reasons.join("; ") || mergeError || "disqualified"}`);
    }
    const latest = [mergeError ?? "", gateFeedback(best.gates), noChangeAdvice(best)].filter(Boolean).join("\n");
    roundFeedback.push(latest);
    feedback = clip([latest, earlierFailuresBlock(roundFeedback) ?? ""].filter(Boolean).join("\n\n"), 8000);
    // A new carry with work replaces the old one; an attempt that changed nothing keeps the older work (and adds its reading).
    const next: CarryState | undefined = keep?.branch
      ? { ...keep, feedback }
      : carry || keep
        ? { ...(carry ?? {}), changed: carry?.changed ?? [], readFiles: mergeRead(keep?.readFiles ?? [], carry?.readFiles ?? []), feedback }
        : undefined;
    if (carry?.branch && next?.branch !== carry.branch) deleteBranch(u, carry.branch);
    carry = next;
    saveCarry(u, w.id, carry);

    // Locked tests that only pass on unformatted code: no round can satisfy them and the repo's formatter.
    const layoutBound = outcomes.find((o) => o.layoutDependentTests)?.layoutDependentTests;
    if (layoutBound) return { ok: false, cause: "tests_broken", reason: clip(`${layoutBound}: ${history.join(" | ")}`, 3000) };
    // Errors that all sit in files no worker may edit (the locked acceptance tests) cannot be fixed by another round.
    const broken = protectedOnlyFailures(best.gates, protectedGlobs, best.wtPath);
    if (broken) {
      return { ok: false, cause: "tests_broken", reason: clip(`the required gate(s) ${broken.gates.join(", ")} fail only in protected files the worker may not edit (${broken.files.slice(0, 6).join(", ")}); the acceptance tests must be re-authored: ${history.join(" | ")}`, 3000) };
    }
    // The same failure twice in a row: a third round would spend the same tokens for the same result.
    const signature = failureSignature(best);
    if (!mergeError && lastSignature !== undefined && signature === lastSignature) {
      return { ok: false, cause: best.failure === "explore_exhausted" ? "explore_exhausted" : "repeated_failure", reason: clip(`round ${round} failed exactly like round ${round - 1} (${signature}); stopping instead of repeating: ${history.join(" | ")}`, 3000) };
    }
    lastSignature = signature;
    // a provider/config failure on every candidate (bad key, unknown model, ...) will not be fixed by another round
    const abort = shouldAbortWorkOrder(outcomes.map((o) => classifyWorkerFailure({ status: o.workerStatus as never, failure: o.failure as never, scopeViolations: [], changedFiles: o.changed })));
    if (abort) return { ok: false, cause: /auth|config|model_not_found/.test(abort) ? "environment" : "provider", reason: clip(abort + ": " + history.join(" | "), 3000) };
    deps.log(`implement ${w.id}: round ${round} produced no qualified candidate${carry?.branch ? "; the next attempt continues from its changes" : ""}`);
  }
  return { ok: false, cause: "candidate", reason: clip(`no candidate passed the required gates in ${maxRound + 1} round(s): ${history.join(" | ")}`, 3000) };
}

/** Repo-relative-looking paths in gate output (tsc "src/a.ts(3,4)", eslint "C:\\x\\src\\a.ts", "src/a.ts:3:4"). */
export function pathsInOutput(output: string, cwd?: string): string[] {
  const out = new Set<string>();
  const re = /((?:[A-Za-z]:)?[\w@.\-\\/]+\.(?:tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs|java|kt|rb|cs|vue|svelte))(?=[(:\s]|$)/gm;
  const root = cwd ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") + "/" : undefined;
  for (const m of output.matchAll(re)) {
    let p = m[1]!.replace(/\\/g, "/");
    if (root && p.toLowerCase().startsWith(root.toLowerCase())) p = p.slice(root.length);
    p = p.replace(/^\.\//, "");
    if (/^[A-Za-z]:\//.test(p) || p.startsWith("/") || p.includes("node_modules/")) continue;
    out.add(p);
  }
  return [...out];
}

/**
 * When every failing REQUIRED gate (not already broken on base) names only protected files, the worker cannot fix it.
 * Returns the gates and files, or undefined when any error is in an editable file (or no file is named at all).
 */
export function protectedOnlyFailures(gates: readonly GateResult[], protectedGlobs: readonly string[], cwd?: string): { gates: string[]; files: string[] } | undefined {
  // Not `acceptance`: its failures always point into the (protected) test files, also when the CODE is what is wrong.
  const failing = gates.filter((g) => g.required && !g.baselineBroken && (g.status === "fail" || g.status === "error") && g.name !== "scope" && g.name !== "diff_size" && g.name !== "acceptance");
  if (failing.length === 0) return undefined;
  const files: string[] = [];
  for (const g of failing) {
    const paths = pathsInOutput(g.outputTail ?? "", cwd);
    if (paths.length === 0 || !paths.every((p) => matchesAny(p, [...protectedGlobs]))) return undefined;
    files.push(...paths);
  }
  return { gates: failing.map((g) => g.name), files: [...new Set(files)] };
}

/** Stable identity of a failed attempt: worker failure + failing required gates + their first error line (numbers stripped). */
export function failureSignature(o: Pick<Outcome, "failure" | "gates" | "changed">): string {
  const gates = o.gates
    .filter((g) => g.required && !g.baselineBroken && (g.status === "fail" || g.status === "error"))
    .map((g) => {
      const first = (g.outputTail ?? g.detail ?? "").split(/\r?\n/).map((l) => l.trim()).find((l) => /error|fail|✗|×/i.test(l)) ?? "";
      return `${g.name}:${first.replace(/\\/g, "/").replace(/\d+/g, "#").slice(0, 160)}`;
    })
    .sort();
  return [o.failure || "none", o.changed.length > 0 ? "changed" : "nochange", ...gates].join("|");
}

function goalWithFeedback(goal: string, feedback: string, carry: CarryState | undefined): string {
  if (carry?.sha && carry.changed.length > 0) {
    return `${goal}\n\nA previous attempt already made changes and they are KEPT in your working directory (changed: ${carry.changed.slice(0, 15).join(", ")}). Continue from them; do not start over or redo finished work.${feedback ? `\nIt failed these checks; fix them:\n${feedback}` : ""}`;
  }
  return feedback ? `${goal}\n\nYour previous attempt failed the checks below and changed nothing that could be kept. Fix these problems:\n${feedback}` : goal;
}

/** What of an outcome is worth carrying: committed work (if any) and what it read. undefined = nothing. */
function carryFrom(o: Outcome): CarryState | undefined {
  const hasWork = o.changed.length > 0 && !!o.headSha && !!o.branch;
  if (!hasWork && o.readFiles.length === 0) return undefined;
  return { ...(hasWork ? { branch: o.branch, sha: o.headSha } : {}), changed: hasWork ? o.changed : [], readFiles: o.readFiles, feedback: "" };
}

function mergeRead(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])].slice(0, 12);
}

/** The stored carry for a task, if its work still sits on top of the current integration head. */
function loadCarry(u: UnitCtx, taskId: string): CarryState | undefined {
  const c = u.deps.store.getArtifact<CarryMap>(u.wo.id, CARRY_ARTIFACT)?.body?.[taskId];
  if (!c) return undefined;
  if (c.branch && c.sha) {
    const integHead = headSha(u.integ.path);
    const exists = tryGit(u.integ.cache, ["rev-parse", "--verify", "--quiet", `${c.sha}^{commit}`]).code === 0;
    if (!exists || !isAncestor(u.integ.cache, integHead, c.sha)) {
      u.deps.log(`implement ${taskId}: stored partial work ${c.sha.slice(0, 8)} no longer applies to the integration branch; keeping only its notes`);
      return { changed: [], readFiles: c.readFiles ?? [], feedback: c.feedback ?? "" };
    }
  }
  return { ...c, changed: c.changed ?? [], readFiles: c.readFiles ?? [], feedback: c.feedback ?? "" };
}

function saveCarry(u: UnitCtx, taskId: string, c: CarryState | undefined): void {
  try {
    const all = { ...(u.deps.store.getArtifact<CarryMap>(u.wo.id, CARRY_ARTIFACT)?.body ?? {}) };
    if (c) all[taskId] = c;
    else delete all[taskId];
    u.deps.store.putArtifact(u.wo.id, CARRY_ARTIFACT, all);
  } catch (e) {
    u.deps.log(`implement ${taskId}: could not save partial work state: ${(e as Error).message}`);
  }
}

function dropCarry(u: UnitCtx, taskId: string, c: CarryState | undefined): void {
  if (c?.branch) deleteBranch(u, c.branch);
  if (u.deps.store.getArtifact<CarryMap>(u.wo.id, CARRY_ARTIFACT)?.body?.[taskId]) saveCarry(u, taskId, undefined);
}

function deleteBranch(u: UnitCtx, branch: string): void {
  if (tryGit(u.integ.cache, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).code === 0) tryGit(u.integ.cache, ["branch", "-D", branch]);
}

/** Paths the worker read, most recent first, from its JSONL transcript (assistant `read` tool calls). */
export function filesReadIn(transcriptPath: string, max = 8): string[] {
  let text: string;
  try {
    text = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return [];
  }
  const seen: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let ev: { type?: string; message?: { role?: string; content?: unknown } };
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type !== "message_end" || ev.message?.role !== "assistant" || !Array.isArray(ev.message.content)) continue;
    for (const c of ev.message.content as Array<{ type?: string; name?: string; arguments?: { path?: unknown } }>) {
      if (c.type === "toolCall" && c.name === "read" && typeof c.arguments?.path === "string") seen.push(c.arguments.path.replace(/\\/g, "/").replace(/^\.\//, ""));
    }
  }
  return [...new Set(seen.reverse())].slice(0, max);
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

async function runCandidate(u: UnitCtx, w: WorkUnit, goal: string, candId: string, k: number, carry?: CarryState): Promise<Outcome> {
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
    errored: false,
    headSha: "",
    readFiles: [],
  };
  const fail = (detail: string): void => {
    out.gates = [{ name: "worker", status: "fail", required: true, durationMs: 0, detail }, ...out.gates.filter((g) => g.name !== "worker")];
  };

  // The attempt row is written first so a crash mid-candidate still bumps the run counter (no branch collisions on re-run).
  out.attemptId = deps.store.recordAttempt({ woId: wo.id, taskId: w.id, candidateId: candId, model: modelName, status: "running" }).id;

  let baseSha = "";
  try {
    scrubStale(integ.cache, deps.paths.workRoot, wo.id, w.id, candId);
    const links = linkSpecFor(u.repo, envFor(deps, wo, u.repo));
    const wt = createWorktree({ cache: integ.cache, workRoot: deps.paths.workRoot, woId: wo.id, taskId: w.id, candId, baseRef: integ.branch, ...(links ? { links } : {}) });
    reportLinks(deps, wo, wt);
    out.wtPath = wt.path;
    baseSha = wt.baseSha;
    // Continue from the previous attempt: its commits sit directly on top of the integration head, so this is a
    // fast-forward. baseSha stays the integration head, so gates and the diff judge the whole change.
    if (carry?.sha) {
      const ff = tryGit(wt.path, ["merge", "--ff-only", "-q", carry.sha], { ...IDENTITY_ENV, GIT_TERMINAL_PROMPT: "0" });
      if (ff.code !== 0) deps.log(`implement ${w.id}/${candId}: could not continue from ${carry.sha.slice(0, 8)} (${(ff.stderr || ff.stdout).trim().split("\n")[0]}); starting from the integration head`);
    }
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
    retry: { maxRetries: deps.config.worker.providerRetries, baseDelayMs: deps.config.worker.providerRetryBaseMs },
    exploreNudgeAt: deps.config.worker.exploreNudgeAt,
    ...(deps.config.worker.exploreTokenShare > 0 || deps.config.worker.exploreAbortShare > 0
      ? { exploreTokens: { nudgeShare: deps.config.worker.exploreTokenShare, abortShare: deps.config.worker.exploreAbortShare } }
      : {}),
  };
  if (w.planNote) task.planNote = w.planNote;
  if (u.repo.uiKit && u.repo.uiKit.enforce !== "off") task.uiKit = { package: u.repo.uiKit.package };
  const target = targetFor(u, w, out.wtPath);
  if (target) task.target = target;
  if (u.repo.commands.lintFile) task.editCheckCmd = u.repo.commands.lintFile;
  task.contextPack = contextPackFor(u, w, goal, out.wtPath, [...(carry?.changed ?? []), ...(carry?.readFiles ?? []), ...scoutPins(u)]);

  let result: WorkerResult | undefined;
  const transcriptPath = path.join(deps.paths.transcriptsDir, wo.id, w.id, `${candId}.jsonl`);
  try {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    // Transient provider failures (rate limit / 5xx / network) are retried with backoff in the same worktree instead of
    // being scored as a bad candidate: a 429 says nothing about the model's patch. Usage of every attempt is summed.
    const acc = { tokensIn: 0, tokensOut: 0, costUsd: 0 };
    for (let attempt = 0; ; attempt++) {
      result = await withTimeout(deps.worker(task, model, { agentDir: deps.paths.agentDir, transcriptPath }), task.budget.timeoutMs + WORKER_TIMEOUT_GRACE_MS, "worker");
      acc.tokensIn += result.metrics?.tokensIn ?? 0;
      acc.tokensOut += result.metrics?.tokensOut ?? 0;
      acc.costUsd += result.metrics?.costUsd ?? 0;
      const transient = result.status === "error" && (result.failure === "provider_rate_limit" || result.failure === "provider_server_error" || result.failure === "provider_network");
      if (!transient || attempt >= deps.config.worker.transientRetries) break;
      const wait = deps.config.worker.transientBackoffMs * (attempt + 1);
      deps.log(`implement ${w.id}/${candId}: transient provider failure (${result.failure}); retry ${attempt + 1}/${deps.config.worker.transientRetries} in ${wait}ms, continuing in the same worktree`);
      await new Promise((r) => setTimeout(r, wait));
      // Same worktree, so the file changes are still there; say so, and hand over what was already read.
      const kept = result.changedFiles ?? [];
      task.goal = `${goal}\n\nYou were interrupted by a provider error. ${kept.length ? `Your changes so far are KEPT in the working directory (changed: ${kept.slice(0, 15).join(", ")}). Continue from them; do not redo finished work.` : "No file was changed yet; the files you already read are in the context below."}`;
      task.contextPack = contextPackFor(u, w, task.goal, out.wtPath, [...kept, ...filesReadIn(transcriptPath), ...(carry?.readFiles ?? [])]);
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

  out.readFiles = filesReadIn(transcriptPath);
  if (u.signal?.aborted) {
    // Interrupted (follow-up amendment / cancel): no gates on a half-done candidate; the unit stops right after this.
    out.errored = true;
    fail("interrupted: the work order changed while this candidate was running");
    return out;
  }

  // Ground truth about the change comes from git, not from the worker's report.
  let preFormat: { sha: string; files: string[] } | undefined;
  try {
    commitAll(out.wtPath, `factory: ${w.id} ${candId}`);
    // The repo's own formatter on the files this candidate changed (whitelisted, not locked tests): layout follows the
    // house style instead of the model's, so reviewers do not send the change back for formatting drift. Only lines
    // that differ from the WORK ORDER's base are formatted (not the candidate's start: a rework restoring old code
    // must not have it re-formatted), so older unformatted code never shows up in the diff.
    const formatted = await formatChanged(deps, u.repo, out.wtPath, changedFiles(out.wtPath, baseSha), w.whitelist, acceptance.files, (f) => fileAt(out.wtPath, u.integ.baseSha, f));
    if (formatted.length) {
      preFormat = { sha: headSha(out.wtPath), files: formatted };
      commitAll(out.wtPath, `factory: ${w.id} ${candId} format`);
    }
    out.headSha = headSha(out.wtPath);
    out.changed = changedFiles(out.wtPath, baseSha);
    out.diff = diffStat(out.wtPath, baseSha);
  } catch (e) {
    out.errored = true;
    fail(`could not commit the candidate's work: ${(e as Error).message}`);
    return out;
  }

  const workerProblems: string[] = [];
  if (result) {
    if (result.status !== "submitted") workerProblems.push(`worker ended with status ${result.status}${result.failure && result.failure !== "none" ? ` (${result.failure})` : ""}${result.error ? `: ${clip(result.error, 300)}` : ""}`);
    else if (result.submitted?.status === "blocked") {
      const gap = uiGapOf(result.submitted.summary);
      workerProblems.push(gap ? `UI GAP: the UI kit has no component for: ${clip(gap, 250)}. Do not hand-roll it; a human must ask the UI kit team for a variant/prop/component` : `worker reported it is blocked: ${clip(result.submitted.summary, 300)}`);
    }
    if (result.scopeViolations && result.scopeViolations.length > 0) workerProblems.push(`worker touched files out of scope: ${result.scopeViolations.slice(0, 10).join(", ")}`);
  }
  if (out.changed.length === 0 && !out.errored) workerProblems.push("worker produced no changes");

  if (out.changed.length > 0) {
    try {
      const gates = await runGates({
        defs: taskGateDefs(u.repo, { cmd: acceptance.cmd }).map((d) => (d.name === "acceptance" && w.requireAcceptance ? { ...d, required: true } : d)),
        cwd: out.wtPath,
        baseline: baselineFor(u.repo, loadBaseGates(u.deps, u.wo.id)),
      baseDiagnostics: baseDiagnosticsFor(loadBaseGates(u.deps, u.wo.id)),
        run: deps.shell,
        ctx: { baseRef: baseSha, whitelist: w.whitelist, acceptanceTests: acceptance.files, protectedGlobs: [...DEFAULT_PROTECTED_GLOBS], limits: deps.config.diffLimits, ...uiKitGateCtx(u.repo, out.wtPath) },
      });
      out.gates = gates;
      // The formatter changed files and the locked acceptance tests now fail: do they pass on the same change as the
      // worker laid it out? Then the tests depend on source layout (they read source text and match line breaks /
      // line starts) and no implementation can satisfy both them and the repository's formatter: re-author the tests.
      if (preFormat && gates.some((g) => g.name === "acceptance" && g.required && g.status === "fail")) {
        const layout = await acceptancePassesUnformatted(deps, out.wtPath, preFormat, acceptance.cmd, u.repo.commands.test?.timeoutMs ?? 600_000);
        if (layout) out.layoutDependentTests = `the locked acceptance tests (${acceptance.files.join(", ")}) pass on this change only without the repository's formatting (\`${u.repo.commands.format}\` on ${preFormat.files.join(", ")}): they depend on source layout (e.g. a regex anchored on line starts or exact line breaks) and must be re-authored to match tokens, not layout`;
      }
    } catch (e) {
      out.errored = true;
      fail(`gates crashed: ${(e as Error).message}`);
    }
  }
  if (workerProblems.length > 0) fail(workerProblems.join("; "));
  if (out.gates.length === 0) fail(out.changed.length === 0 ? "worker produced no changes" : "no gate results");
  return out;
}

/** Files the plan scout opened and the spec findings cite: pinned from round 0, so the worker does not re-discover them. */
function scoutPins(u: UnitCtx): string[] {
  const map = loadExploration(u.deps, u.wo.id);
  if (map) {
    // The task's own mapped files first (edit + reuse), then the rest of the map.
    const own = map.criteria.flatMap((c) => [...c.edit.map((f) => f.path), ...c.reuse.map((f) => f.path)]);
    return [...new Set(own)].slice(0, 10);
  }
  const scout = u.deps.store.getArtifact<ScoutReport>(u.wo.id, scoutArtifact("plan"))?.body ?? u.deps.store.getArtifact<ScoutReport>(u.wo.id, scoutArtifact("spec"))?.body;
  const spec = u.deps.store.getArtifact<Spec>(u.wo.id, ARTIFACT.spec)?.body;
  const evidence = (spec?.findings ?? []).flatMap((f) => f.evidence.map((e) => e.replace(/:\d+(?:-\d+)?$/, "")));
  return [...new Set([...(scout?.keyFiles ?? []).map((f) => f.path), ...evidence])].slice(0, 10);
}

function contextPackFor(u: UnitCtx, w: WorkUnit, goal: string, cwd: string, extraPinned: string[] = []): string | undefined {
  try {
    const pinned = [...new Set([...extraPinned, ...w.whitelist])].filter((p) => !/[*?[\]{}]/.test(p) && !p.startsWith("..") && !path.isAbsolute(p) && fs.existsSync(path.join(cwd, p)) && fs.statSync(path.join(cwd, p)).isFile());
    const pack = buildContextPack({ repo: u.repo, source: { kind: "dir", dir: cwd }, query: goal, codeOnly: true, pinnedFiles: pinned, learnings: learningsFor(u.deps.paths.dataDir, u.repo.repoId, goal), maxChars: u.deps.config.context.maxChars, maxFiles: u.deps.config.context.maxFiles });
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
          gates: o.gates.map((g) => ({
            name: g.name,
            status: g.status,
            required: g.required,
            detail: g.detail,
            baselineBroken: g.baselineBroken,
            ...(g.status !== "pass" && g.status !== "skipped" && g.outputTail ? { outputTail: clip(g.outputTail, 4000) } : {}),
          })),
          changedFiles: o.changed,
          workerStatus: o.workerStatus,
          failure: o.failure,
          reasons: r.reasons,
          ...(o.candId === winnerId ? {} : mergeError && !r.disqualified ? { mergeError } : {}),
        },
      });
    } catch (e) {
      u.deps.log(`implement ${w.id}: could not record attempt ${o.candId}: ${(e as Error).message}`);
    }
  }
}

function cleanupRound(u: UnitCtx, outcomes: Outcome[], winnerId: string | undefined, keepBranch?: string): void {
  for (const o of outcomes) {
    if (!o.wtPath) continue;
    try {
      removeWorktree(u.integ.cache, { path: o.wtPath, branch: o.branch }, { deleteBranch: o.candId !== winnerId && o.branch !== keepBranch });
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

/** Locked test contents shown to the worker, in total (each file is clipped head+tail when over budget). */
export const TARGET_TEST_CHARS = 6000;

/**
 * The worker's definition of done: the acceptance criteria it covers (from the spec), the exact command that runs the
 * locked tests, the tests themselves, and the implementation map for its criteria. Run evidence: every worker so far saw
 * only the planner's one-line goal, so it had to rediscover what the tests check (wo_eb63: correct fix, then 40 turns
 * spent guessing what else the tests wanted).
 */
export function targetFor(u: Pick<UnitCtx, "deps" | "wo" | "acceptance">, w: Pick<WorkUnit, "covers">, cwd: string): string | undefined {
  const out: string[] = [];
  const spec = u.deps.store.getArtifact<Spec>(u.wo.id, ARTIFACT.spec)?.body;
  const covers = new Set(w.covers ?? []);
  const acs = (spec?.acceptance ?? []).filter((a) => covers.size === 0 || covers.has(a.id));
  if (acs.length) out.push("Acceptance criteria:", ...acs.map((a) => `- ${a.id}: GIVEN ${a.given} WHEN ${a.when} THEN ${a.then}`));
  const files = u.acceptance.files;
  if (files.length) {
    out.push(`The locked acceptance tests below define done. They must pass; you may NOT edit them. Run them with:\n  ${u.acceptance.cmd}`);
    const per = Math.max(800, Math.floor(TARGET_TEST_CHARS / files.length));
    for (const f of files) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(cwd, f), "utf8");
      } catch {
        text = "(not readable in your working directory)";
      }
      out.push(`--- ${f}\n${clip(text, per)}`);
    }
  }
  const map = loadExploration(u.deps, u.wo.id);
  if (map) {
    const crit = map.criteria.filter((c) => covers.size === 0 || covers.has(c.id));
    const lines: string[] = [];
    for (const c of crit) {
      lines.push(`${c.id}: ${c.approach}`);
      for (const f of c.edit) lines.push(`  edit   ${f.path}${f.lines ? `:${f.lines}` : ""} - ${f.why}`);
      for (const f of c.create) lines.push(`  create ${f.path}${f.like ? ` (follow ${f.like})` : ""} - ${f.why}`);
      for (const f of c.reuse) lines.push(`  reuse  ${f.path}${f.symbol ? ` ${f.symbol}` : ""} - ${f.why}`);
    }
    if (lines.length) out.push("Where to change (from the read-only exploration of the real code):", ...lines);
  }
  return out.length ? out.join("\n") : undefined;
}

/**
 * Run the repository's configured formatter (`commands.format`, `{files}`) on a candidate's changed files: only
 * existing, whitelisted, non-protected files, never locked acceptance tests. Returns the files it changed. A formatter
 * failure is not a gate: the candidate's own text stays and the gates judge it.
 */
export async function formatChanged(
  deps: Pick<PipelineDeps, "shell" | "log">,
  repo: { commands: { format?: string; lint?: { timeoutMs?: number } } },
  cwd: string,
  changed: readonly string[],
  whitelist: readonly string[],
  lockedTests: readonly string[],
  /** The file as it was on the base (undefined: new file). Given: formatting is kept only where the worker changed lines. */
  baseOf?: (file: string) => string | undefined,
): Promise<string[]> {
  const t = repo.commands.format;
  if (!t || !t.includes("{files}")) return [];
  const locked = new Set(lockedTests.map((f) => f.replace(/\\/g, "/")));
  const files = changed.filter((f) => !locked.has(f) && matchesAny(f, whitelist) && !matchesAny(f, DEFAULT_PROTECTED_GLOBS) && fs.existsSync(path.join(cwd, f)));
  if (files.length === 0) return [];
  const before = new Map(files.map((f) => [f, fs.readFileSync(path.join(cwd, f), "utf8")]));
  try {
    await deps.shell(renderTestCmd(t, files), cwd, repo.commands.lint?.timeoutMs ?? 300_000);
  } catch (e) {
    deps.log(`format: ${(e as Error).message}; keeping the files as written`);
    return [];
  }
  return files.filter((f) => {
    try {
      const p = path.join(cwd, f);
      let now = fs.readFileSync(p, "utf8");
      if (baseOf && now !== before.get(f)) {
        const scoped = keepFormattingNear(baseOf(f), before.get(f)!, now);
        if (scoped !== now) fs.writeFileSync(p, scoped);
        now = scoped;
      }
      return now !== before.get(f);
    } catch {
      return false;
    }
  });
}

/** A file as checked out at `sha` (eol/filters applied like a checkout); undefined when it did not exist there. */
export function fileAt(cwd: string, sha: string, file: string): string | undefined {
  const r = tryGit(cwd, ["cat-file", "--filters", `${sha}:${file}`]);
  return r.code === 0 ? r.stdout : undefined;
}

/**
 * Re-run the acceptance command with the formatted files put back as the worker wrote them (`pre.sha`), then restore
 * the formatted text. True when the tests pass only on the unformatted layout.
 */
export async function acceptancePassesUnformatted(deps: Pick<PipelineDeps, "shell">, cwd: string, pre: { sha: string; files: string[] }, cmd: string, timeoutMs: number): Promise<boolean> {
  // Byte-exact both ways (no line-ending conversion): the restored text must be exactly what was committed.
  const co = tryGit(cwd, ["-c", "core.autocrlf=false", "checkout", pre.sha, "--", ...pre.files]);
  if (co.code !== 0) return false;
  try {
    const r = await deps.shell(cmd, cwd, timeoutMs);
    return r.code === 0;
  } finally {
    tryGit(cwd, ["-c", "core.autocrlf=false", "checkout", "HEAD", "--", ...pre.files]);
  }
}
