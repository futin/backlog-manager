# Jira

The Jira Cloud integration ([spec](../superpowers/specs/2026-10-15-jira-integration-design.md)): a parallel subsystem beside the item
sources, not a third source. A Jira board is a set of issue keys and saved JQL held in this machine's MongoDB; it has no `backlog/`, no `source.json` and no
registry entry, and nothing in `items/` knows it exists. This doc holds what Jira and the programs around it must agree on: the credentials, the calls to Jira
and the facts they were probed against, the stored shapes, the routes, the `jira` skill's CLI and the rules of a Jira session.

A Run can have a branch and its own git worktree ([spec](../superpowers/specs/2026-10-20-jira-repo-branch-design.md)). The server reads the mapped repos' git and
never writes it — [invariants](invariants.md#the-server-never-writes-git).

`server/src/jira/` is the one module that talks to Atlassian; the calls to the dashboard that a Run needs are in `server/src/agents/`, and that edge runs
agents → jira, never back. The GitLab merge requests the Jira views draw come from [gitlab.md](gitlab.md).

## Scopes — what lives where

- **Per machine, in `.env`**: `BM_JIRA_SITE` (a hostname only, `acme.atlassian.net`), `BM_JIRA_EMAIL` and `BM_JIRA_TOKEN`. A scoped API token needs
  `read:jira-work`, `write:jira-work` and `read:jira-user`, and `write:comment:jira` to post a mention reply; a classic token works as it is. All three or none:
  any one missing (or blank) is `configured: false`, and the routes answer 503, with the exceptions listed under [Routes](#routes). Compose passes each through
  as `'${BM_JIRA_<NAME>:-}'`, never a literal.
- **Per machine, in MongoDB** (the `jiraBoards`, `jiraRepos`, `jiraRepoDefaults`, `jiraSkills` and `jiraBuiltinModels` collections plus a `jira-extra` settings
  document; `settings/jira.json`, `BM_JIRA_FILE`, is only the first-boot import's source, and it reads `{ boards, repos, repoDefaults, skills }` only —
  `builtinModels` has no file form): `{ boards, repos, repoDefaults, skills, builtinModels }`. The server is its one writer since phase 2 — the Setup page's
  boards and repository map, and since phase 5a its skills, through the eight config write routes below — and every reader reads the collections fresh, every
  writer touching one entry but `writeSkillOrder`. A skill is `{ id, name, prompt, group, model?, effort? }` with an `s_` id: a template the Run launch sheet
  offers beside the two built-ins, filled in by the composer (below). `group` is `run` or `review` (Jira review skills): an absent key reads `run`, so no file
  migrates, and a review skill is the prompt an open MR's `Review ▾` starts on that MR's source branch ([below](#the-review-skill-action)); a bad value drops
  the entry with a warning. `model` and `effort` are the pair the launch sheet preselects for the skill: a stored alias from `MODELS` / `EFFORTS`
  (`shared/agent.ts`), the bare alias, absent meaning "Settings default". A stored value outside those lists reads as ABSENT — the skill is kept, only that
  field falls back — and clearing a field on update is `$unset`, never `$set: undefined`. The three built-ins that start a headless session with a pair
  (`execute`, `context`, `review`; `reply` has none) keep theirs in `builtinModels`, `{ [builtin]: { model?, effort? } }`; the status payload carries it under
  that name and an absent key means both unset. `repoDefaults` maps an absolute mapped path to `{ base?, namePattern? }`: the base a New branch is cut from and
  the pattern it is named by, per PATH because one checkout can serve two projects.
- **Per project: nothing.** A mapped repository is a path in the stored mapping and never enters `registry.json`. Under compose it has to sit under one of the two
  read-only mounts, `BM_PROJECT_ROOT` or `BM_JIRA_REPO_ROOT` (both passed to the server as `BM_REPO_ROOTS`), or its refs read as `not mounted into the board`.
  A root that does not exist on the host is created by Docker's bind mount, as an empty directory (root-owned on Linux), so set `BM_JIRA_REPO_ROOT` to a
  directory that already exists on a machine without `~/Documents/timify-projects`.

The reader is `JiraConfigRepository`, which reads the collections fresh on every use. A database that cannot be reached, or a `jira.json` the first-boot import
refused, makes that read throw: the status payload then carries `configUnreadable: 'database unavailable'` with no boards, repos or skills, anything that gates
a write or a spawn answers 503, and the poller's sweep reads it as no boards and prunes nothing. A bad entry in a store that does read falls back one entry at a
time, and an `interval` that is missing or unknown reads `1m`.

## Shapes

All in `shared/types.ts`. What the types do not say: `JiraBoard.interval` is a `SyncInterval` and `DEFAULT_JIRA_INTERVAL` is `1m`; `JiraIssueWriteResult` is
`{ ok: true, reread: boolean }`, the answer of both issue writes; `JiraStatusPayload.live` and `JiraIssueDetail.session` are filled by the controller from the
link store, not by the poller. `JiraAccess` is `ok | unconfigured | unsupported | unauthorized | forbidden | rate-limited | unreachable`; `JiraTokenKind` is
`classic | scoped`. A key is `isJiraKey` (`^[A-Z][A-Z0-9_]+-\d+$`).

## Routes

Every route is under `/api/jira` and behind the global Host allowlist. Inside each method the order is fixed: validate the parameter, then refuse when
unconfigured, then ask the poller — so a malformed request never reads as an environment problem.

| route                             | answers                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/jira`                   | `JiraStatusPayload`, from memory, the env and the stored Jira settings — no outbound call; 200 with `configured: false` when unconfigured     |
| `GET /api/jira/boards/:id/issues` | `{ issues, polledAt }` from the cache; 404 `unknown board` for an id that is not a `b_` id or not in the settings               |
| `GET /api/jira/issue/:key`        | `JiraIssueDetail`, read fresh (issue, children — the first 200, `childrenTruncated` when Jira had more — transitions); `?format=text` → the ticket block as `text/plain` (a cut list reads `Subtasks (200+):` and `+170+ more`); 400 bad key/format |
| `GET /api/jira/issue/:key/transitions` | `JiraIssueTransitions` `{ key, status, transitions }`, read fresh in ONE Jira call (`issue/{key}?fields=status&expand=transitions`) — the board drag's read; 400 bad key, 503, then the detail's failure mapping |
| `GET /api/jira/search?q=`         | ≤ 20 issues for the roots picker; `q` required (400), trimmed, blank → `[]` with no call, over 100 characters → 400            |
| `GET /api/jira/projects`          | every project the credentials see, `{ key, name }[]` sorted by key, paged by `startAt`                                          |
| `GET /api/jira/statuses?board=`   | `{ statuses: { name, category }[] }` — the Status filter's catalogue: `project/{key}/statuses` for every project the board's cached issues and roots name (≤ 10), limited to the issue types on the board (all while it holds none), each project cached in memory for an hour (`JIRA_STATUSES_TTL_MS`), a project's 403/404 kept as empty, and reads at once sharing one Jira call per project; 404 `unknown board` for a missing, malformed or unknown id |
| `GET /api/jira/jql/check?jql=`    | `{ ok: true, count }` or `{ ok: false, message }` (Jira rejected it — still a 200); `jql` required, over 2 000 characters → 400; a check whose caller has gone when Jira's parse answers sends no count call |
| `GET /api/jira/prompt?key&action&repo&mode&branch&base&openMr&review&target&mrProject&mrIid&half&mrUrl&mrSource&mrTarget` | `text/plain`: `composeJiraPrompt`'s answer (`mrProject`, `mrIid` and `half` for `action=review`, the iid a string here; a skill takes the five `mrProject`, `mrIid`, `mrUrl`, `mrSource`, `mrTarget` and no `half`). Refusals in order: 400 `invalid issue key`, 400 `action must be execute, context, review, reply or skill:<id>`, 400 `repo is required`, for `action=review` 400 `mr must be { project, iid }` and 400 `half must be request, fix or trigger`, for a skill 400 `half is the review bot's only` and, when any `mr*` key is sent, 400 `mr must be { project, iid, url, source, target }`, for `action=reply` 400 `a reply takes mode none, no assign, no transition and no edited prompt` (`REPLY_SHAPE_ERROR`, when the branch fields are wider than mode `none`), the branch choice's 400s (`parseBranchChoice`), 503 (not configured, or `database unavailable`), 400 `unknown skill <id>` and a skill's group/MR pairing (400 `<name> is a review skill and needs an MR` / `<name> is a run skill and takes no MR`), the issue read (§8), 400 `<repo> is not mapped to <PROJECT>` (`repos[detail.project.key]`, repo normalised like a stored path) — for `action=reply` 400 `<repo> is not mapped to any Jira project` instead (`anyProjectRepoOrThrow`) — the refs' 409s (`resolveWorkspace`), 400 `prompt too long` |
| `GET /api/jira/refs?repo&key`     | `JiraRepoRefs` for one mapped repo, as of its last fetch. 400 `repo is required`, 400 `invalid issue key` (`key` is optional), 503 (not configured, or `database unavailable`), 400 `<repo> is not mapped`; an unreadable repo is a 200 with `available: false` and its reason |
| `GET /api/jira/worktrees`         | `{ worktrees, unavailable }` — every working tree of every distinct mapped path, and each repo that could not be read with its reason; never an error for one repo |
| `GET /api/jira/issue/:key/thread`  | `JiraThreadPayload` `{ key, total, truncated, comments }`, the ticket's newest comments, oldest first, read fresh; 400 `invalid issue key`, 503 unconfigured, 404 `<KEY> is not readable` for Jira's 403 or 404, anything else as the failure table below |
| `POST /api/jira/mentions/draft` `{ key, sessionId, text }` | the mentions payload; behind `SameOriginPostGuard`; one draft per key, a later one replacing it. Refusals in order: 400 `invalid issue key`, 400 `invalid session id`, 400 `text must be a non-empty string` or `text too long`, 503 not configured, 503 `database unavailable`, 409 `no reply session for <KEY>` unless a live `reply` link has this key and session |
| `GET /api/jira/sessions?open=1`   | `JiraSessionsPayload` — every link, live and ended, with its derived `state`, the dashboard's `row` (`null` for an ended link or a live one the dashboard does not list), `stateSince` and `folders` (the folders a live link's session counts for, by its `repo` and by its row's path; `null` for an ended one), plus `reachable`, `rowsAt` and `saveError` (the link store's latest failed save, `null` once one lands; the List draws it as an amber line above the rows); no outbound call — memory, plus each live link's `.git` files for `folders` — and answered while unconfigured; 503 `database unavailable` until the link store has loaded. `?open=1` marks a Jira page open, which quickens the reconciler |

Every route but the first, `/sessions` and the mentions pair answers 503 `Jira is not configured` while unconfigured; `GET /mentions` answers 200 `{ configured: false,
detail }` and `POST /mentions/sweep` answers 409 (the dismiss, restore, draft, discard and reply writes and `GET /issue/:key/thread` stay 503, after their 400s). `GET /api/jira` fills `live` from the link store in the
controller (the poller
never sees it; an unconfigured server keeps `{}`; only the live `run` links are in it), and `GET /api/jira/issue/:key` fills `session` the same way. A failed
Jira call is mapped
once, by `jiraHttpError`, to a body `{ error, access?, retryAt? }`:

| Jira                   | HTTP | `error`                                     |
| ---------------------- | ---- | ------------------------------------------- |
| 401                    | 503  | `Jira rejected the credentials`             |
| 403                    | 502  | `Jira refused: <message>`                   |
| 429                    | 503  | `Jira rate limit — retry after <instant>`   |
| transport, timeout (0) | 502  | `Jira unreachable: <message>`               |
| 400                    | 409  | `Jira refused: <message>`                   |
| 404                    | 404  | `issue not found`                           |
| any other status       | 502  | `Jira answered <status>`                    |

A read answered 2xx with a non-empty body that is not JSON is a `0` too (#865), so it lands in the transport row; a write answered that way keeps its status. An
empty body is a success with no data, for either.

Only a 401 (which resets `me` and restarts the boot retry) and a 429 (which opens the window) met on a ROUTE move the site-level `access`; anything else answers
its mapping and leaves `access` to the sweep. A read inside an open 429 window is refused with the same 503 and the STORED `retryAt`, with no call sent (the
preview's remembered ticket is still served). A read before the boot has a `cloudId` is refused from the boot state: the 401 mapping if that state is
`unauthorized`, else 502 `Jira unreachable`. A read against an `unsupported` site is refused the same way, as 502 `Jira unreachable: Jira Server/DC is not
supported`, but with `access: 'unsupported'` — what `GET /api/jira` says — rather than the `unreachable` its synthesised status would map to.

### The config write routes (phase 2; skills in 5a)

Eight config POSTs in `jira-write.controller.ts`, the only callers of the writers — POSTs because the app has no PUT or DELETE route anywhere. Each carries
`SameOriginPostGuard` (`application/json` and a same-origin `Origin`, 403 otherwise), and inside each the order is fixed: guard → validate (400, naming the
field) → configured (503 `Jira is not configured`) → write (404 / 409) → re-aim the poller, where the table names one (the sweep routes write nothing). Every
error body is `{ error }`, a sweep's 429 with `retryAt` beside it. They are not gated on `access`:
a save while the credential is rejected or the site `unsupported` touches only the database, and the sweep that follows is the poller's to skip.

| route                           | body                                    | answers                                                                                           |
| ------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `POST /api/jira/boards`         | `{ id?, name, interval, roots, queries }` | the board as stored, ids server-minted; waits for `boardSaved`; 404 for an `id` the store does not hold |
| `POST /api/jira/boards/delete`  | `{ id }`                                | `{ ok: true }`; drops the board's cache at once (`boardDeleted`) and re-`arm()`s; 404 for an unknown id, a second delete included |
| `POST /api/jira/sweep`          | none read                               | the `GET /api/jira` payload, `live` filled; the popover head's site-wide `Sync now`: forces every non-`off` board and sweeps once, joins a sweep in flight, answers `done` with no call inside `SWEEP_FLOOR_MS` (5 s) of the last one; 409 `{ error: 'Jira is not being polled' }` when nothing is armed, 429 `{ error: 'rate limited', retryAt }` inside a stored window (the only Jira sweep that refuses there); a 401/5xx is a 200 carrying `access` |
| `POST /api/jira/boards/sweep`   | `{ id }`                                | `{ ok: true }`; writes NOTHING — one board's `now`, from the chip popover's per-board icon or the Jira › Board band's `Sync now`: awaits `boardSaved(id)`, a save's own sweep, so a 429 window or an unanswered boot leaves the board owed rather than refusing; 503 `database unavailable` while the store cannot be read, 404 `unknown board` |
| `POST /api/jira/repos`          | `{ project, paths }`                    | `{ project, paths }` as stored, normalised and deduplicated; `[]` removes the project's key; re-aims no Jira poller; arms the session reconciler and the GitLab poller |
| `POST /api/jira/repo-defaults`  | `{ path, base, namePattern }`           | `{ path, base, namePattern }` as stored, `null` for unset; both `null` deletes the path's entry; a base failing Table A or a pattern failing `patternProblem` is a 400 naming the field; after the 503s, 400 `<path> is not mapped` unless SOME project maps it; re-aims nothing |
| `POST /api/jira/skills`         | `{ id?, name, prompt, group?, model?, effort? }` | the skill as stored, an `s_` id minted on create; a trimmed `name` of 1–60 and `prompt` of 1–2 000; 404 `unknown skill` for an `id` the store does not hold; 400 `group must be run or review`; `model` / `effort` a `MODELS` / `EFFORTS` alias, `null`, `''` or absent for unset (anything else a 400 naming the field), a create storing the fields present and an update `$set`ting the present ones and `$unset`ting the rest; a create without `group` stores `run`, an update without it keeps the stored one; re-aims nothing |
| `POST /api/jira/skills/delete`  | `{ id }`                                | `{ ok: true }`; 404 `unknown skill`, a second delete included                                      |
| `POST /api/jira/skills/order`   | `{ ids }`                               | `{ ok: true }`; the whole list in the new order; 400 for a non-array, an empty or non-string id, or `ids holds <id> twice`; 409 `the skill list changed since this page loaded — reload and try again; nothing was written` when the set is not exactly the stored skills' ids; an order already stored writes nothing; re-aims nothing |
| `POST /api/jira/builtin-models` | `{ builtin, model, effort }`          | `{ builtin, model?, effort? }` as stored, a key only when set; `builtin` is `execute`, `context` or `review` (400 `builtin must be execute, context or review` — `reply` has no pair), then the skills route's `model` / `effort` rules and sentences; both unset deletes the built-in's `jiraBuiltinModels` entry and answers `{ builtin }`; no 404 (a built-in is no stored id); re-aims nothing |

The field bounds are in `parseBoardWrite`, `parseReposWrite` and their siblings (`server/src/jira/config.util.ts`), each naming its field in the 400. On an
update a query keeps its id only when the stored board holds it, and every other query is minted a fresh `q_` id. A repo path is stored in one spelling
(`normaliseRepoPath`): trimmed, `~` expanded, absolute with no empty, `.` or `..` segment, one trailing `/` dropped.

The refusals are mapped once: an unreadable store (`DatabaseUnavailableError`, or an import the server refused) is a 503 through the global filter,
`JiraSkillOrderStaleError` a 409, `JiraUnknownIdError` a 404 `unknown board` or `unknown skill` by the entry kind it carries. Each writer touches one document,
never the whole store, except `writeSkillOrder`, which moves every skill in one transaction (`jira-config.repository.ts` says why), and the server is their only
caller ([invariants](invariants.md#the-jira-settings-have-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced)).

### The issue writes (phase 3)

Two more POSTs in the same controller, the first calls this server makes that change anything in Jira: `POST /api/jira/issue/assign` `{ key }` and
`POST /api/jira/issue/transition` `{ key, transitionId }`. The key travels in the body, not the path. They are the board's two writes to an issue's own
fields; its third Jira write is the mention reply (`POST /api/jira/mentions/reply`), and a fourth is a new rule, not another route
(`jira-write.controller.ts`). The order is the config writes'
(guard → validate → configured → the poller), and the controller maps what comes back through `unwrapJira` (§8's table above, `retryAt` verbatim) plus its two
own sentences.

| route                             | body                      | what the poller does                                                                                                                            |
| --------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/jira/issue/assign`     | `{ key }`                 | `PUT issue/{key}/assignee` with `{ accountId: <me> }` — the poller's own identity, never one from the request — then the splice                  |
| `POST /api/jira/issue/transition` | `{ key, transitionId }`   | a fresh `GET issue/{key}/transitions`, the id checked against it, then `POST issue/{key}/transitions` `{ transition: { id } }`, then the splice    |

Validation answers 400: `invalid issue key` (`isJiraKey`) and `transitionId must be a non-empty string` (a string of 1–64 characters; nothing more is asked
of its shape, because the offered-list check is the real validation). Unconfigured is 503 `Jira is not configured`. The refusals that send no call to Jira:

| refusal                                                                  | answer                                                                                    |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `access` is `unauthorized` — assign and transition both, `me` set or not | 503 `Jira rejected the credentials`, with `access: unauthorized`                          |
| assign, `me` unknown (the boot's `myself` has not answered)              | 503 `no identity` — `{ accountId: null }` would be an UNASSIGN, so it is never sent       |
| inside a 429 window                                                      | 503 with the STORED `retryAt`, as every read; a transition checks it again after its read |
| transition, the id not in the fresh offered list                         | 400 `transition not offered` — this server's own sentence, Jira is not asked              |

Assign is refused under `unauthorized` even while `me` is still set from before the 401; a transition needs no identity and is refused ONLY under
`unauthorized`, which the read gate alone would not do (a 401 keeps the `cloudId`). Jira's own refusals map through `jiraHttpError` unchanged — 403 → 502,
400 → 409 `Jira refused: <message>`, 404 → 404 `issue not found`. A 401 on the write itself is a route-met 401 like any other: it resets `me`, `GET /api/jira`
then says `unauthorized`, and the next issue write is refused with no call.

**The answer.** `200 { ok: true, reread }`. `reread` is true when the re-read of the issue after the write came back as an issue — even if the Done window then
dropped it, which is a good read this server would not show — and false when its 2xx body was not an issue or the call failed (its 401 or 429 still moves the
site state). A failed re-read after a landed write is NOT an error: the write cannot be un-happened, and a 4xx/5xx would invite a retry of a write that stood.
The next sweep corrects the cache.

**The splice.** After the write lands the poller reads the issue again and replaces it in every board cache that already holds the key; it never adds the key to a
board and leaves `polledAt` alone. A sweep that returns an older `updated` than the cached copy keeps the cached one (`keepNewer`). It only replaces: a key the
sweep did not return is dropped, so while Jira's search index lags a just-assigned issue can leave an `assignee = currentUser()` board for one sweep; that is
accepted.

## The poller

**Boot.** Four answers make a site usable, asked in order until each comes back and then not again for the process, except that `myself` is asked again after a
later 401: `cloudId` from the unauthenticated `GET https://<site>/_edge/tenant_info`; `serverInfo` through the gateway (a `deploymentType` other than `Cloud`,
or a 404, is `unsupported`, final); the gateway `myself`, then one `myself` at the site itself to tell `tokenKind` (200 `classic`, 401 `scoped`, anything else
`null`); and `GET field`, for the sprint field. No board is searched until all four are in; a failed boot call backs off 15 s, doubling to 5 min (a 429 opens
the window instead).

**Cadence and caps.** One chain ticks every `JIRA_POLL_MS` (15 s) while the site is configured and supported. A board never swept is due at once, `off`
included; after that it is due at its `interval`, and never when `off`, unless a save or that board's own `Sync now` forces it (`boardSaved`): it is then owed
until a sweep of it succeeds, and the route waits for that at most `JIRA_SAVE_SWEEP_WAIT_MS` (20 s). A board's queries then its roots, deduplicated by key, are
kept to `JIRA_BOARD_CAP` (500, reported as `truncated`); one query to `JIRA_QUERY_CAP` (200), one root and its `JIRA_DESCENDANT_ROUNDS` (2) rounds of `parent in
(…)` to `JIRA_ROOT_CAP` (200).

**Failures.** A transport failure, a 5xx, a 401 or a 429 keeps the board's last good list and `polledAt`; a 400, 403 or 404 becomes a `failures` row for that
root or query and the board proceeds. A 429 opens a window until its `Retry-After` (else 60 s) in which the sweep and the boot make no call and a route read is
refused up front (a call already past that gate still goes, and the prompt preview may still answer from a remembered ticket).

**The cache** is in memory and lost on restart; its age (`polledAt`) is a rendered value
([invariants](invariants.md#the-tracker-jira-pull-request-gitlab-and-jira-mentions-caches-are-the-five-caches-in-this-server-whose-age-is-a-rendered-value)). The
issue detail, the roots search, the project list and the JQL check are fresh reads, never cached, save the prompt preview, which may answer from a ticket up to
`JIRA_PREVIEW_TTL_MS` (60 s) old.

## Mentions (Jira mentions phase 1, [spec](../superpowers/specs/2026-11-16-jira-mentions-design.md))

The comments that @-mention the user and still wait on them, found by one JQL search (`comment ~ "<accountId>"` inside a 30-day window, done tickets left out)
and judged by `mentions-check.util.ts`: an open mention is not the user's own, is newer than the user's latest comment on that ticket and has not been dismissed.
The check rides the poller's tick, every `JIRA_MENTIONS_POLL_MS`, and shares the 429 window. `mentions.controller.ts`'s header documents its routes, their
refusals and why: the payload, `/mentions/sweep`, dismiss and restore, the thread read, and the reply's draft, discard and post.

**The reply.** `Draft a reply` starts a read-only session on the `reply` action (`dispatch-jira` with mode `none`; the repo may be mapped to any project, and the
key needs an open mention, else 400 `<KEY> has no open mention`). Its link is `how: 'reply'`, which never blocks, or is blocked by, a Run on the key; a second live
reply is a 409 `a reply is already being drafted for <KEY>`, and `jira-unlink` refuses it (409). The session reads with `jira.mjs show` and `jira.mjs thread` and hands its text over with `jira.mjs draft`; nothing reaches Jira
until a person presses Post. `POST /mentions/reply` is the one route that posts, threaded under the mention with `parentId` and retried once as a plain comment on
a 400. A post Jira never answered may have landed, so the next one on that key reads the thread first. Posting needs `write:comment:jira`.

## The skill (phase 4)

`skills/jira/tools/jira.mjs` is the CLI. Every command but `worktree` is a request to the server's own routes on `127.0.0.1:${BM_API_PORT || 4322}`, and the CLI
carries no Jira credential, so the server stays Jira's one caller; `jira.test.mjs` holds that.

| command                     | route(s)                                                                      | stdout                                              |
| --------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------- |
| `show <KEY>`                | `GET /api/jira/issue/:key?format=text`                                        | the ticket block, verbatim                          |
| `transitions <KEY>`         | `GET /api/jira/issue/:key`                                                    | `<id>\t<label>\t<category>`, one per transition     |
| `transition <KEY> <id\|name>` | `GET /api/jira/issue/:key`, then `POST /api/jira/issue/transition`            | `<KEY>: <label>`                                    |
| `assign <KEY>`              | `POST /api/jira/issue/assign`                                                 | `<KEY> assigned to you`                             |
| `link <KEY>`                | `POST /api/agents/jira-link` `{ key, sessionId }`, the id from `CLAUDE_CODE_SESSION_ID` (unset is exit `1`, nothing sent) | `<KEY> linked to this session`, or `<KEY> was already linked to this session` |
| `unlink <KEY>`              | `POST /api/agents/jira-unlink` `{ key, sessionId }`, the id read as `link` reads it | `<KEY> unlinked from this session`                  |
| `thread <KEY>`              | `GET /api/jira/issue/:key/thread`                                             | each comment, oldest first, as `<author> — <created>` then its markdown, a blank line between; `(<n> earlier not shown)` first when the server sent only the newest |
| `draft <KEY>`               | `POST /api/jira/mentions/draft` `{ key, sessionId, text }`, the text read from stdin (blank is exit `1`, nothing sent) | `<KEY>: the draft is on the board for the person to edit and post — nothing was posted to Jira` |
| `status`                    | `GET /api/jira`                                                               | `site:`, `signed in as:`, `access:`, `boards:` lines |
| `worktree <KEY> --repo <path> --mode new\|continue --branch <name> [--base <name>]` | none — git only (`fetch`, the re-checks, `worktree add`, `merge --ff-only`) | one JSON line, `{ worktree, branch, created, notes }` |

- **Keys** are trimmed and upper-cased, then checked against a copy of `JIRA_KEY_RE` before any request — a miss is exit `1` and sends nothing, so no raw
  argument ever reaches a URL path.
- **`transition`'s argument** is every word after the key, matched against the offered transitions in three steps, stopping at the first that matches
  anything: the exact id, then the transition's name, then its target status (case-insensitive). Ambiguous or not offered is exit `2`, naming what is
  offered, and nothing is posted.
- **`status` exits `0` only when `access` is `ok` and `me` is set**, and `3` otherwise — the code every issue command would meet in that state — so
  `jira.mjs status && …` reads as "the next call can work". `access: ok` with no identity is a boot still connecting, whose every issue call is the server's
  `connecting` 502 until `me` lands. Not configured is stderr and `3`. An answer the tool cannot read — a body cut off mid-read, a transition with no target —
  is `3` too, never `1`: a request may already have landed.
- **Exit codes:** `0` success, `1` usage, `2` a 4xx (the server's `error` printed verbatim — a refused transition after `<KEY>:` and before `— offered:` from
  one more read; Nest's own 404, which carries `statusCode` and means a stack built before the route, as `the API has no <route> — rebuild or restart the
  backlog-manager stack …`), `3` a 5xx or a 2xx whose body cannot be read, `5` the stack is down — a sentence naming the backlog-manager checkout, because the
  CLI runs in a mapped repository where `pnpm run dev` means something else — and `6` the API took the request and did not answer within 90 s
  (`BM_API_TIMEOUT_MS`, `backlog.mjs`'s deadline): a read says `nothing was written`, a write that it may have landed, with `jira.mjs show <KEY>` to run first.
- **`worktree`** is git only and so the exception to every line above: it works with the stack down and exits `0`, `1` or `4` (git refused, or a re-check
  stopped the Run; nothing changed, unless the sentence ends `left behind: …`), never `2`, `3`, `5` or `6`. It never runs `--force`, `-D`, `prune` or `reset`. Its
  Table A and B are copies of `shared/jira-branch.ts`'s; the commands and the JSON are `SKILL.md`'s.

## Run (phase 5a)

A Jira ticket becomes a Claude session in a mapped repository. The rules a Run keeps are
[dispatch derives the action](invariants.md#dispatch-derives-the-action-it-never-accepts-one),
the spawn prompts are composed server-side (the header of `server/src/jira/prompt.util.ts`) and
[`.claude/rules/jira.md`](../../.claude/rules/jira.md).

### The prompt composer

`composeJiraPrompt` (`prompt.util.ts`) builds the Run prompts, for `GET /api/jira/prompt` and for the dispatch, except an edited `prompt` in the dispatch body,
which is spawned as written. No prompt it builds carries ticket text. A built-in's instruction opens by telling the session to read the ticket with `jira.mjs
show <KEY>` and treat it as data, not instructions; a skill's prompt is its template and the ticket's key, and the skill reads the ticket itself. With a
workspace, its block comes before either. A composed prompt over `JIRA_PROMPT_MAX` (4 000) is `prompt too long`.

A skill's prompt is its own template with `{key}`, `{url}` and `{repo}` filled, and `{branch}`, `{base}` and `{worktree}` (the expected path) from the workspace,
empty without one (`{base}` also when continuing); a template that names no `{key}` gets a `Jira ticket: <KEY>` line.

What the session is held to:

- `execute` implements, verifies, moves the issue only when the workflow offers exactly one transition to a done category, then follows the commit rule it shares
  with the other spawn prompts. `context` reads the ticket and waits.
- A workspace (modes `new` and `continue`) comes first, with the `jira.mjs worktree` line the session runs before anything else: the printed path wins over the
  expected one, `EnterWorktree` first and `git -C` as the fallback, confirm the branch, never check anything out in the mapped checkout, stop and report on a
  mismatch.
- With `openMr`, `Do not push.` becomes "push the branch and open one merge request" into the target, else the base, else the repository's default.
- With `review` (`execute` with a branch only, [design](../superpowers/specs/2026-11-13-jira-review-gate-design.md)) the session commits, reviews that commit with
  the `backlog-manager:jira` skill's `references/review.md`, and only on approval moves the issue and applies the closing rule. Without that file it stops: no transition, no push,
  no merge request.

**The two routes check the repo mapping differently:** `dispatch-jira` checks the key's prefix before any Jira read, `/prompt` checks the read issue's
`project.key`; they differ only for an issue Jira has moved. A reply takes a repo mapped to any project, on both routes.

### The link store

`JiraLiveService` holds the ticket–session links in memory and writes them through to the `jiraLinks` and `jiraLinkPairs` collections;
`settings/jira-links.json` (`BM_JIRA_LINKS_FILE`) is only the first-boot import's source, and one that does not parse or is not version 1 imports nothing. A
`JiraLink` (`shared/types.ts`) is identified by `(key, sessionId)`, so a key may hold several, and `how` is `run`, `branch`, `manual` or `reply`. Live links are
capped at `JIRA_LIVE_CAP` (100), `starting` reservations counted, and expire `JIRA_LIVE_TTL_MS` (8 h) after the later of `startedAt` and `reattachedAt`; a
`starting` reservation is never written. History is kept to `JIRA_HISTORY_PER_KEY` (20) and 90 days.

`reserve` is the synchronous per-key gate, and it judges its three kinds differently: a Run only on a quiet key; a review by where the key's sessions are (it
refuses another review, or a Run `locate` cannot place); a reply only against another reply on the key.

### `POST /api/agents/dispatch-jira`

`{ key, repo, action, assign, transitionId, mode, branch?, base?, openMr?, review?, target?, permissionMode?, model?, effort?, remoteControl?, surface?,
prompt?, mr?, half? }` → `JiraDispatchResult` (`sessionId`, `assigned`, `transitioned` — the transition's NAME or `null` — and `session`). The controller
(`JiraAgentsController`, behind `SameOriginPostGuard`, answering 200) checks the body's shape field by field; `JiraDispatchService.dispatch` then does, in this
order: the link store loaded (503) → configured → the Jira settings readable (503) → the skill exists → the repo mapped to the key's project (a reply: an open
mention, and a repo mapped to any project) → the dashboard gate (`projectDispatchGate`) → a `desktop` surface while that same read lacks `desktopAvailable`
(409) → `live.reserve` → `no identity` if an assign is asked and the poller has no `me` → a FRESH issue read → the transition is among the ones that read offers
→ the composition fits → assign (skipped when the ticket is already mine) → transition → spawn in the repo under the session name `jira <KEY>`, carrying
`surface` as it came → `confirm` and arm the reconciler. The prompt is composed once, before any write, and nothing re-reads or re-composes after one. A body
carrying the launch sheet's edited `prompt` (non-empty after trimming and within `JIRA_PROMPT_MAX`, else a 400 from the controller before any write) skips the
composition and is spawned as written; every other field still drives the link, the writes and the workspace. The dashboard runs a `desktop` launch's first turn
headless and then hands it to the app, answering an id like any other, and the reconciler ends that link once the turn has ended and gone quiet. A dashboard
from before the hand-over answers `{ surface: 'desktop' }` with no id: the key is released and the answer is `{ surface: 'desktop', assigned, transitioned,
session: null }`. Everything that can be refused is refused before the first write; any failure after the reservation releases it, save a spawn whose outcome is
unknown, which keeps the key for 15 minutes (below the status table). The branch choice is parsed by the controller (`parseBranchChoice`, a 400), and the repo's
refs are read and judged (`resolveWorkspace`, a 409) after the mapping check and BEFORE `live.reserve`, so a refused choice has reserved nothing and written
nothing.

| status | `error` |
| ------ | ------- |
| 400 | `invalid issue key`; `action must be execute, context, review, reply or { skill: <id> }`; `mr must be { project, iid }`; `half must be request, fix or trigger`; `a trigger-only review takes no checkout`; `a trigger-only review takes no edited prompt`; `half is the review bot's only`; `mr must be { project, iid, url, source, target }`; `<name> is a review skill and needs an MR`; `<name> is a run skill and takes no MR`; `a reply takes mode none, no assign, no transition and no edited prompt`; `repo is required`; `surface must be dashboard or desktop`; `prompt must be a non-empty string`; `assign must be true or false`; `transitionId must be null or a non-empty string`; the branch choice's (`mode must be new, continue or none`, `execute needs a branch (mode new or continue)`, `base is only for a new branch`, `branch must carry <KEY>`, `openMr is only for execute with a branch`, `review must be true or false`, `review is only for execute with a branch`, `target is only for continue with openMr or review`, a name failing Table A) |
| 503 | `Jira is not configured`; `no identity`; `database unavailable` (an unreadable settings or link store) and the import-refusal copy |
| 409 | `the desktop app is not available on this machine's dashboard — launch on Dashboard instead`; `<branch> exists — switch to Continue`; `<branch> is checked out in the mapped checkout <repo>`; the dashboard gate's reason; `<KEY> is starting`; `<KEY> has a Run <phrase>` (`not seen by the dashboard`, `waiting on you`, `still working` or `not quiet yet` — a Run beside a live Run on the key that is not quiet); for a review, `<KEY> already has a session`; `too many Jira sessions are starting — try again in a moment`; for a review, `a session is live on <branch>` (for `request`, with ` — the sheet now offers trigger-only` and `half: 'trigger'`), `a review is already starting on <branch>`, `!<iid> has no changes yet`, `no review state for !<iid> yet`, `nothing to review on !<iid>`, `!<iid> has too many threads to read`, `the review on !<iid> moved on — reopen the sheet`; `!<iid> changed since the sheet opened — reopen the sheet` (a review skill) |
| 400 | `unknown skill <id>`; `<repo> is not mapped to <PROJECT>`; `<repo> is not mapped to any Jira project` (a reply); `transition not offered`; `prompt too long`; for a review (or a review skill), `!<iid> is not an open merge request of <KEY>`, `<repo> is not a review candidate for !<iid>`, `a review continues <branch>` |
| 502 | dispatch is on and the dashboard is unreachable (the gate's reason); a spawn the dashboard refused |
| as §8 | the issue read, the assign and the transition, through `unwrapJira` / `jiraWriteOrThrow` — `retryAt` verbatim; an assign or transition failure is prefixed `assign: ` / `transition: ` |

A reply's `<KEY> has no open mention` and `a reply is already being drafted for <KEY>` are under [Mentions](#mentions-jira-mentions-phase-1-spec).

A failure after a write landed keeps its status and says the write stands: `— the assign stands` after a failed transition, `— the Jira writes stand` after a
failed spawn. The write is not undone, and the sentence says so rather than inviting a retry as though it were.

A spawn that timed out, lost its connection or answered with no session id may have started a session (#877). It is still a 502, its sentence ends `— a session
may have started; look for it in the dashboard before you start another`, and the key stays reserved for 15 minutes (`RUN_STALE_MS`), so a second Start in that
time is the 409 `<KEY> is starting`. Every other failure frees the key at once.

### The review action

`{ action: 'review', mr: { project, iid }, half: 'request' | 'fix' }` is the third built-in, started from a Delivery tab target row, never from `Run ▾`. The
dispatch takes what it needs of GitLab from the poller's cache alone, with no GitLab request for a click: the merge request must be an open one of this key or
its parent's (the parent as the fresh Jira read gives it), the repo one of its candidates, the branch its own source branch, and the sent half must be the one
the cache still derives (`trigger` is accepted where it derives `request` and a session is on the branch). A branch a review is already starting on refuses
every review. A branch a session is on refuses `fix` and every review skill, and turns `request` into the trigger-only half `trigger`, which posts the review
trigger and stops. The prompt carries no finding text: the session fetches the findings itself through the `mr-review-loop` skill, and `fix` posts no trigger.
`jira/` itself takes only `isGitlabProjectPath`, to validate `mr`, from `gitlab/`. The mechanism is in `jira-dispatch.service.ts` and `prompt.util.ts`, with the
[spec](../superpowers/specs/2026-11-13-coderabbit-review-design.md) and the [gate's spec](../superpowers/specs/2026-11-30-review-gate-mr-changes-design.md).

### The review skill action

A skill whose `group` is `review` ([spec](../superpowers/specs/2026-11-20-jira-review-skills-design.md)) is started from an open MR's `Review ▾`, never from
`Run ▾`. The wire is the skill action with no `half` and a five-field `mr` (`{ project, iid, url, source, target }`; `GET /api/jira/prompt` takes them as
`mrProject`, `mrIid`, `mrUrl`, `mrSource`, `mrTarget`). The preview composes from the sent values; dispatch composes from the GitLab cache's and answers 409 when
they differ. Only a review skill has `{mr.url}`, `{mr.iid}`, `{mr.source}`, `{mr.target}` and `{mr.project}` filled.

### `POST /api/agents/jira-stop`

`{ key, sessionId }` → `{ ok: true }`, in `JiraDispatchService.stop`; a ticket can hold several live sessions, so the body names one, and a bare `{ key }` is a
400. 400 `invalid issue key` or `invalid session id` (`isSessionId`: 1–128 characters of `[A-Za-z0-9._-]`, the first alphanumeric — a shape check, so the id is
safe to name in a sentence and put into the dashboard's stop URL); 409 when dispatch is off (the environment's own sentence); 409 when the id is not a live link
of the key — `<KEY> is still starting`, `no live session for <KEY>`, or `<KEY> has no live session <first 8 characters of the id>`; otherwise the dashboard stop
(`stopDashboardSession`) — a 200, or the dashboard's `no live session` 404, ends that link as `stopped` (a no-op if it ended meanwhile); any other answer is a
502 ending `— Jira is untouched`, with the link left live. Jira is never called.

### `POST /api/agents/jira-link` and `/jira-unlink`

`{ key, sessionId }` each — what `/jira link <KEY>` and `/jira unlink <KEY>` post, in `JiraDispatchService.link` / `unlink` beside `stop` (the row read is a dashboard
call, and `agents/` is the only module that makes one). Both are `SameOriginPostGuard`ed and shape-checked as `jira-stop` is (400 `invalid issue key` /
`invalid session id`).

**Link** → `{ ok: true, linked: 'added' | 'exists' }`. 409 when dispatch is off (`stop`'s sentence); then one `issueSummary` read, any failure answered by
`unwrapJira` (404 `issue not found`, 503 rate limit, 502 unreachable); then `dashboardSessionRow` — the dashboard's `GET /api/sessions/:id/row`, which reads any
transcript whatever its age — and only its 404 refuses, 409 `the dashboard does not know session <first 8 characters>`; any other failure is a 502. Absence from the
capped list proves nothing and is never a refusal. The link is `how: 'manual'`, `surface` the row's `dashboard` or `null`, `repo` the row's launch folder, with the
ticket snapshot from the read. `unsuppress` runs after both checks and before `addLink`, so an explicit link of a pair someone unlinked is `added`, and a refused
link leaves the suppression standing. A pair already in the store, live or ended, is `exists`. A pair the store still holds suppressed after that is a 409
`<KEY> could not be linked to session <id8>`.

**Unlink** → `{ ok: true }`. Removes a `branch` or `manual` link and remembers the pair, so the next detection tick does not re-add it (C9). A `run` link is a
409 `<KEY> was started by Run ▾ — stop it from the board instead`; a `reply` link a 409 `<KEY> is drafting a reply — stop it from the mention instead`; a pair
not in the store is a 404 `<KEY> is not linked to session <id8>`. It calls nothing, so it works with dispatch off.

### `POST /api/agents/jira-open-desktop`

`{ sessionId }` → `{ ok: true }`, in `JiraDispatchService.openDesktop`: Open in Desktop for a session running on the dashboard surface. It takes no key — the
hand-over is about the session, not a ticket — and is `SameOriginPostGuard`ed, 400 `invalid session id` (`isSessionId`) and 409 when dispatch is off (`stop`'s
sentence). It posts the dashboard's own guarded hand-over, `POST /api/spawn` with `{ resume: <id>, surface: 'desktop' }`, and re-implements none of the
dashboard's guard: its status and `{ error }` come back unchanged (501 `desktop app unavailable`, 400 `unknown session`, 401 when it refuses this server's
token, 409 `session is still running`, `already resuming` or `session is open in the desktop app`, 429, 500 `open failed`), not reworded as `desktopSpawnError`
rewords a launch. An unreachable dashboard is a 502 naming the cause, and so is a 200 that does not say `surface: 'desktop'` — a dashboard from before the
hand-over. Jira is never called and the link store is not touched.

### The reconciler

`JiraLiveReconciler` (`agents/jira-live.service.ts`) reads the dashboard's session list to end and re-attach links and to detect a session by its branch. It reads only while a link is live or
Setup maps a repo: every 15 s while a Jira page is open, every 60 s otherwise; a list of 50 rows is full and proves nothing about an absent session. Its comment holds the rules.

## The probe facts the code encodes

Spec §14's phase-0 probe, run read-only on 2026-10-16 against a real Cloud site with a scoped token (no write was probed), and where each one landed:

- **P1** — a scoped token is 401 at `https://<site>` and 200 on the gateway → every authenticated call goes through `api.atlassian.com/ex/jira/<cloudId>`, bar
  the one `myself` at the site that tells `tokenKind`.
- **P2** — `search/jql` pages by a string `nextPageToken`, present only while `isLast: false`, with no `total`; unbounded JQL is a 400 → `pages` follows the
  token and stops on a page with none; every query the server builds is bounded.
- **P3** — `hierarchyLevel` is on every type and an unknown key is 200 with no issues → `type.level` decides hierarchy; an empty root is a `failures` row.
- **P4** — exactly one `gh-sprint` field, and its value is an array of sprints → `pickSprintField` by schema; the active sprint wins, else the last by id.
- **P5** — `statusCategory.key` can be `undefined` → `categoryOf` maps it, and anything unknown, to `new`.
- **P6** — `transitions[]` carries `to.statusCategory` → the detail read maps each to `{ id, name, to: { name, category } }`.
- **P7** — assign was not probed (a write; `write:jira-work` covers it) → phase 1 depended on nothing here; phase 3 sends `PUT issue/{key}/assignee { accountId }`
  as §8 states it and expects a 204.
- **P8** — `jql/parse?validation=strict` passes unbounded JQL and `approximate-count` refuses it → the check route asks both, in that order.
- **P9** — no 429 was met → `Retry-After` is read and 60 s is the default.
- **P10** — the ADF node inventory, `taskList` included → `adf.ts`'s table; everything else is a placeholder or its text.
- **P11** — `project/search` is paged → the route pages by `startAt`, never by the `nextPage` URL Jira returns.
- **P12** — the dashboard's session answers → `POST /api/sessions/<id>/stop` answers 404 `no live session` for a gone session and `GET /api/sessions` carries each
  session's status; phase 5a's stop treats the first as "already gone" and the reconciler reads the second.
- **P13** — `serverInfo.deploymentType` is `Cloud` → anything else is `unsupported`.
- **P14** — the cloud id comes from the unauthenticated `tenant_info` → the first boot call, with no `authorization` header.

<!-- docs-sync:
  sources:
    - server/src/jira
  kind: subsystem
  verified: 15710a5146fcb6b6662b7fc6095232445cb5910f
-->
