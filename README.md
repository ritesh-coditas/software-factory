# factory — M0: pi worker + guard + model probe, M1: eval harness

Spike for a software factory that runs on **non-frontier (open-weight) models**. M0 answers one question:
*which models can reliably drive a coding agent through our harness, at what cost?* Output = a model shortlist for M1+.

## What's built

| Path | What |
|---|---|
| `src/worker/run.ts` | `runWorker()` — one isolated pi session per task (own agent dir, no user config, in-memory session, tiny system prompt). Returns ground-truth metrics. |
| `src/worker/guard.ts` | `factory-guard` pi extension: write-scope whitelist + protected files, bash denylist, secret-free shell env, repeat/stall detection, old-tool-output elision, result truncation, turn/token budgets, `submit_result` contract. |
| `src/worker/scope.ts` | glob + path-scope logic (also used for the post-run git check). |
| `src/models/registry.ts` | provider/candidate config → pi `models.json`, live catalog fetch, preflight. |
| `src/models/failure.ts` | failure taxonomy → retry / switch-model policy. |
| `src/spike/fixture.ts` | brownfield-style fixture repo + 5 tasks with **hidden tests** (bugfix, feature, multi-file, tool-use, scope discipline). |
| `src/spike/probe.ts` / `report.ts` | model × task × repeat matrix, Wilson CIs, eligibility thresholds, shortlist. |
| `src/spike/mock-server.ts` | OpenAI-compatible fake models (good / malformed / loop / rogue / nosubmit / bigout / envprobe) to verify the harness offline. |

## Run it

```powershell
npm install
npm test                      # 101 tests: unit + real pi sessions + real git repos against the mock endpoint
npm run probe:mock            # whole pipeline offline; NOT an evaluation

# live (PowerShell)
$env:NVIDIA_API_KEY = "nvapi-..."
$env:OPENROUTER_API_KEY = "sk-or-..."
npm run models:list           # live catalogs; confirm/replace ids in config/models.json
npm run probe -- --repeats 3  # ~8 models x 5 tasks x 3 = 120 runs (use --models / --tasks to narrow)
```
Results land in `.factory-runs/<timestamp>/`: `report.md`, `shortlist.json`, `results.jsonl`, and per-run `transcript.jsonl` + `result.json` + the repo.

**Model ids in `config/models.json` are unverified guesses** (slugs change weekly; NIM returns 404 for catalog models not enabled on your key). The probe preflights each candidate and skips missing ones. Keys are read from env vars only — never put them in config.

### Providers
`config/models.json` → `providers`: `nim` (`NVIDIA_API_KEY`), `openrouter` (`OPENROUTER_API_KEY`), `cloudflare` (`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`). Env vars can also go in a gitignored `.env` in the repo root (loaded by `npm run …` / `intent`). A `baseUrl` may reference env vars as `${NAME}`; they are resolved at call time, and a provider whose variable is unset is skipped (`no_key`, naming the variable).

**Cloudflare** serves the same MiniMax model as NIM (`minimax/m3.1-flash`, [docs](https://developers.cloudflare.com/ai/models/minimax/m3.1-flash/)) through its OpenAI-compatible AI REST API, `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1` ([docs](https://developers.cloudflare.com/ai-gateway/usage/rest-api/)). It is a third-party model, so it is paid from **Unified Billing credits** (no free tier; load credits first). The API token needs **Account > Workers AI > Read**. Candidate is `verified: false` until probed.
```powershell
$env:CLOUDFLARE_API_TOKEN = "..."; $env:CLOUDFLARE_ACCOUNT_ID = "<32-hex account id>"
npm run models:list -- --match minimax           # Cloudflare documents no /ai/v1/models list: an error line for [cloudflare] is expected
npm run probe -- --models cloudflare/ --repeats 3   # coding-agent probe on Cloudflare only (a catalog error does not block)
$env:FACTORY_PIPELINE = "config/pipeline.cloudflare.json"          # pipeline roles on Cloudflare MiniMax (reviewer stays nim/nemotron: cross-family rule)
npm run intent -- roles                           # confirm the roles; then `intent run <wo>` / `intent dashboard` as usual
```

Eligibility (see `THRESHOLDS` in `report.ts`): submit_result rate ≥ 80%, pass rate ≥ 50% (excl. discipline task), tool-error rate ≤ 30%, scope violations ≤ 10% of runs, token usage reported. One run is noise: use `--repeats 3+` and read the Wilson interval, not the point estimate.

## M0 → M1 dependency
M1 (replay real tickets) needs from M0: the **shortlist** (don't benchmark models that can't call tools) and `runWorker()`. Collecting M1's ticket set (ticket text + fix commit from client repos) needs nothing from M0 and can start now.

## Findings while building (pi 1.8.0)
- Tool calls with **invalid arguments skip `tool_call` and `tool_result`** hooks. Count calls/errors from `tool_execution_end`, which fires for every call — otherwise the most important weak-model signal is invisible.
- `terminate: true` on `submit_result` ends the run with no extra model call.
- `agent_before_settle` also fires after provider errors; only nudge when `outcome === "completed"` (otherwise a 401 costs an extra request).
- A non-zero bash exit is `isError` but is normal dev-loop signal (failing tests) — not a tool-calling failure.
- Node ≥22: `node --test <dir>` no longer works; fixture uses bare `node --test`.
- Global `core.autocrlf` (Windows default) corrupts revert/diff; fixtures pin `autocrlf=false` repo-locally.
- Fixed prompt overhead with our system prompt ≈ 470 chars (~120 tokens) + tool schemas.

## Known limits (deliberate for M0)
- **Host execution.** Workers run client-repo code as your user. Mitigations in place: secrets scrubbed from the agent shell env, bash denylist, write whitelist. A bash redirect (`echo > file`) can still write out of scope; it is *caught after the fact* via `git status` and reverted + flagged as a scope violation (and fails the task), not prevented. Run as a separate OS user / Docker before pointing at real client repos (v2).
- The bash denylist is a seatbelt, not a sandbox.
- Compaction is off; context relies on elision. Overflow is classified as `context_overflow`.
- `reasoning`/thinking is off by default; per-model thinking params are an M1 tuning knob.
- Cost is `n/a` unless you add `cost` (USD per M tokens) to a candidate.
- pi's `bash` tool needs Git Bash on Windows.

---

# M1 — eval harness (replay mined fix commits)

Plug-and-play on **any local git repo**. No tracker history is needed: it mines *fix commits* from `git log`
(SWE-bench style), uses the commit message as the "ticket", withholds the fix's tests, and judges each model by
running those tests. **Verified offline only** (synthetic repo + scripted mock models); never run on a live model yet.

| Path | What |
|---|---|
| `src/eval/mine.ts` | `listCandidates()` static history filter (no code run) + `collectCases()` fail-to-pass validation. |
| `src/eval/gitutil.ts` | `snapshotRepo()` history-free copy of a commit (via temp index; source repo never touched), `runShell()` scrubbed-env shell. |
| `src/eval/testcmd.ts` | Test-command detection: node (vitest/jest/node:test/mocha/npm), pytest, go, cargo. Else `--test-cmd`. |
| `src/eval/cases.ts` | `EvalCase` zod schema + JSONL I/O, test/doc/manifest path classification, ticket cleaning. |
| `src/eval/run.ts` | `runEval()` model × case × repeat through `runWorker()`; `judge()` applies hidden tests + regression suite. |
| `src/eval/report.ts` | pass@1 with **cluster-bootstrap CI over cases**, any-of-N, cross-model coverage, failure modes. |

```powershell
# 1) what would be mined? (reads git log only, runs nothing)
npm run eval:collect -- --repo C:\path	o
epo --dry-run
# 2) mine + validate 10 cases (RUNS the repo's tests on this machine: only point it at repos you trust)
npm run eval:collect -- --repo C:\path	o
epo --limit 10 [--link-deps | --setup-cmd "npm ci"] [--test-cmd "..."]
# 3) replay on the M0 shortlist (needs API keys)
npm run eval:run -- --cases .factory-evals
epo.cases.jsonl --shortlist .factory-runs\<probe>\shortlist.json --repeats 3
npm run eval:report -- .factory-runs\eval-<timestamp>
```

## How a case is built and judged
1. **Static filter**: non-merge commit; ≥1 added/modified test code file; ≥1 source file (≤4 files, ≤200 lines); no manifest/lockfile change; message ≥15 chars; looks like a fix (`--include-features` relaxes).
2. **Validate (executes code)**: snapshot of the *parent* + the fix's test files must **fail**; snapshot of the *fix* must **pass** the same command. Same tests, same env — only the source differs, so the failure is attributable to the bug. Whole suite at the fix decides if a regression check is enforced.
3. **Run**: worker gets a **single-commit snapshot of the parent** (no history → cannot `git show` the fix), the cleaned commit message as ticket, a whitelist = directories the fix touched (`--scope files` for exact files), existing tests protected.
4. **Judge** (ground truth, model claims ignored): hidden tests written in after the run → targeted command → full suite. `pass` = tests green ∧ no regression ∧ `submit_result` honoured. Patch + transcript kept per run.

## Honest limits
- **Ticket = commit message.** Often terse, sometimes leaks the file/function; hidden tests may assert names the message never states, so some cases are unfair (the report lists cases *no* model solved — inspect those first). Real tickets or LLM-rewritten tickets would be better; not built.
- **Small n.** 10 cases × 3 repeats: repeats of one case are correlated, so the report uses a case-level bootstrap (and shows the naive run-level interval only for contrast). Expect wide intervals.
- **Yield is not guaranteed.** On three real local repos the static filter kept 0–9 candidates of 80–220 commits; the fail-to-pass step then rejects more. `collect` tells you how many it found.
- Collect/eval **execute the repo's own test/setup commands on the host** with API keys scrubbed from the env. Not a sandbox.
- No flaky-test detection (tests run once per side). Timeouts kill the shell, not necessarily its grandchildren (Windows).
- Test-command detection is a heuristic verified only for node:test; vitest/pytest detection is unit-tested for the chosen command, not run end-to-end. Go/Rust run the whole suite as the "targeted" command.
- `any-of-N` is an upper bound on best-of-N (perfect picker), not the real gate-ranked selection (M3).

---

# M2 — core (IN PROGRESS)
Done: `src/schemas/index.ts`, `src/core/machine.ts` (typecheck only, **no tests yet**). Not started: store, vcs, onboard, gates. Details in `docs/HANDOFF.md`; design in `docs/PLAN.md`.
