import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deliverStage, deliveryInstructions } from "../src/pipeline/deliver.ts";
import { redactSecrets, renderReceiptMarkdown } from "../src/pipeline/receipt.ts";
import { ensureIntegration } from "../src/pipeline/common.ts";
import { acceptanceCmd } from "../src/pipeline/gatedefs.ts";
import { ARTIFACT, type AcceptanceTestsArtifact, type IntegrationArtifact } from "../src/pipeline/types.ts";
import { EVENT_PAYLOADS, ReceiptSchema, type GateResult, type Receipt, type Spec, type WorkOrder } from "../src/schemas/index.ts";
import { commitAll, deliveryBranchName, headSha } from "../src/vcs/index.ts";
import { ACCEPTANCE_TEST, fingerprintRepo, makeFixture, SLUG_FIXED, type Fixture } from "./helpers/pipelineFixture.ts";

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function write(dir: string, rel: string, content: string): void {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
/** The "client" making a commit on its own main (test acting as the client's developers). */
function clientCommit(fx: Fixture, rel: string, content: string, msg = "client change"): string {
  write(fx.clientPath, rel, content);
  git(fx.clientPath, ["add", "-A"]);
  git(fx.clientPath, ["commit", "-q", "-m", msg]);
  return git(fx.clientPath, ["rev-parse", "HEAD"]).trim();
}

const SPEC: Spec = {
  problem: "slugify keeps punctuation and repeated dashes",
  acceptance: [
    { id: "AC-1", given: "the input 'Hello, World!!'", when: "slugify is called", then: "it returns 'hello-world'" },
    { id: "AC-2", given: "the input 'a -- b'", when: "slugify is called", then: "it returns 'a-b'" },
  ],
  outOfScope: [],
  affectedAreas: ["src/slug.js"],
  openQuestions: [],
};

interface Prepared {
  fx: Fixture;
  wo: WorkOrder;
  integ: ReturnType<typeof ensureIntegration>;
}

/** Pre-state a finished implement+integrate+review would leave: integration worktree with test + fix committed, artifacts stored. */
async function prepare(opts: { usd?: number; review?: boolean; models?: Array<{ model: string; usd?: number }> } = {}): Promise<Prepared> {
  const fx = await makeFixture({ now: () => new Date("2026-01-02T03:04:05.000Z") });
  fixtures.push(fx);
  const wo = fx.newWorkOrder();
  const integ = ensureIntegration(fx.deps, wo, fx.repo);
  write(integ.path, "test/slug.test.js", ACCEPTANCE_TEST);
  const testSha = commitAll(integ.path, "acceptance tests")!;
  write(integ.path, "src/slug.js", SLUG_FIXED);
  const head = commitAll(integ.path, "fix slugify")!;
  const files = ["test/slug.test.js"];
  const s = fx.store;
  s.putArtifact(wo.id, ARTIFACT.spec, SPEC);
  s.putArtifact<AcceptanceTestsArtifact>(wo.id, ARTIFACT.acceptanceTests, { files, cmd: acceptanceCmd(fx.repo, files)!, specVersion: 1, commitSha: testSha, redEvidence: "not ok 1 - AC-1 punctuation is stripped\nAssertionError: expected 'hello,-world!!'" });
  s.putArtifact(wo.id, ARTIFACT.ledger, { entries: [] });
  s.putArtifact<IntegrationArtifact>(wo.id, ARTIFACT.integration, { branch: integ.branch, worktree: integ.path, baseSha: integ.baseSha, headSha: head, coderModels: ["fake/coder-a"], gates: [], passed: true });
  if (opts.review !== false) {
    s.putArtifact(wo.id, ARTIFACT.review, {
      verdict: "pass",
      findings: [{ severity: "minor", file: "src/slug.js", message: "consider a unit test for unicode input" }],
      route: { taskIds: [] },
      checks: [
        { name: "criteria", verdict: "pass" },
        { name: "security", verdict: "pass", summary: "no secrets or injection surface" },
      ],
    });
  }
  for (const [i, m] of (opts.models ?? [{ model: "fake/coder-a", usd: opts.usd ?? 0 }, { model: "fake/reviewer-m", usd: opts.usd ?? 0 }]).entries()) {
    s.recordAttempt({ woId: wo.id, taskId: "T1", candidateId: `c${i}`, model: m.model, status: "passed", tokensIn: 1000, tokensOut: 200, usd: m.usd ?? 0 });
  }
  return { fx, wo, integ };
}

const run = (p: Prepared) => deliverStage({ deps: p.fx.deps, wo: p.fx.store.getWorkOrder(p.wo.id)!, repo: p.fx.repo });
const cacheBranches = (p: Prepared) => git(path.join(p.fx.paths.cacheRoot, "client"), ["branch", "--list", "factory-delivery/*", "--format=%(refname:short) %(objectname)"]).trim();

describe("deliverStage", () => {
  it("happy path: delivered, branch in the cache at HEAD, receipt.md + validated receipt artifact, cost n/a without usd", async () => {
    const p = await prepare();
    const head = headSha(p.integ.path);
    const res = await run(p);
    expect(res.type, JSON.stringify(res.payload)).toBe("delivered");
    const branch = deliveryBranchName(p.wo.id);
    expect(res.payload.branch).toBe(branch);
    expect(res.payload.headSha).toBe(head);
    expect(cacheBranches(p)).toBe(`${branch} ${head}`);

    const receiptPath = res.payload.receiptPath as string;
    expect(receiptPath).toBe(path.join(p.fx.paths.receiptsDir, p.wo.id, "receipt.md"));
    const md = fs.readFileSync(receiptPath, "utf8");
    expect(md).toContain(`# Receipt: ${p.wo.title}`);
    expect(md).toContain(p.wo.id);
    expect(md).toContain("## Spec");
    expect(md).toContain("AC-1");
    expect(md).toContain("Given the input 'Hello, World!!'");
    expect(md).toContain("## Gates");
    expect(md).toMatch(/\| acceptance \| yes \| pass \|/);
    expect(md).toMatch(/\| test \| yes \| pass \|/);
    expect(md).toContain("test/slug.test.js");
    expect(md).toContain("AssertionError: expected 'hello,-world!!'"); // red-on-base evidence
    expect(md).toContain("[minor] `src/slug.js` consider a unit test for unicode input");
    expect(md).toContain("| security | pass | no secrets or injection surface |");
    expect(md).toContain("`fake/coder-a`");
    expect(md).toContain("Tokens in: 2000");
    expect(md).toContain("Cost (USD): n/a");
    expect(md).toMatch(/baseline for `test` was not run/); // onboarding ran no baseline in the fixture
    expect(md).toContain("## How to merge");
    expect(md).toContain(`fetch "`);
    expect(md).toContain("did NOT push, merge");
    expect(md).not.toContain(p.fx.clientPath.replace(/\\/g, "/")); // client path never printed
    expect(md).not.toContain(p.fx.clientPath);

    const art = p.fx.store.getArtifact<Receipt>(p.wo.id, ARTIFACT.receipt)!;
    expect(() => ReceiptSchema.parse(art.body)).not.toThrow();
    expect(art.body).toMatchObject({ workOrderId: p.wo.id, repoId: "client", branch, headSha: head, baseSha: p.integ.baseSha, createdAt: "2026-01-02T03:04:05.000Z", acceptanceTests: ["test/slug.test.js"] });
    expect(art.body.cost).toEqual({ tokensIn: 2000, tokensOut: 400, usd: 0 });
    expect(art.body.models).toEqual(["fake/coder-a", "fake/reviewer-m"]);
    expect(art.body.review?.verdict).toBe("pass");
    expect(art.body.gates.map((g) => g.name)).toEqual(["test", "acceptance"]);
    expect(art.body.gates.every((g) => g.status === "pass")).toBe(true);
    expect(art.body.specSummary).toContain("AC-1, AC-2");
    // the delivery branch carries only the integration history: nothing was committed for the receipt
    expect(git(p.integ.path, ["status", "--porcelain"]).trim()).toBe("");
    expect(git(path.join(p.fx.paths.cacheRoot, "client"), ["ls-tree", "-r", "--name-only", branch]).split("\n")).not.toContain("receipt.md");
  });

  it("shows a USD total when the attempts carry a price", async () => {
    const p = await prepare({ usd: 0.0125 });
    const res = await run(p);
    expect(res.type).toBe("delivered");
    const md = fs.readFileSync(res.payload.receiptPath as string, "utf8");
    expect(md).toContain("Cost (USD): $0.0250");
    expect(md).not.toContain("Cost (USD): n/a");
  });

  it("works without a stored review (section says so)", async () => {
    const p = await prepare({ review: false });
    const res = await run(p);
    expect(res.type).toBe("delivered");
    expect(fs.readFileSync(res.payload.receiptPath as string, "utf8")).toContain("No review verdict was recorded");
    expect(p.fx.store.getArtifact<Receipt>(p.wo.id, ARTIFACT.receipt)!.body.review).toBeUndefined();
  });

  it("warns about unverified models", async () => {
    const p = await prepare({ models: [{ model: "other/mystery-model" }] });
    const res = await run(p);
    expect(fs.readFileSync(res.payload.receiptPath as string, "utf8")).toMatch(/unverified models were used.*other\/mystery-model/);
  });

  it("base moved (non-conflicting): rebases, receipt baseSha = new tip, gates re-run on the rebased head", async () => {
    const p = await prepare();
    const oldHead = headSha(p.integ.path);
    const calls: string[] = [];
    const shell = p.fx.deps.shell;
    p.fx.deps.shell = (cmd, cwd, ms) => {
      calls.push(cmd);
      return shell(cmd, cwd, ms);
    };
    const tip = clientCommit(p.fx, "src/util.js", `export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);\nexport const double = (n) => n * 2;\n`, "client adds double");
    const res = await run(p);
    expect(res.type, JSON.stringify(res.payload)).toBe("delivered");
    const newHead = res.payload.headSha as string;
    expect(newHead).not.toBe(oldHead);
    expect(git(p.integ.path, ["rev-parse", "HEAD"]).trim()).toBe(newHead);
    // new head sits on top of the client's new tip and still has the fix + the client's change
    expect(git(p.integ.path, ["merge-base", "--is-ancestor", tip, "HEAD"])).toBe("");
    expect(git(p.integ.path, ["show", "HEAD:src/util.js"])).toContain("double");
    expect(git(p.integ.path, ["show", "HEAD:src/slug.js"])).toBe(SLUG_FIXED);
    const art = p.fx.store.getArtifact<Receipt>(p.wo.id, ARTIFACT.receipt)!.body;
    expect(art.baseSha).toBe(tip);
    expect(art.headSha).toBe(newHead);
    expect(calls.length).toBeGreaterThanOrEqual(2); // test + acceptance ran after the rebase
    expect(cacheBranches(p)).toBe(`${deliveryBranchName(p.wo.id)} ${newHead}`);
    expect(p.fx.store.getArtifact<{ baseSha: string }>(p.wo.id, ARTIFACT.base)!.body.baseSha).toBe(tip);
    expect(p.fx.store.getArtifact<IntegrationArtifact>(p.wo.id, ARTIFACT.integration)!.body).toMatchObject({ baseSha: tip, headSha: newHead });
    // the client received exactly the commit the test made, nothing else
    expect(git(p.fx.clientPath, ["for-each-ref", "--format=%(refname)"]).trim()).toBe("refs/heads/main");
    expect(git(p.fx.clientPath, ["rev-parse", "HEAD"]).trim()).toBe(tip);
  });

  it("conflicting base change: escalate naming the files, no delivery branch, worktree left clean", async () => {
    const p = await prepare();
    const before = headSha(p.integ.path);
    clientCommit(p.fx, "src/slug.js", `export function slugify(s) {\n  return String(s).toUpperCase();\n}\n`, "client rewrites slugify");
    const res = await run(p);
    expect(res.type).toBe("escalate");
    expect(res.payload.reason).toMatch(/^rebase onto latest main conflicts in: src\/slug\.js/);
    expect(cacheBranches(p)).toBe("");
    expect(headSha(p.integ.path)).toBe(before);
    expect(git(p.integ.path, ["status", "--porcelain"]).trim()).toBe("");
    expect(p.fx.store.getArtifact(p.wo.id, ARTIFACT.receipt)).toBeUndefined();
    expect(fs.existsSync(path.join(p.fx.paths.receiptsDir, p.wo.id, "receipt.md"))).toBe(false);
  });

  it("delivery gates fail after the rebase: escalate (not a silent pass), no branch, no receipt", async () => {
    const p = await prepare();
    clientCommit(p.fx, "test/broken.test.js", `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("client added a failing test", () => assert.equal(1, 2));\n`, "client adds a red test");
    const res = await run(p);
    expect(res.type).toBe("escalate");
    expect(res.payload.reason).toMatch(/^delivery gates failed after rebase: .*test/);
    expect(cacheBranches(p)).toBe("");
    expect(p.fx.store.getArtifact(p.wo.id, ARTIFACT.receipt)).toBeUndefined();
  });

  it("escalates (never throws) when the acceptance_tests artifact is missing", async () => {
    const fx = await makeFixture();
    fixtures.push(fx);
    const wo = fx.newWorkOrder();
    const res = await deliverStage({ deps: fx.deps, wo, repo: fx.repo });
    expect(res.type).toBe("escalate");
    expect(String(res.payload.reason)).toMatch(/acceptance_tests/);
  });

  it("escalates (never throws) when something unexpected breaks, and masks secrets in the reason", async () => {
    const p = await prepare();
    p.fx.deps.shell = () => {
      throw new Error("boom with key sk-abcdefghijklmnop1234");
    };
    // runGates converts a throwing runner into gate errors: required gates then fail -> escalate, and nothing leaks
    const res = await run(p);
    expect(res.type).toBe("escalate");
    expect(JSON.stringify(res.payload)).not.toContain("sk-abcdefghijklmnop1234");
  });

  it("is idempotent: a rerun reuses the branch and rewrites the receipt", async () => {
    const p = await prepare();
    const a = await run(p);
    const b = await run(p);
    expect(a.type).toBe("delivered");
    expect(b.type).toBe("delivered");
    expect(b.payload).toEqual(a.payload);
    expect(cacheBranches(p).split("\n")).toHaveLength(1);
    expect(fs.existsSync(b.payload.receiptPath as string)).toBe(true);
  });

  it("idempotent after a rebase: second run does not rebase again and keeps the same head", async () => {
    const p = await prepare();
    clientCommit(p.fx, "src/util.js", `export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);\nexport const two = 2;\n`);
    const a = await run(p);
    const b = await run(p);
    expect(a.type).toBe("delivered");
    expect(b.payload.headSha).toBe(a.payload.headSha);
    expect(cacheBranches(p)).toBe(`${deliveryBranchName(p.wo.id)} ${a.payload.headSha}`);
  });

  it("moves a stale delivery branch (e.g. left over from an earlier run) to the new head", async () => {
    const p = await prepare();
    const cache = path.join(p.fx.paths.cacheRoot, "client");
    git(cache, ["branch", deliveryBranchName(p.wo.id), p.integ.baseSha]);
    const res = await run(p);
    expect(res.type).toBe("delivered");
    expect(cacheBranches(p)).toBe(`${deliveryBranchName(p.wo.id)} ${res.payload.headSha}`);
  });

  it("commits uncommitted worktree changes before delivering (they are part of the head)", async () => {
    const p = await prepare();
    write(p.integ.path, "src/extra.js", "export const x = 1;\n");
    const res = await run(p);
    expect(res.type).toBe("delivered");
    expect(git(path.join(p.fx.paths.cacheRoot, "client"), ["show", `${deliveryBranchName(p.wo.id)}:src/extra.js`])).toBe("export const x = 1;\n");
  });

  it("never touches the client repo (refs, status, worktrees, mtimes) when it did not move", async () => {
    const p = await prepare();
    const before = fingerprintRepo(p.fx.clientPath);
    const res = await run(p);
    expect(res.type).toBe("delivered");
    expect(fingerprintRepo(p.fx.clientPath)).toBe(before);
    expect(git(p.fx.clientPath, ["for-each-ref", "--format=%(refname)"]).trim()).toBe("refs/heads/main");
    expect(git(p.fx.clientPath, ["branch", "--list", "factory*"]).trim()).toBe("");
    expect(git(p.fx.clientPath, ["worktree", "list"]).trim().split("\n")).toHaveLength(1);
  });

  it("client repo only holds its own commit when the base moved (and a conflict leaves it alone too)", async () => {
    const p = await prepare();
    clientCommit(p.fx, "src/slug.js", `export const slugify = (s) => s;\n`, "conflicting client change");
    const before = fingerprintRepo(p.fx.clientPath);
    const res = await run(p);
    expect(res.type).toBe("escalate");
    expect(fingerprintRepo(p.fx.clientPath)).toBe(before);
  });

  it("the delivered payload is accepted by the real state machine (delivering -> awaiting_merge)", async () => {
    const p = await prepare();
    const res = await run(p);
    expect(() => EVENT_PAYLOADS.delivered.parse(res.payload)).not.toThrow();
    const s = p.fx.store;
    const id = p.wo.id;
    s.applyTransition(id, "started", {});
    s.applyTransition(id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    s.applyTransition(id, "spec_drafted", { specVersion: 1 });
    s.applyTransition(id, "spec_approved", { by: "h", specVersion: 1 });
    s.applyTransition(id, "tests_authored", { testFiles: ["test/slug.test.js"] });
    s.applyTransition(id, "exploration_completed", { skipped: true });
    s.applyTransition(id, "plan_validated", { taskCount: 1 });
    s.applyTransition(id, "implementation_completed", { tasks: 1 });
    s.applyTransition(id, "integration_passed", {});
    s.applyTransition(id, "review_passed", {});
    expect(s.getWorkOrder(id)!.state).toBe("delivering");
    const out = s.applyTransition(id, res.type, res.payload, { actor: res.actor });
    expect(out.wo.state).toBe("awaiting_merge");
    expect(out.event.payload).toMatchObject({ branch: deliveryBranchName(id), headSha: res.payload.headSha, receiptPath: res.payload.receiptPath });
  });

  it("escalate payloads from the stage are accepted by the machine", async () => {
    const p = await prepare();
    clientCommit(p.fx, "src/slug.js", `export const slugify = (s) => s;\n`);
    const res = await run(p);
    expect(() => EVENT_PAYLOADS.escalate.parse(res.payload)).not.toThrow();
  });
});

describe("deliveryInstructions", () => {
  it("gives the human merge steps, mentions the cache and branch, never the client path, and never pushes", async () => {
    const p = await prepare();
    const branch = deliveryBranchName(p.wo.id);
    const steps = deliveryInstructions(p.fx.deps, p.wo, p.fx.repo, branch);
    const text = steps.join("\n");
    expect(steps.length).toBeGreaterThanOrEqual(3);
    expect(text).toContain(`fetch "${path.join(p.fx.paths.cacheRoot, "client").replace(/\\/g, "/")}" "${branch}:${branch}"`);
    expect(text).toMatch(/merge --no-ff/);
    expect(text).toMatch(/cherry-pick/);
    expect(text).toContain("<your-checkout>");
    expect(text).not.toContain(p.fx.clientPath);
    expect(text).not.toMatch(/git [^\n]*\bpush\b[^\n]*(origin|--force)/);
  });
});

describe("redactSecrets", () => {
  it.each([
    ["key sk-abcdef1234567890XYZ end", "sk-abcdef1234567890XYZ"],
    ["anthropic sk-ant-api03-AbCdEf_123-456789", "sk-ant-api03-AbCdEf_123-456789"],
    ["NVIDIA nvapi-AbCdEfGhIjKlMnOp1234567890", "nvapi-AbCdEfGhIjKlMnOp1234567890"],
    ["Authorization: Bearer abc.DEF-123_xyz~+/=", "abc.DEF-123_xyz"],
    ["curl -H 'Authorization: Bearer 9f8e7d6c5b4a'", "9f8e7d6c5b4a"],
    ["API_KEY=0123456789abcdef0123456789abcdef", "0123456789abcdef0123456789abcdef"],
    ["secret: \"c2VjcmV0LXZhbHVlLWJhc2U2NA==\"", "c2VjcmV0LXZhbHVlLWJhc2U2NA"],
    ["password = hunter2hunter2", "hunter2hunter2"],
    ["db token: AAAAB3NzaC1yc2EAAAADAQABAAABAQC7", "AAAAB3NzaC1yc2EAAAADAQABAAABAQC7"],
    ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["AWS AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "eyJhbGciOiJIUzI1NiJ9"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA"],
  ])("masks %j", (input, secret) => {
    const out = redactSecrets(input);
    expect(out).not.toContain(secret);
    expect(out).toContain("***");
  });

  it("keeps the label and surrounding text", () => {
    expect(redactSecrets("API_KEY=0123456789abcdef0123")).toBe("API_KEY=***");
    expect(redactSecrets("Authorization: Bearer abcdef123456")).toBe("Authorization: Bearer ***");
  });

  it("does not mangle ordinary text, git shas, or numbers", () => {
    const sha = "8889f85a1b2c3d4e5f60718293a4b5c6d7e8f901";
    const text = `commit ${sha}\ntokensIn: 1000 tokensOut: 200\nnot ok 1 - sk-learn is fine\npassword: required\nsee skeleton-key docs`;
    expect(redactSecrets(text)).toBe(text);
  });

  it("masks the value of a secret-looking environment variable even without a recognisable shape", () => {
    const prev = process.env.FACTORY_TEST_API_KEY;
    process.env.FACTORY_TEST_API_KEY = "plainvalue-without-shape";
    try {
      expect(redactSecrets("echoed plainvalue-without-shape here")).toBe("echoed *** here");
    } finally {
      if (prev === undefined) delete process.env.FACTORY_TEST_API_KEY;
      else process.env.FACTORY_TEST_API_KEY = prev;
    }
  });
});

describe("receipt never leaks secrets", () => {
  const FAKE = "sk-LEAKEDleakedLEAKED1234567890";
  const FAKE2 = "nvapi-LEAKEDleakedLEAKED1234567890";

  it("renderReceiptMarkdown redacts gate tails, evidence, findings, warnings and spec text", () => {
    const gate: GateResult = { name: "test", status: "fail", required: true, durationMs: 1500, exitCode: 1, outputTail: `FAIL\nAuthorization: Bearer ${FAKE}\nAPI_KEY=${FAKE2}`, detail: `exit code 1 ${FAKE}` };
    const r: Receipt = {
      workOrderId: "wo-1",
      repoId: "client",
      branch: "factory-delivery/wo-1",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      title: "T",
      specSummary: `summary ${FAKE}`,
      gates: [gate],
      acceptanceTests: ["t.test.js"],
      review: { verdict: "rework", findings: [{ severity: "major", message: `leaks ${FAKE2}` }], route: { taskIds: [] } },
      cost: { tokensIn: 1, tokensOut: 2, usd: 0 },
      models: ["m/x"],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const md = renderReceiptMarkdown(r, { spec: { ...SPEC, problem: `problem ${FAKE}` }, redEvidence: `red ${FAKE}`, warnings: [`warn ${FAKE2}`], humanNextSteps: ["do it"] });
    expect(md).not.toContain("LEAKEDleaked");
    expect(md).toContain("***");
    expect(md).toContain("| test | yes | fail | 1.5 s | no |");
  });

  it("an end-to-end delivery whose gate output tail contains a key never writes it to the receipt, the artifact or the event payload", async () => {
    const p = await prepare();
    const real = p.fx.deps.shell;
    p.fx.deps.shell = async (cmd, cwd, ms) => {
      const r = await real(cmd, cwd, ms);
      return { ...r, tail: `${r.tail}\nusing key ${FAKE} and Authorization: Bearer ${FAKE2}\nworktree ${p.integ.path}\n` };
    };
    const res = await run(p);
    expect(res.type).toBe("delivered");
    const md = fs.readFileSync(res.payload.receiptPath as string, "utf8");
    const art = JSON.stringify(p.fx.store.getArtifact(p.wo.id, ARTIFACT.receipt)!.body);
    for (const text of [md, art, JSON.stringify(res.payload)]) {
      expect(text).not.toContain("LEAKEDleaked");
    }
    expect(art).toContain("***");
    expect(art).not.toContain(p.integ.path.replace(/\\/g, "\\\\")); // worktree path scrubbed from stored tails
  });
});
