---
paths: ["skills/backlog-orchestrate/**", "server/src/orchestrator/**", "shared/agent.ts", "skills/backlog-retro/tools/lib/paths.mjs", "skills/backlog-retro/tools/lib/reviews.mjs", "server/src/agents/agents.*.ts", "server/src/agents/orchestrate-args.service.ts", "server/src/tracker/map-issue.ts", "client/src/lib/remote-starting.ts", "client/src/components/RunControls.tsx", "server/src/agents/watchdog.service.ts"]
---

# Rules scoped to these paths — CLAUDE.md repeats only the cross-cutting ones' headlines; a reason is at the enforcing code or in docs/subsystems/invariants.md

- **The orchestrator's run file has exactly one writer, one reader — the same relationship the registry has.**
  `skills/backlog-orchestrate/tools/orchestrate.mjs` writes `run.json` (under `$BM_ORCH_HOME`, else `~/.backlog-manager/orchestrator/`);
  `server/src/orchestrator/` reads it through its own copy of `orchHome()` and never writes. The server reads `run.json` fresh on every request and never caches
  it; only an archived run file's parse is memoed. Only directories under `orchHome()` are project dirs. Every write of `run.json` happens
  under the run lock: write through `mutateRun`, since `writeRunAtomic` refuses an unlocked write, and run no subprocess or network call under the lock. Why:
  [invariants.md](docs/subsystems/invariants.md#the-orchestrators-run-file-has-exactly-one-writer-one-reader--the-same-relationship-the-registry-has)
- **Remote runs ride beside `runs`, never in it** (task-48). `OrchestratorRunsPayload.remote` is other machines' runs on a tracker project, derived from the
  poller's cached claim comments (`remote-runs.util.ts`): never from a file, no cache or request of its own. `OrchestratorService.runs()` fills `[]` and only
  the controller overwrites it, so the `RUN_IN_PROGRESS_CODE` lock, `runClaimBlock` and the watchdog stay local-only. Drop, never merge, a derived run that any
  local run file carries, current or archived. `project` is this machine's registry path; ask `runIsOf(run, project)` (`shared/agent.ts`), never `run.project
  ===` (#1028). Count a remote queue with `queueTotalOf`, never `queue.length`. Send a verification `tail` on an item's last entry only (#761), and publish none
  (#1030). A remote row is read-only: no `RunControls`, no `archive/run` fetch. Why:
  [invariants.md](docs/subsystems/invariants.md#remote-runs-ride-beside-runs-never-in-it)
- **A launch sent to another machine rides in `remoteStarting`, never in `starting`, and blocks only the item or machine it names.** Memory only. A card
  dispatch blocks that item on every machine, home included; a remote orchestrate blocks only another remote orchestrate of that repo, from any checkout
  (#1028), to that machine. An unknown spawn outcome is marked too (#877), a capture never. `remote-starting.service.ts`'s class comment says when entries die.
- **A run's sidecars are archived beside its run file, under a name derived from the archive path and stored nowhere.** `init` takes both names from one
  `archiveStem`; the mover is a denylist (`run.json`, `runs/`, `stale-plans.json`), never an allowlist; sidecars move first, `run.json` renames last; nothing is
  overwritten, a failed move never fails `init`, and orphans stay. It then prunes to 20 sidecar directories, never a run file. In the server only
  `archivedRunFiles` (`orchestrator.service.ts`) says which entries are runs.
- **A stale-plan mark is keyed by the plan's hash, so a re-groom clears it and nothing else does.** `orchestrate.mjs` alone writes and reads
  `stale-plans.json`: `stage <id> ungroomed --plan-stale` (never with `--note`, nothing written without the marker line) files it, and `buildGatedQueue` holds
  the item back while the plan still hashes the same. There is no clear verb; `plan` creates no directory, and an absent or malformed file is no marks.
- **The Claude usage-limit hold has one writer, `orchestrate.mjs`, and a hold counts against nothing.** `writeUsageHold`, called by `watch` and `inspect`; never
  shorten a later future hold in its account's file, and take `detectedAt` from the transcript's mtime, the clock only when that cannot be read. Both readers
  (`readHoldFiles`, `readUsageHoldTwin`) stay twins; a missing, corrupt or past file is no hold, and only a person deletes one. A limit moves no retry slot,
  `fixLoops`, watchdog `attempts` or `consecutiveFailures`, or tick breaker, and records no attention entry. Why:
  [invariants.md](docs/subsystems/invariants.md#the-claude-usage-limit-hold-has-one-writer-and-a-hold-counts-against-nothing)
- **`backlog-orchestrate` is the only skill that merges into a base; `backlog-execute` and `backlog-groom` commit and push their own branch only in `pr` mode,
  and may arm GitHub auto-merge on the PR they opened.** Merge only `backlog/<id>`, `--no-ff`, into the run's recorded base, in a tree verified to be on it. An
  in-place execute or groom, and a capture, commit only on the board prompt's `COMMIT_RULE`, never push. Execute's `pr` mode never runs under
  `[orchestrator-run`, nor groom's under `[backlog-tick]`; each works only in a tree holding that item's work alone, and neither pushes to `<base>` or with
  force, nor runs `gh pr merge` without `--auto`. A run pushes for a tracker project only, by the section's three commands. Why:
  [invariants.md](docs/subsystems/invariants.md#backlog-orchestrate-is-the-only-skill-that-merges-into-a-base-execute-and-groom-commit-and-push-only-in-pr-mode-and-may-arm-github-auto-merge)
- **On a tracker project the DRIVER owns each item's claim, and the execute session never touches the issue**. The dispatched session runs none of
  `start`/`stop`/`heartbeat`/`move`/`comment` and writes its `## Outcome` to the path the run marker names. The driver claims at `preflight`; when an item
  leaves `parked`, or a `needs-answers` it holds no claim for, for a stage that does not release (#250); at a `parked`/`needs-answers` stop it holds no claim
  for; and on a resume, for each item it still holds, save a `needs-answers` one whose claim was released since. It releases at every `CLAIM_RELEASE_STAGES`
  stage, `parked` included and `needs-answers` not, and `finish` releases the rest on every status but `paused` (#240). Why:
  [invariants.md](docs/subsystems/invariants.md#the-driver-owns-a-tracker-items-claim-for-the-whole-item)
- **A command that changes a field of `claimStateOf` on an item whose claim the run still holds publishes the claim's `state`, after the local write.** Two do
  not: a `watch` tick that sees a stop request, and `abort`, whose closing `finish` publishes a `needs-answers` item and no other. A failed heartbeat or release
  is one stderr line, never a failed command; a failed close is exit `9`. Publish nothing the public may not read (`claimStateOf`, `parkWithTexts`, #1030).
- **The merge happens in whichever tree holds the base, and the run removes only the tree it made.** `orchestrate.mjs merge-check <id>` resolves the site per
  merge; never pass `--force` to `worktree add`, and remove a base tree only when `baseTree.created`. Both merge preconditions, and every HEAD-dependent cleanup
  command after a merge (`branch -d`, `diff HEAD^1 HEAD`), run in the BASE tree (bug-38). At the project root a prompt runs only the git commands
  `orchestrate-prompts.test.mjs` allows, SKILL.md §2's `HEAD` probes included. Give git `refs/heads/<base>`, since a same-named tag beats the short name
  (#1027), except in merge-check's `worktree add`, where it would detach HEAD. Check the base's shell-inert shape before any git check (#343), and never create
  a missing branch. Why:
  [invariants.md](docs/subsystems/invariants.md#the-merge-happens-in-whichever-tree-holds-the-base-and-the-run-removes-only-the-tree-it-made)
- **Merge mode is run-scoped: chosen per launch, defaulted from Settings, and carried spawn → prompt → `init` → run file.** `MergeMode` (`shared/types.ts`) is
  `merge | branch | pr`, `isMergeMode` its one guard, and `orchestrate.mjs` keeps its own `MERGE_MODES` copy, pinned equal by
  `test/guards/run-vocabulary-twin.test.ts`. The sheet sends `mergeMode` on **every** launch; `init` writes `mergeMode`, `mergeModeEffective` (moves `merge` or
  `pr` → `branch` once, never back) and `mergeModeNote`. **Absent means `merge`, or `pr` on a launch sent to another machine, which refuses `merge` and
  `branch`; a value that is not a mode is a 400, never a clamp.** `pr` runs on a run branch recorded as `base`, with its target in `prTarget` and the PR opened
  at finish (next bullet). Why: [invariants.md](docs/subsystems/invariants.md#merge-mode-is-run-scoped-and-a-malformed-one-is-a-400)
- **PR mode drains onto a run branch and opens one PR per run.** Tracker projects only (400 from `resolveMergeMode`, exit `1` from `init`). `init` mints
  `backlog/run-<local date>-<n>` as its last git write and records it as `base`, the target in `prTarget`. Skip the per-item pull on the REQUESTED `mergeMode`.
  The driver, never the tool, opens the PR, when an item is `merged` or stamped `landedAt` (a degraded `pr` run included), never on `paused`; a failed or denied
  `gh` is not a park. An ended run left with no PR gives those items' issues back (`reopen-merged`, #1022), and a `merged` stage stays `merged`. Neither
  `reopen-merged` nor a `pr --url` on an ended run moves `updatedAt`. The steps: `skills/backlog-orchestrate/references/tracker.md`. Why:
  [invariants.md](docs/subsystems/invariants.md#pr-mode-drains-onto-a-run-branch-and-opens-one-pr-per-run)
- **`merged` is not the only success exit.** `branched` is its branch-mode sibling and a true exit: out of `RUN_CLAIMED_STAGES`, `ATTENTION_RUN_STAGES`
  and `MACHINE_STAGES`, in `RECONCILE_TERMINAL_STAGES`, counted as completed by `aggregateRuns`; `test/agents/agents-shared.test.ts`'s `Record<RunStage, true>` literal
  forces the classification. A `branched` stamp does not prove the run that wrote it executed the item. Why:
  [invariants.md](docs/subsystems/invariants.md#merged-is-not-the-only-success-exit--branched-is-its-branch-mode-sibling)
- **The tool refuses `stage <id> merged` under branch mode** — exit `1`, nothing written. The converse is deliberately _not_ enforced: `stage <id> branched` is
  legal under `merge` mode too. Why: [invariants.md](docs/subsystems/invariants.md#merge-mode-is-run-scoped-and-a-malformed-one-is-a-400)
- **Question mode is run-scoped, and it only ever takes effect in a headless run.** `QuestionMode` (`shared/types.ts`) is `decide | park`; the default `park`
  appends nothing. Absent means `park`; present-but-invalid is a 400, never a clamp; one field, not three. `orchestrate.mjs assume <id> --json <file>` is the
  one writer of `RunQueueItem.assumptions` and is refused under `park` (exit `1`); `attention --kind needs-answers` stays legal under `decide`. No fourth
  entry in `ATTENTION_KINDS`. Why: [invariants.md](docs/subsystems/invariants.md#question-mode-is-run-scoped-and-it-only-ever-takes-effect-in-a-headless-run)
- **The fix-loop limit is run-scoped, and read from the run file.** `run.json`'s `fixLoopLimit` is a whole number 1 to 6 (`isFixLoopLimit`), written once by
  `init --fix-loops <n>` and moved by nothing. Absent means 2 at every hop (resolved once in `sanitizeMergeFields`) and the default appends nothing to the
  prompt; present-but-invalid is a 400 (`resolveFixLoopLimit`) or `init`'s exit `1`, never a clamp. Review findings and red checks share one counter,
  `fixLoops`, moved only by `stage <id> fixing --fix-loop`, which never refuses a loop past the limit. A resume neither sends nor changes it. A remote run has
  no `fixLoopLimit` and no reader fills one in. Why: [invariants.md](docs/subsystems/invariants.md#the-fix-loop-limit-is-run-scoped-and-read-from-the-run-file)
- **A classifier denial degrades a run to branch mode; no other merge failure does.** A denied merge stages that item `branched`; a denied merge or probe
  records the downgrade once and the queue continues, with no attention entry. A refusal or conflict caused by a moved base is first resolved and verified again
  in the item's worktree, and parks only when that fails. Overlapping dirty paths, a base tree not on the base and a rejected or denied push park. SKILL.md §2's
  probe is early warning only, in the tracker merge's `-m` shape on a tracker project, and a resumed or unpaused session probes before its first merge. **The
  merge is its own Bash call, never chained** (#222). Why: [invariants.md](docs/subsystems/invariants.md#merge-mode-is-run-scoped-and-a-malformed-one-is-a-400)
- **Undoing an already-completed orchestrator merge is `git revert -m 1`, never `git reset --hard`** — proved empirically: the reset silently destroyed
  unrelated uncommitted work with no reflog entry to recover it. `git merge --abort` still handles an in-progress conflicted merge. Why:
  [invariants.md](docs/subsystems/invariants.md#undoing-an-already-completed-orchestrator-merge-is-git-revert--m-1-never-git-reset---hard)
- **`RunQueueItem.cutCommit` is the sha a NEW item branch was cut at, read by `recordCutCommit` right after `worktree <id>`'s add and written through
  `mutateRun`.** A reattached branch leaves it as it was, since its tip holds the item's work. `null` or absent means unknown, never the base; a failed read is
  one stderr line, exit `0`. No claim carries it. Its one reader is `backlog-resolve`.
- **`orchestrate.mjs` is always invoked from the project root, never from inside a per-item worktree.** Every command but `init`, `plan` and `denials` walks up
  from its cwd and refuses a linked worktree (exit `1`, naming the worktree and the project root); `init` refuses the same over `--project`. The test is a
  `commondir` entry in the `gitdir:` target, not "`.git` is a file". Worktree-scoped flags (`stage --worktree`/`--branch`, `verify --cwd`) are exempt.
- **Story points gate only where a person sets a limit, and a run records the score each item had when it started.** No verdict, order, hoist or `--max` count
  reads one; `tick.mjs` does only under a set `maxPoints`. Build in no default limit. `init` records `RunQueueItem.points` (`null` for none, never `0`) from the
  gate's text (`<base>`'s file, working copy where git has no view, tracker row), so a disk-only score is not recorded. Only `totals.byPoints` reads the
  recorded score.
- **A `runner-fix:` item is hoisted to the front of the queue, and the marker is read at `<base>`.** The groom marks it, by judgement, never a path heuristic;
  presence hoists and only `false` opts out (`parseItemForGate`; a tracker item's label). The partition is stable, outranks bugs-then-tasks, covers `--ids` and
  a hand order, runs before `--max` and leaves the gate alone. After a merged runner fix follow the repo's `SKILL.md` **and** `orchestrate.mjs`, both or
  neither; it reaches the next run only after push and `pnpm run plugin:sync`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-runner-fix-item-is-hoisted-to-the-front-of-the-queue-and-the-marker-is-read-at-base)
- **A pause request lives in a server-owned file the tool reads at its two dispatch gates; `paused` is a fifth run status and `unpause` its only way back to
  `running`.** `server/src/orchestrator/pause-control.util.ts` writes it, never `run.json`, and `POST /api/agents/pause` is origin-guarded and independent of
  `BM_AGENTS`. Effectiveness is derived on both sides, never stored. `orchestrate.mjs` refuses only a `preflight` or `dispatched` that starts
  work (exit `6`), never a retry's; `heartbeat` never touches a status. Resume for a crashed run stays behind `watchdogStoodDown` wherever `RunControls` draws
  it; the paused one has no watchdog condition. Why:
  [invariants.md](docs/subsystems/invariants.md#a-pause-request-is-a-file-the-server-writes-and-the-tool-reads)
- **A stop is the control file's SECOND `kind`, and nothing resumes a stopped run** (bug-39). Absent `kind` means `'pause'`. No pause or clear goes over an
  effective stop, or over an unreadable file. `POST /api/agents/stop` is origin-guarded, independent of `BM_AGENTS`, refuses `cancel: true`, records first, then
  spawns `--abort` unconditionally; a refused spawn is still a 200. The sweeper and `RunControls` read `stopRequested`; it never feeds `watchdogStoodDown`. In
  `orchestrate.mjs` `stage` (re-stamps too) and `unpause` refuse (exit `10`); `watch` kills only the pid it was given, and `abort` signals one only behind its
  guards; `takeOverRun`'s `force` and `aborting` stay required, `claim` passes `false` for both, and `force` never overrides an abort's lease. No `--force`
  flag, server-side kill or sixth `RunStatus`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-stop-is-the-control-files-second-kind-and-nothing-resumes-a-stopped-run)
- **A session's cost is recorded per transcript, and a transcript's identity is its file name, not its session id** (task-27).
  `orchestrate.mjs usage <id> --jsonl <file>` is the one writer of `RunQueueItem.usage` — `inspect <id>` (§5) calls the same write: one entry per transcript,
  never one summed figure; identity is `kind` + `loop`, both from the file name, never `sessionId`. Absence is a value: no result event writes no entry, a
  renamed numeric field reads `null` never `0`, and `usage` stays optional so an older run renders nothing rather than `$0.00`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-sessions-cost-is-recorded-per-transcript-and-a-transcripts-identity-is-its-file-name)
- **`orchestrator:queued` is a plan, never a claim: the driver adds it, the claim and the Stop remove it, and no reader treats it as exclusion.** Add it at
  `init` only, to the queue as built (already cut to `--max`), through `POST /api/items/queue`. A won claim removes it (`GithubSource.claim`), the driver on a
  skip, `finish` on every status but `paused` (so `abort` too), and `AgentsService.stop` before the abort spawns, which never fails the stop and reports what it
  could not clear in `StopResult.unqueueFailed`. A pause removes nothing. No gate, queue builder or claim reads it. Drivers write via `trackerQueueLabel`, which
  never throws or changes an exit code. A `files` project makes no label call. Why:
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
