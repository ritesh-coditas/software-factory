import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { detectStack } from "../src/onboard/detect/index.ts";
import { pythonEnvProvider, venvBinDir, venvPathVars, venvPython } from "../src/onboard/env/python.ts";
import type { EnvPrepareArgs, EnvRunner } from "../src/onboard/env/types.ts";
import { runShell } from "../src/eval/gitutil.ts";
import { buildRepo } from "./eval-fixture.ts";

// the dir name deliberately contains spaces (this machine's real paths do)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory stack python "));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let counter = 0;
function detect(files: Record<string, string>) {
  const dir = path.join(tmp, `repo${++counter}`, "client repo");
  buildRepo(dir, [{ msg: "init", files }]);
  return detectStack(dir, "HEAD");
}

const PYTEST_TEST = "def test_a():\n    assert True\n";

describe("python detection", () => {
  it("pytest from conftest; requirements.txt + dev requirements install through python -m pip", () => {
    const d = detect({ "requirements.txt": "requests\n", "requirements-dev.txt": "pytest\n", "conftest.py": "", "tests/test_a.py": PYTEST_TEST });
    expect(d.stack).toBe("python/pytest");
    expect(d.test).toBe("python -m pytest -q");
    expect(d.testTargeted).toBe("python -m pytest -q {files}");
    expect(d.setupCmd).toBe("python -m pip install -r requirements.txt -r requirements-dev.txt");
  });

  it("pytest from imports in the test files when there is no config at all", () => {
    expect(detect({ "tests/test_a.py": "import pytest\n\n\ndef test_a():\n    assert True\n" }).stack).toBe("python/pytest");
    expect(detect({ "tests/test_a.py": PYTEST_TEST }).stack).toBe("python/pytest");
  });

  it("unittest when test files are TestCase classes and nothing mentions pytest", () => {
    const d = detect({ "tests/__init__.py": "", "tests/test_a.py": "import unittest\n\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n" });
    expect(d.stack).toBe("python/unittest");
    expect(d.test).toBe("python -m unittest discover");
    expect(d.testTargeted).toBe("python -m unittest {files}");
    expect(d.notes.some((n) => /no pytest configuration/.test(n))).toBe(true);
    expect(d.notes.some((n) => /__init__\.py/.test(n))).toBe(false);
  });

  it("unittest tests in a directory without __init__.py get an honest discovery warning", () => {
    const d = detect({ "tests/test_a.py": "import unittest\n\n\nclass T(unittest.TestCase):\n    pass\n" });
    expect(d.stack).toBe("python/unittest");
    expect(d.notes.some((n) => /no __init__\.py/.test(n))).toBe(true);
  });

  it("pyproject: editable install, with the test/dev extra when the project declares one", () => {
    const plain = detect({ "pyproject.toml": "[project]\nname = 'x'\n", "x/__init__.py": "" });
    expect(plain.setupCmd).toBe("python -m pip install -e .");
    const extra = detect({
      "pyproject.toml": "[project]\nname = 'x'\n\n[project.optional-dependencies]\ndocs = ['sphinx']\ntest = ['pytest']\n\n[tool.pytest.ini_options]\naddopts = '-q'\n",
      "tests/test_a.py": PYTEST_TEST,
    });
    expect(extra.stack).toBe("python/pytest");
    expect(extra.setupCmd).toBe('python -m pip install -e ".[test]"');
    const cfg = detect({ "setup.cfg": "[options.extras_require]\ndev =\n    pytest\n", "setup.py": "from setuptools import setup\nsetup()\n", "tests/test_a.py": PYTEST_TEST });
    expect(cfg.setupCmd).toBe('python -m pip install -e ".[dev]"');
  });

  it("requirements.txt plus a pyproject installs both, requirements first", () => {
    const d = detect({ "requirements.txt": "requests\n", "pyproject.toml": "[project]\nname='x'\n", "tests/test_a.py": PYTEST_TEST });
    expect(d.setupCmd).toBe("python -m pip install -r requirements.txt && python -m pip install -e .");
  });

  it("poetry: pip install when a PEP 517 backend is declared, `poetry install` into the venv otherwise", () => {
    const withBackend = detect({
      "pyproject.toml": "[tool.poetry]\nname='x'\n\n[build-system]\nrequires=['poetry-core']\nbuild-backend='poetry.core.masonry.api'\n",
      "poetry.lock": "",
      "tests/test_a.py": PYTEST_TEST,
    });
    expect(withBackend.setupCmd).toBe("python -m pip install -e .");
    expect(withBackend.notes.some((n) => /poetry project/.test(n))).toBe(true);
    const legacy = detect({ "pyproject.toml": "[tool.poetry]\nname='x'\n", "poetry.lock": "", "tests/test_a.py": PYTEST_TEST });
    expect(legacy.setupCmd).toBe("python -m pip install poetry && python -m poetry install --no-interaction");
  });

  it("uv / pdm projects fall back to pip from pyproject.toml and say so", () => {
    const uv = detect({ "pyproject.toml": "[project]\nname='x'\n", "uv.lock": "", "tests/test_a.py": PYTEST_TEST });
    expect(uv.setupCmd).toBe("python -m pip install -e .");
    expect(uv.notes.some((n) => /uv project/.test(n))).toBe(true);
    const pdm = detect({ "pyproject.toml": "[project]\nname='x'\n[tool.pdm]\n", "tests/test_a.py": PYTEST_TEST });
    expect(pdm.notes.some((n) => /pdm project/.test(n))).toBe(true);
  });

  it("Pipfile-only project goes through pipenv --system inside the venv", () => {
    const d = detect({ Pipfile: "[packages]\nrequests='*'\n", "tests/test_a.py": PYTEST_TEST });
    expect(d.setupCmd).toBe("python -m pip install pipenv && python -m pipenv install --dev --system");
  });

  it("every setup step goes through `python -m` (never a bare pip/poetry), so the venv interpreter is the one used", () => {
    const cases = [
      detect({ "requirements.txt": "x\n", "tests/test_a.py": PYTEST_TEST }),
      detect({ "pyproject.toml": "[project]\nname='x'\n", "tests/test_a.py": PYTEST_TEST }),
      detect({ "pyproject.toml": "[tool.poetry]\nname='x'\n", "tests/test_a.py": PYTEST_TEST }),
      detect({ Pipfile: "", "tests/test_a.py": PYTEST_TEST }),
    ];
    for (const c of cases) for (const step of c.setupCmd!.split(" && ")) expect(step, step).toMatch(/^python -m (pip|poetry|pipenv) /);
  });

  it("no dependencies to install -> no setup command", () => {
    expect(detect({ "pytest.ini": "[pytest]\n", "tests/test_a.py": PYTEST_TEST }).setupCmd).toBeUndefined();
  });

  it("lint and typecheck from the config the repo really has", () => {
    expect(detect({ "ruff.toml": "", "tests/test_a.py": PYTEST_TEST }).lint).toBe("ruff check .");
    expect(detect({ "pyproject.toml": "[tool.ruff.lint]\n", "tests/test_a.py": PYTEST_TEST }).lint).toBe("ruff check .");
    expect(detect({ ".flake8": "[flake8]\n", "tests/test_a.py": PYTEST_TEST }).lint).toBe("flake8");
    expect(detect({ "setup.cfg": "[flake8]\nmax-line-length=100\n", "tests/test_a.py": PYTEST_TEST }).lint).toBe("flake8");
    expect(detect({ "mypy.ini": "[mypy]\n", "tests/test_a.py": PYTEST_TEST }).typecheck).toBe("mypy .");
    expect(detect({ "pyproject.toml": "[tool.mypy]\nstrict=true\n", "tests/test_a.py": PYTEST_TEST }).typecheck).toBe("mypy .");
    expect(detect({ "pyrightconfig.json": "{}", "tests/test_a.py": PYTEST_TEST }).typecheck).toBe("pyright");
    expect(detect({ "pyproject.toml": "[tool.pyright]\n", "tests/test_a.py": PYTEST_TEST }).typecheck).toBe("pyright");
    const none = detect({ "tests/test_a.py": PYTEST_TEST });
    expect(none.lint).toBeUndefined();
    expect(none.typecheck).toBeUndefined();
  });

  it("src layout nothing installs and nothing puts on the path gets a warning; an installable one does not", () => {
    const bad = detect({ "requirements.txt": "x\n", "src/pkg/__init__.py": "", "tests/test_a.py": PYTEST_TEST });
    expect(bad.notes.some((n) => /src-layout/.test(n))).toBe(true);
    const ok = detect({ "pyproject.toml": "[project]\nname='x'\n", "src/pkg/__init__.py": "", "tests/test_a.py": PYTEST_TEST });
    expect(ok.notes.some((n) => /src-layout/.test(n))).toBe(false);
    const path_ = detect({ "requirements.txt": "x\n", "pytest.ini": "[pytest]\npythonpath = src\n", "src/pkg/__init__.py": "", "tests/test_a.py": PYTEST_TEST });
    expect(path_.notes.some((n) => /src-layout/.test(n))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------
// env provider with a scripted runner (no network, no real python)
// ------------------------------------------------------------------------------------------------------------------------------------------

interface Call {
  cmd: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
}

/** Scripted runner: `python -m venv "<dir>"` creates the interpreter file the provider checks for; rules decide other results. */
function scripted(rules: [RegExp, { code: number | null; tail?: string; timedOut?: boolean }][] = [], opts: { createVenv?: boolean } = {}) {
  const calls: Call[] = [];
  const run: EnvRunner = (cmd, cwd, timeoutMs, env) => {
    calls.push({ cmd, cwd, timeoutMs, env });
    const hit = rules.find(([re]) => re.test(cmd))?.[1];
    const venv = /^python -m venv "(.+)"$/.exec(cmd);
    if (venv && !hit && opts.createVenv !== false) {
      const py = venvPython(venv[1]!);
      fs.mkdirSync(path.dirname(py), { recursive: true });
      fs.writeFileSync(py, "");
    }
    return { code: hit ? hit.code : 0, timedOut: hit?.timedOut ?? false, tail: hit?.tail ?? "", ms: 1 };
  };
  return { run, calls };
}

function project(files: Record<string, string>) {
  const dir = path.join(tmp, `proj${++counter}`, "client repo");
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  return dir;
}

function args(over: Partial<EnvPrepareArgs> & { run: EnvRunner; dir: string; dataDir: string }): EnvPrepareArgs {
  return { repoId: "client-repo", relDir: "", stack: "python/pytest", setupCmd: "python -m pip install -r requirements.txt", timeoutMs: 5000, ...over };
}

const pathKeys = (o: Record<string, unknown>) => Object.keys(o).filter((k) => k.toLowerCase() === "path");

describe("python env provider (scripted runner)", () => {
  it("handles python stacks only", () => {
    expect(pythonEnvProvider.handles("python")).toBe(true);
    expect(pythonEnvProvider.handles("python/pytest")).toBe(true);
    expect(pythonEnvProvider.handles("python/unittest")).toBe(true);
    for (const s of ["node/vitest", "go", "rust", "pythonic", "generic/make", "unknown"]) expect(pythonEnvProvider.handles(s), s).toBe(false);
  });

  it("tools: python and pip with checks and install hints", () => {
    const tools = pythonEnvProvider.tools({ stack: "python/pytest" });
    expect(tools.map((t) => t.name)).toEqual(["python", "pip"]);
    expect(tools[0]!.check).toBe("python --version");
    expect(tools[0]!.hint).toMatch(/3\.9/);
    expect(tools[0]!.hint).toMatch(/PATH/);
    expect(tools[1]!.check).toBe("python -m pip --version");
  });

  it("venvPathVars keeps the PATH spelling of the base env, and never produces two PATH keys", () => {
    const win = venvPathVars("C:\\data\\repos\\r\\venv", { Path: "C:\\Windows;C:\\Tools", USERPROFILE: "x" }, "win32");
    expect(win).toEqual({ VIRTUAL_ENV: "C:\\data\\repos\\r\\venv", Path: "C:\\data\\repos\\r\\venv\\Scripts;C:\\Windows;C:\\Tools" });
    const posix = venvPathVars("/data/repos/r/venv", { PATH: "/usr/bin:/bin" }, "linux");
    expect(posix).toEqual({ VIRTUAL_ENV: "/data/repos/r/venv", PATH: "/data/repos/r/venv/bin:/usr/bin:/bin" });
    expect(pathKeys(venvPathVars("/v", { PATH: "/a", Path: "" }, "linux"))).toEqual(["PATH"]);
    expect(venvPathVars("/v", {}, "linux")).toEqual({ VIRTUAL_ENV: "/v", PATH: "/v/bin" });
    expect(venvPathVars("C:\\v", {}, "win32")).toEqual({ VIRTUAL_ENV: "C:\\v", Path: "C:\\v\\Scripts" });
    expect(venvBinDir("/v", "linux")).toBe("/v/bin");
    expect(venvPython("C:\\v", "win32")).toBe("C:\\v\\Scripts\\python.exe");
  });

  it("creates ONE venv under the data dir, runs setup with the venv first on PATH, and returns the env vars", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const dir = project({ "requirements.txt": "requests\n" });
    const { run, calls } = scripted();
    const env = await pythonEnvProvider.prepare(args({ run, dir, dataDir }));

    const venvDir = path.join(dataDir, "repos", "client-repo", "venv");
    expect(env.kind).toBe("python");
    expect(env.dir).toBe(venvDir);
    expect(env.links).toEqual([]);
    expect(env.vars.VIRTUAL_ENV).toBe(venvDir);
    expect(env.vars.PIP_REQUIRE_VIRTUALENV).toBe("1");
    expect(env.vars.PIP_DISABLE_PIP_VERSION_CHECK).toBe("1");
    expect(env.vars.PYTHONDONTWRITEBYTECODE).toBe("1");
    expect(env.vars.PIP_CACHE_DIR).toBe(path.join(dataDir, "cache", "pip"));
    expect(fs.existsSync(env.vars.PIP_CACHE_DIR!)).toBe(true);

    // PATH: exactly one key, same spelling as process.env, venv bin dir first, original PATH still behind it
    const procKey = pathKeys(process.env as Record<string, unknown>)[0]!;
    expect(pathKeys(env.vars)).toEqual([procKey]);
    const value = env.vars[procKey]!;
    expect(value.startsWith(venvBinDir(venvDir) + path.delimiter)).toBe(true);
    expect(value.endsWith(process.env[procKey]!)).toBe(true);

    // commands: venv creation (global python, no venv vars needed), setup and the pytest probe run with the venv env
    expect(calls[0]!.cmd).toBe(`python -m venv "${venvDir}"`);
    expect(calls[0]!.cwd).toBe(dir);
    expect(calls[1]!.cmd).toBe("python -m pip install -r requirements.txt");
    expect(calls[1]!.env).toEqual(env.vars);
    expect(calls[2]!.cmd).toBe("python -m pytest --version");
    expect(calls.every((c) => c.timeoutMs === 5000)).toBe(true);

    // nothing written outside <data>/repos/<id>/ and <data>/cache/
    const top = fs.readdirSync(dataDir).sort();
    expect(top).toEqual(["cache", "repos"]);
    expect(fs.readdirSync(path.join(dataDir, "repos"))).toEqual(["client-repo"]);
  });

  it("a package gets its own venv named after the slug of its relDir", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const dir = project({ "requirements.txt": "x\n" });
    const { run } = scripted();
    const a = await pythonEnvProvider.prepare(args({ run, dir, dataDir, relDir: "services/Api Core" }));
    const b = await pythonEnvProvider.prepare(args({ run, dir, dataDir, relDir: "" }));
    expect(a.dir).toBe(path.join(dataDir, "repos", "client-repo", "venv-services-api-core"));
    expect(b.dir).toBe(path.join(dataDir, "repos", "client-repo", "venv"));
  });

  it("is idempotent: a healthy venv with unchanged manifests is reused, a changed manifest re-runs setup only", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const dir = project({ "requirements.txt": "requests\n" });
    const first = scripted();
    const e1 = await pythonEnvProvider.prepare(args({ run: first.run, dir, dataDir }));
    expect(first.calls.length).toBeGreaterThan(1);

    const second = scripted();
    const e2 = await pythonEnvProvider.prepare(args({ run: second.run, dir, dataDir }));
    expect(second.calls).toEqual([]);
    expect(e2.dir).toBe(e1.dir);
    expect(e2.vars).toEqual(e1.vars);
    expect(e2.notes.join(" ")).toMatch(/reused/);

    fs.writeFileSync(path.join(dir, "requirements.txt"), "requests\nrich\n");
    const third = scripted();
    const e3 = await pythonEnvProvider.prepare(args({ run: third.run, dir, dataDir }));
    expect(third.calls.map((c) => c.cmd)).toEqual(["python -m pip install -r requirements.txt", "python -m pytest --version"]);
    expect(e3.notes.join(" ")).toMatch(/manifests changed/);

    // a venv whose interpreter vanished is rebuilt from scratch
    fs.rmSync(venvPython(e3.dir!));
    const fourth = scripted();
    await pythonEnvProvider.prepare(args({ run: fourth.run, dir, dataDir }));
    expect(fourth.calls[0]!.cmd).toMatch(/^python -m venv /);
  });

  it("installs pytest into the venv only when the project does not bring it", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const dir = project({ "requirements.txt": "requests\n" });
    const missing = scripted([[/-m pytest --version/, { code: 1, tail: "No module named pytest" }]]);
    const env = await pythonEnvProvider.prepare(args({ run: missing.run, dir, dataDir }));
    expect(missing.calls.map((c) => c.cmd)).toContain("python -m pip install pytest");
    expect(env.vars.VIRTUAL_ENV).toBeDefined();
    expect(env.notes.join(" ")).toMatch(/installed pytest/);

    const present = scripted();
    await pythonEnvProvider.prepare(args({ run: present.run, dir: project({ "requirements.txt": "q\n" }), dataDir: fs.mkdtempSync(path.join(tmp, "data ")) }));
    expect(present.calls.map((c) => c.cmd)).not.toContain("python -m pip install pytest");

    // unittest needs no probe at all
    const ut = scripted();
    await pythonEnvProvider.prepare(args({ run: ut.run, dir: project({ "requirements.txt": "q\n" }), dataDir: fs.mkdtempSync(path.join(tmp, "data ")), stack: "python/unittest" }));
    expect(ut.calls.some((c) => /pytest/.test(c.cmd))).toBe(false);
  });

  it("no setup command: venv only, no install", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const { run, calls } = scripted();
    const env = await pythonEnvProvider.prepare(args({ run, dir: project({}), dataDir, setupCmd: undefined, stack: "python/unittest" }));
    expect(calls.map((c) => c.cmd)).toEqual([`python -m venv "${env.dir}"`]);
    expect(env.notes.join(" ")).toMatch(/no setup command/);
  });

  it("never throws: a failed venv creation returns notes with the output tail and no vars", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const { run } = scripted([[/-m venv/, { code: 1, tail: "Error: Command '[python, -m, ensurepip]' returned non-zero exit status 1." }]]);
    const env = await pythonEnvProvider.prepare(args({ run, dir: project({}), dataDir }));
    expect(env.kind).toBe("python");
    expect(env.vars).toEqual({});
    expect(env.links).toEqual([]);
    expect(env.notes.join("\n")).toMatch(/creating the venv failed \(exit 1\).*ensurepip/s);
  });

  it("never throws: venv command 'succeeds' but no interpreter appears", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const { run } = scripted([], { createVenv: false });
    const env = await pythonEnvProvider.prepare(args({ run, dir: project({}), dataDir }));
    expect(env.vars).toEqual({});
    expect(env.notes.join(" ")).toMatch(/creating the venv failed/);
  });

  it("never throws: failed or timed-out setup returns notes with the tail; the next run retries (no marker written)", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const dir = project({ "requirements.txt": "nonexistent-pkg\n" });
    const bad = scripted([[/pip install -r/, { code: 1, tail: "ERROR: No matching distribution found for nonexistent-pkg" }]]);
    const env = await pythonEnvProvider.prepare(args({ run: bad.run, dir, dataDir }));
    expect(env.vars).toEqual({});
    expect(env.notes.join(" ")).toMatch(/failed \(exit 1\).*No matching distribution/);

    const timeout = scripted([[/pip install -r/, { code: null, timedOut: true, tail: "Collecting" }]]);
    const env2 = await pythonEnvProvider.prepare(args({ run: timeout.run, dir, dataDir }));
    expect(env2.notes.join(" ")).toMatch(/timed out after 5000ms/);

    const good = scripted();
    const env3 = await pythonEnvProvider.prepare(args({ run: good.run, dir, dataDir }));
    expect(good.calls.map((c) => c.cmd)).toContain("python -m pip install -r requirements.txt");
    expect(env3.vars.VIRTUAL_ENV).toBeDefined();
  });

  it("never throws: a runner that throws is turned into notes", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmp, "data "));
    const run: EnvRunner = () => {
      throw new Error("spawn exploded");
    };
    const env = await pythonEnvProvider.prepare(args({ run, dir: project({}), dataDir }));
    expect(env.vars).toEqual({});
    expect(env.notes.join(" ")).toMatch(/spawn exploded/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------
// real venv: global site-packages must be untouched
// ------------------------------------------------------------------------------------------------------------------------------------------

const hasPython = spawnSync("python", ["--version"], { encoding: "utf8" }).status === 0;
const pipList = () => {
  const r = spawnSync("python", ["-m", "pip", "list", "--format=json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(r.stdout) as { name: string; version: string }[];
};

describe("python env provider (real python -m venv)", () => {
  it.skipIf(!hasPython)(
    "creates a working venv under the data dir and leaves the global site-packages unchanged",
    async () => {
      const dataDir = fs.mkdtempSync(path.join(tmp, "real data "));
      const dir = project({ "tests/test_a.py": "def test_a():\n    assert True\n" });
      const before = pipList();

      const env = await pythonEnvProvider.prepare({
        repoId: "real-repo",
        dataDir,
        dir,
        relDir: "",
        stack: "python",
        setupCmd: undefined, // no dependencies: setup skipped, nothing is fetched from the network
        timeoutMs: 180_000,
        run: runShell,
      });

      expect(env.notes.join("\n")).not.toMatch(/failed/);
      const venvDir = path.join(dataDir, "repos", "real-repo", "venv");
      expect(env.dir).toBe(venvDir);
      expect(fs.existsSync(venvPython(venvDir))).toBe(true);
      expect(fs.existsSync(path.join(venvDir, "pyvenv.cfg"))).toBe(true);

      // the venv interpreter really is isolated: its prefix is the venv, and it resolves first when `python` is run with the returned vars
      const probe = runShell('python -c "import sys; print(sys.prefix)"', dir, 60_000, env.vars);
      expect(probe.code).toBe(0);
      expect(path.resolve(probe.tail.trim())).toBe(path.resolve(venvDir));

      // pip inside the venv is refused outside a venv and writes to the venv's own site-packages
      const pipv = runShell("python -m pip --version", dir, 60_000, env.vars);
      expect(pipv.code).toBe(0);
      expect(pipv.tail.toLowerCase()).toContain(venvDir.toLowerCase());

      // global interpreter: identical package list before and after
      expect(pipList()).toEqual(before);

      // idempotent on the real thing
      const again = await pythonEnvProvider.prepare({ repoId: "real-repo", dataDir, dir, relDir: "", stack: "python", timeoutMs: 180_000, run: () => { throw new Error("must not run anything"); } });
      expect(again.dir).toBe(venvDir);
      expect(again.notes.join(" ")).toMatch(/reused/);
    },
    300_000,
  );
});
