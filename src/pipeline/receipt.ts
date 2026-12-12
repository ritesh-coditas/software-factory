import type { GateResult, Receipt, ReviewVerdict, Spec } from "../schemas/index.ts";

/**
 * Human-readable PR receipt (gstack-style): what was asked, what proves it, what it cost, how to merge.
 * Pure string rendering: no I/O, no env access beyond the secret redaction table.
 */

/* ------------------------------------------------------------------ */
/* Secret redaction                                                    */
/* ------------------------------------------------------------------ */

const MASK = "***";

/** Standalone token shapes (provider prefixes). Git shas / plain hex are deliberately NOT matched. */
const TOKEN_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, // JWT
  /\bsk-[A-Za-z0-9_-]{8,}/g, // OpenAI / Anthropic style
  /\bnvapi-[A-Za-z0-9_-]{8,}/g, // NVIDIA
  /\bgithub_pat_[A-Za-z0-9_]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{12,}/g,
];

const BEARER = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{6,}/gi;
const LABELED = /([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|key|token|secret|passw(?:or)?d|passwd|pwd|credential|authorization)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)([A-Za-z0-9+/=_.~-]{8,})/gi;

const ENV_SECRET_NAME = /(KEY|TOKEN|SECRET|PASSW(OR)?D|CREDENTIAL|AUTH|COOKIE|SESSION)/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Values of secret-looking env vars (>= 8 chars) so an echoed key is masked even without a recognisable shape. */
function envSecretValues(): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v && v.length >= 8 && ENV_SECRET_NAME.test(k)) out.push(v);
  }
  return out.sort((a, b) => b.length - a.length);
}

/**
 * Mask anything resembling an API key / bearer token / password. Conservative on purpose: it errs towards
 * masking, but never touches 40-char git shas or plain numbers.
 */
export function redactSecrets(text: string): string {
  let s = text;
  for (const v of envSecretValues()) s = s.replace(new RegExp(escapeRe(v), "g"), MASK);
  for (const re of TOKEN_SHAPES) s = s.replace(re, MASK);
  s = s.replace(BEARER, (_m, scheme: string, ws: string) => `${scheme}${ws}${MASK}`);
  s = s.replace(LABELED, (m: string, label: string, sep: string, value: string) => {
    if (value === MASK) return m;
    // A label whose value is a short plain word ("password: required") is prose, not a secret.
    const looksSecret = value.length >= 12 || /\d/.test(value) || /[+/=_~]/.test(value);
    return looksSecret ? `${label}${sep}${MASK}` : m;
  });
  return s;
}

/* ------------------------------------------------------------------ */
/* Receipt rendering                                                   */
/* ------------------------------------------------------------------ */

export interface ReceiptCriterion {
  id: string;
  given: string;
  when: string;
  then: string;
}
export interface ReceiptReviewCheck {
  name: string;
  verdict: string;
  summary?: string;
}
export interface ReceiptAttempt {
  label: string;
  model: string;
  status: string;
  tokensIn: number;
  tokensOut: number;
  usd: number;
}
export interface ReceiptExtra {
  spec?: Spec;
  /** Used when `spec` is absent. */
  acceptanceCriteria?: ReceiptCriterion[];
  /** Overrides `r.review` when given. */
  review?: ReviewVerdict;
  reviewChecks?: ReceiptReviewCheck[];
  /** Tail of the red-on-base run of the acceptance tests (evidence the tests failed before the fix). */
  redEvidence?: string;
  attemptsSummary?: ReceiptAttempt[];
  warnings?: string[];
  /** The environment the gates ran in: toolchain versions, linked dirs, base gate status (install mode). */
  environment?: { toolchain: Record<string, string>; links: string[]; setupCmd: string; warnings: string[]; baseGates?: Record<string, { status: string; diagnostics?: number }> };
  humanNextSteps: string[];
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function fenced(s: string): string[] {
  return ["~~~~text", redactSecrets(s.trimEnd()), "~~~~"];
}

function fmtDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function fmtUsd(usd: number): string {
  return usd > 0 ? `$${usd.toFixed(4)}` : "n/a (cost unknown: no price data was recorded for the models used)";
}

function gateRow(g: GateResult): string {
  const flags = [g.baselineBroken ? "baselineBroken (already failing on base)" : ""].filter(Boolean).join("; ");
  return `| ${cell(g.name)} | ${g.required ? "yes" : "no"} | ${g.status} | ${fmtDuration(g.durationMs)} | ${flags || "no"} |`;
}

export function renderReceiptMarkdown(r: Receipt, extra: ReceiptExtra): string {
  const L: string[] = [];
  const push = (...xs: string[]) => L.push(...xs);

  push(`# Receipt: ${r.title}`, "", `Work order: \`${r.workOrderId}\`  `, `Repository: \`${r.repoId}\`  `, `Created: ${r.createdAt}`, "");
  push("## Branch", "", `- Delivery branch: \`${r.branch}\``, `- Base (client default-branch tip at delivery): \`${r.baseSha}\``, `- Head: \`${r.headSha}\``, "");

  // Spec
  if (r.followUp) {
    push("## Follow-up", "");
    if (r.followUp.note) push(`- ${r.followUp.note}`);
    for (const a of r.followUp.amendments ?? []) push(`- Amended by follow-up \`${a.fromWo}\`: ${a.title}`);
    push("");
  }
  push("## Spec", "");
  push(extra.spec ? redactSecrets(extra.spec.problem) : redactSecrets(r.specSummary), "");
  const criteria: ReceiptCriterion[] = extra.spec?.acceptance ?? extra.acceptanceCriteria ?? [];
  if (criteria.length) {
    push("### Acceptance criteria", "");
    for (const c of criteria) push(`- **${c.id}** Given ${redactSecrets(c.given)}, when ${redactSecrets(c.when)}, then ${redactSecrets(c.then)}`);
    push("");
  }
  if (extra.spec?.outOfScope.length) push("Out of scope:", ...extra.spec.outOfScope.map((o) => `- ${redactSecrets(o)}`), "");

  // Acceptance tests
  push("## Acceptance tests", "");
  if (r.acceptanceTests.length) push(...r.acceptanceTests.map((f) => `- \`${f}\``), "");
  else push("_No acceptance test files recorded._", "");
  if (extra.redEvidence?.trim()) push("Evidence they were red on the base (output tail of the run before the fix):", "", ...fenced(extra.redEvidence), "");

  // Gates
  push("## Gates (re-run on the delivery head)", "");
  if (r.gates.length) {
    push("| Gate | Required | Status | Duration | Baseline broken |", "| --- | --- | --- | --- | --- |", ...r.gates.map(gateRow), "");
    for (const g of r.gates) {
      if (g.status !== "pass" && (g.outputTail?.trim() || g.detail)) {
        push(`<details><summary>${cell(g.name)}: ${g.status}${g.detail ? ` - ${cell(redactSecrets(g.detail))}` : ""}</summary>`, "");
        if (g.outputTail?.trim()) push(...fenced(g.outputTail), "");
        push("</details>", "");
      }
    }
  } else push("_No gates were run._", "");

  // Review
  const review = extra.review ?? r.review;
  push("## Review", "");
  if (review) {
    push(`Verdict: **${review.verdict}**`, "");
    if (extra.reviewChecks?.length) {
      push("| Check | Verdict | Summary |", "| --- | --- | --- |", ...extra.reviewChecks.map((c) => `| ${cell(c.name)} | ${cell(c.verdict)} | ${cell(redactSecrets(c.summary ?? ""))} |`), "");
    }
    if (review.findings.length) {
      push("Findings:", "");
      for (const f of review.findings) push(`- [${f.severity}]${f.file ? ` \`${f.file}\`` : ""} ${redactSecrets(f.message)}`);
      push("");
    } else push("No findings.", "");
  } else push("_No review verdict was recorded._", "");

  // Models + cost
  push("## Models and cost", "");
  push(r.models.length ? `Models used: ${r.models.map((m) => `\`${m}\``).join(", ")}` : "Models used: none recorded", "");
  push(`- Tokens in: ${r.cost.tokensIn}`, `- Tokens out: ${r.cost.tokensOut}`, `- Cost (USD): ${fmtUsd(r.cost.usd)}`, "");
  if (extra.attemptsSummary?.length) {
    push("| Step | Model | Status | Tokens in | Tokens out | USD |", "| --- | --- | --- | --- | --- | --- |");
    for (const a of extra.attemptsSummary) push(`| ${cell(a.label)} | ${cell(a.model)} | ${a.status} | ${a.tokensIn} | ${a.tokensOut} | ${a.usd > 0 ? a.usd.toFixed(4) : "n/a"} |`);
    push("");
  }

  // Environment
  if (extra.environment) {
    const e = extra.environment;
    push("## Environment", "", `- Setup: \`${redactSecrets(e.setupCmd)}\` (once per base commit, verified)`);
    push(`- Toolchain: ${Object.entries(e.toolchain).map(([k, v]) => `${k} ${v}`).join(", ") || "(no node toolchain declared)"}`);
    push(`- Linked into worktrees: ${e.links.join(", ") || "(none)"}`);
    for (const [n, b] of Object.entries(e.baseGates ?? {})) push(`- Base ${n}: ${b.status}${b.diagnostics ? ` (${b.diagnostics} pre-existing diagnostics, not blamed on the change)` : ""}`);
    for (const w of e.warnings) push(`- Note: ${redactSecrets(w)}`);
    push("");
  }

  // Warnings
  push("## Warnings", "");
  const warnings = extra.warnings ?? [];
  if (warnings.length) push(...warnings.map((w) => `- ${redactSecrets(w)}`), "");
  else push("None.", "");

  // How to merge
  push("## How to merge", "");
  push("The factory did NOT push, merge, or write anything in your repository. The branch above exists only in the factory's own cache clone. You decide what happens next:", "");
  extra.humanNextSteps.forEach((s, i) => push(`${i + 1}. ${s}`));
  push("");

  return L.join("\n");
}
