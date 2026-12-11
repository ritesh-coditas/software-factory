import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubEnv, withVenvPath } from "../worker/guard.ts";

/** Run git and return stdout. Throws with stderr in the message on failure. */
export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
      cwd,
      encoding: "utf8",
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (e) {
    const err = e as { stderr?: Buffer | string; message: string };
    throw new Error(`git ${args.join(" ")} failed: ${String(err.stderr ?? err.message).trim()}`);
  }
}

export function gitBuf(cwd: string, args: string[]): Buffer {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
}

/** Resolve a ref to a full sha, or throw. */
export function resolveSha(repo: string, ref: string): string {
  return git(repo, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
}

export function isGitRepo(dir: string): boolean {
  try {
    return git(dir, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}

/** Untracked build/dependency junk that must never count as a worker change. */
export const EXCLUDES = ["node_modules/", "__pycache__/", "*.pyc", ".pytest_cache/", ".venv/", "venv/", ".mypy_cache/", ".tox/", "coverage/", ".nyc_output/", "*.log"];

/**
 * Materialise the tree of `sha` from `srcRepo` into `dest` as a brand-new single-commit repo.
 * - No history: a worker running `git log` / `git show <fix>` cannot read the answer.
 * - The source repo is never modified (temporary index file, no checkout/worktree).
 */
export function snapshotRepo(srcRepo: string, sha: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  const idx = path.join(os.tmpdir(), `factory-idx-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    git(srcRepo, ["read-tree", sha], { GIT_INDEX_FILE: idx });
    const prefix = dest.replace(/\\/g, "/").replace(/\/?$/, "/");
    git(srcRepo, ["checkout-index", "-a", "-f", `--prefix=${prefix}`], { GIT_INDEX_FILE: idx });
  } finally {
    fs.rmSync(idx, { force: true });
  }
  git(dest, ["init", "-q"]);
  git(dest, ["config", "user.name", "factory-eval"]);
  git(dest, ["config", "user.email", "eval@factory.local"]);
  git(dest, ["config", "core.autocrlf", "false"]); // pi gotcha: global autocrlf corrupts revert/diff on Windows
  git(dest, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(dest, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(dest, ".git", "info", "exclude"), EXCLUDES.join("\n") + "\n");
  git(dest, ["add", "-A"]);
  git(dest, ["commit", "-q", "--no-verify", "--allow-empty", "-m", "base"]);
}

/** Write `paths` as they exist in commit `sha` of `srcRepo` into `dest` (overwriting). */
export function writeFilesFromCommit(srcRepo: string, sha: string, paths: string[], dest: string): void {
  for (const p of paths) {
    const buf = gitBuf(srcRepo, ["show", `${sha}:${p}`]);
    const target = path.join(dest, p);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
  }
}

/** Read a file as committed at `ref` (undefined if absent). Avoids trusting a dirty working tree. */
export function readCommitted(repo: string, ref: string, file: string): string | undefined {
  try {
    return gitBuf(repo, ["show", `${ref}:${file}`]).toString("utf8");
  } catch {
    return undefined;
  }
}

export function listCommittedFiles(repo: string, ref: string): string[] {
  return git(repo, ["ls-tree", "-r", "--name-only", ref]).split("\n").filter(Boolean);
}

export interface ShellResult {
  code: number | null;
  timedOut: boolean;
  /** Last ~6000 chars of combined output. */
  tail: string;
  ms: number;
  /** The whole combined output (capped at 2 MB), for parsers that need every diagnostic (delta gates). */
  out?: string;
}

/** Run a shell command with a scrubbed environment (no API keys / tokens) and a hard timeout. */
export function runShell(cmd: string, cwd: string, timeoutMs: number, extraEnv?: NodeJS.ProcessEnv): ShellResult {
  const started = Date.now();
  const r = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    // A project-local virtualenv (.venv) wins on PATH so `python`/`pytest`/`ruff` resolve to the worktree's own install.
    env: withVenvPath({ ...scrubEnv(process.env), ...extraEnv, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" }, cwd),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const timedOut = r.error !== undefined && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
  return { code: timedOut ? null : r.status, timedOut, tail: out.slice(-6000), ms: Date.now() - started, out: out.length > 2_000_000 ? out.slice(-2_000_000) : out };
}
