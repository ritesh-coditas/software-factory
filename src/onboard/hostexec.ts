import os from "node:os";
import type { RepoConfig } from "../schemas/index.ts";
import { loadRepoConfig, saveRepoConfig } from "./store.ts";

/** Thrown by every path that would execute client code (setup/build/test/gates/worker bash) for an unapproved repo. */
export class HostExecRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostExecRefused";
  }
}

export function isHostExecApproved(repo: Pick<RepoConfig, "hostExec"> | undefined): boolean {
  return repo?.hostExec?.approved === true;
}

/** Who is recorded as the approver when none is given: the OS user running the CLI. */
export function defaultApprover(): string {
  try {
    return os.userInfo().username || "unknown";
  } catch {
    return process.env.USERNAME || process.env.USER || "unknown";
  }
}

export function hostExecHint(repoId: string): string {
  return `approve once per repo with: intent approve-host-exec ${repoId}  (or: intent onboard <path> --repo-id ${repoId} --approve-host-exec)`;
}

/** Refuse (throw HostExecRefused) unless the repo carries an explicit host-execution approval. `action` names what was attempted. */
export function assertHostExecApproved(repo: Pick<RepoConfig, "repoId" | "hostExec">, action: string): void {
  if (isHostExecApproved(repo)) return;
  throw new HostExecRefused(
    `refusing to ${action}: repo "${repo.repoId}" has no host-execution approval. This would run the repo's own code on this host (no sandbox). ${hostExecHint(repo.repoId)}`,
  );
}

/** Same refusal for entry points that take a path, not an onboarded repo (eval mining / eval runs): needs the explicit flag. */
export function assertHostExecFlag(approved: boolean | undefined, action: string): void {
  if (approved === true) return;
  throw new HostExecRefused(
    `refusing to ${action}: this runs the repo's own code (setup/tests) on this host with no sandbox. Pass --approve-host-exec if you trust this repo.`,
  );
}

/** Record approval in `<dataDir>/repos/<repoId>/repo.json`. Throws if the repo is not onboarded. Returns the updated config. */
export function approveHostExec(dataDir: string, repoId: string, by: string = defaultApprover(), now: () => Date = () => new Date()): RepoConfig {
  const cfg = loadRepoConfig(dataDir, repoId);
  if (!cfg) throw new Error(`repo "${repoId}" is not onboarded in ${dataDir}; onboard it first`);
  const next: RepoConfig = { ...cfg, hostExec: { approved: true, by, at: now().toISOString() } };
  saveRepoConfig(dataDir, next);
  return next;
}

/** Withdraw an approval (idempotent). */
export function revokeHostExec(dataDir: string, repoId: string, by: string = defaultApprover(), now: () => Date = () => new Date()): RepoConfig {
  const cfg = loadRepoConfig(dataDir, repoId);
  if (!cfg) throw new Error(`repo "${repoId}" is not onboarded in ${dataDir}`);
  const next: RepoConfig = { ...cfg, hostExec: { approved: false, by, at: now().toISOString() } };
  saveRepoConfig(dataDir, next);
  return next;
}
