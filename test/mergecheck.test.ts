import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDashboard } from "../src/dashboard/server.ts";
import { ensureIntegration } from "../src/pipeline/common.ts";
import { deliverStage } from "../src/pipeline/deliver.ts";
import { checkDeliveryMerged, deliveryInfo } from "../src/pipeline/mergecheck.ts";
import { acceptanceCmd } from "../src/pipeline/gatedefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type IntegrationArtifact } from "../src/pipeline/types.ts";
import type { EVENT_PAYLOADS } from "../src/schemas/index.ts";
import { commitAll, deliveryBranchName } from "../src/vcs/index.ts";
import { ACCEPTANCE_TEST, makeFixture, SLUG_FIXED, type Fixture } from "./helpers/pipelineFixture.ts";

const fixtures: Fixture[] = [];
const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  while (fixtures.length) fixtures.pop()!.cleanup();
});

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const TO_MERGE: Array<[keyof typeof EVENT_PAYLOADS, Record<string, unknown>?]> = [
  ["started"],
  ["triage_completed", { kind: "bug", size: "xs", route: "single" }],
  ["spec_drafted", { specVersion: 1 }],
  ["spec_approved", { by: "a", specVersion: 1 }],
  ["tests_authored", { testFiles: ["t.test.js"] }],
  ["exploration_completed", { skipped: true }],
  ["plan_validated", { taskCount: 1 }],
  ["implementation_completed", { tasks: 1 }],
  ["integration_passed"],
  ["review_passed"],
];

/** A work order whose delivery branch exists in the factory cache (as deliverStage leaves it), in awaiting_merge. */
async function delivered() {
  const fx = await makeFixture();
  fixtures.push(fx);
  const wo = fx.newWorkOrder();
  const integ = ensureIntegration(fx.deps, wo, fx.repo);
  fs.mkdirSync(path.join(integ.path, "test"), { recursive: true });
  fs.writeFileSync(path.join(integ.path, "test", "slug.test.js"), ACCEPTANCE_TEST);
  const testSha = commitAll(integ.path, "acceptance tests")!;
  fs.writeFileSync(path.join(integ.path, "src", "slug.js"), SLUG_FIXED);
  const head = commitAll(integ.path, "fix slugify")!;
  const files = ["test/slug.test.js"];
  fx.store.putArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests, { files, cmd: acceptanceCmd(fx.repo, files)!, specVersion: 1, commitSha: testSha, redEvidence: "not ok 1" });
  fx.store.putArtifact(wo.id, ARTIFACT.spec, { problem: "p", acceptance: [{ id: "AC-1", given: "g", when: "w", then: "t" }], outOfScope: [], affectedAreas: [], openQuestions: [] });
  fx.store.putArtifact(wo.id, ARTIFACT.ledger, { entries: [] });
  fx.store.putArtifact<IntegrationArtifact>(wo.id, ARTIFACT.integration, { branch: integ.branch, worktree: integ.path, baseSha: integ.baseSha, headSha: head, coderModels: ["fake/coder-a"], gates: [], passed: true });
  for (const [t, p] of TO_MERGE) fx.store.applyTransition(wo.id, t, p ?? {});
  const res = await deliverStage({ deps: fx.deps, wo: fx.store.getWorkOrder(wo.id)!, repo: fx.repo });
  expect(res.type, JSON.stringify(res.payload)).toBe("delivered");
  fx.store.applyTransition(wo.id, "delivered", res.payload);
  const cache = path.join(fx.paths.cacheRoot, "client");
  return { fx, wo: fx.store.getWorkOrder(wo.id)!, cache, branch: deliveryBranchName(wo.id) };
}

describe("checkDeliveryMerged", () => {
  it("is false until the client merges the branch, then true (merge commit)", async () => {
    const { fx, wo, cache, branch } = await delivered();
    const before = checkDeliveryMerged(fx.deps, wo);
    expect(before).toMatchObject({ merged: false, branch, defaultBranch: "main" });
    expect(before.missing).toContain("src/slug.js");

    git(fx.clientPath, ["fetch", "-q", cache, `${branch}:${branch}`]);
    git(fx.clientPath, ["merge", "-q", "--no-ff", "-m", "merge delivery", branch]);
    expect(checkDeliveryMerged(fx.deps, wo)).toMatchObject({ merged: true, how: "ancestor" });
  });

  it("accepts a squash merge (same content, different commits)", async () => {
    const { fx, wo, cache, branch } = await delivered();
    git(fx.clientPath, ["fetch", "-q", cache, `${branch}:${branch}`]);
    git(fx.clientPath, ["merge", "-q", "--squash", branch]);
    git(fx.clientPath, ["commit", "-q", "-m", "squashed delivery"]);
    expect(checkDeliveryMerged(fx.deps, wo)).toMatchObject({ merged: true, how: "content" });
  });

  it("is null (unverifiable) without a recorded base", async () => {
    const fx = await makeFixture();
    fixtures.push(fx);
    expect(checkDeliveryMerged(fx.deps, fx.newWorkOrder()).merged).toBeNull();
  });
});

describe("deliveryInfo", () => {
  it("lists where the work is, what changed, and copy-paste steps that use the real paths", async () => {
    const { fx, wo, cache, branch } = await delivered();
    const info = deliveryInfo(fx.deps, wo, { checkMerge: true });
    expect(info).toMatchObject({ ready: true, branch, cache, sourcePath: fx.repo.sourcePath, defaultBranch: "main" });
    expect(info.files.map((f) => f.path)).toEqual(["src/slug.js", "test/slug.test.js"]);
    expect(info.diff).toContain("src/slug.js");
    expect(info.merge?.merged).toBe(false);
    expect(info.steps[0]!.cmd).toBe(`git -C "${fx.repo.sourcePath}" fetch "${cache}" "${branch}:${branch}"`);
    expect(info.steps.some((s) => /Mark merged/.test(s.title))).toBe(true);

    // still lists the delivered files after the client merged (the merge-base is then the delivery head itself)
    git(fx.clientPath, ["fetch", "-q", cache, `${branch}:${branch}`]);
    git(fx.clientPath, ["merge", "-q", "--ff-only", branch]);
    const after = deliveryInfo(fx.deps, wo, { checkMerge: true });
    expect(after.merge?.merged).toBe(true);
    expect(after.files.map((f) => f.path)).toEqual(["src/slug.js", "test/slug.test.js"]);
  });

  it("is not ready before delivery", async () => {
    const fx = await makeFixture();
    fixtures.push(fx);
    const wo = fx.newWorkOrder();
    ensureIntegration(fx.deps, wo, fx.repo);
    expect(deliveryInfo(fx.deps, wo).ready).toBe(false);
  });
});

describe("dashboard: merge guide and the merged guard", () => {
  const POST = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json", "x-factory-action": "1" }, body: JSON.stringify(body) });

  it("refuses Mark merged until the branch is merged (force overrides); serves the delivery guide", async () => {
    const { fx, wo, cache, branch } = await delivered();
    const d = await startDashboard(fx.deps, { port: 0, actions: true, watch: false });
    servers.push(d);

    const g = await (await fetch(`${d.url}/api/work-orders/${wo.id}/delivery`)).json();
    expect(g).toMatchObject({ ready: true, branch, merge: { merged: false } });

    const refused = await fetch(`${d.url}/api/work-orders/${wo.id}/merged`, POST({}));
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/is not merged into main/);
    expect(fx.store.getWorkOrder(wo.id)!.state).toBe("awaiting_merge");

    git(fx.clientPath, ["fetch", "-q", cache, `${branch}:${branch}`]);
    git(fx.clientPath, ["merge", "-q", "--no-ff", "-m", "merge delivery", branch]);
    const ok = await fetch(`${d.url}/api/work-orders/${wo.id}/merged`, POST({}));
    expect(ok.status).toBe(200);
    expect(fx.store.getWorkOrder(wo.id)!.state).toBe("done");
  });

  it("force records a merge the check cannot see", async () => {
    const { fx, wo } = await delivered();
    const d = await startDashboard(fx.deps, { port: 0, actions: true, watch: false });
    servers.push(d);
    const r = await fetch(`${d.url}/api/work-orders/${wo.id}/merged`, POST({ force: true }));
    expect(r.status).toBe(200);
    expect(fx.store.getWorkOrder(wo.id)!.state).toBe("done");
  });
});
