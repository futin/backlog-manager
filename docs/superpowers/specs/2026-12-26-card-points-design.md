# Story points on the board card

2026-12-26 · small change · follows `2026-12-26-story-points-design.md`, and reverses one line of it: "Cards do not" (show points).

## Why

Grooming now scores bugs and tasks, but the score is only visible after opening an item or the Orchestrate sheet. The board is where the next item is picked, so
its size should be readable there.

## What changes

A scored item's card says `1 point`, `3 points`, `13 points` in its marker row, left of the dispatch chip.

- **Mock:** `2026-12-26-card-points-mockups/compare.jpg`, option A. It is the real board with the word injected; every score in it except a real label is a sample.
- **Place:** first in the marker row, before `groomed`, `kind`, `untyped`, `done`, `stale` and the machine word. Their order does not change.
- **Look:** a `Marker` like its neighbours, 11/500, in `--ink2` with tabular digits, through a new `points` tone. No fill, stroke or accent: a score is not a state.
- **Words:** `pointsText` (`client/src/lib/orchestrate-draft.ts`), so the card and the Orchestrate sheet cannot word a score differently.
- **No score:** nothing is drawn, and the marker row still appears only when a marker or the dispatch chip needs it. (User's pick: nearly every open item is
  unscored today, so a mark for it would repeat on almost every card.)
- **Whatever the section or status:** the card shows a score wherever `item.points` has one, the rule `shared/types.ts` already states. Archive draws the same
  card, so a finished item keeps its score there.

## Not in this change

No editing of points on the card, no sort or filter by points, no column totals, no points on the Runs page, no server or skill change.

## Approaches

- **A · Word in the marker row (picked).** Says what the number is, reuses `Marker`, keeps title wrapping and card height.
- **B · Pill at the title's right edge.** Quickest to scan, but narrows every scored title so some cards grow a line, and reads like the column's count pill.
- **C · Six size bars plus the number.** Shows size against the scale, but adds a new graphic to every scored card.

## Tests and docs

- Card: `points: 1` reads `1 point`; `points: 8` reads `8 points`; it comes before `groomed`; no `points` draws no word and, with no other marker and no dispatch,
  no marker row.
- `Marker`: the `points` tone gets its class, and existing design guards stay green.
- `.claude/DESIGN.md` §8.3 (marker row) and `docs/subsystems/board.md` gain the word; the "Cards do not" line in the earlier spec points here.
- `/ui-verify` against the mock before the PR.
