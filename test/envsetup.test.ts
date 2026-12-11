import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectStack } from "../src/onboard/detect.ts";
import { onboardRepo } from "../src/onboard/index.ts";
import { ensureIntegration } from "../src/pipeline/common.ts";
import { prepareEnvironment, setupEnvFor } from "../src/pipeline/envsetup.ts";
import { withVenvPath } from "../src/worker/guard.ts";
import { cleanupWorkOrder, leftovers, listWorktrees } from "../src/vcs/index.ts";
import { makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { git } from "../src/eval/gitutil.ts";

const tmp: string[] = [];
const mk = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  tmp.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
});

function repoWith(files: Record<string, string>): string {
  const dir = path.join(mk("envsetup-"), "r");
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  return dir;
}

describe("python setup detection", () => {
  const det = (files: Record<string, string>) => {
    const dir = repoWith(files);
    return detectStack(dir, "HEAD");
  };
  const base = { "pyproject.toml": "[tool.pytest.ini_options]\n", "tests/test_a.py": "def test_a():\n    assert True\n" };

  it("picks the tool from the lockfile, venv inside the worktree", () => {
    expect(det({ ...base, "uv.lock": "" }).setupCmd).toBe("uv sync --frozen");
    const poetry = det({ ...base, "poetry.lock": "" });
    expect(poetry.setupCmd).toBe("poetry install --no-interaction");
    expect(poetry.setupVars).toEqual({ POETRY_VIRTUALENVS_IN_PROJECT: "1" });
    const pipenv = det({ ...base, "Pipfile.lock": "{}" });
    expect(pipenv.setupCmd).toBe("pipenv sync --dev");
    expect(pipenv.setupVars).toEqual({ PIPENV_VENV_IN_PROJECT: "1" });
    expect(det({ "requirements.txt": "requests\n", ...base }).setupCmd).toMatch(/^python -m venv \.venv && python -m pip --python \.venv install -r requirements\.txt$/);
  });
});

describe("onboarding env mode", () => {
  const nodeWithDeps = { "package.json": JSON.stringify({ name: "x", dependencies: { left: "1.0.0" }, scripts: { test: "node --test" } }), "package-lock.json": "{}" };

  it("defaults to install per worktree; --link-deps keeps link mode; --setup-cmd overrides; '-' disables", async () => {
    const dir = repoWith(nodeWithDeps);
    const data = mk("data-");
    const a = await onboardRepo({ sourcePath: dir, dataDir: data, repoId: "a" });
    expect(a).toMatchObject({ envMode: "install", setupCmd: "npm ci" });
    const b = await onboardRepo({ sourcePath: dir, dataDir: data, repoId: "b", linkDeps: true });
    expect(b.envMode).toBe("link");
    const c = await onboardRepo({ sourcePath: dir, dataDir: data, repoId: "c", setupCmd: "pnpm install --frozen-lockfile", setupEnv: ["NPM_TOKEN"] });
    expect(c).toMatchObject({ envMode: "install", setupCmd: "pnpm install --frozen-lockfile", setupEnv: ["NPM_TOKEN"] });
    const d = await onboardRepo({ sourcePath: dir, dataDir: data, repoId: "d", setupCmd: null });
    expect(d.envMode).toBe("link");
    expect(d.setupCmd).toBeUndefined();
    await expect(onboardRepo({ sourcePath: dir, dataDir: data, repoId: "e", setupEnv: ["bad name"] })).rejects.toThrow(/environment variable name/);
  });
});

describe("prepareEnvironment", () => {
  const repo = (over: object) => ({ envMode: "install", setupCmd: "npm ci", setupTimeoutMs: 1000, setupEnv: [], setupVars: {}, ...over }) as never;
  const wt = () => {
    const d = mk("wt-");
    git(d, ["init", "-q"]);
    return d;
  };

  it("does nothing in link mode or without a command", () => {
    const fake = () => {
      throw new Error("must not run");
    };
    expect(prepareEnvironment({ setupShell: fake }, repo({ envMode: "link" }), wt()).ran).toBe(false);
    expect(prepareEnvironment({ setupShell: fake }, repo({ setupCmd: undefined }), wt()).ran).toBe(false);
  });

  it("runs the command in the worktree with the tool vars + allowlisted host vars only, and hides what it installed", () => {
    const d = wt();
    let seen: { cmd: string; cwd: string; env?: NodeJS.ProcessEnv } | undefined;
    const setupShell = (cmd: string, cwd: string, _t: number, env?: NodeJS.ProcessEnv) => {
      seen = { cmd, cwd, ...(env ? { env } : {}) };
      fs.mkdirSync(path.join(cwd, "node_modules"), { recursive: true });
      return { code: 0, timedOut: false, tail: "", ms: 5 };
    };
    process.env.FACTORY_TEST_TOKEN = "s3cret";
    try {
      const r = prepareEnvironment({ setupShell }, repo({ setupVars: { A: "1" }, setupEnv: ["FACTORY_TEST_TOKEN", "NOT_SET_ANYWHERE"] }), d);
      expect(r).toMatchObject({ ran: true, ok: true });
      expect(seen).toMatchObject({ cmd: "npm ci", cwd: d, env: { A: "1", FACTORY_TEST_TOKEN: "s3cret" } });
      expect(Object.keys(seen!.env!)).not.toContain("NOT_SET_ANYWHERE");
      expect(leftovers(d).some((e) => e.path.startsWith("node_modules"))).toBe(false);
    } finally {
      delete process.env.FACTORY_TEST_TOKEN;
    }
  });

  it("reports failure and timeout with the output tail", () => {
    const fail = prepareEnvironment({ setupShell: () => ({ code: 1, timedOut: false, tail: "ERESOLVE boom", ms: 1 }) }, repo({}), wt());
    expect(fail.ok).toBe(false);
    expect(fail.detail).toMatch(/failed \(exit 1\).*ERESOLVE boom/);
    const slow = prepareEnvironment({ setupShell: () => ({ code: null, timedOut: true, tail: "", ms: 1000 }) }, repo({}), wt());
    expect(slow.detail).toMatch(/timed out after 1000ms/);
  });

  it("setupEnvFor never leaks other host variables", () => {
    expect(setupEnvFor({ setupVars: { X: "1" }, setupEnv: ["A"] }, { A: "a", B: "b" })).toEqual({ X: "1", A: "a" });
  });
});

describe("withVenvPath", () => {
  it("puts <cwd>/.venv first on PATH only when it exists", () => {
    const d = mk("venv-");
    expect(withVenvPath({ PATH: "/usr/bin" }, d)).toEqual({ PATH: "/usr/bin" });
    const bin = path.join(d, ".venv", process.platform === "win32" ? "Scripts" : "bin");
    fs.mkdirSync(bin, { recursive: true });
    const env = withVenvPath({ PATH: "/usr/bin" }, d);
    expect(env.PATH!.startsWith(bin + path.delimiter)).toBe(true);
    expect(env.VIRTUAL_ENV).toBe(path.join(d, ".venv"));
  });
});

describe("integration worktree in install mode", () => {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await makeFixture();
  });
  afterAll(() => fx.cleanup());

  it("installs once on creation, is idempotent, and a failed install leaves no worktree behind", () => {
    let runs = 0;
    const ok = (cmd: string, cwd: string) => {
      runs++;
      fs.mkdirSync(path.join(cwd, "node_modules", "dep"), { recursive: true });
      return { code: 0, timedOut: false, tail: "", ms: 1 };
    };
    const repo = { ...fx.repo, envMode: "install" as const, setupCmd: "npm ci" };
    const wo = fx.newWorkOrder({ title: "install" });
    const integ = ensureIntegration({ ...fx.deps, setupShell: ok }, wo, repo);
    expect(fs.existsSync(path.join(integ.path, "node_modules", "dep"))).toBe(true);
    expect(leftovers(integ.path)).toEqual([]);
    expect(ensureIntegration({ ...fx.deps, setupShell: ok }, wo, repo).path).toBe(integ.path);
    expect(runs).toBe(1);
    cleanupWorkOrder(integ.cache, fx.paths.workRoot, wo.id);

    const wo2 = fx.newWorkOrder({ title: "broken install" });
    const bad = () => ({ code: 1, timedOut: false, tail: "network down", ms: 1 });
    expect(() => ensureIntegration({ ...fx.deps, setupShell: bad }, wo2, repo)).toThrow(/failed \(exit 1\).*network down/);
    expect(listWorktrees(integ.cache).filter((w) => w.branch?.includes(wo2.id))).toEqual([]);
  });
});
