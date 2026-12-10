import path from "node:path";

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");

/**
 * Which package roots does a change touch? Longest-prefix match of every changed path against the package roots
 * (`packages/a/x.ts` -> `packages/a`; a package nested inside another wins). Paths outside every package map to `""`
 * (= repo level). Renames: pass BOTH the old and the new path. Result is unique and sorted (`""` first).
 */
export function touchedPackages(changedPaths: readonly string[], packages: ReadonlyArray<{ root: string }>): string[] {
  const roots = packages.map((p) => norm(p.root).replace(/\/+$/, "")).filter((r) => r !== "" && r !== ".");
  const out = new Set<string>();
  for (const raw of changedPaths) {
    const p = norm(raw);
    let best = "";
    for (const r of roots) if ((p === r || p.startsWith(`${r}/`)) && r.length > best.length) best = r;
    out.add(best);
  }
  return [...out].sort();
}

/** Absolute directory in which a package's commands run. */
export function packageCommandCwd(worktree: string, pkg: { root: string }): string {
  const r = norm(pkg.root).replace(/\/+$/, "");
  return r === "" || r === "." ? worktree : path.join(worktree, r);
}

/** `path` made relative to the package root (forward slashes), or undefined when it is not inside it. */
export function relativeToPackage(file: string, pkg: { root: string }): string | undefined {
  const p = norm(file);
  const r = norm(pkg.root).replace(/\/+$/, "");
  if (p === r) return "";
  return p.startsWith(`${r}/`) ? p.slice(r.length + 1) : undefined;
}

/** True when `rel` stays inside the directory it is joined to (no `..` escape, not absolute). */
export function isInsideDir(rel: string): boolean {
  const n = path.posix.normalize(rel.replace(/\\/g, "/"));
  return !path.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel) && n !== ".." && !n.startsWith("../");
}

/** Gate name for a package-scoped command: `typecheck@packages/api`. */
export function packageGateName(name: string, root: string): string {
  return `${name}@${norm(root).replace(/\/+$/, "")}`;
}
