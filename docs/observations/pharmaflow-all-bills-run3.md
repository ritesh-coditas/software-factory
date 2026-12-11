# Observation log, run 3: PharmaFlow "All bills" routing intent (MiniMax M3.1 Flash on NVIDIA NIM)
Run date: 2026-12-11. WO `wo_bd3714e12cc9`, repo id `pharmaflow-run3`, source `C:\Users\Ritesh Sonawane\Downloads\pharmaflow`, base `4e151dd0`.
Factory at `d384957` (includes the run-2 fixes: guard submit_result, ESLint feedback lines, exploring stage, env setup).
Observer drives the CLI only. No edits to factory source, the client repo or worktrees. Human-gate actions are logged as "Human action".

## Setup
- Pipeline: `FACTORY_PIPELINE=config/pipeline.minimax.json`. Every role (triage, spec, testAuthor, planner, coder, scout, explorer) is
  `nim/minimaxai/minimax-m3.1-flash`. Reviewer is `bedrock/openai.gpt-oss-120b-1:0`, because review.ts refuses a reviewer of the coder's family. `AWS_REGION=ap-south-1` set in the shell for it.
- `intent roles`: all usable. One warning: "unverified model ids in use (never probed live): bedrock/openai.gpt-oss-120b-1:0".
- Onboard (no overrides), 4 s: node/vitest; setup `npm ci && npm run db:generate`; test `npm run test:unit`. Both run-2 detections fired correctly
  (prisma codegen added; `test` chains Playwright e2e, so `test:unit` used). Baseline not run (default). Disk: 22 GB free on C:.
- Intent passed verbatim (`intent new --intent-file`).

## Ground truth (observer, read-only, NOT given to the factory)
- `src/renderer/features/dashboard/DashboardLists.tsx:218` (`RecentBillsCard`): `link={{ to: '/billing/history', label: 'All bills' }}`.
- `/billing/history` -> screen `billList` ("Bill history", `features/billing/BillList.tsx`) in `src/renderer/shell-routes.ts:67`, `router.tsx:114`. An all-bills screen EXISTS.
- Reports tabs: `REPORT_TABS` in `features/reports/rep-ui.tsx:19-40` (8 tabs, no bills tab). Reports routes `shell-routes.ts:109-116`, screens `router.tsx:125-132`.
- Correct branch per intent: exists -> add a new "All bills" section inside Reports (tab + route + screen reusing the existing bill list / `useSaleList`) and point the Dashboard button at it.

## Timeline
- 13:09:36 WO created. 13:09:43 run started.
- 13:09:45 [triage] 2 s, 629 in / 37 out: kind=bug size=m route=single. Rationale: "Fix the All bills button routing and add or connect the corresponding
  all-bills view within Reports." Reasonable; same classification GLM-5 gave in runs 1-2.
- 13:09:50 [env setup] `npm ci && npm run db:generate` in the integration worktree FAILED (exit 1) after ~5 s.
  Real cause (npm debug log, line 60-63): "`npm ci` can only install packages when your package.json and package-lock.json are in sync ...
  Missing: @emnapi/core@1.11.3 from lock file, Missing: @emnapi/runtime@1.11.3". The CLIENT lockfile at 4e151dd is out of sync (it lists
  `@emnapi/core` as a dependency of a package but has no `node_modules/@emnapi/core` entry). Not a factory bug, but:
  - R3-1 FACTORY GAP: the factory printed only the TAIL of npm's output (the `npm ci` usage text), which drops the one line that says why.
    The operator had to open the npm debug log. Setup failures should keep the `npm error` lines that precede the usage block (or the head + tail).
  - R3-2 FACTORY GAP: onboarding cannot see this (it runs nothing by default). A cheap preflight (`npm ci --dry-run`, or checking lock/manifest sync)
    at onboard would have surfaced it before a WO was created.
- 13:09:50-13:10:09 [spec v1] scout "unavailable ... drafting without findings" -> spec drafted anyway (19 s, 7,978 in / 953 out) and sent to the human gate.
  RUN-2 N1 REPEATS: environment failure silently degrades to an ungrounded spec instead of escalating.
  Spec v1 quality:
  - All 4 findings are `verified: true`, yet 3 of them say the fact "must be located", "cannot be confirmed", "does not include the source". Evidence is
    design docs (`docs/tablet-revamp/screens/02-dashboard.md`, `10-reports.md`) or bare file paths with no line. RUN-2 N3 REPEATS (verified flag unchecked).
  - The central question of the intent (does an all-bills view exist?) is answered "cannot be confirmed ... must be treated as not yet verified", and
    `openQuestions` is EMPTY. The spec should have raised it as an open question (which would escalate) rather than hide it in a finding.
  - Correct guesses without evidence: the button lives in `features/dashboard` (DashboardLists.tsx named), Reports in `features/reports`, data via `sale.ipc.ts`.
    `newFiles` is empty although AC-2/AC-3 require a new section (a route + screen at least).
  - ACs are observable behaviour (good, better than GLM-5 v1 in run 2). AC-4 ("navigate away and return, the section stays selected") is not asked by the intent.
  - It does not pick a branch: "if it does [exist] ... if it does not ...". The two branches end in the same deliverable (a Reports "All bills" section and
    the button pointing to it), so this is tolerable, but the existing `BillList`/`/billing/history` is never mentioned.
- Operator action (user-approved env repair, no code change): re-onboarded `pharmaflow-run3` with `--setup-cmd "npm install --no-save && npm run db:generate"`
  (onboard printed the override as a warning). A failed setup removes the worktree (`common.ts:57`), so the next stage re-installs.
- Human action 1: `reject` spec v1. Feedback written only from the spec + intent (no ground-truth hints): locate the button and quote its target (file:line); check
  route table/screens to decide whether an all-bills screen exists and state the branch; name every touched file incl. route registration and Reports
  navigation, plus new files; mark verified only when the evidence line shows the claim, else open question.
- Read-only dashboard started on http://127.0.0.1:4173 (no `--actions`, so it cannot drive runs; only one dashboard this time, see run-2 N16/N24).
- 13:12:16-13:14:03 [spec v2] env setup failed AGAIN, differently: `npm install --no-save` re-ran better-sqlite3's default `node-gyp rebuild`, which needs
  Visual Studio C++ (not installed) -> "Could not find any Visual Studio installation". Again "drafting without findings".
  - Why `npm ci` worked in run 2 but `npm install` does not: the lockfile entry `node_modules/better-sqlite3` (13.0.3) has no `hasInstallScript`, so `npm ci`
    skips the build and the package's bundled `prebuilds/` binaries are used; `npm install` reads the package manifest, sees `binding.gyp` and runs the
    implicit gyp build. My recommended setup command was wrong (operator error, disclosed). Lesson for onboarding: a setup override is not validated either.
  - R3-3 FACTORY GAP (repeat of R3-1): the setup error tail shown was `gyp ERR! ... not ok`; the cause ("Could not find any Visual Studio installation")
    sat 40 lines higher, visible only in npm's debug log.
  - R3-4 FACTORY GAP: a 2nd consecutive setup failure still drafts silently; nothing counts or escalates repeated environment failures.
  Spec v2 = spec v1 VERBATIM (same JSON, same 953 output tokens; 9,112 in). The rejection feedback WAS in the prompt (`spec.ts:176-182`: previous draft JSON +
  "address every point"). MiniMax copied the previous draft instead of addressing any point.
  - R3-5 FACTORY GAP: no "redraft == previous draft" check. An unchanged redraft is a clear signal (the model cannot comply with the inputs it has) and
    should escalate or force a re-scout, not burn a spec revision and go back to the human.
  - R3-6 ROOT CAUSE of run-2 N3: `validateSpecPaths` (`spec.ts:121-123`) sets `verified = evidence.length > 0`, i.e. "an evidence PATH exists on disk".
    A design doc path, or a source path with no line, makes a finding verified. The flag says nothing about whether the evidence supports the claim.
  - Prompt-layout hypothesis (untested): the previous draft is pasted as complete JSON right before "Return JSON: <schema>", an easy copy target for a
    small model; a diff-style instruction ("list what you changed per feedback point") would make copying visible.
- Operator check (scratch copy of 4e151dd, outside the factory): `npm install --no-save --ignore-scripts && npm run db:generate` -> exit 0 in 27 s; better-sqlite3 loads
  from prebuilds; vitest 5.0.1 runs; lockfile untouched. Re-onboarded `pharmaflow-run3` with that setup command (user-approved env-repair policy).
- Human action 2: `reject` spec v2: "identical to the previous draft, addresses none of the points" + the same 4 points as action 1.
- 13:17-13:21 [scout_spec v1] environment ready in 31 s (setup fix works). Scout (MiniMax): 23 model turns = 16 answered + 7 NIM 429s, 92 tool calls
  (4-8 parallel calls per turn), 130,844 in / 9,779 out, ~270 s, ABORTED at the 16-turn cap, NO submit_result. Attempt recorded `failed`.
  - It found everything: T3 `read DashboardLists.tsx 1-260` (contains line 218), T14 grep "All bills" / "/billing/history" in DashboardLists.tsx, route tables,
    REPORT_TABS-area greps, BillList, useSaleList/sale:list. From T10 on it re-verified the same facts with ever-narrower greps (e.g. `useSaleList` in BillList.tsx
    3 times, `id: 'reports'` twice) instead of submitting.
  - RUN-2 N14 REPEATS (not fixed in d384957): `scout.ts:93` `exploreNudgeAt: 0`, so no "submit now" before the cap.
  - R3-7 NEW ROOT CAUSE, fallback eviction: `filesReadIn(transcript, 10)` (`implement.ts:435-456`) keeps only `read` calls (grep hits are discarded), newest first,
    max 10. The scout made 11 distinct reads; DashboardLists.tsx (read at T3) was the oldest, so it was EVICTED, while `reports.css` and `AppShell.tsx` stayed.
    The one file holding the bug was dropped from the scout report. Its 3 greps that printed line 218 were thrown away too.
  - R3-8: 7 of 23 turns were 429s (NIM rate limit) at concurrency 1. Retries absorbed them, but ~60 s of the 270 s were backoff.
- 13:21:51 [spec v3] (13,288 in / 1,572 out) -> `spec_has_open_questions` -> ESCALATED. MUCH better than v1/v2, using the scout's file list:
  - Correct branch: "an all-bills list screen already exists as BillList (shell screen 'billList'), so the existing-implementation branch applies: expose that
    existing screen as an All bills section under Reports and point the Dashboard button to it". Matches ground truth and the intent.
  - Data path correct: `useSaleList` -> `sale:list`, reuse, no new IPC.
  - Honest open question: where is the button and what is its target, "must be confirmed in DashboardLists.tsx or DashboardScreen.tsx". Right call (not guessed),
    but only needed because of R3-7.
  - Weak: evidence line numbers are imprecise (`shell-routes.ts:36` is a union member line, not the `billList` route at :67; `router.tsx:12` cited for the BillList
    import). Finding 1 still cites design docs and is still `verified: true` (R3-6). affectedAreas names `OverviewScreen.tsx` as the Reports navigation; the real tab
    strip is `REPORT_TABS` in `rep-ui.tsx`, which the scout never read (it grepped for "REPORT|TABS" but in the wrong globs). DashboardLists.tsx missing from affectedAreas.
- Human action 3: `resume --to spec_drafting --note`: the open question is answerable from code (open the files the question names, quote the link line and target,
  keep the draft's direction) + confirm in code where the Reports tab strip is defined (the intent asks for a new Reports section). No file names supplied by the observer.
- 13:27-13:3x [scout_spec v2] new key (resume note), 124,546 in / 7,616 out, AGAIN no submit (16-turn cap, N14). This time DashboardLists.tsx WAS among the last 10
  reads, so it survived the fallback, but with no ranges the drafter got only lines 1-60 of it (run-2 N10); line 218 invisible.
- [spec v4] (13,774 in / 1,677 out) -> awaiting_spec_approval. Best draft so far:
  - Branch correct (existing BillList -> expose under Reports + repoint button). affectedAreas EXACTLY right: DashboardLists.tsx, rep-ui.tsx (REPORT_TABS at :19,
    RepFrame/InvTabNav at :57), shell-routes.ts, router.tsx. Data path right (useSaleList -> sale:list). Out-of-scope list sensible (no duplicate list, no IPC change).
  - R3-9 FABRICATED VERIFIED FACT: Finding 1 "its current target is the Billing tab route /billing", evidence = `DashboardLists.tsx` with NO line, `verified: true`.
    Real target is `/billing/history` (line 218, outside the 1-60 excerpt). The model filled the gap with the intent's wording ("Billing tab") and R3-6 stamped it verified.
    It ignored feedback point (4) of actions 1-2 (verified only if the evidence line shows the claim).
  - R3-10 DESIGN GAP: AC-3 mounts BillList unchanged at /reports/all-bills, but BillList renders its own `PageHeader` (BillList.tsx:228), not `RepFrame`; every Reports screen
    wraps itself in RepFrame (e.g. SalesScreen.tsx:310), which draws the tab strip. So AC-4 ("All bills tab marked selected") cannot hold, and newFiles=[] is wrong
    (a wrapper screen is needed). Run 2 spec v3 had the same gap with GLM-5.
  - Counters before the reject: `specRevisions=0` although 2 rejects happened before the resume: RUN-2 N12 CONFIRMED (resume resets the cap).
- Human action 4: `reject` spec v4: (1) quote the line that sets the link target or make it an open question; (2) AC-2/AC-4 need the RepFrame tab strip on /reports/all-bills
  but AC-3 mounts BillList unchanged; check whether BillList renders inside RepFrame and, if not, say how (e.g. a new Reports screen) and list it in newFiles.
  Prediction (to grade the factory): reject feedback is NOT in the scout cache key (run-2 N11), so scout v2 is reused and the drafter still cannot see line 218.
- [spec v5] (13,818 in / 1,917 out). Prediction CONFIRMED: scout_spec still v2 (reject feedback is not in the scout key, run-2 N11), so no new code was seen.
  - Finding 1 now honest ("the exact line ... was not included in the verified findings excerpt, so the current target is confirmed only by the request") but still
    `verified: true` (R3-6) and NOT turned into an open question although the feedback offered that option. Partial compliance; no more fabrication.
  - R3-10 fixed: new `src/renderer/features/reports/AllBillsScreen.tsx` wraps the existing BillList in RepFrame (title 'All bills'), listed in newFiles. AC-3 rewritten to match.
    Residual design smell: BillList keeps its own PageHeader, so the wrapper will show two headers unless the implementer extracts the list; acceptable for a spec.
  - Route chosen: `/reports/all-bills`.
- Human action 5: `approve` spec v5. Spec phase total: 5 drafts, 2 scouts (both cap-aborted, none submitted), 4 human actions (+1 approve),
  ~368k in / 24k out tokens, ~25 min wall clock including 2 env-setup failures.
- 13:29-13:31 [base gates on 4e151dd] build pass, typecheck pass, LINT PASS (run 2 timed out on lint; this machine/commit finished within 300 s).
- 13:30-13:36 [scout_test_author v1] 112,850 in / 18,861 out, NO submit again (N14). Fallback keyFiles (10 newest reads): Sidebar.tsx, tests/e2e/09-reports-export.spec.ts,
  routes.ts, AppShell.tsx, vitest.config.ts, tests/e2e/20-qa-billing.spec.ts, tests/unit/renderer/navigation.test.ts, BillList.tsx, router.tsx, shell-routes.ts.
  R3-7 AGAIN: the two files the tests must import, DashboardLists.tsx (RecentBillsCard) and rep-ui.tsx (REPORT_TABS / InvTab), are NOT in the report; two e2e specs are.
- 13:36-13:39 [test_author attempts 1-4] each ~15k in / ~0.9k out, 30-40 s apart, all `tests_invalid` (static: typecheck) -> ESCALATED "acceptance tests invalid after 4 attempts".
  - A1: AC-1 reads DashboardLists.tsx as TEXT with node:fs + regex (`line.includes('to=')`; the real line uses `to:`, so this test could NEVER go green: unsatisfiable);
    AC-2 `REPORT_TABS ... ?.path` (InvTab has `to`); AC-3 a `.test.tsx` file that greps AllBillsScreen source. Errors: TS2307 node:fs/node:path, TS7006, TS2339.
  - A2: imports `DASHBOARD_LISTS` from DashboardLists (TS2305). A3: back to node:fs (TS2307). A4: imports `DashboardLists` (TS2305; real export is RecentBillsCard).
  - OSCILLATION (run-2 N21 repeat): feedback carries only the latest errors, so the model alternates between two wrong strategies.
  - QUALITY DECAY: by A4 the AC-1 and AC-3 tests are `expect(X).toBeDefined()`; retries trade assertions for typecheck. The guard checks "red for the right reason" and
    "typechecks", not "asserts the criterion".
  - GOOD: AC-2 (REPORT_TABS label/`to`) and AC-3/AC-4 routing (SHELL_ROUTES path + screen kind) target the right code, and A2-A4 fixed `.path` -> `.to` from feedback.
  - RUN-2 N23 REPEAT: `reports-all-bills-screen.test.tsx` passes the harness but vitest collects only `tests/unit/**/*.test.ts` (vitest.config.ts:21): it would never run.
  - RUN-2 N22 STILL OPEN: test-author scout key = `spec v<n> @ sha` (`testauthor.ts:381`), so a resume note will not re-scout.
  - Prompt says "see the example tests below" (`testauthor.ts:46`); whether any example content was included is to be checked (run-2 R6).
- Human action 6: `resume --to test_authoring --note` (process only: use exports that exist, no node:fs source-reading, match the runner include pattern, assert behaviour). No names given.
  - Checked `testauthor.ts:255-271`: the test-author prompt carries test FILE NAMES, the test command and dirs, spec findings as one-liners, the scout text and the
    context pack. No example test CONTENT (only if the scout happens to include one: here navigation.test.ts lines 1-60), no export list of the files under test,
    no runner config facts (environment `node`, include `tests/unit/**/*.test.ts`, which tsconfig covers tests). RUN-2 R6 STILL OPEN; it fully explains the TS2305/TS2307 cycle.
- 13:40-13:42 [test_author attempts 5-8, after the process note] all `tests_invalid` -> ESCALATED again. The note did NOT help:
  - A5: `DASHBOARD_LISTS` again (TS2305). A6: switched to a `.test.tsx` -> lint "file was not found by the project service" (tsconfig excludes it; N23 class).
  - A7: invents `DASHBOARD_RECENT_BILLS_ALL_BILLS_PATH` (TS2305). A8 (2 s later): COLLAPSE, drops the AC-2/AC-3/AC-4 tests entirely -> harness "AC-2 has no test ...".
  - The scout was not re-run (N22), so the model never saw the real export (`RecentBillsCard`). A process note cannot substitute for missing information:
    the factory has no path by which the test author can look up an export name. 8 attempts, ~125k tokens, 2 escalations, 0 valid suites.
  - Escalation text quotes only the LAST failure (harness: missing ACs), hiding that the root problem is TS2305 on guessed names (N21).
- 13:4x STOPPED by the user's decision after the 2nd test-authoring escalation ("stop and write up"). WO `wo_bd3714e12cc9` left in `escalated` (not cancelled);
  its integration worktree is kept. Client checkout verified untouched: clean `git status`, HEAD still 4e151dd, no `factory*` branches.

## Totals (all MiniMax M3.1 Flash on NIM; reviewer never reached)
| stage | attempts | tokens in | tokens out | result |
|---|---|---|---|---|
| triage | 1 | 629 | 37 | ok |
| scout_spec | 2 | 255,390 | 17,395 | both cap-aborted, no submit |
| spec | 5 | 57,970 | 7,072 | v5 approved (2 drafts with no environment) |
| scout_test_author | 1 | 112,850 | 18,861 | cap-aborted, no submit |
| test_author | 8 | 122,431 | 6,377 | 0 valid; 2 escalations |
| **total** | 17 | **549,270** | **49,742** | stopped at test_authoring |
Scouts used 67% of all input tokens and produced no submitted report. Cost shows `n/a (unpriced model)` (no NIM price in models.json).
Wall clock ~35 min (13:09-13:43), plus ~10 min of operator env diagnosis. Human actions: 6 (3 rejects/approve on spec, 1 spec resume, 1 test resume, 1 approve) + 2 re-onboards.

## Comparison with runs 1-2
- Fixed since run 2 and confirmed live: onboarding detects prisma codegen and the e2e `test` chain; lint baseline finished (no timeout); the static gate catches TS/lint
  errors in authored tests before acceptance; ESLint feedback now carries rule lines; no "lease lost" in this run (gates were short).
- Still open, seen again: N1 (no env -> silent ungrounded spec), N3 (verified flag, root cause R3-6), N10 (60-line excerpts), N11 (reject does not re-scout), N12 (resume
  resets caps), N14 (scouts never submit), N21 (oscillation, last-error-only feedback), N22 (test-author scout ignores notes), N23 (.tsx tests not collected), R6 (no
  example test content or export lists for the test author).
- Model comparison (n=1 each, not a ranking): MiniMax reached a correct spec (right branch, right 4 files, wrapper screen) faster than GLM-5 in run 2 (5 drafts vs 8),
  but failed test authoring the same way MiniMax did in run 2 (guessed exports, node:fs), and its spec drafts copied or fabricated when information was missing.

## Factory gaps, ordered by impact on this run
1. **Scouts never finish, and their fallback loses the key file (N14 + R3-7).** 3 of 3 scouts hit the 16-turn cap without submit_result after finding the right answers
   (they spent the last half re-verifying with narrower greps). `filesReadIn(..., 10)` keeps the newest 10 `read`s, drops greps, and starts excerpts at line 1, so
   DashboardLists.tsx was evicted (spec scout v1, test-author scout) or shown only as lines 1-60 (spec scout v2). Every downstream guess traces back here.
   Fix: submit nudge at maxTurns-3 and a forced final "submit now" turn; fallback ranks files by grep hits on the request's terms, keeps grep hit lines as ranges, and
   never evicts a file whose content matched a quoted label from the request ("All bills").
2. **The test author cannot look anything up (R6, N22).** One-shot JSON call with file names only: no export list of the files it must import, no example test body, no
   runner facts (env node, include `tests/unit/**/*.test.ts`, which tsconfig covers tests). 8 attempts oscillated between two wrong strategies and decayed into
   `toBeDefined()` and then dropped criteria. Fix: add `export` lines of every affectedArea/newFile-sibling and one real neighbouring test file to the prompt; state the
   runner include/env; re-scout on resume notes; better, make the test author a tool-using session that can run typecheck on its own files.
3. **"verified" is a path-exists check (R3-6), and missing facts are filled in instead of asked (R3-9).** Design docs and line-less paths make findings verified; spec v4
   invented the link target `/billing`. Fix: verified only for `path:line` evidence in source files whose cited line contains a token from the answer; otherwise turn
   it into an open question automatically.
4. **Ungrounded spec instead of escalation (N1, R3-4) and copied redrafts (R3-5).** Env setup failed twice, and the factory drafted twice from design docs alone and sent
   both to the human; v2 was byte-identical to the rejected v1. Fix: no scout -> escalate (or retry setup once); redraft identical to the rejected draft -> escalate.
5. **Environment diagnostics (R3-1/R3-2/R3-3).** Setup errors are shown as the last 600 chars, which held npm's usage text and a gyp trailer, not the cause ("Missing ...
   from lock file", "Could not find any Visual Studio installation"). Onboarding validates neither the detected nor an overridden setup command. Fix: keep the `npm error`
   / `gyp ERR! stack Error:` lines (or head+tail); `intent onboard --check-setup` that runs setup once in a scratch worktree.
6. **Caps and escalation text (N12, N21).** Resume resets specRevisions/testAuthorRetries, so caps never bound total spend; escalation quotes only the last attempt's error.

## Operator notes
- My first env repair (`npm install --no-save`) was wrong: it triggers better-sqlite3's implicit node-gyp build, which `npm ci` skips because the lockfile entry has no
  `hasInstallScript`. Working setup for this repo at 4e151dd on this machine: `npm install --no-save --ignore-scripts && npm run db:generate` (verified in a scratch copy:
  27 s, sqlite loads from prebuilds, typecheck clean in 31 s).
- The PharmaFlow lockfile is out of sync with package.json at 4e151dd (`@emnapi/core`, `@emnapi/runtime` missing); `npm ci` fails on a fresh clone. Worth fixing in PharmaFlow.

## Fixes applied after the run (user-requested)
- **Submit deadline for read-only sessions (N14)** `src/worker/guard.ts`: scouts and the explorer are warned `SUBMIT_WARN_TURNS_LEFT` (4) turns before the cap
  ("submit what you have verified; unknowns go in `missing`"), and the last `SUBMIT_ONLY_TURNS` (2) turns allow `submit_result` only (other tools are blocked with
  `block_submit_only`), so a model that ignores the warning still gets two chances at a valid submit. New guard events `nudge_submit`, `block_submit_only`.
- **Fallback ranking (R3-7)** `src/pipeline/scout.ts` `scoutFallbackFiles`: replaces "newest 10 reads from line 1". Each grep result spreads a weight of 1 over its
  match lines (targeted searches count most; paths resolved against the grep's search path), each read file adds 0.5; files ranked by score; `lines` centred on the
  strongest matched lines (else the last offset read). Replayed on the three run-3 scout transcripts: DashboardLists.tsx kept in all three (was evicted in 2),
  line 218 rendered in all three; for the test-author scout the excerpt 208-220 includes `export function RecentBillsCard`, the name it guessed wrong 8 times.
- Tests: `test/worker.steer.test.ts` (real pi + mock models: warned scout submits; deaf scout blocked in the last 2 turns and stopped at the cap; `submitDeadlines`),
  `test/scout.test.ts` (run-3 eviction regression, read-only ranking, scoutRepo without submit).
- Not changed: the explorer's own no-submit feedback still uses `filesReadIn`; reject feedback / resume notes still do not re-key the test-author scout (N11/N22).
- Full suite with the fixes: 1385 passed, 5 failed (decompose x3 ready/blocked/family status, testauthor "wrong-reason red => tests_invalid", dashboard.page
  "minimize/maximize/resize"). The SAME 5 fail on a clean copy of HEAD d384957 without the fixes: pre-existing, not caused by this change. Suite took 670 s
  (README says ~2.2 min).
