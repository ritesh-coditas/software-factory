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
