import { createHash } from "node:crypto";
import { uiKitStageAddendum } from "../uikit/rules.ts";
import { learningsFor } from "./memory.ts";
import { z } from "zod";
import { listCommittedFiles } from "../eval/gitutil.ts";
import { buildContextPack } from "./context.ts";
import { resolveRoles } from "./config.ts";
import { clip, earlierFailuresBlock, ensureIntegration, humanNotesBlock, lastEvent, pinBase, reasonsSince, recordUsage } from "./common.ts";
import { scoutRepo, type ScoutReport } from "./scout.ts";
import { amendedSpec, amendmentBlock, continuationBlock, integrationHead } from "./followup.ts";
import { treeFromFiles, type RepoTree } from "./testrefs.ts";
import { SpecSchema, type Finding, type Spec, type WorkOrder } from "../schemas/index.ts";
import { ARTIFACT, type ModelRef, type PipelineDeps, type Stage, type StageResult } from "./types.ts";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { WorkerTask } from "../worker/types.ts";
import { domTestingNote, hasDomTesting, renderWord } from "./testtiers.ts";
import { matchesAny } from "../worker/scope.ts";

const SCHEMA_DESCRIPTION = `{
  "problem": "<2-4 sentences: what is wrong or wanted, plus any assumptions you made>",
  "acceptance": [{"id": "AC-1", "given": "<starting situation>", "when": "<action>", "then": "<observable result>"}],
  "outOfScope": ["<thing that will NOT be done>"],
  "affectedAreas": ["<EXISTING repo-relative file or directory that will change>"],
  "newFiles": ["<repo-relative file the change must CREATE (its directory exists)>"],
  "findings": [{"question": "<a question the request asks or implies>", "answer": "<the answer>", "evidence": ["<path:line from the findings>"]}],
  "openQuestions": []
}`;

const SYSTEM = `ROLE: spec
You turn one software work request into a short, testable specification. Answer with JSON only.
Rules:
- problem: 2-4 sentences. State assumptions here.
- acceptance: 1-6 criteria, ids AC-1, AC-2, ... in order. Each one is Given / When / Then, concrete and checkable by an automated test (name real inputs and expected outputs). One behaviour per criterion.
- outOfScope: things a reader might expect but that you are NOT doing.
- findings: answer every question the request asks or depends on ("check whether X exists", "if X then Y", "where is Z") using the verified repository findings. Copy their evidence paths. Never write "I assume" about something the findings answer.
- When the request is conditional ("if X exists do A, otherwise B"), decide the branch from the findings and say in problem which branch applies and why. The acceptance criteria describe ONLY that branch.
- acceptance criteria must name the real element/file the findings located (e.g. the component that renders the thing the request talks about), not a similar-looking one.
- affectedAreas: EXISTING paths only, taken from the findings or the repository context. Do not invent files.
- newFiles: files that do not exist yet and must be created (choose a path inside an existing directory, following its sibling files' naming).
- openQuestions: leave EMPTY unless the findings could not answer something that changes behaviour. If you can make a reasonable assumption, make it and write it in problem instead. Never ask about style or naming.
Do not write code.`;

const nonTrivial = (s: string) => s.trim().length >= 3;

/**
 * Model-facing spec schema: SpecSchema plus deterministic hygiene.
 *  - ids are ignored and rewritten AC-1..AC-n (so unique and sequential by construction),
 *  - exact-duplicate criteria are dropped,
 *  - Given/When/Then shorter than 3 chars fail (the client feeds the error back for a repair round).
 */
export const SpecModelSchema = z
  .preprocess((raw) => {
    if (raw && typeof raw === "object" && Array.isArray((raw as { acceptance?: unknown }).acceptance)) {
      const r = raw as { acceptance: unknown[] };
      return { ...r, acceptance: r.acceptance.map((a, i) => (a && typeof a === "object" ? { ...(a as object), id: `AC-${i + 1}` } : a)) };
    }
    return raw;
  }, SpecSchema)
  .superRefine((spec, ctx) => {
    spec.acceptance.forEach((a, i) => {
      for (const k of ["given", "when", "then"] as const) {
        if (!nonTrivial(a[k])) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["acceptance", i, k], message: `${k} must be a real sentence (at least 3 characters)` });
      }
    });
  })
  .transform((spec): Spec => normaliseSpec(spec));

export function normaliseSpec(spec: Spec): Spec {
  const seen = new Set<string>();
  const acceptance = spec.acceptance
    .map((a) => ({ given: a.given.trim(), when: a.when.trim(), then: a.then.trim() }))
    .filter((a) => {
      const key = `${a.given}\u0000${a.when}\u0000${a.then}`.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((a, i) => ({ id: `AC-${i + 1}`, ...a }));
  const uniq = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];
  const findings = (spec.findings ?? [])
    .map((f) => ({ question: f.question.trim(), answer: f.answer.trim(), evidence: uniq(f.evidence), verified: f.verified }))
    .filter((f) => f.question && f.answer);
  return {
    problem: spec.problem.trim(),
    acceptance,
    outOfScope: uniq(spec.outOfScope),
    affectedAreas: uniq(spec.affectedAreas),
    newFiles: uniq(spec.newFiles ?? []),
    findings,
    openQuestions: uniq(spec.openQuestions),
  };
}

const normPath = (p: string) => p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

/**
 * Deterministic path hygiene against the base tree:
 *  - affectedAreas must exist; a missing path whose directory exists is really a NEW file (moved to newFiles); others are dropped;
 *  - newFiles must not exist (else they are affectedAreas) and their directory must exist (else dropped);
 *  - finding evidence is marked verified when at least one referenced path exists.
 * Returns the fixed spec plus human-readable notes about every change.
 */
export function validateSpecPaths(spec: Spec, tree: RepoTree): { spec: Spec; notes: string[] } {
  const notes: string[] = [];
  const exists = (p: string) => tree.files.has(p) || tree.dirs.has(p);
  const parentExists = (p: string) => tree.dirs.has(p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const affected: string[] = [];
  const created: string[] = [];
  for (const raw of spec.affectedAreas) {
    const p = normPath(raw);
    if (!p) continue;
    if (exists(p)) affected.push(p);
    else if (parentExists(p) && /\.[A-Za-z0-9]+$/.test(p)) {
      created.push(p);
      notes.push(`affectedArea "${p}" does not exist: treated as a new file`);
    } else notes.push(`affectedArea "${p}" does not exist and its directory does not either: dropped`);
  }
  for (const raw of spec.newFiles ?? []) {
    const p = normPath(raw);
    if (!p) continue;
    if (tree.files.has(p)) {
      affected.push(p);
      notes.push(`newFile "${p}" already exists: treated as an affected area`);
    } else if (parentExists(p)) created.push(p);
    else notes.push(`newFile "${p}": directory does not exist: dropped`);
  }
  const findings: Finding[] = (spec.findings ?? []).map((f) => {
    const evidence = f.evidence.map(normPath).filter((e) => exists(e.replace(/:\d+(?:-\d+)?$/, "")));
    return { ...f, evidence, verified: evidence.length > 0 };
  });
  return { spec: { ...spec, affectedAreas: [...new Set(affected)], newFiles: [...new Set(created)], findings }, notes };
}

/** Generic scout question for the spec: locate what the request names and answer what it asks. Nothing repo-specific. */
export function specScoutQuestion(wo: Pick<WorkOrder, "title" | "intent">, notes?: string): string {
  return [
    `Request title: ${wo.title}`,
    `Request:\n${clip(wo.intent, 3000)}`,
    ...(notes ? [notes] : []),
    "Find out, with exact file:line evidence for everything:",
    "1. Every UI label, button, link, route, screen, tab, command, function, endpoint or data entity the request names: where it is defined and what it does today (e.g. where a link points now, which component renders it).",
    "2. Every check the request asks for or depends on (\"check whether X exists\", \"if X ... otherwise ...\", \"is Y implemented\"): answer each one in `answers` (yes/no + where), and list what you looked for and could not find in `missing`. Look for synonyms and existing screens that already do the job under another name.",
    "3. Where the change would go: the existing files to edit, and for anything that must be created, the existing directory and the sibling files it should follow (naming, registration in routes/menus/registries).",
  ].join("\n");
}

/** Run the spec scout in the integration worktree. Never throws; undefined when disabled or unavailable. */
async function scoutForSpec(deps: PipelineDeps, wo: WorkOrder, repo: Parameters<Stage>[0]["repo"], baseSha: string, notes?: string): Promise<ScoutReport | undefined> {
  if (!deps.config.scout.enabled) return undefined;
  try {
    const integ = ensureIntegration(deps, wo, repo);
    const key = `intent ${createHash("sha1").update(`${wo.title}\n${wo.intent}\n${notes ?? ""}`).digest("hex").slice(0, 12)} @ ${baseSha}`;
    return await scoutRepo(deps, { woId: wo.id, stage: "spec", cwd: integ.path, question: specScoutQuestion(wo, notes), key });
  } catch (e) {
    deps.log(`scout spec: unavailable (${(e as Error).message}); drafting without findings`);
    return undefined;
  }
}

/** Events that send a spec back to be redrafted, since the last approval (an older one was resolved by that approval). */
function sendBacksSinceApproval(deps: PipelineDeps, woId: string) {
  const all = deps.store.listEvents(woId);
  let start = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const t = all[i]!.type;
    // An approval resolves earlier send-backs; an amendment or a resume starts a new line of drafts as well.
    if (t === "spec_approved" || t === "amend_requested" || t === "resume") {
      start = i + 1;
      break;
    }
  }
  return all.slice(start).filter((e) => e.type === "spec_rejected" || e.type === "tests_untestable");
}

type SendBack = { type: string; payload: unknown };
function feedbackText(e: SendBack): string {
  const p = e.payload as { feedback?: unknown; reason?: unknown; criteria?: Array<{ ac: string; why: string; suggestion?: string }> };
  if (e.type === "spec_rejected") return String(p.feedback ?? "").trim();
  const lines = (p.criteria ?? []).map((c) => `- ${c.ac} cannot be tested here: ${c.why}${c.suggestion ? ` Suggested instead: ${c.suggestion}` : ""}`);
  return [String(p.reason ?? ""), ...lines].filter(Boolean).join("\n");
}

/** Feedback of the latest event that sent the spec back: a human rejection or the test author's "untestable" verdict. */
export function reworkFeedback(deps: PipelineDeps, woId: string): { by: string; feedback: string; untestable?: string[] } | undefined {
  const ev = sendBacksSinceApproval(deps, woId);
  const last = ev[ev.length - 1];
  if (!last) return undefined;
  if (last.type === "spec_rejected") return { by: "reviewer", feedback: feedbackText(last) };
  const criteria = (last.payload as { criteria?: Array<{ ac: string }> }).criteria ?? [];
  return { by: "the test author could not test it", feedback: feedbackText(last), untestable: criteria.map((c) => c.ac) };
}

/**
 * Everything a redraft needs, for both spec paths: the previous draft, what to change (the latest feedback), what to
 * KEEP (criteria nobody objected to: a redraft that silently drops them moves away from the request; live run: v1 had
 * six correct criteria, v2 one), and earlier send-backs of this round (not only the latest, not older resolved ones).
 * `minCriteria`: an untestable verdict names the bad criteria, so the redraft must keep at least the others.
 */
export function specReworkContext(deps: PipelineDeps, woId: string): { blocks: string[]; minCriteria?: number } | undefined {
  const prev = deps.store.getArtifact<Spec>(woId, ARTIFACT.spec);
  const rework = reworkFeedback(deps, woId);
  if (!prev || !rework) return undefined;
  const blocks = [
    `# A previous draft was REJECTED (${rework.by})\n${clip(JSON.stringify(prev.body, null, 2), 5000)}`,
    `# Feedback (address every point)\n${clip(rework.feedback || "(no text given)", 3000)}`,
  ];
  const named = new Set(rework.untestable ?? (rework.feedback.match(/\bAC-\d+\b/g) ?? []));
  const keep = prev.body.acceptance.filter((a) => !named.has(a.id));
  if (keep.length && keep.length < prev.body.acceptance.length) {
    blocks.push(
      `# Keep these criteria (the feedback does not object to them): restate them unchanged unless the feedback requires it; change only ${[...named].join(", ")}. Do NOT drop a criterion to make the problem go away: replace it with a testable restatement of the SAME behaviour.\n${keep.map((a) => `- ${a.id}: Given ${a.given}, when ${a.when}, then ${a.then}`).join("\n")}`,
    );
  } else if (rework.untestable) {
    blocks.push("# Keep the request's behaviour: restate each untestable criterion as a testable check of the SAME behaviour; do not drop it.");
  }
  const all = sendBacksSinceApproval(deps, woId);
  const history = earlierFailuresBlock(all.map(feedbackText));
  if (history) blocks.push(history);
  return { blocks, ...(rework.untestable ? { minCriteria: Math.max(1, prev.body.acceptance.length - rework.untestable.length) } : {}) };
}

/** A criterion that only says existing behaviour stays the same passes today, so no acceptance test can be red on it (run 4 R4-2). */
const PRESERVATION_RE = /\b(?:unchanged|still|remains?|as before|continues? to)\b/i;

const MISSING_EVIDENCE =
  'give file:line evidence you opened. For a "no / not used / not there yet" answer, cite the lines that show what the code does today (for example where the value is rendered or computed now). If you cannot back it, remove the finding.';

/**
 * Criteria no acceptance test can check here: a rendered screen in a repository whose tests cannot render UI, or a
 * criterion that only restates today's behaviour (passes before the change). Shared by the agent and one-shot paths.
 */
export function criteriaProblems(
  acceptance: ReadonlyArray<Pick<Spec["acceptance"][number], "id" | "given" | "when" | "then">>,
  domTesting?: boolean,
  change?: { affectedAreas: readonly string[]; newFiles?: readonly string[] },
): string[] {
  const problems: string[] = [];
  if (change) problems.push(...untouchedFileProblems(acceptance, change));
  for (const a of acceptance) {
    const word = domTesting === false ? renderWord(a) : undefined;
    if (word)
      problems.push(`${a.id} needs a rendered screen ("${word}"), but this repository's tests cannot render UI (no jsdom / happy-dom / @testing-library). Restate it as something a plain node test can import and assert: an exported constant (e.g. the link path), a route / menu / table entry, or a pure function's result, and name that export or file. Keep it about the NEW behaviour: the value the screen will show, exported from the screen's module or a helper the change adds, not an existing function that already returns it today.`);
    if (PRESERVATION_RE.test(a.then))
      problems.push(`${a.id} "then" reads as "existing behaviour stays the same" (${clip(a.then, 100)}): that passes today, so no test can fail on it. Describe only the NEW observable behaviour; mention what must not break in problem or outOfScope.`);
  }
  return problems;
}

const PATH_IN_TEXT = /(?:^|[\s`'"(])((?:[\w@.-]+\/)+[\w@.-]+\.[A-Za-z0-9]{1,5})(?=$|[\s`'"),:;])/g;

/**
 * Criteria that check a file the change does not touch (not in affectedAreas or newFiles). That code stays as it is, so
 * such a criterion already passes today and no acceptance test can fail on it, e.g. a criterion on an existing helper
 * when the change is in the screens that should start using it.
 */
export function untouchedFileProblems(
  acceptance: ReadonlyArray<Pick<Spec["acceptance"][number], "id" | "given" | "when" | "then">>,
  change: { affectedAreas: readonly string[]; newFiles?: readonly string[] },
): string[] {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const areas = [...change.affectedAreas, ...(change.newFiles ?? [])].map(norm).filter(Boolean);
  if (areas.length === 0) return [];
  const touched = (p: string) => areas.some((a) => p === a || p.startsWith(`${a}/`) || matchesAny(p, [a]));
  const out: string[] = [];
  for (const a of acceptance) {
    const paths = [...`${a.given} ${a.when} ${a.then}`.matchAll(PATH_IN_TEXT)].map((m) => norm(m[1]!));
    const outside = [...new Set(paths.filter((p) => !touched(p)))];
    if (paths.length > 0 && outside.length === paths.length)
      out.push(`${a.id} checks ${outside.join(", ")}, which the change does not touch (not in affectedAreas or newFiles): that code stays as it is, so the criterion passes today and no test can fail on it. Check what the CHANGED files will do (name an export of a file in affectedAreas / newFiles), or add the file to affectedAreas if the change really modifies it.`);
  }
  return out;
}

/** Problems the spec agent must fix before its draft is accepted (deterministic; sent back into its session). */
export function specDraftProblems(
  raw: unknown,
  tree: RepoTree,
  opts: { domTesting?: boolean; minCriteria?: number; lenientFindings?: ReadonlySet<string> } = {},
): { problems: string[]; spec?: Spec } {
  const parsed = SpecModelSchema.safeParse(raw);
  if (!parsed.success) return { problems: parsed.error.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`) };
  const problems: string[] = [];
  const checked = validateSpecPaths(parsed.data, tree);
  for (const n of checked.notes) if (/dropped/.test(n)) problems.push(`${n}. Use only paths you opened (or a new file inside an existing directory).`);
  for (const f of parsed.data.findings ?? []) {
    // A finding already sent back once for missing evidence is kept as UNVERIFIED instead of blocking again: a finding
    // is context, not a requirement, and a session that cannot back it would otherwise spend its turns on it.
    if (f.evidence.length === 0 && !opts.lenientFindings?.has(f.question)) problems.push(`finding "${clip(f.question, 80)}": ${MISSING_EVIDENCE}`);
  }
  for (const f of checked.spec.findings ?? []) {
    if (!f.verified && (parsed.data.findings ?? []).some((x) => x.question === f.question && x.evidence.length > 0)) problems.push(`finding "${clip(f.question, 80)}": none of its evidence paths exist`);
  }
  problems.push(...criteriaProblems(checked.spec.acceptance, opts.domTesting, checked.spec));
  if (opts.minCriteria !== undefined && checked.spec.acceptance.length < opts.minCriteria)
    problems.push(`the draft has ${checked.spec.acceptance.length} criteria, but only some were reported untestable: keep the other criteria (see "Keep these criteria") and restate the untestable ones; at least ${opts.minCriteria} expected.`);
  return { problems, spec: checked.spec };
}

const AGENT_SYSTEM = `ROLE: spec
You turn one software work request into a short, testable specification, inside the real repository (read-only). No human is available.
How to work:
1. Find every label, button, link, route, screen, function or data entity the request names (grep), and read the code around each hit.
2. Answer every question the request asks or depends on ("check whether X exists", "if X then Y") from the code; look for synonyms and screens that already do the job under another name.
3. Decide where the change goes: existing files to edit, new files to create (inside an existing directory, named like their siblings), and how they are wired (routes, menus, registries).
4. Call submit_result with the spec. If it answers NOT accepted, fix the problems and submit again.
Rules:
- problem: 2-4 sentences, including the assumptions you made and which branch of a conditional request applies (and why).
- acceptance: 1-6 criteria, each Given / When / Then, concrete and checkable by an automated test in THIS repository's test setup (name real inputs and expected outputs). If the tests cannot render UI, state UI behaviour as data a node test can import (a link path constant, a route / menu entry, a list of cards) or a pure function's result. One NEW behaviour per criterion; never a criterion that only says something stays the same.
- acceptance criteria name the real element/file you located, not a similar-looking one.
- affectedAreas: EXISTING paths you opened. newFiles: files to create. findings: each with file:line evidence you opened.
- openQuestions: EMPTY unless the code cannot answer something that changes behaviour; otherwise assume and say so in problem.
Do not write code.`;

const SpecParams = Type.Object({
  problem: Type.String({ description: "2-4 sentences: what is wanted, the branch that applies and why, assumptions" }),
  acceptance: Type.Array(Type.Object({ id: Type.String({ description: "AC-1, AC-2, ..." }), given: Type.String(), when: Type.String(), then: Type.String() }), { description: "1-6 testable criteria" }),
  outOfScope: Type.Array(Type.String()),
  affectedAreas: Type.Array(Type.String({ description: "EXISTING repo-relative path you opened" })),
  newFiles: Type.Array(Type.String({ description: "repo-relative file to create (its directory exists)" })),
  findings: Type.Array(Type.Object({ question: Type.String(), answer: Type.String(), evidence: Type.Array(Type.String({ description: 'path or "path:line"' })) })),
  openQuestions: Type.Array(Type.String()),
});

/** The spec as a read-only pi session over the code. Undefined spec = no accepted draft (the caller falls back to one-shot). */
async function draftSpecWithAgent(
  deps: PipelineDeps,
  wo: WorkOrder,
  repo: Parameters<Stage>[0]["repo"],
  tree: RepoTree,
  model: ModelRef,
  extra: string[],
  minCriteria?: number,
): Promise<{ spec?: Spec; usage: { tokensIn: number; tokensOut: number; usd: number }; model: string; reason?: string }> {
  const cfg = deps.config.authoring;
  const modelName = `${model.provider}/${model.id}`;
  const integ = ensureIntegration(deps, wo, repo);
  const domTesting = hasDomTesting(integ.path);
  const domNote = domTestingNote(domTesting);
  let accepted: Spec | undefined;
  const evidenceAsked = new Set<string>();
  const seen = new Set<string>();
  const goal = [
    `# Work request\nTitle: ${wo.title}\n${clip(wo.intent, 6000)}`,
    ...extra,
    ...(repo.brief ? [`# Repository brief\n${repo.brief}`] : []),
    "# Test setup (criteria must be checkable here)",
    `- test command: ${repo.commands.testTargeted ?? repo.commands.test?.cmd ?? "(unknown)"}`,
    `- test directories: ${repo.map.testDirs.join(", ") || "(none detected)"}`,
    ...(domNote ? [`- ${domNote}`] : []),
  ];
  const task: WorkerTask = {
    id: "spec",
    cwd: integ.path,
    mode: "author",
    goal: goal.join("\n\n"),
    systemPrompt: AGENT_SYSTEM,
    tools: ["read", "grep", "find", "ls"],
    filesWhitelist: [],
    protectedFiles: ["**"],
    budget: { maxTurns: cfg.maxTurns, maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs },
    retry: { maxRetries: deps.config.worker.providerRetries, baseDelayMs: deps.config.worker.providerRetryBaseMs },
    submit: {
      label: "Submit spec",
      description: "Finish: submit the specification. Paths and evidence are checked against the repository; problems come back to you.",
      parameters: SpecParams,
      check: (payload) => {
        const r = specDraftProblems(payload, tree, { domTesting, lenientFindings: evidenceAsked, ...(minCriteria !== undefined ? { minCriteria } : {}) });
        accepted = r.problems.length === 0 ? r.spec : undefined;
        if (!r.problems.length) return r.problems;
        for (const f of (payload as { findings?: Array<{ question?: unknown; evidence?: unknown[] }> }).findings ?? [])
          if (typeof f.question === "string" && !(f.evidence ?? []).length) evidenceAsked.add(f.question);
        // The same problem again means the last fix did not address it: say so, so the session changes approach.
        const out = r.problems.map((p) => (seen.has(p) ? `${p} (REPEATED: your previous submit had exactly this problem; change that part of the draft instead of resubmitting it)` : p));
        r.problems.forEach((p) => seen.add(p));
        deps.log(`spec ${wo.id}: in-session check rejected: ${clip(out.join("; "), 200)}`);
        return out;
      },
    },
  };
  const n = deps.store.listAttempts(wo.id, { taskId: "spec" }).length + 1;
  const transcriptPath = path.join(deps.paths.transcriptsDir, wo.id, "spec", `session-${n}.jsonl`);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  deps.log(`spec ${wo.id}: agent session with ${modelName}`);
  const r = await deps.worker(task, model, { agentDir: deps.paths.agentDir, transcriptPath });
  const usage = { tokensIn: r.metrics.tokensIn, tokensOut: r.metrics.tokensOut, usd: r.metrics.costUsd };
  if (r.authored !== undefined && accepted) return { spec: accepted, usage, model: modelName };
  return { usage, model: modelName, reason: `${r.status}${r.failure !== "none" ? `/${r.failure}` : ""}${r.lastRejection ? `; last check: ${clip(r.lastRejection.join("; "), 300)}` : ""}` };
}

export const specStage: Stage = async ({ deps, wo, repo }): Promise<StageResult> => {
  const [model, ...fallbackModels] = resolveRoles(deps.models, deps.config).spec;
  if (!model) return { type: "escalate", payload: { reason: "spec model failed: no spec model configured" } };

  const base = pinBase(deps, wo, repo);
  const pack = buildContextPack({
    repo,
    source: { kind: "ref", repoDir: base.cache, ref: base.baseSha },
    query: `${wo.title}\n${wo.intent}`,
    learnings: learningsFor(deps.paths.dataDir, wo.repoId, wo.title + " " + wo.intent),
    maxChars: deps.config.context.maxChars,
    maxFiles: deps.config.context.maxFiles,
  });

  const notes = humanNotesBlock(deps, wo.id);
  // Follow-ups: an amendment redraft reads the tree WITH the work already committed (files it created exist now); a
  // continuation gets the spec of the work order it builds on.
  const amendment = amendmentBlock(deps, wo.id);
  const continuation = continuationBlock(deps, wo.id);
  const treeRef = (amendment ? integrationHead(deps, wo.id) : undefined) ?? base.baseSha;
  const tree = treeFromFiles(listCommittedFiles(base.cache, treeRef));
  const store = (drafted: Spec) => {
    const am = amendedSpec(deps, wo.id, drafted);
    const artifact = deps.store.putArtifact(wo.id, ARTIFACT.spec, am.spec, { schema: SpecSchema });
    const delta = am.record?.(artifact.version);
    if (delta) deps.log(`spec ${wo.id}: amendment delta v${delta.fromVersion} -> v${delta.specVersion}: kept ${delta.kept.join(", ") || "-"}; added ${delta.added.join(", ") || "-"}; removed ${delta.removed.join(", ") || "-"}`);
    return { artifact, spec: am.spec };
  };

  let agentFailure: string | undefined;
  if (deps.config.authoring.spec === "agent") {
    const extra: string[] = [];
    if (amendment) extra.push(amendment);
    if (continuation) extra.push(continuation);
    if (notes) extra.push(notes);
    const rework = specReworkContext(deps, wo.id);
    if (rework) extra.push(...rework.blocks);
    try {
      const out = await draftSpecWithAgent(deps, wo, repo, tree, model, extra, rework?.minCriteria);
      recordUsage(deps, wo.id, "spec", out.model, out.usage, out.spec ? "passed" : "failed", out.reason ? { reason: out.reason } : undefined);
      if (out.spec) {
        const { artifact } = store(out.spec);
        if (out.spec.openQuestions.length > 0) return { type: "spec_has_open_questions", payload: { questions: out.spec.openQuestions }, actor: "model", usage: out.usage };
        return { type: "spec_drafted", payload: { specVersion: artifact.version }, actor: "model", usage: out.usage };
      }
      deps.log(`spec ${wo.id}: agent session gave no accepted draft (${out.reason}); falling back to the one-shot spec`);
      agentFailure = out.reason;
    } catch (e) {
      deps.log(`spec ${wo.id}: agent session crashed (${(e as Error).message}); falling back to the one-shot spec`);
    }
  }

  const scout = await scoutForSpec(deps, wo, repo, base.baseSha, notes);
  const parts = [`Title: ${wo.title}`, `Request:\n${clip(wo.intent, 6000)}`];
  if (amendment) parts.push(amendment);
  if (continuation) parts.push(continuation);
  if (notes) parts.push(notes);
  if (scout) parts.push(`Verified repository findings (use them for findings, affectedAreas and the branch decision):\n${scout.text}`);
  parts.push(`Repository context:\n${pack.text}`);

  // Same rework context as the agent path: a test author's "untestable" verdict is feedback too (this path used to read
  // only human rejections, so it redrafted blind, or from an older, already-resolved rejection).
  const rework = specReworkContext(deps, wo.id);
  if (rework) parts.push(...rework.blocks);
  // The agent attempt's last rejection is the most specific feedback there is: without it this path repeated the same
  // mistakes the agent had just been told to fix (e.g. criteria that pass today).
  if (agentFailure) parts.push(`An earlier drafting attempt for this request was rejected. Avoid its problems:\n${clip(agentFailure, 1500)}`);
  const domTesting = hasDomTesting(ensureIntegration(deps, wo, repo).path);
  // The same test-setup facts the agent path gets: without them this path learnt "no UI rendering" only from rejections
  // and fell back to criteria on existing functions (which pass today).
  const domNote = domTestingNote(domTesting);
  parts.push(
    ["Test setup (criteria must be checkable here):", `- test command: ${repo.commands.testTargeted ?? repo.commands.test?.cmd ?? "(unknown)"}`, `- test directories: ${repo.map.testDirs.join(", ") || "(none detected)"}`, ...(domNote ? [`- ${domNote}`] : [])].join("\n"),
  );
  parts.push(`Return JSON: ${SCHEMA_DESCRIPTION}`);

  const llm = deps.config.llm;
  const res = await deps.llm.completeJson({
    stage: "spec",
    model,
    fallbackModels,
    system: SYSTEM + uiKitStageAddendum(repo.uiKit, "spec"),
    user: parts.join("\n\n"),
    // A redraft after an "untestable" verdict must keep the criteria nobody objected to; the repair loop feeds this back.
    // Same criteria checks as the agent path (the repair loop feeds them back); a redraft after an "untestable" verdict
    // must also keep the criteria nobody objected to.
    schema: SpecModelSchema.superRefine((v, ctx) => {
      for (const message of criteriaProblems(v.acceptance, domTesting, v)) ctx.addIssue({ code: "custom", message, path: ["acceptance"] });
      if (rework?.minCriteria !== undefined && v.acceptance.length < rework.minCriteria)
        ctx.addIssue({ code: "custom", message: `keep the criteria that were not reported untestable (see "Keep these criteria"): at least ${rework.minCriteria} expected`, path: ["acceptance"] });
    }),
    schemaDescription: SCHEMA_DESCRIPTION,
    maxRepairs: llm.maxRepairs,
    timeoutMs: llm.timeoutMs,
    temperature: llm.temperature,
    maxTokens: llm.maxTokens,
  });
  recordUsage(deps, wo.id, "spec", res.model, res.usage, res.ok ? "passed" : "failed");
  if (!res.ok) return { type: "escalate", payload: { reason: `spec model failed: ${res.error.kind}: ${clip(res.error.message, 300)}` }, usage: res.usage };

  let drafted = res.value;
  // The scout's verified answers are the findings of record when the model did not restate them.
  if (!drafted.findings?.length && scout?.answers?.length) drafted = { ...drafted, findings: scout.answers.map((a) => ({ question: a.question, answer: a.answer, evidence: a.evidence, verified: a.verified })) };
  const checked = validateSpecPaths(drafted, tree);
  for (const n of checked.notes) deps.log(`spec ${wo.id}: ${n}`);
  const { artifact, spec } = store(checked.spec);
  if (spec.openQuestions.length > 0) return { type: "spec_has_open_questions", payload: { questions: spec.openQuestions }, actor: "model", usage: res.usage };
  return { type: "spec_drafted", payload: { specVersion: artifact.version }, actor: "model", usage: res.usage };
};
