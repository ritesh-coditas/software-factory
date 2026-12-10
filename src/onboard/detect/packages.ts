import { git, listCommittedFiles, readCommitted } from "../../eval/gitutil.ts";
import type { PackageCfg } from "../../schemas/index.ts";
import { detectGo } from "./go.ts";
import { makeTargets } from "./make.ts";
import { detectNode } from "./node.ts";
import { detectPython } from "./python.ts";
import { detectRust } from "./rust.ts";
import { asRecord, type Ctx, type Detected, type DetectedStack } from "./types.ts";

/** Hard cap: a repo with more package roots than this is almost certainly not something the factory can gate sensibly. */
export const MAX_PACKAGES = 40;
/** Nested manifests (no workspace declaration) are only considered up to this many path segments. Workspace globs may go deeper. */
export const MAX_NESTED_DEPTH = 3;

const MANIFESTS = ["package.json", "pyproject.toml", "setup.py", "go.mod", "Cargo.toml"];
const SKIP_SEGMENTS = new Set(["node_modules", "vendor", "dist", "build", ".git", "target", "venv", ".venv", "__pycache__", ".next", "coverage", "fixtures", "__fixtures__", "testdata"]);
const LOCKFILES = ["pnpm-lock.yaml", "yarn.lock", ".yarnrc.yml", "bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json"];
const NOTE_CAP = 12;

export interface DetectedPackages {
  packages: PackageCfg[];
  notes: string[];
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

/** Simple workspace glob -> regex over directory paths: `*` = one segment part, `**` = any depth, `?` = one char. */
export function globToRegExp(glob: string): RegExp {
  const g = norm(glob);
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Workspace globs declared by package.json (array or `{packages}` form), pnpm-workspace.yaml and lerna.json. */
export function workspaceGlobs(read: (f: string) => string | undefined): string[] {
  const out: string[] = [];
  const pkgText = read("package.json");
  if (pkgText) {
    try {
      const ws = (JSON.parse(pkgText) as Record<string, unknown>).workspaces;
      const list = Array.isArray(ws) ? ws : asRecord(ws).packages;
      if (Array.isArray(list)) out.push(...list.filter((x): x is string => typeof x === "string"));
    } catch {
      /* invalid package.json: no workspaces */
    }
  }
  const pnpm = read("pnpm-workspace.yaml");
  if (pnpm) {
    let inPackages = false;
    for (const raw of pnpm.split(/\r?\n/)) {
      const line = raw.replace(/\s+#.*$/, "");
      if (/^packages\s*:/.test(line)) {
        inPackages = true;
        const inline = /\[(.*)\]/.exec(line)?.[1];
        if (inline) out.push(...inline.split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean));
        continue;
      }
      if (inPackages) {
        if (/^\S/.test(line) && line.trim() !== "") inPackages = false;
        else {
          const m = /^\s*-\s*['"]?([^'"]+?)['"]?\s*$/.exec(line);
          if (m) out.push(m[1]!);
        }
      }
    }
  }
  const lerna = read("lerna.json");
  if (lerna) {
    try {
      const l = asRecord(JSON.parse(lerna));
      if (Array.isArray(l.packages)) out.push(...l.packages.filter((x): x is string => typeof x === "string"));
      else out.push("packages/*");
    } catch {
      /* ignore */
    }
  }
  return [...new Set(out.map((g) => g.trim()).filter(Boolean))];
}

function treeOf(repo: string, ref: string, dir: string): string | undefined {
  try {
    return git(repo, ["rev-parse", "--verify", `${ref}:${dir}`]).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run the per-stack detectors on ONE directory of the repo, as if it were the repo root. Committed content only: the directory's git
 * tree object is used as the `ref`, so helpers that read `package.json` / list files relative to the "root" (eval's detectTestCommands)
 * see the package, not the monorepo root. Returns undefined if the directory has no tree at `ref`.
 */
export function detectStackAt(repo: string, ref: string, files: string[], dir: string): DetectedStack | undefined {
  const d = norm(dir);
  const tree = treeOf(repo, ref, d);
  if (!tree) return undefined;
  const prefix = `${d}/`;
  const sub = files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
  const root = new Set(sub.filter((f) => !f.includes("/")));
  // The package manager is a repo-level fact (one lockfile at the monorepo root): make it visible to the node detector.
  for (const l of LOCKFILES) if (files.includes(l)) root.add(l);
  const ctx: Ctx = { repo, ref: tree, files: sub, root, read: (f) => readCommitted(repo, tree, f) };
  const found = [detectNode(ctx), detectPython(ctx), detectGo(ctx), detectRust(ctx)].filter((x): x is Detected => x !== undefined);
  const make = makeTargets(ctx);
  const primary = found[0];
  const extraStacks = found.slice(1).map((x) => x.stack);
  if (!primary) return Object.keys(make).length > 0 ? { stack: "generic/make", ...make, notes: [], extraStacks } : { stack: "unknown", notes: [], extraStacks };
  const result: DetectedStack = { ...primary, extraStacks };
  for (const k of ["build", "typecheck", "lint", "test"] as const) {
    const m = make[k];
    if (!result[k] && m) {
      result[k] = m;
      result.notes.push(`${k} command taken from the Makefile target (${m})`);
    }
  }
  return result;
}

function packageName(read: (f: string) => string | undefined, dir: string): string {
  const base = dir.split("/").pop() ?? dir;
  try {
    const n = JSON.parse(read("package.json") ?? "null")?.name;
    if (typeof n === "string" && n) return n;
  } catch {
    /* fall through */
  }
  const gomod = /^module\s+(\S+)/m.exec(read("go.mod") ?? "")?.[1];
  if (gomod) return gomod;
  for (const f of ["Cargo.toml", "pyproject.toml"]) {
    const m = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(read(f) ?? "");
    if (m) return m[1]!;
  }
  return base;
}

const cmd = (c: string) => ({ cmd: c, timeoutMs: 300_000, baseline: "not_run" as const });

/**
 * Find monorepo package roots from the files committed at `ref` and detect each package's own stack and commands.
 *  - node workspaces (`workspaces` array/object form, pnpm-workspace.yaml, lerna.json) matched with simple `*` / `**` globs against
 *    directories that hold a manifest;
 *  - plus nested manifests (package.json, pyproject.toml, setup.py, go.mod, Cargo.toml) at depth <= 3, outside node_modules / vendor / dist /
 *    build / target / venv / fixtures dirs;
 *  - a manifest directory inside another package is not a package of its own; the repo root is never a package (its commands are
 *    the repo-level `commands`);
 *  - directories with a manifest but no detectable build/typecheck/lint/test command are skipped (with a note).
 * Commands are returned with `baseline: "not_run"`; node package commands use the package's own scripts and must run with the package dir as cwd.
 */
export function detectPackages(repo: string, ref: string, files: string[] = listCommittedFiles(repo, ref)): DetectedPackages {
  const notes: string[] = [];
  const note = (s: string) => {
    if (notes.length < NOTE_CAP) notes.push(s);
    else if (notes.length === NOTE_CAP) notes.push("... more package notes omitted");
  };
  const readRoot = (f: string) => readCommitted(repo, ref, f);

  // directories holding a manifest
  const manifestDirs = new Set<string>();
  for (const f of files) {
    const i = f.lastIndexOf("/");
    if (i <= 0) continue;
    if (!MANIFESTS.includes(f.slice(i + 1))) continue;
    const dir = f.slice(0, i);
    if (dir.split("/").some((s) => SKIP_SEGMENTS.has(s))) continue;
    manifestDirs.add(dir);
  }

  const globs = workspaceGlobs(readRoot);
  const positive = globs.filter((g) => !g.startsWith("!")).map(globToRegExp);
  const negative = globs.filter((g) => g.startsWith("!")).map((g) => globToRegExp(g.slice(1)));
  const wanted = new Set<string>();
  for (const d of manifestDirs) {
    const viaWorkspace = positive.some((re) => re.test(d)) && !negative.some((re) => re.test(d));
    const viaNested = d.split("/").length <= MAX_NESTED_DEPTH;
    if (viaWorkspace || (viaNested && !negative.some((re) => re.test(d)))) wanted.add(d);
  }
  const deepSkipped = [...manifestDirs].filter((d) => !wanted.has(d) && d.split("/").length > MAX_NESTED_DEPTH);
  if (deepSkipped.length > 0) note(`manifests deeper than ${MAX_NESTED_DEPTH} levels and not matched by a workspace glob were ignored: ${deepSkipped.slice(0, 3).join(", ")}${deepSkipped.length > 3 ? ", ..." : ""}`);

  // a manifest dir inside another wanted dir is part of that package
  const sorted = [...wanted].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  const roots: string[] = [];
  for (const d of sorted) {
    const parent = roots.find((r) => d.startsWith(`${r}/`));
    if (parent) note(`${d} is nested inside package ${parent} and is not a separate package`);
    else roots.push(d);
  }
  roots.sort();

  const packages: PackageCfg[] = [];
  for (const dir of roots) {
    const stack = detectStackAt(repo, ref, files, dir);
    if (!stack) {
      note(`${dir}: could not read its tree at ${ref}; skipped`);
      continue;
    }
    const cmds = { build: stack.build, typecheck: stack.typecheck, lint: stack.lint, test: stack.test };
    if (!Object.values(cmds).some(Boolean)) {
      note(`${dir}: ${stack.stack === "unknown" ? "no recognised stack" : `${stack.stack} but no build/typecheck/lint/test command`}; skipped`);
      continue;
    }
    if (packages.length >= MAX_PACKAGES) {
      note(`more than ${MAX_PACKAGES} package roots found: ${roots.length - MAX_PACKAGES} were not configured (first ${MAX_PACKAGES} by path kept); configure the rest manually`);
      break;
    }
    const prefix = `${dir}/`;
    const read = (f: string) => readCommitted(repo, ref, prefix + f);
    for (const n of stack.notes) note(`${dir}: ${n}`);
    packages.push({
      root: dir,
      name: packageName(read, dir),
      stack: stack.stack,
      commands: {
        ...(cmds.build ? { build: cmd(cmds.build) } : {}),
        ...(cmds.typecheck ? { typecheck: cmd(cmds.typecheck) } : {}),
        ...(cmds.lint ? { lint: cmd(cmds.lint) } : {}),
        ...(cmds.test ? { test: cmd(cmds.test) } : {}),
        ...(stack.testTargeted ? { testTargeted: stack.testTargeted } : {}),
      },
    });
  }
  if (packages.length > 0 && files.some((f) => !f.includes("/") && MANIFESTS.includes(f))) note("the repo root has its own manifest: its commands stay the repo-level commands and run in addition to the package commands");
  return { packages, notes };
}
