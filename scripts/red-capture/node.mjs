#!/usr/bin/env node
/**
 * Captures REAL failing output of the node-stack runners for the red-classifier fixtures (test/fixtures/red/node/**).
 *
 * Usage: node scripts/red-capture/node.mjs [--only vitest|node-test|tsc|npm] [--name <substring>] [--heldout]
 *
 * - Every scenario builds a throwaway project in the OS temp dir (outside this repo), runs the REAL runner there and writes
 *   test/fixtures/red/node/<runner>/<name>.<kind>.txt : first line `# exit: <code>`, then the combined stdout+stderr exactly as
 *   `runShell` (src/eval/gitutil.ts) would see it (stdout then stderr, last 6000 chars, CI=1 FORCE_COLOR=0 NO_COLOR=1, secrets scrubbed).
 * - <kind> is the HUMAN label (assertion | import | syntax | infra), decided from how the failing project was constructed,
 *   never from running the classifier. The rules are in test/fixtures/red/node/README.md.
 * - Runners available on this machine: node:test (node 24), vitest and tsc (from this repo's node_modules, linked into the temp project with
 *   a junction so nothing is installed). jest, mocha, eslint, biome are NOT installed: no captures exist for them.
 * - The captured text is path-normalised: the OS temp dir becomes C:\work\rc, this repo becomes C:\repo (same separator style).
 * - Tests never run this script; the committed .txt files are the fixtures. Re-running overwrites them (outputs embed durations and versions).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = path.join(REPO, "test", "fixtures", "red", "node");
const BASE = path.join(os.tmpdir(), "rc-node-capture");

const args = process.argv.slice(2);
const argOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const ONLY = argOf("--only");
const NAME = argOf("--name");
const HELD_OUT = args.includes("--heldout");

const L = (...lines) => lines.join("\n") + "\n";

/* ------------------------------------------------------------------ shared project pieces */

const PKG = (extra = {}) => JSON.stringify({ name: "p", version: "1.0.0", private: true, type: "module", ...extra }, null, 2) + "\n";
const MATH = L("export const add = (a, b) => a + b;", "export const double = (n) => n * 2;");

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
const TSCONFIG = JSON.stringify(
  { compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ["src"] },
  null,
  2,
) + "\n";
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
  files: { "src/math.js": MATH, ...files },
  ...extra,
});

/* ------------------------------------------------------------------ scenarios */

const S = [];

/* ---------- vitest ---------- */
S.push(
  vt("assert-equal", "assertion", { "test/a.test.js": VT('import { add } from "../src/math.js";', 'test("add", () => { expect(add(1, 2)).toBe(4); });') }),
  vt("assert-deep-equal", "assertion", { "test/a.test.js": VT('test("deep", () => { expect({ a: 1, b: [1, 2] }).toEqual({ a: 1, b: [1, 3] }); });') }),
  vt("assert-throws", "assertion", { "test/a.test.js": VT('import { add } from "../src/math.js";', 'test("throws", () => { expect(() => add(1, 2)).toThrow("bad input"); });') }),
  vt("assert-rejects", "assertion", { "test/a.test.js": VT('test("rejects", async () => { await expect(Promise.resolve(1)).rejects.toThrow("nope"); });') }),
  vt("assert-snapshot-mismatch", "assertion", {
    "test/a.test.js": VT('test("renders", () => { expect("world").toMatchSnapshot(); });'),
    "test/__snapshots__/a.test.js.snap": L("// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html", "", "exports[`renders 1`] = `\"hello\"`;"),
  }),
  vt("assert-snapshot-missing-in-ci", "assertion", { "test/a.test.js": VT('test("renders", () => { expect({ a: 1 }).toMatchSnapshot(); });') }),
  vt("assert-inline-snapshot", "assertion", { "test/a.test.js": VT('test("inline", () => { expect("b").toMatchInlineSnapshot(`"a"`); });') }),
  vt("assert-async", "assertion", {
    "test/a.test.js": VT('import { double } from "../src/math.js";', 'test("later", async () => { const v = await Promise.resolve(double(2)); expect(v).toBe(5); });'),
  }),
  vt("assert-mixed-pass-fail", "assertion", {
    "test/a.test.js": VT(
      'import { add, double } from "../src/math.js";',
      'test("adds", () => { expect(add(1, 1)).toBe(2); });',
      'test("doubles", () => { expect(double(2)).toBe(4); });',
      'test("broken", () => { expect(add(2, 2)).toBe(5); });',
      'test("also broken", () => { expect(double(3)).toBe(7); });',
    ),
  }),
  vt("assert-multiple-files", "assertion", {
    "test/a.test.js": VT('import { add } from "../src/math.js";', 'test("a", () => { expect(add(1, 1)).toBe(3); });'),
    "test/b.test.js": VT('import { double } from "../src/math.js";', 'test("b", () => { expect(double(1)).toBe(3); });'),
  }),
  vt("assert-contain", "assertion", { "test/a.test.js": VT('test("c", () => { expect([1, 2, 3]).toContain(4); });') }),
  vt("assert-truthy", "assertion", { "test/a.test.js": VT('test("t", () => { expect(0).toBeTruthy(); });') }),
  vt("assert-length", "assertion", { "test/a.test.js": VT('test("l", () => { expect([1, 2]).toHaveLength(3); });') }),
  vt("assert-match-and-null", "assertion", {
    "test/a.test.js": VT('test("m", () => { expect("abc").toMatch(/xyz/); });', 'test("n", () => { expect({}).toBeNull(); });'),
  }),
  vt("assert-called-with", "assertion", {
    "test/a.test.js": L('import { test, expect, vi } from "vitest";', 'test("spy", () => { const f = vi.fn(); f(1); expect(f).toHaveBeenCalledWith(2); });'),
  }),
  vt("assert-node-assert-inside-vitest", "assertion", {
    "test/a.test.js": L('import { test } from "vitest";', 'import assert from "node:assert/strict";', 'test("na", () => { assert.equal(1, 2); });'),
  }),
  vt("assert-typescript-test", "assertion", {
    "src/calc.ts": L("export function total(items: number[]): number { return items.length; }"),
    "test/calc.test.ts": VT('import { total } from "../src/calc.ts";', 'test("total", () => { expect(total([1, 2, 3])).toBe(6); });'),
  }),
  vt("assert-code-under-test-throws", "assertion", {
    "src/risky.js": L('export function risky() { throw new Error("not implemented"); }'),
    "test/a.test.js": VT('import { risky } from "../src/risky.js";', 'test("risky", () => { expect(risky()).toBe(1); });'),
  }),
  vt("assert-missing-export-called", "assertion", {
    "test/a.test.js": VT('import { triple } from "../src/math.js";', 'test("triple", () => { expect(triple(2)).toBe(6); });'),
  }),
  vt("assert-namespace-not-a-function", "assertion", {
    "test/a.test.js": VT('import * as m from "../src/math.js";', 'test("triple", () => { expect(m.triple(2)).toBe(6); });'),
  }),
  vt("assert-equal-json-reporter", "assertion", { "test/a.test.js": VT('test("j", () => { expect(1 + 1).toBe(3); });') }, { cmd: "npx vitest run --reporter=json" }),
  vt("assert-equal-dot-reporter", "assertion", { "test/a.test.js": VT('test("d", () => { expect(1 + 1).toBe(3); });') }, { cmd: "npx vitest run --reporter=dot" }),
  vt("assert-equal-verbose-reporter", "assertion", { "test/a.test.js": VT('test("v", () => { expect(1 + 1).toBe(3); });') }, { cmd: "npx vitest run --reporter=verbose" }),
  vt("assert-equal-tap-reporter", "assertion", { "test/a.test.js": VT('test("t", () => { expect(1 + 1).toBe(3); });') }, { cmd: "npx vitest run --reporter=tap" }),
  vt("assert-equal-junit-reporter", "assertion", { "test/a.test.js": VT('test("j", () => { expect(1 + 1).toBe(3); });') }, { cmd: "npx vitest run --reporter=junit" }),

  vt("import-missing-relative", "import", { "test/a.test.js": VT('import { add } from "../src/nope.js";', 'test("a", () => { expect(add(1, 2)).toBe(3); });') }),
  vt("import-missing-relative-ts", "import", {
    "test/a.test.ts": VT('import { thing } from "../src/does-not-exist";', 'test("a", () => { expect(thing()).toBe(1); });'),
  }),
  vt("import-dynamic-missing", "import", { "test/a.test.js": VT('test("a", async () => { const m = await import("../src/nope.js"); expect(m.x).toBe(1); });') }),
  vt("import-throws-at-import", "import", {
    "test/a.test.js": VT('throw new Error("boom while loading the test file");', 'test("never runs", () => { expect(1).toBe(1); });'),
  }),
  vt("import-source-throws-at-import", "import", {
    "src/bad.js": L('throw new Error("module under test explodes on load");', "export const x = 1;"),
    "test/a.test.js": VT('import { x } from "../src/bad.js";', 'test("x", () => { expect(x).toBe(1); });'),
  }),

  vt("infra-missing-bare-dependency", "infra", { "test/a.test.js": VT('import left from "left-pad-nonexistent-xyz";', 'test("a", () => { expect(left("a", 3)).toBe("  a"); });') }),
  vt("infra-missing-bare-dependency-scoped", "infra", { "test/a.test.js": VT('import { x } from "@nonexistent-scope/pkg-xyz";', 'test("a", () => { expect(x).toBe(1); });') }),
  vt("infra-no-test-files", "infra", { "src/only-source.js": L("export const y = 1;") }),
  vt("infra-filter-matches-nothing", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run test/nope.test.js" }),
  vt("infra-bogus-flag", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --bogus-flag" }),
  vt("infra-config-throws", "infra", { "vitest.config.mjs": L('throw new Error("config exploded");'), "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }),
  vt("infra-config-missing-environment", "infra", {
    "vitest.config.mjs": L('export default { test: { environment: "nonexistent-env-xyz" } };'),
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("infra-config-missing-setup-file", "infra", {
    "vitest.config.mjs": L('export default { test: { setupFiles: ["./missing-setup.js"] } };'),
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("infra-test-timeout", "infra", {
    "test/a.test.js": VT('test("slow", async () => { await new Promise((r) => setTimeout(r, 3000)); expect(1).toBe(1); }, 200);'),
  }),
  vt("infra-hook-timeout", "infra", {
    "test/a.test.js": L('import { test, expect, beforeAll } from "vitest";', "beforeAll(async () => { await new Promise((r) => setTimeout(r, 3000)); }, 200);", 'test("a", () => { expect(1).toBe(1); });'),
  }),
  vt("infra-process-exit", "infra", { "test/a.test.js": VT('test("exits", () => { process.exit(1); });') }),
  /* ambiguous by nature: the tests themselves pass/ran, the run is red because of an error raised outside any assertion; labelled infra (see README) */
  vt("infra-unhandled-rejection", "infra", {
    "test/a.test.js": VT('test("ok", () => { Promise.reject(new Error("rejected and nobody awaited")); expect(1).toBe(1); });'),
  }),
  vt("infra-uncaught-exception-in-timer", "infra", {
    "test/a.test.js": VT('test("ok", async () => { setTimeout(() => { throw new Error("thrown from a timer"); }, 5); await new Promise((r) => setTimeout(r, 50)); expect(1).toBe(1); });'),
  }),

  vt("syntax-js-test-file", "syntax", { "test/a.test.js": L('import { test, expect } from "vitest";', 'test("a", () => { expect(1 + ).toBe(1); });') }),
  vt("syntax-js-source-file", "syntax", {
    "src/broken.js": L("export function f( { return 1; }"),
    "test/a.test.js": VT('import { f } from "../src/broken.js";', 'test("a", () => { expect(f()).toBe(1); });'),
  }),
  vt("syntax-ts-test-file", "syntax", { "test/a.test.ts": L('import { test, expect } from "vitest";', "const x: = 1;", 'test("a", () => { expect(x).toBe(1); });') }),
  vt("syntax-unterminated-string", "syntax", { "test/a.test.js": L('import { test, expect } from "vitest";', 'const s = "never closed;', 'test("a", () => { expect(s).toBe("x"); });') }),
  vt("syntax-missing-brace", "syntax", { "test/a.test.js": L('import { test, expect } from "vitest";', 'test("a", () => {', "  expect(1).toBe(1);") }),
);

/* ---------- node:test ---------- */
const NT_ADD = 'import { add } from "../src/math.js";';
S.push(
  nt("assert-equal", "assertion", { "test/a.test.js": NT(NT_ADD, 'test("add", () => { assert.equal(add(1, 2), 4); });') }),
  nt("assert-deep-equal", "assertion", { "test/a.test.js": NT('test("deep", () => { assert.deepEqual({ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] }); });') }),
  nt("assert-throws", "assertion", { "test/a.test.js": NT(NT_ADD, 'test("throws", () => { assert.throws(() => add(1, 2), /bad input/); });') }),
  nt("assert-rejects", "assertion", { "test/a.test.js": NT('test("rejects", async () => { await assert.rejects(async () => 1); });') }),
  nt("assert-async", "assertion", {
    "test/a.test.js": NT(NT_ADD, 'test("later", async () => { const v = await Promise.resolve(add(1, 1)); assert.equal(v, 3); });'),
  }),
  nt("assert-mixed-pass-fail", "assertion", {
    "test/a.test.js": NT(
      NT_ADD,
      'test("adds", () => { assert.equal(add(1, 1), 2); });',
      'test("broken", () => { assert.equal(add(2, 2), 5); });',
      'test("fine too", () => { assert.ok(true); });',
      'test("also broken", () => { assert.deepEqual([1], [2]); });',
    ),
  }),
  nt("assert-multiple-files", "assertion", {
    "test/a.test.js": NT(NT_ADD, 'test("a", () => { assert.equal(add(1, 1), 3); });'),
    "test/b.test.js": NT(NT_ADD, 'test("b", () => { assert.equal(add(2, 2), 3); });'),
  }),
  nt("assert-ok", "assertion", { "test/a.test.js": NT('test("ok", () => { assert.ok(false, "expected a truthy value"); });') }),
  nt("assert-match", "assertion", { "test/a.test.js": NT('test("m", () => { assert.match("abc", /xyz/); });') }),
  nt("assert-fail", "assertion", { "test/a.test.js": NT('test("f", () => { assert.fail("not implemented yet"); });') }),
  nt("assert-subtest", "assertion", {
    "test/a.test.js": NT(NT_ADD, 'test("parent", async (t) => {', '  await t.test("child ok", () => { assert.equal(add(1, 1), 2); });', '  await t.test("child bad", () => { assert.equal(add(1, 1), 3); });', "});"),
  }),
  nt("assert-describe-it", "assertion", {
    "test/a.test.js": L('import { describe, it } from "node:test";', 'import assert from "node:assert/strict";', NT_ADD, 'describe("math", () => { it("adds", () => { assert.equal(add(1, 1), 5); }); });'),
  }),
  nt("assert-loose-assert-module", "assertion", {
    "test/a.test.js": L('import test from "node:test";', 'import assert from "node:assert";', 'test("loose", () => { assert.equal("1", 2); });'),
  }),
  nt("assert-namespace-not-a-function", "assertion", {
    "test/a.test.js": NT('import * as m from "../src/math.js";', 'test("triple", () => { assert.equal(m.triple(2), 6); });'),
  }),
  nt("assert-code-under-test-throws", "assertion", {
    "src/risky.js": L('export function risky() { throw new Error("not implemented"); }'),
    "test/a.test.js": NT('import { risky } from "../src/risky.js";', 'test("risky", () => { assert.equal(risky(), 1); });'),
  }),
  nt("assert-equal-tap-reporter", "assertion", { "test/a.test.js": NT(NT_ADD, 'test("add", () => { assert.equal(add(1, 2), 4); });') }, { cmd: "node --test --test-reporter=tap" }),
  nt("assert-equal-dot-reporter", "assertion", { "test/a.test.js": NT(NT_ADD, 'test("add", () => { assert.equal(add(1, 2), 4); });') }, { cmd: "node --test --test-reporter=dot" }),
  nt("assert-equal-junit-reporter", "assertion", { "test/a.test.js": NT(NT_ADD, 'test("add", () => { assert.equal(add(1, 2), 4); });') }, { cmd: "node --test --test-reporter=junit" }),
  nt("assert-explicit-file-arg", "assertion", { "test/a.test.js": NT(NT_ADD, 'test("add", () => { assert.equal(add(1, 2), 4); });') }, { cmd: "node --test test/a.test.js" }),

  nt("import-missing-relative", "import", { "test/a.test.js": NT('import { add } from "../src/nope.js";', 'test("a", () => { assert.equal(add(1, 2), 3); });') }),
  nt("import-missing-named-export", "import", { "test/a.test.js": NT('import { subtract } from "../src/math.js";', 'test("a", () => { assert.equal(subtract(3, 1), 2); });') }),
  nt("import-missing-default-export", "import", { "test/a.test.js": NT('import math from "../src/math.js";', 'test("a", () => { assert.equal(math.add(1, 2), 3); });') }),
  nt("import-cjs-require-missing", "import", {
    "package.json": PKG({ type: "commonjs" }),
    "test/a.test.js": L('const test = require("node:test");', 'const assert = require("node:assert/strict");', 'const { add } = require("../src/nope.js");', 'test("a", () => { assert.equal(add(1, 2), 3); });'),
  }),
  nt("import-dynamic-missing", "import", { "test/a.test.js": NT('test("a", async () => { const m = await import("../src/nope.js"); assert.equal(m.x, 1); });') }),
  nt("import-throws-at-import", "import", { "test/a.test.js": NT('throw new Error("boom while loading the test file");', 'test("never runs", () => { assert.ok(true); });') }),
  nt("import-source-throws-at-import", "import", {
    "src/bad.js": L('throw new Error("module under test explodes on load");', "export const x = 1;"),
    "test/a.test.js": NT('import { x } from "../src/bad.js";', 'test("x", () => { assert.equal(x, 1); });'),
  }),
  nt("import-directory-import", "import", { "test/a.test.js": NT('import { add } from "../src";', 'test("a", () => { assert.equal(add(1, 2), 3); });') }),

  nt("infra-missing-bare-dependency", "infra", { "test/a.test.js": NT('import left from "left-pad-nonexistent-xyz";', 'test("a", () => { assert.equal(left("a", 3), "  a"); });') }),
  nt("infra-missing-bare-dependency-cjs", "infra", {
    "package.json": PKG({ type: "commonjs" }),
    "test/a.test.js": L('const test = require("node:test");', 'const lodash = require("lodash-nonexistent-xyz");', 'test("a", () => { lodash.noop(); });'),
  }),
  nt("infra-test-timeout", "infra", { "test/a.test.js": NT('test("slow", { timeout: 100 }, async () => { await new Promise((r) => setTimeout(r, 3000)); });') }),
  nt("infra-global-test-timeout-flag", "infra", { "test/a.test.js": NT('test("slow", async () => { await new Promise((r) => setTimeout(r, 3000)); });') }, { cmd: "node --test --test-timeout=100" }),
  nt("infra-pending-promise-at-top-level", "infra", { "test/a.test.js": NT("await new Promise(() => {});", 'test("never reached", () => { assert.ok(true); });') }),
  nt("infra-file-argument-missing", "infra", { "test/a.test.js": NT('test("a", () => { assert.ok(true); });') }, { cmd: "node --test test/nope.test.js" }),
  nt("infra-bogus-flag", "infra", { "test/a.test.js": NT('test("a", () => { assert.ok(true); });') }, { cmd: "node --test --bogus-flag" }),
  nt("infra-process-exit-in-test", "infra", { "test/a.test.js": NT('test("exits", () => { process.exit(1); });') }),
  nt("infra-cjs-file-uses-import", "infra", { "test/a.test.cjs": L('import test from "node:test";', 'test("a", () => {});') }),
  /* ambiguous by nature (see README): errors raised outside any assertion; labelled infra */
  nt("infra-unhandled-rejection", "infra", { "test/a.test.js": NT('test("ok", () => { Promise.reject(new Error("rejected and nobody awaited")); assert.ok(true); });') }),
  nt("infra-uncaught-exception-in-timer", "infra", {
    "test/a.test.js": NT('test("ok", async () => { setTimeout(() => { throw new Error("thrown from a timer"); }, 5); await new Promise((r) => setTimeout(r, 50)); assert.ok(true); });'),
  }),

  nt("syntax-js-test-file", "syntax", { "test/a.test.js": L('import test from "node:test";', 'test("a", () => { const x = ; });') }),
  nt("syntax-js-source-file", "syntax", {
    "src/broken.js": L("export function f( { return 1; }"),
    "test/a.test.js": NT('import { f } from "../src/broken.js";', 'test("a", () => { assert.equal(f(), 1); });'),
  }),
  nt("syntax-unterminated-string", "syntax", { "test/a.test.js": L('import test from "node:test";', 'const s = "never closed;', 'test("a", () => {});') }),
  nt("syntax-missing-brace", "syntax", { "test/a.test.js": L('import test from "node:test";', 'test("a", () => {') }),
  nt("syntax-cjs-top-level-await", "syntax", { "test/a.test.cjs": L('const test = require("node:test");', "await Promise.resolve(1);", 'test("a", () => {});') }),
  nt("syntax-ts-annotation-error", "syntax", { "test/a.test.ts": L('import test from "node:test";', "const x: = 1;", 'test("a", () => {});') }),
  nt("syntax-ts-unsupported-enum", "syntax", { "test/a.test.ts": L('import test from "node:test";', "enum Color { Red, Green }", 'test("a", () => { void Color.Red; });') }),
);

/* ---------- tsc ---------- */
const TS_USE = 'import { add } from "./math.js";';
S.push(
  ts("type-mismatch", "syntax", { "src/a.ts": L('const n: number = "not a number";', "export { n };") }),
  ts("missing-property", "syntax", { "src/a.ts": L('import type { User } from "./math.js";', "export const name = (u: User) => u.email;") }),
  ts("wrong-argument-count", "syntax", { "src/a.ts": L(TS_USE, "export const r = add(1, 2, 3);") }),
  ts("wrong-argument-type", "syntax", { "src/a.ts": L(TS_USE, 'export const r = add("1", 2);') }),
  ts("undefined-name", "syntax", { "src/a.ts": L("export const r = notDefinedAnywhere + 1;") }),
  ts("implicit-any", "syntax", { "src/a.ts": L("export function f(x) { return x; }") }),
  ts("missing-return", "syntax", { "src/a.ts": L("export function f(): number { }") }),
  ts("readonly-assignment", "syntax", { "src/a.ts": L("const o = { a: 1 } as const;", "o.a = 2;", "export { o };") }),
  ts("unused-local", "syntax", { "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: "nodenext", moduleResolution: "nodenext", types: [], noUnusedLocals: true }, include: ["src"] }), "src/a.ts": L("const unused = 1;", "export {};") }),
  ts("syntax-expression-expected", "syntax", { "src/a.ts": L("export const x = ;") }),
  ts("syntax-unterminated-string", "syntax", { "src/a.ts": L('export const s = "never closed;') }),
  ts("syntax-missing-brace", "syntax", { "src/a.ts": L("export function f() {", "  return 1;") }),
  ts("syntax-test-file-wrong-type", "syntax", { "src/a.test.ts": L(TS_USE, 'const r: string = add(1, 2);', "export { r };") }),
  ts("many-errors", "syntax", { "src/a.ts": L('export const a: number = "x";', 'export const b: string = 1;', "export const c: boolean = {};") }),
  ts("import-missing-relative-module", "import", { "src/a.ts": L('import { x } from "./does-not-exist.js";', "export const y = x;") }),
  ts("import-missing-named-export", "import", { "src/a.ts": L('import { subtract } from "./math.js";', "export const y = subtract(1, 2);") }),
  ts("import-missing-default-export", "import", { "src/a.ts": L('import math from "./math.js";', "export const y = math;") }),
  ts("import-missing-type-export", "import", { "src/a.ts": L('import type { Missing } from "./math.js";', "export type T = Missing;") }),
  ts("infra-missing-bare-dependency", "infra", { "src/a.ts": L('import _ from "lodash-nonexistent-xyz";', "export const y = _;") }),
  ts("infra-missing-node-types", "infra", { "src/a.ts": L('import fs from "node:fs";', "export const y = fs;") }),
  ts("infra-no-tsconfig", "infra", { "tsconfig.json": null, "src/a.ts": L("export const y = 1;") }),
  ts("infra-tsconfig-invalid-json", "infra", { "tsconfig.json": "{ this is not json", "src/a.ts": L("export const y = 1;") }),
  ts("infra-tsconfig-unknown-option", "infra", { "tsconfig.json": JSON.stringify({ compilerOptions: { notARealOption: true }, include: ["src"] }), "src/a.ts": L("export const y = 1;") }),
  ts("infra-tsconfig-no-inputs", "infra", { "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true }, include: ["nothing-here"] }) }),
  ts("infra-tsconfig-extends-missing", "infra", { "tsconfig.json": JSON.stringify({ extends: "./missing-base.json", include: ["src"] }), "src/a.ts": L("export const y = 1;") }),
  ts("infra-project-flag-missing", "infra", { "src/a.ts": L("export const y = 1;") }, { cmd: "npx tsc --noEmit -p nope/tsconfig.json" }),
  ts("infra-bogus-flag", "infra", { "src/a.ts": L("export const y = 1;") }, { cmd: "npx tsc --noEmit --bogus-flag" }),
);

/* ---------- npm wrapper ---------- */
const NPM_NODE_TEST = { scripts: { test: "node --test" }, type: "module" };
S.push(
  np("test-node-test-assertion", "assertion", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": NT(NT_ADD, 'test("add", () => { assert.equal(add(1, 2), 4); });'),
  }),
  np("test-vitest-assertion", "assertion", {
    "package.json": PKG({ scripts: { test: "vitest run" } }),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": VT('import { add } from "../src/math.js";', 'test("add", () => { expect(add(1, 2)).toBe(4); });'),
  }, { nm: true }),
  np("test-node-test-import", "import", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": NT('import { add } from "../src/nope.js";', 'test("a", () => { assert.equal(add(1, 2), 3); });'),
  }),
  np("test-node-test-syntax", "syntax", { "package.json": PKG(NPM_NODE_TEST), "test/a.test.js": L('import test from "node:test";', 'test("a", () => { const x = ; });') }),
  np("test-vitest-syntax", "syntax", {
    "package.json": PKG({ scripts: { test: "vitest run" } }),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": L('import { test, expect } from "vitest";', 'test("a", () => { expect(1 + ).toBe(1); });'),
  }, { nm: true }),
  np("run-typecheck-fails", "syntax", {
    "package.json": PKG({ scripts: { typecheck: "tsc --noEmit" } }),
    "tsconfig.json": TSCONFIG,
    "src/a.ts": L('export const n: number = "x";'),
  }, { nm: true, cmd: "npm run typecheck" }),
  np("test-vitest-no-test-files", "infra", { "package.json": PKG({ scripts: { test: "vitest run" } }), "vitest.config.mjs": VT_CONFIG }, { nm: true }),
  np("test-vitest-missing-bare-dependency", "infra", {
    "package.json": PKG({ scripts: { test: "vitest run" } }),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": VT('import left from "left-pad-nonexistent-xyz";', 'test("a", () => { expect(left).toBeDefined(); });'),
  }, { nm: true }),
  np("test-vitest-bogus-flag", "infra", {
    "package.json": PKG({ scripts: { test: "vitest run" } }),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });'),
  }, { nm: true, cmd: "npm test -- --bogus-flag" }),
  np("missing-test-script", "infra", { "package.json": PKG({ scripts: { build: "echo build" } }) }),
  np("missing-run-script", "infra", { "package.json": PKG({ scripts: { test: "node --test" } }) }, { cmd: "npm run lint" }),
  np("script-command-not-found", "infra", { "package.json": PKG({ scripts: { test: "nonexistent-tool-xyz --run" } }) }),
  np("no-package-json", "infra", {}),
  np("ci-without-lockfile", "infra", { "package.json": PKG({ dependencies: { "left-pad-nonexistent-xyz": "1.0.0" } }) }, { cmd: "npm ci --offline" }),
  np("ci-lockfile-out-of-sync", "infra", {
    "package.json": PKG({ dependencies: { "left-pad-nonexistent-xyz": "1.0.0" } }),
    "package-lock.json": JSON.stringify({ name: "p", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "p", version: "1.0.0" } } }, null, 2) + "\n",
  }, { cmd: "npm ci --offline" }),
  np("install-offline-package-not-cached", "infra", { "package.json": PKG({ dependencies: { "left-pad-nonexistent-xyz": "1.0.0" } }) }, { cmd: "npm install --offline" }),
);

/* ------------------------------------------------------------------ held-out batch
 * Written and captured AFTER the detectors were tuned on the batch above (files are named `h-*`). Their agreement is reported separately
 * (test/red-node.test.ts) because it is the only number not fitted to the detectors by construction.
 */

/* ---------- vitest (held-out) ---------- */
S.push(
  vt("h-assert-describe-strict-equal", "assertion", {
    "test/a.test.js": L('import { describe, it, expect } from "vitest";', 'describe("outer", () => { describe("inner", () => { it("keeps shape", () => { expect({ a: undefined, b: 1 }).toStrictEqual({ b: 1 }); }); }); });'),
  }),
  vt("h-assert-mock-called-times", "assertion", {
    "test/a.test.js": L('import { test, expect, vi } from "vitest";', 'test("calls", () => { const f = vi.fn(); f(); f(); expect(f).toHaveBeenCalledTimes(1); });'),
  }),
  vt("h-assert-resolves", "assertion", { "test/a.test.js": VT('test("r", async () => { await expect(Promise.resolve(41)).resolves.toBe(42); });') }),
  vt("h-assert-test-each", "assertion", {
    "test/a.test.js": VT('import { add } from "../src/math.js";', 'test.each([[1, 1, 2], [2, 2, 5], [3, 3, 6]])("add(%i, %i)", (a, b, want) => { expect(add(a, b)).toBe(want); });'),
  }),
  vt("h-assert-close-to", "assertion", { "test/a.test.js": VT('test("f", () => { expect(0.1 + 0.2).toBeCloseTo(0.5, 5); });') }),
  vt("h-assert-throw-message", "assertion", {
    "test/a.test.js": VT('test("m", () => { expect(() => { throw new Error("actual message"); }).toThrowError("expected message"); });'),
  }),
  vt("h-assert-instance-of", "assertion", { "test/a.test.js": VT('test("i", () => { expect(new Map()).toBeInstanceOf(Set); });') }),
  vt("h-assert-match-object", "assertion", {
    "test/a.test.js": VT('test("o", () => { expect({ a: 1, b: { c: 2 } }).toMatchObject({ b: { c: 3 } }); });', 'test("p", () => { expect({ a: 1 }).toHaveProperty("zzz"); });'),
  }),
  vt("h-assert-fake-timers", "assertion", {
    "test/a.test.js": L('import { test, expect, vi } from "vitest";', 'test("t", () => { vi.useFakeTimers(); let done = false; setTimeout(() => { done = true; }, 1000); vi.advanceTimersByTime(500); expect(done).toBe(true); vi.useRealTimers(); });'),
  }),
  vt("h-assert-ts-interface", "assertion", {
    "src/user.ts": L("export interface User { id: number; name: string }", "export const makeUser = (name: string): User => ({ id: 0, name });"),
    "test/user.test.ts": VT('import { makeUser } from "../src/user.ts";', 'test("user", () => { expect(makeUser("a")).toEqual({ id: 1, name: "a" }); });'),
  }),
  vt("h-import-alias-missing", "import", { "test/a.test.js": VT('import { helper } from "@/utils/helper";', 'test("a", () => { expect(helper()).toBe(1); });') }),
  vt("h-import-json-missing", "import", { "test/a.test.js": VT('import data from "../fixtures/data.json";', 'test("a", () => { expect(data).toBeDefined(); });') }),
  vt("h-import-nested-source-missing-relative", "import", {
    "src/feature.js": L('import { helper } from "./helper.js";', "export const feature = () => helper();"),
    "test/a.test.js": VT('import { feature } from "../src/feature.js";', 'test("a", () => { expect(feature()).toBe(1); });'),
  }),
  vt("h-infra-source-missing-bare-dependency", "infra", {
    "src/feature.js": L('import dayjs from "dayjs-nonexistent-xyz";', "export const feature = () => dayjs();"),
    "test/a.test.js": VT('import { feature } from "../src/feature.js";', 'test("a", () => { expect(feature()).toBeDefined(); });'),
  }),
  vt("h-infra-config-test-timeout", "infra", {
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", test: { testTimeout: 100 } };'),
    "test/a.test.js": VT('test("slow", async () => { await new Promise((r) => setTimeout(r, 2000)); expect(1).toBe(1); });'),
  }),
  vt("h-infra-jsdom-environment-not-installed", "infra", {
    "vitest.config.mjs": L('export default { cacheDir: ".vite-cache", test: { environment: "jsdom" } };'),
    "test/a.test.js": VT('test("dom", () => { expect(typeof document).toBe("object"); });'),
  }),
  vt("h-infra-root-dir-missing", "infra", { "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }, { cmd: "npx vitest run --root nope" }),
  vt("h-infra-config-syntax-error", "infra", { "vitest.config.mjs": L("export default { test: { ", "") , "test/a.test.js": VT('test("a", () => { expect(1).toBe(1); });') }),
  vt("h-syntax-ts-interface", "syntax", { "test/a.test.ts": L('import { test, expect } from "vitest";', "interface {", 'test("a", () => { expect(1).toBe(1); });') }),
  vt("h-syntax-source-reserved-word", "syntax", {
    "src/bad.js": L("export const class = 1;"),
    "test/a.test.js": VT('import { class as c } from "../src/bad.js";', 'test("a", () => { expect(c).toBe(1); });'),
  }),
  vt("h-syntax-invalid-regex", "syntax", { "test/a.test.js": VT("const re = /(/;", 'test("a", () => { expect(re).toBeDefined(); });') }),
);

/* ---------- node:test (held-out) ---------- */
S.push(
  nt("h-assert-deep-strict-nested", "assertion", {
    "test/a.test.js": NT('test("n", () => { assert.deepStrictEqual({ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 3 }] } }); });'),
  }),
  nt("h-assert-not-equal", "assertion", { "test/a.test.js": NT('test("ne", () => { assert.notEqual(2, 2); });') }),
  nt("h-assert-rejects-message", "assertion", {
    "test/a.test.js": NT('test("rm", async () => { await assert.rejects(async () => { throw new Error("one"); }, { message: "two" }); });'),
  }),
  nt("h-assert-mock-fn-calls", "assertion", {
    "test/a.test.js": NT('test("mock", (t) => { const f = t.mock.fn(); f(); f(); assert.equal(f.mock.callCount(), 1); });'),
  }),
  nt("h-assert-skip-todo-and-fail", "assertion", {
    "test/a.test.js": NT('test("skipped", { skip: true }, () => {});', 'test("todo", { todo: true }, () => {});', 'test("real failure", () => { assert.equal(typeof 1, "string"); });'),
  }),
  nt("h-assert-nested-describe-hooks", "assertion", {
    "test/a.test.js": L('import { describe, it, beforeEach } from "node:test";', 'import assert from "node:assert/strict";', 'describe("suite", () => { let n; beforeEach(() => { n = 1; }); it("uses hook", () => { assert.equal(n, 2); }); });'),
  }),
  nt("h-assert-tap-thrown-error", "assertion", {
    "src/risky.js": L('export function risky() { throw new Error("not implemented"); }'),
    "test/a.test.js": NT('import { risky } from "../src/risky.js";', 'test("risky", () => { risky(); });'),
  }, { cmd: "node --test --test-reporter=tap" }),
  nt("h-import-tap-missing-relative", "import", { "test/a.test.js": NT('import { add } from "../src/nope.js";', 'test("a", () => { assert.equal(add(1, 2), 3); });') }, { cmd: "node --test --test-reporter=tap" }),
  nt("h-import-tap-throws-at-import", "import", { "test/a.test.js": NT('throw new Error("boom while loading the test file");', 'test("x", () => {});') }, { cmd: "node --test --test-reporter=tap" }),
  nt("h-import-json-without-attribute", "import", {
    "data.json": '{"a":1}\n',
    "test/a.test.js": NT('import data from "../data.json";', 'test("a", () => { assert.equal(data.a, 1); });'),
  }),
  nt("h-infra-tap-test-timeout", "infra", { "test/a.test.js": NT('test("slow", { timeout: 100 }, async () => { await new Promise((r) => setTimeout(r, 3000)); });') }, { cmd: "node --test --test-reporter=tap" }),
  nt("h-infra-dot-reporter-timeout", "infra", { "test/a.test.js": NT('test("slow", { timeout: 100 }, async () => { await new Promise((r) => setTimeout(r, 3000)); });') }, { cmd: "node --test --test-reporter=dot" }),
  nt("h-infra-require-of-async-esm", "infra", {
    "package.json": PKG({ type: "commonjs" }),
    "src/tla.mjs": L("await Promise.resolve(1);", "export const x = 1;"),
    "test/a.test.js": L('const test = require("node:test");', 'const { x } = require("../src/tla.mjs");', 'test("a", () => { void x; });'),
  }),
  nt("h-infra-port-in-use", "infra", {
    "test/a.test.js": L('import test from "node:test";', 'import net from "node:net";', 'test("listen twice", async () => {', '  const a = net.createServer(); await new Promise((r) => a.listen(0, r));', '  const port = a.address().port;', '  const b = net.createServer();', '  await new Promise((res, rej) => { b.once("error", rej); b.listen(port, res); });', "});"),
  }),
  nt("h-infra-unknown-experimental-flag", "infra", { "test/a.test.js": NT('test("a", () => {});') }, { cmd: "node --test --experimental-bogus-feature" }),
  nt("h-syntax-tap-js", "syntax", { "test/a.test.js": L('import test from "node:test";', 'test("a", () => { const = 1; });') }, { cmd: "node --test --test-reporter=tap" }),
  nt("h-syntax-dot-js", "syntax", { "test/a.test.js": L('import test from "node:test";', 'test("a", () => { if (true { } });') }, { cmd: "node --test --test-reporter=dot" }),
);

/* ---------- tsc (held-out) ---------- */
const TS_NEXT_NO_EXT = TSCONFIG;
S.push(
  ts("h-generic-constraint", "syntax", { "src/a.ts": L("export function f<T extends string>(x: T): T { return x; }", "export const r = f<number>(1);") }),
  ts("h-possibly-undefined", "syntax", { "src/a.ts": L("export function f(o?: { n: number }): number { return o.n; }") }),
  ts("h-null-assign", "syntax", { "src/a.ts": L("export const s: string = null;") }),
  ts("h-class-missing-member", "syntax", { "src/a.ts": L("interface Shape { area(): number }", "export class Sq implements Shape { side = 1; }") }),
  ts("h-excess-property", "syntax", { "src/a.ts": L("interface P { x: number }", "export const p: P = { x: 1, y: 2 };") }),
  ts("h-wrong-return-type", "syntax", { "src/a.ts": L("export function f(): string { return 42; }") }),
  ts("h-property-typo", "syntax", { "src/a.ts": L('export const n = "abc".lenght;') }),
  ts("h-duplicate-identifier", "syntax", { "src/a.ts": L("export const a = 1;", "export const a = 2;") }),
  ts("h-private-access", "syntax", { "src/a.ts": L("class C { private secret = 1; }", "export const v = new C().secret;") }),
  ts("h-const-reassign", "syntax", { "src/a.ts": L("const c = 1;", "c = 2;", "export { c };") }),
  ts("h-syntax-class-member", "syntax", { "src/a.ts": L("export class C {", "  method( { }", "}") }),
  ts("h-syntax-template-literal", "syntax", { "src/a.ts": L("export const s = `never closed;") }),
  ts("h-import-missing-extension-nodenext", "import", { "tsconfig.json": TS_NEXT_NO_EXT, "src/a.ts": L('import { add } from "./math";', "export const r = add(1, 2);") }),
  ts("h-import-test-file-missing-module", "import", { "src/a.test.ts": L('import { ghost } from "./ghost.js";', "export const r = ghost();") }),
  ts("h-infra-missing-scoped-dependency", "infra", { "src/a.ts": L('import { x } from "@nonexistent-scope/pkg-xyz";', "export const r = x;") }),
  ts("h-infra-files-entry-missing", "infra", { "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true }, files: ["src/nope.ts"] }) }),
  ts("h-infra-invalid-lib", "infra", { "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true, lib: ["not-a-lib"] }, include: ["src"] }), "src/a.ts": L("export const y = 1;") }),
);

/* ---------- npm wrapper (held-out) ---------- */
S.push(
  np("h-test-vitest-mixed-assertions", "assertion", {
    "package.json": PKG({ scripts: { test: "vitest run" } }),
    "vitest.config.mjs": VT_CONFIG,
    "test/a.test.js": VT('import { add } from "../src/math.js";', 'test("ok", () => { expect(add(1, 1)).toBe(2); });', 'test("bad", () => { expect(add(1, 1)).toBe(3); });'),
  }, { nm: true }),
  np("h-test-node-test-if-present", "assertion", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": NT('test("bad", () => { assert.equal(1, 2); });'),
  }, { cmd: "npm test --if-present" }),
  np("h-test-node-test-timeout", "infra", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": NT('test("slow", { timeout: 100 }, async () => { await new Promise((r) => setTimeout(r, 3000)); });'),
  }),
  np("h-test-jest-not-installed", "infra", { "package.json": PKG({ scripts: { test: "jest" } }), "test/a.test.js": "" }),
  np("h-run-lint-eslint-not-installed", "infra", { "package.json": PKG({ scripts: { lint: "eslint ." } }) }, { cmd: "npm run lint" }),
  np("h-pretest-fails-command-not-found", "infra", { "package.json": PKG({ scripts: { pretest: "nonexistent-pre-step-xyz", test: "node --test" } }) }),
  np("h-package-json-invalid", "infra", { "package.json": "{ not json" }),
  np("h-run-build-tsc-fails", "syntax", {
    "package.json": PKG({ scripts: { build: "tsc -p ." } }),
    "tsconfig.json": TSCONFIG,
    "src/a.ts": L("export const s: string = 1;"),
  }, { nm: true, cmd: "npm run build" }),
  np("h-test-node-test-missing-import", "import", {
    "package.json": PKG(NPM_NODE_TEST),
    "test/a.test.js": NT('import { x } from "../src/math.js";', 'test("a", () => { assert.equal(x, 1); });'),
  }),
);

/* ------------------------------------------------------------------ runner (mirrors runShell in src/eval/gitutil.ts) */

/** Same rule as scrubEnv in src/worker/guard.ts. */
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

/** Replace `from` (all separator styles) by `to` (same style) in `text`. */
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
    const st = fs.lstatSync(p);
    if (!st.isSymbolicLink()) return;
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
  // refuse to recurse if a link survived: it could point at this repo's node_modules
  if (fs.existsSync(path.join(dir, "node_modules")) && fs.lstatSync(path.join(dir, "node_modules")).isSymbolicLink()) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (e) {
    // a lingering worker may still hold a file (EPERM on Windows); the next run removes the leftover, never fail a capture over it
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
let skipped = 0;

for (const s of S) {
  if (ONLY && s.runner !== ONLY) continue;
  if (NAME && !s.name.includes(NAME)) continue;
  if (HELD_OUT && !s.name.startsWith("h-")) continue;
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
    console.log(`SKIP ${s.runner}/${s.name}: exit 0 (not a failure, no fixture written)`);
    continue;
  }
  const file = path.join(OUT, s.runner, `${s.name}.${s.kind}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# exit: ${r.code}\n${normalisePaths(r.tail, pairs)}`);
  counts[s.runner] = (counts[s.runner] ?? 0) + 1;
  console.log(`ok   ${s.runner}/${s.name}.${s.kind} (exit ${r.code}, ${r.tail.length} chars)`);
}

const nmAfter = fs.readdirSync(repoNm).length;
console.log("\ncaptured:", JSON.stringify(counts), "skipped:", skipped);
if (nmBefore !== nmAfter) {
  console.error(`WARNING: this repo's node_modules entry count changed (${nmBefore} -> ${nmAfter})`);
  process.exitCode = 1;
}
