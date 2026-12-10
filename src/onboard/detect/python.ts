import { detectTestCommands } from "../../eval/testcmd.ts";
import type { Ctx, Detected } from "./types.ts";

/** Dev/test requirement files that are installed next to `requirements.txt` (root level only). */
const DEV_REQ = /^(?:requirements[-_.]?(?:dev|test|tests|testing|ci)|(?:dev|test|tests|testing)[-_.]?requirements)\.txt$/i;
/** Optional-dependency groups that conventionally carry the test runner. */
const TEST_EXTRAS = ["test", "tests", "testing", "dev"];

type PyManager = "poetry" | "pdm" | "uv" | "pipenv" | "pip";

/** Body of a `[name]` table of a TOML/INI-style file (up to the next `[...]` header), or undefined when the table is absent. */
function table(text: string, name: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `[${name}]`);
  if (start < 0) return undefined;
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\s*\[/.test(l)) break;
    body.push(l);
  }
  return body.join("\n");
}

/** A test/dev group declared as an extra (pyproject `[project.optional-dependencies]` or setup.cfg `[options.extras_require]`). */
function testExtra(pyproject: string, setupCfg: string): string | undefined {
  const names = new Set<string>();
  for (const body of [table(pyproject, "project.optional-dependencies"), table(setupCfg, "options.extras_require")]) {
    if (!body) continue;
    for (const m of body.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*[=:]/gm)) names.add(m[1]!.toLowerCase());
  }
  return TEST_EXTRAS.find((e) => names.has(e));
}

export function detectPython(ctx: Ctx): Detected | undefined {
  const marker = ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "pytest.ini", "tox.ini"].some((f) => ctx.root.has(f));
  const reqFiles = [...ctx.root].filter((f) => /^requirements[^/]*\.txt$/.test(f) || DEV_REQ.test(f)).sort();
  const testFiles = ctx.files.filter((f) => /(^|\/)test_[^/]*\.py$|_test\.py$/.test(f) && !/(^|\/)(node_modules|venv|\.venv|site-packages)\//.test(f));
  if (!marker && reqFiles.length === 0 && testFiles.length === 0) return undefined;

  const pyproject = ctx.read("pyproject.toml") ?? "";
  const setupCfg = ctx.read("setup.cfg") ?? "";
  const cfgText = ["pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml", "Pipfile", ...reqFiles].map((f) => ctx.read(f) ?? "").join("\n");
  const notes: string[] = [];
  const out: Detected = { stack: "python", notes };

  // ---- test runner: pytest vs unittest -------------------------------------------------------------------------------------------
  const sample = testFiles.slice(0, 25).map((f) => ctx.read(f) ?? "");
  const usesPytest = sample.some((t) => /^\s*(?:import pytest|from pytest\b)|@pytest\./m.test(t) || /^(?:async )?def test_/m.test(t));
  const usesUnittest = sample.some((t) => /\bunittest\b/.test(t) && /TestCase\b/.test(t));
  const pytestEvidence =
    ctx.root.has("pytest.ini") || ctx.files.some((f) => /(^|\/)conftest\.py$/.test(f)) || /pytest/i.test(cfgText) || (usesPytest && !usesUnittest);

  const dt = detectTestCommands(ctx.repo, ctx.ref);
  if (pytestEvidence) {
    const pt = dt?.stack === "python/pytest" ? dt : { targeted: "python -m pytest -q {files}", full: "python -m pytest -q" };
    out.stack = "python/pytest";
    out.test = pt.full;
    out.testTargeted = pt.targeted;
  } else if (testFiles.length > 0) {
    out.stack = "python/unittest";
    out.test = "python -m unittest discover";
    out.testTargeted = "python -m unittest {files}";
    notes.push("no pytest configuration found; assuming stdlib unittest for test_*.py files");
    // `unittest discover` only descends into importable packages (Python 3.11+ dropped namespace-package discovery).
    const dirs = new Set(testFiles.map((f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "")));
    const bare = [...dirs].filter((d) => d !== "" && !ctx.files.includes(`${d}/__init__.py`));
    if (bare.length > 0) notes.push(`unittest discover only finds tests inside packages: ${bare.slice(0, 3).join(", ")} has no __init__.py, so \`python -m unittest discover\` may collect nothing (use -s <dir> or add __init__.py)`);
  }

  // ---- project manager + setup (always through `python -m pip`, so the per-repo venv interpreter is used) --------------------------
  const poetry = ctx.root.has("poetry.lock") || table(pyproject, "tool.poetry") !== undefined;
  const pdm = ctx.root.has("pdm.lock") || table(pyproject, "tool.pdm") !== undefined;
  const uv = ctx.root.has("uv.lock") || table(pyproject, "tool.uv") !== undefined;
  const pipenvOnly = ctx.root.has("Pipfile") && reqFiles.length === 0 && !ctx.root.has("pyproject.toml") && !ctx.root.has("setup.py");
  const manager: PyManager = poetry ? "poetry" : pdm ? "pdm" : uv ? "uv" : pipenvOnly ? "pipenv" : "pip";
  const projectInstallable = ctx.root.has("pyproject.toml") || ctx.root.has("setup.py") || ctx.root.has("setup.cfg");
  const hasBuildSystem = table(pyproject, "build-system") !== undefined;

  const parts: string[] = [];
  const reqs = reqFiles.filter((f) => f === "requirements.txt" || DEV_REQ.test(f)).sort((a, b) => Number(b === "requirements.txt") - Number(a === "requirements.txt"));
  if (manager === "poetry" && ctx.root.has("pyproject.toml") && !hasBuildSystem) {
    // A poetry project without a PEP 517 backend cannot be installed by pip. poetry installs into the ACTIVE venv (the env provider sets VIRTUAL_ENV).
    parts.push("python -m pip install poetry", "python -m poetry install --no-interaction");
    notes.push("poetry project without [build-system]: installing through `python -m poetry install` into the factory venv (unverified path)");
  } else if (manager === "pipenv") {
    parts.push("python -m pip install pipenv", "python -m pipenv install --dev --system");
    notes.push("Pipfile project: installing through `pipenv install --dev --system` into the factory venv (unverified path)");
  } else {
    if (reqs.length > 0) parts.push(`python -m pip install ${reqs.map((f) => `-r ${f}`).join(" ")}`);
    if (projectInstallable) {
      const extra = testExtra(pyproject, setupCfg);
      parts.push(extra ? `python -m pip install -e ".[${extra}]"` : "python -m pip install -e .");
      if (extra) notes.push(`installing the \`${extra}\` extra so the test runner is available`);
      if (manager === "poetry" || manager === "pdm" || manager === "uv") {
        notes.push(`${manager} project: dependencies are installed with pip from pyproject.toml; the lock file and dev dependency groups are not used`);
      }
    }
  }
  if (parts.length > 0) out.setupCmd = parts.join(" && ");

  // src layout that nothing installs and nothing puts on the path: tests cannot import the package.
  const srcLayout = ctx.files.some((f) => /^src\/[^/]+\/__init__\.py$/.test(f));
  if (srcLayout && !projectInstallable && !/pythonpath\s*=/.test(cfgText)) {
    notes.push("src-layout package without pyproject.toml/setup.py/pytest pythonpath: tests may fail to import it");
  }

  // ---- lint / typecheck ------------------------------------------------------------------------------------------------------------
  if (ctx.root.has("ruff.toml") || ctx.root.has(".ruff.toml") || /\[tool\.ruff/.test(cfgText)) out.lint = "ruff check .";
  else if (ctx.root.has(".flake8") || /\[flake8\]/.test(cfgText)) out.lint = "flake8";
  if (ctx.root.has("mypy.ini") || ctx.root.has(".mypy.ini") || /\[tool\.mypy\]|\[mypy[\]:-]/.test(cfgText)) out.typecheck = "mypy .";
  else if (ctx.root.has("pyrightconfig.json") || /\[tool\.pyright\]/.test(cfgText)) out.typecheck = "pyright";
  return out;
}
