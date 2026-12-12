import { z } from "zod";
import { allowedEvents, isTerminal } from "../core/machine.ts";
import { SpecSchema, type Plan, type Spec, type Task, type WorkOrder, type WoState } from "../schemas/index.ts";
import { VersionConflict } from "../store/index.ts";
import { tryGit } from "../vcs/util.ts";
import { deliveryBranchName } from "../vcs/names.ts";
import { resolveRoles } from "./config.ts";
import { ARTIFACT, type BaseArtifact, type PipelineDeps, type Usage } from "./types.ts";

/*
 * FOLLOW-UP REQUESTS (see docs/FOLLOWUPS.md)
 *
 * A request R submitted while other work orders of the same repository are in flight is related to them FIRST (at the start
 * of R's triage). Code owns the decision; the model only suggests:
 *  - new        R runs as an independent work order (today's pipeline).
 *  - amend X    R changes what X must deliver: X gets an `amendments` artifact + `amend_requested` (back to spec drafting,
 *               committed work kept, a spec delta re-authors only changed tests and plans only new tasks); R ends `absorbed`.
 *  - continue X R needs X's (unmerged) result: R may draft and get its spec approved at once, but from test authoring on it
 *               waits until X is delivered (`awaiting_merge`) or merged, then builds on X's head (stacked base).
 *  - duplicate  R asks for nothing X does not already do: R ends `absorbed`.
 * An explicit relation (CLI `--relation`, dashboard) skips the model. Low confidence falls back to `new` (touches nothing).
 */

export const ARTIFACT_RELATION = "relation";
export const ARTIFACT_RELATION_REQUEST = "relation_request";
export const ARTIFACT_AMENDMENTS = "amendments";
export const ARTIFACT_SPEC_DELTA = "spec_delta";

export const RELATIONS = ["new", "amend", "continue", "duplicate"] as const;
export type Relation = (typeof RELATIONS)[number];

export interface RelationArtifact {
  relation: Relation;
  /** The in-flight work order R relates to (absent for `new`). */
  target?: string;
  confidence: number;
  reason: string;
  evidence: string[];
  /** explicit = given by a human at creation; model = suggested by the relate call; none = nothing in flight to relate to. */
  source: "explicit" | "model" | "none";
  /** Ids of the work orders that were considered. */
  candidates: string[];
  /** What the model said when code overrode it (low confidence, unknown target, target state). */
  suggested?: { relation: Relation; target?: string; confidence: number; why: string };
}

export interface RelationRequest {
  relation: Relation;
  target?: string;
  by: string;
}

export interface Amendment {
  fromWo: string;
  title: string;
  text: string;
  at: string;
  reason?: string;
}
export interface AmendmentsArtifact {
  items: Amendment[];
}

export interface SpecDelta {
  /** Spec version this delta describes (the redraft) and the approved version it is measured against. */
  specVersion: number;
  fromVersion: number;
  kept: string[];
  added: string[];
  removed: string[];
  amendments: string[];
}

/** States in which a continuation may still run without the work it continues (drafting and approving its own spec). */
const EARLY_STATES: readonly WoState[] = ["created", "triage", "spec_drafting", "awaiting_spec_approval", "awaiting_decomposition_approval"];
/** States of X in which its result exists as a delivered branch (a continuation may build on it). */
const DELIVERED_STATES: readonly WoState[] = ["awaiting_merge", "done"];

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 20)} ...(clipped)`);

/* ------------------------------------------------------------------ */
/* Relation: candidates, evidence, classification                      */
/* ------------------------------------------------------------------ */

/** In-flight work orders of the same repository created before `wo` (not terminal; escalated and awaiting_merge included). */
export function relationCandidates(deps: Pick<PipelineDeps, "store">, wo: WorkOrder): WorkOrder[] {
  return deps.store
    .listWorkOrders({ repoId: wo.repoId })
    .filter((c) => c.id !== wo.id && !isTerminal(c.state) && c.createdAt <= wo.createdAt && c.parentId !== wo.id && c.id !== wo.parentId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, 6);
}

export function integrationBranch(woId: string): string {
  return `factory/${woId}/integration/main`;
}

function refSha(cache: string, ref: string): string | undefined {
  const r = tryGit(cache, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Files a work order has changed on its integration branch so far (empty when nothing is committed yet). */
export function changedSoFar(deps: Pick<PipelineDeps, "store">, woId: string): string[] {
  const base = deps.store.getArtifact<BaseArtifact>(woId, ARTIFACT.base)?.body;
  if (!base) return [];
  const head = refSha(base.cache, `refs/heads/${integrationBranch(woId)}`);
  if (!head || head === base.baseSha) return [];
  const r = tryGit(base.cache, ["diff", "--name-only", `${base.baseSha}..${head}`]);
  return r.code === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : [];
}

/** What a model (and a human) needs to know about one in-flight work order to relate a new request to it. */
export function candidateDigest(deps: Pick<PipelineDeps, "store">, c: WorkOrder): string {
  const lines = [`## ${c.id} (state: ${c.state})`, `Title: ${c.title}`, `Request: ${clip(c.intent.replace(/\s+/g, " "), 1200)}`];
  const spec = deps.store.getArtifact<Spec>(c.id, ARTIFACT.spec)?.body;
  if (spec) {
    lines.push(`Spec problem: ${clip(spec.problem, 500)}`);
    lines.push(`Acceptance criteria:\n${spec.acceptance.map((a) => `- ${a.id}: Given ${clip(a.given, 160)}; When ${clip(a.when, 160)}; Then ${clip(a.then, 200)}`).join("\n")}`);
    if (spec.affectedAreas.length) lines.push(`Files it changes: ${spec.affectedAreas.slice(0, 12).join(", ")}`);
    if (spec.newFiles?.length) lines.push(`Files it creates: ${spec.newFiles.slice(0, 8).join(", ")}`);
  }
  const plan = deps.store.getArtifact<Plan>(c.id, ARTIFACT.plan)?.body;
  if (plan) lines.push(`Plan tasks:\n${plan.tasks.map((t) => `- ${t.id}: ${clip(t.goal, 200)}`).join("\n")}`);
  const changed = changedSoFar(deps, c.id);
  if (changed.length) lines.push(`Committed so far: ${changed.slice(0, 15).join(", ")}`);
  const amendments = deps.store.getArtifact<AmendmentsArtifact>(c.id, ARTIFACT_AMENDMENTS)?.body.items ?? [];
  if (amendments.length) lines.push(`Earlier amendments: ${amendments.map((a) => clip(a.title, 120)).join(" | ")}`);
  return lines.join("\n");
}

export const RelateModelSchema = z.object({
  relation: z.enum(RELATIONS),
  target: z.string().nullable().optional(),
  confidence: z.coerce.number().min(0).max(1).default(0.5),
  reason: z.string().default(""),
  evidence: z.array(z.string()).default([]),
});

const RELATE_SCHEMA = `{"relation": "new" | "amend" | "continue" | "duplicate", "target": "<work order id from the list, or null for new>", "confidence": <0.0-1.0>, "reason": "<one or two sentences>", "evidence": ["<short quote from the new request or the work order: a screen, file, criterion>"]}`;

const RELATE_SYSTEM = `ROLE: relate
A person submitted a NEW software request while other work orders are still in progress in the same repository. Decide how the new request relates to them. Answer with JSON only.
- "amend": the new request changes, corrects, extends or narrows what one in-progress work order must deliver. It is about the SAME feature, screen, list or behaviour that work order is building ("also show X on that new screen", "rename the section being added", "use Y instead", "drop the card", "add a column to the list we are adding"). That work order will be revised to include it.
- "continue": a SEPARATE next step that needs the in-progress work's result to exist first: it uses something that work order adds (its new screen, route, function, table) but does not change what that work order itself delivers.
- "duplicate": asks for nothing beyond what an in-progress work order already does.
- "new": independent of every listed work order; it could be built on the current code without them.
Rules:
- target must be one of the listed work order ids (null for "new").
- When the request modifies the in-progress feature itself, choose "amend"; when it only builds on top of it, choose "continue".
- confidence: how sure you are (0.0-1.0). Below 0.6 the request is treated as new.
- evidence: 1-4 short quotes that show the overlap (or its absence).`;

export interface RelateOutcome {
  artifact: RelationArtifact;
  usage?: Usage;
}

const THRESHOLD: Record<Exclude<Relation, "new">, number> = { amend: 0.6, continue: 0.6, duplicate: 0.8 };

/** Code's verdict on the model's suggestion: unknown target, low confidence, or a target state that does not allow it. */
export function validateRelation(raw: z.infer<typeof RelateModelSchema>, candidates: readonly WorkOrder[]): Omit<RelationArtifact, "source" | "candidates"> {
  const ids = candidates.map((c) => c.id);
  const target = raw.target ? candidates.find((c) => c.id === raw.target?.trim()) : undefined;
  const base = { confidence: raw.confidence, reason: raw.reason.trim(), evidence: raw.evidence.map((e) => clip(e, 300)).slice(0, 6) };
  const asNew = (why: string): Omit<RelationArtifact, "source" | "candidates"> => ({
    relation: "new",
    ...base,
    ...(raw.relation !== "new" ? { suggested: { relation: raw.relation, ...(raw.target ? { target: raw.target } : {}), confidence: raw.confidence, why } } : {}),
  });
  if (raw.relation === "new") return asNew("");
  if (!target) return asNew(`target "${raw.target ?? ""}" is not one of the in-flight work orders (${ids.join(", ") || "none"})`);
  if (raw.confidence < THRESHOLD[raw.relation]) return asNew(`confidence ${raw.confidence} is below ${THRESHOLD[raw.relation]} for "${raw.relation}"`);
  return { relation: raw.relation, target: target.id, ...base };
}

/**
 * Relate `wo` to the in-flight work orders of its repository and store the `relation` artifact (idempotent: an existing
 * artifact is returned as is). An explicit `relation_request` wins; no candidates means `new` without a model call.
 */
export async function relateWorkOrder(deps: PipelineDeps, wo: WorkOrder): Promise<RelateOutcome> {
  const existing = deps.store.getArtifact<RelationArtifact>(wo.id, ARTIFACT_RELATION)?.body;
  if (existing) return { artifact: existing };
  const save = (a: RelationArtifact, usage?: Usage): RelateOutcome => {
    deps.store.putArtifact(wo.id, ARTIFACT_RELATION, a);
    deps.log(`relate ${wo.id}: ${a.relation}${a.target ? ` ${a.target}` : ""} (${a.source}, confidence ${a.confidence})${a.reason ? `: ${clip(a.reason, 200)}` : ""}`);
    return { artifact: a, ...(usage ? { usage } : {}) };
  };

  const req = deps.store.getArtifact<RelationRequest>(wo.id, ARTIFACT_RELATION_REQUEST)?.body;
  const candidates = relationCandidates(deps, wo);
  if (req) {
    const target = req.target ? deps.store.getWorkOrder(req.target) : undefined;
    if (req.relation !== "new" && (!target || target.repoId !== wo.repoId))
      return save({ relation: "new", confidence: 1, reason: `explicit relation "${req.relation} ${req.target ?? ""}" names no work order of this repository`, evidence: [], source: "explicit", candidates: [] });
    return save({ relation: req.relation, ...(target ? { target: target.id } : {}), confidence: 1, reason: `set by ${req.by}`, evidence: [], source: "explicit", candidates: target ? [target.id] : [] });
  }
  // Children of an approved decomposition were related to each other by the human who approved the split.
  if (wo.parentId || candidates.length === 0) return save({ relation: "new", confidence: 1, reason: wo.parentId ? "child of an approved decomposition" : "nothing else is in flight in this repository", evidence: [], source: "none", candidates: [] });

  const [model, ...fallbackModels] = resolveRoles(deps.models, deps.config).triage;
  if (!model) return save({ relation: "new", confidence: 0, reason: "no triage model configured to relate the request", evidence: [], source: "none", candidates: candidates.map((c) => c.id) });
  const user = [
    `# New request\nTitle: ${wo.title}\n${clip(wo.intent, 4000)}`,
    `# Work orders in progress in the same repository\n${candidates.map((c) => candidateDigest(deps, c)).join("\n\n")}`,
    `Return JSON: ${RELATE_SCHEMA}`,
  ].join("\n\n");
  const llm = deps.config.llm;
  const res = await deps.llm.completeJson({
    stage: "relate",
    model,
    fallbackModels,
    system: RELATE_SYSTEM,
    user,
    schema: RelateModelSchema,
    schemaDescription: RELATE_SCHEMA,
    maxRepairs: llm.maxRepairs,
    timeoutMs: llm.timeoutMs,
    temperature: llm.temperature,
    maxTokens: llm.maxTokens,
  });
  const { recordUsage } = await import("./common.ts");
  recordUsage(deps, wo.id, "relate", res.model, res.usage, res.ok ? "passed" : "failed");
  if (!res.ok) return save({ relation: "new", confidence: 0, reason: `relate call failed (${res.error.kind}); treated as new`, evidence: [], source: "model", candidates: candidates.map((c) => c.id) }, res.usage);
  return save({ ...validateRelation(res.value, candidates), source: "model", candidates: candidates.map((c) => c.id) }, res.usage);
}

export function relationOf(deps: Pick<PipelineDeps, "store">, woId: string): RelationArtifact | undefined {
  return deps.store.getArtifact<RelationArtifact>(woId, ARTIFACT_RELATION)?.body;
}

/* ------------------------------------------------------------------ */
/* Amend                                                               */
/* ------------------------------------------------------------------ */

export type AmendResult = { ok: true; state: WoState } | { ok: false; why: string; state?: WoState };

/**
 * Fold request `from` into in-flight work order `targetId`: record the amendment, then `amend_requested` (version-checked,
 * retried when the target's own runner moves it meanwhile). Idempotent: a second call for the same `from` does nothing.
 */
export function applyAmendment(deps: Pick<PipelineDeps, "store" | "now" | "log">, targetId: string, from: Pick<WorkOrder, "id" | "title" | "intent">, reason?: string): AmendResult {
  const { store } = deps;
  if (store.listEvents(targetId).some((e) => e.type === "amend_requested" && (e.payload as { fromWo?: unknown }).fromWo === from.id)) {
    return { ok: true, state: store.getWorkOrder(targetId)?.state ?? "created" };
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    const t = store.getWorkOrder(targetId);
    if (!t) return { ok: false, why: `work order ${targetId} not found` };
    if (!allowedEvents(t.state).includes("amend_requested")) return { ok: false, why: `${targetId} is ${t.state}`, state: t.state };
    const prev = store.getArtifact<AmendmentsArtifact>(targetId, ARTIFACT_AMENDMENTS)?.body.items ?? [];
    if (!prev.some((a) => a.fromWo === from.id)) {
      store.putArtifact<AmendmentsArtifact>(targetId, ARTIFACT_AMENDMENTS, { items: [...prev, { fromWo: from.id, title: from.title, text: from.intent, at: deps.now().toISOString(), ...(reason ? { reason } : {}) }] });
    }
    try {
      const r = store.applyTransition(targetId, "amend_requested", { fromWo: from.id, title: from.title, text: from.intent, by: "system", ...(reason ? { reason } : {}) }, { actor: "system", expectedVersion: t.version });
      deps.log(`amend: ${targetId} ${t.state} -> ${r.wo.state} (amendment from ${from.id})`);
      return { ok: true, state: r.wo.state };
    } catch (e) {
      if (e instanceof VersionConflict) continue;
      return { ok: false, why: (e as Error).message, state: t.state };
    }
  }
  return { ok: false, why: `${targetId} kept changing underneath (6 version conflicts)` };
}

/** amend_requested events after the last spec approval: what the spec stage must still fold in. */
export function pendingAmendments(deps: Pick<PipelineDeps, "store">, woId: string): Array<{ seq: number; fromWo: string; title: string; text: string }> {
  const evs = deps.store.listEvents(woId);
  let start = 0;
  for (let i = evs.length - 1; i >= 0; i--) if (evs[i]!.type === "spec_approved") { start = i + 1; break; }
  return evs
    .slice(start)
    .filter((e) => e.type === "amend_requested")
    .map((e) => {
      const p = e.payload as { fromWo?: unknown; title?: unknown; text?: unknown };
      return { seq: e.seq, fromWo: String(p.fromWo ?? ""), title: String(p.title ?? ""), text: String(p.text ?? "") };
    });
}

/** The last APPROVED spec (the one implementation was built from), if any. */
export function approvedSpec(deps: Pick<PipelineDeps, "store">, woId: string): { spec: Spec; version: number } | undefined {
  const ev = [...deps.store.listEvents(woId)].reverse().find((e) => e.type === "spec_approved");
  if (!ev) return undefined;
  const version = Number((ev.payload as { specVersion?: unknown }).specVersion);
  const art = deps.store.getArtifact(woId, ARTIFACT.spec, Number.isFinite(version) ? version : undefined);
  const parsed = art ? SpecSchema.safeParse(art.body) : undefined;
  return parsed?.success ? { spec: parsed.data, version: art!.version } : undefined;
}

/** Prompt block for the spec stage when amendments are pending (undefined otherwise). */
export function amendmentBlock(deps: Pick<PipelineDeps, "store">, woId: string): string | undefined {
  const pending = pendingAmendments(deps, woId);
  if (pending.length === 0) return undefined;
  const approved = approvedSpec(deps, woId);
  const list = pending.map((a, i) => `${i + 1}. (follow-up ${a.fromWo}) ${a.title}\n${clip(a.text, 3000)}`).join("\n\n");
  if (!approved)
    return `# AMENDMENT (highest priority)\nThe request changed after it was submitted. The spec must cover the original request AS CHANGED by:\n${list}`;
  return [
    "# AMENDMENT (highest priority): the request changed while this work order was being built",
    `The approved spec v${approved.version} below was being implemented; code for it may already be committed in the tree you are reading.`,
    "Revise the spec so it covers the original request AS CHANGED by the amendment(s):",
    "- Keep every criterion the amendment does not change EXACTLY as written (same id, same given/when/then text): its tests and code are kept.",
    "- Change, add or remove only the criteria the amendment requires. A changed criterion is written as a new one (it gets a new test).",
    "- If the amendment removes something, drop that criterion and say in problem what must be undone.",
    `## Approved spec v${approved.version}\n${clip(JSON.stringify(approved.spec, null, 2), 6000)}`,
    `## Amendment(s)\n${list}`,
  ].join("\n");
}

const acKey = (a: { given: string; when: string; then: string }) =>
  [a.given, a.when, a.then].map((s) => s.toLowerCase().replace(/[`"'.,;:!]+/g, "").replace(/\s+/g, " ").trim()).join("\u0000");
const acNum = (id: string) => Number(/^AC-(\d+)$/.exec(id)?.[1] ?? 0);

/**
 * Stable criterion ids across an amendment: a criterion whose text is unchanged keeps its approved id (its locked test is
 * kept); every other criterion gets a fresh id after the highest approved one; approved ids that are gone are `removed`.
 */
export function remapSpecIds(prev: Spec, next: Spec): { spec: Spec; kept: string[]; added: string[]; removed: string[] } {
  const byKey = new Map(prev.acceptance.map((a) => [acKey(a), a.id]));
  let max = Math.max(0, ...prev.acceptance.map((a) => acNum(a.id)));
  const used = new Set<string>();
  const kept: string[] = [];
  const added: string[] = [];
  const acceptance = next.acceptance.map((a) => {
    const old = byKey.get(acKey(a));
    if (old && !used.has(old)) {
      used.add(old);
      kept.push(old);
      return { ...a, id: old };
    }
    const id = `AC-${++max}`;
    added.push(id);
    return { ...a, id };
  });
  const removed = prev.acceptance.map((a) => a.id).filter((id) => !used.has(id));
  return { spec: { ...next, acceptance }, kept, added, removed };
}

/** The delta stored for exactly this spec version (an amended redraft), if any. */
export function specDeltaFor(deps: Pick<PipelineDeps, "store">, woId: string, specVersion: number): SpecDelta | undefined {
  const d = deps.store.getArtifact<SpecDelta>(woId, ARTIFACT_SPEC_DELTA)?.body;
  return d && d.specVersion === specVersion ? d : undefined;
}

/**
 * Apply the amendment id remapping to a freshly drafted spec (when amendments are pending and a spec was approved before).
 * Returns the spec to store and a function that records the delta once the version is known.
 */
export function amendedSpec(deps: Pick<PipelineDeps, "store">, woId: string, drafted: Spec): { spec: Spec; record?: (version: number) => SpecDelta } {
  const pending = pendingAmendments(deps, woId);
  const approved = approvedSpec(deps, woId);
  if (pending.length === 0 || !approved) return { spec: drafted };
  const r = remapSpecIds(approved.spec, drafted);
  return {
    spec: r.spec,
    record: (version) => {
      const delta: SpecDelta = { specVersion: version, fromVersion: approved.version, kept: r.kept, added: r.added, removed: r.removed, amendments: [...new Set(pending.map((p) => p.fromWo))] };
      deps.store.putArtifact(woId, ARTIFACT_SPEC_DELTA, delta);
      return delta;
    },
  };
}

/** Every task ever validated for this work order (all plan versions; the latest definition of an id wins). */
export function allPlanTasks(deps: Pick<PipelineDeps, "store">, woId: string): Task[] {
  const latest = deps.store.getArtifact<Plan>(woId, ARTIFACT.plan);
  if (!latest) return [];
  const byId = new Map<string, Task>();
  for (let v = 1; v <= latest.version; v++) {
    const p = deps.store.getArtifact<Plan>(woId, ARTIFACT.plan, v)?.body;
    for (const t of p?.tasks ?? []) byId.set(t.id, t);
  }
  return [...byId.values()];
}

/* ------------------------------------------------------------------ */
/* Continue                                                            */
/* ------------------------------------------------------------------ */

/** The work order `woId` continues (relation `continue`), if any. */
export function continuationOf(deps: Pick<PipelineDeps, "store">, woId: string): string | undefined {
  const r = relationOf(deps, woId);
  return r?.relation === "continue" ? r.target : undefined;
}

export interface ContinuationStatus {
  target: string;
  /** X is not delivered yet and `wo` is past its own spec gate. */
  blocked: boolean;
  /** X was cancelled / absorbed: the base work is gone. */
  gone: boolean;
  targetState?: WoState;
}

export function continuationStatus(deps: Pick<PipelineDeps, "store">, wo: Pick<WorkOrder, "id" | "state">): ContinuationStatus | undefined {
  const target = continuationOf(deps, wo.id);
  if (!target) return undefined;
  const x = deps.store.getWorkOrder(target);
  const gone = !x || x.state === "cancelled" || x.state === "absorbed";
  const early = EARLY_STATES.includes(wo.state);
  const delivered = !!x && (DELIVERED_STATES.includes(x.state) || x.state === "split");
  return { target, blocked: !early && !delivered && !gone, gone: !early && gone, ...(x ? { targetState: x.state } : {}) };
}

/**
 * Where a continuation of X builds: X's delivery branch when X awaits merge, its integration head while it is still in
 * flight (spec drafting of R only), undefined when X is merged (then the default-branch tip already contains it).
 */
export function stackPoint(deps: Pick<PipelineDeps, "store">, xId: string, cache: string): { sha: string; ref: string } | undefined {
  const x = deps.store.getWorkOrder(xId);
  if (!x || x.state === "done" || x.state === "cancelled" || x.state === "absorbed") return undefined;
  for (const ref of x.state === "awaiting_merge" ? [`refs/heads/${deliveryBranchName(xId)}`, `refs/heads/${integrationBranch(xId)}`] : [`refs/heads/${integrationBranch(xId)}`]) {
    const sha = refSha(cache, ref);
    if (sha) return { sha, ref };
  }
  return undefined;
}

/** Prompt context for a continuation's spec: what X delivers (R builds on it). */
export function continuationBlock(deps: Pick<PipelineDeps, "store">, woId: string): string | undefined {
  const target = continuationOf(deps, woId);
  if (!target) return undefined;
  const x = deps.store.getWorkOrder(target);
  if (!x) return undefined;
  return [
    `# This request CONTINUES work order ${x.id} ("${x.title}", state ${x.state})`,
    "Its change is (or will be) present in the code this work order builds on. Do not redo it; build on what it adds.",
    candidateDigest(deps, x),
  ].join("\n");
}

/** Files that differ between two commits and define the dependency environment (lockfiles, manifests). */
export function manifestChanged(cache: string, from: string, to: string): boolean {
  if (from === to) return false;
  const r = tryGit(cache, ["diff", "--name-only", `${from}..${to}`]);
  if (r.code !== 0) return true;
  return r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .some((f) => /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|schema\.prisma)$/.test(f));
}

/** Current head of a work order's integration branch (undefined when it has none yet). */
export function integrationHead(deps: Pick<PipelineDeps, "store">, woId: string): string | undefined {
  const base = deps.store.getArtifact<BaseArtifact>(woId, ARTIFACT.base)?.body;
  return base ? refSha(base.cache, `refs/heads/${integrationBranch(woId)}`) : undefined;
}
