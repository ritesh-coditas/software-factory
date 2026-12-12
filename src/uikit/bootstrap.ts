/**
 * Dependency bootstrap (S4): the one change workers must never make (they cannot install, and entry wiring is not a
 * feature). Deterministic, no model: `planBootstrap` is pure (reads files through a callback) and returns the exact file
 * edits plus what only a human can do; `applyBootstrap` puts them on a branch in the factory's repo cache for a human to
 * review and merge. The client checkout is never written and nothing is pushed.
 *
 * What it edits: package.json (the kit + missing peers), `.npmrc` (registry line for the scope, never a token), the app
 * entry (style imports + <SunsetProvider>) for the common layouts (Next app router, Vite/CRA `createRoot().render`), and
 * a `renderWithSunset` test helper when @testing-library/react is present. The lockfile cannot be produced without an
 * install, so it is reported as a manual step.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureRepoCache, refreshRepoCache, commitAll, headSha } from "../vcs/index.ts";
import { tryGit } from "../vcs/util.ts";
import type { UiKitConfig } from "../schemas/index.ts";

export const BOOTSTRAP_BRANCH_PREFIX = "factory-ui-bootstrap";
export const bootstrapBranchName = (repoId: string): string => `${BOOTSTRAP_BRANCH_PREFIX}/${repoId}`;
export const BOOTSTRAP_COMMIT_MESSAGE = (pkg: string, version: string): string =>
  `Add ${pkg}@${version} dependency, private registry config and SunsetProvider wiring`;

export interface FileEdit {
  path: string;
  content: string;
  created: boolean;
  why: string;
}
export interface BootstrapPlan {
  edits: FileEdit[];
  /** Things the factory cannot do (lockfile, unknown entry layout, ...). */
  manual: string[];
  /** Detected app shape, for the report. */
  detected: { framework: "next-app" | "vite-or-cra" | "unknown"; entry?: string };
  /** Everything is already in place. */
  alreadyDone: boolean;
}

export interface BootstrapInput {
  /** Repo-relative POSIX path -> text, or undefined when absent. */
  read: (rel: string) => string | undefined;
  kit: Pick<UiKitConfig, "package" | "registry">;
  /** Exact version to pin. */
  version: string;
}

const PEERS: Record<string, string> = { react: "^19.2.0", "react-dom": "^19.2.0", recharts: "^3.8.0" };
const major = (v: string | undefined): number | undefined => (v ? Number(/(\d+)/.exec(v)?.[1]) : undefined);

function indentOf(text: string): string {
  return /^(\s+)"/m.exec(text)?.[1] ?? "  ";
}

function editPackageJson(input: BootstrapInput, manual: string[]): FileEdit | undefined {
  const raw = input.read("package.json");
  if (raw === undefined) {
    manual.push("no package.json at the repo root: the UI kit needs a React 19 project; nothing was changed");
    return undefined;
  }
  let pkg: Record<string, any>;
  try {
    pkg = JSON.parse(raw);
  } catch {
    manual.push("package.json is not valid JSON; add the dependency by hand");
    return undefined;
  }
  const deps: Record<string, string> = { ...(pkg.dependencies ?? {}) };
  const all = { ...pkg.devDependencies, ...pkg.dependencies } as Record<string, string>;
  const added: string[] = [];
  const want = (name: string, range: string) => {
    if (all[name] !== undefined) return;
    deps[name] = range;
    added.push(name);
  };
  want(input.kit.package, input.version);
  for (const [n, r] of Object.entries(PEERS)) want(n, r);
  if (major(all.react) !== undefined && major(all.react)! < 19) manual.push(`react ${all.react} is below the required ^19.2: upgrading React is an application decision and was NOT done; ${input.kit.package} will not work until it is`);
  if (all["react-dom"] !== undefined && major(all["react-dom"]) !== major(all.react) && all.react !== undefined) manual.push(`react-dom ${all["react-dom"]} does not match react ${all.react}`);
  if (all[input.kit.package] !== undefined && all[input.kit.package] !== input.version && !/^[\^~]/.test(all[input.kit.package]!)) manual.push(`${input.kit.package} is declared as ${all[input.kit.package]} but the repo's UI kit policy pins ${input.version}`);
  if (added.length === 0) return undefined;
  pkg.dependencies = Object.fromEntries(Object.entries(deps).sort(([a], [b]) => (a < b ? -1 : 1)));
  const nl = raw.endsWith("\n") ? "\n" : "";
  return { path: "package.json", content: `${JSON.stringify(pkg, null, indentOf(raw))}${nl}`, created: false, why: `add ${added.join(", ")}` };
}

function editNpmrc(input: BootstrapInput): FileEdit | undefined {
  const scope = input.kit.package.split("/")[0]!;
  const line = `${scope}:registry=${input.kit.registry}`;
  const raw = input.read(".npmrc");
  if (raw !== undefined && raw.split(/\r?\n/).some((l) => l.trim().startsWith(`${scope}:registry=`))) return undefined;
  const content = raw === undefined ? `${line}\n` : `${raw.endsWith("\n") || raw === "" ? raw : `${raw}\n`}${line}\n`;
  return { path: ".npmrc", content, created: raw === undefined, why: `point the ${scope} scope at the private registry (no token: tokens live in ~/.npmrc or CI secrets)` };
}

/** Insert import lines after the last top-level import (or at the top). Semicolon style follows the file. */
function addImports(src: string, lines: string[]): string {
  const re = /^import\b[\s\S]*?(?:from\s*)?["'][^"']+["'];?[ \t]*$/gm;
  let end = 0;
  let semi = false;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    end = m.index + m[0].length;
    semi = m[0].trimEnd().endsWith(";");
  }
  const text = lines.map((l) => `${l}${semi ? ";" : ""}`).join("\n");
  if (end === 0) return `${text}\n${src}`;
  return `${src.slice(0, end)}\n${text}${src.slice(end)}`;
}

/** Index just after the `)` matching the `(` at `open` (strings and template literals skipped). */
function matchParen(src: string, open: number): number {
  let depth = 0;
  let q: string | null = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i]!;
    if (q) {
      if (c === "\\") i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

const importLines = (pkg: string): string[] => [`import { SunsetProvider } from "${pkg}"`, `import "${pkg}/styles.css"`, `import "${pkg}/base.css"`];

function wireNextLayout(src: string, pkg: string): string | undefined {
  if (!/\{\s*children\s*\}/.test(src)) return undefined;
  const wrapped = src.replace(/\{\s*children\s*\}/, `<SunsetProvider theme="system">{children}</SunsetProvider>`);
  return addImports(wrapped, importLines(pkg));
}

function wireRender(src: string, pkg: string): string | undefined {
  const at = src.indexOf(".render(");
  if (at < 0) return undefined;
  const open = at + ".render".length;
  const close = matchParen(src, open);
  if (close < 0) return undefined;
  const arg = src.slice(open + 1, close - 1);
  if (!arg.trim().startsWith("<")) return undefined;
  const lineStart = src.lastIndexOf("\n", at) + 1;
  const indent = /^\s*/.exec(src.slice(lineStart))![0];
  const wrapped = `\n${indent}  <SunsetProvider theme="system">\n${indent}    ${arg.trim()}\n${indent}  </SunsetProvider>\n${indent}`;
  return addImports(`${src.slice(0, open + 1)}${wrapped}${src.slice(close - 1)}`, importLines(pkg));
}

const NEXT_LAYOUTS = ["src/app/layout.tsx", "app/layout.tsx", "src/app/layout.jsx", "app/layout.jsx"];
const RENDER_ENTRIES = ["src/main.tsx", "src/index.tsx", "src/main.jsx", "src/index.jsx", "src/main.ts", "src/index.ts", "src/main.js", "src/index.js"];

function wireEntry(input: BootstrapInput, manual: string[]): { edit?: FileEdit; detected: BootstrapPlan["detected"] } {
  const pkg = input.kit.package;
  for (const rel of NEXT_LAYOUTS) {
    const src = input.read(rel);
    if (src === undefined) continue;
    if (src.includes(`${pkg}/styles.css`) && src.includes("SunsetProvider")) return { detected: { framework: "next-app", entry: rel } };
    const out = wireNextLayout(src, pkg);
    if (out === undefined) {
      manual.push(`${rel}: could not find {children} to wrap; add <SunsetProvider> and import "${pkg}/styles.css" and "${pkg}/base.css" by hand`);
      return { detected: { framework: "next-app", entry: rel } };
    }
    return { edit: { path: rel, content: out, created: false, why: "import Sunset styles once and wrap the app in <SunsetProvider>" }, detected: { framework: "next-app", entry: rel } };
  }
  for (const rel of RENDER_ENTRIES) {
    const src = input.read(rel);
    if (src === undefined || !src.includes(".render(")) continue;
    if (src.includes(`${pkg}/styles.css`) && src.includes("SunsetProvider")) return { detected: { framework: "vite-or-cra", entry: rel } };
    const out = wireRender(src, pkg);
    if (out === undefined) {
      manual.push(`${rel}: the render call is not plain JSX; add <SunsetProvider> and import "${pkg}/styles.css" and "${pkg}/base.css" by hand`);
      return { detected: { framework: "vite-or-cra", entry: rel } };
    }
    return { edit: { path: rel, content: out, created: false, why: "import Sunset styles once and wrap the app in <SunsetProvider>" }, detected: { framework: "vite-or-cra", entry: rel } };
  }
  manual.push(`no known app entry found (Next app router layout, or src/main|index with a render call): import "${pkg}/styles.css" and "${pkg}/base.css" once and wrap the app in <SunsetProvider> by hand`);
  return { detected: { framework: "unknown" } };
}

function testHelper(input: BootstrapInput): FileEdit | undefined {
  const pj = (() => {
    try {
      return JSON.parse(input.read("package.json") ?? "{}") as Record<string, any>;
    } catch {
      return {};
    }
  })();
  const all = { ...pj.devDependencies, ...pj.dependencies } as Record<string, string>;
  if (!all["@testing-library/react"]) return undefined;
  const ts = !!all.typescript || input.read("tsconfig.json") !== undefined;
  const rel = ts ? "src/test-utils/renderWithSunset.tsx" : "src/test-utils/renderWithSunset.jsx";
  if (input.read(rel) !== undefined) return undefined;
  const pkg = input.kit.package;
  const content = ts
    ? `import { render, type RenderOptions } from "@testing-library/react"\nimport { SunsetProvider } from "${pkg}"\nimport type { ReactElement, ReactNode } from "react"\n\n/** Render inside <SunsetProvider>: Sunset components that portal (Dialog, Sheet, Popover, Select...) throw without it. */\nexport function renderWithSunset(ui: ReactElement, options?: Omit<RenderOptions, "wrapper">) {\n  return render(ui, { wrapper: ({ children }: { children: ReactNode }) => <SunsetProvider theme="light">{children}</SunsetProvider>, ...options })\n}\n`
    : `import { render } from "@testing-library/react"\nimport { SunsetProvider } from "${pkg}"\n\n/** Render inside <SunsetProvider>: Sunset components that portal (Dialog, Sheet, Popover, Select...) throw without it. */\nexport function renderWithSunset(ui, options) {\n  return render(ui, { wrapper: ({ children }) => <SunsetProvider theme="light">{children}</SunsetProvider>, ...options })\n}\n`;
  return { path: rel, content, created: true, why: "shared test wrapper so acceptance tests render under <SunsetProvider>" };
}

/** Pure: what the bootstrap change consists of. Idempotent: an already-bootstrapped repo yields no edits. */
export function planBootstrap(input: BootstrapInput): BootstrapPlan {
  const manual: string[] = [];
  const edits: FileEdit[] = [];
  const pj = editPackageJson(input, manual);
  if (pj) edits.push(pj);
  const hasPkg = input.read("package.json") !== undefined;
  if (hasPkg) {
    const npmrc = editNpmrc(input);
    if (npmrc) edits.push(npmrc);
  }
  const { edit, detected } = hasPkg ? wireEntry(input, manual) : { edit: undefined, detected: { framework: "unknown" as const } };
  if (edit) edits.push(edit);
  const helper = hasPkg ? testHelper(input) : undefined;
  if (helper) edits.push(helper);
  if (pj) manual.push(`run \`npm install\` (with a valid registry token in ~/.npmrc) and commit the updated lockfile: the factory cannot produce it, and the factory's environment installs from it`);
  return { edits, manual, detected, alreadyDone: edits.length === 0 && manual.length === 0 };
}

export interface BootstrapResult {
  plan: BootstrapPlan;
  branch?: string;
  sha?: string;
  baseSha: string;
  cache: string;
}

/**
 * Put the bootstrap on `factory-ui-bootstrap/<repoId>` in the repo cache, on top of the client's default-branch tip.
 * Nothing in the client checkout changes; the human fetches and merges the branch.
 */
export function applyBootstrap(opts: { dataDir: string; repoId: string; sourcePath: string; kit: Pick<UiKitConfig, "package" | "registry">; version: string }): BootstrapResult {
  const cache = ensureRepoCache(opts.sourcePath, path.join(opts.dataDir, "cache"), opts.repoId);
  const fresh = refreshRepoCache(cache.path);
  const baseSha = fresh.headSha;
  const show = (rel: string): string | undefined => {
    const r = tryGit(cache.path, ["show", `${baseSha}:${rel}`]);
    return r.code === 0 ? r.stdout : undefined;
  };
  const plan = planBootstrap({ read: show, kit: opts.kit, version: opts.version });
  if (plan.edits.length === 0) return { plan, baseSha, cache: cache.path };

  const branch = bootstrapBranchName(opts.repoId);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-ui-bootstrap-"));
  const wt = path.join(tmp, "wt");
  try {
    const add = tryGit(cache.path, ["worktree", "add", "-q", "--detach", wt, baseSha]);
    if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
    for (const e of plan.edits) {
      const abs = path.join(wt, e.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, e.content);
    }
    const sha = commitAll(wt, BOOTSTRAP_COMMIT_MESSAGE(opts.kit.package, opts.version)) ?? headSha(wt);
    const checkedOut = tryGit(cache.path, ["worktree", "list", "--porcelain"]).stdout.includes(`refs/heads/${branch}`);
    if (checkedOut) throw new Error(`branch ${branch} is checked out somewhere; refusing to move it`);
    const mv = tryGit(cache.path, ["branch", "-f", branch, sha]);
    if (mv.code !== 0) throw new Error(`could not place ${branch}: ${mv.stderr.trim()}`);
    return { plan, branch, sha, baseSha, cache: cache.path };
  } finally {
    tryGit(cache.path, ["worktree", "remove", "--force", wt]);
    tryGit(cache.path, ["worktree", "prune"]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
