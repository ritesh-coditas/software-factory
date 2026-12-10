import { runShell } from "../eval/gitutil.ts";
import type { GateResult } from "../schemas/index.ts";
import { type BaselineStatus, type GateDef, type ShellRunner, isBlockingFailure } from "./defs.ts";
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
      const r = await checkRedOnBase({ run: opts.run, cmd: def.cmd, cwd: opts.cwd, timeoutMs: def.timeoutMs });
      return fin({ status: r.ok ? "pass" : "fail", exitCode: r.exitCode, outputTail: boundTail(r.outputTail), detail: r.detail });
    }
    case "command": {
      if (!def.cmd) return fin({ status: "error", detail: "command gate has no cmd" });
      const run = opts.run ?? runShell;
      let res;
      try {
        res = await run(def.cmd, opts.cwd, def.timeoutMs);
      } catch (e) {
        return markBaseline(def, opts, fin({ status: "error", exitCode: null, detail: `runner threw: ${(e as Error).message}` }));
      }
      const common = { exitCode: res.timedOut ? null : res.code, outputTail: boundTail(res.tail), durationMs: res.ms };
      if (res.timedOut) return markBaseline(def, opts, fin({ ...common, status: "error", detail: `timed out after ${def.timeoutMs}ms` }));
      if (res.code === 0) return fin({ ...common, status: "pass" });
      if (res.code === null) return markBaseline(def, opts, fin({ ...common, status: "error", detail: "terminated without an exit code (signal / killed)" }));
      return markBaseline(def, opts, fin({ ...common, status: "fail", detail: `exit code ${res.code}` }));
    }
    default:
      return fin({ status: "error", detail: `unsupported gate kind "${String(def.kind)}"` });
  }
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
