# Show a groom's queue on every machine — design

Date: 2026-12-29. Status: approach picked by the user, this document awaits approval. Extends [the multi-groom design](2026-12-29-multi-groom-design.md)
(#1055).

## Intent

A groom group started on one machine marks its waiting items `queued for groom` there and nowhere else, because the queue is that server's memory. On 2026-12-29
the user had nine items queued on one machine while the second machine's board offered an active `groom` on all nine. The user asked for other machines to
**see** the queue and to **respect** it.

**Success**

- Usually within a minute of the group's start, a second machine's board shows the waiting items as queued and says where, when it knows the machine.
- That machine launches no groom on them, from a card, from the Orchestrate sheet, or from a scheduled tick.
- When the grooming session ends, crashes or is stopped, the items become free with nobody cleaning up.

**Non-goals**

- The group's line (`Grooming 9 · 1 in progress · 8 queued`) and its Stop on another machine. Only the items' own marks travel.
- Files projects. Their items live in one working tree and have no shared store to publish through.
- Showing the queue on github.com.

**Anti-goals**

- A second lock. The claim protocol stays the only exclusion. `backlog.mjs start` never reads the queue, so a person at a terminal who starts a listed item gets
  it, and the group skips it as it does today.
- Marks that outlive their session and need a person to remove them.

## Approaches

| Approach | For | Against |
| --- | --- | --- |
| **The session's claim lists the items after it (picked)** | Has an owner and an age, expires by itself, no extra GitHub request | Nothing to see before the first claim; the session has to pass the list |
| A `groom:queued` label on every item | Visible from the press, and on github.com | Two extra writes an item; no owner or age, so a crash leaves labels that may not block anything |
| One status comment a group, kept fresh by the server | Visible from the press, has an owner and an age | One more comment, a new timer, and a second record that can disagree with the claims |

The delay of the picked approach was measured on this repo's own claims. Only five groom sessions still had both a claim and a transcript to compare: four
claimed 19–23 s after they started, one after 23 minutes. Another machine's sync then adds up to 15 s at the default interval, and its open page up to
15 s more.

## Design

### 1. Publish

- `ClaimRecord` gains `next?: number[]`: the bare issue numbers this session still means to groom **after** the claimed item, in order. No `v: 2`, as for
  `host`: an older build passes the unknown key through, and heartbeat, body pin and release already keep it because they spread the record.
- `backlog.mjs start <id> --as groom --next "1042,1043"` sends it: ids separated by commas or spaces, a leading `#` allowed. A blank value is the same as no
  flag, and no key is sent. In a files project the value is not read and does nothing, so the skill has one command for both stores.
- The CLI refuses before any request: `--next` as the last argument, and `--next` without `--as groom`, are usage errors in both stores; in a tracker project a
  value that is no issue number is named and refused. A duplicate, or the claimed id in the list, is left to the route's 400.
- `POST /api/items/claim` validates `next`: absent, or a non-empty array of distinct positive integers without the claimed one, and only with `phase: groom`;
  anything else is a 400. There is no maximum length: the prompt that names the items is already capped.
- `skills/backlog-groom/SKILL.md`, "Several items in one session", tells the session to pass the ids it has not come to yet on every `start`, and to leave the
  flag out on the last one. This covers board groups, Answer and finish, and a typed prompt that names several items.
- The numbers appear only inside the claim's JSON block, never as `#1041` in its sentence. GitHub would turn that into a "mentioned" event on every listed
  issue.

### 2. Derive

A pure function beside `claim.ts` reads a repo's cached claims and answers, for each listed issue, `{ session, host }`. It takes the time as an argument, makes
no request and keeps no cache.

- **One list per session: the one on its newest groom claim** (highest comment id, a `lost` one skipped). Each new claim therefore replaces the list before it,
  and an item the session skipped is free as soon as a later item is claimed.
- **How long it counts:**

  | Newest claim | Counts until |
  | --- | --- |
  | Not released | its heartbeat + `RUN_STALE_MS` (15 min) |
  | Released as `stopped` or `abandoned` | the release + `RUN_STALE_MS`, to bridge the gap to the next claim |
  | Released for any other reason (`aborted`, `stale`, …) | not at all |

- A malformed `next` is ignored and the claim still counts as a claim. A release stamp that does not parse, or lies more than
  `CLAIM_HEARTBEAT_SKEW_MS` ahead of the function's time argument, does not count. A heartbeat is already clamped by `parseClaim`.
- `GithubSource` puts the answer on the item as `BacklogItem.queuedGroom`, only when the item is open and its next step is a groom. It is set in `list` and in
  `find`, so the board and a launch read the same fact. Switching sync off needs no rule of its own: the frozen claims run out by the same 15 minutes.
- **The server's clock alone decides.** `GithubSource` leaves an expired entry out on every read, so a reader asks only whether the field is there. Two sessions
  listing one item: the one that counts longest is shown.
- A claim on the item does not remove the field: a stale one must not open an item that a session is coming to. The card, `itemLaunchBlock` and the tick ask
  about a live claim first. `plan()` has no claim check today and gets none, so for a claimed item that is also queued its `blocked` is the queue's sentence.
- While the repo's comments are unread, or a claimant's permission is unknown, no queue is seen and nothing is refused for it. That is the rule
  `commentsUnreadBlock` already has for a groom: the session's own `start` reads the comments fresh, and the claim still keeps two sessions off one item.

### 3. Respect

- **Card.** The queued band reads `queued for groom · on Pro`, or `queued for groom` when the host matches no configured machine. The launch button is disabled
  with `#1041 is queued in a groom on Pro`, or `#1041 is queued in another session's groom`. The raw host string is not shown.
- **Orchestrate sheet, Groom side.** The item is listed and cannot be ticked, with the same reason, through the block it already shares with the card.
- **Server.** `itemLaunchBlock` refuses with the same sentence as a 409, so `dispatch` and `dispatch-groom` hold even when the page is old. `plan()` builds its
  own `blocked` and gets the same rung, so the launch sheet does not offer what `dispatch` refuses. In both, the rung comes right after `groomQueuedReason`.
  The machine is the first configured remote with the claim's host, as on the card (`DashboardsService.byHost`, first match). When the dashboards cannot be
  read, `plan()` uses the sentence that names no machine, and a launch is the 503 it is today, before this rung is reached.
- **Tick.** `busyReason` in `tick.mjs` answers `groom queue on #1041` for an open item with a `queuedGroom`, after its live-claim check, `dispatched` or not. It
  closes the gaps between items, and it also keeps ticks away for up to 15 minutes after a groom that left its last items unclear or was stopped between two
  items, on every machine.
- **Unchanged.** An Execute run takes groomed items only and never meets a queued one. The orchestrator's own `queued` band wins when both apply.

### 4. The machine that started the group

Its own memory is more exact: it knows at once when the session ended, and Answer and finish must work at that moment. `DispatchRecordsService` already holds
every session this server started, for a day, and `GithubSource.list` already reads it for `holder.dispatched`. So `queuedGroom` gets the same flag,
`dispatched: true`, and the card, the sheet and both server checks ignore an entry that has it. The groups payload and `GroomGroupsStore` do not change.

A group whose launch answered no session id has nothing on record, so its list is read like any other session's. On the machine where a group runs that another
board started, and for a typed groom, the host is this machine's own, so the copy is the form without a machine.

After a server restart that memory is gone, and the published list then puts the queued marks back, which a restart loses today.

## Limits the user has seen

- Nothing shows before the first claim. Answer and finish asks its questions first, so there the queue shows after the answers.
- If the last items are left as unclear, no later claim replaces the list, and other machines hold them for up to 15 minutes. A Stop between two items does the
  same.
- Both machines need the new server. The machine that grooms also needs `pnpm run plugin:sync`; until then its groups publish nothing and other boards behave as
  today. A machine that ticks needs it too, or its ticks do not see the queue.

- A session that sends no heartbeat for 15 minutes on one item loses its queue on other machines until its next heartbeat or claim, as its claim then reads
  stale.

One more, found while writing this: a **typed** groom of several items is no group, so its queue also holds items on its own machine, for up to 15 minutes after
it ends.

## Tests

- Derivation: newest claim wins over an older one; a `lost` claim is skipped; each row of the table above, one minute inside and one minute past its limit;
  a release stamp that does not parse, and one too far ahead; malformed `next`; two sessions, one item; an untrusted author's claim counts for nothing.
- Item: no `queuedGroom` on a groomed or closed item, or while comments are unread; `dispatched` on this server's own sessions only; `list` and
  `find` agree.
- Route and CLI: each 400; `next` survives heartbeat, pin and release; the flag on an execute start is refused; it is inert in a files project; no `#<n>` of a
  listed item in the rendered comment.
- Launch: `dispatch` and `dispatch-groom` answer 409 with the sentence, and `plan()` says it in `blocked`, also for an item with a stale claim; `plan()` with
  the dashboards unreadable; this server's own sessions do not block, after a dismiss too.
- Board: band and button text with a known and an unknown machine; the sheet's row; an entry with `dispatched` changes nothing.
- Tick: busy with the field on an open item, `dispatched` included; not busy without it.
- Skill: the start command in SKILL.md carries the flag (`skills/backlog/tools/backlog.test.mjs`, which holds the prose cases).

Last step of the plan: `/ui-verify` of the card and the sheet against the band above, in the light theme.

## Docs to change

`invariants.md` ("A groom group is a plan in memory, never a claim" says that no other machine sees it), `board.md`, `api.md` and `skills.md` under
`docs/subsystems/`; the rule files `dispatch-watchdog.md`, `tracker.md`, `items.md`, `tick.md`, `board.md` and
`skills.md`; and `.claude/DESIGN.md` §8.3 for the band.

## Left to the builder

Names of the new functions and where the file sits. Reuse `RUN_STALE_MS`; add no new number.
