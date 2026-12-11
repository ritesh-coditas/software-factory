# Observation log, run 4: PharmaFlow "All bills" routing intent, rerun with the scout fixes
Run date: 2026-12-11. WO `wo_07d9dbad733f`, repo id `pharmaflow-run3` (setup `npm install --no-save --ignore-scripts && npm run db:generate`), base `4e151dd0`.
Factory = `d384957` + uncommitted scout fixes (submit deadline for read-only sessions in `guard.ts`; ranked fallback `scoutFallbackFiles` in `scout.ts`; see run-3 log "Fixes applied").
Same models as run 3: every role MiniMax M3.1 Flash on NIM, reviewer bedrock gpt-oss-120b. Same verbatim intent. Same observer rules and gate policy
(review like a human, feedback only from spec + intent, no ground-truth hints; env repairs or concrete repo facts need the user's OK).

What this run measures: do scouts now submit (or at least hand over the right file and lines), and does that remove the run-3 failure chain
(ungrounded/fabricated spec findings, test author guessing `DashboardLists` instead of `RecentBillsCard`)?

Ground truth: unchanged from run 3 (DashboardLists.tsx:218 -> `/billing/history`; BillList exists; REPORT_TABS in rep-ui.tsx:19-40; routes shell-routes.ts / router.tsx).

## Timeline
- 14:13:23 WO created + started. 14:13:25 [triage] bug/m/single (629 in / 37 out), same as run 3.
- 14:13-14:14 [env] integration worktree ready in 34 s (setup command from run 3 works).
- 14:14-14:17 [scout_spec v1] **SUBMITTED** (`passed`, first time in 4 scouts across runs 3-4). 13 turns (+5 NIM 429s), 68 tool calls, 124,745 in / 9,417 out.
  - Causal check (transcript): T1-T12 search and re-verify (T7-T12 are 6 greps each, the run-3 pattern); the guard's "You have 4 turns left" steer arrives after T12;
    T13 = `submit_result`. The submit-only phase was never needed. FIX CONFIRMED for this scout.
  - Answers all correct vs ground truth: link -> `/billing/history`; `/billing/history` = `billList` "Bill history" (shell-routes.ts:67); BillList via useSaleList/`sale:list`
    (`ipc-contract.ts:293-296`); REPORT_TABS 8 tabs, rep-ui.tsx:19-40; `/reports/*` routes shell-routes.ts:109-116; NEW: breadcrumb registry `routes.ts:132-138`
    (`{ path: '/reports/sales', title, parent: '/reports' }`), which I had missed in my ground truth. Branch: "exists, but not inside Reports" -> reuse.
  - Honest `missing`: "exact line positions ... were not recoverable from the truncated search output" (grep results > 8,000 chars are head/tail truncated by the guard).
  - Weak: evidence ranges are whole files (`DashboardLists.tsx:1-280`, `BillList.tsx:1-400`, `router.tsx:1-380`), and `excerpt()` caps a range to its first 60 lines, so the
    drafter again sees DashboardLists.tsx 1-60 only. The target `/billing/history` still reached the spec, as answer TEXT. NEW GAP R4-1: a range wider than the excerpt cap
    should be narrowed (e.g. to the lines matching the answer's quoted strings) instead of showing its head.
- 14:17:55 [spec v1] (12,259 in / 1,571 out). Compared with run-3 v1 (design docs, "cannot be confirmed", all verified) this is fully grounded:
  - Correct current target (`/billing/history`), correct branch (reuse BillList, expose under Reports), no new IPC/DTO. Route `/reports/bills`.
  - affectedAreas: DashboardLists.tsx, rep-ui.tsx, shell-routes.ts, router.tsx, routes.ts (breadcrumbs), BillList.tsx. ACs observable (href, REPORT_TABS entry, route ->
    screen, breadcrumb, data path). Out-of-scope sensible.
  - Same design gap as run-3 v4 (R3-10): AC-3 says `/reports/bills` renders BillList directly; BillList has its own PageHeader, not RepFrame, so the Reports tab strip
    disappears on the new section. newFiles=[].
- Human action 1: `reject` spec v1 with the same point 2 as run-3 action 4 (consistency): the section must show the Reports frame/tab strip with All bills selected while
  reusing the bill list and its data path; check whether BillList renders inside RepFrame; if not, say how (e.g. a new Reports screen) and list it in newFiles.
- 14:2x [spec v2] (13,696 in / 2,191 out; scout reused). Addresses the feedback: new `features/reports/AllBillsScreen.tsx` renders BillList inside RepFrame (newFiles),
  new AC-4 (RepFrame tab strip with "All bills" selected), new finding "BillList does not use RepFrame (imports PageHeader...)". Everything else unchanged and correct.
- Human action 2: `approve` spec v2. Spec phase: 2 drafts (run 3: 5), 1 scout that submitted (run 3: 2, none submitted), ~152k in / 13k out (run 3: ~368k / 24k), 1 human
  reject (run 3: 4 actions + 2 env failures).
- 14:20-14:21 [base gates] build/typecheck/lint pass on 4e151dd.
- 14:21-14:25 [scout_test_author v1] **SUBMITTED** (53,804 in / 9,288 out; run 3: 112,850 in, no submit). Facts exactly what run 3 lacked: "`RecentBillsCard` is exported from
  DashboardLists.tsx:208", "link at :218 has `to: '/billing/history'`", REPORT_TABS :19, RepFrame :43 renders InvTabNav :57, SHELL_ROUTES :64, SCREENS router.tsx:89,
  InvTab in inventory/inv-ui.tsx:29, `sale:list` contract. FIX CONFIRMED for the test-author scout. No attempt guessed the Dashboard export this run.
  - keyFiles again use whole-file ranges (`routes.ts:1-230`, `router.tsx:1-380`), which render as lines 1-60 only (R4-1); no fact covers routes.ts exports.
- 14:25-14:28 [test_author A1-A4] all `tests_invalid` -> ESCALATED "data-path test passes on base: tautological". New failure classes (the run-3 class is gone):
  - A1 harness: "AC-6 has no test" (6 ACs, 5 tests).
  - A2 typecheck: `ROUTES` from `@renderer/routes` (TS2305). Real exports: NAV_ITEMS, EXTRA_SHELL_ROUTES (:109), PUBLIC_PATHS, navItemForPath. Caused by R4-1 (excerpt 1-60).
  - A3 lint: `.test.tsx` files "not found by the project service" (N23 again) + simple-import-sort.
  - A4 `not_red`: AC-6 test asserts BillList uses useSaleList / `sale:list`: already true on base. R4-2 NEW GAP (spec x harness): AC-6 ("loads bills through the
    existing sale:list ... no new endpoint") is a PRESERVATION constraint written as an acceptance criterion. The harness demands a red test per AC, so AC-6 is
    unsatisfiable. The spec validator should reject ACs that hold on base (or route them to constraints), or the harness should accept a green "guard" test for them.
  - A4 quality: AC-1 reads DashboardLists.tsx as text via `require('node:fs')` (dodges TS2307 types; `require` may be undefined in vitest ESM, unverified), red for the right
    reason on base. AC-2 solid (REPORT_TABS label/to/matches). AC-4 greps AllBillsScreen source for "RepFrame"/"BillList". AC-5 guesses a `children[].label` breadcrumb shape
    (real: `{ path, title, parent }` in EXTRA_SHELL_ROUTES), unsatisfiable by a correct implementation, yet it typechecks via `Object.values` reflection.
- Human action 3: `resume --to spec_drafting --note`: AC-6 is a constraint already true today, so no test can fail on the current code: move it to outOfScope/constraints,
  keep everything else. (Spec-level feedback, no repo facts.)
- 14:3x [scout_spec v2] (resume note changed the key, so it re-scouted: 132,236 in / 12,477 out) SUBMITTED again (3/3 scouts this run).
- [spec v3] (13,735 in / 2,005 out). AC-6 moved to outOfScope as asked ("bills continue to load through the existing sale:list path with no new endpoint"). New AC-5 "same bill
  identifiers, dates, amounts as BillList at /billing/history ... no additional endpoint": red on base (screen missing), so testable.
  - R4-3: the drafter ALSO silently dropped the breadcrumb criterion and `routes.ts` from affectedAreas although the note said "keep everything else". Checked impact:
    navigation.test.ts:68 only requires EXTRA_SHELL_ROUTES ⊆ SHELL_ROUTES, so a new shell route without a breadcrumb entry breaks no test (minor UX loss only). A redraft
    diff (what changed vs the approved/previous draft) shown at the gate would make such drops visible; today the human has to diff JSON by eye.
  - R4-4: the resume note (about one AC) re-ran the 130k-token spec scout because notes are part of the scout key; feedback that only concerns the spec's wording should not
    re-scout (the opposite trade-off of N11/N22).
- Human action 4: `approve` spec v3.
- 14:35-14:41 [scout_test_author v2] re-ran for spec v3 (key = spec version), SUBMITTED (4/4 scouts this run).
- [test_author A5-A8] all `tests_invalid` -> ESCALATED (2nd time). Failures are now conventions/static, not missing facts:
  - A5 harness: breadcrumb test "does not exercise any file the spec names". The spec v3 no longer HAS a breadcrumb criterion; the model kept the file from its earlier attempts' shape.
  - A6 typecheck: `require` (TS2591, no node types in the web tsconfig). A7 typecheck: TS18048 `source` possibly undefined.
  - A8 lint ONLY: `simple-import-sort/imports` and `@typescript-eslint/no-unnecessary-type-assertion` in 3 files. Both rules are AUTO-FIXABLE (`eslint --fix`). Typecheck passed.
  - Test design in A8: source-text tests via `import.meta.glob(...)` (AC-1 checks the 'All bills' line contains '/reports/bills'; AC-4 greps AllBillsScreen for 'RepFrame'/'BillList');
    AC-2 on REPORT_TABS solid; AC-5 checks BillList source contains useSaleList (tautological half) plus the new screen source. Brittle but aimed at the right files.
  - R4-5 (= run-3 recommendation 3): running the repo's `eslint --fix` on authored test files before the static gate would have turned A8 into a pass. The test author
    cannot run tools, so it learns one rule per round; 2 of its 8 attempts this run died on autofixable lint alone.

## Run 4 vs run 3 (same model, intent, base, gate policy)
| | run 3 (before fix) | run 4 (with fix) |
|---|---|---|
| scouts that submitted | 0 of 3 | 4 of 4 (the spec scout submitted right after the "4 turns left" warning) |
| spec drafts to approval | 5 (2 without an environment) | 3 (v1 grounded; v2 frame fix; v3 after AC-6 note) |
| spec v1 current link target | invented `/billing` (v4), never quoted | `/billing/history`, correct |
| test author knew `RecentBillsCard` | no (guessed `DashboardLists` x4) | yes (scout fact `DashboardLists.tsx:208`) |
| test-author failures | missing info: guessed exports, node:fs | conventions: AC with no red test (spec), `.tsx`, require/node types, autofixable lint |
| furthest stage | test_authoring | test_authoring |

## Fix 2: lint auto-fix on authored tests (user-approved, after the 2nd test escalation)
- `commands.lintFix` (template with {files}; schema + onboarding detection: `npx eslint --fix {files}` when eslint is a dependency, `ruff check --fix {files}` with ruff;
  `--lint-fix-cmd c|-` override). Never a gate. `testauthor.ts` `autofixAuthoredFiles` runs it on just the authored files right after they are written, before
  red-on-base and the static gate, and keeps the fixed text (that is what gets committed and locked). Tests: onboard detection/override/disable, autofix unit test.
- Re-onboarded `pharmaflow-run3` (same setup command): `lintFix: npx eslint --fix {files}` detected (PharmaFlow has eslint 10.11.0).
- Human action 5: `resume --to test_authoring` with NO note (the only change since the escalation is the auto-fix). testAuthorRetries reset by resume (N12).

### Result of fix 2 (attempts A9-A12) and a defect in it
- Lint was clean on all 4 attempts (auto-fix changed 3/3 files each time), but every attempt failed typecheck on one line:
  `reports-all-bills-route.test.ts(17,8): TS2339 'split' does not exist on type '{}'`. Escalated again after 4 attempts.
- **R4-6 (defect in fix 2, mine).** Reproduced on the integration worktree: PharmaFlow's eslint (typescript-eslint `projectService`) and
  `npm run typecheck` (tsconfig.web.json, `vite/client` types) disagree on the type of `import.meta.glob(..., {query:'?raw', import:'default', eager:true})`.
  Lint says `as Record<string, string>` is an unnecessary assertion; typecheck needs it. `eslint --fix` removed the cast (no-unnecessary-type-assertion
  is a *suggestion*-type rule with an autofix), typecheck failed, and the retry feedback never said the fixer had rewritten the code, so the model
  resubmitted the same cast 4 times. Without the fix (A8) the same conflict surfaced as the lint error instead.
- Fix 2b: detected template is now `npx eslint --fix --fix-type layout,problem {files}` (import order and other layout fixes; no suggestion fixes
  that can change types). Verified on the worktree: imports get sorted, the cast is kept, lint reports the assertion honestly. When a gate fails
  after the auto-fix changed files, the retry reason now says which files the fixer rewrote and not to resubmit the same construct (`autofixNote`).
- Still open for the model: this repo has no cast that satisfies both lint and typecheck for that glob; it has to avoid the construct (e.g. `String(...)`).

### Result of fix 2b (attempts A13-A16): escalated, lint/typecheck ping-pong
- The auto-fix changed 0 files on all 4 attempts (no silent rewrites; 2b behaved as intended).
- **R4-7 (gate oscillation; memoryless retry feedback).** Attempts alternated: A13 lint (`no-unnecessary-type-assertion` on the casts, now in
  `reports-all-bills-breadcrumb.test.ts` 6:25 and 12:23) → A14 removed casts → typecheck TS2339 `'split' on '{}'` → A15 casts back → lint → A16 → typecheck.
  Cause: `testauthor.ts:189` feeds only the LAST `tests_invalid` reason (`lastEvent`) into the retry prompt, so the model always fixes the latest
  gate and undoes the previous fix. In this repo the two gates cannot both be satisfied by any cast on that `import.meta.glob`, so the loop cannot
  converge unless the model sees both errors together and drops the construct.
- Factory gap: retries need the history of distinct failures (at least the previous attempt's), with a hint when attempts alternate between gates.
