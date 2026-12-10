import fs from "node:fs";
import path from "node:path";
import { git } from "../eval/gitutil.ts";
import { branchName, parseBranchName, workOrderBranchPrefix, worktreePath } from "./names.ts";
import { linkPaths, type LinkSpec } from "./links.ts";
import { detachLinks, resolveRef, rmDir, samePath, tryGit, VcsError } from "./util.ts";

export interface WorktreeRef {
  /** Path of the cache repo this worktree belongs to. */
  cache: string;
  path: string;
  branch: string;
  woId: string;
  taskId: string;
  candId: string;
  baseRef: string;
  baseSha: string;
  /** Dependency paths linked in from the client checkout (see links.ts), and why any requested one was not. */
  linked?: string[];
  linkSkipped?: Array<{ path: string; reason: string }>;
}

export interface WorktreeInfo {
  path: string;
  head: string | null;
  /** Short branch name (no refs/heads/), null when detached. */
  branch: string | null;
  isMain: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

function branchExists(cache: string, branch: string): boolean {
  return tryGit(cache, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).code === 0;
}

/** `git worktree add -b factory/<woId>/<taskId>/<candId> <workRoot>/<woId>/<taskId>/<candId> <baseRef>`. */
export function createWorktree(opts: { cache: string; workRoot: string; woId: string; taskId: string; candId: string; baseRef: string; links?: LinkSpec }): WorktreeRef {
  const cache = path.resolve(opts.cache);
  const branch = branchName(opts.woId, opts.taskId, opts.candId);
  const wtPath = worktreePath(opts.workRoot, opts.woId, opts.taskId, opts.candId);
  const baseSha = resolveRef(cache, opts.baseRef);
  if (branchExists(cache, branch)) throw new VcsError("BRANCH_EXISTS", `branch ${branch} already exists in ${cache}`);
  if (fs.existsSync(wtPath)) throw new VcsError("PATH_EXISTS", `worktree path already exists: ${wtPath}`);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const r = tryGit(cache, ["worktree", "add", "-q", "-b", branch, wtPath, baseSha]);
  if (r.code !== 0) {
    // e.g. a ref directory/file conflict such as factory/wo-1 existing as a branch
    const msg = r.stderr.trim();
    if (/already exists/i.test(msg) && /branch/i.test(msg)) throw new VcsError("BRANCH_EXISTS", msg);
    throw new VcsError("GIT", `git worktree add failed: ${msg}`);
  }
  const ref: WorktreeRef = { cache, path: wtPath, branch, woId: opts.woId, taskId: opts.taskId, candId: opts.candId, baseRef: opts.baseRef, baseSha };
  if (opts.links && opts.links.paths.length > 0) {
    const l = linkPaths(wtPath, opts.links);
    ref.linked = l.linked;
    ref.linkSkipped = l.skipped;
  }
  return ref;
}

/** Parse `git worktree list --porcelain -z`. The first entry is the cache's own checkout (isMain). */
export function listWorktrees(cache: string): WorktreeInfo[] {
  const out = git(path.resolve(cache), ["worktree", "list", "--porcelain", "-z"]);
  const result: WorktreeInfo[] = [];
  let cur: WorktreeInfo | null = null;
  for (const field of out.split("\0")) {
    if (field === "") {
      if (cur) result.push(cur);
      cur = null;
      continue;
    }
    const sp = field.indexOf(" ");
    const key = sp === -1 ? field : field.slice(0, sp);
    const val = sp === -1 ? "" : field.slice(sp + 1);
    if (key === "worktree") cur = { path: path.normalize(val), head: null, branch: null, isMain: result.length === 0, detached: false, locked: false, prunable: false };
    else if (!cur) continue;
    else if (key === "HEAD") cur.head = val;
    else if (key === "branch") cur.branch = val.replace(/^refs\/heads\//, "");
    else if (key === "detached") cur.detached = true;
    else if (key === "locked") cur.locked = true;
    else if (key === "prunable") cur.prunable = true;
  }
  if (cur) result.push(cur);
  return result;
}

/**
 * Remove a worktree (force, even if dirty or locked), optionally delete its branch, and prune stale metadata.
 * Safe to call when the worktree is already gone.
 */
export function removeWorktree(cache: string, wt: { path: string; branch?: string | null }, opts: { deleteBranch?: boolean } = {}): void {
  const repo = path.resolve(cache);
  const deleteBranch = opts.deleteBranch ?? true;
  const known = listWorktrees(repo).find((w) => !w.isMain && samePath(w.path, wt.path));
  const branch = wt.branch ?? known?.branch ?? null;
  // Dependency links point into the CLIENT's checkout: detach them first so no delete (git's or ours) can follow one.
  if (known && fs.existsSync(wt.path)) detachLinks(wt.path);
  if (known) {
    const r = tryGit(repo, ["worktree", "remove", "--force", "--force", wt.path]);
    if (r.code !== 0 && fs.existsSync(wt.path)) {
      rmDir(wt.path); // e.g. Windows file locks / git refusing: fall back to deleting the directory, then prune
    }
  } else if (fs.existsSync(wt.path)) {
    // Refuse to delete arbitrary directories that git does not know as one of our worktrees.
    throw new VcsError("GIT", `${wt.path} is not a worktree of ${repo}`);
  }
  tryGit(repo, ["worktree", "prune"]);
  if (deleteBranch && branch && branchExists(repo, branch)) {
    const r = tryGit(repo, ["branch", "-D", branch]);
    if (r.code !== 0) throw new VcsError("GIT", `could not delete branch ${branch}: ${r.stderr.trim()}`);
  }
}

/** Remove every worktree and branch belonging to work order `woId` (worktrees under workRoot/<woId> and factory/<woId>/* branches). */
export function cleanupWorkOrder(cache: string, workRoot: string, woId: string): { removedWorktrees: string[]; deletedBranches: string[] } {
  const repo = path.resolve(cache);
  const prefix = workOrderBranchPrefix(woId);
  const woDir = path.resolve(workRoot, woId);
  const removedWorktrees: string[] = [];
  const deletedBranches: string[] = [];
  for (const w of listWorktrees(repo)) {
    if (w.isMain) continue;
    const inWoDir = samePath(path.dirname(path.dirname(w.path)), woDir) || (w.branch !== null && w.branch.startsWith(prefix));
    if (!inWoDir) continue;
    const branch = w.branch;
    removeWorktree(repo, w, { deleteBranch: false });
    removedWorktrees.push(w.path);
    if (branch && branch.startsWith(prefix) && parseBranchName(branch)) {
      tryGit(repo, ["branch", "-D", branch]);
      deletedBranches.push(branch);
    }
  }
  const refs = git(repo, ["for-each-ref", "--format=%(refname:short)", `refs/heads/${prefix}`]).split("\n").filter(Boolean);
  for (const b of refs) {
    if (git(repo, ["branch", "-D", b]) !== undefined) deletedBranches.push(b);
  }
  if (fs.existsSync(woDir)) rmDir(woDir);
  tryGit(repo, ["worktree", "prune"]);
  return { removedWorktrees, deletedBranches };
}
