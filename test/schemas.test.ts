import { describe, expect, it } from "vitest";
import { NewWorkOrderSchema, PlanSchema, RepoConfigSchema, SpecSchema, TaskSchema, planOrder, validatePlan, type Plan } from "../src/schemas/index.ts";

const task = (id: string, extra: Partial<Plan["tasks"][number]> = {}) => TaskSchema.parse({ id, goal: `do ${id}`, filesWhitelist: [`src/${id}.ts`], ...extra });
const plan = (...tasks: ReturnType<typeof task>[]): Plan => ({ tasks });
const msgs = (p: Plan, o?: Parameters<typeof validatePlan>[1]) => validatePlan(p, o).map((i) => i.message);

describe("validatePlan", () => {
  it("accepts a valid DAG with full AC coverage", () => {
    const p = plan(task("T1", { covers: ["AC-1"] }), task("T2", { deps: ["T1"], covers: ["AC-2"] }));
    expect(validatePlan(p, { acIds: ["AC-1", "AC-2"] })).toEqual([]);
  });
  it("flags duplicate ids, unknown deps and self deps", () => {
    expect(msgs(plan(task("T1"), task("T1")))).toContain("duplicate task id");
    expect(msgs(plan(task("T1", { deps: ["T9"] })))).toContain("depends on unknown task T9");
    expect(msgs(plan(task("T1", { deps: ["T1"] })))).toContain("depends on itself");
  });
  it("detects cycles (2- and 3-node)", () => {
    expect(msgs(plan(task("T1", { deps: ["T2"] }), task("T2", { deps: ["T1"] })))).toContain("dependency cycle between tasks");
    expect(msgs(plan(task("T1", { deps: ["T3"] }), task("T2", { deps: ["T1"] }), task("T3", { deps: ["T2"] })))).toContain("dependency cycle between tasks");
  });
  it("rejects whole-repo, absolute and parent-escaping whitelists", () => {
    for (const g of ["**", "*", "**/*"]) expect(msgs(plan(task("T1", { filesWhitelist: [g] })))[0]).toMatch(/whole repo/);
    for (const g of ["/etc/**", "C:/x/**", "../x/**", "a/../b"]) expect(msgs(plan(task("T1", { filesWhitelist: [g] })))[0]).toMatch(/repo-relative/);
  });
  it("flags oversized whitelists", () => {
    const many = Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`);
    expect(msgs(plan(task("T1", { filesWhitelist: many })))).toContain("too many whitelist globs (task too big; split it)");
    expect(validatePlan(plan(task("T1", { filesWhitelist: many })), { maxWhitelistGlobs: 13 })).toEqual([]);
  });
  it("requires every acceptance criterion to be covered, and no unknown ones", () => {
    const p = plan(task("T1", { covers: ["AC-1", "AC-9"] }));
    const m = msgs(p, { acIds: ["AC-1", "AC-2"] });
    expect(m).toContain("acceptance criterion AC-2 is not covered by any task");
    expect(m).toContain("task covers unknown criterion AC-9");
  });
  it("skips coverage checks when acIds is omitted", () => {
    expect(validatePlan(plan(task("T1", { covers: ["AC-9"] })))).toEqual([]);
  });
});

describe("planOrder", () => {
  it("is a stable topological order", () => {
    const p = plan(task("T3", { deps: ["T1", "T2"] }), task("T1"), task("T2", { deps: ["T1"] }));
    expect(planOrder(p).map((t) => t.id)).toEqual(["T1", "T2", "T3"]);
  });
  it("throws on cycles", () => {
    expect(() => planOrder(plan(task("T1", { deps: ["T2"] }), task("T2", { deps: ["T1"] })))).toThrow(/cycle/);
  });
});

describe("zod schemas", () => {
  it("Task requires a non-empty whitelist and T<n> ids", () => {
    expect(TaskSchema.safeParse({ id: "T1", goal: "x", filesWhitelist: [] }).success).toBe(false);
    expect(TaskSchema.safeParse({ id: "task1", goal: "x", filesWhitelist: ["a"] }).success).toBe(false);
  });
  it("Plan is bounded to 1..12 tasks", () => {
    expect(PlanSchema.safeParse({ tasks: [] }).success).toBe(false);
    expect(PlanSchema.safeParse({ tasks: Array.from({ length: 13 }, (_, i) => task(`T${i + 1}`)) }).success).toBe(false);
  });
  it("Spec needs at least one AC-n criterion", () => {
    expect(SpecSchema.safeParse({ problem: "p", acceptance: [] }).success).toBe(false);
    expect(SpecSchema.safeParse({ problem: "p", acceptance: [{ id: "X", given: "g", when: "w", then: "t" }] }).success).toBe(false);
    expect(SpecSchema.parse({ problem: "p", acceptance: [{ id: "AC-1", given: "g", when: "w", then: "t" }] }).outOfScope).toEqual([]);
  });
  it("NewWorkOrder defaults source to intent and parent to null; rejects empty title/intent", () => {
    const w = NewWorkOrderSchema.parse({ repoId: "r", title: "t", intent: "i" });
    expect(w.source).toEqual({ adapter: "intent" });
    expect(w.parentId).toBeNull();
    expect(NewWorkOrderSchema.safeParse({ repoId: "r", title: "", intent: "i" }).success).toBe(false);
    expect(NewWorkOrderSchema.safeParse({ repoId: "r", title: "t", intent: "" }).success).toBe(false);
  });
  it("RepoConfig accepts a minimal command-less repo (honest 'no tests' onboarding)", () => {
    const c = RepoConfigSchema.parse({
      repoId: "r", name: "n", sourcePath: "/x", defaultBranch: "main", headSha: "abc", stack: "unknown", commands: {},
      map: { fileCount: 0, byExtension: {}, topDirs: [], testDirs: [], sourceRoots: [] }, warnings: ["no tests"], onboardedAt: "now",
    });
    expect(c.linkDeps).toBe(false);
  });
});
