# Software Factory on Non-Frontier Models — Plan

## Context
Build a "software factory": ticket / feature intent → spec → tests → code → review → verified PR, minimal human touch, top quality.
Hard constraint: no frontier models (Opus/Sonnet/Fable/GPT top tier) — only open-weight via API + NVIDIA NIM.
Research (Multica RE docs in `docs/`, gstack, Symphony, LoopForge, Gas Town, SuperPlane, pi) shows every existing factory puts control flow, verification and "done" judgement in long prose prompts executed by one long agent session → works only with frontier models. Our factory moves that logic into code and shrinks each model call to a small, fresh, checkable job.

## Decisions (from user)
| Topic | Decision |
|---|---|
| Base | **Own thin TypeScript core + pi as coding worker** (Option 1). Borrow patterns as code, fork nothing. |
| Models | Open-weight via OpenAI-compatible APIs (OpenRouter/Together/Fireworks/vendor) + NVIDIA NIM (`https://integrate.api.nvidia.com/v1`) |
| Model strategy | **Best-of-N with tests as judge** (N candidates, ideally mixed families; reviewer different family) |
| Targets | Brownfield client repos, **local git repos** for now |
| Intake | Pluggable: Jira + GitHub Issues adapters + direct intent (CLI/dashboard) |
| Big intents | Decompose to sub-work-orders (human approves), each runs the small pipeline |
| Human gates | Spec(+acceptance tests) approval, PR merge, escalation only |
| Sandbox | Host git worktrees (Multica-style) + mitigations (separate OS user, scrubbed env, no tracker/git tokens in agent env). Docker later. |
| V1 scope | Bug / small feature → verified local branch + PR receipt. Deploy, remote PR hosts, CI-fix loop = v2. |
| UI | Tracker-native workpad comment + small dashboard |

## Design principles (why it runs on weak models)
1. **Code owns control flow** — deterministic state machine; model never picks next step.
2. **Micro-tasks, fresh context** — each task: file whitelist, own acceptance checks, step/token budget.
3. **Factory builds context** — deterministic context pack; pi's <1k-token system prompt; per-role tool allowlist.
4. **Tests judge, not model** — acceptance tests written from approved spec first, must fail on base; candidates ranked by gates.
5. **Structured outputs only** — zod-validated JSON, auto-retry on invalid.
6. **Harness guardrails** — tool-output truncation, stall/repeat detection, budgets, write-scope enforcement (evidence: harness alone 43→72/169 SWE-bench V, same model).
7. **Narrow cross-family review** — one question per reviewer call, JSON verdict.
8. **Failure taxonomy → policy** — retry / switch model / re-plan / escalate.
9. **Own evals** — model×role×N, repeated runs, on replayed historical tickets; cut steps that don't help.
10. **Per-repo memory** — conventions, learnings, past failures feed context packs.

## Pipeline (state machine per WorkOrder)
0. **Onboard repo** (once): detect stack + build/test/lint/typecheck commands, run baseline (record pre-existing failures), repo map (tree-sitter), conventions → `.factory/repo.yml` (Symphony `WORKFLOW.md` idea).
1. **Intake** → WorkOrder (adapter: jira | github | intent).
2. **Triage**: classify bug/feature/module + size. Module → **decompose** into ordered sub-WorkOrders (JSON) → human approve.
3. **Spec** (JSON: problem, Given/When/Then acceptance criteria, out-of-scope, affected areas, open questions). Open questions → ask on ticket. **Gate: human approves spec**.
4. **Context pack** (deterministic: repo map slice, retrieved files via grep/LSP/embeddings, conventions, memory).
5. **Test author** → acceptance tests. Gate: compiles + **fails on base for the right reason**. Tests then locked (write-protected for coders).
6. **Plan** → tasks JSON `{id, goal, files_whitelist, deps, checks}`. Validator: paths exist/plausible, size caps, DAG acyclic.
7. **Implement** each task: **best-of-N** pi workers in separate worktrees, budget each. Per-candidate gates: build, typecheck, lint, targeted tests, scope ⊆ whitelist, diff size. Pick best. None pass → feed gate output back (≤K rounds) → re-plan task → escalate.
8. **Integrate**: full suite + acceptance tests; regressions vs baseline.
9. **Review**: narrow checklist reviewers (criterion met? convention? security? scope creep?) from different model family → `submit_gate_result {pass|rework|fail|human, findings, route}` (LoopForge). Rework edge → step 7 for named task.
10. **Deliver / pre-verify**: rebase on latest base, re-run gates, branch `factory-delivery/<wo-id>` (not `factory/<wo-id>`: it would collide with candidate branches `factory/<wo>/<task>/<cand>`), **PR receipt** (`receipt.md`: spec, gates + outputs, tests, cost, SHA — gstack). Post workpad update to tracker. **Gate: human merges.**

Escalation ladder (Gas Town): budget/K exhausted, spec ambiguity, baseline broken, repeated failure class → ticket comment w/ summary + `needs-human` label.

## Architecture (pnpm monorepo, Node ≥22.19, TS)
New project dir: `C:\Users\Coditas-Admin\Documents\ai\factory`
| Package | Responsibility | Borrowed from |
|---|---|---|
| `packages/schemas` | zod: WorkOrder, Spec, Plan, Task, GateResult, Receipt, Event | LoopForge gate schema |
| `packages/core` | state machine, append-only event log, scheduler (poll + reconcile + backoff), leases, durable terminal reports, orphan recovery | Symphony SPEC, SuperPlane work orders, Multica daemon |
| `packages/store` | SQLite (better-sqlite3 + drizzle) — Postgres later | — |
| `packages/intake` | adapters: `jira`, `github-issues`, `intent`; workpad comment writer; approvals via label/comment | Symphony tracker adapters + workpad |
| `packages/vcs` | local repo cache, per-candidate worktrees, branch naming, leftovers check, rebase/pre-verify | Multica repocache/delivery check |
| `packages/context` | repo map, retrieval, conventions, memory | gstack learnings |
| `packages/worker` | pi SDK wrapper (`@earendil-works/pi-coding-agent`, pinned) + `factory-guard` extension; mini-swe-agent fallback later | pi |
| `packages/gates` | named gates `{cmd, timeout, phase}`, scope check, test-runner adapters, red/green check | Gas Town gates |
| `packages/roles` | short role prompts (triage, decomposer, spec, test-author, planner, coder, reviewer-*) | — |
| `packages/models` | provider registry (NIM, OpenRouter…), role→model routing, cost/token accounting, failure taxonomy | Multica `taskfailure` |
| `packages/eval` | replay historical tickets, matrix runs, metrics | Gas Town `gt-model-eval`, gstack evals |
| `apps/cli` | `factory onboard / intent / run / status / approve / eval` | — |
| `apps/dashboard` | Fastify + light UI: work orders, events, gates, costs, transcripts | — |

### `factory-guard` pi extension (key file)
- `tool_call`: block writes outside `files_whitelist` + protected files (acceptance tests, lockfiles, CI config); block destructive commands.
- `tool_result`: truncate/elide large & old outputs.
- `turn_end`: stall/repeat detector, step + token budget, quick typecheck on touched files.
- Registered tool `submit_result` (schema-validated); `agent_end` without it = failure (gstack Stop-hook contract).
- Env scrubbed: no tracker/git/cloud tokens.

## Milestones
- **M0 spike (≈1 wk)**: pi SDK in-process on Windows w/ NIM + OpenRouter; tool-calling reliability of 4–6 candidate models (Qwen3-Coder, GLM, Kimi K2, DeepSeek, Nemotron, Devstral); minimal guard. Output: model shortlist.
- **M1 eval harness**: 20–30 historical tickets from 1–2 client repos (ticket text + fix commit; hidden tests from fix). Metrics: pass@1, best-of-N pass, cost, tokens, wall time; 3 repeats.
- **M2 core**: schemas, store, state machine, local VCS, onboarding, gates.
- **M3 pipeline**: spec → tests → plan → best-of-N implement → integrate → review → receipt, via `intent` CLI.
- **M4 intake + UI**: Jira + GitHub Issues adapters, workpad, approvals, dashboard.
- **M5 decomposition**: module intents → sub-work-orders.
- **M6 hardening**: failure policies, repo memory, prompt replay/canary.
- **v2**: remote PR hosts (GitHub/GitLab/Bitbucket), CI-fix + review-comment loops (capped), deploy + post-deploy checks, Docker per task, native merge queues.

## Verification
- Unit: state machine transitions, schema validation/retry, scope checker, red/green gate, budget/stall detector (fake pi sessions).
- Integration: fixture repo (small TS + Python apps) with seeded bug tickets → end-to-end to receipt.
- Eval gate per milestone: best-of-N pass rate on historical ticket set beats single-shot baseline; track cost/ticket; no regression across prompt changes.
- Manual: run one real client bug ticket end-to-end; human reviews receipt + branch.

## Risks
- Host execution of client code (security) → mitigations above, Docker in v2.
- Weak tool calling on some models → M0 filter; mini-swe-agent fallback.
- Brownfield repos lacking tests/broken baseline → onboarding flags; characterization tests step.
- pi churn → pin version, wrap behind `worker` interface.
- Eval noise → repeated runs, confidence intervals.
