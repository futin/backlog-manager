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
- No visible change to child cards, lane headers, the List view, Detail's `childSessions`, or the Sessions page. `endedByKey` is untouched. Off-board entries
  DO reach `sessionCells` (it is fed `boardAgents`' unfiltered answer, `JiraBoardView.tsx:178,185`), but nothing reads a cell under an off-board key: an
  off-board header is passed `session={null}` (`JiraLaneBoard.tsx:106`, `header === null`) and a card's cell is keyed by the card's own key.
- Sessions on tickets that neither are on the loaded list nor head a lane still show on no board (the existing ruling stands; the Sessions page is their home).

## Anti-goals

- An off-board parent's deck card must not appear on a board that does not draw that parent's lane.
- No guessed fields: the card shows what the lane's stub (`JiraLane.stub`, a `JiraParentRef`: `key`, `summary`, `type: JiraIssueType | null`,
  `status: JiraIssueStatus | null`) holds, and nothing invented. A null `type` becomes `stubType('')`'s reading (`jira-list.ts:94`: an empty name, level 0,
  the plain square — the glyph a Sessions-page stub of an unknown type already draws; a `JiraIssue` cannot carry a null type); a null `status` becomes
  `stubIssue`'s unknown status (`{ name: '', category: 'new' }`); an empty `summary` shows the key as the title (as `JiraLaneHeader.tsx:135` does). An off
  lane always has a stub (`laneBoard`'s `build`, `lib/jira-lanes.ts` since #699:
  every off lane exists because a card names it); a lane whose stub is null anyway contributes no key.

## Approaches considered

- **A — off-board lane heads count for the deck (picked).** Narrow: covers exactly the parents the board already draws.
- **B — put the parent's session on its child cards.** Rejected: several children would each claim the same session.
- **C — the deck lists every live Jira session.** Rejected: breaks the "off every board → on no board" ruling and floods a board with unrelated sessions.

## Decided

- Source of the extra keys: the off-board lanes `laneBoard` already produces (`lane.kind === 'off'`, key + stub), not a fresh walk of `issue.parent`.
- Deck entry `parent` for such a card: `null` (nothing on the board says what is above an off-board lane; the lane is a root).
- **Filters (my call):** the deck keeps an off-board parent's session while that parent's lane is drawn under the current filters/search (`drawnOff` in
  `JiraBoardView`), since the stub cannot be run through `matchesBoardFilters` the way an issue is. Folded lanes still count as drawn.
- **The entry's `issue` is a stub `JiraIssue` (my call, revised after review 1).** The off-board entry carries a `JiraIssue` built from the lane stub the
  way the Sessions page builds one for a ticket no board holds (`stubIssue`, `client/src/lib/jira-list.ts:104`: project from the key's prefix, no assignee,
  `parent: null`), except that `type` and `status` come from the stub's objects when non-null. So `DeckEntry` keeps its type and none of its other readers
  (`ChildrenTree`, `ChildSessionLine`, `JiraAgentTab`, Detail) change.
- **Title click:** hands that stub to `onOpenIssue`, exactly as the Sessions page opens an off-board ticket — Detail needs only the key and fetches the
  ticket fresh (`jira-list.ts:100-102`). No `useOffBoardParent` read is involved, so the deck card has no in-flight or failure state of its own; Detail's
  own read shows its own failure. Cmd/Ctrl/middle-click opens the ticket page by key, as on-board cards do.
- **MR chip:** drawn when `ticketDelivery` finds one for the stub — it reads the GitLab index by the key and the project prefix (`delivery.ts:172-177`),
  which is real data, not a guess. The stub is never a sub-task and has no parent, so the sub-task → parent fallback (`delivery.ts:178`) never applies.
- **A `starting` reservation** on an off-board lane key gets a Starting card, as one on an on-board key does — `liveEntries` reads `live` through the same
  key map (`jira-deck.ts:117-130`).

## Left to the builder

- Where the off-board stub issue is built (a sibling of `stubIssue` in `jira-list.ts`, or `boardAgents` taking the lanes) and how `site` reaches it.
- Tests: `boardAgents` (or its successor) includes a live link on an off-board lane key, includes a `starting` reservation on one, excludes a link on a key
  that is neither loaded nor a lane head, and orders the off-board card among on-board ones by `deckOrder`; the stub's null-type and empty-summary readings;
  the board's filter rule above; the title click opening Detail with the key.
- Last step `/ui-verify` against the live board with `page.route` fixture sessions, deck-only (no header change).
