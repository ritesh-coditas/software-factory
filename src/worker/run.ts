import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact.ts";
import {
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ModelRuntime,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import { classifyError } from "../models/failure.ts";
import { createFactoryGuard, hasResult, newGuardState, scrubEnv, withVenvPath, type GuardOptions } from "./guard.ts";
import { buildSystemPrompt, buildUserPrompt } from "./prompt.ts";
import { matchesAny } from "./scope.ts";
import { isReadOnlyTask, type FailureReason, type WorkerResult, type WorkerStatus, type WorkerTask } from "./types.ts";

export type ThinkingLevelName = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface RunWorkerOptions {
  task: WorkerTask;
  model: Model<any>;
  modelRuntime: ModelRuntime;
  /** Isolated pi config dir. Never the user's ~/.pi so personal extensions/settings cannot leak in. */
  agentDir: string;
  thinkingLevel?: ThinkingLevelName;
  guard?: Partial<GuardOptions>;
  /** Revert (git checkout / delete) any change outside the whitelist after the run. Default true. */
  revertScopeViolations?: boolean;
  /** Append a JSONL transcript of message/tool events here. */
  transcriptPath?: string;
}

export const DEFAULT_TOOLS = ["read", "grep", "find", "ls", "edit", "write", "bash"];
/** The only tools a scout gets: nothing that writes or runs commands. */
export const SCOUT_TOOLS = ["read", "grep", "find", "ls"];

/** Run one worker task end to end and return ground-truth metrics. Never throws for model/provider errors. */
export async function runWorker(opts: RunWorkerOptions): Promise<WorkerResult> {
  const { task, model, modelRuntime, agentDir } = opts;
  const state = newGuardState();
  const started = Date.now();
  const modelName = `${model.provider}/${model.id}`;
  fs.mkdirSync(agentDir, { recursive: true });

  const scout = isReadOnlyTask(task);
  const systemPrompt = task.mode === "author" && task.systemPrompt ? task.systemPrompt : buildSystemPrompt(task.mode ?? "code");
  const resourceLoader = new DefaultResourceLoader({
    cwd: task.cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt,
    extensionFactories: [createFactoryGuard(task, state, opts.guard)],
  });
  await resourceLoader.reload();

  // Replace the built-in bash with one whose child environment has secrets stripped.
  const bash = createBashToolDefinition(task.cwd, {
    exposeSessionEnvironment: false,
    spawnHook: (ctx) => ({ ...ctx, env: withVenvPath(scrubEnv(ctx.env), task.cwd) }),
  });

  const { session } = await createAgentSession({
    cwd: task.cwd,
    agentDir,
    model,
    thinkingLevel: opts.thinkingLevel ?? "off",
    modelRuntime,
    resourceLoader,
    tools: [...(scout ? (task.mode === "author" && task.tools ? task.tools : SCOUT_TOOLS) : (task.tools ?? DEFAULT_TOOLS)), "outline", ...(task.uiKit ? ["sunset"] : []), "submit_result"],
    // A scout never gets bash (not even the scrubbed one) and never gets anything that writes.
    ...(scout ? { excludeTools: ["bash", "edit", "write"] } : { customTools: [bash as unknown as ToolDefinition] }),
    sessionManager: SessionManager.inMemory(task.cwd),
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: task.retry ? { enabled: true, maxRetries: task.retry.maxRetries, baseDelayMs: task.retry.baseDelayMs } : { enabled: true, maxRetries: 2 },
    }),
  });

  let transcript: fs.WriteStream | undefined;
  if (opts.transcriptPath) {
    fs.mkdirSync(path.dirname(opts.transcriptPath), { recursive: true });
    // Append: a re-run of the same candidate (after a provider error) continues the same transcript.
    transcript = fs.createWriteStream(opts.transcriptPath, { flags: "a" });
  }
  const unsubscribe = session.subscribe((event: { type: string; [k: string]: unknown }) => {
    if (!transcript) return;
    if (event.type === "message_end" || event.type === "tool_execution_end") {
      // Redact the serialized line: a model or tool output may echo a key, and transcripts are kept on disk.
      transcript.write(redactSecrets(JSON.stringify({ t: Date.now() - started, ...event })) + "\n");
    }
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    state.abortReason ??= "timeout";
    void session.abort();
  }, task.budget.timeoutMs);
  // Caller abort (a follow-up amended the work order): stop at the next safe point; the stage discards the result.
  const onAbort = () => {
    state.abortReason ??= "aborted";
    void session.abort();
  };
  if (task.signal?.aborted) onAbort();
  else task.signal?.addEventListener("abort", onAbort, { once: true });

  let thrown: string | undefined;
  try {
    if (!task.signal?.aborted) await session.prompt(buildUserPrompt(task));
  } catch (e) {
    thrown = e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(timer);
    task.signal?.removeEventListener("abort", onAbort);
  }

  const stats = session.getSessionStats();
  const lastAssistant = [...session.messages].reverse().find((m) => (m as { role?: string }).role === "assistant") as
    | { stopReason?: string; errorMessage?: string }
    | undefined;
  const systemPromptChars = session.systemPrompt.length;
  unsubscribe();
  session.dispose();
  transcript?.end();

  // ---- ground truth from git, not from what the model claims ----
  const before = gitChanged(task.cwd);
  const violations = before.filter(
    (f) => matchesAny(f, task.protectedFiles ?? []) || !matchesAny(f, task.filesWhitelist),
  );
  if (violations.length && opts.revertScopeViolations !== false) revertFiles(task.cwd, violations);
  const changedFiles = gitChanged(task.cwd);

  // ---- status + failure reason ----
  const providerError = thrown ?? (lastAssistant?.stopReason === "error" ? lastAssistant.errorMessage : undefined);
  let status: WorkerStatus;
  let failure: FailureReason = "none";
  if (hasResult(state)) {
    status = "submitted";
  } else if (state.abortReason === "aborted") {
    status = "stalled";
    failure = "aborted";
  } else if (timedOut || state.abortReason === "timeout") {
    status = "timeout";
    failure = "timeout";
  } else if (state.abortReason === "budget_turns" || state.abortReason === "budget_tokens" || state.abortReason === "explore_exhausted") {
    status = "budget_exceeded";
    failure = state.abortReason;
  } else if (state.abortReason === "stalled_repeat") {
    status = "stalled";
    failure = "stalled_repeat";
  } else if (state.abortReason === "thinking_loop") {
    status = "stalled";
    failure = "thinking_loop";
  } else if (providerError) {
    status = "error";
    failure = classifyError(providerError);
  } else {
    status = "no_submit";
    failure = "contract_no_submit";
  }

  return {
    taskId: task.id,
    model: modelName,
    status,
    failure,
    submitted: state.submitted,
    ...(state.scout ? { scout: state.scout } : {}),
    ...(state.explore ? { explore: state.explore } : {}),
    ...(state.authored !== undefined ? { authored: state.authored } : {}),
    ...(state.lastRejection ? { lastRejection: state.lastRejection } : {}),
    changedFiles,
    scopeViolations: violations,
    metrics: {
      turns: state.turn,
      toolCalls: state.toolCalls,
      toolErrors: state.toolErrors,
      guardBlocks: state.guardBlocks,
      tokensIn: stats.tokens.input,
      tokensOut: stats.tokens.output,
      cacheRead: stats.tokens.cacheRead,
      costUsd: stats.cost,
      wallMs: Date.now() - started,
      stopReason: lastAssistant?.stopReason,
      systemPromptChars,
    },
    events: state.events,
    error: providerError,
  };
}

/* ------------------------------------------------------------------ */
/* git helpers                                                         */
/* ------------------------------------------------------------------ */

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Paths (relative, forward slash) modified, added or untracked in the working tree. */
export function gitChanged(cwd: string): string[] {
  let out: string;
  try {
    out = git(cwd, ["status", "--porcelain", "-uall", "-z"]);
  } catch {
    return [];
  }
  const parts = out.split("\0").filter(Boolean);
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    files.push(file);
    if (code[0] === "R" || code[0] === "C") i++; // rename/copy: next token is the original path
  }
  return files.map((f) => f.replace(/\\/g, "/"));
}

function revertFiles(cwd: string, files: string[]): void {
  for (const f of files) {
    try {
      git(cwd, ["ls-files", "--error-unmatch", "--", f]);
      git(cwd, ["checkout", "--", f]); // tracked: restore
    } catch {
      fs.rmSync(path.join(cwd, f), { force: true }); // untracked: delete
    }
  }
}
