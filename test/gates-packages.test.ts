import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runShell, type ShellResult } from "../src/eval/gitutil.ts";
import { defineGate, GateDefSchema, isBlockingFailure, pickBest, runGates, type ShellRunner } from "../src/gates/index.ts";
import { packageCommandCwd, packageGateName, touchedPackages } from "../src/gates/packages.ts";
import { detectPackages } from "../src/onboard/detect/packages.ts";
import { WHOLE_SUITE, analyseRepeatedRuns, runBaselineRepeated } from "../src/onboard/flaky.ts";
import { acceptanceCmd, acceptanceCmdFor, baselineFor, flakyFor, integrationGateDefs, taskGateDefs } from "../src/pipeline/gatedefs.ts";
import { renderReceiptMarkdown } from "../src/pipeline/receipt.ts";
import { RepoConfigSchema, type GateResult, type PackageCfg, type Receipt, type RepoConfig } from "../src/schemas/index.ts";
import { buildRepo } from "./eval-fixture.ts";

const res = (code: number | null, tail = "", over: Partial<ShellResult> = {}): ShellResult => ({ code, timedOut: false, tail, ms: 3, ...over });
const j = (o: unknown) => JSON.stringify(o, null, 2);
const cmd = (c: string, baseline: "pass" | "fail" | "timeout" | "not_run" = "not_run", extra: Record<string, unknown> = {}) => ({ cmd: c, timeoutMs: 60_000, baseline, ...extra });

function repoCfg(over: Record<string, unknown> = {}): RepoConfig {
  return RepoConfigSchema.parse({
    repoId: "mono",
    name: "mono",
    sourcePath: "/nowhere",
    defaultBranch: "main",
    headSha: "0".repeat(40),
    stack: "node",
    commands: {},
    map: { fileCount: 1, byExtension: {}, topDirs: [], testDirs: [], sourceRoots: [] },
    warnings: [],
    onboardedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  });
}

const pkgA: PackageCfg = { root: "packages/a", name: "a", stack: "node/node:test", commands: { typecheck: cmd("npm run typecheck"), test: cmd("npm test", "pass"), testTargeted: "node --test {files}" } };
const pkgB: PackageCfg = { root: "packages/b", name: "b", stack: "node/vitest", commands: { lint: cmd("npm run lint"), test: cmd("npx vitest run", "fail", { flaky: ["b flaky one"] }), testTargeted: "npx vitest run {files}" } };
const mono = () => repoCfg({ packages: [pkgA, pkgB], commands: { lint: cmd("root-lint", "pass"), test: cmd("root-test", "pass"), testTargeted: "node --test {files}" } });

/** Records (cmd, cwd) of every run; maps cmd -> result (default exit 0). */
function recorder(map: Record<string, ShellResult> = {}) {
  const calls: Array<{ cmd: string; cwd: string }> = [];
  const run: ShellRunner = (c, cwd) => {
    calls.push({ cmd: c, cwd });
    return map[c] ?? res(0);
  };
  return { run, calls };
}

describe("touchedPackages / packageCommandCwd", () => {
  const pk = [{ root: "packages/a" }, { root: "packages/a/inner" }, { root: "apps/web" }];
  it("longest-prefix match; outside any package = repo level (empty string); renames list both paths; backslashes normalised", () => {
    expect(touchedPackages(["packages/a/x.ts"], pk)).toEqual(["packages/a"]);
    expect(touchedPackages(["packages/a/inner/y.ts"], pk)).toEqual(["packages/a/inner"]);
    expect(touchedPackages(["packages/a/x.ts", "apps/web/p.tsx", "README.md"], pk)).toEqual(["", "apps/web", "packages/a"]);
    expect(touchedPackages(["packages/a/old.ts", "apps/web/new.ts"], pk)).toEqual(["apps/web", "packages/a"]); // rename a -> web
    expect(touchedPackages(["packages\\a\\x.ts"], pk)).toEqual(["packages/a"]);
    expect(touchedPackages(["packages/ab/x.ts"], pk)).toEqual([""]); // prefix must end at a path separator
    expect(touchedPackages([], pk)).toEqual([]);
    expect(touchedPackages(["x"], [])).toEqual([""]);
  });
  it("packageCommandCwd joins the worktree and the package root", () => {
    expect(packageCommandCwd("/w", { root: "packages/a" })).toBe(path.join("/w", "packages", "a"));
    expect(packageCommandCwd("/w", { root: "" })).toBe("/w");
    expect(packageGateName("typecheck", "packages/api/")).toBe("typecheck@packages/api");
  });
});

describe("package-scoped gate definitions", () => {
  it("task phase: only the touched package's build/typecheck/lint, named <cmd>@<root>, with cwd; scripted runner sees the package dir", async () => {
    const repo = mono();
    const defs = taskGateDefs(repo, undefined, ["packages/a/src/x.ts"]);
    expect(defs.map((d) => d.name)).toEqual(["typecheck@packages/a", "scope", "diff_size"]);
    expect(defs[0]).toMatchObject({ cmd: "npm run typecheck", cwd: "packages/a", phase: "task" });
    const { run, calls } = recorder();
    const out = await runGates({ defs, cwd: "/w", run, ctx: { changedPaths: ["packages/a/src/x.ts"], whitelist: ["packages/a/**"], diff: { files: 1, insertions: 1, deletions: 0 } } });
    expect(out.map((r) => [r.name, r.status])).toEqual([["typecheck@packages/a", "pass"], ["scope", "pass"], ["diff_size", "pass"]]);
    expect(calls).toEqual([{ cmd: "npm run typecheck", cwd: path.join("/w", "packages/a") }]);
  });

  it("a change in b runs b's lint in b's dir and never a's gates; a repo-level path adds the repo-level commands (no cwd)", () => {
    const repo = mono();
    expect(taskGateDefs(repo, undefined, ["packages/b/index.ts"]).map((d) => d.name)).toEqual(["lint@packages/b", "scope", "diff_size"]);
    const both = taskGateDefs(repo, undefined, ["packages/a/x.ts", "packages/b/y.ts", "tsconfig.json"]);
    expect(both.map((d) => d.name)).toEqual(["lint", "typecheck@packages/a", "lint@packages/b", "scope", "diff_size"]);
    expect(both.find((d) => d.name === "lint")!.cwd).toBeUndefined();
  });

  it("without changedPaths every package is covered; without packages behaviour is unchanged (existing call sites)", () => {
    expect(taskGateDefs(mono()).map((d) => d.name)).toEqual(["lint", "typecheck@packages/a", "lint@packages/b", "scope", "diff_size"]);
    const plain = repoCfg({ commands: { build: cmd("b"), typecheck: cmd("t"), lint: cmd("l"), test: cmd("x") } });
    expect(taskGateDefs(plain, { cmd: "acc" }, ["whatever.ts"]).map((d) => d.name)).toEqual(["build", "typecheck", "lint", "scope", "diff_size", "acceptance"]);
    expect(integrationGateDefs(plain, { cmd: "acc" }).map((d) => d.name)).toEqual(["build", "typecheck", "lint", "test", "acceptance"]);
    expect(taskGateDefs(plain)[0]!.cwd).toBeUndefined();
  });

  it("integration / delivery: repo-level commands always + the FULL test of every touched package", () => {
    const repo = mono();
    const d = integrationGateDefs(repo, { cmd: "acc" }, "delivery", ["packages/b/y.ts"]);
    expect(d.map((x) => x.name)).toEqual(["lint", "test", "lint@packages/b", "test@packages/b", "acceptance"]);
    expect(d.every((x) => x.phase === "delivery" && x.required)).toBe(true);
    expect(d.find((x) => x.name === "test@packages/b")).toMatchObject({ cmd: "npx vitest run", cwd: "packages/b" });
    expect(integrationGateDefs(repo, undefined, "integration", ["packages/a/x.ts"]).map((x) => x.name)).toEqual(["lint", "test", "typecheck@packages/a", "test@packages/a"]);
  });

  it("baselineFor / flakyFor include the per-package gate names", () => {
    const repo = mono();
    expect(baselineFor(repo)).toEqual({ lint: "pass", test: "pass", "typecheck@packages/a": "not_run", "test@packages/a": "pass", "lint@packages/b": "not_run", "test@packages/b": "fail" });
    expect(flakyFor(repo)).toEqual({ "test@packages/b": ["b flaky one"] });
    expect(flakyFor(repoCfg())).toEqual({});
  });

  it("a gate cwd that escapes the worktree is an error, not a run", async () => {
    const { run, calls } = recorder();
    const out = await runGates({ defs: [defineGate({ name: "x", cmd: "c", cwd: "../outside", phase: "task" }), defineGate({ name: "y", cmd: "c", cwd: "/abs", phase: "task" })], cwd: "/w", run });
    expect(out.map((r) => r.status)).toEqual(["error", "error"]);
    expect(out[0]!.detail).toContain("escapes");
    expect(calls).toEqual([]);
    expect(GateDefSchema.safeParse({ name: "z", cmd: "c", phase: "task", cwd: "" }).success).toBe(false);
  });
});

describe("acceptanceCmdFor", () => {
  it("test file inside a package: the package's targeted template with package-relative paths and the package dir as cwd", () => {
    expect(acceptanceCmdFor(mono(), ["packages/a/test/x.test.js"])).toEqual({ cmd: "node --test test/x.test.js", cwd: "packages/a" });
    expect(acceptanceCmdFor(mono(), ["packages/b/t/a.test.ts", "packages/b/t/b.test.ts"])).toEqual({ cmd: "npx vitest run t/a.test.ts t/b.test.ts", cwd: "packages/b" });
  });
  it("file outside packages uses the repo-level command, no cwd; legacy repos get exactly acceptanceCmd", () => {
    expect(acceptanceCmdFor(mono(), ["test/root.test.js"])).toEqual({ cmd: "node --test test/root.test.js" });
    const plain = repoCfg({ commands: { test: cmd("npm test"), testTargeted: "node --test {files}" } });
    expect(acceptanceCmdFor(plain, ["t/a.test.js"])).toEqual({ cmd: acceptanceCmd(plain, ["t/a.test.js"]) });
    expect(acceptanceCmdFor(repoCfg(), ["t/a.test.js"])).toBeUndefined();
  });
  it("package runner without {files}: its whole-suite command; spanning packages: one run per package", () => {
    const noFiles = repoCfg({ packages: [{ ...pkgA, commands: { test: cmd("go test ./..."), testTargeted: "go test ./..." } }, pkgB] });
    expect(acceptanceCmdFor(noFiles, ["packages/a/x_test.go"])).toEqual({ cmd: "go test ./...", cwd: "packages/a" });
    expect(acceptanceCmdFor(mono(), ["packages/a/t/x.test.js", "packages/b/t/y.test.ts", "r.test.js"])).toEqual({
      cmd: "node --test t/x.test.js",
      cwd: "packages/a",
      extra: [{ cmd: "npx vitest run t/y.test.ts", cwd: "packages/b" }, { cmd: "node --test r.test.js" }],
    });
  });
  it("acceptance gates carry the cwd; extra runs become acceptance@<dir>", async () => {
    const plan = acceptanceCmdFor(mono(), ["packages/a/t/x.test.js", "packages/b/t/y.test.ts"])!;
    const defs = integrationGateDefs(mono(), plan, "integration", []);
    const acc = defs.filter((d) => d.name.startsWith("acceptance"));
    expect(acc.map((d) => [d.name, d.cwd, d.required])).toEqual([["acceptance", "packages/a", true], ["acceptance@packages/b", "packages/b", true]]);
    const { run, calls } = recorder();
    await runGates({ defs: acc, cwd: "/w", run });
    expect(calls.map((c) => c.cwd)).toEqual([path.join("/w", "packages/a"), path.join("/w", "packages/b")]);
  });
});

describe("blame exclusion for quarantined flaky tests (scripted runner)", () => {
  const def = defineGate({ name: "test", cmd: "pytest", phase: "integration" });
  const failing = (...names: string[]) => res(1, `${names.map((n) => `FAILED t.py::${n} - assert`).join("\n")}\n${names.length} failed`);
  const run1 = (r: ShellResult): ShellRunner => () => r;

  it("every failing test is quarantined: flagged baselineBroken with an explanation, not blocking", async () => {
    const [g] = await runGates({ defs: [def], cwd: "/w", run: run1(failing("flaky_a", "flaky_b")), baseline: { test: "pass" }, ctx: { flakyTests: ["flaky_a", "t.py::flaky_b"] } });
    expect(g).toMatchObject({ status: "fail", baselineBroken: true });
    expect(g!.detail).toContain("only quarantined flaky tests failed");
    expect(g!.detail).toContain("not blamed");
    expect(isBlockingFailure(g!)).toBe(false);
  });

  it("some failing tests are quarantined and some are not: a normal blocking failure, the detail lists both", async () => {
    const [g] = await runGates({ defs: [def], cwd: "/w", run: run1(failing("flaky_a", "real_bug")), baseline: { test: "pass" }, ctx: { flakyTests: ["flaky_a"] } });
    expect(g!.baselineBroken).toBeUndefined();
    expect(isBlockingFailure(g!)).toBe(true);
    expect(g!.detail).toMatch(/failing tests: t\.py::real_bug \(not known flaky: regression\); t\.py::flaky_a \(quarantined flaky\)/);
  });

  it("per-gate lists apply to that gate only; nothing parseable, no flaky list or a possibly truncated tail are never excused", async () => {
    const pkgDef = defineGate({ name: "test@packages/b", cmd: "pytest", phase: "integration", cwd: "packages/b" });
    const ctx = { flakyByGate: { "test@packages/b": ["flaky_a"] } };
    const [onPkg, onRoot] = await runGates({ defs: [pkgDef, def], cwd: "/w", run: run1(failing("flaky_a")), ctx });
    expect(onPkg).toMatchObject({ baselineBroken: true });
    expect(onRoot!.baselineBroken).toBeUndefined();
    const [unknown] = await runGates({ defs: [def], cwd: "/w", run: run1(res(1, "segfault")), ctx: { flakyTests: ["flaky_a"] } });
    expect(isBlockingFailure(unknown!)).toBe(true);
    const [none] = await runGates({ defs: [def], cwd: "/w", run: run1(failing("flaky_a")) });
    expect(isBlockingFailure(none!)).toBe(true);
    const big = res(1, `${"x".repeat(5950)}\nFAILED t.py::flaky_a - assert`);
    const [trunc] = await runGates({ defs: [def], cwd: "/w", run: run1(big), ctx: { flakyTests: ["flaky_a"] } });
    expect(isBlockingFailure(trunc!)).toBe(true);
    expect(trunc!.detail).toContain("truncated");
  });

  it("a flaky-only failure does not disqualify a candidate in ranking", async () => {
    const [g] = await runGates({ defs: [def], cwd: "/w", run: run1(failing("flaky_a")), ctx: { flakyTests: ["flaky_a"] } });
    const best = pickBest([{ id: "c1", gates: [g!], diff: { files: 1, insertions: 1, deletions: 0 }, tokens: 1 }]);
    expect(best?.candidate.id).toBe("c1");
  });
});

/* ------------------------------------------------------------------ */
/* Real monorepo: 2 node:test packages, no dependencies                */
/* ------------------------------------------------------------------ */

const tmps: string[] = [];
const PKG = (name: string, scripts: Record<string, string>) => j({ name, version: "1.0.0", private: true, scripts });
const A_TEST = `const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
test("a runs in its own package dir", () => { assert.strictEqual(path.basename(process.cwd()), "a"); });
`;
const B_GREEN = `const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
test("b runs in its own package dir", () => { assert.strictEqual(path.basename(process.cwd()), "b"); });
`;
const B_RED = `const test = require("node:test");
const assert = require("node:assert");
test("b is red on the base", () => { assert.strictEqual(1 + 1, 3); });
test("b has a green test too", () => { assert.ok(true); });
`;
const B_FLAKY = `const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
test("sometimes fails", () => {
  const f = process.env.FLAKY_COUNTER;
  const n = Number(fs.existsSync(f) ? fs.readFileSync(f, "utf8") : 0) + 1;
  fs.writeFileSync(f, String(n));
  assert.ok(n % 2 === 1, "flaked on run " + n);
});
test("always fine", () => { assert.ok(true); });
`;

function monorepo(bTest: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-gp-"));
  tmps.push(dir);
  buildRepo(dir, [
    {
      msg: "init",
      files: {
        "package.json": j({ name: "mono", private: true, workspaces: ["packages/*"] }),
        "packages/a/package.json": PKG("@m/a", { test: "node --test", typecheck: "node typecheck.js" }),
        "packages/a/typecheck.js": 'console.log("typecheck ran in " + process.cwd());\n',
        "packages/a/a.test.js": A_TEST,
        "packages/a/src.js": "module.exports = 1;\n",
        "packages/b/package.json": PKG("@m/b", { test: "node --test" }),
        "packages/b/b.test.js": bTest,
        "packages/b/src.js": "module.exports = 2;\n",
      },
    },
  ]);
  return dir;
}

function configFrom(dir: string, patch: (pk: PackageCfg[]) => PackageCfg[] = (x) => x): RepoConfig {
  return repoCfg({ packages: patch(detectPackages(dir, "HEAD").packages) });
}
const realRun = (c: string, cwd: string, to: number) => runShell(c, cwd, to);
const ctxFor = (paths: string[]) => ({ changedPaths: paths, whitelist: ["packages/**"], diff: { files: paths.length, insertions: 1, deletions: 0 } });

afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

describe("real 2-package monorepo (node --test)", () => {
  let dir: string;
  beforeAll(() => {
    dir = monorepo(B_GREEN);
  });

  it("detects the two packages with their own commands", () => {
    const pk = detectPackages(dir, "HEAD").packages;
    expect(pk.map((p) => [p.root, p.stack, p.commands.test?.cmd, p.commands.typecheck?.cmd])).toEqual([
      ["packages/a", "node/node:test", "npm test", "npm run typecheck"],
      ["packages/b", "node/node:test", "npm test", undefined],
    ]);
  });

  it("a change under packages/a runs ONLY a's gates, in a's directory (real runs prove the cwd)", async () => {
    const repo = configFrom(dir);
    const paths = ["packages/a/src.js"];
    const defs = [...taskGateDefs(repo, undefined, paths), ...integrationGateDefs(repo, undefined, "integration", paths)].filter((d) => d.kind === "command");
    expect(defs.map((d) => d.name)).toEqual(["typecheck@packages/a", "typecheck@packages/a", "test@packages/a"]);
    const out = await runGates({ defs: [defs[0]!, defs[2]!], cwd: dir, ctx: ctxFor(paths), baseline: baselineFor(repo) });
    expect(out.map((r) => [r.name, r.status])).toEqual([["typecheck@packages/a", "pass"], ["test@packages/a", "pass"]]);
    expect(out[0]!.outputTail).toContain(path.join(dir, "packages", "a")); // the package's own typecheck.js ran with cwd = package dir
    // the same test file run from the repo root instead of the package dir fails: package-scoped cwd really matters
    const wrong = await runGates({ defs: [defineGate({ name: "wrong-cwd", cmd: "node --test packages/a/a.test.js", phase: "task" })], cwd: dir, run: realRun });
    expect(wrong[0]!.status).toBe("fail"); // a's test asserts basename(cwd) === "a"
  }, 120_000);

  it("a regression in a is blamed on the candidate while b is untouched", async () => {
    const repo = configFrom(dir, (pk) => pk.map((p) => ({ ...p, commands: { ...p.commands, ...(p.commands.test ? { test: { ...p.commands.test, baseline: "pass" as const } } : {}) } })));
    fs.writeFileSync(path.join(dir, "packages", "a", "a.test.js"), A_TEST.replace('"a"', '"zzz"'));
    try {
      const out = await runGates({ defs: integrationGateDefs(repo, undefined, "integration", ["packages/a/src.js"]), cwd: dir });
      expect(out.map((r) => [r.name, r.status])).toEqual([["typecheck@packages/a", "pass"], ["test@packages/a", "fail"]]);
      expect(out.filter(isBlockingFailure).map((r) => r.name)).toEqual(["test@packages/a"]);
    } finally {
      fs.writeFileSync(path.join(dir, "packages", "a", "a.test.js"), A_TEST);
    }
  }, 120_000);
});

describe("real seeded-red baseline in one package", () => {
  it("is detected as stable_fail by the repeated baseline, recorded, and does not blame candidates; the other package still blames", async () => {
    const dir = monorepo(B_RED);
    const detected = detectPackages(dir, "HEAD").packages;
    const bCmd = detected.find((p) => p.root === "packages/b")!.commands.test!;
    const rep = await runBaselineRepeated(realRun, bCmd.cmd, path.join(dir, "packages", "b"), 120_000, 3);
    expect(rep.verdict).toBe("stable_fail");
    expect(rep.baseline).toBe("fail");
    expect(rep.stableFailing).toEqual(["b is red on the base"]);
    expect(rep.baselineRuns).toEqual(["fail", "fail", "fail"]);

    const repo = repoCfg({
      packages: detected.map((p) => (p.root === "packages/b" ? { ...p, commands: { ...p.commands, test: { ...bCmd, baseline: rep.baseline, baselineRuns: rep.baselineRuns } } } : p)),
    });
    expect(baselineFor(repo)["test@packages/b"]).toBe("fail");

    const paths = ["packages/b/src.js"];
    const gates = await runGates({ defs: integrationGateDefs(repo, undefined, "integration", paths), cwd: dir, baseline: baselineFor(repo), ctx: ctxFor(paths) });
    const g = gates.find((x) => x.name === "test@packages/b")!;
    expect(g).toMatchObject({ status: "fail", baselineBroken: true });
    expect(g.detail).toContain("already fail on base");
    expect(gates.filter(isBlockingFailure)).toEqual([]);
    const best = pickBest([{ id: "c", gates, diff: { files: 1, insertions: 1, deletions: 0 }, tokens: 1 }]);
    expect(best?.candidate.id).toBe("c");

    // and the receipt shows it honestly
    const md = renderReceiptMarkdown(receipt(gates), { humanNextSteps: ["merge"], repoConfig: repo });
    expect(md).toContain("## Pre-existing / not blamed");
    expect(md).toContain("test@packages/b");
    expect(md).toMatch(/test@packages\/b \| fail \| fail \(fail, fail, fail\)/);
  }, 180_000);
});

describe("real seeded flaky test (counter file controls it)", () => {
  it("analyseRepeatedRuns flags it flaky, and the gate does not blame a candidate for it but still blames a real regression", async () => {
    const dir = monorepo(B_FLAKY);
    const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "factory-gp-cnt-")), "counter");
    tmps.push(path.dirname(counter));
    const before = process.env.FLAKY_COUNTER;
    process.env.FLAKY_COUNTER = counter;
    try {
      const bDir = path.join(dir, "packages", "b");
      const rep = await runBaselineRepeated(realRun, "npm test", bDir, 120_000, 3); // runs 1,2,3 -> pass, FAIL, pass
      expect(rep.baselineRuns).toEqual(["pass", "fail", "pass"]);
      expect(rep).toMatchObject({ verdict: "flaky", flaky: ["sometimes fails"], stableFailing: [], baseline: "pass" });
      expect(analyseRepeatedRuns(rep.runs).flaky).toEqual(["sometimes fails"]);

      const detected = detectPackages(dir, "HEAD").packages;
      const repo = repoCfg({
        packages: detected.map((p) => (p.root === "packages/b" ? { ...p, commands: { ...p.commands, test: { ...p.commands.test!, baseline: rep.baseline, baselineRuns: rep.baselineRuns, flaky: rep.flaky } } } : p)),
      });
      expect(flakyFor(repo)).toEqual({ "test@packages/b": ["sometimes fails"] });

      const paths = ["packages/b/src.js"];
      const defs = integrationGateDefs(repo, undefined, "integration", paths).filter((d) => d.name === "test@packages/b");
      const opts = { defs, cwd: dir, baseline: baselineFor(repo), ctx: { ...ctxFor(paths), flakyByGate: flakyFor(repo) } };

      fs.writeFileSync(counter, "3"); // next run is #4 -> the flaky test fails
      const [flakedOnly] = await runGates(opts);
      expect(flakedOnly).toMatchObject({ status: "fail", baselineBroken: true });
      expect(flakedOnly!.detail).toContain("only quarantined flaky tests failed");
      expect(isBlockingFailure(flakedOnly!)).toBe(false);

      // a REAL regression next to the flaky failure: still blamed
      fs.writeFileSync(path.join(bDir, "real.test.js"), `require("node:test")("real regression", () => { throw new Error("boom"); });\n`);
      fs.writeFileSync(counter, "5"); // next run is #6 -> flaky fails again
      const [mixed] = await runGates(opts);
      expect(mixed!.baselineBroken).toBeUndefined();
      expect(isBlockingFailure(mixed!)).toBe(true);
      expect(mixed!.detail).toContain("real regression");
      expect(mixed!.detail).toContain("sometimes fails");

      // receipt lists the quarantined test
      const md = renderReceiptMarkdown(receipt([flakedOnly!]), { humanNextSteps: ["merge"], repoConfig: repo });
      expect(md).toContain("Quarantined flaky tests");
      expect(md).toContain("`sometimes fails`");
    } finally {
      if (before === undefined) delete process.env.FLAKY_COUNTER;
      else process.env.FLAKY_COUNTER = before;
    }
  }, 240_000);

  it("a whole-suite flip with no parseable names is reported as <whole suite> and records a failing baseline", () => {
    const r = analyseRepeatedRuns([{ code: 0, timedOut: false, tail: "ok" }, { code: 2, timedOut: false, tail: "weird" }, { code: 0, timedOut: false, tail: "ok" }]);
    expect(r).toMatchObject({ verdict: "flaky", flaky: [WHOLE_SUITE], baseline: "fail" });
  });
});

describe("receipt: pre-existing / not blamed", () => {
  const g = (over: Partial<GateResult>): GateResult => ({ name: "test", status: "pass", required: true, durationMs: 5, ...over });

  it("lists baselineBroken gates with their config baseline and why; flaky tests; toolchain versions", () => {
    const repo = repoCfg({
      commands: { test: cmd("npm test", "fail", { baselineRuns: ["fail", "fail", "fail"], flaky: ["suite > flaky one"] }) },
      toolchain: { checkedAt: "2026-01-01T00:00:00.000Z", tools: [{ name: "node", found: true, version: "v24.11.0" }, { name: "go", found: false, hint: "install go" }], missing: ["go"] },
    });
    const md = renderReceiptMarkdown(receipt([g({}), g({ name: "lint", status: "fail", baselineBroken: true, detail: "exit code 1 (already fail on base: pre-existing)" })]), { humanNextSteps: ["merge"], repoConfig: repo });
    expect(md).toContain("## Pre-existing / not blamed");
    expect(md).toMatch(/\| lint \| fail \| unknown \(repo config not provided\) \|/);
    expect(md).toContain("`test`: `suite > flaky one` (baseline runs: fail, fail, fail)");
    expect(md).toContain("Toolchain on the host at onboarding: node (v24.11.0)");
    expect(md).not.toContain("go (");
  });

  it("is omitted entirely when nothing is pre-existing, flaky or recorded", () => {
    expect(renderReceiptMarkdown(receipt([g({})]), { humanNextSteps: ["merge"] })).not.toContain("Pre-existing");
    expect(renderReceiptMarkdown(receipt([g({})]), { humanNextSteps: ["merge"], repoConfig: repoCfg() })).not.toContain("Pre-existing");
  });

  it("still lists a baselineBroken gate when no repo config is passed (older call sites)", () => {
    const md = renderReceiptMarkdown(receipt([g({ status: "fail", baselineBroken: true })]), { humanNextSteps: ["merge"] });
    expect(md).toContain("## Pre-existing / not blamed");
    expect(md).toContain("unknown (repo config not provided)");
  });
});

function receipt(gates: GateResult[]): Receipt {
  return {
    workOrderId: "wo-1",
    repoId: "mono",
    branch: "factory-delivery/wo-1",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    title: "t",
    specSummary: "s",
    gates,
    acceptanceTests: [],
    cost: { tokensIn: 0, tokensOut: 0, usd: 0 },
    models: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}
