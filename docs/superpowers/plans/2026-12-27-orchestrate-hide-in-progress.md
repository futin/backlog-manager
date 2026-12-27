# Orchestrate hides items in progress — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Orchestrate neither offers nor queues as ready an open bug or task that a session is grooming or executing.

**Architecture:** The rule is the card's `progressBlock`, unchanged. The sheet filters its queue through it and counts what it left out. `orchestrate.mjs` gets
a hand copy as its outermost gate in both queue builders, and a twin guard runs both copies over one table.

**Tech Stack:** TypeScript, React, jest and Testing Library; plain ESM `.mjs` under `node --test`; pnpm.

**Spec:** [2026-12-27-orchestrate-hide-in-progress-design.md](../specs/2026-12-27-orchestrate-hide-in-progress-design.md)

## Global Constraints

- **Override of `writing-plans`:** this plan states behaviour, signatures and exact test cases, never literal test or implementation code. The implementer
  writes the code and may disagree with a case, saying why. Any size named here is soft.
- Copy, verbatim:
  - `a session is already working this item (<grooming|executing|in progress> since <started>)`
  - `the board's own session <id> holds this item — Stop & release it first`
  - `every open bug and task here is already being worked on.`
  - `3 hidden: 1 in progress, 2 above 5` (parts in the order in progress, above, not scored; a zero part left out)
- `progressBlock`, `claimReading` and `CLAIM_STALE_MS` do not change. No server change. The start request does not change.
- `skills/*/tools/` imports nothing from `client/`, `shared/` or `server/`. `client/src/lib/` functions take `now`; none reads the clock.
- jsdom fixtures use stamps relative to the clock (`test/helpers/dates.ts`, or `Date.now()` minus an age), never literals (`.claude/rules/tests.md`).
- Comments say why; new prose wraps at 160 columns; code and lasting docs never cite `docs/superpowers/`.
- Read the rule file before editing under its glob: `board.md`, `orchestrator.md`, `skills.md`, `tests.md` in `.claude/rules/`.
- Run only the suites named here, never the whole `pnpm test`. Stage files by name. Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. The last free item goes in progress while the sheet is open on step 2: the Order step says the refusal, not
   `nothing to arrange — this run will drain whatever the gate finds`. (Task 1)
2. The person ticked only one item and it then goes in progress: `next` is disabled with the existing `pick at least one item…` refusal, and the request can
   never turn into a whole-queue run. (Task 1)
3. A files item stamped in the working copy whose plan is ungroomed at `<base>`: both reasons are listed, in progress first. (Task 2)
4. A working-copy stamp must not carry anything else over: a working-copy edit of the plan, `points:` or `runner-fix:` beside the stamp still changes nothing.
   (Task 2)
5. A tracker row with `started` but no `holder` (a claim the mapper could not name): blocked, not a crash. (Task 2)

---

### Task 1: The sheet leaves out items in progress

**Files:**

- Modify: `client/src/lib/orchestrate-draft.ts` (`orchestrateQueue` ~63, `hiddenText` ~116, `selectionRefusal` ~131)
- Modify: `client/src/hooks/useOrchestrateDraft.ts` (input type, the `OrchestrateDraft` interface at 37, derivations 341-345, returned object ~493, `selectAll`
  and the other `setSelected` callers)
- Modify: `client/src/components/board/OrchestrateSheet.tsx` (props, the hook call at 118)
- Modify: `client/src/components/board/BoardView.tsx` (the mount at 837 passes the `now` of line 408)
- Modify: `client/src/components/board/orchestrate/ItemsStep.tsx` (39-40, the empty branch ~149, the refusal line ~270)
- Modify: `client/src/components/board/orchestrate/OrderStep.tsx` (84)
- Test: `test/orchestrator/orchestrate-draft.test.ts`, `test/orchestrator/orchestrate-steps.test.tsx`, `test/orchestrator/orchestrator-start-ui.test.tsx`
- Modify, for the new required prop only: `test/settings/settings-reviewer.test.tsx`, `test/board/dialog-escape.test.tsx`,
  `test/orchestrator/orchestrate-uncommitted.test.tsx`, `test/orchestrator/orchestrate-draft-hook.test.tsx`
- Docs: `.claude/rules/board.md`, `docs/subsystems/board.md` (the **Items** step ~176 and the `lib/orchestrate-draft.ts` line ~637)

**Interfaces:**

- Consumes: `progressBlock(item: BacklogItem, now: number): string | null` from `client/src/lib/item-progress.ts`.
- Produces, in `lib/orchestrate-draft.ts`:
  - `splitInProgress(rows: QueueRow[], now: number): { free: QueueRow[]; inProgress: QueueRow[] }` — both keep the order
  - `resolveSelection(queueIds: string[], selected: Set<string> | null, inProgressIds: string[]): Selection` — `narrowed` is also true when an in-progress row
    is unticked
  - `ALL_IN_PROGRESS`, the all-in-progress sentence
  - `hiddenText(inProgress: number, above: number, unscored: number, max: Points | null): string | null`
  - `selectionRefusal(queueLength: number, visibleLength: number, tickedLength: number, max: Points | null, inProgress: number): string | null`
- Produces elsewhere: `now: number`, required, on `OrchestrateSheet`'s props and `useOrchestrateDraft`'s input; `inProgress: number` on `OrchestrateDraft`.
  `draft.queue` is the FREE queue, so the points split, the rows, the order and the uncommitted fates already work on what is left. The ticks do not: the three
  `setSelected` updaters take the ids of ALL open rows as their `queueIds`, so a held row keeps its tick or its untick, and `select all` ticks the held rows
  too, so it still collapses to `null`. `select none` under `any` unticks them as well, on purpose: whoever ticks rows by hand after it chose a list.
  `draft.queueIds` is the ids of all open rows.

- [ ] **Step 1: Write the failing derivation tests** in `orchestrate-draft.test.ts`:
  - `splitInProgress`: of three rows (no stamp; files stamp with phase `groom`; tracker claim beaten 1 minute ago with phase `execute`) only the first is in
    `free` and the other two are in `inProgress`; a tracker hand claim exactly `CLAIM_STALE_MS` old stays in `free`; the same stale claim with `run` set, and
    with `dispatched: true`, each counts as in progress; an empty list gives two empty lists; order is kept with a blocked row between two free ones.
  - `resolveSelection`: visible `[A]`, held `[B]`: `selected` null → not narrowed; `{A, B}` → not narrowed; `{A}` → narrowed, `selectedIds` `[A]`.
  - `hiddenText`: `(1, 0, 0, null)` → `1 hidden: 1 in progress`; `(1, 2, 0, 5)` → `3 hidden: 1 in progress, 2 above 5`; `(1, 2, 3, 5)` →
    `6 hidden: 1 in progress, 2 above 5, 3 not scored`; `(0, 0, 0, null)` → `null`. The existing cases keep their answers with a leading `0`, and the existing
    `resolveSelection` calls with a trailing `[]`.
  - `selectionRefusal`: `(0, 0, 0, null, 2)` and `(0, 0, 0, 5, 2)` → `ALL_IN_PROGRESS`; `(0, 0, 0, null, 0)` → `null`; `(0, 0, 0, 5, 0)` → the existing
    `nothing in this queue is scored 5 or below…` sentence; `(2, 2, 0, null, 1)` → the existing `pick at least one item, or select all…` sentence.
- [ ] **Step 2: Write the failing view tests.**
  - `orchestrate-steps.test.tsx` (`makeDraft` takes `items` through `splitInProgress`): Items step with one free and one in-progress item draws one row and
    `1 hidden: 1 in progress` under `any`; an item both in progress and scored above the limit is counted once, as in progress; all in progress draws
    `ALL_IN_PROGRESS` exactly once, and neither `nothing groomed and open in this project` nor a `hidden:` line, under `any` and under a limit of 5; no items at
    all still draws `nothing groomed and open in this project`. Order step over an all-in-progress queue draws `ALL_IN_PROGRESS`, and over a queue where nothing
    is ticked under `any` the `pick at least one item…` refusal.
  - `orchestrator-start-ui.test.tsx`, through the real sheet: with one free and one in-progress item, no checkbox is named `select <held id>`, and an untouched
    walk to Start posts a body with no `ids` key; with every item in progress, `next` is disabled; the person ticks only item A, then `rerender` hands A over
    stamped: `next` is disabled and nothing was posted; the person unticks B, then `rerender` hands B over stamped: Start posts `ids` with A alone, and with the
    stamp cleared B is back, unticked; with C held and B unticked then ticked again, Start posts no `ids` key, and with C's stamp cleared before Start C is
    back, ticked; select none then select all with C held posts no `ids` either; over an untouched selection an item stamped on `rerender` leaves the list and
    comes back ticked when its stamp is cleared.
- [ ] **Step 3: Run them and see them fail.**
      `pnpm exec jest test/orchestrator/orchestrate-draft.test.ts test/orchestrator/orchestrate-steps.test.tsx test/orchestrator/orchestrator-start-ui.test.tsx`
      Expected: the new cases fail, on a missing export, the missing prop or a wrong value.
- [ ] **Step 4: Implement.** `useOrchestrateDraft` splits right after `orchestrateQueue`. The Items step draws the sentence once: in the empty branch, with the
      line at ~270 left out in that one state. The Order step's empty line shows the refusal whenever there is one, under `any` too: Start is refused in that
      state, so `this run will drain whatever the gate finds` would be false.
- [ ] **Step 5: Run the three suites, the four suites that only gained the prop, and `pnpm run typecheck`.** Expected: PASS, no type error. Then
      `grep -ln "orchestrateQueue\|hiddenText\|selectionRefusal\|progressBlock\|OrchestrateSheet" -r test` and run any suite not yet run.
- [ ] **Step 6: Docs.** `board.md` rule file: one new bullet of at most 80 words, no `Why:` link — the sheet's queue is `splitInProgress`'s `free`, the count
      comes first in the hidden line, it sends no `ids` for it because the runner has the same gate, and the all-in-progress sentence refuses. In
      `docs/subsystems/board.md` add the behaviour to **Items** and `splitInProgress` to the derivation list. Run
      `pnpm exec jest test/guards/claude-rules.test.ts`. Expected: PASS.
- [ ] **Step 7: Commit** as `feat(orchestrate): hide items already being worked on`.

### Task 2: The runner gates an item in progress

**Files:**

- Modify: `skills/backlog-orchestrate/tools/orchestrate.mjs` (`parseItemForGate` ~1643, `gateEntry` in `buildGatedQueue` ~2026, `trackerCandidates` ~2335, the
  gate helpers ~2365-2450)
- Create: `test/guards/progress-block-twin.test.ts`
- Test: `skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs`, `skills/backlog-orchestrate/tools/orchestrate.test.mjs`,
  `skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs`
- Docs: `skills/backlog-orchestrate/SKILL.md` (~149-164, ~383, ~1236, ~1340), `skills/backlog-orchestrate/references/tracker.md` (§3, ~97),
  `.claude/rules/orchestrator.md`, `docs/subsystems/skills.md` (~48)

**Interfaces:**

- Consumes: `RUN_STALE_MS` (`orchestrate.mjs:251`), equal to `CLAIM_STALE_MS` only by a literal on each side; the twin's boundary rows pin it directly.
- Produces, exported from `orchestrate.mjs`: `progressBlock(item, nowMs)` → `string | null`, where `item` is `{ started, phase, holder? }` of an OPEN item and
  every field may be missing. Not exported: `inProgressGate(reason, verdict)`, `inReviewGate`'s shape — a `null` reason returns the verdict untouched, else
  `gate: 'ungroomed'`, the reason first, `questions: []`.

- [ ] **Step 1: Write the failing twin guard** `test/guards/progress-block-twin.test.ts`, on `execute-held-twin.test.ts`'s pattern (`runMjs`, every answer
      stated by hand, one fixed `NOW` passed to both sides). Each row uses its own session id. On every claim row, here and in Step 2, `started` differs from
      `heartbeat` and is on the other side of the 15-minute line, so a copy that ages or prints the wrong stamp fails (the `not a date` row takes a recent
      `started`). Cases and answers:
  - no `started`, and `started: ''` → `null`
  - files, phase `groom` / `execute` / `''` → the first sentence with `grooming` / `executing` / `in progress`
  - tracker, `started`, no `holder` → the first sentence
  - tracker hand claim, heartbeat 1 ms under 15 minutes → the first sentence; exactly 15 minutes → `null`; `not a date` → `null`
  - tracker claim 15 minutes old with `run` → the first sentence; with `dispatched: true` → the second sentence with that session id
- [ ] **Step 2: Write the failing runner tests** in `orchestrate-tracker.test.mjs`, save the one case that names another file.
  - Files (`planGitFixture`, beside the execute-held block), stamping `task-1` or `bug-7` in the working copy without committing: the item reads `ungroomed`,
    `reasons[0]` is the sentence with `executing`, `questions` is `[]`, and the sibling stays `ready`; `plan --max 1` with `bug-7` stamped leaves `task-1` not
    beyond the cap; `plan --ids task-1` lists it with the reason and exits 0; a stamp beside a working-copy `runner-fix: true` and a changed `points:` does not
    hoist the item or change its `points`; a stamped `bug-2` (ungroomed in the fixture), also given a real Cause and Fix in the working copy only, lists the
    in-progress reason first and its `<base>` reason still after; an execute branch and a stamp together read in progress, then execute-held; an uncommitted
    `task-9` with a stamp keeps only the `not committed on` reason.
  - Files with no repository (`planFixture`, in `orchestrate.test.mjs`): a stamped `task-1` reads `ungroomed` with the sentence first, and `bug-7` stays
    `ready`.
  - Tracker (`apiItem` with `started`, `phase`, `holder`; heartbeats relative to `Date.now()`): a live claim gates the issue with `grooming` and the sibling
    stays `ready`; a hand claim 16 minutes old stays `ready`; a run-held claim 16 minutes old is gated; in review plus a live claim reads in progress, then
    `a PR is open for this item`.
- [ ] **Step 3: Run both and see them fail.** `pnpm exec jest test/guards/progress-block-twin.test.ts` and
      `node scripts/test-tmpdir.mjs skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs skills/backlog-orchestrate/tools/orchestrate.test.mjs`.
      Expected: the new cases fail, the old ones pass.
- [ ] **Step 4: Implement.** `parseItemForGate`'s `frontmatter` also keeps `started` and `phase`, absent when the file has none, and its comment names the
      second reader. Both content branches of `gateEntry` wrap the existing gates in `inProgressGate`; the `<base>` branch takes the two keys from
      `readItemForGate(entry.path)` and nothing else from it. The `committed === null` branch does not change. `trackerCandidates` wraps `inReviewGate`. The
      comment on the copy names `client/src/lib/item-progress.ts` and the twin guard.
- [ ] **Step 5: Run** the twin guard, every `skills/backlog-orchestrate/tools/*.test.mjs`, and every hit of
      `grep -ln "orchestrate.mjs" test/guards/*.ts test/agents/agents-shared.test.ts`. Expected: PASS.
- [ ] **Step 6: Docs.** `SKILL.md`: one statement at the gate reasons that an item somebody is grooming or executing is gated with that reason, read from the
      working copy (files) or the claim (tracker), and is a wait rather than a groom job; correct the three later sentences that call every `ungroomed` item
      groom work (~383, ~1236, ~1340) to allow for it; add the statement's `[needle, rule]` pair to the `RULES` of the case
      `the body keeps the rules whose stories moved to references/`. No issue or bug ids in the body. `references/tracker.md` §3: the gate skips a held issue
      first and `claimed elsewhere` settles the race after it; a claim left by an ended run is cleared by hand with `backlog.mjs start <n>` then
      `backlog.mjs stop <n> --abandon`. `orchestrator.md`: one bullet of at most 80 words, no link, naming the two copies, the guard, and the working-copy read.
      `docs/subsystems/skills.md`: the gate beside `executeHeldGate`. Run `claude-rules.test.ts` and `orchestrate-prompts.test.mjs`. Expected: PASS.
- [ ] **Step 7: Commit** as `feat(orchestrate): gate an item a session is already working`. The runner half takes effect only after merge, push and
      `pnpm run plugin:sync`; the final report says so.

### Task 3: Check it on screen

**Files:** none, unless a defect turns up.

- [ ] **Step 1: Run `/ui-verify`** on the Orchestrate sheet against the spec's **Sheet** section (there is no mock), with fixture data in a temporary home,
      never the live registry or run state, and on ports of its own. States: one of three items in progress under `any`; the same under a limit; all in
      progress; none. Light and dark, wide and 375 px. Expected: the hidden line and the sentence read as the spec has them, once each, and nothing overflows.
- [ ] **Step 2: Fix any defect with a test**, rerun Task 1's suites, and commit.
