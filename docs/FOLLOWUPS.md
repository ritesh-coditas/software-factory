# Follow-up requests while a work order is in flight

Status: built 2026-12-12 (M9-lite). Code: `src/pipeline/followup.ts` plus small hooks in the stages listed below.
Plan with research notes: `~/.claude/plans/pasted-content-id-5e56-i-want-witty-axolotl.md`.

## What it does
You can submit a new request R while another work order X of the same repository is running. The factory decides how
R relates to X and re-plans without losing X's committed work:

| Relation | Meaning | What happens |
|---|---|---|
| `new` | independent of everything in flight | R runs as a normal work order, concurrently with X |
| `amend` | R changes / corrects / extends / narrows what X delivers (same feature) | X gets the amendment and goes back to spec drafting; R ends `absorbed` |
| `continue` | R is a next step that needs X's (unmerged) result | R drafts its spec at once, then waits until X is delivered and builds on X's branch |
| `duplicate` | R asks for nothing X does not already do | R ends `absorbed` |

## Who decides (code owns control flow)
1. An explicit relation wins: `intent new ... --relation new|amend:<wo>|continue:<wo>` (default `auto`), the dashboard's
   "Relates to" field, or later `intent relate <wo> --relation ...`.
2. Otherwise the first thing R's triage does is ONE JSON call (`relate`, triage model) over the in-flight work orders of
   the repo (created earlier, not terminal): title, intent, state, spec criteria, affected/new files, plan tasks and the
   files already committed on each one's integration branch. It returns relation, target, confidence, reason, evidence.
3. Code validates: the target must be one of the candidates; confidence below 0.6 (0.8 for duplicate) means `new`, which
   touches nothing. Nothing in flight means `new` without a model call. Children of an approved decomposition are always new.
4. The result is stored as the `relation` artifact on R and shown by `intent show` (with the model's suggestion when code
   overrode it). The human check for an amendment is X's own spec gate (the redrafted spec shows which criteria are new).

## Amend, step by step
- `applyAmendment`: append to X's `amendments` artifact, then `amend_requested` (version-checked, retried on conflict,
  idempotent per R). Machine: every state from `spec_drafting` to `awaiting_merge`, and `escalated`, go to
  `spec_drafting`; `created` / `triage` stay; `awaiting_decomposition_approval` goes back to `triage`. Spec and test
  loop counters reset; an escalation is cleared. Terminal states cannot be amended: a merged X turns R into a
  continuation (its change is on the default branch), a cancelled X turns R into `new`.
- **Interrupt**: X's runner watches its work order every 3 s while a stage runs. On a change it aborts the stage: every
  worker session of that stage gets the abort signal (`session.abort()` at the next safe point, failure `aborted`), the
  implement stage starts no further candidate and runs no gates on an aborted one. The stage's late result hits the
  version check and is discarded; the runner keeps its lease and carries on from `spec_drafting`.
- **Spec redraft**: the spec stage gets the approved spec plus the amendment ("keep unchanged criteria word for word"),
  and reads the tree at X's integration head (files X created exist). `remapSpecIds` matches criteria by normalised text
  against the approved spec: unchanged ones keep their ids, changed/new ones get ids after the highest approved one, the
  rest are removed. Stored as `spec_delta`; `intent show` marks criteria `[new]` / `[kept]`.
- **Tests (delta mode)**: no reset to base. On the integration head: test files whose criteria were all removed are
  deleted (committed first), files mixing kept and removed criteria must be edited (checked by `mixedFileProblems`),
  other locked tests stay untouched, and new files are written only for the added criteria, red on the code as it is now.
  The new locked set is kept + edited + new files; its command runs all of them.
- **Explore / plan (delta mode)**: explore maps only the added criteria; plan covers added (and removed = "undo")
  criteria against the integration head, sees the merged tasks, and its task ids continue after them, so the implement
  ledger keeps the merged tasks (still ancestors) and runs only the new ones.
- Fix-ups ignore failure events older than the last validated plan; fix-up whitelists and the review scope use every
  task of every validated plan version.

## Continue, step by step
- R's `relation` says `continue X`. R may triage, draft its spec (with X's spec as context) and reach its spec gate at once.
- From test authoring on, R is blocked until X is `awaiting_merge` or `done` (`continuationStatus`; `runWorkOrder` stops
  with `blocked`, `run-ready` skips it). If X is cancelled/absorbed, R escalates and says to run `intent relate`.
- `pinBase` stacks R on X's head (delivery branch when awaiting merge, else integration head; default tip when X is merged)
  and re-stacks while R has no acceptance tests. The golden environment is reused when no manifest/lockfile changed.
- Delivery: `rebase --onto <X's newest head or the default tip> <stack point>` replays only R's commits; the receipt says
  "merge X first". Conflicts escalate (never auto-resolved).

## Concurrency
Several runners may drive different work orders of one repo. `refreshRepoCache` and golden-environment builds hold a
cross-process lock (`src/vcs/lock.ts`, `<path>.lock`, stale after 20 min).

## Not done (yet)
- Tracker commands (`/amend`, `/continues`) in intake.
- A continuation's tests are authored only after X is delivered (no rebasing of in-progress continuation work).
- Removed criteria rely on the planner to undo code; no deterministic check that the undo happened.
- Killable gate commands: an interrupt waits for a running gate (spawnSync) to finish.
