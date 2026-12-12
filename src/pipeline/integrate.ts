import { isBlockingFailure } from "../gates/defs.ts";
import { boundTail, runGates } from "../gates/run.ts";
import type { GateResult } from "../schemas/index.ts";
import { commitAll, headSha } from "../vcs/hygiene.ts";
import { tryGit } from "../vcs/util.ts";
import { clip, ensureIntegration, reasonSignature } from "./common.ts";
import { baseDiagnosticsFor, baselineFor, integrationGateDefs, loadBaseGates, uiKitGateCtx } from "./gatedefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type ImplementationLedger, type IntegrationArtifact, type Stage, type StageResult } from "./types.ts";

/** Pseudo gate: the committed acceptance test files are byte-identical to the ones that were red on base. */
export const GATE_ACCEPTANCE_LOCKED = "acceptance_locked";
/** Pseudo gate: the integration branch has at least one commit beyond the acceptance-test commit (something was implemented). */
export const GATE_HEAD_ADVANCED = "head_advanced";

const pseudo = (name: string, ok: boolean, detail?: string): GateResult => ({ name, status: ok ? "pass" : "fail", required: true, durationMs: 0, ...(detail ? { detail: clip(detail, 1000) } : {}) });

/** Blob id of `path` at `rev`, or undefined when it does not exist there. */
function blobAt(cwd: string, rev: string, p: string): string | undefined {
  const r = tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${rev}:${p}`]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Acceptance files at HEAD vs. the commit that locked them. Returns the offending paths (empty = locked and intact). */
export function tamperedAcceptanceFiles(cwd: string, acc: Pick<AcceptanceTestsArtifact, "files" | "commitSha">): string[] {
  const bad: string[] = [];
  for (const f of acc.files) {
    const locked = blobAt(cwd, acc.commitSha, f);
    const now = blobAt(cwd, "HEAD", f);
    if (locked === undefined || now === undefined || locked !== now) bad.push(f);
  }
  return bad;
}

/** Commits on HEAD that are not in `since` (undefined when `since` is unknown to this repository). */
function commitsBeyond(cwd: string, since: string): number | undefined {
  const r = tryGit(cwd, ["rev-list", "--count", `${since}..HEAD`]);
  return r.code === 0 ? Number(r.stdout.trim()) : undefined;
}

/**
 * Integration: everything the winners merged into the integration branch is checked together.
 * Gates (all required): acceptance_locked, head_advanced, build/typecheck/lint (when the repo has them), the FULL suite
 * (`test`: red now while green on base = regression; red on base too = baselineBroken, not blamed) and the acceptance tests
 * (must be green; they have no baseline). Never throws: any unexpected failure becomes `escalate`.
 */
export const integrateStage: Stage = async ({ deps, wo, repo }): Promise<StageResult> => {
  try {
    const acc = deps.store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)?.body;
    if (!acc) return { type: "escalate", payload: { reason: "integration: no acceptance_tests artifact (tests were never authored)" } };
    const ledger = deps.store.getArtifact<ImplementationLedger>(wo.id, ARTIFACT.ledger)?.body ?? { entries: [] };
    const integ = ensureIntegration(deps, wo, repo);

    // Leftovers in the worktree would not be in any candidate's diff: fold them into the branch so the gates see exactly what ships.
    commitAll(integ.path, `factory: integration leftovers for ${wo.id}`);
    const head = headSha(integ.path);

    const gates: GateResult[] = [];
    const tampered = tamperedAcceptanceFiles(integ.path, acc);
    gates.push(pseudo(GATE_ACCEPTANCE_LOCKED, tampered.length === 0, tampered.length ? `acceptance test files changed or removed after they were locked: ${tampered.join(", ")}` : undefined));
    const beyond = commitsBeyond(integ.path, acc.commitSha) ?? commitsBeyond(integ.path, integ.baseSha);
    gates.push(pseudo(GATE_HEAD_ADVANCED, beyond !== undefined && beyond > 0, beyond ? undefined : `integration HEAD ${head.slice(0, 8)} has no commit beyond the acceptance tests: nothing was implemented`));

    const ran = await runGates({
      defs: integrationGateDefs(repo, { cmd: acc.cmd }),
      cwd: integ.path,
      baseline: baselineFor(repo, loadBaseGates(deps, wo.id)),
      baseDiagnostics: baseDiagnosticsFor(loadBaseGates(deps, wo.id)),
      run: deps.shell,
      ctx: { baseRef: integ.baseSha, ...uiKitGateCtx(repo, integ.path) },
      phase: "integration",
    });
    gates.push(...ran.map((g) => ({ ...g, ...(g.outputTail ? { outputTail: boundTail(g.outputTail) } : {}), ...(g.detail ? { detail: clip(g.detail, 1000) } : {}) })));

    const failedGates = gates.filter(isBlockingFailure).map((g) => g.name);
    const passed = failedGates.length === 0;
    const coderModels = [...new Set(ledger.entries.map((e) => e.model))];
    const art: IntegrationArtifact = { branch: integ.branch, worktree: integ.path, baseSha: integ.baseSha, headSha: head, coderModels, gates, passed };
    deps.store.putArtifact(wo.id, ARTIFACT.integration, art);
    if (passed) return { type: "integration_passed", payload: { headSha: head } };
    const reason = integrationReason(gates.filter(isBlockingFailure));
    // The fix-up after the previous identical failure changed nothing that matters: another round will not either.
    const prev = deps.store.listEvents(wo.id).filter((e) => e.type === "integration_failed" || e.type === "plan_validated").pop();
    if (prev?.type === "integration_failed" && reasonSignature(String((prev.payload as { reason?: unknown }).reason ?? "")) === reasonSignature(reason) && reason) {
      return { type: "escalate", payload: { reason: `integration failed exactly as before after a fix-up (${failedGates.join(", ")}); another fix-up round would repeat it. ${clip(reason, 1500)}` } };
    }
    return { type: "integration_failed", payload: { failedGates, reason } };
  } catch (e) {
    return { type: "escalate", payload: { reason: `integration crashed: ${clip((e as Error).message, 400)}` } };
  }
};

/** What failed, readable on its own (kept on the event: the integration artifact is overwritten by the next run). */
export function integrationReason(failed: readonly GateResult[]): string {
  return clip(
    failed
      .map((g) => {
        const first = (g.outputTail ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => /error|fail|✗|×|expected|assert/i.test(l)).slice(0, 6).join("\n  ");
        return `- ${g.name}${g.detail ? `: ${g.detail}` : ""}${first ? `\n  ${first}` : ""}`;
      })
      .join("\n"),
    2500,
  );
}
