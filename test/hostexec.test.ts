import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runShell } from "../src/eval/gitutil.ts";
import { collectCases } from "../src/eval/mine.ts";
import { runEval } from "../src/eval/run.ts";
import {
  HostExecRefused,
  approveHostExec,
  assertHostExecApproved,
  assertHostExecFlag,
  isHostExecApproved,
  loadRepoConfig,
  onboardRepo,
  revokeHostExec,
} from "../src/onboard/index.ts";
import { loadApprovedRepo } from "../src/pipeline/deps.ts";
import { RepoConfigSchema } from "../src/schemas/index.ts";
import { runWorkOrder } from "../src/pipeline/orchestrator.ts";
import { buildRepo } from "./eval-fixture.ts";
import { fakeWorker, makeFixture } from "./helpers/pipelineFixture.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory hostexec test "));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
function client(): string {
  const dir = path.join(tmp, `c${++n}`, "client repo");
  buildRepo(dir, [{ msg: "init", files: { "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }) + "\n", "a.js": "export const a = 1;\n" } }]);
  return dir;
}
const dataDir = () => fs.mkdtempSync(path.join(tmp, "data "));
const ran: string[] = [];
const recordingRun = (cmd: string) => (ran.push(cmd), { code: 0, timedOut: false, tail: "", ms: 1 });

describe("host-exec approval: schema + store", () => {
  it("hostExec is optional (old repo.json files stay valid) and round-trips", async () => {
    const data = dataDir();
    const cfg = await onboardRepo({ sourcePath: client(), repoId: "r1", dataDir: data });
    expect(cfg.hostExec).toBeUndefined();
    expect(isHostExecApproved(cfg)).toBe(false);
    const approved = approveHostExec(data, "r1", "alice", () => new Date("2026-12-10T10:00:00Z"));
    expect(approved.hostExec).toEqual({ approved: true, by: "alice", at: "2026-12-10T10:00:00.000Z" });
    expect(RepoConfigSchema.parse(JSON.parse(fs.readFileSync(path.join(data, "repos", "r1", "repo.json"), "utf8"))).hostExec?.by).toBe("alice");
    expect(isHostExecApproved(loadRepoConfig(data, "r1"))).toBe(true);
  });

  it("revoke withdraws it; approving an un-onboarded repo is an error", async () => {
    const data = dataDir();
    await onboardRepo({ sourcePath: client(), repoId: "r2", dataDir: data, approveHostExec: { by: "bob" } });
    expect(loadRepoConfig(data, "r2")!.hostExec?.by).toBe("bob");
    revokeHostExec(data, "r2", "bob");
    expect(isHostExecApproved(loadRepoConfig(data, "r2"))).toBe(false);
    expect(() => approveHostExec(data, "ghost", "x")).toThrow(/not onboarded/);
  });

  it("re-onboarding keeps an earlier approval; an explicit approval records who", async () => {
    const data = dataDir();
    const src = client();
    await onboardRepo({ sourcePath: src, repoId: "r3", dataDir: data, approveHostExec: { by: "carol" } });
    const again = await onboardRepo({ sourcePath: src, repoId: "r3", dataDir: data });
    expect(again.hostExec?.approved).toBe(true);
    expect(again.hostExec?.by).toBe("carol");
  });
});

describe("every path that runs client code refuses an unapproved repo", () => {
  it("path 1 - onboarding baseline: refused before anything runs or is saved", async () => {
    const data = dataDir();
    ran.length = 0;
    await expect(onboardRepo({ sourcePath: client(), repoId: "p1", dataDir: data, runBaseline: true, run: recordingRun })).rejects.toBeInstanceOf(HostExecRefused);
    expect(ran).toEqual([]);
    expect(loadRepoConfig(data, "p1")).toBeUndefined();
    expect(fs.existsSync(path.join(data, "tmp"))).toBe(false);
  });

  it("path 1b - baseline is allowed once approved (flag, or an earlier approval)", async () => {
    const data = dataDir();
    const src = client();
    ran.length = 0;
    const c = await onboardRepo({ sourcePath: src, repoId: "p1b", dataDir: data, runBaseline: true, approveHostExec: true, run: recordingRun });
    expect(c.hostExec?.approved).toBe(true);
    expect(ran.length).toBeGreaterThan(0);
    ran.length = 0;
    await onboardRepo({ sourcePath: src, repoId: "p1b", dataDir: data, runBaseline: true, run: recordingRun }); // earlier approval is enough
    expect(ran.length).toBeGreaterThan(0);
  });

  it("path 2 - pipeline stages (gates, worker bash, tests): loadApprovedRepo refuses; approval opens it; unknown repo is a clear error", async () => {
    const data = dataDir();
    await onboardRepo({ sourcePath: client(), repoId: "p2", dataDir: data });
    expect(() => loadApprovedRepo(data, "p2")).toThrow(HostExecRefused);
    expect(() => loadApprovedRepo(data, "p2")).toThrow(/intent approve-host-exec p2/);
    approveHostExec(data, "p2", "dana");
    expect(loadApprovedRepo(data, "p2").repoId).toBe("p2");
    revokeHostExec(data, "p2", "dana");
    expect(() => loadApprovedRepo(data, "p2")).toThrow(HostExecRefused);
    expect(() => loadApprovedRepo(data, "nope")).toThrow(/not onboarded/);
  });

  it("path 2b - a work order on an unapproved repo escalates at its first stage; no stage, model or worker ever runs", async () => {
    const worker = fakeWorker(() => null);
    const f = await makeFixture({ worker });
    try {
      f.deps.loadRepo = (id) => loadApprovedRepo(f.dataDir, id);
      const wo = f.newWorkOrder();
      const r = await runWorkOrder(f.deps, wo.id, { owner: "t" });
      expect(r.stoppedBecause).toBe("escalated");
      const now = f.store.getWorkOrder(wo.id)!;
      expect(now.escalationReason).toMatch(/refusing to run work orders.*host-execution approval/);
      expect(f.store.listAttempts(wo.id)).toHaveLength(0);
      expect(worker.calls).toHaveLength(0);
      approveHostExec(f.dataDir, "client", "tester");
      expect(loadApprovedRepo(f.dataDir, "client").hostExec?.by).toBe("tester");
    } finally {
      f.cleanup();
    }
  });

  it("path 3 - eval mining: refused without the flag, before any git or shell work", async () => {
    await expect(collectCases({ repo: path.join(tmp, "does-not-exist") })).rejects.toBeInstanceOf(HostExecRefused);
    // with the flag it proceeds far enough to notice the missing repo instead
    await expect(collectCases({ repo: path.join(tmp, "does-not-exist"), approveHostExec: true })).rejects.toThrow(/not a git repository/);
  });

  it("path 4 - eval runs (worker + ground-truth tests): refused without the flag, before creating anything", async () => {
    const outDir = path.join(tmp, "eval-out-refused");
    await expect(runEval({ cases: [], cfg: { providers: {}, candidates: [] } as never, outDir, repeats: 1, concurrency: 1 })).rejects.toBeInstanceOf(HostExecRefused);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("assert helpers carry an actionable message", () => {
    expect(() => assertHostExecApproved({ repoId: "x" }, "do a thing")).toThrow(/refusing to do a thing.*no sandbox/);
    expect(() => assertHostExecFlag(false, "mine")).toThrow(/--approve-host-exec/);
    expect(() => assertHostExecFlag(true, "mine")).not.toThrow();
  });
});

describe("pinned host mitigations (F9)", () => {
  it("no secret-looking env var reaches a command run via runShell (real child process dumps its env)", () => {
    const secrets = {
      NVIDIA_API_KEY: "s-nvidia",
      OPENROUTER_API_KEY: "s-or",
      GITHUB_TOKEN: "s-gh",
      GH_TOKEN: "s-gh2",
      JIRA_API_TOKEN: "s-jira",
      NPM_TOKEN: "s-npm",
      AWS_SECRET_ACCESS_KEY: "s-aws",
      MY_SECRET: "s-my",
      DB_PASSWORD: "s-db",
    };
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(secrets)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      const script = path.join(tmp, "dump-env.cjs");
      const dump = path.join(tmp, "env-dump.json");
      // write to a file: stdout/stderr of the child can carry unrelated node warnings
      fs.writeFileSync(script, `require("node:fs").writeFileSync(process.argv[2], JSON.stringify(process.env));`);
      const r = runShell(`node "${script}" "${dump}"`, tmp, 30_000);
      expect(r.code).toBe(0);
      const raw = fs.readFileSync(dump, "utf8");
      const env = JSON.parse(raw) as Record<string, string>;
      for (const k of Object.keys(secrets)) expect(env[k], k).toBeUndefined();
      for (const v of Object.values(secrets)) expect(raw).not.toContain(v);
      expect(env.PATH ?? env.Path).toBeTruthy(); // ordinary variables survive
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
