import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { implementStage } from "../src/pipeline/implement.ts";
import { ensureIntegration, type Integration } from "../src/pipeline/common.ts";
import { acceptanceCmd } from "../src/pipeline/gatedefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type ImplementationLedger, type PipelineDeps, type StageResult, type WorkerRunner } from "../src/pipeline/types.ts";
import type { EventType, GateResult, Plan, RepoConfig, WorkOrder } from "../src/schemas/index.ts";
import { commitAll, headSha, listWorktrees } from "../src/vcs/index.ts";
import { tryGit } from "../src/vcs/util.ts";
import type { WorkerResult, WorkerTask } from "../src/worker/types.ts";
import { ACCEPTANCE_TEST, fakeWorker, fingerprintRepo, makeFixture, SLUG_FIXED, type Fixture } from "./helpers/pipelineFixture.ts";

// context.ts is owned by another module; its output is irrelevant to this stage's control flow.
vi.mock("../src/pipeline/context.ts", () => ({
  buildContextPack: vi.fn(() => ({ text: "CTX-PACK", files: [], truncated: false, sections: [] })),
}));
import { buildContextPack } from "../src/pipeline/context.ts";

// One fixture (client repo + onboarding + store) for the whole file: every test gets its own work order, so branches/worktrees never collide.
let shared: Fixture;
beforeAll(async () => {
  shared = await makeFixture({ llm: noLlm });
});
afterAll(() => shared.cleanup());
afterEach(() => {
  vi.mocked(buildContextPack).mockClear();
});

const noLlm = { completeJson: async () => { throw new Error("no model in implement tests"); } } as unknown as PipelineDeps["llm"];
const SLUG_BROKEN = `export function slugify(s {\n  return s;\n}\n`;
const T1 = { id: "T1", goal: "Make slugify strip punctuation and collapse repeated dashes.", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers: ["AC-1", "AC-2"] };
const T2 = { id: "T2", goal: "Add an identity helper to util.", filesWhitelist: ["src/util.js"], deps: ["T1"], checks: [], covers: [] };
const TEST_FILE = "test/slug.test.js";

interface Setup {
  fx: Fixture;
  wo: WorkOrder;
  deps: PipelineDeps;
  repo: RepoConfig;
  integ: Integration;
  acceptance: AcceptanceTestsArtifact;
  run: () => Promise<StageResult>;
}

async function setup(worker: WorkerRunner, opts: { tasks?: Plan["tasks"]; repoPatch?: Partial<RepoConfig["commands"]>; noPlan?: boolean } = {}): Promise<Setup> {
  const fx = shared;
  const wo = fx.newWorkOrder();
  const repo: RepoConfig = opts.repoPatch ? { ...fx.repo, commands: { ...fx.repo.commands, ...opts.repoPatch } } : fx.repo;
  // preconditions by hand: pinned base, acceptance tests committed on the integration branch, artifacts
  const integ = ensureIntegration(fx.deps, wo, repo);
  fs.mkdirSync(path.join(integ.path, "test"), { recursive: true });
  fs.writeFileSync(path.join(integ.path, TEST_FILE), ACCEPTANCE_TEST);
  const commitSha = commitAll(integ.path, "factory: acceptance tests")!;
  const cmd = acceptanceCmd(repo, [TEST_FILE])!;
  const acceptance: AcceptanceTestsArtifact = { files: [TEST_FILE], cmd, specVersion: 1, commitSha, redEvidence: "red on base" };
  fx.store.putArtifact(wo.id, ARTIFACT.acceptanceTests, acceptance);
  if (!opts.noPlan) fx.store.putArtifact(wo.id, ARTIFACT.plan, { tasks: opts.tasks ?? [T1] });
  const deps: PipelineDeps = { ...fx.deps, worker };
  return { fx, wo, deps, repo, integ, acceptance, run: () => implementStage({ deps, wo: fx.store.getWorkOrder(wo.id)!, repo }) };
}

const ledgerOf = (s: Setup) => s.fx.store.getArtifact<ImplementationLedger & { handledEventSeq?: number }>(s.wo.id, ARTIFACT.ledger)?.body;
const readInteg = (s: Setup, rel: string) => fs.readFileSync(path.join(s.integ.path, rel), "utf8");
const attempts = (s: Setup, taskId?: string) => s.fx.store.listAttempts(s.wo.id, taskId ? { taskId } : {}).filter((a) => /^u\d+r\d+c\d+$/.test(a.candidateId));
function branches(s: Setup): string[] {
  return tryGit(s.integ.cache, ["for-each-ref", "--format=%(refname:short)", `refs/heads/factory/${s.wo.id}/`]).stdout.split("\n").filter(Boolean);
}
const kOf = (model: { id: string }) => (model.id === "coder-a" ? 0 : 1);

/** Walk a work order to `implementing` through the real state machine, then fire `failure` back into it. */
function toRework(s: Setup, failure: { type: EventType; payload: Record<string, unknown> }): number {
  const st = s.fx.store;
  const id = s.wo.id;
  st.applyTransition(id, "started", {});
  st.applyTransition(id, "triage_completed", { kind: "bug", size: "s", route: "single" });
  st.applyTransition(id, "spec_drafted", { specVersion: 1 });
  st.applyTransition(id, "spec_approved", { by: "t", specVersion: 1 }, { actor: "human" });
  st.applyTransition(id, "tests_authored", { testFiles: [TEST_FILE] });
  st.applyTransition(id, "exploration_completed", { skipped: true });
  st.applyTransition(id, "plan_validated", { taskCount: 1 });
  st.applyTransition(id, "implementation_completed", { tasks: 1 });
  if (failure.type === "review_rework") st.applyTransition(id, "integration_passed", {});
  const r = st.applyTransition(id, failure.type, failure.payload);
  expect(r.wo.state).toBe("implementing");
  return r.event.seq;
}

describe("implementStage", () => {
  it("happy path: single task, best-of-2, winner fast-forwarded into the integration branch", async () => {
    const worker = fakeWorker(() => ({ "src/slug.js": SLUG_FIXED }));
    const s = await setup(worker);
    const client = fingerprintRepo(s.fx.clientPath);
    const headBefore = headSha(s.integ.path);

    const r = await s.run();
    expect(r).toEqual({ type: "implementation_completed", payload: { tasks: 1 } });

    expect(readInteg(s, "src/slug.js")).toBe(SLUG_FIXED);
    expect(readInteg(s, TEST_FILE)).toBe(ACCEPTANCE_TEST);
    expect(tryGit(s.integ.path, ["merge-base", "--is-ancestor", headBefore, "HEAD"]).code).toBe(0);
    // acceptance tests really pass on the integration branch
    expect(s.deps.shell(s.acceptance.cmd, s.integ.path, 60_000)).toMatchObject({ code: 0 });

    const ledger = ledgerOf(s)!;
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ taskId: "T1", candidateId: "u0r0c0", model: "fake/coder-a", rounds: 0, mergedSha: headSha(s.integ.path), branch: `factory/${s.wo.id}/T1/u0r0c0` });

    const at = attempts(s, "T1");
    expect(at.map((a) => [a.candidateId, a.status, a.model])).toEqual([
      ["u0r0c0", "selected", "fake/coder-a"],
      ["u0r0c1", "discarded", "fake/coder-b"],
    ]);
    for (const a of at) expect(a).toMatchObject({ tokensIn: 1000, tokensOut: 200, usd: 0.001 });
    const d = at[0]!.detail as { gates: Array<{ name: string; status: string }>; changedFiles: string[]; workerStatus: string; round: number };
    expect(d.changedFiles).toEqual(["src/slug.js"]);
    expect(d.workerStatus).toBe("submitted");
    expect(d.round).toBe(0);
    expect(d.gates.map((g) => [g.name, g.status])).toEqual(expect.arrayContaining([["scope", "pass"], ["diff_size", "pass"], ["acceptance", "pass"]]));

    // winner branch kept for audit, loser branch + all candidate worktrees gone
    expect(branches(s).filter((b) => b.includes("/T1/"))).toEqual([`factory/${s.wo.id}/T1/u0r0c0`]);
    expect(fs.existsSync(path.join(s.deps.paths.workRoot, s.wo.id, "T1", "u0r0c0"))).toBe(false);
    expect(fs.existsSync(path.join(s.deps.paths.workRoot, s.wo.id, "T1", "u0r0c1"))).toBe(false);
    expect(listWorktrees(s.integ.cache).filter((w) => w.branch?.includes("/T1/"))).toHaveLength(0);

    // worker task contract
    const t = worker.calls[0]!.task;
    expect(t.id).toBe("T1");
    expect(t.filesWhitelist).toEqual(["src/slug.js"]);
    expect(t.protectedFiles).toEqual(expect.arrayContaining([TEST_FILE, ".github/workflows/**"]));
    expect(t.budget).toEqual({ maxTurns: 40, maxTokens: 600_000, timeoutMs: 15 * 60_000 });
    expect(t.goal).toBe(T1.goal);
    expect(t.contextPack).toBe("CTX-PACK");
    expect(vi.mocked(buildContextPack).mock.calls[0]![0]).toMatchObject({ pinnedFiles: ["src/slug.js"], source: { kind: "dir" }, query: T1.goal });
    expect(worker.calls.map((c) => c.model.id)).toEqual(["coder-a", "coder-b"]);

    // client repo untouched
    expect(fingerprintRepo(s.fx.clientPath)).toBe(client);
  });

  it("best-of-N: candidate 0 breaks the code, candidate 1 fixes it -> the good one wins", async () => {
    const s = await setup(fakeWorker((_t, m) => ({ "src/slug.js": kOf(m) === 0 ? SLUG_BROKEN : SLUG_FIXED })));
    expect((await s.run()).type).toBe("implementation_completed");
    expect(readInteg(s, "src/slug.js")).toBe(SLUG_FIXED);
    expect(ledgerOf(s)!.entries[0]).toMatchObject({ candidateId: "u0r0c1", model: "fake/coder-b" });
    expect(attempts(s).map((a) => [a.candidateId, a.status])).toEqual([["u0r0c0", "discarded"], ["u0r0c1", "selected"]]);
  });

  it.each([
    ["a non-whitelisted file", "src/util.js", "export const clamp = () => 0;\n"],
    ["the locked acceptance test", TEST_FILE, "// weakened\nimport test from 'node:test';\ntest('x', () => {});\n"],
  ])("scope violation (%s) disqualifies a candidate even when it fixes the bug; the clean one wins", async (_n, file, content) => {
    const s = await setup(fakeWorker((_t, m) => (kOf(m) === 0 ? { "src/slug.js": SLUG_FIXED, [file]: content } : { "src/slug.js": SLUG_FIXED })));
    const r = await s.run();
    expect(r.type).toBe("implementation_completed");
    expect(ledgerOf(s)!.entries[0]).toMatchObject({ candidateId: "u0r0c1", model: "fake/coder-b" });
    const at = attempts(s);
    expect(at.map((a) => [a.candidateId, a.status])).toEqual([["u0r0c0", "failed"], ["u0r0c1", "selected"]]);
    const scope = (at[0]!.detail as { gates: Array<{ name: string; status: string; detail?: string }> }).gates.find((g) => g.name === "scope")!;
    expect(scope.status).toBe("fail");
    expect(scope.detail).toContain(file);
    expect(readInteg(s, TEST_FILE)).toBe(ACCEPTANCE_TEST); // the locked test was never changed on the integration branch
  });

  it("all candidates fail: gate output is fed back in round 1, then implementation_failed after K rounds, nothing merged", async () => {
    const worker = fakeWorker(() => ({ "src/slug.js": SLUG_BROKEN }));
    const s = await setup(worker, { repoPatch: { build: { cmd: "node --check src/slug.js", timeoutMs: 60_000, baseline: "pass" } } });
    const head = headSha(s.integ.path);

    const r = await s.run();
    expect(r.type).toBe("implementation_failed");
    expect(r.payload.taskId).toBe("T1");
    expect(String(r.payload.reason)).toMatch(/required gate "build" fail/);
    expect(String(r.payload.reason)).toMatch(/round 0/);
    expect(String(r.payload.reason)).toMatch(/round 1/);

    // N=2, K=1 => 2 rounds x 2 candidates
    expect(worker.calls).toHaveLength(4);
    const round0 = worker.calls.slice(0, 2).map((c) => c.task.goal);
    const round1 = worker.calls.slice(2).map((c) => c.task.goal);
    for (const g of round0) expect(g).toBe(T1.goal);
    for (const g of round1) {
      expect(g).toContain(T1.goal);
      expect(g).toContain('gate "build"');
      expect(g).toMatch(/SyntaxError/); // the real output of `node --check`
    }

    expect(headSha(s.integ.path)).toBe(head);
    expect(ledgerOf(s)).toBeUndefined();
    expect(attempts(s).map((a) => a.status)).toEqual(["failed", "failed", "failed", "failed"]);
    expect(attempts(s).map((a) => (a.detail as { round: number }).round)).toEqual([0, 0, 1, 1]);
    // only the best failed attempt's branch is kept, so a resume can continue from it
    const carry = s.fx.store.getArtifact<Record<string, { branch?: string; changed: string[] }>>(s.wo.id, "implement_carry")!.body.T1!;
    expect(branches(s).filter((b) => b.includes("/T1/"))).toEqual([carry.branch]);
    expect(carry.changed).toEqual(["src/slug.js"]);
    expect(fs.existsSync(path.join(s.deps.paths.workRoot, s.wo.id, "T1", "u0r1c0"))).toBe(false);
  });

  it("multi-task plan: the second task starts from the integration HEAD and sees the first task's change", async () => {
    const seen: string[] = [];
    const worker = fakeWorker((task) => {
      if (task.id === "T1") return { "src/slug.js": SLUG_FIXED };
      seen.push(fs.readFileSync(path.join(task.cwd, "src/slug.js"), "utf8"));
      return { "src/util.js": `export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);\nexport const id = (x) => x;\n` };
    });
    const s = await setup(worker, { tasks: [T2, T1] }); // listed out of order: planOrder must put T1 first
    expect((await s.run()).payload).toEqual({ tasks: 2 });
    expect(worker.calls.map((c) => c.task.id)).toEqual(["T1", "T1", "T2", "T2"]);
    expect(seen).toEqual([SLUG_FIXED, SLUG_FIXED]);
    expect(readInteg(s, "src/util.js")).toContain("export const id");
    expect(readInteg(s, "src/slug.js")).toBe(SLUG_FIXED);
    const [e1, e2] = ledgerOf(s)!.entries;
    expect([e1!.taskId, e2!.taskId]).toEqual(["T1", "T2"]);
    expect(tryGit(s.integ.path, ["merge-base", "--is-ancestor", e1!.mergedSha, e2!.mergedSha]).code).toBe(0);
    expect(e2!.mergedSha).toBe(headSha(s.integ.path));
  });

  it("crash/resume: a rerun skips tasks already in the ledger and never reuses candidate ids", async () => {
    let t2Broken = true;
    const worker = fakeWorker((task) => {
      if (task.id === "T2" && t2Broken) throw new Error("worker process died");
      return task.id === "T1" ? { "src/slug.js": SLUG_FIXED } : { "src/util.js": `export const id = (x) => x;\n` };
    });
    const s = await setup(worker, { tasks: [T1, T2] });

    const r1 = await s.run();
    expect(r1.type).toBe("implementation_failed");
    expect(r1.payload.taskId).toBe("T2");
    expect(String(r1.payload.reason)).toMatch(/worker threw: worker process died/);
    expect(ledgerOf(s)!.entries.map((e) => e.taskId)).toEqual(["T1"]);
    const t1Entry = ledgerOf(s)!.entries[0]!;
    const callsAfterRun1 = worker.calls.length;
    expect(callsAfterRun1).toBe(2 + 4);
    expect(attempts(s, "T2").map((a) => [a.candidateId, a.status])).toEqual([["u0r0c0", "error"], ["u0r0c1", "error"], ["u0r1c0", "error"], ["u0r1c1", "error"]]);

    t2Broken = false;
    const r2 = await s.run();
    expect(r2).toEqual({ type: "implementation_completed", payload: { tasks: 2 } });
    const newCalls = worker.calls.slice(callsAfterRun1);
    expect(newCalls.length).toBe(2);
    expect(newCalls.every((c) => c.task.id === "T2")).toBe(true); // T1 was NOT re-run
    expect(ledgerOf(s)!.entries.map((e) => e.taskId)).toEqual(["T1", "T2"]);
    expect(ledgerOf(s)!.entries[0]).toEqual(t1Entry);
    expect(ledgerOf(s)!.entries[1]!.candidateId).toBe("u1r0c0"); // run counter bumped from the stored attempts
    expect(readInteg(s, "src/util.js")).toContain("export const id");

    // a third run is a no-op
    expect((await s.run()).type).toBe("implementation_completed");
    expect(worker.calls.length).toBe(callsAfterRun1 + 2);
  });

  it("a ledger entry whose merge is not on the integration branch is redone", async () => {
    const worker = fakeWorker(() => ({ "src/slug.js": SLUG_FIXED }));
    const s = await setup(worker);
    expect((await s.run()).type).toBe("implementation_completed");
    expect(worker.calls.length).toBe(2);
    // integration branch is reset (as if the integration worktree was rebuilt): the entry is stale
    tryGit(s.integ.path, ["reset", "-q", "--hard", s.acceptance.commitSha]);
    expect((await s.run()).type).toBe("implementation_completed");
    expect(worker.calls.length).toBe(4);
    expect(readInteg(s, "src/slug.js")).toBe(SLUG_FIXED);
    expect(ledgerOf(s)!.entries).toHaveLength(1);
    expect(ledgerOf(s)!.entries[0]!.candidateId).toBe("u1r0c0");
  });

  it("review_rework naming one task: fix-up of exactly that task on top of the integration HEAD", async () => {
    const goals: string[] = [];
    const cwdSlug: string[] = [];
    let phase: "first" | "fix" = "first";
    const worker = fakeWorker((task) => {
      goals.push(task.goal);
      cwdSlug.push(fs.readFileSync(path.join(task.cwd, "src/slug.js"), "utf8"));
      if (task.id === "T2") return { "src/util.js": `export const id = (x) => x;\n` };
      return { "src/slug.js": phase === "first" ? SLUG_FIXED : `${SLUG_FIXED}// handles empty input\n` };
    });
    const s = await setup(worker, { tasks: [T1, T2] });
    expect((await s.run()).type).toBe("implementation_completed");
    const firstSha = ledgerOf(s)!.entries.find((e) => e.taskId === "T1")!.mergedSha;
    const calls1 = worker.calls.length;
    expect(ledgerOf(s)!.handledEventSeq).toBeUndefined();

    const seq = toRework(s, { type: "review_rework", payload: { findings: ["slugify('') must return an empty string", "add a comment"], taskIds: ["T1"] } });
    phase = "fix";
    const r = await s.run();
    expect(r).toEqual({ type: "implementation_completed", payload: { tasks: 2 } });

    const fixCalls = worker.calls.slice(calls1);
    expect(fixCalls.map((c) => c.task.id)).toEqual(["T1", "T1"]); // only T1, T2 untouched
    expect(fixCalls[0]!.task.filesWhitelist).toEqual(["src/slug.js"]);
    const g = goals[calls1]!;
    expect(g).toContain(T1.goal);
    expect(g).toContain("Fix these problems");
    expect(g).toContain("slugify('') must return an empty string");
    expect(cwdSlug[calls1]).toBe(SLUG_FIXED); // fix-up works on top of the merged code
    expect(readInteg(s, "src/slug.js")).toContain("// handles empty input");

    const ledger = ledgerOf(s)!;
    expect(ledger.handledEventSeq).toBe(seq);
    expect(ledger.entries.map((e) => e.taskId).sort()).toEqual(["T1", "T2"]);
    const t1 = ledger.entries.find((e) => e.taskId === "T1")!;
    expect(t1.mergedSha).not.toBe(firstSha);
    expect(t1.candidateId).toBe("u1r0c0");
    expect(t1.mergedSha).toBe(headSha(s.integ.path));

    // handled: a further run does nothing
    const before = worker.calls.length;
    expect((await s.run()).type).toBe("implementation_completed");
    expect(worker.calls.length).toBe(before);
  });

  it("integration_failed: synthetic fix-up over the union of whitelists with the failing gate output", async () => {
    const worker = fakeWorker((task) => (task.id === "T1" ? { "src/slug.js": SLUG_FIXED } : task.id === "T2" ? { "src/util.js": `export const id = (x) => x;\n` } : { "src/util.js": `export const id = (x) => x;\n// fixed\n` }));
    const s = await setup(worker, { tasks: [T1, T2] });
    expect((await s.run()).type).toBe("implementation_completed");
    const calls1 = worker.calls.length;

    const gates: GateResult[] = [{ name: "test", status: "fail", required: true, durationMs: 1, exitCode: 1, outputTail: "FAILING: util.id is not exported twice", detail: "exit code 1" }];
    s.fx.store.putArtifact(s.wo.id, ARTIFACT.integration, { branch: s.integ.branch, worktree: s.integ.path, baseSha: s.integ.baseSha, headSha: headSha(s.integ.path), coderModels: [], gates, passed: false });
    const seq = toRework(s, { type: "integration_failed", payload: { failedGates: ["test"] } });

    expect((await s.run()).type).toBe("implementation_completed");
    const fixCalls = worker.calls.slice(calls1);
    expect(fixCalls.length).toBe(2);
    const t = fixCalls[0]!.task;
    expect(t.id).toBe(`F${seq}`);
    expect(t.filesWhitelist.sort()).toEqual(["src/slug.js", "src/util.js"]);
    expect(t.goal).toContain(T1.goal);
    expect(t.goal).toContain(T2.goal);
    expect(t.goal).toContain("Fix these problems");
    expect(t.goal).toContain("FAILING: util.id is not exported twice");
    expect(t.goal).toContain("test");
    expect(ledgerOf(s)!.handledEventSeq).toBe(seq);
    expect(ledgerOf(s)!.entries.map((e) => e.taskId).sort()).toEqual(["F" + seq, "T1", "T2"]);
    expect(readInteg(s, "src/util.js")).toContain("// fixed");
  });

  it("a worker that throws or returns no_submit is a failed candidate, never an exception", async () => {
    const noSubmit = (async (task: WorkerTask, model: { provider: string; id: string }): Promise<WorkerResult> => {
      // the no-submit worker even wrote the right fix: it must still be disqualified
      fs.writeFileSync(path.join(task.cwd, "src/slug.js"), SLUG_FIXED);
      return { taskId: task.id, model: `${model.provider}/${model.id}`, status: "no_submit", failure: "contract_no_submit", changedFiles: ["src/slug.js"], scopeViolations: [], metrics: { turns: 5, toolCalls: 5, toolErrors: 0, guardBlocks: 0, tokensIn: 500, tokensOut: 50, cacheRead: 0, costUsd: 0.0005, wallMs: 1 }, events: [] };
    }) as WorkerRunner;
    const good = fakeWorker(() => ({ "src/slug.js": SLUG_FIXED }));
    const mixed = (async (task, model, o) => (model.id === "coder-a" ? noSubmit(task, model, o) : good(task, model, o))) as WorkerRunner;

    // a: candidate 0 returns no_submit (with the right fix on disk), candidate 1 is good -> candidate 1 wins
    const s = await setup(mixed);
    expect((await s.run()).type).toBe("implementation_completed");
    const at = attempts(s);
    expect(at.map((a) => [a.candidateId, a.status])).toEqual([["u0r0c0", "failed"], ["u0r0c1", "selected"]]);
    expect(JSON.stringify(at[0]!.detail)).toMatch(/no_submit/);
    expect(at[0]).toMatchObject({ tokensIn: 500, tokensOut: 50 });

    // b: everything throws -> implementation_failed with the reason, attempts recorded as error
    const thrower = (async () => { throw new Error("provider exploded"); }) as unknown as WorkerRunner;
    const s2 = await setup(thrower);
    const r = await s2.run();
    expect(r.type).toBe("implementation_failed");
    expect(String(r.payload.reason)).toMatch(/worker threw: provider exploded/);
    expect(attempts(s2).map((a) => a.status)).toEqual(["error", "error", "error", "error"]);

    // c: a worker that changes nothing
    const s3 = await setup(fakeWorker(() => null));
    const r3 = await s3.run();
    expect(r3.type).toBe("implementation_failed");
    expect(String(r3.payload.reason)).toMatch(/no changes/);
  });

  it("worker-reported scope violations disqualify even when the files on disk are fine", async () => {
    const base = fakeWorker(() => ({ "src/slug.js": SLUG_FIXED }));
    const dirty = (async (t, m, o) => {
      const r = await base(t, m, o);
      return m.id === "coder-a" ? { ...r, scopeViolations: ["package.json"] } : r;
    }) as WorkerRunner;
    const s = await setup(dirty);
    expect((await s.run()).type).toBe("implementation_completed");
    expect(ledgerOf(s)!.entries[0]!.candidateId).toBe("u0r0c1");
    expect(attempts(s)[0]!.status).toBe("failed");
  });

  it("a failed round's changes are kept: the next round continues from them instead of starting over", async () => {
    const STEP1 = "// step 1 done\n";
    const startedWith: string[] = [];
    const worker = fakeWorker((task) => {
      const cur = fs.readFileSync(path.join(task.cwd, "src/slug.js"), "utf8");
      startedWith.push(cur);
      // first visit: half the job (still broken); a visit that finds step 1 finishes it
      return { "src/slug.js": cur.startsWith(STEP1) ? SLUG_FIXED : STEP1 + SLUG_BROKEN };
    });
    const s = await setup(worker, { repoPatch: { build: { cmd: "node --check src/slug.js", timeoutMs: 60_000, baseline: "pass" } } });
    const r = await s.run();
    expect(r.type).toBe("implementation_completed");
    expect(readInteg(s, "src/slug.js")).toBe(SLUG_FIXED);
    // round 0: both candidates start from the integration head; round 1 starts from round 0's work
    expect(startedWith[0]!.startsWith(STEP1)).toBe(false);
    expect(startedWith[2]!.startsWith(STEP1)).toBe(true);
    expect(worker.calls[2]!.task.goal).toContain("KEPT");
    expect(worker.calls[2]!.task.goal).toContain("src/slug.js");
    // carry state is cleared and its branch removed once the task succeeds
    expect(s.fx.store.getArtifact<Record<string, unknown>>(s.wo.id, "implement_carry")!.body.T1).toBeUndefined();
    expect(branches(s).filter((b) => b.includes("/T1/"))).toEqual([ledgerOf(s)!.entries[0]!.branch]);
  });

  it("after implementation_failed, the next run (resume) continues from the kept work and feedback", async () => {
    const STEP1 = "// step 1 done\n";
    let allowFinish = false;
    const worker = fakeWorker((task) => {
      const cur = fs.readFileSync(path.join(task.cwd, "src/slug.js"), "utf8");
      return { "src/slug.js": allowFinish && cur.startsWith(STEP1) ? SLUG_FIXED : STEP1 + SLUG_BROKEN };
    });
    const s = await setup(worker, { repoPatch: { build: { cmd: "node --check src/slug.js", timeoutMs: 60_000, baseline: "pass" } } });
    expect((await s.run()).type).toBe("implementation_failed");
    const callsBefore = worker.calls.length;

    allowFinish = true; // e.g. the human resumed after fixing the provider
    const r = await s.run();
    expect(r.type).toBe("implementation_completed");
    expect(readInteg(s, "src/slug.js")).toBe(SLUG_FIXED);
    const first = worker.calls[callsBefore]!.task;
    expect(first.goal).toContain("KEPT");
    expect(first.goal).toContain('gate "build"'); // the old feedback came along
  });

  it("missing preconditions escalate with a reason instead of throwing", async () => {
    const s = await setup(fakeWorker(() => null), { noPlan: true });
    const r = await s.run();
    expect(r.type).toBe("escalate");
    expect(String(r.payload.reason)).toMatch(/no plan/);

    const wo2 = shared.newWorkOrder();
    shared.store.putArtifact(wo2.id, ARTIFACT.plan, { tasks: [T1] });
    const r2 = await implementStage({ deps: shared.deps, wo: wo2, repo: shared.repo });
    expect(r2.type).toBe("escalate");
    expect(String(r2.payload.reason)).toMatch(/acceptance_tests/);
  });
});
