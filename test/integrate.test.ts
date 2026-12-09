import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureIntegration } from "../src/pipeline/common.ts";
import { acceptanceCmd } from "../src/pipeline/gatedefs.ts";
import { integrateStage, tamperedAcceptanceFiles } from "../src/pipeline/integrate.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type ImplementationLedger, type IntegrationArtifact, type LlmClient, type StageResult } from "../src/pipeline/types.ts";
import type { RepoConfig } from "../src/schemas/index.ts";
import { commitAll } from "../src/vcs/hygiene.ts";
import { tryGit } from "../src/vcs/util.ts";
import { ACCEPTANCE_TEST, SLUG_FIXED, fingerprintRepo, makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";

const NO_LLM: LlmClient = {
  completeJson: async () => {
    throw new Error("integrate must never call a model");
  },
};
const TEST_PATH = "test/slug.acceptance.test.js";
const BROKEN_UTIL = `export const clamp = (n, lo, hi) => n;\n`;

let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
});

interface Opts {
  fix?: boolean;
  models?: string[];
}
/** Hand-built state: integration worktree with the acceptance test committed (and optionally the fix), ledger written. */
async function setup(opts: Opts = {}) {
  const f = await makeFixture({ llm: NO_LLM });
  fx = f;
  const wo = f.newWorkOrder();
  const integ = ensureIntegration(f.deps, wo, f.repo);
  const write = (rel: string, content: string) => {
    const abs = path.join(integ.path, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  write(TEST_PATH, ACCEPTANCE_TEST);
  const commitSha = commitAll(integ.path, "factory: acceptance tests")!;
  const cmd = acceptanceCmd(f.repo, [TEST_PATH])!;
  const acc: AcceptanceTestsArtifact = { files: [TEST_PATH], cmd, specVersion: 1, commitSha, redEvidence: "AssertionError" };
  f.store.putArtifact(wo.id, ARTIFACT.acceptanceTests, acc);
  if (opts.fix !== false) {
    write("src/slug.js", SLUG_FIXED);
    commitAll(integ.path, "T1: fix slugify");
  }
  const models = opts.models ?? ["fake/coder-a"];
  const ledger: ImplementationLedger = { entries: models.map((m, i) => ({ taskId: `T${i + 1}`, branch: `factory/${wo.id}/T${i + 1}/c1`, mergedSha: "x", candidateId: "c1", model: m, rounds: 0 })) };
  f.store.putArtifact(wo.id, ARTIFACT.ledger, ledger);
  const run = (repo: RepoConfig = f.repo): Promise<StageResult> => integrateStage({ deps: f.deps, wo: f.store.getWorkOrder(wo.id)!, repo });
  const art = () => f.store.getArtifact<IntegrationArtifact>(wo.id, ARTIFACT.integration)!;
  return { f, wo, integ, write, run, art, acc, commit: (m = "change") => commitAll(integ.path, m) };
}

const withBaseline = (repo: RepoConfig, baseline: "pass" | "fail"): RepoConfig => ({ ...repo, commands: { ...repo.commands, test: { ...repo.commands.test!, baseline } } });

describe("integrateStage", () => {
  it("passes when the fix is merged into the integration branch; artifact has gates, models, heads; client untouched", async () => {
    const { f, run, art, integ, wo } = await setup({ models: ["fake/coder-a", "fake/coder-b", "fake/coder-a"] });
    const before = fingerprintRepo(f.clientPath);
    const res = await run();
    expect(res.type).toBe("integration_passed");
    const a = art();
    expect(a).toMatchObject({ version: 1 });
    expect(a.body).toMatchObject({ passed: true, branch: integ.branch, worktree: integ.path, baseSha: integ.baseSha, coderModels: ["fake/coder-a", "fake/coder-b"] });
    expect(a.body.headSha).toBe(tryGit(integ.path, ["rev-parse", "HEAD"]).stdout.trim());
    expect(a.body.headSha).not.toBe(integ.baseSha);
    const byName = Object.fromEntries(a.body.gates.map((g) => [g.name, g]));
    expect(byName.acceptance).toMatchObject({ status: "pass", required: true });
    expect(byName.test).toMatchObject({ status: "pass" });
    expect(byName.acceptance_locked!.status).toBe("pass");
    expect(byName.head_advanced!.status).toBe("pass");
    expect(byName.acceptance!.outputTail).toBeTruthy();
    expect(fingerprintRepo(f.clientPath)).toBe(before);

    await run();
    expect(f.store.listArtifacts(wo.id, ARTIFACT.integration).map((x) => x.version)).toEqual([1, 2]);
  });

  it("fails with the acceptance gate when the fix is missing (nothing implemented)", async () => {
    const { run, art } = await setup({ fix: false });
    const res = await run();
    expect(res.type).toBe("integration_failed");
    const failed = (res.payload as { failedGates: string[] }).failedGates;
    expect(failed).toContain("acceptance");
    expect(failed).toContain("head_advanced");
    expect(failed).not.toContain("acceptance_locked");
    expect(art().body.passed).toBe(false);
    expect(art().body.gates.find((g) => g.name === "acceptance")!.outputTail).toMatch(/AssertionError|not ok/);
  });

  it("regression: breaking the existing suite (test/util.test.js) fails the full 'test' gate but not acceptance", async () => {
    const { run, write, commit } = await setup();
    write("src/util.js", BROKEN_UTIL);
    commit("T2: break clamp");
    const res = await run();
    expect(res.type).toBe("integration_failed");
    const failed = (res.payload as { failedGates: string[] }).failedGates;
    expect(failed).toContain("test");
    expect(failed).not.toContain("acceptance");
  });

  it("baselineBroken is honoured: a full suite already red on base is not blamed (acceptance still decides)", async () => {
    const { f, run, write, commit, art } = await setup();
    write("src/util.js", BROKEN_UTIL);
    commit("T2: break clamp");
    const broken = withBaseline(f.repo, "fail");
    const res = await run(broken);
    expect(res.type).toBe("integration_passed");
    const testGate = art().body.gates.find((g) => g.name === "test")!;
    expect(testGate).toMatchObject({ status: "fail", baselineBroken: true });
    // the same change with a green baseline is a regression
    expect((await run(withBaseline(f.repo, "pass"))).type).toBe("integration_failed");
  });

  it("baselineBroken does not excuse a missing fix: the acceptance gate has no baseline", async () => {
    const { f, run } = await setup({ fix: false });
    const res = await run(withBaseline(f.repo, "fail"));
    expect(res.type).toBe("integration_failed");
    const failed = (res.payload as { failedGates: string[] }).failedGates;
    expect(failed).toContain("acceptance");
    expect(failed).not.toContain("test");
  });

  it("tampered acceptance test (weakened and committed) => acceptance_locked fails even though the tests are green", async () => {
    const { run, write, commit, art, acc, integ } = await setup();
    write(TEST_PATH, `import test from "node:test";\ntest("AC-1 trivial", () => {});\ntest("AC-2 trivial", () => {});\n`);
    commit("T2: 'fix' tests");
    expect(tamperedAcceptanceFiles(integ.path, acc)).toEqual([TEST_PATH]);
    const res = await run();
    expect(res.type).toBe("integration_failed");
    expect((res.payload as { failedGates: string[] }).failedGates).toContain("acceptance_locked");
    expect(art().body.gates.find((g) => g.name === "acceptance")!.status).toBe("pass");
  });

  it("uncommitted tampering and a deleted acceptance file are caught too", async () => {
    const a = await setup();
    a.write(TEST_PATH, `import test from "node:test";\ntest("AC-1 trivial", () => {});\n`);
    const res = await a.run();
    expect((res.payload as { failedGates: string[] }).failedGates).toContain("acceptance_locked");
    fx!.cleanup();

    const b = await setup();
    fs.rmSync(path.join(b.integ.path, TEST_PATH));
    const res2 = await b.run();
    expect((res2.payload as { failedGates: string[] }).failedGates).toContain("acceptance_locked");
  });

  it("untouched acceptance files verify clean; leftovers in the worktree are folded into the branch", async () => {
    const { run, write, integ, acc } = await setup({ fix: false });
    expect(tamperedAcceptanceFiles(integ.path, acc)).toEqual([]);
    write("src/slug.js", SLUG_FIXED); // uncommitted fix
    const res = await run();
    expect(res.type).toBe("integration_passed");
    expect(tryGit(integ.path, ["status", "--porcelain"]).stdout).toBe("");
  });

  it("no acceptance artifact => escalate; a throwing shell becomes failed gates, never an exception", async () => {
    const f = await makeFixture({ llm: NO_LLM });
    fx = f;
    const wo = f.newWorkOrder();
    const res = await integrateStage({ deps: f.deps, wo, repo: f.repo });
    expect(res.type).toBe("escalate");

    const s = await setup();
    s.f.deps.shell = () => {
      throw new Error("shell exploded");
    };
    const r2 = await s.run();
    expect(r2.type).toBe("integration_failed");
    expect((r2.payload as { failedGates: string[] }).failedGates).toEqual(expect.arrayContaining(["test", "acceptance"]));
  });
});
