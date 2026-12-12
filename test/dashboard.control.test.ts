import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ActivityLog, watchStore } from "../src/dashboard/activity.ts";
import { RunManager, type RunFn } from "../src/dashboard/runner.ts";
import { startDashboard } from "../src/dashboard/server.ts";
import { makeClientRepo, makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";

const SECRET = "sk-abcdef0123456789abcdef";
let fx: Fixture;
const running: Array<{ close(): Promise<void> }> = [];
beforeAll(async () => {
  fx = await makeFixture();
});
afterAll(() => fx.cleanup());
afterEach(async () => {
  while (running.length) await running.pop()!.close();
});

const POST = (body: unknown = {}): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", "x-factory-action": "1" }, body: JSON.stringify(body) });
async function api(base: string, p: string, init?: RequestInit) {
  const r = await fetch(base + p, init);
  const text = await r.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: r.status, json, text, headers: r.headers };
}
const T = (id: string, type: any, payload: Record<string, unknown> = {}) => fx.store.applyTransition(id, type, payload, { actor: "system" });

describe("ActivityLog", () => {
  it("assigns increasing seq, filters, redacts, caps the buffer and persists to JSONL", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "act-"));
    const file = path.join(dir, "a.jsonl");
    const log = new ActivityLog({ file, capacity: 5 });
    for (let i = 0; i < 8; i++) log.append({ source: i % 2 ? "run" : "event", woId: i < 4 ? "wo_a" : "wo_b", level: i === 7 ? "error" : "info", msg: `m${i} ${i === 3 ? SECRET : ""}` });
    expect(log.last).toBe(8);
    const all = log.query({ limit: 100 });
    expect(all.entries.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]); // capacity 5
    expect(log.query({ wo: "wo_b" }).entries.every((e) => e.woId === "wo_b")).toBe(true);
    expect(log.query({ level: "error" }).entries).toHaveLength(1);
    expect(log.query({ source: "run" }).entries.every((e) => e.source === "run")).toBe(true);
    expect(log.query({ after: 6 }).entries.map((e) => e.seq)).toEqual([7, 8]);
    expect(log.query({ q: "M5" }).entries).toHaveLength(1);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain(SECRET);
    expect(raw.trim().split("\n")).toHaveLength(8); // the file keeps everything
    const again = new ActivityLog({ file, capacity: 5 });
    expect(again.last).toBe(8); // seq continues after a restart
    expect(again.append({ source: "log", msg: "x" }).seq).toBe(9);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("notifies subscribers and survives a throwing one", () => {
    const log = new ActivityLog();
    const got: number[] = [];
    log.subscribe(() => {
      throw new Error("bad subscriber");
    });
    const off = log.subscribe((e) => got.push(e.seq));
    log.append({ source: "log", msg: "a" });
    off();
    log.append({ source: "log", msg: "b" });
    expect(got).toEqual([1]);
  });
});

describe("watchStore", () => {
  it("logs transitions, attempts and artifacts after the baseline, and nothing from before", () => {
    const w = fx.newWorkOrder({ title: "watched" });
    T(w.id, "started");
    const log = new ActivityLog();
    const watch = watchStore(fx.deps, log, 60_000);
    expect(log.query({ wo: w.id }).entries).toHaveLength(0); // history is not replayed
    T(w.id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    fx.store.putArtifact(w.id, "spec", { problem: "p", acceptance: [], outOfScope: [], affectedAreas: [], openQuestions: [] });
    const at = fx.store.recordAttempt({ woId: w.id, taskId: "T1", candidateId: "c1", model: "fake/coder-a", status: "running" });
    watch.tick();
    fx.store.updateAttempt(at.id, { status: "failed", tokensIn: 10, tokensOut: 5 });
    T(w.id, "escalate", { reason: `boom ${SECRET}` });
    watch.tick();
    watch.stop();
    const msgs = log.query({ wo: w.id, limit: 100 }).entries;
    const text = msgs.map((e) => `${e.source}:${e.level}:${e.msg}`).join("\n");
    expect(text).toContain("event:info:triage -> spec_drafting");
    expect(text).toContain("artifact:debug:artifact spec v1");
    expect(text).toContain("attempt:info:T1/c1 fake/coder-a: started");
    expect(text).toContain("attempt:warn:T1/c1 fake/coder-a: failed");
    expect(text).toMatch(/event:error:.*escalate/);
    expect(text).not.toContain(SECRET);
  });
});

describe("RunManager", () => {
  function mgr(runner: RunFn, concurrency = 1) {
    return new RunManager(fx.deps, new ActivityLog(), { runner, concurrency });
  }
  const ok = (id: string) => ({ woId: id, stoppedBecause: "human_gate" as const, state: "x", steps: [] });

  it("respects concurrency, queues the rest, and drains", async () => {
    let live = 0;
    let peak = 0;
    const runner: RunFn = async (_d, id) => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 20));
      live--;
      return ok(id);
    };
    const m = mgr(runner, 2);
    for (const id of ["wo_1", "wo_2", "wo_3", "wo_4"]) expect(m.enqueue(id)).toBe("queued");
    expect(m.enqueue("wo_1")).toBe("already");
    expect(m.status().running.length).toBe(2);
    expect(m.status().queued).toEqual(["wo_3", "wo_4"]);
    await m.idle();
    expect(peak).toBe(2);
    expect(m.status().recent).toHaveLength(4);
  });

  it("pause holds the queue, resume releases it, stop aborts a running run cooperatively", async () => {
    const runner: RunFn = async (_d, id, o) => {
      while (!o.signal?.aborted) await new Promise((r) => setTimeout(r, 5));
      return { woId: id, stoppedBecause: "stopped", state: "x", steps: [] };
    };
    const m = mgr(runner, 1);
    m.pause();
    m.enqueue("wo_a");
    expect(m.status().running).toHaveLength(0);
    expect(m.status().queued).toEqual(["wo_a"]);
    m.resume();
    expect(m.status().running.map((r) => r.woId)).toEqual(["wo_a"]);
    expect(m.stop("wo_a")).toBe(true);
    await m.idle();
    expect(m.status().recent[0]).toMatchObject({ woId: "wo_a", stoppedBecause: "stopped" });
    m.pause();
    m.enqueue("wo_b");
    m.stopAll();
    expect(m.status().queued).toEqual([]);
  });

  it("a throwing runner is recorded as an error and never wedges the queue", async () => {
    const runner: RunFn = async (_d, id) => {
      if (id === "wo_bad") throw new Error(`exploded ${SECRET}`);
      return ok(id);
    };
    const m = mgr(runner, 1);
    m.enqueue("wo_bad");
    m.enqueue("wo_good");
    await m.idle();
    const recent = m.status().recent;
    expect(recent.map((r) => r.stoppedBecause).sort()).toEqual(["error", "human_gate"]);
  });
});

describe("dashboard control endpoints", () => {
  async function start(o: Parameters<typeof startDashboard>[1] = {}) {
    const d = await startDashboard(fx.deps, { port: 0, watchIntervalMs: 50, ...o });
    running.push(d);
    return d;
  }

  it("onboards a repo from the dashboard: validates input, guards baseline, refuses an id clash, lists it", async () => {
    const d = await start({ actions: true, runner: async (_d, id) => ({ woId: id, stoppedBecause: "human_gate", state: "triage", steps: [] }) });
    const other = makeClientRepo(fx.root, "second-client");
    const quoted = `"${other}"`; // Windows "Copy as path" wraps the path in quotes
    expect((await api(d.url, "/api/repos", { method: "POST", body: "{}" })).status).toBe(403); // no action header
    expect((await api(d.url, "/api/repos", POST({}))).status).toBe(400); // no path
    expect((await api(d.url, "/api/repos", POST({ path: "relative/dir" }))).status).toBe(400);
    const missing = await api(d.url, "/api/repos", POST({ path: path.join(fx.root, "does-not-exist") }));
    expect(missing.status).toBe(400);
    expect(missing.json.error).toMatch(/not a directory/);
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "not-git-"));
    const notGit = await api(d.url, "/api/repos", POST({ path: plain }));
    expect(notGit.status).toBe(400);
    expect(notGit.json.error).toMatch(/not a git repository/);
    fs.rmSync(plain, { recursive: true, force: true });
    expect((await api(d.url, "/api/repos", POST({ path: other, repoId: "../evil" }))).status).toBe(400);
    // baseline executes client code: needs the explicit confirmation flag
    const noConfirm = await api(d.url, "/api/repos", POST({ path: other, baseline: true }));
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.json.error).toMatch(/confirmRunClientCode/);

    const ok = await api(d.url, "/api/repos", POST({ path: quoted, repoId: "second" }));
    expect(ok.status).toBe(201);
    expect(ok.json.repo.repoId).toBe("second");
    expect(ok.json.repo.stack).toContain("node");
    expect(ok.json.repo.commands.test.baseline).toBe("not_run"); // detection only: nothing executed
    const repos = await api(d.url, "/api/repos");
    expect(repos.json.map((r: any) => r.repoId)).toEqual(expect.arrayContaining(["client", "second"]));
    // re-onboarding the same path under the same id refreshes it; a different path under that id is refused
    expect((await api(d.url, "/api/repos", POST({ path: other, repoId: "second" }))).status).toBe(201);
    expect((await api(d.url, "/api/repos", POST({ path: fx.clientPath, repoId: "second" }))).status).toBe(409);
    // the new repo is immediately usable for a work order
    expect((await api(d.url, "/api/work-orders", POST({ repo: "second", title: "t", intent: "i" }))).status).toBe(201);
    const log = await api(d.url, "/api/log?source=action");
    expect(log.json.entries.some((e: any) => /onboarded repo second/.test(e.msg))).toBe(true);
  });

  it("onboarding takes link paths and command overrides, and validates them", async () => {
    const d = await start({ actions: true });
    const repo = makeClientRepo(fx.root, "linked-client");
    fs.mkdirSync(path.join(repo, "node_modules", "dep"), { recursive: true });
    fs.mkdirSync(path.join(repo, "gen"), { recursive: true });
    const base = { path: repo, repoId: "linked" };
    expect((await api(d.url, "/api/repos", POST({ ...base, linkPaths: "gen" }))).status).toBe(400); // not a list
    expect((await api(d.url, "/api/repos", POST({ ...base, commands: { deploy: "x" } }))).status).toBe(400); // unknown gate
    expect((await api(d.url, "/api/repos", POST({ ...base, commands: { test: "a" + String.fromCharCode(10) + "b" } }))).status).toBe(400); // multi-line
    const missing = await api(d.url, "/api/repos", POST({ ...base, linkPaths: ["nope"] }));
    expect(missing.status).toBe(400);
    expect(missing.json.error).toMatch(/does not exist/);
    const escape = await api(d.url, "/api/repos", POST({ ...base, linkPaths: ["../x"] }));
    expect(escape.status).toBe(400);
    const ok = await api(d.url, "/api/repos", POST({ ...base, linkDeps: true, linkPaths: ["gen"], commands: { test: "npm run test:unit", build: "-", lint: "" } }));
    expect(ok.status).toBe(201);
    expect(ok.json.repo.linkDeps).toBe(true);
    expect(ok.json.repo.linkPaths).toEqual(["gen"]);
    expect(ok.json.repo.commands.test.cmd).toBe("npm run test:unit");
    expect(ok.json.repo.commands.build).toBeUndefined(); // "-" disables the gate
    const listed = await api(d.url, "/api/repos");
    expect(listed.json.find((r: any) => r.repoId === "linked").linkPaths).toEqual(["gen"]);
  });

  it("refuses onboarding when the dashboard is read-only", async () => {
    const d = await start({});
    expect((await api(d.url, "/api/repos", POST({ path: fx.clientPath }))).status).toBe(405);
  });

  it("creates a work order, validates input, and can queue it to run", async () => {
    const ran: string[] = [];
    const d = await start({ actions: true, runner: async (_d, id) => (ran.push(id), { woId: id, stoppedBecause: "human_gate", state: "triage", steps: [] }) });
    const repos = await api(d.url, "/api/repos");
    expect(repos.json.map((r: any) => r.repoId)).toContain("client");
    expect((await api(d.url, "/api/work-orders", POST({ repo: "client", title: "t" }))).status).toBe(400); // no intent
    expect((await api(d.url, "/api/work-orders", POST({ repo: "nope", title: "t", intent: "i" }))).status).toBe(400);
    expect((await api(d.url, "/api/work-orders", { method: "POST", body: "{}" })).status).toBe(403); // no action header
    const r = await api(d.url, "/api/work-orders", POST({ repo: "client", title: "From the dashboard", intent: "do the thing", run: true }));
    expect(r.status).toBe(201);
    expect(fx.store.getWorkOrder(r.json.id)!.title).toBe("From the dashboard");
    await vi.waitFor(() => expect(ran).toContain(r.json.id));
    const log = await api(d.url, `/api/log?wo=${r.json.id}`);
    expect(log.json.entries.map((e: any) => e.source)).toEqual(expect.arrayContaining(["action", "runner", "run"]));
  });

  it("runner controls: pause, concurrency, run-ready, stop-all, and read-only mode refuses all of them", async () => {
    const d = await start({ actions: true, runner: async (_d, id) => ({ woId: id, stoppedBecause: "human_gate", state: "x", steps: [] }) });
    expect((await api(d.url, "/api/runner/pause", POST())).json.paused).toBe(true);
    expect((await api(d.url, "/api/runner")).json.paused).toBe(true);
    expect((await api(d.url, "/api/runner/concurrency", POST({ n: 3 }))).json.concurrency).toBe(3);
    expect((await api(d.url, "/api/runner/concurrency", POST({ n: 99 }))).status).toBe(400);
    const w = fx.newWorkOrder({ title: "ready one" });
    T(w.id, "started");
    const rr = await api(d.url, "/api/runner/run-ready", POST());
    expect(rr.json.queued).toContain(w.id);
    expect((await api(d.url, "/api/runner")).json.queued).toContain(w.id); // paused: stays queued
    expect((await api(d.url, `/api/work-orders/${w.id}/stop`, POST())).json.ok).toBe(true);
    expect((await api(d.url, "/api/runner/stop-all", POST())).json.queued).toEqual([]);
    expect((await api(d.url, "/api/runner/nope", POST())).status).toBe(404);
    expect((await api(d.url, "/api/summary")).json.runner.concurrency).toBe(3);

    const ro = await start({ watch: false });
    for (const p of ["/api/runner/pause", "/api/work-orders", "/api/runner/run-ready"]) expect((await api(ro.url, p, POST())).status, p).toBe(405);
  });

  it("approve with run:true queues the work order after the transition", async () => {
    const ran: string[] = [];
    const w = fx.newWorkOrder({ title: "approve+run" });
    T(w.id, "started");
    T(w.id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    fx.store.putArtifact(w.id, "spec", { problem: "p", acceptance: [{ id: "AC-1", given: "g", when: "w", then: "t" }], outOfScope: [], affectedAreas: [], openQuestions: [] });
    T(w.id, "spec_drafted", { specVersion: 1 });
    const d = await start({ actions: true, runner: async (_d, id) => (ran.push(id), { woId: id, stoppedBecause: "human_gate", state: "x", steps: [] }) });
    const r = await api(d.url, `/api/work-orders/${w.id}/approve`, POST({ run: true }));
    expect(r.status).toBe(200);
    await vi.waitFor(() => expect(ran).toEqual([w.id]));
  });

  it("approving a decomposition creates the child work orders (same path as intent approve)", async () => {
    const w = fx.newWorkOrder({ title: "module to split" });
    T(w.id, "started");
    T(w.id, "triage_completed", { kind: "module", size: "l", route: "decompose" });
    const child = (title: string, dependsOn: number[] = []) => ({ title, intent: `${title}: build this part of the module with its own tests`, dependsOn });
    fx.store.putArtifact(w.id, "decomposition", { children: [child("Login API"), child("Signup form", [0])] });
    const d = await start({ actions: true });
    const r = await api(d.url, `/api/work-orders/${w.id}/approve`, POST());
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, to: "split", event: "decomposition_approved" });
    expect(r.json.children).toHaveLength(2);
    const kids = fx.store.listWorkOrders().filter((x) => x.parentId === w.id);
    expect(kids.map((k) => k.title).sort()).toEqual(["Login API", "Signup form"]);
    expect(fx.store.getWorkOrder(w.id)!.state).toBe("split");
  });

  it("the log endpoint filters and validates; the store watcher logs changes made by someone else", async () => {
    const d = await start({ actions: true, watch: true });
    const w = fx.newWorkOrder({ title: "external change" });
    await new Promise((r) => setTimeout(r, 150)); // watcher notices the new work order
    T(w.id, "started");
    await vi.waitFor(async () => {
      const r = await api(d.url, `/api/log?wo=${w.id}&source=event`);
      expect(r.json.entries.some((e: any) => e.msg.includes("created -> triage"))).toBe(true);
    });
    expect((await api(d.url, "/api/log?level=loud")).status).toBe(400);
    expect((await api(d.url, "/api/log?wo=bad")).status).toBe(400);
    const roles = await api(d.url, "/api/roles");
    expect(roles.json.roles.coder.length).toBeGreaterThan(0);
  });

  it("deps.log lines land in the log (and secrets in them are redacted) and the original log is restored on close", async () => {
    const orig = fx.deps.log;
    const d = await startDashboard(fx.deps, { port: 0, watch: false });
    fx.deps.log(`stage crashed for wo_abc123 with ${SECRET}`);
    const r = await api(d.url, "/api/log?source=log");
    const line = r.json.entries.find((e: any) => e.msg.includes("crashed"));
    expect(line.woId).toBe("wo_abc123");
    expect(line.level).toBe("warn");
    expect(r.text).not.toContain(SECRET);
    await d.close();
    expect(fx.deps.log).toBe(orig);
  });

  it("streams entries over server-sent events, resuming after Last-Event-ID", async () => {
    const d = await start({ actions: true, watch: false });
    await api(d.url, "/api/runner/pause", POST());
    const got: string[] = await new Promise((resolve, reject) => {
      const chunks: string[] = [];
      const req = http.get(`${d.url}/api/stream?after=0`, (res) => {
        expect(res.headers["content-type"]).toContain("text/event-stream");
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          chunks.push(c);
          if (chunks.join("").includes("paused")) {
            req.destroy();
            resolve(chunks);
          }
        });
      });
      req.on("error", (e) => (e as any).code === "ECONNRESET" ? undefined : reject(e));
      setTimeout(() => reject(new Error("no event")), 5000).unref();
    });
    const text = got.join("");
    expect(text).toMatch(/id: \d+\ndata: \{/);
    expect(text).toContain("runner");
  });

  it("serves a transcript tail and rejects path traversal", async () => {
    const w = fx.newWorkOrder({ title: "with transcript" });
    const dir = path.join(fx.deps.paths.transcriptsDir, w.id, "T1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "c0.jsonl"), `{"type":"msg","text":"hello ${SECRET}"}\n`);
    const d = await start({ watch: false });
    const ok = await api(d.url, `/api/work-orders/${w.id}/transcript?name=T1/c0.jsonl`);
    expect(ok.status).toBe(200);
    expect(ok.json.text).toContain("hello");
    expect(ok.text).not.toContain(SECRET);
    for (const bad of ["../../x", "..%2F..%2Fx", "/etc/passwd", "T1/../../../x", ""]) expect((await api(d.url, `/api/work-orders/${w.id}/transcript?name=${bad}`)).status, bad).toBe(400);
    expect((await api(d.url, `/api/work-orders/${w.id}/transcript?name=T1/missing.jsonl`)).status).toBe(404);
  });
});
