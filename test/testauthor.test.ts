import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { leftovers } from "../src/vcs/hygiene.ts";
import { tryGit } from "../src/vcs/util.ts";
import { ensureIntegration } from "../src/pipeline/common.ts";
import { checkTestFiles, isTestPath, testAuthorStage, TEST_ATTEMPT_ARTIFACT } from "../src/pipeline/testauthor.ts";
import { ARTIFACT, TransportError, type AcceptanceTestsArtifact, type StageContext, type Transport } from "../src/pipeline/types.ts";
import { SpecSchema, type Spec } from "../src/schemas/index.ts";
import { ACCEPTANCE_TEST, fingerprintRepo, makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport, type Rule } from "./helpers/scriptedTransport.ts";

vi.mock("../src/pipeline/context.ts", () => ({
  buildContextPack: vi.fn(() => ({ text: "CONTEXT-PACK: src/slug.js exports slugify(s)", files: ["src/slug.js"], truncated: false, sections: [] })),
}));

const SPEC: Spec = SpecSchema.parse({
  problem: "slugify keeps punctuation and repeated dashes.",
  acceptance: [
    { id: "AC-1", given: "Hello, World!!", when: "slugify is called", then: "returns hello-world" },
    { id: "AC-2", given: "a -- b", when: "slugify is called", then: "returns a-b" },
  ],
  affectedAreas: ["src/slug.js"],
});

const TEST_PATH = "test/slug.acceptance.test.js";
const GOOD = { files: [{ path: TEST_PATH, content: ACCEPTANCE_TEST }], notes: "covers AC-1 and AC-2" };
const role = "test_author";

let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
});

async function setup(rules: Rule[]) {
  const transport = scriptedTransport(rules);
  const f = await makeFixture({ transport: transport as Transport });
  fx = f;
  const wo = f.newWorkOrder();
  f.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
  const run = (repo = f.repo) => testAuthorStage({ deps: f.deps, wo: f.store.getWorkOrder(wo.id)!, repo } satisfies StageContext);
  return { f, wo, transport, run };
}

/** created -> ... -> test_authoring through the real machine. */
function toTestAuthoring(f: Fixture, woId: string): void {
  f.store.applyTransition(woId, "started");
  f.store.applyTransition(woId, "triage_completed", { kind: "bug", size: "s", route: "single" });
  f.store.applyTransition(woId, "spec_drafted", { specVersion: 1 });
  f.store.applyTransition(woId, "spec_approved", { by: "human", specVersion: 1 });
}

const buggy = (name: string, body: string) => ({ files: [{ path: TEST_PATH, content: `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/slug.js";\n${body.replaceAll("NAME", name)}\n` }] });

describe("harness checks (pure)", () => {
  const base = { spec: SPEC, testDirs: ["test"], existing: ["test/util.test.js", "src/util.js"], maxFileChars: 1000 };
  const f = (p: string, content = "AC-1 AC-2") => ({ path: p, content });
  it("accepts a new test file naming every AC", () => {
    expect(checkTestFiles({ ...base, files: [f("test\\new.test.js")] })).toMatchObject({ ok: true, files: [{ path: "test/new.test.js" }] });
  });
  it("rejects escapes, non-test dirs, overwrites (any case), oversize, secrets, missing ACs", () => {
    const r = (x: ReturnType<typeof f>[]) => checkTestFiles({ ...base, files: x }).violations.join("|");
    expect(r([f("../x.test.js")])).toMatch(/not a repo-relative/);
    expect(r([f("/abs/x.test.js")])).toMatch(/not a repo-relative/);
    expect(r([f("src/helper.js")])).toMatch(/not in a test directory/);
    expect(r([f("test/UTIL.test.js")])).toMatch(/already exists/);
    expect(r([f("test/a.test.js", "x".repeat(1001))])).toMatch(/over the 1000 limit/);
    expect(r([f("test/a.test.js", `AC-1 AC-2 const k = "sk-${"a".repeat(30)}"`)])).toMatch(/secret/);
    expect(r([f("test/a.test.js", "AC-1 only")])).toMatch(/AC-2 has no test/);
    expect(r([f("test/a.test.js", "AC-1 AC-20")])).toMatch(/AC-2 has no test/);
    expect(r([f("test/a.test.js"), f("test/A.test.js")])).toMatch(/listed twice/);
    expect(r([f(".github/workflows/x.test.yml")])).toMatch(/protected/);
  });
  it("isTestPath recognises conventional layouts", () => {
    for (const p of ["test/a.js", "tests/a.py", "pkg/__tests__/a.ts", "spec/a.rb", "src/a.test.ts", "src/a.spec.js", "pkg/test_a.py", "pkg/a_test.go", "custom/t/a.js"]) expect(isTestPath(p, ["custom/t"])).toBe(true);
    for (const p of ["src/a.js", "README.md", "latest/a.js", "contest.js"]) expect(isTestPath(p, [])).toBe(false);
  });
});

describe("testAuthorStage", () => {
  it("happy path: commits the tests on the integration branch, stores the artifact, leaves source and client untouched", async () => {
    const { f, wo, run, transport } = await setup([{ role, replies: [GOOD] }]);
    const before = fingerprintRepo(f.clientPath);
    const res = await run();
    expect(res).toMatchObject({ type: "tests_authored", payload: { testFiles: [TEST_PATH] } });

    const art = f.store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)!.body;
    expect(art.files).toEqual([TEST_PATH]);
    expect(art.cmd).toContain(TEST_PATH);
    expect(art.specVersion).toBe(1);
    expect(art.redEvidence).toMatch(/AssertionError|expected|not ok/i);

    const integ = ensureIntegration(f.deps, f.store.getWorkOrder(wo.id)!, f.repo);
    expect(tryGit(integ.path, ["rev-parse", "HEAD"]).stdout.trim()).toBe(art.commitSha);
    expect(tryGit(integ.path, ["rev-parse", "HEAD~1"]).stdout.trim()).toBe(integ.baseSha);
    expect(tryGit(integ.path, ["diff", "--name-status", integ.baseSha, "HEAD"]).stdout.trim().replace(/\s+/g, " ")).toBe(`A ${TEST_PATH}`);
    expect(leftovers(integ.path)).toEqual([]);
    expect(tryGit(integ.path, ["show", `HEAD:${TEST_PATH}`]).stdout).toBe(ACCEPTANCE_TEST);
    expect(fs.readFileSync(path.join(integ.path, "src/slug.js"), "utf8")).toContain('.replace(/\\s+/g, "-")');

    const attempt = f.store.getArtifact<{ redClass: string; files: unknown[] }>(wo.id, TEST_ATTEMPT_ARTIFACT)!.body;
    expect(attempt.redClass).toBe("assertion");
    expect(f.store.listAttempts(wo.id, { taskId: "test_author" })).toHaveLength(1);
    const sys = transport.calls[0]!.messages.find((m) => m.role === "system")!.content;
    expect(sys.split("\n")[0]).toBe("ROLE: test_author");
    const user = transport.calls[0]!.messages.find((m) => m.role === "user")!.content;
    expect(user).toContain("AC-1: Given");
    expect(user).toContain("CONTEXT-PACK");
    expect(user).toContain("test/util.test.js");
    expect(user).toMatch(/node --test/);
    expect(fingerprintRepo(f.clientPath)).toBe(before);
  });

  it("tests that PASS on base => tests_invalid, worktree reset to base", async () => {
    const pass = buggy("x", `test("AC-1 NAME", () => assert.equal(slugify("a b"), "a-b"));\ntest("AC-2 NAME", () => assert.equal(slugify("x"), "x"));`);
    const { f, wo, run } = await setup([{ role, replies: [pass] }]);
    const res = await run();
    expect(res.type).toBe("tests_invalid");
    expect(String(res.payload.reason)).toContain("PASS on base");
    expect(f.store.getArtifact(wo.id, ARTIFACT.acceptanceTests)).toBeUndefined();
    const integ = ensureIntegration(f.deps, f.store.getWorkOrder(wo.id)!, f.repo);
    expect(tryGit(integ.path, ["rev-parse", "HEAD"]).stdout.trim()).toBe(integ.baseSha);
    expect(leftovers(integ.path)).toEqual([]);
    expect(fs.existsSync(path.join(integ.path, TEST_PATH))).toBe(false);
    expect(f.store.getArtifact<{ redClass: string; reason: string }>(wo.id, TEST_ATTEMPT_ARTIFACT)!.body).toMatchObject({ redClass: "not_red" });
  });

  it("wrong-reason red (missing module, syntax error) => tests_invalid", async () => {
    const missing = { files: [{ path: TEST_PATH, content: `import test from "node:test";\nimport { nope } from "../src/does-not-exist.js";\ntest("AC-1 a", () => nope());\ntest("AC-2 b", () => nope());\n` }] };
    const syntax = { files: [{ path: TEST_PATH, content: `import test from "node:test";\ntest("AC-1 a", () => {\ntest("AC-2 b", () => {});\n` }] };
    for (const bad of [missing, syntax]) {
      const { f, run } = await setup([{ role, replies: [bad] }]);
      const res = await run();
      expect(res.type).toBe("tests_invalid");
      expect(String(res.payload.reason)).toMatch(/WRONG reason \((import|syntax)\)/);
      fx!.cleanup();
      fx = undefined;
      void f;
    }
  });

  it("a spec AC id missing from the tests => tests_invalid, nothing written", async () => {
    const only1 = buggy("x", `test("AC-1 NAME", () => assert.equal(slugify("Hello, World!!"), "hello-world"));`);
    const { f, wo, run } = await setup([{ role, replies: [only1] }]);
    const res = await run();
    expect(res.type).toBe("tests_invalid");
    expect(String(res.payload.reason)).toMatch(/AC-2 has no test/);
    const integ = ensureIntegration(f.deps, f.store.getWorkOrder(wo.id)!, f.repo);
    expect(fs.existsSync(path.join(integ.path, TEST_PATH))).toBe(false);
  });

  it("paths outside test dirs / overwriting an existing test file => tests_invalid with nothing written", async () => {
    const cases: Array<[string, RegExp]> = [
      ["src/helper.js", /not in a test directory/],
      ["test/util.test.js", /already exists/],
      ["../evil.test.js", /not a repo-relative/],
    ];
    for (const [p, re] of cases) {
      const { f, wo, run } = await setup([{ role, replies: [{ files: [{ path: p, content: ACCEPTANCE_TEST }] }] }]);
      const before = fingerprintRepo(f.clientPath);
      const res = await run();
      expect(res.type).toBe("tests_invalid");
      expect(String(res.payload.reason)).toMatch(re);
      const integ = ensureIntegration(f.deps, f.store.getWorkOrder(wo.id)!, f.repo);
      expect(leftovers(integ.path)).toEqual([]);
      expect(tryGit(integ.path, ["rev-parse", "HEAD"]).stdout.trim()).toBe(integ.baseSha);
      expect(fs.readFileSync(path.join(integ.path, "test/util.test.js"), "utf8")).toContain("clamp");
      expect(fs.existsSync(path.join(f.root, "evil.test.js"))).toBe(false);
      expect(fingerprintRepo(f.clientPath)).toBe(before);
      f.cleanup();
      fx = undefined;
    }
  });

  it("malformed JSON is repaired by the client, then the tests are accepted", async () => {
    const { run, transport } = await setup([{ role, replies: ["Sure! here are tests: {files: [", GOOD] }]);
    const res = await run();
    expect(res.type).toBe("tests_authored");
    expect(transport.countFor(role)).toBe(2);
  });

  it("too many files / empty files list that never gets fixed => tests_invalid (not escalate)", async () => {
    const { run } = await setup([{ role, replies: [{ files: [] }] }]);
    const res = await run();
    expect(res.type).toBe("tests_invalid");
    expect(String(res.payload.reason)).toMatch(/schema|invalid_json/);
  });

  it("retry prompt carries the previous reason, previous files and red output; stage rotates to the next model", async () => {
    const pass = buggy("x", `test("AC-1 NAME", () => assert.equal(slugify("a b"), "a-b"));\ntest("AC-2 NAME", () => assert.equal(slugify("x"), "x"));`);
    const { f, wo, run, transport } = await setup([{ role, replies: [pass, GOOD] }]);
    toTestAuthoring(f, wo.id);
    const first = await run();
    expect(first.type).toBe("tests_invalid");
    f.store.applyTransition(wo.id, first.type, first.payload);
    const first1 = transport.calls[0]!.messages.find((m) => m.role === "user")!.content;
    expect(first1).not.toContain("PREVIOUS attempt");

    const second = await run();
    expect(second.type).toBe("tests_authored");
    const user = transport.calls[1]!.messages.find((m) => m.role === "user")!.content;
    expect(user).toContain("PREVIOUS attempt was REJECTED");
    expect(user).toContain("PASS on base");
    expect(user).toContain(`--- ${TEST_PATH}`);
    expect(user).toContain("not_red");
    expect(transport.calls[0]!.model).not.toBe(transport.calls[1]!.model);
  });

  it("transport failure => escalate (and the usage is recorded)", async () => {
    const { f, wo, run } = await setup([{ role, replies: [new TransportError("server", "boom 500", 500)] }]);
    const res = await run();
    expect(res.type).toBe("escalate");
    expect(String(res.payload.reason)).toMatch(/test author model failed/);
    expect(f.store.listAttempts(wo.id, { taskId: "test_author" }).length).toBeGreaterThan(0);
    expect(f.store.getArtifact(wo.id, ARTIFACT.acceptanceTests)).toBeUndefined();
  });

  it("repo without a test command => escalate before any model call", async () => {
    const { f, run, transport } = await setup([{ role, replies: [GOOD] }]);
    const noTests = { ...f.repo, commands: { ...f.repo.commands, test: undefined, testTargeted: undefined } };
    const res = await run(noTests);
    expect(res).toMatchObject({ type: "escalate", payload: { reason: "repo has no test command" } });
    expect(transport.calls).toHaveLength(0);
  });

  it("no spec artifact => escalate", async () => {
    const transport = scriptedTransport([{ role, replies: [GOOD] }]);
    fx = await makeFixture({ transport: transport as Transport });
    const wo = fx.newWorkOrder();
    const res = await testAuthorStage({ deps: fx.deps, wo, repo: fx.repo });
    expect(res.type).toBe("escalate");
  });

  it("the same spec fault twice (tests pass on base) goes back to the spec with the reason, through the real machine", async () => {
    const pass = buggy("x", `test("AC-1 NAME", () => assert.equal(slugify("a b"), "a-b"));\ntest("AC-2 NAME", () => assert.equal(slugify("x"), "x"));`);
    const { f, wo, run } = await setup([{ role, replies: [pass] }]);
    toTestAuthoring(f, wo.id);
    const first = await run();
    expect(first.type).toBe("tests_invalid");
    expect(f.store.applyTransition(wo.id, first.type, first.payload, { actor: first.actor }).wo.state).toBe("test_authoring");
    const second = await run();
    expect(second.type).toBe("tests_untestable");
    expect(String((second.payload as { reason: string }).reason)).toMatch(/only the spec can fix/);
    expect((second.payload as { criteria: Array<{ ac: string }> }).criteria.map((c) => c.ac)).toEqual(["AC-1", "AC-2"]);
    expect(f.store.applyTransition(wo.id, second.type, second.payload, { actor: second.actor }).wo.state).toBe("spec_drafting");
  });

  it("budget through the real machine: the 4th tests_invalid (> maxTestAuthorRetries=3) escalates", async () => {
    // Failures that are not spec faults (here: a syntax error) stay with the test author until the budget is gone.
    const broken = buggy("x", `test("AC-1 NAME", () => { assert.equal(slugify("a b"), "a-b"); ));`);
    const { f, wo, run } = await setup([{ role, replies: [broken] }]);
    toTestAuthoring(f, wo.id);
    const states: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const res = await run();
      expect(res.type).toBe("tests_invalid");
      const t = f.store.applyTransition(wo.id, res.type, res.payload, { actor: res.actor });
      states.push(t.wo.state);
    }
    expect(states).toEqual(["test_authoring", "test_authoring", "test_authoring", "escalated"]);
    expect(f.store.getWorkOrder(wo.id)!.escalationReason).toMatch(/acceptance tests invalid after 4 attempts/);
  });
});

describe("agent test author (authoring.tests = agent)", () => {
  it("rejections go back into the session; the accepted files are verified, committed and locked", async () => {
    const { makeFixture: mk } = await import("./helpers/pipelineFixture.ts");
    const checks: string[][] = [];
    let prompt = "";
    const worker = (async (task: import("../src/worker/types.ts").WorkerTask, model: { provider: string; id: string }) => {
      prompt = task.goal;
      expect(task.mode).toBe("author");
      expect(task.filesWhitelist).toContain("test/**");
      const write = (c: string) => fs.writeFileSync(path.join(task.cwd, TEST_PATH), c);
      fs.mkdirSync(path.join(task.cwd, "test"), { recursive: true });
      write(`import test from "node:test";\nimport { slugify } from "../src/nope.js";\ntest("AC-1 x", () => slugify(""));\ntest("AC-2 y", () => {});\n`);
      checks.push(await task.submit!.check({ files: [TEST_PATH] }));
      write(ACCEPTANCE_TEST);
      checks.push(await task.submit!.check({ files: [TEST_PATH] }));
      return {
        taskId: task.id, model: `${model.provider}/${model.id}`, status: "submitted", failure: "none", authored: { files: [TEST_PATH] },
        changedFiles: [TEST_PATH], scopeViolations: [], events: [],
        metrics: { turns: 6, toolCalls: 9, toolErrors: 0, guardBlocks: 0, tokensIn: 5000, tokensOut: 800, cacheRead: 0, costUsd: 0, wallMs: 5 },
      };
    }) as unknown as import("../src/pipeline/types.ts").WorkerRunner;
    const f = await mk({ worker, config: { authoring: { tests: "agent" } } });
    fx = f;
    const wo = f.newWorkOrder();
    f.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
    const r = await testAuthorStage({ deps: f.deps, wo: f.store.getWorkOrder(wo.id)!, repo: f.repo } satisfies StageContext);

    expect(r.type, JSON.stringify(r.payload)).toBe("tests_authored");
    expect(checks[0]!.join(" ")).toMatch(/src\/nope\.js/);
    expect(checks[1]).toEqual([]);
    expect(prompt).toContain("AC-1");
    expect(prompt).toContain("run your tests with");
    const art = f.store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)!.body;
    expect(art.files).toEqual([TEST_PATH]);
    const integ = ensureIntegration(f.deps, f.store.getWorkOrder(wo.id)!, f.repo);
    expect(tryGit(integ.path, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain(TEST_PATH);
  });

  it("a session without an accepted submit is tests_invalid with the last check, and the worktree is reset", async () => {
    const { makeFixture: mk } = await import("./helpers/pipelineFixture.ts");
    const worker = (async (task: import("../src/worker/types.ts").WorkerTask, model: { provider: string; id: string }) => {
      fs.mkdirSync(path.join(task.cwd, "test"), { recursive: true });
      fs.writeFileSync(path.join(task.cwd, TEST_PATH), `test("AC-1 only", () => {});\n`);
      const last = await task.submit!.check({ files: [TEST_PATH] });
      return {
        taskId: task.id, model: `${model.provider}/${model.id}`, status: "budget_exceeded", failure: "budget_turns", lastRejection: last,
        changedFiles: [TEST_PATH], scopeViolations: [], events: [],
        metrics: { turns: 40, toolCalls: 60, toolErrors: 0, guardBlocks: 0, tokensIn: 5000, tokensOut: 800, cacheRead: 0, costUsd: 0, wallMs: 5 },
      };
    }) as unknown as import("../src/pipeline/types.ts").WorkerRunner;
    const f = await mk({ worker, config: { authoring: { tests: "agent" } } });
    fx = f;
    const wo = f.newWorkOrder();
    f.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
    const r = await testAuthorStage({ deps: f.deps, wo: f.store.getWorkOrder(wo.id)!, repo: f.repo } satisfies StageContext);
    expect(r.type).toBe("tests_invalid");
    expect(String((r.payload as { reason: string }).reason)).toMatch(/AC-2 has no test/);
    const integ = ensureIntegration(f.deps, f.store.getWorkOrder(wo.id)!, f.repo);
    expect(fs.existsSync(path.join(integ.path, TEST_PATH))).toBe(false);
  });
});

describe("untestable criteria go back to the spec (run 5: four sessions on criteria that need a DOM)", () => {
  it("files: [] + untestable => tests_untestable with the criteria; the worktree is reset", async () => {
    const { makeFixture: mk } = await import("./helpers/pipelineFixture.ts");
    const checks: string[][] = [];
    let goal = "";
    const worker = (async (task: import("../src/worker/types.ts").WorkerTask, model: { provider: string; id: string }) => {
      goal = task.goal;
      checks.push(await task.submit!.check({ files: [], untestable: [{ ac: "AC-9", why: "x" }] }));
      checks.push(await task.submit!.check({ files: [], untestable: [{ ac: "AC-2", why: "needs a rendered screen; the unit tier has no DOM", suggestion: "assert the exported constant" }] }));
      return {
        taskId: task.id, model: `${model.provider}/${model.id}`, status: "submitted", failure: "none", authored: {}, changedFiles: [], scopeViolations: [], events: [],
        metrics: { turns: 4, toolCalls: 5, toolErrors: 0, guardBlocks: 0, tokensIn: 100, tokensOut: 10, cacheRead: 0, costUsd: 0, wallMs: 5 },
      };
    }) as unknown as import("../src/pipeline/types.ts").WorkerRunner;
    const f = await mk({ worker, config: { authoring: { tests: "agent" } } });
    fx = f;
    const wo = f.newWorkOrder();
    f.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
    const r = await testAuthorStage({ deps: f.deps, wo: f.store.getWorkOrder(wo.id)!, repo: f.repo } satisfies StageContext);
    expect(checks[0]!.join()).toMatch(/real criterion id/);
    expect(checks[1]).toEqual([]);
    expect(r.type).toBe("tests_untestable");
    expect((r.payload as { criteria: Array<{ ac: string }> }).criteria[0]!.ac).toBe("AC-2");
    expect(goal).toMatch(/UI rendering in tests: NOT available/);
  });
});
