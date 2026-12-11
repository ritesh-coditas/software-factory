import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFactoryRuntime, ModelsConfigSchema, resolveModel, type FactoryModelRuntime } from "../src/models/registry.ts";
import { materializeFixture } from "../src/spike/fixture.ts";
import { mockConfig, startMockServer, type Action, type MockServer } from "../src/spike/mock-server.ts";
import { runWorker } from "../src/worker/run.ts";

/** Author mode through the real pi harness: the factory's check rejects a submit, the model fixes it in-session, the second submit is accepted. */

let server: MockServer;
let rt: FactoryModelRuntime;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-author-"));
const results: string[] = [];
let script: Action[] = [];

const SCRIPT: Action[] = [
  { calls: [{ name: "write", args: { path: "test/new.test.js", content: "// TODO" } }] },
  { calls: [{ name: "write", args: { path: "src/evil.js", content: "x" } }] },
  { calls: [{ name: "submit_result", args: { files: ["test/new.test.js"] } }] },
  { calls: [{ name: "write", args: { path: "test/new.test.js", content: "test('AC-1 ok', () => {})" } }] },
  { calls: [{ name: "submit_result", args: { files: ["test/new.test.js"] } }] },
];

beforeAll(async () => {
  server = await startMockServer({
    custom: ({ messages, step }) => {
      results.push(JSON.stringify(messages.at(-1)?.content ?? "").slice(0, 400));
      return (script.length ? script : SCRIPT)[step] ?? { text: "Done." };
    },
  });
  rt = await createFactoryRuntime(ModelsConfigSchema.parse(mockConfig(server.url, ["custom-author"])), path.join(tmp, "pi-agent"));
});
afterAll(async () => {
  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("worker in author mode", () => {
  it("rejected submits go back to the model; writes stay inside the whitelist; the accepted payload is returned", async () => {
    const cwd = path.join(tmp, "repo");
    materializeFixture(cwd);
    const checks: unknown[] = [];
    const result = await runWorker({
      task: {
        id: "author_test",
        cwd,
        goal: "Write the acceptance test",
        mode: "author",
        tools: ["read", "grep", "find", "ls", "write", "edit"],
        filesWhitelist: ["test/**"],
        protectedFiles: [],
        budget: { maxTurns: 10, maxTokens: 100_000, timeoutMs: 60_000 },
        submit: {
          label: "Submit tests",
          description: "Submit the test files you wrote",
          parameters: Type.Object({ files: Type.Array(Type.String()) }),
          check: (p) => {
            checks.push(p);
            const text = fs.readFileSync(path.join(cwd, "test/new.test.js"), "utf8");
            return text.includes("AC-1") ? [] : ["test/new.test.js: no test is named after AC-1"];
          },
        },
      },
      model: resolveModel(rt, { provider: "mock", id: "mock-custom-author" })!,
      modelRuntime: rt.runtime,
      agentDir: rt.agentDir,
    });
    expect(result.status, JSON.stringify(result.events)).toBe("submitted");
    expect(result.authored).toEqual({ files: ["test/new.test.js"] });
    expect(checks).toHaveLength(2);
    expect(result.events.map((e) => e.kind)).toContain("submit_rejected");
    expect(results.join("\n")).toContain("no test is named after AC-1");
    expect(fs.existsSync(path.join(cwd, "src/evil.js"))).toBe(false);
  });

  it("a read-only author (no write tools) cannot write", async () => {
    const cwd = path.join(tmp, "repo2");
    materializeFixture(cwd);
    const result = await runWorker({
      task: {
        id: "author_ro",
        cwd,
        goal: "Describe the repo",
        mode: "author",
        tools: ["read", "grep", "find", "ls"],
        filesWhitelist: [],
        protectedFiles: ["**"],
        budget: { maxTurns: 3, maxTokens: 100_000, timeoutMs: 60_000 },
        submit: { label: "Submit", description: "d", parameters: Type.Object({ files: Type.Array(Type.String()) }), check: () => [] },
      },
      model: resolveModel(rt, { provider: "mock", id: "mock-custom-author" })!,
      modelRuntime: rt.runtime,
      agentDir: rt.agentDir,
    });
    expect(fs.existsSync(path.join(cwd, "test/new.test.js"))).toBe(false);
    // write is not even offered (pi refuses the unknown tool); the file never appears and the session still finishes.
    expect(result.status).toBe("submitted");
  });

  it("a WRITING author keeps write after the submit deadline and is told to write (run 5 R5-1)", async () => {
    const cwd = path.join(tmp, "repo3");
    materializeFixture(cwd);
    results.length = 0;
    script = [
      ...[1, 2, 3, 4].map((o) => ({ calls: [{ name: "read", args: { path: "src/paginate.js", offset: o } }] })),
      { calls: [{ name: "write", args: { path: "test/late.test.js", content: "test('AC-1 late', () => {})" } }] },
      { calls: [{ name: "submit_result", args: { files: ["test/late.test.js"] } }] },
    ];
    try {
      const result = await runWorker({
        task: {
          id: "author_late",
          cwd,
          goal: "Write the acceptance test",
          mode: "author",
          tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
          filesWhitelist: ["test/**"],
          protectedFiles: [],
          exploreNudgeAt: 2,
          budget: { maxTurns: 6, maxTokens: 100_000, timeoutMs: 60_000 },
          submit: { label: "Submit tests", description: "d", parameters: Type.Object({ files: Type.Array(Type.String()) }), check: () => [] },
        },
        model: resolveModel(rt, { provider: "mock", id: "mock-custom-author" })!,
        modelRuntime: rt.runtime,
        agentDir: rt.agentDir,
      });
      const kinds = result.events.map((e) => e.kind);
      expect(kinds).not.toContain("block_submit_only");
      expect(result.events.some((e) => e.kind === "nudge_explore")).toBe(true);
      expect(fs.existsSync(path.join(cwd, "test/late.test.js"))).toBe(true);
      expect(result.status, JSON.stringify(result.events)).toBe("submitted");
      expect(results.join("\n")).toMatch(/written nothing yet|Stop reading/);
    } finally {
      script = [];
    }
  });
});

describe("thinking loop (run 5: two 8192-token turns of pure thinking, then a timeout)", () => {
  it("one truncated no-action turn gets a 'make a small move' nudge; two in a row stop the session as thinking_loop", async () => {
    const cwd = path.join(tmp, "repo4");
    materializeFixture(cwd);
    results.length = 0;
    script = [
      { calls: [{ name: "read", args: { path: "src/paginate.js" } }] },
      { text: "Let me think about how to test this...", truncated: true },
      { text: "Still thinking about rendering...", truncated: true },
      { calls: [{ name: "read", args: { path: "src/config.js" } }] },
    ];
    try {
      const result = await runWorker({
        task: {
          id: "author_think",
          cwd,
          goal: "Write the acceptance test",
          mode: "author",
          tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
          filesWhitelist: ["test/**"],
          protectedFiles: [],
          budget: { maxTurns: 20, maxTokens: 100_000, timeoutMs: 60_000 },
          submit: { label: "Submit tests", description: "d", parameters: Type.Object({ files: Type.Array(Type.String()) }), check: () => [] },
        },
        model: resolveModel(rt, { provider: "mock", id: "mock-custom-author" })!,
        modelRuntime: rt.runtime,
        agentDir: rt.agentDir,
      });
      const kinds = result.events.map((e) => e.kind);
      expect(kinds).toContain("nudge_think");
      expect(kinds).toContain("abort_think");
      expect(result.status).toBe("stalled");
      expect(result.failure).toBe("thinking_loop");
      expect(results.join("\n")).toMatch(/Stop deliberating/);
    } finally {
      script = [];
    }
  });
});
