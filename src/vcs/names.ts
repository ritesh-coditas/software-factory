import path from "node:path";
import { VcsError } from "./util.ts";

export const BRANCH_PREFIX = "factory";

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * Validate one id segment (work order / task / candidate / repo id). It is used both as a git ref component and
 * as a directory name, so be strict: no separators, no "..", no leading dot/dash, no trailing dot or ".lock",
 * no Windows reserved device names. Throws VcsError(BAD_NAME); returns the value unchanged when valid.
 */
export function assertSafeSegment(value: string, label = "id"): string {
  const bad = (why: string) => new VcsError("BAD_NAME", `unsafe ${label} ${JSON.stringify(value)}: ${why}`);
  if (typeof value !== "string" || value.length === 0) throw bad("empty");
  if (/[\\/]/.test(value)) throw bad("path separator");
  if (value.includes("..")) throw bad("contains '..'");
  if (!SEGMENT_RE.test(value)) throw bad("only [A-Za-z0-9._-], starting alphanumeric, max 64 chars");
  if (value.endsWith(".") || value.toLowerCase().endsWith(".lock")) throw bad("trailing '.' or '.lock'");
  if (WIN_RESERVED.test(value.split(".")[0] ?? "")) throw bad("reserved device name");
  return value;
}

/**
 * Lenient variant for deriving a segment from free text (e.g. a ticket title or key): odd characters become "-".
 * Hostile input (path separators / "..") is still rejected rather than silently rewritten.
 */
export function sanitizeSegment(raw: string, label = "id"): string {
  if (typeof raw !== "string" || /[\\/\0]/.test(raw) || raw.includes("..")) {
    throw new VcsError("BAD_NAME", `unsafe ${label} ${JSON.stringify(raw)}: path separator or '..'`);
  }
  let s = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[^A-Za-z0-9]+/, "").replace(/[-.]+$/, "").slice(0, 64);
  s = s.replace(/[-.]+$/, "");
  if (s.toLowerCase().endsWith(".lock")) s = s.slice(0, -5).replace(/[-.]+$/, "");
  return assertSafeSegment(s, label);
}

/** `factory/<woId>/<taskId>/<candId>` — strict: invalid ids throw rather than being rewritten. */
export function branchName(woId: string, taskId: string, candId: string): string {
  return [BRANCH_PREFIX, assertSafeSegment(woId, "woId"), assertSafeSegment(taskId, "taskId"), assertSafeSegment(candId, "candId")].join("/");
}

/**
 * Branch the human reviews/merges: `factory-delivery/<woId>`. Deliberately NOT `factory/<woId>`: git cannot hold that
 * branch alongside `factory/<woId>/<task>/<cand>` (ref directory/file conflict).
 */
export const DELIVERY_PREFIX = "factory-delivery";
export function deliveryBranchName(woId: string): string {
  return `${DELIVERY_PREFIX}/${assertSafeSegment(woId, "woId")}`;
}

/** Prefix shared by every candidate branch of a work order (`factory/<woId>/`). */
export function workOrderBranchPrefix(woId: string): string {
  return `${BRANCH_PREFIX}/${assertSafeSegment(woId, "woId")}/`;
}

export function parseBranchName(branch: string): { woId: string; taskId: string; candId: string } | null {
  const m = /^factory\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(branch);
  if (!m) return null;
  try {
    return { woId: assertSafeSegment(m[1]!), taskId: assertSafeSegment(m[2]!), candId: assertSafeSegment(m[3]!) };
  } catch {
    return null;
  }
}

/** `<workRoot>/<woId>/<taskId>/<candId>`, guaranteed to stay inside workRoot. */
export function worktreePath(workRoot: string, woId: string, taskId: string, candId: string): string {
  const root = path.resolve(workRoot);
  const p = path.resolve(root, assertSafeSegment(woId, "woId"), assertSafeSegment(taskId, "taskId"), assertSafeSegment(candId, "candId"));
  if (!p.startsWith(root + path.sep)) throw new VcsError("BAD_NAME", `worktree path escapes work root: ${p}`);
  return p;
}
