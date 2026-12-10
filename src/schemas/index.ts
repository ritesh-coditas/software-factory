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
  "planning", // tasks JSON {id, goal, files_whitelist, deps, checks}
  "implementing", // best-of-N per task
  "integrating", // full suite + acceptance tests + regression vs baseline
  "reviewing", // narrow cross-family reviewers
  "delivering", // rebase, re-run gates, branch + receipt
  "awaiting_merge", // human gate 2
  "done",
  "escalated", // needs a human (reason recorded)
  "cancelled",
] as const;
export const WoStateSchema = z.enum(WO_STATES);
export type WoState = z.infer<typeof WoStateSchema>;
export const TERMINAL_STATES: readonly WoState[] = ["done", "cancelled", "split"];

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
  plan_validated: z.object({ taskCount: z.number().int().positive() }),
  plan_invalid: z.object({ reason: z.string() }),
  implementation_completed: z.object({ tasks: z.number().int().nonnegative() }),
  implementation_failed: z.object({ taskId: z.string(), reason: z.string() }),
  integration_passed: z.object({}).passthrough(),
  integration_failed: z.object({ failedGates: z.array(z.string()) }),
  review_passed: z.object({}).passthrough(),
  review_rework: z.object({ findings: z.array(z.string()).min(1), taskIds: z.array(z.string()).default([]) }),
  review_escalated: z.object({ reason: z.string() }),
  delivered: z.object({ branch: z.string(), headSha: z.string(), receiptPath: z.string().optional() }),
  merged: z.object({ by: z.string(), sha: z.string().optional() }),
  merge_rejected: z.object({ by: z.string(), feedback: z.string() }),
  escalate: z.object({ reason: z.string() }),
  resume: z.object({ by: z.string(), note: z.string().optional(), /** override target; default = resumeState */ to: WoStateSchema.optional() }),
  cancel: z.object({ by: z.string(), reason: z.string().optional() }),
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

export const SpecSchema = z.object({
  problem: z.string().min(1),
  acceptance: z.array(AcceptanceCriterionSchema).min(1),
  outOfScope: z.array(z.string()).default([]),
  affectedAreas: z.array(z.string()).default([]),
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

export const PlanSchema = z.object({ tasks: z.array(TaskSchema).min(1).max(12) });
export type Plan = z.infer<typeof PlanSchema>;

export interface PlanIssue {
  taskId?: string;
  message: string;
}

/**
 * Deterministic plan validator (no model involved): unique ids, deps exist, DAG, scope sanity, AC coverage.
 * `acIds` = the approved spec's criteria; every one must be covered by some task.
 */
export function validatePlan(plan: Plan, opts: { acIds?: string[]; maxWhitelistGlobs?: number } = {}): PlanIssue[] {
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
    for (const c of covered) if (!opts.acIds.includes(c)) issues.push({ message: `task covers unknown criterion ${c}` });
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
});
export type Receipt = z.infer<typeof ReceiptSchema>;

export const CommandCfgSchema = z.object({
  cmd: z.string(),
  /** Whole-suite or whole-tree command. `{files}` (if present) is filled with test files. */
  timeoutMs: z.number().int().positive().default(300_000),
  /** Result of running it on the untouched base during onboarding. */
  baseline: z.enum(["pass", "fail", "timeout", "not_run"]).default("not_run"),
  baselineTail: z.string().optional(),
  /** Per-run baseline results when the baseline was repeated (flaky detection); e.g. ["pass","fail","pass"]. */
  baselineRuns: z.array(z.enum(["pass", "fail", "timeout"])).optional(),
  /** Test ids/names that gave different results across baseline runs: excluded from blame, reported. */
  flaky: z.array(z.string()).optional(),
});
export type CommandCfg = z.infer<typeof CommandCfgSchema>;

/** Per-repo consent to run this repo's own commands (setup/build/test/worker bash) on the host, without a sandbox. */
export const HostExecSchema = z.object({
  approved: z.boolean(),
  by: z.string().min(1),
  at: z.string(),
});
export type HostExec = z.infer<typeof HostExecSchema>;

/** One package of a monorepo: its own stack and commands, run with the package directory as cwd. */
export const PackageCfgSchema = z.object({
  /** Directory relative to the repo root, forward slashes, no trailing slash (never "."). */
  root: z.string(),
  name: z.string().optional(),
  stack: z.string(),
  commands: z.object({
    build: CommandCfgSchema.optional(),
    typecheck: CommandCfgSchema.optional(),
    lint: CommandCfgSchema.optional(),
    test: CommandCfgSchema.optional(),
    testTargeted: z.string().optional(),
  }),
});
export type PackageCfg = z.infer<typeof PackageCfgSchema>;

/** Result of the toolchain preflight: which tools the detected stack needs and whether the host has them. */
export const ToolchainReportSchema = z.object({
  checkedAt: z.string(),
  tools: z.array(z.object({ name: z.string(), found: z.boolean(), version: z.string().optional(), hint: z.string().optional() })),
  /** Names of tools that are required but missing. Non-empty = the factory must not start runs on this repo. */
  missing: z.array(z.string()),
});
export type ToolchainReport = z.infer<typeof ToolchainReportSchema>;

/** Per-repo dependency environment prepared on the host (never the global toolchain). */
export const DepEnvSchema = z.object({
  kind: z.string(),
  /** Absolute dir owned by the factory (e.g. `<data>/repos/<id>/venv`). */
  dir: z.string().optional(),
  /** Extra env vars for every command run in this repo (VIRTUAL_ENV, PATH prefix, ...). */
  vars: z.record(z.string()).default({}),
  /** Directories linked into every worktree root before commands run: `name` is relative to the worktree, `target` absolute. */
  links: z.array(z.object({ name: z.string(), target: z.string() })).default([]),
  preparedAt: z.string(),
  notes: z.array(z.string()).default([]),
});
export type DepEnv = z.infer<typeof DepEnvSchema>;

export const RepoConfigSchema = z.object({
  repoId: z.string(),
  name: z.string(),
  sourcePath: z.string(),
  defaultBranch: z.string(),
  headSha: z.string(),
  stack: z.string(),
  setupCmd: z.string().optional(),
  linkDeps: z.boolean().default(false),
  /** Absent = never approved. Every path that executes client code refuses a repo without `approved: true`. */
  hostExec: HostExecSchema.optional(),
  commands: z.object({
    build: CommandCfgSchema.optional(),
    typecheck: CommandCfgSchema.optional(),
    lint: CommandCfgSchema.optional(),
    test: CommandCfgSchema.optional(),
    /** Targeted test template with {files}; used for acceptance tests. */
    testTargeted: z.string().optional(),
  }),
  map: z.object({
    fileCount: z.number().int(),
    byExtension: z.record(z.number().int()),
    topDirs: z.array(z.string()),
    testDirs: z.array(z.string()),
    sourceRoots: z.array(z.string()),
  }),
  /** Monorepo package roots (empty = single-package repo; `commands` above then applies to the whole repo). */
  packages: z.array(PackageCfgSchema).default([]),
  toolchain: ToolchainReportSchema.optional(),
  env: DepEnvSchema.optional(),
  /** Human-readable problems the factory must not hide (no tests, baseline red, ...). */
  warnings: z.array(z.string()),
  onboardedAt: z.string(),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;
