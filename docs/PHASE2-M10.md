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

Read this honestly:
- "Agreement now" is in-sample for everything the detectors were tuned on. The held-out column is the closer estimate for unseen output: **88.9% for python, 92.2% overall for node**, below the 95% target. K6 triggers at < 90%, so python on unseen output is at the line; do not treat the 95% headline as a promise.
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
