import { learningsFor } from "./memory.ts";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { checkRedOnBase } from "../gates/red.ts";
import { checkScope, normalizeRepoPath } from "../gates/scopeGate.ts";
import { SpecSchema, type RepoConfig, type Spec } from "../schemas/index.ts";
import { commitAll, headSha, leftovers } from "../vcs/hygiene.ts";
import { tryGit } from "../vcs/util.ts";
import { clip, ensureIntegration, humanNotesBlock, lastEvent, recordUsage, type Integration } from "./common.ts";
import { resolveRoles } from "./config.ts";
import { buildContextPack } from "./context.ts";
import { acceptanceCmd, baseGateStatus, type BaseGates, type StaticGateName } from "./gatedefs.ts";
import { scoutRepo, type ScoutReport } from "./scout.ts";
import { loadAliases, repoPathRefs, resolveImports, treeFromFiles, underAny, type AliasRule } from "./testrefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type PipelineDeps, type Stage, type StageResult } from "./types.ts";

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
  tryGit(integ.path, ["reset", "-q", "--hard", integ.baseSha]);
  tryGit(integ.path, ["clean", "-fdq"]);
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
    // The tests must be authored on exactly the base tree: drop anything a previous attempt (or a resumed run) left behind.
    resetToBase(integ);
    const existing = trackedFiles(integ.path);
    // Static gate status of the pristine base (measured once): authored tests are judged against it below.
    const base = await baseGateStatus(deps, wo.id, repo, integ.path, integ.baseSha);
    const aliases = loadAliases((rel) => readFileIn(integ.path, rel), existing.filter((f) => !f.includes("/")));
    const targets = [...spec.affectedAreas, ...(spec.newFiles ?? []), ...(spec.findings ?? []).flatMap((f) => f.evidence.map((e) => e.replace(/:\d+(?:-\d+)?$/, "")))].filter((t) => !isTestPath(t, repo.map.testDirs));

    const retries = deps.store.listEvents(wo.id).filter((e) => e.type === "tests_invalid").length;
    const primary = roles[retries % roles.length]!;
    const fallbackModels = roles.filter((m) => m !== primary);
    const cmdExample = repo.commands.testTargeted ?? repo.commands.test?.cmd ?? "(unknown)";

    // Look before writing: a read-only scout finds the real files and lines (reused on retries of the same spec).
    const scout = await scoutRepo(deps, {
      woId: wo.id,
      stage: "test_author",
      cwd: integ.path,
      key: `spec v${specArt.version} @ ${integ.baseSha}`,
      question: testScoutQuestion(wo, spec),
    });

    const llm = deps.config.llm;
    const res = await deps.llm.completeJson({
      stage: "test_author",
      model: primary,
      fallbackModels,
      system: SYSTEM,
      user: buildPrompt(deps, wo, repo, spec, integ, existing, cmdExample, scout),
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
    const putAttempt = (a: TestAttempt) => deps.store.putArtifact(wo.id, TEST_ATTEMPT_ARTIFACT, { ...a, model: res.model, notes: res.value.notes });
    const invalid = (reason: string, a: Omit<TestAttempt, "reason">): StageResult => {
      putAttempt({ ...a, reason });
      return { type: "tests_invalid", payload: { reason }, actor: "model", usage };
    };

    // 1. Harness checks, before anything touches the disk.
    const check = checkTestFiles({ files: res.value.files, spec, testDirs: repo.map.testDirs, existing, maxFileChars: deps.config.testAuthor.maxFileChars, aliases, targets });
    if (!check.ok) return invalid(`harness check failed: ${check.violations.join("; ")}`, { files: res.value.files });
    const files = check.files;
    const paths = files.map((f) => f.path);

    // 2. Write them on the integration worktree (pristine base) and require "red for the right reason".
    for (const f of files) {
      const abs = path.join(integ.path, f.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content);
    }
    const cmd = acceptanceCmd(repo, paths)!;
    const tree = treeFromFiles(existing);
    const plannedModules = new Set(files.flatMap((f) => resolveImports(f.content, f.path, tree, aliases, new Set(spec.newFiles ?? [])).filter((i) => i.planned).map((i) => i.spec)));
    const red = await checkRedOnBase({ run: deps.shell, cmd, cwd: integ.path, timeoutMs: repo.commands.test?.timeoutMs, plannedModules });
    if (!red.ok) {
      resetToBase(integ);
      return invalid(`${red.detail}\n${clip(red.outputTail, 1500)}`, { files, cmd, outputTail: red.outputTail, redClass: red.reason });
    }

    // 2b. Every file must be red on its own (a file that already passes asserts nothing new), when the runner takes file args.
    if (files.length > 1 && repo.commands.testTargeted?.includes("{files}")) {
      for (const f of files) {
        const one = await checkRedOnBase({ run: deps.shell, cmd: acceptanceCmd(repo, [f.path])!, cwd: integ.path, timeoutMs: repo.commands.test?.timeoutMs, plannedModules });
        if (one.reason === "not_red") {
          resetToBase(integ);
          return invalid(`"${f.path}" passes on base on its own: it tests nothing new (tautological)`, { files, cmd, outputTail: one.outputTail, redClass: "not_red" });
        }
      }
    }

    // 2c. The tests must pass the repo's own static gates (typecheck, lint) wherever the base does: the files are locked
    // afterwards, so a type/lint error in them would fail every candidate's required gates forever.
    const stat = await staticGateProblems(deps, repo, integ.path, paths, base, plannedModules);
    if (stat) {
      resetToBase(integ);
      return invalid(`your test files break the repository's ${stat.gate} (\`${stat.cmd}\`):\n${clip(stat.errors, 2000)}`, { files, cmd: stat.cmd, outputTail: stat.errors, redClass: "static" });
    }

    // 3. Keep only the authored files, commit them on the integration branch (every candidate inherits them).
    dropRunSideEffects(integ, new Set(paths));
    const commitSha = commitAll(integ.path, `factory: acceptance tests for ${wo.id}`) ?? headSha(integ.path);
    putAttempt({ files, cmd, outputTail: red.outputTail, redClass: red.reason });
    const body: AcceptanceTestsArtifact = { files: paths, cmd, specVersion: specArt.version, commitSha, redEvidence: red.outputTail };
    deps.store.putArtifact(wo.id, ARTIFACT.acceptanceTests, body);
    return { type: "tests_authored", payload: { testFiles: paths }, actor: "model", usage };
  } catch (e) {
    return escalate(`test author crashed: ${(e as Error).message}`);
  }
};
