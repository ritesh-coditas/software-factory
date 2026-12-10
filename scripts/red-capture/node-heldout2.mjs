#!/usr/bin/env node
/**
 * SECOND held-out (blind) batch of REAL failing output of the node-stack runners, for measuring the red classifier on unseen output.
 *
 * Usage: node scripts/red-capture/node-heldout2.mjs [--only vitest|node-test|tsc|npm] [--name <substring>]
 *
 * Writes test/fixtures/red-heldout/node/<runner>/<name>.<label>.txt (line 1 `# exit: <code>`, then stdout+stderr as runShell sees it:
 * last 6000 chars, CI=1 FORCE_COLOR=0 NO_COLOR=1, secrets scrubbed, paths normalised). It never touches test/fixtures/red/**.
 *
 * Labels (decided ONLY from how the failing project was constructed; the classifier was not consulted or run):
 *   assertion : tests ran and an expectation failed, or a not-yet-existing symbol was CALLED (`x is not a function`, README rule)
 *   import    : the test file/module never ran: missing relative/alias/dynamic module, missing named export, top-level throw while loading.
 *               Mixed runs (one assertion failure + one import failure in different files) are labelled `import` (worst reason present).
 *   syntax    : code does not parse/compile (JS/TS syntax errors, TS type errors, invalid JSON import)
 *   infra     : environment/config/runner/usage: missing bare dependency, no tests, bad flag/config/tsconfig, timeouts, missing script/command,
 *               ESM/CJS module-system mix, process.exit in a test, unhandled rejection raised outside any assertion
 *   unknown   : an ordinary non-assertion exception thrown in a test body / hook (TypeError, ReferenceError, runtime JSON SyntaxError, ENOENT)
 * Runners: node:test (node 24), vitest and tsc (this repo's node_modules junction-linked into the throwaway project), npm 11 (offline).
 * Scenarios that exit 0 are skipped (no fixture). Re-running overwrites everything (outputs embed durations/versions).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = path.join(REPO, "test", "fixtures", "red-heldout", "node");
const BASE = path.join(os.tmpdir(), "rc-node-heldout2");

const args = process.argv.slice(2);
const argOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const ONLY = argOf("--only");
const NAME = argOf("--name");

const L = (...lines) => lines.join("\n") + "\n";

/* ------------------------------------------------------------------ shared project pieces */

const PKG = (extra = {}) => JSON.stringify({ name: "p", version: "1.0.0", private: true, type: "module", ...extra }, null, 2) + "\n";
const MATH = L("export const add = (a, b) => a + b;", "export const double = (n) => n * 2;");
const CART = L("export function total(items) {", "  return items.reduce((sum, i) => sum + i.price, 0);", "}");
const SLUG = L("export function slugify(s) {", '  return s.toLowerCase().replace(/ /g, "-");', "}");
const COUNTER = L("export class Counter {", "  constructor() { this.n = 0; }", "  inc() { this.n += 1; }", "}");
const USER = L('import { query } from "./db.js";', "export function saveUser(u) { return u; }", "export const unused = query;");
const DB = L("export function query(sql) { return [sql]; }");
const FETCHER = L("export async function getUser(id) { return { id }; }");
const GREET = L("export const greet = (n) => n;");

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
const TT = (...body) => L('import { test, expect } from "vitest";', ...body);

/* npm wrapper */
const np = (name, kind, files, extra = {}) => ({
  runner: "npm",
  name,
  kind,
  nm: false,
  cmd: "npm test",
  files: { "src/math.js": MATH, ...files },
  ...extra,
});
const NPM_NODE_TEST = { scripts: { test: "node --test" }, type: "module" };
const NPM_VITEST = { scripts: { test: "vitest run" } };

const S = [];

/* ================================================================== vitest */

/* ---- assertion */
S.push(
  vt("a-cart-quantity-new-behaviour", "assertion", {
    "src/cart.js": CART,
    "test/cart.test.js": L(
      'import { describe, it, expect } from "vitest";',
      'import { total } from "../src/cart.js";',
      'describe("cart total", () => {',
      '  it("honours quantity", () => {',
      "    expect(total([{ price: 10, qty: 2 }, { price: 5, qty: 1 }])).toBe(25);",
      "  });",
      "});",
    ),
  }),
  vt("a-it-each-template-table", "assertion", {
    "src/slug.js": SLUG,
    "test/slug.test.js": L(
      'import { describe, it, expect } from "vitest";',
      'import { slugify } from "../src/slug.js";',
      'describe("slugify", () => {',
      "  it.each`",
      "    input | output",
      '    ${"Hello World"} | ${"hello-world"}',
      '    ${"Hello, World!"} | ${"hello-world"}',
      '    ${"  Trim me  "} | ${"trim-me"}',
      "  `('slugify($input)', ({ input, output }) => {",
      "    expect(slugify(input)).toBe(output);",
      "  });",
      "});",
    ),
  }),
  vt("a-tostrictequal-class-instance", "assertion", {
    "src/counter.js": COUNTER,
    "test/counter.test.js": VT('import { Counter } from "../src/counter.js";', 'test("fresh counter", () => { expect(new Counter()).toStrictEqual({ n: 0 }); });'),
  }),
  vt("a-vi-mock-factory-not-called", "assertion", {
    "src/db.js": DB,
    "src/user.js": USER,
    "test/user.test.js": L(
      'import { test, expect, vi } from "vitest";',
      'vi.mock("../src/db.js", () => ({ query: vi.fn() }));',
      'import { query } from "../src/db.js";',
      'import { saveUser } from "../src/user.js";',
      'test("saveUser writes to the db", () => {',
      '  saveUser({ name: "ada" });',
      '  expect(query).toHaveBeenCalledWith("INSERT INTO users");',
      "});",
    ),
  }),
  vt("a-rejects-wrong-error-class", "assertion", {
    "src/validate.js": L("export async function validate(n) {", '  if (n < 0) throw new RangeError("negative");', "  return n;", "}"),
    "test/validate.test.js": VT('import { validate } from "../src/validate.js";', 'test("rejects with TypeError", async () => { await expect(validate(-1)).rejects.toBeInstanceOf(TypeError); });'),
  }),
  vt("a-snapshot-object-mismatch", "assertion", {
    "test/render.test.js": L('import { describe, it, expect } from "vitest";', 'describe("renders", () => { it("matches", () => { expect({ title: "New", tags: ["a", "b", "c"], nested: { ok: false } }).toMatchSnapshot(); }); });'),
    "test/__snapshots__/render.test.js.snap": L(
      "// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html",
      "",
      "exports[`renders > matches 1`] = `",
      "{",
      '  "nested": {',
      '    "ok": true,',
      "  },",
      '  "tags": [',
      '    "a",',
      '    "b",',
      "  ],",
      '  "title": "Old",',
      "}",
      "`;",
    ),
  }),
  vt("a-fake-timers-set-interval", "assertion", {
    "test/a.test.js": L(
      'import { test, expect, vi } from "vitest";',
      'test("ticks three times", async () => {',
      "  vi.useFakeTimers();",
      "  const spy = vi.fn();",
      "  setInterval(spy, 100);",
      "  await vi.advanceTimersByTimeAsync(250);",
      "  expect(spy).toHaveBeenCalledTimes(3);",
      "  vi.useRealTimers();",
      "});",
    ),
  }),
  vt("a-unicode-emoji-names", "assertion", {
    "test/a.test.js": VT('test("greets in 日本語 🎉", () => { expect("こんにちは 🎉").toBe("こんにちは 🎊"); });', 'test("✅ passes", () => { expect(1).toBe(1); });'),
  }),
  vt("a-huge-array-diff", "assertion", {
    "test/a.test.js": VT('test("big arrays", () => { expect(Array.from({ length: 2000 }, (_, i) => i)).toEqual(Array.from({ length: 2000 }, (_, i) => (i === 1500 ? -1 : i))); });'),
  }),
  vt("a-spy-console-log", "assertion", {
    "src/greet.js": GREET,
    "test/a.test.js": L(
      'import { test, expect, vi } from "vitest";',
      'import { greet } from "../src/greet.js";',
      'test("logs a greeting", () => {',
      '  const spy = vi.spyOn(console, "log").mockImplementation(() => {});',
      '  greet("ada");',
      '  expect(spy).toHaveBeenCalledWith("hello ada");',
      "});",
    ),
  }),
  vt("a-todo-skip-and-one-failure", "assertion", {
    "test/a.test.js": VT('test.todo("later");', 'test.skip("skipped", () => { expect(1).toBe(2); });', 'test("real", () => { expect("a".toUpperCase()).toBe("b"); });'),
  }),
  vt("a-async-new-field-missing", "assertion", {
    "src/fetcher.js": FETCHER,
    "test/a.test.js": VT('import { getUser } from "../src/fetcher.js";', 'test("user has a name", async () => { expect(await getUser(1)).toMatchObject({ id: 1, name: "Ada" }); });'),
  }),
  vt("a-throw-inline-snapshot", "assertion", {
    "test/a.test.js": VT('test("throws", () => { expect(() => { throw new Error("x"); }).toThrowErrorMatchingInlineSnapshot(`[Error: y]`); });'),
  }),
  vt("a-verbose-nested-three-levels", "assertion", {
    "src/cart.js": CART,
    "test/a.test.js": L(
      'import { describe, it, expect } from "vitest";',
      'import { total } from "../src/cart.js";',
      'describe("shop", () => { describe("cart", () => { describe("total", () => {',
      '  it("empty", () => { expect(total([])).toBe(0); });',
      '  it("one", () => { expect(total([{ price: 3 }])).toBe(4); });',
      '  it("discount", () => { expect(total([{ price: 10 }])).toBe(9); });',
      "}); }); });",
    ),
  }, { cmd: "npx vitest run --reporter=verbose" }),
  vt("a-missing-export-typeof-check", "assertion", {
    "test/a.test.js": VT('import { subtract } from "../src/math.js";', 'test("subtract exists", () => { expect(typeof subtract).toBe("function"); });'),
  }),
  /* ambiguous: README rule says calling a not-yet-existing symbol is assertion; classified like a TypeError a rival reading would call unknown */
  vt("a-constructor-not-yet-exported", "assertion", {
    "test/a.test.js": VT('import { Calculator } from "../src/math.js";', 'test("calc", () => { expect(new Calculator().add(1, 2)).toBe(3); });'),
  }),
  vt("a-test-todo-only-and-failing-sibling-file", "assertion", {
    "test/a.test.js": VT('test.todo("not yet");'),
    "test/b.test.js": VT('import { double } from "../src/math.js";', 'test("double", () => { expect(double(4)).toBe(9); });'),
  }),
);

/* ---- import */
S.push(
  vt("i-mock-missing-module-no-factory", "import", {
    "test/a.test.js": L('import { test, expect, vi } from "vitest";', 'vi.mock("../src/ghost.js");', 'import { ghost } from "../src/ghost.js";', 'test("g", () => { expect(ghost()).toBe(1); });'),
  }),
  vt("i-barrel-reexports-missing-file", "import", {
    "src/index.js": L('export * from "./missing.js";', "export const a = 1;"),
    "test/a.test.js": VT('import { a } from "../src/index.js";', 'test("a", () => { expect(a).toBe(1); });'),
  }),
  vt("i-template-dynamic-import-missing", "import", {
    "test/a.test.js": VT('test("loads the plugin", async () => { const name = "plugin"; const m = await import(`../src/${name}.js`); expect(m.default).toBeDefined(); });'),
  }),
  vt("i-ts-js-extension-no-source", "import", {
    "test/a.test.ts": VT('import { run } from "../src/service.js";', 'test("run", () => { expect(run()).toBe(1); });'),
  }),
  /* mixed run: a.test.js asserts wrongly, b.test.js cannot load; worst reason present is import */
  vt("i-mixed-assertion-and-missing-import", "import", {
    "test/a.test.js": VT('import { add } from "../src/math.js";', 'test("add", () => { expect(add(1, 1)).toBe(3); });'),
    "test/b.test.js": VT('import { helper } from "../src/helper.js";', 'test("helper", () => { expect(helper()).toBe(1); });'),
  }),
  vt("i-import-actual-missing", "import", {
    "test/a.test.js": L('import { test, expect, vi } from "vitest";', 'test("actual", async () => { const m = await vi.importActual("../src/ghost.js"); expect(m).toBeDefined(); });'),
  }),
  vt("i-css-import-missing", "import", {
    "test/a.test.js": VT('import "../src/style.css";', 'test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("i-aliased-nested-package-path-missing", "import", {
    "test/a.test.js": VT('import { thing } from "../src/lib/deep/thing.js";', 'test("a", () => { expect(thing).toBe(1); });'),
  }),
);

/* ---- syntax */
S.push(
  vt("s-jsx-in-js-test", "syntax", {
    "test/a.test.js": VT('const el = <div className="x">hi</div>;', 'test("a", () => { expect(el).toBeDefined(); });'),
  }),
  vt("s-duplicate-declaration", "syntax", {
    "test/a.test.js": VT("const total = 1;", "const total = 2;", 'test("a", () => { expect(total).toBe(2); });'),
  }),
  vt("s-await-in-non-async-callback", "syntax", {
    "test/a.test.js": VT('test("a", () => { const v = await Promise.resolve(1); expect(v).toBe(1); });'),
  }),
  vt("s-invalid-json-import", "syntax", {
    "src/data.json": '{ "a": 1,, }\n',
    "test/a.test.js": VT('import data from "../src/data.json";', 'test("a", () => { expect(data.a).toBe(1); });'),
  }),
  vt("s-ts-arrow-missing-paren", "syntax", {
    "test/a.test.ts": VT("const f = (a: number => a;", 'test("a", () => { expect(f(1)).toBe(1); });'),
  }),
  vt("s-source-default-export-broken", "syntax", {
    "src/bad.js": L("export default function( {", "  return 1;", "}"),
    "test/a.test.js": VT('import f from "../src/bad.js";', 'test("a", () => { expect(f()).toBe(1); });'),
  }),
  vt("s-extra-closing-brace-and-emoji", "syntax", {
    "test/a.test.js": VT('test("a 🎉", () => { expect(1).toBe(1); } });'),
  }),
);

/* ---- infra */
S.push(
  vt("f-describe-without-tests", "infra", { "test/a.test.js": L('import { describe } from "vitest";', 'describe("empty", () => {});') }),
  vt("f-include-pattern-mismatch", "infra", {
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", test: { include: ["spec/**/*.spec.js"] } };'),
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("f-coverage-provider-flag", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --coverage.enabled --coverage.provider=istanbul" }),
  vt("f-global-setup-throws", "infra", {
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", test: { globalSetup: ["./global.js"] } };'),
    "global.js": L('export default function setup() { throw new Error("global setup failed to start the database"); }'),
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("f-fake-timers-hang-timeout", "infra", {
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", test: { testTimeout: 300 } };'),
    "test/a.test.js": L('import { test, expect, vi } from "vitest";', 'test("waits on a faked timer", async () => { vi.useFakeTimers(); await new Promise((r) => setTimeout(r, 100)); expect(1).toBe(1); });'),
  }),
  vt("f-process-exit-zero-in-test", "infra", { "test/a.test.js": VT('test("bails", () => { process.exit(0); });') }),
  vt("f-config-imports-missing-plugin", "infra", {
    "vitest.config.mjs": L('import plugin from "vite-plugin-nonexistent-xyz";', "export default { plugins: [plugin()] };"),
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("f-cjs-test-requires-vitest", "infra", {
    "test/a.test.cjs": L('const { test, expect } = require("vitest");', 'test("a", () => { expect(1).toBe(1); });'),
  }),
  /* ESM/CJS mix: a type:module test calls require(); labelled infra (module-system config) although it is thrown in a test body */
  vt("f-esm-test-uses-require", "infra", {
    "test/a.test.js": VT('test("reads", () => { const fs = require("node:fs"); expect(typeof fs.readFileSync).toBe("function"); });'),
  }),
  vt("f-setup-file-imports-missing-module", "infra", {
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", test: { setupFiles: ["./setup.js"] } };'),
    "setup.js": L('import "./not-there.js";'),
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("f-custom-reporter-missing", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --reporter=nonexistent-reporter-xyz" }),
  vt("f-shard-invalid", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --shard=abc" }),
  vt("f-unhandled-rejection-with-failure-free-run", "infra", {
    "test/a.test.js": VT('test("fires and forgets", async () => { (async () => { throw new TypeError("async side effect failed"); })(); await new Promise((r) => setTimeout(r, 20)); expect(1).toBe(1); });'),
  }),
  vt("f-only-todo-tests", "infra", { "test/a.test.js": VT('test.todo("one");', 'test.todo("two");') }),
);

/* ---- unknown (ordinary exception in a test body) */
S.push(
  vt("u-null-property-access", "unknown", { "test/a.test.js": VT('test("a", () => { const cfg = undefined; expect(cfg.value).toBe(1); });') }),
  vt("u-runtime-json-parse-error", "unknown", {
    "src/parse.js": L("export const parse = (s) => JSON.parse(s);"),
    "test/a.test.js": VT('import { parse } from "../src/parse.js";', 'test("parses", () => { expect(parse("{ nope")).toEqual({}); });'),
  }),
  vt("u-reference-error-in-body", "unknown", { "test/a.test.js": VT('test("a", () => { expect(undeclaredHelper(1)).toBe(1); });') }),
  vt("u-async-map-of-undefined", "unknown", {
    "src/list.js": L("export async function names(rows) { return rows.map((r) => r.name); }"),
    "test/a.test.js": VT('import { names } from "../src/list.js";', 'test("names", async () => { expect(await names(undefined)).toEqual([]); });'),
  }),
  vt("u-readfile-enoent-in-body", "unknown", {
    "test/a.test.js": L('import { test, expect } from "vitest";', 'import fs from "node:fs";', 'test("reads fixture", () => { expect(fs.readFileSync("fixtures/input.txt", "utf8")).toContain("x"); });'),
  }),
  vt("u-before-each-throws-typeerror", "unknown", {
    "test/a.test.js": L('import { test, expect, beforeEach } from "vitest";', "beforeEach(() => { null.boom(); });", 'test("a", () => { expect(1).toBe(1); });'),
  }),
);

/* ================================================================== node:test */

/* ---- assertion */
S.push(
  nt("a-cart-quantity-new-behaviour", "assertion", {
    "src/cart.js": CART,
    "test/cart.test.js": NT('import { total } from "../src/cart.js";', 'test("honours quantity", () => { assert.equal(total([{ price: 10, qty: 2 }, { price: 5, qty: 1 }]), 25); });'),
  }),
  nt("a-deep-strict-long-diff", "assertion", {
    "test/a.test.js": NT(
      'test("big", () => {',
      '  const a = Array.from({ length: 800 }, (_, i) => ({ id: i, name: "item" + i }));',
      '  const b = Array.from({ length: 800 }, (_, i) => ({ id: i, name: i === 700 ? "changed" : "item" + i }));',
      "  assert.deepStrictEqual(a, b);",
      "});",
    ),
  }),
  nt("a-huge-string-diff", "assertion", {
    "test/a.test.js": NT('test("s", () => { assert.equal("ab ".repeat(3000), "ab ".repeat(2999) + "zz "); });'),
  }),
  nt("a-mock-timers-tick", "assertion", {
    "test/a.test.js": NT('test("fires after 1s", (t) => {', '  t.mock.timers.enable({ apis: ["setTimeout"] });', "  let done = false;", "  setTimeout(() => { done = true; }, 1000);", "  t.mock.timers.tick(500);", "  assert.equal(done, true);", "});"),
  }),
  nt("a-throws-validation-object", "assertion", {
    "test/a.test.js": NT('test("v", () => { assert.throws(() => { throw new RangeError("out of range"); }, { name: "TypeError", message: "out of range" }); });'),
  }),
  nt("a-does-not-reject", "assertion", {
    "test/a.test.js": NT('test("dnr", async () => { await assert.doesNotReject(Promise.reject(new Error("boom"))); });'),
  }),
  nt("a-describe-three-levels-hooks", "assertion", {
    "src/cart.js": CART,
    "test/a.test.js": L(
      'import { describe, it, before, beforeEach } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { total } from "../src/cart.js";',
      'describe("shop", () => { describe("cart", () => {',
      "  let items; before(() => { items = []; }); beforeEach(() => { items = [{ price: 3 }]; });",
      '  describe("total", () => {',
      '    it("one item", () => { assert.equal(total(items), 4); });',
      '    it("still fine", () => { assert.equal(total(items), 3); });',
      '    it("two items", () => { assert.equal(total([...items, { price: 1 }]), 5); });',
      "  });",
      "}); });",
    ),
  }),
  nt("a-if-error", "assertion", { "test/a.test.js": NT('test("ie", () => { assert.ifError(new Error("unexpected")); });') }),
  nt("a-t-assert-snapshot-missing", "assertion", {
    "test/a.test.js": NT('test("snap", (t) => { t.assert.snapshot({ a: 1, b: [1, 2] }); });'),
  }),
  nt("a-t-assert-deep-equal-unicode", "assertion", {
    "test/a.test.js": NT('test("✅ émoji 🎉 日本語", (t) => { t.assert.deepEqual({ greeting: "こんにちは" }, { greeting: "さようなら" }); });'),
  }),
  nt("a-slugify-punctuation-new-behaviour", "assertion", {
    "src/slug.js": SLUG,
    "test/slug.test.js": NT('import { slugify } from "../src/slug.js";', 'test("strips punctuation", () => { assert.equal(slugify("Hello, World!"), "hello-world"); });'),
  }),
  nt("a-typescript-strip-types", "assertion", {
    "src/calc.ts": L("export function total(items: number[]): number { return items.length; }"),
    "test/calc.test.ts": NT('import { total } from "../src/calc.ts";', 'test("total", () => { assert.equal(total([1, 2, 3]), 6); });'),
  }),
  nt("a-cjs-require-assertion", "assertion", {
    "package.json": PKG({ type: "commonjs" }),
    "src/lib.js": L("module.exports = { add: (a, b) => a + b };"),
    "test/a.test.js": L('const test = require("node:test");', 'const assert = require("node:assert/strict");', 'const { add } = require("../src/lib.js");', 'test("a", () => { assert.equal(add(2, 2), 5); });'),
  }),
  nt("a-name-pattern-selects-failing", "assertion", {
    "test/a.test.js": NT('test("fails here", () => { assert.equal(1, 2); });', 'test("passes here", () => { assert.equal(1, 1); });'),
  }, { cmd: 'node --test --test-name-pattern="fails"' }),
  nt("a-tap-subtests-diff", "assertion", {
    "test/a.test.js": NT('test("parent", async (t) => {', '  await t.test("child a", () => { assert.deepEqual([1, 2], [1, 2]); });', '  await t.test("child b", () => { assert.deepEqual({ a: [1, { z: 1 }] }, { a: [1, { z: 2 }] }); });', "});"),
  }, { cmd: "node --test --test-reporter=tap" }),
  nt("a-explicit-spec-reporter-stdout", "assertion", {
    "test/a.test.js": NT('test("e", () => { assert.notStrictEqual(1, 1); });'),
  }, { cmd: "node --test --test-reporter=spec --test-reporter-destination=stdout" }),
  nt("a-missing-symbol-called-through-namespace", "assertion", {
    "test/a.test.js": NT('import * as m from "../src/math.js";', 'test("sub", () => { assert.equal(m.subtract(3, 1), 2); });'),
  }),
  nt("a-only-todo-and-failing-sibling-file", "assertion", {
    "test/a.test.js": NT('test("later", { todo: true }, () => { assert.equal(1, 2); });'),
    "test/b.test.js": NT('import { add } from "../src/math.js";', 'test("add", () => { assert.equal(add(2, 3), 6); });'),
  }),
);

/* ---- import */
S.push(
  nt("i-esm-named-from-cjs-missing", "import", {
    "src/lib.cjs": L("module.exports = { add: (a, b) => a + b };"),
    "test/a.test.js": NT('import { subtract } from "../src/lib.cjs";', 'test("a", () => { assert.equal(subtract(3, 1), 2); });'),
  }),
  nt("i-ts-js-extension-no-source", "import", {
    "test/a.test.ts": NT('import { run } from "../src/service.js";', 'test("run", () => { assert.equal(run(), 1); });'),
  }),
  nt("i-extensionless-relative-esm", "import", { "test/a.test.js": NT('import { add } from "../src/math";', 'test("a", () => { assert.equal(add(1, 2), 3); });') }),
  nt("i-toplevel-reference-error", "import", { "test/a.test.js": NT("const cfg = loadConfigThatDoesNotExist();", 'test("a", () => { assert.ok(cfg); });') }),
  /* module could not be loaded (ERR_UNKNOWN_BUILTIN_MODULE); unsure between import and infra */
  nt("i-unknown-node-builtin", "import", { "test/a.test.js": NT('import x from "node:fs-extra-nope";', 'test("a", () => { assert.ok(x); });') }),
  nt("i-mixed-assertion-and-missing-import", "import", {
    "test/a.test.js": NT('import { add } from "../src/math.js";', 'test("add", () => { assert.equal(add(1, 1), 3); });'),
    "test/b.test.js": NT('import { helper } from "../src/helper.js";', 'test("helper", () => { assert.equal(helper(), 1); });'),
  }),
  nt("i-cjs-require-missing-under-type-module", "import", {
    "test/a.test.cjs": L('const test = require("node:test");', 'const { helper } = require("../src/helpers.cjs");', 'test("a", () => { helper(); });'),
  }),
  nt("i-nested-path-missing", "import", { "test/a.test.js": NT('import { thing } from "../src/lib/deep/thing.js";', 'test("a", () => { assert.equal(thing, 1); });') }),
  nt("i-named-export-alias-missing", "import", {
    "test/a.test.js": NT('import { add, subtract as sub } from "../src/math.js";', 'test("a", () => { assert.equal(sub(add(1, 2), 1), 2); });'),
  }),
  nt("i-spec-tap-missing-export", "import", {
    "test/a.test.js": NT('import { subtract } from "../src/math.js";', 'test("a", () => { assert.equal(subtract(3, 1), 2); });'),
  }, { cmd: "node --test --test-reporter=tap" }),
);

/* ---- syntax */
S.push(
  nt("s-await-in-non-async-callback", "syntax", { "test/a.test.js": L('import test from "node:test";', 'test("a", () => { const v = await Promise.resolve(1); });') }),
  nt("s-duplicate-const", "syntax", { "test/a.test.js": L('import test from "node:test";', "const x = 1;", "const x = 2;", 'test("a", () => {});') }),
  nt("s-top-level-return-esm", "syntax", { "test/a.test.js": L('import test from "node:test";', "return;", 'test("a", () => {});') }),
  nt("s-ts-namespace-unsupported", "syntax", { "test/a.test.ts": L('import test from "node:test";', "namespace N { export const x = 1; }", 'test("a", () => { void N.x; });') }),
  nt("s-ts-parameter-property-unsupported", "syntax", {
    "test/a.test.ts": L('import test from "node:test";', "class A { constructor(private x: number) {} }", 'test("a", () => { void new A(1); });'),
  }),
  nt("s-jsx-in-js", "syntax", { "test/a.test.js": L('import test from "node:test";', "const el = <div>hi</div>;", 'test("a", () => { void el; });') }),
  nt("s-invalid-regex-flag", "syntax", { "test/a.test.js": L('import test from "node:test";', "const re = /a/zz;", 'test("a", () => { void re; });') }),
  nt("s-source-extra-paren", "syntax", {
    "src/bad.js": L("export function f() { return (1 + 2)); }"),
    "test/a.test.js": NT('import { f } from "../src/bad.js";', 'test("a", () => { assert.equal(f(), 3); });'),
  }),
);

/* ---- infra */
S.push(
  nt("f-async-never-settles", "infra", { "test/a.test.js": NT('test("hangs", () => new Promise(() => {}));') }),
  nt("f-glob-no-match", "infra", { "test/a.test.js": NT('test("a", () => {});') }, { cmd: 'node --test "spec/**/*.test.js"' }),
  nt("f-missing-scoped-package-esm", "infra", { "test/a.test.js": NT('import { client } from "@acme/not-installed-xyz";', 'test("a", () => { assert.ok(client); });') }),
  nt("f-import-preload-missing", "infra", { "test/a.test.js": NT('test("a", () => {});') }, { cmd: "node --test --import ./setup.mjs" }),
  nt("f-test-concurrency-invalid", "infra", { "test/a.test.js": NT('test("a", () => {});') }, { cmd: "node --test --test-concurrency=abc" }),
  nt("f-process-exit-zero-in-test", "infra", { "test/a.test.js": NT('test("bails", () => { process.exit(0); });') }),
  nt("f-esm-test-uses-require", "infra", { "test/a.test.js": NT('const fs = require("node:fs");', 'test("a", () => { assert.ok(fs); });') }),
  nt("f-commonjs-package-test-uses-import", "infra", {
    "package.json": PKG({ type: "commonjs" }),
    "test/a.test.js": L('import test from "node:test";', 'test("a", () => {});'),
  }),
  nt("f-before-hook-timeout", "infra", {
    "test/a.test.js": L('import { describe, it, before } from "node:test";', 'describe("suite", () => {', "  before(async () => { await new Promise((r) => setTimeout(r, 3000)); }, { timeout: 100 });", '  it("a", () => {});', "});"),
  }),
  nt("f-dynamic-import-missing-bare-package", "infra", {
    "test/a.test.js": NT('test("db", async () => { const db = await import("sqlite3-nonexistent-xyz"); assert.ok(db); });'),
  }),
  nt("f-emoji-timeout-spec", "infra", {
    "test/a.test.js": NT('test("🐢 slow 日本語", { timeout: 100 }, async () => { await new Promise((r) => setTimeout(r, 3000)); });'),
  }),
  nt("f-unhandled-rejection-after-pass", "infra", {
    "test/a.test.js": NT('test("fire and forget", async () => { (async () => { throw new TypeError("async side effect failed"); })(); await new Promise((r) => setTimeout(r, 20)); assert.ok(true); });'),
  }),
  nt("f-empty-project", "infra", { "src/only.js": L("export const y = 1;") }),
);

/* ---- unknown */
S.push(
  nt("u-null-property-access", "unknown", { "test/a.test.js": NT('test("a", () => { const cfg = undefined; assert.equal(cfg.value, 1); });') }),
  nt("u-runtime-json-parse-error", "unknown", {
    "test/a.test.js": NT('test("parses", () => { assert.deepEqual(JSON.parse("{ nope"), {}); });'),
  }),
  nt("u-reference-error-in-body", "unknown", { "test/a.test.js": NT('test("a", () => { assert.equal(undeclaredHelper(1), 1); });') }),
  nt("u-before-each-throws", "unknown", {
    "test/a.test.js": L('import { describe, it, beforeEach } from "node:test";', 'describe("s", () => {', '  beforeEach(() => { null.boom(); });', '  it("a", () => {});', "});"),
  }),
  nt("u-readfile-enoent", "unknown", {
    "test/a.test.js": L('import test from "node:test";', 'import fs from "node:fs";', 'test("reads", () => { fs.readFileSync("fixtures/input.txt", "utf8"); });'),
  }),
  nt("u-async-await-throws-typeerror", "unknown", {
    "src/list.js": L("export async function names(rows) { return rows.map((r) => r.name); }"),
    "test/a.test.js": NT('import { names } from "../src/list.js";', 'test("names", async () => { assert.deepEqual(await names(undefined), []); });'),
  }),
  nt("u-tap-typeerror-body", "unknown", {
    "test/a.test.js": NT('test("a", () => { const o = {}; o.method(); });'),
  }, { cmd: "node --test --test-reporter=tap" }),
);

/* ================================================================== tsc */

/* ---- syntax (type errors in LLM-written test files and sources) */
S.push(
  ts("s-test-optional-param-not-yet-there", "syntax", { "src/math.test.ts": TT('import { add } from "./math.js";', 'test("add three", () => { expect(add(1, 2, 3)).toBe(6); });') }),
  ts("s-test-property-missing-on-result", "syntax", {
    "src/cart.ts": L("export function total(items: { price: number }[]): number { return items.reduce((s, i) => s + i.price, 0); }"),
    "src/cart.test.ts": TT('import { total } from "./cart.js";', 'test("tax", () => { expect(total([{ price: 1 }]).tax).toBe(0); });'),
  }),
  ts("s-promise-assigned-to-number", "syntax", {
    "src/fetcher.ts": L("export async function count(): Promise<number> { return 1; }"),
    "src/a.test.ts": TT('import { count } from "./fetcher.js";', "const n: number = count();", 'test("a", () => { expect(n).toBe(1); });'),
  }),
  ts("s-unchecked-index-access", "syntax", {
    "tsconfig.json": JSON.stringify({ ...TSCONFIG_OBJ, compilerOptions: { ...TSCONFIG_OBJ.compilerOptions, noUncheckedIndexedAccess: true } }),
    "src/a.ts": L("const xs: number[] = [1, 2];", "export const first: number = xs[0];"),
  }),
  ts("s-literal-union-mismatch", "syntax", {
    "src/a.ts": L('type Status = "open" | "closed";', 'export const s: Status = "done";'),
  }),
  ts("s-missing-required-prop-literal", "syntax", {
    "src/a.test.ts": TT('import type { User } from "./math.js";', 'const u: User = { id: 1 };', 'test("a", () => { expect(u.id).toBe(1); });'),
  }),
  ts("s-await-in-non-async-function", "syntax", {
    "src/a.ts": L("export function f() {", "  const v = await Promise.resolve(1);", "  return v;", "}"),
  }),
  ts("s-vi-fn-wrong-signature", "syntax", {
    "src/a.test.ts": L('import { test, vi } from "vitest";', "test(\"a\", () => {", "  const f: (a: string) => number = vi.fn((a: number) => a);", "  f(\"x\");", "});"),
  }),
  ts("s-object-literal-missing-comma", "syntax", { "src/a.ts": L("export const o = {", "  a: 1", "  b: 2,", "};") }),
  /* >6000 chars: the tail only holds the last errors, the first ones are cut */
  ts("s-many-errors-longer-than-tail", "syntax", {
    "src/a.ts": Array.from({ length: 90 }, (_, i) => `export const value${i}: number = "string value number ${i} that is not a number at all";`).join("\n") + "\n",
  }),
  /* TS7016: the file exists but is untyped JS; unsure whether a rival reading would call this import */
  ts("s-untyped-js-import", "syntax", { "src/legacy.js": L("export const x = 1;"), "src/a.ts": L('import { x } from "./legacy.js";', "export const y = x;") }),
);

/* ---- import */
S.push(
  ts("i-test-imports-ghost-module", "import", { "src/slug.test.ts": TT('import { slugify } from "./slug.js";', 'test("slug", () => { expect(slugify("A b")).toBe("a-b"); });') }),
  /* property of a namespace that does not exist yet (TS2339); unsure: could be read as a type error (syntax) */
  ts("i-namespace-member-missing", "import", { "src/a.test.ts": TT('import * as m from "./math.js";', 'test("sub", () => { expect(m.subtract(3, 1)).toBe(2); });') }),
  ts("i-class-not-exported", "import", { "src/a.test.ts": TT('import { Calculator } from "./math.js";', 'test("calc", () => { expect(new Calculator().add(1, 2)).toBe(3); });') }),
  ts("i-path-alias-unresolved", "import", { "src/a.test.ts": TT('import { util } from "@/lib/util";', 'test("u", () => { expect(util()).toBe(1); });') }),
  ts("i-dynamic-import-missing", "import", { "src/a.ts": L('export const load = () => import("./ghost.js");') }),
  ts("i-directory-without-index", "import", { "src/a.ts": L('import { x } from "./utils";', "export const y = x;") }),
  /* TS5097: importing "./math.ts" is a config matter; unsure between import and infra */
  ts("i-ts-extension-import-not-allowed", "import", { "src/a.ts": L('import { add } from "./math.ts";', "export const r = add(1, 2);") }),
  ts("i-export-star-missing", "import", { "src/index.ts": L('export * from "./missing.js";') }),
  /* mixed: one file has a plain type error, another cannot resolve a module; worst reason present is import */
  ts("i-mixed-type-error-and-missing-module", "import", {
    "src/a.ts": L('export const n: number = "x";'),
    "src/b.ts": L('import { gone } from "./gone.js";', "export const g = gone;"),
  }),
);

/* ---- infra */
S.push(
  /* resolveJsonModule is off: the JSON file exists; labelled infra (config), unsure */
  ts("f-json-import-without-resolve-json-module", "infra", { "src/data.json": '{ "a": 1 }\n', "src/a.ts": L('import data from "./data.json" with { type: "json" };', "export const a = data.a;") }),
  /* describe/it/expect used as globals while tsconfig has types: []; labelled infra (missing test-runner types / config), unsure */
  ts("f-test-globals-without-types", "infra", { "src/a.test.ts": L('describe("x", () => {', '  it("y", () => { expect(1).toBe(1); });', "});") }),
  ts("f-tsconfig-strict-wrong-type", "infra", { "tsconfig.json": JSON.stringify({ compilerOptions: { strict: "yes", noEmit: true }, include: ["src"] }), "src/a.ts": L("export const y = 1;") }),
  ts("f-module-resolution-mismatch", "infra", { "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "nodenext", noEmit: true }, include: ["src"] }), "src/a.ts": L("export const y = 1;") }),
  ts("f-target-flag-invalid", "infra", { "src/a.ts": L("export const y = 1;") }, { cmd: "npx tsc --noEmit --target banana" }),
  ts("f-require-without-node-types", "infra", { "src/a.ts": L('const fs = require("fs");', "export const y = fs;") }),
  ts("f-files-with-tsconfig", "infra", { "src/a.ts": L("export const y = 1;") }, { cmd: "npx tsc --noEmit src/a.ts" }),
  ts("f-build-reference-missing", "infra", { "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/core" }] }), "src/a.ts": L("export const y = 1;") }, { cmd: "npx tsc -b" }),
  ts("f-lib-too-small", "infra", { "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es5", lib: ["es5"], noEmit: true }, include: ["src"] }), "src/a.ts": L("export const p = Promise.resolve(1);") }),
);

/* ================================================================== npm wrappers */
S.push(
  np("a-build-then-vitest-assertion", "assertion", {
    "package.json": PKG({ scripts: { build: "node scripts/build.mjs", test: "npm run build && vitest run" } }),
    "vitest.config.mjs": VT_CONFIG,
    "scripts/build.mjs": L('console.log("build ok: 3 files");'),
    "test/a.test.js": VT('import { add } from "../src/math.js";', 'test("add", () => { expect(add(2, 2)).toBe(5); });'),
  }, { nm: true }),
  np("a-vitest-dot-reporter-script", "assertion", {
    "package.json": PKG({ scripts: { test: "vitest run --reporter=dot" } }),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": VT('import { double } from "../src/math.js";', 'test("double", () => { expect(double(2)).toBe(5); });'),
  }, { nm: true }),
  np("a-test-unit-node-test-script", "assertion", {
    "package.json": PKG({ scripts: { "test:unit": "node --test test/unit" } }),
    "test/unit/a.test.js": NT('import { add } from "../../src/math.js";', 'test("add", () => { assert.equal(add(1, 1), 3); });'),
  }, { cmd: "npm run test:unit" }),
  np("a-tap-reporter-through-double-dash", "assertion", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": NT('test("e", () => { assert.deepEqual({ a: 1 }, { a: 2 }); });'),
  }, { cmd: "npm test -- --test-reporter=tap" }),
  np("a-vitest-unicode-names", "assertion", {
    "package.json": PKG(NPM_VITEST),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": VT('test("🎉 grüße 日本語", () => { expect("grüße").toBe("gruesse"); });'),
  }, { nm: true }),
  np("i-vitest-missing-module", "import", {
    "package.json": PKG(NPM_VITEST),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": VT('import { ghost } from "../src/ghost.js";', 'test("g", () => { expect(ghost()).toBe(1); });'),
  }, { nm: true }),
  np("i-typecheck-missing-export", "import", {
    "package.json": PKG({ scripts: { typecheck: "tsc --noEmit" } }),
    "tsconfig.json": TSCONFIG,
    "src/math.ts": MATH_TS,
    "src/a.ts": L('import { subtract } from "./math.js";', "export const y = subtract(1, 2);"),
  }, { nm: true, cmd: "npm run typecheck" }),
  np("i-node-test-ts-missing-module", "import", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.ts": NT('import { run } from "../src/service.ts";', 'test("run", () => { assert.equal(run(), 1); });'),
  }),
  np("s-tsc-then-vitest-type-error", "syntax", {
    "package.json": PKG({ scripts: { test: "tsc --noEmit && vitest run" } }),
    "tsconfig.json": TSCONFIG,
    "vitest.config.mjs": VT_CONFIG,
    "src/a.ts": L("export const n: number = 'x';"),
  }, { nm: true }),
  np("s-node-test-syntax-error-via-script", "syntax", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": L('import test from "node:test";', 'test("a", () => { if (true { } });'),
  }),
  np("f-default-no-test-specified", "infra", { "package.json": PKG({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }),
  np("f-script-name-typo", "infra", { "package.json": PKG({ scripts: { test: "node --test", "test:unit": "node --test test/unit" } }) }, { cmd: "npm run tests" }),
  np("f-cross-env-not-installed", "infra", {
    "package.json": PKG({ scripts: { test: "cross-env NODE_ENV=test vitest run" } }),
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }),
  np("f-esm-require-mix-via-script", "infra", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": NT('const path = require("node:path");', 'test("a", () => { assert.ok(path); });'),
  }),
  np("f-exec-package-not-cached", "infra", { "package.json": PKG({ scripts: { test: "node --test" } }) }, { cmd: "npm exec --offline -- some-missing-cli-xyz --version" }),
  np("f-vitest-config-timeout-via-script", "infra", {
    "package.json": PKG(NPM_VITEST),
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", test: { testTimeout: 100 } };'),
    "test/a.test.js": VT('test("slow", async () => { await new Promise((r) => setTimeout(r, 2000)); expect(1).toBe(1); });'),
  }, { nm: true }),
  np("u-node-test-typeerror-in-body", "unknown", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": NT('test("a", () => { const cfg = undefined; assert.equal(cfg.value, 1); });'),
  }),
  /* the script exits non-zero without printing anything useful: nothing evidences why; labelled unknown */
  np("u-script-exits-3-silently", "unknown", { "package.json": PKG({ scripts: { test: 'node -e "process.exit(3)"' } }) }),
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
