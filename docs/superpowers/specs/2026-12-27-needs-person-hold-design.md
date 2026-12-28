# An item a run stopped for a person is marked and held — design

Date: 2026-12-27. Status: approved for planning. Asked for in conversation, about
[claude-agents-dashboard 955](https://github.com/futin/claude-agents-dashboard/issues/955), which a run had parked that day.

## Intent

When an orchestrator run stops an item because a person must decide something, the board stops saying so as soon as the run ends. The card looks like any other
open item, and the next run takes it again. The user asked to "show visually that for this task intervention is needed, so that we don't reinclude it in another
execution session".

This happens in practice. In this machine's run files, items 39 (guide-manager), 856 and 889 (claude-agents-dashboard), and 863 and 866 (backlog-manager) were
picked up again and stopped again over the same leftover worktree or open question. backlog-manager 913 was parked by three runs in 26 hours, twice over the
worktree the first one left. On the day of writing, three open issues are in this state: 955 in claude-agents-dashboard, 913 and 946 in backlog-manager. All
three were parked by the other machine.

**Success:** a stopped item is recognisable on the board without opening the run, says why it stopped, and no run, tick or single execute on any machine takes
it until the user clears it.

**Non-goals**

- Continuing the parked work. That is [resolve parked](2026-12-27-resolve-parked-design.md), Part 2, being built on its own branch.
- `failed` items. They need no decision, and the run files show none being taken again in this way.
- File-backed projects. They have no claim record to read.
- Changing what makes a run park an item (#968).

**Anti-goals**

- An item held with nothing on screen saying why or how to release it.
- A hold that blocks "Resolve parked", which exists to finish exactly these items.
- A hold that disappears although nobody decided anything.

## Decided by the user

1. **Strength: hold until cleared.** Mark and reason on the card, Run disabled, and Orchestrate, ticks and execute skip the item on every machine until the user
   presses Clear.
2. **Storage: read the existing claim.** The server derives the hold from what the run already wrote on the issue. No new GitHub label. Clear stamps that same
   record, from the board or the command line.

## Approaches

| | What it is | Trade-off |
| --- | --- | --- |
| **A. Derive it from the claim** (picked) | The claim comment already says `parked`; read it, and stamp it on Clear | Works at once for items already parked, on both machines. Not visible in GitHub's label list |
| B. A `needs-person` label | The run adds a label, Clear removes it | Visible on GitHub, but it is a second copy of a fact, missed when the write fails, and absent on items already parked |
| C. Mark only, no hold | Draw the mark, block nothing | Smallest, but the next run still takes the item |

## The rule

An item is **held** when all of these are true:

- it is an open item of a tracker project;
- nobody holds a claim on it now (no unreleased claim, stale ones included: such an item already reads as in progress);
- its **deciding claim** ended at `parked` or `needs-answers` and is not cleared.

**The deciding claim** is the newest `execute` claim that belongs to an orchestrator run (it names a run), leaving out `lost` ones. "Newest" means the highest
comment id everywhere in this document, as in `newestClaim`, never a timestamp, which is another machine's clock. Every claim posts a comment of its own, so a
second park by the same run is a new record without a `cleared` stamp. Which stage it ended at is what `stageOf` in `remote-runs.util.ts` answers today (it is
private there, and `tracker/` must not import `orchestrator/`, so its home moves to where both can read it): the release reason when that is a stage, else the published stage. The second half matters for
`needs-answers`, whose claim is released as `finished` or `aborted`.

What follows from that:

| What happens later | Hold |
| --- | --- |
| Another run takes the item and ends it at any other stage | Gone: the newer run decides |
| Another run parks it again | Stays, with the newer reason |
| A single execute, or "Resolve parked", works on it | Not shown while that claim is live. If it opens a pull request, `in-review` speaks first; when that merges into the default branch, the item closes. If it stops without either, the hold is back, because nobody decided anything |
| Its pull request is closed without merging and `in-review` is taken off | Back |
| Its pull request merges into another branch, which closes no issue, and `in-review` is taken off | Back, until cleared. That label already has to be removed by hand there, and Clear is the second half of the same tidy-up |
| The item is groomed again | A `needs-answers` hold ends, since the plan now holds the answers. A `parked` hold stays, since the parked worktree still exists. "Groomed" means a newer `groom` claim released with any reason but `lost`, `stale`, `abandoned` or `aborted` |
| The user clears it | Gone until another run parks it |
| The issue is closed | Gone; back if it is reopened |

`cleared` counts only as an object with a parseable `at` and a non-empty string `by`; anything else is not cleared. A claim whose stage cannot be read gives no
hold. So a `needs-answers` stop whose stage never reached the issue, because every later heartbeat failed too, is not held; that gap is accepted.

**What the item carries.** One new field on `BacklogItem`, absent when there is no hold and never `false`, written only by the mapper: the kind (`parked` or
`needs-answers`), when it stopped, the claim comment's id, the run id, and, when known, host, branch, worktree and the reason text. The reason is the body of the
newest matching `bm:attention` comment for the same run, read with the existing `parseAttention`: for a `parked` hold that is kind `parked` or
`fix-exhausted` (an item whose fix loops ran out is staged `parked` with that kind), for a `needs-answers` hold kind `needs-answers`. Without one, the board
says `the run recorded no reason`.
Both callers of `mapIssue` (`list` and `find`) must pass it, or a dispatch, which looks the item up through `find`, would see it as free.

## What the driver must write

Two changes in `backlog-orchestrate`, both for stops from then on:

- **Every stop has a claim.** Today a run claims at `preflight`, so an item staged `parked` or `needs-answers` straight from `pending` leaves only a comment: 12
  of the 77 stops on record. That would leave nothing to hold, and after a Clear a repeat stop would go unheld. So on a tracker project, `stage <id> parked` and
  `stage <id> needs-answers` take the claim first when the run never claimed the item, the way `preflight` does. Losing it to another holder stages the
  item `skipped` with the holder in the note, as there; the comment `attention` posted just before stays. Every other answer (API down, a timeout, a refusal
  such as a 429, 502 or 503) writes the stop as asked, with one line on stderr: a stop must never fail because the tracker does. Older stops
  without a claim are not held; no open issue is in that state today.
- **The comment says what has to be decided.** For `needs-answers` the skill prescribes "asked, no channel — skipped", which tells the reader nothing. It now asks
  for the open decision in the driver's own words. The rule that published text never quotes the item stays.

## Who refuses

One sentence everywhere: `a run stopped this item for a person — clear the hold first`. It lives in `shared/agent.ts`; the copies in the skills are pinned to it
by a twin test, as the plan-review sentence is.

- **Board Run, and the server's plan and dispatch:** a new rung in `itemLadderBlock`, after in-review and execute-held, before unvetted and plan-review. The
  hand-nested gates in `orchestrate.mjs` keep the same order. It speaks only for an item that is groomed, so an ungroomed one can still be groomed.
- **Orchestrator queue:** the item is gated `ungroomed` with the sentence as its reason, as in-review is, also when named in `--ids`.
- **Tick:** `decide` passes over it for an execute.
- **`backlog-execute`:** its refusal gate names the sentence and how to clear. **One exception: a trigger carrying `--fix-rounds` goes on.** "Resolve parked"
  always passes that flag and nothing else does, and its press, or its answered question, is the person's decision. The hold is not cleared by it, so an item
  that session leaves parked is still held afterwards.

A run already in progress that takes its own parked item back is unaffected: it does not go through these gates.

## Clear

- **Board:** `Clear hold` in the item's modal, with the inline confirmation the modal's other actions use:
  - parked: `Runs can take this item again. The parked work is neither continued nor removed: a run on <machine> will likely stop at its worktree again, a run
    elsewhere starts from the beginning.` Without a recorded host, `the machine that parked it`.
  - needs-answers: `Runs can take this item again. Unless its plan now holds the answers, a run will likely stop on the same questions.`

  Machine, worktree and branch are listed above it as far as the claim has them, beside the reason, which is always shown: an item parked over a leftover
  worktree records neither on its claim, and names both in its reason.
- **Command line:** `backlog.mjs unhold <id>`, tracker projects only.
- **What it writes:** `cleared: { at, by }` on the deciding claim's comment (`at` the server's clock, `by` the literal `board` from the board and the session
  identity the other verbs send from the command), through a thirteenth `/api/items/*` write route with the same origin guard, write
  chain, sync-off refusal and cache update as its siblings. No label, no new comment, and nothing else in the claim changes. Older builds carry the key through
  untouched but do not honour it.
- **Which hold:** the board sends the claim comment's id it was showing. The server reads the issue fresh; when a different claim decides now, or someone holds
  the item, it answers 409 and writes nothing, so a click never clears a reason the user has not seen. The command sends the id it just read.
- Clearing a hold that is already cleared is a success and writes nothing. An item without a hold is a 409.
- **Sentences:** `<id> is not on hold`; `<id> was stopped again since — reload and read the new reason`; `<id> is held by session <session>`, as release words it. The
  command prints `hold cleared: <id>`, and exits `1` with the server's sentence on a 409.

## On screen

**Card.** A band across the card's top edge, the size of the queued band, in the warn pill's amber tint and ink (`.ui-pill-warn`), without the hatch. The live
strip's solid amber means somebody is on the item now, which is the opposite of this, so it is not used:

```
┌────────────────────────────────────────────┐
│ needs you · parked 2h ago · linux_secondary │
│ #955  Configs shows no MCP servers…         │
│ bug · 3 pts                      [ Run ]    │  ← disabled, the sentence as its title
└────────────────────────────────────────────┘
```

- `needs-answers` reads `needs you · has questions · <age> · <machine>`. The machine is named as the card's other
  badges name one, by `machineLabelByHost`: a configured remote's label, and nothing for this machine, an unknown host or none. The modal shows the claim's host as
  recorded.
- The reason is the band's title and is readable in the modal, where touch users find it.
- One band per card, in this order: live strip, stale claim strip, this one, queued. So while a live run's own strip says the item is parked nothing is drawn
  twice, and an item both held and queued reads as held.
- Held items sort above the items being worked on, level with those a live run has blocked on a person. They do not count as in progress: no running clock, and not
  in the "In progress" filter. Today one rank answers both questions (`liveRank` in `board-sort.ts`, its `< 2` half being the filter and the clock), so sorting and
  "in progress" have to be separated there; `liveKind` in `live-bar.ts` does not learn about holds. They never age into the Archive, a rule that belongs in
  `item-stale.ts` beside the five there.

**Modal.** The reason in full, the run, machine, worktree and branch, then `Clear hold`. Both mounts of the modal (Board and Archive) pass what it needs.

**Orchestrate sheet.** A held row stays listed, cannot be ticked, and shows the sentence. It is not in the counts or in the ids sent.
An item in progress is left out of the sheet (#1013) and is never also held, since a hold needs an item nobody has claimed.

## Beside "Resolve parked"

That work is in progress on another branch, so the two must be able to land in either order.

- It works from ended runs' files, on the Runs page, for this machine. This hold works from the issue, on the Board, for every machine. Neither reads the
  other's data.
- The only shared file with overlapping meaning is `backlog-execute`'s `SKILL.md`: that plan says the refusal gate stays as it is, and this design adds one rule
  to it, with the `--fix-rounds` exception. If this lands first, the flag does not exist yet and the exception is never used.
- Its spec says a finished item stops counting there while its pull request is open and counts again when that is closed unmerged. The table above gives the same
  answers.
- #995 plans its own "newest execute claim" helper and another `mapIssue` argument. Whichever lands second reuses the first one's.

## Constraints

- The server writes only the claim comment, and no git. The hold is worked out from comments the poller already keeps, so there is no extra GitHub request per
  read.
- `ClaimRecord.state` is documented as something no server decision depends on. Reading `needs-answers` from it changes that, so that comment changes too.
- The skills' gates reach a machine only after merge, push and `pnpm run plugin:sync` there, and the new field only after its server restarts. Until then that
  machine can still take a held item.

## My calls, not the user's

1. `needs-answers` is held like `parked`.
2. `failed` is not.
3. A failed single execute or "Resolve parked" attempt does not lift the hold.
4. Grooming lifts a `needs-answers` hold and not a `parked` one.
5. The `--fix-rounds` exception in `backlog-execute`.
6. The verb is `unhold`; there is no way to put a hold on by hand.
7. The band's colour: the pale amber of the "needs you" pills, and its place above the queued band.
8. The two driver changes, including that a stop claims the item first.
9. Work merged into a branch other than the default one needs a manual Clear.

## Left to the builder

- Names of the field, route, helpers and components; exact band wording within the meaning above. The other sentences are given above.
- Tests, with these cases required: every row of the table under "The rule"; each stage a run can end at; a `needs-answers` claim released as `finished` and as
  `aborted`; a `lost` claim newer than the deciding one; a claim with no host, branch or worktree; no attention comment, one from another run, and a `fix-exhausted` one; a stop
  on an item the run never claimed, with the claim won, lost, refused and unreachable; an item both held and queued; a malformed
  `cleared`; `list` and `find` agreeing; the ladder's order with each neighbour; an ungroomed held item; `--ids` naming a held item; a tick with only held items;
  a clear naming an outdated claim, a repeated clear, a clear while a session holds the item, and one with sync off; a finished stamp written after a clear
  keeping it; a held item past the stale limit staying on the Board; the sheet with a points limit and a held row.
- Docs: `docs/subsystems/` (`api.md`, `board.md`, `skills.md`, `invariants.md`), the matching `.claude/rules/` files, `.claude/DESIGN.md` §8.3, and every place
  that says "twelve" write routes.
- The last task is `/ui-verify` on a board that has a held item, in the light theme.
