import fs from "node:fs";
import path from "node:path";
import { assertRepoId, repoConfigPath } from "../onboard/store.ts";
import type { EventRecord, ReviewVerdict } from "../schemas/index.ts";
import { extractTerms } from "./context.ts";
import { redactSecrets } from "./receipt.ts";

/**
 * Per-repo memory (gstack "learnings"): short, redacted, deduplicated one-liners that earlier work orders on the same
 * repo produced (review findings, invalid-test reasons, failed gates, escalation reasons). They are rendered into the
 * context pack so weak models do not repeat known mistakes. Stored as JSONL next to repo.json:
 *   <dataDir>/repos/<repoId>/learnings.jsonl
 * Everything here is best-effort and never throws: memory must not be able to break a work order.
 */

export const LEARNING_KINDS = ["convention", "pitfall", "test_hint", "review_finding", "failure"] as const;
export type LearningKind = (typeof LEARNING_KINDS)[number];

export interface Learning {
  kind: LearningKind;
  text: string;
  source: { woId: string; event?: string };
  /** ISO timestamp; defaults to now when recording. */
  at?: string;
}

export const MAX_LEARNINGS = 200;
export const MAX_LEARNING_CHARS = 300;
const DEFAULT_LOAD_LIMIT = 8;
const MAX_HARVEST = 20;

export function learningsPath(dataDir: string, repoId: string): string {
  return path.join(path.dirname(repoConfigPath(dataDir, repoId)), "learnings.jsonl");
}

/** One line, secrets masked, at most MAX_LEARNING_CHARS. */
function cleanText(text: unknown): string {
  const oneLine = redactSecrets(String(text ?? "")).replace(/\s+/g, " ").trim();
  return oneLine.length <= MAX_LEARNING_CHARS ? oneLine : `${oneLine.slice(0, MAX_LEARNING_CHARS - 3).trimEnd()}...`;
}

/** Dedupe key: case/punctuation/whitespace-insensitive. */
function normKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

interface Stored {
  kind: LearningKind;
  text: string;
  source: { woId: string; event?: string };
  at: string;
}

function parseStored(line: string): Stored | undefined {
  if (!line.trim()) return undefined;
  try {
    const o = JSON.parse(line) as Partial<Stored>;
    if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
    if (!LEARNING_KINDS.includes(o.kind as LearningKind) || typeof o.text !== "string" || !o.text.trim()) return undefined;
    const src = o.source && typeof o.source === "object" ? o.source : { woId: "" };
    const at = typeof o.at === "string" && !Number.isNaN(Date.parse(o.at)) ? o.at : new Date(0).toISOString();
    return { kind: o.kind as LearningKind, text: o.text, source: { woId: String(src.woId ?? ""), ...(src.event ? { event: String(src.event) } : {}) }, at };
  } catch {
    return undefined;
  }
}

function readAll(file: string): Stored[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: Stored[] = [];
  for (const line of raw.split("\n")) {
    const s = parseStored(line);
    if (s) out.push(s);
  }
  return out;
}

/** Atomic replace: temp file in the same directory + rename. The temp file is removed on failure. */
function writeAll(file: string, items: Stored[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, items.map((i) => JSON.stringify(i)).join("\n") + (items.length ? "\n" : ""));
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * Append a learning. Returns true when it was stored, false when it was a duplicate (normalised text), empty, or
 * could not be written. Text is redacted and clipped to 300 chars; only the 200 newest entries are kept.
 * Not safe against two processes appending at the very same moment (last writer wins), which is acceptable for hints.
 */
export function recordLearning(dataDir: string, repoId: string, l: Learning): boolean {
  try {
    assertRepoId(repoId);
    if (!LEARNING_KINDS.includes(l.kind)) return false;
    const text = cleanText(l.text);
    if (!text) return false;
    const file = learningsPath(dataDir, repoId);
    const existing = readAll(file);
    const key = normKey(text);
    if (key && existing.some((e) => normKey(e.text) === key)) return false;
    const at = l.at && !Number.isNaN(Date.parse(l.at)) ? l.at : new Date().toISOString();
    const source = { woId: cleanText(l.source?.woId ?? "").slice(0, 80), ...(l.source?.event ? { event: cleanText(l.source.event).slice(0, 60) } : {}) };
    existing.push({ kind: l.kind, text, source, at });
    writeAll(file, existing.slice(-MAX_LEARNINGS));
    return true;
  } catch {
    return false;
  }
}

export interface LoadLearningsOptions {
  limit?: number;
  kinds?: LearningKind[];
  /** Free text (intent/spec/task goal): learnings sharing more terms with it come first; ties by recency. */
  query?: string;
}

/** Rendered one-line strings (`[pitfall] text`), most relevant first. Never throws; `[]` when there is nothing. */
export function loadLearnings(dataDir: string, repoId: string, opts: LoadLearningsOptions = {}): string[] {
  try {
    const limit = Math.max(0, Math.floor(Number.isFinite(opts.limit) ? (opts.limit as number) : DEFAULT_LOAD_LIMIT));
    if (limit === 0) return [];
    let items = readAll(learningsPath(dataDir, repoId));
    if (opts.kinds?.length) items = items.filter((i) => opts.kinds!.includes(i.kind));
    const terms = opts.query ? extractTerms(opts.query) : [];
    const scored = items.map((it, idx) => {
      let score = 0;
      if (terms.length) {
        const hay = ` ${normKey(it.text)} `;
        const words = new Set(hay.split(" ").filter(Boolean));
        for (const t of terms) if (words.has(t) || (t.length >= 4 && hay.includes(t))) score++;
      }
      return { it, idx, score, t: Date.parse(it.at) || 0 };
    });
    scored.sort((a, b) => b.score - a.score || b.t - a.t || b.idx - a.idx);
    return scored.slice(0, limit).map((s) => `[${s.it.kind}] ${s.it.text}`);
  } catch {
    return [];
  }
}

/** Drop entries older than `maxAgeDays` (relative to `now`). Returns how many were removed; 0 on any problem. */
export function pruneLearnings(dataDir: string, repoId: string, maxAgeDays: number, now: Date | number = new Date()): number {
  try {
    const file = learningsPath(dataDir, repoId);
    if (!fs.existsSync(file)) return 0;
    const items = readAll(file);
    const cutoff = (typeof now === "number" ? now : now.getTime()) - maxAgeDays * 86_400_000;
    const kept = items.filter((i) => (Date.parse(i.at) || 0) >= cutoff);
    if (kept.length === items.length) return 0;
    writeAll(file, kept);
    return items.length - kept.length;
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------------ */
/* harvest (pure)                                                      */
/* ------------------------------------------------------------------ */

export interface ReviewArtifactLike extends Pick<ReviewVerdict, "verdict" | "findings"> {
  route?: ReviewVerdict["route"];
  checks?: Array<{ check?: string; findings?: ReviewVerdict["findings"] }>;
}

/**
 * Derive learnings from a finished / escalated work order. Pure: no I/O, no model.
 *  - blocker/major reviewer findings (artifact `review`, else `review_rework` events) -> review_finding
 *  - tests_invalid / plan_invalid reasons -> test_hint
 *  - integration_failed gate names, implementation_failed / escalate / review_escalated reasons -> failure
 * Texts are redacted and clipped; duplicates removed; at most 20 returned.
 */
export function harvestLearnings(events: EventRecord[], artifacts: { review?: ReviewArtifactLike; woId?: string } = {}): Learning[] {
  const woId = events[0]?.woId ?? artifacts.woId ?? "";
  const out: Learning[] = [];
  const seen = new Set<string>();
  const add = (kind: LearningKind, text: string, event?: string): void => {
    const t = cleanText(text);
    const k = `${kind}:${normKey(t)}`;
    if (!t || seen.has(k)) return;
    seen.add(k);
    out.push({ kind, text: t, source: { woId, ...(event ? { event } : {}) } });
  };
  const str = (v: unknown): string => (typeof v === "string" ? v : "");

  const review = artifacts.review;
  const findingText = (f: { file?: string; message: string }): string => `${f.file ? `${f.file}: ` : ""}${f.message}`;
  let haveReviewFindings = false;
  if (review) {
    let findings = review.findings ?? [];
    if (findings.length === 0) findings = (review.checks ?? []).flatMap((c) => (c.findings ?? []).map((f) => ({ ...f, message: c.check ? `[${c.check}] ${f.message}` : f.message })));
    for (const f of findings) {
      if (f.severity !== "blocker" && f.severity !== "major") continue;
      haveReviewFindings = true;
      add("review_finding", findingText(f), "review");
    }
  }

  for (const e of events) {
    const p = e.payload ?? {};
    switch (e.type) {
      case "tests_invalid":
        add("test_hint", `acceptance tests were rejected: ${str(p.reason)}`, e.type);
        break;
      case "plan_invalid":
        add("test_hint", `plan was rejected: ${str(p.reason)}`, e.type);
        break;
      case "integration_failed": {
        const gates = Array.isArray(p.failedGates) ? p.failedGates.map(String).filter(Boolean) : [];
        if (gates.length) add("failure", `integration gates failed: ${gates.join(", ")}`, e.type);
        break;
      }
      case "implementation_failed":
        add("failure", `task ${str(p.taskId) || "?"} could not be implemented: ${str(p.reason)}`, e.type);
        break;
      case "escalate":
      case "review_escalated":
        add("failure", `escalated: ${str(p.reason)}`, e.type);
        break;
      case "review_rework":
        if (!review || !haveReviewFindings) for (const f of Array.isArray(p.findings) ? p.findings : []) add("review_finding", String(f), e.type);
        break;
      default:
        break;
    }
  }
  return out.slice(0, MAX_HARVEST);
}

/** Convenience for context-pack call sites: relevant learnings for this repo, never throws. */
export function learningsFor(dataDir: string, repoId: string, query: string, limit = 8): string[] {
  try {
    return loadLearnings(dataDir, repoId, { query, limit });
  } catch {
    return [];
  }
}
