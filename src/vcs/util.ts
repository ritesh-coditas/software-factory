import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveSha } from "../eval/gitutil.ts";

/** Identity used for every commit the factory itself makes (cache config + commitAll + rebase). */
export const FACTORY_IDENTITY = { name: "factory", email: "factory@factory.local" } as const;

export const IDENTITY_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: FACTORY_IDENTITY.name,
  GIT_AUTHOR_EMAIL: FACTORY_IDENTITY.email,
  GIT_COMMITTER_NAME: FACTORY_IDENTITY.name,
  GIT_COMMITTER_EMAIL: FACTORY_IDENTITY.email,
};

export type VcsErrorCode = "BAD_NAME" | "BAD_REF" | "BRANCH_EXISTS" | "PATH_EXISTS" | "NOT_A_REPO" | "CACHE_MISMATCH" | "DIRTY" | "EMPTY_MESSAGE" | "GIT";

export class VcsError extends Error {
  readonly code: VcsErrorCode;
  constructor(code: VcsErrorCode, message: string) {
    super(message);
    this.name = "VcsError";
    this.code = code;
  }
}

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Like gitutil.git but never throws on a non-zero exit: callers that branch on the exit code (rebase, diff --quiet). */
export function tryGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): GitResult {
  const r = spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? r.error.message : "") };
}

/** Normalise a git-reported path to POSIX separators with no leading "./". */
export function posix(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Resolve a ref/sha to a full commit sha. Refuses option-looking refs; throws VcsError(BAD_REF). */
export function resolveRef(repo: string, ref: string): string {
  if (typeof ref !== "string" || ref.length === 0 || ref.startsWith("-") || /[\0\n\r]/.test(ref)) {
    throw new VcsError("BAD_REF", `invalid ref: ${JSON.stringify(ref)}`);
  }
  try {
    return resolveSha(repo, ref);
  } catch (e) {
    throw new VcsError("BAD_REF", `cannot resolve ref ${JSON.stringify(ref)}: ${(e as Error).message}`);
  }
}

/** Path equality that tolerates Windows case-insensitivity, 8.3 short names and slash style. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let r = path.resolve(p);
    try {
      r = fs.realpathSync.native(r);
    } catch {
      /* path may not exist (already removed): fall back to lexical form */
    }
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** True for symlinks AND Windows junctions (lstat reports both as symbolic links). */
export function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Remove a link itself, never what it points at. */
export function unlinkLink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p); // a Windows junction can need rmdir; rmdir on a link removes only the link
  }
}

/**
 * Detach every symlink/junction under `root` (factory-made dependency links into the client checkout) WITHOUT following
 * it, so a recursive delete of `root` can never reach the client's files. Does not descend into links, `.git`, or a real
 * `node_modules`. Returns how many links were removed.
 */
export function detachLinks(root: string, maxDepth = 12): number {
  let removed = 0;
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          unlinkLink(full);
          removed++;
        } catch {
          /* leave it: rmDir below must then refuse (see rmDir) */
        }
      } else if (st.isDirectory() && depth < maxDepth && name !== ".git" && name !== "node_modules") walk(full, depth + 1);
    }
  };
  if (isLink(root)) {
    unlinkLink(root);
    return 1;
  }
  if (fs.existsSync(root)) walk(root, 0);
  return removed;
}

export function rmDir(dir: string): void {
  detachLinks(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
