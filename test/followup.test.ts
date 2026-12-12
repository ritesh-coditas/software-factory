import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  amendmentBlock,
  ARTIFACT_AMENDMENTS,
  ARTIFACT_RELATION,
  ARTIFACT_RELATION_REQUEST,
  applyAmendment,
  amendedSpec,
  continuationStatus,
  pendingAmendments,
  relateWorkOrder,
  remapSpecIds,
  specDeltaFor,
  validateRelation,
  type AmendmentsArtifact,
  type RelationArtifact,
} from "../src/pipeline/followup.ts";
import { runWorkOrder } from "../src/pipeline/orchestrator.ts";
import { readyWorkOrders } from "../src/pipeline/children.ts";
import { renumberAfter } from "../src/pipeline/plan.ts";
import { mixedFileProblems } from "../src/pipeline/testauthor.ts";
import { triageStage } from "../src/pipeline/triage.ts";
import { ARTIFACT, type LlmClient, type Stage } from "../src/pipeline/types.ts";
import type { EventType, Spec, WorkOrder } from "../src/schemas/index.ts";
import { withPathLock } from "../src/vcs/lock.ts";
import { validatePlan } from "../src/schemas/index.ts";
import { routeFindings } from "../src/pipeline/review.ts";
import { acceptancePassesUnformatted, formatChanged } from "../src/pipeline/implement.ts";
import { importSpecifiers, repoPathRefs, resolveImport } from "../src/pipeline/testrefs.ts";
import { MAX_FREE_TRANSIENT, trailingTransient } from "../src/pipeline/testauthor.ts";
import { decide } from "../src/core/machine.ts";
import { keepFormattingNear } from "../src/pipeline/formatscope.ts";
import { execFileSync } from "node:child_process";
import { makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";

const spec = (acs: Array<[string, string, string, string]>): Spec => ({
  problem: "p",
  acceptance: acs.map(([id, given, when, then]) => ({ id, given, when, then })),
  outOfScope: [],
  affectedAreas: [],
  newFiles: [],
  findings: [],
  openQuestions: [],
});

/** An LLM that answers every relate call with `answer` (and records the prompts). */
function relateLlm(answer: Record<string, unknown>, calls: string[] = []): LlmClient {
  return {
    async completeJson(o) {
      calls.push(`${o.stage}\n${o.user}`);
      if (o.stage === "relate") return { ok: true, value: o.schema.parse(answer), usage: { tokensIn: 10, tokensOut: 5, usd: 0 }, attempts: 1, model: "fake/m" };
      if (o.stage === "triage") return { ok: true, value: o.schema.parse({ kind: "feature", size: "s", route: "single" }), usage: { tokensIn: 1, tokensOut: 1, usd: 0 }, attempts: 1, model: "fake/m" };
      return { ok: false, error: { kind: "schema", message: `unexpected stage ${o.stage}` }, usage: { tokensIn: 0, tokensOut: 0, usd: 0 }, attempts: 1, model: "fake/m" };
    },
  };
}

const TO_IMPLEMENTING: Array<[EventType, Record<string, unknown>]> = [
  ["started", {}],
  ["triage_completed", { kind: "feature", size: "s", route: "single" }],
  ["spec_drafted", { specVersion: 1 }],
  ["spec_approved", { by: "h", specVersion: 1 }],
  ["tests_authored", { testFiles: ["test/a.test.js"] }],
  ["exploration_completed", {}],
  ["plan_validated", { taskCount: 1 }],
];

let fx: Fixture;
const walk = (w: WorkOrder, evs: Array<[EventType, Record<string, unknown>]>) => {
  for (const [t, p] of evs) fx.store.applyTransition(w.id, t, p);
  return fx.store.getWorkOrder(w.id)!;
};

describe("relation: validation and stable criterion ids (pure)", () => {
  const cands = [{ id: "wo_x" }] as WorkOrder[];
  it("accepts a confident suggestion with a known target", () => {
    const r = validateRelation({ relation: "amend", target: "wo_x", confidence: 0.8, reason: "same screen", evidence: ["All bills"] }, cands);
    expect(r).toMatchObject({ relation: "amend", target: "wo_x", confidence: 0.8 });
  });
  it("falls back to new on low confidence or an unknown target, and keeps what the model said", () => {
    const low = validateRelation({ relation: "amend", target: "wo_x", confidence: 0.4, reason: "", evidence: [] }, cands);
    expect(low.relation).toBe("new");
    expect(low.suggested).toMatchObject({ relation: "amend", target: "wo_x" });
    const unknown = validateRelation({ relation: "continue", target: "wo_nope", confidence: 0.9, reason: "", evidence: [] }, cands);
    expect(unknown.relation).toBe("new");
    expect(unknown.suggested?.why).toMatch(/not one of/);
    // a duplicate absorbs the request, so it needs more confidence
    expect(validateRelation({ relation: "duplicate", target: "wo_x", confidence: 0.7, reason: "", evidence: [] }, cands).relation).toBe("new");
  });
  it("remapSpecIds keeps ids of unchanged criteria, gives changed/new ones fresh ids, lists removed ones", () => {
    const prev = spec([
      ["AC-1", "a route table", "it is read", "it has /reports/bills"],
      ["AC-2", "the overview cards", "listed", "there is an all-bills card"],
      ["AC-3", "the dashboard link", "read", "it points to /reports/bills"],
    ]);
    const next = spec([
      ["AC-1", "the dashboard link", "read", "it points to /reports/bills."], // reordered + trailing dot: same criterion
      ["AC-2", "A route table", "it is read", "it has /reports/bills"], // case only
      ["AC-3", "the overview cards", "listed", "there is a 'Bills by day' card"], // changed
      ["AC-4", "the bills list", "filtered by date", "only that day's bills"], // new
    ]);
    const r = remapSpecIds(prev, next);
    expect(r.spec.acceptance.map((a) => a.id)).toEqual(["AC-3", "AC-1", "AC-4", "AC-5"]);
    expect(r.kept.sort()).toEqual(["AC-1", "AC-3"]);
    expect(r.added).toEqual(["AC-4", "AC-5"]);
    expect(r.removed).toEqual(["AC-2"]);
  });
  it("mixedFileProblems: removed criteria must go, kept ones must stay, the file must not be deleted", () => {
    const delta = { mixed: ["t/a.test.ts"], removed: ["AC-2"], kept: ["AC-1"] };
    const orig = () => "it('AC-1 x'); it('AC-2 y');";
    expect(mixedFileProblems(delta, () => "it('AC-1 x'); it('AC-2 y');", orig)[0]).toMatch(/still tests removed criteria AC-2/);
    expect(mixedFileProblems(delta, () => "it('other');", orig)[0]).toMatch(/no longer tests kept criteria AC-1/);
    expect(mixedFileProblems(delta, () => undefined, orig)[0]).toMatch(/was deleted/);
    expect(mixedFileProblems(delta, () => "it('AC-1 x');", orig)).toEqual([]);
  });
  it("renumberAfter gives an amendment plan task ids after every merged task and rewrites deps", () => {
    const plan = { tasks: [{ id: "T1", goal: "g", filesWhitelist: ["a"], deps: [], checks: [], covers: ["AC-4"] }, { id: "T2", goal: "h", filesWhitelist: ["b"], deps: ["T1"], checks: [], covers: ["AC-5"] }] };
    const r = renumberAfter(plan, [{ id: "T1", goal: "", filesWhitelist: [], deps: [], checks: [], covers: [] }, { id: "T3", goal: "", filesWhitelist: [], deps: [], checks: [], covers: [] }]);
    expect(r.tasks.map((t) => [t.id, t.deps])).toEqual([["T4", []], ["T5", ["T4"]]]);
  });
  it("amendment plan: added criteria are required, replaced (removed) ones optional (run 1: AC-1/2/5/6 replaced by AC-7..11)", () => {
    const task = (covers: string[]) => ({ id: "T1", goal: "g", filesWhitelist: ["a.ts"], deps: [], checks: [], covers });
    expect(validatePlan({ tasks: [task(["AC-7", "AC-8"])] }, { acIds: ["AC-7", "AC-8"], optionalAcIds: ["AC-1"] })).toEqual([]);
    expect(validatePlan({ tasks: [task(["AC-7", "AC-8", "AC-1"])] }, { acIds: ["AC-7", "AC-8"], optionalAcIds: ["AC-1"] })).toEqual([]);
    expect(validatePlan({ tasks: [task(["AC-7"])] }, { acIds: ["AC-7", "AC-8"], optionalAcIds: ["AC-1"] }).map((i) => i.message)).toEqual(["acceptance criterion AC-8 is not covered by any task"]);
    expect(validatePlan({ tasks: [task(["AC-7", "AC-8", "AC-3"])] }, { acIds: ["AC-7", "AC-8"], optionalAcIds: ["AC-1"] }).map((i) => i.message)).toEqual(["task covers unknown criterion AC-3"]);
  });
  it("review rework goes to the task allowed to edit the finding's file, not where the reviewer routed it", () => {
    const tasks = [{ id: "T1", filesWhitelist: ["src/a/dues-format.ts"] }, { id: "T2", filesWhitelist: ["src/a/DuesScreen.tsx"] }];
    expect(routeFindings([{ file: "src/a/DuesScreen.tsx" }], ["T1"], tasks)).toEqual(["T2"]);
    expect(routeFindings([{ file: "src/a/DuesScreen.tsx" }, {}], ["T1"], tasks).sort()).toEqual(["T1", "T2"]);
    expect(routeFindings([{ file: "src/other.ts" }], ["T1"], tasks)).toEqual(["T1"]);
    expect(routeFindings([], ["T2"], tasks)).toEqual(["T2"]);
    const shared = [{ id: "T1", filesWhitelist: ["src/x.ts"] }, { id: "T2", filesWhitelist: ["src/x.ts"] }];
    expect(routeFindings([{ file: "src/x.ts" }], ["T2"], shared)).toEqual(["T2"]);
    expect(routeFindings([{ file: "src/x.ts" }], ["T9"], shared)).toEqual(["T1", "T2"]);
  });
  it("formatChanged runs the repo formatter only on changed, whitelisted, non-locked files and reports what it changed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmt-"));
    for (const f of ["src/a.ts", "src/b.ts", "test/locked.test.ts", "other/c.ts"]) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), "x");
    }
    const seen: string[] = [];
    const shell = (async (cmd: string, cwd: string) => {
      seen.push(cmd);
      for (const f of ["src/a.ts", "src/b.ts", "test/locked.test.ts", "other/c.ts"]) if (cmd.includes(f)) fs.writeFileSync(path.join(cwd, f), f === "src/b.ts" ? "x" : "formatted");
      return { code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
    }) as never;
    const repo = { commands: { format: "fmt {files}" } };
    const out = await formatChanged({ shell, log: () => {} }, repo, dir, ["src/a.ts", "src/b.ts", "test/locked.test.ts", "other/c.ts", "src/gone.ts"], ["src/**", "test/**"], ["test/locked.test.ts"]);
    expect(out).toEqual(["src/a.ts"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toMatch(/locked|other\/c|gone/);
    expect(await formatChanged({ shell, log: () => {} }, { commands: {} }, dir, ["src/a.ts"], ["src/**"], [])).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("acceptancePassesUnformatted: true only when the tests pass on the worker's layout; the formatted text is restored", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layout-"));
    const g = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "pipe" }).toString();
    g("init", "-q");
    fs.writeFileSync(path.join(dir, "a.ts"), "function f({ a }: { a: number }) {}\n");
    g("add", "-A");
    g("commit", "-qm", "worker");
    const pre = g("rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(dir, "a.ts"), "function f({\n  a,\n}: {\n  a: number\n}) {}\n");
    g("commit", "-qam", "format");
    // a layout-bound "test": passes only when the signature is on one line
    const shell = (async (_cmd: string, cwd: string) => ({ code: /\{ a \}/.test(fs.readFileSync(path.join(cwd, "a.ts"), "utf8")) ? 0 : 1, timedOut: false, tail: "", ms: 1 })) as never;
    expect(await acceptancePassesUnformatted({ shell }, dir, { sha: pre, files: ["a.ts"] }, "test", 1000)).toBe(true);
    expect(fs.readFileSync(path.join(dir, "a.ts"), "utf8")).toContain("a,\n}");
    const never = (async () => ({ code: 1, timedOut: false, tail: "", ms: 1 })) as never;
    expect(await acceptancePassesUnformatted({ shell: never }, dir, { sha: pre, files: ["a.ts"] }, "test", 1000)).toBe(false);
    expect(g("status", "--porcelain").trim()).toBe("");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("test checks: comments are not imports; a relative path to a real repo file counts as exercising it", () => {
    const content = [
      "import fs from 'node:fs'",
      "// Look for: import { x } from './dues-format'",
      "/* import { y } from './gone' */",
      "const p = path.resolve(__dirname, '../../src/app/Screen.tsx')",
      "const q = '../nowhere/else.ts'",
    ].join("\n");
    expect(importSpecifiers(content, "tests/unit/a.test.ts")).toEqual(["node:fs"]);
    const tree = { files: new Set(["src/app/Screen.tsx"]), dirs: new Set(["src", "src/app", "tests", "tests/unit"]) };
    const refs = repoPathRefs(content, tree as never);
    expect(refs.files).toEqual(["src/app/Screen.tsx"]);
    expect(refs.missing).toEqual([]);
    const raw = resolveImport("../../src/app/Screen.tsx?raw", "tests/unit/a.test.ts", tree as never);
    expect(raw).toMatchObject({ path: "src/app/Screen.tsx", exists: true, spec: "../../src/app/Screen.tsx?raw" });
  });
  it("transient test-author failures do not use the retry budget, and only a bounded run of them is free", () => {
    const wo = { state: "test_authoring", resumeState: null, counters: { rework: 0, integrationRetries: 0, testAuthorRetries: 3, specRevisions: 0 } } as never;
    expect(decide(wo, "tests_invalid", { reason: "net", transient: true }).to).toBe("test_authoring");
    expect(decide(wo, "tests_invalid", { reason: "bad test" }).to).toBe("escalated");
    const ev = (type: string, transient?: boolean) => ({ type, payload: transient ? { transient } : {} });
    expect(trailingTransient([ev("tests_invalid"), ev("tests_invalid", true), ev("tests_invalid", true)])).toBe(2);
    expect(trailingTransient([ev("tests_invalid", true), ev("resume"), ev("tests_invalid", true)])).toBe(1);
    expect(MAX_FREE_TRANSIENT).toBeGreaterThan(0);
  });
  it("keepFormattingNear keeps formatter changes only where the worker changed lines", () => {
    const base = ["const a = [1,2]", "", "function f() {", "  return 1", "}", "", "const z = [3,4]", ""].join("\n");
    // the worker changes f's body only; a and z are old unformatted code
    const worker = ["const a = [1,2]", "", "function f() {", "  return   2", "}", "", "const z = [3,4]", ""].join("\n");
    const formatted = ["const a = [1, 2]", "", "function f() {", "  return 2", "}", "", "const z = [3, 4]", ""].join("\n");
    expect(keepFormattingNear(base, worker, formatted)).toBe(["const a = [1,2]", "", "function f() {", "  return 2", "}", "", "const z = [3,4]", ""].join("\n"));
    // new file: all formatting kept; nothing changed by the worker near the drift: worker text kept
    expect(keepFormattingNear(undefined, worker, formatted)).toBe(formatted);
    // the worker appends a function: its formatting is kept, the old code is not touched
    const w2 = base + "\nfunction g( ) {return 3}\n";
    const f2 = formatted.replace("  return 2", "  return 1") + "\nfunction g() {\n  return 3\n}\n";
    expect(keepFormattingNear(base, w2, f2)).toBe(base + "\nfunction g() {\n  return 3\n}\n");
  });
  it("withPathLock serialises and takes over a stale lock", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-"));
    const target = path.join(dir, "cache");
    expect(withPathLock(target, () => 7)).toBe(7);
    expect(fs.existsSync(`${target}.lock`)).toBe(false);
    fs.writeFileSync(`${target}.lock`, "999 old");
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(`${target}.lock`, old, old);
    expect(withPathLock(target, () => "taken", { staleMs: 1000 })).toBe("taken");
    fs.writeFileSync(`${target}.lock`, "held");
    expect(() => withPathLock(target, () => 1, { timeoutMs: 300, pollMs: 50 })).toThrow(/timed out/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("relate + amend + continue on a real store", () => {
  beforeEach(async () => {
    fx = await makeFixture();
  });
  afterEach(() => fx.cleanup());

  it("nothing in flight: new, without a model call", async () => {
    const calls: string[] = [];
    fx.deps.llm = relateLlm({ relation: "amend", target: "x", confidence: 1 }, calls);
    const w = fx.newWorkOrder();
    const r = await relateWorkOrder(fx.deps, w);
    expect(r.artifact).toMatchObject({ relation: "new", source: "none" });
    expect(calls.filter((c) => c.startsWith("relate"))).toHaveLength(0);
  });

  it("an explicit relation wins over the model", async () => {
    const calls: string[] = [];
    fx.deps.llm = relateLlm({ relation: "new", confidence: 1 }, calls);
    const x = fx.newWorkOrder({ title: "X" });
    const r = fx.newWorkOrder({ title: "R" });
    fx.store.putArtifact(r.id, ARTIFACT_RELATION_REQUEST, { relation: "continue", target: x.id, by: "me" });
    const out = await relateWorkOrder(fx.deps, r);
    expect(out.artifact).toMatchObject({ relation: "continue", target: x.id, source: "explicit" });
    expect(calls).toHaveLength(0);
  });

  it("amend during implementing: R is absorbed, X goes back to spec drafting with the amendment pending", async () => {
    const calls: string[] = [];
    fx.deps.llm = relateLlm({ relation: "amend", target: "PLACEHOLDER", confidence: 0.9, reason: "same list", evidence: ["the list"] }, calls);
    const x = walk(fx.newWorkOrder({ title: "Add All bills list" }), TO_IMPLEMENTING);
    fx.store.putArtifact(x.id, ARTIFACT.spec, spec([["AC-1", "g", "w", "t"]]));
    expect(x.state).toBe("implementing");
    const r = walk(fx.newWorkOrder({ title: "Also filter by date", intent: "On the All bills list also allow filtering by date." }), [["started", {}]]);
    fx.deps.llm = relateLlm({ relation: "amend", target: x.id, confidence: 0.9, reason: "same list", evidence: ["the list"] }, calls);
    const res = await triageStage({ deps: fx.deps, wo: r, repo: fx.repo });
    expect(res).toMatchObject({ type: "absorbed", payload: { into: x.id, relation: "amend" } });
    expect(calls[0]).toContain(x.id); // the relate prompt lists the in-flight work order
    expect(calls[0]).toContain("Add All bills list");
    const xNow = fx.store.getWorkOrder(x.id)!;
    expect(xNow.state).toBe("spec_drafting");
    expect(fx.store.getArtifact<AmendmentsArtifact>(x.id, ARTIFACT_AMENDMENTS)?.body.items.map((i) => i.fromWo)).toEqual([r.id]);
    expect(pendingAmendments(fx.deps, x.id).map((p) => p.fromWo)).toEqual([r.id]);
    const block = amendmentBlock(fx.deps, x.id)!;
    expect(block).toMatch(/AMENDMENT/);
    expect(block).toContain("filtering by date");
    expect(block).toContain("Approved spec v1");
    // idempotent: a re-run of R's triage does not amend twice
    expect(applyAmendment(fx.deps, x.id, r).ok).toBe(true);
    expect(fx.store.listEvents(x.id).filter((e) => e.type === "amend_requested")).toHaveLength(1);
    // the redraft keeps unchanged criteria's ids and records the delta
    const am = amendedSpec(fx.deps, x.id, spec([["AC-1", "g", "w", "t"], ["AC-2", "the list", "filtered by date", "only that day"]]));
    const v = fx.store.putArtifact(x.id, ARTIFACT.spec, am.spec);
    am.record!(v.version);
    expect(specDeltaFor(fx.deps, x.id, v.version)).toMatchObject({ kept: ["AC-1"], added: ["AC-2"], removed: [], amendments: [r.id] });
  });

  it("amend of a merged work order becomes a continuation (its change is on the default branch)", async () => {
    const x = walk(fx.newWorkOrder({ title: "X" }), TO_IMPLEMENTING);
    walk(x, [["implementation_completed", { tasks: 1 }], ["integration_passed", {}], ["review_passed", {}], ["delivered", { branch: "b", headSha: "abc" }], ["merged", { by: "h" }]]);
    // a merged work order is not a candidate any more, so amend can only come from an explicit request
    const r = walk(fx.newWorkOrder({ title: "R" }), [["started", {}]]);
    fx.store.putArtifact(r.id, ARTIFACT_RELATION_REQUEST, { relation: "amend", target: x.id, by: "me" });
    fx.deps.llm = relateLlm({ relation: "new", confidence: 1 });
    const res = await triageStage({ deps: fx.deps, wo: r, repo: fx.repo });
    expect(res.type).toBe("triage_completed");
    expect(fx.store.getArtifact<RelationArtifact>(r.id, ARTIFACT_RELATION)?.body).toMatchObject({ relation: "continue", target: x.id, suggested: { relation: "amend" } });
  });

  it("continuation: free until its own spec gate, then blocked until X is delivered; orphaned when X is cancelled", () => {
    const x = walk(fx.newWorkOrder({ title: "X" }), TO_IMPLEMENTING);
    const r = fx.newWorkOrder({ title: "R" });
    fx.store.putArtifact(r.id, ARTIFACT_RELATION, { relation: "continue", target: x.id, confidence: 1, reason: "", evidence: [], source: "explicit", candidates: [x.id] });
    expect(continuationStatus(fx.deps, r)).toMatchObject({ blocked: false });
    expect(readyWorkOrders(fx.deps).map((w) => w.id)).toContain(r.id);
    const rAtTests = walk(r, [["started", {}], ["triage_completed", { kind: "feature", size: "s", route: "single" }], ["spec_drafted", { specVersion: 1 }], ["spec_approved", { by: "h", specVersion: 1 }]]);
    expect(rAtTests.state).toBe("test_authoring");
    expect(continuationStatus(fx.deps, rAtTests)).toMatchObject({ blocked: true, gone: false, targetState: "implementing" });
    expect(readyWorkOrders(fx.deps).map((w) => w.id)).not.toContain(r.id);
    walk(x, [["implementation_completed", { tasks: 1 }], ["integration_passed", {}], ["review_passed", {}], ["delivered", { branch: "b", headSha: "abc" }]]);
    expect(continuationStatus(fx.deps, rAtTests)).toMatchObject({ blocked: false });
    fx.store.applyTransition(x.id, "cancel", { by: "h" });
    expect(continuationStatus(fx.deps, rAtTests)).toMatchObject({ gone: true });
  });

  it("runWorkOrder stops a blocked continuation with 'blocked' and escalates an orphaned one", async () => {
    const x = walk(fx.newWorkOrder({ title: "X" }), TO_IMPLEMENTING);
    const r = walk(fx.newWorkOrder({ title: "R" }), [["started", {}], ["triage_completed", { kind: "feature", size: "s", route: "single" }], ["spec_drafted", { specVersion: 1 }], ["spec_approved", { by: "h", specVersion: 1 }]]);
    fx.store.putArtifact(r.id, ARTIFACT_RELATION, { relation: "continue", target: x.id, confidence: 1, reason: "", evidence: [], source: "explicit", candidates: [x.id] });
    const s = await runWorkOrder(fx.deps, r.id, { stages: {} });
    expect(s.stoppedBecause).toBe("blocked");
    expect(s.message).toContain(x.id);
    fx.store.applyTransition(x.id, "cancel", { by: "h" });
    const s2 = await runWorkOrder(fx.deps, r.id, { stages: {} });
    expect(s2.state).toBe("escalated");
    expect(fx.store.getWorkOrder(r.id)!.escalationReason).toMatch(/intent relate/);
  });

  it("an amendment arriving mid-stage interrupts it; the runner discards the stale result and carries on from spec drafting", async () => {
    const x = walk(fx.newWorkOrder({ title: "X" }), TO_IMPLEMENTING);
    let sawAbort = false;
    let specRuns = 0;
    const implementing: Stage = async ({ signal }) => {
      setTimeout(() => applyAmendment(fx.deps, x.id, { id: "wo_r", title: "change", intent: "also do y" }), 30);
      for (let i = 0; i < 200 && !signal?.aborted; i++) await new Promise((r) => setTimeout(r, 10));
      sawAbort = Boolean(signal?.aborted);
      return { type: "implementation_completed", payload: { tasks: 1 } };
    };
    const specDrafting: Stage = async () => {
      specRuns++;
      return { type: "spec_drafted", payload: { specVersion: 2 } };
    };
    const s = await runWorkOrder(fx.deps, x.id, { stages: { implementing, spec_drafting: specDrafting }, watchMs: 15 });
    expect(sawAbort).toBe(true);
    expect(specRuns).toBe(1);
    expect(s.stoppedBecause).toBe("human_gate");
    expect(s.state).toBe("awaiting_spec_approval");
    expect(s.steps.some((st) => st.event.includes("discarded"))).toBe(true);
  });
});
