#!/usr/bin/env node
// Capture REAL pytest / unittest failure output for the red-classifier fixtures (PLAN-PHASE2 M10, K6).
//
//   node scripts/red-capture/python.mjs            # (re)generate test/fixtures/red/python/**
//
// Every scenario builds a throwaway project in an OS temp dir (outside the repo), runs the real runner with the global `python`
// (capture only; this is NOT the factory's per-repo venv) and stores the raw combined stdout+stderr exactly as `runShell` sees it
// (CI=1, NO_COLOR=1, FORCE_COLOR=0, stdout then stderr, last 6000 chars). The class in the file name is the HUMAN label, decided from
// how the failing project was constructed; it is never derived from the classifier:
//   assertion  tests RAN and an assertion/expectation failed (the only good reason for red)
//   import     a module could not be imported / collected (missing module or name, circular import, conftest import error)
//   syntax     the code does not parse
//   infra      environment/config/tooling/timeouts/fixture+setup errors/no tests ran/bad runner arguments
//   unknown    tests ran and died with an ordinary non-assertion exception in the test body (NameError, TypeError, ...)
// Only the temp-dir path and the user name are rewritten (to <TMP> and <user>) so the committed fixtures carry no local paths.
// Fixture line 1 is `# exit: <code>` (`null` when the run was killed by the timeout), the rest is the output.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outRoot = path.resolve(here, "..", "..", "test", "fixtures", "red", "python");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "red-capture-py-"));

/** @type {{runner: "pytest"|"unittest", kind: string, name: string, files: Record<string,string>, cmd: string, timeoutMs?: number}[]} */
const scenarios = [];
const add = (runner, kind, name, files, cmd, extra = {}) => scenarios.push({ runner, kind, name, files, cmd, ...extra });
const PT = "python -m pytest -q";
const UT = "python -m unittest discover";

const CALC = `def add(a, b):
    return a + b


def div(a, b):
    return a / b


def clamp(x, lo, hi):
    return max(lo, min(x, hi))
`;
const PKG = { "tests/__init__.py": "" };

// ===================================================================== pytest: assertion =====================================================================
add("pytest", "assertion", "assert-false", { "tests/test_a.py": `def test_a():\n    assert False\n` }, PT);
add("pytest", "assertion", "assert-eq-int", { "calc.py": CALC, "tests/test_a.py": `from calc import clamp\n\n\ndef test_clamp_low():\n    assert clamp(-5, 0, 3) == 1\n` }, PT);
add(
  "pytest",
  "assertion",
  "assert-eq-str-diff",
  { "tests/test_a.py": `def test_greeting():\n    greeting = "Hello, wrold! This is a rather long greeting string"\n    assert greeting == "Hello, world! This is a rather long greeting string"\n` },
  PT,
);
add("pytest", "assertion", "assert-list-diff", { "tests/test_a.py": `def test_lists():\n    assert [1, 2, 3, 4] == [1, 2, 4, 3]\n` }, PT);
add("pytest", "assertion", "assert-dict-diff", { "tests/test_a.py": `def test_dicts():\n    got = {"a": 1, "b": 2, "c": [1, 2]}\n    assert got == {"a": 1, "b": 3, "c": [1, 2, 3]}\n` }, PT);
add("pytest", "assertion", "assert-in", { "tests/test_a.py": `def test_in():\n    names = ["ann", "bob"]\n    assert "carol" in names\n` }, PT);
add("pytest", "assertion", "assert-isinstance", { "tests/test_a.py": `def test_type():\n    assert isinstance("x", int)\n` }, PT);
add("pytest", "assertion", "assert-with-message", { "tests/test_a.py": `def test_msg():\n    total = 3\n    assert total == 4, "expected four items in the cart"\n` }, PT);
add(
  "pytest",
  "assertion",
  "raises-not-raised",
  { "calc.py": CALC, "tests/test_a.py": `import pytest\nfrom calc import add\n\n\ndef test_raises():\n    with pytest.raises(ValueError):\n        add(1, 2)\n` },
  PT,
);
add(
  "pytest",
  "assertion",
  "parametrized",
  {
    "calc.py": CALC,
    "tests/test_a.py": `import pytest\nfrom calc import add\n\n\n@pytest.mark.parametrize("a,b,expected", [(1, 2, 3), (2, 2, 5), (0, 0, 1), (-1, 1, 0)])\ndef test_add(a, b, expected):\n    assert add(a, b) == expected\n`,
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "mixed-pass-fail",
  {
    "calc.py": CALC,
    "tests/test_a.py": `from calc import add, clamp\n\n\ndef test_ok_1():\n    assert add(1, 1) == 2\n\n\ndef test_bad_1():\n    assert add(1, 1) == 3\n\n\ndef test_ok_2():\n    assert clamp(5, 0, 3) == 3\n\n\ndef test_bad_2():\n    assert clamp(5, 0, 3) == 5\n\n\ndef test_ok_3():\n    assert True\n`,
  },
  PT,
);
add("pytest", "assertion", "pytest-fail-explicit", { "tests/test_a.py": `import pytest\n\n\ndef test_not_done():\n    pytest.fail("feature not implemented yet")\n` }, PT);
add("pytest", "assertion", "approx", { "tests/test_a.py": `import pytest\n\n\ndef test_float():\n    assert 0.1 + 0.2 == pytest.approx(0.4)\n` }, PT);
add("pytest", "assertion", "raise-assertionerror", { "tests/test_a.py": `def test_manual():\n    raise AssertionError("manual failure")\n` }, PT);
add(
  "pytest",
  "assertion",
  "class-based",
  { "calc.py": CALC, "tests/test_a.py": `from calc import add\n\n\nclass TestAdd:\n    def test_pos(self):\n        assert add(1, 2) == 3\n\n    def test_neg(self):\n        assert add(-1, -2) == -2\n` },
  PT,
);
add(
  "pytest",
  "assertion",
  "xfail-strict-xpass",
  { "tests/test_a.py": `import pytest\n\n\n@pytest.mark.xfail(strict=True)\ndef test_should_fail():\n    assert 1 + 1 == 2\n` },
  PT,
);
add(
  "pytest",
  "assertion",
  "helper-assert",
  {
    "helpers.py": `def check_positive(x):\n    assert x > 0, f"{x} is not positive"\n`,
    "tests/test_a.py": `from helpers import check_positive\n\n\ndef test_pos():\n    check_positive(-3)\n`,
  },
  PT,
);
add("pytest", "assertion", "fail-fast-x", { "tests/test_a.py": `def test_one():\n    assert 1 == 2\n\n\ndef test_two():\n    assert 2 == 3\n` }, `${PT} -x`);
add("pytest", "assertion", "tb-short", { "calc.py": CALC, "tests/test_a.py": `from calc import add\n\n\ndef test_add():\n    assert add(2, 2) == 5\n` }, `${PT} --tb=short`);
add("pytest", "assertion", "tb-line", { "calc.py": CALC, "tests/test_a.py": `from calc import add\n\n\ndef test_add():\n    assert add(2, 2) == 5\n` }, `${PT} --tb=line`);
add("pytest", "assertion", "tb-native", { "calc.py": CALC, "tests/test_a.py": `from calc import add\n\n\ndef test_add():\n    assert add(2, 2) == 5\n` }, `${PT} --tb=native`);
add("pytest", "assertion", "tb-no", { "calc.py": CALC, "tests/test_a.py": `from calc import add\n\n\ndef test_add():\n    assert add(2, 2) == 5\n` }, `${PT} --tb=no`);
add("pytest", "assertion", "verbose-full-header", { "calc.py": CALC, "tests/test_a.py": `from calc import add\n\n\ndef test_add():\n    assert add(2, 2) == 5\n` }, "python -m pytest -v");
add(
  "pytest",
  "assertion",
  "unittest-style-under-pytest",
  { "calc.py": CALC, "tests/test_a.py": `import unittest\nfrom calc import add\n\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 1), 3)\n` },
  PT,
);
add(
  "pytest",
  "assertion",
  "fixture-data-assert",
  {
    "conftest.py": `import pytest\n\n\n@pytest.fixture\ndef cart():\n    return {"items": ["a", "b"]}\n`,
    "tests/test_a.py": `def test_cart(cart):\n    assert len(cart["items"]) == 3\n`,
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "async-anyio-assert",
  { "tests/test_a.py": `import pytest\n\n\n@pytest.mark.anyio\nasync def test_async():\n    assert 1 + 1 == 3\n`, "conftest.py": `import pytest\n\n\n@pytest.fixture\ndef anyio_backend():\n    return "asyncio"\n` },
  PT,
);
add(
  "pytest",
  "assertion",
  "async-unmarked-beside-failure",
  { "tests/test_a.py": `async def test_async_unmarked():\n    assert True\n\n\ndef test_sync():\n    assert [] == [1]\n` },
  PT,
);
add(
  "pytest",
  "assertion",
  "doctest-failure",
  { "calc.py": `def add(a, b):\n    """Add two numbers.\n\n    >>> add(1, 2)\n    4\n    """\n    return a + b\n` },
  "python -m pytest -q --doctest-modules",
);
add(
  "pytest",
  "assertion",
  "source-mentions-importerror",
  {
    "calc.py": CALC,
    "tests/test_a.py": `import pytest\nfrom calc import add\n\n\ndef test_import_guard():\n    with pytest.raises(ImportError):\n        import json\n    assert add(1, 1) == 2\n\n\ndef test_other():\n    # fallback when ModuleNotFoundError or ImportError is raised by an optional dependency\n    assert add(2, 2) == 5\n`,
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "stdout-mentions-modulenotfound",
  { "tests/test_a.py": `def test_noisy():\n    print("probe: ModuleNotFoundError: No module named 'x' (expected, optional)")\n    assert 1 == 2\n` },
  PT,
);
add(
  "pytest",
  "assertion",
  "cov-plugin-assert",
  { "calc.py": CALC, "tests/test_a.py": `from calc import add\n\n\ndef test_add():\n    assert add(1, 2) == 4\n` },
  `${PT} --cov=calc`,
);
add(
  "pytest",
  "assertion",
  "many-failures",
  { "calc.py": CALC, "tests/test_a.py": Array.from({ length: 12 }, (_, i) => `def test_case_${i}():\n    assert ${i} + 1 == ${i + 2}\n`).join("\n\n") },
  PT,
);
add(
  "pytest",
  "assertion",
  "ini-addopts-tb-short",
  {
    "pytest.ini": `[pytest]\naddopts = -ra --tb=short\ntestpaths = tests\n`,
    "calc.py": CALC,
    "tests/test_a.py": `from calc import div\n\n\ndef test_div():\n    assert div(7, 2) == 3\n`,
  },
  "python -m pytest",
);
add(
  "pytest",
  "assertion",
  "targeted-file-args",
  { "calc.py": CALC, "tests/test_a.py": `def test_other():\n    assert True\n`, "tests/test_b.py": `from calc import clamp\n\n\ndef test_clamp():\n    assert clamp(9, 0, 3) == 9\n` },
  `${PT} tests/test_b.py`,
);

// ===================================================================== pytest: import =====================================================================
add("pytest", "import", "missing-module", { "tests/test_a.py": `from mathlib import clamp\n\n\ndef test_x():\n    assert clamp(1, 0, 2) == 1\n` }, PT);
add("pytest", "import", "cannot-import-name", { "calc.py": CALC, "tests/test_a.py": `from calc import multiply\n\n\ndef test_x():\n    assert multiply(2, 3) == 6\n` }, PT);
add("pytest", "import", "missing-submodule", { "pkg/__init__.py": "", "tests/test_a.py": `from pkg.shapes import area\n\n\ndef test_x():\n    assert area(2) == 4\n` }, PT);
add(
  "pytest",
  "import",
  "circular-import",
  { "a.py": `from b import fb\n\n\ndef fa():\n    return fb()\n`, "b.py": `from a import fa\n\n\ndef fb():\n    return 1\n`, "tests/test_a.py": `from a import fa\n\n\ndef test_x():\n    assert fa() == 1\n` },
  PT,
);
add("pytest", "import", "relative-import-no-parent", { "helpers.py": "VALUE = 1\n", "tests/test_a.py": `from .. import helpers\n\n\ndef test_x():\n    assert helpers.VALUE == 1\n` }, PT);
add(
  "pytest",
  "import",
  "conftest-import-error",
  { "conftest.py": `import fixtures_that_do_not_exist\n`, "tests/test_a.py": `def test_x():\n    assert True\n` },
  PT,
);
add(
  "pytest",
  "import",
  "one-collection-error-among-passing",
  { "calc.py": CALC, "tests/test_ok.py": `from calc import add\n\n\ndef test_ok():\n    assert add(1, 1) == 2\n`, "tests/test_bad.py": `from calc import nothing_here\n\n\ndef test_bad():\n    assert nothing_here() is None\n` },
  PT,
);
add(
  "pytest",
  "import",
  "continue-on-collection-errors-with-assertion",
  { "calc.py": CALC, "tests/test_ok.py": `from calc import add\n\n\ndef test_fail():\n    assert add(1, 1) == 3\n`, "tests/test_bad.py": `import not_a_real_module_here\n\n\ndef test_bad():\n    pass\n` },
  `${PT} --continue-on-collection-errors`,
);
add(
  "pytest",
  "import",
  "import-file-mismatch",
  { "a/test_dup.py": `def test_a():\n    assert True\n`, "b/test_dup.py": `def test_b():\n    assert True\n` },
  PT,
);
add(
  "pytest",
  "import",
  "import-in-test-body",
  { "tests/test_a.py": `def test_lazy():\n    from featurelib import thing\n    assert thing() == 1\n` },
  PT,
);
add("pytest", "import", "src-layout-not-installed", { "src/mypkg/__init__.py": `def hello():\n    return "hi"\n`, "tests/test_a.py": `from mypkg import hello\n\n\ndef test_hello():\n    assert hello() == "hi"\n` }, PT);
add(
  "pytest",
  "import",
  "import-star-missing-all",
  { "pkg/__init__.py": `__all__ = ["ghost"]\n`, "tests/test_a.py": `from pkg import *\n\n\ndef test_x():\n    assert True\n` },
  PT,
);

// ===================================================================== pytest: syntax =====================================================================
add("pytest", "syntax", "invalid-syntax-test", { "tests/test_a.py": `def test_x(:\n    assert True\n` }, PT);
add("pytest", "syntax", "invalid-syntax-source", { "calc.py": `def add(a, b)\n    return a + b\n`, "tests/test_a.py": `from calc import add\n\n\ndef test_x():\n    assert add(1, 2) == 3\n` }, PT);
add("pytest", "syntax", "indentation-unexpected-indent", { "tests/test_a.py": `def test_x():\n    x = 1\n      y = 2\n    assert x == 1\n` }, PT);
add("pytest", "syntax", "indentation-expected-block", { "tests/test_a.py": `def test_x():\nassert True\n` }, PT);
add("pytest", "syntax", "tab-error", { "tests/test_a.py": "def test_x():\n        x = 1\n\ty = 2\n    assert x == 1\n" }, PT);
add("pytest", "syntax", "unterminated-string", { "tests/test_a.py": `def test_x():\n    s = "abc\n    assert s\n` }, PT);
add("pytest", "syntax", "positional-after-keyword", { "tests/test_a.py": `def f(a, b):\n    return a\n\n\ndef test_x():\n    assert f(a=1, 2) == 1\n` }, PT);
add("pytest", "syntax", "unclosed-paren", { "tests/test_a.py": `def test_x():\n    assert sum([1, 2, 3] == 6\n` }, PT);
add("pytest", "syntax", "conftest-indentation", { "conftest.py": `import pytest\n\n  @pytest.fixture\ndef f():\n    return 1\n`, "tests/test_a.py": `def test_x():\n    assert True\n` }, PT);
add("pytest", "syntax", "return-outside-function", { "tests/test_a.py": `return 5\n\n\ndef test_x():\n    assert True\n` }, PT);

// ===================================================================== pytest: infra =====================================================================
add("pytest", "infra", "no-tests-collected", { "tests/test_a.py": `x = 1\n` }, PT);
add("pytest", "infra", "empty-tests-dir", { "tests/.keep": "" }, "python -m pytest -q tests");
add("pytest", "infra", "k-selects-nothing", { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} -k nonexistent_name`);
add("pytest", "infra", "unrecognized-arguments", { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} --bogus-flag`);
add("pytest", "infra", "xdist-missing-n-flag", { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} -n 2`);
add("pytest", "infra", "timeout-plugin-missing", { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} --timeout=5`);
add("pytest", "infra", "addopts-unknown-flag", { "pytest.ini": `[pytest]\naddopts = --not-a-pytest-option=1\n`, "tests/test_a.py": `def test_a():\n    assert True\n` }, "python -m pytest");
add("pytest", "infra", "file-not-found", { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} tests/test_nope.py`);
add("pytest", "infra", "config-file-missing", { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} -c nope.ini`);
add("pytest", "infra", "rootdir-missing", { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} --rootdir=does_not_exist_dir`);
add("pytest", "infra", "pytest-module-not-installed", { "tests/test_a.py": `def test_a():\n    assert True\n` }, "python -I -m pytest -q");
add("pytest", "infra", "interpreter-cannot-open-script", { "tests/test_a.py": `def test_a():\n    assert True\n` }, "python run_tests_missing.py");
add("pytest", "infra", "command-not-found", { "tests/test_a.py": `def test_a():\n    assert True\n` }, "pytest_runner_that_does_not_exist -q");
add("pytest", "infra", "bad-ini-no-section-header", { "pytest.ini": `addopts = -q\n`, "tests/test_a.py": `def test_a():\n    assert True\n` }, "python -m pytest");
add("pytest", "infra", "strict-markers-unknown", { "pytest.ini": `[pytest]\naddopts = --strict-markers\n`, "tests/test_a.py": `import pytest\n\n\n@pytest.mark.slow\ndef test_a():\n    assert True\n` }, "python -m pytest -q");
add("pytest", "infra", "plugin-not-importable", { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} -p no_such_pytest_plugin`);
add("pytest", "infra", "required-plugins-missing", { "pytest.ini": `[pytest]\nrequired_plugins = pytest-nonexistent-plugin\n`, "tests/test_a.py": `def test_a():\n    assert True\n` }, "python -m pytest -q");
add("pytest", "infra", "fixture-not-found", { "tests/test_a.py": `def test_a(db_connection):\n    assert db_connection\n` }, PT);
add(
  "pytest",
  "infra",
  "fixture-raises-in-setup",
  { "conftest.py": `import pytest\n\n\n@pytest.fixture\ndef db():\n    raise RuntimeError("database is not reachable")\n`, "tests/test_a.py": `def test_a(db):\n    assert db\n` },
  PT,
);
add(
  "pytest",
  "infra",
  "fixture-teardown-error",
  { "conftest.py": `import pytest\n\n\n@pytest.fixture\ndef res():\n    yield 1\n    raise OSError("cannot release resource")\n`, "tests/test_a.py": `def test_a(res):\n    assert res == 1\n` },
  PT,
);
add(
  "pytest",
  "infra",
  "setup-function-error",
  { "tests/test_a.py": `def setup_function(function):\n    raise ValueError("setup exploded")\n\n\ndef test_a():\n    assert True\n` },
  PT,
);
add(
  "pytest",
  "infra",
  "fixture-error-plus-assertion",
  {
    "conftest.py": `import pytest\n\n\n@pytest.fixture\ndef broken():\n    raise RuntimeError("fixture failed")\n`,
    "tests/test_a.py": `def test_asserts():\n    assert 1 == 2\n\n\ndef test_uses_broken(broken):\n    assert True\n`,
  },
  PT,
);
add("pytest", "infra", "memory-error", { "tests/test_a.py": `def test_big():\n    x = [0] * (10 ** 13)\n    assert x\n` }, PT);
add("pytest", "infra", "connection-refused", { "tests/test_a.py": `import socket\n\n\ndef test_net():\n    s = socket.create_connection(("127.0.0.1", 1), timeout=2)\n    s.close()\n` }, PT);
add("pytest", "infra", "hang-timeout", { "tests/test_a.py": `import time\n\n\ndef test_hang():\n    time.sleep(25)\n    assert True\n` }, PT, { timeoutMs: 4000 });
add("pytest", "infra", "collection-hangs-timeout", { "tests/test_a.py": `import time\n\ntime.sleep(25)\n\n\ndef test_x():\n    assert True\n` }, PT, { timeoutMs: 4000 });
add("pytest", "infra", "deprecated-pytest-plugins-conftest", { "conftest.py": `pytest_plugins = ["plugin_that_is_not_there"]\n`, "tests/test_a.py": `def test_a():\n    assert True\n` }, PT);
add("pytest", "infra", "internal-error-conftest-hook", { "conftest.py": `def pytest_collection_modifyitems(config, items):\n    raise RuntimeError("hook bug")\n`, "tests/test_a.py": `def test_a():\n    assert True\n` }, PT);

// ===================================================================== pytest: unknown (ordinary exception in the test body) =====================================================================
add("pytest", "unknown", "zero-division", { "calc.py": CALC, "tests/test_a.py": `from calc import div\n\n\ndef test_div():\n    assert div(1, 0) == 0\n` }, PT);
add("pytest", "unknown", "attribute-error-missing-function", { "calc.py": CALC, "tests/test_a.py": `import calc\n\n\ndef test_mul():\n    assert calc.mul(2, 3) == 6\n` }, PT);
add("pytest", "unknown", "name-error", { "tests/test_a.py": `def test_x():\n    assert undefined_helper(3) == 3\n` }, PT);
add("pytest", "unknown", "type-error-wrong-arity", { "calc.py": CALC, "tests/test_a.py": `from calc import add\n\n\ndef test_x():\n    assert add(1, 2, 3) == 6\n` }, PT);
add("pytest", "unknown", "key-error", { "tests/test_a.py": `def test_x():\n    cfg = {"a": 1}\n    assert cfg["b"] == 2\n` }, PT);
add("pytest", "unknown", "raises-wrong-exception", { "calc.py": CALC, "tests/test_a.py": `import pytest\nfrom calc import add\n\n\ndef test_x():\n    with pytest.raises(ValueError):\n        add(1, "a")\n` }, PT);
add("pytest", "unknown", "not-implemented", { "tests/test_a.py": `def feature():\n    raise NotImplementedError("later")\n\n\ndef test_x():\n    assert feature() == 1\n` }, PT);

// ===================================================================== unittest: assertion =====================================================================
const UTHEAD = `import unittest\nfrom calc import add, clamp\n\n\n`;
const ut = (body) => ({ "calc.py": CALC, ...PKG, "tests/test_a.py": `${UTHEAD}${body}\n\n\nif __name__ == "__main__":\n    unittest.main()\n` });
add("unittest", "assertion", "assert-equal", ut(`class T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 1), 3)\n`), UT);
add("unittest", "assertion", "assert-true", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertTrue(add(1, 1) == 3)\n`), UT);
add("unittest", "assertion", "assert-in", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertIn(5, [1, 2, 3])\n`), UT);
add("unittest", "assertion", "assert-raises-not-raised", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        with self.assertRaises(ValueError):\n            add(1, 2)\n`), UT);
add("unittest", "assertion", "assert-almost-equal", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertAlmostEqual(0.1 + 0.2, 0.4, places=5)\n`), UT);
add("unittest", "assertion", "assert-list-equal-diff", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertListEqual([1, 2, 3, 4], [1, 2, 4, 3])\n`), UT);
add("unittest", "assertion", "assert-dict-equal-diff", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertDictEqual({"a": 1, "b": 2}, {"a": 1, "b": 3, "c": 4})\n`), UT);
add("unittest", "assertion", "assert-multiline-str-diff", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertMultiLineEqual("line one\\nline two\\nline three", "line one\\nline 2\\nline three")\n`), UT);
add("unittest", "assertion", "assert-regex", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertRegex("hello world", r"^bye")\n`), UT);
add("unittest", "assertion", "assert-is-none", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertIsNone(add(1, 2))\n`), UT);
add("unittest", "assertion", "self-fail", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.fail("not implemented yet")\n`), UT);
add("unittest", "assertion", "subtest-failures", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        for a, b, e in [(1, 1, 2), (2, 2, 5), (3, 3, 7)]:\n            with self.subTest(a=a, b=b):\n                self.assertEqual(add(a, b), e)\n`), UT);
add("unittest", "assertion", "mixed-pass-fail", ut(`class T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(add(1, 1), 2)\n\n    def test_bad(self):\n        self.assertEqual(clamp(9, 0, 3), 9)\n\n    def test_ok2(self):\n        self.assertTrue(True)\n\n    def test_bad2(self):\n        self.assertFalse(True)\n`), UT);
add("unittest", "assertion", "unexpected-success", ut(`class T(unittest.TestCase):\n    @unittest.expectedFailure\n    def test_x(self):\n        self.assertEqual(add(1, 1), 2)\n`), UT);
add(
  "unittest",
  "assertion",
  "mock-not-called",
  ut(`from unittest import mock\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        m = mock.Mock()\n        m.assert_called_once()\n`),
  UT,
);
add("unittest", "assertion", "verbose", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(2, 2), 5)\n`), `${UT} -v`);
add("unittest", "assertion", "failfast", ut(`class T(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(1, 2)\n\n    def test_b(self):\n        self.assertEqual(2, 3)\n`), `${UT} -f`);
add("unittest", "assertion", "locals-flag", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        total = add(2, 2)\n        self.assertEqual(total, 5)\n`), `${UT} --locals`);
add("unittest", "assertion", "buffer-flag-captured-output", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        print("debug output from the test")\n        self.assertEqual(add(2, 2), 5)\n`), `${UT} -b`);
add(
  "unittest",
  "assertion",
  "async-isolated",
  ut(`class T(unittest.IsolatedAsyncioTestCase):\n    async def test_x(self):\n        self.assertEqual(add(1, 1), 3)\n`),
  UT,
);
add(
  "unittest",
  "assertion",
  "run-script-directly",
  { "calc.py": CALC, "test_a.py": `import unittest\nfrom calc import add\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(1, 1), 3)\n\n\nif __name__ == "__main__":\n    unittest.main()\n` },
  "python test_a.py",
);
add("unittest", "assertion", "targeted-file-path", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(1, 1), 3)\n`), "python -m unittest tests/test_a.py");
add("unittest", "assertion", "targeted-dotted-name", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(1, 1), 3)\n`), "python -m unittest tests.test_a.T.test_x");
add(
  "unittest",
  "assertion",
  "source-mentions-importerror",
  ut(`class T(unittest.TestCase):\n    def test_guard(self):\n        # optional dependency: ImportError / ModuleNotFoundError is tolerated\n        try:\n            import json\n        except ImportError:\n            json = None\n        self.assertIsNone(json)\n`),
  UT,
);
add(
  "unittest",
  "assertion",
  "many-failures",
  { "calc.py": CALC, ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n${Array.from({ length: 10 }, (_, i) => `    def test_case_${i}(self):\n        self.assertEqual(${i}, ${i + 1})\n`).join("\n")}` },
  UT,
);
add(
  "unittest",
  "assertion",
  "setup-ok-test-fails",
  { "calc.py": CALC, ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def setUp(self):\n        self.items = [1, 2]\n\n    def test_len(self):\n        self.assertEqual(len(self.items), 3)\n` },
  UT,
);
add(
  "unittest",
  "assertion",
  "load-tests-style-suite",
  { "calc.py": CALC, ...PKG, "tests/test_a.py": `import unittest\n\n\nclass A(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual("a".upper(), "B")\n\n\nclass B(unittest.TestCase):\n    def test_b(self):\n        self.assertEqual(1, 1)\n` },
  `${UT} -p "test_*.py" -s tests -t .`,
);

// ===================================================================== unittest: import =====================================================================
add("unittest", "import", "missing-module", { ...PKG, "tests/test_a.py": `import unittest\nfrom mathlib import clamp\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(clamp(1, 0, 2), 1)\n` }, UT);
add("unittest", "import", "cannot-import-name", { "calc.py": CALC, ...PKG, "tests/test_a.py": `import unittest\nfrom calc import multiply\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(multiply(2, 3), 6)\n` }, UT);
add("unittest", "import", "missing-submodule", { "pkg/__init__.py": "", ...PKG, "tests/test_a.py": `import unittest\nfrom pkg.shapes import area\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(area(2), 4)\n` }, UT);
add(
  "unittest",
  "import",
  "circular-import",
  { "a.py": `from b import fb\n\n\ndef fa():\n    return fb()\n`, "b.py": `from a import fa\n\n\ndef fb():\n    return 1\n`, ...PKG, "tests/test_a.py": `import unittest\nfrom a import fa\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(fa(), 1)\n` },
  UT,
);
add("unittest", "import", "one-bad-module-among-passing", { "calc.py": CALC, ...PKG, "tests/test_ok.py": `import unittest\nfrom calc import add\n\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(add(1, 1), 2)\n`, "tests/test_bad.py": `import unittest\nimport not_a_real_module_here\n\n\nclass T(unittest.TestCase):\n    def test_bad(self):\n        pass\n` }, UT);
add(
  "unittest",
  "import",
  "import-error-beside-assertion",
  { "calc.py": CALC, ...PKG, "tests/test_ok.py": `import unittest\nfrom calc import add\n\n\nclass T(unittest.TestCase):\n    def test_fail(self):\n        self.assertEqual(add(1, 1), 3)\n`, "tests/test_bad.py": `import unittest\nfrom calc import nothing_here\n\n\nclass T(unittest.TestCase):\n    def test_bad(self):\n        pass\n` },
  UT,
);
add("unittest", "import", "targeted-dotted-module-missing", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n` }, "python -m unittest tests.test_does_not_exist");
add("unittest", "import", "relative-import-no-parent", { "helpers.py": "VALUE = 1\n", ...PKG, "tests/test_a.py": `import unittest\nfrom ... import helpers\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(helpers.VALUE, 1)\n` }, UT);
add("unittest", "import", "src-layout-not-installed", { "src/mypkg/__init__.py": `def hello():\n    return "hi"\n`, ...PKG, "tests/test_a.py": `import unittest\nfrom mypkg import hello\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(hello(), "hi")\n` }, UT);
add("unittest", "import", "run-script-missing-module", { ...PKG, "tests/test_a.py": `import unittest\nimport nothing_installed_here\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n` }, "python tests/test_a.py");

// ===================================================================== unittest: syntax =====================================================================
add("unittest", "syntax", "invalid-syntax-test", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(:\n        pass\n` }, UT);
add("unittest", "syntax", "invalid-syntax-source", { "calc.py": `def add(a, b)\n    return a + b\n`, ...PKG, "tests/test_a.py": `import unittest\nfrom calc import add\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(1, 2), 3)\n` }, UT);
add("unittest", "syntax", "indentation-unexpected-indent", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        a = 1\n          b = 2\n` }, UT);
add("unittest", "syntax", "indentation-expected-block", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n    pass\n` }, UT);
add("unittest", "syntax", "unterminated-string", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        s = 'abc\n        self.assertTrue(s)\n` }, UT);
add("unittest", "syntax", "run-script-directly", { "tests/test_a.py": `import unittest\n\nclass T(unittest.TestCase):\n    def test_x(self)\n        pass\n` }, "python tests/test_a.py");
add("unittest", "syntax", "unclosed-bracket", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual([1, 2, 3, 3)\n` }, UT);
add("unittest", "syntax", "bad-keyword-assignment", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        if x = 1:\n            pass\n` }, UT);

// ===================================================================== unittest: infra =====================================================================
add("unittest", "infra", "setup-error", { "calc.py": CALC, ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def setUp(self):\n        raise RuntimeError("database is not reachable")\n\n    def test_x(self):\n        self.assertTrue(True)\n` }, UT);
add("unittest", "infra", "setupclass-error", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    @classmethod\n    def setUpClass(cls):\n        raise OSError("cannot create fixture directory")\n\n    def test_x(self):\n        self.assertTrue(True)\n` }, UT);
add("unittest", "infra", "teardown-error", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def tearDown(self):\n        raise OSError("cannot release resource")\n\n    def test_x(self):\n        self.assertTrue(True)\n` }, UT);
add("unittest", "infra", "setupmodule-error", { ...PKG, "tests/test_a.py": `import unittest\n\n\ndef setUpModule():\n    raise RuntimeError("module fixture failed")\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertTrue(True)\n` }, UT);
add("unittest", "infra", "unrecognized-arguments", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n` }, `${UT} --bogus-flag`);
add("unittest", "infra", "start-dir-not-importable", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n` }, `${UT} -s no_such_dir`);
add("unittest", "infra", "test-name-not-in-module", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n` }, "python -m unittest tests.test_a.T.test_missing");
add("unittest", "infra", "interpreter-cannot-open-script", { ...PKG }, "python tests/test_missing.py");
add("unittest", "infra", "hang-timeout", { ...PKG, "tests/test_a.py": `import time\nimport unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        time.sleep(25)\n` }, UT, { timeoutMs: 4000 });
add("unittest", "infra", "memory-error", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        x = [0] * (10 ** 13)\n        self.assertTrue(x)\n` }, UT);
add("unittest", "infra", "connection-refused", { ...PKG, "tests/test_a.py": `import socket\nimport unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        socket.create_connection(("127.0.0.1", 1), timeout=2)\n` }, UT);
add("unittest", "infra", "command-not-found", { ...PKG }, "unittest_runner_that_does_not_exist discover");
add("unittest", "infra", "setup-error-beside-assertion", { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass A(unittest.TestCase):\n    def test_fail(self):\n        self.assertEqual(1, 2)\n\n\nclass B(unittest.TestCase):\n    def setUp(self):\n        raise RuntimeError("fixture failed")\n\n    def test_b(self):\n        pass\n` }, UT);
add("unittest", "infra", "pytest-style-discover-pattern-missing-dir", { "calc.py": CALC }, `${UT} -s tests -t .`);

// ===================================================================== unittest: unknown (ordinary exception in the test body) =====================================================================
add("unittest", "unknown", "zero-division", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        from calc import div\n        self.assertEqual(div(1, 0), 0)\n`), UT);
add("unittest", "unknown", "attribute-error-missing-function", ut(`import calc\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(calc.mul(2, 3), 6)\n`), UT);
add("unittest", "unknown", "name-error", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(undefined_helper(3), 3)\n`), UT);
add("unittest", "unknown", "type-error-wrong-arity", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(1, 2, 3), 6)\n`), UT);
add("unittest", "unknown", "key-error", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual({"a": 1}["b"], 2)\n`), UT);
add("unittest", "unknown", "raises-wrong-exception", ut(`class T(unittest.TestCase):\n    def test_x(self):\n        with self.assertRaises(ValueError):\n            add(1, "a")\n`), UT);

// ===================================================================== held-out batch =====================================================================
// Written and captured AFTER the detectors had been tuned on the scenarios above: the classifier's agreement on these (file names start
// with `ho-`) is the honest estimate of how it behaves on output it was not tuned on. The labels are again set by construction.
const HO = "ho-";
add("pytest", "assertion", `${HO}is-none`, { "tests/test_a.py": `def f():\n    return 3\n\n\ndef test_x():\n    assert f() is None\n` }, PT);
add("pytest", "assertion", `${HO}not-in`, { "tests/test_a.py": `def test_x():\n    assert "a" not in "banana"\n` }, PT);
add("pytest", "assertion", `${HO}len-zero`, { "tests/test_a.py": `def test_x():\n    items = [1, 2]\n    assert len(items) == 0\n` }, PT);
add("pytest", "assertion", `${HO}raises-match-mismatch`, { "tests/test_a.py": `import pytest\n\n\ndef test_x():\n    with pytest.raises(ValueError, match="alpha"):\n        raise ValueError("beta")\n` }, PT);
add("pytest", "assertion", `${HO}warns-not-emitted`, { "tests/test_a.py": `import pytest\n\n\ndef test_x():\n    with pytest.warns(UserWarning):\n        pass\n` }, PT);
add("pytest", "assertion", `${HO}capsys`, { "tests/test_a.py": `def test_x(capsys):\n    print("hello")\n    out = capsys.readouterr().out\n    assert out == "bye\\n"\n` }, PT);
add("pytest", "assertion", `${HO}tmp-path-content`, { "tests/test_a.py": `def test_x(tmp_path):\n    p = tmp_path / "f.txt"\n    p.write_text("abc")\n    assert p.read_text() == "abd"\n` }, PT);
add("pytest", "assertion", `${HO}monkeypatch`, { "tests/test_a.py": `import os\n\n\ndef test_x(monkeypatch):\n    monkeypatch.setenv("MODE", "dev")\n    assert os.environ["MODE"] == "prod"\n` }, PT);
add("pytest", "assertion", `${HO}assert-plus-deprecation-warning`, { "tests/test_a.py": `import warnings\n\n\ndef test_x():\n    warnings.warn("old api", DeprecationWarning)\n    assert 1 == 2\n` }, PT);
add("pytest", "assertion", `${HO}maxfail-2`, { "tests/test_a.py": `def test_a():\n    assert 0\n\n\ndef test_b():\n    assert 0\n\n\ndef test_c():\n    assert 0\n` }, `${PT} --maxfail=2`);
add("pytest", "assertion", `${HO}vv-extra-verbose-diff`, { "tests/test_a.py": `def test_x():\n    assert {"k": [1, 2, 3]} == {"k": [1, 2, 4]}\n` }, `${PT} -vv`);
add("pytest", "assertion", `${HO}module-scoped-fixture`, { "conftest.py": `import pytest\n\n\n@pytest.fixture(scope="module")\ndef data():\n    return [3, 1, 2]\n`, "tests/test_a.py": `def test_sorted(data):\n    assert data == sorted(data)\n` }, PT);
add("pytest", "assertion", `${HO}ra-flag-with-skip-and-xfail`, { "tests/test_a.py": `import pytest\n\n\n@pytest.mark.skip(reason="not now")\ndef test_s():\n    pass\n\n\n@pytest.mark.xfail(reason="known bug")\ndef test_x():\n    assert 0\n\n\ndef test_real():\n    assert "x" == "y"\n` }, "python -m pytest -q -ra");
add("pytest", "assertion", `${HO}source-mentions-syntaxerror`, { "tests/test_a.py": `import pytest\n\n\ndef test_compile_rejects_garbage():\n    with pytest.raises(SyntaxError):\n        compile("x = (", "<s>", "exec")\n    assert [1] == [2]\n` }, PT);
add("pytest", "import", `${HO}name-missing-in-helper-module`, { "tests/__init__.py": "", "tests/helpers.py": `VALUE = 1\n`, "tests/test_a.py": `from tests.helpers import MISSING\n\n\ndef test_x():\n    assert MISSING\n` }, PT);
add("pytest", "import", `${HO}not-a-package`, { "tests/test_a.py": `import os.nothing\n\n\ndef test_x():\n    pass\n` }, PT);
add("pytest", "import", `${HO}conftest-cannot-import-name`, { "calc.py": CALC, "conftest.py": `from calc import absent_name\n`, "tests/test_a.py": `def test_x():\n    assert True\n` }, PT);
add("pytest", "import", `${HO}package-init-raises-importerror`, { "pkg/__init__.py": `raise ImportError("optional dependency missing")\n`, "tests/test_a.py": `import pkg\n\n\ndef test_x():\n    assert pkg\n` }, PT);
add("pytest", "syntax", `${HO}python2-print`, { "tests/test_a.py": `def test_x():\n    print "hello"\n    assert True\n` }, PT);
add("pytest", "syntax", `${HO}await-outside-function`, { "tests/test_a.py": `import asyncio\n\nawait asyncio.sleep(0)\n\n\ndef test_x():\n    assert True\n` }, PT);
add("pytest", "syntax", `${HO}invalid-decimal-literal`, { "tests/test_a.py": `def test_x():\n    assert 1abc == 1\n` }, PT);
add("pytest", "syntax", `${HO}unindent-mismatch`, { "tests/test_a.py": `def test_x():\n        a = 1\n    assert a == 1\n` }, PT);
add("pytest", "syntax", `${HO}source-module-fstring-error`, { "calc.py": `def label(n):\n    return f"{n!z}"\n`, "tests/test_a.py": `from calc import label\n\n\ndef test_x():\n    assert label(1) == "1"\n` }, PT);
add("pytest", "infra", `${HO}k-expression-invalid`, { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} -k "a and"`);
add("pytest", "infra", `${HO}m-expression-invalid`, { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} -m "bad ( expr"`);
add("pytest", "infra", `${HO}import-mode-invalid`, { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} --import-mode=bogus`);
add("pytest", "infra", `${HO}minversion-too-new`, { "pytest.ini": `[pytest]\nminversion = 99.0\n`, "tests/test_a.py": `def test_a():\n    assert True\n` }, "python -m pytest -q");
add("pytest", "infra", `${HO}xdist-plugin-missing`, { "tests/test_a.py": `def test_a():\n    assert True\n` }, `${PT} -p xdist`);
add("pytest", "infra", `${HO}python-directory-without-main`, { "tests/test_a.py": `def test_a():\n    assert True\n` }, "python tests");
add("pytest", "infra", `${HO}testpaths-dir-missing`, { "pytest.ini": `[pytest]\ntestpaths = nonexistent_dir\n` }, "python -m pytest -q");
add("pytest", "infra", `${HO}import-error-in-plugin-conftest-hook`, { "conftest.py": `def pytest_configure(config):\n    import hook_dependency_that_is_absent\n`, "tests/test_a.py": `def test_a():\n    assert True\n` }, PT);
add("pytest", "unknown", `${HO}none-attribute`, { "tests/test_a.py": `def find():\n    return None\n\n\ndef test_x():\n    assert find().name == "a"\n` }, PT);
add("pytest", "unknown", `${HO}index-error`, { "tests/test_a.py": `def test_x():\n    assert [][0] == 1\n` }, PT);
add("pytest", "unknown", `${HO}recursion-error`, { "tests/test_a.py": `def f(n):\n    return f(n + 1)\n\n\ndef test_x():\n    assert f(0) == 1\n` }, PT);
add("pytest", "unknown", `${HO}file-not-found-in-test`, { "tests/test_a.py": `def test_x():\n    with open("data/input.csv") as fh:\n        assert fh.read()\n` }, PT);
add("pytest", "unknown", `${HO}unicode-decode`, { "tests/test_a.py": `def test_x():\n    assert b"\\xff\\xfe".decode("utf-8") == ""\n` }, PT);

const UT_HEAD = `import unittest\nfrom calc import add\n\n\n`;
const ut2 = (body) => ({ "calc.py": CALC, ...PKG, "tests/test_a.py": `${UT_HEAD}${body}` });
add("unittest", "assertion", `${HO}assert-greater`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertGreater(add(1, 1), 5)\n`), UT);
add("unittest", "assertion", `${HO}assert-is-instance`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertIsInstance(add(1, 1), str)\n`), UT);
add("unittest", "assertion", `${HO}assert-count-equal`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertCountEqual([1, 2, 2], [1, 1, 2])\n`), UT);
add("unittest", "assertion", `${HO}assert-sequence-equal`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertSequenceEqual((1, 2, 3), (1, 2, 4))\n`), UT);
add("unittest", "assertion", `${HO}assert-logs-none`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        with self.assertLogs("app", level="INFO"):\n            pass\n`), UT);
add("unittest", "assertion", `${HO}assert-warns-none`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        with self.assertWarns(UserWarning):\n            pass\n`), UT);
add("unittest", "assertion", `${HO}assert-raises-regex`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        with self.assertRaisesRegex(ValueError, "alpha"):\n            raise ValueError("beta")\n`), UT);
add("unittest", "assertion", `${HO}assert-equal-with-msg`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(1, 1), 3, "addition is broken")\n`), UT);
add("unittest", "assertion", `${HO}subtest-verbose`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        for n in range(3):\n            with self.subTest(n=n):\n                self.assertEqual(add(n, n), n * 3)\n`), `${UT} -v`);
add("unittest", "assertion", `${HO}quiet-flag`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(1, 1), 3)\n`), `${UT} -q`);
add("unittest", "assertion", `${HO}discover-s-tests`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(1, 1), 3)\n`), `${UT} -s tests -t .`);
add("unittest", "assertion", `${HO}source-mentions-modulenotfound`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        # the real error handled below is a ModuleNotFoundError raised by an optional plugin\n        msg = "ModuleNotFoundError: No module named 'x'"\n        self.assertEqual(msg, "")\n`), UT);
add("unittest", "import", `${HO}sibling-helper-missing`, { ...PKG, "tests/test_a.py": `import unittest\nfrom tests import helper_that_is_absent\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n` }, UT);
add("unittest", "import", `${HO}module-name-missing`, { ...PKG }, "python -m unittest no_such_test_module");
add("unittest", "import", `${HO}package-init-raises-importerror`, { "pkg/__init__.py": `raise ImportError("optional dependency missing")\n`, ...PKG, "tests/test_a.py": `import unittest\nimport pkg\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertTrue(pkg)\n` }, UT);
add("unittest", "syntax", `${HO}python2-print`, { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        print "hello"\n` }, UT);
add("unittest", "syntax", `${HO}named-module-syntax`, { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        x = = 1\n` }, "python -m unittest tests.test_a");
add("unittest", "syntax", `${HO}unindent-mismatch`, { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n            a = 1\n        self.assertEqual(a, 1)\n` }, UT);
add("unittest", "infra", `${HO}pattern-missing-argument`, { ...PKG }, `${UT} -p`);
add("unittest", "infra", `${HO}python-directory-without-main`, { ...PKG }, "python tests");
add("unittest", "infra", `${HO}tearDownClass-error`, { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    @classmethod\n    def tearDownClass(cls):\n        raise RuntimeError("cleanup failed")\n\n    def test_x(self):\n        pass\n` }, UT);
add("unittest", "infra", `${HO}setup-error-in-async-case`, { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.IsolatedAsyncioTestCase):\n    async def asyncSetUp(self):\n        raise RuntimeError("async fixture failed")\n\n    async def test_x(self):\n        pass\n` }, UT);
add("unittest", "infra", `X`, { ...PKG, "tests/test_a.py": `import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        raise MemoryError\n` }, UT);
add("unittest", "unknown", `${HO}none-attribute`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(None.name, "a")\n`), UT);
add("unittest", "unknown", `${HO}index-error`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual([][0], 1)\n`), UT);
add("unittest", "unknown", `${HO}recursion-error`, ut2(`def f(n):\n    return f(n + 1)\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(f(0), 1)\n`), UT);
add("unittest", "unknown", `${HO}file-not-found-in-test`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        with open("data/input.csv") as fh:\n            self.assertTrue(fh.read())\n`), UT);
add("unittest", "unknown", `${HO}value-error`, ut2(`class T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(int("abc"), 1)\n`), UT);

// ===================================================================== runner =====================================================================
const scrub = (s) => {
  let r = s;
  const real = fs.realpathSync(tmpRoot);
  // python's repr() doubles the backslashes in some messages, so scrub that spelling too
  for (const base of [tmpRoot, real]) for (const form of new Set([base, base.replace(/\\/g, "/"), base.replace(/\\/g, "\\\\")])) r = r.split(form).join("<TMP>");
  for (const user of new Set([os.userInfo().username, path.basename(os.homedir())])) if (user) r = r.split(user).join("<user>");
  return r;
};

function run(cmd, cwd, timeoutMs) {
  const started = Date.now();
  const r = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1", PYTHONDONTWRITEBYTECODE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const timedOut = r.error !== undefined && r.error.code === "ETIMEDOUT";
  return { code: timedOut ? null : r.status, tail: out.slice(-6000), ms: Date.now() - started };
}

fs.rmSync(path.join(outRoot), { recursive: true, force: true });
const counts = {};
let skippedPassing = 0;
for (const [i, s] of scenarios.entries()) {
  const dir = path.join(tmpRoot, `p${i}`);
  for (const [f, content] of Object.entries(s.files)) {
    const target = path.join(dir, f);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.mkdirSync(dir, { recursive: true });
  const r = run(s.cmd, dir, s.timeoutMs ?? 120_000);
  if (r.code === 0) {
    skippedPassing++;
    console.error(`SKIP (exit 0, not a failure): ${s.runner}/${s.name}`);
    continue;
  }
  const file = path.join(outRoot, s.runner, `${s.name}.${s.kind}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# exit: ${r.code}\n${scrub(r.tail)}`);
  counts[s.runner] = (counts[s.runner] ?? 0) + 1;
  console.log(`${s.runner}/${s.name}.${s.kind}  exit=${r.code}  ${r.ms}ms`);
}
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 });
} catch {
  console.error(`could not remove ${tmpRoot} (a timed-out python child may still hold it); delete it later`);
}
console.log(`captured: ${JSON.stringify(counts)}; skipped passing: ${skippedPassing}`);
