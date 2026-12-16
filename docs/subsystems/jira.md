# Jira

The Jira Cloud integration ([spec](../superpowers/specs/2026-10-15-jira-integration-design.md)): a parallel subsystem beside the item
sources, not a third source. A Jira board is a set of issue keys and saved JQL held in this machine's MongoDB; it has no `backlog/`, no `source.json` and no
registry entry, and nothing in `items/` knows it exists. This doc describes **phases 1 to 5** (spec §12) — phase 5 as 5a, the server half, and 5b, the client half. Phase 1 is the server's read half — the Jira
client, the config reader, the poller and its caches, the issue mapping, the ADF converter, the ticket block and the read routes (six, then seven with phase
5a's `/prompt`, nine with the repo/branch work's `/refs` and `/worktrees`, ten with the sessions page's `/sessions`). Phase 2 adds the Jira settings' writers behind
three guarded write routes (five since
5a's skills, six with `/repo-defaults`) and the whole client section: a rail entry with three pages (Board, Sessions and Setup; Jira mentions added a fourth, Mentions, between Sessions and Setup), the Detail dialog, the shell chip and
a read-only Jira row on Settings › General (the Trackers card's then, the Sources card's since the source-sections change). Phase 3 adds the first two writes to
Jira itself — assign the issue to me and transition it — behind two more guarded routes, each followed
by a re-read of the issue that is spliced into the board caches, and the modal's two controls that call them. Phase 4 adds the `jira` skill and its CLI,
`jira.mjs`, which reach those same routes from any Claude session on this machine — and changes nothing in the server. Phase 5a is the server half of Run: the
skills writers and their two routes, the prompt composer and `GET /api/jira/prompt`, the live map (persisted since the Jira sessions work, as [the link
store](#the-link-store)), and — in `agents/`, because they call the dashboard —
`POST /api/agents/dispatch-jira`, `/jira-stop` and the reconciler that keeps the store honest. Phase 5b is the client half: `Run ▾`, the launch sheet, the
card's
live strip, the modal's session fact and `Stop session`, the Skills card and its per-skill model and effort — [below](#the-client-half-of-run-phase-5b).

The **repo/branch work** ([spec](../superpowers/specs/2026-10-20-jira-repo-branch-design.md)) gives a Run a branch and its own git worktree. The launch sheet
picks New, Continue or No branch from the mapped repo's refs (`GET /api/jira/refs`); the server checks the choice and opens the prompt with a workspace block
whose `jira.mjs worktree` line the session runs first; Setup stores a base and a name pattern per path (`POST /api/jira/repo-defaults`); and the board shows the
trees a ticket has (`GET /api/jira/worktrees`) with a Remove that only copies the command. The server reads those repos' git and never writes it —
[invariants](invariants.md#the-server-never-writes-git) — and the map is [below](#branch-and-worktree-the-repobranch-work).

`server/src/jira/` is the third outbound-calling module, after `agents/` and `tracker/`, and the only one that talks to Atlassian.
`server/src/gitlab/` is the fourth, and the Jira board, List and Detail draw the merge requests it reads — [gitlab.md](gitlab.md).

## Scopes — what lives where

- **Per machine, in `.env`**: `BM_JIRA_SITE` (a hostname only, `acme.atlassian.net`), `BM_JIRA_EMAIL` and `BM_JIRA_TOKEN`. A scoped API token needs
  `read:jira-work`, `write:jira-work` and `read:jira-user`; a classic token works as it is. All three or none: any one missing (or blank) is
  `configured: false`, and every route but `GET /api/jira` answers 503. Compose passes each through as `'${BM_JIRA_<NAME>:-}'`, never a literal.
- **Per machine, in MongoDB** (the `jiraBoards`, `jiraRepos`, `jiraRepoDefaults`, `jiraSkills` and `jiraBuiltinModels` collections plus a `jira-extra` settings document; `settings/jira.json`,
  `BM_JIRA_FILE`, is only the first-boot import's source, and it reads `{ boards, repos, repoDefaults, skills }` only — `builtinModels` has no file form): `{ boards, repos, repoDefaults, skills, builtinModels }`. The server is its one
  writer since phase 2 — the Setup page's boards and repository map, and since phase 5a its skills, through the eight config write routes below — and every reader reads the collections fresh, every writer touching one entry. A skill is `{ id, name, prompt, group, model?, effort? }` with an `s_` id: a
  template the Run launch sheet offers beside the two built-ins, filled in by the composer (below). `group` is `run` or `review` (Jira review skills): an absent
  key reads `run`, so no file migrates, and a review skill is the prompt an open MR's `Review ▾` starts on that MR's source branch
  ([below](#the-review-skill-action)); a bad value drops the entry with a warning. `model` and `effort` are the pair the launch sheet preselects for the skill: a
  stored alias from `MODELS` / `EFFORTS` (`shared/agent.ts`), the bare alias, absent meaning "Settings default". A stored value outside those lists reads as ABSENT
  — the skill is kept, only that field falls back — and clearing a field on update is `$unset`, never `$set: undefined`. The three built-ins that start a headless
  session with a pair (`execute`, `context`, `review`; `reply` has none) keep theirs in `builtinModels`, `{ [builtin]: { model?, effort? } }`, its own collection
  beside `skills` because a built-in is no skill row (`readSkill` would refuse it on every read and `/skills/delete` could remove it); the status payload carries
  it as `builtinModels` and an absent key means both unset. `repoDefaults` (the repo/branch work) maps an absolute mapped path to `{
  base?, namePattern? }`: the base a New branch is cut from and the pattern it is named by, per PATH because one checkout can serve two projects.
- **Per project: nothing.** A mapped repository is a path in the stored mapping and never enters `registry.json`. Under compose it has to sit under one of the two
  read-only mounts, `BM_PROJECT_ROOT` or `BM_JIRA_REPO_ROOT` (both passed to the server as `BM_REPO_ROOTS`), or its refs read as `not mounted into the board`.
  A root that does not exist on the host is created by Docker's bind mount, as an empty directory (root-owned on Linux), so set `BM_JIRA_REPO_ROOT` to a
  directory that already exists on a machine without `~/Documents/timify-projects`.
- **Per browser**: `backlog-manager.jira-board` (the board pick, `usePersistedState`) and `backlog-manager.jira-page` (`board | sessions | mentions | setup |
  ticket` — `JIRA_PAGES`, `lib/jira-page.ts` — a module store) since
  phase 2; `jiraDefaultPermission` (`''` per action, or one of the four modes) since phase 5b. (`jiraDefaultAction`, the action a card's `Run ▾` listed first,
  is gone with the per-skill model and effort work: a blob still holding it loads fine and drops the key on the next save.) The Board page's five panel filters (`JiraPanelFilters`: type, status, assignee, sprint and delivery) persist under
  `backlog-manager.jira-filters` (one value for every board); its summary search is per
  mount.

## The module, file by file

| file                 | what it holds                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `env.util.ts`        | `jiraEnv()` — the three variables, read per call, trimmed, never cached; `JIRA_ENV` is their one spelling and `isJiraHostname` the site check; `repoRoots()` reads `BM_REPO_ROOTS` (`REPO_ROOTS_ENV`), `null` on a host-run API |
| `config.util.ts`     | the per-entry readers and parsers (`readBoard`, `readQuery`, `readRepos`, `readRepoDefaults`, `readSkill`) the repository and the import share; `jiraConfigFile` (the import's source); `isJiraId`, `JIRA_JQL_MAX_CHARS`; since phase 2 the write half's validators — `parseBoardWrite`, `parseReposWrite`, `normaliseRepoPath`, `mintJiraId`, `parseRepoDefaultsWrite`, `parseSkillWrite`, `parseSkillOrder`, `parseBuiltinModelsWrite` (and `readBuiltinModels`, the shared `readModelEffort`) — and the refusals `JiraUnknownIdError` (which carries the entry kind, `board` or `skill`) and `JiraSkillOrderStaleError` |
| `jira-config.repository.ts` | `JiraConfigRepository` — `read()` and the eight writers `writeBoard`, `deleteBoard`, `writeRepos`, `writeRepoDefaults`, `writeSkill`, `deleteSkill`, `writeSkillOrder`, `writeBuiltinModels`, over the Jira collections; the first-boot import |
| `jira-config.schemas.ts`, `jira-links.schemas.ts`, `mentions.schemas.ts` | the Mongoose schemas and model names behind the config collections, the link store's two and the mentions' three (the `jiraMentionDismissals`, `jiraMentionDrafts` and `jiraMentionMarks` collections) |
| `jira.client.ts`     | `JiraClient` — one `fetch` wrapper over the endpoints read and, since phase 3, the two it writes (`assign`, `transition`), plus since the mention reply a third, `addComment`; the gateway, the one auth header, the call counter, the deadline; `jqlString` |
| `errors.util.ts`     | `accessOf` and `jiraHttpError` — the one mapping from a Jira response to an access state and to an HTTP error (spec §8)                        |
| `identity.ts`        | `JiraBootState` — the four boot answers, the token kind, the site-level `access`/`detail`, the 429 window and the 15 s → 5 min back-off        |
| `map-issue.ts`       | `mapJiraIssue`, `pickSprintField`, `categoryOf`, `JIRA_ISSUE_FIELDS` and the Done window (`JIRA_DONE_WINDOW_DAYS`)                             |
| `adf.ts`             | `adfToMarkdown` — Atlassian Document Format to Markdown, the read side (a `hardBreak` is written as a Markdown hard break, two trailing spaces or a backslash, never a bare `\n` — #573); `ADF_PLACEHOLDER_RE`; re-exports `replyDoc` |
| `adf-write.ts`       | `replyDoc` — the write side, the one document this server sends Jira: a mention reply's Markdown, lexed by `marked` (the client preview's tokenizer), into the ADF subset a comment body may hold, opening with the @-mention; a construct a container does not allow degrades to text, never an error (#571) |
| `block.ts`           | `renderTicketBlock` — one issue as plain text: the facts, the description, the subtasks (capped at `JIRA_BLOCK_CHILDREN_CAP`, 30); read by `?format=text` and `jira.mjs show` — no Run prompt carries it since 2026-11-11 |
| `poller.service.ts`  | `JiraPollerService` — the ticker, the boot sequence, the per-board caches, every fresh read the routes make, and since phase 3 `assignToMe`, `transitionIssue`, the splice and the sweep's newest-wins rule |
| `unwrap.util.ts`     | `unwrapJira` — a poller outcome as its value or its §8 error, shared by both controllers so a failure means the same on every route (phase 3); `jiraWriteOrThrow` (phase 5a) — an issue write's outcome with its two own refusals, hoisted out of the write controller so the two write routes and `dispatch-jira` answer a failure in the same words |
| `prompt.util.ts`     | `composeJiraPrompt` — what a Run session is told, the ticket framed as data (phase 5a); `resolveJiraActionOrThrow`; `JIRA_PROMPT_MAX`; since the repo/branch work `workspaceBlock` and the Open MR closing rule; since the CodeRabbit review work the review action's text and its two shape checks, `parseReviewMr` and `parseReviewHalf`; since the review gate the execute text's review-before-finishing order |
| `refs.util.ts`       | the repo/branch work's one reader of git: `readRepoRefs` (`JiraRepoRefs`), `readWorktrees`, `checkRepo` (the unavailable reasons) — every call a read through `runGit` |
| `branch-choice.util.ts` | `parseBranchChoice` (the branch choice's shape, 400s) and `resolveWorkspace` (the choice against the refs, 409s), shared by `/prompt` and `dispatch-jira` |
| `live.service.ts`    | `JiraLiveService` — the ticket–session link store, in memory and written through to MongoDB (`jiraLinks` and `jiraLinkPairs`, through `JiraLinksRepository`; phase 5a's map, persisted since the Jira sessions work, → [the link store](#the-link-store)); not `JiraService`, the spec's name for it |
| `links.store.ts`     | the link store's FILE FORMAT — the version, the per-entry validators `readLink` and `readPair`, `parseLinksFile`, `jiraLinksFile` (`BM_JIRA_LINKS_FILE`), the first-boot import's source; no rule about what is kept |
| `links.repository.ts` | the link store's MongoDB side — `jiraLinks` and `jiraLinkPairs`, the import, the load and the write-through |
| `jira.controller.ts` | the twelve read routes (six, phase 5's `GET /prompt`, the repo/branch work's `GET /refs` and `GET /worktrees`, the sessions page's `GET /sessions`, and the board's `GET /statuses` (#679) and `GET /issue/:key/transitions` (#684)) — the other two of `/api/jira`'s fourteen reads are in `mentions.controller.ts` |
| `jira-write.controller.ts` | the twelve POST routes — eight config writes (three in phase 2, the two skills routes in 5a, `/repo-defaults` in the repo/branch work, `/skills/order` in the skill-order work, `/builtin-models` in the per-skill model and effort work), the two sweeps that write nothing (`/sweep`, `/boards/sweep`) and the two issue writes (phase 3), each behind `SameOriginPostGuard` |
| `mentions.controller.ts` | the mentions routes: `GET /mentions`, `GET /issue/:key/thread` and the six POSTs `/mentions/sweep`, `/mentions/dismiss`, `/mentions/restore`, `/mentions/draft`, `/mentions/draft/discard` and `/mentions/reply` (→ [Mentions](#mentions-jira-mentions-phase-1-spec)) |
| `mentions-check.util.ts` | the pure judge of one ticket's comments: is an open mention the user's own, newer than their latest comment, not dismissed |
| `mentions.util.ts` | the mentions' shared shapes and helpers (the excerpt, the ADF walk's output, the summary) |
| `mentions.store.ts` | the dismissals' and reply drafts' in-memory store (the marks are `JiraPollerService`'s), written to MongoDB through `mentions.repository.ts` (`mentions-file.ts` keeps the import's file format, `BM_JIRA_MENTIONS_FILE`); the server is its one writer, no skill reads it |
| `session-id.util.ts` | `isSessionId`, `SESSION_ID_RE` — the shape a session id must have to be compared, named and put in the dashboard's stop URL; here so the draft route and store can use it, re-exported by `agents/jira-agents.controller.ts` |
| `jira.module.ts`     | `JiraModule` — the three controllers (`JiraMentionsController` since Jira mentions), the poller, the client (a factory value, the one place a suite swaps in a fake `fetch`), since phase 5a `JiraLiveService` and since Jira mentions `JiraMentionsStore`; it imports `SettingsModule` and registers the ten Mongoose models; `JiraConfigRepository`, `JiraLinksRepository` and `JiraMentionsRepository` are providers, the first two exported beside the poller, the client, `JiraLiveService` and `JiraMentionsStore` for `AgentsModule` and `GitlabModule` to import, never the reverse |

`agents/` holds the other half of Run, in `jira-agents.controller.ts` (five POSTs: `dispatch-jira`, `jira-stop`, `jira-link`, `jira-unlink` and
`jira-open-desktop`), `jira-dispatch.service.ts` (`JiraDispatchService`: dispatch, stop, link, unlink and the desktop hand-over),
`jira-live.service.ts` (`JiraLiveReconciler`) and `session-stop.util.ts` (the dashboard stop call, hoisted out of the item abort) — see
[Run](#run-phase-5a). The edge runs agents → jira and never back.

## Shapes

All in `shared/types.ts`: `JiraIssue` (one issue as the board draws it — key, url, summary, project, type with its hierarchy `level`, status with its
category, priority, assignee, reporter, parent, a subtask count, labels, sprint, created/updated/resolved), `JiraQuery`, `JiraBoard` (`interval` is the existing
`SyncInterval`; `DEFAULT_JIRA_INTERVAL` is `1m`), `JiraSkill`, `JiraBoardFailure`, `JiraBoardStatus` (a board plus `polledAt`, `count`, `truncated`,
`failures`), `JiraTransition`, `JiraIssueDetail` (an issue plus the Markdown description, children, transitions and the ids of the boards holding it) and
`JiraStatusPayload`; phase 3 adds `JiraIssueWriteResult`, `{ ok: true, reread: boolean }`, the answer of both issue writes. Phase 5a gives two existing
fields their data — `JiraStatusPayload.live`, `Record<key, JiraLiveSession>` (`name`, `startedAt`, `repo`, `starting`), and `JiraIssueDetail.session`, the
key's `JiraLiveSession` or `null` — and adds `JiraAction` (`'execute' | 'context' | { skill: <s_ id> }`, and `'review'` since the CodeRabbit review work,
with `ReviewHalf`), `JiraDispatchRequest` and `JiraDispatchResult`.
Phase 2 widened the payload by two fields: `armed`, the poller's `armed` getter — the Connection card's `every 15 s` / `idle`
(the figure is `jiraPollEvery()`, derived from `JIRA_POLL_MS`, #739)
has no other source — and `home`, `os.homedir()` read per call, `null` while unconfigured, because the Repositories card shows a path under `$HOME` as `~`
and the browser has no other way to know `$HOME` (compose passes the host's `HOME` through, so the container's `homedir()` is the host's). `JiraAccess` is `ok |
unconfigured | unsupported | unauthorized | forbidden | rate-limited | unreachable`; `JiraTokenKind` is `classic | scoped`. `isJiraKey`
(`^[A-Z][A-Z0-9_]+-\d+$`) and `JIRA_KEY_RE` live there too, beside the existing `SYNC_INTERVALS`.

## Routes

Every route is under `/api/jira` and behind the global Host allowlist. Inside each method the order is fixed: validate the parameter, then refuse when
unconfigured, then ask the poller — so a malformed request never reads as an environment problem.

| route                             | answers                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/jira`                   | `JiraStatusPayload`, from memory, the env and the stored Jira settings — no outbound call; 200 with `configured: false` when unconfigured     |
| `GET /api/jira/boards/:id/issues` | `{ issues, polledAt }` from the cache; 404 `unknown board` for an id that is not a `b_` id or not in the settings               |
| `GET /api/jira/issue/:key`        | `JiraIssueDetail`, read fresh (issue, children, transitions); `?format=text` → the ticket block as `text/plain`; 400 bad key/format |
| `GET /api/jira/issue/:key/transitions` | `JiraIssueTransitions` `{ key, status, transitions }`, read fresh in ONE Jira call (`issue/{key}?fields=status&expand=transitions`) — the board drag's read; 400 bad key, 503, then the detail's failure mapping |
| `GET /api/jira/search?q=`         | ≤ 20 issues for the roots picker; `q` required (400), trimmed, blank → `[]` with no call, over 100 characters → 400            |
| `GET /api/jira/projects`          | every project the credentials see, `{ key, name }[]` sorted by key, paged by `startAt`                                          |
| `GET /api/jira/statuses?board=`   | `{ statuses: { name, category }[] }` — the Status filter's catalogue: `project/{key}/statuses` for every project the board's cached issues and roots name (≤ 10), limited to the issue types on the board (all while it holds none), each project cached in memory for an hour (`JIRA_STATUSES_TTL_MS`), a project's 403/404 kept as empty; 404 `unknown board` for a missing, malformed or unknown id |
| `GET /api/jira/jql/check?jql=`    | `{ ok: true, count }` or `{ ok: false, message }` (Jira rejected it — still a 200); `jql` required, over 2 000 characters → 400  |
| `GET /api/jira/prompt?key&action&repo&mode&branch&base&openMr&review&target&mrProject&mrIid&half&mrUrl&mrSource&mrTarget` | `text/plain`: `composeJiraPrompt`'s answer (`mrProject`, `mrIid` and `half` for `action=review`, the iid a string here; a skill takes the five `mrProject`, `mrIid`, `mrUrl`, `mrSource`, `mrTarget` and no `half`). Refusals in order: 400 `invalid issue key`, 400 `action must be execute, context, review, reply or skill:<id>`, 400 `repo is required`, for `action=review` 400 `mr must be { project, iid }` and 400 `half must be request, fix or trigger`, for a skill 400 `half is the review bot's only` and, when any `mr*` key is sent, 400 `mr must be { project, iid, url, source, target }`, for `action=reply` 400 `a reply takes mode none, no assign, no transition and no edited prompt` (`REPLY_SHAPE_ERROR`, when the branch fields are wider than mode `none`), the branch choice's 400s (`parseBranchChoice`, [below](#branch-and-worktree-the-repobranch-work)), 503 (not configured, or `database unavailable`), 400 `unknown skill <id>` and a skill's group/MR pairing (400 `<name> is a review skill and needs an MR` / `<name> is a run skill and takes no MR`), the issue read (§8), 400 `<repo> is not mapped to <PROJECT>` (`repos[detail.project.key]`, repo normalised like a stored path) — for `action=reply` 400 `<repo> is not mapped to any Jira project` instead (`anyProjectRepoOrThrow`) — the refs' 409s (`resolveWorkspace`), 400 `prompt too long` |
| `GET /api/jira/refs?repo&key`     | `JiraRepoRefs` for one mapped repo, as of its last fetch. 400 `repo is required`, 400 `invalid issue key` (`key` is optional), 503 (not configured, or `database unavailable`), 400 `<repo> is not mapped`; an unreadable repo is a 200 with `available: false` and its reason |
| `GET /api/jira/worktrees`         | `{ worktrees, unavailable }` — every working tree of every distinct mapped path, and each repo that could not be read with its reason; never an error for one repo |
| `GET /api/jira/sessions?open=1`   | `JiraSessionsPayload` — every link, live and ended, with its derived `state`, the dashboard's `row` (`null` for an ended link or a live one the dashboard does not list) and `stateSince`, plus `reachable`, `rowsAt` and `saveError` (the link store's latest failed save, `null` once one lands; the List draws it as an amber line above the rows); memory only, and answered while unconfigured (no 503). `?open=1` marks a Jira page open, which quickens the reconciler |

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

Only a 401 (which resets `me` and restarts the boot retry) and a 429 (which opens the window) met on a ROUTE move the site-level `access`; anything else
answers its mapping and leaves `access` to the sweep. A read inside an open 429 window is refused with the same 503 and the STORED `retryAt`, and no call is
sent. A read before the boot has a `cloudId` is refused from the boot state: the 401 mapping if that state is `unauthorized`, else 502 `Jira unreachable`.
A read against an `unsupported` site is refused the same way, as 502 `Jira unreachable: Jira Server/DC is not supported`, but with `access: 'unsupported'` —
what `GET /api/jira` says — rather than the `unreachable` its synthesised status would map to.

### The config write routes (phase 2; skills in 5a)

Eight config POSTs in `jira-write.controller.ts`, the only callers of the writers — POSTs because the app has no PUT or DELETE route anywhere. Each carries
`SameOriginPostGuard` (`application/json` and a same-origin `Origin`, 403 otherwise), and inside each the order is fixed: guard → validate (400, naming the
field) → configured (503 `Jira is not configured`) → write (404 / 409) → re-aim the poller. Every error body is `{ error }`. They are not gated on `access`:
a save while the credential is rejected or the site `unsupported` touches only the database, and the sweep that follows is the poller's to skip.

| route                           | body                                    | answers                                                                                           |
| ------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `POST /api/jira/boards`         | `{ id?, name, interval, roots, queries }` | the board as stored, ids server-minted; waits for `boardSaved` (below); 404 for an `id` the store does not hold |
| `POST /api/jira/boards/delete`  | `{ id }`                                | `{ ok: true }`; drops the board's cache at once (`boardDeleted`) and re-`arm()`s; 404 for an unknown id, a second delete included |
| `POST /api/jira/sweep`          | none read                               | the `GET /api/jira` payload, `live` filled; the popover head's site-wide `Sync now`: forces every non-`off` board and sweeps once, joins a sweep in flight, answers `done` with no call inside `SWEEP_FLOOR_MS` (5 s) of the last one; 409 `{ error: 'Jira is not being polled' }` when nothing is armed, 429 `{ error: 'rate limited', retryAt }` inside a stored window (the only Jira sweep that refuses there); a 401/5xx is a 200 carrying `access` |
| `POST /api/jira/boards/sweep`   | `{ id }`                                | `{ ok: true }`; writes NOTHING — one board's `now`, from the chip popover's per-board icon or the Jira › Board band's `Sync now`: awaits `boardSaved(id)`, a save's own sweep, so a 429 window or an unanswered boot leaves the board owed rather than refusing; 503 `database unavailable` while the store cannot be read, 404 `unknown board` |
| `POST /api/jira/repos`          | `{ project, paths }`                    | `{ project, paths }` as stored, normalised and deduplicated; `[]` removes the project's key; re-aims no poller, arms the session reconciler |
| `POST /api/jira/repo-defaults`  | `{ path, base, namePattern }`           | `{ path, base, namePattern }` as stored, `null` for unset; both `null` deletes the path's entry; a base failing Table A or a pattern failing `patternProblem` is a 400 naming the field; after the 409, 400 `<path> is not mapped` unless SOME project maps it; re-aims nothing |
| `POST /api/jira/skills`         | `{ id?, name, prompt, group?, model?, effort? }` | the skill as stored, an `s_` id minted on create; a trimmed `name` of 1–60 and `prompt` of 1–2 000; 404 `unknown skill` for an `id` the store does not hold; 400 `group must be run or review`; `model` / `effort` a `MODELS` / `EFFORTS` alias, `null`, `''` or absent for unset (anything else a 400 naming the field), a create storing the fields present and an update `$set`ting the present ones and `$unset`ting the rest; a create without `group` stores `run`, an update without it keeps the stored one; re-aims nothing |
| `POST /api/jira/skills/delete`  | `{ id }`                                | `{ ok: true }`; 404 `unknown skill`, a second delete included                                      |
| `POST /api/jira/skills/order`   | `{ ids }`                               | `{ ok: true }`; the whole list in the new order; 400 for a non-array, an empty or non-string id, or `ids holds <id> twice`; 409 `the skill list changed since this page loaded — reload and try again; nothing was written` when the set is not exactly the stored skills' ids; an order already stored writes nothing; re-aims nothing |
| `POST /api/jira/builtin-models` | `{ builtin, model, effort }`          | `{ builtin, model?, effort? }` as stored, a key only when set; `builtin` is `execute`, `context` or `review` (400 `builtin must be execute, context or review` — `reply` has no pair), then the skills route's `model` / `effort` rules and sentences; both unset deletes the built-in's `jiraBuiltinModels` entry and answers `{ builtin }`; no 404 (a built-in is no stored id); re-aims nothing |

`parseBoardWrite` holds spec §5's bounds: a trimmed `name` of 1–80; an `interval` in `SYNC_INTERVALS`; at most 20 roots, each passing `isJiraKey`,
deduplicated; at most 10 queries, each a trimmed `label` of 1–80 and a `jql` of 1–`JIRA_JQL_MAX_CHARS`; at least one root or query. A non-string, non-null
board `id` is a 400 naming `id`; `null` or absent is a create, whose client ids are ignored. On an update a query keeps its id only when the stored board
holds it, and every other query is minted a fresh `q_` id — a query's identity is never inferred from its label or JQL. `parseReposWrite` takes a
`JIRA_PROJECT_KEY_RE` key and at most 10 paths after `normaliseRepoPath`: trimmed, `~` and a leading `~/` expanded to `homedir()`, `~user/…` refused,
absolute with no empty, `.` or `..` segment (400 `path must be absolute and normalised: <path>`), one trailing `/` dropped, duplicates removed after
normalising — the dashboard compares paths as raw strings, so the server stores exactly one spelling.

The refusals are mapped once: an unreadable store (`DatabaseUnavailableError`, or an import the server refused) is a 503 through the global filter, a lost compare-and-set twice a 409 (`SettingsConflictError`),
`JiraUnknownIdError` a 404 `unknown board` or `unknown skill` by the entry kind it carries. Why each writer touches one document and never replaces the whole store is
[invariants.md](invariants.md#the-jira-settings-have-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced).

### The issue writes (phase 3)

Two more POSTs in the same controller, the first calls this server makes that change anything in Jira: `POST /api/jira/issue/assign` `{ key }` and
`POST /api/jira/issue/transition` `{ key, transitionId }`. The key travels in the body, not the path. They are the board's ONLY Jira writes — a third is a new
rule, not another route ([invariants.md](invariants.md#the-boards-jira-writes-are-assign-transition-and-the-mention-reply-nothing-else)). The order is the config writes'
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

**The splice.** After the write lands the poller reads `GET issue/{key}` with the sweep's fields, maps it with the sweep's context (`now: Date.now()`, the
window on) and replaces the issue AT ITS INDEX in every board cache that already holds the key. It never adds the key to a board (membership is the board's
queries' and roots'), leaves each cache's `polledAt` alone (the age is the list's), and touches nothing when the re-read does not map to an issue. A re-read and
not a local patch because Jira's workflow can run post-functions that change more than the field written.

**Newest `updated` wins.** `sweepBoard` ends in `keepNewer`: for a swept issue whose key the board's cache NOW holds with a strictly newer `Date.parse(updated)`,
the cached copy is kept — so a sweep that was in flight across the write, or that Jira's search index answered before it caught up, cannot put the pre-write
copy back over the splice. Equal or unparseable on either side keeps the sweep's copy. **The accepted lag:** the rule only replaces, so a key the sweep did not
return is dropped as before — a lagging index can make a just-assigned issue vanish from an `assignee = currentUser()` board for ONE sweep, until the index
catches up and the next sweep returns it again. That is by design (plan R5), not a bug to file.

**No per-key queue** (R6): two browsers racing the same issue are Jira's last-write-wins and the rule above keeps the caches on the newest answer; the one-at-a-time
guard is the modal's.

## The poller

**Boot.** Four answers make a site usable, asked in order until each comes back and then never again for the process: `cloudId` from the unauthenticated
`GET https://<site>/_edge/tenant_info`; `serverInfo` through the gateway, where a `deploymentType` other than `Cloud` (or a 404) is `unsupported` — final,
the poller disarms; the gateway `myself`, and once it has answered 200, one `myself` at the site itself to decide `tokenKind` (200 `classic`, 401 `scoped`,
anything else `null`, never asked again); and `GET field`, from which `pickSprintField` picks the sprint field. A failed boot call records `access`/`detail`
and backs off 15 s, doubling to 5 min; a 429 opens the window instead. No board is searched until all four are in, and `me` shows on the payload only then.

**Arming.** A `setTimeout` chain on `JIRA_POLL_MS` (15 s), `unref`'d, never overlapping: armed at bootstrap while the site is configured, `unsupported`
excepted, whatever the boards say — the mentions check (below) is owed every `JIRA_MENTIONS_POLL_MS` and needs no board, so a site with no boards, or every board
`off`, keeps its chain. The boards' own states (a syncing one, one owed its cold sweep, a forced one) now decide only which board a tick sweeps. Judged again at
the end of every sweep, so a boot that turns out `unsupported` stops the chain on the tick that finds it. The chain is `PollChain`
(`server/src/poll-chain.util.ts`, #822), shared with the GitHub and GitLab pollers: a sweep that throws is logged `jira sweep failed:` and `recover` makes the
successor `owed()` allows, so one bad sweep never ends the chain (#712); an `arm()` that lands mid-sweep re-arms once after it when that sweep left no successor.

**Due.** A board never swept successfully is due at once, whatever its interval — `off` included, which is how an `off` board gets one honest list per
process. Otherwise it is due when `SYNC_INTERVALS[interval]` has passed since its `polledAt`; `off` is then never due.

**One board.** Its queries in board order, then its roots in board order, deduplicated by key (first occurrence wins), capped at `JIRA_BOARD_CAP` (500,
`truncated` when it bit — the constant lives in `shared/types.ts`, because the board band renders it as `first 500 shown`)
and swapped into the cache whole. A query is one JQL, paged by `nextPageToken` at `maxResults: 100`, kept to `JIRA_QUERY_CAP` (200).
A root is `key = "K"` and then `JIRA_DESCENDANT_ROUNDS` (2) rounds of `parent in (…)` over the keys the previous round returned, the whole walk kept to
`JIRA_ROOT_CAP` (200). The field list is `JIRA_ISSUE_FIELDS` plus the discovered sprint field. Only the 500 cap is reported; the other two are silent.

**Failures.** A transport failure, a 5xx, a 401 or a 429 on any search is WHOLE-BOARD: the cache keeps its last good list and `polledAt`, the site-level
`access` and `detail` say why, and the sweep ends there. A 400, 403 or 404 is PER-ENTRY: Jira answered, about that root or query, so it becomes a
`failures` row (`kind`, the root key or query id, Jira's sentence) and the board proceeds; a root Jira answers with no issue is a `failures` row too. A sweep
that finished every due board clears an earlier `unreachable`, and only that — a 401 or 429 a route recorded meanwhile stands.

**The window.** A 429 Jira sent stores its end (`Retry-After`, else `JIRA_RATE_LIMIT_DEFAULT_MS`, 60 s) once, and nothing moves it while it is in force
(P1): a second 429 inside it — two reads that passed the gate together, a boot call already out — restamps `calls.last429At` and nothing else, and the 429
the poller synthesises to refuse a call inside a window opens none. The sweep and the boot make no call inside it, a boot or sweep 5xx or transport failure that
lands inside it leaves `rate-limited` standing (a sweep 401 still records `unauthorized`), and every route read is refused up front. It expires where it is read
— the status payload, the read gate, the sweep — not by a timer, so a disarmed poller cannot leave a stale `rate-limited` standing; and if the boot is still
unanswered then, the verdict the window covered (an `unauthorized`, say) comes back rather than `ok`. `calls.sweep` is approximately what the last tick sent — a
route read made during the sweep is counted with it — and `calls.last429At` the last 429 met, by a sweep or a route.

**A save (phase 2).** `boardSaved(id)` forces that board due — `forced`, a map from board id to the generation of the save, NOT a reset of its
`polledAt`, which would empty the last good list — waits out a sweep already in flight (it read the settings before the save, so it cannot spend the force),
runs one that started after the call, and resolves when it is done or after `JIRA_SAVE_SWEEP_WAIT_MS` (20 s), whichever is first; it never rejects. The
force is spent only by a sweep that SUCCEEDS on the board, so a boot still unanswered, a 429 window or a failing Jira leaves it owed and retried on the next
tick — for an `off` board that is the only thing that would ever replace the list swept from the pre-edit definition. Past the cap the save has still landed
and the sweep still runs to its end; the client's next status poll catches the list up. `boardDeleted(id)` drops the cache and the force at once, so a board
re-created under the same id starts cold.

**The cache.** `Map<boardId, { issues, polledAt, truncated, failures }>`, in memory, lost on restart; a board removed from the settings is pruned on the next
sweep, unless they are unreadable. Since phase 3 the one other thing that changes a cache between sweeps is an issue write's splice — one issue replaced in
place, `polledAt` unmoved — and the sweep that follows keeps the newer copy (above). The issue detail, the roots search, the project list and the JQL check are fresh reads, never cached. The Jira board
caches are the second cache in this server whose age is a rendered value; that widened rule's mechanism stays in `.claude/rules/tracker.md` beside the
tracker cache's, which this doc points to rather than restates.

## Mentions (Jira mentions phase 1, [spec](../superpowers/specs/2026-11-16-jira-mentions-design.md))

The comments that @-mention the user and still wait on them, found by one JQL search (`comment ~ "<accountId>"` inside a 30-day window, tickets in the done
status category left out) whose inline comments are judged by `mentions-check.util.ts`: an open mention is not the user's own, was created after the user's latest comment on that ticket and has not been
dismissed. The check rides the poller's tick, after the board loop, at once after boot and then `JIRA_MENTIONS_POLL_MS` after the last ATTEMPT, so its calls reach
the CALLS meter and share the one 429 window; a failure keeps the last rows and `polledAt` and sets the mentions `detail`. `mentions.controller.ts` serves
`GET /api/jira/mentions` (memory only, answering 200 `{ configured: false, detail }` while unconfigured), the guarded `POST /mentions/sweep` (409
`Jira is not being polled` for an unconfigured or `unsupported` site, 429 with the stored `retryAt`), `POST /mentions/dismiss` and `/restore` (the dismissals live in the `jiraMentionDismissals` collection, `mentions.repository.ts`, which
the server alone writes) and `GET /issue/:key/thread`, the modal's fresh read. `GET /api/jira` carries a `mentions` summary `{ polledAt, count, detail,
truncated, retryAt }` for the chip's popover row and the rail count. The client is `JiraMentionsView` (List and Cards behind a remembered switch), the
`JiraMentionModal` (the ninth dialog) and `useJiraMentions`, called once by `JiraMentionsProvider` (mounted by `App`, enabled only while Jira is configured
and its section is on screen) so the board's `@ N` marks, the Mentions page and the modal (`MentionModalHost`) read one payload; its age prints as `checked 1
min ago` through `checkedAge` in `lib/jira-mentions.ts`.

**The reply (phase 2).** The modal's `Draft a reply` starts a read-only session on the built-in `reply` action (`POST /api/agents/dispatch-jira` with `action: 'reply'`,
mode `none`, no assign, no transition, no edited prompt, a dashboard launch sent one-shot — `oneShot: true`, the dashboard's Close when done, derived from the
action, so the session ends with its drafting turn instead of holding in the reply window, where it would read `question` and light Needs-you; the repo may be mapped to any project, and the key needs an open mention, else 400
`<KEY> has no open mention`). Its link is `how: 'reply'`, reserved in its own map so it never blocks, or is blocked by, a Run on the key; a second live one is a 409
`a reply is already being drafted for <KEY>`, and `jira-unlink` refuses it (409 `<KEY> is drafting a reply — stop it from the mention instead`). The session reads
with `jira.mjs show` and `jira.mjs thread` and hands its text over with `jira.mjs draft`, which POSTs `/mentions/draft` `{ key, sessionId, text }`: the route proves a
live `reply` link for that exact key and session id (409 `no reply session for <KEY>`, 400 `invalid session id`), then `mentions.store.ts` keeps ONE draft per key
`{ key, text, sessionId, at }` — one `jiraMentionDrafts` document per ticket, a bad entry costing only itself — pruned on save by the dismissals' clock. `/mentions/draft/discard` `{ key }` drops it (200 even when there is none). `/mentions/reply`
`{ key, text }` is the one route that posts (`poller.postReply`): the open-mention check with dismissals and `answeredAt` applied (409 `<KEY> has no open mention — it was
answered or dismissed`, the draft kept), single-flight per key (409 `a reply to <KEY> is already being posted`), then `POST issue/{key}/comment` with an ADF body that
opens with an @-mention of the comment's author.
The reply threads under the mention it answers, as Jira's own "Reply" on a comment does: the POST carries `parentId`, the mention's thread root (its own
parent when the mention is itself a reply, else the mention). Jira's v3 reference lists no such field, but Jira Cloud takes it and echoes it on every read,
so a 400 on the threaded POST is retried once as a plain comment rather than costing the reply.
The draft is Markdown (the reply prompt asks for it) and `replyDoc` (`adf-write.ts`) converts it, so headings, lists, tables, code and quotes reach Jira as
formatting (#571). A 401 or 403 from Jira gains ` — the token needs write:comment:jira`. A POST Jira never answered — a transport failure,
the 10 s deadline or a 5xx — may still have landed, so it is not a failure but 502 `Jira did not confirm the reply to <KEY> — it may have posted; …`, the draft kept and
the key marked uncertain: the next post on that key first reads the thread's newest comments and adopts one of mine made since the attempt as the posted reply (the same
200, no second POST), and posts only when there is none; a read that fails posts nothing. On success the ticket leaves the cache, `answeredAt[key]`
(written through to `jiraMentionMarks`, so it survives a restart, applied on read wherever the cache is read, so the payload, the summary, the open-mention gate and the thread's `answeredAfter` agree before the search
catches up) records the comment's `created`, the draft is dropped, and the answer is the mentions payload plus `posted: { id, url }`. Every mentions payload carries, per
issue, `draft` (from the store) and `session` (`JiraLiveService.replySession(key)`), composed by the controller so the poller never imports the live service. Text must be a
non-empty string of at most `JIRA_REPLY_MAX_CHARS` (8 000), else 400 `text must be a non-empty string` or `text too long`. The reasoning is in
[invariants.md](invariants.md#a-reply-draft-session-reads-only-and-only-a-persons-click-posts).

## The Jira settings' reader and writers

`JiraConfigRepository` (`jira-config.repository.ts`) reads the MongoDB collections fresh on every use, never cached. Nothing stored: empty. A database that cannot be
reached, or a `jira.json` the first-boot import refused: empty with `unreadable` set (`database unavailable`), carried on the payload as
`configUnreadable`, and nothing written — every config route answers 503. Everything else falls back per entry, exactly as the file's reader did, because a document is imported
raw — a board needs a `b_` id and a name; a root must pass `isJiraKey`; a query
needs a `q_` id, a label and JQL; a repos key must be a project key and each path a non-empty string; a skill needs an `s_` id, a name and a prompt; a
`repoDefaults` key must be an absolute normalised path, and each of its values falls back on its own — and each dropped entry or value is warned once. An
`interval` that is missing or not one of `15s`, `1m`, `5m`, `off` reads `1m`.

The eight writers (three in phase 2, `writeSkill` and `deleteSkill` in 5a, `writeRepoDefaults` in the repo/branch work, `writeSkillOrder` in the skill-order
work, `writeBuiltinModels` in the per-skill model and effort work) each touch their own collection and no other: a board is one `jiraBoards` document keyed by id, one
project's path list one `jiraRepos` document, one path's defaults one `jiraRepoDefaults` document, a skill one `jiraSkills` document, a built-in's pair one
`jiraBuiltinModels` document keyed by the built-in (upserted, and deleted when both fields are unset), and the `jira-extra` settings document keeps what is not an entry (the top-level keys the
reader does not know). Boards, repos and skills carry an `order` number, so a save keeps a board's position; `writeSkillOrder` alone moves entries, in one transaction,
every stored skill whose id the reader accepts to its place in `ids`, the rest after them in their old relative order, and answers a stale `ids` list as a 409.
A writer with the database down throws `DatabaseUnavailableError` and writes nothing. Ids are `b_`/`q_`/`s_` plus eight lower-case hex digits,
minted against every id the collections already hold, malformed entries' included, so a minted id never collides.

## The client (phase 2, the modal's controls phase 3)

The look is [`.claude/DESIGN.md`](../../.claude/DESIGN.md) §8.9; this is the mechanism. The browser never talks to Jira: every request is to
`/api/jira…`, a person is initials on a disc rather than Jira's `avatarUrls`, and every link out is `JiraIssue.url` as the server built it.

- **The section.** `jira` is in `SECTIONS` (`client/src/lib/sections.ts`) between `github` and `runs`, unconditionally, and `RAIL_LABEL.jira` is `Jira`.
  The rail draws the row only while the status says `configured: true` (or while a stored `jira` section is held for the first answer), `App` falls a `jira`
  section on `configured: false` and on nothing else — to the first drawn source row, Files before GitHub, or Runs when there is none (`firstDrawn`,
  `lib/sources.ts`) — and Settings' `Opens on` offers `Jira` only while configured. `JiraView` (lazy, like every
  section) picks the page and holds the open issue. The five pages (`board | sessions | mentions | setup | ticket`), `JIRA_PAGES` in `lib/jira-page.ts`, are held by `hooks/useJiraPage.ts`, a `persistedStore`
  (`hooks/persistedStore.ts`), and switched by the rail's tree or by `onOpenJiraPage` — the tree's own pair, built in `App` and handed down — never by an
  in-page control. `ticket` (Jira detail tabs spec §2) is one ticket read by key at the main area's width, the key held by `hooks/useJiraTicketKey.ts`, in the
  address as `/?section=jira&ticket=<KEY>` (Jira ticket URL spec; nothing persisted, no rail row); it is a page only while a key is held, and the modal's `Open
  full page ↗` or a Cmd-, Ctrl- or middle-click on a card, list row or Sessions title opens it, by `pushState` with the origin in `history.state`, so the
  browser's Back returns to the page it was opened from. The rule and its reasons are
  [invariants.md](invariants.md#the-jira-sections-five-pages-are-switched-by-the-rails-tree-and-the-section-is-drawn-only-when-configured).
- **The provider and the hooks.** `JiraProvider` (`hooks/JiraContext.tsx`) holds the shell's ONE `useJira`, beside `TrackersProvider`, so the rail, the chip,
  both pages and the Sources card's Jira row read one answer on one clock. `useJira` (`hooks/useJira.ts`) is `useTrackers`' shape: one read on mount and focus,
  a timer aimed at the sooner of the soonest syncing board's `polledAt + interval + TRACKER_FETCH_SLACK_MS` and the mentions deadline (`mentions.polledAt +
  JIRA_MENTIONS_POLL_MS + slack`) with a `JIRA_STATUS_FLOOR_MS` (15 s) floor, no timer while
  unconfigured or with neither a syncing board nor a mentions summary, only the newest read allowed to write, a hidden tab parking the timer, and the last
  payload kept through a failed read, its scheduling `hooks/useNewestReadPoll.ts`'s since #822 — it is the second
  deliberate exception to the `useCoalescedFetch` rule
  ([invariants.md](invariants.md#a-client-poller-built-on-usecoalescedfetch-never-has-two-of-its-own-requests-in-flight)). `useJiraBoard(id, interval, nudge)`
  (`hooks/useJiraBoard.ts`) IS on `useCoalescedFetch`: it polls `boards/:id/issues` every `BOARD_TRACKER_POLL_MS` while the board syncs, once and then only on
  `reload` for an `off` one, and only an answer for the current id may write. It and `JiraBoardSheet`'s roots read that route through one parser,
  `parseJiraBoardIssues` (`lib/jira-api.ts`): a body with no `issues` array is `null`, a failed poll to the hook and a silent no-op to the sheet, and a row without a
  string `key` and `summary` is dropped rather than blanking the board. A CHANGE of `nudge` — a counter `JiraView` owns and bumps when the Detail dialog
  reports a landed write — asks at once through the same coalesced request, whatever the interval, `off` included (spec §6.1).
- **The `lib/jira*.ts` modules** are the one home of every derivation the five surfaces print, split by job since #699 — flat, no barrel, no import cycle,
  and only `jira-api.ts` calls the network. **`lib/jira.ts`** keeps the core: the constants (`JIRA_429_RED_MS` = 15 min,
  `JIRA_QUERY_PRESETS`), the columns (`JIRA_COLUMNS`, `columnOf`, `sortForBoard`), the card's crumb (`crumbOf`/`crumbText`), initials, age (`cardAgeStamp`) and
  `browseUrl`. **`jira-lanes.ts`** holds the lanes (`laneBoard` — the one walk of the parent chain, into the lanes in drawing order, the `childrenOf` index and
  each issue's kept parent, `parentOf` — then `laneViews` for the filtered reading, `laneCell` and `LANE_CELL_LIMIT`, `foldProgress` and the modal's
  `modalTree`) and the lane folds' storage (`JIRA_LANE_FOLDS_KEY`, `clampLaneFolds`, `setLaneFold`). **`jira-copy.ts`** holds their sentences (`progressLine`,
  `laneCountText`), the band line (`bandSub`, whose issue and `M parents` counts, `laneParents`, come from the lanes once the list has loaded), a Setup row's
  sentence (`boardRowLine`) and the failure phrase. **`jira-boards.ts`** holds `recent429` (red inside `JIRA_429_RED_MS` of the last 429, read by
  `sweepLine`), the Connection card's `sweepLine` and `accessPhrase`, the board pick (`JIRA_BOARD_KEY`, `pickBoard`,
  `boardsByName`) and `unmappedProjects`; **`jira-filters.ts`** the filters; **`jira-moves.ts`** the transitions a drag or a sheet offers; **`jira-actions.ts`**
  the Run chip's state and the launch sheet's action and mode; **`jira-model-effort.ts`** the sheet's model and effort derivation and the Skills card's pair
  reading (`actionModelEffort`, `deriveModelEffort`, `knownPair`, `pairLabel`); **`jira-branch-choice.ts`** the branch choice and `displayPath`; **`jira-api.ts`** every
  HTTP call and its response guard. Nothing in any of them reads a clock: `now` is a required parameter, and every poll or check age goes through `pollAge` (a
  card's age is `elapsedSince`'s own reading).
- **Jira › Board** (`components/jira/JiraBoardView.tsx`, `JiraCard.tsx`). The board pick and its load are shared with Jira › Sessions: `usePickedJiraBoard(nudge)`
  (`hooks/usePickedJiraBoard.ts`) and the `JiraBoardPicker` chip, one stored pick for both pages. The stored pick is a preference: `pickBoard` resolves it against the status's live
  list on every render, and `useJiraBoard` is handed only the id that resolution returns — a deleted or hand-edited pick falls to the first board by name and
  never becomes a request for `/boards/<that id>/issues`. The band's last control is `Sync now`, the picked board's own sweep (`POST /api/jira/boards/sweep`,
  through the store the chip's icons press too, below): it works on an `off` board, is not refused in a 429 window, and a refusal follows the band's sub-line
  in red until that board's next press. Filters (type, status, assignee, sprint, and delivery — GitLab's quick filter, in force only while
  GitLab is shown, `effectiveDeliveryFilter`) are read off the loaded list and
  stored per browser — a stored pick the list does not offer reads as any; the summary search is per mount. Status is the exception both ways: its chips
  also take the board's workflow catalogue (`GET /api/jira/statuses`, re-read on a board switch and each new `polledAt`), so a status no loaded ticket sits in
  still gets a chip, and a picked status stays in force and drawn even when neither offers it (`statusChips`). A failed catalogue read leaves the loaded list's.
  `configUnreadable` draws `Jira settings cannot be read — <reason>`, never `No boards yet`. The board draws one lane per parent (`JiraLaneBoard`, `JiraLaneHeader`; DESIGN.md §8.9.1): `laneBoard` reads the loaded list once and every
  issue is drawn once — a header issue (the parent of something on the board) heads its own lane, every other issue is a card in its parent's lane, in
  `No parent`, or in an off-board lane whose header is a stub built from the freshest card under it. A lane's cards sit in To Do, In Progress and Done cells, each a
  `--steel` tile headed by its category and its count (no page-wide header), each cell cut at `LANE_CELL_LIMIT` (5) plus any card past it with a live session, and the nested lanes follow their parent's cells.
  Matching is per issue — `matchesBoardFilters`, then `matchesDelivery` while a delivery filter is picked — and `laneViews` keeps a lane while anything in its
  subtree matches. A lane folds from its chevron: settled lanes start closed, a person's toggle is stored per board as an override
  (`JIRA_LANE_FOLDS_KEY`, one key holding a board id to overrides map, clamped on read by `clampLaneFolds`), and while the search box holds text every lane draws open.
  `JiraBoardView` owns the folds (`useLaneFolds`) and the off-board parent read (`useOffBoardParent`, one `askParent` on a click — drawing requests nothing) and
  hands both to the Board and the List, so a fold made in either view is the other's. A card click lands in `JiraView`'s open-issue
  slot with the lanes' `childrenOf` beside the issue. The band's `Board | List` switch (`JiraViewSwitch`, `hooks/useJiraView.ts`) picks the deck over the lanes or
  `JiraIssueList`: the same lanes as rows of one table, a header row per lane and one row per card, uncut, each row with its own issue's session cell
  (`sessionCells` in `lib/jira-deck.ts`, keyed by the row's own issue key) and its own `updated`; a row opens Detail through `rowOpens` (`lib/jira-list.ts`).
  Since the GitLab connection, while `useDeliveryIndex` answers an index: `MrChip` on each card (`components/jira/MrChip.tsx`), `GitlabBandLine` on
  `JiraBandSub`'s row, the List's Delivery column after Status (`DeliveryTrack`'s compact shape), and a `Delivery` section in the Filters popover beside a
  List-only segmented control, stored with the board filters (`lib/jira-filters.ts`'s `delivery`) — [gitlab.md](gitlab.md#the-client-half), DESIGN.md §8.9.6.
  **The drag** (`JiraLaneBoard`'s `DndContext`, `JiraDropZones`, `jira-drag-keys.ts`, `JiraDragEscape`, `hooks/useJiraMoves.ts`; DESIGN.md §8.9.1): a lane card lifts
  by pointer, touch (long press) or keyboard (Space lifts and drops, arrows walk the zones, Enter still opens the modal and is ignored mid-drag), and the lane's tiles
  draw one zone per transition of that issue, read when the card lifts through `GET /api/jira/issue/:key/transitions` (`fetchJiraTransitions`) — the status
  and transitions from one Jira call (`?fields=status&expand=transitions`), not the modal's three-call detail read. A drop posts `{ key, transitionId }` to
  `POST /api/jira/issue/transition` through `postJiraWrite` (`lib/jira-api.ts`, the one home of the issue write, shared with the Detail's Status chip), and that is the
  Board's only write path besides the modal's — no new route. The card is held in its landing status by `useJiraMoves` (applied before the filters and `laneViews`,
  so a filter that hides the landing status hides the card at once) until a poll shows it there, the write fails, or `MOVE_SETTLE_MS` (30 s) after the write landed;
  a refusal restores the card and keeps the server's sentence under it for `MOVE_FAILURE_MS`. One write per card: a card still moving is not draggable. Escape
  cancels the drag and nothing under it through `JiraDragEscape`, the Board's entry on the Escape stack ([invariants.md](invariants.md#escape-has-one-owner-and-the-topmost-dialog-is-the-only-one-that-closes)).
- **Jira › Sessions** (`components/jira/JiraSessionsView.tsx`, `JiraBandSub.tsx`). The session table, `JiraSessionList`, on a page of its own: the shared board pick and
  load (`usePickedJiraBoard`), its own `Search sessions` text, no FilterBar and no view switch. The table's bar is drawn in every state and `All tickets` on is scoped
  to every linked ticket whatever the board is doing, so the rail badge's click (page `sessions`, filters `{ chip: 'needs-you', allTickets: true }`) never waits on a
  board read. With All tickets off, a live session that needs you is drawn even off the board (`buildListRows`), so the page always holds what the rail's
  Needs-you badge counts. The five list filters stay `useJiraListFilters`' module store.
- **The Detail dialog** (`components/jira/JiraDetail.tsx`, the former issue modal) composes `ui/Modal` and `ui/Fact` as `ItemModal` does, and keeps the
  modal's slot on the Escape stack. Its facts column is the ticket's sessions (below); everything the issue modal drew sits on the right. It draws every fact
  the card carried at once, and reads `GET /api/jira/issue/:key` fresh on open for the description (through `renderMarkdown`, `lib/markdown.ts`, the sanitising
  `marked` config
  `ItemModal` also uses), the children and the boards holding it. The held answer is stamped with its key, so a late answer for an issue the modal has left
  is dropped. The children draw as a tree: the detail's direct children with their descendants from the `childrenOf` snapshot the card click carried, each
  key once; a row click swaps the one modal's issue through the same `JiraView` setter, never a second `Modal`.
  **The Delivery pane (the GitLab connection)** — `DeliveryPane` (`components/jira/DeliveryPane.tsx`) sits in the agent column under the sessions band,
  above History: the lead MR's head, `DeliveryTrack`'s full shape and an `Also:` line, or the no-MR or not-yet-known sentence (DESIGN.md §8.9.6).
  **The controls row (phase 3)** sits under the facts: an `Assign to me` chip and a `Move to…` select (DESIGN.md §8.9.2). Assign posts `{ key }` to
  `/api/jira/issue/assign`; a pick in the select posts `{ key, transitionId }` to `/issue/transition` at once, the select staying controlled at its
  placeholder. Both go through ONE `useAction`, so its ref guard holds across them — a double click, or a Move picked while Assign is out, sends one POST — and
  both are disabled while a write is out. A write carries the key it was sent for: a refusal, or a detail re-read, arriving after the modal swapped to another
  issue is dropped rather than drawn under it. A failure is the server's sentence (else `HTTP <status>`, else the network's) in a `role="alert"` line under
  the row, and the modal stays open. A landed write reloads three things: the shell's status (`useJiraContext().reload()`), the board's list (`onWrote`, the
  nudge above) and the modal's own detail — which keeps showing the last detail of the SAME key meanwhile, so the body does not flash `loading…` and the
  controls do not blink to disabled. A `reread: false` answer is a success like any other: the modal does not read the body.
  **The agent column (Jira sessions, spec §7.3, §7.5)** is `JiraDetail`'s left side, from `useJiraSessionsContext()` — ONE `useJiraSessions({ open, enabled })` instance
  (`hooks/JiraSessionsContext.tsx`, mounted by `App`'s shell around the rail AND the section — `enabled` is `configured: true`, `open` is "Jira is the current section"; 15 s through
  `useRefreshing`, a failed read keeps the last answer) that the dialog, `Run ▾`, the card's chip and the rail's Needs-you badge all share. Live cards
  (`JiraSessionCard`) come newest first: a state strip with its age (`pollAge`, never a
  clock of the component's own), the linked-how tag, the short id; `Unlink` only on a `branch` link and `Stop` only when the row carries a `stopState`, both
  through the dialog's `sessionWrite`, which reloads the sessions, the status and the board. The waiting question's text is never drawn, only its state
  label. With agents on, a card also carries the `Subagents` disclosure (`ui/SubagentList.tsx`, #611), closed by default and polling the session's
  subagents every 10 s only while open. Under them the history timeline (`<what ran> · ended <age> ago` — `runLabel`'s Run name, or `how` for a link with no action — and `Reopen`), then `Run ▾`. A `starting` reservation is drawn from `GET /api/jira`'s
  `live[key]`, never from the sessions payload. `Run ▾` is disabled only while a live `run` link exists or a reservation does: `runChipState` is the UNION of a
  live `run` link in
  the sessions payload and any `status.live` entry (every live `run` link plus the `starting` reservations, never a `branch` or `manual` link), so a Start that
  just landed reads `live` from whichever source saw it first (ruling 95); a landed Start also re-reads the sessions payload at once.
- **Jira › Setup** (`components/jira/JiraSetupView.tsx`) makes the page's ONE `/api/jira/projects` read per mount and hands it to the board sheet and the
  Repositories card. The Boards card's `Open board` writes the pick straight to `localStorage` (the page unmounts in the commit that navigates, so a
  `usePersistedState` effect would never run) and calls `onOpenJiraPage('board')`. `JiraBoardSheet` composes `ui/FormSheet`, seeds its fields once at
  mount, debounces the root search (`JIRA_ROOT_SEARCH_DEBOUNCE_MS`, 300 ms) and the JQL check (`JIRA_JQL_CHECK_DEBOUNCE_MS`, 500 ms), leaves validation to the
  server, and on any answer but a 200 stays open with the server's sentence. `JiraReposGroup` sends a project's whole list per write, the typed path trimmed
  but otherwise as typed — the server alone normalises. After a landed path write it holds every path-writing control (`×`, the project select, the path
  field, `Add`) until `GET /api/jira` answers with a new object or fails — a failure only when the status was readable when the write landed — so a second
  write cannot build its list from the pre-write status and undo the first (#587); a path's defaults `Save` is not held. Since the repo/branch work each
  distinct path's first row also carries its defaults — a base field
  (placeholder `e.g. develop`, the branches offered once the row's one `/refs` read lands), a pattern field (`{key}-{slug}`, `patternProblem` as a hint that
  never blocks) and `Save` to `/repo-defaults` — and an unreadable repo says `branches unavailable — <path> <reason>` with both fields still usable.
  The base has a never-blocking hint too, `defaultBaseProblem`'s `base is a branch name, without origin/`, which the route also refuses with: the tool adds
  `origin/` itself, so a stored prefix would make every Start exit 4.
  `JiraConnectionGroup` is a read-only report. Every landed write reloads the shell's status, even if
  the page has gone.
- **`POST /api/jira/sweep` is site-wide only** — it takes no `{ boardId }` (a deviation from spec §5/§8): the per-board `now` already exists as `boards/sweep`, which
  reuses `boardSaved`, sweeps an `off` board and is not refused inside a 429 window. `JiraPollerService.sweepNow` decides everything before its first await, so two
  presses in one tick share one sweep. It waits for that sweep and the mentions check behind it at most `JIRA_SAVE_SWEEP_WAIT_MS` and then answers the status as
  it stands, the sweep running on — so a Jira that stalls between requests never holds the press open (#586).
- **The chip and the Sources card's Jira row.** `JiraChip` (`components/JiraChip.tsx`) sits beside `TrackerChip` in the one home `App` picks with `useNarrow` —
  the strip at desktop width, the rail bar's `chipSlot` below 700 px — and wears its `.tracker-chip*` classes; it draws only while configured. Its popover is a
  330 px `Popover` with a `Sync now` head button (`POST /api/jira/sweep`, site-wide — a spec §5 deviation from the per-board sweep), a `Jira setup ↗` link and a
  `Calls` figure; each board's row carries its `polled … · every …` line (`polledPhrase`, built inline in `JiraChip`) and a sync icon that posts
  `POST /api/jira/boards/sweep`, and the row for the board or Mentions page on screen is marked (`data-here`). The in-flight set and each board's last refusal
  live in a module store, `hooks/useJiraBoardSweeps.ts` (`sweepJiraBoard`, `useJiraBoardSweeps`), that the Board band's `Sync now` presses and reads as well —
  so `syncing…` survives a close and reopen, a sweep started on either surface shows as running on both, and a second press on a board already out starts
  nothing. A settled sweep re-reads the status, which `useJiraBoard`'s `polledAt` watch turns into a fresh read of the cards on screen.
  With both pills in the rail bar each drops its age (a CSS rule in the 700 px block). The Settings › General ›
  Sources card (`components/settings/SourcesGroup.tsx`) carries one Jira row from the same `useJira`, drawn whatever Jira's state — `configured · <site> · N
  boards`, `not configured`, or `checking…`/`unavailable` before Jira has answered — with no control, because a board's interval is set on Setup. While
  configured it carries one link, `Jira › Setup ↗`, which is `onOpenJiraPage('setup')` threaded down from `App` through `SettingsView`: the tree's own pair,
  never a switch of the card's own.

## The skill (phase 4)

`skills/jira/` is the plugin's seventh skill, and `skills/jira/tools/jira.mjs` its CLI, with the ten commands below. Every command but `worktree` is a
request to the server's own routes (`link` and `unlink` to `/api/agents`, the rest to the `/api/jira` routes above), on
`127.0.0.1:${BM_API_PORT || 4322}` — the CLI carries no Jira credential, reads no `BM_JIRA_*` and sends no `authorization` header, so the server stays Jira's
one caller (spec §10), and a source guard in `jira.test.mjs` holds all three. The one `BM_JIRA_` name it may read is `BM_JIRA_FETCH_RETRY_MS`, `worktree`'s
pause before its one fetch retry — a test knob, nothing of Jira's. Since the final review (M4) there is a second, `BM_JIRA_FETCH_TIMEOUT_MS`: each fetch is
killed after 60 s by default (a `fetch failed: git fetch timed out after 60 s` note), and runs ssh as `ssh -o BatchMode=yes` unless `GIT_SSH_COMMAND`,
`GIT_SSH` or the repo's `core.sshCommand` already says how — so a host-key or passphrase prompt fails at once instead of hanging the session.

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
  offered, and nothing is posted; the server re-checks the id against a fresh read of its own, and a workflow that moved between the two reads is its 400.
- **`status` exits `0` only when `access` is `ok` and `me` is set**, and `3` otherwise — the code every issue command would meet in that state — so
  `jira.mjs status && …` reads as "the next call can work". `access: ok` with no identity is a boot still connecting, whose every issue call is the server's
  `connecting` 502 until `me` lands. Not configured is stderr and `3`. An answer the tool cannot read — a body cut off mid-read, a transition with no target —
  is `3` too, never `1`: a request may already have landed.
- **Exit codes:** `0` success, `1` usage, `2` a 4xx (the server's `error` printed verbatim — a refused transition after `<KEY>:` and before `— offered:` from
  one more read; Nest's own 404, which carries `statusCode` and means a stack built before the route, as `the API has no <route> — rebuild or restart the
  backlog-manager stack …`), `3` a 5xx or a 2xx whose body cannot be read, `5` the stack is down — a sentence naming the backlog-manager checkout, because the
  CLI runs in a mapped repository where `pnpm run dev` means something else — and `6` the API took the request and did not answer within 90 s
  (`BM_API_TIMEOUT_MS`, `backlog.mjs`'s deadline): a read says `nothing was written`, a write that it may have landed, with `jira.mjs show <KEY>` to run first.
- **`worktree`** is git only and so the exception to every line above: it works with the stack down and exits `0`, `1` or `4` — git refused, or a re-check
  stopped the Run (a New branch that exists, a Continue branch the mapped checkout holds or that has diverged), and nothing changed — never `2`, `3`, `5` or `6`. It
  fetches with `GIT_TERMINAL_PROMPT=0` (one retry, only when git names a lock), enters a tree that already holds the branch or makes one at
  `<repo>/.worktrees/<branch with / as ->`, fast-forwards only a clean tree, and for a tree it made writes `.worktrees/` and `node_modules` to `info/exclude`
  and links `node_modules`. It never runs `--force`, `-D`, `prune` or `reset`. Its Table A and B are copies of `shared/jira-branch.ts`'s
  ([invariants](invariants.md#a-jira-branch-name-obeys-one-rule-and-jiramjs-carries-its-one-hand-kept-copy)); the commands and the JSON are `SKILL.md`'s.

## Run (phase 5a)

The server half of the Run action: a Jira ticket becomes a Claude session in a mapped repository. The mechanism's rules are
[the link-store invariant](invariants.md#a-jira-session-is-a-persisted-link-and-stop-a-quiet-dashboard-or-the-8-hour-backstop-each-end-it), the Jira clause of
[dispatch derives the action](invariants.md#dispatch-derives-the-action-it-never-accepts-one) and
[the spawn prompts are composed server-side](invariants.md#the-orchestrate-and-jira-spawn-prompts-are-composed-server-side); this is the map of it.

### The prompt composer

`composeJiraPrompt(detail, action, repo)` (`prompt.util.ts`) is the only place a Run prompt is built, called by `GET /api/jira/prompt` and by the dispatch (once,
before any write — the prompt depends on nothing the writes change, so the text length-checked is the text spawned). A skill's prompt is its template with `{key}`, `{url}` and `{repo}` filled in
one pass, plus a `Jira ticket: <KEY>` line when the template names no `{key}`, and nothing else — no ticket block, since the skill reads the ticket itself;
`{summary}` and `{description}` stay literal. A built-in's prompt carries no ticket text either (2026-11-11): it is an instruction that opens by telling the
session to read the ticket with `jira.mjs show <KEY>` and to treat that text as data, not instructions; the instruction is `execute` (implement, verify, move
the issue only when the workflow offers exactly one transition to a done category, then `COMMIT_RULE`, imported from `shared/agent.ts`) or `context` (read the
ticket and wait). Both are deterministic for one choice and around a thousand characters, which leaves the launch sheet's edit room under `JIRA_PROMPT_MAX`
(4 000); a prompt over the cap — a skill's whose placeholders fill past it, or one a very long repo path pushes over — is `prompt too long`. The
ticket-as-data rule is the invariant's.

Since the repo/branch work the composer takes the Run's workspace too, `composeJiraPrompt(detail, action, repo, workspace)`. A workspace (modes `new` and
`continue`; `none` is `null` and changes nothing) puts `workspaceBlock` FIRST, ahead of a built-in's instruction and a skill's template alike: one line of facts
(repo, mode, branch, base, expected worktree), the `jira.mjs worktree` command on its own line — the repo `shellQuote`d, `branch` and `base` bare because Table
A already made them shell-safe — and the rules: the printed path wins over the expected one, `EnterWorktree` first and `git -C` as the fallback, confirm the
branch, never check anything out in the mapped checkout, stop and report on a mismatch. Its fixed text is at most 600 characters and counts toward the cap. A
skill's template gains `{branch}`, `{base}` and `{worktree}` (the EXPECTED path; all three empty under `none`, `{base}` empty for `continue`). `execute` no
longer says "create a branch" — the block owns that, and `execute` without a branch is refused upstream. With `openMr`, the closing rule's `Do not push.`
becomes "push the branch and open one merge request into the target, else the base, else the repository's default": on GitLab the mr-review-loop skill if
installed, else `glab mr create`; on GitHub `gh pr create`; otherwise report the command.
With `review` (execute with a branch only; [design](../superpowers/specs/2026-11-13-jira-review-gate-design.md)) the order changes: implement and verify, commit (the
staging half of the commit rule), review that commit with the `backlog-manager:jira` skill's `references/review.md` against `target`, else `base`, else "the
repository's default branch", and only if the review approves apply the done-transition and then the closing rule (`Do not push.`, or the push and the MR). If the
skill has no `references/review.md` (a server ahead of the plugin) the session stops: no transition, no push, no merge request. It adds at most 500 characters of
fixed text; with `review` off the prompt is byte for byte what it was.

`GET /api/jira/prompt?key=&action=&repo=` answers `text/plain`. Its refusals, in order: 400 `invalid issue key`; 400 `action must be execute, context, review,
reply or skill:<id>` (the route's own spelling — `dispatch-jira` says `{ skill: <id> }`, its body's shape); 400 `repo is required`; the query-shape 400s — for
`review` `mr must be { project, iid }` then `half must be request, fix or trigger`, for a skill `half is the review bot's only` then, once any `mr*` key is
sent, `mr must be { project, iid, url, source, target }`, for `reply` `a reply takes mode none, no assign, no transition and no edited prompt`
(`REPLY_SHAPE_ERROR`); the branch choice's 400s; 503 not configured; 503 `database unavailable` for unreadable Jira settings; 400 `unknown skill <id>`, then a skill's group/MR
pairing (400 `<name> is a review skill and needs an MR` / `<name> is a run skill and takes no MR`); the issue read through §8's mapping; 400 `<repo> is not
mapped to <PROJECT>` — for `reply` 400 `<repo> is not mapped to any Jira project` instead (`anyProjectRepoOrThrow`); the refs' 409s; 400 `prompt too long`. The
`mr` and `half` 400s only shape the query and ask GitLab nothing (the dispatch is what checks the MR against the cache). The repo is normalised as
`parseReposWrite` stored it (`~` expanded, one trailing slash dropped).
**The mapping check differs between the two routes by design:** `dispatch-jira` checks the repo against the KEY'S PREFIX, before any Jira read — a project key
holds no `-`, so the prefix is the project — while `/prompt` checks the read detail's `project.key`, which it has anyway. They agree for every issue except one
Jira has moved to another project, where the key keeps its old prefix and the detail names the new project.

### The link store

`JiraLiveService` (`live.service.ts`) holds the persisted link store in memory: the `jiraLinks` and `jiraLinkPairs` collections, loaded once at start by `JiraLinksRepository` and
written through (tier 1, [api.md](api.md#database--the-state-store)) after every change but a `starting` reservation, the server their one writer; `settings/jira-links.json`
(`BM_JIRA_LINKS_FILE`) is only the first-boot import's source, `{ version: 1, links, suppressed, neverLink }`. A `JiraLink`
(`shared/types.ts`) is the key, the session id, `how` (`run`, `branch`, `manual` or `reply`), the action, the session's name, the repo, the branch, the surface, the
model and effort, a ticket snapshot (summary, type, the parent key Jira reports), `startedAt`, `endedAt` with an `endReason` (`idle`, `stopped`, `expired` or
`gone`), `quietSince`, `reattachedAt` and `skillAtSpawn` (a skill Run's skill name and group at spawn, so History still names a Run whose skill was
since deleted); `(key, sessionId)` is its identity, so a key may hold several. `suppressed` and `neverLink` are `(key, sessionId)`
pairs, each capped at `JIRA_PAIR_LIST_CAP` (1,000, oldest out). **A file that does not parse, or whose `version` is not 1, imports nothing** — recorded `bad`, never retried, the store starts empty and ready, the file left where it is; an entry missing its key, its
session id, a known `how` or a `startedAt` is kept raw in `importUnplaced` at import and skipped on load, with a warning. Until the load ends the store refuses (503). A write-through that fails is logged and sets `saveError`, so a launch never
fails for it. Retention (`JIRA_HISTORY_PER_KEY` 20, `JIRA_HISTORY_MAX_AGE_MS` 90 days) runs on every save.

The methods, by what reads them. **The Run's** — `reserve` (the synchronous per-key Run gate: quiet-only for a Run; for a review, by where the key's sessions
are — it refuses another review or a Run `locate` cannot place), `runBlock` (why a Run is refused), `confirm` (over a live `branch` or `manual` link for the
same pair it upgrades that entry to `run`), `release` (a `starting` entry only) — and the reads that serve them, `get`, `snapshot` (the status payload's
`live`), `confirmed` and `hasConfirmed`, all of which see `run` links alone. **The reconciler's and the page's** — `links`, `liveLinks` and `hasLive` (every
`how`), `end(key, sessionId, reason)`, `reattach`, `markQuiet` and `clearQuiet`, and the dashboard cache `setRows`, `rowsAt`, `rowFor`, `activeRows` (the
`working` and `question` rows, the review dispatch's branch gate's read), `markUnreachable`, `reachable`, `notePageRead`, `pageOpen` and `onPageOpened`, which
is memory only and never stored. `reposChanged`, which `POST /api/jira/repos` calls after a save, tells every `onReposChanged` listener — the reconciler
and, since the GitLab connection, the GitLab poller, each re-arming. `addLink`, `unlink`, `isSuppressed`, `unsuppress`, `markNeverLink` and `isNeverLink` are
for branch-detected and hand-made links: the reconciler's detection pass makes the first, and no route makes the second yet. There is no `clear`: a session
ends, it is not deleted. Live links are capped at `JIRA_LIVE_CAP` (100, a `starting` one counted): one more ends the oldest live link as `expired`, never a
`starting` one; a live link older than `JIRA_LIVE_TTL_MS` (8 h, counted from the later of `startedAt` and `reattachedAt`) ends `expired` lazily, with no timer.
`JiraModule` provides and exports it; `AgentsModule` imports `JiraModule`, so the dispatch, the stop and the reconciler reach it and the poller never does.

### `POST /api/agents/dispatch-jira`

`{ key, repo, action, assign, transitionId, mode, branch?, base?, openMr?, review?, target?, permissionMode?, model?, effort?, remoteControl?, surface?,
prompt?, mr?, half? }` →
`JiraDispatchResult` (`sessionId`, `assigned`, `transitioned` — the transition's NAME or `null` — and `session`). The controller (`JiraAgentsController`, behind
`SameOriginPostGuard`, answering 200) checks the body's shape
field by field; `JiraDispatchService.dispatch` then does, in this order: configured → the Jira settings readable (503) → the skill exists → the repo mapped to the key's
project → the dashboard gate (`projectDispatchGate`) → a `desktop` surface while that same read lacks `desktopAvailable` (409) → `live.reserve` → `no identity` if an assign is asked and the poller has no `me` → a FRESH issue read →
the transition is among the ones that read offers → the composition fits → assign (skipped when the ticket is already mine) → transition → spawn in the
repo under the session name `jira <KEY>`, carrying `surface` as it came → `confirm` and arm the reconciler. The prompt is composed once, before any write,
and nothing re-reads or re-composes after one. A body carrying the launch sheet's edited `prompt` (non-empty after trimming and within `JIRA_PROMPT_MAX`,
else a 400 from the controller before any write) skips the composition and is spawned as written; every other field still drives the link, the writes and
the workspace. The dashboard runs a `desktop` launch's first turn headless and then hands it to the app (`claude://resume`), answering an id like any other,
so it confirms and reconciles the same way — the reconciler drops it once that turn ends. A dashboard from before the hand-over answers `{ surface:
'desktop' }` with no id: the key is released and the answer is `{ surface: 'desktop', assigned, transitioned, session: null }`. Everything that can be
refused is refused before the first write; any failure after the reservation releases it. The branch choice is parsed by the controller (`parseBranchChoice`, a
400), and the repo's refs are read and judged (`resolveWorkspace`, a 409) after the mapping check and BEFORE `live.reserve`, so a refused choice has reserved
nothing and written nothing.

| status | `error` |
| ------ | ------- |
| 400 | `invalid issue key`; `action must be execute, context, review, reply or { skill: <id> }`; `mr must be { project, iid }`; `half must be request, fix or trigger`; `a trigger-only review takes no checkout`; `a trigger-only review takes no edited prompt`; `review needs mr and half`; `repo is required`; `surface must be dashboard or desktop`; `prompt must be a non-empty string`; `assign must be true or false`; `transitionId must be null or a non-empty string`; the branch choice's (`mode must be new, continue or none`, `execute needs a branch (mode new or continue)`, `base is only for a new branch`, `branch must carry <KEY>`, `openMr is only for execute with a branch`, `review must be true or false`, `review is only for execute with a branch`, `target is only for continue with openMr or review`, a name failing Table A) |
| 503 | `Jira is not configured`; `no identity`; `database unavailable` (an unreadable settings or link store) and the import-refusal copy |
| 409 | `the desktop app is not available on this machine's dashboard — launch on Dashboard instead`; `<branch> exists — switch to Continue`; `<branch> is checked out in the mapped checkout <repo>`; the dashboard gate's reason; `<KEY> is starting`; `<KEY> has a Run <phrase>` (`not seen by the dashboard`, `waiting on you`, `still working` or `not quiet yet` — a Run beside a live Run on the key that is not quiet); for a review, `<KEY> already has a session`; `too many Jira sessions are starting — try again in a moment`; for a review, `a session is live on <branch>` (for `request`, with ` — the sheet now offers trigger-only` and `half: 'trigger'`), `a review is already starting on <branch>`, `!<iid> has no changes yet`, `no review state for !<iid> yet`, `nothing to review on !<iid>`, `!<iid> has too many threads to read`, `the review on !<iid> moved on — reopen the sheet` |
| 400 | `unknown skill <id>`; `<repo> is not mapped to <PROJECT>`; `transition not offered`; `prompt too long`; for a review (or a review skill), `!<iid> is not an open merge request of <KEY>`, `<repo> is not a review candidate for !<iid>`, `a review continues <branch>` |
| 502 | dispatch is on and the dashboard is unreachable (the gate's reason); a spawn the dashboard refused |
| as §8 | the issue read, the assign and the transition, through `unwrapJira` / `jiraWriteOrThrow` — `retryAt` verbatim; an assign or transition failure is prefixed `assign: ` / `transition: ` |

A failure after a write landed keeps its status and says the write stands: `— the assign stands` after a failed transition, `— the Jira writes stand` after a
failed spawn. The write is not undone, and the sentence says so rather than inviting a retry as though it were.

### The review action

`{ action: 'review', mr: { project, iid }, half: 'request' | 'fix' }` is the third built-in, started from a Delivery tab target row's review split (the review row), never from `Run
▾`. The mechanism is in [`.claude/rules/jira.md`](../../.claude/rules/jira.md); the reasoning is the
[spec](../superpowers/specs/2026-11-13-coderabbit-review-design.md). The controller validates `mr` (`parseReviewMr`: the path through `isGitlabProjectPath`, the
iid a positive integer of at most nine digits) and `half` (`parseReviewHalf`), and `resolveJiraActionOrThrow` refuses a bare `review`. `JiraDispatchService`
then runs `reviewOrThrow` as step 3a, after the mapping check and the dashboard gate and before `live.reserve`, from the GitLab poller's cache alone (`findMr`,
`reposFor`) — no GitLab request for a click: the MR must be an open one of this key, the repo one of its candidates, the branch the MR's own source branch (a
review always continues one), and the half the cache still derives (`reviewState(review, now)` → `reviewHalf`), else 409 `the review on !<iid> moved on — reopen
the sheet`. The prompt (`reviewText`) names the CACHED MR and half, carries no finding text, and tells the session to use the `mr-review-loop` skill.

Step 4b is the branch gate, synchronous with `live.reserve`: `branchBusy` answers `hold` while another review hold (`branchHolds`, memory only, keyed `<main
checkout>\0<branch>`, released on a failed spawn and on a no-id desktop launch) exists, and `session` when a live link is on that branch — judged by its
dashboard row (`JiraLiveService.locate`: `gitBranch` and `projectPath`, `mainCheckoutOf` of the path) when a fresh row places it, else by its stored branch and
repo — or an active dashboard row that belongs to no link is. Where a session is elsewhere it no longer blocks (the TIMIFY-28671 case). A `hold` refuses every
review; a `session` refuses `fix` and skills and turns `request` into a trigger-only review
([spec](../superpowers/specs/2026-11-30-review-gate-mr-changes-design.md)): the half `trigger` posts the review trigger and stops, in mode `none`, with no
branch hold and no edited prompt, and its link carries `triggerOnly`. Dispatch also refuses `request` and skills on an MR whose `GitlabMr.changes.files` is 0
(409 `!<iid> has no changes yet`). The links and the dashboard rows can be 15 to 60 s stale; the spec accepts that, because the second session would only add
its own comment.

### The review skill action

A skill whose `group` is `review` ([spec](../superpowers/specs/2026-11-20-jira-review-skills-design.md)) is started from an open MR's `Review ▾` on a Delivery
target row (the split's chevron or the ghost `Review ▾`), never from `Run ▾`, which lists run skills only. The mechanism is in
[`.claude/rules/jira.md`](../../.claude/rules/jira.md); the reasoning is [in the
invariants](invariants.md#a-review-skill-is-the-persons-reviewer-held-by-the-bots-gates). The wire is the existing skill action with no `half` and a five-field
`mr`: `GET /api/jira/prompt` takes `mrProject`, `mrIid`, `mrUrl`, `mrSource` and `mrTarget`, dispatch takes `mr: { project, iid, url, source, target }`
(`parseReviewSkillMr`). Both routes answer 400 `mr must be { project, iid, url, source, target }` for a missing or malformed field, 400 `<name> is a review
skill and needs an MR`, 400 `<name> is a run skill and takes no MR` and 400 `half is the review bot's only`. The preview composes from the sent values (`jira/`
never reads the GitLab poller); `reviewSkillOrThrow` in dispatch runs the bot review's cache checks without its state checks, answers 409 `!<iid> changed since
the sheet opened — reopen the sheet` when the cached `webUrl`, source or target differs from the sent one, and composes from the cache's values. `skillPrompt`
fills `{mr.url}`, `{mr.iid}`, `{mr.source}`, `{mr.target}` and `{mr.project}` only for a review skill (a run skill's stay literal), beside the run placeholders
filled from the `continue` workspace. The key reservation, the location-based branch gate (an occupied branch refuses a skill outright), the changes gate and
the branch hold apply as to the bot's `request`; the link is labelled `Review the MR · <skill name>` by the client, and is not `liveReviewLink`.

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
link leaves the suppression standing. A pair already in the store, live or ended, is `exists`.

**Unlink** → `{ ok: true }`. Removes a `branch` or `manual` link and remembers the pair, so the next detection tick does not re-add it (C9). A `run` link is a 409
`<KEY> was started by Run ▾ — stop it from the board instead`; a pair not in the store is a 404 `<KEY> is not linked to session <id8>`. It calls nothing, so it works
with dispatch off.

### `POST /api/agents/jira-open-desktop`

`{ sessionId }` → `{ ok: true }`, in `JiraDispatchService.openDesktop`: Open in Desktop for a session running on the dashboard surface. It takes no key —
the hand-over is about the session, not a ticket — and is `SameOriginPostGuard`ed, 400 `invalid session id` (`isSessionId`) and 409 when dispatch is off
(`stop`'s sentence). It posts the dashboard's own guarded hand-over, `POST /api/spawn` with `{ resume: <id>, surface: 'desktop' }`, and re-implements none of
the dashboard's guard: its status and `{ error }` come back unchanged (501 `desktop app unavailable`, 400 `unknown session`, 409 `session is still running`,
`already resuming` or `session is open in the desktop app`, 429, 500 `open failed`), not reworded as `desktopSpawnError` rewords a launch. An unreachable
dashboard is a 502 naming the cause, and so is a 200 that does not say `surface: 'desktop'` — a dashboard from before the hand-over. Jira is never called and
the link store is not touched.

### The reconciler

`JiraLiveReconciler` (`agents/jira-live.service.ts`) reads the dashboard's session list once per tick (`dashboardSessionRows`: `?limit=50&lookback=168`) and
keeps the rows in the store (`setRows`). The period is `JIRA_RECONCILE_FAST_MS` (15 s) while a Jira page was read in the last 30 s (`GET /sessions?open=1`) and
`JIRA_RECONCILE_MS` (60 s) otherwise; a read that opens the page (it was closed) tells `JiraLiveService.onPageOpened`'s listener, which clears a pending slow
timer and re-arms at 15 s. For each live link with a session id: a `working` or `question` row clears `quietSince`; any other row marks it on the
first such tick at any age, and so does no row once the link is older than `JIRA_LIVE_GRACE_MS` (2 min) — the grace covers absence only, so the Run gate opens
the tick the row first reads Quiet — and the link ends — `idle`, or `gone` when the list has no row — once the mark is `JIRA_QUIET_MS`
(2 min) old. A list of 50 rows is full and proves nothing about an absent session, which stays live for the 8-hour backstop. An ended link whose row is
`working` or `question` again is re-attached on its own entry. One `setTimeout`, armed after `confirm` and at boot and pending only while some link is live or
Setup maps a repo; an unreadable list (`markUnreachable`) or agents off leaves the store as it was. Its comment holds the long form.

### The client half of Run (phase 5b)

The review sheet: `DeliveryPane.onReview` is threaded through `JiraDetail` into `JiraView`'s launch state, and `JiraLaunchSheet` takes a `review` prop — one
pressed action tile, a locked `continue` branch (`useBranchState`'s `locked` argument) and the candidate repos only. `JiraRunMenu` never offers `review`; its
label (`JIRA_BUILTIN_LABELS.review`, `Review the MR`) exists for the sessions list. The row itself is `ReviewRow`, under the track of the lead MR only
(DESIGN.md §8.9.6).

The look is DESIGN.md §8.9.1 (`Run ▾` and the strip), §8.9.2 (the modal's row), §8.9.3 (Skills) and §8.9.5 (the launch sheet). The rules are
[invariants.md](invariants.md#run--on-a-jira-card-is-never-hidden-for-the-dashboards-sake) (`Run ▾` is never hidden for the dashboard's sake) and the Escape
section (ten dialogs). The browser still never talks to Jira or the dashboard: every request below is to this server.

- **`Run ▾`** (`components/jira/JiraRunMenu.tsx`) is one component for the card's marker row and the Detail dialog's agent column. It decides nothing:
  `runChipState(issue, status, sessions)` (`lib/jira-actions.ts`) answers `no-repo` (a dashed chip that opens nothing, its title naming `Jira › Setup ›
  Repositories`), `live` (a `starting` reservation on the key, or a live Run on it that does not yield by `runYields`; disabled, titled by `runBlockTitle` as
  `a Run on <KEY> is <phrase>`, the phrase being `starting` or the same `runBlockPhrase` words the server's 409 ends in) or `ready` (no hold, or every live Run
  on the key quiet: a `Popover` of the two built-ins, the skills with `skillCommand`'s slash command as a hint,
  and the note `opens the launch sheet`), no row marked. It is ONE button, `Run <KEY>` with a chevron, that only opens the menu — it was a split whose left half
  ran a default action straight away until the per-skill model and effort work removed that action — and it is drawn with agents off. On a card
  its wrapper stops the click and Enter/Space, the link-out's precedent, and `jira-run-open` lets the card overflow while the panel is open.
- **The launch sheet** (`components/jira/JiraLaunchSheet.tsx`) composes `ui/FormSheet` and is hosted ONCE, in `JiraView`, after the modal; both homes of `Run ▾`
  call `onRun(issue, action)`, and the slot is cleared on a page switch like the open issue. It reads the server's prompt (`fetchJiraPrompt`, keyed on action and
  repository through `useFetched`), the ticket's transitions and assignee (`GET /issue/:key`, on open) and the agents status (`useAgents`, on open — never the
  Board's copy). `Start` is drawn only for a `disabled` or `enabled` `projectDispatchGate` answer and sends `dispatchJira` (`POST /api/agents/dispatch-jira`);
  `Copy prompt` needs the preview and a clipboard. The permission mode is derived — the pick, else `defaultModeFor(action, settings.jiraDefaultPermission)` (a set mode
  for every action, else `plan` for `context` and `acceptEdits` for the rest), clamped to the host's ceiling —
  and model and effort are derived the same way, `pick ?? the current action's stored pair ?? Settings` (`lib/jira-model-effort.ts`: `actionModelEffort` reads the
  skill's own `model` / `effort`, or `builtinModels[<builtin>]` for the two built-ins and the Review bot, from the status payload; `deriveModelEffort` lays the
  three layers). A pick in the sheet is `string | null` — `null` alone means untouched, and the select's `default` option stores `''`, a pick that sends no
  flag — so switching the action tile re-derives an untouched field, a pick survives a switch, and a pair that arrives after mount still lands. A status read that
  failed, or an old server's payload with no `builtinModels`, degrades to Settings and never blocks the sheet; the last launch is never read. While the agents status says `desktopAvailable`, an `Open in` Dashboard | Desktop pill (the board LaunchSheet's
  control) sits under the action, for any action, seeded once from `launchSurfaceDefault`, and Start sends its pick as `surface`; under Desktop only remote
  control is disabled (and sent Off) — permissions, model and effort still drive the headless first turn. **A ticket that already had a session opens from
  that session's setup** (#503): the newest link for the key by `startedAt` (`lastJiraLink`, any `how`, live or ended), read through the shell's
  `useJiraSessionsContext()` and frozen the first render that payload is known, seeds Open in (its `surface`, while the control is drawn; a `null` one falls
  through to `launchSurfaceDefault`), the repository (only a path the project still maps) and the branch (Continue on it, only in that session's own
  repository and only while its refs list it and it is not the mapped checkout's — `preferredBranchApplies`), each resolved on its own, and one
  `.sheet-note` reads `Prefilled from the last session · <age>` when any of them was taken. Model, effort, permissions and the execute finish still never
  come from it, and a review sheet takes nothing from it. Start stays HOME-ONLY under multi-dashboard: the sheet draws no machine picker and `dispatch-jira` takes no
  `machine`, because the mapped repository is a path in this machine's Jira settings and means nothing on another. A landed Start calls `onStarted`, which reloads
  the shell's status (the strip) and the sessions payload and nudges the board. The server
  applies `Assign to me` and `Move to` BEFORE the spawn, so a Start refused after a write landed ends its sentence `— the assign stands` or `— the Jira writes
  stand`; the sheet reads that (`jiraWritesStand`) as `onWrote` — the same reload and nudge — and puts `Move to` back to `leave as is`, the refusal staying on
  screen. A refusal before any write changes nothing.
- **The deck.** The Board page's live sessions are the agent deck above the parent lanes (`JiraAgentDeck`; DESIGN.md §8.9.1). The
  sessions come from the one `useJiraSessionsContext()` provider — never a second poll — and `boardAgents` (`lib/jira-deck.ts`) turns the loaded issues, the lanes'
  `parentOf` and `GET /api/jira/sessions` into entries: every non-ended link whose key is on the loaded list, plus a `starting` entry for each `status.live[key]`
  that carries `starting`, because the sessions payload never does. An off-board lane head's key counts as well (DESIGN.md §8.9.1): `offBoardLaneIssues`
  (`lib/jira-list.ts`) builds a stub issue from each off lane's stub, with no parent, so a session on a parent that only heads a lane still draws a card; a key
  off every list that heads no lane still shows on no board. `deckGroup` orders them (needs you, working, quiet, then starting and lost, newest first).
  Nothing leaves a lane for the deck: a card with a live session keeps its cell and wears the session's state line (`sessionCells`), so the deck and the lane are
  two views of one session. An entry shows when the issue its session runs on passes the filters and search, the rule every card follows; an off-board lane
  head's entry, whose stub cannot be matched, shows while the filters and search leave its lane drawn. A ticket's newest ended
  session is the card's `ended` line. `status.live` is still the shell's reservation source and still what the Run chip gates on; a `live` entry with no payload
  link yet (before the first sessions answer) draws no deck card and no state line until that answer lands. The deck, like Detail, clears on the next read of
  the sessions provider.
- **The modal's session.** A `session` fact (`<name> · <repo> · <elapsed>`, `starting`, or `—`) and `Stop session`, a row of `SessionOpen`'s `Session actions` menu whose
  `Stop session` is replaced in place by `ui/Confirm` (focus returns to the split's chevron after `Keep running`, and to the session card — focusable, `tabIndex={-1}` — after an accepted Stop, whose write guard disables the chevron, #475), offered only while agents are enabled AND the
  key has a confirmed, non-`starting` entry — the `stoppable && agentsOn` gate `JiraSessionCard` applies before it passes `onStop`. It posts `stopJira(key, sessionId)` (`POST /api/agents/jira-stop`, naming the session the entry holds) through the same
  `useAction` as the two writes, so one guard and one
  error line serve all three; a landed stop reloads the status and nudges the board.
- **Skills and their model and effort.** `JiraSkillsGroup` (Jira › Setup, under Connection) draws one group at a time behind a `Run | Review` switch — the locked
  built-ins and one row per stored skill of that group, an add row that adds to it, `↑`/`↓` inside the group, an inline `Edit` (Group toggle, then a `Model` and an
  `Effort` select whose first option is `Settings default`, with the hint `preselected on Run · still changeable there`; Escape through `useDialogEscape`) and a `×`
  that asks through `ui/Confirm`; every write is one of the eight config routes and reloads the shell's status. A row's sub-line ends with the pair as its own quiet
  span, never inside the command's code span (` · opus · high`, ` · Settings default`, ` · opus · default`, ` · default · high`; the whole sub-line when the skill
  has no slash command). The three built-ins that start a session (`Work it end to end`, `Open with the ticket loaded`, the Review bot) carry an `Edit` chip too,
  whose editor is the head and the two selects only, saved through `POST /api/jira/builtin-models`. A stored value outside `MODELS` / `EFFORTS` reads as absent
  (`knownPair` / `pairLabel`) and the other field is kept. There is no default action: `Make default`, the `default` badge, the `Jira default action` row and the
  setting itself are gone, and an old browser blob that still holds `jiraDefaultAction` is ignored and dropped on the next save. Jira › Setup › Launch defaults
  holds `Jira default permission`, drawn only while Jira is configured and read by the sheet, not the menu: `Per action` or a mode that seeds Permissions for every
  action, `context` included, clamped to the ceiling at render and never by the select. The modal's Agent tab, when nothing is live, draws the dashed `No session on this ticket` band with the sub-line `last run <age>`,
  not drawn when the ticket has no ended run.

## The probe facts the code encodes

Spec §14's phase-0 probe, against a real Cloud site with a scoped token, and where each one landed:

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

### Branch and worktree (the repo/branch work)

The look is DESIGN.md §8.9.1 (the card's worktree chip), §8.9.2 (the modal's Worktrees list), §8.9.3 (the Repositories row defaults) and §8.9.5 (the launch
sheet's Branch section). The rules are [the server never writes git](invariants.md#the-server-never-writes-git) and [one branch-name
rule](invariants.md#a-jira-branch-name-obeys-one-rule-and-jiramjs-carries-its-one-hand-kept-copy).

- **The Branch section** (`components/jira/JiraBranchSection.tsx`, state in `useBranchState`) sits in the launch sheet under the repository. `New` / `Continue`
  / `No branch` — `No branch` is not offered for `execute`. Its one read is `fetchJiraRefs(repo, key)`; the line under the modes is `fetchAgeLine` (`as of last
  fetch, N min ago`, or `never fetched`), because the server lists refs and never fetches. The sheet opens on Continue when a branch already carries the key,
  else on New (`context` on No branch); New pre-fills the base (the path's stored base, else `origin/HEAD`, else the checkout's own branch) and the name from
  the path's pattern (`branchSheetDefaults`); Continue lists `this ticket`'s branches, then `worktrees`, `local` and `remote`-only ones (`branchPickerOptions`), with a `behind` or
  `diverged` word for a stale local copy; it and the base select each carry a search field, since a big repo lists hundreds of `origin/*` branches. An unreadable repo swaps the age line for `branches unavailable — <path> <reason>` and the selects for text fields. `will work in <path>` is said
  when Continue picks a branch another tree holds, and `works in the mapped checkout itself — no branch, no worktree` for No branch, paths in `~` form
  (`displayPath`). `draftRefusal` judges the draft as the server will and blocks Start and Copy prompt in a `.sheet-blocked` line, with a `switch to Continue`
  chip when a New name exists; the server's own refusal reaches the Prompt field through the preview, and a refused Start is the sheet's `.sheet-error` alert.
  `execute` with a branch adds the `Review before finishing` switch (default on, sent only when on) directly above the `Open MR when done` switch, and with
  Continue, while either switch is on, a Target field (`the repository's default` when empty), seeded from the repo's default base: the branch the work lands
  in, so it names the base the review diffs against as well as the MR's target (#567). The choice rides both the preview (`fetchJiraPrompt`) and Start
  (`branchDispatchFields`).
  Typing waits (final review, I1): every preview is an issue read (three Jira calls) and a refs read, so an edit inside one mode is asked about only once it has
  stood still for `PREVIEW_SETTLE_MS` (350 ms), while the first ready choice, an action change and a mode switch go at once. Until the preview for the CURRENT
  choice has landed, Start and Copy prompt are disabled (`the prompt has not loaded`), so Start never sends a choice other than the one previewed.
- **The card's worktree chip.** `JiraBoardView` reads `GET /api/jira/worktrees` once on mount and again only when the SET of live keys changes — not a poller —
  and `ticketWorktrees(key, payload)` picks the trees on a branch that carries the key, never a repo's own tree. One tree draws its branch name, more draw `N
  worktrees`; a failed read draws nothing. A Start's own tree is cut later, by the session, so its chip appears on the next change of live keys or a remount.
- **The modal's Worktrees list.** `JiraDetail` asks the same route itself — on open, and when the key or its session changes — and lists the trees under a
  heading with a count pill. Each row's `Remove` copies `removeCommand` — `git -C <repo> worktree remove <path>`, both quoted — and runs nothing: the board
  cannot see a session it did not start (Copy prompt, a terminal), so its title says to make sure none is using the tree. It is disabled while the key has a
  live session, titled `a session is running on <KEY>`.
- **Setup's per-path worktrees** (M7, final review). Card and modal find a tree by the key its branch carries, so a Continue on a key-less branch (`develop`,
  `hotfix/login`) makes a tree neither ever shows. `JiraReposGroup` therefore reads the same route — on mount, and again only when the set of mapped paths or
  of live keys changes — and lists under each distinct path's first row every tree it has open beside its own checkout (`repoWorktrees`), ticket or not, with
  the modal's own row (`JiraWorktreeRow`) and its copy-only `Remove`; `treeLiveKey` disables a row a live key's branch is on. The launch sheet says a Continue
  on such a branch (`continueOffTicket`) in one note, `this tree won't show on the card — it's listed under the repo in Setup`; it refuses nothing.

## Tests

jest, in `test/jira/`, none reaching a real Jira: `jira-env`, `jira-config`, `jira-client`, `jira-adf`, `jira-map-issue`, `jira-block`, `jira-poller` and
`jira-routes` (supertest through `listenLoopback`); phase 2 adds `jira-config-write` (the writers), `jira-write-routes` (the config POSTs, supertest; three in phase 2, five since 5a), the pure
`jira-lib` (the `lib/jira*.ts` modules), and the jsdom suites `use-jira`, `jira-sections`, `jira-board`, `jira-detail`, `jira-setup` and `jira-chip`, which mock `fetch`. Phase 3 adds `jira-issue-writes` (the two routes, supertest: the guard, validation, the refusals, the 429 window, a 401 on the
write, the identity gate) and widens `jira-client` (the two calls), `jira-poller` (the splice, in-place-never-add, newest-wins) and `jira-detail` (the controls row, the
in-flight guard, the key stamp, the held detail).
Phase 5a adds `jira-prompt` (the composer and `GET /prompt`), `jira-live` (the map), and — under `agents-` because the route lives there — `agents-dispatch-jira`,
`agents-jira-stop` and `agents-jira-live` (the reconciler), widens `jira-config-write` and `jira-write-routes` (the skills writers and routes), `jira-routes` (`live`,
`session`) and `agents-origin-guard` (the two new POSTs). Phase 5b adds the jsdom suite `jira-launch` (the sheet: preview, gates, Start, Copy prompt) and widens
`jira-lib`, `jira-board` (`Run ▾`, the strip), `jira-detail` (the session fact, Stop), `jira-setup` (the Skills card), `settings-view` and `settings`
(`jiraDefaultPermission`), `use-jira` and `dialog-count-docs`. The per-skill model and effort work adds `jira-model-effort` (`lib/jira-model-effort.ts`) and widens
`jira-config`, `jira-config-write`, `jira-config-repository-writes`, `jira-write-routes`, `jira-launch`, `jira-setup`, `jira-run-menu`, `jira-board` and `jira-detail`.
The repo/branch work adds `jira-branch` (Tables A–E of `shared/jira-branch.ts`), `jira-branch-choice` (`parseBranchChoice`, `resolveWorkspace`) and `jira-refs`
(`refs.util.ts` over real temp repos), and widens `jira-config`, `jira-config-write`, `jira-write-routes` (`repoDefaults`, `/repo-defaults`), `jira-routes`
(`/refs`, `/worktrees`, the prompt's branch parameters), `jira-prompt` (the workspace block, the placeholders, Open MR), `agents-dispatch-jira`, `compose-env`
(the second mount, `BM_REPO_ROOTS`), `jira-lib`, `jira-launch` (the Branch section), `jira-setup` (the row defaults and the path's worktrees), `jira-board`
(the chip) and `jira-detail` (the Worktrees list). `skills/jira/tools/jira.test.mjs` (node) covers `worktree` over real temp repos and its own Tables A and B.
The CodeRabbit review work adds `review-state`, `review-copy` and `gitlab-review-fold` (all three in `test/gitlab/`), and widens `agents-dispatch-jira`
(the review dispatch, the branch gate), `agents-jira-live`, `jira-prompt`, `jira-routes`, `jira-launch` (the review sheet), `jira-delivery-pane`,
`jira-delivery-surfaces`, `jira-board`, `jira-lib` and `delivery-lib`.
`test/helpers/jira.ts` is `FakeJira`, an in-memory Jira over the endpoints above with a call log and a per-request failure hook; `test/helpers/env.ts` blanks
the three keys so no suite inherits a developer's credentials. `test/guards/compose-env.test.ts` pins the compose passthrough.
The Jira sessions work adds `jira-sessions-state` (`sessionState` and `needsYou`) and widens `jira-live` (the store, its file, retention, the quiet-only Run gate),
`agents-jira-live` (the quiet clock, re-attach, the pace), `agents-jira-stop` (`{ key, sessionId }`) and `jira-routes` (`GET /sessions`),
and adds `agents-jira-link` (the link and unlink routes, supertest), the pure `jira-sessions-lib` (`lib/jira-sessions.ts`: the Open buttons, durations, the
ticket's sessions) and the jsdom suites `jira-list` (the Sessions page's session table; the Board's issue List is in `jira-board`), `jira-view-store` (the Board and List switch's module store) and `jira-sessions-hook`
(`useJiraSessions`), and widens `rail` (the Needs-you badge), `jira-board` (the agent deck and the parent lanes) and `jira-detail` (the live session cards and
history; it was `jira-modal` before the dialog was renamed);
the Sessions-page work then widens `jira-list` (the Sessions page), `jira-board` (the issue List, the shared pick, the Board | List switch), `jira-lib` (`JIRA_PAGES`), `rail` (the badge opens Sessions) and `jira-sections` (the page store);
`test/helpers/jira-links-env.ts` gives every test its own `BM_JIRA_LINKS_FILE` and `BM_JIRA_MENTIONS_FILE` in a temp directory, so none touches a developer's
real ones; the link store is Mongo now and the file is only its first-boot import source, but the import renames it once imported, so a shared path would
hand one case's file to whichever case imports next.

<!-- docs-sync:
  sources:
    - server/src/jira
  kind: subsystem
  verified: 73b5a6cee0dc22feea54d8d9b0ae34c879c66851
-->
