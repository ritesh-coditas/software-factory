import type { Det } from "./types.ts";

/** node:test / vitest / jest / mocha / tsc / npm signals. */
export const NODE_DETECTORS: Det[] = [
  { kind: "infra", label: "missing script", re: /missing script|ERR_PNPM_NO_SCRIPT/i },
  { kind: "infra", label: "module-system config", re: /ERR_REQUIRE_ESM|Cannot use import statement outside a module|ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension/ },
  { kind: "import", label: "ts module not found", re: /error TS(?:2307|2792)\b/ },
  // The tests ran and called a symbol that does not exist yet (namespace import of the module under test): for a NEW function this is the
  // natural red. Only counts when no import/syntax/infra evidence exists (precedence above) and node:test reported a test-code failure.
  { kind: "assertion", label: "feature symbol missing at call time", re: /failureType: 'testCodeFailure'[\s\S]{0,200}?error: '[\w$.]+ is not a function'/ },
  { kind: "assertion", label: "jest/vitest matcher", re: /\bexpect\(.*\)\.(?:not\.)?to[A-Z]\w*|^\s*Expected:.*\n\s*Received:|- Expected\b.*\+ Received/m },
];
