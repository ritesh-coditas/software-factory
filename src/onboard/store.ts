import fs from "node:fs";
import path from "node:path";
import { RepoConfigSchema, type RepoConfig } from "../schemas/index.ts";

const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertRepoId(repoId: string): void {
  if (!REPO_ID.test(repoId) || repoId.includes("..")) throw new Error(`invalid repoId "${repoId}" (letters, digits, ".", "_", "-"; must start alphanumeric)`);
}

export function repoConfigPath(dataDir: string, repoId: string): string {
  assertRepoId(repoId);
  return path.join(dataDir, "repos", repoId, "repo.json");
}

/** Validate and persist atomically (tmp file + rename). Returns the written path. */
export function saveRepoConfig(dataDir: string, config: RepoConfig): string {
  const parsed = RepoConfigSchema.parse(config);
  const file = repoConfigPath(dataDir, parsed.repoId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return file;
}

/** Load a persisted config; `undefined` if the repo was never onboarded. Throws on a corrupt/invalid file. */
export function loadRepoConfig(dataDir: string, repoId: string): RepoConfig | undefined {
  const file = repoConfigPath(dataDir, repoId);
  if (!fs.existsSync(file)) return undefined;
  return RepoConfigSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

/** All onboarded repos (sorted by repoId). Unreadable/invalid entries are skipped. */
export function listRepos(dataDir: string): RepoConfig[] {
  const root = path.join(dataDir, "repos");
  if (!fs.existsSync(root)) return [];
  const out: RepoConfig[] = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || !REPO_ID.test(e.name)) continue;
    try {
      const c = loadRepoConfig(dataDir, e.name);
      if (c) out.push(c);
    } catch {
      /* skip corrupt entry */
    }
  }
  return out.sort((a, b) => a.repoId.localeCompare(b.repoId));
}
