import fs from "node:fs";
import path from "node:path";
import type { PipelineDeps } from "../pipeline/types.ts";
import { redactSecrets } from "../pipeline/receipt.ts";

/**
 * The factory's activity log: ONE ordered stream of everything that happens (state transitions, attempts/model calls,
 * artifacts, runner decisions, human actions, free-form log lines). Kept in a ring buffer for the dashboard and appended
 * to a JSONL file so it survives restarts. Every string is redacted and clipped before it is stored: the log never holds
 * a key, whatever a stage printed.
 */

export const LEVELS = ["debug", "info", "warn", "error"] as const;
export type Level = (typeof LEVELS)[number];
export const SOURCES = ["event", "attempt", "artifact", "log", "run", "action", "runner", "worker"] as const;
export type Source = (typeof SOURCES)[number];

export interface ActivityEntry {
  seq: number;
  ts: string;
  level: Level;
  source: Source;
  woId?: string;
  msg: string;
  data?: Record<string, unknown>;
}

export interface NewEntry {
  level?: Level;
  source: Source;
  woId?: string;
  msg: string;
  data?: Record<string, unknown>;
}

export interface LogQuery {
  after?: number;
  limit?: number;
  wo?: string;
  level?: Level;
  source?: Source;
  q?: string;
}

const MAX_MSG = 2000;
const MAX_DATA_STR = 1500;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

function deepClean(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return redactSecrets(v.length > MAX_DATA_STR ? `${v.slice(0, MAX_DATA_STR)}...(clipped)` : v);
  if (depth > 6) return "(nested)";
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => deepClean(x, depth + 1));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 50)) o[k] = deepClean(x, depth + 1);
    return o;
  }
  return v;
}

const levelIdx = (l: Level) => LEVELS.indexOf(l);

export class ActivityLog {
  private buf: ActivityEntry[] = [];
  private seq = 0;
  private subs = new Set<(e: ActivityEntry) => void>();
  private readonly capacity: number;
  private readonly now: () => Date;
  private fileBroken = false;

  constructor(private readonly opts: { file?: string; capacity?: number; now?: () => Date } = {}) {
    this.capacity = opts.capacity ?? 5000;
    this.now = opts.now ?? (() => new Date());
    if (opts.file) this.load(opts.file);
  }

  private load(file: string): void {
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_FILE_BYTES) {
        // Never overwrite or delete history: move it to logs/archive/ under a unique, timestamped name.
        const dir = path.join(path.dirname(file), "archive");
        fs.mkdirSync(dir, { recursive: true });
        const stamp = this.now().toISOString().replace(/[:.]/g, "-");
        const base = path.basename(file, path.extname(file));
        let target = path.join(dir, `${base}-${stamp}${path.extname(file)}`);
        for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${base}-${stamp}-${i}${path.extname(file)}`);
        fs.renameSync(file, target);
      }
    } catch {
      /* no file yet */
    }
    try {
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-this.capacity);
      for (const l of lines) {
        try {
          const e = JSON.parse(l) as ActivityEntry;
          if (typeof e.seq === "number" && typeof e.msg === "string") {
            this.buf.push(e);
            this.seq = Math.max(this.seq, e.seq);
          }
        } catch {
          /* torn line */
        }
      }
    } catch {
      /* no file yet */
    }
  }

  get last(): number {
    return this.seq;
  }

  append(n: NewEntry): ActivityEntry {
    const e: ActivityEntry = {
      seq: ++this.seq,
      ts: this.now().toISOString(),
      level: n.level ?? "info",
      source: n.source,
      ...(n.woId ? { woId: n.woId } : {}),
      msg: redactSecrets(n.msg.length > MAX_MSG ? `${n.msg.slice(0, MAX_MSG)}...(clipped)` : n.msg),
      ...(n.data ? { data: deepClean(n.data) as Record<string, unknown> } : {}),
    };
    this.buf.push(e);
    if (this.buf.length > this.capacity) this.buf.splice(0, this.buf.length - this.capacity);
    if (this.opts.file && !this.fileBroken) {
      try {
        fs.mkdirSync(path.dirname(this.opts.file), { recursive: true });
        fs.appendFileSync(this.opts.file, `${JSON.stringify(e)}\n`);
      } catch {
        this.fileBroken = true; // keep serving from memory; never let logging break a run
      }
    }
    for (const s of this.subs) {
      try {
        s(e);
      } catch {
        /* a bad subscriber must not affect others */
      }
    }
    return e;
  }

  query(q: LogQuery = {}): { entries: ActivityEntry[]; last: number } {
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? 200), 1), 1000);
    const min = q.level ? levelIdx(q.level) : 0;
    const needle = q.q?.toLowerCase();
    const ok = (e: ActivityEntry) => e.seq > (q.after ?? 0) && levelIdx(e.level) >= min && (!q.wo || e.woId === q.wo) && (!q.source || e.source === q.source) && (!needle || e.msg.toLowerCase().includes(needle) || (e.woId ?? "").includes(needle));
    const out: ActivityEntry[] = [];
    if (q.after !== undefined) {
      for (const e of this.buf) {
        if (ok(e)) out.push(e);
        if (out.length >= limit) break;
      }
    } else {
      for (let i = this.buf.length - 1; i >= 0 && out.length < limit; i--) if (ok(this.buf[i]!)) out.push(this.buf[i]!);
      out.reverse();
    }
    return { entries: out, last: this.seq };
  }

  subscribe(fn: (e: ActivityEntry) => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }
}

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}...` : t);
const oneLine = (t: string) => t.split("\n").join(" ").trim();

/** One worker-transcript JSONL line -> a compact log entry (or null for noise such as the system prompt and tool results echoed back). */
export function summarizeTranscriptLine(line: string): { level: Level; msg: string } | null {
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (j?.type === "message_end" && j.message?.role === "assistant" && Array.isArray(j.message.content)) {
    const parts: string[] = [];
    let level: Level = "info";
    for (const c of j.message.content) {
      if (c?.type === "thinking" && typeof c.thinking === "string") {
        parts.push(`thinking: ${clip(oneLine(c.thinking), 240)}`);
        level = "debug";
      } else if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) {
        parts.push(`says: ${clip(oneLine(c.text), 300)}`);
        level = "info";
      } else if (c?.type === "toolCall") {
        parts.push(`calls ${String(c.name)}(${clip(oneLine(JSON.stringify(c.arguments ?? {})), 240)})`);
        level = "info";
      }
    }
    if (j.message.stopReason === "error" || j.message.errorMessage) {
      parts.push(`model error: ${clip(oneLine(String(j.message.errorMessage ?? "unknown")), 200)}`);
      level = "warn";
    }
    return parts.length ? { level, msg: parts.join(" | ") } : null;
  }
  if (j?.type === "tool_execution_end") {
    const text = Array.isArray(j.result?.content) ? j.result.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join(" ") : "";
    return { level: j.isError ? "warn" : "debug", msg: `${String(j.toolName)} ${j.isError ? "FAILED" : "ok"} (${j.durationMs ?? "?"}ms): ${clip(oneLine(text), 240)}` };
  }
  return null;
}

/**
 * Poll the store and log every change since the last tick, whichever process made it (a CLI run in another terminal shows
 * up here too). The first tick only records the baseline: history before the watcher started is not replayed.
 */
export function watchStore(deps: PipelineDeps, log: ActivityLog, intervalMs = 1000): { stop(): void; tick(): void } {
  const { store } = deps;
  const lastEventSeq = new Map<string, number>();
  const attempts = new Map<number, string>();
  const artifacts = new Map<string, number>();
  const leases = new Map<string, string | null>();
  const known = new Set<string>();
  let primed = false;
  const tOffsets = new Map<string, number>();

  const tailTranscripts = () => {
    const root = deps.paths.transcriptsDir;
    let woDirs: string[];
    try {
      woDirs = fs.readdirSync(root);
    } catch {
      return;
    }
    for (const woId of woDirs) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(root, woId), { withFileTypes: true, recursive: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
        const full = path.join(e.parentPath, e.name);
        try {
          const size = fs.statSync(full).size;
          const seen = tOffsets.get(full);
          if (seen === undefined && !primed) {
            tOffsets.set(full, size); // existed before the watcher started: do not replay
            continue;
          }
          const from = seen ?? 0;
          if (size <= from) continue;
          const fd = fs.openSync(full, "r");
          let text: string;
          try {
            const buf = Buffer.alloc(Math.min(size - from, 2 * 1024 * 1024));
            fs.readSync(fd, buf, 0, buf.length, from);
            text = buf.toString("utf8");
          } finally {
            fs.closeSync(fd);
          }
          const cut = text.lastIndexOf("\n");
          if (cut < 0) continue; // partial line; wait for the rest
          tOffsets.set(full, from + Buffer.byteLength(text.slice(0, cut + 1)));
          const label = path.relative(path.join(root, woId), full).split(path.sep).join("/").replace(/\.jsonl$/, "");
          let n = 0;
          for (const l of text.slice(0, cut).split("\n")) {
            if (!l) continue;
            const sm = summarizeTranscriptLine(l);
            if (sm && n++ < 200) log.append({ level: sm.level, source: "worker", woId, msg: `${label} ${sm.msg}`, data: { transcript: `${label}.jsonl` } });
          }
        } catch {
          /* file vanished or unreadable; try again next tick */
        }
      }
    }
  };

  const tick = () => {
    try {
      for (const wo of store.listWorkOrders()) {
        const isNew = !known.has(wo.id);
        known.add(wo.id);
        if (isNew && primed) log.append({ source: "event", woId: wo.id, msg: `work order created: ${wo.title}`, data: { repo: wo.repoId, kind: wo.kind, state: wo.state } });

        const after = lastEventSeq.get(wo.id) ?? 0;
        for (const ev of store.listEvents(wo.id, { afterSeq: after })) {
          lastEventSeq.set(wo.id, ev.seq);
          if (!primed) continue;
          const bad = ev.type === "escalate" || ev.type === "cancel" || ev.type.endsWith("_rejected");
          const reason = typeof ev.payload.reason === "string" ? `: ${ev.payload.reason}` : typeof ev.payload.feedback === "string" ? `: ${ev.payload.feedback}` : "";
          log.append({ level: ev.type === "escalate" ? "error" : bad ? "warn" : "info", source: "event", woId: wo.id, msg: `${ev.fromState ?? "-"} -> ${ev.toState ?? "-"}  (${ev.type}, by ${ev.actor})${reason}`, data: { type: ev.type, seq: ev.seq, payload: ev.payload } });
        }

        for (const a of store.listAttempts(wo.id)) {
          const prev = attempts.get(a.id);
          if (prev === a.status) continue;
          attempts.set(a.id, a.status);
          if (!primed) continue;
          const tok = a.tokensIn + a.tokensOut > 0 ? `  tokens ${a.tokensIn}/${a.tokensOut}` : "";
          log.append({
            level: a.status === "failed" || a.status === "error" ? "warn" : "info",
            source: "attempt",
            woId: wo.id,
            msg: `${a.taskId}/${a.candidateId} ${a.model}: ${prev === undefined && a.status === "running" ? "started" : a.status}${tok}`,
            data: { attemptId: a.id, taskId: a.taskId, candidateId: a.candidateId, model: a.model, status: a.status, tokensIn: a.tokensIn, tokensOut: a.tokensOut, usd: a.usd, detail: a.detail },
          });
        }

        for (const art of store.listArtifacts(wo.id)) {
          const k = `${wo.id}/${art.kind}`;
          if ((artifacts.get(k) ?? 0) >= art.version) continue;
          artifacts.set(k, art.version);
          if (primed) log.append({ level: "debug", source: "artifact", woId: wo.id, msg: `artifact ${art.kind} v${art.version} stored` });
        }

        const l = store.getLease(`wo:${wo.id}`);
        const holder = l && Date.parse(l.expiresAt) > deps.now().getTime() ? l.owner : null;
        if (primed && (leases.get(wo.id) ?? null) !== holder) log.append({ level: "debug", source: "runner", woId: wo.id, msg: holder ? `lease taken by ${holder}` : "lease released" });
        leases.set(wo.id, holder);
      }
      tailTranscripts();
    } catch (e) {
      log.append({ level: "warn", source: "runner", msg: `store watcher: ${e instanceof Error ? e.message : String(e)}` });
    }
    primed = true;
  };

  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick };
}
