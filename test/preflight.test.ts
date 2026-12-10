import { describe, expect, it } from "vitest";
import type { ShellResult } from "../src/eval/gitutil.ts";
import type { ToolSpec } from "../src/onboard/env/types.ts";
import { formatToolVersions, formatToolchainProblems, runPreflight } from "../src/onboard/preflight.ts";
import { ToolchainReportSchema } from "../src/schemas/index.ts";

const res = (code: number | null, tail = "", timedOut = false): ShellResult => ({ code, timedOut, tail, ms: 1 });
const spec = (name: string, check = `${name} --version`, hint = `install ${name}`): ToolSpec => ({ name, check, hint });
const now = () => new Date("2026-01-02T03:04:05.000Z");

describe("runPreflight (scripted runner)", () => {
  it("records found + version (first non-empty line), hint and missing for absent tools; validates against the schema", async () => {
    const calls: Array<[string, string, number]> = [];
    const out = await runPreflight(
      [spec("node"), spec("python", "python --version", "install Python 3.9+ and put `python` on PATH"), spec("go")],
      (cmd, cwd, to) => {
        calls.push([cmd, cwd, to]);
        if (cmd.startsWith("node")) return res(0, "\n  v24.11.0\n");
        if (cmd.startsWith("python")) return res(9009, "'python' is not recognized as an internal or external command");
        return res(0, "go version go1.22.1 windows/amd64\n");
      },
      { cwd: "/w", now },
    );
    expect(() => ToolchainReportSchema.parse(out)).not.toThrow();
    expect(out.checkedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(out.tools).toEqual([
      { name: "node", found: true, version: "v24.11.0" },
      { name: "python", found: false, hint: "install Python 3.9+ and put `python` on PATH" },
      { name: "go", found: true, version: "go version go1.22.1 windows/amd64" },
    ]);
    expect(out.missing).toEqual(["python"]);
    expect(calls.every(([, cwd, to]) => cwd === "/w" && to === 15_000)).toBe(true);
    expect(formatToolchainProblems(out)).toEqual(["python not found: install Python 3.9+ and put `python` on PATH"]);
    expect(formatToolVersions(out)).toBe("node (v24.11.0); go (go version go1.22.1 windows/amd64)");
  });

  it("dedupes by tool name (first spec wins) and runs each check once", async () => {
    let n = 0;
    const out = await runPreflight([spec("node"), spec("node", "node -v", "other hint"), spec("npm")], () => (n++, res(0, "1.0")));
    expect(n).toBe(2);
    expect(out.tools.map((t) => t.name)).toEqual(["node", "npm"]);
  });

  it("weird output: exit 0 with no output is found without a version; very long / ANSI output is trimmed to one line", async () => {
    const out = await runPreflight([spec("a"), spec("b")], (cmd) => (cmd.startsWith("a") ? res(0, "") : res(0, `\u001b[32m${"x".repeat(500)}\u001b[0m\nsecond line`)));
    expect(out.tools[0]).toEqual({ name: "a", found: true });
    expect(out.tools[1]!.version).toBe("x".repeat(120));
    expect(out.missing).toEqual([]);
    expect(formatToolchainProblems(out)).toEqual([]);
  });

  it("exit 0 but timed out, or killed without a code, counts as missing", async () => {
    const out = await runPreflight([spec("slow"), spec("killed")], (cmd) => (cmd.startsWith("slow") ? res(0, "v1", true) : res(null, "")));
    expect(out.missing).toEqual(["slow", "killed"]);
  });

  it("a throwing runner (sync or async) never throws out of runPreflight", async () => {
    const out = await runPreflight([spec("a"), spec("b")], (cmd) => {
      if (cmd.startsWith("a")) throw new Error("spawn EPERM");
      return Promise.reject(new Error("boom"));
    });
    expect(out.missing).toEqual(["a", "b"]);
    expect(out.tools.every((t) => !t.found && !!t.hint)).toBe(true);
  });

  it("a custom timeout is honoured; an empty tool list gives an empty clean report", async () => {
    let seen = 0;
    await runPreflight([spec("a")], (_c, _d, to) => ((seen = to), res(0, "1")), { timeoutMs: 123 });
    expect(seen).toBe(123);
    const empty = await runPreflight([], () => res(0));
    expect(empty).toMatchObject({ tools: [], missing: [] });
  });
});

describe("formatToolchainProblems", () => {
  it("falls back to a generic hint, and reports names listed only in `missing`", () => {
    expect(formatToolchainProblems({ tools: [{ name: "go", found: false }], missing: ["go", "cargo"] })).toEqual([
      "go not found: install it and make sure it is on PATH",
      "cargo not found: install it and make sure it is on PATH",
    ]);
  });
});
