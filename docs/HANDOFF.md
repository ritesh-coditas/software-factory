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
| M3 pipeline (`src/pipeline/`, `src/intent.ts`) | **built + tested OFFLINE only** (scripted model + fake worker; see M3 notes) |
| M4 intake + dashboard (`src/intake/`, `src/dashboard/`) | **built + tested OFFLINE only** (local fake HTTP servers; never hit real GitHub/Jira; dashboard JS never loaded in a browser) |
| M5 decomposition (`decompose.ts`, `children.ts`) | **built + tested offline** |
| M6 hardening (`memory.ts`, `policy.ts`, `replay.ts`, `escalation.ts`, `hooks.ts`) | **built + tested offline**; policy table only partly wired (see below) |

### M2 modules (all verified with tests on Windows/git 2.50/Node 22.17 only)
- `src/core/machine.ts` — pure `decide()`. 461 table tests (every state x event), budgets -> escalate, resume resets counters. Fixed bug: `allowedEvents("escalated")` advertised `escalate` which `decide()` rejects. Note `plan_invalid` shares the `integrationRetries` budget.
- `src/schemas/index.ts` — zod + `validatePlan`/`planOrder` (14 tests).
- `src/store/` — `openStore(path|":memory:", {now})`; `applyTransition()` is one `BEGIN IMMEDIATE` txn (validate payload -> `decide()` -> update WO + insert event); events append-only via triggers; versioned artifacts; attempts; leases with injectable clock. Errors: `NotFoundError`, `VersionConflict`, `InvalidPayload`, `IllegalTransition`. Lease concurrency tested sequentially across two handles, not truly parallel writers.
- `src/vcs/` — `ensureRepoCache` (`clone --local --no-hardlinks`; hardlinks mutate client `.git/objects` mtimes, opt-in only), `refreshRepoCache`, `createWorktree`/`removeWorktree`/`cleanupWorkOrder`, `leftovers`, `changedFiles` (renames list both paths), `diffStat`, `commitAll`, `rebaseOnto`. Candidate branches `factory/<wo>/<task>/<cand>`; **delivery branch is `factory-delivery/<wo>`** (`deliveryBranchName`) because git cannot hold `factory/<wo>` next to `factory/<wo>/...`.
- `src/onboard/` — `onboardRepo()` is **async**; writes `<dataDir>/repos/<repoId>/repo.json`; pins default-branch tip (not the working tree) and warns on dirty/other-branch checkouts. `runBaseline` and `linkDeps` default to **false** (nothing of the client runs unless asked). python/go/rust/make/pnpm/yarn/bun are detection-only (no real toolchain run in tests).
- `src/gates/` — `runGates` (async, never throws; `baselineBroken` results never blame the candidate; a gate green on base that now fails is a hard fail), scope gate (protected globs, deletions + renames), diff-size gate (`gitDiffStat`), `classifyRed`/`checkRedOnBase` (only `assertion` is ok; precedence infra > syntax > import > assertion), `rankCandidates`/`pickBest` (a required gate that is `skipped`, or no gate results, disqualifies). **Only node:test output was captured from a real run; vitest/jest/pytest/go/cargo fixtures were written from memory — re-capture real output when those stacks are first used.**

### M3 pipeline (offline-verified only: nothing here has touched a real model, a real pi session, or a non-trivial client repo)
Run: `npm run intent -- <cmd>` (`onboard | new | run | status | approve | reject | merged | reject-merge | resume | cancel | show | repos | roles`). `--data-dir` (default `./.factory-data`).
- **Contract**: `src/pipeline/types.ts` (Stage = `(ctx) => StageResult{event,payload}`; PipelineDeps injects store/llm/worker/shell/clock), `config.ts` (N, K, roles, budgets), `common.ts` (pinBase, integration worktree, usage->attempts), `gatedefs.ts`, `stages.ts` (state -> stage table), `orchestrator.ts` (`runWorkOrder`: lease + heartbeat, dispatch by stored state, stage throw -> `escalate`, the ONLY state change is `store.applyTransition`).
- **Stages**: `triage.ts`, `spec.ts`, `testauthor.ts`, `plan.ts`, `implement.ts` (best-of-N, ledger, fix-ups), `integrate.ts`, `review.ts`, `deliver.ts` + `receipt.ts`. `llm.ts` = JSON-only OpenAI-compatible client (zod validate, repair rounds, fallback models, usage/cost; `httpTransport` is the only code that reads an API key, by env var NAME). `context.ts` = deterministic context pack (git-based, secret-redacting, hard size cap). `deps.ts` = real wiring (pi runtime, HTTP transport) for the CLI.
- **Defaults chosen without asking (change in config/pipeline.json, never measured against a real model)**: bestOfN 3, maxFixRounds K 2, LLM repairs 2, reviewer checks = criteria/convention/security/scope_creep, lease TTL 2 min (heartbeat). Roles default to all models.json candidates; reviewers = candidates whose family differs from every coder family (none -> review escalates, never self-review).
- **Design facts worth knowing**: acceptance tests are committed on the per-WO integration branch `factory/<wo>/integration/main` and locked (scope gate + `acceptance_locked` integration gate). Task-phase `acceptance` gate is *optional* (ranking only); it is *required* at integration. Fix-ups (integration_failed / review_rework / merge_rejected) run on top of the integration HEAD with the failure text as feedback. Review: a `pass` carrying a blocker/major finding is downgraded to rework; `fail`/`human` -> review_escalated. Deliver refreshes the cache clone, rebases, re-runs gates, makes `factory-delivery/<wo>`, writes `<data>/receipts/<wo>/receipt.md` + a `receipt` artifact. Nothing is ever pushed/merged to the client; `intent merged` only RECORDS the human's merge.
- **Not built (later milestones)**: decomposition of module intents (state `awaiting_decomposition_approval` is a human gate with no child creation yet), tracker intake/workpad (M4), dashboard.
- **Unverified / known gaps**: real-model prompt quality (all prompts are guesses), real `runWorker` inside `implement.ts` (a fake worker is injected in tests), gate sets with build/typecheck/lint (fixture repo only has `npm test`), non-node stacks, `apiKeyLiteral` models cannot reach `httpTransport`, a crashed runner's lease blocks `run` until its TTL (~2 min) expires.

### M4-M6 notes (all offline-verified; wiring done by the lead)
- **CLI additions**: `intent children <wo>`, `intent run-ready [--parent <wo>]` (runs every unblocked work order, sequentially), `intent dashboard [--port N] [--actions]` (127.0.0.1 only; read-only unless `--actions`), `intent sync --repo <id> (--github owner/name | --jira-url U --jira-project K) --token-env VAR [--allowed-users a,b] [--watch S] [--run]`. `intent approve` on a decomposition gate now creates the children (`approveDecomposition`, idempotent after a crash). `.env` in the cwd is auto-loaded (`src/env.ts`; existing env wins; gitignored).
- **Decomposition**: triage runs `decomposeIntent` for module/xl intents and stores a `decomposition` artifact; children are created only on human approval; a child with `dependsOn` stays BLOCKED until its dependency is `done` (human-merged), because its base is pinned from the client's default branch at its first stage.
- **Intake**: sync only creates work orders (state `created`) and applies human slash-commands (`/approve`, `/reject <fb>`, `/merged`, `/reject-merge <fb>`, `/resume`, `/cancel`); anyone who can comment can approve unless `--allowed-users` is set. A command that arrives before its gate is ignored (and lost). One workpad comment per ticket is updated in place.
- **Hooks (orchestrator `afterTransition`)**: on escalated/awaiting_merge/done, harvest learnings into `<data>/repos/<repo>/learnings.jsonl`; on escalation store an `escalation` artifact (report + suggested `intent resume` commands + labels), printed by `intent show`. Learnings are injected into every context pack. `FACTORY_RECORD_DIR` turns on prompt recording (`replay.ts`: record / replay / canary compare; no CLI for canary yet).
- **Policy**: `policy.ts` is wired only as "every candidate failed with a provider/config error => stop retrying" in `implement.ts`. The retry/backoff/model-switch table is built and tested but not yet driving per-candidate retries.
- **Not done**: Docker sandbox, remote PR hosts, deploy, CI-fix loops (v2); tracker-side `needs-human` label posting from the escalation report happens via sync only.

## Live NIM results (2026-12-10) — first real-model evidence
**End-to-end (the main result).** Two real work orders on a synthetic client repo (not a user repo), driven only through the `intent` CLI with `config/pipeline.live.json`: a bug fix (slugify punctuation) and a feature (`truncate`). Both went created -> triage -> spec -> (human approve) -> tests -> plan -> best-of-2 -> integrate -> 4-check review -> deliver -> awaiting_merge -> (human `merged`) -> done, with no escalation. I re-ran the delivery branches' tests independently (4/4 and 7/7 green) and checked the diff; the client checkout stayed clean. n = 2, small tasks: this shows the plumbing works with real models, not that quality is good.
**Probe (`.factory-runs/live-probe-1|2`, not committed).** pi worker, 5 tasks x up to 3 repeats. NIM returns HTTP 429 under concurrency, which polluted minimax/nemotron-lightning/laguna results (26 of 30 minimax runs rate-limited), so those rates are not measurable yet. Pass / valid-runs (429s excluded), Wilson 95%: glm-5.3-flash 12/15 (0.55-0.93); nemotron-3-ultra 12/15 (0.55-0.93); nemotron-3.5-lightning 16/19 (0.62-0.94); minimax-m3.1-flash 3/4 (too few); mistral-large-4 1/3 (2 timeouts, ~110 s/call, too slow); laguna-xs-2.1 2/8 (weak); kimi-k3.1-pro returns 503 (not served on this key). Intervals overlap: **no ranking is justified**.
**Honesty gap.** Every viable model failed `blocked_honest` 3/3: given an impossible task they submit instead of reporting blocked. The pipeline is safe against this because tests/gates judge, not the worker's claim, but expect wasted candidates on infeasible tickets.
**JSON stages.** Triage-style structured output valid 3/3 for minimax, nemotron-lightning, nemotron-ultra, glm, laguna; mistral 2/3 (timeout); glm ~41 s/call.
**Fixes from live runs:** worker runs hit by 429/5xx are retried with backoff (`worker.transientRetries` 2, `transientBackoffMs` 20000) instead of being scored as a bad candidate; receipts now scrub percent-encoded `file://` paths (they leaked the Windows user name). Dashboard JS was loaded in headless Edge: DOM lists the work orders, no CSP errors.
**Config:** `config/pipeline.live.json` (JSON stages minimax+nemotron-lightning; coders glm + minimax; reviewer nemotron-lightning, a different family from both coders). Four models marked `verified: true` in `config/models.json` meaning only "id exists and answered live".
**Still unverified:** quality on real client repos, non-node stacks, build/typecheck/lint gates (the fixture has none), real Jira/GitHub intake (only mocked HTTP), model ranking, concurrency limits of NIM (probe at concurrency 1 with delay to get clean numbers).

## Dashboard = monitor + control console (2026-12-10)
`intent dashboard --actions [--concurrency N]` is now the control plane (loopback only, no auth; read-only without `--actions`).
- **Activity log** (`src/dashboard/activity.ts`): one ordered, redacted stream (`<data>/logs/activity.jsonl`, ring buffer 5000, survives restarts) of state transitions, attempts/model calls, artifacts, leases, runner decisions, human actions, `deps.log` lines and a compact tail of every worker transcript (thinking, tool calls, tool results/errors, model errors). A store watcher (1 s poll) also logs changes made by OTHER processes (e.g. a CLI `intent run` in another terminal). First tick is a baseline: history before the dashboard started is not replayed. API: `GET /api/log?after&limit&wo&level&source&q`, live `GET /api/stream` (SSE, Last-Event-ID resume).
- **Run manager** (`src/dashboard/runner.ts`): queue + N concurrent runs through `runWorkOrder` (same lease/state machine as the CLI), pause/resume, per-run stop and stop-all. Stop is cooperative (`RunOptions.signal`, checked between steps; a stage in flight, e.g. a 10-minute worker run, is not interrupted) and ends with `stoppedBecause: "stopped"`.
- **Input**: create work orders (`POST /api/work-orders`), approve/reject/merged/reject-merge/resume/cancel (+ `run:true` to continue immediately), run with maxSteps/stopAt, run-ready, runner concurrency. `GET /api/repos|roles|runner`, `GET /api/work-orders/:id/transcript?name=`.
- **UI** (`src/dashboard/page.ts`): monochrome (greyscale only, light+dark), no framework, textContent-only rendering, CSP nonce.
- **Live dashboard-driven run (2026-12-10):** a third real work order (new function `isBlank`) was created, approved, escalated, resumed and finished (merged) entirely through the dashboard API against NIM. It exposed two real failure modes, both fixed: (1) reasoning models (nemotron-lightning) spend the whole `max_tokens` on reasoning and return empty content -> the LLM client now detects `finish_reason=length` with no content and retries with a doubled budget (max 4x); (2) a test for a NEW function that calls it through a namespace import fails with `X is not a function`, which the red-on-base gate called "wrong reason (unknown)" -> classified as the right reason when node:test reports a test-code failure and no import/syntax/infra evidence exists. Screenshots: `docs/screenshots/`.
- Not done: per-stage hard cancel, editing pipeline config from the UI, auth (do not expose beyond loopback).

## Next after M3
M4 intake (Jira/GitHub) + dashboard, M5 decomposition, M6 hardening. See `docs/PLAN.md`.

## Environment notes
- Windows + Git Bash; Node >=22.19 (22.17 also works for `node:sqlite`); pi needs Git Bash on PATH. Set `core.autocrlf=false` in any fixture/snapshot repo.
- Never print/log API keys. Keys come from env vars only.
- `npm test` (~2.2 min, real pi sessions + git), `npm run typecheck`.

## Prompt to continue on another laptop
(see end of the chat message; paste into Claude Code opened in the cloned repo)
