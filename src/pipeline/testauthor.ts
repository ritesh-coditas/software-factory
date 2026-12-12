import { learningsFor } from "./memory.ts";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { renderTestCmd } from "../eval/testcmd.ts";
import { checkRedOnBase, type RedOnBaseResult } from "../gates/red.ts";
import { checkScope, normalizeRepoPath } from "../gates/scopeGate.ts";
import { SpecSchema, type RepoConfig, type Spec } from "../schemas/index.ts";
import { commitAll, headSha, leftovers } from "../vcs/hygiene.ts";
import { tryGit } from "../vcs/util.ts";
import { clip, earlierFailuresBlock, ensureIntegration, humanNotesBlock, lastEvent, reasonsSince, recordUsage, type Integration } from "./common.ts";
import { resolveRoles } from "./config.ts";
import { buildContextPack } from "./context.ts";
import { acceptanceCmd, baseGateStatus, type BaseGates, type StaticGateName } from "./gatedefs.ts";
import { scoutRepo, type ScoutReport } from "./scout.ts";
import { loadAliases, repoPathRefs, resolveImports, treeFromFiles, underAny, type AliasRule } from "./testrefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type ModelRef, type PipelineDeps, type Stage, type StageResult } from "./types.ts";
import { Type } from "typebox";
import type { WorkerTask } from "../worker/types.ts";
import { domTestingNote, hasDomTesting } from "./testtiers.ts";
import { specDeltaFor } from "./followup.ts";

/** Artifact kind: one entry per test-author attempt (files, command, output tail, red class), used for retry prompts and audit. */
export const TEST_ATTEMPT_ARTIFACT = "test_attempt";

export interface TestFile {
  path: string;
  content: string;
}

export interface TestAttempt {
  files: TestFile[];
  cmd?: string;
  outputTail?: string;
  /** RedClass of the run on base, when the tests were run at all. */
  redClass?: string;
  /** Why the attempt was rejected (harness check or red-run). Absent for the accepted attempt. */
  reason?: string;
  notes?: string;
  model?: string;
}

const SCHEMA_DESCRIPTION = `{
  "files": [{"path": "<new test file, repo-relative, forward slashes>", "content": "<the complete file text>"}],
  "notes": "<optional: one sentence on what the tests cover>"
}`;

const SYSTEM = `ROLE: test_author
You write automated ACCEPTANCE TESTS for one software work request. The tests are written BEFORE the code is changed. Answer with JSON only.
Rules:
- Use the repository's own test framework and style (see "Test setup" and the example tests below).
- Every acceptance criterion AC-n MUST have at least one test whose NAME starts with its id, for example test('AC-1 punctuation is stripped', ...). One test per criterion is enough; do not invent extra behaviour.
- Assert the behaviour the SPEC asks for, using concrete inputs and exact expected outputs. Do not assert today's wrong behaviour.
- The tests must FAIL right now on the current code with an ASSERTION failure (expected X, got Y). They must not fail because of a syntax error, a missing file, or a bad import. The only exception: importing a file listed under "Files the change will create" (it does not exist yet, so that import failing IS the expected red).
- Import code under test from modules that ALREADY EXIST, with their real paths and export names as shown in the scout findings / repository context, or from the exact paths listed under "Files the change will create". Never guess an export name: if you did not see it, do not use it. Do not create or edit source files.
- Each test file must exercise the code the findings located for its criterion (import it, render it, or read that exact file), not a different, similar-looking element.
- Your test files are type-checked and linted with the repository's own commands and rules. Follow the existing tests' style: no \`any\`, no non-null assertions (\`!\`), typed values, sorted imports, the project's import aliases.
- Every test file must fail on its own today: a file whose tests already pass on the current code tests nothing new and is rejected.
- Create NEW test files only. Never reuse the name of an existing file. Put them in the existing test directory, with the same folder and file-name suffix as the example tests, so the command below actually runs them.
- Assert ONLY what the criterion says. Never forbid or require anything about unrelated existing code (other links, other screens, other routes): a correct change must be able to pass your tests without breaking today's working behaviour.
- Prefer calling real functions over regex checks on source text. If you must read a source file as text, match only the one element the criterion names (for example the line with the button's label), never every string in the file.
- A source-text check must not depend on layout: the repository's formatter decides line breaks and indentation. Match tokens with \\s* between them; never anchor on line starts (^), exact line breaks or indentation, and never cut out a function by searching for the first line that starts with "}". Locate an existing element by one of its class names or attributes as it is written in the file today (an element often has several classes), never by the whole attribute value: a check that existing code fails for reasons outside the criterion can only be passed by breaking that code.
- If "Scout findings" are given, they were copied from the real code: use exactly those file paths and line anchors. Never read, list or import a path that appears neither there nor in the repository context; never guess a file name.
- No network, no randomness, no sleeping, no secrets.`;

const ModelOutput = (maxFiles: number) =>
  z.object({
    files: z.array(z.object({ path: z.string().min(1), content: z.string().min(1) })).min(1, "files must contain at least one test file").max(maxFiles, `files may contain at most ${maxFiles} test files`),
    notes: z.string().optional(),
  });

const TEST_SEGMENTS = new Set(["test", "tests", "__tests__", "spec"]);
const TEST_FILE_RES: RegExp[] = [/\.(?:test|spec)\.[A-Za-z0-9]+$/, /(?:^|\/)test_[^/]*\.py$/, /_test\.(?:go|py|rs)$/];

/** A repo-relative POSIX path that is plausibly a test file: under a test dir (repo map or conventional) or named like a test. */
export function isTestPath(p: string, testDirs: readonly string[]): boolean {
  const segs = p.split("/");
  const dirs = segs.slice(0, -1).map((s) => s.toLowerCase());
  if (dirs.some((s) => TEST_SEGMENTS.has(s))) return true;
  for (const d of testDirs) {
    const n = d.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (n && n !== "." && (p === n || p.startsWith(`${n}/`))) return true;
  }
  return TEST_FILE_RES.some((re) => re.test(p));
}

const SECRET_RES: Array<[string, RegExp]> = [
  ["private key", /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
  ["API key (sk-)", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["hard-coded credential", /\b(?:api[_-]?key|secret|passwd|password|token)\b\s*[:=]\s*["'][A-Za-z0-9_\-+/=]{16,}["']/i],
];

export function findSecret(text: string): string | undefined {
  for (const [label, re] of SECRET_RES) if (re.test(text)) return label;
  return undefined;
}

export interface HarnessCheckInput {
  files: TestFile[];
  spec: Spec;
  testDirs: readonly string[];
  /** Tracked repo files at base (any case). */
  existing: readonly string[];
  maxFileChars: number;
  /** Import aliases of the repo (tsconfig paths, package.json imports). */
  aliases?: readonly AliasRule[];
  /** Paths every test file must touch at least one of (spec affectedAreas + newFiles + finding evidence). Empty = no check. */
  targets?: readonly string[];
}
export interface HarnessCheckResult {
  ok: boolean;
  violations: string[];
  /** Normalised files (only meaningful when ok). */
  files: TestFile[];
}

/** Deterministic, side-effect free checks on the model's files. Nothing has been written when this runs. */
export function checkTestFiles(input: HarnessCheckInput): HarnessCheckResult {
  const violations: string[] = [];
  const existingLower = new Set(input.existing.map((f) => f.toLowerCase()));
  const tree = treeFromFiles(input.existing);
  const seen = new Set<string>();
  const files: TestFile[] = [];
  for (const f of input.files) {
    const rel = normalizeRepoPath(f.path);
    if (rel === null) {
      violations.push(`path "${f.path}" is not a repo-relative path inside the repository`);
      continue;
    }
    if (seen.has(rel.toLowerCase())) {
      violations.push(`path "${rel}" is listed twice`);
      continue;
    }
    seen.add(rel.toLowerCase());
    files.push({ path: rel, content: f.content });
    if (!checkScope({ changed: [rel], whitelist: ["**"] }).ok) violations.push(`path "${rel}" is protected (.git, workflows, env files, keys)`);
    if (!isTestPath(rel, input.testDirs)) violations.push(`path "${rel}" is not in a test directory (use test/, tests/, __tests__/ or a name like *.test.*, *.spec.*, test_*.py, *_test.go)`);
    if (existingLower.has(rel.toLowerCase())) violations.push(`path "${rel}" already exists in the repository: write a NEW test file with a new name, never overwrite or extend an existing one`);
    if (f.content.length > input.maxFileChars) violations.push(`"${rel}" is ${f.content.length} chars, over the ${input.maxFileChars} limit`);
    const secret = findSecret(f.content);
    if (secret) violations.push(`"${rel}" contains something that looks like a secret (${secret})`);
    const planned = new Set(input.spec.newFiles ?? []);
    for (const m of repoPathRefs(f.content, tree).missing) {
      if (planned.has(m.path)) continue;
      violations.push(`"${rel}" refers to "${m.path}", but neither that file nor its directory "${m.parent}" exists in the repository: use real paths from the scout findings / repository context`);
    }
    const imports = resolveImports(f.content, rel, tree, input.aliases ?? [], planned);
    for (const i of imports.filter((x) => !x.exists && !x.planned))
      violations.push(`"${rel}" imports "${i.spec}" (${i.path}), which does not exist and is not one of the files the change will create${planned.size ? ` (${[...planned].join(", ")})` : ""}`);
    const targets = input.targets ?? [];
    if (targets.length > 0) {
      const touched = [...imports.filter((i) => i.exists || i.planned).map((i) => i.path), ...repoPathRefs(f.content, tree).files, ...[...planned].filter((p) => f.content.includes(p))];
      if (!touched.some((p) => underAny(p, targets)))
        violations.push(`"${rel}" does not exercise any file the spec names (${targets.slice(0, 6).join(", ")}): import or render the code the findings located for its criterion`);
    }
  }
  for (const ac of input.spec.acceptance) {
    const re = new RegExp(`(?<![\\w-])${ac.id}(?!\\d)`);
    if (!files.some((f) => re.test(f.content))) violations.push(`acceptance criterion ${ac.id} has no test: add a test whose name starts with "${ac.id}"`);
  }
  return { ok: violations.length === 0, violations, files };
}

function trackedFiles(cwd: string): string[] {
  const r = tryGit(cwd, ["ls-files", "-z"]);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/** Put the integration worktree back at the pinned base: no authored files, no stray output. */
function resetToBase(integ: Integration): void {
  resetTo(integ, integ.baseSha);
}

/** Put the integration worktree back at `sha` (the base, or in amendment mode the head that holds the work so far). */
function resetTo(integ: Integration, sha: string): void {
  tryGit(integ.path, ["reset", "-q", "--hard", sha]);
  tryGit(integ.path, ["clean", "-fdq"]);
}

/** AC ids a test file names. */
export const acIdsInText = (content: string): string[] => [...new Set(content.match(/(?<![\w-])AC-\d+(?!\d)/g) ?? [])];

/**
 * Amendment ("delta") mode: the work order was amended after its tests (and maybe code) were committed. Tests are written
 * only for the ADDED criteria, on top of the integration head (red on the code as it is now); files whose criteria were
 * all removed are deleted (committed first), files that mix kept and removed criteria must be edited, the rest stay locked.
 */
export interface DeltaMode {
  fullSpec: Spec;
  added: string[];
  removed: string[];
  kept: string[];
  /** Locked test files left untouched. */
  keptFiles: string[];
  /** Files that test kept AND removed criteria: the author must delete the removed criteria's tests from them. */
  mixed: string[];
  deleted: string[];
  /** Integration head the new tests must be red on. */
  redOn: string;
}

/** Problems with the edits of mixed files (removed criteria still tested, kept criteria dropped, mixed file deleted). */
export function mixedFileProblems(delta: Pick<DeltaMode, "mixed" | "removed" | "kept">, read: (p: string) => string | undefined, original: (p: string) => string | undefined): string[] {
  const out: string[] = [];
  const removed = new Set(delta.removed);
  for (const f of delta.mixed) {
    const now = read(f);
    if (now === undefined) {
      out.push(`"${f}" was deleted, but it also tests kept criteria: only remove the tests of ${delta.removed.join(", ")} from it`);
      continue;
    }
    const before = acIdsInText(original(f) ?? "");
    const ids = acIdsInText(now);
    const still = ids.filter((id) => removed.has(id));
    if (still.length) out.push(`"${f}" still tests removed criteria ${still.join(", ")}: delete those tests (the criteria were removed by the amendment)`);
    const lost = before.filter((id) => delta.kept.includes(id) && !ids.includes(id));
    if (lost.length) out.push(`"${f}" no longer tests kept criteria ${lost.join(", ")}: keep their tests exactly as they were`);
  }
  return out;
}

/** After the red run: undo anything the test run changed except the authored files (snapshots, caches, outputs). */
function dropRunSideEffects(integ: Integration, keep: ReadonlySet<string>): void {
  for (const e of leftovers(integ.path)) {
    if (keep.has(e.path)) continue;
    if (e.kind === "untracked") fs.rmSync(path.join(integ.path, e.path), { recursive: true, force: true });
    else tryGit(integ.path, ["checkout", "HEAD", "--", e.path]);
  }
}

function specText(spec: Spec): string {
  const ac = spec.acceptance.map((a) => `${a.id}: Given ${a.given}; When ${a.when}; Then ${a.then}`).join("\n");
  const out = spec.outOfScope.length ? `\nOut of scope: ${spec.outOfScope.join("; ")}` : "";
  return `Problem: ${spec.problem}\nAcceptance criteria:\n${ac}${out}`;
}

function retryBlock(deps: PipelineDeps, woId: string): string | undefined {
  const inv = lastEvent(deps, woId, "tests_invalid");
  if (!inv) return undefined;
  const reason = String((inv.payload as { reason?: unknown }).reason ?? "");
  const prev = deps.store.getArtifact<TestAttempt>(woId, TEST_ATTEMPT_ARTIFACT)?.body;
  const lines = [`Your PREVIOUS attempt was REJECTED. Reason:\n${clip(reason, 2500)}`];
  const advice = retryAdvice(reason, deps.store.getArtifact<TestAttempt>(woId, TEST_ATTEMPT_ARTIFACT)?.body?.redClass);
  if (advice) lines.push(`What to do: ${advice}`);
  const history = earlierFailuresBlock(reasonsSince(deps, woId, "tests_invalid", "spec_approved"));
  if (history) lines.push(history);
  if (prev) {
    lines.push(`Previous files (do not repeat the mistake):\n${clip(prev.files.map((f) => `--- ${f.path}\n${f.content}`).join("\n"), 6000)}`);
    if (prev.cmd) lines.push(`Command that was run: ${prev.cmd}`);
    if (prev.redClass) lines.push(`Result classification on the unchanged code: ${prev.redClass}`);
    if (prev.outputTail) lines.push(`Output tail of that run:\n${clip(prev.outputTail, 1800)}`);
  }
  lines.push("Write corrected test files now. A file that was rejected was NOT kept, so you may reuse its name.");
  return lines.join("\n\n");
}

/** One actionable instruction per rejection class, so a weak model does not repeat the same mistake. */
export function retryAdvice(reason: string, redClass?: string): string | undefined {
  if (redClass === "static") return "your tests do not pass the repository's typecheck/lint. Fix every error listed for YOUR files: use only exports that exist, type every value, no `any`, no non-null `!`, sort imports like the existing tests.";
  if (redClass === "not_red" || /passes on base|PASS on base/.test(reason)) return "a test file already passes on today's code, so it tests nothing new. Assert the NEW behaviour the criterion describes (it must fail now).";
  if (/does not exercise any file the spec names/.test(reason)) return "point each test at the exact file/element the findings located (import or render it), not a similar one.";
  if (/does not exist and is not one of the files the change will create|missing module|missing dependency/.test(reason)) return "import only files that exist (scout findings / context) or the exact new-file paths listed; never guess a path or export.";
  if (/harness check failed/.test(reason)) return "fix every harness violation listed above.";
  return undefined;
}

/** What the scout should find out before tests are written. */
export function testScoutQuestion(wo: { title: string; intent: string }, spec: Spec): string {
  return [
    `Work request: ${wo.title}`,
    clip(wo.intent, 2000),
    `Acceptance criteria:\n${spec.acceptance.map((a) => `${a.id}: Given ${a.given}; When ${a.when}; Then ${a.then}`).join("\n")}`,
    spec.affectedAreas.length ? `Areas the spec names (verify them): ${spec.affectedAreas.join(", ")}` : "",
    spec.newFiles?.length ? `Files the change will create (do not exist yet): ${spec.newFiles.join(", ")}` : "",
    spec.findings?.length ? `Already verified:\n${spec.findings.map((f) => `- ${f.question} -> ${f.answer}${f.evidence.length ? ` (${f.evidence.join(", ")})` : ""}`).join("\n")}` : "",
    "Acceptance tests will be written for these criteria by a model that cannot see the code. Find out, for each criterion:",
    "- the exact file and line of every UI element, label, link, route, function or data call it mentions (grep for the quoted labels and key words);",
    "- what exists today and what is missing (e.g. which route a button links to now, which module would hold the new code);",
    "- one or two existing test files that test similar code, to show the test style, helpers and import style (aliases);",
    "- the exact exported names (functions, components, constants) the tests can import, with the file and line where each is exported.",
    "Say plainly when a criterion names something you cannot find, and when the same label appears in several places (say which one is meant).",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildPrompt(deps: PipelineDeps, wo: { id: string; title: string; intent: string }, repo: RepoConfig, spec: Spec, integ: Integration, existing: string[], cmdExample: string, scout?: ScoutReport): string {
  const testDirs = repo.map.testDirs.length ? repo.map.testDirs.join(", ") : "(none detected: use test/)";
  const existingTests = existing.filter((f) => isTestPath(f, repo.map.testDirs)).slice(0, 30);
  let pack = "";
  try {
    const pinned = [...(scout?.keyFiles.map((f) => f.path) ?? []), ...spec.affectedAreas.map((a) => normalizeRepoPath(a)).filter((a): a is string => !!a && existing.includes(a))];
    pack = buildContextPack({
      repo,
      codeOnly: true,
      source: { kind: "dir", dir: integ.path },
      query: `${wo.title}\n${wo.intent}\n${spec.problem}\n${spec.acceptance.map((a) => `${a.given} ${a.when} ${a.then}`).join("\n")}`,
      pinnedFiles: pinned,
      learnings: learningsFor(deps.paths.dataDir, repo.repoId, wo.title + " " + spec.problem),
      maxChars: deps.config.context.maxChars,
      maxFiles: deps.config.context.maxFiles,
    }).text;
  } catch (e) {
    deps.log(`test_author: context pack failed (${(e as Error).message}); continuing without it`);
  }
  const notes = humanNotesBlock(deps, wo.id);
  const parts = [
    `Title: ${wo.title}`,
    `Request:\n${clip(wo.intent, 4000)}`,
    ...(notes ? [notes] : []),
    `Spec:\n${specText(spec)}`,
    ...(spec.findings?.length ? [`Verified facts about the code (use these targets):\n${spec.findings.map((f) => `- ${f.question} -> ${f.answer}${f.evidence.length ? ` (evidence: ${f.evidence.join(", ")})` : ""}`).join("\n")}`] : []),
    ...(spec.newFiles?.length ? [`Files the change will create (they do NOT exist yet; you may import exactly these paths, nothing else that is missing):\n${spec.newFiles.join("\n")}`] : []),
    [
      "Test setup:",
      `- stack: ${repo.stack}`,
      `- command that will run your files: ${cmdExample}`,
      `- test directories: ${testDirs}`,
      `- existing test files (do NOT reuse these names): ${existingTests.length ? existingTests.join(", ") : "(none)"}`,
      `- at most ${deps.config.testAuthor.maxFiles} files, each at most ${deps.config.testAuthor.maxFileChars} characters`,
    ].join("\n"),
    ...(scout?.text ? [scout.text] : []),
    `Repository context:\n${pack || "(unavailable)"}`,
  ];
  const retry = retryBlock(deps, wo.id);
  if (retry) parts.push(retry);
  parts.push(`Return JSON: ${SCHEMA_DESCRIPTION}`);
  return parts.join("\n\n");
}

function readFileIn(root: string, rel: string): string | undefined {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Output lines that mention one of the authored files (either slash style), for "only blame new errors" on a red base.
 * ESLint's default (stylish) format prints a file's path once as a header and its problems on the indented
 * "line:col  error  message  rule" lines below it; those are returned as "<header> <problem>" so the message is kept.
 */
export function linesMentioning(output: string, paths: readonly string[]): string[] {
  const keys = paths.flatMap((p) => [p, p.replace(/\//g, "\\")]);
  const out: string[] = [];
  let header: string | undefined;
  let detailed = false;
  const flush = () => {
    if (header !== undefined && !detailed) out.push(header);
    header = undefined;
    detailed = false;
  };
  for (const l of output.split(/\r?\n/)) {
    if (header !== undefined && /^\s+\d+:\d+\s+(?:error|warning)\b/.test(l)) {
      out.push(`${header.trim()} ${l.trim()}`);
      detailed = true;
      continue;
    }
    flush();
    if (keys.some((k) => l.includes(k))) header = l;
  }
  flush();
  return out;
}

/**
 * Run typecheck then lint (when configured) on the worktree holding the authored tests. A gate that is green on base must
 * stay green; a gate already red on base only fails when its output names an authored file. Returns the first problem.
 */
export async function staticGateProblems(
  deps: Pick<PipelineDeps, "shell">,
  repo: RepoConfig,
  cwd: string,
  paths: readonly string[],
  base: BaseGates,
  plannedSpecs: ReadonlySet<string> = new Set(),
): Promise<{ gate: StaticGateName; cmd: string; errors: string } | undefined> {
  // "Cannot find module <planned new file>" is the expected state before the change; every other error counts.
  const planned = [...plannedSpecs];
  const expected = (l: string) => planned.length > 0 && /TS2307|TS2792|Cannot find module|Unable to resolve|no-unresolved|import\/no-unresolved|n\/no-missing-import/.test(l) && planned.some((s) => l.includes(s));
  for (const n of ["typecheck", "lint"] as const) {
    const c = repo.commands[n];
    if (!c) continue;
    let r;
    try {
      r = await deps.shell(c.cmd, cwd, c.timeoutMs);
    } catch {
      continue; // a runner crash is not the tests' fault
    }
    if (!r.timedOut && r.code === 0) continue;
    if (r.timedOut) continue; // a hang is environmental; the gates will report it with the base status
    const all = linesMentioning(r.tail, paths);
    const mentioned = all.filter((l) => !expected(l));
    const baseStatus = base.results[n]?.status;
    if (all.length > 0 && mentioned.length === 0) continue; // only the planned-module errors
    if (baseStatus === "pass") return { gate: n, cmd: c.cmd, errors: mentioned.length ? mentioned.join("\n") : r.tail.slice(-2000) };
    if (mentioned.length > 0) return { gate: n, cmd: c.cmd, errors: mentioned.join("\n") };
  }
  return undefined;
}

/**
 * Run the repo's lint auto-fix (`commands.lintFix`, a {files} template) on just the authored files, already written in
 * `cwd`, and return them with the fixed content read back. The test author cannot run tools, so it otherwise learns one
 * auto-fixable rule per retry: in a live run 2 of 8 attempts died on import order and redundant type assertions alone.
 * Never throws; the exit code is ignored (what cannot be fixed is reported by the static gate that follows).
 */
export async function autofixAuthoredFiles<F extends { path: string; content: string }>(
  deps: Pick<PipelineDeps, "shell">,
  repo: RepoConfig,
  cwd: string,
  files: readonly F[],
): Promise<{ files: F[]; changed: number; changedPaths: string[] }> {
  const t = repo.commands.lintFix;
  if (!t || !t.includes("{files}") || files.length === 0) return { files: [...files], changed: 0, changedPaths: [] };
  try {
    await deps.shell(renderTestCmd(t, files.map((f) => f.path)), cwd, repo.commands.lint?.timeoutMs ?? 300_000);
  } catch {
    return { files: [...files], changed: 0, changedPaths: [] };
  }
  const changedPaths: string[] = [];
  const out = files.map((f) => {
    const now = readFileIn(cwd, f.path);
    if (now === undefined || now === f.content) return f;
    changedPaths.push(f.path);
    return { ...f, content: now };
  });
  return { files: out, changed: changedPaths.length, changedPaths };
}

/** Retry advice when a gate failed on auto-fixed files: the errors refer to text the model did not write. */
export function autofixNote(cmd: string, paths: readonly string[]): string {
  return (
    `Note: before the gates ran, the repository's lint auto-fix (\`${cmd}\`) rewrote ${paths.join(", ")}, so the errors above may be in code the fixer changed ` +
    "(for example, a type assertion it removed as unnecessary). Do not resubmit the same construct: write it so it needs no fix, e.g. narrow with a typed helper or String(...) instead of an assertion."
  );
}

/** Everything the deterministic verification of authored tests needs (fixed for one stage run). */
export interface VerifyCtx {
  deps: PipelineDeps;
  repo: RepoConfig;
  spec: Spec;
  integ: Integration;
  existing: string[];
  aliases: AliasRule[];
  targets: string[];
  base: BaseGates;
  woId: string;
  /** Amendment mode (see DeltaMode); undefined for a normal first authoring. */
  delta?: DeltaMode;
}

export type VerifiedTests =
  | { ok: true; files: TestFile[]; paths: string[]; cmd: string; red: RedOnBaseResult }
  | { ok: false; reason: string; attempt: Omit<TestAttempt, "reason"> };

/**
 * The factory's verdict on a set of authored test files (one-shot JSON or an agent session; same rules either way):
 * harness checks, lint auto-fix, red for the right reason on base, every file red on its own, static gates clean.
 * The files are (re)written on the integration worktree. `resetOnFail` puts the worktree back at base on rejection;
 * an agent session keeps its files so it can fix them in place.
 */
export async function verifyAuthoredTests(ctx: VerifyCtx, raw: TestFile[], opts: { resetOnFail: boolean }): Promise<VerifiedTests> {
  const { deps, repo, spec, integ, existing, aliases, targets, base, delta } = ctx;
  const fail = (reason: string, attempt: Omit<TestAttempt, "reason">): VerifiedTests => {
    if (opts.resetOnFail) resetTo(integ, delta?.redOn ?? integ.baseSha);
    return { ok: false, reason, attempt };
  };
  // 0. Amendment mode: edited mixed files are checked on their own; only NEW files go through the authoring checks.
  let edited: TestFile[] = [];
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");
  if (delta) {
    const locked = new Set([...delta.keptFiles, ...delta.deleted]);
    const touchedLocked = raw.filter((f) => locked.has(norm(f.path)));
    if (touchedLocked.length) return { ok: false, reason: `harness check failed: ${touchedLocked.map((f) => `"${f.path}" is a locked acceptance test of a kept criterion: do not submit or change it`).join("; ")}`, attempt: { files: raw } };
    edited = raw.filter((f) => delta.mixed.includes(norm(f.path))).map((f) => ({ ...f, path: norm(f.path) }));
    raw = raw.filter((f) => !delta.mixed.includes(norm(f.path)));
    const mixedIssues = mixedFileProblems(delta, (p) => readFileIn(integ.path, p), (p) => {
      const r = tryGit(integ.path, ["show", `${delta.redOn}:${p}`]);
      return r.code === 0 ? r.stdout : undefined;
    });
    if (mixedIssues.length) return { ok: false, reason: `harness check failed: ${mixedIssues.join("; ")}`, attempt: { files: [...raw, ...edited] } };
    if (raw.length === 0 && spec.acceptance.length === 0) {
      const editedPaths = edited.map((f) => f.path);
      const stat0 = editedPaths.length ? await staticGateProblems(deps, repo, integ.path, editedPaths, base) : undefined;
      if (stat0) return fail(`your edited test files break the repository's ${stat0.gate} (\`${stat0.cmd}\`):\n${clip(stat0.errors, 2000)}`, { files: edited, cmd: stat0.cmd, outputTail: stat0.errors, redClass: "static" });
      const none = { ok: true, reason: "assertion", detail: "no new criteria: nothing to be red", exitCode: null, outputTail: "(the amendment removed criteria only; no new tests)" } as unknown as RedOnBaseResult;
      return { ok: true, files: edited, paths: editedPaths, cmd: acceptanceCmd(repo, editedPaths.length ? editedPaths : delta.keptFiles)!, red: none };
    }
  }
  // Amendment mode: an edited mixed file may carry the tests of added criteria too (the natural place for a changed
  // criterion's new test). Those criteria count as covered, and that file must then be red as well.
  const editedAdded = edited.filter((f) => acIdsInText(f.content).some((id) => spec.acceptance.some((a) => a.id === id)));
  const coveredByEdits = new Set(editedAdded.flatMap((f) => acIdsInText(f.content)));
  const specForNew = coveredByEdits.size ? { ...spec, acceptance: spec.acceptance.filter((a) => !coveredByEdits.has(a.id)) } : spec;
  // 1. Harness checks, before anything touches the disk.
  const check = checkTestFiles({ files: raw, spec: specForNew, testDirs: repo.map.testDirs, existing, maxFileChars: deps.config.testAuthor.maxFileChars, aliases, targets });
  if (!check.ok) return { ok: false, reason: `harness check failed: ${check.violations.join("; ")}`, attempt: { files: [...raw, ...edited] } };
  let files = check.files;
  const paths = files.map((f) => f.path);
  const redPaths = [...paths, ...editedAdded.map((f) => f.path)];

  // 2. Write them on the integration worktree and require "red for the right reason".
  for (const f of files) {
    const abs = path.join(integ.path, f.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.content);
  }
  // 2a. Let the repo's own linter fix what it can before anything judges the files, and keep the fixed text.
  const fixedFiles = await autofixAuthoredFiles(deps, repo, integ.path, files);
  if (fixedFiles.changed > 0) deps.log(`test author ${ctx.woId}: lint auto-fix changed ${fixedFiles.changed} of ${files.length} file(s)`);
  files = fixedFiles.files;
  const cmd = acceptanceCmd(repo, redPaths)!;
  const tree = treeFromFiles(existing);
  const plannedModules = new Set([...files, ...editedAdded].flatMap((f) => resolveImports(f.content, f.path, tree, aliases, new Set(spec.newFiles ?? [])).filter((i) => i.planned).map((i) => i.spec)));
  for (const n of spec.newFiles ?? []) plannedModules.add(n);
  const red = await checkRedOnBase({ run: deps.shell, cmd, cwd: integ.path, timeoutMs: repo.commands.test?.timeoutMs, plannedModules });
  if (!red.ok) return fail(`${red.detail}\n${clip(red.outputTail, 1500)}`, { files, cmd, outputTail: red.outputTail, redClass: red.reason });

  // 2b. Every file must be red on its own (a file that already passes asserts nothing new), when the runner takes file args.
  if (redPaths.length > 1 && repo.commands.testTargeted?.includes("{files}")) {
    for (const f of [...files, ...editedAdded]) {
      const one = await checkRedOnBase({ run: deps.shell, cmd: acceptanceCmd(repo, [f.path])!, cwd: integ.path, timeoutMs: repo.commands.test?.timeoutMs, plannedModules });
      if (one.reason === "not_red") return fail(`"${f.path}" passes on base on its own: it tests nothing new (tautological)`, { files, cmd, outputTail: one.outputTail, redClass: "not_red" });
    }
  }

  // 2c. The tests must pass the repo's own static gates wherever the base does: the files are locked afterwards.
  const editedPaths = edited.map((f) => f.path);
  const stat = await staticGateProblems(deps, repo, integ.path, [...paths, ...editedPaths], base, plannedModules);
  if (stat) {
    const fixNote = fixedFiles.changed > 0 ? `\n${autofixNote(repo.commands.lintFix!, fixedFiles.changedPaths)}` : "";
    return fail(`your test files break the repository's ${stat.gate} (\`${stat.cmd}\`):\n${clip(stat.errors, 2000)}${fixNote}`, { files, cmd: stat.cmd, outputTail: stat.errors, redClass: "static" });
  }
  return { ok: true, files: [...files, ...edited], paths: [...paths, ...editedPaths], cmd, red };
}

const GENERIC_SEGMENTS = new Set(["src", "lib", "app", "test", "tests", "unit", "spec", "index", "ts", "tsx", "js", "jsx", "mjs", "py", "the", "e2e", "integration"]);
const pathWords = (p: string) => p.toLowerCase().split(/[\\/._-]+/).filter((w) => w.length > 2 && !GENERIC_SEGMENTS.has(w));

/** Existing tests that look most like the code under test (shared path words), shortest first on ties. */
export function pickExemplarTests(tests: readonly string[], targets: readonly string[], n: number, read?: (p: string) => string | undefined): string[] {
  const words = new Set(targets.flatMap(pathWords));
  const stems = targets.map((t) => t.replace(/\.(m|c)?[jt]sx?$/, "").split("/").pop()!).filter((x) => x.length > 2);
  // A test that already imports a file under change shows how that code is tested here (run 5: navigation.test.ts
  // tests the route tables as plain data, the pattern a node-only tier needs).
  const imports = (t: string) => {
    const text = read?.(t);
    return text ? stems.filter((st) => new RegExp(`from\\s+['"][^'"]*/${st.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}['"]`).test(text)).length : 0;
  };
  return [...tests]
    .filter((t) => !/(^|\/)(e2e|playwright)(\/|$)/i.test(t))
    .map((t) => ({ t, score: pathWords(t).filter((w) => words.has(w)).length + 3 * imports(t) }))
    .sort((a, b) => b.score - a.score || a.t.length - b.t.length || a.t.localeCompare(b.t))
    .slice(0, n)
    .map((x) => x.t);
}

/**
 * The code the spec cited (finding evidence "path:line(-line)"), with line numbers and a little context, merged per
 * file. The spec session already read it; without it the test author re-read the same five files for 40 turns (run 5 R5-2).
 */
export function evidenceExcerpts(root: string, spec: Spec, opts: { pad?: number; maxRangeLines?: number; maxChars?: number } = {}): string {
  const pad = opts.pad ?? 8;
  const maxRange = opts.maxRangeLines ?? 60;
  const maxChars = opts.maxChars ?? 14_000;
  const ranges = new Map<string, Array<[number, number]>>();
  for (const ev of (spec.findings ?? []).flatMap((f) => f.evidence)) {
    const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(ev.replace(/\\/g, "/"));
    if (!m) continue;
    const a = Number(m[2]);
    const b = Math.min(Number(m[3] ?? m[2]), a + maxRange - 1);
    const list = ranges.get(m[1]!) ?? [];
    list.push([Math.max(1, a - pad), b + pad]);
    ranges.set(m[1]!, list);
  }
  const parts: string[] = [];
  let used = 0;
  for (const [file, list] of ranges) {
    const text = readFileIn(root, file);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    list.sort((x, y) => x[0] - y[0]);
    const merged: Array<[number, number]> = [];
    for (const r of list) {
      const last = merged.at(-1);
      if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    const body = merged
      .map(([a, b]) => lines.slice(a - 1, Math.min(b, lines.length)).map((l, i) => `${String(a + i).padStart(4)}| ${l}`).join("\n"))
      .join("\n   ...\n");
    const block = `--- ${file}\n${body}`;
    if (used + block.length > maxChars) {
      parts.push(`--- ${file} (not shown: excerpt budget used up; read it if needed)`);
      continue;
    }
    used += block.length;
    parts.push(block);
  }
  return parts.join("\n\n");
}

const AGENT_SYSTEM = `ROLE: test_author
You write automated ACCEPTANCE TESTS for one software work request, inside the real repository, BEFORE the code is changed. No human is available.
How to work:
1. Read the code each acceptance criterion names: grep for its labels / names / routes, read the lines around each hit. Read the example tests.
2. Write NEW test files with the write tool, in the test directory, copying the example tests' style exactly (imports, path aliases, helpers, typing, environment).
3. Run your tests with the command you are given. They must FAIL now with an ASSERTION failure (expected X, got Y). A syntax error, a bad import or a missing file is the WRONG red: fix it.
4. Run the typecheck / lint commands you are given and fix every error in YOUR files.
5. Call submit_result with the paths of your test files. The factory re-runs every check; if it answers NOT accepted, fix the problems and submit again.
Rules:
- Every acceptance criterion AC-n has at least one test whose NAME starts with its id, e.g. it('AC-1 shows all bills', ...). Do not invent extra behaviour.
- Assert the NEW behaviour the spec asks for, with concrete inputs and exact expected outputs. Never assert today's behaviour; a criterion that only says something stays unchanged cannot fail today: test the new behaviour instead.
- Import the real code under test (the files the criterion names) with its real export names: open the file and check before importing. You may import exactly the paths listed under "Files the change will create" even though they do not exist yet.
- Test only what runs in the repository's test environment (if the unit tests run in plain node, test pure functions/config/route data, not rendered DOM).
- Prefer calling real functions over regex checks on source text; never read a file that does not exist. A source-text check must not depend on layout (line breaks, indentation, line-start anchors): match tokens with \\s* between them.
- Assert ONLY what the criterion says; a correct change must pass without breaking unrelated existing behaviour.
- Create NEW test files only; never modify existing files or source code.
- If a criterion CANNOT be tested in this repository's test setup (e.g. it needs a rendered screen and the tests cannot render UI), do not keep trying: call submit_result with files: [] and untestable: [{ac, why, suggestion}] (suggest a testable restatement). The criterion goes back to the spec writer.
- Read files with read / grep / outline (not bash cat / sed); use bash only to run tests and checks. Do not re-read code already shown to you in the task.
- No network, no randomness, no sleeping, no secrets.`;

/** The test author as a pi session: it reads the code, writes and runs its tests, and submits; the factory verifies in-session. */
async function authorTestsWithAgent(
  ctx: VerifyCtx,
  wo: { id: string; title: string; intent: string },
  model: ModelRef,
  cmdExample: string,
): Promise<{
  verified?: Extract<VerifiedTests, { ok: true }>;
  untestable?: Array<{ ac: string; why: string; suggestion?: string }>;
  reason?: string;
  /** The session was cut off by the provider/network (not by a rejected test): says nothing about the tests. */
  transient?: boolean;
  lastAttempt?: Omit<TestAttempt, "reason">;
  usage: { tokensIn: number; tokensOut: number; usd: number };
  model: string;
}> {
  const { deps, repo, spec, integ, existing } = ctx;
  const cfg = deps.config.authoring;
  const modelName = `${model.provider}/${model.id}`;
  const existingTests = existing.filter((f) => isTestPath(f, repo.map.testDirs));
  const exemplars = pickExemplarTests(existingTests, ctx.targets, cfg.exemplars, (p) => readFileIn(integ.path, p));
  const domNote = domTestingNote(hasDomTesting(integ.path));
  const exemplarText = exemplars
    .map((p) => {
      const t = readFileIn(integ.path, p);
      return t ? `--- ${p}\n${clip(t, cfg.exemplarMaxChars)}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
  const staticCmds = (["typecheck", "lint"] as const)
    .map((g) => repo.commands[g]?.cmd)
    .filter((c): c is string => !!c);
  const notes = humanNotesBlock(deps, wo.id);
  const d = ctx.delta;
  const deltaBlock = d
    ? [
        "# AMENDMENT MODE: this work order was amended after its first tests (and maybe code) were committed",
        "The code in this tree ALREADY implements the earlier criteria. Do not test them again.",
        d.added.length ? `- Write NEW test files ONLY for the new criteria: ${d.added.join(", ")}. They must FAIL now, on the code as it is in this tree.` : "- There are no new criteria: write no new test file.",
        d.keptFiles.length ? `- Locked tests of kept criteria (${d.kept.join(", ")}), do not touch: ${d.keptFiles.join(", ")}` : "",
        d.removed.length ? `- Removed criteria: ${d.removed.join(", ")}.${d.deleted.length ? ` Their test files were already deleted: ${d.deleted.join(", ")}.` : ""}` : "",
        d.mixed.length ? `- EDIT these files: delete only the tests of the removed criteria (${d.removed.join(", ")}), keep every other test unchanged: ${d.mixed.join(", ")}` : "",
        "- Submit the paths of your new files plus every file you edited.",
      ]
        .filter(Boolean)
        .join("\n")
    : undefined;
  const goal = [
    `# Work request\nTitle: ${wo.title}\n${clip(wo.intent, 4000)}`,
    ...(deltaBlock ? [deltaBlock] : []),
    ...(notes ? [notes] : []),
    `# Spec\n${specText(d ? d.fullSpec : spec)}`,
    ...(spec.findings?.length ? [`# Verified facts about the code\n${spec.findings.map((f) => `- ${f.question} -> ${f.answer}${f.evidence.length ? ` (evidence: ${f.evidence.join(", ")})` : ""}`).join("\n")}`] : []),
    ...(spec.affectedAreas.length ? [`# Files the change will edit\n${spec.affectedAreas.join("\n")}`] : []),
    ...((() => {
      const ex = evidenceExcerpts(integ.path, spec);
      return ex ? [`# Code the spec cites (verified excerpts with line numbers; do not re-read these lines)\n${ex}`] : [];
    })()),
    ...(spec.newFiles?.length ? [`# Files the change will create (they do NOT exist yet; you may import exactly these paths)\n${spec.newFiles.join("\n")}`] : []),
    [
      "# Test setup",
      `- run your tests with: ${cmdExample.replace("{files}", "<your test files>")}`,
      ...(staticCmds.length ? [`- static checks your files must pass: ${staticCmds.join("  |  ")}`] : []),
      ...(repo.commands.lintFix ? [`- the factory runs this auto-fix on your files before checking: ${repo.commands.lintFix.replace("{files}", "<your files>")}`] : []),
      `- test directories: ${repo.map.testDirs.join(", ") || "test/"}`,
      ...(domNote ? [`- ${domNote}`] : []),
      `- at most ${deps.config.testAuthor.maxFiles} files, each at most ${deps.config.testAuthor.maxFileChars} characters`,
    ].join("\n"),
    ...(exemplarText ? [`# Example tests from this repository (copy their style, imports and environment)\n${exemplarText}`] : []),
    ...(repo.brief ? [`# Repository brief\n${repo.brief}`] : []),
  ];
  const retry = retryBlock(deps, wo.id);
  if (retry) goal.push(`# Earlier sessions\n${retry}`);

  let verified: Extract<VerifiedTests, { ok: true }> | undefined;
  let lastAttempt: Omit<TestAttempt, "reason"> | undefined;
  let untestable: Array<{ ac: string; why: string; suggestion?: string }> | undefined;
  const whitelist = [...new Set([...repo.map.testDirs.map((d) => `${d.replace(/\\/g, "/").replace(/\/+$/, "")}/**`), "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "test/**", "tests/**"])];
  const task: WorkerTask = {
    id: "test_author",
    cwd: integ.path,
    mode: "author",
    goal: goal.join("\n\n"),
    systemPrompt: AGENT_SYSTEM,
    tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
    filesWhitelist: whitelist,
    protectedFiles: existingTests.filter((p) => !d?.mixed.includes(p)).map((p) => p.replace(/[*?]/g, "?")),
    budget: { maxTurns: cfg.maxTurns, maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs },
    retry: { maxRetries: deps.config.worker.providerRetries, baseDelayMs: deps.config.worker.providerRetryBaseMs },
    ...(repo.commands.lintFile ? { editCheckCmd: repo.commands.lintFile } : {}),
    exploreNudgeAt: Math.max(8, Math.floor(cfg.maxTurns * 0.3)),
    submit: {
      label: "Submit acceptance tests",
      description: "Finish: submit the NEW test files you wrote (repo-relative paths). The factory runs them and the static checks; problems come back to you.",
      guidelines: ["Only submit after you ran your tests and saw them fail with assertion failures."],
      parameters: Type.Object({
        files: Type.Array(Type.String({ description: "Repo-relative path of a test file you wrote" }), { description: "Your new test files" }),
        notes: Type.Optional(Type.String({ description: "One sentence on what the tests cover" })),
        untestable: Type.Optional(
          Type.Array(
            Type.Object({
              ac: Type.String({ description: "AC id, e.g. AC-4" }),
              why: Type.String({ description: "Why it cannot be tested in this repository's test setup" }),
              suggestion: Type.Optional(Type.String({ description: "A testable restatement of the criterion" })),
            }),
            { description: "ONLY when criteria cannot be tested here: submit with files: [] and list them" },
          ),
        ),
      }),
      check: async (payload) => {
        const p = payload as { files?: unknown; untestable?: Array<{ ac?: unknown; why?: unknown; suggestion?: unknown }> };
        const list = Array.isArray(p.files) ? p.files.map(String) : [];
        if (list.length === 0 && Array.isArray(p.untestable) && p.untestable.length > 0) {
          const ids = new Set(spec.acceptance.map((a) => a.id));
          const items = p.untestable.map((u) => ({ ac: String(u.ac ?? ""), why: String(u.why ?? "").trim(), ...(u.suggestion ? { suggestion: String(u.suggestion) } : {}) }));
          const bad = items.filter((u) => !ids.has(u.ac) || u.why.length < 10);
          if (bad.length) return [`untestable: every entry needs a real criterion id (${[...ids].join(", ")}) and a reason (at least a sentence)`];
          untestable = items;
          return [];
        }
        if (list.length === 0) return ["files is empty: list the test files you wrote (or, if criteria cannot be tested here, submit files: [] with untestable)"];
        const raw: TestFile[] = [];
        const missing: string[] = [];
        for (const f of list) {
          const rel = f.replace(/\\/g, "/").replace(/^\.\//, "");
          const content = readFileIn(integ.path, rel);
          if (content === undefined) missing.push(`"${rel}" does not exist: write it first`);
          else raw.push({ path: rel, content });
        }
        if (missing.length) return missing;
        const v = await verifyAuthoredTests(ctx, raw, { resetOnFail: false });
        if (v.ok) {
          verified = v;
          return [];
        }
        verified = undefined;
        lastAttempt = v.attempt;
        deps.log(`test author ${wo.id}: in-session check rejected: ${clip(v.reason, 200)}`);
        const advice = retryAdvice(v.reason, v.attempt.redClass);
        return [clip(v.reason, 3000), ...(advice ? [`What to do: ${advice}`] : [])];
      },
    },
  };
  const n = deps.store.listAttempts(wo.id, { taskId: "test_author" }).length + 1;
  const transcriptPath = path.join(deps.paths.transcriptsDir, wo.id, "test_author", `session-${n}.jsonl`);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  deps.log(`test author ${wo.id}: agent session with ${modelName}`);
  const r = await deps.worker(task, model, { agentDir: deps.paths.agentDir, transcriptPath });
  const usage = { tokensIn: r.metrics.tokensIn, tokensOut: r.metrics.tokensOut, usd: r.metrics.costUsd };
  if (r.authored !== undefined && verified) return { verified, usage, model: modelName };
  if (r.authored !== undefined && untestable) return { untestable, usage, model: modelName };
  const why = r.lastRejection?.length ? `last check: ${r.lastRejection.join("; ")}` : r.error ? `error: ${clip(r.error, 300)}` : "no accepted submit";
  const transient = TRANSIENT_FAILURES.has(r.failure);
  return { reason: `test author session ended without accepted tests (${r.status}${r.failure !== "none" ? `/${r.failure}` : ""}; ${r.metrics.turns} turns): ${why}`, ...(transient ? { transient } : {}), lastAttempt, usage, model: modelName };
}

/** Provider/network failures: the attempt says nothing about the tests, so it does not use the retry budget. */
const TRANSIENT_FAILURES: ReadonlySet<string> = new Set(["provider_network", "provider_server_error", "provider_rate_limit"]);
/** Consecutive transient attempts allowed before they count again (a lasting outage still escalates). */
export const MAX_FREE_TRANSIENT = 4;

/** Trailing run of tests_invalid events marked transient (stops at the first other test-author outcome). */
export function trailingTransient(events: ReadonlyArray<{ type: string; payload: unknown }>): number {
  let n = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== "tests_invalid") {
      if (e.type === "resume" || e.type === "spec_approved" || e.type === "tests_authored") break;
      continue;
    }
    if ((e.payload as { transient?: unknown } | null)?.transient !== true) break;
    n++;
  }
  return n;
}

export const testAuthorStage: Stage = async ({ deps, wo, repo }): Promise<StageResult> => {
  const escalate = (reason: string, usage?: StageResult["usage"]): StageResult => ({ type: "escalate", payload: { reason }, usage });
  try {
    const specArt = deps.store.getArtifact<Spec>(wo.id, ARTIFACT.spec, undefined, { schema: SpecSchema });
    if (!specArt) return escalate("test author: no spec artifact for this work order");
    const spec = specArt.body;

    if (acceptanceCmd(repo, ["probe.test"]) === undefined) return escalate("repo has no test command");

    const roles = resolveRoles(deps.models, deps.config).testAuthor;
    if (roles.length === 0) return escalate("test author model failed: no test_author model configured");

    const integ = ensureIntegration(deps, wo, repo);
    // Amendment: tests (and maybe code) for an earlier approved spec are committed. Keep them; author only the delta.
    const prevAcc = deps.store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)?.body;
    const specDelta = prevAcc && prevAcc.specVersion !== specArt.version ? specDeltaFor(deps, wo.id, specArt.version) : undefined;
    let delta: DeltaMode | undefined;
    let authorSpec = spec;
    if (prevAcc && specDelta) {
      resetTo(integ, "HEAD");
      const removed = new Set(specDelta.removed);
      const keptIds = new Set(specDelta.kept);
      const keptFiles: string[] = [];
      const mixed: string[] = [];
      const deleted: string[] = [];
      for (const f of prevAcc.files) {
        const text = readFileIn(integ.path, f);
        if (text === undefined) {
          deleted.push(f); // deleted by an earlier attempt of this amendment
          continue;
        }
        const ids = acIdsInText(text);
        const hasRemoved = ids.some((id) => removed.has(id));
        const hasKept = ids.some((id) => keptIds.has(id));
        if (hasRemoved && !hasKept) {
          fs.rmSync(path.join(integ.path, f), { force: true });
          deleted.push(f);
        } else if (hasRemoved) mixed.push(f);
        else keptFiles.push(f);
      }
      if (leftovers(integ.path).length > 0) commitAll(integ.path, `factory: drop acceptance tests of removed criteria (${specDelta.removed.join(", ")}) for ${wo.id}`);
      const added = new Set(specDelta.added);
      authorSpec = { ...spec, acceptance: spec.acceptance.filter((a) => added.has(a.id)) };
      delta = { fullSpec: spec, added: specDelta.added, removed: specDelta.removed, kept: specDelta.kept, keptFiles, mixed, deleted, redOn: headSha(integ.path) };
      deps.log(`test author ${wo.id}: amendment mode on ${delta.redOn.slice(0, 8)}: new tests for ${delta.added.join(", ") || "(none)"}; keep ${keptFiles.join(", ") || "-"}; edit ${mixed.join(", ") || "-"}; deleted ${deleted.join(", ") || "-"}`);
      if (keptFiles.length === 0 && mixed.length === 0 && authorSpec.acceptance.length === 0) return escalate("amendment removed every acceptance criterion: nothing is left to build or test (cancel the work order instead)");
    } else {
      // The tests must be authored on exactly the base tree: drop anything a previous attempt (or a resumed run) left behind.
      resetToBase(integ);
    }
    const existing = trackedFiles(integ.path);
    // Static gate status of the pristine base (measured once): authored tests are judged against it below.
    const base = await baseGateStatus(deps, wo.id, repo, integ.path, integ.baseSha);
    const aliases = loadAliases((rel) => readFileIn(integ.path, rel), existing.filter((f) => !f.includes("/")));
    const targets = [...spec.affectedAreas, ...(spec.newFiles ?? []), ...(spec.findings ?? []).flatMap((f) => f.evidence.map((e) => e.replace(/:\d+(?:-\d+)?$/, "")))].filter((t) => !isTestPath(t, repo.map.testDirs));
    const ctx: VerifyCtx = { deps, repo, spec: authorSpec, integ, existing, aliases, targets, base, woId: wo.id, ...(delta ? { delta } : {}) };
    const resetAfterFail = () => resetTo(integ, delta?.redOn ?? integ.baseSha);

    const retries = deps.store.listEvents(wo.id).filter((e) => e.type === "tests_invalid").length;
    const primary = roles[retries % roles.length]!;
    const fallbackModels = roles.filter((m) => m !== primary);
    const cmdExample = repo.commands.testTargeted ?? repo.commands.test?.cmd ?? "(unknown)";

    // 3. Keep only the authored files, commit them on the integration branch (every candidate inherits them).
    const accept = (v: Extract<VerifiedTests, { ok: true }>, model: string, usage: StageResult["usage"], notes?: string): StageResult => {
      dropRunSideEffects(integ, new Set(v.paths));
      const commitSha = commitAll(integ.path, `factory: acceptance tests for ${wo.id}${delta ? ` (amendment: ${delta.added.join(", ") || "removals only"})` : ""}`) ?? headSha(integ.path);
      deps.store.putArtifact(wo.id, TEST_ATTEMPT_ARTIFACT, { files: v.files, cmd: v.cmd, outputTail: v.red.outputTail, redClass: v.red.reason, model, notes });
      // Amendment: the locked set is kept + edited + new files, and its command runs all of them.
      const files = delta ? [...new Set([...delta.keptFiles, ...delta.mixed, ...v.paths])] : v.paths;
      const cmd = delta ? (acceptanceCmd(repo, files) ?? v.cmd) : v.cmd;
      const body: AcceptanceTestsArtifact = {
        files,
        cmd,
        specVersion: specArt.version,
        commitSha,
        redEvidence: v.red.outputTail,
        ...(delta
          ? { delta: { added: delta.added, removed: delta.removed, kept: delta.kept, deletedFiles: delta.deleted, editedFiles: v.paths.filter((p) => delta.mixed.includes(p)), newFiles: v.files.filter((f) => !delta.mixed.includes(f.path) || acIdsInText(f.content).some((id) => delta.added.includes(id))).map((f) => f.path), redOn: delta.redOn } }
          : {}),
      };
      deps.store.putArtifact(wo.id, ARTIFACT.acceptanceTests, body);
      return { type: "tests_authored", payload: { testFiles: files }, actor: "model", usage };
    };

    // Amendment with nothing to write (no new criteria, no mixed files): the kept tests are the new locked set.
    if (delta && delta.added.length === 0 && delta.mixed.length === 0) {
      const none = { ok: true, reason: "assertion", detail: "no new criteria", exitCode: null, outputTail: "(the amendment removed criteria only; kept tests stay locked)" } as unknown as RedOnBaseResult;
      return accept({ ok: true, files: [], paths: [], cmd: acceptanceCmd(repo, delta.keptFiles)!, red: none }, "none", undefined);
    }

    if (deps.config.authoring.tests === "agent") {
      const out = await authorTestsWithAgent(ctx, wo, primary, cmdExample);
      recordUsage(deps, wo.id, "test_author", out.model, out.usage, out.verified ? "passed" : "failed");
      if (out.verified) return accept(out.verified, out.model, out.usage);
      if (out.untestable) {
        resetAfterFail();
        const reason = `the test author reports ${out.untestable.length} criterion/criteria that cannot be tested in this repository's test setup: ${out.untestable.map((u) => u.ac).join(", ")}`;
        deps.log(`test author ${wo.id}: ${reason}; back to the spec`);
        return { type: "tests_untestable", payload: { reason, criteria: out.untestable }, actor: "model", usage: out.usage };
      }
      resetAfterFail();
      deps.store.putArtifact(wo.id, TEST_ATTEMPT_ARTIFACT, { ...(out.lastAttempt ?? { files: [] }), reason: out.reason, model: out.model });
      const free = out.transient && trailingTransient(deps.store.listEvents(wo.id)) < MAX_FREE_TRANSIENT;
      if (free) deps.log(`test author ${wo.id}: provider/network failure; retrying without using the retry budget`);
      return { type: "tests_invalid", payload: { reason: out.reason!, ...(free ? { transient: true } : {}) }, actor: "model", usage: out.usage };
    }

    // Look before writing: a read-only scout finds the real files and lines (reused on retries of the same spec).
    const scout = await scoutRepo(deps, {
      woId: wo.id,
      stage: "test_author",
      cwd: integ.path,
      key: `spec v${specArt.version} @ ${integ.baseSha}`,
      question: testScoutQuestion(wo, authorSpec),
    });

    const llm = deps.config.llm;
    const res = await deps.llm.completeJson({
      stage: "test_author",
      model: primary,
      fallbackModels,
      system: SYSTEM,
      user: buildPrompt(deps, wo, repo, authorSpec, integ, existing, cmdExample, scout),
      schema: ModelOutput(deps.config.testAuthor.maxFiles),
      schemaDescription: SCHEMA_DESCRIPTION,
      maxRepairs: llm.maxRepairs,
      timeoutMs: llm.timeoutMs,
      temperature: llm.temperature,
      maxTokens: llm.maxTokens,
    });
    recordUsage(deps, wo.id, "test_author", res.model, res.usage, res.ok ? "passed" : "failed");
    if (!res.ok) {
      const msg = `test author model failed: ${res.error.kind}: ${clip(res.error.message, 300)}`;
      // Unusable output from a weak model is a retryable test failure (rotates the model); infrastructure failures are not.
      if (res.error.kind === "invalid_json" || res.error.kind === "schema") return { type: "tests_invalid", payload: { reason: msg }, actor: "model", usage: res.usage };
      return escalate(msg, res.usage);
    }
    const usage = res.usage;
    const v = await verifyAuthoredTests(ctx, res.value.files, { resetOnFail: true });
    if (!v.ok) {
      deps.store.putArtifact(wo.id, TEST_ATTEMPT_ARTIFACT, { ...v.attempt, reason: v.reason, model: res.model, notes: res.value.notes });
      return { type: "tests_invalid", payload: { reason: v.reason }, actor: "model", usage };
    }
    return accept(v, res.model, usage, res.value.notes);
  } catch (e) {
    return escalate(`test author crashed: ${(e as Error).message}`);
  }
};
