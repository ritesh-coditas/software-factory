# Observation log, run 5: PharmaFlow "All bills" intent after the factory overhaul (Phases 1-3)
Run date: 2026-12-11. Repo id `pharmaflow`, freshly onboarded in the NEW default data dir `C:\factory-data` (runs 3-4 live in `.factory-data`),
setup `npm install --no-save --ignore-scripts && npm run db:generate`, base `4e151dd0`.
Factory = `d384957` + uncommitted overhaul (see `docs/HANDOFF-overhaul.md`):
- Phase 1: golden env per base commit, delta gates, ranking fix, head+tail gate output, prompt recording.
- Phase 2: worker definition of done (ACs + locked test text + command + map), retry memory with oscillation note, code-only context, fresh-token budgets.
- Phase 3: generic author mode; repo brief; spec and acceptance tests written by pi sessions (`authoring.spec/tests = agent`) with in-session checks;
  ENOENT-red guard; preservation-criterion guard; plan gets test contents plus a task-order guard; eslint diagnostics after each edit; outline tool.
Models: every role MiniMax M3.1 Flash on NIM, reviewer bedrock gpt-oss-120b (unchanged from runs 3-4). Same verbatim intent. Same observer
rules and gate policy (review like a human, feedback only from spec + intent, no ground-truth hints).

Ground truth (unchanged): DashboardLists.tsx:218 -> `/billing/history`; BillList exists; REPORT_TABS in rep-ui.tsx:19-40; routes shell-routes.ts / router.tsx.

## Onboarding
- `intent onboard` detected `lintFix` and the new `lintFile` (`npx eslint {files}`). Baseline was not run (as before).
- `intent brief pharmaflow`: a read-only minimax session read the whole CLAUDE.md in slices (incl. lines 235-275, beyond the old 40-line head),
  package.json scripts, vitest/playwright/eslint config, and `ls` of src/main, src/renderer, src/shared. First submit was rejected in-session:
  it cited `prisma/perf.db`, which is not committed. NIM returned many 429s (each retried in-session; turns not charged).
- **Brief attempt 1 failed (factory defect, fixed):** the model fixed the real problems (`prisma/perf.db`, `release/win-unpacked`) but the check
  also flagged the import alias `@shared/money` as a missing path; the model kept resubmitting until the 40-turn cap. Fix: `briefProblems`
  skips `@`/`~`/`#` aliases and only claims "does not exist" inside committed top-level directories (build outputs are real but untracked).
  Lesson: an in-session check that rejects something the model cannot fix burns the whole session, so checks must only reject true errors.

- **Brief attempt 2 accepted** (about 100 lines). Grounded: names `routes.ts` / `shell-routes.ts` / `router.tsx` as route and menu wiring, the
  feature dirs (`features/billing`, `features/reports`, `features/dashboard`), the aliases `@main/@renderer/@shared`, the lint rules (import
  sort, `import type`, strictTypeChecked), and the test tiers: unit = node env with no DOM (exemplars `tests/unit/ui/toast-store.test.ts`,
  `tests/unit/renderer/format.test.ts`), integration = real SQLite through `withTestDb`, e2e = packaged exe (skipped when absent). Four items
  are honestly listed as unconfirmed. Nothing intent-specific, so it cannot leak the answer. Approved unchanged by the observer.

## Timeline
- WO `wo_593322119601` created with the same title as runs 3-4 and the verbatim intent; `intent run` started.
- Golden env built in 28 s (typescript 5.9.3, eslint 10.11.0, vitest 5.0.1: the CLIENT's versions, not the factory's tsc 7). Warning logged:
  `C:\node_modules` (junction to clarix-site) is an ancestor; declared tools resolved inside the env.
- Triage: bug/m.
- **Spec (agent session, ~11 min, 61 tool calls: 66 read / 38 grep / 8 find / 6 ls, accepted on first submit).** Best spec of all runs:
  - finds the button at `DashboardLists.tsx:218` -> `/billing/history` (runs 3-4: wrong component / fabricated findings);
  - finds the existing list `BillList.tsx` + `useSaleList`, and the whole wiring: `shell-routes.ts` kind + SHELL_ROUTES, `router.tsx` SCREENS,
    `routes.ts` EXTRA_SHELL_ROUTES and the route-completeness test `navigation.test.ts`, plus Reports `QUESTION_CARDS` in `overview-format.ts`;
  - 5 ACs: link target, shell route + screen kind, extra route, list screen, overview card. New file `AllBillsScreen.tsx` (+ a css file).
  - Flaw: `problem` says the "does not exist -> create" branch applies, contradicting its own finding that a full list exists under Billing; the
    criteria nevertheless implement the "exists" branch (new Reports section reusing the existing list), which matches the intent.
  - Risk: AC-4 (a rendered list) in a node-only unit tier: tests the test author's pure-seam handling.
  - Gate: **approved** by the observer (outcome matches the intent; inconsistency logged, not worth a rework round).
- **Base gates now PASS on base** (build, typecheck, lint at 4e151dd0). In runs 1-4 they were red (factory tsc 7 leaking into the client):
  the golden env alone removes the "every candidate disqualified by pre-existing errors" failure.
- **Test author (agent) sessions 1 and 2: 40 turns each, 0 writes** (`budget_turns`, "no accepted submit"). Each session also absorbed 23-30
  NIM 429s (not counted as turns). Transcript evidence:
  - the model reads with `bash` (`cat -n`, `sed -n`) instead of `read`, re-reading the same files (`shell-routes.ts`, `routes.ts`, `router.tsx`,
    `DashboardLists.tsx`, `BillList.tsx`) in both sessions, although the spec's findings already cite those lines;
  - one bash call was repeated three times and blocked by the repeat guard;
  - **factory defect R5-1:** the read-only submit deadline (`submitDeadlines`) also applied to this WRITE-capable author session.
    At turn ~37 `factory-submit-now` switched it to "only submit_result is allowed", which blocks `write` too, so it could never write its
    tests in the final turns. A writing session also got NO "stop reading, start writing" nudge (author mode was excluded from the code worker's
    explore nudge).
  - **factory gap R5-2:** the test author gets the spec findings as text but no code excerpts, so it re-reads (and re-greps) everything the
    spec session already read.
- **Run stopped (user chose "Stop, fix, resume") after session 2.** Fixes (with regression tests; related suites green):
  - R5-1: a writing author session never enters the submit-only phase; it gets a "you have written nothing, write now" nudge at 30% of its
    turns (`AUTHOR_WRITE_NUDGE_TEXT`) and a writer-specific warning near the cap (`writerWarnText`). `test/worker.author.test.ts`.
  - R5-2: `evidenceExcerpts`: the test author's task now includes the code at every file:line the spec cites (+-8 lines, merged per file,
    <=14k chars). The prompt also says to read with read/grep/outline, not bash cat/sed, and not to re-read shown code.
  - Resumed with `intent run` (testAuthorRetries = 2 of 3).
- **Resumed session (attempt 3): 15 turns, then timeout.** It read far less (excerpts worked), then searched for `react-dom/server`,
  `@testing-library`, `jsdom` (none installed) and turned to pure deliberation: two turns of 8192 output tokens with 35k chars of thinking
  and NO tool call (`stopReason: length`), ~3.5 min each, until the 20-min timeout. Attempt 4: 17 turns, ended without submit. WO **escalated**
  ("acceptance tests invalid after 4 attempts").
- **Root cause R5-3:** AC-1 (link target inside `DashboardLists.tsx` JSX) and AC-4 ("the screen lists every bill") need a rendered UI, but
  PharmaFlow's unit tier is plain node with no DOM library (stated in the approved brief). The spec check did not know that; the test author had
  no way to say "untestable"; and nothing stopped thinking-only turns (R5-4).
- **Fixes (user: "fix this 3"), all with tests; affected suites green except the known pre-existing failure:**
  1. `testtiers.ts`: `hasDomTesting` (jsdom / happy-dom / @testing-library / ... in package.json). The spec agent is told whether UI can be
     rendered, and its in-session check rejects criteria with render words (shows / lists... / renders / clicks ...) when it cannot:
     "restate as an exported constant, a route / menu / table entry or a pure function's result".
  2. Test author: `submit_result` takes `files: [] + untestable: [{ac, why, suggestion}]`; new event `tests_untestable` goes back to
     `spec_drafting` (counts as a spec revision) and its reasons are the spec's rework feedback (`reworkFeedback`). The prompt states whether UI
     can be rendered. Exemplars prefer tests that import the files under change (would pin `navigation.test.ts`, which tests routes as data).
  3. Guard: a turn cut off at the output cap with no tool call gets "Stop deliberating, make ONE small move"; two in a row stop the session as
     `thinking_loop` (status stalled). Mock server can now return truncated turns.
- Resumed with `intent resume --to spec_drafting` (counters reset by the machine), no note: the new spec check alone must produce testable criteria.
- **Model switch (user decision, 2026-12-12): NIM minimax-m3.1-flash -> AWS Bedrock `zai.glm-5`** for every role except the reviewer, because
  NIM returned too many 429s (23-30 per test-author session). Live probe first: `bugfix_paginate` pass, 8 turns, submitted. New config
  `config/pipeline.glm5.json` (same settings, authoring = agent). The minimax run that had just restarted spec drafting was stopped and run 5
  continued from `spec_drafting` on GLM-5. From here on, results are GLM-5's, not minimax's.
- Stale lease (R5-5, minor): the stopped minimax runner left its 120 s lease, so the first two GLM-5 restarts stopped with `lease_held`.
- Full suite after the three fixes: 1445 pass, only the 5 pre-existing failures.
- **Spec v2 (GLM-5, agent).** 3 ACs, none needing a render (the new check held). Found the button (`DashboardLists.tsx:218`), `BillList`
  (reuse branch) and the Reports overview cards. But:
  - false finding: "/billing/history is not registered" (it grepped only routes.ts), contradicting the intent (the button opens Billing today);
  - wiring incomplete: AC-2 puts a route "pointing to BillList" in routes.ts; `shell-routes.ts` (named in the approved brief) missing;
  - ignores the requested name: invents `/reports/billing-history` instead of the "All bills" section.
  Weaker than minimax's v1 (which had the full wiring). Gate: **rejected** with feedback from intent + brief + spec only: (1) finding 2
  contradicts the request; recheck where routes are registered (brief names routes.ts / shell-routes.ts / router.tsx); (2) a new Reports
  section called "All bills", with every registration file in affectedAreas; (3) every criterion checkable by a node test without rendering
  (for the dashboard link, which exported value a test reads).
- **Spec v3 (GLM-5 rework): approved.** All three review points fixed: `/billing/history` correctly found at `shell-routes.ts:67`; reuse
  branch; new Reports section "All bills" at `/reports/bills` (screen `reportsBills` -> BillList); wiring through shell-routes SHELL_ROUTES,
  router SCREENS, overview-format QUESTION_CARDS and the dashboard link. Gaps: `routes.ts` EXTRA_SHELL_ROUTES not mentioned (minimax v1 had it);
  AC-3 (`SCREENS` is not exported) and AC-4 (a JSX prop) are borderline for a node test, a live test of the new `untestable` exit.
- **Test author on GLM-5.** Session 5: fast (41 turns in ~3.5 min, no 429s, no thinking loops), wrote a file within 2 min, and
  diagnostics-on-edit fed it exact eslint errors after each write. It lost turns on a wrong relative import (`../src` vs `../../src`) and ran
  out of turns right after its last lint fix, before submitting. **Session 6: accepted** (~4 min): `tests/unit/renderer/all-bills-route.test.ts`,
  pure data tests (QUESTION_CARDS, SHELL_ROUTES), red for the right reason (assertion), static gates clean. FIRST accepted tests on PharmaFlow.
  - **Gap R5-6 (test fidelity):** AC-4 ("dashboard link -> /reports/bills") is tested only by "the /reports/bills route exists" (a
    duplicate of AC-2); it never looks at `DashboardLists.tsx`, so a coder could pass without fixing the button. AC-3 is a proxy too
    (SCREENS is not exported). The harness checks that each FILE touches a spec target, not that each AC's test touches the file its criterion
    names. Fix idea: a per-AC target check (the test named AC-n must import or read the file named in AC-n's given/then), or let the author
    declare those ACs untestable.
- Exploring (attempt 1): 4 mapped files. Planning: 3 tasks (T1 shell-routes + router, T2 overview card, T3 dashboard link), validated first try.
  `routes.ts` EXTRA_SHELL_ROUTES still absent from the plan.
- **Implementing T1 (GLM-5, 2 min):** edited the ShellScreen union + SHELL_ROUTES + SCREENS, ran the acceptance test (AC-2/3/4 green, AC-1
  red = T2's), typecheck clean, `npm run lint` timed out at 60 s in its bash, then submitted. First implementing candidate with a real diff
  and a clean typecheck in any PharmaFlow run.
- **Implementing: all 3 tasks completed** (T1, T2, T3 each selected on their first candidate, GLM-5). `implementation_completed` at 19:23Z.
- **Defect R5-7 (mine, fixed): "lease lost" right after implementing.** The orchestrator renews the work-order lease from a `setInterval`,
  but diagnostics-on-edit ran PharmaFlow's type-aware eslint with `spawnSync` (up to ~60 s per edit), blocking the event loop; consecutive
  edits exceeded the 120 s lease and the runner stopped itself at `integrating`. Fix: `editDiagnostics` is async (spawn + promise), with a
  test that the event loop keeps ticking during the check. Remaining risk: other synchronous long steps (e.g. a golden-env install with
  execSync) could starve the heartbeat the same way.
- Resumed with `intent run` from `integrating`.
- **Integration: test gate failed, then ESCALATED (R5-8).** The merged change is correct and minimal (15 lines over 4 files: ShellScreen
  union + SHELL_ROUTES `/reports/bills` "All bills", SCREENS `reportsBills: BillList`, a QUESTION_CARDS entry, and the dashboard link
  `/billing/history` -> `/reports/bills`; T3 did fix the button despite the weak AC-4 test). The failure: the EXISTING test
  `tests/unit/renderer/report-screens-format.test.ts:310` pins the exact list of card ids; adding a card breaks it. Fix-up F19 knew this
  (round 0 edited the test -> "out of scope"; round 1 reported blocked "needs to expect 7 cards") but its whitelist held only source files.
  The factory had no path for "the spec deliberately changes behaviour an existing test pins".
  **Fix (factory):** `pinnedTestFiles` takes test paths from the failed integration gate output (existing, not locked acceptance tests) and
  adds them to the fix-up's whitelist, with `pinnedTestRule` in its goal (only the expectations the spec changes; no deleting, skipping or
  weakening other assertions). Tests added. Open risk: weakening is guarded only by the prompt and the reviewer; a deterministic check
  (no drop in assertion count in edited existing tests) is the follow-up.
- Resumed `--to implementing`.
- **Fix-up F19 (after the R5-8 fix): accepted on its first candidate.** Diff: exactly the expected update to the pinned test, adding
  `'all-bills'` to the expected card ids (and "six" -> "seven" in the test name); no assertion removed or weakened. **Integration PASSED**
  at 19:36Z (all gates green). **First PharmaFlow WO ever to reach `reviewing`.** Reviewer: bedrock openai.gpt-oss-120b-1:0.
- **Review (gpt-oss-120b): criteria PASS, convention PASS, security PASS, scope_creep REWORK** "test file modified outside the allowed
  files list" (the F19 pinned-test edit). R5-9: the reviewer only knew the plan's whitelists. Fix: the ledger records `pinnedTests` for a
  fix-up, and the scope_creep check is told those edits are allowed (and to flag only deletion or weakening of unrelated assertions).
  Ledger backfilled for F19 with exactly what the new code records (factory data, not the client repo).
- **R5-10: lease lost again** after review. Integration gates (full eslint/vitest via spawnSync) block the heartbeat past the 120 s TTL,
  and the store (by design, tested) refuses renewal of an expired lease. Fix: `keepLease` re-acquires when renewal fails, which succeeds
  only if no other runner took the lease; stale state is still caught by the version check on apply. Tests added.
- Plan: let the review-rework fix-up run (it cannot touch the test file, so it should end with no change and escalate), then resume
  `--to reviewing` so the review reruns with the new scope information.
- Review fix-up F24 escalated with no change, as expected. Resumed `--to reviewing`. **Re-review:** the pinned-test finding is gone (the R5-9
  fix worked), but scope_creep now flagged the locked acceptance test `all-bills-route.test.ts` ("new test file not in allowed files"),
  which the first review did not. **R5-11:** the scope check was never told the locked tests are allowed, and an LLM-only judgement
  flip-flops; a rework no task can act on loops (fix-up with no change -> escalate). Fix: the prompt lists the locked tests as allowed, and
  the deterministic `dropAllowedScopeFindings` removes scope findings on locked or pinned test files (rework becomes pass when nothing is
  left). Tests added. Stopped the run, then let the stale fix-up escalate and resumed at review once more.
- F27 (stale review rework) escalated with no change, as expected; resumed `--to reviewing`. **Review v3: PASS on all four checks**
  (criteria, convention, security, scope_creep; the R5-11 filter took effect). **Delivered** at 19:51Z -> `awaiting_merge`.
  Receipt gates: build, typecheck, lint, test, acceptance all PASS. Branch `factory-delivery/wo_593322119601` (head f7afbe4) lives in the
  factory cache clone `C:/factory-data/cache/pharmaflow`; the client checkout is untouched (HEAD 4e151dd, clean). Receipt:
  `C:/factory-data/receipts/wo_593322119601/receipt.md`. Totals: 35 attempts, 4.48M tokens in / 0.21M out (incl. the minimax part).
  **FIRST PharmaFlow work order ever delivered.** Waiting on the human merge decision.
- **Merge gate: the user accepted the delivery as is** ("looks good, use it"), knowingly without the `routes.ts` EXTRA_SHELL_ROUTES entry
  (breadcrumb / active Reports tab for `/reports/bills` likely missing; no test covers that list). The delivery branch was fetched into the
  PharmaFlow checkout as the local branch `factory/all-bills` (5 commits, 6 files, +83/-2). main, the working tree and the remote are untouched.
  The WO stays `awaiting_merge` until the branch actually lands (`intent merged`).
- User checked the app on `factory/all-bills` (dev build, separate demo DB `C:/pf-check` seeded with 100 bills, dev license) and asked to
  push to main. Squash-merged as one commit `57bc01d` (tree identical to the tested f7afbe4) and pushed to GitHub `main`
  (4e151dd..57bc01d). `intent merged --sha 57bc01d`. **Run 5 COMPLETE: the first PharmaFlow work order merged.**
