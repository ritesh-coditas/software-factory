import type { Counters, EventType, WoState, WorkOrder } from "../schemas/index.ts";
import { TERMINAL_STATES } from "../schemas/index.ts";

/**
 * The work-order state machine. Pure: `decide()` maps (work order, event) -> next state + counter changes.
 * The model never picks the next step; code does. Persistence lives in the store, which calls `decide()`.
 */

export interface Limits {
  maxRework: number;
  maxIntegrationRetries: number;
  maxTestAuthorRetries: number;
  maxSpecRevisions: number;
}
export const DEFAULT_LIMITS: Limits = { maxRework: 3, maxIntegrationRetries: 3, maxTestAuthorRetries: 3, maxSpecRevisions: 3 };

export interface Decision {
  to: WoState;
  counters: Counters;
  /** Set when entering `escalated`. */
  escalationReason?: string;
  /** State to resume to after an escalation (the state we left). */
  resumeState?: WoState | null;
  kind?: WorkOrder["kind"];
  size?: WorkOrder["size"];
}

export class IllegalTransition extends Error {
  constructor(
    public readonly state: WoState,
    public readonly event: EventType,
    detail?: string,
  ) {
    super(`illegal transition: event "${event}" not allowed in state "${state}"${detail ? ` (${detail})` : ""}`);
    this.name = "IllegalTransition";
  }
}

/** Static edge table: which events are valid in which state, and where they lead (before budget guards). */
export const EDGES: Record<WoState, Partial<Record<EventType, WoState>>> = {
  created: { started: "triage", amend_requested: "created" },
  triage: { triage_completed: "spec_drafting" /* or decomposition: handled in decide() */, absorbed: "absorbed", amend_requested: "triage" },
  awaiting_decomposition_approval: { decomposition_approved: "split", decomposition_rejected: "triage", amend_requested: "triage" },
  split: {},
  spec_drafting: { spec_drafted: "awaiting_spec_approval", spec_has_open_questions: "escalated", amend_requested: "spec_drafting" },
  awaiting_spec_approval: { spec_approved: "test_authoring", spec_rejected: "spec_drafting", amend_requested: "spec_drafting" },
  test_authoring: { tests_authored: "exploring", tests_invalid: "test_authoring", tests_untestable: "spec_drafting", amend_requested: "spec_drafting" },
  exploring: { exploration_completed: "planning", amend_requested: "spec_drafting" },
  planning: { plan_validated: "implementing", plan_invalid: "planning", amend_requested: "spec_drafting" },
  implementing: { implementation_completed: "integrating", implementation_failed: "escalated", amend_requested: "spec_drafting" },
  integrating: { integration_passed: "reviewing", integration_failed: "implementing", amend_requested: "spec_drafting" },
  reviewing: { review_passed: "delivering", review_rework: "implementing", review_escalated: "escalated", amend_requested: "spec_drafting" },
  delivering: { delivered: "awaiting_merge", amend_requested: "spec_drafting" },
  awaiting_merge: { merged: "done", merge_rejected: "implementing", amend_requested: "spec_drafting" },
  done: {},
  escalated: { resume: "triage" /* target decided in decide() */, amend_requested: "spec_drafting" },
  cancelled: {},
  absorbed: {},
};

/** `escalate` and `cancel` are valid from every non-terminal state. */
const ANYWHERE: EventType[] = ["escalate", "cancel"];

export function isTerminal(s: WoState): boolean {
  return TERMINAL_STATES.includes(s);
}

/** Events that are legal in `state` (for UIs and for tests). */
export function allowedEvents(state: WoState): EventType[] {
  if (isTerminal(state)) return [];
  // `escalate` is not offered from `escalated` (decide() rejects it: it would overwrite the resume point).
  return [...(Object.keys(EDGES[state]) as EventType[]), ...ANYWHERE.filter((e) => !(e in EDGES[state]) && !(e === "escalate" && state === "escalated"))];
}

export function decide(wo: Pick<WorkOrder, "state" | "counters" | "resumeState">, event: EventType, payload: Record<string, unknown>, limits: Limits = DEFAULT_LIMITS): Decision {
  const { state } = wo;
  const counters: Counters = { ...wo.counters };
  const escalate = (reason: string): Decision => ({ to: "escalated", counters, escalationReason: reason, resumeState: state });

  if (isTerminal(state)) throw new IllegalTransition(state, event, "terminal state");

  if (event === "cancel") return { to: "cancelled", counters };
  if (event === "escalate") {
    if (state === "escalated") throw new IllegalTransition(state, event, "already escalated");
    return escalate(String(payload.reason ?? "unspecified"));
  }

  const target = EDGES[state][event];
  if (!target) throw new IllegalTransition(state, event);

  switch (event) {
    case "triage_completed": {
      const route = payload.route as "single" | "decompose";
      const base: Decision = { to: route === "decompose" ? "awaiting_decomposition_approval" : "spec_drafting", counters, kind: payload.kind as WorkOrder["kind"], size: payload.size as WorkOrder["size"] };
      // A "module" must be decomposed; refuse to push a module through the single-order pipeline.
      if (payload.kind === "module" && route === "single") return escalate("triage classified a module but routed it as a single work order");
      return base;
    }
    case "tests_untestable":
    case "spec_rejected": {
      counters.specRevisions++;
      if (counters.specRevisions > limits.maxSpecRevisions) {
        // Say WHO sent it back and why: "spec rejected N times" made a test author's verdict look like human rejections.
        const latest =
          event === "tests_untestable"
            ? `the test author reported criteria untestable: ${String(payload.reason ?? "")}`
            : `rejected by the reviewer: ${String(payload.feedback ?? "")}`;
        return escalate(`spec sent back ${counters.specRevisions} times since the last approval; latest ${latest.slice(0, 1500)}`);
      }
      return { to: target, counters };
    }
    case "spec_approved":
      // An approved spec closes the drafting loop; a new spec version also deserves a fresh test-authoring budget
      // (earlier tests_invalid were judged against the previous spec).
      return { to: target, counters: { ...counters, specRevisions: 0, testAuthorRetries: 0 } };
    case "tests_invalid": {
      // a provider/network failure (bounded by the stage) is retried without using the budget
      if (payload.transient === true) return { to: target, counters };
      counters.testAuthorRetries++;
      if (counters.testAuthorRetries > limits.maxTestAuthorRetries) return escalate(`acceptance tests invalid after ${counters.testAuthorRetries} attempts: ${String(payload.reason)}`);
      return { to: target, counters };
    }
    case "plan_invalid": {
      // planner retries share the integrationRetries budget
      counters.integrationRetries++;
      if (counters.integrationRetries > limits.maxIntegrationRetries) return escalate(`plan invalid repeatedly: ${String(payload.reason)}`);
      return { to: target, counters };
    }
    case "integration_failed": {
      counters.integrationRetries++;
      if (counters.integrationRetries > limits.maxIntegrationRetries) {
        const why = typeof payload.reason === "string" && payload.reason ? `: ${payload.reason.slice(0, 1500)}` : "";
        return escalate(`integration failed ${counters.integrationRetries} times (${(payload.failedGates as string[]).join(", ")})${why}`);
      }
      return { to: target, counters };
    }
    case "review_rework":
    case "merge_rejected": {
      counters.rework++;
      if (counters.rework > limits.maxRework) {
        const latest = event === "merge_rejected" ? `merge rejected: ${String(payload.feedback ?? "")}` : `review findings: ${((payload.findings as string[] | undefined) ?? []).join(" | ")}`;
        return escalate(`rework budget exhausted (${counters.rework - 1} loops); latest ${latest.slice(0, 1500)}`);
      }
      return { to: target, counters };
    }
    case "resume": {
      if (!wo.resumeState && !payload.to) throw new IllegalTransition(state, event, "no state to resume to");
      const to = (payload.to as WoState | undefined) ?? wo.resumeState!;
      if (to === "escalated" || isTerminal(to)) throw new IllegalTransition(state, event, `cannot resume into ${to}`);
      // A human looked at it: give the loops a fresh budget so the same limit does not instantly re-trigger.
      return { to, counters: { rework: 0, integrationRetries: 0, testAuthorRetries: 0, specRevisions: 0 }, resumeState: null };
    }
    case "spec_has_open_questions":
      return escalate(`spec has open questions: ${(payload.questions as string[]).join(" | ")}`);
    case "implementation_failed":
      return escalate(`task ${String(payload.taskId)} failed: ${String(payload.reason)}`);
    case "review_escalated":
      return escalate(String(payload.reason));
    case "amend_requested": {
      // New content from a human follow-up: the spec/test loops get a fresh budget, and an escalation is cleared (the
      // amendment is what a human decided to do about it). Committed work is kept: see docs/FOLLOWUPS.md.
      // The planning budget too: plans made for the old spec say nothing about the amended one.
      const fresh: Counters = { ...counters, specRevisions: 0, testAuthorRetries: 0, integrationRetries: 0 };
      return { to: target, counters: fresh, resumeState: null };
    }
    default:
      return { to: target, counters };
  }
}
