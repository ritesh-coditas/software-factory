import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Load `<cwd>/.env` into process.env (existing variables win; nothing is printed). Keys stay in the environment only:
 * config files reference them by variable NAME. `.env` is gitignored.
 */
export function loadDotEnv(dir: string = process.cwd()): boolean {
  const file = path.join(dir, ".env");
  if (!fs.existsSync(file)) return false;
  try {
    const before = { ...process.env };
    process.loadEnvFile(file);
    // loadEnvFile never overrides existing values, but restore defensively in case a runtime does.
    for (const [k, v] of Object.entries(before)) if (v !== undefined) process.env[k] = v;
    return true;
  } catch {
    return false;
  }
}

/**
 * Where the factory keeps its data (DB, repo caches, worktrees, environments) when neither --data-dir nor
 * FACTORY_DATA_DIR is given. Never inside the factory's own checkout: worktrees under it would resolve the FACTORY's
 * node_modules (its TypeScript, vitest) for every client command (`npm run` puts each parent's node_modules/.bin on PATH).
 * Never a path with spaces: models write unquoted `cd C:/Users/First Last/...` and break.
 *   Windows: %LOCALAPPDATA%\software-factory, or <SystemDrive>\factory-data when that path has a space.
 *   Elsewhere: $XDG_DATA_HOME/software-factory or ~/.local/share/software-factory, or /var/tmp/software-factory with a space.
 */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, "software-factory") : undefined;
    if (local && !/\s/.test(local)) return local;
    return path.win32.join(`${(env.SystemDrive ?? "C:").replace(/[\\/]+$/, "")}\\`, "factory-data");
  }
  const base = env.XDG_DATA_HOME ? path.posix.join(env.XDG_DATA_HOME, "software-factory") : path.posix.join(home, ".local", "share", "software-factory");
  return /\s/.test(base) ? "/var/tmp/software-factory" : base;
}
