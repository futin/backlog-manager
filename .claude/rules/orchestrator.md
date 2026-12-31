---
paths: ["skills/backlog-orchestrate/**", "server/src/orchestrator/**", "shared/agent.ts", "skills/backlog-retro/tools/lib/paths.mjs", "skills/backlog-retro/tools/lib/reviews.mjs", "server/src/agents/agents.*.ts", "server/src/agents/orchestrate-args.service.ts", "server/src/tracker/map-issue.ts", "client/src/lib/remote-starting.ts", "client/src/components/RunControls.tsx", "server/src/agents/watchdog.service.ts"]
---

# Rules scoped to these paths — CLAUDE.md repeats only the cross-cutting ones' headlines; a reason is at the enforcing code or in docs/subsystems/invariants.md

- **The orchestrator's run file has exactly one writer, one reader — the same relationship the registry has.**
  `skills/backlog-orchestrate/tools/orchestrate.mjs` writes `run.json` (under `$BM_ORCH_HOME`, else `~/.backlog-manager/orchestrator/`);
  `server/src/orchestrator/` reads it through its own copy of `orchHome()` and never writes. The server reads `run.json` fresh on every request and never caches
  it; only an archived run file's parse is memoed. Only directories under `orchHome()` are project dirs. A command that can run beside another one of the same
  run must write through `mutateRun`, with no subprocess or network call under the lock. Why:
  [invariants.md](docs/subsystems/invariants.md#the-orchestrators-run-file-has-exactly-one-writer-one-reader--the-same-relationship-the-registry-has)
- **Remote runs ride beside `runs`, never in it** (task-48). `OrchestratorRunsPayload.remote` is other machines' runs on a tracker project, derived from the
  poller's cached claim comments (`remote-runs.util.ts`): never from a file, no cache or request of its own. `OrchestratorService.runs()` fills `[]` and only
  the controller overwrites it, so the `RUN_IN_PROGRESS_CODE` lock, `runClaimBlock` and the watchdog stay local-only. Drop, never merge, a derived run that any
  local run file carries, current or archived. Status is the newest `finished` stamp's unless another claim heartbeated after it, else `running`. `project` is
  this machine's registry path; ask `runIsOf(run, project)` (`shared/agent.ts`), never `run.project ===` (#1028). Count a remote queue with `queueTotalOf`,
  never `queue.length` (`null` is an older driver, drawn `N of M claimed`). Send a verification `tail` on an item's last entry only (#761), and publish none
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
  and may arm GitHub auto-merge on the PR they opened.** Inside a per-item worktree, on `backlog/<id>` alone; merged into the run's **base branch** (`main`, or
  `--base <ref>`; under `pr` mode the run branch, and `--base` names the PR's target), `--no-ff` only, only once the tree holding that base is verified to have
  it checked out. `pr-resolve` (a PR's base into that PR's head, in its own detached worktree, the head pushed, never forced) and a Jira Run (on the branch it
  was started on, pushed only as `server/src/jira/prompt.util.ts` says) also commit, and neither merges into a base; `backlog-resolve`'s clean-up and `jira.mjs
  worktree` write git without a commit. An in-place execute or groom, and a capture, commit only because a board prompt ends in `COMMIT_RULE`
  (`shared/agent.ts`), and never push. By their own rules execute and groom commit only when their trigger says `--finish pr`: each commits, pushes `-u` and
  runs `gh pr create` only in a tree that holds that one item's work alone (`.worktrees/execute-<id>`, or for execute the linked worktree it starts in, when
  clean, on a named branch that is neither `<base>` nor a `backlog/…` one, with no commits beyond `<base>`; `.worktrees/groom-<id>`), never to `<base>`, never
  with force, execute never under an `[orchestrator-run` marker and groom never under a `[backlog-tick]` one, and neither merges into a base. With
  `--auto-merge` either may then arm GitHub auto-merge on the PR it opened, and an execute with `--low-risk-auto-merge` and no `--auto-merge` may too, only
  after `low-risk.mjs` calls its diff low-risk; never a `gh pr merge` without `--auto`, and GitHub performs the merge behind its own branch protection
  (`skills/backlog-execute/references/auto-merge.md`). The orchestrator's push half is task-47's and is exactly three commands, none of them ever run for a
  files project: `pull --ff-only origin refs/heads/<base>` in the base tree before each item's worktree (and once at `init`), `push origin refs/heads/<base>`
  after each merge and before `stage <n> merged`, and `push -u origin backlog/<n>` from the item worktree under branch mode. **A rejected or classifier-denied
  push PARKS, never degrades** — the merge has already landed, so `branched` would be false. PR mode pushes its run branch through that same push and adds no
  fourth git command; its one extra remote write is the finish's `gh pr create`, run by the driver in a Bash call of its own, never by the tool. Why:
  [invariants.md](docs/subsystems/invariants.md#backlog-orchestrate-is-the-only-skill-that-merges-into-a-base-execute-and-groom-commit-and-push-only-in-pr-mode-and-may-arm-github-auto-merge)
- **On a tracker project the DRIVER owns each item's claim, and the execute session never touches the issue** (task-47). The dispatched session runs none of
  `start`/`stop`/`heartbeat`/`move`/`comment`: it writes its `## Outcome` to the path the run marker names, and `snapshot` joins that to the issue body for the
  reviewer and `verify`. The driver claims at `preflight`; again when work leaves `parked`, or a `needs-answers` it holds no claim for, for a non-release stage
  (#250); and at a `parked`/`needs-answers` stop holding none. A claim another holder has skips the item (exit `0`); at a stop, any other refusal writes the
  stop with one stderr line. Release at a terminal stage, never at `needs-answers`; `finish` releases what is still held on every status but `paused` (#240),
  before it stamps `finished`, and `abort` through it, after it takes the lease (bug-40, bug-42). The reason, `finished` or `aborted`, is never a `RunStage`.
  `heartbeat` and `keepalive` beat every held claim; `stage` (unless it releases), `usage`, `inspect`, `verify`, `assume` and each `watch` tick that sees no
  stop request publish their own claimed item's `state` after the local write, as a new command changing a published field must. `progressBlock` lets a silent
  hand claim pass and blocks a run's at any age, a board session's while its server remembers it. A `needs-answers` claim that ended since the stop is not
  claimed again on a resume: it stays marked `handedOver`, unbeaten and unreleased, and `finished` can still be stamped on it. A takeover by `run.runId` is the
  server's; its new claim has no stage, so `claim` beats it at once. A failed heartbeat or release is one stderr line and never fails the command; a failed
  close is exit `9` with nothing written but a `pr` run's `landedAt`. A release bills only what the claim's seed does not already carry (#267). Publish nothing
  the public may not read: `claimStateOf` and `parkWithTexts` (#1030). The `attention` marker and the server's `ATTENTION_LINE` agree through a guard, never an
  import. Inside a run a tracker item is its bare issue number. `reconcile` suggests `skip` for another holder's live claim. Why:
  [invariants.md](docs/subsystems/invariants.md#the-driver-owns-a-tracker-items-claim-for-the-whole-item)
- **The merge happens in whichever tree holds the base, and the run removes only the tree it made.** git refuses one branch in two trees and `--force` is not
  the way round it, so `orchestrate.mjs merge-check <id>` resolves the site per merge (and runs both preconditions, and records `baseTree: { path, created }`):
  a tree holds the base → merge there; none does → create `.worktrees/_base-<sanitised ref>`, merge, remove at the end of the run only if `baseTree.created`;
  none does and `worktree add` refuses (a tree mid-rebase reports `detached`, so only the create shows it) → park. A base worktree the run did not create is
  never removed. **"The main tree" and "the tree holding `main`" are not synonyms**: the `symbolic-ref` precondition, the dirty-path probe and **every cleanup
  command that follows a merge** (bug-38) run in the BASE tree; `orchestrate.mjs cleanup <id>` runs the delete and the runner-fix diff there and, for a `merged`
  item with no `baseTree`, exits `1` before removing anything, never falling back to the project root. The line is whether a command **depends on** the HEAD of
  the tree it runs in, never whether it names it: at the root the driver's own commands stay only `show-ref --verify refs/heads/…`, the `worktree` verbs, a
  `diff`/`log` with an explicit `<base>...backlog/<id>` range and an abort's `branch -D backlog/<id>`, plus the §2 merge probes of `HEAD` into itself and the
  merge line §10 prints and never runs; `orchestrate-prompts.test.mjs` pins that closed allowlist. An older run file's absent `base` is `'main'`, resolved once,
  in `sanitizeMergeFields`. The base is validated twice (`resolveBase`, `assertUsableBase`), the shell-inert shape first (#343); neither git check after it is
  the rule alone, a missing branch is never created, and the base picker lists only names of that shape. The tool and the skill text hand git
  `refs/heads/<base>`, since a tag of the same name wins over the short one (#1027); only merge-check's `worktree add <path> <base>` and the review get the
  short name. Why: [invariants.md](docs/subsystems/invariants.md#the-merge-happens-in-whichever-tree-holds-the-base-and-the-run-removes-only-the-tree-it-made)
- **Merge mode is run-scoped: chosen per launch, defaulted from Settings, and carried spawn → prompt → `init` → run file.** `MergeMode` (`shared/types.ts`) is
  `merge | branch | pr`, `isMergeMode` its one guard, and `orchestrate.mjs` keeps its own `MERGE_MODES` copy in the same order, pinned equal by
  `test/guards/run-vocabulary-twin.test.ts`, as `RUN_STAGES` and `QUESTION_MODES` are. The sheet sends `mergeMode` on **every** launch; `init` writes
  `mergeMode`, `mergeModeEffective` (moves `merge` or `pr` → `branch` once, never back) and `mergeModeNote`. **Absent means `merge`, or `pr` on a launch sent to
  another machine, which refuses `merge` and `branch`; a value that is not a mode is a 400, never a clamp.** `pr` runs on a run branch recorded as `base`, with
  its target in `prTarget` and the PR opened at finish (next bullet). Why:
  [invariants.md](docs/subsystems/invariants.md#merge-mode-is-run-scoped-and-a-malformed-one-is-a-400)
- **PR mode drains onto a run branch and opens one PR per run.** Tracker projects only (400 from `resolveMergeMode`, exit `1` from `init`). `init` mints
  `backlog/run-<local date>-<n>` as its last git write, after every refusal, and records it as `base`, the target in `prTarget`; `prTarget` and `prUrl` are
  REQUIRED on `OrchestratorRun`, `null` under `merge`/`branch`. The issue closes at the merge into the run branch; the per-item pull is skipped on the REQUESTED
  `mergeMode`. The driver opens the PR at a `done`/`failed` finish, and after an `abort` in the session whose `abort` ended the run, with something `merged` or
  stamped `landedAt` (a degraded `pr` run included), never on `paused`; a failed or denied `gh` is not a park. An ended run left with no PR gives the issues of
  those same items back (`reopen-merged`, #1022), and a `merged` stage stays `merged`. Neither `reopen-merged` nor a `pr --url` on an ended run moves
  `updatedAt`. `finish` deletes the empty run branch of a `pr` run that merged nothing, never on `paused`, never one a tree has checked out, and never by
  `branch -d`. The steps: `skills/backlog-orchestrate/references/tracker.md`. Why:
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
  `ATTENTION_KIND`. Why: [invariants.md](docs/subsystems/invariants.md#question-mode-is-run-scoped-and-it-only-ever-takes-effect-in-a-headless-run)
- **The fix-loop limit is run-scoped, and read from the run file.** `run.json`'s `fixLoopLimit` is a whole number 1 to 6 (`isFixLoopLimit`), written once by
  `init --fix-loops <n>` and moved by nothing. Absent means 2 at every hop (resolved once in `sanitizeMergeFields`) and the default appends nothing to the
  prompt; present-but-invalid is a 400 (`resolveFixLoopLimit`) or `init`'s exit `1`, never a clamp. Review findings and red checks share one counter,
  `fixLoops`, moved only by `stage <id> fixing --fix-loop`, which never refuses a loop past the limit. A resume neither sends nor changes it. A remote run has
  no `fixLoopLimit` and no reader fills one in. Why: [invariants.md](docs/subsystems/invariants.md#the-fix-loop-limit-is-run-scoped-and-read-from-the-run-file)
- **A classifier denial degrades a run to branch mode; no other merge failure does.** A denied merge stages that item `branched`; a denied merge or probe
  records the downgrade once (`merge-mode branch --note`) and the queue continues, with no attention entry. A refusal or conflict caused by a moved base is
  first resolved and verified again in the item's worktree, and parks only when that fails. Overlapping dirty paths, a base tree not on the base and a rejected
  or denied push park; a rejected push is not tried in the worktree. SKILL.md §2's probe is early warning only, in the tracker merge's `-m` shape on a tracker
  project, and a resumed or unpaused session probes before its first merge. **The merge is its own Bash call, never chained** (#222). Why:
  [invariants.md](docs/subsystems/invariants.md#merge-mode-is-run-scoped-and-a-malformed-one-is-a-400)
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
  `BM_AGENTS`. Effectiveness is derived on both sides, never stored. `orchestrate.mjs` refuses only a change to `preflight` or `dispatched` (exit `6`);
  `heartbeat` never touches a status. Resume for a crashed run stays behind `watchdogStoodDown` wherever `RunControls` draws it; the paused one has no watchdog
  condition. Why: [invariants.md](docs/subsystems/invariants.md#a-pause-request-is-a-file-the-server-writes-and-the-tool-reads)
- **A stop is the control file's SECOND `kind`, and nothing resumes a stopped run** (bug-39). Absent `kind` means `'pause'`. One file per project; no pause or
  clear goes over an effective stop, or over an unreadable file, and the two predicates stay disjoint on both sides. `POST /api/agents/stop` is origin-guarded,
  independent of `BM_AGENTS`, refuses `cancel: true`, records first, then spawns `--abort` unconditionally; a refused spawn is still a 200. The sweeper and
  `RunControls` read `stopRequested`; it never feeds `watchdogStoodDown`. A stop may abandon a worktree. In `orchestrate.mjs` `stage` refuses every change and
  re-stamp, and `unpause` too (exit `10`); `watch` kills only the pid it was given; `takeOverRun`'s `force` and `aborting` stay required, `claim` passes `false`
  for both, `force` never overrides an abort's lease; `abort` signals a pid only behind its guards. No `--force` flag, server-side kill or sixth `RunStatus`.
  Why:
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
