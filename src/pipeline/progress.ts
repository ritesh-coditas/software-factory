import { createHash } from "node:crypto";
import { isBlockingFailure } from "../gates/defs.ts";
import type { GateResult } from "../schemas/index.ts";
import type { FailureClass } from "./policy.ts";

/**
 * No-progress detector (PLAN-PHASE2 M8 item 2 / F3). Pure, deterministic, no I/O: the implement stage feeds it one
 * `RoundInfo` per finished round that produced no qualified candidate and asks whether another round is pointless.
 * The model never decides this; it only supplies the evidence (what it changed, whether it said `blocked`).
 *
 * A round shows NO PROGRESS when (first match wins):
 *  - blocked:      >= 2 candidates reported `blocked` (or every informative candidate did) - independent models agree the task cannot be done;
 *  - no_change:    every informative candidate changed nothing or reported blocked;
 *  - out_of_scope: >= 2 candidates and every one of them edited ONLY files outside the allowed scope (a plan/whitelist mismatch);
 *  - stuck:        (round >= 1) every candidate is no better than the previous round's best: same failure classes AND no newly
 *                  passing test (names parsed from the gate output; without names: identical normalised failure output).
 * Round 0 failing a gate while changing something is NOT a signal (that is an ordinary bug-fix needing feedback); only a repeat
 * of the same failure is. `noProgressRounds` consecutive signalling rounds (the last one being the latest) trigger the verdict.
 * Candidates that failed for infrastructure reasons (`errored`) carry no information and are ignored.
 */

export interface RoundCandidateInfo {
  model?: string;
  /** Blocking failure classes of this candidate (gates + worker). */
  failureClasses: FailureClass[];
  /** Names of the tests that failed (parsed from gate output); omit when unknown. */
  failingTests?: string[];
  /** Files the candidate changed (ground truth from git). */
  changedFiles: string[];
  /** The worker submitted `status: blocked`. */
  workerBlocked: boolean;
  workerSummary?: string;
  /** Changed something, but every changed file is outside the allowed scope. */
  outOfScopeOnly?: boolean;
  /** Infrastructure failure (provider/worker crash): says nothing about the task. */
  errored?: boolean;
  /** Normalised fingerprint of the blocking gate output (see `gateFailureDigest`). */
  digest?: string;
}
/** Candidates of one round, BEST FIRST (the stage passes them in rank order). */
export type RoundInfo = RoundCandidateInfo[];

export type NoProgressKind = "blocked" | "no_change" | "out_of_scope" | "stuck";
export interface NoProgressVerdict {
  noProgress: boolean;
  kind?: NoProgressKind;
  /** Rounds in the history that were examined. */
  rounds: number;
  /** Indices of the rounds that showed a no-progress signal. */
  signalRounds: number[];
  /** Failure classes seen in the signalling round(s). */
  classes: FailureClass[];
  models: string[];
  /** Human-readable, starts with "likely infeasible or ambiguous:" when `noProgress`. */
  reason: string;
}

export const NO_PROGRESS_PREFIX = "likely infeasible or ambiguous:";

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];
const sameSet = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((x) => b.includes(x));
const noChange = (c: RoundCandidateInfo): boolean => c.workerBlocked || c.changedFiles.length === 0;
const q = (s: string, max = 200): string => `"${s.replace(/\s+/g, " ").trim().slice(0, max)}"`;

function stuckPair(prev: RoundCandidateInfo, cur: RoundCandidateInfo): boolean {
  if (cur.failureClasses.length === 0 || !sameSet(prev.failureClasses, cur.failureClasses)) return false;
  if (prev.failingTests?.length && cur.failingTests?.length) {
    const now = new Set(cur.failingTests);
    return prev.failingTests.every((t) => now.has(t)); // nothing that failed before passes now
  }
  if (prev.digest !== undefined || cur.digest !== undefined) return prev.digest === cur.digest;
  return sameSet(prev.changedFiles, cur.changedFiles) && cur.changedFiles.length > 0;
}

interface Signal {
  kind: NoProgressKind;
  detail: string;
}

function roundSignal(prev: RoundInfo | undefined, cur: RoundInfo): Signal | undefined {
  const info = cur.filter((c) => !c.errored);
  if (info.length === 0) return undefined;
  const blocked = info.filter((c) => c.workerBlocked);
  const label = (c: RoundCandidateInfo) => c.model ?? "candidate";
  const summaries = blocked.map((c) => `${label(c)}: ${q(c.workerSummary ?? "(no summary)")}`).join("; ");

  if (blocked.length >= 2 || (blocked.length >= 1 && blocked.length === info.length)) {
    return { kind: "blocked", detail: `${blocked.length} of ${info.length} candidates reported blocked instead of submitting a fix (${summaries})` };
  }
  if (info.every(noChange)) {
    return { kind: "no_change", detail: `all ${info.length} candidates changed nothing${blocked.length ? ` (${blocked.length} reported blocked: ${summaries})` : ""}` };
  }
  if (info.length >= 2 && info.every((c) => c.outOfScopeOnly)) {
    const files = unique(info.flatMap((c) => c.changedFiles)).slice(0, 8).join(", ");
    return { kind: "out_of_scope", detail: `all ${info.length} candidates edited only files outside the allowed scope (${files}): the task probably needs files the plan does not allow` };
  }
  // the previous round's best REAL attempt (a candidate that changed something and did not report blocked), else any informative one
  const prevBest = prev?.find((c) => !c.errored && !noChange(c)) ?? prev?.find((c) => !c.errored);
  if (prevBest && info.every((c) => noChange(c) || stuckPair(prevBest, c))) {
    const best = info[0]!;
    const tests = prevBest.failingTests?.length ? `; still failing: ${prevBest.failingTests.slice(0, 5).join(", ")}` : "";
    return { kind: "stuck", detail: `no candidate improved on the previous round (same failure classes ${best.failureClasses.join(", ")}, no newly passing test${tests})` };
  }
  return undefined;
}

/**
 * Decide from the per-round history (oldest first, candidates best-first) whether the work is stuck.
 * `noProgressRounds` (default 1): consecutive signalling rounds needed; 0 disables the detector.
 */
export function detectNoProgress(history: readonly RoundInfo[], opts: { noProgressRounds?: number } = {}): NoProgressVerdict {
  const need = opts.noProgressRounds ?? 1;
  const signals: Array<Signal | undefined> = history.map((r, i) => roundSignal(history[i - 1], r));
  const signalRounds = signals.flatMap((s, i) => (s ? [i] : []));
  let streak = 0;
  for (let i = signals.length - 1; i >= 0 && signals[i]; i--) streak++;
  const last = signals[signals.length - 1];
  const none: NoProgressVerdict = { noProgress: false, rounds: history.length, signalRounds, classes: [], models: [], reason: "" };
  if (need <= 0 || !last || streak < need) return none;

  const lastRound = history[history.length - 1]!;
  const classes = unique(lastRound.filter((c) => !c.errored).flatMap((c) => c.failureClasses));
  const models = unique(history.flatMap((r) => r.map((c) => c.model).filter((m): m is string => !!m)));
  const where = streak > 1 ? `rounds ${history.length - streak}-${history.length - 1}` : `round ${history.length - 1}`;
  const reason = `${NO_PROGRESS_PREFIX} ${last.detail}; ${history.length} round(s) run, signal in ${where}; failure classes: ${classes.join(", ") || "none"}; models: ${models.join(", ") || "unknown"}. More rounds would repeat the same thing: needs a human to clarify or confirm the task.`;
  return { noProgress: true, kind: last.kind, rounds: history.length, signalRounds, classes, models, reason };
}

/* ------------------------------------------------------------------ */
/* evidence extraction from gate output                                */
/* ------------------------------------------------------------------ */

const MAX_TEST_NAMES = 60;

/**
 * Names of failing tests found in test-runner output. Understands node:test (spec + TAP), jest/vitest/mocha style marks and
 * pytest `FAILED path::name`. Best effort and cheap; `[]` when nothing recognisable is found. Order of first appearance, deduped.
 */
export function parseFailingTests(output: string | undefined): string[] {
  if (!output) return [];
  const out: string[] = [];
  const add = (raw: string | undefined) => {
    const name = (raw ?? "")
      .replace(/\s*\((?:\d+(?:\.\d+)?\s*m?s)\)\s*$/i, "") // "(4.12ms)"
      .replace(/\s+\d+(?:\.\d+)?\s*ms$/i, "") // "  3 ms"
      .replace(/\s+#.*$/, "") // TAP directive
      .trim();
    if (!name || /^failing tests:?$/i.test(name) || /^\d+\)?$/.test(name)) return;
    if (!out.includes(name) && out.length < MAX_TEST_NAMES) out.push(name);
  };
  for (const line of output.split(/\r?\n/)) {
    let m = /^\s*(?:✖|✕|×|✗)\s+(.+?)\s*$/.exec(line);
    if (m) {
      add(m[1]);
      continue;
    }
    m = /^\s*not ok \d+\s*-?\s*(.+?)\s*$/.exec(line);
    if (m) {
      add(m[1]);
      continue;
    }
    m = /^\s*FAILED\s+(\S+)/.exec(line);
    if (m) {
      add(m[1]);
      continue;
    }
    m = /^\s*(?:●|FAIL)\s+(.+?)\s*$/.exec(line);
    if (m) add(m[1]);
  }
  return out;
}

/** Failing test names across the blocking test-ish gates (`test`, `acceptance`) and the optional acceptance gate (progress evidence even when it does not block). */
export function failingTestsOf(gates: readonly GateResult[]): string[] {
  const names: string[] = [];
  for (const g of gates) {
    if (g.status !== "fail" && g.status !== "error") continue;
    if (!/test|accept/i.test(g.name)) continue;
    for (const n of parseFailingTests(g.outputTail)) if (!names.includes(`${g.name}: ${n}`)) names.push(`${g.name}: ${n}`);
  }
  return names;
}

/** Stable fingerprint of what the blocking gates complained about: digits, whitespace and case are normalised away (timings, line numbers, candidate ids in paths). */
export function gateFailureDigest(gates: readonly GateResult[]): string | undefined {
  const parts: string[] = [];
  for (const g of gates) {
    if (!isBlockingFailure(g)) continue;
    const text = (g.outputTail ?? g.detail ?? "").toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(-2000);
    parts.push(`${g.name}:${text}`);
  }
  return parts.length ? createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16) : undefined;
}
