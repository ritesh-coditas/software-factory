/**
 * Repository brief: a read-only pi session reads the repo's own guidance (CLAUDE.md, AGENTS.md, README, docs index,
 * test config, a few existing tests) and writes a <=150-line brief: layout, commands, test tiers with exemplar tests,
 * hard rules. A human approves (or edits) it; every stage then gets it instead of the first 40 lines of each doc.
 *
 * Why: PharmaFlow's 271-line CLAUDE.md keeps the file layout (routes.ts / shell-routes.ts / router.tsx) and the test
 * tiers ("tests/unit = pure logic, node env") after line 40; no stage ever saw them, and the test author kept writing
 * DOM tests for a node-only tier.
 */
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { listCommittedFiles } from "../eval/gitutil.ts";
import { tryGit } from "../vcs/util.ts";
import type { RepoConfig } from "../schemas/index.ts";
import { clip } from "../pipeline/common.ts";
import { resolveRoles } from "../pipeline/config.ts";
import { ensureRepoCache, refreshRepoCache } from "../vcs/cache.ts";
import type { ModelRef, PipelineDeps } from "../pipeline/types.ts";
import type { WorkerTask } from "../worker/types.ts";

export const BRIEF_MAX_LINES = 150;
export const BRIEF_MAX_CHARS = 12_000;
export const BRIEF_SECTIONS = ["## Layout", "## Commands", "## Tests", "## Rules"] as const;

/** Problems with a brief (deterministic). `files` = committed files of the repo. */
export function briefProblems(brief: string, files: readonly string[], testFiles: readonly string[]): string[] {
  const problems: string[] = [];
  const lines = brief.split("\n");
  if (lines.length > BRIEF_MAX_LINES) problems.push(`the brief has ${lines.length} lines; at most ${BRIEF_MAX_LINES}`);
  if (brief.length > BRIEF_MAX_CHARS) problems.push(`the brief has ${brief.length} characters; at most ${BRIEF_MAX_CHARS}`);
  for (const h of BRIEF_SECTIONS) if (!lines.some((l) => l.trim().toLowerCase().startsWith(h.toLowerCase()))) problems.push(`missing section "${h}"`);
  const known = new Set(files);
  const dirs = new Set(files.flatMap((f) => f.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))));
  const cited = [...brief.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]!.replace(/[:#]\d+(?:-\d+)?$/, "").replace(/\/$/, ""));
  for (const c of new Set(cited)) {
    // Only things that look like repo paths (a slash, or a file name with an extension that is not a command).
    if (!/^[\w@.-]+(?:\/[\w@.[\]()-]+)+(?:\.\w+)?$/.test(c) || c.startsWith("http")) continue;
    if (c.includes("*")) continue;
    // Import aliases (@shared/money, ~/lib, #db) are not repo paths.
    if (/^[@~#]/.test(c)) continue;
    // Only claim "does not exist" inside a committed top-level directory; build outputs (release/, out/) are real but untracked.
    if (!dirs.has(c.split("/")[0]!)) continue;
    if (!known.has(c) && !dirs.has(c)) problems.push(`\`${c}\` does not exist in the repository: cite only paths you opened or listed`);
  }
  if (testFiles.length > 0 && !testFiles.some((t) => brief.includes(t))) problems.push("the ## Tests section must name at least one existing test file per test tier as the example to copy");
  return problems;
}

const SYSTEM = `ROLE: repo_brief
You write a short briefing about one repository for other models that will write specs, tests and code in it. Read-only. No human is available.
Read the repository's own guidance first (CLAUDE.md, AGENTS.md, .cursorrules, CONTRIBUTING, README, docs index), then the test configuration and 2-3 existing tests per test directory.
Write markdown, at most ${BRIEF_MAX_LINES} lines, with exactly these sections:
## Layout - where things live (source roots, where routes/screens/menus/services/IPC/db code is, how new code is registered/wired), with real paths in backticks.
## Commands - install/build/typecheck/lint/test commands, and how to run ONE test file.
## Tests - each test tier: directory, environment (node / jsdom / browser / e2e), what belongs there, and one or two existing test files to copy (paths in backticks). Say what cannot be tested in a tier (e.g. no DOM in a node tier).
## Rules - hard rules from the docs (definition of done, forbidden patterns, style that lint enforces, import aliases).
Copy facts from the files; never invent a path or command. Then call submit_result with the brief.`;

/** Write the brief with a read-only session in a detached checkout of the repo's current head. */
export async function writeRepoBrief(deps: PipelineDeps, repo: RepoConfig, model?: ModelRef): Promise<{ brief?: string; reason?: string; problems?: string[] }> {
  const m = model ?? resolveRoles(deps.models, deps.config).spec[0];
  if (!m) return { reason: "no spec model configured" };
  const cache = ensureRepoCache(repo.sourcePath, deps.paths.cacheRoot, repo.repoId);
  const head = refreshRepoCache(cache.path).headSha;
  const files = listCommittedFiles(cache.path, head);
  const testFiles = files.filter((f) => repo.map.testDirs.some((d) => f.startsWith(`${d.replace(/\/+$/, "")}/`)) && /\.(test|spec)\.\w+$|(^|\/)test_[^/]+\.py$/.test(f));
  fs.mkdirSync(deps.paths.workRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(deps.paths.workRoot, `brief-${repo.repoId}-`));
  fs.rmSync(dir, { recursive: true, force: true }); // git worktree add wants to create it
  const add = tryGit(cache.path, ["worktree", "add", "--detach", dir, head]);
  if (add.code !== 0) return { reason: `could not check out ${head}: ${clip(add.stderr, 200)}` };
  let accepted: string | undefined;
  let last: string[] | undefined;
  try {
    const task: WorkerTask = {
      id: "repo_brief",
      cwd: dir,
      mode: "author",
      systemPrompt: SYSTEM,
      goal: [
        `# Repository: ${repo.name} (${repo.stack})`,
        `Detected commands: ${Object.entries(repo.commands).map(([k, v]) => `${k}: ${typeof v === "string" ? v : (v as { cmd?: string })?.cmd ?? ""}`).join("; ")}`,
        `Detected test directories: ${repo.map.testDirs.join(", ") || "(none)"}`,
        `Some existing test files: ${testFiles.slice(0, 20).join(", ") || "(none)"}`,
      ].join("\n"),
      tools: ["read", "grep", "find", "ls"],
      filesWhitelist: [],
      protectedFiles: ["**"],
      budget: { maxTurns: deps.config.authoring.maxTurns, maxTokens: deps.config.authoring.maxTokens, timeoutMs: deps.config.authoring.timeoutMs },
      retry: { maxRetries: deps.config.worker.providerRetries, baseDelayMs: deps.config.worker.providerRetryBaseMs },
      submit: {
        label: "Submit repository brief",
        description: `Finish: submit the brief (markdown, at most ${BRIEF_MAX_LINES} lines, sections ${BRIEF_SECTIONS.join(", ")}). Paths are checked against the repository.`,
        parameters: Type.Object({ brief: Type.String({ description: "The brief, markdown" }) }),
        check: (payload) => {
          const brief = String((payload as { brief?: unknown }).brief ?? "").trim();
          const problems = brief ? briefProblems(brief, files, testFiles) : ["brief is empty"];
          accepted = problems.length === 0 ? brief : undefined;
          last = problems.length ? problems : undefined;
          return problems;
        },
      },
    };
    const transcriptPath = path.join(deps.paths.transcriptsDir, "_repos", repo.repoId, `brief-${Date.now()}.jsonl`);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    deps.log(`brief ${repo.repoId}: agent session with ${m.provider}/${m.id}`);
    const r = await deps.worker(task, m, { agentDir: deps.paths.agentDir, transcriptPath });
    if (accepted) return { brief: accepted };
    return { reason: `no accepted brief (${r.status}${r.failure !== "none" ? `/${r.failure}` : ""})`, problems: last };
  } finally {
    tryGit(cache.path, ["worktree", "remove", "--force", dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
