# Observer run: PharmaFlow, phone display format (run 1)

- Work order: `wo_474dcdfd4a93`, repo `pharmaflow`, base: local `main` at `fa203d7` (includes `formatPhoneForDisplay` from `wo_af274e83bf8a`)
- Factory: `main` at `7149630` (therix provider, reasoned send-backs in every stage, floor heartbeat fix)
- Models: dashboard preset `pipeline.therix.json` (every role on therix/qwen3-coder-next; reviewer Bedrock gpt-oss-120b; fallback Bedrock glm-5, gpt-oss-120b)
- Observer rules: drive only the `intent` CLI; no edits to factory or client repo; human gates reviewed from the spec and the intent only; environment repairs / repo facts only with the user's OK.
- Known before the run: the full factory suite has 9 failing tests caused by the back-edge changes in `c0883bf` (expectation changes plus 2 behaviour changes in test-authoring budget routing), not yet fixed.

## Intent (as submitted)

> On the Customers list and on a customer's detail page, phone numbers are shown exactly as they were typed, so the same mobile number appears as '+91 98765-43210', '09876543210' or ' 9876543210'. Show every Indian 10-digit mobile number in one display format there: '98765 43210' (first five digits, a space, last five digits), also for the alternate phone on the detail page. Numbers that are not a 10-digit mobile after removing the +91 / 0 prefix, spaces and dashes are shown as typed. Searching customers by phone must keep working as it does today. Empty phones keep their current placeholder.

## Timeline

| Time | Stage / event | Notes |
|---|---|---|
| 14:47 | relate -> `new` (confidence 1) | Correctly unrelated to the in-flight `wo_bc6be0159f13` (Collect screen ageing buckets): different screens and files. |
| 14:47 | triage (6 s) -> feature, size m | Not split. Reasonable: two screens, one formatting rule. |
| ~14:5x | spec agent: in-session check rejected | Finding "Is formatPhoneForDisplay currently used in customer screens?" had no file:line evidence. The spec writer found the existing helper on its own (good); the evidence rule made it back the claim. |
| ~14:5x | same rejection again | Possible gap: a NEGATIVE finding ("not used in customer screens") is hard to back with file:line. The rule (`spec.ts:233` "give file:line evidence you opened") does not say that the lines showing the current behaviour (e.g. where the screen prints the raw phone) are valid evidence for a "no". |
| ~14:5x | 3rd identical rejection | In-session loop: the model resubmits the same evidence-less finding. Gap 2: the in-session check repeats the same advice word for word; it does not escalate it on a repeat (e.g. "cite the lines that show today's behaviour, or drop the finding"). |
| 14:52 | agent spec gave up -> one-shot fallback (309 s) -> `spec_drafted` v1 | The agent's last rejection: a criterion that "passes today". The one-shot fallback wrote 9 criteria, 3 of which restate today's behaviour (AC-5 9-digit "unchanged", AC-6 empty placeholder, AC-9 search). Gap 3: the one-shot output is not checked with `specDraftProblems` and is not told why the agent attempt failed. |
| 14:52 | spec approved from the dashboard (user) | |
| 14:54 | cancelled by the observer (user's decision) | Restart from scratch after fixing gaps 1-3. |

## Outcome of run 1

Stopped at test authoring by the user's decision, to fix the spec-stage gaps it exposed and rerun from scratch.

## Factory fixes made after run 1 (generic, in `src/pipeline/spec.ts`)

1. Evidence advice for negative findings: "for a no / not used / not there yet answer, cite the lines that show what the code does today; if you cannot back it, remove the finding".
2. In-session repeats: a problem that repeats is marked `REPEATED` (change that part instead of resubmitting); a finding already sent back once for missing evidence is then kept as unverified instead of blocking the session again.
3. One-shot fallback: gets the agent attempt's last rejection, and its JSON is checked with the same criteria checks as the agent path (`criteriaProblems`: rendered-UI criteria where tests cannot render, criteria that only restate today's behaviour), fed back through the repair loop.

Also: 9 factory tests updated for the intended back-edge behaviour changes from `c0883bf` (message wording, review severity, plan issues one per line, planner bad JSON retried, repeated spec fault goes back to the spec).

---

# Run 2

- Work order: `wo_f7fa0b4de10e`, same intent text, from scratch.
- Models: preset `pipeline.bedrock.json` (every role on bedrock/zai.glm-5, reviewer bedrock/openai.gpt-oss-120b-1:0), switched at the user's request.
- Factory: working tree = `7149630` + the fixes above (not yet committed); dashboard restarted on it.

| Time | Stage / event | Notes |
|---|---|---|
| 15:00 | relate -> new; triage (3 s) -> triage_completed | Correct again. |
| 15:01 | spec (one-shot, scout 5 verified files, 76 s) -> spec v1 | Findings are right and evidenced (incl. search uses normalizePhone). But all 5 criteria test the EXISTING `formatPhoneForDisplay` (pass today) and none tests the screens the request is about. Gap 4: no check catches "every criterion targets code that already exists and already behaves so" (the spec's own problem says so). |
| 15:03 | observer: REJECT with feedback from intent + spec only | Feedback: criteria pass today; write them about what the list / detail page show; keep unchanged behaviour in problem/outOfScope. |
| 15:04 | spec v2 (24 s) | Dropped the unchanged-behaviour criteria (followed half the feedback) but AC-1..3 still test the existing function. Root cause found: PharmaFlow tests cannot render UI (`hasDomTesting` false), the criteria check rejects screen criteria, and the guidance listed only "constant / route / pure function's result" without saying it must be NEW behaviour; the one-shot path did not even get the test-setup note (only rejections). Gap 5. |
| 15:06 | factory fix (gap 5) | `domTestingNote` + the render-criterion problem now say: check what the change adds, e.g. the value the screen will show exported from the screen's module or a helper the change adds, not an existing function. The one-shot spec prompt now gets the same test-setup block as the agent path. |
| 15:06 | observer: REJECT v2 | Feedback from intent + spec only: still tests the existing function; criteria must check the new display in a way this repository's tests can check. |

---

# Run 3 (`wo_356fb0382fac`, bedrock/zai.glm-5, factory `62dc365`, no human help except the dashboard spec approval)

| Time | Stage / event | Notes |
|---|---|---|
| 15:08 | triage (2 s) | new, feature s |
| 15:09 | spec v1 (57 s) | Still 5 criteria on the existing `formatPhoneForDisplay`. Got past the new untouched-file check by adding `src/shared/phone.ts` to affectedAreas and naming no paths in the criteria. |
| 15:10 | spec approved (dashboard) | |
| 15:11 | tests_invalid 1 | 19 tests PASS on base. |
| 15:12 | tests_invalid 2 | Harness: dropped the tests for AC-2..AC-5 (the model's way around "passes today"). |
| 15:12 | tests_invalid 3 | PASS on base again. Not routed back to the spec: the previous failure was a different class. |
| 15:13 | tests_invalid 4 -> escalated (budget) | The test author finally imported the screen modules (the right direction), but `CustomerDetail.tsx` breaks the repository typecheck from a test: TS6142 "--jsx is not set". So in this repository a test cannot even import a screen file: screen behaviour is checkable only through a non-.tsx helper. |

## Gaps from run 3 (not fixed)

- G6: "dropped tests for criteria" after a "passes on base" is the same spec fault; the spec-fault routing needs two IDENTICAL classes in a row, so alternating symptoms burned the whole budget.
- G7: the spec stage does not know that test files cannot import `.tsx` modules here (TS6142); criteria about a screen must name a `.ts` helper the change adds. The no-UI guidance should say so when the test typecheck has no jsx.
- G8: the untouched-file check is bypassed by listing the helper in affectedAreas while the problem statement says it "already implements this exact logic".

Lesson for live runs on this repository: "show X on screen Y" requests stall without a human; requests that change logic, data or calculations are the ones the factory can finish alone.
