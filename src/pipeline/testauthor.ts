import { learningsFor } from "./memory.ts";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { checkRedStable } from "../gates/red.ts";
import { checkScope, normalizeRepoPath } from "../gates/scopeGate.ts";
import { SpecSchema, type RepoConfig, type Spec } from "../schemas/index.ts";
import { commitAll, headSha, leftovers } from "../vcs/hygiene.ts";
import { tryGit } from "../vcs/util.ts";
import { clip, ensureIntegration, lastEvent, recordUsage, repoShell, type Integration } from "./common.ts";
import { maxTokensFor, resolveRoles } from "./config.ts";
import { buildContextPack } from "./context.ts";
import { acceptanceCmdFor } from "./gatedefs.ts";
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
- The tests must FAIL right now on the current code with an ASSERTION failure (expected X, got Y). They must not fail because of a syntax error, a missing file, or a bad import.
- Import code under test from modules that ALREADY EXIST, with their real relative paths and export names from the repository context. Never import modules that do not exist yet. Do not create or edit source files.
- Create NEW test files only. Never reuse the name of an existing file. Put them in the existing test directory.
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
}
export interface HarnessCheckResult {
  ok: boolean;
  /** Every violation; unnamed-AC and vacuous ones carry their stable prefix ("unnamed AC:", "vacuous:"). */
  violations: string[];
  /** The same violations grouped by cause, without prefixes (see `composeReason`). */
  byKind: { harness: string[]; unnamed: string[]; vacuous: string[] };
  /** Normalised files (only meaningful when ok). */
  files: TestFile[];
}

/** Deterministic, side-effect free checks on the model's files. Nothing has been written when this runs. */
export function checkTestFiles(input: HarnessCheckInput): HarnessCheckResult {
  const violations: string[] = [];
  const existingLower = new Set(input.existing.map((f) => f.toLowerCase()));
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
  }
  const byKind: Record<"harness" | "unnamed" | "vacuous", string[]> = { harness: [...violations], unnamed: [], vacuous: [] };
  const recognised = files.filter((f) => detectFramework(f) !== undefined);
  const unrecognised = files.filter((f) => detectFramework(f) === undefined);
  for (const ac of input.spec.acceptance) {
    const mention = new RegExp(`(?<![\\w-])${ac.id}(?!\\d)`);
    const named = recognised.some((f) => hasNamedTest(f, ac.id)) || unrecognised.some((f) => mention.test(f.content));
    if (named) continue;
    // With a recognised framework a bare mention (comment, string in a body) is not a test; an unknown stack keeps the lenient check.
    if (recognised.length === 0) {
      byKind.unnamed.push(`acceptance criterion ${ac.id} has no test: add a test whose name starts with "${ac.id}"`);
    } else {
      const mentioned = files.some((f) => mention.test(f.content));
      byKind.unnamed.push(`acceptance criterion ${ac.id} has no test ${mentioned ? "NAMED for it (the id only appears inside a body or comment)" : "at all"}: add a test whose name starts with "${ac.id}", e.g. test("${ac.id} <behaviour>", ...)`);
    }
  }
  for (const f of recognised) {
    const v = vacuousReason(f);
    if (v) byKind.vacuous.push(`"${f.path}" ${v}`);
  }
  const all = [...byKind.harness, ...byKind.unnamed.map((v) => `${REJECTION_PREFIX.unnamed} ${v}`), ...byKind.vacuous.map((v) => `${REJECTION_PREFIX.vacuous} ${v}`)];
  return { ok: all.length === 0, violations: all, byKind, files };
}

/** Stable reason prefixes: the escalation / E0 reports group `tests_invalid` reasons by these. */
export const REJECTION_PREFIX = {
  harness: "harness check failed:",
  unnamed: "unnamed AC:",
  vacuous: "vacuous:",
  flaky: "flaky:",
  red: "not red:",
  model: "test author model failed:",
} as const;
export type RejectionKind = keyof typeof REJECTION_PREFIX;

/** Join violations into one reason: segments (one per kind) separated by " | ", each starting with its stable prefix. */
export function composeReason(byKind: HarnessCheckResult["byKind"]): string {
  const seg: string[] = [];
  if (byKind.harness.length) seg.push(`${REJECTION_PREFIX.harness} ${byKind.harness.join("; ")}`);
  if (byKind.unnamed.length) seg.push(`${REJECTION_PREFIX.unnamed} ${byKind.unnamed.join("; ")}`);
  if (byKind.vacuous.length) seg.push(`${REJECTION_PREFIX.vacuous} ${byKind.vacuous.join("; ")}`);
  return seg.join(" | ");
}

/** Number of rejected attempts per kind, from the `reason` strings of the tests_invalid events (an attempt counts once per kind it shows). */
export function rejectionCounts(reasons: readonly string[]): Record<RejectionKind, number> {
  const counts = { harness: 0, unnamed: 0, vacuous: 0, flaky: 0, red: 0, model: 0 } as Record<RejectionKind, number>;
  for (const r of reasons) {
    const clean = r.split("\n")[0] ?? "";
    for (const k of Object.keys(REJECTION_PREFIX) as RejectionKind[]) {
      const p = REJECTION_PREFIX[k];
      if (clean.startsWith(p) || clean.includes(` | ${p}`)) counts[k]++;
    }
  }
  return counts;
}

export function formatRejectionCounts(counts: Record<RejectionKind, number>): string {
  const parts = (Object.keys(counts) as RejectionKind[]).filter((k) => counts[k] > 0).map((k) => `${k}=${counts[k]}`);
  return parts.length ? `[rejections so far: ${parts.join(", ")}]` : "";
}

type Framework = "js" | "py" | "go" | "rust";

/** Recognise a test file's framework from its extension and content; undefined = unknown stack (lenient checks only). */
export function detectFramework(f: TestFile): Framework | undefined {
  const ext = /\.([A-Za-z0-9]+)$/.exec(f.path)?.[1]?.toLowerCase() ?? "";
  const c = f.content;
  if (["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"].includes(ext) && /\b(?:test|it)(?:\.\w+)*\s*\(\s*["'`]/.test(c)) return "js";
  if (ext === "py" && /^[ \t]*(?:async\s+)?def\s+test\w*\s*\(/m.test(c)) return "py";
  if (ext === "go" && /\bfunc\s+Test\w*\s*\(\s*\w+\s+\*testing\.T/.test(c)) return "go";
  if (ext === "rs" && /#\[(?:\w+::)*test\b/.test(c)) return "rust";
  return undefined;
}

const AC_NUM = (id: string): string | undefined => /(\d+)$/.exec(id)?.[1]?.replace(/^0+(?=\d)/, "");

/** Does `f` contain a test whose NAME (title string / function name / docstring) carries the criterion id? */
export function hasNamedTest(f: TestFile, id: string): boolean {
  const n = AC_NUM(id);
  const fw = detectFramework(f);
  if (n === undefined || fw === undefined) return false;
  const c = f.content;
  const titleStart = new RegExp(`^[\\s\\[(#]*ac[-_ ]?0*${n}(?!\\d)`, "i");
  const titleAny = new RegExp(`(?<![A-Za-z0-9])ac[-_ ]?0*${n}(?!\\d)`, "i");
  if (fw === "js") {
    const re = /\b(?:test|it|describe|suite|specify)(?:\.\w+)*\s*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*?)\1/g;
    for (const m of c.matchAll(re)) if (titleStart.test(m[2]!)) return true;
    return false;
  }
  if (fw === "py") {
    if (new RegExp(`\\bdef\\s+test_*ac_?0*${n}(?!\\d)`, "i").test(c)) return true;
    if (new RegExp(`\\bclass\\s+Test_*ac_?0*${n}(?!\\d)`, "i").test(c)) return true;
    const re = /\bdef\s+test\w*\s*\([^)]*\)[^:\n]*:[ \t]*\r?\n?\s*[rRuU]?("""|'''|"|')([\s\S]*?)\1/g;
    for (const m of c.matchAll(re)) if (titleAny.test(m[2]!)) return true;
    return false;
  }
  if (fw === "go") {
    if (new RegExp(`\\bfunc\\s+Test_*ac_?0*${n}(?!\\d)`, "i").test(c)) return true;
    for (const m of c.matchAll(/\.Run\(\s*"((?:\\.|[^"\\])*)"/g)) if (titleStart.test(m[1]!)) return true;
    return false;
  }
  return new RegExp(`\\bfn\\s+(?:test_)?ac_?0*${n}(?!\\d)`, "i").test(c);
}

/** Drop comment lines and block comments (assertion words inside comments must not count). */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*(?:\/\/|#).*$/gm, "");
}

const IMPORT_LINE = /^\s*(?:import\b|from\b|use\b|package\b|(?:const|let|var)\s+[\w${},\s:]+=\s*require\()/;
const ASSERT_LINE: RegExp[] = [
  /\bassert\w*\s*(?:[.(!]|\s+[^\s=,])/,
  /\bexpect\s*[(!]/,
  /\.should\b|\bshould[.(]/,
  /\.(?:to|not)[A-Z]\w*\s*\(/,
  /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\b/,
  /\bt\.(?:ok|is|not|equal|deepEqual|same|true|false|truthy|falsy|throws|notThrows|throwsAsync|snapshot|pass|fail)\s*\(/,
  /\bpanic!|\bunreachable!/,
  /\bpytest\.raises|\bself\.assert|\.(?:throws|rejects|doesNotThrow|doesNotReject)\b|\brequire\.\w+\s*\(|\bverify\w*\s*\(/,
];
const LIT = `(true|false|True|False|\\d+(?:\\.\\d+)?|"[^"\\\\]*"|'[^'\\\\]*')`;
const LINE_END = `(?:\\)\\s*)*[;,]?\\s*(?:\\/\\/.*)?$`;
const TRIVIAL_LINE: RegExp[] = [
  new RegExp(`\\bassert\\w*(?:\\.\\w+)?\\s*!?\\s*\\(\\s*(?:true|True|1|!0)\\s*(?:,\\s*(?:"[^"]*"|'[^']*'))?\\s*\\)\\s*${LINE_END}`),
  new RegExp(`\\bexpect\\s*\\(\\s*(?:true|1|!0)\\s*\\)\\s*\\.\\s*(?:toBe(?:Truthy|Defined)?|toEqual)\\s*\\(\\s*(?:true|1)?\\s*\\)\\s*${LINE_END}`),
  new RegExp(`\\bassert\\w*(?:\\.\\w+)?\\s*!?\\s*\\(\\s*${LIT}\\s*,\\s*\\1\\s*[,)]`),
  new RegExp(`\\bassert\\w*(?:\\.\\w+)?\\s*!?\\s*\\(\\s*${LIT}\\s*===?\\s*\\1\\s*\\)`),
  new RegExp(`\\bexpect\\s*\\(\\s*${LIT}\\s*\\)\\s*\\.\\s*(?:not\\s*\\.\\s*)?\\w+\\s*\\(\\s*\\1\\s*\\)`),
  new RegExp(`^\\s*assert\\s+(?:True|1|${LIT}\\s*==\\s*\\1)\\s*(?:,.*)?$`),
];

/** Why a (recognised) test file is clearly empty/vacuous, or undefined when it is fine. Deliberately conservative. */
export function vacuousReason(f: TestFile): string | undefined {
  const lines = stripComments(f.content).split(/\r?\n/);
  let assertions = 0;
  let real = 0;
  for (const line of lines) {
    if (IMPORT_LINE.test(line)) continue;
    if (!ASSERT_LINE.some((re) => re.test(line))) continue;
    assertions++;
    // `expect(true).toBe(true)` style one-liners count as trivial only when the whole line is a trivial assertion.
    if (!TRIVIAL_LINE.some((re) => re.test(line))) real++;
  }
  if (assertions === 0) return "has no assertions (no assert/expect/should/t.Error/assert! ...): the tests cannot fail, so they judge nothing";
  if (real === 0) return "only asserts trivial constants (true, 1 === 1, ...): the tests judge nothing";
  return undefined;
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
  if (prev) {
    lines.push(`Previous files (do not repeat the mistake):\n${clip(prev.files.map((f) => `--- ${f.path}\n${f.content}`).join("\n"), 6000)}`);
    if (prev.cmd) lines.push(`Command that was run: ${prev.cmd}`);
    if (prev.redClass) lines.push(`Result classification on the unchanged code: ${prev.redClass}`);
    if (prev.outputTail) lines.push(`Output tail of that run:\n${clip(prev.outputTail, 1800)}`);
  }
  lines.push("Write corrected test files now. A file that was rejected was NOT kept, so you may reuse its name.");
  return lines.join("\n\n");
}

function buildPrompt(deps: PipelineDeps, wo: { id: string; title: string; intent: string }, repo: RepoConfig, spec: Spec, integ: Integration, existing: string[], cmdExample: string): string {
  const testDirs = repo.map.testDirs.length ? repo.map.testDirs.join(", ") : "(none detected: use test/)";
  const existingTests = existing.filter((f) => isTestPath(f, repo.map.testDirs)).slice(0, 30);
  let pack = "";
  try {
    const pinned = spec.affectedAreas.map((a) => normalizeRepoPath(a)).filter((a): a is string => !!a && existing.includes(a));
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
  const parts = [
    `Title: ${wo.title}`,
    `Request:\n${clip(wo.intent, 4000)}`,
    `Spec:\n${specText(spec)}`,
    [
      "Test setup:",
      `- stack: ${repo.stack}`,
      `- command that will run your files: ${cmdExample}`,
      `- test directories: ${testDirs}`,
      `- existing test files (do NOT reuse these names): ${existingTests.length ? existingTests.join(", ") : "(none)"}`,
      `- at most ${deps.config.testAuthor.maxFiles} files, each at most ${deps.config.testAuthor.maxFileChars} characters`,
    ].join("\n"),
    `Repository context:\n${pack || "(unavailable)"}`,
  ];
  const retry = retryBlock(deps, wo.id);
  if (retry) parts.push(retry);
  parts.push(`Return JSON: ${SCHEMA_DESCRIPTION}`);
  return parts.join("\n\n");
}

export const testAuthorStage: Stage = async ({ deps, wo, repo }): Promise<StageResult> => {
  const escalate = (reason: string, usage?: StageResult["usage"]): StageResult => ({ type: "escalate", payload: { reason }, usage });
  try {
    const specArt = deps.store.getArtifact<Spec>(wo.id, ARTIFACT.spec, undefined, { schema: SpecSchema });
    if (!specArt) return escalate("test author: no spec artifact for this work order");
    const spec = specArt.body;

    if (acceptanceCmdFor(repo, ["probe.test"]) === undefined) return escalate("repo has no test command");

    const roles = resolveRoles(deps.models, deps.config).testAuthor;
    if (roles.length === 0) return escalate("test author model failed: no test_author model configured");

    const integ = ensureIntegration(deps, wo, repo);
    // The tests must be authored on exactly the base tree: drop anything a previous attempt (or a resumed run) left behind.
    resetToBase(integ);
    const existing = trackedFiles(integ.path);

    const retries = deps.store.listEvents(wo.id).filter((e) => e.type === "tests_invalid").length;
    const primary = roles[retries % roles.length]!;
    const fallbackModels = roles.filter((m) => m !== primary);
    const cmdExample = repo.commands.testTargeted ?? repo.commands.test?.cmd ?? "(unknown)";

    const llm = deps.config.llm;
    const res = await deps.llm.completeJson({
      stage: "test_author",
      model: primary,
      fallbackModels,
      system: SYSTEM,
      user: buildPrompt(deps, wo, repo, spec, integ, existing, cmdExample),
      schema: ModelOutput(deps.config.testAuthor.maxFiles),
      schemaDescription: SCHEMA_DESCRIPTION,
      maxRepairs: llm.maxRepairs,
      timeoutMs: llm.timeoutMs,
      temperature: llm.temperature,
      maxTokens: maxTokensFor(deps.config, "testAuthor"),
    });
    recordUsage(deps, wo.id, "test_author", res.model, res.usage, res.ok ? "passed" : "failed");
    if (!res.ok) {
      const msg = `${REJECTION_PREFIX.model} ${res.error.kind}: ${clip(res.error.message, 300)}`;
      // Unusable output from a weak model is a retryable test failure (rotates the model); infrastructure failures are not.
      if (res.error.kind === "invalid_json" || res.error.kind === "schema") return { type: "tests_invalid", payload: { reason: msg }, actor: "model", usage: res.usage };
      return escalate(msg, res.usage);
    }
    const usage = res.usage;
    const putAttempt = (a: TestAttempt) => deps.store.putArtifact(wo.id, TEST_ATTEMPT_ARTIFACT, { ...a, model: res.model, notes: res.value.notes });
    const priorReasons = deps.store.listEvents(wo.id).filter((e) => e.type === "tests_invalid").map((e) => String((e.payload as { reason?: unknown }).reason ?? ""));
    const invalid = (reason: string, a: Omit<TestAttempt, "reason">): StageResult => {
      // The counts (this rejection included) make the escalation report groupable by cause: the stored payload is just { reason }.
      const counts = formatRejectionCounts(rejectionCounts([...priorReasons, reason]));
      const full = counts ? `${reason}\n${counts}` : reason;
      putAttempt({ ...a, reason: full });
      return { type: "tests_invalid", payload: { reason: full }, actor: "model", usage };
    };

    // 1. Harness checks, before anything touches the disk.
    const check = checkTestFiles({ files: res.value.files, spec, testDirs: repo.map.testDirs, existing, maxFileChars: deps.config.testAuthor.maxFileChars });
    if (!check.ok) return invalid(composeReason(check.byKind), { files: res.value.files });
    const files = check.files;
    const paths = files.map((f) => f.path);

    // 2. Write them on the integration worktree (pristine base) and require "red for the right reason".
    for (const f of files) {
      const abs = path.join(integ.path, f.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content);
    }
    const plan = acceptanceCmdFor(repo, paths);
    if (!plan) return escalate("repo has no test command for the authored test files");
    const cmd = plan.cmd;
    const keep = new Set(paths);
    // The first run must be red for the right reason; further runs on the same unchanged base must agree with it (flake check).
    // Files spanning several monorepo packages give one run per package; every one of them must be red for the right reason.
    let red = await checkRedStable({
      run: repoShell(deps, repo),
      cmd,
      cwd: path.join(integ.path, plan.cwd ?? ""),
      timeoutMs: repo.commands.test?.timeoutMs,
      runs: deps.config.testAuthor.redRuns,
      between: () => dropRunSideEffects(integ, keep),
    });
    for (const extra of red.ok ? (plan.extra ?? []) : []) {
      red = await checkRedStable({
        run: repoShell(deps, repo),
        cmd: extra.cmd,
        cwd: path.join(integ.path, extra.cwd ?? ""),
        timeoutMs: repo.commands.test?.timeoutMs,
        runs: deps.config.testAuthor.redRuns,
        between: () => dropRunSideEffects(integ, keep),
      });
      if (!red.ok) break;
    }
    if (!red.ok) {
      resetToBase(integ);
      const prefix = red.flaky ? "" : `${REJECTION_PREFIX.red} `;
      return invalid(`${prefix}${red.detail}\n${clip(red.outputTail, 1500)}`, { files, cmd, outputTail: red.outputTail, redClass: red.reason });
    }

    // 3. Keep only the authored files, commit them on the integration branch (every candidate inherits them).
    dropRunSideEffects(integ, keep);
    const commitSha = commitAll(integ.path, `factory: acceptance tests for ${wo.id}`) ?? headSha(integ.path);
    putAttempt({ files, cmd, outputTail: red.outputTail, redClass: red.reason });
    const body: AcceptanceTestsArtifact = { files: paths, cmd, ...(plan.cwd ? { cwd: plan.cwd } : {}), ...(plan.extra && plan.extra.length > 0 ? { extra: plan.extra } : {}), specVersion: specArt.version, commitSha, redEvidence: red.outputTail };
    deps.store.putArtifact(wo.id, ARTIFACT.acceptanceTests, body);
    return { type: "tests_authored", payload: { testFiles: paths }, actor: "model", usage };
  } catch (e) {
    return escalate(`test author crashed: ${(e as Error).message}`);
  }
};
