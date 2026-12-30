---
paths: ["server/src/tracker/**"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **The claim protocol is one comment per session per issue, and the LOWEST live comment id wins.** `server/src/tracker/claim.ts` is the one implementation of
  what a claim IS (render, parse, `claimsFor`, `isLive`, `newestClaim`, `newestExecuteClaim`, `winner`, `currentClaim`, `heldClaim`, `pinOf`);
  `GithubSource.claim` is the one implementation of taking one. **`parseClaim` trusts no comment on its say-so** (#266): a comment `trustedAssociation`
  refuses is not a claim — anything but `OWNER`, or a `MEMBER`/`COLLABORATOR` GitHub has confirmed can write (#595; absent is trusted — only a hand-built
  comment lacks it) — nor is a record whose fields lack the shape
  their writers give them (`run` and `finished` held to the write routes' vocabularies), and a heartbeat past the comment's `updated_at` plus
  `CLAIM_HEARTBEAT_SKEW_MS` is clamped to that bound; `RemoteRunsService.list` also skips, with a `console.warn`, any one repo whose derivation throws. The sequence
  is list · post · settle (`settleMs`, 1 s) · list · UNION, and the union is what decides — never the second list alone, because GitHub's comment listing is
  eventually consistent. A LOSER deletes its own comment — or, when the DELETE answers neither 2xx nor 404, releases it as `lost`,
  which `newestClaim` skips (#807); a claimant whose SECOND list failed releases its own as `lost` too — deletes it when that
  edit fails — and answers the failure, whose sentence names the comment, its session and its stale time when GitHub
  took neither (#866); a claim that merely went STALE is released (`released: { reason: 'stale' }`), never deleted, because
  it is the permanent record of work somebody did and carries the counters to prove it. **Who may release is a quadruple: the holder always, the RUN that owns
  the claim, the HOST that holds the claim once it can show the session is gone, ANYONE once the claim is dead** (bug-42, bug-48) — the second clause is task-47
  §7.6's same-run takeover, which `claim` enforced and `release` did not, so a board force stop's spawned `--abort` could not release the dead driver's claims.
  `ItemReleaseRequest.runId` is the assertion, a 400 on anything but a non-empty string, sent by `trackerRelease` on EVERY release and never by `backlog.mjs
  stop`; the test is guarded with `typeof`/`length` so a claim with no `run` is never same-run with anything, and `isLive` reaches the dead clause first. **The
  THIRD clause is bug-48's, and it is split across the two processes**: the server checks `sameHost` and nothing else — `ItemReleaseRequest.host`, validated by
  `optional()` like `claim`'s, guarded with the same `typeof`/`length` so a claim with no `host` is never same-host with anything — while the PROOF that the
  holder is gone belongs to `backlog.mjs abort <id>`, the only sender of that field, because the server can see neither the caller's filesystem nor its process
  table. `abort` releases with `reason: 'aborted'` (bug-40's word, the same event) and NO `counters` key, and refuses unless all three hold: the claim's `host`
  is non-empty and equals `hostIdentity()` (a hostless claim is refused, never assumed local); the claim is unreleased and live (a dead one exits 0 saying the
  next `start` retires it, and makes no request); and `holdingSessionEvidence` answers `gone` — Claude Code's registry `<configDir>/sessions/*.json` was read,
  understood, and holds no entry naming the holder whose pid is running (and whose `procStart` matches `/proc/<pid>/stat` field 22 where `/proc` exists) — a
  check that is meaningful ONLY because the host refusal already ran, since on a foreign machine an absent entry is bug-46's false negative. It answers
  `unknown`, and `abort` refuses, when the directory is unreadable, any entry lacks a string `sessionId` or integer `pid`, or the aborting session cannot find
  its own running entry (bug-49; a transcript mtime was the evidence before, and every killed session's transcript post-dates its last beat). `gone` is "no
  process now": a board-dispatched `claude -p` session between turns has no entry either, so nothing automatic may release on this signal. In files mode
  `abort` is exit 1 naming `stop <id> --abandon`. The split is billing's, for billing's reason (the CLI holds the clock, the transcripts and the process table), and the boundary it draws is a MISTAKE one, not a security one: `stop` has always sent a caller-supplied `session`.
  `CLAIM_STALE_MS` is a named alias of `RUN_STALE_MS`, not a second number. **Every release removes `in-progress`; exactly one reason also clears the
  ASSIGNEE, and it is `aborted`** — the claim SETS the assignee when it wins, so after a session torn down mid-item that field records no work while still
  reading as ownership, which is the same false signal the label is removed for arriving through the other field the protocol writes. `stopped`, `merged` and
  `imported` keep it, because there it is a true record of who did the work. The `updateIssue(assignees: [])` result is ignored exactly as `removeLabel`'s is
  (the comment is already edited, so the release HAS happened) and the cache absorbs the issue when it succeeds. **A heartbeat names its author too, and the rule there is the holder or the claim's
  own run, and nobody else** (bug-45): `ItemHeartbeatRequest.session` is required (a 400 without it, like `release`'s), `runId` is the same optional same-run
  assertion with the same `typeof`/`length` guards, and the check runs BEFORE the
  released branch, `finished` included — but a DEAD claim does not open to anyone, because reviving one is the harm (a rival's beats hold a claim live forever,
  so the staleness repair never fires). Retiring a dead claim stays `claim`'s business. And **"is this claim mine?" is answerable from printed output**:
  `start`'s lost-race line and `heartbeat`'s refusal both carry `— this session is <id>` — on `start` the rule bug-47 appended follows it rather than ending
  the line — `show` prints `claim-session:` (empty, never absent, when unheld) and `this-session:`, and `show --json` carries `session`. **A claim also says WHERE its holder is** (bug-46): `ClaimRecord.host` is `<user>@<host>`, optional
  because every stored claim predates it, absent meaning "the machine was not recorded" and NEVER "local". It is sent by whichever CLI took the claim
  (`hostIdentity()` in `backlog.mjs` and again in `orchestrate.mjs` — a skill's `tools/` may never import another's) — **`BM_MACHINE_NAME` overrides it in
  BOTH tools, and a blank one reads as unset**, because a claim comment on a public repository publishes whatever this returns and the default spells out the
  OS username and the real hostname; the two copies must read the same variable, since the server's `sameHost` clause compares the strings for equality and a
  machine answering two names could not release its own driver's claim — and never derived server-side, because
  the server may be in the compose stack where `os.hostname()` is a container id (#225's abort reads `BM_MACHINE_NAME` through compose only to COMPARE a
  claim's `host`, with no `<user>@<host>` default — unset refuses); `session` is NOT widened to carry it, since three checks compare `session`
  raw. `renderClaim` says `session <s> on <host> holds this issue …` when one is present and today's sentence byte-for-byte when it is not, the `holder` of
  all three 409s carries `host`, and `show` prints `claim-host:`/`this-host:`. A refusal that has no holder host degrades WHOLE — it names neither machine —
  because naming ours beside their blank invites the reading that a claim nothing local accounts for is litter. The four counters live in the claim (§6.4: never in the body), are SEEDED by the server from the
  newest prior claim and are BILLED by the CLI on
  release — `--abandon` sends no `counters` key at all, which is not the same as zeros. The mapper reads `started`/`phase` from the LOWEST-id UNRELEASED claim (`heldClaim`, #348) without
  consulting its heartbeat ("any stamp, fresh or stale") and the counters from the newest claim regardless of release, a `lost` one excepted. **`ClaimRecord.next`
  is a plan the claim carries, never part of who holds what**: a groom's issue numbers still to come, whose one reader is `groomQueueByIssue`
  (`tracker/groom-queue.ts`). It takes each session's newest groom claim, counts it until `RUN_STALE_MS` past the heartbeat, or past `released.at` for a
  `stopped` or `abandoned` release, and ignores a malformed list without refusing the claim. `GithubSource` puts the answer on open, ungroomed items as
  `queuedGroom`, empty until the repo's comments were read to the end. Why:
  [invariants.md](docs/subsystems/invariants.md#the-claim-protocol-lowest-live-comment-id-wins)
- **A `bm:` comment marker is read through one reader, and it counts only on line 1 of a repo writer's comment.** `readMarked(comment, writers, marker)`
  (`server/src/tracker/marker.util.ts`) makes both checks for `parseClaim`, `parseTickOutcome` and `parseAttention`: `trustedAssociation` on the author, and the
  marker — a fixed line, or a pattern — covering the WHOLE of line 1, with no blank line or space before it and one trailing `\r` ignored. `openingJson` hands the
  two JSON records their block, which must be the first thing under the marker, blank lines aside. `hasMarkerLine` is the position half alone, for
  `claimantLogins` and `unresolvedClaimants` (who still has to be asked about) and for the two routes that post free text: `POST /api/items/comment` answers 400
  to a body with `CLAIM_MARKER` on line 1 — tick outcomes and attention entries go through that route and pass — and `POST /api/items/state` answers 400 to an
  outcome with ANY `bm:` marker on line 1, before it posts or closes anything. `keepsBody` stays a plain `includes`: it picks what the cache keeps, never what a
  comment means. `bm:groomed-at` and `bm:imported` are issue-body footers, not comment records, so neither check above is made for them. The server still reads
  the first through `hasMarkerLine`: `sectionText` (`server/src/items/parse.util.ts`) asks it once per line of a section and drops the `bm:groomed-at` line, so
  a narrower `hasMarkerLine` also makes an empty last `## Plan` or `## Fix` read as groomed on the board (#1045). A skill's tool cannot import it, so
  `tick-lib.mjs`, both `drift-lib.mjs` files and `import-lib.mjs` run their own copy of that pattern. Only `bm:imported` stays outside the reader altogether.
  `test/guards/marker-readers.test.ts` holds
  the table of every file that names a marker and fails on an unlisted one, a stale entry, or a test by hand. Why:
  [invariants.md](docs/subsystems/invariants.md#a-bm-comment-marker-counts-only-on-line-1-of-a-repo-writers-comment)
- **An outsider's tracker issue is executable only while its body matches a pin a groom of ours wrote.** `trustedAssociation(assoc, login, writers)`
  (`server/src/tracker/trust.util.ts`) is the ONE trust rule over an `author_association`, for an issue and for every comment a `bm:` marker is read from —
  absent or `OWNER` on their say-so; `MEMBER`/`COLLABORATOR` only when `writers(login)` answers `true` (#595), failing closed on `false`, `undefined` or no
  login — and `readMarked` (the marker reader, below), `isUnvetted` and `mapIssue`'s `filedByUs` call it. `BacklogItem.filedByUs: true` (spread-absent
  otherwise, one writer) is the bare authorship fact, set in EVERY section when the issue's author is trusted, changed by no pin, and read by `tick.mjs decide`
  — a groom of an item carrying it skips the `plan-review` mark — and by a resumed `backlog.mjs import`, which refuses a `bm:imported` footer without it
  (#870). `writers` is `TrackerPollerService.writerLookup(repo)`, a synchronous read of the
  per-repo cache `resolveWriters` fills from `GET /repos/{repo}/collaborators/{login}/permission` (`admin`/`maintain`/`write` true, other or `404` false, a
  failure nothing and a retry held off `WRITER_RETRY_MS`, repo-wide on a non-limit `403`), one request per `writerLogins` login per `WRITER_TTL_MS`;
  `syncRepo` resolves before `reconcileClaimedIssues` and stops on a limit, and
  `GithubSource.allClaims` resolves the claimants (`claimantLogins`) of the comments it read before deciding a claim, `fresh` — past both hold-offs — and
  refuses (`upstream`, a 502) while `unresolvedClaimants` names a claimant still unresolved. `GithubIssue.author_association` is read off every issue. `mapIssue` sets `BacklogItem.unvetted: true`
  (spread-absent otherwise, `planReview`'s rule, one writer) through `isUnvetted` exactly when the section is `bugs` or `tasks`, the issue's author is
  untrusted, and the newest PARSED claim whose `pin` is 64 lowercase hex (`pinOf`, `claim.ts`) — released claims included,
  an outsider's claim comment already dropped
  by `parseClaim` — does not equal `bodyHash(issue.body)` (`poller.service.ts`, the one body hasher), or no such claim exists. `groomed` is untouched: still
  headings only. The pin is `ClaimRecord.pin`, written only by `GithubSource.pinBody` from `patchBody`, inside the same per-URN `writeChain`, straight after the
  PATCH lands and before either label move: when the request's `session` holds a LIVE claim (`liveClaims`, read fresh via `allClaims`), that claim comment is
  re-rendered with `pin = bodyHash(<body GitHub's PATCH answered>)`; no `session`, or no live claim held by it, writes nothing and the body still lands; a
  failed claim read or edit after the PATCH answers 201 with `pinWarning` (`ItemBodyResult`), never a refusal. `wellFormed` does NOT refuse a bad `pin` — the
  mapper ignores it, which reads unvetted — and `release`/`heartbeat` spread the record, so the pin survives both. The rung is `unvettedBlock`
  (`shared/agent.ts`, `UNVETTED_REASON` = `filed from outside the repo — groom it to vet the plan`), AFTER `inReviewBlock` and BEFORE `planReviewBlock` in
  `DispatchButton` (which then draws no `Review plan`) and both `AgentsService` ladders (`plan`'s `blocked`, `dispatch`'s uncoded 409); `orchestrate.mjs` keeps
  a hand copy and `unvettedGate` in `trackerCandidates` (over `planReviewGate`, under `inReviewGate`), `tick.mjs`'s `trackerExecuteCandidate` skips `unvetted`,
  and `backlog-execute` refuses it. Removing `plan-review` does not vet; only a trusted session's `body` write under its own live claim does. Why:
  [invariants.md](docs/subsystems/invariants.md#an-outsiders-tracker-issue-is-executable-only-while-its-body-matches-a-pin-a-groom-of-ours-wrote)
- **An item a run stopped for a person is held until the user clears it.** `deriveHold` (`server/src/tracker/hold.ts`) decides it; `mapIssue` alone sets
  `BacklogItem.hold` from it, for an open issue, over the cached comments. In this order: the deciding claim is the newest by COMMENT ID among `execute` claims
  that name a `run` and were not `lost`; while it is unreleased → none, and a hand or groom claim on the item, live or stale, leaves the hold standing; its
  stage (`stageOf`) must be `parked` or `needs-answers`; `cleared` (`isCleared`, a half-written one reads as not cleared) → none; a `needs-answers` one is also
  lifted by a finished groom with a higher id AND a `pin` (it wrote the body), a `parked` one never. `reason` is the run's newest matching attention comment
  and never decides anything. `ClaimRecord.cleared` has one writer, `GithubSource.unhold`, inside the per-URN `writeChain` over a fresh read, by
  `clearVerdict`: closed issue → `none`, the deciding run claim unreleased → `held`, this comment already cleared → `already` (no write), no hold → `none`,
  another comment decides → `newer`, else `clear`. `GithubSource.markUnread` sets `BacklogItem.commentsUnread` on every open item of a repo whose comments this
  process has not read to the end once (`TrackerPollerService.commentsRead`),
  and on one open issue with a claim comment by a login that has no write verdict yet
  (`issuesWithUnresolvedClaimant`, `claim.ts`; released claims count, a verdict of `false` does not). Every execute gate refuses a groomed one: an absent `hold`
  then means "not known". No label exists for a hold and none may be added. Why:
  [invariants.md](docs/subsystems/invariants.md#an-item-a-run-stopped-for-a-person-is-held-until-the-user-clears-it)
- **The GitHub token never leaves the server, and the poller is armed only while something is connected.** `BM_GITHUB_TOKEN` is read by `githubToken()`
  (`server/src/tracker/token.util.ts`) per call and cached nowhere; no route returns it and the browser never talks to `api.github.com` — the credential's
  sibling of "the browser never talks to the dashboard", stated separately because one is about an origin and the other about a secret. `docker-compose.yml`
  passes it through as an interpolation with a default, never a literal (bug-25's rule, higher stakes), pinned by `test/guards/compose-env.test.ts`. Outbound calls go
  to one constant host and `repo` is validated before it is interpolated. `TrackerPollerService` is a `setTimeout` chain in the watchdog's shape, armed only
  while a registered project resolves to `github` AND a token is present, disarmed on the tick that finds either missing; `arm()` is called from the bootstrap
  hook, from `GithubSource.begin` (once per board read, #934; `list` arms only when called without a context) and from `POST /api/trackers/sync`, and answers the
  interval map it read. Since #17 "resolves to `github`" means a repo that is not `off` or is still owed its ONE
  cold-boot sync (`live`); `sweep` syncs only DUE repos (`due`) — `15s` every tick with no clock check, `1m`/`5m` once the interval has elapsed since
  `lastSyncAt`, stamped on failure too but not for a sweep that found the repo asleep on a rate limit. The interval is `intervalFor(intervals, repo)`, a pure lookup over the map `TrackerSyncRepository.readAll()` returns, read by the degrading `intervals()` (sweep, `arm()`, Sync now, `summary()`, once per `GET /api/trackers`) and by the gating `readAll()` in `syncOffBlock`
  (the `trackerSync` collection, `TrackerSyncRepository`, one document per repo; `settings/tracker-sync.json`, `sync-config.util.ts`, `BM_TRACKER_SYNC_FILE`, is only
  the first-boot import's source), every missing or invalid entry reading `15s`, and the poller's per-sweep `intervals()` read catching any failure and reading every repo as `15s`, so the poller keeps sweeping (a sweep reads GitHub). Why:
  [invariants.md](docs/subsystems/invariants.md#the-github-token-never-leaves-the-server-and-the-poller-is-armed-only-while-something-is-connected)
- **The tracker, Jira, pull-request, GitLab and Jira-mentions caches are the five caches in this server whose age is a rendered value.**
  In memory, per repo, lost on restart, rebuilt by the first sync; it
  exists because the hourly rate limit makes a per-request fetch impossible, and `polledAt` on the board, in the item modal, on the Sources card and — since
  bug-41 — beside every tracker queue `orchestrate.mjs plan`/`init` builds is what keeps it honest. **A named `--ids` entry the cache has not polled yet buys
  ONE re-read, timed off `polledAt`, and only a second miss is refused** — never a fresh per-id `GET` to GitHub, which was weighed and rejected. Every other read stays per request — the registry's and `resolveSource`'s rules are untouched. A `304` leaves the cache unchanged and MOVES
  `polledAt`: the rendered age means "since we last successfully checked", and a conditional request that came back `304` is a successful check (settled
  2026-09-18 in spec §12.2's favour, against task-45's own authoritative case, which is recorded as having been overturned). The comments request is made every
  tick the repo is synced and is read by `TrackerPollerService.comments()`, which is what the claim protocol maps an item's `started`/`phase` and counters
  from — and, since task-48, what `RemoteRunsService` derives other machines' runs from, with no cache of its own. Those two, and `tickOutcomesByIssue` (#835, every machine's shared tick failure, mapped onto the row as
  `tickOutcome`), are the only readers of a cached comment's BODY, so a comment carrying none of `CLAIM_MARKER`, `ATTENTION_PREFIX` and `TICK_OUTCOME_MARKER`
  is cached with `body: ''` and every other field kept (`keepsBody`, #712). **Issues and comments have SEPARATE high-water marks and each paginates to the end** — sharing one mark asked for comments `since` the newest
  ISSUE's stamp, which hid every claim older than that from a fresh process, and `readClaim` therefore falls back to one fresh read on a cache miss
  rather than reporting "unclaimed". Each read asks from its mark minus `SINCE_OVERLAP_MS` (`sinceFor`), never from the mark itself (one exception, below): GitHub's listing is
  eventually consistent, and a mark moved past a row a lagging response missed excludes that row until restart (brickwright#28, 2026-09-29).
  A GET answered 2xx whose body breaks off, does not parse or (a list read, `GithubClient.list`) is not an array is `status: 0` with no ETag, while a write keeps
  its status (a deadline that runs out mid-body is still `0`), and so does GraphQL (a POST, queries included), whose callers must check
  `error`; `syncRepo` stores each stream's ETag only after its last page is absorbed (#865).
  **An ETag is kept only for a list that was one page with room left on it** (`wholeListEtag`, #876) — the issues read, the comments read and each claimed
  issue's re-read alike; a longer or exactly full list keeps `null` and is read whole next time, because page 1's `304` says nothing about page 2.
  **The exception to the overlap (`heldMark`, #876):** a repo-wide list too long for an ETag, read in full again `SINCE_OVERLAP_MS` or more after its mark
  was first held, settles that mark, and the next reads ask from one second past it — else a bulk edit of 100+ rows is re-read and billed every tick for good.
  Both times are this machine's clock, never GitHub's stamp against it; a mark that moves gets the overlap back.
  **Rows reach `issues`, `comments` and `pulls` only through `upsertNewer`**, called with the moment the request was sent: the cached copy stays when its
  `updated_at` is newer, or equal and written by this server after that moment, and a comment `forgetComment` dropped after it is not put back (`moment()` is
  a counter, never a clock; the remembered writes go once a sync's reads all succeed). `test/guards/poller-cache-writes.test.ts` pins both helpers as the only
  homes. PR rows in the issues list move its mark too.
  Only the repo-wide list read moves a mark; a write's own response never moves either one, cold or warm (#852).
  **Every issue holding an unreleased cached claim is re-read per tick — but not one cached as closed whose unreleased claims have all lapsed (#1049; "closed"
  alone is not enough, a session may close its issue before it releases) — and that list is the truth for its comments**
  (bug-55) — conditional on a per-issue ETag whose remembered ids a `304` is reconciled against, a comment younger than `RECONCILE_GRACE_MS` kept even when
  absent, `commentsHwm` never moved by it, a `404` or `410` read as a gone issue (`forgetIssue`,
  #1028; one filed or claimed inside the grace is left alone), a page whose `data` is not an array read as UNREAD: the issue is skipped,
  nothing is deleted and the remembered ETag stays, and `allComments` refuses the claim routes on the same page (#866,
  `test/guards/unread-list.test.ts`) — because the repo-wide `since` read can never see a deletion, and `forgetComment`
  only ever hears of a claim THIS process posted and deleted itself: a race loser's, or one whose second list and release both failed (#866).
  **An issue that is gone is forgotten whole, and only on its own answer (#1028).** `forgetIssue` is the one place that drops an issue: its row and every
  per-issue record `RepoState` keeps for it, comments included. The reconcile calls it for a claimed issue, `checkPresence` for the open ones nobody claimed:
  after the reconcile, once per `PRESENCE_CHECK_MS` and once per `Sync now` (`presenceAsked`, which a joined or floored press adds to as well), it lists the
  open issues to the last page and reads each cached open one that is missing by number, at most `PRESENCE_READS_MAX`. `404`, `410` or a `200` naming another
  repo forgets, a `200` from this repo is stored, anything else changes nothing, and an unread page ends the check. A renamed repo answers under its new name,
  so another name counts only once the repo's own is known: from the list's rows, else one `GET /repos/:repo` per check. Only a limit touches `access`.
  Deleted CLOSED issues stay until a restart.
  **The PRs the issues read returns are indexed, never cached as rows** (#411): `RepoState.pulls` keeps
  `open`, `merged_at`, `closed_at` and `pullRefs(body)` per PR, `pullBases` one `GET /pulls/<n>` answer per merged PR for the process (asked only for a
  still-labelled OPEN `in-review` issue's `decidingPull` — the LATEST closed referencing PR, none open — a `404` skipped without touching `access`, and so is
  every other failed read that is not a limit (#421), that PR alone then held off `PULL_BASE_RETRY_MS` (#867), while a limit is recorded and stops the rest
  of the sync), and
  `reviewLifted` is what `mapIssue` drops `inReview` on. `openPull` (the newest open one referencing an issue) and `syncedAt` read the same cache for Resolve
  parked.
  **`RepoState.executeRefs` is the `execute/<n>` branches on origin** (#995): one conditional `GET /git/matching-refs/heads/execute/` per sync
  (`learnExecuteRefs`, after `pullBases`), sent only while an open `in-review` issue is neither lifted nor has an open PR — otherwise nothing is sent and the
  set is dropped. A closed issue never asks, a rejected one included, because `inReviewBlock` is null on anything not open. Paged to the end, its ETag kept
  only for a one-page answer. Any failure, a page that is not a list included, drops the set, and so does a sync that ends before this read (`sweep`), so
  `executeOnOrigin` answers `null` (unknown), never `false`; `false` is said only of an issue in `asked`, the ones the read was made for, renewed on a `304`.
  A limit is also recorded and stops the rest of the sync, any other failure leaves `access` alone and holds the next read off `EXECUTE_REFS_RETRY_MS`
  (#867).
  Rate limits are values, never exceptions: a sleeping repo gets no request at all, and `detail` names the reset TIME. The seventeen labels
  live in `server/src/tracker/labels.ts`, are created idempotently on a repo's first successful sync — the poller's one write to GitHub; the first
  refused label request (list or create) ends the attempt and holds the next off `LABELS_RETRY_MS` without touching `access`, while a limit sleeps the repo
  (#867), and a new request beside the poll's own reads needs such a hold-off (`heldOff`) — and agree with
  `connect`'s issue forms by a source-reading guard (`test/tracker/tracker-labels.test.ts`), never an import. Six of them are `points:<n>`, one per value of
  `POINTS`: `mapIssue` reads the exact names only, so `points:4` stays a plain tag, and two on one issue read as the HIGHER with an `ItemsIndex.errors` entry
  naming both. **The Jira board caches are the second**
  (`JiraPollerService`, `server/src/jira/poller.service.ts`): in memory, one `JiraBoardCache` per board, lost on restart, replaced whole by a sweep or not at
  all — a whole-board failure keeps the last good list and its `polledAt` — and that `polledAt` rides on every board in `GET /api/jira` and on `GET
  /api/jira/boards/:id/issues`. The issue detail, the roots search, the project list and the JQL check are fresh reads and never cached, save the prompt
  preview's minute-old ticket (`jira.md`). **The PR cache is
  the third** (`PullRequestsService`, `server/src/tracker/pulls.service.ts`): in memory, per DISTINCT repo, lost on restart, and ON DEMAND — no timer, interval
  or sweep; a read happens only inside `GET /api/prs` (or the hub's `prs` tile, same `list()`), a write's re-read or `readOne` (the resolve route's one-PR read, spliced like a re-read) — served while younger than `PR_TTL_MS` (60 s), with one in-flight read per repo
  shared by concurrent callers. `polledAt` moves on a successful read only; a failure keeps the last rows and sets `access`/`detail` from `failureVerdict`.
  An hourly-limit verdict sleeps ONE POOL of that repo's entry, `rest` or `graphql` — the one the failed request spent (#395) — through `noteSleep`, which a
  write's verdict reaches too, creating an empty entry; the list read, a re-read and auto-merge check `graphql`, merge and update-branch `rest` plus the
  poller's own REST sleep (`poller.restSleep`), and only a `graphql` sleep is the list's `access`/`detail`. A row whose `statusCheckRollup` was refused
  (no fine-grained PAT can be granted `Checks`) is filled by `checksFromActions` over `rest` — workflow runs, newest runs' jobs, combined status — sent
  only while `rest` is awake, a limit sleeping `rest` and stopping that read's fallback, as do (#876) a non-limit `401`/`403`, which also holds the repo's
  fallback off `ACTIONS_RETRY_MS` (5 min, ended by a `forceRefresh` of the repo), a timed-out request (`GithubResponse.timedOut`) and
  `ACTIONS_START_WINDOW_MS` (20 s) since it began — unreached rows stay `unknown` and the list is stored; a per-head memo (`PullRequestsService.actions`, #709) makes the runs and
  status reads ETag-conditional and reuses jobs only for a run `completed` on the same `run_attempt`, a failed read keeping it, and each successful list
  read prunes it to the list's heads. A secondary one also calls
  `poller.noteSecondary`, and the poller's `secondaryUntil` sleeps both pools in turn — `noteSecondary` also sets the poller's repo `access: 'rate-limited'`
  and the secondary detail, as its own verdict does. A typed GraphQL `RATE_LIMITED` is a limit whatever `remaining` says (`GithubResponse.rateLimited`).
  `splice` puts a write's re-read row in place without moving `polledAt`, counts down `total` on a removal and up only on a complete list, and bumps the
  entry's `splices`: a list read that lands with a different count drops its rows (the attempt still counts), and a successful read clears the `graphql` sleep only
  when it has run out. `dueAt` is a LIST of due times (#876), so two updates in one repo each get their read. An `update-requested` adds `now + PR_UPDATING_MS` (`shared/types.ts`, also the client's `UPDATING_MS`), and a
  `POST /api/prs/refresh` (`forceRefresh`) adds the press's time for every repo it forces that has no read out, and a
  `POST /api/github/sweep` naming its repo adds the press's time unless a read has started since (`refreshNow`'s `pressedAt`, #505; an
  unnamed press keeps the TTL): `refresh` reads an entry past any of them inside the TTL too, still joining a read in flight, and a read clears those at or before its own start.
  Each write reads its clock when its serialised turn comes. **The Jira mentions cache
  is the fifth** (`JiraPollerService`, `server/src/jira/poller.service.ts`, one result for the whole site, not per board): in memory, lost on restart, replaced
  whole by a check or not at all, and its `polledAt` moves on a successful check only — a failure keeps the last rows and `polledAt` and sets its own `detail`.
  It rides the board poller's chain rather than a second one, and `polledAt` rides on `GET /api/jira/mentions` and on `GET /api/jira`'s `mentions`. The thread
  behind a mention is a fresh read and never cached. Why:
  [invariants.md](docs/subsystems/invariants.md#the-tracker-jira-pull-request-gitlab-and-jira-mentions-caches-are-the-five-caches-in-this-server-whose-age-is-a-rendered-value)
- **A repo whose sync is off refuses every write path, and cannot be switched off under a live or paused run.** `TrackerPollerService.syncOffBlock(path)` is
  the ONE server home of the sentence `sync is off for <owner/name> — turn it on in GitHub › Settings` (tracker projects only, `null` otherwise);
  it delegates to `syncOffBlocks(paths)`, one `readAll` however many paths and none when no path is a tracker, which `PullRequestsService.build` calls once per
  PR list, after the GitHub reads; `syncOffReason` (`client/src/lib/tracker.ts`) is the client's copy, and both are pinned to
  the same literal in a test, never an import. It answers 409
  `{ error }` from the twelve `GithubSource` writes — through `writeChain`, inside the per-item serialisation, after the no-token 503 and the id check, before
  any GitHub request (`create` checks it after `ready()`) — from `AgentsService`'s `dispatch`, `orchestrate` and `resume`, before any spawn, and from `ItemsAbortService.abort` before its dashboard stop; `plan()` puts
  it in `blocked`. `WriteRefusal.refused` is `'sync-off'`. `POST /api/trackers/sync` (`orchestrator/tracker-sync.controller.ts`, guarded) answers 400/404/409
  in that order — 409 only for `off`, while a run file on any registered project of the repo reads `running` or `paused`, or a starting entry or an
  orchestrate's reservation (`StartingRunsService.isReserved`, #877) exists — then
  writes, `arm()`s and returns `summary(repo)`; a run found only after an `off` was written puts the old interval back and answers the 409, and when that
  revert fails the 409 body also carries `interval: 'off'`, the one refusal that changed something (#1024).
  Check, write and revert take turns per repo (`inTurn`), so no other POST lands between them; the write itself answers 503 for ANY interval while
  the store is unavailable or its import is refused,
  leaving the store untouched (#270). The sync check answers 503 `database unavailable` — never the 409 `sync is off …` sentence, because the repo is not
  known to be off — on every tracker write path and from `plan()` (the item goes to `blocked` with that reason); the refusal copy below also comes from the sync check on every
  tracker write path, because `assertReady` throws it from `readAll`, while the import of a `tracker-sync.json` that exists but does not parse or is not a JSON object is refused
  (`<file> cannot be imported: <reason> — fix the file and restart;
  nothing was written`, #270), and one document per repo keeps a repo name's `.` addressable. `RemoteRunsService` drops `off` repos before deriving. Why:
  [invariants.md](docs/subsystems/invariants.md#a-repo-whose-sync-is-off-refuses-every-write-path-and-cannot-be-switched-off-under-a-live-or-paused-run)
- **The board's pull-request writes are merge, auto-merge and update-branch, nothing else, and each re-reads the PR.** `PullsController`
  (`server/src/tracker/pulls.controller.ts`) serves `GET /api/prs` (unguarded), `POST /api/prs/refresh` `{ repo? }` (guarded, a READ that forces the named repo, or every repo the list reads, past its TTL through `forceRefresh` — joined when a read is out, not past a `graphql` sleep, 400 → 404 → no token → read) and `POST /api/prs/merge` `{ repo, number, method, headSha }`, `/auto-merge`
  `{ repo, number, enable, method? }` and `/update-branch` `{ repo, number, headSha }`, each with `@UseGuards(SameOriginPostGuard)` per route; the controller
  validates (`400`: `isRepo`, positive integer `number`, `method` in `MERGE_METHODS` — required when `enable` — `headSha` 40 lowercase hex, boolean `enable`)
  and `PullRequestsService` does the rest: `404` for a repo no registered project resolves to, `503` no token, then inside `serialise('<repo>#<number>')`
  (`GithubSource.serialise`'s shape) `409` `syncOffBlock(path)` of the repo's first registered project, `429` while `sleepingUntil` of the pool the write spends (the entry's
  own sleep in that pool, the poller's `secondaryUntil`, and for merge and update-branch the poller's `restSleep`) is ahead, then the GitHub calls — REST `GithubClient.mergePull` (`merge_method`, `sha`) and `updatePullBranch`
  (`expected_head_sha`), GraphQL `readPull` + `setAutoMerge`. `refusal` maps a failed answer: a `failureVerdict` limit → `429` and `noteSleep` of that pool (R4);
  `401`/`403` → `502 the token lacks permission for this — <message>`; `405`/`409`/`422` or a `200` with `error` → `409` with GitHub's message; anything else
  → `502`. Every outcome but a limit re-reads through `readPull` and `splice`s (open row, or removal when merged/closed); a merge refusal whose re-read is
  `MERGED` answers `200 already-merged`, a merge `200` splices the PR out even if its re-read failed, and a disarm with nothing armed is `200 noop` with no
  mutation. The answer is `PrWriteResult { ok, outcome, pr, reread }` (`202` for update-branch); a failed re-read is `reread: false`, never an error. The
  node id never leaves the server. Why:
  [invariants.md](docs/subsystems/invariants.md#the-boards-pull-request-writes-are-merge-auto-merge-and-update-branch-nothing-else-and-each-re-reads-the-pr)
