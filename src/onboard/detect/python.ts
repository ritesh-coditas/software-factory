import { detectTestCommands } from "../../eval/testcmd.ts";
import type { Ctx, Detected } from "./types.ts";

export function detectPython(ctx: Ctx): Detected | undefined {
  const marker = ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "pytest.ini", "tox.ini"].some((f) => ctx.root.has(f));
  const reqFiles = [...ctx.root].filter((f) => /^requirements[^/]*\.txt$/.test(f));
  const testFiles = ctx.files.filter((f) => /(^|\/)test_[^/]*\.py$|_test\.py$/.test(f));
  if (!marker && reqFiles.length === 0 && testFiles.length === 0) return undefined;

  const cfgText = ["pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml", ...reqFiles].map((f) => ctx.read(f) ?? "").join("\n");
  const pytestEvidence = ctx.root.has("pytest.ini") || ctx.files.some((f) => /(^|\/)conftest\.py$/.test(f)) || /pytest/i.test(cfgText);
  const notes: string[] = [];
  const out: Detected = { stack: "python", notes };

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
  }
  if (reqFiles.includes("requirements.txt")) out.setupCmd = "python -m pip install -r requirements.txt";
  else if (ctx.root.has("pyproject.toml") || ctx.root.has("setup.py")) out.setupCmd = "python -m pip install -e .";

  if (ctx.root.has("ruff.toml") || ctx.root.has(".ruff.toml") || /\[tool\.ruff/.test(cfgText)) out.lint = "ruff check .";
  else if (ctx.root.has(".flake8") || /\[flake8\]/.test(cfgText)) out.lint = "flake8";
  if (ctx.root.has("mypy.ini") || /\[tool\.mypy\]|\[mypy\]/.test(cfgText)) out.typecheck = "mypy .";
  else if (ctx.root.has("pyrightconfig.json")) out.typecheck = "pyright";
  return out;
}
