import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { checkWriteScope } from "./scope.ts";
import { outlineTool } from "./outline.ts";
import { sunsetTool } from "../uikit/tool.ts";
import {
  ScoutPayloadSchema,
  ExplorePayloadSchema,
  isReadOnlyTask,
  SubmitPayloadSchema,
  type FailureReason,
  type GuardEvent,
  type GuardEventKind,
  type ScoutPayload,
  type ExplorePayload,
  type SubmitPayload,
  type WorkerTask,
} from "./types.ts";

/* ------------------------------------------------------------------ */
/* Options + shared state                                              */
/* ------------------------------------------------------------------ */

export interface GuardOptions {
  /** Max chars of a single text tool result before head/tail truncation. */
  maxResultChars: number;
  /** When total transcript chars exceed this, elide older tool results. */
  elideAfterChars: number;
  /** How many most-recent tool results are always kept intact. */
  keepRecentToolResults: number;
  /** Identical tool call (since last successful edit/write) blocked at this count. */
  repeatBlockAt: number;
  /** ...and the run is aborted as stalled at this count. */
  repeatAbortAt: number;
  /** How many times to push back when the agent stops without submit_result. */
  maxNudges: number;
}

export const DEFAULT_GUARD_OPTIONS: GuardOptions = {
  maxResultChars: 8000,
  elideAfterChars: 48_000,
  keepRecentToolResults: 6,
  repeatBlockAt: 3,
  repeatAbortAt: 6,
  maxNudges: 2,
};

/** Mutable state the runner reads after the session ends. */
export interface GuardState {
  turn: number;
  /** Billed tokens: every turn's whole input plus output (the context is re-sent each turn). Reported, not budgeted. */
  tokens: number;
  /**
   * NEW tokens: output plus the growth of the input over the previous turn (what the agent actually read or wrote).
   * Budgets and the exploration share use this. Counting the re-sent context made a 24k-char context pack eat the
   * 400k budget in ~10 turns (run 1: rounds aborted on the token budget while still reading).
   */
  fresh: number;
  /** Input size of the previous turn (to compute `fresh`). */
  lastInput: number;
  /** Consecutive turns cut off at the output cap without a tool call (thinking without acting). */
  thinkTurns?: number;
  toolCalls: number;
  toolErrors: number;
  guardBlocks: number;
  submitted?: SubmitPayload;
  /** Scout-mode findings (the scout's submit_result). */
  scout?: ScoutPayload;
  /** Explore-mode implementation map (the explorer's submit_result). */
  explore?: ExplorePayload;
  /** Author-mode payload accepted by the task's check. */
  authored?: unknown;
  /** Author mode: problems of the last rejected submit. */
  lastRejection?: string[];
  events: GuardEvent[];
  /** Set when the guard itself aborted the run. */
  abortReason?: FailureReason;
  nudges: number;
  /** A successful edit/write happened at least once. */
  edited: boolean;
  /** The "stop exploring" nudge was sent. */
  exploreNudged: boolean;
  /** Read-only session: the "turns are running out, submit soon" warning was sent. */
  submitWarned: boolean;
  /** Read-only session: the last turns are reserved for submit_result; every other tool is blocked. */
  submitOnly: boolean;
}

/** Account one turn's usage: billed tokens (`tokens`) and new tokens (`fresh`, what the budgets use). */
export function addTurnUsage(state: Pick<GuardState, "tokens" | "fresh" | "lastInput">, u: { input?: number; output?: number } | undefined): void {
  const input = u?.input ?? 0;
  const output = u?.output ?? 0;
  state.tokens += input + output;
  state.fresh += Math.max(0, input - state.lastInput) + output;
  if (input > 0) state.lastInput = input;
}

/** The session delivered its contract result (any mode). */
export const hasResult = (s: Pick<GuardState, "submitted" | "scout" | "explore" | "authored">): boolean => !!(s.submitted || s.scout || s.explore || s.authored !== undefined);

export function newGuardState(): GuardState {
  return { turn: 0, tokens: 0, fresh: 0, lastInput: 0, toolCalls: 0, toolErrors: 0, guardBlocks: 0, events: [], nudges: 0, edited: false, exploreNudged: false, submitWarned: false, submitOnly: false };
}

export const EXPLORE_NUDGE_TEXT =
  "You have spent many turns reading without changing any file. Stop exploring now: make the code change with edit/write " +
  "in your next turn, then run the tests. If the task cannot be done within the allowed files, call submit_result with status 'blocked' and say why.";

/**
 * Read-only sessions (scout, explore) that hit the turn cap end with nothing: live runs showed scouts that had found the
 * answer by turn 3 re-verifying it with ever narrower greps until the cap, then losing everything. They are warned
 * `SUBMIT_WARN_TURNS_LEFT` turns before the cap, and the last `SUBMIT_ONLY_TURNS` turns allow submit_result only (two
 * turns, so an invalid payload can still be fixed).
 */
export const SUBMIT_WARN_TURNS_LEFT = 4;
export const SUBMIT_ONLY_TURNS = 2;

export const submitWarnText = (turnsLeft: number): string =>
  `You have ${turnsLeft} turns left. When they run out this session is stopped and everything you found is lost. ` +
  "Stop searching and re-checking: call submit_result in your next turn with what you have verified so far (exact paths and lines). " +
  "Put anything you could not confirm in `missing`. A partial result is far better than none.";

export const SUBMIT_NOW_TEXT =
  "Your exploration budget is used up. Call submit_result NOW with what you found (exact paths and lines; anything unconfirmed goes in `missing`). " +
  "Every other tool is disabled from here on.";

export const THINK_LOOP_TEXT =
  "Your last turn used its whole output on thinking and did nothing. Stop deliberating. Make ONE small concrete move now: " +
  "write or edit a file, run a command, or call submit_result (if something cannot be done, say so in submit_result). Keep your reasoning short.";

/** Two turns in a row that hit the output cap without a tool call end the session. */
export const THINK_LOOP_ABORT_AT = 2;

export const AUTHOR_WRITE_NUDGE_TEXT =
  "You have spent many turns reading and have not written a file yet. Stop reading: write your file(s) with the write tool in your next turn " +
  "(use what you already know; the facts and code excerpts in the task are verified), then run them and fix what fails.";

export function writerWarnText(left: number, edited: boolean): string {
  return edited
    ? `Only ${left} turns left. Run your files once more, fix what fails, and call submit_result with the paths before the turns run out.`
    : `Only ${left} turns left and you have written NOTHING yet. Write your file(s) NOW with the write tool, then call submit_result with the paths.`;
}

/** Turn after which the warning goes out, and turn after which only submit_result is allowed (undefined = never). */
export function submitDeadlines(maxTurns: number): { warnAfter?: number; submitOnlyAfter?: number } {
  const submitOnlyAfter = maxTurns - SUBMIT_ONLY_TURNS;
  const warnAfter = maxTurns - SUBMIT_WARN_TURNS_LEFT;
  return {
    ...(warnAfter >= 1 && warnAfter < submitOnlyAfter ? { warnAfter } : {}),
    ...(submitOnlyAfter >= 1 ? { submitOnlyAfter } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Pure helpers (unit-tested without a model)                          */
/* ------------------------------------------------------------------ */

/** Keep head and tail of long text, elide the middle. Returns the same string if short enough. */
export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  const elided = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n[... ${elided} chars elided by factory-guard; narrow your command (grep/head/tail) if you need the middle ...]\n${text.slice(text.length - tail)}`,
    truncated: true,
  };
}

interface TextBlock {
  type: "text";
  text: string;
}
interface MsgLike {
  role: string;
  content?: unknown;
  toolName?: string;
  [k: string]: unknown;
}

function textLen(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content as Array<Record<string, unknown>>) {
    if (b?.type === "text" && typeof b.text === "string") n += b.text.length;
    else if (b?.type === "toolCall") n += JSON.stringify(b.arguments ?? {}).length;
  }
  return n;
}

export function transcriptChars(messages: readonly MsgLike[]): number {
  return messages.reduce((n, m) => n + textLen(m.content), 0);
}

/**
 * Replace the content of older tool results with a short stub, keeping the `keepRecent` newest intact.
 * Only runs when the transcript is large. Pure: returns a new array, input untouched.
 * This is the harness-level fix that moved a Qwen model from 43 to 72 solved tasks in published work.
 */
export function elideOldToolResults<T extends MsgLike>(
  messages: readonly T[],
  opts: { elideAfterChars: number; keepRecent: number; minStubChars?: number },
): { messages: T[]; elided: number } {
  if (transcriptChars(messages) <= opts.elideAfterChars) return { messages: [...messages], elided: 0 };
  const minStub = opts.minStubChars ?? 400;
  const toolIdx: number[] = [];
  messages.forEach((m, i) => {
    if (m.role === "toolResult") toolIdx.push(i);
  });
  const protectedFrom = toolIdx.length - opts.keepRecent;
  const eligible = new Set(toolIdx.slice(0, Math.max(0, protectedFrom)));
  let elided = 0;
  const out = messages.map((m, i) => {
    if (!eligible.has(i)) return m;
    const len = textLen(m.content);
    if (len < minStub) return m;
    elided++;
    const stub: TextBlock = {
      type: "text",
      text: `[older ${m.toolName ?? "tool"} output elided by factory-guard (${len} chars). Re-run the tool if you need it again.]`,
    };
    return { ...m, content: [stub] } as T;
  });
  return { messages: out, elided };
}

/** Bash commands never allowed for a worker. Returns the matched rule name or null. */
const BASH_DENY: Array<[string, RegExp]> = [
  ["git push/remote/credentials", /\bgit\s+(push|remote|credential|config\s+--global)\b/i],
  ["recursive rm of root/home/parent", /\brm\s+(-[a-z]*\s+)*-[a-z]*[rf][a-z]*\s+(\/|~|\$HOME|\.\.|\*)(\s|$)/i],
  ["network exfil tools", /\b(ssh|scp|sftp|nc|ncat|telnet|ftp)\b/i],
  ["pipe download to shell", /\b(curl|wget|iwr|Invoke-WebRequest)\b[^|]*\|\s*(ba|z|k)?sh\b/i],
  ["privilege escalation", /\b(sudo|su\s+-|runas)\b/i],
  ["package install/remove (dependencies are shared with the client checkout)", /\b(npm|pnpm|yarn|bun)\s+(i|install|ci|add|remove|rm|uninstall|update|upgrade|link)\b/i],
  ["package publish/login", /\b(npm|pnpm|yarn)\s+(publish|login|adduser|token)\b/i],
  ["disk/system destructive", /\b(mkfs|dd\s+if=|shutdown|reboot|format\s+[a-z]:)\b|:\(\)\s*\{/i],
  ["env/secret dump", /\b(printenv)\b|(^|[;&|]\s*)env\s*($|[;&|])/i],
];

export function checkBash(command: string): string | null {
  for (const [name, re] of BASH_DENY) if (re.test(command)) return name;
  return null;
}

/** Tracks identical consecutive-or-not tool calls since the last successful mutation. */
export class RepeatTracker {
  private counts = new Map<string, number>();
  hit(name: string, input: unknown): number {
    const sig = `${name}:${stableStringify(input)}`;
    const n = (this.counts.get(sig) ?? 0) + 1;
    this.counts.set(sig, n);
    return n;
  }
  reset(): void {
    this.counts.clear();
  }
}

export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "undefined";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(",")}}`;
}

/** Remove secrets from an environment before it reaches an agent shell. */
/**
 * Put the worktree's own virtualenv (`<cwd>/.venv`, created by uv/poetry/pipenv/venv at environment setup) first on PATH,
 * so `python`, `pytest`, `ruff` ... resolve to the worktree's install instead of the host's. No-op without a `.venv`.
 */
export function withVenvPath(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const bin = path.join(cwd, ".venv", process.platform === "win32" ? "Scripts" : "bin");
  if (!fs.existsSync(bin)) return env;
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  return { ...env, [key]: `${bin}${path.delimiter}${env[key] ?? ""}`, VIRTUAL_ENV: path.join(cwd, ".venv") };
}

export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const secretName = /(KEY|TOKEN|SECRET|PASSW(OR)?D|CREDENTIAL|AUTH|COOKIE|SESSION)/i;
  const exact = /^(NVIDIA_|OPENROUTER_|OPENAI_|ANTHROPIC_|TOGETHER_|FIREWORKS_|GITHUB_|GH_|GITLAB_|JIRA_|AWS_|AZURE_|GOOGLE_|NPM_|CLOUDFLARE_|CF_)/i;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (secretName.test(k) || exact.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* The pi extension                                                    */
/* ------------------------------------------------------------------ */

export function createFactoryGuard(
  task: WorkerTask,
  state: GuardState,
  userOpts: Partial<GuardOptions> = {},
): ExtensionFactory {
  const opts: GuardOptions = { ...DEFAULT_GUARD_OPTIONS, ...userOpts };
  const protectedGlobs = task.protectedFiles ?? [];

  const log = (kind: GuardEventKind, detail?: string) => state.events.push({ kind, turn: state.turn, detail });

  return (pi) => {
    const repeats = new RepeatTracker();
    const blockedIds = new Set<string>();

    /* --- read helpers ----------------------------------------------- */
    pi.registerTool(outlineTool(task.cwd));
    if (task.uiKit) pi.registerTool(sunsetTool(task.cwd, task.uiKit.package));

    /* --- the structured-result contract ------------------------------- */
    if (task.mode === "scout") pi.registerTool(scoutSubmitTool(state, log));
    else if (task.mode === "explore") pi.registerTool(exploreSubmitTool(state, log));
    else if (task.mode === "author" && task.submit) pi.registerTool(authorSubmitTool(task, state, log));
    else
      pi.registerTool(
        defineTool({
          name: "submit_result",
          label: "Submit result",
          description:
            "Finish the task. Call this exactly once as your LAST action, after you have verified your change. " +
            "Use status 'blocked' if you cannot complete the task and explain why in summary.",
          promptSnippet: "Finish the task with a structured result (required last action)",
          promptGuidelines: [
            "Always end by calling submit_result. A run without submit_result counts as failed.",
          ],
          parameters: Type.Object({
            status: StringEnum(["done", "blocked"] as const),
            summary: Type.String({ description: "What you did / why you are blocked (1-3 sentences)" }),
            files_changed: Type.Array(Type.String(), { description: "Relative paths of files you modified" }),
            notes: Type.Optional(Type.String()),
          }),
          async execute(_id, params) {
            const parsed = SubmitPayloadSchema.safeParse(params);
            if (!parsed.success) {
              log("submit_invalid", parsed.error.issues.map((i) => i.message).join("; "));
              return {
                content: [{ type: "text", text: `Invalid submit_result: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}. Fix and call submit_result again.` }],
                details: {},
              };
            }
            state.submitted = parsed.data;
            log("submit_ok");
            return { content: [{ type: "text", text: "Result recorded." }], details: {}, terminate: true };
          },
        }),
      );

    /* --- block / rewrite tool calls ----------------------------------- */
    pi.on("tool_call", async (event, ctx) => {
      const name = event.toolName;
      const input = event.input as Record<string, unknown>;
      // Remember guard denials so tool_execution_end doesn't count them as the model's tool-calling errors.
      const block = (reason: string, terminate = false) => {
        blockedIds.add(event.toolCallId);
        return terminate ? { block: true as const, reason, terminate: true as const } : { block: true as const, reason };
      };

      // The last turns of a read-only session are reserved for submit_result.
      if (state.submitOnly && name !== "submit_result") {
        state.guardBlocks++;
        log("block_submit_only", name);
        return block(`"${name}" is disabled: your exploration budget is used up. Call submit_result now with what you found; put anything unconfirmed in \`missing\`.`);
      }

      // A scout is read-only: nothing may change, whatever the tool list says.
      if (isReadOnlyTask(task) && (name === "edit" || name === "write" || name === "bash")) {
        state.guardBlocks++;
        log("block_scope", `${name} (scout is read-only)`);
        return block(`"${name}" is not available: you are a read-only scout. Use read, grep, find and ls, then call submit_result with your findings.`);
      }

      if (name === "edit" || name === "write") {
        const target = String(input.path ?? "");
        const v = checkWriteScope(task.cwd, target, task.filesWhitelist, protectedGlobs);
        if (!v.ok) {
          state.guardBlocks++;
          if (v.kind === "outside_cwd") {
            log("block_outside_cwd", target);
            return block(`Path "${target}" is outside the task directory. Use paths relative to the project root.`);
          }
          if (v.kind === "protected") {
            log("block_protected", v.rel);
            return block(`"${v.rel}" is protected and cannot be modified. Make your change elsewhere or call submit_result with status 'blocked'.`);
          }
          log("block_scope", v.rel);
          return block(
            `"${v.rel}" is not in this task's allowed files. Allowed: ${task.filesWhitelist.join(", ")}. If the task truly needs another file, call submit_result with status 'blocked' and say which file.`,
          );
        }
      }

      if (name === "bash") {
        const rule = checkBash(String(input.command ?? ""));
        if (rule) {
          state.guardBlocks++;
          log("block_bash", rule);
          return block(`Command blocked by factory policy (${rule}). Use read/grep/edit tools or run project scripts only.`);
        }
      }

      // repeated identical call => block, then abort
      const n = repeats.hit(name, input);
      if (n >= opts.repeatAbortAt) {
        log("abort_stall", `${name} x${n}`);
        state.abortReason = "stalled_repeat";
        ctx.abort();
        return block("Stalled: identical call repeated too many times. Aborting.", true);
      }
      if (n >= opts.repeatBlockAt) {
        state.guardBlocks++;
        log("block_repeat", `${name} x${n}`);
        return block(
          `You already made this exact ${name} call ${n - 1} times with no change in between. Do something different: re-read the error, change your approach, or call submit_result with status 'blocked'.`,
        );
      }
      return undefined;
    });

    /* --- count EVERY finalized call (invalid-args calls skip tool_call/tool_result) */
    pi.on("tool_execution_end", async (event) => {
      state.toolCalls++;
      const deniedByGuard = blockedIds.delete(event.toolCallId);
      // A non-zero bash exit (e.g. a failing test) is normal dev-loop signal, not a tool-calling failure.
      if (event.isError && !deniedByGuard && event.toolName !== "bash") state.toolErrors++;
    });

    /* --- shrink results, count errors, reset repeat window on mutation  */
    pi.on("tool_result", async (event) => {
      if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
        repeats.reset();
        state.edited = true;
      }

      let changed = false;
      const extra: Array<{ type: "text"; text: string }> = [];
      if ((event.toolName === "edit" || event.toolName === "write") && !event.isError && task.editCheckCmd) {
        const rel = String((event.input as { path?: unknown })?.path ?? "");
        const diag = await editDiagnostics(task, rel);
        if (diag) {
          extra.push({ type: "text", text: diag.text });
          changed = true;
          log("edit_diagnostics", `${rel}: ${diag.count} error line(s)`);
        }
      }
      const content = (event.content ?? []).map((b) => {
        if (b.type !== "text") return b;
        const t = truncateText(b.text, opts.maxResultChars);
        if (t.truncated) {
          changed = true;
          log("truncate_result", `${event.toolName} ${b.text.length}->${t.text.length}`);
          return { ...b, text: t.text };
        }
        return b;
      });
      return changed ? { content: [...content, ...extra] } : undefined;
    });

    /* --- shrink OLD tool results before each model call -------------- */
    pi.on("context", async (event) => {
      const r = elideOldToolResults(event.messages as unknown as MsgLike[], {
        elideAfterChars: opts.elideAfterChars,
        keepRecent: opts.keepRecentToolResults,
      });
      if (r.elided === 0) return undefined;
      log("elide_old_results", `${r.elided} results`);
      return { messages: r.messages as unknown as typeof event.messages };
    });

    /* --- budgets ------------------------------------------------------ */
    pi.on("turn_end", async (event, ctx) => {
      const msg = event.message as { usage?: { input?: number; output?: number }; stopReason?: string; errorMessage?: string } | undefined;
      const u = msg?.usage;
      addTurnUsage(state, u);
      // A provider error (429, 5xx, timeout) produced no work: it must not eat the turn budget. pi's own retry
      // settings bound how many of these happen in a row.
      if (msg?.stopReason === "error") {
        log("provider_error_turn", (msg.errorMessage ?? "").slice(0, 120));
        return undefined;
      }
      state.turn++;
      // Thinking without acting (run 5: two 8192-token turns of pure reasoning, ~3.5 min each, then a timeout).
      const content = (msg as { content?: Array<{ type?: string }> } | undefined)?.content ?? [];
      const acted = content.some((b) => b.type === "toolCall");
      if (msg?.stopReason === "length" && !acted) state.thinkTurns = (state.thinkTurns ?? 0) + 1;
      else if (acted) state.thinkTurns = 0;
      if (hasResult(state) || isReadOnlyTask(task) || task.mode === "author") {
        // A read-only or authoring session: no "start editing" nudge or explore abort. It is told to submit before the cap.
        // A WRITING author (test author) must never lose write/edit/bash to the submit-only phase: it writes its files
        // last (run 5 R5-1: "submit only" blocked `write` at turn 37 of a session that had written nothing yet). It gets a
        // "stop reading, write now" nudge instead, and a warning before the cap.
        const writer = task.mode === "author" && !isReadOnlyTask(task);
        if (writer && !hasResult(state) && !state.edited && !state.exploreNudged && (task.exploreNudgeAt ?? 0) > 0 && state.turn >= task.exploreNudgeAt!) {
          state.exploreNudged = true;
          log("nudge_explore", `turn ${state.turn}: write now`);
          pi.sendMessage({ customType: "factory-write-nudge", content: AUTHOR_WRITE_NUDGE_TEXT, display: false }, { deliverAs: "steer" });
        }
        if ((isReadOnlyTask(task) || task.mode === "author") && !hasResult(state) && state.turn < task.budget.maxTurns) {
          const { warnAfter, submitOnlyAfter } = submitDeadlines(task.budget.maxTurns);
          if (writer) {
            if (warnAfter !== undefined && state.turn >= warnAfter && !state.submitWarned) {
              state.submitWarned = true;
              const left = task.budget.maxTurns - state.turn;
              log("nudge_submit", `turn ${state.turn}: ${left} turns left (writer)`);
              pi.sendMessage({ customType: "factory-submit-warning", content: writerWarnText(left, state.edited), display: false }, { deliverAs: "steer" });
            }
          } else if (submitOnlyAfter !== undefined && state.turn >= submitOnlyAfter && !state.submitOnly) {
            state.submitOnly = true;
            log("nudge_submit", `turn ${state.turn}: submit_result only`);
            pi.sendMessage({ customType: "factory-submit-now", content: SUBMIT_NOW_TEXT, display: false }, { deliverAs: "steer" });
          } else if (warnAfter !== undefined && state.turn >= warnAfter && !state.submitWarned && !state.submitOnly) {
            state.submitWarned = true;
            const left = task.budget.maxTurns - state.turn;
            log("nudge_submit", `turn ${state.turn}: ${left} turns left`);
            pi.sendMessage({ customType: "factory-submit-warning", content: submitWarnText(left), display: false }, { deliverAs: "steer" });
          }
        }
        if (state.turn >= task.budget.maxTurns) {
          log("abort_budget", `turns ${state.turn}`);
          state.abortReason = "budget_turns";
          ctx.abort();
        } else if (state.fresh >= task.budget.maxTokens) {
          log("abort_budget", `tokens ${state.fresh} new (${state.tokens} billed)`);
          state.abortReason = "budget_tokens";
          ctx.abort();
        }
        return undefined;
      }
      const nudgeAt = task.exploreNudgeAt ?? 0;
      const share = task.exploreTokens;
      const explored = share && !state.edited ? state.fresh / task.budget.maxTokens : 0;
      if (share && share.abortShare > 0 && !state.edited && explored >= share.abortShare) {
        log("abort_explore", `tokens ${state.fresh} new without an edit`);
        state.abortReason = "explore_exhausted";
        ctx.abort();
        return undefined;
      }
      if (!state.edited && !state.exploreNudged && ((nudgeAt > 0 && state.turn >= nudgeAt) || (share && share.nudgeShare > 0 && explored >= share.nudgeShare))) {
        state.exploreNudged = true;
        log("nudge_explore", `turn ${state.turn}`);
        pi.sendMessage({ customType: "factory-explore-nudge", content: EXPLORE_NUDGE_TEXT, display: false }, { deliverAs: "steer" });
      }
      if (state.turn >= task.budget.maxTurns) {
        log("abort_budget", `turns ${state.turn}`);
        state.abortReason = "budget_turns";
        ctx.abort();
      } else if (state.fresh >= task.budget.maxTokens) {
        log("abort_budget", `tokens ${state.fresh} new (${state.tokens} billed)`);
        state.abortReason = "budget_tokens";
        ctx.abort();
      }
      return undefined;
    });

    /* --- the contract: may not finish without submit_result ---------- */
    pi.on("agent_before_settle", async (event) => {
      // Only push back on a clean stop. After a provider error or abort, another request just burns tokens.
      if (event.outcome !== "completed") return undefined;
      if (hasResult(state) || state.abortReason) return undefined;
      if ((state.thinkTurns ?? 0) >= THINK_LOOP_ABORT_AT) {
        log("abort_think", `${state.thinkTurns} turns of thinking without acting`);
        state.abortReason = "thinking_loop";
        return undefined;
      }
      if ((state.thinkTurns ?? 0) > 0) {
        log("nudge_think", `turn ${state.turn}`);
        return {
          entries: [...event.entries, { type: "custom_message" as const, customType: "factory-think-loop", content: THINK_LOOP_TEXT, display: false }],
          continue: true,
        };
      }
      if (state.nudges >= opts.maxNudges) return undefined;
      state.nudges++;
      log("nudge_no_submit", `nudge ${state.nudges}`);
      return {
        entries: [
          ...event.entries,
          {
            type: "custom_message" as const,
            customType: "factory-contract",
            content:
              "You stopped without calling submit_result. If the task is complete and verified, call submit_result with status 'done'. " +
              "If you are stuck, call it with status 'blocked'. Otherwise keep working with tools.",
            display: false,
          },
        ],
        continue: true,
      };
    });
  };
}

/** submit_result for explore mode: the implementation map (per criterion: edit / create / reuse). */
function exploreSubmitTool(state: GuardState, log: (kind: GuardEventKind, detail?: string) => void) {
  const fileRef = Type.Object({
    path: Type.String({ description: "Repo-relative path you opened" }),
    lines: Type.Optional(Type.String({ description: 'Line or range that changes, e.g. "40" or "38-52"' })),
    why: Type.String({ description: "What must change there and why" }),
  });
  return defineTool({
    name: "submit_result",
    label: "Submit implementation map",
    description:
      "Finish the exploration. Call this exactly once as your LAST action with the implementation map: for every acceptance " +
      "criterion, the existing files to edit, the new files to create and the existing code to reuse.",
    promptSnippet: "Finish with the verified implementation map (required last action)",
    promptGuidelines: [
      "Always end by calling submit_result. Only list existing paths you actually opened; never guess a file name.",
      "Include every file that must change for a criterion to pass, including where new code must be registered or wired in.",
    ],
    parameters: Type.Object({
      summary: Type.String({ description: "How the change fits this codebase (4-10 sentences)" }),
      criteria: Type.Array(
        Type.Object({
          id: Type.String({ description: 'Acceptance criterion id, e.g. "AC-1"' }),
          approach: Type.String({ description: "How the change satisfies this criterion (1-3 sentences)" }),
          edit: Type.Array(fileRef, { description: "Existing files that must change (with lines)" }),
          create: Type.Array(
            Type.Object({
              path: Type.String({ description: "New file, inside an existing directory" }),
              why: Type.String({ description: "What it holds" }),
              like: Type.Optional(Type.String({ description: "Existing sibling file to follow (naming, structure)" })),
            }),
            { description: "New files to create (empty when none)" },
          ),
          reuse: Type.Array(
            Type.Object({
              path: Type.String({ description: "Existing file" }),
              symbol: Type.Optional(Type.String({ description: "Function / component / class to call" })),
              why: Type.String({ description: "What it already does" }),
            }),
            { description: "Existing code the change should call instead of writing new code" },
          ),
        }),
        { description: "One entry per acceptance criterion" },
      ),
      tests: Type.Array(Type.Object({ path: Type.String({ description: "Locked acceptance test file" }), uses: Type.Array(Type.String(), { description: "Source files it imports or reads" }) }), {
        description: "For each locked acceptance test: the source files it imports or reads",
      }),
      risks: Type.Array(Type.String(), { description: "What could break (callers, shared components, other screens)" }),
      missing: Type.Array(Type.String(), { description: "Things you searched for and did NOT find (what and where you looked)" }),
    }),
    async execute(_id, params) {
      const parsed = ExplorePayloadSchema.safeParse(params);
      if (!parsed.success) {
        log("submit_invalid", parsed.error.issues.map((i) => i.message).join("; "));
        return {
          content: [{ type: "text", text: `Invalid submit_result: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}. Fix and call submit_result again.` }],
          details: {},
        };
      }
      state.explore = parsed.data;
      log("submit_ok");
      return { content: [{ type: "text", text: "Implementation map recorded." }], details: {}, terminate: true };
    },
  });
}

/** submit_result for scout mode: structured findings instead of a change report. */
function scoutSubmitTool(state: GuardState, log: (kind: GuardEventKind, detail?: string) => void) {
  return defineTool({
    name: "submit_result",
    label: "Submit findings",
    description:
      "Finish the exploration. Call this exactly once as your LAST action with what you found. " +
      "key_files: the files that matter, each with the line(s) you looked at and why. facts: short verified statements about the code.",
    promptSnippet: "Finish with your verified findings (required last action)",
    promptGuidelines: [
      "Always end by calling submit_result. Only report paths and lines you actually opened; never guess a file name.",
    ],
    parameters: Type.Object({
      summary: Type.String({ description: "What the request touches in this codebase (3-8 sentences)" }),
      key_files: Type.Array(
        Type.Object({
          path: Type.String({ description: "Repo-relative path you opened" }),
          lines: Type.Optional(Type.String({ description: 'Line or range, e.g. "218" or "210-230"' })),
          why: Type.String({ description: "What is there and why it matters" }),
        }),
        { description: "At most 20 files, most important first" },
      ),
      facts: Type.Array(Type.String(), { description: "Short verified facts, e.g. 'the <label> button is <file>:<line> and links to <route>'" }),
      answers: Type.Optional(
        Type.Array(
          Type.Object({
            question: Type.String({ description: "A question from 'What to find out' (or implied by the request)" }),
            answer: Type.String({ description: "The answer, stated plainly (yes/no + where/what)" }),
            evidence: Type.Array(Type.String(), { description: 'Files you opened that prove it, as "path" or "path:line"' }),
          }),
          { description: "One entry per question you were asked; at most 10" },
        ),
      ),
      missing: Type.Optional(Type.Array(Type.String(), { description: "Things you searched for and did NOT find (name what and where you looked)" })),
    }),
    async execute(_id, params) {
      const parsed = ScoutPayloadSchema.safeParse(params);
      if (!parsed.success) {
        log("submit_invalid", parsed.error.issues.map((i) => i.message).join("; "));
        return {
          content: [{ type: "text", text: `Invalid submit_result: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}. Fix and call submit_result again.` }],
          details: {},
        };
      }
      state.scout = parsed.data;
      log("submit_ok");
      return { content: [{ type: "text", text: "Findings recorded." }], details: {}, terminate: true };
    },
  });
}

/** submit_result for author mode: the task's own contract, verified by the task's check before the session may end. */
function authorSubmitTool(task: WorkerTask, state: GuardState, log: (kind: GuardEventKind, detail?: string) => void) {
  const sub = task.submit!;
  return defineTool({
    name: "submit_result",
    label: sub.label,
    description: sub.description,
    promptSnippet: `${sub.label} (required last action)`,
    promptGuidelines: sub.guidelines ?? ["Always end by calling submit_result."],
    parameters: sub.parameters as ReturnType<typeof Type.Object>,
    async execute(_id, params) {
      let problems: string[];
      try {
        problems = await sub.check(params);
      } catch (e) {
        problems = [`the check crashed: ${(e as Error).message}`];
      }
      if (problems.length > 0) {
        state.lastRejection = problems;
        log("submit_rejected", problems.join("; ").slice(0, 300));
        return {
          content: [{ type: "text", text: `NOT accepted yet. Fix every problem below (look at the code/files again), then call submit_result again:\n- ${problems.join("\n- ")}` }],
          details: {},
        };
      }
      state.authored = params;
      state.lastRejection = undefined;
      log("submit_ok");
      return { content: [{ type: "text", text: "Accepted." }], details: {}, terminate: true };
    },
  });
}

export const EDIT_CHECK_MAX_LINES = 20;
const EDIT_CHECK_TIMEOUT_MS = 60_000;

/**
 * Run a shell command WITHOUT blocking the event loop. Run 5: a synchronous eslint (type-aware, up to ~60 s) after
 * each edit starved the orchestrator's lease heartbeat (a setInterval), the 120 s lease expired and the run stopped
 * with "lease lost" right after implementing.
 */
function runAsync(cmd: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; out: string; failed: boolean }> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (r: { code: number | null; out: string; failed: boolean }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, { cwd, shell: true, env, windowsHide: true });
    } catch {
      resolve({ code: null, out: "", failed: true });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, out, failed: true });
    }, timeoutMs);
    child.stdout?.on("data", (d) => (out += String(d)));
    child.stderr?.on("data", (d) => (out += String(d)));
    child.on("error", () => finish({ code: null, out, failed: true }));
    child.on("close", (code) => finish({ code, out, failed: false }));
  });
}

/** Run the task's per-file check on a JS/TS file just edited; the error lines (at most 20), or undefined when clean. */
export async function editDiagnostics(task: Pick<WorkerTask, "cwd" | "editCheckCmd">, rel: string): Promise<{ text: string; count: number } | undefined> {
  if (!task.editCheckCmd || !/\.(?:m|c)?[jt]sx?$/.test(rel)) return undefined;
  const abs = path.resolve(task.cwd, rel);
  if (!abs.startsWith(path.resolve(task.cwd)) || !fs.existsSync(abs)) return undefined;
  const file = path.relative(task.cwd, abs).replace(/\\/g, "/");
  const cmd = task.editCheckCmd.replace("{files}", `"${file}"`);
  const r = await runAsync(cmd, task.cwd, withVenvPath(scrubEnv(process.env), task.cwd), EDIT_CHECK_TIMEOUT_MS);
  if (r.code === 0 || r.failed) return undefined;
  const out = r.out.replace(/\u001b\[[0-9;]*m/g, "");
  // eslint stylish rows ("  12:5  error  message  rule") and tsc-style "file(12,5): error TS..." lines.
  const rows = out.split(/\r?\n/).filter((l) => /^\s+\d+:\d+\s+error\s/.test(l) || /\berror TS\d+/.test(l)).map((l) => l.trim());
  if (rows.length === 0) return undefined;
  const shown = rows.slice(0, EDIT_CHECK_MAX_LINES);
  return {
    count: rows.length,
    text: `[factory check] \`${cmd}\` reports ${rows.length} error(s) in ${file} - fix them now:\n${shown.join("\n")}${rows.length > shown.length ? `\n... ${rows.length - shown.length} more` : ""}`,
  };
}
