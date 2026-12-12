import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildRepoMap, defaultRepoId, listRepos, loadRepoConfig, onboardRepo, repoConfigPath, saveRepoConfig, type CommandRunner } from "../src/onboard/index.ts";
import { RepoConfigSchema } from "../src/schemas/index.ts";
import { buildRepo, NOTEST_HISTORY, type Commit } from "./eval-fixture.ts";

// the dir name deliberately contains spaces (this machine's real paths do)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory onboard test "));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let counter = 0;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@example.com" };
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
/** Build a client repo (dir with spaces) whose branch is `main`; returns {dir, shas}. */
function client(commits: Commit[], name = "client repo"): { dir: string; shas: string[] } {
  const dir = path.join(tmp, `c${++counter}`, name);
  const shas = buildRepo(dir, commits);
  sh(dir, "branch", "-M", "main");
  return { dir, shas };
}
const files = (f: Record<string, string>): Commit[] => [{ msg: "init", files: f }];
const dataDir = () => fs.mkdtempSync(path.join(tmp, "data "));
const pkg = (o: Record<string, unknown>) => JSON.stringify({ name: "x", ...o }, null, 2) + "\n";
const ok = (tail = "") => ({ code: 0, timedOut: false, tail, ms: 1 });

interface Call {
  cmd: string;
  cwd: string;
  timeoutMs: number;
}
/** Injected runner: first matching rule wins; default = pass. Records calls. */
function fakeRun(rules: [RegExp, { code: number | null; timedOut?: boolean; tail?: string }][] = [], onCall?: (c: Call) => void) {
  const calls: Call[] = [];
  const run: CommandRunner = (cmd, cwd, timeoutMs) => {
    const c = { cmd, cwd, timeoutMs };
    calls.push(c);
    onCall?.(c);
    const hit = rules.find(([re]) => re.test(cmd))?.[1];
    return hit ? { code: hit.code, timedOut: hit.timedOut ?? false, tail: hit.tail ?? "", ms: 1 } : ok();
  };
  return { run, calls };
}

const NODE_TEST_PKG = pkg({ type: "module", scripts: { test: "node --test" } });
const PASSING = `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => assert.equal(1 + 1, 2));\n`;
const FAILING = `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("boom", () => assert.equal(1 + 1, 3));\n`;

describe("detection (no baseline)", () => {
  async function detect(f: Record<string, string>) {
    const { dir } = client(files(f));
    return onboardRepo({ sourcePath: dir, dataDir: dataDir() });
  }

  it("node + vitest + pnpm: scripts, setup, targeted template via pnpm", async () => {
    const c = await detect({
      "package.json": pkg({ devDependencies: { vitest: "^1", typescript: "^5" }, scripts: { test: "vitest run", typecheck: "tsc --noEmit", lint: "eslint .", build: "tsc" } }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      "tsconfig.json": "{}",
      "src/a.ts": "export const a = 1;\n",
      "test/a.test.ts": "export {};\n",
    });
    expect(c.stack).toBe("node/vitest");
    expect(c.setupCmd).toBe("pnpm install --frozen-lockfile");
    expect(c.commands.test?.cmd).toBe("pnpm test");
    expect(c.commands.typecheck?.cmd).toBe("pnpm run typecheck");
    expect(c.commands.lint?.cmd).toBe("pnpm run lint");
    expect(c.commands.build?.cmd).toBe("pnpm run build");
    expect(c.commands.testTargeted).toBe("pnpm exec vitest run {files}");
    expect(c.commands.test).toMatchObject({ baseline: "not_run", timeoutMs: 600_000 });
    expect(c.warnings.some((w) => /no lint|no typecheck|no tests/.test(w))).toBe(false);
  });

  it("lint auto-fix: detected from an eslint dependency (per package manager), overridable, can be disabled; never a gate", async () => {
    const withEslint = { "package.json": pkg({ devDependencies: { vitest: "^1", eslint: "^9" }, scripts: { test: "vitest run", lint: "eslint ." } }), "test/a.test.ts": "export {};\n" };
    const npm = await detect({ ...withEslint, "package-lock.json": "{}" });
    expect(npm.commands.lintFix).toBe("npx eslint --fix --fix-type layout,problem {files}");
    const pnpm = await detect({ ...withEslint, "pnpm-lock.yaml": "lockfileVersion: 9\n" });
    expect(pnpm.commands.lintFix).toBe("pnpm exec eslint --fix --fix-type layout,problem {files}");
    // a lint script alone (no eslint dependency) is not enough to guess the fixer
    const scriptOnly = await detect({ "package.json": pkg({ devDependencies: { vitest: "^1" }, scripts: { test: "vitest run", lint: "eslint ." } }), "test/a.test.ts": "export {};\n" });
    expect(scriptOnly.commands.lintFix).toBeUndefined();

    const { dir } = client(files({ ...withEslint, "package-lock.json": "{}" }));
    const over = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), lintFix: "npx eslint --fix --quiet {files}" });
    expect(over.commands.lintFix).toBe("npx eslint --fix --quiet {files}");
    expect(over.warnings.some((w) => /lint auto-fix overridden/.test(w))).toBe(true);
    const off = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), lintFix: null });
    expect(off.commands.lintFix).toBeUndefined();
    await expect(onboardRepo({ sourcePath: dir, dataDir: dataDir(), lintFix: "npx eslint --fix ." })).rejects.toThrow(/must contain \{files\}/);
  });

  it("re-onboarding keeps the approved brief and says so", async () => {
    const { dir } = client(files({ "package.json": pkg({ devDependencies: { vitest: "^1" }, scripts: { test: "vitest run" } }), "package-lock.json": "{}", "test/a.test.ts": "export {};\n" }));
    const dd = dataDir();
    const first = await onboardRepo({ sourcePath: dir, dataDir: dd });
    saveRepoConfig(dd, { ...first, brief: "## Layout\n- approved" });
    const again = await onboardRepo({ sourcePath: dir, dataDir: dd });
    expect(again.brief).toBe("## Layout\n- approved");
    expect(again.warnings.some((w) => /kept the existing repository brief/.test(w))).toBe(true);
  });

  it("formatter: detected only when the repo is configured for one (Prettier config, black, ruff format, Go)", async () => {
    const base = { "package.json": pkg({ devDependencies: { vitest: "^1", prettier: "^3" }, scripts: { test: "vitest run" } }), "package-lock.json": "{}", "test/a.test.ts": "export {};\n" };
    expect((await detect(base)).commands.format).toBeUndefined(); // a dependency alone may be transitive tooling
    expect((await detect({ ...base, ".prettierrc": "{}" })).commands.format).toBe("npx prettier --write --ignore-unknown --log-level warn {files}");
    expect((await detect({ ...base, "prettier.config.mjs": "export default {}\n" })).commands.format).toMatch(/prettier --write/);
    expect((await detect({ "pyproject.toml": "[tool.black]\nline-length = 100\n", "test_a.py": "def test_a():\n    pass\n" })).commands.format).toBe("black -q {files}");
    expect((await detect({ "go.mod": "module x\n\ngo 1.22\n", "a.go": "package x\n" })).commands.format).toBe("gofmt -w {files}");
  });

  it("package manager from lockfile and jest/mocha templates", async () => {
    const yarn = await detect({ "package.json": pkg({ devDependencies: { jest: "^29" }, scripts: { test: "jest" } }), "yarn.lock": "", "a.test.js": "" });
    expect(yarn.stack).toBe("node/jest");
    expect(yarn.setupCmd).toBe("yarn install --frozen-lockfile");
    expect(yarn.commands.testTargeted).toBe("yarn jest {files}");

    const npm = await detect({ "package.json": pkg({ devDependencies: { mocha: "^10" }, scripts: { test: "mocha" } }), "package-lock.json": "{}", "test/a.spec.js": "" });
    expect(npm.stack).toBe("node/mocha");
    expect(npm.setupCmd).toBe("npm ci");
    expect(npm.commands.test?.cmd).toBe("npm test");
    expect(npm.commands.testTargeted).toBe("npx mocha {files}");

    const bun = await detect({ "package.json": pkg({ dependencies: { left: "1" }, scripts: { test: "bun test" } }), "bun.lock": "", "a.test.ts": "" });
    expect(bun.setupCmd).toBe("bun install");
    expect(bun.commands.test?.cmd).toBe("bun test");
    expect(bun.warnings.some((w) => /targeted run assumes/.test(w))).toBe(true);
  });

  it("node:test with no deps needs no setup; tsc presence gives a typecheck command", async () => {
    const c = await detect({ "package.json": NODE_TEST_PKG, "test/a.test.js": PASSING });
    expect(c.stack).toBe("node/node:test");
    expect(c.setupCmd).toBeUndefined();
    expect(c.commands.testTargeted).toBe("node --test {files}");
    const ts = await detect({ "package.json": pkg({ devDependencies: { typescript: "^5" }, scripts: { test: "node --test" } }), "tsconfig.json": "{}", "test/a.test.js": PASSING });
    expect(ts.commands.typecheck?.cmd).toBe("npx tsc --noEmit");
  });

  it("npm-init placeholder test script counts as no tests", async () => {
    const c = await detect({ "package.json": pkg({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }), "index.js": "" });
    expect(c.commands.test).toBeUndefined();
    expect(c.warnings.some((w) => /no tests detected/.test(w))).toBe(true);
  });

  it("python: pytest with ruff/mypy, unittest fallback, no-tests", async () => {
    const py = await detect({ "pyproject.toml": "[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]\n", "pkg/__init__.py": "", "tests/test_a.py": "def test_a():\n    assert True\n" });
    expect(py.stack).toBe("python/pytest");
    expect(py.commands.test?.cmd).toBe("python -m pytest -q");
    expect(py.commands.testTargeted).toBe("python -m pytest -q {files}");
    expect(py.commands.lint?.cmd).toBe("ruff check .");
    expect(py.commands.typecheck?.cmd).toBe("mypy .");
    expect(py.setupCmd).toBe("python -m venv .venv && python -m pip --python .venv install -e .");

    const ut = await detect({ "requirements.txt": "requests\n", "tests/test_a.py": "import unittest\n" });
    expect(ut.stack).toBe("python/unittest");
    expect(ut.commands.test?.cmd).toBe("python -m unittest discover");
    expect(ut.setupCmd).toBe("python -m venv .venv && python -m pip --python .venv install -r requirements.txt");

    const none = await detect({ "pyproject.toml": "[project]\nname='x'\n", "x/__init__.py": "" });
    expect(none.stack).toBe("python");
    expect(none.commands.test).toBeUndefined();
    expect(none.warnings.some((w) => /no tests detected/.test(w))).toBe(true);
  });

  it("go, rust, Makefile, unknown, nested manifests", async () => {
    const go = await detect({ "go.mod": "module x\n", "main.go": "package main\n", "main_test.go": "package main\n" });
    expect(go).toMatchObject({ stack: "go", setupCmd: "go mod download" });
    expect(go.commands.test?.cmd).toBe("go test ./...");
    expect(go.commands.build?.cmd).toBe("go build ./...");
    expect(go.commands.typecheck?.cmd).toBe("go vet ./...");

    const rs = await detect({ "Cargo.toml": "[package]\nname='x'\n", "src/lib.rs": "" });
    expect(rs.stack).toBe("rust");
    expect(rs.commands.test?.cmd).toBe("cargo test");
    expect(rs.commands.typecheck?.cmd).toBe("cargo check");

    const mk = await detect({ Makefile: "build:\n\tcc main.c\n\ntest:\n\t./a.out\n", "main.c": "int main(){}\n" });
    expect(mk.stack).toBe("generic/make");
    expect(mk.commands.test?.cmd).toBe("make test");
    expect(mk.commands.build?.cmd).toBe("make build");

    const { dir } = client(NOTEST_HISTORY);
    const unk = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(unk.stack).toBe("unknown");
    expect(unk.commands).toEqual({});
    expect(unk.warnings.some((w) => /stack not recognised/.test(w))).toBe(true);

    const mono = await detect({ "packages/a/package.json": pkg({ scripts: { test: "x" } }), "README.md": "" });
    expect(mono.stack).toBe("unknown");
    expect(mono.warnings.some((w) => /subdirectories \(monorepo/.test(w))).toBe(true);
  });

  it("additional stacks are reported, not silently dropped", async () => {
    const c = await detect({ "package.json": NODE_TEST_PKG, "go.mod": "module x\n", "test/a.test.js": PASSING });
    expect(c.stack).toBe("node/node:test");
    expect(c.warnings.some((w) => /additional stacks.*go/.test(w))).toBe(true);
  });
});

describe("repo map", () => {
  it("counts committed files only, excluding vendored/generated dirs", async () => {
    const { dir } = client(
      files({
        "package.json": NODE_TEST_PKG,
        "src/a.ts": "",
        "src/b/c.ts": "",
        "src/colocated.test.ts": "",
        "test/a.test.ts": "",
        "test/deep/x.test.ts": "",
        "node_modules/x/index.js": "",
        "vendor/y.go": "",
        "dist/o.js": "",
        "README.md": "",
        "docs/guide.md": "",
        ".gitignore": "",
      }),
    );
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.map.fileCount).toBe(9); // package.json + 5 ts + README + guide + .gitignore
    expect(c.map.byExtension).toEqual({ ".json": 1, ".ts": 5, ".md": 2, "(none)": 1 });
    expect(c.map.topDirs).toEqual(["docs", "src", "test"]);
    expect(c.map.testDirs).toEqual(["src", "test"]); // test/deep collapses into test; src holds a colocated test
    expect(c.map.sourceRoots).toEqual(["src"]);
  });

  it("infers source roots when there is no src/lib/app dir; root-level sources", () => {
    const m = buildRepoMap(["mylib/__init__.py", "mylib/core.py", "tests/test_core.py", "docs/x.md", "scripts/run.py", "setup.py"]);
    expect(m.sourceRoots).toEqual(["mylib"]);
    expect(m.testDirs).toEqual(["tests"]);
    expect(buildRepoMap(["main.go", "main_test.go"]).sourceRoots).toEqual(["."]);
    expect(buildRepoMap(["main.go", "main_test.go"]).testDirs).toEqual(["."]);
    expect(buildRepoMap(["a/b/__tests__/x.js", "a/b/__tests__/sub/y.js", "spec/z.rb"]).testDirs).toEqual(["a/b/__tests__", "spec"]);
    expect(buildRepoMap([])).toMatchObject({ fileCount: 0, sourceRoots: [], testDirs: [], topDirs: [] });
  });
});

describe("baseline with real commands (dependency-free node:test repo)", () => {
  it("records a passing baseline, runs on a history-free snapshot, cleans the temp dir", async () => {
    const { dir } = client(files({ "package.json": NODE_TEST_PKG, "test/a.test.js": PASSING }));
    const data = dataDir();
    const c = await onboardRepo({ sourcePath: dir, dataDir: data, runBaseline: true, timeouts: { test: 120_000 } });
    expect(c.commands.test?.baseline).toBe("pass");
    expect(c.commands.test?.baselineTail).toMatch(/pass/i);
    expect(c.warnings.some((w) => /baseline RED|TIMEOUT|not run/.test(w))).toBe(false);
    expect(fs.readdirSync(path.join(data, "tmp"))).toEqual([]);
  }, 120_000);

  it("records a pre-existing failure instead of hiding it", async () => {
    const { dir } = client(files({ "package.json": NODE_TEST_PKG, "test/a.test.js": FAILING }));
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), runBaseline: true, timeouts: { test: 120_000 } });
    expect(c.commands.test?.baseline).toBe("fail");
    expect(c.commands.test?.baselineTail).toMatch(/boom|not ok|fail/i);
    expect(c.warnings.some((w) => /baseline RED: test/.test(w))).toBe(true);
  }, 120_000);
});

describe("baseline with injected runner", () => {
  const FULL_PKG = pkg({
    dependencies: { left: "1" },
    scripts: { test: "node --test", build: "tsc", typecheck: "tsc --noEmit", lint: "eslint ." },
  });
  const fullRepo = () => client(files({ "package.json": FULL_PKG, "package-lock.json": "{}", "test/a.test.js": PASSING, "src/a.js": "" }));

  it("setup first, then build/typecheck/lint/test in a history-free snapshot; pass/fail/timeout recorded", async () => {
    const { dir } = fullRepo();
    const data = dataDir();
    const seen: { cmd: string; cwdExists: boolean; commits: number; hasPkg: boolean }[] = [];
    const big = "x".repeat(5000) + "END";
    const { run, calls } = fakeRun(
      [
        [/^npm run typecheck$/, { code: 2, tail: "error TS2322: bad" }],
        [/^npm run lint$/, { code: null, timedOut: true, tail: "still going" }],
        [/^npm run build$/, { code: 0, tail: big }],
      ],
      (c) =>
        seen.push({
          cmd: c.cmd,
          cwdExists: fs.existsSync(c.cwd),
          commits: Number(sh(c.cwd, "rev-list", "--count", "HEAD")),
          hasPkg: fs.existsSync(path.join(c.cwd, "package.json")),
        }),
    );
    const c = await onboardRepo({ sourcePath: dir, dataDir: data, runBaseline: true, run, timeouts: { test: 1234, lint: 777 } });

    expect(calls.map((x) => x.cmd)).toEqual(["npm ci", "npm run build", "npm run typecheck", "npm run lint", "npm test"]);
    expect(seen.every((s) => s.cwdExists && s.commits === 1 && s.hasPkg)).toBe(true);
    expect(calls.every((x) => x.cwd.startsWith(path.join(data, "tmp")))).toBe(true);
    expect(calls.find((x) => x.cmd === "npm test")?.timeoutMs).toBe(1234);

    expect(c.commands.build?.baseline).toBe("pass");
    expect(c.commands.build?.baselineTail).toHaveLength(2000);
    expect(c.commands.build?.baselineTail?.endsWith("END")).toBe(true);
    expect(c.commands.typecheck).toMatchObject({ baseline: "fail", baselineTail: "error TS2322: bad" });
    expect(c.commands.lint).toMatchObject({ baseline: "timeout", timeoutMs: 777 });
    expect(c.commands.test?.baseline).toBe("pass");
    expect(c.warnings.some((w) => /baseline RED: typecheck/.test(w))).toBe(true);
    expect(c.warnings.some((w) => /baseline TIMEOUT: lint/.test(w))).toBe(true);
    expect(c.warnings.some((w) => /baseline RED: (test|build)/.test(w))).toBe(false);
    // snapshot gone, client untouched
    expect(fs.readdirSync(path.join(data, "tmp"))).toEqual([]);
  });

  it("setup failure: commands are not_run and the failure is stated", async () => {
    const { dir } = fullRepo();
    const { run, calls } = fakeRun([[/^npm ci$/, { code: 1, tail: "ENOTFOUND registry" }]]);
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), runBaseline: true, run });
    expect(calls.map((x) => x.cmd)).toEqual(["npm ci"]);
    expect(c.commands.test?.baseline).toBe("not_run");
    expect(c.commands.build?.baseline).toBe("not_run");
    expect(c.warnings.some((w) => /setup `npm ci` failed.*NOT run.*ENOTFOUND/.test(w))).toBe(true);
  });

  it("a runner that throws is recorded as a failure, not a crash", async () => {
    const { dir } = client(files({ "package.json": NODE_TEST_PKG, "test/a.test.js": PASSING }));
    const c = await onboardRepo({
      sourcePath: dir,
      dataDir: dataDir(),
      runBaseline: true,
      run: () => {
        throw new Error("spawn exploded");
      },
    });
    expect(c.commands.test?.baseline).toBe("fail");
    expect(c.commands.test?.baselineTail).toMatch(/spawn exploded/);
  });

  it("async runners are supported; baseline not requested leaves not_run and says so", async () => {
    const { dir } = client(files({ "package.json": NODE_TEST_PKG, "test/a.test.js": PASSING }));
    const calls: string[] = [];
    const c1 = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), runBaseline: true, run: async (cmd) => (calls.push(cmd), ok("async ok")) });
    expect(c1.commands.test).toMatchObject({ baseline: "pass", baselineTail: "async ok" });
    const c2 = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), run: async (cmd) => (calls.push(`unexpected ${cmd}`), ok()) });
    expect(calls).toEqual(["npm test"]);
    expect(c2.commands.test?.baseline).toBe("not_run");
    expect(c2.warnings.some((w) => /baseline was not run/.test(w))).toBe(true);
  });

  it("linkDeps: junctions node_modules into the snapshot, skips setup, never damages the client's node_modules", async () => {
    const { dir } = fullRepo();
    const nm = path.join(dir, "node_modules");
    fs.mkdirSync(path.join(nm, "left"), { recursive: true });
    fs.writeFileSync(path.join(nm, "left", "marker.txt"), "keep me");
    const data = dataDir();
    const seenMarker: string[] = [];
    const { run, calls } = fakeRun([], (c) => seenMarker.push(fs.readFileSync(path.join(c.cwd, "node_modules", "left", "marker.txt"), "utf8")));
    const c = await onboardRepo({ sourcePath: dir, dataDir: data, runBaseline: true, linkDeps: true, run });
    expect(c.linkDeps).toBe(true);
    expect(calls.map((x) => x.cmd)).not.toContain("npm ci");
    expect(seenMarker.length).toBe(4);
    expect(new Set(seenMarker)).toEqual(new Set(["keep me"]));
    expect(c.warnings.some((w) => /linked from the client checkout/.test(w))).toBe(true);
    expect(fs.readFileSync(path.join(nm, "left", "marker.txt"), "utf8")).toBe("keep me");
    expect(fs.readdirSync(path.join(data, "tmp"))).toEqual([]);
  });

  it("linkDeps without a client node_modules falls back to setup", async () => {
    const { dir } = fullRepo();
    const { run, calls } = fakeRun();
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), runBaseline: true, linkDeps: true, run });
    expect(c.linkDeps).toBe(false);
    expect(calls[0]?.cmd).toBe("npm ci");
    expect(c.warnings.some((w) => /no node_modules/.test(w))).toBe(true);
  });
});

describe("warnings", () => {
  it("no tests / no typecheck / no lint", async () => {
    const { dir } = client(files({ "package.json": pkg({}), "index.js": "" }));
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.warnings.filter((w) => /no tests detected|no typecheck|no lint/.test(w))).toHaveLength(3);
  });

  it("test command but no test files", async () => {
    const { dir } = client(files({ "package.json": NODE_TEST_PKG, "index.js": "" }));
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.warnings.some((w) => /no test files were found/.test(w))).toBe(true);
  });

  it("empty tree (commit with no files) and huge repo", async () => {
    const dir = path.join(tmp, `c${++counter}`, "empty repo");
    fs.mkdirSync(dir, { recursive: true });
    sh(dir, "init", "-q", "-b", "main");
    sh(dir, "commit", "-q", "--allow-empty", "-m", "empty");
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.map.fileCount).toBe(0);
    expect(c.warnings.some((w) => /no files .*empty tree/.test(w))).toBe(true);

    const { dir: d2 } = client(files({ "package.json": NODE_TEST_PKG, "a.js": "", "b.js": "", "test/a.test.js": "" }));
    const h = await onboardRepo({ sourcePath: d2, dataDir: dataDir(), hugeRepoFiles: 2 });
    expect(h.warnings.some((w) => /huge repository \(4 files\)/.test(w))).toBe(true);
  });

  it("not a repo / no commits are hard errors", async () => {
    const plain = path.join(tmp, `c${++counter}`, "plain dir");
    fs.mkdirSync(plain, { recursive: true });
    await expect(onboardRepo({ sourcePath: plain, dataDir: dataDir() })).rejects.toThrow(/not a git repository/);
    const fresh = path.join(tmp, `c${++counter}`, "fresh");
    fs.mkdirSync(fresh, { recursive: true });
    sh(fresh, "init", "-q");
    await expect(onboardRepo({ sourcePath: fresh, dataDir: dataDir() })).rejects.toThrow(/no commits/);
    await expect(onboardRepo({ sourcePath: path.join(tmp, "nope"), dataDir: dataDir() })).rejects.toThrow(/not a directory/);
  });
});

describe("git state of the client checkout", () => {
  const two: Commit[] = [
    { msg: "one", files: { "package.json": NODE_TEST_PKG, "test/a.test.js": PASSING } },
    { msg: "two", files: { "src/two.js": "export const two = 2;\n" } },
  ];

  it("clean checkout on the default branch: no state warnings", async () => {
    const { dir, shas } = client(two);
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.defaultBranch).toBe("main");
    expect(c.headSha).toBe(shas[1]);
    expect(c.warnings.some((w) => /uncommitted|client checkout is on/.test(w))).toBe(false);
  });

  it("dirty working tree: warns and uses committed content only", async () => {
    const { dir, shas } = client(two);
    fs.writeFileSync(path.join(dir, "package.json"), pkg({ scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } })); // uncommitted edit
    fs.writeFileSync(path.join(dir, "untracked.txt"), "x");
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.headSha).toBe(shas[1]);
    expect(c.stack).toBe("node/node:test"); // the dirty vitest edit is ignored
    expect(c.map.fileCount).toBe(3);
    expect(c.warnings.some((w) => /2 uncommitted change\(s\).*only committed content/.test(w))).toBe(true);
  });

  it("detached HEAD: onboards the default branch tip and says the checkout differs", async () => {
    const { dir, shas } = client(two);
    sh(dir, "checkout", "-q", "--detach", shas[0] as string);
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.defaultBranch).toBe("main");
    expect(c.headSha).toBe(shas[1]);
    expect(c.warnings.some((w) => /detached HEAD/.test(w))).toBe(true);
  });

  it("feature branch checked out: onboards main, not the feature commit", async () => {
    const { dir, shas } = client(two);
    sh(dir, "checkout", "-q", "-b", "feature/x");
    fs.writeFileSync(path.join(dir, "wip.js"), "1");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-q", "-m", "wip");
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.defaultBranch).toBe("main");
    expect(c.headSha).toBe(shas[1]);
    expect(c.map.fileCount).toBe(3);
    expect(c.warnings.some((w) => /on branch "feature\/x"/.test(w))).toBe(true);
  });

  it("non-main/master single branch is taken as the default; explicit ref pins a commit", async () => {
    const { dir, shas } = client(two);
    sh(dir, "branch", "-m", "main", "weird-name");
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.defaultBranch).toBe("weird-name");
    expect(c.headSha).toBe(shas[1]);
    const pinned = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), ref: shas[0] as string });
    expect(pinned.headSha).toBe(shas[0]);
    expect(pinned.map.fileCount).toBe(2);
    expect(pinned.warnings.some((w) => /pinned to ref/.test(w))).toBe(true);
    const byBranch = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), ref: "weird-name" });
    expect(byBranch.defaultBranch).toBe("weird-name");
    await expect(onboardRepo({ sourcePath: dir, dataDir: dataDir(), ref: "no-such-ref" })).rejects.toThrow();
  });

  it("only detached HEAD and no branches at all is handled (default branch recorded as HEAD)", async () => {
    const { dir, shas } = client(two);
    sh(dir, "checkout", "-q", "--detach", shas[0] as string);
    sh(dir, "branch", "-D", "main");
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir() });
    expect(c.defaultBranch).toBe("HEAD");
    expect(c.headSha).toBe(shas[0]);
    expect(c.warnings.some((w) => /no named branch/.test(w))).toBe(true);
  });

  it("subdirectory path resolves to the repo root", async () => {
    const { dir } = client(two);
    const c = await onboardRepo({ sourcePath: path.join(dir, "src"), dataDir: dataDir() });
    expect(path.resolve(c.sourcePath).toLowerCase()).toBe(path.resolve(dir).toLowerCase());
    expect(c.warnings.some((w) => /inside a repository rooted at/.test(w))).toBe(true);
  });
});

describe("client checkout is never modified", () => {
  function fingerprint(dir: string): string {
    // read-only git (no optional locks) so that measuring cannot itself rewrite the index
    const ro = (...a: string[]) => execFileSync("git", ["--no-optional-locks", ...a], { cwd: dir, encoding: "utf8" }).trim();
    const out: string[] = [ro("status", "--porcelain"), ro("rev-parse", "HEAD"), ro("for-each-ref")];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else {
          const st = fs.statSync(p);
          out.push(`${path.relative(dir, p)}|${st.size}|${st.mtimeMs}`);
        }
      }
    };
    walk(dir); // includes .git (index, refs): onboarding must not touch any of it
    return out.sort().join("\n");
  }

  it("status, refs, index and every file (incl. .git) identical before/after, with baseline", async () => {
    const { dir } = client(files({ "package.json": NODE_TEST_PKG, "test/a.test.js": PASSING }));
    fs.writeFileSync(path.join(dir, "dirty.txt"), "uncommitted"); // untracked work must survive
    sh(dir, "status"); // settle any one-off index refresh before measuring
    const before = fingerprint(dir);
    const c = await onboardRepo({ sourcePath: dir, dataDir: dataDir(), runBaseline: true, run: fakeRun().run });
    expect(c.commands.test?.baseline).toBe("pass");
    expect(fingerprint(dir)).toBe(before);
    expect(fs.readFileSync(path.join(dir, "dirty.txt"), "utf8")).toBe("uncommitted");
  });
});

describe("persistence", () => {
  it("persists validated JSON at repos/<id>/repo.json and round-trips", async () => {
    const { dir } = client(files({ "package.json": NODE_TEST_PKG, "test/a.test.js": PASSING }));
    const data = dataDir();
    const c = await onboardRepo({ sourcePath: dir, repoId: "my-repo", dataDir: data, runBaseline: true, run: fakeRun().run });
    const file = path.join(data, "repos", "my-repo", "repo.json");
    expect(repoConfigPath(data, "my-repo")).toBe(file);
    expect(fs.existsSync(file)).toBe(true);
    expect(RepoConfigSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")))).toEqual(c);
    expect(loadRepoConfig(data, "my-repo")).toEqual(c);
    expect(loadRepoConfig(data, "other")).toBeUndefined();
    expect(fs.readdirSync(path.dirname(file))).toEqual(["repo.json"]); // no stray tmp files
    expect(c).toMatchObject({ repoId: "my-repo", name: "client repo", sourcePath: dir, headSha: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(new Date(c.onboardedAt).toString()).not.toBe("Invalid Date");
  });

  it("listRepos returns all onboarded repos sorted; re-onboarding overwrites", async () => {
    const data = dataDir();
    expect(listRepos(data)).toEqual([]);
    const a = client(files({ "package.json": NODE_TEST_PKG, "test/a.test.js": PASSING }), "a repo");
    const b = client(files({ "go.mod": "module b\n", "b.go": "package b\n" }), "b repo");
    await onboardRepo({ sourcePath: b.dir, repoId: "zz", dataDir: data });
    await onboardRepo({ sourcePath: a.dir, repoId: "aa", dataDir: data });
    expect(listRepos(data).map((r) => r.repoId)).toEqual(["aa", "zz"]);
    await onboardRepo({ sourcePath: a.dir, repoId: "aa", dataDir: data });
    expect(listRepos(data)).toHaveLength(2);
    fs.mkdirSync(path.join(data, "repos", "broken"), { recursive: true });
    fs.writeFileSync(path.join(data, "repos", "broken", "repo.json"), "{not json");
    expect(listRepos(data).map((r) => r.repoId)).toEqual(["aa", "zz"]);
    expect(() => loadRepoConfig(data, "broken")).toThrow();
  });

  it("repoId: default = sanitised name + path hash; unsafe ids are rejected", async () => {
    const a = client(files({ "a.js": "" }), "My Client_Repo!");
    const b = client(files({ "a.js": "" }), "My Client_Repo!");
    const ida = defaultRepoId(a.dir);
    expect(ida).toMatch(/^my-client_repo-[0-9a-f]{8}$/);
    expect(defaultRepoId(b.dir)).not.toBe(ida);
    expect(defaultRepoId(a.dir)).toBe(ida);
    const c = await onboardRepo({ sourcePath: a.dir, dataDir: dataDir() });
    expect(c.repoId).toBe(ida);
    for (const bad of ["../evil", "a/b", "a\\b", "", ".hidden", "x..y"]) await expect(onboardRepo({ sourcePath: a.dir, repoId: bad, dataDir: dataDir() })).rejects.toThrow(/invalid repoId/);
    expect(() => loadRepoConfig(dataDir(), "../etc")).toThrow(/invalid repoId/);
  });
});

describe("repo brief checks", async () => {
  const { briefProblems } = await import("../src/onboard/brief.ts");
  const files = ["src/renderer/routes.ts", "src/renderer/router.tsx", "tests/unit/renderer/navigation.test.ts", "package.json"];
  const tests = ["tests/unit/renderer/navigation.test.ts"];
  const good = "## Layout\n- routes in `src/renderer/routes.ts`, wired in `src/renderer/router.tsx`\n## Commands\n- `npm test`\n## Tests\n- `tests/unit` (node env): copy `tests/unit/renderer/navigation.test.ts`\n## Rules\n- no any";
  it("accepts a brief with the four sections, real paths and an exemplar test", () => {
    expect(briefProblems(good, files, tests)).toEqual([]);
  });
  it("rejects invented paths, missing sections, no exemplar, and oversize", () => {
    const p = briefProblems("## Layout\n- `src/pages/Bills.tsx`\n## Tests\n- none", files, tests).join("\n");
    expect(p).toMatch(/src\/pages\/Bills\.tsx` does not exist/);
    expect(p).toMatch(/missing section "## Commands"/);
    expect(p).toMatch(/at least one existing test file/);
    expect(briefProblems(good + "\nx".repeat(200), files, tests).join()).toMatch(/at most 150/);
  });
  it("does not flag import aliases or untracked build outputs (PharmaFlow brief session: @shared/money, release/win-unpacked)", () => {
    expect(briefProblems(good + "\n- import `@shared/money`; packaged app in `release/win-unpacked`", files, tests)).toEqual([]);
  });
});
