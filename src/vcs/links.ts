import fs from "node:fs";
import path from "node:path";
import { isLink, tryGit } from "./util.ts";

/**
 * Dependency links: gitignored directories of the client's checkout (node_modules, generated code) made visible in a
 * factory worktree through a directory junction (Windows) / symlink (elsewhere), so tests, typecheck and lint can run
 * without a per-worktree install. The link points INTO the client checkout, so:
 *   - only existing, real directories WITHOUT tracked files are linked (never tracked paths, never `.git`, never outside the root);
 *   - the worktree's git excludes list them, so status/clean/diff never see or touch them;
 *   - every removal goes through `detachLinks` first (util.ts), which unlinks without following.
 * Caveat that cannot be fixed here: anything that WRITES through the link (a worker running an installer, a test runner's
 * cache dir) writes to the client's checkout. The worker guard denies package installs for that reason.
 */
export interface LinkSpec {
  /** Absolute path of the client checkout that owns the ignored directories. */
  sourceRoot: string;
  /** Repo-relative directories (POSIX or Windows separators). */
  paths: string[];
}

export interface LinkResult {
  linked: string[];
  skipped: Array<{ path: string; reason: string }>;
}

/** Canonical POSIX relative form, or undefined when the path is unusable/unsafe. */
export function normalizeLinkPath(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.includes("\0")) return undefined;
  let p = raw.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!p || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return undefined;
  const segs = p.split("/");
  if (segs.some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git")) return undefined;
  if (/[*?[\]{}!]/.test(p)) return undefined; // would be a glob in an exclude file
  p = segs.join("/");
  return p;
}

/** Why `rel` cannot be linked from `sourceRoot` (null = fine). Checked at onboarding and again at link time. */
export function linkProblem(sourceRoot: string, rel: string): string | null {
  const p = normalizeLinkPath(rel);
  if (!p) return `"${rel}" is not a valid repo-relative directory`;
  const src = path.join(sourceRoot, p);
  let st: fs.Stats;
  try {
    st = fs.statSync(src);
  } catch {
    return `"${p}" does not exist in the source checkout`;
  }
  if (!st.isDirectory()) return `"${p}" is not a directory`;
  const tracked = tryGit(sourceRoot, ["ls-files", "--", p]);
  if (tracked.code === 0 && tracked.stdout.trim() !== "") return `"${p}" contains tracked files; only directories without tracked files can be linked`;
  return null;
}

/** Add `/<rel>` lines to the worktree repo's info/exclude so status/clean/diff never see those paths. */
export function addExcludes(wt: string, rels: string[]): void {
  const r = tryGit(wt, ["rev-parse", "--git-common-dir"]);
  if (r.code !== 0) return;
  const common = path.resolve(wt, r.stdout.trim());
  const file = path.join(common, "info", "exclude");
  let cur = "";
  try {
    cur = fs.readFileSync(file, "utf8");
  } catch {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const have = new Set(cur.split(/\r?\n/));
  const add = rels.map((p) => `/${p}`).filter((l) => !have.has(l));
  if (add.length === 0) return;
  fs.writeFileSync(file, (cur && !cur.endsWith("\n") ? cur + "\n" : cur) + add.join("\n") + "\n");
}

/** Link each requested directory into `wt`. Never throws: whatever could not be linked is reported in `skipped`. */
export function linkPaths(wt: string, spec: LinkSpec): LinkResult {
  const out: LinkResult = { linked: [], skipped: [] };
  const seen = new Set<string>();
  for (const raw of spec.paths) {
    const p = normalizeLinkPath(raw);
    if (!p) {
      out.skipped.push({ path: raw, reason: "not a valid repo-relative directory" });
      continue;
    }
    if (seen.has(p)) continue;
    seen.add(p);
    const problem = linkProblem(spec.sourceRoot, p);
    if (problem) {
      out.skipped.push({ path: p, reason: problem });
      continue;
    }
    const dst = path.join(wt, p);
    if (fs.existsSync(dst) || isLink(dst)) {
      out.skipped.push({ path: p, reason: "already exists in the worktree" });
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.symlinkSync(path.join(spec.sourceRoot, p), dst, "junction");
      out.linked.push(p);
    } catch (e) {
      out.skipped.push({ path: p, reason: `could not create the link: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  if (out.linked.length > 0) addExcludes(wt, out.linked);
  return out;
}
