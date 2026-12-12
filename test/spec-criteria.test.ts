import { describe, expect, it } from "vitest";
import { criteriaProblems, untouchedFileProblems } from "../src/pipeline/spec.ts";

const change = { affectedAreas: ["src/renderer/features/customers/CustomerList.tsx", "src/renderer/features/customers/CustomerDetail.tsx"], newFiles: [] };
const ac = (id: string, given: string, when: string, then: string) => ({ id, given, when, then });

describe("criteria that check files the change does not touch", () => {
  it("flags a criterion that only names an untouched existing helper (it passes today)", () => {
    const p = untouchedFileProblems([ac("AC-1", "the formatPhoneForDisplay function exported from src/shared/phone.ts", "called with '+91 98765-43210'", "returns '98765 43210'")], change);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/AC-1 checks src\/shared\/phone\.ts, which the change does not touch/);
  });

  it("accepts criteria on changed files, new files, directories in affectedAreas, and criteria without paths", () => {
    const ok = [
      ac("AC-1", "a customer with phone '09876543210'", "src/renderer/features/customers/CustomerList.tsx builds the phone column", "it shows '98765 43210'"),
      ac("AC-2", "x", "src/shared/phone.ts and src/renderer/features/customers/CustomerDetail.tsx", "y"),
      ac("AC-3", "a customer", "the list is shown", "the phone reads '98765 43210'"),
    ];
    expect(untouchedFileProblems(ok, change)).toEqual([]);
    expect(untouchedFileProblems([ac("AC-1", "src/lib/a/b.ts", "x", "y")], { affectedAreas: ["src/lib"], newFiles: [] })).toEqual([]);
    expect(untouchedFileProblems([ac("AC-1", "src/new/helper.ts", "x", "y")], { affectedAreas: [], newFiles: ["src/new/helper.ts"] })).toEqual([]);
  });

  it("is part of criteriaProblems when the change is given", () => {
    const acs = [ac("AC-1", "src/shared/phone.ts", "called", "returns 1")];
    expect(criteriaProblems(acs, true, change)).toHaveLength(1);
    expect(criteriaProblems(acs, true)).toEqual([]);
  });
});
