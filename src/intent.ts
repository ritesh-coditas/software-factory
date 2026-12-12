import fs from "node:fs";
import { defaultDataDir, loadDotEnv } from "./env.ts";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { allowedEvents } from "./core/machine.ts";
import { listRepos, onboardRepo } from "./onboard/index.ts";
import { loadRepoConfig, saveRepoConfig } from "./onboard/store.ts";
import { cachePathFor, totalUsage } from "./pipeline/common.ts";
import { resolveRoles, roleWarnings } from "./pipeline/config.ts";
import { blockedRoles, envProblems } from "./models/registry.ts";
import { approveDecomposition, blockedWorkOrders, childrenOf, familyStatus, runReady } from "./pipeline/children.ts";
import { checkDeliveryMerged, notMergedMessage } from "./pipeline/mergecheck.ts";
import { createGithubAdapter, createJiraAdapter, syncIntake, type IntakeAdapter } from "./intake/index.ts";
import { ESCALATION_ARTIFACT } from "./pipeline/hooks.ts";
import { runWorkOrder } from "./pipeline/orchestrator.ts";
import { ARTIFACT, HUMAN_GATES, type BaseArtifact, type ModelRef, type PipelineDeps, type RunSummary } from "./pipeline/types.ts";
import { ARTIFACT_AMENDMENTS, ARTIFACT_RELATION, ARTIFACT_RELATION_REQUEST, ARTIFACT_SPEC_DELTA, continuationStatus, relationCandidates, relationOf, type AmendmentsArtifact, type Relation, type RelationArtifact, type RelationRequest, type SpecDelta } from "./pipeline/followup.ts";
import { TERMINAL_STATES, WO_STATES, type EventType, type Spec, type WorkOrder } from "./schemas/index.ts";
import { NotFoundError } from "./store/index.ts";
import { FloorEngine, floorConfigFromEnv, resetFloor, startFloor, type FloorHandle } from "./reporting/index.ts";
import { ledgerPath, loadState, logPath, UsageTotals } from "./reporting/state.ts";
import { deliveryBranchName } from "./vcs/names.ts";
import { applyBootstrap } from "./uikit/bootstrap.ts";
import { classifyRegistryProbe, preflightCmd } from "./uikit/preflight.ts";
import { runShell } from "./eval/gitutil.ts";
import { setupEnvFor } from "./pipeline/envsetup.ts";
import { cleanupWorkOrder } from "./vcs/worktree.ts";

/* ------------------------------------------------------------------ */
/* Usage                                                               */
/* ------------------------------------------------------------------ */

const LINES: Record<string, string> = {
  onboard: "intent onboard <path> [--repo-id id] [--ref ref] [--setup-cmd c|-] [--setup-env VAR,VAR] [--link-deps] [--link-paths a,b] [--build-cmd c] [--typecheck-cmd c] [--lint-cmd c] [--test-cmd c] [--lint-fix-cmd c|-] [--baseline --yes-run-client-code]",
  new: 'intent new --repo <id> --title <t> (--intent <text> | --intent-file <f>) [--ref <ticket-ref>] [--relation auto|new|amend:<wo>|continue:<wo>]',
  relate: "intent relate <wo> --relation new|amend:<wo>|continue:<wo> [--by name]",
  run: "intent run <wo> [--max-steps N] [--stop-at <state>]",
  status: "intent status [<wo>] [--json]",
  approve: "intent approve <wo> [--by name]",
  reject: 'intent reject <wo> --feedback "..." [--by name]',
  merged: "intent merged <wo> [--sha <sha>] [--by name] [--force]",
  "reject-merge": 'intent reject-merge <wo> --feedback "..." [--by name]',
  resume: "intent resume <wo> [--to <state>] [--note <n>] [--by name]",
  cancel: "intent cancel <wo> [--reason <r>] [--by name]",
  escalate: "intent escalate <wo> --reason <r> [--by name]   (pause: stops the running stage; continue with intent resume [--to <state>])",
  show: "intent show <wo> [--events] [--artifacts] [--attempts] [--json]",
  repos: "intent repos",
  brief: "intent brief <repo-id> [--show | --file <brief.md> | --clear]",
  "ui-bootstrap": "intent ui-bootstrap <repo-id> [--version <x.y.z>]   (puts the UI-kit dependency + registry + SunsetProvider change on a branch in the factory cache for you to review and merge)",
  roles: "intent roles",
  children: "intent children <wo>",
  "run-ready": "intent run-ready [--parent <wo>] [--max N] [--max-steps N]",
  dashboard: "intent dashboard [--port N] [--actions] [--concurrency 1-8]",
  floor: "intent floor [start | status | done [--message <m>] [--force] | reset --yes]   (Factory Floor reporting; needs FACTORY_URL + FACTORY_TOKEN)",
  sync: "intent sync --repo <id> (--github owner/name | --jira-url <url> --jira-project <KEY>) --token-env <VAR> [--email-env <VAR>] [--allowed-users a,b] [--watch <seconds>] [--run]",
};
export const COMMANDS = Object.keys(LINES);

const USAGE = `intent - drive the software factory (the factory never merges; you do)

  ${COMMANDS.map((c) => LINES[c]).join("\n  ")}

global:
  --data-dir <dir>   data directory (default: $FACTORY_DATA_DIR, else %LOCALAPPDATA%\\software-factory / ~/.local/share/software-factory,
                     never inside the factory checkout); allowed before or after the command
  --by defaults to $USERNAME / $USER / "human".
  dashboard --port defaults to $FACTORY_DASHBOARD_PORT, else 4317. Both variables may be set in the factory's .env.
  npm run dev = intent dashboard --actions (controls on: onboard repos, create intents, approve, run).

onboard only DETECTS the stack and commands; nothing of the client repo is executed unless you pass
--baseline together with --yes-run-client-code. By default every factory worktree installs its own dependencies
before work starts (detected: npm ci / pnpm / yarn / uv sync / poetry install / pipenv sync / venv + pip; override
with --setup-cmd, "-" disables; --setup-env passes named host variables, e.g. a registry token, to setup ONLY).
--link-deps / --link-paths instead junction folders of your checkout into every worktree (shares your install).
--<gate>-cmd overrides a detected command ("-" disables that gate). --lint-fix-cmd sets the auto-fix run on authored
acceptance tests before they are linted (template with {files}, e.g. "npx eslint --fix --fix-type layout,problem {files}"; "-" disables it).
exit codes: 0 ok, 1 runtime error / run stopped on escalation, 2 usage error.
`;

class UsageError extends Error {
  constructor(
    message: string,
    public readonly command?: string,
  ) {
    super(message);
    this.name = "UsageError";
  }
}

/* ------------------------------------------------------------------ */
/* Plumbing                                                            */
/* ------------------------------------------------------------------ */

export interface CliIo {
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Pre-built dependencies (tests). Otherwise buildDeps() wires the real ones. */
  deps?: PipelineDeps;
  run?: typeof runWorkOrder;
  env?: NodeJS.ProcessEnv;
}

interface Ctx {
  cmd: string;
  args: string[];
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  deps: () => Promise<PipelineDeps>;
  run: typeof runWorkOrder;
  /** Check model keys / env vars before running (off when tests inject their own deps). */
  preflight: boolean;
}

/** "$0.0000" for real tokens means the model has no price configured, not that it was free. */
export function fmtUsd(usd: number, tokens: number): string {
  return usd === 0 && tokens > 0 ? "n/a (unpriced model)" : usd.toFixed(4);
}

/** Fail fast (before any work order runs) when a pipeline role has no model usable in this environment. */
function preflightRoles(ctx: Ctx, deps: PipelineDeps): boolean {
  if (!ctx.preflight) return true;
  const blocked = blockedRoles(deps.models, resolveRoles(deps.models, deps.config) as unknown as Record<string, ModelRef[]>, ctx.env);
  if (blocked.length === 0) return true;
  ctx.err("preflight: these roles have no usable model in this environment (nothing was run):");
  for (const b of blocked) ctx.err(`  ${b.role}: ${b.problems.map((p) => `${p.model} (${p.problem})`).join("; ")}`);
  ctx.err("set the missing variables (or change config/pipeline.json roles) and run again; `intent roles` shows the status per model.");
  return false;
}

type OptSpec = Record<string, { type: "string" | "boolean" }>;

function parse(ctx: Ctx, options: OptSpec, positionals: { min: number; max: number; names: string }) {
  try {
    const r = parseArgs({ args: ctx.args, options, allowPositionals: true, strict: true });
    if (r.positionals.length < positionals.min) throw new UsageError(`missing argument ${positionals.names}`, ctx.cmd);
    if (r.positionals.length > positionals.max) throw new UsageError(`unexpected argument "${r.positionals[positionals.max]}"`, ctx.cmd);
    return { values: r.values as Record<string, string | boolean | undefined>, pos: r.positionals };
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError(e instanceof Error ? e.message.split("\n")[0]! : String(e), ctx.cmd);
  }
}

const str = (v: string | boolean | undefined): string | undefined => (typeof v === "string" ? v : undefined);

/** Pull `--data-dir <dir>` / `--data-dir=<dir>` out of argv wherever it sits. */
function extractGlobal(argv: string[]): { rest: string[]; dataDir?: string } {
  const rest: string[] = [];
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--data-dir") {
      const v = argv[++i];
      if (v === undefined || v === "") throw new UsageError("--data-dir needs a directory");
      dataDir = v;
    } else if (a.startsWith("--data-dir=")) {
      dataDir = a.slice("--data-dir=".length);
      if (!dataDir) throw new UsageError("--data-dir needs a directory");
    } else rest.push(a);
  }
  return { rest, ...(dataDir !== undefined ? { dataDir } : {}) };
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
function clip(s: string, n: number): string {
  const t = oneLine(s);
  return t.length <= n ? t : `${t.slice(0, Math.max(0, n - 3))}...`;
}

function table(header: string[], rows: string[][]): string[] {
  const all = [header, ...rows];
  const w = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all.map((r) => r.map((c, i) => c.padEnd(w[i]!)).join("  ").trimEnd());
}

const by = (ctx: Ctx, v: string | boolean | undefined): string => str(v) || ctx.env.USERNAME || ctx.env.USER || "human";

function mustWo(deps: PipelineDeps, id: string): WorkOrder {
  const w = deps.store.getWorkOrder(id);
  if (!w) throw new NotFoundError(`work order ${id}`);
  return w;
}

/** What a work order waits for; a continuation past its spec gate waits for the work order it continues. */
function needs(state: string, blockedOn?: string): string {
  if (blockedOn) return `blocked on ${blockedOn}`;
  if (state === "escalated") return "escalated";
  if ((HUMAN_GATES as readonly string[]).includes(state)) return "human";
  if ((TERMINAL_STATES as readonly string[]).includes(state)) return "-";
  return "running";
}

function blockedOn(deps: PipelineDeps, w: WorkOrder): string | undefined {
  if ((TERMINAL_STATES as readonly string[]).includes(w.state)) return undefined;
  const c = continuationStatus(deps, w);
  return c?.blocked ? c.target : undefined;
}

function requireFeedback(ctx: Ctx, v: string | boolean | undefined): string {
  const f = str(v)?.trim();
  if (!f) throw new UsageError('--feedback "..." is required and must not be empty', ctx.cmd);
  return f;
}

/** Record a human decision: one transition, actor 'human', guarded by the version we just read. */
function recordHuman(ctx: Ctx, deps: PipelineDeps, w: WorkOrder, type: EventType, payload: Record<string, unknown>): void {
  const r = deps.store.applyTransition(w.id, type, payload, { actor: "human", expectedVersion: w.version });
  ctx.out(`${w.id}: ${w.state} -> ${r.wo.state}  (${type})`);
}

/** What the human must do next, by state. */
function nextSteps(id: string, state: string, reason?: string | null): string[] {
  switch (state) {
    case "awaiting_spec_approval":
      return [`Review the spec: intent show ${id} --artifacts --json`, `Approve it:  intent approve ${id}`, `Reject it:   intent reject ${id} --feedback "..."`];
    case "awaiting_decomposition_approval":
      return [`Review the proposed split: intent show ${id} --events`, `Approve it:  intent approve ${id}`, `Reject it:   intent reject ${id} --feedback "..."`];
    case "awaiting_merge":
      return [
        `The delivery branch (${deliveryBranchName(id)}) is ready. The factory never merges: review and merge it yourself, then record the decision:`,
        `  intent merged ${id} [--sha <sha>]`,
        `  intent reject-merge ${id} --feedback "..."`,
      ];
    case "escalated":
      return [`Escalated: ${reason ? oneLine(reason) : "(no reason recorded)"}`, `Fix the cause, then continue: intent resume ${id} [--to <state>] [--note "..."]`, `Or abandon it: intent cancel ${id}`];
    case "done":
    case "cancelled":
    case "split":
      return [`Work order is ${state}; nothing more to do.`];
    case "absorbed":
      return [`This request was folded into another work order (see: intent show ${id}); follow that one.`];
    default:
      return [`Not at a human gate (state: ${state}). Continue with: intent run ${id}`];
  }
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/** `--ui-kit sunset [--ui-kit-version 0.18.2] [--ui-kit-enforce strict|warn|off]` */
function uiKitOptions(name: string, version?: string, enforce?: string): { name: string; version?: string; enforce?: "strict" | "warn" | "off" } {
  if (name !== "sunset") throw new Error(`unknown --ui-kit "${name}" (supported: sunset)`);
  if (enforce !== undefined && !["strict", "warn", "off"].includes(enforce)) throw new Error(`--ui-kit-enforce must be strict, warn or off`);
  return { name, ...(version ? { version } : {}), ...(enforce ? { enforce: enforce as "strict" | "warn" | "off" } : {}) };
}

async function cmdOnboard(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(
    ctx,
    {
      "repo-id": { type: "string" },
      ref: { type: "string" },
      baseline: { type: "boolean" },
      "yes-run-client-code": { type: "boolean" },
      "link-deps": { type: "boolean" },
      "link-paths": { type: "string" },
      "setup-cmd": { type: "string" },
      "setup-env": { type: "string" },
      "build-cmd": { type: "string" },
      "typecheck-cmd": { type: "string" },
      "lint-cmd": { type: "string" },
      "test-cmd": { type: "string" },
      "lint-fix-cmd": { type: "string" },
      "ui-kit": { type: "string" },
      "ui-kit-version": { type: "string" },
      "ui-kit-enforce": { type: "string" },
    },
    { min: 1, max: 1, names: "<path>" },
  );
  if (values.baseline && !values["yes-run-client-code"]) {
    ctx.err(
      [
        "error: --baseline executes the client's own setup/build/test commands on THIS host (npm install, test suites, ...), with only a scrubbed environment as protection.",
        "Default onboarding only detects the stack and commands; nothing of the client runs. Nothing was run and nothing was saved.",
        "If you accept that, repeat with: --baseline --yes-run-client-code",
      ].join("\n"),
    );
    return 2;
  }
  const cfg = await onboardRepo({
    sourcePath: path.resolve(pos[0]!),
    dataDir: ctx.dataDir,
    ...(str(values["repo-id"]) ? { repoId: str(values["repo-id"])! } : {}),
    ...(str(values.ref) ? { ref: str(values.ref)! } : {}),
    runBaseline: values.baseline === true,
    linkDeps: values["link-deps"] === true,
    ...(str(values["setup-cmd"]) !== undefined ? { setupCmd: str(values["setup-cmd"])!.trim() === "-" ? null : str(values["setup-cmd"])! } : {}),
    ...(str(values["setup-env"]) ? { setupEnv: str(values["setup-env"])!.split(",").map((x) => x.trim()).filter(Boolean) } : {}),
    ...(str(values["link-paths"]) ? { linkPaths: str(values["link-paths"])!.split(",").map((x) => x.trim()).filter(Boolean) } : {}),
    commands: Object.fromEntries((["build", "typecheck", "lint", "test"] as const).flatMap((n) => { const v = str(values[`${n}-cmd`]); return v === undefined ? [] : [[n, v.trim() === "-" ? null : v]]; })),
    ...(str(values["ui-kit"]) ? { uiKit: uiKitOptions(str(values["ui-kit"])!, str(values["ui-kit-version"]), str(values["ui-kit-enforce"])) } : {}),
    ...(str(values["lint-fix-cmd"]) !== undefined ? { lintFix: str(values["lint-fix-cmd"])!.trim() === "-" ? null : str(values["lint-fix-cmd"])! } : {}),
  });
  ctx.out(`onboarded repo: ${cfg.repoId}`);
  ctx.out(`source:  ${cfg.sourcePath}`);
  ctx.out(`branch:  ${cfg.defaultBranch} @ ${cfg.headSha.slice(0, 8)}`);
  ctx.out(`stack:   ${cfg.stack}`);
  ctx.out(`env:     ${cfg.envMode === "install" ? `installed once per base commit, verified, linked into worktrees (${cfg.setupCmd})` : "link from your checkout"}`);
  ctx.out(`links:   ${[...(cfg.linkDeps ? ["node_modules"] : []), ...cfg.linkPaths].join(", ") || "(none)"}`);
  ctx.out("commands:");
  const cmds = Object.entries(cfg.commands);
  if (cmds.length === 0) ctx.out("  (none detected)");
  for (const [name, c] of cmds) ctx.out(typeof c === "string" ? `  ${name}: ${c}` : `  ${name}: ${c.cmd}  [baseline: ${c.baseline}]`);
  if (cfg.warnings.length) {
    ctx.out("warnings:");
    for (const w of cfg.warnings) ctx.out(`  - ${oneLine(w)}`);
  }
  ctx.out(`next: intent new --repo ${cfg.repoId} --title "..." --intent "..."`);
  return 0;
}

/** `--relation auto|new|amend:<wo>|continue:<wo>` (auto / absent = let triage decide). */
function parseRelation(ctx: Ctx, raw: string | undefined): { relation: Relation; target?: string } | undefined {
  if (!raw || raw === "auto") return undefined;
  const m = /^(new|amend|continue|duplicate)(?::(\S+))?$/.exec(raw.trim());
  if (!m) throw new UsageError(`--relation must be auto, new, amend:<wo>, continue:<wo> (got "${raw}")`, ctx.cmd);
  const relation = m[1] as Relation;
  if (relation !== "new" && !m[2]) throw new UsageError(`--relation ${relation} needs a work order: ${relation}:<wo>`, ctx.cmd);
  return { relation, ...(m[2] && relation !== "new" ? { target: m[2] } : {}) };
}

/** Re-decide a follow-up's relation by hand (e.g. the work order it continues was cancelled). */
async function cmdRelate(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { relation: { type: "string" }, by: { type: "string" } }, { min: 1, max: 1, names: "<wo>" });
  const rel = parseRelation(ctx, str(values.relation));
  if (!rel) throw new UsageError("--relation new|amend:<wo>|continue:<wo> is required", ctx.cmd);
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  if (rel.relation === "amend" || rel.relation === "duplicate") {
    if (w.state !== "created" && w.state !== "triage") throw new Error(`${w.id} is ${w.state}: an amendment can only be decided before triage finishes (create a new work order with --relation amend:<wo> instead)`);
    deps.store.putArtifact<RelationRequest>(w.id, ARTIFACT_RELATION_REQUEST, { ...rel, by: by(ctx, values.by) });
    ctx.out(`${w.id}: relation request saved (${rel.relation} ${rel.target}); it applies when triage runs: intent run ${w.id}`);
    return 0;
  }
  deps.store.putArtifact<RelationArtifact>(w.id, ARTIFACT_RELATION, { relation: rel.relation, ...(rel.target ? { target: rel.target } : {}), confidence: 1, reason: `set by ${by(ctx, values.by)}`, evidence: [], source: "explicit", candidates: rel.target ? [rel.target] : [] });
  ctx.out(`${w.id}: relation is now ${rel.relation}${rel.target ? ` ${rel.target}` : ""}`);
  return 0;
}

async function cmdNew(ctx: Ctx): Promise<number> {
  const { values } = parse(
    ctx,
    { repo: { type: "string" }, title: { type: "string" }, intent: { type: "string" }, "intent-file": { type: "string" }, ref: { type: "string" }, relation: { type: "string" }, by: { type: "string" } },
    { min: 0, max: 0, names: "" },
  );
  const relation = parseRelation(ctx, str(values.relation));
  const repo = str(values.repo);
  const title = str(values.title);
  if (!repo) throw new UsageError("--repo <id> is required", ctx.cmd);
  if (!title?.trim()) throw new UsageError("--title <t> is required", ctx.cmd);
  const file = str(values["intent-file"]);
  if (str(values.intent) !== undefined && file !== undefined) throw new UsageError("give either --intent or --intent-file, not both", ctx.cmd);
  let intent = str(values.intent);
  if (file !== undefined) {
    if (!fs.existsSync(file)) throw new Error(`intent file not found: ${file}`);
    intent = fs.readFileSync(file, "utf8").trim();
  }
  if (!intent?.trim()) throw new UsageError("--intent <text> or --intent-file <f> is required (and must not be empty)", ctx.cmd);
  const deps = await ctx.deps();
  deps.loadRepo(repo); // throws a clear error when not onboarded
  const ref = str(values.ref);
  if (relation && relation.target) {
    const t = deps.store.getWorkOrder(relation.target);
    if (!t || t.repoId !== repo) throw new Error(`--relation: ${relation.target} is not a work order of repo ${repo}`);
  }
  const w = deps.store.createWorkOrder({ repoId: repo, title: title.trim(), intent: intent.trim(), source: { adapter: "intent", ...(ref ? { ref } : {}) } });
  if (relation) deps.store.putArtifact<RelationRequest>(w.id, ARTIFACT_RELATION_REQUEST, { ...relation, by: by(ctx, values.by) });
  const inFlight = relationCandidates(deps, w);
  ctx.out(`created work order ${w.id}  (repo ${repo}, state ${w.state})`);
  if (!relation && inFlight.length) ctx.out(`follow-up: ${inFlight.length} work order(s) in flight (${inFlight.map((c) => `${c.id} ${c.state}`).join(", ")}); triage will decide whether this is new, an amendment or a continuation`);
  ctx.out(`next: intent run ${w.id}`);
  return 0;
}

const FAILING_STOPS = new Set<RunSummary["stoppedBecause"]>(["escalated", "not_found", "lease_held"]);

async function cmdRun(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { "max-steps": { type: "string" }, "stop-at": { type: "string" } }, { min: 1, max: 1, names: "<wo>" });
  const id = pos[0]!;
  let maxSteps: number | undefined;
  if (str(values["max-steps"]) !== undefined) {
    const raw = str(values["max-steps"])!;
    maxSteps = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(maxSteps) || maxSteps < 1) throw new UsageError(`--max-steps must be a positive integer, got "${raw}"`, ctx.cmd);
  }
  const stopAt = str(values["stop-at"]);
  if (stopAt !== undefined && !(WO_STATES as readonly string[]).includes(stopAt)) throw new UsageError(`--stop-at must be one of: ${WO_STATES.join(", ")} (got "${stopAt}")`, ctx.cmd);

  const deps = await ctx.deps();
  if (!preflightRoles(ctx, deps)) return 1;
  const s = await ctx.run(deps, id, { owner: `cli-${process.pid}`, ...(maxSteps !== undefined ? { maxSteps } : {}), ...(stopAt !== undefined ? { stopAt } : {}) });

  s.steps.forEach((st, i) => ctx.out(`step ${i + 1}: ${st.state} --${st.event}--> ${st.ok ? "ok" : "FAILED"}`));
  ctx.out(`stopped: ${s.stoppedBecause}  (state: ${s.state})`);
  if (s.stoppedBecause === "not_found" || s.stoppedBecause === "lease_held") {
    ctx.err(`error: ${s.message ?? s.stoppedBecause}`);
    return 1;
  }
  if (s.message) ctx.out(`note: ${oneLine(s.message)}`);
  let lines: string[];
  if (s.stoppedBecause === "max_steps") lines = [`Stopped at the step limit; run again to continue: intent run ${id}  (raise it with --max-steps N)`];
  else if (s.stoppedBecause === "stop_at") lines = [`Stopped before running state "${s.state}" as requested; continue with: intent run ${id}`];
  else if (s.stoppedBecause === "blocked") lines = [`Waiting for the work order this one continues; run it again once that one is delivered: intent run ${id}`];
  else {
    const reason = s.state === "escalated" ? (deps.store.getWorkOrder(id)?.escalationReason ?? s.message) : undefined;
    lines = nextSteps(id, s.state, reason);
  }
  for (const l of lines) ctx.out(l);
  return FAILING_STOPS.has(s.stoppedBecause) || s.state === "escalated" ? 1 : 0;
}

function woFields(w: WorkOrder, blockedOn?: string): string[] {
  const c = w.counters;
  return [
    `id:        ${w.id}`,
    `repo:      ${w.repoId}`,
    `title:     ${w.title}`,
    `state:     ${w.state}   (needs: ${needs(w.state, blockedOn)})`,
    `kind/size: ${w.kind}/${w.size ?? "?"}`,
    `source:    ${w.source.adapter}${w.source.ref ? ` ${w.source.ref}` : ""}`,
    `counters:  rework=${c.rework} integrationRetries=${c.integrationRetries} testAuthorRetries=${c.testAuthorRetries} specRevisions=${c.specRevisions}`,
    `created:   ${w.createdAt}`,
    `updated:   ${w.updatedAt}`,
  ];
}

async function cmdStatus(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { json: { type: "boolean" } }, { min: 0, max: 1, names: "[<wo>]" });
  const deps = await ctx.deps();
  const json = values.json === true;
  if (pos.length === 0) {
    const all = deps.store.listWorkOrders();
    if (json) {
      ctx.out(JSON.stringify(all.map((w) => ({ ...w, needs: needs(w.state, blockedOn(deps, w)) })), null, 2));
      return 0;
    }
    if (all.length === 0) {
      ctx.out("no work orders yet. Create one with: intent new --repo <id> --title ... --intent ...");
      return 0;
    }
    const rows = all.map((w) => [w.id, w.repoId, w.state, `${w.kind}/${w.size ?? "?"}`, clip(w.title, 40), w.updatedAt.slice(0, 19).replace("T", " "), needs(w.state, blockedOn(deps, w))]);
    for (const l of table(["id", "repo", "state", "kind/size", "title", "updated", "needs"], rows)) ctx.out(l);
    return 0;
  }
  const w = mustWo(deps, pos[0]!);
  const events = deps.store.listEvents(w.id);
  const last = events.at(-1);
  const attempts = deps.store.listAttempts(w.id);
  const usage = totalUsage(deps, w.id);
  const artifacts = deps.store.listArtifacts(w.id);
  if (json) {
    ctx.out(JSON.stringify({ workOrder: w, needs: needs(w.state, blockedOn(deps, w)), latestEvent: last ?? null, attempts: { count: attempts.length, ...usage }, artifacts: artifacts.map((a) => ({ kind: a.kind, version: a.version })) }, null, 2));
    return 0;
  }
  for (const l of woFields(w, blockedOn(deps, w))) ctx.out(l);
  if (w.escalationReason) ctx.out(`escalation reason: ${oneLine(w.escalationReason)}${w.state === "escalated" ? "" : "  (from an earlier escalation)"}`);
  ctx.out(last ? `latest event: #${last.seq} ${last.type} ${last.fromState ?? "-"} -> ${last.toState ?? "-"} by ${last.actor} at ${last.at}` : "latest event: (none yet)");
  ctx.out(`attempts:  ${attempts.length}   tokens in=${usage.tokensIn} out=${usage.tokensOut}   usd=${fmtUsd(usage.usd, usage.tokensIn + usage.tokensOut)}`);
  ctx.out(`artifacts: ${artifacts.length ? artifacts.map((a) => `${a.kind} v${a.version}`).join(", ") : "(none)"}`);
  for (const l of nextSteps(w.id, w.state, w.escalationReason)) ctx.out(l);
  return 0;
}

async function cmdApprove(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { by: { type: "string" } }, { min: 1, max: 1, names: "<wo>" });
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  const who = by(ctx, values.by);
  if (w.state === "awaiting_spec_approval") {
    const spec = deps.store.getArtifact(w.id, ARTIFACT.spec);
    if (!spec) throw new Error(`cannot approve ${w.id}: it is awaiting spec approval but has no spec artifact`);
    recordHuman(ctx, deps, w, "spec_approved", { by: who, specVersion: spec.version });
  } else if (w.state === "awaiting_decomposition_approval" || (w.state === "split" && childrenOf(deps, w.id).length === 0)) {
    // split with no children = approved by an older dashboard that never created them: this creates them now.
    const { children } = approveDecomposition(deps, w.id, who);
    ctx.out(`created ${children.length} child work order(s): ${children.map((c) => c.id).join(", ")}  (dependents stay blocked until their dependencies are merged and done)`);
  } else {
    throw new Error(`cannot approve ${w.id}: state is "${w.state}"; approve is only valid in awaiting_spec_approval or awaiting_decomposition_approval${w.state === "awaiting_merge" ? " (for a delivered branch use: intent merged)" : ""}`);
  }
  ctx.out(`next: intent run ${w.id}`);
  return 0;
}

async function cmdReject(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { feedback: { type: "string" }, by: { type: "string" } }, { min: 1, max: 1, names: "<wo>" });
  const feedback = requireFeedback(ctx, values.feedback);
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  const who = by(ctx, values.by);
  if (w.state === "awaiting_spec_approval") recordHuman(ctx, deps, w, "spec_rejected", { by: who, feedback });
  else if (w.state === "awaiting_decomposition_approval") recordHuman(ctx, deps, w, "decomposition_rejected", { by: who, feedback });
  else throw new Error(`cannot reject ${w.id}: state is "${w.state}"; reject is only valid in awaiting_spec_approval or awaiting_decomposition_approval${w.state === "awaiting_merge" ? " (for a delivered branch use: intent reject-merge)" : ""}`);
  ctx.out(`next: intent run ${w.id}`);
  return 0;
}

async function cmdMerged(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { sha: { type: "string" }, by: { type: "string" }, force: { type: "boolean" } }, { min: 1, max: 1, names: "<wo>" });
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  if (w.state !== "awaiting_merge") throw new Error(`cannot record a merge for ${w.id}: state is "${w.state}", expected awaiting_merge`);
  if (values.force !== true) {
    const check = checkDeliveryMerged(deps, w);
    if (check.merged === false) throw new Error(notMergedMessage(check, deps.loadRepo(w.repoId).sourcePath));
    if (check.merged === null) ctx.err(`warning: could not verify the merge (${check.reason}); recording it anyway.`);
  }
  const sha = str(values.sha);
  recordHuman(ctx, deps, w, "merged", { by: by(ctx, values.by), ...(sha ? { sha } : {}) });
  ctx.out("recorded only: the factory did not merge anything.");
  return 0;
}

async function cmdRejectMerge(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { feedback: { type: "string" }, by: { type: "string" } }, { min: 1, max: 1, names: "<wo>" });
  const feedback = requireFeedback(ctx, values.feedback);
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  if (w.state !== "awaiting_merge") throw new Error(`cannot reject a merge for ${w.id}: state is "${w.state}", expected awaiting_merge`);
  recordHuman(ctx, deps, w, "merge_rejected", { by: by(ctx, values.by), feedback });
  ctx.out(`next: intent run ${w.id}`);
  return 0;
}

async function cmdResume(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { to: { type: "string" }, note: { type: "string" }, by: { type: "string" } }, { min: 1, max: 1, names: "<wo>" });
  const to = str(values.to);
  if (to !== undefined && !(WO_STATES as readonly string[]).includes(to)) throw new UsageError(`--to must be one of: ${WO_STATES.join(", ")} (got "${to}")`, ctx.cmd);
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  if (!allowedEvents(w.state).includes("resume")) throw new Error(`cannot resume ${w.id}: state is "${w.state}"; only escalated work orders can be resumed`);
  const note = str(values.note);
  recordHuman(ctx, deps, w, "resume", { by: by(ctx, values.by), ...(note ? { note } : {}), ...(to ? { to } : {}), previousCounters: w.counters });
  ctx.out(`next: intent run ${w.id}`);
  return 0;
}

/** A human pause: escalates from any active state (a running stage sees the version change and stops); `resume` continues. */
async function cmdEscalate(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { reason: { type: "string" }, by: { type: "string" } }, { min: 1, max: 1, names: "<wo>" });
  const reason = str(values.reason);
  if (!reason) throw new UsageError("escalate needs --reason", ctx.cmd);
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  recordHuman(ctx, deps, w, "escalate", { reason: `${by(ctx, values.by)}: ${reason}`, by: by(ctx, values.by) });
  ctx.out(`next: intent resume ${w.id} [--to <state>] --note "..."`);
  return 0;
}

async function cmdCancel(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { reason: { type: "string" }, by: { type: "string" } }, { min: 1, max: 1, names: "<wo>" });
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  const reason = str(values.reason);
  recordHuman(ctx, deps, w, "cancel", { by: by(ctx, values.by), ...(reason ? { reason } : {}) });
  const cache = cachePathFor(deps, w.repoId);
  if (fs.existsSync(cache)) {
    try {
      const c = cleanupWorkOrder(cache, deps.paths.workRoot, w.id);
      ctx.out(`cleaned up ${c.removedWorktrees.length} worktree(s) and ${c.deletedBranches.length} candidate branch(es)`);
    } catch (e) {
      ctx.err(`warning: cleanup failed (the work order is cancelled): ${oneLine(e instanceof Error ? e.message : String(e))}`);
    }
  }
  ctx.out(`the delivery branch ${deliveryBranchName(w.id)} (if one exists) was NOT deleted.`);
  return 0;
}

async function cmdShow(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { events: { type: "boolean" }, artifacts: { type: "boolean" }, attempts: { type: "boolean" }, json: { type: "boolean" } }, { min: 1, max: 1, names: "<wo>" });
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  const events = values.events ? deps.store.listEvents(w.id) : undefined;
  const artifacts = values.artifacts ? deps.store.listArtifacts(w.id) : undefined;
  const attempts = values.attempts ? deps.store.listAttempts(w.id) : undefined;
  if (values.json) {
    ctx.out(JSON.stringify({ workOrder: w, ...(events ? { events } : {}), ...(artifacts ? { artifacts } : {}), ...(attempts ? { attempts } : {}) }, null, 2));
    return 0;
  }
  for (const l of woFields(w, blockedOn(deps, w))) ctx.out(l);
  if (w.escalationReason) ctx.out(`escalation reason: ${oneLine(w.escalationReason)}`);
  ctx.out(`intent:    ${w.intent}`);
  for (const l of followUpLines(deps, w)) ctx.out(l);
  if (w.state === "escalated") {
    const esc = deps.store.getArtifact<{ markdown?: string }>(w.id, ESCALATION_ARTIFACT)?.body;
    if (esc?.markdown) ctx.out(`\n${esc.markdown}`);
  }
  if (events) {
    ctx.out("\nevents:");
    const rows = events.map((e) => [String(e.seq), e.at.slice(0, 19).replace("T", " "), e.type, `${e.fromState ?? "-"}->${e.toState ?? "-"}`, e.actor, clip(JSON.stringify(e.payload), 60)]);
    for (const l of table(["seq", "at", "type", "from->to", "actor", "payload"], rows)) ctx.out(l);
  }
  if (artifacts) {
    ctx.out("\nartifacts:");
    if (artifacts.length === 0) ctx.out("(none)");
    else for (const l of table(["kind", "version", "size", "created"], artifacts.map((a) => [a.kind, String(a.version), `${JSON.stringify(a.body).length} B`, a.createdAt.slice(0, 19).replace("T", " ")]))) ctx.out(l);
  }
  if (attempts) {
    ctx.out("\nattempts:");
    if (attempts.length === 0) ctx.out("(none)");
    else for (const l of table(["task", "cand", "model", "status", "in", "out", "usd"], attempts.map((a) => [a.taskId, a.candidateId, a.model, a.status, String(a.tokensIn), String(a.tokensOut), fmtUsd(a.usd, a.tokensIn + a.tokensOut)]))) ctx.out(l);
  }
  return 0;
}

/** Follow-up facts for `show`: relation, amendments, the latest spec delta, stacking. */
function followUpLines(deps: PipelineDeps, w: WorkOrder): string[] {
  const out: string[] = [];
  const rel = relationOf(deps, w.id);
  if (rel && (rel.relation !== "new" || rel.source === "model")) {
    out.push(`relation:  ${rel.relation}${rel.target ? ` ${rel.target}` : ""} (${rel.source}, confidence ${rel.confidence})${rel.reason ? ` - ${oneLine(rel.reason)}` : ""}`);
    if (rel.suggested) out.push(`           model suggested ${rel.suggested.relation}${rel.suggested.target ? ` ${rel.suggested.target}` : ""} (${rel.suggested.confidence}); overridden: ${oneLine(rel.suggested.why)}`);
    for (const e of rel.evidence) out.push(`           evidence: ${oneLine(e)}`);
  }
  const absorbed = deps.store.listEvents(w.id).find((e) => e.type === "absorbed");
  if (absorbed) out.push(`absorbed:  into ${String((absorbed.payload as { into?: unknown }).into)} as ${String((absorbed.payload as { relation?: unknown }).relation)}`);
  const amendments = deps.store.getArtifact<AmendmentsArtifact>(w.id, ARTIFACT_AMENDMENTS)?.body.items ?? [];
  for (const a of amendments) out.push(`amended:   by ${a.fromWo} at ${a.at.slice(0, 19).replace("T", " ")}: ${oneLine(a.title)}`);
  const delta = deps.store.getArtifact<SpecDelta>(w.id, ARTIFACT_SPEC_DELTA)?.body;
  if (delta) out.push(`spec delta v${delta.fromVersion} -> v${delta.specVersion}: kept ${delta.kept.join(", ") || "-"}; added ${delta.added.join(", ") || "-"}; removed ${delta.removed.join(", ") || "-"}`);
  const base = deps.store.getArtifact<BaseArtifact>(w.id, ARTIFACT.base)?.body;
  if (base?.stackedOn) out.push(`stacked:   on ${base.stackedOn.woId} at ${base.stackedOn.sha.slice(0, 8)} (${base.stackedOn.ref})`);
  const cont = continuationStatus(deps, w);
  if (cont?.blocked) out.push(`blocked:   waiting for ${cont.target} (${cont.targetState}) to be delivered`);
  const spec = deps.store.getArtifact<Spec>(w.id, ARTIFACT.spec);
  if (spec && (w.state === "awaiting_spec_approval" || delta)) {
    out.push(`spec v${spec.version}: ${oneLine(spec.body.problem)}`);
    for (const a of spec.body.acceptance) out.push(`  ${a.id}${delta?.specVersion === spec.version ? (delta.added.includes(a.id) ? " [new]" : " [kept]") : ""}: Given ${a.given}; When ${a.when}; Then ${a.then}`);
  }
  return out;
}

async function cmdRepos(ctx: Ctx): Promise<number> {
  parse(ctx, {}, { min: 0, max: 0, names: "" });
  const repos = listRepos(ctx.dataDir);
  if (repos.length === 0) {
    ctx.out(`no repos onboarded in ${ctx.dataDir}. Onboard one with: intent onboard <path>`);
    return 0;
  }
  const rows = repos.map((r) => [r.repoId, r.stack, `${r.defaultBranch}@${r.headSha.slice(0, 8)}`, String(r.warnings.length), r.sourcePath]);
  for (const l of table(["repo", "stack", "branch", "warnings", "source"], rows)) ctx.out(l);
  return 0;
}

/**
 * The repository brief every stage gets instead of the first 40 lines of README/CLAUDE.md. Without flags a read-only
 * agent writes it from the repo's own docs and tests and it is saved for review; `--file` saves a human-edited version
 * (approval = saving the text you agree with); `--clear` removes it.
 */
async function cmdBrief(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { show: { type: "boolean" }, file: { type: "string" }, clear: { type: "boolean" } }, { min: 1, max: 1, names: "<repo-id>" });
  const repo = loadRepoConfig(ctx.dataDir, pos[0]!);
  if (!repo) throw new Error(`repo "${pos[0]}" is not onboarded in ${ctx.dataDir}`);
  if (values.show) {
    ctx.out(repo.brief ?? "(no brief yet: run intent brief " + repo.repoId + ")");
    return 0;
  }
  if (values.clear) {
    const { brief: _drop, ...rest } = repo;
    void _drop;
    saveRepoConfig(ctx.dataDir, rest);
    ctx.out(`brief removed from ${repo.repoId}`);
    return 0;
  }
  const file = str(values.file);
  if (file) {
    const text = fs.readFileSync(path.resolve(file), "utf8").trim();
    if (!text) throw new Error(`${file} is empty`);
    saveRepoConfig(ctx.dataDir, { ...repo, brief: text });
    ctx.out(`brief saved for ${repo.repoId} (${text.split("\n").length} lines); every stage now gets it`);
    return 0;
  }
  const deps = await ctx.deps();
  const { writeRepoBrief } = await import("./onboard/brief.ts");
  const r = await writeRepoBrief(deps, repo);
  if (!r.brief) {
    ctx.err(`no brief: ${r.reason}${r.problems?.length ? `\n- ${r.problems.join("\n- ")}` : ""}`);
    return 1;
  }
  saveRepoConfig(ctx.dataDir, { ...repo, brief: r.brief });
  ctx.out(r.brief);
  ctx.out(`\n---\nbrief saved for ${repo.repoId}. Review it; to change it: intent brief ${repo.repoId} --show > brief.md, edit, then intent brief ${repo.repoId} --file brief.md`);
  return 0;
}

/**
 * The change that makes a repo ready for the UI kit: dependency, registry line, provider + style imports, test helper.
 * Written to `factory-ui-bootstrap/<repo>` in the factory's cache (never to your checkout, never pushed).
 */
async function cmdUiBootstrap(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { version: { type: "string" } }, { min: 1, max: 1, names: "<repo-id>" });
  const repo = loadRepoConfig(ctx.dataDir, pos[0]!);
  if (!repo) throw new Error(`repo "${pos[0]}" is not onboarded in ${ctx.dataDir}`);
  if (!repo.uiKit) throw new Error(`repo ${repo.repoId} has no UI kit policy: onboard it with --ui-kit sunset first`);
  let version = str(values.version) ?? repo.uiKit.version;
  if (!version) {
    const r = runShell(preflightCmd({ ...repo.uiKit, version: "" }), ctx.dataDir, 60_000, setupEnvFor(repo));
    const probe = classifyRegistryProbe(r.code, r.tail, r.timedOut, { ...repo.uiKit, version: "" });
    if (!probe.ok) throw new Error(probe.message);
    version = probe.version!;
    ctx.out(`no version pinned: using the registry's latest, ${version}`);
  }
  const r = applyBootstrap({ dataDir: ctx.dataDir, repoId: repo.repoId, sourcePath: repo.sourcePath, kit: repo.uiKit, version });
  ctx.out(`app: ${r.plan.detected.framework}${r.plan.detected.entry ? ` (${r.plan.detected.entry})` : ""}`);
  if (r.plan.alreadyDone) {
    ctx.out(`${repo.repoId} already has the UI kit set up at ${r.baseSha.slice(0, 8)}; nothing to do.`);
    return 0;
  }
  for (const e of r.plan.edits) ctx.out(`  ${e.created ? "create" : "edit  "} ${e.path}: ${e.why}`);
  if (r.branch) {
    ctx.out(`branch ${r.branch} @ ${r.sha!.slice(0, 8)} (on ${r.baseSha.slice(0, 8)}) is in the factory cache. The factory never merges or pushes: review it and merge it yourself:`);
    ctx.out(`  git -C "${repo.sourcePath}" fetch "${r.cache}" ${r.branch}:${r.branch}`);
    ctx.out(`  git -C "${repo.sourcePath}" diff HEAD...${r.branch}`);
    ctx.out(`  git -C "${repo.sourcePath}" merge ${r.branch}`);
  }
  if (r.plan.manual.length) {
    ctx.out("then, by hand:");
    for (const m of r.plan.manual) ctx.out(`  - ${oneLine(m)}`);
  }
  ctx.out(`after it is merged (with the lockfile), run: intent onboard ${repo.sourcePath} --repo-id ${repo.repoId} --ui-kit sunset --ui-kit-version ${version}`);
  return 0;
}

async function cmdRoles(ctx: Ctx): Promise<number> {
  parse(ctx, {}, { min: 0, max: 0, names: "" });
  const deps = await ctx.deps();
  const roles = resolveRoles(deps.models, deps.config);
  const bad = new Map(envProblems(deps.models, [...Object.values(roles).flat(), ...deps.config.fallback], ctx.env).map((p) => [p.model, p.problem]));
  if (deps.configInfo) ctx.out(`pipeline   ${deps.configInfo.source}`);
  for (const [role, refs] of (Object.entries(roles) as Array<[string, ModelRef[]]>))
    ctx.out(`${role.padEnd(11)} ${refs.length ? refs.map((m) => `${m.provider}/${m.id}${bad.has(`${m.provider}/${m.id}`) ? ` [unusable: ${bad.get(`${m.provider}/${m.id}`)}]` : ""}`).join(", ") : "(none)"}`);
  if (deps.config.fallback.length) ctx.out(`fallback   ${deps.config.fallback.map((m) => `${m.provider}/${m.id}${bad.has(`${m.provider}/${m.id}`) ? ` [skipped: ${bad.get(`${m.provider}/${m.id}`)}]` : ""}`).join(", ")}`);
  const warns = roleWarnings(deps.models, roles);
  if (warns.length) {
    ctx.out("warnings:");
    for (const w of warns) ctx.out(`  - ${oneLine(w)}`);
  }
  return 0;
}

async function cmdChildren(ctx: Ctx): Promise<number> {
  const { pos } = parse(ctx, {}, { min: 1, max: 1, names: "<wo>" });
  const deps = await ctx.deps();
  const w = mustWo(deps, pos[0]!);
  const kids = childrenOf(deps, w.id);
  if (kids.length === 0) {
    ctx.out(`${w.id} has no children.`);
    return 0;
  }
  const blocked = new Map(blockedWorkOrders(deps, { parentId: w.id }).map((b) => [b.wo.id, b.blockedBy]));
  for (const l of table(["id", "state", "blocked by", "title"], kids.map((k) => [k.id, k.state, (blocked.get(k.id) ?? []).join(",") || "-", clip(k.title, 50)]))) ctx.out(l);
  const fs2 = familyStatus(deps, w.id);
  ctx.out(`total ${fs2.total}: done ${fs2.done}, running ${fs2.running}, blocked ${fs2.blocked}, human ${fs2.humanGate}, escalated ${fs2.escalated}, cancelled ${fs2.cancelled}`);
  return 0;
}

async function cmdRunReady(ctx: Ctx): Promise<number> {
  const { values } = parse(ctx, { parent: { type: "string" }, max: { type: "string" }, "max-steps": { type: "string" } }, { min: 0, max: 0, names: "" });
  const num = (k: string): number | undefined => {
    const raw = str(values[k]);
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new UsageError(`--${k} must be a positive integer, got "${raw}"`, ctx.cmd);
    return Number(raw);
  };
  const deps = await ctx.deps();
  if (!preflightRoles(ctx, deps)) return 1;
  const maxWorkOrders = num("max");
  const maxSteps = num("max-steps");
  const summaries = await runReady(deps, { ...(str(values.parent) ? { parentId: str(values.parent)! } : {}), ...(maxWorkOrders !== undefined ? { maxWorkOrders } : {}), ...(maxSteps !== undefined ? { maxSteps } : {}), runner: ctx.run });
  if (summaries.length === 0) ctx.out("no work order is ready to run.");
  for (const s of summaries) ctx.out(`${s.woId}: ${s.stoppedBecause} (state: ${s.state})${s.message ? ` - ${oneLine(s.message)}` : ""}`);
  return summaries.some((s) => s.stoppedBecause === "escalated" || s.stoppedBecause === "not_found") ? 1 : 0;
}

async function cmdDashboard(ctx: Ctx): Promise<number> {
  const { values } = parse(ctx, { port: { type: "string" }, actions: { type: "boolean" }, concurrency: { type: "string" } }, { min: 0, max: 0, names: "" });
  const rawConc = str(values.concurrency);
  if (rawConc !== undefined && (!Number.isInteger(Number(rawConc)) || Number(rawConc) < 1 || Number(rawConc) > 8)) throw new UsageError(`--concurrency must be 1-8, got "${rawConc}"`, ctx.cmd);
  const rawPort = str(values.port) ?? (ctx.env.FACTORY_DASHBOARD_PORT?.trim() || undefined);
  if (rawPort !== undefined && (!/^\d+$/.test(rawPort) || Number(rawPort) > 65535)) throw new UsageError(`--port (or FACTORY_DASHBOARD_PORT) must be 0-65535, got "${rawPort}"`, ctx.cmd);
  const deps = await ctx.deps();
  const { startDashboard } = await import("./dashboard/server.ts");
  const handle = await startDashboard(deps, {
    ...(rawPort !== undefined ? { port: Number(rawPort) } : {}),
    actions: values.actions === true,
    actor: "dashboard",
    ...(rawConc !== undefined ? { concurrency: Number(rawConc) } : {}),
    runner: ctx.run,
    env: ctx.env,
  });
  ctx.out(`dashboard: ${handle.url}  (${values.actions === true ? "actions ENABLED" : "read-only"}; Ctrl+C to stop)`);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await handle.close();
  return 0;
}

async function cmdSync(ctx: Ctx): Promise<number> {
  const { values } = parse(
    ctx,
    { repo: { type: "string" }, github: { type: "string" }, "jira-url": { type: "string" }, "jira-project": { type: "string" }, "token-env": { type: "string" }, "email-env": { type: "string" }, "allowed-users": { type: "string" }, watch: { type: "string" }, run: { type: "boolean" } },
    { min: 0, max: 0, names: "" },
  );
  const repoId = str(values.repo);
  const tokenEnv = str(values["token-env"]);
  if (!repoId) throw new UsageError("--repo is required", ctx.cmd);
  if (!tokenEnv) throw new UsageError("--token-env <VAR> is required (the NAME of the env var holding the tracker token; values are never accepted on the command line)", ctx.cmd);
  const gh = str(values.github);
  const jiraUrl = str(values["jira-url"]);
  if (!gh === !jiraUrl) throw new UsageError("give exactly one of --github owner/name or --jira-url", ctx.cmd);
  let adapter: IntakeAdapter;
  if (gh) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(gh)) throw new UsageError(`--github must look like owner/name, got "${gh}"`, ctx.cmd);
    adapter = createGithubAdapter({ repo: gh, tokenEnv, env: ctx.env });
  } else {
    const project = str(values["jira-project"]);
    if (!project) throw new UsageError("--jira-project is required with --jira-url", ctx.cmd);
    const emailEnv = str(values["email-env"]);
    adapter = createJiraAdapter({ baseUrl: jiraUrl!, projectKey: project, tokenEnv, ...(emailEnv ? { emailEnv } : {}), env: ctx.env });
  }
  const allowedUsers = str(values["allowed-users"])?.split(",").map((s) => s.trim()).filter(Boolean);
  const watch = str(values.watch);
  if (watch !== undefined && (!/^\d+$/.test(watch) || Number(watch) < 5)) throw new UsageError("--watch must be a number of seconds >= 5", ctx.cmd);
  const deps = await ctx.deps();
  deps.loadRepo(repoId); // fail early if the repo is not onboarded

  const once = async (): Promise<boolean> => {
    const rep = await syncIntake(deps, [adapter], { repoId, ...(allowedUsers ? { allowedUsers } : {}) });
    ctx.out(`sync: created ${rep.created.length}, transitions ${rep.transitions.length}, workpads posted ${rep.posted.length}`);
    for (const c of rep.created) ctx.out(`  new work order ${c}`);
    for (const t of rep.transitions) ctx.out(`  ${t.woId}: ${t.event}`);
    for (const w of rep.warnings) ctx.out(`  warning: ${oneLine(w)}`);
    for (const e of rep.errors) ctx.err(`  error [${e.adapter}]: ${oneLine(e.message)}`);
    if (values.run) for (const s of await runReady(deps, { repoId, runner: ctx.run })) ctx.out(`  run ${s.woId}: ${s.stoppedBecause} (state: ${s.state})`);
    return rep.errors.length === 0;
  };
  if (watch === undefined) return (await once()) ? 0 : 1;
  ctx.out(`watching every ${watch}s; Ctrl+C to stop`);
  let stop = false;
  process.once("SIGINT", () => (stop = true));
  process.once("SIGTERM", () => (stop = true));
  while (!stop) {
    await once();
    for (let i = 0; i < Number(watch) * 10 && !stop; i++) await new Promise((r) => setTimeout(r, 100));
  }
  return 0;
}

/**
 * Factory Floor reporting (the buildathon big screen). `start` (the default) runs only the reporter: heartbeat every 60 s,
 * stage/status changes, human interventions, usage. `run`, `run-ready`, `dashboard` and `sync` start it automatically.
 * `done` is the compulsory final message: run it once, when the whole run has really finished.
 */
async function cmdFloor(ctx: Ctx): Promise<number> {
  const { values, pos } = parse(ctx, { message: { type: "string" }, force: { type: "boolean" }, yes: { type: "boolean" } }, { min: 0, max: 1, names: "[start|status|done|reset]" });
  const sub = pos[0] ?? "start";
  const cfg = floorConfigFromEnv(ctx.env, ctx.dataDir);
  const needCfg = (): NonNullable<typeof cfg> => {
    if (!cfg) throw new UsageError("Factory Floor is not configured: set FACTORY_URL (e.g. http://SERVER:8787) and FACTORY_TOKEN in the environment or .env", ctx.cmd);
    return cfg;
  };
  switch (sub) {
    case "start": {
      const handle = startFloor(needCfg(), (m) => ctx.err(m));
      if (!(await handle.ready)) {
        ctx.err("another process already runs the reporter for this data dir (see: intent floor status), or it could not start");
        return 1;
      }
      ctx.out(`reporting to ${new URL(cfg!.url).host} (heartbeat every ${Math.round((cfg!.heartbeatMs ?? 60_000) / 1000)} s). Ctrl+C stops it; when the whole run has finished: intent floor done`);
      await new Promise<void>((resolve) => {
        const stop = () => resolve();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        const t = setInterval(() => {
          if (loadState(ctx.dataDir)?.doneSent) {
            ctx.out("done was accepted; reporter stopped");
            resolve();
          }
        }, 2000);
        process.once("exit", () => clearInterval(t));
      });
      await handle.stop();
      return 0;
    }
    case "status": {
      const st = loadState(ctx.dataDir);
      ctx.out(`configured: ${cfg ? `yes (${new URL(cfg.url).host})` : "no (FACTORY_URL / FACTORY_TOKEN missing)"}`);
      if (!st) {
        ctx.out("state: none yet (nothing has been reported from this data dir)");
        return 0;
      }
      const u = new UsageTotals(ledgerPath(ctx.dataDir), st.startedAt).snapshot();
      ctx.out(`run: ${st.runId}  started ${st.startedAt}`);
      ctx.out(`human interventions: ${st.humanInterventions}`);
      ctx.out(`usage: ${u.llm_calls} model calls; ${u.by_model.map((m) => `${m.model} in=${m.input_tokens} out=${m.output_tokens}${m.cost_usd ? ` $${m.cost_usd.toFixed(4)}` : ""}`).join("; ") || "none yet"}`);
      ctx.out(`done: ${st.doneSent ? `ACCEPTED at ${st.doneSent.at}` : st.donePending ? `PENDING since ${st.donePending.at} (not accepted yet)` : "not sent"}`);
      try {
        const tail = fs.readFileSync(logPath(ctx.dataDir), "utf8").trim().split("\n").slice(-8);
        if (tail.length && tail[0]) ctx.out(`last log lines (${logPath(ctx.dataDir)}):\n  ${tail.join("\n  ")}`);
      } catch {
        ctx.out("log: no problems logged");
      }
      return 0;
    }
    case "done": {
      const c = needCfg();
      const engine = new FloorEngine({ ...c });
      const r = await engine.finish({ ...(str(values.message) ? { message: str(values.message)! } : {}), force: values.force === true });
      if (r.sent) ctx.out(`done accepted (202). Reporting has stopped. Message: ${r.payload?.message ?? ""}`);
      else if (r.ok) ctx.out(r.reason ?? "already done");
      else ctx.err(`done NOT sent: ${r.reason}`);
      return r.ok ? 0 : 1;
    }
    case "reset": {
      if (values.yes !== true) throw new UsageError("reset forgets all reported totals (usage, interventions, done) and starts a new run from zero: add --yes", ctx.cmd);
      resetFloor(ctx.dataDir);
      ctx.out(`Factory Floor state cleared in ${ctx.dataDir}; the next start begins a new run.`);
      return 0;
    }
    default:
      throw new UsageError(`unknown floor subcommand "${sub}"`, ctx.cmd);
  }
}

const HANDLERS: Record<string, (ctx: Ctx) => Promise<number>> = {
  onboard: cmdOnboard,
  new: cmdNew,
  run: cmdRun,
  status: cmdStatus,
  approve: cmdApprove,
  reject: cmdReject,
  merged: cmdMerged,
  "reject-merge": cmdRejectMerge,
  resume: cmdResume,
  cancel: cmdCancel,
  escalate: cmdEscalate,
  show: cmdShow,
  repos: cmdRepos,
  brief: cmdBrief,
  relate: cmdRelate,
  "ui-bootstrap": cmdUiBootstrap,
  roles: cmdRoles,
  children: cmdChildren,
  "run-ready": cmdRunReady,
  dashboard: cmdDashboard,
  sync: cmdSync,
  floor: cmdFloor,
};

/* ------------------------------------------------------------------ */
/* Entry                                                               */
/* ------------------------------------------------------------------ */

/** Runs one CLI invocation and returns the exit code (0 ok, 1 runtime error, 2 usage error). Never calls process.exit. */
export async function runCli(argv: string[], io: CliIo = {}): Promise<number> {
  const out = io.out ?? ((s: string) => void process.stdout.write(`${s}\n`));
  const err = io.err ?? ((s: string) => void process.stderr.write(`${s}\n`));
  const env = io.env ?? process.env;
  let built: PipelineDeps | undefined;
  let floor: FloorHandle | undefined;
  try {
    const { rest, dataDir: flagDir } = extractGlobal(argv);
    const [cmd, ...args] = rest;
    if (cmd === "help" || cmd === "--help" || cmd === "-h") {
      out(USAGE);
      return 0;
    }
    if (!cmd) {
      err(USAGE);
      return 2;
    }
    const handler = HANDLERS[cmd];
    if (!handler) throw new UsageError(`unknown command "${cmd}"`);
    const dataDir = path.resolve(io.deps ? io.deps.paths.dataDir : (flagDir ?? env.FACTORY_DATA_DIR ?? defaultDataDir(env)));
    const ctx: Ctx = {
      cmd,
      args,
      out,
      err,
      env,
      dataDir,
      run: io.run ?? runWorkOrder,
      preflight: !io.deps,
      deps: async () => {
        if (io.deps) return io.deps;
        if (!built) {
          const { buildDeps } = await import("./pipeline/deps.ts");
          built = await buildDeps({ dataDir, env });
          built.log = (m) => err(m);
        }
        return built;
      },
    };
    // Factory Floor: commands that drive work orders report as they go (inert unless FACTORY_URL + FACTORY_TOKEN are set).
    if (!io.deps && ["run", "run-ready", "dashboard", "sync"].includes(cmd)) {
      const cfg = floorConfigFromEnv(env, dataDir);
      if (cfg) floor = startFloor(cfg, err);
      else if (env.FACTORY_URL || env.FACTORY_TOKEN) err("note: Factory Floor reporting is OFF (both FACTORY_URL and FACTORY_TOKEN must be set, and FACTORY_URL must be http(s))");
    }
    return await handler(ctx);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`error: ${e.message}`);
      err(e.command && LINES[e.command] ? `usage: ${LINES[e.command]}\n(see: intent help)` : USAGE);
      return 2;
    }
    err(`error: ${oneLine(e instanceof Error ? e.message : String(e))}`);
    return 1;
  } finally {
    try {
      await floor?.stop();
    } catch {
      /* reporting never changes the exit code */
    }
    try {
      built?.store.close();
    } catch {
      /* already closed */
    }
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
    return norm(fileURLToPath(import.meta.url)) === norm(entry);
  } catch {
    return false;
  }
}

if (isMain()) {
  loadDotEnv();
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
