import fs from "node:fs";
import path from "node:path";
import type { Payload, UsageModel } from "./payload.ts";

/**
 * Durable reporting state, kept under <dataDir>/floor/ (never in the repo):
 *   state.json   run identity, human-intervention total + the event cursor behind it, done bookkeeping (atomic rewrite)
 *   usage.jsonl  append-only ledger: one line per model call / worker run, written by whichever process made the call
 *   lock.json    single-sender election between processes
 *   floor.log    local log of every send result (never contains the token)
 * Erasable TypeScript only: this file runs inside the reporter worker thread.
 */

export const floorDir = (dataDir: string): string => path.join(dataDir, "floor");
export const statePath = (dataDir: string): string => path.join(floorDir(dataDir), "state.json");
export const ledgerPath = (dataDir: string): string => path.join(floorDir(dataDir), "usage.jsonl");
export const lockPath = (dataDir: string): string => path.join(floorDir(dataDir), "lock.json");
export const logPath = (dataDir: string): string => path.join(floorDir(dataDir), "floor.log");

export interface FloorState {
  v: 1;
  runId: string;
  /** ISO time the run's reporting began: usage, work orders and human events before it are not ours to report. */
  startedAt: string;
  /** Highest events.id already looked at (human interventions are counted from here on). */
  eventCursor: number;
  humanInterventions: number;
  /** Set (with the payload) before a done is attempted; every other message type stops at once. */
  donePending?: { payload: Payload; at: string };
  doneSent?: { at: string };
}

export function loadState(dataDir: string): FloorState | undefined {
  // On Windows a reader can hit the instant another process swaps the file in: retry briefly before giving up.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const s = JSON.parse(fs.readFileSync(statePath(dataDir), "utf8")) as FloorState;
      return s && s.v === 1 && typeof s.runId === "string" ? s : undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return undefined;
}

export function saveState(dataDir: string, s: FloorState): void {
  fs.mkdirSync(floorDir(dataDir), { recursive: true });
  const tmp = `${statePath(dataDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, statePath(dataDir));
      return;
    } catch (e) {
      // Windows: EPERM/EBUSY while another process has the target open for a moment
      if (attempt >= 5) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function clearFloorState(dataDir: string): void {
  fs.rmSync(floorDir(dataDir), { recursive: true, force: true });
}

/* ------------------------------------------------------------------ */
/* Usage ledger                                                        */
/* ------------------------------------------------------------------ */

export interface LedgerLine {
  /** ISO time of the call. */
  t: string;
  model: string;
  /** Real model calls this line stands for (worker turns, JSON attempts). */
  calls: number;
  in: number;
  out: number;
  cache?: number;
  /** Only when the provider/pricing gave a real number (> 0). */
  usd?: number;
}

/** Append one line. A single small write is atomic enough across processes; failure never reaches the caller. */
export function appendUsage(dataDir: string, line: Omit<LedgerLine, "t"> & { t?: string }): void {
  try {
    const calls = Number.isFinite(line.calls) && line.calls > 0 ? Math.trunc(line.calls) : 0;
    const inp = Math.max(0, Math.trunc(Number(line.in) || 0));
    const out = Math.max(0, Math.trunc(Number(line.out) || 0));
    if (calls === 0 && inp === 0 && out === 0) return;
    const rec: LedgerLine = { t: line.t ?? new Date().toISOString(), model: String(line.model), calls, in: inp, out };
    const cache = Math.max(0, Math.trunc(Number(line.cache) || 0));
    if (cache) rec.cache = cache;
    if (typeof line.usd === "number" && Number.isFinite(line.usd) && line.usd > 0) rec.usd = line.usd;
    fs.mkdirSync(floorDir(dataDir), { recursive: true });
    fs.appendFileSync(ledgerPath(dataDir), `${JSON.stringify(rec)}\n`);
  } catch {
    /* reporting never breaks the factory */
  }
}

/** Incremental reader: running totals since `since`, picking up only the bytes appended since the last call. */
export class UsageTotals {
  private offset = 0;
  private carry = "";
  private calls = 0;
  private readonly models = new Map<string, { in: number; out: number; cache: number; usd: number }>();

  private readonly file: string;
  private readonly since: string;

  constructor(file: string, since: string) {
    this.file = file;
    this.since = since;
  }

  refresh(): void {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.file, "r");
      const size = fs.fstatSync(fd).size;
      if (size < this.offset) {
        // ledger was cleared underneath us: start over
        this.offset = 0;
        this.carry = "";
        this.calls = 0;
        this.models.clear();
      }
      if (size === this.offset) return;
      const buf = Buffer.alloc(size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = size;
      const text = this.carry + buf.toString("utf8");
      const lastNl = text.lastIndexOf("\n");
      this.carry = lastNl < 0 ? text : text.slice(lastNl + 1);
      for (const l of (lastNl < 0 ? "" : text.slice(0, lastNl)).split("\n")) {
        if (!l.trim()) continue;
        try {
          const r = JSON.parse(l) as LedgerLine;
          if (typeof r.t !== "string" || r.t < this.since || typeof r.model !== "string") continue;
          this.calls += r.calls || 0;
          const m = this.models.get(r.model) ?? { in: 0, out: 0, cache: 0, usd: 0 };
          m.in += r.in || 0;
          m.out += r.out || 0;
          m.cache += r.cache || 0;
          m.usd += r.usd || 0;
          this.models.set(r.model, m);
        } catch {
          /* torn or foreign line: skip */
        }
      }
    } catch {
      /* no ledger yet */
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  snapshot(): { llm_calls: number; by_model: UsageModel[] } {
    this.refresh();
    const by_model: UsageModel[] = [...this.models.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([model, m]) => ({ model, input_tokens: m.in, output_tokens: m.out, ...(m.cache ? { cache_read_tokens: m.cache } : {}), ...(m.usd > 0 ? { cost_usd: m.usd } : {}) }));
    return { llm_calls: this.calls, by_model };
  }
}

/* ------------------------------------------------------------------ */
/* Sender election                                                     */
/* ------------------------------------------------------------------ */

const LOCK_STALE_MS = 30_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when this owner now holds (or already held) the lock. A lock is stale after 30 s without refresh or when its process is gone. */
export function acquireLock(dataDir: string, owner: string, nowMs: number = Date.now()): boolean {
  try {
    fs.mkdirSync(floorDir(dataDir), { recursive: true });
    let cur: { owner: string; pid: number; t: number } | undefined;
    try {
      cur = JSON.parse(fs.readFileSync(lockPath(dataDir), "utf8"));
    } catch {
      cur = undefined;
    }
    if (cur && cur.owner !== owner && nowMs - cur.t < LOCK_STALE_MS && alive(cur.pid)) return false;
    fs.writeFileSync(lockPath(dataDir), JSON.stringify({ owner, pid: process.pid, t: nowMs }));
    const back = JSON.parse(fs.readFileSync(lockPath(dataDir), "utf8")) as { owner: string };
    return back.owner === owner;
  } catch {
    return false;
  }
}

export function releaseLock(dataDir: string, owner: string): void {
  try {
    const cur = JSON.parse(fs.readFileSync(lockPath(dataDir), "utf8")) as { owner: string };
    if (cur.owner === owner) fs.rmSync(lockPath(dataDir), { force: true });
  } catch {
    /* nothing to release */
  }
}
