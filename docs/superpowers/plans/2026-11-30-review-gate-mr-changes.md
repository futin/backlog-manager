# Review gate: MR changes and session location — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**This plan specifies behaviour and exact test cases, never literal code.** Signatures, expected values and copy strings are fixed here; bodies are yours.
Where the plan and the code disagree on a fact (a line number, a name), the code wins — say so in your report. Disagree with a decision only with evidence.
Size is a soft budget: never compress a rule below to save lines.

**Goal:** The Delivery pane shows how many files an MR changes, and a review is gated by where a session really is (fresh dashboard row) instead of the
key or the branch it started on — with a trigger-only `Request review` when another session occupies the MR's branch, and no review at all on an empty MR.

**Architecture:** The GitLab poller's detail read yields `GitlabMr.changes` (pure parser beside `countAddedCommits`). One location rule — a live link is
*located* when the reconciler's rows are usable and its row carries branch and path — is applied by the client's `reviewGate` and by the server's key
reservation and `branchBusy`. A new review half `trigger` composes a post-the-trigger-and-stop prompt with mode `none`, no branch hold and no edited prompt;
its link carries `triggerOnly: true`.

**Tech Stack:** NestJS (server), React + Vite (client), jest (`test/<feature>/`), TypeScript shared types.

**Spec:** `docs/superpowers/specs/2026-11-30-review-gate-mr-changes-design.md` (read it whole before your task; § numbers below are its sections)

## Global Constraints

- Every user-facing string below is copied verbatim from the spec; do not reword. `<branch>`, `<iid>`, `<KEY>` are filled values.
- No `await` between `live.reserve`, the branch gate's reads and the branch-hold insert (`jira-dispatch.service.ts` race guarantee).
- The server never calls GitLab from `agents/`; `jira/` imports nothing from `gitlab/` but `remote.util.ts`; `jira/` imports nothing from `agents/`.
- `ReviewHalf` = `'request' | 'fix' | 'trigger'`; `reviewHalf(state)` in `shared/review.ts` keeps returning `'request' | 'fix' | null` — never `trigger`.
- `JiraLink.triggerOnly?: boolean` is optional; absent reads as `false`; the link store's `version` stays 1; nothing migrates.
- Comments explain *why*, at the repo's existing density; components cite their `.claude/DESIGN.md` subsection.
- Wrap new prose (comments, docs) at 160 columns. Commit by path (`git add <files>` then `git commit`), never `git add -A`. Commit trailer:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run only the suites your task touches, plus every hit of `grep -l <symbol> test/` for each symbol your diff adds a caller of (repo CLAUDE.md).
- A test file's place decides its runner (`.claude/rules/tests.md`): jest suites one level down in `test/<feature>/`.

## Review Focus

1. **A located `run` link on the key, idle on ANOTHER branch, with sync of rows stale but `up` true** — must not block (that is the 28671 fix). Covered by
   Task 2's server cases and Task 5's client cases; reviewer: check that `rowsAtMs === null` (no good read yet) still blocks as today.
2. **A `request` 409 carrying `half: 'trigger'` while the sheet's prompt was edited** — the sheet must drop the edit before re-previewing, or Start sends a
   `prompt` with `trigger` and meets the 400. Task 7 case 4.
3. **A live trigger-only session on the key** — `Request review` must be blocked (`ticket`), and `Fix review` must NOT become `Open session` for it. Task 5
   case 9 and Task 6 case 1.
4. **`changes` on a poll that skips the detail read (stop) or fails it** — must keep the last good value, never flip to `null` (which would un-gate a zero
   MR). Task 1 cases.
5. **The skill rows under a `branch` gate when the chevron menu is open** — bot row enabled (trigger), skill rows disabled with the gate sentence as title.
   Task 6 case 3.

---

### Task 1: `GitlabMr.changes` — parser, type, poller

Spec §1.

**Files:**
- Modify: `shared/types.ts` (`GitlabMr`, ~776-795: add `changes`)
- Modify: `server/src/gitlab/gitlab.client.ts` (`RawMr`, ~46-60: add `changes_count?: string | null`, `diff_refs?: { base_sha?: string; head_sha?: string } | null`)
- Modify: `server/src/gitlab/review.util.ts` (add the parser beside `countAddedCommits`)
- Modify: `server/src/gitlab/poller.service.ts` (MR build ~543-560, `lastGood`/`lastReview` ~563-564, stop ~570-575, detail read ~577-591)
- Modify: every fixture that builds a `GitlabMr` literal (the compiler lists them: `pnpm run typecheck`) — add `changes: null`
- Test: `test/gitlab/gitlab-review-fold.test.ts` (parser), `test/gitlab/gitlab-poller.test.ts` (poller)

**Interfaces:**
- Produces: `GitlabMr.changes: { files: number; capped: boolean } | null`;
  `parseMrChanges(raw: Pick<RawMr, 'changes_count' | 'diff_refs'>): { files: number; capped: boolean } | null` exported from `review.util.ts`.

- [ ] **Step 1: Parser tests** — one `it` per row, expected value exact:
  - `changes_count: "37"` → `{ files: 37, capped: false }`; `"1000+"` → `{ files: 1000, capped: true }`; `"0"` → `{ files: 0, capped: false }`
  - `null` → `null`; absent → `null`; `"abc"` → `null`; `37` (a number) → `null`; `"-3"` → `null`; `"12abc"` → `null`
  - `diff_refs: { base_sha: 'a1', head_sha: 'a1' }` with `changes_count: null` → `{ files: 0, capped: false }`; same refs with `"5"` → `{ files: 0, capped: false }`
  - `diff_refs: { base_sha: 'a1', head_sha: 'b2' }` with `null` → `null`; with `"5"` → `{ files: 5, capped: false }`
  - `diff_refs: null` with `"5"` → `{ files: 5, capped: false }`; `diff_refs: { base_sha: 'a1' }` (head missing) with `"5"` → `{ files: 5, capped: false }`
- [ ] **Step 2: Poller tests** (extend the existing detail-read fixtures; give `changes_count` a value no other field shares, e.g. `"23"`):
  - open MR, 200 detail read → `mr.changes` `{ files: 23, capped: false }`
  - next poll's detail read fails (non-2xx) → `changes` still `{ files: 23, capped: false }`
  - next poll skipped by a stop → `changes` kept, same value
  - open MR never read successfully → `null`
  - merged MR and closed MR → `null`, even when a raw `changes_count` is present on the list row
  - two open MRs with different counts (`"23"`, `"4"`) → each keeps its own (per-MR keying, not one shared last value)
- [ ] **Step 3: Run** `pnpm exec jest test/gitlab/gitlab-review-fold.test.ts test/gitlab/gitlab-poller.test.ts` — FAIL (no `parseMrChanges`, no `changes`).
- [ ] **Step 4: Implement.** Parser: `diff_refs` equal-strings rule first, then `changes_count` as a string of digits, optionally followed by `+` (capped).
  Poller: keep a per-MR last-good `changes` beside `lastGood`/`lastReview`, with the same keep-on-fail / keep-on-stop / drop-when-not-open lifetime.
  Add `changes: null` to every fixture the typecheck names.
- [ ] **Step 5: Run** the two suites plus `pnpm run typecheck` — PASS.
- [ ] **Step 6: Commit** — `feat(gitlab): read an MR's changed-file count`.

### Task 2: Location rule and the trigger link on the server's live memory

Spec §3, §4 (live review link → `ticket`), §5 (link remembers trigger).

**Files:**
- Modify: `shared/types.ts` (`ReviewHalf` line ~1026 → add `'trigger'`; `JiraLink` ~1207-1235 → add `triggerOnly?: boolean`)
- Modify: `server/src/jira/live.service.ts` (`JiraConfirmMeta` line 26 add `'triggerOnly'`; `reserve` 114-130; `confirm` 132-178 copies `triggerOnly` in both
  the upgrade and push paths as it does `skillAtSpawn`; add a location helper beside `rowFor`/`activeRows` ~382-401)
- Modify: `server/src/jira/links.store.ts` (read `triggerOnly` beside `readSkillAtSpawn` ~68/109: `true` only for a literal `true`, else omitted)
- Modify: every exhaustive switch/record over `ReviewHalf` the typecheck names (expect `JIRA_*` label maps, `reviewButtonLabel`)
- Modify: `shared/review.ts:49` — `reviewHalf`'s return type narrows to `Exclude<ReviewHalf, 'trigger'> | null` (Global Constraints: it never answers `trigger`)
- Modify: `server/src/agents/jira-agents.controller.ts:66` — the local `half: 'request' | 'fix'` literal becomes `ReviewHalf`
- Test: `test/jira/jira-live.test.ts`

**Interfaces:**
- Consumes: none.
- Produces:
  - `JiraLiveService.locate(link: JiraLink): { branch: string; path: string } | null` — `null` unless `this.up && rowsAtMs !== null`, the link has a session
    id, `rowFor(sessionId)` exists, and the row has both `gitBranch` and `projectPath` (non-empty). Status ignored.
  - `JiraLiveService.reserve(key, repo, kind: 'run' | 'reply' | 'review' = 'run', yieldToQuiet = false)` — `'review'` reserves in the same `starting` map
    as `'run'` (a review IS a run link once confirmed) and is judged by this rule instead of the run gate: refuse when a `run` reservation on the key is starting; refuse when any live `run`
    link on the key has `action === 'review'` (located or not); refuse when a live `run` link on the key is NOT located; a located non-review `run` link on the
    key does not refuse here (the branch gate decides). Non-review callers: unchanged.
  - `JiraConfirmMeta` includes `triggerOnly`; a confirmed link carries `triggerOnly: true` only when given `true`.

- [ ] **Step 1: Tests** (fixtures: rows via `setRows`, reachability via `markUnreachable`; each case gives branch, path and key distinct values):
  1. `locate`: rows usable, row with `gitBranch: 'feat/a'`, `projectPath: '/r/main'` → `{ branch: 'feat/a', path: '/r/main' }`
  2. `locate`: row status `idle` (not working) → still located
  3. `locate`: row has `gitBranch` but no `projectPath` → `null`
  4. `locate`: after `markUnreachable` → `null`; before any `setRows` → `null`
  5. review `reserve`: live `run` link on the key, `action: 'execute'`, located elsewhere → reserves (`true`)
  6. review `reserve`: same link, rows unusable → refuses
  7. review `reserve`: live `run` link on the key with `action: 'review'`, located → refuses; with `triggerOnly: true` → refuses
  8. review `reserve`: another review's `starting` reservation on the key → refuses
  9. review `reserve`: live `run` link on ANOTHER key → reserves (keys are independent)
  10. `confirm` with `triggerOnly: true` → link has `triggerOnly: true`; without → no `triggerOnly` key (or `false`); store round-trips both
  11. store read: `triggerOnly: "yes"` → omitted (only literal `true` survives)
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-live.test.ts` — FAIL.
- [ ] **Step 3: Implement.** The check-and-set stays one synchronous turn; `locate` reads the same row memory `setRows` keeps.
- [ ] **Step 4: Run** the suite, `test/jira/agents-jira-live.test.ts` and `pnpm run typecheck` — PASS.
- [ ] **Step 5: Commit** — `feat(jira): locate a live session by its dashboard row`.

### Task 3: `trigger` on the wire and in the prompt

Spec §5 (Wire and preview, Prompt).

**Files:**
- Modify: `server/src/jira/prompt.util.ts` (`parseReviewHalf` ~248; `reviewText` ~165-182 third branch)
- Modify: the three spellings of the 400 `half must be request or fix` → `half must be request, fix or trigger`: `server/src/agents/jira-dispatch.service.ts:244`,
  `server/src/agents/jira-agents.controller.ts:73`, `server/src/jira/jira.controller.ts:221`
- Test: `test/jira/jira-prompt.test.ts`, `test/jira/jira-routes.test.ts` (preview route), `test/jira/agents-dispatch-jira.test.ts` (the two rows at
  ~893-894, `no half` and `a capitalised half`, now expect `half must be request, fix or trigger`)

**Interfaces:**
- Consumes: `ReviewHalf` with `'trigger'` (Task 2).
- Produces: `parseReviewHalf(raw: unknown): ReviewHalf | null` accepting `'trigger'`; `composeJiraPrompt` with `{ kind: 'review', half: 'trigger', mr }`.

- [ ] **Step 1: Tests:**
  1. `parseReviewHalf('trigger')` → `'trigger'`; `'Trigger'` → `null`
  2. the route's bad-half 400 body reads `half must be request, fix or trigger`
  3. trigger text contains the `request` opening (the ticket read, `mr-review-loop` on `!<iid>` in its project, Step 1 for host/project/token only, skip
     Steps 2 and 3, the trigger step with the bot fallback) and the missing-skill sentence
  4. trigger text tells the session to stop after posting, not to wait, check out, edit, commit or push, and that another session is on the branch and
     findings are fixed with `Fix review` later
  5. trigger text does NOT contain `wait for the review, then triage` nor `fix them, verify, push` (needles only the request text has, `prompt.util.ts:173`)
  6. trigger text length ≤ `JIRA_PROMPT_MAX` with a 200-character project path and a 9-digit iid
  7. `GET /api/jira/prompt?action=review&half=trigger&…` answers the trigger text (no gate check)
  8. `request` and `fix` texts are byte-identical to before (snapshot the two strings before editing)
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-prompt.test.ts test/jira/jira-routes.test.ts test/jira/agents-dispatch-jira.test.ts` — FAIL.
- [ ] **Step 3: Implement** the third branch and the parser; update the `reviewText` header comment to name three halves.
- [ ] **Step 4: Run** the three suites and `pnpm run typecheck` — PASS. Also `grep -l parseReviewHalf test/` and run the hits.
- [ ] **Step 5: Commit** — `feat(jira): compose a trigger-only review prompt`.

### Task 4: Dispatch — location gate, trigger checks, changes gate

Spec §3 (server), §5 (409s, workspace, no edited prompt), §6.

**Files:**
- Modify: `server/src/agents/jira-dispatch.service.ts` (review set-up 181-186; reserve + branch gate 191-215; `reviewOrThrow` ~235-253;
  `reviewSkillOrThrow` ~265-277; `candidatesOrThrow` ~296-305; `branchBusy` ~320-332; edited prompt ~368-375; `confirm` meta with `triggerOnly`)
- Modify: `server/src/agents/jira-agents.controller.ts` only if the 409 `half` field needs passing through (an `HttpException` body object already carries it)
- Test: `test/jira/agents-dispatch-jira.test.ts`

**Interfaces:**
- Consumes: `JiraLiveService.locate`, review `reserve` mode, `JiraConfirmMeta.triggerOnly` (Task 2); `parseReviewHalf` with trigger (Task 3);
  `GitlabMr.changes` (Task 1).
- Produces: `branchBusy(candidates, branch): 'session' | 'hold' | null` (private; `hold` checked first).
  `branchBusy`'s session test, per §3: a live link that is located counts when its row's branch is the MR branch and its path in a candidate; a live link
  that is NOT located counts when its stored `branch`/`repo` match (today's rule); an unlinked `activeRows()` row on the branch in a candidate counts.
  A located link elsewhere does not count by its stored branch.

- [ ] **Step 1: Tests** — one MR fixture `!16111`, source `feat/timify-28671-x`, candidate `/r/micro`; a second key `TIMIFY-1` for cross-key cases; every
  expected body exact:
  1. 28671 shape: live `run` link on the key (`action: 'execute'`, stored branch = MR branch), row idle on `develop` in `/r/micro` → full `request` dispatches
  2. same, rows unreachable → 409 `TIMIFY-28671 already has a session`
  3. sent `request`, located link (other key) with stored branch `develop` whose row is `idle` on the MR branch in `/r/micro` → 409 body `{ error: 'a session
     is live on feat/timify-28671-x — the sheet now offers trigger-only', half: 'trigger' }`, reservation released (today's `branchBusy` passes this one)
  4. sent `request`, unlinked `working` row on the MR branch → same 409 with `half: 'trigger'`; unlinked `idle` row on the MR branch → `request` dispatches
  5. sent `trigger`, branch occupied (case 3's link) → dispatches; spawn prompt is Task 3's trigger text; link confirmed with `triggerOnly: true`; and while
     the trigger's spawn is still in flight (hold the fake spawn open), a second `request` on another key answers the `half: 'trigger'` 409, not `a review
     is already starting` — the trigger took no hold (`dropHold` at confirm would hide one taken)
  6. sent `trigger`, branch free → 409 `the review on !16111 moved on — reopen the sheet`
  7. sent `trigger`, review state `open` (half `fix`) → 409 `the review on !16111 moved on — reopen the sheet`
  8. sent `request` or `trigger` while another dispatch's hold is on the branch → 409 `a review is already starting on feat/timify-28671-x`, body has no `half`
  9. sent `trigger` with `choice.mode: 'continue'` → 400 `a trigger-only review takes no checkout`; sent `request` with `mode: 'none'` → 400
     `a review continues feat/timify-28671-x`
  10. sent `trigger` with `prompt` → 400 `a trigger-only review takes no edited prompt`
  11. sent `fix`, branch occupied → 409 `a session is live on feat/timify-28671-x` (no `half`)
  12. review skill, branch occupied → 409 `a session is live on feat/timify-28671-x` (no `half`)
  13. `changes: { files: 0, capped: false }`: `request` → 409 `!16111 has no changes yet`; `trigger` (branch occupied) → same 409; review skill → same 409;
      `fix` → not refused for it
  14. `changes: null` → `request` dispatches (null blocks nothing)
  15. live `run` link on the key with `action: 'review'`, located elsewhere → `request` 409 `TIMIFY-28671 already has a session`
  16. a located link on `TIMIFY-1` whose stored branch is the MR branch but whose row is on `develop` → `request` dispatches; same with rows unusable → 409
      with `half: 'trigger'` (stored-branch rule)
  Existing cases this supersedes, rewrite them in this step: ~994-1002 "the ticket gate is unchanged" (a live `run` link on the key now blocks only when not
  located or a review — give it no row, or make it case 2's shape); ~1013-1020 (`busy = a session is live on <branch>` with no `half`) — for a `request`
  the body gains `half: 'trigger'`; keep the no-`half` body for `fix` and skill rows. `grep -n "a session is live on\|already has a session" test/jira/agents-dispatch-jira.test.ts` lists every row to re-check.
- [ ] **Step 2: Run** `pnpm exec jest test/jira/agents-dispatch-jira.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Order keeps today's 400s before 409s (`jira-dispatch.service.ts:245-251`): MR open → `candidatesOrThrow` choice split by sent
  half → edited-prompt 400 for `trigger` → state 409s (accept `trigger` exactly where `request` is accepted) → changes gate (state half `request` only;
  skills always, after their own cache checks) → `workspaceFor` → synchronous turn: review `reserve` →
  `branchBusy` → `hold` → 409 hold sentence; `session` → `request` 409 with `half`, `fix`/skill 409 today's sentence, `trigger` passes with no hold;
  `null` → `trigger` 409 moved-on, others take the hold as today.
- [ ] **Step 4: Run** the suite, `test/jira/jira-routes.test.ts`, and `grep -l "branchBusy\|a session is live on" test/` hits — PASS.
- [ ] **Step 5: Commit** — `feat(jira): gate a review by where the session is, with trigger-only`.

### Task 5: Client gate — `reviewGate` with kind, changes gate, copy

Spec §3 (client), §4, §5 (Copy).

**Files:**
- Modify: `client/src/components/jira/ReviewRow.tsx` (`reviewGate` 44-60, `ReviewWhy` 115-125; header comment)
- Modify: `client/src/lib/review-copy.ts` (`reviewGateText` ~105, `reviewBlockedTail` ~114; new sentences)
- Test: `test/jira/jira-delivery-tab.test.tsx` (gate cases live there today), new pure cases may sit in the same file

**Interfaces:**
- Consumes: `JiraLink.triggerOnly` (Task 2), `GitlabMr.changes` (Task 1).
- Produces:
  - `reviewGate(issue, mr, repos, live, links, rows: { reachable: boolean; rowsAt: string | number | null }): { name: string; where: string | null;
    kind: 'branch' | 'ticket' } | null` — callers pass the sessions payload's `reachable` and `rowsAt`. Rule: §3 table per link; a live `run` link on the key
    with `action === 'review'` → `ticket`; `live[key]` → `ticket` when `starting === true` OR when no live `run` link on the key is in `links` (the
    sessions payload absent or behind the status poll — location unknown blocks, spec §3); an entry whose link IS in `links` defers to the per-link table
    (`live` carries a `starting: false` entry for EVERY live `run` link, `live.service.ts:226-235`); any `ticket` blocker wins over any `branch` blocker,
    whatever the links' order.
  - `reviewChangesBlock(mr: GitlabMr): string | null` → `!<iid> has no changes yet` when `changes?.files === 0`, else `null`.
  - `reviewTriggerTail(withSkills: boolean): string` → ` — Request review only posts the trigger; fixes wait until it ends.` /
    ` — Request review only posts the trigger; fixes and review skills wait until it ends.`
  - `reviewNoChangesTail(label: 'Request review' | 'Review'): string` → ` — Request review waits for a push.` / ` — Review waits for a push.`

- [ ] **Step 1: Tests** (`reviewGate` pure; MR source `feat/x`, candidate `/r/micro`; rows usable unless stated):
  1. 28671: live `run` link on key, stored branch `feat/x`, row idle on `develop` in `/r/micro`, `live[key]` the real `{ starting: false, … }` entry → `null`
  2. row (any status, here `idle`) on `feat/x` in `/r/micro/.worktrees/a` → `{ kind: 'branch', where: 'feat/x' }`
  3. no row, stored branch `feat/x`, link on ANOTHER key → `branch`; same with `how: 'branch'` and `how: 'manual'` → `branch`
  4. no row, stored branch `feat/x`, `run` link on the ticket's key → `ticket`
  5. no row, no stored branch, `run` on the key → `ticket`
  6. `live[key]` with `starting: true`, no link → `ticket`; same `starting: true` entry beside case 1's located link → `ticket`; `live[key]`
     `{ starting: false, … }` with `links: []` → `ticket`
  6a. two links: a `branch` blocker (other key, row on `feat/x`) listed BEFORE a `ticket` blocker (`run` on the key, not located) → `kind: 'ticket'`
  7. live `review` link on key, located on `develop` → `ticket`; same with `triggerOnly: true` → `ticket`
  8. case 1 with `reachable: false` → `ticket`; with `rowsAt: null` → `ticket`
  9. located link on another key, stored branch `feat/x`, row on `develop` → `null`; same with rows unusable → `branch`
  10. row with `gitBranch: 'feat/x'` and no `projectPath` → not located (falls to stored-branch / key rules)
  11. `reviewChangesBlock`: `files: 0` → `!16111 has no changes yet`; `files: 3` → `null`; `changes: null` → `null`
  12. tails: exact strings above
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-delivery-tab.test.tsx` — FAIL.
- [ ] **Step 3: Implement.** Keep `reviewGateText(gate)` wording (`<name> is live on <where ?? 'this ticket'>`); `ReviewWhy` gains the tail as a prop or
  picks it from `kind`/label — your call, the rendered text is Task 6's.
- [ ] **Step 4: Run** — PASS, plus `grep -l "reviewGate\|reviewGateText\|reviewBlockedTail" test/` hits (`jira-detail.test.tsx`, `jira-launch.test.tsx`).
- [ ] **Step 5: Commit** — `feat(jira): locate the review gate by the session's row`.

### Task 6: Row wiring — NextRow, ReviewSplit, ReviewMenu, trigger link label

Spec §4, §5 (Copy, link label, menu under `branch`).

**Files:**
- Modify: `client/src/components/jira/NextRow.tsx` (gate call ~94-95; `request`/`fix` branch ~102-127; ghost ~141-142)
- Modify: `client/src/components/jira/ReviewMenu.tsx` (bot row and skill rows under a `branch` gate; ghost disabled)
- Modify: `client/src/components/jira/JiraTicketBody.tsx:283` (`liveReviewLink` excludes `triggerOnly`)
- Modify: `client/src/lib/jira-sessions.ts` (`runLabel` ~251: `Request review · trigger only` for a `review` link with `triggerOnly`)
- Modify: whatever threads the sessions payload's `reachable`/`rowsAt` into `NextRow` (it already reads `sessions?.links`)
- Test: `test/jira/jira-delivery-tab.test.tsx`, `test/jira/jira-sessions-lib.test.ts`, `test/jira/jira-detail.test.tsx`

**Interfaces:**
- Consumes: Task 5's `reviewGate`, `reviewChangesBlock`, tails; `JiraLink.triggerOnly`.
- Produces: `onReview(half: ReviewHalf, mr, repos)` called with `'trigger'` when the gate is `branch` and the row's half is `request`.

Rendered behaviour (spec §4 table): `branch` + `request` → split enabled, label `Request review`, click sends `trigger`, reason line
`<b>name</b> is live on <branch>` + trigger tail (skills variant when the chevron is drawn); `branch` + `fix` → blocked, today's copy; `ticket` → blocked
everywhere, today's copy; `files === 0` → `Request review` split and every skill control blocked, reason `!<iid> has no changes yet` + no-changes tail
(`Request review` on the split, `Review` on the ghost), whatever the session gate says, `Fix review` unaffected.

- [ ] **Step 1: Tests** (render the row with a `branch` gate fixture from Task 5 case 2):
  1. `fix` row with a live `review` link carrying `triggerOnly: true` → `Fix review` split (not `Open session`)
  2. `request` row, `branch` gate → split enabled; click calls `onReview('trigger', …)`; reason line text
     `jira TIMIFY-28671 is live on feat/x — Request review only posts the trigger; fixes wait until it ends.`
  3. same with one review skill → chevron enabled; menu's bot row enabled and calls `onReview('trigger', …)`; each skill row disabled, title
     `jira TIMIFY-28671 is live on feat/x`; reason line ends `fixes and review skills wait until it ends.`
  4. ghost `Review ▾` under a `branch` gate → disabled, reason `… — Review waits until it ends or you stop it.`
  5. `fix` row, `branch` gate → blocked, today's reason line
  6. `request` row, `files: 0`, no session gate → split disabled, reason `!16111 has no changes yet — Request review waits for a push.`; ghost (on another
     row) reason `!16111 has no changes yet — Review waits for a push.`
  6a. `request` row, `files: 0`, `branch` gate → split disabled with the no-changes reason (not the trigger tail); click does not call `onReview`
  7. `fix` row, `files: 0` → enabled
  8. `runLabel` of a `review` link with `triggerOnly: true` → `Request review · trigger only`; without → `Review the MR`
- [ ] **Step 2: Run** the three suites — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS, plus `grep -l "liveReviewLink\|runLabel" test/` hits.
- [ ] **Step 5: Commit** — `feat(jira): offer a trigger-only review beside a live session`.

### Task 7: Launch sheet in trigger mode

Spec §5 (Workspace, No edited prompt, Defaults, Copy, 409 switch).

**Files:**
- Modify: `client/src/components/jira/JiraLaunchSheet.tsx` (`review` prop ~117; wire ~138; branch state ~185 — lock `none` for trigger; tiles ~362-370;
  prompt box read-only; Start's 409 handling; permission default)
- Modify: `client/src/lib/jira-launch*.ts` or wherever `defaultModeFor` lives, only if you lower the trigger's default mode (optional — spec says "may")
- Test: `test/jira/jira-launch.test.tsx`

**Interfaces:**
- Consumes: `ReviewHalf` `'trigger'`; dispatch's 409 body `{ error, half: 'trigger' }` (Task 4).
- Produces: none.

- [ ] **Step 1: Tests:**
  1. sheet opened with `review.half: 'trigger'` → one pressed tile titled `Request review`, sub-line `trigger only · mr-review-loop on !16111`; preview query
     carries `half=trigger`
  2. branch section locked to `none`, showing `No checkout — posts the review trigger only`; Start body has `choice.mode: 'none'`, `half: 'trigger'`, no `prompt`
  3. prompt box read-only for trigger; Copy prompt still present
  4. sheet opened with `half: 'request'`, the box edited, Start answers 409 `{ error: 'a session is live on feat/x — the sheet now offers trigger-only',
     half: 'trigger' }` → tile switches to trigger, edit dropped, a new preview with `half=trigger` is requested, the error line shows; a second Start sends
     `half: 'trigger'` and no `prompt`
  5. a 409 with no `half` (`a review is already starting on feat/x`) → tile unchanged, error shown
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-launch.test.tsx` — FAIL.
- [ ] **Step 3: Implement.** The sheet's own state holds the half so a 409 can switch it; `dispatchJira`'s error must expose the body's `half` (check how
  it throws today and extend the error type rather than parsing the message).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat(jira): launch sheet for a trigger-only review`.

### Task 8: Delivery pane head meta

Spec §2.

**Files:**
- Modify: `client/src/components/jira/DeliveryPane.tsx` (head ~100-104: a `.jira-dlv-meta` span after `.jira-dlv-target`)
- Modify: `client/src/lib/review-copy.ts` or a delivery copy lib (one `changesPhrase` function — every derivation has one home in `lib/`)
- Test: `test/jira/jira-delivery-pane.test.tsx`

**Interfaces:**
- Consumes: `GitlabMr.changes` (Task 1).
- Produces: `changesPhrase(changes: GitlabMr['changes']): string | null`.

- [ ] **Step 1: Tests:** `changesPhrase` → `{1,false}` `1 file changed`; `{37,false}` `37 files changed`; `{1000,true}` `1000+ files changed`; `{0,false}`
  `no changes yet`; `null` → `null`. Pane head renders `· 37 files changed` right after the target span, with class `jira-dlv-meta`; renders no extra span for
  `null`; the compact track and strip pills unchanged (existing snapshots/text asserts still pass).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (no new colour; `--ink3` comes from `.jira-dlv-meta`). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat(jira): show an MR's changed-file count in the Delivery pane`.

### Task 9: Docs and rules

Spec §7.

**Files:**
- Modify: `.claude/rules/jira.md` (review bullet: half set, `branchBusy` location rule, trigger 409s, changes gate, `triggerOnly`), `.claude/rules/board.md`
  (review-split paragraph: `reviewGate` now location-based, trigger-only split, `none` lock for trigger, skill rows under `branch`), `.claude/rules/
  dispatch-watchdog.md` (review `half` values; trigger has no branch hold and no edited prompt), `.claude/rules/gitlab.md` (detail read yields `changes`),
  `.claude/rules/orchestrator.md` only where it states the review's strict key check (`grep -n "strict\|branchBusy\|reviewGate" .claude/rules/*.md`)
- Modify: `.claude/DESIGN.md` §8.9.6 (head meta span; the two new reason lines)
- Modify: `docs/subsystems/*` wherever `GitlabMr` fields or the review gate are listed (`grep -rln "reviewGate\|GitlabMr\|branchBusy" docs/subsystems`)
- Modify: the CodeRabbit spec §5.2 Live-session gate and the review-skills spec's strict-key sentence: one-line pointer to this spec each
  (`grep -ln "Live-session gate\|strict" docs/superpowers/specs/*coderabbit* docs/superpowers/specs/*review-skills*`)

- [ ] **Step 1:** Edit each; mechanism in the rule file, reasoning stays in invariants.md (add a short Why entry there only if a rule's reason is new).
- [ ] **Step 2:** `pnpm exec jest test/guards` (guards read rule files and docs) — PASS.
- [ ] **Step 3: Commit** — `docs(jira): review gate by session location and trigger-only review`.

### Task 10: `/ui-verify` on the Delivery pane

Spec §2, §4, §5; "Left to the builder" last bullet.

- [ ] **Step 1:** Invoke `/ui-verify` for the Delivery pane with fixture data (no mocks were picked for this feature; the spec's §2 head sketch and §4/§5
  copy are the reference). Check: the head meta (`37 files changed`, `1000+ files changed`, `no changes yet`, absent for null) with a long target branch
  (overflow), the trigger-only reason line, the trigger tail with skills, the no-changes reason line, and the launch sheet's trigger tile and `none` lock.
- [ ] **Step 2:** Against the live stack, if an open MR with an empty diff is reachable, record what GitLab sends for `changes_count` and `diff_refs` and pin
  that value in Task 1's parser test; if none is reachable, say so in the report (unverified).
- [ ] **Step 3:** Fix defects on the branch; commit each fix by path.
