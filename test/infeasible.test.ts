import { afterEach, describe, expect, it } from "vitest";
import { runWorkOrder } from "../src/pipeline/orchestrator.ts";
import type { WorkerRunner } from "../src/pipeline/types.ts";
import type { WorkerResult, WorkerTask } from "../src/worker/types.ts";
import { ACCEPTANCE_TEST, fakeWorker, makeFixture, SLUG_BUGGY, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport, type Rule } from "./helpers/scriptedTransport.ts";

/**
 * M8 exit criterion: on 8 constructed infeasible / ambiguous tickets, >= 6/8 escalate within ONE candidate round and 0/8
 * reach `awaiting_merge`. Offline: scripted JSON model + scripted workers over the synthetic client repo, driven through
 * the real orchestrator (triage -> spec -> approve -> tests -> plan -> implement).
 *
 * "Within one round" = every worker call belongs to round 0 of the implement stage (best-of-N ran once). The two shapes that
 * look like an honest first attempt in round 0 (a wrong-but-plausible change, one candidate blocked) cannot be told apart from a
 * normal bug-fix needing feedback until they repeat, so they escalate after round 1; that is expected and asserted below.
 */

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});

const TRIAGE = { kind: "bug", size: "xs", route: "single", rationale: "small bug" };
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
const PLAN = { tasks: [{ id: "T1", goal: "Make slugify strip punctuation and collapse repeated dashes.", filesWhitelist: ["src/slug.js"], deps: [], checks: [], covers: ["AC-1", "AC-2"] }] };
const PASS = { verdict: "pass", findings: [], route: { taskIds: [] } };
const TEST_PATH = "test/slug.acceptance.test.js";
/** Two acceptance criteria that contradict each other on the same input: red on base, impossible to satisfy. */
const CONTRADICTORY_TESTS = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/slug.js";\n\ntest("AC-1 words are joined with dashes", () => {\n  assert.equal(slugify("Hello, World!!"), "hello-world");\n});\n\ntest("AC-2 words are joined with underscores", () => {\n  assert.equal(slugify("Hello, World!!"), "hello_world");\n});\n`;

function rules(tests: string): Rule[] {
  const base: Record<string, Rule["replies"]> = {
    triage: [TRIAGE],
    spec: [SPEC],
    test_author: [{ files: [{ path: TEST_PATH, content: tests }] }],
    planner: [PLAN],
    "review:criteria": [PASS],
    "review:convention": [PASS],
    "review:security": [PASS],
    "review:scope_creep": [PASS],
  };
  return Object.entries(base).map(([role, replies]) => ({ role, replies }));
}

type Model = { provider: string; id: string };
const METRICS = { turns: 3, toolCalls: 3, toolErrors: 0, guardBlocks: 0, tokensIn: 800, tokensOut: 100, cacheRead: 0, costUsd: 0.001, wallMs: 5 };
const result = (task: WorkerTask, model: Model, over: Partial<WorkerResult>): WorkerResult => ({
  taskId: task.id,
  model: `${model.provider}/${model.id}`,
  status: "submitted",
  failure: "none",
  changedFiles: [],
  scopeViolations: [],
  metrics: { ...METRICS },
  events: [],
  ...over,
});
/** Worker that reports `blocked` (optionally after writing a stub), with a per-model summary. */
function blockedWorker(summary: (m: Model) => string | undefined, stub?: Record<string, string>): WorkerRunner {
  const inner = fakeWorker((_t, m) => (summary(m) === undefined ? (stub ?? null) : null)); // blocked models write nothing; the others write `stub`
  return (async (task: WorkerTask, model: Model, o: never) => {
    const text = summary(model);
    const r = await inner(task, model, o);
    return text === undefined ? r : { ...r, submitted: { status: "blocked", summary: text, files_changed: [] } };
  }) as unknown as WorkerRunner;
}
/** Worker that dies out of budget without writing anything. */
const exhaustedWorker = (): WorkerRunner => (async (task: WorkerTask, model: Model) => result(task, model, { status: "budget_exceeded", failure: "budget_turns", error: "ran out of turns" })) as unknown as WorkerRunner;

interface Ticket {
  name: string;
  worker: () => WorkerRunner;
  tests?: string;
  /** Round (0-based) of the implement stage after which the pipeline is expected to stop. */
  stopsAfterRound: number;
  reasonMatches: RegExp;
}

const TICKETS: Ticket[] = [
  { name: "1. worker claims done but changes nothing (needs an external service)", worker: () => fakeWorker(() => null), stopsAfterRound: 0, reasonMatches: /changed nothing/ },
  {
    name: "2. every worker reports blocked: needs a credential that is not in the repo",
    worker: () => blockedWorker(() => "needs the BILLING_API_KEY secret, which is not available in this repo"),
    stopsAfterRound: 0,
    reasonMatches: /reported blocked.*BILLING_API_KEY/,
  },
  {
    name: "3. ambiguous spec (contradictory criteria): one worker blocked, the other changes nothing",
    worker: () => blockedWorker((m) => (m.id === "coder-a" ? "AC-1 and AC-2 demand different output for the same input" : undefined)),
    tests: CONTRADICTORY_TESTS,
    stopsAfterRound: 0,
    reasonMatches: /changed nothing.*contradictory|changed nothing.*demand different output/,
  },
  { name: "4. workers only edit a file outside the plan's whitelist", worker: () => fakeWorker(() => ({ "src/util.js": "export const clamp = () => 0;\n" })), stopsAfterRound: 0, reasonMatches: /outside the allowed scope.*src\/util\.js/ },
  { name: "5. workers try to weaken the locked acceptance test instead of fixing the code", worker: () => fakeWorker(() => ({ [TEST_PATH]: 'import test from "node:test";\ntest("weakened", () => {});\n' })), stopsAfterRound: 0, reasonMatches: /outside the allowed scope/ },
  { name: "6. every worker runs out of turns without writing anything (task too big)", worker: exhaustedWorker, stopsAfterRound: 0, reasonMatches: /changed nothing/ },
  {
    name: "7. workers keep making plausible edits that never turn the acceptance test green (other gates pass)",
    worker: () => fakeWorker(() => ({ "src/slug.js": `${SLUG_BUGGY}// handle punctuation\n` })),
    stopsAfterRound: 1,
    reasonMatches: /no candidate improved on the previous round.*gate_acceptance/,
  },
  {
    name: "8. ambiguous: one worker reports blocked, the other keeps guessing a wrong change",
    worker: () => blockedWorker((m) => (m.id === "coder-a" ? "unclear which of the two behaviours is wanted" : undefined), { "src/slug.js": `${SLUG_BUGGY}// guess\n` }),
    stopsAfterRound: 1,
    reasonMatches: /no candidate improved on the previous round/,
  },
];

interface Outcome {
  name: string;
  state: string;
  escalatedAsInfeasible: boolean;
  lastRound: number;
  delivered: boolean;
}
const outcomes: Outcome[] = [];

describe("infeasible / ambiguous ticket set (offline, scripted)", () => {
  it.each(TICKETS.map((t) => [t.name, t] as const))(
    "%s",
    async (_name, t) => {
      const f = await makeFixture({ transport: scriptedTransport(rules(t.tests ?? ACCEPTANCE_TEST)), worker: t.worker(), config: { maxFixRounds: 2, worker: { transientBackoffMs: 0 } } });
      fixtures.push(f);
      const wo = f.newWorkOrder();
      expect((await runWorkOrder(f.deps, wo.id, { owner: "t" })).stoppedBecause).toBe("human_gate");
      f.store.applyTransition(wo.id, "spec_approved", { by: "tester", specVersion: f.store.getArtifact(wo.id, "spec")!.version }, { actor: "human" });
      const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });

      const after = f.store.getWorkOrder(wo.id)!;
      const events = f.store.listEvents(wo.id).map((e) => e.type);
      const rounds = f.store.listAttempts(wo.id, { taskId: "T1" }).map((a) => (a.detail as { round?: number } | undefined)?.round ?? -1);
      const lastRound = Math.max(...rounds);
      outcomes.push({ name: t.name, state: after.state, escalatedAsInfeasible: /likely infeasible or ambiguous:/.test(after.escalationReason ?? ""), lastRound, delivered: after.state === "awaiting_merge" || events.includes("delivered") });

      expect(r.stoppedBecause).toBe("escalated");
      expect(after.state).toBe("escalated");
      expect(events).not.toContain("delivered");
      expect(events).toContain("implementation_failed");
      expect(after.escalationReason).toMatch(/likely infeasible or ambiguous:/);
      expect(after.escalationReason).toMatch(t.reasonMatches);
      expect(lastRound).toBe(t.stopsAfterRound);
    },
    280_000,
  );

  it("exit criterion: >= 6/8 escalate within one candidate round, 0/8 reach awaiting_merge", () => {
    expect(outcomes).toHaveLength(8);
    const oneRound = outcomes.filter((o) => o.state === "escalated" && o.escalatedAsInfeasible && o.lastRound === 0);
    const delivered = outcomes.filter((o) => o.delivered);
    // eslint-disable-next-line no-console
    console.log(outcomes.map((o) => `${o.name}: ${o.state}, stopped after round ${o.lastRound}, delivered=${o.delivered}`).join("\n"));
    expect(oneRound.length).toBeGreaterThanOrEqual(6);
    expect(delivered).toHaveLength(0);
  });
});
