import type { ShellRunner } from "./defs.ts";
import { runShell } from "../eval/gitutil.ts";

/**
 * Why a command is red.
 * - assertion: tests RAN and an assertion/expectation failed. The only GOOD reason for an acceptance test on base.
 * - import:    module/collection failure, the test never ran (missing relative module, missing export, pytest collection error).
 * - syntax:    code does not parse / compile (SyntaxError, `could not compile`, `[build failed]`, TS errors).
 * - infra:     environment/config/timeout/OOM/missing tool or dependency/no tests found.
 * - not_red:   exit 0.
 * - unknown:   non-zero exit, no recognisable signal.
 * When several wrong-reason signals co-occur precedence is infra > syntax > import > assertion: any evidence that
 * part of the run never executed beats evidence that some test asserted (strict on purpose).
 */
export type RedClass = "assertion" | "import" | "syntax" | "infra" | "not_red" | "unknown";

export interface RedClassification {
  kind: RedClass;
  evidence: string[];
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const SIGNAL_EXIT = new Set([124, 126, 127, 134, 137, 139, 143]);

interface Det {
  kind: Exclude<RedClass, "not_red" | "unknown">;
  label: string;
  re: RegExp;
}

const DETECTORS: Det[] = [
  // ---- infra ----
  { kind: "infra", label: "command not found", re: /command not found|is not recognized as an internal or external command|^(?:\/bin\/)?(?:ba|z)?sh(?::\s*\d+)?:.*: not found\s*$/im },
  { kind: "infra", label: "spawn ENOENT", re: /spawn(?:Sync)? \S+ ENOENT/ },
  { kind: "infra", label: "missing script", re: /missing script|ERR_PNPM_NO_SCRIPT/i },
  { kind: "infra", label: "no tests found", re: /No test files found|No tests found|no tests ran|collected 0 items|no tests to run/i },
  { kind: "infra", label: "out of memory", re: /heap out of memory|out of memory|\bENOMEM\b|OOMKilled|^Killed\s*$/im },
  { kind: "infra", label: "timeout", re: /\bETIMEDOUT\b|Test timed out in \d+\s?ms|exceeded timeout of \d+\s?ms|Timeout - Async callback was not invoked/ },
  { kind: "infra", label: "port/permission", re: /\bEADDRINUSE\b|\bEACCES\b|\bEPERM\b/ },
  { kind: "infra", label: "module-system config", re: /ERR_REQUIRE_ESM|Cannot use import statement outside a module|ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension/ },
  { kind: "infra", label: "runner config error", re: /Failed to load config|Error loading config|Invalid configuration|INTERNALERROR|unrecognized arguments|Unknown option|unknown option|Unknown argument|ERROR: usage:|ERROR: file or directory not found/ },
  { kind: "infra", label: "interpreter/runner missing", re: /(?:python3?|py): can't open file|No module named '?_?pytest'?|Could not find '/ },
  // ---- syntax ----
  { kind: "syntax", label: "SyntaxError", re: /\b(?:SyntaxError|IndentationError|TabError)\b(?!.*does not provide an export)/ },
  { kind: "syntax", label: "parse error", re: /Transform failed with \d+ error|\bParseError\b|Expected ";" but found|Failed to parse source|^\S+\.go:\d+:\d+: syntax error|^syntax error:/m },
  // ---- import ----
  { kind: "import", label: "missing export", re: /does not provide an export named|cannot import name|ImportError/ },
  { kind: "import", label: "python module not found", re: /ModuleNotFoundError/ },
  { kind: "import", label: "collection error", re: /ERROR collecting|errors? during collection/i },
  { kind: "import", label: "go package", re: /cannot find package|no required module provides package|is not in (?:std|GOROOT)/ },
  { kind: "import", label: "rust unresolved", re: /unresolved import|error\[E043[23]\]|can't find crate/ },
  { kind: "import", label: "ts module not found", re: /error TS(?:2307|2792)\b/ },
  // ---- assertion ----
  // The tests ran and called a symbol that does not exist yet (namespace import of the module under test): for a NEW function this is the
  // natural red. Only counts when no import/syntax/infra evidence exists (precedence above) and node:test reported a test-code failure.
  { kind: "assertion", label: "feature symbol missing at call time", re: /failureType: 'testCodeFailure'[\s\S]{0,200}?error: '[\w$.]+ is not a function'/ },
  { kind: "assertion", label: "AssertionError", re: /\bAssertionError\b|ERR_ASSERTION/ },
  { kind: "assertion", label: "pytest assert", re: /^\s*E\s+assert\b/m },
  { kind: "assertion", label: "jest/vitest matcher", re: /\bexpect\(.*\)\.(?:not\.)?to[A-Z]\w*|^\s*Expected:.*\n\s*Received:|- Expected\b.*\+ Received/m },
  { kind: "assertion", label: "go --- FAIL", re: /^\s*--- FAIL: /m },
  { kind: "assertion", label: "cargo assertion/panic", re: /assertion[^\n]*failed|thread '[^']*' panicked at|^test .* \.\.\. FAILED$/m },
];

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

/**
 * @param plannedModules import specifiers (exactly as written in the tests) that resolve to files the spec says the change
 *   will CREATE. "Cannot find module <planned>" is then the legitimate red of test-first work, not an import mistake.
 */
export function explainRed(output: string, exitCode: number | null, plannedModules: ReadonlySet<string> = new Set(), plannedExports: ReadonlySet<string> = new Set()): RedClassification {
  if (exitCode === 0) return { kind: "not_red", evidence: ["exit code 0"] };
  let text = output.replace(ANSI, "");
  const hits: Record<string, string[]> = { infra: [], syntax: [], import: [], assertion: [] };
  // A symbol the change ADDS to an existing file is missing before the change, exactly like a planned new file: a test
  // that imports it fails with "X is not a function" (bundlers) or "does not provide an export named 'X'" (native ESM).
  // That is the legitimate red of test-first work; the messages are taken out so the import detectors do not see them.
  for (const name of plannedExports) {
    const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Longest form first: removing only its tail would leave a bare "SyntaxError" for the syntax detector.
    const re = new RegExp(`(?:SyntaxError: )?The requested module '[^']+' does not provide an export named '${n}'[^\\n]*|does not provide an export named '${n}'[^\\n]*|(?:TypeError: )?(?:\\(0\\s*,\\s*)?[\\w$.]*\\b${n}\\)? is not a function`, "g");
    if (re.test(text)) {
      hits.assertion!.push(`planned export not yet added: ${name}`);
      text = text.replace(re, "");
    }
  }
  if (exitCode === null) hits.infra!.push("no exit code (timeout or killed by signal)");
  else if (SIGNAL_EXIT.has(exitCode)) hits.infra!.push(`exit code ${exitCode}`);

  for (const d of DETECTORS) {
    const m = d.re.exec(text);
    if (m) hits[d.kind]!.push(`${d.label}: ${m[0].trim().slice(0, 120)}`);
  }
  // A test that is red because it reads a file that does not exist (fs.readFileSync of a guessed path) proves nothing
  // about the behaviour (run wo_eb63 accepted such a red). Reading a file the change will create is a legitimate red.
  for (const m of text.matchAll(/ENOENT: no such file or directory, (?:open|stat|lstat|scandir|access|readdir) '([^']+)'/g)) {
    const file = m[1]!;
    if (isPlanned(file, plannedModules)) hits.assertion!.push(`planned file not yet created: ${file}`);
    else hits.import!.push(`reads a file that does not exist: ${file}`);
  }
  for (const re of MODULE_RE) {
    for (const m of text.matchAll(re)) {
      const spec = m[1]!;
      if (isPlanned(spec, plannedModules)) hits.assertion!.push(`planned module not yet created: ${spec}`);
      else if (isBareSpecifier(spec)) hits.infra!.push(`missing dependency: ${spec}`);
      else hits.import!.push(`missing module: ${spec}`);
    }
  }
  // Compile failures (go/cargo/tsc/esbuild): syntax unless the cause is an unresolved import (already recorded).
  if (/could not compile|\[build failed\]|\[setup failed\]|error\[E\d+\]|error TS\d+|Build failed with \d+ error/.test(text) && hits.import!.length === 0 && !hits.assertion!.some((e) => e.startsWith("planned module"))) {
    hits.syntax!.push("compile/build failure");
  }
  for (const kind of ["infra", "syntax", "import", "assertion"] as const) {
    if (hits[kind]!.length > 0) return { kind, evidence: hits[kind]!.slice(0, 5) };
  }
  return { kind: "unknown", evidence: [] };
}

/** True when a reported specifier is one of the planned ones (runners print it as written, sometimes with an extension or as an absolute path). */
function isPlanned(spec: string, planned: ReadonlySet<string>): boolean {
  if (planned.size === 0) return false;
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\.(m|c)?[jt]sx?$/, "");
  const s = norm(spec);
  for (const p of planned) {
    const q = norm(p);
    if (s === q || s.endsWith(`/${q.replace(/^(\.\.?\/)+/, "")}`)) return true;
  }
  return false;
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
export async function checkRedOnBase(opts: { run?: ShellRunner; cmd: string; cwd: string; timeoutMs?: number; plannedModules?: ReadonlySet<string>; plannedExports?: ReadonlySet<string> }): Promise<RedOnBaseResult> {
  const run = opts.run ?? runShell;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  let r;
  try {
    r = await run(opts.cmd, opts.cwd, timeoutMs);
  } catch (e) {
    return { ok: false, reason: "infra", detail: `runner threw: ${(e as Error).message}`, exitCode: null, outputTail: "" };
  }
  const exitCode = r.timedOut ? null : r.code;
  const c = explainRed(r.tail, exitCode, opts.plannedModules, opts.plannedExports);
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
