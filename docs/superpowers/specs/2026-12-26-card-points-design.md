# Story points on the board: the card's word and a max-points filter

2026-12-26 · small change · follows `2026-12-26-story-points-design.md`, and reverses one line of it: "Cards do not" (show points).

## Why

Grooming now scores bugs and tasks, but the score is only visible after opening an item or the Orchestrate sheet. The board is where the next item is picked, so
its size should be readable there, and the board should narrow to what is small enough to take on now.

## The card

A scored item's card says `1 point`, `3 points`, `13 points` in its marker row, left of the dispatch chip.

- **Mock:** `2026-12-26-card-points-mockups/compare.jpg`, option A. It is the real board with the word injected; the scores are samples.
- **Place:** first in the marker row, before `kind`, `groomed`, `untyped`, `done`, `stale` and the machine word. Their order does not change.
- **Look:** a `Marker` like its neighbours, 11/500, in `--ink2` with tabular digits, through a new `points` tone. No fill, stroke or accent.
- **Words:** `pointsText` (`client/src/lib/orchestrate-draft.ts`), so the card and the Orchestrate sheet cannot word a score differently.
- **No score:** nothing is drawn (the card tests for a score before it calls `pointsText`, which words a missing one `not scored`), and the marker row still appears only when a marker or the dispatch chip needs it. (User's pick: nearly every open item is
  unscored today, so a mark for it would repeat on almost every card.)
- **Whatever the section or status:** the card shows a score wherever `item.points` has one, the rule `shared/types.ts` already states. Archive draws the same
  card, so a stale scored bug keeps its score there, and a finished item keeps it under `Done`.

## The filter

The Filters panel gains `Max points`: a pill of `Any`, `1`, `2`, `3`, `5`, `8`, `13`, between `Status` and `Plan review`. 5 shows items scored 5 or lower.

- **Mock:** `2026-12-26-card-points-mockups/filter.jpg`. Seven options fit the 300 px panel (measured, 35 px each) and the 390 px phone width.
- **Control:** `Segmented skin="pill"` in a filled `FilterSection`, as `Status` is, over `POINTS`. `Segmented` takes strings and numbers, so `Any` is the option value `any`
  and maps to a `null` limit, as on the Orchestrate sheet. The heading's hint reads `· hides items with no score`.
- **No score:** hidden by every limit, `13` included, the rule the Orchestrate sheet and a tick's limit already follow. So a limit empties Ideas and
  Refactoring, unless someone scored one by hand: grooming never does. `Any` is the default and hides nothing.
- **One rule:** the "scored and at or below" test becomes one exported predicate in `client/src/lib/orchestrate-draft.ts` that `splitByPoints` and
  the board both call.
- **Composes** with search, project, status and `Awaiting review`. It counts one on the funnel's badge, and `Clear all` returns it to `Any`.
- **Not remembered:** plain state, `Any` on every mount, like `Awaiting review`. A stored limit would reopen a mostly empty board for no visible reason.
- **Empty result:** the existing `no matches`; with `Awaiting review` also on, `no plans awaiting review` would be false, so `no matches` wins under a limit.
- **Orchestrate:** its sheet keeps its own limit and opens on `any`; the board's filter does not carry over.

## Not in this change

No editing of points on the card, no sort by points, no points filter on Archive or Jira, no column totals, no points on the Runs page, no server or
skill change. `shared/types.ts` gets a comment edit only.

## Approaches

For the card:

- **A · Word in the marker row (picked).** Says what the number is, reuses `Marker`, keeps title wrapping and card height.
- **B · Pill at the title's right edge.** Quickest to scan, but narrows every scored title so some cards grow a line, and reads like the column's count pill.
- **C · Six size bars plus the number.** Shows size against the scale, but adds a new graphic to every scored card.

For the filter, a pill like `Status` rather than the Orchestrate sheet's `Select`: every value is visible and one press away, and the panel has no dropdowns.
Matching one exact score was dropped because the question is "what is small enough", not "what is exactly 5" (user's call).

## Tests and docs

- Card: `points: 1` reads `1 point`; `points: 8` reads `8 points`; it comes before `groomed`; no `points` draws no word and, with no other marker and no dispatch,
  no marker row.
- Filter: 5 keeps 1, 3 and 5 and hides 8 and unscored; 13 still hides unscored; `Any` shows all; the badge counts it; `Clear all` resets it; it composes with
  status; a remount is back on `Any`; the empty text under a limit is `no matches`.
- `Marker`: the `points` tone gets its class, and existing design guards stay green.
- `.claude/DESIGN.md` §8.3 (marker row, Filters panel) and `docs/subsystems/board.md` gain both; the "Cards do not" line in the earlier spec points here.
- Comments this makes false: `points` in `shared/types.ts` (absent is "drawn as `—`", "two limits a person sets"), `Marker`'s tone list, `ItemCard`'s marker order,
  `Segmented`'s "three or four options". The case "draws no story points on a scored card" in `test/board/board.test.tsx` is replaced, not kept.
- `/ui-verify` against the mock before the PR.
