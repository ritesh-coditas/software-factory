import { redactSecrets } from "../redact.ts";

/**
 * Factory Floor message vocabulary and the guards that keep every payload valid. Pure functions only (no I/O), so the
 * contract in the reporting guide can be unit-tested. NOTE: this file also runs inside the reporter worker thread, so it
 * sticks to erasable TypeScript (no enums, no constructor parameter properties).
 */

export type MsgType = "pipeline" | "heartbeat" | "stage_change" | "human_intervention" | "artifact" | "done";
export type Status = "working" | "blocked" | "waiting_on_human" | "done";

export interface UsageModel {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cost_usd?: number;
}
export interface Payload {
  type: MsgType;
  stages?: string[];
  stage?: string;
  status?: Status;
  now?: string;
  message?: string;
  progress?: { done: number; total: number };
  tests?: { passed: number; failed: number };
  agents_active?: number;
  human_interventions?: number;
  links?: Record<string, string>;
  usage?: { llm_calls: number; by_model: UsageModel[] };
}

export const MSG_TYPES: readonly MsgType[] = ["pipeline", "heartbeat", "stage_change", "human_intervention", "artifact", "done"];
export const STATUSES: readonly Status[] = ["working", "blocked", "waiting_on_human", "done"];
/** Higher wins when several queued messages are merged into one. */
export const TYPE_PRIORITY: Record<MsgType, number> = { done: 5, pipeline: 4, stage_change: 3, human_intervention: 2, artifact: 1, heartbeat: 0 };

export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_NOW = 200;
export const MAX_STAGE_NAME = 30;
export const MAX_STAGES = 20;
export const MAX_LINKS = 5;

/**
 * Our real steps, in order. Keyed by the work-order state machine (src/schemas WO_STATES) so that a new state is a compile
 * error until it is mapped. `null` = not a place in the pipeline (cancelled / absorbed). Names are <= 30 chars (the
 * state `awaiting_decomposition_approval` is 31, hence the short names).
 */
export const STAGES: readonly string[] = ["triage", "decompose_approval", "spec", "spec_approval", "tests", "explore", "plan", "implement", "integrate", "review", "deliver", "merge_approval", "done"];
export type WoStateName =
  | "created" | "triage" | "awaiting_decomposition_approval" | "split" | "spec_drafting" | "awaiting_spec_approval" | "test_authoring" | "exploring"
  | "planning" | "implementing" | "integrating" | "reviewing" | "delivering" | "awaiting_merge" | "done" | "escalated" | "cancelled" | "absorbed";
export const STAGE_OF: Record<WoStateName, string | null> = {
  created: "triage",
  triage: "triage",
  awaiting_decomposition_approval: "decompose_approval",
  split: "decompose_approval",
  spec_drafting: "spec",
  awaiting_spec_approval: "spec_approval",
  test_authoring: "tests",
  exploring: "explore",
  planning: "plan",
  implementing: "implement",
  integrating: "integrate",
  reviewing: "review",
  delivering: "deliver",
  awaiting_merge: "merge_approval",
  done: "done",
  escalated: null, // the stage it stopped in: resolved from resume_state by the caller
  cancelled: null,
  absorbed: null,
};

export const STAGE_VERB: Record<string, string> = {
  triage: "Classifying the request",
  decompose_approval: "Waiting for a person to approve the work split",
  spec: "Drafting the spec",
  spec_approval: "Waiting for a person to approve the spec",
  tests: "Writing the acceptance tests",
  explore: "Mapping the code to change",
  plan: "Planning the tasks",
  implement: "Implementing the tasks",
  integrate: "Running build, tests and lint",
  review: "Reviewing the change",
  deliver: "Preparing the delivery branch",
  merge_approval: "Delivered; waiting for a person to merge",
  done: "Work order finished",
};

/* ------------------------------------------------------------------ */

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`);

/** One line, no secrets, no e-mail addresses or phone-like numbers, <= 200 chars. It is shown on a big screen. */
export function cleanNow(text: string): string {
  const oneLine = redactSecrets(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/(?<![\w.])\+?\d[\d\s().-]{8,}\d(?![\w.])/g, "[number]")
    .replace(/\s{2,}/g, " ")
    .trim();
  return clip(oneLine, MAX_NOW);
}

/** http(s) URL without credentials, or undefined. */
export function cleanUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    u.username = "";
    u.password = "";
    const s = u.toString();
    return s.length <= 500 ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Test totals from the tail of a test run (vitest, jest, node:test, pytest). `undefined` = cannot tell: never guess. */
export function parseTestCounts(raw: string | undefined): { passed: number; failed: number } | undefined {
  if (!raw) return undefined;
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const n = (re: RegExp, s: string): number | undefined => {
    const m = re.exec(s);
    return m ? Number(m[1]) : undefined;
  };
  // vitest "Tests  3 failed | 41 passed (44)", jest "Tests:       1 failed, 5 passed, 6 total"
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (/^\s*Tests:?\s/.test(l)) {
      const passed = n(/(\d+)\s+passed/, l);
      const failed = n(/(\d+)\s+failed/, l);
      if (passed !== undefined || failed !== undefined) return { passed: passed ?? 0, failed: failed ?? 0 };
    }
  }
  // node:test (TAP "# pass 5" or spec reporter "ℹ pass 5")
  const pass = n(/^\s*(?:#|ℹ)\s*pass\s+(\d+)\s*$/m, text);
  const fail = n(/^\s*(?:#|ℹ)\s*fail\s+(\d+)\s*$/m, text);
  if (pass !== undefined && fail !== undefined) return { passed: pass, failed: fail };
  // pytest "== 1 failed, 5 passed in 0.12s ==" / "5 passed in 0.12s"
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (/\bin\s+[\d.]+s\b/.test(l) && /\b\d+\s+(passed|failed)\b/.test(l)) return { passed: n(/(\d+)\s+passed/, l) ?? 0, failed: n(/(\d+)\s+failed/, l) ?? 0 };
  }
  return undefined;
}

const nonNegInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined);

/**
 * Last line of defence before anything leaves the machine: repair or drop every field that would earn a 400, and report
 * what was changed (the reporter logs it locally so mistakes are visible). Never throws.
 */
export function sanitize(input: Payload): { payload: Payload; fixes: string[] } {
  const fixes: string[] = [];
  const p: Payload = { type: MSG_TYPES.includes(input.type) ? input.type : "heartbeat" };
  if (p.type !== input.type) fixes.push(`type "${String(input.type)}" -> heartbeat`);

  let stages: string[] | undefined;
  if (input.stages !== undefined) {
    const seen = new Set<string>();
    stages = [];
    for (const s of input.stages) {
      const name = clip(String(s).trim(), MAX_STAGE_NAME);
      if (name && !seen.has(name.toLowerCase()) && stages.length < MAX_STAGES) {
        seen.add(name.toLowerCase());
        stages.push(name);
      } else fixes.push(`stage name "${String(s).slice(0, 40)}" dropped (empty, repeated or over 20)`);
    }
    if (stages.length === 0) {
      fixes.push("stages empty: field dropped");
      stages = undefined;
    } else p.stages = stages;
  }
  if (input.stage !== undefined) {
    const known = stages ?? [...STAGES];
    const hit = known.find((s) => s.toLowerCase() === input.stage!.toLowerCase());
    if (hit) p.stage = hit;
    else fixes.push(`stage "${input.stage}" is not in stages: dropped`);
  }
  if (input.status !== undefined) {
    if (STATUSES.includes(input.status)) p.status = input.status;
    else fixes.push(`status "${String(input.status)}" invalid: dropped`);
  }
  if (input.now !== undefined) {
    const now = cleanNow(input.now);
    if (now) p.now = now;
    if (now !== input.now) fixes.push("now cleaned/truncated");
  }
  if (input.message !== undefined) {
    const m = cleanNow(input.message);
    if (m) p.message = m;
  }
  if (input.progress) {
    const done = nonNegInt(input.progress.done);
    const total = nonNegInt(input.progress.total);
    if (done !== undefined && total !== undefined) p.progress = { done: Math.min(done, total), total };
    else fixes.push("progress invalid: dropped");
  }
  if (input.tests) {
    const passed = nonNegInt(input.tests.passed);
    const failed = nonNegInt(input.tests.failed);
    if (passed !== undefined && failed !== undefined) p.tests = { passed, failed };
    else fixes.push("tests invalid: dropped");
  }
  for (const k of ["agents_active", "human_interventions"] as const) {
    if (input[k] === undefined) continue;
    const v = nonNegInt(input[k]);
    if (v !== undefined) p[k] = v;
    else fixes.push(`${k} invalid: dropped`);
  }
  if (input.links) {
    const links: Record<string, string> = {};
    // repo and deploy first so they survive the 5-link cap
    for (const k of Object.keys(input.links).sort((a, b) => (a === "repo" ? -1 : b === "repo" ? 1 : a === "deploy" ? -1 : b === "deploy" ? 1 : 0))) {
      const u = cleanUrl(input.links[k]);
      if (u && Object.keys(links).length < MAX_LINKS) links[clip(k, 30)] = u;
      else fixes.push(`link "${k}" dropped`);
    }
    if (Object.keys(links).length) p.links = links;
  }
  if (input.usage) {
    const calls = nonNegInt(input.usage.llm_calls) ?? 0;
    const by: UsageModel[] = [];
    for (const m of input.usage.by_model ?? []) {
      const model = String(m.model ?? "").trim();
      if (!model) continue;
      const e: UsageModel = { model: clip(model, 120), input_tokens: nonNegInt(m.input_tokens) ?? 0, output_tokens: nonNegInt(m.output_tokens) ?? 0 };
      const cache = nonNegInt(m.cache_read_tokens);
      if (cache) e.cache_read_tokens = cache;
      if (typeof m.cost_usd === "number" && Number.isFinite(m.cost_usd) && m.cost_usd > 0) e.cost_usd = Math.round(m.cost_usd * 1e6) / 1e6;
      by.push(e);
    }
    p.usage = { llm_calls: calls, by_model: by };
  }
  // 32 KB cap: shed the heaviest optional parts first (never reached in practice: all fields are bounded).
  if (Buffer.byteLength(JSON.stringify(p)) > MAX_BODY_BYTES && p.usage) {
    p.usage.by_model = p.usage.by_model.slice(0, 50);
    fixes.push("usage trimmed to 50 models (32 KB cap)");
  }
  return { payload: p, fixes };
}

/** Merge queued messages into one (rate-limit pressure): later fields win, the most important type and its message win. */
export function mergePayloads(items: Payload[]): Payload {
  const out: Record<string, unknown> = {};
  let best: Payload | undefined;
  for (const it of items) {
    for (const [k, v] of Object.entries(it)) if (v !== undefined && k !== "type" && k !== "message") out[k] = v;
    if (!best || TYPE_PRIORITY[it.type] >= TYPE_PRIORITY[best.type]) best = it;
  }
  const withMsg = [...items].reverse().find((i) => i.type === best?.type && i.message) ?? [...items].reverse().find((i) => i.message);
  return { ...out, type: best?.type ?? "heartbeat", ...(withMsg?.message ? { message: withMsg.message } : {}) } as Payload;
}
