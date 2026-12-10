import fs from "node:fs";
import path from "node:path";
import { listCommittedFiles, runShell, snapshotRepo, type ShellResult } from "../eval/gitutil.ts";
import { RepoConfigSchema, type CommandCfg, type DepEnv, type PackageCfg, type RepoConfig, type ToolchainReport } from "../schemas/index.ts";
import { detectStack } from "./detect.ts";
import { detectPackages } from "./detect/packages.ts";
import { linkEnvIntoWorktree, mergeEnvs, providerFor, toolsFor, unlinkEnvFromWorktree } from "./env/index.ts";
import type { EnvPrepareArgs, ToolSpec } from "./env/types.ts";
import { runBaselineRepeated } from "./flaky.ts";
import { formatToolchainProblems, runPreflight } from "./preflight.ts";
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
/** `env` = per-repo dependency environment (venv, cache dirs); a runner that does not support it ignores it. */
export type CommandRunner = (cmd: string, cwd: string, timeoutMs: number, env?: Record<string, string>) => ShellResult | Promise<ShellResult>;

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
  /**
   * Check that the host tools the detected stack needs exist (`node --version`, `python --version`, ...). Runs no client code, so it needs
   * no approval. Default true. A missing tool is reported as a warning and, with `runBaseline`, the baseline is skipped instead of failing mid-run.
   */
  preflight?: boolean;
  /** Runner for the preflight checks (default `runShell`). */
  toolRun?: CommandRunner;
  /** How many times the test command is run on the untouched base to find flaky tests. Default 3. */
  baselineRuns?: number;
}

const tail = (s: string) => s.slice(-BASELINE_TAIL_CHARS);
const firstLines = (s: string, n = 300) => s.trim().slice(-n).replace(/\s+/g, " ");

async function exec(run: CommandRunner, cmd: string, cwd: string, timeoutMs: number, env?: Record<string, string>): Promise<ShellResult> {
  try {
    return await (env ? run(cmd, cwd, timeoutMs, env) : run(cmd, cwd, timeoutMs));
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

  const pk = detectPackages(src.sourcePath, src.headSha, files);
  const packages: PackageCfg[] = pk.packages.map((p) => withTimeouts(p, timeouts));
  for (const n of pk.notes) warnings.push(`detection: ${n}`);

  let toolchain: ToolchainReport | undefined;
  if (opts.preflight !== false) {
    const tools: ToolSpec[] = [...toolsFor(det.stack, det.packageManager), ...packages.flatMap((p) => toolsFor(p.stack))];
    if (tools.length > 0) {
      toolchain = await runPreflight(tools, opts.toolRun ?? defaultToolRun);
      for (const line of formatToolchainProblems(toolchain)) warnings.push(`toolchain: ${line}`);
    }
  }

  const commands: RepoConfig["commands"] = {};
  const cfg = (cmd: string, ms: number): CommandCfg => ({ cmd, timeoutMs: ms, baseline: "not_run" });
  if (det.build) commands.build = cfg(det.build, timeouts.build);
  if (det.typecheck) commands.typecheck = cfg(det.typecheck, timeouts.typecheck);
  if (det.lint) commands.lint = cfg(det.lint, timeouts.lint);
  if (det.test) commands.test = cfg(det.test, timeouts.test);
  if (det.testTargeted) commands.testTargeted = det.testTargeted;

  let linkDeps = false;
  let env: DepEnv | undefined = previous?.env;
  if (opts.runBaseline && toolchain && toolchain.missing.length > 0) {
    warnings.push(`baseline skipped: missing host tools (${toolchain.missing.join(", ")}); install them and re-run onboarding. No dependency environment was prepared.`);
  } else if (opts.runBaseline) {
    const r = await runBaselineSuite({
      src: src.sourcePath,
      sha: src.headSha,
      repoId,
      dataDir: opts.dataDir,
      stack: det.stack,
      packageManager: det.packageManager,
      setupCmd: det.setupCmd,
      commands,
      packages,
      timeouts,
      run,
      wantLink: opts.linkDeps === true,
      baselineRuns: opts.baselineRuns ?? 3,
      warnings,
    });
    linkDeps = r.linkDeps;
    env = r.env ?? env;
  } else if (Object.values(commands).some((c) => typeof c === "object") || packages.length > 0) {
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
  const baselineSets: Array<{ label: string; cmds: RepoConfig["commands"] }> = [{ label: "", cmds: commands }, ...packages.map((p) => ({ label: `${p.root}: `, cmds: p.commands }))];
  for (const { label, cmds } of baselineSets) for (const name of ["build", "typecheck", "lint", "test"] as const) {
    const c = cmds[name];
    if (c?.baseline === "fail") warnings.push(`baseline RED: ${label}${name} (\`${c.cmd}\`) already fails on ${sha7} before any change; failures are pre-existing, not caused by the factory`);
    if (c?.baseline === "timeout") warnings.push(`baseline TIMEOUT: ${label}${name} (\`${c.cmd}\`) exceeded ${c.timeoutMs}ms on ${sha7}; raise the timeout or fix the hang`);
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
    packages,
    ...(toolchain ? { toolchain } : {}),
    ...(env ? { env } : {}),
    map,
    warnings,
    onboardedAt: new Date().toISOString(),
  });
  saveRepoConfig(opts.dataDir, config);
  return config;
}

const defaultToolRun: CommandRunner = (cmd, cwd, ms) => runShell(cmd, cwd, ms);

type CmdName = "build" | "typecheck" | "lint" | "test";
const CMD_NAMES: CmdName[] = ["build", "typecheck", "lint", "test"];

/** Package commands come from the detector with its default timeout; apply the onboarding timeouts instead. */
function withTimeouts(p: PackageCfg, t: OnboardTimeouts): PackageCfg {
  const commands: PackageCfg["commands"] = { ...p.commands };
  for (const n of CMD_NAMES) {
    const c = commands[n];
    if (c) commands[n] = { ...c, timeoutMs: t[n] };
  }
  return { ...p, commands };
}

interface BaselineArgs {
  src: string;
  sha: string;
  repoId: string;
  dataDir: string;
  stack: string;
  packageManager: string | undefined;
  setupCmd: string | undefined;
  commands: RepoConfig["commands"];
  packages: PackageCfg[];
  timeouts: OnboardTimeouts;
  run: CommandRunner;
  wantLink: boolean;
  baselineRuns: number;
  warnings: string[];
}

/** Run one command set (the repo root or one package) on the snapshot; the test command is repeated to find flaky tests. */
async function baselineCommands(a: BaselineArgs, cmds: RepoConfig["commands"], cwd: string, env: Record<string, string> | undefined, label: string): Promise<void> {
  for (const name of CMD_NAMES) {
    const c = cmds[name];
    if (!c) continue;
    if (name === "test" && a.baselineRuns > 1) {
      const rep = await runBaselineRepeated((cmd, dir, ms, e) => exec(a.run, cmd, dir, ms, e), c.cmd, cwd, c.timeoutMs, a.baselineRuns, env);
      c.baseline = rep.baseline;
      c.baselineTail = tail(rep.baselineTail ?? "");
      c.baselineRuns = rep.baselineRuns;
      if (rep.flaky.length > 0) {
        c.flaky = rep.flaky;
        a.warnings.push(`flaky tests quarantined in ${label}test (\`${c.cmd}\`): ${rep.flaky.slice(0, 10).join(", ")}; they gave different results across ${a.baselineRuns} runs on the untouched base and are not blamed on candidates`);
      }
      continue;
    }
    const r = await exec(a.run, c.cmd, cwd, c.timeoutMs, env);
    c.baseline = r.timedOut ? "timeout" : r.code === 0 ? "pass" : "fail";
    c.baselineTail = tail(r.tail);
  }
}

async function baselineBlock(a: BaselineArgs, snap: string, env: Record<string, string> | undefined): Promise<void> {
  await baselineCommands(a, a.commands, snap, env, "");
  for (const p of a.packages) await baselineCommands(a, p.commands, path.join(snap, p.root), env, `${p.root}: `);
}

async function runBaselineSuite(a: BaselineArgs): Promise<{ linkDeps: boolean; env?: DepEnv }> {
  const tmpRoot = path.join(a.dataDir, "tmp");
  fs.mkdirSync(tmpRoot, { recursive: true });
  const work = fs.mkdtempSync(path.join(tmpRoot, "onboard-"));
  const snap = path.join(work, "repo");
  const link = path.join(snap, "node_modules");
  let linked = false;
  let env: DepEnv | undefined;
  try {
    snapshotRepo(a.src, a.sha, snap);

    const srcModules = path.join(a.src, "node_modules");
    if (a.wantLink) {
      if (fs.existsSync(srcModules) && fs.statSync(srcModules).isDirectory() && !fs.existsSync(link)) {
        fs.symlinkSync(srcModules, link, "junction");
        linked = true;
        a.warnings.push("baseline used node_modules linked from the client checkout (not installed from the committed lockfile); results may differ from a clean install");
      } else a.warnings.push("linkDeps requested but the client checkout has no node_modules; falling back to the dependency environment");
    }

    // Per-repo dependency environment (node_modules in a factory-owned dir, python venv): never the global toolchain.
    let setupFailed = false;
    if (!linked) {
      const targets = [{ relDir: "", stack: a.stack, pm: a.packageManager, setup: a.setupCmd }, ...a.packages.map((p) => ({ relDir: p.root, stack: p.stack, pm: undefined as string | undefined, setup: undefined as string | undefined }))];
      const envs: DepEnv[] = [];
      let handled = false;
      for (const tg of targets) {
        const provider = providerFor(tg.stack);
        if (!provider) continue;
        handled = true;
        const args: EnvPrepareArgs = {
          repoId: a.repoId,
          dataDir: a.dataDir,
          dir: tg.relDir ? path.join(snap, tg.relDir) : snap,
          relDir: tg.relDir,
          stack: tg.stack,
          ...(tg.pm ? { packageManager: tg.pm } : {}),
          ...(tg.setup ? { setupCmd: tg.setup } : {}),
          timeoutMs: a.timeouts.setup,
          run: (cmd, cwd, ms, e) => exec(a.run, cmd, cwd, ms, e),
        };
        let prepared: DepEnv;
        try {
          prepared = await provider.prepare(args);
        } catch (e) {
          prepared = { kind: tg.stack, vars: {}, links: [], preparedAt: new Date().toISOString(), notes: [`environment provider threw: ${e instanceof Error ? e.message : String(e)}`] };
        }
        envs.push(prepared);
        for (const n of prepared.notes) a.warnings.push(`environment${tg.relDir ? ` (${tg.relDir})` : ""}: ${n}`);
        // a provider reports an install failure through notes and empty links/vars; nothing was prepared then
        if (prepared.links.length === 0 && Object.keys(prepared.vars).length === 0 && prepared.notes.some((n) => /fail|error|timed out|threw/i.test(n))) setupFailed = true;
      }
      env = mergeEnvs(envs);
      // stacks without a provider (go, rust, make): the detected setup command runs in the snapshot, as before
      if (!handled && a.setupCmd) {
        const r = await exec(a.run, a.setupCmd, snap, a.timeouts.setup);
        if (r.timedOut || r.code !== 0) {
          setupFailed = true;
          a.warnings.push(`baseline setup \`${a.setupCmd}\` ${r.timedOut ? `timed out after ${a.timeouts.setup}ms` : `failed (exit ${r.code})`}; baseline commands were NOT run, so pre-existing failures are unknown. Output tail: ${firstLines(r.tail)}`);
        }
      }
      if (env && env.links.length > 0) linkEnvIntoWorktree(snap, env);
    }
    if (setupFailed) {
      a.warnings.push("baseline commands were NOT run because dependency setup failed, so pre-existing failures are unknown");
      return { linkDeps: false };
    }

    await baselineBlock(a, snap, env && Object.keys(env.vars).length > 0 ? env.vars : undefined);
    return { linkDeps: linked, ...(env ? { env } : {}) };
  } finally {
    if (linked) removeLink(link);
    if (env) unlinkEnvFromWorktree(snap, env); // links only; never the targets
    try {
      // never recurse through a surviving link into the client's node_modules
      if (!linked || !fs.existsSync(link)) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      else a.warnings.push(`could not detach linked node_modules; left temp dir ${work} in place`);
    } catch (e) {
      a.warnings.push(`could not clean temp dir ${work}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
