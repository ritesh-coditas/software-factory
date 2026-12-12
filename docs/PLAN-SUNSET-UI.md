# Plan — Sunset UI as the only component source for the factory

Status: **S1–S3, S5 implemented; S0, S4, S6 open** (2026-12-12).
Implementation notes: code in `src/uikit/` (scan, catalog, tool, rules, preflight, onboard), `src/gates/uikit.ts`, tests in `test/uikit.test.ts`.
S0 done (token works; v0.18.2 installed in a scratch dir): the package ships `agents/components/*.md` (props + examples), `agents/rules.md`, `llms.txt` and an ESLint plugin (`no-seal-bypass`, `no-foreign-ui-imports`, ...). The catalog now reads those (473 components on the real package). `pkg/<entry>` subpaths are public, so only deeper paths count as internals. **S4 done**: `intent ui-bootstrap <repo-id> [--version x.y.z]` plans the change deterministically (package.json: kit + missing peers; `.npmrc` registry line, never a token; entry wiring for Next app router and Vite/CRA `createRoot().render`; `renderWithSunset` helper when @testing-library/react is present), commits it as one specific commit on `factory-ui-bootstrap/<repo-id>` in the factory cache, and prints the fetch/diff/merge commands. It never writes your checkout and never pushes. Manual: lockfile (`npm install`), React < 19 upgrades, unknown entry layouts. Still open: **S6** (live run), running the package's ESLint plugin as the per-edit check, confirming `tsc` rejects `className` on the real package (scratch install was still finishing).
Onboard with: `intent onboard <path> --ui-kit sunset [--ui-kit-version 0.18.2] [--ui-kit-enforce strict|warn|off] --setup-env NPM_TOKEN`. Written against branch `feature/factory-floor-reporting` @ 6ca7c17.
Package: `@coditas-ai/sunset-ui` (v0.18.2 at time of writing), private registry `https://npm.therixai.com/`.

## 1. Goal

When a work order needs UI, the pi worker builds it **only from `@coditas-ai/sunset-ui`**. It never hand-rolls a button/dialog/select, never imports another UI kit, and never styles a Sunset component (no `className`, `style`, `asChild`, `render`). If Sunset has no component for a need, the factory **escalates with a named gap** instead of inventing one.

"Crystal clear" means each rule is enforced by **code**, not by asking the model nicely (the factory's principle #1 and #6). A prompt rule is only the first, weakest layer.

## 2. What the code does today (why each change is needed)

| Fact | Where | Consequence |
|---|---|---|
| Workers cannot install packages; the guard blocks `npm i/add/ci/...` | `src/worker/guard.ts` `BASH_DENY` | Sunset must already be in `node_modules` before the worker starts. |
| Dependencies are installed once per base commit in a "golden environment" and linked into each worktree | `src/pipeline/envsetup.ts` | The one place where Sunset is installed and its version fixed. |
| `setupCmd` runs with a **scrubbed env**; only names in `repo.setupEnv` pass through (`NPM_`, `*TOKEN*` are stripped otherwise) | `envsetup.ts:24`, `guard.ts:286` | The private-registry token needs `setupEnv`, or `~/.npmrc`. |
| `.npmrc` is on the context pack's sensitive-name list | `context.ts:105` | Workers never see the token file. Good; keep it. |
| The worker's knowledge of a repo = system prompt + context pack (brief, map, retrieved files) | `worker/prompt.ts`, `pipeline/context.ts` | There is no place yet that tells the model "these are the components that exist." |
| Per-candidate gates: build, typecheck, lint, scope, diff_size, acceptance | `pipeline/gatedefs.ts` | Typecheck already rejects `className` on sealed components (types forbid it). A **new gate** is needed for everything types can't catch. |
| Review = narrow questions (`criteria`, `convention`, `security`, `scope_creep`) | `pipeline/review.ts:27`, `config.ts` `REVIEW_CHECKS` | Add a 5th question for UI-kit compliance. |
| Per-repo config lives in `RepoConfigSchema` | `schemas/index.ts:347` | Add a `uiKit` block. |
| Plan validator rejects whitelist problems; planner prompt in `plan.ts` | `pipeline/plan.ts` | Planner must whitelist the right files and not plan "create Button.tsx". |

## 3. Design: five layers, strongest first

```
                 ┌─ L5 Receipt / dashboard: what version, what was checked ─┐
 L4 Review check (model, cross-family): "does the diff use only Sunset?"     │
 L3 HARD GATE `ui_kit` (code, blocking): scans the candidate's diff          │  enforcement
 L2 Typecheck + Sunset ESLint plugin (already shipped by the package)        │
 L1 Environment: package installed + version-pinned, token handled safely    ┘
 L0 Knowledge: generated component catalog + `sunset` tool + prompt rules      (so the model gets it right first time)
```

### L0 — Knowledge: the worker must know what exists

1. **Catalog generated from the installed package, not hand-written.** New `src/uikit/catalog.ts` reads `node_modules/@coditas-ai/sunset-ui` in the golden env (`package.json` version, `dist/**/*.d.ts` exports, props) and writes `catalog.json`: `{ version, components: [{ name, props, variants, subcomponents, exampleImport }], layoutProps, forbiddenProps }`. A hand-written list rots; the d.ts is the truth for the pinned version. (Unknown: exact d.ts layout of the package. Step M1 is a spike to read it. Fallback: parse the README/docs shipped in the 746 files.)
2. **A read-only `sunset` pi tool** next to `outline` in `guard.ts` (`pi.registerTool(sunsetTool(catalog))`), modes: `list`, `search <need>`, `describe <Component>`. Registered only when the task is a UI task. The model asks "I need a modal" and gets `Dialog, DialogContent, DialogHeader…` with props. Works for read-only explore/scout too.
3. **Short, fixed rule block** (~12 lines, appended to the coder, explorer and test-author prompts only for UI repos; the system prompt stays tiny per `prompt.ts`):
   - Build UI only from `@coditas-ai/sunset-ui`; call the `sunset` tool before writing any UI.
   - Never pass `className`, `style`, `asChild`, `render` to a Sunset component; need spacing/layout → wrap in your own `<div>`.
   - Different look → use a variant/prop; none exists → `submit_result` status `blocked` naming the gap.
   - Never use native `<button> <input> <select> <textarea> <dialog>` where Sunset has an equivalent; never import shadcn/radix/MUI/antd/chakra/headlessui/lucide-style kits or `sonner` directly (use `toast` from Sunset).
   - Import `styles.css` / `base.css` once at the app entry (only the entry-wiring task touches this).
   - Everything that portals must be under `<SunsetProvider>`.
4. **Pin the catalog summary into the context pack** (new section "UI kit" after Conventions, in `context.ts`), size-capped, so the pack stays ≤ the 24k-char cap.

### L1 — Environment: get the package in, safely

1. `RepoConfig.uiKit` (new, optional):
   ```ts
   uiKit: { name: "sunset", package: "@coditas-ai/sunset-ui", version: string /* pinned */,
            registry: "https://npm.therixai.com/", enforce: "strict" | "warn" | "off",
            existingUiPolicy: "leave" | "migrate" /* default leave */ }
   ```
2. **Onboarding** (`src/onboard`): `--ui-kit sunset`. Detects React (peer `react ^19`, `react-dom`, `recharts ^3.8`) in `package.json`; records the Sunset version actually resolved; warns on missing peers or React < 19. Writes nothing into the client repo by itself.
3. **Dependency bootstrap is a deterministic step, not a worker task.** If the repo lacks `@coditas-ai/sunset-ui`, the factory adds it as a separate, human-visible first change ("add Sunset UI dependency": `package.json`, lockfile, project `.npmrc` with only `@coditas-ai:registry=...`, `styles.css`/`base.css` imports + `SunsetProvider` at the entry, `.npmrc` registry line committed) — produced by code from a template, reviewed by the human at the spec/merge gate. Workers can't install and shouldn't.
4. **Token handling (30-day personal token, CI uses the read-only CI account):**
   - Local: user's `~/.npmrc` holds `//npm.therixai.com/:_authToken=...`. Never copied into worktrees, context packs, receipts or logs.
   - Pass-through: `setupEnv: ["NPM_TOKEN"]` for `setupCmd` only (the existing allowlist), with project `.npmrc` using `${NPM_TOKEN}`. The scrubbed worker env still strips it.
   - **Preflight** before building the golden env: `npm view @coditas-ai/sunset-ui@<version> version --registry https://npm.therixai.com/`. On 401/403 fail the work order's first stage with the exact human message "Sunset registry token missing or expired (tokens last 30 days): sign in at npm.therixai.com and update ~/.npmrc", instead of a confusing install failure deep in setup. Add redaction of the token pattern in `src/redact.ts` (verify coverage).
5. **Golden env verification** (`verifyToolchain`): extend so a declared `@coditas-ai/sunset-ui` must resolve inside the environment (same rule already applied to typescript/eslint), and its version must equal `uiKit.version`. Add to the receipt's `toolchain`.
6. `recharts` and `react` are peer deps: the environment check also confirms they resolve to a single copy (Sunset's own requirement).

### L2 — Static checks that already ship with the package

1. **Typecheck gate** already fails on `className`/`style` for sealed components (the types reject them). No work, but add a test fixture proving it.
2. **Sunset ESLint config** `@coditas-ai/sunset-ui/eslint` (ESLint 9 flat config). For UI repos, the factory needs it applied to *changed files* even if the client's own lint config doesn't include it. Approach: `uiKit.lintFile` command = `eslint --no-config-lookup -c <factory-owned sunset.eslint.config.mjs> {files}` run in the worktree as an **additional** per-edit check (`editCheckCmd` today supports one command; chain with `&&`). The worker then sees violations right after each edit (the existing `editDiagnostics` path), which is the cheapest feedback loop.

### L3 — The hard gate: `ui_kit` (new, in `src/gates`)

A pure, deterministic gate (like `scope`, `diff_size`): reads the candidate's diff (`baseSha..HEAD`), only **added/changed lines in `.tsx/.jsx/.ts/.js/.css`**, so pre-existing code is never blamed (same idea as `baseDiagnosticsFor`). Fails when, in added lines:

| Rule id | Violation |
|---|---|
| `foreign-ui-import` | Import from a non-Sunset UI kit (denylist: `@radix-ui/*`, `@mui/*`, `antd`, `@chakra-ui/*`, `@headlessui/*`, `react-bootstrap`, `@mantine/*`, `@nextui-org/*`, `shadcn`-style local `components/ui/*` created in this diff, `sonner`, `react-hot-toast`, …). Denylist lives in config; extendable. |
| `sunset-internal-import` | Deep import from Sunset's `src/`/`dist/` internals instead of the package entry. |
| `sealed-prop` | `className` / `style` / `asChild` / `render` / `classNames` / `wrapperStyle` / `containerClassName` on a JSX element whose tag resolves to a Sunset import. (Resolve via the file's import map, so `<div className>` stays legal.) |
| `native-control` | Native `<button> <input> <select> <textarea> <dialog> <table>…` added when the catalog has an equivalent (list in catalog; `<input type=hidden>` and a `file` input allowed). |
| `handrolled-primitive` | A **new file** whose default/named export looks like a primitive Sunset already has (name matches a catalog component: `Button`, `Modal`, `Dialog`, `Card`…), e.g. `components/Button.tsx`. |
| `css-restyle` | New CSS/Tailwind/`styled`/`css={}` rules targeting `.sn-*` or `[data-slot]` (docs: unsupported and may break on any release). |
| `raw-toast` | `import … from "sonner"`. |

- Implementation: a TS/JSX scanner (line/regex based like `outline.ts`, **because the factory's TypeScript 7 ships no JS compiler API** — noted in `outline.ts` header). Resolve JSX tags to imports with a small import-map pass; add unit tests with real snippets for every rule.
- `enforce: "strict"` → required gate (disqualifies a candidate, `isBlockingFailure`); `"warn"` → optional (ranks lower, shown in receipt). Candidates that fail get the finding text fed back through the existing gate-feedback round (≤K rounds), so models can self-correct with the exact line and rule id.
- Add to `taskGateDefs` / `integrationGateDefs` in `gatedefs.ts` and to the gate-name union; ranking already handles required gates generically.
- **Escape hatch = escalation, not bypass.** A candidate may `submit_result` `blocked` with a `uiGap` note ("no DatePicker range in Sunset"). The orchestrator turns that into the existing escalation (ticket comment + `needs-human`), listing the gap, so the Sunset team can add a variant/prop (their stated policy: "ask for a variant or a prop").

### L4 — Review: one more narrow question

Add `ui_kit` to `REVIEW_CHECKS` (`config.ts`) and `QUESTIONS` (`review.ts`): *"Does the diff build every new UI element from @coditas-ai/sunset-ui, with no styling props, no native controls where Sunset has one, and no other UI libraries? Only judge added UI code."* Included only when `repo.uiKit` is set and the diff touches UI files, so non-UI work orders pay nothing. Findings route to the task that owns the file (existing `routeFindings`).

### L5 — Upstream stages and visibility

1. **Spec** (`spec.ts`): for UI work, add a section "Sunset components to use" mapping each acceptance criterion's UI element → catalog component. Open question if none maps → asked at the spec gate (human decides before any code is written; much cheaper than discovering it in review).
2. **Explore** (`explore.ts` + guard `exploreSubmitTool`): `reuse[]` entries may name `{ path: "@coditas-ai/sunset-ui", symbol: "Dialog" }`; the explore prompt says UI needs map to Sunset components, and `missing` must list needs with no Sunset equivalent.
3. **Plan** (`plan.ts`): planner rule — never plan "create a Button/Modal/Card component"; wiring files (entry, provider) are one dedicated task; the whitelist covers consumer files only.
4. **Test author** (`testauthor.ts`): UI acceptance tests must render inside `<SunsetProvider>` (portal components throw in dev outside it), query by role/label (not Sunset's internal classes or `[data-slot]`), and the harness provides a shared `renderWithSunset()` helper (created once by the bootstrap step) so every test uses the same wrapper. Check jsdom needs for recharts/Radix-style overlays (`ResizeObserver`, `matchMedia`) in the bootstrap's test setup.
5. **Receipt** (`receipt.ts`, `deliver.ts`): record Sunset version, enforce mode, `ui_kit` gate results and any `uiGap`s. **Dashboard** (`dashboard/page.ts`): show "UI kit: Sunset 0.18.2 · strict · 0 violations".
6. **Memory** (`memory.ts`): learnings like "Table needs DataTable wrapper, not `<table>`" accumulate per repo.

## 4. Policy decisions (defaults proposed; confirm or change)

| # | Question | Proposed default | Why |
|---|---|---|---|
| D1 | Repos that already have their own UI kit (shadcn, MUI…) | `existingUiPolicy: "leave"`: new/changed UI in Sunset-enabled repos uses Sunset; untouched existing screens are not rewritten. Migration is a separate, human-approved work order. | A silent rewrite of a client's UI is the opposite of "smallest correct change". |
| D2 | Enforcement default | `strict` for repos onboarded with `--ui-kit sunset`. | You said the harness should **only** target Sunset. `warn` exists for rollout. |
| D3 | Version policy | Pin exact version in `uiKit.version`; upgrades are an explicit human action (Renovate config from the package's `docs/consumer-renovate.json` can open the PR). | A moving catalog invalidates golden envs and test baselines. |
| D4 | Greenfield apps (no repo) | Out of scope for this plan; the factory is brownfield. A "bootstrap a Sunset app" template is a follow-up. | Keeps this change small. |
| D5 | CI token | Read-only CI account via `setupEnv: ["NPM_TOKEN"]`. Personal tokens are never stored by the factory. | From the package's own guidance. |

## 5. Milestones (each shippable, each with tests; order = dependency)

| M | Deliverable | Files (new → *edit*) | Exit check |
|---|---|---|---|
| **S0** | **Spike (½ day, needs a token):** install v0.18.2 into a scratch dir; read the d.ts/exports layout, confirm `className` is rejected by `tsc`, run the package's ESLint config. Decide catalog source. | scratch only | One-page finding added to this doc; answers the 3 unknowns below. |
| **S1** | Config + preflight + env verify: `RepoConfig.uiKit`, `--ui-kit` in `intent.ts`/`onboard`, registry/token preflight with the human error message, `verifyToolchain` + peer checks, token redaction test. | `schemas/index.ts`, `onboard/index.ts`, `intent.ts`, `pipeline/envsetup.ts`, `redact.ts` | Unit tests: expired token → clear stage failure; wrong version → env rejected; token never appears in logs/artifacts. |
| **S2** | Catalog + `sunset` tool + prompt block + context-pack section. | `src/uikit/catalog.ts`, `src/uikit/rules.ts`, `worker/guard.ts`, `worker/prompt.ts`, `pipeline/context.ts` | Test: catalog from a fixture package; tool returns correct props; prompt block present only for UI repos; pack stays ≤ cap. |
| **S3** | `ui_kit` gate + feedback + escalation on `uiGap`. | `src/gates/uikit.ts`, `gates/defs.ts`, `gates/run.ts`, `pipeline/gatedefs.ts`, `pipeline/implement.ts`, `pipeline/escalation.ts` | One test per rule id (violating + clean snippet); pre-existing violations not blamed; strict vs warn ranking test. |
| **S4** | Bootstrap step (dependency + entry wiring + `renderWithSunset` helper) as deterministic template. | `src/uikit/bootstrap.ts`, `pipeline/*` hook before spec approval | On a scratch React repo: bootstrap diff appears for approval; build+typecheck green. |
| **S5** | Upstream + downstream stages: spec section, explore `reuse`, plan rules, test-author rules, review `ui_kit` check, receipt + dashboard line. | `spec.ts`, `explore.ts`, `plan.ts`, `testauthor.ts`, `review.ts`, `config.ts`, `receipt.ts`, `deliver.ts`, `dashboard/page.ts` | Existing suites stay green; new tests for each prompt/section gating on `repo.uiKit`. |
| **S6** | **Live proof** on a real small React repo: 3 UI intents (add a form, add a confirm dialog, add a chart) + 1 deliberate impossible one (needs a component Sunset lacks → must end as an escalation with a named gap). Record in `docs/observations/` like the earlier runs. | `docs/observations/sunset-ui-run1.md` | Pass: 3/3 reach `awaiting_merge` with 0 `ui_kit` violations in the delivery branch; the 4th escalates with `uiGap`, no hand-rolled component. |

## 6. Success measures

1. **0** merged diffs containing a `ui_kit` violation (gate is the proof; spot-check 10 delivery branches by grep).
2. **≥ 90%** of UI candidates pass `ui_kit` on the first or second gate-feedback round (measured from the event log; below this the prompt/catalog is too weak).
3. **100%** of "no equivalent component" cases end as an escalation with a named gap, never as a hand-rolled component.
4. Token never present in: transcripts, receipts, workpad comments, artifacts, worktrees (tested).
5. Non-UI work orders: zero added cost (no extra review call, no extra gate run) — tested by asserting the gate/check list for a repo without `uiKit`.

## 7. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Regex-level JSX scanning misses exotic code (spread props, renamed imports, dynamic components) | Typecheck is the backstop for sealed props; the review check is the second opinion; the gate resolves renamed/namespace imports via the import map. Document the known blind spots in the gate's header like `outline.ts` does. |
| Weak models don't call the `sunset` tool | Pin the catalog summary into the context pack (L0.4) so correctness doesn't depend on tool use; the gate feedback loop corrects the rest. |
| Token expires mid-rollout (30 days) | Preflight message names the fix; golden envs are cached per base commit so an expired token only blocks *new* environments. |
| Package is `UNLICENSED`, private registry | Factory never copies Sunset source into client repos or docs; the catalog stores names/props only and lives in the factory's data dir. Confirm with the Sunset owners that catalog extraction is fine. |
| Sunset lacks a component → pipeline stalls often | That is a feature (gap signal), but track `uiGap` frequency; feed it to the Sunset team as the variant/prop backlog. |
| `recharts`/React peer mismatch in client repos | S1 verifies at onboarding; warn/fail with exact versions. |

## 8. Unknowns to settle in S0 (do not guess)

1. Layout of the published package: where the `.d.ts` live and whether props are readable without TypeScript's compiler API (the factory's TS 7 has none). If not, parse JSDoc/README or ask Sunset to publish a `components.json` manifest (cleanest; small ask for their team).
2. Whether the package's ESLint flat config can run on a client repo that has its own different ESLint setup (version/plugin conflicts).
3. Exact `.npmrc` / env-var shape the registry accepts for CI (`${NPM_TOKEN}` interpolation) so `setupEnv` is enough.

## 9. What this plan deliberately does not do

- Rewrite existing client UI (D1), manage Sunset upgrades automatically (D3), or build greenfield apps (D4).
- Let the model decide when a deviation is acceptable. Deviation = escalation to a human.
