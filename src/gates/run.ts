import { runShell } from "../eval/gitutil.ts";
import type { GateResult } from "../schemas/index.ts";
import { type BaselineStatus, type GateDef, type ShellRunner, isBlockingFailure } from "./defs.ts";
import { type DiffInfo, type DiffLimits, type DiffStat, DEFAULT_DIFF_LIMITS, checkDiffSize, gitDiffStat } from "./diffSize.ts";
import { checkRedOnBase } from "./red.ts";
import { checkScope } from "./scopeGate.ts";
import { checkUiKit } from "./uikit.ts";
import { describeDiagnostic, newDiagnostics, parseDiagnostics } from "./diagnostics.ts";

export const OUTPUT_TAIL_MAX = 8000;

/**
 * `s` bounded to `max` chars: the head (where tsc and most runners print the FIRST errors) and the tail (summaries, the
 * failing assertion) with a truncation marker between. Tail-only lost the first errors (several run attempts stored
 * nothing but "exit code 1").
 */
export function boundTail(s: string, max = OUTPUT_TAIL_MAX): string {
  if (s.length <= max) return s;
  const marker = "\n...(truncated)...\n";
  const head = Math.floor((max - marker.length) * 0.4);
  return s.slice(0, head) + marker + s.slice(s.length - (max - marker.length - head));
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
  /** ui_kit gate: the UI kit package and the component names it exports (see src/uikit/catalog.ts). */
  uiKit?: { package: string; components?: readonly string[] };
}

export interface RunGatesOptions {
  defs: readonly GateDef[];
  cwd: string;
  /** Per gate name: status of the same command on the untouched base (from onboarding). */
  baseline?: Record<string, BaselineStatus>;
  /**
   * Per gate name: the diagnostics the command printed on the untouched base (see diagnostics.ts). When a gate was
   * already red on base, the candidate is judged by the diagnostics it ADDED instead of being excused wholesale.
   */
  baseDiagnostics?: Record<string, string[]>;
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
    case "ui_kit": {
      if (!ctx.uiKit || !ctx.baseRef) return fin({ status: "error", detail: "ui_kit gate needs ctx.uiKit and ctx.baseRef" });
      const r = checkUiKit({ cwd: opts.cwd, baseRef: ctx.baseRef, pkg: ctx.uiKit.package, components: ctx.uiKit.components });
      return fin({ status: r.ok ? "pass" : "fail", detail: r.ok ? undefined : `${r.violations.length} UI-kit violation(s) in added code (fix every one; wrap in your own element, use a Sunset variant/prop, or submit_result blocked with "uiGap:")`, outputTail: r.ok ? undefined : boundTail(r.detail) });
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
      return markBaseline(def, opts, fin({ ...common, status: "fail", detail: `exit code ${res.code}` }), res.out ?? res.tail);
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
function markBaseline(def: GateDef, opts: RunGatesOptions, r: GateResult, output?: string): GateResult {
  const b = opts.baseline?.[def.name];
  if (!b || !BROKEN.has(b)) return r;
  const base = opts.baseDiagnostics?.[def.name];
  const now = output !== undefined && base && base.length > 0 ? parseDiagnostics(output, opts.cwd) : [];
  if (r.status === "fail" && base && base.length > 0 && now.length > 0) {
    const added = newDiagnostics(now, base);
    if (added.length > 0) {
      // Red on base too, but the candidate ADDED errors: blame exactly those, and show them first.
      const list = added.slice(0, 30).map(describeDiagnostic).join("\n");
      return { ...r, detail: `${added.length} new diagnostic(s) not present on base (${base.length} pre-existing ones ignored)`, outputTail: boundTail(`new diagnostics:\n${list}\n\n${r.outputTail ?? ""}`) };
    }
    return { ...r, baselineBroken: true, detail: `no new diagnostics: all ${now.length} were already present on base (pre-existing, not blamed on the candidate)` };
  }
  return { ...r, baselineBroken: true, detail: `${r.detail ?? ""} (already ${b} on base: pre-existing, not blamed on the candidate)`.trim() };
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
