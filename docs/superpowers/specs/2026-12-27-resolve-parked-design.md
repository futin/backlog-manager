# Resolve parked items, and a fix-loop limit you can set — design

## Intent

An orchestrator run over ten or more items usually ends with two or three parked. Today a person opens a new session per item, pastes the issue number in and
finds out alone what went wrong and what is still usable. The user wants one button on the ended run that checks every parked item, asks what only they can
answer, and turns each item into its own pull request, reusing the work that is already there.

The user also wants control over how many fix loops an item gets: "2 is by default and user has no way to change it currently".

**What the runs show** (this machine, 104 runs, 39 parks). Since 2026-12-23, outside aborted runs, 14 items parked: 7 over a refused call, 5 with both fix loops
spent, 1 over flaky tests, 1 over an incomplete review. Since 2026-11-15, 10 items that used two loops merged and 5 parked, so a third loop may be worth
having. Rescues by hand sometimes redo the work: futin/backlog-manager#959 and claude-agents-dashboard's 904 were both written without using the parked branch.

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

- **Setting:** "Fix loops per item" in Runs › Settings, Orchestrator card, stored per browser like merge mode. Mock:
  [fix-loop-setting.png](2026-12-27-resolve-parked-mockups/fix-loop-setting.png).
- **Override:** the same stepper in the Orchestrate sheet's modes step, starting at the setting. It has no mock; it follows the sheet's existing mode rows.
- **Absent** means 2 at every hop, and the default appends nothing to the prompt, so a default launch is unchanged. **Present and invalid** is a 400 from the
  server and exit `1` from `init`, nothing written.
- **Resume** keeps the run file's value. A run file without the field reads as 2.
- **The skill reads the limit from the run file.** Every place in `backlog-orchestrate` that states the ceiling as the literal 2 now names the recorded limit:
  `SKILL.md` §7 and §8, `references/check-failures.md` and `references/merge-failures.md`. The count stays in `fixLoops`, still written only by `stage
  --fix-loop`.
- **Run detail** shows an item's loops as "2 of 4".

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
- The mocks use a real run (`run-20261223-134153`), but their after-press states and pull request numbers are invented.
- The Attention section stays last in the detail, unchanged.

**When it shows:** the run ended (`done`, `failed` or `aborted`), it ran on this machine, and at least one item is still parked and still open. Items closed
since stay in the block as "closed since", muted, and count for nothing. When every parked item is closed, there is no button and no marker. If an item parked
in several runs, only the newest one counts it.

**"What will happen" is a hint, not a promise.** The reason is free text; only the attention kind, `fixLoops`, `verification` and the saved refused calls are
structured. The hint comes from those, and falls back to "will look into it". The session decides from what it finds.

### The press

`POST /api/agents/dispatch-resolve-parked` with `{ project, runId }`. It follows "Resolve conflicts" (`server/src/agents/pr-resolve.*`): the server composes the
trigger from the run it reads itself, holds an in-memory reservation, and starts one session without a launch sheet. Unlike that feature, the session starts
with remote control **on**, because it has to ask questions.

Refused, with a sentence the button can show: a malformed body (400); an unknown run (404); a run that has not ended, a live or starting run in the same
project, a resolve session already live in the same project, no open parked item left, or sync switched off for the repo (409); the dashboard gate's own answers
(409, or 502 when it is unreachable).

`GET /api/agents/resolve-parked` is what the block and the marker poll: always 200, one entry per ended run with parked items, holding the live session if any
and each item's state.

**Where progress lives.** The skill's tool writes one file per run under `~/.backlog-manager/resolve-parked/`, keyed by project and run id: the session id, and
per item a state, a one-line note, the pull request URL and the current fix loop. The server only reads it. The finished run file is never written: the next
run's `init` archives it, and it is the record of what the run did.

Item states: `checking`, `asks`, `working`, `pr-open`, `closed`, `held` (another session has it), `left` (stays parked, with why).

### The session

A new skill, `backlog-resolve`, started as `/backlog-manager:backlog-resolve --run <runId>` and also usable by hand. It runs in the project's main checkout and
writes nothing there.

**1. Check every item, changing nothing.** Fresh reads each time: the item or issue, its claim, the parked branch and worktree, the run's records.

| What the check finds | What happens | Asks? |
| --- | --- | --- |
| Item already closed | Recorded `closed` | Once for all: remove their worktrees and branches? |
| A pull request is already open for it | Recorded `pr-open` with its link | No |
| Another session holds the claim | Recorded `held`, left alone | No |
| Parked over a refused call | Reads the call. Harmless: goes on, and the pull request names the call | Only when the call looks risky |
| Checks were red or flaky | Runs them again on the continued work; red ones become fix loops | No |
| The item's session died or ran out of time | Continues from what is there. This session has no time cap of its own | No |
| Fix loops spent, checks still red | More loops, or leave it parked | Yes |
| Fix loops spent, only review findings left | More loops, open the pull request with the findings listed, or leave it | Yes |
| The old work conflicts with today's code | Mechanical conflicts are resolved. Otherwise: redo on today's code with the old work as reference, or leave it | Only when not mechanical |
| It needs code from the run's own pull request, which is not merged yet | Leave it until that merges, or redo it without that code | Yes |
| No checks to run, branch or worktree missing, or anything unclear | Says what it found and offers the sensible ways on | Yes |

"Looks risky" means the call, or what the item would need it for, could change something outside the item's own worktree: deleting, publishing, credentials,
other repos, settings. When unsure, ask.

**2. Ask everything in one round**, through `AskUserQuestion`. Items with the same problem share a question ("290 and 300 both used their 2 fix loops. Allow
more?"). Each question names the item, says what was found and puts the recommended answer first. For more loops, the offers are the run's own limit again, or a
larger number up to 6.

**A question nobody answers does not block the rest.** The dashboard holds a question for a limited time (10 minutes by default). When it comes back unanswered,
those items are recorded `left` with "needs your answer", and the others are finished. Pressing the button again asks again.

**3. Finish the items one at a time**, each in its own subagent, which runs `backlog-execute <id> --finish pr --base <target>` with the two new flags below.
`<target>` is the branch the run was meant for: `prTarget` for a run in PR mode, else its `base`. One at a time because the project's checks share one machine,
and load is what made the tests flaky in the measured case. A failed item is recorded `left` with its reason, and the session moves on.

**4. Report**: one line per item, with each pull request's link.

### What `backlog-execute` learns

Two flags, legal only beside `--finish pr`, refused by name otherwise, like the other flags there:

- **`--continue-from <branch>`** starts from parked work instead of from nothing. Its worktree and branch are the usual `.worktrees/execute-<id>` and
  `execute/<id>`, cut from `<base>`. The item's own change is brought in as **one commit** with the usual subject and `Execute-Base:` line, so a later takeover
  on another machine still accepts the branch. From there it is the existing takeover rule (`references/pr-mode.md` §3, step 4): run the item's checks; green
  skips the build and goes to a full review, red continues the work from here. The pull request says which branch and commit it continued from.
- **`--fix-rounds <n>`**, 1 to 6, replaces the fixed two rounds of §7. Absent means two.

**The item's own change** is what the parked worktree holds beyond the point the item was cut from, **including edits never committed**: a refused-call park
happens before the orchestrator commits, so finished work often sits uncommitted. It is read without touching the parked worktree, its index or its branch.

The cut point is the later of two merge-bases: the parked branch with the run branch, and the parked branch with the target. Neither is enough alone. Checked on
the real run:

| Item | Shape | Own commits | Commits over `main` |
| --- | --- | --- | --- |
| 290 | cut from the run branch | 6 | 8 |
| 300 | cut from the run branch after other items merged into it | 3 | 7 |
| 301 | later moved onto newer `main` | 2 | 2; the run branch alone would say 4 |

When the run branch is gone, `refs/pull/<n>/head` of the run's pull request still holds the same commit (checked for audit-manager's 329). When neither can be
read, the item is a question, not a guess.

**A second press continues the first.** If an earlier resolve left `execute/<id>`, that is the work to continue, in its own tree. This lifts the "already
exists: stop" rule only for the branch named in `--continue-from`; without the flag the rule stands.

### Beside other sessions

- Each item is claimed when its turn comes, by `backlog-execute`, as today. Nothing is claimed while a question waits: a claim goes stale after 15 minutes, and
  a question may wait longer.
- An orchestrator run may start while a resolve session is live. The claim decides who gets an item, and the loser records `held`.

## Constraints

- The server writes no git and no item files. All of that is the session's.
- A subagent can start its own reviewer subagents but has no way to ask the user, which is why every question is asked by the main session first. Checked in a
  desktop session on 2026-12-27; the first task of Part 2 proves it again in a dashboard-started one, before anything is built on it.
- Works for tracker and file-backed projects alike, since `backlog-execute --finish pr` does.
- Skill changes reach nobody until they are pushed and `pnpm run plugin:sync` runs.

## My calls, not the user's

Everything above not marked as the user's is my call. The ones most worth checking:

1. The limit stops at 6.
2. A question left unanswered leaves its item parked, and the rest go on.
3. Items are finished one at a time, so four items take as long as four single runs.
4. No launch sheet: one press starts it, on the default model.
5. When every parked item is closed, there is no button, so leftover worktrees are then cleaned up with `/git-sync`.
6. Opening a pull request with known review findings is offered, but only with green checks and only as an answer the user gives.

## Left to the builder

- Module, component and file names beyond those given; the tool's commands; the exact git calls; wording of hints and refusals within the meaning above.
- How each item's open or closed state is read for display. It only decorates, so it may degrade to "open": the session reads it fresh.
- Tests, with these cases required: the three cut-point shapes above, an uncommitted-only park, a missing run branch, a second press, two presses at once, an
  unanswered question, and a run file without `fixLoopLimit`.
- Docs: `docs/subsystems/skills.md`, `api.md`, `board.md` and `invariants.md`, the matching `.claude/rules/` files, and the skill count in `CLAUDE.md`. #251
  closes with Part 2.
