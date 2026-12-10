import { classifyError } from "../models/failure.ts";
import { isBlockingFailure } from "../gates/defs.ts";
import type { GateResult } from "../schemas/index.ts";
import type { FailureReason, WorkerResult } from "../worker/types.ts";
import type { JsonErrorKind } from "./types.ts";

/**
 * Failure taxonomy -> policy. Pure, table-driven, no I/O. The model never decides what to do after a failure: the
 * orchestrator/stages classify the failure into a FailureClass and ask `actionFor` for the next step.
 *
 * Vocabulary:
 *  - attempt: 1-based count of failures of THIS class already seen on the current unit of work (1 = first failure).
 *  - modelsTried / modelsAvailable: distinct models used so far on this unit (including the current one) / models that
 *    could still be used. `switch_model` is only ever returned while modelsTried < modelsAvailable.
 */

export const ALL_FAILURE_CLASSES = [
  "provider_auth",
  "provider_rate_limit",
  "provider_server_error",
  "provider_network",
  "model_not_found",
  "context_overflow",
  "timeout",
  "budget",
  "stalled",
  "contract_no_submit",
  "empty_output",
  "invalid_json",
  "gate_build",
  "gate_typecheck",
  "gate_lint",
  "gate_test",
  "gate_acceptance",
  "scope_violation",
  "no_change",
  "merge_conflict",
  "unknown",
] as const;
export type FailureClass = (typeof ALL_FAILURE_CLASSES)[number];

export type PolicyAction = "retry" | "retry_with_feedback" | "switch_model" | "replan" | "escalate";
export interface PolicyDecision {
  action: PolicyAction;
  backoffMs?: number;
  reason: string;
}
export interface PolicyContext {
  attempt: number;
  modelsTried: number;
  modelsAvailable: number;
}

/* ------------------------------------------------------------------ */
/* classification                                                      */
/* ------------------------------------------------------------------ */

const REASON_TO_CLASS: Record<Exclude<FailureReason, "none">, FailureClass> = {
  contract_no_submit: "contract_no_submit",
  budget_turns: "budget",
  budget_tokens: "budget",
  timeout: "timeout",
  stalled_repeat: "stalled",
  stalled_no_tools: "stalled",
  provider_auth: "provider_auth",
  provider_rate_limit: "provider_rate_limit",
  provider_server_error: "provider_server_error",
  provider_network: "provider_network",
  model_not_found: "model_not_found",
  context_overflow: "context_overflow",
  empty_output: "empty_output",
  unknown: "unknown",
};

/**
 * Class of a failed worker run. Order: the worker's own failure reason, then its status, then ground-truth checks
 * (scope violations, nothing changed). A clean successful run has no failure class and yields "unknown": only call
 * this for runs that already failed.
 */
export function classifyWorkerFailure(r: Pick<WorkerResult, "status" | "failure" | "scopeViolations" | "changedFiles">): FailureClass {
  if (r.failure && r.failure !== "none") return REASON_TO_CLASS[r.failure] ?? "unknown";
  switch (r.status) {
    case "no_submit":
      return "contract_no_submit";
    case "budget_exceeded":
      return "budget";
    case "timeout":
      return "timeout";
    case "stalled":
      return "stalled";
    case "error":
      return "unknown";
    default:
      break;
  }
  if ((r.scopeViolations?.length ?? 0) > 0) return "scope_violation";
  if ((r.changedFiles?.length ?? 0) === 0) return "no_change";
  return "unknown";
}

function gateClass(name: string): FailureClass {
  const n = name.toLowerCase();
  switch (n) {
    case "build":
      return "gate_build";
    case "typecheck":
      return "gate_typecheck";
    case "lint":
      return "gate_lint";
    case "test":
      return "gate_test";
    case "acceptance":
    case "red_on_base":
      return "gate_acceptance";
    case "scope":
    case "diff_size":
      return "scope_violation";
    case "head_advanced":
      return "no_change";
    case "worker":
      return "unknown";
    default:
      break;
  }
  if (/accept/.test(n)) return "gate_acceptance";
  if (/type|tsc/.test(n)) return "gate_typecheck";
  if (/lint/.test(n)) return "gate_lint";
  if (/test/.test(n)) return "gate_test";
  if (/build|compile/.test(n)) return "gate_build";
  return "unknown";
}

/** Classes of the blocking gate failures (required, failed/errored, not pre-existing on the base). Deduped, in gate order. */
export function classifyGates(gates: GateResult[]): FailureClass[] {
  const out: FailureClass[] = [];
  for (const g of gates ?? []) {
    if (!isBlockingFailure(g)) continue;
    const c = gateClass(g.name);
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

/** LLM-client (JSON stage) error kind -> class. */
export function classifyJsonError(kind: JsonErrorKind): FailureClass {
  switch (kind) {
    case "invalid_json":
    case "schema":
      return "invalid_json";
    case "auth":
      return "provider_auth";
    case "rate_limit":
      return "provider_rate_limit";
    case "timeout":
      return "timeout";
    case "transport":
      return "provider_network";
    case "unknown_model":
      return "model_not_found";
    default:
      return "unknown";
  }
}

/** Best-effort class of a free-text reason (escalation reasons, error messages). */
export function classifyText(text: string | undefined): FailureClass {
  if (!text) return "unknown";
  if (/rebase.*conflict|merge conflict|conflicts? (in|with)\b/i.test(text)) return "merge_conflict";
  const r = classifyError(text);
  return r === "none" ? "unknown" : (REASON_TO_CLASS[r] ?? "unknown");
}

/* ------------------------------------------------------------------ */
/* policy table                                                        */
/* ------------------------------------------------------------------ */

interface Rule {
  /** Action for attempts 1..times. */
  first: PolicyAction;
  /** How many attempts get `first` (0 = never; go straight to `after`). */
  times: number;
  /** Exponential backoff for `retry`: base * 2^(attempt-1), capped. */
  backoff?: { baseMs: number; maxMs: number };
  /** After `first` is used up: try another model when one is left, otherwise (or when "escalate") hand to a human. */
  after: "switch_model" | "escalate";
  why: string;
}

const MAX_BACKOFF_MS = 60_000;

export const POLICY_TABLE: Readonly<Record<FailureClass, Rule>> = {
  provider_auth: { first: "escalate", times: 0, after: "escalate", why: "authentication failed: a config problem (bad or missing API key); retrying only burns money" },
  model_not_found: { first: "escalate", times: 0, after: "escalate", why: "model not found: a config problem (wrong model id); fix models.json" },
  provider_rate_limit: { first: "retry", times: 2, backoff: { baseMs: 2000, maxMs: MAX_BACKOFF_MS }, after: "switch_model", why: "rate limited" },
  provider_server_error: { first: "retry", times: 2, backoff: { baseMs: 1000, maxMs: MAX_BACKOFF_MS }, after: "switch_model", why: "provider server error" },
  provider_network: { first: "retry", times: 2, backoff: { baseMs: 1000, maxMs: MAX_BACKOFF_MS }, after: "switch_model", why: "network error talking to the provider" },
  context_overflow: { first: "replan", times: 2, after: "escalate", why: "context window exceeded: the task is too big, make it smaller" },
  timeout: { first: "retry", times: 1, after: "switch_model", why: "timed out" },
  budget: { first: "switch_model", times: 0, after: "switch_model", why: "worker ran out of turns/tokens" },
  stalled: { first: "switch_model", times: 0, after: "switch_model", why: "worker stalled (repeating itself / not using tools)" },
  contract_no_submit: { first: "switch_model", times: 0, after: "switch_model", why: "worker ended without submitting a result" },
  empty_output: { first: "retry", times: 1, after: "switch_model", why: "model returned empty output" },
  invalid_json: { first: "retry_with_feedback", times: 2, after: "switch_model", why: "model output was not valid JSON for the schema" },
  gate_build: { first: "retry_with_feedback", times: 3, after: "switch_model", why: "build gate failed" },
  gate_typecheck: { first: "retry_with_feedback", times: 3, after: "switch_model", why: "typecheck gate failed" },
  gate_lint: { first: "retry_with_feedback", times: 3, after: "switch_model", why: "lint gate failed" },
  gate_test: { first: "retry_with_feedback", times: 3, after: "switch_model", why: "test gate failed" },
  gate_acceptance: { first: "retry_with_feedback", times: 3, after: "switch_model", why: "acceptance tests still failing" },
  scope_violation: { first: "retry_with_feedback", times: 3, after: "switch_model", why: "change went outside the allowed scope or diff size" },
  no_change: { first: "retry_with_feedback", times: 1, after: "switch_model", why: "worker changed nothing" },
  merge_conflict: { first: "escalate", times: 0, after: "escalate", why: "merge/rebase conflict needs a human" },
  unknown: { first: "retry", times: 1, after: "switch_model", why: "unclassified failure" },
};

const int = (n: unknown, fallback: number): number => (typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : fallback);

/** Next step after a failure of class `cls`. Pure and total: nonsense input never throws and always terminates in `escalate`. */
export function actionFor(cls: FailureClass, ctx: PolicyContext): PolicyDecision {
  const attempt = Math.max(1, int(ctx?.attempt, 1));
  const tried = Math.max(0, int(ctx?.modelsTried, 1));
  const available = Math.max(0, int(ctx?.modelsAvailable, 1));
  const canSwitch = tried < available;
  const rule = POLICY_TABLE[cls];
  if (!rule) return { action: "escalate", reason: `unrecognised failure class "${String(cls)}"` };

  if (attempt <= rule.times) {
    if (rule.first === "retry") {
      const backoffMs = rule.backoff ? Math.min(rule.backoff.maxMs, rule.backoff.baseMs * 2 ** Math.min(attempt - 1, 16)) : undefined;
      return { action: "retry", ...(backoffMs ? { backoffMs } : {}), reason: `${rule.why}: retry (attempt ${attempt}/${rule.times})` };
    }
    return { action: rule.first, reason: `${rule.why}: ${rule.first.replace(/_/g, " ")} (attempt ${attempt}/${rule.times})` };
  }
  if (rule.first === "escalate" || rule.after === "escalate") return { action: "escalate", reason: rule.why };
  if (canSwitch) return { action: "switch_model", reason: `${rule.why}: switch to another model (${tried}/${available} tried)` };
  return { action: "escalate", reason: `${rule.why}: no other model left to try (${tried}/${available} tried)` };
}

/** Worker failures that are about the provider, not about the patch: retried / model-switched inside one candidate. */
export const INFRA_WORKER_CLASSES: readonly FailureClass[] = ["provider_rate_limit", "provider_server_error", "provider_network"];

/* ------------------------------------------------------------------ */
/* wiring table: who acts on each failure class                        */
/* ------------------------------------------------------------------ */

/**
 * The places that actually execute a policy decision:
 *  - llm_transport:  llm.ts `completeJson` transport errors (retry with backoff on the same model, next model in the chain, give up)
 *  - llm_repair:     llm.ts JSON repair loop (bad/invalid JSON: retry with the validation problem as feedback, then next model)
 *  - worker_infra:   implement.ts `runCandidate` provider failures of a coder run (retry with backoff, switch coder model in the same worktree, give up)
 *  - ranking:        implement.ts scores the candidate as failed (disqualified); best-of-N across other models/candidates takes over
 *  - round_feedback: implement.ts next round gets the best candidate's gate output as feedback (<= maxFixRounds)
 *  - no_progress:    implement.ts `detectNoProgress` stops the rounds and escalates as "likely infeasible or ambiguous"
 *  - abort_check:    implement.ts `shouldAbortWorkOrder` after a round (config problems / provider down)
 *  - escalate_only:  nothing retries: a stage escalates to a human (reason is classified for the escalation report)
 */
export const WIRING_SITES = ["llm_transport", "llm_repair", "worker_infra", "ranking", "round_feedback", "no_progress", "abort_check", "escalate_only"] as const;
export type WiringSite = (typeof WIRING_SITES)[number];

/** Policy actions each wiring site is able to carry out. `actionFor` must never return anything else for a class wired to that site. */
export const SITE_ACTIONS: Readonly<Record<WiringSite, readonly PolicyAction[]>> = {
  llm_transport: ["retry", "switch_model", "escalate"],
  llm_repair: ["retry", "retry_with_feedback", "switch_model", "escalate"],
  worker_infra: ["retry", "switch_model", "escalate"],
  ranking: ["retry_with_feedback", "switch_model", "escalate", "retry"],
  round_feedback: ["retry_with_feedback", "switch_model", "escalate", "retry"],
  no_progress: ["escalate"],
  abort_check: ["escalate"],
  escalate_only: ["escalate"],
};

export interface WiringEntry {
  sites: readonly WiringSite[];
  note: string;
}

/** EVERY failure class -> the wired site(s) that act on it. Checked by test/policy-wiring.test.ts (a new class without an entry fails the build). */
export const WIRING: Readonly<Record<FailureClass, WiringEntry>> = {
  provider_auth: { sites: ["llm_transport", "abort_check"], note: "llm.ts fails the call without retrying; a round where every candidate has this class aborts the work order" },
  provider_rate_limit: { sites: ["llm_transport", "worker_infra", "abort_check"], note: "backoff retry, then next model; worker runs likewise inside one candidate; >=3 candidates all unavailable aborts" },
  provider_server_error: { sites: ["llm_transport", "worker_infra", "abort_check"], note: "same handling as provider_rate_limit (retry, switch, abort)" },
  provider_network: { sites: ["llm_transport", "worker_infra", "abort_check"], note: "same handling as provider_rate_limit (retry, switch, abort)" },
  model_not_found: { sites: ["abort_check"], note: "config problem: a round where every candidate has this class aborts the work order (llm.ts rejects unknown providers before calling)" },
  context_overflow: { sites: ["ranking", "round_feedback"], note: "KNOWN GAP: the table says `replan`, which no site executes; the candidate is scored failed and the next round retries (bounded by maxFixRounds)" },
  timeout: { sites: ["llm_transport", "ranking", "round_feedback"], note: "llm.ts retries once then switches model; a timed-out worker is scored failed and the round gets feedback" },
  budget: { sites: ["ranking", "round_feedback"], note: "worker out of turns/tokens: candidate disqualified; the other candidate (other model) and the next round take over" },
  stalled: { sites: ["ranking", "round_feedback"], note: "worker stalled: candidate disqualified, same handling as budget" },
  contract_no_submit: { sites: ["ranking", "round_feedback"], note: "as budget (changes made without a submit are still disqualified)" },
  empty_output: { sites: ["llm_repair", "ranking", "round_feedback"], note: "llm.ts treats an empty reply as a repairable invalid reply; an empty worker run is scored failed" },
  invalid_json: { sites: ["llm_repair"], note: "llm.ts repair loop: re-ask with the validation problem, then the next model, then fail the call" },
  gate_build: { sites: ["ranking", "round_feedback", "no_progress"], note: "candidate disqualified; best candidate's output is fed back; the same failure again escalates" },
  gate_typecheck: { sites: ["ranking", "round_feedback", "no_progress"], note: "same handling as gate_build (disqualify, feed back, escalate on repeat)" },
  gate_lint: { sites: ["ranking", "round_feedback", "no_progress"], note: "same handling as gate_build (disqualify, feed back, escalate on repeat)" },
  gate_test: { sites: ["ranking", "round_feedback", "no_progress"], note: "as gate_build; newly passing tests count as progress" },
  gate_acceptance: { sites: ["ranking", "round_feedback", "no_progress"], note: "required on the last unit of a plan; as gate_test" },
  scope_violation: { sites: ["ranking", "round_feedback", "no_progress"], note: "candidate disqualified; edits ONLY outside scope by every candidate escalates" },
  no_change: { sites: ["ranking", "round_feedback", "no_progress"], note: "candidate disqualified; every candidate changing nothing escalates" },
  merge_conflict: { sites: ["escalate_only"], note: "deliver stage escalates a rebase conflict; the escalation report classifies it" },
  unknown: { sites: ["ranking", "round_feedback"], note: "unclassified worker failure: scored failed, next round gets feedback (llm.ts never produces it: every transport kind is classified)" },
};

const CONFIG_CLASSES: readonly FailureClass[] = ["provider_auth", "model_not_found"];
const TRANSIENT_CLASSES: readonly FailureClass[] = ["provider_rate_limit", "provider_server_error", "provider_network"];

/**
 * Whole-work-order abort check over the failure classes of every candidate/call that just failed.
 * Returns a reason when continuing is pointless: every candidate failed for a config reason (auth / unknown model),
 * or >= 3 candidates all failed because the provider is unreachable. `undefined` = carry on.
 */
export function shouldAbortWorkOrder(classes: FailureClass[]): string | undefined {
  if (!classes || classes.length === 0) return undefined;
  if (classes.every((c) => CONFIG_CLASSES.includes(c))) {
    return `every candidate failed with a configuration problem (${[...new Set(classes)].join(", ")}): check API keys and model ids in the provider config`;
  }
  if (classes.length >= 3 && classes.every((c) => TRANSIENT_CLASSES.includes(c))) {
    return `every candidate failed because the provider is unavailable (${[...new Set(classes)].join(", ")}): wait for the provider, then resume`;
  }
  return undefined;
}
