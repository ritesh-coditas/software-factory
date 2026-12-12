# Software Factory

An autonomous software factory that runs on **open-weight / non-frontier models**. You describe a change in plain
language (an *intent*); the factory turns it into a **work order** and walks it through a fixed pipeline:

```
intent -> triage -> spec -> (you approve) -> acceptance tests -> explore -> plan -> build -> review -> deliver -> (you merge)
```

It produces a branch plus a human-readable **receipt** (what was asked, what proves it, what it cost, how to merge).
**The factory never merges. You do.** Two things always wait for a human: the spec, and the final merge.

You drive it from a **web dashboard** or from the **`intent` command line**. Both do the same things.

- [1. Requirements](#1-requirements)
- [2. Install](#2-install)
- [3. Configure LLM keys](#3-configure-llm-keys)
- [4. Choose which models do which job](#4-choose-which-models-do-which-job)
- [5. Start the dashboard](#5-start-the-dashboard)
- [6. Set up a job (onboard a repo, create an intent, run it)](#6-set-up-a-job)
- [7. The same thing from the command line](#7-the-same-thing-from-the-command-line)
- [8. Where files and logs go](#8-where-files-and-logs-go)
- [9. Secrets and safety](#9-secrets-and-safety)
- [10. Troubleshooting](#10-troubleshooting)
- [11. Command reference](#11-command-reference)
- [12. Development](#12-development)

---

## 1. Requirements

| Need | Notes |
|---|---|
| **Node.js 22.19 or newer** | `node --version` |
| **Git** | On Windows install *Git for Windows*; the agent's `bash` tool needs **Git Bash**. |
| **An LLM provider key** | At least one of: NVIDIA NIM, AWS Bedrock, Cloudflare Workers AI, OpenRouter. See section 3. |
| **A local git repo to work on** | The repo you want the factory to change. It must be a normal git checkout on this machine. |
| The repo's own toolchain | If the repo is a Node project, `npm`/`pnpm`/`yarn` must work. The factory installs dependencies itself in a separate environment. |

## 2. Install

```powershell
git clone <this repository's url> software-factory
cd software-factory
npm install
npm test          # optional: runs the whole suite offline against a mock model server
```

## 3. Configure LLM keys

Keys are read **from environment variables only**. They are never written into config files, the database, logs or
receipts. The config files only contain the *name* of the variable (for example `NVIDIA_API_KEY`).

### 3.1 Put the keys in a `.env` file (recommended)

```powershell
copy .env.example .env      # Linux/macOS: cp .env.example .env
notepad .env                # fill in the provider(s) you use
```

`.env` is git-ignored and is loaded automatically by `npm run intent ...`. Variables already set in your shell win over
the file. You can also set a key for one terminal session only:

```powershell
$env:NVIDIA_API_KEY = "nvapi-..."          # PowerShell
export NVIDIA_API_KEY="nvapi-..."          # bash / zsh
```

### 3.2 Which variables each provider needs

| Provider | Variables | Where to get it |
|---|---|---|
| **NVIDIA NIM** | `NVIDIA_API_KEY` | https://build.nvidia.com, then Profile, then API Keys |
| **AWS Bedrock** | `AWS_BEARER_TOKEN_BEDROCK` and `AWS_REGION` (for example `ap-south-1`) | AWS console, Bedrock, API keys. The model must be enabled in that region. |
| **Cloudflare Workers AI** | `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` | Token needs *Account > Workers AI > Read*. Third-party models are paid from Unified Billing credits, so load credits first. |
| **OpenRouter** | `OPENROUTER_API_KEY` | https://openrouter.ai/keys |
| **Therix token server** (`therix`) | `THERIX_API_KEY` (team token, starts with `llm_`) | Handed out by the event organizers. OpenAI-compatible, base URL `https://tokens.therixai.com/v1` (set in `config/models.json`), model `qwen3-coder-next`. |

You only need the provider(s) that your chosen pipeline file uses (next section).

### 3.3 Check that it works

```powershell
npm run intent -- roles        # shows each role, its models and whether a key is missing
npm run models:list            # live model catalogue per provider (confirms the key is accepted)
```

`roles` prints a warning naming the missing variable if a role has no usable model. Fix that before running anything.

## 4. Choose which models do which job

The pipeline has **roles** (triage, spec, testAuthor, planner, coder, scout, reviewer, explorer). A **pipeline file** in
`config/` maps every role to one or more models. Select one with `FACTORY_PIPELINE` (put it in `.env`, or set it in the shell).

| File | Models | Keys needed |
|---|---|---|
| `config/pipeline.json` (default when `FACTORY_PIPELINE` is unset) | GLM-5 on Bedrock; reviewer `gpt-oss-120b` | `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION` |
| `config/pipeline.live.json` | MiniMax M3.1 Flash on NIM; reviewer Nemotron | `NVIDIA_API_KEY` |
| `config/pipeline.minimax.json` | MiniMax on NIM; reviewer on Bedrock | `NVIDIA_API_KEY`, `AWS_*` |
| `config/pipeline.glm5.json` | GLM-5 on Bedrock, agentic spec/test authoring | `AWS_*` |
| `config/pipeline.cloudflare.json` | MiniMax on Cloudflare; reviewer Nemotron on NIM | `CLOUDFLARE_*`, `NVIDIA_API_KEY` |
| `config/pipeline.cloudflare-free.json` | Free Cloudflare models only | `CLOUDFLARE_*` |
| `config/pipeline.therix.json` | qwen3-coder-next on the therix server (long timeouts: about 12-15 tokens/s); reviewer `gpt-oss-120b`; fallback GLM-5 then `gpt-oss-120b` on Bedrock | `THERIX_API_KEY`, `AWS_*` |

```powershell
$env:FACTORY_PIPELINE = "config/pipeline.live.json"     # or FACTORY_PIPELINE=... in .env
npm run intent -- roles                                  # confirm
```

Rules worth knowing:

- The **reviewer must be a different model family** from the coder. A reviewer of the coder's family is dropped.
- To use a different model, copy a pipeline file, change the `provider` and `id` of a role, and point `FACTORY_PIPELINE` at it.
  Providers and model ids are defined in `config/models.json` (`providers` and `candidates`). Run `npm run models:list` to see valid ids.
- Other knobs in a pipeline file: `bestOfN` (candidates per task), `maxFixRounds`, timeouts, `worker.maxTurns`.
- `fallback` (optional): models tried, in order, when a call fails at the provider (bad key, unknown model, an outage that
  outlasts the retries). Models whose key is not set are skipped. Not used for the reviewer.

**Switching from the dashboard.** The **Config** page (`npm run dev`) lists the presets (every `config/pipeline*.json`), a
model per role, and the fallback chain, and marks each model whose key or region is missing. Picking a preset or a model
saves it in `<data dir>/model-settings.json`. That setting takes priority over `FACTORY_PIPELINE`, applies from the next stage of running
work orders, and is used by CLI runs on the same data dir. **Reset all** deletes it.

## 5. Start the dashboard

```powershell
cd software-factory
npm run dev
```

`npm run dev` starts the dashboard **with controls on** (`--actions`): onboard repos, create intents, approve, run, merge.
Open the URL it prints (default **http://127.0.0.1:4317**). Leave the terminal open; **Ctrl+C** stops it.
Port taken? Set `FACTORY_DASHBOARD_PORT=4411` in `.env` (or run `npm run intent -- dashboard --port 4411 --actions`).

| Flag | Meaning |
|---|---|
| `--port N` | Port to listen on (default 4317). Pick another if it is busy. |
| `--actions` | **Required to do anything.** Without it the dashboard is read-only: no onboarding, no new intents, no run, approve or reject. The header shows *controls enabled* when it is on. |
| `--concurrency 1-8` | How many work orders run at the same time. Start with 1. |
| `--data-dir <dir>` | Use a different data folder (see section 8). |

The dashboard only listens on `127.0.0.1` (your machine). Restart it after pulling new code, because it loads code once at startup.

### The screens

| Screen | What it is for |
|---|---|
| **Overview** | Counters, what needs you, pipeline funnel, model usage and spend. |
| **Work orders** | Board / Modules / Table view of every work order. Click one to open it. |
| **Work-order detail** | Spec, tests, attempts, transcripts, receipt, and the Approve / Reject / Resume / Cancel buttons. |
| **Runner** | Pause, Run all ready, Stop all, and the concurrency setting. |
| **Live log** | Everything happening right now, with filters (level, source, search). |
| **New intent** | Create a work order. |
| **Repos** | Onboard repositories. |
| **Config** | Which models each role uses (read-only). |

## 6. Set up a job

A *job* is: one onboarded repo plus one intent. Do the steps in order.

### Step 1: onboard the repo (once per repo)

Dashboard: **Repos**, then fill in the form, then **Onboard**.

- **Path**: absolute path of the local git repo, for example `C:/work/my-app`.
- **Repo id** (optional): a short name you will pick later. Defaults to the folder name.
- **Ref** (optional): branch or commit to base work on. Default is the tip of the default branch.
- **Link node_modules**: leave the default unless you know you want to share your own install.
- **Override commands** (optional): build, typecheck, lint and test commands. They are detected automatically.
- **Run baseline**: leave **off** at first. Onboarding by default only *detects* the stack and commands; nothing from
  the repo is executed. Turning the baseline on runs the repo's own setup, build and tests on your machine, so only do
  it for repos you trust.

After onboarding, the result shows the detected stack and test command and any warnings. Fix warnings by re-onboarding
with explicit commands (the *Override commands* section).

### Step 2: give the repo some context (optional but helpful)

A short *brief* about the repo (conventions, how to run things, what not to touch) improves results:

```powershell
npm run intent -- brief <repo-id> --file brief.md
npm run intent -- brief <repo-id> --show
```

### Step 3: create an intent

Dashboard: **New intent**.

- **Repo**: the one you onboarded.
- **Title**: one line.
- **Intent**: describe the bug, feature or module in plain language. Say *what* and *why*, name screens/files if you
  know them, and give examples of expected behaviour. Large intents are split into smaller work orders after triage.
- **Run immediately**: starts it right away. Leave it off to review first and start from **Runner**.

Click **Create**. A work order appears under **Work orders**.

### Step 4: let it run and answer the human gates

The factory moves the work order through these states. Four of them are waiting for **you**:

| State | Who acts | What you do |
|---|---|---|
| `created`, `triage` | factory | Classifies bug / feature / size. |
| `awaiting_decomposition_approval` | **you** | A big intent was split into sub-work-orders. Approve to continue or reject with feedback. |
| `spec_drafting` | factory | Writes a spec with acceptance criteria. |
| `awaiting_spec_approval` | **you** | Read the spec. **Approve**, or **Reject** with feedback (feedback is required) and it is redrafted. |
| `test_authoring` | factory | Writes acceptance tests that must fail before the change. |
| `exploring`, `planning` | factory | Reads the code, then plans small tasks with file whitelists. |
| `implementing`, `integrating` | factory | Builds, then runs the full suite and the acceptance tests. |
| `reviewing`, `delivering` | factory | Independent review, then creates a branch and a receipt. |
| `awaiting_merge` | **you** | Open the work order: its **Merge guide** shows where the branch is, the changed files, the diff and copy-paste steps. Merge it into your own clone, then click **Mark merged** (it checks the merge is really in your local default branch). Or **Reject merge** with feedback. |
| `escalated` | **you** | The factory is stuck; the reason is shown. Fix the cause, then **Resume** (optionally choose the state to resume to) or **Cancel**. |
| `done`, `cancelled`, `split`, `absorbed` | none | Finished. |

Watch progress in **Live log** (tick *this work order only* to focus) and in the work order's **Transcripts**.
Nothing is merged for you: the delivered branch is named `factory-delivery/<work-order-id>`.

#### Where the code is, and how it reaches your repo

| Place | Path | Written by |
|---|---|---|
| Your clone | the path you onboarded | **you only** (the factory only reads it) |
| Factory cache clone | `<data-dir>/cache/<repo-id>` | the factory: its private copy; holds `factory-delivery/<wo>` |
| Worktrees | `<data-dir>/work/<wo>/...` | the factory's coders: scratch folders, removed after delivery |

The factory reads your default branch into the cache, builds and tests in worktrees, then places the finished work on
`factory-delivery/<wo>` **in the cache**. You fetch that branch into your clone, merge it there (or push it and open a
pull request, then pull the merge into your local default branch), and click **Mark merged**. Never merge inside the
cache or a worktree: the cache's default branch is reset to yours on every refresh.

Merge **before** clicking Mark merged: tasks that depend on this one start from your local default branch, so recording
a merge that did not happen makes them build on code that lacks it. Mark merged refuses in that case (merge, squash
and rebase merges are recognised); if you merged with your own edits, confirm the override (`intent merged <wo> --force`).

### Step 5 (optional): import tickets instead of typing intents

```powershell
npm run intent -- sync --repo <repo-id> --github owner/name --token-env GITHUB_TOKEN --watch 60
```

This pulls issues from GitHub (or Jira with `--jira-url` and `--jira-project`) as intents. The token is read from the
environment variable you name with `--token-env`.

## 7. The same thing from the command line

```powershell
npm run intent -- onboard C:/work/my-app --repo-id my-app
npm run intent -- repos
npm run intent -- new --repo my-app --title "Add CSV export" --intent "Users can export the bills table as CSV ..."
npm run intent -- status                       # list work orders
npm run intent -- run <wo-id>                  # advance until a human gate or the end
npm run intent -- show <wo-id> --events        # details
npm run intent -- approve <wo-id>              # spec / decomposition gate
npm run intent -- reject <wo-id> --feedback "Also cover empty tables"
npm run intent -- merged <wo-id>               # after YOU merged the branch
npm run intent -- resume <wo-id> --to <state>  # after fixing an escalation
npm run intent -- cancel <wo-id> --reason "no longer needed"
```

Exit codes: `0` ok, `1` runtime error or the run stopped on an escalation, `2` usage error.

## 8. Where files and logs go

Everything the factory writes lives in one **data directory**, never inside this repo:

| OS | Default |
|---|---|
| Windows | `%LOCALAPPDATA%\software-factory` (or `C:\factory-data` if that path contains a space) |
| Linux / macOS | `~/.local/share/software-factory` |

Change it with `--data-dir <dir>` or the `FACTORY_DATA_DIR` variable.

| Path inside the data directory | Contents |
|---|---|
| `factory.db` | Work orders, events, artifacts and attempts (SQLite). |
| `logs/activity.jsonl` | **The live log**, one JSON entry per line. This is what the **Live log** screen shows. |
| `logs/activity-<timestamp>.jsonl` | Older logs. When `activity.jsonl` passes 20 MB it is renamed to a timestamped file **in the same folder**. Logs are never overwritten or deleted. |
| `transcripts/<work-order-id>/` | Full agent conversations per run. |
| `recordings/` | Recorded model prompts, for debugging and replay. Disable with `FACTORY_RECORD_DIR=off`. |
| `floor/` | Factory Floor reporting: `state.json` (totals), `usage.jsonl` (token ledger), `floor.log` (rejections and errors, no token). |
| `repos/`, `cache/`, `work/`, `envs/` | Repo caches, per-task git worktrees and prepared build environments. Safe to delete when nothing is running. |

The Live log screen shows the latest 5,000 entries; the files hold everything. **Download .jsonl** exports what is on screen.

## 9. Secrets and safety

- **Keys are never stored or logged.** They live in your environment or `.env`; config files hold only variable names.
- **Redaction.** Before anything is written or served, text goes through one shared redactor (`src/redact.ts`). It masks
  the *values* of secret-looking environment variables (names containing KEY, TOKEN, SECRET, PASSWORD, CREDENTIAL, AUTH,
  COOKIE or SESSION), provider key shapes (`sk-`, `nvapi-`, `ghp_`, `AKIA`, JWTs, private keys), `Bearer` tokens and
  `key=value` pairs. It is applied to the **activity log, worker transcripts, recorded prompts, receipts, escalation
  reports and every dashboard API response**.
- Redaction is a safety net, not a licence to paste secrets into intents. Do not put real keys in an intent or a repo brief.
- **The agent's shell has no secrets.** Worker processes run with a scrubbed environment, a write whitelist per task and
  a command denylist. This is a seatbelt, not a sandbox: workers still execute the target repo's code **as your user**.
  Only point the factory at repos you trust, and prefer a separate OS user or container for anything sensitive.
- **The dashboard is local only** (`127.0.0.1`) and rejects requests with a foreign `Host` header. State-changing calls
  need a custom header, so another website cannot trigger them from your browser.
- The factory **never merges** and never pushes to your main branch.

## Factory Floor reporting (buildathon)

The factory can report its progress to the buildathon's **Factory Floor** big screen. It is **off** until you set two
environment variables; with them unset nothing is sent, nothing changes.

```
FACTORY_URL=http://SERVER:8787        # the server address the organisers give you (no /v1/events)
FACTORY_TOKEN=ft_...                  # your team token. Environment or .env only (.env is git-ignored). Never logged or written to disk.
FACTORY_REPO_URL=https://github.com/<org>/<repo>      # shown as the `repo` link
FACTORY_DEPLOY_URL=https://<your-live-app>            # optional: gives the tile a LIVE badge, set it only when it really is live
```

**Run it.** `npm run intent -- dashboard --actions` (or `run`, `run-ready`, `sync`) starts the reporter by itself. To keep
the heartbeat going while you wait at a human gate with nothing running, use a long-lived process: the dashboard, or in a
spare terminal `npm run intent -- floor`. Only one process per data directory sends; the others stay passive.

**What is sent, and where each number comes from** (all derived from the factory's own records; a field that cannot be
derived is left out, never estimated):

| Field | Source |
|---|---|
| `stages` | Our 13 steps: triage, decompose_approval, spec, spec_approval, tests, explore, plan, implement, integrate, review, deliver, merge_approval, done (`src/reporting/payload.ts`). Sent at start of every reporter run. |
| `stage`, `status` | The state of the work order being worked on. `working` = a runner holds its lease; `waiting_on_human` = a spec/split/merge approval, or nobody is running it; `blocked` = escalated (the reason goes in `now`). Sent immediately when either changes. |
| `now` | Stage description + work order title, redacted, e-mail/phone-like text removed, max 200 chars. `FACTORY_FLOOR_HIDE_TITLES=1` shows the work order id instead of the title. |
| `progress` | Plan tasks merged / planned tasks. A work order with no plan yet counts as 1 task. |
| `tests` | Parsed from the output of the last recorded test run (vitest, jest, node:test, pytest). Left out if the output is not recognised. |
| `agents_active` | Work orders with a live lease in a model stage, or the number of coder sessions marked running. |
| `human_interventions` | Events recorded with actor `human` (CLI, dashboard, tracker sync) since reporting began. Automated steps are `system`/`model` and are never counted. Persisted with a cursor, so restarts neither reset nor double count. |
| `usage` | Running totals from the real model calls (`src/reporting/index.ts` wraps the JSON-stage LLM client and the pi coding agent): provider token counts, cache reads (agent sessions only), cost only where the model has a price in `config/models.json`. |
| `heartbeat` | Every 60 s from a **worker thread**, so a long blocking gate run in the main thread cannot silence it. |

**Finishing is compulsory and manual.** The first `done` the server receives sets your finish time, so the factory never
guesses. When the whole run is really finished, run once:

```
npm run intent -- floor done [--message "Load planner shipped"]
```

It refuses while work is still running, blocked, or waiting on a person (other than the final merge), or if nothing was
delivered (`--force` overrides). It retries until the server answers 202, then everything stops sending.

Other commands: `intent floor status` (totals, done state, last log lines) and `intent floor reset --yes` (forget all
reported totals and start a new run from zero). Rejections (400/401) are logged locally in `<data dir>/floor/floor.log`.
The limit is 30 messages a minute for the whole team: this process stays at or below 20 (`FACTORY_FLOOR_MAX_PER_MIN`) and
merges rapid updates.

## 10. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `EADDRINUSE ... 4317` | Port is taken. Set `FACTORY_DASHBOARD_PORT=4411` in `.env`, or use `--port 4411`. |
| PowerShell: `npm run intent -- ... --port 4411` says *unexpected argument* | Windows PowerShell drops the `--`. Quote it (`npm run intent '--' dashboard --port 4411`) or run `npx tsx src/intent.ts dashboard --port 4411`. |
| **Mark merged** is refused | The branch is not in your local default branch yet. Merge it (or pull the merged pull request), click **Check again** in the Merge guide, then Mark merged. |
| Header says **read-only** | You started without `--actions`. Restart with it. |
| `roles` warns about a missing variable | The pipeline file needs a key you did not set. See section 3.2. |
| Many `429` errors in the log | The provider is rate limiting. Lower `--concurrency`, or switch pipeline file (section 4). |
| New screens or fixes do not show | The dashboard loads code once. Stop it with Ctrl+C and start it again. |
| Work order is `escalated` | Open it, read the reason, fix the cause (repo, key, spec), then **Resume**. |
| Build or tests fail on a repo that works for you | Re-onboard with explicit `--build-cmd`, `--test-cmd`, `--setup-cmd` (or the *Override commands* section). |
| `bash` not found on Windows | Install Git for Windows and make sure Git Bash is on `PATH`. |
| The run died when you restarted the dashboard | Restarting stops running work. Open the work order and use **Resume**, or **Run all ready** on the Runner screen. |

## 11. Command reference

Run `npm run intent` with no arguments for the live list. Global option: `--data-dir <dir>`. `--by <name>` records who acted
(default: your OS user name).

| Command | Purpose |
|---|---|
| `onboard <path> [--repo-id id] [--ref ref] [--setup-cmd c] [--build-cmd c] [--typecheck-cmd c] [--lint-cmd c] [--test-cmd c] [--link-deps] [--baseline --yes-run-client-code]` | Register a repo. `-` disables a command. |
| `repos` | List onboarded repos. |
| `brief <repo-id> [--show \| --file f \| --clear]` | Repo notes given to the models. |
| `roles` | Show roles, models and missing keys. |
| `new --repo <id> --title <t> (--intent <text> \| --intent-file <f>)` | Create a work order. |
| `relate <wo> --relation new\|amend:<wo>\|continue:<wo>` | Say how a follow-up relates to earlier work. |
| `run <wo> [--max-steps N] [--stop-at <state>]` | Advance a work order. |
| `run-ready [--parent <wo>] [--max N]` | Run everything that is ready. |
| `status [<wo>] [--json]`, `show <wo> [--events --artifacts --attempts --json]`, `children <wo>` | Inspect. |
| `approve <wo>`, `reject <wo> --feedback "..."` | Spec / decomposition gate. |
| `merged <wo> [--sha s] [--force]`, `reject-merge <wo> --feedback "..."` | Merge gate (`merged` checks the branch is in your local default branch). |
| `resume <wo> [--to state] [--note n]`, `cancel <wo> [--reason r]` | Recover or stop. |
| `dashboard [--port N] [--actions] [--concurrency 1-8]` | Web UI. |
| `sync --repo <id> (--github o/n \| --jira-url u --jira-project K) --token-env VAR [--watch s] [--run]` | Import tickets. |
| `floor [start \| status \| done [--message m] [--force] \| reset --yes]` | Factory Floor reporting (see above). Needs `FACTORY_URL` + `FACTORY_TOKEN`. |

## 12. Development

```powershell
npm run typecheck     # tsc --noEmit
npm test              # vitest, fully offline (mock model server, real temporary git repos)
```

Source layout: `src/pipeline` (stages), `src/core` (state machine), `src/store` (database), `src/dashboard` (server and UI),
`src/worker` (sandboxed agent sessions), `src/gates` (build, test and lint gates), `src/models` (provider config),
`src/redact.ts` (secret redaction). Design notes and the original model evaluation harness are in `docs/`
(`docs/PLAN.md`, `docs/DEVELOPMENT.md`).
