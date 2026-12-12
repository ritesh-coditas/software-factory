import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { cleanNow, parseTestCounts, STAGE_OF, STAGE_VERB, type Status, type WoStateName } from "./payload.ts";

/**
 * Reads the factory's own database (read-only connection) and derives what Factory Floor wants to know. Everything here
 * is computed from recorded facts; a number that cannot be derived is left out (`undefined`), never estimated.
 * Erasable TypeScript only (runs in the reporter worker thread).
 */

const TERMINAL = new Set(["done", "cancelled", "split", "absorbed"]);
const GATES = new Set(["awaiting_decomposition_approval", "awaiting_spec_approval", "awaiting_merge"]);
/** States in which a model / coding agent does the work (gates and integration run commands, not agents). */
const AGENT_STATES = new Set(["created", "triage", "spec_drafting", "test_authoring", "exploring", "planning", "implementing", "reviewing"]);
/** A work order that moved in the last 2 minutes without a live lease is queued / between steps, not abandoned. */
const RECENT_MS = 120_000;

export function openReadOnly(dbPath: string): DatabaseSync | undefined {
  try {
    if (!fs.existsSync(dbPath)) return undefined;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000");
    return db;
  } catch {
    return undefined;
  }
}

export interface Collected {
  stage?: string;
  status: Status;
  now: string;
  progress?: { done: number; total: number };
  tests?: { passed: number; failed: number };
  agentsActive: number;
  /** In-scope work orders by outcome, for the final `done` message. */
  counts: { inScope: number; active: number; waiting: number; awaitingMerge: number; blocked: number; delivered: number; finished: number };
  focusWoId?: string;
}

export interface NewEvents {
  maxId: number;
  human: Array<{ id: number; woId: string; type: string }>;
  delivered: Array<{ id: number; woId: string; branch?: string; title?: string }>;
}

interface WoRow {
  id: string;
  title: string;
  state: WoStateName;
  resume_state: WoStateName | null;
  escalation_reason: string | null;
  updated_at: string;
}

const rows = <T>(db: DatabaseSync, sql: string, ...p: Array<string | number>): T[] => db.prepare(sql).all(...p) as unknown as T[];

/** What to report before the factory database exists: nothing has been started yet. */
export function emptyCollected(): Collected {
  return { status: "waiting_on_human", now: "Waiting for a work order to be created", agentsActive: 0, counts: { inScope: 0, active: 0, waiting: 0, awaitingMerge: 0, blocked: 0, delivered: 0, finished: 0 } };
}

export function maxEventId(db: DatabaseSync): number {
  try {
    return Number((db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m);
  } catch {
    return 0;
  }
}

export function newEvents(db: DatabaseSync, afterId: number): NewEvents {
  const out: NewEvents = { maxId: afterId, human: [], delivered: [] };
  for (const e of rows<{ id: number; wo_id: string; type: string; actor: string; payload: string }>(db, "SELECT id, wo_id, type, actor, payload FROM events WHERE id > ? ORDER BY id", afterId)) {
    out.maxId = Math.max(out.maxId, Number(e.id));
    // Only events recorded with actor "human" count: the CLI / dashboard / tracker sync write that when a PERSON acts.
    // The orchestrator's own events are "system"/"model", so automated steps and prompts can never be counted.
    if (e.actor === "human") out.human.push({ id: Number(e.id), woId: e.wo_id, type: e.type });
    if (e.type === "delivered") {
      let branch: string | undefined;
      try {
        branch = (JSON.parse(e.payload) as { branch?: string }).branch;
      } catch {
        /* ignore */
      }
      const title = rows<{ title: string }>(db, "SELECT title FROM work_orders WHERE id = ?", e.wo_id)[0]?.title;
      out.delivered.push({ id: Number(e.id), woId: e.wo_id, ...(branch ? { branch } : {}), ...(title ? { title } : {}) });
    }
  }
  return out;
}

function artifactBody<T>(db: DatabaseSync, woId: string, kind: string): T | undefined {
  try {
    const r = rows<{ body: string }>(db, "SELECT body FROM artifacts WHERE wo_id = ? AND kind = ? ORDER BY version DESC LIMIT 1", woId, kind)[0];
    return r ? (JSON.parse(r.body) as T) : undefined;
  } catch {
    return undefined;
  }
}

function stageOf(w: WoRow): string | undefined {
  const s = w.state === "escalated" ? (w.resume_state ? STAGE_OF[w.resume_state] : "triage") : STAGE_OF[w.state];
  return s ?? undefined;
}

export function collect(db: DatabaseSync, o: { since: string; nowMs: number; hideTitles?: boolean }): Collected {
  const nowIso = new Date(o.nowMs).toISOString();
  const wos = rows<WoRow>(db, "SELECT id, title, state, resume_state, escalation_reason, updated_at FROM work_orders WHERE updated_at >= ? ORDER BY updated_at", o.since);
  const live = new Set(rows<{ key: string; expires_at: string }>(db, "SELECT key, expires_at FROM leases").filter((l) => l.expires_at > nowIso && l.key.startsWith("wo:")).map((l) => l.key.slice(3)));
  const runningAttempts = new Map(rows<{ wo_id: string; n: number }>(db, "SELECT wo_id, COUNT(*) AS n FROM attempts WHERE status = 'running' GROUP BY wo_id").map((r) => [r.wo_id, Number(r.n)]));

  const running: WoRow[] = [];
  const blocked: WoRow[] = [];
  const waiting: WoRow[] = [];
  let delivered = 0;
  let finished = 0;
  let awaitingMerge = 0;
  let agents = 0;
  for (const w of wos) {
    if (w.state === "done" || w.state === "awaiting_merge") delivered++;
    if (TERMINAL.has(w.state)) {
      finished++;
      continue;
    }
    if (w.state === "escalated") blocked.push(w);
    else if (GATES.has(w.state)) {
      waiting.push(w);
      if (w.state === "awaiting_merge") awaitingMerge++;
    }
    else if (live.has(w.id) || o.nowMs - Date.parse(w.updated_at) < RECENT_MS) {
      running.push(w);
      if (live.has(w.id) && AGENT_STATES.has(w.state)) agents += Math.max(1, runningAttempts.get(w.id) ?? 0);
    } else waiting.push(w); // a machine state nobody is running: it needs a person to start it
  }
  const newest = (l: WoRow[]): WoRow | undefined => l[l.length - 1]; // rows are ordered by updated_at

  const title = (w: WoRow): string => (o.hideTitles ? w.id : w.title);
  let status: Status;
  let focus: WoRow | undefined;
  let now: string;
  if (running.length) {
    status = "working";
    focus = newest(running);
    const st = stageOf(focus!);
    now = `${(st && STAGE_VERB[st]) ?? "Working"}: ${title(focus!)}`;
  } else if (blocked.length) {
    status = "blocked";
    focus = newest(blocked);
    now = `Blocked: ${focus!.escalation_reason ?? "escalated, needs a person"} (${title(focus!)})`;
  } else if (waiting.length) {
    status = "waiting_on_human";
    focus = newest(waiting);
    const st = stageOf(focus!);
    now = GATES.has(focus!.state) ? `${(st && STAGE_VERB[st]) ?? "Waiting for a person"}: ${title(focus!)}` : `Waiting for a person to start the run: ${title(focus!)}`;
  } else if (wos.length) {
    status = "waiting_on_human";
    focus = newest(wos);
    now = "All work orders finished; waiting for the run to be wrapped up";
  } else {
    status = "waiting_on_human";
    now = "Waiting for a work order to be created";
  }

  // progress: plan tasks done (ledger) / total; a work order that has no plan yet counts as one task.
  let total = 0;
  let done = 0;
  for (const w of wos) {
    if (w.state === "cancelled" || w.state === "absorbed" || w.state === "split") continue;
    const plan = artifactBody<{ tasks?: Array<{ id: string }> }>(db, w.id, "plan");
    const isDelivered = w.state === "done" || w.state === "awaiting_merge";
    if (plan?.tasks?.length) {
      total += plan.tasks.length;
      if (isDelivered) done += plan.tasks.length;
      else {
        const ledger = artifactBody<{ entries?: Array<{ taskId: string }> }>(db, w.id, "ledger");
        const ids = new Set(plan.tasks.map((t) => t.id));
        done += new Set((ledger?.entries ?? []).map((e) => e.taskId).filter((id) => ids.has(id))).size;
      }
    } else {
      total += 1;
      if (isDelivered) done += 1;
    }
  }

  // tests: the newest recorded test run among the in-scope work orders (full suite first, acceptance as a fallback).
  let tests: Collected["tests"];
  for (const a of rows<{ body: string }>(db, "SELECT body FROM artifacts WHERE kind IN ('integration', 'receipt') AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT 6", o.since)) {
    try {
      const gates = (JSON.parse(a.body) as { gates?: Array<{ name: string; status: string; outputTail?: string }> }).gates ?? [];
      for (const name of ["test", "acceptance"]) {
        const g = gates.find((x) => x.name === name && x.status !== "skipped");
        const c = g ? parseTestCounts(g.outputTail) : undefined;
        if (c) {
          tests = c;
          break;
        }
      }
      if (tests) break;
    } catch {
      /* unreadable artifact: try the next one */
    }
  }

  const stage = focus ? stageOf(focus) : undefined;
  return {
    ...(stage ? { stage } : {}),
    status,
    now: cleanNow(now),
    ...(total > 0 ? { progress: { done, total } } : {}),
    ...(tests ? { tests } : {}),
    agentsActive: agents,
    counts: { inScope: wos.length, active: running.length, waiting: waiting.length, awaitingMerge, blocked: blocked.length, delivered, finished },
    ...(focus ? { focusWoId: focus.id } : {}),
  };
}
