import path from "node:path";
import { listWorktrees } from "../vcs/worktree.ts";
import { ensureGoldenEnv, envLinkSpec, type GoldenEnv } from "./envsetup.ts";
import { createWorktree, ensureRepoCache, refreshRepoCache, type LinkSpec, type WorktreeRef } from "../vcs/index.ts";
import type { RepoConfig, WorkOrder } from "../schemas/index.ts";
import type { Attempt } from "../store/index.ts";
import { continuationOf, manifestChanged, stackPoint } from "./followup.ts";
import { addUsage, ARTIFACT, ZERO_USAGE, type BaseArtifact, type ModelRef, type PipelineDeps, type Usage } from "./types.ts";

export const INTEGRATION_TASK = "integration";
export const INTEGRATION_CAND = "main";

export function cachePathFor(deps: PipelineDeps, repoId: string): string {
  return path.join(deps.paths.cacheRoot, repoId);
}

/**
 * Pin the work order's base: ensure the repo cache exists, fetch the client's default branch tip, record it as the
 * `base` artifact (first call only; later calls return the pinned value). The client checkout is only read.
 */
export function pinBase(deps: PipelineDeps, wo: WorkOrder, repo: RepoConfig): BaseArtifact {
  const existing = deps.store.getArtifact<BaseArtifact>(wo.id, ARTIFACT.base);
  const continues = continuationOf(deps, wo.id);
  // A continuation re-stacks while it has no acceptance tests yet (its target moved on: delivered, fixed up, merged).
  const restack = continues !== undefined && !deps.store.getArtifact(wo.id, ARTIFACT.acceptanceTests);
  if (existing && !restack) return existing.body;
  const cache = ensureRepoCache(repo.sourcePath, deps.paths.cacheRoot, repo.repoId);
  const fresh = refreshRepoCache(cache.path);
  let body: BaseArtifact = { baseSha: fresh.headSha, defaultBranch: fresh.defaultBranch, cache: cache.path };
  if (continues) {
    const at = stackPoint(deps, continues, cache.path);
    if (at && at.sha !== fresh.headSha) {
      body = { ...body, baseSha: at.sha, stackedOn: { woId: continues, sha: at.sha, ref: at.ref }, ...(manifestChanged(cache.path, fresh.headSha, at.sha) ? {} : { envSha: fresh.headSha }) };
    }
  }
  if (existing && existing.body.baseSha === body.baseSha) return existing.body;
  if (existing) deps.log(`${wo.id}: base re-stacked on ${continues} (${existing.body.baseSha.slice(0, 8)} -> ${body.baseSha.slice(0, 8)})`);
  deps.store.putArtifact(wo.id, ARTIFACT.base, body);
  return body;
}

export interface Integration {
  path: string;
  branch: string;
  baseSha: string;
  cache: string;
}

/**
 * Which ignored directories every factory worktree of this repo gets linked in (undefined = none). Install mode: the
 * work order's verified golden environment (built on first use, see envsetup.ts). Link mode (legacy): the client checkout.
 */
export function linkSpecFor(repo: RepoConfig, env?: GoldenEnv): LinkSpec | undefined {
  if (env) return envLinkSpec(env);
  const paths = [...(repo.linkDeps ? ["node_modules"] : []), ...(repo.linkPaths ?? [])];
  return paths.length > 0 ? { sourceRoot: repo.sourcePath, paths } : undefined;
}

/** The golden environment of this work order's base (install mode with a setup command), else undefined. Throws when it cannot be built. */
export function envFor(deps: PipelineDeps, wo: WorkOrder, repo: RepoConfig): GoldenEnv | undefined {
  if (repo.envMode !== "install" || !repo.setupCmd) return undefined;
  const base = pinBase(deps, wo, repo);
  // A stacked base whose dependency manifests equal the default tip's reuses that environment (no second install).
  const env = ensureGoldenEnv(deps, repo, base.cache, base.envSha ?? base.baseSha);
  if (!deps.store.getArtifact(wo.id, ENV_ARTIFACT)) deps.store.putArtifact(wo.id, ENV_ARTIFACT, { baseSha: env.baseSha, toolchain: env.toolchain, links: env.links, warnings: env.warnings, setupCmd: env.setupCmd, setupMs: env.setupMs });
  return env;
}

/** Artifact recording which environment a work order ran in (toolchain versions, links, warnings): shown in the receipt. */
export const ENV_ARTIFACT = "environment";

/** Say (once per worktree) when a requested dependency link could not be made: gates would otherwise fail confusingly. */
export function reportLinks(deps: PipelineDeps, wo: WorkOrder, ref: WorktreeRef): void {
  for (const s of ref.linkSkipped ?? []) deps.log(`${wo.id}: dependency link "${s.path}" not made in ${ref.branch}: ${s.reason}`);
}

/** The work order's integration worktree (branch `factory/<wo>/integration/main`, based on the pinned base). Idempotent. */
export function ensureIntegration(deps: PipelineDeps, wo: WorkOrder, repo: RepoConfig): Integration {
  const base = pinBase(deps, wo, repo);
  const existing = listWorktrees(base.cache).find((w) => w.branch === `factory/${wo.id}/${INTEGRATION_TASK}/${INTEGRATION_CAND}`);
  if (existing) return { path: existing.path, branch: existing.branch!, baseSha: base.baseSha, cache: base.cache };
  const env = envFor(deps, wo, repo); // throws with the exact reason when the environment cannot be built or verified
  const links = linkSpecFor(repo, env);
  const ref: WorktreeRef = createWorktree({ cache: base.cache, workRoot: deps.paths.workRoot, woId: wo.id, taskId: INTEGRATION_TASK, candId: INTEGRATION_CAND, baseRef: base.baseSha, ...(links ? { links } : {}) });
  reportLinks(deps, wo, ref);
  return { path: ref.path, branch: ref.branch, baseSha: base.baseSha, cache: base.cache };
}

/** Persist one model call (or worker run) as an attempt so cost can be summed per work order. */
export function recordUsage(deps: PipelineDeps, woId: string, stage: string, model: ModelRef | string, usage: Usage, status: Attempt["status"] = "passed", detail?: unknown): void {
  const name = typeof model === "string" ? model : `${model.provider}/${model.id}`;
  const n = deps.store.listAttempts(woId, { taskId: stage }).length + 1;
  deps.store.recordAttempt({ woId, taskId: stage, candidateId: `m${n}`, model: name, status, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, usd: usage.usd, detail });
}

export function totalUsage(deps: PipelineDeps, woId: string): Usage {
  return deps.store.listAttempts(woId).reduce((u, a) => addUsage(u, { tokensIn: a.tokensIn, tokensOut: a.tokensOut, usd: a.usd }), ZERO_USAGE);
}

/** Models that have touched this work order (for the receipt). */
export function modelsUsed(deps: PipelineDeps, woId: string): string[] {
  return [...new Set(deps.store.listAttempts(woId).map((a) => a.model))].sort();
}

/** Latest event of `type` for a work order (feedback, findings, reasons). */
export function lastEvent(deps: PipelineDeps, woId: string, type: string) {
  const ev = deps.store.listEvents(woId).filter((e) => e.type === type);
  return ev[ev.length - 1];
}

/** Comparable form of a failure reason: case, numbers (lines, counts, exit codes) and spacing do not make it different. */
export function reasonSignature(reason: string): string {
  return reason.toLowerCase().replace(/[a-z]:[\\/][^\s'"`]*[\\/](work|envs)[\\/]\S+?[\\/](?=\S)/g, "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 1200);
}

/**
 * Retry memory: the distinct reasons EARLIER failures of `type` gave (newest first, the latest one excluded because the
 * caller shows it in full), and whether the last attempts alternate between two failures (A, B, A). Run evidence: every
 * retry prompt showed only the latest rejection, so the model fixed lint, broke typecheck, fixed typecheck, broke lint
 * (run 4, 8 attempts on one `import.meta.glob` line).
 */
export function earlierFailures(reasons: readonly string[], max = 3): { earlier: string[]; oscillating: boolean } {
  if (reasons.length < 2) return { earlier: [], oscillating: false };
  const sigs = reasons.map(reasonSignature);
  const lastSig = sigs[sigs.length - 1]!;
  const seen = new Set([lastSig]);
  const earlier: string[] = [];
  for (let i = reasons.length - 2; i >= 0 && earlier.length < max; i--) {
    if (seen.has(sigs[i]!)) continue;
    seen.add(sigs[i]!);
    earlier.push(reasons[i]!);
  }
  const n = sigs.length;
  const oscillating = n >= 3 && sigs[n - 1] === sigs[n - 3] && sigs[n - 2] !== sigs[n - 1];
  return { earlier, oscillating };
}

/** Prompt block for `earlierFailures` (undefined when there is nothing to add). */
export function earlierFailuresBlock(reasons: readonly string[], each = 900): string | undefined {
  const { earlier, oscillating } = earlierFailures(reasons);
  const out: string[] = [];
  if (oscillating) {
    out.push(
      "WARNING: your last attempts ALTERNATE between two failures: fixing one brings the other back. The two constraints conflict for the construct you keep using. Do not resubmit either version: use a different construct that satisfies BOTH at once (look at how existing code in the repository does it).",
    );
  }
  if (earlier.length) out.push(`Earlier attempts were ALSO rejected, for these different reasons; the new attempt must avoid ALL of them, not only the latest:\n${earlier.map((r) => `- ${clip(r, each).replace(/\n/g, "\n  ")}`).join("\n")}`);
  return out.length ? out.join("\n\n") : undefined;
}

/** `field` of every event of `type` after the last event of `since` (all of them when `since` never happened). */
export function reasonsSince(deps: Pick<PipelineDeps, "store">, woId: string, type: string, since?: string, field = "reason"): string[] {
  const evs = deps.store.listEvents(woId);
  let start = 0;
  if (since) for (let i = evs.length - 1; i >= 0; i--) if (evs[i]!.type === since) { start = i + 1; break; }
  return evs.slice(start).filter((e) => e.type === type).map((e) => String((e.payload as Record<string, unknown> | undefined)?.[field] ?? ""));
}

/** Compact failure text so a model/human can read it: bounded, no secrets expected (outputs come from scrubbed runs). */
export function clip(s: string, max = 1500): string {
  return s.length <= max ? s : `${s.slice(0, max / 2)}\n...(clipped)...\n${s.slice(-max / 2)}`;
}

/**
 * What humans told the factory when they resumed it (`intent resume --note "..."`): the only free-text guidance channel
 * after the intent itself. Every model-facing stage renders it with top priority.
 */
export function humanNotes(deps: PipelineDeps, woId: string): string[] {
  return deps.store
    .listEvents(woId)
    .filter((e) => e.type === "resume" && e.actor === "human")
    .map((e) => String((e.payload as { note?: unknown }).note ?? "").trim())
    .filter(Boolean);
}

/**
 * Why the work order last escalated, when it was resumed since (the store copies the reason onto the resume event).
 * Without it a resumed stage redoes the same work blind and hits the same limit again (counters reset on resume).
 */
export function lastEscalation(deps: PipelineDeps, woId: string): { reason: string; from?: string } | undefined {
  const evs = deps.store.listEvents(woId);
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!;
    if (e.type !== "resume") continue;
    const p = e.payload as { escalationReason?: unknown; escalatedFrom?: unknown };
    if (typeof p.escalationReason !== "string" || !p.escalationReason.trim()) return undefined;
    return { reason: p.escalationReason, ...(typeof p.escalatedFrom === "string" ? { from: p.escalatedFrom } : {}) };
  }
  return undefined;
}

/** Prompt block for human notes (and why the work order had escalated before the latest resume), or undefined. */
export function humanNotesBlock(deps: PipelineDeps, woId: string): string | undefined {
  const notes = humanNotes(deps, woId);
  const esc = lastEscalation(deps, woId);
  const out: string[] = [];
  if (esc) {
    out.push(
      `This work order was STOPPED earlier${esc.from ? ` (in ${esc.from})` : ""} and a human resumed it. Why it stopped:\n${clip(esc.reason, 2500)}\nDo not repeat what led there: address that cause first.`,
    );
  }
  if (notes.length) out.push(`Human guidance (highest priority; follow it over your own assumptions):\n${notes.map((n, i) => `${i + 1}. ${clip(n, 1500)}`).join("\n")}`);
  return out.length ? out.join("\n\n") : undefined;
}
