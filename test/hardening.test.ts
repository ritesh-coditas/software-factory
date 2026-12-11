import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildEscalationReport } from "../src/pipeline/escalation.ts";
import { buildContextPack } from "../src/pipeline/context.ts";
import { createLlmClient } from "../src/pipeline/llm.ts";
import { harvestLearnings, loadLearnings, pruneLearnings, recordLearning, learningsPath, type Learning } from "../src/pipeline/memory.ts";
import {
  ALL_FAILURE_CLASSES,
  actionFor,
  classifyGates,
  classifyJsonError,
  classifyText,
  classifyWorkerFailure,
  shouldAbortWorkOrder,
  type FailureClass,
} from "../src/pipeline/policy.ts";
import { canaryCompare, loadRecordings, recordingLlm, renderCanaryReport, replayLlm } from "../src/pipeline/replay.ts";
import type { LlmClient, JsonCallOptions } from "../src/pipeline/types.ts";
import { RepoConfigSchema, type EventRecord, type GateResult } from "../src/schemas/index.ts";
import { FAKE_MODELS, INTENT_TEXT, makeClientRepo, makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport } from "./helpers/scriptedTransport.ts";

const FAKE_KEY = "sk-" + "Zq9Xv8Lm3Nb7Kc2Jd5Hf1Gs4"; // built at runtime: not a real secret
let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-hard-"));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
let counter = 0;
const freshDir = (): string => {
  const d = path.join(tmp, `d${++counter}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const learn = (text: string, over: Partial<Learning> = {}): Learning => ({ kind: "pitfall", text, source: { woId: "WO-1" }, ...over });

/* ------------------------------------------------------------------ */
/* memory                                                              */
/* ------------------------------------------------------------------ */

describe("memory: recordLearning / loadLearnings", () => {
  it("records, renders one-line [kind] strings, and returns false for a duplicate (normalised)", () => {
    const d = freshDir();
    expect(recordLearning(d, "client", learn("Always run  the linter\nbefore commit."))).toBe(true);
    expect(recordLearning(d, "client", learn("always run the LINTER before commit"))).toBe(false);
    const out = loadLearnings(d, "client");
    expect(out).toEqual(["[pitfall] Always run the linter before commit."]);
    expect(out[0]).not.toContain("\n");
    expect(fs.existsSync(learningsPath(d, "client"))).toBe(true);
    expect(learningsPath(d, "client").replace(/\\/g, "/")).toMatch(/repos\/client\/learnings\.jsonl$/);
  });

  it("redacts secrets and clips to 300 chars", () => {
    const d = freshDir();
    expect(recordLearning(d, "client", learn(`the key ${FAKE_KEY} leaked into a log. ${"x".repeat(500)}`))).toBe(true);
    const raw = fs.readFileSync(learningsPath(d, "client"), "utf8");
    expect(raw).not.toContain(FAKE_KEY);
    const [line] = loadLearnings(d, "client");
    expect(line!).toContain("***");
    expect(line!.length).toBeLessThanOrEqual("[pitfall] ".length + 300);
    const rec = JSON.parse(raw.trim().split("\n")[0]!);
    expect(rec.text.length).toBeLessThanOrEqual(300);
  });

  it("keeps only the 200 newest on append", () => {
    const d = freshDir();
    for (let i = 0; i < 215; i++) recordLearning(d, "client", learn(`unique learning number ${i} about topic${i}`));
    const lines = fs.readFileSync(learningsPath(d, "client"), "utf8").trim().split("\n");
    expect(lines.length).toBe(200);
    const all = loadLearnings(d, "client", { limit: 500 });
    expect(all.length).toBe(200);
    expect(all.some((l) => l.includes("number 214 "))).toBe(true);
    expect(all.some((l) => l.includes("number 0 "))).toBe(false);
    expect(all.some((l) => l.includes("number 14 "))).toBe(false);
    expect(all.some((l) => l.includes("number 15 "))).toBe(true);
  });

  it("writes atomically: no temp file is left behind", () => {
    const d = freshDir();
    recordLearning(d, "client", learn("one"));
    recordLearning(d, "client", learn("two things"));
    const files = fs.readdirSync(path.dirname(learningsPath(d, "client")));
    expect(files).toEqual(["learnings.jsonl"]);
  });

  it("never throws: bad repoId, empty text, unwritable location -> false", () => {
    const d = freshDir();
    expect(recordLearning(d, "../evil", learn("x y z"))).toBe(false);
    expect(recordLearning(d, "client", learn("   "))).toBe(false);
    expect(recordLearning(d, "client", learn("ok"))).toBe(true);
    const blocker = path.join(d, "file");
    fs.writeFileSync(blocker, "x");
    expect(recordLearning(blocker, "client", learn("cannot write here"))).toBe(false);
    expect(loadLearnings(blocker, "client")).toEqual([]);
    expect(loadLearnings(d, "nonexistent")).toEqual([]);
  });

  it("tolerates corrupt / invalid lines", () => {
    const d = freshDir();
    recordLearning(d, "client", learn("good one"));
    fs.appendFileSync(learningsPath(d, "client"), "{not json\n{\"kind\":\"nope\",\"text\":\"x\"}\n\n[1,2]\n");
    expect(loadLearnings(d, "client")).toEqual(["[pitfall] good one"]);
    // a later append still works and drops the garbage
    expect(recordLearning(d, "client", learn("another good one"))).toBe(true);
    expect(loadLearnings(d, "client").length).toBe(2);
  });

  it("ranks by term overlap with the query, then recency; filters kinds; honours limit", () => {
    const d = freshDir();
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    const at = (i: number) => new Date(t0 + i * 86_400_000).toISOString();
    recordLearning(d, "client", learn("slugify must strip punctuation before collapsing dashes", { at: at(1), kind: "convention" }));
    recordLearning(d, "client", learn("tests live under test/ and use node:test", { at: at(2), kind: "test_hint" }));
    recordLearning(d, "client", learn("clamp helper has inclusive bounds", { at: at(3) }));
    recordLearning(d, "client", learn("unrelated old thing", { at: at(0) }));
    recordLearning(d, "client", learn("unrelated newest thing", { at: at(10) }));

    const q = loadLearnings(d, "client", { query: "fix slugify punctuation", limit: 2 });
    expect(q.length).toBe(2);
    expect(q[0]).toContain("slugify must strip punctuation");
    // second slot: no term overlap anywhere else -> most recent
    expect(q[1]).toContain("newest");

    const noQuery = loadLearnings(d, "client");
    expect(noQuery[0]).toContain("newest"); // pure recency
    expect(noQuery[noQuery.length - 1]).toContain("old thing");

    expect(loadLearnings(d, "client", { kinds: ["test_hint"] })).toEqual(["[test_hint] tests live under test/ and use node:test"]);
    expect(loadLearnings(d, "client", { limit: 0 })).toEqual([]);
  });
});

describe("memory: pruneLearnings", () => {
  it("drops entries older than maxAgeDays and reports the count", () => {
    const d = freshDir();
    const now = new Date("2026-06-30T00:00:00Z");
    recordLearning(d, "client", learn("ancient lesson", { at: "2026-01-01T00:00:00Z" }));
    recordLearning(d, "client", learn("recent lesson", { at: "2026-06-25T00:00:00Z" }));
    expect(pruneLearnings(d, "client", 30, now)).toBe(1);
    expect(loadLearnings(d, "client")).toEqual(["[pitfall] recent lesson"]);
    expect(pruneLearnings(d, "client", 30, now)).toBe(0);
    expect(pruneLearnings(d, "nonexistent", 30, now)).toBe(0);
    expect(fs.readdirSync(path.dirname(learningsPath(d, "client")))).toEqual(["learnings.jsonl"]);
  });
});

function ev(seq: number, type: string, payload: Record<string, unknown>, woId = "WO-9"): EventRecord {
  return { id: seq, woId, seq, type, fromState: null, toState: null, actor: "system", payload, at: "2026-01-01T00:00:00.000Z" };
}

describe("memory: harvestLearnings (pure)", () => {
  it("derives learnings from events and the review artifact", () => {
    const events = [
      ev(1, "tests_invalid", { reason: "tests passed on the base: not red" }),
      ev(2, "plan_invalid", { reason: "task T2 whitelist is the whole repo" }),
      ev(3, "integration_failed", { failedGates: ["build", "acceptance"] }),
      ev(4, "implementation_failed", { taskId: "T1", reason: "no candidate passed the required gates" }),
      ev(5, "escalate", { reason: `rebase onto main conflicts in src/slug.js ${FAKE_KEY}` }),
      ev(6, "review_escalated", { reason: "review security verdict human: eval used" }),
      ev(7, "started", {}),
    ];
    const review = {
      verdict: "rework" as const,
      findings: [
        { severity: "blocker" as const, file: "src/slug.js", message: "[criteria] AC-2 not met" },
        { severity: "major" as const, message: "[security] uses eval" },
        { severity: "minor" as const, message: "[convention] naming nit" },
      ],
      route: { taskIds: ["T1"] },
    };
    const out = harvestLearnings(events, { review });
    const byKind = (k: string) => out.filter((l) => l.kind === k).map((l) => l.text);
    expect(byKind("test_hint").some((t) => t.includes("not red"))).toBe(true);
    expect(byKind("test_hint").some((t) => t.includes("whole repo"))).toBe(true);
    expect(byKind("failure").some((t) => t.includes("build") && t.includes("acceptance"))).toBe(true);
    expect(byKind("failure").some((t) => t.includes("no candidate passed"))).toBe(true);
    expect(byKind("failure").some((t) => t.includes("rebase onto main"))).toBe(true);
    expect(byKind("failure").some((t) => t.includes("eval used"))).toBe(true);
    expect(byKind("review_finding")).toEqual(["src/slug.js: [criteria] AC-2 not met", "[security] uses eval"]); // minor skipped
    expect(out.every((l) => l.source.woId === "WO-9")).toBe(true);
    expect(JSON.stringify(out)).not.toContain(FAKE_KEY);
    expect(out.find((l) => l.text.includes("rebase onto"))!.source.event).toBe("escalate");
  });

  it("is empty for a clean run, deduplicates, and works with no review", () => {
    expect(harvestLearnings([ev(1, "started", {}), ev(2, "review_passed", {})], {})).toEqual([]);
    const dup = harvestLearnings([ev(1, "tests_invalid", { reason: "same" }), ev(2, "tests_invalid", { reason: "Same" })], {});
    expect(dup.length).toBe(1);
    expect(harvestLearnings([], { review: { verdict: "pass", findings: [], route: { taskIds: [] } } })).toEqual([]);
  });

  it("falls back to per-check findings when the aggregate has none, and review_rework strings when there is no artifact", () => {
    const out = harvestLearnings([ev(1, "review_rework", { findings: ["[criteria] AC-1 missing"], taskIds: [] })], {});
    expect(out.map((l) => l.kind)).toEqual(["review_finding"]);
    const viaChecks = harvestLearnings([], {
      review: { verdict: "rework", findings: [], route: { taskIds: [] }, checks: [{ check: "security", findings: [{ severity: "blocker", message: "hardcoded token" }] }] },
      woId: "WO-5",
    });
    expect(viaChecks).toEqual([{ kind: "review_finding", text: "[security] hardcoded token", source: { woId: "WO-5", event: "review" } }]);
  });

  it("harvest output feeds recordLearning round trip", () => {
    const d = freshDir();
    for (const l of harvestLearnings([ev(1, "integration_failed", { failedGates: ["test"] })], {})) expect(recordLearning(d, "client", l)).toBe(true);
    expect(loadLearnings(d, "client")[0]).toMatch(/^\[failure\] .*test/);
  });
});

/* ------------------------------------------------------------------ */
/* context pack learnings                                              */
/* ------------------------------------------------------------------ */

describe("context pack: learnings section", () => {
  let client: string;
  const repo = RepoConfigSchema.parse({
    repoId: "client",
    name: "client",
    sourcePath: "/nowhere",
    defaultBranch: "main",
    headSha: "0".repeat(40),
    stack: "node (npm)",
    commands: { test: { cmd: "npm test", baseline: "pass" } },
    map: { fileCount: 5, byExtension: {}, topDirs: ["src"], testDirs: ["test"], sourceRoots: ["src"] },
    warnings: [],
    onboardedAt: "2026-01-01T00:00:00.000Z",
  });
  beforeAll(() => {
    client = makeClientRepo(tmp, "ctxclient");
  });
  const pack = (over: Record<string, unknown> = {}) => buildContextPack({ repo, source: { kind: "dir", dir: client }, query: "slugify punctuation", ...over });

  it("is absent when there are no learnings", () => {
    expect(pack().text).not.toContain("Learnings from earlier work");
    expect(pack({ learnings: [] }).text).not.toContain("Learnings from earlier work");
    expect(pack({ learnings: [] }).sections.map((s) => s.name)).not.toContain("Learnings");
  });

  it("renders after Conventions and before the repo map", () => {
    const p = pack({ learnings: ["[pitfall] strip punctuation first", "[convention] 2-space indent"] });
    const i = p.text.indexOf("## Conventions");
    const j = p.text.indexOf("## Learnings from earlier work on this repo");
    const k = p.text.indexOf("## Repo map");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(i);
    expect(k).toBeGreaterThan(j);
    expect(p.text).toContain("- [pitfall] strip punctuation first");
    expect(p.sections.map((s) => s.name).slice(0, 3)).toEqual(["Conventions", "Learnings", "Repo map"]);
  });

  it("respects the hard size cap and redacts secret-looking lines", () => {
    const many = Array.from({ length: 200 }, (_, i) => `[failure] learning ${i} ${"y".repeat(250)}`);
    const p = pack({ learnings: many, maxChars: 3000 });
    expect(p.text.length).toBeLessThanOrEqual(3000);
    const sec = p.sections.find((s) => s.name === "Learnings")!;
    expect(sec.chars).toBeLessThanOrEqual(Math.floor(3000 * 0.15));
    const leaky = pack({ learnings: [`[pitfall] token = "${FAKE_KEY}${FAKE_KEY}"`] });
    expect(leaky.text).not.toContain(FAKE_KEY);
  });
});

/* ------------------------------------------------------------------ */
/* policy                                                              */
/* ------------------------------------------------------------------ */

const gate = (name: string, status: GateResult["status"], over: Partial<GateResult> = {}): GateResult => ({ name, status, required: true, durationMs: 1, ...over });
const base = (over: Partial<Parameters<typeof classifyWorkerFailure>[0]> = {}) => ({ status: "submitted" as const, failure: "none" as const, scopeViolations: [], changedFiles: ["a.js"], ...over });

describe("policy: classification", () => {
  it("maps every worker FailureReason", () => {
    const cases: Array<[Parameters<typeof classifyWorkerFailure>[0]["failure"], FailureClass]> = [
      ["contract_no_submit", "contract_no_submit"],
      ["budget_turns", "budget"],
      ["budget_tokens", "budget"],
      ["timeout", "timeout"],
      ["stalled_repeat", "stalled"],
      ["stalled_no_tools", "stalled"],
      ["provider_auth", "provider_auth"],
      ["provider_rate_limit", "provider_rate_limit"],
      ["provider_server_error", "provider_server_error"],
      ["provider_network", "provider_network"],
      ["model_not_found", "model_not_found"],
      ["context_overflow", "context_overflow"],
      ["empty_output", "empty_output"],
      ["unknown", "unknown"],
    ];
    for (const [failure, cls] of cases) expect(classifyWorkerFailure(base({ status: "error", failure }))).toBe(cls);
  });

  it("falls back to status, then scope violations, then no change", () => {
    expect(classifyWorkerFailure(base({ status: "no_submit" }))).toBe("contract_no_submit");
    expect(classifyWorkerFailure(base({ status: "budget_exceeded" }))).toBe("budget");
    expect(classifyWorkerFailure(base({ status: "timeout" }))).toBe("timeout");
    expect(classifyWorkerFailure(base({ status: "stalled" }))).toBe("stalled");
    expect(classifyWorkerFailure(base({ status: "error" }))).toBe("unknown");
    expect(classifyWorkerFailure(base({ scopeViolations: ["x.js"] }))).toBe("scope_violation");
    expect(classifyWorkerFailure(base({ changedFiles: [] }))).toBe("no_change");
    // a specific provider failure beats a scope violation
    expect(classifyWorkerFailure(base({ status: "error", failure: "provider_rate_limit", scopeViolations: ["x"] }))).toBe("provider_rate_limit");
  });

  it("classifyGates uses real GateResult shapes: blocking only, deduped, ordered", () => {
    const gates = [
      gate("build", "pass"),
      gate("typecheck", "fail", { exitCode: 2, outputTail: "TS2322" }),
      gate("lint", "fail", { baselineBroken: true }), // pre-existing: not blamed
      gate("test", "error", { detail: "timed out" }),
      gate("acceptance", "fail", { required: false }), // optional: not blocking
      gate("scope", "fail", { detail: "wrote outside whitelist" }),
      gate("diff_size", "fail"),
      gate("head_advanced", "fail"),
      gate("worker", "fail", { detail: "worker blew up" }),
    ];
    expect(classifyGates(gates)).toEqual(["gate_typecheck", "gate_test", "scope_violation", "no_change", "unknown"]);
    expect(classifyGates([gate("acceptance", "fail"), gate("build", "fail"), gate("lint", "fail")])).toEqual(["gate_acceptance", "gate_build", "gate_lint"]);
    expect(classifyGates([gate("build", "pass"), gate("test", "skipped")])).toEqual([]);
    expect(classifyGates([gate("custom-unit-tests", "fail")])).toEqual(["gate_test"]);
    expect(classifyGates([])).toEqual([]);
  });

  it("classifyJsonError and classifyText", () => {
    expect(classifyJsonError("invalid_json")).toBe("invalid_json");
    expect(classifyJsonError("schema")).toBe("invalid_json");
    expect(classifyJsonError("auth")).toBe("provider_auth");
    expect(classifyJsonError("rate_limit")).toBe("provider_rate_limit");
    expect(classifyJsonError("timeout")).toBe("timeout");
    expect(classifyJsonError("transport")).toBe("provider_network");
    expect(classifyJsonError("unknown_model")).toBe("model_not_found");
    expect(classifyText("rebase onto latest main conflicts in src/a.js")).toBe("merge_conflict");
    expect(classifyText("HTTP 429 too many requests")).toBe("provider_rate_limit");
    expect(classifyText("401 unauthorized")).toBe("provider_auth");
    expect(classifyText("something odd")).toBe("unknown");
    expect(classifyText(undefined)).toBe("unknown");
  });
});

describe("policy: actionFor", () => {
  const ACTIONS = ["retry", "retry_with_feedback", "switch_model", "replan", "escalate"];
  const ctxs = [
    { attempt: 1, modelsTried: 1, modelsAvailable: 1 },
    { attempt: 1, modelsTried: 1, modelsAvailable: 3 },
    { attempt: 2, modelsTried: 1, modelsAvailable: 3 },
    { attempt: 3, modelsTried: 2, modelsAvailable: 3 },
    { attempt: 5, modelsTried: 3, modelsAvailable: 3 },
    { attempt: 9, modelsTried: 1, modelsAvailable: 3 },
  ];

  it("covers all 21 failure classes", () => {
    expect(ALL_FAILURE_CLASSES.length).toBe(21);
    expect(new Set(ALL_FAILURE_CLASSES).size).toBe(21);
  });

  it("every class x several contexts yields a valid, explained action; backoff only on retry", () => {
    for (const cls of ALL_FAILURE_CLASSES) {
      for (const ctx of ctxs) {
        const a = actionFor(cls, ctx);
        expect(ACTIONS, `${cls} ${JSON.stringify(ctx)}`).toContain(a.action);
        expect(a.reason.length).toBeGreaterThan(5);
        if (a.backoffMs !== undefined) {
          expect(a.action).toBe("retry");
          expect(a.backoffMs).toBeGreaterThan(0);
          expect(a.backoffMs).toBeLessThanOrEqual(60_000);
        }
        if (a.action === "switch_model") expect(ctx.modelsTried).toBeLessThan(ctx.modelsAvailable);
      }
    }
  });

  it("always terminates: with no models to switch to, every class escalates within 8 attempts and never goes back", () => {
    for (const cls of ALL_FAILURE_CLASSES) {
      const seq = Array.from({ length: 12 }, (_, i) => actionFor(cls, { attempt: i + 1, modelsTried: 1, modelsAvailable: 1 }).action);
      const firstEsc = seq.indexOf("escalate");
      expect(firstEsc, cls).toBeGreaterThanOrEqual(0);
      expect(firstEsc, cls).toBeLessThan(8);
      expect(seq.slice(firstEsc).every((a) => a === "escalate"), cls).toBe(true);
    }
  });

  it("config problems escalate immediately", () => {
    for (const cls of ["provider_auth", "model_not_found"] as const) for (const ctx of ctxs) expect(actionFor(cls, ctx).action).toBe("escalate");
    expect(actionFor("provider_auth", ctxs[1]!).reason).toMatch(/config|credential|key/i);
  });

  it("rate limit: retry with growing backoff, then switch model, else escalate", () => {
    const a1 = actionFor("provider_rate_limit", { attempt: 1, modelsTried: 1, modelsAvailable: 2 });
    const a2 = actionFor("provider_rate_limit", { attempt: 2, modelsTried: 1, modelsAvailable: 2 });
    expect(a1.action).toBe("retry");
    expect(a2.action).toBe("retry");
    expect(a2.backoffMs!).toBeGreaterThan(a1.backoffMs!);
    expect(actionFor("provider_rate_limit", { attempt: 3, modelsTried: 1, modelsAvailable: 2 }).action).toBe("switch_model");
    expect(actionFor("provider_rate_limit", { attempt: 3, modelsTried: 2, modelsAvailable: 2 }).action).toBe("escalate");
  });

  it("transient provider errors retry first; huge attempt numbers keep backoff capped", () => {
    for (const cls of ["provider_server_error", "provider_network"] as const) {
      expect(actionFor(cls, { attempt: 1, modelsTried: 1, modelsAvailable: 2 }).action).toBe("retry");
      expect(actionFor(cls, { attempt: 4, modelsTried: 1, modelsAvailable: 2 }).action).toBe("switch_model");
    }
    expect(actionFor("provider_rate_limit", { attempt: 1, modelsTried: 1, modelsAvailable: 1 }).backoffMs).toBeLessThanOrEqual(60_000);
  });

  it("context overflow replans (smaller task)", () => {
    expect(actionFor("context_overflow", { attempt: 1, modelsTried: 1, modelsAvailable: 3 }).action).toBe("replan");
  });

  it("budget / stalled / no_submit switch model, then escalate", () => {
    for (const cls of ["budget", "stalled", "contract_no_submit"] as const) {
      expect(actionFor(cls, { attempt: 1, modelsTried: 1, modelsAvailable: 3 }).action).toBe("switch_model");
      expect(actionFor(cls, { attempt: 1, modelsTried: 3, modelsAvailable: 3 }).action).toBe("escalate");
    }
  });

  it("gate failures and scope violations retry with feedback", () => {
    for (const cls of ["gate_build", "gate_typecheck", "gate_lint", "gate_test", "gate_acceptance", "scope_violation"] as const) {
      expect(actionFor(cls, { attempt: 1, modelsTried: 1, modelsAvailable: 2 }).action).toBe("retry_with_feedback");
      expect(actionFor(cls, { attempt: 2, modelsTried: 1, modelsAvailable: 2 }).action).toBe("retry_with_feedback");
    }
    expect(actionFor("invalid_json", { attempt: 1, modelsTried: 1, modelsAvailable: 2 }).action).toBe("retry_with_feedback");
  });

  it("merge conflicts always escalate; unknown is retried once then handled", () => {
    for (const ctx of ctxs) expect(actionFor("merge_conflict", ctx).action).toBe("escalate");
    expect(actionFor("unknown", { attempt: 1, modelsTried: 1, modelsAvailable: 2 }).action).toBe("retry");
    expect(actionFor("unknown", { attempt: 2, modelsTried: 1, modelsAvailable: 2 }).action).toBe("switch_model");
  });

  it("tolerates nonsense contexts", () => {
    const a = actionFor("gate_test", { attempt: 0, modelsTried: -1, modelsAvailable: Number.NaN });
    expect(ACTIONS).toContain(a.action);
    expect(ACTIONS).toContain(actionFor("nope" as FailureClass, { attempt: 1, modelsTried: 1, modelsAvailable: 1 }).action);
  });
});

describe("policy: shouldAbortWorkOrder", () => {
  it("aborts when every candidate failed for a config reason", () => {
    expect(shouldAbortWorkOrder(["provider_auth", "provider_auth"])).toMatch(/auth|credential|key/i);
    expect(shouldAbortWorkOrder(["model_not_found", "provider_auth"])).toBeTruthy();
  });
  it("aborts when the provider is down for all candidates (>=3 transient)", () => {
    expect(shouldAbortWorkOrder(["provider_network", "provider_server_error", "provider_rate_limit"])).toMatch(/provider/i);
  });
  it("does not abort on mixed, gate, empty or tiny transient sets", () => {
    expect(shouldAbortWorkOrder([])).toBeUndefined();
    expect(shouldAbortWorkOrder(["provider_auth", "gate_test"])).toBeUndefined();
    expect(shouldAbortWorkOrder(["gate_build", "gate_lint"])).toBeUndefined();
    expect(shouldAbortWorkOrder(["provider_network"])).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* replay + canary                                                     */
/* ------------------------------------------------------------------ */

const AnswerSchema = z.object({ answer: z.string() });
const call = (llm: LlmClient, stage: string, user: string, system = `ROLE: ${stage}\nbe terse`): Promise<unknown> =>
  llm.completeJson({ stage, model: { provider: "fake", id: "coder-a" }, system, user, schema: AnswerSchema, schemaDescription: '{"answer":"<string>"}' } as JsonCallOptions<{ answer: string }>);

const clientFor = (replies: Array<string | object>, role = "spec") =>
  createLlmClient({ models: FAKE_MODELS, transport: scriptedTransport([{ role, replies }]), defaults: { maxRepairs: 1, timeoutMs: 5000 } });

describe("recordingLlm", () => {
  it("is transparent: same result object, and writes one redacted JSONL record per call", async () => {
    const dir = path.join(freshDir(), "rec");
    const inner = clientFor([{ answer: "hello" }, { answer: `leaked ${FAKE_KEY}` }]);
    const plain = clientFor([{ answer: "hello" }, { answer: `leaked ${FAKE_KEY}` }]);
    const rec = recordingLlm(inner, dir);
    const r1 = await call(rec, "spec", "first question");
    const p1 = await call(plain, "spec", "first question");
    expect(r1).toEqual(p1);
    const r2 = (await call(rec, "spec", `second with ${FAKE_KEY}`)) as { ok: true; value: { answer: string } };
    expect(r2.ok).toBe(true);
    expect(r2.value.answer).toContain(FAKE_KEY); // caller still gets the real value

    const raw = fs.readFileSync(path.join(dir, "spec.jsonl"), "utf8");
    expect(raw).not.toContain(FAKE_KEY);
    const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatchObject({ stage: "spec", model: "fake/coder-a", user: "first question", schemaDescription: '{"answer":"<string>"}', result: { ok: true, value: { answer: "hello" } } });
    expect(lines[0].usage.tokensIn).toBeGreaterThan(0);
    expect(typeof lines[0].at).toBe("string");
    expect(lines[1].user).toContain("***");
    expect(lines[1].result.value.answer).toContain("***");
  });

  it("records failures too, uses a safe file name for stages like review:security", async () => {
    const dir = path.join(freshDir(), "rec");
    const rec = recordingLlm(clientFor(["garbage", "still garbage", "more garbage"], "review:security"), dir);
    const r = (await call(rec, "review:security", "q", "ROLE: review:security\nx")) as { ok: boolean };
    expect(r.ok).toBe(false);
    const files = fs.readdirSync(dir);
    expect(files.length).toBe(1);
    expect(files[0]).not.toContain(":");
    const [recd] = loadRecordings(dir);
    expect(recd!.stage).toBe("review:security");
    expect(recd!.result.ok).toBe(false);
  });

  it("never throws or changes the result when the directory is unwritable", async () => {
    const d = freshDir();
    const blocker = path.join(d, "blocker");
    fs.writeFileSync(blocker, "x");
    const rec = recordingLlm(clientFor([{ answer: "ok" }]), path.join(blocker, "sub"));
    const r = (await call(rec, "spec", "q")) as { ok: boolean; value: { answer: string } };
    expect(r.ok).toBe(true);
    expect(r.value.answer).toBe("ok");
  });

  it("caps record size", async () => {
    const dir = path.join(freshDir(), "rec");
    const rec = recordingLlm(clientFor([{ answer: "ok" }]), dir, { maxFieldChars: 500 });
    await call(rec, "spec", "u".repeat(5000), `ROLE: spec\n${"s".repeat(5000)}`);
    const [r] = loadRecordings(dir);
    expect(r!.user.length).toBeLessThan(700);
    expect(r!.system.length).toBeLessThan(700);
  });

  it("loadRecordings skips corrupt lines and a missing dir", () => {
    const dir = freshDir();
    fs.writeFileSync(path.join(dir, "spec.jsonl"), "garbage\n" + JSON.stringify({ stage: "spec", model: "m", system: "s", user: "u", schemaDescription: "d", result: { ok: true, value: { answer: "a" } }, usage: { tokensIn: 1, tokensOut: 1, usd: 0 }, at: "t" }) + "\n{}\n");
    fs.writeFileSync(path.join(dir, "note.txt"), "ignored");
    expect(loadRecordings(dir).length).toBe(1);
    expect(loadRecordings(path.join(dir, "missing"))).toEqual([]);
  });
});

describe("replayLlm", () => {
  async function makeRecordings() {
    const dir = path.join(freshDir(), "rec");
    const rec = recordingLlm(clientFor([{ answer: "a" }, { answer: "b" }, { answer: "c" }]), dir);
    await call(rec, "spec", "q1");
    await call(rec, "spec", "q2");
    await call(rec, "spec", "q3");
    return { dir, recordings: loadRecordings(dir) };
  }

  it("answers the n-th call of a stage with the n-th recording, deterministically, validating with the call schema", async () => {
    const { recordings } = await makeRecordings();
    for (let round = 0; round < 2; round++) {
      const r = replayLlm(recordings);
      const got = [];
      for (const q of ["x", "y", "z"]) got.push(await call(r, "spec", q));
      expect(got.map((g) => (g as { ok: true; value: { answer: string } }).value.answer)).toEqual(["a", "b", "c"]);
      const over = (await call(r, "spec", "again")) as { ok: boolean; error: { message: string } };
      expect(over.ok).toBe(false);
      expect(over.error.message).toMatch(/exhausted|no recording/i);
      const other = (await call(r, "unknown_stage", "q")) as { ok: boolean };
      expect(other.ok).toBe(false);
    }
  });

  it("reports a schema error when the recorded value does not satisfy the call's schema", async () => {
    const { recordings } = await makeRecordings();
    const r = replayLlm(recordings);
    const res = (await r.completeJson({ stage: "spec", model: { provider: "fake", id: "coder-a" }, system: "s", user: "u", schema: z.object({ other: z.number() }), schemaDescription: "{}" })) as { ok: boolean; error: { kind: string } };
    expect(res.ok).toBe(false);
    expect(res.error.kind).toBe("schema");
  });

  it("replays recorded failures as failures", async () => {
    const dir = path.join(freshDir(), "rec");
    const rec = recordingLlm(clientFor(["nope", "nope", "nope"]), dir);
    await call(rec, "spec", "q");
    const r = (await call(replayLlm(loadRecordings(dir)), "spec", "q")) as { ok: boolean };
    expect(r.ok).toBe(false);
  });
});

describe("canaryCompare", () => {
  const schemas = { spec: AnswerSchema };

  async function recordSpec(): Promise<ReturnType<typeof loadRecordings>> {
    const dir = path.join(freshDir(), "rec");
    const rec = recordingLlm(clientFor([{ answer: "a" }, { answer: "b" }, { answer: "c" }]), dir);
    await call(rec, "spec", "q1");
    await call(rec, "spec", "q2");
    await call(rec, "spec", "q3");
    return loadRecordings(dir);
  }
  const candidate = (replies: Array<string | object>) => clientFor(replies);

  it("computes schema-valid rate, agreement rate and token deltas per stage", async () => {
    const recordings = await recordSpec();
    const cand = candidate([{ answer: "a" }, { answer: "zzz" }, "this is not json"]);
    const report = await canaryCompare(cand, recordings, { schemas });
    expect(report.stages.length).toBe(1);
    const s = report.stages[0]!;
    expect(s.stage).toBe("spec");
    expect(s.total).toBe(3);
    expect(s.schemaValid).toBe(2);
    expect(s.schemaValidRate).toBeCloseTo(2 / 3);
    expect(s.comparable).toBe(3);
    expect(s.agree).toBe(1);
    expect(s.agreementRate).toBeCloseTo(1 / 3);
    expect(s.failures.length).toBe(1);
    expect(s.failures[0]!.index).toBe(2);
    expect(typeof s.tokensInDelta).toBe("number");
    expect(report.totals.calls).toBe(3);
    expect(report.totals.schemaValid).toBe(2);
    expect(report.totals.agree).toBe(1);
    expect(report.totals.tokensInDelta).toBe(s.tokensInDelta);
    expect(report.truncated).toBe(false);
  });

  it("token delta = candidate usage - recorded usage", async () => {
    const recordings = await recordSpec();
    const recIn = recordings.reduce((a, r) => a + r.usage.tokensIn, 0);
    const recOut = recordings.reduce((a, r) => a + r.usage.tokensOut, 0);
    let candIn = 0;
    let candOut = 0;
    const real = candidate([{ answer: "a" }, { answer: "b" }, { answer: "c" }]);
    const spy: LlmClient = {
      async completeJson(o) {
        const r = await real.completeJson(o);
        candIn += r.usage.tokensIn;
        candOut += r.usage.tokensOut;
        return r;
      },
    };
    const report = await canaryCompare(spy, recordings, { schemas });
    expect(report.stages[0]!.tokensInDelta).toBe(candIn - recIn);
    expect(report.stages[0]!.tokensOutDelta).toBe(candOut - recOut);
    expect(report.stages[0]!.agreementRate).toBe(1);
  });

  it("supports a custom agree hook, stage filter, maxCalls and model override; missing schema is skipped", async () => {
    const recordings = await recordSpec();
    const cand = candidate([{ answer: "A" }, { answer: "B" }, { answer: "C" }]);
    const lenient = await canaryCompare(cand, recordings, { schemas, agree: (_stage, a, b) => String((a as { answer: string }).answer).toLowerCase() === String((b as { answer: string }).answer).toLowerCase() });
    expect(lenient.stages[0]!.agreementRate).toBe(1);

    const limited = await canaryCompare(candidate([{ answer: "a" }]), recordings, { schemas, maxCalls: 2 });
    expect(limited.totals.calls).toBe(2);
    expect(limited.truncated).toBe(true);

    const none = await canaryCompare(candidate([{ answer: "a" }]), recordings, { schemas, stages: ["triage"] });
    expect(none.stages).toEqual([]);

    const noSchema = await canaryCompare(candidate([{ answer: "a" }]), recordings, { schemas: {} });
    expect(noSchema.skipped).toBe(3);
    expect(noSchema.totals.calls).toBe(0);

    const seen: string[] = [];
    const spy: LlmClient = { completeJson: (o) => (seen.push(`${o.model.provider}/${o.model.id}`), candidate([{ answer: "a" }]).completeJson(o)) };
    await canaryCompare(spy, recordings, { schemas, model: { provider: "fake", id: "coder-b" }, maxCalls: 1 });
    expect(seen).toEqual(["fake/coder-b"]);
  });

  it("is deterministic and renders a markdown report without secrets", async () => {
    const recordings = await recordSpec();
    const mk = () => candidate([{ answer: "a" }, { answer: "zzz" }, `error ${FAKE_KEY}`]);
    const r1 = await canaryCompare(mk(), recordings, { schemas });
    const r2 = await canaryCompare(mk(), recordings, { schemas });
    expect(r1).toEqual(r2);
    const md = renderCanaryReport(r1);
    expect(md).toContain("# Canary report");
    expect(md).toContain("| spec |");
    expect(md).toMatch(/66\.7%|0\.67/);
    expect(md).not.toContain(FAKE_KEY);
    expect(JSON.stringify(r1)).not.toContain(FAKE_KEY);
    expect(renderCanaryReport({ stages: [], totals: { calls: 0, schemaValid: 0, comparable: 0, agree: 0, tokensInDelta: 0, tokensOutDelta: 0, usdDelta: 0 }, truncated: false, skipped: 0 })).toContain("No calls");
  });

  it("a failing recorded call counts for validity but not agreement", async () => {
    const dir = path.join(freshDir(), "rec");
    const rec = recordingLlm(clientFor(["bad", "bad", "bad", { answer: "ok" }]), dir);
    await call(rec, "spec", "q1");
    await call(rec, "spec", "q2");
    const recordings = loadRecordings(dir);
    const report = await canaryCompare(candidate([{ answer: "x" }]), recordings, { schemas });
    const s = report.stages[0]!;
    expect(s.total).toBe(2);
    expect(s.comparable).toBe(1);
    expect(s.schemaValid).toBe(2);
  });
});

/* ------------------------------------------------------------------ */
/* escalation report                                                   */
/* ------------------------------------------------------------------ */

describe("buildEscalationReport", () => {
  let fx: Fixture;
  beforeEach(async () => {
    fx = await makeFixture();
  });
  afterEach(() => fx.cleanup());

  const toState = (woId: string, steps: Array<[string, Record<string, unknown>]>) => {
    for (const [type, payload] of steps) fx.store.applyTransition(woId, type as never, payload);
  };
  const escalated = (steps: Array<[string, Record<string, unknown>]>) => {
    const wo = fx.newWorkOrder();
    toState(wo.id, [["started", {}], ...steps]);
    return wo.id;
  };

  it("spec open questions -> answer on the ticket, resume to spec_drafting", () => {
    const id = escalated([
      ["triage_completed", { kind: "bug", size: "s", route: "single" }],
      ["spec_has_open_questions", { questions: ["Which locale?", "Keep underscores?"] }],
    ]);
    const r = buildEscalationReport(fx.deps, id);
    expect(r.markdown).toContain("Which locale?");
    expect(r.summary).toMatch(/open questions/i);
    expect(r.suggestedActions.some((a) => a.includes(`intent resume ${id} --to spec_drafting`))).toBe(true);
    expect(r.suggestedActions.some((a) => /answer/i.test(a))).toBe(true);
    expect(r.labels).toEqual(expect.arrayContaining(["needs-human", "factory-escalated"]));
    expect(r.markdown).toContain("spec_drafting"); // state it left
  });

  it("tests invalid x N -> consider editing the spec / acceptance criteria", () => {
    const id = escalated([
      ["triage_completed", { kind: "bug", size: "s", route: "single" }],
      ["spec_drafted", { specVersion: 1 }],
      ["spec_approved", { by: "me", specVersion: 1 }],
      ["tests_invalid", { reason: "tests pass on base" }],
      ["tests_invalid", { reason: "tests pass on base" }],
      ["tests_invalid", { reason: "tests pass on base" }],
      ["tests_invalid", { reason: "tests pass on base" }],
    ]);
    expect(fx.store.getWorkOrder(id)!.state).toBe("escalated");
    const r = buildEscalationReport(fx.deps, id);
    expect(r.suggestedActions.some((a) => /spec|acceptance criteria/i.test(a))).toBe(true);
    expect(r.markdown).toContain("testAuthorRetries");
    expect(r.markdown).toMatch(/4\s*\/\s*3/);
  });

  it("implementation failed -> split the task / resume to planning; shows gate failures, tried models, cost, findings", () => {
    const id = escalated([
      ["triage_completed", { kind: "bug", size: "s", route: "single" }],
      ["spec_drafted", { specVersion: 1 }],
      ["spec_approved", { by: "me", specVersion: 1 }],
      ["tests_authored", { testFiles: ["test/slug.test.js"] }],
      ["exploration_completed", { skipped: true }],
      ["plan_validated", { taskCount: 1 }],
      ["implementation_failed", { taskId: "T1", reason: `no candidate passed the required gates in 3 round(s): token=${FAKE_KEY}` }],
    ]);
    fx.store.recordAttempt({ woId: id, taskId: "T1", candidateId: "c1", model: "fake/coder-a", status: "failed", tokensIn: 1000, tokensOut: 200, usd: 0.0123, detail: { gates: [{ name: "typecheck", status: "fail", required: true, detail: "TS2322 bad type" }, { name: "lint", status: "pass", required: true }] } });
    fx.store.recordAttempt({ woId: id, taskId: "T1", candidateId: "c2", model: "fake/coder-b", status: "failed", tokensIn: 500, tokensOut: 100, usd: 0.01, detail: { gates: [{ name: "test", status: "fail", required: true, detail: "2 failing" }] } });
    fx.store.putArtifact(id, "integration", {
      branch: "b", worktree: "w", baseSha: "a", headSha: "b", coderModels: ["fake/coder-a"], passed: false,
      gates: [gate("build", "fail", { outputTail: `compile error near key=${FAKE_KEY}\n${"x".repeat(5000)}END_OF_TAIL` }), gate("lint", "pass")],
    });
    fx.store.putArtifact(id, "review", { verdict: "rework", findings: [{ severity: "blocker", file: "src/slug.js", message: "AC-2 not met" }, { severity: "minor", message: "nit" }], route: { taskIds: ["T1"] } });

    const r = buildEscalationReport(fx.deps, id);
    expect(r.suggestedActions.some((a) => /split/i.test(a))).toBe(true);
    expect(r.suggestedActions.some((a) => a.includes(`intent resume ${id} --to planning`))).toBe(true);
    expect(r.markdown).toContain("typecheck");
    expect(r.markdown).toContain("TS2322");
    expect(r.markdown).toContain("build");
    expect(r.markdown).toContain("compile error");
    expect(r.markdown).not.toContain("MIDDLE_MARK"); // long tails are clipped
    expect(r.markdown).toContain("AC-2 not met");
    expect(r.markdown).toContain("fake/coder-a");
    expect(r.markdown).toContain("fake/coder-b");
    expect(r.markdown).toContain("0.0223"); // cost so far
    expect(r.markdown).not.toContain(FAKE_KEY);
    expect(r.summary).not.toContain(FAKE_KEY);
    expect(r.suggestedActions.join("\n")).not.toContain(FAKE_KEY);
    expect(r.markdown.length).toBeLessThan(8000);
  });

  it("rebase conflict -> rebase manually then resume to delivering", () => {
    const wo = fx.newWorkOrder();
    toState(wo.id, [["started", {}]]);
    fx.store.applyTransition(wo.id, "escalate", { reason: "rebase onto latest main conflicts in src/slug.js" });
    const r = buildEscalationReport(fx.deps, wo.id);
    expect(r.suggestedActions.some((a) => /rebase/i.test(a) && a.includes(`intent resume ${wo.id} --to delivering`))).toBe(true);
    expect(r.labels).toEqual(expect.arrayContaining(["needs-human", "factory-escalated"]));
  });

  it("no cross-family reviewer -> configure reviewer models", () => {
    const wo = fx.newWorkOrder();
    toState(wo.id, [["started", {}]]);
    fx.store.applyTransition(wo.id, "escalate", { reason: "review: no cross-family reviewer is configured" });
    const r = buildEscalationReport(fx.deps, wo.id);
    expect(r.suggestedActions.some((a) => /reviewer/i.test(a) && /famil/i.test(a))).toBe(true);
  });

  it("baseline broken -> fix the baseline", () => {
    const wo = fx.newWorkOrder();
    toState(wo.id, [["started", {}]]);
    fx.store.applyTransition(wo.id, "escalate", { reason: "baseline is broken: the test suite fails on the untouched base" });
    const r = buildEscalationReport(fx.deps, wo.id);
    expect(r.suggestedActions.some((a) => /baseline/i.test(a))).toBe(true);
  });

  it("unknown reason still gives generic actions (resume or cancel); long input stays bounded and redacted", () => {
    const wo = fx.newWorkOrder({ intent: INTENT_TEXT + " " + "w".repeat(3000) });
    toState(wo.id, [["started", {}]]);
    for (let i = 0; i < 30; i++) fx.store.putArtifact(wo.id, "integration", { gates: [gate(`g${i}`, "fail", { outputTail: "t".repeat(3000) })], passed: false, coderModels: [] });
    for (let i = 0; i < 40; i++) fx.store.recordAttempt({ woId: wo.id, taskId: `T${i}`, candidateId: "c", model: `fake/model-${i}`, status: "failed", detail: { gates: [{ name: `g${i}`, status: "fail", required: true, detail: "d".repeat(2000) + " " + FAKE_KEY }] } });
    fx.store.applyTransition(wo.id, "escalate", { reason: `weird thing ${FAKE_KEY} ${"r".repeat(4000)}` });
    const r = buildEscalationReport(fx.deps, wo.id);
    expect(r.suggestedActions.length).toBeGreaterThan(0);
    expect(r.suggestedActions.some((a) => a.includes(`intent resume ${wo.id}`))).toBe(true);
    expect(r.suggestedActions.some((a) => a.includes(`intent cancel ${wo.id}`))).toBe(true);
    expect(r.markdown.length).toBeLessThan(8000);
    expect(r.markdown).not.toContain(FAKE_KEY);
    expect(r.summary.length).toBeLessThan(400);
  });

  it("works for a missing work order and a non-escalated one without throwing", () => {
    const missing = buildEscalationReport(fx.deps, "WO-DOES-NOT-EXIST");
    expect(missing.markdown).toMatch(/not found/i);
    expect(missing.labels).toEqual(expect.arrayContaining(["needs-human"]));
    const wo = fx.newWorkOrder();
    const r = buildEscalationReport(fx.deps, wo.id);
    expect(r.markdown).toMatch(/not (currently )?escalated/i);
  });
});
