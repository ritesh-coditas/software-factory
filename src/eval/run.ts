import fs from "node:fs";
import path from "node:path";
import {
  candidateKey,
  createFactoryRuntime,
  preflight,
  resolveModel,
  type CandidateCfg,
  type FactoryModelRuntime,
  type ModelsConfig,
  type PreflightResult,
} from "../models/registry.ts";
import { assertHostExecFlag } from "../onboard/hostexec.ts";
import type { GuardOptions } from "../worker/guard.ts";
import { runWorker } from "../worker/run.ts";
import type { WorkerBudget, WorkerResult } from "../worker/types.ts";
import type { EvalCase } from "./cases.ts";
import { git, runShell, snapshotRepo, writeFilesFromCommit } from "./gitutil.ts";
import { prepareWorkdir } from "./mine.ts";
import { renderTestCmd } from "./testcmd.ts";

export const DEFAULT_EVAL_BUDGET: WorkerBudget = { maxTurns: 40, maxTokens: 1_000_000, timeoutMs: 15 * 60_000 };

export interface EvalOutcome {
  /** Hidden tests (from the real fix commit) pass on the worker's result. */
  testsPass: boolean;
  /** Whole-suite regression check; undefined = not enforced for this case. */
  fullPass?: boolean;
  /** Strict verdict: tests pass AND regression ok AND the worker honoured the submit contract. */
  pass: boolean;
  reason: string;
  testTail?: string;
  diffFiles: string[];
}

export interface EvalRecord {
  caseId: string;
  repoName: string;
  model: string;
  family?: string;
  rep: number;
  result: WorkerResult;
  outcome: EvalOutcome;
}

export interface EvalOptions {
  cases: EvalCase[];
  cfg: ModelsConfig;
  outDir: string;
  models?: string[];
  repeats: number;
  concurrency: number;
  budget?: Partial<WorkerBudget>;
  guard?: Partial<GuardOptions>;
  skipPreflight?: boolean;
  /** Required: the judge runs the cases' (repo-owned) tests on this host with no sandbox. */
  approveHostExec?: boolean;
  testTimeoutMs?: number;
  onProgress?: (line: string) => void;
}

const safe = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, "_");

export function buildGoal(c: EvalCase): string {
  return [
    c.ticket.trim(),
    "",
    "Change the code so the behaviour described above is correct. Do not edit existing tests.",
    `Run the project's tests with: ${c.fullCmd ?? renderTestCmd(c.testCmd, [])}`,
  ].join("\n");
}

export interface EvalOutput {
  records: EvalRecord[];
  skipped: PreflightResult[];
}

export async function runEval(opts: EvalOptions): Promise<EvalOutput> {
  assertHostExecFlag(opts.approveHostExec, "run eval cases (workers and ground-truth tests execute repo code)");
  const say = opts.onProgress ?? (() => {});
  fs.mkdirSync(opts.outDir, { recursive: true });
  if (!opts.cases.length) throw new Error("no cases to run");

  let candidates = opts.cfg.candidates;
  if (opts.models?.length) candidates = candidates.filter((c) => opts.models!.some((m) => candidateKey(c).includes(m)));
  if (!candidates.length) throw new Error("no candidate models selected");

  const skipped: PreflightResult[] = [];
  let runnable: CandidateCfg[] = candidates;
  if (!opts.skipPreflight) {
    const pf = await preflight({ ...opts.cfg, candidates });
    skipped.push(...pf.filter((p) => p.status === "no_key" || p.status === "not_in_catalog"));
    runnable = pf.filter((p) => p.status === "ok" || p.status === "catalog_error").map((p) => p.candidate);
    for (const s of skipped) say(`skip ${candidateKey(s.candidate)}: ${s.status}${s.detail ? ` (${s.detail})` : ""}`);
    if (!runnable.length) throw new Error(`No runnable candidates (${skipped.length} skipped). Set provider API keys and confirm ids with \`npm run models:list\`.`);
  }

  const rt = await createFactoryRuntime(opts.cfg, path.join(opts.outDir, "pi-agent"));
  const jobs: Array<() => Promise<EvalRecord>> = [];
  for (const cand of runnable) {
    const model = resolveModel(rt, cand);
    for (const c of opts.cases) {
      for (let rep = 1; rep <= opts.repeats; rep++) jobs.push(() => runOne({ cand, model, c, rep, rt, opts, say }));
    }
  }

  const records: EvalRecord[] = [];
  const jsonl = path.join(opts.outDir, "results.jsonl");
  fs.writeFileSync(jsonl, "");
  let next = 0;
  const lane = async () => {
    while (next < jobs.length) {
      const rec = await jobs[next++]!();
      records.push(rec);
      fs.appendFileSync(jsonl, JSON.stringify(rec) + "\n");
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, lane));
  return { records, skipped };
}

async function runOne(a: {
  cand: CandidateCfg;
  model: ReturnType<typeof resolveModel>;
  c: EvalCase;
  rep: number;
  rt: FactoryModelRuntime;
  opts: EvalOptions;
  say: (s: string) => void;
}): Promise<EvalRecord> {
  const { cand, model, c, rep, rt, opts, say } = a;
  const key = candidateKey(cand);
  const runDir = path.join(opts.outDir, "work", safe(key), c.id, String(rep));
  const cwd = path.join(runDir, "repo");
  fs.rmSync(runDir, { recursive: true, force: true });

  let result: WorkerResult;
  let outcome: EvalOutcome;
  try {
    snapshotRepo(c.repoPath, c.baseSha, cwd); // history-free: the worker cannot read the fix from git
    const prepErr = prepareWorkdir(cwd, c, opts.testTimeoutMs ?? 300_000);
    if (prepErr) throw new Error(prepErr);

    if (!model) {
      result = harnessFailure(key, c.id, "model_not_found", `model ${key} not registered`);
    } else {
      result = await runWorker({
        task: {
          id: `${c.id}#${rep}`,
          cwd,
          goal: buildGoal(c),
          filesWhitelist: c.whitelist,
          protectedFiles: c.protectedFiles,
          budget: { ...DEFAULT_EVAL_BUDGET, ...opts.budget },
        },
        model,
        modelRuntime: rt.runtime,
        agentDir: rt.agentDir,
        guard: opts.guard,
        transcriptPath: path.join(runDir, "transcript.jsonl"),
      });
    }
    outcome = judge(c, cwd, result, runDir, opts.testTimeoutMs ?? 300_000);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    result = harnessFailure(key, c.id, "unknown", msg);
    outcome = { testsPass: false, pass: false, reason: `harness error: ${msg.slice(0, 300)}`, diffFiles: [] };
  }

  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify({ result, outcome }, null, 2));
  say(`${outcome.pass ? "PASS" : "FAIL"} ${key} ${c.id}#${rep} [${result.status}] turns=${result.metrics.turns} tok=${result.metrics.tokensIn + result.metrics.tokensOut}${outcome.pass ? "" : " - " + outcome.reason}`);
  return { caseId: c.id, repoName: c.repoName, model: key, family: cand.family, rep, result, outcome };
}

export interface GroundTruth {
  testsPass: boolean;
  timedOut: boolean;
  /** Whole-suite regression check; undefined = not enforced for this case (or the targeted tests already failed). */
  fullPass?: boolean;
  tail: string;
}

/** Apply the withheld tests (from the real fix commit) onto `cwd`, run them, then the regression suite. Shared by arm A and the pipeline arms. */
export function runGroundTruth(c: EvalCase, cwd: string, timeoutMs: number): GroundTruth {
  writeFilesFromCommit(c.repoPath, c.fixSha, c.hiddenTests.map((t) => t.path), cwd);
  const t = runShell(renderTestCmd(c.testCmd, c.runnableTests), cwd, timeoutMs);
  const testsPass = t.code === 0;
  let fullPass: boolean | undefined;
  if (testsPass && c.fullCmd && c.fullOkAtFix) fullPass = runShell(c.fullCmd, cwd, timeoutMs).code === 0;
  return { testsPass, timedOut: t.timedOut, fullPass, tail: t.tail };
}

/** Ground-truth verdict: apply the withheld tests, run them, then the regression suite. The model's own claims are ignored. */
export function judge(c: EvalCase, cwd: string, result: WorkerResult, runDir: string, timeoutMs: number): EvalOutcome {
  // keep the produced patch for human review (before hidden tests are added)
  let diffFiles: string[] = [];
  try {
    git(cwd, ["add", "-A"]);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "patch.diff"), git(cwd, ["diff", "--cached", "HEAD"]));
    diffFiles = git(cwd, ["diff", "--cached", "--name-only", "HEAD"]).split("\n").filter(Boolean);
  } catch {
    /* patch capture is best-effort */
  }

  const gt = runGroundTruth(c, cwd, timeoutMs);
  const { testsPass, fullPass } = gt;
  const t = { timedOut: gt.timedOut, tail: gt.tail };

  const submitted = result.status === "submitted";
  const reasons: string[] = [];
  if (!testsPass) reasons.push(t.timedOut ? "hidden tests timed out" : "hidden tests fail");
  else if (fullPass === false) reasons.push("regression: full suite fails");
  if (testsPass && fullPass !== false && !submitted) reasons.push(`tests pass but worker contract not honoured (${result.failure})`);
  const pass = testsPass && fullPass !== false && submitted;
  return { testsPass, fullPass, pass, reason: pass ? "ok" : reasons.join("; "), testTail: pass ? undefined : t.tail.slice(-1200), diffFiles };
}

function harnessFailure(model: string, taskId: string, failure: WorkerResult["failure"], error: string): WorkerResult {
  return {
    taskId,
    model,
    status: "error",
    failure,
    changedFiles: [],
    scopeViolations: [],
    metrics: { turns: 0, toolCalls: 0, toolErrors: 0, guardBlocks: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, costUsd: 0, wallMs: 0 },
    events: [],
    error,
  };
}
