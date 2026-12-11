import { afterEach, describe, expect, it } from "vitest";
import { PipelineConfigSchema } from "../src/pipeline/config.ts";
import { budgetExceeded, runWorkOrder } from "../src/pipeline/orchestrator.ts";
import { makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport } from "./helpers/scriptedTransport.ts";

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});
async function fx(opts: Parameters<typeof makeFixture>[0] = {}): Promise<Fixture> {
  const f = await makeFixture(opts);
  fixtures.push(f);
  return f;
}

const spend = (f: Fixture, woId: string, tokensIn: number, tokensOut: number) =>
  f.store.recordAttempt({ woId, taskId: "triage", candidateId: "m1", model: "fake/coder-a", status: "passed", tokensIn, tokensOut, usd: 0 });

describe("budget.maxTokensPerWorkOrder", () => {
  it("defaults to 0 (off) and accepts a positive cap; rejects negatives", () => {
    expect(PipelineConfigSchema.parse({}).budget.maxTokensPerWorkOrder).toBe(0);
    expect(PipelineConfigSchema.parse({ budget: { maxTokensPerWorkOrder: 5000 } }).budget.maxTokensPerWorkOrder).toBe(5000);
    expect(() => PipelineConfigSchema.parse({ budget: { maxTokensPerWorkOrder: -1 } })).toThrow();
  });

  it("budgetExceeded: off when 0, under the cap is fine, at or over the cap explains itself", async () => {
    const f = await fx();
    const wo = f.newWorkOrder();
    spend(f, wo.id, 600, 400); // 1000 total
    expect(budgetExceeded(f.deps, wo.id)).toBeUndefined(); // cap 0 = off
    f.deps.config.budget.maxTokensPerWorkOrder = 1001;
    expect(budgetExceeded(f.deps, wo.id)).toBeUndefined();
    f.deps.config.budget.maxTokensPerWorkOrder = 1000;
    expect(budgetExceeded(f.deps, wo.id)).toMatch(/token budget exhausted: 1000 of 1000/);
    f.deps.config.budget.maxTokensPerWorkOrder = 10;
    expect(budgetExceeded(f.deps, wo.id)).toMatch(/1000 of 10/);
  });

  it("counts only the work order's own attempts", async () => {
    const f = await fx();
    const a = f.newWorkOrder({ title: "A" });
    const b = f.newWorkOrder({ title: "B" });
    spend(f, a.id, 5000, 5000);
    f.deps.config.budget.maxTokensPerWorkOrder = 100;
    expect(budgetExceeded(f.deps, a.id)).toBeDefined();
    expect(budgetExceeded(f.deps, b.id)).toBeUndefined();
  });

  it("an exhausted budget escalates BEFORE any model call and says how to continue", async () => {
    const transport = scriptedTransport([]);
    const f = await fx({ transport, config: { budget: { maxTokensPerWorkOrder: 500 } } });
    const wo = f.newWorkOrder();
    spend(f, wo.id, 400, 400);
    const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(r.stoppedBecause).toBe("escalated");
    expect(transport.calls.length).toBe(0);
    const now = f.store.getWorkOrder(wo.id)!;
    expect(now.state).toBe("escalated");
    expect(now.escalationReason).toMatch(/token budget exhausted/);
    expect(now.escalationReason).toMatch(/resume/);
  });

  it("with the default (no cap) a work order runs exactly as before", async () => {
    const TRIAGE = { kind: "bug", size: "xs", route: "single", rationale: "small bug" };
    const transport = scriptedTransport([{ role: "triage", replies: [TRIAGE] }]);
    const f = await fx({ transport });
    const wo = f.newWorkOrder();
    spend(f, wo.id, 9_000_000, 9_000_000); // huge spend, but no cap configured
    const rs = await runWorkOrder(f.deps, wo.id, { owner: "t", maxSteps: 2 });
    // triage ran (a model call happened) although 18M tokens are recorded: no cap means no budget check.
    expect(rs.steps.map((x) => x.event)).toEqual(["started", "triage_completed"]);
    expect(transport.calls.length).toBeGreaterThan(0);
    expect(f.store.getWorkOrder(wo.id)!.escalationReason ?? "").not.toMatch(/budget/);
  });
});
