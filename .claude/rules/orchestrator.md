---
paths: ["skills/backlog-orchestrate/**", "server/src/orchestrator/**", "shared/agent.ts", "skills/backlog-retro/tools/lib/paths.mjs", "skills/backlog-retro/tools/lib/reviews.mjs", "server/src/agents/agents.*.ts", "server/src/agents/orchestrate-args.service.ts", "server/src/tracker/map-issue.ts", "client/src/lib/remote-starting.ts", "client/src/components/RunControls.tsx", "server/src/agents/watchdog.service.ts"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **The orchestrator's run file has exactly one writer, one reader — the same relationship the registry has.**
  `skills/backlog-orchestrate/tools/orchestrate.mjs` is the writer, `server/src/orchestrator/` is the reader, and `run.json` lives outside the repo entirely,
  under `$BM_ORCH_HOME` or `~/.backlog-manager/orchestrator/`. The server re-derives that path with its own copy of the same function and never writes it.
  `run.json` is read fresh on every request and never cached. An archived `runs/*.json` is parsed once per `(mtimeMs, size)` by `archive()`, with a `stat` per
  request (`archiveMemo`, #761), and `GET /api/orchestrator/archive/run` reads its one file fresh. Only DIRECTORIES under `orchHome()` are project dirs
  (`projectDirNames`), since the `usage-hold*.json` files live there too. A command that can run beside another one of the same run writes through `mutateRun`
  (`run.json.lock` across a fresh read and the write, no subprocess or network call under it): `watch`, `verify`, `abort`, `finish`, `stage`, `attention`,
  `assume`, `heartbeat`, `reopen-merged` and `keepalive`. `keepalive <id>`, started detached by SKILL.md §7 beside `stage <id> reviewing`, stamps `updatedAt` every 60 s for a
  driver whose process it finds in Claude Code's session registry (`sessionProcessEvidence`, a twin of `backlog.mjs`'s `holdingSessionEvidence` pinned by
  `test/guards/session-registry-twin.test.ts`); no such process at the start is exit `1`, and it ends itself, exit `0`, on the first of: that process gone, the
  run not `running`, a stop, the item not `reviewing`, an hour. Why:
  [invariants.md](docs/subsystems/invariants.md#the-orchestrators-run-file-has-exactly-one-writer-one-reader--the-same-relationship-the-registry-has)
- **Remote runs ride beside `runs`, never in it** (task-48). `OrchestratorRunsPayload.remote` is other machines' runs on a tracker project, derived by
  `RemoteRunsService` from the poller's cached claim comments — never from a file, no cache or request of its own. `OrchestratorService.runs()` fills `[]` and
  the controller overwrites it, so the `RUN_IN_PROGRESS_CODE` lock, `runClaimBlock` and the watchdog stay local-only and two machines never block each other.
  A derived run whose `runId` any local run file carries (current or archived, by name through `archivedRunFiles`) is DROPPED, never merged; `project` is this
  machine's registry path, the first of `projects`, which holds every checkout of the repo registered here: ask `runIsOf(run, project)`
  (`shared/agent.ts`), never `run.project ===` (#1028, `test/guards/remote-run-project.test.ts`);
  status is the newest `finished` stamp unless ANOTHER claim heartbeated after it, else `running` — a crashed remote run stays
  crashed. A remote item keeps every verification entry's `cmd` and `ok` but a `tail` on its LAST entry only, every earlier one `''` (`lastTailOnly`, #761);
  a current driver publishes `''` for that one too (#1030, next to `claimStateOf`), and the sheet says `output is on <host>` under a red row without one.
  Its `queue` is only what the run has CLAIMED, so count it over `RemoteRun.queueTotal` (`queueTotalOf`, `client/src/lib/remote-run.ts`), the length its claims
  publish in `ClaimRun.queueTotal`; `null` is an older driver, drawn `N of M claimed`. A remote row is read-only: no `RunControls`, no `archive/run` fetch. Why:
  [invariants.md](docs/subsystems/invariants.md#remote-runs-ride-beside-runs-never-in-it)
- **A launch sent to another machine rides in `remoteStarting`, never in `starting`, and blocks only the item or machine it names.**
  `RemoteStartingService` (`server/src/orchestrator/remote-starting.service.ts`) is a SEPARATE memory-only map, never a second kind of entry in
  `StartingRunsService`'s `starting`, because `runClaimBlock` and the local expiry (bug-21, bug-57) read `starting` and would let a launch on another machine
  block home's own Orchestrate. It rides in the runs payload's `remoteStarting` beside `starting`, as `remote` rides beside `runs`, and is lost on restart; the
  remote session's claim is the durable trace. Two keys: a card dispatch is (project, item) — `markItem`/`itemBlock`, `kind: 'dispatch'` — and blocks a second
  launch of THAT ITEM to any machine, home included; a remote orchestrate is (repo, machine) — `markProject`/`projectBlock`, `kind: 'orchestrate'`, keyed by
  `orchestrateScope` so that a second checkout is the same drain (#1028) — and
  blocks only a second remote orchestrate of that repo to that machine, never home and never another machine. So a remote launch never blocks a local RUN; it
  does block one ITEM until its claim shows. A launch whose spawn outcome is unknown is marked too (#877). Each entry copies the machine's claim `host` at mark
  time, and an item entry the highest claim comment id on the issue then (its floor); a capture marks none. It dies on the first of: a claim by that host on the
  item, live or released, above the floor and made since the launch was sent (less `CLAIM_HEARTBEAT_SKEW_MS`: the stamp is that machine's clock); a remote run
  of that repo on that host started at or after `requestedAt`; or `RUN_STALE_MS`. Only `list` applies
  the second and deletes what all three retire; `itemBlock` applies the first and age, `projectBlock` age alone. A dashboard's rename moves its marks and its
  dispatch records to the new name (`renameMachine`, called by `upsertEntry` after the write, #1027), and a launch in flight across one records the
  new name (`renameMark` before the machine is read, `nameSince` at every write or check by name). Why:
  [invariants.md](docs/subsystems/invariants.md#a-launch-sent-to-another-machine-rides-in-remotestarting-never-in-starting)
- **A run's sidecars are archived beside its run file, under a name derived from the archive path and stored nowhere.** One `archiveStem` names both
  `runs/<stem>.json` and `runs/<stem>/`; there is no `sidecarDir` field. The mover is a denylist of three (`run.json`, `runs/`, `stale-plans.json` —
  project-level state, not a sidecar), never an allowlist; sidecars move first, `run.json` renames last; nothing already present is overwritten; the move
  never fails an `init`; orphaned sidecars are a non-goal. Right after the rename, the same `init` runs `pruneArchivedSidecars`, which keeps the newest
  `ARCHIVED_SIDECARS_KEPT` (20) stem-shaped DIRECTORIES — timestamp, then the suffix as a number — and removes the rest, best effort; it never touches a
  run file or any other name, and an `init` that archived nothing prunes nothing. `archivedRunFiles`
  (`orchestrator.service.ts`) is the ONE implementation of "which entries are run files", read by both `countPastRuns` and `archive()`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-runs-sidecars-are-archived-beside-its-run-file-task-31)
- **A stale-plan mark is keyed by the plan's hash, so a re-groom clears it and nothing else does.** `inspect` reports an Outcome whose first non-empty line
  (a leading `## Outcome` skipped) starts `Plan no longer holds:` as `planStale`; `stage <id> ungroomed --plan-stale` re-reads that line from the same
  Outcome through the same `readItemOutcome` — refused with exit `1` on any other stage, with a `--note` (session prose never rides a command line) or with no
  marker line, nothing written — and files `{ planHash, detail, runId, at }` under the item's id in `<projectDir>/stale-plans.json`, after the run file.
  `planHash` is the sha256 of the `## Plan`/`## Fix` text, trimmed, CRLF normalised, footer stripped, read at `<base>` (files) or from the API (tracker).
  `buildGatedQueue` turns a matching item `ungroomed` before the hoist and the cap; a different hash is ignored. `plan` reads the file and never creates the
  directory; absent or malformed is no marks. No clear verb. Why:
  [invariants.md](docs/subsystems/invariants.md#a-stale-plan-mark-is-keyed-by-the-plans-hash-so-a-re-groom-clears-it-and-nothing-else-does)
- **The Claude usage-limit hold has one writer, `orchestrate.mjs`, and a hold counts against nothing.** `<orchHome>/usage-hold-<accountUuid>.json`, or
  `usage-hold.json` when the writer cannot tell its own login (`ownAccountUuid`) —
  `{ until, resetKnown, detectedAt, rateLimitType, message, source: { project, runId, itemId, transcript } }` — is written only by `writeUsageHold`, which
  `watch` (exit `12`, its alone) and `inspect` (a non-null `limit`) call when a transcript ends on the limit; temp file plus `rename`; `detectedAt` is the
  transcript's mtime, never the clock; a write never shortens a later hold still in the future in ITS account's file; a clamped or absent reset is `resetKnown:
  false`. The item
  carries a `limit` stamp (`at`, `until`, `transcript`) that only `stage --session` drops, and `reconcile` suggests `resume-after-limit` (with `limitSlot` and
  `limitSessionId`) whenever the worktree exists and the item's newest transcript by mtime ended on the limit with a session id, stamp or no stamp — the
  driver, not `reconcile`, decides by the hold's `until`, and `inspect` on a limit transcript refuses a stop with exit `10` before writing anything. Readers are
  twins — `readHoldFiles` (server), `readUsageHoldTwin` (`skills/backlog-tick/tools/tick-hold.mjs`), run beside `readUsageHold` and over the writer's own
  output by `test/guards/usage-hold-twin.test.ts` — each taking the later of its account's file and `usage-hold.json`, or every file when it
  cannot tell the account, and a missing, corrupt or
  past file is no hold. A limit moves no retry slot, no `fixLoops`, no watchdog `attempts` or `consecutiveFailures`, no tick breaker, and records no attention
  entry. A wrong hold is cleared by a person deleting the file. Why:
  [invariants.md](docs/subsystems/invariants.md#the-claude-usage-limit-hold-has-one-writer-and-a-hold-counts-against-nothing)
- **`backlog-orchestrate` is the only skill that merges into a base; `backlog-execute` and `backlog-groom` commit and push their own branch only in `pr` mode, and may arm GitHub auto-merge on the PR they opened.** Inside a per-item worktree,
  on `backlog/<id>` alone; merged into the run's **base branch** (`main` unless `--base` said otherwise), `--no-ff` only, only once the tree holding that base
  is verified to have it actually checked out. Execute, groom, `pr-resolve` and a Jira Run also commit, and none of them merges into a base:
  `pr-resolve` merging a PR's base into that PR's head in its own detached worktree and pushing the head, never forced (`skills/pr-resolve/SKILL.md`), a Jira
  Run committing on the branch it was started on, an Execute one pushing it only with Open MR on, a review one pushing its fixes to the open MR
  (`server/src/jira/prompt.util.ts`); `backlog-resolve`'s clean-up (worktrees and merged branches removed) and `jira.mjs worktree` (fetch, tree, `--ff-only`)
  write git without a commit. An in-place execute or groom, and a capture, commit only because a board prompt ends in `COMMIT_RULE` (`shared/agent.ts`), and
  never push. By their own rules execute and groom commit only
  when their trigger says `--finish pr` (`skills/backlog-execute/references/pr-mode.md`, `skills/backlog-groom/references/pr-mode.md`): each commits, pushes
  `-u` and runs `gh pr create` only in a tree that holds that one item's work alone — execute in one it cut from local `<base>` as `.worktrees/execute-<id>` on
  `execute/<id>` (or a clean reused worktree with no commits beyond `<base>`), groom in `.worktrees/groom-<id>` on `groom/<id>`, `<id>` with no `#` — never to
  `<base>`, never with force, execute never under an `[orchestrator-run` marker and groom never under a `[backlog-tick]` one, and neither merges. With
  `--auto-merge` either may then arm GitHub auto-merge on the PR it opened — and an execute with `--low-risk-auto-merge` (and no `--auto-merge`) may too, but
  only after `skills/backlog-execute/tools/low-risk.mjs` calls its diff low-risk, run once, and then exactly as `--auto-merge --fix` would; any other outcome of
  the classifier arms nothing (`skills/backlog-execute/references/auto-merge.md`, the one procedure both read):
  `gh pr merge <pr> --auto --<method>`, never a `gh pr merge` without `--auto`, and only after the repo's `allow_auto_merge` is checked — at once only on a
  `mergeStateStatus` of `BLOCKED` or `BEHIND`, elsewhere only once every check has concluded green, since gh merges an already-mergeable PR at once. GitHub
  performs the merge into the base, behind its own branch protection; the `--fix` loop's `git merge origin/<base>` is a merge into the PR's own branch, never
  into a base. The orchestrator's push half is task-47's
  and is exactly three commands, none of them ever run for a files project: `pull --ff-only origin refs/heads/<base>` in the base tree before each item's
  worktree (and once at `init`, bounded at 60 s with terminal prompts off),
  `push origin refs/heads/<base>` after each merge and
  before `stage <n> merged`, and `push -u origin backlog/<n>` from the item worktree under branch mode. **A rejected or classifier-denied push PARKS, never
  degrades** — the merge has already landed, so `branched` would be false — which is the one exception to the classifier-denial rule. PR mode pushes its run
  branch through that same `push origin refs/heads/<base>` and adds no fourth git command; its one extra remote write is the finish's `gh pr create`, run by the
  driver in a Bash call of its own, never by the tool. Why:
  [invariants.md](docs/subsystems/invariants.md#backlog-orchestrate-is-the-only-skill-that-merges-into-a-base-execute-and-groom-commit-and-push-only-in-pr-mode-and-may-arm-github-auto-merge)
- **On a tracker project the DRIVER owns each item's claim, and the execute session never touches the issue** (task-47). The run claims at
  `stage <n> preflight` — before the worktree exists — and again on a `stage` out of `parked` to a non-release stage (#250), and at a `parked` or
  `needs-answers` stop of an item it never claimed or whose claim was handed over, since the hold is read off that claim (lost to another holder → `skipped`;
  any other refusal → the stop is written, one stderr line), and at a `stage` out of a `needs-answers` whose claim was handed over to a non-release stage — with `phase: 'execute'` and a
  `ClaimRun` naming the run; it publishes the queue item as `ClaimState`
  through `heartbeat` from every command that changes one (`stage`, `usage`, `verify`, `assume`, `watch`'s tick); and it releases at a terminal stage
  (`merged`, `branched`, `failed`, `skipped`, `parked`, `ungroomed` — never `needs-answers`), billing `executeElapsed`/`executeTokens` on top of the counters
  it reads first — less `claimBilled`, the usage a re-claim's seed already carries (#267), so a park and re-claim bill the pre-park spend once. **`abort` releases too, with the reason `aborted`** (bug-40): a torn-down run passes through no terminal stage, and an unreleased claim is
  not repaired by going stale — the mapper reads `started`/`phase` off any unreleased claim, fresh or stale, so the item's dispatch control stays disabled on
  every machine until a person intervenes. Since #240 that loop lives in `finish`, which `abort` ends with: every status but `paused` releases what the
  run still holds — a `needs-answers` item's claim on an ordinary `done`/`failed` finish — with the reason `finished`, or `aborted` on an abort. The released set is the one `heartbeat` already uses ("still holds": `claim` set and the stage not one that
  released it), the reason is deliberately NOT a `RunStage`, and the release runs before `finish` stamps `finished` on one of the same claims. **A failed heartbeat or release is one stderr line and never fails the command** — `run.json` is the journal of record and the claim is a
  published copy — while a failed CLOSE is exit `9` with nothing written (a `pr` run's `landedAt` aside), because it is the only record anywhere that the item is done. A 409 naming ANOTHER
  run skips the item (exit `0`, `claimed elsewhere`); a resumed driver re-claims its own run's items and the SERVER makes that a takeover, by `run.runId`.
  The exception is a `needs-answers` item whose claim ended since the stop (`stopHandedOver`): it is not claimed, and its `claim` stays marked `handedOver`, so
  nothing beats or releases it while `finished` can still be stamped on it.
  The takeover's new claim has no stage, so `claim` heartbeats every item it took, and `finish` heartbeats a `needs-answers` one right before its release: the
  hold is read off that stage.
  The dispatched `backlog-execute` session runs none of `start`/`stop`/`heartbeat`/`move`/`comment`: it writes its `## Outcome` to the path the
  `[orchestrator-run … outcome <path>]` marker names, and `orchestrate.mjs snapshot <n>` turns that plus the issue body into the one file the reviewer and
  `verify` read. Inside a run a tracker item's id is its **bare issue number**. Task-48 added three publishes, all best-effort: `finish` stamps
  `finished` on the last-touched claimed item, `attention` posts a `<!-- bm:attention kind=… run=… -->` comment with an `@mention` (its marker and the
  server's `ATTENTION_LINE` agree through a source-reading guard, never an import), and `heartbeat`, like every beat of `keepalive`, heartbeats every claim the
  run still holds. **What is published is readable by anybody on a public repo (#1030):** `claimStateOf` sends each verification row's `cmd` and `ok` with
  `tail: ''` and paths relative to the project root, and a park the tool words itself goes through `parkWithTexts(itemId, local, published)` — the run file
  gets the local text, the issue the published one, which holds no path, file name or line git printed. `reconcile`
  reads each item's claim and suggests `skip` for another run's live one; a files run's output is byte-identical. Why:
  [invariants.md](docs/subsystems/invariants.md#the-driver-owns-a-tracker-items-claim-for-the-whole-item)
- **The merge happens in whichever tree holds the base, and the run removes only the tree it made.** git refuses one branch in two trees and `--force` is not
  the way round it, so the merge site is resolved per merge, by `orchestrate.mjs merge-check <id>` (which also runs both preconditions and records `baseTree: {
  path, created }` on the run), into three exhaustive outcomes: a tree holds it → merge there; none does → create `.worktrees/_base-<sanitised ref>`, merge,
  remove at the end of the run only if `baseTree.created`; none does and `worktree add` refuses → park. Outcome 3 is detected by
  the create failing, never by the scan, because a worktree **mid-rebase reports `detached`** and so is invisible to it. A base worktree the run did not create
  is never removed — the same sentence as "authority stops at worktrees it created itself". **"The main tree" and "the tree holding `main`" are not synonyms**:
  the `symbolic-ref` precondition and the dirty-path probe both follow the merge into the BASE tree, and so does **every cleanup command that follows a merge**
  (bug-38) — `branch -d` and the runner-fix pickup's `diff HEAD^1 HEAD` are both HEAD-relative and were both reading `main` on a `--base` run. Both are now
  `orchestrate.mjs cleanup <id>`'s, which runs them in `baseTree.path` as `merge-check` recorded it and, for a `merged` item with no `baseTree` on the run,
  exits `1` before removing anything: it never falls back to the project root, because that fallback is exactly this bug. Its `worktree remove` is plain, run
  from the root (repo-wide, so correct there), and its one destructive step — finishing a delete git began and could not finish — is licensed by git's own
  "failed to delete" message alone. A `branch -d`
  refusal is evidence of a missing merge ONLY from the base tree; from anywhere else it is evidence of a misaimed command, and `git branch --merged <base>`
  settles which. The line is whether a command **depends on** the HEAD of the tree it runs in, NEVER whether it names it — `branch -d` names no HEAD and is
  wholly HEAD-relative, as are `branch --merged`, `branch --contains`, a bare `diff` and a `status`, so a "names HEAD" criterion would reinstate this bug. The
  four shapes that may stay at the project root are HEAD-independent by construction: `show-ref --verify refs/heads/…`, the `worktree` verbs, a
  `diff`/`log` given an explicit `<base>...backlog/<id>` range, and an abort's `branch -D backlog/<id>` (`-D` skips the merged check, the only part of
  `branch -d` that reads HEAD). `orchestrate-prompts.test.mjs` pins exactly that list as a closed allowlist, over every `git` word in the fenced commands of
  SKILL.md and every `references/` file — a text guard cannot decide HEAD-dependence, so it fails closed: a new project-root command, bare or `-C "$PWD"`, and
  a `-C` value that is not a tree it knows go red until someone adds it with its reason. `base` is required on
  `OrchestratorRun`, carried spawn → prompt → `init` → run file, and an older run file's absent `base` is resolved to `'main'` **once**, in
  `sanitizeMergeFields`. Validity is checked twice, same
  order both times (`resolveBase`, `assertUsableBase`): legal ref name first — the shell-inert shape `[A-Za-z0-9._/-]`, no leading `-` (#343;
  `BASE_BRANCH_SHAPE`, hand-copied as `BASE_SHAPE` and tick.mjs's `REF_SHAPE`), then `check-ref-format --branch` — then `refs/heads/<base>` exists, and the
  base picker (`OrchestrateArgsService.branches`) lists only names matching that shape. The ordering is for what the value does NEXT, not
  for the existence check — `refs/heads/<base>` can never start with a `-`, and membership alone refuses every value the name check does; the base is
  substituted for `<base>` in SKILL.md's shell commands, which is where a leading `-` or whitespace would bite. Neither check alone is the rule:
  `check-ref-format --branch` accepts `origin/main`, a SHA and any unknown name. A missing branch is a refusal, never a create. The tool and
  the skill text hand git `refs/heads/<base>` (`branchRef`, `baseRevision`; the pull, push, merge and diff in SKILL.md and its references), since a tag of the
  base's name wins over the short one or makes it ambiguous, on the remote too; merge-check's `worktree add <path> <base>` stays short, or HEAD would be
  detached, and §7 hands the review the short name, which `review.mjs scope` resolves to the branch itself (`baseRevision`) (#1027). Why:
  [invariants.md](docs/subsystems/invariants.md#the-merge-happens-in-whichever-tree-holds-the-base-and-the-run-removes-only-the-tree-it-made)
- **Merge mode is run-scoped: chosen per launch, defaulted from Settings, and carried spawn → prompt → `init` → run file.** `MergeMode` (`shared/types.ts`) is
  `merge | branch | pr`, `isMergeMode` its one guard, and `orchestrate.mjs` keeps its own `MERGE_MODES` copy in the same order, pinned equal by
  `test/guards/run-vocabulary-twin.test.ts`, as `RUN_STAGES` and `QUESTION_MODES` are.
  The sheet sends `mergeMode` on **every** launch; `init` writes `mergeMode`, `mergeModeEffective` (moves `merge` or `pr` → `branch` once, never back) and
  `mergeModeNote`. **Absent means `merge`; present-but-invalid is a 400, never a clamp.** `pr` runs on a run branch recorded as `base`, with its target in
  `prTarget` and the PR opened at finish (next bullet). Why:
  [invariants.md](docs/subsystems/invariants.md#merge-mode-is-run-scoped-and-a-malformed-one-is-a-400)
- **PR mode drains onto a run branch and opens one PR per run.** Tracker projects only: `resolveMergeMode` answers `pr` with a 400 for a project whose resolved
  source is not `github`, and `init --merge-mode pr` exits `1` there, nothing written. `init` mints `backlog/run-<local date>-<n>` (`n` from local refs plus
  `git ls-remote`, run with a timeout and `GIT_TERMINAL_PROMPT=0`; a failed `ls-remote` is one stderr line and a local-refs mint), creates it with `git branch
  --no-track <run> refs/heads/<target>` as its last git write, after every refusal, and records `base: <run branch>` and `prTarget: <target>`. `prTarget` and
  `prUrl` are REQUIRED on `OrchestratorRun`, `null` under `merge`/`branch`, resolved once by `sanitizeMergeFields`, which also nulls a `prUrl` that fails
  `^https://github\.com/[\w.-]+/[\w.-]+/pull/\d+$` — the one pattern the tool, the server and the client hold. The loop is `merge` mode's (the issue closes at
  `stage <n> merged --outcome`, at the merge into the run branch) except that SKILL.md §4's per-item pull is skipped, keyed on the REQUESTED `mergeMode`. At a
  `done`/`failed` finish, and after an `abort` in the session whose `abort` ended the run, with something `merged` — keyed on the REQUESTED `mergeMode` too, so a degraded `pr` run still opens its PR — the driver runs
  `pr-draft` (writes `<dir>/pr/body.md`, prints `{ title, bodyFile, head, target }`; exit `1` for a run that is not `pr`, has nothing `merged` or already has a
  `prUrl`), `gh pr list --head <head> --state open` (OPEN PRs only — a reused run branch name must not find an earlier run's merged PR) then `gh pr create`, and
  `pr --url` (the pattern above, `pr` runs only); a failed or denied `gh` is not a park and moves no status, and no PR opens on `paused`. An ended run left
  with no PR gives its issues back (#1022): `reopen-merged` (exit `1`, no request, unless the run is `pr`, `done`/`failed`/`aborted`, has something `merged` and
  no `prUrl`) posts `status: 'open'` to `/api/items/state` per merged item and stamps `reopenedAt`, the stage staying `merged`; a stamped item is passed over, a
  failure is an `attention` entry and exit `9`, and `pr-draft` writes a `Closes #<n>` line per stamp. `stage <n> merged` of a `pr` run stamps `landedAt` before
  it asks for the close, and `abort`'s clause, `pr-draft` and `reopen-merged` count such an item with the `merged` ones, whatever its stage. Neither `reopen-merged` nor a `pr --url` on an ended run moves
  `updatedAt`, which the board reads as the end. The tool
  makes no GitHub call. `finish`, on every status but `paused` — so `abort` too — deletes a `pr` run's run branch when nothing is `merged`, `rev-list --count
  <prTarget>..<base>` is `0` and `treeHoldingBranch` finds nobody, by `update-ref -d refs/heads/<base> <sha it read>`, never `branch -d`; anything else keeps it
  with one stderr line, and the exit code never changes. Why:
  [invariants.md](docs/subsystems/invariants.md#pr-mode-drains-onto-a-run-branch-and-opens-one-pr-per-run)
- **`merged` is not the only success exit.** `branched` is its branch-mode sibling and a true exit: out of `RUN_CLAIMED_STAGES`, `ATTENTION_RUN_STAGES`
  and `MACHINE_STAGES`, in `RECONCILE_TERMINAL_STAGES`, counted as completed by `aggregateRuns`; `test/agents/agents-shared.test.ts`'s `Record<RunStage, true>` literal
  forces the classification. A `branched` stamp does not prove the run that wrote it executed the item. Why:
  [invariants.md](docs/subsystems/invariants.md#merged-is-not-the-only-success-exit--branched-is-its-branch-mode-sibling)
- **The tool refuses `stage <id> merged` under branch mode** — exit `1`, nothing written. The converse is deliberately _not_ enforced: `stage <id> branched` is
  legal under `merge` mode too. Why: [invariants.md](docs/subsystems/invariants.md#merge-mode-is-run-scoped-and-a-malformed-one-is-a-400)
- **Question mode is run-scoped, and it only ever takes effect in a headless run.** `QuestionMode` (`shared/types.ts`) is `decide | park`, `isQuestionMode` its
  one guard; the default `park` appends nothing to the prompt. Absent means `park`; present-but-invalid is a 400, never a clamp; one field, not three.
  `orchestrate.mjs assume <id> --json <file>` is the one writer of `RunQueueItem.assumptions` and is refused under `park` (exit `1`);
  `attention --kind needs-answers` stays legal under `decide`. No fourth `ATTENTION_KIND`. Why:
  [invariants.md](docs/subsystems/invariants.md#question-mode-is-run-scoped-and-it-only-ever-takes-effect-in-a-headless-run)
- **The fix-loop limit is run-scoped, and read from the run file.** `run.json`'s `fixLoopLimit` is a whole number from `FIX_LOOP_LIMIT_MIN` to
  `FIX_LOOP_LIMIT_MAX` (1 to 6, `isFixLoopLimit`), written once by `init --fix-loops <n>` and moved by nothing; `orchestrate.mjs` holds the three constants by
  hand, pinned by `test/guards/run-vocabulary-twin.test.ts`. Absent means `FIX_LOOP_LIMIT_DEFAULT` (2) at every hop, resolved once in `sanitizeMergeFields`,
  and the default appends nothing to the prompt; present-but-invalid is a 400 (`resolveFixLoopLimit`) or `init`'s exit `1`, nothing written, never a clamp.
  Review findings and red checks share one counter, `fixLoops`, whose only writer is `stage <id> fixing --fix-loop`; that call prints both numbers and never
  refuses a loop past the limit. A resume neither sends nor changes it. `ClaimRun` does not carry it, so a remote run has no `fixLoopLimit` and no reader fills
  one in. Why:
  [invariants.md](docs/subsystems/invariants.md#the-fix-loop-limit-is-run-scoped-and-read-from-the-run-file)
- **A classifier denial degrades a run to branch mode; every other merge failure still parks.** Denied means the item is staged `branched`, the downgrade is
  recorded once (`merge-mode branch --note`), the queue continues, and there is no attention entry. A conflict, overlapping dirty paths and a main tree not on
  `main` still park. SKILL.md §2's preflight probe is early warning, never a guarantee — the verdict is per call; in a tracker project it takes the tracker
  merge's `-m` shape, and a resumed or unpaused session probes before its first merge. **The merge is its own Bash call, never chained** — a push chained onto
  it turned a would-be park into a degrade (#222). Why:
  [invariants.md](docs/subsystems/invariants.md#a-classifier-denial-degrades-the-run-every-other-merge-failure-parks)
- **Undoing an already-completed orchestrator merge is `git revert -m 1`, never `git reset --hard`** — proved empirically: the reset silently destroyed
  unrelated uncommitted work with no reflog entry to recover it. `git merge --abort` still handles an in-progress conflicted merge. Why:
  [invariants.md](docs/subsystems/invariants.md#undoing-an-already-completed-orchestrator-merge-is-git-revert--m-1-never-git-reset---hard)
- **`RunQueueItem.cutCommit` is the sha a NEW item branch was cut at, read by `recordCutCommit` right after `worktree <id>`'s add and written through
  `mutateRun`.** A reattached branch leaves it as it was, since its tip holds the item's work. `null` or absent means unknown, never the base; a failed read is
  one stderr line, exit `0`. No claim carries it. Its one reader is `backlog-resolve`.
- **`orchestrate.mjs` is always invoked from the project root, never from inside a per-item worktree.** Every command but `init` walks up from its cwd and
  **refuses** a linked worktree (exit `1`, naming the worktree and the project root); `init` runs the same refusal over `--project`. The discriminator is a
  `commondir` entry in the `gitdir:` target, not "`.git` is a file". Worktree-scoped flags (`stage --worktree`/`--branch`, `verify --cwd`) are exempt. Why:
  [invariants.md](docs/subsystems/invariants.md#orchestratemjs-is-always-invoked-from-the-project-root-never-from-inside-a-per-item-worktree)
- **Story points gate only where a person sets a limit, and a run records the score each item had when it started.** `init` writes `RunQueueItem.points` for
  every item (`null`
  for none) from the text the gate itself reads — `<base>`'s committed file, the working copy where there is no git view, the tracker's row — so a score that is
  not committed yet filters the Orchestrate sheet and is recorded as `null`. `plan --json` rows carry it too. No verdict, order, hoist or `--max` count reads
  it, here or in `shared/agent.ts` and the server's ladders; `tick.mjs` reads an item's own score, and only under a limit a person set (`maxPoints`). The
  recorded score's one reader is the retro's `totals.byPoints`. Why:
  [invariants.md](docs/subsystems/invariants.md#story-points-gate-only-where-a-person-sets-a-limit-and-they-are-relative-to-one-project)
- **A `runner-fix:` item is hoisted to the front of the queue, and the marker is read at `<base>`.** A human's judgement written during grooming, never a path
  heuristic; presence hoists, only `false` opts out; `parseItemForGate` reads it; the partition is stable, outranks bugs-then-tasks and runs before `--max`;
  `--ids` is hoisted too, a hand order included. SKILL.md §9: after a merged runner fix, follow the repo's SKILL.md **and** `orchestrate.mjs` — both or neither.
  Inert for the _next_ run until push + `pnpm run plugin:sync`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-runner-fix-item-is-hoisted-to-the-front-of-the-queue-and-the-marker-is-read-at-base)
- **A pause request lives in a server-owned file the tool reads at its two dispatch gates; `paused` is a fifth run status and `unpause` its only exit.**
  `POST /api/agents/pause` — origin-guarded, independent of `BM_AGENTS` — writes
  `~/.backlog-manager/settings/orchestrator-control/<encodeURIComponent(project)>.json`, the one server → tool file addressed to a single run; `run.json`
  keeps its single writer. Effectiveness is derived on both sides, never stored. `orchestrate.mjs` refuses `stage <id> preflight`/`dispatched` with exit `6`,
  only on a transition; `heartbeat` never touches a status; the watchdog needs no change; `init` archives a paused run like a done one. Resume for `paused` is on both
  surfaces (`RunControls`, `resumeGate`); Resume for a crashed run is behind `watchdogStoodDown` wherever it is drawn — its surface, the board's crashed strip,
  left with task-37 and landed in task-38 on `RunControls`, drawn in the Runs detail sheet's head and in the Watchdog page's Watching rows. Why:
  [invariants.md](docs/subsystems/invariants.md#a-pause-request-is-a-file-the-server-writes-and-the-tool-reads)
- **A stop is the control file's SECOND `kind`, and nothing resumes a stopped run** (bug-39). `PauseRequest.kind` is `'pause' | 'stop'` and **absent means
  `'pause'`**; one control fact per project stays one file, and a stop is final (#1027): it overwrites a pause, and `writePauseRequest`/`clearPauseRequest`
  throw `EffectiveStopError` over an effective stop, so a pause and its `cancel` are a 409 there, and `ControlFileUnreadableError` (503) over a file
  that is there and cannot be read; the two predicates are DISJOINT on
  both sides (`test/guards/control-request-twin.test.ts` runs both), `stopRequestEffective` being the pause predicate's two clauses plus
  `kind === 'stop'`. `POST /api/agents/stop` is `pause`'s sibling — guarded,
  `cancel: true` refused 409 before the run lookup (bug-53: a stop cannot be withdrawn), independent of `BM_AGENTS`, `running` fresh **or stale**,
  or `paused` (#305) — and then attempts ONE `/backlog-orchestrate --abort` spawn: recording the fact and ending the run are two outcomes and only the first
  is guaranteed, so a gate refusal is a 200 carrying `abortRefused`, never an error. The spawn is unconditional, because a live driver is evicted by the abort
  session's own `takeOverRun` write — and the second `--abort` that a live driver's own `watch`
  exit `10` produces is refused by the TOOL, not the route (bug-54): `abort` writes `driver.aborting` (equal to `at`) on the lease it takes, and another
  identified session's abort exits `7` on a mark fresher than `RUN_STALE_MS`, before any write, signal or git; on an already-`aborted` run it is a one-line
  no-op `0`. That read, both refusals and the takeover are one `withRunLock` section; the teardown runs outside the lock, collects and never writes, and one
  `mutateRun` applies what it collected to a fresh read (#427), so a concurrent `verify` or `watch` write survives. The stop's `force` never overrides an abort's lease; the same session, `me === null` and a stale mark are exempt. `stopRequested` rides the runs payload beside
  `pauseRequested`, derived from the SAME control-file read, and **both the sweeper and `RunControls` read that one field** — it is deliberately NOT a third
  input to `watchdogStoodDown`, whose being TRUE is what makes the board OFFER a Resume, so the coupling's biconditional narrows to an implication in the safe
  direction. In the tool: `stage` refuses EVERY transition with exit `10` (wider than the pause gate in both dimensions — a stop may abandon a worktree, which
  `abort`'s marker-preservation rule keeps safe), `watch` kills the child **by the pid it was given**, persists a session id that same tick just read out of
  the jsonl — its own write, `updatedAt` deliberately untouched, because the early return exists to protect freshness and a session id is not one (bug-50) —
  and returns `10`, and `takeOverRun(dir, run, force, aborting)` has REQUIRED third and fourth parameters — `cmdAbort` passes the stop's verdict and `true`,
  `cmdClaim` passes `false` twice, so a resume can still never steal a live run and never writes an abort mark.
  `RunQueueItem.pid` is written by `stage <id> dispatched --pid <p>` and signalled by `cmdAbort` only behind three guards (non-terminal, `pidAlive`, and
  `ps -o args=` naming a `claude` process) — and since bug-43 that field is the SECOND pid source, because the stop gate refuses the very call that writes
  it: `resolveItemPid` reads `<dir>/logs/<id>.pid` first (written by SKILL.md's launcher before the refusal, garbage in it falling through rather than
  throwing), falls back to the field, and writes back only a pid it actually signalled. The session id gets the same second source the other way round
  (bug-52): `resolveItemSessionId` keeps any recorded `sessionId` and only fills an empty one from `<dir>/logs/<id>.jsonl`, over the whole queue, a bad file
  reading as no answer. The gate was not narrowed instead. No sixth `RunStatus`, no `--force`
  flag, no server-side kill. Why:
  [invariants.md](docs/subsystems/invariants.md#a-stop-is-the-control-files-second-kind-and-nothing-resumes-a-stopped-run)
- **A session's cost is recorded per transcript, and a transcript's identity is its file name, not its session id** (task-27).
  `orchestrate.mjs usage <id> --jsonl <file>` is the one writer of `RunQueueItem.usage` — `inspect <id>` (§5) calls the same write: one entry per transcript,
  never one summed figure; identity is `kind` + `loop`, both from the file name, never `sessionId`. Absence is a value: no result event writes no entry, a
  renamed numeric field reads `null` never `0`, and `usage` stays optional so an older run renders nothing rather than `$0.00`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-sessions-cost-is-recorded-per-transcript-and-a-transcripts-identity-is-its-file-name)
- **`orchestrator:queued` is a plan, never a claim: the driver adds it, the claim and the Stop remove it, and no reader treats it as exclusion.** Adds:
  `orchestrate.mjs init` on a tracker project, to every queue item as built (already cut to `--max`), through `POST /api/items/queue` — the driver's only way to
  the label. Removes: `GithubSource.claim` on a WON claim, in the same step that adds `in-progress` (a lost claim removes nothing); the driver on a skip (an item
  reaching a release stage it never claimed); `finish` and `cmdAbort`, over `unclaimedQueueItems`; and `AgentsService.stop`, which sweeps the run file's
  never-claimed items through the item writer BEFORE the abort spawns, reports what it could not clear in `StopResult.unqueueFailed`, and never fails the stop.
  A pause removes nothing. Every driver write goes through `trackerQueueLabel`, which never throws and never moves an exit code: one stderr line per refused
  item, ONE line for the whole batch, ending it, when the API is down or stalls (#806). No gate, queue builder, preflight or claim reads the label; the mapper
  sets `BacklogItem.queued` and only the card reads it, as `queuedReading`'s `'live' | 'stale' | null`. A `files` project makes no label call on any path. Why:
  [invariants.md](docs/subsystems/invariants.md#orchestratorqueued-is-a-plan-never-a-claim)
- **The server's `orchestrator/` module is a read-only view of the run-state directory**, save the one file it writes there (`pause-control.util.ts`) and, in the database, the watchdog config and the tracker sync intervals `POST /api/trackers/sync` (`tracker-sync.controller.ts`) writes.
- **An item a session is grooming or executing is gated `ungroomed`, its reason first.** `inProgressGate` is the outermost gate of both sources. Its rule,
  `progressBlock` in `orchestrate.mjs`, is a hand copy of `client/src/lib/item-progress.ts`'s; `test/guards/progress-block-twin.test.ts` runs both. For a
  committed files item it takes `started` and `phase`, and nothing else, from the working copy, because a stamp is normally never committed. An item not on
  `<base>` keeps its one reason.
- **A held item is gated `ungroomed` by `holdGate`, over `unvettedGate` and under `inReviewGate`.** Silent only on an
  ungroomed one the inner gates refuse already. `commentsUnreadGate` sits right under it with the same silence, after one re-read a poll later; when every
  item is still unread, no queue is built (exit `1`). Both sentences are hand copies of `shared/agent.ts`'s, pinned by `test/agents/agents-shared.test.ts`.
  No run clears a hold.
- **A files item an execute branch or tree holds is gated `ungroomed`, never dropped.** `executeHeld` matches `execute/<id>` and `.worktrees/execute-<id>` exactly, and
  `executeHeldGate` sits over `planReviewGate` in both content branches of `buildGatedQueue`, so its reason reads before that one's. `trackerCandidates` never calls it. The
  sentence is a hand copy of `EXECUTE_HELD_REASON`, pinned by `test/agents/agents-shared.test.ts`; `executeTaken` and `executeHeldBlock` are its twins (#427),
  and the names all three probe are pinned across `shared/agent.ts` + `held.util.ts`, `orchestrate.mjs` and `tick-lib.mjs` by
  `test/guards/execute-held-twin.test.ts` (#657).
