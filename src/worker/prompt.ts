import type { WorkerTask } from "./types.ts";

/** Deliberately tiny. Weak models follow short prompts better; the harness enforces the rules. */
export function buildSystemPrompt(): string {
  return [
    "You are a coding worker inside an automated software pipeline. No human is available to answer questions.",
    "Make the smallest correct change that satisfies the task. Read before you edit. Use relative paths.",
    "Verify your change by running the project's tests or checks with bash.",
    "When finished (or if blocked), call submit_result as your final action.",
  ].join("\n");
}

export function buildUserPrompt(task: WorkerTask): string {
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
