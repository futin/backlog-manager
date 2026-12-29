# Groom queue across machines — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Items waiting in a groom that runs on one machine are shown as queued, and refused for a second launch, on every other machine that has the repo.

**Architecture:** A grooming session writes the issue numbers it has not come to yet into its claim comment (`next`). Every server already caches those
comments; a pure function derives the queue from them, `GithubSource` puts it on each item as `queuedGroom`, and the card, the sheet, both launch checks and the
tick read that one field.

**Tech stack:** NestJS, React, jest (server and client suites), `node --test` (skill tools). pnpm only.

**Spec:** [2026-12-29-groom-queue-across-machines-design.md](../specs/2026-12-29-groom-queue-across-machines-design.md)

## Global constraints

- **This plan states behaviour and exact test cases, never literal code.** That overrides writing-plans' "assertions as code". Where a step and the code
  disagree, the code's own pattern wins and the implementer says so. Line numbers are hints; find the symbol.
- Reuse `RUN_STALE_MS` and `CLAIM_HEARTBEAT_SKEW_MS`. No new number, no new timer, no new GitHub request, no new cache.
- `ClaimRecord` stays `v: 1`. The claim protocol, `start`'s own refusals and `isLive` do not change. `backlog.mjs start` never reads the queue.
- A listed issue number appears only inside the claim's JSON block, never as `#<n>` in the comment's sentence.
- Copy, exact (the apostrophe is a plain `'`): band `queued for groom · on Pro` and `queued for groom`; reasons `#1041 is queued in a groom on Pro` and
  `#1041 is queued in another session's groom`; tick `groom queue on #1041`. The raw host string is never shown.
- Comments say why, at the file's own density, and wrap at 160 columns. Code and lasting docs never cite `docs/superpowers/`.
- Read the rule file before editing under its paths: `tracker.md`, `items.md`, `dispatch-watchdog.md`, `orchestrator.md`, `board.md`, `tick.md`, `skills.md`,
  `tests.md`.
- Commit bodies wrap at 72 and end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. `git add <files>` by name.
- Where a step says the new cases fail, a case that pins today's behaviour (an absent field, an item not listed) passes from the start.
- Run only the suites named here plus the guards that match a changed symbol (`grep -l <symbol> test/ -r`). CI runs everything.

## Review focus

1. A session's older claim still lists an item that its newer claim no longer lists: the item must be free. (Task 1)
2. The group's own machine after the session ended with items left: `Answer and finish` must start at once. (Task 3)
3. An old build's claim, with no `next`, or a hand-edited one with a bad `next`: the claim still excludes, and no queue is read. (Task 1)
4. A session that passes `--next ""` on its last item, or `#1042 1043` instead of commas: the start must succeed. (Task 5)
5. The settings store is down while the launch sheet of a queued item is open: the sheet still opens, and says the item is queued without naming a machine.
   A launch keeps today's 503. (Task 3)

---

### Task 1: The queue in the claim, and its derivation

**Files:**
- Modify: `shared/types.ts` (`ClaimRecord`, `ItemClaimRequest`, `BacklogItem` beside `holder`)
- Create: `server/src/tracker/groom-queue.ts`
- Test (create): `test/tracker/groom-queue.test.ts`

**Interfaces — produces:**
- `ClaimRecord.next?: number[]`, `ItemClaimRequest.next?: number[]`
- `interface QueuedGroom { session: string; host?: string; dispatched?: true }` and `BacklogItem.queuedGroom?: QueuedGroom`
- `isNextList(value: unknown): value is number[]` — a non-empty array of distinct positive integers
- `groomQueueByIssue(claims: ReadonlyMap<number, readonly ParsedClaim[]>, nowMs: number): Map<number, QueuedGroom>` — input is `claimsByIssue`'s output;
  `dispatched` is never set here

**Rules:** per session, the groom claim with the highest comment id across all issues, one released as `LOST_REASON` skipped. That claim's `next` is read if
`isNextList` accepts it. It counts while `nowMs` is before: heartbeat + `RUN_STALE_MS` when unreleased; `released.at` + `RUN_STALE_MS` when the reason is
`stopped` or `abandoned`; never for another reason, for a stamp that does not parse, or for a release stamp more than `CLAIM_HEARTBEAT_SKEW_MS` ahead of
`nowMs`. The claim's own issue is not in its own queue. Two sessions on one issue: the later limit wins. `host` is absent when the claim has none.

- [ ] **Step 1: Write the failing tests.** Build claims as `ParsedClaim` values; sessions `s-a` on `u@mac` and `s-b` on `u@pro`, issues 40–47, fixed `now`.
  - `s-a` claims 41 with `next: [42, 43]`: 42 and 43 answer `{ session: 's-a', host: 'u@mac' }`, 41 answers nothing.
  - `s-a` then claims 42 (higher id) with `next: [43]` while the claim on 41 is released `stopped`: only 43. With `next` absent on the newer claim: nothing. The
    same with the newer claim on a lower-numbered issue (40), so that map order cannot stand in for the comment id.
  - The newer claim is released `lost`: the older one's list counts again.
  - Each limit, one minute inside and one minute past: unreleased by heartbeat; `stopped`; `abandoned`. The `stopped` case has a heartbeat much older than the
    release, so reading the wrong stamp fails.
  - `aborted`, `stale` and `resumed`, released a second ago: nothing.
  - Release stamp `not a date`: nothing. One 4 min ahead: counts. One 6 min ahead: nothing.
  - `isNextList` refuses `[]`, `[0]`, `[-1]`, `[1.5]`, `['42']`, `[42, 42]`, `'42'`, `null`; accepts `[42]`. A claim with each refused value queues nothing.
  - `s-a` and `s-b` both list 44, `s-b`'s heartbeat newer: `s-b`. The same with the map's order reversed.
  - An `execute` claim that carries `next`: nothing, and it does not replace the session's groom list.
  - `next: [41, 42]` on the claim of 41: only 42.
  - Through `claimsByIssue` with `parseClaim`: a comment by an outsider that lists 45 queues nothing; a claim with a malformed `next` is still parsed as a
    claim.
- [ ] **Step 2: Run** `pnpm exec jest test/tracker/groom-queue.test.ts` — fails, module not found.
- [ ] **Step 3: Implement.** The type comments say what `next` is for, that an older build passes it through, and that `queuedGroom` is a plan and never a
  claim.
- [ ] **Step 4: Run** the suite and `pnpm run typecheck` — both pass.
- [ ] **Step 5: Commit** `feat(tracker): derive a groom's queue from its claims`.

### Task 2: Take `next` in at the route, put `queuedGroom` on the item

**Files:**
- Modify: `server/src/items/items-write.controller.ts` (`claim`), `server/src/items/sources/github.source.ts` (`claim`, `list`, `find`)
- Test: `test/tracker/tracker-write.test.ts` (route), `test/tracker/tracker-items.test.ts` (item)

**Interfaces — consumes:** Task 1's names. **Produces:** `queuedGroom` on `GET /api/items` rows and on `ItemsService.find`, `dispatched: true` when
`DispatchRecordsService.get(session)` is not null.

- [ ] **Step 1: Write the failing route tests.** `POST /api/items/claim`:
  - `next: [42, 43]` with `phase: groom` on `#41`: 201, and the posted comment's JSON has `next: [42, 43]`. The comment's text outside the JSON block has
    neither `#42` nor `#43`.
  - No `next`: the record has no `next` key.
  - 400, with no request to GitHub, for: `[]`, `[0]`, `['42']`, `[42, 42]`, `'42'`; `[41, 42]` on `#41`, also with the id given as the full URN; `[42]` with
    `phase: execute`. The error names `next`.
  - `next` is still in the comment after a heartbeat, after a body write that pins, and after a release.
- [ ] **Step 2: Write the failing item tests.** Issues 41 (claimed by `s-a`, host `u@pro`, `next: [42, 43, 44, 45]`), 42 an ungroomed bug, 43 a groomed bug, 44
  closed, 45 an idea, 46 and 47 open ungroomed bugs, 47 claimed by `s-b` with `next: [46]`:
  - The list has `queuedGroom: { session: 's-a', host: 'u@pro' }` on 42 and 45, and no such key on 41, 43 and 44. `find` answers the same for all five.
  - With `s-a` recorded in `DispatchRecordsService`: `dispatched: true` on 42, in the list and in `find`; 46, an open ungroomed issue listed by `s-b`'s claim on
    47, has no `dispatched`.
  - With 42 also held by a stale claim of another session: `queuedGroom` is still there.
  - With the clock 16 minutes past the heartbeat: gone from both.
  - Before the repo's comments were ever read: no `queuedGroom`.
- [ ] **Step 3: Run** both suites — the new cases fail.
- [ ] **Step 4: Implement.** The claimed number, for the "not itself" check, is the digits at the end of `id`. In `list` the queue is computed once per render;
  one private helper applies it in both `list` and `find`, for an open item whose `deriveAction` is `groom`.
- [ ] **Step 5: Run** both suites, `test/tracker/tracker-claim.test.ts` and `pnpm run typecheck` — pass.
- [ ] **Step 6: Commit** `feat(items): carry a groom's queue on the claim and the item`.

### Task 3: Refuse the launch on the server

**Files:**
- Modify: `shared/agent.ts` (beside `groomQueuedReason`), `server/src/agents/agents.service.ts` (`plan`, `itemLaunchBlock`)
- Test: `test/agents/agents-dispatch-groom.test.ts`, `test/agents/groom-groups.test.ts`

**Interfaces — produces:** `groomElsewhereReason(item: Pick<BacklogItem, 'id' | 'queuedGroom'>, machine: string | null): string | null` — null without
`queuedGroom` and with `dispatched: true`; else one of the two sentences.

The machine is the label of the first `DashboardsService.byHost` match, asked with `homeAloneWhileDown` and only when the item has a `queuedGroom` that is not
`dispatched`. In `plan()` and `itemLaunchBlock` the rung sits straight after `groomQueuedReason`.

- [ ] **Step 1: Write the failing tests.** `Pro` with host `pro-mac` is already configured in both suites. Seed a groom claim on 41 by another session with
  `next: [40, 39]`.
  - Host `pro-mac`: `dispatch` of 40 is a 409 `#40 is queued in a groom on Pro`; the plan's `blocked` is the same; a group of 39 and 38 is a 409 whose `refused`
    names only `#39`, with `#39 is queued in a groom on Pro`; nothing was spawned.
  - Host `other-mac`, and no host at all: `#40 is queued in another session's groom`.
  - 38, not listed: launches.
  - 40 also held by a stale claim whose session is gone: `dispatch` and the plan both answer the queue's sentence.
  - Dashboards unreadable (`DashboardsRepository.read` mocked as in `groom-groups.test.ts`, but carrying a `DatabaseUnavailableError`, since a plain `Error` is
    a 500; not `withMongoDown`, whose sync-off reason would hide the queue's), host `pro-mac`: the plan's `blocked` is the sentence without a machine.
    `dispatch` and `dispatch-groom` stay the 503 they are today, from `resolveMachine`, and nothing is spawned.
  - A group started here whose session claims 41 with `next: [40]` and then ends with 40 left: `dispatch` of 40, and `Answer and finish`, both start. The same
    after the group is dismissed, for `dispatch`.
  - After the 15 minutes: 40 launches.
- [ ] **Step 2: Run** both suites — the new cases fail.
- [ ] **Step 3: Implement.** Update `groomQueuedReason`'s and `itemLaunchBlock`'s comments where they say no other machine sees a queue.
- [ ] **Step 4: Run** both suites, `test/tracker/tracker-dispatch.test.ts` and typecheck — pass.
- [ ] **Step 5: Commit** `feat(agents): refuse an item queued in another machine's groom`.

### Task 4: Show it on the board

**Files:**
- Modify: `client/src/lib/item-surface.ts` (`itemRunBlock`), `client/src/lib/live-bar.ts` (`queuedStripFor`), `client/src/components/board/BoardView.tsx`
  (`runBlockFor`, `queuedFor`), `client/src/components/board/ItemCard.tsx`, `client/src/components/archive/ArchiveView.tsx`
- Test: `test/board/item-surface.test.ts`, `test/tracker/tracker-board.test.tsx`, `test/board/groom-group-lines.test.tsx`, `test/board/groom-sheet.test.tsx`

**The look:** no mock was picked. The band is the existing queued band (`.claude/DESIGN.md` §8.3), with ` · on <machine>` after its words. No new style.

**Interfaces:**
- Consumes: `groomElsewhereReason`, `BacklogItem.queuedGroom`, `machineLabelByHost(dashboards, host)`.
- Produces: `itemRunBlock` takes the machine lookup `(host: string | undefined) => string | null` as a new required argument, between `queuedIn` and `projects`;
  the new reason comes after `groomQueuedReason` and before sync off. `queuedStripFor(queued, bar, held, machine?: string | null)`. `ItemCard` prop
  `queuedMachine?: string | null`.

- [ ] **Step 1: Write the failing tests.**
  - `itemRunBlock`: another machine's queue gives `#6 is queued in a groom on Pro`; an unknown host gives `#6 is queued in another session's groom`;
    `dispatched` gives null; a local group's reason and a run's reason both win over it; it wins over sync off.
  - `queuedStripFor('groom', null, null, 'Pro')` has the word `queued for groom · on Pro`; with null or no machine `queued for groom`; `'live'` with a machine
    stays `queued`; null under a live bar and under a hold.
  - Board (`groom-group-lines.test.tsx`, its dashboards fixture given host `pro-mac` for `Pro`), no local group: the card of an item with `queuedGroom` from
    `pro-mac` wears `queued for groom · on Pro` and its groom button is `aria-disabled` with the reason as its title. From an unknown host: the plain band, and
    the host string is nowhere in the document. With `dispatched`: no band, button enabled. With `orchestrator:queued` under a live run as well: `queued`.
  - The same board with a live local group that has the item queued, and a `queuedGroom` from `pro-mac` without `dispatched`: the band is `queued for groom` and
    the button's title is the local group's reason.
  - Item modal of that item: its groom button carries the same reason.
  - Orchestrate sheet, Groom side: the row is listed, cannot be ticked, and shows the reason.
  - Archive, for a stale open item with `queuedGroom`: button disabled with `… is queued in another session's groom` (Archive reads no dashboards).
- [ ] **Step 2: Run** the four suites — the new cases fail.
- [ ] **Step 3: Implement.** A local group's item keeps the band without a machine, whatever `queuedGroom` says.
- [ ] **Step 4: Run** the four suites, `test/items/archive.test.tsx`, `test/runs/live-bar.test.ts`, the guards that match `queuedStripFor` or `itemRunBlock`,
  and typecheck — pass.
- [ ] **Step 5: Commit** `feat(board): show items queued in another machine's groom`.

### Task 5: The CLI, the skill and the tick

**Files:**
- Modify: `skills/backlog/tools/backlog.mjs` (`START_STOP_USAGE`, the start/stop parsing, the `claim` call), `skills/backlog-groom/SKILL.md` ("Several items in
  one session"), `skills/backlog-tick/tools/tick.mjs` (`busyReason`)
- Test: `skills/backlog/tools/backlog.test.mjs`, `skills/backlog-tick/tools/tick.test.mjs`

**Interfaces — consumes:** the route of Task 2, `queuedGroom` on `/api/items` rows.

- [ ] **Step 1: Write the failing CLI tests** (tracker project through `withApi`, as the existing `start` cases):
  - `start 31 --as groom --next "1042,1043"`, `"#1042, #1043"` and `"#1042 1043"` each send `next: [1042, 1043]`.
  - `--next ""`, `--next " "` and no flag send a body without a `next` key.
  - `--next "1042,task-3"`: exit 1, the message names `task-3`, no request sent.
  - `--next` as the last argument with no value, `--next` with `--as execute`, `--next` without `--as`, and `stop 31 --next "1042"`: exit 1 with the usage text,
    in a files project too, and no request. The usage line reads `backlog.mjs start <id> [--as groom|execute] [--next "<ids>"]`.
  - A duplicate, and the claimed id in the list, are sent as they are, and the route's 400 text is what the CLI prints (exit 1).
  - Files project: `start bug-7 --as groom --next "bug-8,bug-9"` succeeds and writes the same file as without the flag.
- [ ] **Step 2: Write the failing tick tests**, beside `a live claim is busy, a stale one is not`:
  - A groom-ready open item `#4` with `queuedGroom: { session: 's' }` and an executable `#12`: `busy`, reason `groom queue on #4`; the same with `dispatched:
    true`.
  - A live claim on `#5` as well: the reason stays `live claim on #5`.
  - `#4` closed, or without the field: not busy, `#12` is picked.
- [ ] **Step 3: Write the failing prose test**, in `backlog.test.mjs`: the "Several items in one session" section contains `--next`, says it carries the ids not
  come to yet, and says the last item's `start` leaves it out.
- [ ] **Step 4: Run** `node --test skills/backlog/tools/backlog.test.mjs skills/backlog-tick/tools/tick.test.mjs` — the new cases fail.
- [ ] **Step 5: Implement.** In `SKILL.md` the rule joins the "One claim at a time" bullet or follows it: every `start` of a multi-item session passes the ids
  still to come, in order, with ids left as unclear or skipped dropped from it; other machines show them as queued. Show the command once.
- [ ] **Step 6: Run** both suites and `pnpm exec jest test/agents/groom-group-skill.test.ts` — pass.
- [ ] **Step 7: Commit** `feat(skills): publish a groom's queue and let the tick wait for it`.

### Task 6: Docs

**Files — modify:**
- `docs/subsystems/invariants.md`: "A groom group is a plan in memory, never a claim". The group stays in memory; its waiting items are also listed on the
  session's claim. Say why the list sits on the claim (an owner, an age, no extra request), why a release keeps it for 15 minutes, why the starting machine
  ignores it, what a restart now costs, and that `start` still never reads it. Correct "no other machine sees it".
- `docs/subsystems/board.md` (Groom groups), `docs/subsystems/api.md` (claim's `next`, the item's `queuedGroom`), `docs/subsystems/skills.md` (`--next`, the
  tick's reason).
- `.claude/rules/`: `tracker.md` (claim bullet: `next`, `groomQueueByIssue`), `items.md` (`claim` takes `next`), `dispatch-watchdog.md` (the groom group
  bullet), `board.md` (the dispatch block order), `tick.md` (busy reasons), `skills.md` (the `start` line).
- `.claude/DESIGN.md` §8.3: the queued band's words with a machine.

- [ ] **Step 1: Edit.** Each fact goes in the one bullet that owns it. No headline that `CLAUDE.md` repeats changes.
- [ ] **Step 2: Run** `pnpm exec jest test/guards` — pass. Search the docs and comments for `no other machine` and `this server's memory` and correct every line
  that is no longer true.
- [ ] **Step 3: Commit** `docs: a groom's queue is visible on every machine`.

### Task 7: `/ui-verify`

- [ ] **Step 1:** Run `/ui-verify` in the light theme against fixture data, with `.claude/DESIGN.md` §8.3 and the copy above as the reference: a card queued on
  a known machine, one on an unknown machine, one in a local group, one with a long machine name (the band stays one line and does not widen the card); the
  Orchestrate sheet's Groom side with a blocked row. Preview servers are started and stopped by their own pid.
- [ ] **Step 2:** Fix what it finds on the branch, with a test where one can hold it, and commit.
