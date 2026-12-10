import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../src/intent.ts";
import { cachePathFor } from "../src/pipeline/common.ts";
import type { LlmClient, PipelineDeps, RunSummary } from "../src/pipeline/types.ts";
import { loadRepoConfig } from "../src/onboard/index.ts";
import { ensureRepoCache, refreshRepoCache, createWorktree } from "../src/vcs/index.ts";
import { listWorktrees } from "../src/vcs/worktree.ts";
import { makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";

/** No test may reach a model: this client explodes if anything calls it. */
const NO_LLM = {
  completeJson: async () => {
    throw new Error("the CLI must never call a model");
  },
} as unknown as LlmClient;

const SECRET = "sk-test-SECRET-VALUE-9f3a";
const COMMANDS = ["onboard", "new", "run", "status", "approve", "reject", "merged", "reject-merge", "resume", "cancel", "show", "repos", "roles"];

let fx: Fixture;
beforeAll(async () => {
  fx = await makeFixture({ llm: NO_LLM });
});
afterAll(() => fx.cleanup());

interface Cli {
  code: number;
  out: string;
  err: string;
  all: string;
}
async function cli(args: string[], io: { run?: (d: PipelineDeps, id: string, o: any) => Promise<RunSummary>; env?: NodeJS.ProcessEnv; deps?: PipelineDeps | null } = {}): Promise<Cli> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ...(io.deps === null ? {} : { deps: io.deps ?? fx.deps }),
    ...(io.run ? { run: io.run as any } : {}),
    env: io.env ?? { FAKE_KEY: SECRET, USERNAME: "tester" },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), all: [...out, ...err].join("\n") };
}

const T = (id: string, type: any, payload: Record<string, unknown> = {}, actor: "system" | "human" | "model" = "system") => fx.store.applyTransition(id, type, payload, { actor });
const wo = () => fx.newWorkOrder({ title: "t " + Math.random().toString(36).slice(2, 7) });
const SPEC = { problem: "p", acceptance: [{ id: "AC-1", given: "g", when: "w", then: "t" }], outOfScope: [], affectedAreas: [], openQuestions: [] };

function toSpecApproval(id: string): void {
  T(id, "started");
  T(id, "triage_completed", { kind: "bug", size: "s", route: "single" });
  fx.store.putArtifact(id, "spec", SPEC);
  T(id, "spec_drafted", { specVersion: 1 });
}
function toAwaitingMerge(id: string): void {
  toSpecApproval(id);
  T(id, "spec_approved", { by: "x", specVersion: 1 }, "human");
  T(id, "tests_authored", { testFiles: ["test/a.test.js"] });
  T(id, "plan_validated", { taskCount: 1 });
  T(id, "implementation_completed", { tasks: 1 });
  T(id, "integration_passed");
  T(id, "review_passed");
  T(id, "delivered", { branch: `factory-delivery/${id}`, headSha: "abc123" });
}
const state = (id: string) => fx.store.getWorkOrder(id)!.state;
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe("usage", () => {
  it("help lists every command and exits 0", async () => {
    const r = await cli(["help"]);
    expect(r.code).toBe(0);
    for (const c of COMMANDS) expect(r.out, c).toContain(`intent ${c}`);
    expect(r.out).toContain("--data-dir");
  });

  it("no command / unknown command / unknown flag / missing args -> exit 2 with usage", async () => {
    for (const args of [[], ["frobnicate"], ["status", "--nope"], ["approve"], ["new", "--repo", "client"], ["new", "--repo", "client", "--title", "t"], ["run"], ["show"], ["onboard"], ["resume"], ["cancel"], ["merged"]]) {
      const r = await cli(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err.length).toBeGreaterThan(0);
      expect(r.err, args.join(" ")).not.toMatch(/\n\s+at /); // no stack trace
    }
    const none = await cli([]);
    for (const c of COMMANDS) expect(none.err).toContain(`intent ${c}`);
  });
});

describe("new -> status -> show", () => {
  it("creates a work order for an onboarded repo and shows it", async () => {
    const r = await cli(["new", "--repo", "client", "--title", "Fix slugify", "--intent", "punctuation must be stripped", "--ref", "PROJ-1"]);
    expect(r.code).toBe(0);
    const id = /wo_[0-9a-f]{12}/.exec(r.out)?.[0];
    expect(id).toBeTruthy();
    const w = fx.store.getWorkOrder(id!)!;
    expect(w.state).toBe("created");
    expect(w.source).toEqual({ adapter: "intent", ref: "PROJ-1" });
    expect(w.repoId).toBe("client");
    expect(r.out).toContain(`intent run ${id}`);

    const table = await cli(["status"]);
    expect(table.code).toBe(0);
    expect(table.out).toContain(id!);
    expect(table.out).toContain("created");
    expect(table.out).toContain("Fix slugify");

    const detail = await cli(["status", id!]);
    expect(detail.code).toBe(0);
    expect(detail.out).toContain("created");
    expect(detail.out).toContain("client");
    expect(detail.out).toMatch(/tokens/i);

    const show = await cli(["show", id!]);
    expect(show.code).toBe(0);
    expect(show.out).toContain("punctuation must be stripped");
    expect(show.out).toContain("Fix slugify");
  });

  it("reads the intent from --intent-file", async () => {
    const f = path.join(fx.root, "intent.txt");
    fs.writeFileSync(f, "from a file: do the thing\n");
    const r = await cli(["new", "--repo", "client", "--title", "From file", "--intent-file", f]);
    expect(r.code).toBe(0);
    const id = /wo_[0-9a-f]{12}/.exec(r.out)![0];
    expect(fx.store.getWorkOrder(id)!.intent).toContain("from a file: do the thing");
  });

  it("refuses a repo that is not onboarded, with a clear message and no stack", async () => {
    const before = fx.store.listWorkOrders().length;
    const r = await cli(["new", "--repo", "ghost", "--title", "t", "--intent", "i"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/ghost/);
    expect(r.err).toMatch(/not onboarded/);
    expect(r.err).not.toMatch(/\n\s+at /);
    expect(fx.store.listWorkOrders().length).toBe(before);
  });

  it("status table truncates long titles and has a 'needs' column; unknown wo is a one-line error", async () => {
    const a = fx.newWorkOrder({ title: "X".repeat(200) });
    const b = wo();
    toSpecApproval(b.id);
    const c = wo();
    T(c.id, "started");
    T(c.id, "escalate", { reason: "boom" });
    const d = wo();
    T(d.id, "started");
    const r = await cli(["status"]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("X".repeat(100));
    const row = (id: string) => r.out.split("\n").find((l) => l.includes(id))!;
    expect(row(b.id)).toMatch(/human/);
    expect(row(c.id)).toMatch(/escalated/);
    expect(row(d.id)).toMatch(/running/);
    expect(row(a.id)).toBeTruthy();
    expect(r.out).toMatch(/needs/i);

    const miss = await cli(["status", "wo_doesnotexist"]);
    expect(miss.code).toBe(1);
    expect(miss.err.trim().split("\n")).toHaveLength(1);
    expect(miss.err).toContain("wo_doesnotexist");
  });

  it("status detail shows escalation reason, latest event, usage, artifacts", async () => {
    const w = wo();
    T(w.id, "started");
    fx.store.putArtifact(w.id, "triage", { kind: "bug" });
    fx.store.recordAttempt({ woId: w.id, taskId: "triage", candidateId: "m1", model: "fake/coder-a", status: "passed", tokensIn: 123, tokensOut: 45, usd: 0.5 });
    T(w.id, "escalate", { reason: "gates failed repeatedly" });
    const r = await cli(["status", w.id]);
    expect(r.out).toContain("escalated");
    expect(r.out).toContain("gates failed repeatedly");
    expect(r.out).toContain("escalate"); // latest event
    expect(r.out).toContain("123");
    expect(r.out).toContain("45");
    expect(r.out).toContain("0.5");
    expect(r.out).toContain("triage");
  });

  it("show: events table, artifacts list (no body), attempts; --json is parseable and includes bodies", async () => {
    const w = wo();
    toSpecApproval(w.id);
    fx.store.recordAttempt({ woId: w.id, taskId: "T1", candidateId: "c1", model: "fake/coder-a", status: "passed", tokensIn: 10, tokensOut: 5, usd: 0.01 });
    const plain = await cli(["show", w.id, "--events", "--artifacts", "--attempts"]);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("spec_drafted");
    expect(plain.out).toContain("started");
    expect(plain.out).toMatch(/spec\b.*\b1\b/);
    expect(plain.out).not.toContain('"problem"'); // body only with --json
    expect(plain.out).toContain("T1");
    expect(plain.out).toContain("fake/coder-a");

    const j = await cli(["show", w.id, "--events", "--artifacts", "--attempts", "--json"]);
    expect(j.code).toBe(0);
    const parsed = JSON.parse(j.out);
    expect(parsed.workOrder.id).toBe(w.id);
    expect(parsed.events.map((e: any) => e.type)).toEqual(["started", "triage_completed", "spec_drafted"]);
    expect(parsed.artifacts[0].body.problem).toBe("p");
    expect(parsed.attempts[0].taskId).toBe("T1");

    const only = JSON.parse((await cli(["show", w.id, "--json"])).out);
    expect(only.workOrder.state).toBe("awaiting_spec_approval");
    expect(only.events).toBeUndefined();

    const s = JSON.parse((await cli(["status", "--json"])).out);
    expect(Array.isArray(s)).toBe(true);
    expect(s.length).toBeGreaterThan(0);
  });
});

describe("approve / reject", () => {
  it("approve is illegal outside the two approval gates and names the real state", async () => {
    const w = wo();
    const r = await cli(["approve", w.id]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("created");
    expect(state(w.id)).toBe("created");

    T(w.id, "started");
    const r2 = await cli(["approve", w.id]);
    expect(r2.code).toBe(1);
    expect(r2.err).toContain("triage");
    const r3 = await cli(["reject", w.id, "--feedback", "no"]);
    expect(r3.code).toBe(1);
    expect(r3.err).toContain("triage");
    expect(fx.store.listEvents(w.id).map((e) => e.type)).toEqual(["started"]);
  });

  it("approve in awaiting_spec_approval passes the LATEST spec version, actor human, --by default from env", async () => {
    const w = wo();
    T(w.id, "started");
    T(w.id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    fx.store.putArtifact(w.id, "spec", SPEC);
    T(w.id, "spec_drafted", { specVersion: 1 });
    T(w.id, "spec_rejected", { by: "h", feedback: "again" }, "human");
    fx.store.putArtifact(w.id, "spec", { ...SPEC, problem: "p2" });
    T(w.id, "spec_drafted", { specVersion: 2 });

    const r = await cli(["approve", w.id]);
    expect(r.code).toBe(0);
    expect(state(w.id)).toBe("test_authoring");
    const ev = fx.store.listEvents(w.id).at(-1)!;
    expect(ev.type).toBe("spec_approved");
    expect(ev.actor).toBe("human");
    expect(ev.payload).toEqual({ by: "tester", specVersion: 2 });
  });

  it("approve --by overrides the name; falls back to 'human' without USERNAME/USER", async () => {
    const a = wo();
    toSpecApproval(a.id);
    expect((await cli(["approve", a.id, "--by", "alice"])).code).toBe(0);
    expect(fx.store.listEvents(a.id).at(-1)!.payload.by).toBe("alice");
    const b = wo();
    toSpecApproval(b.id);
    expect((await cli(["approve", b.id], { env: {} })).code).toBe(0);
    expect(fx.store.listEvents(b.id).at(-1)!.payload.by).toBe("human");
  });

  it("reject requires non-empty feedback (exit 2, nothing recorded); with feedback it redrafts", async () => {
    const w = wo();
    toSpecApproval(w.id);
    for (const args of [["reject", w.id], ["reject", w.id, "--feedback", "   "], ["reject", w.id, "--feedback", ""]]) {
      const r = await cli(args);
      expect(r.code, args.join("|")).toBe(2);
      expect(r.err).toMatch(/feedback/i);
    }
    expect(state(w.id)).toBe("awaiting_spec_approval");
    const ok = await cli(["reject", w.id, "--feedback", "AC-2 is missing", "--by", "bob"]);
    expect(ok.code).toBe(0);
    expect(state(w.id)).toBe("spec_drafting");
    const ev = fx.store.listEvents(w.id).at(-1)!;
    expect(ev.type).toBe("spec_rejected");
    expect(ev.actor).toBe("human");
    expect(ev.payload).toEqual({ by: "bob", feedback: "AC-2 is missing" });
  });

  it("approve fails clearly when the spec artifact is missing", async () => {
    const w = wo();
    // reach the gate without an artifact (legal for the store, which does not link event and artifact)
    T(w.id, "started");
    T(w.id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    T(w.id, "spec_drafted", { specVersion: 1 });
    const r = await cli(["approve", w.id]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/spec/i);
    expect(state(w.id)).toBe("awaiting_spec_approval");
  });

  it("decomposition gate: approve -> split; reject -> triage with feedback", async () => {
    const a = wo();
    T(a.id, "started");
    T(a.id, "triage_completed", { kind: "module", size: "xl", route: "decompose" });
    expect(state(a.id)).toBe("awaiting_decomposition_approval");
    // approving needs the proposed decomposition (children are created from it)
    fx.store.putArtifact(a.id, "decomposition", { children: [{ title: "Part one", intent: "Implement the first independent part end to end.", dependsOn: [] }, { title: "Part two", intent: "Implement the second independent part afterwards.", dependsOn: [0] }] });
    expect((await cli(["approve", a.id, "--by", "carol"])).code).toBe(0);
    expect(state(a.id)).toBe("split");
    expect(fx.store.listWorkOrders({}).filter((w) => w.parentId === a.id)).toHaveLength(2);
    expect(fx.store.listEvents(a.id).at(-1)).toMatchObject({ type: "decomposition_approved", actor: "human", payload: { by: "carol" } });

    const b = wo();
    T(b.id, "started");
    T(b.id, "triage_completed", { kind: "module", size: "xl", route: "decompose" });
    expect((await cli(["reject", b.id])).code).toBe(2);
    expect((await cli(["reject", b.id, "--feedback", "too coarse"])).code).toBe(0);
    expect(state(b.id)).toBe("triage");
    expect(fx.store.listEvents(b.id).at(-1)).toMatchObject({ type: "decomposition_rejected", actor: "human", payload: { feedback: "too coarse" } });
  });
});

describe("merged / reject-merge (record only)", () => {
  it("only legal in awaiting_merge", async () => {
    const w = wo();
    toSpecApproval(w.id);
    for (const args of [["merged", w.id], ["reject-merge", w.id, "--feedback", "no"]]) {
      const r = await cli(args);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err).toContain("awaiting_spec_approval");
    }
    expect(state(w.id)).toBe("awaiting_spec_approval");
  });

  it("merged records sha + human", async () => {
    const w = wo();
    toAwaitingMerge(w.id);
    expect(state(w.id)).toBe("awaiting_merge");
    const r = await cli(["merged", w.id, "--sha", "deadbeef", "--by", "dana"]);
    expect(r.code).toBe(0);
    expect(state(w.id)).toBe("done");
    expect(fx.store.listEvents(w.id).at(-1)).toMatchObject({ type: "merged", actor: "human", payload: { by: "dana", sha: "deadbeef" } });
  });

  it("reject-merge needs feedback, then goes back to implementing", async () => {
    const w = wo();
    toAwaitingMerge(w.id);
    expect((await cli(["reject-merge", w.id])).code).toBe(2);
    expect(state(w.id)).toBe("awaiting_merge");
    const r = await cli(["reject-merge", w.id, "--feedback", "needs a test for AC-2"]);
    expect(r.code).toBe(0);
    expect(state(w.id)).toBe("implementing");
    expect(fx.store.listEvents(w.id).at(-1)).toMatchObject({ type: "merge_rejected", actor: "human", payload: { feedback: "needs a test for AC-2" } });
  });
});

describe("resume / cancel", () => {
  it("resume with --to goes to the chosen state; invalid --to is a usage error", async () => {
    const w = wo();
    T(w.id, "started");
    T(w.id, "escalate", { reason: "stuck" });
    expect(state(w.id)).toBe("escalated");
    const bad = await cli(["resume", w.id, "--to", "nowhere"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("nowhere");
    expect(state(w.id)).toBe("escalated");
    const r = await cli(["resume", w.id, "--to", "planning", "--note", "fixed the env", "--by", "erin"]);
    expect(r.code).toBe(0);
    expect(state(w.id)).toBe("planning");
    expect(fx.store.listEvents(w.id).at(-1)).toMatchObject({ type: "resume", actor: "human", payload: { by: "erin", note: "fixed the env", to: "planning" } });
  });

  it("resume without --to returns to the saved state; resume of a non-escalated WO is a one-line error", async () => {
    const w = wo();
    T(w.id, "started");
    const bad = await cli(["resume", w.id]);
    expect(bad.code).toBe(1);
    expect(bad.err.trim().split("\n")).toHaveLength(1);
    T(w.id, "escalate", { reason: "x" });
    expect((await cli(["resume", w.id])).code).toBe(0);
    expect(state(w.id)).toBe("triage");
  });

  it("cancel removes the work order's worktrees + candidate branches but NOT the delivery branch", async () => {
    const w = wo();
    T(w.id, "started");
    const repo = fx.deps.loadRepo("client");
    const cache = ensureRepoCache(repo.sourcePath, fx.paths.cacheRoot, "client");
    const head = refreshRepoCache(cache.path).headSha;
    const wt = createWorktree({ cache: cache.path, workRoot: fx.paths.workRoot, woId: w.id, taskId: "T1", candId: "c1", baseRef: head });
    const delivery = `factory-delivery/${w.id}`;
    git(cache.path, "branch", delivery, head);
    expect(fs.existsSync(wt.path)).toBe(true);
    expect(cachePathFor(fx.deps, "client")).toBe(cache.path);

    const r = await cli(["cancel", w.id, "--reason", "not needed"]);
    expect(r.code).toBe(0);
    expect(state(w.id)).toBe("cancelled");
    expect(fx.store.listEvents(w.id).at(-1)).toMatchObject({ type: "cancel", actor: "human", payload: { reason: "not needed" } });
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(listWorktrees(cache.path).some((x) => x.branch === wt.branch)).toBe(false);
    const branches = git(cache.path, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean);
    expect(branches).not.toContain(wt.branch);
    expect(branches).toContain(delivery);
    expect(r.out).toContain(delivery); // told the human it was kept
  });

  it("cancel still succeeds when there is nothing to clean up (no cache yet); cancelling twice errors in one line", async () => {
    const w = wo();
    const r = await cli(["cancel", w.id]);
    expect(r.code).toBe(0);
    expect(state(w.id)).toBe("cancelled");
    const again = await cli(["cancel", w.id]);
    expect(again.code).toBe(1);
    expect(again.err).not.toMatch(/\n\s+at /);
  });
});

describe("run", () => {
  const summary = (id: string, over: Partial<RunSummary>): RunSummary => ({ woId: id, stoppedBecause: "human_gate", state: "awaiting_spec_approval", steps: [], ...over });

  it("passes owner/maxSteps/stopAt to the runner and prints steps", async () => {
    const w = wo();
    let seen: { id?: string; opts?: any } = {};
    const r = await cli(["run", w.id, "--max-steps", "7", "--stop-at", "planning"], {
      run: async (_d, id, opts) => {
        seen = { id, opts };
        return summary(id, {
          stoppedBecause: "stop_at",
          state: "planning",
          steps: [
            { state: "created", event: "started", ok: true },
            { state: "triage", event: "triage_completed", ok: true },
            { state: "spec_drafting", event: "escalate", ok: false },
          ],
        });
      },
    });
    expect(seen.id).toBe(w.id);
    expect(seen.opts.maxSteps).toBe(7);
    expect(seen.opts.stopAt).toBe("planning");
    expect(typeof seen.opts.owner).toBe("string");
    expect(seen.opts.owner.length).toBeGreaterThan(0);
    expect(r.code).toBe(0);
    for (const s of ["triage_completed", "started", "escalate"]) expect(r.out).toContain(s);
    expect(r.out).toContain("planning");
  });

  it("rejects a bad --max-steps / --stop-at as usage errors without calling the runner", async () => {
    const w = wo();
    let called = 0;
    const run = async (_d: PipelineDeps, id: string) => {
      called++;
      return summary(id, {});
    };
    expect((await cli(["run", w.id, "--max-steps", "abc"], { run })).code).toBe(2);
    expect((await cli(["run", w.id, "--max-steps", "0"], { run })).code).toBe(2);
    expect((await cli(["run", w.id, "--stop-at", "nowhere"], { run })).code).toBe(2);
    expect(called).toBe(0);
  });

  it("awaiting_spec_approval: exit 0 + approve/reject hints", async () => {
    const w = wo();
    const r = await cli(["run", w.id], { run: async (_d, id) => summary(id, {}) });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`intent approve ${w.id}`);
    expect(r.out).toContain(`intent reject ${w.id} --feedback`);
  });

  it("awaiting_decomposition_approval: exit 0 + approve/reject hints", async () => {
    const w = wo();
    const r = await cli(["run", w.id], { run: async (_d, id) => summary(id, { state: "awaiting_decomposition_approval" }) });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`intent approve ${w.id}`);
    expect(r.out).toContain(`intent reject ${w.id} --feedback`);
  });

  it("awaiting_merge: exit 0 + merged/reject-merge hints, and says the factory never merges", async () => {
    const w = wo();
    const r = await cli(["run", w.id], { run: async (_d, id) => summary(id, { state: "awaiting_merge" }) });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`intent merged ${w.id}`);
    expect(r.out).toContain(`intent reject-merge ${w.id} --feedback`);
    expect(r.out).toMatch(/never merges|does not merge|you merge/i);
  });

  it("escalated: exit 1 + reason + resume hint", async () => {
    const w = wo();
    T(w.id, "started");
    T(w.id, "escalate", { reason: "no cross-family reviewer" });
    const r = await cli(["run", w.id], { run: async (_d, id) => summary(id, { stoppedBecause: "escalated", state: "escalated" }) });
    expect(r.code).toBe(1);
    expect(r.out).toContain("no cross-family reviewer");
    expect(r.out).toContain(`intent resume ${w.id}`);
    expect(r.out).toContain("--to");
  });

  it("terminal / max_steps -> 0; not_found / lease_held -> 1 with the message", async () => {
    const w = wo();
    const done = await cli(["run", w.id], { run: async (_d, id) => summary(id, { stoppedBecause: "terminal", state: "done" }) });
    expect(done.code).toBe(0);
    expect(done.out).toContain("done");
    const ms = await cli(["run", w.id], { run: async (_d, id) => summary(id, { stoppedBecause: "max_steps", state: "implementing" }) });
    expect(ms.code).toBe(0);
    expect(ms.out).toMatch(/run again|--max-steps/);
    const nf = await cli(["run", w.id], { run: async (_d, id) => summary(id, { stoppedBecause: "not_found", state: "unknown", message: "no such work order" }) });
    expect(nf.code).toBe(1);
    expect(nf.all).toContain("no such work order");
    const lh = await cli(["run", w.id], { run: async (_d, id) => summary(id, { stoppedBecause: "lease_held", state: "implementing", message: "lease held by pid-9" }) });
    expect(lh.code).toBe(1);
    expect(lh.all).toContain("lease held by pid-9");
  });

  it("a throwing runner becomes a one-line error, exit 1", async () => {
    const w = wo();
    const r = await cli(["run", w.id], {
      run: async () => {
        throw new Error("kaboom");
      },
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("kaboom");
    expect(r.err).not.toMatch(/\n\s+at /);
  });
});

describe("onboard / repos / roles", () => {
  it("--baseline without --approve-host-exec is refused (exit 2), nothing runs, nothing is saved", async () => {
    const r = await cli(["onboard", fx.clientPath, "--repo-id", "baseline-refused", "--baseline"]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--approve-host-exec/);
    expect(r.err).toMatch(/execut|run/i);
    expect(r.err).toMatch(/build|test/i);
    expect(loadRepoConfig(fx.dataDir, "baseline-refused")).toBeUndefined();
    expect(fs.existsSync(path.join(fx.dataDir, "tmp"))).toBe(false); // baseline snapshots live in <dataDir>/tmp
  });

  it("approve-host-exec records who/when; --revoke withdraws; repos lists the status; onboard --approve-host-exec records it", async () => {
    const r0 = await cli(["onboard", fx.clientPath, "--repo-id", "hx-repo"]);
    expect(r0.code).toBe(0);
    expect(r0.out).toMatch(/host execution: NOT approved/);
    expect((await cli(["repos"])).out).toMatch(/hx-repo.*NO/);
    const a = await cli(["approve-host-exec", "hx-repo", "--by", "zed"]);
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/approved for hx-repo by zed/);
    expect(loadRepoConfig(fx.dataDir, "hx-repo")!.hostExec).toMatchObject({ approved: true, by: "zed" });
    expect((await cli(["repos"])).out).toMatch(/hx-repo.*yes/);
    const rv = await cli(["approve-host-exec", "hx-repo", "--revoke", "--by", "zed"]);
    expect(rv.out).toMatch(/REVOKED/);
    expect(loadRepoConfig(fx.dataDir, "hx-repo")!.hostExec?.approved).toBe(false);
    expect((await cli(["approve-host-exec", "no-such-repo"])).code).toBe(1);
    const o = await cli(["onboard", fx.clientPath, "--repo-id", "hx-repo2", "--approve-host-exec"]);
    expect(o.out).toMatch(/host execution: approved by tester/);
    expect(loadRepoConfig(fx.dataDir, "hx-repo2")!.hostExec?.by).toBe("tester");
  });

  it("onboards the fixture client repo by detection only", async () => {
    const r = await cli(["onboard", fx.clientPath, "--repo-id", "client2"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("client2");
    expect(r.out).toMatch(/stack/i);
    expect(r.out).toMatch(/test/);
    expect(r.out).toMatch(/baseline was not run/);
    const cfg = loadRepoConfig(fx.dataDir, "client2")!;
    expect(cfg.commands.test?.baseline).toBe("not_run");
    expect(fs.existsSync(path.join(fx.dataDir, "tmp"))).toBe(false);
  });

  it("onboard a missing path is a one-line error", async () => {
    const r = await cli(["onboard", path.join(fx.root, "does-not-exist"), "--repo-id", "nope"]);
    expect(r.code).toBe(1);
    expect(r.err).not.toMatch(/\n\s+at /);
  });

  it("repos lists onboarded repos; --data-dir works before and after the command without injected deps", async () => {
    const a = await cli(["repos"]);
    expect(a.code).toBe(0);
    expect(a.out).toContain("client");
    for (const args of [["--data-dir", fx.dataDir, "repos"], ["repos", "--data-dir", fx.dataDir]]) {
      const r = await cli(args, { deps: null });
      expect(r.code, args.join(" ")).toBe(0);
      expect(r.out).toContain("client");
    }
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "intent-empty-"));
    try {
      const r = await cli(["repos", "--data-dir", empty], { deps: null });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/no repos|none/i);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("roles prints model ids per role and warnings, never keys or env values", async () => {
    const r = await cli(["roles"]);
    expect(r.code).toBe(0);
    for (const role of ["triage", "spec", "testAuthor", "planner", "coder", "reviewer"]) expect(r.out).toContain(role);
    expect(r.out).toContain("fake/coder-a");
    expect(r.out).toContain("fake/reviewer-m");
    expect(r.all).not.toContain(SECRET);
  });
});

describe("secrets", () => {
  it("API key values from the environment never appear in any output", async () => {
    const w = wo();
    toAwaitingMerge(w.id);
    const runs: string[][] = [
      ["help"],
      ["status"],
      ["status", w.id],
      ["show", w.id, "--events", "--artifacts", "--attempts", "--json"],
      ["show", w.id, "--events", "--artifacts", "--attempts"],
      ["repos"],
      ["roles"],
      ["approve", w.id],
      ["approve"],
      ["frobnicate"],
      ["new", "--repo", "ghost", "--title", "t", "--intent", "i"],
    ];
    for (const args of runs) {
      const r = await cli(args);
      expect(r.all, args.join(" ")).not.toContain(SECRET);
    }
    const r = await cli(["run", w.id], { run: async (_d, id) => ({ woId: id, stoppedBecause: "human_gate", state: "awaiting_merge", steps: [] }) });
    expect(r.all).not.toContain(SECRET);
  });
});

describe("buildDeps", () => {
  const llmExists = fs.existsSync(path.join(import.meta.dirname, "..", "src", "pipeline", "llm.ts"));
  it.skipIf(!llmExists)("builds real deps offline against a temp data dir with a minimal models file", async () => {
    const { buildDeps } = await import("../src/pipeline/deps.ts");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intent-deps-"));
    let deps: PipelineDeps | undefined;
    try {
      const modelsFile = path.join(dir, "models.json");
      fs.writeFileSync(
        modelsFile,
        JSON.stringify({
          providers: { p: { baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "FAKE_KEY" } },
          candidates: [{ provider: "p", id: "m1", family: "qwen", verified: true }],
        }),
      );
      const dataDir = path.join(dir, "data");
      deps = await buildDeps({ dataDir, modelsFile, env: { FAKE_KEY: SECRET } });
      expect(deps.paths.dataDir).toBe(path.resolve(dataDir));
      expect(deps.paths.cacheRoot).toBe(path.join(path.resolve(dataDir), "cache"));
      expect(deps.paths.workRoot).toBe(path.join(path.resolve(dataDir), "work"));
      expect(deps.paths.agentDir).toBe(path.join(path.resolve(dataDir), "agent"));
      expect(fs.existsSync(path.join(dataDir, "factory.db"))).toBe(true);
      expect(deps.models.candidates[0]!.id).toBe("m1");
      expect(deps.config.bestOfN).toBe(3); // defaults when config/pipeline.json is absent
      expect(() => deps!.loadRepo("nope")).toThrow(/not onboarded/);
      const created = deps.store.createWorkOrder({ repoId: "r", title: "t", intent: "i" });
      expect(deps.store.getWorkOrder(created.id)?.state).toBe("created");
      expect(deps.now()).toBeInstanceOf(Date);
      // an unresolvable model is a WorkerResult, not an exception
      const res = await deps.worker(
        { id: "t1", cwd: dir, goal: "g", filesWhitelist: ["a"], budget: { maxTurns: 1, maxTokens: 1, timeoutMs: 1000 } },
        { provider: "p", id: "does-not-exist" },
        { agentDir: deps.paths.agentDir },
      );
      expect(res.status).toBe("error");
      expect(res.failure).toBe("model_not_found");
      expect(JSON.stringify(res)).not.toContain(SECRET);
    } finally {
      deps?.store.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
