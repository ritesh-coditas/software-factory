import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runShell } from "../src/eval/gitutil.ts";
import { linkRepoEnv, repoShell } from "../src/pipeline/common.ts";
import { onboardRepo, type CommandRunner } from "../src/onboard/index.ts";
import type { RepoConfig } from "../src/schemas/index.ts";
import type { PipelineDeps } from "../src/pipeline/types.ts";
import { scrubExtraEnv } from "../src/worker/guard.ts";

const tmps: string[] = [];
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `${p}-`));
  tmps.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

describe("per-repo environment reaches commands without leaking secrets", () => {
  it("scrubExtraEnv keeps venv/cache vars, drops secret-looking names, allows only the npm cache locations", () => {
    const out = scrubExtraEnv({
      VIRTUAL_ENV: "/data/venv",
      PIP_CACHE_DIR: "/data/cache/pip",
      npm_config_cache: "/data/cache/npm",
      npm_config_store_dir: "/data/cache/pnpm",
      npm_config_userconfig: "/home/me/.npmrc",
      NPM_TOKEN: "secret",
      OPENAI_API_KEY: "sk-1",
      GITHUB_TOKEN: "ghp",
    } as unknown as Record<string, string>);
    expect(Object.keys(out).sort()).toEqual(["PIP_CACHE_DIR", "VIRTUAL_ENV", "npm_config_cache", "npm_config_store_dir"]);
  });

  it("runShell layers extraEnv over the scrubbed env and still drops secrets passed in it", () => {
    const dir = tmp("env-shell");
    const prev = process.env.FACTORY_TEST_SECRET_KEY;
    process.env.FACTORY_TEST_SECRET_KEY = "leak-me";
    try {
      const r = runShell(`node -e "console.log([process.env.VIRTUAL_ENV, process.env.FACTORY_TEST_SECRET_KEY, process.env.MY_API_KEY].join('|'))"`, dir, 30_000, { VIRTUAL_ENV: "/v", MY_API_KEY: "nope" });
      expect(r.code).toBe(0);
      expect(r.tail.trim()).toBe("/v||") /* undefined joins as empty */;
    } finally {
      if (prev === undefined) delete process.env.FACTORY_TEST_SECRET_KEY;
      else process.env.FACTORY_TEST_SECRET_KEY = prev;
    }
  });

  const repoWith = (env: RepoConfig["env"]) => ({ env }) as unknown as RepoConfig;

  it("repoShell is the injected shell itself when the repo has no environment, and forwards the vars when it has one", async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const deps = { shell: (_c: string, _d: string, _t: number, env?: Record<string, string>) => (seen.push(env), { code: 0, timedOut: false, tail: "", ms: 1 }) } as unknown as PipelineDeps;
    expect(repoShell(deps, repoWith(undefined))).toBe(deps.shell);
    await repoShell(deps, repoWith({ kind: "python", vars: { VIRTUAL_ENV: "/v" }, links: [], preparedAt: "t", notes: [] }))("x", ".", 1);
    expect(seen).toEqual([{ VIRTUAL_ENV: "/v" }]);
  });

  it("linkRepoEnv links the prepared node_modules into a worktree, never replaces an existing path, and is idempotent", () => {
    const store = tmp("env-deps");
    const target = path.join(store, "node_modules");
    fs.mkdirSync(path.join(target, "left"), { recursive: true });
    fs.writeFileSync(path.join(target, "left", "index.js"), "x");
    const wt = tmp("env-wt");
    const repo = repoWith({ kind: "node", vars: {}, links: [{ name: "node_modules", target }, { name: "packages/a/node_modules", target }], preparedAt: "t", notes: [] });
    linkRepoEnv(wt, repo);
    linkRepoEnv(wt, repo);
    expect(fs.existsSync(path.join(wt, "node_modules", "left", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(wt, "packages", "a", "node_modules", "left", "index.js"))).toBe(true);
    // a real directory already at the link path wins
    const wt2 = tmp("env-wt2");
    fs.mkdirSync(path.join(wt2, "node_modules"));
    fs.writeFileSync(path.join(wt2, "node_modules", "mine.txt"), "mine");
    linkRepoEnv(wt2, repo);
    expect(fs.readFileSync(path.join(wt2, "node_modules", "mine.txt"), "utf8")).toBe("mine");
  });
});

describe("monorepo onboarding (scripted runner)", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  function monorepo(): string {
    const dir = tmp("mono");
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "t@t");
    git(dir, "config", "user.name", "t");
    git(dir, "config", "core.autocrlf", "false");
    const put = (f: string, c: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), c);
    };
    put("package.json", JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }));
    for (const p of ["a", "b"]) {
      put(`packages/${p}/package.json`, JSON.stringify({ name: p, scripts: { test: "node --test" } }));
      put(`packages/${p}/test/x.test.js`, "require('node:test')('x', () => {});\n");
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
    return dir;
  }

  it("detects the packages, runs each package's commands in its own directory, and records a per-package baseline", async () => {
    const dir = monorepo();
    const data = tmp("mono-data");
    const calls: Array<{ cmd: string; cwd: string }> = [];
    const run: CommandRunner = (cmd, cwd) => {
      calls.push({ cmd, cwd });
      return { code: cwd.endsWith(path.join("packages", "b")) && cmd.includes("test") ? 1 : 0, timedOut: false, tail: "", ms: 1 };
    };
    const cfg = await onboardRepo({ sourcePath: dir, dataDir: data, runBaseline: true, approveHostExec: true, baselineRuns: 1, run, preflight: false });
    expect(cfg.packages.map((p) => p.root).sort()).toEqual(["packages/a", "packages/b"]);
    const a = cfg.packages.find((p) => p.root === "packages/a")!;
    const b = cfg.packages.find((p) => p.root === "packages/b")!;
    expect(a.commands.test?.baseline).toBe("pass");
    expect(b.commands.test?.baseline).toBe("fail");
    expect(cfg.warnings.some((w) => /baseline RED: packages\/b: test/.test(w))).toBe(true);
    const testRuns = calls.filter((c) => /test/.test(c.cmd) && !/install|ci\b/.test(c.cmd));
    expect(testRuns.some((c) => c.cwd.endsWith(path.join("packages", "a")))).toBe(true);
    expect(testRuns.some((c) => c.cwd.endsWith(path.join("packages", "b")))).toBe(true);
  });
});
