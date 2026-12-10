import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildPiModelsJson,
  createFactoryRuntime,
  fetchCatalog,
  loadModelsConfig,
  ModelsConfigSchema,
  preflight,
  providerKey,
  resolveModel,
} from "../src/models/registry.ts";
import { taskById, materializeFixture } from "../src/spike/fixture.ts";
import { startMockServer, type MockServer } from "../src/spike/mock-server.ts";
import { runWorker } from "../src/worker/run.ts";

let server: MockServer;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-reg-"));
beforeAll(async () => {
  server = await startMockServer();
});
afterAll(async () => {
  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const cfgFor = (apiKeyEnv: string, ids: string[]) =>
  ModelsConfigSchema.parse({
    providers: { mock: { baseUrl: server.url, apiKeyEnv, api: "openai-completions", compat: { supportsDeveloperRole: false } } },
    candidates: ids.map((id) => ({ provider: "mock", id })),
  });

describe("shipped config/models.json", () => {
  const cfg = loadModelsConfig(path.resolve("config/models.json"));
  it("parses, every candidate maps to a provider, ids are unique", () => {
    expect(cfg.candidates.length).toBeGreaterThan(0);
    const keys = cfg.candidates.map((c) => `${c.provider}/${c.id}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it("never contains a literal secret (keys only by env var name)", () => {
    const raw = fs.readFileSync(path.resolve("config/models.json"), "utf8");
    expect(raw).not.toMatch(/apiKeyLiteral/);
    expect(raw).not.toMatch(/nvapi-|sk-or-|sk-[A-Za-z0-9]{20,}/);
  });
  it("generates pi models.json referencing keys as $ENV, with bearer auth", () => {
    const pi = buildPiModelsJson(cfg) as { providers: Record<string, { apiKey: string; authHeader: boolean; models: unknown[] }> };
    expect(pi.providers.nim!.apiKey).toBe("$NVIDIA_API_KEY");
    expect(pi.providers.openrouter!.apiKey).toBe("$OPENROUTER_API_KEY");
    expect(pi.providers.nim!.authHeader).toBe(true);
    expect(pi.providers.nim!.models.length).toBe(cfg.candidates.filter((c) => c.provider === "nim").length);
  });
  it("pi accepts the generated file and resolves every candidate", async () => {
    // cloudflare's baseUrl needs ${CLOUDFLARE_ACCOUNT_ID} and bedrock's ${AWS_REGION}; without them that provider is skipped (see cloudflare.test.ts, bedrock.test.ts)
    const rt = await createFactoryRuntime(cfg, path.join(tmp, "pi-shipped"), { ...process.env, CLOUDFLARE_ACCOUNT_ID: "test-account", AWS_REGION: "ap-south-1" });
    for (const c of cfg.candidates) expect(resolveModel(rt, c), `${c.provider}/${c.id}`).toBeDefined();
  });
});

describe("api key plumbing (same path NIM/OpenRouter use)", () => {
  it("$ENV key is resolved by pi and sent as a Bearer token", async () => {
    process.env.FACTORY_TEST_KEY = "k-abc-123";
    try {
      const cfg = cfgFor("FACTORY_TEST_KEY", ["mock-good"]);
      const rt = await createFactoryRuntime(cfg, path.join(tmp, "pi-env"));
      const model = resolveModel(rt, { provider: "mock", id: "mock-good" })!;
      const t = taskById("bugfix_paginate");
      const cwd = path.join(tmp, "repo-env");
      materializeFixture(cwd);
      const r = await runWorker({
        task: { id: "t", cwd, goal: t.goal, filesWhitelist: t.filesWhitelist, protectedFiles: t.protectedFiles, budget: t.budget },
        model,
        modelRuntime: rt.runtime,
        agentDir: rt.agentDir,
      });
      expect(r.status).toBe("submitted");
      expect(server.lastAuth()).toBe("Bearer k-abc-123");
    } finally {
      delete process.env.FACTORY_TEST_KEY;
    }
  });
});

describe("preflight", () => {
  it("fetchCatalog lists model ids", async () => {
    const cfg = cfgFor("FACTORY_PF_KEY", ["mock-good"]);
    const ids = await fetchCatalog(cfg.providers.mock!, { FACTORY_PF_KEY: "x" });
    expect(ids).toContain("mock-good");
    expect(ids).toContain("mock-loop");
  });

  it("classifies ok / not_in_catalog / no_key without spending tokens", async () => {
    const cfg = cfgFor("FACTORY_PF_KEY", ["mock-good", "mock-does-not-exist"]);
    const withKey = await preflight(cfg, { FACTORY_PF_KEY: "x" });
    expect(withKey.map((p) => [p.candidate.id, p.status])).toEqual([
      ["mock-good", "ok"],
      ["mock-does-not-exist", "not_in_catalog"],
    ]);
    const noKey = await preflight(cfg, {});
    expect(noKey.every((p) => p.status === "no_key")).toBe(true);
  });

  it("a dead catalog endpoint does not block (catalog_error), real failures surface in the run", async () => {
    const cfg = ModelsConfigSchema.parse({
      providers: { dead: { baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "K", api: "openai-completions" } },
      candidates: [{ provider: "dead", id: "m" }],
    });
    const r = await preflight(cfg, { K: "x" });
    expect(r[0]!.status).toBe("catalog_error");
  });

  it("providerKey prefers literal, falls back to env", () => {
    expect(providerKey({ baseUrl: "http://x", api: "openai-completions", apiKeyLiteral: "lit", apiKeyEnv: "E" }, { E: "env" })).toBe("lit");
    expect(providerKey({ baseUrl: "http://x", api: "openai-completions", apiKeyEnv: "E" }, { E: "env" })).toBe("env");
    expect(providerKey({ baseUrl: "http://x", api: "openai-completions", apiKeyEnv: "E" }, {})).toBeUndefined();
  });

  it("config with an unknown provider is rejected", () => {
    const f = path.join(tmp, "bad.json");
    fs.writeFileSync(f, JSON.stringify({ providers: {}, candidates: [{ provider: "nope", id: "x" }] }));
    expect(() => loadModelsConfig(f)).toThrow(/unknown provider/);
  });
});
