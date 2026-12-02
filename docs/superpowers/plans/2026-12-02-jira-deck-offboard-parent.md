# Jira deck: sessions on an off-board lane parent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This plan specifies behaviour, signatures and exact test cases — not literal code** (overrides the writing-plans template). Write the bodies yourself;
> disagree with the plan where the code says otherwise, and say so in your report. Size is a soft budget.

**Goal:** A live session whose key is an off-board lane's parent gets an Agents deck card on that board.

**Architecture:** `jira-list.ts` gains a stub builder for an off-board lane parent (beside `stubIssue`, reusing `stubType`); `boardAgents` takes those stub
issues as an extra key set with `parent: null`; `JiraBoardView` builds them from the lanes and keeps an off-board entry in the deck while its lane is drawn.
No change to `DeckEntry`, lane headers, cards, the List or Detail.

**Tech Stack:** React 18 + TypeScript client, jest + Testing Library (jsdom).

**Spec:** `docs/superpowers/specs/2026-12-02-jira-deck-offboard-parent-design.md`

**Mock:** drawn live over the "My sprint tasks" board on 2026-12-02 (no file). Picked: the deck card only, looking exactly like any other deck card — no
`not on this board` pill on it, no state line and no Open control on the off-board lane header.

## Global Constraints

- Deck card only. The off-board lane header draws exactly what it draws today.
- No `not on this board` pill (or any new tag) on the deck card.
- `DeckEntry`'s type does not change; the off-board entry's `issue` is a real `JiraIssue` built from the lane stub, and its `parent` is `null`.
- Nothing invented: null stub `type` → `stubType('')`'s reading `{ name: '', level: 0, subtask: false }`; null stub `status` → `{ name: '', category: 'new' }`;
  empty stub `summary` → the key.
- Read `.claude/rules/board.md` and `.claude/rules/tests.md` before editing (`client/src/**`, `test/**`).
- Comments explain why, at the repo's existing density; wrap new prose at 160 columns.

## Review Focus

1. A session on a key that is neither on the loaded list nor an off-board lane head still draws no card (the existing "off every board → no board" ruling).
2. A filter or search that hides the off-board lane hides its deck card too; one that keeps the lane keeps the card even though the stub's own fields do not
   match the filter.
3. An off-board parent with both a live session and a `starting` reservation draws two cards in `deckOrder`, ids distinct.
4. Clicking the title of the off-board card opens Detail on that key with no off-board read (`GET /api/jira/issue/<KEY>` from `useOffBoardParent`) and does
   not disable the lane header's title.
5. The off-board lane header gains nothing — no `[data-testid="session-line"]`, no Open control — while its key has a live session.

---

### Task 1: The stub issue and `boardAgents` over off-board keys

**Files:**
- Modify: `client/src/lib/jira-list.ts` (beside `stubIssue`, line ~104)
- Modify: `client/src/lib/jira-deck.ts` (`boardAgents`, line ~93; the file header comment's "a session on a ticket off every loaded list shows on no board")
- Test: `test/jira/jira-lib.test.ts` (the `lib/jira-deck` describe, line ~2108, and its nested `boardAgents and deckCrumb on the lane model`, line ~2167)

**Interfaces:**
- Produces: `offBoardIssue(ref: JiraParentRef, site: string): JiraIssue` and `offBoardLaneIssues(lanes: JiraLanes, site: string): JiraIssue[]` in
  `jira-list.ts`; `boardAgents(issues, parentOf, payload, live, offBoard?: readonly JiraIssue[])` in `jira-deck.ts` (default `[]`, so every existing caller and
  test is unchanged).

- [ ] **Step 1: Write the failing tests** in `test/jira/jira-lib.test.ts`

  `offBoardIssue` (new `describe('offBoardIssue')`, import it from `../../client/src/lib/jira-list`):
  - full stub `{ key: 'PAY-1', summary: 'Checkout v2', type: { name: 'Epic', level: 1, subtask: false }, status: { name: 'In Progress', category: 'indeterminate' } }`,
    site `'acme.atlassian.net'` → `key 'PAY-1'`, `summary 'Checkout v2'`, `project { key: 'PAY', name: 'PAY' }`, `type` and `status` equal to the stub's,
    `parent null`, `assignee null`, `url 'https://acme.atlassian.net/browse/PAY-1'`.
  - `type: null, status: null, summary: ''`, site `''` → `type { name: '', level: 0, subtask: false }`, `status { name: '', category: 'new' }`,
    `summary 'PAY-1'`, `url ''`.

  `offBoardLaneIssues`: a fixture `wide = [...deep, p51]` where `p51 = issue({ key: 'PAY-51', summary: 'Refund form', parent: { key: 'PAY-5', summary:
  'Refunds', type: { name: 'Story', level: 0, subtask: false }, status: { name: 'To Do', category: 'new' } } })` (a second off-board parent, with non-null
  type and status, distinct from PAY-1's null ones). `offBoardLaneIssues(laneBoard(wide), '')` → keys equal to `laneBoard(wide).lanes` filtered to
  `kind === 'off'`, in that order, i.e. both `PAY-1` and `PAY-5`; PAY-1's summary `'Checkout v2'` (the lane stub — the fresher sibling's copy) and type
  `{ name: '', level: 0, subtask: false }`; PAY-5's summary `'Refunds'`, type `Story`, status `To Do`. Over `[top, child, other]` (no off-board parent) → `[]`.
  Do not add `p51` to `deep` itself — the existing lane-model cases are pinned to it.

  `boardAgents` with `offBoard` (in the nested describe, `agentsOn` extended or a sibling helper passing `offBoardLaneIssues(laneBoard(deep), '')`):
  - links `PAY-1` `permission` started 1 h ago and `PAY-42` `working` 2 h ago → `['PAY-1:permission', 'PAY-42:working']`; the PAY-1 entry has `parent` null,
    `issue.summary 'Checkout v2'`, `id 'PAY-1:w'`-style `<key>:<sessionId>`.
  - the same payload WITHOUT `offBoard` → no PAY-1 entry (today's behaviour pinned).
  - `live { 'PAY-1': reservation(1) }`, empty payload → one entry, `state 'starting'`, `issue.key 'PAY-1'`, id `'starting:PAY-1'`.
  - link `PAY-1` working AND `live { 'PAY-1': reservation(1) }` → two entries, ids distinct.
  - over `wide`: links `PAY-1` `working` 3 h and `PAY-5` `plan` 1 h → `['PAY-5:plan', 'PAY-1:working']`, PAY-5's `issue.summary 'Refunds'`, PAY-1's
    `'Checkout v2'` (each entry its OWN stub).
  - link `PAY-99` (neither loaded nor a lane head) with `offBoard` passed → `[]`.

- [ ] **Step 2: Run and see them fail**

  Run: `pnpm exec jest test/jira/jira-lib.test.ts -t "offBoard|boardAgents"`
  Expected: FAIL — `offBoardIssue` / `offBoardLaneIssues` not exported; the PAY-1 cases draw nothing.

- [ ] **Step 3: Implement**

  - `offBoardIssue`: the `stubIssue` shape with the stub's objects in place of the snapshot strings (see Global Constraints for the null readings);
    `parent: null`. Doc comment: why it exists (the deck's off-board card, spec link) and that Detail needs only its key.
  - `offBoardLaneIssues`: every lane in `lanes.lanes` (off lanes are always roots, `laneBoard`'s comment) with `kind === 'off'` and a non-null `stub`, mapped
    through `offBoardIssue`, in lane order.
  - `boardAgents`: add the `offBoard` keys to its `on` map with `parent: null`; an `offBoard` key already in `issues` is ignored (the loaded issue wins —
    cannot happen via `offBoardLaneIssues`, but keep the map honest). Update the header comment and `boardAgents`' doc: an off-board lane head counts for the
    deck; a key off every list and heading no lane still shows on no board.

- [ ] **Step 4: Run and see them pass**

  Run: `pnpm exec jest test/jira/jira-lib.test.ts`
  Expected: PASS, whole file.

- [ ] **Step 5: Commit**

  `git add client/src/lib/jira-list.ts client/src/lib/jira-deck.ts test/jira/jira-lib.test.ts` then
  `git commit -m "feat(jira): boardAgents counts off-board lane parents"`

### Task 2: The board draws the off-board card, filtered by its lane

**Files:**
- Modify: `client/src/components/jira/JiraBoardView.tsx:175-196` (the memo that builds `deck`/`cells`, and `drawnOff`)
- Modify: `.claude/DESIGN.md` §8.9.1 (the deck's "which sessions" sentence) and `docs/subsystems/board.md` if it states the on-board-only rule — `grep -n "no board\|loaded list" ` both first
- Test: `test/jira/jira-board.test.tsx` (`describe('Run ▾ on the card, and the deck card for a live key')`, line ~1434 — its `renderRun` and `deckCards`;
  ALPHA's list puts PAY-131 under off-board PAY-99, summary `'Payments platform'`)

**Interfaces:**
- Consumes: `offBoardLaneIssues(lanes, site)` and `boardAgents(…, offBoard)` from Task 1.

- [ ] **Step 1: Write the failing tests** (copy how the PAY-131 deck-card test at line ~1538 makes a live session)

  - a live session on `PAY-99` → exactly one `.jira-deck-card[data-key="PAY-99"]`; its `.jira-deck-title` reads `'Payments platform'`; it has no `.ui-fold`
    and no `'not on this board'` text inside it.
  - the same → `headOf('PAY-99')` has no `[data-testid="session-line"]` and no `Open in Desktop` / `Desktop` control (header unchanged).
  - a live session on a key on no list and heading no lane (e.g. `PAY-777`) → no deck card for it.
  - per-key filter, two off-board lanes: add `PAY-191` under off-board `PAY-998` (as the `reading an off-board parent` describe does at line ~1169) to
    ALPHA's list, live sessions on both `PAY-99` and `PAY-998`; a search matching `PAY-131`'s summary only (PAY-99's lane drawn, PAY-998's not; neither
    stub's summary matches) → the PAY-99 deck card is there and the PAY-998 one is not; a search matching `'Ledger export'` → the reverse.
  - clicking the PAY-99 card's title opens Detail with no off-board read: hold the issue read with `answerReads({ 'PAY-99': () => deferred.promise })`
    (helpers at line ~348), click the deck title, and assert WHILE it is pending that the Detail dialog is up (a click routed through
    `useOffBoardParent.ask` would open nothing until the read settles) and `headOf('PAY-99')`'s `.jira-lane-title` is not disabled.

- [ ] **Step 2: Run and see them fail**

  Run: `pnpm exec jest test/jira/jira-board.test.tsx -t "deck card"`
  Expected: the PAY-99 cases FAIL (no card); the PAY-777 and header cases pass already.

- [ ] **Step 3: Implement**

  In the memo: `const offBoard = offBoardLaneIssues(lanes, data?.site ?? '')`; pass it to `boardAgents`; compute the views first, take the drawn off-board
  keys from them (the same reading `drawnOff` uses — move `drawnOff` into the memo's output or derive it once and share it, so the two cannot disagree); the
  deck keeps an entry whose key is an off-board key only while that key is drawn, and every other entry by `matches(e.issue)` as today. `cells` stays fed
  by the unfiltered agents (spec: off-board cells are never read). Add `data?.site` to the memo's deps. Update the comment above the memo.

  Docs: one sentence each in DESIGN.md §8.9.1 and (if it carries the rule) `docs/subsystems/board.md`: an off-board lane's parent counts as on the board
  for the deck; its card is an ordinary deck card; the header is unchanged.

- [ ] **Step 4: Run and see them pass, plus the source guards**

  Run: `pnpm exec jest test/jira/jira-board.test.tsx test/jira/jira-lib.test.ts test/jira/jira-sections.test.tsx test/jira/jira-launch.test.tsx test/jira/jira-delivery-surfaces.test.tsx`
  then `grep -l "boardAgents\|offBoardLaneIssues\|offBoardIssue" test/ -r` and add any other hit to the run; then `pnpm run typecheck`.
  Expected: all PASS, typecheck clean.

- [ ] **Step 5: Commit**

  `git add client/src/components/jira/JiraBoardView.tsx test/jira/jira-board.test.tsx .claude/DESIGN.md` (+ `docs/subsystems/board.md` if changed) then
  `git commit -m "feat(jira): deck shows sessions on an off-board lane parent"`

### Task 3: `/ui-verify`

- [ ] Run `/ui-verify` against the live board (client from this worktree on a spare Vite port proxying to the API on 4322), with `page.route` fixture data for
  `**/api/jira/sessions*` giving a live `permission` link on an off-board lane key, light theme (`daylight`). Compare against the picked mock as described
  in the header: an ordinary deck card for the parent (amber "Waiting for permission"), no pill, header unchanged. Assert
  `document.documentElement.scrollWidth <= innerWidth` at 1440 and 800 widths. Fix defects on the branch.
