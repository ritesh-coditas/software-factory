import { ARTIFACT_AMENDMENTS, continuationOf, stackPoint, type AmendmentsArtifact } from "./followup.ts";
import fs from "node:fs";
import path from "node:path";
import { git } from "../eval/gitutil.ts";
import { isBlockingFailure, runGates } from "../gates/index.ts";
import { ReceiptSchema, ReviewVerdictSchema, SpecSchema, type GateResult, type Receipt, type RepoConfig, type ReviewVerdict, type Spec, type WorkOrder } from "../schemas/index.ts";
import { commitAll, deliveryBranchName, headSha, leftovers, listWorktrees, mergeBaseIsUpToDate, rebaseOnto, refreshRepoCache } from "../vcs/index.ts";
import { tryGit } from "../vcs/util.ts";
import { baseDiagnosticsFor, baselineFor, integrationGateDefs, loadBaseGates, uiKitGateCtx } from "./gatedefs.ts";
import { cachePathFor, ENV_ARTIFACT, ensureIntegration, modelsUsed, pinBase, totalUsage } from "./common.ts";
import { redactSecrets, renderReceiptMarkdown, type ReceiptAttempt, type ReceiptExtra, type ReceiptReviewCheck } from "./receipt.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type BaseArtifact, type IntegrationArtifact, type PipelineDeps, type Stage, type StageResult } from "./types.ts";

/**
 * Delivery: bring the finished integration branch up to the client's latest default-branch tip, re-prove it,
 * expose it as `factory-delivery/<wo>` in the factory's OWN cache clone, and write the human receipt.
 *
 * Boundaries (hard rules): nothing here pushes, merges, or writes in the client's repository. The only git I/O
 * against the client is the read-only fetch inside refreshRepoCache, which lands in the cache. The delivery branch
 * is never committed to beyond the integration history, and the receipt lives beside it (receiptsDir), not in git.
 */

const escalate = (reason: string): StageResult => ({ type: "escalate", payload: { reason: redactSecrets(reason) }, actor: "system" });

function slashes(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Human merge steps (also embedded in the receipt). `<your-checkout>` is a placeholder: the client path is never printed. */
export function deliveryInstructions(deps: PipelineDeps, wo: WorkOrder, repo: RepoConfig, branch: string): string[] {
  const base = deps.store.getArtifact<BaseArtifact>(wo.id, ARTIFACT.base)?.body;
  const cache = slashes(base?.cache ?? cachePathFor(deps, repo.repoId));
  const def = base?.defaultBranch ?? repo.defaultBranch;
  return [
    `Fetch the branch from the factory's cache clone into your own repository (this is the first step that touches your repo, and you run it): \`git -C <your-checkout> fetch "${cache}" "${branch}:${branch}"\``,
    `Review it: \`git -C <your-checkout> log --oneline ${def}..${branch}\` and \`git -C <your-checkout> diff ${def}...${branch}\``,
    `Merge it: \`git -C <your-checkout> checkout ${def}\` then \`git -C <your-checkout> merge --no-ff ${branch}\` (or \`git -C <your-checkout> merge --squash ${branch}\`; or take individual commits with \`git -C <your-checkout> cherry-pick ${def}..${branch}\`).`,
    `Push or open your pull request with your usual process. The factory has no push access and never will.`,
    `Tell the factory the outcome (merged, or rejected with feedback) so the work order can be closed or sent back for rework.`,
  ];
}

/** Replace the factory's own working paths and the client checkout path so they never reach a receipt. */
export function scrubPaths(text: string, deps: PipelineDeps, repo: RepoConfig): string {
  let s = text;
  const reps: Array<[string, string]> = [
    [deps.paths.workRoot, "<work>"],
    [repo.sourcePath, "<client-repo>"],
  ];
  for (const [p, label] of reps) {
    if (!p) continue;
    // test runners print file:// URLs (percent-encoded: "C:/Users/Some%20Name/...") as well as plain paths
    const plain = [p, slashes(p), path.resolve(p), slashes(path.resolve(p))];
    const forms = new Set([...plain, ...plain.map((f) => encodeURI(f)), ...plain.map((f) => encodeURIComponent(f).replace(/%2F/gi, "/"))]);
    for (const form of [...forms].sort((a, b) => b.length - a.length)) s = s.split(form).join(label);
  }
  return s;
}

function cleanGate(g: GateResult, deps: PipelineDeps, repo: RepoConfig): GateResult {
  const clean = (t: string) => redactSecrets(scrubPaths(t, deps, repo));
  const out: GateResult = { ...g };
  if (g.outputTail !== undefined) out.outputTail = clean(g.outputTail);
  if (g.detail !== undefined) out.detail = clean(g.detail);
  return out;
}

/** Tolerant read of per-check review results from the stored review artifact (shape owned by the review stage). */
function extractChecks(body: unknown): ReceiptReviewCheck[] {
  const checks = (body as { checks?: unknown } | null)?.checks;
  if (!Array.isArray(checks)) return [];
  const out: ReceiptReviewCheck[] = [];
  for (const c of checks) {
    if (!c || typeof c !== "object") continue;
    const o = c as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name : typeof o.check === "string" ? o.check : undefined;
    if (!name) continue;
    const verdict = typeof o.verdict === "string" ? o.verdict : typeof o.status === "string" ? o.status : typeof o.pass === "boolean" ? (o.pass ? "pass" : "fail") : "n/a";
    const summary = typeof o.summary === "string" ? o.summary : typeof o.reason === "string" ? o.reason : undefined;
    out.push({ name, verdict, ...(summary ? { summary } : {}) });
  }
  return out;
}

function collectWarnings(deps: PipelineDeps, repo: RepoConfig, models: string[]): string[] {
  const w: string[] = [...repo.warnings];
  for (const n of ["build", "typecheck", "lint", "test"] as const) {
    const c = repo.commands[n];
    if (c?.baseline === "not_run") w.push(`baseline for \`${n}\` was not run on the untouched base: a pre-existing failure cannot be told apart from one the change caused`);
  }
  if (!repo.commands.test) w.push("the repository has no test command configured: only the acceptance tests (if any) prove the change");
  const unverified = models.filter((m) => !deps.models.candidates.some((c) => `${c.provider}/${c.id}` === m && c.verified));
  if (unverified.length) w.push(`unverified models were used (never probed live against their provider): ${unverified.join(", ")}`);
  return [...new Set(w)];
}

/** Create or move `branch` in the cache repo to `sha`. Reuses an existing branch that already points there. */
function placeDeliveryBranch(cache: string, branch: string, sha: string): void {
  const checkedOut = listWorktrees(cache).find((w) => w.branch === branch);
  if (checkedOut) throw new Error(`delivery branch ${branch} is checked out in ${slashes(checkedOut.path)}; refusing to move it`);
  const cur = tryGit(cache, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
  if (cur.code === 0 && cur.stdout.trim() === sha) return;
  git(cache, ["branch", "-f", branch, sha]);
}

async function deliver(deps: PipelineDeps, wo: WorkOrder, repo: RepoConfig): Promise<StageResult> {
  const base = pinBase(deps, wo, repo);
  const integ = ensureIntegration(deps, wo, repo);
  const acceptance = deps.store.getArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests)?.body;
  if (!acceptance) return escalate("cannot deliver: no acceptance_tests artifact (nothing proves the change)");

  // 1) latest client tip (read-only fetch into the cache), then rebase the integration branch onto it.
  const fresh = refreshRepoCache(base.cache);
  let tip = fresh.headSha;
  let tipName = `latest ${fresh.defaultBranch}`;
  // A continuation stays stacked on the work order it continues while that one is unmerged (its newest head), and moves
  // onto the default branch once it is merged; either way only this work order's own commits are replayed.
  let upstream: string | undefined;
  let stackedOn: BaseArtifact["stackedOn"];
  if (base.stackedOn) {
    const x = deps.store.getWorkOrder(base.stackedOn.woId);
    const now = stackPoint(deps, base.stackedOn.woId, base.cache);
    if (!x || x.state === "cancelled" || x.state === "absorbed") return escalate(`the work order this one continues (${base.stackedOn.woId}) is ${x?.state ?? "gone"}: its base work will not be merged; relate it again (intent relate ${wo.id} --relation new) and resume`);
    upstream = base.stackedOn.sha;
    if (now) {
      tip = now.sha;
      tipName = `${base.stackedOn.woId} (${now.ref})`;
      stackedOn = { woId: base.stackedOn.woId, sha: now.sha, ref: now.ref };
    }
  }
  if (leftovers(integ.path).length > 0) commitAll(integ.path, `factory(${wo.id}): final integration state`);
  if (!mergeBaseIsUpToDate(integ.path, tip)) {
    const rb = rebaseOnto(integ.path, tip, upstream);
    if (!rb.ok) {
      const where = rb.conflicts.length ? `in: ${rb.conflicts.join(", ")}` : `(${rb.error ?? "unknown error"})`;
      return escalate(`rebase onto ${tipName} conflicts ${where}`);
    }
  }
  if (tip !== base.baseSha || (base.stackedOn && !stackedOn)) {
    // The worktree now sits on the new base: keep the pinned artifacts truthful (later diffs/scope are measured from it).
    const { stackedOn: _old, ...rest } = base;
    void _old;
    deps.store.putArtifact<BaseArtifact>(wo.id, ARTIFACT.base, { ...rest, baseSha: tip, ...(stackedOn ? { stackedOn } : {}) });
    const prev = deps.store.getArtifact<IntegrationArtifact>(wo.id, ARTIFACT.integration)?.body;
    if (prev) deps.store.putArtifact<IntegrationArtifact>(wo.id, ARTIFACT.integration, { ...prev, baseSha: tip, headSha: headSha(integ.path) });
  }

  // 2) re-prove on the rebased head. A blocking failure is an escalation, never a silent pass.
  const gates = await runGates({
    defs: integrationGateDefs(repo, { cmd: acceptance.cmd }, "delivery"),
    cwd: integ.path,
    baseline: baselineFor(repo, loadBaseGates(deps, wo.id)),
      baseDiagnostics: baseDiagnosticsFor(loadBaseGates(deps, wo.id)),
    run: deps.shell,
    ctx: { baseRef: (deps.store.getArtifact<IntegrationArtifact>(wo.id, ARTIFACT.integration)?.body.baseSha ?? base.baseSha), ...uiKitGateCtx(repo, integ.path) },
    phase: "delivery",
  });
  const blocking = gates.filter(isBlockingFailure).map((g) => g.name);
  if (blocking.length > 0) return escalate(`delivery gates failed after rebase: ${blocking.join(", ")}`);

  // 3) the branch the human merges (cache repo only).
  const head = headSha(integ.path);
  const branch = deliveryBranchName(wo.id);
  placeDeliveryBranch(base.cache, branch, head);

  // 4) receipt
  const specParsed = SpecSchema.safeParse(deps.store.getArtifact(wo.id, ARTIFACT.spec)?.body);
  const spec: Spec | undefined = specParsed.success ? specParsed.data : undefined;
  const reviewArt = deps.store.getArtifact(wo.id, ARTIFACT.review);
  const reviewParsed = reviewArt ? ReviewVerdictSchema.safeParse(reviewArt.body) : undefined;
  const review: ReviewVerdict | undefined = reviewParsed?.success ? reviewParsed.data : undefined;
  const usage = totalUsage(deps, wo.id);
  const models = modelsUsed(deps, wo.id);
  const cleanGates = gates.map((g) => cleanGate(g, deps, repo));
  const specSummary = spec ? `${spec.problem}\nAcceptance criteria: ${spec.acceptance.map((a) => a.id).join(", ")}` : wo.intent;

  const amendments = deps.store.getArtifact<AmendmentsArtifact>(wo.id, ARTIFACT_AMENDMENTS)?.body.items ?? [];
  const continues = continuationOf(deps, wo.id);
  const followUp =
    continues || amendments.length
      ? {
          ...(continues ? { continues } : {}),
          ...(stackedOn ? { stackedOn: stackedOn.sha, note: `stacked on ${continues}: merge ${continues} first, then this branch` } : continues ? { note: `continues ${continues} (already merged): rebased onto ${fresh.defaultBranch}` } : {}),
          ...(amendments.length ? { amendments: amendments.map((a) => ({ fromWo: a.fromWo, title: a.title })) } : {}),
        }
      : undefined;
  const receipt: Receipt = ReceiptSchema.parse({
    ...(followUp ? { followUp } : {}),
    workOrderId: wo.id,
    repoId: repo.repoId,
    branch,
    baseSha: tip,
    headSha: head,
    title: wo.title,
    specSummary: redactSecrets(specSummary),
    gates: cleanGates,
    acceptanceTests: acceptance.files,
    ...(review ? { review } : {}),
    cost: usage,
    models,
    createdAt: deps.now().toISOString(),
  });
  deps.store.putArtifact<Receipt>(wo.id, ARTIFACT.receipt, receipt, { schema: ReceiptSchema });

  const attempts: ReceiptAttempt[] = deps.store.listAttempts(wo.id).map((a) => ({ label: `${a.taskId}/${a.candidateId}`, model: a.model, status: a.status, tokensIn: a.tokensIn, tokensOut: a.tokensOut, usd: a.usd }));
  const md = renderReceiptMarkdown(receipt, {
    spec,
    review,
    reviewChecks: extractChecks(reviewArt?.body),
    redEvidence: scrubPaths(acceptance.redEvidence ?? "", deps, repo),
    attemptsSummary: attempts,
    warnings: collectWarnings(deps, repo, models).map((x) => scrubPaths(x, deps, repo)),
    ...environmentFor(deps, wo.id),
    humanNextSteps: deliveryInstructions(deps, wo, repo, branch),
  });
  const receiptPath = path.join(deps.paths.receiptsDir, wo.id, "receipt.md");
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, redactSecrets(md), "utf8");

  return { type: "delivered", payload: { branch, headSha: head, receiptPath }, actor: "system" };
}

export const deliverStage: Stage = async ({ deps, wo, repo }) => {
  try {
    return await deliver(deps, wo, repo);
  } catch (e) {
    return escalate(`delivery failed: ${(e as Error).message}`);
  }
};

/** The environment section of the receipt (install mode): what the gates actually ran with. */
function environmentFor(deps: PipelineDeps, woId: string): Pick<ReceiptExtra, "environment"> {
  const env = deps.store.getArtifact<{ toolchain: Record<string, string>; links: string[]; setupCmd: string; warnings: string[] }>(woId, ENV_ARTIFACT)?.body;
  if (!env) return {};
  const base = loadBaseGates(deps, woId);
  const baseGates = Object.fromEntries(Object.entries(base?.results ?? {}).map(([n, r]) => [n, { status: r.status, ...(r.diagnostics?.length ? { diagnostics: r.diagnostics.length } : {}) }]));
  return { environment: { toolchain: env.toolchain ?? {}, links: env.links ?? [], setupCmd: env.setupCmd ?? "", warnings: env.warnings ?? [], baseGates } };
}
