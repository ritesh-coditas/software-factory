import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFactoryRuntime, ModelsConfigSchema, resolveModel, type FactoryModelRuntime } from "../src/models/registry.ts";
import { materializeFixture, taskById } from "../src/spike/fixture.ts";
import { mockConfig, startMockServer, type Action, type MockServer } from "../src/spike/mock-server.ts";
import { submitDeadlines } from "../src/worker/guard.ts";
import { runWorker } from "../src/worker/run.ts";
import type { WorkerTask } from "../src/worker/types.ts";

/**
 * Lessons from the first real run (wo_2f98bda0a5c5): workers explored for 20+ turns without editing, and 429s ate the
 * turn budget. These drive the real pi harness against scripted mock models.
 */

const submit: Action = { calls: [{ name: "submit_result", args: { status: "done", summary: "done", files_changed: [] } }] };
const text = (m: { content?: unknown }) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));

// per-model scripts, keyed by model id
const scripts: Record<string, (messages: Array<{ role: string; content?: unknown }>) => Action> = {};

let server: MockServer;
let rt: FactoryModelRuntime;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-steer-"));
let counter = 0;

beforeAll(async () => {
  server = await startMockServer({ custom: ({ messages, model }) => scripts[model]!(messages) });
  const cfg = ModelsConfigSchema.parse(mockConfig(server.url, ["custom-explorer", "custom-flaky", "custom-quiet", "custom-scoutdrift", "custom-scoutdeaf", "custom-abort"]));
  rt = await createFactoryRuntime(cfg, path.join(tmp, "pi-agent"));
});
afterAll(async () => {
  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function run(persona: string, extra: Partial<WorkerTask>) {
  const t = taskById("bugfix_paginate");
  const cwd = path.join(tmp, `run${++counter}`, "repo");
  materializeFixture(cwd);
  const model = resolveModel(rt, { provider: "mock", id: `mock-${persona}` })!;
  const result = await runWorker({
    task: { id: `steer#${counter}`, cwd, goal: t.goal, filesWhitelist: t.filesWhitelist, budget: { maxTurns: 10, maxTokens: 500_000, timeoutMs: 60_000 }, ...extra },
    model,
    modelRuntime: rt.runtime,
    agentDir: rt.agentDir,
  });
  return { result, kinds: result.events.map((e) => e.kind) };
}

describe("explore nudge", () => {
  it("a worker that only reads is told once to start editing, and sees the message", async () => {
    let sawNudge = false;
    let reads = 0;
    scripts["mock-custom-explorer"] = (messages) => {
      if (messages.some((m) => /Stop exploring now/.test(text(m)))) {
        sawNudge = true;
        return submit;
      }
      reads++;
      return { calls: [{ name: "read", args: { path: reads % 2 ? "src/paginate.js" : "package.json", offset: reads } }] };
    };
    const { result, kinds } = await run("custom-explorer", { exploreNudgeAt: 3 });
    expect(kinds.filter((k) => k === "nudge_explore")).toHaveLength(1);
    expect(sawNudge).toBe(true);
    expect(result.status).toBe("submitted");
    expect(reads).toBe(3);
  });

  it("no nudge when exploreNudgeAt is unset", async () => {
    let n = 0;
    scripts["mock-custom-quiet"] = () => (++n <= 4 ? { calls: [{ name: "read", args: { path: "src/paginate.js", offset: n } }] } : submit);
    const { result, kinds } = await run("custom-quiet", {});
    expect(kinds).not.toContain("nudge_explore");
    expect(result.status).toBe("submitted");
  });
});

describe("submit deadline for read-only sessions (run 3: every scout hit its turn cap without submit_result)", () => {
  const scoutSubmit: Action = {
    calls: [{ name: "submit_result", args: { summary: "paginate is in src/paginate.js", key_files: [{ path: "src/paginate.js", lines: "1-5", why: "the function" }], facts: [] } }],
  };
  const scoutTask = (maxTurns: number): Partial<WorkerTask> => ({
    mode: "scout",
    filesWhitelist: [],
    protectedFiles: ["**"],
    budget: { maxTurns, maxTokens: 500_000, timeoutMs: 60_000 },
  });

  it("submitDeadlines: warn 4 turns before the cap, submit-only for the last 2; tiny budgets degrade sanely", () => {
    expect(submitDeadlines(16)).toEqual({ warnAfter: 12, submitOnlyAfter: 14 });
    expect(submitDeadlines(5)).toEqual({ warnAfter: 1, submitOnlyAfter: 3 });
    expect(submitDeadlines(4)).toEqual({ submitOnlyAfter: 2 });
    expect(submitDeadlines(3)).toEqual({ submitOnlyAfter: 1 });
    expect(submitDeadlines(2)).toEqual({});
  });

  it("a scout that keeps re-checking is warned, then limited to submit_result, and its findings are kept", async () => {
    let reads = 0;
    let sawWarning = false;
    scripts["mock-custom-scoutdrift"] = (messages) => {
      if (messages.some((m) => /turns left/.test(text(m)))) sawWarning = true;
      // Ignores the warning (like the live scouts), obeys the final notice.
      if (messages.some((m) => /Call submit_result NOW/.test(text(m)))) return scoutSubmit;
      reads++;
      return { calls: [{ name: "read", args: { path: reads % 2 ? "src/paginate.js" : "package.json", offset: reads } }] };
    };
    const { result, kinds } = await run("custom-scoutdrift", scoutTask(8));
    expect(sawWarning).toBe(true);
    expect(kinds.filter((k) => k === "nudge_submit")).toHaveLength(2);
    expect(result.status, JSON.stringify(result.events)).toBe("submitted");
    expect(result.scout?.key_files[0]?.path).toBe("src/paginate.js");
    expect(reads).toBe(6); // turns 1-6 explore; the notice arrives before turn 7
    expect(kinds).not.toContain("block_submit_only");
  });

  it("in the submit-only turns every other tool is blocked; a scout that never submits still stops at the cap", async () => {
    let reads = 0;
    scripts["mock-custom-scoutdeaf"] = () => {
      reads++;
      return { calls: [{ name: "read", args: { path: "src/paginate.js", offset: reads } }] };
    };
    const { result, kinds } = await run("custom-scoutdeaf", scoutTask(6));
    expect(kinds.filter((k) => k === "block_submit_only")).toHaveLength(2); // turns 5 and 6
    expect(kinds).toContain("abort_budget");
    expect(result.status).toBe("budget_exceeded");
    expect(result.scout).toBeUndefined();
    // Stopped at the cap. (metrics.turns also counts the request pi aborts, so it reads one higher.)
    expect(result.events.find((e) => e.kind === "abort_budget")?.detail).toBe("turns 6");
  });
});

describe("provider errors do not eat the turn budget", () => {
  it("two 429s inside a 3-turn budget: retried in-session, run still submits", async () => {
    let calls = 0;
    let ok = 0;
    scripts["mock-custom-flaky"] = () => {
      calls++;
      if (calls === 2 || calls === 3) return { httpStatus: 429 };
      ok++;
      return ok < 3 ? { calls: [{ name: "read", args: { path: "src/paginate.js", offset: ok } }] } : submit;
    };
    const { result } = await run("custom-flaky", { budget: { maxTurns: 3, maxTokens: 500_000, timeoutMs: 60_000 }, retry: { maxRetries: 3, baseDelayMs: 10 } });
    expect(calls).toBe(5);
    expect(result.status).toBe("submitted");
    expect(result.metrics.turns).toBeLessThanOrEqual(3);
  }, 30_000);
});

describe("token accounting (run 1: the re-sent 24k context pack ate the 400k budget in ~10 turns)", async () => {
  const { addTurnUsage, newGuardState } = await import("../src/worker/guard.ts");
  it("budgets count new tokens; the re-sent context is billed but not budgeted twice", () => {
    const st = newGuardState();
    for (const input of [20_000, 22_000, 23_000, 23_000]) addTurnUsage(st, { input, output: 500 });
    expect(st.tokens).toBe(88_000 + 2_000);
    expect(st.fresh).toBe(23_000 + 2_000);
    addTurnUsage(st, { input: 9_000, output: 100 }); // context shrank (old results elided): nothing new read
    expect(st.fresh).toBe(25_100);
  });
});

describe("diagnostics on edit (run 4: lint errors surfaced only after submit, rounds ping-ponged)", async () => {
  const { editDiagnostics } = await import("../src/worker/guard.ts");
  const fsx = await import("node:fs");
  const osx = await import("node:os");
  const px = await import("node:path");
  it("appends the check's error rows for a JS/TS file; silent when clean or not code", async () => {
    const d = fsx.mkdtempSync(px.join(osx.tmpdir(), "factory-editdiag-"));
    try {
      fsx.writeFileSync(px.join(d, "a.ts"), "x");
      fsx.writeFileSync(px.join(d, "lint.js"), "console.log('  3:7  error  Unexpected any  @typescript-eslint/no-explicit-any'); process.exit(1)");
      const r = await editDiagnostics({ cwd: d, editCheckCmd: "node lint.js {files}" }, "a.ts");
      expect(r?.count).toBe(1);
      expect(r?.text).toMatch(/3:7 +error +Unexpected any/);
      expect(await editDiagnostics({ cwd: d, editCheckCmd: "node -e \"process.exit(0)\" {files}" }, "a.ts")).toBeUndefined();
      expect(await editDiagnostics({ cwd: d, editCheckCmd: "node lint.js {files}" }, "README.md")).toBeUndefined();
      // the event loop keeps running while the check runs (the lease heartbeat is a setInterval)
      let ticks = 0;
      const iv = setInterval(() => ticks++, 10);
      await editDiagnostics({ cwd: d, editCheckCmd: "node -e \"setTimeout(()=>process.exit(1),300)\" {files}" }, "a.ts");
      clearInterval(iv);
      expect(ticks).toBeGreaterThan(5);
    } finally {
      fsx.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("caller abort (follow-up amendment interrupts the stage)", () => {
  it("an aborted signal stops the session at the next safe point and reports failure 'aborted'", async () => {
    const ac = new AbortController();
    let calls = 0;
    scripts["mock-custom-abort"] = () => {
      calls++;
      if (calls === 2) ac.abort();
      return { calls: [{ name: "read", args: { path: calls % 2 ? "src/paginate.js" : "package.json" } }] };
    };
    const { result } = await run("custom-abort", { signal: ac.signal, budget: { maxTurns: 30, maxTokens: 500_000, timeoutMs: 60_000 } });
    expect(result.failure).toBe("aborted");
    expect(result.status).toBe("stalled");
    expect(calls).toBeLessThan(6);
  });
  it("a signal that is already aborted never prompts the model", async () => {
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    scripts["mock-custom-abort"] = () => {
      calls++;
      return submit;
    };
    const { result } = await run("custom-abort", { signal: ac.signal });
    expect(result.failure).toBe("aborted");
    expect(calls).toBe(0);
  });
});
