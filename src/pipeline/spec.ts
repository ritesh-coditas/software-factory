import { createHash } from "node:crypto";
import { learningsFor } from "./memory.ts";
import { z } from "zod";
import { listCommittedFiles } from "../eval/gitutil.ts";
import { buildContextPack } from "./context.ts";
import { resolveRoles } from "./config.ts";
import { clip, ensureIntegration, humanNotesBlock, lastEvent, pinBase, recordUsage } from "./common.ts";
import { scoutRepo, type ScoutReport } from "./scout.ts";
import { treeFromFiles, type RepoTree } from "./testrefs.ts";
import { SpecSchema, type Finding, type Spec, type WorkOrder } from "../schemas/index.ts";
import { ARTIFACT, type PipelineDeps, type Stage, type StageResult } from "./types.ts";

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
  const scout = await scoutForSpec(deps, wo, repo, base.baseSha, notes);
  const parts = [`Title: ${wo.title}`, `Request:\n${clip(wo.intent, 6000)}`];
  if (notes) parts.push(notes);
  if (scout) parts.push(`Verified repository findings (use them for findings, affectedAreas and the branch decision):\n${scout.text}`);
  parts.push(`Repository context:\n${pack.text}`);

  const prev = deps.store.getArtifact<Spec>(wo.id, ARTIFACT.spec);
  const rejection = lastEvent(deps, wo.id, "spec_rejected");
  if (prev && rejection) {
    const feedback = String((rejection.payload as { feedback?: unknown }).feedback ?? "").trim();
    parts.push(
      `A previous draft was REJECTED by the reviewer. Previous draft:\n${clip(JSON.stringify(prev.body, null, 2), 5000)}`,
      `Reviewer feedback (address every point in the new draft):\n${clip(feedback || "(no text given)", 3000)}`,
    );
  }
  parts.push(`Return JSON: ${SCHEMA_DESCRIPTION}`);

  const llm = deps.config.llm;
  const res = await deps.llm.completeJson({
    stage: "spec",
    model,
    fallbackModels,
    system: SYSTEM,
    user: parts.join("\n\n"),
    schema: SpecModelSchema,
    schemaDescription: SCHEMA_DESCRIPTION,
    maxRepairs: llm.maxRepairs,
    timeoutMs: llm.timeoutMs,
    temperature: llm.temperature,
    maxTokens: llm.maxTokens,
  });
  recordUsage(deps, wo.id, "spec", res.model, res.usage, res.ok ? "passed" : "failed");
  if (!res.ok) return { type: "escalate", payload: { reason: `spec model failed: ${res.error.kind}: ${clip(res.error.message, 300)}` }, usage: res.usage };

  const tree = treeFromFiles(listCommittedFiles(base.cache, base.baseSha));
  let drafted = res.value;
  // The scout's verified answers are the findings of record when the model did not restate them.
  if (!drafted.findings?.length && scout?.answers?.length) drafted = { ...drafted, findings: scout.answers.map((a) => ({ question: a.question, answer: a.answer, evidence: a.evidence, verified: a.verified })) };
  const checked = validateSpecPaths(drafted, tree);
  for (const n of checked.notes) deps.log(`spec ${wo.id}: ${n}`);
  const spec = checked.spec;
  const artifact = deps.store.putArtifact(wo.id, ARTIFACT.spec, spec, { schema: SpecSchema });
  if (spec.openQuestions.length > 0) return { type: "spec_has_open_questions", payload: { questions: spec.openQuestions }, actor: "model", usage: res.usage };
  return { type: "spec_drafted", payload: { specVersion: artifact.version }, actor: "model", usage: res.usage };
};
