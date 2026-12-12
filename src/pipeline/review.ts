import { allPlanTasks } from "./followup.ts";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { candidateKey } from "../models/registry.ts";
import { PlanSchema, ReviewVerdictSchema, SpecSchema, type Plan, type ReviewVerdict, type Spec } from "../schemas/index.ts";
import { clip, recordUsage } from "./common.ts";
import { catalogFor, catalogSummary } from "../uikit/catalog.ts";
import { checkScope } from "../gates/scopeGate.ts";
import { familyOf, resolveRoles, type ReviewCheck } from "./config.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type ImplementationLedger, type IntegrationArtifact, type ModelRef, type PipelineDeps, type Stage, type StageContext, type StageResult } from "./types.ts";

/**
 * Review stage (state `reviewing`). One narrow weak-model question per configured check, each with its own fresh
 * context; the model only returns a ReviewVerdict JSON and CODE aggregates + routes (the model never routes).
 * The reviewer is always from a model family different to every coder whose patch is in the diff.
 */

const DIFF_BUDGET = 14_000;
const TEST_DIFF_BUDGET = 3_000;
const MAX_LISTED_FILES = 100;
const README_CHARS = 1200;
const LOCKED = "locked acceptance tests (do not review style)";

const SCHEMA_DESCRIPTION =
  '{"verdict":"pass"|"rework"|"fail"|"human","findings":[{"severity":"blocker"|"major"|"minor","file":"<repo-relative path, optional>","message":"<one short sentence>"}],"route":{"taskIds":["<allowed task id>", ...]}}';

const QUESTIONS: Record<ReviewCheck, string> = {
  criteria:
    "For EACH acceptance criterion (given/when/then) listed below: is it met by the diff? Consider the locked acceptance tests too. If any criterion is not met, answer rework and name it (e.g. AC-2) in a finding.",
  convention: "Does the diff follow the conventions of this repository (style, structure, naming, how similar code is written)? Judge only the changed production code.",
  security:
    "Does the diff introduce an obvious security problem: injection, hard-coded secrets, unsafe eval/exec, path traversal, disabled security or validation checks? Ignore anything the diff does not touch.",
  ui_kit:
    "Is every NEW UI element in the diff built from the UI kit package named below? Violations: another UI library, a native <button>/<input>/<select>/<textarea>/<dialog>/<table> where the kit has a component, a hand-written component the kit already provides, " +
    "className/style/asChild/render on a kit component, or CSS targeting the kit's internals. Judge only added UI code; a kit component used with its own props/variants is correct.",
  scope_creep: "Does the diff change things unrelated to the spec and plan: files outside the plan's allowed files, drive-by refactors, renames or formatting churn nobody asked for?",
};

interface CheckResult {
  check: ReviewCheck;
  model: string;
  verdict: ReviewVerdict["verdict"];
  findings: ReviewVerdict["findings"];
  taskIds: string[];
}

function esc(_stage: string, reason: string): StageResult {
  return { type: "review_escalated", payload: { reason: clip(reason, 1500) }, actor: "system" };
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

function parseRef(s: string): ModelRef {
  const i = s.indexOf("/");
  return i < 0 ? { provider: "", id: s } : { provider: s.slice(0, i), id: s.slice(i + 1) };
}

/** Reviewers that share no family with any coder. Primary order = configured order. */
function pickReviewers(deps: PipelineDeps, coderModels: string[]): ModelRef[] {
  const coderFamilies = new Set(coderModels.map((m) => familyOf(deps.models, parseRef(m))));
  return resolveRoles(deps.models, deps.config).reviewer.filter((m) => !coderFamilies.has(familyOf(deps.models, m)));
}

interface DiffView {
  files: string[];
  text: string;
}

/** `git diff base..head` in the integration worktree: file list first, acceptance tests separated and labelled, clipped to budget. */
function buildDiffView(integration: IntegrationArtifact, testFiles: string[]): DiffView {
  const range = `${integration.baseSha}..${integration.headSha}`;
  const names = runGit(integration.worktree, ["diff", "--name-only", "-z", range]).split("\0").filter(Boolean).sort();
  const raw = runGit(integration.worktree, ["diff", "--no-color", range]);
  const locked = new Set(testFiles);
  const prod: string[] = [];
  const tests: string[] = [];
  for (const section of raw.split(/^(?=diff --git )/m)) {
    if (!section) continue;
    const m = /^diff --git a\/(.*) b\/(.*)$/m.exec(section.split("\n", 1)[0]!);
    (m && locked.has(m[2]!) ? tests : prod).push(section);
  }
  const prodText = prod.join("");
  const testText = tests.join("");
  const testBudget = testText ? TEST_DIFF_BUDGET : 0;
  const listed = names.slice(0, MAX_LISTED_FILES).map((f) => `- ${f}${locked.has(f) ? `  [${LOCKED}]` : ""}`);
  if (names.length > MAX_LISTED_FILES) listed.push(`- ...(${names.length - MAX_LISTED_FILES} more files)`);
  const parts = [`Changed files (${names.length}):`, ...listed, ""];
  parts.push("=== Diff of production code ===", prodText ? clip(prodText, DIFF_BUDGET - testBudget) : "(none)");
  if (testText) parts.push("", `=== Diff of ${LOCKED} ===`, clip(testText, testBudget));
  return { files: names, text: parts.join("\n") };
}

function readmeHead(worktree: string): string {
  for (const name of ["README.md", "readme.md", "README"]) {
    try {
      return fs.readFileSync(path.join(worktree, name), "utf8").slice(0, README_CHARS);
    } catch {
      /* try next */
    }
  }
  return "(no README)";
}

function system(check: ReviewCheck): string {
  return [
    `ROLE: review:${check}`,
    "You are a strict code reviewer. You answer exactly ONE question about a diff. Reply with a single JSON object and nothing else.",
    `QUESTION: ${QUESTIONS[check]}`,
    "Verdicts: pass = the answer is fine; rework = a coder can fix it (list findings); fail = the approach is fundamentally wrong; human = you cannot decide.",
    "Severities: blocker or major = must be fixed; minor = nit. Never answer pass if you list a blocker or major finding.",
    "route.taskIds = ids of the plan tasks that must be redone (only from the allowed task ids; empty if unsure).",
  ].join("\n");
}

function contextFor(
  check: ReviewCheck,
  spec: Spec,
  plan: Plan,
  ctx: StageContext,
  view: DiffView,
  integration: IntegrationArtifact,
  tests: AcceptanceTestsArtifact | undefined,
  pinnedTests: readonly string[] = [],
): string {
  const ids = `Allowed task ids for route.taskIds: ${plan.tasks.map((t) => t.id).join(", ")}`;
  const taskLines = plan.tasks.map((t) => `- ${t.id}: ${t.goal} (files: ${t.filesWhitelist.join(", ")})`).join("\n");
  const blocks: string[] = [];
  if (check === "criteria") {
    blocks.push(
      `Problem: ${spec.problem}`,
      "Acceptance criteria:\n" + spec.acceptance.map((a) => `- ${a.id}: GIVEN ${a.given} WHEN ${a.when} THEN ${a.then}`).join("\n"),
      `Plan tasks:\n${taskLines}`,
    );
    if (tests && tests.files.length) blocks.push(`Locked acceptance test files: ${tests.files.join(", ")}`);
  } else if (check === "convention") {
    const warnings = ctx.repo.warnings.slice(0, 5).map((w) => `- ${clip(w, 200)}`).join("\n");
    blocks.push(`Repository: ${ctx.repo.name} (${ctx.repo.stack})`, `README (head):\n${readmeHead(integration.worktree)}`);
    if (warnings) blocks.push(`Repository warnings:\n${warnings}`);
  } else if (check === "security") {
    blocks.push(`Task: ${spec.problem}`);
  } else if (check === "ui_kit") {
    const kit = ctx.repo.uiKit;
    const cat = kit ? catalogFor(integration.worktree, kit.package) : undefined;
    blocks.push(`UI kit package: ${kit?.package ?? "(none)"}`, cat ? catalogSummary(cat, 2500) : "", `Problem: ${spec.problem}`);
  } else {
    blocks.push(
      `Problem: ${spec.problem}`,
      `Out of scope: ${spec.outOfScope.length ? spec.outOfScope.join("; ") : "(nothing listed)"}`,
      `Plan tasks and the only files they may change:\n${taskLines}`,
      `Union of allowed files: ${[...new Set(plan.tasks.flatMap((t) => t.filesWhitelist))].join(", ")}`,
    );
    if (tests && tests.files.length)
      blocks.push(`Also allowed: the locked acceptance test files the factory wrote before implementation (part of this change by design): ${tests.files.join(", ")}`);
    if (pinnedTests.length)
      blocks.push(
        `Also allowed: existing tests an integration fix-up had to update because the spec deliberately changes behaviour they pin: ${pinnedTests.join(", ")}. Editing them is in scope; flag it only if the edit deletes, skips or weakens assertions unrelated to that change.`,
      );
  }
  // Earlier rounds of THIS check on this plan: verify those findings are fixed before raising anything new. Without it
  // each round found different points and the rework loop never converged.
  const planned = ctx.deps.store.listEvents(ctx.wo.id).filter((e) => e.type === "plan_validated").pop()?.seq ?? 0;
  const earlier = ctx.deps.store
    .listEvents(ctx.wo.id)
    .filter((e) => e.type === "review_rework" && e.seq > planned)
    .flatMap((e) => ((e.payload as { findings?: unknown }).findings as string[] | undefined) ?? [])
    .filter((f) => f.startsWith(`[${check}`));
  if (earlier.length)
    blocks.push(
      `An earlier review round sent this change back with these ${check} findings; the code was reworked since:\n${earlier.slice(-12).map((f) => `- ${clip(f, 300)}`).join("\n")}\nFirst check whether each is now fixed. Raise a NEW finding only for a real blocker/major problem with the criteria, not for style or preference.`,
    );
  blocks.push(ids, view.text);
  return blocks.join("\n\n");
}

/**
 * Scope findings about files the factory itself put in scope: the locked acceptance tests (written before implementing)
 * and existing tests an integration fix-up had to update. No task may change them, so a rework for them only loops.
 */
export function dropAllowedScopeFindings<F extends { file?: string | undefined }>(findings: readonly F[], allowed: readonly string[]): F[] {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");
  const ok = new Set(allowed.map(norm));
  return findings.filter((f) => !(f.file && ok.has(norm(f.file))));
}

function findingLine(check: string, f: ReviewVerdict["findings"][number]): string {
  // Severity stays in the line: the coder must fix blockers/majors first and not spend the round on minor nits.
  return `[${check}/${f.severity}] ${f.file ? `${f.file}: ` : ""}${f.message}`;
}

const UI_FILE = /\.(?:[jt]sx|css|scss|less)$/;

/** Configured checks, with `ui_kit` only for repos that have a UI kit AND a diff that touches UI files (other work orders pay nothing). */
export function reviewChecksFor(configured: readonly ReviewCheck[], repo: { uiKit?: { enforce: string } | undefined }, diffFiles: readonly string[]): ReviewCheck[] {
  const base = configured.filter((c) => c !== "ui_kit");
  const wantsUi = !!repo.uiKit && repo.uiKit.enforce !== "off" && diffFiles.some((f) => UI_FILE.test(f));
  return wantsUi ? [...base, "ui_kit"] : base;
}

export const reviewStage: Stage = async (ctx) => {
  const { deps, wo } = ctx;
  try {
    const integration = deps.store.getArtifact<IntegrationArtifact>(wo.id, ARTIFACT.integration)?.body;
    const specRaw = deps.store.getArtifact<Spec>(wo.id, ARTIFACT.spec)?.body;
    const planRaw = deps.store.getArtifact<Plan>(wo.id, ARTIFACT.plan)?.body;
    if (!integration) return esc("review", "review: no integration artifact for this work order");
    if (!specRaw || !planRaw) return esc("review", "review: spec or plan artifact missing");
    const spec = SpecSchema.parse(specRaw);
    const latestPlan = PlanSchema.parse(planRaw);
    // After a follow-up amendment the latest plan lists only the new tasks; the diff also holds the earlier merged ones.
    const known = new Set(latestPlan.tasks.map((t) => t.id));
    const plan = { ...latestPlan, tasks: [...allPlanTasks(deps, wo.id).filter((t) => !known.has(t.id)), ...latestPlan.tasks] };
    const tests = deps.store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)?.body;
    const ledger = deps.store.getArtifact<ImplementationLedger>(wo.id, ARTIFACT.ledger)?.body;
    const pinnedTests = [...new Set((ledger?.entries ?? []).flatMap((e) => e.pinnedTests ?? []))];

    const reviewers = pickReviewers(deps, integration.coderModels);
    if (reviewers.length === 0) {
      return esc("review", `no reviewer from a different model family than the coder(s): ${integration.coderModels.join(", ") || "(none recorded)"}`);
    }

    const view = buildDiffView(integration, tests?.files ?? []);
    if (view.files.length === 0) return esc("review", `review: empty diff ${integration.baseSha}..${integration.headSha}, nothing to review`);

    const planIds = new Set(plan.tasks.map((t) => t.id));
    const results: CheckResult[] = [];
    let escalation: string | undefined;

    const checks = reviewChecksFor(deps.config.reviewChecks, ctx.repo, view.files);
    for (let i = 0; i < checks.length; i++) {
      const check = checks[i]!;
      const n = reviewers.length;
      const chain = Array.from({ length: n }, (_, k) => reviewers[(i + k) % n]!);
      const res = await deps.llm.completeJson({
        stage: `review:${check}`,
        model: chain[0]!,
        fallbackModels: chain.slice(1),
        system: system(check),
        user: contextFor(check, spec, plan, ctx, view, integration, tests, pinnedTests),
        schema: ReviewVerdictSchema,
        schemaDescription: SCHEMA_DESCRIPTION,
        maxRepairs: deps.config.llm.maxRepairs,
        timeoutMs: deps.config.llm.timeoutMs,
        temperature: 0,
        maxTokens: deps.config.llm.maxTokens,
      });
      const used = chain.find((m) => candidateKey(m) === res.model || m.id === res.model);
      const modelName = used ? candidateKey(used) : res.model || candidateKey(chain[0]!);
      recordUsage(deps, wo.id, `review:${check}`, modelName, res.usage, res.ok ? "passed" : "error", res.ok ? undefined : res.error);
      if (!res.ok) {
        results.push({ check, model: modelName, verdict: "human", findings: [{ severity: "major", message: `reviewer call failed: ${res.error.message}` }], taskIds: [] });
        escalation = `reviewer for ${check} failed: ${res.error.kind}: ${res.error.message}`;
        break;
      }
      let { verdict } = res.value;
      let findings = res.value.findings;
      if (check === "scope_creep") {
        const kept = dropAllowedScopeFindings(findings, [...(tests?.files ?? []), ...pinnedTests]);
        // Every finding named a file the factory itself allows: the rework could change nothing (run 5 looped on this).
        if (kept.length === 0 && findings.length > 0 && verdict === "rework") verdict = "pass";
        findings = kept;
      }
      // A weak model contradicting itself must not pass.
      if (verdict === "pass" && findings.some((f) => f.severity === "blocker" || f.severity === "major")) verdict = "rework";
      const taskIds = routeFindings(findings, res.value.route.taskIds.filter((id) => planIds.has(id)), plan.tasks);
      results.push({ check, model: modelName, verdict, findings, taskIds });
      if (verdict === "fail" || verdict === "human") {
        const summary = findings.map((f) => `${f.file ? `${f.file}: ` : ""}${f.message}`).join("; ") || "no details given";
        escalation = `review ${check} verdict ${verdict}: ${summary}`;
        break;
      }
    }

    const reworks = results.filter((r) => r.verdict === "rework");
    const reworkFindings = reworks.flatMap((r) => (r.findings.length ? r.findings.map((f) => findingLine(r.check, f)) : [`[${r.check}] reviewer requested rework without details`]));
    const routeIds = [...new Set(results.flatMap((r) => r.taskIds))];
    const overall: ReviewVerdict["verdict"] = escalation
      ? results.some((r) => r.verdict === "fail") ? "fail" : "human"
      : reworks.length ? "rework" : "pass";
    const aggregate = {
      verdict: overall,
      findings: results.flatMap((r) => r.findings.map((f) => ({ ...f, message: `[${r.check}] ${f.message}` }))),
      route: { taskIds: routeIds },
      checks: results.map((r) => ({ check: r.check, model: r.model, verdict: r.verdict, findings: r.findings })),
    };
    deps.store.putArtifact(wo.id, ARTIFACT.review, aggregate);

    if (escalation) return esc("review", escalation);
    if (reworks.length) return { type: "review_rework", payload: { findings: reworkFindings, taskIds: routeIds }, actor: "system" };
    return { type: "review_passed", payload: {}, actor: "system" };
  } catch (e) {
    return esc("review", `review failed: ${e instanceof Error ? e.message : String(e)}`);
  }
};

/**
 * Which tasks a review rework goes to. A finding that names a file goes to the task(s) allowed to edit that file, whatever
 * the reviewer routed: a rework task cannot touch files outside its whitelist (a finding routed to a task that may not
 * edit its file makes the worker report itself blocked, and the work order escalates). The
 * reviewer's own routing is used for findings without a file, or naming a file no task owns.
 */
export function routeFindings(findings: ReadonlyArray<{ file?: string }>, modelIds: readonly string[], tasks: ReadonlyArray<{ id: string; filesWhitelist: readonly string[] }>): string[] {
  const out = new Set<string>();
  let useModel = findings.length === 0;
  for (const f of findings) {
    const file = f.file?.replace(/\\/g, "/").replace(/^\.\//, "");
    const owners = file ? tasks.filter((t) => checkScope({ changed: [file], whitelist: t.filesWhitelist }).ok).map((t) => t.id) : [];
    // Several tasks may own the file: keep the reviewer's pick among them; reroute only when it picked none of them.
    const picked = owners.filter((id) => modelIds.includes(id));
    if (owners.length) (picked.length ? picked : owners).forEach((id) => out.add(id));
    else useModel = true;
  }
  if (useModel) modelIds.forEach((id) => out.add(id));
  return [...out];
}
