import fs from "node:fs";
import path from "node:path";
import { listCommittedFiles, runShell, snapshotRepo, type ShellResult } from "../eval/gitutil.ts";
import { RepoConfigSchema, type CommandCfg, type RepoConfig } from "../schemas/index.ts";
import { detectStack } from "./detect.ts";
import { buildRepoMap } from "./map.ts";
import { assertHostExecApproved, defaultApprover } from "./hostexec.ts";
import { assertRepoId, loadRepoConfig, saveRepoConfig } from "./store.ts";
import { defaultRepoId, resolveSource } from "./source.ts";

export { detectStack, type DetectedStack, type PackageManager } from "./detect.ts";
export { buildRepoMap, type RepoMap } from "./map.ts";
export { defaultRepoId, resolveSource, sanitizeRepoName } from "./source.ts";
export { HostExecRefused, approveHostExec, assertHostExecApproved, assertHostExecFlag, defaultApprover, isHostExecApproved, revokeHostExec } from "./hostexec.ts";
export { listRepos, loadRepoConfig, repoConfigPath, saveRepoConfig } from "./store.ts";

/** Injectable command runner (default: `runShell`, scrubbed env + hard timeout). */
export type CommandRunner = (cmd: string, cwd: string, timeoutMs: number) => ShellResult | Promise<ShellResult>;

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

export interface OnboardOptions {
  sourcePath: string;
  /** Default: sanitised directory name + short hash of the absolute path. */
  repoId?: string;
  dataDir: string;
  /** Branch/tag/sha to onboard; default: the default branch tip (not necessarily the checked-out HEAD). */
  ref?: string;
  /** Execute setup + detected commands on a history-free snapshot and record results. Default false (no client code is run). Needs host-exec approval. */
  runBaseline?: boolean;
  /**
   * Record per-repo consent to run this repo's code on the host (no sandbox). Required for `runBaseline` unless the repo
   * already carries an approval from an earlier onboarding. `by` defaults to the OS user.
   */
  approveHostExec?: boolean | { by: string };
  /**
   * Junction/symlink the client checkout's `node_modules` into the baseline snapshot instead of running setupCmd
   * (fast/offline, but the deps come from the client's working tree and may not match the committed lockfile). Default false.
   */
  linkDeps?: boolean;
  timeouts?: Partial<OnboardTimeouts>;
  run?: CommandRunner;
  /** File count above which a "huge repo" warning is emitted. Default 20000. */
  hugeRepoFiles?: number;
}

const tail = (s: string) => s.slice(-BASELINE_TAIL_CHARS);
const firstLines = (s: string, n = 300) => s.trim().slice(-n).replace(/\s+/g, " ");

async function exec(run: CommandRunner, cmd: string, cwd: string, timeoutMs: number): Promise<ShellResult> {
  try {
    return await run(cmd, cwd, timeoutMs);
  } catch (e) {
    return { code: 1, timedOut: false, tail: `runner threw: ${e instanceof Error ? e.message : String(e)}`, ms: 0 };
  }
}

function removeLink(link: string): void {
  try {
    fs.unlinkSync(link);
  } catch {
    try {
      fs.rmdirSync(link);
    } catch {
      /* best effort; the recursive rm below must never follow it, so the caller checks existence */
    }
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

  // host-execution consent: explicit flag wins; otherwise a previous approval for this repoId is kept (re-onboarding must not silently revoke it)
  const previous = loadRepoConfig(opts.dataDir, repoId);
  const hostExec: RepoConfig["hostExec"] = opts.approveHostExec
    ? { approved: true, by: typeof opts.approveHostExec === "object" ? opts.approveHostExec.by : defaultApprover(), at: new Date().toISOString() }
    : previous?.hostExec;
  if (opts.runBaseline) assertHostExecApproved({ repoId, hostExec }, "run the onboarding baseline (setup/build/test commands)");
  const sha7 = src.headSha.slice(0, 8);

  const files = listCommittedFiles(src.sourcePath, src.headSha);
  const map = buildRepoMap(files);
  const det = detectStack(src.sourcePath, src.headSha, files);
  for (const n of det.notes) warnings.push(`detection: ${n}`);
  if (det.extraStacks.length > 0) warnings.push(`additional stacks detected at the repo root (${det.extraStacks.join(", ")}); only "${det.stack}" commands were configured`);

  const commands: RepoConfig["commands"] = {};
  const cfg = (cmd: string, ms: number): CommandCfg => ({ cmd, timeoutMs: ms, baseline: "not_run" });
  if (det.build) commands.build = cfg(det.build, timeouts.build);
  if (det.typecheck) commands.typecheck = cfg(det.typecheck, timeouts.typecheck);
  if (det.lint) commands.lint = cfg(det.lint, timeouts.lint);
  if (det.test) commands.test = cfg(det.test, timeouts.test);
  if (det.testTargeted) commands.testTargeted = det.testTargeted;

  let linkDeps = false;
  if (opts.runBaseline) {
    const r = await runBaselineSuite({ src: src.sourcePath, sha: src.headSha, dataDir: opts.dataDir, setupCmd: det.setupCmd, commands, timeouts, run, wantLink: opts.linkDeps === true, warnings });
    linkDeps = r.linkDeps;
  } else if (Object.values(commands).some((c) => typeof c === "object")) {
    warnings.push("baseline was not run; pre-existing failures are unknown until it is");
  }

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

  const config = RepoConfigSchema.parse({
    repoId,
    name: path.basename(src.sourcePath),
    sourcePath: src.sourcePath,
    defaultBranch: src.defaultBranch,
    headSha: src.headSha,
    stack: det.stack,
    ...(det.setupCmd ? { setupCmd: det.setupCmd } : {}),
    linkDeps,
    ...(hostExec ? { hostExec } : {}),
    commands,
    map,
    warnings,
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
  commands: RepoConfig["commands"];
  timeouts: OnboardTimeouts;
  run: CommandRunner;
  wantLink: boolean;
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

    let setupFailed = false;
    if (a.setupCmd && !linked) {
      const r = await exec(a.run, a.setupCmd, snap, a.timeouts.setup);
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
    if (linked) removeLink(link);
    try {
      // never recurse through a surviving link into the client's node_modules
      if (!linked || !fs.existsSync(link)) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      else a.warnings.push(`could not detach linked node_modules; left temp dir ${work} in place`);
    } catch (e) {
      a.warnings.push(`could not clean temp dir ${work}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
