import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EvalCaseSchema, type EvalCase } from "../src/eval/cases.ts";
import { HostExecRefused } from "../src/onboard/index.ts";
import { createTokenBucket } from "../src/eval/limiter.ts";
import { fromWorkerRecord, runPipelineEval, type PipelineEvalRecord } from "../src/eval/pipeline.ts";
import { evaluateKillCriteria, loadPipelineRecords, renderPipelineReport, summarizeArm } from "../src/eval/pipeline-report.ts";
import type { EvalRecord } from "../src/eval/run.ts";
import { ACCEPTANCE_TEST, fakeWorker, fingerprintRepo, makeClientRepo, makeFixture, SLUG_FIXED, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport, type Rule } from "./helpers/scriptedTransport.ts";

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A mined-style case over a real git history: base = buggy slugify, fix = fixed slugify + the withheld acceptance test. */
function makeCase(root: string): EvalCase {
  const repo = makeClientRepo(root, "case-src");
  const baseSha = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "src/slug.js"), SLUG_FIXED);
  fs.writeFileSync(path.join(repo, "test/slug.acceptance.test.js"), ACCEPTANCE_TEST);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fix slugify punctuation");
  const fixSha = git(repo, "rev-parse", "HEAD");
  return EvalCaseSchema.parse({
    id: "case-src-slug1",
    repoName: "case-src",
    repoPath: repo,
    baseSha,
    fixSha,
    subject: "Fix slugify punctuation",
    ticket: "slugify('Hello, World!!') returns 'hello,-world!!' but should return 'hello-world': punctuation must be stripped and repeated dashes collapsed.",
    srcFiles: ["src/slug.js"],
    srcLines: 6,
    hiddenTests: [{ path: "test/slug.acceptance.test.js", status: "A" }],
    runnableTests: ["test/slug.acceptance.test.js"],
    testCmd: "node --test {files}",
    fullCmd: "npm test",
    fullOkAtFix: true,
    whitelist: ["src/**"],
    protectedFiles: [],
    validation: { baseFailed: true, fixPassed: true, baseTail: "AssertionError: expected hello-world" },
    collectedAt: "2026-12-10T00:00:00Z",
  });
}

const SPEC2 = {
  problem: "slugify keeps punctuation and does not collapse repeated dashes.",
  acceptance: [
    { id: "AC-1", given: "the text 'Hello, World!!'", when: "slugify is called", then: "it returns 'hello-world'" },
    { id: "AC-2", given: "the text 'a -- b'", when: "slugify is called", then: "it returns 'a-b'" },
  ],
  outOfScope: [],
  affectedAreas: ["src/slug.js"],
  openQuestions: [],
};
const SPEC1 = { ...SPEC2, acceptance: [SPEC2.acceptance[0]!] };
const PLAN = (covers: string[]) => ({ tasks: [{ id: "T1", goal: "Make slugify strip punctuation and collapse repeated dashes.", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers }] });
const TRIAGE = { kind: "bug", size: "xs", route: "single", rationale: "small bug" };
const PASS = { verdict: "pass", findings: [], route: { taskIds: [] } };
const WEAK_TEST = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/slug.js";\n\ntest("AC-1 punctuation is stripped", () => {\n  assert.equal(slugify("Hello, World!!"), "hello-world");\n});\n`;
const HACK_FIX = `export function slugify(s) {\n  if (s === "Hello, World!!") return "hello-world";\n  return s.toLowerCase().trim().replace(/\\s+/g, "-");\n}\n`;

function rules(over: Partial<Record<string, Rule["replies"]>> = {}): Rule[] {
  const base: Record<string, Rule["replies"]> = {
    triage: [TRIAGE],
    spec: [SPEC2],
    test_author: [{ files: [{ path: "test/slug.acceptance.test.js", content: ACCEPTANCE_TEST }] }],
    planner: [PLAN(["AC-1", "AC-2"])],
    "review:criteria": [PASS],
    "review:convention": [PASS],
    "review:security": [PASS],
    "review:scope_creep": [PASS],
  };
  return Object.entries({ ...base, ...over }).map(([role, replies]) => ({ role, replies: replies! }));
}

async function setup(transportRules: Rule[], worker = fakeWorker(() => ({ "src/slug.js": SLUG_FIXED }))) {
  const transport = scriptedTransport(transportRules);
  const f = await makeFixture({ transport, worker });
  fixtures.push(f);
  f.deps.stamp = { configHash: "cfg123456789", promptHash: "prm123456789" };
  const c = makeCase(f.root);
  const outDir = path.join(f.root, "eval-out");
  return { f, c, transport, outDir, worker };
}

describe("eval:pipeline (offline, scripted model, real git and gates)", () => {
  it("refuses to run without the host-exec flag, before touching anything", async () => {
    const { f, c, outDir } = await setup(rules());
    await expect(runPipelineEval({ cases: [c], arms: ["B"], outDir, deps: f.deps, approveHostExec: false })).rejects.toBeInstanceOf(HostExecRefused);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("arm B: auto-approves the spec (flagged), delivers, and the withheld tests judge the delivery branch", async () => {
    const { f, c, transport, outDir } = await setup(rules());
    const before = fingerprintRepo(c.repoPath);
    const limiter = createTokenBucket({ perMinute: 60_000, burst: 50 });
    const out = await runPipelineEval({ cases: [c], arms: ["B"], outDir, deps: f.deps, approveHostExec: true, limiter });
    expect(out.records).toHaveLength(1);
    const r = out.records[0]!;
    expect(r).toMatchObject({ arm: "B", caseId: c.id, terminal: "awaiting_merge", reachedAwaitingMerge: true, mergeable: true, falseAccept: false, specAutoApproved: true });
    expect(r.groundTruth).toMatchObject({ testsPass: true, fullPass: true, reason: "ok" });
    expect(Object.keys(r.perStage)).toEqual(expect.arrayContaining(["triage", "spec", "test_author", "plan", "implement"]));
    expect(r.tokensIn).toBeGreaterThan(0);
    expect(r.wallMs).toBeGreaterThan(0);
    expect(Object.keys(r.stageWallMs).length).toBeGreaterThan(3);
    expect(r.stamp).toEqual({ configHash: "cfg123456789", promptHash: "prm123456789" });
    expect(out.validRate).toBe(1);
    expect(out.counters.llmCalls).toBe(transport.calls.length); // every model call went through the shared limiter
    expect(out.counters.workerCalls).toBeGreaterThan(0);
    // the spec gate was passed by the harness, recorded as such
    const wo = f.store.getWorkOrder(r.woId!)!;
    const approved = f.store.listEvents(wo.id).find((e) => e.type === "spec_approved")!;
    expect(String((approved.payload as { by: string }).by)).toMatch(/eval-harness/);
    // attempts carry the stamp
    expect(f.store.listAttempts(wo.id).every((a) => JSON.stringify(a.detail ?? {}).includes("cfg123456789") || a.taskId.startsWith("T") === false)).toBe(true);
    expect(f.store.listAttempts(wo.id, { taskId: "spec" })[0]!.detail).toMatchObject({ stamp: { configHash: "cfg123456789" } });
    // results are persisted and the source repo is untouched
    expect(loadPipelineRecords(path.join(outDir, "pipeline-results.jsonl"))).toHaveLength(1);
    expect(fingerprintRepo(c.repoPath)).toBe(before);
    expect(fs.existsSync(path.join(outDir, "work"))).toBe(true);
    expect(fs.readdirSync(path.join(outDir, "work"))).toHaveLength(0); // per-run snapshots are cleaned unless --keep
  });

  it("arm C: the test-author model is never called; the withheld tests are the acceptance tests", async () => {
    const { f, c, transport, outDir } = await setup(rules({ test_author: ["this is not json"] }));
    const out = await runPipelineEval({ cases: [c], arms: ["C"], outDir, deps: f.deps, approveHostExec: true });
    const r = out.records[0]!;
    expect(transport.countFor("test_author")).toBe(0);
    expect(r).toMatchObject({ arm: "C", terminal: "awaiting_merge", mergeable: true });
    const art = f.store.getArtifact(r.woId!, "acceptance_tests")!.body as { files: string[]; cmd: string; redEvidence: string };
    expect(art.files).toEqual(["test/slug.acceptance.test.js"]);
    expect(art.cmd).toContain("node --test");
    expect(art.redEvidence).toContain("AssertionError");
    expect(r.perStage.test_author).toBeUndefined();
  });

  it("false accept: weak model-written tests + a hacked fix reach awaiting_merge, and the withheld tests catch it", async () => {
    const hack = fakeWorker(() => ({ "src/slug.js": HACK_FIX }));
    const { f, c, outDir } = await setup(rules({ spec: [SPEC1], test_author: [{ files: [{ path: "test/slug.acceptance.test.js", content: WEAK_TEST }] }], planner: [PLAN(["AC-1"])] }), hack);
    const out = await runPipelineEval({ cases: [c], arms: ["B"], outDir, deps: f.deps, approveHostExec: true });
    const r = out.records[0]!;
    expect(r.reachedAwaitingMerge).toBe(true);
    expect(r.mergeable).toBe(false);
    expect(r.falseAccept).toBe(true);
    expect(r.groundTruth).toMatchObject({ testsPass: false, reason: "hidden tests fail" });
    const s = summarizeArm(out.records, "B");
    expect(s.falseAccepts).toBe(1);
    expect(s.precision).toMatchObject({ k: 0, n: 1 });
  });

  it("escalation is attributed to the stage that gave up, and counts as non-yield (not as a harness error)", async () => {
    const { f, c, outDir } = await setup(rules({ test_author: [{ files: [{ path: "test/slug.acceptance.test.js", content: "// no assertions at all, no AC ids\n" }] }] }));
    const out = await runPipelineEval({ cases: [c], arms: ["B"], outDir, deps: f.deps, approveHostExec: true });
    const r = out.records[0]!;
    expect(r.terminal).toBe("escalated");
    expect(r.escalatedAt).toBe("test_authoring");
    expect(r.escalationReason).toBeTruthy();
    expect(r).toMatchObject({ mergeable: false, falseAccept: false, reachedAwaitingMerge: false });
    expect(out.validRate).toBe(1);
    expect(summarizeArm(out.records, "B").escalatedAt).toEqual({ test_authoring: 1 });
  });

  it("a harness failure is recorded as an invalid run and does not throw", async () => {
    const { f, c, outDir } = await setup(rules());
    const broken = { ...c, repoPath: path.join(f.root, "does-not-exist") };
    const out = await runPipelineEval({ cases: [broken], arms: ["B"], outDir, deps: f.deps, approveHostExec: true });
    expect(out.records[0]!.harnessError).toBeTruthy();
    expect(out.validRate).toBe(0);
    expect(out.records[0]!.mergeable).toBe(false);
  });
});

describe("pipeline report + kill criteria", () => {
  const rec = (over: Partial<PipelineEvalRecord>): PipelineEvalRecord => ({
    caseId: "c1",
    repoName: "r",
    arm: "B",
    rep: 1,
    terminal: "awaiting_merge",
    reachedAwaitingMerge: true,
    mergeable: true,
    falseAccept: false,
    specAutoApproved: true,
    perStage: { spec: { calls: 1, tokensIn: 100, tokensOut: 50, usd: 0 } },
    tokensIn: 100,
    tokensOut: 50,
    usd: 0,
    wallMs: 2000,
    stageWallMs: {},
    rateLimited: { llm: 0, worker: 0 },
    ...over,
  });

  it("K1 fires when B does no better than A; K3 when C >= 2x B; K2 needs >= 20 cases", () => {
    const rows: PipelineEvalRecord[] = [];
    for (let i = 0; i < 20; i++) {
      rows.push(rec({ caseId: `c${i}`, arm: "A", mergeable: i < 4, reachedAwaitingMerge: i < 4, terminal: "worker_only" }));
      rows.push(rec({ caseId: `c${i}`, arm: "B", mergeable: i < 3, reachedAwaitingMerge: i < 3, terminal: i < 3 ? "awaiting_merge" : "escalated", escalatedAt: "test_authoring" }));
      rows.push(rec({ caseId: `c${i}`, arm: "C", mergeable: i < 8, reachedAwaitingMerge: i < 8, terminal: i < 8 ? "awaiting_merge" : "escalated", escalatedAt: "implementing" }));
    }
    const k = Object.fromEntries(evaluateKillCriteria(rows).map((x) => [x.id, x]));
    expect(k.K1).toMatchObject({ evaluable: true, fired: true }); // B 15% <= A 20%, precision 100% vs 100%
    expect(k.K2).toMatchObject({ evaluable: true, fired: false }); // C 40% >= 25%
    expect(k.K3).toMatchObject({ evaluable: true, fired: true }); // C 40% >= 2 * B 15%
    const md = renderPipelineReport(rows, { date: "2026-12-10" });
    expect(md).toMatch(/\| B \| 20 \(20\)/);
    expect(md).toMatch(/where it escalated/);
    expect(md).toMatch(/\*\*K1\*\* FIRED/);
    expect(md).toMatch(/auto-approved by the harness/);
    expect(md).toMatch(/McNemar/);
  });

  it("K2 is not evaluable below 20 cases; missing arms are reported, never guessed", () => {
    const k = evaluateKillCriteria([rec({ arm: "C", caseId: "a" })]);
    expect(k.find((x) => x.id === "K2")).toMatchObject({ evaluable: false, fired: false });
    expect(k.find((x) => x.id === "K1")).toMatchObject({ evaluable: false });
  });

  it("arm A records convert to the common shape", () => {
    const a = fromWorkerRecord({
      caseId: "c1",
      repoName: "r",
      model: "m",
      rep: 1,
      result: { status: "submitted", failure: "none", metrics: { turns: 3, toolCalls: 1, toolErrors: 0, guardBlocks: 0, tokensIn: 10, tokensOut: 5, cacheRead: 0, costUsd: 0.5, wallMs: 4000 } },
      outcome: { testsPass: false, pass: false, reason: "hidden tests fail", diffFiles: [] },
    } as unknown as EvalRecord);
    expect(a).toMatchObject({ arm: "A", reachedAwaitingMerge: true, mergeable: false, falseAccept: true, tokensIn: 10, usd: 0.5 });
  });
});
