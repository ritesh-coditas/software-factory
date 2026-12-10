import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_PACKAGES, detectPackages, globToRegExp, workspaceGlobs } from "../src/onboard/detect/packages.ts";
import { PackageCfgSchema } from "../src/schemas/index.ts";
import { buildRepo } from "./eval-fixture.ts";

const tmps: string[] = [];
function repoWith(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-pk-"));
  tmps.push(dir);
  buildRepo(dir, [{ msg: "init", files }]);
  return dir;
}
const j = (o: unknown) => JSON.stringify(o, null, 2);
const NT_TEST = `import test from "node:test";\ntest("t", () => {});\n`;
afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

describe("globToRegExp / workspaceGlobs", () => {
  it("* is one segment, ** any depth, literals are escaped", () => {
    expect(globToRegExp("packages/*").test("packages/a")).toBe(true);
    expect(globToRegExp("packages/*").test("packages/a/b")).toBe(false);
    expect(globToRegExp("packages/**").test("packages/a/b")).toBe(true);
    expect(globToRegExp("apps/**/web").test("apps/web")).toBe(true);
    expect(globToRegExp("apps/**/web").test("apps/x/y/web")).toBe(true);
    expect(globToRegExp("./libs/a.b/").test("libs/a.b")).toBe(true);
    expect(globToRegExp("libs/a.b").test("libs/aXb")).toBe(false);
  });

  it("reads the array and object forms, pnpm-workspace.yaml (block and inline) and lerna.json", () => {
    const read = (m: Record<string, string>) => (f: string) => m[f];
    expect(workspaceGlobs(read({ "package.json": j({ workspaces: ["a/*", "b"] }) }))).toEqual(["a/*", "b"]);
    expect(workspaceGlobs(read({ "package.json": j({ workspaces: { packages: ["x/*"], nohoist: ["y"] } }) }))).toEqual(["x/*"]);
    expect(workspaceGlobs(read({ "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - \"libs/**\" # comment\n  - '!**/test/**'\nother:\n  - nope\n" }))).toEqual(["apps/*", "libs/**", "!**/test/**"]);
    expect(workspaceGlobs(read({ "pnpm-workspace.yaml": "packages: ['a/*', \"b/*\"]\n" }))).toEqual(["a/*", "b/*"]);
    expect(workspaceGlobs(read({ "lerna.json": j({ packages: ["p/*"] }) }))).toEqual(["p/*"]);
    expect(workspaceGlobs(read({ "lerna.json": j({ version: "1" }) }))).toEqual(["packages/*"]);
    expect(workspaceGlobs(read({ "package.json": "{not json" }))).toEqual([]);
  });
});

describe("detectPackages", () => {
  it("npm workspaces: each package gets its own stack and scripts (node:test and vitest), commands not_run, schema-valid", () => {
    const repo = repoWith({
      "package.json": j({ name: "mono", private: true, workspaces: ["packages/*"] }),
      "package-lock.json": "{}",
      "packages/a/package.json": j({ name: "@m/a", scripts: { test: "node --test" } }),
      "packages/a/a.test.js": NT_TEST,
      "packages/b/package.json": j({ name: "@m/b", scripts: { typecheck: "tsc --noEmit", lint: "eslint .", build: "tsc" }, devDependencies: { vitest: "^1" } }),
      "packages/b/b.test.ts": "export {};\n",
      "README.md": "x\n",
    });
    const r = detectPackages(repo, "HEAD");
    expect(r.packages.map((p) => p.root)).toEqual(["packages/a", "packages/b"]);
    for (const p of r.packages) expect(() => PackageCfgSchema.parse(p)).not.toThrow();
    const [a, b] = r.packages;
    expect(a).toMatchObject({ name: "@m/a", stack: "node/node:test" });
    expect(a!.commands.test).toMatchObject({ cmd: "npm test", baseline: "not_run" });
    expect(a!.commands.testTargeted).toBe("node --test {files}");
    expect(b).toMatchObject({ name: "@m/b", stack: "node/vitest" });
    expect(b!.commands.typecheck?.cmd).toBe("npm run typecheck");
    expect(b!.commands.lint?.cmd).toBe("npm run lint");
    expect(b!.commands.build?.cmd).toBe("npm run build");
    expect(b!.commands.testTargeted).toBe("npx vitest run {files}");
    expect(r.notes.join("\n")).toContain("repo root has its own manifest");
  });

  it("the package manager comes from the monorepo root lockfile (pnpm) and pnpm-workspace.yaml defines the roots; negation excludes", () => {
    const repo = repoWith({
      "package.json": j({ name: "mono", private: true }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - 'libs/**'\n  - '!libs/legacy'\n",
      "apps/web/package.json": j({ name: "web", scripts: { test: "vitest run", lint: "eslint ." }, devDependencies: { vitest: "^1" } }),
      "libs/core/deep/package.json": j({ name: "core-deep", scripts: { test: "node --test" } }),
      "libs/legacy/package.json": j({ name: "legacy", scripts: { test: "node --test" } }),
    });
    const r = detectPackages(repo, "HEAD");
    expect(r.packages.map((p) => p.root)).toEqual(["apps/web", "libs/core/deep"]);
    expect(r.packages[0]!.commands.test?.cmd).toBe("pnpm test");
    expect(r.packages[0]!.commands.lint?.cmd).toBe("pnpm run lint");
    expect(r.packages[0]!.commands.testTargeted).toBe("pnpm exec vitest run {files}");
  });

  it("object-form workspaces and lerna.json", () => {
    const a = repoWith({
      "package.json": j({ workspaces: { packages: ["modules/*"] } }),
      "modules/x/package.json": j({ name: "x", scripts: { test: "node --test" } }),
    });
    expect(detectPackages(a, "HEAD").packages.map((p) => p.root)).toEqual(["modules/x"]);
    const b = repoWith({
      "package.json": j({ name: "r" }),
      "lerna.json": j({ packages: ["pk/*"] }),
      "pk/y/package.json": j({ name: "y", scripts: { test: "node --test" } }),
    });
    expect(detectPackages(b, "HEAD").packages.map((p) => p.root)).toEqual(["pk/y"]);
  });

  it("mixed stacks without workspaces: python (pytest + ruff), go and rust crates in subdirs, each detected from its own files", () => {
    const repo = repoWith({
      "README.md": "x\n",
      "services/api/pyproject.toml": '[project]\nname = "api"\n[tool.pytest.ini_options]\n[tool.ruff]\n',
      "services/api/tests/test_a.py": "def test_a():\n    pass\n",
      "tools/cli/go.mod": "module example.com/cli\n\ngo 1.22\n",
      "tools/cli/main.go": "package main\n",
      "crates/lib/Cargo.toml": '[package]\nname = "libx"\n',
      "crates/lib/src/lib.rs": "\n",
    });
    const r = detectPackages(repo, "HEAD");
    expect(r.packages.map((p) => [p.root, p.stack, p.name])).toEqual([
      ["crates/lib", "rust", "libx"],
      ["services/api", "python/pytest", "api"],
      ["tools/cli", "go", "example.com/cli"],
    ]);
    expect(r.packages[1]!.commands.test?.cmd).toBe("python -m pytest -q");
    expect(r.packages[1]!.commands.lint?.cmd).toBe("ruff check .");
    expect(r.packages[1]!.commands.testTargeted).toBe("python -m pytest -q {files}");
    expect(r.packages[2]!.commands.build?.cmd).toBe("go build ./...");
  });

  it("ignores node_modules / vendor / dist / fixtures, packages nested inside a package, deep manifests, and manifests with no commands (with notes)", () => {
    const repo = repoWith({
      "packages/a/package.json": j({ name: "a", scripts: { test: "node --test" } }),
      "packages/a/demo/package.json": j({ name: "demo", scripts: { test: "node --test" } }),
      "packages/b/package.json": j({ name: "b" }), // no scripts: nothing to gate
      "node_modules/dep/package.json": j({ name: "dep", scripts: { test: "x" } }),
      "vendor/lib/go.mod": "module v\n",
      "dist/x/package.json": j({ name: "d", scripts: { test: "x" } }),
      "test/fixtures/proj/package.json": j({ name: "f", scripts: { test: "x" } }),
      "a/b/c/d/package.json": j({ name: "deep", scripts: { test: "node --test" } }),
    });
    const r = detectPackages(repo, "HEAD");
    expect(r.packages.map((p) => p.root)).toEqual(["packages/a"]);
    const notes = r.notes.join("\n");
    expect(notes).toContain("packages/a/demo is nested inside package packages/a");
    expect(notes).toMatch(/packages\/b: .*skipped/);
    expect(notes).toContain("deeper than 3 levels");
  });

  it("a plain single-package repo (and an empty one) yields no packages", () => {
    expect(detectPackages(repoWith({ "package.json": j({ scripts: { test: "node --test" } }), "src/a.js": "\n" }), "HEAD")).toEqual({ packages: [], notes: [] });
    expect(detectPackages(repoWith({ "README.md": "x\n" }), "HEAD").packages).toEqual([]);
  });

  it("an explicit workspace glob can reach deeper than the nested-manifest depth", () => {
    const repo = repoWith({
      "package.json": j({ workspaces: ["a/b/c/*"] }),
      "a/b/c/d/package.json": j({ name: "d", scripts: { test: "node --test" } }),
    });
    expect(detectPackages(repo, "HEAD").packages.map((p) => p.root)).toEqual(["a/b/c/d"]);
  });

  it(`caps at ${MAX_PACKAGES} packages with a note`, () => {
    const files: Record<string, string> = { "package.json": j({ workspaces: ["pkgs/*"] }) };
    for (let i = 0; i < MAX_PACKAGES + 5; i++) files[`pkgs/p${String(i).padStart(2, "0")}/package.json`] = j({ name: `p${i}`, scripts: { test: "node --test" } });
    const r = detectPackages(repoWith(files), "HEAD");
    expect(r.packages).toHaveLength(MAX_PACKAGES);
    expect(r.notes.join("\n")).toContain(`more than ${MAX_PACKAGES} package roots`);
  });

  it("reads committed content only (a dirty working tree is ignored)", () => {
    const repo = repoWith({ "package.json": j({ workspaces: ["p/*"] }), "p/a/package.json": j({ name: "a", scripts: { test: "node --test" } }) });
    fs.writeFileSync(path.join(repo, "p", "a", "package.json"), j({ name: "a", scripts: { test: "echo dirty", lint: "x" } }));
    const a = detectPackages(repo, "HEAD").packages[0]!;
    expect(a.commands.lint).toBeUndefined();
  });
});
