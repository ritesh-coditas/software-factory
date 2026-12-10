# Phase 2 / M10 — real stacks and gates (as built, offline)

Status: **built and tested offline.** Nothing here has been run against a real client repo, a real registry install, or pnpm/yarn/bun/jest/mocha/go/cargo (none are installed on the build machine). The live steps in PLAN-PHASE2 M10 (real onboard + baseline on the eval repos, dev-set yield on stack 2) are still to do.

Verification (offline, full run just before commit): `npx vitest run` = 49 test files, 1920 tests, all passed (1754 s run alone on the build machine); `npx tsc --noEmit` clean.

## What changed

| Piece | Where |
|---|---|
| Stack detection split per stack; node/python improved | `src/onboard/detect/{node,python,go,rust,make,index,types}.ts` (`detect.ts` is a shim) |
| Monorepo package roots (workspaces globs, nested manifests, depth <= 3, cap 40) | `src/onboard/detect/packages.ts` |
| Toolchain preflight (reports missing tools instead of failing mid-run) | `src/onboard/preflight.ts`, `toolsFor()` in `src/onboard/env/index.ts` |
| Per-repo dependency environment: node deps installed once into `<data>/repos/<id>/deps/<slug>/` and linked into every worktree; python venv at `<data>/repos/<id>/venv[-slug]` | `src/onboard/env/{node,python,index,types}.ts` |
| Flaky quarantine: test command run 3x on the untouched base, flipping tests listed in `commands.test.flaky` and not blamed | `src/onboard/flaky.ts`, `src/gates/run.ts` |
| Package-scoped gates (`typecheck@packages/api`, tests run in the package dir), `acceptanceCmdFor` | `src/gates/packages.ts`, `src/pipeline/gatedefs.ts` |
| Baseline-broken and flaky shown in the receipt ("Pre-existing / not blamed") | `src/pipeline/receipt.ts` |
| Red classifier split per runner with captured fixtures | `src/gates/red/{common,node,python,go,rust,index}.ts`, `test/fixtures/red/**`, `scripts/red-capture/*.mjs` |
| Pipeline wiring: env vars on every gate/test/worker command (`repoShell`, worker `extraEnv`), links into integration and candidate worktrees | `src/pipeline/common.ts`, `implement.ts`, `integrate.ts`, `deliver.ts`, `testauthor.ts`, `src/worker/run.ts` |

Onboarding without `--baseline` still runs no client code (only `node --version`-style tool checks). `--baseline --approve-host-exec` now also prepares the dependency environment (install scripts of the client's dependencies run on the host) and runs the baseline, with the test command repeated 3 times.

Gap this closes: before M10 the pipeline never put installed dependencies into its worktrees (`linkDeps` was only read by onboarding and the eval harness), so any real repo with dependencies had none in the factory's worktrees.

## Red classifier: measured agreement with human labels (K6)

Labels were decided from how each failing project was built, not from classifier output. Fixtures were captured from real runs of the real tools (scripts in `scripts/red-capture/`); counts and runners in `test/fixtures/red/node/README.md`.

| runner | fixtures | agreement now | before detector work | held-out batch (written after tuning, scored before fixes) |
|---|---|---|---|---|
| vitest | 69 | 95.7% | 72.9% | 21/21 |
| node:test | 62 | 91.9% | 73.3% | 14/17 |
| tsc | 44 | 100% | 59% | 15/17 |
| npm | 25 | 100% | 75% | 9/9 |
| pytest | 127 | 100% after the `common.ts` patch | 74.7% | 32/36 (88.9%) |
| unittest | 93 | 100% | 81.5% | 24/27 (88.9%) |

### Unseen-output measurement (three blind batches)

Held-out batches were captured by agents that never saw the classifier (labels from how each failing project was built) and scored ONCE before any classifier change. Only the first score of each batch is an estimate for unseen output; after tuning, a batch becomes a regression set.

| batch | python | node | status now |
|---|---|---|---|
| held-out 1 (`test/fixtures/red/**`, `ho-*`) | 88.9% (56/63) | 92.2% (59/64) | tuned, in-sample |
| held-out 2 (`test/fixtures/red-heldout/**`, `test/red-heldout.test.ts`) | 91.5% (86/94) | 85.8% (127/148) | tuned: python 93/94, node 141/148 (8 pinned disagreements with reasons) |
| held-out 3 (`test/fixtures/red-heldout3/**`, `test/red-heldout3.test.ts`) | **88.2% (67/76)** | **72.4% (55/76)** | NOT tuned, kept as the estimate; the test is only a floor |

**Current honest estimate on unseen output: python about 88-91%, node about 72-86%. Both are below the 95% target and at or below the K6 line (< 90%).** The earlier "92.2% overall for node" came from an easier batch and should not be quoted. Fixing misses one regex at a time raised in-sample agreement to 96-100% but did not carry over to the next batch: new batches keep finding new output shapes (reporters that print no failure text, assertion text cut off by the 6000-char tail, setup/config errors that look like import errors, mixed runs, harness errors that look like test failures). Several remaining misses are label ambiguity (the batch authors marked them), not classifier errors, but a large share are real.

Changes made after batch 2 (all in `src/gates/red/`): new precedence level `unknown` between import and assertion (a sibling test that died with a plain exception beats an assertion in the same run, unless the exception was caught: "During handling of the above exception"); runner-only argparse usage errors; pytest exit-4 `ERROR:` config errors; collection misuse; unittest discovery path error; node ESM-scope globals, `--import` preload missing, vitest-from-CJS, empty suites, npm default test script, named export from CJS, vite dynamic import, TS2339 on `typeof import`, node assert `operator:` lines, "is not a constructor"; runtime JSON.parse SyntaxError no longer counts as syntax.

K6 (PLAN-PHASE2 §9) says: below 90% agreement on real captured output, replace regex classification with structured reporters (junit/JSON) per runner. That needs the factory to inject reporter flags into the repo's own test command and read a file, which changes what command is run and is not done. Until then the red-on-base check is a heuristic with the error rates above; a wrong answer either rejects a good acceptance test (retry) or accepts one that is red for a wrong reason.

Read this honestly:
- "Agreement now" is in-sample for everything the detectors were tuned on. The held-out column (batch 1) was a first estimate; batches 2 and 3 above supersede it. Do not treat the 95% headline as a promise.
- node:test is at 91.9%, below 95%. Five fixtures are pinned in `KNOWN_DISAGREEMENTS` (`test/red-node.test.ts`): runs whose output carries no evidence (JSON/JUnit reporters write to a file, dot reporter drops stderr), plain thrown errors the policy classes as `unknown`, one inconsistent label.
- **Not verified, no captures:** jest, mocha, eslint, biome, pnpm, yarn, bun, go, cargo. Their detectors and the flaky-test parsers for them come from documented formats and are labelled "from memory" in the tests.
- Captured on Windows, Python 3.11.9, pytest 8.3.4, node 24, vitest 5.1.2, tsc 7.0.2 only.

## Known limits

- `scrubEnv` strips the whole `NPM_*` family from child environments. A tiny allowlist (`npm_config_cache`, `npm_config_store_dir`) now passes through `scrubExtraEnv` for per-repo environments; the node provider also passes cache locations as CLI flags.
- Node workspaces: only the `package.json` files are copied to the deps dir, so workspace-internal links in `node_modules` dangle. Cross-package imports between workspace members may fail until this is handled.
- Only touched packages are gated; packages that depend on them are not (no dependency-order logic).
- Root Cargo workspaces give a root command plus per-crate packages (duplicate coverage).
- poetry/pipenv/uv/pdm setup paths were never run (they need the network); uv/pdm fall back to pip with a note.
- pytest exit code 5 ("no tests collected") is caught through text only.
- The python provider installs `pytest` into the venv when the stack is `python/pytest` and pytest is missing: that is a network install not in the repo's own lockfile.
- Preflight assumes the Windows `python` Store stub exits non-zero.
- Monorepo detection was tested on temp git repos only.

## Still to do for M10 exit criteria (live)

1. Onboard + baseline on the real eval repos with commands confirmed by a human.
2. Before/after check of global site-packages / global npm on a real install (covered offline only for `python -m venv` with a dependency-free project).
3. Re-capture red outputs for stacks first used live (jest/mocha/go/cargo), commit them, re-measure agreement.
4. Dev-set yield on the second stack, >= 50% of the first stack's, or the documented cause.
