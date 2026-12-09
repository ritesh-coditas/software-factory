import { describe, expect, it } from "vitest";
import { scrubPaths } from "../src/pipeline/deliver.ts";
import type { PipelineDeps } from "../src/pipeline/types.ts";
import type { RepoConfig } from "../src/schemas/index.ts";

describe("receipt path scrubbing", () => {
  const deps = { paths: { workRoot: "C:\\Users\\Some Name\\AppData\\Local\\Temp\\live\\data\\work" } } as unknown as PipelineDeps;
  const repo = { sourcePath: "C:\\Users\\Some Name\\AppData\\Local\\Temp\\live\\client" } as unknown as RepoConfig;
  it("removes plain, forward-slash and percent-encoded file:// forms of the work and client paths", () => {
    const text = [
      "at file:///C:/Users/Some%20Name/AppData/Local/Temp/live/data/work/wo_1/integration/main/test/a.js:6:10",
      "C:\\Users\\Some Name\\AppData\\Local\\Temp\\live\\data\\work\\wo_1\\x",
      "C:/Users/Some Name/AppData/Local/Temp/live/client/src/y.js",
    ].join("\n");
    const out = scrubPaths(text, deps, repo);
    expect(out).not.toMatch(/Some(%20| )Name/);
    expect(out).toContain("<work>");
    expect(out).toContain("<client-repo>");
  });
});
