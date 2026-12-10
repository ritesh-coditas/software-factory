import path from "node:path";
import { runShell } from "../eval/gitutil.ts";
import type { GateResult } from "../schemas/index.ts";
import { type BaselineStatus, type GateDef, type ShellRunner, isBlockingFailure } from "./defs.ts";
import { extractFailedTests, matchesFlaky } from "../onboard/flaky.ts";
import { isInsideDir } from "./packages.ts";
import { type DiffInfo, type DiffLimits, type DiffStat, DEFAULT_DIFF_LIMITS, checkDiffSize, gitDiffStat } from "./diffSize.ts";
import { checkRedOnBase } from "./red.ts";
import { checkScope } from "./scopeGate.ts";

export const OUTPUT_TAIL_MAX = 2048;

/** Last `max` chars of `s`, with a truncation marker, never longer than `max`. */
export function boundTail(s: string, max = OUTPUT_TAIL_MAX): string {
  if (s.length <= max) return s;
  const marker = "...(truncated)\n";
  return marker + s.slice(s.length - (max - marker.length));
}

/** Inputs for the pure gate kinds. Missing inputs for a gate that needs them => that gate is status "error". */
export interface GateContext {
  /** Touched paths (renames: both). If absent and `baseRef` is set, collected via git in `cwd`. */
  changedPaths?: string[];
  /** Task.filesWhitelist */
  whitelist?: string[];
  protectedGlobs?: string[];
  acceptanceTests?: string[];
  /** Diff stat. If absent and `baseRef` is set, collected via git in `cwd`. */
  diff?: DiffStat;
  limits?: DiffLimits;
  baseRef?: string;
  /**
   * Quarantined flaky test ids (from onboarding's repeated baseline), applied to every command gate. A command gate that fails now
   * with ONLY quarantined tests failing is not blamed on the candidate (reported with `baselineBroken: true` + an explanation).
   */
  flakyTests?: string[];
  /** Same, per gate name (e.g. `test@packages/a` -> its own flaky list). Merged with `flakyTests`. */
  flakyByGate?: Record<string, string[]>;
}

export interface RunGatesOptions {
  defs: readonly GateDef[];
  cwd: string;
  /** Per gate name: status of the same command on the untouched base (from onboarding). */
  baseline?: Record<string, BaselineStatus>;
  run?: ShellRunner;
  ctx?: GateContext;
  /** Stop after the first blocking (required, not baselineBroken) failure; remaining gates are "skipped". */
  failFast?: boolean;
  /** Only run gates of this phase. */
  phase?: GateDef["phase"];
}

const BROKEN = new Set<BaselineStatus>(["fail", "timeout"]);

function base(def: GateDef): Pick<GateResult, "name" | "required"> {
  return { name: def.name, required: def.required };
}

/** Directory a command gate runs in: `opts.cwd`, or `opts.cwd/def.cwd` for a package-scoped gate. undefined = the def's cwd escapes the worktree. */
function gateCwd(def: GateDef, opts: RunGatesOptions): string | undefined {
  if (!def.cwd) return opts.cwd;
  return isInsideDir(def.cwd) ? path.join(opts.cwd, def.cwd) : undefined;
}

async function runOne(def: GateDef, opts: RunGatesOptions, diffCache: { v?: DiffInfo }): Promise<GateResult> {
  const t0 = Date.now();
  const ctx = opts.ctx ?? {};
  const fin = (r: Omit<GateResult, "name" | "required" | "durationMs"> & { durationMs?: number }): GateResult => ({ ...base(def), durationMs: r.durationMs ?? Date.now() - t0, ...r });
  const gitDiff = (): DiffInfo => (diffCache.v ??= gitDiffStat(opts.cwd, ctx.baseRef!));

  switch (def.kind) {
    case "scope": {
      const changed = ctx.changedPaths ?? (ctx.baseRef ? gitDiff().paths : undefined);
      if (!changed || !ctx.whitelist) return fin({ status: "error", detail: "scope gate needs ctx.whitelist and ctx.changedPaths (or ctx.baseRef)" });
      const r = checkScope({ changed, whitelist: ctx.whitelist, protectedGlobs: ctx.protectedGlobs, acceptanceTests: ctx.acceptanceTests });
      return fin({ status: r.ok ? "pass" : "fail", detail: r.ok ? undefined : r.detail });
    }
    case "diff_size": {
      const stat = ctx.diff ?? (ctx.baseRef ? gitDiff() : undefined);
      if (!stat) return fin({ status: "error", detail: "diff_size gate needs ctx.diff (or ctx.baseRef)" });
      const r = checkDiffSize(stat, ctx.limits ?? DEFAULT_DIFF_LIMITS);
      return fin({ status: r.ok ? "pass" : "fail", detail: r.ok ? undefined : r.detail });
    }
    case "red_on_base": {
      if (!def.cmd) return fin({ status: "error", detail: "red_on_base gate has no cmd" });
      const dir = gateCwd(def, opts);
      if (!dir) return fin({ status: "error", detail: `gate cwd "${def.cwd}" escapes the worktree` });
      const r = await checkRedOnBase({ run: opts.run, cmd: def.cmd, cwd: dir, timeoutMs: def.timeoutMs });
      return fin({ status: r.ok ? "pass" : "fail", exitCode: r.exitCode, outputTail: boundTail(r.outputTail), detail: r.detail });
    }
    case "command": {
      if (!def.cmd) return fin({ status: "error", detail: "command gate has no cmd" });
      const dir = gateCwd(def, opts);
      if (!dir) return fin({ status: "error", detail: `gate cwd "${def.cwd}" escapes the worktree` });
      const run = opts.run ?? runShell;
      let res;
      try {
        res = await run(def.cmd, dir, def.timeoutMs);
      } catch (e) {
        return markBaseline(def, opts, fin({ status: "error", exitCode: null, detail: `runner threw: ${(e as Error).message}` }));
      }
      const common = { exitCode: res.timedOut ? null : res.code, outputTail: boundTail(res.tail), durationMs: res.ms };
      if (res.timedOut) return markBaseline(def, opts, fin({ ...common, status: "error", detail: `timed out after ${def.timeoutMs}ms` }));
      if (res.code === 0) return fin({ ...common, status: "pass" });
      if (res.code === null) return markBaseline(def, opts, fin({ ...common, status: "error", detail: "terminated without an exit code (signal / killed)" }));
      return markBaseline(def, opts, flakyExclusion(def, ctx, res.tail, fin({ ...common, status: "fail", detail: `exit code ${res.code}` })));
    }
    default:
      return fin({ status: "error", detail: `unsupported gate kind "${String(def.kind)}"` });
  }
}

/**
 * Flaky quarantine ("blame exclusion"). A command gate that fails now has its failing test ids parsed from the output tail and compared
 * with the quarantined flaky tests for this gate:
 *  - every failing test is quarantined      -> flagged `baselineBroken: true` ("only quarantined flaky tests failed; not blamed"): the
 *    existing ranking / isBlockingFailure already treat that as non-blaming;
 *  - some are quarantined, some are not     -> stays a normal failure (a regression); the detail lists both groups;
 *  - nothing parseable, no flaky list, or the output tail may be truncated -> untouched (unknown is never excused).
 */
function flakyExclusion(def: GateDef, ctx: GateContext, tail: string, r: GateResult): GateResult {
  const flaky = [...(ctx.flakyByGate?.[def.name] ?? []), ...(ctx.flakyTests ?? [])];
  if (flaky.length === 0) return r;
  const failing = extractFailedTests(tail);
  if (failing.length === 0) return r;
  const quarantined = failing.filter((t) => matchesFlaky(t, flaky));
  if (quarantined.length === 0) return r;
  const fresh = failing.filter((t) => !quarantined.includes(t));
  const list = (xs: string[]) => xs.slice(0, 8).join(", ") + (xs.length > 8 ? `, +${xs.length - 8} more` : "");
  if (fresh.length > 0) return { ...r, detail: `${r.detail ?? ""}; failing tests: ${list(fresh)} (not known flaky: regression); ${list(quarantined)} (quarantined flaky)`.replace(/^; /, "") };
  // The tail holds only the last ~6000 chars: with a full-size tail, earlier failures may have been cut off, so do not excuse the gate.
  if (tail.length >= 5900) return { ...r, detail: `${r.detail ?? ""}; parsed failures are all quarantined flaky tests (${list(quarantined)}) but the output was truncated, so earlier failures cannot be ruled out`.replace(/^; /, "") };
  return { ...r, baselineBroken: true, detail: `${r.detail ?? ""}; only quarantined flaky tests failed (${list(quarantined)}); not blamed on the candidate`.replace(/^; /, "") };
}

/**
 * Baseline semantics: a command gate that fails/errors NOW while it was already "fail"/"timeout" on the
 * untouched base is flagged `baselineBroken: true` (status stays fail/error: we report honestly). Such a result
 * is excluded from required-gate disqualification (`isBlockingFailure`, ranking, failFast) because the
 * candidate did not cause it. A gate that was "pass" (or "not_run"/unknown) on the base and fails now is NOT
 * flagged: that is a regression and a hard fail for the candidate.
 */
function markBaseline(def: GateDef, opts: RunGatesOptions, r: GateResult): GateResult {
  const b = opts.baseline?.[def.name];
  if (b && BROKEN.has(b)) return { ...r, baselineBroken: true, detail: `${r.detail ?? ""} (already ${b} on base: pre-existing, not blamed on the candidate)`.trim() };
  return r;
}

/** Run gates sequentially, in order. Never throws: every failure mode becomes a GateResult. */
export async function runGates(opts: RunGatesOptions): Promise<GateResult[]> {
  const results: GateResult[] = [];
  const diffCache: { v?: DiffInfo } = {};
  let stoppedBy: string | undefined;
  for (const def of opts.defs) {
    if (opts.phase && def.phase !== opts.phase) continue;
    if (stoppedBy) {
      results.push({ ...base(def), status: "skipped", durationMs: 0, detail: `skipped: failFast after required gate "${stoppedBy}" failed` });
      continue;
    }
    let r: GateResult;
    try {
      r = await runOne(def, opts, diffCache);
    } catch (e) {
      r = { ...base(def), status: "error", durationMs: 0, detail: `gate crashed: ${(e as Error).message}` };
    }
    results.push(r);
    if (opts.failFast && isBlockingFailure(r)) stoppedBy = def.name;
  }
  return results;
}
