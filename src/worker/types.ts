import { z } from "zod";

/** Structured result the worker must hand back via the `submit_result` tool (never free text). */
export const SubmitPayloadSchema = z.object({
  status: z.enum(["done", "blocked"]),
  summary: z.string().min(1).max(2000),
  files_changed: z.array(z.string()).max(200),
  notes: z.string().max(2000).optional(),
});
export type SubmitPayload = z.infer<typeof SubmitPayloadSchema>;

/** Structured findings a read-only scout hands back via `submit_result` (scout mode). Paths are verified by the factory. */
export const ScoutPayloadSchema = z.object({
  summary: z.string().min(1).max(3000),
  key_files: z
    .array(
      z.object({
        path: z.string().min(1).max(300),
        /** Line or range the finding is about, e.g. "218" or "210-230". */
        lines: z.string().max(40).optional(),
        why: z.string().min(1).max(400),
      }),
    )
    .max(20),
  facts: z.array(z.string().min(1).max(400)).max(20),
  /** Answers to the explicit questions of the request ("does X exist?", "where is Y?"), each with evidence paths. */
  answers: z
    .array(
      z.object({
        question: z.string().min(1).max(400),
        answer: z.string().min(1).max(600),
        /** "path" or "path:line(-line)" the answer is based on. */
        evidence: z.array(z.string().min(1).max(300)).max(8).default([]),
      }),
    )
    .max(10)
    .optional(),
  /** Things searched for and NOT found (so "does not exist yet" is stated, not implied). */
  missing: z.array(z.string().min(1).max(300)).max(20).optional(),
});
export type ScoutPayload = z.infer<typeof ScoutPayloadSchema>;

const ExploreFileRef = z.object({
  path: z.string().min(1).max(300),
  lines: z.string().max(40).optional(),
  why: z.string().min(1).max(500),
});

/**
 * Implementation map an explorer hands back via `submit_result` (explore mode): per acceptance criterion, the existing
 * files to edit, the new files to create and the existing code to reuse. Every path is verified by the factory.
 */
export const ExplorePayloadSchema = z.object({
  summary: z.string().min(1).max(4000),
  criteria: z
    .array(
      z.object({
        id: z.string().min(1).max(20),
        approach: z.string().min(1).max(1500),
        edit: z.array(ExploreFileRef).max(15).default([]),
        create: z.array(z.object({ path: z.string().min(1).max(300), why: z.string().min(1).max(500), like: z.string().max(300).optional() })).max(10).default([]),
        reuse: z.array(z.object({ path: z.string().min(1).max(300), symbol: z.string().max(200).optional(), why: z.string().min(1).max(500) })).max(15).default([]),
      }),
    )
    .min(1)
    .max(20),
  tests: z.array(z.object({ path: z.string().min(1).max(300), uses: z.array(z.string().min(1).max(300)).max(20).default([]) })).max(10).default([]),
  risks: z.array(z.string().min(1).max(500)).max(10).default([]),
  missing: z.array(z.string().min(1).max(300)).max(20).default([]),
});
export type ExplorePayload = z.infer<typeof ExplorePayloadSchema>;

/**
 * code: the coding worker (edit/write/bash, submit_result = SubmitPayload).
 * scout: read-only exploration (read/grep/find/ls only, nothing writable, submit_result = ScoutPayload).
 * explore: read-only like scout, submit_result = ExplorePayload (the implementation map before planning).
 */
export type WorkerMode = "code" | "scout" | "explore" | "author";

/** Modes that may not change anything (no edit/write/bash). */
export const isReadOnlyMode = (mode: WorkerMode | undefined): boolean => mode === "scout" || mode === "explore";

/** Tools that change something. */
const WRITE_TOOLS = ["edit", "write", "bash"];

/** A task that may not change anything: a scout/explorer, or an author session whose tools are all read-only. */
export const isReadOnlyTask = (task: Pick<WorkerTask, "mode" | "tools">): boolean =>
  isReadOnlyMode(task.mode) || (task.mode === "author" && !(task.tools ?? []).some((t) => WRITE_TOOLS.includes(t)));

/**
 * "author" mode: the session finishes with a task-specific submit_result (spec, tests, repo brief). The factory's
 * `check` verifies the payload (and anything it refers to, e.g. files the session wrote); problems go straight back to
 * the model in the same session, so it fixes them with the code in front of it instead of in a cold retry.
 */
export interface AuthorSubmit {
  label: string;
  description: string;
  guidelines?: string[];
  /** TypeBox schema of the submit_result parameters. */
  parameters: unknown;
  /** Problems with the payload; empty = accepted (the session ends). */
  check: (payload: unknown) => Promise<string[]> | string[];
}

export interface WorkerBudget {
  /** Max assistant turns (one LLM response + its tool calls). */
  maxTurns: number;
  /** Max cumulative input+output tokens across turns. */
  maxTokens: number;
  /** Wall-clock timeout for the whole run. */
  timeoutMs: number;
}

export interface WorkerTask {
  id: string;
  /** Aborts the session at the next safe point (the work order changed underneath the stage). Not serialised. */
  signal?: AbortSignal;
  /** Working directory (a git worktree or temp checkout). All paths are resolved against it. */
  cwd: string;
  /** What to do. Role prompt is added by the worker. */
  goal: string;
  /** Glob patterns (relative to cwd) the worker may modify. Anything else is blocked. */
  filesWhitelist: string[];
  /** Glob patterns that may never be modified, even if whitelisted (e.g. locked tests). */
  protectedFiles?: string[];
  /** pi built-in tool names to enable. Default: read, grep, find, ls, edit, write, bash. */
  tools?: string[];
  budget: WorkerBudget;
  /** Optional deterministic context pack prepended to the goal. */
  contextPack?: string;
  /** Optional note on where this task sits in a larger plan (other tasks, which acceptance criteria it covers). */
  planNote?: string;
  /**
   * What "done" means for this task: the acceptance criteria it covers, the locked test files (content), the exact
   * command that runs them, and the implementation map for its files. Without it the worker saw only a one-line goal.
   */
  target?: string;
  /**
   * In-session retry of a transient provider error (429 / 5xx / network) before the run gives up. The session keeps its
   * context, so this is far cheaper than re-running the worker. Default: pi's default (2 retries, short delay).
   */
  retry?: { maxRetries: number; baseDelayMs: number };
  /**
   * Successful turns without any successful edit/write after which the worker is told once to stop exploring and start
   * changing code. 0 or unset = never.
   */
  exploreNudgeAt?: number;
  /** Token-based exploration budget: nudge at `nudgeShare` x maxTokens without any edit, abort at `abortShare`. 0/unset = off. */
  exploreTokens?: { nudgeShare: number; abortShare: number };
  /** UI kit policy: adds the `sunset` lookup tool and the UI-kit rule block to the prompt (set only for repos with `uiKit`). */
  uiKit?: { package: string };
  /** Default "code". "scout" = read-only exploration with a findings contract (see ScoutPayloadSchema). */
  mode?: WorkerMode;
  /** author mode: the submit_result contract and its check. */
  submit?: AuthorSubmit;
  /** author mode: the role prompt (system prompt). */
  systemPrompt?: string;
  /**
   * Fast per-file check run after every successful edit/write of a JS/TS file (`{files}` = the file), e.g.
   * `npx eslint {files}`. Its error lines are appended to the tool result, so the model sees a lint error at the edit
   * that caused it instead of in the gate run after it submitted (run 4: lint/typecheck ping-pong across rounds).
   */
  editCheckCmd?: string;
}

export type WorkerStatus =
  | "submitted" // submit_result called with valid payload
  | "no_submit" // run ended without submit_result (contract violated)
  | "budget_exceeded" // turns or tokens
  | "timeout"
  | "stalled" // repeated identical calls / no progress
  | "error"; // provider / harness error

/** Stable failure reasons that drive retry policy (cf. Multica pkg/taskfailure). */
export type FailureReason =
  | "none"
  | "aborted" // the caller aborted the session (the work order changed underneath it: amendment, cancel)
  | "contract_no_submit"
  | "budget_turns"
  | "budget_tokens"
  | "explore_exhausted"
  | "timeout"
  | "stalled_repeat"
  | "stalled_no_tools"
  | "thinking_loop"
  | "provider_auth"
  | "provider_rate_limit"
  | "provider_server_error"
  | "provider_network"
  | "model_not_found"
  | "context_overflow"
  | "empty_output"
  | "unknown";

export type GuardEventKind =
  | "block_scope" // write outside whitelist
  | "block_protected"
  | "block_outside_cwd"
  | "block_bash"
  | "block_repeat"
  | "truncate_result"
  | "elide_old_results"
  | "nudge_no_tools"
  | "nudge_no_submit"
  | "nudge_explore" // many turns without any edit: told to start changing code
  | "nudge_submit" // read-only session near its turn cap: told to submit (then only submit_result is allowed)
  | "block_submit_only" // a non-submit tool call in the submit-only turns of a read-only session
  | "provider_error_turn" // a turn that ended in a provider error; not counted against the turn budget
  | "abort_stall"
  | "abort_budget"
  | "abort_explore" // the exploration token share ran out before any edit
  | "nudge_think" // a turn spent its whole output on thinking without acting: told to make a small move
  | "abort_think" // two such turns in a row: the session is stopped
  | "submit_invalid"
  | "edit_diagnostics" // errors from editCheckCmd appended to an edit/write result
  | "submit_rejected" // author mode: the factory's check rejected the payload (sent back to the model)
  | "submit_ok";

export interface GuardEvent {
  kind: GuardEventKind;
  turn: number;
  detail?: string;
}

export interface WorkerMetrics {
  turns: number;
  toolCalls: number;
  /** Tool calls that returned isError (bad args, failed edit). Non-zero bash exits are NOT counted. */
  toolErrors: number;
  /** Tool calls blocked by the guard. */
  guardBlocks: number;
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  costUsd: number;
  wallMs: number;
  stopReason?: string;
  /** Effective system prompt length in chars (÷4 ≈ tokens): fixed overhead paid every turn. */
  systemPromptChars?: number;
}

export interface WorkerResult {
  taskId: string;
  model: string; // provider/id
  status: WorkerStatus;
  failure: FailureReason;
  submitted?: SubmitPayload;
  /** Scout-mode findings (set instead of `submitted` when task.mode is "scout"). */
  scout?: ScoutPayload;
  /** Explore-mode implementation map (set instead of `submitted` when task.mode is "explore"). */
  explore?: ExplorePayload;
  /** Author-mode payload that passed `task.submit.check`. */
  authored?: unknown;
  /** Author mode: the problems of the last rejected submit (when the session ended without an accepted one). */
  lastRejection?: string[];
  /** Files changed in cwd per `git status`, computed after the run (ground truth, not model-reported). */
  changedFiles: string[];
  /** Changed files that are outside the whitelist or protected (e.g. via bash redirection). */
  scopeViolations: string[];
  metrics: WorkerMetrics;
  events: GuardEvent[];
  error?: string;
}
