---
paths: ["server/src/agents/**", "shared/agent.ts", "server/src/jira/prompt.util.ts", "docker-compose.yml", "skills/backlog-orchestrate/tools/orchestrate.mjs", "server/src/orchestrator/watchdog-*.ts", "server/src/orchestrator/orchestrator.controller.ts", "client/src/components/RunControls.tsx", "client/src/hooks/useOrchestratorRuns.ts"]
---

# Rules scoped to these paths: what to do and the file that enforces it — the reason is at that code, or in docs/subsystems/invariants.md for a linked rule

- **A board-started run is visible before its run file exists, from server memory that is never written to disk.** Hold the marks in memory, never call `init`
  from the server, and send them as `starting`, never inside `runs`. A mark refuses every item of the project a launch, a run file only the items it has claimed
  (`runClaimBlock`; `runHoldsItem` takes no mark). `AgentsController` marks after the awaited spawn, an unknown outcome included; `resume` marks nothing. The
  only run that retires a mark is a LOCAL one, never a remote one (bug-57; `starting-runs.service.ts`). Draw marks with no client-side filter, controls or
  selection. Why: [invariants.md](docs/subsystems/invariants.md#a-board-started-run-is-visible-before-its-run-file-exists)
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
  prompt. One refused item refuses the group, except in a finish, which drops it. Of this server's groups only a LIVE one blocks a launch; a list on another
  session's claim also blocks (`groomElsewhereReason`). A files project takes one at a time.
- **A `running` groom group ends by its session's row, an `unsure` one by age with nothing in progress.** Read the row with `sessionProcessLive` and judge the
  age with `groomLive`; a failed read changes nothing. Stop is a 409 on an `ended` or `unsure` group (`groom-groups.service.ts`).
- **`isItemId` accepts three shapes, and `#` is the one metacharacter among them.** Never widen it to whitespace, a newline, a quote, `;` or `$`. `#` is safe
  only while the orchestrate prompt carries bare digits (`resolveTrackerIds`): re-check that first when changing either (`shared/agent.ts`).
- **The orchestrate and Jira spawn prompts are composed server-side.** Never read a prompt from the orchestrate body. Append only what `orchestrate()` proves or
  prints itself, ids first, each default nothing (`agents.service.ts`). A Jira prompt is `composeJiraPrompt`'s, with no ticket text, unless the sheet sends an
  edited one, which a `trigger` and a `reply` refuse (`server/src/jira/prompt.util.ts`). An item execute's or groom's finish clause is `finishClause`'s, never
  the textarea's.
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
  takes nor reads. Never list which 409s carry a code, and never count the route's 409 reasons (`RUN_IN_PROGRESS_CODE`, `shared/types.ts`). Why:
  [invariants.md](docs/subsystems/invariants.md#one-run-per-project-checked-twice)
- **A resume is serialized at three layers, and only the third one can refuse a resume this app never asked for** (bug-19). The board's mark ends on `running`
  **and `fresh`**. `AgentsService.resume()` takes `resumeSpawnAt` before its next `await`, holds it `RUN_STALE_MS`, clears it only when nothing started, and
  refuses with `RESUME_LOCKED_CODE`, never `RUN_IN_PROGRESS_CODE` (#268). It re-reads the control file before the spawn; a newer stop refuses, and clean-up
  removes only the pause request it saw (#877).
- **The driver lease refuses with exit `7`, and `abort` and `unpause` TAKE it rather than check it.** `orchestrate.mjs` writes
  `driver: { sessionId, at } | null` from `CLAUDE_CODE_SESSION_ID`; absent means unclaimed. `claim` refuses only a run that is `running`, fresh and led by
  another session.
- **Every home launch names the picked account, and a resume names its run's own.** `launchInProject`, `orchestrate` and `stop` send `Machine.accountId`; a
  resume sends its driver's, or the pick when the driver is placed nowhere; an unreadable driver row refuses (`resumeAccount`). Never retry a refused account
  without it. A launch that needs the pick is a 503 when the store is unavailable, save for `stop`, which then sends no `account` (`agents.service.ts`).
- **A spawn whose outcome is unknown keeps the reservation its launch took; only one that started nothing drops it.** After a failed spawn, drop one only when
  nothing started or another record holds the work (orchestrate's `starting`/`remoteStarting` mark, a groom's `unsure` group); an item's also goes once the
  launch shows (`launchLanded`). Hold at most `RUN_STALE_MS`, an `unsure` group longer while an item is in progress (`groomLive`).
- **Read an unknown spawn outcome by `spawnOutcomeUnknown`, never by its text.** `launch()` and `headless()` decide it (`spawn-outcome.util.ts`). A new launch
  path joins `test/agents/spawn-outcome.test.ts`.
- **The sweeper's prune keeps `paused` runs, because an entry is no longer only its bookkeeping.** `resumeSpawnAt` lives for `RUN_STALE_MS`, not "while the
  sweeper is interested"; build the keep set in `sweep()`, never inside `prune()` (`watchdog.service.ts`, `test/watchdog/watchdog-sweep.test.ts`).
- **The watchdog spawns; it never writes the run file.** `runs()` stays the one reader, and `WatchdogService` only ever calls `AgentsService.resume()`.
  Attempts, phase and the event log stay in `WatchdogStateService`'s memory, lost on restart. Its knobs are the `watchdog` settings document
  (`watchdog-config.repository.ts`). While the database is unavailable a sweep spawns NOTHING: unreadable settings never read as "enabled, defaults". Why:
  [invariants.md](docs/subsystems/invariants.md#the-watchdog-spawns-it-never-writes-the-run-file)
- **The watchdog is armed only while some `run.json` says `running`.** A `setTimeout` chain, never a standing interval. It arms on runs reads, the boot scan, a
  successful `orchestrate`/`resume` spawn (in `AgentsController`, never `AgentsService`) and every config save, which queues one more sweep if one is running; a
  sweep re-reads the switch and the cap before a spawn (#1027). A run typed into a terminal with the board never opened is never watched.
  (`watchdog.service.ts`)
- **Any spawn attempt starts the grace clock; a success counts against the attempt cap and a refusal against the refusal ceiling, which is the same number.**
  `exhausted` is decided before grace. A board resume gets grace, never the cap (`noteBoardResume`, BEFORE `arm()`). Only a returned session id moves
  `attempts`; a refusal or unknown outcome moves `consecutiveFailures` (#877), save `RESUME_LOCKED_CODE` and `RUN_IN_PROGRESS_CODE`, which move and log
  nothing.
- **`exhausted` and `failing` are derived from one config read, never stored, and `failing` is a required input of `watchdogStoodDown`.** Keep the rungs `off`,
  `exhausted`, `stalled` apart. The `fresh` branch ends the whole crash (#878): decide any new `WatchdogEntry` flag there and in the sweep test.
  `disabledLogged` clears in `sweep()` alone, and `stoppedLogged` never does.
- **A usage-limit hold is judged after the stand-down ladder and before grace, and the first successful spawn after it moves no `attempts`** (#628). Judge a run by
  its driver's account; a driver placed nowhere by the pick, else the default; an unreadable one by every account's hold. The meter is home's, behind
  `BM_AGENTS` and a reachable health answer (`watchdog.service.ts`).
- **The dashboards setting is one `settings` document, written only by the server, and a file that cannot be imported is never replaced.**
  `DashboardsRepository.update` is the only write, behind five `SameOriginPostGuard` POSTs; keep its mutate pure, so outbound checks run before it. A POST edits
  the raw object and keeps every row and key it did not change, save a delete, an update or a rename, which drop the other raw rows of the name they remove
  (#349, #420, #588). `/entries/enabled` is the off switch's one writer. An unavailable store is a 503 before any write or outbound call, save for a caller
  passing `homeAloneWhileDown`: it reads home alone, so a remote is ignored, never invented. No token reaches a view or error: build machine answers field by
  field. A remote launch takes a GitHub tracker project and `pr` only, and is re-judged at launch. A local entry is this machine, never a remote. Offers, health
  and launches skip an off entry; Stop and release still reach it. Hold a new read of a remote, or of home's account list, to 5 s. Why:
  [invariants.md](docs/subsystems/invariants.md#the-dashboards-setting-has-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced)
