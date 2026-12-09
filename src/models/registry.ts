import fs from "node:fs";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Config schema                                                       */
/* ------------------------------------------------------------------ */

const ProviderCfg = z.object({
  baseUrl: z.string().url(),
  /** Name of the env var holding the key. Literal keys are rejected on purpose (no secrets in config). */
  apiKeyEnv: z.string().optional(),
  /** For local/mock endpoints only. */
  apiKeyLiteral: z.string().optional(),
  api: z.enum(["openai-completions", "openai-responses"]).default("openai-completions"),
  compat: z.record(z.unknown()).optional(),
});
export type ProviderCfg = z.infer<typeof ProviderCfg>;

const CandidateCfg = z.object({
  provider: z.string(),
  id: z.string(),
  family: z.string().optional(),
  label: z.string().optional(),
  contextWindow: z.number().int().positive().default(131072),
  maxTokens: z.number().int().positive().default(8192),
  reasoning: z.boolean().default(false),
  /** USD per million tokens, if known. Unknown = 0 and cost is reported as "n/a". */
  cost: z.object({ input: z.number(), output: z.number() }).optional(),
  verified: z.boolean().default(false),
  notes: z.string().optional(),
});
export type CandidateCfg = z.infer<typeof CandidateCfg>;

export const ModelsConfigSchema = z.object({
  providers: z.record(ProviderCfg),
  candidates: z.array(CandidateCfg),
});
export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

export function loadModelsConfig(file: string): ModelsConfig {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const cfg = ModelsConfigSchema.parse(raw);
  for (const c of cfg.candidates) {
    if (!cfg.providers[c.provider]) throw new Error(`candidate ${c.id}: unknown provider "${c.provider}"`);
  }
  return cfg;
}

export const candidateKey = (c: { provider: string; id: string }) => `${c.provider}/${c.id}`;

/* ------------------------------------------------------------------ */
/* pi models.json generation                                           */
/* ------------------------------------------------------------------ */

/** Build the content of pi's models.json from our config. Keys are referenced by env var name only. */
export function buildPiModelsJson(cfg: ModelsConfig): Record<string, unknown> {
  const providers: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(cfg.providers)) {
    const models = cfg.candidates
      .filter((c) => c.provider === name)
      .map((c) => ({
        id: c.id,
        name: c.label ?? c.id,
        reasoning: c.reasoning,
        input: ["text"],
        contextWindow: c.contextWindow,
        maxTokens: c.maxTokens,
        cost: { input: c.cost?.input ?? 0, output: c.cost?.output ?? 0, cacheRead: 0, cacheWrite: 0 },
      }));
    providers[name] = {
      baseUrl: p.baseUrl,
      api: p.api,
      apiKey: p.apiKeyLiteral ?? (p.apiKeyEnv ? `$${p.apiKeyEnv}` : "none"),
      authHeader: true,
      ...(p.compat ? { compat: p.compat } : {}),
      models,
    };
  }
  return { providers };
}

export interface FactoryModelRuntime {
  runtime: ModelRuntime;
  modelsPath: string;
  agentDir: string;
}

/** Create an isolated pi ModelRuntime (own auth.json + models.json) so user config never leaks in. */
export async function createFactoryRuntime(cfg: ModelsConfig, agentDir: string): Promise<FactoryModelRuntime> {
  fs.mkdirSync(agentDir, { recursive: true });
  const modelsPath = path.join(agentDir, "models.json");
  fs.writeFileSync(modelsPath, JSON.stringify(buildPiModelsJson(cfg), null, 2));
  const runtime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath });
  return { runtime, modelsPath, agentDir };
}

export function resolveModel(rt: FactoryModelRuntime, c: { provider: string; id: string }): Model<any> | undefined {
  return rt.runtime.getModel(c.provider, c.id) as Model<any> | undefined;
}

/* ------------------------------------------------------------------ */
/* Live catalog + preflight                                            */
/* ------------------------------------------------------------------ */

export function providerKey(p: ProviderCfg, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return p.apiKeyLiteral ?? (p.apiKeyEnv ? env[p.apiKeyEnv] : undefined);
}

/** GET {baseUrl}/models. Returns model ids, or throws with a classified-friendly message. */
export async function fetchCatalog(p: ProviderCfg, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<string[]> {
  const key = providerKey(p, env);
  const res = await fetch(`${p.baseUrl.replace(/\/$/, "")}/models`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal,
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${p.baseUrl}/models`);
  const body = (await res.json()) as { data?: Array<{ id: string }> };
  return (body.data ?? []).map((m) => m.id).sort();
}

export type PreflightStatus = "ok" | "no_key" | "not_in_catalog" | "catalog_error";
export interface PreflightResult {
  candidate: CandidateCfg;
  status: PreflightStatus;
  detail?: string;
}

/**
 * Cheap check before spending tokens: key present, and model id exists in the provider catalog.
 * Catalog errors do not block (some gateways lack /models); the probe will surface real failures.
 */
export async function preflight(cfg: ModelsConfig, env: NodeJS.ProcessEnv = process.env): Promise<PreflightResult[]> {
  const catalogs = new Map<string, string[] | Error>();
  for (const [name, p] of Object.entries(cfg.providers)) {
    if (!providerKey(p, env)) continue;
    try {
      catalogs.set(name, await fetchCatalog(p, env, AbortSignal.timeout(20_000)));
    } catch (e) {
      catalogs.set(name, e instanceof Error ? e : new Error(String(e)));
    }
  }
  return cfg.candidates.map((candidate): PreflightResult => {
    const p = cfg.providers[candidate.provider]!;
    if (!providerKey(p, env)) return { candidate, status: "no_key", detail: `${p.apiKeyEnv ?? "key"} not set` };
    const cat = catalogs.get(candidate.provider);
    if (cat instanceof Error) return { candidate, status: "catalog_error", detail: cat.message };
    if (cat && !cat.includes(candidate.id)) return { candidate, status: "not_in_catalog" };
    return { candidate, status: "ok" };
  });
}
