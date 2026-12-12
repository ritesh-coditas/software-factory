import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureIntegration } from "../src/pipeline/common.ts";
import type { PipelineConfigInput } from "../src/pipeline/config.ts";
import { reviewStage } from "../src/pipeline/review.ts";
import { ARTIFACT, TransportError, type AcceptanceTestsArtifact, type IntegrationArtifact, type StageResult } from "../src/pipeline/types.ts";
import type { Plan, Spec } from "../src/schemas/index.ts";
import { ACCEPTANCE_TEST, CODER_REFS, makeFixture, SLUG_FIXED, type Fixture } from "./helpers/pipelineFixture.ts";
import { roleOf, scriptedTransport, type Rule, type ScriptedTransport } from "./helpers/scriptedTransport.ts";

const SPEC: Spec = {
  problem: "slugify keeps punctuation and repeated dashes",
  acceptance: [
    { id: "AC-1", given: "the input 'Hello, World!!'", when: "slugify is called", then: "it returns 'hello-world'" },
    { id: "AC-2", given: "the input 'a -- b'", when: "slugify is called", then: "it returns 'a-b'" },
  ],
  outOfScope: ["changing util.js"],
  affectedAreas: ["src/slug.js"],
  openQuestions: [],
};
const PLAN: Plan = {
  tasks: [
    { id: "T1", goal: "strip punctuation in slugify", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers: ["AC-1"] },
    { id: "T2", goal: "collapse dashes", filesWhitelist: ["src/slug.js"], deps: ["T1"], checks: [], covers: ["AC-2"] },
  ],
};
const PASS = { verdict: "pass", findings: [], route: { taskIds: [] } };
const CHECKS = ["criteria", "convention", "security", "scope_creep"];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});

interface Setup {
  fx: Fixture;
  transport: ScriptedTransport;
  wo: ReturnType<Fixture["newWorkOrder"]>;
  worktree: string;
  run: () => Promise<StageResult>;
}

async function setup(opts: { rules?: Rule[]; coderModels?: string[]; config?: PipelineConfigInput; extraFiles?: Record<string, string> } = {}): Promise<Setup> {
  const transport = scriptedTransport(opts.rules ?? [{ role: "review:*", replies: [PASS] }]);
  const fx = await makeFixture({ transport, config: opts.config });
  fixtures.push(fx);
  const wo = fx.newWorkOrder();
  const integ = ensureIntegration(fx.deps, wo, fx.repo);
  const testRel = "test/slug.test.js";
  fs.writeFileSync(path.join(integ.path, "src/slug.js"), SLUG_FIXED);
  fs.writeFileSync(path.join(integ.path, testRel), ACCEPTANCE_TEST);
  for (const [rel, content] of Object.entries(opts.extraFiles ?? {})) {
    fs.mkdirSync(path.dirname(path.join(integ.path, rel)), { recursive: true });
    fs.writeFileSync(path.join(integ.path, rel), content);
  }
  git(integ.path, ["add", "-A"]);
  git(integ.path, ["commit", "-q", "-m", "implement"]);
  const headSha = git(integ.path, ["rev-parse", "HEAD"]).trim();
  fx.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
  fx.store.putArtifact(wo.id, ARTIFACT.plan, PLAN);
  const acc: AcceptanceTestsArtifact = { files: [testRel], cmd: "node --test", specVersion: 1, commitSha: headSha, redEvidence: "red" };
  fx.store.putArtifact(wo.id, ARTIFACT.acceptanceTests, acc);
  const integration: IntegrationArtifact = {
    branch: integ.branch,
    worktree: integ.path,
    baseSha: integ.baseSha,
    headSha,
    coderModels: opts.coderModels ?? ["fake/coder-a", "fake/coder-b"],
    gates: [],
    passed: true,
  };
  fx.store.putArtifact(wo.id, ARTIFACT.integration, integration);
  return { fx, transport, wo, worktree: integ.path, run: () => reviewStage({ deps: fx.deps, wo, repo: fx.repo }) };
}

function userOf(req: { messages: Array<{ role: string; content: string }> }): string {
  return req.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
}

describe("review stage", () => {
  it("all checks pass => review_passed, review artifact stored, one call per check with its own ROLE line", async () => {
    const s = await setup();
    const r = await s.run();
    expect(r.type).toBe("review_passed");
    expect(s.transport.calls).toHaveLength(4);
    for (const c of CHECKS) expect(s.transport.countFor(`review:${c}`)).toBe(1);
    for (const call of s.transport.calls) {
      const sys = call.messages.find((m) => m.role === "system")!.content;
      expect(sys.split("\n")[0]).toBe(`ROLE: review:${roleOf(call).slice("review:".length)}`);
    }
    const art = s.fx.store.getArtifact<{ verdict: string; checks: Array<{ check: string; model: string; verdict: string }> }>(s.wo.id, ARTIFACT.review);
    expect(art?.body.verdict).toBe("pass");
    expect(art?.body.checks.map((c) => c.check)).toEqual(CHECKS);
    expect(art?.body.checks.every((c) => c.verdict === "pass" && c.model === "fake/reviewer-m")).toBe(true);
  });

  it("the criteria prompt contains the AC text; the diff and locked-test label are present; no check shares a prompt", async () => {
    const s = await setup();
    await s.run();
    const crit = s.transport.calls.find((c) => roleOf(c) === "review:criteria")!;
    const u = userOf(crit);
    expect(u).toContain("AC-1");
    expect(u).toContain("the input 'Hello, World!!'");
    expect(u).toContain("it returns 'a-b'");
    expect(u).toContain("src/slug.js");
    expect(u).toContain("locked acceptance tests (do not review style)");
    expect(u).toContain("test/slug.test.js");
    expect(u).toContain("T1");
    const scope = userOf(s.transport.calls.find((c) => roleOf(c) === "review:scope_creep")!);
    expect(scope).toContain("changing util.js");
    expect(scope).toContain("src/slug.js"); // whitelist union
    const conv = userOf(s.transport.calls.find((c) => roleOf(c) === "review:convention")!);
    expect(conv).toContain("Conventions: ES modules"); // README head
    const sec = s.transport.calls.find((c) => roleOf(c) === "review:security")!;
    expect(sec.messages).toHaveLength(2);
    expect(userOf(sec)).not.toBe(u);
  });

  it("rework with taskIds => review_rework with mapped ids, unknown ids dropped, findings formatted", async () => {
    const s = await setup({
      rules: [
        { role: "review:criteria", replies: [{ verdict: "rework", findings: [{ severity: "major", file: "src/slug.js", message: "AC-2 not met" }], route: { taskIds: ["T2", "T99"] } }] },
        { role: "review:*", replies: [PASS] },
      ],
    });
    const r = await s.run();
    expect(r.type).toBe("review_rework");
    expect(r.payload.taskIds).toEqual(["T2"]);
    expect(r.payload.findings).toEqual(["[criteria/major] src/slug.js: AC-2 not met"]);
    const art = s.fx.store.getArtifact<{ verdict: string; route: { taskIds: string[] } }>(s.wo.id, ARTIFACT.review);
    expect(art?.body.verdict).toBe("rework");
    expect(art?.body.route.taskIds).toEqual(["T2"]);
  });

  it("rework without findings gets a synthesized finding; empty taskIds stay empty", async () => {
    const s = await setup({ rules: [{ role: "review:convention", replies: [{ verdict: "rework", findings: [], route: { taskIds: ["T7"] } }] }, { role: "review:*", replies: [PASS] }] });
    const r = await s.run();
    expect(r.type).toBe("review_rework");
    expect(r.payload.findings).toEqual(["[convention] reviewer requested rework without details"]);
    expect(r.payload.taskIds).toEqual([]);
  });

  it("union of taskIds across several rework checks", async () => {
    const s = await setup({
      rules: [
        { role: "review:criteria", replies: [{ verdict: "rework", findings: [{ severity: "major", message: "a" }], route: { taskIds: ["T1"] } }] },
        { role: "review:security", replies: [{ verdict: "rework", findings: [{ severity: "blocker", message: "b" }], route: { taskIds: ["T2", "T1"] } }] },
        { role: "review:*", replies: [PASS] },
      ],
    });
    const r = await s.run();
    expect(r.type).toBe("review_rework");
    expect([...(r.payload.taskIds as string[])].sort()).toEqual(["T1", "T2"]);
    expect(r.payload.findings).toEqual(["[criteria/major] a", "[security/blocker] b"]);
  });

  it("pass with a blocker/major finding is downgraded to rework; pass with only minor findings passes and keeps them", async () => {
    const s = await setup({ rules: [{ role: "review:security", replies: [{ verdict: "pass", findings: [{ severity: "blocker", file: "src/slug.js", message: "eval used" }], route: { taskIds: ["T1"] } }] }, { role: "review:*", replies: [PASS] }] });
    const r = await s.run();
    expect(r.type).toBe("review_rework");
    expect(r.payload.findings).toEqual(["[security/blocker] src/slug.js: eval used"]);
    expect(r.payload.taskIds).toEqual(["T1"]);

    const s2 = await setup({ rules: [{ role: "review:convention", replies: [{ verdict: "pass", findings: [{ severity: "minor", message: "nit" }], route: { taskIds: [] } }] }, { role: "review:*", replies: [PASS] }] });
    const r2 = await s2.run();
    expect(r2.type).toBe("review_passed");
    const art = s2.fx.store.getArtifact<{ verdict: string; findings: Array<{ severity: string; message: string }> }>(s2.wo.id, ARTIFACT.review);
    expect(art?.body.verdict).toBe("pass");
    expect(art?.body.findings.some((f) => f.severity === "minor" && f.message.includes("nit"))).toBe(true);
  });

  it.each(["fail", "human"])("%s verdict => review_escalated with a findings summary", async (verdict) => {
    const s = await setup({ rules: [{ role: "review:scope_creep", replies: [{ verdict, findings: [{ severity: "blocker", file: "src/util.js", message: "unrelated rewrite" }], route: { taskIds: [] } }] }, { role: "review:*", replies: [PASS] }] });
    const r = await s.run();
    expect(r.type).toBe("review_escalated");
    expect(String(r.payload.reason)).toContain("scope_creep");
    expect(String(r.payload.reason)).toContain("unrelated rewrite");
    expect(s.fx.store.getArtifact(s.wo.id, ARTIFACT.review)).toBeDefined();
  });

  it("no reviewer from another family than the coders => escalated with zero LLM calls", async () => {
    const s = await setup({ coderModels: ["fake/reviewer-m"] });
    const r = await s.run();
    expect(r.type).toBe("review_escalated");
    expect(String(r.payload.reason)).toContain("no reviewer from a different model family");
    expect(s.transport.calls).toHaveLength(0);
  });

  it("malformed JSON is repaired by the client; usage is recorded per check as attempts", async () => {
    const s = await setup({ rules: [{ role: "review:criteria", replies: ["this is not json", PASS] }, { role: "review:*", replies: [PASS] }] });
    const r = await s.run();
    expect(r.type).toBe("review_passed");
    expect(s.transport.countFor("review:criteria")).toBe(2);
    for (const c of CHECKS) {
      const att = s.fx.store.listAttempts(s.wo.id, { taskId: `review:${c}` });
      expect(att).toHaveLength(1);
      expect(att[0]!.model).toBe("fake/reviewer-m");
      expect(att[0]!.tokensIn).toBeGreaterThan(0);
    }
    // the criteria attempt covers both transport calls (repair included)
    const crit = s.fx.store.listAttempts(s.wo.id, { taskId: "review:criteria" })[0]!;
    const conv = s.fx.store.listAttempts(s.wo.id, { taskId: "review:convention" })[0]!;
    expect(crit.tokensIn).toBeGreaterThan(conv.tokensIn);
  });

  it("a reviewer that always fails => escalated naming the check", async () => {
    const s = await setup({ rules: [{ role: "review:security", replies: [new TransportError("server", "boom", 500)] }, { role: "review:*", replies: [PASS] }] });
    const r = await s.run();
    expect(r.type).toBe("review_escalated");
    expect(String(r.payload.reason)).toContain("reviewer for security failed");
  });

  it("an unparseable reviewer (never valid JSON) => escalated", async () => {
    const s = await setup({ rules: [{ role: "review:criteria", replies: ["nope"] }, { role: "review:*", replies: [PASS] }] });
    const r = await s.run();
    expect(r.type).toBe("review_escalated");
    expect(String(r.payload.reason)).toContain("reviewer for criteria failed");
  });

  it("never throws: missing integration artifact => review_escalated", async () => {
    const s = await setup();
    const fresh = s.fx.newWorkOrder({ title: "other" });
    const r = await reviewStage({ deps: s.fx.deps, wo: fresh, repo: s.fx.repo });
    expect(r.type).toBe("review_escalated");
    expect(s.transport.calls).toHaveLength(0);
  });

  it("model rotation is deterministic: check i uses model i % n as primary, the rest as fallbacks", async () => {
    // coder is mistral, so the two qwen models are the remaining reviewers
    const s = await setup({ coderModels: ["fake/reviewer-m"], config: { roles: { reviewer: CODER_REFS } } });
    const r = await s.run();
    expect(r.type).toBe("review_passed");
    const models = s.transport.calls.map((c) => c.model);
    expect(models).toEqual(["coder-a", "coder-b", "coder-a", "coder-b"]);
    const art = s.fx.store.getArtifact<{ checks: Array<{ check: string; model: string }> }>(s.wo.id, ARTIFACT.review);
    expect(art?.body.checks.map((c) => c.model)).toEqual(["fake/coder-a", "fake/coder-b", "fake/coder-a", "fake/coder-b"]);
  });

  it("falls back to the next remaining reviewer when the primary has a transport failure", async () => {
    const s = await setup({
      coderModels: ["fake/reviewer-m"],
      config: { roles: { reviewer: CODER_REFS }, reviewChecks: ["criteria"] },
      rules: [{ when: (req) => req.model === "coder-a", replies: [new TransportError("server", "down", 503)] }, { role: "review:*", replies: [PASS] }],
    });
    const r = await s.run();
    expect(r.type).toBe("review_passed");
    expect(s.transport.calls.map((c) => c.model)).toContain("coder-b");
    const art = s.fx.store.getArtifact<{ checks: Array<{ model: string }> }>(s.wo.id, ARTIFACT.review);
    expect(art?.body.checks[0]!.model).toBe("fake/coder-b");
  });

  it("coder and reviewer are never the same family on any transport call", async () => {
    const s = await setup({ coderModels: ["fake/coder-a", "fake/coder-b"], config: { roles: { reviewer: [...CODER_REFS, { provider: "fake", id: "reviewer-m" }] } } });
    const r = await s.run();
    expect(r.type).toBe("review_passed");
    expect(s.transport.calls.length).toBeGreaterThan(0);
    for (const c of s.transport.calls) expect(c.model).toBe("reviewer-m");
  });

  it("only configured reviewChecks are asked", async () => {
    const s = await setup({ config: { reviewChecks: ["security", "criteria"] } });
    const r = await s.run();
    expect(r.type).toBe("review_passed");
    expect(s.transport.calls.map(roleOf)).toEqual(["review:security", "review:criteria"]);
  });

  it("a huge diff is clipped to the budget but the file list stays complete", async () => {
    const big = Array.from({ length: 4000 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
    const s = await setup({ extraFiles: { "src/big.js": big } });
    await s.run();
    for (const call of s.transport.calls) {
      const u = userOf(call);
      expect(u).toContain("src/big.js");
      expect(u).toContain("src/slug.js");
      expect(u.length).toBeLessThan(24_000);
    }
    expect(userOf(s.transport.calls[0]!)).toContain("clipped");
  });

  it("prompts contain no environment values", async () => {
    process.env.FACTORY_REVIEW_TEST_SECRET = "s3cr3t-value-xyz";
    try {
      const s = await setup();
      await s.run();
      for (const c of s.transport.calls) expect(JSON.stringify(c.messages)).not.toContain("s3cr3t-value-xyz");
    } finally {
      delete process.env.FACTORY_REVIEW_TEST_SECRET;
    }
  });
});

describe("dropAllowedScopeFindings (run 5: scope_creep flagged the factory's own locked and pinned tests)", () => {
  it("drops findings on allowed files and keeps the rest", async () => {
    const { dropAllowedScopeFindings } = await import("../src/pipeline/review.ts");
    const findings = [
      { severity: "major", file: "tests/unit/renderer/all-bills-route.test.ts", message: "new test file not in allowed files" },
      { severity: "major", file: ".\\tests\\unit\\renderer\\report-screens-format.test.ts", message: "test edited" },
      { severity: "major", file: "src/other.ts", message: "unrelated refactor" },
      { severity: "minor", message: "no file" },
    ];
    const kept = dropAllowedScopeFindings(findings, ["tests/unit/renderer/all-bills-route.test.ts", "tests/unit/renderer/report-screens-format.test.ts"]);
    expect(kept.map((f) => f.file)).toEqual(["src/other.ts", undefined]);
  });
});
