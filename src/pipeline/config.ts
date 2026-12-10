import fs from "node:fs";
import { z } from "zod";
import { candidateKey, type ModelsConfig } from "../models/registry.ts";
import type { ModelRef, ThinkingLevel } from "./types.ts";

const ModelRefSchema = z.object({ provider: z.string().min(1), id: z.string().min(1) });

export const THINKING_LEVELS = ["off", "low", "medium", "high"] as const satisfies readonly ThinkingLevel[];

/**
 * Per-role reasoning budget (PLAN-PHASE2 M8 item 4 / F4). Everything optional: an unset knob keeps the old behaviour.
 *  - maxTokens: completion budget for the role's JSON calls (overrides llm.maxTokens; the 2x/4x cut-off retry still applies on top).
 *  - thinking: reasoning level handed to the coding agent (only the `coder` role runs a pi worker; JSON roles ignore it).
 */
export const RoleBudgetSchema = z.object({
  maxTokens: z.number().int().positive().optional(),
  thinking: z.enum(THINKING_LEVELS).optional(),
});
export type RoleBudget = z.output<typeof RoleBudgetSchema>;

export const ROLE_NAMES = ["triage", "spec", "testAuthor", "planner", "coder", "reviewer"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

export const REVIEW_CHECKS = ["criteria", "convention", "security", "scope_creep"] as const;
export type ReviewCheck = (typeof REVIEW_CHECKS)[number];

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
  /**
   * No-progress detector (implement stage): number of CONSECUTIVE rounds showing a no-progress signal (every candidate changed nothing /
   * >= 2 reported `blocked` / every candidate only edited out-of-scope files / the best candidate fails exactly like the previous round)
   * after which the unit is escalated as "likely infeasible or ambiguous" instead of burning the remaining rounds. Default 1 = escalate
   * at the first such round. 0 = detector off (always run all rounds). A normal bug-fix that fails a gate but changes something in
   * round 0 is NOT a signal; only a repeat of the same failure in a later round is.
   */
  noProgressRounds: z.number().int().min(0).max(5).default(1),
  llm: z
    .object({
      timeoutMs: z.number().int().positive().default(120_000),
      maxRepairs: z.number().int().min(0).max(5).default(2),
      temperature: z.number().min(0).max(2).default(0.2),
      maxTokens: z.number().int().positive().default(4096),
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
    })
    .default({}),
  /** Optional per-role maxTokens / thinking level (see RoleBudgetSchema). Absent = old behaviour. */
  reasoning: z
    .object({
      triage: RoleBudgetSchema.optional(),
      spec: RoleBudgetSchema.optional(),
      testAuthor: RoleBudgetSchema.optional(),
      planner: RoleBudgetSchema.optional(),
      coder: RoleBudgetSchema.optional(),
      reviewer: RoleBudgetSchema.optional(),
    })
    .optional(),
  /** Role -> models. When a role is omitted, `resolveRoles` derives it from models.json. */
  roles: z
    .object({
      triage: z.array(ModelRefSchema).optional(),
      spec: z.array(ModelRefSchema).optional(),
      testAuthor: z.array(ModelRefSchema).optional(),
      planner: z.array(ModelRefSchema).optional(),
      /** Coder candidates for best-of-N: candidate k uses coder[k % coder.length]. Mixed families recommended. */
      coder: z.array(ModelRefSchema).optional(),
      reviewer: z.array(ModelRefSchema).optional(),
    })
    .default({}),
  diffLimits: z.object({ maxFiles: z.number().int().positive().default(15), maxChangedLines: z.number().int().positive().default(600) }).default({}),
  /** Reviewer checklist (one narrow model call per check). */
  reviewChecks: z.array(z.enum(REVIEW_CHECKS)).min(1).default([...REVIEW_CHECKS]),
  context: z.object({ maxChars: z.number().int().positive().default(24_000), maxFiles: z.number().int().positive().default(8) }).default({}),
  /** Cap on the size of any one file written by the test author (chars). */
  testAuthor: z
    .object({
      maxFileChars: z.number().int().positive().default(20_000),
      maxFiles: z.number().int().positive().default(4),
      /** Runs of the acceptance command on the unchanged base; all must agree (red for the right reason) or the tests are flaky. 1 disables the check. */
      redRuns: z.number().int().min(1).max(5).default(2),
    })
    .default({}),
  lease: z.object({ ttlMs: z.number().int().positive().default(120_000) }).default({}),
});
export type PipelineConfig = z.output<typeof PipelineConfigSchema>;
export type PipelineConfigInput = z.input<typeof PipelineConfigSchema>;

/** max_tokens for a role's JSON calls: the role override, else llm.maxTokens (identical to the old behaviour when unset). */
export function maxTokensFor(config: PipelineConfig, role: RoleName): number {
  return config.reasoning?.[role]?.maxTokens ?? config.llm.maxTokens;
}

/** Thinking level for a role's coding-agent runs; undefined = not configured (runWorker then defaults to "off"). */
export function thinkingFor(config: PipelineConfig, role: RoleName): ThinkingLevel | undefined {
  return config.reasoning?.[role]?.thinking;
}

export interface ResolvedRoles {
  triage: ModelRef[];
  spec: ModelRef[];
  testAuthor: ModelRef[];
  planner: ModelRef[];
  coder: ModelRef[];
  reviewer: ModelRef[];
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
