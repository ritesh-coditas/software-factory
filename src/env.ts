import fs from "node:fs";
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
