import type { ShellResult } from "../../eval/gitutil.ts";
import type { DepEnv } from "../../schemas/index.ts";

/** A host tool a stack needs (reported by the toolchain preflight instead of failing mid-run). */
export interface ToolSpec {
  /** Display name, e.g. `python`, `node`, `pnpm`. */
  name: string;
  /** Command that exits 0 and prints the version when the tool is present, e.g. `python --version`. */
  check: string;
  /** What to tell the human when it is missing, e.g. "install Python 3.10+ and make sure `python` is on PATH". */
  hint: string;
}

/** Command runner used for installs; same shape as `runShell` plus the per-repo env. */
export type EnvRunner = (cmd: string, cwd: string, timeoutMs: number, env?: Record<string, string>) => ShellResult | Promise<ShellResult>;

export interface EnvPrepareArgs {
  repoId: string;
  /** The factory data dir. A provider may write ONLY below `<dataDir>/repos/<repoId>/` and `<dataDir>/cache/`. */
  dataDir: string;
  /** Checkout of the repo (or of the package) at the onboarded sha: committed files only, history-free. Install from here. */
  dir: string;
  /** Directory of `dir` relative to the repo root, forward slashes; "" for the repo root. Used to name link targets and venv dirs. */
  relDir: string;
  /** Detected stack id, e.g. `node/vitest`, `python/pytest`. */
  stack: string;
  packageManager?: string;
  /** Install command detected by onboarding (the provider may refine it, e.g. run it through the venv python). */
  setupCmd?: string;
  timeoutMs: number;
  run: EnvRunner;
}

/**
 * Prepares a per-repo dependency environment on the host. Hard rules (checked by tests with before/after listings):
 * - never install into a global toolchain (global site-packages, global npm prefix, user-level caches);
 * - write only under `<dataDir>/repos/<repoId>/` and `<dataDir>/cache/` (point pip/npm caches there through env vars);
 * - never throw for an install failure: return a `DepEnv` whose `notes` explain it and whose `links`/`vars` are empty.
 */
export interface EnvProvider {
  /** True when this provider handles the stack id (e.g. `node` and `node/vitest` for the node provider). */
  handles(stack: string): boolean;
  /** Host tools the stack needs, for the preflight. */
  tools(args: { stack: string; packageManager?: string }): ToolSpec[];
  prepare(args: EnvPrepareArgs): Promise<DepEnv>;
}
