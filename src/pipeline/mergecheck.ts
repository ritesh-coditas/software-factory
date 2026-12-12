import fs from "node:fs";
import { deliveryBranchName, refreshRepoCache } from "../vcs/index.ts";
import { tryGit } from "../vcs/util.ts";
import type { WorkOrder } from "../schemas/index.ts";
import { ARTIFACT, type BaseArtifact, type PipelineDeps } from "./types.ts";

export interface MergeCheck {
  /** true = the delivered work is on the client's default branch; false = it is not; null = could not be checked. */
  merged: boolean | null;
  /** How it was found: the delivery commit is an ancestor (merge / fast-forward), or the delivered files match (squash / rebase). */
  how?: "ancestor" | "content";
  branch: string;
  defaultBranch?: string;
  /** Delivered files whose content on the default branch differs from the delivery branch (when merged is false). */
  missing?: string[];
  reason?: string;
}

/**
 * Before `merged` is recorded: is the delivery branch really in the client's default branch? Dependent work orders pin
 * their base to that branch when they start, so recording a merge that did not happen makes them build on code that
 * lacks this work. Reads the client's LOCAL checkout (via the cache's read-only fetch): a merge done on a remote
 * (e.g. a GitHub pull request) must be pulled into the local default branch first.
 */
export function checkDeliveryMerged(deps: PipelineDeps, wo: WorkOrder): MergeCheck {
  const branch = deliveryBranchName(wo.id);
  const base = deps.store.getArtifact<BaseArtifact>(wo.id, ARTIFACT.base)?.body;
  if (!base?.cache) return { merged: null, branch, reason: "no base/cache recorded for this work order" };
  let tip: string;
  let defaultBranch: string;
  try {
    const fresh = refreshRepoCache(base.cache);
    tip = fresh.headSha;
    defaultBranch = fresh.defaultBranch;
  } catch (e) {
    return { merged: null, branch, reason: `could not refresh the repo cache: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}` };
  }
  const head = tryGit(base.cache, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).stdout.trim();
  if (!head) return { merged: null, branch, defaultBranch, reason: `delivery branch ${branch} not found in the cache` };

  if (tryGit(base.cache, ["merge-base", "--is-ancestor", head, tip]).code === 0) return { merged: true, how: "ancestor", branch, defaultBranch };

  // Squash or rebase merges create new commits: compare the delivered files' content instead.
  const mb = tryGit(base.cache, ["merge-base", head, tip]).stdout.trim();
  const files = tryGit(base.cache, ["diff", "--name-only", "--no-renames", mb || base.baseSha, head]).stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (files.length === 0) return { merged: true, how: "content", branch, defaultBranch };
  const missing = tryGit(base.cache, ["diff", "--name-only", "--no-renames", tip, head, "--", ...files]).stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (missing.length === 0) return { merged: true, how: "content", branch, defaultBranch };
  return { merged: false, branch, defaultBranch, missing };
}

export interface DeliveryInfo {
  woId: string;
  state: string;
  /** false until the delivery stage has placed the branch. */
  ready: boolean;
  branch: string;
  /** The factory's own clone of the client repo, which holds the delivery branch. */
  cache?: string;
  /** The client's checkout (the human merges here). */
  sourcePath: string;
  defaultBranch?: string;
  baseSha?: string;
  headSha?: string;
  /** Where the factory's worktree for this work order lives (deleted after delivery when cleanup ran). */
  worktree?: string;
  worktreeExists: boolean;
  files: Array<{ path: string; added: number; removed: number }>;
  diff: string;
  diffTruncated: boolean;
  merge?: MergeCheck;
  /** Copy-paste steps, in order (PowerShell- and bash-safe: double-quoted paths, no shell-specific syntax). */
  steps: Array<{ title: string; cmd?: string; note?: string }>;
}

const MAX_DIFF = 200_000;

/** Everything a human needs to review and merge a delivery, read-only (the factory never writes to the client repo). */
export function deliveryInfo(deps: PipelineDeps, wo: WorkOrder, opts: { checkMerge?: boolean } = {}): DeliveryInfo {
  const branch = deliveryBranchName(wo.id);
  const repo = deps.loadRepo(wo.repoId);
  const base = deps.store.getArtifact<BaseArtifact>(wo.id, ARTIFACT.base)?.body;
  const integ = deps.store.getArtifact<{ worktree?: string }>(wo.id, ARTIFACT.integration)?.body;
  const worktree = integ?.worktree;
  const info: DeliveryInfo = {
    woId: wo.id,
    state: wo.state,
    ready: false,
    branch,
    sourcePath: repo.sourcePath,
    ...(worktree ? { worktree } : {}),
    worktreeExists: worktree ? fs.existsSync(worktree) : false,
    files: [],
    diff: "",
    diffTruncated: false,
    steps: [],
  };
  if (!base?.cache) return info;
  info.cache = base.cache;
  info.baseSha = base.baseSha;
  info.defaultBranch = base.defaultBranch;
  const head = tryGit(base.cache, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).stdout.trim();
  if (!head) return info;
  info.ready = true;
  info.headSha = head;

  // What changed: relative to where the branch left the default branch (stable even after the default branch moves on).
  // Once merged, the merge-base IS the delivery head (empty diff): fall back to the work order's pinned base.
  const mb = tryGit(base.cache, ["merge-base", head, `refs/heads/${base.defaultBranch}`]).stdout.trim();
  const from = mb && mb !== head ? mb : base.baseSha;
  for (const line of tryGit(base.cache, ["diff", "--numstat", "--no-renames", from, head]).stdout.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line.trim());
    if (m) info.files.push({ path: m[3]!, added: m[1] === "-" ? 0 : Number(m[1]), removed: m[2] === "-" ? 0 : Number(m[2]) });
  }
  const diff = tryGit(base.cache, ["diff", "--no-color", "--no-renames", from, head]).stdout;
  info.diff = diff.length > MAX_DIFF ? diff.slice(0, MAX_DIFF) : diff;
  info.diffTruncated = diff.length > MAX_DIFF;
  if (opts.checkMerge) info.merge = checkDeliveryMerged(deps, wo);

  const src = repo.sourcePath;
  const def = base.defaultBranch;
  info.steps = [
    { title: "1. Bring the branch into your repository (read-only for the factory: you run this)", cmd: `git -C "${src}" fetch "${base.cache}" "${branch}:${branch}"` },
    { title: "2. Review it", cmd: `git -C "${src}" diff ${def}...${branch}`, note: "Or review the diff below. Run the app or tests on the branch if you like: git checkout " + branch },
    { title: `3. Merge it into ${def}`, cmd: `git -C "${src}" checkout ${def}\ngit -C "${src}" merge --no-ff ${branch}`, note: "Or push the branch and open a pull request; after it is merged, pull it into your local " + def + "." },
    { title: "4. Click Mark merged", note: `The factory checks that ${branch} is really in your local ${def}, then marks this task done and unblocks the tasks that depend on it.` },
    { title: "Not happy with it?", note: "Type what to change in the note field and click Reject merge: the factory reworks it and delivers again." },
  ];
  return info;
}

/** One-paragraph refusal for the CLI and the dashboard. */
export function notMergedMessage(c: MergeCheck, sourcePath: string): string {
  const files = c.missing ?? [];
  return (
    `${c.branch} is not merged into ${c.defaultBranch ?? "the default branch"} of ${sourcePath} ` +
    `(${files.length} delivered file(s) differ${files.length ? `: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", ..." : ""}` : ""}). ` +
    `The factory never merges: merge the branch yourself (or pull a merged pull request into your local ${c.defaultBranch ?? "default branch"}), then record it again. ` +
    `If you merged it with your own changes, record it with force (intent merged <wo> --force).`
  );
}
