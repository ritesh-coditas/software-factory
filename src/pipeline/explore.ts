import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeRepoPath } from "../gates/scopeGate.ts";
import { SpecSchema, type Spec } from "../schemas/index.ts";
import { tryGit } from "../vcs/util.ts";
import type { ExplorePayload, WorkerTask } from "../worker/types.ts";
import { clip, ensureIntegration, humanNotesBlock, recordUsage } from "./common.ts";
import { resolveRoles } from "./config.ts";
import { buildContextPack } from "./context.ts";
import { filesReadIn } from "./implement.ts";
import { learningsFor } from "./memory.ts";
import { dirtyPaths, excerpt, revertStrayChanges } from "./scout.ts";
import { isTestPath } from "./testauthor.ts";
import { loadAliases, resolveImports, treeFromFiles, type RepoTree } from "./testrefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type PipelineDeps, type Stage, type StageResult } from "./types.ts";

/**
 * The `exploring` stage: between test authoring and planning, a read-only pi worker walks the real code and hands back an
 * implementation map (per acceptance criterion: existing files to edit, new files to create, existing code to reuse; and
 * which source files each locked test uses). The factory verifies every path against the tree, renders the map for the
 * planner, and plan validation requires every mapped file to be whitelisted by a task covering that criterion (or
 * excluded with a reason). The planner is a JSON call that never sees the code: without this map it guessed whitelists
 * that left out the very file holding the bug.
 */

export const EXPLORATION_ARTIFACT = "exploration";

export interface MappedFile {
  path: string;
  lines?: string;
  why: string;
}
export interface MappedCreate {
  path: string;
  why: string;
  like?: string;
}
export interface MappedReuse {
  path: string;
  symbol?: string;
  why: string;
}
export interface MappedCriterion {
  id: string;
  approach: string;
  edit: MappedFile[];
  create: MappedCreate[];
  reuse: MappedReuse[];
}

export interface Exploration {
  /** Reuse key (spec version + tests commit + human notes). */
  key: string;
  specVersion: number;
  testsCommit: string;
  model: string;
  summary: string;
  criteria: MappedCriterion[];
  /** Locked test -> source files it imports or reads (from the explorer, plus the factory's own import resolution). */
  tests: Array<{ path: string; uses: string[] }>;
  risks: string[];
  missing: string[];
  /** Paths the explorer reported that are not valid (do not exist / no such directory), with the reason. */
  dropped: string[];
  /** Criteria the map does not cover (no file to edit or create). */
  gaps: string[];
  /** Rendered section for the planner's prompt. */
  text: string;
}

/* ------------------------------------------------------------------ */
/* Verification (pure)                                                 */
/* ------------------------------------------------------------------ */

function splitRef(raw: string): { path: string | null; lines?: string } {
  const m = /^(.*?)(?::(\d+(?:-\d+)?))?$/.exec(raw.trim());
  const p = normalizeRepoPath((m?.[1] ?? raw).replace(/\\/g, "/"));
  return { path: p, ...(m?.[2] ? { lines: m[2] } : {}) };
}

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** A new file may sit in an existing directory, or one new directory below an existing one (e.g. a new feature folder). */
function creatable(p: string, tree: RepoTree): boolean {
  if (!/\.[A-Za-z0-9]+$/.test(p) || tree.files.has(p) || tree.dirs.has(p)) return false;
  const parent = parentOf(p);
  if (tree.dirs.has(parent)) return true;
  const grand = parentOf(parent);
  return parent !== "" && grand !== "" && tree.dirs.has(grand);
}

const normId = (id: string) => id.trim().toUpperCase().replace(/^AC\s*-?\s*/, "AC-");

export interface VerifyExplorationInput {
  payload: ExplorePayload;
  tree: RepoTree;
  acIds: readonly string[];
  /** Locked acceptance tests with their source (for the factory's own import resolution). */
  tests: ReadonlyArray<{ path: string; content: string }>;
  testDirs: readonly string[];
  aliases?: Parameters<typeof resolveImports>[3];
  /** Files the spec plans to create. */
  newFiles?: readonly string[];
}

/** Check every path of the map against the tree; never trusts the model's claims. */
export function verifyExploration(input: VerifyExplorationInput): Omit<Exploration, "key" | "specVersion" | "testsCommit" | "model" | "text"> {
  const { payload, tree } = input;
  const dropped: string[] = [];
  const known = new Map(input.acIds.map((id) => [normId(id), id]));
  const byId = new Map<string, MappedCriterion>();
  const plannedCreates = new Set<string>(input.newFiles ?? []);

  for (const c of payload.criteria) {
    const id = known.get(normId(c.id));
    if (!id) {
      dropped.push(`criterion "${c.id}" is not one of ${input.acIds.join(", ")}`);
      continue;
    }
    const entry = byId.get(id) ?? { id, approach: c.approach.trim(), edit: [], create: [], reuse: [] };
    const seen = new Set([...entry.edit.map((e) => e.path), ...entry.create.map((e) => e.path)]);
    for (const e of c.edit) {
      const r = splitRef(e.path);
      const lines = e.lines ?? r.lines;
      if (!r.path) dropped.push(`${id} edit "${e.path}": not a repo path`);
      else if (seen.has(r.path)) continue;
      else if (tree.files.has(r.path)) entry.edit.push({ path: r.path, why: e.why, ...(lines ? { lines } : {}) });
      else if (creatable(r.path, tree)) entry.create.push({ path: r.path, why: `${e.why} (listed as an edit, but the file does not exist yet)` });
      else {
        dropped.push(`${id} edit "${r.path}": no such file`);
        continue;
      }
      if (r.path) seen.add(r.path);
    }
    for (const n of c.create) {
      const r = splitRef(n.path);
      if (!r.path) dropped.push(`${id} create "${n.path}": not a repo path`);
      else if (seen.has(r.path)) continue;
      else if (tree.files.has(r.path)) entry.edit.push({ path: r.path, why: `${n.why} (listed as new, but it already exists)` });
      else if (creatable(r.path, tree)) {
        const like = n.like ? splitRef(n.like).path : null;
        entry.create.push({ path: r.path, why: n.why, ...(like && tree.files.has(like) ? { like } : {}) });
      } else {
        dropped.push(`${id} create "${r.path}": its directory does not exist`);
        continue;
      }
      if (r.path) seen.add(r.path);
    }
    for (const u of c.reuse) {
      const r = splitRef(u.path);
      if (r.path && tree.files.has(r.path)) entry.reuse.push({ path: r.path, why: u.why, ...(u.symbol ? { symbol: u.symbol } : {}) });
      else dropped.push(`${id} reuse "${u.path}": no such file`);
    }
    byId.set(id, entry);
  }
  for (const c of byId.values()) for (const n of c.create) plannedCreates.add(n.path);

  // Which source files each locked test uses: the explorer's answer (verified) plus the factory's own import resolution.
  const locked = new Map(input.tests.map((t) => [t.path, t]));
  const uses = new Map<string, Set<string>>(input.tests.map((t) => [t.path, new Set<string>()]));
  for (const t of payload.tests) {
    const p = splitRef(t.path).path;
    if (!p || !locked.has(p)) continue;
    for (const raw of t.uses) {
      const u = splitRef(raw).path;
      if (u && (tree.files.has(u) || plannedCreates.has(u)) && !isTestPath(u, input.testDirs)) uses.get(p)!.add(u);
    }
  }
  for (const t of input.tests) {
    for (const i of resolveImports(t.content, t.path, tree, input.aliases ?? [], plannedCreates)) {
      if ((i.exists || i.planned) && !isTestPath(i.path, input.testDirs)) uses.get(t.path)!.add(i.path);
    }
  }

  const criteria = input.acIds.map((id) => byId.get(id)).filter((c): c is MappedCriterion => !!c);
  const gaps = input.acIds.filter((id) => {
    const c = byId.get(id);
    return !c || c.edit.length + c.create.length === 0;
  });
  return {
    summary: payload.summary.trim(),
    criteria,
    tests: [...uses].map(([p, s]) => ({ path: p, uses: [...s].sort() })),
    risks: payload.risks,
    missing: payload.missing,
    dropped,
    gaps,
  };
}

/** Higher is better: covered criteria first, then fewer invalid paths. */
export function explorationScore(e: Pick<Exploration, "criteria" | "gaps" | "dropped">): number {
  return (e.criteria.length - e.gaps.length) * 1000 - e.dropped.length;
}

/** Every file the map says must change or be created (deduplicated). */
export function mappedFiles(e: Pick<Exploration, "criteria">): string[] {
  return [...new Set(e.criteria.flatMap((c) => [...c.edit.map((f) => f.path), ...c.create.map((f) => f.path)]))];
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

export function renderExploration(cwd: string, e: Omit<Exploration, "text">, pad: number, maxChars: number): string {
  const out: string[] = ["Implementation map (a read-only agent explored the real code; every path below was checked to exist):"];
  if (e.summary) out.push(`Summary: ${e.summary}`);
  for (const c of e.criteria) {
    out.push(`${c.id}: ${c.approach}`);
    for (const f of c.edit) out.push(`  edit   ${f.path}${f.lines ? `:${f.lines}` : ""} - ${f.why}`);
    for (const f of c.create) out.push(`  create ${f.path}${f.like ? ` (follow ${f.like})` : ""} - ${f.why}`);
    for (const f of c.reuse) out.push(`  reuse  ${f.path}${f.symbol ? ` ${f.symbol}` : ""} - ${f.why}`);
  }
  const testLines = e.tests.filter((t) => t.uses.length > 0).map((t) => `  ${t.path} -> ${t.uses.join(", ")}`);
  if (testLines.length) out.push("Locked acceptance tests use:", ...testLines);
  if (e.risks.length) out.push(`Risks: ${e.risks.join("; ")}`);
  if (e.missing.length) out.push(`Searched for and NOT found: ${e.missing.join("; ")}`);
  if (e.gaps.length) out.push(`NOT mapped (decide these yourself from the context): ${e.gaps.join(", ")}`);
  let text = out.join("\n");
  // Real lines of the places that change, while they fit.
  const excerpts: string[] = [];
  for (const f of e.criteria.flatMap((c) => c.edit).filter((f) => f.lines)) {
    const ex = excerpt(cwd, f.path, f.lines, pad);
    if (!ex) continue;
    const block = `--- ${f.path}:${f.lines}\n${ex}`;
    if (text.length + excerpts.join("\n").length + block.length > maxChars) break;
    excerpts.push(block);
  }
  if (excerpts.length) text += `\nCode at the places that change:\n${excerpts.join("\n")}`;
  return clip(text, maxChars);
}

/* ------------------------------------------------------------------ */
/* Stage                                                               */
/* ------------------------------------------------------------------ */

/** The explorer's instructions: generic, built from the request, spec and locked tests. */
export function exploreGoal(wo: { title: string; intent: string }, spec: Spec, testFiles: readonly string[], notes?: string, feedback?: string): string {
  const parts = [
    `Request title: ${wo.title}`,
    `Request:\n${clip(wo.intent, 3000)}`,
    ...(notes ? [notes] : []),
    `Problem: ${spec.problem}`,
    `Acceptance criteria:\n${spec.acceptance.map((a) => `${a.id}: Given ${a.given}; When ${a.when}; Then ${a.then}`).join("\n")}`,
    ...(spec.findings?.length ? [`Already verified:\n${spec.findings.map((f) => `- ${f.question} -> ${f.answer}${f.evidence.length ? ` (${f.evidence.join(", ")})` : ""}`).join("\n")}`] : []),
    ...(spec.affectedAreas.length ? [`The spec names: ${spec.affectedAreas.join(", ")}`] : []),
    ...(spec.newFiles?.length ? [`The spec plans to create: ${spec.newFiles.join(", ")}`] : []),
    `Locked acceptance tests (already in this tree; read them, they must pass after the change): ${testFiles.join(", ")}`,
    [
      "Produce the implementation map. For EACH acceptance criterion:",
      "- edit: every existing file that must change, with the line numbers, including where new things must be registered or wired in (routes, navigation/menus, exports/index files, registries, API/IPC contracts, schemas, configuration);",
      "- create: every new file needed, inside an existing directory next to a similar file (name that sibling in `like`);",
      "- reuse: existing functions, components, services or hooks the change should call instead of writing new ones (file + symbol);",
      "- approach: 1-3 sentences on how the change makes the criterion true.",
      "If the change needs data the code does not provide yet, follow the existing data path layer by layer and list each layer that must change.",
      "For each locked test: the source files it imports or reads (`tests`). List what could break in `risks` and what you could not find in `missing`.",
    ].join("\n"),
  ];
  if (feedback) parts.push(`Your PREVIOUS exploration was incomplete. Fix this:\n${feedback}`);
  return parts.join("\n\n");
}

function trackedFiles(cwd: string): string[] {
  const r = tryGit(cwd, ["ls-files", "-z"]);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

function readIn(root: string, rel: string): string | undefined {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return undefined;
  }
}

/** The stored map, when it belongs to the current spec version and acceptance tests. */
export function loadExploration(deps: Pick<PipelineDeps, "store">, woId: string): Exploration | undefined {
  const e = deps.store.getArtifact<Exploration>(woId, EXPLORATION_ARTIFACT)?.body;
  if (!e) return undefined;
  const spec = deps.store.getArtifact<{ version?: number }>(woId, ARTIFACT.spec);
  const tests = deps.store.getArtifact<AcceptanceTestsArtifact>(woId, ARTIFACT.acceptanceTests)?.body;
  if (!spec || !tests || spec.version !== e.specVersion || tests.commitSha !== e.testsCommit) return undefined;
  return e.criteria.length > 0 ? e : undefined;
}

export const exploreStage: Stage = async ({ deps, wo, repo }): Promise<StageResult> => {
  const cfg = deps.config.explore;
  if (!cfg.enabled) return { type: "exploration_completed", payload: { skipped: true } };

  const specArt = deps.store.getArtifact<Spec>(wo.id, ARTIFACT.spec, undefined, { schema: SpecSchema });
  if (!specArt) return { type: "escalate", payload: { reason: "exploring: no spec artifact" } };
  const tests = deps.store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)?.body;
  if (!tests) return { type: "escalate", payload: { reason: "exploring: no acceptance_tests artifact" } };
  // Amendment: only the NEW criteria need code; the kept ones are implemented already (see followup.ts).
  const delta = tests.delta && tests.specVersion === specArt.version ? tests.delta : undefined;
  if (delta && delta.added.length === 0) return { type: "exploration_completed", payload: { skipped: true } };
  const spec = delta ? { ...specArt.body, acceptance: specArt.body.acceptance.filter((a) => delta.added.includes(a.id)) } : specArt.body;
  const mapTests = delta ? delta.newFiles : tests.files;

  const notes = humanNotesBlock(deps, wo.id);
  const key = `spec v${specArt.version} tests ${tests.commitSha} notes ${createHash("sha1").update(notes ?? "").digest("hex").slice(0, 10)}`;
  const stored = deps.store.getArtifact<Exploration>(wo.id, EXPLORATION_ARTIFACT)?.body;
  if (stored && stored.key === key && stored.criteria.length > 0) {
    return { type: "exploration_completed", payload: { usable: true, files: mappedFiles(stored).length, gaps: stored.gaps } };
  }

  const models = resolveRoles(deps.models, deps.config).explorer;
  if (models.length === 0) {
    deps.log(`explore ${wo.id}: no explorer model configured; planning continues without a map`);
    return { type: "exploration_completed", payload: { usable: false, gaps: ["no explorer model configured"] } };
  }

  const integ = ensureIntegration(deps, wo, repo);
  const files = trackedFiles(integ.path);
  const tree = treeFromFiles(files);
  const aliases = loadAliases((rel) => readIn(integ.path, rel), files.filter((f) => !f.includes("/")));
  const testSources = mapTests.map((p) => ({ path: p, content: readIn(integ.path, p) ?? "" }));
  const acIds = spec.acceptance.map((a) => a.id);

  let pack: string | undefined;
  try {
    const pinned = [
      ...mapTests,
      ...spec.affectedAreas,
      ...(spec.findings ?? []).flatMap((f) => f.evidence.map((e) => e.replace(/:\d+(?:-\d+)?$/, ""))),
    ].filter((p) => tree.files.has(p));
    pack = buildContextPack({
      repo,
      codeOnly: true,
      source: { kind: "dir", dir: integ.path },
      query: `${wo.title}\n${wo.intent}\n${spec.problem}\n${spec.acceptance.map((a) => `${a.given} ${a.when} ${a.then}`).join("\n")}`,
      pinnedFiles: [...new Set(pinned)].slice(0, 10),
      learnings: learningsFor(deps.paths.dataDir, repo.repoId, `${wo.title} ${spec.problem}`),
      maxChars: Math.min(deps.config.context.maxChars, 16_000),
      maxFiles: deps.config.context.maxFiles,
    }).text;
  } catch (e) {
    deps.log(`explore ${wo.id}: context pack failed (${(e as Error).message}); exploring without it`);
  }

  let best: Exploration | undefined;
  let feedback: string | undefined;
  const runBase = deps.store.listAttempts(wo.id, { taskId: "explore" }).length;
  for (let attempt = 0; attempt < cfg.attempts; attempt++) {
    const model = models[attempt % models.length]!;
    const modelName = `${model.provider}/${model.id}`;
    const transcriptPath = path.join(deps.paths.transcriptsDir, wo.id, "explore", `explore-${runBase + attempt + 1}.jsonl`);
    const task: WorkerTask = {
      id: "explore",
      cwd: integ.path,
      goal: exploreGoal(wo, spec, mapTests, notes, feedback),
      mode: "explore",
      filesWhitelist: [],
      protectedFiles: ["**"],
      budget: { maxTurns: cfg.maxTurns, maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs },
      retry: { maxRetries: deps.config.worker.providerRetries, baseDelayMs: deps.config.worker.providerRetryBaseMs },
      exploreNudgeAt: 0,
      ...(pack ? { contextPack: pack } : {}),
    };
    deps.log(`explore ${wo.id}: attempt ${attempt + 1}/${cfg.attempts} with ${modelName}`);
    const before = dirtyPaths(integ.path);
    let payload: ExplorePayload | undefined;
    let status = "error";
    try {
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
      const r = await deps.worker(task, model, { agentDir: deps.paths.agentDir, transcriptPath }).finally(() => revertStrayChanges(deps, integ.path, before, "explore"));
      payload = r.explore;
      status = r.status;
      recordUsage(deps, wo.id, "explore", modelName, { tokensIn: r.metrics.tokensIn, tokensOut: r.metrics.tokensOut, usd: r.metrics.costUsd }, payload ? "passed" : "failed", {
        status: r.status,
        failure: r.failure,
        turns: r.metrics.turns,
        ...(r.error ? { error: clip(r.error, 300) } : {}),
      });
    } catch (e) {
      deps.log(`explore ${wo.id}: worker crashed (${(e as Error).message})`);
      feedback = undefined;
      continue;
    }
    if (!payload) {
      const read = filesReadIn(transcriptPath, 12);
      feedback = `You ended (${status}) without calling submit_result.${read.length ? ` You already read: ${read.join(", ")}; do not read them again.` : ""} Call submit_result with the map before your budget runs out.`;
      continue;
    }
    const v = verifyExploration({ payload, tree, acIds, tests: testSources, testDirs: repo.map.testDirs, aliases, newFiles: spec.newFiles ?? [] });
    const ex: Exploration = { ...v, key, specVersion: specArt.version, testsCommit: tests.commitSha, model: modelName, text: "" };
    ex.text = renderExploration(integ.path, ex, cfg.excerptPad, cfg.maxChars);
    if (!best || explorationScore(ex) > explorationScore(best)) best = ex;
    deps.log(`explore ${wo.id}: ${mappedFiles(ex).length} mapped file(s)${ex.gaps.length ? `, unmapped: ${ex.gaps.join(", ")}` : ""}${ex.dropped.length ? `, ${ex.dropped.length} invalid path(s) dropped` : ""}`);
    if (ex.gaps.length === 0 && ex.dropped.length === 0) break;
    feedback = [
      ex.gaps.length ? `These criteria have no file to edit or create: ${ex.gaps.join(", ")}. Find where each one must change.` : "",
      ex.dropped.length ? `These paths were invalid (not opened / do not exist): ${ex.dropped.slice(0, 10).join("; ")}. Use only paths you opened.` : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (ex.gaps.length === 0) break; // complete map; invalid extras were simply dropped
  }

  if (!best) {
    deps.log(`explore ${wo.id}: no usable map after ${cfg.attempts} attempt(s); planning falls back to its own scout`);
    return { type: "exploration_completed", payload: { usable: false, gaps: ["the explorer returned no usable map"] } };
  }
  deps.store.putArtifact(wo.id, EXPLORATION_ARTIFACT, best);
  return { type: "exploration_completed", payload: { usable: true, files: mappedFiles(best).length, gaps: best.gaps } };
};
