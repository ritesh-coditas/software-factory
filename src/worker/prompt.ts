import type { WorkerMode, WorkerTask } from "./types.ts";

/** Deliberately tiny. Weak models follow short prompts better; the harness enforces the rules. */
export function buildSystemPrompt(mode: WorkerMode = "code"): string {
  if (mode === "scout") {
    return [
      "You are a read-only code scout inside an automated software pipeline. No human is available to answer questions.",
      "Your findings are handed to another model that writes tests or a plan WITHOUT seeing the code, so they must be exact.",
      "Use read, grep, find and ls only. You cannot change anything. Use relative paths.",
      "Search for the names, labels and routes in the request, open the files that match, and note exact paths and line numbers.",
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

export function buildUserPrompt(task: WorkerTask): string {
  if (task.mode === "scout") {
    const lines = [`# What to find out\n${task.goal.trim()}`];
    lines.push(
      "# Rules",
      "- Read-only: read, grep, find, ls. Prefer grep to locate things, then read the lines around each hit.",
      "- Every path in key_files must be a file you opened; give the line numbers you looked at.",
      `- You have at most ${task.budget.maxTurns} turns. Do not read the same file twice.`,
      "- End with submit_result (summary, key_files, facts).",
    );
    if (task.contextPack) lines.push("# Context", task.contextPack.trim());
    return lines.join("\n");
  }
  const lines = [`# Task\n${task.goal.trim()}`];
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
