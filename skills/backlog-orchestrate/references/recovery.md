# backlog-orchestrate — recovery: `--resume` and `--abort`

Read this file **in full** before running either path, and before any other command. It is the whole of what `/backlog-orchestrate --resume` and
`/backlog-orchestrate --abort` do; the skill body carries only a pointer to it and the two rules most expensive to get wrong.

Section and step numbers below name sections of `SKILL.md` — "step 4" is its dispatch line, "step 5" is Inspect, "step 6" is Commit.

### `--resume`

Read `mergeModeEffective` out of `status --json` first: a run downgraded to branch mode before the crash stays downgraded, and §9 then takes its branch path for
every remaining item.

A `pr` run's `status --json` also carries `prTarget` and `prUrl`. **A set `prUrl` means the run's pull request already exists, so a resumed session never opens
another**: it skips SKILL.md §10's PR steps and names that URL in the summary — `pr-draft` refuses such a run anyway, exit `1`. A `null` `prUrl` on a run that
reached §10 is not proof there is no PR: the session may have died between `gh pr create` and `pr --url`, which is why §10 asks `gh pr list --head <head>
--state open` first.

Then, before reconcile, before Inspect, before anything else this file describes, close the gap the board's watchdog is timing:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" status
```

`status` has three outcomes here, not two.

**`running`** — claim the run immediately, before doing anything else:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" claim
```

`claim` _is_ the heartbeat this step used to stamp — it writes `updatedAt` from the same clock reading — and it also records that **this** session is the one
driving the run. Do not follow it with a separate `heartbeat`.

If `claim` exits non-zero, **another session has taken this run over. Stop immediately: write nothing, and exit.** The same is true of a refusal from any later
`heartbeat`, `stage`, `attention`, `merge-mode`, `verify`, `watch` or `finish` in this run: exit `7` means a different session claimed the run after you did, so
it — not you — is the one carrying the queue forward. (`unpause` and `abort` are the two commands that TAKE the lease rather than checking it, for reasons this
file gives at each of them; every other write checks it.) Two sessions past this point both stage-write one `run.json` and both end in a merge into the base; that
is the failure the lease exists to make impossible, and it only works if the loser stops on the first refusal instead of retrying.

**`paused`** — this run was not crashed, it was stopped on purpose at an item boundary (`references/stopping.md`, _Pausing_). Put it back to `running` first:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" unpause
```

The run is `running` again from this instant, and the request that paused it is retired by that same stamp — so the first `stage <id> preflight` of the rest of
the queue will not exit `6` all over again (in a tracker project it takes `--body-hash` from this session's own gate call, as SKILL.md §3 says). No separate heartbeat is needed: `unpause` writes `updatedAt` itself, and it takes the driver lease in that same
write: a paused run carries the lease of whichever session paused it and then exited, and this is a different session. Then `claim` the run exactly as the
`running` path above does — it is a no-op re-claim by the session that already holds it, and running it keeps this branch identical to the other one — and
continue, `reconcile` next. An `unpause` that exits `10` means a stop is on file for this paused run, and it wrote nothing: nothing resumes a stopped run,
so read `references/stopping.md` and end the run with `abort`.

**Either path, after `claim` and before `reconcile`: if the project's committed `backlog/source.json` says `github`, read `references/tracker.md` in full.**
A resumed run never executes SKILL.md §1, which is where a fresh tracker run reads it, and the pull-failure park, the claim-refused park and the push's
`--detail` templates live only there.

**Either path, before this session's first merge: run SKILL.md §2's merge probe** if `mergeModeEffective` still reads `merge` or `pr` — the tracker-shaped one
in a tracker project. The probe is per session, not per run: a run paused before item 1 and unpaused here has never asked the classifier anything, and #222's
first denial came at a real merge for exactly that reason. A denied probe degrades the run the way §2 says.

**Anything else** — `done`, `aborted`, `failed` — is not this path's to touch. Refuse and say which.

`status` runs first for exactly that reason, and it is the guard, not a formality: a finished run is not this step's to re-stamp, and `status` is what tells the
difference before `claim` ever touches the file. On a `running` run, though, this one call is what turns a crashed strip back into a live one — the board's
watchdog stands down the instant the run file reads fresh, so a heartbeat stamped here cancels a second spawn that grace alone would only delay, it does not
merely postpone it. It also shrinks the window in which a human's resume and the watchdog's own resume can land on the same crashed run at once: on the
incident's own resume (`run-20260903-112622`), the session spawned at 18:57:44 and did not reach its first heartbeat until 18:59:11 — about ninety seconds in
which the run file still read stale. Stamping one here, before reconcile or any inspection, shrinks that window to the few seconds `status` and `claim`
themselves take.

Shrinking is not closing, which is why `claim` records a driver rather than only re-stamping the clock (bug-19). Two resumes that both land inside those few
seconds both see a stale run and both proceed; the lease is what decides between them afterwards, deterministically and without either of them having to
coordinate with the other. The later `claim` wins — that is the one place in this system where last-writer-wins is the mechanism rather than the hazard, because
exactly one claim survives the write and every subsequent write is checked against it. The loser finds out on its very next command, and its whole job then is
to stop.

Then re-derive the runner-fix switch, before the first item is taken over. A run that picked up its own merged fix (`references/merge-failures.md`, "After a runner-fix item lands")
switched to following this repo's copy of `SKILL.md` and `orchestrate.mjs` for the rest of the run — but that switch is _session_ state, and this is a fresh
session, handed the installed copy again exactly as the crashed one was. Nothing on disk carries the switch itself; the note does. So read the queue and look
for any item staged `merged` or `branched` whose note says the remainder of the run follows the repo copy:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" status --json
```

If one is there, take the switch again — **both halves or neither**, per `references/merge-failures.md`: re-read `skills/backlog-orchestrate/SKILL.md` from this repo's working tree and
invoke the repo's `orchestrate.mjs` for the rest of this run. If none is, change nothing. Doing this here rather than later matters because the whole value of
the marker is that the _remaining_ queue is not executed by the broken version, and a crash is most likely at precisely the moment the runner is broken.

Then start from what is actually on disk, not from what the run file hoped — and what is on disk is still exactly where the crashed session left it. `init`
refuses any run whose status still reads `running`, fresh or stale, with exit `4`, and archiving a run's sidecars is something only `init` ever does. So no
later run can sweep this run's `<dir>/logs`, `<dir>/reviews`, `<dir>/verify` or `<dir>/questions` into `<dir>/runs/<runId>/` while a resume is still owed one —
the exit-`4` lock is what makes it safe for that sweep to move a live child's `logs/<id>.pid` or `verify/<id>.pid` at all, because by the time it can run, no
live child exists. The flat paths below are the same paths the crashed session wrote to.

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" reconcile
```

Read-only — it never writes the run file; deciding what to do is this skill's job. For every item still in the pipeline it prints what it found and one of six
suggestions (`skip` only ever appears in a tracker project):

```
task-3  stage=dispatched  worktree=true  branch=true  marker=true  session=a1b2…  -> resume-session
```

In a **tracker project** each row also carries `claim`, read from the item's issue: `this-run` (the claim the route answers — the lowest live one, or the newest
when nothing is live — is unreleased and this run's, stale or not — a resume takes it over), `other` (a LIVE claim from another run or a hand `start`), `released`, `none` (never claimed), or `unknown` (the API could not say; one
stderr line, and every other column is computed as usual). A stale claim from another run reads `released`: the protocol lets the next contestant retire it, so
it does not stop a resume. A files project's rows have no `claim` key at all.

- **`skip`** — `claim=other`: another machine or session holds the item now, whatever this tree still has on disk. Do not resume or re-dispatch it:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> skipped --note "claimed elsewhere — found by reconcile; worktree <path> left in place"
  ```

  Leave its worktree and branch where they are, the same rule the resumed driver's own re-claim follows: this run lost the item, not the work.

- **`resume-after-limit`** — worktree present, and the item's newest transcript ended on the Claude usage limit. It outranks the marker: a session the limit
  cut off still carries its `phase:` marker, and `resume-session` would bill a retry the limit never earned. The row carries `limitTranscript`,
  `limitSessionId` and `limitSlot`. Read `usage-limit.md` in this directory: if the item's own `limit.until`
  (`status --json`) is still in the future, end the turn; otherwise — past, or no `limit` on the item because nobody was watching when the session died — launch
  its continuation with `limitSessionId` and slot `limitSlot`. A limit still in force comes back as `watch`'s exit `12`.

- **`resume-session`** — worktree present, the item file still carries an in-progress `phase:` marker, and a session id is known. Resume that session in place
  with **step 5's retry line unchanged** — every flag it carries, `--verbose` among them, since a `claude -p --output-format stream-json` without it exits in
  under a second and this path would read that as another crash — then re-enter the loop at Inspect.

  "Unchanged" now includes the half that is not on the line: **write `<dir>/prompts/<id>-retry-1.txt` with the Write tool first**, because the line reads its
  prompt out of that file and refuses to spawn at all when the file is missing or empty (§4's rule that prose the run did not compose never rides a command
  line; bug-31). A resume that skips the write gets a `test -s` that fails, a pid that is dead within a second, and a reconcile that looks exactly like the
  crash it was recovering from.

  After a fresh fix loop (§7's `fix-mode` answered `fresh`) the known session id is the fixer's, not the executor's: `watch` records the newest session on the
  item, and that is the right one to resume here — it is the session that last worked the branch. Nothing to look up; resume what `status --json` names.

- **`redispatch-after-stop`** — same, but no session id was ever recorded, so there is nothing to resume. **Clear the dead marker first**, and this is the one
  command in this skill that runs with the worktree as its cwd, because the item file it edits is the worktree's copy:

  ```bash
  ( cd "$PWD/.worktrees/<id>" && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop <id> )
  ```

  The subshell is mandatory, not tidiness — see "Where commands run" at the top: a bare `cd` would leave this session sitting in the worktree, and every later
  `orchestrate.mjs` call would resolve the project to the wrong place.

  A plain `stop`, deliberately — and it is worth being straight about the trade, because `backlog-groom` prescribes the opposite for a marker that looks exactly
  like this one. Groom's rule is that a stamp left behind by a crash, a `/clear`, or a weekend gets `stop --abandon`, because billing that dead stretch into the
  elapsed counter fabricates grooming nobody did. Here the ruling goes the other way: this run launched that session itself, knows it was a real execute session
  doing real work, and the elapsed interval is the only record of it — so the time is billed, and `--abandon` is not used. The cost is real and worth knowing: a
  crash noticed hours later bills those idle hours into `execute-elapsed:` too — and whatever tokens fell inside that window into `execute-tokens:` —
  permanently, since neither counter resets. `start` refuses to stamp a file that already carries a marker, so the clear has to come before the fresh dispatch.
  Then dispatch again on the same worktree and branch, from the project root — **step 4's dispatch line unchanged**, `--verbose` included, for the reason
  `resume-session` above gives.

- **`inspect`** — either the worktree is gone but the branch survives, or the worktree is there with no marker at all (it may have finished cleanly just before
  the crash, or never started). Reconcile cannot tell those apart from outside; look, then re-enter the loop at the right step — often Commit or Review, because
  the work is already done and only the plumbing died. Either way judge its refused calls first ("The refused calls of an item you did not inspect", below).

  An `inspect` on an item whose **stage is `preflight`**, worktree present, no marker, is a paused run's dispatch-gate leftover: SKILL.md §4's exit `6` lands
  exactly there, with the worktree built and the pre-flight answer possibly written into it, and nothing dispatched. Re-enter §4 at "record the worktree on the
  run" — `stage <id> dispatched --worktree … --branch …` onto the existing pair — and dispatch. Not a leftover to ask about, and not a worktree to unwind: the
  pre-flight answer in it is the reason it was kept.

- **`park`** — neither worktree nor branch survives. Nothing to resume:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" attention <id> --kind parked --detail "resume: worktree and branch both gone — nothing to take over"
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> parked
  ```

  `--detail` is mandatory on every `attention` call — omitting it exits `1` with the usage line, and an attention row with no detail would be a drawer entry
  that says nothing anyway. The next run takes the item from the top: in a files project at once, in a tracker project only after a person has cleared the hold
  this park puts on it (`Clear hold` in the item on the board, or `backlog.mjs unhold <n>`), so say that in the summary.

**Then pick up the usage the crashed driver never recorded.** SKILL.md §5 stamps what each dispatched session cost onto its queue item, and a run that died
between a session finishing and that call landing has the number sitting in `logs/` with nothing pointing at it — and the logs are pruned long before the run
history is. Compare `status --json`'s `usage` array on each item against the transcripts actually on disk, and run it for any that is missing:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" usage <id> --jsonl "<dir>/logs/<id>.jsonl"
```

One entry per transcript — `<id>.jsonl`, each `<id>-retry-<n>.jsonl`, each `<id>-fix-<n>.jsonl` — and re-running it over one already recorded is harmless: an
entry's identity is the transcript slot, so a second call replaces that slot rather than doubling it. Being unsure whether the crashed driver got to it is
therefore not a reason to skip it. A transcript whose session was killed mid-flight has no result event, and that call writes nothing and exits `0` saying so;
that is the honest record, not a failure to chase.

**The refused calls of an item you did not inspect.** What `inspect` and the fix loop's `denials` line print about refused calls lives only in the session that
ran them, so a driver that enters the loop at Commit or Review, or lost that output to a compaction, has not judged them. Count them again before going on —
the command needs no lease and repeats safely:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" denials --jsonl "<transcript>" --save
```

`<transcript>` is the one of the last session that worked the item: its newest `<id>-fix-<n>.jsonl`, else its newest `<id>-retry-<n>.jsonl`, else `<id>.jsonl`.
When `<id>-limit-<n>.jsonl` files continued that session, name them too, each with its own `--jsonl`, oldest first (`references/usage-limit.md`). `blocking` above
zero stops the item exactly as SKILL.md §5 says, or §7 for a fix session; otherwise `refusedFile` is the review's `refused calls file`. With no transcript of
the item in `<dir>/logs/` the answer is §5's "denials unknown", and the review goes ahead without the parameter.

**A base worktree the crashed driver created is still on disk, and the run file still names it.** `merge-check` records `baseTree: { path, created }` on the run
the moment it resolves the tree, so `status --json` is where a resumed session learns that `.worktrees/_base-<sanitised base>` belongs to this run — it needs no
memory of the interrupted turns, and it must not infer it from the directory's presence (a worktree the person made looks identical). Do nothing for it here:
the next item's `merge-check` finds the tree already holding `<base>`, reuses it, and keeps `created: true`; SKILL.md §10 removes it at the end of the run only
if that field is `true`. A run that never reached a merge has no `baseTree` field at all, which means there is nothing to clean up.

### `--abort`

**Run `abort` first. Clear markers afterwards, and only for the items abort names.** The order is the whole safety property of this section, so it comes before
the commands. **Nothing under `.worktrees/` is read before `abort` has returned** — no `git status`, no `ls`, no diff. The worktree you would be reading may
be another abort's teardown in progress (bug-54): on 2026-09-22 a session ran `git status` on one 5–10s before its own `abort`, saw 51 deletions and no
additions, and took the other abort emptying the directory for the child's work. The tool cannot refuse a read made before it is called.

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" abort
```

**Make this call with the Bash tool's `timeout: 600000`.** One stalled `git worktree remove` may take 300 s, and the default cuts the call off at 120 s. Abort
writes its `attention` entries, releases the claims and ends the run only after the last item, so a call cut off half way does none of that and the run stays
`running`. The tool keeps itself under the ten minutes: its teardown shares a budget of 420 s, and once that is spent every further git or `ps` gets 10 s. If the
call is cut off all the same, run `abort` again from this session, which holds the lease.

No `claim` before it, deliberately: `abort` takes the run over itself, as its first write. A crashed run's driver lease belongs to the session that died, and
abort is the command whose whole premise is that that session is gone — so the lease may not be allowed to refuse it (a refused abort leaves the run `running`
forever, and `init` refuses a `running` run file with exit `4`, which locks the project out of the orchestrator entirely). The first thing abort still refuses is
a run that is `running`, FRESH and led by another session, which is not a crashed run at all but a live one somebody else is driving: pause it from the board
first — a pause needs no lease — and abort the paused run. The board's Stop on that paused run does exactly that: it records the stop and spawns the
`--abort` session itself.

**An `abort` that exits `7` saying the run is already being aborted is the other refusal, and the one a board Stop always produces** (bug-54). The Stop spawns an
`--abort` session and a live driver's `watch` returns `10` into its own, so one stop reaches a live run twice. Whichever `abort` takes the lease first marks
it as an abort's (`driver.aborting`), and a second abort from another identified session refuses on a mark younger than fifteen minutes — before it writes,
signals or runs any git. A stop on file does not override it: a stop overrides a _driver's_ lease, never an abort's. **Inspect no worktree, report the session
the refusal names, and end the turn.** Once the first abort has finished, a late one prints `already aborted` and exits `0` having done nothing — the same
fact, with the same reaction. Three callers are never refused by the mark: the session that took it (an abort that lost its process can finish its own work),
a hand-run terminal with no `CLAUDE_CODE_SESSION_ID`, and anyone at all once the mark is older than fifteen minutes (that abort died mid-way).

`abort` walks the queue, and for each item it asks one question of the disk: does this item's worktree copy still carry an in-progress `phase:` marker? In a
**tracker project** there is no item file to carry one, and the execute session runs no `start` under the run marker, so the question is asked of the run file
instead: an item whose worktree exists and whose stage is still `dispatched` counts as marked (#265). That is the one stage an execute session writes into the
worktree, and its edits are not committed until the run's next step.

- **No marker** → it tears the item down: `git worktree remove --force` on the worktree, `git branch -D` on the branch. A failure is harmless only when git no
  longer knows the worktree or the branch and nothing of it is left — that is the state abort is trying to reach anyway. A removal git refuses (a locked
  worktree, a file it cannot delete, a ref another process holds) or one that hits its time limit is not that case: abort forces nothing further, leaves the
  branch when it was the worktree that would not go, records an `attention` entry with git's words and the commands to finish by hand, counts the item among
  those it could not finish, and goes on to the next item. It still exits `0` and the run still ends.
- **No marker, but its session's pid is alive and `ps` did not name it** (it hit its limit, failed or is missing) → it keeps **both** the worktree and the
  branch and signals nothing: that pid may be the item's session, still writing. The `attention` entry names the pid, how to check it and what to run after.
- **No marker, but the item finished `branched`** → the worktree still goes, and the **branch is kept**. Under branch mode that branch was never merged into
  anything, so it is the only copy of that item's work; `-D` would force past git's "not fully merged" check and leave nothing to recover from. Abort records
  the kept branch in `attention` — it needs no action, it is simply waiting to be merged by hand. A `merged` item is the opposite case and keeps today's
  behaviour: the run already deleted that branch at the merge, so the `-D` is a harmless no-op.
- **No marker, but the item finished `parked` or `failed`** → it keeps **both** the worktree and the branch, the same as §9's park paths do (#264). The item
  already ran `stop --keep-started`, so having no marker says nothing about its work: the branch holds commits that never reached the base, and in merge mode
  it was never pushed, so it is the only copy. Abort records each one in `attention`, with the `worktree remove` / `branch -D` to run once nobody wants it.
- **Marker present** → it leaves that item **completely alone**, worktree _and_ branch, and pushes an `attention` entry naming the absolute worktree path, the
  exact `backlog.mjs stop <id>` to run, and the exact `worktree remove` / `branch -D` commands to finish with afterwards. A tracker item's entry names no
  `backlog.mjs stop` — there is no marker to clear, and its claim is released below with the rest — only the worktree path and the two cleanup commands.

**In a tracker project it then gives every claim the run still holds back**, with the reason `aborted` and this run's bill, before it ends the run — every
queue item that carries a claim and has not reached a stage that already released it, the marker-preserved ones included. Without that release the issue keeps
an unreleased claim comment, the `in-progress` label and the assignee, and the item's dispatch control stays disabled on every machine's board: an unreleased
claim going stale does not clear what the board reads, and the next run's gate skips the item for the same reason. A failed release is one stderr
line and never fails the abort. A files run makes no request at all. (For an item stranded by an abort from an older build, `backlog.mjs stop <id> --abandon` releases its claim by hand.)

Before any of that, it fills in every queue item's empty `sessionId` from `<dir>/logs/<id>.jsonl` (bug-52) — a stop inside the dispatch block never reaches
`watch`, which was the only other reader of the child's init event. A recorded id is never replaced, and a missing or unreadable log leaves the field null.

Then it prints a one-line summary of its counts: the sessions it signalled, what it removed, how many branches it kept because their items were `branched`,
how many `parked`/`failed` items it kept whole, what it left in place with a marker, and — only when there are any — how many items it could not finish.
And it ends the run through `finish --status aborted`, the same command
SKILL.md §10 runs, so everything `finish` does on an abort happens here too. **In a run whose `mergeMode` is `pr` and that merged nothing, that includes deleting
the empty run branch**: one `git update-ref -d` on `refs/heads/<run branch>`, run by the tool, only when the branch has no commit beyond `prTarget` and no
worktree has it checked out, and otherwise kept with one stderr line (`references/tracker.md` §10, _The pull request_). There is no step for this session in it,
and abort touches no other ref but the item branches above.

**A `pr` run that merged something keeps its run branch, and its pull request is still owed.** The summary line then ends `<n> merged item(s) have no PR yet:
open it now (SKILL.md §10)`. Do that after `abort` has returned and before the summary: §10's _Finishing_ has the steps, `reopen-merged` for a PR that cannot
be opened included. The order is deliberate — ending the run must not wait for the network. **Only the session whose `abort` ended the run opens it.** One whose
`abort` exited `7` or printed `already aborted` stops as above, so that two sessions never open two PRs.

**That marker is the signal, and clearing markers _before_ `abort` destroys it.** Run `backlog.mjs stop` on a mid-flight item first and abort now sees no
marker, classifies the item as safe, and `worktree remove --force`s a directory whose session was still working: `--force` deletes the working directory
outright, uncommitted changes included, and because `backlog-execute` never commits and the orchestrator had not got there yet, there is no commit to
`git revert` and no reflog entry to recover from. The work is simply gone. That failure is the reason abort's preservation branch exists at all, and doing the
stops first is exactly how to reintroduce it. A leftover directory is an annoyance a human clears in two commands; destroyed uncommitted work has no recovery
path.

So, after `abort` returns, read the attention list it wrote:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" status --json
```

For each preserved item, in this order:

1. Clear the marker where the item file actually lives — in a subshell, so this session's cwd stays at the project root:

   ```bash
   ( cd "$PWD/.worktrees/<id>" && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop <id> )
   ```

   `orchestrate.mjs` cannot do this itself: item files have exactly one writer family — the backlog skills — and it is not one of them. That is why abort
   preserves rather than cleans, instead of clearing the marker and carrying on.

2. **Look inside the worktree before deleting it.** `git -C <worktree> status` and `git -C <worktree> diff`: a marker means a session was mid-flight, so
   whatever is uncommitted in there is the work nobody has seen. If any of it is worth keeping, commit it on the branch (step 6's shape) and tell the user the
   branch is there — an abort is allowed to end a run, it is not licensed to throw away code on the user's behalf.
3. Only then remove the leftovers:

   ```bash
   git -C "$PWD" worktree remove "$PWD/.worktrees/<id>"
   git -C "$PWD" branch -D backlog/<id>
   ```

   Plain `remove` again, for the reason it is plain everywhere else in this file: a `contains modified or untracked files` refusal means something is still
   uncommitted in there, and this is the one path where that is _likely_ rather than surprising. git's _other_ removal failure — `failed to delete '<path>'`, it
   began the delete and could not finish it — is not that: git certified the tree clean and has already unregistered the worktree, so `--force` and `prune` both
   do nothing. Finish it with `rm -rf "$PWD/.worktrees/<id>"` — that literal path, never a variable or a computed one — and confirm with
   `test ! -e "$PWD/.worktrees/<id>"`. (`orchestrate.mjs cleanup` is no way round it: it refuses an item that is not `merged` or `branched`, which an aborted
   one never is.)
   `-D` on the branch, unlike the merge path's `-d`: an aborted branch was never merged anywhere, so a safe delete would always refuse it. These are the
   _preserved_ items only — never run `-D` on a branch abort reported as **kept**, which is a finished `branched` item's whole deliverable.

Everything the run had already merged before the abort stays merged — abort ends a run, it does not undo one.
