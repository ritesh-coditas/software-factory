import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runShell } from "../../src/eval/gitutil.ts";
import type { ModelsConfig } from "../../src/models/registry.ts";
import { loadRepoConfig, onboardRepo } from "../../src/onboard/index.ts";
import { PipelineConfigSchema, type PipelineConfigInput } from "../../src/pipeline/config.ts";
import type { LlmClient, ModelRef, Paths, PipelineDeps, Transport, WorkerRunner } from "../../src/pipeline/types.ts";
import type { RepoConfig, WorkOrder } from "../../src/schemas/index.ts";
import { openStore, type Store } from "../../src/store/index.ts";
import type { WorkerResult, WorkerTask } from "../../src/worker/types.ts";

/** Two fake families (qwen coders, mistral reviewer). `verified` so no warnings; baseUrl is never contacted (transport is injected). */
export const FAKE_MODELS: ModelsConfig = {
  providers: { fake: { baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "FAKE_KEY", api: "openai-completions" } },
  candidates: [
    { provider: "fake", id: "coder-a", family: "qwen", contextWindow: 32768, maxTokens: 4096, reasoning: false, verified: true, cost: { input: 1, output: 2 } },
    { provider: "fake", id: "coder-b", family: "qwen", contextWindow: 32768, maxTokens: 4096, reasoning: false, verified: true, cost: { input: 1, output: 2 } },
    { provider: "fake", id: "reviewer-m", family: "mistral", contextWindow: 32768, maxTokens: 4096, reasoning: false, verified: true, cost: { input: 1, output: 2 } },
  ],
};
export const CODER_REFS: ModelRef[] = [
  { provider: "fake", id: "coder-a" },
  { provider: "fake", id: "coder-b" },
];
export const REVIEWER_REFS: ModelRef[] = [{ provider: "fake", id: "reviewer-m" }];

/** The buggy file of the synthetic client repo and its fix, used by every pipeline test. */
export const SLUG_BUGGY = `export function slugify(s) {\n  return s.toLowerCase().trim().replace(/\\s+/g, "-");\n}\n`;
export const SLUG_FIXED = `export function slugify(s) {\n  return s\n    .toLowerCase()\n    .trim()\n    .replace(/[^a-z0-9\\s-]/g, "")\n    .replace(/[\\s-]+/g, "-")\n    .replace(/^-|-$/g, "");\n}\n`;
export const INTENT_TEXT = "slugify('Hello, World!!') returns 'hello,-world!!' but should return 'hello-world': punctuation must be stripped and repeated dashes collapsed.";
/** An acceptance test that is red (assertion) on the buggy base and green with SLUG_FIXED. */
export const ACCEPTANCE_TEST = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/slug.js";\n\ntest("AC-1 punctuation is stripped", () => {\n  assert.equal(slugify("Hello, World!!"), "hello-world");\n});\n\ntest("AC-2 repeated dashes collapse", () => {\n  assert.equal(slugify("a -- b"), "a-b");\n});\n`;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Create a tiny brownfield node project as a real git repo (the "client repo"). Returns its path. */
export function makeClientRepo(root: string, name = "client"): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "client", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "src/slug.js"), SLUG_BUGGY);
  fs.writeFileSync(path.join(dir, "src/util.js"), `export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);\n`);
  fs.writeFileSync(path.join(dir, "test/util.test.js"), `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../src/util.js";\ntest("clamp", () => assert.equal(clamp(5, 0, 3), 3));\n`);
  fs.writeFileSync(path.join(dir, "README.md"), "# client\n\nTiny fixture. Conventions: ES modules, 2-space indent, no dependencies.\n");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "client"]);
  git(dir, ["config", "user.email", "client@example.com"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

/** Cheap fingerprint of the client repo (refs + status + file mtimes of tracked files) to prove it was never touched. */
export function fingerprintRepo(dir: string): string {
  const refs = git(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  const status = git(dir, ["status", "--porcelain=v1", "-uall"]);
  const worktrees = git(dir, ["worktree", "list", "--porcelain"]);
  const files = git(dir, ["ls-files"]).split("\n").filter(Boolean).map((f) => `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}`).join("\n");
  return [refs, status, worktrees, files].join("\n--\n");
}

export interface FakeWorkerScript {
  /** Files to write for this call (repo-relative path -> content). Return `null` to simulate a worker that changes nothing. */
  (task: WorkerTask, model: ModelRef, call: number): Record<string, string | undefined> | null | Promise<Record<string, string | undefined> | null>;
}
/** A fake pi worker: writes the scripted files into task.cwd and reports `submitted`. Records calls. */
export function fakeWorker(script: FakeWorkerScript): WorkerRunner & { calls: Array<{ task: WorkerTask; model: ModelRef }> } {
  const calls: Array<{ task: WorkerTask; model: ModelRef }> = [];
  const run = (async (task: WorkerTask, model: ModelRef): Promise<WorkerResult> => {
    calls.push({ task, model });
    const files = await script(task, model, calls.length);
    const written: string[] = [];
    for (const [rel, content] of Object.entries(files ?? {})) {
      if (content === undefined) continue;
      const abs = path.join(task.cwd, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
      written.push(rel);
    }
    return {
      taskId: task.id,
      model: `${model.provider}/${model.id}`,
      status: "submitted",
      failure: "none",
      submitted: { status: "done", summary: "fake worker done", files_changed: written },
      changedFiles: written,
      scopeViolations: [],
      metrics: { turns: 3, toolCalls: 4, toolErrors: 0, guardBlocks: 0, tokensIn: 1000, tokensOut: 200, cacheRead: 0, costUsd: 0.001, wallMs: 5 },
      events: [],
    };
  }) as unknown as WorkerRunner & { calls: Array<{ task: WorkerTask; model: ModelRef }> };
  run.calls = calls;
  return run;
}

export interface Fixture {
  root: string;
  clientPath: string;
  dataDir: string;
  paths: Paths;
  store: Store;
  repo: RepoConfig;
  deps: PipelineDeps;
  newWorkOrder: (over?: Partial<{ title: string; intent: string }>) => WorkOrder;
  cleanup: () => void;
}

export interface FixtureOptions {
  transport?: Transport;
  llm?: LlmClient;
  worker?: WorkerRunner;
  config?: PipelineConfigInput;
  now?: () => Date;
  log?: (m: string) => void;
  /** Share an existing root (second Fixture over the same data dir for resume/contention tests). */
  root?: string;
}

/** Build a full offline PipelineDeps over a fresh synthetic client repo. */
export async function makeFixture(opts: FixtureOptions = {}): Promise<Fixture> {
  const root = opts.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "factory-pipe-"));
  const clientPath = fs.existsSync(path.join(root, "client")) ? path.join(root, "client") : makeClientRepo(root);
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const paths: Paths = {
    dataDir,
    cacheRoot: path.join(dataDir, "cache"),
    workRoot: path.join(dataDir, "work"),
    agentDir: path.join(dataDir, "agent"),
    receiptsDir: path.join(dataDir, "receipts"),
    transcriptsDir: path.join(dataDir, "transcripts"),
  };
  let repo = loadRepoConfig(dataDir, "client");
  if (!repo) repo = await onboardRepo({ sourcePath: clientPath, repoId: "client", dataDir });
  const store = openStore(path.join(dataDir, "factory.db"), opts.now ? { now: opts.now } : {});
  const config = PipelineConfigSchema.parse({
    bestOfN: 2,
    maxFixRounds: 1,
    roles: { coder: CODER_REFS, reviewer: REVIEWER_REFS },
    // Off by default: fake workers write their scripted files wherever they run. scout.test.ts turns it on.
    scout: { enabled: false },
    // The exploring stage still runs (a state transition) but passes straight through.
    explore: { enabled: false },
    ...opts.config,
  });
  let llm: LlmClient;
  if (opts.llm) llm = opts.llm;
  else {
    const { createLlmClient } = await import("../../src/pipeline/llm.ts");
    llm = createLlmClient({ models: FAKE_MODELS, transport: opts.transport, defaults: { maxRepairs: config.llm.maxRepairs, timeoutMs: config.llm.timeoutMs } });
  }
  const deps: PipelineDeps = {
    store,
    paths,
    models: FAKE_MODELS,
    config,
    llm,
    worker: opts.worker ?? fakeWorker(() => null),
    shell: runShell,
    now: opts.now ?? (() => new Date()),
    log: opts.log ?? (() => {}),
    loadRepo: (id) => {
      const r = loadRepoConfig(dataDir, id);
      if (!r) throw new Error(`repo ${id} not onboarded`);
      return r;
    },
  };
  return {
    root,
    clientPath,
    dataDir,
    paths,
    store,
    repo,
    deps,
    newWorkOrder: (over = {}) => store.createWorkOrder({ repoId: "client", title: over.title ?? "Fix slugify punctuation", intent: over.intent ?? INTENT_TEXT }),
    cleanup: () => {
      try {
        store.close();
      } catch {
        /* already closed */
      }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
