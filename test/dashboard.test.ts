import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startDashboard } from "../src/dashboard/server.ts";
import { renderPage } from "../src/dashboard/page.ts";
import { leaseKey } from "../src/pipeline/orchestrator.ts";
import { makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";

const SECRET = "sk-abcdef0123456789abcdef";
const ENV_SECRET = "zz-env-secret-value-98765";
const SPEC = { problem: "p", acceptance: [{ id: "AC-1", given: "g", when: "w", then: "t" }], outOfScope: [], affectedAreas: [], openQuestions: [] };

let fx: Fixture;
const running: Array<{ close(): Promise<void> }> = [];
let prevEnv: string | undefined;

beforeAll(async () => {
  prevEnv = process.env.FAKE_KEY;
  process.env.FAKE_KEY = ENV_SECRET;
  fx = await makeFixture();
});
afterAll(() => {
  if (prevEnv === undefined) delete process.env.FAKE_KEY;
  else process.env.FAKE_KEY = prevEnv;
  fx.cleanup();
});
afterEach(async () => {
  while (running.length) await running.pop()!.close();
});

async function start(opts: Parameters<typeof startDashboard>[1] = {}) {
  const d = await startDashboard(fx.deps, { port: 0, ...opts });
  running.push(d);
  return d;
}

const T = (id: string, type: any, payload: Record<string, unknown> = {}, actor: "system" | "human" | "model" = "system") => fx.store.applyTransition(id, type, payload, { actor });
let n = 0;
const mk = (title?: string) => fx.newWorkOrder({ title: title ?? `dash wo ${++n}` });
function toSpecApproval(id: string): void {
  T(id, "started");
  T(id, "triage_completed", { kind: "bug", size: "s", route: "single" });
  fx.store.putArtifact(id, "spec", SPEC);
  T(id, "spec_drafted", { specVersion: 1 });
}
function toAwaitingMerge(id: string): void {
  toSpecApproval(id);
  T(id, "spec_approved", { by: "x", specVersion: 1 }, "human");
  T(id, "tests_authored", { testFiles: ["test/a.test.js"] });
  T(id, "exploration_completed", { skipped: true });
  T(id, "plan_validated", { taskCount: 1 });
  T(id, "implementation_completed", { tasks: 1 });
  T(id, "integration_passed");
  T(id, "review_passed");
  T(id, "delivered", { branch: `factory-delivery/${id}`, headSha: "abc123" });
}
const state = (id: string) => fx.store.getWorkOrder(id)!.state;

const POST = (body: unknown = {}, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", "x-factory-action": "1", ...headers },
  body: JSON.stringify(body),
});

/** Every response body we fetch is collected here for the secret scan. */
const seen: string[] = [];
async function get(base: string, p: string, init?: RequestInit): Promise<{ status: number; headers: Headers; text: string; json: any }> {
  const r = await fetch(base + p, init);
  const text = await r.text();
  seen.push(text);
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: r.status, headers: r.headers, text, json };
}

describe("startup", () => {
  it("binds loopback on an ephemeral port and serves /healthz; close() releases the port", async () => {
    const d = await startDashboard(fx.deps, { port: 0 });
    expect(d.port).toBeGreaterThan(0);
    expect(d.url).toBe(`http://127.0.0.1:${d.port}`);
    const r = await get(d.url, "/healthz");
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    await d.close();
    // the port is free again: we can listen on it
    await new Promise<void>((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(d.port, "127.0.0.1", () => s.close(() => resolve()));
    });
    await expect(fetch(d.url + "/healthz")).rejects.toBeTruthy();
  });

  it("refuses non-loopback hosts unless allowRemote", async () => {
    await expect(startDashboard(fx.deps, { port: 0, host: "0.0.0.0" })).rejects.toThrow(/loopback|allowRemote/);
    await expect(startDashboard(fx.deps, { port: 0, host: "192.168.1.5" })).rejects.toThrow(/allowRemote/);
    const d = await startDashboard(fx.deps, { port: 0, host: "0.0.0.0", allowRemote: true });
    running.push(d);
    expect(d.port).toBeGreaterThan(0);
  });

  it("rejects when the port is already taken (no hang)", async () => {
    const d = await start();
    await expect(startDashboard(fx.deps, { port: d.port })).rejects.toThrow();
  });
});

describe("read API", () => {
  it("lists work orders with needs/usage/lease", async () => {
    const a = mk("alpha needs spec");
    toSpecApproval(a.id);
    const b = mk("beta running");
    T(b.id, "started");
    fx.store.recordAttempt({ woId: a.id, taskId: "spec", candidateId: "m1", model: "fake/coder-a", status: "passed", tokensIn: 100, tokensOut: 50, usd: 0.25 });
    fx.store.acquireLease(leaseKey(b.id), "runner-1", 60_000);
    const d = await start();
    const r = await get(d.url, "/api/work-orders");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    const ra = r.json.find((w: any) => w.id === a.id);
    const rb = r.json.find((w: any) => w.id === b.id);
    expect(ra).toMatchObject({ repo: "client", title: "alpha needs spec", state: "awaiting_spec_approval", kind: "bug", size: "s", needs: "human", lease: null });
    expect(ra.usage).toEqual({ tokensIn: 100, tokensOut: 50, usd: 0.25 });
    expect(ra).toHaveProperty("counters");
    expect(ra).toHaveProperty("updatedAt");
    expect(ra).toHaveProperty("escalationReason");
    expect(rb.needs).toBe("running");
    expect(rb.lease).toBe("runner-1");
    fx.store.releaseLease(leaseKey(b.id), "runner-1");
  });

  it("module -> task family: list carries parent, order and blockers; detail lists the children", async () => {
    const parent = mk("module parent");
    const c1 = fx.store.createWorkOrder({ repoId: "client", title: "task one", intent: "first part of the module", parentId: parent.id });
    const c2 = fx.store.createWorkOrder({ repoId: "client", title: "task two", intent: "second part, needs the first", parentId: parent.id });
    fx.store.putArtifact(c1.id, "deps", { dependsOnWoIds: [], index: 0, parentId: parent.id });
    fx.store.putArtifact(c2.id, "deps", { dependsOnWoIds: [c1.id], index: 1, parentId: parent.id });
    T(c2.id, "started");
    const d = await start();
    const list = (await get(d.url, "/api/work-orders")).json;
    const r1 = list.find((w: any) => w.id === c1.id), r2 = list.find((w: any) => w.id === c2.id), rp = list.find((w: any) => w.id === parent.id);
    expect(rp).toMatchObject({ parentId: null, depIndex: null, dependsOn: [], blockedBy: [] });
    expect(r1).toMatchObject({ parentId: parent.id, depIndex: 0, dependsOn: [], blockedBy: [] });
    expect(r2).toMatchObject({ parentId: parent.id, depIndex: 1, dependsOn: [c1.id], blockedBy: [c1.id] });
    const det = (await get(d.url, `/api/work-orders/${parent.id}`)).json;
    expect(det.children.map((c: any) => c.id)).toEqual([c1.id, c2.id]);
    expect(det.family).toMatchObject({ total: 2, done: 0, blocked: 1 });
    const kid = (await get(d.url, `/api/work-orders/${c2.id}`)).json;
    expect(kid.deps).toEqual({ index: 1, dependsOn: [c1.id], blockedBy: [c1.id] });
    expect(kid.children).toEqual([]);
    expect(kid.family).toBeNull();
  });

  it("needs covers escalated / done / cancelled", async () => {
    const e = mk();
    T(e.id, "started");
    T(e.id, "escalate", { reason: "boom" });
    const c = mk();
    T(c.id, "cancel", { by: "x" }, "human");
    const d = await start();
    const r = await get(d.url, "/api/work-orders");
    expect(r.json.find((w: any) => w.id === e.id)).toMatchObject({ needs: "escalated", escalationReason: "boom" });
    expect(r.json.find((w: any) => w.id === c.id).needs).toBe("cancelled");
  });

  it("detail: allowedEvents, artifacts summarised, per-task attempts", async () => {
    const w = mk("detail wo");
    toSpecApproval(w.id);
    fx.store.putArtifact(w.id, "plan", { tasks: [{ id: "T1", goal: "fix slug", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers: ["AC-1"] }] });
    fx.store.putArtifact(w.id, "integration", { branch: "b", worktree: "C:/secret/path/wt", baseSha: "a", headSha: "b", coderModels: ["fake/coder-a"], passed: true, gates: [{ name: "unit", status: "pass", required: true, durationMs: 12 }] });
    fx.store.putArtifact(w.id, "review", { verdict: "pass", findings: [], route: { taskIds: [] } });
    fx.store.recordAttempt({ woId: w.id, taskId: "T1", candidateId: "c1", model: "fake/coder-a", status: "selected", tokensIn: 10, tokensOut: 5, usd: 0.01 });
    fx.store.recordAttempt({ woId: w.id, taskId: "T1", candidateId: "c2", model: "fake/coder-b", status: "failed", tokensIn: 20, tokensOut: 7, usd: 0.02 });
    const d = await start();
    const r = await get(d.url, `/api/work-orders/${w.id}`);
    expect(r.status).toBe(200);
    const j = r.json;
    expect(j.workOrder).toMatchObject({ id: w.id, title: "detail wo", state: "awaiting_spec_approval" });
    expect(j.needs).toBe("human");
    expect(j.allowedEvents).toEqual(expect.arrayContaining(["spec_approved", "spec_rejected", "cancel"]));
    expect(j.actions).toBe(false);
    expect(j.spec).toMatchObject({ version: 1, problem: "p" });
    expect(j.spec.acceptance).toHaveLength(1);
    expect(j.plan.tasks[0]).toMatchObject({ id: "T1", goal: "fix slug" });
    expect(j.integration).toMatchObject({ passed: true, headSha: "b" });
    expect(j.integration.gates[0]).toMatchObject({ name: "unit", status: "pass", required: true });
    expect(j.review).toMatchObject({ verdict: "pass" });
    const t1 = j.tasks.find((t: any) => t.taskId === "T1");
    expect(t1.attempts).toHaveLength(2);
    expect(t1.attempts[0]).toMatchObject({ model: "fake/coder-a", status: "selected", tokensIn: 10, tokensOut: 5, usd: 0.01 });
    expect(t1.usd).toBeCloseTo(0.03);
    expect(j.usage.usd).toBeCloseTo(0.03);
    // local worktree paths are not part of the summary
    expect(r.text).not.toContain("C:/secret/path");
  });

  it("events and attempts endpoints", async () => {
    const w = mk();
    toSpecApproval(w.id);
    fx.store.recordAttempt({ woId: w.id, taskId: "spec", candidateId: "m1", model: "fake/reviewer-m", status: "passed", tokensIn: 1, tokensOut: 2, usd: 0.5, detail: { raw: "x".repeat(10) } });
    const d = await start();
    const ev = await get(d.url, `/api/work-orders/${w.id}/events`);
    expect(ev.status).toBe(200);
    expect(ev.json.map((e: any) => e.type)).toEqual(["started", "triage_completed", "spec_drafted"]);
    expect(ev.json[0]).toMatchObject({ seq: 1, actor: "system", toState: "triage" });
    const at = await get(d.url, `/api/work-orders/${w.id}/attempts`);
    expect(at.status).toBe(200);
    expect(at.json).toHaveLength(1);
    expect(at.json[0]).toMatchObject({ taskId: "spec", model: "fake/reviewer-m", usd: 0.5 });
  });

  it("summary: per-state counts, totals, per-model table, awaiting-human list", async () => {
    const d = await start();
    const r = await get(d.url, "/api/summary");
    expect(r.status).toBe(200);
    const s = r.json;
    const all = fx.store.listWorkOrders();
    expect(Object.values(s.byState).reduce((a: number, b: any) => a + b, 0)).toBe(all.length);
    expect(s.total).toBe(all.length);
    expect(s.actions).toBe(false);
    expect(s.usage.usd).toBeGreaterThan(0);
    const m = s.models.find((x: any) => x.model === "fake/coder-a");
    expect(m).toMatchObject({ calls: expect.any(Number), tokensIn: expect.any(Number), tokensOut: expect.any(Number), usd: expect.any(Number) });
    expect(s.awaitingHuman.length).toBeGreaterThan(0);
    expect(s.awaitingHuman[0]).toMatchObject({ id: expect.stringMatching(/^wo_/), state: expect.any(String), title: expect.any(String) });
  });

  it("unknown routes 404, bad ids 400, unknown ids 404, responses are JSON", async () => {
    const d = await start();
    expect((await get(d.url, "/api/nope")).status).toBe(404);
    expect((await get(d.url, "/api/work-orders/..%2F..%2Fetc")).status).toBe(400);
    expect((await get(d.url, "/api/work-orders/WO_UPPER")).status).toBe(400);
    expect((await get(d.url, "/api/work-orders/wo_doesnotexist")).status).toBe(404);
    expect((await get(d.url, "/api/work-orders/wo_doesnotexist/events")).status).toBe(404);
    const r = await get(d.url, "/api/work-orders/wo_doesnotexist");
    expect(r.json.error).toBeTruthy();
  });
});

describe("receipt + transcripts", () => {
  it("receipt 404 then present and redacted; transcripts list names and sizes only", async () => {
    const w = mk();
    const d = await start();
    expect((await get(d.url, `/api/work-orders/${w.id}/receipt`)).status).toBe(404);
    const dir = path.join(fx.paths.receiptsDir, w.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "receipt.md"), `# Receipt\n\nkey used: ${SECRET}\nenv echoed: ${ENV_SECRET}\nall good\n`);
    const r = await get(d.url, `/api/work-orders/${w.id}/receipt`);
    expect(r.status).toBe(200);
    expect(r.json.text).toContain("# Receipt");
    expect(r.json.text).toContain("all good");
    expect(r.text).not.toContain(SECRET);
    expect(r.text).not.toContain(ENV_SECRET);

    expect((await get(d.url, `/api/work-orders/${w.id}/transcripts`)).json).toEqual([]);
    const td = path.join(fx.paths.transcriptsDir, w.id);
    fs.mkdirSync(td, { recursive: true });
    fs.writeFileSync(path.join(td, "T1-c1.jsonl"), `{"secret":"${SECRET}"}\n`);
    const t = await get(d.url, `/api/work-orders/${w.id}/transcripts`);
    expect(t.status).toBe(200);
    expect(t.json).toEqual([{ name: "T1-c1.jsonl", size: fs.statSync(path.join(td, "T1-c1.jsonl")).size }]);
    expect(t.text).not.toContain(SECRET);
  });
});

describe("read-only mode", () => {
  it("rejects every POST with 405 and does not change state", async () => {
    const w = mk();
    toSpecApproval(w.id);
    const d = await start();
    const r = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({}));
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET");
    expect(state(w.id)).toBe("awaiting_spec_approval");
    expect((await get(d.url, "/api/summary", POST({}))).status).toBe(405);
    expect((await get(d.url, "/", { method: "DELETE" })).status).toBe(405);
  });
});

describe("actions mode", () => {
  it("approve: spec gate with the latest spec version -> test_authoring; records a human event", async () => {
    const w = mk();
    toSpecApproval(w.id);
    fx.store.putArtifact(w.id, "spec", { ...SPEC, problem: "p2" }); // v2
    const d = await start({ actions: true, actor: "dash-op" });
    expect((await get(d.url, `/api/work-orders/${w.id}`)).json.actions).toBe(true);
    const r = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({}));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, id: w.id, from: "awaiting_spec_approval", to: "test_authoring" });
    expect(state(w.id)).toBe("test_authoring");
    const ev = fx.store.listEvents(w.id).at(-1)!;
    expect(ev).toMatchObject({ type: "spec_approved", actor: "human" });
    expect(ev.payload).toMatchObject({ by: "dash-op", specVersion: 2 });
  });

  it("approve honours `by` and handles decomposition approval", async () => {
    const w = mk();
    T(w.id, "started");
    T(w.id, "triage_completed", { kind: "feature", size: "xl", route: "decompose" });
    expect(state(w.id)).toBe("awaiting_decomposition_approval");
    const d = await start({ actions: true });
    // without a proposed split there is nothing to create: refused instead of a split with no tasks
    const none = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({ by: "alice" }));
    expect(none.status).toBe(409);
    expect(state(w.id)).toBe("awaiting_decomposition_approval");
    fx.store.putArtifact(w.id, "decomposition", { children: [{ title: "Part A", intent: "Part A: build it with its own tests", dependsOn: [] }] });
    const r = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({ by: "alice" }));
    expect(r.status).toBe(200);
    expect(fx.store.listEvents(w.id).at(-1)!.payload).toMatchObject({ by: "alice" });
    expect(state(w.id)).toBe("split");
    expect(fx.store.listWorkOrders().filter((x) => x.parentId === w.id).map((x) => x.title)).toEqual(["Part A"]);
  });

  it("approve in an illegal state -> 409 JSON without a stack or paths", async () => {
    const w = mk();
    T(w.id, "started");
    const d = await start({ actions: true });
    const r = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({}));
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/triage/);
    expect(r.text).not.toMatch(/\bat .*\.ts|node_modules|\\Users\\/);
    expect(state(w.id)).toBe("triage");
  });

  it("reject needs feedback (400) and works with it", async () => {
    const w = mk();
    toSpecApproval(w.id);
    const d = await start({ actions: true });
    expect((await get(d.url, `/api/work-orders/${w.id}/reject`, POST({}))).status).toBe(400);
    expect((await get(d.url, `/api/work-orders/${w.id}/reject`, POST({ feedback: "   " }))).status).toBe(400);
    expect((await get(d.url, `/api/work-orders/${w.id}/reject`, POST({ feedback: 42 }))).status).toBe(400);
    expect(state(w.id)).toBe("awaiting_spec_approval");
    const r = await get(d.url, `/api/work-orders/${w.id}/reject`, POST({ feedback: "needs edge cases" }));
    expect(r.status).toBe(200);
    expect(state(w.id)).toBe("spec_drafting");
    expect(fx.store.listEvents(w.id).at(-1)!.payload).toMatchObject({ feedback: "needs edge cases" });
  });

  it("merged / reject-merge only in awaiting_merge", async () => {
    const m = mk();
    toAwaitingMerge(m.id);
    const rm = mk();
    toAwaitingMerge(rm.id);
    const other = mk();
    toSpecApproval(other.id);
    const d = await start({ actions: true });
    expect((await get(d.url, `/api/work-orders/${other.id}/merged`, POST({}))).status).toBe(409);
    expect((await get(d.url, `/api/work-orders/${m.id}/merged`, POST({ sha: "not a sha!" }))).status).toBe(400);
    const r = await get(d.url, `/api/work-orders/${m.id}/merged`, POST({ sha: "abc1234" }));
    expect(r.status).toBe(200);
    expect(state(m.id)).toBe("done");
    expect((await get(d.url, `/api/work-orders/${rm.id}/reject-merge`, POST({}))).status).toBe(400);
    const r2 = await get(d.url, `/api/work-orders/${rm.id}/reject-merge`, POST({ feedback: "tests missing" }));
    expect(r2.status).toBe(200);
    expect(state(rm.id)).toBe("implementing");
  });

  it("resume + cancel", async () => {
    const e = mk();
    T(e.id, "started");
    T(e.id, "escalate", { reason: "stuck" });
    const c = mk();
    T(c.id, "started");
    const done = mk();
    T(done.id, "cancel", { by: "x" }, "human");
    const d = await start({ actions: true });
    expect((await get(d.url, `/api/work-orders/${c.id}/resume`, POST({}))).status).toBe(409);
    expect((await get(d.url, `/api/work-orders/${e.id}/resume`, POST({ to: "bogus" }))).status).toBe(400);
    const r = await get(d.url, `/api/work-orders/${e.id}/resume`, POST({ note: "fixed" }));
    expect(r.status).toBe(200);
    expect(state(e.id)).toBe("triage");
    expect((await get(d.url, `/api/work-orders/${c.id}/cancel`, POST({ reason: "dup" }))).status).toBe(200);
    expect(state(c.id)).toBe("cancelled");
    expect((await get(d.url, `/api/work-orders/${done.id}/cancel`, POST({}))).status).toBe(409);
  });

  it("run calls onRun for a runnable work order; 409 at human gates; without onRun it uses the run manager", async () => {
    const run = mk();
    T(run.id, "started");
    const gate = mk();
    toSpecApproval(gate.id);
    const calls: string[] = [];
    const d = await start({ actions: true, onRun: (id) => void calls.push(id) });
    const r = await get(d.url, `/api/work-orders/${run.id}/run`, POST({}));
    expect(r.status).toBe(202);
    expect(calls).toEqual([run.id]);
    expect((await get(d.url, `/api/work-orders/${gate.id}/run`, POST({}))).status).toBe(409);
    expect((await get(d.url, `/api/work-orders/wo_nonexistent/run`, POST({}))).status).toBe(404);
    expect(calls).toHaveLength(1);
    const ran: string[] = [];
    const d2 = await start({ actions: true, watch: false, runner: async (_deps, id) => (ran.push(id), { woId: id, stoppedBecause: "human_gate", state: "triage", steps: [] }) });
    expect((await get(d2.url, `/api/work-orders/${run.id}/run`, POST({}))).status).toBe(202);
    await vi.waitFor(() => expect(ran).toEqual([run.id]));
  });

  it("a throwing onRun is a 500 without leaking the message", async () => {
    const run = mk();
    T(run.id, "started");
    const d = await start({
      actions: true,
      onRun: () => {
        throw new Error("secret detail C:\\Users\\x");
      },
    });
    const r = await get(d.url, `/api/work-orders/${run.id}/run`, POST({}));
    expect(r.status).toBe(500);
    expect(r.text).not.toContain("secret detail");
  });

  it("missing X-Factory-Action -> 403; bad Origin -> 403; matching Origin ok; state untouched", async () => {
    const w = mk();
    toSpecApproval(w.id);
    const d = await start({ actions: true });
    const noHeader = await get(d.url, `/api/work-orders/${w.id}/approve`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(noHeader.status).toBe(403);
    const badHeaderValue = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({}, { "x-factory-action": "0" }));
    expect(badHeaderValue.status).toBe(403);
    const evil = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({}, { origin: "http://evil.example" }));
    expect(evil.status).toBe(403);
    const nullOrigin = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({}, { origin: "null" }));
    expect(nullOrigin.status).toBe(403);
    expect(state(w.id)).toBe("awaiting_spec_approval");
    const ok = await get(d.url, `/api/work-orders/${w.id}/approve`, POST({}, { origin: d.url }));
    expect(ok.status).toBe(200);
  });

  it("wrong Host header (DNS rebinding) -> 403 on any route", async () => {
    const d = await start({ actions: true });
    const status = await new Promise<number>((resolve, reject) => {
      const rq = http.request({ host: "127.0.0.1", port: d.port, path: "/api/summary", headers: { host: "evil.example:80" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      rq.on("error", reject);
      rq.end();
    });
    expect(status).toBe(403);
    // localhost alias on the right port is accepted
    expect((await get(`http://localhost:${d.port}`, "/healthz")).status).toBe(200);
  });

  it("id validation: malformed -> 400, unknown -> 404, unknown action -> 404", async () => {
    const d = await start({ actions: true });
    expect((await get(d.url, `/api/work-orders/bad-id/approve`, POST({}))).status).toBe(400);
    expect((await get(d.url, `/api/work-orders/WO_X/cancel`, POST({}))).status).toBe(400);
    expect((await get(d.url, `/api/work-orders/wo_unknown1/approve`, POST({}))).status).toBe(404);
    expect((await get(d.url, `/api/work-orders/wo_unknown1/explode`, POST({}))).status).toBe(404);
  });

  it("malformed JSON / non-object body -> 400", async () => {
    const w = mk();
    toSpecApproval(w.id);
    const d = await start({ actions: true });
    const bad = await get(d.url, `/api/work-orders/${w.id}/approve`, { method: "POST", headers: { "x-factory-action": "1", "content-type": "application/json" }, body: "{nope" });
    expect(bad.status).toBe(400);
    const arr = await get(d.url, `/api/work-orders/${w.id}/approve`, POST([1, 2]));
    expect(arr.status).toBe(400);
    expect(state(w.id)).toBe("awaiting_spec_approval");
  });

  it("body over 64KB -> 413 (declared and chunked)", async () => {
    const w = mk();
    toSpecApproval(w.id);
    const d = await start({ actions: true });
    const big = await get(d.url, `/api/work-orders/${w.id}/reject`, POST({ feedback: "x".repeat(70_000) }));
    expect(big.status).toBe(413);
    expect(state(w.id)).toBe("awaiting_spec_approval");
    // chunked (no content-length)
    const status = await new Promise<number>((resolve, reject) => {
      const rq = http.request({ host: "127.0.0.1", port: d.port, path: `/api/work-orders/${w.id}/reject`, method: "POST", headers: { "x-factory-action": "1", "content-type": "application/json", "transfer-encoding": "chunked" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      rq.on("error", (e: any) => (e?.code === "ECONNRESET" || e?.code === "EPIPE" ? resolve(413) : reject(e)));
      rq.write('{"feedback":"');
      for (let i = 0; i < 4; i++) rq.write("y".repeat(20_000));
      rq.end('"}');
    });
    expect(status).toBe(413);
  });
});

describe("page + headers", () => {
  it("serves HTML whose script nonce matches the CSP header; security headers set everywhere", async () => {
    const d = await start();
    const r = await get(d.url, "/");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    const nonce = /script-src[^;]*'nonce-([A-Za-z0-9+/=_-]+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).not.toContain("unsafe-inline");
    expect(r.text).toContain(`<script nonce="${nonce}">`);
    expect(r.text).not.toContain("%%NONCE%%");
    // inline event handlers / javascript: urls would be blocked by CSP anyway; make sure we do not ship them
    expect(r.text).not.toMatch(/\son[a-z]+\s*=/i);
    for (const p of ["/", "/api/summary", "/api/work-orders", "/healthz", "/api/nope"]) {
      const x = await get(d.url, p);
      expect(x.headers.get("cache-control"), p).toBe("no-store");
      expect(x.headers.get("x-content-type-options"), p).toBe("nosniff");
      expect(x.headers.get("content-security-policy"), p).toContain("frame-ancestors 'none'");
    }
    // nonce is per response
    const r2 = await get(d.url, "/");
    const nonce2 = /script-src[^;]*'nonce-([A-Za-z0-9+/=_-]+)'/.exec(r2.headers.get("content-security-policy")!)?.[1];
    expect(nonce2).not.toBe(nonce);
  });

  it("the page script never writes data through innerHTML or other HTML sinks", () => {
    const html = renderPage("TESTNONCE");
    for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "javascript:"]) expect(html, sink).not.toContain(sink);
    expect(html).toContain("textContent");
    expect(html).toContain("TESTNONCE");
    expect(html).toContain("aria-live");
    expect(html).toContain("X-Factory-Action");
    // small: keep the whole page bounded
    expect(html.split("\n").length).toBeLessThan(1400);
  });
});

describe("secrets", () => {
  it("env keys and key-shaped strings stored in work orders never appear in any response", async () => {
    const w = fx.store.createWorkOrder({ repoId: "client", title: `leaky ${SECRET}`, intent: `use ${ENV_SECRET} and ${SECRET}` });
    T(w.id, "started");
    T(w.id, "escalate", { reason: `failed with token ${SECRET} / ${ENV_SECRET}` });
    fx.store.putArtifact(w.id, "spec", { ...SPEC, problem: `leak ${SECRET}` });
    fx.store.recordAttempt({ woId: w.id, taskId: "T1", candidateId: "c1", model: "fake/coder-a", status: "failed", detail: { key: SECRET } });
    const d = await start({ actions: true });
    const paths = ["/", "/healthz", "/api/summary", "/api/work-orders", `/api/work-orders/${w.id}`, `/api/work-orders/${w.id}/events`, `/api/work-orders/${w.id}/attempts`, `/api/work-orders/${w.id}/receipt`, `/api/work-orders/${w.id}/transcripts`];
    for (const p of paths) {
      const r = await get(d.url, p);
      expect(r.text, p).not.toContain(SECRET);
      expect(r.text, p).not.toContain(ENV_SECRET);
    }
    // and the whole transcript of this test file's responses
    for (const t of seen) {
      expect(t).not.toContain(SECRET);
      expect(t).not.toContain(ENV_SECRET);
    }
  });

  it("server source never reads process.env itself", () => {
    for (const f of ["server.ts", "page.ts"]) {
      const src = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "dashboard", f), "utf8");
      expect(src, f).not.toContain("process.env");
    }
  });
});
