import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildPiModelsJson,
  createFactoryRuntime,
  hasModelCatalog,
  loadModelsConfig,
  ModelsConfigSchema,
  preflight,
  resolveModel,
  unresolvedReason,
} from "../src/models/registry.ts";
import { scrubEnv } from "../src/worker/guard.ts";

/* Offline only: nothing here calls AWS. */

const TOKEN = "bedrock-test-TOPSECRET-token-12345";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-bedrock-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const cfg = ModelsConfigSchema.parse({
  providers: {
    bedrock: {
      baseUrl: "https://bedrock-runtime.${AWS_REGION}.amazonaws.com",
      apiKeyEnv: "AWS_BEARER_TOKEN_BEDROCK",
      api: "bedrock-converse-stream",
    },
  },
  candidates: [{ provider: "bedrock", id: "global.zai.glm-5.4", family: "glm" }],
});

describe("aws bedrock provider", () => {
  it("the shipped models.json parses and declares the bedrock provider + global.zai.glm-5.4", () => {
    const real = loadModelsConfig(path.resolve("config/models.json"));
    expect(real.providers.bedrock?.api).toBe("bedrock-converse-stream");
    expect(real.providers.bedrock?.apiKeyEnv).toBe("AWS_BEARER_TOKEN_BEDROCK");
    expect(real.candidates.some((c) => c.provider === "bedrock" && c.id === "global.zai.glm-5.4")).toBe(true);
  });

  it("has no model-list endpoint; openai-style providers do", () => {
    expect(hasModelCatalog({ api: "bedrock-converse-stream" })).toBe(false);
    expect(hasModelCatalog({ api: "openai-completions" })).toBe(true);
  });

  it("pi models.json points at the regional runtime endpoint and carries the key by variable name only", () => {
    const pi = buildPiModelsJson(cfg, { AWS_REGION: "ap-south-1", AWS_BEARER_TOKEN_BEDROCK: TOKEN }) as any;
    const p = pi.providers.bedrock;
    expect(p.api).toBe("bedrock-converse-stream");
    expect(p.baseUrl).toBe("https://bedrock-runtime.ap-south-1.amazonaws.com");
    expect(p.apiKey).toBe("$AWS_BEARER_TOKEN_BEDROCK");
    expect(JSON.stringify(pi)).not.toContain(TOKEN);
  });

  it("is skipped, naming AWS_REGION, when the region is unset", async () => {
    const pi = buildPiModelsJson(cfg, {}) as any;
    expect(pi.providers.bedrock).toBeUndefined();
    const rt = await createFactoryRuntime(cfg, path.join(tmp, "a"), {});
    expect(unresolvedReason(rt, { provider: "bedrock" })).toContain("AWS_REGION");
  });

  it("resolves the model through a real pi ModelRuntime", async () => {
    const rt = await createFactoryRuntime(cfg, path.join(tmp, "b"), { AWS_REGION: "ap-south-1" });
    const m = resolveModel(rt, { provider: "bedrock", id: "global.zai.glm-5.4" });
    expect(m?.id).toBe("global.zai.glm-5.4");
    expect(m?.api).toBe("bedrock-converse-stream");
  });

  it("preflight needs the key, then passes without any network call", async () => {
    const noKey = await preflight(cfg, { AWS_REGION: "ap-south-1" });
    expect(noKey[0]!.status).toBe("no_key");
    expect(noKey[0]!.detail).toContain("AWS_BEARER_TOKEN_BEDROCK");
    const ok = await preflight(cfg, { AWS_REGION: "ap-south-1", AWS_BEARER_TOKEN_BEDROCK: TOKEN });
    expect(ok[0]!.status).toBe("ok");
  });

  it("agent shells never see the AWS credentials", () => {
    const out = scrubEnv({ PATH: "/bin", AWS_BEARER_TOKEN_BEDROCK: TOKEN, AWS_REGION: "ap-south-1" });
    expect(out).toEqual({ PATH: "/bin" });
  });
});

/* ------------------------------------------------------------------ */
/* Pipeline JSON stages: Converse transport (local fake server)        */
/* ------------------------------------------------------------------ */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { converseBody, httpTransport, parseConverse } from "../src/pipeline/llm.ts";
import { TransportError, type ChatRequest } from "../src/pipeline/types.ts";

const baseReq = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  baseUrl: "http://127.0.0.1:1",
  api: "bedrock-converse-stream",
  apiKeyEnv: "AWS_BEARER_TOKEN_BEDROCK",
  model: "openai.gpt-oss-120b-1:0",
  messages: [
    { role: "system", content: "S" },
    { role: "user", content: "a" },
    { role: "user", content: "b" },
    { role: "assistant", content: "c" },
    { role: "user", content: "d" },
  ],
  temperature: 0.2,
  maxTokens: 100,
  jsonMode: true,
  timeoutMs: 5000,
  ...over,
});

describe("bedrock converse (pipeline stages)", () => {
  it("builds a Converse body: system split out, same-role turns merged, no response_format", () => {
    const b = converseBody(baseReq()) as any;
    expect(b.system).toEqual([{ text: "S" }]);
    expect(b.messages).toEqual([
      { role: "user", content: [{ text: "a" }, { text: "b" }] },
      { role: "assistant", content: [{ text: "c" }] },
      { role: "user", content: [{ text: "d" }] },
    ]);
    expect(b.inferenceConfig).toEqual({ maxTokens: 100, temperature: 0.2 });
    expect(JSON.stringify(b)).not.toContain("response_format");
  });

  it("answer = text blocks only; reasoningContent is ignored; usage mapped", () => {
    const r = parseConverse(
      { output: { message: { content: [{ reasoningContent: { reasoningText: { text: "think" } } }, { text: '{"ok":true}' }] } }, usage: { inputTokens: 7, outputTokens: 3 } },
      baseReq(),
      200,
    );
    expect(r).toEqual({ content: '{"ok":true}', tokensIn: 7, tokensOut: 3 });
  });

  it("no text + stopReason max_tokens is reported as a token cutoff", () => {
    expect(() => parseConverse({ output: { message: { content: [{ reasoningContent: {} }] } }, stopReason: "max_tokens" }, baseReq(), 200)).toThrow(/cut off at max_tokens/);
  });

  it("httpTransport posts to /model/<id>/converse with the bearer key and maps errors", async () => {
    const seen: { url?: string; auth?: string; body?: any }[] = [];
    let mode: "ok" | "denied" = "ok";
    const srv = http.createServer((rq, rs) => {
      let raw = "";
      rq.on("data", (c) => (raw += c));
      rq.on("end", () => {
        seen.push({ url: rq.url, auth: rq.headers.authorization, body: JSON.parse(raw) });
        rs.setHeader("content-type", "application/json");
        if (mode === "denied") {
          rs.statusCode = 403;
          rs.end(JSON.stringify({ message: "zai.glm-5.4 is not available for this account." }));
        } else rs.end(JSON.stringify({ output: { message: { content: [{ text: "hello" }] } }, usage: { inputTokens: 5, outputTokens: 1 } }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const t = httpTransport({ AWS_BEARER_TOKEN_BEDROCK: TOKEN });
      const out = await t(baseReq({ baseUrl: url }));
      expect(out).toEqual({ content: "hello", tokensIn: 5, tokensOut: 1 });
      expect(seen[0]!.url).toBe("/model/openai.gpt-oss-120b-1%3A0/converse");
      expect(seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
      mode = "denied";
      const err = (await t(baseReq({ baseUrl: url })).catch((e) => e)) as TransportError;
      expect(err.kind).toBe("auth");
      expect(err.message).not.toContain(TOKEN);
      // without the api flag the same transport still speaks /chat/completions
      mode = "ok";
      await t(baseReq({ baseUrl: url, api: undefined })).catch(() => {});
      expect(seen[seen.length - 1]!.url).toBe("/chat/completions");
    } finally {
      srv.close();
    }
  });
});
