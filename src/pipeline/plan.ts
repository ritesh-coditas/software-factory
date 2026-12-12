import { allPlanTasks, integrationHead } from "./followup.ts";
import { uiKitStageAddendum } from "../uikit/rules.ts";
import { learningsFor } from "./memory.ts";
import { git } from "../eval/gitutil.ts";
import { matchesAny } from "../worker/scope.ts";
import { PlanSchema, planOrder, validatePlan, SpecSchema, type Plan, type Spec, type Task } from "../schemas/index.ts";
import { buildContextPack } from "./context.ts";
import { resolveRoles } from "./config.ts";
import { clip, earlierFailuresBlock, ensureIntegration, humanNotesBlock, lastEvent, pinBase, reasonsSince, recordUsage } from "./common.ts";
import { scoutRepo, type ScoutReport } from "./scout.ts";
import { loadExploration, type Exploration } from "./explore.ts";
import { isTestPath } from "./testauthor.ts";
import { loadAliases, repoPathRefs, resolveImports, underAny, type AliasRule, type RepoTree } from "./testrefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type PipelineDeps, type Stage, type StageResult } from "./types.ts";

export const PLAN_REJECTED = "plan_rejected";

const SCHEMA_DESCRIPTION = `{
  "tasks": [
    {"id": "T1", "goal": "<what to change and why, 1-4 sentences>", "filesWhitelist": ["<repo-relative file or glob the coder may edit>"], "deps": [], "checks": [], "covers": ["AC-1"]}
  ],
  "excluded": [{"path": "<a spec path deliberately left out of every whitelist>", "why": "<reason>"}]
}`;

const SYSTEM = `ROLE: planner
You split an approved specification into coding tasks. Answer with JSON only.
Rules:
- Prefer ONE task for small work. Only add tasks when the work is truly separable; at most 6.
- Task ids are T1, T2, ... in order. deps lists ids of tasks that must finish first (no cycles).
- goal: concrete, says which behaviour to change in which files. No code.
- filesWhitelist: the ONLY files the coder may touch. Use exact paths from the repository context (or a new file inside an existing directory). Keep it small. Never use "**" or "*" for the whole repo. Do NOT whitelist test files: acceptance tests already exist and are locked.
- covers: acceptance criterion ids (AC-n) this task makes true. EVERY criterion must be covered by at least one task.
- checks: leave empty unless a specific check name (build, typecheck, lint, test) is clearly needed.
- Every source file or directory an acceptance test reads or imports must be editable by the task that covers that criterion: put it in that task's filesWhitelist.
- If "Scout findings" are given, they were copied from the real code: take file names from there (for example where routes or navigation are really defined). Never whitelist a file that does not exist unless the task creates it.
- Every path in the spec's "Affected areas" and "New files" must be in the filesWhitelist of some task. Only if one truly needs no change, list it in "excluded" with the reason.
- If an "Implementation map" is given, it was produced by an agent that explored the real code and every path in it exists: follow it. Each task covering a criterion must whitelist that criterion's "edit" and "create" files. If you leave one out, list it in "excluded" with the reason.
- "Findings" are verified answers about the code (what exists, where it is). Plan from them: reuse what exists, create only what the findings say is missing, and edit the exact files they name.
- A task that creates a new screen/module must also whitelist the file(s) that register or link it (routes, navigation, menus, registries) when the criteria need it to be reachable.
- If a request needs data the UI does not have yet, whitelist the data path too (the API/service/handler/hook layer the repo uses), not only the UI file.`;

/** Escape-free split of a glob into its literal directory prefix (segments before the first wildcard segment). */
function literalDirPrefix(glob: string): string {
  const segs = glob.split("/");
  const out: string[] = [];
  for (const s of segs.slice(0, -1)) {
    if (/[*?]/.test(s)) break;
    out.push(s);
  }
  return out.join("/");
}

const hasWildcard = (g: string) => /[*?]/.test(g);
const normGlob = (g: string) => g.trim().replace(/\\/g, "/").replace(/^\.\//, "");

export interface BaseTree {
  files: Set<string>;
  dirs: Set<string>;
}

export function readBaseTree(cache: string, baseSha: string): BaseTree {
  const out = git(cache, ["ls-tree", "-r", "--name-only", baseSha]);
  const files = new Set(out.split("\n").map((l) => l.trim()).filter(Boolean));
  const dirs = new Set<string>([""]);
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return { files, dirs };
}

/** Extra deterministic checks on top of validatePlan. Returns issues as strings prefixed with the task id. */
export function planExtraIssues(plan: Plan, tree: BaseTree, lockedTests: string[]): string[] {
  const issues: string[] = [];
  for (const t of plan.tasks) {
    const goal = t.goal.trim();
    if (!goal) issues.push(`${t.id}: goal is empty`);
    else if (goal.length > 1500) issues.push(`${t.id}: goal is too long (${goal.length} chars, max 1500); shorten it`);
    for (const raw of t.filesWhitelist) {
      const g = normGlob(raw);
      const hit = lockedTests.find((f) => matchesAny(f, [g]));
      if (hit) issues.push(`${t.id}: whitelist "${g}" matches locked acceptance test ${hit}; remove it (tests are not to be edited)`);
      if (!hasWildcard(g)) {
        if (tree.files.has(g)) continue;
        if (tree.dirs.has(g)) {
          issues.push(`${t.id}: whitelist "${g}" is a directory; write "${g}/**" or list files`);
          continue;
        }
        const parent = g.includes("/") ? g.slice(0, g.lastIndexOf("/")) : "";
        // One new directory below an existing one is allowed (a new feature folder), as the exploration map allows it:
        // rejecting it here contradicted the map ("must create X" vs "directory of X does not exist") and no plan passed.
        const grand = parent.includes("/") ? parent.slice(0, parent.lastIndexOf("/")) : "";
        if (!tree.dirs.has(parent) && !(parent !== "" && grand !== "" && tree.dirs.has(grand)))
          issues.push(`${t.id}: whitelist "${g}": directory "${parent}" does not exist in the repository (a new file may go in an existing directory or in ONE new directory directly below an existing one)`);
      } else {
        const prefix = literalDirPrefix(g);
        const matchesFile = [...tree.files].some((f) => matchesAny(f, [g]));
        const prefixParent = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
        if (!matchesFile && !tree.dirs.has(prefix) && !(prefixParent !== "" && tree.dirs.has(prefixParent))) issues.push(`${t.id}: whitelist "${g}" matches no existing file and directory "${prefix}" does not exist`);
      }
    }
  }
  return issues;
}

/** True when some whitelist glob can touch something inside `dir` (a glob under it, or a wildcard glob above it). */
function coversDir(globs: readonly string[], dir: string): boolean {
  return globs.some((raw) => {
    const g = normGlob(raw).replace(/\/+$/, "");
    if (g === dir || g.startsWith(`${dir}/`)) return true;
    if (!hasWildcard(g)) return false;
    const prefix = literalDirPrefix(g);
    return prefix === "" || dir === prefix || dir.startsWith(`${prefix}/`);
  });
}

/**
 * Every existing source file (and directory) an acceptance test names must be editable by at least one task.
 * Live run wo_2f98bda0a5c5: the tests read DashboardLists.tsx and router.tsx, no task could edit them, and seven coder
 * attempts spent all their turns concluding the task was impossible.
 */
export function testCoverageIssues(plan: Plan, tests: ReadonlyArray<{ path: string; content: string }>, tree: RepoTree, testDirs: readonly string[]): string[] {
  const all = plan.tasks.flatMap((t) => t.filesWhitelist.map(normGlob));
  const issues: string[] = [];
  const reported = new Set<string>();
  for (const t of tests) {
    const refs = repoPathRefs(t.content, tree);
    for (const f of refs.files) {
      if (reported.has(f) || isTestPath(f, testDirs)) continue;
      if (all.some((g) => matchesAny(f, [g]))) continue;
      reported.add(f);
      issues.push(`acceptance test ${t.path} reads "${f}", but no task may edit it: add it to the filesWhitelist of the task that covers that criterion`);
    }
    for (const d of refs.dirs) {
      if (reported.has(d) || coversDir(all, d)) continue;
      reported.add(d);
      issues.push(`acceptance test ${t.path} looks inside directory "${d}", but no task may edit anything there: whitelist the file(s) to add or change in "${d}"`);
    }
  }
  return issues;
}

/** "AC-n" ids a test file mentions (in names or comments). */
const acIdsIn = (content: string): string[] => [...new Set(content.match(/(?<![\w-])AC-\d+(?!\d)/g) ?? [])];

/**
 * Imports of each locked test, checked against the tasks that cover the test's criteria (not just any task):
 *  - an imported file the spec says will be CREATED must be whitelisted by a covering task (otherwise nobody may create it);
 *  - at least one source file the test imports or reads must be editable by a covering task (otherwise the test cannot be
 *    turned green by this plan, or it does not exercise the change at all).
 * Imports are resolved generically (relative, tsconfig paths, package.json imports, python modules).
 */
export function importCoverageIssues(
  plan: Plan,
  tests: ReadonlyArray<{ path: string; content: string }>,
  tree: RepoTree,
  testDirs: readonly string[],
  opts: { aliases?: readonly AliasRule[]; newFiles?: readonly string[] } = {},
): string[] {
  const issues: string[] = [];
  const planned = new Set(opts.newFiles ?? []);
  for (const t of tests) {
    const acs = acIdsIn(t.content);
    const covering = plan.tasks.filter((task) => acs.length === 0 || task.covers.some((c) => acs.includes(c)));
    const globs = (covering.length ? covering : plan.tasks).flatMap((task) => task.filesWhitelist.map(normGlob));
    const editable = (f: string) => globs.some((g) => matchesAny(f, [g]));
    const imports = resolveImports(t.content, t.path, tree, opts.aliases ?? [], planned).filter((i) => (i.exists || i.planned) && !isTestPath(i.path, testDirs));
    for (const i of imports.filter((x) => x.planned && !editable(x.path))) {
      issues.push(`acceptance test ${t.path} imports "${i.spec}", the new file ${i.path} the spec plans to create, but no task covering ${acs.join(",") || "its criteria"} may create it: whitelist it`);
    }
    const literal = repoPathRefs(t.content, tree).files.filter((f) => !isTestPath(f, testDirs));
    const touched = [...imports.map((i) => i.path), ...literal];
    if (touched.length > 0 && !touched.some(editable)) {
      issues.push(`acceptance test ${t.path} only uses ${touched.slice(0, 5).join(", ")}, none of which a task covering ${acs.join(",") || "its criteria"} may edit: whitelist the file(s) that must change for it to pass`);
    }
  }
  return issues;
}

/**
 * The exploration map is binding: every file it says a criterion must edit or create has to be in the whitelist of a task
 * covering that criterion (or of any task when no task covers it, which validatePlan reports separately), unless excluded.
 */
export function explorationIssues(plan: Plan, map: Pick<Exploration, "criteria"> | undefined): string[] {
  if (!map) return [];
  const excluded = new Set((plan.excluded ?? []).map((e) => normGlob(e.path).replace(/\/+$/, "")));
  const issues: string[] = [];
  for (const c of map.criteria) {
    const covering = plan.tasks.filter((t) => t.covers.includes(c.id));
    const globs = (covering.length ? covering : plan.tasks).flatMap((t) => t.filesWhitelist.map(normGlob));
    const owner = covering.length ? `a task covering ${c.id}` : "any task";
    for (const f of [...c.edit.map((e) => ({ path: e.path, verb: "edit" })), ...c.create.map((e) => ({ path: e.path, verb: "create" }))]) {
      if (excluded.has(f.path) || globs.some((g) => matchesAny(f.path, [g]))) continue;
      issues.push(`the implementation map says ${c.id} must ${f.verb} "${f.path}", but ${owner} may not touch it: whitelist it there, or list it in "excluded" with the reason it needs no change`);
    }
  }
  return issues;
}

/** Every existing spec path and every planned new file must be in some whitelist, unless the plan excludes it with a reason. */
export function specPathIssues(plan: Plan, spec: Pick<Spec, "affectedAreas" | "newFiles">, tree: RepoTree): string[] {
  const globs = plan.tasks.flatMap((t) => t.filesWhitelist.map(normGlob));
  const excluded = new Set((plan.excluded ?? []).map((e) => normGlob(e.path).replace(/\/+$/, "")));
  const issues: string[] = [];
  for (const raw of [...spec.affectedAreas, ...(spec.newFiles ?? [])]) {
    const p = normGlob(raw).replace(/\/+$/, "");
    if (!p || excluded.has(p)) continue;
    const isDir = !tree.files.has(p) && tree.dirs.has(p);
    const ok = isDir ? coversDir(globs, p) : globs.some((g) => matchesAny(p, [g]));
    if (!ok) issues.push(`spec path "${p}" is in no task's filesWhitelist: whitelist it in the task that changes it, or list it in "excluded" with the reason it needs no change`);
  }
  return issues;
}

/** Alias rules of the base tree (tsconfig paths / package.json imports), read through git. */
export function baseAliases(cache: string, baseSha: string, tree: RepoTree): AliasRule[] {
  return loadAliases(
    (rel) => {
      if (!tree.files.has(rel)) return undefined;
      try {
        return git(cache, ["show", `${baseSha}:${rel}`]);
      } catch {
        return undefined;
      }
    },
    [...tree.files].filter((f) => !f.includes("/")),
  );
}

/** Locked acceptance test sources at the commit that added them (empty when unreadable). */
/** The locked tests' text for the planner (what each task must make pass, and which new files they import). */
function lockedTestsText(sources: ReadonlyArray<{ path: string; content: string }>, max = 6000): string {
  if (sources.length === 0) return "";
  const per = Math.max(800, Math.floor(max / sources.length));
  return `Locked acceptance tests (the definition of done; plan so each task's tests can pass when it finishes):\n${sources.map((f) => `--- ${f.path}\n${clip(f.content, per)}`).join("\n")}`;
}

function lockedTestSources(cache: string, tests: AcceptanceTestsArtifact | undefined): Array<{ path: string; content: string }> {
  if (!tests) return [];
  const out: Array<{ path: string; content: string }> = [];
  for (const f of tests.files) {
    try {
      out.push({ path: f, content: git(cache, ["show", `${tests.commitSha}:${f}`]) });
    } catch {
      /* unreadable: skip the coverage check for this file */
    }
  }
  return out;
}

/**
 * A task that covers a criterion runs that criterion's locked tests (and the static gates over them). When those tests
 * import a file the change creates, the creating task must be the task itself or one of its dependencies; otherwise the
 * covering task is judged before the file exists and can never pass (run 2 N26: the tests imported a file a LATER
 * task created, so typecheck failed for every candidate of the earlier one).
 */
export function testOrderIssues(plan: Plan, newFiles: readonly string[], sources: ReadonlyArray<{ path: string; content: string }>): string[] {
  if (newFiles.length === 0 || sources.length === 0) return [];
  const stem = (p: string) => p.replace(/\.(m|c)?[jt]sx?$/, "").split("/").pop()!;
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const ancestors = (id: string, seen = new Set<string>()): Set<string> => {
    for (const d of byId.get(id)?.deps ?? []) if (!seen.has(d)) {
      seen.add(d);
      ancestors(d, seen);
    }
    return seen;
  };
  const issues: string[] = [];
  for (const t of plan.tasks) {
    for (const ac of t.covers) {
      const re = new RegExp(`(?<![\\w-])${ac}(?!\\d)`);
      for (const src of sources.filter((f) => re.test(f.content))) {
        for (const nf of newFiles.filter((n) => new RegExp(`['"][^'"]*${stem(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.[\\w]+)?['"]`).test(src.content))) {
          const creators = plan.tasks.filter((c) => matchesAny(nf, c.filesWhitelist)).map((c) => c.id);
          if (creators.length === 0) continue; // reported by the coverage checks
          const ok = creators.includes(t.id) || creators.some((c) => ancestors(t.id).has(c));
          if (!ok)
            issues.push(`${t.id} covers ${ac}, whose locked test ${src.path} imports ${nf}, but ${nf} is created by ${creators.join("/")}: make ${t.id} depend on ${creators[0]} (or create ${nf} in ${t.id})`);
        }
      }
    }
  }
  return [...new Set(issues)];
}

/** What the scout should find out before the plan is written. */
export function planScoutQuestion(spec: Spec, lockedTests: readonly string[], intent?: string): string {
  return [
    ...(intent ? [`Original request:\n${clip(intent, 2000)}`] : []),
    `Problem: ${spec.problem}`,
    ...(spec.findings?.length ? [`Already verified:\n${spec.findings.map((f) => `- ${f.question} -> ${f.answer}${f.evidence.length ? ` (${f.evidence.join(", ")})` : ""}`).join("\n")}`] : []),
    ...(spec.newFiles?.length ? [`Files the change will create: ${spec.newFiles.join(", ")}`] : []),
    `Acceptance criteria:\n${spec.acceptance.map((a) => `${a.id}: Given ${a.given}; When ${a.when}; Then ${a.then}`).join("\n")}`,
    lockedTests.length ? `Locked acceptance tests (already written, must pass after the change): ${lockedTests.join(", ")}` : "",
    "A planner that cannot see the code will now decide which files each coding task may edit. Find out:",
    "- for each acceptance test: every source file and directory it reads, lists or imports (with line numbers in the test);",
    "- which existing files must change for each criterion, and where routes, navigation, tabs or registries are really defined;",
    "- which existing services, hooks, components or helpers the change should reuse, and where they are.",
    "Report exact paths you opened. Say plainly when a file a test expects does not exist yet.",
  ]
    .filter(Boolean)
    .join("\n");
}

async function scoutForPlan(deps: PipelineDeps, wo: Parameters<Stage>[0]["wo"], repo: Parameters<Stage>[0]["repo"], spec: Spec, specVersion: number, tests: AcceptanceTestsArtifact | undefined): Promise<ScoutReport | undefined> {
  try {
    const integ = ensureIntegration(deps, wo, repo);
    return await scoutRepo(deps, {
      woId: wo.id,
      stage: "plan",
      cwd: integ.path,
      key: `spec v${specVersion} tests ${tests?.commitSha ?? "none"}`,
      question: planScoutQuestion(spec, tests?.files ?? [], wo.intent),
    });
  } catch (e) {
    deps.log(`plan: scout skipped (${(e as Error).message})`);
    return undefined;
  }
}

/** Rewrite whitelist entries that name an existing directory (no wildcard) as `dir/**`. Everything else is kept as is. */
export function expandDirWhitelists(plan: Plan, tree: BaseTree): Plan {
  return {
    ...plan,
    tasks: plan.tasks.map((t) => ({
      ...t,
      filesWhitelist: t.filesWhitelist.map((raw) => {
        const g = normGlob(raw).replace(/\/+$/, "");
        return g && !hasWildcard(g) && !tree.files.has(g) && tree.dirs.has(g) ? `${g}/**` : raw;
      }),
    })),
  };
}

/** Normalise a valid plan:trimmed/deduped globs, sorted unique deps/covers, tasks in dependency order. */
export function normalisePlan(plan: Plan): Plan {
  const uniq = (xs: string[]) => [...new Set(xs)];
  const tasks = plan.tasks.map((t) => ({
    ...t,
    goal: t.goal.trim(),
    filesWhitelist: uniq(t.filesWhitelist.map(normGlob).filter(Boolean)),
    deps: uniq(t.deps).sort(),
    checks: uniq(t.checks.map((c) => c.trim()).filter(Boolean)),
    covers: uniq(t.covers).sort(),
  }));
  const excluded = (plan.excluded ?? []).map((e) => ({ path: normGlob(e.path), why: e.why.trim() })).filter((e) => e.path && e.why);
  return { tasks: planOrder({ tasks }), ...(excluded.length ? { excluded } : {}) };
}

/** Prompt block for an amendment plan: what is merged already, what to add, what to undo. */
export function amendmentPlanBlock(delta: NonNullable<AcceptanceTestsArtifact["delta"]>, merged: readonly Task[]): string {
  return [
    "# AMENDMENT: plan ONLY the change the amendment asks for",
    "This work order was already implemented for its earlier criteria; that code is merged in the tree you see. These tasks are DONE (do not repeat them):",
    ...(merged.length ? merged.map((t) => `- ${t.id}: ${clip(t.goal, 200)} (files: ${t.filesWhitelist.join(", ")})`) : ["- (none merged yet)"]),
    delta.added.length ? `New criteria to implement (tasks must cover exactly these): ${delta.added.join(", ")}. Their tests: ${delta.newFiles.join(", ") || "(see locked tests)"}.` : "",
    delta.removed.length
      ? delta.added.length
        ? `Removed or replaced criteria: ${delta.removed.join(", ")}. Most were replaced by the new criteria above (a changed criterion gets a new id): the tasks for the new criteria rewrite that code. Only behaviour no new criterion asks for must be undone; a task that undoes it may list the removed id in "covers" (optional).`
        : `Removed criteria (tasks must cover them and UNDO the code that implemented them; their tests were deleted): ${delta.removed.join(", ")}.`
      : "",
    `Kept criteria (already implemented and tested; do not cover them): ${delta.kept.join(", ") || "(none)"}.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Give a delta plan task ids after every earlier task (T<max+1>...), rewriting deps accordingly. */
export function renumberAfter(plan: Plan, earlier: readonly Task[]): Plan {
  const max = Math.max(0, ...earlier.map((t) => Number(/^T(\d+)$/.exec(t.id)?.[1] ?? 0)));
  if (max === 0) return plan;
  const map = new Map(plan.tasks.map((t, i) => [t.id, `T${max + i + 1}`]));
  return { ...plan, tasks: plan.tasks.map((t) => ({ ...t, id: map.get(t.id)!, deps: t.deps.map((d) => map.get(d) ?? d) })) };
}

export const planStage: Stage = async ({ deps, wo, repo }): Promise<StageResult> => {
  const [model, ...fallbackModels] = resolveRoles(deps.models, deps.config).planner;
  if (!model) return { type: "escalate", payload: { reason: "planner model failed: no planner model configured" } };

  const specArt = deps.store.getArtifact<Spec>(wo.id, ARTIFACT.spec, undefined, { schema: SpecSchema });
  if (!specArt) return { type: "escalate", payload: { reason: "planning: no spec artifact" } };
  const spec = specArt.body;
  const tests = deps.store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)?.body;
  const lockedTests = tests?.files ?? [];
  const base = pinBase(deps, wo, repo);
  // Amendment: the work for the earlier criteria is merged on the integration branch. Plan only the delta, against that
  // head, with task ids after every earlier one (so the implement ledger keeps the merged tasks and runs only new ones).
  const delta = tests?.delta && tests.specVersion === specArt.version ? tests.delta : undefined;
  const mergedPlan = delta ? deps.store.getArtifact<Plan>(wo.id, ARTIFACT.plan)?.body : undefined;
  const treeRef = delta ? (integrationHead(deps, wo.id) ?? base.baseSha) : base.baseSha;
  if (delta && mergedPlan && delta.added.length === 0 && delta.removed.length === 0) {
    deps.log(`plan ${wo.id}: amendment changed no criterion; keeping the merged plan`);
    deps.store.putArtifact(wo.id, ARTIFACT.plan, mergedPlan, { schema: PlanSchema });
    return { type: "plan_validated", payload: { taskCount: mergedPlan.tasks.length }, actor: "system" };
  }
  // The exploring stage's map is the planner's view of the code. Without one (disabled / failed), a quick scout looks instead.
  const map = loadExploration(deps, wo.id);
  const scout = map ? undefined : await scoutForPlan(deps, wo, repo, spec, specArt.version, tests);
  const mapPins = map ? [...new Set(map.criteria.flatMap((c) => [...c.edit.map((f) => f.path), ...c.reuse.map((f) => f.path)]))].slice(0, 12) : [];

  const pack = buildContextPack({
    repo,
      codeOnly: true,
    source: { kind: "ref", repoDir: base.cache, ref: treeRef },
    query: [spec.problem, ...spec.acceptance.map((a) => `${a.given} ${a.when} ${a.then}`), ...spec.affectedAreas].join("\n"),
    extraTerms: spec.affectedAreas,
    ...(map ? { pinnedFiles: mapPins } : scout ? { pinnedFiles: scout.keyFiles.map((f) => f.path) } : {}),
    learnings: learningsFor(deps.paths.dataDir, wo.repoId, spec.problem + " " + spec.affectedAreas.join(" ")),
    maxChars: deps.config.context.maxChars,
    maxFiles: deps.config.context.maxFiles,
  });

  const acText = spec.acceptance.map((a) => `${a.id}: Given ${a.given}; When ${a.when}; Then ${a.then}`).join("\n");
  const notes = humanNotesBlock(deps, wo.id);
  const parts = [
    `Title: ${wo.title}`,
    `Original request:\n${clip(wo.intent, 4000)}`,
    notes ?? "",
    `Problem: ${spec.problem}`,
    `Acceptance criteria:\n${acText}`,
    spec.findings?.length ? `Findings (verified answers about the code):\n${spec.findings.map((f) => `- ${f.question} -> ${f.answer}${f.evidence.length ? ` (evidence: ${f.evidence.join(", ")})` : " (unverified)"}`).join("\n")}` : "",
    spec.outOfScope.length ? `Out of scope: ${spec.outOfScope.join("; ")}` : "",
    spec.affectedAreas.length ? `Affected areas (existing; must be whitelisted or excluded): ${spec.affectedAreas.join(", ")}` : "",
    spec.newFiles?.length ? `New files (to create; must be whitelisted): ${spec.newFiles.join(", ")}` : "",
    lockedTests.length ? `Locked acceptance test files (never whitelist these):\n${lockedTests.join("\n")}` : "No acceptance test files exist yet.",
    lockedTests.length ? lockedTestsText(lockedTestSources(base.cache, tests)) : "",
    map?.text ?? scout?.text ?? "",
    `Repository context:\n${pack.text}`,
  ].filter(Boolean);
  if (delta) parts.splice(2, 0, amendmentPlanBlock(delta, allPlanTasks(deps, wo.id)));

  // Only feedback from this line of planning is relevant: after the last validation AND after the exploration that
  // started it (a plan rejected before an amendment was judged against another spec and other tests).
  const evs = deps.store.listEvents(wo.id);
  const lineStart = [...evs].reverse().find((e) => e.type === "plan_validated" || e.type === "exploration_completed")?.seq ?? 0;
  const invalid = lastEvent(deps, wo.id, "plan_invalid");
  const prevInvalid = invalid && invalid.seq > lineStart ? invalid : undefined;
  const prevPlan = deps.store.getArtifact(wo.id, PLAN_REJECTED);
  if (prevInvalid) {
    const reason = String((prevInvalid.payload as { reason?: unknown }).reason ?? "");
    if (prevPlan) parts.push(`Your previous plan was REJECTED. Previous plan:\n${clip(JSON.stringify(prevPlan.body, null, 2), 4000)}`);
    parts.push(`Why it was rejected (fix EVERY point):\n${clip(reason, 6000)}`);
    const history = earlierFailuresBlock(evs.filter((e) => e.type === "plan_invalid" && e.seq > lineStart).map((e) => String((e.payload as { reason?: unknown }).reason ?? "")));
    if (history) parts.push(history);
  }
  parts.push(`Return JSON: ${SCHEMA_DESCRIPTION}`);

  const llm = deps.config.llm;
  const res = await deps.llm.completeJson({
    stage: "plan",
    model,
    fallbackModels,
    system: SYSTEM + uiKitStageAddendum(repo.uiKit, "plan"),
    user: parts.join("\n\n"),
    schema: PlanSchema,
    schemaDescription: SCHEMA_DESCRIPTION,
    maxRepairs: llm.maxRepairs,
    timeoutMs: llm.timeoutMs,
    temperature: llm.temperature,
    maxTokens: llm.maxTokens,
  });
  recordUsage(deps, wo.id, "plan", res.model, res.usage, res.ok ? "passed" : "failed");
  if (!res.ok) {
    const msg = `planner model failed: ${res.error.kind}: ${clip(res.error.message, 300)}`;
    // Unusable JSON from a weak model is a retryable planning failure (bounded by the planning budget), like the test
    // author's; provider/auth failures are not.
    if (res.error.kind === "invalid_json" || res.error.kind === "schema") return { type: "plan_invalid", payload: { reason: `${msg}. Return ONE JSON object with exactly the keys of the JSON shape.` }, actor: "model", usage: res.usage };
    return { type: "escalate", payload: { reason: msg }, usage: res.usage };
  }

  const tree = readBaseTree(base.cache, treeRef);
  // A bare directory in a whitelist has one obvious meaning; fixing it here saves a whole planner round trip.
  const plan = expandDirWhitelists(res.value, tree);
  // Amendment: the plan must cover the new criteria; removed ones are usually REPLACED by new ones (a changed criterion
  // gets a new id), so naming them is optional. Only a pure removal must cover them (the undo).
  const planIds = delta ? (delta.added.length ? delta.added : delta.removed) : spec.acceptance.map((a) => a.id);
  const optionalIds = delta && delta.added.length ? delta.removed : [];
  const issues = validatePlan(plan, { acIds: planIds, optionalAcIds: optionalIds }).map((i) => (i.taskId ? `${i.taskId}: ${i.message}` : i.message));
  // Extra checks need a sane graph only for naming; they never throw.
  issues.push(...planExtraIssues(plan, tree, lockedTests));
  const allSources = lockedTestSources(base.cache, tests);
  // In an amendment only the NEW tests still need code; kept (and edited) tests already pass on the merged work.
  const sources = delta ? allSources.filter((s) => delta.newFiles.includes(s.path)) : allSources;
  issues.push(...testCoverageIssues(plan, sources, tree, repo.map.testDirs));
  issues.push(...importCoverageIssues(plan, sources, tree, repo.map.testDirs, { aliases: baseAliases(base.cache, treeRef, tree), newFiles: spec.newFiles ?? [] }));
  if (!delta) issues.push(...specPathIssues(plan, spec, tree));
  issues.push(...explorationIssues(plan, delta && map ? { criteria: map.criteria.filter((c) => delta.added.includes(c.id)) } : map));
  issues.push(...testOrderIssues(plan, spec.newFiles ?? [], sources));

  if (issues.length > 0) {
    deps.store.putArtifact(wo.id, PLAN_REJECTED, plan);
    // One issue per line: joined with "; " and clipped head+tail, the middle issues were lost and never fixed.
    return { type: "plan_invalid", payload: { reason: issues.map((i) => `- ${i}`).join("\n") }, actor: "model", usage: res.usage };
  }
  const normalised = delta ? renumberAfter(normalisePlan(plan), allPlanTasks(deps, wo.id)) : normalisePlan(plan);
  if (delta) deps.log(`plan ${wo.id}: amendment plan ${normalised.tasks.map((t) => t.id).join(", ")} (merged earlier: ${allPlanTasks(deps, wo.id).map((t) => t.id).join(", ") || "-"})`);
  deps.store.putArtifact(wo.id, ARTIFACT.plan, normalised, { schema: PlanSchema });
  return { type: "plan_validated", payload: { taskCount: normalised.tasks.length }, actor: "model", usage: res.usage };
};
