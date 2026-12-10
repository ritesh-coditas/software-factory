#!/usr/bin/env node
/**
 * THIRD held-out (blind) batch of REAL failing output of the node-stack runners, for measuring the red classifier on unseen output.
 *
 * Usage: node scripts/red-capture/node-heldout3.mjs [--only vitest|node-test|tsc|npm] [--name <substring>]
 *
 * Writes test/fixtures/red-heldout3/node/<runner>/<name>.<label>.txt (line 1 `# exit: <code>`, then stdout+stderr as runShell sees it:
 * last 6000 chars, CI=1 FORCE_COLOR=0 NO_COLOR=1, secrets scrubbed, paths normalised). It never touches test/fixtures/red/** or red-heldout/**.
 *
 * Labels (decided ONLY from how the failing project was constructed; the classifier was not consulted or run):
 *   assertion : tests ran and an expectation failed, or a not-yet-existing symbol was CALLED (`x is not a function`)
 *   import    : the test file/module never ran: missing relative/alias/subpath/dynamic module, missing named export, top-level throw while loading.
 *               Mixed runs (one failure of a lesser kind + one import failure) are labelled `import` (worst reason present).
 *   syntax    : code does not parse/compile (JS/TS syntax errors, TS type errors)
 *   infra     : environment/config/runner/usage: missing bare dependency, no tests, bad flag/config/tsconfig, timeouts, missing script/command,
 *               ESM/CJS module-system mix, coverage threshold, unreachable service
 *   unknown   : an ordinary non-assertion exception thrown in a test body / hook / script (TypeError, ReferenceError, RangeError, ENOENT)
 * Runners: node:test (node 24), vitest and tsc (this repo's node_modules junction-linked into the throwaway project), npm 11 (offline).
 * Scenarios that exit 0 are skipped (no fixture). Re-running overwrites everything (outputs embed durations/versions).
 * Some scenarios deliberately make the 6000-char tail cut the decisive line (names containing `cut`).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = path.join(REPO, "test", "fixtures", "red-heldout3", "node");
const BASE = path.join(os.tmpdir(), "rc-node-heldout3");

const args = process.argv.slice(2);
const argOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const ONLY = argOf("--only");
const NAME = argOf("--name");

const L = (...lines) => lines.join("\n") + "\n";

/* ------------------------------------------------------------------ shared project pieces */

const PKG = (extra = {}) => JSON.stringify({ name: "p", version: "1.0.0", private: true, type: "module", ...extra }, null, 2) + "\n";
const MATH = L("export const add = (a, b) => a + b;", "export const double = (n) => n * 2;");
const USER = L('import { query } from "./db.js";', "export function saveUser(u) { return u; }", "export const unused = query;");
const DB = L("export function query(sql) { return [sql]; }");
/* a long multi-line diagnostic dump: pushes the first (decisive) line of a failure message out of the 6000-char tail */
const DUMP = 'Array.from({ length: 400 }, (_, i) => "dump line " + i + ": 0123456789 0123456789 0123456789").join(String.fromCharCode(10))';

/* vitest */
const VT = (...body) => L('import { test, expect } from "vitest";', ...body);
const VT_CONFIG = L('export default { cacheDir: ".vite-cache" };');
const vt = (name, kind, files, extra = {}) => ({
  runner: "vitest",
  name,
  kind,
  nm: true,
  cmd: "npx vitest run",
  files: { "package.json": PKG(), "vitest.config.mjs": VT_CONFIG, "src/math.js": MATH, ...files },
  ...extra,
});

/* node:test */
const NT = (...body) => L('import test from "node:test";', 'import assert from "node:assert/strict";', ...body);
const nt = (name, kind, files, extra = {}) => ({
  runner: "node-test",
  name,
  kind,
  nm: false,
  cmd: "node --test",
  files: { "package.json": PKG(), "src/math.js": MATH, ...files },
  ...extra,
});

/* tsc */
const TSCONFIG_OBJ = { compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ["src"] };
const TSCONFIG = JSON.stringify(TSCONFIG_OBJ, null, 2) + "\n";
const MATH_TS = L("export const add = (a: number, b: number): number => a + b;", "export interface User { id: number; name: string }");
const ts = (name, kind, files, extra = {}) => ({
  runner: "tsc",
  name,
  kind,
  nm: true,
  cmd: "npx tsc --noEmit",
  files: { "package.json": PKG(), "tsconfig.json": TSCONFIG, "src/math.ts": MATH_TS, ...files },
  ...extra,
});

/* npm wrapper */
const np = (name, kind, files, extra = {}) => ({
  runner: "npm",
  name,
  kind,
  nm: false,
  cmd: "npm test",
  files: { ...files },
  ...extra,
});
const NPM_NODE_TEST = { scripts: { test: "node --test" }, type: "module" };
const NPM_VITEST = { scripts: { test: "vitest run" } };

const S = [];

/* ================================================================== vitest */

/* ---- assertion */
S.push(
  vt("a-expect-assertions-count-mismatch", "assertion", {
    "test/a.test.js": VT('test("counts assertions", () => { expect.assertions(2); expect(1).toBe(1); });'),
  }),
  vt("a-called-with-object-diff", "assertion", {
    "test/a.test.js": L(
      'import { test, expect, vi } from "vitest";',
      'test("notify is called with the payload", () => {',
      "  const notify = vi.fn();",
      '  notify({ id: 1, tags: ["a", "b"], meta: { ok: true } });',
      '  expect(notify).toHaveBeenCalledWith({ id: 1, tags: ["a", "c"], meta: { ok: true } });',
      "});",
      'test("nth call", () => {',
      "  const f = vi.fn();",
      '  f("first"); f("second");',
      '  expect(f).toHaveBeenNthCalledWith(2, "third");',
      "});",
    ),
  }),
  vt("a-expect-poll-timeout", "assertion", {
    "test/a.test.js": VT('test("poll never reaches the value", async () => { let n = 0; await expect.poll(() => n++, { timeout: 300, interval: 50 }).toBe(100); });'),
  }),
  vt("a-test-each-table-failures", "assertion", {
    "test/a.test.js": L(
      'import { test, expect } from "vitest";',
      'import { add } from "../src/math.js";',
      "test.each([",
      "  [1, 1, 2],",
      "  [2, 3, 6],",
      "  [5, 5, 11],",
      '])("add(%i, %i) = %i", (a, b, expected) => { expect(add(a, b)).toBe(expected); });',
    ),
  }),
  vt("a-bail-first-of-two-failing-files", "assertion", {
    "test/a.test.js": VT('import { add } from "../src/math.js";', 'test("add a", () => { expect(add(1, 1)).toBe(3); });'),
    "test/b.test.js": VT('import { double } from "../src/math.js";', 'test("double b", () => { expect(double(2)).toBe(5); });'),
  }, { cmd: "npx vitest run --bail=1" }),
  /* decisive first line (the custom matcher message) is cut by the 6000-char tail */
  vt("a-custom-matcher-message-cut", "assertion", {
    "test/a.test.js": L(
      'import { test, expect } from "vitest";',
      "expect.extend({",
      "  toBeHealthy(received) {",
      '    return { pass: false, message: () => "expected service " + received + " to be healthy" + String.fromCharCode(10) + ' + DUMP + " };",
      "  },",
      "});",
      'test("service health", () => { expect("api").toBeHealthy(); });',
    ),
  }),
  vt("a-resolved-value-sequence", "assertion", {
    "test/a.test.js": L(
      'import { test, expect, vi } from "vitest";',
      'test("sums two async reads", async () => {',
      "  const read = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);",
      "  expect((await read()) + (await read())).toBe(4);",
      "});",
    ),
  }),
);

/* ---- import */
S.push(
  /* the factory throws while the mocked module is loaded, the test body never ran; unsure between import and unknown */
  vt("i-mock-factory-throws-on-load", "import", {
    "src/db.js": DB,
    "src/user.js": USER,
    "test/a.test.js": L(
      'import { test, expect, vi } from "vitest";',
      'vi.mock("../src/db.js", () => { throw new Error("mock factory exploded"); });',
      'import { saveUser } from "../src/user.js";',
      'test("saves", () => { expect(saveUser({ a: 1 })).toEqual({ a: 1 }); });',
    ),
  }),
  /* hoisted vi.mock factory reads a top-level const (TDZ ReferenceError while loading); unsure between import and unknown */
  vt("i-mock-factory-reads-top-level-const", "import", {
    "src/db.js": DB,
    "src/user.js": USER,
    "test/a.test.js": L(
      'import { test, expect, vi } from "vitest";',
      "const fakeQuery = () => [];",
      'vi.mock("../src/db.js", () => ({ query: fakeQuery }));',
      'import { saveUser } from "../src/user.js";',
      'test("saves", () => { expect(saveUser({ a: 1 })).toEqual({ a: 1 }); });',
    ),
  }),
  vt("i-ts-inline-type-and-value-import-missing-file", "import", {
    "test/a.test.ts": VT('import { type Config, loadConfig } from "../src/config.js";', 'test("loads", () => { const c: Config = loadConfig(); expect(c).toBeDefined(); });'),
  }),
  vt("i-top-level-await-import-missing", "import", {
    "test/a.test.js": VT('const mod = await import("../src/ghost.js");', 'test("ghost", () => { expect(mod.default).toBe(1); });'),
  }),
  vt("i-alias-points-to-missing-directory", "import", {
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", resolve: { alias: { "@": "./src-does-not-exist" } } };'),
    "test/a.test.js": VT('import { util } from "@/util.js";', 'test("u", () => { expect(util()).toBe(1); });'),
  }),
);

/* ---- syntax */
S.push(
  vt("s-duplicate-private-field", "syntax", {
    "test/a.test.js": VT("class A { #x = 1; #x = 2; }", 'test("a", () => { expect(new A()).toBeDefined(); });'),
  }),
  vt("s-unterminated-template-literal", "syntax", {
    "test/a.test.js": VT('const s = `never closed;', 'test("a", () => { expect(s).toBeDefined(); });'),
  }),
  vt("s-ts-unclosed-type-literal", "syntax", {
    "test/a.test.ts": VT("type Shape = { a: number; b: string;", 'test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("s-optional-chain-assignment", "syntax", {
    "test/a.test.js": VT("const o = {};", "o?.a = 1;", 'test("a", () => { expect(o).toBeDefined(); });'),
  }),
);

/* ---- infra */
S.push(
  vt("f-coverage-v8-provider-not-installed", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --coverage.enabled --coverage.provider=v8" }),
  vt("f-pool-flag-invalid", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --pool=banana" }),
  vt("f-dir-flag-missing-directory", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --dir ./not-a-directory" }),
  vt("f-environment-flag-unknown", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --environment=nonexistent-env" }),
  vt("f-config-flag-file-missing", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --config ./config/does-not-exist.mjs" }),
  vt("f-projects-entry-missing", "infra", {
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", test: { projects: ["./packages/ghost"] } };'),
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }),
  /* a real ECONNREFUSED from net.connect in beforeAll (the database is not running); unsure between infra and unknown */
  vt("f-before-all-service-unreachable", "infra", {
    "test/a.test.js": L(
      'import { test, expect, beforeAll } from "vitest";',
      'import net from "node:net";',
      "beforeAll(async () => {",
      "  await new Promise((resolve, reject) => {",
      '    const s = net.connect(1, "127.0.0.1");',
      '    s.once("connect", resolve);',
      '    s.once("error", reject);',
      "  });",
      "});",
      'test("a", () => { expect(1).toBe(1); });',
    ),
  }),
  vt("f-timeout-with-retry-flags", "infra", {
    "test/a.test.js": VT('test("sleeps too long", async () => { await new Promise((r) => setTimeout(r, 1000)); expect(1).toBe(1); });'),
  }, { cmd: "npx vitest run --retry=2 --testTimeout=100" }),
  vt("f-browser-mode-provider-missing", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --browser.enabled --browser.name=chromium" }),
);

/* ---- unknown (ordinary exception in a test body / hook) */
S.push(
  vt("u-before-all-throws-typeerror", "unknown", {
    "test/a.test.js": L('import { test, expect, beforeAll } from "vitest";', "beforeAll(() => { const cfg = undefined; cfg.url.trim(); });", 'test("a", () => { expect(1).toBe(1); });'),
  }),
  /* vi.spyOn on a property that does not exist throws a plain Error from the vitest API; unsure between unknown and assertion */
  vt("u-spy-on-missing-property", "unknown", {
    "test/a.test.js": L('import { test, expect, vi } from "vitest";', 'test("spy", () => { const obj = {}; vi.spyOn(obj, "nonexistent"); expect(1).toBe(1); });'),
  }),
  vt("u-awaited-rejection-in-body", "unknown", {
    "src/users.js": L("export async function findUser(id) { throw new Error(`user ${id} not found`); }"),
    "test/a.test.js": VT('import { findUser } from "../src/users.js";', 'test("finds a user", async () => { const u = await findUser(42); expect(u.name).toBe("ada"); });'),
  }),
  vt("u-test-each-second-row-typeerror", "unknown", {
    "test/a.test.js": VT('test.each([[{ a: { b: 1 } }], [{}]])("reads a.b of %j", (o) => { expect(o.a.b).toBeDefined(); });'),
  }),
);

/* ================================================================== node:test */

/* ---- assertion */
S.push(
  nt("a-mock-fn-arguments-diff", "assertion", {
    "test/a.test.js": NT('test("calls with args", (t) => {', "  const fn = t.mock.fn();", '  fn("a", { n: 1 });', '  assert.deepEqual(fn.mock.calls[0].arguments, ["a", { n: 2 }]);', "});"),
  }),
  nt("a-throws-regex-mismatch", "assertion", {
    "test/a.test.js": NT('test("throws a network error", () => { assert.throws(() => { throw new Error("disk full"); }, /^network/); });'),
  }),
  /* t.plan() count mismatch is reported by the test runner, not as an AssertionError; still an expectation (assertion count) that was not met */
  nt("a-plan-count-mismatch", "assertion", {
    "test/a.test.js": NT('test("plans two", (t) => { t.plan(2); t.assert.equal(1, 1); });'),
  }),
  nt("a-loop-generated-subtests", "assertion", {
    "test/a.test.js": NT(
      'test("table", async (t) => {',
      "  const rows = [[1, 1, 2], [2, 2, 5], [3, 3, 7]];",
      "  for (const [a, b, expected] of rows) {",
      "    await t.test(`add ${a}+${b}`, () => { assert.equal(a + b, expected); });",
      "  }",
      "});",
    ),
  }),
  nt("a-after-each-hook-assertion", "assertion", {
    "test/a.test.js": L(
      'import { describe, it, afterEach } from "node:test";',
      'import assert from "node:assert/strict";',
      'describe("suite", () => {',
      "  let count = 0;",
      "  afterEach(() => { assert.equal(count, 3); });",
      '  it("one", () => { count += 1; });',
      '  it("two", () => { count += 1; });',
      "});",
    ),
  }),
  /* the decisive first line of the failure message is cut by the 6000-char tail */
  nt("a-assert-fail-long-message-cut", "assertion", {
    "test/a.test.js": NT('test("health", () => { assert.fail("service api unhealthy" + String.fromCharCode(10) + ' + DUMP + "); });"),
  }),
);

/* ---- import */
S.push(
  nt("i-subpath-import-target-missing", "import", {
    "package.json": PKG({ imports: { "#util": "./src/util.js" } }),
    "test/a.test.js": NT('import { x } from "#util";', 'test("a", () => { assert.equal(x, 1); });'),
  }),
  /* ERR_PACKAGE_IMPORT_NOT_DEFINED: an unmapped #specifier; unsure between import and infra (package config) */
  nt("i-subpath-import-not-defined", "import", {
    "package.json": PKG({ imports: { "#util": "./src/math.js" } }),
    "test/a.test.js": NT('import { x } from "#helpers";', 'test("a", () => { assert.equal(x, 1); });'),
  }),
  nt("i-top-level-await-import-missing", "import", {
    "test/a.test.js": NT('const mod = await import("../src/ghost.js");', 'test("a", () => { assert.ok(mod); });'),
  }),
  /* circular import: TDZ ReferenceError while the modules load, the test body never ran; unsure between import and unknown */
  nt("i-circular-import-tdz", "import", {
    "src/a.js": L('import { b } from "./b.js";', "export const a = b + 1;"),
    "src/b.js": L('import { a } from "./a.js";', "export const b = a + 1;"),
    "test/a.test.js": NT('import { a } from "../src/a.js";', 'test("a", () => { assert.equal(a, 2); });'),
  }),
);

/* ---- syntax */
S.push(
  nt("s-ts-decorator-unsupported", "syntax", {
    "test/a.test.ts": L('import test from "node:test";', "function dec(t: unknown) { return t; }", "@dec", "class A {}", 'test("a", () => { void new A(); });'),
  }),
  nt("s-unclosed-block-comment", "syntax", { "test/a.test.js": L('import test from "node:test";', "/* this comment is never closed", 'test("a", () => {});') }),
  nt("s-duplicate-constructor", "syntax", {
    "test/a.test.js": L('import test from "node:test";', "class A { constructor() {} constructor() {} }", 'test("a", () => { void new A(); });'),
  }),
  nt("s-satisfies-in-js-file", "syntax", { "test/a.test.js": L('import test from "node:test";', "const o = { a: 1 } satisfies object;", 'test("a", () => { void o; });') }),
);

/* ---- infra */
S.push(
  nt("f-strip-types-disabled-ts-file", "infra", {
    "test/a.test.ts": NT('test("a", () => { assert.equal(1, 1); });'),
  }, { cmd: "node --no-experimental-strip-types --test test/a.test.ts" }),
  /* __dirname is not defined in ES module scope, thrown inside a test body; labelled infra (module-system mix) although a body exception, unsure */
  nt("f-dirname-in-esm-test-body", "infra", {
    "test/a.test.js": NT('test("a", () => { assert.ok(__dirname.length > 0); });'),
  }),
  nt("f-coverage-threshold-not-met", "infra", {
    "src/part.js": L("export function used() { return 1; }", "export function neverCalled() {", "  const a = 1;", "  const b = 2;", "  const c = 3;", "  return a + b + c;", "}"),
    "test/a.test.js": NT('import { used } from "../src/part.js";', 'test("a", () => { assert.equal(used(), 1); });'),
  }, { cmd: "node --test --experimental-test-coverage --test-coverage-lines=100" }),
  nt("f-shard-flag-invalid", "infra", { "test/a.test.js": NT('test("a", () => {});') }, { cmd: "node --test --test-shard=abc" }),
  nt("f-exit-code-set-by-passing-test", "infra", { "test/a.test.js": NT('test("a", () => { process.exitCode = 2; });') }),
  /* an installed dependency whose package.json main points at a missing file; unsure between infra (broken dependency) and import */
  nt("f-installed-package-main-missing", "infra", {
    "node_modules/brokenlib/package.json": JSON.stringify({ name: "brokenlib", version: "1.0.0", type: "module", main: "./lib/nope.js" }),
    "test/a.test.js": NT('import lib from "brokenlib";', 'test("a", () => { assert.ok(lib); });'),
  }),
);

/* ---- unknown */
S.push(
  /* t.mock.timers.tick() without enable(): a plain Error from the runner API thrown in the body; unsure between unknown and infra */
  nt("u-mock-timers-tick-without-enable", "unknown", { "test/a.test.js": NT('test("a", (t) => { t.mock.timers.tick(10); });') }),
  /* a worker thread crashes with a TypeError that the test re-throws via the error event */
  nt("u-worker-thread-crash-rethrown", "unknown", {
    "test/a.test.js": L(
      'import test from "node:test";',
      'import { Worker } from "node:worker_threads";',
      'test("worker", async () => {',
      '  const w = new Worker("null.boom()", { eval: true });',
      '  await new Promise((resolve, reject) => { w.once("error", reject); w.once("exit", resolve); });',
      "});",
    ),
  }),
  nt("u-after-each-hook-throws-typeerror", "unknown", {
    "test/a.test.js": L('import { describe, it, afterEach } from "node:test";', 'describe("s", () => {', '  afterEach(() => { const x = undefined; x.release(); });', '  it("a", () => {});', "});"),
  }),
  nt("u-stack-overflow-rangeerror", "unknown", {
    "test/a.test.js": NT("function f() { return f() + 1; }", 'test("recursion", () => { f(); });'),
  }),
);

/* ================================================================== tsc */

/* ---- syntax (type errors) */
S.push(
  ts("s-undefined-not-assignable-to-param", "syntax", {
    "src/a.ts": L("function greet(name: string): string { return `hi ${name}`; }", "declare const maybe: string | undefined;", "export const r = greet(maybe);"),
  }),
  ts("s-not-all-code-paths-return-a-value", "syntax", {
    "tsconfig.json": JSON.stringify({ ...TSCONFIG_OBJ, compilerOptions: { ...TSCONFIG_OBJ.compilerOptions, noImplicitReturns: true } }),
    "src/a.ts": L("export function sign(n: number): string {", '  if (n > 0) return "+";', '  if (n < 0) return "-";', "}"),
  }),
  ts("s-overload-no-match", "syntax", {
    "src/a.ts": L("function f(a: string): string;", "function f(a: number): number;", "function f(a: string | number) { return a; }", "export const r = f(true);"),
  }),
  /* isolatedDeclarations demands an explicit return type: a compile error, not a type mismatch; unsure between syntax and infra (option) */
  ts("s-isolated-declarations-needs-annotation", "syntax", {
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", strict: true, declaration: true, isolatedDeclarations: true, emitDeclarationOnly: true, outDir: "dist", skipLibCheck: true, types: [] }, include: ["src"] }),
    "src/a.ts": L("export function make() { return { a: 1 }; }"),
  }, { cmd: "npx tsc -p tsconfig.json" }),
  ts("s-abstract-class-instantiation", "syntax", {
    "src/a.ts": L("abstract class Shape { abstract area(): number; }", "export const s = new Shape();"),
  }),
);

/* ---- import */
S.push(
  ts("i-paths-mapping-target-missing", "import", {
    "tsconfig.json": JSON.stringify({ ...TSCONFIG_OBJ, compilerOptions: { ...TSCONFIG_OBJ.compilerOptions, module: "esnext", moduleResolution: "bundler", baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } } }),
    "src/a.ts": L('import { util } from "@lib/util";', "export const r = util();"),
  }),
  /* TS6053: a triple-slash reference to a file that does not exist; unsure between import and infra */
  ts("i-triple-slash-reference-missing", "import", {
    "src/a.ts": L('/// <reference path="./nope.d.ts" />', "export const y = 1;"),
  }),
  /* mixed + cut: the only missing-module error is the FIRST of ~90 diagnostics and falls out of the 6000-char tail, leaving only type errors; worst reason present is import */
  ts("i-first-missing-module-then-many-type-errors-cut", "import", {
    "src/aaa.ts": L('import { gone } from "./gone.js";', "export const g = gone;"),
    "src/zzz.ts": Array.from({ length: 90 }, (_, i) => `export const value${i}: number = "string value number ${i} that is not a number at all";`).join("\n") + "\n",
  }),
);

/* ---- infra */
S.push(
  ts("f-root-dir-does-not-contain-sources", "infra", {
    "tsconfig.json": JSON.stringify({ ...TSCONFIG_OBJ, compilerOptions: { ...TSCONFIG_OBJ.compilerOptions, rootDir: "./lib" } }),
    "lib/keep.ts": L("export const k = 1;"),
    "src/a.ts": L("export const y = 1;"),
  }),
  ts("f-referenced-project-not-composite", "infra", {
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/core" }] }),
    "packages/core/tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2022", module: "nodenext", strict: true, outDir: "dist", types: [] }, include: ["src"] }),
    "packages/core/src/index.ts": L("export const core = 1;"),
  }, { cmd: "npx tsc -b" }),
  ts("f-out-file-option-removed", "infra", {
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2022", module: "nodenext", outFile: "out.js", types: [] }, include: ["src"] }),
    "src/a.ts": L("export const y = 1;"),
  }),
  /* ESM syntax under module commonjs + verbatimModuleSyntax: the compiler flags the source files, but the cause is the config; unsure between infra and syntax */
  ts("f-verbatim-module-syntax-with-commonjs", "infra", {
    "package.json": PKG({ type: "commonjs" }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2022", module: "commonjs", verbatimModuleSyntax: true, noEmit: true, types: [] }, include: ["src"] }),
    "src/a.ts": L("export const y = 1;"),
  }),
);

/* ================================================================== npm wrappers */

const WS_ROOT = (extra = {}) => JSON.stringify({ name: "root", version: "1.0.0", private: true, workspaces: ["packages/*"], ...extra }, null, 2) + "\n";
const WS_PKG = (name, scripts) => JSON.stringify({ name, version: "1.0.0", private: true, type: "module", ...(scripts ? { scripts } : {}) }, null, 2) + "\n";

S.push(
  np("u-pretest-script-throws-typeerror", "unknown", {
    "package.json": PKG({ scripts: { pretest: 'node -e "null.boom()"', test: "node --test" } }),
    "test/a.test.js": NT('test("a", () => {});'),
  }),
  np("a-posttest-assertion-fails", "assertion", {
    "package.json": PKG({ scripts: { test: "node --test test/unit", posttest: "node --test test/post" } }),
    "test/unit/a.test.js": NT('test("unit ok", () => { assert.equal(1, 1); });'),
    "test/post/b.test.js": NT('test("post check", () => { assert.deepEqual({ built: true }, { built: false }); });'),
  }),
  np("i-pretest-build-script-missing-module", "import", {
    "package.json": PKG({ scripts: { pretest: "node scripts/build.mjs", test: "node --test" } }),
    "scripts/build.mjs": L('import { bundle } from "./bundle-helper.mjs";', "bundle();"),
    "test/a.test.js": NT('test("a", () => {});'),
  }),
  np("s-build-script-syntax-error", "syntax", {
    "package.json": PKG({ scripts: { build: "node scripts/build.mjs" } }),
    "scripts/build.mjs": L("const out = ;", 'console.log("built", out);'),
  }, { cmd: "npm run build" }),
  np("f-workspaces-member-without-test-script", "infra", {
    "package.json": WS_ROOT({ scripts: { test: "echo root" } }),
    "packages/a/package.json": WS_PKG("a"),
  }, { cmd: "npm test --workspaces" }),
  np("a-workspace-vitest-assertion", "assertion", {
    "package.json": WS_ROOT(),
    "packages/a/package.json": WS_PKG("a", { test: "vitest run" }),
    "packages/a/vitest.config.mjs": VT_CONFIG,
    "packages/a/src/math.js": MATH,
    "packages/a/test/a.test.js": VT('import { add } from "../src/math.js";', 'test("add", () => { expect(add(2, 2)).toBe(5); });'),
  }, { nm: true, cmd: "npm test -w packages/a" }),
  np("f-workspace-name-unknown", "infra", {
    "package.json": WS_ROOT({ scripts: { test: "echo root" } }),
    "packages/a/package.json": WS_PKG("a", { test: "echo a" }),
  }, { cmd: "npm test -w nope" }),
  /* the test script is a malformed shell line (`&& &&`); labelled infra (script/config) although the shell reports a syntax error, unsure */
  np("f-script-shell-syntax-error", "infra", {
    "package.json": PKG({ scripts: { test: "node --test && && echo done" } }),
    "test/a.test.js": NT('test("a", () => {});'),
  }),
  /* the custom matcher's first line (decisive) is cut by the tail, npm's ELIFECYCLE trailer follows */
  np("a-vitest-custom-matcher-message-cut", "assertion", {
    "package.json": PKG(NPM_VITEST),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": L(
      'import { test, expect } from "vitest";',
      "expect.extend({",
      "  toBeHealthy(received) {",
      '    return { pass: false, message: () => "expected service " + received + " to be healthy" + String.fromCharCode(10) + ' + DUMP + " };",
      "  },",
      "});",
      'test("service health", () => { expect("api").toBeHealthy(); });',
    ),
  }, { nm: true }),
  np("u-check-script-reads-missing-config", "unknown", {
    "package.json": PKG({ scripts: { test: "node scripts/check.mjs" } }),
    "scripts/check.mjs": L('import fs from "node:fs";', 'const cfg = JSON.parse(fs.readFileSync("config/app.json", "utf8"));', "console.log(cfg);"),
  }),
  np("i-workspace-vitest-missing-module", "import", {
    "package.json": WS_ROOT(),
    "packages/a/package.json": WS_PKG("a", { test: "vitest run" }),
    "packages/a/vitest.config.mjs": VT_CONFIG,
    "packages/a/test/a.test.js": VT('import { ghost } from "../src/ghost.js";', 'test("g", () => { expect(ghost()).toBe(1); });'),
  }, { nm: true, cmd: "npm test -w packages/a" }),
);

/* ------------------------------------------------------------------ runner (mirrors runShell in src/eval/gitutil.ts) */

function scrubEnv(env) {
  const secretName = /(KEY|TOKEN|SECRET|PASSW(OR)?D|CREDENTIAL|AUTH|COOKIE|SESSION)/i;
  const exact = /^(NVIDIA_|OPENROUTER_|OPENAI_|ANTHROPIC_|TOGETHER_|FIREWORKS_|GITHUB_|GH_|GITLAB_|JIRA_|AWS_|AZURE_|GOOGLE_|NPM_)/i;
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (secretName.test(k) || exact.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function runLikeRunShell(cmd, cwd, timeoutMs, extra = {}) {
  const base = scrubEnv(process.env);
  for (const k of Object.keys(base)) if (/^(npm_|NODE_OPTIONS$|VITEST|INIT_CWD$)/i.test(k)) delete base[k];
  const r = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...base, ...extra, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const timedOut = r.error !== undefined && r.error.code === "ETIMEDOUT";
  return { code: timedOut ? null : r.status, tail: out.slice(-6000) };
}

function normalisePaths(text, pairs) {
  let t = text;
  for (const [from, to] of pairs) {
    const styles = [
      [from, to],
      [from.replace(/\\/g, "/"), to.replace(/\\/g, "/")],
      [from.replace(/\\/g, "\\\\"), to.replace(/\\/g, "\\\\")],
    ];
    for (const [a, b] of styles) {
      const re = new RegExp(a.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"), "gi");
      t = t.replace(re, b);
    }
  }
  return t;
}

function removeLinkSafely(p) {
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return;
  } catch {
    return;
  }
  try {
    fs.rmdirSync(p); // removes the junction itself, never the target's contents
  } catch {
    try {
      fs.unlinkSync(p);
    } catch {
      /* leave it */
    }
  }
}

function cleanProject(dir) {
  removeLinkSafely(path.join(dir, "node_modules"));
  if (fs.existsSync(path.join(dir, "node_modules")) && fs.lstatSync(path.join(dir, "node_modules")).isSymbolicLink()) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (e) {
    console.log(`note: could not remove ${dir}: ${e.code}`);
  }
}

const pairs = [
  [BASE, "C:\\work\\rc"],
  [REPO, "C:\\repo"],
  [os.homedir(), "C:\\Users\\dev"],
  [os.tmpdir(), "C:\\Temp"],
];

fs.mkdirSync(BASE, { recursive: true });
const repoNm = path.join(REPO, "node_modules");
const nmBefore = fs.readdirSync(repoNm).length;
const counts = {};
const byLabel = {};
let skipped = 0;
const seen = new Set();

for (const s of S) {
  const key = `${s.runner}/${s.name}`;
  if (seen.has(key)) throw new Error(`duplicate scenario ${key}`);
  seen.add(key);
  if (ONLY && s.runner !== ONLY) continue;
  if (NAME && !s.name.includes(NAME)) continue;
  const dir = path.join(BASE, `${s.runner}-${s.name}`);
  if (fs.existsSync(dir)) cleanProject(dir);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, content] of Object.entries(s.files)) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  }
  if (s.nm) fs.symlinkSync(repoNm, path.join(dir, "node_modules"), "junction");
  let r;
  try {
    r = runLikeRunShell(s.cmd, dir, 90_000, s.runner === "npm" ? { npm_config_cache: path.join(BASE, "npm-cache") } : {});
  } finally {
    cleanProject(dir);
  }
  if (r.code === 0) {
    skipped++;
    console.log(`SKIP ${key}: exit 0 (not a failure, no fixture written)`);
    continue;
  }
  const file = path.join(OUT, s.runner, `${s.name}.${s.kind}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# exit: ${r.code}\n${normalisePaths(r.tail, pairs)}`);
  counts[s.runner] = (counts[s.runner] ?? 0) + 1;
  const lk = `${s.runner}/${s.kind}`;
  byLabel[lk] = (byLabel[lk] ?? 0) + 1;
  console.log(`ok   ${key}.${s.kind} (exit ${r.code}, ${r.tail.length} chars)`);
}

const nmAfter = fs.readdirSync(repoNm).length;
console.log("\ncaptured:", JSON.stringify(counts), "skipped:", skipped);
console.log("by label:", JSON.stringify(byLabel, null, 1));
if (nmBefore !== nmAfter) {
  console.error(`WARNING: this repo's node_modules entry count changed (${nmBefore} -> ${nmAfter})`);
  process.exitCode = 1;
}
