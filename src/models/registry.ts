import fs from "node:fs";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import { z } from "zod";
import { isUrlTemplate, resolveBaseUrl } from "./envtemplate.ts";

/* ------------------------------------------------------------------ */
/* Config schema                                                       */
/* ------------------------------------------------------------------ */

const ProviderCfg = z.object({
  /** http(s) URL. May reference env vars as `${NAME}` (resolved at call time, e.g. a Cloudflare account id). */
  baseUrl: z.string().refine(isUrlTemplate, { message: "baseUrl must be an http(s) URL (env vars allowed as ${NAME})" }),
  /** Name of the env var holding the key. Literal keys are rejected on purpose (no secrets in config). */
  apiKeyEnv: z.string().optional(),
  /** For local/mock endpoints only. */
  apiKeyLiteral: z.string().optional(),
  /** "bedrock-converse-stream" = AWS Bedrock Converse (pi's native adapter): key = Bedrock API key (bearer token), region from the baseUrl host. */
  api: z.enum(["openai-completions", "openai-responses", "bedrock-converse-stream"]).default("openai-completions"),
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

/** Whether the provider serves an OpenAI-style GET {baseUrl}/models list. AWS Bedrock does not (its catalog is a separate control-plane API). */
export const hasModelCatalog = (p: Pick<ProviderCfg, "api">): boolean => p.api !== "bedrock-converse-stream";

export const candidateKey = (c: { provider: string; id: string }) => `${c.provider}/${c.id}`;

/* ------------------------------------------------------------------ */
/* pi models.json generation                                           */
/* ------------------------------------------------------------------ */

/**
 * Base URL of every provider with its `${ENV}` references resolved. A provider whose variables are not set is left
 * out of `resolved` and reported in `unresolved` (provider -> message naming the variables) instead of failing all.
 */
export function resolveProviderUrls(cfg: ModelsConfig, env: NodeJS.ProcessEnv = process.env): { resolved: Record<string, string>; unresolved: Record<string, string> } {
  const resolved: Record<string, string> = {};
  const unresolved: Record<string, string> = {};
  for (const [name, p] of Object.entries(cfg.providers)) {
    try {
      resolved[name] = resolveBaseUrl(p.baseUrl, env, name);
    } catch (e) {
      unresolved[name] = e instanceof Error ? e.message : String(e);
    }
  }
  return { resolved, unresolved };
}

/**
 * Build the content of pi's models.json from our config. Keys are referenced by env var name only (pi resolves `$NAME`).
 * pi takes baseUrl literally, so `${ENV}` references are resolved here; providers that cannot be resolved are omitted
 * (see resolveProviderUrls). The resolved URL holds no secret (e.g. a Cloudflare account id, not the token).
 */
export function buildPiModelsJson(cfg: ModelsConfig, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const { resolved } = resolveProviderUrls(cfg, env);
  const providers: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(cfg.providers)) {
    const baseUrl = resolved[name];
    if (baseUrl === undefined) continue;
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
      baseUrl,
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
  /** Providers left out because their baseUrl references an unset env var: provider -> message naming the variable(s). */
  unresolved: Record<string, string>;
}

/** Create an isolated pi ModelRuntime (own auth.json + models.json) so user config never leaks in. */
export async function createFactoryRuntime(cfg: ModelsConfig, agentDir: string, env: NodeJS.ProcessEnv = process.env): Promise<FactoryModelRuntime> {
  fs.mkdirSync(agentDir, { recursive: true });
  const modelsPath = path.join(agentDir, "models.json");
  const { unresolved } = resolveProviderUrls(cfg, env);
  fs.writeFileSync(modelsPath, JSON.stringify(buildPiModelsJson(cfg, env), null, 2));
  const runtime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath });
  return { runtime, modelsPath, agentDir, unresolved };
}

export function resolveModel(rt: FactoryModelRuntime, c: { provider: string; id: string }): Model<any> | undefined {
  return rt.runtime.getModel(c.provider, c.id) as Model<any> | undefined;
}

/** Why a model could not be resolved: the provider's missing env var(s), if that is the reason. */
export function unresolvedReason(rt: FactoryModelRuntime, c: { provider: string }): string | undefined {
  return rt.unresolved?.[c.provider];
}

/* ------------------------------------------------------------------ */
/* Live catalog + preflight                                            */
/* ------------------------------------------------------------------ */

export function providerKey(p: ProviderCfg, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return p.apiKeyLiteral ?? (p.apiKeyEnv ? env[p.apiKeyEnv] : undefined);
}

export interface EnvProblem {
  model: string;
  problem: string;
}

/**
 * Offline check of what a model needs from the environment: its API key and every variable its baseUrl uses.
 * No network. Returns one problem per unusable model ref (empty = all usable).
 */
export function envProblems(cfg: ModelsConfig, refs: ReadonlyArray<{ provider: string; id: string }>, env: NodeJS.ProcessEnv = process.env): EnvProblem[] {
  const { unresolved } = resolveProviderUrls(cfg, env);
  const out: EnvProblem[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    const key = `${r.provider}/${r.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const p = cfg.providers[r.provider];
    if (!p) out.push({ model: key, problem: `provider "${r.provider}" is not configured` });
    else if (!providerKey(p, env)) out.push({ model: key, problem: `${p.apiKeyEnv ?? "API key"} is not set` });
    else if (unresolved[r.provider]) out.push({ model: key, problem: unresolved[r.provider]! });
  }
  return out;
}

/**
 * Roles none of whose models can run in this environment, with the reasons. Run before a work order starts, so a
 * missing key or region fails the command at once instead of escalating the work order halfway through.
 */
export function blockedRoles(cfg: ModelsConfig, roles: Record<string, ReadonlyArray<{ provider: string; id: string }>>, env: NodeJS.ProcessEnv = process.env): Array<{ role: string; problems: EnvProblem[] }> {
  const out: Array<{ role: string; problems: EnvProblem[] }> = [];
  for (const [role, refs] of Object.entries(roles)) {
    if (refs.length === 0) continue;
    const problems = envProblems(cfg, refs, env);
    if (problems.length === new Set(refs.map((r) => `${r.provider}/${r.id}`)).size) out.push({ role, problems });
  }
  return out;
}

/**
 * GET {baseUrl}/models. Returns model ids, or throws with a classified-friendly message. Messages show the configured
 * baseUrl template (never the resolved one or the key). A body without an OpenAI-style `data[]` list throws instead of
 * returning [] (Cloudflare's v4 envelope, `{success, errors, result}`, would otherwise mark every model "not in catalog").
 */
export async function fetchCatalog(p: ProviderCfg, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<string[]> {
  const key = providerKey(p, env);
  const base = resolveBaseUrl(p.baseUrl, env);
  const res = await fetch(`${base.replace(/\/$/, "")}/models`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal,
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${p.baseUrl}/models`);
  const body = (await res.json()) as { data?: unknown };
  if (!Array.isArray(body?.data)) throw new Error(`no OpenAI-style model list (data[]) from ${p.baseUrl}/models`);
  return (body.data as Array<{ id?: unknown }>)
    .map((m) => m?.id)
    .filter((id): id is string => typeof id === "string")
    .sort();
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
  const { unresolved } = resolveProviderUrls(cfg, env);
  for (const [name, p] of Object.entries(cfg.providers)) {
    if (!providerKey(p, env) || unresolved[name] || !hasModelCatalog(p)) continue;
    try {
      catalogs.set(name, await fetchCatalog(p, env, AbortSignal.timeout(20_000)));
    } catch (e) {
      catalogs.set(name, e instanceof Error ? e : new Error(String(e)));
    }
  }
  return cfg.candidates.map((candidate): PreflightResult => {
    const p = cfg.providers[candidate.provider]!;
    if (!providerKey(p, env)) return { candidate, status: "no_key", detail: `${p.apiKeyEnv ?? "key"} not set` };
    const missingUrlVar = unresolved[candidate.provider];
    if (missingUrlVar) return { candidate, status: "no_key", detail: missingUrlVar };
    if (!hasModelCatalog(p)) return { candidate, status: "ok", detail: "no catalog endpoint; the model id is checked by the first call" };
    const cat = catalogs.get(candidate.provider);
    if (cat instanceof Error) return { candidate, status: "catalog_error", detail: cat.message };
    if (cat && !cat.includes(candidate.id)) return { candidate, status: "not_in_catalog" };
    return { candidate, status: "ok" };
  });
}
