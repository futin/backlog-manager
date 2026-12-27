# Resolve parked items, and a fix-loop limit you can set — design

## Intent

An orchestrator run over ten or more items usually ends with two or three parked. Today a person opens a new session per item, pastes the issue number in and
finds out alone what went wrong and what is still usable. The user wants one button on the ended run that checks every parked item, asks what only they can
answer, and turns each item into its own pull request, reusing the work that is already there.

The user also wants control over how many fix loops an item gets: "2 is by default and user has no way to change it currently".

**What the runs show** (this machine, 103 runs, 39 parks). Since 2026-12-23, outside aborted runs, 14 items parked: 7 over a refused call, 5 with both fix loops
spent, 1 over flaky tests, 1 over an incomplete review. Since 2026-11-15, 10 items that used two loops merged and 5 parked, so a third loop may be worth having.
Rescues by hand sometimes redo the work: futin/backlog-manager#959 and claude-agents-dashboard's 904 were both written without using the parked branch.

This ships as **two pull requests, in this order**: Part 1, the fix-loop limit; Part 2, the parked-items helper. Part 2 uses the limit Part 1 adds.

## Goals

- One press on an ended run handles all its parked items, in one session.
- Every question for the user comes in one round, before the work starts. A question nobody answers never stops the items that need no answer.
- Each item that can be finished ends as its own open pull request. The user merges.
- Finished or half-finished work in a parked worktree is continued, not redone.
- The fix-loop limit is a setting with a per-launch override.

## Non-goals

- Live runs. The user: "it can be too messy. Let's show the button after the run is done."
- `needs-answers`, `ungroomed` and `skipped` items. The first two go to `backlog-groom`, as today.
- Runs on another machine: the worktrees are local to the machine that ran them.
- File-backed projects, in this version. On a parked branch their item file has already moved to `done/`, which `backlog-execute` refuses, and all eight
  projects registered on this machine are tracker-backed. They get no button.
- Changing what parks an item (#968), or detecting a foreign session in a worktree (#680).
- Merging, or arming auto-merge.

**Anti-goals.** Any of these makes the feature a failure even if it works otherwise:

- Parked work lost or altered. The parked branch and worktree are read, never written, and never removed without the user's yes in that session.
- A pull request over red checks.
- A pull request carrying another item's commits.
- A refused call that looks risky passing without the user seeing it.

## Approaches

| | What it is | Trade-off |
| --- | --- | --- |
| **A. Small skill over `backlog-execute`** (picked) | A new skill checks and asks, then hands each item to `backlog-execute --finish pr`, which learns to continue parked work | Review, checks, claims and the pull request stay in one place. `backlog-execute` gains one more way to start |
| B. Resume the orchestrator | Reopen the ended run and let the driver finish its parked items | Reuses the most, but writes into a finished run, and the driver is built never to wait for a person |
| C. One self-contained skill | The new skill reviews, verifies and opens pull requests itself | No change to `backlog-execute`, but a second copy of its hardest rules, which would drift |

The user picked "Both, limit first": the limit as its own change, then A.

## Part 1 — the fix-loop limit

Decided by the user: a setting, default 2, **one shared limit per item** (review findings and failing checks spend the same counter, as today).

**Shape.** `fixLoopLimit`, a whole number from 1 to 6. It is run-scoped and travels exactly the way merge mode does: setting → Orchestrate sheet → request →
prompt flag → `init` flag → run file → `status --json`. The flag is `--fix-loops <n>` in both the prompt and `init`.

- **Setting:** "Fix loops per item" in Runs › Settings, Orchestrator card, stored per browser like merge mode. A stored number outside 1 to 6 reads as the
  nearest end, anything else as 2. Mock:
  [fix-loop-setting.png](2026-12-27-resolve-parked-mockups/fix-loop-setting.png).
- **Override:** the same stepper in the Orchestrate sheet's modes step, starting at the setting. It has no mock; it follows the sheet's existing mode rows.
- **Absent** means 2 at every hop, and the default appends nothing to the prompt, so a default launch is unchanged. **Present and invalid** is a 400 from the
  server and exit `1` from `init`, nothing written.
- **Resume** keeps the run file's value. A run file without the field reads as 2.
- **The skill reads the limit from the run file.** Every place that states the orchestrator's ceiling as the literal 2 now names the recorded limit:
  `backlog-orchestrate`'s `SKILL.md` §7 and §8 and `references/check-failures.md`, `agents/backlog-reviewer.md` and
  `skills/backlog-review/references/procedure.md`. The guards that pin the old wording (`orchestrate-prompts.test.mjs`) pin the new one. The count stays in
  `fixLoops`, still written only by `stage --fix-loop`.
- **Run detail:** the badge on an item's `fixing` step, `×2` today, reads "2 of 4", and its title says the same. A run on another machine publishes only the
  count, so there the badge stays `×2`.
- **Rollout.** The number goes into the prompt as a bare token, and a skill that predates the flag could read it as an issue number. The default sends nothing,
  so the order is: merge, `pnpm run plugin:sync` on every machine that runs the orchestrator, and only then raise the setting. The review flags already
  carry the same risk and are sent to remote machines too; this one follows them.

Left alone: a board-started single-item run keeps its own two fix rounds. The setting is about orchestrator runs.

## Part 2 — resolving parked items

### On screen

The user picked design 1 plus the list marker from design 3.

- **Block in the run detail**, between the chips row and Items: [before](2026-12-27-resolve-parked-mockups/design-1-block-before.png), [after the
  press](2026-12-27-resolve-parked-mockups/design-1-block-after.png). It lists every parked item with its id, title, the recorded reason, and what will happen
  to it. One button for all: `Resolve parked`.
- **While a session works:** the head counts progress and says when a question is waiting, the button becomes `Open session`, and each row carries its state.
- **Marker on the history row:** a small amber "4 parked · worktrees kept", later "Resolving · 2 of 4 done". See the strip in
  [design-3-in-place-before.png](2026-12-27-resolve-parked-mockups/design-3-in-place-before.png); the rest of that image was not picked, and its button does not
  belong in the list.
- The mocks use a real run (`run-20261223-134153`), but their after-press states and pull request numbers are invented. **One mix in the after-press mock cannot
  happen:** a question still waiting while other items already have pull requests, because every question is asked before the work starts. The head really
  shows, in order: "checking N items"; "N questions are waiting for you", with no item worked on yet; "K of N done", with one row at "fix loop 3 of 4" at most;
  and after the session, the block as before the press with what is still parked and why. "Done" counts `pr-open` and `closed`. The loop count is this session's
  own, out of what the item was given.
- The block goes right above Items, below the branch-mode list when there is one. The Attention section stays the last section, unchanged.

**When it shows:** the project is tracker-backed, the run ended (`done`, `failed` or `aborted`), it ran on this machine, and at least one item still counts as
parked. An item stops counting when its issue is closed ("closed since", muted) or while a pull request for it is open (its link instead). If that pull request
is closed without merging, the item counts again. When nothing counts, there is no button and no marker.

An item parked in several runs counts only in the newest, and in none when a later run finished it (`merged` or `branched`). The newest is not always the run
that did the work: a later run often parks an item again just because its old worktree is in the way, and records no branch, session or loops for it (863 and
866 did exactly that). So the **reason, the loops, the branch and the logs come from the newest run that recorded a branch for the item**. Within that run an
item can hold several entries. The reason shown is the newest one of kind `parked` or `fix-exhausted` that `abort` did not add: aborting a run adds a fixed
"KEPT by abort" line for every item it leaves, which says nothing about why.

**"What will happen" is a hint, not a promise.** The reason is free text; only the attention kind, `fixLoops`, `verification` and the saved refused calls are
structured. The hint comes from those, and falls back to "will look into it". The session decides from what it finds.

### The press

`POST /api/agents/dispatch-resolve-parked` with `{ project, runId }`. It follows "Resolve conflicts" (`server/src/agents/pr-resolve.*`): the server composes the
trigger from the run it reads itself, holds an in-memory reservation, and starts one session without a launch sheet. Unlike that feature, the session starts
with remote control **on**, because it has to ask questions. A start whose outcome is unknown (a timeout, a dropped connection) keeps the reservation for as
long as the other launches do, since the session may be up.

Refused, with a sentence the button can show: a malformed body (400); an unknown run (404); a run that has not ended, a live or starting run in the same
project, a resolve session already live in the same project, no open parked item left, a file-backed project, or sync switched off for the repo (409); the
dashboard gate's own answers (409, or 502 when it is unreachable); 503 when the database cannot answer. "No open parked item left" is judged from the server's
cached issues, and an item it cannot read counts as open: the worst case is a session that finds nothing to do and says so.

`GET /api/agents/resolve-parked` is what the block and the marker poll: always 200, one entry per ended run with parked items, holding the live session if any
and each item's state.

**Where progress lives.** The skill's tool writes one file per run under `~/.backlog-manager/resolve-parked/`, keyed by project and run id: the session id, and
per item a state, a one-line note, the pull request URL, the current fix loop and how many it was given. The server only reads it. The finished run file is
never written: the next run's `init` archives it, and it is the record of what the run did. The directory follows the rules of its siblings: written by temp
file and rename, an environment variable to move it, no import across the skill and server line, and a test that ties the server's copy of its path and key
rules to the tool's.

**One session per project, also by hand.** The in-memory reservation covers two presses, but not a typed session or a server restart. So the tool takes a lock
per project before anything else, with the same rules as `pr-resolve`'s: a second session stops and says who holds it, and a dead session's lock is reclaimed by
the server naming it in the trigger, or after 3 hours without a write. Every progress write renews it.

**Who writes progress while an item is worked on:** the item's subagent, through the same tool, when it starts and before every check run, review and fix loop,
with the loop's number. So the longest silence is one of those steps, far below 3 hours. A session that finds its lock taken stops at its next write. Even then
no item is worked on twice, because the claim decides that.

**When the session is gone.** Live is judged as for `pr-resolve`: a short grace after the start, then the dashboard's answer about that one session, and an
unknown answer counts as live. Once it is dead, `checking`, `asks` and `working` read as "stopped", the item counts as parked again, and the button returns.

**After the session**, a `left` or `held` row keeps its note, shown in place of the run's reason: it is the only place for a push command, a call to run by hand
or "not answered". A new press starts the file over.

Item states: `checking`, `asks` (shown as "needs your answer"), `working`, `pr-open`, `closed`, `held` (another session has it), `left` (stays parked, with
why).

### The session

A new skill, `backlog-resolve`, started as `/backlog-manager:backlog-resolve --run <runId>` and also usable by hand. It runs in the project's main checkout and
writes nothing there.

**1. Check every item, changing nothing.** Fresh reads each time: the item or issue, its claim, the parked branch and worktree, the run's records.

| What the check finds | What happens | Asks? |
| --- | --- | --- |
| Item already closed | Recorded `closed` | Once for all: remove their worktrees and branches? |
| A pull request is already open for it | Recorded `pr-open` with its link | No |
| Its pull request was closed without merging | Continue from that branch, or leave it. On that yes, the main session takes the `in-review` label off before it hands the item over | Yes |
| Another session holds the claim | Recorded `held`, left alone | No |
| Parked over a refused call | Reads the call from the run's saved records, or from the reason when they are gone. Harmless: goes on, and the pull request names the call | Only when the call looks risky |
| Checks were red or flaky | Runs them again on the continued work; red ones become fix loops | No |
| Its work is already on the target branch (see below) | Only the bookkeeping failed. Closes the issue, opens nothing, recorded `closed` | No |
| Its commits are in the run's own pull request, still open | Recorded `pr-open` with that link, nothing opened | No |
| Merged into the local target branch, never pushed | Recorded `left`, with the push command for the user. A second pull request would split the two copies | No |
| Merged into a run branch that never became a pull request | Treated as finished work: goes on to its own pull request | No |
| The item's session died or ran out of time | Continues from what is there. This session has no time cap of its own | No |
| Nothing was built yet | Starts from scratch | No |
| Fix loops spent, checks still red | More loops, or leave it parked | Yes |
| Fix loops spent, only review findings left | More loops, open the pull request with the findings listed, or leave it | Yes |
| The old work conflicts with today's code | Mechanical conflicts are resolved. Otherwise: redo on today's code with the old work as reference, or leave it | Only when not mechanical |
| It needs code from the run's own pull request, which is not merged yet | Leave it until that merges, or redo it without that code | Yes |
| No checks to run, branch or worktree missing, or anything unclear | Says what it found and offers the sensible ways on | Yes |

**"Already on the target" cannot be read from commit history alone**, because a squash merge leaves the item's commits behind. It holds when the commits are
inside a **merged** pull request's head, or when carrying the item's change onto the target would change nothing. Uncommitted edits beyond merged commits are
neither: that item is a question.

**When the old work conflicts** with today's code, the item's own subagent resolves what is mechanical, by the rule `pr-resolve` uses, and says so in the pull
request. The check finds conflicts ahead of time without touching a tree, so the rest becomes a question. If one still turns out not to be mechanical, or the
target moved in between, nothing is opened and the item is `left` with the paths. Redoing needs a free `execute/<id>`: when that branch exists already, such an
item is not asked about, but `left` with the paths.

**How an answer reaches the work.** More loops and opening with findings are flags. The others have none: "redo with the old work as reference", "redo it
without that code" and "go on without that call" are written into the subagent's instructions. The two redo answers leave out `--continue-from` and name the old
branch as something to read, never to merge.

"Looks risky" means the call, or what the item would need it for, could change something outside the item's own worktree: deleting, publishing, credentials,
other repos, settings. When unsure, ask. The answers offered are: go on without that call, run it once and then go on, or leave the item parked. **Only the main
session runs an approved call**, once, because a subagent could not ask again. If it is refused again, nothing works around the refusal: the item is recorded
`left`, with the command for the user to run by hand.

**2. Ask everything in one round**, through `AskUserQuestion`. Items share a question only when they are in the same row above and get the same offers ("852 and
862 both used their 2 fix loops and have one finding left. Allow more?"). Each question names the item, says what was found and puts the recommended answer
first. For more loops, the offers are the run's own limit again, or 6 when that is larger. One call holds four questions, so a longer round is several calls
straight after each other, before any work starts: the items' questions first, in queue order, and the clean-up question last.

**A question nobody answers does not block the rest.** The dashboard holds a question for a limited time (10 minutes by default). When it comes back unanswered,
the items in that call and in the calls not yet asked are recorded `left` with "not answered", and the others are finished: someone who is away for one question
is away for the next. Nothing is cleaned up without an answer. Pressing the button again asks again.

**3. Finish the items one at a time**, each in its own subagent, which runs `backlog-execute <id> --finish pr --base <target>` with the flags below.
`--fix-rounds` is always passed: the number the user chose, else the run's own `fixLoopLimit` (2 when the run has none), counted from zero. `<target>` is the
branch the run was meant for: `prTarget` for a run in PR mode, else its `base`. One at a time because the project's checks share one machine, and load is what
made the tests flaky in the measured case. A failed item is recorded `left` with its reason, and the session moves on.

**4. Report**: one line per item, with each pull request's link.

### What `backlog-execute` learns

Three flags, legal only beside `--finish pr` on a tracker project, refused by name otherwise. Without them nothing changes.

- **`--continue-from <branch>`** starts from parked work instead of from nothing. Its worktree and branch are the usual `.worktrees/execute-<id>` and
  `execute/<id>`, but cut from a freshly fetched `origin/<base>`, and the review measures against that same commit. The local base is never used or moved: right
  after the run's pull request merges on GitHub, it lacks the very code the item was built on. The item's own change is brought in as **one commit** with the
  usual subject and `Execute-Base:` line, so a later takeover on another machine still accepts the branch. From there it is the existing takeover rule
  (`references/pr-mode.md` §3, step 4): run the item's checks; green skips the build and goes to a full review, red continues the work from here. The pull
  request says which branch and commit it continued from.
- **`--fix-rounds <n>`**, 1 to 6 (and 0 beside the next flag), replaces the fixed two rounds of §7 and makes them one shared count, as in the orchestrator: red
  checks spend a round too, where today they stop the session at once. Red with no round left still opens no pull request.
- **`--open-with-findings`** carries the user's yes to a pull request with known findings. That answer means "no more loops", so the session passes
  `--fix-rounds 0` with it, and 0 is legal only here. Red checks then open nothing, and the item is `left`. When the review still says `fix` with no round left
  and the checks are green, the pull request opens with every open Critical and Important finding at the top of its body. The review runs fresh, so it may find
  something the user had not seen when they said yes; those are marked as new. It never arms auto-merge.

**The item's own change** is what the parked worktree holds beyond the point the item was cut from, **including edits never committed**: changed and deleted
files, and new files git does not track yet, except ignored ones. A refused-call park happens before the orchestrator commits, so finished work often sits
uncommitted. It is read without touching the parked worktree, its index or its branch.

**The cut point.** From this change on, the orchestrator records on the queue item the commit it cut the worktree from. For runs older than that, it is worked
out, using the head of the run's pull request (`refs/pull/<n>/head`, which outlives the branch), or the run branch itself when the run opened none. A run
branch's name alone is not enough, because names are reused: two runs here are both `backlog/run-2026-12-24-1`. When a later run took the same name and there is
no pull request, the point counts as unknown.

The cut point is then the later of that commit's merge-base with the parked branch and the target's merge-base with it: the one that contains the other. When
neither contains the other, the point is unknown too. **An unknown cut point is a question**, never a guess: redo the item on today's code with the old work as
reference, or leave it. Neither merge-base is enough alone. Checked on real
parked items:

| Item | Shape | Own commits | What goes wrong otherwise |
| --- | --- | --- | --- |
| audit-manager 290 | cut from the run branch | 6 | 8 if measured from `main` |
| audit-manager 300 | cut after other items merged into the run branch | 3 | 7 if measured from `main` |
| audit-manager 301 | later moved onto newer `main` | 2 | 4 if measured from the run branch |
| backlog-manager 863 | nothing committed, 5 changed paths in its worktree | 0 | 12, all from other items, if the reused branch name is trusted |
| backlog-manager 877 | already merged into the run branch, then parked | 2, found by their `Item:` line | 0: finished work read as nothing |

**Two safety checks**, both on the `Item: <id>` line the orchestrator writes into its commits. The rule for reading it: `Item:`, an
optional `#`, the id, then the end of the line or anything that cannot continue an id. Real commits hold `Item: 290`, `Item: #290`, `Item: #290, fix loop 2`,
`Item: 863 (fix loop 2)`, `Item: #863 (fix loop 2)`, `Item: #863 (review fix loop 1)` and, in older history, `Item: task-12`. `Item: 290` never names item 29.

- A commit in the item's own change that names **another** item means the cut point is wrong. The item becomes a question; nothing is opened. A commit with no
  such line is fine: 290 has three, picked in by hand to steady flaky tests.
- When the change comes out empty, the commits naming this item inside the run branch are its work. When there are none either, nothing was built, and the item
  starts from scratch without `--continue-from`.

**Which work is continued, when there is more than one.** 877 has a parked `backlog/877`, a local `execute/877` and a pushed one. The order is: `execute/<id>`
when it exists, locally or on the remote; else the parked `backlog/<id>`. A local and a remote `execute/<id>` where neither contains the other is a question. So
is a parked branch or worktree that holds work `execute/<id>` did not take over, because a later run can go on where the parked work lies after an earlier press
took it; what cannot be shown to be taken over counts as not taken.

**A second press continues the first.** `--continue-from execute/<id>` cuts nothing and squashes nothing. It works in that branch's own tree, made again if it
is gone, takes in what the remote copy has beyond it, and merges the freshly fetched `origin/<base>` in; the review measures against that same commit. This
merge is this flow's own, not the takeover rule's, which merges a pushed branch into a new tree and never resolves a conflict. Its commit has the usual subject
and `Execute-Base:` line, so it can still become the pull request's title and a later takeover still accepts the branch. A conflict in it is handled as under
"When the old work conflicts" above. An uncommitted edit left in that tree is committed first, since the tree is this flow's own. This lifts the "already
exists: stop" rule only for the branch named in the flag. Without the flag, or naming `backlog/<id>` while `execute/<id>` exists, the rule stands.

### Beside other sessions

- Each item is claimed when its turn comes, by `backlog-execute`, as today. Nothing is claimed while a question waits: a claim goes stale after 15 minutes, and
  a question may wait longer.
- An orchestrator run may start while a resolve session is live. The claim decides who gets an item, and the loser records `held`.

## Constraints

- The server writes no git and no item files. All of that is the session's.
- A subagent can start its own reviewer subagents but has no way to ask the user, which is why every question is asked by the main session first. Checked in a
  desktop session on 2026-12-27; the first task of Part 2 proves it again in a dashboard-started one, before anything is built on it. If it does not hold there,
  the main session runs `backlog-execute` itself, item after item; nothing else in this design changes.
- Skill changes reach nobody until they are pushed and `pnpm run plugin:sync` runs.

## My calls, not the user's

Everything above not marked as the user's is my call. The ones most worth checking:

1. The limit stops at 6.
2. A question left unanswered leaves its item parked, and the rest go on.
3. Items are finished one at a time, so four items take as long as four single runs.
4. No launch sheet: one press starts it, on the default model.
5. When no item counts as parked any more, there is no button, so leftover worktrees are then cleaned up with `/git-sync`.
6. A pull request with known review findings is offered, but only with green checks and only as the user's own answer. Findings that turn up after that answer
   are listed and marked as new, not asked about again.
7. A risky refused call can be run once after the user's yes, by the main session. A second refusal is final.
8. File-backed projects wait for a later version.

## Left to the builder

- Module, component and file names beyond those given; the tool's commands; the exact git calls; wording of hints and refusals within the meaning above.
- How each item's open or closed state is read for display. It only decorates, so it may degrade to "open": the session reads it fresh.
- Tests, with these cases required: the five cut-point shapes above, a parked branch that merged the target in, a new untracked file, an item whose run pull
  request was squash-merged, every `Item:` spelling above, opening with findings and no loop left, a run branch that is gone, a reused run-branch name with no
  pull request, a commit naming another item, a second press, two presses at once, an item parked again only over its leftovers, a pull request closed without
  merging, an unanswered question, a stale local base, a run file without `fixLoopLimit`, the four merged-then-parked shapes, an aborted run's extra reason
  line, more than four questions, a session that died half-way, a typed session beside a pressed one, a start whose outcome is unknown (the sixth launch in
  `test/agents/spawn-outcome.test.ts`), and a local and a remote `execute/<id>` that differ.
- Docs: `docs/subsystems/skills.md`, `api.md`, `board.md` and `invariants.md`, the matching `.claude/rules/` files, and the skill count in `CLAUDE.md`. #251
  closes with Part 2.
