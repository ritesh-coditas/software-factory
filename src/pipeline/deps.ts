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
  const config = loadPipelineConfig(explicitPipeline ?? path.join(ROOT, "config", "pipeline.json"));

  const { createLlmClient, httpTransport } = await import("./llm.ts");
  let llm: LlmClient = createLlmClient({
    models,
    transport: httpTransport(env),
    defaults: { maxRepairs: config.llm.maxRepairs, timeoutMs: config.llm.timeoutMs },
    transportRetry: { retries: config.llm.transportRetries, backoffMs: config.llm.transportBackoffMs },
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
  return {
    store,
    paths,
    models,
    config,
    // Real token usage of every model call and agent run goes to the Factory Floor usage ledger (inert files-only append).
    llm: wrapLlm(llm, paths.dataDir),
    worker: wrapWorker(realWorker(models, paths.agentDir, env), paths.dataDir),
    shell: runShell,
    now: () => new Date(),
    log: (msg) => console.error(msg),
    loadRepo: (repoId) => {
      const r = loadRepoConfig(paths.dataDir, repoId);
      if (!r) throw new Error(`repo "${repoId}" is not onboarded in ${paths.dataDir} (run: intent onboard <path> --repo-id ${repoId})`);
      return r;
    },
  };
}
