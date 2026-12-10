import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFactoryRuntime, ModelsConfigSchema, resolveModel, type FactoryModelRuntime } from "../src/models/registry.ts";
import { materializeFixture, taskById } from "../src/spike/fixture.ts";
import { mockConfig, startMockServer, type Action, type MockServer } from "../src/spike/mock-server.ts";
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
  const cfg = ModelsConfigSchema.parse(mockConfig(server.url, ["custom-explorer", "custom-flaky", "custom-quiet"]));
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
