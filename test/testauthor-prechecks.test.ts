import { afterEach, describe, expect, it, vi } from "vitest";
import { checkRedStable } from "../src/gates/red.ts";
import { PipelineConfigSchema } from "../src/pipeline/config.ts";
import { checkTestFiles, composeReason, detectFramework, formatRejectionCounts, hasNamedTest, rejectionCounts, testAuthorStage, vacuousReason } from "../src/pipeline/testauthor.ts";
import { ARTIFACT, type StageContext, type Transport } from "../src/pipeline/types.ts";
import { SpecSchema, type Spec } from "../src/schemas/index.ts";
import { ACCEPTANCE_TEST, makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport } from "./helpers/scriptedTransport.ts";

vi.mock("../src/pipeline/context.ts", () => ({
  buildContextPack: vi.fn(() => ({ text: "CONTEXT-PACK", files: [], truncated: false, sections: [] })),
}));

const SPEC: Spec = SpecSchema.parse({
  problem: "slugify keeps punctuation and repeated dashes.",
  acceptance: [
    { id: "AC-1", given: "Hello, World!!", when: "slugify is called", then: "returns hello-world" },
    { id: "AC-2", given: "a -- b", when: "slugify is called", then: "returns a-b" },
  ],
  affectedAreas: ["src/slug.js"],
});
const base = { spec: SPEC, testDirs: ["test"], existing: [] as string[], maxFileChars: 100_000 };
const check = (path: string, content: string) => checkTestFiles({ ...base, files: [{ path, content }] });
const f = (path: string, content: string) => ({ path, content });

describe("named AC tests", () => {
  it("node:test / jest / vitest: id must start a test/it/describe title", () => {
    expect(hasNamedTest(f("test/a.test.js", ACCEPTANCE_TEST), "AC-1")).toBe(true);
    expect(hasNamedTest(f("test/a.test.js", ACCEPTANCE_TEST), "AC-2")).toBe(true);
    expect(hasNamedTest(f("test/a.test.ts", `it('[AC-3] works', () => { expect(1).toBe(2); });`), "AC-3")).toBe(true);
    expect(hasNamedTest(f("test/a.test.ts", `describe("AC-4 group", () => { it("x", () => {}); });`), "AC-4")).toBe(true);
    expect(hasNamedTest(f("test/a.test.ts", "test.skip(`AC-5 tpl`, () => {});"), "AC-5")).toBe(true);
    // id only in a comment / body / middle of a title / different number
    expect(hasNamedTest(f("test/a.test.js", `test("slugify works", () => { /* AC-1 */ assert.equal(1, 2); });`), "AC-1")).toBe(false);
    expect(hasNamedTest(f("test/a.test.js", `test("covers AC-1 somewhere", () => {});`), "AC-1")).toBe(false);
    expect(hasNamedTest(f("test/a.test.js", `test("AC-10 other", () => {});`), "AC-1")).toBe(false);
  });
  it("pytest: function name or docstring", () => {
    expect(hasNamedTest(f("tests/test_a.py", `def test_ac_1_strips():\n    assert f() == 1\n`), "AC-1")).toBe(true);
    expect(hasNamedTest(f("tests/test_a.py", `def test_AC2_x():\n    assert f() == 1\n`), "AC-2")).toBe(true);
    expect(hasNamedTest(f("tests/test_a.py", `def test_strips():\n    """AC-3: strips punctuation"""\n    assert f() == 1\n`), "AC-3")).toBe(true);
    expect(hasNamedTest(f("tests/test_a.py", `def test_strips():\n    assert f() == 1  # AC-3\n`), "AC-3")).toBe(false);
    expect(hasNamedTest(f("tests/test_a.py", `def test_ac_10():\n    assert f()\n`), "AC-1")).toBe(false);
  });
  it("go and rust", () => {
    const go = `package x\nimport "testing"\nfunc TestAC1Strips(t *testing.T) { if f() != 1 { t.Errorf("no") } }\nfunc TestOther(t *testing.T) { t.Run("AC-2 sub", func(t *testing.T) { t.Fatal("x") }) }\n`;
    expect(hasNamedTest(f("x_test.go", go), "AC-1")).toBe(true);
    expect(hasNamedTest(f("x_test.go", go), "AC-2")).toBe(true);
    expect(hasNamedTest(f("x_test.go", go), "AC-3")).toBe(false);
    const rs = `#[test]\nfn ac_1_strips() { assert_eq!(f(), 1); }\n#[test]\nfn plain() { assert_eq!(f(), 2); } // AC-2\n`;
    expect(hasNamedTest(f("tests/x.rs", rs), "AC-1")).toBe(true);
    expect(hasNamedTest(f("tests/x.rs", rs), "AC-2")).toBe(false);
  });
  it("detectFramework is undefined for unknown stacks", () => {
    expect(detectFramework(f("test/a.rb", `it "AC-1" do end`))).toBeUndefined();
    expect(detectFramework(f("test/a.test.js", "AC-1 AC-2"))).toBeUndefined();
    expect(detectFramework(f("test/a.test.js", ACCEPTANCE_TEST))).toBe("js");
  });
  it("checkTestFiles: recognised framework with a bare mention is rejected as an unnamed AC; unknown stack stays lenient", () => {
    const mention = `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("AC-1 ok", () => assert.equal(1, 2));\ntest("other", () => assert.equal(3, 4)); // AC-2\n`;
    const r = check("test/m.test.js", mention);
    expect(r.ok).toBe(false);
    expect(r.byKind.unnamed).toHaveLength(1);
    expect(r.violations.join("|")).toMatch(/unnamed AC: acceptance criterion AC-2 has no test NAMED/);
    expect(composeReason(r.byKind)).toMatch(/^unnamed AC: /);
    // Ruby: unknown framework -> lenient mention check passes (and no vacuity check)
    expect(check("test/m_spec.rb", `it "AC-1 a" do\nend\n# AC-2\n`).ok).toBe(true);
    expect(check("test/m_spec.rb", `it "AC-1 a" do\nend\n`).violations.join("|")).toMatch(/AC-2 has no test/);
  });
  it("accepts the shared fixture acceptance test", () => {
    expect(check("test/slug.acceptance.test.js", ACCEPTANCE_TEST).ok).toBe(true);
  });
  it("an AC named in one recognised file and a lenient mention in an unknown file both count", () => {
    const r = checkTestFiles({
      ...base,
      files: [f("test/a.test.js", `import test from "node:test";\nimport assert from "node:assert";\ntest("AC-1 x", () => assert.equal(1, 2));\n`), f("test/b_spec.rb", `it "AC-2" do end`)],
    });
    expect(r.ok).toBe(true);
  });
});

describe("vacuous tests", () => {
  const wrap = (body: string) => `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("AC-1 a", () => {\n${body}\n});\ntest("AC-2 b", () => {\n${body}\n});\n`;
  it("rejects a recognised test file with zero assertions", () => {
    const r = check("test/v.test.js", wrap("  const x = 1 + 1;"));
    expect(r.ok).toBe(false);
    expect(r.byKind.vacuous[0]).toMatch(/no assertions/);
    expect(r.violations.join("|")).toMatch(/vacuous: "test\/v.test.js"/);
  });
  it("rejects only-trivial assertions", () => {
    for (const body of ["  assert.ok(true);", "  assert(1 === 1);", "  assert.equal(1, 1);", "  expect(true).toBe(true);", '  assert.strictEqual("a", "a");', "  assert.ok(true, 'always');"]) {
      expect(vacuousReason(f("test/v.test.js", wrap(body))), body).toMatch(/trivial/);
    }
    expect(vacuousReason(f("tests/test_v.py", `def test_ac_1():\n    assert True\n\ndef test_ac_2():\n    assert 1 == 1\n`))).toMatch(/trivial/);
    expect(vacuousReason(f("v_test.go", `package x\nfunc TestAC1(t *testing.T) {}\n`))).toMatch(/no assertions/);
    expect(vacuousReason(f("tests/v.rs", `#[test]\nfn ac_1() { assert!(true); assert_eq!(1, 1); }\n`))).toMatch(/trivial/);
  });
  it("a comment that mentions assert does not count", () => {
    expect(vacuousReason(f("test/v.test.js", wrap("  // assert.equal(slugify('a'), 'a')")))).toMatch(/no assertions/);
  });
  it("accepts real assertions in every supported stack", () => {
    for (const body of ["  assert.equal(slugify('a b'), 'a-b');", "  assert.ok(slugify('x'));", "  assert.equal(1, slugify('x'));", "  assert.ok(true); assert.equal(slugify('a'), 'a');", "  expect(slugify('a')).toBe('a');", "  slugify('a').should.equal('a');"]) {
      expect(vacuousReason(f("test/v.test.js", wrap(body))), body).toBeUndefined();
    }
    expect(vacuousReason(f("tests/test_v.py", `def test_ac_1():\n    assert slugify("a") == "a"\n`))).toBeUndefined();
    expect(vacuousReason(f("tests/test_v.py", `class T(unittest.TestCase):\n    def test_ac_1(self):\n        self.assertEqual(f(), 1)\n`))).toBeUndefined();
    expect(vacuousReason(f("v_test.go", `package x\nfunc TestAC1(t *testing.T) {\n if f() != 1 { t.Errorf("bad") }\n}\n`))).toBeUndefined();
    expect(vacuousReason(f("tests/v.rs", `#[test]\nfn ac_1() { assert_eq!(f(), 1); }\n`))).toBeUndefined();
  });
  it("import lines mentioning assert are not assertions", () => {
    expect(vacuousReason(f("test/v.test.js", `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("AC-1 a", () => {});\n`))).toMatch(/no assertions/);
  });
  it("does not apply to unknown stacks", () => {
    expect(check("test/m_spec.rb", `it "AC-1 a" do end\nit "AC-2 b" do end\n`).ok).toBe(true);
  });
});

describe("rejection counts", () => {
  it("groups reasons by stable prefix", () => {
    const counts = rejectionCounts([
      "harness check failed: path x | unnamed AC: acceptance criterion AC-2 has no test",
      "flaky: run 1 was red",
      "flaky: again\nvacuous: not-a-segment-start",
      "not red: acceptance tests PASS on base",
      "vacuous: \"a\" has no assertions",
    ]);
    expect(counts).toMatchObject({ harness: 1, unnamed: 1, flaky: 2, red: 1, vacuous: 1, model: 0 });
    expect(formatRejectionCounts(counts)).toBe("[rejections so far: harness=1, unnamed=1, vacuous=1, flaky=2, red=1]");
    expect(formatRejectionCounts(rejectionCounts([]))).toBe("");
  });
});

describe("checkRedStable (scripted shell)", () => {
  const RED = { code: 1, timedOut: false, tail: "AssertionError [ERR_ASSERTION]: expected 1 got 2", ms: 1 };
  const GREEN = { code: 0, timedOut: false, tail: "pass 1", ms: 1 };
  const script = (rs: Array<typeof RED>) => {
    const calls: string[] = [];
    const run = (cmd: string) => {
      calls.push(cmd);
      return rs[Math.min(calls.length - 1, rs.length - 1)]!;
    };
    return { run, calls };
  };
  it("runs once when runs=1 and twice by default-style runs=2; stable red passes", async () => {
    const s1 = script([RED]);
    expect((await checkRedStable({ run: s1.run, cmd: "c", cwd: ".", runs: 1 })).ok).toBe(true);
    expect(s1.calls).toHaveLength(1);
    const s2 = script([RED, RED]);
    const r = await checkRedStable({ run: s2.run, cmd: "c", cwd: ".", runs: 2 });
    expect(r).toMatchObject({ ok: true, runs: 2 });
    expect(s2.calls).toHaveLength(2);
  });
  it("red then green / red then other class / exit-code flip => flaky", async () => {
    const r1 = await checkRedStable({ run: script([RED, GREEN]).run, cmd: "c", cwd: ".", runs: 2 });
    expect(r1).toMatchObject({ ok: false, flaky: true, reason: "not_red" });
    expect(r1.detail).toMatch(/^flaky:/);
    const r2 = await checkRedStable({ run: script([RED, { ...RED, tail: "SyntaxError: boom" }]).run, cmd: "c", cwd: ".", runs: 2 });
    expect(r2).toMatchObject({ ok: false, flaky: true, reason: "syntax" });
    const r3 = await checkRedStable({ run: script([RED, { ...RED, code: 2 }]).run, cmd: "c", cwd: ".", runs: 2 });
    expect(r3).toMatchObject({ ok: false, flaky: true });
  });
  it("a wrong first run is not repeated and not flaky", async () => {
    const s = script([GREEN, RED]);
    const r = await checkRedStable({ run: s.run, cmd: "c", cwd: ".", runs: 3 });
    expect(r).toMatchObject({ ok: false, runs: 1 });
    expect(r.flaky).toBeUndefined();
    expect(s.calls).toHaveLength(1);
  });
});

describe("config", () => {
  it("redRuns defaults to 2 and is overridable; existing fields keep defaults", () => {
    expect(PipelineConfigSchema.parse({}).testAuthor).toEqual({ maxFileChars: 20_000, maxFiles: 4, redRuns: 2 });
    expect(PipelineConfigSchema.parse({ testAuthor: { redRuns: 1 } }).testAuthor.redRuns).toBe(1);
    expect(PipelineConfigSchema.parse({ testAuthor: { maxFiles: 2 } }).testAuthor).toMatchObject({ maxFiles: 2, redRuns: 2 });
    expect(() => PipelineConfigSchema.parse({ testAuthor: { redRuns: 0 } })).toThrow();
  });
});

describe("testAuthorStage with scripted shell", () => {
  let fx: Fixture | undefined;
  afterEach(() => {
    fx?.cleanup();
    fx = undefined;
  });
  const GOOD = { files: [{ path: "test/slug.acceptance.test.js", content: ACCEPTANCE_TEST }] };

  async function setup(shellResults: "real" | Array<{ code: number | null; timedOut: boolean; tail: string; ms: number }>, redRuns?: number) {
    const transport = scriptedTransport([{ role: "test_author", replies: [GOOD] }]);
    const fixture = await makeFixture({ transport: transport as Transport, config: redRuns === undefined ? undefined : { testAuthor: { redRuns } } });
    fx = fixture;
    const wo = fixture.newWorkOrder();
    fixture.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
    const calls: string[] = [];
    if (shellResults !== "real") {
      fixture.deps.shell = (cmd) => {
        calls.push(cmd);
        return shellResults[Math.min(calls.length - 1, shellResults.length - 1)]!;
      };
    }
    const real = fixture.deps.shell;
    if (shellResults === "real")
      fixture.deps.shell = (cmd, cwd, t) => {
        calls.push(cmd);
        return real(cmd, cwd, t);
      };
    const run = () => testAuthorStage({ deps: fixture.deps, wo: fixture.store.getWorkOrder(wo.id)!, repo: fixture.repo } satisfies StageContext);
    return { fixture, wo, run, calls };
  }
  const RED = { code: 1, timedOut: false, tail: "AssertionError [ERR_ASSERTION]: expected 'a' to equal 'b'", ms: 1 };
  const GREEN = { code: 0, timedOut: false, tail: "pass 2", ms: 1 };

  it("default config runs the acceptance command twice on base (real shell)", async () => {
    const { run, calls } = await setup("real");
    const res = await run();
    expect(res.type).toBe("tests_authored");
    expect(calls).toHaveLength(2);
  });
  it("redRuns=1 runs it once", async () => {
    const { run, calls } = await setup([RED], 1);
    expect((await run()).type).toBe("tests_authored");
    expect(calls).toHaveLength(1);
  });
  it("red then green on the second run => tests_invalid 'flaky:' with counts, nothing committed", async () => {
    const { fixture, wo, run, calls } = await setup([RED, GREEN]);
    const res = await run();
    expect(calls).toHaveLength(2);
    expect(res.type).toBe("tests_invalid");
    const reason = String(res.payload.reason);
    expect(reason).toMatch(/^flaky: /);
    expect(reason).toContain("[rejections so far: flaky=1]");
    expect(fixture.store.getArtifact(wo.id, ARTIFACT.acceptanceTests)).toBeUndefined();
  });
  it("two reds with the same class => accepted", async () => {
    const { run } = await setup([RED, RED]);
    expect((await run()).type).toBe("tests_authored");
  });
  it("unnamed-AC rejection carries the prefix and counts", async () => {
    const bad = { files: [{ path: "test/slug.acceptance.test.js", content: ACCEPTANCE_TEST.replace('"AC-2 repeated', '"repeated') + "// AC-2\n" }] };
    const transport = scriptedTransport([{ role: "test_author", replies: [bad] }]);
    const fixture = await makeFixture({ transport: transport as Transport });
    fx = fixture;
    const wo = fixture.newWorkOrder();
    fixture.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
    const res = await testAuthorStage({ deps: fixture.deps, wo, repo: fixture.repo });
    expect(res.type).toBe("tests_invalid");
    expect(String(res.payload.reason)).toMatch(/^unnamed AC: acceptance criterion AC-2 has no test NAMED/);
    expect(String(res.payload.reason)).toContain("unnamed=1");
  });
});
