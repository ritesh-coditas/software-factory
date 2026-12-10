# Red-classifier fixtures: node stack

Real failing output of node-stack tools, captured once by `scripts/red-capture/node.mjs` and committed. `test/red-node.test.ts` runs
`classifyRed(text, exit)` over every file and compares it with the human label in the file name. Tests never run the capture script.

File layout: `<runner>/<scenario>.<label>.txt`. Line 1 is `# exit: <code>` (`null` = timed out); the rest is the combined stdout+stderr exactly as
`runShell` sees it (stdout then stderr, last 6000 chars, `CI=1 FORCE_COLOR=0 NO_COLOR=1`, secrets scrubbed). Paths are normalised: the OS temp dir
became `C:\work\rc`, this repo `C:\repo`, the home dir `C:\Users\dev`.

## Provenance (what was actually run)

| runner dir | tool and version | how |
|---|---|---|
| `node-test` | node v24.11.0 `node --test` (spec reporter, plus tap/dot/junit variants) | throwaway projects, no dependencies |
| `vitest` | vitest 5.1.2 (vite 8 / rolldown) | this repo's `node_modules` junction-linked into the throwaway project |
| `tsc` | typescript 7.0.2 `tsc --noEmit` | same |
| `npm` | npm 11.6.1 wrapping the above (`npm test`, `npm run x`, `npm ci --offline`) | no network (`--offline`, cache in the temp dir) |

**Not verified, no fixtures: jest, mocha, eslint, biome, pnpm, yarn, bun, `tsx`/`ts-node` runners.** They are not installed on the capture machine. The
jest/mocha detectors in `src/gates/red/node.ts` (`Expected:`/`Received:`, `expect(received).toBe`) remain from memory and are unverified.
Windows only: the captures show `cmd.exe` style messages (`'x' is not recognized ...`); the POSIX `sh: x: not found` form is covered by `gates.test.ts`.

## Label rules (decided from how the failing project was built, never from running the classifier)

- `assertion`: tests ran and an expectation failed (equality, deep equality, throws, rejects, snapshot, matchers, mock expectations), or a
  new symbol was called that does not exist yet (`m.triple is not a function`).
- `import`: the test file/module never ran: missing relative/alias/dynamic module, missing named/default export, top-level `throw` while loading,
  directory import, TS "has no exported member" / "relative import needs an extension".
- `syntax`: code does not parse/compile (JS/TS syntax errors, TS type errors).
- `infra`: environment/config/usage: missing bare dependency or `@types`, no test files, bad flag/config/tsconfig, missing script/command,
  timeouts, `npm ci` problems, unhandled rejection / uncaught exception raised outside any assertion.

## Fixtures whose label is disputed or whose output carries no evidence

Listed in `KNOWN_DISAGREEMENTS` in `test/red-node.test.ts` (the test pins the classifier's actual answer so a change is noticed):

- vitest `--reporter=json|junit` (2): the report goes to a file, stdout has no evidence; label `assertion`, classifier `unknown`.
- node `--test-reporter=dot` with a syntax error (1): the dot reporter drops the child's stderr; label `syntax`, classifier `import`.
- node: `process.exit(1)` inside a test (1): only a file-level `test failed` remains; label `infra`, classifier `import`.
- Plain `Error` thrown by the code under test (vitest 1, node:test 2 incl. tap): I labelled these `assertion`, but `RedClass` defines assertion as a
  failed expectation and `gates.test.ts` pins "some other TypeError -> unknown", so the classifier answers `unknown`. The label is kept as written.
- node: an error thrown from a timer during a test (1): prints like any thrown error; my `infra` label was inconsistent with the rule above; classifier `unknown`.

## Ambiguity worth knowing

- Unhandled rejection / uncaught exception raised while all tests pass are labelled `infra` (vitest: "Vitest caught N unhandled errors"; node:test:
  "triggered an unhandledRejection event"). A gate that wants them to count as red-for-the-right-reason must say so explicitly.
- `node-test/h-infra-port-in-use`: the test hung after failing, the capture timed out (`# exit: null`), so the output is only the `✖` line;
  classified `infra` through the null exit code.

## Held-out batch

Files named `h-*` were written and captured AFTER the detectors had been tuned on the first batch. Measured before any detector change for that
batch: vitest 21/21, npm 9/9, node-test 14/17, tsc 15/17 (92.2% overall). The misses (tap reporter + thrown error, `ERR_REQUIRE_ASYNC_MODULE`,
TS2834/TS2835 relative-import extension, TS6053) were then fixed in `src/gates/red/node.ts`, so those fixtures are no longer independent.

## Regenerating

`node scripts/red-capture/node.mjs [--only vitest|node-test|tsc|npm] [--name <substr>] [--heldout]` (a few minutes; needs this repo's `node_modules`).
Outputs embed durations/timestamps, so re-running rewrites every file; review the diff before committing.
