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
    // A relative path built from __dirname ("../../src/a.ts") counts when the rest of it is a real repository file
    // (it cannot be resolved without the base directory, so an unknown one is never reported as missing).
    const rel = /^(?:\.\.?\/)+/.exec(p);
    if (rel) {
      const rest = p.slice(rel[0].length).replace(/\/+$/, "");
      if (tree.files.has(rest)) files.add(rest);
      else if (tree.dirs.has(rest)) dirs.add(rest);
      continue;
    }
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

/* ------------------------------------------------------------------ */
/* Import resolution (relative, tsconfig `paths`, package.json `imports`, python dotted modules)                       */
/* ------------------------------------------------------------------ */

/** One alias rule: a specifier starting with `prefix` maps to each target prefix (first existing wins). */
export interface AliasRule {
  prefix: string;
  targets: string[];
  /** true for "x/*" style rules (prefix match); false for exact rules ("x"). */
  wildcard: boolean;
}

const posixJoin = (...parts: string[]): string => {
  const out: string[] = [];
  for (const seg of parts.join("/").replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
};
const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** JSON with comments / trailing commas (tsconfig style). Undefined when it still does not parse. */
export function parseJsonc(text: string): unknown {
  try {
    const noComments = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str: string | undefined) => str ?? "");
    return JSON.parse(noComments.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return undefined;
  }
}

/**
 * Alias rules of a repository, read generically from the ecosystem's own config: every root `tsconfig*.json` / `jsconfig.json`
 * (`compilerOptions.paths` relative to `baseUrl`, following relative `extends`) and `package.json#imports`.
 * `read` returns a repo-relative file's text (or undefined).
 */
export function loadAliases(read: (rel: string) => string | undefined, rootFiles: Iterable<string>): AliasRule[] {
  const rules: AliasRule[] = [];
  const seen = new Set<string>();
  const addRule = (key: string, targets: string[], base: string) => {
    const wildcard = key.endsWith("*");
    const prefix = wildcard ? key.slice(0, -1) : key;
    const ts = targets.filter((t) => typeof t === "string").map((t) => posixJoin(base, wildcard ? t.replace(/\*$/, "") : t) + (wildcard && t.endsWith("/*") ? "/" : ""));
    if (!prefix || seen.has(prefix) || ts.length === 0) return;
    seen.add(prefix);
    rules.push({ prefix, targets: ts, wildcard });
  };
  const visitTsconfig = (rel: string, depth: number) => {
    if (depth > 4) return;
    const cfg = parseJsonc(read(rel) ?? "") as { extends?: unknown; compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } } | undefined;
    if (!cfg) return;
    const dir = dirOf(rel);
    const co = cfg.compilerOptions ?? {};
    if (co.paths && typeof co.paths === "object") {
      const base = posixJoin(dir, typeof co.baseUrl === "string" ? co.baseUrl : ".");
      for (const [k, v] of Object.entries(co.paths)) if (Array.isArray(v)) addRule(k, v, base);
    }
    const ext = typeof cfg.extends === "string" ? [cfg.extends] : Array.isArray(cfg.extends) ? cfg.extends.filter((e): e is string => typeof e === "string") : [];
    for (const e of ext) if (e.startsWith(".")) visitTsconfig(posixJoin(dir, e.endsWith(".json") ? e : `${e}.json`), depth + 1);
  };
  for (const f of rootFiles) if (/^(tsconfig[^/]*|jsconfig)\.json$/.test(f)) visitTsconfig(f, 0);
  const pkg = parseJsonc(read("package.json") ?? "") as { imports?: Record<string, unknown> } | undefined;
  for (const [k, v] of Object.entries(pkg?.imports ?? {})) {
    const target = typeof v === "string" ? v : typeof v === "object" && v ? Object.values(v as Record<string, unknown>).find((x): x is string => typeof x === "string") : undefined;
    if (target) addRule(k, [target], "");
  }
  return rules;
}

const SOURCE_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".py"];

/** Module specifiers a source file imports (JS/TS static + dynamic + require + re-exports + vi/jest.mock; python import/from). */
export function importSpecifiers(content: string, file: string): string[] {
  const out = new Set<string>();
  if (/\.py$/.test(file)) {
    for (const m of content.matchAll(/^\s*from\s+([.\w]+)\s+import\b/gm)) out.add(m[1]!);
    for (const m of content.matchAll(/^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/gm)) for (const x of m[1]!.split(",")) out.add(x.trim().split(/\s+/)[0]!);
    return [...out];
  }
  // Comments are not imports ("// looks for: import { x } from './y'" in a source-text test).
  content = content.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  const res = [
    /\b(?:import|export)\s+(?:type\s+)?[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1/g,
    /\bimport\s*(['"])([^'"]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\b(?:vi|jest)\.(?:mock|doMock|importActual)\s*\(\s*(['"])([^'"]+)\1/g,
  ];
  for (const re of res) for (const m of content.matchAll(re)) out.add(m[2]!);
  return [...out];
}

export interface ResolvedImport {
  spec: string;
  /** Best repo-relative path (existing file, planned file, or the most likely path when neither). */
  path: string;
  exists: boolean;
  /** Resolves to a file listed as planned (to be created by the change). */
  planned: boolean;
}

/**
 * Resolve one import of `fromFile` to a repo path. Undefined for third-party packages (no alias, not relative, first
 * segment is not a repo directory). Tries the source extensions and `index.*` / `__init__.py`.
 */
export function resolveImport(spec: string, fromFile: string, tree: RepoTree, aliases: readonly AliasRule[] = [], planned: ReadonlySet<string> = new Set()): ResolvedImport | undefined {
  // Bundler import queries ("./a.tsx?raw", "?url", "?inline") load the same file another way.
  const q = spec.indexOf("?");
  if (q > 0 && !/\.py$/.test(fromFile)) {
    const r = resolveImport(spec.slice(0, q), fromFile, tree, aliases, planned);
    return r && { ...r, spec };
  }
  let bases: string[] = [];
  const py = /\.py$/.test(fromFile);
  if (py) {
    if (spec.startsWith(".")) {
      const dots = /^\.+/.exec(spec)![0].length;
      let dir = dirOf(fromFile);
      for (let i = 1; i < dots; i++) dir = dirOf(dir);
      bases = [posixJoin(dir, spec.slice(dots).replace(/\./g, "/"))];
    } else {
      const rel = spec.replace(/\./g, "/");
      bases = [rel, `src/${rel}`];
      if (!tree.dirs.has(rel.split("/")[0]!) && !tree.dirs.has(`src/${rel.split("/")[0]}`) && !tree.files.has(`${rel}.py`)) return undefined;
    }
  } else if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
    bases = [posixJoin(dirOf(fromFile), spec)];
  } else {
    const rule = aliases.find((r) => (r.wildcard ? spec.startsWith(r.prefix) : spec === r.prefix));
    if (rule) bases = rule.targets.map((t) => (rule.wildcard ? posixJoin(t, spec.slice(rule.prefix.length)) : t));
    else if (spec.includes("/") && tree.dirs.has(spec.split("/")[0]!) && !spec.startsWith("@")) bases = [posixJoin(spec)];
    else return undefined;
  }
  const candidates: string[] = [];
  for (const b of bases) {
    const stem = b.replace(/\.(m|c)?[jt]sx?$/, "");
    candidates.push(b, ...SOURCE_EXT.map((e) => stem + e), ...SOURCE_EXT.map((e) => `${b}/index${e}`), `${b}/__init__.py`);
  }
  const hit = candidates.find((c) => tree.files.has(c));
  if (hit) return { spec, path: hit, exists: true, planned: false };
  const plan = candidates.find((c) => planned.has(c));
  if (plan) return { spec, path: plan, exists: false, planned: true };
  return { spec, path: bases[0] ?? spec, exists: false, planned: false };
}

/** Every repo-internal import of a file, resolved. */
export function resolveImports(content: string, file: string, tree: RepoTree, aliases: readonly AliasRule[] = [], planned: ReadonlySet<string> = new Set()): ResolvedImport[] {
  return importSpecifiers(content, file)
    .map((s) => resolveImport(s, file, tree, aliases, planned))
    .filter((r): r is ResolvedImport => r !== undefined);
}

/** True when `p` (a file) is the path or lies under one of `areas` (files or directories). */
export function underAny(p: string, areas: readonly string[]): boolean {
  return areas.some((a) => {
    const x = a.replace(/\\/g, "/").replace(/\/+$/, "");
    return p === x || p.startsWith(`${x}/`);
  });
}
