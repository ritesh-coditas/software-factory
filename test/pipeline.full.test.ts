import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { onboardRepo } from "../src/onboard/index.ts";
import { buildDeps } from "../src/pipeline/deps.ts";
import { runWorkOrder } from "../src/pipeline/orchestrator.ts";
import { startMockServer, type MockServer } from "../src/spike/mock-server.ts";
import { ACCEPTANCE_TEST, fingerprintRepo, INTENT_TEXT, makeClientRepo, SLUG_FIXED } from "./helpers/pipelineFixture.ts";

/**
 * FULL-STACK offline test: real buildDeps wiring, real HTTP transport (JSON stages), REAL pi worker session with the
 * guard, real git/gates/shell. Only the model is scripted (src/spike/mock-server.ts `mock-custom*`).
 */
const SPEC = {
  problem: "slugify keeps punctuation and does not collapse repeated dashes.",
  acceptance: [
    { id: "AC-1", given: "the text 'Hello, World!!'", when: "slugify is called", then: "it returns 'hello-world'" },
    { id: "AC-2", given: "the text 'a -- b'", when: "slugify is called", then: "it returns 'a-b'" },
  ],
  outOfScope: [],
  affectedAreas: ["src/slug.js"],
  openQuestions: [],
};
const PASS = { verdict: "pass", findings: [], route: { taskIds: [] } };
const BY_ROLE: Record<string, unknown> = {
  triage: { kind: "bug", size: "xs", route: "single", rationale: "small" },
  spec: SPEC,
  test_author: { files: [{ path: "test/slug.acceptance.test.js", content: ACCEPTANCE_TEST }] },
  planner: { tasks: [{ id: "T1", goal: "Make slugify strip punctuation and collapse repeated dashes.", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers: ["AC-1", "AC-2"] }] },
  "review:criteria": PASS,
  "review:convention": PASS,
  "review:security": PASS,
  "review:scope_creep": PASS,
};

let root: string;
let server: MockServer;
const cleanup: Array<() => void> = [];

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-full-"));
  server = await startMockServer({
    custom: ({ messages, step, model }) => {
      if (model === "mock-custom-llm") {
        const sys = messages.find((m) => m.role === "system");
        const text = typeof sys?.content === "string" ? sys.content : JSON.stringify(sys?.content ?? "");
        const role = /ROLE:\s*(\S+)/.exec(text)?.[1] ?? "";
        return { text: JSON.stringify(BY_ROLE[role] ?? { error: `no script for role ${role}` }) };
      }
      // pi coder: write the fix, then submit
      if (step === 0) return { calls: [{ name: "write", args: { path: "src/slug.js", content: SLUG_FIXED } }] };
      return { calls: [{ name: "submit_result", args: { status: "done", summary: "fixed slugify", files_changed: ["src/slug.js"] } }] };
    },
  });
});
afterAll(async () => {
  await server?.close();
  for (const c of cleanup) c();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("pipeline full stack (real pi worker + real HTTP, scripted model)", () => {
  it("drives a work order to awaiting_merge and the client repo is untouched", async () => {
    const client = makeClientRepo(root);
    const before = fingerprintRepo(client);
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    await onboardRepo({ sourcePath: client, repoId: "client", dataDir });

    const modelsFile = path.join(root, "models.json");
    fs.writeFileSync(
      modelsFile,
      JSON.stringify({
        providers: {
          mockpi: { baseUrl: server.url, apiKeyLiteral: "mock-key", api: "openai-completions", compat: { supportsDeveloperRole: false } },
          mockllm: { baseUrl: server.url, apiKeyEnv: "MOCK_LLM_KEY", api: "openai-completions" },
        },
        candidates: [
          { provider: "mockpi", id: "mock-custom-coder", family: "qwen", contextWindow: 32768, maxTokens: 4096, verified: true },
          { provider: "mockllm", id: "mock-custom-llm", family: "mistral", contextWindow: 32768, maxTokens: 4096, verified: true },
        ],
      }),
    );
    const llm = [{ provider: "mockllm", id: "mock-custom-llm" }];
    const pipelineFile = path.join(root, "pipeline.json");
    fs.writeFileSync(
      pipelineFile,
      JSON.stringify({
        bestOfN: 1,
        maxFixRounds: 0,
        roles: { triage: llm, spec: llm, testAuthor: llm, planner: llm, reviewer: llm, coder: [{ provider: "mockpi", id: "mock-custom-coder" }] },
        worker: { maxTurns: 10, maxTokens: 200000, timeoutMs: 120000 },
        // the scripted mock model only knows the coder conversation; the scout is covered in scout.test.ts
        scout: { enabled: false },
        explore: { enabled: false },
      }),
    );
    const deps = await buildDeps({ dataDir, modelsFile, pipelineFile, env: { ...process.env, MOCK_LLM_KEY: "k-test-123" } });
    cleanup.push(() => deps.store.close());

    const wo = deps.store.createWorkOrder({ repoId: "client", title: "Fix slugify punctuation", intent: INTENT_TEXT });
    const r1 = await runWorkOrder(deps, wo.id, { owner: "full" });
    expect(r1.stoppedBecause).toBe("human_gate");
    expect(deps.store.getWorkOrder(wo.id)!.state).toBe("awaiting_spec_approval");

    deps.store.applyTransition(wo.id, "spec_approved", { by: "t", specVersion: deps.store.getArtifact(wo.id, "spec")!.version }, { actor: "human" });
    const r2 = await runWorkOrder(deps, wo.id, { owner: "full" });
    const after = deps.store.getWorkOrder(wo.id)!;
    expect(after.state, `${r2.message ?? ""} ${after.escalationReason ?? ""}`).toBe("awaiting_merge");

    // the REAL pi worker produced the patch (attempt recorded with real token accounting from the mock)
    const att = deps.store.listAttempts(wo.id, { taskId: "T1" });
    expect(att.length).toBe(1);
    expect(att[0]!.status).toBe("selected");
    expect(att[0]!.tokensIn).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dataDir, "receipts", wo.id, "receipt.md"))).toBe(true);

    // key plumbing: the HTTP transport sent the env key, and it never leaked into the receipt
    expect(server.lastAuth()).toBeDefined();
    const receipt = fs.readFileSync(path.join(dataDir, "receipts", wo.id, "receipt.md"), "utf8");
    expect(receipt).not.toContain("k-test-123");
    expect(fingerprintRepo(client)).toBe(before);
  }, 300_000);
});
