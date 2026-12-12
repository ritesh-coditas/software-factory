import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact.ts";
import { MAX_BODY_BYTES, mergePayloads, sanitize, type MsgType, type Payload } from "./payload.ts";

/**
 * The only code that talks to the Factory Floor server. Guarantees:
 *  - never throws and never blocks the caller (submit() returns at once; sending is a serial background loop);
 *  - 5 s timeout per request, every error caught;
 *  - at most `maxPerMin` requests in any rolling minute; when held back, queued messages are merged into one;
 *  - 400/401 are logged locally (status + the server's `problems`, never the token);
 *  - `done` is retried until 202.
 * Erasable TypeScript only (runs in the reporter worker thread).
 */

export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; headers: { get(n: string): string | null }; text(): Promise<string> }>;

export interface SenderOptions {
  url: string;
  token: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
  maxPerMin?: number;
  now?: () => number;
  /** Local log sink (file). Lines never contain the token. */
  logFile?: string;
  /** Called right before each send: return false to drop the message (e.g. a done was already sent). */
  allow?: (type: MsgType) => boolean;
}

export interface PostResult {
  status: number; // 0 = network error / timeout
  problems?: string[];
  retryAfterMs?: number;
  error?: string;
}

const WINDOW_MS = 60_000;
const MAX_TRIES = 5;

export function endpoint(base: string): string {
  return `${base.trim().replace(/\/+$/, "")}/v1/events`;
}

export class Sender {
  private readonly o: Required<Pick<SenderOptions, "url" | "token" | "timeoutMs" | "maxPerMin">> & SenderOptions;
  private readonly fetchFn: FetchFn;
  private queue: Array<{ p: Payload; tries: number }> = [];
  private busy = false;
  private stopped = false;
  private sent: number[] = [];
  private backoffUntil = 0;
  private wake?: () => void;
  private lastAuthLog = 0;
  private idleWaiters: Array<() => void> = [];
  readonly stats = { ok: 0, rejected400: 0, unauthorized401: 0, tooMany429: 0, failed: 0, dropped: 0, merged: 0 };

  constructor(o: SenderOptions) {
    this.o = { timeoutMs: 5000, maxPerMin: 20, ...o };
    this.fetchFn = o.fetchFn ?? ((url, init) => fetch(url, init) as ReturnType<FetchFn>);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  log(line: string): void {
    try {
      let text = `${new Date(this.now()).toISOString()} ${line}`;
      text = redactSecrets(text.split(this.o.token).join("***"));
      if (this.o.logFile) {
        fs.mkdirSync(path.dirname(this.o.logFile), { recursive: true });
        try {
          if (fs.statSync(this.o.logFile).size > 1_000_000) fs.renameSync(this.o.logFile, `${this.o.logFile}.1`);
        } catch {
          /* no log yet */
        }
        fs.appendFileSync(this.o.logFile, `${text}\n`);
      }
    } catch {
      /* logging must never break reporting */
    }
  }

  /** Queue a message; returns immediately. */
  submit(p: Payload): void {
    if (this.stopped) return;
    try {
      this.queue.push({ p, tries: 0 });
      if (!this.busy) void this.drain();
    } catch (e) {
      this.log(`submit failed: ${String(e)}`);
    }
  }

  /** Resolves when nothing is queued or in flight (tests, shutdown). */
  idle(): Promise<void> {
    if (!this.busy && this.queue.length === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  stop(): void {
    this.stopped = true;
    this.queue = [];
    this.wake?.();
  }

  private waitMs(): number {
    const t = this.now();
    this.sent = this.sent.filter((s) => t - s < WINDOW_MS);
    const rate = this.sent.length >= this.o.maxPerMin ? this.sent[0]! + WINDOW_MS - t + 25 : 0;
    return Math.max(rate, this.backoffUntil - t, 0);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const h = setTimeout(done, ms);
      const self = this;
      function done() {
        clearTimeout(h);
        self.wake = undefined;
        resolve();
      }
      this.wake = done;
    });
  }

  private async drain(): Promise<void> {
    this.busy = true;
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const wait = this.waitMs();
        if (wait > 0) {
          // Held back: collapse everything queued into one message so nothing stale is sent late.
          if (this.queue.length > 1) {
            this.stats.merged += this.queue.length - 1;
            const tries = Math.max(...this.queue.map((q) => q.tries));
            this.queue = [{ p: mergePayloads(this.queue.map((q) => q.p)), tries }];
          }
          await this.sleep(wait);
          continue;
        }
        const item = this.queue.shift()!;
        if (this.o.allow && !this.o.allow(item.p.type)) {
          this.stats.dropped++;
          continue;
        }
        item.tries++;
        const r = await this.post(item.p);
        if (r.status === 202) {
          this.stats.ok++;
        } else if (r.status === 400) {
          this.stats.rejected400++; // the same payload would fail again: do not retry
        } else if (r.status === 401) {
          this.stats.unauthorized401++;
        } else {
          if (r.status === 429) {
            this.stats.tooMany429++;
            this.backoffUntil = this.now() + (r.retryAfterMs ?? 15_000);
          } else {
            this.stats.failed++;
            this.backoffUntil = this.now() + Math.min(30_000, 2000 * item.tries);
          }
          // Retry (merged with anything newer) unless a fresher heartbeat will replace it anyway or we tried enough.
          if (item.p.type !== "heartbeat" && item.tries < MAX_TRIES) this.queue.unshift(item);
          else this.stats.dropped++;
        }
      }
    } catch (e) {
      this.log(`drain error (continuing): ${String(e)}`);
    } finally {
      this.busy = false;
      if (this.queue.length === 0) {
        const w = this.idleWaiters;
        this.idleWaiters = [];
        for (const r of w) r();
      } else if (!this.stopped) {
        void this.drain();
      }
    }
  }

  /** One HTTP request. Never throws. */
  async post(input: Payload): Promise<PostResult> {
    const { payload, fixes } = sanitize(input);
    if (fixes.length) this.log(`payload ${payload.type} repaired before sending: ${fixes.join("; ")}`);
    let body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      const { usage: _usage, ...rest } = payload;
      body = JSON.stringify(rest);
      this.log(`payload ${payload.type} over 32 KB: usage left out`);
    }
    this.sent.push(this.now());
    try {
      const res = await this.fetchFn(endpoint(this.o.url), {
        method: "POST",
        headers: { Authorization: `Bearer ${this.o.token}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.o.timeoutMs),
      });
      let problems: string[] | undefined;
      if (res.status !== 202) {
        try {
          const j = JSON.parse((await res.text()).slice(0, 4000)) as { problems?: unknown };
          if (Array.isArray(j.problems)) problems = j.problems.map((x) => String(x).slice(0, 300)).slice(0, 20);
        } catch {
          /* body was not JSON */
        }
      }
      const ra = Number(res.headers.get("retry-after"));
      const result: PostResult = { status: res.status, ...(problems ? { problems } : {}), ...(Number.isFinite(ra) && ra > 0 ? { retryAfterMs: Math.min(ra * 1000, 60_000) } : {}) };
      this.logResult(payload, result);
      return result;
    } catch (e) {
      const error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      const result: PostResult = { status: 0, error: error.slice(0, 200) };
      this.logResult(payload, result);
      return result;
    }
  }

  private logResult(p: Payload, r: PostResult): void {
    // The last heartbeat's time and result, overwritten each time (not a log line per minute): `intent floor status`.
    if (p.type === "heartbeat" && this.o.logFile) {
      try {
        const f = path.join(path.dirname(this.o.logFile), "last-heartbeat.json");
        fs.writeFileSync(f, JSON.stringify({ at: new Date(this.now()).toISOString(), status: r.status, ...(r.error ? { error: r.error } : {}) }));
      } catch {
        /* reporting never fails the factory */
      }
    }
    if (r.status === 202) return; // successes are not logged: that would be 1 line per heartbeat
    if (r.status === 401) {
      const t = this.now();
      if (t - this.lastAuthLog < 60_000) return;
      this.lastAuthLog = t;
      this.log(`401 unauthorized for ${p.type}: FACTORY_TOKEN is missing or wrong`);
      return;
    }
    this.log(`${r.status || "ERR"} for ${p.type}${r.problems ? ` problems=${JSON.stringify(r.problems)}` : ""}${r.error ? ` ${r.error}` : ""}${r.status === 400 ? ` payload=${JSON.stringify(p).slice(0, 600)}` : ""}`);
  }

  /**
   * The compulsory final message. Retries (network, 5xx, 429, rate window) until 202 or `maxMs` runs out. After a 400 it
   * falls back to the minimal valid `done` so a bad optional field can not stop the finish. Returns whether 202 arrived.
   */
  async sendDone(full: Payload, maxMs = 10 * 60_000): Promise<boolean> {
    const minimal: Payload = { type: "done", status: "done", ...(full.message ? { message: full.message } : {}) };
    const deadline = this.now() + maxMs;
    let candidate = full;
    let attempt = 0;
    let rejected = 0;
    while (this.now() < deadline) {
      const wait = this.waitMs();
      if (wait > 0) {
        await this.sleep(Math.min(wait, 5000));
        continue;
      }
      const r = await this.post(candidate);
      attempt++;
      if (r.status === 202) {
        this.stats.ok++;
        return true;
      }
      if (r.status === 400) {
        this.stats.rejected400++;
        if (candidate === full) candidate = minimal;
        else if (++rejected >= 3) return false; // even the minimal message is refused: nothing a retry can fix
        continue;
      }
      if (r.status === 401) {
        this.stats.unauthorized401++;
        return false; // wrong token: retrying is pointless; the caller keeps done pending so it can be re-sent
      }
      this.backoffUntil = this.now() + (r.status === 429 ? (r.retryAfterMs ?? 15_000) : Math.min(30_000, 2000 * attempt));
    }
    return false;
  }
}
