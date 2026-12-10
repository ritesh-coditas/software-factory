#!/usr/bin/env node
// SECOND held-out batch (written blind): REAL pytest / unittest failure output for measuring the red classifier on UNSEEN output.
//
//   node scripts/red-capture/python-heldout2.mjs   # (re)generate test/fixtures/red-heldout/python/**
//
// Same capture + scrub conventions as scripts/red-capture/python.mjs (copied, not imported): every scenario builds a throwaway project in an OS
// temp dir, runs the real runner with the global `python` (CI=1, NO_COLOR=1, FORCE_COLOR=0, stdout then stderr, last 6000 chars), and stores the
// output as `<runner>/<name>.<label>.txt` with `# exit: <code>` on line 1. Labels are HUMAN labels decided from how the failing project was built:
//   assertion  tests RAN and an assertion/expectation failed (the only good reason for red)
//   import     a module/name could not be imported or collected (missing module or name, AttributeError on a module at import time, ...)
//   syntax     the code does not parse
//   infra      env/config/runner/fixture+setup errors, no tests ran, bad runner args, timeouts
//   unknown    tests ran and died with an ordinary non-assertion exception in the test body (NameError, TypeError, ...)
// Mixed runs follow the priority syntax/import/infra/unknown > assertion (a run that also contains a broken test is not a clean "assertion" red).
// Writes ONLY under test/fixtures/red-heldout/python; never touches test/fixtures/red/**.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outRoot = path.resolve(here, "..", "..", "test", "fixtures", "red-heldout", "python");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "red-heldout2-py-"));

/** @type {{runner: "pytest"|"unittest", kind: string, name: string, files: Record<string,string>, cmd: string, timeoutMs?: number, env?: Record<string,string>}[]} */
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
  "app/utils.py": L(
    `def normalize(s):`,
    `    return s.strip().lower()`,
    ``,
    ``,
    `def chunk(items, n):`,
    `    return [items[i:i + n] for i in range(0, len(items), n)]`,
  ),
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

// ===================================================================== pytest: assertion =====================================================================
add("pytest", "assertion", "dataclass-eq-diff", pt(L(`from app.models import Item`, ``, ``, `def test_item_roundtrip():`, `    got = Item("widget", 2.5, ["a"])`, `    assert got == Item("widget", 3.0, ["a", "b"])`)), PT);
add(
  "pytest",
  "assertion",
  "cart-bulk-discount-new-behaviour",
  pt(L(`from app.models import Cart, Item`, ``, ``, `def test_total_applies_ten_percent_bulk_discount():`, `    cart = Cart()`, `    for _ in range(3):`, `        cart.add(Item("pen", 10.0))`, `    assert cart.total() == 27.0`)),
  PT,
);
add(
  "pytest",
  "assertion",
  "csv-rows-should-be-typed",
  {
    "csvtools.py": L(`import csv`, ``, ``, `def read_rows(path):`, `    with open(path, newline="", encoding="utf-8") as fh:`, `        return list(csv.DictReader(fh))`),
    "tests/test_a.py": L(
      `from csvtools import read_rows`,
      ``,
      ``,
      `def test_rows_are_typed(tmp_path):`,
      `    p = tmp_path / "people.csv"`,
      `    p.write_text("name,age\\nann,31\\nbob,27\\n", encoding="utf-8")`,
      `    rows = read_rows(p)`,
      `    assert rows == [{"name": "ann", "age": 31}, {"name": "bob", "age": 27}]`,
    ),
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "json-dumps-compact-long-line",
  { "tests/test_a.py": L(`import json`, ``, ``, `def test_dump_format():`, `    data = {"user": {"id": 7, "roles": ["admin", "dev"], "active": True}, "count": 3}`, `    assert json.dumps(data, sort_keys=True) == '{"count":3,"user":{"active":true,"id":7,"roles":["admin","dev"]}}'`) },
  PT,
);
add(
  "pytest",
  "assertion",
  "parametrize-with-ids-slugify",
  pt(
    L(
      `import pytest`,
      `from app.text import slugify`,
      ``,
      ``,
      `@pytest.mark.parametrize(`,
      `    "raw,expected",`,
      `    [`,
      `        ("Hello World", "hello-world"),`,
      `        ("  Trim me  ", "trim-me"),`,
      `        ("Café au lait", "cafe-au-lait"),`,
      `        ("a   b", "a-b"),`,
      `        ("Rock & Roll!", "rock-roll"),`,
      `    ],`,
      `    ids=["plain", "trim", "accent", "multi-space", "punct"],`,
      `)`,
      `def test_slugify(raw, expected):`,
      `    assert slugify(raw) == expected`,
    ),
  ),
  `${PT} -rf`,
  { env: UTF8 },
);
add(
  "pytest",
  "assertion",
  "raises-ok-but-message-check-fails",
  {
    "tests/test_a.py": L(
      `import pytest`,
      ``,
      ``,
      `def parse(text):`,
      `    if not text.isdigit():`,
      `        raise ValueError("bad value: " + text)`,
      `    return int(text)`,
      ``,
      ``,
      `def test_parse_error_message():`,
      `    with pytest.raises(ValueError) as ei:`,
      `        parse("x")`,
      `    assert "must be a positive integer" in str(ei.value)`,
    ),
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "class-setup-method",
  pt(
    L(
      `from app.models import Cart, Item`,
      ``,
      ``,
      `class TestCart:`,
      `    def setup_method(self, method):`,
      `        self.cart = Cart()`,
      `        self.cart.add(Item("a", 1.0))`,
      ``,
      `    def test_len(self):`,
      `        assert len(self.cart.items) == 2`,
      ``,
      `    def test_total(self):`,
      `        assert self.cart.total() == 1.0`,
    ),
  ),
  PT,
);
add(
  "pytest",
  "assertion",
  "unicode-str-assert-utf8",
  { "tests/test_a.py": L(`def test_upper():`, `    assert "naïve café ☕".upper() == "NAÏVE CAFE ☕"`) },
  PT,
  { env: UTF8 },
);
// same test with the platform default (cp1252) stdout encoding: label is by construction (an assertion fails), whatever pytest prints
add(
  "pytest",
  "assertion",
  "unicode-str-assert-default-encoding",
  { "tests/test_a.py": L(`def test_upper():`, `    assert "naïve café ☕".upper() == "NAÏVE CAFE ☕"`) },
  PT,
);
add(
  "pytest",
  "assertion",
  "mock-assert-called-once-with",
  {
    "tests/test_a.py": L(
      `from unittest.mock import MagicMock`,
      ``,
      ``,
      `def notify(client, user):`,
      `    client.send(user, retries=1)`,
      ``,
      ``,
      `def test_notify_uses_retries():`,
      `    client = MagicMock()`,
      `    notify(client, "ann")`,
      `    client.send.assert_called_once_with("ann", retries=3)`,
    ),
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "approx-dict-and-list",
  {
    "tests/test_a.py": L(
      `import pytest`,
      ``,
      ``,
      `def test_rates():`,
      `    assert {"a": 0.1, "b": 0.2} == pytest.approx({"a": 0.1, "b": 0.25})`,
      ``,
      ``,
      `def test_list():`,
      `    assert [1.0, 2.0, 3.0] == pytest.approx([1.0, 2.5, 3.0], rel=1e-3)`,
    ),
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "forty-five-failures-head-truncated",
  {
    "tests/test_a.py": L(
      `import pytest`,
      ``,
      `CASES = [(i, i * 2 + 1) for i in range(45)]`,
      ``,
      ``,
      `@pytest.mark.parametrize("n,expected", CASES, ids=[f"case-number-{i:03d}-with-a-long-identifier" for i, _ in CASES])`,
      `def test_double(n, expected):`,
      `    assert n * 2 == expected`,
    ),
  },
  `${PT} --tb=long`,
);
add(
  "pytest",
  "assertion",
  "assertion-line-pushed-out-by-captured-stdout",
  {
    "tests/test_a.py": L(`def test_noisy():`, `    for i in range(150):`, `        print("progress row %04d: loading the fixture table and warming caches" % i)`, `    assert sum(range(10)) == 46`),
  },
  PT,
);
add(
  "pytest",
  "assertion",
  "filterwarnings-error-ini-plain-assert",
  { "pytest.ini": L(`[pytest]`, `filterwarnings =`, `    error`), "tests/test_a.py": L(`def test_a():`, `    assert "abc"[::-1] == "acb"`) },
  PT,
);
{
  const lines = [];
  for (let i = 0; i < 12; i++) {
    lines.push(`def level_${i}(value, extra=None):`);
    lines.push(i === 11 ? `    return finish(value, extra)` : `    return level_${i + 1}(value + 1, extra={"depth": ${i}, "parent": extra})`);
    lines.push(``, ``);
  }
  lines.push(`def finish(value, extra):`, `    assert value == 99, f"unexpected value {value} with {extra}"`, `    return value`, ``, ``, `def test_deep():`, `    level_0(0)`);
  add("pytest", "assertion", "deep-call-chain-tb-long", { "tests/test_a.py": L(...lines) }, `${PT} --tb=long`);
}
add(
  "pytest",
  "assertion",
  "monkeypatch-setattr-call-record",
  pt(
    L(
      `import app.utils as utils`,
      ``,
      ``,
      `def test_chunk_called(monkeypatch):`,
      `    calls = []`,
      `    monkeypatch.setattr(utils, "chunk", lambda items, n: calls.append((items, n)) or [])`,
      `    assert utils.chunk([1, 2, 3], 2) == []`,
      `    assert calls == [([1, 2, 3], 3)]`,
    ),
  ),
  PT,
);
add(
  "pytest",
  "assertion",
  "caplog-records-rA",
  {
    "tests/test_a.py": L(
      `import logging`,
      ``,
      ``,
      `def test_logs(caplog):`,
      `    caplog.set_level(logging.INFO)`,
      `    logging.getLogger("app").info("started worker %s", 1)`,
      `    assert [r.message for r in caplog.records] == ["started worker 2"]`,
    ),
  },
  `${PT} -rA -p no:cacheprovider`,
);

// ===================================================================== pytest: import =====================================================================
add(
  "pytest",
  "import",
  "new-submodule-in-existing-package",
  pt(L(`from app.slugify import slugify`, ``, ``, `def test_slug():`, `    assert slugify("Hello World") == "hello-world"`)),
  PT,
);
add(
  "pytest",
  "import",
  "new-function-in-existing-module",
  pt(L(`from app.utils import chunk, parse_duration`, ``, ``, `def test_duration():`, `    assert parse_duration("1h30m") == 5400`, `    assert chunk([1, 2, 3], 2) == [[1, 2], [3]]`)),
  PT,
);
// AttributeError on a module at COLLECTION time (module attribute used in a decorator); human label: import (collection failure on a missing name)
add(
  "pytest",
  "import",
  "module-attribute-used-at-collection",
  pt(L(`import pytest`, `import app.utils as u`, ``, ``, `@pytest.mark.parametrize("raw", u.CASES)`, `def test_normalize(raw):`, `    assert u.normalize(raw) == raw.lower()`)),
  PT,
);
add(
  "pytest",
  "import",
  "third-party-freezegun-missing",
  pt(L(`from freezegun import freeze_time`, `from app.models import Cart`, ``, ``, `@freeze_time("2024-01-01")`, `def test_cart_empty():`, `    assert Cart().total() == 0`)),
  PT,
);
// nothing ran: collection of the second file interrupts the session, the assertion in the first file never executes. Priority rule => import.
add(
  "pytest",
  "import",
  "assertion-file-plus-import-file",
  pt(L(`from app.utils import normalize`, ``, ``, `def test_norm():`, `    assert normalize("  A ") == "A"`), {
    "tests/test_b.py": L(`from app.exporters import to_csv`, ``, ``, `def test_export():`, `    assert to_csv([]) == ""`),
  }),
  PT,
);
add(
  "pytest",
  "import",
  "typing-override-needs-py312",
  { "tests/test_a.py": L(`from typing import override`, ``, ``, `class Base:`, `    def run(self):`, `        return 1`, ``, ``, `class Child(Base):`, `    @override`, `    def run(self):`, `        return 2`, ``, ``, `def test_child():`, `    assert Child().run() == 2`) },
  PT,
);
add(
  "pytest",
  "import",
  "transitive-import-chain",
  pt(L(`from app.service import run`, ``, ``, `def test_run():`, `    assert run() == "ok"`), {
    "app/service.py": L(`from app.config import load_settings`, ``, ``, `def run():`, `    return "ok" if load_settings() else "no"`),
  }),
  `${PT} --tb=short`,
);
add(
  "pytest",
  "import",
  "multiline-import-list-one-missing",
  pt(
    L(
      `from app.models import (`,
      `    Cart,`,
      `    Invoice,`,
      `    Item,`,
      `)`,
      ``,
      ``,
      `def test_invoice():`,
      `    cart = Cart()`,
      `    cart.add(Item("a", 1.0))`,
      `    assert Invoice.from_cart(cart).total == 1.0`,
    ),
  ),
  PT,
);
add(
  "pytest",
  "import",
  "import-error-truncated-by-noisy-stdout",
  {
    "tests/test_a.py": L(
      `for i in range(150):`,
      `    print("loading fixture table row %04d: warming import caches before the real imports" % i)`,
      ``,
      `from app.slugify import slugify`,
      ``,
      ``,
      `def test_slug():`,
      `    assert slugify("a b") == "a-b"`,
    ),
  },
  PT,
);

// ===================================================================== pytest: syntax =====================================================================
add(
  "pytest",
  "syntax",
  "fstring-nested-same-quotes-py312",
  { "tests/test_a.py": L(`def test_x():`, `    d = {"a": 1}`, `    assert f"{d["a"]}" == "1"`) },
  PT,
);
add(
  "pytest",
  "syntax",
  "markdown-fence-left-in-file",
  { "tests/test_a.py": L("```python", `def test_x():`, `    assert 1 + 1 == 2`, "```") },
  PT,
);
add(
  "pytest",
  "syntax",
  "smart-quotes-copy-paste",
  { "tests/test_a.py": L(`def greet(name):`, `    return "Hi " + name`, ``, ``, `def test_greet():`, `    assert greet(“Ann”) == "Hi Ann"`) },
  PT,
);
add(
  "pytest",
  "syntax",
  "class-missing-colon",
  { "tests/test_a.py": L(`class TestCart`, `    def test_a(self):`, `        assert True`) },
  PT,
);
add(
  "pytest",
  "syntax",
  "dict-missing-comma",
  { "tests/test_a.py": L(`CONFIG = {`, `    "host": "localhost"`, `    "port": 8080,`, `}`, ``, ``, `def test_port():`, `    assert CONFIG["port"] == 8080`) },
  PT,
);

// ===================================================================== pytest: infra =====================================================================
add(
  "pytest",
  "infra",
  "asyncio-marker-unregistered-strict",
  { "pytest.ini": L(`[pytest]`, `addopts = --strict-markers`), "tests/test_a.py": L(`import pytest`, ``, ``, `@pytest.mark.asyncio`, `async def test_fetch():`, `    assert 1 + 1 == 2`) },
  PT,
);
add(
  "pytest",
  "infra",
  "unknown-mark-with-W-error",
  { "tests/test_a.py": L(`import pytest`, ``, ``, `@pytest.mark.slow`, `def test_slowish():`, `    assert True`) },
  `${PT} -W error`,
);
add(
  "pytest",
  "infra",
  "autouse-fixture-fails-every-test",
  {
    "conftest.py": L(`import pytest`, ``, ``, `@pytest.fixture(autouse=True)`, `def database():`, `    raise RuntimeError("database not reachable at db.internal:5432")`),
    "tests/test_a.py": L(`def test_one():`, `    assert 1 == 1`, ``, ``, `def test_two():`, `    assert 2 == 2`, ``, ``, `def test_three():`, `    assert 3 == 4`),
  },
  PT,
);
add(
  "pytest",
  "infra",
  "fixture-scope-mismatch",
  {
    "tests/test_a.py": L(`import pytest`, ``, ``, `@pytest.fixture`, `def per_test():`, `    return 1`, ``, ``, `@pytest.fixture(scope="session")`, `def shared(per_test):`, `    return per_test`, ``, ``, `def test_x(shared):`, `    assert shared == 1`),
  },
  PT,
);
// collection-time error about the test signature vs parametrize; not import/syntax/assertion, closest bucket is infra (collection/config-level). Unsure.
add(
  "pytest",
  "infra",
  "parametrize-argname-not-in-signature",
  { "tests/test_a.py": L(`import pytest`, ``, ``, `@pytest.mark.parametrize("a,b", [(1, 2)])`, `def test_x(a):`, `    assert a == 1`) },
  PT,
);
add(
  "pytest",
  "infra",
  "mocker-fixture-pytest-mock-missing",
  {
    "tests/test_a.py": L(`def test_ok():`, `    assert True`, ``, ``, `def test_patch(mocker):`, `    m = mocker.patch("os.getcwd", return_value="/x")`, `    assert m() == "/x"`),
  },
  PT,
);
add(
  "pytest",
  "infra",
  "pyproject-invalid-toml",
  { "pyproject.toml": L(`[tool.pytest.ini_options]`, `addopts = "-q"`, `testpaths = ["tests"`, ``, `[tool.other`), "tests/test_a.py": L(`def test_a():`, `    assert True`) },
  PT,
);
add(
  "pytest",
  "infra",
  "thread-join-deadlock-timeout",
  {
    "tests/test_a.py": L(`import threading`, ``, ``, `def test_deadlock():`, `    lock = threading.Lock()`, `    lock.acquire()`, `    t = threading.Thread(target=lock.acquire)`, `    t.start()`, `    t.join()`),
  },
  `${PT} -v -s`,
  { timeoutMs: 8000 },
);
add(
  "pytest",
  "infra",
  "node-id-test-name-not-found",
  { "tests/test_a.py": L(`def test_existing():`, `    assert True`) },
  `${PT} tests/test_a.py::test_new_feature`,
);
add(
  "pytest",
  "infra",
  "lf-flag-with-cacheprovider-disabled",
  { "tests/test_a.py": L(`def test_a():`, `    assert True`) },
  `${PT} -p no:cacheprovider --lf`,
);
add(
  "pytest",
  "infra",
  "env-var-keyerror-in-fixture",
  {
    "tests/test_a.py": L(`import os`, `import pytest`, ``, ``, `@pytest.fixture`, `def db_url():`, `    return os.environ["DATABASE_URL"]`, ``, ``, `def test_connect(db_url):`, `    assert db_url.startswith("postgres")`),
  },
  `${PT} --tb=short`, // --tb=long would dump the whole os.environ repr (machine specific) into the fixture
);
add(
  "pytest",
  "infra",
  "fixture-with-two-yields",
  {
    "conftest.py": L(`import pytest`, ``, ``, `@pytest.fixture`, `def res():`, `    yield 1`, `    yield 2`),
    "tests/test_a.py": L(`def test_a(res):`, `    assert res == 1`),
  },
  PT,
);

// ===================================================================== pytest: unknown =====================================================================
add(
  "pytest",
  "unknown",
  "instance-attribute-error-new-method",
  pt(L(`from app.models import Cart, Item`, ``, ``, `def test_discount():`, `    cart = Cart()`, `    cart.add(Item("a", 10.0))`, `    cart.apply_discount(0.1)`, `    assert cart.total() == 9.0`)),
  PT,
);
add(
  "pytest",
  "unknown",
  "dataclass-unexpected-keyword",
  pt(L(`from app.models import Item`, ``, ``, `def test_currency():`, `    item = Item("a", 10.0, currency="USD")`, `    assert item.currency == "USD"`)),
  PT,
);
add(
  "pytest",
  "unknown",
  "json-decode-error-empty",
  { "tests/test_a.py": L(`import json`, ``, ``, `def test_load(tmp_path):`, `    p = tmp_path / "cfg.json"`, `    p.write_text("")`, `    assert json.loads(p.read_text())["debug"] is True`) },
  PT,
);
add(
  "pytest",
  "unknown",
  "enum-invalid-value",
  {
    "tests/test_a.py": L(`import enum`, ``, ``, `class Color(enum.Enum):`, `    RED = "red"`, `    BLUE = "blue"`, ``, ``, `def test_color():`, `    assert Color("purple") is Color.RED`),
  },
  PT,
);
add(
  "pytest",
  "unknown",
  "systemexit-from-argparse",
  {
    "tests/test_a.py": L(
      `import argparse`,
      ``,
      ``,
      `def parse(argv):`,
      `    p = argparse.ArgumentParser(prog="tool")`,
      `    p.add_argument("--name", required=True)`,
      `    return p.parse_args(argv)`,
      ``,
      ``,
      `def test_parse_defaults():`,
      `    assert parse([]).name == "x"`,
    ),
  },
  PT,
);
// filterwarnings=error turns a DeprecationWarning raised in the test body into an exception: ordinary non-assertion exception in the body. Unsure.
add(
  "pytest",
  "unknown",
  "warning-as-error-inside-test-body",
  {
    "pytest.ini": L(`[pytest]`, `filterwarnings =`, `    error`),
    "tests/test_a.py": L(`import warnings`, ``, ``, `def old_api():`, `    warnings.warn("old_api is deprecated", DeprecationWarning)`, `    return 1`, ``, ``, `def test_old():`, `    assert old_api() == 1`),
  },
  PT,
);
add(
  "pytest",
  "unknown",
  "subprocess-calledprocesserror",
  {
    "tests/test_a.py": L(`import subprocess`, `import sys`, ``, ``, `def test_tool():`, `    r = subprocess.run([sys.executable, "-c", "raise SystemExit(3)"], check=True)`, `    assert r.returncode == 0`),
  },
  PT,
);
// one assertion failure and one NameError in the same run: priority rule => unknown (a broken test is present). Unsure.
add(
  "pytest",
  "unknown",
  "assertion-plus-nameerror-sibling",
  { "tests/test_a.py": L(`def test_good_red():`, `    assert [1, 2, 3][::-1] == [1, 2, 3]`, ``, ``, `def test_typo():`, `    total = 5`, `    assert totl == 5`) },
  PT,
);
add(
  "pytest",
  "unknown",
  "unbound-local-error",
  {
    "tests/test_a.py": L(`def pick(flag):`, `    if flag:`, `        result = "yes"`, `    return result`, ``, ``, `def test_pick():`, `    assert pick(False) == "no"`),
  },
  PT,
);

// ===================================================================== unittest: assertion =====================================================================
add(
  "unittest",
  "assertion",
  "dataclass-equal-diff",
  ut(L(`import unittest`, `from app.models import Item`, ``, ``, `class T(unittest.TestCase):`, `    def test_item(self):`, `        self.assertEqual(Item("w", 2.5, ["a"]), Item("w", 3.0, ["a", "b"]))`)),
  UT,
);
add(
  "unittest",
  "assertion",
  "raises-context-args-mismatch",
  ut(
    L(
      `import unittest`,
      ``,
      ``,
      `def int_positive(text):`,
      `    if int(text) < 0:`,
      `        raise ValueError("negative value")`,
      `    return int(text)`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_msg(self):`,
      `        with self.assertRaises(ValueError) as cm:`,
      `            int_positive("-3")`,
      `        self.assertEqual(cm.exception.args[0], "must be positive")`,
    ),
  ),
  UT,
);
add(
  "unittest",
  "assertion",
  "failfast-two-failing-methods",
  ut(
    L(
      `import unittest`,
      `from app.utils import chunk`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_a_chunk_sizes(self):`,
      `        self.assertEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])`,
      ``,
      `    def test_b_chunk_zero_items(self):`,
      `        self.assertEqual(chunk([], 2), [[]])`,
      ``,
      `    def test_c_chunk_big(self):`,
      `        self.assertEqual(chunk([1], 5), [[1], []])`,
    ),
  ),
  `${UT} -f`,
);
add(
  "unittest",
  "assertion",
  "tempdir-file-contents",
  ut(
    L(
      `import pathlib`,
      `import tempfile`,
      `import unittest`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def setUp(self):`,
      `        self.tmp = tempfile.TemporaryDirectory()`,
      `        self.addCleanup(self.tmp.cleanup)`,
      ``,
      `    def test_write(self):`,
      `        p = pathlib.Path(self.tmp.name) / "out.txt"`,
      `        p.write_text("line1\\nline2\\n")`,
      `        self.assertEqual(p.read_text().splitlines(), ["line1", "line2", "line3"])`,
    ),
  ),
  UT,
);
add(
  "unittest",
  "assertion",
  "csv-dictreader-list-diff",
  ut(
    L(
      `import csv`,
      `import io`,
      `import unittest`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_rows(self):`,
      `        rows = list(csv.DictReader(io.StringIO("name,age\\nann,31\\nbob,27\\n")))`,
      `        self.assertEqual(rows, [{"name": "ann", "age": 31}, {"name": "bob", "age": 27}])`,
    ),
  ),
  UT,
);
add(
  "unittest",
  "assertion",
  "mock-assert-called-with-args",
  ut(
    L(
      `import unittest`,
      `from unittest import mock`,
      ``,
      ``,
      `def publish(bus, topic):`,
      `    bus.emit(topic, {"v": 1})`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_publish(self):`,
      `        bus = mock.Mock()`,
      `        publish(bus, "orders")`,
      `        bus.emit.assert_called_with("orders", {"v": 2})`,
    ),
  ),
  UT,
);
add(
  "unittest",
  "assertion",
  "unicode-assertequal-utf8",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_text(self):`, `        self.assertEqual("naïve café ☕".upper(), "NAÏVE CAFE ☕")`)),
  UT,
  { env: UTF8 },
);
add(
  "unittest",
  "assertion",
  "six-different-assert-methods-verbose",
  ut(
    L(
      `import unittest`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_1_less(self):`,
      `        self.assertLess(5, 3)`,
      ``,
      `    def test_2_is_not(self):`,
      `        x = []`,
      `        self.assertIsNot(x, x)`,
      ``,
      `    def test_3_not_equal(self):`,
      `        self.assertNotEqual("a", "a")`,
      ``,
      `    def test_4_ge(self):`,
      `        self.assertGreaterEqual(1, 2)`,
      ``,
      `    def test_5_false(self):`,
      `        self.assertFalse([0])`,
      ``,
      `    def test_6_none(self):`,
      `        self.assertIsNone("x")`,
    ),
  ),
  `${UT} -v`,
);
{
  const lines = [`import unittest`, ``, ``, `class T(unittest.TestCase):`];
  for (let i = 0; i < 40; i++) lines.push(`    def test_case_number_${String(i).padStart(2, "0")}_with_a_long_descriptive_name(self):`, `        self.assertEqual(${i} * 3, ${i * 3 + 1}, "mismatch in case ${i}")`, ``);
  add("unittest", "assertion", "forty-failures-head-truncated", ut(L(...lines)), UT);
}
// DeprecationWarning printed (3.11 still ships assertDictContainsSubset) next to a real assertion failure
add(
  "unittest",
  "assertion",
  "deprecated-assertion-method-fails",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_subset(self):`, `        self.assertDictContainsSubset({"a": 1, "b": 2}, {"a": 1})`)),
  `python -W default -m unittest discover`,
);
add(
  "unittest",
  "assertion",
  "skip-expectedfailure-and-failure-verbose",
  ut(
    L(
      `import unittest`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    @unittest.skip("not on this platform")`,
      `    def test_skipped(self):`,
      `        self.fail("unreachable")`,
      ``,
      `    @unittest.expectedFailure`,
      `    def test_known_bug(self):`,
      `        self.assertEqual(1, 2)`,
      ``,
      `    def test_real(self):`,
      `        self.assertEqual("abc".upper(), "Abc")`,
    ),
  ),
  `${UT} -v`,
);
add(
  "unittest",
  "assertion",
  "k-filter-selects-failing-test",
  ut(
    L(
      `import unittest`,
      `from app.models import Cart, Item`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_total_empty(self):`,
      `        self.assertEqual(Cart().total(), 0)`,
      ``,
      `    def test_total_two_items(self):`,
      `        c = Cart()`,
      `        c.add(Item("a", 1.5))`,
      `        c.add(Item("b", 2.0))`,
      `        self.assertEqual(c.total(), 4.0)`,
      ``,
      `    def test_other(self):`,
      `        self.assertTrue(False)`,
    ),
  ),
  `${UT} -k total`,
);
add(
  "unittest",
  "assertion",
  "buffer-verbose-noisy-prints",
  ut(
    L(
      `import unittest`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def test_noisy(self):`,
      `        print("debug: computing totals")`,
      `        self.assertEqual(sum([1, 2, 3]), 7)`,
      ``,
      `    def test_quiet(self):`,
      `        self.assertEqual(max([1, 2, 3]), 3)`,
    ),
  ),
  `${UT} -b -v`,
);

// ===================================================================== unittest: import =====================================================================
add(
  "unittest",
  "import",
  "new-submodule-in-existing-package",
  ut(L(`import unittest`, `from app.slugify import slugify`, ``, ``, `class T(unittest.TestCase):`, `    def test_slug(self):`, `        self.assertEqual(slugify("Hello World"), "hello-world")`)),
  UT,
);
add(
  "unittest",
  "import",
  "new-function-in-existing-module",
  ut(L(`import unittest`, `from app.utils import parse_duration`, ``, ``, `class T(unittest.TestCase):`, `    def test_duration(self):`, `        self.assertEqual(parse_duration("1h30m"), 5400)`)),
  UT,
);
// AttributeError on a module while the test module is imported (class body); label by construction: the module failed to load => import
add(
  "unittest",
  "import",
  "module-attribute-used-in-class-body",
  ut(L(`import unittest`, `import app.utils`, ``, ``, `class T(unittest.TestCase):`, `    CASES = app.utils.CASES`, ``, `    def test_cases(self):`, `        self.assertTrue(self.CASES)`)),
  UT,
);
add(
  "unittest",
  "import",
  "typing-override-needs-py312",
  ut(L(`import unittest`, `from typing import override`, ``, ``, `class T(unittest.TestCase):`, `    def test_x(self):`, `        self.assertTrue(override)`)),
  UT,
);
// unittest turns the import failure into an error row but still RUNS the sibling module, so an assertion failure is shown too. Priority rule => import. Unsure.
add(
  "unittest",
  "import",
  "assertion-module-plus-import-module",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_math(self):`, `        self.assertEqual(2 * 2, 5)`), {
    "tests/test_b.py": L(`import unittest`, `from app.exporters import to_csv`, ``, ``, `class U(unittest.TestCase):`, `    def test_export(self):`, `        self.assertEqual(to_csv([]), "")`),
  }),
  UT,
);
add(
  "unittest",
  "import",
  "third-party-freezegun-missing",
  ut(L(`import unittest`, `from freezegun import freeze_time`, ``, ``, `class T(unittest.TestCase):`, `    @freeze_time("2024-01-01")`, `    def test_clock(self):`, `        self.assertTrue(True)`)),
  UT,
);
add(
  "unittest",
  "import",
  "transitive-import-chain",
  ut(L(`import unittest`, `from app.service import run`, ``, ``, `class T(unittest.TestCase):`, `    def test_run(self):`, `        self.assertEqual(run(), "ok")`), {
    "app/service.py": L(`from app.config import load_settings`, ``, ``, `def run():`, `    return "ok" if load_settings() else "no"`),
  }),
  UT,
);
{
  const files = { ...APP, ...PK };
  for (let i = 0; i < 25; i++) files[`tests/test_mod_${String(i).padStart(2, "0")}.py`] = L(`import unittest`, `from app.generated_${i} import handler_${i}`, ``, ``, `class T(unittest.TestCase):`, `    def test_handler(self):`, `        self.assertEqual(handler_${i}(), ${i})`);
  add("unittest", "import", "twenty-five-modules-missing-head-truncated", files, UT);
}

// ===================================================================== unittest: syntax =====================================================================
add(
  "unittest",
  "syntax",
  "fstring-nested-same-quotes-py312",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_x(self):`, `        d = {"a": 1}`, `        self.assertEqual(f"{d["a"]}", "1")`)),
  UT,
);
add(
  "unittest",
  "syntax",
  "markdown-fence-left-in-file",
  ut(L("```python", `import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_x(self):`, `        self.assertEqual(1 + 1, 2)`, "```")),
  UT,
);
add(
  "unittest",
  "syntax",
  "smart-quotes-copy-paste",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_x(self):`, `        self.assertEqual("a".upper(), “A”)`)),
  UT,
);
add(
  "unittest",
  "syntax",
  "missing-colon-after-if",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_x(self):`, `        value = 3`, `        if value == 3`, `            value = 4`, `        self.assertEqual(value, 4)`)),
  UT,
);

// ===================================================================== unittest: infra =====================================================================
add(
  "unittest",
  "infra",
  "setupclass-env-keyerror",
  ut(
    L(
      `import os`,
      `import unittest`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    @classmethod`,
      `    def setUpClass(cls):`,
      `        cls.api_key = os.environ["SERVICE_API_KEY"]`,
      ``,
      `    def test_key(self):`,
      `        self.assertTrue(self.api_key)`,
    ),
  ),
  UT,
);
add(
  "unittest",
  "infra",
  "queue-get-forever-timeout",
  ut(L(`import queue`, `import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_wait(self):`, `        q = queue.Queue()`, `        self.assertEqual(q.get(), 1)`)),
  `${UT} -v`,
  { timeoutMs: 8000 },
);
add(
  "unittest",
  "infra",
  "durations-flag-needs-py312",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_ok(self):`, `        self.assertTrue(True)`)),
  `${UT} --durations 3`,
);
add(
  "unittest",
  "infra",
  "async-teardown-raises",
  ut(L(`import unittest`, ``, ``, `class T(unittest.IsolatedAsyncioTestCase):`, `    async def asyncTearDown(self):`, `        raise ConnectionError("could not close the pool")`, ``, `    async def test_x(self):`, `        self.assertEqual(1, 1)`)),
  UT,
);
// setUpClass defined without @classmethod: the runner fails at class setup with a TypeError; authoring/setup error rather than a test-body failure. Unsure (infra vs unknown).
add(
  "unittest",
  "infra",
  "setupclass-missing-classmethod-decorator",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def setUpClass(cls):`, `        cls.value = 1`, ``, `    def test_x(self):`, `        self.assertEqual(self.value, 1)`)),
  UT,
);
add(
  "unittest",
  "infra",
  "top-level-dir-not-containing-start-dir",
  { ...ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_ok(self):`, `        self.assertTrue(True)`)), "src/.keep": "" },
  `${UT} -s tests -t src`,
);
add(
  "unittest",
  "infra",
  "setup-opens-path-under-a-file",
  ut(
    L(
      `import os`,
      `import unittest`,
      ``,
      ``,
      `class T(unittest.TestCase):`,
      `    def setUp(self):`,
      `        self.db = open(os.path.join(__file__, "cache", "x.db"), "w")`,
      ``,
      `    def test_x(self):`,
      `        self.assertTrue(self.db)`,
    ),
  ),
  UT,
);
add(
  "unittest",
  "infra",
  "addcleanup-raises",
  ut(L(`import unittest`, ``, ``, `def release():`, `    raise OSError("device or resource busy")`, ``, ``, `class T(unittest.TestCase):`, `    def setUp(self):`, `        self.addCleanup(release)`, ``, `    def test_x(self):`, `        self.assertEqual(1, 1)`)),
  UT,
);
add(
  "unittest",
  "infra",
  "teardownmodule-raises",
  ut(L(`import unittest`, ``, ``, `def tearDownModule():`, `    raise RuntimeError("shared server did not stop")`, ``, ``, `class T(unittest.TestCase):`, `    def test_x(self):`, `        self.assertEqual(1, 1)`)),
  UT,
);

// ===================================================================== unittest: unknown =====================================================================
add(
  "unittest",
  "unknown",
  "instance-attribute-error-new-method",
  ut(L(`import unittest`, `from app.models import Cart, Item`, ``, ``, `class T(unittest.TestCase):`, `    def test_discount(self):`, `        cart = Cart()`, `        cart.add(Item("a", 10.0))`, `        cart.apply_discount(0.1)`, `        self.assertEqual(cart.total(), 9.0)`)),
  UT,
);
add(
  "unittest",
  "unknown",
  "dataclass-unexpected-keyword",
  ut(L(`import unittest`, `from app.models import Item`, ``, ``, `class T(unittest.TestCase):`, `    def test_currency(self):`, `        item = Item("a", 10.0, currency="USD")`, `        self.assertEqual(item.currency, "USD")`)),
  UT,
);
add(
  "unittest",
  "unknown",
  "json-decode-error-empty",
  ut(L(`import json`, `import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_load(self):`, `        cfg = json.loads("")`, `        self.assertTrue(cfg["debug"])`)),
  UT,
);
add(
  "unittest",
  "unknown",
  "enum-invalid-value",
  ut(L(`import enum`, `import unittest`, ``, ``, `class Color(enum.Enum):`, `    RED = "red"`, `    BLUE = "blue"`, ``, ``, `class T(unittest.TestCase):`, `    def test_color(self):`, `        self.assertIs(Color("purple"), Color.RED)`)),
  UT,
);
add(
  "unittest",
  "unknown",
  "unpack-error-in-subtest",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_pairs(self):`, `        for row in [(1, 2), (3, 4, 5)]:`, `            with self.subTest(row=row):`, `                a, b = row`, `                self.assertLess(a, b)`)),
  `${UT} -v`,
);
add(
  "unittest",
  "unknown",
  "stopiteration-next-empty",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_first(self):`, `        first = next(i for i in [1, 2, 3] if i > 5)`, `        self.assertEqual(first, 6)`)),
  UT,
);
// one assertion failure and one NameError in the same run: priority rule => unknown. Unsure.
add(
  "unittest",
  "unknown",
  "assertion-plus-nameerror-sibling",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_good_red(self):`, `        self.assertEqual([1, 2][::-1], [1, 2])`, ``, `    def test_typo(self):`, `        total = 5`, `        self.assertEqual(totl, 5)`)),
  UT,
);
add(
  "unittest",
  "unknown",
  "typeerror-int-plus-str-verbose",
  ut(L(`import unittest`, ``, ``, `class T(unittest.TestCase):`, `    def test_ok(self):`, `        self.assertEqual(1, 1)`, ``, `    def test_sum(self):`, `        self.assertEqual(1 + "2", 3)`)),
  `${UT} -v`,
);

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
