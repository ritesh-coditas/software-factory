import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Work order + state machine vocabulary                               */
/* ------------------------------------------------------------------ */

export const WO_STATES = [
  "created", // intake wrote it; nothing done yet
  "triage", // classifying bug/feature/size
  "awaiting_decomposition_approval", // big intent split into sub-work-orders, human must approve
  "split", // terminal for the parent: children carry on
  "spec_drafting",
  "awaiting_spec_approval", // human gate 1
  "test_authoring", // acceptance tests from the approved spec; must be red on base
  "exploring", // read-only pi worker maps each criterion to the files to edit / create / reuse
  "planning", // tasks JSON {id, goal, files_whitelist, deps, checks}
  "implementing", // best-of-N per task
  "integrating", // full suite + acceptance tests + regression vs baseline
  "reviewing", // narrow cross-family reviewers
  "delivering", // rebase, re-run gates, branch + receipt
  "awaiting_merge", // human gate 2
  "done",
  "escalated", // needs a human (reason recorded)
  "cancelled",
  "absorbed", // terminal: a follow-up request that was folded into another work order (amendment or duplicate)
] as const;
export const WoStateSchema = z.enum(WO_STATES);
export type WoState = z.infer<typeof WoStateSchema>;
export const TERMINAL_STATES: readonly WoState[] = ["done", "cancelled", "split", "absorbed"];

export const WoKindSchema = z.enum(["bug", "feature", "module", "unknown"]);
export const SizeSchema = z.enum(["xs", "s", "m", "l", "xl"]);

export const IntakeSourceSchema = z.object({
  adapter: z.enum(["intent", "jira", "github"]),
  /** Tracker key/URL, e.g. "PROJ-123" or "owner/repo#45". Absent for direct intent. */
  ref: z.string().optional(),
});

export const CountersSchema = z.object({
  /** Review → implement rework loops. */
  rework: z.number().int().default(0),
  /** Integration failures → implement loops. */
  integrationRetries: z.number().int().default(0),
  /** Test-author attempts that were red for the wrong reason / not red. */
  testAuthorRetries: z.number().int().default(0),
  /** Spec rejections by the human. */
  specRevisions: z.number().int().default(0),
});
export type Counters = z.infer<typeof CountersSchema>;

export const WorkOrderSchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  repoId: z.string(),
  title: z.string().min(1),
  /** The raw intent/ticket text. Never rewritten; derived artifacts live in artifacts. */
  intent: z.string().min(1),
  source: IntakeSourceSchema,
  kind: WoKindSchema.default("unknown"),
  size: SizeSchema.optional(),
  state: WoStateSchema,
  /** State to return to when an escalated work order is resumed. */
  resumeState: WoStateSchema.nullable().default(null),
  escalationReason: z.string().nullable().default(null),
  counters: CountersSchema,
  /** Optimistic concurrency token; bumped by every transition. */
  version: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkOrder = z.infer<typeof WorkOrderSchema>;

export const NewWorkOrderSchema = z.object({
  repoId: z.string().min(1),
  title: z.string().min(1).max(300),
  intent: z.string().min(1),
  source: IntakeSourceSchema.default({ adapter: "intent" }),
  parentId: z.string().nullable().default(null),
});
export type NewWorkOrder = z.input<typeof NewWorkOrderSchema>;

/* ------------------------------------------------------------------ */
/* Events (the append-only log) — one payload schema per event type    */
/* ------------------------------------------------------------------ */

const Actor = z.enum(["system", "human", "model"]).default("system");

export const EVENT_PAYLOADS = {
  started: z.object({}).passthrough(),
  triage_completed: z.object({ kind: WoKindSchema, size: SizeSchema, route: z.enum(["single", "decompose"]) }),
  decomposition_proposed: z.object({ children: z.array(z.object({ title: z.string(), intent: z.string(), dependsOn: z.array(z.number().int()).default([]) })).min(2) }),
  decomposition_approved: z.object({ by: z.string() }),
  decomposition_rejected: z.object({ by: z.string(), feedback: z.string() }),
  spec_drafted: z.object({ specVersion: z.number().int() }),
  spec_has_open_questions: z.object({ questions: z.array(z.string()).min(1) }),
  spec_approved: z.object({ by: z.string(), specVersion: z.number().int() }),
  spec_rejected: z.object({ by: z.string(), feedback: z.string() }),
  tests_authored: z.object({ testFiles: z.array(z.string()).min(1) }),
  tests_invalid: z.object({ reason: z.string() }),
  /**
   * The test author found criteria that cannot be tested in this repository's runnable test tiers (e.g. "the screen
   * lists every bill" with no DOM test library). Goes back to spec drafting with the reasons; counts as a spec revision.
   */
  tests_untestable: z.object({
    reason: z.string(),
    criteria: z.array(z.object({ ac: z.string(), why: z.string(), suggestion: z.string().optional() })).min(1),
  }),
  exploration_completed: z.object({
    /** Exploration is disabled in the pipeline config. */
    skipped: z.boolean().optional(),
    /** The explorer produced nothing usable; planning falls back to its own scout. */
    usable: z.boolean().optional(),
    files: z.number().int().nonnegative().optional(),
    gaps: z.array(z.string()).optional(),
  }),
  plan_validated: z.object({ taskCount: z.number().int().positive() }),
  plan_invalid: z.object({ reason: z.string() }),
  implementation_completed: z.object({ tasks: z.number().int().nonnegative() }),
  implementation_failed: z.object({ taskId: z.string(), reason: z.string(), cause: z.string().optional() }),
  integration_passed: z.object({}).passthrough(),
  integration_failed: z.object({ failedGates: z.array(z.string()), /** Gate output summary: kept on the event so later fix-ups see EVERY earlier failure (the artifact is overwritten). */ reason: z.string().optional() }),
  review_passed: z.object({}).passthrough(),
  review_rework: z.object({ findings: z.array(z.string()).min(1), taskIds: z.array(z.string()).default([]) }),
  review_escalated: z.object({ reason: z.string() }),
  delivered: z.object({ branch: z.string(), headSha: z.string(), receiptPath: z.string().optional() }),
  merged: z.object({ by: z.string(), sha: z.string().optional() }),
  merge_rejected: z.object({ by: z.string(), feedback: z.string() }),
  escalate: z.object({ reason: z.string() }),
  resume: z.object({
    by: z.string(),
    note: z.string().optional(),
    /** override target; default = resumeState */
    to: WoStateSchema.optional(),
    /** Loop counters before the resume reset them (reports show totals across resumes). */
    previousCounters: z.record(z.number()).optional(),
    /** Why the work order had escalated (set by the store): the resumed stage must know what failed, not start blind. */
    escalationReason: z.string().optional(),
    /** The state it escalated from. */
    escalatedFrom: z.string().optional(),
  }),
  cancel: z.object({ by: z.string(), reason: z.string().optional() }),
  /**
   * A follow-up request changes what this (in-flight) work order must do. Code moves it back to spec drafting (the spec is
   * redrafted with the amendment, keeping unchanged criteria and committed work); see docs/FOLLOWUPS.md.
   */
  amend_requested: z.object({ fromWo: z.string(), title: z.string(), text: z.string().min(1), by: z.string().default("system"), reason: z.string().optional() }),
  /** This follow-up request was folded into another work order (an amendment or a duplicate): terminal, audit trail kept. */
  absorbed: z.object({ into: z.string(), relation: z.enum(["amend", "duplicate"]), reason: z.string().default("") }),
} as const;
export type EventType = keyof typeof EVENT_PAYLOADS;
export const EVENT_TYPES = Object.keys(EVENT_PAYLOADS) as EventType[];
export const EventTypeSchema = z.enum(EVENT_TYPES as [EventType, ...EventType[]]);
export type EventPayload<T extends EventType> = z.infer<(typeof EVENT_PAYLOADS)[T]>;

export const EventRecordSchema = z.object({
  id: z.number().int(),
  woId: z.string(),
  seq: z.number().int(),
  type: z.string(),
  fromState: WoStateSchema.nullable(),
  toState: WoStateSchema.nullable(),
  actor: Actor,
  payload: z.record(z.unknown()),
  at: z.string(),
});
export type EventRecord = z.infer<typeof EventRecordSchema>;

/* ------------------------------------------------------------------ */
/* Spec / Plan / Task                                                  */
/* ------------------------------------------------------------------ */

export const AcceptanceCriterionSchema = z.object({
  id: z.string().regex(/^AC-\d+$/),
  given: z.string().min(1),
  when: z.string().min(1),
  then: z.string().min(1),
});

/** An answer to a question the request asked (or implied), backed by code the scout actually read. */
export const FindingSchema = z.object({
  question: z.string().min(1),
  answer: z.string().min(1),
  /** "path" or "path:line(-line)" references; verified to exist when produced by the scout. */
  evidence: z.array(z.string()).default([]),
  verified: z.boolean().default(false),
});
export type Finding = z.infer<typeof FindingSchema>;

export const SpecSchema = z.object({
  problem: z.string().min(1),
  acceptance: z.array(AcceptanceCriterionSchema).min(1),
  outOfScope: z.array(z.string()).default([]),
  /** EXISTING repo files/dirs the change touches (validated against the base tree). */
  affectedAreas: z.array(z.string()).default([]),
  /** Files the change must CREATE (parent directory exists). Tests may import them; the plan must whitelist them. */
  newFiles: z.array(z.string()).optional(),
  /** Answers to the request's questions (does X exist, where is Y), with evidence. */
  findings: z.array(FindingSchema).optional(),
  openQuestions: z.array(z.string()).default([]),
});
export type Spec = z.infer<typeof SpecSchema>;

export const TaskSchema = z.object({
  id: z.string().regex(/^T\d+$/),
  goal: z.string().min(1),
  /** Globs the coder may modify. Must be non-empty: a task with no scope cannot be enforced. */
  filesWhitelist: z.array(z.string().min(1)).min(1),
  deps: z.array(z.string()).default([]),
  /** Names of gates (from repo config) that must pass for this task. */
  checks: z.array(z.string()).default([]),
  /** Acceptance criteria this task contributes to. */
  covers: z.array(z.string()).default([]),
});
export type Task = z.infer<typeof TaskSchema>;

export const PlanSchema = z.object({
  tasks: z.array(TaskSchema).min(1).max(12),
  /** Spec paths deliberately left out of every whitelist, with the reason (otherwise every spec path must be whitelisted). */
  excluded: z.array(z.object({ path: z.string().min(1), why: z.string().min(1) })).optional(),
});
export type Plan = z.infer<typeof PlanSchema>;

export interface PlanIssue {
  taskId?: string;
  message: string;
}

/**
 * Deterministic plan validator (no model involved): unique ids, deps exist, DAG, scope sanity, AC coverage.
 * `acIds` = the approved spec's criteria; every one must be covered by some task.
 */
export function validatePlan(plan: Plan, opts: { acIds?: string[]; optionalAcIds?: string[]; maxWhitelistGlobs?: number } = {}): PlanIssue[] {
  const issues: PlanIssue[] = [];
  const ids = new Set<string>();
  for (const t of plan.tasks) {
    if (ids.has(t.id)) issues.push({ taskId: t.id, message: "duplicate task id" });
    ids.add(t.id);
  }
  for (const t of plan.tasks) {
    for (const d of t.deps) {
      if (!ids.has(d)) issues.push({ taskId: t.id, message: `depends on unknown task ${d}` });
      if (d === t.id) issues.push({ taskId: t.id, message: "depends on itself" });
    }
    for (const g of t.filesWhitelist) {
      if (g === "**" || g === "*" || g === "**/*") issues.push({ taskId: t.id, message: `whitelist "${g}" is the whole repo (no scope)` });
      if (/^(\/|[a-zA-Z]:)/.test(g) || g.split("/").includes("..")) issues.push({ taskId: t.id, message: `whitelist "${g}" must be repo-relative` });
    }
    if (t.filesWhitelist.length > (opts.maxWhitelistGlobs ?? 12)) issues.push({ taskId: t.id, message: "too many whitelist globs (task too big; split it)" });
  }
  // cycle detection (Kahn)
  const indeg = new Map<string, number>(plan.tasks.map((t) => [t.id, 0]));
  for (const t of plan.tasks) for (const d of t.deps) if (indeg.has(d)) indeg.set(t.id, (indeg.get(t.id) ?? 0) + 1);
  const queue = [...indeg].filter(([, n]) => n === 0).map(([id]) => id);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift()!;
    seen++;
    for (const t of plan.tasks) if (t.deps.includes(id)) {
      const n = (indeg.get(t.id) ?? 0) - 1;
      indeg.set(t.id, n);
      if (n === 0) queue.push(t.id);
    }
  }
  if (seen < plan.tasks.length) issues.push({ message: "dependency cycle between tasks" });
  if (opts.acIds) {
    const covered = new Set(plan.tasks.flatMap((t) => t.covers));
    for (const ac of opts.acIds) if (!covered.has(ac)) issues.push({ message: `acceptance criterion ${ac} is not covered by any task` });
    // optionalAcIds: criteria a task MAY name but need not (an amendment's removed/replaced criteria).
    for (const c of covered) if (!opts.acIds.includes(c) && !opts.optionalAcIds?.includes(c)) issues.push({ message: `task covers unknown criterion ${c}` });
  }
  return issues;
}

/** Topological order (stable). Throws on cycle — call validatePlan first. */
export function planOrder(plan: Plan): Task[] {
  const done = new Set<string>();
  const out: Task[] = [];
  while (out.length < plan.tasks.length) {
    const next = plan.tasks.find((t) => !done.has(t.id) && t.deps.every((d) => done.has(d)));
    if (!next) throw new Error("dependency cycle");
    done.add(next.id);
    out.push(next);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Gates, receipt, repo config                                         */
/* ------------------------------------------------------------------ */

export const GateStatusSchema = z.enum(["pass", "fail", "skipped", "error"]);
export const GateResultSchema = z.object({
  name: z.string(),
  status: GateStatusSchema,
  /** A failing required gate disqualifies a candidate; optional gates only affect ranking. */
  required: z.boolean(),
  durationMs: z.number().nonnegative(),
  exitCode: z.number().nullable().optional(),
  outputTail: z.string().optional(),
  detail: z.string().optional(),
  /** Gate was already failing on the untouched base (pre-existing); never blames the candidate. */
  baselineBroken: z.boolean().optional(),
});
export type GateResult = z.infer<typeof GateResultSchema>;

/** LoopForge-style reviewer verdict: the model only ever returns this, code routes on it. */
export const ReviewVerdictSchema = z.object({
  verdict: z.enum(["pass", "rework", "fail", "human"]),
  findings: z.array(z.object({ severity: z.enum(["blocker", "major", "minor"]), file: z.string().optional(), message: z.string() })).default([]),
  route: z.object({ taskIds: z.array(z.string()).default([]) }).default({ taskIds: [] }),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const ReceiptSchema = z.object({
  workOrderId: z.string(),
  repoId: z.string(),
  branch: z.string(),
  baseSha: z.string(),
  headSha: z.string(),
  title: z.string(),
  specSummary: z.string(),
  gates: z.array(GateResultSchema),
  acceptanceTests: z.array(z.string()),
  review: ReviewVerdictSchema.optional(),
  cost: z.object({ tokensIn: z.number(), tokensOut: z.number(), usd: z.number() }),
  models: z.array(z.string()),
  createdAt: z.string(),
  /** Follow-up relation: a continuation is stacked on another work order (merge that one first); amendments folded in. */
  followUp: z
    .object({
      continues: z.string().optional(),
      stackedOn: z.string().optional(),
      amendments: z.array(z.object({ fromWo: z.string(), title: z.string() })).optional(),
      note: z.string().optional(),
    })
    .optional(),
});
export type Receipt = z.infer<typeof ReceiptSchema>;

export const CommandCfgSchema = z.object({
  cmd: z.string(),
  /** Whole-suite or whole-tree command. `{files}` (if present) is filled with test files. */
  timeoutMs: z.number().int().positive().default(300_000),
  /** Result of running it on the untouched base during onboarding. */
  baseline: z.enum(["pass", "fail", "timeout", "not_run"]).default("not_run"),
  baselineTail: z.string().optional(),
});
export type CommandCfg = z.infer<typeof CommandCfgSchema>;

/**
 * Per-repo UI kit policy. When set, UI is built ONLY from this component package (see docs/PLAN-SUNSET-UI.md).
 * `enforce`: strict = the `ui_kit` gate disqualifies a violating candidate; warn = it only ranks lower; off = no gate.
 */
export const UiKitConfigSchema = z.object({
  name: z.string().default("sunset"),
  package: z.string().default("@coditas-ai/sunset-ui"),
  /** Exact version the factory environment must provide (empty = whatever installs; recorded in the receipt). */
  version: z.string().default(""),
  registry: z.string().default("https://npm.therixai.com/"),
  enforce: z.enum(["strict", "warn", "off"]).default("strict"),
  /** leave = untouched existing UI is not rewritten; only new/changed lines are judged. */
  existingUiPolicy: z.enum(["leave", "migrate"]).default("leave"),
});
export type UiKitConfig = z.infer<typeof UiKitConfigSchema>;

export const RepoConfigSchema = z.object({
  repoId: z.string(),
  name: z.string(),
  sourcePath: z.string(),
  defaultBranch: z.string(),
  headSha: z.string(),
  stack: z.string(),
  /** Dependency install command run INSIDE every factory worktree when envMode is "install" (detected, or set with --setup-cmd). */
  setupCmd: z.string().optional(),
  /**
   * How a worktree gets its dependencies. "install": run setupCmd in the worktree (own node_modules / .venv, like a fresh clone).
   * "link": junction the client checkout's node_modules/linkPaths instead (fast, shares the client's install). Old configs: "link".
   */
  envMode: z.enum(["install", "link"]).default("link"),
  setupTimeoutMs: z.number().int().positive().default(600_000),
  /** NAMES of host env vars passed to setupCmd ONLY (e.g. a private-registry token). Everything else secret-like is scrubbed. */
  setupEnv: z.array(z.string()).default([]),
  /** Fixed variables the detected tool needs (e.g. POETRY_VIRTUALENVS_IN_PROJECT=1 so the venv lands in <worktree>/.venv). */
  setupVars: z.record(z.string()).default({}),
  /** Junction the checkout's node_modules into every factory worktree (set at onboarding; needs an existing node_modules). */
  linkDeps: z.boolean().default(false),
  /** Extra gitignored directories (e.g. generated code) linked into every factory worktree, repo-relative. */
  linkPaths: z.array(z.string()).default([]),
  commands: z.object({
    build: CommandCfgSchema.optional(),
    typecheck: CommandCfgSchema.optional(),
    lint: CommandCfgSchema.optional(),
    test: CommandCfgSchema.optional(),
    /** Targeted test template with {files}; used for acceptance tests. */
    testTargeted: z.string().optional(),
    /**
     * Template with {files} that fixes auto-fixable lint problems (import order, redundant assertions, formatting) in just
     * those files. Run on authored acceptance tests before the static gate; never a gate itself.
     */
    lintFix: z.string().optional(),
    /** Lint only the given files (`{files}`); the worker sees its errors right after each edit. */
    lintFile: z.string().optional(),
    /**
     * The repository's own code formatter on given files (`{files}`), detected only when the repo is configured for one
     * (e.g. a Prettier config, [tool.black], ruff, Go). Run on each candidate's changed files before the gates, so a
     * change follows the house style and reviewers do not send it back for layout drift. Never a gate itself.
     */
    format: z.string().optional(),
  }),
  map: z.object({
    fileCount: z.number().int(),
    byExtension: z.record(z.number().int()),
    topDirs: z.array(z.string()),
    testDirs: z.array(z.string()),
    sourceRoots: z.array(z.string()),
  }),
  /** Human-readable problems the factory must not hide (no tests, baseline red, ...). */
  warnings: z.array(z.string()),
  onboardedAt: z.string(),
  /**
   * Repository brief (<=150 lines of markdown): layout, commands, test tiers with exemplar tests, hard rules. Written by
   * a read-only agent from CLAUDE.md/AGENTS.md/README/test config at onboarding, approved by a human, pinned into every stage.
   */
  brief: z.string().optional(),
  /** UI kit policy (Sunset UI). Absent = no UI-kit rules, no extra gate, no extra review check. */
  uiKit: UiKitConfigSchema.optional(),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;
