import fs from "node:fs";
import path from "node:path";
import { git, listCommittedFiles, runShell, snapshotRepo, type ShellResult } from "../eval/gitutil.ts";
import { RepoConfigSchema, UiKitConfigSchema, type CommandCfg, type RepoConfig, type UiKitConfig } from "../schemas/index.ts";
import { uiKitOnboardWarnings } from "../uikit/onboard.ts";
import { detachLinks, linkPaths as linkIntoWorktree, linkProblem, normalizeLinkPath } from "../vcs/index.ts";
import { detectStack } from "./detect.ts";
import { buildRepoMap } from "./map.ts";
import { assertRepoId, loadRepoConfig, saveRepoConfig } from "./store.ts";
import { defaultRepoId, resolveSource } from "./source.ts";

export { detectStack, type DetectedStack, type PackageManager } from "./detect.ts";
export { buildRepoMap, type RepoMap } from "./map.ts";
export { defaultRepoId, resolveSource, sanitizeRepoName } from "./source.ts";
export { listRepos, loadRepoConfig, repoConfigPath, saveRepoConfig } from "./store.ts";

/** Injectable command runner (default: `runShell`, scrubbed env + hard timeout). */
export type CommandRunner = (cmd: string, cwd: string, timeoutMs: number, extraEnv?: NodeJS.ProcessEnv) => ShellResult | Promise<ShellResult>;

export interface OnboardTimeouts {
  setup: number;
  build: number;
  typecheck: number;
  lint: number;
  test: number;
}

export const DEFAULT_TIMEOUTS: OnboardTimeouts = { setup: 600_000, build: 300_000, typecheck: 300_000, lint: 300_000, test: 600_000 };
const BASELINE_TAIL_CHARS = 2000;
const HUGE_REPO_FILES = 20_000;

const gitShow = (repo: string, sha: string, file: string): string => git(repo, ["show", `${sha}:${file}`]);

export interface OnboardOptions {
  sourcePath: string;
  /** Default: sanitised directory name + short hash of the absolute path. */
  repoId?: string;
  dataDir: string;
  /** Branch/tag/sha to onboard; default: the default branch tip (not necessarily the checked-out HEAD). */
  ref?: string;
  /** Execute setup + detected commands on a history-free snapshot and record results. Default false (no client code is run). */
  runBaseline?: boolean;
  /**
   * Junction/symlink the client checkout's `node_modules` into the baseline snapshot instead of running setupCmd
   * (fast/offline, but the deps come from the client's working tree and may not match the committed lockfile). Default false.
   */
  linkDeps?: boolean;
  /** Override the detected dependency-install command (run inside every worktree). `null` disables installing. */
  setupCmd?: string | null;
  /** Names of host env vars passed to the setup command only (private-registry tokens, ...). */
  setupEnv?: string[];
  /**
   * Extra directories of the client checkout to link into every factory worktree (and the baseline snapshot), repo-relative,
   * e.g. generated code that is gitignored. Must exist, be directories and hold no tracked files.
   */
  linkPaths?: string[];
  /**
   * Replace a detected command: a string sets it, null removes the gate. Overridden commands start as baseline "not_run".
   * Use when the detected command is wrong for a headless worktree (e.g. a test script that also launches e2e/GUI runs).
   */
  commands?: Partial<Record<"build" | "typecheck" | "lint" | "test", string | null>>;
  /** Replace the detected lint auto-fix template (must contain {files}); null disables it. */
  lintFix?: string | null;
  /** UI kit policy (Sunset UI): UI is built only from this package; see docs/PLAN-SUNSET-UI.md. */
  uiKit?: Partial<UiKitConfig>;
  timeouts?: Partial<OnboardTimeouts>;
  run?: CommandRunner;
  /** File count above which a "huge repo" warning is emitted. Default 20000. */
  hugeRepoFiles?: number;
}

const tail = (s: string) => s.slice(-BASELINE_TAIL_CHARS);
const firstLines = (s: string, n = 300) => s.trim().slice(-n).replace(/\s+/g, " ");

async function exec(run: CommandRunner, cmd: string, cwd: string, timeoutMs: number, extraEnv?: NodeJS.ProcessEnv): Promise<ShellResult> {
  try {
    return await (extraEnv ? run(cmd, cwd, timeoutMs, extraEnv) : run(cmd, cwd, timeoutMs));
  } catch (e) {
    return { code: 1, timedOut: false, tail: `runner threw: ${e instanceof Error ? e.message : String(e)}`, ms: 0 };
  }
}

/**
 * Onboard a client repo: resolve branch/sha, detect stack + commands, build the repo map, optionally run a baseline on a
 * history-free snapshot, and persist a validated RepoConfig at `<dataDir>/repos/<repoId>/repo.json`.
 * The client checkout is never written to (committed content only; read-only git calls).
 */
export async function onboardRepo(opts: OnboardOptions): Promise<RepoConfig> {
  const src = resolveSource(opts.sourcePath, opts.ref);
  const repoId = opts.repoId ?? defaultRepoId(src.sourcePath);
  assertRepoId(repoId);
  const timeouts: OnboardTimeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
  const run = opts.run ?? runShell;
  const warnings: string[] = [...src.warnings];
  const sha7 = src.headSha.slice(0, 8);

  const files = listCommittedFiles(src.sourcePath, src.headSha);
  const map = buildRepoMap(files);
  const det = detectStack(src.sourcePath, src.headSha, files);
  for (const n of det.notes) warnings.push(`detection: ${n}`);
  if (det.extraStacks.length > 0) warnings.push(`additional stacks detected at the repo root (${det.extraStacks.join(", ")}); only "${det.stack}" commands were configured`);

  let setupCmd = det.setupCmd;
  if (opts.setupCmd === null) setupCmd = undefined;
  else if (opts.setupCmd !== undefined) {
    const c = opts.setupCmd.trim();
    if (!c || c.length > 500 || /[\r\n\0]/.test(c)) throw new Error("onboard: invalid setup command (one line, 1-500 characters)");
    warnings.push(`setup command overridden at onboarding: "${c}"${det.setupCmd ? ` (detected: "${det.setupCmd}")` : " (none was detected)"}`);
    setupCmd = c;
  }
  const setupEnv = [...new Set((opts.setupEnv ?? []).map((n) => n.trim()).filter(Boolean))];
  for (const n of setupEnv) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) throw new Error(`onboard: "${n}" is not an environment variable name`);
  const setupVars = opts.setupCmd === undefined ? (det.setupVars ?? {}) : {};

  const commands: RepoConfig["commands"] = {};
  const cfg = (cmd: string, ms: number): CommandCfg => ({ cmd, timeoutMs: ms, baseline: "not_run" });
  if (det.build) commands.build = cfg(det.build, timeouts.build);
  if (det.typecheck) commands.typecheck = cfg(det.typecheck, timeouts.typecheck);
  if (det.lint) commands.lint = cfg(det.lint, timeouts.lint);
  if (det.test) commands.test = cfg(det.test, timeouts.test);
  if (det.testTargeted) commands.testTargeted = det.testTargeted;

  for (const name of ["build", "typecheck", "lint", "test"] as const) {
    const o = opts.commands?.[name];
    if (o === undefined) continue;
    if (o === null) {
      if (commands[name]) warnings.push(`${name} command "${commands[name]!.cmd}" was disabled at onboarding (no ${name} gate will run)`);
      delete commands[name];
      continue;
    }
    const cmd = o.trim();
    if (!cmd || cmd.length > 500 || /[\r\n\0]/.test(cmd)) throw new Error(`onboard: invalid ${name} command (one line, 1-500 characters)`);
    warnings.push(`${name} command overridden at onboarding: "${cmd}"${commands[name] ? ` (detected: "${commands[name]!.cmd}")` : " (none was detected)"}`);
    commands[name] = cfg(cmd, timeouts[name]);
  }

  if (opts.lintFix === null) {
    if (det.lintFix) warnings.push(`lint auto-fix "${det.lintFix}" was disabled at onboarding`);
  } else if (opts.lintFix !== undefined) {
    const c = opts.lintFix.trim();
    if (!c.includes("{files}") || c.length > 500 || /[\r\n\0]/.test(c)) throw new Error("onboard: invalid lint-fix command (one line, at most 500 characters, must contain {files})");
    warnings.push(`lint auto-fix overridden at onboarding: "${c}"${det.lintFix ? ` (detected: "${det.lintFix}")` : " (none was detected)"}`);
    commands.lintFix = c;
  } else if (det.lintFix) commands.lintFix = det.lintFix;
  if (det.lintFile && opts.lintFix !== null) commands.lintFile = det.lintFile;
  if (det.format) commands.format = det.format;

  const extraLinks: string[] = [];
  for (const raw of opts.linkPaths ?? []) {
    const p = normalizeLinkPath(raw);
    if (!p) throw new Error(`onboard: link path "${raw}" is not a valid repo-relative directory`);
    if (p === "node_modules") continue; // covered by linkDeps
    const problem = linkProblem(src.sourcePath, p);
    if (problem) throw new Error(`onboard: link path ${problem}`);
    if (!extraLinks.includes(p)) extraLinks.push(p);
  }

  let linkDeps = false;
  const nodeModules = path.join(src.sourcePath, "node_modules");
  const hasNodeModules = fs.existsSync(nodeModules) && fs.statSync(nodeModules).isDirectory();
  if (opts.runBaseline) {
    const r = await runBaselineSuite({ src: src.sourcePath, sha: src.headSha, dataDir: opts.dataDir, setupCmd, setupVars, setupEnv, commands, timeouts, run, wantLink: opts.linkDeps === true, extraLinks, warnings });
    linkDeps = r.linkDeps;
  } else {
    if (opts.linkDeps === true) {
      if (hasNodeModules) linkDeps = true;
      else warnings.push("linkDeps requested but the client checkout has no node_modules; nothing to link (run the install in your checkout first, then onboard again)");
    }
    if (Object.values(commands).some((c) => typeof c === "object")) warnings.push("baseline was not run; pre-existing failures are unknown until it is");
  }
  // Install mode (default): every worktree runs the setup command itself, like a fresh clone. Link mode is opt-in (--link-deps).
  const envMode: "install" | "link" = opts.linkDeps === true || !setupCmd ? "link" : "install";
  if (envMode === "install") warnings.push(`dependencies are installed once per base commit with \`${setupCmd}\` in a factory-owned environment, verified (the repo's own typescript/eslint/test runner must resolve inside it), and linked into every factory worktree; nothing is shared with your checkout`);
  if (linkDeps) warnings.push("node_modules is linked from the client checkout into every factory worktree (not installed from the lockfile); the factory never installs packages");
  if (extraLinks.length > 0) warnings.push(`linked from the client checkout into every factory worktree: ${extraLinks.join(", ")}`);
  if (envMode === "link" && setupCmd && !linkDeps && det.stack !== "unknown" && /node/.test(det.stack)) warnings.push("node project without linked dependencies: worktrees have no node_modules, so build/typecheck/test gates will fail; drop --link-deps to install per worktree, or install in your checkout first");

  // ---- honest warnings
  if (map.fileCount === 0) warnings.push(`repository has no files at ${sha7} (empty tree)`);
  if (map.fileCount > (opts.hugeRepoFiles ?? HUGE_REPO_FILES)) warnings.push(`huge repository (${map.fileCount} files); baseline, snapshots and the repo map will be slow`);
  if (det.stack === "unknown") warnings.push("stack not recognised; no commands configured (configure build/test commands manually)");
  if (!commands.test) warnings.push("no tests detected: the factory has no test oracle for this repo (tests will have to be authored/characterised first)");
  else if (map.testDirs.length === 0) warnings.push(`test command "${commands.test.cmd}" detected but no test files were found in the repo`);
  if (det.stack !== "unknown" && !commands.typecheck) warnings.push("no typecheck command detected");
  if (det.stack !== "unknown" && !commands.lint) warnings.push("no lint command detected");
  for (const name of ["build", "typecheck", "lint", "test"] as const) {
    const c = commands[name];
    if (c?.baseline === "fail") warnings.push(`baseline RED: ${name} (\`${c.cmd}\`) already fails on ${sha7} before any change; failures are pre-existing, not caused by the factory`);
    if (c?.baseline === "timeout") warnings.push(`baseline TIMEOUT: ${name} (\`${c.cmd}\`) exceeded ${c.timeoutMs}ms on ${sha7}; raise the timeout or fix the hang`);
  }

  // ---- UI kit policy
  const uiKit = opts.uiKit ? UiKitConfigSchema.parse(opts.uiKit) : undefined;
  if (uiKit) {
    let pkgJson: string | undefined;
    try {
      pkgJson = gitShow(src.sourcePath, src.headSha, "package.json");
    } catch {
      /* not a node project */
    }
    warnings.push(...uiKitOnboardWarnings(pkgJson, uiKit, { envMode, setupEnv }));
  }

  // Re-onboarding the same repository keeps its human-approved brief (it describes the repo, not this onboarding run);
  // `intent brief <repo> --clear` removes it explicitly.
  const previousBrief = loadRepoConfig(opts.dataDir, repoId)?.brief;
  if (previousBrief) warnings.push(`kept the existing repository brief (${previousBrief.split("\n").length} lines); review it with intent brief ${repoId} --show, or regenerate it with intent brief ${repoId}`);
  const config = RepoConfigSchema.parse({
    ...(previousBrief ? { brief: previousBrief } : {}),
    repoId,
    name: path.basename(src.sourcePath),
    sourcePath: src.sourcePath,
    defaultBranch: src.defaultBranch,
    headSha: src.headSha,
    stack: det.stack,
    ...(setupCmd ? { setupCmd } : {}),
    envMode,
    setupEnv,
    setupVars,
    linkDeps,
    linkPaths: extraLinks,
    commands,
    map,
    warnings,
    ...(uiKit ? { uiKit } : {}),
    onboardedAt: new Date().toISOString(),
  });
  saveRepoConfig(opts.dataDir, config);
  return config;
}

interface BaselineArgs {
  src: string;
  sha: string;
  dataDir: string;
  setupCmd: string | undefined;
  setupVars: Record<string, string>;
  setupEnv: string[];
  commands: RepoConfig["commands"];
  timeouts: OnboardTimeouts;
  run: CommandRunner;
  wantLink: boolean;
  extraLinks: string[];
  warnings: string[];
}

async function runBaselineSuite(a: BaselineArgs): Promise<{ linkDeps: boolean }> {
  const tmpRoot = path.join(a.dataDir, "tmp");
  fs.mkdirSync(tmpRoot, { recursive: true });
  const work = fs.mkdtempSync(path.join(tmpRoot, "onboard-"));
  const snap = path.join(work, "repo");
  const link = path.join(snap, "node_modules");
  let linked = false;
  try {
    snapshotRepo(a.src, a.sha, snap);

    const srcModules = path.join(a.src, "node_modules");
    if (a.wantLink) {
      if (fs.existsSync(srcModules) && fs.statSync(srcModules).isDirectory() && !fs.existsSync(link)) {
        fs.symlinkSync(srcModules, link, "junction");
        linked = true;
        a.warnings.push("baseline used node_modules linked from the client checkout (not installed from the committed lockfile); results may differ from a clean install");
      } else a.warnings.push("linkDeps requested but the client checkout has no node_modules; falling back to the setup command");
    }

    if (a.extraLinks.length > 0) {
      const l = linkIntoWorktree(snap, { sourceRoot: a.src, paths: a.extraLinks });
      for (const x of l.skipped) a.warnings.push(`baseline: could not link "${x.path}": ${x.reason}`);
    }

    let setupFailed = false;
    if (a.setupCmd && !linked) {
      const r = await exec(a.run, a.setupCmd, snap, a.timeouts.setup, { ...a.setupVars, ...Object.fromEntries(a.setupEnv.flatMap((n) => (process.env[n] === undefined ? [] : [[n, process.env[n]!]]))) });
      if (r.timedOut || r.code !== 0) {
        setupFailed = true;
        a.warnings.push(`baseline setup \`${a.setupCmd}\` ${r.timedOut ? `timed out after ${a.timeouts.setup}ms` : `failed (exit ${r.code})`}; baseline commands were NOT run, so pre-existing failures are unknown. Output tail: ${firstLines(r.tail)}`);
      }
    }
    if (setupFailed) return { linkDeps: false };

    for (const name of ["build", "typecheck", "lint", "test"] as const) {
      const c = a.commands[name];
      if (!c) continue;
      const r = await exec(a.run, c.cmd, snap, c.timeoutMs);
      c.baseline = r.timedOut ? "timeout" : r.code === 0 ? "pass" : "fail";
      c.baselineTail = tail(r.tail);
    }
    return { linkDeps: linked };
  } finally {
    detachLinks(snap); // unlink (never follow) every dependency link before anything is deleted
    try {
      // never recurse through a surviving link into the client's node_modules
      if (!linked || !fs.existsSync(link)) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      else a.warnings.push(`could not detach linked node_modules; left temp dir ${work} in place`);
    } catch (e) {
      a.warnings.push(`could not clean temp dir ${work}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
