import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { maxTokensFor, PipelineConfigSchema, thinkingFor } from "../src/pipeline/config.ts";
import { createLlmClient, describeZod } from "../src/pipeline/llm.ts";
import { TransportError, type ChatRequest, type JsonCallOptions, type Transport } from "../src/pipeline/types.ts";
import type { ModelsConfig } from "../src/models/registry.ts";
import type { PipelineEvalRecord } from "../src/eval/pipeline.ts";
import { renderPipelineReport, summarizeArm } from "../src/eval/pipeline-report.ts";

const workerCalls: Array<Record<string, unknown>> = [];
vi.mock("../src/worker/run.ts", () => ({
  runWorker: async (o: Record<string, unknown>) => {
    workerCalls.push(o);
    return { taskId: "t", status: "passed", changedFiles: [], scopeViolations: [], metrics: {}, events: [] };
  },
}));
vi.mock("../src/models/registry.ts", async (orig) => {
  const real = await orig<typeof import("../src/models/registry.ts")>();
  return { ...real, createFactoryRuntime: async () => ({ runtime: { fake: true } }), resolveModel: (_rt: unknown, ref: { provider: string; id: string }) => ({ provider: ref.provider, id: ref.id }) };
});

const MODELS: ModelsConfig = {
  providers: { fake: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions" } },
  candidates: [{ provider: "fake", id: "a", family: "qwen", contextWindow: 1000, maxTokens: 500, reasoning: true, verified: true }],
};
const A = { provider: "fake", id: "a" };
const Schema = z.object({ name: z.string() });
const call = (over: Partial<JsonCallOptions<{ name: string }>> = {}): JsonCallOptions<{ name: string }> => ({
  stage: "t",
  model: A,
  system: "ROLE: t",
  user: "go",
  schema: Schema,
  schemaDescription: describeZod(Schema),
  ...over,
});

function seq(replies: Array<string | object | TransportError>): Transport & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  const t = (async (req: ChatRequest) => {
    calls.push(JSON.parse(JSON.stringify(req)));
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    if (r instanceof Error) throw r;
    return { content: typeof r === "string" ? r : JSON.stringify(r), tokensIn: 10, tokensOut: 5 };
  }) as Transport & { calls: ChatRequest[] };
  t.calls = calls;
  return t;
}
const client = (t: Transport) => createLlmClient({ models: MODELS, transport: t, sleep: async () => {} });
const cutoff = () => new TransportError("bad_response", "response cut off at max_tokens before any content (reasoning used the budget)");

describe("config: reasoning knobs", () => {
  it("(d) old configs parse unchanged: no reasoning key appears, maxTokensFor falls back to llm.maxTokens", () => {
    const cfg = PipelineConfigSchema.parse({});
    expect("reasoning" in cfg).toBe(false);
    expect(maxTokensFor(cfg, "spec")).toBe(4096);
    expect(thinkingFor(cfg, "coder")).toBeUndefined();
    const live = PipelineConfigSchema.parse(JSON.parse(fs.readFileSync(path.resolve("config/pipeline.live.json"), "utf8")));
    expect(maxTokensFor(live, "triage")).toBe(4096);
    expect(thinkingFor(live, "coder")).toBe("off");
  });

  it("per-role override only affects that role; invalid values are rejected", () => {
    const cfg = PipelineConfigSchema.parse({ llm: { maxTokens: 2000 }, reasoning: { spec: { maxTokens: 9000 }, coder: { thinking: "high" } } });
    expect(maxTokensFor(cfg, "spec")).toBe(9000);
    expect(maxTokensFor(cfg, "triage")).toBe(2000);
    expect(thinkingFor(cfg, "coder")).toBe("high");
    expect(thinkingFor(cfg, "spec")).toBeUndefined();
    expect(PipelineConfigSchema.safeParse({ reasoning: { coder: { thinking: "max" } } }).success).toBe(false);
    expect(PipelineConfigSchema.safeParse({ reasoning: { spec: { maxTokens: 0 } } }).success).toBe(false);
  });
});

describe("(a) per-role maxTokens reaches the transport request", () => {
  it("uses the role value; unset roles keep llm.maxTokens", async () => {
    const cfg = PipelineConfigSchema.parse({ reasoning: { testAuthor: { maxTokens: 12000 } } });
    const t = seq([{ name: "x" }]);
    await client(t).completeJson(call({ maxTokens: maxTokensFor(cfg, "testAuthor") }));
    await client(t).completeJson(call({ maxTokens: maxTokensFor(cfg, "spec") }));
    expect(t.calls.map((c) => c.maxTokens)).toEqual([12000, 4096]);
  });
});

describe("(c) empty-content counting with the 2x/4x boost", () => {
  it("counts each cut-off reply and boosts max_tokens 2x then 4x (cap)", async () => {
    const t = seq([cutoff(), cutoff(), cutoff(), { name: "ok" }]);
    const r = await client(t).completeJson(call({ maxTokens: 100, maxRepairs: 5 }));
    expect(t.calls.map((c) => c.maxTokens)).toEqual([100, 200, 400, 400]);
    expect(r.ok).toBe(true);
    expect(r.usage.emptyContent).toBe(3);
    expect(r.attempts).toBe(4);
  });

  it("counts empty-string replies and 'no message content' errors; the count survives a final failure", async () => {
    const t = seq(["", new TransportError("bad_response", "response has no message content"), "   "]);
    const r = await client(t).completeJson(call({ maxTokens: 100, maxRepairs: 2 }));
    expect(r.ok).toBe(false);
    expect(r.usage.emptyContent).toBe(3);
  });

  it("a non-empty bad reply is not an empty-content event", async () => {
    const t = seq(["not json at all", { name: "ok" }]);
    const r = await client(t).completeJson(call({ maxRepairs: 2 }));
    expect(r.ok).toBe(true);
    expect(r.usage.emptyContent).toBeUndefined();
  });
});

describe("(d) unset config = identical old behaviour", () => {
  it("clean call: usage has exactly the old three fields and the request budget is unchanged", async () => {
    const t = seq([{ name: "x" }]);
    const r = await client(t).completeJson(call());
    expect(r.usage).toEqual({ tokensIn: 10, tokensOut: 5, usd: 0 });
    expect("emptyContent" in r.usage).toBe(false);
    expect(t.calls[0]!.maxTokens).toBe(500); // candidate maxTokens, as before
  });
});

describe("(b) thinking level reaches the worker call", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* Windows keeps the sqlite file locked until the process exits; the OS temp dir is cleaned up later */
      }
    }
  });

  it("realWorker forwards opts.thinkingLevel to runWorker, and omits it when unset", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-"));
    dirs.push(dir);
    const modelsFile = path.join(dir, "models.json");
    fs.writeFileSync(modelsFile, JSON.stringify(MODELS));
    const { buildDeps } = await import("../src/pipeline/deps.ts");
    const deps = await buildDeps({ dataDir: path.join(dir, "data"), modelsFile, pipelineFile: undefined, env: { FACTORY_PIPELINE: undefined } as unknown as NodeJS.ProcessEnv });
    const task = { id: "t1", cwd: dir } as never;
    await deps.worker(task, A, { agentDir: path.join(dir, "agent"), thinkingLevel: "high" });
    await deps.worker(task, A, { agentDir: path.join(dir, "agent") });
    expect(workerCalls[0]!.thinkingLevel).toBe("high");
    expect("thinkingLevel" in workerCalls[1]!).toBe(false);
  });
});

describe("eval report: empty-content rate", () => {
  const rec = (over: Partial<PipelineEvalRecord>): PipelineEvalRecord => ({
    caseId: "c",
    repoName: "r",
    arm: "B",
    rep: 0,
    terminal: "awaiting_merge",
    reachedAwaitingMerge: true,
    mergeable: true,
    falseAccept: false,
    specAutoApproved: true,
    perStage: {},
    tokensIn: 1,
    tokensOut: 1,
    usd: 0,
    wallMs: 1000,
    stageWallMs: {},
    rateLimited: { llm: 0, worker: 0 },
    ...over,
  });

  it("rate = empty replies / JSON calls, worker/implement excluded; absent field = 0", () => {
    const rows = [
      rec({ perStage: { spec: { calls: 2, tokensIn: 1, tokensOut: 1, usd: 0, emptyContent: 1 }, implement: { calls: 5, tokensIn: 1, tokensOut: 1, usd: 0 } } }),
      rec({ caseId: "d", perStage: { triage: { calls: 2, tokensIn: 1, tokensOut: 1, usd: 0 } } }),
      rec({ arm: "A", terminal: "worker_only", perStage: { worker: { calls: 1, tokensIn: 1, tokensOut: 1, usd: 0 } } }),
    ];
    expect(summarizeArm(rows, "B").emptyContent).toEqual({ empty: 1, calls: 4, rate: 0.25 });
    expect(summarizeArm(rows, "A").emptyContent).toEqual({ empty: 0, calls: 0, rate: 0 });
    const md = renderPipelineReport(rows, { date: "2026-12-10" });
    expect(md).toContain("Empty-content rate");
    expect(md).toContain("B 1/4 (25.0%)");
    expect(md).toContain("A n/a (no JSON calls)");
  });
});
