# The API

Nest, one process, every route under `/api`. It covers the registry, each registered project's items (files on disk or a polled GitHub repo), the orchestrator's
run state, the GitHub, Jira and GitLab pollers, the Hub's Lookout widgets, this app's release tags, the tick breaker's board and — behind a switch that is off
by default — asking another local process, which since multi-dashboard may be on another machine, to start a Claude Code session. It writes no item file and no
run file. Its own state is MongoDB (`database/`, [below](#database--the-state-store)): the Jira settings and link store, the Jira mentions' dismissals, drafts
and marks, the machine list, the board's one time zone and
table column widths, the tracker and GitLab sync intervals and the watchdog's config. The only bytes it still owns as files
are under `~/.backlog-manager/settings/` — the per-project control file, `tick.json` for the tick breaker, `review.json` for the reviewer and `headless.json`
for the orchestrator's plugin allowlist — each of which a skill's tool reads. Its writes to Jira itself (phase 3's issue assign and transition, and the
mentions' reply comment) are calls, not files.

## Modules

### `items/`

`GET /api/items` — the whole index, every registered project scanned fresh on each request (each item file re-read only when its stat moved, #747; a status directory that cannot be listed is one path-prefixed scan error and the scan moves on, never a 500 for every project, #736); every row carries a `source` naming the adapter that produced it.
`GET /api/projects` — one row per registered project, with open-item counts, a `missing` flag for a project whose `backlog/` disappeared, and that project's
`source`. `GET /api/items/body?path=` — one item's Markdown body, resolved through an allowlist built from the registry, so a path outside every registered
project's `backlog/` 404s; its `x-bm-body-hash` header is the sha256 of the text served, so an approval can say which plan was read (#884). `GET /api/items/uncommitted?project=&base=` — which of one project's item files differ from `base` (an existing local branch, proved by
`resolveBaseBranch` as the orchestrate route proves its own; absent, blank or `main` all mean `main`, anything else unproven is a 400 — #254; `main` below
reads as that base), so the Orchestrate sheet can flag the
rows whose bytes on disk are not the bytes a run will read: `{ paths, absent, known }`, where `absent` is the subset of `paths` that `main` does not hold at all
(the run skips those; every other flagged row is stale and runs on `main`'s copy), `known: false` for every git failure alike — and for a tracker project, where
the question has no meaning — 404 for an unregistered project, and nothing cached.

A project's source is resolved per request from its own committed `backlog/source.json` (`sources/resolve.util.ts`), never cached and never stored — the same
rule the registry read follows, for the same reason. No marker means `files`, the implicit source, which never has to be registered for that to work; a
`{"kind":"github","repo":"owner/name"}` marker resolves to the GitHub adapter (task-45). A marker that is present and cannot be honoured — malformed, no string
`kind`, or a kind with no adapter here — resolves `unsupported`: the project contributes **no items** and exactly one error (prefixed with the marker's path,
like every scan error), and its `/api/projects` row reads `source: 'unsupported'` with zero counts and `missing: false`. A `github` marker with no valid `repo`
resolves `tracker`, because the resolver does not read adapter schemas, but `ItemSource.canHonour` refuses it, so `/api/projects`, `/api/trackers` and
`ItemsService.sourceOf` all answer `unsupported` and the adapter's `list` supplies the one error (`<path>: backlog/source.json names no valid "repo" …`); the
write routes still reach `writerFor`, whose refusal names the bad repo. It never reads as `files`; a tracker
project whose marker this build cannot read would otherwise render a stale clone's files as ghosts. A project with no store at all still reads `missing: true`
and `source: null`. `ItemsService` dispatches over the registered adapters and refuses two claiming one kind at boot.

Three git-backed reads live here and they cache differently on purpose. The last commit touching an item file (`git-dates.util.ts`) is memoised per project
against the commit `HEAD` points at, read off the filesystem (falling back to the mtimes of `index` and `logs/HEAD` when that cannot be resolved, #747) — what
moves whenever the answer can change. The uncommitted read (`uncommitted.util.ts`) is memoised **nowhere**: a working-tree edit, the exact event it reports,
moves none of those, so the same key would answer "clean" forever after its first hit.
The held lookup (`held.util.ts`, below) is memoised nowhere too: a branch deleted a second ago has to read as gone on the next open.

All three are async and time-bounded (the first two since #277): every git spawn in this server goes through `runGit` (`git-run.util.ts`) with a 10 s timeout,
so a slow repository makes the routes that need git slow and leaves every other route (`/api/health` included) answering normally. A timeout lands in each
site's existing failure branch; the date read also shares one in-flight spawn between concurrent misses for the same project and fingerprint, the uncommitted
read shares nothing. No `*Sync` spawn exists under `server/src`; the per-site branches and the reasoning are in
[invariants.md](invariants.md#the-server-never-spawns-git-synchronously-in-a-request-path).

Two adapters are registered (`sources/files.source.ts`, `sources/github.source.ts`). `GET /api/items/body` dispatches on the ref's SHAPE, in `ItemsService` and
nowhere else: a `gh:<owner>/<repo>#<n>` URN goes to the GitHub adapter, anything else is a filesystem path and goes to files. `ItemsService.find` makes the
identical dispatch for the agents routes (task-46), which is why `AgentsService.findItem` is now a one-line delegate rather than a private second copy of the
files adapter. The GitHub adapter answers both from the poller's cache and makes no network call of its own; a URN naming a repo no registered project is
connected to answers `null`, so the route 404s.

#### The write side (task-46, spec §6.2)

Twelve POST routes under `/api/items/`, in `items-write.controller.ts`, each a thin pass-through to one `ItemWriter` method:

| Route       | Body                                                      | Does                                                                                                                                                 | Answers                                        |
| ----------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `create`    | `project, section, title, body, kind?, runnerFix?, planReview?, points?, from?` | labels from the section (`type:*`), `kind:*` and `runner-fix`; `from` prepends `_From #n._`; `out-of-scope` creates untyped and closes `not_planned` — a failed close is refused naming the open issue and `move #n out-of-scope` (#348) | 201 `{ id, urn, url, number }`                 |
| `state`     | `project, id, status, outcome?`                           | posts `outcome` as a comment FIRST, then closes `completed`/`not_planned`, or reopens for `status: 'open'` (#1022, sent by `orchestrate.mjs reopen-merged` alone; an issue already open gets no comment and no PATCH). Labels and claims untouched. Replay-safe (#348): reads the issue fresh, refuses 409 anything over `not_planned` (`already out-of-scope — rejection is terminal`), answers `done` over a done issue — GitHub's close on a `Fixes #<n>` push — by posting the outcome without re-closing, and skips a comment that already carries the outcome. 400 to an `outcome` with a `bm:` comment marker on line 1, before anything is posted or closed (#914) | 200 `{ id, status, url }`                      |
| `claim`     | `project, id, phase, session, host?, run?, next?`         | the claim protocol (§6.3); `run` is a `ClaimRun` validated field by field, and a live claim carrying the SAME `run.runId` is taken over, not contested. `host` (bug-46) is the claiming machine, a non-empty string or a 400, CLI-sent and never derived here — this server may be in the compose stack, where `os.hostname()` is a container id. Written into the record only when sent, and echoed in the `holder` of all three 409s. `next` is the issue numbers a groom of several items has not come to yet: beside `phase: 'groom'` only, a non-empty array of distinct positive integers without the claimed one, else a 400 | 200 `{ commentId, record }` / 409 `{ holder }` |
| `release`   | `project, id, commentId, session, reason, counters?, runId?, host?` | edits `released` into the claim, writes `counters` verbatim, removes `in-progress`; `runId` (bug-42) is the RUN asserting it owns the claim, which is what lets an abort session release a live claim it does not hold. `host` (bug-48) is the MACHINE asserting the same — a live claim whose recorded `host` matches may be released, which is how `backlog.mjs abort` clears a hand session killed mid-item; the proof that the holder is gone lives in the CLI, and a claim with no recorded `host` matches nothing. Reason `aborted`, and only that reason, also clears the issue's assignees | 200 `{ commentId, record }`                    |
| `heartbeat` | `project, id, commentId, session, runId?, state?, finished?` | re-stamps `heartbeat`; carries the opaque `ClaimState` (read tolerantly by the remote-run assembly). `finished` (task-48) is also accepted on a RELEASED claim, where it sets `finished` alone. `session` is required and only the holder or the claim's own run may beat — `release`'s triple minus its dead-claim clause, since reviving a dead claim is the harm (bug-45) | 200 `{ commentId, record }`                    |
| `body`      | `project, id, body, ifUpdatedAt, runnerFix?, planReview?, session?`    | one fresh `GET`, then `PATCH` only if the stamp matches, or the body the cache recorded at exactly that stamp equals the fresh body (a claim's own label/comment writes move the stamp — bug #220; the per-stamp record survives a poll — bug #234); `runnerFix` adds/removes the `runner-fix` label AFTER the patch, and ABSENT leaves it alone. `session` (#341) is the caller's own session id: when it holds a LIVE claim on the issue, the claim comment gains `pin` — `bodyHash` of the body GitHub's PATCH answered — inside the same per-URN chain; no session, or no live claim held by it, pins nothing and the write still lands. A pin that was due and failed is `pinWarning`, never a refusal | 201 `{ id, updatedAt, pinWarning? }` / 409 `{ updatedAt }`  |
| `comment`   | `project, id, body`                                       | appends a comment; a body with the claim marker on line 1 is a 400, since a claim is taken through `claim` (#914)                                  | 201 `{ commentId, url }`                       |
| `queue`     | `project, id, queued`                                     | adds (`true`) or removes (`false`) `orchestrator:queued` (task-52); `queued` must be a literal boolean or a 400, and a removal's GitHub 404 is SUCCESS — every `false` caller is a sweep | 201 `{ id, queued }`                           |
| `review`    | `project, id, inReview`                                   | adds (`true`) or removes (`false`) `in-review` (execute `pr` mode, decision 9); `queue`'s twin — a literal boolean or a 400, a removal's 404 is SUCCESS | 201 `{ id, inReview }` |
| `plan-review` | `project, id, planReview, ifBodyHash?`                  | adds (`true`) or removes (`false`) `plan-review` (backlog-tick); `review`'s twin — a literal boolean or a 400, a removal's 404 is SUCCESS. `create` and `body` carry the same mark as an optional `planReview`, so it lands in the same write as the plan. `ifBodyHash` (#884) is the hash of the body the caller read (`GET /api/items/body`'s `x-bm-body-hash`): the issue is read fresh first, and another body is a 409 with no label touched; absent checks nothing (the CLI's request; the board always sends it), blank or a non-string is a 400 | 201 `{ id, planReview }` / 409 `{ updatedAt }` |
| `points`    | `project, id, points`                                     | sets (`1, 2, 3, 5, 8, 13`) or clears (`null`) the item's story points: reads the issue fresh, adds the `points:<n>` label, then removes any other one, in that order, so a call that half lands leaves two scores (read as the higher, and reported) and never none. Any other value, an absent key included, is a 400; setting one on an item that is not a bug or a task is a 409. `create` takes an optional `points` in the same vocabulary | 201 `{ id, points }` |
| `unhold`    | `project, id, commentId, session?`                        | ends the hold a run's stop put on the item, by stamping `cleared` on the claim comment `commentId` names; no label moves. Decided over a fresh read: a repeat writes nothing and succeeds, an item a run is on again, one stopped again since (`#<n> was stopped again since — reload and read the new reason`) and one that is not on hold are 409s. `commentId` is a positive integer or a 400 | 201 `{ id }` / 409 |

Every one carries `@UseGuards(SameOriginPostGuard)`, imported from `server/src/origin.guard.ts` — these create and close issues with a credential
the browser never sees, which is
a larger consequence than the dispatch route the guard was written for. A JSON POST with no `Origin` still passes, because `backlog.mjs` in API mode is exactly
that caller.

`ItemsService.writerFor(projectPath)` is the one gate: registry compare (raw string, never realpath), `resolveSource` per request, then the adapter's `writer` —
answering `unregistered` (404), `files` (400, `this project's items are files — the skills write them directly`), `unsupported` (400, `resolveSource`'s own
reason) or the call. None of those four makes a network request. `FilesSource` has no writer at all. Refusals travel as values (`WriteRefusal`) and one
function maps them — `answer` (`write-answer.util.ts`), shared by every write route and by `GET /api/items/claim` (#270): `no-token` 503 · `not-found` 404 · `conflict` 409 · `sync-off` 409 · `rate-limited` 429 · anything else 502.

Writes to one item are serialised in-process (`Map<urn, Promise>`), and every response is absorbed into the poller's cache so the next board read shows it —
`polledAt` is NOT moved, because nothing was polled. `GET /api/items/claim?project=&id=` is one of the two READS beside them, unguarded like every other GET,
answering who holds one item out of the cache; `backlog.mjs stop` needs it because `start` ran in a different process. The other is
`GET /api/items/held?project=&id=` (`localHold`, `items/held.util.ts`): for a tracker item it answers `{ branch, tree }` — whether this machine still has a
`refs/heads/execute/<n>` (`for-each-ref` through `runGit`, `null` when git could not be asked) and a `.worktrees/execute-<n>` — behind `writable` and the repo
and id checks, for the item modal's Lift review confirmation to word its sentence by. It decides nothing.

`queue` is the only way the orchestrator driver reaches the advisory `orchestrator:queued` label ([spec](../superpowers/specs/2026-09-23-orchestrator-queued-label-design.md)): `orchestrate.mjs` adds it at `init` and removes
it on a skip, at `finish` and at `--abort`, while two server paths remove it on their own — a WON `claim` swaps it for `in-progress` in the same step, whoever
claimed, and `POST /api/agents/stop` sweeps the run's never-claimed items (below). Nothing on this side reads the label as exclusion: the claim is still the
only lock.

`review` is one of the thirteen item writes, and its label IS read as exclusion, unlike `queue`'s. It has two callers: the item modal's Lift review
(`ReviewLift.tsx`, off only), and `backlog.mjs review <id> on|off`, run by
`backlog-execute` in `pr` mode right after it pushes an item's branch (the claim is released then, and the issue stays open until the PR merges) and by a person
when a PR closes unmerged. `plan`/`dispatch` refuse a mapped `inReview` item that is open (a rejected one's capture is not refused) with
`a PR is open for this item` (`inReviewBlock`, `shared/agent.ts`) — or, when the mapper found no open PR referencing it (`inReviewNoPr`,
`TrackerPollerService.reviewPullOpen`), `in review, but no open PR references this item`
(`IN_REVIEW_NO_PR_REASON`), ended by where the work was last seen when that is known (#995, `BacklogItem.reviewWork`): `— its branch execute/742 is on origin`,
`— execute/742 is not on origin, last executed on aj_macbook`, `— execute/742 is not on origin, and no machine is recorded for it`, or, with origin not read,
`— last executed on aj_macbook`. The machine is the newest execute claim's `host` (`newestExecuteClaim`), the branch the poller's `executeOnOrigin` — and the
orchestrator gate turns it `ungroomed` with the first sentence, which reads the label alone. A landed `review` REMOVAL
re-reads the issue into the cache (an add absorbs nothing), so the item modal's Lift review enables the dispatch control on the next board read. The label is LIFTED by derivation, never by a write (#411): the mapper drops `inReview` while
`TrackerPollerService.reviewLifted` says no PR referencing the issue (`Closes`/`Fixes`/`Resolves`/`Refs #<n>`) is still open and the most recently closed one
merged into the default branch — the case a `Refs #<n>` PR leaves behind, since it closes nothing. The latest decides, never any: groom's plan PR is an older
`Refs #<n>` merge into main.

A files item has no label, so its rung is a git read (#427): `plan`/`dispatch` refuse an item whose derived action is `execute` while `refs/heads/execute/<id>` or
`.worktrees/execute-<id>` exists, right after `inReviewBlock` (`itemLadderBlock`, `shared/agent.ts`, is the one home of the order), with `an execute branch or
worktree already holds this item` (`executeHeldBlock`, an uncoded 409 from
`dispatch`). Through `runGit`, per request and memoised nowhere, and a failed read is not held. The orchestrator gate turns such an item `ungroomed` with the same sentence.

`plan-review` is the label a tick's unattended groom leaves on the plan it writes, and it is read as exclusion exactly as `in-review` is: `plan`/`dispatch`
refuse a mapped `planReview` item with `this plan awaits review`, always AFTER `inReviewBlock` in `itemLadderBlock`, and the orchestrator gate turns it
`ungroomed` with the same sentence. The route has two callers, `backlog.mjs plan-review <id> on|off` and the item modal's `Approve plan` (`PlanApprove.tsx`,
off only), and a person approves with either: `off` is the approval.

`hold` reads between those two as well, and it is no label either: `mapIssue` derives `BacklogItem.hold` (`deriveHold`, `tracker/hold.ts`) for an open item
whose newest run claim ended at `parked` or `needs-answers` and was not cleared, from the comments the poller keeps. `holdBlock` refuses a groomed one with `a
run stopped this item for a person — clear the hold first`, after `inReviewBlock` and the execute-held rung. Right after it, and before
`unvettedBlock`, `commentsUnreadBlock` refuses a groomed item carrying `commentsUnread` with `the comments on this issue have not been read yet — try again in a
moment`: `GithubSource` sets that flag while it has not read the repo's comments, or does not know whether a claimant on the issue may write.
The `unhold` route has
two callers, the item modal's `Clear hold` (`HoldClear.tsx`) and `backlog.mjs unhold <id>`, both a person's act; no run, tick or skill calls it
([invariants.md](invariants.md#an-item-a-run-stopped-for-a-person-is-held-until-the-user-clears-it)).

`unvetted` (#341) is the last rung before `planReviewBlock`, and it is no label: `mapIssue` derives `BacklogItem.unvetted` for a bug or task whose issue author
is untrusted
(`trustedAssociation`, `tracker/trust.util.ts`; #595) and whose body does not hash to the newest well-formed `pin` a parsed claim carries. `unvettedBlock` refuses it with
`filed from outside the repo — groom it to vet the plan`, AFTER `inReviewBlock` and BEFORE `planReviewBlock`, and the orchestrator gate turns it `ungroomed` with the same
sentence. Removing `plan-review` does not lift it; only a `body` write by a session holding a live claim does, because that is what writes the pin
([invariants.md](invariants.md#an-outsiders-tracker-issue-is-executable-only-while-its-body-matches-a-pin-a-groom-of-ours-wrote)). The rungs' sentences and the client
side are in [board.md](board.md#a-connected-tracker).

The one item write route outside this file is `POST /api/items/abort` (#225, body `project, id`): it calls the dashboard, so it lives in
`agents/items-abort.controller.ts` and gates and maps through the same `writable`, `required` (`items/write-gate.util.ts`) and `answer`
(`items/write-answer.util.ts`) these routes use. It releases a live, non-run claim with `reason: 'aborted'` and `authority: 'board'` (a field `release`
never parses) once one proof holds — the holder is a session this server dispatched, which it stops through the
dashboard first (`POST /api/sessions/:id/stop`; a 200 or the `no live session` 404 proceeds, anything else is a 502 and the claim is untouched), or the claim's
`host` equals `BM_MACHINE_NAME` and `GET /api/sessions/:id/row` reports the holder neither `working` nor `question`. A claim on a configured remote's `host` has
its own rung ([Launching on another machine](#launching-on-another-machine)). Every other case is a 409 naming what failed.
A STALE non-run claim this server did not dispatch (#227) is released with `reason: 'stale'` and no `authority`, answering `stopped: false`, unless the claim was
taken on this machine and `GET /api/sessions/:id/row` reports the holder `working` or `question` — every unknown, agents off included, proceeds. `POST
/api/agents/dispatch` re-checks a tracker item's claim with the same probe: a run's claim, a live one, or one held by a session this server dispatched is a 409.
Answers `{ id, released: true, stopped }`. The dispatch record is `DispatchRecordsService` (`items/`, in memory, 24 h / 200 entries), written by
`AgentsService.dispatch` and read by `GithubSource.list` to set `BacklogItem.holder.dispatched` — the mapper fills the rest of `holder` from the live claim.

`BacklogItem.queuedGroom` (`{ session, host?, dispatched? }`) says that a groom session somewhere will still come to this open, ungroomed item. `GithubSource`
sets it from the `next` of each session's newest groom claim (`groomQueueByIssue`, `tracker/groom-queue.ts`), only once the repo's comments have been read to
the end, and drops it 15 minutes after that claim's last heartbeat or release. `POST /api/agents/dispatch`, `dispatch-groom` and the plan read refuse such an
item with `#40 is queued in a groom on <machine>`, or `#40 is queued in another session's groom` when Settings lists no such host; an entry with `dispatched`
is this server's own session and is left to its group.

### `tracker/`

The second of four outbound-calling modules (`jira/` is the third, `gitlab/` the fourth): `github.client.ts` is a thin client over `fetch`, no Nest decorators —
one constant host (`api.github.com`), rate-limit headers recorded from every response including a `304`, and no throw on any status: every failure is a value
the poller turns into an `access` state. Every call is bounded at `GITHUB_TIMEOUT_MS`, the same 10 s the Jira and GitLab clients use (#584), so a stalled
request ends as a `status: 0` transport failure instead of waiting out undici's 300 s defaults with the sweep, a board Sync and the item's write chain behind
it. `poller.service.ts` is a `PollChain` (`server/src/poll-chain.util.ts`, #822), which the Jira and GitLab pollers run on too and which logs a thrown sweep and
reschedules it, armed only while a registered project resolves to `github` and `BM_GITHUB_TOKEN` is set. Each tick makes two conditional requests per connected
repo (issues, then every comment in the repo, each paginated to the end with its OWN high-water mark — sharing one was a task-46 defect that hid every claim
older than the newest issue), drops pull requests and sleeps a rate-limited repo until its reset; the high-water marks, the `since` overlap, the per-issue claim
re-read (bug-55), the merged-PR base lookups behind `in-review` (#411) and the collaborator permission reads (#595) are specified in
[tracker.md](../../.claude/rules/tracker.md). A repo's first successful sync in a process logs one line, `tracker <repo>: cold sync <status> — <n> issues
cached, <pages> page(s)`, and no later sync logs anything (#332). That cold read is unbounded, and the repos are read one after another, on purpose
(#712, #761): a page cap would shorten the Done column and seed a claim's counters from the wrong prior claim, and concurrent repos risk a secondary rate limit, which
sleeps all of them. The one way out left is a cache that survives a restart. A merged PR whose base this process does not know yet costs one `GET /pulls/<n>`,
once; a limit stops that asking for the tick, and any other failure is that one PR's alone, which leaves the repo's `access` as it read, and that PR
is asked again five minutes later (#441, #867). While any open issue is `in-review`, not lifted and with no open PR, a sync also makes one conditional `GET /git/matching-refs/heads/execute/`
(#995), so its sentence can say whether `execute/<n>` is on origin; with none it sends nothing. A failed read answers "not read", never "not on origin", and so
does a sync that ends before this one or an issue flagged since it; a failed one is asked again five minutes later (#867). Every absorbed issue — polled or taken off a write — also records the sha256 of its body
under its `updated_at` (32 stamps per issue, a stamp seen
with two bodies poisoned), which is what lets `body` forgive a stamp a poll has moved past (bug #234). The seventeen labels in `labels.ts` are created on a repo's
first successful sync if any is missing — the poller's one write to GitHub (the same module's pull-request routes, `/api/prs/*` below, merge, arm auto-merge and
update a branch); a refused label request is not repeated for five minutes (#867). `GET /api/trackers` is read-only and carries the platform's
`hasToken`/`login`, its
rate limit, and one row per registered project — **never the token**, which is read per call from the environment and leaves this process in no payload, log
line or URL.

**Each repo on its own interval** (#17, [spec](../superpowers/specs/2026-09-22-tracker-sync-interval-design.md)). `TrackerSyncRepository` owns
the `trackerSync` collection (`tracker-sync.repository.ts`, one document per repo; `~/.backlog-manager/settings/tracker-sync.json`, `BM_TRACKER_SYNC_FILE`, is only the
first-boot import's source): each `owner/name → '15s' | '1m' | '5m' | 'off'` (`SYNC_INTERVALS`, `shared/types.ts`), read fresh per call, every missing or invalid
entry — and an unavailable database — reading `15s`, written by the repository's `write` alone. The tick stays
`TRACKER_POLL_MS`; `sweep` syncs only the repos that are DUE — a `15s` repo every tick with no clock check, a slower one once its interval has elapsed since
its last sync (success or failure), an `off` one never, except the one cold-boot sync a never-filled cache is owed. `shouldPoll` narrows to "a token, and some
connected repo that is not `off` or still owes that cold sync". `TrackerPollerService.syncOffBlock(projectPath)` is the ONE server home of the refusal
sentence, `sync is off for <owner/name> — turn it on in GitHub › Settings` — it delegates to `syncOffBlocks(projectPaths)`, which answers many projects from
one read of the collection and is what the PR list calls, once per request and after its GitHub reads — and `RemoteRunsService` derives
nothing for an `off` repo. Both
`ProjectSummary` and `TrackerProjectRow` carry `interval` — the effective token for a `github` row, `null` for every other.

`POST /api/trackers/sync` (`{ repo, interval }`) is `orchestrator/tracker-sync.controller.ts`, in `OrchestratorModule` rather than beside `GET /api/trackers`
because its 409 needs the run files and the starting entries and `TrackerModule` hosting it would be a module cycle. Guarded like the agents POSTs; 400 for a
repo that fails `isRepo` or an interval outside the four; 404 for a repo no registered project is connected to; 409 for `off` while a run file on any project
of that repo reads `running` or `paused`, or a starting entry or an orchestrate still waiting for its spawn exists for one; otherwise write, `arm()`, and 200
with the repo's `summary()`. It calls nothing outbound. The run check is repeated after an `off` is written: a run that appeared meanwhile gets the previous
interval back and the caller the 409. If that revert fails too, the 409 body is `{ error, interval: 'off' }`, because `off` is what is stored; no other refusal
carries `interval`, and the client takes any other 4xx it could read as "nothing changed" (#1024). That holds because the POSTs for one repo take turns over the
check, the write and the revert: two `off`s racing one run would otherwise let the second put the first one's `off` back.
The write answers one more refusal, for any interval (#270): a
`tracker-sync.json` that exists but does
not parse is never imported as empty, so every write answers 503 `<file> cannot be imported: <reason> — fix the file and restart; nothing was written` until it
is fixed, because importing it as empty would drop every other repo's setting back to `15s`; with the database unreachable the write answers 503 `database
unavailable`.

While a repo is `off`, every write path refuses with 409 `{ error: <the sentence> }` (503 `database unavailable` when the sync setting cannot be read, since the
repo is not known to be off) before any request to GitHub or the dashboard — the twelve `GithubSource` writes, `dispatch`, `orchestrate` and `resume`, and
`ItemsAbortService.abort` before its dashboard stop; `plan()` names the same sentence as its `blocked`. The list and the order are in
[tracker.md](../../.claude/rules/tracker.md) (the sync-off rule). `backlog.mjs` prints the `error` verbatim and exits `1` through its generic non-2xx path — not
`5`: the stack is up, the setting is the refusal.

`GET /api/github/calls` (`tracker.controller.ts`) is read-only and token-free: what THIS server sent GitHub, per route template and repo (`GET /repos/:repo/issues` on `futin/x`), in each pool's current and previous rate window (`GithubClient.callStats`, in memory, gone on restart; a window rotates only when `x-ratelimit-reset` moves forward by more than `WINDOW_JITTER_S`, 60 s, since the header wobbles by a second inside one window, and one opened by an answer without that header takes the first reset a later answer brings). The hourly budget is the token owner's and every `gh` on the machine draws on it, so `total` beside `limit - remaining` says whether this server spent it. The first REST answer of a window with `remaining: 0` also logs the top ten rows once (`GitHub REST budget exhausted`), so the record outlives the process.

`POST /api/github/sweep` (`tracker.controller.ts`, guarded like the agents POSTs) is the GitHub popover head's `Sync now`, every repo or one with `{ repo }`. It
writes nothing: it asks `TrackerPollerService.sweepNow` for one sweep of `sweepTargets` — the named repo or every connected one, less any `off` or asleep —
regardless of their intervals, each with one check for open issues that have left the repo (#1028), joins a sweep already in flight, and answers `done` with no call inside `SWEEP_FLOOR_MS` (5 s) of the last one. A press naming
its repo joins a running sweep only when that sweep syncs the repo (`sweepRun`), else forces the repo and sweeps again once the running one settles, and is
floored on that repo's own last sync (`lastSyncAt`), never on the last sweep's end — a sweep that skipped the repo as not due used to answer it `done` with
nothing read (#712); then
`PullRequestsService.refreshNow` re-reads those repos' PR lists — an unnamed press each only past `PR_TTL_MS`, a press naming its repo that one at once,
inside its TTL, through the same list of due times (`dueAt`) an update-branch adds to, unless a read has started since the press (#505) — and the route answers the
`GET /api/trackers` payload. 400 for a
`repo` that fails `isRepo`, 409 `{ error: 'GitHub is not being polled' }` with nothing armed, 404 for a repo no registered GitHub project is connected to,
429 `{ error: 'rate limited', retryAt }` for a named repo still asleep (the later of its two sleeps); a 401, a 5xx or a transport failure inside the sweep is
the poller's to record and is a 200 here. The poller waits on the sweep it joined or started for `GITHUB_SWEEP_WAIT_MS` (20 s, `shared/types.ts`) and no
longer — the Jira and GitLab sweep routes' bound — and past it the route answers anyway while the sweep finishes behind it (#643). The PR refresh shares that
one budget, counted from the press: it gets what the sweep left, and finishes behind the answer too (#712). So that answer cannot
read as the whole sweep, every `GET /api/trackers` row carries `syncing`: whether the sweep now running still owes that repo a sync (`TrackerPollerService.owed`,
filled with the repos it judged due or was pressed for at its top, each dropped as its own sync settles, emptied when the sweep ends however it ends). A
cold sweep after a restart reads repos one at a time for minutes; without it the popover drew a press that joined one as rows reading `not polled yet`.

**The PRs page** ([spec](../superpowers/specs/2026-10-29-source-sections-design.md), Goal 2). `pulls.query.ts` holds the GraphQL, sent through
`GithubClient.graphql`, whose answers are recorded into GraphQL's own rate pool (`graphqlRate`), never REST's. The per-repo cache (`PullRequestsService`) is on
demand: no timer, a read only inside `GET /api/prs` (or the hub's `prs` tile, which calls the same `list()`), a write's re-read, a GitHub sweep or the resolve
route's one-PR read (`readOne`); an entry is re-read once the later of its last success (`polledAt`) and its last attempt is `PR_TTL_MS` (60 s) old, so a
failing repo is retried once a minute too. The TTL, the per-pool rate sleeps (#395), `PR_UPDATING_MS` (30 s), the splice rules and the sweep's `dueAt` (#505)
are in [tracker.md](../../.claude/rules/tracker.md). `PullRequestRow.origin` (`PrOrigin | null`) is the PR body's origin stamp, parsed by `parseOriginStamp`
(`shared/pr-origin.ts`) in `toRow`: the body itself is selected for that and never reaches the wire. The tracker resolves no machine and builds no link —
`AgentsModule` imports `TrackerModule`, so it cannot inject `DashboardsService` — so the client joins the row with `GET /api/dashboards` (`home.machine`,
below); the stamp's grammar and its privacy rule are in [skills.md](skills.md#the-pr-origin-stamp). `pulls.controller.ts` serves the routes:

- `GET /api/prs` → `PullRequestsPayload`, one view per distinct registered GitHub repo, `syncOff` a field and never a filter. Unguarded. No token is
  `{ token: false, repos: [] }`; an unreadable registry is the 503 `/api/trackers` answers. `checksDetail` is a field too, and the one partial GraphQL
  answer the reads keep: a fine-grained token reads a private repo's PRs in full and is refused
  each head commit's `statusCheckRollup` — every one is, because no fine-grained token can be granted `Checks` — which GitHub reports as a `FORBIDDEN` on that field BESIDE the whole answer. `graphql()` keeps `data` as delivered
  and exposes the raw `errors`; `pulls.query.ts`'s `checksRefusal` accepts the answer only when the repository was delivered and EVERY error is a `FORBIDDEN`
  whose path ends at that field — then each refused row's `checks` is `unknown` (never `none`: the commit may well have checks) and GitHub's sentence is
  `checksDetail`, set or cleared by every successful list read; any other error, or that one beside another, fails the read as before. A refused row's
  checks are then read over REST from what a fine-grained token CAN be granted — `Actions: Read-only` and `Commit statuses: Read-only` — by
  `PullRequestsService.checksFromActions` (the first refused row alone, then the rest up to `ACTIONS_CONCURRENCY` at a time, a limit, a missing permission, a timed-out request or 20 s since the start stopping every row not yet sent, #876): the head's workflow runs, the jobs of the newest run per (workflow, event), and its combined status, tallied by
  `actionsChecks` in `latestChecks`' terms; it spends the `rest` pool and keeps its sleeps, a head with nothing on it stays `unknown` (another app's checks
  are invisible there), and `checksDetail` clears once every refused row was answered (lookout, 2026-12-04). Each head's last answer is memoised per repo
  (#709, ETag-conditional reads — [tracker.md](../../.claude/rules/tracker.md)), so a head nothing happened to answers two `304`s. Until 2026-11-02 the
  client blanked `data` on any error, so three readable repos were hidden as `forbidden`. Each row's `checks` and `checkCounts` (`{ total, failing,
  running }`) come from the same rollup's `contexts(first: 100)` nodes with every superseded run dropped (`latestChecks`): GitHub's rollup keeps every check
  run of the commit, so a run a `cancel-in-progress` group cancelled, beside the rerun that passed, read `FAILURE` and `4 of 8 failing` on a PR with four
  green checks (audit-manager#92). One check is one (app, workflow, name), and only its largest `databaseId` counts; GitHub's `pending` still stands when
  nothing listed is running, since a required check not reported yet is in no list. With more checks than one page, an unknown node kind, or a refusal
  beneath the rollup, the row falls back to GitHub's own state and its per-state tallies (`checkCounts`); `checkCounts` is `null` without a rollup or
  without tallies. A refusal whose path passes through `statusCheckRollup` (the tallies beneath it) is the same tolerated refusal: the delivered state stands
  and that row has no counts.
- `POST /api/prs/refresh` `{ repo? }` → the same `PullRequestsPayload`, with the named repo (or, unnamed, every repo the list reads, sync-off ones included)
  read regardless of its TTL (`PullRequestsService.forceRefresh`). A READ, not a write — GitHub is asked and nothing changes — but guarded like the writes.
  Order: `400` malformed `repo` · `404` a repo the PR list does not read (registry only, no GitHub call) · no token is `{ token: false, repos: [] }` · the
  reads. A repo with a read in flight is joined and not marked due, so no second read chains after it; a repo asleep in the `graphql` pool is not read
  (a `200` carrying its `rate-limited` access); every repo not forced follows `GET`'s TTL rule.
- `POST /api/prs/merge` `{ repo, number, method, headSha }` → REST `PUT /repos/{repo}/pulls/{n}/merge` with `merge_method` and `sha`; `200` `merged`, or
  `already-merged` when GitHub refused and the re-read says `MERGED`.
- `POST /api/prs/auto-merge` `{ repo, number, enable, method? }` (`method` required to enable) → the single-PR read (node id, armed state), then
  `enablePullRequestAutoMerge` / `disablePullRequestAutoMerge`; `200` `auto-merge-enabled`, `auto-merge-disabled`, or `noop` for a disarm with nothing armed,
  which sends no mutation.
- `POST /api/prs/update-branch` `{ repo, number, headSha }` → REST `PUT .../update-branch` with `expected_head_sha`; `202` `update-requested`, the update
  running on GitHub after it answers.

Each write answers `PrWriteResult { ok, outcome, pr, reread }`: `pr` is the write's own single-PR re-read, spliced into the cache, or `null` when the PR is no
longer open or the re-read failed — a failed re-read is never an error. The refusal ladder, in order: `400` a malformed body (`isRepo`, a positive integer
`number`, a `method` in `MERGE_METHODS`, a 40-lowercase-hex `headSha`, a boolean `enable`) · `404` a repo no registered project resolves to · `503` no token
· then inside the per-`<repo>#<number>` chain `409` sync off (`syncOffBlock`, verbatim) · `429` the repo asleep (this cache's sleep or the poller's
secondary one) · and GitHub's answer: REST `405`/`409`/`422` or a typed GraphQL error → `409` with GitHub's message; a `401`/`403` that is not a limit →
`502 the token lacks permission for this — <GitHub's message>`; a limit → `429`, and the repo sleeps; anything else → `502`. Every outcome but a limit
re-reads the PR. Each POST carries `SameOriginPostGuard`, and the Host allowlist admits tailnet hosts as it does for every route.

### `jira/`

The third outbound-calling module (Jira integration phase 1): a `fetch` client on Atlassian's API gateway, a poller armed while the three `BM_JIRA_*` keys are
set and the site is not `unsupported` (mentions are owed with no board at all), the per-board issue caches it fills (the second cache in this server whose age
is rendered, as `polledAt`; the Jira mentions cache is the fifth), the Jira settings repository, the ADF converter and the ticket block. Every route under
`/api/jira` — the read routes, the guarded config writes that touch only the database (boards, repos, skills, repo defaults, built-in models), the sweeps, the
mentions routes (a cached list, dismissals, reply drafts and the reply) and the three writes to Jira itself (`/issue/assign`, `/issue/transition`, and the reply
comment through `/mentions/reply`, each followed by a re-read of the issue that is spliced into every board cache holding it) — is tabled in jira.md's Routes,
with the three git reads below. Since 5a the module also owns `JiraLiveService`, the ticket–session link store (memory, written through to the `jiraLinks` and
`jiraLinkPairs` collections) behind the status payload's `live`, an issue's `session` and `GET /sessions`; the two POSTs that fill and end its links live in
`agents/`, below, because they call the dashboard. The credentials are read per call and reach no payload. → [jira.md](jira.md#routes), the full doc.

The repo/branch work (spec `2026-10-20-jira-repo-branch-design.md`) added the module's one reader of git, `refs.util.ts`, and three routes around it — all of
them reads of git, never writes ([invariants](invariants.md#the-server-never-writes-git)):

- `GET /api/jira/refs?repo=<path>&key=<KEY>` — one mapped repo's branches as of its last fetch (`JiraRepoRefs`: each branch with its local and `origin/` twin
  folded into one entry, its sync against `origin`, the tree holding it and whether it carries the key; the mapped checkout's own branch, the default base, and
  `FETCH_HEAD`'s mtime as the last fetch). 400 for a missing `repo` or a malformed key, 503 unconfigured or `database unavailable`, 400 `<repo> is not
  mapped`; a repo that cannot be read is a 200 with `available: false` and its reason — `not mounted into the board`, `does not exist` or `not a git
  repository`.
- `GET /api/jira/worktrees` — every working tree of every distinct mapped repo (`git worktree list`, the main tree flagged), as `{ worktrees, unavailable: [{
  repo, reason }] }`; the client matches branches to tickets for the cards' worktree chip and the modal's Worktrees list.
- `GET /api/jira/sessions` — every ticket–session link, live and ended, as `JiraSessionsPayload` (`{ links, reachable, rowsAt }`): each link is a `JiraLink`
  plus its derived `state` (`sessionState`, `shared/jira-sessions.ts`), the dashboard's `row` for a live one it lists (`null` for an ended one or one it does
  not list) and `stateSince`, the first time
  THIS server saw it in that state, and `folders`, `{ repo, row }`: every folder a live link's session counts for, by the folder it
  was linked with and by its row's (`sessionFolders`: the folder, those above it in the same repository, and a linked worktree's main checkout; `null` for an
  ended link), which the review gate compares with the MR's candidate repos. The links and the rows the
  reconciler last read live in `JiraLiveService`, and the one thing read beside them is each live link's `.git` files; nothing here calls Jira or the dashboard, so an
  unconfigured server answers it too (empty, `reachable: true`, no 503). `?open=1` records that a Jira page is on screen, which quickens the
  reconciler to ~15 s; the rail badge's read omits it. → [jira.md](jira.md#the-link-store)
- `POST /api/jira/repo-defaults` — `{ path, base, namePattern }`, `null` meaning unset and both `null` deleting the path's document in `jiraRepoDefaults`.
  Guard → validate (400) → configured (503) → readable (503 `database unavailable`) → mapped (400 `<path> is not mapped`) → write; no re-aim, since no sweep reads it.
- `POST /api/jira/builtin-models` — `{ builtin, model, effort }`, `builtin` one of `execute`, `context`, `review` (400 otherwise), `model` / `effort` a `MODELS` / `EFFORTS` alias
  or `null` / `''` for unset, both unset deleting the built-in's document in `jiraBuiltinModels`. Answers `{ builtin, model?, effort? }` as stored; the status payload
  carries the same pairs as `builtinModels`. Same guard order as `/skills`; no re-aim, since no sweep reads a pair. → [jira.md](jira.md#the-config-write-routes-phase-2-skills-in-5a)

`GET /api/jira/prompt` and `POST /api/agents/dispatch-jira` both take the Run's branch choice — `mode` (`new`, `continue` or `none`), `branch`, `base`,
`openMr`, `review`, `target` — through one parser, `parseBranchChoice` (`branch-choice.util.ts`), whose refusals are 400s (`mode must be new, continue or none`, `execute
needs a branch (mode new or continue)`, `branch must carry <KEY>`, …), and then one comparison with the repo's refs, `resolveWorkspace`, whose refusals are 409s
(`<branch> exists — switch to Continue`, `<branch> is checked out in the mapped checkout <repo>`). A repo the server cannot read skips the 409s; `jira.mjs
worktree` makes the same checks on the host.

### `gitlab/`

The fourth outbound-calling module (the GitLab connection, spec `2026-11-12-gitlab-connection-design.md`), and read-only toward GitLab: a `fetch` client on
`https://<BM_GITLAB_SITE>/api/v4` that refuses every redirect and pages by number, a poller armed only while `BM_GITLAB_SITE` and `BM_GITLAB_TOKEN` are set
and a repo Jira › Setup maps has its `origin` on the site, and the in-memory MR cache it fills (the fourth cache whose age is rendered, as each project's
`polledAt`). It reads the Jira `repos` mapping and one git verb, `remote get-url`; it writes one setting, the `gitlab-sync` document (its sweep interval, #527), in the database,
and owns it. Three routes:

- `GET /api/gitlab` — `GitlabPayload` (`{ status, jiraProjects, mrs }`) from memory: the Sources row's state, identity and problems, each Jira key's mapped
  GitLab projects, and every cached MR with the ticket keys it carries. Never a token, never a remote's userinfo.
  Since the CodeRabbit review work each open MR also carries `review` (`GitlabReview`, `null` when not read): the poller reads up to `GITLAB_REVIEW_PAGES`
  (3) pages of the MR's `/discussions` when a read is due and folds the threads of one bot account — `BM_GITLAB_REVIEW_BOT`, read per call, else
  `coderabbitai`.
- `POST /api/gitlab/sweep` — guarded; `arm()` then a sweep, waited for up to `GITLAB_SWEEP_WAIT_MS`: 200 `{ ok: true }`, 409 when there is nothing to poll,
  429 with `retryAt` inside a rate-limit window.
- `POST /api/gitlab/sync` — guarded; `{ interval }`, one of `SYNC_INTERVALS`' keys, else 400 `interval must be one of 15s, 1m, 5m, off`. Writes
  the `gitlab-sync` settings document by compare-and-set (`GitlabSyncRepository`; `settings/gitlab-sync.json`, `BM_GITLAB_SYNC_FILE`, is only the import's source), then `reschedule()`s the poller so the new interval takes
  effect at once; 200 `{ interval }` as read back. A lost race is a 409 `settings changed while saving — try again; nothing was written`, an unavailable database a 503, and a `gitlab-sync.json` that does not parse or is not an object refuses every write until it is fixed. Jira › Setup's `GitLab` card is
  its one caller.

A repos save reaches it through `JiraLiveService.onReposChanged`, so `gitlab/` imports `JiraModule` and never the Jira poller. `AgentsModule` imports
`GitlabModule` for the review dispatch below, which reads the cache (`findMr`, `reposFor`) and makes no GitLab call; the edge runs agents → gitlab and never
back. → [gitlab.md](gitlab.md), the full doc.

### `registry/`

Read-only view of the registry file, re-read on every request so a capture made mid-session shows up on the next fetch. `read()` answers three ways (#349):
`default` for a missing file (an empty board — nothing registered yet), `file`, and `unreadable` for an I/O error, text that is not JSON, or JSON without a
`projects` array. `GET /api/projects`, `GET /api/items` and `GET /api/trackers` turn `unreadable` into a `503` naming the file (`registryProjectsOr503`), so
the board says it is unavailable instead of drawing a broken file as "no projects"; `load()` keeps its empty projection for the internal callers.

### `agents/`

One of the four modules that call outbound, and every POST in it is guarded by content-type and origin. Since multi-dashboard its `dashboards/` folder widens
WHERE it calls — not how many modules do: home's dashboard (`BM_AGENTS_URL`) as ever, plus any remote dashboard and any remote board that
the `dashboards` settings document names (`DashboardsRepository`; `~/.backlog-manager/settings/dashboards.json` is only the first-boot import's source), each read per request with a token that is env-only. With no such document every route below is what it was:
the machine is `home`.

A route lives in `agents/` when it calls a dashboard — spawn, stop, health, usage, a remote board — whatever its URL prefix, which is why
`/api/items/abort` and `/api/dashboards/*` are here; the prefix never decides the module.

- `GET /api/agents/status` — whether dispatch is on and whether `../claude-agents-dashboard` answered.
- `GET /api/agents/sessions/:id/subagents` (#611) — one session's subagents, proxied fresh from HOME's dashboard `GET /api/sessions/:id`
  (`dashboardSessionDetail`, `agents/dashboard-sessions.util.ts`, bounded at `SESSION_DETAIL_TIMEOUT_MS`, 8 s) and cached nowhere: this server cannot read
  `~/.claude` and runs no `ps`, so the dashboard's transcript parse is the one reading. In order: an id `isSessionId` rejects is 400 `not a session id`, agents
  off is 409 `agents are off` before any fetch, the dashboard's 404 is 404 `the dashboard has no transcript for this session`, and every other failure a 502.
  Its one reader is the board's `Subagents` disclosure (a Runs item row, a Jira session card), polling every 10 s only while open.
- `POST /api/agents/plan` — this item's next step, derived from the file, plus a composed default prompt. An execute plan's and a groom plan's prompt have no
  closing clause: the finish clause is the sheet's picker, not editable text (only a capture's keeps its commit rule in the text). An execute or a groom plan
  carries `launchSurface` (`dashboard` | `desktop`) only while HOME's dashboard `/api/health` says `desktopAvailable: true`; its value is that answer's
  `launchSurfaceDefault`, `dashboard` when the dashboard sends none or one outside the two. Absent, the sheet draws no Dashboard | Desktop control.
- `POST /api/agents/dispatch` — spawns the session in that dashboard. An execute or a home groom dispatch also takes `finish` (`in-place` | `pr`, absent
  meaning in-place), `base` (a local branch, proved server-side, legal only with `pr` and required by it) and, only with `pr`, the booleans `autoMerge`, `fix`
  and, execute only, `lowRiskAutoMerge` (`fix` needs `autoMerge`; each a 400 otherwise, `autoMerge and fix apply only to finish pr` /
  `fix requires autoMerge` / `lowRiskAutoMerge applies only to execute` / `lowRiskAutoMerge applies only to finish pr`); the server appends the finish
  clause from those validated fields after the body, and a body that spells `--finish`, `--base`, `--auto-merge`, `--fix` or `--low-risk-auto-merge` is a 400.
  `finish` on a capture, or
  on a groom sent to a remote machine, is a 400. Both `dispatch` and `orchestrate` take an optional
  `machine`: absent or `home` is the launch above, byte for byte, and a remote's `name` sends it to that machine's dashboard — see "Launching on another
  machine".
  An execute or a groom dispatch also takes an optional `surface` (`dashboard` | `desktop`, claude-agents-dashboard's desktop-launch spec, decision 7),
  forwarded to the dashboard's `POST /api/spawn` as sent and absent from its body when the request has none — so a request without it spawns byte for byte as
  before. `desktop` opens the session in the Claude desktop app on this Mac instead of the dashboard's headless `claude`: anything but the two values is a 400
  (`surface must be dashboard or desktop`), as is `desktop` on a capture or with a remote `machine`, and `desktop` while home's dashboard does not say
  `desktopAvailable` is a 409. A desktop launch answers `{ surface: 'desktop' }` with **no session id** — the app mints its own — so the server writes no
  dispatch record for it: abort and the holder claim key on that id, and the session is the app's to follow and to stop. The dashboard's desktop refusals
  are relayed in plain words (`desktop.util.ts`, `desktopSpawnError`, keyed on the dashboard's own status before `5xx` collapses to `502`); any other is
  relayed verbatim, the prompt cap among them. That cap is the dashboard's 4000 characters on both surfaces, under this board's own `PROMPT_MAX` of 8000: the
  board adds no second check, and the finish clause stays the prompt's tail — an over-long prompt is refused by the dashboard, never cut here. Orchestrate,
  resume, the watchdog's resume, abort and stop never send `surface`, and a desktop answer to any of them is a `502` (`headless()`). Jira dispatch is the
  second sender, below.
- `POST /api/agents/orchestrate` — spawns a headless `/backlog-orchestrate` run for one project. The prompt is composed server-side, so a caller can influence
  which items, which modes and which base branch, and nothing else. A TRACKER project is accepted since task-47: `resolveIds` proves its ids against
  `ItemsService` rather than against a directory scan, accepts `#31` / the URN / a bare `31`, and **emits bare digits alone**, so the prompt never carries a
  `#`. A URN must name the project's own repository, compared case-insensitively, or the id is a 400 (#270) — the digits after the `#` are never read alone.
  `mergeMode: 'pr'` is accepted only for a project whose source resolves to `github`; any other project is a 400. From the lock check until the spawn answers, the
  launch is reserved in memory (#736: home's by project in `StartingRunsService`, a remote's by (machine, repo) in
  `remoteOrchestrateSpawning`, #1028), so a second orchestrate in
  that window meets the same refusal a starting entry gives; the reservation is released on every exit, and the controller's starting entry takes over from it —
  after a spawn whose outcome is unknown too ([invariants.md](invariants.md#a-spawn-whose-outcome-is-unknown-keeps-its-reservation)). The sync setting is read
  again once the reservation stands, since `POST /api/trackers/sync` looks at it.
- `POST /api/agents/resume` — re-spawns a run that crashed or was paused.
- `POST /api/agents/pause` — writes the pause request a live run reads back at its dispatch gates; `cancel: true` removes it. Either is a 409 once a stop of
  that run is on file, since a stop is final (#1027), and a 503 that changes nothing when the control file is there and cannot be read, since it may hold one.
- `POST /api/agents/stop` — writes a STOP request to the same one control file (`kind: 'stop'`) and then attempts one `/backlog-orchestrate --abort` spawn.
  Accepts a `running` run fresh or stale alike, and a `paused` one (#305) — a paused run still holds what an abort clears; the body says what landed
  (`stopRequested`) and, separately, what became of the spawn (`abortSession` / `abortRefused`), because only the first of the two is guaranteed. `cancel: true`
  is a 409 (bug-53): a stop cannot be withdrawn — the spawn has already
  been awaited by the time one could arrive — and ignoring the flag instead would read an old client's `Cancel stop` as a second stop. On a tracker project
  it also sweeps `orchestrator:queued` off every never-claimed queue item, after the stop is on file and before the spawn; a refused removal is listed in an
  optional `unqueueFailed` (ids as `run.json` spells them) and never fails the stop — the spawned `--abort` repeats the sweep, and when `abortRefused` says none
  was spawned the board names those ids instead (#883). The sweep is held to a 5 s budget (`UNQUEUE_BUDGET_MS`), so the spawn waits at most that long whatever
  the queue's length; an id not confirmed in time is reported in `unqueueFailed` like a refused one. An absent `unqueueFailed` is not proof that every label is
  gone: a claimed item is never asked about, and neither is anything in a project the server has no item writer for.
- `POST /api/agents/dispatch-jira` — a Jira ticket's Run (`jira-agents.controller.ts` → `JiraDispatchService.dispatch`): reserve the key in the link store,
  optionally assign and transition in Jira, then spawn a session in the mapped repository. The action is a pick from the body, never derived (`execute`,
  `context`, `review`, `reply` or `{ skill: <id> }`); the prompt is composed server-side unless the body carries the launch sheet's edited `prompt` (at most 4
  000, else a 400 before any write); the branch choice is the one above, checked before anything is reserved or written; `surface` is item dispatch's. A failure
  after a Jira write says the write stands. → [jira.md](jira.md#post-apiagentsdispatch-jira), [the review action](jira.md#the-review-action)
- `POST /api/agents/jira-stop` `{ key, sessionId }` — stops ONE live session of the key through the dashboard (`session-stop.util.ts`, shared with the item
  abort) and ends its link as `stopped`; a ticket can hold several, so a bare key is a 400, and an id that is not a live link of the key a 409. Never calls
  Jira. → [jira.md](jira.md#post-apiagentsjira-stop)
- `POST /api/agents/jira-link` `{ key, sessionId }` and `POST /api/agents/jira-unlink` `{ key, sessionId }` — the `jira` skill's `/jira link` and `/jira unlink`
  (`JiraDispatchService.link` / `unlink`): a `manual` link (`{ ok: true, linked: 'added' | 'exists' }`) after one issue read and the dashboard's one-session
  row, and its removal, which suppresses the pair so detection never re-adds it. Unlink calls nothing and is not gated by dispatch. →
  [jira.md](jira.md#post-apiagentsjira-link-and-jira-unlink)
- `POST /api/agents/jira-open-desktop` `{ sessionId }` — Open in Desktop for a dashboard-surface session: the dashboard's own guarded hand-over, its status and
  `{ error }` passed through unchanged; 400 `invalid session id`, 409 when dispatch is off, 502 for an unreachable dashboard or a 200 that does not say
  `surface: 'desktop'`. No key, and Jira is never called. → [jira.md](jira.md#post-apiagentsjira-open-desktop)
- `POST /api/agents/dispatch-pr-resolve` `{ repo, number }` — the board's Resolve conflicts (`pr-resolve.controller.ts` → `PrResolveService.dispatch`), behind
  `SameOriginPostGuard`. Nothing else is read: the trigger `/backlog-manager:pr-resolve <repo>#<n>` is composed from a fresh one-PR read
  (`PullRequestsService.readOne`) and the PR's lock file, never the body. The ladder, each refusal an `{ error }`: 400 malformed body; 404 / 409 from
  `projectFor` (a repo no registered GitHub project has, sync off); the dashboard gate's own sentence (409, or 502 when dispatch is on and the dashboard is
  unreachable); the read's 503 / 429 / 502; 409 not open (closed, merged, not found), a fork, mergeability still computing, or no conflicts; then one
  synchronous reservation in the in-memory live map (409 `a resolve of <repo>#<n> is already running`); then the lock file — none is the plain trigger, a
  lock whose owner the dashboard still reports a process for, `processLive` or a `stopState` (or younger than the 120 s grace, or an unreachable dashboard) is that same 409, a dead owner
  adds `--reclaim <id>`, a lock with no session id refuses for 3 hours. It spawns at the repo's FIRST registered project, default model and effort, and answers
  201 `{ sessionId }`; every refusal after the reservation, and a spawn that started nothing, drops it first; one whose outcome is unknown keeps it for
  15 minutes.
- `GET /api/agents/pr-resolve` — `{ resolves: PrResolveState[] }`: every PR with a live entry (memory only, lost on restart on purpose) or an outcome file
  under `~/.backlog-manager/pr-resolve/` (the skill's tool is its one writer; `$BM_PR_RESOLVE_HOME` overrides the home). An entry is dropped when an outcome
  file carries its session id, and past the 120 s grace when the dashboard's one-session row says it is not live; a lookup that throws counts as live. The
  lookups run in parallel, and a file that is not a key or fails validation is skipped. The client joins this to `GET /api/prs` by `repo#number` and head SHA.
- `POST /api/agents/dispatch-resolve-parked` `{ project, runId }` — the board's Resolve parked on an ended run (`resolve-parked.controller.ts` →
  `ResolveParkedService.dispatch`), behind `SameOriginPostGuard`. Nothing else is read: the trigger `/backlog-manager:backlog-resolve --run <runId>` is composed
  from the run file and the project's lock. The ladder, each refusal an `{ error }`: 400 malformed body; 404 `no run <runId> for this project` (an unregistered
  project gets the same sentence); 409 a run that has not ended, a project that is not GitHub-backed, sync off, a run live or starting in the project; the
  dashboard gate's own sentence (409, or 502 when dispatch is on and the dashboard is unreachable); 409 `no parked item is left in this run`; then one
  synchronous reservation per PROJECT (409 `parked items of this project are already being resolved`); then the lock, as for `dispatch-pr-resolve`: a live owner
  is that same 409, a dead one adds `--reclaim <id>`, one that names no session refuses for 3 hours. 503 when the registry or the database cannot answer. It
  spawns in the project's main checkout with `permissionMode: auto`, remote control ON (the session asks its questions in one round) and the default model and
  effort, and answers 201 `{ sessionId }`. A spawn that started nothing drops the reservation; one whose outcome is unknown keeps it for 15 minutes, or takes
  the session id from the lock the session wrote.
- `GET /api/agents/resolve-parked` — `{ runs: ResolveParkedRun[] }`, always a 200: every ended run on this machine, archived ones included, of a registered
  GitHub-backed project that has a parked item no later run took over. Each item carries its reason (from the newest run that recorded a branch for it), a
  `hint` of what a session would do first, and what became of it: `counts` is false once its issue is closed or a pull request for it is open, read from the
  tracker poller's cache, and an item that cache does not know counts. A pull request the session recorded for the item is asked about by its own number too
  (`pullOpen`): the run's own names no issue. `live` is the session working on the run, `null` when none is; its `sessionId` is `null`
  while it starts. `state`, `note`, `loop` and `loops` come from the skill's progress file under `~/.backlog-manager/resolve-parked/`
  (`$BM_RESOLVE_PARKED_HOME`), which this server only reads. A registry that cannot be read hides no run.
- `POST /api/agents/dispatch-groom` `{ project, ids, permissionMode, model?, effort?, machine?, remoteControl }` — one session that grooms every item in `ids`,
  one after the other (`groom-groups.controller.ts` → `GroomGroupsService` → `AgentsService.launchGroom`), behind `SameOriginPostGuard`. An action, a prompt or a
  finish in the body is never read: the next step is derived per item, and the prompt is composed from the ids, which the server first proves against its own
  items. 400 for a malformed body, a repeated id or an id that is not an item of the project; the single launch's machine and dashboard refusals; then every
  item goes through the single launch's own checks, and one refused item refuses the group with a 409 `{ error, refused: [{ id, reason }] }` naming all of
  them. A files project takes one group at a time (409), because its sessions share a working tree. The session works the items in the order `orderByPaths`
  gives, items citing the same file next to each other, and is sent one-shot. 201 `{ sessionId }`.
- `GET /api/agents/groom-groups` — `{ groups: GroomGroup[] }`, newest first and always a 200: the groups this server started, from memory, brought level first
  with their items and with one session row per running group. An item is `done` once its next step is no longer a groom or the project no longer lists it,
  `in-progress` while a live claim or a `started:` stamp is on it, `queued` until then, and `left` when the session ended without finishing it. What cannot be
  read stays as it was last known. An ended group is dropped once it has nothing left and no stamp to clear. `phase` is `unsure`, with the reason in `note`,
  for a launch nobody answered for (`may-have-started`) and for a running group whose machine was taken out of Settings (`machine-gone`), which runs on once
  that machine is configured again; either ends 15 minutes after its last change with nothing in progress.
- `POST /api/agents/groom-stop`, `groom-dismiss` and `groom-finish`, each `{ groupId }` behind `SameOriginPostGuard`; 404 for a group this server does not have.
  **Stop** ends the group's session and releases the claim it holds, through `POST /api/items/abort`'s own service and proofs, and answers
  `{ stopped, released }`; 409 for a group that ended or whose launch was never vouched for, with sync off, with agents off, and for a machine no longer
  configured. **Dismiss** forgets a group and frees its queued items; 409 while its session runs. **Finish** starts one more session on the items an ended
  group left, on the group's own machine, permission mode, model and effort, with remote control always on and not one-shot, since its person is there to
  answer. An item that can no longer be groomed is dropped with its reason instead of refusing the rest: `{ sessionId, dropped }`, `sessionId: null` when none
  could be.
- `GET /api/agents/watchdog`, `POST /api/agents/watchdog/config` — the run watchdog's live state, read out of this process's own memory and the `watchdog` settings document it
  owns, plus the four server-side knobs behind it.
- `GET /api/agents/merge-check` — a local, read-only look at whether a project's Claude Code settings allow every `git merge` command a run issues, judged over
  the union of `settings.local.json`, `settings.json` and `~/.claude/settings.json`, as Claude Code itself reads them. `missing` names the recommended
  rules none of them grants yet, and `blocked` the `deny` and `ask` rules that match one of those commands: either beats every allow rule, so one is enough for
  `covered: false` (#1027). An answer with no `blocked` key is a server from before that, which read the allow rules alone; the client carries it as `null`.
  `unread` names each of the three files the server could not read, because the rest of the answer then speaks for the other files only: in the Docker stack
  that is always `~/.claude/settings.json`, which is not mounted (the directory holds Claude Code's credentials), and any file behind a symlink that leads
  out of the mounts.
- `GET /api/agents/branches?project=` — that project's local branch names, for the Orchestrate sheet's base picker. Read per request, cached nowhere, and
  deliberately not annotated with which tree holds which branch: the sheet needs names, and where a branch is checked out is a question the run answers at merge
  time. Only names matching `BASE_BRANCH_SHAPE` (letters, digits, `.` `_` `/` `-`) are listed — every route that proves a base 400s anything else before git
  is asked, because the base ends up unquoted in the driver's shell commands (#343).

#### `agents/dashboards/` — the machine list and where a launch goes

`GET /api/dashboards` answers the `DashboardsView`: home's presentation and every remote (`name`, `url`, `bmUrl`, `host`, optional `account`, `models`,
`efforts`, and `enabled`), the prefer `order`, the `strategy` and `threshold`, a `source` of `file` or `default` (no document), and per machine
`tokenSet` and `tokenVar` — never a token; `home.machine` is this server's `BM_MACHINE_NAME` (trimmed, `null` when blank), which the PRs page matches a PR's origin stamp against; the read answers 503 while the database is unavailable. Five POSTs edit it, each behind `SameOriginPostGuard`, each answering the fresh view, and each a `503` while the database is unavailable (and a `409` when a lost race repeats): `/api/dashboards/entries` (add or replace an entry), `/entries/delete`, `/entries/enabled` (switch an entry off or on), `/home` (home's label, account, models and efforts) and
`/settings` (order, strategy, threshold). An entry may leave `bmUrl` and `host` blank, and the server stores their defaults — `http://<url's host>:5177`
(`defaultBoardUrl`, `shared/agent.ts`) and the entry's name. A malformed body is a `400`, an unknown entry to delete a `404`. Each entry is marked `local`
when its `url` is Home's own dashboard (`isThisMachine`, `shared/local-dashboard.ts`), and carries `accountId`, its pick, `null` for none and always for a
remote. A local entry is this machine with another account: it launches by Home's path with its own `account`, its offers are judged like Home's, its health
is Home's, and `/entries` takes `accountId` on it by `/home`'s rules below, plus `400 a dashboard on this machine picks its account; it takes no account text`;
`accountId` on any other entry is `400 accountId is only for an entry on this machine's dashboard`. The file's rules are in
[invariants.md](invariants.md#the-dashboards-setting-has-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced).

`POST /api/dashboards/entries/enabled` with `{ name, enabled }` switches one entry off or on and makes no outbound call. An entry that is off is never contacted
by the offers, the machines read or a launch, so a machine that is down costs none of them its timeout; it keeps everything stored on it, its place in the order
and its slot under the cap. Writing the state it already has is a `200`. The refusals: `400 bad body`, `400 name must be a string`, `400 enabled must be true or
false`, `404 no dashboard named "<name>"`. It is the only way to change the state: `/entries` ignores an `enabled` it is sent and keeps the stored one, so saving
an edit never switches a machine back on. A launch that names a machine that is off is a `409 <label> is turned off in Settings › Dashboards`; stopping and
releasing work already running there goes through as before. Home has no such switch — `BM_AGENTS` is Home's.

`GET /api/dashboards/accounts` answers `HomeAccounts { accounts, defaultId }` — the Claude accounts the home dashboard knows, for the Home sheet's select, each
`{ id, name, plan, signedIn, fiveHourPct, weekPct }` and nothing else the dashboard sends: no e-mail, no folder, no URL. Read-only, unguarded, held to 5 s,
cached nowhere and always a `200`; `accounts` is `null` for BM_AGENTS off, a dashboard that does not answer and one too old to have `GET /api/accounts`, and the
sheet draws its text field for all three.

`POST /api/dashboards/home` with an `accountId` picks the account every home launch from this board runs on, and `accountId: null` goes back to the dashboard's
default. The id is proved against that list before the write, and the account's name is stored as `account` beside it. The refusals: `400 unknown account`, `400
<name> has no login on this machine`, `400 send account or accountId, not both`, and `502 cannot check the account: the dashboard did not answer`. A body with
no `accountId` asks the dashboard nothing, so a label or model edit saves while it is down; one that carries `account` clears the id. A home launch then sends
the id as `account`, and one the dashboard refuses for that account is a `409 <name>: <the dashboard's sentence>`, never retried without it. A dashboard from
before accounts ignores the key and runs the launch on its own login.

`GET /api/dashboards/offers?project=<abs path>` answers which machines can run that project — of those that are switched on — in prefer order, each with `offered` (and, when not, the one
reason), its usage, what it can run — the models, the efforts and `maxPermission`, the highest permission mode its dashboard allows, `null` when it is not
offered or named none — and its `url` — a remote's dashboard address, for the link to a session launched there; `null` for home and every local
entry, whose link is the browser's own `linkBase` — plus the `suggestion` among the offered ones. It is a `200` once the query is well formed — a
machine that cannot be reached is an answer, never an error — except that it answers 503 while the dashboards store is unavailable (or a refused import's copy). A setup with no other entry gets home alone with no usage fetched; a files project gets home and every local entry, with usage read once there are two. Otherwise every machine is judged at
once, and a remote is offered only if its dashboard answers, its board (`GET <bmUrl>/api/projects`, no `Authorization`) lists the same GitHub repo — identity is
`owner/name`, never a disk path — with sync on, and that dashboard lists the project's path on its own disk. Usage comes from the dashboard's own `account` and
`usage/profile` routes — for a picked home account, from its entry in `GET /api/accounts` and `usage/profile?account=<id>` — cached 60 s per dashboard and
account and read as none once older than ten minutes; the suggestion never picks on usage a machine does not have.

`GET /api/dashboards/usage` answers `{ usage: HomeUsageReading | null }` — home's five-hour window (`{ fiveHour: { pct, resetsAt }, fetchedAt }`) for
`tick.mjs`'s usage cap (gate 3d, [skills.md](skills.md)). Read-only, unguarded and always a `200`; `usage` is `null` for BM_AGENTS off, an unreachable home, a
stale reading and a `resetsAt` at or before now, and the body is wrapped because Nest sends a bare `null` as an empty body. `?account=<id>` asks about one
Claude account, the one the calling tick runs on; without it the answer is the dashboard's default, never this board's pick. An id that is malformed or not on
the dashboard's list is `null`; a dashboard with no account list has one account, so its default is the answer.

`GET /api/dashboards/machines` answers `MachinesStatus { machines: MachineStatus[] }` — each machine's health (`enabled`, `reachable`, `remoteAnswer`,
`spawnAvailable`, `spawnMaxPermission`, and `error` when the probe failed) plus its `usage` and `usageAgeMs` — for Settings › Dashboards, which has no project
to ask the offers about. Home first, then the entries that are on in stored order — one that is off is not asked and is not in the answer; read-only and unguarded, and a `200` because an
unreachable machine is `reachable: false` with its error, never an error — but it answers 503 while the dashboards store is unavailable (or a refused import's copy). It carries no URL and no token: a `MachineStatus` is built field by field. Each
machine is asked `GET /api/health` only (never `/api/configs`, so a remote's dot never depends on a project) within home's 4 s budget or a remote's 5 s, and its
usage — the same 60 s cache the offers share, 5 s budget — only when that answer says `enabled && reachable`, so `BM_AGENTS` off makes no outbound call at all,
home included. Machines are asked in parallel and health-then-usage within one, so the worst case is about 10 s for a remote. Unlike the offers, home's usage is
read under a `default` source as well, since the page draws home's meters either way.

##### Launching on another machine

A remote launch is for a GitHub tracker project only (a files project is a `400`) and goes to the dashboard of the machine named in `machine`: an id the file no
longer holds is a `400` (`unknown machine`), `finish` and `mergeMode` are held to `pr` (absent means `pr`, another value is a `400`), `model` and `effort` must
be on that machine's list (else `400`; no model sent means `DEFAULT_MODEL` if it is listed, else the first listed), the offer is judged again at launch time,
and the session starts at the project's path on THAT machine, read from its board (`OffersService.judge`, which asks that machine alone and never for its
usage). The `409`s, in the order a launch meets them: `<id> is already starting on <label>`, `<project> is already starting on <label>`, `a run of <repo> is
live on <label>` and `<label> is not offered for <project>: <reason>`; and, on any machine, `<id> is already starting` for a second launch of an item whose
first still waits for its spawn. A remote run never blocks a local one, and a live remote run blocks only a second orchestrate to the same machine. A launch is
remembered in `RemoteStartingService` (see `orchestrator/`) until that machine shows it landed: a card dispatch, once a claim by its host newer than the launch
is on the item, released or not (a capture is never remembered); an orchestrate, once a run on its host shows.

`POST /api/items/abort` routes by where the work is: a dispatch record names its machine and the stop goes to that dashboard; with no record, a claim whose
`host` equals a configured remote's `host` stops there; otherwise the stop is today's, checked against `BM_MACHINE_NAME`. Either way the release follows the
stop — save that without a record a remote's `no live session` 404 is not enough (#862), because its dashboard answers the same for a session somebody started at
that machine's terminal: its `GET /api/sessions/:id/row` must then report the holder as neither `working` nor `question`, or the abort is a `409` naming the
machine (a `502` when the row cannot be read) and the claim stays. When several dashboards carry that `host` — Home among them when it is this server's own
`BM_MACHINE_NAME` — every one is asked to stop the session, and the claim is released only once one stopped it or every one reports it not running (#877). A
record whose machine has since left the file is a `409` (`<id> was dispatched to <machine>, which is no longer configured`). `resume`, `pause` and
the run `stop` stay home-only: they act on a run file, and a remote run has none here — the board draws a remote run read-only.

Every new outbound read — the offers' dashboard and board reads, usage, home's account list, and a remote's status — is held to 5 s. Home keeps its 4 s health
and 15 s management
reads, and every spawn and stop keeps 10 s.

`BM_AGENTS` off turns away `dispatch`, `dispatch-jira`, `dispatch-pr-resolve`, `dispatch-resolve-parked`, `dispatch-groom`, `groom-finish`, `orchestrate` and
`resume` — the routes that spawn something (`groom-stop` answers a 409 of its own, since nothing here can then stop a session; `jira-stop`,
`jira-link` and `jira-open-desktop` answer 409 with the same sentence, `sessions/:id/subagents` a 409 `agents are off`; `jira-unlink` calls nothing and is
not gated). `status` exists to report that gate, so it answers either
way, and `pause`, `watchdog`, `watchdog/config` and `merge-check` never call the dashboard at all: two read this process's own state, one writes the
`watchdog` settings document in MongoDB (503 while the database is down), one looks at local git. `pause` being independent of the switch is deliberate rather
than incidental — a pause is a fact on this machine's own
disk about a run that is already going, so gating it would mean a run started while dispatch was on could never be stopped after somebody turned it off.

The run watchdog lives here too (`watchdog.service.ts`), armed only while some `run.json` says `running`.

### `orchestrator/`

A read-only view of the orchestrator's run-state directory:

- `GET /api/orchestrator/runs` — every project's current `run.json`, re-read fresh on every request, which is what lets the board watch a run's heartbeat live;
  plus the runs this server has itself just asked for and whose run file does not exist yet (`starting`); plus, in a separate `remote` array (task-48), the
  runs other machines drove on a tracker project, derived from the poller's cached claim comments by `remote-runs.service.ts` — never members of `runs`, so
  this machine's lock and watchdog never see them, and dropped whenever a local run file carries the same `runId`. A third array, `remoteStarting`, holds the
  launches this server sent to a remote dashboard that no claim shows yet (below); like `starting`, it is in memory only and is never a member of `runs`.
  Beside the arrays, `usageHold` (#628) is a Claude usage-limit hold or `null`, so the Runs page can say why nothing is being resumed: `combineHolds` over the
  hold files `orchestrate.mjs` writes and the meter half the watchdog sweep stored, for the account new launches run on (the pick, else the dashboard's default
  as the sweep last read it; every account when neither is known). When that account is free, it is the hold the last sweep kept a crashed run back for on
  another account, if there is one.
- `GET /api/orchestrator/archive` — every run a project has ever produced, current and archived alike, read without holding the event loop: `run.json` fresh per
  request, each archived `runs/*.json` parsed once per `(mtimeMs, size)` and `stat`ed per request (#761).
  Project dirs under `orchHome()` are found by directory type (`projectDirNames`), so the `usage-hold*.json` files beside them and their temp files are never
  read as a project.
- `GET /api/orchestrator/archive/run` — one run file, tails included, gated by an id pattern and an allowlist built the same way item bodies are.

A damaged entry never gets a plausible run refused: these routes hand every local run on through `sanitizeRun` (#349, #885). Plausible means valid JSON with a
text `runId`, `project`, `status` and `updatedAt` and a `queue` array (`isPlausibleRun`); a file short of that is skipped, logged once (#934), and `/archive/run`
answers 404 for it. In a plausible run:

- a queue item without a text `id` and `stage` is dropped;
- `title`, `stageAt`, `fixLoops`, `verification`, `questions` and the run's `attention` get a default when absent or malformed, and a malformed member of one
  is dropped alone;
- `usage` and `assumptions` lose their malformed members, and those two, `branch`, `sessionId`, `startedAt` and `unpausedAt` are left out when the value itself
  is malformed. Absent, they stay absent, because absent means "not recorded" and an empty list would mean "recorded, empty";
- an `attention` entry without a text `id` and `kind` is dropped. One short only of its `detail` stays and says `no readable detail in the run file`, because
  the entry can be the only sign on the page that a person is wanted;
- the merge fields, `base`, `prTarget`, `prUrl`, `fixLoopLimit` and `reviewConfig` are resolved by `sanitizeMergeFields`; a run without a usable `fixLoopLimit`
  reads as 2, the two loops every run had before the limit could be picked.

The other fields pass through unchecked, because no page prints or walks them. So a damaged entry costs itself, and not the other runs on the page.

`orchestrate.mjs` is that directory's only writer; this module never writes it, and caches nothing in it but `archive()`'s parse memo of archived run files. Beside those endpoints sit three pieces of state this module
owns: `watchdog-state.service.ts` (in memory — what the watchdog did, annotated onto `/api/orchestrator/runs` as `watchdog` on crashed runs only),
`remote-starting.service.ts` (in memory — a launch sent to a remote machine's dashboard — a card dispatch keyed by (project, item), blocking that item on every
machine, a remote orchestrate keyed by (repo, machine), so by every checkout of it, blocking only a second one to that machine — surfaced as `remoteStarting` and NEVER in `starting`,
because `starting` blocks home's own lock and a remote launch must block none of it; it clears on a claim by the host above the floor recorded at mark time
and made since the launch was sent (live or released), on a remote run of that repo on
that host starting at or after `requestedAt`, or past `RUN_STALE_MS`, and is swept whenever the payload is read), `remote-runs.service.ts` with its pure half
`remote-runs.util.ts` (no state at all — other machines' runs, re-derived per request from the poller's cached
claim comments into the payload's separate `remote` array, each item's verification keeping only its last entry's `tail`, `lastTailOnly`, #761 — a current driver publishes no output, #1030), `starting-runs.service.ts` (in memory — a spawn this server itself requested, surfaced as the payload's separate `starting` array so a board-started run is
visible before `init` writes a run file), and the one file it genuinely writes here: `pause-control.util.ts` — the pause request `orchestrate.mjs` reads back at its two dispatch gates, the one
server → tool file addressed to a single run (`settings/tick.json`, `review.json` and `headless.json` travel the same way as standing
settings; the watchdog's own settings, `watchdog-config.repository.ts`, are a database document).
The tracker sync intervals (#17, now in the database) are written through `tracker-sync.controller.ts` here and owned by `tracker/tracker-sync.repository.ts` — see
"Each repo on its own interval" under `tracker/` for why the route lives in this module.

### `hub/` — Hub widgets

`/api/hub/widgets` serves Lookout's widget catalog contract v1 through the `lookout-widgets` package (#249): `hub.controller.ts` hands every method and path
under that prefix to the package's handler, which owns the contract's routing and answers 404 for anything not declared. `hub-widgets.ts` declares four tiles,
`open-total` and `projects` opening `/`, since #328 the `run` tile `/?section=runs&runs=history` and the `prs` tile `/?section=github&github=prs` —
deep links `client/src/lib/deep-link.ts` reads,
because the client has no URL routing and otherwise opens on whatever section localStorage holds:

- **`open-total`** (stat, 60 s) — open bugs plus open tasks across every registered project; `warn` while any bug is open. Ideas and refactors are not work
  until promoted.
- **`projects`** (list, 60 s) — one row per registered project, keyed by path, its non-zero open sections as the subtitle; a missing store is `error`, an
  unsupported source `warn`.
- **`run`** (status, 15 s) — this machine's run files reduced to one state, worst wins: crashed, then paused or needing a person, then running. A finished run
  is `idle`. `remote` is ignored, the posture the watchdog takes. `lines` gives each non-idle run one line, worst first (ties in run order): its project,
  `<finished>/<worked>` (queue items past every claimed stage, over the items the run worked), then `· N not run` when it let any go unworked (`ungroomed`,
  `skipped` — counted in neither number, so four ungroomed items and one in flight read `0/1 · 4 not run`, not `4/5`), and that run's own state. No `detail`.
- **`prs`** (status, 60 s) — open PRs per GitHub repo, from `PullRequestsService.list()`: one line per repo with at least one, highest count first (ties in
  registry order), labelled by short name unless two lines share it; each line coloured by its own count (1 `ok`, 2-3 `warn`, 4+ `error`) and the headline
  `<n> open` by the worst line, `no open PRs` (`idle`) when none. `forbidden` and `not-found` repos are left out; no counted repo ever read is `warn`
  `cannot read PRs` with the first `detail`; no token or no GitHub repo is `idle`. Counts `total`, not the 100 rows a read holds.

Read-only by construction: no widget declares an action, so every POST is the package's 404. The package does no authentication and Lookout's POST carries no
`Origin`, so an action could not pass the guard every other POST here carries — that is why there are none, not an omission. `hub.module.ts` reads
`OrchestratorService.runs()`, the pure read, never `OrchestratorController.runs()`, so a hub poll neither arms the watchdog nor sweeps starting entries. It reads PRs through `PullRequestsService.list()`, which is NOT pure: it re-reads
from GitHub any repo older than `PR_TTL_MS`, so while a Lookout client is connected the `prs` tile costs one GraphQL query per registered repo per minute —
the same one a board tab's poll would spend, shared through the TTL and the in-flight read. A peek at the cache would leave the tile empty whenever no board
tab is open; a read slower than Lookout's 5 s fetch bound is a failed fetch there, and lands in the cache for the next poll.

The package declares its types only through `package.json#exports`, which this repo's `moduleResolution: "node"` ignores. `hub/lookout-widgets.d.ts` is an
ambient shim that re-exports the dist types; `compilerOptions.paths` was the other option, and is wrong here because `nest build` rewrites any import matching a
`paths` entry into a relative path to the mapped file — a `.d.ts`, at runtime. The shim's header has the detail.

### `releases/` — this app's own versions

`GET /api/releases` answers `{ current, releases }` (`shared/types.ts`'s `ReleasesResponse`) from the annotated `vX.Y.Z` tags in this server's own checkout —
the ones the release workflow cuts (docs/workflows/ci.md §Releases) — for the side rail's version chip and its What's new drawer. Read-only, git only — not an
outbound-calling module: four `runGit` reads and nothing else. The root is `BM_RELEASES_ROOT` when set (the test seam), else the first ancestor of the server's
own files holding a `.git` entry, never `process.cwd()`.

The read is release-kit's memoised `createReleasesReader` (spec D3 of release-kit's `docs/superpowers/specs/2026-10-18-shared-releases-ui-design.md`) handed
`runGit` as its git port, so every launch is async and bounded at 10 s; every failure is a shape, never a status, and the memo is keyed by HEAD and the mtimes
of `packed-refs` and `refs/tags` under the common git dir. The port, the root, the failure shapes and the memo are in
[releases.md](releases.md#get-apireleases).

### `tick/` — the tick breaker's board

`GET /api/ticks` answers `{ config, projects }` (`shared/types.ts`'s `TicksPayload`). It reads `$BM_TICK_HOME` (else `~/.backlog-manager/tick/`) fresh on every
call and caches nothing, and it writes nothing there: the tick home's one writer is `skills/backlog-tick/tools/tick.mjs`. One row per project directory; the
name is the directory's `decodeURIComponent` (the project's absolute main-checkout path), and a directory whose name does not decode, decodes to a relative path
or does not re-encode to itself is skipped rather than failing the list. A row is `{ root, name, streak, halted, haltedSince?, resetAt?, lock, recent, lastDecide?,
error? }`
— `name` is the registry's, else the path's basename; `lock` is the lock file's `{ kind, id, host, at }` or `null`; `recent` is `state.json`'s records newest
first; `lastDecide` (#367) is `last-decide.json`'s `{ at, verdict, caps: { openPrs, maxPrs, planReview, maxPlans } }`, rebuilt field by field and absent when
the file is missing or any field is the wrong shape — it rides on an errored row too, since it is a separate file; `error` is set, with `recent` empty, when
`state.json` exists and cannot be read. `streak`, `halted` and `haltedSince` come from `streakOf` in
`tick-breaker.util.ts`, the server's copy of the rule `tick.mjs decide` applies, and `config` is
`{ haltAfter, maxPlans, maxPrs, lowRiskAutoMerge, maxUsage, maxPoints, source: 'file' | 'default' | 'unreadable', error? }` — `maxUsage` is an integer 1–100
or `null` (off) and `maxPoints` one of `1, 2, 3, 5, 8, 13` or `null` (off); `unreadable` reports `haltAfter` 3, the caps 3 and 2, `lowRiskAutoMerge` false, and
`maxUsage` and `maxPoints` `null` for display only. `tick/` is not an
outbound-calling module: files only, no network.

Two POSTs, both behind `SameOriginPostGuard` (content-type and origin, like every agents POST) and the only writes this module makes. `POST /api/ticks/config`
takes any non-empty subset of `{ haltAfter, maxPlans, maxPrs, lowRiskAutoMerge, maxUsage, maxPoints }` — a bad value is a `400` naming the key, a body naming
none of them is `400 nothing to set`, unknown keys are ignored, the three integers clamp to `TICK_HALT_LIMITS` / `TICK_CAP_LIMITS` (1–10) and neither `maxUsage`
(an integer 1–100 or `null`) nor `maxPoints` (a score on the scale or `null`) ever does — leaves the keys it was not sent as they are on file, and answers the
new `TicksPayload`. `POST /api/ticks/reset` `{ project }` is a `400`
for anything but an absolute-path string, a `404` when the tick home has no directory for it, and otherwise stamps `resetAt[project] = max(now, the newest
parseable at in its recent)` into `settings/tick.json` and answers the new payload; it is allowed in every state and touches no lock. Both are a `409` naming
the file when `tick.json` exists and cannot be read — `TickFileUnreadable`, thrown before any write, so the file is left byte-identical. The write itself goes
through `writeJsonAtomic`, with `resetAt` merged key by key; the validation rules are in [tick.md](../../.claude/rules/tick.md), and the invariants are
[`tick.json`'s](invariants.md#tickjson-has-exactly-one-writer-the-server-and-a-file-that-cannot-be-read-is-never-replaced) and [the
halt's](invariants.md#a-tick-halt-is-derived-from-the-records-and-the-reset-time-never-stored-and-only-a-persons-reset-clears-it).

### `settings/` — the shared time zone and table columns

`GET /api/settings/timezone` answers `{ timeZone }` (`shared/types.ts`'s `TimeZoneSetting`) — the IANA zone every device draws the board in (#241), or `null`
when nobody has chosen one and each browser keeps its own. It reads the `timezone` settings document (`TimeZoneRepository`; `~/.backlog-manager/settings/timezone.json`, `$BM_TIMEZONE_FILE`, is only the first-boot import's source) fresh on
every call and caches nothing; every way the document can fail to name a zone — absent, not an object, an id the platform rejects — reads as `null`, and while
the database is unavailable the read answers 503. The default is `null` and NOT this host's zone: the API runs in a container whose zone is `UTC` unless `TZ` is
set, so defaulting to it would move every reading by hours for a person who never opened Settings.

`POST /api/settings/timezone` `{ timeZone }` is behind `SameOriginPostGuard` and is the setting's one writer (`TimeZoneRepository.write`, a compare-and-set). A zone the
platform accepts is canonicalised through `Intl.DateTimeFormat`'s `resolvedOptions()` — `etc/utc` is written and answered as `UTC` — `null` unsets it, and
anything else (an unknown id, a non-string, a missing key, a non-object body) is a `400`, nothing written. Unlike `tick.json` and the Jira settings, a
`timezone.json` that does not parse is recorded `bad` at import and the zone starts unset: it holds one value and the write replaces that value whole, so there is nothing in it a write could lose. The
server never formats or buckets a date itself; every reading is the client's (`client/src/lib/time-zone.ts`). Not an outbound-calling module.

`GET /api/settings/table-columns` answers the whole saved value, `{ [tableId]: { [column]: px } }` (`shared/table-columns.ts`'s `TableColumnsValue`) — the
widths every device draws the board's resizable tables at. It is a decoration read: `{}` when nothing is stored and also while the database is unavailable, so a
table keeps its default widths instead of failing; a non-database failure is logged once until the next good read. The document is the `table-columns` settings
document (`TableColumnsRepository`; `~/.backlog-manager/settings/table-columns.json`, `$BM_TABLE_COLUMNS_FILE`, is only the first-boot import's source),
returned as stored. `POST /api/settings/table-columns` `{ tableId, widths }` is behind `SameOriginPostGuard` and the document's one writer (`writeTable`, a
compare-and-set whose merge re-applies to the winner's document, so two tables saved from two devices both survive). `widths: null` resets that table, a valid
body answers `200` with the whole value, and anything `parseTableColumnsBody` refuses (an unknown table, or widths that do not name exactly the table's columns
as whole pixels between each floor and 1200) is a `400 { error: 'invalid table columns' }` with nothing written. The client's `readEntry` repairs a hand-edited
stored value, so the server never second-guesses it beyond "is it an object".

### `settings/` — the reviewer

`GET /api/settings/review` answers the `ReviewConfig` in force (`shared/types.ts`'s `ReviewSetting`): which model and effort review a change — `mode` `same`
(one pair for every group) or `split` (groups above `smallMaxLines` changed lines to the `big` pair, the rest to `small`), all three pairs always stored so a
mode switch loses nothing, and, optionally, `maxGroups`: the most group reviewers one review may run, in either mode. It reads
`~/.backlog-manager/settings/review.json` (`$BM_REVIEW_FILE` to override) fresh on every call through `readReview`, which
never throws: a missing file is the defaults (`DEFAULT_REVIEW_CONFIG`, `shared/agent.ts`), and a file that exists but cannot be read, does not parse or fails
`parseReviewConfig` is the defaults plus `fileError: true`, so the Settings card can say the file is being ignored. The server is not the file's only reader:
`skills/backlog-review/tools/review.mjs` reads the same path, honouring the same `$BM_REVIEW_FILE`, whenever a `scope` is handed no `--review-*` flag and no
`--review-config` — so one file decides who reviews a board-launched execute, an orchestrator run and a standalone `/backlog-review` on this machine.

`POST /api/settings/review` takes a whole `ReviewConfig` as the body, is behind `SameOriginPostGuard`, answers `200` with the config as written, and is the
file's one writer (`writeReview`, through `writeJsonAtomic`); `review.mjs` only reads it. The body is checked by `parseReviewConfig`, the one validator the
client's pickers, the launch routes' `review` override and this route share: exactly the five top-level keys and exactly `model`/`effort` in each pair, `mode`
`same` or `split`, a model from `REVIEW_MODELS` and an effort from `REVIEW_EFFORTS` or `null` (the agent's own default), and `smallMaxLines` an integer
1–10000 — a number sent as a string is refused, not coerced. `maxGroups` is the one optional key, an integer 1–50: absent or `null` is no cap, and the config
is then written without the key, because an installed `review.mjs` older than the cap refuses a `review.json` that carries it and would review on the defaults.
Anything else is a `400` `{ error: "invalid review config: <member>" }` naming the first member
that failed, file untouched. Unlike the Jira settings, the write replaces the whole value, so a file that cannot be read is replaced by the next write (`review.json` stays a file and is never imported). The review STATE `review.mjs` keeps per branch is a different directory, `~/.backlog-manager/reviews/` (`$BM_REVIEW_HOME`), which the server neither
reads nor writes. Not an outbound-calling module.

### `settings/` — the orchestrator's plugin allowlist

`GET /api/settings/headless` answers the plugin allowlist an orchestrator run's per-item sessions are launched with (#625; `shared/types.ts`'s
`HeadlessSetting`): `config: { enabled, plugins }` plus `source` — `file`, `default` (no file: `DEFAULT_HEADLESS_PLUGINS`, `backlog-manager` and `superpowers`,
switched on) or `unreadable` (the file exists but does not parse or fails `parseHeadlessConfig`; the defaults are shown, and runs trim nothing), and `error`: `<file>: <reason>` for an unreadable file, else `null`. It reads
`~/.backlog-manager/settings/headless.json` (`$BM_HEADLESS_FILE` to override) fresh on every call through `readHeadless`, which never throws. The server is
not the file's only reader: `orchestrate.mjs headless-settings <id>` reads the same path, honouring the same variable, at every per-item launch, and writes the
one settings file that session is handed (`skills/backlog-orchestrate/references/rationale.md`, "Why a per-item session loads only an allowlist of plugins").

`POST /api/settings/headless` takes a whole `HeadlessConfig`, is behind `SameOriginPostGuard`, answers `200` with the config as written (duplicates dropped),
and is the file's one writer (`writeHeadless`, through `writeJsonAtomic`); the tool only reads it. The body is checked by `parseHeadlessConfig`
(`shared/agent.ts`), whose hand twin in `orchestrate.mjs` is pinned by `test/guards/headless-twin.test.ts`: exactly the two keys, `enabled` a boolean,
`plugins` at most 32 names of the shape `name` or `name@marketplace`. Anything else is a `400` `{ error: "invalid headless config: <member>" }`, file
untouched. Unlike `review.json`, a file that exists but cannot be read is NOT replaced: the write is a `409` naming the file, which a person fixes or removes
by hand — the tool reads such a file as "trim nothing", and a board write over it would silently turn trimming back on with a list nobody chose. Not an
outbound-calling module.

### `health/`, `static.ts`, `security.ts`, `allowed-hosts.ts`, `atomic-write.util.ts`, `outbound.util.ts`

`GET /api/health` is liveness plus a `bootedAt` boot stamp, which `tick.mjs` compares by identity to tell a restarted API from a live one, plus `db: 'connected' |
'unavailable'` (always 200 — a stopped Mongo is a state the board shows, not a failed probe). `static.ts` serves
`client/dist` only when it has been built — registering the static module against a missing
bundle would install a catch-all with nothing behind it. `security.ts` is the one applier of both pieces of request-and-response middleware this app has
(`applySecurityMiddleware`): the Host gate first, then the CSP whose `script-src` pins the pre-paint theme script by hash. It is configured on the root module
so every app built from `AppModule` carries both, the tests' included, and ahead of the static module so both reach the served `index.html`.

`allowed-hosts.ts` is that gate: `isAllowedHost` refuses any `Host` header that is not an IP literal, `localhost`, a `.ts.net` name or an entry in
`BM_ALLOWED_HOSTS`, with 403 and `{ error }`. It closes DNS rebinding, which satisfies the origin guard with two matching lies, and is global rather than scoped
to `agents/` because the read routes are exposed to the same page ([security.md](../../.claude/rules/security.md), the Host-allowlist rule).

`origin.guard.ts` is that origin guard, `SameOriginPostGuard`: at the server root because every module with a POST names it in `@UseGuards`, and listed in no
module's `providers:`. What it checks and why is in [invariants.md](invariants.md#every-agents-post-is-guarded-by-content-type-and-origin).

`atomic-write.util.ts`'s `writeJsonAtomic` is the one way this server replaces a JSON file it owns: `tick.json`, `review.json`, `headless.json` and the
per-project control files. It writes a temp file beside the target and renames it, so a reader sees the old file or the new one and never half of either; a
failed write removes the temp file and rethrows its own error. It never reads the target, so refusing an unreadable file, and merging, are the caller's. A
`renameSync` anywhere else in `server/src` fails `test/server/atomic-write.test.ts`, but for the first-boot import's rename to `.migrated-<ISO>`.

`outbound.util.ts` holds the request helpers the GitHub, Jira and GitLab clients and pollers share, with the reads `agents/` makes of a dashboard or a remote
board. They have one home because each client's own copy drifted, and a fix reached only the copy somebody had open (#643): the header read that never answers a
negative `retry-after`, the transport message that names its cause, the bounded wait on a sweep route, the request deadline (#705) and the release of a body
nobody reads, which would otherwise hold its socket. It has no `fetch` of its own, so it is not a fifth outbound-calling module.

### `database/` — the state store

Not an outbound-calling module: it connects to the one MongoDB the compose stack runs (or a host `mongod`) and nothing else. Mongoose through `@nestjs/mongoose`; one
global `DatabaseModule` imported by `AppModule`, each feature module registering its own models (`MongooseModule.forFeature`) beside its repository, and no module
reaching another's models — it goes through that module's exported repository. The reasoning is [invariants.md](invariants.md#the-state-store-is-mongodb-and-the-server-boots-without-it).

**The connection.** `BM_MONGO_URL` is the one variable (`mongo-url.util.ts`); on the host it defaults to
`mongodb://127.0.0.1:27018/backlog-manager?replicaSet=rs0&directConnection=true` (the compose service's loopback publish, `BM_MONGO_PORT` moving the host side), and
inside compose it is set by topology to `mongodb://mongo:27017/backlog-manager?replicaSet=rs0`. The replica set (one member, initiated by the `mongo` service's
healthcheck) is what makes the transaction of `writeSkillOrder` and the import legal. `MONGO_CONNECT_OPTIONS` is `bufferCommands: false` — a call made while
disconnected fails at once instead of waiting ten seconds — `serverSelectionTimeoutMS: 2000` and `autoIndex: false`, because Mongoose's own boot-time index build runs
once, fails on a Mongo-down boot and never retries; `MigrationService` builds every store's collections and indexes itself, on bootstrap and on each `connected`
event. The connection is `lazyConnection`, so the app boots with Mongo down: `DbStateService` notices a failed first attempt and reopens every two seconds until it
lands (the driver reconnects by itself once it has been up), and `GET /api/health` reports `db: 'connected' | 'unavailable'`.
The tests connect with the same options plus one, `runtimeAdapters: { os }`, set in `test/helpers/env.ts`: jest refuses the dynamic `import('os')` the driver makes
since 7.9, and `mongod` rejects the handshake sent without it. The server needs none of that, so the option stays out of `MONGO_CONNECT_OPTIONS`.

**How long an operation may take.** The driver has no limit for a whole operation (its `timeoutMS` does nothing since 7.8), so `MONGO_CONNECT_OPTIONS` bounds
each wait: `socketTimeoutMS: 3000` for an answer, then, for the one retry on a new connection, `waitQueueTimeoutMS: 2000` and `connectTimeoutMS: 2000`. A Mongo
that is connected but answers nothing therefore costs a request five seconds and then the 503, not the 42 measured without them (#879); an operation that alone
is slow, on a server that still accepts connections, costs six, because both attempts run in full. A write that ran out of time may have landed, as after any
lost connection. `connectTimeoutMS` also bounds the driver's heartbeat, so a Mongo that stalls for longer than that is marked down sooner than with the default
30 seconds, and comes back by itself.

`MigrationService`'s long work gets `MIGRATION_TIMEOUT_MS` (60 s) instead, through `withOperationLimit`: each index build and each bulk write of a tier-1
resend, which gets it through `resync(timeoutMS)`. Mongoose drops a limit handed to `createIndexes`, so that one rides on every index's own options.
`createCollection` cannot carry one (the driver would send it to the server, which refuses it) and keeps the connection's; a pass that failed on it is retried.

A transaction goes through `boundedTransaction` (`bounded-transaction.util.ts`), never `connection.transaction`: the driver repeats one whose operation timed
out for up to 120 seconds. Its limit stops new attempts, 60 s for the import and `REQUEST_TRANSACTION_LIMIT_MS` (5 s) for `writeSkillOrder`; the attempt under
way still ends by the connection's limits, so the reorder's 503 can take a few seconds more. A transaction here writes one document per call, so each write has
a limit of its own.

**503 and 409.** `DatabaseUnavailableError` is raised by every repository when the driver cannot reach the server, and also while a store's first-boot import has not
settled; a store whose file was refused carries the import-refusal copy as its message, and one whose import failed while Mongo stayed up carries `database
unavailable — the <store> import failed (<step>) and is retried on its own; the server log has the cause` — the step that failed, never the raw error or a path.
A server state-change refusal (`NotWritablePrimary`, `PrimarySteppedDown`, `InterruptedAtShutdown`, `ShutdownInProgress` and their kin, by code) counts as
unavailable too, never a 500, and so does an operation that ran out of time (`MongoNetworkTimeoutError` or
`MongoWaitQueueTimeoutError`, on its own or inside the `MongoBulkWriteError` a bulk write wraps it in).
`DatabaseUnavailableFilter` (`APP_FILTER`, so every app that imports the module carries it) maps it to 503 `{ error: 'database
unavailable' }` — or the refusal copy — and `SettingsConflictError` to 409 `{ error: 'settings changed while saving —
try again; nothing was written' }`. A route never catches either. A read that gates a write, a spawn or an outbound call fails closed with that 503; a read that only
decorates a display degrades to the value a missing file gave (the runs route's sync display, the items list's sync and interval fields); `POST /api/agents/stop` and `jira-stop` work through an outage; the abort's and release's
dashboard read falls back to home alone, but on a tracker project both are still gated by the sync read (503). `test/server/outage.test.ts` is the list of every gated write route: it sweeps each one
with the connection down.

**The first-boot import** (`MigrationService`, once per store, after the connection is up and again on each reconnect until every store has settled). Until a store's
import is recorded it refuses. 1. A `migrations` document for the store means skip. 2. A missing file records the store `none` — unless a `<name>.migrated-*` sits
beside it (the volume was lost after an earlier import), in which case the newest such file is imported and a warning names it — unless the store's collections
already hold documents (`holdsData`; a settings store asks for its own `_id` only, since `settings` is one shared collection), written since the loss: those are
kept, the store is recorded `none` and a warning says the copy was not imported (#757). 3. A file that does not parse, or
whose `version` is not one this code reads, imports nothing and is left untouched; the store's `badRule` decides the rest: `empty` (the links, the mentions, the
time zone and the table columns) records `status: 'bad'` — never retried — and starts empty, and `refuse` (the Jira settings, dashboards, tracker sync, GitLab
sync and watchdog) records
nothing, retries at every boot and answers every read as unavailable and every write 503 `<file> cannot be imported: <reason> — fix the file and restart; nothing was
written`. 4. Otherwise the importer upserts each document on its unique key and writes the `migrations` row (`{ status: 'imported', at, from, imported, unplaced }`) in one
transaction, and only then renames the file `<name>.migrated-<ISO>` — one commit, so a crash leaves either nothing or both; a crash after it skips the store at the next boot and leaves the file un-renamed, which nothing reads again. An entry with no usable identity (a board or
skill whose id is missing or not a string, a repeated id, a link without a key or session id; and, for the link store, any entry `readLink` rejects — bad `how`, missing `startedAt`, …) goes raw into `importUnplaced` (`{ store, entry, reason, at }`), is counted in
the row, warned once and read by nothing. Every other entry is imported raw, valid or not (the link store excepted), so the read-side validators keep skipping the invalid ones exactly as they did
for the file. 5. Tier-1 stores then load their collections into memory; until that load ends they refuse. A pass that leaves a store neither ready nor refused
while the connection stays up — a file that cannot be read, a write the database refuses, a load that throws, an index build, or a primary that stepped down
mid-import — arms one retry pass, because a connection that stays up sends no `connected` event; on a backoff that doubles from 2 s to a 5-minute bound,
unref'd, cleared on module destroy, through the same serialised `run()`, and never capped, since a transient fault and a deterministic one look alike and each
retry re-reads the file. A refused store arms none. **A connected pass also repairs a store that is ready but whose `migrations` row has vanished** — Mongo lost
its data while the server ran (a volume removed under a live container), and `connected` alone never re-imports a store that already settled (#757). A tier-2
store goes un-ready before the pass rebuilds any index (#807), so nothing reads or writes the empty database meanwhile, and is imported again through steps
2–4 above; after the index build, a tier-1 store's memory is the truth, so its `resync()` re-sends the whole of it through the
store's write-through, together with any remove the write-through still owes (a document can reach the new volume before the resend and be dropped from memory
with its remove failing), and the row is recorded `status: 'restored'`. A failed resend keeps the store ready (memory still answers), logs once, and arms the
same retry pass. A store that registers `load` without `resync` is refused at `register`. A pass whose read of `migrations` fails touches no store, whatever the
error, and arms that same retry pass, which reads them again (#879); so does an index build that failed with every store ready. The import never deletes a file,
and `review.json`, `tick.json`, `headless.json`, `orchestrator-control/`, `registry.json` and every `backlog/` stay files. The `BM_*_FILE` variables remain as
the import's source seam only.

**The stores.**

| Store (`MigrationService` name) | Repository | Collections | Bad file |
| --- | --- | --- | --- |
| `jira` | `jira/jira-config.repository.ts` | `jiraBoards`, `jiraRepos`, `jiraRepoDefaults`, `jiraSkills`, `jiraBuiltinModels`, and `settings` `jira-extra` | refuse |
| `jira-links` | `jira/links.repository.ts` | `jiraLinks`, `jiraLinkPairs` (tier 1) | empty |
| `jira-mentions` | `jira/mentions.repository.ts` | `jiraMentionDismissals`, `jiraMentionDrafts`, `jiraMentionMarks` (tier 1) | empty |
| `dashboards` | `agents/dashboards/dashboards.repository.ts` | `settings` `dashboards` | refuse |
| `timezone` | `settings/timezone.repository.ts` | `settings` `timezone` | empty |
| `table-columns` | `settings/table-columns.repository.ts` | `settings` `table-columns` | empty |
| `tracker-sync` | `tracker/tracker-sync.repository.ts` | `trackerSync` | refuse |
| `gitlab-sync` | `gitlab/gitlab-sync.repository.ts` | `settings` `gitlab-sync` | refuse |
| `watchdog` | `orchestrator/watchdog-config.repository.ts` | `settings` `watchdog` | refuse |

The `settings` collection (`settings/settings.repository.ts`) holds one small value per document, stored raw, and every write is a compare-and-set on the document's
`rev`: read, apply the writer's change, `findOneAndUpdate({ _id, rev }, …)`; a lost race re-reads and re-applies once, and a second loss is the 409 above. Jira boards,
repos and skills carry an `order` number set from the file's order at import. Timestamps stay the ISO strings the files held, and no collection has a TTL index.

**Tier-1 write-through.** The Jira link store and the mention dismissals, drafts and marks stay synchronous and in memory in `JiraLiveService`, `JiraMentionsStore` and
the Jira poller; memory decides. `WriteThrough` (`database/write-through.ts`) sends each change as per-document upserts and deletes, never waiting on them: it diffs the
caller's whole current state against `sent`, the snapshot Mongo is known to hold, so a failed batch (whose outcome is unknown) leaves its keys dirty and re-sent, a key
memory drops meanwhile gets a remove, and nothing replays a stale operation. One batch flies at a time. A failed write-through is logged once per distinct message and
sets the link payload's `saveError`; the next successful write clears it. Dismissal and draft writes are the exception: written BEFORE memory is swapped, so a failure
changes nothing and answers 503. The reply's `uncertain` mark is persisted before the POST goes out.

## Interfaces

- **The registry file** — read per request, never written, never cached. Its only writer is `skills/backlog/tools/backlog.mjs`.
- **Each project's store** — read-only, always. Every write goes through the skills. Its `backlog/source.json`, when present, names the tracker that owns its
  items ([spec](../superpowers/specs/2026-09-17-tracker-backed-backlog-design.md)).
- **The run-state directory** — read fresh per request, but for `archive()`'s `(mtimeMs, size)` memo of archived run files (#761). Its only writer is `skills/backlog-orchestrate/tools/orchestrate.mjs`; the server re-derives the
  directory path with its own copy of the same function rather than importing the `.mjs` tool.
- **`../claude-agents-dashboard`** — reached only from `agents/`, at an env-only URL, and never by the browser: every call goes board → this API → dashboard.
- **Remote dashboards and remote boards** — reached only from `agents/dashboards/`, at the `url` and `bmUrl` of an entry in the `dashboards` settings document, with the
  dashboard's token read per call from `BM_AGENTS_TOKEN_<NAME uppercased>` and no token ever sent to a board, and never by the browser. The same module as
  the line above, not a fifth outbound-calling one.
- **`api.github.com`** — reached only from `tracker/`, with a token read per call from `BM_GITHUB_TOKEN`, and never by the browser: every call goes board → this
  API → GitHub, and the token reaches no payload.
- **`api.atlassian.com`** — reached only from `jira/`, through the gateway path `/ex/jira/<cloudId>/rest/api/3`, with Basic credentials read per call from
  `BM_JIRA_EMAIL` and `BM_JIRA_TOKEN`, and never by the browser. Two calls go to the site itself (`https://<BM_JIRA_SITE>`): the unauthenticated `tenant_info`
  that yields the `cloudId`, and the one `myself` probe that tells a classic token from a scoped one.
- **`<BM_GITLAB_SITE>`** — reached only from `gitlab/`, at `https://<site>/api/v4`, with `PRIVATE-TOKEN` read per call from `BM_GITLAB_TOKEN`, redirects
  refused, four `GET` endpoints and nothing else, and never by the browser. A mapped repo's `origin` host is compared with the site, never dialled.
- **The tick home** — `~/.backlog-manager/tick/`, read fresh per request by `tick/` and never written by this server; its only writer is `tick.mjs`. The one
  file this server writes for the breaker is `~/.backlog-manager/settings/tick.json` (`BM_TICK_FILE` overrides it), and it stays a file because `tick.mjs`
  reads it; the watchdog config that once sat beside it is the `watchdog` document of the Mongo `settings` collection now (#749).
- **The client** — same-origin `fetch` against these routes, plus the built bundle when `static.ts` finds one. Every body it posts is named by one request type in
  `shared/`: the client's literal ends in `satisfies <Type>`, or its variable is declared as one, and the route's read is tied to that type — normally through
  `Unchecked<Type>`, one type per read — so a field renamed there fails the typecheck on both sides. `test/guards/wire-types.test.ts` parses both trees for it:
  every call of the two senders in `lib/http.ts`, every `@Body()` parameter, and every cast, typed copy and untyped field read of a `body` or `raw` (a field read
  off `raw` in controllers only). A server read in any other shape or under any other name is the reviewer's to catch. What it lets through is a closed list with
  a reason each — mostly routes only a skill's tool calls, since a tool imports nothing from `shared/`, and reads that are not of a request body.
- **A Lookout hub** — polls `/api/hub/widgets` server-side over the tailnet, read-only; the existing `.ts.net` Host allowance is what admits it.

## Invariants

The rules these modules are held to, and the failures behind them, are in [invariants.md](invariants.md) — the single-writer relationships, the allowlist, the
origin guard, the derive-never-accept rule for dispatch, and the watchdog's arming conditions. They are not restated here; one home per fact.

<!-- docs-sync:
  sources:
    - server/src
  kind: subsystem
  verified: 15710a5146fcb6b6662b7fc6095232445cb5910f
-->
