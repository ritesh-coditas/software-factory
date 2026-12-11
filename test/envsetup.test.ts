import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectStack } from "../src/onboard/detect.ts";
import { onboardRepo } from "../src/onboard/index.ts";
import { ENV_ARTIFACT, ensureIntegration } from "../src/pipeline/common.ts";
import { ancestorNodeModules, goldenEnvDir, ignoredDirs, prepareEnvironment, setupEnvFor, verifyToolchain } from "../src/pipeline/envsetup.ts";
import { defaultDataDir } from "../src/env.ts";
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

describe("integration worktree in install mode (golden environment)", () => {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await makeFixture();
  });
  afterAll(() => fx.cleanup());

  it("installs once per base into a verified environment, links it into worktrees, and a failed install creates nothing", () => {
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
    // the worktree LINKS the environment's node_modules; it never installs itself
    expect(fs.realpathSync(path.join(integ.path, "node_modules"))).toContain(path.join("envs", "client"));
    expect(leftovers(integ.path)).toEqual([]);
    expect(ensureIntegration({ ...fx.deps, setupShell: ok }, wo, repo).path).toBe(integ.path);
    // a second work order on the same base reuses the environment: still one install
    const wo1 = fx.newWorkOrder({ title: "same base" });
    ensureIntegration({ ...fx.deps, setupShell: ok }, wo1, repo);
    expect(runs).toBe(1);
    expect(fx.store.getArtifact(wo.id, ENV_ARTIFACT)?.body).toMatchObject({ links: ["node_modules"], setupCmd: "npm ci" });
    cleanupWorkOrder(integ.cache, fx.paths.workRoot, wo.id);
    cleanupWorkOrder(integ.cache, fx.paths.workRoot, wo1.id);

    // a different setup command is a different environment; a broken install fails before any worktree exists
    const wo2 = fx.newWorkOrder({ title: "broken install" });
    const bad = () => ({ code: 1, timedOut: false, tail: "network down", ms: 1 });
    expect(() => ensureIntegration({ ...fx.deps, setupShell: bad }, wo2, { ...repo, setupCmd: "npm ci --broken" })).toThrow(/environment for client@.*failed \(exit 1\).*network down/);
    expect(listWorktrees(integ.cache).filter((w) => w.branch?.includes(wo2.id))).toEqual([]);
    expect(fs.existsSync(goldenEnvDir(fx.paths.dataDir, "client", integ.baseSha, { setupCmd: "npm ci --broken", setupVars: {} }))).toBe(false);
  });

  it("refuses an environment that does not provide the repo's declared toolchain (run wo_1c11: the factory's tsc leaked in)", () => {
    const dir = repoWith({ "package.json": JSON.stringify({ name: "x", devDependencies: { typescript: "5.9.3", eslint: "9" } }), ".gitignore": "node_modules/\n" });
    const root = mk("env-");
    git(root, ["clone", "-q", dir, "c"]);
    const env = path.join(root, "c");
    // typescript installed in the environment, eslint only in a PARENT node_modules
    fs.mkdirSync(path.join(env, "node_modules", "typescript"), { recursive: true });
    fs.writeFileSync(path.join(env, "node_modules", "typescript", "package.json"), JSON.stringify({ name: "typescript", version: "5.9.3" }));
    fs.mkdirSync(path.join(root, "node_modules", "eslint"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "eslint", "package.json"), JSON.stringify({ name: "eslint", version: "1.0.0" }));
    const v = verifyToolchain(env);
    expect(v.toolchain).toEqual({ typescript: "5.9.3" });
    expect(v.problems).toHaveLength(1);
    expect(v.problems[0]).toMatch(/eslint resolves to .*outside the environment/);
    expect(ancestorNodeModules(env)).toContain(path.join(root, "node_modules"));
    expect(ignoredDirs(env)).toEqual(["node_modules"]);
    // a declared tool installed nowhere (a package name no parent directory can provide; Node caches resolutions per process)
    const dir2 = repoWith({ "package.json": JSON.stringify({ name: "y", devDependencies: { mocha: "10" } }) });
    const v2 = verifyToolchain(dir2);
    if (!v2.problems[0]?.includes("outside the environment")) expect(v2.problems[0]).toMatch(/mocha is a declared dependency but is not installed/);
  });
});

describe("defaultDataDir", () => {
  it("is never the factory checkout and never a path with spaces", () => {
    expect(defaultDataDir({ LOCALAPPDATA: "C:\\Users\\ab\\AppData\\Local" }, "win32")).toBe("C:\\Users\\ab\\AppData\\Local\\software-factory");
    expect(defaultDataDir({ LOCALAPPDATA: "C:\\Users\\First Last\\AppData\\Local", SystemDrive: "D:" }, "win32")).toBe("D:\\factory-data");
    expect(defaultDataDir({}, "linux", "/home/a")).toBe("/home/a/.local/share/software-factory");
    expect(defaultDataDir({ XDG_DATA_HOME: "/x" }, "linux", "/home/a")).toBe("/x/software-factory");
    expect(defaultDataDir({}, "darwin", "/Users/First Last")).toBe("/var/tmp/software-factory");
  });
});
