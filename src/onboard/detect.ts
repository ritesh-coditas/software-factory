import { listCommittedFiles, readCommitted } from "../eval/gitutil.ts";
import { detectTestCommands } from "../eval/testcmd.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface DetectedStack {
  /** e.g. `node/vitest`, `python/pytest`, `go`, `rust`, `generic/make`, `unknown`. */
  stack: string;
  packageManager?: PackageManager;
  /** Dependency install command (only when the project actually has dependencies to install). */
  setupCmd?: string;
  /** Variables setupCmd needs (e.g. keep the virtualenv inside the worktree). */
  setupVars?: Record<string, string>;
  build?: string;
  typecheck?: string;
  lint?: string;
  /** Lint auto-fix on given files, a template with `{files}` (e.g. `npx eslint --fix --fix-type layout,problem {files}`: layout and problem fixes only; "suggestion" fixes such as removing a type assertion can break the typecheck when lint and typecheck see different types). */
  lintFix?: string;
  /** Fast lint of given files (`{files}`), run after each worker edit. */
  lintFile?: string;
  /** The repo's configured formatter on given files (`{files}`); only when the repo is set up for one. */
  format?: string;
  /** Whole-suite test command. */
  test?: string;
  /** Targeted test template; contains `{files}` when the runner can take file arguments. */
  testTargeted?: string;
  /** Honest detection caveats (surfaced as onboarding warnings). */
  notes: string[];
  /** Other stacks that were also detected at the repo root (only the first is used). */
  extraStacks: string[];
}

type Detected = Omit<DetectedStack, "extraStacks">;

interface Ctx {
  repo: string;
  ref: string;
  files: string[];
  root: Set<string>;
  read: (file: string) => string | undefined;
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/* ------------------------------------------------------------------ node */

function detectPackageManager(ctx: Ctx, packageManagerField: unknown): PackageManager {
  if (ctx.root.has("pnpm-lock.yaml")) return "pnpm";
  if (ctx.root.has("yarn.lock")) return "yarn";
  if (ctx.root.has("bun.lock") || ctx.root.has("bun.lockb")) return "bun";
  if (ctx.root.has("package-lock.json") || ctx.root.has("npm-shrinkwrap.json")) return "npm";
  const m = /^(pnpm|yarn|bun|npm)@/.exec(typeof packageManagerField === "string" ? packageManagerField : "");
  return (m?.[1] as PackageManager | undefined) ?? "npm";
}

/** Rewrite an `npx`/`npm test` based template (from detectTestCommands) for the project's package manager. */
function forPm(template: string, pm: PackageManager): string {
  const exec = { npm: "npx", pnpm: "pnpm exec", yarn: "yarn", bun: "bunx" }[pm];
  return template.replace(/^npx /, `${exec} `).replace(/^npm test\b/, `${pm} test`);
}

function setupFor(ctx: Ctx, pm: PackageManager): string {
  switch (pm) {
    case "pnpm":
      return "pnpm install --frozen-lockfile";
    case "yarn":
      return ctx.root.has(".yarnrc.yml") ? "yarn install --immutable" : "yarn install --frozen-lockfile";
    case "bun":
      return "bun install";
    default:
      return ctx.root.has("package-lock.json") || ctx.root.has("npm-shrinkwrap.json") ? "npm ci" : "npm install";
  }
}

const E2E_RE = /\b(playwright|cypress|puppeteer|webdriver(?:io)?|wdio|selenium|detox|testcafe|nightwatch)\b/i;
const CHAIN_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:.-]+|\brun-[sp]\b|\bnpm-run-all\b|\bconcurrently\b/;
const FAST_TEST_SCRIPTS = ["test:unit", "test:ci", "unit", "test:fast"];

/**
 * When `scripts.test` runs a browser/e2e suite (directly or through a chain of scripts), prefer a fast unit script the
 * project already has. Returns the script name to use (or undefined) and a note naming the e2e part.
 */
export function preferFastTestScript(scripts: Readonly<Record<string, string>>): { script?: string; note?: string } {
  const test = scripts.test;
  if (!test) return {};
  const seen = new Set<string>();
  const expand = (name: string, depth: number): string => {
    if (depth > 4 || seen.has(name)) return "";
    seen.add(name);
    const body = scripts[name] ?? "";
    const refs = [...body.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g)].map((m) => m[1]!).filter((n) => n !== "test" && scripts[n]);
    const globs = [...body.matchAll(/\brun-[sp]\s+([^&|;]+)|\bnpm-run-all\s+(?:-[a-z-]+\s+)*([^&|;]+)/g)].flatMap((m) => (m[1] ?? m[2] ?? "").trim().split(/\s+/));
    const globRefs = globs.flatMap((g) => (g.includes("*") ? Object.keys(scripts).filter((k) => new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(k)) : scripts[g] ? [g] : []));
    return [body, ...[...refs, ...globRefs].map((r) => expand(r, depth + 1))].join("\n");
  };
  const full = expand("test", 0);
  const e2e = E2E_RE.exec(full)?.[1];
  if (!e2e) return {};
  const fast = FAST_TEST_SCRIPTS.find((n) => scripts[n] && !E2E_RE.test(scripts[n]!));
  const chained = CHAIN_RE.test(test) ? " (through a chain of scripts)" : "";
  return {
    ...(fast ? { script: fast } : {}),
    note: fast
      ? `"test" script runs a ${e2e} browser/e2e suite${chained}; using "${fast}" as the test command instead (override with --test-cmd)`
      : `"test" script runs a ${e2e} browser/e2e suite${chained} and there is no unit-only script; pass --test-cmd with a fast command`,
  };
}

interface CodegenRule {
  name: string;
  /** Committed file whose presence (anywhere unless it contains "/" or is root-only) triggers the rule. */
  marker: RegExp;
  /** Any of these dependencies must be present (empty = marker alone is enough). */
  deps: string[];
  /** Command, run with the package manager's exec prefix. */
  cmd: string;
}

/** Generic code generators whose output is usually gitignored and needed before typecheck/tests. Tool knowledge only. */
const CODEGEN_RULES: CodegenRule[] = [
  { name: "prisma", marker: /(^|\/)schema\.prisma$/, deps: ["prisma", "@prisma/client"], cmd: "npx prisma generate" },
  { name: "graphql-codegen", marker: /^codegen\.(?:ya?ml|ts|js|json)$/, deps: ["@graphql-codegen/cli"], cmd: "npx graphql-codegen" },
  { name: "buf", marker: /^buf\.gen\.ya?ml$/, deps: [], cmd: "npx buf generate" },
  { name: "openapi-generator", marker: /^openapitools\.json$/, deps: ["@openapitools/openapi-generator-cli"], cmd: "npx openapi-generator-cli generate" },
];

/** Codegen steps a fresh worktree needs, skipping any the install already runs (postinstall/prepare scripts). */
export function codegenSteps(files: readonly string[], deps: Readonly<Record<string, unknown>>, scripts: Readonly<Record<string, string>>, pm: PackageManager): Array<{ name: string; cmd: string }> {
  const lifecycle = `${scripts.postinstall ?? ""}\n${scripts.prepare ?? ""}\n${scripts.preinstall ?? ""}`;
  const out: Array<{ name: string; cmd: string }> = [];
  for (const r of CODEGEN_RULES) {
    if (!files.some((f) => r.marker.test(f))) continue;
    if (r.deps.length > 0 && !r.deps.some((d) => d in deps)) continue;
    const bin = r.cmd.split(" ")[1]!;
    if (lifecycle.includes(bin)) continue;
    // A script that already wraps the generator (e.g. "db:generate": "prisma generate") is used as is.
    const wrapped = Object.entries(scripts).find(([, body]) => body.trim() === r.cmd.replace(/^npx /, ""));
    out.push({ name: r.name, cmd: wrapped ? (pm === "npm" ? `npm run ${wrapped[0]}` : `${pm} run ${wrapped[0]}`) : forPm(r.cmd, pm) });
  }
  return out;
}

function detectNode(ctx: Ctx): Detected | undefined {
  const text = ctx.read("package.json");
  if (text === undefined) return undefined;
  const notes: string[] = [];
  let pkg: Record<string, unknown> = {};
  try {
    pkg = asRecord(JSON.parse(text));
  } catch {
    notes.push("package.json is not valid JSON; node commands could not be derived from it");
  }
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries(asRecord(pkg.scripts))) if (typeof v === "string") scripts[k] = v;
  const deps = { ...asRecord(pkg.dependencies), ...asRecord(pkg.devDependencies) };
  const pm = detectPackageManager(ctx, pkg.packageManager);
  const runScript = (name: string) => (name === "test" ? `${pm} test` : `${pm} run ${name}`);

  const out: Detected = { stack: "node", packageManager: pm, notes };
  if (Object.keys(deps).length > 0) out.setupCmd = setupFor(ctx, pm);
  const gen = codegenSteps(ctx.files, deps, scripts, pm);
  if (gen.length > 0 && out.setupCmd) {
    out.setupCmd = [out.setupCmd, ...gen.map((g) => g.cmd)].join(" && ");
    notes.push(`code generation added to setup (${gen.map((g) => g.name).join(", ")}): its output is not committed, so every fresh worktree needs it`);
  }

  // tests: reuse the eval detector for framework + targeted template
  const stub = /no test specified/i.test(scripts.test ?? "");
  const dt = detectTestCommands(ctx.repo, ctx.ref);
  const nodeDt = dt?.stack.startsWith("node/") && !(stub && dt.stack === "node/npm-test") ? dt : undefined;
  if (nodeDt) {
    out.stack = nodeDt.stack;
    out.test = scripts.test && !stub ? runScript("test") : forPm(nodeDt.full, pm);
    const fast = preferFastTestScript(scripts);
    if (fast.script) out.test = runScript(fast.script);
    if (fast.note) notes.push(fast.note);
    out.testTargeted = forPm(nodeDt.targeted, pm);
    if (nodeDt.note) notes.push(nodeDt.note);
  } else if (stub) {
    notes.push('package.json "test" script is the npm-init placeholder ("no test specified")');
  }

  if (scripts.build) out.build = runScript("build");
  const tc = ["typecheck", "type-check", "check-types", "tsc"].find((n) => scripts[n]);
  if (tc) out.typecheck = runScript(tc);
  else if ("typescript" in deps && ctx.root.has("tsconfig.json")) out.typecheck = forPm("npx tsc --noEmit", pm);
  if (scripts.lint) out.lint = runScript("lint");
  if ("eslint" in deps) {
    out.lintFix = forPm("npx eslint --fix --fix-type layout,problem {files}", pm);
    out.lintFile = forPm("npx eslint {files}", pm);
  }
  // Prettier counts only when the repo is configured for it (a dependency alone may be transitive tooling).
  const prettierCfg = [...ctx.root].some((f) => /^(\.prettierrc(\.(json|ya?ml|json5|js|cjs|mjs|toml))?|prettier\.config\.(js|cjs|mjs|ts))$/.test(f)) || "prettier" in pkg;
  if ("prettier" in deps && prettierCfg) out.format = forPm("npx prettier --write --ignore-unknown --log-level warn {files}", pm);
  return out;
}

/* ---------------------------------------------------------------- python */

function detectPython(ctx: Ctx): Detected | undefined {
  const marker = ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "pytest.ini", "tox.ini"].some((f) => ctx.root.has(f));
  const reqFiles = [...ctx.root].filter((f) => /^requirements[^/]*\.txt$/.test(f));
  const testFiles = ctx.files.filter((f) => /(^|\/)test_[^/]*\.py$|_test\.py$/.test(f));
  if (!marker && reqFiles.length === 0 && testFiles.length === 0) return undefined;

  const cfgText = ["pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml", ...reqFiles].map((f) => ctx.read(f) ?? "").join("\n");
  const pytestEvidence = ctx.root.has("pytest.ini") || ctx.files.some((f) => /(^|\/)conftest\.py$/.test(f)) || /pytest/i.test(cfgText);
  const notes: string[] = [];
  const out: Detected = { stack: "python", notes };

  const dt = detectTestCommands(ctx.repo, ctx.ref);
  if (pytestEvidence) {
    const pt = dt?.stack === "python/pytest" ? dt : { targeted: "python -m pytest -q {files}", full: "python -m pytest -q" };
    out.stack = "python/pytest";
    out.test = pt.full;
    out.testTargeted = pt.targeted;
  } else if (testFiles.length > 0) {
    out.stack = "python/unittest";
    out.test = "python -m unittest discover";
    out.testTargeted = "python -m unittest {files}";
    notes.push("no pytest configuration found; assuming stdlib unittest for test_*.py files");
  }
  // Every variant puts the virtualenv at <worktree>/.venv; runShell and the worker's bash put it first on PATH.
  if (ctx.root.has("uv.lock")) out.setupCmd = "uv sync --frozen";
  else if (ctx.root.has("poetry.lock")) {
    out.setupCmd = "poetry install --no-interaction";
    out.setupVars = { POETRY_VIRTUALENVS_IN_PROJECT: "1" };
  } else if (ctx.root.has("Pipfile.lock")) {
    out.setupCmd = "pipenv sync --dev";
    out.setupVars = { PIPENV_VENV_IN_PROJECT: "1" };
  } else if (reqFiles.includes("requirements.txt")) out.setupCmd = "python -m venv .venv && python -m pip --python .venv install -r requirements.txt";
  else if (ctx.root.has("pyproject.toml") || ctx.root.has("setup.py")) out.setupCmd = "python -m venv .venv && python -m pip --python .venv install -e .";

  if (ctx.root.has("ruff.toml") || ctx.root.has(".ruff.toml") || /\[tool\.ruff/.test(cfgText)) {
    out.lint = "ruff check .";
    out.lintFix = "ruff check --fix {files}";
    out.lintFile = "ruff check {files}";
    if (/\[tool\.ruff\.format\]|\[format\]/.test(cfgText) || ctx.read("ruff.toml")?.includes("[format]") || ctx.read(".ruff.toml")?.includes("[format]")) out.format = "ruff format {files}";
  }
  if (!out.format && /\[tool\.black\]/.test(cfgText)) out.format = "black -q {files}"; else if (ctx.root.has(".flake8") || /\[flake8\]/.test(cfgText)) out.lint = "flake8";
  if (ctx.root.has("mypy.ini") || /\[tool\.mypy\]|\[mypy\]/.test(cfgText)) out.typecheck = "mypy .";
  else if (ctx.root.has("pyrightconfig.json")) out.typecheck = "pyright";
  return out;
}

/* ------------------------------------------------------------ go / rust */

function detectGo(ctx: Ctx): Detected | undefined {
  if (!ctx.root.has("go.mod")) return undefined;
  const dt = detectTestCommands(ctx.repo, ctx.ref);
  const out: Detected = {
    stack: "go",
    setupCmd: "go mod download",
    build: "go build ./...",
    typecheck: "go vet ./...",
    test: dt?.stack === "go" ? dt.full : "go test ./...",
    testTargeted: dt?.stack === "go" ? dt.targeted : "go test ./...",
    notes: ["go targeted test run is the whole module (no {files} template)"],
    // gofmt is the universal Go style.
    format: "gofmt -w {files}",
  };
  if (ctx.root.has(".golangci.yml") || ctx.root.has(".golangci.yaml")) out.lint = "golangci-lint run";
  return out;
}

function detectRust(ctx: Ctx): Detected | undefined {
  if (!ctx.root.has("Cargo.toml")) return undefined;
  const dt = detectTestCommands(ctx.repo, ctx.ref);
  const out: Detected = {
    stack: "rust",
    build: "cargo build",
    typecheck: "cargo check",
    test: dt?.stack === "rust" ? dt.full : "cargo test",
    testTargeted: dt?.stack === "rust" ? dt.targeted : "cargo test",
    notes: ["cargo targeted test run is the whole crate (no {files} template)"],
  };
  if (ctx.root.has("clippy.toml") || ctx.root.has(".clippy.toml")) out.lint = "cargo clippy";
  return out;
}

/* -------------------------------------------------------------- Makefile */

function makeTargets(ctx: Ctx): Partial<Record<"build" | "typecheck" | "lint" | "test", string>> {
  const name = ["Makefile", "makefile", "GNUmakefile"].find((f) => ctx.root.has(f));
  if (!name) return {};
  const text = ctx.read(name) ?? "";
  const has = (t: string) => new RegExp(`^${t}\\s*:(?!=)`, "m").test(text);
  const out: Partial<Record<"build" | "typecheck" | "lint" | "test", string>> = {};
  if (has("test")) out.test = "make test";
  if (has("build")) out.build = "make build";
  if (has("lint")) out.lint = "make lint";
  if (has("typecheck")) out.typecheck = "make typecheck";
  return out;
}

/* ------------------------------------------------------------------ main */

/**
 * Detect stack and commands from the files committed at `ref` (never the working tree).
 * Composes `detectTestCommands` (eval) for framework/targeted templates and adds build/typecheck/lint/setup.
 */
export function detectStack(repo: string, ref: string, files: string[] = listCommittedFiles(repo, ref)): DetectedStack {
  const ctx: Ctx = {
    repo,
    ref,
    files,
    root: new Set(files.filter((f) => !f.includes("/"))),
    read: (f) => readCommitted(repo, ref, f),
  };
  const found = [detectNode(ctx), detectPython(ctx), detectGo(ctx), detectRust(ctx)].filter((d): d is Detected => d !== undefined);
  const make = makeTargets(ctx);
  const primary = found[0];
  const extraStacks = found.slice(1).map((d) => d.stack);

  if (!primary) {
    if (Object.keys(make).length > 0) return { stack: "generic/make", ...make, notes: [], extraStacks };
    const nested = files.filter((f) => /\/(package\.json|go\.mod|Cargo\.toml|pyproject\.toml)$/.test(f) && !/(^|\/)(node_modules|vendor)\//.test(f));
    const notes = nested.length > 0 ? [`stack manifests exist only in subdirectories (monorepo?): ${nested.slice(0, 5).join(", ")}; root-level detection does not cover them, configure commands manually`] : [];
    return { stack: "unknown", notes, extraStacks };
  }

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
