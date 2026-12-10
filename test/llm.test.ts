import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createLlmClient, describeZod, httpTransport } from "../src/pipeline/llm.ts";
import { TransportError, type ChatRequest, type JsonCallOptions, type ModelRef, type Transport } from "../src/pipeline/types.ts";
import type { ModelsConfig } from "../src/models/registry.ts";
import { scriptedTransport } from "./helpers/scriptedTransport.ts";

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const MODELS: ModelsConfig = {
  providers: {
    fake: { baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "FAKE_KEY", api: "openai-completions" },
    other: { baseUrl: "http://127.0.0.1:9/v2", api: "openai-completions" },
  },
  candidates: [
    { provider: "fake", id: "a", family: "qwen", contextWindow: 1000, maxTokens: 500, reasoning: false, verified: true, cost: { input: 1, output: 2 } },
    { provider: "fake", id: "b", family: "qwen", contextWindow: 1000, maxTokens: 500, reasoning: false, verified: true, cost: { input: 10, output: 20 } },
    { provider: "other", id: "free", family: "x", contextWindow: 1000, maxTokens: 500, reasoning: false, verified: true },
  ],
};
const A: ModelRef = { provider: "fake", id: "a" };
const B: ModelRef = { provider: "fake", id: "b" };

const Schema = z.object({ name: z.string(), count: z.number().int() });
type Out = z.infer<typeof Schema>;
const GOOD: Out = { name: "x", count: 3 };

function call(over: Partial<JsonCallOptions<Out>> = {}): JsonCallOptions<Out> {
  return { stage: "t", model: A, system: "ROLE: t\nBe helpful.", user: "do it", schema: Schema, schemaDescription: describeZod(Schema), ...over };
}
const noSleep = async () => {};

/** Transport whose reply sequence is explicit; records requests; fixed token counts (in=100,out=50). */
function seq(replies: Array<string | object | TransportError | Error>): Transport & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  const t = (async (req: ChatRequest) => {
    calls.push(JSON.parse(JSON.stringify(req)));
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    if (r instanceof Error) throw r;
    return { content: typeof r === "string" ? r : JSON.stringify(r), tokensIn: 100, tokensOut: 50 };
  }) as Transport & { calls: ChatRequest[] };
  t.calls = calls;
  return t;
}
const client = (transport: Transport, defaults?: Parameters<typeof createLlmClient>[0]["defaults"]) => createLlmClient({ models: MODELS, transport, defaults, sleep: noSleep });

/* ------------------------------------------------------------------ */
/* completeJson                                                        */
/* ------------------------------------------------------------------ */

describe("completeJson: happy paths", () => {
  it("valid JSON on the first try", async () => {
    const t = seq([GOOD]);
    const r = await client(t).completeJson(call());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual(GOOD);
    expect(r.attempts).toBe(1);
    expect(r.model).toBe("fake/a");
    expect(r.usage).toEqual({ tokensIn: 100, tokensOut: 50, usd: (100 / 1e6) * 1 + (50 / 1e6) * 2 });
  });

  it("builds system + user messages with the schema description and jsonMode", async () => {
    const t = seq([GOOD]);
    await client(t, { timeoutMs: 4321, temperature: 0.7, maxTokens: 99 }).completeJson(call());
    const req = t.calls[0]!;
    expect(req.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(req.messages[0]!.content).toContain("ROLE: t");
    expect(req.messages[0]!.content).toContain("Be helpful.");
    expect(req.messages[0]!.content).toContain(describeZod(Schema));
    expect(req.messages[0]!.content).toContain("Respond with ONLY one JSON object matching this shape, no prose, no markdown fences");
    expect(req.messages[1]!.content).toBe("do it");
    expect(req.jsonMode).toBe(true);
    expect(req.model).toBe("a");
    expect(req.baseUrl).toBe("http://127.0.0.1:9/v1");
    expect(req.apiKeyEnv).toBe("FAKE_KEY");
    expect(req.timeoutMs).toBe(4321);
    expect(req.temperature).toBe(0.7);
    expect(req.maxTokens).toBe(99);
  });

  it("per-call options override defaults", async () => {
    const t = seq([GOOD]);
    await client(t, { timeoutMs: 1, temperature: 0.1, maxTokens: 1 }).completeJson(call({ timeoutMs: 777, temperature: 0.9, maxTokens: 55 }));
    expect(t.calls[0]).toMatchObject({ timeoutMs: 777, temperature: 0.9, maxTokens: 55 });
  });

  it("accepts fenced JSON", async () => {
    const r = await client(seq(["```json\n" + JSON.stringify(GOOD) + "\n```"])).completeJson(call());
    expect(r.ok && r.value).toEqual(GOOD);
  });

  it("accepts prose before and after the JSON", async () => {
    const r = await client(seq([`Sure! Here you go:\n${JSON.stringify(GOOD)}\nHope this helps {not json}.`])).completeJson(call());
    expect(r.ok && r.value).toEqual(GOOD);
  });

  it("is string-aware (braces inside strings) and ignores think blocks", async () => {
    const obj = { name: "has } and { and \"quotes\" inside", count: 1 };
    const r = await client(seq([`<think>maybe {"name": 1}</think>\n${JSON.stringify(obj)}`])).completeJson(call());
    expect(r.ok && r.value).toEqual(obj);
  });

  it("skips an earlier non-matching bracket group in prose", async () => {
    const r = await client(seq([`Steps [1] and [2]: ${JSON.stringify(GOOD)}`])).completeJson(call());
    expect(r.ok && r.value).toEqual(GOOD);
  });

  it("supports top-level array schemas", async () => {
    const arr = z.array(z.number());
    const r = await client(seq(["Result: [1,2,3] done"])).completeJson({ ...call(), schema: arr as never, schemaDescription: describeZod(arr) } as never);
    expect(r.ok && (r as { value: unknown }).value).toEqual([1, 2, 3]);
  });

  it("applies schema transforms/defaults to the parsed value", async () => {
    const s = z.object({ n: z.number().default(7), t: z.string().transform((x) => x.toUpperCase()) });
    const r = await client(seq([{ t: "abc" }])).completeJson({ ...call(), schema: s as never, schemaDescription: "" } as never);
    expect(r.ok && (r as { value: unknown }).value).toEqual({ n: 7, t: "ABC" });
  });
});

describe("completeJson: repair loop", () => {
  it("invalid JSON then repaired: 2nd request carries the parse error and previous assistant reply", async () => {
    const bad = '{"name": "x", "count": ';
    const t = seq([bad, GOOD]);
    const r = await client(t).completeJson(call());
    expect(r.ok).toBe(true);
    expect(t.calls).toHaveLength(2);
    const second = t.calls[1]!.messages;
    expect(second.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(second[2]!.content).toBe(bad);
    expect(second[3]!.content).toMatch(/JSON/i);
    expect(second[3]!.content).toMatch(/parse|unexpected|end of|position|no JSON/i);
    expect(second[3]!.content).toMatch(/ONLY/);
    if (r.ok) {
      expect(r.attempts).toBe(2);
      expect(r.usage.tokensIn).toBe(200);
      expect(r.usage.tokensOut).toBe(100);
    }
  });

  it("schema-invalid then repaired: repair message lists zod issues as path: message", async () => {
    const t = seq([{ name: "x", count: "three" }, GOOD]);
    const r = await client(t).completeJson(call());
    expect(r.ok).toBe(true);
    const repair = t.calls[1]!.messages.at(-1)!.content;
    expect(repair).toMatch(/^count: .+/m);
    expect(t.calls[1]!.messages.at(-2)).toMatchObject({ role: "assistant" });
  });

  it("nested paths and missing keys are reported", async () => {
    const s = z.object({ items: z.array(z.object({ id: z.string() })) });
    const t = seq([{ items: [{ id: 1 }] }, { items: [{ id: "ok" }] }]);
    const r = await client(t).completeJson({ ...call(), schema: s as never, schemaDescription: describeZod(s) } as never);
    expect(r.ok).toBe(true);
    expect(t.calls[1]!.messages.at(-1)!.content).toContain("items.0.id:");
  });

  it("bounds a huge list of zod issues", async () => {
    const s = z.object({ xs: z.array(z.string()) });
    const t = seq([{ xs: Array.from({ length: 500 }, (_, i) => i) }, { xs: [] }]);
    await client(t).completeJson({ ...call(), schema: s as never, schemaDescription: "" } as never);
    const msg = t.calls[1]!.messages.at(-1)!.content;
    expect(msg.length).toBeLessThan(3000);
  });

  it("exhausts repairs -> ok:false kind schema, usage summed over all calls, lastRaw bounded", async () => {
    const wrong = { name: "x", count: "nope", pad: "y".repeat(5000) };
    const t = seq([wrong]);
    const r = await client(t).completeJson(call({ maxRepairs: 2 }));
    expect(t.calls).toHaveLength(3);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("schema");
    expect(r.attempts).toBe(3);
    expect(r.usage.tokensIn).toBe(300);
    expect(r.usage.tokensOut).toBe(150);
    expect(r.usage.usd).toBeCloseTo(3 * (100 / 1e6 + 100 / 1e6), 12);
    expect(r.model).toBe("fake/a");
    expect(r.lastRaw).toBeDefined();
    expect(r.lastRaw!.length).toBeLessThanOrEqual(2000);
  });

  it("exhausts repairs -> kind invalid_json when the output never parses", async () => {
    const t = seq(["I cannot do that."]);
    const r = await client(t, { maxRepairs: 1 }).completeJson(call());
    expect(t.calls).toHaveLength(2);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("invalid_json");
    expect(r.lastRaw).toBe("I cannot do that.");
  });

  it("maxRepairs: 0 means a single attempt", async () => {
    const t = seq(["nope"]);
    const r = await client(t).completeJson(call({ maxRepairs: 0 }));
    expect(t.calls).toHaveLength(1);
    expect(r.ok).toBe(false);
  });

  it("default maxRepairs is 2 when nothing is configured", async () => {
    const t = seq(["nope"]);
    await client(t).completeJson(call());
    expect(t.calls).toHaveLength(3);
  });

  it("bad_response transport errors are repairable", async () => {
    const t = seq([new TransportError("bad_response", "empty content"), GOOD]);
    const r = await client(t).completeJson(call());
    expect(r.ok).toBe(true);
    expect(t.calls).toHaveLength(2);
    if (r.ok) expect(r.attempts).toBe(2);
  });

  it("a reply cut off at max_tokens before any content is retried with a doubled token budget", async () => {
    const cut = new TransportError("bad_response", "response cut off at max_tokens before any content (reasoning used the budget)");
    const t = seq([cut, cut, GOOD]);
    const r = await client(t).completeJson(call({ maxTokens: 1000, maxRepairs: 2 }));
    expect(r.ok).toBe(true);
    expect(t.calls.map((c) => c.maxTokens)).toEqual([1000, 2000, 4000]);
  });

  it("bad_response forever -> invalid_json failure after repairs", async () => {
    const t = seq([new TransportError("bad_response", "empty content")]);
    const r = await client(t).completeJson(call({ maxRepairs: 1 }));
    expect(t.calls).toHaveLength(2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("invalid_json");
  });

  it("works with the scriptedTransport helper (ROLE routing)", async () => {
    const st = scriptedTransport([{ role: "t", replies: ["garbage", GOOD] }]);
    const r = await client(st).completeJson(call());
    expect(r.ok).toBe(true);
    expect(st.countFor("t")).toBe(2);
  });
});

describe("completeJson: transport errors", () => {
  it("server error: policy retries the same model twice, then falls back; usage accumulates", async () => {
    const e = new TransportError("server", "HTTP 503", 503);
    const t = seq([e, e, e, GOOD]);
    const r = await client(t).completeJson(call({ fallbackModels: [B] }));
    expect(r.ok).toBe(true);
    expect(t.calls.map((c) => c.model)).toEqual(["a", "a", "a", "b"]);
    if (r.ok) {
      expect(r.model).toBe("fake/b");
      expect(r.attempts).toBe(4);
      // failed call has no tokens; the successful one is priced with b's cost
      expect(r.usage.usd).toBeCloseTo((100 / 1e6) * 10 + (50 / 1e6) * 20, 12);
    }
  });

  it("timeout is retried once, network twice (policy table), then the next model is used", async () => {
    for (const [kind, failures] of [["timeout", 2], ["network", 3]] as const) {
      const e = new TransportError(kind, "x");
      const t = seq([...Array.from({ length: failures }, () => e), GOOD]);
      const r = await client(t).completeJson(call({ fallbackModels: [B] }));
      expect(r.ok).toBe(true);
      expect(t.calls.map((c) => c.model)).toEqual([...Array.from({ length: failures }, () => "a"), "b"]);
    }
  });

  it("all models failing with server error -> ok:false kind transport, all attempts counted", async () => {
    const t = seq([new TransportError("server", "HTTP 500", 500)]);
    const r = await client(t).completeJson(call({ fallbackModels: [B] }));
    expect(t.calls).toHaveLength(6); // 3 per model: two policy retries, then leave the model
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("transport");
    expect(r.attempts).toBe(6);
    expect(r.model).toBe("fake/b");
  });

  it("timeout on every model -> kind timeout", async () => {
    const t = seq([new TransportError("timeout", "slow")]);
    const r = await client(t).completeJson(call({ fallbackModels: [B] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("timeout");
  });

  it("does NOT fall back when the model merely returns bad JSON", async () => {
    const t = seq(["nope"]);
    await client(t).completeJson(call({ maxRepairs: 0, fallbackModels: [B] }));
    expect(t.calls).toHaveLength(1);
  });

  it("rate_limit is retried on the same model after the policy backoff", async () => {
    const sleeps: number[] = [];
    const t = seq([new TransportError("rate_limit", "slow down", 429), GOOD]);
    const c = createLlmClient({ models: MODELS, transport: t, sleep: async (ms) => void sleeps.push(ms) });
    const r = await c.completeJson(call());
    expect(r.ok).toBe(true);
    expect(sleeps).toEqual([2000]);
    expect(t.calls.map((x) => x.model)).toEqual(["a", "a"]);
    if (r.ok) expect(r.attempts).toBe(2);
  });

  it("rate_limit keeps failing -> exponential backoff, then gives up with kind rate_limit after 3 calls", async () => {
    const sleeps: number[] = [];
    const t = seq([new TransportError("rate_limit", "slow down", 429)]);
    const r = await createLlmClient({ models: MODELS, transport: t, sleep: async (ms) => void sleeps.push(ms) }).completeJson(call());
    expect(t.calls).toHaveLength(3);
    expect(sleeps).toEqual([2000, 4000]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("rate_limit");
  });

  it("auth error -> tries next model, final kind auth", async () => {
    const t = seq([new TransportError("auth", "HTTP 401", 401)]);
    const r = await client(t).completeJson(call({ fallbackModels: [B] }));
    expect(t.calls).toHaveLength(2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("auth");
  });

  it("auth error with a single model", async () => {
    const t = seq([new TransportError("auth", "HTTP 401", 401)]);
    const r = await client(t).completeJson(call());
    expect(t.calls).toHaveLength(1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("auth");
  });

  it("auth error on primary, success on fallback", async () => {
    const t = seq([new TransportError("auth", "HTTP 401", 401), GOOD]);
    const r = await client(t).completeJson(call({ fallbackModels: [B] }));
    expect(r.ok).toBe(true);
  });

  it("a thrown non-TransportError does not escape", async () => {
    const t = seq([new TypeError("boom")]);
    const r = await client(t).completeJson(call());
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("transport");
      expect(r.error.message).toContain("boom");
    }
  });

  it("a non-Error throw (string) does not escape", async () => {
    const t = (async () => {
      throw "just a string";
    }) as unknown as Transport;
    const r = await client(t).completeJson(call());
    expect(r.ok).toBe(false);
  });

  it("a transport returning garbage does not escape", async () => {
    const t = (async () => undefined) as unknown as Transport;
    const r = await client(t).completeJson(call({ maxRepairs: 0 }));
    expect(r.ok).toBe(false);
  });

  it("a hung transport times out (kind timeout) and falls back", async () => {
    let n = 0;
    const t = (async () => {
      n++;
      if (n === 1) return new Promise<never>(() => {});
      return { content: JSON.stringify(GOOD), tokensIn: 1, tokensOut: 1 };
    }) as Transport;
    const t0 = Date.now();
    const r = await client(t).completeJson(call({ timeoutMs: 30, fallbackModels: [B] }));
    expect(r.ok).toBe(true);
    expect(n).toBe(2);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("a hung transport with no fallback -> ok:false kind timeout", async () => {
    const t = (() => new Promise(() => {})) as unknown as Transport;
    const r = await client(t).completeJson(call({ timeoutMs: 30 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("timeout");
  });
});

describe("completeJson: models + cost", () => {
  it("unknown provider -> unknown_model without calling the transport", async () => {
    const t = seq([GOOD]);
    const r = await client(t).completeJson(call({ model: { provider: "nope", id: "z" } }));
    expect(t.calls).toHaveLength(0);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("unknown_model");
    expect(r.attempts).toBe(0);
    expect(r.usage).toEqual({ tokensIn: 0, tokensOut: 0, usd: 0 });
    expect(r.model).toBe("nope/z");
  });

  it("a candidate missing from `candidates` (provider exists) is allowed, cost 0", async () => {
    const t = seq([GOOD]);
    const r = await client(t).completeJson(call({ model: { provider: "fake", id: "unlisted" } }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.usage.usd).toBe(0);
    expect(t.calls[0]!.model).toBe("unlisted");
  });

  it("provider without apiKeyEnv: apiKeyEnv undefined, cost 0 without cost config", async () => {
    const t = seq([GOOD]);
    const r = await client(t).completeJson(call({ model: { provider: "other", id: "free" } }));
    expect(r.ok).toBe(true);
    expect(t.calls[0]!.apiKeyEnv).toBeUndefined();
    expect(t.calls[0]!.baseUrl).toBe("http://127.0.0.1:9/v2");
    if (r.ok) expect(r.usage.usd).toBe(0);
  });

  it("an unknown fallback model is skipped", async () => {
    const e = new TransportError("server", "x", 500);
    const t = seq([e, e, e, GOOD]);
    const r = await client(t).completeJson(call({ fallbackModels: [{ provider: "nope", id: "q" }, B] }));
    expect(r.ok).toBe(true);
    expect(t.calls.map((c) => c.model)).toEqual(["a", "a", "a", "b"]);
  });

  it("cost math: usd = in/1e6*cost.input + out/1e6*cost.output", async () => {
    const t = (async () => ({ content: JSON.stringify(GOOD), tokensIn: 2_000_000, tokensOut: 500_000 })) as Transport;
    const r = await client(t).completeJson(call({ model: B }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.usage).toEqual({ tokensIn: 2_000_000, tokensOut: 500_000, usd: 2 * 10 + 0.5 * 20 });
  });

  it("usage accumulates across repair + fallback attempts with per-model pricing", async () => {
    // a: bad json (priced with a), then server error on repair -> b succeeds
    const e = new TransportError("server", "x", 500);
    const t = seq(["nope", e, e, e, GOOD]);
    const r = await client(t).completeJson(call({ fallbackModels: [B] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.attempts).toBe(5);
    expect(r.usage.tokensIn).toBe(200);
    expect(r.usage.tokensOut).toBe(100);
    expect(r.usage.usd).toBeCloseTo((100 / 1e6) * 1 + (50 / 1e6) * 2 + (100 / 1e6) * 10 + (50 / 1e6) * 20, 12);
  });

  it("never leaks key values from env into error messages", async () => {
    const secret = "sk-SECRET-123456";
    const t = seq([new TransportError("server", `upstream said bad key ${secret}`, 500)]);
    const c = createLlmClient({ models: MODELS, transport: t, sleep: noSleep, env: { FAKE_KEY: secret } });
    const r = await c.completeJson(call());
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(secret);
  });
});

/* ------------------------------------------------------------------ */
/* describeZod                                                         */
/* ------------------------------------------------------------------ */

describe("describeZod", () => {
  it("renders primitives", () => {
    expect(describeZod(z.string())).toBe("string");
    expect(describeZod(z.number())).toBe("number");
    expect(describeZod(z.number().int())).toBe("integer");
    expect(describeZod(z.boolean())).toBe("boolean");
    expect(describeZod(z.null())).toBe("null");
  });

  it("renders enums and literals as quoted alternatives", () => {
    expect(describeZod(z.enum(["a", "b"]))).toBe('"a"|"b"');
    expect(describeZod(z.literal("x"))).toBe('"x"');
    expect(describeZod(z.literal(3))).toBe("3");
    expect(describeZod(z.union([z.literal("p"), z.literal("q")]))).toBe('"p"|"q"');
    expect(describeZod(z.union([z.string(), z.number()]))).toBe("string|number");
  });

  it("renders objects with keys, optional markers, defaults and nesting", () => {
    const s = z.object({
      title: z.string(),
      size: z.enum(["s", "m"]),
      n: z.number().optional(),
      flag: z.boolean().default(false),
      nested: z.object({ k: z.string() }),
      tags: z.array(z.string()),
      deep: z.array(z.object({ id: z.number() })),
    });
    const d = describeZod(s);
    expect(d).toContain('"title": string');
    expect(d).toContain('"size": "s"|"m"');
    expect(d).toContain('"n"?: number');
    expect(d).toContain('"flag"?: boolean');
    expect(d).toContain("default false");
    expect(d).toContain('"k": string');
    expect(d).toContain('"tags": string[]');
    expect(d).toMatch(/"deep": \[\s*\{[\s\S]*"id": number[\s\S]*\}\s*\]/);
    // the description is itself parseable-ish: braces balance
    expect((d.match(/\{/g) ?? []).length).toBe((d.match(/\}/g) ?? []).length);
  });

  it("handles nullable, effects, record, tuple, descriptions", () => {
    expect(describeZod(z.string().nullable())).toBe("string|null");
    expect(describeZod(z.string().refine((x) => x.length > 0))).toBe("string");
    expect(describeZod(z.string().transform((x) => x.length))).toBe("string");
    expect(describeZod(z.record(z.number()))).toBe('{ "<string>": number }');
    expect(describeZod(z.tuple([z.string(), z.number()]))).toBe("[string, number]");
    expect(describeZod(z.object({ a: z.string().describe("the a") }))).toContain("the a");
  });

  it("never throws on exotic schemas", () => {
    expect(() => describeZod(z.any())).not.toThrow();
    expect(() => describeZod(z.lazy(() => z.string()))).not.toThrow();
    expect(() => describeZod(z.string().brand("B"))).not.toThrow();
    expect(describeZod(z.string().brand("B"))).toBe("string");
  });
});

/* ------------------------------------------------------------------ */
/* httpTransport against a local server                                */
/* ------------------------------------------------------------------ */

interface Seen {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void;

const servers: http.Server[] = [];
async function serve(handler: Handler): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const s: Seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(s);
      handler(req, res, s);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen };
}
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections?.();
          s.close(() => resolve());
        }),
    ),
  );
});

const KEY = "sk-live-TOPSECRET-987654321";
const reqFor = (baseUrl: string, over: Partial<ChatRequest> = {}): ChatRequest => ({
  baseUrl,
  apiKeyEnv: "MY_KEY",
  model: "m1",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
  temperature: 0.3,
  maxTokens: 123,
  jsonMode: true,
  timeoutMs: 5000,
  ...over,
});
const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
async function errOf(p: Promise<unknown>): Promise<TransportError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(TransportError);
    return e as TransportError;
  }
  throw new Error("expected rejection");
}

describe("httpTransport", () => {
  const env = { MY_KEY: KEY } as NodeJS.ProcessEnv;

  it("success: request shape + response mapping", async () => {
    const { baseUrl, seen } = await serve((_q, res) => json(res, 200, { choices: [{ message: { content: '{"a":1}' } }], usage: { prompt_tokens: 11, completion_tokens: 7 } }));
    const r = await httpTransport(env)(reqFor(baseUrl + "///"));
    expect(r).toEqual({ content: '{"a":1}', tokensIn: 11, tokensOut: 7 });
    expect(seen).toHaveLength(1);
    const s = seen[0]!;
    expect(s.method).toBe("POST");
    expect(s.url).toBe("/v1/chat/completions");
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.headers["content-type"]).toMatch(/application\/json/);
    expect(JSON.parse(s.body)).toEqual({
      model: "m1",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      temperature: 0.3,
      max_tokens: 123,
      response_format: { type: "json_object" },
    });
  });

  it("omits response_format without jsonMode and no auth header without apiKeyEnv", async () => {
    const { baseUrl, seen } = await serve((_q, res) => json(res, 200, { choices: [{ message: { content: "ok" } }] }));
    await httpTransport(env)(reqFor(baseUrl, { jsonMode: false, apiKeyEnv: undefined }));
    const s = seen[0]!;
    expect(s.headers.authorization).toBeUndefined();
    expect(JSON.parse(s.body).response_format).toBeUndefined();
  });

  it("falls back to chars/4 when usage is missing; ignores reasoning_content", async () => {
    const { baseUrl } = await serve((_q, res) => json(res, 200, { choices: [{ message: { content: "abcdefgh", reasoning_content: "thinking..." } }] }));
    const r = await httpTransport(env)(reqFor(baseUrl));
    expect(r.content).toBe("abcdefgh");
    expect(r.tokensOut).toBe(2);
    expect(r.tokensIn).toBe(Math.ceil(("sys".length + "hi".length) / 4));
  });

  it("empty content (even with reasoning_content) -> bad_response", async () => {
    const { baseUrl } = await serve((_q, res) => json(res, 200, { choices: [{ message: { content: "", reasoning_content: "hmm" } }] }));
    expect((await errOf(httpTransport(env)(reqFor(baseUrl)))).kind).toBe("bad_response");
  });

  it("401 and 403 -> auth", async () => {
    for (const status of [401, 403]) {
      const { baseUrl } = await serve((_q, res) => json(res, status, { error: "nope" }));
      const e = await errOf(httpTransport(env)(reqFor(baseUrl)));
      expect(e.kind).toBe("auth");
      expect(e.status).toBe(status);
    }
  });

  it("429 -> rate_limit", async () => {
    const { baseUrl } = await serve((_q, res) => json(res, 429, { error: "slow" }));
    expect((await errOf(httpTransport(env)(reqFor(baseUrl)))).kind).toBe("rate_limit");
  });

  it("500 -> server", async () => {
    const { baseUrl } = await serve((_q, res) => json(res, 500, "boom"));
    const e = await errOf(httpTransport(env)(reqFor(baseUrl)));
    expect(e.kind).toBe("server");
    expect(e.status).toBe(500);
  });

  it("other 4xx -> bad_response", async () => {
    const { baseUrl } = await serve((_q, res) => json(res, 400, { error: "bad model" }));
    expect((await errOf(httpTransport(env)(reqFor(baseUrl)))).kind).toBe("bad_response");
  });

  it("malformed / unexpected 200 bodies -> bad_response", async () => {
    for (const body of ["not json at all", "{}", JSON.stringify({ choices: [] }), JSON.stringify({ choices: [{ message: {} }] })]) {
      const { baseUrl } = await serve((_q, res) => json(res, 200, body));
      expect((await errOf(httpTransport(env)(reqFor(baseUrl)))).kind).toBe("bad_response");
    }
  });

  it("server that never answers -> timeout", async () => {
    const { baseUrl } = await serve(() => {
      /* hang */
    });
    const t0 = Date.now();
    const e = await errOf(httpTransport(env)(reqFor(baseUrl, { timeoutMs: 80 })));
    expect(e.kind).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("body that stalls after headers -> timeout", async () => {
    const { baseUrl } = await serve((_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":');
    });
    expect((await errOf(httpTransport(env)(reqFor(baseUrl, { timeoutMs: 80 })))).kind).toBe("timeout");
  });

  it("connection refused -> network", async () => {
    const { baseUrl } = await serve((_q, res) => json(res, 200, {}));
    const dead = http.createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    void baseUrl;
    const e = await errOf(httpTransport(env)(reqFor(`http://127.0.0.1:${port}/v1`)));
    expect(e.kind).toBe("network");
    expect(e.message).not.toContain(KEY);
  });

  it("missing env var -> auth error naming the variable only, no request sent", async () => {
    const { baseUrl, seen } = await serve((_q, res) => json(res, 200, {}));
    const e = await errOf(httpTransport({} as NodeJS.ProcessEnv)(reqFor(baseUrl)));
    expect(e.kind).toBe("auth");
    expect(e.message).toContain("MY_KEY");
    expect(e.message).toBe("API key env var MY_KEY is not set");
    expect(seen).toHaveLength(0);
  });

  it("an empty env var counts as missing", async () => {
    const { baseUrl } = await serve((_q, res) => json(res, 200, {}));
    const e = await errOf(httpTransport({ MY_KEY: "" } as NodeJS.ProcessEnv)(reqFor(baseUrl)));
    expect(e.kind).toBe("auth");
  });

  it("the key never appears in error messages even when the server echoes it", async () => {
    for (const status of [401, 403, 429, 400, 500, 502]) {
      const { baseUrl } = await serve((q, res) => json(res, status, { error: `invalid key ${q.headers.authorization} / ${KEY}`, pad: "z".repeat(1000) }));
      const e = await errOf(httpTransport(env)(reqFor(baseUrl)));
      expect(e.message).not.toContain(KEY);
      expect(e.message).toContain("***");
      expect(e.message.length).toBeLessThan(500);
      expect(JSON.stringify({ n: e.name, m: e.message, s: e.stack?.includes(KEY) })).not.toContain(KEY);
    }
  });

  it("scrubs the key from echoed 200 bodies that are malformed", async () => {
    const { baseUrl } = await serve((_q, res) => json(res, 200, `<html>${KEY}</html>`));
    const e = await errOf(httpTransport(env)(reqFor(baseUrl)));
    expect(e.kind).toBe("bad_response");
    expect(e.message).not.toContain(KEY);
  });

  it("works end to end through createLlmClient (default http transport, env injected)", async () => {
    const { baseUrl, seen } = await serve((_q, res) => json(res, 200, { choices: [{ message: { content: JSON.stringify(GOOD) } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } }));
    const models: ModelsConfig = {
      providers: { loc: { baseUrl, apiKeyEnv: "MY_KEY", api: "openai-completions" } },
      candidates: [{ provider: "loc", id: "m", contextWindow: 1, maxTokens: 1, reasoning: false, verified: false, cost: { input: 1, output: 1 } }],
    };
    const c = createLlmClient({ models, env });
    const r = await c.completeJson(call({ model: { provider: "loc", id: "m" } }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.usage).toEqual({ tokensIn: 1000, tokensOut: 500, usd: 0.0015 });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});
