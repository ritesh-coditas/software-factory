# Handoff (state as of 2026-12-09)

Read `docs/PLAN.md` (design, decisions, milestones) and `README.md` (what is built, pi gotchas, M1 usage) first.

## Decisions (final, do not re-litigate)
- Own thin TypeScript core + pi (`@earendil-works/pi-coding-agent`, pinned 1.8.0) as coding worker. Borrow patterns, fork nothing.
- Only non-frontier models: open-weight via OpenAI-compatible APIs + NVIDIA NIM.
- Code owns control flow; micro-tasks, fresh context; tests judge; JSON-only model outputs; harness guardrails; cross-family narrow review; own evals.
- Best-of-N coder attempts ranked by deterministic gates. Brownfield client repos, local git, host worktrees (Docker = v2).
- Human gates: spec approval, PR merge, escalation. V1 = bug/small feature -> verified branch + PR receipt.

## Status
| Milestone | State |
|---|---|
| M0 worker + guard + model probe | built, 86 tests, **verified offline only** |
| Live model probe | **NOT RUN** — needs `NVIDIA_API_KEY` / `OPENROUTER_API_KEY`; ids in `config/models.json` are unverified guesses |
| M1 eval harness (`src/eval/`) | built, 15 tests (101 total green), offline only. Mines fix commits from git log (no tracker history exists), 10 cases/repo default |
| M2 core | **IN PROGRESS, untested**: `src/schemas/index.ts` (zod: WorkOrder, events, Spec, Plan + validatePlan, GateResult, Receipt, RepoConfig) and `src/core/machine.ts` (pure state machine `decide()`) are written and typecheck, but have NO tests yet |

## M2 remaining (design already chosen)
- `src/store/`: SQLite via built-in `node:sqlite` (not better-sqlite3 — no native build; Node >=22.19, emits an ExperimentalWarning). Tables: work_orders (optimistic `version`), events (append-only: triggers block UPDATE/DELETE), artifacts (versioned JSON: spec/plan/receipt), attempts, leases (atomic acquire via BEGIN IMMEDIATE). `applyTransition()` = read WO -> `decide()` -> update + insert event in ONE transaction; validate payload with `EVENT_PAYLOADS[type]`.
- `src/vcs/`: repo cache (`git clone --local` of the client repo; never touch the client checkout), per-candidate `git worktree add -b factory/<wo>/<task>/<cand>`, leftovers check, commitAll, rebase/pre-verify, branch naming. Reuse `snapshotRepo()` from `src/eval/gitutil.ts` where a history-free copy is wanted.
- `src/onboard/`: detect stack/commands (reuse `detectTestCommands`; add typecheck/lint/build), run baseline on a snapshot, record pre-existing failures, repo map (file counts, test dirs, source roots), warnings (no tests / baseline red). Store as `RepoConfig` JSON in the factory data dir (deviation from plan's in-repo `.factory/repo.yml`: non-invasive, no yaml dep).
- `src/gates/`: `GateDef {name, kind, cmd, phase, timeoutMs, required}`, `runGates()`, scope gate (diff ⊆ whitelist, protected files), diff-size gate, red-on-base check with `classifyRed()` (assertion vs import/syntax/infra = "red for the wrong reason"), `rankCandidates()` (required gates pass -> optional passes -> smaller diff -> fewer tokens). Gates already red on baseline are `baselineBroken` and must not blame the candidate.
- Tests for all of the above (state machine table incl. budgets/escalate/resume, store atomicity + append-only enforcement, worktree lifecycle on a synthetic repo, gates, ranking).
- Layout note: single package with one dir per planned package; the plan's pnpm monorepo split is deferred (not worth the churn yet).

## Next after M2
M3 pipeline (spec -> tests -> plan -> best-of-N implement -> integrate -> review -> receipt via `intent` CLI), M4 intake (Jira/GitHub) + dashboard, M5 decomposition, M6 hardening. See `docs/PLAN.md`.

## Environment notes
- Windows + Git Bash; Node 24; pi needs Git Bash on PATH. Set `core.autocrlf=false` in any fixture/snapshot repo.
- Never print/log API keys. Keys come from env vars only.
- `npm test` (~2.5 min, real pi sessions + git), `npm run typecheck`.

## Prompt to continue on another laptop
(see end of the chat message; paste into Claude Code opened in the cloned repo)
