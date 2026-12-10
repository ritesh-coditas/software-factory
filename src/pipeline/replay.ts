import fs from "node:fs";
import path from "node:path";
import type { ZodType } from "zod";
import { clip } from "./common.ts";
import { redactSecrets } from "./receipt.ts";
import type { JsonCallOptions, JsonErrorKind, JsonResult, LlmClient, ModelRef, Usage } from "./types.ts";

/**
 * Prompt replay + canary.
 *  - recordingLlm: transparent wrapper that appends every completeJson call (prompt, schema description, result, usage)
 *    to `<dir>/<stage>.jsonl`, redacted and size-capped. Recording can never throw or alter the result.
 *  - replayLlm: deterministic fake that answers calls from recordings (regression replays without a network).
 *  - canaryCompare: re-run recorded prompts through a candidate model/prompt version and report validity/agreement/tokens.
 */

export interface Recording {
  stage: string;
  model: string;
  system: string;
  user: string;
  schemaDescription: string;
  result: { ok: true; value: unknown } | { ok: false; error: { kind: JsonErrorKind; message: string } };
  usage: Usage;
  at: string;
  /** Present when the recorded value was too large to store (it is then `null`). */
  truncated?: boolean;
}

export interface RecordingOptions {
  /** Mask secrets before writing (default true; turn off only in tests of the recorder itself). */
  redact?: boolean;
  /** Max chars kept per system/user/error text (default 20000). */
  maxFieldChars?: number;
  /** Max serialised chars of a recorded value (default 100000); larger values are dropped and flagged `truncated`. */
  maxValueChars?: number;
  now?: () => Date;
}

const DEFAULT_FIELD = 20_000;
const DEFAULT_VALUE = 100_000;

const fileFor = (dir: string, stage: string): string => path.join(dir, `${stage.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "stage"}.jsonl`);

function redactDeep(v: unknown, redact: boolean): unknown {
  if (!redact) return v;
  if (typeof v === "string") return redactSecrets(v);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, redact));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, redact)]));
  return v;
}

function capText(s: string, max: number, redact: boolean): string {
  const t = redact ? redactSecrets(s) : s;
  return t.length <= max ? t : `${t.slice(0, Math.floor(max / 2))}\n...(clipped)...\n${t.slice(-Math.floor(max / 2))}`;
}

export function recordingLlm(inner: LlmClient, dir: string, opts: RecordingOptions = {}): LlmClient {
  const redact = opts.redact !== false;
  const maxField = opts.maxFieldChars ?? DEFAULT_FIELD;
  const maxValue = opts.maxValueChars ?? DEFAULT_VALUE;
  const now = opts.now ?? (() => new Date());
  return {
    async completeJson<T>(o: JsonCallOptions<T>): Promise<JsonResult<T>> {
      const res = await inner.completeJson(o);
      try {
        let result: Recording["result"];
        let truncated = false;
        if (res.ok) {
          const json = JSON.stringify(res.value) ?? "null";
          if (json.length > maxValue) {
            truncated = true;
            result = { ok: true, value: null };
          } else result = { ok: true, value: redactDeep(JSON.parse(json), redact) };
        } else result = { ok: false, error: { kind: res.error.kind, message: capText(String(res.error.message ?? ""), maxField, redact) } };
        const rec: Recording = {
          stage: o.stage,
          model: res.model || `${o.model.provider}/${o.model.id}`,
          system: capText(o.system, maxField, redact),
          user: capText(o.user, maxField, redact),
          schemaDescription: capText(o.schemaDescription, maxField, redact),
          result,
          usage: { tokensIn: res.usage.tokensIn, tokensOut: res.usage.tokensOut, usd: res.usage.usd },
          at: now().toISOString(),
          ...(truncated ? { truncated } : {}),
        };
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(fileFor(dir, o.stage), `${JSON.stringify(rec)}\n`);
      } catch {
        /* recording is best-effort: it must never affect the pipeline */
      }
      return res;
    },
  };
}

function isRecording(o: unknown): o is Recording {
  if (!o || typeof o !== "object") return false;
  const r = o as Partial<Recording>;
  const res = r.result as Recording["result"] | undefined;
  return (
    typeof r.stage === "string" &&
    typeof r.system === "string" &&
    typeof r.user === "string" &&
    !!res &&
    typeof res === "object" &&
    typeof res.ok === "boolean" &&
    (res.ok || (typeof res.error === "object" && res.error !== null)) &&
    !!r.usage &&
    typeof r.usage.tokensIn === "number"
  );
}

/** All recordings in `dir` (files sorted by name, lines in order). Corrupt lines and non-.jsonl files are skipped; missing dir -> []. */
export function loadRecordings(dir: string): Recording[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
  const out: Recording[] = [];
  for (const n of names) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(dir, n), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (isRecording(o)) out.push({ ...o, model: typeof o.model === "string" ? o.model : "", schemaDescription: typeof o.schemaDescription === "string" ? o.schemaDescription : "" });
      } catch {
        /* skip corrupt line */
      }
    }
  }
  return out;
}

/** Deterministic fake client: the n-th call of a stage returns the n-th recording of that stage, validated with the call's own schema. */
export function replayLlm(recordings: Recording[]): LlmClient {
  const byStage = new Map<string, Recording[]>();
  for (const r of recordings) byStage.set(r.stage, [...(byStage.get(r.stage) ?? []), r]);
  const used = new Map<string, number>();
  return {
    async completeJson<T>(o: JsonCallOptions<T>): Promise<JsonResult<T>> {
      const list = byStage.get(o.stage) ?? [];
      const n = used.get(o.stage) ?? 0;
      used.set(o.stage, n + 1);
      const rec = list[n];
      const model = rec?.model || `${o.model.provider}/${o.model.id}`;
      if (!rec) {
        return { ok: false, error: { kind: "transport", message: `replay exhausted: no recording #${n + 1} for stage "${o.stage}"` }, usage: { tokensIn: 0, tokensOut: 0, usd: 0 }, attempts: 1, model };
      }
      const usage = { ...rec.usage };
      if (!rec.result.ok) return { ok: false, error: { ...rec.result.error }, usage, attempts: 1, model };
      if (rec.truncated) return { ok: false, error: { kind: "unknown_model", message: "recorded value was truncated and cannot be replayed" }, usage, attempts: 1, model };
      const parsed = o.schema.safeParse(rec.result.value);
      if (!parsed.success) {
        return { ok: false, error: { kind: "schema", message: clip(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "), 400) }, usage, attempts: 1, model };
      }
      return { ok: true, value: parsed.data, usage, attempts: 1, model };
    },
  };
}

/* ------------------------------------------------------------------ */
/* canary                                                              */
/* ------------------------------------------------------------------ */

export interface CanaryOptions {
  /** Only these stages (default: every recorded stage that has a schema). */
  stages?: string[];
  /** Zod schema per stage (needed to call the candidate); recordings of a stage without one are skipped. */
  schemas: Record<string, ZodType<any, any, any>>;
  /** Cap on candidate calls across all stages (default: all). */
  maxCalls?: number;
  /** Are the recorded and candidate values equivalent? Default: deep JSON equality (key order ignored). */
  agree?: (stage: string, recorded: unknown, candidate: unknown) => boolean;
  /** Candidate model for every call (default: the recorded `provider/id`). */
  model?: ModelRef;
  /** Prompt-version hook: change what is sent (e.g. a new system prompt) while keeping the recorded one for comparison. */
  transform?: (rec: Recording) => { system?: string; user?: string };
  temperature?: number;
}

export interface CanaryFailure {
  /** 0-based index of the call within the stage. */
  index: number;
  kind: string;
  message: string;
}
export interface StageCanary {
  stage: string;
  total: number;
  schemaValid: number;
  schemaValidRate: number;
  /** Recorded calls that succeeded (the ones agreement can be judged on). */
  comparable: number;
  agree: number;
  /** agree / comparable, or null when nothing was comparable. */
  agreementRate: number | null;
  tokensInDelta: number;
  tokensOutDelta: number;
  usdDelta: number;
  failures: CanaryFailure[];
}
export interface CanaryReport {
  stages: StageCanary[];
  totals: { calls: number; schemaValid: number; comparable: number; agree: number; tokensInDelta: number; tokensOutDelta: number; usdDelta: number };
  /** maxCalls stopped the run early. */
  truncated: boolean;
  /** Recordings not run (no schema for their stage). */
  skipped: number;
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
const defaultAgree = (_stage: string, a: unknown, b: unknown): boolean => stable(a) === stable(b);

function parseModel(s: string): ModelRef {
  const i = s.indexOf("/");
  return i < 0 ? { provider: "", id: s } : { provider: s.slice(0, i), id: s.slice(i + 1) };
}

export async function canaryCompare(candidate: LlmClient, recordings: Recording[], opts: CanaryOptions): Promise<CanaryReport> {
  const agree = opts.agree ?? defaultAgree;
  const maxCalls = opts.maxCalls ?? Number.POSITIVE_INFINITY;
  const wanted = opts.stages ? new Set(opts.stages) : undefined;
  const stats = new Map<string, StageCanary>();
  const order: string[] = [];
  let calls = 0;
  let skipped = 0;
  let truncated = false;

  for (const rec of recordings) {
    if (wanted && !wanted.has(rec.stage)) continue;
    const schema = opts.schemas[rec.stage];
    if (!schema) {
      skipped++;
      continue;
    }
    if (calls >= maxCalls) {
      truncated = true;
      break;
    }
    calls++;
    let s = stats.get(rec.stage);
    if (!s) {
      s = { stage: rec.stage, total: 0, schemaValid: 0, schemaValidRate: 0, comparable: 0, agree: 0, agreementRate: null, tokensInDelta: 0, tokensOutDelta: 0, usdDelta: 0, failures: [] };
      stats.set(rec.stage, s);
      order.push(rec.stage);
    }
    const index = s.total;
    s.total++;
    const t = opts.transform?.(rec) ?? {};
    let res: JsonResult<unknown>;
    try {
      res = await candidate.completeJson({
        stage: rec.stage,
        model: opts.model ?? parseModel(rec.model),
        system: t.system ?? rec.system,
        user: t.user ?? rec.user,
        schema,
        schemaDescription: rec.schemaDescription,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      });
    } catch (e) {
      res = { ok: false, error: { kind: "transport", message: e instanceof Error ? e.message : String(e) }, usage: { tokensIn: 0, tokensOut: 0, usd: 0 }, attempts: 1, model: "" };
    }
    s.tokensInDelta += res.usage.tokensIn - rec.usage.tokensIn;
    s.tokensOutDelta += res.usage.tokensOut - rec.usage.tokensOut;
    s.usdDelta += res.usage.usd - rec.usage.usd;
    if (res.ok) s.schemaValid++;
    else s.failures.push({ index, kind: res.error.kind, message: clip(redactSecrets(String(res.error.message ?? "")), 300) });
    if (rec.result.ok && !rec.truncated) {
      s.comparable++;
      let same = false;
      try {
        same = res.ok && agree(rec.stage, rec.result.value, res.value);
      } catch {
        same = false;
      }
      if (same) s.agree++;
    }
  }

  const stages = order.map((k) => stats.get(k)!);
  for (const s of stages) {
    s.schemaValidRate = s.total ? s.schemaValid / s.total : 0;
    s.agreementRate = s.comparable ? s.agree / s.comparable : null;
  }
  const sum = (f: (s: StageCanary) => number): number => stages.reduce((a, s) => a + f(s), 0);
  return {
    stages,
    totals: { calls, schemaValid: sum((s) => s.schemaValid), comparable: sum((s) => s.comparable), agree: sum((s) => s.agree), tokensInDelta: sum((s) => s.tokensInDelta), tokensOutDelta: sum((s) => s.tokensOutDelta), usdDelta: sum((s) => s.usdDelta) },
    truncated,
    skipped,
  };
}

const pct = (n: number | null): string => (n === null ? "n/a" : `${(n * 100).toFixed(1)}%`);
const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));

export function renderCanaryReport(report: CanaryReport): string {
  const L: string[] = ["# Canary report", ""];
  if (report.stages.length === 0) {
    L.push("No calls were replayed.");
    if (report.skipped) L.push(`(${report.skipped} recording(s) skipped: no schema for their stage)`);
    return L.join("\n");
  }
  L.push("| stage | calls | schema-valid | agreement | tokens in delta | tokens out delta | usd delta |", "|---|---|---|---|---|---|---|");
  for (const s of report.stages) {
    L.push(`| ${s.stage} | ${s.total} | ${pct(s.schemaValidRate)} (${s.schemaValid}/${s.total}) | ${pct(s.agreementRate)} (${s.agree}/${s.comparable}) | ${signed(s.tokensInDelta)} | ${signed(s.tokensOutDelta)} | ${signed(Number(s.usdDelta.toFixed(6)))} |`);
  }
  const t = report.totals;
  L.push("", `Total: ${t.calls} call(s), ${t.schemaValid} schema-valid, ${t.agree}/${t.comparable} agree with the recording; tokens ${signed(t.tokensInDelta)} in / ${signed(t.tokensOutDelta)} out.`);
  if (report.truncated) L.push("", "Run stopped early at maxCalls.");
  if (report.skipped) L.push("", `${report.skipped} recording(s) skipped: no schema for their stage.`);
  const fails = report.stages.flatMap((s) => s.failures.map((f) => ({ stage: s.stage, ...f })));
  if (fails.length) {
    L.push("", "## Failures");
    for (const f of fails.slice(0, 20)) L.push(`- ${f.stage} #${f.index}: ${f.kind}: ${f.message.replace(/\s+/g, " ")}`);
    if (fails.length > 20) L.push(`- ... ${fails.length - 20} more`);
  }
  return redactSecrets(L.join("\n"));
}
