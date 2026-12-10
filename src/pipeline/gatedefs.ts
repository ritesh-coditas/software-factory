import { defineGate, type BaselineStatus, type GateDef } from "../gates/defs.ts";
import { packageGateName, relativeToPackage, touchedPackages } from "../gates/packages.ts";
import { renderTestCmd } from "../eval/testcmd.ts";
import type { PackageCfg, RepoConfig } from "../schemas/index.ts";

type CmdName = "build" | "typecheck" | "lint" | "test";
const DEFAULT_TIMEOUT = 300_000;

/** Command that runs exactly `files` (testTargeted template), or the whole suite when the runner cannot take file args. undefined = no test command. */
export function acceptanceCmd(repo: RepoConfig, files: string[]): string | undefined {
  const t = repo.commands.testTargeted;
  if (t && t.includes("{files}")) return renderTestCmd(t, files);
  return repo.commands.test?.cmd ?? t;
}

/** A command to run the acceptance tests and the directory (relative to the worktree) to run it in. */
export interface AcceptanceRun {
  cmd: string;
  /** Package directory relative to the worktree; absent = the worktree root. */
  cwd?: string;
}
export interface AcceptancePlan extends AcceptanceRun {
  /** Further runs when the acceptance files span several packages (each needs its own cwd). Empty/absent in the common case. */
  extra?: AcceptanceRun[];
}

/**
 * Package-aware `acceptanceCmd`. A test file inside a monorepo package is run with that PACKAGE's `testTargeted` template, with file
 * paths relative to the package dir, and `cwd` = the package root; files outside every package use the repo-level command (no cwd).
 * A repo without packages gets exactly `{ cmd: acceptanceCmd(repo, files) }`. Files spanning several packages give one run per package
 * (`cmd`/`cwd` = the first, the rest in `extra`). undefined = no test command for (some of) the files.
 */
export function acceptanceCmdFor(repo: RepoConfig, files: string[]): AcceptancePlan | undefined {
  const pkgs = repo.packages ?? [];
  if (pkgs.length === 0) {
    const cmd = acceptanceCmd(repo, files);
    return cmd === undefined ? undefined : { cmd };
  }
  const byRoot = new Map<string, string[]>();
  for (const f of files) {
    const [root] = touchedPackages([f], pkgs);
    byRoot.set(root ?? "", [...(byRoot.get(root ?? "") ?? []), f]);
  }
  const runs: AcceptanceRun[] = [];
  for (const [root, fs] of byRoot) {
    if (root === "") {
      const cmd = acceptanceCmd(repo, fs);
      if (cmd === undefined) return undefined;
      runs.push({ cmd });
      continue;
    }
    const pkg = pkgs.find((p) => p.root === root)!;
    const rel = fs.map((f) => relativeToPackage(f, pkg) ?? f);
    const t = pkg.commands.testTargeted;
    const cmd = t && t.includes("{files}") ? renderTestCmd(t, rel) : (pkg.commands.test?.cmd ?? t);
    if (cmd === undefined) return undefined;
    runs.push({ cmd, cwd: root });
  }
  const [first, ...rest] = runs;
  if (!first) return undefined;
  return { ...first, ...(rest.length > 0 ? { extra: rest } : {}) };
}

/** Timeout for the acceptance run: the test command's timeout of the package (or repo). */
function acceptanceTimeout(repo: RepoConfig, cwd?: string): number {
  const pkg = cwd ? repo.packages?.find((p) => p.root === cwd) : undefined;
  return pkg?.commands.test?.timeoutMs ?? repo.commands.test?.timeoutMs ?? DEFAULT_TIMEOUT;
}

/** Baseline status per gate name, from onboarding (package gates are named `<cmd>@<package root>`). Unknown = "not_run" (a failure then counts against the candidate). */
export function baselineFor(repo: RepoConfig): Record<string, BaselineStatus> {
  const out: Record<string, BaselineStatus> = {};
  for (const n of ["build", "typecheck", "lint", "test"] as const) {
    const c = repo.commands[n];
    if (c) out[n] = c.baseline;
  }
  for (const p of repo.packages ?? []) {
    for (const n of ["build", "typecheck", "lint", "test"] as const) {
      const c = p.commands[n];
      if (c) out[packageGateName(n, p.root)] = c.baseline;
    }
  }
  return out;
}

/** Quarantined flaky test ids per gate name (`test`, `test@packages/a`), for `GateContext.flakyByGate`. Only gates that have some are listed. */
export function flakyFor(repo: RepoConfig): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const f = repo.commands.test?.flaky;
  if (f && f.length > 0) out.test = [...f];
  for (const p of repo.packages ?? []) {
    const pf = p.commands.test?.flaky;
    if (pf && pf.length > 0) out[packageGateName("test", p.root)] = [...pf];
  }
  return out;
}

function commandGates(repo: RepoConfig, phase: GateDef["phase"], names: CmdName[]): GateDef[] {
  const out: GateDef[] = [];
  for (const n of names) {
    const c = repo.commands[n];
    if (c) out.push(defineGate({ name: n, kind: "command", cmd: c.cmd, phase, timeoutMs: c.timeoutMs, required: true }));
  }
  return out;
}

function packageGates(pkg: PackageCfg, phase: GateDef["phase"], names: CmdName[]): GateDef[] {
  const out: GateDef[] = [];
  for (const n of names) {
    const c = pkg.commands[n];
    if (c) out.push(defineGate({ name: packageGateName(n, pkg.root), kind: "command", cmd: c.cmd, cwd: pkg.root, phase, timeoutMs: c.timeoutMs, required: true }));
  }
  return out;
}

function acceptanceGates(repo: RepoConfig, acceptance: AcceptancePlan, phase: GateDef["phase"], required: boolean): GateDef[] {
  const runs: AcceptanceRun[] = [{ cmd: acceptance.cmd, cwd: acceptance.cwd }, ...(acceptance.extra ?? [])];
  return runs.map((r, i) =>
    defineGate({ name: i === 0 ? "acceptance" : `acceptance@${r.cwd ?? "."}`, kind: "command", cmd: r.cmd, ...(r.cwd ? { cwd: r.cwd } : {}), phase, required, timeoutMs: acceptanceTimeout(repo, r.cwd) }),
  );
}

/** Packages a phase has to cover: all of them when the change is unknown, else the touched ones. `repoLevel` = some path is outside every package. */
function scope(repo: RepoConfig, changedPaths: string[] | undefined): { pkgs: PackageCfg[]; repoLevel: boolean } {
  const all = repo.packages ?? [];
  if (all.length === 0 || changedPaths === undefined) return { pkgs: all, repoLevel: true };
  const touched = touchedPackages(changedPaths, all);
  return { pkgs: all.filter((p) => touched.includes(p.root)), repoLevel: touched.includes("") };
}

/**
 * Per-candidate (task phase) gates: build, typecheck, lint (when the repo has them), scope + diff_size (always),
 * and `acceptance` as an OPTIONAL gate (it only affects ranking: later tasks may still be needed to turn it green).
 *
 * Monorepos (`repo.packages` non-empty): with `changedPaths` (touched paths, renames: both) each TOUCHED package's build/typecheck/lint
 * run in that package's directory, named `typecheck@packages/api`; the repo-level commands run only when some path is outside every
 * package. Without `changedPaths` every package is covered. A repo without packages behaves exactly as before.
 */
export function taskGateDefs(repo: RepoConfig, acceptance?: AcceptancePlan, changedPaths?: string[]): GateDef[] {
  const { pkgs, repoLevel } = scope(repo, changedPaths);
  const names: CmdName[] = ["build", "typecheck", "lint"];
  const defs = [...(repoLevel ? commandGates(repo, "task", names) : []), ...pkgs.flatMap((p) => packageGates(p, "task", names))];
  defs.push(defineGate({ name: "scope", kind: "scope", phase: "task", required: true }));
  defs.push(defineGate({ name: "diff_size", kind: "diff_size", phase: "task", required: true }));
  if (acceptance) defs.push(...acceptanceGates(repo, acceptance, "task", false));
  return defs;
}

/**
 * Integration / delivery gates: build, typecheck, lint, the FULL suite (`test`) and the acceptance tests, all required.
 * `test` keeps its baseline so a suite that was already red on base does not blame the candidate, but the acceptance
 * gate has no baseline (it was red on base by construction and must now be green).
 *
 * Monorepos: the repo-level commands (if any) always run, plus build/typecheck/lint/test of every package touched by `changedPaths`
 * (all packages when omitted), each in its package directory and named `<cmd>@<root>`.
 */
export function integrationGateDefs(repo: RepoConfig, acceptance?: AcceptancePlan, phase: "integration" | "delivery" = "integration", changedPaths?: string[]): GateDef[] {
  const { pkgs } = scope(repo, changedPaths);
  const names: CmdName[] = ["build", "typecheck", "lint", "test"];
  const defs = [...commandGates(repo, phase, names), ...pkgs.flatMap((p) => packageGates(p, phase, names))];
  if (acceptance) defs.push(...acceptanceGates(repo, acceptance, phase, true));
  return defs;
}
