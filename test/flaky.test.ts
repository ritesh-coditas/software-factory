import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ShellResult } from "../src/eval/gitutil.ts";
import { WHOLE_SUITE, analyseRepeatedRuns, extractFailedTests, matchesFlaky, runBaselineRepeated, type RunSample } from "../src/onboard/flaky.ts";

const fx = (name: string) => fs.readFileSync(path.join(__dirname, "fixtures", "flaky", name), "utf8");
const pass: RunSample = { code: 0, timedOut: false, tail: "ok" };
const failWith = (...names: string[]): RunSample => ({ code: 1, timedOut: false, tail: names.map((n) => `FAILED test_x.py::${n} - assert 0`).join("\n") });
const timeout: RunSample = { code: null, timedOut: true, tail: "" };

describe("extractFailedTests: REAL captured output (test/fixtures/flaky/*.txt)", () => {
  it("vitest 5: FAIL lines carry file > suite > name, nested describes included", () => {
    expect(extractFailedTests(fx("vitest.txt"))).toEqual(["math.test.js > math > subtracts wrongly", "math.test.js > math > nested > multiplies wrongly"]);
  });

  it("node:test spec reporter: leaves from the 'failing tests' section, the failing suite itself is not listed", () => {
    expect(extractFailedTests(fx("node-test-spec.txt"))).toEqual(["subtracts wrongly", "multiplies wrongly"]);
  });

  it("node:test TAP: not ok leaves, parent suite whose child failed is dropped", () => {
    expect(extractFailedTests(fx("node-test-tap.txt"))).toEqual(["subtracts wrongly", "multiplies wrongly"]);
  });

  it("pytest 8: FAILED lines of the short test summary (message after ' - ' is cut)", () => {
    expect(extractFailedTests(fx("pytest.txt"))).toEqual([
      "test_calc.py::test_subtracts_wrongly",
      "test_calc.py::TestGroup::test_multiplies_wrongly",
      "test_calc.py::TestU::test_bad",
      "test_calc.py::TestU::test_err",
    ]);
  });

  it("unittest (py 3.11): FAIL: and ERROR: headers", () => {
    expect(extractFailedTests(fx("unittest.txt"))).toEqual(["test_u.TestU.test_err", "test_u.TestU.test_bad"]);
  });

  it("returns [] for all-green output and for unrecognisable text", () => {
    expect(extractFailedTests("1 passed in 0.01s")).toEqual([]);
    expect(extractFailedTests("Segmentation fault\nexit 139")).toEqual([]);
    expect(extractFailedTests("")).toEqual([]);
  });
});

// The formats below are written from the DOCUMENTED output of each tool (format from memory, not captured): the tools are not installed here.
describe("extractFailedTests: format from memory, not captured (jest / go / cargo / pytest -v)", () => {
  it("jest: bullet lines, console blocks ignored, duplicates in the summary collapse", () => {
    const out = [
      "FAIL src/sum.test.js",
      "  ● Console",
      "    console.log x",
      "  ● sum › adds wrongly",
      "    expect(received).toBe(expected)",
      "  ● sum › nested › other",
      "Summary of all failing tests",
      "  ● sum › adds wrongly",
    ].join("\n");
    expect(extractFailedTests(out)).toEqual(["sum › adds wrongly", "sum › nested › other"]);
  });

  it("go: leaf names only (parent test that failed because of a subtest is dropped); package FAIL line ignored", () => {
    const out = ["--- FAIL: TestParent (0.00s)", "    --- FAIL: TestParent/sub_a (0.00s)", "--- FAIL: TestOther (0.01s)", "FAIL", "FAIL\texample.com/pkg\t0.012s"].join("\n");
    expect(extractFailedTests(out)).toEqual(["TestParent/sub_a", "TestOther"]);
  });

  it("cargo: 'test x ... FAILED' lines, not the summary line", () => {
    const out = ["running 3 tests", "test tests::adds ... ok", "test tests::subs ... FAILED", "test mod_a::muls ... FAILED", "test result: FAILED. 1 passed; 2 failed; 0 ignored"].join("\n");
    expect(extractFailedTests(out)).toEqual(["tests::subs", "mod_a::muls"]);
  });

  it("pytest -v progress lines", () => {
    expect(extractFailedTests("test_a.py::test_x FAILED                [ 50%]\ntest_a.py::test_y PASSED [100%]")).toEqual(["test_a.py::test_x"]);
  });

  it("strips ANSI colour codes", () => {
    expect(extractFailedTests("\u001b[31mFAILED\u001b[0m x")).toEqual([]);
    expect(extractFailedTests("\u001b[31m--- FAIL: TestX (0.00s)\u001b[0m")).toEqual(["TestX"]);
  });
});

describe("matchesFlaky", () => {
  it("exact, path-qualified and whitespace/case-insensitive matches; the whole-suite marker never matches", () => {
    expect(matchesFlaky("a.test.js > suite > t1", ["suite > t1"])).toBe(true);
    expect(matchesFlaky("test_x.py::TestA::t1", ["TestA::t1"])).toBe(true);
    expect(matchesFlaky("T1  ", ["t1"])).toBe(true);
    expect(matchesFlaky("t1", ["t2"])).toBe(false);
    expect(matchesFlaky("tt1", ["t1"])).toBe(false);
    expect(matchesFlaky("anything", [WHOLE_SUITE])).toBe(false);
  });
});

describe("analyseRepeatedRuns", () => {
  it("all pass => stable_pass", () => {
    expect(analyseRepeatedRuns([pass, pass, pass])).toEqual({ baseline: "pass", baselineRuns: ["pass", "pass", "pass"], flaky: [], stableFailing: [], verdict: "stable_pass" });
  });

  it("every run fails with the identical set => stable_fail (baselineBroken is correct)", () => {
    const r = analyseRepeatedRuns([failWith("a", "b"), failWith("b", "a"), failWith("a", "b")]);
    expect(r).toMatchObject({ verdict: "stable_fail", baseline: "fail", flaky: [] });
    expect(r.stableFailing.sort()).toEqual(["test_x.py::a", "test_x.py::b"]);
  });

  it("every run fails with nothing parseable => stable_fail", () => {
    const r = analyseRepeatedRuns([1, 1, 1].map((code) => ({ code, timedOut: false, tail: "boom" })));
    expect(r).toMatchObject({ verdict: "stable_fail", baseline: "fail", flaky: [] });
  });

  it("pass/fail flip with named failures => flaky list = the tests that flipped; baseline pass (quarantine covers it)", () => {
    const r = analyseRepeatedRuns([pass, failWith("t1"), pass]);
    expect(r).toMatchObject({ verdict: "flaky", baseline: "pass", flaky: ["test_x.py::t1"], stableFailing: [], baselineRuns: ["pass", "fail", "pass"] });
  });

  it("failing sets differ: stable failures stay stable, the difference is flaky, baseline fail", () => {
    const r = analyseRepeatedRuns([failWith("a", "b"), failWith("a", "c"), failWith("a", "b")]);
    expect(r).toMatchObject({ verdict: "flaky", baseline: "fail", stableFailing: ["test_x.py::a"] });
    expect(r.flaky.sort()).toEqual(["test_x.py::b", "test_x.py::c"]);
  });

  it("whole run flips without parseable names => flaky <whole suite>, baseline fail (never blames a candidate)", () => {
    const r = analyseRepeatedRuns([pass, { code: 1, timedOut: false, tail: "weird failure" }, pass]);
    expect(r).toMatchObject({ verdict: "flaky", flaky: [WHOLE_SUITE], baseline: "fail" });
  });

  it("all runs time out => timeout; a timeout mixed with passes is flaky with baseline timeout", () => {
    expect(analyseRepeatedRuns([timeout])).toMatchObject({ verdict: "timeout", baseline: "timeout", flaky: [] });
    expect(analyseRepeatedRuns([pass, timeout, pass])).toMatchObject({ verdict: "flaky", baseline: "timeout", flaky: [WHOLE_SUITE] });
  });

  it("no runs => stable_fail without throwing", () => {
    expect(analyseRepeatedRuns([]).verdict).toBe("stable_fail");
  });
});

describe("runBaselineRepeated (injected runner)", () => {
  const res = (code: number | null, tail = "", timedOut = false): ShellResult => ({ code, timedOut, tail, ms: 1 });

  it("runs n times, passes cwd/timeout/env through, reports flaky from a scripted sequence", async () => {
    const seq = [res(0), res(1, "FAILED test_x.py::t1 - x"), res(0)];
    const calls: Array<[string, string, number, Record<string, string> | undefined]> = [];
    const out = await runBaselineRepeated(
      (cmd, cwd, to, env) => {
        calls.push([cmd, cwd, to, env]);
        return seq[calls.length - 1]!;
      },
      "pytest",
      "/w",
      5000,
      3,
      { A: "1" },
    );
    expect(calls).toEqual([
      ["pytest", "/w", 5000, { A: "1" }],
      ["pytest", "/w", 5000, { A: "1" }],
      ["pytest", "/w", 5000, { A: "1" }],
    ]);
    expect(out).toMatchObject({ verdict: "flaky", flaky: ["test_x.py::t1"], baselineRuns: ["pass", "fail", "pass"] });
    expect(out.baselineTail).toContain("test_x.py::t1");
  });

  it("a throwing runner counts as a failed run, never throws", async () => {
    const out = await runBaselineRepeated(() => {
      throw new Error("spawn EPERM");
    }, "x", "/w", 1000);
    expect(out.verdict).toBe("stable_fail");
    expect(out.baselineTail).toContain("spawn EPERM");
  });

  it("stops after the first timeout and reports timeout", async () => {
    let n = 0;
    const out = await runBaselineRepeated(() => (n++, res(null, "", true)), "x", "/w", 10);
    expect(n).toBe(1);
    expect(out).toMatchObject({ verdict: "timeout", baseline: "timeout", baselineRuns: ["timeout"] });
  });

  it("async runner, default n = 3", async () => {
    let n = 0;
    const out = await runBaselineRepeated(async () => (n++, res(0)), "x", "/w", 10);
    expect(n).toBe(3);
    expect(out.verdict).toBe("stable_pass");
  });
});
