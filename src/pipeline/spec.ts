import { learningsFor } from "./memory.ts";
import { z } from "zod";
import { buildContextPack } from "./context.ts";
import { maxTokensFor, resolveRoles } from "./config.ts";
import { clip, lastEvent, pinBase, recordUsage } from "./common.ts";
import { SpecSchema, type Spec } from "../schemas/index.ts";
import { ARTIFACT, type Stage, type StageResult } from "./types.ts";

const SCHEMA_DESCRIPTION = `{
  "problem": "<2-4 sentences: what is wrong or wanted, plus any assumptions you made>",
  "acceptance": [{"id": "AC-1", "given": "<starting situation>", "when": "<action>", "then": "<observable result>"}],
  "outOfScope": ["<thing that will NOT be done>"],
  "affectedAreas": ["<repo-relative file or directory that will probably change>"],
  "openQuestions": []
}`;

const SYSTEM = `ROLE: spec
You turn one software work request into a short, testable specification. Answer with JSON only.
Rules:
- problem: 2-4 sentences. State assumptions here.
- acceptance: 1-6 criteria, ids AC-1, AC-2, ... in order. Each one is Given / When / Then, concrete and checkable by an automated test (name real inputs and expected outputs). One behaviour per criterion.
- outOfScope: things a reader might expect but that you are NOT doing.
- affectedAreas: real paths from the repository context below. Do not invent files.
- openQuestions: leave EMPTY unless the request is genuinely ambiguous in a way that would change behaviour. If you can make a reasonable assumption, make it and write it in problem instead. Never ask about style or naming.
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
  return { problem: spec.problem.trim(), acceptance, outOfScope: uniq(spec.outOfScope), affectedAreas: uniq(spec.affectedAreas), openQuestions: uniq(spec.openQuestions) };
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

  const parts = [`Title: ${wo.title}`, `Request:\n${clip(wo.intent, 6000)}`, `Repository context:\n${pack.text}`];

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
    maxTokens: maxTokensFor(deps.config, "spec"),
  });
  recordUsage(deps, wo.id, "spec", res.model, res.usage, res.ok ? "passed" : "failed");
  if (!res.ok) return { type: "escalate", payload: { reason: `spec model failed: ${res.error.kind}: ${clip(res.error.message, 300)}` }, usage: res.usage };

  const spec = res.value;
  const artifact = deps.store.putArtifact(wo.id, ARTIFACT.spec, spec, { schema: SpecSchema });
  if (spec.openQuestions.length > 0) return { type: "spec_has_open_questions", payload: { questions: spec.openQuestions }, actor: "model", usage: res.usage };
  return { type: "spec_drafted", payload: { specVersion: artifact.version }, actor: "model", usage: res.usage };
};
