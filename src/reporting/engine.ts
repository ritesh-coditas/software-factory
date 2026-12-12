import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { collect, emptyCollected, maxEventId, newEvents, openReadOnly, type Collected } from "./collect.ts";
import { cleanNow, cleanUrl, STAGES, type MsgType, type Payload } from "./payload.ts";
import { Sender, type FetchFn } from "./sender.ts";
import { acquireLock, ledgerPath, loadState, logPath, releaseLock, saveState, UsageTotals, type FloorState } from "./state.ts";

/**
 * The reporting brain. Runs inside a worker thread (see thread.ts) so a long synchronous gate run in the factory's main
 * thread can never delay the heartbeat. It
 *  - polls the factory database (read-only) every few seconds and sends `stage_change` the moment stage/status moves,
 *  - sends `heartbeat` every 60 s no matter what,
 *  - counts human interventions from events recorded with actor "human" (persisted cursor: no double counting),
 *  - sends `artifact` when a delivery branch is produced,
 *  - never sends again once `done` has been accepted.
 * Erasable TypeScript only.
 */

export interface EngineOptions {
  dataDir: string;
  url: string;
  token: string;
  /** Default <dataDir>/factory.db */
  dbPath?: string;
  heartbeatMs?: number;
  pollMs?: number;
  /** How often a reporter that found the lock taken retries it (default 10 s). */
  standbyMs?: number;
  maxPerMin?: number;
  timeoutMs?: number;
  fetchFn?: FetchFn;
  hideTitles?: boolean;
  /** Plain URLs shown on the tile (FACTORY_REPO_URL / FACTORY_DEPLOY_URL). */
  repoUrl?: string;
  deployUrl?: string;
  now?: () => number;
}

const HUMAN_PHRASE: Record<string, string> = {
  spec_approved: "approved a spec",
  spec_rejected: "sent a spec back with feedback",
  decomposition_approved: "approved a work split",
  decomposition_rejected: "rejected a work split",
  merged: "confirmed a merge",
  merge_rejected: "rejected a merge with feedback",
  resume: "resumed an escalated work order",
  cancel: "cancelled a work order",
  amend_requested: "added a follow-up amendment",
};

export class FloorEngine {
  readonly sender: Sender;
  private readonly o: EngineOptions;
  private readonly owner = randomUUID();
  private state?: FloorState;
  private usage?: UsageTotals;
  private db?: DatabaseSync;
  private owning = false;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private lockTimer?: ReturnType<typeof setInterval>;
  private standbyTimer?: ReturnType<typeof setInterval>;
  private notifyTimer?: ReturnType<typeof setTimeout>;
  private polling = false;
  private lastKey = "";
  private last?: Collected;
  private doneRunning = false;

  constructor(o: EngineOptions) {
    this.o = o;
    this.sender = new Sender({
      url: o.url,
      token: o.token,
      ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}),
      ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      ...(o.maxPerMin ? { maxPerMin: o.maxPerMin } : {}),
      ...(o.now ? { now: o.now } : {}),
      logFile: logPath(o.dataDir),
      // Once a done is pending or accepted nothing else may go out: a later "working" would clear our finish time.
      allow: (type: MsgType) => {
        const s = loadState(o.dataDir);
        return type === "done" || !(s?.donePending || s?.doneSent);
      },
    });
  }

  private nowMs(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Returns false when another process already owns reporting for this data dir (this one then stays passive). */
  start(): boolean {
    this.owning = acquireLock(this.o.dataDir, this.owner, this.nowMs());
    if (!this.owning) {
      // Stand by: when the owning process exits (it releases the lock) or dies (the lock goes stale), take over. Without
      // this, a dashboard started while a CLI run held the lock never reported, even after that run had ended.
      this.standbyTimer = setInterval(() => {
        if (!acquireLock(this.o.dataDir, this.owner, this.nowMs())) return;
        clearInterval(this.standbyTimer);
        this.standbyTimer = undefined;
        this.owning = true;
        this.sender.log("reporter lock was free: taking over reporting");
        this.begin();
      }, this.o.standbyMs ?? 10_000);
      (this.standbyTimer as { unref?: () => void }).unref?.();
      return false;
    }
    this.begin();
    return true;
  }

  private begin(): void {
    this.db = openReadOnly(this.o.dbPath ?? path.join(this.o.dataDir, "factory.db"));
    this.state = loadState(this.o.dataDir) ?? this.initState();
    this.usage = new UsageTotals(ledgerPath(this.o.dataDir), this.state.startedAt);
    this.sender.log(`reporter started (run ${this.state.runId}, ${this.state.humanInterventions} human intervention(s) so far)`);

    this.pollOnce(true);
    this.pollTimer = setInterval(() => this.pollOnce(false), this.o.pollMs ?? 5000);
    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.o.heartbeatMs ?? 60_000);
    this.lockTimer = setInterval(() => {
      if (!acquireLock(this.o.dataDir, this.owner, this.nowMs())) this.sender.log("lost the reporter lock to another process; still sending (it will stop being refreshed)");
    }, 10_000);
    for (const t of [this.pollTimer, this.heartbeatTimer, this.lockTimer]) (t as { unref?: () => void }).unref?.();
  }

  async stop(): Promise<void> {
    for (const t of [this.pollTimer, this.heartbeatTimer, this.lockTimer, this.notifyTimer, this.standbyTimer]) if (t) clearTimeout(t as ReturnType<typeof setTimeout>);
    this.pollTimer = this.heartbeatTimer = this.lockTimer = this.notifyTimer = this.standbyTimer = undefined;
    try {
      await Promise.race([this.sender.idle(), new Promise((r) => setTimeout(r, 3000))]);
    } catch {
      /* ignore */
    }
    this.sender.stop();
    try {
      this.db?.close();
    } catch {
      /* ignore */
    }
    if (this.owning) releaseLock(this.o.dataDir, this.owner);
    this.owning = false;
  }

  /** The factory just changed something: look now (debounced) instead of at the next poll. */
  notify(): void {
    if (this.notifyTimer || !this.owning) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      this.pollOnce(false);
    }, 250);
    (this.notifyTimer as { unref?: () => void }).unref?.();
  }

  private initState(): FloorState {
    this.db ??= openReadOnly(this.o.dbPath ?? path.join(this.o.dataDir, "factory.db"));
    const s: FloorState = { v: 1, runId: randomUUID(), startedAt: new Date(this.nowMs()).toISOString(), eventCursor: this.db ? maxEventId(this.db) : 0, humanInterventions: 0 };
    try {
      saveState(this.o.dataDir, s);
    } catch (e) {
      this.sender.log(`could not save state: ${String(e)}`);
    }
    return s;
  }

  private links(): Record<string, string> | undefined {
    const repo = cleanUrl(this.o.repoUrl);
    const deploy = cleanUrl(this.o.deployUrl);
    const l: Record<string, string> = { ...(repo ? { repo } : {}), ...(deploy ? { deploy } : {}) };
    return Object.keys(l).length ? l : undefined;
  }

  /** A full snapshot: every field we can honestly fill. Fields we cannot derive are omitted (the server keeps the last value). */
  private snapshot(type: MsgType, message?: string): Payload {
    const c = this.last;
    const links = this.links();
    const usage = this.usage?.snapshot();
    return {
      type,
      ...(c?.stage ? { stage: c.stage } : {}),
      ...(c ? { status: c.status, now: c.now } : {}),
      ...(c?.progress ? { progress: c.progress } : {}),
      ...(c?.tests ? { tests: c.tests } : {}),
      ...(c ? { agents_active: c.agentsActive } : {}),
      human_interventions: this.state?.humanInterventions ?? 0,
      ...(links ? { links } : {}),
      ...(usage && (usage.llm_calls > 0 || usage.by_model.length) ? { usage } : {}),
      ...(message ? { message } : {}),
    };
  }

  private frozen(): boolean {
    const s = loadState(this.o.dataDir);
    return Boolean(s?.donePending || s?.doneSent);
  }

  heartbeat(): void {
    if (!this.owning || this.frozen()) return;
    this.pollOnce(false, true);
  }

  /**
   * Look at the factory, update shared state, and send what changed. `forceHeartbeat` sends a heartbeat even when nothing
   * changed. Never throws.
   */
  pollOnce(first: boolean, forceHeartbeat = false): void {
    if (this.polling || !this.owning) return;
    this.polling = true;
    try {
      if (this.frozen()) {
        this.retryStaleDone();
        return;
      }
      this.db ??= openReadOnly(this.o.dbPath ?? path.join(this.o.dataDir, "factory.db"));
      const st = this.state!;
      let humanMsg: string | undefined;
      let artifactMsg: string | undefined;
      if (this.db) {
        try {
          this.last = collect(this.db, { since: st.startedAt, nowMs: this.nowMs(), hideTitles: this.o.hideTitles ?? false });
          const ev = newEvents(this.db, st.eventCursor);
          if (ev.maxId > st.eventCursor) {
            st.eventCursor = ev.maxId;
            if (ev.human.length) {
              st.humanInterventions += ev.human.length;
              const phrases = ev.human.slice(0, 3).map((h) => HUMAN_PHRASE[h.type] ?? `acted on a work order (${h.type})`);
              humanMsg = cleanNow(`A person ${phrases.join(", ")}${ev.human.length > 3 ? ` and ${ev.human.length - 3} more` : ""}`);
            }
            if (ev.delivered.length) {
              const d = ev.delivered[ev.delivered.length - 1]!;
              artifactMsg = cleanNow(`Delivery branch ready${d.branch ? ` (${d.branch})` : ""}${d.title && !this.o.hideTitles ? `: ${d.title}` : ""}`);
            }
            saveState(this.o.dataDir, st); // cursor + total move together, so a restart neither loses nor repeats an intervention
          }
        } catch (e) {
          this.sender.log(`poll failed (will retry): ${e instanceof Error ? e.message : String(e)}`);
          try {
            this.db.close();
          } catch {
            /* ignore */
          }
          this.db = undefined;
        }
      }

      this.last ??= emptyCollected(); // never read the database (not created yet): nothing has been started, and we say so; a later read error keeps the last good data
      if (first) {
        this.sender.submit({ ...this.snapshot("pipeline"), stages: [...STAGES] });
        this.lastKey = this.key();
        return;
      }
      const key = this.key();
      if (humanMsg) this.sender.submit(this.snapshot("human_intervention", humanMsg));
      if (artifactMsg) this.sender.submit(this.snapshot("artifact", artifactMsg));
      if (key !== this.lastKey) {
        this.lastKey = key;
        this.sender.submit(this.snapshot("stage_change")); // immediately on a stage OR status change
      }
      // The heartbeat is compulsory every interval, also when a stage change went out on the same tick.
      if (forceHeartbeat) this.sender.submit(this.snapshot("heartbeat"));
    } catch (e) {
      this.sender.log(`poll error (continuing): ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.polling = false;
    }
  }

  private key(): string {
    return `${this.last?.stage ?? ""}|${this.last?.status ?? ""}`;
  }

  /**
   * The compulsory `done`. Refuses (unless `force`) while work is still running, blocked or waiting on a person other
   * than the final merge, or when nothing was delivered. Marks done pending first (this silences every other message,
   * including a running reporter in another process), then retries until 202. Never throws.
   */
  async finish(opts: { message?: string; force?: boolean; maxMs?: number } = {}): Promise<{ ok: boolean; sent: boolean; reason?: string; payload?: Payload }> {
    try {
      const st = loadState(this.o.dataDir);
      if (!st) return { ok: false, sent: false, reason: "nothing was ever reported for this data dir (no floor state): start the factory with FACTORY_URL and FACTORY_TOKEN set" };
      if (st.doneSent) return { ok: true, sent: false, reason: `done was already accepted at ${st.doneSent.at}; nothing more is sent` };
      this.state = st;
      this.usage = new UsageTotals(ledgerPath(this.o.dataDir), st.startedAt);
      this.db ??= openReadOnly(this.o.dbPath ?? path.join(this.o.dataDir, "factory.db"));
      this.last = this.db ? collect(this.db, { since: st.startedAt, nowMs: this.nowMs(), hideTitles: this.o.hideTitles ?? false }) : emptyCollected();
      const c = this.last;
      if (!opts.force && c) {
        const open = c.counts.active + c.counts.blocked + (c.counts.waiting - c.counts.awaitingMerge);
        if (open > 0) return { ok: false, sent: false, reason: `${open} work order(s) are still running, blocked or waiting on a person; finish or cancel them first (or pass --force)` };
        if (c.counts.delivered === 0) return { ok: false, sent: false, reason: "no work order was delivered yet, so there is nothing to report as finished (or pass --force)" };
      }
      const tests = c?.tests;
      const message = cleanNow(opts.message ?? `${c?.counts.delivered ?? 0} work order(s) delivered${tests ? `, ${tests.passed} tests passing${tests.failed ? `, ${tests.failed} failing` : ""}` : ""}`);
      const links = this.links();
      const usage = this.usage.snapshot();
      const payload: Payload = {
        type: "done",
        status: "done",
        stage: "done",
        now: "Run finished",
        message,
        agents_active: 0,
        human_interventions: st.humanInterventions,
        ...(c?.progress ? { progress: c.progress } : {}),
        ...(tests ? { tests } : {}),
        ...(links ? { links } : {}),
        ...(usage.llm_calls > 0 || usage.by_model.length ? { usage } : {}),
      };
      saveState(this.o.dataDir, { ...st, donePending: { payload, at: new Date(this.nowMs()).toISOString() } });
      const sent = await this.sender.sendDone(payload, opts.maxMs);
      if (sent) saveState(this.o.dataDir, { ...(loadState(this.o.dataDir) ?? st), doneSent: { at: new Date(this.nowMs()).toISOString() } });
      return { ok: sent, sent, payload, ...(sent ? {} : { reason: "done was not accepted (202) yet; it stays pending and the running reporter keeps retrying; check floor.log, or run this command again" }) };
    } catch (e) {
      return { ok: false, sent: false, reason: `unexpected error: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      try {
        this.db?.close();
        this.db = undefined;
      } catch {
        /* ignore */
      }
    }
  }

  /** Real totals for the final message and the CLI. */
  currentSnapshot(): { collected?: Collected; interventions: number } {
    return { ...(this.last ? { collected: this.last } : {}), interventions: this.state?.humanInterventions ?? 0 };
  }

  /** A done that was left pending by a CLI that gave up (network down for minutes): the reporter finishes the job. */
  private retryStaleDone(): void {
    const s = loadState(this.o.dataDir);
    if (!s?.donePending || s.doneSent || this.doneRunning) return;
    if (this.nowMs() - Date.parse(s.donePending.at) < 120_000) return; // the CLI that wrote it is probably still retrying
    this.doneRunning = true;
    void this.sender
      .sendDone(s.donePending.payload, 5 * 60_000)
      .then((ok) => {
        if (ok) {
          const cur = loadState(this.o.dataDir) ?? s;
          saveState(this.o.dataDir, { ...cur, doneSent: { at: new Date(this.nowMs()).toISOString() } });
          this.sender.log("done delivered (202) by the background reporter");
        }
      })
      .finally(() => {
        this.doneRunning = false;
      });
  }
}
