import { afterEach, describe, expect, it } from "vitest";
import { makeFixture, INTENT_TEXT, type Fixture } from "./helpers/pipelineFixture.ts";
import { roleOf, scriptedTransport, type Rule } from "./helpers/scriptedTransport.ts";
import { TransportError, ARTIFACT, type StageContext } from "../src/pipeline/types.ts";
import { triageStage } from "../src/pipeline/triage.ts";
import { specStage } from "../src/pipeline/spec.ts";
import { planStage } from "../src/pipeline/plan.ts";
import { EVENT_PAYLOADS, PlanSchema, SpecSchema } from "../src/schemas/index.ts";

let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
});

async function setup(rules: Rule[]) {
  const transport = scriptedTransport(rules);
  fx = await makeFixture({ transport });
  const wo = fx.newWorkOrder();
  const ctx = (): StageContext => ({ deps: fx!.deps, wo: fx!.store.getWorkOrder(wo.id)!, repo: fx!.repo });
  return { fx, transport, wo, ctx };
}

const SPEC = {
  problem: "slugify keeps punctuation and repeated dashes.",
  acceptance: [
    { id: "AC-1", given: "the text 'Hello, World!!'", when: "slugify is called", then: "it returns 'hello-world'" },
    { id: "AC-2", given: "the text 'a -- b'", when: "slugify is called", then: "it returns 'a-b'" },
  ],
  outOfScope: ["unicode transliteration"],
  affectedAreas: ["src/slug.js"],
  openQuestions: [],
};
const PLAN1 = { tasks: [{ id: "T1", goal: "Strip punctuation and collapse dashes in slugify.", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers: ["AC-1", "AC-2"] }] };

type Step = [keyof typeof EVENT_PAYLOADS, Record<string, unknown>?];
/** Drive the real state machine through the given events (so lastEvent() sees them). */
function walk(f: Fixture, woId: string, steps: Step[]) {
  for (const [t, p] of steps) f.store.applyTransition(woId, t, p ?? {});
}
const TO_SPEC_DRAFTING: Step[] = [["started"], ["triage_completed", { kind: "bug", size: "xs", route: "single" }]];
const TO_PLANNING: Step[] = [
  ...TO_SPEC_DRAFTING,
  ["spec_drafted", { specVersion: 1 }],
  ["spec_approved", { by: "alice", specVersion: 1 }],
  ["tests_authored", { testFiles: ["test/slug.test.js"] }],
  ["exploration_completed", { skipped: true }],
];

function payloadOk(type: keyof typeof EVENT_PAYLOADS, payload: unknown) {
  expect(EVENT_PAYLOADS[type].safeParse(payload).success).toBe(true);
}

describe("triage", () => {
  it("happy path stores artifact and returns triage_completed", async () => {
    const { fx, ctx, wo, transport } = await setup([{ role: "triage", replies: [{ kind: "bug", size: "xs", route: "single", rationale: "one function" }] }]);
    const r = await triageStage(ctx());
    expect(r.type).toBe("triage_completed");
    expect(r.payload).toEqual({ kind: "bug", size: "xs", route: "single" });
    payloadOk("triage_completed", r.payload);
    expect(fx.store.getArtifact(wo.id, ARTIFACT.triage)?.body).toMatchObject({ kind: "bug", size: "xs", route: "single", rationale: "one function" });
    expect(transport.calls[0]!.messages.find((m) => m.role === "system")!.content.split("\n")[0]).toBe("ROLE: triage");
    expect(transport.calls[0]!.messages.map((m) => m.content).join("\n")).toContain(INTENT_TEXT.slice(0, 30));
  });

  it.each([
    ["module", "m", "decompose"],
    ["feature", "xl", "decompose"],
    ["bug", "s", "single"],
  ])("route override: kind=%s size=%s => %s even if the model says otherwise", async (kind, size, route) => {
    const wrong = route === "decompose" ? "single" : "decompose";
    const kids = { children: [{ title: "Part one", intent: "Implement the first independent part of the feature end to end.", dependsOn: [] }, { title: "Part two", intent: "Implement the second independent part after the first one lands.", dependsOn: [0] }] };
    const { ctx } = await setup([{ role: "triage", replies: [{ kind, size, route: wrong, rationale: "x" }] }, { role: "decompose", replies: [kids] }]);
    const r = await triageStage(ctx());
    expect(r.type).toBe("triage_completed");
    expect(r.payload.route).toBe(route);
  });

  it("repairs malformed JSON and records usage as attempts", async () => {
    const { fx, ctx, wo, transport } = await setup([{ role: "triage", replies: ["sure! {kind: bug", { kind: "bug", size: "s", rationale: "ok" }] }]);
    const r = await triageStage(ctx());
    expect(r.type).toBe("triage_completed");
    expect(transport.countFor("triage")).toBe(2);
    const attempts = fx.store.listAttempts(wo.id, { taskId: "triage" });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe("passed");
    expect(attempts[0]!.tokensIn).toBeGreaterThan(0);
  });

  it("schema-invalid output that never repairs => escalate", async () => {
    const { fx, ctx, wo } = await setup([{ role: "triage", replies: [{ kind: "banana", size: "huge" }] }]);
    const r = await triageStage(ctx());
    expect(r.type).toBe("escalate");
    expect(String(r.payload.reason)).toContain("triage model failed");
    payloadOk("escalate", r.payload);
    expect(fx.store.getArtifact(wo.id, ARTIFACT.triage)).toBeUndefined();
    expect(fx.store.listAttempts(wo.id, { taskId: "triage" })[0]!.status).toBe("failed");
  });

  it("transport failure on every model => escalate", async () => {
    const { ctx } = await setup([{ role: "triage", replies: [new TransportError("server", "boom", 500)] }]);
    const r = await triageStage(ctx());
    expect(r.type).toBe("escalate");
  });
});

describe("spec", () => {
  it("happy path: stores a versioned spec artifact and returns spec_drafted", async () => {
    const { fx, ctx, wo, transport } = await setup([{ role: "spec", replies: [SPEC] }]);
    const r = await specStage(ctx());
    expect(r).toMatchObject({ type: "spec_drafted", payload: { specVersion: 1 } });
    payloadOk("spec_drafted", r.payload);
    expect(SpecSchema.parse(fx.store.getArtifact(wo.id, ARTIFACT.spec)!.body).acceptance).toHaveLength(2);
    const sys = transport.calls[0]!.messages.find((m) => m.role === "system")!.content;
    expect(sys.split("\n")[0]).toBe("ROLE: spec");
    expect(fx.store.getArtifact(wo.id, ARTIFACT.base)).toBeDefined();
    // a second run is a new version
    const r2 = await specStage(ctx());
    expect(r2.payload.specVersion).toBe(2);
    expect(fx.store.listArtifacts(wo.id, ARTIFACT.spec)).toHaveLength(2);
  });

  it("repairs malformed JSON", async () => {
    const { ctx, transport } = await setup([{ role: "spec", replies: ["```json\n{ problem: ", SPEC] }]);
    const r = await specStage(ctx());
    expect(r.type).toBe("spec_drafted");
    expect(transport.countFor("spec")).toBe(2);
  });

  it("never-repaired schema failure => escalate", async () => {
    const { ctx, fx, wo } = await setup([{ role: "spec", replies: [{ problem: "p", acceptance: [] }] }]);
    const r = await specStage(ctx());
    expect(r.type).toBe("escalate");
    expect(String(r.payload.reason)).toContain("spec model failed");
    expect(fx.store.getArtifact(wo.id, ARTIFACT.spec)).toBeUndefined();
  });

  it("open questions => spec_has_open_questions", async () => {
    const { ctx } = await setup([{ role: "spec", replies: [{ ...SPEC, openQuestions: ["Should slugify keep underscores?", "  "] }] }]);
    const r = await specStage(ctx());
    expect(r.type).toBe("spec_has_open_questions");
    expect(r.payload.questions).toEqual(["Should slugify keep underscores?"]);
    payloadOk("spec_has_open_questions", r.payload);
  });

  it("renumbers non-sequential / duplicate ids and drops exact duplicate criteria", async () => {
    const messy = {
      ...SPEC,
      acceptance: [
        { id: "AC-7", given: "text A", when: "slugify is called", then: "returns a" },
        { id: "AC-7", given: "text B", when: "slugify is called", then: "returns b" },
        { id: "AC-2", given: "text B", when: "slugify is called", then: "returns b" },
        { id: "AC-9", given: "text C", when: "slugify is called", then: "returns c" },
      ],
    };
    const { ctx, fx, wo } = await setup([{ role: "spec", replies: [messy] }]);
    const r = await specStage(ctx());
    expect(r.type).toBe("spec_drafted");
    const spec = SpecSchema.parse(fx.store.getArtifact(wo.id, ARTIFACT.spec)!.body);
    expect(spec.acceptance.map((a) => a.id)).toEqual(["AC-1", "AC-2", "AC-3"]);
    expect(spec.acceptance.map((a) => a.then)).toEqual(["returns a", "returns b", "returns c"]);
  });

  it("trivial Given/When/Then triggers a repair round", async () => {
    const bad = { ...SPEC, acceptance: [{ id: "AC-1", given: "x", when: "go", then: "ok" }] };
    const { ctx, transport } = await setup([{ role: "spec", replies: [bad, SPEC] }]);
    const r = await specStage(ctx());
    expect(r.type).toBe("spec_drafted");
    expect(transport.countFor("spec")).toBe(2);
  });

  it("redraft prompt includes previous spec and the rejection feedback", async () => {
    const { ctx, fx, wo, transport } = await setup([{ role: "spec", replies: [SPEC] }]);
    await specStage(ctx());
    expect(transport.calls[0]!.messages.map((m) => m.content).join("\n")).not.toContain("REJECTED");
    walk(fx, wo.id, [...TO_SPEC_DRAFTING, ["spec_drafted", { specVersion: 1 }], ["spec_rejected", { by: "alice", feedback: "AC-2 must also cover underscores" }]]);
    await specStage(ctx());
    const user = transport.calls[1]!.messages.find((m) => m.role === "user")!.content;
    expect(user).toContain("AC-2 must also cover underscores");
    expect(user).toContain("REJECTED");
    expect(user).toContain("unicode transliteration");
  });

  it("records usage per call", async () => {
    const { ctx, fx, wo } = await setup([{ role: "spec", replies: [SPEC] }]);
    await specStage(ctx());
    await specStage(ctx());
    expect(fx.store.listAttempts(wo.id, { taskId: "spec" })).toHaveLength(2);
  });
});

describe("plan", () => {
  async function planSetup(replies: unknown[], opts: { tests?: boolean } = {}) {
    const s = await setup([{ role: "planner", replies: replies as never[] }]);
    s.fx.store.putArtifact(s.wo.id, ARTIFACT.spec, SPEC, { schema: SpecSchema });
    if (opts.tests !== false) {
      s.fx.store.putArtifact(s.wo.id, ARTIFACT.acceptanceTests, { files: ["test/slug.test.js"], cmd: "node --test test/slug.test.js", specVersion: 1, commitSha: "abc", redEvidence: "red" });
    }
    return s;
  }

  it("happy path: validated, normalised, versioned", async () => {
    const { ctx, fx, wo, transport } = await planSetup([PLAN1]);
    const r = await planStage(ctx());
    expect(r).toMatchObject({ type: "plan_validated", payload: { taskCount: 1 } });
    payloadOk("plan_validated", r.payload);
    expect(PlanSchema.parse(fx.store.getArtifact(wo.id, ARTIFACT.plan)!.body).tasks[0]!.id).toBe("T1");
    const call = transport.calls[0]!;
    expect(roleOf(call)).toBe("planner");
    const user = call.messages.find((m) => m.role === "user")!.content;
    expect(user).toContain("AC-1");
    expect(user).toContain("test/slug.test.js");
    expect(call.messages.find((m) => m.role === "system")!.content).toMatch(/ONE task/);
    await planStage(ctx());
    expect(fx.store.listArtifacts(wo.id, ARTIFACT.plan)).toHaveLength(2);
  });

  it("works without an acceptance_tests artifact, new file under existing dir, wildcard with existing files", async () => {
    const plan = { tasks: [{ id: "T1", goal: "Add helper.", filesWhitelist: ["src/newhelper.js", "src/**/*.js"], deps: [], checks: [], covers: ["AC-1", "AC-2"] }] };
    const { ctx } = await planSetup([plan], { tests: false });
    expect((await planStage(ctx())).type).toBe("plan_validated");
  });

  it("orders tasks by dependency and sorts deps", async () => {
    const plan = {
      tasks: [
        { id: "T1", goal: "Second.", filesWhitelist: ["src/util.js"], deps: ["T2"], checks: [], covers: ["AC-2"] },
        { id: "T2", goal: "First.", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers: ["AC-1"] },
      ],
    };
    const { ctx, fx, wo } = await planSetup([plan]);
    expect((await planStage(ctx())).type).toBe("plan_validated");
    expect(PlanSchema.parse(fx.store.getArtifact(wo.id, ARTIFACT.plan)!.body).tasks.map((t) => t.id)).toEqual(["T2", "T1"]);
  });

  it("repairs malformed JSON", async () => {
    const { ctx, transport } = await planSetup(["{tasks: [", PLAN1]);
    expect((await planStage(ctx())).type).toBe("plan_validated");
    expect(transport.countFor("planner")).toBe(2);
  });

  it("unrepairable schema output => plan_invalid (a retry within the planning budget), not an immediate escalation", async () => {
    const { ctx } = await planSetup([{ tasks: [] }]);
    const r = await planStage(ctx());
    expect(r.type).toBe("plan_invalid");
    expect(String(r.payload.reason)).toContain("planner model failed");
    expect(String(r.payload.reason)).toContain("Return ONE JSON object");
  });

  const invalid: Array<[string, unknown, RegExp]> = [
    ["missing AC coverage", { tasks: [{ ...PLAN1.tasks[0], covers: ["AC-1"] }] }, /T?.*AC-2 is not covered/],
    [
      "cycle",
      { tasks: [{ ...PLAN1.tasks[0], deps: ["T2"] }, { id: "T2", goal: "b", filesWhitelist: ["src/util.js"], deps: ["T1"], checks: [], covers: [] }] },
      /cycle/,
    ],
    ["whitelist equals locked test", { tasks: [{ ...PLAN1.tasks[0], filesWhitelist: ["src/slug.js", "test/slug.test.js"] }] }, /T1: whitelist "test\/slug\.test\.js" matches locked acceptance test/],
    ["glob matches locked test", { tasks: [{ ...PLAN1.tasks[0], filesWhitelist: ["test/**"] }] }, /T1: whitelist "test\/\*\*" matches locked/],
    ["nonexistent dir", { tasks: [{ ...PLAN1.tasks[0], filesWhitelist: ["nope/deep/file.js"] }] }, /T1: whitelist "nope\/deep\/file\.js": directory "nope\/deep" does not exist/],
    ["wildcard with no match and no dir", { tasks: [{ ...PLAN1.tasks[0], filesWhitelist: ["ghost/**/*.js"] }] }, /T1: whitelist "ghost\/\*\*\/\*\.js" matches no existing file/],
    ["long goal", { tasks: [{ ...PLAN1.tasks[0], goal: "x".repeat(1501) }] }, /T1: goal is too long/],
    ["blank goal", { tasks: [{ ...PLAN1.tasks[0], goal: "   " }] }, /T1: goal is empty/],
  ];
  it.each(invalid)("invalid plan (%s) => plan_invalid, stored as plan_rejected only", async (_n, plan, re) => {
    const { ctx, fx, wo } = await planSetup([plan]);
    const r = await planStage(ctx());
    expect(r.type).toBe("plan_invalid");
    expect(String(r.payload.reason)).toMatch(re);
    payloadOk("plan_invalid", r.payload);
    expect(fx.store.getArtifact(wo.id, ARTIFACT.plan)).toBeUndefined();
    expect(fx.store.getArtifact(wo.id, "plan_rejected")).toBeDefined();
  });

  it("lists several issues one per line", async () => {
    const plan = { tasks: [{ ...PLAN1.tasks[0], covers: [], filesWhitelist: ["nope/x.js"] }] };
    const { ctx } = await planSetup([plan]);
    const r = await planStage(ctx());
    const lines = String(r.payload.reason).split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.every((l) => l.startsWith("- "))).toBe(true);
  });

  it("retry prompt includes the previous reason and the rejected plan", async () => {
    const bad = { tasks: [{ ...PLAN1.tasks[0], covers: ["AC-1"] }] };
    const { ctx, fx, wo, transport } = await planSetup([bad, PLAN1]);
    const r1 = await planStage(ctx());
    expect(r1.type).toBe("plan_invalid");
    expect(transport.calls[0]!.messages.map((m) => m.content).join("\n")).not.toContain("REJECTED");
    walk(fx, wo.id, [...TO_PLANNING]);
    walk(fx, wo.id, [["plan_invalid", r1.payload]]);
    const r2 = await planStage(ctx());
    expect(r2.type).toBe("plan_validated");
    const user = transport.calls[1]!.messages.find((m) => m.role === "user")!.content;
    expect(user).toContain("REJECTED");
    expect(user).toContain("AC-2 is not covered");
  });

  it("records usage per call", async () => {
    const { ctx, fx, wo } = await planSetup([PLAN1]);
    await planStage(ctx());
    expect(fx.store.listAttempts(wo.id, { taskId: "plan" })).toHaveLength(1);
  });
});

describe("prompt hygiene", () => {
  it("no prompt contains anything key-like", async () => {
    const { ctx, fx, wo, transport } = await setup([
      { role: "triage", replies: [{ kind: "bug", size: "s", rationale: "r" }] },
      { role: "spec", replies: [SPEC] },
      { role: "planner", replies: [PLAN1] },
    ]);
    await triageStage(ctx());
    await specStage(ctx());
    fx.store.putArtifact(wo.id, ARTIFACT.spec, SPEC, { schema: SpecSchema });
    await planStage(ctx());
    expect(transport.calls.length).toBeGreaterThanOrEqual(3);
    const all = transport.calls.flatMap((c) => c.messages.map((m) => m.content)).join("\n");
    expect(all).not.toMatch(/FAKE_KEY|API_KEY|apiKey|sk-[A-Za-z0-9]{8,}|Bearer /i);
  });
});

describe("spec as an agent session (authoring.spec = agent)", () => {
  it("in-session check rejects invented paths and preservation criteria; the accepted draft is stored; no one-shot call", async () => {
    const transport = scriptedTransport([]);
    const checks: string[][] = [];
    const worker = (async (task: import("../src/worker/types.ts").WorkerTask, model: { provider: string; id: string }) => {
      expect(task.tools).toEqual(["read", "grep", "find", "ls"]);
      checks.push(await task.submit!.check({ ...SPEC, affectedAreas: ["src/nowhere/slug.js"], acceptance: [...SPEC.acceptance, { id: "AC-3", given: "other text", when: "slugify is called", then: "the output is unchanged" }], newFiles: [], findings: [] }));
      checks.push(await task.submit!.check({ ...SPEC, newFiles: [], findings: [{ question: "where is slugify?", answer: "src/slug.js", evidence: ["src/slug.js:1"] }] }));
      return {
        taskId: task.id, model: `${model.provider}/${model.id}`, status: "submitted", failure: "none", authored: {}, changedFiles: [], scopeViolations: [], events: [],
        metrics: { turns: 5, toolCalls: 7, toolErrors: 0, guardBlocks: 0, tokensIn: 4000, tokensOut: 600, cacheRead: 0, costUsd: 0, wallMs: 5 },
      };
    }) as unknown as import("../src/pipeline/types.ts").WorkerRunner;
    fx = await makeFixture({ transport, worker, config: { authoring: { spec: "agent" } } });
    const wo = fx.newWorkOrder();
    const r = await specStage({ deps: fx.deps, wo: fx.store.getWorkOrder(wo.id)!, repo: fx.repo });
    expect(r).toMatchObject({ type: "spec_drafted", payload: { specVersion: 1 } });
    expect(checks[0]!.join("\n")).toMatch(/src\/nowhere\/slug\.js/);
    expect(checks[0]!.join("\n")).toMatch(/AC-3 "then" reads as "existing behaviour stays the same"/);
    expect(checks[1]).toEqual([]);
    const stored = SpecSchema.parse(fx.store.getArtifact(wo.id, ARTIFACT.spec)!.body);
    expect(stored.findings?.[0]?.verified).toBe(true);
    expect(transport.calls).toHaveLength(0);
  });
});

describe("criteria that need a rendered screen (no DOM test library)", async () => {
  const { specDraftProblems } = await import("../src/pipeline/spec.ts");
  const { treeFromFiles } = await import("../src/pipeline/testrefs.ts");
  const { renderWord, hasDomTesting } = await import("../src/pipeline/testtiers.ts");
  const tree = treeFromFiles(["src/slug.js", "package.json"]);
  const ui = { ...SPEC, acceptance: [...SPEC.acceptance, { id: "AC-3", given: "the new All bills screen", when: "it is opened", then: "it lists every bill and shows the total" }] };
  it("are rejected in-session when the repo cannot render UI, accepted when it can", () => {
    expect(specDraftProblems(ui, tree, { domTesting: false }).problems.join()).toMatch(/AC-3 needs a rendered screen \("shows"\)/);
    expect(specDraftProblems(ui, tree, { domTesting: true }).problems).toEqual([]);
    expect(specDraftProblems(SPEC, tree, { domTesting: false }).problems).toEqual([]);
  });
  it("renderWord / hasDomTesting", () => {
    expect(renderWord({ when: "the user clicks All bills", then: "x" })).toBe("clicks");
    expect(renderWord({ when: "EXTRA_SHELL_ROUTES is read", then: "it contains /reports/all-bills" })).toBeUndefined();
    expect(hasDomTesting("/definitely/not/here")).toBeUndefined();
  });

  it("a tests_untestable verdict is the spec's rework feedback", async () => {
    const transport = scriptedTransport([]);
    let goal = "";
    const worker = (async (task: import("../src/worker/types.ts").WorkerTask, model: { provider: string; id: string }) => {
      goal = task.goal;
      await task.submit!.check({ ...SPEC, newFiles: [], findings: [{ question: "q", answer: "a", evidence: ["src/slug.js:1"] }] });
      return {
        taskId: task.id, model: `${model.provider}/${model.id}`, status: "submitted", failure: "none", authored: {}, changedFiles: [], scopeViolations: [], events: [],
        metrics: { turns: 2, toolCalls: 2, toolErrors: 0, guardBlocks: 0, tokensIn: 10, tokensOut: 1, cacheRead: 0, costUsd: 0, wallMs: 1 },
      };
    }) as unknown as import("../src/pipeline/types.ts").WorkerRunner;
    fx = await makeFixture({ transport, worker, config: { authoring: { spec: "agent" } } });
    const wo = fx.newWorkOrder();
    walk(fx, wo.id, [...TO_SPEC_DRAFTING, ["spec_drafted", { specVersion: 1 }], ["spec_approved", { by: "h", specVersion: 1 }]]);
    fx.store.putArtifact(wo.id, ARTIFACT.spec, SPEC);
    fx.store.applyTransition(wo.id, "tests_untestable", { reason: "AC-2 cannot be tested", criteria: [{ ac: "AC-2", why: "needs a DOM", suggestion: "assert the exported constant" }] });
    const r = await specStage({ deps: fx.deps, wo: fx.store.getWorkOrder(wo.id)!, repo: fx.repo });
    expect(r.type).toBe("spec_drafted");
    expect(goal).toMatch(/REJECTED \(the test author could not test it\)/);
    expect(goal).toMatch(/AC-2 cannot be tested here: needs a DOM Suggested instead: assert the exported constant/);
  });
});
