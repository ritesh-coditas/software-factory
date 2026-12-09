import { runWorkOrder, type RunOptionsEx } from "../pipeline/orchestrator.ts";
import { readyWorkOrders } from "../pipeline/children.ts";
import type { PipelineDeps, RunSummary } from "../pipeline/types.ts";
import type { ActivityLog } from "./activity.ts";

/**
 * In-process run manager behind the dashboard: a bounded queue of work orders, N concurrent runs, pause/resume, and
 * cooperative stop. It only ever calls runWorkOrder (so the lease, the state machine and the stage table are the same
 * as the CLI's); the dashboard never drives a work order any other way.
 */

export interface RunnerStatus {
  paused: boolean;
  concurrency: number;
  running: Array<{ woId: string; owner: string; startedAt: string; state: string; steps: number }>;
  queued: string[];
  recent: Array<{ woId: string; stoppedBecause: RunSummary["stoppedBecause"] | "error"; state: string; message?: string; finishedAt: string }>;
}

export type RunFn = (deps: PipelineDeps, woId: string, opts: RunOptionsEx) => Promise<RunSummary>;

export interface RunManagerOptions {
  concurrency?: number;
  runner?: RunFn;
  owner?: string;
}

interface Active {
  woId: string;
  startedAt: string;
  state: string;
  steps: number;
  abort: AbortController;
}

const MAX_CONCURRENCY = 8;
const MAX_QUEUE = 200;
const MAX_RECENT = 25;

export class RunManager {
  private paused = false;
  private concurrency: number;
  private readonly active = new Map<string, Active>();
  private readonly queue: Array<{ woId: string; maxSteps?: number; stopAt?: string }> = [];
  private recent: RunnerStatus["recent"] = [];
  private readonly runner: RunFn;
  private readonly owner: string;
  private waiters: Array<() => void> = [];

  constructor(
    private readonly deps: PipelineDeps,
    private readonly log: ActivityLog,
    opts: RunManagerOptions = {},
  ) {
    this.concurrency = clampConc(opts.concurrency ?? 1);
    this.runner = opts.runner ?? runWorkOrder;
    this.owner = opts.owner ?? `dash-${process.pid}`;
  }

  status(): RunnerStatus {
    return {
      paused: this.paused,
      concurrency: this.concurrency,
      running: [...this.active.values()].map((a) => ({ woId: a.woId, owner: this.owner, startedAt: a.startedAt, state: a.state, steps: a.steps })),
      queued: this.queue.map((q) => q.woId),
      recent: this.recent,
    };
  }

  isActive(woId: string): boolean {
    return this.active.has(woId) || this.queue.some((q) => q.woId === woId);
  }

  enqueue(woId: string, o: { maxSteps?: number; stopAt?: string } = {}): "queued" | "already" | "full" {
    if (this.isActive(woId)) return "already";
    if (this.queue.length >= MAX_QUEUE) return "full";
    this.queue.push({ woId, ...(o.maxSteps !== undefined ? { maxSteps: o.maxSteps } : {}), ...(o.stopAt ? { stopAt: o.stopAt } : {}) });
    this.log.append({ source: "runner", woId, msg: `queued${this.paused ? " (runner is paused)" : ""}` });
    this.pump();
    return "queued";
  }

  /** Queue every ready work order (non-gate, non-terminal, dependencies done). Returns the ids that were queued. */
  runReady(max?: number): string[] {
    const ids: string[] = [];
    for (const wo of readyWorkOrders(this.deps)) {
      if (max !== undefined && ids.length >= max) break;
      if (this.enqueue(wo.id) === "queued") ids.push(wo.id);
    }
    this.log.append({ source: "runner", msg: `run-ready: queued ${ids.length} work order(s)`, data: { ids } });
    return ids;
  }

  /** Remove from the queue and ask a running run to stop after its current step. */
  stop(woId: string): boolean {
    const qi = this.queue.findIndex((q) => q.woId === woId);
    if (qi >= 0) this.queue.splice(qi, 1);
    const a = this.active.get(woId);
    a?.abort.abort();
    if (qi >= 0 || a) this.log.append({ level: "warn", source: "runner", woId, msg: a ? "stop requested (finishes the current step)" : "removed from the queue" });
    return qi >= 0 || a !== undefined;
  }

  stopAll(): void {
    const n = this.queue.length;
    this.queue.length = 0;
    for (const a of this.active.values()) a.abort.abort();
    this.log.append({ level: "warn", source: "runner", msg: `stop-all: cleared ${n} queued, stopping ${this.active.size} running (each finishes its current step)` });
  }

  pause(): void {
    this.paused = true;
    this.log.append({ level: "warn", source: "runner", msg: "paused: no new runs start; running ones continue until their current run ends" });
  }

  resume(): void {
    this.paused = false;
    this.log.append({ source: "runner", msg: "resumed" });
    this.pump();
  }

  setConcurrency(n: number): void {
    this.concurrency = clampConc(n);
    this.log.append({ source: "runner", msg: `concurrency set to ${this.concurrency}` });
    this.pump();
  }

  /** Resolves when nothing is running or queued (tests, graceful shutdown). */
  idle(): Promise<void> {
    if (this.active.size === 0 && (this.queue.length === 0 || this.paused)) return Promise.resolve();
    return new Promise((r) => this.waiters.push(r));
  }

  private pump(): void {
    while (!this.paused && this.active.size < this.concurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      void this.start(next);
    }
    if (this.active.size === 0 && (this.queue.length === 0 || this.paused)) {
      const w = this.waiters;
      this.waiters = [];
      for (const r of w) r();
    }
  }

  private async start(q: { woId: string; maxSteps?: number; stopAt?: string }): Promise<void> {
    const wo = this.deps.store.getWorkOrder(q.woId);
    const act: Active = { woId: q.woId, startedAt: this.deps.now().toISOString(), state: wo?.state ?? "unknown", steps: 0, abort: new AbortController() };
    this.active.set(q.woId, act);
    this.log.append({ source: "run", woId: q.woId, msg: `run started at state ${act.state}`, data: { maxSteps: q.maxSteps, stopAt: q.stopAt } });
    let summary: RunSummary | undefined;
    let error: string | undefined;
    try {
      summary = await this.runner(this.deps, q.woId, {
        owner: this.owner,
        signal: act.abort.signal,
        ...(q.maxSteps !== undefined ? { maxSteps: q.maxSteps } : {}),
        ...(q.stopAt ? { stopAt: q.stopAt } : {}),
        onStageStart: (state) => {
          act.state = state;
          this.log.append({ level: "debug", source: "run", woId: q.woId, msg: `stage ${state} started` });
        },
        onStep: (s) => {
          act.steps++;
          this.log.append({ level: s.ok ? "info" : "warn", source: "run", woId: q.woId, msg: `step ${act.steps}: ${s.state} --${s.event}--> ${s.ok ? "ok" : "escalated"}` });
        },
      });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    this.active.delete(q.woId);
    const finalState = this.deps.store.getWorkOrder(q.woId)?.state ?? act.state;
    const stoppedBecause: RunnerStatus["recent"][number]["stoppedBecause"] = summary?.stoppedBecause ?? "error";
    const message = error ?? summary?.message;
    this.recent = [{ woId: q.woId, stoppedBecause, state: finalState, ...(message ? { message: message.slice(0, 300) } : {}), finishedAt: this.deps.now().toISOString() }, ...this.recent].slice(0, MAX_RECENT);
    const bad = stoppedBecause === "escalated" || stoppedBecause === "error" || stoppedBecause === "not_found";
    this.log.append({
      level: bad ? "error" : stoppedBecause === "lease_held" || stoppedBecause === "stopped" ? "warn" : "info",
      source: "run",
      woId: q.woId,
      msg: `run ended: ${stoppedBecause} (state ${finalState})${message ? ` - ${message.slice(0, 300)}` : ""}`,
      data: { steps: summary?.steps.length ?? 0 },
    });
    this.pump();
  }
}

function clampConc(n: number): number {
  return Math.min(MAX_CONCURRENCY, Math.max(1, Math.trunc(Number.isFinite(n) ? n : 1)));
}
