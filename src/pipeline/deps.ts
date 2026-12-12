import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runShell } from "../eval/gitutil.ts";
import { createFactoryRuntime, loadModelsConfig, resolveModel, unresolvedReason, type FactoryModelRuntime } from "../models/registry.ts";
import { loadRepoConfig } from "../onboard/index.ts";
import { openStore } from "../store/index.ts";
import type { WorkerResult } from "../worker/types.ts";
import { wrapLlm, wrapWorker } from "../reporting/index.ts";
import { loadPipelineConfig } from "./config.ts";
import { effectiveConfig, loadModelSettings, usableFallbacks } from "./settings.ts";
import type { LlmClient, ModelRef, Paths, PipelineDeps, WorkerRunner } from "./types.ts";

/** Repo root (this file lives in <root>/src/pipeline). */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface BuildDepsOptions {
  dataDir: string;
  /** Default: env FACTORY_MODELS, else <repo>/config/models.json. */
  modelsFile?: string;
  /** Default: env FACTORY_PIPELINE, else <repo>/config/pipeline.json when it exists, else built-in defaults. */
  pipelineFile?: string;
  env?: NodeJS.ProcessEnv;
}

export function pathsFor(dataDir: string): Paths {
  const d = path.resolve(dataDir);
  return {
    dataDir: d,
    cacheRoot: path.join(d, "cache"),
    workRoot: path.join(d, "work"),
    agentDir: path.join(d, "agent"),
    receiptsDir: path.join(d, "receipts"),
    transcriptsDir: path.join(d, "transcripts"),
  };
}

function failedWorker(taskId: string, model: ModelRef, failure: WorkerResult["failure"], error: string): WorkerResult {
  return {
    taskId,
    model: `${model.provider}/${model.id}`,
    status: "error",
    failure,
    changedFiles: [],
    scopeViolations: [],
    metrics: { turns: 0, toolCalls: 0, toolErrors: 0, guardBlocks: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, costUsd: 0, wallMs: 0 },
    events: [],
    error,
  };
}

/** Real WorkerRunner: one lazily-created, cached isolated pi runtime per agentDir; an unresolvable model is an error result. */
function realWorker(models: ReturnType<typeof loadModelsConfig>, defaultAgentDir: string, env: NodeJS.ProcessEnv): WorkerRunner {
  const runtimes = new Map<string, Promise<FactoryModelRuntime>>();
  return async (task, ref, opts) => {
    const agentDir = opts.agentDir || defaultAgentDir;
    let pending = runtimes.get(agentDir);
    if (!pending) {
      pending = createFactoryRuntime(models, agentDir, env);
      runtimes.set(agentDir, pending);
    }
    let rt: FactoryModelRuntime;
    try {
      rt = await pending;
    } catch (e) {
      runtimes.delete(agentDir);
      return failedWorker(task.id, ref, "unknown", `could not create the pi model runtime: ${e instanceof Error ? e.message : String(e)}`);
    }
    const model = resolveModel(rt, ref);
    // e.g. CLOUDFLARE_ACCOUNT_ID unset: a configuration problem like a missing key, not a missing model.
    const missingEnv = model ? undefined : unresolvedReason(rt, ref);
    if (missingEnv) return failedWorker(task.id, ref, "provider_auth", `model ${ref.provider}/${ref.id}: ${missingEnv}`);
    if (!model) return failedWorker(task.id, ref, "model_not_found", `model ${ref.provider}/${ref.id} is not defined in the models config (check provider and id)`);
    const { runWorker } = await import("../worker/run.ts");
    return runWorker({ task, model, modelRuntime: rt.runtime, agentDir, ...(opts.transcriptPath ? { transcriptPath: opts.transcriptPath } : {}) });
  };
}

/** Wire the real, network-capable dependencies. Nothing is contacted until a stage actually calls a model. */
export async function buildDeps(o: BuildDepsOptions): Promise<PipelineDeps> {
  const env = o.env ?? process.env;
  const paths = pathsFor(o.dataDir);
  fs.mkdirSync(paths.dataDir, { recursive: true });

  const modelsFile = path.resolve(o.modelsFile ?? env.FACTORY_MODELS ?? path.join(ROOT, "config", "models.json"));
  if (!fs.existsSync(modelsFile)) throw new Error(`models config not found: ${modelsFile} (set --models / FACTORY_MODELS)`);
  const models = loadModelsConfig(modelsFile);

  const explicitPipeline = o.pipelineFile ?? env.FACTORY_PIPELINE;
  if (explicitPipeline && !fs.existsSync(explicitPipeline)) throw new Error(`pipeline config not found: ${explicitPipeline}`);
  const configDir = path.join(ROOT, "config");
  const baseFile = path.resolve(explicitPipeline ?? path.join(configDir, "pipeline.json"));
  const baseSource = explicitPipeline ? `${o.pipelineFile ? "--pipeline" : "FACTORY_PIPELINE"}: ${path.basename(baseFile)}` : "default: pipeline.json";
  // Model choices saved from the dashboard (<dataDir>/model-settings.json) win over FACTORY_PIPELINE: they are the newer choice.
  const eff = effectiveConfig(configDir, baseFile, baseSource, loadModelSettings(paths.dataDir));
  const config = eff.config;

  const { createLlmClient, httpTransport } = await import("./llm.ts");
  let llm: LlmClient = createLlmClient({
    models,
    transport: httpTransport(env),
    // Read live from deps.config, so switching the pipeline on the dashboard also switches timeouts and retries.
    defaults: {
      get maxRepairs() {
        return deps.config.llm.maxRepairs;
      },
      get timeoutMs() {
        return deps.config.llm.timeoutMs;
      },
    },
    transportRetry: {
      get retries() {
        return deps.config.llm.transportRetries;
      },
      get backoffMs() {
        return deps.config.llm.transportBackoffMs;
      },
    },
  });
  // Prompt recording (secrets redacted by the recorder): ON by default under <dataDir>/recordings, because a run whose
  // prompts were not kept cannot be debugged afterwards (runs 1-4 lost every one-shot prompt). FACTORY_RECORD_DIR moves
  // it; FACTORY_RECORD_DIR=off disables it.
  const recordDir = env.FACTORY_RECORD_DIR ?? path.join(paths.dataDir, "recordings");
  if (recordDir.toLowerCase() !== "off") {
    const { recordingLlm } = await import("./replay.ts");
    llm = recordingLlm(llm, path.resolve(recordDir));
  }

  const store = openStore(path.join(paths.dataDir, "factory.db"));
  const deps: PipelineDeps = {
    store,
    paths,
    models,
    config,
    configInfo: { configDir, baseFile, baseSource, source: eff.source },
    // Real token usage of every model call and agent run goes to the Factory Floor usage ledger (inert files-only append).
    // Outside the fallback wrappers, so a call that switched to a fallback model is recorded under the model that ran.
    llm: wrapLlm(withLlmFallback(llm, () => deps, env), paths.dataDir),
    worker: wrapWorker(withWorkerFallback(realWorker(models, paths.agentDir, env), () => deps, env), paths.dataDir),
    shell: runShell,
    now: () => new Date(),
    log: (msg) => console.error(msg),
    loadRepo: (repoId) => {
      const r = loadRepoConfig(paths.dataDir, repoId);
      if (!r) throw new Error(`repo "${repoId}" is not onboarded in ${paths.dataDir} (run: intent onboard <path> --repo-id ${repoId})`);
      return r;
    },
  };
  return deps;
}

const PROVIDER_FAILURES: ReadonlySet<string> = new Set(["provider_auth", "provider_rate_limit", "provider_server_error", "provider_network", "model_not_found"]);
const refKey = (m: ModelRef) => `${m.provider}/${m.id}`;

/**
 * When a worker session ends because its model failed at the provider (bad key, unknown model, outage that outlasted
 * the in-session retries), run the same task on the next usable `fallback` model of the pipeline config (read live, so a
 * change on the dashboard applies to the next call). Files the failed session changed stay in the working directory.
 */
export function withWorkerFallback(worker: WorkerRunner, get: () => PipelineDeps, env: NodeJS.ProcessEnv): WorkerRunner {
  return async (task, model, opts) => {
    let r = await worker(task, model, opts);
    const tried: ModelRef[] = [model];
    for (;;) {
      if (r.status !== "error" || !PROVIDER_FAILURES.has(r.failure)) return r;
      const d = get();
      const next = usableFallbacks(d.models, d.config, tried, env)[0];
      if (!next) return r;
      d.log(`worker ${task.id}: ${refKey(tried[tried.length - 1]!)} failed at the provider (${r.failure}); falling back to ${refKey(next)}`);
      tried.push(next);
      const kept = r.changedFiles ?? [];
      const goal = kept.length
        ? `${task.goal}\n\nA previous session on this task was stopped by a provider error. Its changes are KEPT in the working directory (changed: ${kept.slice(0, 15).join(", ")}). Check them and continue; do not redo finished work.`
        : task.goal;
      const prev = r.metrics;
      const r2 = await worker({ ...task, goal }, next, opts);
      r = { ...r2, metrics: { ...r2.metrics, tokensIn: r2.metrics.tokensIn + prev.tokensIn, tokensOut: r2.metrics.tokensOut + prev.tokensOut, costUsd: r2.metrics.costUsd + prev.costUsd, wallMs: r2.metrics.wallMs + prev.wallMs } };
    }
  };
}

/**
 * Append the usable `fallback` models to every JSON call's own fallback chain, so a provider failure (the client only
 * advances on transport/auth/unknown-model errors, never on bad JSON) moves to them. Not for review calls: a reviewer
 * must come from another family than the coders, which only the reviewer role list guarantees.
 */
export function withLlmFallback(llm: LlmClient, get: () => PipelineDeps, env: NodeJS.ProcessEnv): LlmClient {
  return {
    completeJson(o) {
      if (o.stage.startsWith("review")) return llm.completeJson(o);
      const d = get();
      const extra = usableFallbacks(d.models, d.config, [o.model, ...(o.fallbackModels ?? [])], env);
      return llm.completeJson(extra.length ? { ...o, fallbackModels: [...(o.fallbackModels ?? []), ...extra] } : o);
    },
  };
}
