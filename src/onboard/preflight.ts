import type { ToolchainReport } from "../schemas/index.ts";
import type { EnvRunner, ToolSpec } from "./env/types.ts";

export const PREFLIGHT_TIMEOUT_MS = 15_000;

export interface PreflightOptions {
  /** Directory to run the checks in (default: process cwd). */
  cwd?: string;
  /** Per-check timeout (default 15 s). */
  timeoutMs?: number;
  /** Clock for `checkedAt` (tests). */
  now?: () => Date;
}

function firstLine(tail: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const clean = tail.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
  const line = clean
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ? line.slice(0, 120) : undefined;
}

/**
 * Check that the host tools a repo's stack needs exist. Runs each tool's `check` command (exit 0 = found; the first non-empty
 * output line is the version). Tools are deduplicated by name (first spec wins). NEVER throws: a throwing/timing-out runner or a
 * non-zero exit marks the tool missing. `missing` lists the missing names in input order.
 */
export async function runPreflight(tools: readonly ToolSpec[], run: EnvRunner, opts: PreflightOptions = {}): Promise<ToolchainReport> {
  const seen = new Set<string>();
  const report: ToolchainReport = { checkedAt: (opts.now?.() ?? new Date()).toISOString(), tools: [], missing: [] };
  const cwd = opts.cwd ?? process.cwd();
  const timeoutMs = opts.timeoutMs ?? PREFLIGHT_TIMEOUT_MS;
  for (const t of tools) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    let found = false;
    let version: string | undefined;
    try {
      const r = await run(t.check, cwd, timeoutMs);
      found = !r.timedOut && r.code === 0;
      if (found) version = firstLine(r.tail);
    } catch {
      found = false;
    }
    report.tools.push({ name: t.name, found, ...(version ? { version } : {}), ...(found ? {} : { hint: t.hint }) });
    if (!found) report.missing.push(t.name);
  }
  return report;
}

/** Human-readable problem lines for a report, one per missing tool: "python not found: install Python 3.9+ ...". Empty when all found. */
export function formatToolchainProblems(report: Pick<ToolchainReport, "tools" | "missing">): string[] {
  const lines: string[] = [];
  const listed = new Set<string>();
  for (const t of report.tools) {
    if (t.found) continue;
    listed.add(t.name);
    lines.push(`${t.name} not found: ${t.hint?.trim() || "install it and make sure it is on PATH"}`);
  }
  for (const name of report.missing) if (!listed.has(name)) lines.push(`${name} not found: install it and make sure it is on PATH`);
  return lines;
}

/** One-line tool versions for receipts / onboarding output, e.g. "node v24.11.0; python Python 3.11.9". */
export function formatToolVersions(report: Pick<ToolchainReport, "tools">): string {
  return report.tools
    .filter((t) => t.found)
    .map((t) => (t.version ? `${t.name} (${t.version})` : t.name))
    .join("; ");
}
