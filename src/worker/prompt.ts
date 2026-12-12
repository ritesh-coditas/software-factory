import { uiKitRules } from "../uikit/rules.ts";
import type { WorkerMode, WorkerTask } from "./types.ts";

/** Deliberately tiny. Weak models follow short prompts better; the harness enforces the rules. */
export function buildSystemPrompt(mode: WorkerMode = "code"): string {
  if (mode === "explore") {
    return [
      "You are a read-only code explorer inside an automated software pipeline. No human is available to answer questions.",
      "Your implementation map is handed to a planner that splits the work into coding tasks WITHOUT seeing the code: every file you leave out cannot be edited by the coders.",
      "Use read, grep, find and ls only. You cannot change anything. Use relative paths.",
      "Locate what the request and the acceptance criteria name, read the locked acceptance tests, and follow the code end to end (UI -> data access -> service -> storage, or entry point -> logic) to every place that must change.",
      "Report only what you actually saw. When finished, call submit_result with the map as your final action.",
    ].join("\n");
  }
  if (mode === "scout") {
    return [
      "You are a read-only code scout inside an automated software pipeline. No human is available to answer questions.",
      "Your findings are handed to another model that writes tests or a plan WITHOUT seeing the code, so they must be exact.",
      "Use read, grep, find and ls only. You cannot change anything. Use relative paths.",
      "Search for the names, labels and routes in the request, open the files that match, and note exact paths and line numbers.",
      "Answer every question you are asked with evidence (file:line). When something does not exist, say so in `missing` instead of guessing.",
      "Report only what you actually saw. When finished, call submit_result with your findings as your final action.",
    ].join("\n");
  }
  return [
    "You are a coding worker inside an automated software pipeline. No human is available to answer questions.",
    "Make the smallest correct change that satisfies the task. Read before you edit. Use relative paths.",
    "Verify your change by running the project's tests or checks with bash.",
    "When finished (or if blocked), call submit_result as your final action.",
  ].join("\n");
}

/** The UI-kit rules, appended to every mode's user prompt when the repo has a UI kit. */
function uiSection(task: WorkerTask): string[] {
  if (!task.uiKit) return [];
  const role = task.mode === "explore" ? "explore" : task.mode === "author" ? "author" : "code";
  if (task.mode === "scout") return [];
  return ["# UI kit", ...uiKitRules(task.uiKit, role)];
}

export function buildUserPrompt(task: WorkerTask): string {
  return [buildUserPromptBase(task), ...uiSection(task)].join("\n");
}

function buildUserPromptBase(task: WorkerTask): string {
  if (task.mode === "author") {
    const lines = [task.goal.trim(), "# Rules"];
    if (task.filesWhitelist.length) lines.push(`- You may only create or modify: ${task.filesWhitelist.join(", ")}`);
    else lines.push("- Read-only: read, grep, find, ls. You cannot change anything.");
    lines.push(
      `- You have at most ${task.budget.maxTurns} turns. Do not read the same file twice.`,
      "- End with submit_result. If it answers NOT accepted, fix every listed problem and call submit_result again.",
    );
    if (task.contextPack) lines.push("# Context", task.contextPack.trim());
    return lines.join("\n");
  }
  if (task.mode === "explore") {
    const lines = [`# What to map\n${task.goal.trim()}`];
    lines.push(
      "# Rules",
      "- Read-only: read, grep, find, ls. Locate with grep, then read the lines around each hit.",
      "- Every `edit` and `reuse` path must be a file you opened; give the line numbers that change.",
      "- `create` paths go inside an existing directory, next to a similar file (name it in `like`).",
      "- Include wiring: where new code must be registered (routes, navigation/menus, exports/index files, registries, API/IPC contracts, schemas).",
      `- You have at most ${task.budget.maxTurns} turns. Do not read the same file twice.`,
      "- End with submit_result (summary, criteria, tests, risks, missing).",
    );
    if (task.contextPack) lines.push("# Context", task.contextPack.trim());
    return lines.join("\n");
  }
  if (task.mode === "scout") {
    const lines = [`# What to find out\n${task.goal.trim()}`];
    lines.push(
      "# Rules",
      "- Read-only: read, grep, find, ls. Prefer grep to locate things, then read the lines around each hit.",
      "- Every path in key_files must be a file you opened; give the line numbers you looked at.",
      `- You have at most ${task.budget.maxTurns} turns. Do not read the same file twice.`,
      "- Put one entry in `answers` per question asked (with evidence paths), and list what you could not find in `missing`.",
      "- End with submit_result (summary, key_files, facts, answers, missing).",
    );
    if (task.contextPack) lines.push("# Context", task.contextPack.trim());
    return lines.join("\n");
  }
  const lines = [`# Task\n${task.goal.trim()}`];
  if (task.target) lines.push("# Definition of done", task.target.trim());
  lines.push(
    "# Rules",
    `- You may only modify: ${task.filesWhitelist.join(", ") || "(nothing)"}`,
  );
  if (task.protectedFiles?.length) lines.push(`- Never modify: ${task.protectedFiles.join(", ")}`);
  lines.push(
    "- Work in the current directory. Run the tests before finishing.",
    "- Do not spend many turns exploring: read the files you need, then start editing.",
    "- End with submit_result.",
  );
  if (task.planNote) lines.push("# Plan", task.planNote.trim());
  if (task.contextPack) lines.push("# Context", task.contextPack.trim());
  return lines.join("\n");
}
