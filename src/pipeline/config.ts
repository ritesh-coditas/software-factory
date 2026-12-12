import fs from "node:fs";
import { z } from "zod";
import { candidateKey, type ModelsConfig } from "../models/registry.ts";
import type { ModelRef } from "./types.ts";

const ModelRefSchema = z.object({ provider: z.string().min(1), id: z.string().min(1) });

export const REVIEW_CHECKS = ["criteria", "convention", "security", "scope_creep", "ui_kit"] as const;
export type ReviewCheck = (typeof REVIEW_CHECKS)[number];
/** The checks every repo gets. `ui_kit` is added by the review stage only for repos with a UI kit whose diff touches UI files. */
export const DEFAULT_REVIEW_CHECKS: readonly ReviewCheck[] = ["criteria", "convention", "security", "scope_creep"];

/**
 * Pipeline knobs. Defaults are deliberate, not tuned: they have never been measured against a real model.
 *  - bestOfN 3: three independent candidates is the smallest N where a majority-style disagreement is informative.
 *  - maxFixRounds (K) 2: after the first round, two gate-feedback rounds, then escalate.
 */
export const PipelineConfigSchema = z.object({
  /** Candidates per implement round. */
  bestOfN: z.number().int().min(1).max(8).default(3),
  /** Gate-feedback rounds per task after the first round (K). */
  maxFixRounds: z.number().int().min(0).max(5).default(2),
  llm: z
    .object({
      timeoutMs: z.number().int().positive().default(120_000),
      maxRepairs: z.number().int().min(0).max(5).default(2),
      temperature: z.number().min(0).max(2).default(0.2),
      maxTokens: z.number().int().positive().default(4096),
      /** Retries of one JSON-stage call on the SAME model after a network/timeout/server error, before any fallback model. */
      transportRetries: z.number().int().min(0).max(10).default(3),
      /** Base wait before a transport retry (doubles each time). */
      transportBackoffMs: z.number().int().min(0).default(5_000),
    })
    .default({}),
  worker: z
    .object({
      maxTurns: z.number().int().positive().default(40),
      maxTokens: z.number().int().positive().default(600_000),
      timeoutMs: z.number().int().positive().default(15 * 60_000),
      /** Retries of one worker run after a transient provider failure (429/5xx/network). */
      transientRetries: z.number().int().min(0).max(5).default(2),
      /** Base wait before a transient retry (x attempt number). NIM free tier rate-limits per minute, hence the long default. */
      transientBackoffMs: z.number().int().min(0).default(20_000),
      /**
       * In-session retries of one model call after 429/5xx/network, with exponential backoff from providerRetryBaseMs.
       * Cheap (the session keeps its context), so it comes before the whole-run retry above.
       */
      providerRetries: z.number().int().min(0).max(10).default(6),
      providerRetryBaseMs: z.number().int().min(0).default(8_000),
      /** Successful turns without any edit after which the worker is told once to start editing. 0 = never. */
      exploreNudgeAt: z.number().int().min(0).default(12),
      /**
       * Share of maxTokens a worker may spend before its first edit. At this share it is nudged (once); at
       * exploreAbortShare it is stopped with "explore_exhausted" so the next round starts with what it read. 0 = off.
       */
      exploreTokenShare: z.number().min(0).max(1).default(0.35),
      exploreAbortShare: z.number().min(0).max(1).default(0.6),
    })
    .default({}),
  /** Role -> models. When a role is omitted, `resolveRoles` derives it from models.json. */
  roles: z
    .object({
      triage: z.array(ModelRefSchema).optional(),
      spec: z.array(ModelRefSchema).optional(),
      testAuthor: z.array(ModelRefSchema).optional(),
      planner: z.array(ModelRefSchema).optional(),
      /** Read-only scout (a pi session with read/grep/find/ls) run before test authoring and planning. Default: the coders. */
      scout: z.array(ModelRefSchema).optional(),
      /** Read-only explorer (pi session) of the `exploring` stage, rotated across attempts. Default: the scout models. */
      explorer: z.array(ModelRefSchema).optional(),
      /** Coder candidates for best-of-N: candidate k uses coder[k % coder.length]. Mixed families recommended. */
      coder: z.array(ModelRefSchema).optional(),
      reviewer: z.array(ModelRefSchema).optional(),
    })
    .default({}),
  /**
   * Models tried, in order, when a call fails at the PROVIDER (bad key, unknown model, outage after its own retries),
   * for every role except the reviewer. Models whose key or URL variables are unset are skipped. Empty = no fallback.
   */
  fallback: z.array(ModelRefSchema).default([]),
  diffLimits: z.object({ maxFiles: z.number().int().positive().default(15), maxChangedLines: z.number().int().positive().default(600) }).default({}),
  /** Reviewer checklist (one narrow model call per check). */
  reviewChecks: z.array(z.enum(REVIEW_CHECKS)).min(1).default([...DEFAULT_REVIEW_CHECKS]),
  context: z.object({ maxChars: z.number().int().positive().default(24_000), maxFiles: z.number().int().positive().default(8) }).default({}),
  /** Cap on the size of any one file written by the test author (chars). */
  testAuthor: z.object({ maxFileChars: z.number().int().positive().default(20_000), maxFiles: z.number().int().positive().default(4) }).default({}),
  lease: z.object({ ttlMs: z.number().int().positive().default(120_000) }).default({}),
  /**
   * Read-only repo scout before the JSON-only test-author and planner calls: those models never see the repository, so
   * they guess file names. The scout looks, the factory verifies its paths and pins the real lines into their prompt.
   */
  scout: z
    .object({
      enabled: z.boolean().default(true),
      maxTurns: z.number().int().positive().default(16),
      maxTokens: z.number().int().positive().default(300_000),
      timeoutMs: z.number().int().positive().default(8 * 60_000),
      /** Lines shown on each side of a line the scout cited. */
      excerptPad: z.number().int().min(0).max(80).default(10),
      /** Cap on the rendered findings section (chars). */
      maxChars: z.number().int().positive().default(16_000),
    })
    .default({}),
  /**
   * The `exploring` stage between test authoring and planning: a read-only pi worker maps every acceptance criterion to
   * the files to edit, create and reuse; the factory verifies the map and the plan must follow it.
   */
  explore: z
    .object({
      enabled: z.boolean().default(true),
      /** Worker sessions per exploration (a retry gets the gaps of the previous one; models rotate). */
      attempts: z.number().int().min(1).max(4).default(2),
      maxTurns: z.number().int().positive().default(30),
      maxTokens: z.number().int().positive().default(400_000),
      timeoutMs: z.number().int().positive().default(12 * 60_000),
      /** Cap on the rendered map in the planner's prompt (chars). */
      maxChars: z.number().int().positive().default(20_000),
      /** Lines shown around each cited line. */
      excerptPad: z.number().int().min(0).max(80).default(8),
    })
    .default({}),
  /**
   * Agentic authoring: the spec and the acceptance tests are written by a pi session that reads the code itself and
   * submits through a checked submit_result (the factory re-verifies everything). "oneshot" = the JSON call fed by a scout.
   */
  authoring: z
    .object({
      spec: z.enum(["oneshot", "agent"]).default("oneshot"),
      tests: z.enum(["oneshot", "agent"]).default("oneshot"),
      maxTurns: z.number().int().positive().default(40),
      maxTokens: z.number().int().positive().default(400_000),
      timeoutMs: z.number().int().positive().default(20 * 60_000),
      /** Existing tests shown in full to the test author as the style to copy. */
      exemplars: z.number().int().min(0).max(4).default(2),
      exemplarMaxChars: z.number().int().positive().default(6_000),
    })
    .default({}),
});
export type PipelineConfig = z.output<typeof PipelineConfigSchema>;
export type PipelineConfigInput = z.input<typeof PipelineConfigSchema>;

export interface ResolvedRoles {
  triage: ModelRef[];
  spec: ModelRef[];
  testAuthor: ModelRef[];
  planner: ModelRef[];
  coder: ModelRef[];
  reviewer: ModelRef[];
  scout: ModelRef[];
  explorer: ModelRef[];
}

export function loadPipelineConfig(file: string | undefined): PipelineConfig {
  if (!file || !fs.existsSync(file)) return PipelineConfigSchema.parse({});
  return PipelineConfigSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function familyOf(models: ModelsConfig, ref: ModelRef): string {
  const c = models.candidates.find((m) => m.provider === ref.provider && m.id === ref.id);
  return c?.family ?? `unknown:${ref.id.split("/")[0] ?? ref.id}`;
}

/**
 * Fill in omitted roles from models.json (prefer `verified` candidates, keep file order).
 *  - coder / spec / testAuthor / planner / triage: all candidates.
 *  - reviewer: candidates whose family is NOT used by any coder; if that is empty, the reviewer list is empty and
 *    the review stage escalates ("no cross-family reviewer") instead of letting a model grade its own family.
 * Throws when models.json has no candidates at all.
 */
export function resolveRoles(models: ModelsConfig, cfg: PipelineConfig): ResolvedRoles {
  const all: ModelRef[] = [...models.candidates].sort((a, b) => Number(b.verified) - Number(a.verified)).map((c) => ({ provider: c.provider, id: c.id }));
  if (all.length === 0) throw new Error("models.json has no candidates: cannot resolve pipeline roles");
  const r = cfg.roles;
  const coder = r.coder ?? all;
  const coderFamilies = new Set(coder.map((m) => familyOf(models, m)));
  const reviewer = r.reviewer ?? all.filter((m) => !coderFamilies.has(familyOf(models, m)));
  return {
    triage: r.triage ?? all,
    spec: r.spec ?? all,
    testAuthor: r.testAuthor ?? all,
    planner: r.planner ?? all,
    coder,
    reviewer,
    scout: r.scout ?? coder,
    explorer: r.explorer ?? r.scout ?? coder,
  };
}

/** Coder model for candidate index k (round-robin so best-of-N spreads over families). */
export function coderForCandidate(roles: ResolvedRoles, k: number): ModelRef {
  return roles.coder[k % roles.coder.length]!;
}

/** Warnings about the role setup that a human should see (never throws). */
export function roleWarnings(models: ModelsConfig, roles: ResolvedRoles): string[] {
  const w: string[] = [];
  const coderFamilies = new Set(roles.coder.map((m) => familyOf(models, m)));
  if (roles.reviewer.length === 0) w.push("no reviewer model from a family different to the coders: review will escalate");
  for (const m of roles.reviewer) if (coderFamilies.has(familyOf(models, m))) w.push(`reviewer ${candidateKey(m)} shares a family (${familyOf(models, m)}) with a coder`);
  const unverified = [...roles.coder, ...roles.reviewer].filter((m) => !models.candidates.find((c) => c.provider === m.provider && c.id === m.id)?.verified);
  if (unverified.length) w.push(`unverified model ids in use (never probed live): ${[...new Set(unverified.map(candidateKey))].join(", ")}`);
  return w;
}
