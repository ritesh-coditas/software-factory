import { DEFAULT_LIMITS } from "../core/machine.ts";
import type { GateResult, ReviewVerdict } from "../schemas/index.ts";
import { clip, modelsUsed, totalUsage } from "./common.ts";
import { classifyText } from "./policy.ts";
import { redactSecrets } from "./receipt.ts";
import { ARTIFACT, type IntegrationArtifact, type PipelineDeps } from "./types.ts";

/**
 * What a human needs when a work order escalates (Gas Town escalation ladder): why, where it stopped, what failed, who
 * was tried, what it cost, and CONCRETE next steps chosen by reason pattern. Pure read of the store; never throws,
 * secret-redacted, always under MAX_REPORT_CHARS.
 */

export interface EscalationReport {
  markdown: string;
  summary: string;
  suggestedActions: string[];
  labels: string[];
}

export const MAX_REPORT_CHARS = 8000;
const HARD_CAP = 7700;
const LAST_EVENTS = 10;
const MAX_ATTEMPT_ROWS = 4;
const MAX_GATES_PER_ROW = 3;

/** Redacts BEFORE any clipping so a clip can never cut a secret in half and leave a fragment. */
const oneLine = (s: unknown): string => redactSecrets(String(s ?? "")).replace(/\s+/g, " ").trim();
const isFailing = (g: { status?: string; required?: boolean; baselineBroken?: boolean }): boolean => (g.status === "fail" || g.status === "error") && g.required !== false && g.baselineBroken !== true;

interface Advice {
  id: string;
  actions: string[];
}

export function advise(woId: string, reason: string, resumeState: string, counters: { testAuthorRetries: number; integrationRetries: number; rework: number }, cause?: string): Advice {
  const r = reason.toLowerCase();
  const resume = (to?: string): string => `intent resume ${woId}${to ? ` --to ${to}` : ""}`;
  const stay = `${resume()} (continues at ${resumeState})`;
  // A cause class recorded by the stage beats guessing from the reason text.
  switch (cause) {
    case "tests_broken":
      return {
        id: "tests-broken",
        actions: [
          "The locked acceptance tests themselves are the problem (errors only inside them, or they pass only on code laid out against the repository's formatter), and no coder may edit them. Another implementation round cannot fix this.",
          `Re-author the tests: \`${resume("test_authoring")} --note "<what was wrong with the tests>"\`.`,
        ],
      };
    case "repeated_failure":
      return {
        id: "repeated-failure",
        actions: [
          "Two rounds failed in exactly the same way, so the run stopped instead of spending another round. Read the last attempt's gate output in this report.",
          `If the plan or whitelist is the problem: \`${resume("planning")} --note "<guidance>"\`; if the coder needs a hint: \`${resume("implementing")} --note "<hint>"\`.`,
        ],
      };
    case "explore_exhausted":
      return {
        id: "explore-exhausted",
        actions: [
          "The coder spent its exploration budget reading without editing. Usually the task is under-specified or the right file is not in the whitelist.",
          `Name the file(s) and the change: \`${resume("implementing")} --note "<edit X in file Y>"\`, or re-plan with \`${resume("planning")}\`.`,
        ],
      };
    case "environment":
      return {
        id: "environment",
        actions: ["A model could not be used (missing key, region or unknown model id). Fix the environment (`intent roles` shows what is missing).", `Then \`${stay}\`.`],
      };
    case "provider":
      return { id: "provider-transient", actions: ["Every candidate failed on provider errors (network / rate limit / 5xx). Check connectivity or quota.", `Then \`${stay}\`.`] };
    default:
      break;
  }
  if (/open questions/.test(r)) {
    return {
      id: "spec-questions",
      actions: [`Answer the open questions on the ticket (or add the answers to the intent text), then run \`${resume("spec_drafting")}\`.`],
    };
  }
  if (/baseline/.test(r)) {
    return {
      id: "baseline-broken",
      actions: ["The repo baseline is broken (checks already fail on the untouched base). Fix the baseline on the default branch and re-onboard the repo so the baseline is re-recorded.", `Then \`${stay}\`.`],
    };
  }
  if (/cross-family|no reviewer|reviewer model/.test(r)) {
    return {
      id: "no-reviewer",
      actions: [
        "No reviewer model from a different family than the coders is available. Configure reviewer models of another family (pipeline config `roles.reviewer`, or add one to models.json), because a model must not grade its own family.",
        `Then \`${resume("reviewing")}\`.`,
      ],
    };
  }
  if (/acceptance tests invalid|tests invalid|not red|red on base|test author/.test(r)) {
    return {
      id: "tests-invalid",
      actions: [
        `Acceptance tests were rejected ${counters.testAuthorRetries}x. The acceptance criteria are probably vague, contradictory or untestable: consider editing the spec / acceptance criteria (or the intent) to be concrete and checkable, then \`${resume("spec_drafting")}\`.`,
        "If the repo has no runnable test command, fix that first and re-onboard.",
      ],
    };
  }
  if (/plan invalid/.test(r)) {
    return {
      id: "plan-invalid",
      actions: [`The planner kept producing invalid plans. Make the spec's affected areas name real files and keep each criterion small, then \`${resume("planning")}\` (or \`${resume("spec_drafting")}\` to rewrite the spec).`],
    };
  }
  if (/rebase|merge conflict|conflicts? (in|with)\b/.test(r)) {
    return {
      id: "merge-conflict",
      actions: [`Rebase the factory branch onto the latest default branch by hand and resolve the conflicts (the branch name is in \`intent show\`), then run \`${resume("delivering")}\`.`],
    };
  }
  if (/delivery (gates )?failed/.test(r)) {
    return { id: "delivery-failed", actions: ["Delivery gates failed after the rebase: inspect the gate failures below, fix the cause on the branch.", `Then \`${resume("delivering")}\`.`] };
  }
  if (/rework budget|review .* verdict|review failed/.test(r)) {
    return {
      id: "review",
      actions: [
        "Read the review findings below. If they are right, fix the cause in the spec or plan and re-plan; if they are wrong, finish the change by hand on the branch.",
        `Re-plan with \`${resume("planning")}\`.`,
      ],
    };
  }
  if (/task .* failed|no candidate passed|implement/.test(r)) {
    return {
      id: "implementation-failed",
      actions: [
        `Implementation failed: split the task into smaller ones (narrow the spec/intent to one concern) or re-plan with \`${resume("planning")}\`.`,
        "Check the gate failures below: a recurring build/typecheck failure usually points at the environment or baseline rather than the model.",
      ],
    };
  }
  if (/integration (failed|crashed)/.test(r)) {
    return {
      id: "integration-failed",
      actions: [
        `Integration failed (${counters.integrationRetries} retries). Reproduce the failing gates below in the integration worktree; fix the environment/baseline or the plan.`,
        `Then \`${resume("implementing")}\` or \`${resume("planning")}\`.`,
      ],
    };
  }
  if (/spec rejected/.test(r)) {
    return { id: "spec-rejected", actions: [`The spec was rejected repeatedly. Rewrite the intent with concrete examples, then \`${resume("spec_drafting")}\`.`] };
  }
  const cls = classifyText(reason);
  if (cls === "provider_auth" || cls === "model_not_found" || cls === "provider_rate_limit" || cls === "provider_server_error" || cls === "provider_network" || /model failed/.test(r)) {
    return { id: "provider", actions: [`A model/provider problem stopped the run (${cls}). Verify API keys and model ids (models.json) and the provider's status, then \`${stay}\`.`] };
  }
  if (/crashed|unexpected|unusable/.test(r)) {
    return { id: "internal-error", actions: ["The factory itself hit an unexpected error: check the factory log / transcripts and report a bug if it reproduces.", `Then \`${stay}\`.`] };
  }
  return { id: "other", actions: [`Read the reason and the recent events below, fix the cause, then \`${stay}\`.`] };
}

function section(title: string, lines: string[]): string {
  return `## ${title}\n${lines.length ? lines.join("\n") : "- (none)"}`;
}

function notFound(woId: string): EscalationReport {
  const id = redactSecrets(oneLine(woId)).slice(0, 80);
  return {
    markdown: `# Escalation: ${id}\n\nWork order not found in the store.`,
    summary: `Work order ${id} was not found.`,
    suggestedActions: ["Check the work order id (`intent list`)."],
    labels: ["needs-human", "factory-escalated"],
  };
}

export function buildEscalationReport(deps: PipelineDeps, woId: string): EscalationReport {
  try {
    const wo = deps.store.getWorkOrder(woId);
    if (!wo) return notFound(woId);
    const events = deps.store.listEvents(woId);
    const escalatedNow = wo.state === "escalated";
    const lastEsc = [...events].reverse().find((e) => e.toState === "escalated");
    const reason = oneLine(wo.escalationReason ?? (lastEsc?.payload?.reason as string | undefined) ?? (escalatedNow ? "unspecified" : ""));
    const stateLeft = wo.resumeState ?? lastEsc?.fromState ?? wo.state;
    const failedEv = [...events].reverse().find((e) => e.type === "implementation_failed");
    const cause = lastEsc && failedEv && failedEv.seq <= lastEsc.seq && typeof failedEv.payload?.cause === "string" ? (failedEv.payload.cause as string) : undefined;
    const advice = advise(woId, reason, stateLeft, wo.counters, cause);
    const actions = [...advice.actions, `To abandon it: \`intent cancel ${woId} --reason "<why>"\`.`];

    // ---- header
    const head: string[] = [`# Escalation: ${wo.id} - ${oneLine(wo.title).slice(0, 120)}`, ""];
    head.push(`- Repo: ${wo.repoId}`);
    head.push(escalatedNow ? `- Status: escalated (needs a human); it left state \`${stateLeft}\`; resume target: \`${wo.resumeState ?? stateLeft}\`` : `- Status: not currently escalated (state \`${wo.state}\`); showing the last known problem`);
    if (lastEsc) head.push(`- Escalated at: ${lastEsc.at}`);
    head.push(`- Reason: ${clip(reason || "(none recorded)", 600)}`);
    if (cause) head.push(`- Cause: ${cause}`);

    // ---- counters vs budgets
    const c = wo.counters;
    const counters = (
      [
        ["rework", c.rework, DEFAULT_LIMITS.maxRework],
        ["integrationRetries", c.integrationRetries, DEFAULT_LIMITS.maxIntegrationRetries],
        ["testAuthorRetries", c.testAuthorRetries, DEFAULT_LIMITS.maxTestAuthorRetries],
        ["specRevisions", c.specRevisions, DEFAULT_LIMITS.maxSpecRevisions],
      ] as const
    ).map(([k, v, max]) => `- ${k}: ${v} / ${max}${v > max ? " (budget exceeded)" : ""}`);

    // ---- gate failures
    const gateLines: string[] = [];
    const integ = deps.store.getArtifact<IntegrationArtifact>(woId, ARTIFACT.integration)?.body;
    const integGates: GateResult[] = Array.isArray(integ?.gates) ? integ!.gates : [];
    for (const g of integGates.filter((x) => x.status === "fail" || x.status === "error")) {
      gateLines.push(`- integration gate \`${g.name}\` ${g.status}${g.exitCode !== undefined && g.exitCode !== null ? ` (exit ${g.exitCode})` : ""}${g.baselineBroken ? " [already broken on base]" : ""}${g.detail ? `: ${clip(oneLine(g.detail), 300)}` : ""}`);
      if (g.outputTail) gateLines.push("  ```", ...clip(redactSecrets(g.outputTail).trim(), 600).split("\n").map((l) => `  ${l}`), "  ```");
    }
    const attempts = deps.store.listAttempts(woId);
    const rows: string[] = [];
    for (const a of [...attempts].reverse()) {
      if (rows.length >= MAX_ATTEMPT_ROWS) break;
      const gates = (a.detail as { gates?: Array<{ name?: string; status?: string; required?: boolean; detail?: string; baselineBroken?: boolean; outputTail?: string }> } | undefined)?.gates;
      if (!Array.isArray(gates)) continue;
      const bad = gates.filter(isFailing).slice(0, MAX_GATES_PER_ROW);
      if (bad.length === 0) continue;
      rows.push(`- ${a.taskId}/${a.candidateId} (${a.model}, ${a.status}): ${bad.map((g) => `${g.name} ${g.status}${g.detail ? ` - ${clip(oneLine(g.detail), 160)}` : ""}${g.outputTail ? ` | output: ${clip(oneLine(g.outputTail.slice(-300)), 300)}` : ""}`).join("; ")}`);
    }
    gateLines.push(...rows);

    // ---- review
    const review = deps.store.getArtifact<ReviewVerdict>(woId, ARTIFACT.review)?.body;
    const reviewLines = (review?.findings ?? []).slice(0, 8).map((f) => `- ${f.severity}: ${f.file ? `${f.file}: ` : ""}${clip(oneLine(f.message), 200)}`);
    if (review && review.verdict) reviewLines.unshift(`- verdict: ${review.verdict}`);

    // ---- models + cost
    const models = [...new Set([...modelsUsed(deps, woId), ...(integ?.coderModels ?? [])])];
    const u = totalUsage(deps, woId);
    const modelLines = [`- Models tried: ${models.length ? `${models.slice(0, 8).join(", ")}${models.length > 8 ? ` (+${models.length - 8} more)` : ""}` : "(none)"}`, `- Cost so far: $${u.usd.toFixed(4)} (${u.tokensIn} tokens in, ${u.tokensOut} out)`];

    // ---- events
    const eventLines = events.slice(-LAST_EVENTS).map((e) => `- #${e.seq} ${e.type} (${e.fromState ?? "-"} -> ${e.toState ?? "-"}, ${e.actor}) ${clip(oneLine(JSON.stringify(e.payload ?? {})), 160)}`);

    let md = [
      head.join("\n"),
      section("Suggested actions", actions.map((a, i) => `${i + 1}. ${a}`)),
      section("Counters vs budgets", counters),
      section("Gate failures", gateLines),
      section("Review findings", reviewLines),
      section("Models and cost", modelLines),
      section(`Last ${LAST_EVENTS} events`, eventLines),
    ].join("\n\n");
    md = redactSecrets(md);
    if (md.length > HARD_CAP) md = `${md.slice(0, HARD_CAP).replace(/\s+$/, "")}\n...(report truncated)`;

    const summary = redactSecrets(`${wo.id} "${oneLine(wo.title).slice(0, 80)}" ${escalatedNow ? `escalated at ${stateLeft}` : `is in ${wo.state}`}: ${clip(reason || "no reason recorded", 200)}`).slice(0, 380);
    return {
      markdown: md,
      summary,
      suggestedActions: actions.map((a) => redactSecrets(a)),
      labels: ["needs-human", "factory-escalated", `escalation:${advice.id}`],
    };
  } catch (e) {
    const msg = redactSecrets(clip(e instanceof Error ? e.message : String(e), 200));
    return {
      markdown: `# Escalation: ${redactSecrets(oneLine(woId)).slice(0, 80)}\n\nThe report could not be built: ${msg}\n\nInspect the work order with \`intent show ${oneLine(woId).slice(0, 80)}\`.`,
      summary: `Escalation report for ${redactSecrets(oneLine(woId)).slice(0, 80)} failed to build.`,
      suggestedActions: [`Inspect the work order with \`intent show ${oneLine(woId).slice(0, 80)}\`.`],
      labels: ["needs-human", "factory-escalated"],
    };
  }
}
