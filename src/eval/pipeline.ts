import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertHostExecFlag, loadRepoConfig, onboardRepo, saveRepoConfig } from "../onboard/index.ts";
import { cachePathFor, ensureIntegration } from "../pipeline/common.ts";
import { runWorkOrder } from "../pipeline/orchestrator.ts";
import { defaultStages } from "../pipeline/stages.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type PipelineDeps, type Stage } from "../pipeline/types.ts";
import { commitAll, headSha } from "../vcs/hygiene.ts";
import { tryGit } from "../vcs/util.ts";
import { deliveryBranchName } from "../vcs/names.ts";
import type { WoState } from "../schemas/index.ts";
import type { EvalCase } from "./cases.ts";
import { git, snapshotRepo, writeFilesFromCommit } from "./gitutil.ts";
import { limitedLlm, limitedWorker, newCounters, type CallCounters, type TokenBucket } from "./limiter.ts";
import { prepareWorkdir } from "./mine.ts";
import { runGroundTruth, type EvalRecord } from "./run.ts";
import { renderTestCmd } from "./testcmd.ts";

/**
 * Arms (same cases, same judge):
 *  A  worker only (eval:run, existing M1 harness; converted with `fromWorkerRecord`)
 *  B  full pipeline, spec AUTO-approved (flagged; pessimistic: a human would catch bad specs)
 *  C  full pipeline with the test-author stage REPLACED by the withheld ground-truth tests (upper bound for implementation)
 */
export type Arm = "A" | "B" | "C";

export interface StageUsage {
  calls: number;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  /** JSON stages: replies that were empty / cut off at max_tokens (F4). Absent = 0. */
  emptyContent?: number;
}

export interface PipelineEvalRecord {
  caseId: string;
  repoName: string;
  arm: Arm;
  rep: number;
  woId?: string;
  /** Final work-order state (or "harness_error" / "worker_only"). */
  terminal: string;
  reachedAwaitingMerge: boolean;
  /** Last state the work order was in before it escalated (the stage that gave up). */
  escalatedAt?: string;
  escalationReason?: string;
  /** Ground truth on the delivery branch (absent when nothing was delivered). */
  groundTruth?: { testsPass: boolean; fullPass?: boolean; reason: string; testTail?: string };
  /** Delivered AND ground-truth tests pass AND no regression in the full suite. */
  mergeable: boolean;
  /** Reached awaiting_merge but is not mergeable: a confident wrong PR. */
  falseAccept: boolean;
  /** The spec gate was passed by the harness, not a human. */
  specAutoApproved: boolean;
  perStage: Record<string, StageUsage>;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  wallMs: number;
  /** Wall time per state the work order passed through. */
  stageWallMs: Record<string, number>;
  rateLimited: { llm: number; worker: number };
  stamp?: { configHash: string; promptHash: string };
  harnessError?: string;
}

export interface PipelineEvalOptions {
  cases: EvalCase[];
  arms: Array<Exclude<Arm, "A">>;
  repeats?: number;
  outDir: string;
  /** Fully wired deps (real `buildDeps`, or scripted fakes in tests). `deps.paths.dataDir` is where WOs and repos live. */
  deps: PipelineDeps;
  /** Required: the pipeline and the judge run repo code on this host with no sandbox. */
  approveHostExec: boolean;
  /** Global rate limiter shared by every model call in the run (concurrency is always 1). */
  limiter?: TokenBucket;
  maxSteps?: number;
  testTimeoutMs?: number;
  /** Keep per-run client snapshots and judge checkouts. Default false (deleted after judging). */
  keepWork?: boolean;
  /** Test hook: extra stage overrides for the pipeline (applied after the arm's own). */
  stages?: Partial<Record<WoState, Stage>>;
  onProgress?: (line: string) => void;
}

const safe = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, "_");
const shortHash = (s: string) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 10);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Arm C: write the withheld tests (from the real fix commit) as the work order's acceptance tests, instead of asking a model. */
export function oracleTestStage(c: EvalCase): Stage {
  return async ({ deps, wo, repo }) => {
    try {
      const integ = ensureIntegration(deps, wo, repo);
      tryGit(integ.path, ["reset", "-q", "--hard", integ.baseSha]);
      tryGit(integ.path, ["clean", "-fdq"]);
      const paths = c.hiddenTests.map((t) => t.path);
      writeFilesFromCommit(c.repoPath, c.fixSha, paths, integ.path);
      const commitSha = commitAll(integ.path, `factory(eval): oracle acceptance tests for ${wo.id}`) ?? headSha(integ.path);
      const specVersion = deps.store.getArtifact(wo.id, ARTIFACT.spec)?.version ?? 1;
      const body: AcceptanceTestsArtifact = {
        files: paths,
        cmd: renderTestCmd(c.testCmd, c.runnableTests),
        specVersion,
        commitSha,
        // red on the base by construction: the case was only kept if the hidden tests failed on baseSha
        redEvidence: c.validation.baseTail.slice(-2000),
      };
      deps.store.putArtifact(wo.id, ARTIFACT.acceptanceTests, body);
      return { type: "tests_authored", payload: { testFiles: paths }, actor: "system" };
    } catch (e) {
      return { type: "escalate", payload: { reason: `oracle test stage failed: ${errText(e)}` } };
    }
  };
}

/** Convert an arm-A (worker-only) record into the common shape so all arms are compared by the same code. */
export function fromWorkerRecord(r: EvalRecord): PipelineEvalRecord {
  const reached = r.result.status === "submitted";
  const mergeable = r.outcome.pass;
  return {
    caseId: r.caseId,
    repoName: r.repoName,
    arm: "A",
    rep: r.rep,
    terminal: "worker_only",
    reachedAwaitingMerge: reached,
    ...(r.outcome.pass ? {} : { escalationReason: r.outcome.reason }),
    groundTruth: { testsPass: r.outcome.testsPass, ...(r.outcome.fullPass !== undefined ? { fullPass: r.outcome.fullPass } : {}), reason: r.outcome.reason, ...(r.outcome.testTail ? { testTail: r.outcome.testTail } : {}) },
    mergeable,
    falseAccept: reached && !mergeable,
    specAutoApproved: false,
    perStage: { worker: { calls: 1, tokensIn: r.result.metrics.tokensIn, tokensOut: r.result.metrics.tokensOut, usd: r.result.metrics.costUsd } },
    tokensIn: r.result.metrics.tokensIn,
    tokensOut: r.result.metrics.tokensOut,
    usd: r.result.metrics.costUsd,
    wallMs: r.result.metrics.wallMs,
    stageWallMs: { worker: r.result.metrics.wallMs },
    rateLimited: { llm: 0, worker: r.result.failure === "provider_rate_limit" ? 1 : 0 },
  };
}

/** Empty / cut-off reply count a JSON stage stored in attempts.detail (recordUsage); 0 when absent. */
function emptyContentOf(detail: unknown): number {
  const n = detail && typeof detail === "object" ? (detail as { emptyContent?: unknown }).emptyContent : undefined;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

function usageByStage(deps: PipelineDeps, woId: string): { perStage: Record<string, StageUsage>; tokensIn: number; tokensOut: number; usd: number } {
  const perStage: Record<string, StageUsage> = {};
  let tokensIn = 0;
  let tokensOut = 0;
  let usd = 0;
  for (const a of deps.store.listAttempts(woId)) {
    // model-call attempts use the stage name as taskId; worker attempts use the plan task id -> group them under "implement"
    const stage = ["triage", "spec", "test_author", "plan", "decompose"].includes(a.taskId) || a.taskId.startsWith("review") ? a.taskId : "implement";
    const u = (perStage[stage] ??= { calls: 0, tokensIn: 0, tokensOut: 0, usd: 0 });
    u.calls++;
    u.tokensIn += a.tokensIn;
    u.tokensOut += a.tokensOut;
    u.usd += a.usd;
    const empty = stage === "implement" ? 0 : emptyContentOf(a.detail);
    if (empty > 0) u.emptyContent = (u.emptyContent ?? 0) + empty;
    tokensIn += a.tokensIn;
    tokensOut += a.tokensOut;
    usd += a.usd;
  }
  return { perStage, tokensIn, tokensOut, usd };
}

function escalationInfo(deps: PipelineDeps, woId: string): { at?: string } {
  const evs = deps.store.listEvents(woId);
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!;
    if (e.toState === "escalated" && e.fromState) return { at: e.fromState };
  }
  return {};
}

/** Check out the delivery branch in a throwaway worktree of the factory cache, apply the withheld tests, run them. */
function judgeDelivery(c: EvalCase, deps: PipelineDeps, repoId: string, woId: string, workDir: string, timeoutMs: number): NonNullable<PipelineEvalRecord["groundTruth"]> {
  const cache = cachePathFor(deps, repoId);
  const branch = deliveryBranchName(woId);
  const dir = path.join(workDir, "judge");
  fs.rmSync(dir, { recursive: true, force: true });
  git(cache, ["worktree", "add", "--detach", dir, branch]);
  try {
    const prep = prepareWorkdir(dir, c, timeoutMs);
    if (prep) return { testsPass: false, reason: `judge setup failed: ${prep}` };
    const gt = runGroundTruth(c, dir, timeoutMs);
    const reasons: string[] = [];
    if (!gt.testsPass) reasons.push(gt.timedOut ? "hidden tests timed out" : "hidden tests fail");
    else if (gt.fullPass === false) reasons.push("regression: full suite fails");
    return { testsPass: gt.testsPass, ...(gt.fullPass !== undefined ? { fullPass: gt.fullPass } : {}), reason: reasons.length ? reasons.join("; ") : "ok", ...(reasons.length ? { testTail: gt.tail.slice(-1200) } : {}) };
  } finally {
    try {
      git(cache, ["worktree", "remove", "--force", dir]);
    } catch {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** Run ONE (case, arm, rep): snapshot -> onboard -> work order -> drive (auto-approving the spec) -> judge. Never throws. */
export async function runPipelineCase(o: { c: EvalCase; arm: Exclude<Arm, "A">; rep: number; opts: PipelineEvalOptions; deps: PipelineDeps; counters: CallCounters }): Promise<PipelineEvalRecord> {
  const { c, arm, rep, opts, deps, counters } = o;
  const timeoutMs = opts.testTimeoutMs ?? 300_000;
  const repoId = `e${arm.toLowerCase()}${shortHash(c.id)}r${rep}`;
  const workDir = path.join(opts.outDir, "work", `${arm}-${safe(c.id)}-${rep}`);
  const t0 = Date.now();
  const before = { ...counters };
  const base: PipelineEvalRecord = {
    caseId: c.id,
    repoName: c.repoName,
    arm,
    rep,
    terminal: "harness_error",
    reachedAwaitingMerge: false,
    mergeable: false,
    falseAccept: false,
    specAutoApproved: false,
    perStage: {},
    tokensIn: 0,
    tokensOut: 0,
    usd: 0,
    wallMs: 0,
    stageWallMs: {},
    rateLimited: { llm: 0, worker: 0 },
    ...(deps.stamp ? { stamp: deps.stamp } : {}),
  };
  let woId: string | undefined;
  try {
    // 1. a history-free client repo at the case's base commit, runnable (deps linked / installed)
    const client = path.join(workDir, "client");
    fs.rmSync(workDir, { recursive: true, force: true });
    snapshotRepo(c.repoPath, c.baseSha, client);
    const prep = prepareWorkdir(client, c, timeoutMs);
    if (prep) throw new Error(prep);
    const cfg = await onboardRepo({ sourcePath: client, repoId, dataDir: deps.paths.dataDir, approveHostExec: { by: "eval-harness" } });
    if (fs.existsSync(path.join(client, "node_modules"))) saveRepoConfig(deps.paths.dataDir, { ...(loadRepoConfig(deps.paths.dataDir, repoId) ?? cfg), linkDeps: true });

    // 2. the work order, driven to a terminal / human-gate state; the spec gate is passed by the harness (flagged)
    const wo = deps.store.createWorkOrder({ repoId, title: c.subject.slice(0, 300) || c.id, intent: c.ticket, source: { adapter: "intent" } });
    woId = wo.id;
    const stages = { ...defaultStages(), ...(arm === "C" ? { test_authoring: oracleTestStage(c) } : {}), ...opts.stages };
    const stageWallMs: Record<string, number> = {};
    let curState: string | undefined;
    let curStart = Date.now();
    const lap = () => {
      if (curState) stageWallMs[curState] = (stageWallMs[curState] ?? 0) + (Date.now() - curStart);
    };
    let specAuto = false;
    for (let guard = 0; guard < 8; guard++) {
      await runWorkOrder(deps, wo.id, {
        stages,
        maxSteps: opts.maxSteps ?? 60,
        onStageStart: (s) => {
          lap();
          curState = s;
          curStart = Date.now();
        },
      });
      lap();
      curState = undefined;
      const now = deps.store.getWorkOrder(wo.id)!;
      if (now.state !== "awaiting_spec_approval") break;
      const spec = deps.store.getArtifact(wo.id, ARTIFACT.spec);
      deps.store.applyTransition(wo.id, "spec_approved", { by: "eval-harness (auto-approved)", specVersion: spec?.version ?? 1 }, { actor: "system", expectedVersion: now.version });
      specAuto = true;
    }
    const final = deps.store.getWorkOrder(wo.id)!;
    const reached = final.state === "awaiting_merge";
    const usage = usageByStage(deps, wo.id);
    const rec: PipelineEvalRecord = {
      ...base,
      woId: wo.id,
      terminal: final.state,
      reachedAwaitingMerge: reached,
      specAutoApproved: specAuto,
      stageWallMs,
      ...usage,
    };
    if (final.state === "escalated") {
      const esc = escalationInfo(deps, wo.id);
      if (esc.at) rec.escalatedAt = esc.at;
      if (final.escalationReason) rec.escalationReason = final.escalationReason.slice(0, 500);
    }

    // 3. ground truth on what would be handed to a human
    if (reached) {
      rec.groundTruth = judgeDelivery(c, deps, repoId, wo.id, workDir, timeoutMs);
      rec.mergeable = rec.groundTruth.testsPass && rec.groundTruth.fullPass !== false;
      rec.falseAccept = !rec.mergeable;
    }
    rec.wallMs = Date.now() - t0;
    rec.rateLimited = { llm: counters.llmRateLimited - before.llmRateLimited, worker: counters.workerRateLimited - before.workerRateLimited };
    return rec;
  } catch (e) {
    const usage = woId ? usageByStage(deps, woId) : { perStage: {}, tokensIn: 0, tokensOut: 0, usd: 0 };
    return {
      ...base,
      ...(woId ? { woId } : {}),
      ...usage,
      harnessError: errText(e).slice(0, 500),
      wallMs: Date.now() - t0,
      rateLimited: { llm: counters.llmRateLimited - before.llmRateLimited, worker: counters.workerRateLimited - before.workerRateLimited },
    };
  } finally {
    if (!opts.keepWork) fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

export interface PipelineEvalOutput {
  records: PipelineEvalRecord[];
  /** Valid = the harness itself did not fail (a run that escalated or failed on its merits is valid). */
  validRate: number;
  counters: CallCounters;
}

/** Run every (case, arm, rep) sequentially (concurrency 1) and append each record to `<outDir>/pipeline-results.jsonl`. */
export async function runPipelineEval(opts: PipelineEvalOptions): Promise<PipelineEvalOutput> {
  assertHostExecFlag(opts.approveHostExec, "run the pipeline eval (the factory and the judge execute repo code)");
  if (!opts.cases.length) throw new Error("no cases to run");
  if (!opts.arms.length) throw new Error("no arms selected");
  fs.mkdirSync(opts.outDir, { recursive: true });
  const say = opts.onProgress ?? (() => {});
  const counters = newCounters();
  const deps: PipelineDeps = opts.limiter ? { ...opts.deps, llm: limitedLlm(opts.deps.llm, opts.limiter, counters), worker: limitedWorker(opts.deps.worker, opts.limiter, counters) } : { ...opts.deps };
  const jsonl = path.join(opts.outDir, "pipeline-results.jsonl");
  fs.writeFileSync(jsonl, "");
  const records: PipelineEvalRecord[] = [];
  for (const c of opts.cases) {
    for (const arm of opts.arms) {
      for (let rep = 1; rep <= (opts.repeats ?? 1); rep++) {
        const rec = await runPipelineCase({ c, arm, rep, opts, deps, counters });
        records.push(rec);
        fs.appendFileSync(jsonl, JSON.stringify(rec) + "\n");
        say(`${rec.mergeable ? "MERGEABLE" : rec.falseAccept ? "FALSE-ACCEPT" : rec.harnessError ? "HARNESS-ERROR" : "no-yield"} arm=${arm} ${c.id}#${rep} -> ${rec.terminal}${rec.escalatedAt ? ` (at ${rec.escalatedAt})` : ""} tok=${rec.tokensIn + rec.tokensOut} ${Math.round(rec.wallMs / 1000)}s${rec.harnessError ? ` - ${rec.harnessError.slice(0, 120)}` : ""}`);
      }
    }
  }
  const valid = records.filter((r) => !r.harnessError).length;
  return { records, validRate: records.length ? valid / records.length : 1, counters };
}
