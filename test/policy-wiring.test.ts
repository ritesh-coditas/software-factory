import { describe, expect, it } from "vitest";
import { createLlmClient } from "../src/pipeline/llm.ts";
import {
  actionFor,
  ALL_FAILURE_CLASSES,
  classifyWorkerFailure,
  INFRA_WORKER_CLASSES,
  shouldAbortWorkOrder,
  SITE_ACTIONS,
  WIRING,
  WIRING_SITES,
  type FailureClass,
  type PolicyAction,
  type WiringSite,
} from "../src/pipeline/policy.ts";
import { TransportError, type TransportErrorKind } from "../src/pipeline/types.ts";
import { z } from "zod";
import { FAKE_MODELS } from "./helpers/pipelineFixture.ts";

/**
 * M8 exit criterion: "every FailureClass maps to a wired action (table-driven test)".
 * WIRING (policy.ts) names, for every class, the code site(s) that act on it; this file checks the table against the
 * policy table, against llm.ts's behaviour and against implement.ts's worker class list.
 */

const sitesOf = (c: FailureClass): readonly WiringSite[] => WIRING[c].sites;
const classesAt = (site: WiringSite): FailureClass[] => ALL_FAILURE_CLASSES.filter((c) => sitesOf(c).includes(site));

/** Every (attempt, tried, available) combination the policy can be asked about. */
const CTXS = [1, 2, 3, 4, 5, 9].flatMap((attempt) => [1, 2, 3].flatMap((modelsAvailable) => Array.from({ length: modelsAvailable }, (_, i) => ({ attempt, modelsTried: i + 1, modelsAvailable }))));
const reachable = (c: FailureClass): Set<PolicyAction> => new Set(CTXS.map((ctx) => actionFor(c, ctx).action));

/** Documented gaps: (class, action) pairs the policy table can return but no site executes. May only shrink. */
const KNOWN_GAPS: Record<string, PolicyAction[]> = { context_overflow: ["replan"] };

describe("policy wiring table", () => {
  it("has an entry for every failure class, and only for failure classes", () => {
    expect(Object.keys(WIRING).sort()).toEqual([...ALL_FAILURE_CLASSES].sort());
  });

  it.each(ALL_FAILURE_CLASSES.map((c) => [c]))("%s: at least one known site and a note", (c) => {
    const e = WIRING[c as FailureClass];
    expect(e.sites.length).toBeGreaterThan(0);
    for (const s of e.sites) expect(WIRING_SITES, `${c} -> ${s}`).toContain(s);
    expect(new Set(e.sites).size).toBe(e.sites.length);
    expect(e.note.length).toBeGreaterThan(10);
  });

  it("every site declares the actions it can execute, from the policy vocabulary", () => {
    expect(Object.keys(SITE_ACTIONS).sort()).toEqual([...WIRING_SITES].sort());
    for (const site of WIRING_SITES) expect(SITE_ACTIONS[site].length).toBeGreaterThan(0);
  });

  it("actionFor never returns an action that the sites of that class cannot execute (documented gaps excepted)", () => {
    for (const c of ALL_FAILURE_CLASSES) {
      const can = new Set(sitesOf(c).flatMap((s) => SITE_ACTIONS[s]));
      const missing = [...reachable(c)].filter((a) => !can.has(a));
      expect(missing, `class ${c}`).toEqual(KNOWN_GAPS[c] ?? []);
    }
  });

  it("the executing sites (llm_transport / worker_infra) are never handed an action they cannot carry out", () => {
    for (const site of ["llm_transport", "worker_infra"] as const) {
      for (const c of classesAt(site)) {
        for (const a of reachable(c)) expect(SITE_ACTIONS[site], `${site} <- ${c}: ${a}`).toContain(a);
      }
    }
  });

  it("the known-gap list is exactly the classes that actually have a gap (it cannot silently grow or go stale)", () => {
    const gaps: Record<string, PolicyAction[]> = {};
    for (const c of ALL_FAILURE_CLASSES) {
      const can = new Set(sitesOf(c).flatMap((s) => SITE_ACTIONS[s]));
      const missing = [...reachable(c)].filter((a) => !can.has(a));
      if (missing.length) gaps[c] = missing;
    }
    expect(gaps).toEqual(KNOWN_GAPS);
  });

  it("classes wired to worker_infra are exactly INFRA_WORKER_CLASSES, and classifyWorkerFailure produces each of them from its failure reason", () => {
    expect(classesAt("worker_infra").sort()).toEqual([...INFRA_WORKER_CLASSES].sort());
    const reasonFor: Record<string, string> = { provider_rate_limit: "provider_rate_limit", provider_server_error: "provider_server_error", provider_network: "provider_network" };
    for (const c of INFRA_WORKER_CLASSES) {
      expect(classifyWorkerFailure({ status: "error", failure: reasonFor[c] as never, scopeViolations: [], changedFiles: [] })).toBe(c);
    }
  });

  it("classes wired to abort_check are exactly the ones shouldAbortWorkOrder reacts to", () => {
    const reacts = ALL_FAILURE_CLASSES.filter((c) => shouldAbortWorkOrder([c]) !== undefined || shouldAbortWorkOrder([c, c, c]) !== undefined);
    expect(classesAt("abort_check").sort()).toEqual(reacts.sort());
  });

  it("classes wired to no_progress are the gate/scope/no-change classes the detector compares between rounds", () => {
    expect(classesAt("no_progress").sort()).toEqual(["gate_acceptance", "gate_build", "gate_lint", "gate_test", "gate_typecheck", "no_change", "scope_violation"]);
  });
});

/**
 * llm_transport is verified against llm.ts's real behaviour (classifyTransportKind is private): a transport that always
 * throws kind K must be called exactly as often, and slept for exactly as long, as the policy says for the class we claim K maps to.
 */
describe("policy wiring: llm.ts follows actionFor for every transport error kind", () => {
  const KIND_CLASS: Record<Exclude<TransportErrorKind, "bad_response">, FailureClass> = {
    rate_limit: "provider_rate_limit",
    server: "provider_server_error",
    network: "provider_network",
    timeout: "timeout",
    auth: "provider_auth",
  };
  const A = { provider: "fake", id: "coder-a" };
  const B = { provider: "fake", id: "coder-b" };
  const schema = z.object({ answer: z.string() });

  /** What the policy table alone predicts for a chain of `models` models that all fail with `cls`. */
  function predicted(cls: FailureClass, models: number): { calls: number; sleeps: number[] } {
    let calls = 0;
    const sleeps: number[] = [];
    for (let idx = 0; idx < models; idx++) {
      for (let attempt = 1; ; attempt++) {
        calls++;
        const d = actionFor(cls, { attempt, modelsTried: idx + 1, modelsAvailable: models });
        if (d.action !== "retry") break;
        sleeps.push(d.backoffMs ?? 0);
      }
    }
    return { calls, sleeps };
  }

  it.each(Object.entries(KIND_CLASS))("%s -> %s", async (kind, cls) => {
    for (const chain of [[A], [A, B]]) {
      let calls = 0;
      const sleeps: number[] = [];
      const llm = createLlmClient({
        models: FAKE_MODELS,
        transport: async () => {
          calls++;
          throw new TransportError(kind as TransportErrorKind, `${kind} failure`);
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      const r = await llm.completeJson({ stage: "t", model: chain[0]!, fallbackModels: chain.slice(1), system: "s", user: "u", schema, schemaDescription: "{}" });
      expect(r.ok).toBe(false);
      const want = predicted(cls, chain.length);
      expect({ calls, sleeps }, `${kind} with ${chain.length} model(s)`).toEqual(want);
    }
  });

  it("the classes wired to llm_transport are exactly the classes of the transport kinds llm.ts routes through the policy", () => {
    expect(classesAt("llm_transport").sort()).toEqual(Object.values(KIND_CLASS).sort());
  });

  it("backoff for a rate limit grows (2s, 4s) and a non-retryable class sleeps never", () => {
    expect(predicted("provider_rate_limit", 1).sleeps).toEqual([2000, 4000]);
    expect(predicted("provider_auth", 2)).toEqual({ calls: 2, sleeps: [] });
  });
});
