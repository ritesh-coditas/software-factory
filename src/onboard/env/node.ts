import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DepEnv } from "../../schemas/index.ts";
import type { EnvPrepareArgs, EnvProvider, ToolSpec } from "./types.ts";

type Pm = "npm" | "pnpm" | "yarn" | "bun";

const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
/** Config files that change what an install does; copied next to the manifest. */
const CONFIG_FILES = [".npmrc", ".yarnrc.yml", ".yarnrc", "pnpm-workspace.yaml", "bunfig.toml"];
/** Directories an install may read (patches, a pinned yarn release); copied only when present. */
const CONFIG_DIRS = ["patches", ".yarn/patches", ".yarn/releases", ".yarn/plugins"];
const HASH_FILE = ".factory-lock-hash";
const MAX_WORKSPACE_MANIFESTS = 300;

const HINTS: Record<Pm, string> = {
  npm: "npm ships with Node.js; install Node.js 20+ (https://nodejs.org) and make sure `npm` is on PATH",
  pnpm: "install pnpm (`corepack enable pnpm` or `npm i -g pnpm`) and make sure `pnpm` is on PATH",
  yarn: "install yarn (`corepack enable yarn` or `npm i -g yarn`) and make sure `yarn` is on PATH",
  bun: "install bun (https://bun.sh) and make sure `bun` is on PATH",
};

function asPm(v: string | undefined): Pm | undefined {
  return v === "npm" || v === "pnpm" || v === "yarn" || v === "bun" ? v : undefined;
}

/** Directory name for a package root: `""` -> `root`, `packages/web` -> `packages__web`. */
export function depsSlug(relDir: string): string {
  const s = relDir
    .split("/")
    .filter((p) => p && p !== ".")
    .join("__")
    .replace(/[^A-Za-z0-9._@-]/g, "_");
  return s || "root";
}

const exists = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

function readPkg(dir: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return undefined;
  }
}

const keyCount = (v: unknown): number => (v && typeof v === "object" ? Object.keys(v).length : 0);

function pickPm(args: EnvPrepareArgs, dir: string, pkg: Record<string, unknown>): Pm {
  const given = asPm(args.packageManager);
  if (given) return given;
  const has = (f: string) => exists(path.join(dir, f));
  if (has("pnpm-lock.yaml")) return "pnpm";
  if (has("yarn.lock")) return "yarn";
  if (has("bun.lock") || has("bun.lockb")) return "bun";
  if (has("package-lock.json") || has("npm-shrinkwrap.json")) return "npm";
  const m = /^(pnpm|yarn|bun|npm)@/.exec(typeof pkg.packageManager === "string" ? pkg.packageManager : "");
  return asPm(m?.[1]) ?? asPm(/^(pnpm|yarn|bun|npm)\b/.exec(args.setupCmd ?? "")?.[1]) ?? "npm";
}

function isYarnBerry(dir: string, pkg: Record<string, unknown>): boolean {
  if (exists(path.join(dir, ".yarnrc.yml"))) return true;
  const m = /^yarn@(\d+)/.exec(typeof pkg.packageManager === "string" ? pkg.packageManager : "");
  if (m) return Number(m[1]) >= 2;
  try {
    return /^__metadata:/m.test(fs.readFileSync(path.join(dir, "yarn.lock"), "utf8"));
  } catch {
    return false;
  }
}

const q = (p: string): string => `"${p.replace(/"/g, '\\"')}"`;

interface Plan {
  pm: Pm;
  cmd: string;
  /** Same command with install scripts disabled (retry when a `prepare`/`postinstall` script needs the project sources). */
  cmdNoScripts: string;
  hasLock: boolean;
  /** Env vars for the install AND for later commands in the repo. */
  vars: Record<string, string>;
}

/**
 * NOTE: `runShell` scrubs every `NPM_*` variable (secret hygiene), so `npm_config_cache` / `npm_config_store_dir` never reach the child.
 * Cache locations are therefore ALSO passed as command-line flags; the env vars are still returned in `DepEnv.vars` for runners that keep them.
 */
function plan(pm: Pm, dir: string, pkg: Record<string, unknown>, cacheRoot: string): Plan {
  const has = (f: string) => exists(path.join(dir, f));
  const vars: Record<string, string> = {};
  const hasLockFor = {
    npm: has("package-lock.json") || has("npm-shrinkwrap.json"),
    pnpm: has("pnpm-lock.yaml"),
    yarn: has("yarn.lock"),
    bun: has("bun.lock") || has("bun.lockb"),
  };
  const hasLock = hasLockFor[pm];
  const corepack = path.join(cacheRoot, "corepack");
  switch (pm) {
    case "npm": {
      const cache = path.join(cacheRoot, "npm");
      vars.npm_config_cache = cache;
      vars.npm_config_update_notifier = "false";
      vars.npm_config_audit = "false";
      vars.npm_config_fund = "false";
      const base = `${hasLock ? "npm ci" : "npm install"} --cache ${q(cache)} --no-audit --no-fund`;
      return { pm, hasLock, vars, cmd: base, cmdNoScripts: `${base} --ignore-scripts` };
    }
    case "pnpm": {
      const store = path.join(cacheRoot, "pnpm-store");
      vars.npm_config_store_dir = store;
      vars.COREPACK_HOME = corepack;
      vars.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
      const base = `pnpm install ${hasLock ? "--frozen-lockfile" : "--no-frozen-lockfile"} --store-dir ${q(store)}`;
      return { pm, hasLock, vars, cmd: base, cmdNoScripts: `${base} --ignore-scripts` };
    }
    case "yarn": {
      const cache = path.join(cacheRoot, "yarn");
      vars.YARN_CACHE_FOLDER = cache;
      vars.COREPACK_HOME = corepack;
      vars.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
      if (isYarnBerry(dir, pkg)) {
        // berry defaults to Plug'n'Play and a global cache in the user's home: force a real node_modules and a factory-owned cache
        vars.YARN_NODE_LINKER = "node-modules";
        vars.YARN_ENABLE_GLOBAL_CACHE = "false";
        vars.YARN_GLOBAL_FOLDER = path.join(cacheRoot, "yarn-global");
        const base = hasLock ? "yarn install --immutable" : "yarn install";
        return { pm, hasLock, vars, cmd: base, cmdNoScripts: `${base} --mode=skip-build` };
      }
      const base = `${hasLock ? "yarn install --frozen-lockfile" : "yarn install"} --cache-folder ${q(cache)}`;
      return { pm, hasLock, vars, cmd: base, cmdNoScripts: `${base} --ignore-scripts` };
    }
    default: {
      const cache = path.join(cacheRoot, "bun");
      vars.BUN_INSTALL_CACHE_DIR = cache;
      const base = `${hasLock ? "bun install --frozen-lockfile" : "bun install"} --cache-dir ${q(cache)}`;
      return { pm, hasLock, vars, cmd: base, cmdNoScripts: `${base} --ignore-scripts` };
    }
  }
}

function copyIfExists(from: string, to: string): boolean {
  if (!exists(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

function copyDir(from: string, to: string): void {
  if (!exists(from)) return;
  fs.cpSync(from, to, { recursive: true, dereference: false, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src) });
}

/** Every package.json below `root` (workspaces), skipping node_modules/.git, as paths relative to `root`. */
function workspaceManifests(root: string): string[] {
  const found: string[] = [];
  const walk = (rel: string): void => {
    if (found.length >= MAX_WORKSPACE_MANIFESTS) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === ".git" || e.name.startsWith(".")) continue;
        walk(r);
      } else if (e.name === "package.json" && rel) found.push(r);
    }
  };
  walk("");
  return found;
}

function hashInputs(dir: string, plan: Plan, extra: string[]): string {
  const h = createHash("sha256");
  h.update(plan.cmd);
  for (const f of ["package.json", ...LOCKFILES, ...CONFIG_FILES, ...extra]) {
    try {
      h.update(`\n#${f}\n`);
      h.update(fs.readFileSync(path.join(dir, f)));
    } catch {
      /* absent file contributes only its name */
    }
  }
  return h.digest("hex");
}

const tailOf = (s: string, n = 800): string => s.replace(/\s+$/, "").slice(-n);

function emptyEnv(notes: string[], dir?: string): DepEnv {
  return { kind: "node", ...(dir ? { dir } : {}), vars: {}, links: [], preparedAt: new Date().toISOString(), notes };
}

async function prepare(args: EnvPrepareArgs): Promise<DepEnv> {
  const dataDir = path.resolve(args.dataDir);
  const depsDir = path.join(dataDir, "repos", args.repoId, "deps", depsSlug(args.relDir));
  const cacheRoot = path.join(dataDir, "cache");
  try {
    const pkg = readPkg(args.dir);
    if (!pkg) return emptyEnv([`no readable package.json in ${args.relDir || "."}; nothing to install`]);
    const isWorkspace = pkg.workspaces !== undefined || exists(path.join(args.dir, "pnpm-workspace.yaml"));
    const depCount = keyCount(pkg.dependencies) + keyCount(pkg.devDependencies) + keyCount(pkg.optionalDependencies);
    if (depCount === 0 && !isWorkspace) return emptyEnv(["package.json declares no dependencies; install skipped"]);

    const pl = plan(pickPm(args, args.dir, pkg), args.dir, pkg, cacheRoot);
    const notes: string[] = [];
    const nm = path.join(depsDir, "node_modules");
    const link = { name: args.relDir ? `${args.relDir.replace(/^\/+|\/+$/g, "")}/node_modules` : "node_modules", target: nm };
    const wsManifests = isWorkspace ? workspaceManifests(args.dir) : [];
    const hash = hashInputs(args.dir, pl, wsManifests);

    const result = (extraNotes: string[]): DepEnv => ({ kind: "node", dir: depsDir, vars: pl.vars, links: [link], preparedAt: new Date().toISOString(), notes: extraNotes });

    // idempotent: same manifests + lockfile and an existing node_modules -> nothing to do
    let previous = "";
    try {
      previous = fs.readFileSync(path.join(depsDir, HASH_FILE), "utf8").trim();
    } catch {
      /* first run */
    }
    if (previous === hash && exists(nm)) return result([`dependencies unchanged (${pl.pm}); reused ${nm}`]);

    // stage the manifests into the factory-owned dir (a stale node_modules is a real dir here: safe to delete)
    fs.mkdirSync(depsDir, { recursive: true });
    fs.rmSync(path.join(depsDir, HASH_FILE), { force: true });
    if (exists(nm)) fs.rmSync(nm, { recursive: true, force: true });
    copyIfExists(path.join(args.dir, "package.json"), path.join(depsDir, "package.json"));
    for (const f of [...LOCKFILES, ...CONFIG_FILES]) copyIfExists(path.join(args.dir, f), path.join(depsDir, f));
    for (const d of CONFIG_DIRS) copyDir(path.join(args.dir, d), path.join(depsDir, d));
    for (const m of wsManifests) copyIfExists(path.join(args.dir, m), path.join(depsDir, m));
    if (wsManifests.length > 0) notes.push(`workspace root: installed from ${wsManifests.length} copied package.json files; workspace packages themselves are not present in the deps dir`);
    if (!pl.hasLock) notes.push(`no ${pl.pm} lockfile committed; used a plain install (versions may drift)`);
    const pkgText = JSON.stringify(pkg);
    if (/"(?:file|link|portal):\.{0,2}[\\/]/.test(pkgText)) notes.push("package.json has local file:/link: dependencies; they resolve relative to the source dir and may be missing in the deps dir");

    const run = async (cmd: string) => args.run(cmd, depsDir, args.timeoutMs, pl.vars);
    let r = await run(pl.cmd);
    if (r.code !== 0 && !r.timedOut && pl.cmdNoScripts !== pl.cmd) {
      // typical cause: a `prepare`/`postinstall` script that needs the project sources (husky, `npm run build`), which are not here
      const retry = await run(pl.cmdNoScripts);
      if (retry.code === 0) {
        notes.push(`install succeeded only without lifecycle scripts (\`${pl.cmdNoScripts}\`); native post-install steps were skipped. First failure: ${tailOf(r.tail, 300)}`);
        r = retry;
      }
    }
    if (r.code !== 0) {
      return emptyEnv([`dependency install failed (${pl.cmd}${r.timedOut ? ", timed out" : `, exit ${r.code}`}): ${tailOf(r.tail)}`, ...notes], depsDir);
    }
    if (!exists(nm)) {
      fs.mkdirSync(nm, { recursive: true });
      notes.push(`${pl.pm} did not create node_modules (nothing to install?); created an empty one`);
    }
    fs.writeFileSync(path.join(depsDir, HASH_FILE), `${hash}\n`);
    notes.unshift(`installed with \`${pl.cmd}\` into ${depsDir}`);
    return result(notes);
  } catch (e) {
    return emptyEnv([`dependency install failed: ${(e as Error).message}`], depsDir);
  }
}

export const nodeEnvProvider: EnvProvider = {
  handles: (stack) => stack === "node" || stack.startsWith("node/"),
  tools({ packageManager }): ToolSpec[] {
    const out: ToolSpec[] = [{ name: "node", check: "node --version", hint: "install Node.js 20+ (https://nodejs.org) and make sure `node` is on PATH" }];
    const pm = asPm(packageManager) ?? "npm";
    out.push({ name: pm, check: `${pm} --version`, hint: HINTS[pm] });
    return out;
  },
  prepare,
};

const safeRel = (name: string): boolean => name !== "" && !path.isAbsolute(name) && !name.split(/[\\/]/).includes("..");

/**
 * Link every `env.links` entry into `worktree` (junction on Windows, dir symlink elsewhere). Never replaces anything that already exists at the
 * link path (a client `node_modules`, a previous link) and skips links whose target is missing.
 */
export function linkNodeModules(worktree: string, env: DepEnv): { linked: string[]; skipped: string[] } {
  const linked: string[] = [];
  const skipped: string[] = [];
  for (const l of env.links) {
    const at = path.join(worktree, l.name);
    if (!safeRel(l.name) || !fs.existsSync(l.target) || exists(at)) {
      skipped.push(l.name);
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.symlinkSync(l.target, at, "junction");
      linked.push(l.name);
    } catch {
      skipped.push(l.name);
    }
  }
  return { linked, skipped };
}

/**
 * Remove the links `linkNodeModules` created. Only symlinks/junctions are removed, and only the link itself (unlink/rmdir): the target's contents
 * are never touched and a real directory at the link path is left alone. Returns the link names that were removed.
 */
export function unlinkNodeModules(worktree: string, env: DepEnv): string[] {
  const removed: string[] = [];
  for (const l of env.links) {
    if (!safeRel(l.name)) continue;
    const at = path.join(worktree, l.name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(at);
    } catch {
      continue;
    }
    if (!st.isSymbolicLink()) continue;
    try {
      fs.unlinkSync(at);
    } catch {
      try {
        fs.rmdirSync(at); // non-recursive: removes the junction itself on Windows
      } catch {
        continue;
      }
    }
    removed.push(l.name);
  }
  return removed;
}
