import fs from "node:fs";
import path from "node:path";
import { git } from "../eval/gitutil.ts";

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
}
/** DiffStat plus the (sorted, unique, POSIX) touched paths. A rename appears as delete + add (both paths). */
export interface DiffInfo extends DiffStat {
  paths: string[];
}

/** A limit left `undefined` is unlimited. A provided object is NOT merged with the defaults. */
export interface DiffLimits {
  maxFiles?: number;
  maxChangedLines?: number;
}
export const DEFAULT_DIFF_LIMITS: Readonly<Required<DiffLimits>> = { maxFiles: 15, maxChangedLines: 600 };

export interface DiffSizeResult {
  ok: boolean;
  violations: string[];
  detail: string;
}

/** Pure diff-size gate. changed lines = insertions + deletions. */
export function checkDiffSize(stat: DiffStat, limits: DiffLimits = DEFAULT_DIFF_LIMITS): DiffSizeResult {
  const violations: string[] = [];
  const bad = [stat.files, stat.insertions, stat.deletions].some((n) => !Number.isFinite(n) || n < 0);
  if (bad) violations.push(`invalid diff stat ${JSON.stringify(stat)}`);
  else {
    const lines = stat.insertions + stat.deletions;
    if (limits.maxFiles !== undefined && stat.files > limits.maxFiles) violations.push(`${stat.files} files changed (max ${limits.maxFiles})`);
    if (limits.maxChangedLines !== undefined && lines > limits.maxChangedLines) violations.push(`${lines} lines changed (max ${limits.maxChangedLines})`);
  }
  return { ok: violations.length === 0, violations, detail: violations.join("\n") };
}

function countLines(file: string): number {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return 0;
  }
  if (buf.length === 0 || buf.subarray(0, 8000).includes(0)) return 0; // empty or binary
  let n = 0;
  for (const b of buf) if (b === 10) n++;
  return buf[buf.length - 1] === 10 ? n : n + 1;
}

/**
 * Diff of a worktree against `baseRef` (committed + staged + unstaged tracked changes, and by default untracked
 * non-ignored files counted as pure insertions). Uses `git diff --numstat -z --no-renames` so paths with
 * spaces/unicode are exact and a rename counts as delete + add. Binary files count as a file with 0 lines.
 * Read-only: does not touch the index.
 */
export function gitDiffStat(cwd: string, baseRef: string, opts: { includeUntracked?: boolean } = {}): DiffInfo {
  const paths = new Set<string>();
  let insertions = 0;
  let deletions = 0;
  const out = git(cwd, ["diff", "--numstat", "-z", "--no-renames", baseRef, "--"]);
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    const t1 = entry.indexOf("\t");
    const t2 = entry.indexOf("\t", t1 + 1);
    if (t1 < 0 || t2 < 0) continue;
    const ins = entry.slice(0, t1);
    const del = entry.slice(t1 + 1, t2);
    paths.add(entry.slice(t2 + 1));
    if (ins !== "-") insertions += Number(ins) || 0; // "-" = binary
    if (del !== "-") deletions += Number(del) || 0;
  }
  if (opts.includeUntracked !== false) {
    for (const f of git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0")) {
      if (!f) continue;
      paths.add(f);
      insertions += countLines(path.join(cwd, f));
    }
  }
  const sorted = [...paths].sort();
  return { files: sorted.length, insertions, deletions, paths: sorted };
}
