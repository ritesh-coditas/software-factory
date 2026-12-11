import os from "node:os";
import { IllegalTransition, isTerminal } from "../core/machine.ts";
import type { WoState, WorkOrder } from "../schemas/index.ts";
import { InvalidPayload, VersionConflict } from "../store/index.ts";
import { totalUsage } from "./common.ts";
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
}

export const leaseKey = (woId: string) => `wo:${woId}`;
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
  const beat = setInterval(() => {
    try {
      if (!store.renewLease(leaseKey(woId), owner, ttl)) leaseLost = true;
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
      const over = budgetExceeded(deps, wo.id);
      if (over) {
        deps.log(`budget: ${wo.id} ${over}`);
        const r = apply(deps, wo, { type: "escalate", payload: { reason: over } }, steps, opts);
        if (!r) return done("escalated", wo.state, over);
        continue;
      }
      const stage = stages[wo.state];
      if (!stage) {
        const r = apply(deps, wo, { type: "escalate", payload: { reason: `no stage is defined for state "${wo.state}"` } }, steps, opts);
        if (!r) return done("escalated", wo.state, "no stage for state");
        continue;
      }

      let result: StageResult;
      opts.onStageStart?.(wo.state);
      try {
        const repo = deps.loadRepo(wo.repoId);
        result = await stage({ deps, wo, repo });
      } catch (e) {
        deps.log(`stage ${wo.state} crashed: ${msg(e)}`);
        result = { type: "escalate", payload: { reason: `stage "${wo.state}" crashed: ${msg(e)}` } };
      }
      const applied = apply(deps, wo, result, steps, opts);
      if (applied === "conflict") return done("lease_held", wo.state, "work order changed underneath this runner (version conflict); stopping");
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

/** Reason text when the work order has used up its token budget, else undefined. Never throws (a broken meter must not stop work). */
export function budgetExceeded(deps: PipelineDeps, woId: string): string | undefined {
  const cap = deps.config.budget?.maxTokensPerWorkOrder ?? 0;
  if (!cap) return undefined;
  try {
    const u = totalUsage(deps, woId);
    const used = u.tokensIn + u.tokensOut;
    if (used < cap) return undefined;
    return `token budget exhausted: ${used} of ${cap} tokens used (maxTokensPerWorkOrder). Raise budget.maxTokensPerWorkOrder in the pipeline config or cancel, then resume.`;
  } catch {
    return undefined;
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
    return "ok";
  } catch (e) {
    if (e instanceof VersionConflict) return "conflict";
    // The stage produced an event the machine/schema refuses: that is a bug in the stage, not something to retry forever.
    const reason = `stage "${wo.state}" produced an unusable "${r.type}" event: ${msg(e)}${e instanceof IllegalTransition || e instanceof InvalidPayload ? "" : " (unexpected error)"}`;
    try {
      deps.store.applyTransition(wo.id, "escalate", { reason }, { actor: "system" });
      record("escalate", false);
      afterTransition(deps, wo.id);
      return "ok";
    } catch (e2) {
      deps.log(`could not escalate ${wo.id}: ${msg(e2)}`);
      return null;
    }
  }
}
