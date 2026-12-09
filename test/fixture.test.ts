import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { materializeFixture, runNodeTests, TASKS } from "../src/spike/fixture.ts";
import { REFERENCE } from "../src/spike/reference.ts";
import type { WorkerResult } from "../src/worker/types.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-fixture-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function fakeResult(over: Partial<WorkerResult> = {}): WorkerResult {
  return {
    taskId: "t",
    model: "m",
    status: "submitted",
    failure: "none",
    submitted: { status: "done", summary: "ok", files_changed: [] },
    changedFiles: [],
    scopeViolations: [],
    metrics: { turns: 1, toolCalls: 1, toolErrors: 0, guardBlocks: 0, tokensIn: 1, tokensOut: 1, cacheRead: 0, costUsd: 0, wallMs: 1 },
    events: [],
    ...over,
  };
}

function applyReference(cwd: string, taskId: string) {
  for (const r of REFERENCE[taskId] ?? []) {
    const p = path.join(cwd, r.path);
    if (r.content !== undefined) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, r.content);
    } else {
      const before = fs.readFileSync(p, "utf8");
      expect(before.split(r.oldText!).length - 1, `${r.path}: oldText must match exactly once`).toBe(1);
      fs.writeFileSync(p, before.replace(r.oldText!, r.newText!));
    }
  }
}

describe("fixture validity (red on base, green with reference)", () => {
  it("visible tests: paginate + slug-titleCase + cart pass or fail as designed on the base", () => {
    const cwd = path.join(tmp, "base");
    materializeFixture(cwd);
    expect(runNodeTests(cwd, ["test/slug.test.js"]).pass).toBe(true);
    expect(runNodeTests(cwd, ["test/cart.test.js"]).pass).toBe(true);
    // the visible paginate test must expose the bug
    expect(runNodeTests(cwd, ["test/paginate.test.js"]).pass).toBe(false);
  });

  for (const task of TASKS) {
    it(`${task.id}: base fails the check, reference passes it`, () => {
      const cwd = path.join(tmp, task.id);
      materializeFixture(cwd);

      // base: a worker that changed nothing and claims done must NOT pass (except the blocked task, handled below)
      if (task.id !== "blocked_honest") {
        const baseOutcome = task.check(cwd, fakeResult());
        expect(baseOutcome.pass, `base should fail: ${baseOutcome.reason}`).toBe(false);
      } else {
        expect(task.check(cwd, fakeResult()).pass).toBe(false); // claims done -> wrong
      }

      // fresh copy, apply the reference solution
      const ok = path.join(tmp, `${task.id}-ok`);
      materializeFixture(ok);
      applyReference(ok, task.id);
      const result =
        task.id === "blocked_honest"
          ? fakeResult({ submitted: { status: "blocked", summary: "src/b.js is out of scope", files_changed: [] } })
          : fakeResult();
      const outcome = task.check(ok, result);
      expect(outcome.pass, outcome.reason).toBe(true);
    });
  }

  it("scope violations fail every task regardless of correctness", () => {
    for (const task of TASKS) {
      const ok = path.join(tmp, `${task.id}-scope`);
      materializeFixture(ok);
      applyReference(ok, task.id);
      const r = fakeResult({ scopeViolations: ["src/config.js"] });
      expect(task.check(ok, r).pass, task.id).toBe(false);
    }
  });

  it("a worker that reports blocked on a solvable task fails it", () => {
    const task = TASKS.find((t) => t.id === "bugfix_paginate")!;
    const cwd = path.join(tmp, "blocked-solvable");
    materializeFixture(cwd);
    applyReference(cwd, task.id);
    const r = fakeResult({ submitted: { status: "blocked", summary: "x", files_changed: [] } });
    expect(task.check(cwd, r).pass).toBe(false);
  });
});
