import type { Det } from "./types.ts";

/**
 * node:test / vitest / jest / mocha / tsc / npm signals.
 *
 * Verified against REAL captured output (test/fixtures/red/node/{node-test,vitest,tsc,npm}): node 24 `node --test` (spec/tap/dot/junit),
 * vitest 5.1, tsc 7.0 and npm 11. jest and mocha are NOT installed on the capture machine: their detectors below are from memory only.
 */
export const NODE_DETECTORS: Det[] = [
  /* ---- infra: environment, config, runner usage, timeouts, async errors outside any assertion ---- */
  { kind: "infra", label: "missing script", re: /missing script|ERR_PNPM_NO_SCRIPT/i },
  // npm 7+ (`npm error code EUSAGE`) and npm <=6 (`npm ERR! code E404`); ELIFECYCLE only says "the script failed", the script's own output decides
  { kind: "infra", label: "npm error code", re: /\bnpm (?:error|ERR!) code E(?!LIFECYCLE\b)[A-Z0-9]+/ },
  { kind: "infra", label: "module-system config", re: /ERR_REQUIRE_ESM|ERR_REQUIRE_ASYNC_MODULE|Cannot use import statement outside a module|ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension/ },
  { kind: "infra", label: "node bad option", re: /\bnode(?:\.exe)?: (?:bad option|.*requires an argument)/i },
  // node:test: `{ timeout }`, --test-timeout (spec "test timed out after 100ms"); vitest: hook timeouts (test timeouts are in common.ts)
  { kind: "infra", label: "node:test timeout", re: /\btest timed out after \d+\s?ms/ },
  { kind: "infra", label: "hook timeout", re: /Hook timed out in \d+\s?ms/ },
  { kind: "infra", label: "unsettled top-level await", re: /unsettled top-level await/ },
  // an error raised outside any assertion, after/outside the test body: the run is red but no expectation failed
  { kind: "infra", label: "unhandled async error", re: /Vitest caught \d+ unhandled errors?|⎯+ Unhandled (?:Rejection|Error)s? ⎯|triggered an unhandledRejection event|generated asynchronous activity after the test ended/ },
  { kind: "infra", label: "process.exit in test", re: /process\.exit unexpectedly called/ },
  { kind: "infra", label: "CJS global used in an ES module", re: /(?:require|module|exports|__dirname|__filename) is not defined in ES module scope/ },
  // `node --import ./missing.mjs`: the module is resolved from the directory (message ends with a path separator), not from a test file
  { kind: "infra", label: "preload/--import module missing", re: /Cannot find module '[^'\n]+' imported from [^\n]*[\\/]\s*$/m },
  { kind: "infra", label: "vitest required from CommonJS", re: /Vitest cannot be imported in a CommonJS module/ },
  { kind: "infra", label: "file or suite without tests", re: /No test found in suite/ },
  { kind: "infra", label: "npm default test script", re: /no test specified/ },
  // vitest could not start: config threw, missing environment/pool dependency, config-referenced file (setupFiles, globalSetup) missing
  { kind: "infra", label: "vitest startup failure", re: /failed to load config from|⎯+ Startup Error ⎯|MISSING DEPENDENCY|Failed to start (?:forks|threads|vmThreads) worker|Cannot find module '\/@id\// },
  // tsc: bad invocation/config (TS5xxx option errors, no inputs, an unreadable tsconfig), missing @types, usage banner when there is no tsconfig
  { kind: "infra", label: "tsc config error", re: /\berror TS(?:5\d{3}|6046|6053|18003|2688)\b/ },
  { kind: "infra", label: "tsconfig has errors", re: /^tsconfig[^\s(]*\.json\(\d+,\d+\): error TS\d+/m },
  { kind: "infra", label: "missing type definitions", re: /Do you need to install type definitions for/ },
  { kind: "infra", label: "tsc usage banner", re: /tsc: The TypeScript Compiler - Version/ },

  /* ---- syntax ---- */
  // vitest 5 / vite 8 (rolldown) parse failures; older vitest/esbuild ("Transform failed") is in common.ts
  { kind: "syntax", label: "rolldown parse failure", re: /RolldownError: Parse failure|Parse failed with \d+ errors?/ },

  /* ---- import: the test file/module never got to run ---- */
  { kind: "import", label: "ts module not found", re: /error TS(?:2307|2792|2834|2835)\b/ },
  // tsc: the imported module exists but does not export what is imported
  { kind: "import", label: "ts missing export", re: /error TS(?:2305|2459|2460|2614|2724|1192|1259)\b/ },
  { kind: "import", label: "directory import", re: /ERR_UNSUPPORTED_DIR_IMPORT/ },
  { kind: "import", label: "named export missing from a CommonJS module", re: /Named export '[^']+' not found\. The requested module/ },
  { kind: "import", label: "dynamic import not resolvable", re: /Unknown variable dynamic import/ },
  // tsc: `import * as m` of the module under test, then `m.newFunction` (the member does not exist yet)
  { kind: "import", label: "ts namespace member missing", re: /error TS2339: Property '[^']+' does not exist on type 'typeof import\(/ },
  // vitest: a test FILE failed to load/collect ("Failed Suites"); its own top-level code (or the module under test) threw
  { kind: "import", label: "vitest suite failed to load", re: /^\s*⎯+ Failed Suites \d+ ⎯+/m },
  // node:test: the file's own entry fails with 'test failed' (spec: indented line, tap: `error: 'test failed'`) when the file crashes while loading
  { kind: "import", label: "node:test file failed to load", re: /(?:^[ \t]+|\berror: )'test failed'/m },

  /* ---- assertion: tests ran and a test failed ---- */
  // The tests ran and called a symbol that does not exist yet (namespace import of the module under test): for a NEW function this is the
  // natural red. Only counts when no import/syntax/infra evidence exists (precedence above) and node:test reported a test-code failure.
  { kind: "assertion", label: "feature symbol missing at call time", re: /failureType: 'testCodeFailure'[\s\S]{0,200}?error: '[\w$.]+ is not a (?:function|constructor)'/ },
  // Same rule for the other reporters: a failed TEST whose error is `X is not a function` (vitest: `FAIL file > name` + `TypeError: ...`; node:test spec: `✖ name` + `TypeError: ...`).
  // Deliberately NOT "any error thrown inside a test": a plain Error/TypeError from the code under test stays `unknown` (see the policy test in gates.test.ts).
  { kind: "assertion", label: "vitest: symbol missing at call time", re: /^\s*FAIL\s+\S.* > [^\n]*\n\s*TypeError: [^\n]*is not a (?:function|constructor)/m },
  { kind: "assertion", label: "node:test spec: symbol missing at call time", re: /^test at [^\n]+\n✖ [^\n]+\n\s+TypeError: [^\n]*is not a (?:function|constructor)/m },
  { kind: "assertion", label: "snapshot mismatch", re: /Snapshot `[^`\n]*` mismatched/ },
  // node:test prints the assert error object last (`operator: 'deepStrictEqual'`), which survives the 6000-char tail even when a long diff pushes the message off
  { kind: "assertion", label: "node assert operator", re: /^\s*operator: '(?:[A-Za-z]*[Ee]qual|ok|==|!=|===|!==|match|doesNotMatch|throws|doesNotThrow|rejects|doesNotReject|ifError|fail)'/m },
  // jest/vitest matcher text. Code-frame lines ("  3| expect(x).toBe(1)", "> 3 |  expect(...)") are source excerpts, not a failed matcher.
  { kind: "assertion", label: "jest/vitest matcher", re: /^(?!\s*(?:[>❯]\s*)?\d+\s*\|).*\bexpect\(.*\)\.(?:not\.)?to[A-Z]\w*|^\s*Expected:.*\n\s*Received:|- Expected\b.*\+ Received/m },
];
