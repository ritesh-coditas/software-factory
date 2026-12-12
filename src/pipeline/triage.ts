import { z } from "zod";
import { resolveRoles } from "./config.ts";
import { clip, humanNotesBlock, recordUsage } from "./common.ts";
import { ARTIFACT_DECOMPOSITION, decomposeIntent, rejectionNotes, type DecompositionArtifact } from "./decompose.ts";
import { applyAmendment, ARTIFACT_RELATION, pendingAmendments, relateWorkOrder, type RelationArtifact } from "./followup.ts";
import { addUsage, ARTIFACT, type Stage, type StageResult, type TriageArtifact } from "./types.ts";

/** What the model may return. `route` and `rationale` are tolerated but never trusted: code decides the route. */
export const TriageModelSchema = z.object({
  kind: z.enum(["bug", "feature", "module"]),
  size: z.enum(["xs", "s", "m", "l", "xl"]),
  route: z.enum(["single", "decompose"]).optional(),
  rationale: z.string().default(""),
});

const SCHEMA_DESCRIPTION = `{"kind": "bug" | "feature" | "module", "size": "xs" | "s" | "m" | "l" | "xl", "route": "single" | "decompose", "rationale": "<one short sentence>"}`;

const SYSTEM = `ROLE: triage
You classify one software work request. Answer with JSON only.
- kind: "bug" = existing behaviour is wrong. "feature" = a small addition or change to existing behaviour. "module" = a whole new subsystem or several independent features.
- size: xs = one line or one function, s = one file, m = 2-4 files, l = 5-10 files, xl = more than 10 files or several subsystems.
- route: "decompose" only when the request is a module or xl, otherwise "single".
- rationale: one short sentence.
Do not write code. Do not ask questions.`;

/** Deterministic route: the model's opinion is advisory only. */
export function routeFor(kind: string, size: string): "single" | "decompose" {
  return kind === "module" || size === "xl" ? "decompose" : "single";
}

/**
 * Follow-up handling, before anything else: relate the request to the repository's in-flight work orders. An amendment is
 * folded into its target (this work order then ends `absorbed`), a duplicate is absorbed, a continuation carries on here
 * (it is held back later until its target is delivered). Returns the absorbing result, or undefined to continue triage.
 */
async function relateFirst(deps: Parameters<Stage>[0]["deps"], wo: Parameters<Stage>[0]["wo"]): Promise<{ result?: StageResult; usage?: StageResult["usage"] }> {
  const { artifact: rel, usage } = await relateWorkOrder(deps, wo);
  if (rel.relation === "duplicate" && rel.target) {
    return { result: { type: "absorbed", payload: { into: rel.target, relation: "duplicate", reason: rel.reason }, actor: "system", ...(usage ? { usage } : {}) }, ...(usage ? { usage } : {}) };
  }
  if (rel.relation === "amend" && rel.target) {
    const r = applyAmendment(deps, rel.target, wo, rel.reason);
    if (r.ok) return { result: { type: "absorbed", payload: { into: rel.target, relation: "amend", reason: rel.reason }, actor: "system", ...(usage ? { usage } : {}) }, ...(usage ? { usage } : {}) };
    // The target can no longer be amended: merged -> build on it (its change is on the default branch); otherwise new.
    const fallback: RelationArtifact = { ...rel, relation: r.state === "done" ? "continue" : "new", ...(r.state === "done" ? {} : { target: undefined }), suggested: { relation: "amend", target: rel.target, confidence: rel.confidence, why: `cannot amend: ${r.why}` } };
    if (fallback.relation === "new") delete fallback.target;
    deps.store.putArtifact(wo.id, ARTIFACT_RELATION, fallback);
    deps.log(`relate ${wo.id}: amendment of ${rel.target} not possible (${r.why}); treated as ${fallback.relation}`);
  }
  return usage ? { usage } : {};
}

export const triageStage: Stage = async ({ deps, wo, repo }): Promise<StageResult> => {
  const roles = resolveRoles(deps.models, deps.config).triage;
  const [model, ...fallbackModels] = roles;
  if (!model) return { type: "escalate", payload: { reason: "triage model failed: no triage model configured" } };

  let relateUsage: StageResult["usage"];
  try {
    const rel = await relateFirst(deps, wo);
    if (rel.result) return rel.result;
    relateUsage = rel.usage;
  } catch (e) {
    deps.log(`relate ${wo.id}: failed (${(e as Error).message}); treated as a new request`);
  }
  const amendments = pendingAmendments(deps, wo.id);

  const user = [
    `Title: ${wo.title}`,
    `Request:\n${clip(wo.intent, 4000)}`,
    ...(amendments.length ? [`The request was later amended:\n${amendments.map((a) => `- ${clip(a.text, 800)}`).join("\n")}`] : []),
    `Repository: ${repo.name} (${repo.stack}); top directories: ${repo.map.topDirs.slice(0, 12).join(", ") || "(none)"}; about ${repo.map.fileCount} files.`,
    // Re-triage after decomposition_rejected: the reviewer's feedback + the previous split.
    ...rejectionNotes(deps, wo.id),
    // A resume into triage: why it stopped and the human's note (both used to be ignored here).
    ...((() => {
      const n = humanNotesBlock(deps, wo.id);
      return n ? [n] : [];
    })()),
    `Return JSON: ${SCHEMA_DESCRIPTION}`,
  ].join("\n\n");

  const llm = deps.config.llm;
  const res = await deps.llm.completeJson({
    stage: "triage",
    model,
    fallbackModels,
    system: SYSTEM,
    user,
    schema: TriageModelSchema,
    schemaDescription: SCHEMA_DESCRIPTION,
    maxRepairs: llm.maxRepairs,
    timeoutMs: llm.timeoutMs,
    temperature: llm.temperature,
    maxTokens: llm.maxTokens,
  });
  recordUsage(deps, wo.id, "triage", res.model, res.usage, res.ok ? "passed" : "failed");
  if (!res.ok) return { type: "escalate", payload: { reason: `triage model failed: ${res.error.kind}: ${clip(res.error.message, 300)}` }, usage: res.usage };

  const { kind, size, rationale } = res.value;
  const route = routeFor(kind, size);
  const artifact: TriageArtifact = { kind, size, route, rationale };
  deps.store.putArtifact(wo.id, ARTIFACT.triage, artifact);

  let usage = relateUsage ? addUsage(relateUsage, res.usage) : res.usage;
  if (route === "decompose") {
    // Propose the split now; the machine parks the work order in awaiting_decomposition_approval for a human.
    const d = await decomposeIntent({ deps, wo, repo });
    if (d.usage) usage = addUsage(usage, d.usage);
    if (!d.ok) return { type: "escalate", payload: { reason: `could not decompose: ${clip(d.reason, 300)}` }, usage };
    const body: DecompositionArtifact = { children: d.children, ...(d.rationale ? { rationale: d.rationale } : {}) };
    deps.store.putArtifact(wo.id, ARTIFACT_DECOMPOSITION, body);
  }
  return { type: "triage_completed", payload: { kind, size, route }, actor: "model", usage };
};
