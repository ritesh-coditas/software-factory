import { describe, expect, it } from "vitest";
import { planNoteFor } from "../src/pipeline/implement.ts";
import { expandDirWhitelists, planExtraIssues, type BaseTree } from "../src/pipeline/plan.ts";
import { PlanSchema } from "../src/schemas/index.ts";
import type { AcceptanceTestsArtifact } from "../src/pipeline/types.ts";

const tree: BaseTree = {
  files: new Set(["src/main/ipc/dashboard.ipc.ts", "src/main/services/sale.service.ts", "src/renderer/router.tsx"]),
  dirs: new Set(["", "src", "src/main", "src/main/ipc", "src/main/services", "src/renderer"]),
};

const plan = PlanSchema.parse({
  tasks: [
    { id: "T1", goal: "data path", filesWhitelist: ["src/main/ipc/dashboard.ipc.ts", "src/main/services", "src/main/services/"], covers: ["AC-2"] },
    { id: "T2", goal: "screen", filesWhitelist: ["src/renderer/**", "src/renderer/new-file.tsx"], deps: ["T1"], covers: ["AC-3"] },
    { id: "T3", goal: "route the dashboard button", filesWhitelist: ["src/renderer/router.tsx"], deps: ["T2"], covers: ["AC-1"] },
  ],
});

describe("expandDirWhitelists", () => {
  it("rewrites bare directories as dir/** and leaves files, globs and new files alone", () => {
    const out = expandDirWhitelists(plan, tree);
    expect(out.tasks[0]!.filesWhitelist).toEqual(["src/main/ipc/dashboard.ipc.ts", "src/main/services/**", "src/main/services/**"]);
    expect(out.tasks[1]!.filesWhitelist).toEqual(["src/renderer/**", "src/renderer/new-file.tsx"]);
    expect(planExtraIssues(out, tree, [])).toEqual([]);
    // without the expansion the planner would have been sent back for another round
    expect(planExtraIssues(plan, tree, []).some((i) => i.includes("is a directory"))).toBe(true);
  });
});

describe("planNoteFor", () => {
  const acceptance = { files: ["tests/unit/a.test.ts", "tests/unit/b.test.ts"], cmd: "npx vitest run", specVersion: 1, commitSha: "x" } as AcceptanceTestsArtifact;

  it("names the task, its criteria, the other tasks and says other tests may stay red", () => {
    const note = planNoteFor(plan.tasks, plan.tasks[0]!, acceptance)!;
    expect(note).toContain("task T1 (1 of 3)");
    expect(note).toContain("AC-2");
    expect(note).toContain("- T2: screen");
    expect(note).toContain("- T3: route the dashboard button");
    expect(note).not.toContain("- T1:");
    expect(note).toContain("tests/unit/a.test.ts");
    expect(note).toMatch(/may still fail/);
  });

  it("is omitted for a single-task plan", () => {
    expect(planNoteFor([plan.tasks[0]!], plan.tasks[0]!, acceptance)).toBeUndefined();
  });
});

describe("targetFor (the worker's definition of done)", () => {
  it("shows the covered criteria, the exact command, the locked test contents and the map for its criteria", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { targetFor } = await import("../src/pipeline/implement.ts");
    const { buildUserPrompt } = await import("../src/worker/prompt.ts");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "target-"));
    try {
      fs.mkdirSync(path.join(cwd, "tests/unit"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "tests/unit/a.test.ts"), "expect(link.to).toBe('/reports/bills')\n");
      const spec = { acceptance: [{ id: "AC-1", given: "the dashboard", when: "All bills is clicked", then: "it opens /reports/bills" }, { id: "AC-2", given: "g", when: "w", then: "other task" }] };
      const exploration = { specVersion: 2, testsCommit: "x", criteria: [{ id: "AC-1", approach: "change the link", edit: [{ path: "src/DashboardLists.tsx", lines: "218", why: "the link" }], create: [], reuse: [] }, { id: "AC-2", approach: "x", edit: [], create: [], reuse: [] }] };
      const store = { getArtifact: (_wo: string, kind: string) => (kind === "spec" ? { version: 2, body: spec } : kind === "exploration" ? { body: exploration } : kind === "acceptance_tests" ? { body: { commitSha: "x" } } : undefined) };
      const acceptance = { files: ["tests/unit/a.test.ts"], cmd: "npx vitest run tests/unit/a.test.ts", specVersion: 1, commitSha: "x" } as AcceptanceTestsArtifact;
      const t = targetFor({ deps: { store } as never, wo: { id: "wo" } as never, acceptance }, { covers: ["AC-1"] }, cwd)!;
      expect(t).toContain("AC-1: GIVEN the dashboard WHEN All bills is clicked THEN it opens /reports/bills");
      expect(t).not.toContain("AC-2");
      expect(t).toContain("npx vitest run tests/unit/a.test.ts");
      expect(t).toContain("--- tests/unit/a.test.ts\nexpect(link.to).toBe('/reports/bills')");
      expect(t).toContain("edit   src/DashboardLists.tsx:218 - the link");
      const prompt = buildUserPrompt({ id: "T1", cwd, goal: "fix the link", filesWhitelist: ["src/DashboardLists.tsx"], budget: { maxTurns: 1, maxTokens: 1, timeoutMs: 1 }, target: t });
      expect(prompt.indexOf("# Definition of done")).toBeGreaterThan(prompt.indexOf("# Task"));
      expect(prompt.indexOf("# Definition of done")).toBeLessThan(prompt.indexOf("# Rules"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("testOrderIssues (run 2 N26: tests imported a file a LATER task created)", async () => {
  const { testOrderIssues } = await import("../src/pipeline/plan.ts");
  const src = [{ path: "tests/unit/bills.test.ts", content: "import { allBillsRoute } from '@/renderer/pages/AllBills';\nit('AC-1 route', () => {})" }];
  const t = (id: string, wl: string[], covers: string[], deps: string[] = []) => ({ id, goal: "g", filesWhitelist: wl, deps, checks: [], covers });
  it("flags a covering task that runs before the creator", () => {
    const plan = { tasks: [t("T1", ["src/renderer/router.tsx"], ["AC-1"]), t("T2", ["src/renderer/pages/AllBills.tsx"], [])] };
    expect(testOrderIssues(plan, ["src/renderer/pages/AllBills.tsx"], src).join()).toMatch(/T1 covers AC-1.*make T1 depend on T2/);
  });
  it("accepts when the covering task depends on (or is) the creator", () => {
    const plan = { tasks: [t("T1", ["src/renderer/router.tsx"], ["AC-1"], ["T2"]), t("T2", ["src/renderer/pages/AllBills.tsx"], [])] };
    expect(testOrderIssues(plan, ["src/renderer/pages/AllBills.tsx"], src)).toEqual([]);
  });
});
