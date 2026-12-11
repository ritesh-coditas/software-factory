import type { ZodTypeAny } from "zod";
import { resolveBaseUrl } from "../models/envtemplate.ts";
import type { ModelsConfig } from "../models/registry.ts";
import {
  TransportError,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type JsonCallOptions,
  type JsonErrorKind,
  type JsonResult,
  type LlmClient,
  type ModelRef,
  type Transport,
  type Usage,
} from "./types.ts";

/**
 * JSON-only LLM client for the pipeline stages (NOT pi). Talks to any OpenAI-compatible /chat/completions endpoint
 * through an injectable Transport, so tests never need a network or a real model.
 */

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const LAST_RAW_MAX = 2000;
const ERROR_MESSAGE_MAX = 500;
const REPAIR_ECHO_MAX = 8000;
const REPAIR_ISSUES_MAX = 10;
const REPAIR_PROBLEM_MAX = 1500;
const TIMEOUT_GRACE_MS = 200;
const RATE_LIMIT_BACKOFF_MS = 1000;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_REPAIRS = 2;

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}...[truncated]`;
}

/** Replace every occurrence of each secret with `***`. */
function scrubSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length > 0) out = out.split(s).join("***");
  }
  return out;
}

function errMessage(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause;
    const code = cause && typeof cause === "object" && "code" in cause ? ` (${String((cause as { code: unknown }).code)})` : "";
    return `${e.message}${code}`;
  }
  return String(e);
}

/* ------------------------------------------------------------------ */
/* httpTransport                                                       */
/* ------------------------------------------------------------------ */

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
      .join("");
  }
  return "";
}

/**
 * Cloudflare API errors use the v4 envelope `{"success":false,"errors":[{"code":N,"message":"..."}]}` instead of
 * OpenAI's `{"error":{...}}`. Returns "code: message; ..." or undefined when the body is not that shape.
 */
export function cloudflareErrorSummary(body: unknown): string | undefined {
  const errs = body && typeof body === "object" ? (body as { errors?: unknown }).errors : undefined;
  if (!Array.isArray(errs) || errs.length === 0) return undefined;
  const parts = errs
    .map((e) => (e && typeof e === "object" ? `${(e as { code?: unknown }).code ?? "?"}: ${String((e as { message?: unknown }).message ?? "")}` : String(e)))
    .slice(0, 5);
  return parts.join("; ");
}

/**
 * Cloudflare Workers AI / AI Gateway error codes worth a specific kind when the HTTP status alone does not say it
 * (https://developers.cloudflare.com/workers-ai/platform/errors/): 3036 daily allowance used, 3040 out of capacity
 * (both 429), 3007/3008 timeout/aborted (408), 10000 authentication error.
 */
const CF_RATE_CODES = /(^|[^\d])(3036|3040):/;
const CF_AUTH_CODES = /(^|[^\d])(10000):/;
const CF_TIMEOUT_CODES = /(^|[^\d])(3007|3008):/;

function cloudflareKind(summary: string): TransportError["kind"] {
  if (CF_RATE_CODES.test(summary)) return "rate_limit";
  if (CF_AUTH_CODES.test(summary)) return "auth";
  if (CF_TIMEOUT_CODES.test(summary)) return "timeout";
  return "bad_response";
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Body of a Bedrock Converse call: system messages go to `system`, the rest become alternating user/assistant turns (same-role neighbours are merged; Converse rejects two in a row). */
export function converseBody(req: ChatRequest): Record<string, unknown> {
  const system = req.messages.filter((m) => m.role === "system").map((m) => ({ text: m.content }));
  const turns: Array<{ role: "user" | "assistant"; content: Array<{ text: string }> }> = [];
  for (const m of req.messages) {
    if (m.role === "system") continue;
    const last = turns[turns.length - 1];
    if (last && last.role === m.role) last.content.push({ text: m.content });
    else turns.push({ role: m.role, content: [{ text: m.content }] });
  }
  return {
    ...(system.length ? { system } : {}),
    messages: turns,
    inferenceConfig: { ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}), ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) },
  };
}

/** Answer text of a Converse response (reasoningContent blocks are ignored, like reasoning_content on the OpenAI path). */
export function parseConverse(parsed: unknown, req: ChatRequest, status: number): ChatResponse {
  const p = parsed as {
    output?: { message?: { content?: Array<{ text?: unknown }> } };
    stopReason?: unknown;
    usage?: { inputTokens?: unknown; outputTokens?: unknown };
  };
  const blocks = Array.isArray(p?.output?.message?.content) ? p.output!.message!.content! : [];
  const content = blocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("");
  if (content.trim() === "") {
    const why = p?.stopReason === "max_tokens" ? `${TOKEN_CUTOFF} before any content (reasoning used the budget)` : "response has no message content";
    throw new TransportError("bad_response", why, status);
  }
  const u = p.usage;
  const tokensIn = typeof u?.inputTokens === "number" && Number.isFinite(u.inputTokens) ? u.inputTokens : Math.ceil(req.messages.reduce((a, m) => a + m.content.length, 0) / 4);
  const tokensOut = typeof u?.outputTokens === "number" && Number.isFinite(u.outputTokens) ? u.outputTokens : Math.ceil(content.length / 4);
  return { content, tokensIn, tokensOut };
}

/** Real transport (global fetch): OpenAI-compatible /chat/completions, or AWS Bedrock Converse when req.api says so. Error messages never contain the API key. */
export function httpTransport(env: NodeJS.ProcessEnv = process.env): Transport {
  return async (req: ChatRequest): Promise<ChatResponse> => {
    const key = req.apiKeyEnv ? env[req.apiKeyEnv] : undefined;
    if (req.apiKeyEnv && !key) throw new TransportError("auth", `API key env var ${req.apiKeyEnv} is not set`);
    const scrub = (s: string) => scrubSecrets(s, [key]);

    // baseUrl may reference env vars as ${NAME} (e.g. the Cloudflare account id); a missing one is a config error like a missing key.
    let baseUrl: string;
    try {
      baseUrl = resolveBaseUrl(req.baseUrl, env);
    } catch (e) {
      throw new TransportError("auth", errMessage(e));
    }
    const converse = req.api === "bedrock-converse-stream";
    const root = baseUrl.replace(/\/+$/, "");
    const url = converse ? `${root}/model/${encodeURIComponent(req.model)}/converse` : `${root}/chat/completions`;
    const body = JSON.stringify(
      converse
        ? converseBody(req)
        : {
            model: req.model,
            messages: req.messages,
            temperature: req.temperature,
            max_tokens: req.maxTokens,
            ...(req.jsonMode ? { response_format: { type: "json_object" } } : {}),
          },
    );
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (key) headers.authorization = `Bearer ${key}`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), req.timeoutMs);
    try {
      const res = await fetch(url, { method: "POST", headers, body, signal: ctrl.signal });
      const text = await res.text();
      if (!res.ok) {
        const cf = cloudflareErrorSummary(safeJson(text));
        const msg = `HTTP ${res.status}: ${truncate(scrub(cf ? `cloudflare error ${cf}` : text), 300)}`;
        // 402: out of credits / payment required (e.g. Cloudflare Unified Billing): retrying will not help, like a bad key.
        if (res.status === 401 || res.status === 402 || res.status === 403) throw new TransportError("auth", msg, res.status);
        if (res.status === 429) throw new TransportError("rate_limit", msg, res.status);
        if (res.status === 408) throw new TransportError("timeout", msg, res.status);
        if (res.status >= 500) throw new TransportError("server", msg, res.status);
        if (cf) throw new TransportError(cloudflareKind(cf), msg, res.status);
        throw new TransportError("bad_response", msg, res.status);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new TransportError("bad_response", `response body is not JSON: ${truncate(scrub(text), 300)}`, res.status);
      }
      if (converse) return parseConverse(parsed, req, res.status);
      const cfOk = cloudflareErrorSummary(parsed);
      if (cfOk && !Array.isArray((parsed as { choices?: unknown }).choices)) {
        throw new TransportError(cloudflareKind(cfOk), truncate(scrub(`cloudflare error ${cfOk}`), 300), res.status);
      }
      const p = parsed as {
        choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      };
      // reasoning_content (if any) is deliberately ignored: only the final content is the answer.
      const content = contentText(p?.choices?.[0]?.message?.content);
      if (content.trim() === "") {
        const why = p?.choices?.[0]?.finish_reason === "length" ? `${TOKEN_CUTOFF} before any content (reasoning used the budget)` : "response has no message content";
        throw new TransportError("bad_response", why, res.status);
      }
      const u = p.usage;
      const tokensIn = typeof u?.prompt_tokens === "number" && Number.isFinite(u.prompt_tokens) ? u.prompt_tokens : Math.ceil(req.messages.reduce((a, m) => a + m.content.length, 0) / 4);
      const tokensOut = typeof u?.completion_tokens === "number" && Number.isFinite(u.completion_tokens) ? u.completion_tokens : Math.ceil(content.length / 4);
      return { content, tokensIn, tokensOut };
    } catch (e) {
      if (e instanceof TransportError) throw e;
      if (ctrl.signal.aborted) throw new TransportError("timeout", `request timed out after ${req.timeoutMs}ms`);
      throw new TransportError("network", truncate(scrub(errMessage(e)), 300));
    } finally {
      clearTimeout(timer);
    }
  };
}

/* ------------------------------------------------------------------ */
/* JSON extraction + validation                                        */
/* ------------------------------------------------------------------ */

/** End index of the balanced {...}/[...] starting at `start` (string-aware), or -1. */
function findBalancedEnd(text: string, start: number): number {
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") stack.push("}");
    else if (c === "[") stack.push("]");
    else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** Top-level balanced JSON-looking substrings in order of appearance (bounded). */
export function balancedCandidates(raw: string): string[] {
  const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").slice(0, 300_000);
  const out: string[] = [];
  let i = 0;
  while (i < text.length && out.length < 20) {
    const c = text[i];
    if (c !== "{" && c !== "[") {
      i++;
      continue;
    }
    const end = findBalancedEnd(text, i);
    if (end < 0) {
      i++;
      continue;
    }
    out.push(text.slice(i, end + 1));
    i = end + 1;
  }
  return out;
}

type Validation<T> = { ok: true; value: T } | { ok: false; kind: "invalid_json" | "schema"; problem: string };

function formatIssues(issues: Array<{ path: Array<string | number>; message: string }>): string {
  const lines = issues.slice(0, REPAIR_ISSUES_MAX).map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`);
  if (issues.length > REPAIR_ISSUES_MAX) lines.push(`... and ${issues.length - REPAIR_ISSUES_MAX} more issue(s)`);
  return truncate(lines.join("\n"), REPAIR_PROBLEM_MAX);
}

function validateReply<T>(raw: string, schema: ZodTypeAny): Validation<T> {
  const cands = balancedCandidates(raw);
  let firstSchemaProblem: string | undefined;
  let firstParseError: string | undefined;
  for (const c of cands) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(c);
    } catch (e) {
      firstParseError ??= errMessage(e);
      continue;
    }
    const r = schema.safeParse(parsed);
    if (r.success) return { ok: true, value: r.data as T };
    firstSchemaProblem ??= formatIssues(r.error.issues as Array<{ path: Array<string | number>; message: string }>);
  }
  if (firstSchemaProblem !== undefined) {
    return { ok: false, kind: "schema", problem: `The JSON parsed but does not match the required shape:\n${firstSchemaProblem}` };
  }
  if (firstParseError === undefined) {
    // nothing balanced: surface the real parse error of whatever starts at the first bracket (usually truncation)
    const m = /[{[]/.exec(raw);
    if (m) {
      try {
        JSON.parse(raw.slice(m.index).trim());
      } catch (e) {
        firstParseError = errMessage(e);
      }
    }
  }
  const problem = firstParseError !== undefined ? `Your reply could not be parsed as JSON (JSON.parse error: ${truncate(firstParseError, 300)}).` : "Your reply contained no JSON object or array.";
  return { ok: false, kind: "invalid_json", problem };
}

/* ------------------------------------------------------------------ */
/* LLM client                                                          */
/* ------------------------------------------------------------------ */

export interface LlmClientOptions {
  models: ModelsConfig;
  transport?: Transport;
  defaults?: { maxRepairs?: number; timeoutMs?: number; temperature?: number; maxTokens?: number };
  /**
   * Retries of one call on the SAME model after a network / timeout / 5xx / rate-limit error, with exponential backoff
   * from `backoffMs`, before moving to the next fallback model. Default 0 (straight to the fallback, the old behaviour).
   */
  transportRetry?: { retries: number; backoffMs: number };
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
}

const refKey = (m: ModelRef) => `${m.provider}/${m.id}`;

function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TransportError("timeout", `no response within ${ms}ms`)), ms + TIMEOUT_GRACE_MS);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function asTransportError(e: unknown, scrub: (s: string) => string): TransportError {
  if (e instanceof TransportError) return new TransportError(e.kind, truncate(scrub(e.message), ERROR_MESSAGE_MAX), e.status);
  return new TransportError("network", truncate(scrub(errMessage(e)), ERROR_MESSAGE_MAX));
}

export function createLlmClient(opts: LlmClientOptions): LlmClient {
  const env = opts.env ?? process.env;
  const transport: Transport = opts.transport ?? httpTransport(env);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const defaults = opts.defaults ?? {};
  const secrets: string[] = [];
  for (const p of Object.values(opts.models.providers)) {
    if (p.apiKeyEnv && env[p.apiKeyEnv]) secrets.push(env[p.apiKeyEnv]!);
    if (p.apiKeyLiteral) secrets.push(p.apiKeyLiteral);
  }
  const scrub = (s: string) => scrubSecrets(s, secrets);

  const resolve = (m: ModelRef) => {
    const provider = opts.models.providers[m.provider];
    if (!provider) return undefined;
    const candidate = opts.models.candidates.find((c) => c.provider === m.provider && c.id === m.id);
    return { provider, candidate };
  };

  async function completeJson<T>(o: JsonCallOptions<T>): Promise<JsonResult<T>> {
    const usage: Usage = { tokensIn: 0, tokensOut: 0, usd: 0 };
    let attempts = 0;
    let current: ModelRef = o.model;
    let lastRaw: string | undefined;
    const fail = (kind: JsonErrorKind, message: string): JsonResult<T> => ({
      ok: false,
      error: { kind, message: truncate(scrub(message), ERROR_MESSAGE_MAX) },
      usage: { ...usage },
      attempts,
      model: refKey(current),
      ...(lastRaw !== undefined ? { lastRaw: truncate(scrub(lastRaw), LAST_RAW_MAX).slice(0, LAST_RAW_MAX) } : {}),
    });

    try {
      if (!resolve(o.model)) return fail("unknown_model", `model ${refKey(o.model)}: provider "${o.model.provider}" is not configured`);
      const chain = [o.model, ...(o.fallbackModels ?? [])].filter((m) => resolve(m));

      const maxRepairs = Math.max(0, o.maxRepairs ?? defaults.maxRepairs ?? DEFAULT_MAX_REPAIRS);
      const timeoutMs = o.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const temperature = o.temperature ?? defaults.temperature ?? 0;

      const system = [o.system.trimEnd(), o.schemaDescription ? `JSON shape:\n${o.schemaDescription}` : "", "Respond with ONLY one JSON object matching this shape, no prose, no markdown fences."]
        .filter(Boolean)
        .join("\n\n");
      const messages: ChatMessage[] = [
        { role: "system", content: system },
        { role: "user", content: o.user },
      ];

      let repairsLeft = maxRepairs;
      let lastFailure: { kind: JsonErrorKind; message: string } = { kind: "transport", message: "no model could be called" };

      for (let idx = 0; idx < chain.length; idx++) {
        const m = chain[idx]!;
        current = m;
        const { provider, candidate } = resolve(m)!;
        let rateRetried = false;
        let transportRetries = 0;
        let tokenBoost = 1; // doubled (max 4x) when a reply was cut off at max_tokens before any content

        // one model: loop until we leave it (success/failure return, or advance to the next model)
        for (;;) {
          const req: ChatRequest = {
            baseUrl: provider.baseUrl,
            ...(provider.api === "bedrock-converse-stream" ? { api: provider.api } : {}),
            ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
            model: m.id,
            messages: messages.map((x) => ({ ...x })),
            temperature,
            ...(tokenBoost > 1 || (o.maxTokens ?? defaults.maxTokens ?? candidate?.maxTokens) !== undefined ? { maxTokens: (o.maxTokens ?? defaults.maxTokens ?? candidate?.maxTokens ?? 4096) * tokenBoost } : {}),
            jsonMode: true,
            timeoutMs,
          };

          attempts++;
          let resp: ChatResponse;
          try {
            const got = await raceTimeout(Promise.resolve().then(() => transport(req)), timeoutMs);
            if (!got || typeof got.content !== "string") throw new TransportError("bad_response", "transport returned no content");
            resp = got;
          } catch (e) {
            const te = asTransportError(e, scrub);
            if (te.kind === "bad_response") {
              lastFailure = { kind: "invalid_json", message: `bad response from ${refKey(m)}: ${te.message}` };
              if (te.message.includes(TOKEN_CUTOFF)) tokenBoost = Math.min(tokenBoost * 2, 4);
              if (repairsLeft > 0) {
                repairsLeft--;
                continue; // retry the same request: there is no reply to feed back
              }
              return fail(lastFailure.kind, lastFailure.message);
            }
            const retry = opts.transportRetry;
            if (retry && retry.retries > transportRetries && (te.kind === "network" || te.kind === "timeout" || te.kind === "server" || te.kind === "rate_limit")) {
              const wait = Math.max(te.kind === "rate_limit" ? RATE_LIMIT_BACKOFF_MS : 0, retry.backoffMs * 2 ** transportRetries);
              transportRetries++;
              try {
                await sleep(wait);
              } catch {
                /* a failing sleep must not break the call */
              }
              continue; // same model, same request
            }
            if (te.kind === "rate_limit" && !rateRetried) {
              rateRetried = true;
              try {
                await sleep(RATE_LIMIT_BACKOFF_MS);
              } catch {
                /* a failing sleep must not break the call */
              }
              continue;
            }
            const kind: JsonErrorKind = te.kind === "timeout" ? "timeout" : te.kind === "auth" ? "auth" : te.kind === "rate_limit" ? "rate_limit" : "transport";
            lastFailure = { kind, message: `${refKey(m)}: ${te.kind}: ${te.message}` };
            break; // next model
          }

          const tokensIn = Number.isFinite(resp.tokensIn) ? resp.tokensIn : 0;
          const tokensOut = Number.isFinite(resp.tokensOut) ? resp.tokensOut : 0;
          usage.tokensIn += tokensIn;
          usage.tokensOut += tokensOut;
          if (candidate?.cost) usage.usd += (tokensIn / 1e6) * candidate.cost.input + (tokensOut / 1e6) * candidate.cost.output;

          lastRaw = resp.content;
          const v = validateReply<T>(resp.content, o.schema);
          if (v.ok) return { ok: true, value: v.value, usage: { ...usage }, attempts, model: refKey(m) };

          lastFailure = { kind: v.kind, message: v.problem };
          if (repairsLeft <= 0) return fail(v.kind, v.problem);
          repairsLeft--;
          messages.push({ role: "assistant", content: truncate(resp.content, REPAIR_ECHO_MAX) });
          messages.push({
            role: "user",
            content: `${v.problem}\n\nReply again with ONLY the corrected JSON object matching the required shape. No prose, no markdown fences, no explanation.`,
          });
        }
      }
      return fail(lastFailure.kind, lastFailure.message);
    } catch (e) {
      // defensive: this method never throws
      try {
        return fail("transport", `unexpected client error: ${errMessage(e)}`);
      } catch {
        return { ok: false, error: { kind: "transport", message: "unexpected client error" }, usage: { ...usage }, attempts, model: "unknown" };
      }
    }
  }

  return { completeJson };
}

/* ------------------------------------------------------------------ */
/* describeZod                                                         */
/* ------------------------------------------------------------------ */

const MAX_DEPTH = 8;

interface Unwrapped {
  inner: ZodTypeAny;
  optional: boolean;
  hasDefault: boolean;
  defaultValue?: unknown;
  description?: string;
}

function unwrapOptional(schema: ZodTypeAny): Unwrapped {
  let s = schema;
  let optional = false;
  let hasDefault = false;
  let defaultValue: unknown;
  let description: string | undefined = schema.description;
  for (let i = 0; i < 16; i++) {
    const t = (s._def as { typeName?: string }).typeName;
    if (t === "ZodOptional") {
      optional = true;
      s = (s._def as { innerType: ZodTypeAny }).innerType;
    } else if (t === "ZodDefault") {
      optional = true;
      if (!hasDefault) {
        hasDefault = true;
        try {
          defaultValue = (s._def as { defaultValue: () => unknown }).defaultValue();
        } catch {
          hasDefault = false;
        }
      }
      s = (s._def as { innerType: ZodTypeAny }).innerType;
    } else break;
    description ??= s.description;
  }
  return { inner: s, optional, hasDefault, defaultValue, description };
}

function withDesc(text: string, description: string | undefined): string {
  return description ? `${text} /* ${description.replace(/\*\//g, "* /")} */` : text;
}

function renderZod(schema: ZodTypeAny, ind: string, depth: number): string {
  if (depth > MAX_DEPTH) return "...";
  const def = schema._def as Record<string, any>;
  const typeName: string | undefined = def.typeName;
  const next = depth + 1;
  const r = (s: ZodTypeAny, i = ind) => renderZod(s, i, next);
  let out: string;
  switch (typeName) {
    case "ZodString":
      out = "string";
      break;
    case "ZodNumber":
      out = (def.checks as Array<{ kind: string }> | undefined)?.some((c) => c.kind === "int") ? "integer" : "number";
      break;
    case "ZodBigInt":
      out = "integer";
      break;
    case "ZodBoolean":
      out = "boolean";
      break;
    case "ZodNull":
      out = "null";
      break;
    case "ZodUndefined":
    case "ZodVoid":
      out = "undefined";
      break;
    case "ZodDate":
      out = "string (ISO date)";
      break;
    case "ZodLiteral":
      out = JSON.stringify(def.value) ?? "null";
      break;
    case "ZodEnum":
      out = (def.values as string[]).map((v) => JSON.stringify(v)).join("|");
      break;
    case "ZodNativeEnum": {
      const vals = Object.entries(def.values as Record<string, string | number>)
        .filter(([k]) => Number.isNaN(Number(k)))
        .map(([, v]) => JSON.stringify(v));
      out = vals.join("|") || "any";
      break;
    }
    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const opts: ZodTypeAny[] = Array.isArray(def.options) ? def.options : Array.from((def.options as Map<unknown, ZodTypeAny>).values());
      out = opts.map((o) => r(o)).join("|");
      break;
    }
    case "ZodIntersection":
      out = `${r(def.left)} & ${r(def.right)}`;
      break;
    case "ZodOptional":
    case "ZodDefault": {
      const u = unwrapOptional(schema);
      out = `${r(u.inner)} (optional${u.hasDefault ? `, default ${JSON.stringify(u.defaultValue)}` : ""})`;
      return withDesc(out, u.description);
    }
    case "ZodNullable":
      out = `${r(def.innerType)}|null`;
      break;
    case "ZodEffects":
      out = r(def.schema);
      break;
    case "ZodBranded":
      out = r(def.type);
      break;
    case "ZodReadonly":
    case "ZodCatch":
      out = r(def.innerType);
      break;
    case "ZodPipeline":
      out = r(def.in);
      break;
    case "ZodLazy":
      out = r(def.getter());
      break;
    case "ZodArray":
    case "ZodSet": {
      const el = renderZod(typeName === "ZodArray" ? def.type : def.valueType, `${ind}  `, next);
      if (!el.includes("\n")) out = el.includes("|") || el.includes(" ") ? `(${el})[]` : `${el}[]`;
      else out = `[\n${ind}  ${el}\n${ind}]`;
      break;
    }
    case "ZodTuple":
      out = `[${(def.items as ZodTypeAny[]).map((i) => r(i)).join(", ")}]`;
      break;
    case "ZodRecord":
      out = `{ "<string>": ${r(def.valueType)} }`;
      break;
    case "ZodObject": {
      const shape: Record<string, ZodTypeAny> = typeof def.shape === "function" ? def.shape() : def.shape;
      const entries = Object.entries(shape);
      if (entries.length === 0) {
        out = "{}";
        break;
      }
      const inner = `${ind}  `;
      const lines = entries.map(([k, v]) => {
        const u = unwrapOptional(v);
        const body = renderZod(u.inner, inner, next);
        const dflt = u.hasDefault ? ` (default ${JSON.stringify(u.defaultValue)})` : "";
        return `${inner}${JSON.stringify(k)}${u.optional ? "?" : ""}: ${withDesc(`${body}${dflt}`, u.inner.description ? undefined : u.description)}`;
      });
      out = `{\n${lines.join(",\n")}\n${ind}}`;
      break;
    }
    default:
      out = "any";
  }
  return withDesc(out, schema.description);
}

/** Compact human-readable JSON shape of a zod schema, for prompts. Never throws. */
const TOKEN_CUTOFF = "response cut off at max_tokens";

export function describeZod(schema: ZodTypeAny): string {
  try {
    return renderZod(schema, "", 0);
  } catch {
    return "any";
  }
}
