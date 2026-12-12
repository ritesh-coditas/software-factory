import { afterEach, describe, expect, it } from "vitest";
import { makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport, type Rule } from "./helpers/scriptedTransport.ts";
import { TransportError, type RunSummary, type StageContext } from "../src/pipeline/types.ts";
import { decomposeIntent, DecompositionArtifactSchema, ARTIFACT_DECOMPOSITION, ARTIFACT_DEPS, type ChildSpec } from "../src/pipeline/decompose.ts";
import { triageStage } from "../src/pipeline/triage.ts";
import { approveDecomposition, blockedWorkOrders, childrenOf, familyStatus, readyWorkOrders, runReady } from "../src/pipeline/children.ts";
import { leaseKey } from "../src/pipeline/orchestrator.ts";
import { EVENT_PAYLOADS, type WorkOrder } from "../src/schemas/index.ts";
import { VersionConflict } from "../src/store/index.ts";

let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
});

const BIG_INTENT =
  "Build a billing module for the client app: invoices with line items, a tax calculator, PDF export of an invoice, and an HTTP endpoint that lists a customer's invoices. Existing code lives under src/ and uses plain ES modules with node:test.";

const C = (title: string, extra: Partial<ChildSpec> = {}): ChildSpec => ({
  title,
  intent: `Implement ${title} in src/billing/ as a self-contained ES module with node:test tests; export the functions named in this title.`,
  dependsOn: [],
  ...extra,
});
const GOOD: ChildSpec[] = [C("Invoice model"), C("Tax calculator"), C("Invoice PDF export", { dependsOn: [0] })];

async function setup(rules: Rule[], intent = BIG_INTENT) {
  const transport = scriptedTransport(rules);
  fx = await makeFixture({ transport });
  const wo = fx.newWorkOrder({ title: "Build billing module", intent });
  const ctx = (): StageContext => ({ deps: fx!.deps, wo: fx!.store.getWorkOrder(wo.id)!, repo: fx!.repo });
  return { fx, transport, wo, ctx };
}

const reply = (children: unknown[]) => ({ children });

describe("decomposeIntent", () => {
  it("happy path: validated children, ROLE line, usage recorded", async () => {
    const { fx, ctx, wo, transport } = await setup([{ role: "decompose", replies: [{ children: GOOD, rationale: "three layers" }] }]);
    const r = await decomposeIntent(ctx());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.children).toHaveLength(3);
    expect(r.children[2]!.dependsOn).toEqual([0]);
    expect(transport.calls[0]!.messages.find((m) => m.role === "system")!.content.split("\n")[0]).toBe("ROLE: decompose");
    expect(transport.calls[0]!.messages.map((m) => m.content).join("\n")).toContain("Build billing module");
    expect(fx.store.listAttempts(wo.id, { taskId: "decompose" })).toHaveLength(1);
  });

  it("dependsOn defaults to [] and duplicate deps are collapsed", async () => {
    const { ctx } = await setup([{ role: "decompose", replies: [reply([{ title: "A", intent: GOOD[0]!.intent }, { ...GOOD[1]!, dependsOn: [0, 0] }])] }]);
    const r = await decomposeIntent(ctx());
    expect(r.ok && r.children.map((c) => c.dependsOn)).toEqual([[], [0]]);
  });

  it("malformed JSON is repaired", async () => {
    const { ctx, transport } = await setup([{ role: "decompose", replies: ["Sure! {children: [", reply(GOOD)] }]);
    const r = await decomposeIntent(ctx());
    expect(r.ok).toBe(true);
    expect(transport.countFor("decompose")).toBe(2);
  });

  it("a validation failure is fed back and a corrected answer is accepted", async () => {
    const { ctx, transport } = await setup([{ role: "decompose", replies: [reply([GOOD[0]!]), reply(GOOD)] }]);
    const r = await decomposeIntent(ctx());
    expect(r.ok).toBe(true);
    expect(transport.countFor("decompose")).toBe(2);
  });

  const BAD: Array<[string, unknown[], RegExp]> = [
    ["forward reference", [C("A", { dependsOn: [1] }), C("B")], /earlier|forward|dependsOn/i],
    ["self reference", [C("A"), C("B", { dependsOn: [1] })], /earlier|dependsOn/i],
    ["duplicate titles (case-insensitive)", [C("Same"), C("same")], /unique|duplicate/i],
    ["only one child", [C("A")], /2|least|few/i],
    ["seven children", Array.from({ length: 7 }, (_, i) => C(`Child ${i}`)), /6|most|many/i],
    ["empty title", [C("A"), { ...C("B"), title: "  " }], /title/i],
    ["too-short intent", [C("A"), { title: "B", intent: "do it", dependsOn: [] }], /20|short|intent/i],
    ["huge intent", [C("A"), { title: "B", intent: "x".repeat(5000), dependsOn: [] }], /long|chars|max/i],
  ];
  it.each(BAD)("rejects %s after repairs => ok:false", async (_n, children, re) => {
    const { ctx } = await setup([{ role: "decompose", replies: [reply(children)] }]);
    const r = await decomposeIntent(ctx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(re);
  });

  it("rejects a child that just copies the parent intent", async () => {
    const { ctx } = await setup([{ role: "decompose", replies: [reply([{ title: "Everything", intent: BIG_INTENT, dependsOn: [] }, C("Other")])] }]);
    const r = await decomposeIntent(ctx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/copy|parent/i);
  });

  it("transport failure => ok:false", async () => {
    const { ctx } = await setup([{ role: "decompose", replies: [new TransportError("server", "boom", 500)] }]);
    const r = await decomposeIntent(ctx());
    expect(r.ok).toBe(false);
  });
});

describe("triage + decomposition", () => {
  it("module: stores a decomposition artifact and the real machine moves to awaiting_decomposition_approval", async () => {
    const { fx, ctx, wo } = await setup([
      { role: "triage", replies: [{ kind: "module", size: "l", rationale: "several features" }] },
      { role: "decompose", replies: [{ children: GOOD, rationale: "split by layer" }] },
    ]);
    fx.store.applyTransition(wo.id, "started");
    const r = await triageStage(ctx());
    expect(r.type).toBe("triage_completed");
    expect(r.payload).toEqual({ kind: "module", size: "l", route: "decompose" });
    const art = fx.store.getArtifact(wo.id, ARTIFACT_DECOMPOSITION)!;
    const body = DecompositionArtifactSchema.parse(art.body);
    expect(body.children).toHaveLength(3);
    expect(body.rationale).toBe("split by layer");
    const after = fx.store.applyTransition(wo.id, r.type, r.payload, { actor: r.actor });
    expect(after.wo.state).toBe("awaiting_decomposition_approval");
  });

  it("decompose failure => escalate 'could not decompose'", async () => {
    const { fx, ctx, wo } = await setup([
      { role: "triage", replies: [{ kind: "module", size: "l" }] },
      { role: "decompose", replies: [reply([GOOD[0]!])] },
    ]);
    fx.store.applyTransition(wo.id, "started");
    const r = await triageStage(ctx());
    expect(r.type).toBe("escalate");
    expect(String(r.payload.reason)).toContain("could not decompose");
    expect(EVENT_PAYLOADS.escalate.safeParse(r.payload).success).toBe(true);
    expect(fx.store.getArtifact(wo.id, ARTIFACT_DECOMPOSITION)).toBeUndefined();
  });

  it("single route never calls the decompose model", async () => {
    const { fx, ctx, wo, transport } = await setup([{ role: "triage", replies: [{ kind: "bug", size: "xs" }] }]);
    fx.store.applyTransition(wo.id, "started");
    const r = await triageStage(ctx());
    expect(r.payload.route).toBe("single");
    expect(transport.countFor("decompose")).toBe(0);
    expect(fx.store.getArtifact(wo.id, ARTIFACT_DECOMPOSITION)).toBeUndefined();
  });

  it("after decomposition_rejected, the next triage + decompose prompts carry the feedback and the previous proposal", async () => {
    const { fx, ctx, wo, transport } = await setup([
      { role: "triage", replies: [{ kind: "module", size: "l" }] },
      { role: "decompose", replies: [{ children: GOOD }, { children: [C("Invoice core"), C("Tax and PDF", { dependsOn: [0] })] }] },
    ]);
    fx.store.applyTransition(wo.id, "started");
    const r1 = await triageStage(ctx());
    fx.store.applyTransition(wo.id, r1.type, r1.payload, { actor: r1.actor });
    fx.store.applyTransition(wo.id, "decomposition_rejected", { by: "alice", feedback: "keep the HTTP endpoint as its own last step" }, { actor: "human" });
    expect(fx.store.getWorkOrder(wo.id)!.state).toBe("triage");
    const r2 = await triageStage(ctx());
    expect(r2.type).toBe("triage_completed");
    const triageUser = transport.calls.filter((c) => c.messages[0]!.content.startsWith("ROLE: triage")).at(-1)!.messages.map((m) => m.content).join("\n");
    const decUser = transport.calls.filter((c) => c.messages[0]!.content.startsWith("ROLE: decompose")).at(-1)!.messages.map((m) => m.content).join("\n");
    for (const p of [triageUser, decUser]) expect(p).toContain("keep the HTTP endpoint as its own last step");
    expect(decUser).toContain("Tax calculator"); // previous proposal
    // new artifact version is the 2-child one
    const latest = DecompositionArtifactSchema.parse(fx.store.getArtifact(wo.id, ARTIFACT_DECOMPOSITION)!.body);
    expect(latest.children).toHaveLength(2);
    expect(fx.store.listArtifacts(wo.id, ARTIFACT_DECOMPOSITION)).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */

const DONE_STEPS: Array<[keyof typeof EVENT_PAYLOADS, Record<string, unknown>?]> = [
  ["started"],
  ["triage_completed", { kind: "bug", size: "xs", route: "single" }],
  ["spec_drafted", { specVersion: 1 }],
  ["spec_approved", { by: "a", specVersion: 1 }],
  ["tests_authored", { testFiles: ["t.test.js"] }],
  ["exploration_completed", { skipped: true }],
  ["plan_validated", { taskCount: 1 }],
  ["implementation_completed", { tasks: 1 }],
  ["integration_passed"],
  ["review_passed"],
  ["delivered", { branch: "b", headSha: "abc" }],
];
/** Drive a work order through the legal path until `n` steps are applied (n = 10 => awaiting_merge, 11 => done). */
function advance(f: Fixture, id: string, n: number) {
  const steps = [...DONE_STEPS, ["merged", { by: "a" }] as [keyof typeof EVENT_PAYLOADS, Record<string, unknown>]];
  for (const [t, p] of steps.slice(0, n)) f.store.applyTransition(id, t, p ?? {});
}
const markDone = (f: Fixture, id: string) => advance(f, id, 11);

function toAwaiting(f: Fixture, parent: WorkOrder, children: ChildSpec[] = GOOD, rationale?: string) {
  f.store.applyTransition(parent.id, "started");
  f.store.applyTransition(parent.id, "triage_completed", { kind: "module", size: "l", route: "decompose" });
  f.store.putArtifact(parent.id, ARTIFACT_DECOMPOSITION, { children, ...(rationale ? { rationale } : {}) });
}

async function plain() {
  fx = await makeFixture({ transport: scriptedTransport([]) });
  const parent = fx.newWorkOrder({ title: "Build billing module", intent: BIG_INTENT });
  return { fx, parent };
}

describe("approveDecomposition", () => {
  it("creates ordered children with deps artifacts, then moves the parent to split", async () => {
    const { fx, parent } = await plain();
    toAwaiting(fx, parent);
    const { children } = approveDecomposition(fx.deps, parent.id, "alice");
    expect(children.map((c) => c.title)).toEqual(["Invoice model", "Tax calculator", "Invoice PDF export"]);
    for (const c of children) {
      expect(c.parentId).toBe(parent.id);
      expect(c.repoId).toBe(parent.repoId);
      expect(c.source).toEqual({ adapter: "intent" });
      expect(c.state).toBe("created");
    }
    const d2 = fx.store.getArtifact<{ dependsOnWoIds: string[]; index: number; parentId: string }>(children[2]!.id, ARTIFACT_DEPS)!.body;
    expect(d2).toMatchObject({ dependsOnWoIds: [children[0]!.id], index: 2, parentId: parent.id });
    expect(fx.store.getArtifact<{ dependsOnWoIds: string[] }>(children[0]!.id, ARTIFACT_DEPS)!.body.dependsOnWoIds).toEqual([]);
    const p = fx.store.getWorkOrder(parent.id)!;
    expect(p.state).toBe("split");
    const ev = fx.store.listEvents(parent.id).at(-1)!;
    expect(ev).toMatchObject({ type: "decomposition_approved", actor: "human", payload: { by: "alice" } });
  });

  it("is idempotent after a crash that created some children (artifact present)", async () => {
    const { fx, parent } = await plain();
    toAwaiting(fx, parent);
    const ver = fx.store.getArtifact(parent.id, ARTIFACT_DECOMPOSITION)!.version;
    const pre = fx.store.createWorkOrder({ repoId: parent.repoId, title: GOOD[0]!.title, intent: GOOD[0]!.intent, parentId: parent.id });
    fx.store.putArtifact(pre.id, ARTIFACT_DEPS, { dependsOnWoIds: [], index: 0, parentId: parent.id, decompositionVersion: ver });
    const { children } = approveDecomposition(fx.deps, parent.id, "alice");
    expect(children).toHaveLength(3);
    expect(children[0]!.id).toBe(pre.id);
    expect(childrenOf(fx.deps, parent.id)).toHaveLength(3);
    expect(fx.store.getWorkOrder(parent.id)!.state).toBe("split");
  });

  it("recovers a child created but not yet tagged with its deps artifact (crash between the two writes)", async () => {
    const { fx, parent } = await plain();
    toAwaiting(fx, parent);
    const pre = fx.store.createWorkOrder({ repoId: parent.repoId, title: GOOD[0]!.title, intent: GOOD[0]!.intent, parentId: parent.id });
    const { children } = approveDecomposition(fx.deps, parent.id, "alice");
    expect(children).toHaveLength(3);
    expect(children[0]!.id).toBe(pre.id);
    expect(fx.store.getArtifact(pre.id, ARTIFACT_DEPS)).toBeDefined();
    expect(childrenOf(fx.deps, parent.id)).toHaveLength(3);
  });

  it("a failing transition leaves the children and a retry does not duplicate them", async () => {
    const { fx, parent } = await plain();
    toAwaiting(fx, parent);
    const failing = Object.create(fx.store);
    failing.applyTransition = () => {
      throw new VersionConflict(parent.id, 1, 2);
    };
    expect(() => approveDecomposition({ ...fx.deps, store: failing }, parent.id, "alice")).toThrow(VersionConflict);
    expect(childrenOf(fx.deps, parent.id)).toHaveLength(3);
    expect(fx.store.getWorkOrder(parent.id)!.state).toBe("awaiting_decomposition_approval");
    const { children } = approveDecomposition(fx.deps, parent.id, "alice");
    expect(children).toHaveLength(3);
    expect(childrenOf(fx.deps, parent.id)).toHaveLength(3);
    expect(fx.store.getWorkOrder(parent.id)!.state).toBe("split");
  });

  it("errors on the wrong state, a missing artifact, and an unknown work order", async () => {
    const { fx, parent } = await plain();
    expect(() => approveDecomposition(fx.deps, parent.id, "a")).toThrow(/awaiting_decomposition_approval/);
    fx.store.applyTransition(parent.id, "started");
    fx.store.applyTransition(parent.id, "triage_completed", { kind: "module", size: "l", route: "decompose" });
    expect(() => approveDecomposition(fx.deps, parent.id, "a")).toThrow(/decomposition/);
    expect(() => approveDecomposition(fx.deps, "wo_nope", "a")).toThrow(/not found/);
    expect(childrenOf(fx.deps, parent.id)).toHaveLength(0);
  });

  it("an approved parent cannot be approved twice", async () => {
    const { fx, parent } = await plain();
    toAwaiting(fx, parent);
    approveDecomposition(fx.deps, parent.id, "a");
    expect(() => approveDecomposition(fx.deps, parent.id, "a")).toThrow(/awaiting_decomposition_approval/);
    expect(childrenOf(fx.deps, parent.id)).toHaveLength(3);
  });

  it("repairs a parent already split without children (approval recorded without creating them), without a second transition", async () => {
    const { fx, parent } = await plain();
    toAwaiting(fx, parent);
    fx.store.applyTransition(parent.id, "decomposition_approved", { by: "dashboard" }, { actor: "human" });
    const before = fx.store.listEvents(parent.id).length;
    const { children } = approveDecomposition(fx.deps, parent.id, "alice");
    expect(children.map((c) => c.title)).toEqual(["Invoice model", "Tax calculator", "Invoice PDF export"]);
    expect(fx.store.getArtifact<{ dependsOnWoIds: string[] }>(children[2]!.id, ARTIFACT_DEPS)!.body.dependsOnWoIds).toEqual([children[0]!.id]);
    expect(fx.store.getWorkOrder(parent.id)!.state).toBe("split");
    expect(fx.store.listEvents(parent.id)).toHaveLength(before);
    expect(() => approveDecomposition(fx.deps, parent.id, "alice")).toThrow(/awaiting_decomposition_approval/); // has children now
    expect(childrenOf(fx.deps, parent.id)).toHaveLength(3);
  });
});

describe("ready / blocked / family status", () => {
  async function family() {
    const { fx, parent } = await plain();
    // A, B(dep A), C(no deps), D(dep B, C)
    toAwaiting(fx, parent, [C("Alpha"), C("Beta", { dependsOn: [0] }), C("Gamma"), C("Delta", { dependsOn: [1, 2] })]);
    const { children } = approveDecomposition(fx.deps, parent.id, "a");
    return { fx, parent, ids: children.map((c) => c.id) };
  }

  it("dependents are blocked until the dependency is done (merged)", async () => {
    const { fx, parent, ids } = await family();
    const [A, B, Cc, D] = ids as [string, string, string, string];
    expect(readyWorkOrders(fx.deps, { parentId: parent.id }).map((w) => w.id)).toEqual([A, Cc]);
    const blocked = blockedWorkOrders(fx.deps, { parentId: parent.id });
    expect(blocked.map((b) => [b.wo.id, b.blockedBy])).toEqual([[B, [A]], [D, [B, Cc]]]);

    advance(fx, A, 10); // delivered, awaiting_merge: a human still has to merge => B stays blocked
    expect(readyWorkOrders(fx.deps, { parentId: parent.id }).map((w) => w.id)).toEqual([Cc]);
    expect(blockedWorkOrders(fx.deps, { parentId: parent.id }).map((b) => b.wo.id)).toEqual([B, D]);

    fx.store.applyTransition(A, "merged", { by: "a" });
    expect(readyWorkOrders(fx.deps, { parentId: parent.id }).map((w) => w.id)).toEqual([B, Cc]);
    expect(blockedWorkOrders(fx.deps, { parentId: parent.id }).map((b) => [b.wo.id, b.blockedBy])).toEqual([[D, [B, Cc]]]);
  });

  it("human-gate, escalated, terminal and parent (split) work orders are never ready", async () => {
    const { fx, parent, ids } = await family();
    const [A, , Cc] = ids as [string, string, string, string];
    advance(fx, A, 3); // awaiting_spec_approval
    expect(fx.store.getWorkOrder(A)!.state).toBe("awaiting_spec_approval");
    fx.store.applyTransition(Cc, "cancel", { by: "a" });
    const ready = readyWorkOrders(fx.deps, { parentId: parent.id });
    expect(ready).toEqual([]);
    // no parentId filter: the split parent is terminal and excluded as well
    expect(readyWorkOrders(fx.deps, {}).map((w) => w.id)).not.toContain(parent.id);
    // a cancelled dependency keeps its dependent blocked (needs a human decision)
    const delta = blockedWorkOrders(fx.deps, { parentId: parent.id }).find((b) => b.wo.id === ids[3]);
    expect(delta!.blockedBy).toContain(Cc);
  });

  it("ready work orders in a non-family scope (no deps artifact) are ready by default; repoId filter works", async () => {
    const { fx } = await plain();
    const solo = fx.newWorkOrder({ title: "solo", intent: "a normal standalone work order" });
    expect(readyWorkOrders(fx.deps, { repoId: "client" }).map((w) => w.id)).toContain(solo.id);
    expect(readyWorkOrders(fx.deps, { repoId: "other" })).toEqual([]);
  });

  it("familyStatus partitions the children", async () => {
    const { fx, parent, ids } = await family();
    const [A, B, Cc, D] = ids as [string, string, string, string];
    expect(familyStatus(fx.deps, parent.id)).toEqual({ total: 4, done: 0, blocked: 2, running: 2, humanGate: 0, escalated: 0, cancelled: 0 });
    markDone(fx, A);
    advance(fx, Cc, 3); // spec approval gate
    fx.store.applyTransition(B, "started");
    fx.store.applyTransition(B, "escalate", { reason: "boom" });
    expect(familyStatus(fx.deps, parent.id)).toEqual({ total: 4, done: 1, blocked: 1, running: 0, humanGate: 1, escalated: 1, cancelled: 0 });
    fx.store.applyTransition(D, "cancel", { by: "a" });
    const s = familyStatus(fx.deps, parent.id);
    expect(s).toMatchObject({ total: 4, done: 1, cancelled: 1, blocked: 0 });
    expect(s.done + s.blocked + s.running + s.humanGate + s.escalated + s.cancelled).toBe(s.total);
    // the parent stays split no matter what
    expect(fx.store.getWorkOrder(parent.id)!.state).toBe("split");
  });

  it("parent stays split (terminal) when every child is done", async () => {
    const { fx, parent, ids } = await family();
    for (const id of ids) markDone(fx, id);
    expect(familyStatus(fx.deps, parent.id)).toMatchObject({ total: 4, done: 4 });
    expect(fx.store.getWorkOrder(parent.id)!.state).toBe("split");
    expect(readyWorkOrders(fx.deps, { parentId: parent.id })).toEqual([]);
  });
});

describe("runReady", () => {
  const summary = (woId: string, state = "awaiting_spec_approval"): RunSummary => ({ woId, stoppedBecause: "human_gate", state, steps: [] });

  async function family() {
    const { fx, parent } = await plain();
    toAwaiting(fx, parent, [C("Alpha"), C("Beta", { dependsOn: [0] }), C("Gamma")]);
    const { children } = approveDecomposition(fx.deps, parent.id, "a");
    return { fx, parent, ids: children.map((c) => c.id) as [string, string, string] };
  }

  it("runs ready work orders sequentially through the injected runner, never overlapping, passing options through", async () => {
    const { fx, parent, ids } = await family();
    const log: string[] = [];
    let active = 0;
    let maxActive = 0;
    const runner = (async (_d: unknown, id: string, o?: { owner?: string; maxSteps?: number }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      log.push(`${id}:${o?.owner}:${o?.maxSteps}`);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return summary(id);
    }) as unknown as typeof import("../src/pipeline/orchestrator.ts").runWorkOrder;
    const out = await runReady(fx.deps, { parentId: parent.id, runner, owner: "me", maxSteps: 7 });
    expect(out.map((s) => s.woId)).toEqual([ids[0], ids[2]]); // Beta is blocked
    expect(log).toEqual([`${ids[0]}:me:7`, `${ids[2]}:me:7`]);
    expect(maxActive).toBe(1);
  });

  it("skips work orders whose lease is held (reported as lease_held, runner not called)", async () => {
    const { fx, parent, ids } = await family();
    expect(fx.store.acquireLease(leaseKey(ids[0]), "other-runner", 60_000)).not.toBeNull();
    const called: string[] = [];
    const runner = (async (_d: unknown, id: string) => {
      called.push(id);
      return summary(id);
    }) as unknown as typeof import("../src/pipeline/orchestrator.ts").runWorkOrder;
    const out = await runReady(fx.deps, { parentId: parent.id, runner, owner: "me" });
    expect(called).toEqual([ids[2]]);
    expect(out.find((s) => s.woId === ids[0])).toMatchObject({ stoppedBecause: "lease_held" });
  });

  it("honours maxWorkOrders", async () => {
    const { fx, parent, ids } = await family();
    const called: string[] = [];
    const runner = (async (_d: unknown, id: string) => {
      called.push(id);
      return summary(id);
    }) as unknown as typeof import("../src/pipeline/orchestrator.ts").runWorkOrder;
    await runReady(fx.deps, { parentId: parent.id, runner, maxWorkOrders: 1 });
    expect(called).toEqual([ids[0]]);
  });

  it("never throws: a throwing runner yields a summary and the loop continues", async () => {
    const { fx, parent, ids } = await family();
    let n = 0;
    const runner = (async (_d: unknown, id: string) => {
      if (n++ === 0) throw new Error("kaboom");
      return summary(id);
    }) as unknown as typeof import("../src/pipeline/orchestrator.ts").runWorkOrder;
    const out = await runReady(fx.deps, { parentId: parent.id, runner });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ woId: ids[0] });
    expect(out[0]!.message).toContain("kaboom");
    expect(out[1]!.woId).toBe(ids[2]);
  });

  it("returns [] when nothing is ready", async () => {
    const { fx, parent } = await plain();
    expect(await runReady(fx.deps, { parentId: parent.id, runner: (async () => { throw new Error("no"); }) as never })).toEqual([]);
  });
});
