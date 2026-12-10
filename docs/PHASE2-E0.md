# Phase 2 / E0 — runbook and readout

Status: **harness built, nothing run live yet.** No yield / precision number exists until the steps below are run on a machine
with provider keys and the eval repos' toolchains. This file is the protocol; fill the "Results" section from
`pipeline-report.md`, do not paraphrase it.

## What exists (M7a + M7c, all offline-tested)

| Piece | Where |
|---|---|
| Per-repo host-execution approval (`repo.json` → `hostExec {approved, by, at}`) | `src/onboard/hostexec.ts` |
| Refusals: onboarding baseline, pipeline stages (`loadApprovedRepo`), `eval:collect`, `eval:run`, `eval:pipeline` | one test each in `test/hostexec.test.ts` |
| Pipeline eval: arms B (full pipeline, spec auto-approved, flagged) and C (oracle tests replace the test author) | `src/eval/pipeline.ts` |
| Arm A = existing `eval:run`; converted to the common record by `fromWorkerRecord` | `src/eval/pipeline.ts` |
| Stats: Wilson, cluster bootstrap (resampling unit = case), paired comparison + exact McNemar | `src/eval/stats.ts` |
| Global token-bucket limiter, concurrency 1, 429 counters | `src/eval/limiter.ts` |
| Dev / held-out split, held-out frozen with `.sha256`, loader refuses it without `--final` | `src/eval/split.ts` |
| Config + prompt hash stamped on every attempt (`attempts.detail.stamp`) | `src/pipeline/stamp.ts` |
| Report with K1–K3 mechanical readout | `src/eval/pipeline-report.ts` |

## Protocol

Everything runs repo code on this host with no sandbox: use repos you trust, and approve each explicitly.

```bash
# 0. keys in .env (NVIDIA_API_KEY ...). Toolchains for each eval repo installed by you.

# 1. mine candidates, per repo (dry run first: it executes nothing)
npm run eval:collect -- --repo <path> --dry-run
npm run eval:collect -- --repo <path> --limit 30 --approve-host-exec --out .factory-evals/<repo>.cases.jsonl

# 2. manual sufficiency screen of every case (~2 min each): does the ticket state what the hidden tests assert?
#    Delete cases whose tests assert unstated names. Do NOT screen by "did the model pass".

# 3. split once, freeze the held-out set. The seed is recorded in the report; do not re-split.
npm run eval:split -- --cases a.jsonl,b.jsonl --seed e0-2026-12 --dev-out docs/eval/cases-dev.jsonl --heldout-out docs/eval/cases-heldout.jsonl

# 4. checkpoint (M7b): arm A on 10 dev cases with the existing harness
npm run eval:run -- --cases docs/eval/cases-dev.jsonl --case <10 ids> --approve-host-exec --repeats 1

# 5. arms B and C, same dev cases (concurrency 1, <= N model calls / minute)
npm run eval:pipeline -- --cases docs/eval/cases-dev.jsonl --arms B,C --approve-host-exec --rate-per-min 20

# 6. report including arm A
npm run eval:pipeline-report -- <runDir> --arm-a <eval:run dir>/results.jsonl
```

Before step 5, run a 20-minute NIM limit probe (sustainable requests/min at concurrency 1, 2, 4) and set `--rate-per-min` below
the knee; make one OpenRouter reachability call to learn whether a second provider is available (risk R6).

## Decision rules (pre-registered, PLAN-PHASE2 §9)

- K1: B yield ≤ A pass-rate **and** B precision not ≥ 10 pts better → collapse the pipeline (drop spec/test-author as judge).
- K2: C yield < 25 % on ≥ 20 cases → model-strategy change; do not start M8.
- K3: C yield ≥ 2× B → test author / spec is the bottleneck; M8 targets it.
- Reads: A≈C≫B → fix spec/tests; A≈B≈C≈low → model problem; B≤A → collapse.

The report evaluates these mechanically; the decision is the human's. Never evaluate them on the held-out set.

## Known limits of this harness (read before trusting a number)

- Tickets are cleaned commit messages (a proxy for real tickets). Popular OSS may be memorised by the models. Report yield by commit age.
- Arm B auto-approves the spec. A human would catch some bad specs, so B is pessimistic on yield and says nothing about spec review.
- A case is `mergeable` only if the withheld tests pass **and** the case's full suite still passes (when it passed at the fix commit). Gate results are implied by reaching `awaiting_merge`.
- The blind human spot-check (P1(d)) is not part of this harness.
- `--link-deps` cases link the **source checkout's** `node_modules` into every snapshot; results can differ from a clean install.
- Cost: `$` is 0 unless `cost` is configured per candidate in `config/models.json`; tokens are always recorded.
- A harness error (snapshot, setup, judge setup failed) counts as non-yield and is counted in "harness errors"; the valid-run rate target is ≥ 95 %.

## Reasoning budget knobs (M8 item 4, F4)

Reasoning models can spend all of `max_tokens` on reasoning and return empty content. The JSON client already retries a cut-off reply with a doubled budget (2x, then 4x). Two optional, backwards-compatible knobs and one metric make that tunable and measurable:

- `reasoning.<role>.maxTokens` in the pipeline config (roles: `triage`, `spec`, `testAuthor`, `planner`, `reviewer`, `coder`): completion budget for that role's JSON calls; unset = `llm.maxTokens`. The 2x/4x retry multiplies this value. Helper: `maxTokensFor(config, role)`.
- `reasoning.coder.thinking` (`off|low|medium|high`): thinking level handed to the pi worker (`thinkingFor(config, "coder")`, passed as `thinkingLevel` in the worker opts). Unset = `off`, as before. JSON stages have no thinking control; the key is ignored for them.
- Empty-content rate: each JSON call counts replies that were empty or cut off at `max_tokens` (`Usage.emptyContent`, stored in `attempts.detail.emptyContent`). `pipeline-report.md` prints "Empty-content rate" per arm = empty replies / JSON calls (worker calls excluded). A rate that stays high after raising `maxTokens` means the model is the problem, not the budget.

All keys are optional; removing them restores the previous behaviour exactly. See the commented example in `config/pipeline.live.json`.

## Results

_Not run._ Paste `pipeline-report.md` here, then write the decisions against K1–K3.
