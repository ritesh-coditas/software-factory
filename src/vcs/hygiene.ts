import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXCLUDES, git, resolveSha } from "../eval/gitutil.ts";
import { FACTORY_IDENTITY, IDENTITY_ENV, posix, resolveRef, tryGit, VcsError } from "./util.ts";

export type StatusKind = "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "ignored" | "conflicted";

export interface StatusEntry {
  /** POSIX path (new path for renames). */
  path: string;
  /** Previous path for renames/copies. */
  origPath?: string;
  kind: StatusKind;
  /** Raw porcelain XY columns (index, worktree). */
  index: string;
  worktree: string;
}

const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function classify(x: string, y: string): StatusKind {
  const xy = x + y;
  if (xy === "??") return "untracked";
  if (xy === "!!") return "ignored";
  if (UNMERGED.has(xy)) return "conflicted";
  if (x === "R" || y === "R") return "renamed";
  if (x === "C" || y === "C") return "copied";
  if (x === "D" || y === "D") return "deleted";
  if (x === "A" || y === "A") return "added";
  return "modified";
}

/** Parse `git status --porcelain=v1 -z` output (rename-aware: "XY to\0from\0"). */
export function parsePorcelain(out: string): StatusEntry[] {
  const parts = out.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i]!;
    if (rec.length < 4) continue;
    const x = rec[0]!;
    const y = rec[1]!;
    const e: StatusEntry = { path: posix(rec.slice(3)), kind: classify(x, y), index: x, worktree: y };
    if (x === "R" || x === "C" || y === "R" || y === "C") e.origPath = posix(parts[++i] ?? "");
    entries.push(e);
  }
  return entries;
}

/**
 * Porcelain status of a worktree: modified/added/deleted/renamed/untracked (and ignored on request).
 * Empty array = clean. Untracked files are listed individually (never collapsed to directories).
 */
export function leftovers(wt: string, opts: { includeIgnored?: boolean } = {}): StatusEntry[] {
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
  if (opts.includeIgnored) args.push("--ignored=traditional");
  return parsePorcelain(git(wt, args));
}

export function isClean(wt: string): boolean {
  return leftovers(wt).length === 0;
}

export function headSha(wt: string): string {
  return resolveSha(wt, "HEAD");
}

export function currentBranch(wt: string): string | null {
  const r = tryGit(wt, ["symbolic-ref", "-q", "--short", "HEAD"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

export function mergeBase(wt: string, ref: string): string {
  const r = tryGit(wt, ["merge-base", resolveRef(wt, ref), "HEAD"]);
  if (r.code !== 0) throw new VcsError("GIT", `no merge base between ${ref} and HEAD: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** True when `base` is an ancestor of HEAD, i.e. the branch already contains everything in `base`. */
export function mergeBaseIsUpToDate(wt: string, base: string): boolean {
  return mergeBase(wt, base) === resolveRef(wt, base);
}

/** EXCLUDES as git pathspecs (`:(exclude,glob)**` form) so junk is skipped even without info/exclude. */
export function excludePathspecs(): string[] {
  return EXCLUDES.map((e) => (e.endsWith("/") ? `:(exclude,glob)**/${e}**` : `:(exclude,glob)**/${e}`));
}

/** Run `fn` with env pointing at a throw-away index holding the worktree's full current state (HEAD + all changes, junk excluded). */
function withSnapshotIndex<T>(wt: string, fn: (env: NodeJS.ProcessEnv) => T): T {
  const idx = path.join(os.tmpdir(), `factory-vcs-idx-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    git(wt, ["read-tree", "HEAD"], env);
    git(wt, ["add", "-A", "--", ".", ...excludePathspecs()], env);
    return fn(env);
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

export interface ChangedEntry {
  status: "A" | "M" | "D" | "R" | "C" | "T";
  path: string;
  oldPath?: string;
}

/** Everything that differs from `base`: committed + staged + unstaged + untracked, rename-aware. The real index is not touched. */
export function changedEntries(wt: string, base: string): ChangedEntry[] {
  const baseSha = resolveRef(wt, base);
  const out = withSnapshotIndex(wt, (env) => git(wt, ["diff", "--cached", "--name-status", "-z", "-M", baseSha], env));
  const parts = out.split("\0");
  const entries: ChangedEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const st = parts[i]!;
    if (!st) continue;
    const letter = st[0]! as ChangedEntry["status"];
    if (letter === "R" || letter === "C") {
      const oldPath = posix(parts[++i] ?? "");
      entries.push({ status: letter, path: posix(parts[++i] ?? ""), oldPath });
    } else {
      entries.push({ status: letter, path: posix(parts[++i] ?? "") });
    }
  }
  return entries;
}

/**
 * Sorted, de-duplicated POSIX paths that changed vs `base` (committed + uncommitted + untracked).
 * A rename contributes BOTH its old and new path, since a scope check must cover both.
 */
export function changedFiles(wt: string, base: string): string[] {
  const set = new Set<string>();
  for (const e of changedEntries(wt, base)) {
    set.add(e.path);
    if (e.oldPath) set.add(e.oldPath);
  }
  return [...set].sort();
}

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
  /** Number of binary files (counted in `files`, contribute 0 lines). */
  binary: number;
}

/** Size of the change vs `base` (same coverage as changedFiles; renames count as one file). */
export function diffStat(wt: string, base: string): DiffStat {
  const baseSha = resolveRef(wt, base);
  const out = withSnapshotIndex(wt, (env) => git(wt, ["diff", "--cached", "--numstat", "-z", "-M", baseSha], env));
  const parts = out.split("\0");
  const stat: DiffStat = { files: 0, insertions: 0, deletions: 0, binary: 0 };
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i]!);
    if (!m) continue;
    if (m[3] === "") i += 2; // rename/copy: "ins\tdel\t\0old\0new"
    stat.files++;
    if (m[1] === "-") stat.binary++;
    else {
      stat.insertions += Number(m[1]);
      stat.deletions += Number(m[2]);
    }
  }
  return stat;
}

/**
 * Stage everything except junk (node_modules, caches, *.log, ...) and commit it as the factory identity with --no-verify.
 * Returns the new sha, or null when there is nothing to commit.
 */
export function commitAll(wt: string, message: string): string | null {
  if (!message.trim()) throw new VcsError("EMPTY_MESSAGE", "commit message must not be empty");
  git(wt, ["reset", "-q"]); // drop anything the worker staged by hand (e.g. `git add node_modules`)
  git(wt, ["add", "-A", "--", ".", ...excludePathspecs()]);
  if (tryGit(wt, ["diff", "--cached", "--quiet"]).code === 0) return null;
  git(
    wt,
    ["-c", `user.name=${FACTORY_IDENTITY.name}`, "-c", `user.email=${FACTORY_IDENTITY.email}`, "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "commit", "-q", "--no-verify", "--no-gpg-sign", "-m", message],
    IDENTITY_ENV,
  );
  return headSha(wt);
}

export interface RebaseResult {
  ok: boolean;
  /** Paths with unresolved conflicts (empty on success). */
  conflicts: string[];
  /** HEAD after the operation (unchanged HEAD when the rebase was aborted). */
  head: string;
  error?: string;
}

/**
 * Rebase the worktree's branch onto `newBase`. On conflict the rebase is aborted so the worktree is left exactly
 * as before (clean, on its branch, usable) and the conflicting paths are reported.
 */
export function rebaseOnto(wt: string, newBase: string, upstream?: string): RebaseResult {
  const target = resolveRef(wt, newBase);
  const before = headSha(wt);
  const dirty = leftovers(wt);
  if (dirty.length > 0) {
    return { ok: false, conflicts: [], head: before, error: `worktree has uncommitted changes (${dirty.length} entries); commitAll first` };
  }
  const env = { ...IDENTITY_ENV, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", GIT_TERMINAL_PROMPT: "0" };
  // With `upstream`: replay only the commits after it (a stacked branch moving to its parent's new head or to main).
  const args = upstream ? ["rebase", "--no-verify", "--onto", target, upstream] : ["rebase", "--no-verify", target];
  const r = tryGit(wt, ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], env);
  if (r.code === 0) return { ok: true, conflicts: [], head: headSha(wt) };
  const conflicts = tryGit(wt, ["diff", "--name-only", "--diff-filter=U", "-z"]).stdout.split("\0").filter(Boolean).map(posix).sort();
  const abort = tryGit(wt, ["rebase", "--abort"], env);
  if (abort.code !== 0) {
    // Last resort so the worktree stays usable.
    tryGit(wt, ["reset", "-q", "--hard", before]);
  }
  return { ok: false, conflicts, head: headSha(wt), error: (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ") };
}
