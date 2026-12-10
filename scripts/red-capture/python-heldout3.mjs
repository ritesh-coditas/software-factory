#!/usr/bin/env node
// THIRD held-out batch (written blind): REAL pytest / unittest failure output for measuring the red classifier on UNSEEN output.
//
//   node scripts/red-capture/python-heldout3.mjs   # (re)generate test/fixtures/red-heldout3/python/**
//
// Same capture + scrub conventions as scripts/red-capture/python.mjs / python-heldout2.mjs (copied, not imported): every scenario builds a throwaway
// project in an OS temp dir, runs the real runner with the global `python` (CI=1, NO_COLOR=1, FORCE_COLOR=0, stdout then stderr, last 6000 chars) and
// stores the output as `<runner>/<name>.<label>.txt` with `# exit: <code>` on line 1. Labels are HUMAN labels decided from how the failing project
// was built (never from the runner output):
//   assertion  tests RAN and an assertion/expectation failed (the only good reason for red)
//   import     a module/name could not be imported or collected (missing module or name, AttributeError on a module at import time, ...)
//   syntax     the code does not parse
//   infra      env/config/runner/fixture+setup errors, no tests ran, bad runner args, timeouts
//   unknown    tests ran and died with an ordinary non-assertion exception in the test body (NameError, TypeError, ...)
// Mixed runs follow the priority syntax/import/infra/unknown > assertion (a run that also contains a broken test is not a clean "assertion" red).
// Writes ONLY under test/fixtures/red-heldout3/python; never touches test/fixtures/red/** or red-heldout/**.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outRoot = path.resolve(here, "..", "..", "test", "fixtures", "red-heldout3", "python");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "red-heldout3-py-"));

/** @type {{runner: "pytest"|"unittest", kind: string, name: string, files: Record<string,string|Buffer>, cmd: string, timeoutMs?: number, env?: Record<string,string>}[]} */
const scenarios = [];
const add = (runner, kind, name, files, cmd, extra = {}) => scenarios.push({ runner, kind, name, files, cmd, ...extra });
/** join lines into file content */
const L = (...lines) => lines.join("\n") + "\n";
const PT = "python -m pytest -q";
const UT = "python -m unittest discover";
const UTF8 = { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };

// a tiny existing app that the (LLM-style) acceptance tests exercise
const APP = {
  "app/__init__.py": "",
  "app/utils.py": L(`def normalize(s):`, `    return s.strip().lower()`, ``, ``, `def chunk(items, n):`, `    return [items[i:i + n] for i in range(0, len(items), n)]`),
  "app/text.py": L(`def slugify(s):`, `    return s.lower().replace(" ", "-")`),
  "app/models.py": L(
    `from dataclasses import dataclass, field`,
    ``,
    ``,
    `@dataclass`,
    `class Item:`,
    `    name: str`,
    `    price: float`,
    `    tags: list = field(default_factory=list)`,
    ``,
    ``,
    `class Cart:`,
    `    def __init__(self):`,
    `        self.items = []`,
    ``,
    `    def add(self, item):`,
    `        self.items.append(item)`,
    ``,
    `    def total(self):`,
    `        return sum(i.price for i in self.items)`,
  ),
};
const PK = { "tests/__init__.py": "" };
const pt = (test, more = {}) => ({ ...APP, "tests/test_a.py": test, ...more });
const ut = (test, more = {}) => ({ ...APP, ...PK, "tests/test_a.py": test, ...more });
const UTI = [`import unittest`, ``, ``]; // unittest preamble

// ===================================================================== pytest: assertion =====================================================================
add(
  "pytest",
  "assertion",
  "skipif-xfail-combo-wrong-raises",
  {
    "tests/test_a.py": L(
      `import sys`,
      `import pytest`,
      ``,
      ``,
      `@pytest.mark.skipif(sys.platform == "win32", reason="posix only")`,
      `def test_posix_paths():`,
      `    assert True`,
      ``,
      ``,
      `@pytest.mark.xfail(reason="known rounding bug", strict=False)`,
      `def test_rounding():`,
      `    assert round(2.5) == 3`,
      ``,
      ``,
      `@pytest.mark.skipif(sys.version_info < (3, 8), reason="old python")`,
      `@pytest.mark.xfail(raises=KeyError)`,
      `def test_xfail_names_wrong_exception():`,
      `    assert {"a": 1}["a"] == 2`,
    ),
  },
  `${PT} -rxXs`,
);
add(
  "pytest",
  "assertion",
  "class-scoped-fixture-shared-cart",
  pt(
    L(
      `import pytest`,
      `from app.models import Cart, Item`,
      ``,
      ``,
      `class TestCheckout:`,
      `    @pytest.fixture(scope="class")`,
      `    def cart(self):`,
      `        c = Cart()`,
      `        c.add(Item("a", 5.0))`,
      `        c.add(Item("b", 7.5))`,
      `        return c`,
      ``,
      `    def test_total(self, cart):`,
      `        assert cart.total() == 12.5`,
      ``,
      `    def test_item_count(self, cart):`,
      `        assert len(cart.items) == 3`,
      ``,
      `    def test_names(self, cart):`,
      `        assert [i.name for i in cart.items] == ["a", "b"]`,
    ),
  ),
  PT,
);
add(
  "pytest",
  "assertion",
  "capfd-stderr-mismatch",
  {
    "tests/test_a.py": L(
      `import os`,
      ``,
      ``,
      `def emit():`,
      `    os.write(1, b"native line\\n")`,
      `    print("python line")`,
      ``,
      ``,
      `def test_emit_reports_low_disk(capfd):`,
      `    emit()`,
      `    out, err = capfd.readouterr()`,
      `    assert "native line" in out`,
      `    assert err.strip() == "warning: low disk"`,
    ),
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "parametrize-unicode-ids-one-fails",
  {
    "tests/test_a.py": L(
      `import pytest`,
      ``,
      ``,
      `@pytest.mark.parametrize("word,n", [("naïve", 5), ("日本語", 3), ("☕", 1), ("über", 5), ("Ünïcödé", 7)])`,
      `def test_length(word, n):`,
      `    assert len(word) == n`,
    ),
  },
  `${PT} -rf`,
  { env: UTF8 },
);
add(
  "pytest",
  "assertion",
  "raises-match-regex-mismatch",
  {
    "tests/test_a.py": L(
      `import pytest`,
      ``,
      ``,
      `def validate_port(p):`,
      `    if not 0 < p < 65536:`,
      `        raise ValueError(f"invalid port {p}")`,
      `    return p`,
      ``,
      ``,
      `def test_bad_port_message():`,
      `    with pytest.raises(ValueError, match=r"port must be between 1 and 65535"):`,
      `        validate_port(70000)`,
    ),
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "doctest-glob-rst-wrong-example",
  {
    ...APP,
    "docs/usage.rst": L(`Usage`, `=====`, ``, `Slugs are lower case and dash separated:`, ``, `    >>> from app.text import slugify`, `    >>> slugify("Hello World")`, `    'hello_world'`, `    >>> slugify("A B")`, `    'a-b'`),
  },
  `${PT} --doctest-glob="*.rst" docs`,
);
add(
  "pytest",
  "assertion",
  "warns-did-not-warn",
  {
    "tests/test_a.py": L(
      `import pytest`,
      ``,
      ``,
      `def legacy():`,
      `    return 42`,
      ``,
      ``,
      `def test_legacy_is_deprecated():`,
      `    with pytest.warns(DeprecationWarning):`,
      `        legacy()`,
    ),
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "giant-list-diff-vv-repr-line",
  {
    "tests/test_a.py": L(
      `def test_big():`,
      `    left = [f"row-{i:05d}-payload" for i in range(900)]`,
      `    right = list(left)`,
      `    right[899] = "row-00899-CHANGED"`,
      `    right[3] = "row-00003-CHANGED"`,
      `    assert left == right`,
    ),
  },
  `${PT} -vv`,
);
{
  const lines = [`import pytest`, ``, ``, `def test_a_first_fails():`, `    print("starting")`, `    assert sorted([3, 1, 2]) == [1, 3, 2]`, ``];
  for (let i = 0; i < 40; i++) lines.push(``, `def test_ok_${String(i).padStart(2, "0")}_with_a_fairly_long_descriptive_name():`, `    for j in range(6):`, `        print("passing noise ${i} line", j, "x" * 40)`, `    assert True`);
  add("pytest", "assertion", "failure-then-noisy-passes-rA-cut", { "tests/test_a.py": L(...lines) }, `${PT} -rA`);
}

// ===================================================================== pytest: import =====================================================================
add(
  "pytest",
  "import",
  "namespace-package-missing-submodule",
  {
    "nspkg/core.py": L(`def go():`, `    return 1`),
    "tests/test_a.py": L(`from nspkg.core import go`, `from nspkg.extra import more`, ``, ``, `def test_go():`, `    assert go() == more()`),
  },
  PT,
);
add(
  "pytest",
  "import",
  "init-side-effect-imports-missing-sibling",
  {
    "app/__init__.py": L(`from . import _speedups  # optional C accelerator`, ``, `__all__ = ["_speedups"]`),
    "app/utils.py": L(`def normalize(s):`, `    return s.strip().lower()`),
    "tests/test_a.py": L(`from app.utils import normalize`, ``, ``, `def test_n():`, `    assert normalize(" A ") == "a"`),
  },
  PT,
);
// ambiguous: package __init__ raises a plain RuntimeError at import; collection fails, but not via ImportError -> labelled import ("collection failed")
add(
  "pytest",
  "import",
  "init-side-effect-raises-runtimeerror",
  {
    "app/__init__.py": L(`import os`, ``, `if "APP_ENV" not in os.environ:`, `    raise RuntimeError("app config not initialised: set APP_ENV")`),
    "app/utils.py": L(`def normalize(s):`, `    return s.strip().lower()`),
    "tests/test_a.py": L(`from app.utils import normalize`, ``, ``, `def test_n():`, `    assert normalize(" A ") == "a"`),
  },
  PT,
);
add(
  "pytest",
  "import",
  "relative-import-beyond-top-level",
  {
    "helpers.py": L(`def make():`, `    return 1`),
    "tests/__init__.py": "",
    "tests/test_a.py": L(`from ..helpers import make`, ``, ``, `def test_make():`, `    assert make() == 1`),
  },
  PT,
);
add(
  "pytest",
  "import",
  "circular-attribute-partially-initialized",
  {
    "app/__init__.py": "",
    "app/a.py": L(`from app import b`, ``, `VALUE_A = b.VALUE_B * 2`),
    "app/b.py": L(`from app import a`, ``, `VALUE_B = a.VALUE_A + 1`),
    "tests/test_a.py": L(`from app import a`, ``, ``, `def test_values():`, `    assert a.VALUE_A == 4`),
  },
  PT,
);
add(
  "pytest",
  "import",
  "collect-only-with-import-error",
  {
    ...APP,
    "tests/test_a.py": L(`def test_fine():`, `    assert 1`),
    "tests/test_b.py": L(`import ledger_client`, ``, ``, `def test_ledger():`, `    assert ledger_client.ping()`),
  },
  `${PT} --co`,
);
add(
  "pytest",
  "import",
  "third-party-hypothesis-missing",
  {
    "tests/test_a.py": L(`from hypothesis import given, strategies as st`, ``, ``, `@given(st.integers())`, `def test_abs_nonneg(n):`, `    assert abs(n) >= 0`),
  },
  PT,
);
add(
  "pytest",
  "import",
  "module-replaced-by-namespace-directory",
  {
    "app/__init__.py": "",
    "app/utils/readme.txt": "moved, see text.py\n",
    "tests/test_a.py": L(`from app.utils import normalize`, ``, ``, `def test_n():`, `    assert normalize(" A ") == "a"`),
  },
  PT,
);

// ===================================================================== pytest: syntax =====================================================================
add("pytest", "syntax", "type-alias-statement-py312", { "tests/test_a.py": L(`type Vector = list[float]`, ``, ``, `def test_v():`, `    v: Vector = [1.0]`, `    assert v == [1.0]`) }, PT);
add(
  "pytest",
  "syntax",
  "python2-print-statement-in-source",
  {
    "report.py": L(`def show(rows):`, `    for r in rows:`, `        print "row:", r`),
    "tests/test_a.py": L(`from report import show`, ``, ``, `def test_show(capsys):`, `    show([1])`, `    assert "row: 1" in capsys.readouterr().out`),
  },
  PT,
);
add("pytest", "syntax", "future-import-not-first", { "tests/test_a.py": L(`import os`, `from __future__ import annotations`, ``, ``, `def test_x() -> None:`, `    assert os.sep`) }, PT);
add(
  "pytest",
  "syntax",
  "non-default-argument-follows-default",
  {
    "mod.py": L(`def connect(host="localhost", port):`, `    return (host, port)`),
    "tests/test_a.py": L(`from mod import connect`, ``, ``, `def test_connect():`, `    assert connect("h", 1) == ("h", 1)`),
  },
  PT,
);
add(
  "pytest",
  "syntax",
  "non-utf8-source-no-coding-line",
  {
    "tests/test_a.py": Buffer.from(['NAME = "caf\xe9"', "", "", "def test_x():", "    assert NAME", ""].join("\n"), "latin1"),
  },
  PT,
);
add(
  "pytest",
  "syntax",
  "syntax-error-in-tests-init",
  {
    ...APP,
    "tests/__init__.py": L(`def helper(:`, `    return 1`),
    "tests/test_a.py": L(`def test_x():`, `    assert True`),
  },
  PT,
);
{
  const lines = [`def test_n_${"0"}():`, `    assert False`];
  const fails = [`import pytest`, ``];
  for (let i = 0; i < 45; i++) fails.push(``, `def test_fail_${String(i).padStart(2, "0")}_some_expectation_that_is_not_met():`, `    expected = "value number ${i} that the spec describes in some detail"`, `    assert "value number ${i}" == expected`);
  add(
    "pytest",
    "syntax",
    "syntax-error-cut-by-later-failures",
    { "tests/test_aaa.py": L(`def test_broken(:`, `    pass`), "tests/test_b.py": L(...fails) },
    `${PT} --continue-on-collection-errors -rN`,
  );
}

// ===================================================================== pytest: infra =====================================================================
add(
  "pytest",
  "infra",
  "async-def-test-without-plugin",
  {
    "tests/test_a.py": L(`import asyncio`, ``, ``, `async def fetch():`, `    await asyncio.sleep(0)`, `    return 3`, ``, ``, `async def test_fetch():`, `    assert await fetch() == 3`),
  },
  `${PT} -W error::pytest.PytestUnhandledCoroutineWarning`,
);
add("pytest", "infra", "k-expression-syntax-error", pt(L(`def test_fetch():`, `    assert 1`)), `${PT} -k "fetch and ("`);
add("pytest", "infra", "m-expression-syntax-error", pt(L(`def test_fetch():`, `    assert 1`)), `${PT} -m "slow and"`);
add("pytest", "infra", "nodeid-class-not-found", pt(L(`class TestReal:`, `    def test_x(self):`, `        assert 1`)), `${PT} tests/test_a.py::TestNope::test_x`);
add(
  "pytest",
  "infra",
  "session-autouse-conftest-fixture-raises",
  pt(L(`def test_a():`, `    assert 1 + 1 == 3`, ``, ``, `def test_b():`, `    assert True`), {
    "conftest.py": L(`import pytest`, ``, ``, `@pytest.fixture(scope="session", autouse=True)`, `def _load_env():`, `    with open("config/local.env") as fh:`, `        return fh.read()`),
  }),
  PT,
);
add(
  "pytest",
  "infra",
  "python-files-ini-matches-nothing",
  {
    ...APP,
    "pytest.ini": L(`[pytest]`, `python_files = check_*.py`),
    "tests/test_a.py": L(`def test_a():`, `    assert False`),
  },
  `${PT} --co`,
);
add(
  "pytest",
  "infra",
  "class-fixture-sqlite-cannot-open",
  pt(
    L(
      `import sqlite3`,
      `import pytest`,
      ``,
      ``,
      `class TestDb:`,
      `    @pytest.fixture(scope="class")`,
      `    def conn(self):`,
      `        c = sqlite3.connect("no_such_dir/app.db")`,
      `        yield c`,
      `        c.close()`,
      ``,
      `    def test_select(self, conn):`,
      `        assert conn.execute("select 1").fetchone() == (1,)`,
      ``,
      `    def test_tables(self, conn):`,
      `        assert conn.execute("select 2").fetchone() == (3,)`,
    ),
  ),
  PT,
);
add(
  "pytest",
  "infra",
  "pytest-exit-in-sessionstart-hook",
  pt(L(`def test_a():`, `    assert 1`), {
    "conftest.py": L(`import pytest`, ``, ``, `def pytest_sessionstart(session):`, `    pytest.exit("database not reachable", returncode=3)`),
  }),
  PT,
);
// ambiguous: module-level pytest.skip without allow_module_level is a misuse of the runner API (collection error); infra chosen over import
add(
  "pytest",
  "infra",
  "module-level-skip-misuse",
  pt(L(`import pytest`, ``, `pytest.skip("needs a GPU")`, ``, ``, `def test_a():`, `    assert 1`)),
  PT,
);
// ambiguous: all tests pass; the red comes from a coverage gate (config), not from a test -> infra
add(
  "pytest",
  "infra",
  "cov-fail-under-gate",
  {
    "pkgx/__init__.py": "",
    "pkgx/m.py": L(`def a():`, `    return 1`, ``, ``, `def b():`, `    return 2`, ``, ``, `def c():`, `    return 3`),
    "tests/test_a.py": L(`from pkgx.m import a`, ``, ``, `def test_a():`, `    assert a() == 1`),
  },
  `${PT} --cov=pkgx --cov-fail-under=100`,
);
add(
  "pytest",
  "infra",
  "subprocess-sleep-timeout",
  pt(L(`import subprocess`, `import sys`, ``, ``, `def test_slow_child():`, `    subprocess.run([sys.executable, "-c", "import time; time.sleep(40)"])`, `    assert True`)),
  `${PT} -s`,
  { timeoutMs: 8000 },
);

// ===================================================================== pytest: unknown =====================================================================
// ambiguous: stdin-prompt in a test; the OSError is an ordinary test-body exception (could be argued infra: capture setup) -> unknown
add("pytest", "unknown", "input-while-output-captured", pt(L(`def test_prompt():`, `    name = input("name? ")`, `    assert name == "ann"`)), PT);
add("pytest", "unknown", "recursion-error", pt(L(`def depth(n):`, `    return depth(n + 1)`, ``, ``, `def test_depth():`, `    depth(0)`)), PT);
// ambiguous: mock.patch of a name the code does not define yet; AttributeError raised inside the test body -> unknown (not an import-time failure)
add(
  "pytest",
  "unknown",
  "mock-patch-missing-attribute",
  pt(L(`from unittest import mock`, ``, ``, `def test_patch_missing():`, `    with mock.patch("app.utils.nothing_here", return_value=1):`, `        pass`)),
  PT,
);
// ambiguous: same construction via monkeypatch(raising=True default)
add(
  "pytest",
  "unknown",
  "monkeypatch-setattr-nonexistent-name",
  pt(L(`import app.utils as u`, ``, ``, `def test_swap(monkeypatch):`, `    monkeypatch.setattr(u, "normalise", lambda s: s)`, `    assert u.normalize(" A ") == "a"`)),
  PT,
);
add(
  "pytest",
  "unknown",
  "raise-from-chained-valueerror",
  pt(
    L(
      `def load(cfg):`,
      `    try:`,
      `        return cfg["port"]`,
      `    except KeyError as e:`,
      `        raise ValueError("config invalid") from e`,
      ``,
      ``,
      `def test_load():`,
      `    assert load({}) == 8080`,
    ),
  ),
  PT,
);
add("pytest", "unknown", "none-has-no-attribute-group", pt(L(`import re`, ``, ``, `def test_parse():`, `    m = re.match(r"([0-9]+)-([0-9]+)", "12_34")`, `    assert m.group(1) == "12"`)), PT);
add(
  "pytest",
  "unknown",
  "exception-group-in-test",
  pt(L(`def test_batch():`, `    raise ExceptionGroup("batch failed", [ValueError("a"), TypeError("b")])`)),
  PT,
);

// ===================================================================== unittest: assertion =====================================================================
add(
  "unittest",
  "assertion",
  "assertlogs-nothing-logged",
  ut(L(...UTI, `def work():`, `    print("done")`, ``, ``, `class T(unittest.TestCase):`, `    def test_logs(self):`, `        with self.assertLogs("app", level="INFO"):`, `            work()`)),
  UT,
);
add(
  "unittest",
  "assertion",
  "assertwarns-not-triggered",
  ut(L(...UTI, `def legacy():`, `    return 42`, ``, ``, `class T(unittest.TestCase):`, `    def test_legacy_warns(self):`, `        with self.assertWarns(DeprecationWarning):`, `            legacy()`)),
  UT,
);
add(
  "unittest",
  "assertion",
  "assertraisesregex-mismatch",
  ut(L(...UTI, `class T(unittest.TestCase):`, `    def test_message(self):`, `        with self.assertRaisesRegex(ValueError, "port must be"):`, `            int("x")`)),
  UT,
);
add(
  "unittest",
  "assertion",
  "maxdiff-none-giant-list-diff-cut",
  ut(
    L(
      ...UTI,
      `class T(unittest.TestCase):`,
      `    maxDiff = None`,
      ``,
      `    def test_big(self):`,
      `        left = [f"row-{i:05d}-payload" for i in range(700)]`,
      `        right = list(left)`,
      `        right[0] = "row-00000-CHANGED"`,
      `        right[699] = "row-00699-CHANGED"`,
      `        self.assertEqual(left, right)`,
    ),
  ),
  UT,
);
add(
  "unittest",
  "assertion",
  "discover-start-top-pattern-variants",
  {
    ...APP,
    ...PK,
    "tests/check_cart.py": L(...UTI, `from app.models import Cart, Item`, ``, ``, `class CartChecks(unittest.TestCase):`, `    def test_total(self):`, `        c = Cart()`, `        c.add(Item("x", 2.0))`, `        self.assertEqual(c.total(), 3.0)`),
  },
  `python -m unittest discover -s tests -t . -p "check_*.py"`,
);
add(
  "unittest",
  "assertion",
  "two-modules-both-failing",
  {
    ...APP,
    ...PK,
    "tests/test_a.py": L(...UTI, `class A(unittest.TestCase):`, `    def test_a(self):`, `        self.assertEqual(1 + 1, 3)`),
    "tests/test_b.py": L(...UTI, `class B(unittest.TestCase):`, `    def test_b(self):`, `        self.assertIn("z", "abc")`),
  },
  `python -m unittest tests.test_a tests.test_b`,
);
add(
  "unittest",
  "assertion",
  "subtest-loop-verbose",
  ut(
    L(
      ...UTI,
      `class T(unittest.TestCase):`,
      `    def test_squares(self):`,
      `        for n, sq in [(1, 1), (2, 4), (3, 8), (4, 16), (5, 24)]:`,
      `            with self.subTest(n=n):`,
      `                self.assertEqual(n * n, sq)`,
    ),
  ),
  `${UT} -v`,
);
add(
  "unittest",
  "assertion",
  "bare-assert-statement",
  ut(L(...UTI, `def total(xs):`, `    return sum(xs)`, ``, ``, `class T(unittest.TestCase):`, `    def test_total(self):`, `        assert total([1, 2, 3]) == 7`)),
  UT,
);

// ===================================================================== unittest: import =====================================================================
// ambiguous: patch target submodule does not exist; the AttributeError is raised at test run time (inside patch), not at collection -> unknown (same construction as mock-patch-missing-attribute)
add(
  "unittest",
  "unknown",
  "patch-target-submodule-missing",
  ut(L(`import unittest`, `from unittest import mock`, ``, ``, `class T(unittest.TestCase):`, `    @mock.patch("app.payments.charge")`, `    def test_charge(self, charge):`, `        charge.return_value = 1`, `        self.assertEqual(charge(), 1)`)),
  UT,
);
add(
  "unittest",
  "import",
  "namespace-package-missing-submodule",
  ut(L(...UTI, `from nspkg.extra import more`, ``, ``, `class T(unittest.TestCase):`, `    def test_more(self):`, `        self.assertEqual(more(), 1)`), { "nspkg/core.py": L(`def go():`, `    return 1`) }),
  UT,
);
add(
  "unittest",
  "import",
  "init-side-effect-imports-missing-third-party",
  ut(L(...UTI, `from app.utils import normalize`, ``, ``, `class T(unittest.TestCase):`, `    def test_n(self):`, `        self.assertEqual(normalize(" A "), "a")`), {
    "app/__init__.py": L(`import ujson_fast  # faster json`, ``, `dumps = ujson_fast.dumps`),
  }),
  UT,
);
add(
  "unittest",
  "import",
  "circular-attribute-partially-initialized",
  ut(L(...UTI, `from app import a`, ``, ``, `class T(unittest.TestCase):`, `    def test_values(self):`, `        self.assertEqual(a.VALUE_A, 4)`), {
    "app/a.py": L(`from app import b`, ``, `VALUE_A = b.VALUE_B * 2`),
    "app/b.py": L(`from app import a`, ``, `VALUE_B = a.VALUE_A + 1`),
  }),
  UT,
);
add(
  "unittest",
  "import",
  "cannot-import-name-from-package",
  ut(L(...UTI, `from tests import fixtures`, ``, ``, `class T(unittest.TestCase):`, `    def test_f(self):`, `        self.assertTrue(fixtures.DATA)`)),
  `python -m unittest discover -s tests -t .`,
);
add(
  "unittest",
  "import",
  "third-party-responses-missing",
  ut(L(...UTI, `import responses`, ``, ``, `class T(unittest.TestCase):`, `    @responses.activate`, `    def test_get(self):`, `        self.assertTrue(responses.calls is not None)`)),
  UT,
);
add(
  "unittest",
  "import",
  "relative-import-beyond-top-level",
  {
    "helpers.py": L(`def make():`, `    return 1`),
    ...PK,
    "tests/test_a.py": L(...UTI, `from ..helpers import make`, ``, ``, `class T(unittest.TestCase):`, `    def test_make(self):`, `        self.assertEqual(make(), 1)`),
  },
  `python -m unittest discover -s tests -t .`,
);
add(
  "unittest",
  "import",
  "load-tests-hook-imports-missing-module",
  ut(L(...UTI, `def load_tests(loader, tests, pattern):`, `    import fancy_plugin_missing  # noqa`, `    return tests`, ``, ``, `class T(unittest.TestCase):`, `    def test_a(self):`, `        self.assertTrue(True)`)),
  UT,
);
// ambiguous: -I (isolated) drops the cwd from sys.path, so the package under test cannot be found; the message is a plain ModuleNotFoundError -> import
add(
  "unittest",
  "import",
  "isolated-mode-drops-cwd-from-path",
  ut(L(...UTI, `class T(unittest.TestCase):`, `    def test_a(self):`, `        self.assertTrue(True)`)),
  `python -I -m unittest tests.test_a`,
);

// ===================================================================== unittest: syntax =====================================================================
add("unittest", "syntax", "type-alias-statement-py312", ut(L(...UTI, `type Vector = list[float]`, ``, ``, `class T(unittest.TestCase):`, `    def test_v(self):`, `        self.assertEqual(1, 1)`)), UT);
add("unittest", "syntax", "python2-print-statement", ut(L(...UTI, `class T(unittest.TestCase):`, `    def test_p(self):`, `        print "hello"`, `        self.assertTrue(True)`)), UT);
add(
  "unittest",
  "syntax",
  "non-default-argument-follows-default",
  ut(L(...UTI, `from mod import connect`, ``, ``, `class T(unittest.TestCase):`, `    def test_c(self):`, `        self.assertEqual(connect("h", 1), ("h", 1))`), { "mod.py": L(`def connect(host="localhost", port):`, `    return (host, port)`) }),
  UT,
);
add(
  "unittest",
  "syntax",
  "non-utf8-source-no-coding-line",
  {
    ...APP,
    ...PK,
    "tests/test_a.py": Buffer.from(["import unittest", "", 'NAME = "caf\xe9"', "", "", "class T(unittest.TestCase):", "    def test_a(self):", "        self.assertTrue(NAME)", ""].join("\n"), "latin1"),
  },
  UT,
);
{
  const fails = [...UTI, `class B(unittest.TestCase):`];
  for (let i = 0; i < 45; i++) fails.push(`    def test_fail_${String(i).padStart(2, "0")}_expectation_not_met(self):`, `        self.assertEqual("value number ${i} as described", "value number ${i} as implemented")`, ``);
  add(
    "unittest",
    "syntax",
    "syntax-error-cut-by-later-failures",
    ut(L(...UTI, `class T(unittest.TestCase):`, `    def test_a(self)`, `        pass`), { "tests/test_aaa.py": L(...UTI, `class T(unittest.TestCase):`, `    def test_a(self)`, `        pass`), "tests/test_b.py": L(...fails) }),
    UT,
  );
}

// ===================================================================== unittest: infra =====================================================================
add(
  "unittest",
  "infra",
  "addclasscleanup-raises",
  ut(
    L(
      ...UTI,
      `def release():`,
      `    raise RuntimeError("could not release lock")`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    @classmethod`,
      `    def setUpClass(cls):`,
      `        cls.addClassCleanup(release)`,
      ``,
      `    def test_one(self):`,
      `        self.assertEqual(1, 1)`,
    ),
  ),
  UT,
);
add(
  "unittest",
  "infra",
  "socket-accept-blocks-timeout",
  ut(
    L(
      `import os`,
      `import socket`,
      `import threading`,
      `import unittest`,
      ``,
      `threading.Timer(40, os._exit, [9]).start()  # watchdog so a killed run cannot leave an orphan`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_accept(self):`,
      `        s = socket.socket()`,
      `        s.bind(("127.0.0.1", 0))`,
      `        s.listen()`,
      `        conn, _ = s.accept()`,
      `        self.assertTrue(conn)`,
    ),
  ),
  `${UT} -v`,
  { timeoutMs: 8000 },
);
add("unittest", "infra", "discover-pattern-flag-missing-value", ut(L(...UTI, `class T(unittest.TestCase):`, `    def test_a(self):`, `        self.assertTrue(True)`)), `python -m unittest discover -s tests -p`);
add(
  "unittest",
  "infra",
  "tests-init-calls-sys-exit",
  {
    ...APP,
    "tests/__init__.py": L(`import sys`, ``, `sys.exit("fatal: DATABASE_URL is not set")`),
    "tests/test_a.py": L(...UTI, `class T(unittest.TestCase):`, `    def test_a(self):`, `        self.assertTrue(True)`),
  },
  `python -m unittest discover -s tests -t .`,
);
add(
  "unittest",
  "infra",
  "dotted-class-not-found",
  ut(L(...UTI, `class TestReal(unittest.TestCase):`, `    def test_x(self):`, `        self.assertTrue(True)`)),
  `python -m unittest -v tests.test_a.TestNope.test_x`,
);
add("unittest", "infra", "directory-path-as-test-name", ut(L(...UTI, `class T(unittest.TestCase):`, `    def test_a(self):`, `        self.assertTrue(True)`)), `python -m unittest tests/`);
add(
  "unittest",
  "infra",
  "setup-sqlite-cannot-open",
  ut(
    L(
      `import sqlite3`,
      `import unittest`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def setUp(self):`,
      `        self.conn = sqlite3.connect("no_such_dir/app.db")`,
      `        self.addCleanup(self.conn.close)`,
      ``,
      `    def test_select(self):`,
      `        self.assertEqual(self.conn.execute("select 1").fetchone(), (1,))`,
    ),
  ),
  UT,
);

// ===================================================================== unittest: unknown =====================================================================
// ambiguous: patch of a name the code does not define; AttributeError inside the test body -> unknown
add(
  "unittest",
  "unknown",
  "mock-patch-missing-attribute",
  ut(L(`import unittest`, `from unittest import mock`, ``, ``, `class T(unittest.TestCase):`, `    def test_patch_missing(self):`, `        with mock.patch("app.utils.nothing_here", return_value=1):`, `            pass`)),
  UT,
);
add(
  "unittest",
  "unknown",
  "raise-from-chained-valueerror",
  ut(
    L(
      ...UTI,
      `def load(cfg):`,
      `    try:`,
      `        return cfg["port"]`,
      `    except KeyError as e:`,
      `        raise ValueError("config invalid") from e`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_load(self):`,
      `        self.assertEqual(load({}), 8080)`,
    ),
  ),
  UT,
);
// ambiguous: a TimeoutError inside a test body looks infra-ish, but it is an ordinary exception from the code under test -> unknown
add(
  "unittest",
  "unknown",
  "asyncio-wait-for-timeouterror",
  ut(L(`import asyncio`, `import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_slow(self):`, `        asyncio.run(asyncio.wait_for(asyncio.sleep(5), 0.05))`)),
  UT,
);
add(
  "unittest",
  "unknown",
  "isolated-async-await-non-awaitable",
  ut(L(`import unittest`, ``, ``, `class T(unittest.IsolatedAsyncioTestCase):`, `    async def test_value(self):`, `        total = await 5`, `        self.assertEqual(total, 5)`)),
  UT,
);
add("unittest", "unknown", "unicode-encode-error-ascii", ut(L(...UTI, `class T(unittest.TestCase):`, `    def test_enc(self):`, `        self.assertEqual("café".encode("ascii"), b"cafe")`)), UT);

// ===================================================================== runner =====================================================================
const scrub = (s) => {
  let r = s;
  const real = fs.realpathSync(tmpRoot);
  // python's repr() doubles the backslashes in some messages, so scrub that spelling too
  for (const base of [tmpRoot, real]) for (const form of new Set([base, base.replace(/\\/g, "/"), base.replace(/\\/g, "\\\\")])) r = r.split(form).join("<TMP>");
  for (const user of new Set([os.userInfo().username, path.basename(os.homedir())])) if (user) r = r.split(user).join("<user>");
  r = r.replace(/Coditas|ritesh|sonawane/gi, "<user>"); // truncated reprs can leave a user-name prefix behind
  return r;
};

function run(cmd, cwd, timeoutMs, env) {
  const started = Date.now();
  const r = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1", PYTHONDONTWRITEBYTECODE: "1", ...(env ?? {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const timedOut = r.error !== undefined && r.error.code === "ETIMEDOUT";
  return { code: timedOut ? null : r.status, tail: out.slice(-6000), ms: Date.now() - started };
}

fs.rmSync(outRoot, { recursive: true, force: true });
const counts = {};
const seen = new Set();
let skippedPassing = 0;
for (const [i, s] of scenarios.entries()) {
  const key = `${s.runner}/${s.name}`;
  if (seen.has(key)) throw new Error(`duplicate scenario ${key}`);
  seen.add(key);
  const dir = path.join(tmpRoot, `p${i}`);
  for (const [f, content] of Object.entries(s.files)) {
    const target = path.join(dir, f);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.mkdirSync(dir, { recursive: true });
  const r = run(s.cmd, dir, s.timeoutMs ?? 120_000, s.env);
  if (r.code === 0) {
    skippedPassing++;
    console.error(`SKIP (exit 0, not a failure): ${s.runner}/${s.name}`);
    continue;
  }
  const file = path.join(outRoot, s.runner, `${s.name}.${s.kind}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# exit: ${r.code}\n${scrub(r.tail)}`);
  const k = `${s.runner}/${s.kind}`;
  counts[k] = (counts[k] ?? 0) + 1;
  console.log(`${s.runner}/${s.name}.${s.kind}  exit=${r.code}  ${r.ms}ms`);
}
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 });
} catch {
  console.error(`could not remove ${tmpRoot} (a timed-out python child may still hold it); delete it later`);
}
console.log(`captured: ${JSON.stringify(counts)}; skipped passing: ${skippedPassing}`);
