import { createHash } from "node:crypto";
import { allowedEvents } from "../core/machine.ts";
import { totalUsage } from "../pipeline/common.ts";
import { ARTIFACT, HUMAN_GATES, type PipelineDeps } from "../pipeline/types.ts";
import { TERMINAL_STATES, type EventType, type Receipt, type WorkOrder } from "../schemas/index.ts";
import { IntakeError, type ApprovalSignal, type IntakeAdapter } from "./types.ts";
import { renderWorkpad } from "./workpad.ts";

export const INTAKE_ARTIFACT = "intake";
export const LABEL_NEEDS_HUMAN = "needs-human";
export const LABEL_DONE = "factory-done";

/** Per work order bookkeeping, a new artifact version only when something changed. */
export interface IntakeArtifact {
  adapter: string;
  ref: string;
  url?: string;
  /** Id of the last comment/signal already processed (advances even when the signal was ignored). */
  lastSignalId?: string;
  /** sha256 of the workpad markdown last posted successfully. */
  workpadHash?: string;
  /** Label state last applied successfully. */
  labels?: { needsHuman: boolean; done: boolean };
  /** Terminal work order fully synced (workpad + labels): skipped from now on. */
  final?: boolean;
}

export interface SyncOptions {
  /** Repo the created work orders belong to. Only this repo's work orders are synced. */
  repoId: string;
  now?: () => Date;
  /**
   * Who may drive the state machine from the tracker. Matched case-insensitively against the commenter's handle
   * (github login / jira display name) or stable id (jira accountId). DEFAULT (unset): ANYONE who can comment on
   * the ticket is treated as a human approver. Set this on any repo where untrusted people can comment.
   */
  allowedUsers?: string[];
}

export interface SyncReport {
  at: string;
  created: string[];
  transitions: { woId: string; event: string }[];
  posted: string[];
  warnings: string[];
  errors: { adapter: string; message: string }[];
}

const isTerminal = (s: string): boolean => (TERMINAL_STATES as readonly string[]).includes(s);
const isHumanGate = (s: string): boolean => (HUMAN_GATES as readonly string[]).includes(s);
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * One idempotent intake pass: (a) create work orders for new tickets, (b) apply human slash-commands as state-machine
 * events, (c) refresh the workpad comment and the `needs-human` / `factory-done` labels. Never throws: per-adapter and
 * per-work-order failures land in `report.errors` / `report.warnings`. Run it from a timer or `intent sync`.
 */
export async function syncIntake(deps: PipelineDeps, adapters: IntakeAdapter[], opts: SyncOptions): Promise<SyncReport> {
  const report: SyncReport = { at: (opts.now ?? deps.now)().toISOString(), created: [], transitions: [], posted: [], warnings: [], errors: [] };
  for (const adapter of adapters) {
    try {
      await syncAdapter(deps, adapter, opts, report);
    } catch (e) {
      report.errors.push({ adapter: adapter.name, message: errMsg(e) });
    }
  }
  return report;
}

/** Stops the adapter's pass on rate limiting (everything after would fail too); other errors only skip that work order. */
function noteError(report: SyncReport, adapter: IntakeAdapter, where: string, e: unknown): boolean {
  report.errors.push({ adapter: adapter.name, message: `${where}: ${errMsg(e)}` });
  return e instanceof IntakeError && e.kind === "rate_limited";
}

async function syncAdapter(deps: PipelineDeps, adapter: IntakeAdapter, opts: SyncOptions, report: SyncReport): Promise<void> {
  const store = deps.store;

  /* a) intake: poll -> new work orders */
  try {
    const known = new Set(
      store
        .listWorkOrders()
        .filter((w) => w.source.adapter === adapter.name && w.source.ref)
        .map((w) => w.source.ref),
    );
    for (const item of await adapter.poll()) {
      if (known.has(item.ref)) continue;
      try {
        const title = (item.title.trim() || item.ref).slice(0, 300);
        const wo = store.createWorkOrder({ repoId: opts.repoId, title, intent: item.body.trim() || title, source: { adapter: adapter.name, ref: item.ref } });
        const body: IntakeArtifact = { adapter: adapter.name, ref: item.ref, ...(item.url ? { url: item.url } : {}) };
        store.putArtifact(wo.id, INTAKE_ARTIFACT, body);
        known.add(item.ref);
        report.created.push(wo.id);
      } catch (e) {
        report.errors.push({ adapter: adapter.name, message: `create ${item.ref}: ${errMsg(e)}` });
      }
    }
  } catch (e) {
    if (noteError(report, adapter, "poll", e)) return;
  }

  /* b) signals + c) workpad/labels for every tracker work order of this adapter */
  const mine = store.listWorkOrders({ repoId: opts.repoId }).filter((w) => w.source.adapter === adapter.name && w.source.ref);
  for (const first of mine) {
    const ref = first.source.ref!;
    let state = readState(deps, first);
    if (state.art.final) continue;
    try {
      if (!isTerminal(first.state)) {
        const signals = await adapter.readSignals(ref, state.art.lastSignalId);
        if (signals.length > 0) {
          for (const sig of signals) applySignal(deps, first.id, sig, opts, report);
          state = { ...state, art: { ...state.art, lastSignalId: signals[signals.length - 1]!.id } };
          persist(deps, first.id, state);
        }
      }
      await refreshTracker(deps, adapter, first.id, state, report);
    } catch (e) {
      if (noteError(report, adapter, ref, e)) return;
    }
  }
}

interface WoIntake {
  art: IntakeArtifact;
  /** The stored artifact body as last persisted (to detect changes). */
  stored: string | null;
}

function readState(deps: PipelineDeps, wo: WorkOrder): WoIntake {
  const a = deps.store.getArtifact<IntakeArtifact>(wo.id, INTAKE_ARTIFACT);
  if (a) return { art: { ...a.body }, stored: JSON.stringify(a.body) };
  return { art: { adapter: wo.source.adapter, ref: wo.source.ref! }, stored: null };
}

function persist(deps: PipelineDeps, woId: string, st: WoIntake): void {
  const json = JSON.stringify(st.art);
  if (json === st.stored) return;
  deps.store.putArtifact(woId, INTAKE_ARTIFACT, st.art);
  st.stored = json;
}

function applySignal(deps: PipelineDeps, woId: string, sig: ApprovalSignal, opts: SyncOptions, report: SyncReport): void {
  const store = deps.store;
  const wo = store.getWorkOrder(woId);
  if (!wo) return;
  const warn = (why: string): void => void report.warnings.push(`${wo.source.ref ?? woId} (${wo.id}): ignored /${sig.kind.replace("_", "-")} from ${sig.by} (comment ${sig.id}): ${why}`);

  if (opts.allowedUsers) {
    const allowed = opts.allowedUsers.map((u) => u.toLowerCase());
    if (!allowed.includes(sig.by.toLowerCase()) && !(sig.byId && allowed.includes(sig.byId.toLowerCase()))) return warn("user is not in allowedUsers");
  }

  let event: EventType;
  let payload: Record<string, unknown>;
  const needFeedback = (): boolean => {
    if (sig.feedback) return false;
    warn("feedback is required (e.g. `/reject <what to change>`)");
    return true;
  };

  switch (sig.kind) {
    case "approve":
      if (wo.state === "awaiting_spec_approval") {
        const spec = store.getArtifact(wo.id, ARTIFACT.spec);
        if (!spec) return warn("no spec artifact exists yet");
        event = "spec_approved";
        payload = { by: sig.by, specVersion: spec.version };
      } else if (wo.state === "awaiting_decomposition_approval") {
        event = "decomposition_approved";
        payload = { by: sig.by };
      } else return warn(`nothing to approve in state ${wo.state}`);
      break;
    case "reject":
      if (wo.state !== "awaiting_spec_approval" && wo.state !== "awaiting_decomposition_approval") return warn(`nothing to reject in state ${wo.state}`);
      if (needFeedback()) return;
      event = wo.state === "awaiting_spec_approval" ? "spec_rejected" : "decomposition_rejected";
      payload = { by: sig.by, feedback: sig.feedback };
      break;
    case "merged":
      if (wo.state !== "awaiting_merge") return warn(`not awaiting merge (state ${wo.state})`);
      event = "merged";
      payload = { by: sig.by };
      break;
    case "reject_merge":
      if (wo.state !== "awaiting_merge") return warn(`not awaiting merge (state ${wo.state})`);
      if (needFeedback()) return;
      event = "merge_rejected";
      payload = { by: sig.by, feedback: sig.feedback };
      break;
    case "resume":
      if (wo.state !== "escalated") return warn(`not escalated (state ${wo.state})`);
      event = "resume";
      payload = { by: sig.by, ...(sig.feedback ? { note: sig.feedback } : {}) };
      break;
    case "cancel":
      event = "cancel";
      payload = { by: sig.by, ...(sig.feedback ? { reason: sig.feedback } : {}) };
      break;
  }

  if (!allowedEvents(wo.state).includes(event)) return warn(`event ${event} is not legal in state ${wo.state}`);
  try {
    store.applyTransition(wo.id, event, payload, { actor: "human", expectedVersion: wo.version });
    report.transitions.push({ woId: wo.id, event });
  } catch (e) {
    warn(`transition ${event} failed: ${errMsg(e)}`);
  }
}

function receiptSummary(deps: PipelineDeps, woId: string): string | undefined {
  const r = deps.store.getArtifact<Receipt>(woId, ARTIFACT.receipt);
  if (!r) return undefined;
  const gates = r.body.gates ?? [];
  const passed = gates.filter((g) => g.status === "pass").length;
  return `${r.body.title}: branch ${r.body.branch} at ${r.body.headSha.slice(0, 10)}; gates ${passed}/${gates.length} passed; ${r.body.acceptanceTests?.length ?? 0} acceptance test file(s); spec: ${r.body.specSummary}`;
}

async function refreshTracker(deps: PipelineDeps, adapter: IntakeAdapter, woId: string, st: WoIntake, report: SyncReport): Promise<void> {
  const store = deps.store;
  const wo = store.getWorkOrder(woId)!;
  const ref = wo.source.ref!;
  let failed = false;

  const md = renderWorkpad({
    wo,
    events: store.listEvents(wo.id),
    // the intake artifact itself is excluded: it changes when we post, which would change the workpad again
    artifacts: store.listArtifacts(wo.id).filter((a) => a.kind !== INTAKE_ARTIFACT).map((a) => ({ kind: a.kind, version: a.version })),
    usage: totalUsage(deps, wo.id),
    ...(wo.state === "awaiting_merge" || wo.state === "done" ? { receiptSummary: receiptSummary(deps, wo.id) } : {}),
  });
  const hash = sha(md);
  if (hash !== st.art.workpadHash) {
    try {
      await adapter.postWorkpad(ref, md);
      st.art.workpadHash = hash;
      report.posted.push(wo.id);
    } catch (e) {
      failed = true;
      if (e instanceof IntakeError && e.kind === "rate_limited") {
        persist(deps, wo.id, st);
        throw e; // recorded once by the caller
      }
      report.errors.push({ adapter: adapter.name, message: `workpad ${ref}: ${errMsg(e)}` });
    }
  }

  const want = { needsHuman: isHumanGate(wo.state), done: wo.state === "done" };
  const have = st.art.labels ?? { needsHuman: false, done: false };
  const next = { ...have };
  const toggles: Array<[keyof typeof want, string]> = [["needsHuman", LABEL_NEEDS_HUMAN], ["done", LABEL_DONE]];
  for (const [k, name] of toggles) {
    if (want[k] === have[k]) continue;
    try {
      await adapter.setLabel(ref, name, want[k]);
      next[k] = want[k];
    } catch (e) {
      failed = true;
      if (e instanceof IntakeError && e.kind === "rate_limited") {
        st.art.labels = next;
        persist(deps, wo.id, st);
        throw e; // recorded once by the caller
      }
      report.errors.push({ adapter: adapter.name, message: `label ${name} on ${ref}: ${errMsg(e)}` });
    }
  }
  st.art.labels = next;
  if (isTerminal(wo.state) && !failed) st.art.final = true;
  persist(deps, wo.id, st);
}
