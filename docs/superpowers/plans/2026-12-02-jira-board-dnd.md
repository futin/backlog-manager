# Jira › Board drag-and-drop — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan specifies behaviour and exact test cases, not literal code.** Write the code yourself from the signatures and expected values here. If a case
> here contradicts the spec, the spec wins; say so. Length here is a soft budget, never a reason to drop a rule.

**Goal:** Drag a card on Jira › Board onto a per-transition drop zone in its own lane, and transition the ticket in Jira through the existing write.

**Architecture:** Pure derivations in `client/src/lib/jira.ts` (zones per tile, the optimistic status patch, the lifted write). A hook `useJiraMoves`
called by `JiraBoardView` owns the optimistic map and the write, and patches the list inside `usePickedJiraBoard` before lanes, filters and views read it.
`JiraLaneBoard` owns the `@dnd-kit/core` context, the transitions read on lift, the zones overlay (`JiraDropZones`) and the Escape absorber.

**Tech Stack:** React 18.3, TypeScript, `@dnd-kit/core` 6.3.1 + `@dnd-kit/utilities` 3.2.2, Jest + Testing Library (jsdom), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-02-jira-board-dnd-design.md` · **Mock:** `docs/superpowers/specs/2026-12-02-jira-board-dnd-mockups/drag-over-zones.jpg`

## Global Constraints

- No new server route; the write is `POST /api/jira/issue/transition` with body exactly `{ key, transitionId }`. Any 2xx is landed, whatever `reread` says.
- Statuses compare by `name` only (`JiraIssue.status.name` vs `JiraTransition.to.name`), never by category alone.
- Copy, exact: zone `<transition name>` `↓` `<status pill>`; `No move here`; `loading…`; `transitions unavailable` (title = the `failureOf` sentence);
  `moving…`; announcements `Lifted <KEY>`, `Over <landing status> via <transition name>`, `Moved to <landing status>`, `Cancelled`.
- Optimistic safety clear: **30 s** after the write landed (`MOVE_SETTLE_MS = 30_000`, exported from `lib/jira.ts`).
- Keyboard: Enter opens the modal (unchanged, pinned at `test/jira/jira-board.test.tsx:876`); Space lifts/drops; Escape cancels; Enter ignored mid-drag.
- CSP: no `<style>` element and no `style=` string; React `style` prop only (dnd-kit's `CSS.Translate.toString`).
- Escape: one `useDialogEscape` entry from activation until one macrotask (`setTimeout(…, 0)`) after the drag ends; its close does nothing. It is **not**
  a dialog — the ten-dialog count does not move.
- Every new component cites its `.claude/DESIGN.md` §8.9.1 subsection in a header comment. Comments explain why, at the repo's density.
- Dependency added with pnpm only, to root `package.json` `dependencies` (the client has no package.json).
- Jest suites sit in `test/jira/`; jsdom suites settle mount fetches inside `act()` (`.claude/rules/tests.md`); fixture dates via `daysAgoDate`/`daysAgoStamp`.

## Review Focus

1. A poll that lands mid-drag and drops the card from the lane: release must cancel and post nothing (spec §4.5).
2. A transitions read that answers after the drag ended, or for another key: dropped, never draws zones on the next drag.
3. A second lift of a card still `moving…`: refused; other cards in the lane still lift.
4. Escape with an entry beneath the drag: the beneath entry is never called, by either listener order.
5. A write that settles after `JiraBoardView` unmounts: `onWrote` still called once, no React state write, no act() warning.

---

### Task 1: Pure derivations and the lifted write

**Files:**
- Modify: `client/src/lib/jira.ts` (beside `columnOf` line ~104 and `transitionOptions` line ~1259)
- Modify: `client/src/components/jira/JiraTicketBody.tsx:70-76` (`postWrite` removed; call the lib export)
- Test: `test/jira/jira-lib.test.ts`

**Interfaces — Produces:**
- `type JiraZones = Record<JiraColumnSlug, JiraTransition[]>`
- `transitionZones(current: JiraIssue['status'], transitions: readonly JiraTransition[]): JiraZones`
- `zoneOrder(zones: JiraZones): JiraTransition[]` — reading order: `todo`, `doing`, `done`, each in Jira's order.
- `interface JiraMove { to: JiraTransition['to']; landedAt: number | null }`
- `withMoves(issues: readonly JiraIssue[], moves: ReadonlyMap<string, JiraMove>): readonly JiraIssue[]` — same array reference when `moves` is empty or
  touches no key; otherwise a new array whose moved issues are new objects with `status` replaced by `move.to`.
- `postJiraWrite(path: 'assign' | 'transition', body: Record<string, string>): Promise<void>` — `postWrite`'s exact behaviour, moved.
- `MOVE_SETTLE_MS = 30_000`

- [ ] **Step 1: Failing tests** — `describe('transitionZones')`, using TIMIFY-29698's list from the mock: `In Testing`→In Testing/new, `To Do`→To Do/new,
  `In progress`→In Progress/indeterminate, `Done`→Done/done, `In Review (2)`→In Review/new.
  - status `To Do`/new → `todo: [In Testing, In Review (2)]`, `doing: [In progress]`, `done: [Done]` (the `To Do` transition dropped).
  - status `In Review`/new → `todo: [In Testing, To Do]` (both land in To Do's tile), `In Review (2)` dropped.
  - `[]` → all three arrays empty.
  - two transitions landing in one status (`Start` and `Resume`, both → In Progress) → `doing` holds both, in input order.
  - a transition whose `to.category` is unknown (cast) → in `todo`, as `columnOf` does.
  - `zoneOrder` of the first case → `[In Testing, In Review (2), In progress, Done]`.
  - `withMoves`: empty map returns the same reference (`toBe`); a map on a key absent from the list returns the same reference; one move on `A-1` returns a
    new array where `A-1.status` is `{ name: 'In Progress', category: 'indeterminate' }`, other issues `toBe` the originals; two moves (`A-1` → In
    Progress, `B-2` → Done) patch both, each to its own `to`, and a third issue stays `toBe`.
  - `postJiraWrite`: 200 resolves and posts `{ key, transitionId }` to `/api/jira/issue/transition`; a 400 `{ error: 'transition not offered' }` rejects with
    `failureOf`'s sentence for it.
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-lib.test.ts` → FAIL (exports missing).
- [ ] **Step 3: Implement** the exports above. Category→slug reuses `JIRA_COLUMNS` (one home with `columnOf`). Swap `JiraTicketBody` to `postJiraWrite`.
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-lib.test.ts test/jira/jira-detail.test.tsx test/jira/jira-ticket-page.test.tsx` → PASS.
- [ ] **Step 5: Commit** `feat(jira): derive board drop zones and lift the issue write into lib` (add files by path).

### Task 2: `useJiraMoves`, the list patch, and `onWrote` threading

**Files:**
- Create: `client/src/hooks/useJiraMoves.ts`
- Modify: `client/src/hooks/usePickedJiraBoard.ts:35-49` (second param; `raw` in the result)
- Modify: `client/src/components/jira/JiraBoardView.tsx` (props `onWrote`; call the hook; pass `moving`/`failures`/`onDrop` to `JiraLaneBoard`)
- Modify: `client/src/components/jira/JiraView.tsx:193` (pass `onWrote={() => setNudge((n) => n + 1)}` — the same bare nudge the modal's `JiraDetail` gets at
  `JiraView.tsx:202`; not `landed`, which also reloads the Jira status and the sessions payload (`JiraView.tsx:165`) — a transition needs neither)
- Test: `test/jira/jira-moves.test.tsx` (new, jsdom)

**Interfaces:**
- Consumes: `withMoves`, `JiraMove`, `postJiraWrite`, `MOVE_SETTLE_MS` (Task 1).
- Produces:
  - `usePickedJiraBoard(nudge: number, moves?: ReadonlyMap<string, JiraMove>)` — `list.issues` and `lanes` are built from `withMoves(raw, moves)`; new
    field `raw: readonly JiraIssue[]` (the unpatched list). The Sessions page passes nothing and is unchanged.
  - `useJiraMoves(onWrote: () => void): { moves: ReadonlyMap<string, JiraMove>; failures: ReadonlyMap<string, string>; move: (issue: JiraIssue, t:
    JiraTransition) => void; reconcile: (raw: readonly JiraIssue[]) => void; clearFailure: (key: string) => void }`
  - `JiraBoardView` prop `onWrote?: () => void`; `JiraLaneBoard` props `moving: ReadonlySet<string>`, `failures: ReadonlyMap<string, string>`,
    `onDrop: (issue: JiraIssue, t: JiraTransition) => void`, `onLift: (key: string) => void` (clears that key's failure).

Behaviour: `move` sets the map entry (`landedAt: null`) at once and calls `postJiraWrite('transition', { key, transitionId })`. Landed → `landedAt = Date.now()`
and `onWrote()`; failed → entry removed, `failures.set(key, sentence)`, the sentence cleared after 6 s or on `clearFailure`. `reconcile(raw)` drops every
entry whose issue in `raw` has `status.name === move.to.name`; a timer drops an entry `MOVE_SETTLE_MS` after `landedAt`. `move` on a key already in the map
does nothing. After unmount a settling write still calls `onWrote` and sets no state. `JiraBoardView` calls `reconcile(raw)` in an effect on `raw`.

- [ ] **Step 1: Failing tests** (`renderHook` with a mocked `fetch`, fake timers where stated):
  - `move` → map holds the key with `to` the transition's `to` before the fetch answers; fetch called once with body `{ key: 'A-1', transitionId: '31' }`.
  - 200 `{ ok: true, reread: false }` → `onWrote` called once; entry still present (`landedAt` set).
  - `reconcile` with `A-1` still `To Do` → entry stays; with `A-1` `In Progress` → entry gone.
  - fake timers: landed, no reconcile, advance 29 999 ms → present; +1 ms → gone.
  - 400 → entry gone, `failures.get('A-1')` is the `failureOf` sentence; advance 6 000 ms → gone; `clearFailure` clears it at once.
  - `move` twice on `A-1` while pending → one fetch.
  - unmount before the 200 resolves → `onWrote` called once; no act() warning (the act guard fails the test otherwise).
  - two keys: `move(A-1 → In Progress, id '31')` and `move(B-2 → Done, id '41')` → two fetches with those bodies; both 200; `reconcile` with `A-1` In
    Progress and `B-2` still To Do → only `A-1`'s entry gone; landings 10 s apart under fake timers → each entry clears 30 s after its own landing, not
    together; a 400 on `B-2` with `A-1` pending → `failures` has `B-2` only and `A-1`'s entry stays.
  - `usePickedJiraBoard(nudge, moves)` (mocked board fetch, `A-1` and `A-2` To Do) with a move on `A-1` → `list.issues` shows `A-1` In Progress and `A-2`
    To Do; `raw` still shows `A-1` To Do; the lane holding `A-1` carries the patched issue.
  The two `JiraBoardView` cases (doing cell, filter) are Task 3's, where the drop exists.
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-moves.test.tsx` → FAIL.
- [ ] **Step 3: Implement** the hook, the `usePickedJiraBoard` param (memoised so an empty map keeps `lanes` stable), and the threading. Add the `JiraLaneBoard`
  props now with `onDrop` unused until Task 3.
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-moves.test.tsx test/jira/jira-board.test.tsx && pnpm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(jira): hold optimistic board moves and patch the list before lanes`.

### Task 3: Pointer and touch drag with zones (cites the mock in every view)

**Files:**
- Modify: `package.json`, `pnpm-lock.yaml` — `pnpm add @dnd-kit/core@6.3.1 @dnd-kit/utilities@3.2.2` (read `.claude/rules/scripts.md` first)
- Create: `client/src/components/jira/JiraDropZones.tsx` (the per-tile overlay; header cites DESIGN.md §8.9.1 and the mock)
- Modify: `client/src/components/jira/JiraLaneBoard.tsx` (DndContext, sensors, transitions read, dimming, `DragOverlay`)
- Modify: `client/src/components/jira/JiraCard.tsx` (draggable root; `moving…` mark; failure line)
- Modify: `client/src/styles.css` near `.jira-lane-cells` (line ~1810) — zone, hover, dim, faded slot, tilt overlay, `moving…`, failure line
- Test: `test/jira/jira-board-dnd.test.tsx` (new, jsdom)

**Interfaces — Consumes:** `transitionZones`, `zoneOrder`, `fetchJiraDetail` (`lib/jira.ts:1244`), `failureOf`, Task 2's `JiraLaneBoard` props.

Look (mock `drag-over-zones.jpg`): float copy tilted with a stronger shadow; origin slot faded with a dashed outline; zones below each tile head, stacked,
sharing the tile height, tile min-height grown; zone = name, `↓`, status pill; hover = accent border, light accent wash, pill turns accent; other lanes at
~40% opacity. Use existing tokens (`--steel`, accent tokens in `shared/theme.css`); no new colour literals.

Behaviour: `PointerSensor` with an activation distance (≈6 px) and `TouchSensor` with a press delay (≈250 ms, tolerance ≈5 px) — exact values your call, put
them in named constants. A press starting on a `button`, `a` or `[role=menu]` inside the card never activates (filter in the sensor's activator or
`onPointerDown` guard). On drag start: `onLift(key)`, fetch `fetchJiraDetail(key)`; until it answers each tile in that lane shows one non-droppable
`loading…` zone; on reject one non-droppable `transitions unavailable` zone titled with the sentence; on answer `transitionZones(issue.status, transitions)`,
and a tile with none reads `No move here` and registers no droppable. An answer for a key that is no longer the active drag is dropped. Each zone is a
`useDroppable` with id `<laneKey>/<transitionId>` and `data: { lane, transition }`. Drop over a zone whose lane is the active card's lane, with the card
still in that lane in the current `views` → `onDrop(issue, transition)`; anything else → cancel, no write. A key in `moving` is `disabled` on `useDraggable`.
Cards past the cut are not rendered and so not draggable. `moving…` replaces nothing but adds a mark beside the status word (the status word already reads
the patched name). The failure line: `role="status"` under the title, the sentence verbatim, cleared by Task 2's timer or the next lift.

jsdom has no layout: stub `getBoundingClientRect` for `[data-zone]` and the card in the suite's helper so pointer collision resolves, and drive the pointer with
`fireEvent.pointerDown/Move/Up` (dnd-kit listens to pointer events). Keep the stub in the suite, not in `test/helpers/`.

- [ ] **Step 1: Failing tests:**
  - click without movement → `onOpenIssue` called, no POST; Cmd-click → `onOpenPage`; click on `Run ▾` → its popover opens, no drag, no POST.
  - pointer drag A-1 (status To Do, the mock's transitions) → `loading…` in each of A-1's lane tiles, then To Do tile zones `In Testing`, `In Review (2)`,
    In Progress `In progress`, Done `Done`; no `To Do` zone; other lanes carry the dimmed class and contain no `[data-zone]`.
  - drop on `In progress` → POST body `{ key: 'A-1', transitionId: '<its id>' }`; card shows `moving…` in the doing cell.
  - 400 `transition not offered` → card back in `todo`, failure line shows the `failureOf` sentence.
  - detail read 500 → each tile shows `transitions unavailable`, title = sentence; release posts nothing.
  - transitions only to the current status → every tile `No move here`; release posts nothing.
  - release over the lane head / another lane → no POST, card back.
  - a `moving…` card does not lift (no detail fetch on drag attempt); another card in the lane does; a card with a live session lifts.
  - board list re-read mid-drag without A-1 → release over a zone posts nothing.
  - detail answer arriving after the drag was cancelled → next drag of another card shows its own `loading…`, not A-1's zones.
  - `JiraBoardView` (rendered as `test/jira/jira-board.test.tsx`'s `renderPage` does, own fixtures): drop A-1 on `In progress` with the POST still pending →
    A-1's card is in `cell-<lane>-doing` before any board list re-read.
  - filter: two To Do issues `A-1` and `A-2`, status filter `To Do` only; drop A-1 on `In progress` → `A-2` still shows, `A-1` is gone from the board at once.
  - page level, through `JiraView`: drop A-1 → POST answers 200 → a second `GET /api/jira/boards/:id/issues` goes out (the nudge); answer it with A-1 In
    Progress → card in the doing cell with no `moving…`, before any timer advance (reconcile, not the 30 s clear).
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-board-dnd.test.tsx` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-board-dnd.test.tsx test/jira/jira-board.test.tsx test/jira/jira-delivery-surfaces.test.tsx test/jira/jira-session-open.test.tsx && pnpm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(jira): drag a board card onto a transition zone`.

### Task 4: Keyboard drag, Escape absorber, announcements

**Files:**
- Modify: `client/src/components/jira/JiraLaneBoard.tsx` (KeyboardSensor, coordinate getter, announcements, Escape entry)
- Modify: `client/src/components/jira/JiraCard.tsx:112-117` (`onKeyDown` opens on Enter only, and not while a drag is active)
- Test: `test/jira/jira-board-dnd.test.tsx`

Behaviour: `KeyboardSensor` with `keyboardCodes: { start: ['Space'], end: ['Space'], cancel: ['Escape'] }`. The lift focuses no zone; a custom
`coordinateGetter` steps the lane's zones in `zoneOrder` (Down/Right next, Up/Left previous, first press → first zone, no wrap), returning the target zone's
centre; collision for the keyboard resolves to the focused zone. Space with no focused zone, or with no zones (`loading…`, `transitions unavailable`,
`No move here`), ends as a cancel and posts nothing. `accessibility.announcements` worded per Global Constraints; `screenReaderInstructions` mention Space
and Escape. Escape absorber: a small component mounted from drag start that calls `useDialogEscape(() => {})`, unmounted by a `setTimeout(…, 0)` after
`onDragEnd`/`onDragCancel` (cleared on unmount).

- [ ] **Step 1: Failing tests:**
  - Space on a focused card → lifts (`Lifted A-1` in the live region), `onOpenIssue` not called; Enter on a focused card (no drag) → `onOpenIssue` called.
  - Space, Space → cancelled, no POST.
  - Space, ArrowDown ×3 → focus on the third zone in reading order (`In progress`); Space → POST with its id; announcement `Moved to In Progress`.
  - ArrowUp on the first zone stays on it; ArrowDown past the last stays on the last.
  - during `loading…` (detail held unresolved): ArrowDown, Space → no POST.
  - Enter mid-drag → `onOpenIssue` not called.
  - Escape mid keyboard drag with the board's Filters popover open → drag cancelled, popover still open, no POST.
  - Escape mid pointer drag with a `useDialogEscape` probe mounted beneath (shape of `test/jira/jira-delivery-tab.test.tsx`'s `Under`) → probe not called,
    no POST; after `jest.runOnlyPendingTimers()` the next Escape calls the probe.
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-board-dnd.test.tsx` → FAIL on the new cases.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-board-dnd.test.tsx test/jira/jira-board.test.tsx test/board/dialog-escape.test.tsx && pnpm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(jira): keyboard drag and Escape on the board drag`.

### Task 5: Docs

**Files:**
- Modify: `.claude/DESIGN.md` §8.9.1 (line ~626): the drag — zones, hover, dimming, faded slot, `moving…`, failure line, the mock path.
- Modify: `.claude/rules/board.md` Escape bullet: add the Board drag as a non-dialog entry beside `Confirm`, `Popover` and `SkillEditor` (absorbs only,
  removed one macrotask after the drag ends). Keep `Still ten dialogs counted.` and every name `test/guards/dialog-count-docs.test.ts` pins.
- Modify: `client/src/hooks/useDialogEscape.ts` header comment: name the drag entry among the non-dialog entries (no count change).
- Modify: `docs/subsystems/jira.md` near line 364 (the Board paragraph — the spec says `docs/subsystems/board.md`, but the Jira board is documented here;
  this plan follows the code's doc home): one paragraph — the drag, that it is the Board's only write path besides the modal's, the 30 s settle, Escape.
- Modify: `docs/subsystems/invariants.md` "Escape has one owner" section only if it enumerates the non-dialog entries (check; add the drag if it does).

- [ ] **Step 1:** Edit the five places.
- [ ] **Step 2: Run** `pnpm exec jest test/guards/dialog-count-docs.test.ts test/guards/claude-rules.test.ts test/guards/one-home.test.ts` → PASS.
- [ ] **Step 3: Commit** `docs(jira): document the board drag`.

### Task 6: `/ui-verify` against the mock

- [ ] **Step 1:** Run `/ui-verify` with the mock `docs/superpowers/specs/2026-12-02-jira-board-dnd-mockups/drag-over-zones.jpg`, in the light theme, on a
  pid-owned server from this worktree (not the user's running stack). Live data may have an empty board: use fixture data if so. Check desktop and 375 px
  widths, and the served build (`pnpm run build` then the API serving it) for CSP console errors during a drag.
- [ ] **Step 2:** Fix defects on the branch; commit `fix(jira): …` per defect.
- [ ] **Step 3: Before any push:** for every symbol this branch adds a caller of (`useDialogEscape`, `fetchJiraDetail`, `postJiraWrite`, `usePickedJiraBoard`,
  `failureOf`), `grep -l <symbol> -r test/` and run those suites too.
