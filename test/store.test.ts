import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { InvalidPayload, NotFoundError, openStore, Store, VersionConflict, type TransitionOptions } from "../src/store/index.ts";
import { IllegalTransition } from "../src/core/machine.ts";
import { PlanSchema, type EventType } from "../src/schemas/index.ts";

let dir: string;
const open: Store[] = [];
function mem(opts?: Parameters<typeof openStore>[1]): Store {
  const s = openStore(":memory:", opts);
  open.push(s);
  return s;
}
function file(opts?: Parameters<typeof openStore>[1]): Store {
  const s = openStore(join(dir, "factory.db"), opts);
  open.push(s);
  return s;
}
function closeQuiet(s: Store) {
  try {
    s.close();
  } catch {
    /* already closed */
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-store-"));
});
afterEach(() => {
  while (open.length) closeQuiet(open.pop()!);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const NEW = { repoId: "repo1", title: "Fix the thing", intent: "The thing is broken; fix it." };

type Step = [EventType, Record<string, unknown>];
const HAPPY: Step[] = [
  ["started", {}],
  ["triage_completed", { kind: "bug", size: "s", route: "single" }],
  ["spec_drafted", { specVersion: 1 }],
  ["spec_approved", { by: "alice", specVersion: 1 }],
  ["tests_authored", { testFiles: ["test/x.test.ts"] }],
  ["exploration_completed", { skipped: true }],
  ["plan_validated", { taskCount: 2 }],
  ["implementation_completed", { tasks: 2 }],
  ["integration_passed", {}],
  ["review_passed", {}],
  ["delivered", { branch: "factory/wo/T1/c1", headSha: "abc123" }],
  ["merged", { by: "alice" }],
];

/** Drive a fresh WO up to `implementing`. */
function toImplementing(s: Store): string {
  const wo = s.createWorkOrder(NEW);
  for (const [t, p] of HAPPY.slice(0, 7)) s.applyTransition(wo.id, t, p);
  expect(s.getWorkOrder(wo.id)!.state).toBe("implementing");
  return wo.id;
}

/** implementing -> integrating -> (integration_failed) -> implementing, bumping integrationRetries. */
function failIntegration(s: Store, id: string, limits?: TransitionOptions["limits"]) {
  s.applyTransition(id, "implementation_completed", { tasks: 1 });
  return s.applyTransition(id, "integration_failed", { failedGates: ["test"] }, limits ? { limits } : {});
}

describe("work orders", () => {
  it("create + get roundtrip, defaults, no events", () => {
    const s = mem();
    const wo = s.createWorkOrder({ ...NEW, source: { adapter: "github", ref: "o/r#4" } });
    expect(wo.id).toMatch(/^wo_[0-9a-f]{12}$/);
    expect(wo).toMatchObject({
      repoId: "repo1",
      title: "Fix the thing",
      intent: NEW.intent,
      source: { adapter: "github", ref: "o/r#4" },
      parentId: null,
      kind: "unknown",
      state: "created",
      resumeState: null,
      escalationReason: null,
      counters: { rework: 0, integrationRetries: 0, testAuthorRetries: 0, specRevisions: 0 },
      version: 1,
    });
    expect(wo.size).toBeUndefined();
    expect(wo.createdAt).toBe(wo.updatedAt);
    expect(s.getWorkOrder(wo.id)).toEqual(wo);
    expect(s.getWorkOrder("nope")).toBeUndefined();
    expect(s.listEvents(wo.id)).toEqual([]);
    expect(s.createWorkOrder(NEW).id).not.toBe(wo.id);
  });

  it("validates input and defaults the source", () => {
    const s = mem();
    expect(() => s.createWorkOrder({ ...NEW, title: "" })).toThrow();
    expect(() => s.createWorkOrder({ ...NEW, intent: "" })).toThrow();
    expect(s.createWorkOrder(NEW).source).toEqual({ adapter: "intent" });
    expect(s.listWorkOrders()).toHaveLength(1);
  });

  it("parentId must reference an existing work order", () => {
    const s = mem();
    const parent = s.createWorkOrder(NEW);
    expect(s.createWorkOrder({ ...NEW, parentId: parent.id }).parentId).toBe(parent.id);
    expect(() => s.createWorkOrder({ ...NEW, parentId: "wo_missing" })).toThrow();
  });

  it("listWorkOrders filters by state and repoId", () => {
    const s = mem();
    const a = s.createWorkOrder(NEW);
    const b = s.createWorkOrder({ ...NEW, repoId: "repo2" });
    s.createWorkOrder(NEW);
    s.applyTransition(a.id, "started", {});
    expect(s.listWorkOrders()).toHaveLength(3);
    expect(s.listWorkOrders({ state: "triage" }).map((w) => w.id)).toEqual([a.id]);
    expect(s.listWorkOrders({ repoId: "repo2" }).map((w) => w.id)).toEqual([b.id]);
    expect(s.listWorkOrders({ repoId: "repo1", state: "created" })).toHaveLength(1);
    expect(s.listWorkOrders({ repoId: "zzz" })).toEqual([]);
  });
});

describe("applyTransition", () => {
  it("walks the happy path created -> done with contiguous seq and consistent states", () => {
    let t = Date.parse("2026-01-01T00:00:00.000Z");
    const s = mem({ now: () => new Date((t += 1000)) });
    const wo = s.createWorkOrder(NEW);
    let prev = wo.state as string;
    const expectedTo = ["triage", "spec_drafting", "awaiting_spec_approval", "test_authoring", "exploring", "planning", "implementing", "integrating", "reviewing", "delivering", "awaiting_merge", "done"];
    HAPPY.forEach(([type, payload], i) => {
      const r = s.applyTransition(wo.id, type, payload, { actor: i === 3 || i === 11 ? "human" : "system" });
      expect(r.wo.state).toBe(expectedTo[i]);
      expect(r.wo.version).toBe(i + 2);
      expect(r.event).toMatchObject({ woId: wo.id, seq: i + 1, type, fromState: prev, toState: expectedTo[i] });
      expect(r.decision.to).toBe(expectedTo[i]);
      prev = r.wo.state;
    });
    const events = s.listEvents(wo.id);
    expect(events.map((e) => e.seq)).toEqual(HAPPY.map((_, i) => i + 1));
    expect(events.map((e) => e.type)).toEqual(HAPPY.map(([ty]) => ty));
    expect(events[0]!.fromState).toBe("created");
    for (let i = 1; i < events.length; i++) expect(events[i]!.fromState).toBe(events[i - 1]!.toState);
    expect(events[3]!.actor).toBe("human");
    expect(events[3]!.payload).toEqual({ by: "alice", specVersion: 1 });
    expect(events[11]!.toState).toBe("done");
    const final = s.getWorkOrder(wo.id)!;
    expect(final).toMatchObject({ state: "done", kind: "bug", size: "s", version: 13 });
    expect(final.updatedAt > final.createdAt).toBe(true);
    // terminal: nothing more allowed
    expect(() => s.applyTransition(wo.id, "cancel", { by: "x" })).toThrow(IllegalTransition);
    expect(s.listEvents(wo.id, { afterSeq: 11 })).toHaveLength(1);
  });

  it("seq is per work order", () => {
    const s = mem();
    const a = s.createWorkOrder(NEW);
    const b = s.createWorkOrder(NEW);
    s.applyTransition(a.id, "started", {});
    s.applyTransition(a.id, "triage_completed", { kind: "bug", size: "xs", route: "single" });
    s.applyTransition(b.id, "started", {});
    expect(s.listEvents(a.id).map((e) => e.seq)).toEqual([1, 2]);
    expect(s.listEvents(b.id).map((e) => e.seq)).toEqual([1]);
  });

  it("applies defaults from the payload schema to the stored event", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    s.applyTransition(wo.id, "started", { extra: 1 });
    expect(s.listEvents(wo.id)[0]!.payload).toEqual({ extra: 1 });
  });

  it("illegal transition leaves state and events unchanged", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    expect(() => s.applyTransition(wo.id, "merged", { by: "x" })).toThrow(IllegalTransition);
    expect(s.getWorkOrder(wo.id)).toEqual(wo);
    expect(s.listEvents(wo.id)).toEqual([]);
    // and a subsequent legal one still works at seq 1
    expect(s.applyTransition(wo.id, "started", {}).event.seq).toBe(1);
  });

  it("invalid payload leaves state and events unchanged", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    s.applyTransition(wo.id, "started", {});
    const before = s.getWorkOrder(wo.id)!;
    expect(() => s.applyTransition(wo.id, "triage_completed", { kind: "bug" })).toThrow(InvalidPayload);
    expect(() => s.applyTransition(wo.id, "triage_completed", { kind: "nonsense", size: "s", route: "single" })).toThrow(InvalidPayload);
    expect(s.getWorkOrder(wo.id)).toEqual(before);
    expect(s.listEvents(wo.id)).toHaveLength(1);
    expect(() => s.applyTransition(wo.id, "no_such_event" as EventType, {})).toThrow(InvalidPayload);
  });

  it("unknown work order throws NotFoundError", () => {
    const s = mem();
    expect(() => s.applyTransition("wo_nope", "started", {})).toThrow(NotFoundError);
  });

  it("rejects a version mismatch and writes nothing; accepts the right version", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    expect(() => s.applyTransition(wo.id, "started", {}, { expectedVersion: 7 })).toThrow(VersionConflict);
    expect(s.getWorkOrder(wo.id)).toEqual(wo);
    expect(s.listEvents(wo.id)).toEqual([]);
    const r = s.applyTransition(wo.id, "started", {}, { expectedVersion: 1 });
    expect(r.wo.version).toBe(2);
    // stale token now fails
    expect(() => s.applyTransition(wo.id, "triage_completed", { kind: "bug", size: "s", route: "single" }, { expectedVersion: 1 })).toThrow(VersionConflict);
    expect(s.getWorkOrder(wo.id)!.state).toBe("triage");
  });

  it("two store handles on one file: stale expectedVersion from the loser is rejected", () => {
    const a = file();
    const b = openStore(join(dir, "factory.db"));
    open.push(b);
    const wo = a.createWorkOrder(NEW);
    const seenByB = b.getWorkOrder(wo.id)!;
    a.applyTransition(wo.id, "started", {}, { expectedVersion: seenByB.version });
    expect(() => b.applyTransition(wo.id, "started", {}, { expectedVersion: seenByB.version })).toThrow(VersionConflict);
    expect(b.listEvents(wo.id)).toHaveLength(1);
  });

  it("a failure after the WO update rolls the WO update back too", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    s.raw.exec("CREATE TRIGGER boom BEFORE INSERT ON events WHEN NEW.type = 'started' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    expect(() => s.applyTransition(wo.id, "started", {})).toThrow(/boom/);
    expect(s.getWorkOrder(wo.id)).toEqual(wo); // state, version, updatedAt all untouched
    expect(s.listEvents(wo.id)).toEqual([]);
    s.raw.exec("DROP TRIGGER boom");
    const r = s.applyTransition(wo.id, "started", {});
    expect(r.event.seq).toBe(1);
    expect(r.wo.version).toBe(2);
  });

  it("a duplicate (wo_id, seq) is rejected by the schema and rolls back", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    // Forcing the same (wo_id, seq) through raw SQL must hit the UNIQUE constraint.
    s.applyTransition(wo.id, "started", {});
    expect(() =>
      s.raw.prepare("INSERT INTO events (wo_id, seq, type, from_state, to_state, actor, payload, at) VALUES (?, 1, 'x', NULL, NULL, 'system', '{}', 'now')").run(wo.id),
    ).toThrow(/UNIQUE/i);
    expect(s.listEvents(wo.id)).toHaveLength(1);
  });

  it("the store stays usable after a rolled-back transaction", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    for (let i = 0; i < 3; i++) expect(() => s.applyTransition(wo.id, "merged", { by: "x" })).toThrow();
    expect(s.applyTransition(wo.id, "started", {}).wo.state).toBe("triage");
  });
});

describe("append-only events", () => {
  it("raw UPDATE and DELETE on events throw", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    s.applyTransition(wo.id, "started", {});
    expect(() => s.raw.exec("UPDATE events SET type = 'hacked'")).toThrow(/append-only/);
    expect(() => s.raw.exec("UPDATE events SET payload = '{}' WHERE wo_id = '" + wo.id + "'")).toThrow(/append-only/);
    expect(() => s.raw.exec("DELETE FROM events")).toThrow(/append-only/);
    expect(() => s.raw.exec("DELETE FROM events WHERE seq = 1")).toThrow(/append-only/);
    const events = s.listEvents(wo.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("started");
  });
});

describe("persistence across reload", () => {
  it("counters, state, resume info and events survive close + reopen", () => {
    const a = file();
    const id = toImplementing(a);
    failIntegration(a, id);
    failIntegration(a, id);
    failIntegration(a, id);
    a.applyTransition(id, "escalate", { reason: "stuck" }, { actor: "model" });
    const before = a.getWorkOrder(id)!;
    expect(before.counters.integrationRetries).toBe(3);
    expect(before.state).toBe("escalated");
    const nEvents = a.listEvents(id).length;
    a.close();

    const b = file();
    const after = b.getWorkOrder(id)!;
    expect(after).toEqual(before);
    expect(after.counters.integrationRetries).toBe(3);
    expect(after.escalationReason).toBe("stuck");
    expect(after.resumeState).toBe("implementing");
    expect(b.listEvents(id)).toHaveLength(nEvents);
    // and it keeps accepting transitions with seq continuing
    expect(b.applyTransition(id, "resume", { by: "alice" }).event.seq).toBe(nEvents + 1);
    // schema creation is idempotent across reopen
    expect(b.listWorkOrders()).toHaveLength(1);
  });

  it("file DB uses WAL and foreign keys", () => {
    const s = file();
    expect((s.raw.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    expect((s.raw.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
    expect(() => s.putArtifact("wo_missing", "spec", {})).toThrow();
  });
});

describe("escalation and resume", () => {
  it("escalate records reason + resumeState; resume restores state, clears reason, resets counters", () => {
    const s = mem();
    const id = toImplementing(s);
    failIntegration(s, id);
    failIntegration(s, id);
    expect(s.getWorkOrder(id)!.counters.integrationRetries).toBe(2);

    const e = s.applyTransition(id, "escalate", { reason: "need human" }, { actor: "model" });
    expect(e.wo).toMatchObject({ state: "escalated", escalationReason: "need human", resumeState: "implementing" });
    expect(e.wo.counters.integrationRetries).toBe(2); // escalation itself keeps counters
    expect(e.event).toMatchObject({ type: "escalate", fromState: "implementing", toState: "escalated" });
    expect(() => s.applyTransition(id, "escalate", { reason: "again" })).toThrow(IllegalTransition);

    const r = s.applyTransition(id, "resume", { by: "alice", note: "fixed env" }, { actor: "human" });
    expect(r.wo).toMatchObject({
      state: "implementing",
      escalationReason: null,
      resumeState: null,
      counters: { rework: 0, integrationRetries: 0, testAuthorRetries: 0, specRevisions: 0 },
    });
    expect(r.event).toMatchObject({ fromState: "escalated", toState: "implementing", actor: "human" });
    // kind/size decided earlier are retained
    expect(r.wo.kind).toBe("bug");
  });

  it("budget exhaustion escalates via decide() and persists the reason", () => {
    const s = mem();
    const id = toImplementing(s);
    const limits = { maxRework: 3, maxIntegrationRetries: 1, maxTestAuthorRetries: 3, maxSpecRevisions: 3 };
    failIntegration(s, id, limits);
    const r = failIntegration(s, id, limits);
    expect(r.wo.state).toBe("escalated");
    expect(r.wo.escalationReason).toMatch(/integration failed 2 times/);
    expect(r.wo.resumeState).toBe("integrating");
    expect(s.getWorkOrder(id)!.escalationReason).toBe(r.wo.escalationReason);
  });

  it("resume can override the target state; cancel works from escalated", () => {
    const s = mem();
    const id = toImplementing(s);
    s.applyTransition(id, "implementation_failed", { taskId: "T1", reason: "boom" });
    expect(s.getWorkOrder(id)!.state).toBe("escalated");
    expect(s.getWorkOrder(id)!.escalationReason).toMatch(/T1 failed/);
    const r = s.applyTransition(id, "resume", { by: "alice", to: "planning" });
    expect(r.wo.state).toBe("planning");

    const id2 = toImplementing(s);
    s.applyTransition(id2, "escalate", { reason: "x" });
    expect(s.applyTransition(id2, "cancel", { by: "alice" }).wo.state).toBe("cancelled");
  });

  it("failed resume leaves the work order escalated with its reason", () => {
    const s = mem();
    const id = toImplementing(s);
    s.applyTransition(id, "escalate", { reason: "x" });
    expect(() => s.applyTransition(id, "resume", { by: "a", to: "done" })).toThrow(IllegalTransition);
    expect(s.getWorkOrder(id)).toMatchObject({ state: "escalated", escalationReason: "x", resumeState: "implementing" });
  });

  it("triage sets kind and size; decompose route goes to awaiting_decomposition_approval", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    s.applyTransition(wo.id, "started", {});
    const r = s.applyTransition(wo.id, "triage_completed", { kind: "module", size: "xl", route: "decompose" });
    expect(r.wo).toMatchObject({ state: "awaiting_decomposition_approval", kind: "module", size: "xl" });
  });
});

describe("artifacts", () => {
  it("versions monotonically per (woId, kind); get latest or specific", () => {
    const s = mem();
    const a = s.createWorkOrder(NEW);
    const b = s.createWorkOrder(NEW);
    expect(s.getArtifact(a.id, "spec")).toBeUndefined();
    expect(s.putArtifact(a.id, "spec", { v: "one" }).version).toBe(1);
    expect(s.putArtifact(a.id, "spec", { v: "two" }).version).toBe(2);
    expect(s.putArtifact(a.id, "plan", { p: 1 }).version).toBe(1);
    expect(s.putArtifact(b.id, "spec", { other: true }).version).toBe(1);
    expect(s.putArtifact(a.id, "spec", { v: "three" }).version).toBe(3);

    expect(s.getArtifact(a.id, "spec")).toMatchObject({ version: 3, body: { v: "three" } });
    expect(s.getArtifact(a.id, "spec", 1)).toMatchObject({ version: 1, body: { v: "one" } });
    expect(s.getArtifact(a.id, "spec", 9)).toBeUndefined();
    expect(s.getArtifact(b.id, "spec")!.body).toEqual({ other: true });
    expect(s.listArtifacts(a.id).map((x) => `${x.kind}@${x.version}`)).toEqual(["plan@1", "spec@1", "spec@2", "spec@3"]);
    expect(s.listArtifacts(a.id, "spec")).toHaveLength(3);
    expect(s.listArtifacts("wo_none")).toEqual([]);
  });

  it("validates the body with a caller-supplied zod schema and stores nothing on failure", () => {
    const s = mem();
    const wo = s.createWorkOrder(NEW);
    const ok = { tasks: [{ id: "T1", goal: "g", filesWhitelist: ["src/a.ts"] }] };
    const stored = s.putArtifact(wo.id, "plan", ok, { schema: PlanSchema as unknown as z.ZodType<typeof ok, any, any> });
    expect(stored.body.tasks[0]).toMatchObject({ id: "T1", deps: [], checks: [], covers: [] }); // defaults applied
    expect(() => s.putArtifact(wo.id, "plan", { tasks: [] }, { schema: PlanSchema as unknown as z.ZodType<any, any, any> })).toThrow();
    expect(s.listArtifacts(wo.id, "plan")).toHaveLength(1);
    expect(s.putArtifact(wo.id, "plan", { tasks: [{ id: "T2", goal: "g", filesWhitelist: ["x"] }] }).version).toBe(2);
  });

  it("is persisted across reload and rejects unknown work orders", () => {
    const a = file();
    const wo = a.createWorkOrder(NEW);
    a.putArtifact(wo.id, "receipt", { branch: "b" });
    a.close();
    const b = file();
    expect(b.getArtifact(wo.id, "receipt")).toMatchObject({ version: 1, body: { branch: "b" } });
    expect(() => b.putArtifact("wo_nope", "spec", {})).toThrow();
  });
});

describe("attempts", () => {
  it("records, updates and lists candidate attempts", () => {
    let t = Date.parse("2026-01-01T00:00:00.000Z");
    const s = mem({ now: () => new Date((t += 1000)) });
    const wo = s.createWorkOrder(NEW);
    const a1 = s.recordAttempt({ woId: wo.id, taskId: "T1", candidateId: "c1", model: "m-a" });
    const a2 = s.recordAttempt({ woId: wo.id, taskId: "T1", candidateId: "c2", model: "m-b", detail: { note: "x" } });
    const a3 = s.recordAttempt({ woId: wo.id, taskId: "T2", candidateId: "c1", model: "m-a" });
    expect(a1).toMatchObject({ status: "running", tokensIn: 0, tokensOut: 0, usd: 0, finishedAt: null });
    expect(a2.detail).toEqual({ note: "x" });
    expect(a1.detail).toBeUndefined();

    const u = s.updateAttempt(a1.id, { status: "passed", tokensIn: 100, tokensOut: 50, usd: 0.0123, detail: { gates: ["ok"] } });
    expect(u).toMatchObject({ status: "passed", tokensIn: 100, tokensOut: 50, usd: 0.0123, detail: { gates: ["ok"] } });
    expect(u.finishedAt).not.toBeNull();
    expect(u.finishedAt! > u.startedAt).toBe(true);
    // partial update keeps the rest
    expect(s.updateAttempt(a1.id, { status: "selected" })).toMatchObject({ tokensIn: 100, usd: 0.0123, detail: { gates: ["ok"] }, status: "selected" });

    expect(s.listAttempts(wo.id).map((a) => a.id)).toEqual([a1.id, a2.id, a3.id]);
    expect(s.listAttempts(wo.id, { taskId: "T1" }).map((a) => a.candidateId)).toEqual(["c1", "c2"]);
    expect(s.getAttempt(a2.id)!.status).toBe("running");
    expect(() => s.updateAttempt(9999, { status: "failed" })).toThrow(NotFoundError);
    expect(() => s.recordAttempt({ woId: "wo_nope", taskId: "T", candidateId: "c", model: "m" })).toThrow();
    expect(() => s.updateAttempt(a2.id, { status: "bogus" as never })).toThrow();
  });
});

describe("leases", () => {
  function clock(start = Date.parse("2026-01-01T00:00:00.000Z")) {
    let t = start;
    return { now: () => new Date(t), advance: (ms: number) => void (t += ms), get t() { return t; } };
  }

  it("acquire, contention, expiry takeover, renew, release", () => {
    const c = clock();
    const s = mem({ now: c.now });

    const l1 = s.acquireLease("wo:1", "alice", 10_000);
    expect(l1).toMatchObject({ key: "wo:1", owner: "alice" });
    expect(l1!.expiresAt).toBe(new Date(c.t + 10_000).toISOString());

    // contention while unexpired
    expect(s.acquireLease("wo:1", "bob", 10_000)).toBeNull();
    expect(s.getLease("wo:1")!.owner).toBe("alice");
    // different key is independent
    expect(s.acquireLease("wo:2", "bob", 10_000)).not.toBeNull();

    // renew: only owner
    c.advance(5_000);
    expect(s.renewLease("wo:1", "bob", 10_000)).toBeNull();
    const renewed = s.renewLease("wo:1", "alice", 10_000);
    expect(renewed!.expiresAt).toBe(new Date(c.t + 10_000).toISOString());
    expect(renewed!.acquiredAt).toBe(l1!.acquiredAt);

    // original expiry (t0+10s) has passed but renewal holds the lease until t0+15s
    c.advance(6_000);
    expect(s.acquireLease("wo:1", "bob", 10_000)).toBeNull();

    // exactly at expiry the lease is expired (takeover allowed)
    c.advance(4_000);
    expect(Date.parse(s.getLease("wo:1")!.expiresAt)).toBe(c.t);
    const taken = s.acquireLease("wo:1", "bob", 10_000);
    expect(taken).toMatchObject({ owner: "bob" });

    // old owner can no longer renew or release
    expect(s.renewLease("wo:1", "alice", 10_000)).toBeNull();
    expect(s.releaseLease("wo:1", "alice")).toBe(false);
    expect(s.getLease("wo:1")!.owner).toBe("bob");

    // release by owner frees it
    expect(s.releaseLease("wo:1", "bob")).toBe(true);
    expect(s.getLease("wo:1")).toBeUndefined();
    expect(s.releaseLease("wo:1", "bob")).toBe(false);
    expect(s.acquireLease("wo:1", "alice", 1_000)).toMatchObject({ owner: "alice" });
  });

  it("an expired lease cannot be renewed by its former owner", () => {
    const c = clock();
    const s = mem({ now: c.now });
    s.acquireLease("k", "alice", 1_000);
    c.advance(1_000);
    expect(s.renewLease("k", "alice", 1_000)).toBeNull();
  });

  it("same owner re-acquiring extends without losing acquiredAt", () => {
    const c = clock();
    const s = mem({ now: c.now });
    const a = s.acquireLease("k", "alice", 10_000)!;
    c.advance(1_000);
    const b = s.acquireLease("k", "alice", 10_000)!;
    expect(b.acquiredAt).toBe(a.acquiredAt);
    expect(b.expiresAt).toBe(new Date(c.t + 10_000).toISOString());
  });

  it("rejects non-positive ttl", () => {
    const s = mem();
    expect(() => s.acquireLease("k", "a", 0)).toThrow(RangeError);
    expect(() => s.renewLease("k", "a", -1)).toThrow(RangeError);
  });

  it("two Store handles on one file DB cannot both acquire the lease", () => {
    const c = clock();
    const a = file({ now: c.now });
    const b = openStore(join(dir, "factory.db"), { now: c.now });
    open.push(b);
    const la = a.acquireLease("repo:1", "worker-a", 30_000);
    const lb = b.acquireLease("repo:1", "worker-b", 30_000);
    expect(la).not.toBeNull();
    expect(lb).toBeNull();
    expect(b.getLease("repo:1")!.owner).toBe("worker-a");
    // after expiry B can take over and A is locked out
    c.advance(30_001);
    expect(b.acquireLease("repo:1", "worker-b", 30_000)).toMatchObject({ owner: "worker-b" });
    expect(a.acquireLease("repo:1", "worker-a", 30_000)).toBeNull();
    expect(a.renewLease("repo:1", "worker-a", 30_000)).toBeNull();
    expect(b.releaseLease("repo:1", "worker-b")).toBe(true);
    expect(a.acquireLease("repo:1", "worker-a", 30_000)).not.toBeNull();
  });
});

describe("keepLease (run 5: a blocked event loop let the lease expire with no other runner)", () => {
  it("renews a live lease, re-acquires an expired one nobody took, and fails once another runner holds it", async () => {
    const { keepLease } = await import("../src/pipeline/orchestrator.ts");
    const c = { t: Date.parse("2026-01-01T00:00:00.000Z"), now: () => new Date(c.t), advance: (ms: number) => (c.t += ms) };
    const s = mem({ now: c.now });
    s.acquireLease("wo:1", "alice", 1_000);
    expect(keepLease(s, "wo:1", "alice", 1_000)).toBe(true);
    c.advance(5_000); // expired, nobody else took it
    expect(keepLease(s, "wo:1", "alice", 1_000)).toBe(true);
    expect(s.getLease("wo:1")!.owner).toBe("alice");
    c.advance(5_000);
    expect(s.acquireLease("wo:1", "bob", 1_000)).toMatchObject({ owner: "bob" });
    expect(keepLease(s, "wo:1", "alice", 1_000)).toBe(false);
  });
});
