import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runWorkOrder } from "../src/pipeline/orchestrator.ts";
import { loadLearnings } from "../src/pipeline/memory.ts";
import { leaseKey } from "../src/pipeline/orchestrator.ts";
import { deliveryBranchName } from "../src/vcs/index.ts";
import { ReceiptSchema } from "../src/schemas/index.ts";
import type { WorkerTask } from "../src/worker/types.ts";
import { ACCEPTANCE_TEST, fakeWorker, fingerprintRepo, makeFixture, SLUG_FIXED, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport, type Rule } from "./helpers/scriptedTransport.ts";
import { TransportError } from "../src/pipeline/types.ts";

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});
async function fx(opts: Parameters<typeof makeFixture>[0] = {}): Promise<Fixture> {
  const f = await makeFixture(opts);
  fixtures.push(f);
  return f;
}

const SPEC = {
  problem: "slugify keeps punctuation and does not collapse repeated dashes.",
  acceptance: [
    { id: "AC-1", given: "the text 'Hello, World!!'", when: "slugify is called", then: "it returns 'hello-world'" },
    { id: "AC-2", given: "the text 'a -- b'", when: "slugify is called", then: "it returns 'a-b'" },
  ],
  outOfScope: [],
  affectedAreas: ["src/slug.js"],
  openQuestions: [],
};
const PLAN = { tasks: [{ id: "T1", goal: "Make slugify strip punctuation and collapse repeated dashes.", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers: ["AC-1", "AC-2"] }] };
const TRIAGE = { kind: "bug", size: "xs", route: "single", rationale: "small bug" };
const TESTS = { files: [{ path: "test/slug.acceptance.test.js", content: ACCEPTANCE_TEST }] };
const PASS = { verdict: "pass", findings: [], route: { taskIds: [] } };

function rules(over: Partial<Record<string, Rule["replies"]>> = {}): Rule[] {
  const base: Record<string, Rule["replies"]> = {
    triage: [TRIAGE],
    spec: [SPEC],
    test_author: [TESTS],
    planner: [PLAN],
    "review:criteria": [PASS],
    "review:convention": [PASS],
    "review:security": [PASS],
    "review:scope_creep": [PASS],
  };
  return Object.entries({ ...base, ...over }).map(([role, replies]) => ({ role, replies: replies! }));
}
const goodWorker = () => fakeWorker(() => ({ "src/slug.js": SLUG_FIXED }));

async function toSpecGate(f: Fixture, woId: string) {
  const r = await runWorkOrder(f.deps, woId, { owner: "t" });
  expect(r.stoppedBecause).toBe("human_gate");
  expect(f.store.getWorkOrder(woId)!.state).toBe("awaiting_spec_approval");
}
function approve(f: Fixture, woId: string) {
  const v = f.store.getArtifact(woId, "spec")!.version;
  f.store.applyTransition(woId, "spec_approved", { by: "tester", specVersion: v }, { actor: "human" });
}
const events = (f: Fixture, id: string) => f.store.listEvents(id).map((e) => e.type);

describe("pipeline e2e (offline, scripted model + fake worker)", () => {
  it("happy path: created -> awaiting_spec_approval -> awaiting_merge -> done, client untouched", async () => {
    const worker = goodWorker();
    const f = await fx({ transport: scriptedTransport(rules()), worker });
    const before = fingerprintRepo(f.clientPath);
    const wo = f.newWorkOrder();
    await toSpecGate(f, wo.id);
    expect(events(f, wo.id)).toEqual(["started", "triage_completed", "spec_drafted"]);

    approve(f, wo.id);
    const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(r.stoppedBecause).toBe("human_gate");
    const after = f.store.getWorkOrder(wo.id)!;
    expect(after.state).toBe("awaiting_merge");
    expect(events(f, wo.id)).toEqual([
      "started", "triage_completed", "spec_drafted", "spec_approved", "tests_authored", "exploration_completed", "plan_validated",
      "implementation_completed", "integration_passed", "review_passed", "delivered",
    ]);

    // artifacts
    for (const k of ["spec", "triage", "base", "acceptance_tests", "plan", "ledger", "integration", "review", "receipt"]) expect(f.store.getArtifact(wo.id, k), k).toBeTruthy();
    const receipt = ReceiptSchema.parse(f.store.getArtifact(wo.id, "receipt")!.body);
    expect(receipt.branch).toBe(deliveryBranchName(wo.id));
    expect(receipt.gates.length).toBeGreaterThan(0);
    expect(receipt.acceptanceTests).toEqual(["test/slug.acceptance.test.js"]);
    const md = path.join(f.paths.receiptsDir, wo.id, "receipt.md");
    expect(fs.existsSync(md)).toBe(true);
    expect(fs.readFileSync(md, "utf8")).toContain("AC-1");

    // delivery branch has the fix; cache clone only
    const cache = path.join(f.paths.cacheRoot, "client");
    const { execFileSync } = await import("node:child_process");
    const slug = execFileSync("git", ["show", `${deliveryBranchName(wo.id)}:src/slug.js`], { cwd: cache, encoding: "utf8" });
    expect(slug.replace(/\r\n/g, "\n")).toBe(SLUG_FIXED);

    // cost accounting: attempts for llm stages + coder candidates
    const att = f.store.listAttempts(wo.id);
    expect(att.some((a) => a.taskId === "T1")).toBe(true);
    expect(att.some((a) => a.taskId === "spec")).toBe(true);
    expect(receipt.cost.tokensIn).toBeGreaterThan(0);
    // reviewer family != coder family
    expect(receipt.models.some((m) => m.includes("reviewer-m"))).toBe(true);

    // human merge gate
    f.store.applyTransition(wo.id, "merged", { by: "tester" }, { actor: "human" });
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("done");

    // the client repo was never touched
    expect(fingerprintRepo(f.clientPath)).toBe(before);
    // lease released
    expect(f.store.getLease(leaseKey(wo.id))).toBeUndefined();
  });

  it("the same spec fault twice (tests miss the named code / pass on base) -> back to the spec with the reason (a spec fault), not four blind retries", async () => {
    const green = `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("AC-1 trivially true", () => assert.equal(1, 1));\ntest("AC-2 trivially true", () => assert.equal(2, 2));\n`;
    const f = await fx({ transport: scriptedTransport(rules({ test_author: [{ files: [{ path: "test/slug.acceptance.test.js", content: green }] }] })), worker: goodWorker() });
    const wo = f.newWorkOrder();
    await toSpecGate(f, wo.id);
    approve(f, wo.id);
    const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
    // The redrafted spec waits for a human again.
    expect(r.stoppedBecause).toBe("human_gate");
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("awaiting_spec_approval");
    const evs = f.store.listEvents(wo.id);
    expect(evs.filter((e) => e.type === "tests_invalid")).toHaveLength(1);
    const back = evs.find((e) => e.type === "tests_untestable")!;
    // The scripted tests neither import the named file nor fail: either way only the spec can fix it.
    expect(String((back.payload as { reason: string }).reason)).toMatch(/only the spec can fix: /);
    // The spec writer sees why: the redraft prompt carries the test author's reason.
    expect(evs.filter((e) => e.type === "spec_drafted")).toHaveLength(2);
  });

  it("invalid plan (uncovered criterion) repeatedly -> escalated", async () => {
    const bad = { tasks: [{ ...PLAN.tasks[0], covers: ["AC-1"] }] };
    const f = await fx({ transport: scriptedTransport(rules({ planner: [bad] })), worker: goodWorker() });
    const wo = f.newWorkOrder();
    await toSpecGate(f, wo.id);
    approve(f, wo.id);
    const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(r.stoppedBecause).toBe("escalated");
    expect(f.store.getWorkOrder(wo.id)!.escalationReason).toMatch(/plan invalid/);
    expect(events(f, wo.id)).toContain("plan_invalid");
  });

  it("all candidates fail the gates -> implementation_failed -> escalated", async () => {
    const f = await fx({ transport: scriptedTransport(rules()), worker: fakeWorker(() => null) });
    const wo = f.newWorkOrder();
    await toSpecGate(f, wo.id);
    approve(f, wo.id);
    const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(r.stoppedBecause).toBe("escalated");
    expect(events(f, wo.id)).toContain("implementation_failed");
    expect(f.store.getWorkOrder(wo.id)!.escalationReason).toMatch(/task T1 failed/);
  });

  it("a candidate that touches a non-whitelisted file is disqualified even if it fixes the bug", async () => {
    const worker = fakeWorker((_t: WorkerTask, m) => (m.id === "coder-a" ? { "src/slug.js": SLUG_FIXED, "src/util.js": "export const clamp = () => 0;\n" } : { "src/slug.js": SLUG_FIXED }));
    const f = await fx({ transport: scriptedTransport(rules()), worker });
    const wo = f.newWorkOrder();
    await toSpecGate(f, wo.id);
    approve(f, wo.id);
    await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("awaiting_merge");
    const ledger = f.store.getArtifact<{ entries: Array<{ model: string }> }>(wo.id, "ledger")!.body;
    expect(ledger.entries[0]!.model).toBe("fake/coder-b");
    const att = f.store.listAttempts(wo.id, { taskId: "T1" });
    expect(att.find((a) => a.model === "fake/coder-a")!.status).not.toBe("selected");
  });

  it("integration regression -> integration_failed -> fix-up -> delivered", async () => {
    let n = 0;
    const worker = fakeWorker((task) => {
      n++;
      // first round: fixes slug but breaks util (the existing suite catches it at integration); fix-up repairs util
      if (/Fix these problems/.test(task.goal)) return { "src/util.js": `export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);\n` };
      return { "src/slug.js": SLUG_FIXED, "src/util.js": "export const clamp = () => 0;\n" };
    });
    const plan = { tasks: [{ ...PLAN.tasks[0], filesWhitelist: ["src/*.js"] }] };
    const f = await fx({ transport: scriptedTransport(rules({ planner: [plan] })), worker });
    const wo = f.newWorkOrder();
    await toSpecGate(f, wo.id);
    approve(f, wo.id);
    await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(events(f, wo.id)).toContain("integration_failed");
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("awaiting_merge");
    expect(n).toBeGreaterThan(2);
  });

  it("reviewer rework loop: rework -> implementing (fix-up) -> pass -> delivered", async () => {
    const rework = { verdict: "rework", findings: [{ severity: "major", file: "src/slug.js", message: "add a comment explaining the regex" }], route: { taskIds: ["T1"] } };
    const f = await fx({
      transport: scriptedTransport(rules({ "review:convention": [rework, PASS] })),
      worker: fakeWorker((task) => (/Fix these problems/.test(task.goal) ? { "src/slug.js": "// strips punctuation, collapses dashes\n" + SLUG_FIXED } : { "src/slug.js": SLUG_FIXED })),
    });
    const wo = f.newWorkOrder();
    await toSpecGate(f, wo.id);
    approve(f, wo.id);
    await runWorkOrder(f.deps, wo.id, { owner: "t" });
    const ev = events(f, wo.id);
    expect(ev).toContain("review_rework");
    expect(ev.filter((t) => t === "review_passed")).toHaveLength(1);
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("awaiting_merge");
    expect(f.store.getWorkOrder(wo.id)!.counters.rework).toBe(1);
  });

  it("a rate-limited worker run (429) is retried with backoff, not scored as a bad candidate", async () => {
    const inner = goodWorker();
    let calls = 0;
    const worker = (async (task: WorkerTask, model: { provider: string; id: string }, o: { agentDir: string }) => {
      calls++;
      if (calls === 1) {
        return {
          taskId: task.id, model: `${model.provider}/${model.id}`, status: "error", failure: "provider_rate_limit", changedFiles: [], scopeViolations: [],
          metrics: { turns: 1, toolCalls: 0, toolErrors: 0, guardBlocks: 0, tokensIn: 10, tokensOut: 0, cacheRead: 0, costUsd: 0, wallMs: 1 }, events: [], error: "429 Too Many Requests",
        };
      }
      return inner(task, model, o);
    }) as unknown as typeof inner;
    const f = await fx({ transport: scriptedTransport(rules()), worker, config: { worker: { transientBackoffMs: 1 } } });
    const wo = f.newWorkOrder();
    await toSpecGate(f, wo.id);
    approve(f, wo.id);
    await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("awaiting_merge");
    expect(calls).toBe(3); // candidate 1 retried once after the 429, candidate 2 ran once
    const att = f.store.listAttempts(wo.id, { taskId: "T1" });
    expect(att.every((a) => a.status !== "error")).toBe(true);
  });

  it("a stage that throws becomes an escalation, then `resume` continues", async () => {
    let boom = true;
    const f = await fx({ transport: scriptedTransport(rules()), worker: goodWorker() });
    const wo = f.newWorkOrder();
    const { defaultStages } = await import("../src/pipeline/stages.ts");
    const stages = defaultStages();
    const real = stages.triage!;
    stages.triage = async (ctx) => {
      if (boom) throw new Error("kaboom");
      return real(ctx);
    };
    const r1 = await runWorkOrder(f.deps, wo.id, { owner: "t", stages });
    expect(r1.stoppedBecause).toBe("escalated");
    expect(f.store.getWorkOrder(wo.id)!.escalationReason).toMatch(/kaboom/);
    boom = false;
    f.store.applyTransition(wo.id, "resume", { by: "tester" }, { actor: "human" });
    const r2 = await runWorkOrder(f.deps, wo.id, { owner: "t", stages });
    expect(r2.stoppedBecause).toBe("human_gate");
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("awaiting_spec_approval");
  });

  it("crash mid-run then resume from stored state in a NEW process-like handle", async () => {
    const f1 = await fx({ transport: scriptedTransport(rules()), worker: goodWorker() });
    const wo = f1.newWorkOrder();
    await toSpecGate(f1, wo.id);
    approve(f1, wo.id);
    // run only three steps (tests_authored, exploration_completed, plan_validated) then "crash" (abandon the runner)
    const r1 = await runWorkOrder(f1.deps, wo.id, { owner: "t", maxSteps: 3 });
    expect(r1.stoppedBecause).toBe("max_steps");
    expect(f1.store.getWorkOrder(wo.id)!.state).toBe("implementing");
    f1.store.close();
    // second handle over the same data dir
    const f2 = await makeFixture({ root: f1.root, transport: scriptedTransport(rules()), worker: goodWorker() });
    fixtures.push(f2);
    const r2 = await runWorkOrder(f2.deps, wo.id, { owner: "t2" });
    expect(r2.stoppedBecause).toBe("human_gate");
    expect(f2.store.getWorkOrder(wo.id)!.state).toBe("awaiting_merge");
  });

  it("lease contention: a second runner cannot drive the same work order; an expired lease can be retaken", async () => {
    let now = Date.parse("2026-01-01T00:00:00Z");
    const f = await fx({ transport: scriptedTransport(rules()), worker: goodWorker(), now: () => new Date(now) });
    const wo = f.newWorkOrder();
    expect(f.store.acquireLease(leaseKey(wo.id), "other-runner", 60_000)).toBeTruthy();
    const r = await runWorkOrder(f.deps, wo.id, { owner: "me" });
    expect(r.stoppedBecause).toBe("lease_held");
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("created");
    now += 61_000;
    const r2 = await runWorkOrder(f.deps, wo.id, { owner: "me" });
    expect(r2.stoppedBecause).toBe("human_gate");
  });

  it("model transport failure in spec -> escalate (never an uncaught throw)", async () => {
    const f = await fx({ transport: scriptedTransport(rules({ spec: [new TransportError("server", "boom", 500)] })), worker: goodWorker() });
    const wo = f.newWorkOrder();
    const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(r.stoppedBecause).toBe("escalated");
    expect(f.store.getWorkOrder(wo.id)!.state).toBe("escalated");
  });

  it("spec with open questions escalates", async () => {
    const f = await fx({ transport: scriptedTransport(rules({ spec: [{ ...SPEC, openQuestions: ["Should unicode letters be kept?"] }] })), worker: goodWorker() });
    const wo = f.newWorkOrder();
    const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(r.stoppedBecause).toBe("escalated");
    expect(f.store.getWorkOrder(wo.id)!.escalationReason).toMatch(/open questions/);
  });
});
