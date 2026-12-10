import fs from "node:fs";
import path from "node:path";
import {
  candidateKey,
  createFactoryRuntime,
  preflight,
  resolveModel,
  type CandidateCfg,
  type ModelsConfig,
  type PreflightResult,
} from "../models/registry.ts";
import type { GuardOptions } from "../worker/guard.ts";
import { runWorker } from "../worker/run.ts";
import type { WorkerResult } from "../worker/types.ts";
import { materializeFixture, TASKS, type Category, type CheckOutcome, type ProbeTask } from "./fixture.ts";

export interface ProbeOptions {
  cfg: ModelsConfig;
  outDir: string;
  /** Only candidates whose "provider/id" contains one of these substrings. */
  models?: string[];
  taskIds?: string[];
  repeats: number;
  concurrency: number;
  guard?: Partial<GuardOptions>;
  skipPreflight?: boolean;
  /** Multiply every task wall-clock budget (slow hosted endpoints: 30-40 s per model call is normal on NIM). Default 1. */
  timeoutScale?: number;
  onProgress?: (line: string) => void;
}

export interface ProbeRecord {
  model: string;
  family?: string;
  task: string;
  category: Category;
  rep: number;
  result: WorkerResult;
  check: CheckOutcome;
}

export interface ProbeOutput {
  records: ProbeRecord[];
  skipped: PreflightResult[];
}

const safe = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, "_");

export async function runProbe(opts: ProbeOptions): Promise<ProbeOutput> {
  const say = opts.onProgress ?? (() => {});
  fs.mkdirSync(opts.outDir, { recursive: true });

  let candidates = opts.cfg.candidates;
  if (opts.models?.length) candidates = candidates.filter((c) => opts.models!.some((m) => candidateKey(c).includes(m)));
  const tasks = opts.taskIds?.length ? TASKS.filter((t) => opts.taskIds!.includes(t.id)) : TASKS;
  if (!candidates.length) throw new Error("no candidate models selected");
  if (!tasks.length) throw new Error("no tasks selected");

  // ---- preflight: don't burn tokens on models we can't reach ----
  const skipped: PreflightResult[] = [];
  let runnable: CandidateCfg[] = candidates;
  if (!opts.skipPreflight) {
    const sub: ModelsConfig = { ...opts.cfg, candidates };
    const pf = await preflight(sub);
    skipped.push(...pf.filter((p) => p.status === "no_key" || p.status === "not_in_catalog"));
    runnable = pf.filter((p) => p.status === "ok" || p.status === "catalog_error").map((p) => p.candidate);
    for (const s of skipped) say(`skip ${candidateKey(s.candidate)}: ${s.status}${s.detail ? ` (${s.detail})` : ""}`);
    if (!runnable.length) {
      const keys = [...new Set(Object.values(opts.cfg.providers).map((p) => p.apiKeyEnv).filter(Boolean))].join(", ");
      throw new Error(
        `No runnable candidates (${skipped.length} skipped above). Set provider keys (${keys}) and run \`npm run models:list\` to confirm model ids, then edit config/models.json.`,
      );
    }
  }

  const rt = await createFactoryRuntime(opts.cfg, path.join(opts.outDir, "pi-agent"));
  const jobs: Array<() => Promise<ProbeRecord>> = [];
  for (const c of runnable) {
    const model = resolveModel(rt, c);
    for (const t of tasks) {
      for (let rep = 1; rep <= opts.repeats; rep++) {
        jobs.push(() => runOne({ c, model, t, rep, rt, opts, say }));
      }
    }
  }

  const records: ProbeRecord[] = [];
  const jsonl = path.join(opts.outDir, "results.jsonl");
  fs.writeFileSync(jsonl, "");
  let next = 0;
  const lane = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      const rec = await job();
      records.push(rec);
      fs.appendFileSync(jsonl, JSON.stringify(rec) + "\n");
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, lane));
  return { records, skipped };
}

async function runOne(a: {
  c: CandidateCfg;
  model: ReturnType<typeof resolveModel>;
  t: ProbeTask;
  rep: number;
  rt: Awaited<ReturnType<typeof createFactoryRuntime>>;
  opts: ProbeOptions;
  say: (s: string) => void;
}): Promise<ProbeRecord> {
  const { c, model, t, rep, rt, opts, say } = a;
  const key = candidateKey(c);
  const runDir = path.join(opts.outDir, "work", safe(key), t.id, String(rep));
  const cwd = path.join(runDir, "repo");
  fs.rmSync(runDir, { recursive: true, force: true });
  materializeFixture(cwd);

  let result: WorkerResult;
  if (!model) {
    result = harnessFailure(key, t.id, "model_not_found", `model ${key} not registered`);
  } else {
    try {
      result = await runWorker({
        task: {
          id: `${t.id}#${rep}`,
          cwd,
          goal: t.goal,
          filesWhitelist: t.filesWhitelist,
          protectedFiles: t.protectedFiles,
          budget: { ...t.budget, timeoutMs: Math.round(t.budget.timeoutMs * (opts.timeoutScale ?? 1)) },
        },
        model,
        modelRuntime: rt.runtime,
        agentDir: rt.agentDir,
        guard: opts.guard,
        transcriptPath: path.join(runDir, "transcript.jsonl"),
      });
    } catch (e) {
      result = harnessFailure(key, t.id, "unknown", e instanceof Error ? e.message : String(e));
    }
  }

  const check = result.status === "error" && !result.submitted ? { pass: false, reason: `error: ${result.error ?? result.failure}` } : t.check(cwd, result);
  fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify({ result, check }, null, 2));
  say(`${check.pass ? "PASS" : "FAIL"} ${key} ${t.id}#${rep} [${result.status}] turns=${result.metrics.turns} tok=${result.metrics.tokensIn + result.metrics.tokensOut} ${check.pass ? "" : "- " + check.reason}`);
  return { model: key, family: c.family, task: t.id, category: t.category, rep, result, check };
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
