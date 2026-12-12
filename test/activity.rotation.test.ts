import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ActivityLog } from "../src/dashboard/activity.ts";

describe("activity log rotation", () => {
  it("moves an oversized log to the logs folder under a unique name and never deletes history", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "actlog-"));
    const file = path.join(dir, "activity.jsonl");
    const big = "x".repeat(21 * 1024 * 1024);
    fs.writeFileSync(file, big);
    new ActivityLog({ file });
    fs.writeFileSync(file, big);
    new ActivityLog({ file });
    const archived = fs.readdirSync(dir);
    expect(archived).toHaveLength(2); // second rotation did not overwrite the first
    expect(new Set(archived).size).toBe(2);
    expect(archived.every((n) => /^activity-.*\.jsonl$/.test(n))).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(archived.includes("archive")).toBe(false); // flat: no archive subfolder
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
