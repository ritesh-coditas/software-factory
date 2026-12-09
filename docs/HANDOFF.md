# Handoff (state as of 2026-12-09)

Read `docs/PLAN.md` (design, decisions, milestones) and `README.md` (what is built, pi gotchas, M1 usage) first.

## Decisions (final, do not re-litigate)
- Own thin TypeScript core + pi (`@earendil-works/pi-coding-agent`, pinned 1.8.0) as coding worker. Borrow patterns, fork nothing.
- Only non-frontier models: open-weight via OpenAI-compatible APIs + NVIDIA NIM.
- Code owns control flow; micro-tasks, fresh context; tests judge; JSON-only model outputs; harness guardrails; cross-family narrow review; own evals.
- Best-of-N coder attempts ranked by deterministic gates. Brownfield client repos, local git, host worktrees (Docker = v2).
- Human gates: spec approval, PR merge, escalation. V1 = bug/small feature -> verified branch + PR receipt.

## Status (updated 2026-12-09)
| Milestone | State |
|---|---|
| M0 worker + guard + model probe | built, verified offline only |
| Live model probe | **NOT RUN** — no `NVIDIA_API_KEY` / `OPENROUTER_API_KEY` in the env; ids in `config/models.json` are unverified guesses |
| M1 eval harness (`src/eval/`) | built, offline only |
| M2 core | **built + tested** (735 tests / 11 files green, `tsc` clean). Modules below |

### M2 modules (all verified with tests on Windows/git 2.50/Node 22.17 only)
- `src/core/machine.ts` — pure `decide()`. 461 table tests (every state x event), budgets -> escalate, resume resets counters. Fixed bug: `allowedEvents("escalated")` advertised `escalate` which `decide()` rejects. Note `plan_invalid` shares the `integrationRetries` budget.
- `src/schemas/index.ts` — zod + `validatePlan`/`planOrder` (14 tests).
- `src/store/` — `openStore(path|":memory:", {now})`; `applyTransition()` is one `BEGIN IMMEDIATE` txn (validate payload -> `decide()` -> update WO + insert event); events append-only via triggers; versioned artifacts; attempts; leases with injectable clock. Errors: `NotFoundError`, `VersionConflict`, `InvalidPayload`, `IllegalTransition`. Lease concurrency tested sequentially across two handles, not truly parallel writers.
- `src/vcs/` — `ensureRepoCache` (`clone --local --no-hardlinks`; hardlinks mutate client `.git/objects` mtimes, opt-in only), `refreshRepoCache`, `createWorktree`/`removeWorktree`/`cleanupWorkOrder`, `leftovers`, `changedFiles` (renames list both paths), `diffStat`, `commitAll`, `rebaseOnto`. Candidate branches `factory/<wo>/<task>/<cand>`; **delivery branch is `factory-delivery/<wo>`** (`deliveryBranchName`) because git cannot hold `factory/<wo>` next to `factory/<wo>/...`.
- `src/onboard/` — `onboardRepo()` is **async**; writes `<dataDir>/repos/<repoId>/repo.json`; pins default-branch tip (not the working tree) and warns on dirty/other-branch checkouts. `runBaseline` and `linkDeps` default to **false** (nothing of the client runs unless asked). python/go/rust/make/pnpm/yarn/bun are detection-only (no real toolchain run in tests).
- `src/gates/` — `runGates` (async, never throws; `baselineBroken` results never blame the candidate; a gate green on base that now fails is a hard fail), scope gate (protected globs, deletions + renames), diff-size gate (`gitDiffStat`), `classifyRed`/`checkRedOnBase` (only `assertion` is ok; precedence infra > syntax > import > assertion), `rankCandidates`/`pickBest` (a required gate that is `skipped`, or no gate results, disqualifies). **Only node:test output was captured from a real run; vitest/jest/pytest/go/cargo fixtures were written from memory — re-capture real output when those stacks are first used.**

## Next after M2
M3 pipeline (spec -> tests -> plan -> best-of-N implement -> integrate -> review -> receipt via `intent` CLI), M4 intake (Jira/GitHub) + dashboard, M5 decomposition, M6 hardening. See `docs/PLAN.md`.

## Environment notes
- Windows + Git Bash; Node >=22.19 (22.17 also works for `node:sqlite`); pi needs Git Bash on PATH. Set `core.autocrlf=false` in any fixture/snapshot repo.
- Never print/log API keys. Keys come from env vars only.
- `npm test` (~2.2 min, real pi sessions + git), `npm run typecheck`.

## Prompt to continue on another laptop
(see end of the chat message; paste into Claude Code opened in the cloned repo)
