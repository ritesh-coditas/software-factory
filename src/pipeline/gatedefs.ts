import { defineGate, type BaselineStatus, type GateDef } from "../gates/defs.ts";
import { renderTestCmd } from "../eval/testcmd.ts";
import { parseDiagnostics } from "../gates/diagnostics.ts";
import type { RepoConfig } from "../schemas/index.ts";
import { catalogFor, componentNames } from "../uikit/catalog.ts";
import type { PipelineDeps } from "./types.ts";

/** Artifact: status of build/typecheck/lint on the untouched base of a work order (measured once, when onboarding did not). */
export const BASE_GATES_ARTIFACT = "base_gates";

export interface BaseGates {
  baseSha: string;
  results: Record<string, { status: "pass" | "fail" | "timeout"; tail: string; diagnostics?: string[] }>;
}

export type StaticGateName = "build" | "typecheck" | "lint";

/**
 * Status of the static gates on the clean base tree at `cwd` (which must be exactly `baseSha`, nothing added). Measured
 * once per base and cached; commands whose onboarding baseline is already known are not re-run. Never throws.
 * Without this, a repo onboarded without --baseline blames every pre-existing typecheck/lint error on the candidate.
 */
export async function baseGateStatus(deps: Pick<PipelineDeps, "store" | "shell" | "log">, woId: string, repo: RepoConfig, cwd: string, baseSha: string, names: readonly StaticGateName[] = ["build", "typecheck", "lint"]): Promise<BaseGates> {
  const stored = deps.store.getArtifact<BaseGates>(woId, BASE_GATES_ARTIFACT)?.body;
  const out: BaseGates = stored && stored.baseSha === baseSha ? { baseSha, results: { ...stored.results } } : { baseSha, results: {} };
  let changed = !stored || stored.baseSha !== baseSha;
  for (const n of names) {
    const c = repo.commands[n];
    if (!c || out.results[n]) continue;
    // A known-green baseline needs nothing more; a red one is re-measured here to learn WHICH diagnostics pre-exist.
    if (c.baseline === "pass" || c.baseline === "timeout") {
      out.results[n] = { status: c.baseline, tail: c.baselineTail ?? "" };
      changed = true;
      continue;
    }
    try {
      const r = await deps.shell(c.cmd, cwd, c.timeoutMs);
      const status = r.timedOut ? "timeout" : r.code === 0 ? "pass" : "fail";
      out.results[n] = { status, tail: r.tail.slice(-3000), ...(status === "fail" ? { diagnostics: parseDiagnostics(r.out ?? r.tail, cwd) } : {}) };
    } catch (e) {
      out.results[n] = { status: "fail", tail: `runner threw: ${(e as Error).message}` };
    }
    deps.log(`base gates ${woId}: ${n} is ${out.results[n]!.status} on base ${baseSha.slice(0, 8)}`);
    changed = true;
  }
  if (changed) deps.store.putArtifact(woId, BASE_GATES_ARTIFACT, out);
  return out;
}

/** Per gate name: diagnostics measured on the base (only gates that were red there and printed parseable diagnostics). */
export function baseDiagnosticsFor(base?: BaseGates): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [n, r] of Object.entries(base?.results ?? {})) if (r.diagnostics && r.diagnostics.length > 0) out[n] = r.diagnostics;
  return out;
}

export function loadBaseGates(deps: Pick<PipelineDeps, "store">, woId: string): BaseGates | undefined {
  return deps.store.getArtifact<BaseGates>(woId, BASE_GATES_ARTIFACT)?.body;
}

/** Command that runs exactly `files` (testTargeted template), or the whole suite when the runner cannot take file args. undefined = no test command. */
export function acceptanceCmd(repo: RepoConfig, files: string[]): string | undefined {
  const t = repo.commands.testTargeted;
  if (t && t.includes("{files}")) return renderTestCmd(t, files);
  return repo.commands.test?.cmd ?? t;
}

/**
 * Baseline status per gate name: onboarding's, else what the work order measured on its base (`base_gates`).
 * Unknown = "not_run" (a failure then counts against the candidate).
 */
export function baselineFor(repo: RepoConfig, base?: BaseGates): Record<string, BaselineStatus> {
  const out: Record<string, BaselineStatus> = {};
  for (const n of ["build", "typecheck", "lint", "test"] as const) {
    const c = repo.commands[n];
    if (!c) continue;
    out[n] = c.baseline === "not_run" && base?.results[n] ? base.results[n]!.status : c.baseline;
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

/** The `ui_kit` gate for repos with a UI kit (strict = required, warn = ranking only, off/absent = none). */
function uiKitGates(repo: RepoConfig, phase: GateDef["phase"]): GateDef[] {
  if (!repo.uiKit || repo.uiKit.enforce === "off") return [];
  return [defineGate({ name: "ui_kit", kind: "ui_kit", phase, required: repo.uiKit.enforce === "strict" })];
}

/** GateContext part the `ui_kit` gate needs: the package and what it exports (read from the environment at `root`). */
export function uiKitGateCtx(repo: RepoConfig, root: string): { uiKit?: { package: string; components: string[] } } {
  if (!repo.uiKit || repo.uiKit.enforce === "off") return {};
  return { uiKit: { package: repo.uiKit.package, components: componentNames(catalogFor(root, repo.uiKit.package)) } };
}

/**
 * Per-candidate (task phase) gates: build, typecheck, lint (when the repo has them), scope + diff_size (always),
 * and `acceptance` as an OPTIONAL gate (it only affects ranking: later tasks may still be needed to turn it green).
 */
export function taskGateDefs(repo: RepoConfig, acceptance?: { cmd: string }): GateDef[] {
  const defs = [...commandGates(repo, "task", ["build", "typecheck", "lint"])];
  defs.push(...uiKitGates(repo, "task"));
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
  const defs = [...commandGates(repo, phase, ["build", "typecheck", "lint", "test"]), ...uiKitGates(repo, phase)];
  if (acceptance) defs.push(defineGate({ name: "acceptance", kind: "command", cmd: acceptance.cmd, phase, required: true, timeoutMs: repo.commands.test?.timeoutMs ?? 300_000 }));
  return defs;
}
