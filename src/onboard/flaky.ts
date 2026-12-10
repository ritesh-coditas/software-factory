import type { EnvRunner } from "./env/types.ts";

/**
 * Flaky detection + quarantine support.
 *  - `extractFailedTests`: failing test ids from the output tail of node:test, vitest, jest, pytest, unittest, go, cargo.
 *  - `analyseRepeatedRuns`: classify N runs of the same command on the untouched base.
 *  - `runBaselineRepeated`: run the command N times through an injected runner and analyse.
 *  - `matchesFlaky`: used by the gates to decide whether a failing test is quarantined.
 *
 * Formats verified against REAL captured output (test/fixtures/flaky/*.txt): vitest 5, node:test (spec + TAP),
 * pytest 8, unittest (py 3.11). jest / go / cargo are written from the documented formats, NOT captured.
 */

export const WHOLE_SUITE = "<whole suite>";

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const MAX_IDS = 200;

function clean(s: string): string {
  return s.replace(ANSI, "").replace(/\r/g, "");
}

/** `name (12.3ms)` / `name 32ms` -> `name` */
function stripTiming(s: string): string {
  return s
    .replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)\s*$/, "")
    .replace(/\s+\d+(?:\.\d+)?\s*m?s\s*$/, "")
    .trim();
}

/* ---------------------------- node:test ---------------------------- */

function nodeTap(lines: string[]): string[] {
  const out: string[] = [];
  let pending: number[] = []; // indents of failing leaves not yet claimed by a parent
  for (const line of lines) {
    const m = /^(\s*)(not ok|ok) \d+(?: - (.*?))?\s*$/.exec(line);
    if (!m) continue;
    const indent = m[1]!.length;
    const claimed = pending.some((x) => x > indent);
    pending = pending.filter((x) => x <= indent);
    if (m[2] !== "not ok") continue;
    const name = (m[3] ?? "").trim();
    if (/\s#\s*(?:SKIP|TODO)\b/i.test(name) || !name) continue;
    if (claimed) continue; // a suite whose failure is already represented by its failing children
    out.push(name.replace(/\s+#\s.*$/, ""));
    pending.push(indent);
  }
  return out;
}

/** node:test spec reporter: the `failing tests:` section lists leaves; else fall back to ✖ lines minus suites. */
function nodeSpec(lines: string[]): string[] {
  const out: string[] = [];
  const idx = lines.findIndex((l) => /^\s*✖ failing tests:\s*$/.test(l));
  if (idx >= 0) {
    for (const l of lines.slice(idx + 1)) {
      const m = /^✖ (.+)$/.exec(l); // column 0 only (the indented ones are error text)
      if (m) out.push(stripTiming(m[1]!));
    }
    if (out.length > 0) return out;
  }
  // No summary section: collect ✖ lines; a line followed by a deeper ✖ line is a suite header printed AFTER its children, so drop
  // lines that are less indented than the failing line right before them.
  let prevIndent = -1;
  for (const l of lines) {
    const m = /^(\s*)✖ (.+)$/.exec(l);
    if (!m) continue;
    if (/^(?:failing tests:)/.test(m[2]!)) continue;
    const indent = m[1]!.length;
    const parent = prevIndent > indent;
    prevIndent = indent;
    if (!parent) out.push(stripTiming(m[2]!));
  }
  return out;
}

/* ---------------------------- vitest / jest ---------------------------- */

function vitest(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = /^\s*FAIL\s{1,}(?!:)(.+?)\s*$/.exec(l);
    if (m && (m[1]!.includes(" > ") || /\.(?:[cm]?[jt]sx?|vue|svelte)/.test(m[1]!))) out.push(m[1]!.replace(/^\|[^|]*\|\s*/, ""));
  }
  if (out.length > 0) return out;
  for (const l of lines) {
    const m = /^\s*(?:×|✗|✕|x)\s+(.+?)\s*$/.exec(l);
    if (m && /\d\s*m?s\s*$/.test(m[1]!)) out.push(stripTiming(m[1]!));
  }
  return out;
}

function jest(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = /^\s*●\s+(.+?)\s*$/.exec(l);
    if (!m) continue;
    const name = m[1]!;
    if (/^Console\b/.test(name)) continue;
    out.push(name);
  }
  return out;
}

/* ---------------------------- pytest / unittest ---------------------------- */

function pytest(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    let m = /^(?:FAILED|ERROR)\s+([^\s[]+(?:\[[^\]]*\])?\S*)/.exec(l);
    // must look like a pytest node id (path::name or a bare .py file for collection errors): unittest prints "FAILED (failures=1)"
    if (m && (m[1]!.includes("::") || /\.py$/.test(m[1]!))) {
      out.push(m[1]!);
      continue;
    }
    m = /^(\S+::\S+)\s+(?:FAILED|ERROR)\b/.exec(l); // -v progress lines
    if (m) out.push(m[1]!);
  }
  return out;
}

function unittest(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = /^(?:FAIL|ERROR): (\S+) \(([^)]+)\)/.exec(l);
    if (!m) continue;
    out.push(m[2]!.endsWith(`.${m[1]}`) ? m[2]! : `${m[2]}.${m[1]}`);
  }
  return out;
}

/* ---------------------------- go / cargo ---------------------------- */

function go(lines: string[]): string[] {
  const names = lines.map((l) => /^\s*--- FAIL: (\S+)/.exec(l)?.[1]).filter((x): x is string => !!x);
  // keep leaves: drop a name that is a strict prefix (`Parent`) of another failing name (`Parent/sub`)
  return names.filter((n) => !names.some((o) => o !== n && o.startsWith(`${n}/`)));
}

function cargo(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = /^test (\S+) \.\.\. FAILED\s*$/.exec(l);
    if (m) out.push(m[1]!);
  }
  return out;
}

/**
 * Failing test identifiers found in a command's output (deduplicated, in first-seen order, capped at 200).
 * Runner-agnostic: every extractor looks for its own distinctive line shape, results are unioned. Returns [] when
 * nothing recognisable is present (callers must treat that as "unknown", never as "no failures").
 */
export function extractFailedTests(output: string): string[] {
  const lines = clean(output).split("\n");
  const found = [...nodeTap(lines), ...nodeSpec(lines), ...vitest(lines), ...jest(lines), ...pytest(lines), ...unittest(lines), ...go(lines), ...cargo(lines)];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of found) {
    const id = raw.replace(/\s+/g, " ").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_IDS) break;
  }
  return out;
}

/* ------------------------------------------------------------------ */

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Does a failing test id (as parsed from output) refer to a quarantined flaky test? Exact (whitespace/case-insensitive) match, or one
 * id is a path-qualified form of the other (`file > suite > name` vs `suite > name`, `file::name` vs `name`).
 */
export function matchesFlaky(failing: string, flaky: readonly string[]): boolean {
  const f = norm(failing);
  for (const q of flaky) {
    const g = norm(q);
    if (!g || g === norm(WHOLE_SUITE)) continue;
    if (f === g) return true;
    for (const sep of [" > ", "::", " › ", " / ", "."]) {
      if (f.endsWith(sep + g) || g.endsWith(sep + f)) return true;
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */

export interface RunSample {
  code: number | null;
  timedOut: boolean;
  tail: string;
}
export type RunOutcome = "pass" | "fail" | "timeout";
export type FlakyVerdict = "stable_pass" | "stable_fail" | "flaky" | "timeout";

export interface RepeatedAnalysis {
  /** Value to record in `CommandCfg.baseline`. */
  baseline: RunOutcome;
  /** Per-run outcomes (`CommandCfg.baselineRuns`). */
  baselineRuns: RunOutcome[];
  /** Tests failing in some but not all runs (`CommandCfg.flaky`); `["<whole suite>"]` when the run flips with no parseable names. */
  flaky: string[];
  /** Tests failing in every run. */
  stableFailing: string[];
  verdict: FlakyVerdict;
}

const outcomeOf = (r: RunSample): RunOutcome => (r.timedOut ? "timeout" : r.code === 0 ? "pass" : "fail");

/**
 * Classify repeated runs of one command on the untouched base.
 *  - all pass                                   -> stable_pass, baseline "pass"
 *  - all time out                               -> timeout, baseline "timeout"
 *  - every run fails with the identical failing set (or no parseable names anywhere) -> stable_fail, baseline "fail"
 *  - anything else (pass/fail flips, differing failing sets) -> flaky; `flaky` = failed in some but not all runs.
 *    baseline is "fail" when something fails every run or the flip has no parseable names (never blame a candidate for it),
 *    "timeout" when any run timed out, else "pass" (the red is fully covered by the quarantine list).
 */
export function analyseRepeatedRuns(runs: readonly RunSample[]): RepeatedAnalysis {
  const outcomes = runs.map(outcomeOf);
  if (runs.length === 0) return { baseline: "fail", baselineRuns: [], flaky: [], stableFailing: [], verdict: "stable_fail" };
  if (outcomes.every((o) => o === "pass")) return { baseline: "pass", baselineRuns: outcomes, flaky: [], stableFailing: [], verdict: "stable_pass" };
  if (outcomes.every((o) => o === "timeout")) return { baseline: "timeout", baselineRuns: outcomes, flaky: [], stableFailing: [], verdict: "timeout" };

  // failing sets per run: undefined = passed, [] with unnamed = failed but nothing parseable
  const sets = runs.map((r, i) => (outcomes[i] === "pass" ? undefined : outcomes[i] === "timeout" ? [] : extractFailedTests(r.tail)));
  const failedRuns = sets.filter((s): s is string[] => s !== undefined);
  const allFailed = failedRuns.length === runs.length;
  const anyTimeout = outcomes.includes("timeout");

  const named = failedRuns.filter((s) => s.length > 0);
  const unnamedFail = failedRuns.some((s) => s.length === 0);
  const union = [...new Set(named.flat())];
  const stableFailing = allFailed && named.length === failedRuns.length ? union.filter((t) => failedRuns.every((s) => s.includes(t))) : [];

  if (allFailed && !anyTimeout) {
    const identical = named.length === 0 || (!unnamedFail && named.every((s) => s.length === named[0]!.length && s.every((t) => named[0]!.includes(t))));
    if (identical) return { baseline: "fail", baselineRuns: outcomes, flaky: [], stableFailing: named[0] ?? [], verdict: "stable_fail" };
  }

  const flaky = union.filter((t) => !stableFailing.includes(t));
  const needsWhole = unnamedFail || anyTimeout;
  if (needsWhole) flaky.push(WHOLE_SUITE);
  const baseline: RunOutcome = anyTimeout ? "timeout" : stableFailing.length > 0 || needsWhole ? "fail" : "pass";
  return { baseline, baselineRuns: outcomes, flaky, stableFailing, verdict: "flaky" };
}

export interface RepeatedBaseline extends RepeatedAnalysis {
  runs: RunSample[];
  /** Output tail of the last failing run (or the last run), for `CommandCfg.baselineTail`. */
  baselineTail?: string;
}

/**
 * Run `cmd` up to `n` times (default 3) with an injected runner and analyse the results. Never throws: a throwing runner counts as a
 * failed run. Stops after the first timeout (re-running a command that already timed out would only burn time): the verdict is then
 * "timeout" when that was the only run.
 */
export async function runBaselineRepeated(run: EnvRunner, cmd: string, cwd: string, timeoutMs: number, n = 3, env?: Record<string, string>): Promise<RepeatedBaseline> {
  const runs: RunSample[] = [];
  for (let i = 0; i < Math.max(1, n); i++) {
    let r: RunSample;
    try {
      const res = await run(cmd, cwd, timeoutMs, env);
      r = { code: res.code, timedOut: res.timedOut, tail: res.tail };
    } catch (e) {
      r = { code: null, timedOut: false, tail: `runner threw: ${(e as Error).message}` };
    }
    runs.push(r);
    if (r.timedOut) break;
  }
  const analysis = analyseRepeatedRuns(runs);
  const lastFail = [...runs].reverse().find((r) => outcomeOf(r) !== "pass");
  return { ...analysis, runs, baselineTail: (lastFail ?? runs[runs.length - 1])?.tail };
}
