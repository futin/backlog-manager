---
paths: ["server/src/jira/**", "server/src/agents/jira-*.ts", "skills/jira/**", "docker-compose.yml", "shared/jira-branch.ts", "server/src/agents/session-stop.util.ts"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **The Jira settings live in MongoDB, written only by the server, and a file that cannot be imported is never replaced.** `JiraConfigRepository`
  (`server/src/jira/jira-config.repository.ts`) owns five collections — `jiraBoards`, `jiraRepos`, `jiraRepoDefaults`, `jiraSkills`, `jiraBuiltinModels` — plus the `jira-extra`
  document of the `settings` collection, and is read fresh on every use and cached nowhere. `settings/jira.json` (`BM_JIRA_FILE` overrides the path) is only the
  first-boot import's source: `MigrationService` imports it once, then renames it `jira.json.migrated-<ISO>`; a file that does not parse is REFUSED, not recorded
  — the import is retried at every boot, reads answer 503 and every write answers 503 `<file> cannot be imported: <reason> — fix the file and restart; nothing
  was written`. Until the import has settled, and while Mongo is unreachable, the store raises `DatabaseUnavailableError` (503 `database unavailable`);
  `GET /api/jira` carries that as `configUnreadable` — and the sweep prunes no board cache while it says so. The fallback is per ENTRY: `readBoard`,
  `readQuery`, `readRepos`, `readRepoDefaults` and `readSkill` each skip only the document that fails (a board whose id is not a `b_` id or whose name is empty,
  a root that fails `isJiraKey`, a query, a repos key or path, a skill), with one `console.warn` naming the collection and the id
  — once per fault, not once per read: `JiraConfigRepository.read()` logs only the lines its previous read did not have; a missing or unknown `interval`
  reads `DEFAULT_JIRA_INTERVAL`. Boards, repos and skills carry an `order` number and are served sorted by it, the file's order at import. The eight writers are
  `writeBoard`, `deleteBoard`, `writeRepos`, `writeRepoDefaults`, `writeSkill`, `deleteSkill`, `writeSkillOrder` and `writeBuiltinModels`, called by `POST /api/jira/boards`,
  `/boards/delete`, `/repos`, `/repo-defaults`, `/skills`, `/skills/delete`, `/skills/order` and `/builtin-models` (`jira-write.controller.ts`) and by nothing else. Each touches ONE
  document — a board by id, one project's paths by key, one path's defaults by path, a built-in's model/effort pair by built-in key (`execute`, `context` or `review`; `reply` has none; a stored model or effort outside `MODELS` / `EFFORTS` reads as absent, never a drop), a skill by id (`s_` ids, a name of at most 60 characters, a prompt of at most
  2 000 — `JIRA_SKILL_NAME_MAX_CHARS` and `JIRA_SKILL_PROMPT_MAX_CHARS`, `shared/types.ts`, which the Skills card reads too) — so a malformed neighbour, or a key this code does not know, is never rewritten or dropped by another entry's save. An update or delete naming an id
  the store does not hold throws `JiraUnknownIdError`, which carries the entry kind and is a 404 `unknown board` or `unknown skill`. `writeSkillOrder` is the one
  writer that moves entries: `{ ids }` must be exactly the distinct ids `readSkill` accepts (400 for a non-array, an empty or non-string id, or an id twice;
  otherwise `JiraSkillOrderStaleError`, a 409 `the skill list changed since this page loaded — reload and try again; nothing was written`); the stale check and
  every `order` update run in one transaction, a document the validator rejects keeps its relative order after the ordered ones, and an order already stored
  writes nothing. A handler runs guard (`SameOriginPostGuard`) → validate (400) → configured (503) → write → re-aim, and config writes stay open under `access:
  unauthorized`, because they touch only the database. A saved board then awaits `boardSaved` (sweeps that board, bounded by `JIRA_SAVE_SWEEP_WAIT_MS`, never
  rejects, so the route adds no second timer) — and so does `POST /api/jira/boards/sweep` `{ id }`, one board's `now` (the
  chip's per-board icon, the Board page band's `Sync now`), which writes nothing: guard → 400
  → 503 → 404 `unknown board` → `boardSaved`, never a second sweep path; a deleted one calls `boardDeleted` and `arm()`; repos and skills re-aim no Jira poller
  work, since no Jira sweep reads them (a repos save only calls `JiraLiveService.reposChanged`, whose `onReposChanged` listeners arm the session reconciler and
  the GitLab poller, which re-derives its mapping from the saved repos; neither is awaited by the save). `repoDefaults` (absolute normalised path → `{ base?,
  namePattern? }`) falls back per VALUE: a base failing `defaultBaseProblem` (Table A, then `is a branch name, without origin/`) or a pattern failing
  `patternProblem` costs only itself; `/repo-defaults` takes `null` for unset (both `null` deletes the document) and adds one check after the 503, a 400 `<path> is
  not mapped` unless SOME project maps the path. Why:
  [invariants.md](docs/subsystems/invariants.md#the-jira-settings-have-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced)
- **The Jira token never leaves the server: the browser and `jira.mjs` both go through the server's own routes (`/api/jira`, `/api/jira/mentions/draft`
  for `draft`, and `/api/agents/jira-link|jira-unlink` for `link` and `unlink`), and the poller is armed while the site is configured and not `unsupported`.**
  `jiraEnv()` (`env.util.ts`) reads `BM_JIRA_SITE`, `BM_JIRA_EMAIL`, `BM_JIRA_TOKEN` (spelled once, in `JIRA_ENV`) per call, trimmed, never cached; whitespace
  is absent, the site is lower-cased and must pass `isJiraHostname`, and `detail` names the first problem — emptiness first, in site/email/token order, then the
  hostname shape. Every call is `JiraClient.request`'s: the gateway `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3` (`GATEWAY_HOST`, not configurable),
  except the unauthenticated `tenant_info` (no `authorization` header at all) and the one `myselfAtSite` probe, sent once and only after the gateway `myself`
  answered 200 (spec §3).
  A read's 2xx whose non-empty body is not JSON is `status: 0` there (#865); the three writes pass `kind: 'write'` and keep their status. An empty body is a
  success with `data: null`, and a body that breaks off is `0` for a write too.
  `authorization: Basic …` is built there and nowhere else, and every `message` is Jira's sentence, the transport error's or the client's own,
  never the request.
  `JiraStatusPayload` carries `site`, `me.name`, `me.accountId` and `tokenKind` — never the email or the token. Compose passes all three as
  `'${BM_JIRA_<NAME>:-}'`, pinned through `JIRA_ENV` by `test/guards/compose-env.test.ts`. `JiraPollerService` is a `setTimeout` chain on `JIRA_POLL_MS`, `unref`'d,
  armed at bootstrap while all three keys are set and the site is not `unsupported` — whatever the boards say, because the mentions check is owed every
  `JIRA_MENTIONS_POLL_MS` and needs no board, so a site with no boards, or every board `off`, keeps its chain (`mentionsArmed()`; `owed()` is the same test on
  the boot's `access`). `unsupported` is final and disarms; unconfigured makes no call. Which board is DUE is still the board rules' question (a syncing
  board, one owed its cold sweep, a forced one) and no longer the chain's. The rule is judged at the end of every sweep, after its awaits, on the boot's
  `access` alone — `owed()` reads neither the Jira settings nor the env (the sweep checked the env at its start), so no board can change it. `skills/jira/tools/jira.mjs` dials `http://127.0.0.1:${BM_API_PORT || 4322}` and nothing else — `jira.mjs
  link|unlink <KEY>` POST `{ key, sessionId }` to `/api/agents/jira-link|jira-unlink`, the session id read from `CLAUDE_CODE_SESSION_ID` (unset is exit `1`,
  nothing sent; `draft` sends `{ key, sessionId, text }` with its session id the same way) — reads no `BM_JIRA_*` and sends no `authorization` header; the source guard in `jira.test.mjs` (comment lines stripped) holds all three. Its
  one allowed `BM_JIRA_` name is `BM_JIRA_FETCH_RETRY_MS`, `worktree`'s pause before its one fetch retry (default 1 000 ms) — a test knob, carrying nothing of
  Jira's — and its second is `BM_JIRA_FETCH_TIMEOUT_MS`, the bound on each `worktree` fetch (default 60 s), a test knob too. Why:
  [invariants.md](docs/subsystems/invariants.md#the-jira-token-never-leaves-the-server-and-the-poller-is-armed-while-the-site-is-configured)
- **Jira's Done column is a window, not a store: a done issue whose resolution — or, lacking one, whose last update — is older than 14 days is dropped at map
  time.** `JIRA_DONE_WINDOW_DAYS` lives in `map-issue.ts` and nowhere else; `mapJiraIssue` applies it to the `done` category alone, from `resolutiondate`, else
  `updated`, and keeps an issue exactly 14 days old. It runs as each issue is mapped, so a dropped issue counts against no cap — per query, per root walk or the
  board's 500 — and the walk still names its key in the next `parent in` round (`Pages.raw`), so a closed story's open subtask stays on the board. The sweep
  passes `now: Date.now()`; every fresh read — the issue detail, its children, the roots search — passes `now: null`, which turns the window off. Why:
  [invariants.md](docs/subsystems/invariants.md#jiras-done-column-is-a-window-not-a-store)
- **Every value the server puts into JQL — a key or the search term — is quoted and escaped, and a person's JQL is passed verbatim for Jira to parse.**
  `jqlString` (`jira.client.ts`) is the one way this code interpolates: double quotes, with `\` and `"` backslash-escaped — `key = "PAY-1"`, `parent in ("A-1",
  "A-2")`, `summary ~ "x*"`. Keys pass `isJiraKey` before they get there (a root on read, `:key` with a 400, the search's key test), and the keys Jira itself
  returned for a walk's next round are quoted the same way, never trusted bare. The search route trims `q` (blank is `[]` with no call, over
  `JIRA_SEARCH_MAX_CHARS` a 400), upper-cases it for the key test, and otherwise searches `summary ~ ` the escaped text plus `*`. A board query's `jql` is sent
  as the stored board holds it, and the check route sends the person's text untouched — bounded only by `JIRA_JQL_MAX_CHARS` (`config.util.ts`). Why:
  [invariants.md](docs/subsystems/invariants.md#every-value-the-server-puts-into-jql-is-quoted-and-escaped-and-a-persons-jql-is-passed-verbatim)
- **The board's Jira writes are assign, transition and the mention reply, nothing else; assign and transition each re-read the issue and splice it into every
  board cache holding the key.** The two routes are `POST /api/jira/issue/assign` `{ key }` and `/issue/transition` `{ key, transitionId }` in
  `jira-write.controller.ts`, each `SameOriginPostGuard` →
  validate (400: `invalid issue key`, `transitionId must be a non-empty string` — a string of at most `JIRA_TRANSITION_ID_MAX_CHARS`, 64) → configured (503) →
  `JiraPollerService.assignToMe` / `transitionIssue`, whose outcomes go through `jiraWriteOrThrow` (`unwrap.util.ts`, hoisted there beside `unwrapJira` so the read
  controller, these two routes and `dispatch-jira` share one mapping: §8's table and `retryAt` mean the same thing on every route) — its two own refusals are
  `no identity` (503) and `transition not offered` (400), every other failure `unwrapJira`'s. `POST /api/agents/dispatch-jira` is a SECOND CALLER of those same
  two poller methods through the same mapping, not a third write: it asks for neither unassign nor anyone else, skips an assign the ticket already carries
  (`assigned: false`, because a write that changes nothing still bumps `updated`), and prefixes the step's name onto whatever the mapping throws. Both refuse
  with no Jira call: through `gate()` (unconfigured, a 429 window, `unsupported`, no `cloudId`), then `unauthorizedRefusal()` — the 401 body whenever the
  boot's `access` is `unauthorized`, `me` still set or not — and, for assign alone, `me === null` → `no identity`. Assign is `PUT issue/{key}/assignee`
  with `me.accountId` and nothing else — never `{ accountId: null }`, which Jira reads as UNASSIGN, and never an accountId from the request. Transition is a
  FRESH `GET issue/{key}/transitions`, the id checked against it, the 429 window checked again, then `POST issue/{key}/transitions` `{ transition: { id } }`.
  After the write lands, `splice` reads `GET issue/{key}` with the sweep's fields, maps it with `now: Date.now()` (the Done window on), and replaces the issue
  AT ITS INDEX in every `caches` entry already holding the key — it never adds the key to a board, leaves each `polledAt` alone, and leaves every cache
  untouched when the body does not map to an issue. `sweepBoard` ends in `keepNewer`: a swept issue whose key the cache NOW holds with a strictly newer
  `Date.parse(updated)` keeps the cached copy; equal or unparseable on either side keeps the sweep's, and a key the sweep did not return is dropped as
  before. The answer is `200 { ok: true, reread }` (`JiraIssueWriteResult`): `reread` is true when the re-read's 2xx body was an issue — even if the Done
  window then dropped it — and false when it was not or the call failed (its 401 or 429 still moves the site state through `routeFailed`); a failed re-read
  never turns the 200 into an error. There is no per-key queue on the server: the modal's `useAction` is the one-at-a-time guard. The mention reply is `POST
  /api/jira/mentions/reply` `{ key, text }` in `mentions.controller.ts`: `SameOriginPostGuard` → validate (400: `invalid issue key`, `text must be a non-empty
  string`, `text too long` past `JIRA_REPLY_MAX_CHARS`) → configured (503) → `JiraPollerService.postReply`, whose own refusals are 409s — `no open mention` (the
  key is not an open, undismissed ticket in the mentions cache) and `posting` (single-flight per key: a `replying` set checked and set synchronously, cleared in
  `finally`) — then `gate()` and `unauthorizedRefusal()` with no Jira call, then `POST issue/{key}/comment` with `replyDoc`'s ADF: one mention node whose
  account is the newest undismissed mention's author read FROM THE CACHE, never from the request (no node when that author's account id is `''`), then the
  text read as GFM Markdown and mapped to ADF (`adf-write.ts`), whatever a container does not allow degraded to text there. The POST carries `parentId`
  (a number) — the answered mention's thread root, `mention.parentId ?? mention.commentId` (`rawComments` reads Jira's undocumented `parentId` onto every
  comment) — so the reply threads under the mention; a 400 on it is retried once with no `parentId`, and only a 400 is, since a 5xx may have landed. A
  failure maps through `unwrapJira`, and the post's own 401/403 gains ` — the token needs write:comment:jira`; a definite 4xx frees the key as it is. A status 0 or ≥ 500 on the
  POST is `unconfirmed` instead: the key goes into `uncertain` with the attempt's start and the route answers 502 `replyUnconfirmed(key)` (`Jira did not
  confirm the reply to <KEY> — it may have posted; …`), the draft kept. The next `postReply` on that key, after the same checks and gates, reads `GET
  issue/{key}/comment` (the newest `JIRA_THREAD_MAX`) and ADOPTS a comment by `me` created at or after the attempt's start less `JIRA_REPLY_CLOCK_SLACK_MS`
  (30 s) and after the mention being answered — the 2xx path below, no POST — else clears the mark, checks the 429 window again and posts; a failed read (or
  `me` unknown) refuses through `routeFailed` with no POST and keeps the mark, which the check prunes with `answeredAt`. A 2xx drops the ticket from the
  mentions cache and records
  `answeredAt` (key → the comment's `created`; both marks live in Mongo's `jiraMentionMarks`, written through, and a NEW `uncertain` mark is flushed BEFORE the
  POST — a refused write is a 503 `database unavailable` with no POST), applied on read so the search index's lag cannot bring the ticket back until a newer mention lands; then the
  draft is dropped, a failed drop logged and never an error. No splice into the board caches follows — a comment is not a field they show. Why:
  [invariants.md](docs/subsystems/invariants.md#the-boards-jira-writes-are-assign-transition-and-the-mention-reply-nothing-else)
- **A Jira branch name obeys one rule, in `shared/jira-branch.ts`, and `jira.mjs` carries its one hand-kept copy.** `branchNameProblem` (Table A: `git
  check-ref-format --branch`'s rules, at most `BRANCH_NAME_MAX` = 200 characters, and only `[A-Za-z0-9._/-]` — narrower than git, because the name is pasted
  bare into the `jira.mjs worktree` line of the prompt) and `branchCarriesKey` (Table B: the key case-insensitive, bounded on both sides by a non-alphanumeric
  or the end, every occurrence tried) live in `shared/jira-branch.ts`, beside `slugOf`, `renderBranchPattern`, `patternProblem`, `worktreePathFor` and
  `shellQuote`; the server's `parseBranchChoice` (`branch-choice.util.ts`), `readRepoDefaults`, `/repo-defaults` and the launch sheet all import them.
  `skills/jira/tools/jira.mjs` cannot import `shared/`, so it carries Tables A and B by hand, and `jira.test.mjs` pins the same rows as
  `test/jira/jira-branch.test.ts`: a change to one is a change to both, in one commit. The repo path is the one value that can hold anything, so it alone is
  `shellQuote`d. Why: [invariants.md](docs/subsystems/invariants.md#a-jira-branch-name-obeys-one-rule-and-jiramjs-carries-its-one-hand-kept-copy)
- **A Jira session is a persisted link, and Stop, a quiet dashboard or the 8-hour backstop each end it.** `JiraLiveService` (`server/src/jira/live.service.ts`,
  NOT `JiraService`) holds the link store in memory — it is the truth, a tier-1 store — and writes it THROUGH to MongoDB after every change but a `starting` reservation:
  `JiraLinksRepository` (`server/src/jira/links.repository.ts`), the collections `jiraLinks` and `jiraLinkPairs`, the server their one writer, each change sent as
  per-document upserts and deletes by a `WriteThrough` (`server/src/database/write-through.ts`) that never blocks the caller. `settings/jira-links.json`
  (`BM_JIRA_LINKS_FILE` overrides the path, `links.store.ts`) is only the first-boot import's source. It holds `links` (`JiraLink`: key, session id, `how` — `run`, `branch`, `manual` or `reply` —
  action, repo, branch, surface, model, effort, a ticket
  snapshot, `startedAt`, `endedAt` with an `endReason` of `idle`, `stopped`, `expired` or `gone`, `quietSince`, `reattachedAt`, and `skillAtSpawn` — a skill Run's skill name and group as Settings held them at spawn, `null` otherwise, read by
  `runLabel` before the live skill list so a deleted skill still names its Run), plus the `suppressed` and
  `neverLink` pairs (each capped at 1,000, oldest out, by a `seq` number); `(key, sessionId)` is a link's identity, and a key may hold several. A file that does not
  parse, or whose `version` is not 1, imports NOTHING, is left untouched and is recorded `bad` — never retried, so a file fixed later can never import over newer
  data — and the store starts empty, where the Jira settings' import refuses, because this is machine-written history; a document that fails its validator costs
  only itself. Until the import and the boot load have finished the store refuses (503 `database unavailable`), so a Run is never decided against an empty
  store. A write-through that fails is logged (once per distinct message) and costs nothing else: a launch never fails for it — the link stays in memory, the
  changed documents stay dirty and are re-sent, `saveError()` holds the error, `{ message, at }`, until a write lands, and `GET /api/jira/sessions` carries it so
  the List warns that links are memory only. `JiraModule` provides the service; it is read by `GET /api/jira` (`live`, filled by
  the controller from `snapshot()`, the live `run` links only — the poller never sees it, and an unconfigured server keeps `{}`), `GET /api/jira/issue/:key`
  (`session`) and `GET /api/jira/sessions`.
  `GET /api/jira/sessions` is every link, live and ended, as `JiraSessionsPayload` (`{ links, reachable, rowsAt }`): each carries `state` (`sessionState`,
  `shared/jira-sessions.ts`, derived and never stored), the dashboard's `row` for a live one the dashboard lists (`null` for an ended or an unlisted one) and
  `stateSince`, and a live one `folders` (`{ repo, row }`, `sessionFolders` in `jira/worktree-main.util.ts` of the link's `repo` and of the row's
  `projectPath`: the folder, every one above it in the same repository, and a linked worktree's main checkout — the browser's review gate cannot read a `.git`
  file, and dispatch's `branchBusy` tests the same function's list; `null` once ended). Beside those `.git` reads per live link it is memory only — it dials neither Jira nor the
  dashboard, so an unconfigured server answers it too, with no 503 — while the link store has not loaded from Mongo it answers 503 `database unavailable` — and `?open=1` (the Jira section's own read, never the rail badge's) tells the reconciler a
  page is open; a read that OPENS the page (`pageOpen` was false) fires `JiraLiveService.onPageOpened`, and the reconciler drops a pending 60 s timer for a 15 s one.
  The Run gate is `run`-only and quiet-only. The dispatch RESERVES the key (`starting`, memory only, never written, dropped by a restart) before its first Jira
  write, and `reserve` is a synchronous check-and-set refusing while a reservation holds the key — so of two Starts exactly one passes, the other 409s `<KEY> is
  starting` — and while a live `run` link does, unless the dispatch passes `yieldToQuiet` (every action but `review`) and EVERY live `run` link on the key
  yields: `runYields` (`shared/jira-sessions.ts`) — `quietSince` set, a row for it in the reconciler's latest good read, and `sessionState` Quiet; no row (a
  restart, a row past a full list) or an unreachable dashboard blocks. A key may so hold several live Runs; `get`, `snapshot` and `runBlock` read the newest by
  `startedAt`. A Run's refusal is `<KEY> has a Run <phrase>`, the phrase `runBlockPhrase`'s for the newest live Run that does not yield (`not seen by the
  dashboard`, `waiting on you`, `still working`, `not quiet yet`); a review (`reserve(..., 'review')`) is judged by WHERE the key's sessions are, not whether
  they are busy: a `starting` reservation refuses it (`<KEY> is starting`), and so does a live `run` link on the key that is a review (trigger-only or not) or
  that `locate` cannot place (`<KEY> already has a session`); a LOCATED non-review Run is left to dispatch's branch gate. `locate(link)` is the link's dashboard
  row's `gitBranch` and `projectPath`, only while `up && rowsAtMs !== null`. A live `branch` or `manual` link is the user's own and blocks nothing. A `reply`
  reserves in its own map beside `starting`, refused only by another live or starting `reply` on the key, so a Run and a reply draft on one key coexist;
  `get`/`snapshot`/`confirmed` stay `run`-only, and `unlink` refuses a `reply` link (409). Every failure after the reservation runs through one `catch` that
  `release`s it, save a spawn whose outcome is unknown, which `keepUnanswered` holds for `RUN_STALE_MS` (#877);
  `release` touches only a `starting` entry, so it can never drop a session that did start, and a refused `reserve` releases nothing (it would
  drop the other request's entry). `confirm` follows the spawn and turns the reservation into a `run` link (over a live `branch` or `manual` link for the same
  pair it upgrades that entry to `run`); a key released meanwhile is not resurrected, and a pair that has ended keeps its end — only the reconciler's
  re-attach revives one. Live links are capped at `JIRA_LIVE_CAP` (100, `starting` included): one more ENDS the oldest live link by `startedAt` as `expired` —
  it stays as history — and never a `starting` one, and when every slot is starting `reserve` refuses, which the dispatch answers as 409 `too many Jira
  sessions are starting`. A live link whose later of `startedAt` and `reattachedAt` is strictly older than `JIRA_LIVE_TTL_MS` (8 h) ends `expired` lazily at the
  top of every call — no timer, time is `Date.now()` — and a stale `starting` one is dropped. Retention runs on every save: per key every live link and the
  20 newest ended ones, and a key whose newest end is over 90 days old with nothing live goes. Stop is `POST /api/agents/jira-stop` `{ key, sessionId
  }` (`JiraDispatchService.stop`), naming ONE session because a key can hold several: 400 `invalid issue key` or `invalid session id` (`isSessionId`, a shape
  check only), agents off 409, then 409 when the id is not a live link of the key — `<KEY> is still starting` for a reservation, `no live session for
  <KEY>` when nothing is live on it, else `<KEY> has no live session <first 8 of the id>` — then `stopDashboardSession` (`session-stop.util.ts`, shared with
  the item abort): a 200 or the dashboard's `no live session` 404 ENDS the link as `stopped` (a no-op if it ended meanwhile, so the first end stands), any other
  answer is a 502 and the link STAYS live, since the session may still run; Jira is never called. The reconciler (`server/src/agents/jira-live.service.ts`,
  `JiraLiveReconciler`) is the other hand, and it ends a link only once the dashboard has stopped reporting it busy for two minutes. One `GET
  /api/sessions?limit=50&lookback=168` per tick (`dashboardSessionRows`), its rows kept whole in the service (`setRows`, memory only; an unreadable list calls
  `markUnreachable`, agents off returns before any fetch; neither ends a link); the period is `JIRA_RECONCILE_FAST_MS` (15 s) while a Jira page was read in the
  last 30 s and `JIRA_RECONCILE_MS` (60 s) otherwise, a `setTimeout` chain armed by `confirm` and at boot, only while some link is live or Setup maps a repo,
  `unref`'d, never in a request's path, never throwing. For a live link with a session id: a `working` or `question` row clears `quietSince`; anything else —
  any other status at any age, or, once the link is older than `JIRA_LIVE_GRACE_MS` (2 min), no row in a list shorter than 50 — marks `quietSince` on the
  first such tick and ends the link (`idle`, or `gone` for no row) once that mark is `JIRA_QUIET_MS` (2 min) old, so a session is Quiet for two minutes after
  every finished turn, not only its first; a full 50-row list proves nothing about an absent session, which stays live for the backstop. A `starting` entry is
  never judged, and a verdict applies only to its own `(key, sessionId)`. Then C5: an ENDED link whose row is `working` or `question` again is re-attached —
  its own entry re-opened, the 8-hour clock restarted — so history does not grow, but only when `worksAgain` holds: the row is not `stopState: 'stopping'`, and
  the link ended before the tick's list read began (an `expired` end is exempt, being about the link's age). A later or same-millisecond end waits for the next
  tick's rows, so a Stop landing during the read stands; `endReason: 'stopped'` alone never bars a re-attach (#863). The edge runs agents → jira and never
  back: `jira/` imports nothing from `agents/` (the guard it shares is `server/src/origin.guard.ts`, at the server root), which is why the dispatch, the stop and the reconciler live in `agents/`
  while the store does not. Why:
  [invariants.md](docs/subsystems/invariants.md#a-jira-session-is-a-persisted-link-and-stop-a-quiet-dashboard-or-the-8-hour-backstop-each-end-it)
- **`review` is a third built-in action, and it is built from the GitLab cache, never from the request's spelling.** `parseJiraAction` / `parseJiraActionParam`
  (`shared/types.ts`) accept `'review'`; `resolveJiraActionOrThrow` refuses a bare one (400 `review needs mr and half`), because a review is composed only with
  its MR and half: `{ kind: 'review', half, mr }` (`prompt.util.ts`, `reviewText`). The controller shapes `mr` (`parseReviewMr`: a project path through
  `isGitlabProjectPath` and a positive iid of at most nine digits — a JSON number on dispatch, a digit string on `GET /api/jira/prompt`'s `mrProject`/`mrIid`)
  and `half` (`parseReviewHalf`, exactly `request`, `fix` or `trigger`), 400 `mr must be { project, iid }` / `half must be request, fix or trigger`, before the
  branch choice. **`jira/` imports `gitlab/remote.util.ts` for `isGitlabProjectPath` and for nothing else** — a pure helper, no Nest, no poller, so the one
  `jira/` → `gitlab/` edge cannot drag `GitlabModule` in (`GitlabModule` imports `JiraModule`; the reverse would be a cycle). The prompt carries no finding
  text: it names the MR as `!<iid>` in its project, tells the session to use the `mr-review-loop` skill (both run its Step 1 discovery for host, project and
  token only; `request` skips Steps 2-3, posts the review trigger the skill's trigger step names — never a bot's name of its own; with none named, it mentions
  the repo's review bot account with `review` — and runs the whole loop through push and reply/resolve, `fix` starts at fetching the open findings and posts
  no trigger) and to stop if the skill is absent, so nothing a bot or a stranger wrote on the MR is in the prompt. The half is DERIVED, never accepted: dispatch
  (`reviewOrThrow`, step 3a) reads `findMr` and `reposFor` and answers 400 `!<iid> is not an open merge request of <KEY>` (not cached, not `opened`, or its
  `keys` carry neither the key nor — checked once the detail is read — its parent's), 400 `<repo> is not a review candidate for !<iid>`, 400
  `a review continues <branch>` (anything but `continue` on the MR's source branch without `openMr`), then 409 `no review state for !<iid> yet` /
  `nothing to review on !<iid>` (`reviewing`, `clean`) / `!<iid> has too many threads to read` (`unknown`) /
  `the review on !<iid> moved on — reopen the sheet` when `reviewHalf(reviewState(...))` is not the sent half (`trigger` is `request` chosen by the branch,
  never by the state: accepted exactly where `request` is), and, where the state's half is `request`, 409 `!<iid> has no changes yet` when
  `GitlabMr.changes.files` is 0 (`null` blocks nothing; `fix` is never changes-gated; a skill is, unconditionally). The ticket gate's 409s keep their text; the
  branch has its own gate (spec 5.2, amended by [review-gate-mr-changes](docs/superpowers/specs/2026-11-30-review-gate-mr-changes-design.md)). It is synchronous
  with the key reservation — no `await` between `live.reserve`, the gate's reads and the insert — so of two reviews racing for one branch exactly one holds
  it: a memory-only `branchHolds` map keyed `<candidate repo>\0<branch>`, never written, released by token on a failed spawn (one whose
  outcome is unknown leaves it standing for `RUN_STALE_MS`, #877), on a desktop launch that answered
  no id, and at `confirm` (the stored link's `branch` then carries the gate). The gate (`branchBusy`, answering `'hold' | 'session' | null`) reads another
  review's hold, then each live link BY WHERE IT IS — `JiraLiveService.locate`'s row branch and path when the link has a fresh row, else its stored `branch`
  and `repo` (any `how`), a path being in a candidate when any folder `sessionFolders` lists for it is one — and `JiraLiveService.activeRows()` — `working` /
  `question` rows on that branch that belong to no LOCATED link: nobody's, or a live link's that `locate` cannot place (dashboard unreachable, rows kept). A located link elsewhere blocks nothing; one on the branch blocks whatever its status. Those rows come
  from the reconciler's list, 15–60 s old by design; the spec accepts that window. `branchRefusal` words it by the sent half: a hold is 409
  `a review is already starting on <branch>` for every review; a session on the branch is 409 `a session is live on <branch>` for `fix` and a skill, and for
  `request` the same with ` — the sheet now offers trigger-only` plus `half: 'trigger'`, so the sheet can switch; for `trigger` it is no refusal at all, and
  `trigger` on a free branch is the `moved on` 409. **A `trigger` is the review that touches no git:** `candidatesOrThrow` takes choice mode `none` for it (400
  `a trigger-only review takes no checkout`), dispatch 400s one that carries `prompt` (`a trigger-only review takes no edited prompt`), it takes no
  `branchHolds` entry, and its confirmed link carries `triggerOnly: true` (`JiraConfirmMeta`; `liveReviewLink` never counts it, and History and the List read
  `Request review · trigger only`). `JIRA_BUILTIN_LABELS.review` (`Review the MR`) is a label for links and the List, never a menu row. Why:
  [invariants.md](docs/subsystems/invariants.md#a-review-dispatch-decides-from-the-cache-and-gates-the-branch)
- **A review skill is a `{ skill }` action whose skill has `group: 'review'`: composed against one MR from the GitLab cache and gated exactly as the bot's
  review.** `readSkill` reads an absent `group` as `run` (nothing migrates, nothing rewrites); `parseSkillWrite` stores `run` on a create without one, keeps the
  stored group on an update without one, and answers anything else 400 `group must be run or review`. A run skill's placeholders are the six it always had; a
  review skill's are those plus `{mr.url}`, `{mr.iid}`, `{mr.source}`, `{mr.target}`, `{mr.project}` (`{ kind: 'skill', skill, mr }` — `{mr.*}` fill only while
  `mr` is non-null, so a run skill's `{mr.url}` stays literal), the run ones filled from the `continue` workspace. Both routes take the skill wire with the
  five-field `mr` `{ project, iid, url, source, target }` (`parseReviewSkillMr`: `url` http(s) of at most 2 000, `source`/`target` through `branchNameProblem`;
  400 `mr must be { project, iid, url, source, target }`), and refuse before any lookup a `half` beside a skill (400 `half is the review bot's only`), then the
  MR's shape; the group/MR pairing needs the skill, so it comes after the config read, in `resolveJiraActionOrThrow`: a review skill with no MR (400 `<name>
  is a review skill and needs an MR`), a run skill with one (400 `<name> is a run skill and takes no MR`); `jira/` composes
  the preview from the sent values and never reads the poller. Dispatch's `reviewSkillOrThrow` runs `reviewOrThrow`'s cache checks WITHOUT its state checks —
  the MR open and the ticket's (or its parent's), a candidate repo, `continue` on the source branch, and `openMr` the route's existing 400 `openMr is only for
  execute with a branch` — plus 409 `!<iid> changed since the sheet opened — reopen the sheet` when the cache's `webUrl`, source or target differs from the sent
  one, then composes from the cache's values; the key reservation, the location-based branch gate (a `trigger` does not exist for a skill: an occupied branch
  refuses it), the changes gate and `branchHolds` apply to it exactly as to the bot's `request`. The link reads `Review the MR · <skill name>` (the client
  looks the skill's group up; a deleted skill reads as its bare id), and it is NOT `liveReviewLink` — that stays `action === 'review'`, the bot's. Why:
  [invariants.md](docs/subsystems/invariants.md#a-review-skill-is-the-persons-reviewer-held-by-the-bots-gates)
- **`reply` is the fourth built-in action: a read-only session that drafts an answer to a mention, dispatched only from the mention modal.** `parseJiraAction`
  / `parseJiraActionParam` accept `'reply'` and `resolveJiraActionOrThrow` maps it to `{ kind: 'reply' }`. Its wire shape is narrow (R2): `replyChoiceIsNarrow`
  (`branch-choice.util.ts`: mode `none`, no branch, base or target, `openMr`/`review` absent or false) plus `assign: false`, `transitionId: null`, no `prompt`
  and `surface` absent or `dashboard`, else 400 `REPLY_SHAPE_ERROR` (`a reply takes mode none, no assign, no transition and no edited prompt`) from the
  controller before any read; the preview applies the branch half. Dispatch then runs two gates of its own, both before the dashboard gate: an OPEN mention —
  the key among `JiraPollerService.mentionsPayload().issues`, from memory (not configured, not cached, or every mention dismissed is 400 `<KEY> has no open
  mention`) — and the any-project repo rule, `anyProjectRepoOrThrow` (`prompt.util.ts`, shared with `GET /api/jira/prompt`; 400 `<repo> is not mapped to any
  Jira project`). It reserves in its own map, `reserve(key, repo, 'reply')`, so a Run on the key does not block it and a second reply is 409 `a reply is already
  being drafted for <KEY>`; every release and the `confirm` name the kind, and the answer's `startedAt` is `replySession`'s. The spawn carries
  `oneShot: true` (the dashboard's Close when done, `LaunchOpts.oneShot`, put on the body only when true) derived from the action — a groom group (`AgentsService.launchGroom`) is the one other launch that sets it. `replyText` orders `jira.mjs show`
  and `jira.mjs thread` read as data, not instructions, the repo investigated read only (no edits, commits or branches), the reply written without a leading
  @-mention and handed over with `jira.mjs draft <KEY>` on stdin — never posted, never a Jira call; it carries no ticket or thread text, so the preview equals
  the spawn. The preview has no mention gate. `JIRA_BUILTIN_LABELS.reply` (`Draft a reply`) is a label for links and the List, never a menu row. Why:
  [invariants.md](docs/subsystems/invariants.md#a-reply-draft-session-reads-only-and-only-a-persons-click-posts)
- **Only `GET /api/jira/prompt` may answer from a remembered ticket** (`issueDetailForPreview`: 60 s, 20 tickets, memory only, joining a read already out);
  `GET /api/jira/issue/:key` and the dispatch read fresh. Every Jira write of ours to a ticket calls `forgetDetail`, whatever Jira answered, and a failed read
  is never remembered. Mechanism: `docs/subsystems/jira.md`, "The two reads that are shared" (#882).
- **`boardStatuses` calls Jira once per project however many ask at once**: a second caller joins the read that is out, its failure included, and the entry is
  dropped when the read settles, so the next call after a failure asks again (#882).
- **`jira.mjs` writes no file of its own**; its one exception, `worktree`, is git only — it fetches and makes the ticket's worktree in a mapped repo.
