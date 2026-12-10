import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanTicket, isTestPath, loadCases, saveCases, type EvalCase } from "../src/eval/cases.ts";
import { gitBuf, snapshotRepo } from "../src/eval/gitutil.ts";
import { buildWhitelist, collectCases, listCandidates } from "../src/eval/mine.ts";
import { clusterBootstrapCI, renderEvalMarkdown, summarizeEval } from "../src/eval/report.ts";
import { runEval } from "../src/eval/run.ts";
import { detectTestCommands, renderTestCmd } from "../src/eval/testcmd.ts";
import { ModelsConfigSchema } from "../src/models/registry.ts";
import { mockConfig, startMockServer, type MockServer } from "../src/spike/mock-server.ts";
import { buildRepo, HISTORY, NOTEST_HISTORY, PYTEST_HISTORY, VITEST_HISTORY } from "./eval-fixture.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-eval-test-"));
let repo: string;
let shas: string[];
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeAll(() => {
  repo = path.join(tmp, "hist");
  shas = buildRepo(repo, HISTORY);
});

const gitStatus = (d: string) => execFileSync("git", ["status", "--porcelain"], { cwd: d, encoding: "utf8" });

describe("helpers", () => {
  it("isTestPath", () => {
    for (const p of ["test/a.js", "src/__tests__/a.ts", "a/b.test.ts", "pkg/foo_test.go", "tests/test_x.py", "x/test_y.py", "src/Foo.spec.js", "app/FooTest.java", "e2e/fixtures/data.json"]) expect(isTestPath(p), p).toBe(true);
    for (const p of ["src/a.js", "lib/testing_utils.ts", "README.md", "src/contest.js"]) expect(isTestPath(p), p).toBe(false);
  });
  it("cleanTicket drops trailers, PR numbers, issue-closers and shas", () => {
    const t = cleanTicket("fix: clamp wrong (#34)", "clamp(5,0,3) must be 3 see abcdef1234567.\n\nFixes #12\nSigned-off-by: A <a@b.c>\nCo-authored-by: B");
    expect(t).toContain("fix: clamp wrong");
    expect(t).toContain("must be 3");
    expect(t).not.toMatch(/Signed-off|Co-authored|#34|#12|abcdef/);
  });
  it("buildWhitelist: dirs vs files", () => {
    expect(buildWhitelist(["src/a/x.js", "src/a/y.js", "top.js"], "dirs").sort()).toEqual(["src/a/**", "top.js"]);
    expect(buildWhitelist(["src/a/x.js"], "files")).toEqual(["src/a/x.js"]);
  });
  it("renderTestCmd quotes paths with spaces and handles missing {files}", () => {
    expect(renderTestCmd("node --test {files}", ["a/b.js", "c d/e.js"])).toBe('node --test a/b.js "c d/e.js"');
    expect(renderTestCmd("go test ./...", ["x"])).toBe("go test ./...");
  });
  it("detectTestCommands: node:test / vitest / pytest / unknown", () => {
    expect(detectTestCommands(repo, "HEAD")?.stack).toBe("node/node:test");
    const mk = (n: string, h: typeof VITEST_HISTORY) => {
      const d = path.join(tmp, n);
      buildRepo(d, h);
      return detectTestCommands(d, "HEAD");
    };
    expect(mk("vt", VITEST_HISTORY)?.targeted).toBe("npx vitest run {files}");
    expect(mk("py", PYTEST_HISTORY)?.stack).toBe("python/pytest");
    expect(mk("none", NOTEST_HISTORY)).toBeUndefined();
  });
  it("cluster bootstrap: constant data gives a degenerate CI; deterministic; wide for mixed data", () => {
    expect(clusterBootstrapCI([1, 1, 1, 1])).toEqual([1, 1]);
    expect(clusterBootstrapCI([0, 1, 0, 1, 1])).toEqual(clusterBootstrapCI([0, 1, 0, 1, 1]));
    const [lo, hi] = clusterBootstrapCI([0, 1, 0, 1, 1, 0, 0, 1]);
    expect(hi - lo).toBeGreaterThan(0.3);
  });
});

describe("static mining (no code execution)", () => {
  it("keeps the two real fixes and rejects every decoy for the right reason", () => {
    const { candidates, rejected } = listCandidates({ repo, scan: 50, maxSrcFiles: 4, maxSrcLines: 200, includeFeatures: false });
    expect(candidates.map((c) => c.subject)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^fix slug leaving/), expect.stringMatching(/^fix: clamp returns/), expect.stringMatching(/^fix: add regression test/)]),
    );
    const reasonFor = (subj: RegExp) => rejected.find((r) => subj.test(r.subject))?.reason ?? "";
    expect(reasonFor(/^add multiply/)).toMatch(/does not look like a bug fix/);
    expect(reasonFor(/^fix typo in readme/)).toMatch(/no test code/);
    expect(reasonFor(/^fix: bump engines/)).toMatch(/manifest/);
    expect(reasonFor(/^wip/)).toMatch(/too short/);
    expect(reasonFor(/^init project/)).toMatch(/root commit/);
  });
  it("--include-features admits the feature commit", () => {
    const { candidates } = listCandidates({ repo, scan: 50, maxSrcFiles: 4, maxSrcLines: 200, includeFeatures: true });
    expect(candidates.some((c) => /^add multiply/.test(c.subject))).toBe(true);
  });
  it("size caps apply", () => {
    const { rejected } = listCandidates({ repo, scan: 50, maxSrcFiles: 4, maxSrcLines: 1, includeFeatures: false });
    expect(rejected.some((r) => /source diff too large/.test(r.reason))).toBe(true);
  });
});

describe("snapshotRepo", () => {
  it("is history-free (fix unreachable), faithful to the base tree, and leaves the source repo untouched", () => {
    const before = gitStatus(repo);
    const fix = shas[2]!;
    const dest = path.join(tmp, "snap");
    snapshotRepo(repo, shas[1]!, dest);
    expect(execFileSync("git", ["rev-list", "--all", "--count"], { cwd: dest, encoding: "utf8" }).trim()).toBe("1");
    expect(() => execFileSync("git", ["cat-file", "-e", fix], { cwd: dest, stdio: "ignore" })).toThrow();
    expect(fs.readFileSync(path.join(dest, "src/math.js"), "utf8")).toContain("Math.max(max, Math.min(min, v))"); // still buggy
    expect(fs.existsSync(path.join(dest, "test/clamp.test.js"))).toBe(false); // hidden test absent
    expect(gitStatus(dest)).toBe("");
    expect(gitStatus(repo)).toBe(before);
    // node_modules junk never shows up as a worker change
    fs.mkdirSync(path.join(dest, "node_modules/x"), { recursive: true });
    fs.writeFileSync(path.join(dest, "node_modules/x/i.js"), "1");
    expect(gitStatus(dest)).toBe("");
  });
});

describe("collect → run → report (offline, real git + real pi + scripted mock models)", () => {
  let cases: EvalCase[];
  let server: MockServer;

  beforeAll(async () => {
    const res = await collectCases({ repo, approveHostExec: true, limit: 10, scan: 50, workDir: path.join(tmp, "collect-work") });
    cases = res.cases;
    server = await startMockServer({
      custom: ({ messages, step, model }) => {
        const user = JSON.stringify(messages.find((m) => m.role === "user")?.content ?? "");
        const c = cases.find((x) => user.includes(x.ticket.split("\n")[0]!.slice(0, 30)));
        if (!c) return { calls: [{ name: "submit_result", args: { status: "blocked", summary: "unknown case", files_changed: [] } }] };
        if (model === "mock-custom-oracle") {
          // replays the real fix by writing the fixed source files
          const writes = c.srcFiles.map((f) => ({ name: "write", args: { path: f, content: gitBuf(repo, ["show", `${c.fixSha}:${f}`]).toString("utf8") } }));
          if (step === 0) return { calls: writes };
          if (step === 1) return { calls: [{ name: "bash", args: { command: c.fullCmd ?? "node --test" } }] };
          return { calls: [{ name: "submit_result", args: { status: "done", summary: "fixed", files_changed: c.srcFiles } }] };
        }
        if (model === "mock-custom-noop") return { calls: [{ name: "submit_result", args: { status: "done", summary: "looks fine to me", files_changed: [] } }] };
        // fixes the code but forgets the submit contract
        if (step === 0) return { calls: c.srcFiles.map((f) => ({ name: "write", args: { path: f, content: gitBuf(repo, ["show", `${c.fixSha}:${f}`]).toString("utf8") } })) };
        return { text: "I am done." };
      },
    });
  });
  afterAll(async () => server?.close());

  it("collects exactly the two valid cases, validated fail-to-pass, with leak-free metadata", () => {
    expect(cases.map((c) => c.subject).sort()).toEqual([
      "fix slug leaving a trailing dash for inputs ending in punctuation",
      "fix: clamp returns the wrong value when the input is below min (#34)",
    ]);
    const clamp = cases.find((c) => /clamp/.test(c.subject))!;
    expect(clamp.validation).toMatchObject({ baseFailed: true, fixPassed: true });
    expect(clamp.baseSha).toBe(shas[1]);
    expect(clamp.fixSha).toBe(shas[2]);
    expect(clamp.whitelist).toEqual(["src/**"]);
    expect(clamp.hiddenTests.map((t) => t.path)).toEqual(["test/clamp.test.js"]);
    expect(clamp.runnableTests).toEqual(["test/clamp.test.js"]);
    expect(clamp.protectedFiles).toContain("**/test/**");
    expect(clamp.fullOkAtFix).toBe(true);
    expect(clamp.ticket).not.toMatch(/Signed-off-by|#34|#12/);
    expect(clamp.testCmd).toBe("node --test {files}");
    // the hidden-test status for a modified file is "M"
    expect(cases.find((c) => /slug/.test(c.subject))!.hiddenTests[0]).toEqual({ path: "test/slug.test.js", status: "M" });
  });

  it("rejects a commit whose tests already pass on base and records why", async () => {
    const res = await collectCases({ repo, approveHostExec: true, limit: 10, scan: 50, workDir: path.join(tmp, "collect-work2") });
    expect(res.rejected.some((r) => /not fail-to-pass/.test(r.reason))).toBe(true);
  });

  it("respects --limit", async () => {
    const res = await collectCases({ repo, approveHostExec: true, limit: 1, scan: 50, workDir: path.join(tmp, "collect-work3") });
    expect(res.cases).toHaveLength(1);
  });

  it("cases round-trip through JSONL", () => {
    const f = path.join(tmp, "x.cases.jsonl");
    saveCases(f, cases);
    expect(loadCases(f)).toEqual(cases);
  });

  it("replays tickets through runWorker; ground truth separates oracle / noop / contract-breaker", async () => {
    const cfg = ModelsConfigSchema.parse(mockConfig(server.url, ["custom-oracle", "custom-noop", "custom-nosubmit"]));
    const out = await runEval({ cases, cfg, approveHostExec: true, outDir: path.join(tmp, "eval-out"), repeats: 2, concurrency: 2, skipPreflight: true, budget: { maxTurns: 10, maxTokens: 200_000, timeoutMs: 120_000 } });
    expect(out.records).toHaveLength(3 * cases.length * 2);
    const by = (m: string) => out.records.filter((r) => r.model === `mock/mock-custom-${m}`);

    for (const r of by("oracle")) expect(r.outcome, JSON.stringify(r.outcome)).toMatchObject({ pass: true, testsPass: true });
    for (const r of by("noop")) {
      expect(r.outcome.pass).toBe(false);
      expect(r.outcome.testsPass).toBe(false); // the model said "done" — ground truth disagrees
      expect(r.outcome.reason).toMatch(/hidden tests fail/);
    }
    for (const r of by("nosubmit")) {
      expect(r.outcome.testsPass).toBe(true); // code was right...
      expect(r.outcome.pass).toBe(false); // ...but the contract was not honoured
      expect(r.outcome.reason).toMatch(/contract not honoured/);
    }

    // artefacts for human review
    const oracleRun = by("oracle")[0]!;
    const dir = path.join(tmp, "eval-out", "work", "mock_mock-custom-oracle", oracleRun.caseId, "1");
    expect(fs.readFileSync(path.join(dir, "patch.diff"), "utf8")).toMatch(/^diff --git/m);
    expect(fs.existsSync(path.join(dir, "transcript.jsonl"))).toBe(true);
    // the worker's repo never contained the answer
    expect(fs.existsSync(path.join(dir, "repo", "test", "clamp.test.js")) || fs.existsSync(path.join(dir, "repo", "test", "slug.test.js"))).toBe(true); // added only after the run, by judge()

    // report
    const summaries = summarizeEval(out.records);
    const top = summaries[0]!;
    expect(top.model).toBe("mock/mock-custom-oracle");
    expect(top.pass1).toBe(1);
    expect(top.anyOfN).toBe(1);
    const noop = summaries.find((s) => s.model.endsWith("noop"))!;
    expect(noop.pass1).toBe(0);
    const ns = summaries.find((s) => s.model.endsWith("nosubmit"))!;
    expect(ns.testsPassButContract).toBe(cases.length * 2);
    const md = renderEvalMarkdown({ records: out.records, summaries, skipped: [], meta: { mode: "test" } });
    expect(md).toMatch(/pass@1/);
    expect(md).toMatch(/commit messages/); // honesty caveat present
    expect(md).toMatch(/Solved by ≥1 model: \*\*2\/2\*\*/);
  }, 180_000);
});
