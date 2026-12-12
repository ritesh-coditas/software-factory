import { Worker } from "node:worker_threads";
import type { LlmClient, ModelRef, WorkerRunner } from "../pipeline/types.ts";
import { FloorEngine, type EngineOptions } from "./engine.ts";
import { setFloorListener } from "./hook.ts";
import { appendUsage, clearFloorState, floorDir } from "./state.ts";

export { floorNotify } from "./hook.ts";
export { FloorEngine } from "./engine.ts";

/**
 * Reporting to the buildathon's Factory Floor. Everything goes through here:
 *   startFloor()            reporter in a worker thread (heartbeat, stage/status changes, interventions, artifacts)
 *   wrapLlm()/wrapWorker()  write real token usage of every model call / agent run to the usage ledger
 *   FloorEngine.finish()    the compulsory `done` (CLI: `intent floor done`)
 * Configured by FACTORY_URL + FACTORY_TOKEN (environment only). Without them everything here is inert.
 */

export interface FloorConfig extends EngineOptions {}

/** Config from the environment, or undefined when reporting is not configured / the URL is unusable. The token is never logged. */
export function floorConfigFromEnv(env: NodeJS.ProcessEnv, dataDir: string): FloorConfig | undefined {
  const url = env.FACTORY_URL?.trim();
  const token = env.FACTORY_TOKEN?.trim();
  if (!url || !token) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  const num = (v: string | undefined): number | undefined => (v && /^\d+$/.test(v) ? Number(v) : undefined);
  return {
    dataDir,
    url,
    token,
    ...(env.FACTORY_REPO_URL ? { repoUrl: env.FACTORY_REPO_URL } : {}),
    ...(env.FACTORY_DEPLOY_URL ? { deployUrl: env.FACTORY_DEPLOY_URL } : {}),
    ...(env.FACTORY_FLOOR_HIDE_TITLES === "1" ? { hideTitles: true } : {}),
    ...(num(env.FACTORY_FLOOR_HEARTBEAT_MS) ? { heartbeatMs: num(env.FACTORY_FLOOR_HEARTBEAT_MS)! } : {}),
    ...(num(env.FACTORY_FLOOR_MAX_PER_MIN) ? { maxPerMin: Math.min(30, num(env.FACTORY_FLOOR_MAX_PER_MIN)!) } : {}),
  };
}

export interface FloorHandle {
  /** Resolves true when this process runs the reporter, false when another process already does (or reporting is off). */
  ready: Promise<boolean>;
  stop(): Promise<void>;
}

const INERT: FloorHandle = { ready: Promise.resolve(false), stop: async () => {} };

/** Start the reporter in a worker thread. Never throws; falls back to an in-process reporter if threads are unavailable. */
export function startFloor(cfg: FloorConfig | undefined, onLog?: (m: string) => void): FloorHandle {
  if (!cfg) return INERT;
  try {
    const worker = new Worker(new URL("./thread.ts", import.meta.url), { workerData: cfg });
    worker.unref();
    let resolveReady!: (v: boolean) => void;
    const ready = new Promise<boolean>((r) => (resolveReady = r));
    let stopped: (() => void) | undefined;
    worker.on("message", (m: { kind?: string; owning?: boolean }) => {
      if (m.kind === "started") resolveReady(Boolean(m.owning));
      if (m.kind === "stopped") stopped?.();
    });
    worker.on("error", (e) => {
      onLog?.(`floor reporter thread error (factory continues): ${e instanceof Error ? e.message : String(e)}`);
      resolveReady(false);
    });
    worker.on("exit", () => {
      setFloorListener(undefined);
      resolveReady(false);
      stopped?.();
    });
    setFloorListener(() => worker.postMessage({ kind: "notify" }));
    return {
      ready,
      stop: () =>
        new Promise<void>((resolve) => {
          stopped = resolve;
          const t = setTimeout(() => {
            void worker.terminate();
            resolve();
          }, 5000);
          t.unref();
          try {
            worker.postMessage({ kind: "stop" });
          } catch {
            resolve();
          }
        }).finally(() => setFloorListener(undefined)),
    };
  } catch (e) {
    onLog?.(`floor reporter could not start a thread (${e instanceof Error ? e.message : String(e)}); running it in-process`);
    try {
      const engine = new FloorEngine(cfg);
      const owning = engine.start();
      if (owning) setFloorListener(() => engine.notify());
      return { ready: Promise.resolve(owning), stop: () => engine.stop().finally(() => setFloorListener(undefined)) };
    } catch {
      return INERT;
    }
  }
}

/** Forget everything reported so far (usage ledger, interventions, done): the next start begins a new run from zero. */
export function resetFloor(dataDir: string): void {
  clearFloorState(dataDir);
}
export { floorDir };

/* ------------------------------------------------------------------ */
/* Usage capture: real numbers from the calls the factory actually makes */
/* ------------------------------------------------------------------ */

const refName = (m: ModelRef): string => `${m.provider}/${m.id}`;

/** JSON-stage LLM calls (spec, plan, review, ...): tokens come from the provider's `usage` block, one call per attempt. */
export function wrapLlm(llm: LlmClient, dataDir: string): LlmClient {
  return {
    async completeJson(opts) {
      const r = await llm.completeJson(opts);
      appendUsage(dataDir, { model: r.model && r.model !== "unknown" ? r.model : refName(opts.model), calls: r.attempts, in: r.usage.tokensIn, out: r.usage.tokensOut, usd: r.usage.usd });
      return r;
    },
  };
}

/** Coding-agent sessions (pi): turns = model calls; tokens, cache reads and cost come from the session's own stats. */
export function wrapWorker(worker: WorkerRunner, dataDir: string): WorkerRunner {
  return async (task, model, opts) => {
    const r = await worker(task, model, opts);
    const m = r.metrics;
    appendUsage(dataDir, { model: r.model || refName(model), calls: m.turns, in: m.tokensIn, out: m.tokensOut, cache: m.cacheRead, usd: m.costUsd });
    return r;
  };
}
