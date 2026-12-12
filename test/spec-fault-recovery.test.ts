import { describe, expect, it } from "vitest";
import { specFaultOf, specFaultRoute } from "../src/pipeline/testauthor.ts";
import type { Spec } from "../src/schemas/index.ts";

const spec = { problem: "p", acceptance: [{ id: "AC-1", given: "g", when: "w", then: "t" }, { id: "AC-2", given: "g", when: "w", then: "t" }], outOfScope: [], affectedAreas: [], newFiles: [], findings: [], openQuestions: [] } as unknown as Spec;
const ev = (seq: number, reason: string, transient = false) => ({ type: "tests_invalid", seq, payload: { reason, ...(transient ? { transient: true } : {}) } });
const PASS = "acceptance tests PASS on base: they do not test anything new";
const DROPPED = 'harness check failed: acceptance criterion AC-2 has no test: add a test whose name starts with "AC-2"';
const JSX = "your test files break the repository's typecheck: error TS6142: Module '@renderer/x' was resolved to 'x.tsx', but '--jsx' is not set.";
const SYNTAX = "acceptance tests fail for the WRONG reason (syntax)";

describe("spec-fault recovery in test authoring", () => {
  it("alternating symptoms (passes today -> tests dropped -> passes today) go back to the spec", () => {
    const r = specFaultRoute([ev(5, PASS), ev(6, DROPPED)], 4, PASS, spec)!;
    expect(r.type).toBe("tests_untestable");
    const why = String((r.payload as { reason: string }).reason);
    expect(why).toMatch(/already PASS/);
    expect(why).toMatch(/left out tests/);
    expect(why).toMatch(/3 attempts/);
  });

  it("'tests dropped' alone (no earlier pass-on-base) is not a spec fault", () => {
    expect(specFaultRoute([ev(5, SYNTAX)], 4, DROPPED, spec)).toBeUndefined();
  });

  it("a test that cannot import a .tsx screen is a spec fault with a .ts-helper instruction", () => {
    expect(specFaultOf(JSX)).toMatch(/plain \.ts module the change adds/);
    expect(specFaultRoute([ev(5, PASS)], 4, JSX, spec)?.type).toBe("tests_untestable");
  });

  it("on the attempt that would use up the budget, any spec fault seen recovers through the spec instead of escalating", () => {
    const evs = [ev(5, PASS), ev(6, SYNTAX), ev(7, SYNTAX)];
    expect(specFaultRoute(evs, 4, SYNTAX, spec, { retriesUsed: 2, maxRetries: 3 })).toBeUndefined();
    expect(specFaultRoute(evs, 4, SYNTAX, spec, { retriesUsed: 3, maxRetries: 3 })?.type).toBe("tests_untestable");
  });

  it("no spec fault at all: the budget escalates as before; attempts before the current line and transient ones do not count", () => {
    expect(specFaultRoute([ev(5, SYNTAX)], 4, SYNTAX, spec, { retriesUsed: 3, maxRetries: 3 })).toBeUndefined();
    expect(specFaultRoute([ev(2, PASS)], 4, PASS, spec)).toBeUndefined();
    expect(specFaultRoute([ev(5, PASS, true)], 4, PASS, spec)).toBeUndefined();
  });
});
