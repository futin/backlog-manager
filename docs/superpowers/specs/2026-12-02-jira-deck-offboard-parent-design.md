# Jira deck: sessions on an off-board lane parent

Short design (small change). Picked 2026-12-02 from a mock drawn over the live "My sprint tasks" board.

## Intent

Timify's flow names the branch after the PARENT ticket when the assignee works a subtask (TIMIFY-29435 is the user's; the branch and so the session link carry
TIMIFY-29340). The parent is not on the board's loaded list — the board only draws it as an off-board lane header (`not on this board`) because a card names
it. `boardAgents` (`client/src/lib/jira-deck.ts`) builds its key map from the loaded list alone, so the session is dropped from the Agents deck. On the day this
was found that session was `permission` — waiting on the user — and the board said nothing.

## Goal

A live session whose key is an off-board lane's key — a parent that heads a lane on this board because one of its cards names it — gets a deck card, exactly
as an on-board ticket's session does: same grouping (Needs you / Working / Quiet / Other), same order (`deckOrder`), same tally in the deck header.

## Non-goals

- **No change to the off-board lane header.** The user picked "deck card only": no state line, no Open control on the header (the mock drew both; the header
  part was rejected).
- **No `not on this board` pill on the deck card.** Also rejected in the pick. The card looks like any other deck card.
- No change to child cards, `sessionCells`, `endedByKey`, the List view, Detail's `childSessions`, or the Sessions page.
- Sessions on tickets that neither are on the loaded list nor head a lane still show on no board (the existing ruling stands; the Sessions page is their home).

## Anti-goals

- An off-board parent's deck card must not appear on a board that does not draw that parent's lane.
- No guessed fields: the card shows what the lane's stub (`JiraLane.stub`, a `JiraParentRef`) holds — key, type, summary — and nothing invented.

## Approaches considered

- **A — off-board lane heads count for the deck (picked).** Narrow: covers exactly the parents the board already draws.
- **B — put the parent's session on its child cards.** Rejected: several children would each claim the same session.
- **C — the deck lists every live Jira session.** Rejected: breaks the "off every board → on no board" ruling and floods a board with unrelated sessions.

## Decided

- Source of the extra keys: the off-board lanes `laneBoard` already produces (`lane.kind === 'off'`, key + stub), not a fresh walk of `issue.parent`.
- Deck entry `parent` for such a card: `null` (nothing on the board says what is above an off-board lane; the lane is a root).
- **Filters (my call):** the deck keeps an off-board parent's session while that parent's lane is drawn under the current filters/search (`drawnOff` in
  `JiraBoardView`), since the stub cannot be run through `matchesBoardFilters` the way an issue is. Folded lanes still count as drawn.
- **Title click (my call):** the deck card's title on an off-board parent opens its Detail the way the off-board header's title already does — through the
  off-board read (`useOffBoardParent`'s `ask(key)`), since there is no loaded `JiraIssue` to hand `onOpenIssue`. Cmd/Ctrl/middle-click opens the ticket page by
  key, as on-board cards do.

## Left to the builder

- How the deck entry carries a stub instead of a full `JiraIssue` (widen `DeckEntry.issue`, or a separate field) — keep every existing consumer's types honest
  rather than casting a stub to `JiraIssue`.
- Tests: `boardAgents` (or its successor) includes a live link on an off-board lane key, excludes one on a key that is neither loaded nor a lane head, and
  orders the off-board card among on-board ones by `deckOrder`; the board's filter rule above; the title-click route.
- Last step `/ui-verify` against the live board with `page.route` fixture sessions, deck-only (no header change).
