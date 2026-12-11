import { describe, expect, it } from "vitest";
import { decide } from "../src/core/machine.ts";
import { explorationScore, exploreGoal, mappedFiles, verifyExploration } from "../src/pipeline/explore.ts";
import { explorationIssues } from "../src/pipeline/plan.ts";
import { treeFromFiles } from "../src/pipeline/testrefs.ts";
import { buildSystemPrompt, buildUserPrompt } from "../src/worker/prompt.ts";
import { ExplorePayloadSchema, isReadOnlyMode, type ExplorePayload } from "../src/worker/types.ts";
import type { Plan, Spec } from "../src/schemas/index.ts";

const FILES = ["src/app/menu.ts", "src/app/routes.ts", "src/views/Home.tsx", "src/api/items.ts", "test/menu.test.ts"];
const TREE = treeFromFiles(FILES);
const TESTS = [{ path: "test/menu.test.ts", content: "import { menu } from '../src/app/menu';\nimport { List } from '../src/views/List';\ntest('AC-1 x', () => {});" }];

const payload = (over: Partial<ExplorePayload> = {}): ExplorePayload =>
  ExplorePayloadSchema.parse({
    summary: "menu links to routes",
    criteria: [
      {
        id: "ac-1",
        approach: "point the menu entry at the new list route",
        edit: [{ path: "src/app/menu.ts:12", why: "the entry" }, { path: "src/app/routes.ts", lines: "30-40", why: "register the route" }],
        create: [{ path: "src/views/List.tsx", why: "the list screen", like: "src/views/Home.tsx" }],
        reuse: [{ path: "src/api/items.ts", symbol: "listItems", why: "already fetches items" }],
      },
    ],
    tests: [{ path: "test/menu.test.ts", uses: ["src/app/menu.ts"] }],
    ...over,
  });

const verify = (p: ExplorePayload, acIds = ["AC-1"]) => verifyExploration({ payload: p, tree: TREE, acIds, tests: TESTS, testDirs: ["test"] });

describe("exploration verification", () => {
  it("keeps real paths, normalises ids and line refs, and resolves the tests' imports itself", () => {
    const v = verify(payload());
    expect(v.criteria).toHaveLength(1);
    const c = v.criteria[0]!;
    expect(c.id).toBe("AC-1");
    expect(c.edit).toEqual([
      { path: "src/app/menu.ts", lines: "12", why: "the entry" },
      { path: "src/app/routes.ts", lines: "30-40", why: "register the route" },
    ]);
    expect(c.create).toEqual([{ path: "src/views/List.tsx", why: "the list screen", like: "src/views/Home.tsx" }]);
    expect(c.reuse[0]).toMatchObject({ path: "src/api/items.ts", symbol: "listItems" });
    // the planned List import is known because the map creates it
    expect(v.tests[0]!.uses).toEqual(["src/app/menu.ts", "src/views/List.tsx"]);
    expect(v.gaps).toEqual([]);
    expect(v.dropped).toEqual([]);
  });

  it("moves a missing 'edit' to create, an existing 'create' to edit, and drops invented paths", () => {
    const v = verify(
      payload({
        criteria: [
          {
            id: "AC-1",
            approach: "a",
            edit: [{ path: "src/views/Detail.tsx", why: "new" }, { path: "nowhere/x.ts", why: "invented" }],
            create: [{ path: "src/app/menu.ts", why: "exists" }],
            reuse: [{ path: "src/api/nope.ts", why: "invented" }],
          },
        ],
      }),
    );
    const c = v.criteria[0]!;
    expect(c.create.map((f) => f.path)).toEqual(["src/views/Detail.tsx"]);
    expect(c.edit.map((f) => f.path)).toEqual(["src/app/menu.ts"]);
    expect(v.dropped.join("\n")).toMatch(/nowhere\/x\.ts/);
    expect(v.dropped.join("\n")).toMatch(/nope\.ts/);
  });

  it("allows a new file one directory below an existing one, not deeper", () => {
    const v = verify(
      payload({
        criteria: [{ id: "AC-1", approach: "a", edit: [], create: [{ path: "src/views/items/List.tsx", why: "new folder" }, { path: "src/x/y/z.ts", why: "too deep" }], reuse: [] }],
      }),
    );
    expect(v.criteria[0]!.create.map((f) => f.path)).toEqual(["src/views/items/List.tsx"]);
    expect(v.dropped.join("\n")).toMatch(/src\/x\/y\/z\.ts/);
  });

  it("reports criteria without any file as gaps and ignores unknown ids", () => {
    const v = verify(payload({ criteria: [{ id: "AC-9", approach: "a", edit: [{ path: "src/app/menu.ts", why: "w" }], create: [], reuse: [] }] }), ["AC-1", "AC-2"]);
    expect(v.gaps).toEqual(["AC-1", "AC-2"]);
    expect(v.dropped.join("\n")).toMatch(/AC-9/);
  });

  it("a complete map scores above a map with gaps", () => {
    const full = verify(payload());
    const partial = verify(payload(), ["AC-1", "AC-2"]);
    expect(explorationScore(full)).toBeGreaterThan(explorationScore(partial));
    expect(mappedFiles(full)).toEqual(["src/app/menu.ts", "src/app/routes.ts", "src/views/List.tsx"]);
  });
});

describe("plan must follow the map", () => {
  const map = verify(payload());
  const plan = (tasks: Array<{ id: string; files: string[]; covers: string[] }>, excluded?: Plan["excluded"]): Plan => ({
    tasks: tasks.map((t) => ({ id: t.id, goal: "g", filesWhitelist: t.files, deps: [], checks: [], covers: t.covers })),
    ...(excluded ? { excluded } : {}),
  });

  it("flags a mapped file that no covering task may touch", () => {
    const issues = explorationIssues(plan([{ id: "T1", files: ["src/views/List.tsx"], covers: ["AC-1"] }]), map);
    expect(issues).toHaveLength(2);
    expect(issues.join("\n")).toMatch(/AC-1 must edit "src\/app\/menu\.ts"/);
  });

  it("a file whitelisted only by a task covering another criterion does not count", () => {
    const p = plan([
      { id: "T1", files: ["src/views/List.tsx"], covers: ["AC-1"] },
      { id: "T2", files: ["src/app/**"], covers: ["AC-2"] },
    ]);
    expect(explorationIssues(p, map)).toHaveLength(2);
  });

  it("whitelisting or excluding with a reason satisfies it", () => {
    const p = plan([{ id: "T1", files: ["src/views/List.tsx", "src/app/menu.ts"], covers: ["AC-1"] }], [{ path: "src/app/routes.ts", why: "route already exists" }]);
    expect(explorationIssues(p, map)).toEqual([]);
    expect(explorationIssues(p, undefined)).toEqual([]);
  });
});

describe("exploring state and worker mode", () => {
  it("tests_authored leads to exploring, then planning", () => {
    const counters = { rework: 0, integrationRetries: 0, testAuthorRetries: 0, specRevisions: 0 };
    expect(decide({ state: "test_authoring", counters, resumeState: null }, "tests_authored", { testFiles: ["t"] }).to).toBe("exploring");
    expect(decide({ state: "exploring", counters, resumeState: null }, "exploration_completed", { files: 2 }).to).toBe("planning");
  });

  it("explore mode is read-only and has its own prompts", () => {
    expect(isReadOnlyMode("explore")).toBe(true);
    expect(isReadOnlyMode("code")).toBe(false);
    expect(buildSystemPrompt("explore")).toMatch(/read-only code explorer/);
    const user = buildUserPrompt({ id: "explore", cwd: ".", goal: "map it", mode: "explore", filesWhitelist: [], budget: { maxTurns: 30, maxTokens: 1, timeoutMs: 1 } });
    expect(user).toMatch(/submit_result \(summary, criteria, tests, risks, missing\)/);
  });

  it("the explorer goal is generic and carries criteria, tests, notes and retry feedback", () => {
    const spec: Spec = { problem: "p", acceptance: [{ id: "AC-1", given: "g", when: "w", then: "t" }], outOfScope: [], affectedAreas: ["src/app/menu.ts"], openQuestions: [] };
    const g = exploreGoal({ title: "T", intent: "do it" }, spec, ["test/menu.test.ts"], "Human guidance: x", "These criteria have no file: AC-1");
    expect(g).toMatch(/AC-1: Given g/);
    expect(g).toMatch(/test\/menu\.test\.ts/);
    expect(g).toMatch(/Human guidance/);
    expect(g).toMatch(/PREVIOUS exploration was incomplete/);
  });
});
