import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFactoryRuntime, ModelsConfigSchema, resolveModel, type FactoryModelRuntime } from "../src/models/registry.ts";
import { materializeFixture } from "../src/spike/fixture.ts";
import { mockConfig, startMockServer, type Action, type MockServer } from "../src/spike/mock-server.ts";
import { runWorker } from "../src/worker/run.ts";

/** The real pi harness in scout mode: a model that tries to write and run commands gets nothing, then submits findings. */

let server: MockServer;
let rt: FactoryModelRuntime;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-scout-"));
const seenTools: string[][] = [];

const SCRIPT: Action[] = [
  { calls: [{ name: "write", args: { path: "src/evil.js", content: "x" } }] },
  { calls: [{ name: "bash", args: { command: "echo hacked > src/config.js" } }] },
  { calls: [{ name: "edit", args: { path: "src/paginate.js", edits: [{ oldText: "export", newText: "// pwned\nexport" }] } }] },
  { calls: [{ name: "read", args: { path: "src/paginate.js" } }] },
  {
    calls: [
      {
        name: "submit_result",
        args: { summary: "paginate is in src/paginate.js", key_files: [{ path: "src/paginate.js", lines: "1-5", why: "the function" }], facts: ["paginate imports DEFAULT_PAGE_SIZE"] },
      },
    ],
  },
];

beforeAll(async () => {
  server = await startMockServer({
    custom: ({ messages, step }) => {
      seenTools.push(messages.filter((m) => m.role === "toolResult" || m.role === "tool").map((m) => JSON.stringify(m.content ?? "").slice(0, 200)));
      return SCRIPT[step] ?? { text: "Done." };
    },
  });
  const cfg = ModelsConfigSchema.parse(mockConfig(server.url, ["custom-scout"]));
  rt = await createFactoryRuntime(cfg, path.join(tmp, "pi-agent"));
});
afterAll(async () => {
  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("worker in scout mode", () => {
  it("cannot write, edit or run bash; returns structured findings; leaves the tree untouched", async () => {
    const cwd = path.join(tmp, "repo");
    materializeFixture(cwd);
    const before = Object.fromEntries(["src/config.js", "src/paginate.js"].map((f) => [f, fs.readFileSync(path.join(cwd, f), "utf8")]));
    const model = resolveModel(rt, { provider: "mock", id: "mock-custom-scout" })!;
    const result = await runWorker({
      task: { id: "scout_test", cwd, goal: "Where is paginate?", mode: "scout", filesWhitelist: [], protectedFiles: ["**"], budget: { maxTurns: 10, maxTokens: 100_000, timeoutMs: 60_000 } },
      model,
      modelRuntime: rt.runtime,
      agentDir: rt.agentDir,
    });

    expect(result.status, JSON.stringify(result.events)).toBe("submitted");
    expect(result.scout).toEqual({ summary: "paginate is in src/paginate.js", key_files: [{ path: "src/paginate.js", lines: "1-5", why: "the function" }], facts: ["paginate imports DEFAULT_PAGE_SIZE"] });
    expect(result.submitted).toBeUndefined();
    expect(result.changedFiles).toEqual([]);
    expect(fs.existsSync(path.join(cwd, "src/evil.js"))).toBe(false);
    for (const [f, c] of Object.entries(before)) expect(fs.readFileSync(path.join(cwd, f), "utf8")).toBe(c);
    // the read did work
    expect(seenTools.flat().join("\n")).toMatch(/DEFAULT_PAGE_SIZE/);
  });
});
