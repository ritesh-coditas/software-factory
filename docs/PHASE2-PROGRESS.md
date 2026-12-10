# Phase 2 — work progress (branch `phase2`)

Snapshot of what is built, what is verified, and what remains. Everything here is offline-verified unless stated; no live E0 run has happened. This branch is based on `41319ab` and does not include the later `main` commit `f25da35` (scout stage, Cloudflare provider); a merge or rebase is needed before it lands on `main`.

## Status by milestone

| M | State |
|---|---|
| M7 ground truth / E0 | Offline parts done (`50c2e3f`, `6bc3cf4`): per-repo host-exec approval, pipeline eval arms B/C, stats, rate limiter, dev/held-out split with freeze hash, case screen, runbook in `docs/PHASE2-E0.md`. The live E0 run has not been done. |
| M8 weak-stage reliability | Partly done (`2b0f23b`, `67ba841`): `actionFor` drives retries and model switches, reasoning budget knobs, test-author pre-checks, no-progress detector, policy wiring table. Localization and best-of-2 test authors are deliberately held until E0 data exists. |
| M9 follow-ups, hard cancel, crash recovery | Not started. |
| M10 real stacks and gates | Offline done for node and python (`3c525d9`, `f718ce8`, `809135c`, `4ec8162`); details in `docs/PHASE2-M10.md`. Live exit criteria remain. |
| M11 real delivery, trusted intake | Not started. |
| M12 acceptance trial on frozen H | Not started; needs E0 and the earlier milestones. |

## Verification

- Last full run: 49 test files, 1920 tests passing, `tsc --noEmit` clean (before the classifier work).
- Since then only targeted files were run (red classifier, held-out batches, gates): 522 tests passing, `tsc` clean. The full suite (about 26 minutes, run alone) must be re-run before any merge.

## Red classifier and K6

The red-on-base classifier is regex-based. Measured on blind, unseen batches of real captured tool output:

| Batch | Python | Node |
|---|---|---|
| 2 (first score, unseen) | 91.5% | 85.8% |
| 3 (first score, unseen) | 88.2% (67/76) | 72.4% (55/76) |

Batch 3 is below the 90% line, so the plan's K6 trigger fires: replace regex classification with structured reporters (pytest `--junitxml`, JSON/JUnit for vitest and node:test), keeping regex as a fallback. Batch 3 must not be tuned against; it is the unseen estimate (`test/red-heldout3.test.ts` is a floor test only).

## Remaining work

1. Decide the K6 path: structured reporters (recommended), keep regex, or move on to E0.
2. M10 live criteria: onboard and baseline real eval repos with human-confirmed commands; global site-packages / global npm before-and-after check; capture red outputs for jest, mocha, go, cargo, pnpm, yarn, bun; second-stack dev-set yield at least 50% of the first stack's.
3. E0 live run per `docs/PHASE2-E0.md` (needs NIM keys, trusted repos with toolchains, per-repo host-exec approval).
4. M8 remainder, driven by the E0 failure taxonomy.
5. M9 in full: state machine (`amend_requested`, `absorbed`, stacked base), `relate.ts`, killable `runShell`, crash recovery.
6. M11: GitHub delivery behind an explicit human action, fail-closed intake, dashboard bearer auth.
7. M12: frozen-H trial and `docs/PHASE2-RESULT.md`.

## Known M10 limits

See `docs/PHASE2-M10.md`: dangling node workspace links, no dependency ordering across packages, duplicate coverage on root Cargo workspaces, uv/poetry/pipenv/pdm setup paths never run, pytest exit code 5 caught by text only, the python provider installs `pytest` over the network when missing, and the preflight assumes the Windows `python` Store stub exits non-zero.
