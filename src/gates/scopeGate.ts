import path from "node:path";
import { globToRegExp, matchesAny } from "../worker/scope.ts";

/**
 * Paths no candidate may touch, whatever the task whitelist says. Case-insensitive match (Windows/macOS file
 * systems are). Lockfiles are NOT protected by default (adding a dependency legitimately changes them); opt in
 * with `LOCKFILE_GLOBS`.
 */
export const DEFAULT_PROTECTED_GLOBS: readonly string[] = [".git", ".git/**", "**/.git/**", ".github/workflows/**", "**/.env*", "**/*.pem"];

export const LOCKFILE_GLOBS: readonly string[] = ["**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/poetry.lock", "**/Cargo.lock", "**/go.sum"];

export type ScopeViolationReason = "outside_repo" | "protected" | "acceptance_test" | "not_whitelisted";
export interface ScopeViolation {
  path: string;
  reason: ScopeViolationReason;
}
export interface ScopeResult {
  ok: boolean;
  violations: ScopeViolation[];
  /** Human/log readable: one line per violating path. Empty when ok. */
  detail: string;
}

/**
 * Normalise a changed path to a repo-relative POSIX path: backslashes -> `/`, strip `./`, collapse `a/../b`.
 * Returns null when it escapes the repo (`..`, absolute, drive letter) or is empty.
 */
export function normalizeRepoPath(p: string): string | null {
  const s = p.replace(/\\/g, "/");
  if (s.startsWith("/") || /^[A-Za-z]:/.test(s)) return null;
  const n = path.posix.normalize(s).replace(/\/+$/, "");
  if (n === "" || n === "." || n === ".." || n.startsWith("../")) return null;
  return n;
}

function matchesAnyCI(p: string, globs: readonly string[]): boolean {
  return globs.some((g) => new RegExp(globToRegExp(g).source, "i").test(p));
}

export interface ScopeInput {
  /** Every path the candidate touched. Deletions and renames count: list BOTH old and new path of a rename. */
  changed: readonly string[];
  /** Task whitelist globs (Task.filesWhitelist). */
  whitelist: readonly string[];
  protectedGlobs?: readonly string[];
  /** Exact paths of the locked acceptance test files; never modifiable by a coder (compared case-insensitively). */
  acceptanceTests?: readonly string[];
}

/**
 * Pure scope gate: changed paths must all be inside the whitelist and none may be protected / an acceptance test.
 * Notes: `*` also matches dotfiles (unlike a shell); whitelist matching is case-sensitive, protection is not.
 */
export function checkScope(input: ScopeInput): ScopeResult {
  const prot = input.protectedGlobs ?? DEFAULT_PROTECTED_GLOBS;
  const locked = new Set((input.acceptanceTests ?? []).map((p) => normalizeRepoPath(p)?.toLowerCase()).filter((p): p is string => !!p));
  const violations: ScopeViolation[] = [];
  const seen = new Set<string>();
  for (const raw of input.changed) {
    const rel = normalizeRepoPath(raw);
    if (rel === null) {
      if (!seen.has(raw)) violations.push({ path: raw, reason: "outside_repo" });
      seen.add(raw);
      continue;
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (matchesAnyCI(rel, prot)) violations.push({ path: rel, reason: "protected" });
    else if (locked.has(rel.toLowerCase())) violations.push({ path: rel, reason: "acceptance_test" });
    else if (!matchesAny(rel, input.whitelist)) violations.push({ path: rel, reason: "not_whitelisted" });
  }
  return { ok: violations.length === 0, violations, detail: violations.map((v) => `${v.reason}: ${v.path}`).join("\n") };
}
