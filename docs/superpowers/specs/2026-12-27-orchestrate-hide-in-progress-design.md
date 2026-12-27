# Orchestrate does not offer an item somebody is already working on

Status: approach and design approved 2026-12-27. Size: a small change.

## Why

The Orchestrate sheet lists every open bug and task. It never asks whether a session is grooming or executing one, although the card for the same item already
disables its Run button for that reason (`progressBlock`, `client/src/lib/item-progress.ts`). Neither does the runner's own gate, and the cost differs by
source:

- **Tracker project:** the run claims the item at `stage <n> preflight`, gets a 409 from the live claim, and skips it as `claimed elsewhere`. No double work,
  but the item took a place in the queue and, under `--max`, one of its slots.
- **Files project:** nothing stops it. `backlog.mjs start` writes `started:` to the working copy, `buildGatedQueue` gates the bytes committed at `<base>`, and a
  files run takes no claim. One item can be worked twice.

## Goals

- The sheet does not offer an open bug or task that is being groomed or executed, and says how many it left out.
- A run does not queue such an item as ready, however the run was started: board, terminal, whole queue or `--ids`.

## Non-goals

- In-review, plan-review, unvetted and execute-held items stay listed in the sheet. The runner already gates them, and nobody is working on them right now.
- No server change. `POST /api/agents/orchestrate` keeps accepting such an id; the runner is the authority and reports why it did not run.
- No new check during a run. The verdict is taken by `plan`, by `init` for order and `--max`, and again when the driver re-gates each item just before its turn
  (`SKILL.md` §3), like every other gate. So an item released before its turn runs, and one picked up after `init` is staged `ungroomed`. The re-gate comes
  before the run's own claim, and a resumed item goes through `reconcile` instead, so a run never meets its own claim there.
- An item stamped only inside a linked worktree's copy is not seen, in the sheet or the runner. The board cannot see it either.

## Approaches

1. **Hide in the sheet, and check in the runner (picked).** One rule on both sides. The runner half is needed because an untouched selection sends no `ids`,
   which means "the whole queue", so a hidden item would come straight back.
2. **Grey the rows out, and check in the runner.** Shows more, but puts rows nobody can pick in a list made for picking.
3. **Sheet only.** Smaller, but leaves terminal-started runs and the files gap as they are.

## The rule

The rule is `progressBlock`'s, unchanged. An open item is in progress when `started` is not empty, except that a tracker claim whose heartbeat is
`CLAIM_STALE_MS` (15 minutes) old or older, or does not parse, does not count. That exception does not apply when a run holds the claim (a crashed run, which
`--resume` owns) or when the board dispatched the holding session (it may be waiting on a reply, and is ended by Stop & release): those two block at any age. A
files stamp has no heartbeat and always blocks.

One consequence for the runner: today a new run retires a crashed remote run's stale claim at preflight. With this rule it skips that item instead, as the card
does, until that run is resumed or aborted. The same holds for a claim left behind by a run that has already ended, because its release call failed; there is no
run to resume then. That is accepted, since the card has the same block today, and the way out is by hand: `backlog.mjs start <n>`, which retires any stale
claim, then `backlog.mjs stop <n> --abandon`. The runner's docs name it.

## Sheet

- The queue the sheet works from leaves out every item `progressBlock` returns a reason for. `BoardView` passes its own `now` down, so the sheet and the cards
  behind it age a claim by the same clock.
- The existing hidden line counts them, first: `3 hidden: 1 in progress, 2 above 5`. It now also shows under a `max points` of `any`. An item that is both in
  progress and above the limit, or in progress and not scored, is counted once, as in progress.
- Nothing about the request changes. An untouched selection still sends no `ids`; ticking, ordering and the points limit work on the rows that are left.
- An item claimed while the sheet is open leaves the list on the next poll, and one that is released comes back, ticked unless the person had narrowed the
  selection without it. `resolveSelection` and `arrangeOrder` already handle both.
- When there are open bugs and tasks and every one is in progress, the sheet says `every open bug and task here is already being worked on.` and refuses to go
  on. The sentence takes the place of `nothing groomed and open in this project`, outranks the points-limit refusal, and stands without the hidden count, which
  would repeat it. An empty queue with nothing in progress behaves as it does today.

## Runner (`orchestrate.mjs`)

- `buildGatedQueue` applies one more gate over the existing ones, for both sources. The verdict is `ungroomed`, with the reason first and `questions` emptied,
  the shape `inReviewGate` has. The item is gated, never dropped, so `plan` prints it, `--ids` naming it says why, and it takes no `--max` slot.
- Reason: `a session is already working this item (<grooming|executing|in progress> since <started>)`, the card's sentence. A claim the board dispatched that
  has gone stale gets the card's other sentence, `the board's own session <id> holds this item — Stop & release it first`.
- It reads outermost, before in-review and execute-held, the order `DispatchButton` checks in.
- **Files:** `started` and `phase` come from the working copy, because that is where `start` writes them. Everything else is still read at `<base>`. An item
  missing from `<base>` keeps its `not committed on <base>` reason alone.
- **Tracker:** `started`, `phase` and `holder` are already on the `GET /api/items` row, so there is no new request. The claim at preflight stays as it is and
  still settles a race that starts after the pre-flight re-gate.
- `orchestrate.mjs` cannot import from `client/` or `shared/`, so this is a hand copy of the rule, reading the 15 minutes from the `RUN_STALE_MS` it already
  has. A test drives both copies from one table of items.

## Tests

- **Shared table, both copies, every answer stated by hand:** not started; tracker row with `started` and no `holder` (blocks); files stamp with phase `groom`,
  `execute` and none; tracker claim just under 15 minutes, exactly 15 minutes, and with an unparseable heartbeat; stale and held by a run; stale and
  board-dispatched.
- **Sheet:** the row is absent, the hidden line is right alone and next to a points limit, an untouched selection sends no `ids`, and the all-in-progress
  sentence refuses, under `any` and under a limit. Fixture stamps are relative to the clock.
- **Runner, files:** a stamp only in the working copy gates the item; it takes no `--max` slot; `--ids` naming it reports the reason.
- **Runner, tracker:** a live claim gates the item; a stale hand claim leaves it `ready`.

## Docs and release

Update `.claude/rules/board.md`, `.claude/rules/orchestrator.md`, the gate reasons in `skills/backlog-orchestrate/SKILL.md` and its line calling every
`ungroomed` item work for `/backlog-groom`, `references/tracker.md` §3 on `claimed elsewhere`, and the subsystem docs those rules link to. The runner half takes
effect only after merge, push and `pnpm run plugin:sync`; the sheet half with the next app build.

## Left to the builder

Names, where the sheet's filter and count live in `lib/orchestrate-draft.ts`, and how the test loads the runner's copy.
