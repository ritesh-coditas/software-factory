# Handoff: factory overhaul for non-frontier models (Phases 1-3 DONE; run 5 in progress)

Date: 2026-12-11. Written at the end of a long session (context limit). Read this first, then the approved plan:
`C:\Users\Ritesh Sonawane\.claude\plans\serene-snuggling-tarjan.md` (root-cause analysis with evidence, the Docker decision, all phases).

## Why (one paragraph)
8 work orders were analysed (observation logs `docs/observations/pharmaflow-all-bills*.md`, `.factory-data*/factory.db`, pi transcripts).
No PharmaFlow work order got past `implementing`. Where workers ran, the model made the CORRECT edit (wo_eb63: DashboardLists.tsx:218). Runs died for
these reasons:
- **Environment:** the factory's own tsc 7 leaked into client builds. Fix: Phase 1.
- **Gates:** about 60 pre-existing typecheck errors failed every candidate. Fix: Phase 1, delta gates.
- **Ranking:** the empty candidate won. Fix: Phase 1.
- **Worker context:** the worker never saw the ACs or tests. Fix: Phase 2.
- **Retries:** retries saw only the last error, so attempts alternated between two failures. Fix: Phase 2.
- **One-shot authoring:** spec and tests were written by one-shot JSON calls that never read code. Fix: **Phase 3, not done**.

The user chose: implement Phases 1-3 together, then ONE measured run 5 of the same "All bills" intent.

## State of the working tree
- **Nothing is committed.** The user has not asked for a commit; do not commit unless asked.
- Base commit: d384957. 36 files modified, plus a new `src/gates/diagnostics.ts`.
- **Test baseline:** before this work, 5 tests already failed on a clean HEAD d384957: decompose x3, testauthor "wrong-reason red (missing module, syntax error)", dashboard.page "every card can be minimized".
  - After Phases 1-2, a full suite run was started at handoff, output in
    `C:\Users\Ritesh Sonawane\AppData\Local\Temp\claude\s\624305500478\scratchpad\full-suite-phase12.log`.
  - **Check it first:** any failure beyond those 5 is a regression from Phases 1-2.
  - Targeted suites were green when last run: envsetup, gates, context, plan-hints, worker.steer, pipeline-hardening, implement, deliver, onboard.
  - `npx tsc --noEmit` was clean.

## Done earlier in this session (before the overhaul)
- **Scout:** submit deadline nudges (`guard.ts` `submitDeadlines`, `SUBMIT_*`). The transcript fallback ranks files by grep hits (`scout.ts` `scoutFallbackFiles`).
- **Lint auto-fix on authored tests:**
  - `commands.lintFix` in the schema, detected as `npx eslint --fix --fix-type layout,problem {files}`, with a `--lint-fix-cmd` override.
  - `testauthor.ts` `autofixAuthoredFiles` runs it, plus `autofixNote`.
  - Only `layout,problem` fixes: a "suggestion" fix removed a type assertion that typecheck needed (R4-6).
- **Observation logs:** run3.md and run4.md (findings R4-1..R4-7).

## Phase 1 (DONE): make implementation judgeable
- **Default data dir** (`src/env.ts` `defaultDataDir`): `%LOCALAPPDATA%\software-factory`, or `C:\factory-data` when that path has a space. On this machine
  it has one ("Ritesh Sonawane"), so the default is **`C:\factory-data`**. Never inside the factory checkout. `FACTORY_DATA_DIR` / `--data-dir` override it.
  The old `.factory-data` stays as an archive (runs 3-4).
- **Golden environment** (`src/pipeline/envsetup.ts`: `ensureGoldenEnv`, `verifyToolchain`, `ignoredDirs`, `ancestorNodeModules`, `envLinkSpec`):
  - Built once per (repo, base sha, setupCmd hash) at `<data>/envs/<repo>/<sha12>-<hash8>`, as a detached worktree of the cache.
  - setupCmd runs once. Verification:
    - every declared typescript/eslint/vitest/jest/mocha/prettier/@playwright/test must resolve inside the env;
    - free disk must be at least 2 GB.
  - Marker JSON lives next to the env dir. Worktrees junction its node_modules and generated dirs (`common.ts` `envFor`, `linkSpecFor(repo, env)`).
  - No more install per worktree. The `environment` artifact (`ENV_ARTIFACT`) feeds the receipt's new "Environment" section.
- **Delta gates:**
  - `src/gates/diagnostics.ts` parses tsc and eslint-stylish output into keys `file|code|message`.
  - `gates/run.ts` `markBaseline`: a gate already red on base blames only NEW diagnostics and lists them first.
  - `gatedefs.ts` `baseGateStatus` now stores `diagnostics` (it re-measures when the onboarding baseline is "fail"). `baseDiagnosticsFor()` is
    passed to `runGates` in implement, integrate and deliver.
- **Ranking** (`gates/rank.ts`): among disqualified candidates, a non-empty diff comes first, then fewer blocking reasons.
- **Gate output:** `boundTail` keeps head and tail, 8000 chars (was tail-only, 2048). `ShellResult.out` holds the full output (≤2 MB).
  Attempt rows store a 4000-char head+tail.
- **Retry feedback** (`implement.ts` `gateFeedback`) skips baselineBroken output, with 3000 chars per gate and an 8000 total.
- **Prompt recording** is on by default at `<data>/recordings`. `FACTORY_RECORD_DIR=off` disables it.

## Phase 2 (DONE): the worker sees its target, retries remember
- `implement.ts` `targetFor()` builds a "# Definition of done" section in the worker prompt (`worker/prompt.ts`, `WorkerTask.target`). It contains:
  - the covered ACs (from `task.covers`);
  - the exact acceptance cmd;
  - the locked test CONTENTS (≤6000 chars);
  - the exploration map entries for its criteria.
- **Retry memory:**
  - `common.ts` `reasonSignature`, `earlierFailures` (with A,B,A oscillation detection), `earlierFailuresBlock`, `reasonsSince`.
  - Used by test author (since `spec_approved`), spec (`spec_rejected` feedback), plan (since `plan_validated`) and implement rounds (`roundFeedback`).
- **Context pack** (`context.ts`):
  - `codeOnly` option: prose/docs are never ranked in. Used in implement, testauthor, plan and explore.
  - `densestWindowStart`: the file window centres on the densest hit cluster, not the first hit.
- **Guard** (`guard.ts` `addTurnUsage`):
  - budgets and the explore share use `fresh` tokens (new input growth plus output);
  - `tokens` stays the billed total.

## Phase 3 (DONE in the same session; the design notes below were the plan, all implemented)
Implemented: author mode (`worker/types.ts` AuthorSubmit, `guard.ts` authorSubmitTool/hasResult/isReadOnlyTask, `run.ts`), tested in
`test/worker.author.test.ts`; `config.authoring` (default oneshot; `config/pipeline.minimax.json` sets agent); spec agent (`spec.ts`
draftSpecWithAgent + `specDraftProblems`, falls back to one-shot); test author agent (`testauthor.ts` verifyAuthoredTests +
authorTestsWithAgent + pickExemplarTests); ENOENT red guard (`gates/red.ts`); plan gets locked test text + `testOrderIssues`; repo brief
(`onboard/brief.ts`, `intent brief <repo> [--show|--file|--clear]`, pinned by `context.ts` instead of doc heads); `commands.lintFile` +
`WorkerTask.editCheckCmd` (eslint after each edit, `guard.ts` editDiagnostics); `outline` tool (`worker/outline.ts`, line-based: TS 7 has no JS API).
Full suite after Phase 3: 1416 pass, only the 5 pre-existing failures. PharmaFlow onboarded in `C:\factory-data` as repo id `pharmaflow`.

### Original Phase 3 design notes
1. **Generic "author" worker mode** (I was about to start this):
   - `worker/types.ts`:
     - `WorkerMode` gets `"author"`.
     - `WorkerTask.submit?: { label; description; guidelines?; parameters: TypeBox TSchema; check(payload): Promise<string[]> }`.
       An empty array means accepted; problems go back to the model in-session.
     - `WorkerResult.authored?: unknown`.
     - `GuardEventKind` gets `"submit_rejected"`.
   - `guard.ts`:
     - register the author submit tool;
     - add `state.authored`;
     - replace the checks `state.submitted || state.scout || state.explore` (guard.ts ~448, ~504; run.ts ~136) with a helper that includes `authored`;
     - a read-only author task (`task.tools` without edit/write/bash) gets the read-only blocks and submit deadlines. Today that is `isReadOnlyMode(task.mode)` at guard.ts:343,448,450 and run.ts:48; make it task-based.
   - `run.ts`:
     - author tools come from `task.tools`;
     - exclude bash/edit/write when read-only;
     - return `authored`.
2. **Repo brief at onboarding** (`onboard/brief.ts`, new):
   - A read-only author session reads CLAUDE.md/AGENTS.md/README, the docs index, test config and 2-3 existing tests per test dir.
   - It submits markdown of at most 150 lines: layout, commands, test tiers with exemplar test paths, hard rules.
   - Store it in repo.json (schema field); show it at onboarding for edit; pin it into every stage in place of the 40-line heads (`context.ts` CONVENTION_DOCS / DOC_HEAD_LINES=40).
   - **Evidence:** PharmaFlow CLAUDE.md is 271 lines. The file layout (routes.ts, shell-routes.ts, router.tsx) and the test tiers ("tests/unit = pure logic, node env") sit after line 40.
3. **Spec as an author session** (`spec.ts`): read-only tools, TypeBox mirror of SpecSchema.
   - `check`: `SpecModelSchema` parse, then `validateSpecPaths` (tree from `listCommittedFiles`); reject dropped paths and unverified evidence.
   - Keep the one-shot path as fallback, and as the DEFAULT in the built-in config so existing tests that use mock LLMs keep working.
   - Enable the agent path in `config/pipeline.minimax.json` with a new `authoring: { spec: "agent"|"oneshot", tests: ..., brief: bool }`.
4. **Test author as an author session** (`testauthor.ts`):
   - tools: read/grep/find/ls/edit/write/bash; whitelist = test-dir globs.
   - Prompt: spec, findings, test setup, the **contents of 2 exemplar tests** (from the brief and the same dir), acceptance cmd.
   - The model writes files with `write`, runs them itself, and submits `{files: string[]}`.
   - `check` = refactor stage steps 1-2c (checkTestFiles, `autofixAuthoredFiles`, checkRedOnBase, per-file red, staticGateProblems) into `verifyAuthoredTests()`. Inside the session never call `resetToBase` (it would delete the model's files); reset only after a final failure.
   - Commit on accept as today.
   - **Evidence:** PharmaFlow's own `tests/unit/renderer/shortcuts.test.ts:219` uses `import.meta.glob<string>`, the construct the one-shot author failed 16 times.
   - **New guards** (`gates/red.ts` / `checkTestFiles`):
     - reject a red caused by ENOENT or a read of a non-existent source;
     - flag tests that never import the unit under test, and source-text-regex oracles;
     - reject preservation ACs ("unchanged/still") before authoring (R4-2);
     - plan validator: a locked test must not import a file that a LATER task creates (run 2 N26).
5. **Plan** stays one-shot, but gets the explore map text and the test contents (today paths only, `plan.ts:316`).
6. **Diagnostics-on-edit**: a pi `tool_result` hook on edit/write runs the repo's eslint on the touched file and appends at most 20 error lines. tsc is too slow per edit (~30 s on PharmaFlow).
7. **Outline tool** (`registerTool`): exported symbols and signatures of a TS/JS file via the TypeScript compiler API.

Then:
- full suite;
- re-onboard PharmaFlow in the NEW data dir (no `FACTORY_DATA_DIR`): `intent onboard "C:/Users/Ritesh Sonawane/Downloads/pharmaflow" --repo-id pharmaflow --setup-cmd "npm install --no-save --ignore-scripts && npm run db:generate"`. The lockfile is out of sync and node-gyp needs Visual Studio, so do not use `npm ci`;
- **run 5** with the verbatim intent (`C:/Users/Ritesh Sonawane/AppData/Local/Temp/claude/s/624305500478/scratchpad/intent.txt`, also in the run logs);
- log it in `docs/observations/pharmaflow-all-bills-run5.md` with a metrics table vs runs 1-4.

Commands, model and observer protocol: see the memory note `observer-runs.md`. In short:
- env `FACTORY_PIPELINE=config/pipeline.minimax.json AWS_REGION=ap-south-1`;
- review gates like a human, with feedback derived only from the spec and intent, and no ground-truth hints;
- never touch the client repo (HEAD 4e151dd).

## Open items to tell the user / not mine to change
- **`C:\node_modules` is a JUNCTION to `C:\Users\Ritesh Sonawane\Documents\Pharma\clarix-site\node_modules`**, created 2026-12-11 00:52. Every
  project on C: resolves clarix-site's typescript and vitest from it when its own is missing. Not created by this session. Ask the user before removing it.
  `verifyToolchain` catches it for declared tools; undeclared tools would still leak.
- `C:\Users\Ritesh Sonawane\node_modules` exists too (holds @anthropic-ai/claude-code only).
- **Disk:** C: has about 19 GB free (97% used). ENOSPC hit earlier runs; the golden env refuses below 2 GB.
- **Old WOs:** `wo_07d9dbad733f` (run 4) and `wo_bd3714e12cc9` (run 3) are escalated in the OLD data dir `.factory-data`. Leave them or cancel them there.
- **Dashboard:** a read-only dashboard started by the previous session was serving `.factory-data` on port 4173 (background task). It points at the OLD data dir.
