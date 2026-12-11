import path from "node:path";
import { listWorktrees, removeWorktree } from "../vcs/worktree.ts";
import { prepareEnvironment } from "./envsetup.ts";
import { createWorktree, ensureRepoCache, refreshRepoCache, type LinkSpec, type WorktreeRef } from "../vcs/index.ts";
import type { RepoConfig, WorkOrder } from "../schemas/index.ts";
import type { Attempt } from "../store/index.ts";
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
  if (existing) return existing.body;
  const cache = ensureRepoCache(repo.sourcePath, deps.paths.cacheRoot, repo.repoId);
  const fresh = refreshRepoCache(cache.path);
  const body: BaseArtifact = { baseSha: fresh.headSha, defaultBranch: fresh.defaultBranch, cache: cache.path };
  deps.store.putArtifact(wo.id, ARTIFACT.base, body);
  return body;
}

export interface Integration {
  path: string;
  branch: string;
  baseSha: string;
  cache: string;
}

/** Which ignored directories of the client checkout every factory worktree of this repo gets linked in (undefined = none). */
export function linkSpecFor(repo: RepoConfig): LinkSpec | undefined {
  const paths = [...(repo.linkDeps ? ["node_modules"] : []), ...(repo.linkPaths ?? [])];
  return paths.length > 0 ? { sourceRoot: repo.sourcePath, paths } : undefined;
}

/** Say (once per worktree) when a requested dependency link could not be made: gates would otherwise fail confusingly. */
export function reportLinks(deps: PipelineDeps, wo: WorkOrder, ref: WorktreeRef): void {
  for (const s of ref.linkSkipped ?? []) deps.log(`${wo.id}: dependency link "${s.path}" not made in ${ref.branch}: ${s.reason}`);
}

/** The work order's integration worktree (branch `factory/<wo>/integration/main`, based on the pinned base). Idempotent. */
export function ensureIntegration(deps: PipelineDeps, wo: WorkOrder, repo: RepoConfig): Integration {
  const base = pinBase(deps, wo, repo);
  const existing = listWorktrees(base.cache).find((w) => w.branch === `factory/${wo.id}/${INTEGRATION_TASK}/${INTEGRATION_CAND}`);
  if (existing) return { path: existing.path, branch: existing.branch!, baseSha: base.baseSha, cache: base.cache };
  const links = linkSpecFor(repo);
  const ref: WorktreeRef = createWorktree({ cache: base.cache, workRoot: deps.paths.workRoot, woId: wo.id, taskId: INTEGRATION_TASK, candId: INTEGRATION_CAND, baseRef: base.baseSha, ...(links ? { links } : {}) });
  reportLinks(deps, wo, ref);
  const env = prepareEnvironment(deps, repo, ref.path);
  if (!env.ok) {
    // Do not leave a half-installed worktree behind: the next call would find it and skip setup.
    try {
      removeWorktree(base.cache, ref);
    } catch {
      /* best effort; the error below is what matters */
    }
    throw new Error(`${wo.id}: ${env.detail}`);
  }
  if (env.ran) deps.log(`${wo.id}: environment ready in integration worktree (${Math.round(env.ms / 1000)}s)`);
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

/** Prompt block for human notes, or undefined when there are none. */
export function humanNotesBlock(deps: PipelineDeps, woId: string): string | undefined {
  const notes = humanNotes(deps, woId);
  if (notes.length === 0) return undefined;
  return `Human guidance (highest priority; follow it over your own assumptions):\n${notes.map((n, i) => `${i + 1}. ${clip(n, 1500)}`).join("\n")}`;
}
