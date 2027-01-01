# The API

Nest, one process, every route under `/api`. This page holds what something outside this repo's browser client depends on: the routes a skill's tool, another
board or Lookout calls, the stores, the environment and which modules may call out. A route only the client calls is read from its controller, its request and
response types from `shared/types.ts`; why a module behaves as it does is in the comment at the code. The server writes no item file and no run file.

## Modules

One directory each under `server/src/`: `health/`, `database/`, `items/`, `agents/`, `tracker/`, `jira/`, `gitlab/`, `orchestrator/`, `hub/`, `releases/`,
`tick/`, `pr-merge/`, `settings/` and `registry/`. Only `agents/`, `tracker/`, `jira/` and `gitlab/` make outbound calls (`agents/dashboards/` is part of
`agents/`; `database/` connects to MongoDB). `registry/` reads `~/.backlog-manager/registry.json` and never writes it. Every POST that does something carries
the origin guard (`server/src/origin.guard.ts`): `403` for a body that is not `application/json` or for another origin's request. A request with no `Origin`
passes, which is how the skills' tools call. In front of every route is the Host allowlist (`server/src/allowed-hosts.ts`): `403 { error: 'unrecognised Host
header' }`.

### `items/`

| Route | Outside caller | Request | Answers |
| --- | --- | --- | --- |
| `GET /api/projects` | another board (`agents/dashboards/remote-board.util.ts`), matching by repo | none | 200 `ProjectSummary[]`; 503 when the registry cannot be read |
| `GET /api/items` | `backlog.mjs`, `orchestrate.mjs`, `tick.mjs` | none | 200 `ItemsIndex`; 503 as above |
| `GET /api/items/body` | the same three tools | `?path=` — an item file under the `backlog/` of a registered files project, or a `gh:<owner>/<repo>#<n>` URN | 200 `text/plain` Markdown with `x-bm-body-hash`, the sha256 of that text; 404 when there is none to serve. A URN is served from the poller's cache only, so it is 404 until the repo's first poll after a restart |
| `GET /api/items/claim` | `backlog.mjs`, `orchestrate.mjs` | `?project=&id=` | 200 the lowest live claim, else the newest one (released or expired: read `record`; one that lost its race is passed over), else `null`; from the poller's cache, or from one fresh read of the comments when the cache holds no claim. 400 blank parameter; 404 an unregistered or files project, a source this build cannot write to, or an `id` that names no issue there; 502, 503 and 429 as the writes |
| `GET /api/health` (`health/`) | `tick.mjs`, which tells a restarted API by `bootedAt` | none | always 200 `{ ok: true, bootedAt, db: 'connected' \| 'unavailable' }` |

A scan that cannot read something reports it in `ItemsIndex.errors` and lists the rest.

#### The write side (task-46, spec §6.2)

Twelve POST routes under `/api/items/`, in `items-write.controller.ts`, for tracker projects only. `backlog.mjs` calls all of them but `queue`;
`orchestrate.mjs` calls `heartbeat`, `release`, `queue`, `claim`, `state` and `comment`;
`tick.mjs` calls `comment`.

| Route       | Body                                                      | Does                                                                                                                                                 | Answers                                        |
| ----------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `create`    | `project, section, title, body, kind?, runnerFix?, planReview?, points?, from?` | labels from the section (`type:*`), `kind:*` and `runner-fix`; `from` prepends `_From #n._`; `out-of-scope` creates untyped and closes `not_planned` — a failed close is refused naming the open issue and `move #n out-of-scope` (#348) | 201 `{ id, urn, url, number }`                 |
| `state`     | `project, id, status, outcome?`                           | posts `outcome` as a comment FIRST, then closes `completed`/`not_planned`, or reopens for `status: 'open'` (#1022, sent by `orchestrate.mjs reopen-merged` alone; an issue already open gets no comment and no PATCH). Labels and claims untouched. Replay-safe (#348): reads the issue fresh, refuses 409 anything over `not_planned` (`already out-of-scope — rejection is terminal`), answers `done` over a done issue — GitHub's close on a `Fixes #<n>` push — by posting the outcome without re-closing, and skips a comment that already carries the outcome. 400 to an `outcome` with a `bm:` comment marker on line 1, before anything is posted or closed (#914) | 201 `{ id, status, url }`                      |
| `claim`     | `project, id, phase, session, host?, run?, next?`         | [the claim protocol](invariants.md#the-claim-protocol-lowest-live-comment-id-wins); `run` is a `ClaimRun` validated field by field, and a live claim carrying the SAME `run.runId` is taken over, not contested. `host` (bug-46) is the claiming machine, a non-empty string or a 400, CLI-sent and never derived here — this server may be in the compose stack, where `os.hostname()` is a container id. Written into the record only when sent, and echoed in a 409's `holder`. `next` is the issue numbers a groom of several items has not come to yet: beside `phase: 'groom'` only, a non-empty array of distinct positive integers without the claimed one, else a 400 | 201 `{ commentId, record }` / 409 `{ error, holder }`; a done issue's 409 has no `holder` |
| `release`   | `project, id, commentId, session, reason, counters?, runId?, host?` | edits `released` into the claim, writes `counters` verbatim, removes `in-progress`; `runId` (bug-42) is the RUN asserting it owns the claim, which is what lets an abort session release a live claim it does not hold. `host` (bug-48) is the MACHINE asserting the same — a live claim whose recorded `host` matches may be released, which is how `backlog.mjs abort` clears a hand session killed mid-item; the proof that the holder is gone lives in the CLI, and a claim with no recorded `host` matches nothing. Reasons `aborted` and `stale`, and no other, also clear the issue's assignees. A claim whose heartbeat has expired may be released by anyone | 201 `{ commentId, record }` / 409: `{ error, holder }` for a live claim the caller has no right to, no `holder` for one already released |
| `heartbeat` | `project, id, commentId, session, runId?, state?, finished?` | re-stamps `heartbeat`; carries the opaque `ClaimState` (read tolerantly by the remote-run assembly). `finished` (task-48) is also accepted on a RELEASED claim, where it sets `finished` alone. `session` is required and only the holder or the claim's own run may beat — `release`'s triple minus its dead-claim clause, since reviving a dead claim is the harm (bug-45) | 201 `{ commentId, record }` / 409: `{ error, holder }` for another session's claim, no `holder` for the caller's own released one |
| `body`      | `project, id, body, ifUpdatedAt, runnerFix?, planReview?, session?`    | one fresh `GET`, then `PATCH` only if the stamp matches, or the body the cache recorded at exactly that stamp equals the fresh body (a claim's own label/comment writes move the stamp — bug #220; the per-stamp record survives a poll — bug #234); `runnerFix` adds/removes the `runner-fix` label AFTER the patch, and ABSENT leaves it alone. `session` (#341) is the caller's own session id: when it holds a LIVE claim on the issue, the claim comment gains `pin` — `bodyHash` of the body GitHub's PATCH answered — inside the same per-URN chain; no session, or no live claim held by it, pins nothing and the write still lands. A pin that was due and failed is `pinWarning`, never a refusal | 201 `{ id, updatedAt, pinWarning? }` / 409 `{ updatedAt }`  |
| `comment`   | `project, id, body`                                       | appends a comment; a body with the claim marker on line 1 is a 400, since a claim is taken through `claim` (#914)                                  | 201 `{ commentId, url }`                       |
| `queue`     | `project, id, queued`                                     | adds (`true`) or removes (`false`) `orchestrator:queued` (task-52); `queued` must be a literal boolean or a 400, and a removal's GitHub 404 is SUCCESS — every `false` caller is a sweep | 201 `{ id, queued }`                           |
| `review`    | `project, id, inReview`                                   | adds (`true`) or removes (`false`) `in-review` (`backlog-execute` adds it, in both finish modes); `queue`'s twin — a literal boolean or a 400, a removal's 404 is SUCCESS | 201 `{ id, inReview }` |
| `plan-review` | `project, id, planReview, ifBodyHash?`                  | adds (`true`) or removes (`false`) `plan-review` (backlog-tick); `review`'s twin — a literal boolean or a 400, a removal's 404 is SUCCESS. `create` takes the same mark as an optional `planReview`, in the same write as the plan; `body` takes it too, as a second write: the label goes on before the body and comes off after it, so a failed removal is refused though the body is written. `ifBodyHash` (#884) is the hash of the body the caller read (`GET /api/items/body`'s `x-bm-body-hash`): the issue is read fresh first, and another body is a 409 with no label touched; absent checks nothing (the CLI's request; the board always sends it), blank or a non-string is a 400 | 201 `{ id, planReview }` / 409 `{ updatedAt }` |
| `points`    | `project, id, points`                                     | sets (`1, 2, 3, 5, 8, 13`) or clears (`null`) the item's story points: reads the issue fresh, adds the `points:<n>` label, then removes any other one, in that order, so a call that half lands leaves two scores (read as the higher, and reported) and never none. Any other value, an absent key included, is a 400; setting one on an item that is not a bug or a task is a 409. `create` takes an optional `points` in the same vocabulary | 201 `{ id, points }` |
| `unhold`    | `project, id, commentId, session?`                        | ends the hold a run's stop put on the item, by stamping `cleared` on the claim comment `commentId` names; no label moves. Decided over a fresh read: a repeat writes nothing and succeeds, an item a run is on again, one stopped again since (`#<n> was stopped again since — reload and read the new reason`) and one that is not on hold are 409s. `commentId` is a positive integer or a 400 | 201 `{ id }` / 409, with a `holder` when a run is on the item again |

Every body also needs `project` and `id` (`create`: no `id`); a missing one is a 400. All these routes refuse in this order, and Does and Answers above say what
each one adds.

- **Before GitHub is asked anything, so nothing is written:** a malformed body 400; an unregistered project 404; a files project 400
  `this project's items are files — the skills write them directly`; a source this build cannot write to 400 with the reason; a marker that names no valid repo
  502 with `status: 0`; no token 503; an `id` that is neither a number nor a URN of that repo 404; sync off for the repo 409.
- **After GitHub was asked:** not found 404; conflict 409 `{ error, holder, updatedAt }`; rate limited 429 `{ error, resetAt }`; anything else 502
  `{ error, status }`. One of these does not always mean that nothing was written: `create` (`out-of-scope`), `state` (with an `outcome`), `claim`, `body` (with
  `planReview`) and `points` write more than once, and an earlier write stays when a later one fails.

Writes to one item run one at a time in this process; `create` has no item yet and is not queued.

### `tracker/`

`GET /api/trackers` — `orchestrate.mjs` and `tick.mjs`. 200 `TrackersPayload`: `platforms` (`hasToken`, `login`, the rate limit; never the token) and one row
per registered project with its `source`, `repo`, `polledAt`, `access`, `detail` and sync `interval`; 503 when the registry cannot be read. `tick.mjs` stays
idle until the project's row has `access: 'ok'` and a `polledAt`, and `GET /api/items` lists at least one item for it: the cache is in memory and a restart
empties it (#332). `orchestrate.mjs` does not check that: it uses `polledAt` to time its one re-read and to say how old the queue is, and `login` for the
`@mention`.

`GET /api/github/calls` — a person with `curl`. 200 `{ rest, graphql }`, each `{ current, previous }`: what this server sent GitHub in that rate window, in
memory. `total` beside `limit − remaining` says whether this server or another `gh` spent the budget. A spent REST window also logs
`GitHub REST budget exhausted`.

### `jira/`

`skills/jira/tools/jira.mjs` calls `GET /api/jira`, `GET /api/jira/issue/:key`, `GET /api/jira/issue/:key/thread`, `POST /api/jira/issue/assign`,
`POST /api/jira/issue/transition` and `POST /api/jira/mentions/draft`. Their shapes and refusals are in [jira.md](jira.md#routes). GitLab has no outside caller
([gitlab.md](gitlab.md#routes)).

### `agents/`

The routes a tool calls here, both from `jira.mjs`, both guarded, both answering 200:

| Route | Body | Answers |
| --- | --- | --- |
| `POST /api/agents/jira-link` | `{ key, sessionId }` | `{ ok: true, linked: 'added' \| 'exists' }`; 400 a bad key or session id; 409 agents off, a session the dashboard does not know, or a link that could not be made; 503 while the link store is not loaded; Jira's own status when the ticket cannot be read; 502 when the dashboard cannot be read |
| `POST /api/agents/jira-unlink` | `{ key, sessionId }` | `{ ok: true }`, with agents off too; 400 as above; 404 not linked; 409 for a `run` or `reply` link; 503 while the link store is not loaded |

`GET /api/dashboards/usage?account=` — `tick.mjs`. Always 200 `{ usage: { fiveHour: { pct, resetsAt }, fetchedAt } | null }`. Without `account` it is the
home dashboard's default account, never this board's pick. `null` is "no reading", not "no usage": `tick.mjs` goes on as if no cap applied.

These `/api/agents/*` routes can lead to a Claude Code session on a dashboard:

| Route | With `BM_AGENTS` on | With it off |
| --- | --- | --- |
| `dispatch`, `orchestrate`, `resume`, `dispatch-groom`, `groom-finish`, `dispatch-jira`, `dispatch-pr-resolve`, `dispatch-resolve-parked` | starts a session | refuses |
| `stop` | records the stop, then starts a `/backlog-orchestrate --abort` session; when it cannot, `abortRefused` says why | records the stop and answers 200 with `abortRefused`; starts nothing |
| `jira-open-desktop` | has the dashboard open an existing session again, in the desktop app | refuses, 409 |
| `watchdog/config` | a save can start a resume at once | saves; starts nothing |

The watchdog also resumes a crashed run by itself, with no route called.

##### Launching on another machine

This board reads another machine's board through `GET <bmUrl>/api/projects` only, with no token and no redirect followed, and takes from the entry that names
the same GitHub repo its `path` there and its sync interval. A launch then goes to that machine's dashboard, never to its board.

### `orchestrator/`

`GET /api/orchestrator/runs` — `tick.mjs`, asking whether the project is busy. 200 `OrchestratorRunsPayload`: `runs` (this machine's run files, each with
`fresh`), `starting` (launched from this board, no run file yet), `remote` (other machines' runs, derived from claim comments; never members of `runs`),
`remoteStarting` and `usageHold`. It answers 200 while MongoDB is down.

### `hub/` — Hub widgets

`/api/hub/widgets` and everything under it is Lookout's widget catalog, contract v1, through the `lookout-widgets` package: four tiles (`open-total`,
`projects`, `run`, `prs`) declared in `server/src/hub/hub-widgets.ts`. No tile declares an action, so anything but a declared read is a 404. Lookout polls it
server-side over the tailnet and gives a read 5 s; a slower one is a failed fetch there.

### `settings/` — the reviewer

`~/.backlog-manager/settings/review.json` (`$BM_REVIEW_FILE`) holds the `ReviewConfig` that says which model and effort review a change. The server writes it
(`POST /api/settings/review`, the whole value each time); `skills/backlog-review/tools/review.mjs` reads the same file whenever it is given no
`--review-*` flag and no `--defaults`. A missing file is the defaults; an unusable one is the defaults with a warning, and the next save replaces it.

### `settings/` — the orchestrator's plugin allowlist

`~/.backlog-manager/settings/headless.json` (`$BM_HEADLESS_FILE`) holds the plugins a run's per-item sessions load. The server writes it
(`POST /api/settings/headless`); `orchestrate.mjs headless-settings` reads it at every launch and trims nothing when the file exists and cannot be read, so the
board refuses to overwrite such a file. A missing file means the default plugins, `enabled: false` trims nothing, and `backlog-manager` is always kept.

### `tick/` — the tick breaker's board

`~/.backlog-manager/settings/tick.json` (`$BM_TICK_FILE`) holds the breaker's limits (`haltAfter`), the machine's caps (`maxPlans`, `maxPrs`, `maxUsage`,
`maxPoints`), `lowRiskAutoMerge` (lets a tick arm a merge) and each project's reset time. The server writes it and `tick.mjs` reads it. A missing file means
the defaults; with one that cannot be read `tick.mjs` starts nothing, and the server's writes are refused with a 409 and never replace it. The tick home
(`~/.backlog-manager/tick/`, `$BM_TICK_HOME`) goes the other way: `tick.mjs` writes it and the server only reads.

### `pr-merge/` — the PR merge rules and log

`~/.backlog-manager/settings/pr-merge.json` (`$BM_PR_MERGE_FILE`) holds what a `pr-merge.mjs` run may do. The server writes it (`POST /api/pr-merge/config`)
and the script reads it, at the start of a run and again before every write to GitHub, so the switch stops a run that is going. A missing file means off; one
that cannot be read merges nothing, and the server's writes are refused with a 409 and never replace it.
The home (`~/.backlog-manager/pr-merge/`, `$BM_PR_MERGE_HOME`) goes the other way: `pr-merge.mjs` writes `state.json` and `log.jsonl` and the server only
reads. No route starts a run. `GET /api/pr-merge/repos` is apart from the status read because it runs git once per files project.

### `database/` — the state store

One MongoDB, a one-member replica set (the first-boot import and the Jira skill reorder run in a transaction, which a standalone `mongod` refuses), holds the
server's settings and Jira state. `BM_MONGO_URL` names it. The server boots with it down: a route that needs the store answers 503
`{ error: 'database unavailable' }`, or a sentence that says why while a store's import is refused or failing; a save that lost a race twice answers 409; and
most reads that only decorate a page fall back to a default. Why: [invariants.md](invariants.md#the-state-store-is-mongodb-and-the-server-boots-without-it).

A store that was once a JSON file under `~/.backlog-manager/settings/` is imported from it at first boot, and the file is renamed `<name>.migrated-<ISO>`.
Keep that file: if the Mongo volume is lost, the next boot imports the newest one, unless the store already holds documents. It is as old as the
first import, so later changes are gone. "Bad file" below is what a file that cannot be parsed does: `empty` starts the store empty and records that, so a
repaired file is not read; `refuse` answers 503 until a person fixes the file and restarts.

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

Two collections belong to the import itself: `migrations` records each store's outcome, and `importUnplaced` keeps the entries it could not place. The
`settings` collection holds one small value per document, changed by compare-and-set. A tier 1 store lives in the server's memory and is written through to
MongoDB behind it (`database/write-through.ts`), except the Jira mention dismissals and drafts, which are written to MongoDB first and answer 503 when that
fails, and a reply's `uncertain` mark, which is saved before the reply is sent.

Among the files that stay outside MongoDB: `registry.json` (written by `backlog.mjs`); each project's `backlog/` (written by the skills);
`orchestrator/` (run state, written by `orchestrate.mjs`, read by the server); `settings/orchestrator-control/` (a pause or stop request, written by the server,
read by `orchestrate.mjs`); `review.json`, `headless.json`, `tick.json`, `pr-merge.json` and the tick and PR merge homes (above).

## Interfaces

Outbound destinations, each reached through one module of the server; the browser makes no API call to any of them:

| Destination | Module | Credential |
| --- | --- | --- |
| the dashboard (`BM_AGENTS_URL`) | `agents/` | `BM_AGENTS_TOKEN` |
| other machines' dashboards and boards (the `dashboards` settings) | `agents/dashboards/` | `BM_AGENTS_TOKEN_<NAME>` to a dashboard; none to a board |
| `api.github.com` | `tracker/` | `BM_GITHUB_TOKEN` |
| `api.atlassian.com`, and `<BM_JIRA_SITE>` for two probes | `jira/` | `BM_JIRA_EMAIL` with `BM_JIRA_TOKEN` |
| `<BM_GITLAB_SITE>`, `GET` only | `gitlab/` | `BM_GITLAB_TOKEN` |

Environment keys the server reads. Path overrides (`*_FILE`, `*_HOME`, `BM_RELEASES_ROOT`) and the CLIs' own keys are in the
[README's Configuration](../../README.md#configuration).

| Key | Default | Opens |
| --- | --- | --- |
| `PORT`, `BM_BIND` | `4322`, `127.0.0.1` | where the API listens |
| `BM_ALLOWED_HOSTS` | empty | extra `Host` names, beyond IP literals, `localhost` and `.ts.net` |
| `BM_MONGO_URL` | `mongodb://127.0.0.1:27018/backlog-manager?replicaSet=rs0&directConnection=true` | the state store |
| `BM_AGENTS` | off; `on`, `1` or `true` enable | starting, stopping and watching sessions on a dashboard |
| `BM_AGENTS_URL` | `http://127.0.0.1:4173` | the home dashboard |
| `BM_AGENTS_TOKEN`, `BM_AGENTS_TOKEN_<NAME>` | empty | the home and remote dashboards' tokens |
| `BM_MACHINE_NAME` | empty | this machine's name, for the **Release claim** check and PR origin stamps |
| `BM_WATCHDOG` | on; `off` disables | the run watchdog |
| `BM_GITHUB_TOKEN` | empty | the tracker poller and GitHub › PRs |
| `BM_JIRA_SITE`, `BM_JIRA_EMAIL`, `BM_JIRA_TOKEN` | empty, all three or none | the Jira poller and routes |
| `BM_GITLAB_SITE`, `BM_GITLAB_TOKEN` | empty, both or none | the GitLab reads |
| `BM_GITLAB_REVIEW_BOT` | `coderabbitai` | whose review discussions are folded |
| `BM_REPO_ROOTS` | set by compose | tells a path outside every mount from a missing one |

## Invariants

The rules that bind more than one program are in [invariants.md](invariants.md), or, where two programs keep a copy of the same code, in the
`test/guards/*-twin.test.ts` suite that holds the copies together. The rest are in the comments of the modules they govern.

<!-- docs-sync:
  sources:
    - server/src
  kind: subsystem
  verified: 92112895036f9d7b1f3e1fbcbb01d2bf5c1b4614
-->
