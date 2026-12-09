import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git, isGitRepo, resolveSha } from "../eval/gitutil.ts";

export interface SourceInfo {
  /** Repo root (absolute). */
  sourcePath: string;
  defaultBranch: string;
  /** Full sha that onboarding (and everything downstream) is pinned to. */
  headSha: string;
  warnings: string[];
}

/** Read-only git call: never takes optional locks, so `git status` does not rewrite the client's index. */
function ro(cwd: string, args: string[]): string | undefined {
  try {
    return git(cwd, args, { GIT_OPTIONAL_LOCKS: "0" }).trim();
  } catch {
    return undefined;
  }
}

const hasRef = (repo: string, ref: string): boolean => ro(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) !== undefined;
const branchSha = (repo: string, b: string): string | undefined => ro(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}^{commit}`]) ?? ro(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}^{commit}`]);

const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/** Default branch: origin/HEAD, else main/master/trunk/develop, else the checked-out branch, else the first local branch. */
function detectDefaultBranch(repo: string): string | undefined {
  const originHead = ro(repo, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"])?.replace(/^origin\//, "");
  if (originHead && branchSha(repo, originHead)) return originHead;
  for (const b of ["main", "master", "trunk", "develop"]) if (branchSha(repo, b)) return b;
  const current = ro(repo, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (current && branchSha(repo, current)) return current;
  const first = ro(repo, ["for-each-ref", "--format=%(refname:short)", "--count=1", "refs/heads"]);
  return first || undefined;
}

/**
 * Resolve what to onboard. Works with a detached HEAD or a feature branch checked out: the pinned commit is the
 * default branch's tip (or `ref`), never "whatever the working tree happens to be".
 */
export function resolveSource(sourcePathIn: string, ref?: string): SourceInfo {
  let sourcePath = path.resolve(sourcePathIn);
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isDirectory()) throw new Error(`onboard: ${sourcePath} is not a directory`);
  if (!isGitRepo(sourcePath)) throw new Error(`onboard: ${sourcePath} is not a git repository`);
  const warnings: string[] = [];

  const top = ro(sourcePath, ["rev-parse", "--show-toplevel"]);
  if (top && norm(real(top)) !== norm(real(sourcePath))) {
    warnings.push(`${sourcePath} is inside a repository rooted at ${path.resolve(top)}; onboarded the repository root`);
    sourcePath = path.resolve(top);
  }

  const headRaw = ro(sourcePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!headRaw) throw new Error(`onboard: ${sourcePath} has no commits; commit something first (the factory only works from committed content)`);

  const detected = detectDefaultBranch(sourcePath);
  let defaultBranch: string;
  let headSha: string;
  if (ref) {
    headSha = resolveSha(sourcePath, ref);
    const asBranch = branchSha(sourcePath, ref.replace(/^origin\//, ""));
    if (asBranch && asBranch === headSha) defaultBranch = ref.replace(/^origin\//, "");
    else {
      defaultBranch = detected ?? "HEAD";
      warnings.push(`onboarding is pinned to ref "${ref}" (${headSha.slice(0, 8)}), which is not a branch tip; recorded default branch is "${defaultBranch}"`);
    }
  } else if (detected) {
    defaultBranch = detected;
    headSha = branchSha(sourcePath, detected) ?? headRaw;
  } else {
    defaultBranch = "HEAD";
    headSha = headRaw;
    warnings.push("no named branch found (detached HEAD only); pinned to the checked-out commit and recorded default branch as \"HEAD\"");
  }

  // The client's checkout state is irrelevant to the factory; say so when it differs from what was onboarded.
  const current = ro(sourcePath, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (current === undefined) {
    if (headRaw !== headSha) warnings.push(`client checkout is on a detached HEAD (${headRaw.slice(0, 8)}); onboarded ${defaultBranch} @ ${headSha.slice(0, 8)} instead`);
  } else if (current !== defaultBranch || headRaw !== headSha) {
    warnings.push(`client checkout is on branch "${current}" (${headRaw.slice(0, 8)}); onboarded ${defaultBranch} @ ${headSha.slice(0, 8)} instead`);
  }

  const status = ro(sourcePath, ["status", "--porcelain"]);
  const dirty = status ? status.split("\n").filter(Boolean).length : 0;
  if (dirty > 0) warnings.push(`client checkout has ${dirty} uncommitted change(s) (modified or untracked files); only committed content at ${headSha.slice(0, 8)} is used, working-tree edits are ignored`);

  if (!hasRef(sourcePath, headSha)) throw new Error(`onboard: cannot resolve commit ${headSha}`);
  return { sourcePath, defaultBranch, headSha, warnings };
}

export function sanitizeRepoName(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "");
  return s || "repo";
}

/** Default repo id: sanitised directory name + short hash of the absolute (real) path, so same-named dirs do not collide. */
export function defaultRepoId(sourcePath: string): string {
  const abs = real(sourcePath);
  const hash = crypto.createHash("sha1").update(norm(abs).replace(/\\/g, "/")).digest("hex").slice(0, 8);
  return `${sanitizeRepoName(path.basename(abs))}-${hash}`;
}
