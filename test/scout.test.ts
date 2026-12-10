import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureIntegration } from "../src/pipeline/common.ts";
import { testCoverageIssues } from "../src/pipeline/plan.ts";
import { parseLineRange, scoutArtifact, scoutRepo, verifyKeyFiles, type ScoutReport } from "../src/pipeline/scout.ts";
import { checkTestFiles, testAuthorStage } from "../src/pipeline/testauthor.ts";
import { repoPathRefs, treeFromFiles } from "../src/pipeline/testrefs.ts";
import { ARTIFACT, type ModelRef, type StageContext, type Transport, type WorkerRunner } from "../src/pipeline/types.ts";
import { PlanSchema, SpecSchema, type Spec } from "../src/schemas/index.ts";
import type { ScoutPayload, WorkerResult, WorkerTask } from "../src/worker/types.ts";
import { ACCEPTANCE_TEST, makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport } from "./helpers/scriptedTransport.ts";

const SPEC: Spec = SpecSchema.parse({
  problem: "slugify keeps punctuation and repeated dashes.",
  acceptance: [
    { id: "AC-1", given: "Hello, World!!", when: "slugify is called", then: "returns hello-world" },
    { id: "AC-2", given: "a -- b", when: "slugify is called", then: "returns a-b" },
  ],
  affectedAreas: ["src/slug.js"],
});

/* ------------------------------------------------------------------ */
/* pure helpers                                                        */
/* ------------------------------------------------------------------ */

const TREE = treeFromFiles([
  "src/renderer/features/dashboard/DashboardLists.tsx",
  "src/renderer/features/dashboard/DashboardScreen.tsx",
  "src/renderer/features/reports/rep-ui.tsx",
  "src/renderer/router.tsx",
  "tests/unit/util.test.ts",
]);

describe("repoPathRefs", () => {
  it("finds existing files and dirs named as literals; ignores routes, relative imports, packages, urls, interpolation", () => {
    const src = `
      import { x } from '../../src/renderer/router'
      import { y } from '@renderer/lib/ipc'
      const a = readSource('src/renderer/features/dashboard/DashboardLists.tsx')
      const b = listFiles("src/renderer/features/reports")
      const r = '/billing/history'
      const u = "https://example.com/a/b"
      const t = \`src/renderer/\${name}.tsx\`
      const n = 'src/renderer/features/reports/AllBills.tsx'
    `;
    const refs = repoPathRefs(src, TREE);
    expect(refs.files).toEqual(["src/renderer/features/dashboard/DashboardLists.tsx"]);
    expect(refs.dirs).toEqual(["src/renderer/features/reports"]);
    // a new file in an existing directory is fine
    expect(refs.missing).toEqual([]);
  });
  it("flags a path whose directory does not exist either", () => {
    expect(repoPathRefs(`readSource('src/main/services/reports/report.service.ts')`, TREE).missing).toEqual([
      { path: "src/main/services/reports/report.service.ts", parent: "src/main/services/reports" },
    ]);
  });
});

describe("checkTestFiles: invented paths", () => {
  it("rejects a test that reads a file in a directory that does not exist", () => {
    const r = checkTestFiles({
      spec: SPEC,
      testDirs: ["test"],
      existing: ["src/slug.js", "test/util.test.js"],
      maxFileChars: 5000,
      files: [{ path: "test/a.test.js", content: `// AC-1 AC-2\nreadFileSync('src/nowhere/slug-ui.js')` }],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join("|")).toMatch(/refers to "src\/nowhere\/slug-ui.js".*directory "src\/nowhere"/);
  });
});

describe("testCoverageIssues (plan)", () => {
  const test = {
    path: "tests/unit/all-bills.test.ts",
    content: `readSource('src/renderer/features/dashboard/DashboardLists.tsx'); readSource('src/renderer/router.tsx'); listFiles('src/renderer/features/reports'); readSource('tests/unit/util.test.ts')`,
  };
  const plan = (whitelist: string[]) => PlanSchema.parse({ tasks: [{ id: "T1", goal: "g", filesWhitelist: whitelist, deps: [], checks: [], covers: ["AC-1"] }] });

  it("the run-1 failure: tests read dashboard + router, no task may edit them", () => {
    const issues = testCoverageIssues(plan(["src/main/ipc/dashboard.ipc.ts", "src/main/services/**"]), [test], TREE, ["tests"]);
    expect(issues).toHaveLength(3);
    expect(issues.join("|")).toMatch(/reads "src\/renderer\/features\/dashboard\/DashboardLists.tsx"/);
    expect(issues.join("|")).toMatch(/reads "src\/renderer\/router.tsx"/);
    expect(issues.join("|")).toMatch(/directory "src\/renderer\/features\/reports"/);
    // test helpers / other tests the test reads are never required
    expect(issues.join("|")).not.toMatch(/util.test/);
  });
  it("covered by exact files, a new file under the directory, or a wildcard above it", () => {
    expect(testCoverageIssues(plan(["src/renderer/features/dashboard/DashboardLists.tsx", "src/renderer/router.tsx", "src/renderer/features/reports/AllBills.tsx"]), [test], TREE, ["tests"])).toEqual([]);
    expect(testCoverageIssues(plan(["src/renderer/**"]), [test], TREE, ["tests"])).toEqual([]);
  });
});

describe("scout line helpers", () => {
  it("parseLineRange", () => {
    expect(parseLineRange("218")).toEqual([218, 218]);
    expect(parseLineRange("210-230")).toEqual([210, 230]);
    expect(parseLineRange("L230..L210")).toEqual([210, 230]);
    expect(parseLineRange("top of file")).toBeUndefined();
    expect(parseLineRange(undefined)).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* scoutRepo + stages with a fake scout worker                         */
/* ------------------------------------------------------------------ */

let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
});

function scoutResult(task: WorkerTask, model: ModelRef, scout: ScoutPayload | undefined): WorkerResult {
  return {
    taskId: task.id,
    model: `${model.provider}/${model.id}`,
    status: scout ? "submitted" : "timeout",
    failure: scout ? "none" : "timeout",
    ...(scout ? { scout } : {}),
    changedFiles: [],
    scopeViolations: [],
    metrics: { turns: 4, toolCalls: 6, toolErrors: 0, guardBlocks: 0, tokensIn: 3000, tokensOut: 300, cacheRead: 0, costUsd: 0, wallMs: 5 },
    events: [],
  };
}

const FINDINGS: ScoutPayload = {
  summary: "slugify lives in src/slug.js and only replaces whitespace.",
  key_files: [
    { path: "src/slug.js", lines: "2", why: "slugify body: lower-cases and replaces whitespace, keeps punctuation" },
    { path: "src/renderer/Nope.tsx", lines: "10", why: "invented by the model" },
  ],
  facts: ["slugify is exported from src/slug.js"],
};

/** A scout worker that reports FINDINGS and (misbehaving) drops a stray file into the tree it explored. */
function scoutWorker(findings: ScoutPayload | null = FINDINGS): WorkerRunner & { tasks: WorkerTask[] } {
  const tasks: WorkerTask[] = [];
  const run = (async (task: WorkerTask, model: ModelRef) => {
    tasks.push(task);
    fs.writeFileSync(path.join(task.cwd, "stray-scout-output.txt"), "should be reverted");
    return scoutResult(task, model, findings ?? undefined);
  }) as unknown as WorkerRunner & { tasks: WorkerTask[] };
  run.tasks = tasks;
  return run;
}

async function setup(worker: WorkerRunner, transport?: Transport) {
  const f = await makeFixture({ worker, ...(transport ? { transport } : {}), config: { scout: { enabled: true } } });
  fx = f;
  const wo = f.newWorkOrder();
  f.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
  return { f, wo };
}

describe("scoutRepo", () => {
  it("runs a read-only scout, keeps only real paths, renders real lines, reverts strays, caches by key", async () => {
    const worker = scoutWorker();
    const { f, wo } = await setup(worker);
    const integ = ensureIntegration(f.deps, wo, f.repo);
    const req = { woId: wo.id, stage: "test_author" as const, cwd: integ.path, question: "where is slugify?", key: "k1" };

    const r = (await scoutRepo(f.deps, req))!;
    expect(worker.tasks).toHaveLength(1);
    expect(worker.tasks[0]).toMatchObject({ mode: "scout", filesWhitelist: [], protectedFiles: ["**"], exploreNudgeAt: 0 });

    expect(r.keyFiles.map((k) => k.path)).toEqual(["src/slug.js"]);
    expect(r.dropped).toEqual(["src/renderer/Nope.tsx"]);
    expect(r.text).toContain("### src/slug.js (lines 2)");
    expect(r.text).toMatch(/2\| {3}return s\.toLowerCase\(\)/);
    expect(r.text).toContain("slugify is exported from src/slug.js");
    expect(r.text).not.toContain("Nope.tsx");
    expect(fs.existsSync(path.join(integ.path, "stray-scout-output.txt"))).toBe(false);
    expect(f.store.getArtifact<ScoutReport>(wo.id, scoutArtifact("test_author"))!.body.key).toBe("k1");
    expect(f.store.listAttempts(wo.id, { taskId: "scout_test_author" })).toHaveLength(1);

    await scoutRepo(f.deps, req);
    expect(worker.tasks).toHaveLength(1); // same key: reused
    await scoutRepo(f.deps, { ...req, key: "k2" });
    expect(worker.tasks).toHaveLength(2); // new spec / tree: scouted again
  });

  it("a scout that finishes without findings and read nothing gives undefined (stage continues as before)", async () => {
    const { f, wo } = await setup(scoutWorker(null));
    const integ = ensureIntegration(f.deps, wo, f.repo);
    expect(await scoutRepo(f.deps, { woId: wo.id, stage: "plan", cwd: integ.path, question: "q", key: "k" })).toBeUndefined();
  });

  it("disabled => no worker call", async () => {
    const worker = scoutWorker();
    const { f, wo } = await setup(worker);
    f.deps.config.scout.enabled = false;
    expect(await scoutRepo(f.deps, { woId: wo.id, stage: "plan", cwd: f.clientPath, question: "q", key: "k" })).toBeUndefined();
    expect(worker.tasks).toHaveLength(0);
  });

  it("verifyKeyFiles accepts 'path:line' in the path field and de-duplicates", async () => {
    const worker = scoutWorker();
    const { f } = await setup(worker);
    const v = verifyKeyFiles(f.clientPath, [
      { path: "src/slug.js:2", why: "a" },
      { path: "./src/slug.js", why: "dup" },
      { path: "../outside.js", why: "escape" },
    ]);
    expect(v.keyFiles).toEqual([{ path: "src/slug.js", lines: "2", why: "a" }]);
    expect(v.dropped).toEqual(["../outside.js"]);
  });
});

describe("test author with the scout", () => {
  it("puts the verified findings (real lines) into the test author's prompt", async () => {
    const transport = scriptedTransport([{ role: "test_author", replies: [{ files: [{ path: "test/slug.acceptance.test.js", content: ACCEPTANCE_TEST }] }] }]);
    const worker = scoutWorker();
    const { f, wo } = await setup(worker, transport as Transport);
    const res = await testAuthorStage({ deps: f.deps, wo: f.store.getWorkOrder(wo.id)!, repo: f.repo } satisfies StageContext);
    expect(res.type).toBe("tests_authored");
    expect(worker.tasks[0]!.goal).toContain("AC-1: Given Hello, World!!");
    const user = transport.calls[0]!.messages.find((m) => m.role === "user")!.content;
    expect(user).toContain("## Scout findings");
    expect(user).toContain("### src/slug.js (lines 2)");
    expect(user).not.toContain("Nope.tsx");
    const sys = transport.calls[0]!.messages.find((m) => m.role === "system")!.content;
    expect(sys).toMatch(/Scout findings/);
  });
});
