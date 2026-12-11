# Observation log: PharmaFlow "All bills" routing intent
Run date: 2026-12-11. Factory observed, not steered. Each entry: what happened / what the factory decided / verdict.

## Operator setup
- O1 [onboard] detected test = `npm test` = unit+integration+Playwright e2e (launches Electron). Onboarding gave NO warning that
  the whole-suite command includes e2e/GUI. Operator override used: --test-cmd "npm run test:unit". FACTORY GAP: detect should flag
  chained/e2e test scripts or prefer a unit-only script.
- O2 [onboard] PharmaFlow was already onboarded (older repo.json, link-mode era). Re-onboarded as id `pharmaflow` (install mode).
- O3 [roles] all roles bedrock zai.glm-5, reviewer gpt-oss-120b. "unverified model ids (never probed live)" warning.
- O4 (operator slip, disclosed) while exploring I grepped PharmaFlow and saw the Dashboard "Recent bills" link is
  `{ to: '/billing/history', label: 'All bills' }` in src/renderer/features/dashboard/DashboardLists.tsx:218. Used ONLY as ground truth
  to grade the factory; NOT passed to it.

## Timeline
- 06:34 [triage] WO wo_9bd3e6bedb83 created, `started` ok. 06:35 triage ESCALATED in 20s: "triage model failed: auth: bedrock/zai.glm-5:
  baseUrl needs env var AWS_REGION, which is not set". FACTORY GAP F1: no preflight. `intent roles` only warns "unverified model ids";
  it does not check that the provider's required env vars exist, so the failure surfaces only after the WO is created and run.
  Operator fix: AWS_REGION=ap-south-1 (from the factory's own config comment) passed as env, .env untouched. Resumed with `intent resume --to triage`.
- 06:36 [triage] 2nd attempt ESCALATED after 30s: "transport: bedrock/zai.glm-5: network: fetch failed (UND_ERR_CONNECT_TIMEOUT)".
  curl to bedrock-runtime.ap-south-1 afterwards answered in 0.8s, so the timeout was transient. FACTORY GAP F2: a single transient
  connect timeout in a non-worker LLM stage (triage) escalates the whole WO to a human. The worker has providerRetries/backoff;
  llm stages (triage/spec/plan/testAuthor/review) apparently do not retry transport errors. Cost to operator: manual `resume`.
- 06:38 [triage] 3rd attempt OK in 14s -> spec_drafting.
- 06:39 [triage artifact] kind=bug size=m route=single. Rationale: "Fixing incorrect routing for an existing button, with potential creation
  of a new section if the target doesn't exist." Judgement: intent has a conditional branch that is a whole feature (list + IPC + UI);
  `single` route/bug kind may under-scope it. To be graded against the plan/implementation.
- 06:40 [spec] 70s, no tool use visible. Spec problem text: "I ASSUME that an 'All bills' tab/section MAY already exist in Reports ..."
  FACTORY GAP F3: spec stage did not verify the one fact the intent asked to be checked (does All bills exist?), and left openQuestions=[]
  although existence is the central unknown. It hedged inside `problem` instead of raising it as an open question. ACs cover both branches
  (AC-2 "an All bills section exists in Reports") and include a vague AC-4 ("bill details or the bill opens"). affectedAreas include
  DashboardLists.tsx (correct) plus guessed dirs src/main/services/reports/ and src/main/ipc/report.ipc.ts (unverified).
- 06:41 [human gate] Operator APPROVED the spec as-is on purpose (to see whether later stages discover the truth). Disclosed bias.
- 06:46 [env] integration worktree created, `npm ci` ran inside it: 180s, OK. (install-per-worktree verified live on a real Electron/Prisma repo.)
- 06:46 [scout test_author] 10 verified files, but attempt recorded status=failed with 119,065 tokens in / 739 out (cost/health signal unclear).
- 06:50 [test_author] attempt 1 -> `tests_invalid`: "red for the WRONG reason (import): missing module ./generated/client" (src/main/db/connect.ts).
  FACTORY GAP F4: Prisma client is generated (gitignored) by `prisma generate`; detected setupCmd is only `npm ci`. Onboarding had no warning about
  codegen. The red-on-base "wrong reason" guard WORKED and caught it, which is good, but only after ~4.5 min and 130k tokens.
  Also: test author asserted `view.recentBills` (guessed model shape) and invented route `/reports/all-bills` without discovering the existing UI.
  Operator action: re-onboard `pharmaflow` with --setup-cmd "npm ci && npx prisma generate"; ran `npx prisma generate` by hand in the existing
  integration worktree (the only worktree that predates the new setup). Disclosed: this is an operator env repair, not factory work.
- 06:53 [test_author] attempt 2 (env repaired) -> `tests_invalid` (retries 2/3): "red for the WRONG reason (infra): missing dependency:
  @renderer/features/reports/AllBillsScreen". FACTORY GAP F5: the red-on-base guard classifies "module not found" as infra, but for a
  feature that must CREATE that module, a missing import IS the legitimate red (classic TDD). The guard cannot tell "dependency missing in
  the environment" from "the unit under test does not exist yet". Also the tests couple to an invented file name (AllBillsScreen) that no AC
  specifies, so an implementer cannot know it. Test also asserts bills tile `to` == '/reports/all-bills' but base gives '/reports/sales'
  (a legit red, same file).
- 06:55 [test_author] attempt 3 -> `tests_invalid` (retries 3/3): again "wrong reason (infra): missing dependency @main/services/reports/sale.report"
  (test author imports a GUESSED service path in an integration test; same F5 pattern, different module).
- 06:56 [test_author] next step ESCALATED: "transport: bedrock/zai.glm-5: network: fetch failed (ENOTFOUND)". F2 CONFIRMED: second transient
  transport failure that escalates to a human instead of retrying (first: UND_ERR_CONNECT_TIMEOUT at triage). Note the WO had testAuthorRetries
  already at the 3/3 cap, so this escalation masks what the cap would have done.
- 06:58 [test_author] after `resume` (counters reset to 0/3: resume bypasses the cap) attempt 4 -> `tests_authored`, committed f2b45db with 3 files.
  Quality review of the ACCEPTED tests (the guard only checks "red for an assertion reason", not "tests the right thing"):
  F6 WRONG TARGET: dashboard-routing.test.ts asserts the KPI tile `view.tiles.find(t => t.key==='bills').to === '/reports/all-bills'`.
     The spec target is the "All bills" link of the RECENT BILLS LIST (ground truth: DashboardLists.tsx:218). Different component. A
     correct implementation of the real intent would not necessarily turn this green; an implementation that edits the tile would.
  F7 TAUTOLOGICAL TESTS: all-bills-report.test.ts AC-3/AC-4 only create a sale with test helpers and read it back through Prisma
     (`client.sale.findUnique`), asserting fields are defined. They test no new code, so they are green on the base and can never go red.
     The WO is accepted as long as at least one test is red; passing-forever tests are counted as acceptance coverage.
  F8 GUESSED SHAPES: all-bills-section.test.ts assumes `@renderer/routes` exports `routes` with a `/reports` entry that has `children`
     (PharmaFlow has routes.ts/shell-routes.ts/router.tsx). If that shape is wrong the test cannot be satisfied by a correct implementation.
  F9 NO EXISTENCE DISCOVERY: the intent said first CHECK whether an All bills view exists. Nothing in spec/scout/test_author recorded
     an answer. The tests simply presume it does NOT exist and invent /reports/all-bills.
- 07:02 [planning] scout plan: 7 verified files; 70s; plan_validated, 2 tasks, NO human gate on the plan (only spec / decomposition / merge are gates).
  T1 "Create AllBillsScreen ... paginated list ... rows navigate to /billing/:billId" whitelist = [src/renderer/features/reports/AllBillsScreen.tsx]
  T2 "Add /reports/all-bills route in router.tsx; change dashboard-model.ts bills tile destination /billing -> /reports/all-bills" whitelist =
     [router.tsx, dashboard-model.ts], deps [T1]. checks [] on both.
  F10 WRONG-TARGET PROPAGATION: T2 edits the KPI tile in dashboard-model.ts (copying the mis-targeted test, F6). Spec affectedAreas had
      DashboardLists.tsx (the real button) but the plan whitelist DROPPED it: the worker is not even permitted to edit the file that holds the bug.
      A fully green run therefore leaves the reported bug unfixed.
  F11 NO DATA LAYER: "paginated list of all bills" with a one-file whitelist; no IPC channel / service / hook / contract, and no statement about
      reusing an existing bill-listing API. PharmaFlow CLAUDE.md says a renderer feature needs IPC contract -> service -> registrar. Guessed detail route.
  F12 NO REPORTS-TAB WIRING: intent asked for a NEW SECTION inside Reports; plan only adds a route. Nothing makes it appear in Reports navigation.
  F13 `checks: []` on both tasks (no per-task verification command beyond the global gates).
  Decision: let implementation run unguided to capture failure modes; will use merge-gate rejection feedback to exercise the rework loop.
- 07:12 [implementing T1] running (step exceeded the 600s tool window; worker budget is 15 min / 40 turns). Live transcript peek (read-only):
  F14 SCOUT FINDINGS LOST: both scouts (test_author, plan) READ DashboardLists.tsx (the file with the real button) and the test_author scout also read
      features/billing/BillList.tsx (an existing bill list) and src/main/ipc/report.ipc.ts + services/reports. None of that reached the artifacts:
      no "an all-bills/bill-history view already exists at ..." conclusion, DashboardLists.tsx absent from the plan whitelist, tests target the tile.
      Scouts return "10/7 verified files" lists, not conclusions about the intent's questions.
  T1 worker (118 events so far) reads reports/rep-ui.tsx, report-paging.ts, SalesScreen.tsx, useReportScreens.ts, useSales.ts, CustomerDetail.tsx,
  ipc-contract.ts: sensible reuse research, but its whitelist is ONE new file, so it can only compose existing hooks/UI.
- 07:20-07:35 [implementing T1] user reported a network problem on their side during this window (transcripts stalled ~12:46-12:49 IST). Bedrock reachable again 12:49.
  What the factory data shows: rounds 0 and 1 BOTH ended `budget_exceeded (budget_tokens)` (404,745 and 412,545 input tokens vs worker.maxTokens 400000),
  each having written exactly ONE file (AllBillsScreen.tsx). So the failures were token exhaustion, not network. Round 2 (u0r2c0) started, = last fix round (maxFixRounds 2).
  F15 TOKEN BUDGET SPENT ON READING: cap counts cumulative input tokens across turns; ~118 read/grep turns before the first write exhausted it. The worker never got
      to run tests or iterate. No mid-run "stop exploring, write now" beyond exploreNudgeAt=12, which evidently did not bite. Each failed round costs ~400k tokens.
  F16 ACCEPTANCE TESTS BREAK THE REQUIRED GATES: carry feedback shows tsc errors from the test author's own committed tests: TS2339 `Property 'default' does not exist on type
      typeof import(routes)` (test uses `reportsModule.default`), TS6307 (tests/ import renderer files not in tsconfig.node.json's file list), plus lint failures. build/typecheck/lint
      are REQUIRED gates, so they fail for every candidate regardless of what the worker writes. tests_authored does not run typecheck/lint on the authored tests.
  F17 NO BASELINE RUN (operator choice, still a factory risk): without it the factory cannot separate pre-existing gate failures from caused ones; it still treats them as required and blocking.
  F18 COST SHOWS usd=0.0000 for 1.14M tokens (no price for bedrock zai.glm-5 in the registry); cost caps/reporting are blind for this provider.
  Round feedback to the worker was the raw tail of `npm run build` (typecheck output) + worker budget message; it never told the worker that failures come from the TESTS.
- 07:28 [implementing T1 round 2] GOOD: carry-over works. After 2 budget-exhausted rounds, round 2 got the previous rounds' readFiles pinned: only 7 reads, then
  write -> `npm run lint -- <file>` -> edit loops (45 events at 12:56). The worker can run eslint inside its own installed worktree (per-worktree install verified for the worker, not just the gates).
  Lesson for F15: carrying the read set is what unblocks the worker; the first round should get a scout-derived read set up front instead of rediscovering it for 400k tokens.
- 07:31-08:10 [implementing T1 rounds 0-2] RESULT: ESCALATED `implementation_failed` after 42 min / 3 rounds. No candidate qualified. Rounds 0,1: worker `budget_exceeded (budget_tokens)`;
  round 2: worker `timeout` (15 min). Required gates failing every round: worker, build, typecheck, lint. T2 never started. Totals: 1,444,847 tokens in / 18,171 out, usd shown 0.0000.
  Worker produced exactly one file (reports/AllBillsScreen.tsx); never touched router.tsx, dashboard-model.ts or DashboardLists.tsx.
  Client checkout verified untouched (same 2 pre-existing changes, no factory refs).
- 08:12 [diagnosis, operator, read-only] ran typecheck+eslint in the integration worktree = BASE + factory acceptance tests, NO worker code:
  typecheck: 5 errors, all from the 2 renderer-importing unit tests: TS6307 x3 (tests pull src/renderer/* into tsconfig.node project), TS2339 x2 (routes.ts has NO `routes` and NO
  default export, so all-bills-section.test.ts cannot be satisfied by a correct implementation).
  eslint: 13 errors, ALL in the 3 factory-authored test files (7x no-non-null-assertion, no-explicit-any x2, prefer-nullish-coalescing x2, import sort) although PharmaFlow CLAUDE.md says "No any".
  => F16 CONFIRMED HARD: the required typecheck + lint gates were unpassable from the moment tests_authored was accepted; the protected-file rule stops the worker from fixing them.
  F19 gate detail stored in attempts is only "exit code N" (no output tail); the useful output exists only inside implement_carry.feedback. Dashboard/receipt readers see no reason.
  F20 escalation text lists gate names per round but not the CAUSE class (tests vs candidate vs budget), so an operator cannot tell "model failed" from "pipeline made success impossible".

## Summary of factory gaps (ordered by impact on this run)
1. F16/F7/F6/F8 Test author: accepts tests that (a) don't typecheck/lint under the repo's own rules, (b) target the wrong component, (c) guess module shapes, (d) are tautological. Needs: run typecheck+lint on
   authored tests before accepting; require each AC test to import/touch the file named in spec.affectedAreas; verify guessed exports exist (or are created by a planned task).
2. F10/F14/F9/F3 Information loss + no existence check: scouts read the right files (DashboardLists.tsx, billing/BillList.tsx) but spec/tests/plan never record answers to the intent's questions. Needs a
   "findings" artifact (answers to explicit questions in the intent) that spec/test/plan must cite, and plan whitelist must include every spec.affectedArea.
3. F15 Worker budget: ~400k tokens spent re-reading; round 0/1 identical failure. Needs scout-derived read set pinned from round 0, stricter explore-then-write cutoff, and a different strategy on the 2nd identical budget failure.
4. F5 Red-on-base guard: treat "module that a planned task creates is missing" as legitimate red.
5. F1/F2/F4/O1 Environment + robustness: preflight (provider env vars, test command containing e2e, codegen like prisma generate), transport retry in non-worker LLM stages.
6. F17/F18/F19/F20 Observability: baseline strongly recommended/enforced; cost for unpriced models; gate output kept in attempts; escalation cause classification.
