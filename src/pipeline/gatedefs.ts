import { defineGate, type BaselineStatus, type GateDef } from "../gates/defs.ts";
import { renderTestCmd } from "../eval/testcmd.ts";
import type { RepoConfig } from "../schemas/index.ts";

/** Command that runs exactly `files` (testTargeted template), or the whole suite when the runner cannot take file args. undefined = no test command. */
export function acceptanceCmd(repo: RepoConfig, files: string[]): string | undefined {
  const t = repo.commands.testTargeted;
  if (t && t.includes("{files}")) return renderTestCmd(t, files);
  return repo.commands.test?.cmd ?? t;
}

/** Baseline status per gate name, from onboarding. Unknown = "not_run" (a failure then counts against the candidate). */
export function baselineFor(repo: RepoConfig): Record<string, BaselineStatus> {
  const out: Record<string, BaselineStatus> = {};
  for (const n of ["build", "typecheck", "lint", "test"] as const) {
    const c = repo.commands[n];
    if (c) out[n] = c.baseline;
  }
  return out;
}

function commandGates(repo: RepoConfig, phase: GateDef["phase"], names: Array<"build" | "typecheck" | "lint" | "test">): GateDef[] {
  const out: GateDef[] = [];
  for (const n of names) {
    const c = repo.commands[n];
    if (c) out.push(defineGate({ name: n, kind: "command", cmd: c.cmd, phase, timeoutMs: c.timeoutMs, required: true }));
  }
  return out;
}

/**
 * Per-candidate (task phase) gates: build, typecheck, lint (when the repo has them), scope + diff_size (always),
 * and `acceptance` as an OPTIONAL gate (it only affects ranking: later tasks may still be needed to turn it green).
 */
export function taskGateDefs(repo: RepoConfig, acceptance?: { cmd: string }): GateDef[] {
  const defs = [...commandGates(repo, "task", ["build", "typecheck", "lint"])];
  defs.push(defineGate({ name: "scope", kind: "scope", phase: "task", required: true }));
  defs.push(defineGate({ name: "diff_size", kind: "diff_size", phase: "task", required: true }));
  if (acceptance) defs.push(defineGate({ name: "acceptance", kind: "command", cmd: acceptance.cmd, phase: "task", required: false, timeoutMs: repo.commands.test?.timeoutMs ?? 300_000 }));
  return defs;
}

/**
 * Integration / delivery gates: build, typecheck, lint, the FULL suite (`test`) and the acceptance tests, all required.
 * `test` keeps its baseline so a suite that was already red on base does not blame the candidate, but the acceptance
 * gate has no baseline (it was red on base by construction and must now be green).
 */
export function integrationGateDefs(repo: RepoConfig, acceptance?: { cmd: string }, phase: "integration" | "delivery" = "integration"): GateDef[] {
  const defs = [...commandGates(repo, phase, ["build", "typecheck", "lint", "test"])];
  if (acceptance) defs.push(defineGate({ name: "acceptance", kind: "command", cmd: acceptance.cmd, phase, required: true, timeoutMs: repo.commands.test?.timeoutMs ?? 300_000 }));
  return defs;
}
