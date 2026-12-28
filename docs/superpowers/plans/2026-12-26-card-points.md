# Story Points on the Board Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended here) or superpowers:subagent-driven-development to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A scored item's board card says how many points it is, and the Filters panel can narrow the board to items at or below a score.

**Architecture:** Client only. The card gains one more `Marker`, worded by the existing `pointsText`. The filter is plain state in `BoardView`, a seven-option
`Segmented` in the panel, and one predicate in `lib/orchestrate-draft.ts` that the Orchestrate sheet's `splitByPoints` also uses.

**Tech Stack:** React, TypeScript, jest + Testing Library, plain CSS in `client/src/styles.css`.

**Spec:** `docs/superpowers/specs/2026-12-26-card-points-design.md`. Mocks: `docs/superpowers/specs/2026-12-26-card-points-mockups/compare.jpg` (option A) and
`filter.jpg`.

**Override of the writing-plans skill:** steps name behaviour, signatures and exact test cases, never literal code, test code included (user's global CLAUDE.md).
The implementer may disagree with a step and say so. Size budgets are soft.

## Global Constraints

- Card copy: `1 point`, otherwise `<n> points`. Panel copy: heading `Max points`, hint `· hides items with no score`, options `Any` `1` `2` `3` `5` `8` `13`.
- Ink `--ink2` for the word; no fill, stroke or accent. Light and dark themes both come from the token.
- No `.ui-seg` or `.ui-marker` selector outside the primitives block of `styles.css` (design guard 7).
- No server or skill change; `shared/types.ts` gets a comment edit only. No sort, no Archive or Jira filter, no Orchestrate carry-over.
- Comments explain why, at the density around them; new text wraps at 160.
- Run only the suites touched, never the whole `pnpm test`.

## Review Focus

1. A limit with `Awaiting review` on and nothing left: reads `no matches`, not `no plans awaiting review` (Task 2).
2. An idea or refactor someone scored by hand: shows its word, and stays visible under a limit at or above it (Tasks 1 and 2).
3. A scored bug that aged into Archive, and a finished item under `Done`: both still show the word (Task 1).
4. The limit `13`: still hides unscored items, so it is not the same as `Any` (Task 2).
5. A new visit to the board: back on `Any`, with nothing about the limit in `localStorage` (Task 2).

## Files

| File | Change | Task |
| --- | --- | --- |
| `client/src/components/ui/Marker.tsx` | Modify: `points` tone, doc comment | 1 |
| `client/src/components/board/ItemCard.tsx` | Modify: leading marker, order comment | 1 |
| `client/src/styles.css` | Modify: `.ui-marker-points`; `.filter-bar-points` | 1, 2 |
| `client/src/lib/orchestrate-draft.ts` | Modify: `withinPoints`, `splitByPoints` uses it | 2 |
| `client/src/components/board/BoardView.tsx` | Modify: state, predicate, count, clear, panel section, empty text | 2 |
| `client/src/components/ui/Segmented.tsx` | Modify: "three or four options" comment | 2 |
| `shared/types.ts` | Modify: the `points` comment | 2 |
| `test/ui/ui-marker.test.tsx`, `test/board/board.test.tsx`, `test/items/archive.test.tsx` | Modify | 1, 2 |
| `test/helpers/filter-bar.ts`, `test/orchestrator/orchestrate-draft.test.ts` | Modify | 2 |
| `.claude/DESIGN.md` §8.3, `docs/subsystems/board.md`, `docs/superpowers/specs/2026-12-26-story-points-design.md` | Modify | 1, 2 |

---

### Task 1: The card says its points

**Mock:** `compare.jpg`, option A.

**Interfaces:**
- Consumes: `pointsText(points: number | undefined): string` from `client/src/lib/orchestrate-draft.ts`.
- Produces: `MarkerTone` includes `'points'`, class `ui-marker-points`.

- [ ] **Step 1: Failing tests.**
  - `ui-marker.test.tsx`: `points` joins the list of tones that land as their own class.
  - `board.test.tsx`: replace the case "draws no story points on a scored card" and its comment with: a groomed bug with `points: 5` has a marker row whose
    `.ui-marker` words are exactly `['5 points', 'groomed']` in that order; a task with `points: 1` reads `1 point`; an idea with `points: 3` reads `3 points`;
    a groomed bug with no `points` has only `['groomed']` and its card has no text matching `/point|not scored/` (a pin: it passes before too).
  - `board-column.test.tsx` already pins "no row at all" for an item with no marker and no dispatch; leave it as is.
  - `archive.test.tsx`: a stale groomed bug with `points: 8` has the marker words `['8 points', 'groomed']` (Archive holds no finished item). `board.test.tsx`: under status `Done`, a
    finished task with `points: 2` has `['2 points', 'done']`.
- [ ] **Step 2: Run** `pnpm exec jest test/ui/ui-marker.test.tsx test/board/board.test.tsx test/items/archive.test.tsx`. Expected: the new cases fail.
- [ ] **Step 3: Implement.** The marker goes first in `ItemCard`'s list, only when `item.points !== undefined`. `.ui-marker-points` is `--ink2`; tabular figures
  are already on `body`. Update `Marker`'s tone comment and `ItemCard`'s order comment: points lead because they are read down a column.
- [ ] **Step 4: Run** the same three plus `test/board` and `test/guards/design-guards.test.ts`. Expected: pass.
- [ ] **Step 5: Docs.** `.claude/DESIGN.md` §8.3's marker-row bullet; `docs/subsystems/board.md`'s card text; the earlier spec's "Cards do not" line points to the
  new spec.
- [ ] **Step 6: Commit** `feat(board): show story points on the card`.

### Task 2: The Max points filter

**Mock:** `filter.jpg`.

**Interfaces:**
- Consumes: `POINTS`, `Points` from `shared/types.ts`; `FilterSection`, `Segmented`.
- Produces: `withinPoints(item: BacklogItem, max: Points | null): boolean` in `client/src/lib/orchestrate-draft.ts` (`null` is always true; otherwise scored and
  at or below); test helper `pickMaxPoints(label: 'Any' | '1' | '2' | '3' | '5' | '8' | '13'): Promise<void>`.

- [ ] **Step 1: Failing tests.**
  - `orchestrate-draft.test.ts`, `withinPoints`: unscored is true under `null` and false under 13; a 5 is true under 5 and 8 and false under 3. The existing
    `splitByPoints` cases stay unchanged and green.
  - `board.test.tsx`, with a 1, a 5 and an 8 on tasks, a 3 on an idea, an unscored task and an unscored idea: picking `5` leaves exactly the 1, the 5 and the
    3; picking `13` adds the 8 and still no unscored one; `Any` shows all six. While 5 is on, the button is named `Filters, 1 set`; `Clear all` presses `Any`
    again and shows all six.
  - Composes: with a finished 2 and a finished 13 added, `5` plus status `Done` leaves only the finished 2.
  - Empty: limit `1` over a board whose lowest score is 5 reads `no matches`; the same with `Awaiting review` also on reads `no matches`.
  - Copy: the open panel carries the heading `Max points` and the hint `· hides items with no score`.
  - Remount: pick `5`, unmount, render again: `Any` is pressed, all cards are back, and no `localStorage` value changed between before the pick and after it.
- [ ] **Step 2: Run** `pnpm exec jest test/board/board.test.tsx test/orchestrator/orchestrate-draft.test.ts`. Expected: the new cases fail.
- [ ] **Step 3: Implement.** State is `Points | null` through `useState`, beside `awaitingReview`, with the same reason for not persisting it. The section sits
  between `Status` and `Plan review`, `fill`, group label `Max points`; the option value for `Any` is `any`. The switch sits in a `.filter-bar-points`
  wrapper, whose rule `.filter-bar-points [role="group"] button` drops the side padding: at the primitive's 11 px seven options outgrow the panel, and Status's
  pill must keep its own. `splitByPoints` filters through `withinPoints`.
- [ ] **Step 4: Run** the same two plus `test/board`, `test/orchestrator/orchestrate-steps.test.tsx`, `test/orchestrator/orchestrate-draft-hook.test.tsx`,
  `test/agents/plan-review-chip.test.tsx`, `test/tracker/tracker-board.test.tsx`, every `test/guards` hit of `grep -rlE "splitByPoints|FilterSection|Segmented|filter-bar" test`, and `pnpm run typecheck`. Expected: pass.
- [ ] **Step 5: Docs and comments.** DESIGN.md §8.3's Filters sentence (and what `Clear all` resets); board.md's `FilterBar` paragraph; `shared/types.ts` `points`
  comment (a missing score is `—` on the sheet and nothing on a card; three limits, not two); `Segmented`'s option-count comment; the
  group list in `test/helpers/filter-bar.ts`'s header.
- [ ] **Step 6: Commit** `feat(board): filter the board by max points`.

### Task 3: `/ui-verify`

- [ ] Run `/ui-verify` on this plan against both mocks: own Vite on a spare port, proxying to the API on 4322, `/api/items` fixtures with scored and unscored
  items. Measure at 1440 and 390 wide: the seven options stay on one line inside the pill and match the mock's 35 px shares, `Status` is unchanged, no sideways
  scroll, and a card carrying `13 points`, `groomed`, `stale` and the chip wraps cleanly.
- [ ] Fix defects, re-run the harness, commit.
