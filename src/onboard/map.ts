import path from "node:path";

export interface RepoMap {
  fileCount: number;
  byExtension: Record<string, number>;
  topDirs: string[];
  testDirs: string[];
  sourceRoots: string[];
}

/** Directory names whose contents are vendored / generated and must not shape the repo map. */
export const EXCLUDED_DIRS = new Set([
  "node_modules", "vendor", "third_party", "bower_components", "dist", "build", "out", "target", "coverage", ".git", ".next", ".nuxt", ".gradle", "Pods",
  "__pycache__", ".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache",
]);

const TEST_DIR_NAMES = new Set(["test", "tests", "__tests__", "spec"]);
const TEST_FILE = [/(^|\/)[^/]+\.(test|spec)\.[^/]+$/, /(^|\/)test_[^/]*\.py$/, /_test\.(py|go)$/, /(Test|Tests)\.(java|kt|cs)$/];
const KNOWN_SOURCE_ROOTS = ["src", "lib", "app", "pkg", "packages", "cmd", "internal", "source"];
const NON_SOURCE_DIRS = new Set(["docs", "doc", "scripts", "script", "examples", "example", "config", "configs", "assets", "public", "static", "tools", "bin", "migrations", "fixtures", ".github", ".vscode", ".circleci", ".husky"]);
const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php", ".c", ".cc", ".cpp", ".h", ".hpp", ".swift", ".scala", ".vue", ".svelte"]);
const MAX_LIST = 40;

export function isExcludedPath(p: string): boolean {
  return p.split("/").slice(0, -1).some((seg) => EXCLUDED_DIRS.has(seg));
}

export function isTestFile(p: string): boolean {
  return TEST_FILE.some((re) => re.test(p));
}

/** Pure repo map from a list of committed file paths (forward slashes). */
export function buildRepoMap(allFiles: string[]): RepoMap {
  const files = allFiles.filter((f) => !isExcludedPath(f));
  const byExtension: Record<string, number> = {};
  const topCounts = new Map<string, number>();
  for (const f of files) {
    const ext = path.posix.extname(f).toLowerCase() || "(none)";
    byExtension[ext] = (byExtension[ext] ?? 0) + 1;
    const i = f.indexOf("/");
    if (i > 0) topCounts.set(f.slice(0, i), (topCounts.get(f.slice(0, i)) ?? 0) + 1);
  }
  const topDirs = [...topCounts.keys()].sort().slice(0, MAX_LIST);

  // test dirs: dirs named like a test dir (descendants collapse into them) + dirs that directly hold test files
  const named = new Set<string>();
  const holding = new Set<string>();
  for (const f of files) {
    const segs = f.split("/");
    for (let i = 1; i < segs.length; i++) if (TEST_DIR_NAMES.has(segs[i - 1] ?? "")) named.add(segs.slice(0, i).join("/"));
    if (isTestFile(f)) holding.add(segs.length > 1 ? segs.slice(0, -1).join("/") : ".");
  }
  const underNamed = (d: string) => [...named].some((n) => d === n || d.startsWith(n + "/"));
  const testDirs = [...new Set([...named, ...[...holding].filter((d) => !underNamed(d))])].sort().slice(0, MAX_LIST);

  // source roots
  let sourceRoots = KNOWN_SOURCE_ROOTS.filter((d) => topCounts.has(d));
  if (sourceRoots.length === 0) {
    const srcByDir = new Map<string, number>();
    for (const f of files) {
      const i = f.indexOf("/");
      if (i > 0 && SOURCE_EXT.has(path.posix.extname(f).toLowerCase()) && !isTestFile(f)) srcByDir.set(f.slice(0, i), (srcByDir.get(f.slice(0, i)) ?? 0) + 1);
    }
    sourceRoots = [...srcByDir.keys()].filter((d) => !TEST_DIR_NAMES.has(d) && !NON_SOURCE_DIRS.has(d)).sort();
    if (sourceRoots.length === 0 && files.some((f) => !f.includes("/") && SOURCE_EXT.has(path.posix.extname(f).toLowerCase()))) sourceRoots = ["."];
  }
  return { fileCount: files.length, byExtension, topDirs, testDirs, sourceRoots };
}
