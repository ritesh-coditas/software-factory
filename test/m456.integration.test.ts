import { afterEach, describe, expect, it } from "vitest";
import { startDashboard } from "../src/dashboard/server.ts";
import { runCli } from "../src/intent.ts";
import { blockedWorkOrders, readyWorkOrders } from "../src/pipeline/children.ts";
import { runWorkOrder } from "../src/pipeline/orchestrator.ts";
import { fakeWorker, makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { scriptedTransport, type Rule } from "./helpers/scriptedTransport.ts";

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});
async function fx(rules: Rule[]): Promise<Fixture> {
  const f = await makeFixture({ transport: scriptedTransport(rules), worker: fakeWorker(() => null) });
  fixtures.push(f);
  return f;
}
async function cli(f: Fixture, argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { deps: f.deps, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const SPEC = {
  problem: "slugify keeps punctuation.",
  acceptance: [{ id: "AC-1", given: "the text 'Hello, World!!'", when: "slugify is called", then: "it returns 'hello-world'" }],
  outOfScope: [],
  affectedAreas: ["src/slug.js"],
  openQuestions: [],
};

describe("M4-M6 integration (offline)", () => {
  it("M5: module intent -> decomposition gate -> approve creates children -> only the unblocked child runs", async () => {
    const kids = {
      children: [
        { title: "Slug punctuation", intent: "Make slugify strip punctuation characters from its input and collapse dashes.", dependsOn: [] },
        { title: "Slug unicode", intent: "After punctuation handling exists, make slugify transliterate accented letters to ASCII.", dependsOn: [0] },
      ],
    };
    const f = await fx([
      { role: "triage", replies: [{ kind: "module", size: "l", route: "decompose", rationale: "two parts" }, { kind: "bug", size: "xs", route: "single", rationale: "small" }] },
      { role: "decompose", replies: [kids] },
      { role: "spec", replies: [SPEC] },
    ]);
    const parent = f.newWorkOrder({ title: "Improve slugify", intent: "Improve slugify: strip punctuation and also transliterate accents." });
    const r = await runWorkOrder(f.deps, parent.id, { owner: "t" });
    expect(r.stoppedBecause).toBe("human_gate");
    expect(f.store.getWorkOrder(parent.id)!.state).toBe("awaiting_decomposition_approval");
    expect(f.store.getArtifact(parent.id, "decomposition")).toBeTruthy();

    const ap = await cli(f, ["approve", parent.id]);
    expect(ap.code, ap.err).toBe(0);
    expect(ap.out).toContain("created 2 child work order");
    expect(f.store.getWorkOrder(parent.id)!.state).toBe("split");

    const ch = await cli(f, ["children", parent.id]);
    expect(ch.code).toBe(0);
    expect(ch.out).toContain("Slug punctuation");
    expect(ch.out).toContain("blocked");

    const ready = readyWorkOrders(f.deps, { parentId: parent.id });
    expect(ready.map((w) => w.title)).toEqual(["Slug punctuation"]);
    expect(blockedWorkOrders(f.deps, { parentId: parent.id })).toHaveLength(1);

    const rr = await cli(f, ["run-ready", "--parent", parent.id]);
    expect(rr.code, rr.err).toBe(0);
    const [c0, c1] = f.store.listWorkOrders({}).filter((w) => w.parentId === parent.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const states = [c0!, c1!].map((w) => f.store.getWorkOrder(w.id)!.state).sort();
    expect(states).toEqual(["awaiting_spec_approval", "created"]);
  }, 120_000);

  it("M6: escalation stores a human report artifact, shown by `intent show`", async () => {
    const f = await fx([
      { role: "triage", replies: [{ kind: "bug", size: "xs", route: "single", rationale: "x" }] },
      { role: "spec", replies: [{ ...SPEC, openQuestions: ["Should unicode letters be kept?"] }] },
    ]);
    const wo = f.newWorkOrder();
    const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
    expect(r.stoppedBecause).toBe("escalated");
    const esc = f.store.getArtifact<{ markdown: string; labels: string[]; suggestedActions: string[] }>(wo.id, "escalation")!.body;
    expect(esc.labels).toContain("needs-human");
    expect(esc.suggestedActions.join("\n")).toContain("intent resume");
    const show = await cli(f, ["show", wo.id]);
    expect(show.out).toContain("unicode");
  }, 120_000);

  it("M4: dashboard serves the work orders read-only and never leaks env secrets", async () => {
    process.env.FAKE_KEY = "sk-supersecretvalue0123456789";
    const f = await fx([{ role: "triage", replies: [{ kind: "bug", size: "xs", route: "single", rationale: "x" }] }, { role: "spec", replies: [SPEC] }]);
    const wo = f.newWorkOrder();
    await runWorkOrder(f.deps, wo.id, { owner: "t" });
    const d = await startDashboard(f.deps, { port: 0 });
    try {
      const list = await (await fetch(`${d.url}/api/work-orders`)).text();
      expect(list).toContain(wo.id);
      expect(list).toContain("awaiting_spec_approval");
      const page = await fetch(`${d.url}/`);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("<table");
      const post = await fetch(`${d.url}/api/work-orders/${wo.id}/approve`, { method: "POST", headers: { "X-Factory-Action": "1" } });
      expect(post.status).toBe(405); // read-only by default
      expect(list + html).not.toContain("supersecretvalue");
    } finally {
      await d.close();
      delete process.env.FAKE_KEY;
    }
  }, 120_000);

  it("CLI: sync/dashboard/run-ready usage errors are clean (exit 2, no secrets accepted on argv)", async () => {
    const f = await fx([]);
    expect((await cli(f, ["sync", "--repo", "client"])).code).toBe(2);
    expect((await cli(f, ["sync", "--repo", "client", "--token-env", "T"])).err).toContain("exactly one");
    expect((await cli(f, ["sync", "--repo", "client", "--token-env", "T", "--github", "not-a-repo"])).code).toBe(2);
    expect((await cli(f, ["run-ready", "--max", "x"])).code).toBe(2);
    expect((await cli(f, ["dashboard", "--port", "99999"])).code).toBe(2);
  });
});
