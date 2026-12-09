import { listCommittedFiles, readCommitted } from "../eval/gitutil.ts";
import { detectTestCommands } from "../eval/testcmd.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface DetectedStack {
  /** e.g. `node/vitest`, `python/pytest`, `go`, `rust`, `generic/make`, `unknown`. */
  stack: string;
  packageManager?: PackageManager;
  /** Dependency install command (only when the project actually has dependencies to install). */
  setupCmd?: string;
  build?: string;
  typecheck?: string;
  lint?: string;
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

  // tests: reuse the eval detector for framework + targeted template
  const stub = /no test specified/i.test(scripts.test ?? "");
  const dt = detectTestCommands(ctx.repo, ctx.ref);
  const nodeDt = dt?.stack.startsWith("node/") && !(stub && dt.stack === "node/npm-test") ? dt : undefined;
  if (nodeDt) {
    out.stack = nodeDt.stack;
    out.test = scripts.test && !stub ? runScript("test") : forPm(nodeDt.full, pm);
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
  if (reqFiles.includes("requirements.txt")) out.setupCmd = "python -m pip install -r requirements.txt";
  else if (ctx.root.has("pyproject.toml") || ctx.root.has("setup.py")) out.setupCmd = "python -m pip install -e .";

  if (ctx.root.has("ruff.toml") || ctx.root.has(".ruff.toml") || /\[tool\.ruff/.test(cfgText)) out.lint = "ruff check .";
  else if (ctx.root.has(".flake8") || /\[flake8\]/.test(cfgText)) out.lint = "flake8";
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
