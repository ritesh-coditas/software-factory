import { describe, expect, it } from "vitest";
import type { GateResult } from "../src/schemas/index.ts";
import { detectNoProgress, failingTestsOf, gateFailureDigest, NO_PROGRESS_PREFIX, parseFailingTests, type RoundCandidateInfo, type RoundInfo } from "../src/pipeline/progress.ts";

const cand = (over: Partial<RoundCandidateInfo> = {}): RoundCandidateInfo => ({ model: "fake/coder-a", failureClasses: ["gate_test"], changedFiles: ["src/slug.js"], workerBlocked: false, ...over });
const blocked = (model: string, summary: string, over: Partial<RoundCandidateInfo> = {}) => cand({ model, workerBlocked: true, workerSummary: summary, failureClasses: ["unknown"], changedFiles: [], ...over });
const round = (...c: RoundCandidateInfo[]): RoundInfo => c;

describe("detectNoProgress: strong round-0 signals", () => {
  it("two blocked reports escalate after round 0 and carry the workers' summaries", () => {
    const v = detectNoProgress([round(blocked("fake/coder-a", "needs the billing API key, not in the repo"), blocked("fake/coder-b", "AC-1 and AC-2 contradict each other"))]);
    expect(v.noProgress).toBe(true);
    expect(v.kind).toBe("blocked");
    expect(v.reason.startsWith(NO_PROGRESS_PREFIX)).toBe(true);
    expect(v.reason).toContain("billing API key");
    expect(v.reason).toContain("contradict");
    expect(v.reason).toContain("fake/coder-a");
    expect(v.reason).toContain("1 round(s) run");
    expect(v.classes).toEqual(["unknown"]);
    expect(v.models).toEqual(["fake/coder-a", "fake/coder-b"]);
  });

  it("one blocked report next to a candidate that really changed code and failed a gate is NOT a signal", () => {
    const v = detectNoProgress([round(blocked("fake/coder-a", "unsure"), cand({ model: "fake/coder-b" }))]);
    expect(v.noProgress).toBe(false);
  });

  it("a single candidate (best-of-1) that reports blocked is all candidates: signal", () => {
    expect(detectNoProgress([round(blocked("fake/coder-a", "cannot reproduce"))]).kind).toBe("blocked");
  });

  it("every candidate changed nothing (or reported blocked) is a signal", () => {
    const v = detectNoProgress([round(cand({ changedFiles: [], failureClasses: ["no_change"] }), cand({ model: "fake/coder-b", changedFiles: [], failureClasses: ["no_change"] }))]);
    expect(v).toMatchObject({ noProgress: true, kind: "no_change", classes: ["no_change"] });
    const mixed = detectNoProgress([round(cand({ changedFiles: [], failureClasses: ["no_change"] }), blocked("fake/coder-b", "ambiguous"))]);
    expect(mixed).toMatchObject({ noProgress: true, kind: "no_change" });
    expect(mixed.reason).toContain("ambiguous");
  });

  it("every candidate editing only out-of-scope files is a signal, but needs >= 2 candidates and all of them", () => {
    const oos = (m: string) => cand({ model: m, failureClasses: ["scope_violation"], changedFiles: ["src/other.js"], outOfScopeOnly: true });
    expect(detectNoProgress([round(oos("a"), oos("b"))])).toMatchObject({ noProgress: true, kind: "out_of_scope" });
    expect(detectNoProgress([round(oos("a"))]).noProgress).toBe(false);
    expect(detectNoProgress([round(oos("a"), cand({ model: "b", failureClasses: ["gate_test"] }))]).noProgress).toBe(false);
  });

  it("candidates that failed for infrastructure reasons carry no information", () => {
    expect(detectNoProgress([round(cand({ errored: true, changedFiles: [] }), cand({ errored: true, changedFiles: [] }))]).noProgress).toBe(false);
    expect(detectNoProgress([round(cand({ errored: true, changedFiles: [] }), cand({ changedFiles: [], failureClasses: ["no_change"] }))]).kind).toBe("no_change");
  });
});

describe("detectNoProgress: a real bug-fix that makes progress keeps going", () => {
  it("round 0 changes code and fails gate_test: no signal (it is the normal feedback round)", () => {
    expect(detectNoProgress([round(cand({ failingTests: ["test: AC-1", "test: AC-2", "test: AC-3"] }))]).noProgress).toBe(false);
  });

  it("round 0 fails AC-1..AC-3, round 1 fixes some of them: continues", () => {
    const r0 = round(cand({ failingTests: ["test: AC-1", "test: AC-2", "test: AC-3"] }), cand({ model: "fake/coder-b", failingTests: ["test: AC-1", "test: AC-2", "test: AC-3"] }));
    const r1 = round(cand({ failingTests: ["test: AC-3"] }), cand({ model: "fake/coder-b", failingTests: ["test: AC-1", "test: AC-2", "test: AC-3"] }));
    const v = detectNoProgress([r0, r1]);
    expect(v.noProgress).toBe(false);
    expect(v.signalRounds).toEqual([]);
  });

  it("the failure class changing between rounds (typecheck -> test) is progress", () => {
    const v = detectNoProgress([round(cand({ failureClasses: ["gate_typecheck"] })), round(cand({ failureClasses: ["gate_test"], failingTests: ["test: AC-1"] }))]);
    expect(v.noProgress).toBe(false);
  });

  it("when only ONE of the round-1 candidates repeats the failure and the other improved, continue", () => {
    const r0 = round(cand({ failingTests: ["test: AC-1", "test: AC-2"] }));
    const r1 = round(cand({ failingTests: ["test: AC-1", "test: AC-2"] }), cand({ model: "fake/coder-b", failingTests: ["test: AC-2"] }));
    expect(detectNoProgress([r0, r1]).noProgress).toBe(false);
  });
});

describe("detectNoProgress: stuck on the same failure", () => {
  it("same class and the same failing tests in round 1: escalate with the evidence", () => {
    const r = round(cand({ failingTests: ["test: AC-1"] }), cand({ model: "fake/coder-b", failingTests: ["test: AC-1"] }));
    const v = detectNoProgress([r, r]);
    expect(v).toMatchObject({ noProgress: true, kind: "stuck", signalRounds: [1], rounds: 2, classes: ["gate_test"] });
    expect(v.reason).toContain("AC-1");
    expect(v.reason).toContain("2 round(s) run");
  });

  it("a blocked candidate ranked first does not hide that the other candidate repeats its failure", () => {
    const r0 = round(blocked("fake/coder-a", "not sure"), cand({ model: "fake/coder-b", failureClasses: ["gate_acceptance"], failingTests: ["acceptance: AC-1"] }));
    const v = detectNoProgress([r0, r0]);
    expect(v).toMatchObject({ noProgress: true, kind: "stuck", signalRounds: [1] });
  });

  it("without test names, an identical normalised failure output is stuck, a different one is progress", () => {
    const a = round(cand({ failureClasses: ["gate_build"], digest: "d1" }));
    expect(detectNoProgress([a, round(cand({ failureClasses: ["gate_build"], digest: "d1" }))]).noProgress).toBe(true);
    expect(detectNoProgress([a, round(cand({ failureClasses: ["gate_build"], digest: "d2" }))]).noProgress).toBe(false);
  });

  it("with neither names nor digests, the same changed files count as stuck and different files as progress", () => {
    const a = round(cand({ failureClasses: ["gate_lint"] }));
    expect(detectNoProgress([a, round(cand({ failureClasses: ["gate_lint"] }))]).noProgress).toBe(true);
    expect(detectNoProgress([a, round(cand({ failureClasses: ["gate_lint"], changedFiles: ["src/other.js"] }))]).noProgress).toBe(false);
  });
});

describe("detectNoProgress: noProgressRounds", () => {
  const blockedRound = () => round(blocked("a", "stuck"), blocked("b", "stuck"));
  it("0 disables the detector", () => {
    expect(detectNoProgress([blockedRound()], { noProgressRounds: 0 }).noProgress).toBe(false);
  });
  it("2 needs two consecutive signalling rounds", () => {
    expect(detectNoProgress([blockedRound()], { noProgressRounds: 2 }).noProgress).toBe(false);
    const v = detectNoProgress([blockedRound(), blockedRound()], { noProgressRounds: 2 });
    expect(v.noProgress).toBe(true);
    expect(v.reason).toContain("rounds 0-1");
  });
  it("a productive round in between resets the streak", () => {
    const productive = round(cand({ failingTests: ["test: AC-1"] }));
    expect(detectNoProgress([blockedRound(), productive, blockedRound()], { noProgressRounds: 2 }).noProgress).toBe(false);
  });
  it("default is 1 and an empty history is never a signal", () => {
    expect(detectNoProgress([blockedRound()]).noProgress).toBe(true);
    expect(detectNoProgress([]).noProgress).toBe(false);
  });
});

describe("evidence extraction", () => {
  it("parses failing test names from node:test spec output", () => {
    const out = ["✖ AC-1 punctuation is stripped (4.1254ms)", "✔ AC-2 ok (0.7347ms)", "ℹ fail 1", "", "✖ failing tests:", "", "test at a.test.js:3:1", "✖ AC-1 punctuation is stripped (4.1254ms)", "  AssertionError"].join("\n");
    expect(parseFailingTests(out)).toEqual(["AC-1 punctuation is stripped"]);
  });
  it("parses TAP, pytest and jest style output", () => {
    expect(parseFailingTests("ok 1 - a\nnot ok 2 - b thing\n  ---\nnot ok 3 - c # TODO")).toEqual(["b thing", "c"]);
    expect(parseFailingTests("FAILED tests/test_x.py::test_a - assert 1 == 2\nFAILED tests/test_x.py::test_b")).toEqual(["tests/test_x.py::test_a", "tests/test_x.py::test_b"]);
    expect(parseFailingTests("  ✕ handles empty input (3 ms)\n  ✓ ok (1 ms)")).toEqual(["handles empty input"]);
    expect(parseFailingTests(undefined)).toEqual([]);
    expect(parseFailingTests("nothing recognisable here")).toEqual([]);
  });
  const gate = (over: Partial<GateResult>): GateResult => ({ name: "test", status: "fail", required: true, durationMs: 1, ...over });
  it("failingTestsOf prefixes the gate name and ignores passing and non-test gates", () => {
    const gates = [gate({ name: "acceptance", required: false, outputTail: "✖ AC-1 (2ms)" }), gate({ name: "build", outputTail: "✖ looks like a test" }), gate({ name: "test", status: "pass", outputTail: "✖ stale" })];
    expect(failingTestsOf(gates)).toEqual(["acceptance: AC-1"]);
  });
  it("gateFailureDigest ignores digits, whitespace, case and passing/optional gates; differs for different complaints", () => {
    const a = gateFailureDigest([gate({ name: "build", outputTail: "SyntaxError at u0r0c0/src/slug.js:12\n  (3ms)" }), gate({ name: "lint", status: "pass" })]);
    const b = gateFailureDigest([gate({ name: "build", outputTail: "syntaxerror at u1r1c1/src/slug.js:99 (7ms)" })]);
    const c = gateFailureDigest([gate({ name: "build", outputTail: "Cannot find module x" })]);
    expect(a).toBeDefined();
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(gateFailureDigest([gate({ name: "acceptance", required: false })])).toBeUndefined();
  });
});
