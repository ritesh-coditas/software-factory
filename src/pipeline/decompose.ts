import { learningsFor } from "./memory.ts";
import { z } from "zod";
import { buildContextPack } from "./context.ts";
import { resolveRoles } from "./config.ts";
import { clip, earlierFailuresBlock, humanNotesBlock, lastEvent, pinBase, recordUsage } from "./common.ts";
import { pendingAmendments } from "./followup.ts";
import type { PipelineDeps, StageContext, Usage } from "./types.ts";

/** Artifact kinds written by decomposition (kept here so this module owns its own contract). */
export const ARTIFACT_DECOMPOSITION = "decomposition";
export const ARTIFACT_DEPS = "deps";

export const MIN_CHILDREN = 2;
export const MAX_CHILDREN = 6;
export const MIN_CHILD_INTENT = 20;
export const MAX_CHILD_INTENT = 3000;
export const MAX_TOTAL_INTENT = 12000;
export const MAX_TITLE = 200;

export interface ChildSpec {
  title: string;
  intent: string;
  /** 0-based indices of EARLIER children that must be merged (done) before this one can start. */
  dependsOn: number[];
}

/** The `decomposition` artifact body (what the human approves). */
export interface DecompositionArtifact {
  children: ChildSpec[];
  rationale?: string;
}
export const DecompositionArtifactSchema = z.object({
  children: z.array(z.object({ title: z.string(), intent: z.string(), dependsOn: z.array(z.number().int()).default([]) })).min(1),
  rationale: z.string().optional(),
});

/** Body of the `deps` artifact on each child work order. */
export interface DepsArtifact {
  dependsOnWoIds: string[];
  index: number;
  parentId: string;
  /** Version of the parent's `decomposition` artifact this child was created from (guards against stale children). */
  decompositionVersion?: number;
}

export type DecomposeResult = { ok: true; children: ChildSpec[]; rationale?: string; usage?: Usage } | { ok: false; reason: string; usage?: Usage };

const SCHEMA_DESCRIPTION = `{
  "children": [
    {"title": "<short unique title>", "intent": "<self-contained task text for this child>", "dependsOn": [<0-based index of an EARLIER child this one needs, or none>]}
  ],
  "rationale": "<one short sentence on how you split it>"
}`;

const SYSTEM = `ROLE: decompose
You split one big software work request into 2 to 6 ordered, smaller work orders. Answer with JSON only.
Rules:
- Each child must be small: a bug-fix or small-feature sized unit (about 1-4 files) that can be delivered on its own and tested on its own.
- Each child sees ONLY its own "intent" text, never the original request or its siblings. So every intent must be self-contained: say what to build, the names/paths/behaviour it needs, and any facts from the request or repository it relies on.
- Never copy the whole original request into a child.
- Order the children so that foundations come first. "dependsOn" lists the 0-based indices of EARLIER children whose merged work this child needs. A child may only depend on a child that appears before it in the list. Use [] when it needs nothing.
- Titles are short and unique.
- Prefer fewer, cleaner children over many tiny ones. Do not invent work that was not asked for.
Do not write code.`;

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Is `child` essentially the parent request pasted back (equal, or a near-complete excerpt of it)? */
function copiesParent(child: string, parent: string): boolean {
  const c = norm(child);
  const p = norm(parent);
  if (!p) return false;
  if (c === p) return true;
  return p.includes(c) && c.length >= 0.8 * p.length;
}

/**
 * Model-facing schema + deterministic validation. Acyclic by construction: `dependsOn` may only point at EARLIER indices,
 * so forward references (and therefore cycles) are rejected with a message the client feeds back for a repair round.
 */
export function makeDecompositionSchema(parentIntent: string) {
  return z
    .object({
      children: z.array(z.object({ title: z.string(), intent: z.string(), dependsOn: z.array(z.number().int()).default([]) })),
      rationale: z.string().optional(),
    })
    .superRefine((v, ctx) => {
      const bad = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
      const n = v.children.length;
      if (n < MIN_CHILDREN) bad(["children"], `need at least ${MIN_CHILDREN} children (got ${n}); if the request cannot be split, still return ${MIN_CHILDREN} independent parts`);
      if (n > MAX_CHILDREN) bad(["children"], `at most ${MAX_CHILDREN} children are allowed (got ${n}); merge related work`);
      const seen = new Map<string, number>();
      let total = 0;
      v.children.forEach((c, i) => {
        const title = c.title.trim();
        const intent = c.intent.trim();
        total += intent.length;
        if (!title) bad(["children", i, "title"], "title must not be empty");
        else if (title.length > MAX_TITLE) bad(["children", i, "title"], `title is too long (max ${MAX_TITLE} characters)`);
        else if (seen.has(title.toLowerCase())) bad(["children", i, "title"], `title "${title}" must be unique (duplicate of child ${seen.get(title.toLowerCase())})`);
        else seen.set(title.toLowerCase(), i);
        if (intent.length < MIN_CHILD_INTENT) bad(["children", i, "intent"], `intent is too short (need at least ${MIN_CHILD_INTENT} characters of real task text)`);
        else if (intent.length > MAX_CHILD_INTENT) bad(["children", i, "intent"], `intent is too long (${intent.length} characters, max ${MAX_CHILD_INTENT})`);
        else if (copiesParent(intent, parentIntent)) bad(["children", i, "intent"], "intent is a copy of the parent request; write this child's own self-contained task");
        for (const d of c.dependsOn) {
          if (d < 0 || d >= i) bad(["children", i, "dependsOn"], `dependsOn ${d} must refer to an EARLIER child (index below ${i}); forward and self references are not allowed`);
        }
      });
      if (total > MAX_TOTAL_INTENT) bad(["children"], `all intents together are too long (${total} characters, max ${MAX_TOTAL_INTENT})`);
    })
    .transform((v) => ({
      children: v.children.map((c): ChildSpec => ({ title: c.title.trim(), intent: c.intent.trim(), dependsOn: [...new Set(c.dependsOn)].sort((a, b) => a - b) })),
      rationale: v.rationale?.trim() || undefined,
    }));
}

/**
 * Prompt notes for a re-decomposition: the latest `decomposition_rejected` feedback and the previous proposal.
 * Empty when there was no rejection. Shared by the triage and decompose prompts.
 */
export function rejectionNotes(deps: PipelineDeps, woId: string): string[] {
  const rejection = lastEvent(deps, woId, "decomposition_rejected");
  if (!rejection) return [];
  const prev = deps.store.getArtifact(woId, ARTIFACT_DECOMPOSITION);
  const feedback = String((rejection.payload as { feedback?: unknown }).feedback ?? "").trim();
  const notes: string[] = [];
  if (prev) notes.push(`A previous split was REJECTED by the reviewer. Previous split:\n${clip(JSON.stringify(prev.body, null, 2), 5000)}`);
  notes.push(`Reviewer feedback (address every point in the new split):\n${clip(feedback || "(no text given)", 3000)}`);
  // Earlier rejections too: fixing the latest point must not bring back one the reviewer already refused.
  const history = earlierFailuresBlock(deps.store.listEvents(woId).filter((e) => e.type === "decomposition_rejected").map((e) => String((e.payload as { feedback?: unknown }).feedback ?? "")));
  if (history) notes.push(history);
  return notes;
}

/** Ask the spec-role model to split the work order's intent. Never throws; invalid output after repairs => {ok:false}. */
export async function decomposeIntent(ctx: StageContext): Promise<DecomposeResult> {
  const { deps, wo, repo } = ctx;
  const [model, ...fallbackModels] = resolveRoles(deps.models, deps.config).spec;
  if (!model) return { ok: false, reason: "no spec-role model configured for decomposition" };

  const base = pinBase(deps, wo, repo);
  const pack = buildContextPack({
    repo,
    source: { kind: "ref", repoDir: base.cache, ref: base.baseSha },
    query: `${wo.title}\n${wo.intent}`,
    learnings: learningsFor(deps.paths.dataDir, wo.repoId, wo.title + " " + wo.intent),
    maxChars: deps.config.context.maxChars,
    maxFiles: deps.config.context.maxFiles,
  });

  const amendments = pendingAmendments(deps, wo.id);
  const notes = humanNotesBlock(deps, wo.id);
  const parts = [
    `Title: ${wo.title}`,
    `Request:\n${clip(wo.intent, 6000)}`,
    // The split must include later amendments of the request (triage read them; the split used to ignore them).
    ...(amendments.length ? [`The request was later amended (the split must cover the request AS AMENDED):\n${amendments.map((a) => `- ${clip(a.text, 800)}`).join("\n")}`] : []),
    ...(notes ? [notes] : []),
    `Repository context:\n${pack.text}`,
    ...rejectionNotes(deps, wo.id),
    `Return JSON: ${SCHEMA_DESCRIPTION}`,
  ];

  const llm = deps.config.llm;
  const res = await deps.llm.completeJson({
    stage: "decompose",
    model,
    fallbackModels,
    system: SYSTEM,
    user: parts.join("\n\n"),
    schema: makeDecompositionSchema(wo.intent),
    schemaDescription: SCHEMA_DESCRIPTION,
    maxRepairs: llm.maxRepairs,
    timeoutMs: llm.timeoutMs,
    temperature: llm.temperature,
    maxTokens: llm.maxTokens,
  });
  recordUsage(deps, wo.id, "decompose", res.model, res.usage, res.ok ? "passed" : "failed");
  if (!res.ok) return { ok: false, reason: `${res.error.kind}: ${clip(res.error.message, 300)}`, usage: res.usage };
  return { ok: true, children: res.value.children, ...(res.value.rationale ? { rationale: res.value.rationale } : {}), usage: res.usage };
}
