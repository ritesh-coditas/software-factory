import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { envProblems, type ModelsConfig } from "../models/registry.ts";
import { loadPipelineConfig, type PipelineConfig } from "./config.ts";
import type { ModelRef } from "./types.ts";

/**
 * Model choices made on the dashboard, kept in <dataDir>/model-settings.json so they survive a restart and apply to CLI
 * runs on the same data dir too. A setting names a pipeline preset (a config/pipeline*.json file) and optional per-role
 * and fallback overrides on top of it. Without the file, the pipeline is FACTORY_PIPELINE or config/pipeline.json.
 */

export const ROLE_NAMES = ["triage", "spec", "testAuthor", "planner", "scout", "explorer", "coder", "reviewer"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

const RefSchema = z.object({ provider: z.string().min(1).max(100), id: z.string().min(1).max(200) });
const PRESET_RE = /^pipeline(\.[A-Za-z0-9_-]+)?\.json$/;

export const ModelSettingsSchema = z.object({
  /** File name of a preset in the config dir, e.g. "pipeline.therix.json". */
  preset: z.string().regex(PRESET_RE).optional(),
  roles: z.record(z.enum(ROLE_NAMES), z.array(RefSchema).min(1).max(8)).optional(),
  fallback: z.array(RefSchema).max(8).optional(),
  updatedAt: z.string().optional(),
});
export type ModelSettings = z.infer<typeof ModelSettingsSchema>;

export const settingsFile = (dataDir: string): string => path.join(dataDir, "model-settings.json");

/** The saved settings, or undefined when there are none. A corrupt file throws (it must not be silently ignored). */
export function loadModelSettings(dataDir: string): ModelSettings | undefined {
  const f = settingsFile(dataDir);
  if (!fs.existsSync(f)) return undefined;
  try {
    return ModelSettingsSchema.parse(JSON.parse(fs.readFileSync(f, "utf8")));
  } catch (e) {
    throw new Error(`${f} is invalid (${e instanceof Error ? e.message.split("\n")[0] : String(e)}); fix or delete it`);
  }
}

export function saveModelSettings(dataDir: string, s: ModelSettings): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const f = settingsFile(dataDir);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ ...s, updatedAt: new Date().toISOString() }, null, 2));
  fs.renameSync(`${f}.tmp`, f);
}

export function clearModelSettings(dataDir: string): void {
  fs.rmSync(settingsFile(dataDir), { force: true });
}

export interface Preset {
  /** "default" for pipeline.json, else the middle part ("therix" for pipeline.therix.json). */
  name: string;
  file: string;
  note?: string;
}

/** Presets in the config dir (pipeline.json first). */
export function listPresets(configDir: string): Preset[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(configDir).filter((f) => PRESET_RE.test(f));
  } catch {
    return [];
  }
  return names
    .sort((a, b) => (a === "pipeline.json" ? -1 : b === "pipeline.json" ? 1 : a.localeCompare(b)))
    .map((file) => {
      let note: string | undefined;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(configDir, file), "utf8"))?._comment;
        if (typeof c === "string") note = c.length > 400 ? `${c.slice(0, 397)}...` : c;
      } catch {
        /* an unreadable preset still lists; loading it reports the error */
      }
      return { name: file === "pipeline.json" ? "default" : file.slice("pipeline.".length, -".json".length), file, ...(note ? { note } : {}) };
    });
}

/** Every model ref must name a known candidate (provider + id in models.json). Returns the unknown ones. */
export function unknownRefs(models: ModelsConfig, s: ModelSettings): string[] {
  const known = new Set(models.candidates.map((c) => `${c.provider}/${c.id}`));
  const refs = [...Object.values(s.roles ?? {}).flat(), ...(s.fallback ?? [])];
  return [...new Set(refs.map((r) => `${r.provider}/${r.id}`).filter((k) => !known.has(k)))];
}

export interface EffectiveConfig {
  config: PipelineConfig;
  /** The pipeline file the config was read from. */
  file: string;
  /** Human-readable origin, e.g. "dashboard setting: pipeline.therix.json + coder override". */
  source: string;
}

/**
 * The pipeline config in effect: the settings' preset (else `baseFile`), with the settings' role and fallback overrides
 * applied. `baseSource` describes where `baseFile` came from (FACTORY_PIPELINE or the default).
 */
export function effectiveConfig(configDir: string, baseFile: string, baseSource: string, s: ModelSettings | undefined): EffectiveConfig {
  const file = s?.preset ? path.join(configDir, s.preset) : baseFile;
  if (s?.preset && !fs.existsSync(file)) throw new Error(`model setting names preset ${s.preset}, which is not in ${configDir}`);
  const config = loadPipelineConfig(file);
  const overridden: string[] = [];
  for (const [role, refs] of Object.entries(s?.roles ?? {}) as Array<[RoleName, ModelRef[]]>) {
    config.roles[role] = refs.map((r) => ({ provider: r.provider, id: r.id }));
    overridden.push(role);
  }
  if (s?.fallback) {
    config.fallback = s.fallback.map((r) => ({ provider: r.provider, id: r.id }));
    overridden.push("fallback");
  }
  const base = s?.preset ? `dashboard setting: ${s.preset}` : baseSource;
  return { config, file, source: overridden.length ? `${base} + overrides (${overridden.join(", ")})` : base };
}

/** Fallback models usable now: configured, defined in models.json, keys/URL variables set, and not already tried. */
export function usableFallbacks(models: ModelsConfig, config: PipelineConfig, tried: ReadonlyArray<ModelRef>, env: NodeJS.ProcessEnv): ModelRef[] {
  const seen = new Set(tried.map((m) => `${m.provider}/${m.id}`));
  const out: ModelRef[] = [];
  for (const m of config.fallback) {
    const k = `${m.provider}/${m.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (!models.candidates.some((c) => c.provider === m.provider && c.id === m.id)) continue;
    if (envProblems(models, [m], env).length) continue;
    out.push(m);
  }
  return out;
}
