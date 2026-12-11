/**
 * Behaviours added after a real run escalated for pipeline reasons (see docs/observations/). Every fixture is a tiny
 * synthetic repo: nothing here is shaped like the project the run used.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { explainRed } from "../src/gates/red.ts";
import { blockedRoles, envProblems, type ModelsConfig } from "../src/models/registry.ts";
import { codegenSteps, preferFastTestScript } from "../src/onboard/detect.ts";
import { advise } from "../src/pipeline/escalation.ts";
import { failureSignature, pathsInOutput, protectedOnlyFailures } from "../src/pipeline/implement.ts";
import { createLlmClient, describeZod } from "../src/pipeline/llm.ts";
import { importCoverageIssues, specPathIssues } from "../src/pipeline/plan.ts";
import { verifyAnswers } from "../src/pipeline/scout.ts";
import { specScoutQuestion, validateSpecPaths } from "../src/pipeline/spec.ts";
import { checkTestFiles, linesMentioning, retryAdvice, staticGateProblems } from "../src/pipeline/testauthor.ts";
import { loadAliases, resolveImport, treeFromFiles } from "../src/pipeline/testrefs.ts";
import { TransportError, type ChatRequest, type Transport } from "../src/pipeline/types.ts";
import type { GateResult, Plan, RepoConfig, Spec } from "../src/schemas/index.ts";
import { fmtUsd } from "../src/intent.ts";

const FILES = ["package.json", "tsconfig.json", "src/app/menu.ts", "src/app/routes.ts", "src/lib/format.ts", "src/views/Home.tsx", "test/format.test.ts"];
const TREE = treeFromFiles(FILES);

const spec = (over: Partial<Spec> = {}): Spec => ({
  problem: "p",
  acceptance: [{ id: "AC-1", given: "g", when: "w", then: "t" }],
  outOfScope: [],
  affectedAreas: [],
  openQuestions: [],
  ...over,
});

const gate = (over: Partial<GateResult>): GateResult => ({ name: "typecheck", status: "fail", required: true, durationMs: 1, ...over });

/* ------------------------------------------------------------------ spec */

describe("spec path hygiene", () => {
  it("splits affectedAreas into existing paths and new files; drops paths with no directory", () => {
    const r = validateSpecPaths(spec({ affectedAreas: ["src/app/menu.ts", "src/views/List.tsx", "nowhere/x.ts", "src/views"] }), TREE);
    expect(r.spec.affectedAreas).toEqual(["src/app/menu.ts", "src/views"]);
    expect(r.spec.newFiles).toEqual(["src/views/List.tsx"]);
    expect(r.notes.join("\n")).toMatch(/nowhere\/x\.ts/);
  });

  it("moves an existing 'new' file to affectedAreas and marks findings verified only with real evidence", () => {
    const r = validateSpecPaths(
      spec({
        newFiles: ["src/lib/format.ts"],
        findings: [
          { question: "where is the menu?", answer: "menu.ts", evidence: ["src/app/menu.ts:12"], verified: false },
          { question: "is there a list view?", answer: "no", evidence: ["src/views/Nope.tsx:1"], verified: true },
        ],
      }),
      TREE,
    );
    expect(r.spec.affectedAreas).toContain("src/lib/format.ts");
    expect(r.spec.newFiles).toEqual([]);
    expect(r.spec.findings!.map((f) => f.verified)).toEqual([true, false]);
  });

  it("the spec scout question is generic and carries the request and notes", () => {
    const q = specScoutQuestion({ title: "Fix link", intent: "the X button goes to the wrong tab; check whether Y exists" }, "Human guidance: use Z");
    expect(q).toMatch(/wrong tab/);
    expect(q).toMatch(/Human guidance/);
    expect(q).toMatch(/answers/);
  });
});

describe("scout answers", () => {
  it("keeps only evidence that exists and marks unsupported answers unverified", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "x");
    const v = verifyAnswers(dir, [
      { question: "q1", answer: "yes", evidence: ["src/a.ts:3", "src/missing.ts:1"] },
      { question: "q2", answer: "no", evidence: [] },
    ]);
    expect(v[0]!.evidence).toEqual(["src/a.ts:3"]);
    expect(v[0]!.verified).toBe(true);
    expect(v[1]!.verified).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

/* ------------------------------------------------------------------ imports */

describe("import resolution", () => {
  const read = (rel: string) =>
    rel === "tsconfig.json" ? `{ // comment\n "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/app/*"] } } }` : rel === "package.json" ? `{"imports": {"#lib/*": "./src/lib/*"}}` : undefined;
  const aliases = loadAliases(read, ["tsconfig.json", "package.json"]);

  it("resolves relative, tsconfig-path and package-imports specifiers", () => {
    expect(resolveImport("../src/lib/format", "test/x.test.ts", TREE, aliases)?.path).toBe("src/lib/format.ts");
    expect(resolveImport("@app/menu", "test/x.test.ts", TREE, aliases)?.path).toBe("src/app/menu.ts");
    expect(resolveImport("#lib/format", "test/x.test.ts", TREE, aliases)?.path).toBe("src/lib/format.ts");
    expect(resolveImport("react", "test/x.test.ts", TREE, aliases)).toBeUndefined();
  });

  it("marks a planned new file as planned, not missing", () => {
    const r = resolveImport("@app/List", "test/x.test.ts", TREE, aliases, new Set(["src/app/List.tsx"]));
    expect(r).toMatchObject({ exists: false, planned: true, path: "src/app/List.tsx" });
  });
});

/* ------------------------------------------------------------------ red */

describe("red classification with planned modules", () => {
  it("a missing module that the spec plans to create is a legitimate red", () => {
    const out = "Error: Failed to resolve import \"../src/views/List\" from \"test/list.test.ts\". Does the file exist?";
    expect(explainRed(out, 1).kind).not.toBe("assertion");
    expect(explainRed(out, 1, new Set(["../src/views/List"])).kind).toBe("assertion");
  });
});

/* ------------------------------------------------------------------ test author */

describe("test author harness", () => {
  const base = { testDirs: ["test"], existing: FILES, maxFileChars: 10_000 };

  it("rejects an import of a file that neither exists nor is planned", () => {
    const r = checkTestFiles({ ...base, spec: spec(), files: [{ path: "test/a.test.ts", content: "import { x } from '../src/views/Nope';\ntest('AC-1 x', () => {});" }] });
    expect(r.violations.join("\n")).toMatch(/does not exist and is not one of the files the change will create/);
  });

  it("accepts an import of a planned new file", () => {
    const r = checkTestFiles({
      ...base,
      spec: spec({ newFiles: ["src/views/List.tsx"] }),
      targets: ["src/views/List.tsx"],
      files: [{ path: "test/a.test.ts", content: "import { List } from '../src/views/List';\ntest('AC-1 lists', () => {});" }],
    });
    expect(r.violations).toEqual([]);
  });

  it("rejects a test that touches none of the files the spec names", () => {
    const r = checkTestFiles({
      ...base,
      spec: spec({ affectedAreas: ["src/app/menu.ts"] }),
      targets: ["src/app/menu.ts"],
      files: [{ path: "test/a.test.ts", content: "import { fmt } from '../src/lib/format';\ntest('AC-1 x', () => {});" }],
    });
    expect(r.violations.join("\n")).toMatch(/does not exercise any file the spec names/);
  });

  it("retry advice names the failure class", () => {
    expect(retryAdvice("x", "static")).toMatch(/typecheck\/lint/);
    expect(retryAdvice('"test/a.test.ts" passes on base on its own')).toMatch(/NEW behaviour/);
    expect(retryAdvice("unrelated")).toBeUndefined();
  });

  it("linesMentioning matches both slash styles", () => {
    expect(linesMentioning("a\nC:\\r\\test\\a.test.ts(3,1): error\ntest/a.test.ts:2 bad\nsrc/x.ts err", ["test/a.test.ts"])).toHaveLength(2);
  });

  it("linesMentioning keeps ESLint stylish problems under a file header", () => {
    const out = [
      "",
      "C:\\w\\tests\\unit\\a.test.ts",
      "  1:1  error  Run autofix to sort these imports!  simple-import-sort/imports",
      "  7:46  error  Unsafe return of a value of type `any`  @typescript-eslint/no-unsafe-return",
      "",
      "C:\\w\\src\\other.ts",
      "  3:1  error  something else  some/rule",
      "",
      "✖ 3 problems (3 errors, 0 warnings)",
    ].join("\n");
    const lines = linesMentioning(out, ["tests/unit/a.test.ts"]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("simple-import-sort/imports");
    expect(lines[1]).toContain("no-unsafe-return");
    expect(lines.join("\n")).not.toContain("other.ts");
  });

  describe("static gates on authored tests", () => {
    const repo = { commands: { typecheck: { cmd: "tc", timeoutMs: 1000, baseline: "not_run" }, lint: { cmd: "lint", timeoutMs: 1000, baseline: "not_run" } } } as unknown as RepoConfig;
    const shell = (results: Record<string, { code: number; tail: string }>) => ({
      shell: async (cmd: string) => ({ code: results[cmd]!.code, tail: results[cmd]!.tail, timedOut: false, durationMs: 1 }),
    });

    it("a gate green on base must stay green", async () => {
      const deps = shell({ tc: { code: 2, tail: "test/a.test.ts(1,1): error TS2339" }, lint: { code: 0, tail: "" } });
      const r = await staticGateProblems(deps as never, repo, "/w", ["test/a.test.ts"], { baseSha: "s", results: { typecheck: { status: "pass", tail: "" } } });
      expect(r?.gate).toBe("typecheck");
    });

    it("a gate already red on base only fails on lines naming the authored files", async () => {
      const deps = shell({ tc: { code: 0, tail: "" }, lint: { code: 1, tail: "src/old.ts:1 error no-unused" } });
      const ok = await staticGateProblems(deps as never, repo, "/w", ["test/a.test.ts"], { baseSha: "s", results: { lint: { status: "fail", tail: "" } } });
      expect(ok).toBeUndefined();
      const deps2 = shell({ tc: { code: 0, tail: "" }, lint: { code: 1, tail: "src/old.ts:1 error\ntest/a.test.ts:4 error no-explicit-any" } });
      const bad = await staticGateProblems(deps2 as never, repo, "/w", ["test/a.test.ts"], { baseSha: "s", results: { lint: { status: "fail", tail: "" } } });
      expect(bad?.errors).toMatch(/no-explicit-any/);
      expect(bad?.errors).not.toMatch(/old\.ts/);
    });
  });
});

/* ------------------------------------------------------------------ plan */

describe("plan validation", () => {
  const plan = (tasks: Array<{ id: string; files: string[]; covers: string[] }>, excluded?: Plan["excluded"]): Plan => ({
    tasks: tasks.map((t) => ({ id: t.id, goal: "g", filesWhitelist: t.files, deps: [], checks: [], covers: t.covers })),
    ...(excluded ? { excluded } : {}),
  });

  it("every spec path must be whitelisted or excluded with a reason", () => {
    const s = { affectedAreas: ["src/app/menu.ts", "src/app/routes.ts"], newFiles: ["src/views/List.tsx"] };
    const issues = specPathIssues(plan([{ id: "T1", files: ["src/views/List.tsx"], covers: ["AC-1"] }]), s, TREE);
    expect(issues).toHaveLength(2);
    const ok = specPathIssues(plan([{ id: "T1", files: ["src/views/List.tsx", "src/app/menu.ts"], covers: ["AC-1"] }], [{ path: "src/app/routes.ts", why: "no change needed" }]), s, TREE);
    expect(ok).toEqual([]);
  });

  it("an imported planned file must be whitelisted by a task covering the test's criterion", () => {
    const tests = [{ path: "test/list.test.ts", content: "import { List } from '../src/views/List';\ntest('AC-2 lists', () => {});" }];
    const p = plan([
      { id: "T1", files: ["src/views/List.tsx"], covers: ["AC-1"] },
      { id: "T2", files: ["src/app/menu.ts"], covers: ["AC-2"] },
    ]);
    const issues = importCoverageIssues(p, tests, TREE, ["test"], { newFiles: ["src/views/List.tsx"] });
    expect(issues.join("\n")).toMatch(/src\/views\/List\.tsx/);
    const fixed = plan([{ id: "T1", files: ["src/views/List.tsx", "src/app/menu.ts"], covers: ["AC-1", "AC-2"] }]);
    expect(importCoverageIssues(fixed, tests, TREE, ["test"], { newFiles: ["src/views/List.tsx"] })).toEqual([]);
  });
});

/* ------------------------------------------------------------------ implement */

describe("implement stop rules", () => {
  it("finds repo-relative paths in tool output, stripping the worktree root", () => {
    const p = pathsInOutput("C:\\w\\cand\\test\\a.test.ts(3,5): error TS1\nsrc/b.ts:4:1 error\nnode_modules/x/y.js:1", "C:\\w\\cand");
    expect(p).toEqual(["test/a.test.ts", "src/b.ts"]);
  });

  it("tests_broken only when every error of every failing required gate is in a protected file", () => {
    const prot = ["test/a.test.ts"];
    expect(protectedOnlyFailures([gate({ outputTail: "test/a.test.ts(1,1): error TS2339" })], prot)).toMatchObject({ gates: ["typecheck"] });
    expect(protectedOnlyFailures([gate({ outputTail: "test/a.test.ts(1,1): error\nsrc/b.ts(2,2): error" })], prot)).toBeUndefined();
    expect(protectedOnlyFailures([gate({ outputTail: "test/a.test.ts(1,1): error", baselineBroken: true })], prot)).toBeUndefined();
    expect(protectedOnlyFailures([gate({ outputTail: "exit code 2" })], prot)).toBeUndefined();
  });

  it("the failure signature ignores line numbers but not the error", () => {
    const a = failureSignature({ failure: "none", changed: ["x"], gates: [gate({ outputTail: "src/b.ts(10,2): error TS2339 foo" })] });
    const b = failureSignature({ failure: "none", changed: ["y"], gates: [gate({ outputTail: "src/b.ts(12,4): error TS2339 foo" })] });
    const c = failureSignature({ failure: "none", changed: ["y"], gates: [gate({ outputTail: "src/b.ts(12,4): error TS2304 bar" })] });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

/* ------------------------------------------------------------------ llm */

describe("JSON-stage transport retries", () => {
  const MODELS: ModelsConfig = {
    providers: { fake: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions" } },
    candidates: [
      { provider: "fake", id: "a", family: "f", contextWindow: 1000, maxTokens: 500, reasoning: false, verified: true },
      { provider: "fake", id: "b", family: "f", contextWindow: 1000, maxTokens: 500, reasoning: false, verified: true },
    ],
  } as ModelsConfig;
  const Schema = z.object({ ok: z.boolean() });

  it("retries the same model after network errors before falling back", async () => {
    const calls: ChatRequest[] = [];
    let n = 0;
    const transport: Transport = async (req) => {
      calls.push(req);
      if (n++ < 2) throw new TransportError("network", "ECONNRESET");
      return { content: '{"ok":true}', tokensIn: 1, tokensOut: 1 };
    };
    const waits: number[] = [];
    const c = createLlmClient({ models: MODELS, transport, transportRetry: { retries: 3, backoffMs: 10 }, sleep: async (ms) => void waits.push(ms) });
    const r = await c.completeJson({ stage: "t", model: { provider: "fake", id: "a" }, fallbackModels: [{ provider: "fake", id: "b" }], system: "s", user: "u", schema: Schema, schemaDescription: describeZod(Schema) });
    expect(r.ok).toBe(true);
    expect(calls.map((x) => x.model)).toEqual(["a", "a", "a"]);
    expect(waits).toEqual([10, 20]);
  });
});

/* ------------------------------------------------------------------ preflight */

describe("environment preflight", () => {
  const cfg = {
    providers: {
      keyed: { baseUrl: "https://x/v1", apiKeyEnv: "K1", api: "openai-completions" },
      regional: { baseUrl: "https://svc.${REGION}.example/v1", apiKeyEnv: "K2", api: "openai-completions" },
    },
    candidates: [],
  } as unknown as ModelsConfig;

  it("reports missing keys and unresolved url variables", () => {
    const p = envProblems(cfg, [{ provider: "keyed", id: "m" }, { provider: "regional", id: "r" }], { K2: "x" });
    expect(p.map((x) => x.model)).toEqual(["keyed/m", "regional/r"]);
    expect(p[1]!.problem).toMatch(/REGION/);
  });

  it("a role is blocked only when none of its models is usable", () => {
    const roles = { spec: [{ provider: "keyed", id: "m" }, { provider: "regional", id: "r" }], coder: [{ provider: "regional", id: "r" }] };
    expect(blockedRoles(cfg, roles, { K1: "x" }).map((b) => b.role)).toEqual(["coder"]);
    expect(blockedRoles(cfg, roles, { K1: "x", K2: "y", REGION: "eu" })).toEqual([]);
  });
});

/* ------------------------------------------------------------------ onboarding */

describe("onboarding detection", () => {
  it("prefers a unit script when test chains into a browser e2e runner", () => {
    const r = preferFastTestScript({ test: "npm run test:unit && npm run test:e2e", "test:unit": "vitest run", "test:e2e": "playwright test" });
    expect(r.script).toBe("test:unit");
    expect(r.note).toMatch(/playwright/);
    expect(preferFastTestScript({ test: "vitest run" })).toEqual({});
    expect(preferFastTestScript({ test: "run-s test:*", "test:a": "vitest", "test:b": "cypress run" }).note).toMatch(/cypress/);
  });

  it("adds codegen steps the install does not already run", () => {
    const files = ["prisma/schema.prisma", "package.json"];
    expect(codegenSteps(files, { prisma: "1" }, {}, "npm")).toEqual([{ name: "prisma", cmd: "npx prisma generate" }]);
    expect(codegenSteps(files, { prisma: "1" }, { "db:gen": "prisma generate" }, "pnpm")).toEqual([{ name: "prisma", cmd: "pnpm run db:gen" }]);
    expect(codegenSteps(files, { prisma: "1" }, { postinstall: "prisma generate" }, "npm")).toEqual([]);
    expect(codegenSteps(files, {}, {}, "npm")).toEqual([]);
  });
});

/* ------------------------------------------------------------------ observability */

describe("escalation and cost", () => {
  it("advice follows the recorded cause before the reason text", () => {
    const c = { testAuthorRetries: 0, integrationRetries: 0, rework: 0 };
    expect(advise("wo_1", "task T1 failed: no candidate passed", "implementing", c, "tests_broken").id).toBe("tests-broken");
    expect(advise("wo_1", "task T1 failed", "implementing", c, "repeated_failure").actions.join(" ")).toMatch(/--to planning/);
  });

  it("an unpriced model shows n/a instead of $0", () => {
    expect(fmtUsd(0, 1000)).toMatch(/n\/a/);
    expect(fmtUsd(0, 0)).toBe("0.0000");
    expect(fmtUsd(0.5, 10)).toBe("0.5000");
  });
});

describe("static gates tolerate planned modules", () => {
  it("TS2307 on a planned new file is not a problem; other errors still are", async () => {
    const repo = { commands: { typecheck: { cmd: "tc", timeoutMs: 1000, baseline: "pass" } } } as unknown as RepoConfig;
    const run = (tail: string) => ({ shell: async () => ({ code: 2, tail, timedOut: false, durationMs: 1 }) });
    const base = { baseSha: "s", results: { typecheck: { status: "pass" as const, tail: "" } } };
    const planned = new Set(["../src/views/List"]);
    const ok = await staticGateProblems(run("test/a.test.ts(1,22): error TS2307: Cannot find module '../src/views/List'") as never, repo, "/w", ["test/a.test.ts"], base, planned);
    expect(ok).toBeUndefined();
    const bad = await staticGateProblems(run("test/a.test.ts(1,22): error TS2307: Cannot find module '../src/views/List'\ntest/a.test.ts(5,3): error TS7006: implicit any") as never, repo, "/w", ["test/a.test.ts"], base, planned);
    expect(bad?.errors).toMatch(/TS7006/);
    expect(bad?.errors).not.toMatch(/TS2307/);
  });
});
