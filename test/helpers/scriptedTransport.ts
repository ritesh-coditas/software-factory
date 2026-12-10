import type { ChatRequest, ChatResponse, Transport } from "../../src/pipeline/types.ts";
import { TransportError } from "../../src/pipeline/types.ts";

/**
 * Scripted fake model transport for offline tests.
 * Convention: every stage's system prompt starts with a line `ROLE: <stage>` (triage | spec | test_author | planner | review:<check>).
 * A rule matches by role (string = exact role or "prefix*") or a predicate; its replies are consumed in order and the
 * LAST one repeats. A reply may be: a string (raw model text, e.g. malformed JSON), an object (JSON.stringify'd),
 * a TransportError (thrown), or a function of the request.
 */
export type Reply = string | object | TransportError | ((req: ChatRequest, n: number) => string | object | TransportError);
export interface Rule {
  role?: string;
  when?: (req: ChatRequest) => boolean;
  replies: Reply[];
}
export type ScriptedTransport = Transport & { calls: ChatRequest[]; countFor: (role: string) => number };

export function roleOf(req: ChatRequest): string {
  const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
  const m = /^\s*ROLE:\s*([^\s]+)/m.exec(sys);
  return m?.[1] ?? "";
}

export function scriptedTransport(rules: Rule[]): ScriptedTransport {
  const used = new Map<Rule, number>();
  const calls: ChatRequest[] = [];
  const t = (async (req: ChatRequest): Promise<ChatResponse> => {
    calls.push(req);
    const role = roleOf(req);
    const rule = rules.find((r) => (r.role ? (r.role.endsWith("*") ? role.startsWith(r.role.slice(0, -1)) : r.role === role) : true) && (r.when ? r.when(req) : true));
    if (!rule) throw new TransportError("bad_response", `scriptedTransport: no rule for role "${role}"`);
    const n = used.get(rule) ?? 0;
    used.set(rule, n + 1);
    let reply = rule.replies[Math.min(n, rule.replies.length - 1)]!;
    if (typeof reply === "function") reply = reply(req, n);
    if (reply instanceof TransportError) throw reply;
    const content = typeof reply === "string" ? reply : JSON.stringify(reply);
    const tokensIn = Math.ceil(req.messages.reduce((a, m) => a + m.content.length, 0) / 4);
    return { content, tokensIn, tokensOut: Math.ceil(content.length / 4) };
  }) as ScriptedTransport;
  t.calls = calls;
  t.countFor = (role) => calls.filter((c) => roleOf(c) === role).length;
  return t;
}
