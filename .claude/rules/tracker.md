---
paths: ["server/src/tracker/**"]
---

# Rules scoped to these paths — CLAUDE.md repeats only the cross-cutting ones' headlines; a reason is at the enforcing code or in docs/subsystems/invariants.md

- **The claim protocol is one comment per session per issue, and the LOWEST live comment id wins.** `server/src/tracker/claim.ts` says what a claim is,
  `GithubSource.claim` takes one: list · post · settle · list, the UNION deciding. Trust no comment on its say-so: author and shape are checked and a future
  heartbeat clamped (#266). Only the call that posted a claim may delete it: a loser does, releasing it as `lost` if that fails; a claimant whose second list
  failed releases as `lost`, deleting if that fails (#807, #866). Every other claim is released, never deleted. Never read an unreadable comment list as empty.
  Release only for the holder, the claim's run (`runId`), the holder's host (`host`, proved by `backlog.mjs abort`), the board (`authority`, never from a body),
  or anyone once the claim is dead; a claim with no `run` or `host` matches none. Heartbeat only for the holder or its run, dead claims included. Every release
  through the route removes `in-progress`; `aborted` and `stale` also clear the assignee. `host` comes from the CLI, never the server, `BM_MACHINE_NAME` first
  in both tools. The mapper never expires a claim. `next` is a plan, never a claim: `tracker/groom-queue.ts`. Why:
  [invariants.md](docs/subsystems/invariants.md#the-claim-protocol-lowest-live-comment-id-wins)
- **A `bm:` comment marker is read through one reader, and it counts only on line 1 of a repo writer's comment.** Parse through `readMarked`
  (`server/src/tracker/marker.util.ts`), never test a marker by hand (`test/guards/marker-readers.test.ts`); `hasMarkerLine` alone only where the question is
  not 'is this a record': whose permission to ask GitHub about, and what a write route refuses. `POST /api/items/comment` refuses a claim marker on line 1,
  `/state` any `bm:` marker, before it writes. `keepsBody` stays a plain `includes`. `bm:groomed-at` and `bm:imported` are body footers, not records. Why:
  [invariants.md](docs/subsystems/invariants.md#a-bm-comment-marker-counts-only-on-line-1-of-a-repo-writers-comment)
- **An outsider's tracker issue is executable only while its body matches a pin a groom of ours wrote.** Judge every issue and comment author with
  `trustedAssociation` (`server/src/tracker/trust.util.ts`): `OWNER` or absent on their say-so, `MEMBER`/`COLLABORATOR` only on a confirmed write permission,
  failing closed (#595). `claim`, `release`, `heartbeat` and `unhold` refuse while a claimant is unresolved. `unvetted` applies to bugs and tasks only, is
  separate from `groomed`, and sits above `planReview`; every execute gate refuses it (`UNVETTED_REASON`, hand copy in `orchestrate.mjs`). Only `pinBody`, from
  the `body` route into the writing session's live claim, writes a pin; a claim read or edit that fails after the PATCH is a `pinWarning`, never a refusal.
  `filedByUs` is the authorship fact alone, set by `mapIssue`, changed by no pin. Why:
  [invariants.md](docs/subsystems/invariants.md#an-outsiders-tracker-issue-is-executable-only-while-its-body-matches-a-pin-a-groom-of-ours-wrote)
- **An item a run stopped for a person is held until the user clears it.** `deriveHold` (`server/src/tracker/hold.ts`) derives it from the run's claim comment;
  add no label. Only `GithubSource.unhold` writes `cleared`, after `clearVerdict` over a fresh read; `mapIssue` alone sets `hold`, on open issues. Every execute
  gate refuses a held item that is groomed, a run's gate also an ungroomed one it would otherwise take; a `--fix-rounds` execute passes. Until the comments and
  the claimant's permission are read, an open item says `commentsUnread` (`GithubSource.markUnread`) and every execute gate refuses a groomed one: an absent
  `hold` then means not known. Why: [invariants.md](docs/subsystems/invariants.md#an-item-a-run-stopped-for-a-person-is-held-until-the-user-clears-it)
- **The GitHub token never leaves the server, and the poller is armed only while something is connected.** `githubToken()` reads `BM_GITHUB_TOKEN` per call; no
  route returns it and the browser never talks to GitHub. Compose interpolates it, never a literal. One constant host, `repo` validated. `TrackerPollerService`
  is armed only with a token and a registered `github` repo that is not `off`, or is still owed its one cold sync. `arm()` is called at bootstrap, from
  `GithubSource.begin` (`list` only without a context) and from `POST /api/trackers/sync`. Why:
  [invariants.md](docs/subsystems/invariants.md#the-github-token-never-leaves-the-server-and-the-poller-is-armed-only-while-something-is-connected)
- **The tracker, Jira, pull-request, GitLab and Jira-mentions caches are the five caches in this server whose age is a rendered value.** `polledAt` moves only
  on a successful read (a `304` counts, a write never moves it) and a read that fails whole keeps the last rows; a limit is a value, never an exception. In
  `orchestrate.mjs` a named `--ids` miss buys one re-read, never a per-id `GET`. Rows enter the tracker cache only through `upsertNewer`; marks, ETags and gone
  issues are ruled in `tracker/poller.service.ts`. The others: `tracker/pulls.service.ts`, `jira/poller.service.ts`, `gitlab/poller.service.ts`. Why:
  [invariants.md](docs/subsystems/invariants.md#the-tracker-jira-pull-request-gitlab-and-jira-mentions-caches-are-the-five-caches-in-this-server-whose-age-is-a-rendered-value)
- **A repo whose sync is off refuses every write path, and cannot be switched off under a live or paused run.** `TrackerPollerService.syncOffBlock(s)` is the
  one server home of the sentence, `syncOffReason` the client's copy. `409` from every item write, dispatch, grooming group, orchestrate, resume,
  resolve-parked, abort, grooming stop or finish, conflict resolve and pull-request write, before any GitHub request or stop; an unavailable store or refused
  import is `503`, never that sentence. `POST /api/trackers/sync` refuses only `off`, under a `running`/`paused` run file, starting entry or reservation; a
  failed revert says `interval: 'off'`. `RemoteRunsService` drops `off` repos. Why:
  [invariants.md](docs/subsystems/invariants.md#a-repo-whose-sync-is-off-refuses-every-write-path-and-cannot-be-switched-off-under-a-live-or-paused-run)
- **The board's pull-request writes are merge, auto-merge and update-branch, nothing else, and each re-reads the PR.** Guarded POSTs (`PullsController`);
  `PullRequestsService.write` answers `409` sync off and `429` pool asleep before any GitHub call. A sent write re-reads unless limited; a failed re-read is
  `reread: false`, never an error. Merging a merged PR is `200 already-merged`, disarming nothing `200 noop`. The node id never leaves the server.
