import fs from "node:fs";
import path from "node:path";
import { runShell } from "../eval/gitutil.ts";
import type { RepoConfig } from "../schemas/index.ts";
import { addExcludes } from "../vcs/index.ts";
import type { PipelineDeps } from "./types.ts";

export interface SetupOutcome {
  /** False when the repo is in link mode or has no setup command (nothing to do). */
  ran: boolean;
  ok: boolean;
  detail: string;
  ms: number;
}

/** Directories an install typically creates; hidden from git in the worktree when they exist afterwards. */
const INSTALL_DIRS = ["node_modules", ".venv", "venv"];

/** Variables setupCmd sees on top of the scrubbed environment: the tool's fixed vars, plus the allowlisted host variables. */
export function setupEnvFor(repo: Pick<RepoConfig, "setupVars" | "setupEnv">, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...repo.setupVars };
  for (const name of repo.setupEnv) if (host[name] !== undefined) env[name] = host[name];
  return env;
}

/**
 * Give a fresh worktree its own dependencies (like a fresh clone): run the repo's setup command inside it, with the
 * scrubbed environment (only `setupEnv` host variables pass through) and a hard timeout. Runs before any worker starts,
 * so the worker itself never installs anything (the guard still denies package installs).
 */
export function prepareEnvironment(deps: Pick<PipelineDeps, "setupShell">, repo: RepoConfig, wtPath: string): SetupOutcome {
  if (repo.envMode !== "install" || !repo.setupCmd) return { ran: false, ok: true, detail: "", ms: 0 };
  const run = deps.setupShell ?? runShell;
  let r;
  try {
    r = run(repo.setupCmd, wtPath, repo.setupTimeoutMs, setupEnvFor(repo));
  } catch (e) {
    return { ran: true, ok: false, detail: `setup runner threw: ${e instanceof Error ? e.message : String(e)}`, ms: 0 };
  }
  if (r.timedOut || r.code !== 0) {
    const tail = r.tail.trim().slice(-600).replace(/\s+/g, " ");
    return { ran: true, ok: false, ms: r.ms, detail: `environment setup \`${repo.setupCmd}\` ${r.timedOut ? `timed out after ${repo.setupTimeoutMs}ms` : `failed (exit ${r.code})`}: ${tail}` };
  }
  const made = INSTALL_DIRS.filter((d) => fs.existsSync(path.join(wtPath, d)));
  if (made.length > 0) addExcludes(wtPath, made);
  return { ran: true, ok: true, detail: "", ms: r.ms };
}
