/**
 * Repository paths that a test file names as string literals (readFileSync('src/...'), join('src/x', f), ...).
 * Deterministic backstops for two failures seen live:
 *  - the test author named files/directories that do not exist (checked in testauthor.ts);
 *  - the planner gave no task permission to edit a file the acceptance tests read (checked in plan.ts).
 */

export interface RepoTree {
  files: Set<string>;
  dirs: Set<string>;
}

export function treeFromFiles(files: Iterable<string>): RepoTree {
  const set = new Set<string>();
  const dirs = new Set<string>([""]);
  for (const raw of files) {
    const f = raw.replace(/\\/g, "/");
    set.add(f);
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return { files: set, dirs };
}

export interface PathRefs {
  /** Existing files named by the test. */
  files: string[];
  /** Existing directories named by the test (e.g. listed with readdirSync). */
  dirs: string[];
  /** Paths that do not exist whose parent directory does not exist either (so they are not a new file either). */
  missing: Array<{ path: string; parent: string }>;
}

const LITERAL = /(['"`])([^'"`\s]{3,300}?)\1/g;

/**
 * String literals in `content` that look like repo-relative paths: contain "/", start with an existing top-level
 * directory (src/, app/, lib/, ...), no interpolation or globs. Routes ("/billing/x"), relative imports ("../x"),
 * scoped packages ("@x/y") and URLs never qualify.
 */
export function repoPathRefs(content: string, tree: RepoTree): PathRefs {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const missing = new Map<string, string>();
  for (const m of content.matchAll(LITERAL)) {
    let p = m[2]!;
    if (!p.includes("/") || /^(\.|\/|@|#|~)/.test(p) || /^[a-z][a-z0-9+.-]*:/i.test(p)) continue;
    if (p.includes("${") || /[*?{}()<>|\\]/.test(p)) continue;
    p = p.replace(/\/+$/, "");
    const top = p.split("/")[0]!;
    if (!tree.dirs.has(top)) continue;
    if (tree.files.has(p)) files.add(p);
    else if (tree.dirs.has(p)) dirs.add(p);
    else {
      const parent = p.slice(0, p.lastIndexOf("/"));
      if (!tree.dirs.has(parent)) missing.set(p, parent);
    }
  }
  return { files: [...files], dirs: [...dirs], missing: [...missing].map(([path, parent]) => ({ path, parent })) };
}
