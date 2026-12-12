import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ModelsConfig } from "../src/models/registry.ts";
import { PipelineConfigSchema } from "../src/pipeline/config.ts";
import { withLlmFallback, withWorkerFallback } from "../src/pipeline/deps.ts";
import { effectiveConfig, listPresets, loadModelSettings, saveModelSettings, unknownRefs, usableFallbacks } from "../src/pipeline/settings.ts";
import type { JsonCallOptions, LlmClient, ModelRef, PipelineDeps, WorkerRunner } from "../src/pipeline/types.ts";
import type { WorkerResult } from "../src/worker/types.ts";

const MODELS: ModelsConfig = {
  providers: {
    a: { baseUrl: "https://a.example/v1", apiKeyEnv: "A_KEY", api: "openai-completions" },
    b: { baseUrl: "https://b.example/v1", apiKeyEnv: "B_KEY", api: "openai-completions" },
    c: { baseUrl: "https://c.example/v1", apiKeyEnv: "C_KEY", api: "openai-completions" },
  },
  candidates: [
    { provider: "a", id: "m1", family: "x", contextWindow: 1000, maxTokens: 100, reasoning: false, verified: true },
    { provider: "b", id: "m2", family: "y", contextWindow: 1000, maxTokens: 100, reasoning: false, verified: true },
    { provider: "c", id: "m3", family: "z", contextWindow: 1000, maxTokens: 100, reasoning: false, verified: true },
  ],
};
const A: ModelRef = { provider: "a", id: "m1" };
const B: ModelRef = { provider: "b", id: "m2" };
const C: ModelRef = { provider: "c", id: "m3" };

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "sf-ms-"));

function configDir(): string {
  const d = tmp();
  fs.writeFileSync(path.join(d, "pipeline.json"), JSON.stringify({ roles: { coder: [A] } }));
  fs.writeFileSync(path.join(d, "pipeline.fast.json"), JSON.stringify({ _comment: "fast one", llm: { timeoutMs: 999 }, roles: { coder: [B] }, fallback: [C] }));
  fs.writeFileSync(path.join(d, "other.json"), "{}");
  return d;
}

const result = (over: Partial<WorkerResult>): WorkerResult => ({
  taskId: "t",
  model: "x",
  status: "submitted",
  failure: "none",
  changedFiles: [],
  scopeViolations: [],
  metrics: { turns: 1, toolCalls: 0, toolErrors: 0, guardBlocks: 0, tokensIn: 10, tokensOut: 5, cacheRead: 0, costUsd: 0, wallMs: 1 },
  events: [],
  ...over,
});

function fakeDeps(fallback: ModelRef[], logs: string[] = []): PipelineDeps {
  return { models: MODELS, config: PipelineConfigSchema.parse({ fallback }), log: (m: string) => logs.push(m) } as unknown as PipelineDeps;
}

describe("model settings", () => {
  it("lists presets with pipeline.json first and reads their note", () => {
    const p = listPresets(configDir());
    expect(p.map((x) => x.name)).toEqual(["default", "fast"]);
    expect(p[1]!.note).toBe("fast one");
  });

  it("applies the preset, then role and fallback overrides", () => {
    const d = configDir();
    const base = effectiveConfig(d, path.join(d, "pipeline.json"), "default", undefined);
    expect(base.config.roles.coder).toEqual([A]);
    expect(base.source).toBe("default");
    const preset = effectiveConfig(d, path.join(d, "pipeline.json"), "default", { preset: "pipeline.fast.json" });
    expect(preset.config.roles.coder).toEqual([B]);
    expect(preset.config.llm.timeoutMs).toBe(999);
    expect(preset.config.fallback).toEqual([C]);
    const over = effectiveConfig(d, path.join(d, "pipeline.json"), "default", { preset: "pipeline.fast.json", roles: { coder: [C] }, fallback: [] });
    expect(over.config.roles.coder).toEqual([C]);
    expect(over.config.fallback).toEqual([]);
    expect(over.source).toContain("overrides (coder, fallback)");
  });

  it("rejects a missing preset and reports unknown models", () => {
    const d = configDir();
    expect(() => effectiveConfig(d, path.join(d, "pipeline.json"), "default", { preset: "pipeline.nope.json" })).toThrow(/not in/);
    expect(unknownRefs(MODELS, { roles: { coder: [{ provider: "a", id: "zz" }] }, fallback: [B] })).toEqual(["a/zz"]);
  });

  it("round-trips the settings file", () => {
    const d = tmp();
    expect(loadModelSettings(d)).toBeUndefined();
    saveModelSettings(d, { preset: "pipeline.fast.json", roles: { planner: [A] } });
    expect(loadModelSettings(d)).toMatchObject({ preset: "pipeline.fast.json", roles: { planner: [A] } });
    fs.writeFileSync(path.join(d, "model-settings.json"), "{not json");
    expect(() => loadModelSettings(d)).toThrow(/invalid/);
  });

  it("usable fallbacks skip tried models and models without keys", () => {
    const cfg = PipelineConfigSchema.parse({ fallback: [A, B, C, { provider: "a", id: "unknown" }] });
    expect(usableFallbacks(MODELS, cfg, [A], { A_KEY: "1", C_KEY: "1" })).toEqual([C]);
  });
});

describe("provider fallback", () => {
  it("worker: a provider failure moves to the next usable fallback, keeps the changes note, sums usage", async () => {
    const calls: Array<{ model: string; goal: string }> = [];
    const inner: WorkerRunner = async (task, model) => {
      calls.push({ model: `${model.provider}/${model.id}`, goal: task.goal });
      if (model.provider === "a") return result({ status: "error", failure: "provider_auth", changedFiles: ["src/x.ts"] });
      return result({ model: `${model.provider}/${model.id}` });
    };
    const logs: string[] = [];
    const deps = fakeDeps([B, C], logs);
    const w = withWorkerFallback(inner, () => deps, { B_KEY: "1", C_KEY: "1" });
    const r = await w({ id: "t", goal: "do it" } as never, A, { agentDir: "x" });
    expect(r.status).toBe("submitted");
    expect(calls.map((c) => c.model)).toEqual(["a/m1", "b/m2"]);
    expect(calls[1]!.goal).toContain("src/x.ts");
    expect(r.metrics.tokensIn).toBe(20);
    expect(logs[0]).toMatch(/falling back to b\/m2/);
  });

  it("worker: a model failure that is not the provider's is returned as is", async () => {
    let n = 0;
    const inner: WorkerRunner = async () => (n++, result({ status: "error", failure: "stalled_repeat" }));
    const w = withWorkerFallback(inner, () => fakeDeps([B]), { B_KEY: "1" });
    expect((await w({ id: "t", goal: "g" } as never, A, { agentDir: "x" })).failure).toBe("stalled_repeat");
    expect(n).toBe(1);
  });

  it("llm: appends usable fallbacks, never for review calls", async () => {
    const seen: Array<ModelRef[] | undefined> = [];
    const inner: LlmClient = { completeJson: async (o) => (seen.push(o.fallbackModels), { ok: false, error: { kind: "transport", message: "x" }, usage: { tokensIn: 0, tokensOut: 0, usd: 0 }, attempts: 1, model: "a/m1" }) };
    const llm = withLlmFallback(inner, () => fakeDeps([B, C]), { B_KEY: "1" });
    const base: JsonCallOptions<unknown> = { stage: "spec", model: A, system: "s", user: "u", schema: z.unknown(), schemaDescription: "" };
    await llm.completeJson(base);
    await llm.completeJson({ ...base, stage: "review:security" });
    expect(seen).toEqual([[B], undefined]);
  });
});
