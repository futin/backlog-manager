# Jira › Board — drag a card to move its status

Date: 2026-12-02 · Branch: `feat/jira-board-dnd` · Mock: [`2026-12-02-jira-board-dnd-mockups/drag-over-zones.jpg`](2026-12-02-jira-board-dnd-mockups/drag-over-zones.jpg)

## 1. Intent

Jira › Board shows each tracked board as parent lanes with three category tiles, To Do, In Progress and Done (`JiraLaneBoard`, `JIRA_COLUMNS`). Today the
only way to move a ticket's status from here is to open it (the issue modal or the ticket page) and use the Status chip's Move-to popover (`JiraMoveRows`).
The user wants Jira's own gesture: grab a card, drop it where it should go, and the ticket is transitioned in Jira. The point is speed: a move is a single
gesture without opening the ticket. Success means a board move takes one drag, and lands in exactly the status the user aimed at.

The model is Jira Cloud's board: while a card is dragged, each column splits into one drop zone per transition Jira offers for that card, labelled with the
transition's name, a `↓`, and the status it lands in (user's reference screenshot, 2026-12-02). This matters more here than in Jira because our tiles are
status **categories**, not statuses: TIMIFY's To Do tile also holds `In Review` and `In Testing`, so "dropped on To Do" alone would be ambiguous. A zone per
transition makes the drop itself say which status.

## 2. Goals, non-goals, anti-goals

**Goals**

- Drag any card on the Board to a transition zone in its own lane and have the ticket transitioned through the existing `POST /api/jira/issue/transition`.
- Zones show exactly the transitions Jira offers the ticket right now, so a drop never asks for a transition the server would refuse as `transition not offered`.
- Works with a mouse, on touch (the board is served to a phone over the tailnet, `pnpm run tailnet`) and from the keyboard.
- The card shows where it went straight away and says so honestly while the write is in flight; a refused write puts it back and says why.

**Non-goals**

- Moving a card to another lane (re-parenting). A drop outside the card's own lane is not a target.
- Reordering cards within a tile (Jira's rank). The tile's order stays the existing sort.
- Dragging a lane header. Header issues are in no column today and stay that way.
- Drag on the List view, the Sessions page, the Mentions page or anywhere outside Jira › Board.
- Assigning, or any write other than the transition.
- Jira transition screens (transitions that require fields). The existing transition endpoint does not fill fields today, and this spec does not change it; a
  transition Jira refuses for a missing field comes back as an ordinary failure (§4.5).

**Anti-goals** (would make this a failure even if it technically works)

- A drop that lands the ticket in a status other than the one the zone named.
- A click on a card that no longer opens the issue modal, or a Cmd/Ctrl/middle-click that no longer opens the ticket page, or a click on `Run ▾` inside the card
  that starts a drag instead of opening its menu.
- On a phone, a finger scrolling the board starts a drag instead.
- Escape closing anything else while a drag is active, or a drag surviving an Escape.
- Breaking the served build's CSP (`style-src 'self'`, no inline `<style>`, no `style=` in markup). Dev has no CSP, so this only shows on the built app.

## 3. Constraints (from the repo)

- **The write already exists and is authorised.** CLAUDE.md lists the Jira issue status, through `/api/jira/issue/transition`, among the writes this server
  makes. No new server route, and no change to the poller's transition validation. The server re-reads the issue after the write and answers
  `JiraIssueWriteResult { ok, reread }`; `reread: false` is still a landed write (see `postWrite` in `JiraTicketBody.tsx`).
- **The card does not carry its transitions.** They come from `GET /api/jira/issue/:key` (`JiraIssueDetail.transitions`), a Jira round-trip. The drag must
  get them before it can draw zones.
- **Board refresh is `nudge`.** A landed write bumps `JiraView`'s `nudge`, which makes `useJiraBoard` re-read the list at once (`usePickedJiraBoard`). The
  board-side drop must go through the same `onWrote` path the modal uses, not a new refresh.
- **Escape has one owner** (`.claude/rules/board.md`, `useDialogEscape`). A drag in progress must join that stack while it is active, like `Confirm` and
  `Popover` do: not counted among the ten dialogs, Escape cancels the drag and nothing under it. Whatever library is used, its own Escape handling must never
  let one Escape reach an entry beneath the drag's; §4.6 says how.
- **CSP**: inline styles only through CSSOM. React's `style` prop is CSSOM and is fine; anything that injects a `<style>` element or writes a `style=`
  attribute string is not.
- **One home per derivation / per look** (`one-home.test.ts`, board.md). The zone derivation lives in `client/src/lib/jira-moves.ts` (beside
  `transitionOptions`; `columnOf` stays in `lib/jira.ts` — the module was split by #699 after this design shipped); a zone's look, if drawn by more than one component, lives in `components/ui/`. Every new component cites its `.claude/DESIGN.md`
  subsection, which this change adds under §8.9.1.
- **Layout**: tiles are a 3-column grid on desktop and stack to one column at ≤700 px (`.jira-lane-cells`). Zones must work in both.
- **Source guards**: the client tree is counted by several `test/` suites. Before pushing, grep `test/` for every hook or helper the change adds a caller of
  (CLAUDE.md "Touched includes the source guards").

## 4. Design

### 4.1 Approaches considered

| Approach | Trade-off | Verdict |
| --- | --- | --- |
| **A. Popover on drop**: drop on a tile, then pick the status from a popover when the tile has more than one | Keeps tiles untouched while dragging, but every ambiguous move costs a second click, and the user cannot see where a card may go until after letting go | Rejected |
| **B. Jira-style zones while dragging**: every tile splits into one zone per offered transition | The drop is the whole decision; the user sees every legal destination as soon as the card lifts; matches the tool they already know | **Picked** (user, 2026-12-02, from their Jira screenshot and the live-board mock) |
| **C. Columns per status**: replace the three category tiles with one column per status | Removes the ambiguity at the root, but it is a redesign of the lane board (parent-lanes spec) and makes lanes very wide | Rejected: out of scope |
| **C′. First status wins**: take the first transition into the dropped category | Simplest, but can silently land in the wrong status (anti-goal 1) | Rejected |
| Zones only on hover (variant of B) | Calmer screen, but no upfront sign of where a card can go | Offered with the mock; user kept zones on every tile |

**Library (my call, stated to the user):** `@dnd-kit/core`, not native HTML5 drag and drop. Native drag has no touch support, and the board is used from a
phone; dnd-kit brings pointer, touch and keyboard sensors and screen-reader announcements, and it moves the dragged element through React's `style` prop
(CSSOM), which the CSP allows. It adds one client dependency. The builder may use the matching `@dnd-kit/utilities`, but no other dnd-kit package is needed
(there is no sorting).

### 4.2 What the user sees (mock: `drag-over-zones.jpg`)

The mock was drawn over the live board in the light theme with TIMIFY-29698's real transitions: `In Testing`, `To Do`, `In progress`, `Done`,
`In Review (2)`; the card's status is `To Do`.

1. **Lift.** The card follows the pointer as a floating copy with a slight tilt and a stronger shadow. Its own slot stays in place, faded with a dashed
   outline, so the tile doesn't reflow under the pointer.
2. **Zones.** Every tile of the card's own lane is covered, below the tile head, by its zones, stacked and sharing the tile's height equally. The tile's
   minimum height grows so each zone is a comfortable target. A zone reads: transition name; `↓`; the landing status in a small pill. In the mock, the To Do tile shows
   `In Testing ↓ In Testing` and `In Review (2) ↓ In Review`, In Progress shows `In progress ↓ In Progress`, and Done shows `Done ↓ Done`.
3. **What goes where.** A zone sits in the tile of its landing status's category (`columnOf` logic applied to `transition.to.category`). Transitions that land
   in the card's **current** status are left out (`To Do` in the mock); there is nothing to move to. A tile with no zone at all draws a quiet
   `No move here` in the tile's body and is not a drop target. Zone order within a tile is Jira's transition order.
4. **Hover.** The zone under the pointer gets the accent border, a light accent wash, and its status pill turns accent.
5. **Focus on the lane.** Every other lane dims (about 40% opacity) for the length of the drag. Tiles of other lanes are not targets.
6. **Loading.** The transitions arrive after the card lifts. Until they do, each tile of the lane shows a single `loading…` zone that is not a drop target. If
   the read fails, each tile shows one non-droppable zone reading `transitions unavailable` (the Status chip's word for the same failure,
   `JiraTicketBody`'s `moveBlock`), with the `failureOf` sentence as its `title`, and dropping does nothing. If the read succeeds with no transition other
   than to the current status, every tile reads `No move here`.
7. **Cancel.** Escape, or a drop outside every zone (the lane head, a tile head, another lane, the band), cancels: the card returns, nothing is written. The
   origin slot is under its tile's zones and is not a cancel target; a release there lands on whichever zone covers it.

### 4.3 Drop → write

1. A drop on a zone sends `{ key, transitionId }` to `POST /api/jira/issue/transition` through the same `sendJson` + `failureOf` pair `JiraTicketBody`'s
   `postWrite` uses (one home: the builder should lift `postWrite` into `lib/` rather than copy it).
2. **Optimistic placement.** The card is drawn in the target tile at once, with its status word replaced by the landing status's name and a `moving…` mark.
   This is client state held by the Board, keyed by issue key, carrying the landing status. It is applied to the issue's status BEFORE the board's filters
   and `laneViews` run, so a filter that hides the landing status hides the moved card at once, as a Jira-side move would. It is cleared when the
   board list (`useJiraBoard`'s data; the nudge re-reads it at once, `off` boards included) shows the issue in that status by name, or when the write
   fails. It is also cleared 30 s after the write landed, so a card can never stay in `moving…`. After that the card is drawn wherever the list
   says, with no mark. This covers a `reread: false` landing, where the list may lag Jira until the next sweep.
3. **Landed** (2xx, whatever `reread` says): call the same `onWrote` path the modal uses, so `JiraView` bumps `nudge` and the board re-reads at once. The
   `moving…` mark clears when the fresh list agrees.
4. **Refused or failed** (non-2xx, or the request dropped): the card goes back to its tile. The failure sentence shows on the card, in the place the card
   already draws transient state (the builder picks the exact element; it must be readable without hovering, and clear itself after a few seconds or on the
   next drag).
5. Only one write per card at a time: a card in `moving…` cannot be lifted again until it settles. Other cards stay draggable.

### 4.4 Input

- **Pointer (mouse):** a drag starts after the pointer moves a few pixels with the button down (activation distance), so a plain click still opens the
  modal and Cmd/Ctrl/middle-click still opens the ticket page. A press that starts on `Run ▾` or any other button or link inside the card never starts a drag.
- **Touch:** a drag starts after a short press-and-hold, with a small movement tolerance. A swipe scrolls the page as today.
- **Keyboard:** Enter keeps opening the issue modal, as today (pinned by `test/jira/jira-board.test.tsx`). **Space lifts** the focused card; it no longer
  opens the card, so `JiraCard`'s `onKeyDown` keeps Enter only. dnd-kit's `KeyboardSensor` is configured with `keyboardCodes` set to start = Space, end =
  Space, cancel = Escape (§4.6 Escape). The lift focuses **no** zone. Arrow keys step through the lane's droppable zones in reading order: tile by tile
  (To Do, In Progress, Done), top to bottom within a tile, the same order at every width. Down and Right go to the next zone, Up and Left to the previous,
  and the first press of either goes to the first zone; there is no wrap. The zone in focus takes the hover look. Space drops on the focused zone; Space
  with no zone focused cancels and writes nothing. While the lane shows `loading…`, `transitions unavailable` or only `No move here`, there are no zones,
  so arrows do nothing and Space cancels. Enter is ignored for the length of a drag (it does not open the modal). Escape cancels. The library's
  screen-reader announcements are worded in our terms, for example `Lifted TIMIFY-29698`, `Over In Progress via In progress`, `Moved to In Progress`,
  `Cancelled`.
- **Prefetch (builder's call):** the transitions read may start on pointer-down or keyboard focus, before activation, to hide the round-trip. A read that
  came back for a key that is no longer being dragged is dropped. Nothing is cached across drags: transitions depend on the current status, and a stale
  list would offer a transition the server refuses.

### 4.5 Edge cases

- **The filters hide the landing status.** The card leaves the board after the move, exactly as if it had been moved in Jira. No special case.
- **The cell is cut** (`+ N more`). Zones cover the whole tile regardless. A card moved into a cut tile may land past the cut, and the existing `laneCell`
  rules decide whether it shows.
- **A card with a live session.** It stays draggable: the modal's Move-to allows the same write, and this is the same write.
- **Transition needs a screen (required fields).** Jira refuses it. That is an ordinary failure (§4.3.4) with Jira's message. No field form.
- **Board re-reads mid-drag** (poll lands). The drag keeps going on the card's key. If the card has left the lane, or left the board, the drop is treated as
  a cancel.
- **The board has no write access** (Jira 401 or 403). Ordinary failure.
- **Phone width.** The tiles stack, so the zones stack inside each one. The board scrolls automatically while a card is dragged near the top or bottom edge.
  dnd-kit's auto-scroll is acceptable.

### 4.6 Settled after the builder check

- **Zones are an overlay inside each tile**, as the mock draws them: below the tile head (which stays readable), covering the tile's cards, with the origin
  card's faded slot still in place underneath. Each zone is its own droppable, with an id that carries the lane key and the transition id. A tile with no
  zone is not registered as a droppable at all.
- **Statuses are matched by name.** `JiraIssue.status` carries `{ name, category }` and `JiraTransition.to` carries `{ name, category }`; neither has an
  id. Name is already the key Detail's Move-to uses (`JiraMoveRows`: `t.to.name === current`), so the zone filter, the optimistic status word and the
  `moving…` clear all compare `status.name`, never the category alone. A category-only compare would clear `moving…` at once on a To Do → In Review move.
- **Escape**: dnd-kit's own sensors end the drag on Escape: the `KeyboardSensor` through its cancel code (Escape, its default), the pointer and touch
  sensors through their own key listener. dnd-kit 6 has no imperative cancel, so the stack cannot end a drag itself. Its job is to **absorb** the key:
  from activation, the Board registers one `useDialogEscape` entry whose close does nothing. It is removed one macrotask after the drag ends (drop or
  cancel), never in the same event dispatch. So whichever of dnd-kit's listener and the stack's `window` listener runs first, the drag's entry is still
  topmost when the stack reads it, and one Escape cannot also close a popover or dialog beneath. This covers mouse, touch and keyboard drags alike.
- **Cards past a cell's cut** (`+ N more`, not rendered) cannot be dragged until the cell is opened. That is intended.
- **Ownership**: the optimistic map and the drop write live in `JiraBoardView`, or in a hook it calls, because the status patch must apply to the loaded
  list before the lane model (`usePickedJiraBoard`), the filters and `laneViews` read it (`JiraBoardView.tsx`'s `views` memo); every reader of the list on
  the page — lanes, filters, deck, List, band counts — sees the patched status. The drag context and the zones live in `JiraLaneBoard`, which gets the drop
  handler and the set of `moving…` keys as props. The write is lifted from `JiraTicketBody`'s `postWrite` into `lib/`. `JiraBoardView` gets an `onWrote`
  prop from `JiraView`, wired to the existing nudge bump, the same callback the modal's frame calls. The map is keyed by issue key and survives a
  Board | List switch. A write that settles after the page unmounts (a board pick, leaving Jira) still calls `onWrote`, since `JiraView` owns the nudge,
  and writes no state of the unmounted page (mounted ref, as `useJiraBoard` does).

## 5. Tests the change needs

Cases only; the implementer writes them.

- **Zone derivation** (pure, `transitionZones` in `lib/jira-moves.ts`, `lib/jira.ts` before #699): given a status and a transition list, it returns zones grouped by column slug, in Jira's order, without any
  transition whose `to.name` equals the current status. Cases: the mock's list (To Do: In Testing, In Review (2); doing: In progress; done: Done); a
  card in `In Review` (`To Do` and `In Testing` then both land in the To Do tile); an empty list (every tile empty); two transitions landing in one status
  (both zones, each with its own transition name); an unknown category (goes to `todo`, as `columnOf` does).
- **Drop write:** a drop posts exactly `{ key, transitionId }` of the zone; a 2xx with `reread: false` counts as landed and calls `onWrote`; a 400 restores
  the card and shows the `failureOf` sentence.
- **Optimistic state:** the card is drawn in the target tile with `moving…` until the list agrees; it clears on failure and on the timeout; a `moving…` card
  cannot be lifted.
- **Click preserved:** a click without movement opens the issue modal; a modified click opens the page; a click on `Run ▾` opens its popover; Enter on a
  focused card opens the issue modal. None of them posts anything.
- **Keyboard drag:** Space on a focused card lifts it (and opens nothing); Space again with no arrow pressed cancels and posts nothing; arrows reach the
  zones in reading order, stopping at the ends; Space posts the focused zone's transition; Escape mid-drag posts nothing; Enter mid-drag opens no modal;
  during `loading…` arrows do nothing and Space cancels.
- **Escape:** while dragging, one Escape cancels the drag and nothing else. Keyboard drag: with the board's Filters popover open beneath. Pointer drag: a
  `Popover` cannot stay open through the press that starts the drag (`Popover.tsx` closes on an outside `pointerdown`), so a bare `useDialogEscape` probe
  is mounted beneath instead, as `test/jira/jira-delivery-tab.test.tsx` does, and must not be called. The stack holds the drag's entry from activation
  until one macrotask after the drag ends, and not after. The same case is repeated by hand on the served build (§5 CSP).
- **Lane scoping:** zones are drawn only in the dragged card's lane; other lanes are marked dimmed and contain no drop targets.
- **CSP:** the served build (`pnpm run docker:run`, or the build served by the API) runs a drag with no CSP violations in the console.

## 6. Docs

- `.claude/DESIGN.md` §8.9.1 gains the drag: the zones, hover, dimming, `moving…`, the failure line, and the mock.
- `.claude/rules/board.md`'s Escape bullet gains the drag as a non-dialog entry, next to `Confirm` and `Popover`.
- `docs/subsystems/board.md` gets a short paragraph on the drag, including that it is the Board's only write path besides the modal's.

## 7. Calls I made (the user can overturn)

- `@dnd-kit/core` as the drag library (touch + keyboard).
- Transitions to the current status are left out; a tile with no zone reads `No move here`.
- Optimistic placement with a `moving…` mark, and a safety timeout.
- Live-session cards stay draggable.
- No cross-lane drops, no reordering, no List support.

## 8. Left to the builder

- The exact activation distance, and the touch delay and tolerance.
- Where the failure sentence sits on the card, and how long it stays.
- Whether the transitions read starts on pointer-down, on focus, or only on activation.
