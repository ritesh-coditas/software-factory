import type { ShellRunner } from "../defs.ts";
import { runShell } from "../../eval/gitutil.ts";
import { COMMON_DETECTORS } from "./common.ts";
import { GO_DETECTORS } from "./go.ts";
import { NODE_DETECTORS } from "./node.ts";
import { PYTHON_DETECTORS } from "./python.ts";
import { RUST_DETECTORS } from "./rust.ts";
import type { Det } from "./types.ts";

/**
 * Why a command is red.
 * - assertion: tests RAN and an assertion/expectation failed. The only GOOD reason for an acceptance test on base.
 * - import:    module/collection failure, the test never ran (missing relative module, missing export, pytest collection error).
 * - syntax:    code does not parse / compile (SyntaxError, `could not compile`, `[build failed]`, TS errors).
 * - infra:     environment/config/timeout/OOM/missing tool or dependency/no tests found.
 * - not_red:   exit 0.
 * - unknown:   non-zero exit, no recognisable signal.
 * When several wrong-reason signals co-occur precedence is infra > syntax > import > unknown > assertion: any evidence that
 * part of the run never executed, or that a test died with a plain (non-assertion) exception, beats evidence that some test asserted
 * (strict on purpose: a run where one test asserted and a sibling crashed proves nothing about the crashed one).
 */
export type RedClass = "assertion" | "import" | "syntax" | "infra" | "not_red" | "unknown";

export interface RedClassification {
  kind: RedClass;
  evidence: string[];
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const SIGNAL_EXIT = new Set([124, 126, 127, 134, 137, 139, 143]);

/** Order only affects the evidence list, never the class: classification is by kind with the precedence documented on `RedClass`. */
const DETECTORS: Det[] = [...COMMON_DETECTORS, ...NODE_DETECTORS, ...PYTHON_DETECTORS, ...GO_DETECTORS, ...RUST_DETECTORS];

const MODULE_RE: RegExp[] = [
  /Cannot find module '([^']+)'/g,
  /Cannot find package '([^']+)'/g,
  /Failed to resolve import "([^"]+)"/g,
  /Failed to load url (\S+)/g,
  /Could not resolve "([^"]+)"/g,
];

/** Bare package specifiers (`lodash`, `@scope/pkg`) are a missing dependency (infra); relative/absolute/alias are a missing project module (import). */
function isBareSpecifier(spec: string): boolean {
  if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("~") || spec.startsWith("#") || spec.startsWith("@/") || spec.startsWith("src/")) return false;
  if (/^[A-Za-z]:[\\/]/.test(spec) || spec.includes("\\")) return false;
  return true;
}

export function explainRed(output: string, exitCode: number | null): RedClassification {
  if (exitCode === 0) return { kind: "not_red", evidence: ["exit code 0"] };
  const text = output.replace(ANSI, "");
  const hits: Record<string, string[]> = { infra: [], syntax: [], import: [], unknown: [], assertion: [] };
  if (exitCode === null) hits.infra!.push("no exit code (timeout or killed by signal)");
  else if (SIGNAL_EXIT.has(exitCode)) hits.infra!.push(`exit code ${exitCode}`);

  for (const d of DETECTORS) {
    const m = d.re.exec(text);
    if (m) hits[d.kind]!.push(`${d.label}: ${m[0].trim().slice(0, 120)}`);
  }
  for (const re of MODULE_RE) {
    for (const m of text.matchAll(re)) {
      const spec = m[1]!;
      if (isBareSpecifier(spec)) hits.infra!.push(`missing dependency: ${spec}`);
      else hits.import!.push(`missing module: ${spec}`);
    }
  }
  // Compile failures (go/cargo/tsc/esbuild): syntax unless the cause is an unresolved import (already recorded).
  if (/could not compile|\[build failed\]|\[setup failed\]|error\[E\d+\]|error TS\d+|Build failed with \d+ error/.test(text) && hits.import!.length === 0) {
    hits.syntax!.push("compile/build failure");
  }
  for (const kind of ["infra", "syntax", "import", "unknown", "assertion"] as const) {
    if (hits[kind]!.length > 0) return { kind, evidence: hits[kind]!.slice(0, 5) };
  }
  return { kind: "unknown", evidence: [] };
}

/** Classify why a command is red. See `RedClass`. Recognises node:test/TAP, vitest/jest, pytest, go test, cargo test. */
export function classifyRed(output: string, exitCode: number | null): RedClass {
  return explainRed(output, exitCode).kind;
}

export interface RedOnBaseResult {
  /** true only when the command failed with an assertion failure (tests ran and are red for the right reason). */
  ok: boolean;
  reason: RedClass;
  detail: string;
  exitCode: number | null;
  outputTail: string;
}

/** Run `cmd` (the acceptance tests) on the BASE tree and require it to be red for the right reason. Never throws. */
export async function checkRedOnBase(opts: { run?: ShellRunner; cmd: string; cwd: string; timeoutMs?: number }): Promise<RedOnBaseResult> {
  const run = opts.run ?? runShell;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  let r;
  try {
    r = await run(opts.cmd, opts.cwd, timeoutMs);
  } catch (e) {
    return { ok: false, reason: "infra", detail: `runner threw: ${(e as Error).message}`, exitCode: null, outputTail: "" };
  }
  const exitCode = r.timedOut ? null : r.code;
  const c = explainRed(r.tail, exitCode);
  const detail =
    c.kind === "assertion"
      ? `red for the right reason (assertion failure): ${c.evidence.join("; ")}`
      : c.kind === "not_red"
        ? "acceptance tests PASS on base: they do not test anything new"
        : r.timedOut
          ? `timed out after ${timeoutMs}ms (infra)`
          : `red for the WRONG reason (${c.kind}): ${c.evidence.join("; ") || "no recognisable test failure"}`;
  return { ok: c.kind === "assertion", reason: c.kind, detail, exitCode, outputTail: r.tail.slice(-2048) };
}

export interface RedStableResult extends RedOnBaseResult {
  /** How many confirmation runs were executed (1 when the first run was already not red-for-the-right-reason). */
  runs: number;
  /** Set when a later run disagreed with the first (classification or exit code): the tests are non-deterministic on base. */
  flaky?: boolean;
}

/**
 * `checkRedOnBase`, repeated `runs` times on the SAME unchanged base. The first run must be red for the right reason; every further run must
 * give the same classification and the same exit code, otherwise the tests are flaky (a flaky test is a useless judge). Never throws.
 * `between` runs before each repeat (e.g. to drop snapshot/cache files the previous run left behind).
 */
export async function checkRedStable(opts: { run?: ShellRunner; cmd: string; cwd: string; timeoutMs?: number; runs?: number; between?: () => void }): Promise<RedStableResult> {
  const runs = Math.max(1, Math.floor(opts.runs ?? 1));
  const first = await checkRedOnBase(opts);
  if (!first.ok || runs === 1) return { ...first, runs: 1 };
  for (let i = 2; i <= runs; i++) {
    try {
      opts.between?.();
    } catch {
      /* best effort */
    }
    const next = await checkRedOnBase(opts);
    if (next.reason !== first.reason || next.exitCode !== first.exitCode) {
      const detail = `flaky: run 1 was red for the right reason (${first.reason}, exit ${first.exitCode}) but run ${i} on the same unchanged base was ${next.reason} (exit ${next.exitCode}); the tests are not deterministic. ${next.detail}`;
      return { ok: false, reason: next.reason, detail, exitCode: next.exitCode, outputTail: next.outputTail, runs: i, flaky: true };
    }
  }
  return { ...first, runs };
}
