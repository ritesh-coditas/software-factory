import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cleanTicket,
  EVAL_PROTECTED,
  isCodeFile,
  isDocPath,
  isManifest,
  isTestPath,
  looksLikeFix,
  MIN_TICKET_CHARS,
  type EvalCase,
} from "./cases.ts";
import { assertHostExecFlag } from "../onboard/hostexec.ts";
import { git, isGitRepo, resolveSha, runShell, snapshotRepo, writeFilesFromCommit } from "./gitutil.ts";
import { detectTestCommands, renderTestCmd } from "./testcmd.ts";

export interface MineOptions {
  repo: string;
  ref?: string;
  /** How many validated cases to collect. */
  limit: number;
  /** How many recent non-merge commits to scan. */
  scan: number;
  since?: string;
  maxSrcFiles: number;
  maxSrcLines: number;
  /** Also accept commits that don't look like bug fixes (small features with tests). */
  includeFeatures: boolean;
  testCmd?: string;
  fullCmd?: string;
  setupCmd?: string;
  /** Junction the source repo's node_modules into each checkout instead of running setupCmd. */
  linkDeps: boolean;
  /** "dirs": worker may edit the directories the fix touched (default, less leaky). "files": exactly the fixed files. */
  scope: "dirs" | "files";
  timeoutMs: number;
  /** Required: mining runs the repo's setup/tests on this host with no sandbox. */
  approveHostExec?: boolean;
  workDir?: string;
  keepWork?: boolean;
  onProgress?: (line: string) => void;
}

export const MINE_DEFAULTS = {
  ref: "HEAD",
  limit: 10,
  scan: 400,
  maxSrcFiles: 4,
  maxSrcLines: 200,
  includeFeatures: false,
  linkDeps: false,
  scope: "dirs" as const,
  timeoutMs: 300_000,
};

/* ------------------------------------------------------------------ */
/* stage 1: cheap, no code execution — filter history                  */
/* ------------------------------------------------------------------ */

export interface Candidate {
  sha: string;
  parent: string;
  subject: string;
  body: string;
  srcFiles: string[];
  srcLines: number;
  hiddenTests: Array<{ path: string; status: "A" | "M" }>;
}

export interface Rejection {
  sha: string;
  subject: string;
  reason: string;
}

export function listCandidates(opts: Pick<MineOptions, "repo" | "ref" | "scan" | "since" | "maxSrcFiles" | "maxSrcLines" | "includeFeatures">): {
  candidates: Candidate[];
  rejected: Rejection[];
} {
  const ref = opts.ref ?? MINE_DEFAULTS.ref;
  const args = ["log", "--no-merges", "--format=%H%x00%P%x00%s%x00%b%x1e", "-n", String(opts.scan)];
  if (opts.since) args.push(`--since=${opts.since}`);
  args.push(ref);
  const raw = git(opts.repo, args);
  const candidates: Candidate[] = [];
  const rejected: Rejection[] = [];

  for (const rec of raw.split("\x1e")) {
    const [shaRaw, parents, subject = "", body = ""] = rec.replace(/^\n/, "").split("\0");
    const sha = shaRaw?.trim();
    if (!sha) continue;
    const rej = (reason: string) => void rejected.push({ sha, subject, reason });
    const parent = (parents ?? "").trim().split(" ")[0];
    if (!parent) {
      rej("root commit");
      continue;
    }

    const ns = git(opts.repo, ["diff-tree", "--no-commit-id", "--name-status", "-r", "--no-renames", "-z", sha]).split("\0").filter(Boolean);
    const changes: Array<{ status: string; path: string }> = [];
    for (let i = 0; i + 1 < ns.length; i += 2) changes.push({ status: ns[i]![0]!, path: ns[i + 1]! });
    const numstat = new Map<string, number>();
    for (const line of git(opts.repo, ["diff-tree", "--no-commit-id", "--numstat", "-r", "--no-renames", sha]).split("\n").filter(Boolean)) {
      const [a, d, ...p] = line.split("\t");
      numstat.set(p.join("\t"), (a === "-" ? 0 : Number(a)) + (d === "-" ? 0 : Number(d)));
    }

    if (changes.some((c) => isManifest(c.path))) {
      rej("touches dependency manifest/lockfile (environment would differ)");
      continue;
    }
    const hiddenTests = changes.filter((c) => isTestPath(c.path) && (c.status === "A" || c.status === "M")).map((c) => ({ path: c.path, status: c.status as "A" | "M" }));
    const src = changes.filter((c) => !isTestPath(c.path) && !isDocPath(c.path));
    if (!hiddenTests.some((t) => isCodeFile(t.path))) {
      rej("no test code added/modified");
      continue;
    }
    if (!src.length) {
      rej("no source change");
      continue;
    }
    if (src.length > opts.maxSrcFiles) {
      rej(`too many source files (${src.length} > ${opts.maxSrcFiles})`);
      continue;
    }
    const srcLines = src.reduce((n, c) => n + (numstat.get(c.path) ?? 0), 0);
    if (srcLines > opts.maxSrcLines) {
      rej(`source diff too large (${srcLines} > ${opts.maxSrcLines} lines)`);
      continue;
    }
    const ticket = cleanTicket(subject, body);
    if (ticket.length < MIN_TICKET_CHARS) {
      rej("commit message too short to act as a ticket");
      continue;
    }
    if (!opts.includeFeatures && !looksLikeFix(`${subject}\n${body}`)) {
      rej("message does not look like a bug fix (use --include-features)");
      continue;
    }
    candidates.push({ sha, parent, subject, body, srcFiles: src.map((c) => c.path), srcLines, hiddenTests });
  }
  return { candidates, rejected };
}

/* ------------------------------------------------------------------ */
/* stage 2: execute — fail-to-pass validation                           */
/* ------------------------------------------------------------------ */

export function buildWhitelist(srcFiles: string[], scope: "dirs" | "files"): string[] {
  const out = new Set<string>();
  for (const f of srcFiles) {
    const dir = path.posix.dirname(f.replace(/\\/g, "/"));
    out.add(scope === "files" || dir === "." ? f : `${dir}/**`);
  }
  return [...out];
}

export interface PrepSpec {
  repoPath: string;
  setupCmd?: string;
  linkDeps: boolean;
}

/** Make a snapshot runnable: link or install dependencies. Returns an error string on failure. */
export function prepareWorkdir(dir: string, spec: PrepSpec, timeoutMs: number): string | undefined {
  if (spec.linkDeps) {
    const src = path.join(spec.repoPath, "node_modules");
    const dst = path.join(dir, "node_modules");
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try {
        fs.symlinkSync(src, dst, "junction"); // junction: no admin rights needed on Windows
      } catch (e) {
        return `could not link node_modules: ${e instanceof Error ? e.message : e}`;
      }
    }
  }
  if (spec.setupCmd) {
    const r = runShell(spec.setupCmd, dir, timeoutMs);
    if (r.code !== 0) return `setup command failed (exit ${r.code}${r.timedOut ? ", timeout" : ""}): ${r.tail.slice(-400)}`;
  }
  return undefined;
}

export interface CollectResult {
  cases: EvalCase[];
  rejected: Rejection[];
  scanned: number;
  commands: { stack: string; targeted: string; full: string; note?: string };
}

export async function collectCases(partial: Partial<MineOptions> & { repo: string }): Promise<CollectResult> {
  const opts: MineOptions = { ...MINE_DEFAULTS, ...partial };
  assertHostExecFlag(opts.approveHostExec, `mine eval cases from ${partial.repo}`);
  const say = opts.onProgress ?? (() => {});
  const repo = path.resolve(opts.repo);
  if (!isGitRepo(repo)) throw new Error(`${repo} is not a git repository`);
  const ref = opts.ref ?? MINE_DEFAULTS.ref;
  resolveSha(repo, ref);
  const repoName = path.basename(repo);

  // test commands: explicit override wins; otherwise detect
  const detected = detectTestCommands(repo, ref);
  const targeted = opts.testCmd ?? detected?.targeted;
  const full = opts.fullCmd ?? (opts.testCmd ? undefined : detected?.full);
  if (!targeted) {
    throw new Error("Could not detect the test command for this repo (unsupported stack). Pass --test-cmd, e.g. --test-cmd \"mvn -q test\" (use {files} where test files go).");
  }
  const commands = { stack: opts.testCmd ? "custom" : (detected?.stack ?? "custom"), targeted, full: full ?? targeted, note: detected?.note };
  say(`stack=${commands.stack}  targeted="${targeted}"  full="${full ?? "(none)"}"`);

  const { candidates, rejected } = listCandidates(opts);
  const scanned = candidates.length + rejected.length;
  say(`scanned history: ${candidates.length} candidate commits pass static filters, ${rejected.length} rejected`);

  const work = opts.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "factory-collect-"));
  fs.mkdirSync(work, { recursive: true });
  const cases: EvalCase[] = [];
  const prep: PrepSpec = { repoPath: repo, setupCmd: opts.setupCmd, linkDeps: opts.linkDeps };

  try {
    for (const c of candidates) {
      if (cases.length >= opts.limit) break;
      const short = c.sha.slice(0, 8);
      const rej = (reason: string) => {
        rejected.push({ sha: c.sha, subject: c.subject, reason });
        say(`  ✘ ${short} ${c.subject.slice(0, 60)} — ${reason}`);
      };
      const runnableTests = c.hiddenTests.filter((t) => isCodeFile(t.path)).map((t) => t.path);
      const cmd = renderTestCmd(targeted, runnableTests);

      // (a) base + hidden tests must FAIL
      const baseDir = path.join(work, `${short}-base`);
      fs.rmSync(baseDir, { recursive: true, force: true });
      snapshotRepo(repo, c.parent, baseDir);
      writeFilesFromCommit(repo, c.sha, c.hiddenTests.map((t) => t.path), baseDir);
      const e1 = prepareWorkdir(baseDir, prep, opts.timeoutMs);
      if (e1) {
        rej(e1);
        continue;
      }
      const onBase = runShell(cmd, baseDir, opts.timeoutMs);
      if (onBase.timedOut) {
        rej("tests timed out on base");
        continue;
      }
      if (onBase.code === 0) {
        rej("hidden tests already pass on base (not fail-to-pass)");
        continue;
      }

      // (b) fix commit with the same tests must PASS (proves env works; the only delta is the source fix)
      const fixDir = path.join(work, `${short}-fix`);
      fs.rmSync(fixDir, { recursive: true, force: true });
      snapshotRepo(repo, c.sha, fixDir);
      const e2 = prepareWorkdir(fixDir, prep, opts.timeoutMs);
      if (e2) {
        rej(e2);
        continue;
      }
      const onFix = runShell(cmd, fixDir, opts.timeoutMs);
      if (onFix.code !== 0) {
        rej(`hidden tests fail on the fix commit itself (exit ${onFix.code}${onFix.timedOut ? ", timeout" : ""}) — env broken or flaky`);
        continue;
      }
      // (c) whole suite on fix: enables a regression check in eval only when it is green
      let fullOkAtFix = false;
      if (full) fullOkAtFix = runShell(full, fixDir, opts.timeoutMs).code === 0;

      const ticket = cleanTicket(c.subject, c.body);
      cases.push({
        id: `${repoName}-${short}`,
        repoName,
        repoPath: repo,
        baseSha: c.parent,
        fixSha: c.sha,
        subject: c.subject,
        ticket,
        srcFiles: c.srcFiles,
        srcLines: c.srcLines,
        hiddenTests: c.hiddenTests,
        runnableTests,
        testCmd: targeted,
        fullCmd: full,
        fullOkAtFix,
        setupCmd: opts.setupCmd,
        linkDeps: opts.linkDeps,
        whitelist: buildWhitelist(c.srcFiles, opts.scope),
        protectedFiles: EVAL_PROTECTED,
        validation: { baseFailed: true, fixPassed: true, baseTail: onBase.tail.slice(-1500) },
        collectedAt: new Date().toISOString(),
      });
      say(`  ✔ ${short} ${c.subject.slice(0, 60)}  (src ${c.srcFiles.length} files/${c.srcLines} lines, tests ${runnableTests.length}, regression-check ${fullOkAtFix ? "on" : "off"})`);
      if (!opts.keepWork) {
        fs.rmSync(baseDir, { recursive: true, force: true });
        fs.rmSync(fixDir, { recursive: true, force: true });
      }
    }
  } finally {
    if (!opts.keepWork) fs.rmSync(work, { recursive: true, force: true });
  }
  return { cases, rejected, scanned, commands };
}
