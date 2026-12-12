import { isTerminal } from "../core/machine.ts";
import type { WorkOrder } from "../schemas/index.ts";
import { NotFoundError } from "../store/index.ts";
import { ARTIFACT_DECOMPOSITION, ARTIFACT_DEPS, DecompositionArtifactSchema, type DepsArtifact } from "./decompose.ts";
import { continuationStatus } from "./followup.ts";
import { leaseKey, runWorkOrder, type RunOptionsEx } from "./orchestrator.ts";
import { HUMAN_GATES, type PipelineDeps, type RunSummary } from "./types.ts";

/*
 * DEPENDENCY SEMANTICS (read before changing anything here)
 *
 * A child work order pins its base at ITS OWN first stage (`pinBase`): the client's default-branch tip at that moment.
 * The factory never merges into the client repo; a human does, after reviewing the delivered branch. Therefore a
 * dependent child only contains an earlier child's work if that child has been merged by a human (state `done`)
 * BEFORE the dependent starts. That is why a dependent is BLOCKED until every dependency is `done`:
 * starting it earlier would build on a base that lacks the code it depends on.
 *
 * - `done` is the only satisfying state. `cancelled` (or a stuck/escalated dependency) keeps the dependent blocked,
 *   visibly, until a human cancels or resumes something. (Exception: a dependency that was itself decomposed (`split`)
 *   is satisfied once all of ITS children are satisfied.)
 * - The parent stays `split` (terminal) for ever, whether its children finish, fail or are cancelled. There is no
 *   parent-level transition; progress is read with `familyStatus`.
 */

export interface ApproveResult {
  children: WorkOrder[];
}

const readDeps = (deps: PipelineDeps, woId: string): DepsArtifact | undefined => deps.store.getArtifact<DepsArtifact>(woId, ARTIFACT_DEPS)?.body;

/** All direct children of `parentId`, in decomposition order (deps.index; untagged children last, by creation order). */
export function childrenOf(deps: PipelineDeps, parentId: string): WorkOrder[] {
  const kids = deps.store.listWorkOrders().filter((w) => w.parentId === parentId);
  const idx = new Map(kids.map((k) => [k.id, readDeps(deps, k.id)?.index ?? Number.MAX_SAFE_INTEGER]));
  return kids.map((k, pos) => ({ k, pos })).sort((a, b) => idx.get(a.k.id)! - idx.get(b.k.id)! || a.pos - b.pos).map((x) => x.k);
}

/**
 * Approve the parent's proposed split. Order matters for crash safety:
 *   1. create (or reuse) every child + tag it with a `deps` artifact,
 *   2. THEN apply `decomposition_approved` to the parent.
 * If the process dies between the two, calling this again reuses the children it finds (matched by parentId +
 * `deps.index`; a child that was created but not yet tagged is matched by title and intent and tagged then), so nothing
 * is duplicated. If the transition fails the children are left in place and the store error is thrown (retry is safe).
 *
 * Repair: a parent already in `split` with NO children (the approval was recorded without creating them, as older
 * dashboards did) gets its children created from the decomposition artifact; the transition is not repeated.
 */
export function approveDecomposition(deps: PipelineDeps, woId: string, by: string): ApproveResult {
  const { store } = deps;
  const parent = store.getWorkOrder(woId);
  if (!parent) throw new NotFoundError(`work order ${woId}`);
  const existing = store.listWorkOrders().filter((w) => w.parentId === woId);
  const repair = parent.state === "split" && existing.length === 0;
  if (parent.state !== "awaiting_decomposition_approval" && !repair) throw new Error(`work order ${woId} is in state "${parent.state}", not awaiting_decomposition_approval`);
  const art = store.getArtifact(woId, ARTIFACT_DECOMPOSITION);
  if (!art) throw new Error(`work order ${woId} has no decomposition artifact to approve`);
  const spec = DecompositionArtifactSchema.parse(art.body);

  const byIndex = new Map<number, WorkOrder>();
  const untagged: WorkOrder[] = [];
  for (const w of existing) {
    const d = readDeps(deps, w.id);
    if (!d) untagged.push(w);
    else if (d.decompositionVersion === undefined || d.decompositionVersion === art.version) {
      if (!byIndex.has(d.index)) byIndex.set(d.index, w);
    } else if (!isTerminal(w.state)) {
      // Left over from an older, rejected proposal (crash before the transition, then a rejection): retire it.
      store.applyTransition(w.id, "cancel", { by, reason: "superseded by a newer decomposition" }, { actor: "system" });
    }
  }

  const made: WorkOrder[] = [];
  spec.children.forEach((c, index) => {
    let wo = byIndex.get(index);
    if (!wo) {
      const orphan = untagged.findIndex((u) => u.title === c.title && u.intent === c.intent);
      if (orphan >= 0) wo = untagged.splice(orphan, 1)[0];
    }
    if (!wo) wo = store.createWorkOrder({ repoId: parent.repoId, title: c.title, intent: c.intent, source: { adapter: "intent" }, parentId: woId });
    if (!readDeps(deps, wo.id)) {
      const body: DepsArtifact = { dependsOnWoIds: c.dependsOn.map((i) => made[i]!.id), index, parentId: woId, decompositionVersion: art.version };
      store.putArtifact(wo.id, ARTIFACT_DEPS, body);
    }
    made.push(wo);
  });

  if (!repair) store.applyTransition(woId, "decomposition_approved", { by }, { actor: "human", expectedVersion: parent.version });
  return { children: made.map((w) => store.getWorkOrder(w.id) ?? w) };
}

/** Is this work order's work merged into the client repo (or, for a split one, are all its children)? */
function satisfied(deps: PipelineDeps, wo: WorkOrder, seen = new Set<string>()): boolean {
  if (wo.state === "done") return true;
  if (wo.state !== "split" || seen.has(wo.id)) return false;
  seen.add(wo.id);
  const kids = childrenOf(deps, wo.id);
  return kids.length > 0 && kids.every((k) => satisfied(deps, k, seen));
}

/** Dependency ids of `wo` that are NOT satisfied yet (empty => not blocked). */
function unmet(deps: PipelineDeps, wo: WorkOrder): string[] {
  const ids = readDeps(deps, wo.id)?.dependsOnWoIds ?? [];
  const out = ids.filter((id) => {
    const d = deps.store.getWorkOrder(id);
    return !d || !satisfied(deps, d);
  });
  // A follow-up that continues another work order waits (past its own spec gate) until that one is delivered.
  const cont = continuationStatus(deps, wo);
  if (cont?.blocked && !out.includes(cont.target)) out.push(cont.target);
  return out;
}

const isGate = (s: string) => (HUMAN_GATES as readonly string[]).includes(s);

function scope(deps: PipelineDeps, opts: { repoId?: string; parentId?: string }): WorkOrder[] {
  const all = opts.repoId ? deps.store.listWorkOrders({ repoId: opts.repoId }) : deps.store.listWorkOrders();
  return opts.parentId ? all.filter((w) => w.parentId === opts.parentId) : all;
}

/** Work orders the runner can advance now: not terminal, not waiting for a human / escalated, all dependencies done. */
export function readyWorkOrders(deps: PipelineDeps, opts: { repoId?: string; parentId?: string } = {}): WorkOrder[] {
  return scope(deps, opts).filter((w) => !isTerminal(w.state) && !isGate(w.state) && unmet(deps, w).length === 0);
}

/** Non-terminal, non-gate work orders held back by unfinished dependencies, with the blocking ids. */
export function blockedWorkOrders(deps: PipelineDeps, opts: { repoId?: string; parentId?: string } = {}): Array<{ wo: WorkOrder; blockedBy: string[] }> {
  const out: Array<{ wo: WorkOrder; blockedBy: string[] }> = [];
  for (const wo of scope(deps, opts)) {
    if (isTerminal(wo.state) || isGate(wo.state)) continue;
    const blockedBy = unmet(deps, wo);
    if (blockedBy.length) out.push({ wo, blockedBy });
  }
  return out;
}

export interface FamilyStatus {
  total: number;
  done: number;
  blocked: number;
  running: number;
  humanGate: number;
  escalated: number;
  cancelled: number;
}

/** Mutually exclusive buckets (they sum to `total`): done, cancelled, escalated, humanGate, blocked, running (everything else, incl. not yet started). */
export function familyStatus(deps: PipelineDeps, parentId: string): FamilyStatus {
  const s: FamilyStatus = { total: 0, done: 0, blocked: 0, running: 0, humanGate: 0, escalated: 0, cancelled: 0 };
  for (const w of childrenOf(deps, parentId)) {
    s.total++;
    if (satisfied(deps, w)) s.done++;
    else if (w.state === "cancelled") s.cancelled++;
    else if (w.state === "escalated") s.escalated++;
    else if (isGate(w.state)) s.humanGate++;
    else if (unmet(deps, w).length > 0) s.blocked++;
    else s.running++;
  }
  return s;
}

export interface RunReadyOptions extends RunOptionsEx {
  repoId?: string;
  parentId?: string;
  /** Default: the real runWorkOrder. Tests inject a fake. */
  runner?: typeof runWorkOrder;
  /** Cap on work orders actually run in this call (lease-held skips do not count). */
  maxWorkOrders?: number;
}

/**
 * Run every ready work order, ONE AT A TIME (this process never overlaps itself). A work order whose lease is held by
 * another runner is skipped and reported as `lease_held`. A runner that throws becomes a summary with stoppedBecause
 * "escalated" and the exception text in `message` (the work order itself is untouched). One pass only: dependents become
 * ready after a human merges, not during this call. Never throws.
 */
export async function runReady(deps: PipelineDeps, opts: RunReadyOptions = {}): Promise<RunSummary[]> {
  const { runner = runWorkOrder, maxWorkOrders, repoId, parentId, ...runOpts } = opts;
  const out: RunSummary[] = [];
  try {
    const ready = readyWorkOrders(deps, { ...(repoId ? { repoId } : {}), ...(parentId ? { parentId } : {}) });
    let ran = 0;
    for (const wo of ready) {
      if (maxWorkOrders !== undefined && ran >= maxWorkOrders) break;
      try {
        const lease = deps.store.getLease(leaseKey(wo.id));
        if (lease && Date.parse(lease.expiresAt) > deps.now().getTime() && lease.owner !== runOpts.owner) {
          out.push({ woId: wo.id, stoppedBecause: "lease_held", state: wo.state, steps: [], message: `another runner holds the lease (${lease.owner} until ${lease.expiresAt})` });
          continue;
        }
        ran++;
        out.push(await runner(deps, wo.id, runOpts));
      } catch (e) {
        const message = `runner threw: ${(e instanceof Error ? e.message : String(e)).slice(0, 500)}`;
        out.push({ woId: wo.id, stoppedBecause: "escalated", state: deps.store.getWorkOrder(wo.id)?.state ?? wo.state, steps: [], message });
      }
    }
  } catch (e) {
    deps.log(`runReady failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return out;
}
