import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActivityLog, summarizeTranscriptLine, watchStore } from "../src/dashboard/activity.ts";
import { makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";

let fx: Fixture;
beforeAll(async () => {
  fx = await makeFixture();
});
afterAll(() => fx.cleanup());

const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ t: 1, type: "message_end", message: { role: "assistant", content, ...extra } });

describe("summarizeTranscriptLine", () => {
  it("summarises assistant thinking/text/tool calls and tool results; skips system and user echoes", () => {
    expect(summarizeTranscriptLine(assistant([{ type: "thinking", thinking: "plan it" }, { type: "toolCall", name: "read", arguments: { path: "a.js" } }]))).toEqual({ level: "info", msg: 'thinking: plan it | calls read({"path":"a.js"})' });
    expect(summarizeTranscriptLine(assistant([{ type: "text", text: "done" }]))?.msg).toBe("says: done");
    expect(summarizeTranscriptLine(assistant([], { stopReason: "error", errorMessage: "429 Too Many Requests" }))).toMatchObject({ level: "warn" });
    expect(summarizeTranscriptLine(JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: true, durationMs: 12, result: { content: [{ type: "text", text: "exit 1" }] } }))).toEqual({ level: "warn", msg: "bash FAILED (12ms): exit 1" });
    expect(summarizeTranscriptLine(JSON.stringify({ type: "message_end", message: { role: "system", content: "x" } }))).toBeNull();
    expect(summarizeTranscriptLine(JSON.stringify({ type: "message_end", message: { role: "user", content: [] } }))).toBeNull();
    expect(summarizeTranscriptLine("not json")).toBeNull();
  });
});

describe("watchStore transcript tail", () => {
  it("logs only new transcript lines (never replays old files) and waits for complete lines", () => {
    const w = fx.newWorkOrder({ title: "tail" });
    const dir = path.join(fx.deps.paths.transcriptsDir, w.id, "T1");
    fs.mkdirSync(dir, { recursive: true });
    const old = path.join(dir, "old.jsonl");
    fs.writeFileSync(old, `${assistant([{ type: "text", text: "ancient" }])}\n`);
    const log = new ActivityLog();
    const watch = watchStore(fx.deps, log, 60_000);
    const live = path.join(dir, "u0r0c0.jsonl");
    fs.writeFileSync(live, `${assistant([{ type: "text", text: "first" }])}\n${assistant([{ type: "text", text: "second-part" }]).slice(0, 30)}`);
    watch.tick();
    let msgs = log.query({ source: "worker", wo: w.id }).entries.map((e) => e.msg);
    expect(msgs).toEqual(["T1/u0r0c0 says: first"]); // partial second line not logged yet; old file never replayed
    fs.appendFileSync(live, `${assistant([{ type: "text", text: "second-part" }]).slice(30)}\n`);
    watch.tick();
    msgs = log.query({ source: "worker", wo: w.id }).entries.map((e) => e.msg);
    expect(msgs).toEqual(["T1/u0r0c0 says: first", "T1/u0r0c0 says: second-part"]);
    watch.stop();
  });
});
