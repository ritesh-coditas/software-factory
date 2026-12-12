import { describe, expect, it } from "vitest";
import { allowedEvents, decide, DEFAULT_LIMITS, EDGES, IllegalTransition, isTerminal, type Limits } from "../src/core/machine.ts";
import { EVENT_PAYLOADS, EVENT_TYPES, WO_STATES, WoStateSchema, type Counters, type EventType, type WoState } from "../src/schemas/index.ts";

const ZERO: Counters = { rework: 0, integrationRetries: 0, testAuthorRetries: 0, specRevisions: 0 };

/** A valid payload for every event type (checked against EVENT_PAYLOADS below so this table can't rot). */
const PAYLOAD: Record<EventType, Record<string, unknown>> = {
  started: {},
  triage_completed: { kind: "bug", size: "s", route: "single" },
  decomposition_proposed: { children: [{ title: "a", intent: "a" }, { title: "b", intent: "b" }] },
  decomposition_approved: { by: "h" },
  decomposition_rejected: { by: "h", feedback: "no" },
  spec_drafted: { specVersion: 1 },
  spec_has_open_questions: { questions: ["q?"] },
  spec_approved: { by: "h", specVersion: 1 },
  spec_rejected: { by: "h", feedback: "no" },
  tests_authored: { testFiles: ["t.test.ts"] },
  tests_invalid: { reason: "not red" },
  tests_untestable: { reason: "AC-4 needs a DOM", criteria: [{ ac: "AC-4", why: "no DOM in unit tests" }] },
  exploration_completed: { files: 3 },
  plan_validated: { taskCount: 1 },
  plan_invalid: { reason: "cycle" },
  implementation_completed: { tasks: 1 },
  implementation_failed: { taskId: "T1", reason: "gave up" },
  integration_passed: {},
  integration_failed: { failedGates: ["test"] },
  review_passed: {},
  review_rework: { findings: ["bad"] },
  review_escalated: { reason: "unsure" },
  delivered: { branch: "b", headSha: "abc" },
  merged: { by: "h" },
  merge_rejected: { by: "h", feedback: "no" },
  escalate: { reason: "stuck" },
  resume: { by: "h" },
  cancel: { by: "h" },
  amend_requested: { fromWo: "wo_r", title: "t", text: "also do x" },
  absorbed: { into: "wo_x", relation: "amend" },
};

const wo = (state: WoState, counters: Partial<Counters> = {}, resumeState: WoState | null = null) => ({ state, counters: { ...ZERO, ...counters }, resumeState });

describe("fixtures", () => {
  it("PAYLOAD covers every event type and each payload is schema-valid", () => {
    expect(Object.keys(PAYLOAD).sort()).toEqual([...EVENT_TYPES].sort());
    for (const t of EVENT_TYPES) expect(() => EVENT_PAYLOADS[t].parse(PAYLOAD[t]), t).not.toThrow();
  });
  it("EDGES has an entry for every state and only targets real states", () => {
    expect(Object.keys(EDGES).sort()).toEqual([...WO_STATES].sort());
    for (const [s, edges] of Object.entries(EDGES)) {
      for (const [ev, to] of Object.entries(edges)) {
        expect(EVENT_TYPES, `${s}.${ev}`).toContain(ev);
        expect(WoStateSchema.safeParse(to).success, `${s}.${ev}`).toBe(true);
      }
    }
  });
});

describe("transition table: every (state × event)", () => {
  for (const state of WO_STATES) {
    for (const event of EVENT_TYPES) {
      const legal = !isTerminal(state) && (event in EDGES[state] || event === "cancel" || (event === "escalate" && state !== "escalated"));
      it(`${state} + ${event} -> ${legal ? "legal" : "IllegalTransition"}`, () => {
        // `resume` needs something to resume to; give escalated a resumeState, others none (resume is only valid from escalated).
        const w = wo(state, {}, state === "escalated" ? "planning" : null);
        if (legal) {
          const d = decide(w, event, PAYLOAD[event]);
          expect(WO_STATES).toContain(d.to);
        } else {
          expect(() => decide(w, event, PAYLOAD[event])).toThrow(IllegalTransition);
        }
      });
    }
  }

  it("allowedEvents agrees with decide() for every state", () => {
    for (const state of WO_STATES) {
      const w = wo(state, {}, state === "escalated" ? "planning" : null);
      const allowed = new Set(allowedEvents(state));
      for (const event of EVENT_TYPES) {
        let ok = true;
        try {
          decide(w, event, PAYLOAD[event]);
        } catch (e) {
          if (!(e instanceof IllegalTransition)) throw e;
          ok = false;
        }
        expect(allowed.has(event), `${state}+${event}`).toBe(ok);
      }
    }
  });

  it("terminal states accept nothing, not even cancel/escalate", () => {
    for (const s of ["done", "cancelled", "split"] as const) {
      expect(allowedEvents(s)).toEqual([]);
      expect(() => decide(wo(s), "cancel", PAYLOAD.cancel)).toThrow(IllegalTransition);
      expect(() => decide(wo(s), "escalate", PAYLOAD.escalate)).toThrow(IllegalTransition);
    }
  });
});

describe("happy paths", () => {
  const step = (s: WoState, ev: EventType, payload = PAYLOAD[ev], counters: Partial<Counters> = {}) => decide(wo(s, counters), ev, payload);

  it("single bug: created → … → done", () => {
    const seq: [EventType, WoState][] = [
      ["started", "triage"],
      ["triage_completed", "spec_drafting"],
      ["spec_drafted", "awaiting_spec_approval"],
      ["spec_approved", "test_authoring"],
      ["tests_authored", "exploring"],
      ["exploration_completed", "planning"],
      ["plan_validated", "implementing"],
      ["implementation_completed", "integrating"],
      ["integration_passed", "reviewing"],
      ["review_passed", "delivering"],
      ["delivered", "awaiting_merge"],
      ["merged", "done"],
    ];
    let s: WoState = "created";
    for (const [ev, to] of seq) {
      const d = step(s, ev);
      expect(d.to, `${s} + ${ev}`).toBe(to);
      s = d.to;
    }
    expect(isTerminal(s)).toBe(true);
  });

  it("triage routes: decompose → approval gate → split (terminal for parent); rejection returns to triage", () => {
    const d = step("triage", "triage_completed", { kind: "module", size: "xl", route: "decompose" });
    expect(d.to).toBe("awaiting_decomposition_approval");
    expect(d.kind).toBe("module");
    expect(d.size).toBe("xl");
    expect(step("awaiting_decomposition_approval", "decomposition_approved").to).toBe("split");
    expect(step("awaiting_decomposition_approval", "decomposition_rejected").to).toBe("triage");
  });

  it("triage_completed records kind/size on the decision", () => {
    const d = step("triage", "triage_completed", { kind: "feature", size: "m", route: "single" });
    expect(d).toMatchObject({ to: "spec_drafting", kind: "feature", size: "m" });
  });

  it("a module can never go through the single-work-order pipeline", () => {
    const d = step("triage", "triage_completed", { kind: "module", size: "l", route: "single" });
    expect(d.to).toBe("escalated");
    expect(d.escalationReason).toMatch(/module/);
    expect(d.resumeState).toBe("triage");
  });

  it("the human gates are the only way past spec approval and merge", () => {
    // no event other than the human ones leaves these states (besides escalate/cancel and a follow-up amendment, which
    // goes BACK to spec drafting and so never skips a gate)
    expect(Object.keys(EDGES.awaiting_spec_approval).sort()).toEqual(["amend_requested", "spec_approved", "spec_rejected"]);
    expect(Object.keys(EDGES.awaiting_merge).sort()).toEqual(["amend_requested", "merge_rejected", "merged"]);
    expect(EDGES.awaiting_spec_approval.amend_requested).toBe("spec_drafting");
    expect(EDGES.awaiting_merge.amend_requested).toBe("spec_drafting");
  });
});

describe("follow-up amendments", () => {
  const MID = ["spec_drafting", "awaiting_spec_approval", "test_authoring", "exploring", "planning", "implementing", "integrating", "reviewing", "delivering", "awaiting_merge", "escalated"] as const;
  it("amend_requested sends every in-flight state back to spec drafting (spec + gate again, committed work kept)", () => {
    for (const s of MID) {
      const d = decide(wo(s, { specRevisions: 3, testAuthorRetries: 2, rework: 1 }, s === "escalated" ? "implementing" : null), "amend_requested", PAYLOAD.amend_requested);
      expect(d.to, s).toBe("spec_drafting");
      expect(d.counters.specRevisions).toBe(0);
      expect(d.counters.testAuthorRetries).toBe(0);
      expect(d.counters.rework).toBe(1);
      expect(d.resumeState).toBeNull();
    }
  });
  it("before spec drafting an amendment does not move the work order (the spec stage picks it up)", () => {
    expect(decide(wo("created"), "amend_requested", PAYLOAD.amend_requested).to).toBe("created");
    expect(decide(wo("triage"), "amend_requested", PAYLOAD.amend_requested).to).toBe("triage");
    expect(decide(wo("awaiting_decomposition_approval"), "amend_requested", PAYLOAD.amend_requested).to).toBe("triage");
  });
  it("terminal states cannot be amended; absorbed is terminal and reachable only from triage", () => {
    for (const s of ["done", "cancelled", "split", "absorbed"] as const) expect(() => decide(wo(s), "amend_requested", PAYLOAD.amend_requested)).toThrow(IllegalTransition);
    expect(isTerminal("absorbed")).toBe(true);
    expect(decide(wo("triage"), "absorbed", PAYLOAD.absorbed).to).toBe("absorbed");
    expect(() => decide(wo("implementing"), "absorbed", PAYLOAD.absorbed)).toThrow(IllegalTransition);
  });
});

describe("budgets → escalate", () => {
  const L: Limits = { maxRework: 2, maxIntegrationRetries: 2, maxTestAuthorRetries: 2, maxSpecRevisions: 2 };

  const cases: { name: string; state: WoState; event: EventType; counter: keyof Counters; limit: keyof Limits; loopsTo: WoState; reasonRe: RegExp }[] = [
    { name: "spec rejections", state: "awaiting_spec_approval", event: "spec_rejected", counter: "specRevisions", limit: "maxSpecRevisions", loopsTo: "spec_drafting", reasonRe: /spec sent back 3 times since the last approval/ },
    { name: "untestable criteria go back to the spec", state: "test_authoring", event: "tests_untestable", counter: "specRevisions", limit: "maxSpecRevisions", loopsTo: "spec_drafting", reasonRe: /spec sent back 3 times since the last approval/ },
    { name: "invalid acceptance tests", state: "test_authoring", event: "tests_invalid", counter: "testAuthorRetries", limit: "maxTestAuthorRetries", loopsTo: "test_authoring", reasonRe: /acceptance tests invalid after 3 attempts: not red/ },
    { name: "invalid plans (share integration budget)", state: "planning", event: "plan_invalid", counter: "integrationRetries", limit: "maxIntegrationRetries", loopsTo: "planning", reasonRe: /plan invalid repeatedly: cycle/ },
    { name: "integration failures", state: "integrating", event: "integration_failed", counter: "integrationRetries", limit: "maxIntegrationRetries", loopsTo: "implementing", reasonRe: /integration failed 3 times \(test\)/ },
    { name: "review rework", state: "reviewing", event: "review_rework", counter: "rework", limit: "maxRework", loopsTo: "implementing", reasonRe: /rework budget exhausted \(2 loops\)/ },
    { name: "merge rejections (share rework budget)", state: "awaiting_merge", event: "merge_rejected", counter: "rework", limit: "maxRework", loopsTo: "implementing", reasonRe: /rework budget exhausted/ },
  ];

  for (const c of cases) {
    describe(c.name, () => {
      it("loops while within budget, incrementing the counter", () => {
        for (let used = 0; used < L[c.limit]; used++) {
          const d = decide(wo(c.state, { [c.counter]: used }), c.event, PAYLOAD[c.event], L);
          expect(d.to).toBe(c.loopsTo);
          expect(d.counters[c.counter]).toBe(used + 1);
          expect(d.escalationReason).toBeUndefined();
        }
      });
      it("escalates when the budget is exceeded, remembering where to resume", () => {
        const d = decide(wo(c.state, { [c.counter]: L[c.limit] }), c.event, PAYLOAD[c.event], L);
        expect(d.to).toBe("escalated");
        expect(d.escalationReason).toMatch(c.reasonRe);
        expect(d.resumeState).toBe(c.state);
        expect(d.counters[c.counter]).toBe(L[c.limit] + 1);
      });
      it("uses DEFAULT_LIMITS when none are given", () => {
        const at = DEFAULT_LIMITS[c.limit];
        expect(decide(wo(c.state, { [c.counter]: at - 1 }), c.event, PAYLOAD[c.event]).to).toBe(c.loopsTo);
        expect(decide(wo(c.state, { [c.counter]: at }), c.event, PAYLOAD[c.event]).to).toBe("escalated");
      });
    });
  }

  it("a limit of 0 escalates on the first failure", () => {
    const d = decide(wo("integrating"), "integration_failed", PAYLOAD.integration_failed, { ...L, maxIntegrationRetries: 0 });
    expect(d.to).toBe("escalated");
  });

  it("budgets are independent: other counters are untouched", () => {
    const d = decide(wo("reviewing", { integrationRetries: 2, specRevisions: 1 }), "review_rework", PAYLOAD.review_rework, L);
    expect(d.counters).toEqual({ rework: 1, integrationRetries: 2, testAuthorRetries: 0, specRevisions: 1 });
  });

  it("decide() never mutates its input", () => {
    const w = wo("reviewing", { rework: 1 });
    const before = JSON.stringify(w);
    decide(w, "review_rework", PAYLOAD.review_rework, L);
    decide(w, "review_rework", PAYLOAD.review_rework, { ...L, maxRework: 0 });
    expect(JSON.stringify(w)).toBe(before);
  });
});

describe("forced escalations", () => {
  it("spec_has_open_questions escalates with the questions in the reason", () => {
    const d = decide(wo("spec_drafting"), "spec_has_open_questions", { questions: ["which db?", "who owns it?"] });
    expect(d).toMatchObject({ to: "escalated", resumeState: "spec_drafting" });
    expect(d.escalationReason).toContain("which db?");
    expect(d.escalationReason).toContain("who owns it?");
  });
  it("implementation_failed escalates naming the task", () => {
    const d = decide(wo("implementing"), "implementation_failed", { taskId: "T3", reason: "all candidates red" });
    expect(d).toMatchObject({ to: "escalated", resumeState: "implementing" });
    expect(d.escalationReason).toMatch(/T3.*all candidates red/);
  });
  it("review_escalated escalates with the reviewer's reason", () => {
    const d = decide(wo("reviewing"), "review_escalated", { reason: "security smell" });
    expect(d).toMatchObject({ to: "escalated", resumeState: "reviewing", escalationReason: "security smell" });
  });
  it("manual escalate works from every non-terminal, non-escalated state and records the origin", () => {
    for (const s of WO_STATES) {
      if (isTerminal(s) || s === "escalated") continue;
      const d = decide(wo(s, { rework: 2 }), "escalate", { reason: "help" });
      expect(d).toMatchObject({ to: "escalated", escalationReason: "help", resumeState: s });
      expect(d.counters.rework).toBe(2); // counters are preserved until a human resumes
    }
  });
  it("escalate with no reason still records something", () => {
    expect(decide(wo("planning"), "escalate", {}).escalationReason).toBe("unspecified");
  });
  it("cannot escalate an already-escalated work order (would lose the resume point)", () => {
    expect(() => decide(wo("escalated", {}, "planning"), "escalate", { reason: "x" })).toThrow(IllegalTransition);
  });
});

describe("cancel", () => {
  it("is legal from every non-terminal state including escalated, and keeps counters", () => {
    for (const s of WO_STATES) {
      if (isTerminal(s)) continue;
      const d = decide(wo(s, { rework: 1 }, s === "escalated" ? "planning" : null), "cancel", { by: "h" });
      expect(d.to).toBe("cancelled");
      expect(d.counters.rework).toBe(1);
    }
  });
});

describe("resume", () => {
  const exhausted: Counters = { rework: 4, integrationRetries: 4, testAuthorRetries: 4, specRevisions: 4 };

  it("returns to the state it escalated from and resets ALL counters", () => {
    const d = decide(wo("escalated", exhausted, "implementing"), "resume", { by: "h" });
    expect(d.to).toBe("implementing");
    expect(d.counters).toEqual(ZERO);
    expect(d.resumeState).toBeNull();
  });

  it("a fresh budget is real: after resume the same loop is allowed again instead of re-escalating", () => {
    let w = wo("reviewing", { rework: DEFAULT_LIMITS.maxRework });
    const esc = decide(w, "review_rework", PAYLOAD.review_rework);
    expect(esc.to).toBe("escalated");
    w = { state: esc.to, counters: esc.counters, resumeState: esc.resumeState ?? null };
    const resumed = decide(w, "resume", { by: "h" });
    expect(resumed.to).toBe("reviewing");
    expect(decide({ state: resumed.to, counters: resumed.counters, resumeState: null }, "review_rework", PAYLOAD.review_rework).to).toBe("implementing");
  });

  it("a human may override the target state", () => {
    const d = decide(wo("escalated", exhausted, "implementing"), "resume", { by: "h", to: "planning" });
    expect(d.to).toBe("planning");
    expect(d.counters).toEqual(ZERO);
  });

  it("override works even when there is no recorded resume state", () => {
    expect(decide(wo("escalated"), "resume", { by: "h", to: "spec_drafting" }).to).toBe("spec_drafting");
  });

  it("refuses with no resume state and no override", () => {
    expect(() => decide(wo("escalated"), "resume", { by: "h" })).toThrow(IllegalTransition);
  });

  it("refuses to resume into escalated or a terminal state", () => {
    for (const to of ["escalated", "done", "cancelled", "split"] as const) {
      expect(() => decide(wo("escalated", {}, "planning"), "resume", { by: "h", to }), to).toThrow(IllegalTransition);
    }
  });

  it("resume is only valid from escalated", () => {
    for (const s of WO_STATES) {
      if (s === "escalated") continue;
      expect(() => decide(wo(s, {}, "planning"), "resume", { by: "h" }), s).toThrow(IllegalTransition);
    }
  });

  it("every state that can escalate can also be resumed into", () => {
    for (const s of WO_STATES) {
      if (isTerminal(s) || s === "escalated") continue;
      const esc = decide(wo(s), "escalate", { reason: "x" });
      const back = decide({ state: esc.to, counters: esc.counters, resumeState: esc.resumeState ?? null }, "resume", { by: "h" });
      expect(back.to).toBe(s);
    }
  });
});
