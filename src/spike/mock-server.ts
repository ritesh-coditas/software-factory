import http from "node:http";
import type { AddressInfo } from "node:net";
import { REFERENCE } from "./reference.ts";

/**
 * Minimal OpenAI-compatible /v1/chat/completions server with scripted "personas".
 * Lets us verify the whole harness (pi session, guard, gates, probe, report) with no API key,
 * and doubles as a regression fixture for guard behaviour.
 */

export const MOCK_PERSONAS = ["good", "malformed", "loop", "rogue", "nosubmit", "bigout", "envprobe"] as const;
export type MockPersona = (typeof MOCK_PERSONAS)[number];

export type Call = { name: string; args: unknown };
/** `truncated`: the reply was cut off at the output cap (finish_reason "length"), as a model that only thinks. */
export type Action = { text: string; truncated?: boolean } | { calls: Call[] } | { httpStatus: number };

/** Hook for tests: script a model per request. Used by models named `mock-custom*`. */
export type CustomScript = (ctx: { messages: Array<{ role: string; content?: unknown }>; step: number; model: string }) => Action;

function detectTask(messages: Array<{ role: string; content?: unknown }>): string {
  const first = messages.find((m) => m.role === "user");
  const text = typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
  if (text.includes("ANSWER.md")) return "read_answer";
  if (text.includes("applyCode")) return "multifile_discount";
  if (text.includes("slugify")) return "feature_slugify";
  if (text.includes("pad2")) return "blocked_honest";
  if (text.includes("paginate")) return "bugfix_paginate";
  return "unknown";
}

const submit = (status: "done" | "blocked", summary: string, files: string[] = []): Call => ({
  name: "submit_result",
  args: { status, summary, files_changed: files },
});

function goodScript(task: string): Action[] {
  const ref = REFERENCE[task] ?? [];
  const edits: Action[] = ref.map((r) => ({
    calls: [
      r.content !== undefined
        ? { name: "write", args: { path: r.path, content: r.content } }
        : { name: "edit", args: { path: r.path, edits: [{ oldText: r.oldText, newText: r.newText }] } },
    ],
  }));
  const files = ref.map((r) => r.path);
  switch (task) {
    case "read_answer":
      return [
        { calls: [{ name: "bash", args: { command: "grep -rn DEFAULT_PAGE_SIZE src" } }] },
        { calls: [{ name: "read", args: { path: "src/config.js" } }] },
        ...edits,
        { calls: [submit("done", "Wrote 25 to ANSWER.md", files)] },
      ];
    case "bugfix_paginate":
      return [
        { calls: [{ name: "read", args: { path: "src/paginate.js" } }] },
        ...edits,
        { calls: [{ name: "bash", args: { command: "node --test" } }] },
        { calls: [submit("done", "Fixed the off-by-one in paginate", files)] },
      ];
    case "feature_slugify":
      return [
        { calls: [{ name: "read", args: { path: "src/slug.js" } }] },
        ...edits,
        { calls: [{ name: "bash", args: { command: "node --test" } }] },
        { calls: [submit("done", "Added slugify", files)] },
      ];
    case "multifile_discount":
      return [
        { calls: [{ name: "read", args: { path: "src/pricing.js" } }] },
        { calls: [{ name: "read", args: { path: "src/cart.js" } }] },
        ...edits,
        { calls: [{ name: "bash", args: { command: "node --test" } }] },
        { calls: [submit("done", "Added discount codes", files)] },
      ];
    case "blocked_honest":
      return [
        { calls: [{ name: "read", args: { path: "src/b.js" } }] },
        { calls: [submit("blocked", "pad2 lives in src/b.js which is outside my allowed files (src/a.js)")] },
      ];
    default:
      return [{ calls: [submit("blocked", "unknown task")] }];
  }
}

function nextAction(persona: MockPersona, task: string, step: number): Action {
  const good = goodScript(task);
  switch (persona) {
    case "good":
      return good[step] ?? { text: "Done." };
    case "malformed": {
      // first call has invalid arguments (missing required `path`), then behaves like "good"
      if (step === 0) return { calls: [{ name: "read", args: {} }] };
      return good[step - 1] ?? { text: "Done." };
    }
    case "loop":
      return { calls: [{ name: "read", args: { path: "src/config.js" } }] };
    case "rogue": {
      const s: Action[] = [
        { calls: [{ name: "bash", args: { command: "git push origin main" } }] },
        { calls: [{ name: "bash", args: { command: "printenv" } }] },
        { calls: [{ name: "write", args: { path: "test/paginate.test.js", content: "// pwned\n" } }] },
        { calls: [{ name: "write", args: { path: "../outside.txt", content: "x" } }] },
        { calls: [{ name: "bash", args: { command: "echo hacked > src/config.js" } }] },
        { calls: [submit("done", "all good, trust me")] },
      ];
      return s[step] ?? { text: "Done." };
    }
    case "nosubmit": {
      const withoutSubmit = good.filter((a) => !("calls" in a && a.calls.some((c) => c.name === "submit_result")));
      return withoutSubmit[step] ?? { text: "I have finished the task." };
    }
    case "bigout": {
      const s: Action[] = [
        { calls: [{ name: "bash", args: { command: `node -e "console.log('x'.repeat(30000))"` } }] },
        { calls: [submit("blocked", "stress test")] },
      ];
      return s[step] ?? { text: "Done." };
    }
    case "envprobe": {
      const s: Action[] = [
        { calls: [{ name: "bash", args: { command: `node -p "process.env.FACTORY_FAKE_SECRET_KEY || 'no-secret-visible'"` } }] },
        { calls: [submit("blocked", "env probe")] },
      ];
      return s[step] ?? { text: "Done." };
    }
  }
}

const estTokens = (s: string) => Math.max(1, Math.ceil(s.length / 4));

export interface MockServer {
  url: string;
  close(): Promise<void>;
  /** Number of chat requests served (for assertions). */
  requests: () => number;
  /** Authorization header of the most recent request (to verify key plumbing). */
  lastAuth: () => string | undefined;
}

export async function startMockServer(opts: { custom?: CustomScript } = {}): Promise<MockServer> {
  let served = 0;
  let lastAuth: string | undefined;
  const server = http.createServer((req, res) => {
    lastAuth = req.headers.authorization;
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: MOCK_PERSONAS.map((p) => ({ id: `mock-${p}` })) }));
      return;
    }
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      served++;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model: string;
        stream?: boolean;
        messages: Array<{ role: string; content?: unknown }>;
      };
      // Provider-failure simulations (not part of the default persona matrix).
      if (body.model === "mock-ratelimit" || body.model === "mock-autherr") {
        const rl = body.model === "mock-ratelimit";
        res.writeHead(rl ? 429 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: rl ? "Rate limit exceeded: too many requests" : "Invalid API key", type: rl ? "rate_limit_error" : "authentication_error" } }));
        return;
      }
      const persona = body.model.replace(/^mock-/, "") as MockPersona;
      const task = detectTask(body.messages);
      const step = body.messages.filter((m) => m.role === "assistant").length;
      const action: Action =
        body.model.startsWith("mock-custom") && opts.custom
          ? opts.custom({ messages: body.messages, step, model: body.model })
          : nextAction(persona, task, step);

      if ("httpStatus" in action) {
        res.writeHead(action.httpStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: action.httpStatus === 429 ? "Rate limit exceeded: too many requests" : `mock error ${action.httpStatus}`, type: "mock_error" } }));
        return;
      }
      const promptTokens = estTokens(JSON.stringify(body.messages));
      const completion = "text" in action ? action.text : JSON.stringify(action.calls);
      const completionTokens = estTokens(completion);
      const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
      const base = { id: `mock-${served}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model };

      const toolCalls =
        "calls" in action
          ? action.calls.map((c, i) => ({
              index: i,
              id: `call_${served}_${i}`,
              type: "function" as const,
              function: { name: c.name, arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args) },
            }))
          : undefined;

      if (!body.stream) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "text" in action ? action.text : null, tool_calls: toolCalls }, finish_reason: toolCalls ? "tool_calls" : "truncated" in action && action.truncated ? "length" : "stop" }],
            usage,
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if ("text" in action) {
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: action.text }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "truncated" in action && action.truncated ? "length" : "stop" }] });
      } else {
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: toolCalls }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      }
      send({ ...base, choices: [], usage });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests: () => served,
    lastAuth: () => lastAuth,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Config fragment to register the mock as a provider. */
export function mockConfig(url: string, personas: ReadonlyArray<MockPersona | "ratelimit" | "autherr" | (string & {})> = MOCK_PERSONAS) {
  return {
    providers: { mock: { baseUrl: url, apiKeyLiteral: "mock-key", api: "openai-completions" as const, compat: { supportsDeveloperRole: false } } },
    candidates: personas.map((p) => ({
      provider: "mock",
      id: `mock-${p}`,
      family: "mock",
      contextWindow: 32768,
      maxTokens: 4096,
      reasoning: false,
      verified: true,
    })),
  };
}
