import type { Det } from "./types.ts";

/**
 * Environment-level exceptions: the test never got a fair run (out of memory, network down). Line-anchored on purpose: the same words also
 * appear in echoed source lines (`with pytest.raises(TimeoutError):`) and in captured stdout, which must NOT count.
 */
const ENV_EXC = "MemoryError|ConnectionRefusedError|ConnectionResetError|ConnectionAbortedError|gaierror|TimeoutError";

/**
 * pytest / unittest signals, calibrated on real captured output (test/fixtures/red/python, scripts/red-capture/python.mjs).
 * Exception names are anchored to the start of a line (optionally behind pytest's `E   ` prefix) so that echoed test source and
 * captured stdout that merely mention `ImportError` do not turn an assertion failure into an import failure.
 */
export const PYTHON_DETECTORS: Det[] = [
  // ---- infra: runner/interpreter/config/environment, tests did not get a fair run -----------------------------------------------------
  { kind: "infra", label: "interpreter/runner missing", re: /(?:python3?|py)(?:\.exe)?: can't (?:open file|find '__main__' module)|No module named '?_?pytest'?|Could not find '/ },
  // Only the runner's own argparse (`pytest: error:`, `python -m unittest: error:`): a test that calls its OWN argparse parser prints `tool: error: ...` into captured stderr.
  { kind: "infra", label: "command-line usage error", re: /^\s*(?:pytest|py\.test|python[\d.]*(?:\.exe)?(?: -m \w+(?: \w+)?)?|__main__\.py|unittest): error: (?:argument \S+|unrecognized arguments|the following arguments are required)/m },
  // pytest exit 4 prints `ERROR: <reason>` before any test runs (bad pyproject.toml/ini, bad path). unittest's own `ERROR: test_x (mod.T.test_x)` lines are excluded.
  { kind: "infra", label: "pytest usage/config error", re: /^ERROR: (?!\S+ \()/m },
  // a pytest-level collection failure that is not a python import problem (module-level pytest.fail, parametrize misuse, unknown mark under -W error)
  { kind: "infra", label: "pytest collection misuse", re: /^ERROR \S+ - (?:Failed: |pytest\.\w*Warning)|^E\s+pytest\.\w*Warning/m },
  { kind: "infra", label: "unittest discovery path error", re: /Path must be within the project/ },
  { kind: "infra", label: "pytest crashed while configuring", re: /_pytest[\\/]config[\\/]__init__\.py", line \d+, in console_main/ },
  { kind: "infra", label: "pytest plugin not importable", re: /Error importing plugin/ },
  { kind: "infra", label: "pytest config error", re: /no section header defined|Missing required plugins|Check your '--rootdir' option|'minversion' requires pytest|No files were found in testpaths|not found in `markers` configuration option/ },
  { kind: "infra", label: "pytest fixture/setup/teardown error", re: /^_+ ERROR at (?:setup|teardown) of /m },
  { kind: "infra", label: "nothing selected", re: /^\d+ deselected in [\d.]+s\s*$/m },
  { kind: "infra", label: "unittest fixture error (setUp/tearDown/setUpClass/setUpModule)", re: /^ERROR: (?:setUpClass|tearDownClass|setUpModule|tearDownModule) \(|, in (?:setUp|tearDown|setUpClass|tearDownClass|setUpModule|tearDownModule|asyncSetUp|asyncTearDown)\s*$/m },
  { kind: "infra", label: "unittest cannot find the requested test", re: /_FailedTest[^\n]*\n-+\nAttributeError:/ },
  { kind: "infra", label: "unittest start directory", re: /^ImportError: Start directory is not importable/m },
  { kind: "infra", label: "environment exception", re: new RegExp(`^(?:E\\s+)?(?:[\\w.]+\\.)?(?:${ENV_EXC})\\b`, "m") },

  // ---- import: a module or name could not be loaded, collection failed, the test never ran ---------------------------------------------
  { kind: "import", label: "python module not found", re: /^(?:E\s+)?(?:\w+\.)*ModuleNotFoundError\b/m },
  { kind: "import", label: "python import error", re: /^(?:E\s+)?(?:\w+\.)*ImportError\b/m },
  { kind: "import", label: "collection error", re: /ERROR collecting|errors? during collection/i },

  // ---- unknown: a test body ran and died with an ordinary exception (NameError, TypeError, SystemExit...), no expectation failed there. ----
  // Beats `assertion` when both appear in one run: a sibling test that crashed proved nothing.
  // An exception that is followed by "During handling of the above exception" was CAUGHT (pytest.raises, try/except): only the last one of a chain counts.
  { kind: "unknown", label: "pytest: exception in test body", re: /^E\s+(?:[\w.]+\.)?(?!AssertionError\b)[A-Z]\w*(?:Error|Exception|Exit|Interrupt|Warning)\b(?::|\s*$)(?![^\n]*\n(?:(?!_{3,} )[^\n]*\n){0,8}?\s*(?:During handling of the above exception|The above exception was the direct cause))/m },
  { kind: "unknown", label: "pytest: exception in summary (--tb=no)", re: /^FAILED \S+ - (?:[\w.]+\.)?(?!AssertionError\b)[A-Z]\w*(?:Error|Exception|Exit|Interrupt|Warning)\b/m },
  { kind: "unknown", label: "pytest: exception (--tb=line)", re: /^.+:\d+: (?:[\w.]+\.)?(?!AssertionError\b)[A-Z]\w*(?:Error|Exception|Exit|Interrupt):/m },
  { kind: "unknown", label: "unittest ERROR (test body raised)", re: /^ERROR: \S+ \(/m },

  // ---- assertion: the test body ran and an expectation failed ----------------------------------------------------------------------------
  { kind: "assertion", label: "pytest assert", re: /^\s*E\s+assert\b/m },
  { kind: "assertion", label: "pytest assert (summary / --tb=line / --tb=no)", re: /^FAILED \S+ - assert\b|^.+:\d+: assert\b/m },
  { kind: "assertion", label: "pytest.fail / DID NOT RAISE", re: /^(?:E\s+|FAILED \S+ - |.+:\d+:\s+)Failed: /m },
  { kind: "assertion", label: "xfail(strict) passed", re: /\[XPASS\(strict\)\]/ },
  { kind: "assertion", label: "doctest mismatch", re: /\bDocTestFailure\b/ },
  { kind: "assertion", label: "unittest FAIL", re: /^FAIL: \S+ \(|^FAILED \([^)]*failures=\d+/m },
  { kind: "assertion", label: "unittest unexpected success", re: /^UNEXPECTED SUCCESS: |unexpected successes=\d+/m },
];
