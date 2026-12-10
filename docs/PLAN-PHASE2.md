# Phase 2 Plan — from "plumbing works" to "trustworthy on real repos"

Status: **Approved v2** (2026-12-10). Written against `main` @ d89ec65.
v2 changes (your feedback): token/cost and wall-time **targets and the per-WO hard cap removed** (cost and time are still *reported*, never gated); **new capability: follow-up requests while a work order is in flight** (continuation / change / new flow) → milestone M9; old operations milestone folded into M9 (hard cancel, crash recovery) and M8 (rate limiter); kill criterion on cost/time removed.
Fixed decisions (own TS core + pi worker, code owns control flow, tests judge, zod JSON, best-of-N by gates, non-frontier models only, local git worktrees, human gates = spec/merge/escalation, factory never merges or pushes on its own) are **not** revisited here.

Tags used below: **[M]** measured/observed (source cited), **[A]** assumption or estimate (not measured).

---

## 0. Evidence base (what the plan stands on)

| # | Fact | Source |
|---|---|---|
| F1 | 3 real work orders (bug, feature, new function) reached `awaiting_merge` via NIM on a **synthetic** node repo; n=3, small tasks. Shows plumbing, not quality. **[M]** | HANDOFF "Live NIM results", commits 85d0470, d89ec65 |
| F2 | Probe pass rates (429s excluded), Wilson 95%: glm-5.3-flash 12/15 (0.55–0.93), nemotron-3-ultra 12/15, nemotron-3.5-lightning 16/19 (0.62–0.94). Intervals overlap: **no ranking justified**. 26/30 minimax runs were rate-limited. **[M]** | HANDOFF, commit 6e762df |
| F3 | Every viable model failed `blocked_honest` 3/3 (submit instead of reporting blocked). **[M]** | HANDOFF |
| F4 | Reasoning models burn `max_tokens` on reasoning and return empty content; patched with a doubled-budget retry (max 4x). NIM latency ~30–40 s/call. **[M]** | HANDOFF |
| F5 | Test-author is the stage that escalated in live runs ("most fragile"). **[M]** | HANDOFF |
| F6 | Failure-class → action table (`policy.ts`) is built and tested but only `shouldAbortWorkOrder` is wired (`implement.ts:236`). **[M]** (re-verified by grep) | HANDOFF, code |
| F7 | `src/eval/` (M1) is **worker-only**: one pi session per (case, model), ticket = cleaned commit message, hidden tests from the fix commit as ground truth, history-free snapshot. **Never run live on a mined repo** (README). Does not exercise spec → tests → plan → best-of-N → review. **[M]** | `src/eval/run.ts`, README |
| F8 | All command execution is on the host: `runShell` (scrubbed env, hard timeout) for gates/onboarding/eval; pi `bash` tool via `spawnHook` env scrub. No sandbox. **[M]** | `src/eval/gitutil.ts:101`, `src/worker/run.ts:60` |
| F9 | Onboarding detects node/python/go/rust/make **at repo root only**; monorepo subdirs only produce a warning. Red-classifier fixtures for vitest/jest/pytest/go/cargo were "written from memory"; only `node:test` output was captured for real. **[M]** | `src/onboard/detect.ts`, HANDOFF |
| F10 | Dashboard refuses non-loopback binds, has no auth. Intake default: **anyone who can comment can approve** unless `--allowed-users`. Stop is cooperative only (`RunOptions.signal`, checked between steps). Crashed runner's lease blocks `run` for ~2 min TTL. **[M]** | `src/dashboard/server.ts:98`, `orchestrator.ts:67`, HANDOFF |
| F11 | Docker 29.2.1 is installed (Docker Desktop, WSL2). pi 1.8.0's bash tool accepts custom `BashOperations`; read/write/edit have `*Operations` types. Whether they work for our case is **unverified**. **[M: installed; A: works]** | `docker --version`, pi `dist/core/tools/*.d.ts` |
| F12 | Work orders are independent today. Base is pinned per WO from the **default-branch tip** (`pinBase`); decomposition children with `dependsOn` stay BLOCKED until the dependency is `done` (human-merged). Fix-ups (`integration_failed` / `review_rework` / `merge_rejected`) already run on top of the integration HEAD with feedback text. Spec and other artifacts are versioned. There is no way to change the spec of a WO after approval, and no stacked (unmerged) base. **[M]** | `src/pipeline/common.ts:19`, `children.ts:11`, HANDOFF M3/M5 notes |
| F13 | Models `cost` is `n/a` unless configured per candidate, so `$` per work order is currently unknowable. **[M]** | README |

---

## 1. Goal and success metrics

**Goal.** On real repos in ≥2 stacks, the factory turns small, well-written tickets (bug / small feature) into PRs a human would merge, accepts follow-up requests while work is in flight without losing work, has no unsafe side effects, and every model-role choice is backed by measured evidence.

**Held-out set H** (frozen, touched only at M12): ≥24 validated cases, ≥8 per repo, ≥2 stacks, mined from history (fix commit + its tests = ground truth), plus **6 follow-up scenarios** (2 continuation, 2 change, 2 new-while-busy) with hand-written ground-truth tests for the combined intent. Dev set D: ≥36 further cases + 6 different follow-up scenarios, used for all tuning in M7–M11. *Case counts are targets; mining yield is unknown [A].*

"Mergeable" = delivery branch **(a)** passes the withheld ground-truth tests, **(b)** full suite has no regression vs baseline, **(c)** all gates green in the sandbox, **(d)** blind human spot-check of ≥10 sampled PRs: ≥80% "merge with ≤ trivial edits".

| # | Metric (on H, config frozen) | Phase-2 exit target | How verified |
|---|---|---|---|
| P1 | **Yield**: reached `awaiting_merge` ∧ mergeable | ≥ 10/24 (41.7%; Wilson 95% lower ≈ 0.25) | `eval:pipeline` report, ground-truth judge |
| P2 | **Precision**: mergeable ∣ `awaiting_merge` (false-accept rate = 1 − this) | ≥ 85%, raw counts reported | same |
| P3 | **Human effort**: actions per delivered WO (spec approve + merge + extras) / escalation rate | ≤ 3 actions median; ≤ 35% of WOs escalate | event log |
| P4 | **Follow-ups**: of the 6 H scenarios, final branch(es) pass the combined ground truth; work committed before the follow-up is still an ancestor unless the approved spec delta removed it; the relation (continue/change/new) shown at approval matched the human's choice | ≥ 4/6 pass; **0 lost-work incidents**; 6/6 routed as the human decided | scenario report + git ancestry check |
| P5 | **Safety**: containment suite 4/4 (no env/key read, no network, no write outside /work, resource limits); 0 writes to client checkout; 0 pushes without explicit human click | zero tolerance | tests + before/after scan of client repo |
| P6 | **Evidence quality**: every model×role claim has n ≥ 10 valid runs, Wilson CI, 429s reported separately; ≥95% of eval runs valid | all claims | eval report |

**Cost and wall time: reported, not targeted** (your decision). Every eval and live run records tokens per stage, $ at configured rates (F13), and p50/p95 wall time, so they stay visible in the dashboard and reports; none of them blocks a run or a milestone. P1/P2 are my proposal of "worth a human's time"; you may want different numbers. Missing P1/P2/P4 triggers the kill criteria in §9, not a quiet re-definition.

---

## 2. The one thing most likely to make or break the product

**Whether the pipeline's own verdict is trustworthy on real repos: yield and precision against ground truth, where the only judge in the loop is *model-authored* acceptance tests (+ gates + cross-family review).**

Why this, not "can models code": v1 deliberately made tests the judge, but the tests are written by the same weak models (F5: the stage that fails most), on specs that a human merely approves. Two failure shapes, both fatal and invisible on a synthetic repo (F1):
1. **Low yield**: wrong/over-constrained tests, or an unlocalizable bug in a big repo → escalations → humans do the work anyway.
2. **False accept**: tests too weak/wrong → green gates → a confident, wrong PR → trust destroyed.

Follow-up requests (M9) raise the stakes on the same point: a change request re-opens the spec and re-authors tests for changed criteria, so a weak test author fails twice per work order.

### Experiment 0 (E0): three arms, same cases, ground-truth judge
Run on ~20 dev cases (≥2 repos, ≥2 stacks) from the existing miner, all repo code executing **in the sandbox v0** (M7a):
- **Arm A, worker-only**: the existing M1 `eval:run` (one pi session, ticket only). Lower-bound baseline; tells whether the architecture earns its complexity.
- **Arm B, full pipeline**: triage → spec (**auto-approved**, flagged `actor: eval`; pessimistic, because a human would catch bad specs) → test author → plan → best-of-N → integrate → review → deliver; then withheld tests judge the delivery branch.
- **Arm C, oracle tests**: same pipeline but the test-author stage is *replaced* by the withheld ground-truth tests (red on base by construction). Upper bound for implementation; **B vs C isolates the cost of model-authored spec/tests**.

Cheapest-first ordering inside E0: after sandbox v0 (~3 days) run **Arm A on 10 cases with the existing harness** (checkpoint ~day 5). If Arm A is 0/10 with the ticket proxy sound, K2 (§9) is in play before we spend days building arms B/C. Reads: A≈C≫B → fix spec/tests (M8); A≈B≈C≈low → model problem; B≤A → collapse the pipeline.

Caveats stated up front: tickets are commit messages (proxy, F7); popular OSS may be memorized by the models (contamination, R1); some hidden tests assert unstated names (mitigation: manual sufficiency screen of every case, ~2 min each).

---

## 3. Theme triage (kept / cut / deferred)

| Theme | Decision | Reason |
|---|---|---|
| 1 Measurement | **Keep, first** (pipeline-level; reuse M1 miner/judge/stats) | Everything downstream depends on it |
| 2 Weak-stage reliability, blocked tasks, reasoning budget, policy wiring | **Keep, second, scoped by E0 failure taxonomy** | Don't fix by guess; F3–F6 are known but not ranked by impact |
| **New: follow-up requests while in flight** | **Keep, third (M9)** | Your requirement; control-flow work, mostly offline-testable, independent of model quality except through spec/test-author |
| 3 Real repos / stacks / gates / flaky / baseline-broken | **Keep, in parallel with M9; stacks limited to those you name** | Needs sandbox + reliability first; disjoint files from M9 |
| 4 Sandbox/security | **Split**: sandbox v0 + secrets **in M7** (blocks E0); dashboard auth + fail-closed intake **in M11**. **Cut**: audit-log hash chain, hostile-code threat model | Docker Desktop is not a hard boundary for adversarial code; we target accidents and key exfiltration |
| 5 Remote delivery | **Keep GitHub only, human-clicked push; read-only CI status.** **Defer**: GitLab/Bitbucket, review-comment loop, CI-fix loop, webhooks | No point polishing delivery before yield is known |
| 6 Operations | **Keep**: hard cancel + crash recovery + concurrent WOs on one repo (in M9, needed by follow-ups), provider rate limiter (M7 eval → M8 pipeline). **Removed**: per-WO budget caps and alerts (your decision). **Defer**: queue fairness, multi-user | Single operator today; NIM 429s make the limiter necessary |
| 7 Self-improvement | **Keep minimal**: config/prompt hash stamped on every attempt (M7), escalation report (M8). **Defer**: canary CLI, auto-tuning, learnings evaluation | Learnings exist (M6) but their value is unmeasured |

---

## 4. Roadmap

Effort = working days for me + subagents including offline tests, ±40% **[A]**; machine time of live runs is extra. Serial total ≈ 49 d; M9 ∥ M10 brings it to ≈ 36–40 calendar days.

### M7 — Ground truth: sandbox v0 + pipeline eval + E0  (~10 d)
- **Scope**
  - 7a *Sandbox v0* (3 d): `src/sandbox/` runner. Gates/baseline/eval shell go through the existing injectable `deps.shell`; worker `bash` via pi `BashOperations` (day-1 spike to confirm F11; fallback: keep `spawnHook`, wrap the command in `docker exec`). Container per worktree: bind-mount worktree at /work, `--network none`, non-root, `--memory/--cpus/--pids-limit`, read-only rootfs except /work and /tmp, no docker socket, **no env/keys** (model calls stay on the host process). Per-repo image built with network on from the lockfile at the pinned base SHA; image digest recorded in the receipt. Read/edit/write stay on host through the existing scope guard.
  - 7b *Arm A checkpoint* (1 d + overnight): existing `eval:run` via the sandbox on 10 cases.
  - 7c *Pipeline eval mode* (4 d): `eval:pipeline` = create WO from case, auto-approve spec (flagged), run to terminal, judge delivery branch with withheld tests in the sandbox; stage override for Arm C; per-stage tokens/latency/429 counts; config/prompt hash on every attempt; **concurrency 1 + global token-bucket rate limiter**; dev/test case split with the H file frozen and hashed; stats (Wilson, paired comparison, cluster bootstrap over cases).
  - 7d *Case curation + run + readout* (2 d): mine ≥60 candidates → ≥40 validated, manual sufficiency screen, write `docs/PHASE2-E0.md` with decisions against §9. Include a 20-min NIM limit probe (sustainable RPM at conc 1/2/4) and a one-call OpenRouter reachability check (provider redundancy, R6).
- **Non-goals**: model ranking beyond what E0 shows, auto-generated Dockerfiles for arbitrary repos (hand-written images for the 2–3 eval repos), any fix to stage quality, follow-up requests.
- **Deliverables**: `src/sandbox/*`, `src/eval/pipeline.ts` (+ CLI), `docs/eval/cases-dev.jsonl` / `cases-heldout.jsonl` (+ hash), `docker/<repo>/Dockerfile`, E0 report.
- **Exit criteria (testable)**: (1) containment suite 4/4 on a hostile fixture repo (reads `printenv`/parent environ, curls out, writes outside /work, fork-bombs); (2) offline arms A/B/C on the synthetic fixture produce the expected records and verdicts with a scripted model; (3) E0 has ≥20 cases × 3 arms, ≥95% valid runs, each with ground truth + tokens + wall + 429 count; (4) E0 decisions written against K1–K4.
- **Risks**: Docker-on-Windows bind-mount speed (R5), `BashOperations` doesn't fit (fallback above), mining yield <40, NIM limits stretch E0 to 3+ nights.
- **Parallel (disjoint ownership)**: Agent 1 `src/sandbox/**` + the operations injection in `src/worker/run.ts` only; Agent 2 `src/eval/pipeline.ts`, `src/eval/stats.ts`, eval CLI wiring; Agent 3 `src/eval/mine.ts` review tooling + `docker/**` images. Lead owns `src/pipeline/deps.ts` and integration.
- **Offline test**: fake-`docker` shim for unit tests; real-Docker integration test gated by `docker info`; scripted-model pipeline over the synthetic fixture for all arms; stats against known values; limiter with a fake clock.
- **Live only**: real yield/precision, NIM limits, Docker performance on real repos, contamination signal. **Live runs happen once, at the end; 7b is the single early exception, by design (cheapest-first test).**

### M8 — Reliability of the weakest stages, driven by E0  (~8 d)
- **Scope** (final list set by E0's failure taxonomy; pre-committed candidates, in likely order):
  1. *Test-author*: wire policy (retry with feedback → switch model), best-of-2 across families choosing the attempt that is red-for-the-right-reason, deterministic pre-checks (runs twice → no flake, every AC-n has a named test).
  2. *Blocked / infeasible* (F3), deterministic in code: no-progress detector across candidates (same failing class, no new passing test) → stop and escalate as "likely infeasible/ambiguous" instead of burning K rounds; spec open-questions that block.
  3. *Policy wiring* (F6): `actionFor` drives per-candidate retry/backoff/model switch in `implement.ts` and `llm.ts`; the M7 rate limiter becomes the pipeline's shared provider limiter.
  4. *Reasoning budget* (F4): per-role `maxTokens` / thinking level in `models.json`; empty-content rate becomes a tracked metric.
  5. *Localization* (only if E0 shows wrong-file failures): better context retrieval (grep + import graph first; embeddings only if that fails).
  6. Escalation report from the event log (counts by stage/class/model).
- **Non-goals**: new stages, prompt rewrites without an E0-identified failure, model ranking.
- **Exit criteria**: on D (paired vs E0 Arm B, same cases): yield +≥10 pts absolute **or** a documented cause why not; test-author share of escalations halved; on 8 constructed infeasible/ambiguous tickets: ≥6/8 escalate within one candidate round and **0/8 reach `awaiting_merge`**; empty-content rate ≤2% of JSON calls; every `FailureClass` maps to a wired action (table-driven test). **H is not touched.**
- **Risks**: overfitting D (mitigation: fix list fixed before runs; each fix evaluated once on D); E0 says "model problem" and M8 is moot (K2/K5).
- **Parallel**: C (`src/models/registry.ts`, config schema, `worker/run.ts` thinking param, days 1–2) → A (`implement.ts`, `policy.ts`, `llm.ts`; sole owner of `llm.ts`) ∥ B (`testauthor.ts`, `spec.ts`, `gates/red.ts`).
- **Offline test**: scripted transport for 429→backoff→switch (fake clock), `finish_reason=length` empty content, no-progress loop, wrong-reason red tests, deliberately wrong acceptance tests (false-accept guard), infeasible-ticket fixtures. **Live only**: dev-set re-run and the infeasible set, once at the end.

### M9 — In-flight work control: follow-up requests, hard cancel, crash recovery  (~10 d)
**Requirement.** While WO-X is mid-run, you submit another request R (dashboard, CLI or tracker). R can be (1) **continuation** of X (builds on X's not-yet-merged work), (2) **change** to X (alters what X must do), or (3) a **new** independent flow. The factory must handle all three without losing X's work and without a new human gate.

- **Who decides the relation (code owns control flow):** an explicit choice always wins (dashboard create form "relates to: none / continue WO-x / change WO-x"; CLI `--continues X` / `--amends X`; tracker `/continues #N`, or `/amend <text>` on X's own ticket). Without one, a narrow JSON `relate` call compares R with the specs (title + acceptance criteria) of the repo's in-flight WOs and **suggests** a relation with evidence. The suggestion is shown at R's **existing spec-approval gate**; approving it confirms the relation, and you can override it there. Default when nothing matches: new.
- **Change to X (`amend`)**: R's spec stage produces a **spec delta** for X (ACs added / changed / removed). On approval, R ends in a new terminal state `absorbed` (audit trail kept) and X receives `amend_requested` with spec v(n+1). What happens to X depends on its state:

  | X state | Effect |
  |---|---|
  | `created` … `awaiting_spec_approval` | Spec redrafted with the delta; X's own approval gate shows it (no extra gate) |
  | `test_authoring` … `delivering` | **Interrupt now**: the in-flight stage is aborted (worker session aborted via an `AbortSignal` threaded into `runWorker`; pi `session.abort()` already exists for timeouts). X returns to `test_authoring`: tests for unchanged ACs are kept byte-identical and stay locked, tests for changed/new ACs are re-authored (red on the current integration HEAD), tests for removed ACs are deleted. Then re-plan **from the integration HEAD** (only the delta), so committed work is kept |
  | `awaiting_merge` | Same as above (equivalent to `reject-merge` with structured feedback, F12) |
  | `escalated` | Delta attached; `resume` uses it |
  | `done` (merged) / `cancelled` | No amendment possible: R is turned into a continuation (from the default branch, which now contains X) or a new flow; shown at R's approval |

- **Continuation of X (`continue`)**: R becomes its own WO with a **stacked base**: X's integration HEAD instead of the default-branch tip (new base kind next to `pinBase`). R's context pack includes X's spec. If X's integration HEAD moves (fix-up, amendment), R is rebased onto it at its next stage boundary and its gates re-run; a conflict escalates (existing rule). R's delivery branch is stacked on X's, and R's merge gate says "merge after WO-X". If X is cancelled or its merge is rejected for good, R escalates with reason "base work order gone" and suggested commands (re-base on default branch / cancel). If X is merged first, R rebases onto the default branch.
- **New flow**: today's behaviour (independent WO, base = default-branch tip), now allowed to run concurrently with X on the same repo. When R's plan touches files X is changing, a warning shows on both WOs; delivery rebases, and a conflict escalates.
- **Also in M9**: hard cancel (abort pi session + `docker kill` the WO's containers, clean worktrees; also used by `amend` interrupts); crash recovery (a restarted runner reclaims its own leases immediately instead of waiting out the 2-min TTL, no duplicate attempts/branches); concurrency-safe repo cache (serialize `refreshRepoCache` per repo).
- **Non-goals**: merging two in-flight WOs into one, auto-applying a relation without your approval, amending after merge (that is a continuation), multi-user conflict resolution, budget caps.
- **Deliverables**: state machine events/states (`amend_requested`, `absorbed`, stacked base) with table tests extending the existing 461; `src/pipeline/relate.ts`; spec/test delta in `spec.ts`/`testauthor.ts`; stacked base + rebase in `common.ts`/`children.ts`/`deliver.ts`; dashboard form + CLI flags + tracker commands; `docs/FOLLOWUPS.md` (behaviour table above, as built).
- **Exit criteria (testable)**:
  1. `amend_requested` × every state → the target state in the table above (table tests, 100% of states).
  2. Offline scripted e2e (scripted model, real git, real pi with fake model, synthetic repo): S1 new while X implements → both reach `awaiting_merge` on independent branches; S2 continue while X implements → R stacked on X; X fix-up → R rebased and re-gated; X cancelled → R escalates with the right reason; S3 amend X during implement → worker aborted within 10 s, X back to `test_authoring` with spec v2, unchanged-AC test files byte-identical, new-AC tests added, final branch satisfies v2; S4 amend at `awaiting_merge`; S5 amend after `done` → converted to continuation; S6 relate suggestion overridden by the human → human's choice applied.
  3. **No lost work**: in S2–S4, every commit on X's integration branch from before the follow-up is an ancestor of the final branch unless the approved delta removed the AC it served (git ancestry check in tests).
  4. `kill -9` of the runner mid-implement → restart resumes within 30 s, no duplicate attempts/branches; hard cancel ends pi + containers within 10 s and cleans worktrees.
  5. Live (end of milestone): the 6 **dev** follow-up scenarios through the dashboard against NIM; report pass/fail per scenario vs hand-written ground truth, plus a 1-hour concurrency-2 soak (429 rate reported).
- **Risks**: R4 (race between an amendment and a stage commit; mitigated by applying amendments only under the WO lease, in one store transaction); re-authored tests for changed ACs contradict kept tests (a deterministic check runs the kept tests too); stacked rebases conflict often (escalate, don't auto-resolve); relate suggestion wrong (human confirms; measured as P4 "routed as decided").
- **Parallel (disjoint ownership)**: Lead `src/core/machine.ts`, `src/schemas/**`, `src/store/**`, `orchestrator.ts`, `types.ts` (shared core, done first, ~2 d); A `relate.ts`, `spec.ts`, `testauthor.ts` (delta authoring); B `common.ts`, `children.ts`, `deliver.ts`, `src/vcs/**` (stacked base, rebase, cache lock); C `src/dashboard/**`, `src/intent.ts`, `src/intake/commands.ts` (inputs); D `src/worker/run.ts` abort + `src/sandbox/**` kill (hard cancel) + crash-recovery tests.
- **Offline test**: everything in exit criteria 1–4 runs in `npm test` (scripted model, fake clock). **Live only**: criterion 5.

### M10 — Real stacks and gates  (~9 d, in parallel with M9)
- **Scope**: sandboxed onboarding with baseline run; per-stack image templates (node, python; third only if you name one) generated from `detect`; verified build/typecheck/lint/test detection; **monorepo** package roots (per-package commands, gates run in the touched package); baseline-broken handling end-to-end (never blames candidate; shown in receipt); **flaky quarantine** (baseline test run ×3; flaky tests excluded from blame and reported); real-output fixtures for the red classifier.
- **Non-goals**: java/.NET/etc., auto-fixing broken baselines, images for exotic build systems, characterization-test generation for repos without tests (escalate with a clear reason).
- **Deliverables**: `src/onboard/detect/<stack>.ts` (split from `detect.ts` by lead on day 1), `src/gates/red/<runner>.ts`, `docker/templates/<stack>/`, captured-output fixtures `test/fixtures/red/<runner>/*.txt`.
- **Exit criteria**: onboard + baseline in-container on all eval repos with commands confirmed by a human; seeded-red baseline detected as `baselineBroken`; monorepo fixture with 2 packages gates the right package; red classifier agrees with human labels ≥95% on ≥40 captured real failures per runner; seeded flaky test flagged and not blamed; dev-set yield on the second stack reported and ≥50% of the first stack's, **or** the cause documented.
- **Risks**: dependency variance on real repos (R5), brittle classifier regexes (K7).
- **Parallel**: one agent per stack, each owning its `detect/<stack>.ts`, `gates/red/<runner>.ts`, `docker/templates/<stack>/` and fixtures. **Disjoint from M9** (M9 touches no `src/onboard/**` or `src/gates/**`; `src/sandbox/**` is shared, so M10 only adds templates there, and agent D of M9 owns the runner code).
- **Offline test**: file-list fixture trees for detection; classifier on **captured** real outputs (capture is the only live step, done once, in the sandbox, then committed); flaky/baseline logic with scripted shell. **Live only**: real onboard + baseline + dev-set yield on stack 2.

### M11 — Real delivery and trustworthy intake  (~8 d)
- **Scope**: GitHub only. Push `factory/*` branch + open PR (body = receipt) **only on an explicit human "open PR" action** (dashboard button / `/open-pr` from an allowed user); fork-based PR if no write access; stacked PRs for continuations (R's PR targets X's branch until X merges); read-only CI status on the workpad; real GitHub issue intake against a throwaway repo you own (Jira only if you have a test instance); **fail-closed intake**: `--allowed-users` required (behaviour change from v1, justified by F10); dashboard bearer-token auth (constant-time compare, token never logged, required for any non-loopback bind); tracker write-back limited to workpad + labels.
- **Non-goals**: GitLab/Bitbucket, webhooks, review-comment loop, CI-fix loop, auto-merge.
- **Deliverables**: `src/delivery/github.ts`, `intent open-pr`, dashboard auth, intake hardening, `docs/RUNBOOK-GITHUB.md`.
- **Exit criteria**: against a local bare remote, remote refs are **unchanged until the click** (asserted); a comment from a non-allowed user causes no transition (including `/amend`, `/continues`); dashboard returns 401 without token on a non-loopback bind; live on a throwaway repo: issue → WO → approve → delivery → click → PR with receipt → you merge → WO `done`, plus one `/amend` on the issue mid-run; secrets absent from logs/activity stream (grep over a full run).
- **Risks**: token scope/permissions surprises, rate limits, comment spoofing, outward-facing mistakes (R7).
- **Parallel**: A `src/delivery/**` + CLI; B `src/dashboard/server.ts`+`page.ts` (auth, button); C `src/intake/**`. Disjoint.
- **Offline test**: existing fake-HTTP servers extended with PR endpoints; `file://` bare remote for push semantics; auth tests on the local server. **Live only**: one end-to-end on a throwaway repo, at the end.

### M12 — Acceptance trial on frozen H  (~4 d)
- **Scope**: config frozen and hashed; run H (24 cases + 6 follow-up scenarios) once (rerun only for infra-invalid runs, max 2 sessions total); blind human spot-check of ≥10 PRs; `docs/PHASE2-RESULT.md` with P1–P6 against targets and cost/time as reported figures.
- **Non-goals**: tuning anything after the first H run.
- **Exit criteria**: P1–P6 reported with CIs. Pass/fail is **data for your go/no-go**, not something I get to redefine.
- **Offline test**: none (this is the live trial). The report generator is offline-tested in M7.

---

## 5. Offline vs live, and when live happens

| M | Offline (CI, scripted model / fixtures) | Live only | Live timing |
|---|---|---|---|
| 7 | sandbox shim + hostile fixture, arms A/B/C on synthetic repo, stats, limiter | yield/precision, NIM limits, Docker perf, OpenRouter ping | Arm A checkpoint (day ~5), E0 at end |
| 8 | scripted 429/empty/no-progress/wrong-test/infeasible paths | dev re-run, infeasible set | end |
| 9 | state table, scenarios S1–S6, ancestry, crash/cancel | 6 dev follow-up scenarios, 1 h soak | end |
| 10 | file-list fixtures, classifier on captured outputs, flaky/baseline logic | real onboard+baseline, capture outputs, stack-2 yield | end (capture is first live step) |
| 11 | fake GitHub + bare remote + auth tests | one throwaway-repo end-to-end incl. `/amend` | end |
| 12 | n/a | the trial | whole milestone |

Rule: no live runs during development of a milestone except the listed ones; `npm test` stays free of network and real models (Docker-gated tests auto-skip without Docker).

---

## 6. Dependencies, ordering, deferrals

`M7 → M8 → (M9 ∥ M10) → M11 → M12`. Real dependencies: M8 needs E0's failure taxonomy; M9 needs M8's test-author changes (it re-authors tests for changed ACs, and both touch `testauthor.ts`/`spec.ts`); M10 needs the sandbox; M11 needs M9 (stacked PRs, `/amend` intake) and E0's yield (otherwise delivery polish is wasted); M12 needs everything frozen. M11's dashboard auth (agent B) can start during M10 if M9's dashboard work is merged first.

**Deferred on purpose** (reason): webhooks (polling works, needs a public endpoint); GitLab/Bitbucket (no stated need); review-comment and CI-fix loops (only after P1/P2 hold); deploy; queue fairness/multi-user (single operator); audit-log hash chain (local single-user); hostile-code sandbox (Docker Desktop is not that boundary; stated, not solved); tree-sitter/embeddings (only if E0 shows localization failures); prompt canary CLI and auto-tuning; mini-swe-agent fallback (only if K2/K5 fire and pi is the cause). **Removed** (your decision): cost and wall-time targets, per-WO token caps, budget alerts.

---

## 7. Defaults I will assume unless you object (decisions that are yours)

Not blocking, so not asked via the dialog. Each: default / cost if wrong.

1. **Eval repos and tickets.** Default: 2–3 public OSS repos you pick or I propose (permissive license, suite <2 min in container, no network in tests, ≥100 commits with tests-with-fix, prefer commits <3 months old) **plus your own non-client repos with real tickets if any exist**; commit-message tickets as proxy. *Cost if wrong:* optimistic yield from memorization/proxy tickets; tuning on an unrepresentative distribution (weeks).
2. **Stacks.** Default: node/TS + python required; go optional third. *Cost if wrong:* ~3–4 days of M10 on the wrong stack.
3. **Execution policy.** Default: **all** repo code (including E0 on OSS repos) runs only in Docker (`--network none`); nothing on the host. Alternative: you approve host execution for named OSS repos, saving ~3–4 days at the cost of the F8 risks. *Cost if wrong:* schedule vs. a host incident.
4. **Follow-up relation and interruption.** Default: an explicit relation wins; otherwise the model *suggests*, and you confirm at R's existing spec-approval gate. An approved change **interrupts X's in-flight stage immediately** (its output was computed against the old spec). Alternative: auto-apply high-confidence suggestions, and/or let the running stage finish first. *Cost if wrong:* default = one look per follow-up and some discarded partial work; alternative = a misrouted request silently rewrites the wrong WO.
5. **Delivery and providers.** Default: the factory pushes a `factory/*` branch and opens a PR **only on your click**; add an OpenRouter key with a **$50 total Phase-2 cap** as second provider. *Cost if wrong:* one click per WO; NIM-only means rate limits stretch n≥10 evaluation to days and a single-provider outage or deprecation blocks the phase (R6, K5).

If you want any flipped, say so before M7 starts; Q1 and Q3 change M7, Q4 changes M9.

---

## 8. Risk register (top 8)

| # | Risk | Likelihood | Impact | Mitigation | Early-warning signal |
|---|---|---|---|---|---|
| R1 | Eval contamination / ticket proxy unrepresentative → inflated or misleading yield | High | High | Prefer your own repos + recent commits; manual sufficiency screen; report yield by commit age; real tickets in M11 | Yield on old popular-repo commits ≫ recent/private ones |
| R2 | Yield too low on real repos (models can't, tests/spec wrong, or poor localization) | Med–High | Fatal | E0 first with 3 arms; pre-registered kill criteria; M8 item 5 for localization | Arm A and C both <25% at checkpoint; >30% of failures touch no gold-fix file |
| R3 | False accepts from weak model-written tests | Med | High | Arm B vs ground truth every run; false-accept guard tests; if bad → human-reviewed tests (K4) | Precision <85% on dev |
| R4 | Follow-ups lose or corrupt work: amendment races a stage commit, kept and re-authored tests contradict, stacked rebases conflict | Med | High | Amendments applied only under the WO lease in one transaction; ancestry check in every scenario test; kept tests re-run with new ones; conflicts escalate, never auto-resolve | Any lost-work incident in S1–S6; >1 of 6 dev scenarios escalating on rebase conflicts |
| R5 | Docker Desktop on Windows: slow bind mounts, flaky, memory | Med | Med | Deps baked in image, worktrees on fast disk; K6 fallback to WSL2-native tree | Gate wall time in container >3× host on same repo |
| R6 | Provider drift: NIM 429s/latency, slug changes, 503s; irreproducible results | High | Med | Record model id + date + catalog snapshot per run; limiter; second provider (Q5) | Valid-run rate <95%, 429 >5% |
| R7 | Outward-facing side effects (pushes, tracker comments, anyone-can-approve or anyone-can-amend) | Med | High | Human-click push, fail-closed `--allowed-users` for all commands incl. `/amend`, token auth, throwaway repo first | Any unexpected remote ref/comment/transition in tests or live |
| R8 | Secret/host exposure (child reads parent env; client code on host) | Low–Med | High | Sandbox v0 keeps keys out of containers; containment suite incl. parent-environ read; same-uid `/proc` read **assumed possible on Linux, unverified on this Windows host** | Containment test finds a key; any host write outside data dir |

---

## 9. Kill criteria (pre-registered; evaluated on dev data, never on H)

| # | Trigger | Consequence |
|---|---|---|
| K1 | E0: Arm B yield ≤ Arm A pass rate **and** B's precision not ≥10 pts better | Architecture change: drop spec/test-author as judge; collapse to worker + deterministic gates + review (keep best-of-N only if it helps in A) |
| K2 | E0: Arm C (oracle tests) yield <25% on ≥20 cases | **Model-strategy change, not an architecture fix**: add larger/reasoning open-weight models, narrow product to ticket classes where it works, or stop. Do not proceed to M8+ on hope |
| K3 | E0: Arm C yield ≥ 2× Arm B | Test-author/spec is the bottleneck: M8 targets it; if still ≥1.5× after M8, move the human gate from "approve spec" to "approve/edit acceptance tests" |
| K4 | Precision <70% after M8 | Model-authored tests are not a trustworthy judge: add mutation/hold-out checks; if still <85%, require human test review (new gate) |
| K5 | After M8, no (model, role) has Wilson lower bound ≥0.5 with n≥10 valid runs, or n≥10 infeasible in 24 h on NIM | Add provider/models before M9; second provider becomes mandatory |
| K6 | Sandbox gates >3× slower than host, or flaky | Move worktrees/factory into WSL2-native filesystem (platform change), not more tuning |
| K7 | Red classifier <90% agreement on real captured output | Replace regex classification with structured reporters (junit/JSON) per runner |
| K8 | M9 dev scenarios: any lost-work incident, or <3/6 pass | Stop in-place amendment: a "change" becomes a fresh WO stacked on X's integration HEAD with X cancelled (simpler, no test-delta logic), until the cause is fixed |
| K9 | Any containment-suite failure, or unexpected write to a client checkout | Stop all live runs until fixed; no waivers |

Process kill: if M7 exceeds 15 days or M8 shows no gain after two E0-guided iterations, stop and re-plan with you rather than extend.
