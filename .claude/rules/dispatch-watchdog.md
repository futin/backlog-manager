---
paths: ["server/src/agents/**", "shared/agent.ts", "server/src/jira/prompt.util.ts", "docker-compose.yml", "skills/backlog-orchestrate/tools/orchestrate.mjs", "server/src/orchestrator/watchdog-*.ts", "server/src/orchestrator/orchestrator.controller.ts", "client/src/components/RunControls.tsx", "client/src/hooks/useOrchestratorRuns.ts"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **A board-started run is visible before its run file exists, from server memory that is never written to disk.** Hold the marks in memory, never call `init`
  from the server, and send them as `starting`, never inside `runs`. An item's launch treats a mark as a run file (`runClaimBlock`; `runHoldsItem` does not).
  `AgentsController` marks after the awaited spawn, an unknown outcome included; `resume` marks nothing. The only run that retires a mark is a LOCAL one, never
  a remote one (bug-57; `starting-runs.service.ts`). Draw marks with no client-side filter, controls or selection. Why:
  [invariants.md](docs/subsystems/invariants.md#a-board-started-run-is-visible-before-its-run-file-exists)
- **Dispatch derives the action; it never accepts one.** Never take an action from the request: `deriveAction` (`shared/agent.ts`) serves board and server, and
  dispatch 409s on disagreement. Never compare `action` by hand (`isAgentAction`) or derive from `source`. Only the prompt is taken outright, except the finish
  clause the server appends. Unknown `model`/`effort` drop, never reject. Add a new body field in `AgentsController` too. A Jira dispatch takes a pick and a
  repo mapped to the key's project, except `reply`, whose repo may be mapped to any. Why:
  [invariants.md](docs/subsystems/invariants.md#dispatch-derives-the-action-it-never-accepts-one)
- **`POST /api/agents/dispatch-pr-resolve` is derived like the others, and its trigger is composed from the PR read and the lock file, never the body.** Body:
  only `{ repo, number }` (`parseResolveBody`, `SameOriginPostGuard`). From a file the prompt takes only a lock's session id passing `RECLAIMABLE_ID`. No
  `await` between the reservation's check and `set`; liveness reads one session's row, never the capped list (`pr-resolve.service.ts`). Write neither of the
  skill's files.
- **Resolve parked starts one session per project from the run file and the lock; the session decides, and the server writes nothing.** Reserve by project with
  no `await` between check and `set`; a session is over when its lock is gone and the progress file carries its id. The tracker cache says which item counts,
  except a `pr-open` or `closed` newer than the sync, and an open recorded pull request (`outcomeOf`). `resolve-parked.util.ts` copies `resolve-lib.mjs`: change
  both.
- **A groom group is a plan in memory, never a claim.** Never write it to disk, a label or an item. The body names a project and ids, never an action or a
  prompt. One refused item refuses the group, except in a finish, which drops it. Of this server's groups only a LIVE one blocks a launch; a claim elsewhere
  also blocks (`groomElsewhereReason`). A files project takes one at a time. Liveness is `sessionProcessLive`; a failed read changes nothing.
- **`isItemId` accepts three shapes, and `#` is the one metacharacter among them.** Never widen it to whitespace, a newline, a quote, `;` or `$`. `#` is safe
  only while the orchestrate prompt carries bare digits (`resolveTrackerIds`): re-check that first when changing either (`shared/agent.ts`).
- **The orchestrate and Jira spawn prompts are composed server-side.** Never read a prompt from the orchestrate body. Append only what `orchestrate()` proves or
  prints itself, ids first, each default nothing (`agents.service.ts`). A Jira prompt is `composeJiraPrompt`'s, with no ticket text, unless the sheet sends an
  edited one, which a `trigger` refuses (`server/src/jira/prompt.util.ts`). A finish clause is `finishClause`'s, never the textarea's.
- **`agents/` reads the GitLab poller's cache and calls GitLab never.** Never call GitLab from `agents/`: read `GitlabPollerService.findMr` / `reposFor`
  (`gitlab.module.ts`). The import runs agents → gitlab, never back.
- **The browser never talks to the dashboard.** Every call goes board → this API → dashboard. `BM_AGENTS_URL` is env-only. `BM_AGENTS` is off unless set, and
  compose passes it as `${BM_AGENTS:-off}`, never a literal (bug-25). Compose overrides the URL under `BM_AGENTS_DOCKER_URL` and never interpolates
  `BM_AGENTS_URL` (`test/guards/compose-env.test.ts`).
- **A project the dashboard cannot see cannot be dispatched to.** Never derive a `dirName` from a path to route around this, and keep the membership check a raw
  string compare, not realpath (`projectDispatchGate`, `shared/agent.ts`).
- **One run per project, checked twice.** `orchestrate.mjs init` refuses any `running` run file (exit `4`; recover with `--resume`/`--abort`, never overwrite).
  `AgentsService.orchestrate()` checks before it spawns, and adds its reservation with no `await` after the locks, released in a `finally` (#719); home's lives
  in `StartingRunsService`, so the sync switch and every item launch but a capture read it too. An item reserves in `itemSpawning`, which a capture neither
  takes nor reads. Never list or count the 409s that carry a code (`RUN_IN_PROGRESS_CODE`, `shared/types.ts`). Why:
  [invariants.md](docs/subsystems/invariants.md#one-run-per-project-checked-twice)
- **A resume is serialized at three layers, and only the third one can refuse a resume this app never asked for** (bug-19). (1) The board's Resume control has a
  synchronous in-flight guard and its mark ends on `running` **and `fresh`**. (2) `AgentsService.resume()` takes `WatchdogEntry.resumeSpawnAt` synchronously
  before its next `await`, holds it for `RUN_STALE_MS`, clears it when the spawn started nothing, and refuses with a 409 coded `RESUME_LOCKED_CODE` — never
  `RUN_IN_PROGRESS_CODE`, which both callers swallow (#268). The control file is read once more right before the spawn goes out: a stop written since is the
  same 409 a stop gives at the top, and the clean-up after the spawn removes that one pause request and never a later one (`clearPauseRequest`'s `only`, #877).
  (3) `orchestrate.mjs` records a driver lease (`driver: { sessionId, at } | null`, identity `CLAUDE_CODE_SESSION_ID`, absent means unclaimed); refusal is exit
  `7`; `claim` refuses only a run that is `running`, fresh and led by another session; `abort` and `unpause` TAKE the lease rather than checking it — that is
  the rule, not an exception. Why: [invariants.md](docs/subsystems/invariants.md#a-resume-is-serialized-at-three-layers)
- **Every home launch names the picked account, and a resume names its run's own.** `launchInProject`, `orchestrate` and `stop` send `Machine.accountId`; a
  resume sends its driver's, or the pick when the driver is placed nowhere (`resumeAccount`). Never retry a refused account without it. An unavailable store is
  a 503, save for `stop`, which then sends no `account` (`agents.service.ts`).
- **A spawn whose outcome is unknown keeps the reservation its launch took; only one that started nothing drops it.** After a failed spawn, drop a reservation
  only when nothing started; an item's also goes once the launch shows (`launchLanded`). `launch()` alone decides (`spawn-outcome.util.ts`); read
  `spawnOutcomeUnknown`, never the text, and hold at most `RUN_STALE_MS`. A new launch path joins `test/agents/spawn-outcome.test.ts`.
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
