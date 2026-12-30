---
paths: ["server/src/agents/**", "shared/agent.ts", "server/src/jira/prompt.util.ts", "docker-compose.yml", "skills/backlog-orchestrate/tools/orchestrate.mjs", "server/src/orchestrator/watchdog-*.ts", "server/src/orchestrator/orchestrator.controller.ts", "client/src/components/RunControls.tsx", "client/src/hooks/useOrchestratorRuns.ts"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **A board-started run is visible before its run file exists, from server memory that is never written to disk.** `StartingRunsService` is a
  `Map<project, requestedAt>`, lost on restart on purpose, riding the payload as a separate top-level `starting` array — never a `status: 'starting'` member of
  `runs`. An entry dies on three rules: a LOCAL run for the project whose `startedAt` is at or after `requestedAt` (never "a `run.json` exists") — never a
  remote one, since bug-57: a board spawn lands only on this machine — age past `RUN_STALE_MS`, or a LOCAL run for that project already
  `running`, fresh or crashed. Marked from `AgentsController` after the awaited spawn, one whose outcome is unknown included (#877); `resume` is
  deliberately not marked; the Runs Live sheet renders `starting` with no client-side filter, and a starting row carries no controls
  and cannot be selected — there is no run file for the detail sheet to show. Why:
  [invariants.md](docs/subsystems/invariants.md#a-board-started-run-is-visible-before-its-run-file-exists)
- **Dispatch derives the action; it never accepts one.** `deriveAction` (`shared/agent.ts`) is the single implementation for the board's label and the server's
  validation; dispatch re-scans the file and 409s on disagreement. The prompt is the only client field taken outright
  (one exception: an execute's or a groom's finish clause is appended server-side from the validated `finish`/`base`/`autoMerge`/`fix`/`lowRiskAutoMerge` fields
  — plus, for an execute whose derived finish is `pr` alone, `reviewFlags` of a `review` that `parseReviewConfig` accepted, inside the backticks after
  `--auto-merge [--fix]` (`review` anywhere else, groom included, is a 400) — and an execute or groom body spelling `--finish`, `--base`, `--auto-merge`,
  `--fix`, `--low-risk-auto-merge` or a `--review-` flag (`REVIEW_FLAG`) is a 400; `defuseFinishFlags` swaps both kinds of token in an item
  title); unknown `model`/`effort` drop rather than reject; the controller rebuilds the body field by field and checks `action` with
  `isAgentAction`, never a hand-written comparison chain. `AgentAction` has three members and ONE check runs ahead of all of them: `capture` is
  derived for an out-of-scope item by SECTION, before the `status !== 'open'` check; a
  `done/` item still derives `null`; capture spawns `backlog-capture` for a **new** item citing `from: <id>`, and `moveItem` still refuses every move out of
  `out-of-scope/`. **Nothing here asks what an item's `source` is** — task-45's `source !== 'files' → null` first line was removed by task-46's dispatch lift,
  and re-adding it would hide the control for every tracker item again. `findItem` is a one-line delegate to `ItemsService.find`, so a `gh:<owner>/<repo>#<n>`
  URN resolves to exactly the `BacklogItem` the board drew its button from. **`POST /api/agents/dispatch-jira` has no file state to derive from, so its
  `action` is a PICK, not a derivation** — and still never an accepted string: `parseJiraAction` (`shared/types.ts`) takes `'execute'`, `'context'`, `'review'`,
  `'reply'` or `{ skill: <id> }` and nothing else (the controller's 400 `action must be execute, context, review, reply or { skill: <id> }`), and
  `resolveJiraActionOrThrow` then proves a skill id against the stored `skills` as read for this request (400 `unknown skill <id>`, before Jira or the
  dashboard is asked) — a closed set of the four built-ins and whatever the store holds, validated server-side.
  `review`'s compose action is built from the GitLab cache and never from the request.
  The `repo` is proved the same way, against the stored Jira mapping for the key's own project
  prefix (400 `<repo> is not mapped to <PROJECT>`) — except `reply`, whose repo may be mapped to ANY project (most mentioned tickets live in unmapped projects),
  still proved against the stored mapping — and either is then asked of the dashboard gate as the raw string `projectDispatchGate` compares; no `dirName` is derived
  from it. Why:
  [invariants.md](docs/subsystems/invariants.md#dispatch-derives-the-action-it-never-accepts-one)
- **`POST /api/agents/dispatch-pr-resolve` is derived like the others, and its trigger is composed from the PR read and the lock file, never the body.**
  `PrResolveController` rebuilds nothing from the body but `{ repo, number }` (`parseResolveBody`, 400 otherwise) behind `SameOriginPostGuard`, and
  `PrResolveService.dispatch` runs the ladder in the spec's order — registry and sync (`PullRequestsService.projectFor`), `projectDispatchGate` (502 only when
  dispatch is on and the dashboard unreachable, as `dispatch-jira`), the fresh `readOne`, then the reservation. **The reservation has no `await` between its
  check and its `set`**, so of two clicks that both cleared the read exactly one spawns; every 409 after it, and a spawn that started nothing, deletes it first.
  The one thing a file can put in the prompt is a lock's session id for `--reclaim`, and only `RECLAIMABLE_ID` passes; the live map is memory only and its
  liveness rule asks the dashboard for ONE session's row (`dashboardSessionRow`), never the capped list. The server reads the skill's lock and outcome files and
  writes neither. Why: [invariants.md](docs/subsystems/invariants.md#dispatch-derives-the-action-it-never-accepts-one)
- **Resolve parked starts one session per project from the run file and the lock; the session decides, and the server writes nothing.** `ResolveParkedService`
  (`POST /api/agents/dispatch-resolve-parked` `{ project, runId }`, `GET /api/agents/resolve-parked`) keeps `PrResolveService`'s shape: a derived ladder, no
  `await` between the reservation's check and its `set`, `homeRunLock` asked again right before it, a dead lock owner named by `--reclaim`. The reservation is
  keyed by PROJECT. A session is over when its lock is gone and the progress file carries its id. Which item counts is the tracker cache's word, except a
  `pr-open` or `closed` newer than the last sync, and a recorded pull request that is still open (`outcomeOf`). `resolve-parked.util.ts` copies
  `resolve-lib.mjs`'s rules; change both, and `test/guards/resolve-parked-twin.test.ts` proves it. Why:
  [invariants.md](docs/subsystems/invariants.md#resolving-parked-items-the-session-decides-the-server-only-starts-it-and-reads)
- **A groom group is a plan in memory, never a claim.** `GroomGroupsStore` holds the groups `POST /api/agents/dispatch-groom` started: never on disk, lost on
  restart, no label and no write to an item. The body names a project and ids, never an action or a prompt: `launchGroom` derives each item's step, runs
  `dispatch()`'s own `itemLaunchBlock` on every item, and one refusal refuses the group with all of them named (409 `refused`). `groupPrompt` composes the prompt
  from proved ids alone, under `[backlog-group]` or `[backlog-group-finish]`, which `skills/backlog-groom/SKILL.md` matches, and it is measured against
  `JIRA_PROMPT_MAX` before anything is reserved. The reservation takes every item in `itemSpawning` with no `await` between the last check and the last `set`,
  and the group is stored before those entries go. `groomQueuedReason` (`shared/agent.ts`) refuses every item launch of this server while a LIVE group has the
  item `queued`; each launch asks `GroomProgressService.refreshOpen` first, and `startingBlock` asks it again. Its other half, `groomElsewhereReason`, comes
  right after it in `plan` and `itemLaunchBlock` and reads `BacklogItem.queuedGroom`, the list a session publishes on its claim (tracker projects); it ignores an
  entry with `dispatched`, takes the machine's label from `DashboardsService.byHost`, and `startingBlock` does not ask it. States are DERIVED there from the items and the
  session's row (alive is `sessionProcessLive`: `processLive` OR a `stopState`, never the first alone), and a failed read changes nothing; `left` exists only once the group has `ended`. An `unsure` group ends `RUN_STALE_MS` after its last change
  with nothing in progress; a running one whose machine is confirmed gone from Settings turns `unsure`, and back once it is configured again. A `group` is
  one-shot; a `finish` is not, has remote control on, and drops a refused item instead of refusing. A files project takes one group at a time. Stop releases
  through `ItemsAbortService`, looks once more after the session ended, and is a 409 on an `ended` or `unsure` group. Why:
  [invariants.md](docs/subsystems/invariants.md#a-groom-group-is-a-plan-in-memory-never-a-claim)
- **`isItemId` accepts three shapes, and `#` is the one metacharacter among them.** `[a-z]+-\d+` (a files id), `#\d+` and the URN
  `gh:<owner>/<repo>#\d+` — still no whitespace, no newline, no quote, no `;`, no `$`. `#` is safe because nothing this predicate guards reaches a shell: the
  dispatch prompt is prose handed over JSON, and the ONE composition that concatenates caller text — the orchestrate prompt — **never carries a `#` because
  `resolveTrackerIds` normalises every accepted id to bare digits before composing** (task-47). That normalisation replaced task-46's "refuse a tracker project
  outright" guarantee, and it is the more fragile of the two — a closed door became one `replace` — so anything that weakens or routes around it is the thing
  to re-check first. Why:
  [invariants.md](docs/subsystems/invariants.md#isitemid-accepts-three-shapes)
- **The orchestrate and Jira spawn prompts are composed server-side.** `ORCHESTRATE_PROMPT` (`agents.service.ts`) is the literal `/backlog-orchestrate`; the request body
  has no `prompt` field, so a caller-supplied one is never read. What a caller can influence is enumerated by the composition in `orchestrate()` and nowhere
  else, in this order: `ids` first (each proven by `isItemId` and a per-project scan; 400 for a malformed list, 409 for a disagreeing one; absent means the whole
  queue, explicitly empty is a 400) — ids must stay first, because bare tokens parse as ids and a flag ahead of them swallows the first one — then the
  compile-time literals ` --merge-mode branch` or ` --merge-mode pr` (`pr` a 400 for a project whose source is not `github`) and ` --question-mode decide`,
  then ` --fix-loops <n>`, then ` --base <ref>`, then the review flags. Each is appended only off its guard and each default appends
  nothing. **They are not all the same kind of safe**: the two mode flags append compile-time literals, so no caller character reaches the prompt, while `base`
  is the one member whose caller text is appended verbatim and is therefore *proved* (`resolveBase`) rather than clamped. ` --fix-loops <n>` is
  no literal: `<n>` is a number `resolveFixLoopLimit` checked against 1 to 6 (else a 400) and the server printed itself, so no caller character is in it
  either. The review flags are the third caller-derived value, beside `base` and that number: `reviewFlags` of a `ReviewConfig` that `parseReviewConfig` validated
  (a 400 naming the member otherwise), never caller text — fixed flag names and closed-list or integer values. Do not restore any claim that every appended flag is a literal. **The Jira prompt is the same shape, widened:** unless `POST /api/agents/dispatch-jira`'s body (`JiraAgentsController`, which rebuilds it
  field by field) carries the launch sheet's EDITED `prompt` — sent only once the box was edited, shape-checked alone (a non-empty string, at most
  `JIRA_PROMPT_MAX`, else 400 `prompt must be a non-empty string` / `prompt too long` before any Jira write), and spawned as written with no composition
  run, the link, worktree choice and writes still following the other fields — the session is handed `composeJiraPrompt`'s text (`server/src/jira/prompt.util.ts`), the one function behind
  `GET /api/jira/prompt` and the dispatch's one composition, made before any Jira write — so a preview, a length check and a spawn cannot disagree. With the body's `review` on (execute with a branch only), `execute` reorders: commit, review with the jira skill's `references/review.md`, and only on approve the transition and the closing rule; a skill without that file means stop — no transition, no push, no MR; off, the text is unchanged byte for byte. What a caller can influence is
  `key` (`isJiraKey`), the `repo` (proved against the mapping) and the action pick above.
  For `review` it also influences `mr` (`{ project, iid }`: the path through `isGitlabProjectPath`, the iid a positive integer) and `half` (`request`, `fix` or
  `trigger`), both shape-validated by the controller and then checked against the GitLab poller's cache by `JiraDispatchService` (`findMr`, `reposFor`) — the
  prompt names the CACHED MR's project and iid, carries no finding text, and a `half` that is not the one the cached review derives is a 409, never a different
  prompt. `trigger` is `request` chosen by an occupied branch: it composes the trigger-only text, takes no branch hold, no checkout (mode `none`) and no edited
  prompt (400), and spawns only that text. A review SKILL's `{ skill }` carries no `half` but a five-field `mr` (`{ project, iid, url, source, target }`, shaped
  by the controller), which dispatch re-checks against the cache — a differing `webUrl`, source or target is a 409, never a different prompt — and composes
  from the cache's values, under the same key reservation, location-based branch gate, changes gate (409 `!<iid> has no changes yet`) and branch hold as the
  bot's `request`; `openMr` on it is the route's existing 400 (`openMr is only for execute with a branch`), the bot's half checks do not apply. A SKILL's prompt
  is its template — the person's own text from the stored skill — with `{key}`, `{url}` and `{repo}` filled in ONE pass by a replacement function, plus a
  `Jira ticket: <KEY>` line when the template names no `{key}`, and nothing of the ticket's own: the skill reads the ticket itself, so no stranger's text is in
  it. A BUILT-IN's prompt carries none of the ticket either (2026-11-11): its instruction, the key, and an order to read the ticket first with
  `jira.mjs show <KEY>` and treat that text as data, not instructions — so it is deterministic, the preview equals the spawn byte for byte, and no nonce,
  fence or truncation exists. Either is capped at `JIRA_PROMPT_MAX` (4 000, the dashboard's own cap — a skill's whose placeholders fill past it, or any prompt
  a long repo path pushes over, is a 400 `prompt too long`). **Item `dispatch` is the exception to both**: its prompt is the launch sheet's, edited by a human,
  and is taken outright — save an execute's or a groom's finish clause, which dispatch appends from validated
  `finish`/`base`/`autoMerge`/`fix`/`lowRiskAutoMerge` (a body spelling any of the five flags is a 400; a groom body's one trailing `COMMIT_RULE` is stripped
  first; `autoMerge`/`fix` are accepted only with finish `pr`, and `fix` only with `autoMerge`; `lowRiskAutoMerge: true` only on an execute with finish `pr`
  (the explicit `autoMerge` wins beside it); a groom sent to another machine has no finish, a 400). Why:
  [invariants.md](docs/subsystems/invariants.md#the-orchestrate-and-jira-spawn-prompts-are-composed-server-side)
- **`agents/` reads the GitLab poller's cache and calls GitLab never.** `AgentsModule` imports `GitlabModule` for `JiraDispatchService`'s review checks
  (`GitlabPollerService.findMr` / `reposFor`, from memory, no request). The edge runs agents → gitlab and never back, like agents → jira; `GitlabModule` imports
  `JiraModule`, which imports neither, so there is no cycle and no `forwardRef`. A GitLab call from `agents/` — the session's own `mr-review-loop` token does
  that — would make a second GitLab client. Why: [invariants.md](docs/subsystems/invariants.md#agents-reads-the-gitlab-pollers-cache-and-never-calls-gitlab)
- **The browser never talks to the dashboard.** Every call goes board → this API → dashboard; `BM_AGENTS_URL` is env-only; `BM_AGENTS` defaults to off — and
  **compose passes that one through as `${BM_AGENTS:-off}`, never as a literal** (bug-25, pinned by `test/guards/compose-env.test.ts`). `BM_AGENTS_URL` beside it is
  stack topology, not a policy default, so compose overrides it under a **second key** and never interpolates `BM_AGENTS_URL` itself:
  `${BM_AGENTS_DOCKER_URL:-http://host.docker.internal:4173}`. Both halves are pinned — the default string, and that no `${BM_AGENTS_URL…}` appears anywhere in
  the file. Do not collapse the two names back into one. Why: [invariants.md](docs/subsystems/invariants.md#the-browser-never-talks-to-the-dashboard)
- **A project the dashboard cannot see cannot be dispatched to.** Never derive a `dirName` from a path to route around this. The `dispatchGate` membership check
  is a raw string compare, deliberately not realpath. Why:
  [invariants.md](docs/subsystems/invariants.md#a-project-the-dashboard-cannot-see-cannot-be-dispatched-to)
- **One run per project, checked twice.** `orchestrate.mjs init` refuses outright on any `status: "running"` run file, fresh or stale (exit `4`; recover via
  `--resume`/`--abort`, never overwrite). `POST /api/agents/orchestrate` re-checks before it spawns: a _fresh_ run file (`RUN_STALE_MS`) or a `starting` entry,
  both 409 with `RUN_IN_PROGRESS_CODE` — the only two 409s on this endpoint that carry a code. A _crashed_ run is an uncoded 409 naming it (with a stop on
  file it names `/backlog-orchestrate --abort`, since Runs then draws no control), and a run file
  `init` would refuse but `runs()` skips is one naming the file (`damagedRunFile`, #1027). Keep no
  count of its 409 reasons anywhere. The starting lock includes an in-memory reservation (#719), home's keyed by project and a remote's by (machine, repo) (#1028),
  added with no `await` after the locks and deleted in a
  `finally`, because the controller marks `starting`/`remoteStarting` only once the spawn has settled; a remote launch answers its own uncoded 409. Home's half,
  which every entry of this machine shares, lives in `StartingRunsService` (`reserve`, `unreserve`, `isReserved`, never in the payload), so that `POST
  /api/trackers/sync` refuses `off` on it too, and `orchestrate()` re-reads the sync setting once it holds it (#877); a remote's is
  `AgentsService.remoteOrchestrateSpawning`. An ITEM has one as well: `dispatch()` takes `itemSpawning`, keyed (project, item), after its last awaiting check
  but the base proof, for every machine and both surfaces, and a second launch is a 409 `<id> is already starting`; a capture neither takes nor reads it. Every
  other item launch, a remote one included, reads the project's reservation too (`homeRunBlock`, asked again right before it takes `itemSpawning`): 409
  `an orchestrator run is starting for this project` (#1027). Why: [invariants.md](docs/subsystems/invariants.md#one-run-per-project-checked-twice)
- **A resume is serialized at three layers, and only the third one can refuse a resume this app never asked for** (bug-19). (1) The board's Resume control has a
  synchronous in-flight guard and its mark ends on `running` **and `fresh`**. (2) `AgentsService.resume()` takes `WatchdogEntry.resumeSpawnAt` synchronously
  before its next `await`, holds it for `RUN_STALE_MS`, clears it when the spawn started nothing, and refuses with a 409 coded `RESUME_LOCKED_CODE` — never
  `RUN_IN_PROGRESS_CODE`, which both callers swallow (#268). The control file is read once more right before the spawn goes out: a stop written since is the
  same 409 a stop gives at the top, and the clean-up after the spawn removes that one pause request and never a later one (`clearPauseRequest`'s `only`, #877).
  (3) `orchestrate.mjs` records a driver lease (`driver: { sessionId, at } | null`, identity `CLAUDE_CODE_SESSION_ID`, absent means unclaimed); refusal is exit
  `7`; `claim` refuses only a run that is `running`, fresh and led by another session; `abort` and `unpause` TAKE the lease rather than checking it — that is
  the rule, not an exception. Why: [invariants.md](docs/subsystems/invariants.md#a-resume-is-serialized-at-three-layers)
- **Every home launch names the picked account, and a resume names its run's own.** `launchInProject`, `orchestrate` and `stop` send `account` from
  `Machine.accountId` (no key when nothing is picked). `resumeAccount` takes the driver session's `accountUuid`, then the pick when the driver is placed
  nowhere, and throws when its row cannot be read. A dashboard 409 whose sentence is in `ACCOUNT_REFUSALS` is relayed as `<name>: <sentence>` and never retried
  without the account. An unavailable store is a 503, save for `stop`, whose abort session then goes out with no `account`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-resumed-run-keeps-its-account-and-a-refused-account-is-never-swapped-for-another)
- **A spawn whose outcome is unknown keeps the reservation its launch took; only one that started nothing drops it.** `launch()` (`agents.service.ts`) is the
  one place that decides: a non-2xx answer, or a connection never made (`neverConnected`, a closed set of `cause.code`s that leaves `ETIMEDOUT` out), started
  nothing and throws a plain `HttpException`; a timeout, a dropped connection, a 2xx with no session id and a desktop answer to a headless launch throw
  `SpawnOutcomeUnknown` (`spawn-outcome.util.ts`), still a 502, whose sentence ends in `SPAWN_UNKNOWN_SUFFIX`. Every launch reads it through
  `spawnOutcomeUnknown`, never by its text: an item dispatch keeps `itemSpawning` (home; let go early by `launchLanded`: the item's derived action changed, or a
  claim above the floor made since the launch) or marks `remoteStarting` (a remote), an orchestrate is marked
  `starting`/`remoteStarting` by the controller before the error goes on, a resume keeps `resumeSpawnAt`, a Jira launch keeps its key and branch hold
  (`keepUnanswered`, `until`), a groom group keeps its items as an `unsure` group, and a pull request resolve and a parked-items resolve their entry — each for `RUN_STALE_MS` at most.
  `test/agents/spawn-outcome.test.ts` runs one table of failures through every launch; a new one joins it. Why:
  [invariants.md](docs/subsystems/invariants.md#a-spawn-whose-outcome-is-unknown-keeps-its-reservation)
- **The sweeper's prune keeps `paused` runs, because an entry is no longer only its bookkeeping.** `resumeSpawnAt` lives for `RUN_STALE_MS`, not "while the
  sweeper is interested"; the keep set is built in `sweep()`, not decided inside `prune()`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-resume-is-serialized-at-three-layers)
- **The watchdog spawns; it never writes the run file.** `runs()` stays the one reader; `WatchdogService` only ever calls `AgentsService.resume()`. Attempts,
  phase and the event log live in `WatchdogStateService`, in memory, lost on restart on purpose. The watchdog's four knobs are the `watchdog` document of the `settings`
  collection (`WatchdogConfigRepository`, `watchdog-config.repository.ts`), the server's one write here, behind a compare-and-set; `settings/watchdog.json`
  (`watchdog-config.util.ts`) is only the first-boot import's source. While the database is unavailable a sweep spawns NOTHING (it logs once per outage, keeps its timer) — unreadable settings never read as "enabled, defaults". Why:
  [invariants.md](docs/subsystems/invariants.md#the-watchdog-spawns-it-never-writes-the-run-file)
- **The watchdog is armed only while some `run.json` says `running`.** No standing interval — a `setTimeout` chain that disarms the tick it finds none. It arms
  on the board's own runs reads, a boot-time scan, a successful `orchestrate`/`resume` spawn (wired in `AgentsController`, never `AgentsService`) and every
  `POST /api/agents/watchdog/config` save, which calls `arm()` and then an unawaited `tick()`; a save during a sweep queues one more, and a sweep re-reads the
  switch and the cap right before a spawn (#1027). A run started by typing the trigger with the board never opened
  is never watched. Why: [invariants.md](docs/subsystems/invariants.md#armed-idle-off)
- **Any spawn attempt starts the grace clock; a success counts against the attempt cap and a refusal against the refusal ceiling, which is the same number.**
  `exhausted` is decided before grace. A board resume is a spawn attempt too (`WatchdogService.noteBoardResume`, called from the controller BEFORE `arm()`):
  grace yes, cap no. Two counters on `WatchdogEntry`, both measured against `config.maxAttempts` and neither stored as a verdict — `attempts` (sessions
  STARTED, moved only by a spawn that returned a session id) and bug-35's `consecutiveFailures` (spawns REFUSED since the last one that started a session,
  an unknown outcome counted as one, #877).
  The resume lock's `RESUME_LOCKED_CODE` refusal moves neither and logs nothing — "not yet", since grace is shorter than the lock (#268) — and so does
  `RUN_IN_PROGRESS_CODE`, a run that came back between the sweep's read and its spawn (#878).
  `watchdogExhausted` and `watchdogFailing` (`shared/agent.ts`) are the two derivations, both read by `visit()` and by `annotate()`, which publishes
  `attempts`/`exhausted` and `failures`/`failing` from ONE config read. `failing` is a third REQUIRED input to `watchdogStoodDown`, so the stand-down ladder
  has three rungs — `off`, then `exhausted`, then `stalled`, a ninth `WatchdogEventKind` logged once per condition behind `stalledLogged` and never a reuse of
  `exhausted` (whose line would read "exhausted after 0 attempts"). `consecutiveFailures` is zeroed by anything proving the refusals are over: a spawn that
  started a session, the run heartbeating again (on the `fresh` branch itself, NOT inside the `recovered` guard, which needs a spawn that started a
  session), and `noteBoardResume`. The `fresh` branch ends the whole crash (#878): `lastError`, `heldLogged` and `heldResumePending` go too, and `recovered` is
  logged once per spawn that worked, behind `awaitingRecovery`. `disabledLogged` clears in `sweep()`, not `visit()`, for every
  kept entry (fresh and paused runs too) when spawning reads enabled; `stoppedLogged` never does.
  Raising "Give up after" revives a stalled run exactly as it revives an exhausted one. A usage-limit hold (#628) is the rung after the
  stand-down ladder and before grace: `sweep()` builds one `SweepHolds`, only when a run is running and `spawningEnabled`, which reads
  `UsageHoldService.current()` once per Claude ACCOUNT and stores each meter half in `WatchdogStateService.setMeterHold` for the runs route (fresh for
  `USAGE_FRESH_MS`; the route reads no meter). `visit()` judges a run by the account its driver session is on (`readDriverAccount`, handed on to `resume()`); a
  driver placed nowhere is judged by the pick, else the dashboard's default, and one that cannot be read by every account's hold; the meter itself is home's,
  read only
  behind `BM_AGENTS` and an enabled, reachable health answer. While held, `visit()` spawns nothing, sets `heldResumePending`
  (cleared by a spawn, a board resume or a fresh run), and logs `held` — a tenth
  `WatchdogEventKind` — once per outage behind `heldLogged`; the first successful spawn after it moves no `attempts` and logs `resumed after the usage limit —
  not counted → session <id>`. Why:
  [invariants.md](docs/subsystems/invariants.md#grace-any-attempt-starts-the-clock-only-a-success-counts)
- **The dashboards setting is one `settings` document, written only by the server, and a file that cannot be imported is never replaced.** The document `dashboards`
  of the `settings` collection (`DashboardsRepository`, `server/src/agents/dashboards/dashboards.repository.ts`) holds the raw object `{ home?: { label?,
  account?, accountId?, models?, efforts? }, dashboards: [{
  name, url, bmUrl, host, account?, accountId?, models?, efforts?, enabled? }], order?, strategy?, threshold? }`; `~/.backlog-manager/settings/dashboards.json` (`$BM_DASHBOARDS_FILE`)
  is only the first-boot import's source, renamed `.migrated-<ISO>` once imported, and one that does not parse or is not a JSON object is REFUSED (retried at every boot, writes 503
  `<file> cannot be imported: <reason> — fix the file and restart; nothing was written`). `DashboardsRepository.update` is the only write, behind `POST
  /api/dashboards/entries`, `/entries/delete`, `/entries/enabled`, `/home` and `/settings`, each a read-modify-write of its own field family and each behind `SameOriginPostGuard`;
  it is a compare-and-set on the document's `rev`, so two families saved at once both land (a lost race re-applies once, a second loss is a 409 `settings changed
  while saving — try again; nothing was written`). A machine id is `home` or an entry's `name`, local or remote (`^[A-Za-z][A-Za-z0-9_]{0,23}$`, unique case-insensitively, never
  `home` — `dashboardNameProblem`, `dashboardUrlProblem` for both URLs and `dashboardHostProblem` for the machine name — at most `DASHBOARD_MAX_REMOTES` = 8, all `shared/types.ts`, which the Settings sheet reads too). Reading has three outcomes: `stored`, `default` (no document — home only, no remote, no picker anywhere, and `GET
  /api/dashboards/offers` fetches no usage; with a document, a files project is offered Home and every local entry, with usage read once there are two) and `unavailable` (Mongo unreachable, or the import not settled or refused): `read` maps an unavailable store to `unavailable` rather than throwing, because Stop and
  release read it as home alone and carry on — every remote is then ignored, never invented — while every dispatch and every POST turns it into 503 `database
  unavailable` BEFORE any write or outbound call. A stored document drops an invalid entry, a case-insensitive duplicate (the first wins) and anything past the
  eighth, never an error — in the VIEW only: every POST edits the raw object (`DashboardsRead.raw`, located by `keptRows`) and keeps every row and key it did
  not change (#349) — save a delete, which removes every raw row of that name in any case, valid or not (#420), and an update or a rename, which replaces the kept
  row in place and drops every other raw row of the name it replaces — the old name on a rename — in any case, valid or not (#588). Tokens are env-only — `BM_AGENTS_TOKEN_<NAME uppercased>` for a remote, `BM_AGENTS_TOKEN` for home — and appear
  in no file, view or error: `DashboardsView` carries `tokenSet` and `tokenVar` (the variable's name), and `MachineOffer` is built field by field so a machine's
  config is never spread into it. `home.accountId` is the Claude account home's launches run on (`isAccountId`, `^[A-Za-z0-9-]{1,64}$`,
  `server/src/settings/home-account.util.ts`), and `account` is then its name. `setHome` proves the id against `HomeAccountsService` (`fetchAccountList`, the
  dashboard's `GET /api/accounts`) BEFORE the compare-and-set, whose mutate must stay pure: 400 `unknown account` or `<name> has no login on this machine`, 502
  `cannot check the account: the dashboard did not answer`; a body with both keys is a 400, and either key alone replaces the other. **An entry whose `url` is
  Home's own is LOCAL** (`isThisMachine`, `shared/local-dashboard.ts`: origins compared, `localhost`/`127.0.0.1`/`[::1]`/`host.docker.internal` one host,
  judged on every read against `readAgentsConfig().url`, never stored; the view marks each entry `local`). A local entry is a `Machine` with `home: true`, its
  own id, label, `accountId`, models and efforts, and Home's url, token and cfg — no `host`, no `bmUrl`; `BM_AGENTS_TOKEN_<NAME>` is never read for it. Its
  launches take Home's path with its own `account`, its dispatch record stores `home`, its offers are judged like Home's, and `DashboardsService.machine(id)`
  finds it by id. `POST /entries` takes `accountId` on a local entry by `POST /home`'s rules (proved against the list, stored with its name; absent keeps the
  stored pick and drops a stored text `account`; `null` clears), locality judged on the request's `url`; 400 `a dashboard on this machine picks its account; it
  takes no account text` for a non-null `account` on a local entry, 400 `accountId is only for an entry on this machine's dashboard` for a non-null `accountId`
  on any other. The reader keeps every row whatever its `accountId` (a malformed one is dropped as a key); a non-local row's stored `accountId` is ignored, not
  dropped, and hides its text `account` while it is stored. A remote's `Machine.accountId` is always `null`.
  **An entry stored `enabled: false` is OFF, and only that literal is**: absent is on, any other value is dropped as a key and the row kept. `POST
  /entries/enabled` (`{ name, enabled }`) is the key's one writer — `true` removes it, writing the state it has is a 200, no outbound call; 400 `bad body`,
  `name must be a string` or `enabled must be true or false`, 404 `no dashboard named "<name>"` — and `POST /entries` ignores a sent `enabled` and keeps the
  stored one through an edit and a rename. The view carries `enabled` on every entry; `Machine.off` carries it on the server, `false` for home, and is never
  `cfg.enabled`, which is `BM_AGENTS`. `machines()`, `machine(id)` and `byHost()` still return an off machine; the readers skip it: the offers filter it out
  before judging anything (home alone left is the home-only answer, no usage read), `MachinesService` leaves it out of the answer, and `resolveMachine` answers a
  dispatch or orchestrate 409 `<label> is turned off in Settings › Dashboards` before any outbound call. Stop and release reach it as before. A local entry has
  the key too.
  **A request without `machine`, or with `machine: "home"`, is a home launch, and with nothing picked its spawn body is
  byte for byte what it was before accounts.** A remote launch (`dispatch`
  and `orchestrate` alike; `DashboardsService.machines()` resolves the id, an id it does not know is a `400`) is accepted for a GitHub tracker project only,
  holds finish and merge mode to `pr` (absent is `pr`; any other value is a `400` — `finish must be pr on <label>`, `merge mode must be pr on <label>` — never
  overridden), takes `model`/`effort` only from that machine's `models`/`efforts` (outside the list is a `400`; no model sent means `DEFAULT_MODEL` if listed,
  else the first listed), re-judges the offer at launch time rather than trusting the picker's answer — `OffersService.judge`,
  which asks that one machine and never for its usage (#877) — and spawns at the path it read from that machine's own board. The `409`s a remote launch or
  stop answers: `<id> is already starting`, `<id> is already starting on <label>`, `<project> is already starting on <label>`, `a run of
  <repo> is live on <label>`, `<id> was dispatched to <machine>, which is no longer configured`, and `<label> is not offered for <project>: <reason>`. What a
  remote launch blocks, and the memory-only map that marks it in flight, are `orchestrator.md`'s `remoteStarting` rule. Stop and release route by a ladder: a
  dispatch record names its machine; no record plus a claim `host` equal to a configured remote's `host` stops there, then releases — on a
  `no live session` only once that remote reports the holder as neither `working` nor `question` (#862); otherwise today's path.
  Several dashboards may carry one `host` (`byHost` answers every remote of it, and Home joins them when it is this server's own `BM_MACHINE_NAME`): each is
  asked to stop it, one `true` releases, and if none did, each must report it neither `working` nor `question` — one that does not know it, or cannot be
  reached, keeps the claim (#877).
  Every NEW outbound read of a remote (offers, usage, board, status), and of home's account list, is held to 5 s (`OFFERS_TIMEOUT_MS`, `USAGE_TIMEOUT_MS`,
  `BOARD_TIMEOUT_MS`, `ACCOUNTS_TIMEOUT_MS`); home keeps
  its 4 s health and 15 s management budgets, and spawn and stop keep 10 s. `GET /api/dashboards/machines` (`MachinesService`, read-only, unguarded, always a
  200) is the Settings › Dashboards page's read, beside the five POSTs and the offers: `{ machines: MachineStatus[] }`, home first and then the other entries that are on —
  local ones among them, with Home's health and their own account's usage — in
  stored order (an unavailable database is home alone). Per machine it makes `/api/health` and nothing else (never `/api/configs`; home's 4 s budget, a remote's 5 s),
  then usage only when that answer says `enabled && reachable` — so `BM_AGENTS` off makes no outbound call at all, home included. Unlike the offers, it reads
  home's usage under a `default` source (no document, home alone), because the page draws home's meters either way. A `MachineStatus` is built field by field: no
  URL and no token reach the body. `GET /api/dashboards/usage` is the same kind of read for `tick.mjs`'s usage cap: home's five-hour window,
  `{ usage: { fiveHour: { pct, resetsAt }, fetchedAt } | null }`, unguarded and always a 200, `null` for every reading it will not vouch for (BM_AGENTS off,
  unreachable, stale, a `resetsAt` at or before now). `?account=<id>` asks about that account and its absence about the dashboard's default, never the pick; a
  malformed or unlisted id is `null`, and a dashboard with no account list answers with its default. `UsageService` keys its cache by dashboard AND account.
  `GET /api/dashboards/accounts` (always a 200, `accounts: null` when there is no list) feeds the Home sheet and is rebuilt field by field: no e-mail, folder or
  URL reaches the body. `agents/dashboards/` is part of the `agents/` outbound module, not a fifth one.
  Why: [invariants.md](docs/subsystems/invariants.md#the-dashboards-setting-has-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced)
