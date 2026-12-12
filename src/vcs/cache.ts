import { withPathLock } from "./lock.ts";
import fs from "node:fs";
import path from "node:path";
import { EXCLUDES, git, isGitRepo, resolveSha } from "../eval/gitutil.ts";
import { assertSafeSegment } from "./names.ts";
import { FACTORY_IDENTITY, IDENTITY_ENV, rmDir, samePath, tryGit, VcsError } from "./util.ts";

export interface RepoCache {
  /** Absolute path of the cache clone (a normal non-bare clone: worktrees are added from here). */
  path: string;
  defaultBranch: string;
  headSha: string;
}

export interface RefreshResult extends RepoCache {
  previousSha: string;
  updated: boolean;
}

function configureCache(cache: string, defaultBranch: string): void {
  git(cache, ["config", "user.name", FACTORY_IDENTITY.name]);
  git(cache, ["config", "user.email", FACTORY_IDENTITY.email]);
  git(cache, ["config", "core.autocrlf", "false"]); // global autocrlf corrupts diffs/reverts on Windows
  git(cache, ["config", "core.safecrlf", "false"]);
  git(cache, ["config", "commit.gpgsign", "false"]);
  git(cache, ["config", "core.longpaths", "true"]);
  git(cache, ["config", "gc.auto", "0"]);
  git(cache, ["config", "factory.defaultBranch", defaultBranch]);
  // info/exclude lives in the common git dir, so every worktree of this cache shares it.
  const infoDir = path.join(cache, ".git", "info");
  fs.mkdirSync(infoDir, { recursive: true });
  fs.writeFileSync(path.join(infoDir, "exclude"), EXCLUDES.join("\n") + "\n");
}

function cloneInto(source: string, dest: string, hardlinks: boolean): void {
  const flags = ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"];
  const cwd = path.dirname(dest);
  // Default is a plain copy: hard-linked objects share inodes with the client repo, so git freshening an object
  // in the cache would bump the client file mtime. Opt in to hardlinks for huge repos; fall back to copy if they fail.
  if (hardlinks) {
    const first = tryGit(cwd, ["clone", "-q", "--local", ...flags, "--", source, dest]);
    if (first.code === 0) return;
    rmDir(dest);
  }
  const r = tryGit(cwd, ["clone", "-q", "--local", "--no-hardlinks", ...flags, "--", source, dest]);
  if (r.code !== 0) {
    rmDir(dest);
    throw new VcsError("GIT", `git clone of ${source} failed: ${r.stderr.trim()}`);
  }
}

function describe(cache: string): RepoCache {
  const defaultBranch = git(cache, ["config", "--get", "factory.defaultBranch"]).trim();
  return { path: cache, defaultBranch, headSha: resolveSha(cache, defaultBranch) };
}

/**
 * Create (or return the existing) cache clone of a client repo at `<cacheRoot>/<repoId>`.
 * The client checkout is only ever READ (clone/fetch use upload-pack); nothing is written there.
 * Objects are copied (--no-hardlinks) unless opts.hardlinks is set. Idempotent: an existing cache whose origin is `sourcePath` is returned as-is (call refreshRepoCache to update).
 */
export function ensureRepoCache(sourcePath: string, cacheRoot: string, repoId: string, opts: { hardlinks?: boolean } = {}): RepoCache {
  assertSafeSegment(repoId, "repoId");
  const source = path.resolve(sourcePath);
  if (!isGitRepo(source)) throw new VcsError("NOT_A_REPO", `not a git repository: ${source}`);
  const dest = path.resolve(cacheRoot, repoId);

  if (fs.existsSync(dest)) {
    if (!fs.existsSync(path.join(dest, ".git"))) throw new VcsError("CACHE_MISMATCH", `${dest} exists but is not a git clone`);
    const origin = tryGit(dest, ["config", "--get", "remote.origin.url"]).stdout.trim();
    if (!origin || !samePath(origin, source)) {
      throw new VcsError("CACHE_MISMATCH", `cache ${dest} has origin ${JSON.stringify(origin)}, expected ${source}`);
    }
    if (tryGit(dest, ["config", "--get", "factory.defaultBranch"]).code !== 0) throw new VcsError("CACHE_MISMATCH", `${dest} is not a factory cache`);
    return describe(dest);
  }

  fs.mkdirSync(path.resolve(cacheRoot), { recursive: true });
  cloneInto(source, dest, opts.hardlinks ?? false);
  let branch = tryGit(dest, ["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim();
  if (!branch) {
    // Client checkout was on a detached HEAD: give the cache a real branch to fast-forward.
    branch = "factory-base";
    git(dest, ["checkout", "-q", "-B", branch]);
  }
  configureCache(dest, branch);
  return describe(dest);
}

/**
 * Fetch from the client repo and fast-forward the cache's default branch so new client commits become visible.
 * If the client rewrote history (non-fast-forward) the cache, being a disposable mirror, is hard-reset to match.
 */
export function refreshRepoCache(cachePath: string): RefreshResult {
  // Concurrent work orders of one repo share this cache: serialise the checkout/reset below across processes.
  return withPathLock(path.resolve(cachePath), () => refreshUnlocked(cachePath));
}

function refreshUnlocked(cachePath: string): RefreshResult {
  const cache = path.resolve(cachePath);
  const { path: p, defaultBranch, headSha: previousSha } = describe(cache);
  git(cache, ["fetch", "-q", "--prune", "origin"]);
  let target: string;
  const remoteRef = `refs/remotes/origin/${defaultBranch}`;
  if (tryGit(cache, ["show-ref", "--verify", "--quiet", remoteRef]).code === 0) {
    target = resolveSha(cache, remoteRef);
  } else {
    git(cache, ["fetch", "-q", "origin", "HEAD"]); // source was detached at ensure time
    target = resolveSha(cache, "FETCH_HEAD");
  }
  const current = tryGit(cache, ["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim();
  if (current !== defaultBranch) git(cache, ["checkout", "-q", defaultBranch]);
  if (tryGit(cache, ["merge", "--ff-only", "-q", target], IDENTITY_ENV).code !== 0) {
    git(cache, ["reset", "-q", "--hard", target]);
  }
  const headSha = resolveSha(cache, defaultBranch);
  return { path: p, defaultBranch, headSha, previousSha, updated: headSha !== previousSha };
}
