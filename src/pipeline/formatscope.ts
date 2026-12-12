/**
 * Keep the repository formatter's changes only where the worker changed the file.
 *
 * Running a formatter on a whole file also re-lays-out untouched code that was not formatted before (older commits,
 * earlier work orders), and reviewers rightly send that diff noise back as scope creep, which loops. Here the
 * formatter's hunks are applied only where they touch lines the worker changed relative to the base; everything else
 * stays byte-for-byte as it was in the base. Granularity is the diff hunk: old code directly adjacent to a changed line
 * (no unchanged line between them) is formatted together with it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tryGit } from "../vcs/util.ts";

export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

/** Line hunks (`diff -U0`) turning `a` into `b`. */
export function lineHunks(a: string, b: string): Hunk[] {
  if (a === b) return [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmt-scope-"));
  try {
    fs.writeFileSync(path.join(dir, "a"), a);
    fs.writeFileSync(path.join(dir, "b"), b);
    const r = tryGit(dir, ["-c", "core.autocrlf=false", "diff", "--no-index", "--no-color", "-U0", "a", "b"]);
    const out: Hunk[] = [];
    for (const m of r.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      out.push({ oldStart: +m[1]!, oldCount: m[2] === undefined ? 1 : +m[2], newStart: +m[3]!, newCount: m[4] === undefined ? 1 : +m[4] });
    }
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Inclusive line span a hunk side covers; a pure insertion/deletion point covers the two lines around it. */
function span(start: number, count: number): [number, number] {
  return count === 0 ? [start, start + 1] : [start, start + count - 1];
}

/**
 * `worker` with the formatter's changes (`formatted`) kept only where they touch lines the worker changed relative
 * to `base`. A new file (no base) keeps all of the formatting.
 */
export function keepFormattingNear(base: string | undefined, worker: string, formatted: string): string {
  if (base === undefined || worker === formatted) return formatted;
  const touched = lineHunks(base, worker).map((h) => span(h.newStart, h.newCount));
  const keep = lineHunks(worker, formatted).filter((h) => {
    const [lo, hi] = span(h.oldStart, h.oldCount);
    return touched.some(([a, b]) => lo <= b && a <= hi);
  });
  const lines = worker.split("\n");
  const fmt = formatted.split("\n");
  for (const h of [...keep].sort((x, y) => y.oldStart - x.oldStart)) {
    const at = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
    lines.splice(at, h.oldCount, ...fmt.slice(h.newStart - 1, h.newStart - 1 + h.newCount));
  }
  return lines.join("\n");
}
