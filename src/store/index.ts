import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { ZodType } from "zod";
import {
  CountersSchema,
  EVENT_PAYLOADS,
  NewWorkOrderSchema,
  type Counters,
  type EventRecord,
  type EventType,
  type NewWorkOrder,
  type WoState,
  type WorkOrder,
} from "../schemas/index.ts";
import { decide, DEFAULT_LIMITS, type Decision, type Limits } from "../core/machine.ts";

/**
 * SQLite persistence (built-in `node:sqlite`, no native deps; emits an ExperimentalWarning on Node 22).
 *
 * - work_orders: one row per work order, counters as JSON, optimistic `version`.
 * - events: append-only log, per-work-order contiguous `seq`; SQL triggers RAISE on UPDATE/DELETE.
 * - artifacts: versioned JSON documents (spec / plan / receipt / ...), version monotonic per (woId, kind).
 * - attempts: best-of-N candidate bookkeeping (model, status, tokens, cost).
 * - leases: named, owner-held, expiring locks. Acquisition is atomic (BEGIN IMMEDIATE).
 *
 * `createWorkOrder` writes NO event: the log starts with the first real transition (`started`, seq 1).
 * All time comes from the injectable `now` option so expiry is testable without sleeping.
 */

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`not found: ${what}`);
    this.name = "NotFoundError";
  }
}
export class VersionConflict extends Error {
  constructor(
    public readonly woId: string,
    public readonly expected: number,
    public readonly actual: number,
  ) {
    super(`version conflict on ${woId}: expected ${expected}, actual ${actual}`);
    this.name = "VersionConflict";
  }
}
export class InvalidPayload extends Error {
  constructor(
    public readonly eventType: string,
    detail: string,
  ) {
    super(`invalid payload for event "${eventType}": ${detail}`);
    this.name = "InvalidPayload";
  }
}

export type Actor = EventRecord["actor"];

export interface StoreOptions {
  /** Injectable clock (default: real time). */
  now?: () => Date;
  /** busy_timeout in ms for contended writers (default 5000). */
  busyTimeoutMs?: number;
}

export interface TransitionOptions {
  actor?: Actor;
  /** Reject (VersionConflict) unless the work order is at exactly this version. */
  expectedVersion?: number;
  /** Budget limits passed to decide(). */
  limits?: Limits;
}

export interface TransitionResult {
  wo: WorkOrder;
  event: EventRecord;
  decision: Decision;
}

export interface ListWorkOrdersFilter {
  state?: WoState;
  repoId?: string;
}

export interface Artifact<T = unknown> {
  id: number;
  woId: string;
  kind: string;
  version: number;
  body: T;
  createdAt: string;
}

export const ATTEMPT_STATUSES = ["running", "passed", "failed", "error", "selected", "discarded"] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export interface Attempt {
  id: number;
  woId: string;
  taskId: string;
  candidateId: string;
  model: string;
  status: AttemptStatus;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  detail: unknown;
  startedAt: string;
  finishedAt: string | null;
}

export interface NewAttempt {
  woId: string;
  taskId: string;
  candidateId: string;
  model: string;
  status?: AttemptStatus;
  tokensIn?: number;
  tokensOut?: number;
  usd?: number;
  detail?: unknown;
}

export interface AttemptPatch {
  status?: AttemptStatus;
  tokensIn?: number;
  tokensOut?: number;
  usd?: number;
  detail?: unknown;
  /** Defaults to now when status moves out of "running" and this is not given. */
  finishedAt?: string | null;
}

export interface Lease {
  key: string;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
}

type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES work_orders(id),
  repo_id TEXT NOT NULL,
  title TEXT NOT NULL,
  intent TEXT NOT NULL,
  source TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'unknown',
  size TEXT,
  state TEXT NOT NULL,
  resume_state TEXT,
  escalation_reason TEXT,
  counters TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wo_state ON work_orders(state);
CREATE INDEX IF NOT EXISTS idx_wo_repo ON work_orders(repo_id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wo_id TEXT NOT NULL REFERENCES work_orders(id),
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  actor TEXT NOT NULL,
  payload TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE (wo_id, seq)
);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events is append-only: UPDATE forbidden'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events is append-only: DELETE forbidden'); END;

CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wo_id TEXT NOT NULL REFERENCES work_orders(id),
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (wo_id, kind, version)
);

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wo_id TEXT NOT NULL REFERENCES work_orders(id),
  task_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  detail TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_attempts_wo ON attempts(wo_id, task_id);

CREATE TABLE IF NOT EXISTS leases (
  key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
`;

const str = (v: unknown): string => String(v);
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => Number(v);

function newWorkOrderId(): string {
  return `wo_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function openStore(path: string | ":memory:", opts: StoreOptions = {}): Store {
  return new Store(path, opts);
}

export class Store {
  /** Raw handle. Exposed for tests/diagnostics only; normal code must go through the methods. */
  readonly raw: DatabaseSync;
  private readonly now: () => Date;
  private inTx = false;

  constructor(path: string, opts: StoreOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.raw = new DatabaseSync(path);
    this.raw.exec(`PRAGMA busy_timeout = ${Math.trunc(opts.busyTimeoutMs ?? 5000)}`);
    this.raw.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") this.raw.exec("PRAGMA journal_mode = WAL");
    this.raw.exec(SCHEMA);
  }

  close(): void {
    this.raw.close();
  }

  private ts(): string {
    return this.now().toISOString();
  }

  /** Run `fn` in a BEGIN IMMEDIATE transaction (write lock up front); rolls back on any throw. Re-entrant. */
  private tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.raw.exec("BEGIN IMMEDIATE");
    this.inTx = true;
    try {
      const out = fn();
      this.raw.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        /* already rolled back by sqlite */
      }
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  private get(sql: string, ...params: (string | number | null)[]): Row | undefined {
    return this.raw.prepare(sql).get(...params) as Row | undefined;
  }
  private all(sql: string, ...params: (string | number | null)[]): Row[] {
    return this.raw.prepare(sql).all(...params) as Row[];
  }
  private run(sql: string, ...params: (string | number | null)[]): { changes: number; lastInsertRowid: number } {
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  /* ---------------------------------------------------------------- */
  /* Work orders                                                       */
  /* ---------------------------------------------------------------- */

  createWorkOrder(input: NewWorkOrder): WorkOrder {
    const n = NewWorkOrderSchema.parse(input);
    const id = newWorkOrderId();
    const at = this.ts();
    const counters = CountersSchema.parse({});
    this.run(
      `INSERT INTO work_orders (id, parent_id, repo_id, title, intent, source, kind, size, state, resume_state, escalation_reason, counters, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'unknown', NULL, 'created', NULL, NULL, ?, 1, ?, ?)`,
      id,
      n.parentId,
      n.repoId,
      n.title,
      n.intent,
      JSON.stringify(n.source),
      JSON.stringify(counters),
      at,
      at,
    );
    return this.mustGetWorkOrder(id);
  }

  getWorkOrder(id: string): WorkOrder | undefined {
    const row = this.get("SELECT * FROM work_orders WHERE id = ?", id);
    return row ? this.toWorkOrder(row) : undefined;
  }

  private mustGetWorkOrder(id: string): WorkOrder {
    const wo = this.getWorkOrder(id);
    if (!wo) throw new NotFoundError(`work order ${id}`);
    return wo;
  }

  listWorkOrders(filter: ListWorkOrdersFilter = {}): WorkOrder[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.state) {
      where.push("state = ?");
      params.push(filter.state);
    }
    if (filter.repoId) {
      where.push("repo_id = ?");
      params.push(filter.repoId);
    }
    const sql = `SELECT * FROM work_orders ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY rowid`;
    return this.all(sql, ...params).map((r) => this.toWorkOrder(r));
  }

  private toWorkOrder(r: Row): WorkOrder {
    return {
      id: str(r.id),
      parentId: strOrNull(r.parent_id),
      repoId: str(r.repo_id),
      title: str(r.title),
      intent: str(r.intent),
      source: JSON.parse(str(r.source)),
      kind: str(r.kind) as WorkOrder["kind"],
      ...(r.size === null || r.size === undefined ? {} : { size: str(r.size) as NonNullable<WorkOrder["size"]> }),
      state: str(r.state) as WoState,
      resumeState: strOrNull(r.resume_state) as WoState | null,
      escalationReason: strOrNull(r.escalation_reason),
      counters: JSON.parse(str(r.counters)) as Counters,
      version: num(r.version),
      createdAt: str(r.created_at),
      updatedAt: str(r.updated_at),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Transitions + events                                              */
  /* ---------------------------------------------------------------- */

  /**
   * ONE transaction: read WO -> check version -> validate payload -> decide() -> update WO + append event.
   * Any failure (unknown WO, version mismatch, bad payload, illegal transition, SQL error) rolls everything back.
   */
  applyTransition(woId: string, type: EventType, payload: Record<string, unknown> = {}, opts: TransitionOptions = {}): TransitionResult {
    const schema = EVENT_PAYLOADS[type] as ZodType<Record<string, unknown>> | undefined;
    if (!schema) throw new InvalidPayload(String(type), "unknown event type");
    const actor = opts.actor ?? "system";
    if (actor !== "system" && actor !== "human" && actor !== "model") throw new InvalidPayload(type, `bad actor "${String(actor)}"`);

    return this.tx(() => {
      const wo = this.mustGetWorkOrder(woId);
      if (opts.expectedVersion !== undefined && opts.expectedVersion !== wo.version) {
        throw new VersionConflict(woId, opts.expectedVersion, wo.version);
      }
      // A resume clears the escalation reason below; keep it on the event so the resumed stage can read why it stopped.
      if (type === "resume" && wo.escalationReason && payload.escalationReason === undefined) {
        payload = { ...payload, escalationReason: wo.escalationReason, ...(wo.resumeState ? { escalatedFrom: wo.resumeState } : {}) };
      }
      const parsed = schema.safeParse(payload);
      if (!parsed.success) throw new InvalidPayload(type, parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));

      const decision = decide(wo, type, parsed.data, opts.limits ?? DEFAULT_LIMITS);

      const at = this.ts();
      const resumeState = decision.resumeState !== undefined ? decision.resumeState : wo.resumeState;
      // Reason is set on entering `escalated` and cleared on resume; otherwise left as-is (audit).
      const escalationReason = decision.to === "escalated" ? (decision.escalationReason ?? "unspecified") : type === "resume" || (type === "amend_requested" && wo.state === "escalated") ? null : wo.escalationReason;
      const kind = decision.kind ?? wo.kind;
      const size = decision.size ?? wo.size ?? null;
      const newVersion = wo.version + 1;

      const upd = this.run(
        `UPDATE work_orders SET state = ?, counters = ?, resume_state = ?, escalation_reason = ?, kind = ?, size = ?, version = ?, updated_at = ?
         WHERE id = ? AND version = ?`,
        decision.to,
        JSON.stringify(decision.counters),
        resumeState,
        escalationReason,
        kind,
        size,
        newVersion,
        at,
        woId,
        wo.version,
      );
      if (upd.changes !== 1) throw new VersionConflict(woId, wo.version, newVersion);

      const seqRow = this.get("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE wo_id = ?", woId);
      const seq = num(seqRow?.next);
      const ins = this.run(
        `INSERT INTO events (wo_id, seq, type, from_state, to_state, actor, payload, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        woId,
        seq,
        type,
        wo.state,
        decision.to,
        actor,
        JSON.stringify(parsed.data),
        at,
      );
      const event: EventRecord = {
        id: ins.lastInsertRowid,
        woId,
        seq,
        type,
        fromState: wo.state,
        toState: decision.to,
        actor,
        payload: parsed.data,
        at,
      };
      return { wo: this.mustGetWorkOrder(woId), event, decision };
    });
  }

  listEvents(woId: string, opts: { afterSeq?: number } = {}): EventRecord[] {
    return this.all("SELECT * FROM events WHERE wo_id = ? AND seq > ? ORDER BY seq", woId, opts.afterSeq ?? 0).map((r) => ({
      id: num(r.id),
      woId: str(r.wo_id),
      seq: num(r.seq),
      type: str(r.type),
      fromState: strOrNull(r.from_state) as WoState | null,
      toState: strOrNull(r.to_state) as WoState | null,
      actor: str(r.actor) as Actor,
      payload: JSON.parse(str(r.payload)) as Record<string, unknown>,
      at: str(r.at),
    }));
  }

  /* ---------------------------------------------------------------- */
  /* Artifacts                                                         */
  /* ---------------------------------------------------------------- */

  /** Store a new version (latest + 1, starting at 1) of an artifact. `opts.schema` validates (and normalises) the body first. */
  putArtifact<T = unknown>(woId: string, kind: string, body: T, opts: { schema?: ZodType<T, any, any> } = {}): Artifact<T> {
    const value: T = opts.schema ? opts.schema.parse(body) : body;
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError("artifact body is not JSON-serialisable");
    return this.tx(() => {
      this.mustGetWorkOrder(woId);
      const at = this.ts();
      const v = num(this.get("SELECT COALESCE(MAX(version), 0) + 1 AS next FROM artifacts WHERE wo_id = ? AND kind = ?", woId, kind)?.next);
      const ins = this.run("INSERT INTO artifacts (wo_id, kind, version, body, created_at) VALUES (?, ?, ?, ?, ?)", woId, kind, v, json, at);
      return { id: ins.lastInsertRowid, woId, kind, version: v, body: value, createdAt: at };
    });
  }

  /** Latest version, or a specific one. `opts.schema` validates the stored body on read. */
  getArtifact<T = unknown>(woId: string, kind: string, version?: number, opts: { schema?: ZodType<T, any, any> } = {}): Artifact<T> | undefined {
    const row =
      version === undefined
        ? this.get("SELECT * FROM artifacts WHERE wo_id = ? AND kind = ? ORDER BY version DESC LIMIT 1", woId, kind)
        : this.get("SELECT * FROM artifacts WHERE wo_id = ? AND kind = ? AND version = ?", woId, kind, version);
    if (!row) return undefined;
    return this.toArtifact<T>(row, opts.schema);
  }

  listArtifacts(woId: string, kind?: string): Artifact[] {
    const rows = kind === undefined
      ? this.all("SELECT * FROM artifacts WHERE wo_id = ? ORDER BY kind, version", woId)
      : this.all("SELECT * FROM artifacts WHERE wo_id = ? AND kind = ? ORDER BY version", woId, kind);
    return rows.map((r) => this.toArtifact(r));
  }

  private toArtifact<T>(r: Row, schema?: ZodType<T, any, any>): Artifact<T> {
    const raw = JSON.parse(str(r.body));
    return { id: num(r.id), woId: str(r.wo_id), kind: str(r.kind), version: num(r.version), body: (schema ? schema.parse(raw) : raw) as T, createdAt: str(r.created_at) };
  }

  /* ---------------------------------------------------------------- */
  /* Attempts (best-of-N candidates)                                   */
  /* ---------------------------------------------------------------- */

  recordAttempt(a: NewAttempt): Attempt {
    const status = a.status ?? "running";
    if (!ATTEMPT_STATUSES.includes(status)) throw new TypeError(`bad attempt status "${status}"`);
    const at = this.ts();
    const r = this.run(
      `INSERT INTO attempts (wo_id, task_id, candidate_id, model, status, tokens_in, tokens_out, usd, detail, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.woId,
      a.taskId,
      a.candidateId,
      a.model,
      status,
      a.tokensIn ?? 0,
      a.tokensOut ?? 0,
      a.usd ?? 0,
      a.detail === undefined ? null : JSON.stringify(a.detail),
      at,
      status === "running" ? null : at,
    );
    return this.mustGetAttempt(r.lastInsertRowid);
  }

  updateAttempt(id: number, patch: AttemptPatch): Attempt {
    return this.tx(() => {
      const cur = this.mustGetAttempt(id);
      const status = patch.status ?? cur.status;
      if (!ATTEMPT_STATUSES.includes(status)) throw new TypeError(`bad attempt status "${status}"`);
      let finishedAt = patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt;
      if (patch.finishedAt === undefined && status !== "running" && finishedAt === null) finishedAt = this.ts();
      this.run(
        "UPDATE attempts SET status = ?, tokens_in = ?, tokens_out = ?, usd = ?, detail = ?, finished_at = ? WHERE id = ?",
        status,
        patch.tokensIn ?? cur.tokensIn,
        patch.tokensOut ?? cur.tokensOut,
        patch.usd ?? cur.usd,
        (patch.detail !== undefined ? patch.detail : cur.detail) === undefined ? null : JSON.stringify(patch.detail !== undefined ? patch.detail : cur.detail),
        finishedAt,
        id,
      );
      return this.mustGetAttempt(id);
    });
  }

  getAttempt(id: number): Attempt | undefined {
    const row = this.get("SELECT * FROM attempts WHERE id = ?", id);
    return row ? this.toAttempt(row) : undefined;
  }

  private mustGetAttempt(id: number): Attempt {
    const a = this.getAttempt(id);
    if (!a) throw new NotFoundError(`attempt ${id}`);
    return a;
  }

  listAttempts(woId: string, filter: { taskId?: string } = {}): Attempt[] {
    const rows = filter.taskId === undefined
      ? this.all("SELECT * FROM attempts WHERE wo_id = ? ORDER BY id", woId)
      : this.all("SELECT * FROM attempts WHERE wo_id = ? AND task_id = ? ORDER BY id", woId, filter.taskId);
    return rows.map((r) => this.toAttempt(r));
  }

  private toAttempt(r: Row): Attempt {
    return {
      id: num(r.id),
      woId: str(r.wo_id),
      taskId: str(r.task_id),
      candidateId: str(r.candidate_id),
      model: str(r.model),
      status: str(r.status) as AttemptStatus,
      tokensIn: num(r.tokens_in),
      tokensOut: num(r.tokens_out),
      usd: num(r.usd),
      detail: r.detail === null || r.detail === undefined ? undefined : JSON.parse(str(r.detail)),
      startedAt: str(r.started_at),
      finishedAt: strOrNull(r.finished_at),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Leases                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * Atomically take lease `key` for `owner` for `ttlMs`. Succeeds if the lease is free, expired (takeover),
   * or already held by the same owner (extends it). Returns null if another owner holds an unexpired lease.
   */
  acquireLease(key: string, owner: string, ttlMs: number): Lease | null {
    if (!(ttlMs > 0)) throw new RangeError("ttlMs must be > 0");
    return this.tx(() => {
      const nowD = this.now();
      const cur = this.getLease(key);
      if (cur && cur.owner !== owner && Date.parse(cur.expiresAt) > nowD.getTime()) return null;
      const acquiredAt = cur && cur.owner === owner && Date.parse(cur.expiresAt) > nowD.getTime() ? cur.acquiredAt : nowD.toISOString();
      const expiresAt = new Date(nowD.getTime() + ttlMs).toISOString();
      this.run(
        `INSERT INTO leases (key, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET owner = excluded.owner, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`,
        key,
        owner,
        acquiredAt,
        expiresAt,
      );
      return { key, owner, acquiredAt, expiresAt };
    });
  }

  /** Extend a lease. Only the current owner, and only while it has not expired (an expired lease may already be contested). */
  renewLease(key: string, owner: string, ttlMs: number): Lease | null {
    if (!(ttlMs > 0)) throw new RangeError("ttlMs must be > 0");
    return this.tx(() => {
      const nowD = this.now();
      const cur = this.getLease(key);
      if (!cur || cur.owner !== owner || Date.parse(cur.expiresAt) <= nowD.getTime()) return null;
      const expiresAt = new Date(nowD.getTime() + ttlMs).toISOString();
      this.run("UPDATE leases SET expires_at = ? WHERE key = ? AND owner = ?", expiresAt, key, owner);
      return { ...cur, expiresAt };
    });
  }

  /** Release a lease. Only the owner can; returns whether a lease was removed. */
  releaseLease(key: string, owner: string): boolean {
    return this.run("DELETE FROM leases WHERE key = ? AND owner = ?", key, owner).changes === 1;
  }

  /** Raw lease row (may be expired). */
  getLease(key: string): Lease | undefined {
    const r = this.get("SELECT * FROM leases WHERE key = ?", key);
    return r ? { key: str(r.key), owner: str(r.owner), acquiredAt: str(r.acquired_at), expiresAt: str(r.expires_at) } : undefined;
  }
}
