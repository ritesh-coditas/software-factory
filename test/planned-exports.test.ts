/**
 * Test-first work on a NEW export of an EXISTING file (live run: the test author wrote correct red tests for a function
 * the work order adds; the typecheck rejected the import, the author called the criteria untestable, and the work order
 * looped spec -> tests -> spec, losing criteria each time). Synthetic fixtures only.
 */
import { describe, expect, it } from "vitest";
import { explainRed } from "../src/gates/red.ts";
import { isMissingCodeReason, missingCodeAnswer, plannedExportNames, staticGateProblems, untestableSinceAuthored } from "../src/pipeline/testauthor.ts";
import type { RepoConfig, Spec } from "../src/schemas/index.ts";

const SOURCE = "export function parseAmount(raw: string): number {\n  return Number(raw)\n}\n";
const spec = (over: Partial<Spec> = {}): Spec => ({
  problem: "Add an exported function `formatAmountLabel(n: number): string` to src/lib/amount.ts that uses parseAmount.",
  acceptance: [{ id: "AC-1", given: "an amount", when: "formatAmountLabel is called with 1500", then: "it returns '1,500'" }],
  outOfScope: [],
  affectedAreas: ["src/lib/amount.ts"],
  openQuestions: [],
  ...over,
});
const read = (files: Record<string, string>) => (rel: string) => files[rel];

describe("plannedExportNames", () => {
  it("lists code-like names the spec mentions that the named files do not define yet", () => {
    const names = plannedExportNames(spec(), read({ "src/lib/amount.ts": SOURCE }), ["src/lib/amount.ts"]);
    expect([...names]).toEqual(["formatAmountLabel"]); // parseAmount exists already
  });

  it("is empty when the named files cannot be read, and ignores plain words", () => {
    expect(plannedExportNames(spec(), read({}), ["src/lib/amount.ts"]).size).toBe(0);
    const plain = spec({ problem: "Show the Amount label with commas.", acceptance: [{ id: "AC-1", given: "g", when: "w", then: "Returns commas" }] });
    expect(plannedExportNames(plain, read({ "src/lib/amount.ts": SOURCE }), ["src/lib/amount.ts"]).size).toBe(0);
  });

  it("strips line ranges from evidence paths", () => {
    expect([...plannedExportNames(spec(), read({ "src/lib/amount.ts": SOURCE }), ["src/lib/amount.ts:1-3"])]).toEqual(["formatAmountLabel"]);
  });
});

describe("explainRed: a planned export missing at run time is the right red", () => {
  const planned = new Set(["formatAmountLabel"]);
  it("vitest/bundler form", () => {
    const out = " FAIL  tests/amount.test.ts > AC-1\nTypeError: (0 , __vi_import_0__.formatAmountLabel) is not a function\n ❯ tests/amount.test.ts:5:12";
    expect(explainRed(out, 1, new Set(), planned).kind).toBe("assertion");
  });

  it("native ESM form is not reported as a SyntaxError or import mistake", () => {
    const out = "SyntaxError: The requested module '../src/lib/amount.js' does not provide an export named 'formatAmountLabel'";
    expect(explainRed(out, 1, new Set(), planned).kind).toBe("assertion");
    expect(explainRed(out, 1).kind).not.toBe("assertion");
  });

  it("a missing export that is NOT planned is still the wrong red", () => {
    const out = "SyntaxError: The requested module '../src/lib/amount.js' does not provide an export named 'formatAmount'";
    expect(explainRed(out, 1, new Set(), planned).kind).not.toBe("assertion");
  });
});

describe("static gates tolerate planned exports", () => {
  const repo = { commands: { typecheck: { cmd: "tc", timeoutMs: 1000, baseline: "pass" } } } as unknown as RepoConfig;
  const run = (tail: string) => ({ shell: async () => ({ code: 2, tail, timedOut: false, durationMs: 1 }) });
  const base = { baseSha: "s", results: { typecheck: { status: "pass" as const, tail: "" } } };
  const planned = new Set(["formatAmountLabel"]);

  it("TS2305 on a planned export is not a problem; other errors still are", async () => {
    const missing = "tests/amount.test.ts(1,10): error TS2305: Module '\"@lib/amount\"' has no exported member 'formatAmountLabel'.";
    expect(await staticGateProblems(run(missing) as never, repo, "/w", ["tests/amount.test.ts"], base, new Set(), planned)).toBeUndefined();
    const other = `${missing}\ntests/amount.test.ts(4,3): error TS7006: Parameter 'x' implicitly has an 'any' type.`;
    expect((await staticGateProblems(run(other) as never, repo, "/w", ["tests/amount.test.ts"], base, new Set(), planned))?.errors).toMatch(/TS7006/);
  });

  it("an unplanned missing export still fails", async () => {
    const wrong = "tests/amount.test.ts(1,10): error TS2305: Module '\"@lib/amount\"' has no exported member 'formatAmount'.";
    expect(await staticGateProblems(run(wrong) as never, repo, "/w", ["tests/amount.test.ts"], base, new Set(), planned)).toBeDefined();
  });
});

describe("untestable verdicts about missing code", () => {
  it("recognises 'the code does not exist yet' reasons and keeps real ones", () => {
    expect(isMissingCodeReason("formatAmountLabel is not implemented in src/lib/amount.ts and I cannot modify source files")).toBe(true);
    expect(isMissingCodeReason("The function must be implemented before tests can run; the file is read-only")).toBe(true);
    expect(isMissingCodeReason("src/lib/amount.ts is not in the allowed files list")).toBe(true);
    expect(isMissingCodeReason("needs a rendered screen and the unit tests run in plain node without a DOM")).toBe(false);
    expect(isMissingCodeReason("depends on a live network service the tests cannot reach")).toBe(false);
  });

  it("the answer names the criteria and the planned names", () => {
    const a = missingCodeAnswer(["AC-1", "AC-2"], ["formatAmountLabel"]);
    expect(a).toMatch(/AC-1, AC-2 are testable/);
    expect(a).toMatch(/formatAmountLabel/);
  });

  it("counts the spec/test round trips since the last accepted tests", () => {
    const ev = (type: string) => ({ type });
    expect(untestableSinceAuthored([ev("spec_approved")])).toBe(0);
    expect(untestableSinceAuthored([ev("tests_untestable"), ev("spec_drafted"), ev("spec_approved")])).toBe(1);
    expect(untestableSinceAuthored([ev("tests_untestable"), ev("tests_authored"), ev("spec_approved")])).toBe(0);
    expect(untestableSinceAuthored([ev("tests_untestable"), ev("spec_approved"), ev("tests_untestable"), ev("spec_approved")])).toBe(2);
  });
});
