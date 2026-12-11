import fs from "node:fs";
import path from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { checkWriteScope } from "./scope.ts";
import {
  ScoutPayloadSchema,
  ExplorePayloadSchema,
  isReadOnlyMode,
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
  tokens: number;
  toolCalls: number;
  toolErrors: number;
  guardBlocks: number;
  submitted?: SubmitPayload;
  /** Scout-mode findings (the scout's submit_result). */
  scout?: ScoutPayload;
  /** Explore-mode implementation map (the explorer's submit_result). */
  explore?: ExplorePayload;
  events: GuardEvent[];
  /** Set when the guard itself aborted the run. */
  abortReason?: FailureReason;
  nudges: number;
  /** A successful edit/write happened at least once. */
  edited: boolean;
  /** The "stop exploring" nudge was sent. */
  exploreNudged: boolean;
}

export function newGuardState(): GuardState {
  return { turn: 0, tokens: 0, toolCalls: 0, toolErrors: 0, guardBlocks: 0, events: [], nudges: 0, edited: false, exploreNudged: false };
}

export const EXPLORE_NUDGE_TEXT =
  "You have spent many turns reading without changing any file. Stop exploring now: make the code change with edit/write " +
  "in your next turn, then run the tests. If the task cannot be done within the allowed files, call submit_result with status 'blocked' and say why.";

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

    /* --- the structured-result contract ------------------------------- */
    if (task.mode === "scout") pi.registerTool(scoutSubmitTool(state, log));
    else if (task.mode === "explore") pi.registerTool(exploreSubmitTool(state, log));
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

      // A scout is read-only: nothing may change, whatever the tool list says.
      if (isReadOnlyMode(task.mode) && (name === "edit" || name === "write" || name === "bash")) {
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
      return changed ? { content } : undefined;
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
      state.tokens += (u?.input ?? 0) + (u?.output ?? 0);
      // A provider error (429, 5xx, timeout) produced no work: it must not eat the turn budget. pi's own retry
      // settings bound how many of these happen in a row.
      if (msg?.stopReason === "error") {
        log("provider_error_turn", (msg.errorMessage ?? "").slice(0, 120));
        return undefined;
      }
      state.turn++;
      if (state.submitted || state.scout || state.explore || isReadOnlyMode(task.mode)) {
        // A read-only session never edits: only the plain budgets apply (no "start editing" nudge or explore abort).
        if (state.turn >= task.budget.maxTurns) {
          log("abort_budget", `turns ${state.turn}`);
          state.abortReason = "budget_turns";
          ctx.abort();
        } else if (state.tokens >= task.budget.maxTokens) {
          log("abort_budget", `tokens ${state.tokens}`);
          state.abortReason = "budget_tokens";
          ctx.abort();
        }
        return undefined;
      }
      const nudgeAt = task.exploreNudgeAt ?? 0;
      const share = task.exploreTokens;
      const explored = share && !state.edited ? state.tokens / task.budget.maxTokens : 0;
      if (share && share.abortShare > 0 && !state.edited && explored >= share.abortShare) {
        log("abort_explore", `tokens ${state.tokens} without an edit`);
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
      } else if (state.tokens >= task.budget.maxTokens) {
        log("abort_budget", `tokens ${state.tokens}`);
        state.abortReason = "budget_tokens";
        ctx.abort();
      }
      return undefined;
    });

    /* --- the contract: may not finish without submit_result ---------- */
    pi.on("agent_before_settle", async (event) => {
      // Only push back on a clean stop. After a provider error or abort, another request just burns tokens.
      if (event.outcome !== "completed") return undefined;
      if (state.submitted || state.scout || state.explore || state.abortReason) return undefined;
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
