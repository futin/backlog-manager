# GitLab

The read-only GitLab connection ([spec](../superpowers/specs/2026-11-12-gitlab-connection-design.md), mocks under
[`2026-11-12-gitlab-connection-mockups/`](../superpowers/specs/2026-11-12-gitlab-connection-mockups/)): the board shows, per Jira ticket, the merge requests
that carry its key and where each one stands — open, its pipeline, merged or closed. It is not a source and not a third tracker. It writes nothing to
GitLab, and its one stored value is its one setting, the `gitlab-sync` document in MongoDB — how often the poller sweeps (#527, below); what it polls is still derived
from the repos Jira › Setup › Repositories already maps.

`server/src/gitlab/` is the fourth outbound-calling module, after `agents/`, `tracker/` and `jira/`, and the only one that talks to GitLab. The rules it
answers to are in [`.claude/rules/gitlab.md`](../../.claude/rules/gitlab.md); the reasoning is at the code
and, for the cache, in [the five caches](invariants.md#the-tracker-jira-pull-request-gitlab-and-jira-mentions-caches-are-the-five-caches-in-this-server-whose-age-is-a-rendered-value).

## Configuration

Two variables in `.env`, both or neither: `BM_GITLAB_SITE` (a hostname, `gitlab.example.com`) and `BM_GITLAB_TOKEN` (a `read_api` personal access token).
`docker-compose.yml` passes both with the empty-default form every optional variable uses. `gitlabEnv()` (`env.util.ts`) reads them per call, never caches,
and checks the site with `isJiraHostname` — a scheme, a path or a port is `malformedSite`, which the Sources row says without quoting the value. The token
the server holds is never handed to a session: `mr-review-loop` (the `timify-gitlab` plugin) carries its own token: a fine-grained
PAT limited to the projects it may write to, read from the macOS keychain item `gitlab-mr-review-loop`, never git's host-wide login.

## Mapping

Each sweep reads `JiraConfigRepository.read().repos` (`{ JIRA_KEY: [repo paths] }`) fresh, reads every repo's `origin` with `runGit remote get-url` — the module's one
git call, a read — and keeps the remotes on the site. A repos read that fails (the store down) makes the sweep skip before any request to GitLab, keeping its chain. Two Jira keys on one repo, or two checkouts of one project, collapse to one target carrying both keys,
so a project is polled once. A remote that parsed but is on another host lands in `foundHosts` (the Sources row's "no mapped repository is on <site> —
found github.com"); one that could not be read or parsed is an `origin` problem, named by the repo's basename only.

An MR belongs to the tickets `mrKeys` finds in its source branch and its title, through `keysInBranch` — the function a Jira session's branch is matched
with, so the two can never disagree. An MR that names none of its project's keys is dropped.

## The poller

`arm()` runs at bootstrap (after the Jira settings import has settled), on every repos save and from the sweep route. It sweeps at once, unless a next sweep is
already scheduled or one is in flight: a save then waits for the scheduled one, and if the one in flight ends with none scheduled, `arm()` runs again. A sweep
that maps zero projects on the site disarms. One sweep is in flight at a time.

**The cadence is a setting** (#527): the `gitlab-sync` settings document (`settings/gitlab-sync.json` is only the first-boot import's source), `{ "interval":
"15s" | "1m" | "5m" | "off" }`, one value per machine, picked on Jira › Setup's `GitLab` card; `1m` (`DEFAULT_GITLAB_INTERVAL`) when nothing valid is stored or
the database is unavailable. A change counts from the save and never sweeps by itself: the pending sweep is re-timed to it, an open 429 window still coming
first. `off` stops only the automatic sweeps: `Sync now`, a repos save and the cold-boot sweep still run, and the status keeps reading `connected`. The status
carries the effective value as `interval`, in every state.

**Per project, per sweep**: the opened MRs, then merged and closed MRs updated within `GITLAB_FINISHED_DAYS` (30), each `order_by=updated_at&sort=desc`, at
`GITLAB_PER_PAGE` (100) rows a page and at most `GITLAB_PAGES_PER_PROJECT` (5) pages in all — a list that still wants a page once they are spent sets
`capped`, and the order of the reads cuts `closed` first, then the oldest merged, and an open one only past 500 of them in one project. Then one detail read
per kept open MR, for its head pipeline, and — when it is due — its review. So a sweep's request count is bounded by
`1 + projects × 5 + open MRs × (1 + 3)` (the `1` being an identity read when one is due; the `3` the review's discussion pages), plus one identity read for each
401 that `/user` then answers well.

**Failure keeps the last answer.** A failed list keeps the project's MRs and `polledAt` and sets `failed` (a 403/404 is `cannot-read`, that project's problem
line; a 429, or a 401 that proves the token refused, stops the sweep without setting it); a failed detail read keeps that MR's last pipeline, and a failed
review read keeps its last good review flagged `failed`. One 429 stores one `retryAt`. A 2xx that cannot be read counts as a failed read (#865), except the MR
list, where an empty body or JSON of another shape reads as no MRs and replaces what was kept.

**Identity** (`GET /user`) is asked at bootstrap and whenever the SHA-256 fingerprint of (site, token) changes, independent of arming, so a refused token
shows even when no repo is mapped; a 401 inside a sweep forces a re-read, and an unanswered identity is retried after `GITLAB_IDENTITY_RETRY_MS`.

**State**, in precedence: `unconfigured`; `checking` (identity not answered for this pair); `rejected` (401/403 on `/user`); `unreachable` (no answer, a
5xx, a refused redirect or a 2xx that could not be read, from the identity or the last sweep — for `/user` also a 200 with no `username` and any other
status but a 429, which leaves the verdict as it was); then `idle` with zero mapped projects, else `connected`.

## CodeRabbit review state

The review project ([spec](../superpowers/specs/2026-11-13-coderabbit-review-design.md), mocks under
[`2026-11-13-coderabbit-review-mockups/`](../superpowers/specs/2026-11-13-coderabbit-review-mockups/)) adds one field to a cached open MR, `review:
GitlabReview | null`, and one action to Jira — `review`, which starts a session that asks CodeRabbit for a review or fixes what it found. The server stays
read-only toward GitLab: the trigger comment and the fixes are the session's, through `mr-review-loop` and its own project-scoped token.

**What is read.** After an open MR's detail read, `GET …/merge_requests/:iid/discussions?per_page=100&page=N`, at most `GITLAB_REVIEW_PAGES` (3) pages, when the
facts are due (`reviewDue`, `poller.service.ts`). A page that fails fails the whole read, so a fold is never built from a partial set; a full third page sets
`capped`. Merged and closed MRs are not read and carry `null`, meaning not read — never "no review".

**Facts, not a state.** `foldReview` reads the bot's username from `BM_GITLAB_REVIEW_BOT` (default `coderabbitai`). A trigger is a person's note with a line
beginning `@<bot> review` or `@<bot> full review`; a finding is a discussion opened by the bot with a resolvable note, open until every resolvable note in it is
resolved; its severity is the bold badge on the note's first line. A round lands on the bot's `Actionable comments posted:` note or on the bot's edited reply in
the trigger's own discussion, whichever is earlier; `commitsSince` sums the `added N commit(s)` system notes after the landing. The state — `none`, `reviewing`,
`open`, `stale`, `clean`, `unknown` — is `reviewState(review, now)` in `shared/review.ts`, derived where it is drawn, so a trigger that never lands stops
reading `reviewing` after 30 minutes without any sweep noticing. `reviewHalf(state)` maps it to what a button may do: `open` fixes, `none` and `stale` request,
the rest offer nothing.

**Dispatch reads the cache.** `findMr` and `reposFor` answer review dispatch from memory (see [jira.md](jira.md#the-review-action)); no request is made for a
click, so a review is decided on the age of the last read and the sheet's half is re-derived and refused with a 409 when it moved.

## Routes

- **`GET /api/gitlab`** → `GitlabPayload { status, jiraProjects, mrs }`, built from memory after one settings read (the interval, which falls back to the default). `status` is `GitlabStatus` (state, site, user, `armed`,
  `retryAt`, `mappedRepos`, `foundHosts`, `problems`, `interval`); `jiraProjects` maps each Jira key to its `GitlabProjectView`s (`path`, `repo`, `polledAt`,
  `capped`, `failed`, `repos` — the review candidates); `mrs` is every cached `GitlabMr` with its `keys`, `review` and `changes` (`{ files, capped }` from the
  open MR's detail read, `null` when not read or merged/closed). Each also carries `headSha`, GitLab's `sha` from the MR list (`null` when the payload omits
  it).
- **`POST /api/gitlab/sweep`** (`SameOriginPostGuard`) → `arm()`, then `sweepNow()`: 200 `{ ok: true }`, 409 when not armed, 429 with `retryAt` inside the
  window. It waits for the sweep up to `GITLAB_SWEEP_WAIT_MS`, then answers 200 and lets the sweep finish behind it. The Sources row's Read again calls it
  beside the GitHub and Jira sweeps (`lib/sweep.ts`).
- **`POST /api/gitlab/sync`** `{ interval }` (`SameOriginPostGuard`) → writes the `gitlab-sync` document and calls `reschedule()`, answering 200 `{ interval }` read
  back from it: 400 for a body that is not an object or an interval outside `SYNC_INTERVALS`, 409 for a lost compare-and-set, 503 for an unavailable database. Allowed while GitLab is unconfigured. [The poller](#the-poller) has the cadence rules.

<!-- docs-sync:
  sources:
    - server/src/gitlab
  kind: subsystem
  verified: 336aaafea17d20daf3bc1f8eef3b6bb1ef5cd490
-->
