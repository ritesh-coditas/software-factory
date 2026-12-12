import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanNow, mergePayloads, parseTestCounts, sanitize, STAGES, type Payload } from "../src/reporting/payload.ts";
import { FloorEngine, startFloor, wrapLlm, wrapWorker, floorConfigFromEnv } from "../src/reporting/index.ts";
import { Sender } from "../src/reporting/sender.ts";
import { appendUsage, ledgerPath, loadState, logPath, UsageTotals } from "../src/reporting/state.ts";
import { openStore, type Store } from "../src/store/index.ts";
import { runCli } from "../src/intent.ts";

/* ------------------------------------------------------------------ mock server (separate process) */

const TOKEN = "ft_test_SECRET_token_0123456789";
interface Mock {
  url: string;
  mode(m: string, extra?: { delayMs?: number; failFirst?: number }): Promise<void>;
  log(): Promise<Array<{ at: number; auth?: string; ctype?: string; bytes: number; body: Payload & Record<string, unknown>; status: number; valid?: boolean; problems?: string[] }>>;
  close(): void;
}
async function startMock(): Promise<Mock> {
  const child: ChildProcess = spawn(process.execPath, [path.resolve("test/helpers/floorMock.mjs"), TOKEN], { stdio: ["ignore", "pipe", "inherit"] });
  const port: number = await new Promise((resolve, reject) => {
    child.stdout!.on("data", (d: Buffer) => {
      const m = /PORT (\d+)/.exec(d.toString());
      if (m) resolve(Number(m[1]));
    });
    child.once("error", reject);
    setTimeout(() => reject(new Error("mock did not start")), 10_000);
  });
  const url = `http://127.0.0.1:${port}`;
  const post = (p: string, body: unknown) => fetch(url + p, { method: "POST", body: JSON.stringify(body) });
  return {
    url,
    mode: async (mode, extra = {}) => void (await post("/_mode", { mode, ...extra })),
    log: async () => (await (await fetch(`${url}/_log`)).json()) as never,
    close: () => void child.kill(),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | false | undefined> | T | false | undefined, ms = 8000, step = 50): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(step);
  }
}

/* ------------------------------------------------------------------ fixtures */

let mock: Mock;
let dataDir: string;
let store: Store;
const engines: FloorEngine[] = [];

beforeEach(async () => {
  mock = await startMock();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "floor-test-"));
  store = openStore(path.join(dataDir, "factory.db"));
});
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
  store.close();
  mock.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const cfg = (extra: Record<string, unknown> = {}) => ({ dataDir, url: mock.url, token: TOKEN, heartbeatMs: 400, pollMs: 80, timeoutMs: 1500, ...extra });
const engineFor = (extra: Record<string, unknown> = {}) => {
  const e = new FloorEngine(cfg(extra));
  engines.push(e);
  return e;
};
const mkWo = (title = "Fix slug") => store.createWorkOrder({ repoId: "r1", title, intent: "intent text" });
const go = (id: string, type: Parameters<Store["applyTransition"]>[1], payload: Record<string, unknown> = {}, actor: "system" | "human" | "model" = "system") => store.applyTransition(id, type, payload, { actor });

/** Drive a work order through the whole machine to `awaiting_merge` (spec approval is the human step). */
const toDelivered = (id: string) => {
  go(id, "started");
  go(id, "triage_completed", { kind: "bug", size: "s", route: "single" });
  go(id, "spec_drafted", { specVersion: 1 }, "model");
  go(id, "spec_approved", { by: "x", specVersion: 1 }, "human");
  go(id, "tests_authored", { testFiles: ["t.test.js"] });
  go(id, "exploration_completed", {});
  go(id, "plan_validated", { taskCount: 1 });
  go(id, "implementation_completed", { tasks: 1 });
  go(id, "integration_passed", {});
  go(id, "review_passed", {});
  go(id, "delivered", { branch: "factory/wo_x/delivery", headSha: "abc" });
};

/* ------------------------------------------------------------------ pure payload rules */

describe("payload rules", () => {
  it("our stage list satisfies the contract: 1-20 names, <= 30 chars, no repeats", () => {
    expect(STAGES.length).toBeGreaterThanOrEqual(1);
    expect(STAGES.length).toBeLessThanOrEqual(20);
    expect(new Set(STAGES).size).toBe(STAGES.length);
    for (const s of STAGES) expect(s.length).toBeLessThanOrEqual(30);
  });

  it("drops a stage that is not in stages, repairs stages, caps now/links, strips secrets and credentials", () => {
    const long = "x".repeat(500);
    const { payload, fixes } = sanitize({
      type: "heartbeat",
      stages: ["a", "A", "b".repeat(40), ...Array.from({ length: 30 }, (_, i) => `s${i}`)],
      stage: "nope",
      status: "working",
      now: `${long} token=sk-abcdefghijklmnop mail me@example.com`,
      links: { repo: "https://user:pw@example.com/r", x1: "https://a.io", x2: "https://b.io", x3: "https://c.io", x4: "https://d.io", x5: "https://e.io", deploy: "ftp://nope", bad: "javascript:1" },
    });
    expect(payload.stages!.length).toBeLessThanOrEqual(20);
    expect(new Set(payload.stages!.map((s) => s.toLowerCase())).size).toBe(payload.stages!.length);
    expect(payload.stages!.every((s) => s.length <= 30)).toBe(true);
    expect(payload.stage).toBeUndefined();
    expect(payload.now!.length).toBeLessThanOrEqual(200);
    expect(Object.keys(payload.links!).length).toBeLessThanOrEqual(5);
    expect(payload.links!.repo).toBe("https://example.com/r"); // credentials removed
    expect(payload.links!.deploy).toBeUndefined(); // only http(s)
    expect(fixes.length).toBeGreaterThan(0);
    expect(cleanNow("key sk-abcdefghijklmnop and me@example.com and +91 98765 43210")).not.toMatch(/sk-abc|@example|98765/);
  });

  it("keeps stage case-insensitively and normalises to the declared name", () => {
    expect(sanitize({ type: "stage_change", stages: ["Plan", "Build"], stage: "build" }).payload.stage).toBe("Build");
  });

  it("clamps progress, rejects negative counts, only emits cost when real", () => {
    const { payload } = sanitize({
      type: "heartbeat",
      progress: { done: 9, total: 4 },
      tests: { passed: -1, failed: 0 },
      agents_active: -3,
      usage: { llm_calls: 3, by_model: [{ model: "m", input_tokens: 10, output_tokens: 5, cost_usd: 0 }] },
    });
    expect(payload.progress).toEqual({ done: 4, total: 4 });
    expect(payload.tests).toBeUndefined();
    expect(payload.agents_active).toBeUndefined();
    expect(payload.usage!.by_model[0]).toEqual({ model: "m", input_tokens: 10, output_tokens: 5 }); // no invented cost
  });

  it("parses vitest, jest, node:test and pytest summaries; unknown output gives no numbers", () => {
    expect(parseTestCounts(" Test Files  2 passed (2)\n      Tests  3 failed | 41 passed (44)\n")).toEqual({ passed: 41, failed: 3 });
    expect(parseTestCounts("Tests:       1 failed, 5 passed, 6 total")).toEqual({ passed: 5, failed: 1 });
    expect(parseTestCounts("ℹ tests 5\nℹ pass 4\nℹ fail 1\nℹ cancelled 0")).toEqual({ passed: 4, failed: 1 });
    expect(parseTestCounts("# pass 7\n# fail 0\n")).toEqual({ passed: 7, failed: 0 });
    expect(parseTestCounts("== 2 failed, 8 passed in 0.31s ==")).toEqual({ passed: 8, failed: 2 });
    expect(parseTestCounts("build ok, no test summary here")).toBeUndefined();
    expect(parseTestCounts(undefined)).toBeUndefined();
  });

  it("merging keeps the latest fields and the most important type", () => {
    const m = mergePayloads([
      { type: "heartbeat", stage: "plan", agents_active: 1 },
      { type: "human_intervention", stage: "plan", message: "A person approved a spec", human_interventions: 3 },
      { type: "stage_change", stage: "implement", status: "working" },
    ]);
    expect(m.type).toBe("stage_change");
    expect(m.stage).toBe("implement");
    expect(m.human_interventions).toBe(3);
  });
});

/* ------------------------------------------------------------------ sender */

describe("sender", () => {
  const mk = (extra: Record<string, unknown> = {}) => new Sender({ url: mock.url, token: TOKEN, timeoutMs: 600, logFile: logPath(dataDir), ...extra });

  it("posts with bearer auth and JSON content type", async () => {
    const s = mk();
    s.submit({ type: "heartbeat", status: "working", now: "hi" });
    await s.idle();
    const [e] = await mock.log();
    expect(e!.auth).toBe(`Bearer ${TOKEN}`);
    expect(e!.ctype).toContain("application/json");
    expect(e!.status).toBe(202);
  });

  it("logs 400 (with the server's problems) and 401 locally, never the token, and does not retry them", async () => {
    const s = mk();
    await mock.mode("400");
    s.submit({ type: "heartbeat", now: "x" });
    await s.idle();
    await mock.mode("401");
    s.submit({ type: "heartbeat", now: "y" });
    await s.idle();
    const log = fs.readFileSync(logPath(dataDir), "utf8");
    expect(log).toContain("400 for heartbeat");
    expect(log).toContain("forced 400 for the test");
    expect(log).toContain("401 unauthorized");
    expect(log).not.toContain(TOKEN);
    expect((await mock.log()).length).toBe(2); // one try each
  });

  it("a down server never throws and never blocks the caller", async () => {
    const s = new Sender({ url: "http://127.0.0.1:1", token: TOKEN, timeoutMs: 500, logFile: logPath(dataDir) });
    const t0 = Date.now();
    s.submit({ type: "stage_change", stage: "plan" }); // returns immediately
    expect(Date.now() - t0).toBeLessThan(50);
    await s.post({ type: "heartbeat" }).then((r) => expect(r.status).toBe(0));
    s.stop();
  });

  it("times out a slow server after ~timeoutMs", async () => {
    await mock.mode("slow", { delayMs: 4000 });
    const s = mk({ timeoutMs: 400 });
    const t0 = Date.now();
    const r = await s.post({ type: "heartbeat" });
    expect(r.status).toBe(0);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("stays under the per-minute budget and merges what it had to hold back", async () => {
    const s = mk({ maxPerMin: 5 });
    for (let i = 0; i < 40; i++) s.submit({ type: i === 39 ? "stage_change" : "heartbeat", stage: "plan", agents_active: i });
    await sleep(700);
    const log = await mock.log();
    expect(log.length).toBeLessThanOrEqual(5);
    expect(s.stats.merged).toBeGreaterThan(30);
    s.stop();
  });

  it("retries a 503 and a network blip, merging nothing away that matters", async () => {
    await mock.mode("ok", { failFirst: 2 });
    const s = mk();
    s.submit({ type: "human_intervention", message: "A person approved a spec", human_interventions: 1 });
    await until(async () => (await mock.log()).filter((e) => e.status === 202).length >= 1, 15_000);
    const log = await mock.log();
    expect(log.filter((e) => e.status === 503).length).toBe(2);
    expect(log.at(-1)!.body.type).toBe("human_intervention");
    s.stop();
  });

  it("done is retried until 202, and falls back to the minimal message after a 400", async () => {
    await mock.mode("ok", { failFirst: 2 });
    const s = mk();
    const ok = await s.sendDone({ type: "done", status: "done", message: "Shipped", links: { repo: "https://example.com/r" } }, 30_000);
    expect(ok).toBe(true);
    expect((await mock.log()).filter((e) => e.status === 202).length).toBe(1);
    await mock.mode("400");
    const bad = await mk().sendDone({ type: "done", status: "done", message: "x" }, 5000);
    expect(bad).toBe(false);
    const log = await mock.log();
    const last2 = log.slice(-3);
    expect(last2.some((e) => e.body.stage === undefined && e.body.links === undefined && e.body.type === "done")).toBe(true); // minimal fallback was tried
  });
});

/* ------------------------------------------------------------------ engine against a real store */

describe("engine", () => {
  it("sends pipeline first, then stage_change on every stage move; stage is always in stages; automated events are not human", async () => {
    const e = engineFor();
    const wo = mkWo();
    expect(e.start()).toBe(true);
    await until(async () => (await mock.log()).length >= 1);
    const first = (await mock.log())[0]!;
    expect(first.body.type).toBe("pipeline");
    expect(first.body.stages).toEqual([...STAGES]);

    go(wo.id, "started");
    go(wo.id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    go(wo.id, "spec_drafted", { specVersion: 1 }, "model");
    const st = await until(async () => (await mock.log()).find((m) => m.body.type === "stage_change" && m.body.stage === "spec_approval"));
    expect(st.body.status).toBe("waiting_on_human"); // needs a person to approve the spec
    expect(st.body.human_interventions).toBe(0); // system/model events are never counted as human

    const all = await mock.log();
    expect(all.every((m) => m.valid !== false)).toBe(true);
    for (const m of all) if (m.body.stage) expect(STAGES.map((s) => s.toLowerCase())).toContain(String(m.body.stage).toLowerCase());
  });

  it("counts a human approval exactly once, sends human_intervention at once, and the total survives a restart", async () => {
    const wo = mkWo();
    go(wo.id, "started");
    go(wo.id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    go(wo.id, "spec_drafted", { specVersion: 1 });
    const e1 = engineFor();
    e1.start();
    await until(async () => (await mock.log()).length >= 1);

    go(wo.id, "spec_approved", { by: "alice", specVersion: 1 }, "human");
    const hi = await until(async () => (await mock.log()).find((m) => m.body.type === "human_intervention"));
    expect(hi.body.human_interventions).toBe(1);
    expect(hi.body.message).toContain("approved a spec");
    expect(hi.body.message).not.toContain("alice"); // no personal data on the big screen

    go(wo.id, "escalate", { reason: "tool broke" }, "system");
    go(wo.id, "resume", { by: "alice" }, "human");
    await until(async () => (await mock.log()).some((m) => m.body.human_interventions === 2));
    await e1.stop();
    engines.length = 0;

    // restart: same data dir, brand new process state
    await mock.mode("ok");
    const restartedAt = Date.now();
    const e2 = engineFor();
    e2.start();
    const again = await until(async () => (await mock.log()).filter((m) => m.at >= restartedAt).find((m) => m.body.type === "pipeline"));
    expect(again.body.human_interventions).toBe(2); // not reset, not double counted
    await sleep(600);
    expect(loadState(dataDir)!.humanInterventions).toBe(2);
  });

  it("history from before the run started is not counted as ours", async () => {
    const old = mkWo("old");
    go(old.id, "started");
    go(old.id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    go(old.id, "spec_drafted", { specVersion: 1 });
    go(old.id, "spec_approved", { by: "bob", specVersion: 1 }, "human"); // before reporting began
    await sleep(20);
    const e = engineFor();
    e.start();
    await until(async () => (await mock.log()).length >= 1);
    expect(loadState(dataDir)!.humanInterventions).toBe(0);
  });

  it("reports blocked for an escalation and sends an artifact when a delivery branch exists", async () => {
    const e = engineFor();
    const wo = mkWo();
    e.start();
    await until(async () => (await mock.log()).length >= 1);
    go(wo.id, "started");
    go(wo.id, "escalate", { reason: "spec has open questions: which currency?" });
    const b = await until(async () => (await mock.log()).find((m) => m.body.status === "blocked"));
    expect(b.body.now).toContain("Blocked");
    expect(b.body.stage).toBe("triage"); // stage it stopped in

    const wo2 = mkWo("deliverable");
    toDelivered(wo2.id);
    const art = await until(async () => (await mock.log()).find((m) => m.body.type === "artifact"));
    expect(art.body.message).toContain("factory/wo_x/delivery");
  });

  it("derives tests and progress from recorded artifacts only", async () => {
    const e = engineFor();
    e.start();
    const wo = mkWo();
    go(wo.id, "started");
    store.putArtifact(wo.id, "plan", { tasks: [{ id: "T1" }, { id: "T2" }, { id: "T3" }] });
    store.putArtifact(wo.id, "ledger", { entries: [{ taskId: "T1" }] });
    store.putArtifact(wo.id, "integration", { gates: [{ name: "test", status: "fail", outputTail: " Tests  3 failed | 41 passed (44)" }] });
    const m = await until(async () => (await mock.log()).find((x) => x.body.progress));
    expect(m.body.progress).toEqual({ done: 1, total: 3 });
    expect(m.body.tests).toEqual({ passed: 41, failed: 3 });
  });

  it("sends nothing it cannot derive (no tests field without a test run)", async () => {
    const e = engineFor();
    mkWo();
    e.start();
    await until(async () => (await mock.log()).length >= 1);
    expect((await mock.log())[0]!.body.tests).toBeUndefined();
  });

  it("before any work exists (no database yet) it says so honestly instead of omitting status", async () => {
    store.close();
    fs.rmSync(path.join(dataDir, "factory.db"), { force: true });
    fs.rmSync(path.join(dataDir, "factory.db-wal"), { force: true });
    fs.rmSync(path.join(dataDir, "factory.db-shm"), { force: true });
    const e = engineFor();
    e.start();
    const m = await until(async () => (await mock.log())[0]);
    expect(m.body).toMatchObject({ type: "pipeline", status: "waiting_on_human", now: "Waiting for a work order to be created", human_interventions: 0 });
    store = openStore(path.join(dataDir, "factory.db")); // afterEach closes it
  });

  it("heartbeats on its timer even when nothing changes", async () => {
    const e = engineFor({ heartbeatMs: 250 });
    e.start();
    await until(async () => (await mock.log()).filter((m) => m.body.type === "heartbeat").length >= 3, 6000);
  });

  it("two processes never both send (lock), and the passive one reports false", async () => {
    const a = engineFor();
    const b = engineFor();
    expect(a.start()).toBe(true);
    expect(b.start()).toBe(false);
  });

  it("server down or slow: the engine keeps polling and the factory path returns at once", async () => {
    await mock.mode("slow", { delayMs: 3000 });
    const e = engineFor({ timeoutMs: 300, heartbeatMs: 200 });
    const wo = mkWo();
    e.start();
    const t0 = Date.now();
    go(wo.id, "started");
    e.notify();
    expect(Date.now() - t0).toBeLessThan(100);
    await sleep(900); // several timed-out heartbeats
    await mock.mode("ok");
    await until(async () => (await mock.log()).some((m) => m.status === 202), 10_000);
  });

  it("usage: totals are real, per model, running, and survive a restart; cost only when known", async () => {
    // lines written before the run started are not ours to report
    appendUsage(dataDir, { model: "old/model", calls: 50, in: 99999, out: 9999, usd: 9, t: new Date(Date.now() - 3600_000).toISOString() });
    const e1 = engineFor();
    const wo = mkWo();
    go(wo.id, "started");
    e1.start();
    await until(async () => (await mock.log()).length >= 1);
    expect((await mock.log()).every((x) => !x.body.usage)).toBe(true); // no calls yet: no usage field, not a made-up zero

    appendUsage(dataDir, { model: "bedrock/glm-5", calls: 3, in: 1000, out: 200, usd: 0.012 });
    appendUsage(dataDir, { model: "bedrock/glm-5", calls: 2, in: 500, out: 50, cache: 300, usd: 0.004 });
    appendUsage(dataDir, { model: "local/qwen", calls: 4, in: 70, out: 30 });
    const u = await until(async () => (await mock.log()).map((x) => x.body.usage).filter(Boolean).find((x) => x!.llm_calls === 9));
    const glm = u!.by_model.find((x) => x.model === "bedrock/glm-5")!;
    expect(glm).toMatchObject({ input_tokens: 1500, output_tokens: 250, cache_read_tokens: 300 });
    expect(glm.cost_usd).toBeCloseTo(0.016, 6);
    const qwen = u!.by_model.find((x) => x.model === "local/qwen")!;
    expect(qwen).toEqual({ model: "local/qwen", input_tokens: 70, output_tokens: 30 }); // no cost_usd: unknown
    await e1.stop();
    engines.length = 0;

    const totals = new UsageTotals(ledgerPath(dataDir), loadState(dataDir)!.startedAt).snapshot(); // what a restarted reporter would read
    expect(totals.llm_calls).toBe(9);
  });

  it("wrapLlm / wrapWorker record what the provider and the agent session really reported", async () => {
    const llm = wrapLlm(
      { completeJson: async () => ({ ok: true as const, value: {} as never, usage: { tokensIn: 120, tokensOut: 30, usd: 0.5 }, attempts: 2, model: "p/m1" }) },
      dataDir,
    );
    await llm.completeJson({ stage: "spec", model: { provider: "p", id: "m1" }, system: "", user: "", schema: {} as never, schemaDescription: "" });
    const worker = wrapWorker(
      (async () => ({ taskId: "t", model: "p/coder", status: "submitted", failure: "none", changedFiles: [], scopeViolations: [], events: [], metrics: { turns: 7, toolCalls: 0, toolErrors: 0, guardBlocks: 0, tokensIn: 900, tokensOut: 100, cacheRead: 400, costUsd: 0, wallMs: 1 } })) as never,
      dataDir,
    );
    await worker({} as never, { provider: "p", id: "coder" }, { agentDir: "" });
    const lines = fs.readFileSync(ledgerPath(dataDir), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ model: "p/m1", calls: 2, in: 120, out: 30, usd: 0.5 });
    expect(lines[1]).toMatchObject({ model: "p/coder", calls: 7, in: 900, out: 100, cache: 400 });
    expect(lines[1].usd).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ done */

describe("done", () => {
  const deliver = (title = "ship it") => {
    const wo = mkWo(title);
    toDelivered(wo.id);
    return wo;
  };

  it("refuses while work is still open, sends exactly one done with real numbers, then nothing more is ever sent", async () => {
    const e = engineFor({ heartbeatMs: 150, pollMs: 50 });
    e.start();
    await until(async () => (await mock.log()).length >= 1);
    const open = mkWo("still running");
    go(open.id, "started");
    await sleep(200);

    const refused = await new FloorEngine(cfg()).finish();
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain("still running");
    expect((await mock.log()).some((m) => m.body.type === "done")).toBe(false);

    go(open.id, "cancel", { by: "x" }, "human");
    deliver();
    store.putArtifact(store.listWorkOrders().at(-1)!.id, "integration", { gates: [{ name: "test", status: "pass", outputTail: "Tests  44 passed (44)" }] });
    await sleep(300);
    const r = await new FloorEngine(cfg()).finish({ message: "Load planner shipped" });
    expect(r.sent).toBe(true);
    expect(r.payload).toMatchObject({ type: "done", status: "done", message: "Load planner shipped", stage: "done" });

    const doneMsgs = (await mock.log()).filter((m) => m.body.type === "done");
    expect(doneMsgs).toHaveLength(1);
    expect(doneMsgs[0]!.body.tests).toEqual({ passed: 44, failed: 0 });
    expect(doneMsgs[0]!.body.status).toBe("done");

    const count = (await mock.log()).length;
    // heartbeat timers, polls, notifications, even new work: nothing may follow a done (a "working" would clear the finish time)
    mkWo("late work");
    e.notify();
    await sleep(900);
    expect((await mock.log()).length).toBe(count);
    expect(loadState(dataDir)!.doneSent).toBeTruthy();

    // a restarted reporter stays silent too
    await e.stop();
    engines.length = 0;
    const e2 = engineFor({ heartbeatMs: 100 });
    e2.start();
    await sleep(600);
    expect((await mock.log()).length).toBe(count);
  });

  it("done keeps retrying through failures and a server that comes back", async () => {
    const e = engineFor();
    e.start();
    await until(async () => (await mock.log()).length >= 1);
    deliver();
    await mock.mode("ok", { failFirst: 3 });
    const r = await new FloorEngine(cfg()).finish({ maxMs: 40_000 });
    expect(r.sent).toBe(true);
    const log = await mock.log();
    expect(log.filter((m) => m.status === 503).length).toBeGreaterThanOrEqual(1);
    expect(log.filter((m) => m.status === 202 && m.body.type === "done")).toHaveLength(1);
  }, 60_000);
});

/* ------------------------------------------------------------------ worker thread: heartbeat during a blocked main thread */

describe("heartbeat outside the agent loop", () => {
  it("keeps beating while the factory's main thread is blocked in a long synchronous step", async () => {
    const wo = mkWo();
    go(wo.id, "started");
    const handle = startFloor(cfg({ heartbeatMs: 300, pollMs: 100 }));
    try {
      expect(await handle.ready).toBe(true);
      await until(async () => (await mock.log()).length >= 1);
      const before = (await mock.log()).length;
      // Block THIS thread like a spawnSync gate run would (2.5 s, no event loop turns).
      const t0 = Date.now();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(2400);
      const during = (await mock.log()).filter((m) => m.at >= t0 && m.at <= t0 + 2500);
      expect(before).toBeGreaterThanOrEqual(1);
      expect(during.filter((m) => m.body.type === "heartbeat").length).toBeGreaterThanOrEqual(3);
    } finally {
      await handle.stop();
    }
  }, 30_000);
});

/* ------------------------------------------------------------------ security + wiring */

describe("secrets and wiring", () => {
  it("the token is never written to disk (state, ledger, log)", async () => {
    await mock.mode("401"); // forces log writes
    const e = engineFor();
    mkWo();
    e.start();
    await sleep(600);
    await mock.mode("400");
    await sleep(600);
    for (const f of fs.readdirSync(path.join(dataDir, "floor"))) {
      expect(fs.readFileSync(path.join(dataDir, "floor", f), "utf8")).not.toContain(TOKEN);
    }
  });

  it("is inert unless FACTORY_URL and FACTORY_TOKEN are both set and the URL is http(s)", () => {
    expect(floorConfigFromEnv({}, dataDir)).toBeUndefined();
    expect(floorConfigFromEnv({ FACTORY_URL: "http://x:1" }, dataDir)).toBeUndefined();
    expect(floorConfigFromEnv({ FACTORY_TOKEN: "t" }, dataDir)).toBeUndefined();
    expect(floorConfigFromEnv({ FACTORY_URL: "file:///etc/passwd", FACTORY_TOKEN: "t" }, dataDir)).toBeUndefined();
    expect(floorConfigFromEnv({ FACTORY_URL: "http://x:8787", FACTORY_TOKEN: "t" }, dataDir)).toBeDefined();
  });

  it("intent floor status / reset work and never print the token", async () => {
    const out: string[] = [];
    const env = { FACTORY_URL: mock.url, FACTORY_TOKEN: TOKEN };
    const e = engineFor();
    e.start();
    await until(async () => (await mock.log()).length >= 1);
    await e.stop();
    engines.length = 0;
    expect(await runCli(["floor", "status", "--data-dir", dataDir], { out: (s) => out.push(s), err: (s) => out.push(s), env })).toBe(0);
    expect(out.join("\n")).toContain("human interventions: 0");
    expect(out.join("\n")).not.toContain(TOKEN);
    expect(await runCli(["floor", "reset", "--data-dir", dataDir], { out: (s) => out.push(s), err: (s) => out.push(s), env })).toBe(2); // needs --yes
    expect(await runCli(["floor", "reset", "--yes", "--data-dir", dataDir], { out: (s) => out.push(s), err: (s) => out.push(s), env })).toBe(0);
    expect(fs.existsSync(path.join(dataDir, "floor"))).toBe(false);
  });
});

describe("reporter standby takeover", () => {
  it("a reporter that found the lock taken takes over once the owner releases it", async () => {
    const { acquireLock, releaseLock, lockPath } = await import("../src/reporting/state.ts");
    expect(acquireLock(dataDir, "other-owner", Date.now())).toBe(true);
    const e = engineFor({ standbyMs: 20 });
    expect(e.start()).toBe(false);
    releaseLock(dataDir, "other-owner");
    await new Promise((r) => setTimeout(r, 200));
    expect(JSON.parse(fs.readFileSync(lockPath(dataDir), "utf8")).owner).not.toBe("other-owner");
  });
});

describe("compulsory heartbeat", () => {
  it("sends a heartbeat on every interval, also when a stage change goes out on the same tick, and records it", async () => {
    const e = engineFor({ heartbeatMs: 300, pollMs: 3_600_000 });
    expect(e.start()).toBe(true);
    const wo = mkWo();
    go(wo.id, "started"); // a change every tick: the old code sent only stage_change then, and skipped the heartbeat
    await sleep(330);
    go(wo.id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    await sleep(330);
    await until(async () => (await mock.log()).filter((x) => x.body.type === "heartbeat").length >= 2, 4000);
    const log = await mock.log();
    expect(log.filter((x) => x.body.type === "stage_change").length).toBeGreaterThanOrEqual(1);
    const hb = JSON.parse(fs.readFileSync(path.join(dataDir, "floor", "last-heartbeat.json"), "utf8"));
    expect(hb.status).toBe(202);
  });

  it("an env interval can only make the heartbeat more frequent than 60 s", async () => {
    const { floorConfigFromEnv } = await import("../src/reporting/index.ts");
    const base = { FACTORY_URL: "http://x:1", FACTORY_TOKEN: "t" };
    expect(floorConfigFromEnv({ ...base, FACTORY_FLOOR_HEARTBEAT_MS: "300000" }, dataDir)?.heartbeatMs).toBe(60_000);
    expect(floorConfigFromEnv({ ...base, FACTORY_FLOOR_HEARTBEAT_MS: "30000" }, dataDir)?.heartbeatMs).toBe(30_000);
    expect(floorConfigFromEnv(base, dataDir)?.heartbeatMs).toBeUndefined(); // engine default: 60 s
  });
});
