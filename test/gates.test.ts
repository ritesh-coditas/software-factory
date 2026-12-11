import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShellResult } from "../src/eval/gitutil.ts";
import {
  DEFAULT_DIFF_LIMITS,
  DEFAULT_PROTECTED_GLOBS,
  GateDefSchema,
  LOCKFILE_GLOBS,
  OUTPUT_TAIL_MAX,
  boundTail,
  checkDiffSize,
  checkRedOnBase,
  checkScope,
  classifyRed,
  defineGate,
  explainRed,
  gitDiffStat,
  normalizeRepoPath,
  pickBest,
  rankCandidates,
  runGates,
  type GateDef,
  type RankInput,
  type ShellRunner,
} from "../src/gates/index.ts";
import { GateResultSchema, type GateResult } from "../src/schemas/index.ts";
import { newDiagnostics, parseDiagnostics } from "../src/gates/diagnostics.ts";
import { buildRepo } from "./eval-fixture.ts";

const gate = (name: string, over: Partial<GateDef> = {}): GateDef => defineGate({ name, kind: "command", cmd: `cmd-${name}`, phase: "task", timeoutMs: 1000, required: true, ...over });
const res = (code: number | null, tail = "", over: Partial<ShellResult> = {}): ShellResult => ({ code, timedOut: false, tail, ms: 5, ...over });

/** Fake runner: maps cmd -> result (or a function / thrown error). Records calls. */
function fakeRunner(map: Record<string, ShellResult | (() => ShellResult | Promise<ShellResult>)>) {
  const calls: string[] = [];
  const run: ShellRunner = async (cmd) => {
    calls.push(cmd);
    const v = map[cmd];
    if (v === undefined) throw new Error(`no fake for ${cmd}`);
    return typeof v === "function" ? v() : v;
  };
  return { run, calls };
}

describe("GateDef schema", () => {
  it("applies defaults and requires cmd for command/red_on_base", () => {
    const g = defineGate({ name: "t", phase: "task", cmd: "npm test" });
    expect(g).toMatchObject({ kind: "command", required: true, timeoutMs: 300_000 });
    expect(GateDefSchema.safeParse({ name: "t", phase: "task", kind: "command" }).success).toBe(false);
    expect(GateDefSchema.safeParse({ name: "t", phase: "task", kind: "red_on_base" }).success).toBe(false);
    expect(GateDefSchema.safeParse({ name: "s", phase: "task", kind: "scope" }).success).toBe(true);
    expect(GateDefSchema.safeParse({ name: "t", phase: "nope", cmd: "x" }).success).toBe(false);
  });
});

describe("runGates (injected runner)", () => {
  it("pass / fail / timeout / signal / thrown map to statuses, never throw, and validate against GateResultSchema", async () => {
    const f = fakeRunner({
      "cmd-ok": res(0, "all good"),
      "cmd-bad": res(1, "boom"),
      "cmd-slow": res(null, "partial", { timedOut: true, ms: 1000 }),
      "cmd-killed": res(null, "killed"),
      "cmd-throw": () => {
        throw new Error("spawn exploded");
      },
    });
    const out = await runGates({ defs: [gate("ok"), gate("bad"), gate("slow"), gate("killed"), gate("throw")], cwd: ".", run: f.run });
    expect(out.map((r) => [r.name, r.status])).toEqual([
      ["ok", "pass"],
      ["bad", "fail"],
      ["slow", "error"],
      ["killed", "error"],
      ["throw", "error"],
    ]);
    expect(out[0]).toMatchObject({ exitCode: 0, outputTail: "all good", required: true, durationMs: 5 });
    expect(out[1]).toMatchObject({ exitCode: 1, detail: "exit code 1" });
    expect(out[2]!.detail).toMatch(/timed out after 1000ms/);
    expect(out[2]!.exitCode).toBeNull();
    expect(out[3]!.detail).toMatch(/signal/);
    expect(out[4]!.detail).toMatch(/spawn exploded/);
    for (const r of out) expect(GateResultSchema.safeParse(r).success).toBe(true);
    expect(f.calls).toEqual(["cmd-ok", "cmd-bad", "cmd-slow", "cmd-killed", "cmd-throw"]);
  });

  it("supports async runners and bounds outputTail keeping the HEAD (first errors) and the END of the output", async () => {
    const big = "FIRST-ERROR" + "x".repeat(20_000) + "THE-END";
    const run: ShellRunner = async () => res(1, big);
    const [r] = await runGates({ defs: [gate("a")], cwd: ".", run });
    expect(r!.outputTail!.length).toBeLessThanOrEqual(OUTPUT_TAIL_MAX);
    expect(r!.outputTail!.endsWith("THE-END")).toBe(true);
    expect(r!.outputTail!.startsWith("FIRST-ERROR")).toBe(true);
    expect(r!.outputTail!).toContain("...(truncated)...");
    expect(boundTail("short")).toBe("short");
  });

  describe("delta judgement when the gate was already red on base (run wo_eb63: ~60 pre-existing typecheck errors)", () => {
    const cwd = path.resolve("w");
    const baseOut = [
      "tests/integration/a.test.ts(3,7): error TS7006: Parameter 'x' implicitly has an 'any' type.",
      "tests/unit/printing/b.test.ts(9,1): error TS2353: Object literal may only specify known properties.",
    ].join("\n");
    const base = parseDiagnostics(baseOut, cwd);
    const opts = (out: string) => ({ defs: [gate("typecheck")], cwd, run: (() => res(2, out.slice(-50), { out })) as ShellRunner, baseline: { typecheck: "fail" as const }, baseDiagnostics: { typecheck: base } });

    it("only pre-existing errors (even moved to other lines): excused", async () => {
      const moved = baseOut.replace("(3,7)", "(40,7)");
      const [r] = await runGates(opts(moved));
      expect(r).toMatchObject({ status: "fail", baselineBroken: true });
      expect(r!.detail).toMatch(/no new diagnostics: all 2 were already present on base/);
    });

    it("an error the candidate added: blamed, listed first, pre-existing ones ignored", async () => {
      const [r] = await runGates(opts(`${baseOut}\nsrc/renderer/x.tsx(1,1): error TS2322: Type 'string' is not assignable to type 'number'.`));
      expect(r!.baselineBroken).toBeUndefined();
      expect(r!.detail).toMatch(/^1 new diagnostic\(s\) not present on base \(2 pre-existing ones ignored\)/);
      expect(r!.outputTail!.startsWith("new diagnostics:\nsrc/renderer/x.tsx: TS2322 Type 'string'")).toBe(true);
    });

    it("unparseable output keeps the old all-or-nothing rule", async () => {
      const [r] = await runGates(opts("something went wrong"));
      expect(r!.baselineBroken).toBe(true);
    });
  });

  describe("parseDiagnostics", () => {
    it("reads tsc (plain and --pretty) and eslint stylish, relative to cwd, errors only", () => {
      const cwd = path.resolve("C:/w/repo");
      const out = [
        "src/a.ts(1,2): error TS2304: Cannot find name 'x'.",
        "src/b.ts:3:4 - error TS2339: Property 'split' does not exist on type '{}'.",
        "",
        path.join(cwd, "tests", "unit", "c.test.ts"),
        "  1:1  error    Run autofix to sort these imports!  simple-import-sort/imports",
        "  2:5  warning  Unexpected console statement  no-console",
        "",
        "✖ 2 problems (1 error, 1 warning)",
      ].join("\n");
      expect(parseDiagnostics(out, cwd)).toEqual([
        "src/a.ts|TS2304|Cannot find name 'x'.",
        "src/b.ts|TS2339|Property 'split' does not exist on type '{}'.",
        "tests/unit/c.test.ts|simple-import-sort/imports|Run autofix to sort these imports!",
      ]);
      expect(newDiagnostics(["a", "a", "b"], ["a"])).toEqual(["a", "b"]);
    });
  });

  it("command gate without cmd is an error result, not a throw", async () => {
    const bad = { name: "nocmd", kind: "command", phase: "task", timeoutMs: 10, required: true } as GateDef;
    const [r] = await runGates({ defs: [bad], cwd: ".", run: fakeRunner({}).run });
    expect(r).toMatchObject({ status: "error" });
  });

  it("baselineBroken: fail/error that was already fail/timeout on base is flagged; regressions are not", async () => {
    const f = fakeRunner({ "cmd-a": res(1, "red"), "cmd-b": res(1, "red"), "cmd-c": res(null, "", { timedOut: true }), "cmd-d": res(1), "cmd-e": res(1), "cmd-f": res(0, "green now") });
    const defs = [gate("a"), gate("b"), gate("c"), gate("d"), gate("e"), gate("f")];
    const out = await runGates({ defs, cwd: ".", run: f.run, baseline: { a: "fail", b: "pass", c: "timeout", d: "not_run", f: "fail" } });
    const by = Object.fromEntries(out.map((r) => [r.name, r]));
    expect(by.a).toMatchObject({ status: "fail", baselineBroken: true });
    expect(by.a!.detail).toMatch(/already fail on base/);
    expect(by.b!.baselineBroken).toBeUndefined(); // green on base, red now: hard fail
    expect(by.c).toMatchObject({ status: "error", baselineBroken: true });
    expect(by.d!.baselineBroken).toBeUndefined(); // not_run baseline: no excuse
    expect(by.e!.baselineBroken).toBeUndefined(); // no baseline entry at all
    expect(by.f).toMatchObject({ status: "pass" }); // fixed a broken gate: plain pass
    expect(by.f!.baselineBroken).toBeUndefined();
    // and ranking: a, c are excused; b, d, e blame the candidate
    const rk = rankCandidates([{ id: "x", gates: out, diff: { files: 1, insertions: 1, deletions: 0 }, tokens: 1 }]);
    expect(rk[0]!.disqualified).toBe(true);
    expect(rk[0]!.reasons.map((s) => s.split('"')[1]).sort()).toEqual(["b", "d", "e"]);
    const excusedOnly = rankCandidates([{ id: "y", gates: out.filter((r) => r.name === "a" || r.name === "c" || r.name === "f"), diff: { files: 1, insertions: 1, deletions: 0 }, tokens: 1 }]);
    expect(excusedOnly[0]!.disqualified).toBe(false);
  });

  it("failFast stops after the first blocking required failure; optional and baselineBroken failures do not stop it", async () => {
    const mk = () => fakeRunner({ "cmd-opt": res(1), "cmd-broken": res(1), "cmd-req": res(1), "cmd-after": res(0), "cmd-after2": res(0) });
    const defs = [gate("opt", { required: false }), gate("broken"), gate("req"), gate("after"), gate("after2", { required: false })];
    const f = mk();
    const out = await runGates({ defs, cwd: ".", run: f.run, failFast: true, baseline: { broken: "fail" } });
    expect(out.map((r) => r.status)).toEqual(["fail", "fail", "fail", "skipped", "skipped"]);
    expect(out[3]).toMatchObject({ required: true, durationMs: 0 });
    expect(out[3]!.detail).toMatch(/failFast after required gate "req"/);
    expect(out[4]!.required).toBe(false);
    expect(f.calls).toEqual(["cmd-opt", "cmd-broken", "cmd-req"]);
    // without failFast everything runs
    const all = await runGates({ defs, cwd: ".", run: mk().run });
    expect(all.map((r) => r.status)).toEqual(["fail", "fail", "fail", "pass", "pass"]);
  });

  it("phase filter", async () => {
    const f = fakeRunner({ "cmd-a": res(0), "cmd-b": res(0) });
    const out = await runGates({ defs: [gate("a", { phase: "task" }), gate("b", { phase: "delivery" })], cwd: ".", run: f.run, phase: "delivery" });
    expect(out.map((r) => r.name)).toEqual(["b"]);
  });

  it("pure gates (scope, diff_size) run from ctx and report errors when inputs are missing", async () => {
    const defs = [defineGate({ name: "scope", kind: "scope", phase: "task" }), defineGate({ name: "size", kind: "diff_size", phase: "task", required: false })];
    const ok = await runGates({ defs, cwd: ".", ctx: { changedPaths: ["src/a.ts"], whitelist: ["src/**"], diff: { files: 1, insertions: 3, deletions: 1 } } });
    expect(ok.map((r) => r.status)).toEqual(["pass", "pass"]);
    const bad = await runGates({ defs, cwd: ".", ctx: { changedPaths: ["src/a.ts", "package.json"], whitelist: ["src/**"], diff: { files: 99, insertions: 1, deletions: 1 }, limits: { maxFiles: 5 } } });
    expect(bad[0]).toMatchObject({ status: "fail", detail: "not_whitelisted: package.json" });
    expect(bad[1]!.status).toBe("fail");
    expect(bad[1]!.detail).toMatch(/99 files/);
    const missing = await runGates({ defs, cwd: ".", ctx: {} });
    expect(missing.map((r) => r.status)).toEqual(["error", "error"]);
  });

  it("red_on_base gate passes only on an assertion failure", async () => {
    const def = defineGate({ name: "red", kind: "red_on_base", cmd: "t", phase: "task" });
    const good = await runGates({ defs: [def], cwd: ".", run: async () => res(1, "AssertionError [ERR_ASSERTION]: 2 !== 3") });
    expect(good[0]!.status).toBe("pass");
    const wrong = await runGates({ defs: [def], cwd: ".", run: async () => res(1, "SyntaxError: Unexpected token") });
    expect(wrong[0]!.status).toBe("fail");
    expect(wrong[0]!.detail).toMatch(/WRONG reason \(syntax\)/);
  });
});

describe("runGates (real shell)", () => {
  it("runs real commands: pass, fail with captured output, and a hard timeout", async () => {
    const out = await runGates({
      defs: [
        gate("ok", { cmd: `node -e "console.log('hello')"` }),
        gate("bad", { cmd: `node -e "console.error('oops'); process.exit(3)"` }),
        gate("slow", { cmd: `node -e "setTimeout(() => {}, 5000)"`, timeoutMs: 400 }),
      ],
      cwd: os.tmpdir(),
    });
    expect(out[0]).toMatchObject({ status: "pass", exitCode: 0 });
    expect(out[0]!.outputTail).toContain("hello");
    expect(out[1]).toMatchObject({ status: "fail", exitCode: 3 });
    expect(out[1]!.outputTail).toContain("oops");
    expect(out[2]).toMatchObject({ status: "error", exitCode: null });
    expect(out[2]!.detail).toMatch(/timed out/);
  }, 30_000);
});

describe("scope gate", () => {
  const wl = ["src/**", "test/*.test.ts", "docs/*.md"];
  it("inside / outside the whitelist", () => {
    expect(checkScope({ changed: ["src/a.ts", "src/deep/er/b.ts", "test/x.test.ts"], whitelist: wl })).toMatchObject({ ok: true, violations: [], detail: "" });
    const r = checkScope({ changed: ["src/a.ts", "package.json", "test/sub/x.test.ts"], whitelist: wl });
    expect(r.ok).toBe(false);
    expect(r.violations).toEqual([
      { path: "package.json", reason: "not_whitelisted" },
      { path: "test/sub/x.test.ts", reason: "not_whitelisted" },
    ]);
    expect(r.detail).toBe("not_whitelisted: package.json\nnot_whitelisted: test/sub/x.test.ts");
  });

  it("deletions and renames: both old and new path must be in scope", () => {
    // rename src/a.ts -> lib/a.ts reported as old + new
    const r = checkScope({ changed: ["src/a.ts", "lib/a.ts"], whitelist: wl });
    expect(r.violations).toEqual([{ path: "lib/a.ts", reason: "not_whitelisted" }]);
    // deleting an out-of-scope file is a violation too
    expect(checkScope({ changed: ["config/prod.json"], whitelist: wl }).ok).toBe(false);
    // renaming out of a protected dir
    const p = checkScope({ changed: [".github/workflows/ci.yml", "src/ci.yml"], whitelist: [".github/**", "src/**"] });
    expect(p.violations).toEqual([{ path: ".github/workflows/ci.yml", reason: "protected" }]);
  });

  it("protected defaults beat the whitelist (even a catch-all)", () => {
    const changed = [".git/config", ".git/hooks/pre-commit", "sub/.git/config", ".github/workflows/ci.yml", ".env", ".env.local", "svc/.env.production", "certs/server.pem", "a/b/c/key.pem", "src/ok.ts"];
    const r = checkScope({ changed, whitelist: ["**"] });
    expect(r.violations.map((v) => v.path)).toEqual(changed.slice(0, -1));
    expect(r.violations.every((v) => v.reason === "protected")).toBe(true);
    // lookalikes are fine
    expect(checkScope({ changed: [".github/ISSUE_TEMPLATE/x.md", "src/environment.ts", "src/pem.ts"], whitelist: ["**"] }).ok).toBe(true);
    expect(DEFAULT_PROTECTED_GLOBS).toContain(".github/workflows/**");
  });

  it("protection is case-insensitive; custom protected list and lockfile opt-in", () => {
    expect(checkScope({ changed: [".GitHub/Workflows/ci.yml"], whitelist: ["**"] }).violations[0]!.reason).toBe("protected");
    expect(checkScope({ changed: ["package-lock.json"], whitelist: ["**"] }).ok).toBe(true);
    expect(checkScope({ changed: ["package-lock.json", "pkg/sub/yarn.lock"], whitelist: ["**"], protectedGlobs: [...DEFAULT_PROTECTED_GLOBS, ...LOCKFILE_GLOBS] }).violations).toHaveLength(2);
    expect(checkScope({ changed: [".github/workflows/ci.yml"], whitelist: ["**"], protectedGlobs: [] }).ok).toBe(true);
  });

  it("locked acceptance test files are never modifiable, even when whitelisted", () => {
    const r = checkScope({ changed: ["test/acc.test.ts", "src/a.ts"], whitelist: ["test/**", "src/**"], acceptanceTests: ["./test/acc.test.ts"] });
    expect(r.violations).toEqual([{ path: "test/acc.test.ts", reason: "acceptance_test" }]);
    expect(checkScope({ changed: ["TEST\\Acc.test.ts"], whitelist: ["**"], acceptanceTests: ["test/acc.test.ts"] }).violations[0]!.reason).toBe("acceptance_test");
  });

  it("normalises Windows backslashes, ./ prefixes and a/../b; rejects paths escaping the repo", () => {
    expect(normalizeRepoPath("src\\deep\\a.ts")).toBe("src/deep/a.ts");
    expect(normalizeRepoPath("./src//a.ts")).toBe("src/a.ts");
    expect(normalizeRepoPath("src/x/../a.ts")).toBe("src/a.ts");
    expect(normalizeRepoPath("../evil.ts")).toBeNull();
    expect(normalizeRepoPath("src/../../evil.ts")).toBeNull();
    expect(normalizeRepoPath("/etc/passwd")).toBeNull();
    expect(normalizeRepoPath("C:\\Windows\\x")).toBeNull();
    expect(normalizeRepoPath("")).toBeNull();
    expect(checkScope({ changed: ["src\\a.ts", "src/a.ts", ".\\src\\b.ts"], whitelist: ["src/**"] }).ok).toBe(true);
    const esc = checkScope({ changed: ["src/../../evil.ts", "..\\evil2.ts"], whitelist: ["**"] });
    expect(esc.violations.map((v) => v.reason)).toEqual(["outside_repo", "outside_repo"]);
    // a path that LOOKS in scope but traverses out of it
    expect(checkScope({ changed: ["src/../package.json"], whitelist: ["src/**"] }).violations[0]).toEqual({ path: "package.json", reason: "not_whitelisted" });
  });

  it("glob edge cases: dotfiles, nested **, single * not crossing dirs, paths with spaces, empty whitelist", () => {
    expect(checkScope({ changed: ["src/.hidden", "src/a/.b/c.ts"], whitelist: ["src/**"] }).ok).toBe(true);
    expect(checkScope({ changed: ["src/.hidden"], whitelist: ["src/*"] }).ok).toBe(true); // `*` matches dotfiles (documented)
    expect(checkScope({ changed: ["src/a/b.ts"], whitelist: ["src/*"] }).ok).toBe(false); // `*` does not cross dirs
    expect(checkScope({ changed: ["a/b/c/d/x.test.ts", "x.test.ts"], whitelist: ["**/*.test.ts"] }).ok).toBe(true);
    expect(checkScope({ changed: ["src/a/__tests__/b.ts"], whitelist: ["src/**/__tests__/**"] }).ok).toBe(true);
    expect(checkScope({ changed: ["src/my dir/my file.ts"], whitelist: ["src/my dir/**"] }).ok).toBe(true);
    expect(checkScope({ changed: ["src/a.ts"], whitelist: [] }).ok).toBe(false);
    expect(checkScope({ changed: [], whitelist: [] }).ok).toBe(true);
    // duplicates reported once
    expect(checkScope({ changed: ["x.txt", "x.txt", "./x.txt"], whitelist: ["src/**"] }).violations).toHaveLength(1);
  });
});

describe("diff-size gate", () => {
  it("max files / max changed lines, boundaries inclusive, both violations reported", () => {
    const lim = { maxFiles: 3, maxChangedLines: 10 };
    expect(checkDiffSize({ files: 3, insertions: 6, deletions: 4 }, lim).ok).toBe(true);
    const f = checkDiffSize({ files: 4, insertions: 6, deletions: 4 }, lim);
    expect(f).toMatchObject({ ok: false, violations: ["4 files changed (max 3)"] });
    const l = checkDiffSize({ files: 3, insertions: 6, deletions: 5 }, lim);
    expect(l.violations).toEqual(["11 lines changed (max 10)"]);
    expect(checkDiffSize({ files: 9, insertions: 50, deletions: 50 }, lim).violations).toHaveLength(2);
  });
  it("undefined limit = unlimited; defaults apply when no limits given; garbage input fails", () => {
    expect(checkDiffSize({ files: 1000, insertions: 1e6, deletions: 0 }, {}).ok).toBe(true);
    expect(checkDiffSize({ files: 1000, insertions: 1, deletions: 0 }, { maxChangedLines: 5 }).ok).toBe(true);
    expect(checkDiffSize({ files: DEFAULT_DIFF_LIMITS.maxFiles + 1, insertions: 1, deletions: 1 }).ok).toBe(false);
    expect(checkDiffSize({ files: 1, insertions: 1, deletions: 1 }).ok).toBe(true);
    expect(checkDiffSize({ files: Number.NaN, insertions: 1, deletions: 1 }, {}).ok).toBe(false);
    expect(checkDiffSize({ files: 1, insertions: -1, deletions: 1 }, {}).ok).toBe(false);
  });
});

describe("gitDiffStat (numstat helper)", () => {
  let tmp: string;
  let repo: string;
  let base: string;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gates diff "));
    repo = path.join(tmp, "repo with space");
    const [sha] = buildRepo(repo, [
      {
        msg: "base",
        files: {
          "src/a.ts": "one\ntwo\nthree\n",
          "src/my file.ts": "alpha\nbeta\n",
          "src/gone.ts": "x\ny\n",
          "src/keep.ts": "keep\n",
          "assets/logo.bin": "AB\0CD",
        },
      },
    ]);
    base = sha!;
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });

  it("clean tree => zero", () => {
    expect(gitDiffStat(repo, base)).toEqual({ files: 0, insertions: 0, deletions: 0, paths: [] });
  });

  it("counts edits, deletions, renames (both paths), untracked, binary, and paths with spaces", () => {
    fs.writeFileSync(path.join(repo, "src/a.ts"), "one\nTWO\nthree\nfour\n"); // +2 -1
    fs.rmSync(path.join(repo, "src/gone.ts")); // -2
    git("mv", "src/my file.ts", "src/renamed file.ts"); // staged rename: old + new
    fs.writeFileSync(path.join(repo, "src/new one.ts"), "n1\nn2\nn3"); // untracked, 3 lines (no trailing newline)
    fs.writeFileSync(path.join(repo, "assets/logo.bin"), "AB\0CD\0EF"); // binary modified: 0 lines, 1 file
    const d = gitDiffStat(repo, base);
    expect(d.paths).toEqual(["assets/logo.bin", "src/a.ts", "src/gone.ts", "src/my file.ts", "src/new one.ts", "src/renamed file.ts"]);
    expect(d.files).toBe(6);
    // a.ts +2 -1; gone -2; "my file" -2 (as delete); "renamed file" +2 (as add); "new one" +3; binary 0
    expect(d.insertions).toBe(2 + 2 + 3);
    expect(d.deletions).toBe(1 + 2 + 2);
    // feeds the scope gate: out-of-scope binary caught; rename/deletion paths are all inside src/**
    expect(checkScope({ changed: d.paths, whitelist: ["src/**"] }).violations.map((v) => v.path)).toEqual(["assets/logo.bin"]);
  });

  it("includeUntracked:false ignores untracked files; runGates can collect the diff itself via baseRef", async () => {
    const d = gitDiffStat(repo, base, { includeUntracked: false });
    expect(d.paths).not.toContain("src/new one.ts");
    const out = await runGates({
      defs: [defineGate({ name: "scope", kind: "scope", phase: "task" }), defineGate({ name: "size", kind: "diff_size", phase: "task" })],
      cwd: repo,
      ctx: { baseRef: base, whitelist: ["src/**"], limits: { maxFiles: 100 } },
    });
    expect(out[0]!.status).toBe("fail");
    expect(out[0]!.detail).toContain("not_whitelisted: assets/logo.bin");
    expect(out[1]!.status).toBe("pass");
  });
});

describe("classifyRed: runner fixtures", () => {
  const cases: Array<[string, number, string, ReturnType<typeof classifyRed>]> = [
    [
      "vitest assertion",
      1,
      ` FAIL  test/clamp.test.ts > clamp > clamps high
AssertionError: expected 0 to be 3 // Object.is equality

- Expected
+ Received

- 3
+ 0

 ❯ test/clamp.test.ts:6:30
      4|   it("clamps high", () => {
      5|     expect(clamp(5, 0, 3)).toBe(3);

 Test Files  1 failed (1)
      Tests  1 failed | 2 passed (3)`,
      "assertion",
    ],
    [
      "vitest missing relative module",
      1,
      ` FAIL  test/clamp.test.ts [ test/clamp.test.ts ]
Error: Failed to resolve import "../src/clamp" from "test/clamp.test.ts". Does the file exist?
  Plugin: vite:import-analysis

 Test Files  1 failed (1)
      Tests  no tests`,
      "import",
    ],
    ["vitest missing bare dependency", 1, ` FAIL  test/a.test.ts [ test/a.test.ts ]\nError: Failed to resolve import "left-pad" from "src/a.ts". Does the file exist?`, "infra"],
    ["vitest missing package (node resolver)", 1, `Error: Cannot find package 'vitest-environment-foo' imported from /repo/node_modules/vitest/dist/x.js`, "infra"],
    ["vitest transform failure", 1, ` FAIL  test/a.test.ts [ test/a.test.ts ]\nError: Transform failed with 1 error:\n/repo/src/a.ts:3:10: ERROR: Expected ";" but found "("`, "syntax"],
    ["vitest no test files", 1, `No test files found, exiting with code 1\n\nfilter: test/zzz.test.ts`, "infra"],
    ["vitest test timeout", 1, ` FAIL  test/a.test.ts > slow\nError: Test timed out in 5000ms.`, "infra"],
    [
      "jest assertion",
      1,
      `FAIL test/slug.test.js
  ● slug › strips trailing dashes

    expect(received).toBe(expected) // Object.is equality

    Expected: "hello-world"
    Received: "hello-world-"

Tests:       1 failed, 1 passed, 2 total`,
      "assertion",
    ],
    [
      "jest cannot find module",
      1,
      `FAIL test/slug.test.js
  ● Test suite failed to run

    Cannot find module '../src/slug' from 'test/slug.test.js'

Tests:       0 total`,
      "import",
    ],
    ["jest syntax error", 1, `FAIL test/a.test.js\n  ● Test suite failed to run\n\n    SyntaxError: Unexpected token, expected ","\n\n      3 | const = ;`, "syntax"],
    ["jest esm config", 1, `● Test suite failed to run\n\n    SyntaxError: Cannot use import statement outside a module`, "infra"],
    [
      "pytest assertion",
      1,
      `============================= test session starts =============================
collected 2 items

tests/test_math.py F.                                                    [100%]

=================================== FAILURES ===================================
________________________________ test_clamp_low ________________________________

    def test_clamp_low():
>       assert clamp(-5, 0, 3) == 0
E       assert 3 == 0
E        +  where 3 = clamp(-5, 0, 3)

tests/test_math.py:5: AssertionError
=========================== short test summary info ============================
FAILED tests/test_math.py::test_clamp_low - assert 3 == 0
========================= 1 failed, 1 passed in 0.04s ==========================`,
      "assertion",
    ],
    [
      "pytest import error at collection",
      2,
      `==================================== ERRORS ====================================
_______________________ ERROR collecting tests/test_math.py ____________________
ImportError while importing test module '/repo/tests/test_math.py'.
Traceback:
tests/test_math.py:1: in <module>
    from mathlib import clamp
E   ModuleNotFoundError: No module named 'mathlib'
=========================== short test summary info ============================
ERROR tests/test_math.py
!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!`,
      "import",
    ],
    [
      "pytest cannot import name",
      2,
      `_______________________ ERROR collecting tests/test_math.py ____________________\ntests/test_math.py:1: in <module>\n    from src.math import clamp\nE   ImportError: cannot import name 'clamp' from 'src.math' (/repo/src/math.py)\n!!!! Interrupted: 1 error during collection !!!!`,
      "import",
    ],
    [
      "pytest syntax error at collection",
      2,
      `_______________________ ERROR collecting tests/test_math.py ____________________\nE     File "/repo/tests/test_math.py", line 3\nE       def test_x(:\nE                  ^\nE   SyntaxError: invalid syntax\n!!!! Interrupted: 1 error during collection !!!!`,
      "syntax",
    ],
    ["pytest not installed", 1, `/usr/bin/python3: No module named pytest`, "infra"],
    ["pytest no tests collected", 5, `============================ no tests ran in 0.01s =============================`, "infra"],
    ["pytest assertion beside a collection error is NOT ok (strict)", 2, `E   assert 1 == 2\ntests/a.py:3: AssertionError\n_ ERROR collecting tests/b.py _\nE   ModuleNotFoundError: No module named 'zzz'`, "import"],
    [
      "go test assertion",
      1,
      `--- FAIL: TestClamp (0.00s)
    clamp_test.go:12: Clamp(5, 0, 3) = 5, want 3
FAIL
exit status 1
FAIL	example.com/m/mathx	0.003s`,
      "assertion",
    ],
    [
      "go test build failed (undefined symbol)",
      1,
      `# example.com/m/mathx [example.com/m/mathx.test]
./clamp_test.go:9:9: undefined: Clamp
FAIL	example.com/m/mathx [build failed]`,
      "syntax",
    ],
    ["go test syntax error", 1, `# example.com/m/mathx\nmathx/clamp.go:4:2: syntax error: unexpected }\nFAIL	example.com/m/mathx [build failed]`, "syntax"],
    ["go cannot find package", 1, `clamp_test.go:4:2: no required module provides package github.com/x/y; to add it:\n\tgo get github.com/x/y\nFAIL	example.com/m/mathx [setup failed]`, "import"],
    [
      "cargo assertion failed",
      101,
      `running 1 tests
test tests::clamp_high ... FAILED

failures:

---- tests::clamp_high stdout ----
thread 'tests::clamp_high' panicked at src/lib.rs:15:9:
assertion \`left == right\` failed
  left: 5
 right: 3

test result: FAILED. 0 passed; 1 failed; 0 ignored`,
      "assertion",
    ],
    [
      "cargo could not compile",
      101,
      `error[E0425]: cannot find function \`clamp\` in this scope
 --> tests/clamp.rs:4:13
error: could not compile \`mathx\` (test "clamp") due to 1 previous error`,
      "syntax",
    ],
    ["cargo unresolved import", 101, `error[E0432]: unresolved import \`mathx::clamp\`\nerror: could not compile \`mathx\` (test "clamp") due to 1 previous error`, "import"],
    ["tsc type error", 2, `src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.`, "syntax"],
    ["tsc missing module", 2, `test/a.test.ts(1,21): error TS2307: Cannot find module '../src/a' or its corresponding type declarations.`, "import"],
    ["command not found (sh)", 127, `sh: 1: vitestt: not found`, "infra"],
    ["command not found (cmd.exe)", 1, `'vitestt' is not recognized as an internal or external command,\noperable program or batch file.`, "infra"],
    ["npm missing script", 1, `npm error Missing script: "test"`, "infra"],
    ["OOM", 134, `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory`, "infra"],
  ];
  for (const [name, code, out, want] of cases) {
    it(`${name} -> ${want}`, () => {
      expect(classifyRed(out, code)).toBe(want);
    });
  }
  it("exit 0 is not_red even if the output mentions failures; null exit (timeout/signal) is infra; plain failure with no signal is unknown", () => {
    // a NEW function called through a namespace import: tests ran and the symbol is not there yet -> right reason
    const tap = "not ok 1 - AC-1 x\n  ---\n  failureType: 'testCodeFailure'\n  error: 'util.isBlank is not a function'\n  code: 'ERR_TEST_FAILURE'\n  name: 'TypeError'\n";
    expect(classifyRed(tap, 1)).toBe("assertion");
    // ...but not when the module itself failed to load, or the failure is some other TypeError
    expect(classifyRed(`${tap}SyntaxError: Unexpected token`, 1)).toBe("syntax");
    expect(classifyRed("not ok 1 - x\n  failureType: 'testCodeFailure'\n  error: 'Cannot read properties of undefined'\n", 1)).toBe("unknown");
    expect(classifyRed("AssertionError in a passing test about errors", 0)).toBe("not_red");
    expect(classifyRed("", null)).toBe("infra");
    expect(classifyRed("something odd happened", 1)).toBe("unknown");
    expect(classifyRed("", 1)).toBe("unknown");
    expect(classifyRed("", 137)).toBe("infra");
    expect(classifyRed("", 127)).toBe("infra");
  });
  it("ignores ANSI colour codes and reports evidence", () => {
    const out = "\x1b[31mAssertionError\x1b[39m: expected 1 to be 2";
    const e = explainRed(out, 1);
    expect(e.kind).toBe("assertion");
    expect(e.evidence[0]).toContain("AssertionError");
  });
  it("jest-style `expect(...).toBe` matcher text alone is an assertion", () => {
    expect(classifyRed("expect(received).toEqual(expected)\n\nExpected: 1\nReceived: 2", 1)).toBe("assertion");
  });
});

describe("classifyRed: real node:test output", () => {
  let dir: string;
  const run = (file: string) => {
    const r = spawnSync(process.execPath, ["--test", file], { cwd: dir, encoding: "utf8", timeout: 60_000 });
    return { out: `${r.stdout}${r.stderr}`, code: r.status };
  };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gates nt "));
    const w = (f: string, s: string) => fs.writeFileSync(path.join(dir, f), s);
    w("lib.mjs", "export const a = 1;\n");
    w("pass.test.mjs", `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("x", () => assert.equal(1, 1));\n`);
    w("assert.test.mjs", `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("x", () => assert.equal(1 + 1, 3));\n`);
    w("missing.test.mjs", `import test from "node:test";\nimport { nope } from "./missing.mjs";\ntest("x", () => nope());\n`);
    w("bare.test.mjs", `import test from "node:test";\nimport { nope } from "some-pkg-that-is-not-installed-xyz";\ntest("x", () => nope());\n`);
    w("export.test.mjs", `import test from "node:test";\nimport { b } from "./lib.mjs";\ntest("x", () => b());\n`);
    w("syntax.test.mjs", `import test from "node:test";\ntest("x", () => { const = ; });\n`);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("passing test -> not_red", () => {
    const r = run("pass.test.mjs");
    expect(r.code).toBe(0);
    expect(classifyRed(r.out, r.code)).toBe("not_red");
  });
  it("failing assertion (TAP output) -> assertion", () => {
    const r = run("assert.test.mjs");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("ERR_ASSERTION");
    expect(classifyRed(r.out, r.code)).toBe("assertion");
  });
  it("missing relative import -> import", () => {
    const r = run("missing.test.mjs");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("ERR_MODULE_NOT_FOUND");
    expect(classifyRed(r.out, r.code)).toBe("import");
  });
  it("missing export -> import (even though node prints SyntaxError)", () => {
    const r = run("export.test.mjs");
    expect(r.out).toContain("does not provide an export named");
    expect(classifyRed(r.out, r.code)).toBe("import");
  });
  it("missing bare package -> infra (missing dependency)", () => {
    const r = run("bare.test.mjs");
    expect(r.out).toContain("Cannot find package");
    expect(classifyRed(r.out, r.code)).toBe("infra");
  });
  it("syntax error -> syntax", () => {
    const r = run("syntax.test.mjs");
    expect(classifyRed(r.out, r.code)).toBe("syntax");
  });
  it("nonexistent test file -> neither assertion nor not_red", () => {
    const r = run("does-not-exist.test.mjs");
    expect(r.code).not.toBe(0);
    expect(classifyRed(r.out, r.code)).not.toBe("assertion");
    expect(classifyRed(r.out, r.code)).not.toBe("not_red");
  });

  it("checkRedOnBase with the real shell in a dir with spaces: ok only for the assertion case", async () => {
    const ok = await checkRedOnBase({ cmd: `node --test assert.test.mjs`, cwd: dir });
    expect(ok).toMatchObject({ ok: true, reason: "assertion", exitCode: 1 });
    expect(ok.detail).toMatch(/right reason/);
    const wrong = await checkRedOnBase({ cmd: `node --test missing.test.mjs`, cwd: dir });
    expect(wrong).toMatchObject({ ok: false, reason: "import" });
    expect(wrong.detail).toMatch(/WRONG reason \(import\)/);
    const green = await checkRedOnBase({ cmd: `node --test pass.test.mjs`, cwd: dir });
    expect(green).toMatchObject({ ok: false, reason: "not_red" });
    expect(green.detail).toMatch(/PASS on base/);
  }, 60_000);
});

describe("checkRedOnBase (injected runner)", () => {
  it("assertion -> ok; wrong reasons -> not ok; timeout/throw -> infra", async () => {
    const mk =
      (r: ShellResult | Error): ShellRunner =>
      async () => {
        if (r instanceof Error) throw r;
        return r;
      };
    expect((await checkRedOnBase({ run: mk(res(1, "AssertionError: expected 1 to be 2")), cmd: "t", cwd: "." })).ok).toBe(true);
    const syn = await checkRedOnBase({ run: mk(res(1, "SyntaxError: bad")), cmd: "t", cwd: "." });
    expect(syn).toMatchObject({ ok: false, reason: "syntax" });
    const to = await checkRedOnBase({ run: mk(res(null, "AssertionError partial", { timedOut: true })), cmd: "t", cwd: ".", timeoutMs: 777 });
    expect(to).toMatchObject({ ok: false, reason: "infra", exitCode: null });
    expect(to.detail).toMatch(/timed out after 777ms/);
    const thrown = await checkRedOnBase({ run: mk(new Error("ENOENT")), cmd: "t", cwd: "." });
    expect(thrown).toMatchObject({ ok: false, reason: "infra" });
    expect((await checkRedOnBase({ run: mk(res(1, "who knows")), cmd: "t", cwd: "." })).reason).toBe("unknown");
  });
});

describe("rankCandidates / pickBest", () => {
  const g = (name: string, status: GateResult["status"], required = true, extra: Partial<GateResult> = {}): GateResult => ({ name, status, required, durationMs: 1, ...extra });
  const cand = (id: string, gates: GateResult[], ins = 10, del = 0, files = 1, tokens = 100): RankInput => ({ id, gates, diff: { files, insertions: ins, deletions: del }, tokens });
  const allGreen = [g("build", "pass"), g("test", "pass"), g("lint", "pass", false)];

  it("ordering key: optional passes > smaller diff (lines, then files) > fewer tokens > id", () => {
    const cs = [
      cand("e-tokens-high", allGreen, 10, 0, 1, 500),
      cand("d-tokens-low", allGreen, 10, 0, 1, 50),
      cand("c-more-files", allGreen, 10, 0, 3, 1),
      cand("b-bigger", allGreen, 11, 0, 1, 1),
      cand("a-no-lint", [g("build", "pass"), g("test", "pass"), g("lint", "fail", false)], 1, 0, 1, 1),
      cand("z-best", allGreen, 4, 3, 1, 999), // 7 lines
    ];
    const r = rankCandidates(cs);
    expect(r.map((x) => x.candidate.id)).toEqual(["z-best", "d-tokens-low", "e-tokens-high", "c-more-files", "b-bigger", "a-no-lint"]);
    expect(r.map((x) => x.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.every((x) => !x.disqualified)).toBe(true);
    expect(r[0]).toMatchObject({ optionalPassed: 1, changedLines: 7 });
    expect(r[5]!.optionalPassed).toBe(0);
  });

  it("changed lines = insertions + deletions (not just insertions)", () => {
    const r = rankCandidates([cand("a", allGreen, 1, 20), cand("b", allGreen, 15, 0)]);
    expect(r.map((x) => x.candidate.id)).toEqual(["b", "a"]);
  });

  it("full ties fall back to id (code-unit order), then input order; shuffling the input never changes the result", () => {
    const base = [cand("b", allGreen), cand("a", allGreen), cand("B", allGreen), cand("c", allGreen)];
    const expected = ["B", "a", "b", "c"];
    for (const perm of [base, [...base].reverse(), [base[2]!, base[0]!, base[3]!, base[1]!]]) {
      expect(rankCandidates(perm).map((x) => x.candidate.id)).toEqual(expected);
    }
    const dup = rankCandidates([cand("x", allGreen), cand("x", allGreen)]);
    expect(dup.map((x) => x.rank)).toEqual([1, 2]);
  });

  it("disqualifies on blocking required failures, ranks them after qualified ones, with reasons", () => {
    const failing = cand("fails-test", [g("build", "pass"), g("test", "fail", true, { detail: "exit code 1\nmore" }), g("lint", "pass", false)], 1, 0, 1, 1);
    const errored = cand("errors", [g("build", "error", true, { detail: "timed out after 10ms" }), g("test", "pass")], 1, 0, 1, 1);
    const skipped = cand("skipped", [g("build", "pass"), g("test", "skipped")], 1, 0, 1, 1);
    const empty = cand("empty", [], 1, 0, 1, 1);
    const big = cand("big-but-green", allGreen, 500, 500, 9, 9999);
    const r = rankCandidates([failing, errored, skipped, empty, big]);
    expect(r[0]!.candidate.id).toBe("big-but-green");
    expect(r[0]!.disqualified).toBe(false);
    expect(r.slice(1).every((x) => x.disqualified)).toBe(true);
    const by = Object.fromEntries(r.map((x) => [x.candidate.id, x.reasons]));
    expect(by["fails-test"]).toEqual(['required gate "test" fail: exit code 1']);
    expect(by.errors![0]).toMatch(/required gate "build" error: timed out/);
    expect(by.skipped).toEqual(['required gate "test" did not run']);
    expect(by.empty).toEqual(["no gate results"]);
    expect(pickBest([failing, big])!.candidate.id).toBe("big-but-green");
  });

  it("optional failures never disqualify; baselineBroken required failures never disqualify and earn no optional credit", () => {
    const optFail = cand("opt-fail", [g("test", "pass"), g("lint", "fail", false)]);
    expect(rankCandidates([optFail])[0]!.disqualified).toBe(false);
    const broken = cand("broken", [g("test", "pass"), g("typecheck", "fail", true, { baselineBroken: true }), g("lint", "fail", false, { baselineBroken: true })]);
    const rb = rankCandidates([broken])[0]!;
    expect(rb.disqualified).toBe(false);
    expect(rb.optionalPassed).toBe(0);
    // a candidate that BREAKS a gate green on base (no baselineBroken flag) is a hard fail
    const regress = cand("regress", [g("test", "pass"), g("typecheck", "fail", true)]);
    expect(rankCandidates([regress])[0]!.disqualified).toBe(true);
  });

  it("among disqualified candidates: real work before an empty diff, then fewer blocking problems (run wo_eb63)", () => {
    // glm timed out with no change; minimax made the correct one-line fix but typecheck was red; nemotron broke two gates.
    const empty = cand("u0r0c0-glm", [g("worker", "fail", true, { detail: "worker produced no changes" })], 0, 0, 0, 10);
    const right = cand("u0r0c1-minimax", [g("build", "pass"), g("typecheck", "fail", true, { detail: "exit code 2" })], 1, 1, 1, 900);
    const worse = cand("u0r0c2-nemotron", [g("build", "fail"), g("typecheck", "fail", true)], 3, 2, 2, 500);
    const r = rankCandidates([empty, right, worse]);
    expect(r.map((x) => x.candidate.id)).toEqual(["u0r0c1-minimax", "u0r0c2-nemotron", "u0r0c0-glm"]);
    expect(r.every((x) => x.disqualified)).toBe(true);
  });

  it("pickBest: undefined when all disqualified or no candidates; does not mutate input", () => {
    const bad1 = cand("a", [g("t", "fail")]);
    const bad2 = cand("b", [g("t", "error")]);
    expect(pickBest([bad1, bad2])).toBeUndefined();
    expect(pickBest([])).toBeUndefined();
    const input = [bad2, cand("z", allGreen), bad1];
    const snapshot = JSON.stringify(input);
    const best = pickBest(input);
    expect(best!.candidate.id).toBe("z");
    expect(JSON.stringify(input)).toBe(snapshot);
    // all-disqualified still yields a total order (for reporting)
    expect(rankCandidates([bad2, bad1]).map((x) => x.candidate.id)).toEqual(["a", "b"]);
  });

  it("non-finite tokens sort as worst; extra candidate fields are preserved", () => {
    const r = rankCandidates([
      { ...cand("nan", allGreen), tokens: Number.NaN, extra: 1 },
      { ...cand("ok", allGreen), tokens: 5, extra: 2 },
    ]);
    expect(r.map((x) => x.candidate.id)).toEqual(["ok", "nan"]);
    expect(r[0]!.candidate.extra).toBe(2);
  });
});

describe("explainRed: ENOENT reads (run wo_eb63 accepted a red caused by reading a guessed path)", async () => {
  const { explainRed } = await import("../src/gates/red.ts");
  const out = "FAIL tests/unit/a.test.ts\nError: ENOENT: no such file or directory, open 'C:\\w\\src\\renderer\\pages\\Bills.tsx'\n AssertionError: expected 1 to be 2";
  it("a read of a missing source file is red for the wrong reason", () => {
    expect(explainRed(out, 1).kind).toBe("import");
  });
  it("a read of a planned new file is the legitimate red", () => {
    expect(explainRed(out, 1, new Set(["src/renderer/pages/Bills.tsx"])).kind).toBe("assertion");
  });
});
