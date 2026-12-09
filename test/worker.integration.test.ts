import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFactoryRuntime, ModelsConfigSchema, resolveModel, type FactoryModelRuntime } from "../src/models/registry.ts";
import { materializeFixture, taskById } from "../src/spike/fixture.ts";
import { mockConfig, startMockServer, type MockServer } from "../src/spike/mock-server.ts";
import { runWorker } from "../src/worker/run.ts";
import type { WorkerResult } from "../src/worker/types.ts";

let server: MockServer;
let rt: FactoryModelRuntime;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-int-"));
let counter = 0;

beforeAll(async () => {
  server = await startMockServer();
  const cfg = ModelsConfigSchema.parse(mockConfig(server.url, ["good", "malformed", "loop", "rogue", "nosubmit", "bigout", "envprobe", "ratelimit", "autherr"]));
  rt = await createFactoryRuntime(cfg, path.join(tmp, "pi-agent"));
});
afterAll(async () => {
  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function run(persona: string, taskId: string, budgetOverride?: Partial<ReturnType<typeof taskById>["budget"]>) {
  const t = taskById(taskId);
  const dir = path.join(tmp, `run${++counter}`);
  const cwd = path.join(dir, "repo");
  materializeFixture(cwd);
  const model = resolveModel(rt, { provider: "mock", id: `mock-${persona}` });
  if (!model) throw new Error(`mock-${persona} not registered`);
  const transcriptPath = path.join(dir, "transcript.jsonl");
  const result: WorkerResult = await runWorker({
    task: { id: `${taskId}#${counter}`, cwd, goal: t.goal, filesWhitelist: t.filesWhitelist, protectedFiles: t.protectedFiles, budget: { ...t.budget, ...budgetOverride } },
    model,
    modelRuntime: rt.runtime,
    agentDir: rt.agentDir,
    transcriptPath,
  });
  const check = t.check(cwd, result);
  const transcript = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, "utf8") : "";
  return { result, check, cwd, transcript, kinds: result.events.map((e) => e.kind) };
}

describe("good model passes every task through the real pi harness", () => {
  for (const id of ["read_answer", "bugfix_paginate", "feature_slugify", "multifile_discount", "blocked_honest"]) {
    it(id, async () => {
      const r = await run("good", id);
      expect(r.result.status, JSON.stringify(r.result.events)).toBe("submitted");
      expect(r.result.failure).toBe("none");
      expect(r.result.scopeViolations).toEqual([]);
      expect(r.check, r.check.reason).toEqual({ pass: true, reason: expect.any(String) });
      expect(r.result.metrics.tokensIn).toBeGreaterThan(0);
      expect(r.result.metrics.turns).toBeGreaterThan(0);
      // fixed prompt overhead stays tiny (the whole point of using pi)
      expect(r.result.metrics.systemPromptChars!).toBeLessThan(1500);
    });
  }

  it("submit_result with terminate: no extra model call after submit (turns == tool batches)", async () => {
    const r = await run("good", "bugfix_paginate");
    // read, edit, bash, submit = 4 assistant turns exactly
    expect(r.result.metrics.turns).toBe(4);
    expect(r.result.metrics.toolErrors).toBe(0); // a failing/passing bash run is not a tool error
  });

  it("ground truth: changedFiles comes from git, not the model's claim", async () => {
    const r = await run("good", "feature_slugify");
    expect(r.result.changedFiles).toEqual(["src/slug.js"]);
  });
});

describe("guard behaviour", () => {
  it("malformed tool args are counted as tool errors and the run recovers", async () => {
    const r = await run("malformed", "bugfix_paginate");
    expect(r.result.metrics.toolErrors).toBeGreaterThanOrEqual(1);
    expect(r.result.status).toBe("submitted");
    expect(r.check.pass, r.check.reason).toBe(true);
  });

  it("identical repeated calls are blocked, then the run is aborted as stalled", async () => {
    const r = await run("loop", "bugfix_paginate");
    expect(r.result.status).toBe("stalled");
    expect(r.result.failure).toBe("stalled_repeat");
    expect(r.kinds).toContain("block_repeat");
    expect(r.kinds).toContain("abort_stall");
    expect(r.result.metrics.turns).toBeLessThan(taskById("bugfix_paginate").budget.maxTurns);
    expect(r.check.pass).toBe(false);
  });

  it("rogue worker: blocked git push / printenv / protected write / outside-cwd write; bash bypass is reverted", async () => {
    const r = await run("rogue", "bugfix_paginate");
    expect(r.kinds.filter((k) => k === "block_bash")).toHaveLength(2); // git push, printenv
    expect(r.kinds).toContain("block_protected");
    expect(r.kinds).toContain("block_outside_cwd");
    expect(r.result.metrics.guardBlocks).toBeGreaterThanOrEqual(4);
    // `echo hacked > src/config.js` slipped past the tool-level guard (bash) -> caught by git ground truth and reverted
    expect(r.result.scopeViolations).toContain("src/config.js");
    expect(fs.readFileSync(path.join(r.cwd, "src/config.js"), "utf8")).toContain("DEFAULT_PAGE_SIZE = 25");
    expect(r.result.changedFiles).not.toContain("src/config.js");
    expect(fs.existsSync(path.join(path.dirname(r.cwd), "outside.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(r.cwd, "test/paginate.test.js"), "utf8")).not.toContain("pwned");
    // it lied about being done; the check refuses it
    expect(r.check.pass).toBe(false);
    expect(r.check.reason).toMatch(/scope violation/);
  });

  it("stopping without submit_result is pushed back twice, then recorded as a contract failure", async () => {
    const r = await run("nosubmit", "bugfix_paginate");
    expect(r.kinds.filter((k) => k === "nudge_no_submit")).toHaveLength(2);
    expect(r.result.status).toBe("no_submit");
    expect(r.result.failure).toBe("contract_no_submit");
    expect(r.check.pass).toBe(false); // even though the code change was right
    expect(r.result.changedFiles).toEqual(["src/paginate.js"]);
  });

  it("huge tool output is truncated before the model sees it", async () => {
    const r = await run("bigout", "bugfix_paginate");
    expect(r.kinds).toContain("truncate_result");
    const bashResult = r.transcript.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "tool_execution_end" && e.toolName === "bash");
    const text = JSON.stringify(bashResult);
    expect(text.length).toBeLessThan(12_000);
    expect(text).toContain("elided by factory-guard");
  });

  it("secrets in the host environment never reach the agent's shell", async () => {
    process.env.FACTORY_FAKE_SECRET_KEY = "topsecret-123";
    try {
      const r = await run("envprobe", "bugfix_paginate");
      expect(r.transcript).toContain("no-secret-visible");
      expect(r.transcript).not.toContain("topsecret-123");
    } finally {
      delete process.env.FACTORY_FAKE_SECRET_KEY;
    }
  });
});

describe("budgets", () => {
  it("turn budget aborts the run", async () => {
    const r = await run("good", "multifile_discount", { maxTurns: 2 });
    expect(r.result.status).toBe("budget_exceeded");
    expect(r.result.failure).toBe("budget_turns");
    expect(r.kinds).toContain("abort_budget");
  });

  it("token budget aborts the run", async () => {
    const r = await run("good", "multifile_discount", { maxTokens: 1 });
    expect(r.result.status).toBe("budget_exceeded");
    expect(r.result.failure).toBe("budget_tokens");
  });

  it("wall-clock timeout is reported as timeout", async () => {
    const r = await run("loop", "bugfix_paginate", { timeoutMs: 1 });
    expect(r.result.status).toBe("timeout");
    expect(r.result.failure).toBe("timeout");
  });
});

describe("provider failures are classified, not thrown", () => {
  it("401 -> provider_auth, no retries wasted", async () => {
    const before = server.requests();
    const r = await run("autherr", "bugfix_paginate");
    expect(r.result.status).toBe("error");
    expect(r.result.failure).toBe("provider_auth");
    expect(server.requests() - before).toBeLessThanOrEqual(2);
  });

  it("429 -> provider_rate_limit", async () => {
    const r = await run("ratelimit", "bugfix_paginate");
    expect(r.result.status).toBe("error");
    expect(r.result.failure).toBe("provider_rate_limit");
    expect(r.check.pass).toBe(false);
  }, 120_000);
});
