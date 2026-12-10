import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { classifyError, isRetryable } from "../src/models/failure.ts";
import { expandEnvTemplate, isUrlTemplate, MissingEnvError, resolveBaseUrl, templateVars } from "../src/models/envtemplate.ts";
import {
  buildPiModelsJson,
  createFactoryRuntime,
  fetchCatalog,
  loadModelsConfig,
  ModelsConfigSchema,
  preflight,
  resolveModel,
  resolveProviderUrls,
  unresolvedReason,
} from "../src/models/registry.ts";
import { loadPipelineConfig } from "../src/pipeline/config.ts";
import { buildDeps } from "../src/pipeline/deps.ts";
import { cloudflareErrorSummary, createLlmClient, describeZod, httpTransport } from "../src/pipeline/llm.ts";
import { TransportError, type ChatRequest } from "../src/pipeline/types.ts";
import { materializeFixture, taskById } from "../src/spike/fixture.ts";
import { startMockServer, type MockServer } from "../src/spike/mock-server.ts";
import { runWorker } from "../src/worker/run.ts";

/* Offline only: every "Cloudflare" endpoint below is a local server. */

const CF_URL = "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1";
const ACCT = "0123456789abcdef0123456789abcdef";
const TOKEN = "cf-test-TOPSECRET-token-55555";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-cf-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/* ------------------------------------------------------------------ */
/* ${ENV} substitution                                                 */
/* ------------------------------------------------------------------ */

describe("baseUrl env substitution", () => {
  it("lists referenced variables once, in order", () => {
    expect(templateVars("https://h/${A}/x/${B_2}/${A}")).toEqual(["A", "B_2"]);
    expect(templateVars("https://h/v1")).toEqual([]);
    expect(templateVars("https://h/$A/{B}/${1X}")).toEqual([]); // only ${NAME} with a valid name
  });

  it("substitutes from the env; a plain URL is returned unchanged", () => {
    expect(resolveBaseUrl(CF_URL, { CLOUDFLARE_ACCOUNT_ID: ACCT })).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCT}/ai/v1`);
    expect(resolveBaseUrl("https://integrate.api.nvidia.com/v1", {})).toBe("https://integrate.api.nvidia.com/v1");
    expect(expandEnvTemplate("${A}-${B}-${A}", { A: "1", B: "2" })).toBe("1-2-1");
  });

  it("a missing or empty variable fails with a message naming it (all of them), never a value", () => {
    const e = (() => {
      try {
        resolveBaseUrl("https://h/${CLOUDFLARE_ACCOUNT_ID}/${CLOUDFLARE_GATEWAY_ID}", { CLOUDFLARE_GATEWAY_ID: "", CLOUDFLARE_API_TOKEN: TOKEN }, "cloudflare");
      } catch (x) {
        return x;
      }
    })();
    expect(e).toBeInstanceOf(MissingEnvError);
    expect((e as MissingEnvError).variables).toEqual(["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"]);
    expect((e as Error).message).toBe('provider "cloudflare" baseUrl needs env vars CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_GATEWAY_ID, which are not set');
    expect((e as Error).message).not.toContain(TOKEN);
  });

  it("rejects a substituted value that breaks the URL, without echoing it", () => {
    expect(() => resolveBaseUrl("${BASE}/v1", { BASE: "not a url secret-ish" })).toThrow(/not a valid http\(s\) URL after substituting BASE/);
    try {
      resolveBaseUrl("${BASE}/v1", { BASE: "not a url secret-ish" });
    } catch (e) {
      expect((e as Error).message).not.toContain("secret-ish");
    }
  });

  it("schema accepts ${VAR} in a URL and still rejects non-URLs", () => {
    expect(isUrlTemplate(CF_URL)).toBe(true);
    expect(isUrlTemplate("ftp://x/${A}")).toBe(false);
    const ok = ModelsConfigSchema.safeParse({ providers: { cf: { baseUrl: CF_URL, apiKeyEnv: "T" } }, candidates: [] });
    expect(ok.success).toBe(true);
    const bad = ModelsConfigSchema.safeParse({ providers: { cf: { baseUrl: "accounts/${A}", apiKeyEnv: "T" } }, candidates: [] });
    expect(bad.success).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Shipped config                                                      */
/* ------------------------------------------------------------------ */

describe("shipped cloudflare config", () => {
  const cfg = loadModelsConfig(path.resolve("config/models.json"));

  it("declares the cloudflare provider by env var names only, with an unverified MiniMax candidate", () => {
    const p = cfg.providers.cloudflare!;
    expect(p.baseUrl).toBe(CF_URL);
    expect(p.apiKeyEnv).toBe("CLOUDFLARE_API_TOKEN");
    expect(p.api).toBe("openai-completions");
    const c = cfg.candidates.find((x) => x.provider === "cloudflare" && x.id === "minimax/m3.1-flash");
    expect(c).toBeDefined();
    expect(c!.verified).toBe(false);
    expect(c!.family).toBe("minimax");
  });

  it("pipeline.cloudflare.json parses, keeps the scout block, and puts every role but the reviewer on Cloudflare MiniMax", () => {
    const pc = loadPipelineConfig(path.resolve("config/pipeline.cloudflare.json"));
    expect(pc.scout.enabled).toBe(true);
    const cf = { provider: "cloudflare", id: "minimax/m3.1-flash" };
    for (const role of ["triage", "spec", "testAuthor", "planner", "coder", "scout"] as const) expect(pc.roles[role], role).toEqual([cf]);
    // review.ts drops same-family reviewers, so the reviewer must be a non-minimax model that exists in models.json
    const rev = pc.roles.reviewer!;
    expect(rev.length).toBeGreaterThan(0);
    for (const r of rev) {
      const c = cfg.candidates.find((x) => x.provider === r.provider && x.id === r.id);
      expect(c, `${r.provider}/${r.id}`).toBeDefined();
      expect(c!.family).not.toBe("minimax");
    }
  });
});

/* ------------------------------------------------------------------ */
/* Registry (pi side)                                                  */
/* ------------------------------------------------------------------ */

describe("registry: cloudflare provider registration and resolution", () => {
  const cfg = loadModelsConfig(path.resolve("config/models.json"));
  const CF = { provider: "cloudflare", id: "minimax/m3.1-flash" };

  it("pi models.json gets the resolved URL and a $ENV token reference (never the token)", () => {
    const pi = buildPiModelsJson(cfg, { CLOUDFLARE_ACCOUNT_ID: ACCT, CLOUDFLARE_API_TOKEN: TOKEN }) as {
      providers: Record<string, { baseUrl: string; apiKey: string; compat?: Record<string, unknown>; models: Array<{ id: string }> }>;
    };
    const p = pi.providers.cloudflare!;
    expect(p.baseUrl).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCT}/ai/v1`);
    expect(p.apiKey).toBe("$CLOUDFLARE_API_TOKEN");
    expect(p.compat).toMatchObject({ supportsDeveloperRole: false, supportsStore: false });
    expect(p.models.map((m) => m.id)).toContain("minimax/m3.1-flash");
    expect(JSON.stringify(pi)).not.toContain(TOKEN);
  });

  it("without CLOUDFLARE_ACCOUNT_ID only cloudflare is left out, with a reason naming the variable", () => {
    const { resolved, unresolved } = resolveProviderUrls(cfg, { AWS_REGION: "ap-south-1" });
    expect(Object.keys(unresolved)).toEqual(["cloudflare"]);
    expect(unresolved.cloudflare).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(resolved.nim).toBe("https://integrate.api.nvidia.com/v1");
    const pi = buildPiModelsJson(cfg, { AWS_REGION: "ap-south-1" }) as { providers: Record<string, unknown> };
    expect(pi.providers.cloudflare).toBeUndefined();
    expect(pi.providers.nim).toBeDefined();
  });

  it("pi resolves the cloudflare candidate when the account id is set", async () => {
    const rt = await createFactoryRuntime(cfg, path.join(tmp, "pi-cf"), { CLOUDFLARE_ACCOUNT_ID: ACCT, AWS_REGION: "ap-south-1" });
    const m = resolveModel(rt, CF);
    expect(m).toBeDefined();
    expect(m!.baseUrl).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCT}/ai/v1`);
    expect(unresolvedReason(rt, CF)).toBeUndefined();
    for (const c of cfg.candidates) expect(resolveModel(rt, c), `${c.provider}/${c.id}`).toBeDefined();
  });

  it("without the account id the model is unresolved and the runtime says why; other providers still work", async () => {
    const rt = await createFactoryRuntime(cfg, path.join(tmp, "pi-cf-missing"), {});
    expect(resolveModel(rt, CF)).toBeUndefined();
    expect(unresolvedReason(rt, CF)).toMatch(/CLOUDFLARE_ACCOUNT_ID/);
    expect(resolveModel(rt, { provider: "nim", id: "minimaxai/minimax-m3.1-flash" })).toBeDefined();
  });

  it("preflight: token set but account id missing -> no_key naming the variable, nothing fetched", async () => {
    const r = await preflight(cfg, { CLOUDFLARE_API_TOKEN: TOKEN });
    const cf = r.find((x) => x.candidate.provider === "cloudflare")!;
    expect(cf.status).toBe("no_key");
    expect(cf.detail).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(cf.detail).not.toContain(TOKEN);
  });

  it("pipeline worker: missing account id is a provider_auth error naming the variable, not model_not_found", async () => {
    const dataDir = path.join(tmp, "deps");
    const deps = await buildDeps({ dataDir, modelsFile: path.resolve("config/models.json"), env: {} });
    try {
      const r = await deps.worker({ id: "t1", cwd: tmp, goal: "x", filesWhitelist: [], budget: { maxTurns: 1, maxTokens: 1, timeoutMs: 1 } } as never, CF, { agentDir: path.join(dataDir, "agent") });
      expect(r.status).toBe("error");
      expect(r.failure).toBe("provider_auth");
      expect(r.error).toContain("CLOUDFLARE_ACCOUNT_ID");
    } finally {
      deps.store.close();
    }
  });
});

describe("registry: templated baseUrl end to end through pi (mock endpoint)", () => {
  let server: MockServer;
  beforeAll(async () => {
    server = await startMockServer();
  });
  afterAll(async () => {
    await server.close();
  });

  it("the worker reaches /accounts/<id>/ai/v1 with the Bearer token from env", async () => {
    const root = server.url.replace(/\/v1$/, "");
    const cfg = ModelsConfigSchema.parse({
      providers: { cfmock: { baseUrl: `${root}/client/v4/accounts/\${FACTORY_CF_ACCT}/ai/v1`, apiKeyEnv: "FACTORY_CF_TOKEN", api: "openai-completions", compat: { supportsDeveloperRole: false } } },
      candidates: [{ provider: "cfmock", id: "mock-good" }],
    });
    process.env.FACTORY_CF_TOKEN = "cf-tok-123";
    try {
      const rt = await createFactoryRuntime(cfg, path.join(tmp, "pi-cfmock"), { FACTORY_CF_ACCT: ACCT });
      const written = JSON.parse(fs.readFileSync(rt.modelsPath, "utf8")) as { providers: Record<string, { baseUrl: string }> };
      expect(written.providers.cfmock!.baseUrl).toBe(`${root}/client/v4/accounts/${ACCT}/ai/v1`);
      const model = resolveModel(rt, { provider: "cfmock", id: "mock-good" })!;
      const t = taskById("bugfix_paginate");
      const cwd = path.join(tmp, "repo-cf");
      materializeFixture(cwd);
      const r = await runWorker({
        task: { id: "t", cwd, goal: t.goal, filesWhitelist: t.filesWhitelist, protectedFiles: t.protectedFiles, budget: t.budget },
        model,
        modelRuntime: rt.runtime,
        agentDir: rt.agentDir,
      });
      expect(r.status).toBe("submitted");
      expect(server.lastAuth()).toBe("Bearer cf-tok-123");
    } finally {
      delete process.env.FACTORY_CF_TOKEN;
    }
  });
});

/* ------------------------------------------------------------------ */
/* JSON-stage transport (llm.ts) against a fake Cloudflare             */
/* ------------------------------------------------------------------ */

interface Seen {
  url?: string;
  auth?: string;
  body: string;
}
const servers: http.Server[] = [];
async function fakeCloudflare(handler: (res: http.ServerResponse) => void): Promise<{ root: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
      handler(res);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { root: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => (s.closeAllConnections?.(), s.close(() => r())))));
});
const send = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const cfEnvelope = (code: number, message: string) => ({ success: false, errors: [{ code, message }], messages: [], result: null });
const env = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCT } as NodeJS.ProcessEnv;
const reqFor = (root: string, over: Partial<ChatRequest> = {}): ChatRequest => ({
  baseUrl: `${root}/client/v4/accounts/\${CLOUDFLARE_ACCOUNT_ID}/ai/v1`,
  apiKeyEnv: "CLOUDFLARE_API_TOKEN",
  model: "minimax/m3.1-flash",
  messages: [{ role: "user", content: "hi" }],
  temperature: 0,
  maxTokens: 100,
  jsonMode: true,
  timeoutMs: 5000,
  ...over,
});
async function errOf(p: Promise<unknown>): Promise<TransportError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(TransportError);
    return e as TransportError;
  }
  throw new Error("expected rejection");
}

describe("httpTransport with a Cloudflare-style provider", () => {
  it("posts to /client/v4/accounts/<id>/ai/v1/chat/completions with the Bearer token", async () => {
    const { root, seen } = await fakeCloudflare((res) => send(res, 200, { choices: [{ message: { content: '{"a":1}', reasoning_content: "..." } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
    const r = await httpTransport(env)(reqFor(root));
    expect(r).toEqual({ content: '{"a":1}', tokensIn: 3, tokensOut: 2 });
    expect(seen[0]!.url).toBe(`/client/v4/accounts/${ACCT}/ai/v1/chat/completions`);
    expect(seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(seen[0]!.body).model).toBe("minimax/m3.1-flash");
  });

  it("missing CLOUDFLARE_ACCOUNT_ID -> auth error naming it; no request sent", async () => {
    const { root, seen } = await fakeCloudflare((res) => send(res, 200, {}));
    const e = await errOf(httpTransport({ CLOUDFLARE_API_TOKEN: TOKEN })(reqFor(root)));
    expect(e.kind).toBe("auth");
    expect(e.message).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(e.message).not.toContain(TOKEN);
    expect(seen).toHaveLength(0);
  });

  it.each([
    [401, 10000, "Authentication error", "auth"],
    [402, 0, "Insufficient credits", "auth"],
    [403, 3023, "Account blocked", "auth"],
    [429, 3040, "Capacity temporarily exceeded, please try again.", "rate_limit"],
    [429, 3036, "Account limited", "rate_limit"],
    [408, 3007, "Timeout", "timeout"],
    [500, 3043, "Internal server error", "server"],
    [503, 0, "Service unavailable", "server"],
    [400, 5007, "No such model", "bad_response"],
    [400, 3040, "Capacity temporarily exceeded, please try again.", "rate_limit"],
  ] as const)("HTTP %i with Cloudflare error %i (%s) -> %s, readable, token scrubbed", async (status, code, message, kind) => {
    const { root } = await fakeCloudflare((res) => send(res, status, { ...cfEnvelope(code, `${message} (${TOKEN})`) }));
    const e = await errOf(httpTransport(env)(reqFor(root)));
    expect(e.kind).toBe(kind);
    expect(e.status).toBe(status);
    expect(e.message).toContain(`cloudflare error ${code}: ${message}`);
    expect(e.message).not.toContain(TOKEN);
  });

  it("a 200 carrying only a Cloudflare error envelope is classified, not treated as empty content", async () => {
    const { root } = await fakeCloudflare((res) => send(res, 200, cfEnvelope(3040, "Capacity temporarily exceeded, please try again.")));
    const e = await errOf(httpTransport(env)(reqFor(root)));
    expect(e.kind).toBe("rate_limit");
    expect(e.message).toContain("3040");
  });

  it("cloudflareErrorSummary only recognises the v4 envelope", () => {
    expect(cloudflareErrorSummary(cfEnvelope(10000, "Authentication error"))).toBe("10000: Authentication error");
    expect(cloudflareErrorSummary({ error: { message: "x" } })).toBeUndefined();
    expect(cloudflareErrorSummary({ errors: [] })).toBeUndefined();
    expect(cloudflareErrorSummary("text")).toBeUndefined();
  });

  it("end to end through createLlmClient with the shipped cloudflare provider shape", async () => {
    const { root, seen } = await fakeCloudflare((res) => send(res, 200, { choices: [{ message: { content: '{"name":"x","count":1}' } }], usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } }));
    const models = ModelsConfigSchema.parse({
      providers: { cloudflare: { baseUrl: `${root}/client/v4/accounts/\${CLOUDFLARE_ACCOUNT_ID}/ai/v1`, apiKeyEnv: "CLOUDFLARE_API_TOKEN" } },
      candidates: [{ provider: "cloudflare", id: "minimax/m3.1-flash", cost: { input: 0.15, output: 0.6 } }],
    });
    const schema = z.object({ name: z.string(), count: z.number().int() });
    const r = await createLlmClient({ models, env }).completeJson({
      stage: "t",
      model: { provider: "cloudflare", id: "minimax/m3.1-flash" },
      system: "s",
      user: "u",
      schema,
      schemaDescription: describeZod(schema),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.usage.usd).toBeCloseTo(0.75);
    expect(seen[0]!.url).toBe(`/client/v4/accounts/${ACCT}/ai/v1/chat/completions`);
  });

  it("createLlmClient: missing account id -> auth failure naming the variable", async () => {
    const models = ModelsConfigSchema.parse({
      providers: { cloudflare: { baseUrl: CF_URL, apiKeyEnv: "CLOUDFLARE_API_TOKEN" } },
      candidates: [{ provider: "cloudflare", id: "minimax/m3.1-flash" }],
    });
    const schema = z.object({ a: z.number() });
    const r = await createLlmClient({ models, env: { CLOUDFLARE_API_TOKEN: TOKEN } }).completeJson({ stage: "t", model: { provider: "cloudflare", id: "minimax/m3.1-flash" }, system: "s", user: "u", schema, schemaDescription: describeZod(schema) });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("auth");
      expect(r.error.message).toContain("CLOUDFLARE_ACCOUNT_ID");
      expect(r.error.message).not.toContain(TOKEN);
    }
  });
});

/* ------------------------------------------------------------------ */
/* failure.ts (pi worker errors)                                       */
/* ------------------------------------------------------------------ */

describe("classifyError: Cloudflare error shapes", () => {
  it.each([
    ['401 {"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}', "provider_auth"],
    ["AiGatewayError: 10000: Authentication error", "provider_auth"],
    ["402 Payment Required", "provider_auth"],
    ["Insufficient credits to complete the request", "provider_auth"],
    ['429 {"errors":[{"code":3040,"message":"Capacity temporarily exceeded, please try again."}]}', "provider_rate_limit"],
    ["Capacity temporarily exceeded, please try again.", "provider_rate_limit"],
    ["AiGatewayError: 3036: Account limited", "provider_rate_limit"],
    ["429 status code (no body)", "provider_rate_limit"],
    ['400 {"errors":[{"code":5007,"message":"No such model"}]}', "model_not_found"],
    ["3042: Invalid model ID", "model_not_found"],
    ["410 Model deprecated", "model_not_found"],
    ["502 Bad Gateway", "provider_server_error"],
    ["503 status code (no body)", "provider_server_error"],
    ["408 Request Timeout", "provider_network"],
  ])("%s -> %s", (msg, reason) => expect(classifyError(msg)).toBe(reason));

  it("capacity / rate limits are retryable, auth and credits are not", () => {
    expect(isRetryable(classifyError("AiGatewayError: 3040: Capacity temporarily exceeded"))).toBe(true);
    expect(isRetryable(classifyError("402 insufficient credit balance"))).toBe(false);
  });
});
