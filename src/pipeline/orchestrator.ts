import os from "node:os";
import { IllegalTransition, isTerminal } from "../core/machine.ts";
import type { WoState, WorkOrder } from "../schemas/index.ts";
import { InvalidPayload, VersionConflict, type Store } from "../store/index.ts";
import { continuationStatus } from "./followup.ts";
import { floorNotify } from "../reporting/hook.ts";
import { afterTransition } from "./hooks.ts";
import { defaultStages } from "./stages.ts";
import { HUMAN_GATES, type PipelineDeps, type RunOptions, type RunSummary, type Stage, type StageResult } from "./types.ts";

export interface RunOptionsEx extends RunOptions {
  /** Override the stage table (tests). Default: defaultStages(). */
  stages?: Partial<Record<WoState, Stage>>;
  /** Called after every applied transition. */
  onStep?: (step: RunSummary["steps"][number]) => void;
  /** Called just before a stage is dispatched (monitoring). */
  onStageStart?: (state: string) => void;
  /** Cooperative stop: checked between steps (a running stage is never interrupted mid-way). */
  signal?: AbortSignal;
  /** How often a running stage checks whether its work order changed underneath it (default 3 s). */
  watchMs?: number;
}

export const leaseKey = (woId: string) => `wo:${woId}`;

/** Renew the lease, or re-acquire it when it expired but nobody else took it (see the heartbeat in runWorkOrder). */
export function keepLease(store: Pick<Store, "renewLease" | "acquireLease">, key: string, owner: string, ttlMs: number): boolean {
  return Boolean(store.renewLease(key, owner, ttlMs) ?? store.acquireLease(key, owner, ttlMs));
}
const DEFAULT_MAX_STEPS = 50;

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/**
 * Drive ONE work order until it needs a human, is terminal/escalated, or a cap is hit.
 * - Reads the state from the store each iteration and dispatches the stage for that state (the model never picks).
 * - The ONLY state change is store.applyTransition. A stage that throws becomes an `escalate` event (never an uncaught throw).
 * - A lease (`wo:<id>`) with a heartbeat keeps two runners off one work order; a crashed runner's lease expires after its TTL,
 *   and re-running `run` resumes from the stored state (stages are written to be re-entrant).
 */
export async function runWorkOrder(deps: PipelineDeps, woId: string, opts: RunOptionsEx = {}): Promise<RunSummary> {
  const { store } = deps;
  const owner = opts.owner ?? `${os.hostname()}-${process.pid}`;
  const ttl = opts.leaseTtlMs ?? deps.config.lease.ttlMs;
  const stages = opts.stages ?? defaultStages();
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const steps: RunSummary["steps"] = [];
  const done = (stoppedBecause: RunSummary["stoppedBecause"], state: string, message?: string): RunSummary => ({ woId, stoppedBecause, state, steps, ...(message ? { message } : {}) });

  const first = store.getWorkOrder(woId);
  if (!first) return done("not_found", "unknown", `work order ${woId} not found`);
  // Cheap early exits that need no lease.
  const early = stopReason(first, opts.stopAt);
  if (early) return done(early, first.state, first.escalationReason ?? undefined);

  if (!store.acquireLease(leaseKey(woId), owner, ttl)) {
    const l = store.getLease(leaseKey(woId));
    return done("lease_held", first.state, `another runner holds the lease${l ? ` (${l.owner} until ${l.expiresAt})` : ""}`);
  }
  let leaseLost = false;
  // A long synchronous step (a full eslint/vitest gate run with spawnSync) can block this timer past the TTL. Run 5 lost the
  // lease that way twice although no other runner existed. So when renewal fails, re-acquire: that succeeds only if nobody
  // else took the lease meanwhile; a runner that did change the work order is still caught by the version check on apply.
  const beat = setInterval(() => {
    try {
      if (!keepLease(store, leaseKey(woId), owner, ttl)) leaseLost = true;
    } catch {
      leaseLost = true;
    }
  }, Math.max(1000, Math.floor(ttl / 3)));
  beat.unref?.();

  try {
    for (let i = 0; i < maxSteps; i++) {
      const wo = store.getWorkOrder(woId);
      if (!wo) return done("not_found", "unknown");
      const stop = stopReason(wo, opts.stopAt);
      if (stop) return done(stop, wo.state, wo.escalationReason ?? undefined);
      if (opts.signal?.aborted) return done("stopped", wo.state, "stop requested; run again to continue");
      if (leaseLost) return done("lease_held", wo.state, "lease lost (expired or taken over); stopping so two runners never drive one work order");
      // A continuation builds on another work order's result: past its own spec gate it waits until that one is delivered.
      const cont = continuationStatus(deps, wo);
      if (cont?.gone) {
        const r = apply(deps, wo, { type: "escalate", payload: { reason: `the work order this one continues (${cont.target}) is ${cont.targetState ?? "gone"}: relate it again (intent relate ${wo.id} --relation new) and resume` } }, steps, opts);
        if (!r) return done("escalated", wo.state, "could not escalate an orphaned continuation");
        continue;
      }
      if (cont?.blocked) return done("blocked", wo.state, `waiting for ${cont.target} (${cont.targetState}) to be delivered: this work order continues it and builds on its result; run it again after that`);
      const stage = stages[wo.state];
      if (!stage) {
        const r = apply(deps, wo, { type: "escalate", payload: { reason: `no stage is defined for state "${wo.state}"` } }, steps, opts);
        if (!r) return done("escalated", wo.state, "no stage for state");
        continue;
      }

      let result: StageResult;
      opts.onStageStart?.(wo.state);
      floorNotify(); // Factory Floor: a stage is starting (no-op unless reporting is on)
      const stageStarted = Date.now();
      deps.log(`${woId}: ${wo.state} stage started`);
      // Interrupt: when the work order changes underneath the running stage (a follow-up amendment, a cancel), abort it at
      // its next safe point (worker sessions, between candidates). Its result is discarded by the version check below.
      const stageAbort = new AbortController();
      const watch = setInterval(() => {
        try {
          const now = store.getWorkOrder(woId);
          if (!now || now.version !== wo.version) {
            deps.log(`${woId}: changed underneath the running ${wo.state} stage (now ${now?.state ?? "gone"}); interrupting it`);
            stageAbort.abort();
            clearInterval(watch);
          }
        } catch {
          /* store busy: check again next tick */
        }
      }, opts.watchMs ?? 3000);
      watch.unref?.();
      try {
        const repo = deps.loadRepo(wo.repoId);
        // Every worker session of this stage (spec / test author / explore / scout / coder) stops when the stage is interrupted.
        const stageDeps: PipelineDeps = { ...deps, worker: (task, model, o) => deps.worker({ ...task, signal: stageAbort.signal }, model, o) };
        result = await stage({ deps: stageDeps, wo, repo, signal: stageAbort.signal });
      } catch (e) {
        deps.log(`stage ${wo.state} crashed: ${msg(e)}`);
        result = { type: "escalate", payload: { reason: `stage "${wo.state}" crashed: ${msg(e)}` } };
      } finally {
        clearInterval(watch);
      }
      deps.log(`${woId}: ${wo.state} stage finished in ${Math.round((Date.now() - stageStarted) / 1000)}s -> ${result.type}`);
      const applied = apply(deps, wo, result, steps, opts);
      if (applied === "conflict") {
        // Only humans (approve/amend/cancel) and follow-ups change a work order without its lease. While the lease is still
        // ours, carry on from the new state (re-read at the top of the loop) instead of stopping.
        const now = store.getWorkOrder(woId);
        if (now && !leaseLost && keepLease(store, leaseKey(woId), owner, ttl)) {
          deps.log(`${woId}: ${wo.state} result discarded (the work order moved to ${now.state} meanwhile); continuing from there`);
          steps.push({ state: wo.state, event: `${result.type} (discarded: changed underneath)`, ok: false });
          continue;
        }
        return done("lease_held", wo.state, "work order changed underneath this runner (version conflict); stopping");
      }
      if (applied === null) {
        const now = store.getWorkOrder(woId);
        return done("escalated", now?.state ?? wo.state, "could not record the stage result");
      }
    }
    const last = store.getWorkOrder(woId);
    return done("max_steps", last?.state ?? "unknown", `stopped after ${maxSteps} steps`);
  } finally {
    clearInterval(beat);
    try {
      store.releaseLease(leaseKey(woId), owner);
    } catch {
      /* lease table unavailable; it expires on its own */
    }
  }
}

function stopReason(wo: WorkOrder, stopAt?: string): RunSummary["stoppedBecause"] | undefined {
  if (isTerminal(wo.state)) return "terminal";
  if (wo.state === "escalated") return "escalated";
  if (stopAt && wo.state === stopAt) return "stop_at";
  if ((HUMAN_GATES as readonly string[]).includes(wo.state)) return "human_gate";
  return undefined;
}

/** Apply a stage result. Returns "ok", "conflict" (version moved), or null when even an escalation could not be recorded. */
function apply(deps: PipelineDeps, wo: WorkOrder, r: StageResult, steps: RunSummary["steps"], opts: RunOptionsEx): "ok" | "conflict" | null {
  const record = (type: string, ok: boolean) => {
    const s = { state: wo.state, event: type, ok };
    steps.push(s);
    opts.onStep?.(s);
  };
  try {
    deps.store.applyTransition(wo.id, r.type, r.payload, { actor: r.actor ?? "system", expectedVersion: wo.version });
    record(r.type, r.type !== "escalate");
    afterTransition(deps, wo.id);
    floorNotify(); // Factory Floor: the state just changed
    return "ok";
  } catch (e) {
    if (e instanceof VersionConflict) return "conflict";
    // The stage produced an event the machine/schema refuses: that is a bug in the stage, not something to retry forever.
    const reason = `stage "${wo.state}" produced an unusable "${r.type}" event: ${msg(e)}${e instanceof IllegalTransition || e instanceof InvalidPayload ? "" : " (unexpected error)"}`;
    try {
      deps.store.applyTransition(wo.id, "escalate", { reason }, { actor: "system" });
      record("escalate", false);
      afterTransition(deps, wo.id);
      floorNotify();
      return "ok";
    } catch (e2) {
      deps.log(`could not escalate ${wo.id}: ${msg(e2)}`);
      return null;
    }
  }
}
