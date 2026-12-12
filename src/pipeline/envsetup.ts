import { withPathLock } from "../vcs/lock.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { runShell } from "../eval/gitutil.ts";
import type { RepoConfig } from "../schemas/index.ts";
import { addExcludes, type LinkSpec } from "../vcs/index.ts";
import { detachLinks, rmDir, tryGit } from "../vcs/util.ts";
import { classifyRegistryProbe, preflightCmd } from "../uikit/preflight.ts";
import type { PipelineDeps } from "./types.ts";

export interface SetupOutcome {
  /** False when the repo is in link mode or has no setup command (nothing to do). */
  ran: boolean;
  ok: boolean;
  detail: string;
  ms: number;
}

/** Directories an install typically creates; hidden from git in the worktree when they exist afterwards. */
const INSTALL_DIRS = ["node_modules", ".venv", "venv"];

/** Variables setupCmd sees on top of the scrubbed environment: the tool's fixed vars, plus the allowlisted host variables. */
export function setupEnvFor(repo: Pick<RepoConfig, "setupVars" | "setupEnv">, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...repo.setupVars };
  for (const name of repo.setupEnv) if (host[name] !== undefined) env[name] = host[name];
  return env;
}

/**
 * Give a fresh worktree its own dependencies (like a fresh clone): run the repo's setup command inside it, with the
 * scrubbed environment (only `setupEnv` host variables pass through) and a hard timeout. Runs before any worker starts,
 * so the worker itself never installs anything (the guard still denies package installs).
 */
export function prepareEnvironment(deps: Pick<PipelineDeps, "setupShell">, repo: RepoConfig, wtPath: string): SetupOutcome {
  if (repo.envMode !== "install" || !repo.setupCmd) return { ran: false, ok: true, detail: "", ms: 0 };
  const run = deps.setupShell ?? runShell;
  let r;
  try {
    r = run(repo.setupCmd, wtPath, repo.setupTimeoutMs, setupEnvFor(repo));
  } catch (e) {
    return { ran: true, ok: false, detail: `setup runner threw: ${e instanceof Error ? e.message : String(e)}`, ms: 0 };
  }
  if (r.timedOut || r.code !== 0) {
    const tail = r.tail.trim().slice(-600).replace(/\s+/g, " ");
    return { ran: true, ok: false, ms: r.ms, detail: `environment setup \`${repo.setupCmd}\` ${r.timedOut ? `timed out after ${repo.setupTimeoutMs}ms` : `failed (exit ${r.code})`}: ${tail}` };
  }
  const made = INSTALL_DIRS.filter((d) => fs.existsSync(path.join(wtPath, d)));
  if (made.length > 0) addExcludes(wtPath, made);
  return { ran: true, ok: true, detail: "", ms: r.ms };
}

/* ------------------------------------------------------------------ golden environment */

/**
 * The environment seam. Every factory worktree of a work order needs the client's dependencies (and generated code). The
 * host implementation below builds ONE "golden" environment per (repo, base commit, setup command): a clean detached
 * checkout of the base, setupCmd run once inside it, then VERIFIED, and links its ignored directories (node_modules,
 * .venv, generated code) into each worktree. A container implementation can replace it later behind the same calls
 * (`ensureGoldenEnv` -> where the deps live, `envLinkSpec` -> what a worktree gets); stages never see the difference.
 *
 * Why not install per worktree (the old "install" mode): 3+ minutes per worktree, and every candidate repeated it.
 * Why not link the client's checkout (the old "link" mode): it is the client's working copy (uncommitted changes, other
 * branches' dependencies), so the factory tested against an environment it did not control.
 */
export interface GoldenEnv {
  /** Absolute path of the environment's checkout. */
  root: string;
  baseSha: string;
  /** Ignored directories the setup produced (node_modules, .venv, generated code), repo-relative, linked into worktrees. */
  links: string[];
  /** Tool -> installed version, for the receipt (e.g. { typescript: "5.9.3" }). */
  toolchain: Record<string, string>;
  /** Non-fatal findings worth showing (e.g. node_modules in a parent directory). */
  warnings: string[];
  setupMs: number;
  /** Setup command the environment was built with (a changed command rebuilds it). */
  setupCmd: string;
  createdAt: string;
}

/** Packages whose resolution decides which compiler / linter / test runner a gate uses. */
export const TOOLCHAIN_PACKAGES = ["typescript", "eslint", "vitest", "jest", "mocha", "prettier", "@playwright/test"];
/** Below this much free disk the setup is not even attempted (installs half-written by ENOSPC look like code failures). */
export const MIN_FREE_BYTES = 2 * 1024 ** 3;

const envKey = (repo: Pick<RepoConfig, "setupCmd" | "setupVars">, baseSha: string): string =>
  `${baseSha.slice(0, 12)}-${createHash("sha256").update(JSON.stringify([repo.setupCmd ?? "", repo.setupVars ?? {}])).digest("hex").slice(0, 8)}`;

export function goldenEnvDir(dataDir: string, repoId: string, baseSha: string, repo: Pick<RepoConfig, "setupCmd" | "setupVars">): string {
  return path.join(dataDir, "envs", repoId, envKey(repo, baseSha));
}

const markerFor = (root: string): string => `${root}.json`;

/** Directories named node_modules found in parents of `dir`: Node resolution and `npm run`'s PATH walk up into them. */
export function ancestorNodeModules(dir: string): string[] {
  const out: string[] = [];
  let cur = path.dirname(path.resolve(dir));
  for (;;) {
    const nm = path.join(cur, "node_modules");
    try {
      if (fs.statSync(nm).isDirectory()) out.push(nm);
    } catch {
      /* none here */
    }
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return out;
}

const realOrSelf = (p: string): string => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const within = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Which declared tools the environment really provides. Every tool the repo DECLARES (package.json dependencies) must
 * resolve inside `root`; one that resolves anywhere else (a parent node_modules, the factory's own install) means gates
 * would run a different compiler than the client's (run wo_1c11: the factory's TypeScript 7 instead of the repo's 5.9).
 */
export function verifyToolchain(root: string, uiKit?: { package: string; version?: string }): { toolchain: Record<string, string>; problems: string[] } {
  const toolchain: Record<string, string> = {};
  const problems: string[] = [];
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    return { toolchain, problems }; // not a node project: nothing to resolve
  }
  const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  const req = createRequire(path.join(root, "__factory_probe__.js"));
  const realRoot = realOrSelf(root);
  const wanted = [...TOOLCHAIN_PACKAGES.filter((t) => declared.has(t)), ...(uiKit ? [uiKit.package] : [])];
  for (const name of wanted) {
    if (uiKit && name === uiKit.package && !declared.has(name)) {
      problems.push(`${name} is not a dependency of this repo at the base commit: run \`intent ui-bootstrap <repo-id>\`, review and merge that branch (with the lockfile), then run again`);
      continue;
    }
    let resolved: string;
    try {
      resolved = req.resolve(`${name}/package.json`);
    } catch {
      problems.push(`${name} is a declared dependency but is not installed in the environment (did the setup command install devDependencies?)`);
      continue;
    }
    const real = realOrSelf(resolved);
    if (!within(real, realRoot)) {
      problems.push(`${name} resolves to ${real}, outside the environment: a parent directory's node_modules would supply the gates' ${name}`);
      continue;
    }
    try {
      toolchain[name] = String(JSON.parse(fs.readFileSync(resolved, "utf8")).version ?? "?");
    } catch {
      toolchain[name] = "?";
    }
    if (uiKit && name === uiKit.package && uiKit.version && toolchain[name] !== uiKit.version) problems.push(`${name} ${toolchain[name]} is installed but the repo's UI kit policy pins ${uiKit.version}`);
  }
  if (uiKit) {
    // Sunset's own peers must be ONE copy shared with the app (charts are built from the app's recharts).
    for (const peer of ["react", "react-dom", "recharts"]) {
      try {
        const real = realOrSelf(req.resolve(`${peer}/package.json`));
        if (!within(real, realRoot)) problems.push(`${peer} resolves to ${real}, outside the environment: ${uiKit.package} needs the same ${peer} copy the app uses`);
      } catch {
        if (peer !== "recharts" || declared.has("recharts")) problems.push(`${peer} (a peer dependency of ${uiKit.package}) is not installed in the environment`);
      }
    }
  }
  return { toolchain, problems };
}

/**
 * Directories the setup produced in `root` (untracked: ignored ones such as node_modules or generated code, and plain
 * untracked ones when the repo does not ignore them), repo-relative POSIX, without `.git`.
 */
export function ignoredDirs(root: string): string[] {
  const dirs = new Set<string>();
  for (const extra of [["--ignored", "--exclude-standard"], ["--exclude-standard"]]) {
    const r = tryGit(root, ["ls-files", "--others", ...extra, "--directory", "-z"]);
    if (r.code !== 0) continue;
    for (const e of r.stdout.split("\0")) {
      const d = e.endsWith("/") ? e.replace(/\/+$/, "") : "";
      if (d && !d.split("/").includes(".git")) dirs.add(d);
    }
  }
  return [...dirs].sort();
}

function freeBytes(dir: string): number | undefined {
  try {
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return undefined;
  }
}

function removeEnv(cache: string, root: string): void {
  if (fs.existsSync(root)) detachLinks(root);
  const r = tryGit(cache, ["worktree", "remove", "--force", "--force", root]);
  if (r.code !== 0 && fs.existsSync(root)) rmDir(root);
  tryGit(cache, ["worktree", "prune"]);
  try {
    fs.rmSync(markerFor(root), { force: true });
  } catch {
    /* best effort */
  }
}

/**
 * The verified environment for `baseSha` (install mode), built on first use. Throws with the exact reason when it cannot
 * be built or does not verify, so a work order stops at its first stage instead of failing every gate in implementing.
 */
export function ensureGoldenEnv(deps: Pick<PipelineDeps, "setupShell" | "log"> & { paths: { dataDir: string } }, repo: RepoConfig, cache: string, baseSha: string): GoldenEnv {
  const root = goldenEnvDir(deps.paths.dataDir, repo.repoId, baseSha, repo);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  // Two runners of the same repo may need the same environment at once: one builds, the other waits and reuses it.
  return withPathLock(root, () => ensureGoldenEnvUnlocked(deps, repo, cache, baseSha, root));
}

function ensureGoldenEnvUnlocked(deps: Pick<PipelineDeps, "setupShell" | "log"> & { paths: { dataDir: string } }, repo: RepoConfig, cache: string, baseSha: string, root: string): GoldenEnv {
  const marker = markerFor(root);
  try {
    const m = JSON.parse(fs.readFileSync(marker, "utf8")) as GoldenEnv;
    if (m.root === root && fs.existsSync(root)) return m;
  } catch {
    /* not built yet */
  }
  if (fs.existsSync(root)) removeEnv(cache, root); // a half-built environment from a crashed run
  const free = freeBytes(deps.paths.dataDir);
  if (free !== undefined && free < MIN_FREE_BYTES) {
    throw new Error(`environment for ${repo.repoId}@${baseSha.slice(0, 8)}: only ${(free / 1024 ** 3).toFixed(1)} GB free on the data drive (need ${MIN_FREE_BYTES / 1024 ** 3} GB); free disk space first`);
  }
  fs.mkdirSync(path.dirname(root), { recursive: true });
  if (repo.uiKit && repo.envMode === "install") {
    const run = deps.setupShell ?? runShell;
    const r = run(preflightCmd(repo.uiKit), deps.paths.dataDir, 60_000, setupEnvFor(repo));
    const probe = classifyRegistryProbe(r.code, `${r.tail}`, r.timedOut, repo.uiKit);
    if (!probe.ok) throw new Error(`environment for ${repo.repoId}@${baseSha.slice(0, 8)}: ${probe.message}`);
  }
  const add = tryGit(cache, ["worktree", "add", "-q", "--detach", root, baseSha]);
  if (add.code !== 0) throw new Error(`environment for ${repo.repoId}: git worktree add failed: ${add.stderr.trim()}`);
  const fail = (msg: string): never => {
    removeEnv(cache, root);
    throw new Error(`environment for ${repo.repoId}@${baseSha.slice(0, 8)}: ${msg}`);
  };
  const setup = prepareEnvironment(deps, repo, root);
  if (!setup.ok) fail(setup.detail);
  const { toolchain, problems } = verifyToolchain(root, repo.uiKit && repo.uiKit.enforce !== "off" ? { package: repo.uiKit.package, version: repo.uiKit.version } : undefined);
  if (problems.length > 0) fail(`the environment does not provide the repo's own toolchain: ${problems.join("; ")}`);
  const parents = ancestorNodeModules(root);
  const warnings = parents.length > 0 ? [`node_modules in parent directories (${parents.join(", ")}): an UNDECLARED tool or package would be picked up from there`] : [];
  const env: GoldenEnv = { root, baseSha, links: ignoredDirs(root), toolchain, warnings, setupMs: setup.ms, setupCmd: repo.setupCmd ?? "", createdAt: new Date().toISOString() };
  fs.writeFileSync(marker, JSON.stringify(env, null, 2));
  deps.log(`environment ${repo.repoId}@${baseSha.slice(0, 8)} ready in ${Math.round(setup.ms / 1000)}s: ${Object.entries(toolchain).map(([k, v]) => `${k} ${v}`).join(", ") || "no node toolchain"}; links ${env.links.join(", ") || "(none)"}`);
  for (const w of warnings) deps.log(`environment ${repo.repoId}: ${w}`);
  return env;
}

/** What a worktree gets linked from the golden environment. */
export function envLinkSpec(env: GoldenEnv): LinkSpec | undefined {
  return env.links.length > 0 ? { sourceRoot: env.root, paths: env.links } : undefined;
}
