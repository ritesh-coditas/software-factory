import path from "node:path";

/**
 * Compiler / linter diagnostics as comparable keys, so a gate on a candidate can be judged by what it ADDED instead of
 * all-or-nothing. Key = `<repo-relative file>|<code or rule>|<message>`: no line or column, so an error that only moved
 * (lines inserted above it) is still the same error. Duplicates count (a second identical error in a file is new).
 *
 * Understood formats: tsc (`file(l,c): error TS1234: msg`, also `file:l:c - error TS1234: msg` from --pretty) and
 * eslint's default "stylish" output (a file header line, then `  l:c  error  msg  rule`). Anything else yields no keys,
 * and callers fall back to the old all-or-nothing baseline rule.
 *
 * Run evidence: wo_eb63 had ~60 pre-existing typecheck errors in files the worker never touched; with no per-error
 * baseline every candidate (including a correct one-line fix) was disqualified.
 */

const TSC = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s*(.*)$/;
const TSC_PRETTY = /^(.+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s*(.*)$/;
const ESLINT_ROW = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?\s*$/;
// eslint stylish prints the file path alone on a line (absolute or relative); tolerate Windows drive letters.
const ESLINT_FILE = /^(?:[A-Za-z]:)?[^\s:][^:]*\.[A-Za-z0-9]+$|^(?:[A-Za-z]:[\\/]|\/)\S.*\.[A-Za-z0-9]+$/;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

/** Repo-relative POSIX path of `file` as printed by a tool running in `cwd`. */
export function relFile(file: string, cwd: string): string {
  const f = file.trim().replace(/\\/g, "/");
  const c = path.resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
  const isAbs = /^[A-Za-z]:\//.test(f) || f.startsWith("/");
  if (isAbs) {
    const cmpF = process.platform === "win32" ? f.toLowerCase() : f;
    const cmpC = process.platform === "win32" ? c.toLowerCase() : c;
    if (cmpF.startsWith(cmpC + "/")) return f.slice(c.length + 1);
    return f;
  }
  return f.replace(/^\.\//, "");
}

/** One key per diagnostic (errors only), in output order. */
export function parseDiagnostics(output: string, cwd: string): string[] {
  const keys: string[] = [];
  let eslintFile: string | undefined;
  for (const raw of output.replace(ANSI, "").split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    let m = TSC.exec(line) ?? TSC_PRETTY.exec(line);
    if (m) {
      keys.push(`${relFile(m[1]!, cwd)}|${m[4]}|${m[5]!.trim()}`);
      eslintFile = undefined;
      continue;
    }
    m = ESLINT_ROW.exec(line);
    if (m && eslintFile) {
      if (m[3] === "error") keys.push(`${eslintFile}|${m[5] ?? "eslint"}|${m[4]!.trim()}`);
      continue;
    }
    if (line && !line.startsWith(" ") && ESLINT_FILE.test(line)) eslintFile = relFile(line, cwd);
    else if (!line) eslintFile = undefined;
  }
  return keys;
}

/** Diagnostics in `now` that `base` does not have (multiset difference: a second copy of an existing error is new). */
export function newDiagnostics(now: readonly string[], base: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const k of base) left.set(k, (left.get(k) ?? 0) + 1);
  const out: string[] = [];
  for (const k of now) {
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    else out.push(k);
  }
  return out;
}

/** Human-readable line for a key (`file: CODE message`). */
export function describeDiagnostic(key: string): string {
  const [file, code, ...msg] = key.split("|");
  return `${file}: ${code} ${msg.join("|")}`;
}
