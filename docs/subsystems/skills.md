# The skills

Eleven skills under `skills/` — nine backlog skills, `jira` and `pr-resolve` — two agents under `agents/`, and the CLIs beneath the skills. `skills/` is the
plugin's skill root. Each skill's `SKILL.md` says how it behaves; this doc keeps what another program, or a person at a terminal, depends on: what each skill
may touch, each CLI's exit codes, the files the tools write and the states the server or the client read from them.

## Mechanism

### The eleven

| skill                 | what it does                                                       | what it may write                                                                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backlog`             | prints the board                                                   | nothing                                                                                                                                                                                                                                         |
| `backlog-capture`     | files one new item                                                 | the item, and the store if the repo has none                                                                                                                                                                                                    |
| `backlog-groom`       | plans a bug, promotes an idea or refactor, or rejects              | items; under `--finish pr`, a commit, push and PR of the item's files, with auto-merge armed under `--auto-merge` and repaired under `--fix`                                                                                                  |
| `backlog-execute`     | works one groomed bug or task                                      | the working tree; under `--finish pr`, a worktree (its own, or the linked one it was started in), branch and PR, with auto-merge armed when its flags ask; on a tracker project the issue's claim, comment and `in-review` label, outside a run |
| `backlog-orchestrate` | drains the groomed queue, one worktree per item, reviewed          | worktrees and branches, the run file; merges into the run's base or keeps the branch; on a tracker project also pushes (the base, or the item's branch), claims and closes the issues, and in `pr` mode opens the run's one PR                  |
| `backlog-resolve`     | finishes what an ended run left parked, one item at a time         | each item's own PR; removes worktrees and branches after a yes; closes a landed issue                                                                                                                                                           |
| `backlog-retro`       | sweeps every run on the machine into a report and proposes items   | the retro home; items it files                                                                                                                                                                                                                  |
| `backlog-tick`        | one unit of work per scheduled tick, only when the project is idle | the tick home, an outcome comment; what its execute or groom writes; a dead tick's groom marker                                                                                                                                                 |
| `backlog-review`      | reviews a checkout's change against its base; offers to fix        | the review home; the fixes a person accepts, never committed                                                                                                                                                                                    |
| `pr-resolve`          | resolves a conflicting GitHub PR, unattended                       | a merge commit pushed to the PR's head, one PR comment, its own home                                                                                                                                                                            |
| `jira`                | reads and moves one Jira ticket                                    | Jira and a session link, through `/api`; on a Jira Run, `worktree` fetches, adds or fast-forwards a tree and its branch, and links `node_modules`                                                                                               |

**Orchestrate, `--merge-mode pr`** (tracker projects only) merges onto a run branch `backlog/run-<date>-<n>`. The run file's `base` is then the run branch and
`prTarget` is what `--base` named. The driver opens one pull request at the end, or after an abort; a run that merged nothing opens none, and `finish` deletes
its empty run branch; when no pull request can be opened, `reopen-merged` opens the merged items' issues again
([invariants](invariants.md#pr-mode-drains-onto-a-run-branch-and-opens-one-pr-per-run)).

**Execute's finish mode** is read from its trigger: `--finish in-place` (the default: no push, and no commit unless the prompt asks for one, as a board prompt
does) or `--finish pr` with `--base <ref>` (else the remote's default branch, else `main`). `pr` works in `.worktrees/execute-<id>` on `execute/<id>`, or in a
linked worktree it was started in, commits, has the diff reviewed, pushes that branch and opens a PR into the base. It never merges without `--auto`, never
pushes the base and never force-pushes. An unknown or doubled `--finish` stops execute. `--auto-merge` arms GitHub auto-merge on that PR, and `--fix`, only
beside it, repairs a red check or a base conflict; both are legal only beside `--finish pr`. `--low-risk-auto-merge` does so only when `tools/low-risk.mjs`
calls the diff low-risk, by the lists in that file. `--continue-from`, `--fix-rounds` and `--open-with-findings` finish an item a run parked; `backlog-resolve`
types them, and they are legal only beside `--finish pr` on a tracker project. Under an `[orchestrator-run` marker execute ignores the mode and all these flags:
the run owns git. Who may merge, commit and push:
[invariants](invariants.md#backlog-orchestrate-is-the-only-skill-that-merges-into-a-base-execute-and-groom-commit-and-push-only-in-pr-mode-and-may-arm-github-auto-merge).
The launch sheets append the finish and auto-merge flags, seeded from the settings `executeDefaultFinish`, `groomDefaultFinish`, `prAutoMergeDefault`,
`prFixDefault` and, for execute, `prLowRiskAutoMergeDefault`.

**What keeps an executed item from running twice.** On a tracker project an `in-place` execute outside a run posts the Outcome as a comment, puts `in-review` on
and releases its claim, never closing the issue; a `pr` one puts `in-review` on after its last push. The gates read an open issue with the label as `a PR is
open for this item` (the board and the server say `in review, but no open PR references this item` when none does), until the issue closes (a `Closes #<n>`
merge) or a `Refs #<n>` PR merges into the default branch and the label stops counting (#411). On a files project the guard of a `pr` execute in a new tree is
the name `execute/<id>` or `.worktrees/execute-<id>` (`an execute branch or worktree already holds this item`), until a person deletes a leftover; one that
reused a linked worktree leaves neither name, so nothing guards its item until the PR merges. An item a session is grooming or executing is gated too. On a
tracker project a hand claim silent for 15 minutes no longer gates; one a run or the board's session holds gates at any age, so a claim an ended run failed to
release is cleared by hand (`backlog.mjs start <n>`, then `stop <n> --abandon`).

**Groom** takes `--finish in-place|pr` too, with `--base <ref>`, `--auto-merge` beside `pr` and `--fix` beside `--auto-merge`. Under `pr` it works in
`.worktrees/groom-<id>` on `groom/<id>`, stages only the item's own files, commits, pushes and opens one PR, to which `--fix` rounds add commits. A groom with
nothing to commit opens none: on a tracker project a Reject or a plan with no spec, and on any project a groom that reached no verdict. `pr` is never used under
a `[backlog-tick]` marker. In place is the default: no push, and no commit unless the prompt asks for one, as a board prompt does. On a files project an item
therefore has to be committed before an orchestrator run can read it. A groom also writes `## Verify`, which execute answers line by line, and, on a bug, a
`Sibling search:` line, which execute and the reviewer run again; neither is part of groomed-ness. A groom that writes a plan gives it story points, one of `1,
2, 3, 5, 8, 13`, which gate only where a person sets a limit.

The board's grouped groom is marked in the prompt: `[backlog-group]` (the user may be away, so the session never asks) and `[backlog-group-finish]` (the user
answers in one round before the first claim).

### The CLIs

No tool under a skill's `tools/` imports anything from another skill's, from `server/` or from `shared/`: a rule two of them need is copied, and the copy names
its original.

| CLI (under `skills/<skill>/tools/`)   | writes                                                                                                                                                                                                                                                | exit codes                                                                                                                                                                                     |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backlog/backlog.mjs`                 | the store's files, `backlog/source.json` and the issue forms, `~/.backlog-manager/registry.json`; on a tracker project the issues, through the API                                                                                                    | `0`; `1` usage or refused; `2` no `.git`; `3` no store; `4` `plan-check` found gaps; `5` stack down; `6` no answer                                                                             |
| `backlog-orchestrate/orchestrate.mjs` | the run file and its sidecars, worktrees and branches, `info/exclude`; on a tracker project the claims, labels, comments and issue state, through the API, and a `pull --ff-only` of the base. The merge and the push are the driver's own Bash calls | `0`, `1`, `3`–`12`, below                                                                                                                                                                      |
| `backlog-tick/tick.mjs`               | the tick home; a tick-outcome comment on a tracker issue                                                                                                                                                                                              | `0` any verdict; `1` usage, or `forget` had nothing to clear or could not clear the shared record; `2` the tool failed; `3` `record` found another's lock; `10` `--peek` says `idle` or `busy` |
| `pr-resolve/pr-resolve.mjs`           | the pr-resolve home; removes its two worktrees                                                                                                                                                                                                        | `0`; `2` usage; `3` lock refused; anything else is a crash                                                                                                                                     |
| `pr-resolve/pr-merge.mjs`             | the merge job's home; on GitHub, through `gh`, squash merges and branch updates. No skill runs it                                                                                                                                                     | `0`; `1` a person is needed (a scheduled job's failure is the push); `2` usage                                                                                                                 |
| `backlog-resolve/resolve.mjs`         | the resolve-parked home; fetches through `carry.mjs`                                                                                                                                                                                                  | `0`; `1` git failed; `2` usage; `3` lock or run cannot be taken                                                                                                                                |
| `backlog-execute/carry.mjs`           | the tree `apply --into` names, remote-tracking refs                                                                                                                                                                                                   | `0`; `1` git failed; `2` usage; `4` applied with conflicts; `5` refused                                                                                                                        |
| `backlog-execute/low-risk.mjs`        | nothing but a `git fetch`                                                                                                                                                                                                                             | `0` either verdict; `2` usage                                                                                                                                                                  |
| `backlog-retro/retro.mjs`             | the retro home (`record` only)                                                                                                                                                                                                                        | `0`; `1` usage or bad input; `2` record exists; `3` no record yet                                                                                                                              |
| `backlog-review/review.mjs`           | the review home, the `--out` manifest and, on `merge`, the report and its lists                                                                                                                                                                       | `0` any verdict; `1` otherwise                                                                                                                                                                 |
| `jira/jira.mjs`                       | no file of its own; `draft`, `transition`, `assign`, `link` and `unlink` write through the API; `worktree` alone runs git, and writes the tree, `info/exclude` and a `node_modules` link                                                              | `0`; `1` usage; `2` 4xx; `3` 5xx or an unreadable answer; `4` git refused (`worktree`, which exits only `0`, `1` or `4`); `5` stack down; `6` no answer                                        |

`orchestrate.mjs`: `1` bad call, nothing recorded, though a `worktree` that was killed or could not finish its setup also exits `1` and may leave a tree; `3` no
run, or from `watch` a child that is still alive; `4` a run already holds the lock; `5` `verify` has nothing to verify with; `6` pause requested; `7` another
session drives this run; `8` the API is down and `9` it refused or did not answer in time (tracker projects); `10` stop requested; `11` an unapproved `## Done
when` command; `12` the child hit the Claude usage limit. `SKILL.md` carries the reaction to each.

`api-call.mjs` is one HTTP request, run by `orchestrate.mjs` as a child; its codes are private to that pair. `backlog.mjs pr-stamp` prints the
[origin stamp](#the-pr-origin-stamp).

**Which mode.** `backlog.mjs` and `orchestrate.mjs` read the committed `backlog/source.json`: no marker or `files` means item files and no HTTP request,
`import` aside, which moves the items through the API; `github` means every item command goes through `http://127.0.0.1:${BM_API_PORT || 4322}`, which holds
`BM_GITHUB_TOKEN`; anything else is exit `1`, never a fallback ([invariants](invariants.md#backlogmjs-in-a-tracker-project-needs-the-stack-up)). Nothing is
queued offline. In tracker mode `init` creates no directories, `new` needs `--body <file>`, `move` takes `--outcome <file>` as the closing comment (both flags
are refused in files mode), and `orchestrate.mjs` takes bare issue numbers as ids. `heartbeat`, `abort`, `comment`, `body`, `review`, `plan-review` and `unhold`
exist only there; `import` exists only in files mode. `stop <id> --abandon` is how a files marker is dropped, and `abort` releases a claim this machine's own
dead session left.

`BM_MACHINE_NAME`, else `<user>@<host>`, is the machine a claim and a tick outcome name (an origin stamp takes the variable alone). On a public repository the
claim and outcome comments publish that string, so set the variable. It does not cover the session: a claim made with no `CLAUDE_CODE_SESSION_ID` still names it
`<user>@<host>`.

Every program a tool starts has a limit, and a call that hit it is no answer, never a "no". A SKILL.md that calls a verb bounded at 300 s asks for
`timeout: 600000`.

#### Groom drift: the anchor, `drift`, the marker and the mark (#322)

A plan is written against one commit and executed against a later one.

- **The anchor.** `backlog.mjs new` stamps `groomed-at: <HEAD sha>` into a bug's or task's frontmatter, or a `<!-- bm:groomed-at <sha> -->` footer on the last
  line of an issue's body; a groom re-stamps it (an abandoned one, an execute, an idea or a refactor never), and `import` carries it over. A repository with no
  commits writes none.
- **`backlog.mjs drift <id>`** derives per call which files the plan names changed since the anchor: `none`, `drifted` or `unknown`. `orchestrate.mjs plan`
  shows it, and it is never a verdict.
- **What counts as a section.** The board, the tick, the gate and `drift` read an item's sections alike: from a `## ` heading, in any case, to the next one.
  A `## ` line inside a code fence or a list item is content, so a quoted item template grooms nothing (#1045); a `bm:groomed-at` line is not.
- **The marker.** When a plan no longer holds, execute changes no code and writes an Outcome whose first line is exactly `Plan no longer holds: <what broke>`.
- **The mark.** `orchestrate.mjs` reads that line and files `{ planHash, detail, runId, at }` in the project's `stale-plans.json` beside the run file. The
  orchestrator's gate reads the item `ungroomed` while the plan's hash matches, so a re-groom clears it.

#### The PR origin stamp

A PR a backlog-manager skill opens ends its body with one hidden line when the session is known, so the board's PR card can link to it (the server parses the
line in `server/src/tracker/pulls.query.ts`):

```
<!-- backlog-manager:origin session=<id> [machine=<name>] [item=<id>:<session>…] -->
```

`backlog.mjs pr-stamp [--item <id>:<session>]…` prints it from `CLAUDE_CODE_SESSION_ID` and `BM_MACHINE_NAME` alone; with no usable session it prints nothing
and exits `0`, and a malformed `--item` is exit `1`. A stamp never blocks a PR. An orchestrator run's one PR also carries an `item=` per item it merged. A PR
body is public once the repo is, so the line holds opaque ids and a short machine label, never a URL or `user@host`; the links are built by the reader. Set
`BM_MACHINE_NAME` on each machine, in its shell and its board's `.env`, to the name the board knows that machine by
([remote-machine.md](../workflows/remote-machine.md)).

### `backlog-tick`

A dashboard job fires the skill on a schedule. Every firing asks `tick.mjs decide` whether there is a unit of work and the project is idle, does what the
verdict says, and after an `execute` or a `groom` reports `record`.

`decide` prints one JSON line: `execute <id>` (the next ready bug or task), `groom <id>` (a bug's fix, or a refactor promoted to a task), `recover` (a stale
lock was claimed), `busy` or `idle`, each with its reason. Execute wins over groom. What counts as busy:
[invariants](invariants.md#a-tick-does-one-unit-only-when-idle-and-never-executes-a-plan-that-awaits-review).

| limit                    | flag           | `tick.json` (Runs › Settings) | default |
| ------------------------ | -------------- | ----------------------------- | ------- |
| open `execute/*` PRs     | `--max-prs`    | `maxPrs`                      | 2       |
| plans awaiting review    | `--max-plans`  | `maxPlans`                    | 3       |
| five-hour usage, percent | `--max-usage`  | `maxUsage`                    | off     |
| largest item, in points  | `--max-points` | `maxPoints`                   | off     |
| low-risk auto-merge      | none           | `lowRiskAutoMerge`            | off     |
| failures in a row        | none           | `haltAfter`                   | 3       |

A flag wins over `tick.json`. With `lowRiskAutoMerge` on, `decide` appends `--low-risk-auto-merge` to an execute's arguments. The points limit holds back larger
and unscored items from execute alone; grooming goes on. No execute is offered while the base is not a local branch. Low-risk auto-merge also needs a lock TTL
of 180 minutes or more. `--dry-run` writes nothing. `--peek` is the scheduler's pre-spawn gate: no lock, no claim of a stale one and no `state.json`, exit `10`
for `idle` or `busy`, and it must repeat every `decide` flag the job's prompt carries. The usage cap fails open: with no reading it holds nothing back. A
tracker project is `idle` while the stack is down, while the server's poller has no row for it, has not read its repo, reports an access other than `ok` or
holds no item of it; any project is `idle` while a usage-limit hold is in force on the account the tick runs on, or one that names no account. `status` prints
the breaker and the caps (`--json`: `breaker` and `caps`); a halt ends with a Reset on Runs › Ticks, a higher `haltAfter` or a later `ok`.

**A tracker failure is published on the issue, so every machine skips it.** `record … failed` with a content hash, and the recovery of a tick killed at its
timeout, post a `<!-- bm:tick-outcome -->` comment (a fenced `{ v: 1, outcome, kind, hash?, reason, host, at }` and a line of prose); the server puts the newest
trusted one on the row as `tickOutcome`, and `forget` posts `forgotten` over a shared `failed`. A failure that the API being down or restarted under the tick
explains is recorded by `record` as `released` instead, once in a row, so the item is offered again; a killed tick's recovery publishes nothing then.

**What a tick may not do.** A tick never merges (its execute with low-risk auto-merge on may arm GitHub's), commits a groom, promotes an idea, rejects or asks a
question. A groom it runs marks the plan `plan-review`, and nothing executes it until a person removes the mark, except a plan for a tracker issue that a repo
writer filed (`filedByUs`), which carries no mark; such an own item is groomed only while execute is not capped. Neither an outsider's issue nobody vetted
(`unvetted`) nor an item a run stopped for a person (`hold`) is executed; an ungroomed one can still be groomed ([plan
review](invariants.md#a-tick-does-one-unit-only-when-idle-and-never-executes-a-plan-that-awaits-review),
[outsiders](invariants.md#an-outsiders-tracker-issue-is-executable-only-while-its-body-matches-a-pin-a-groom-of-ours-wrote),
[hold](invariants.md#an-item-a-run-stopped-for-a-person-is-held-until-the-user-clears-it)).

**State** is `~/.backlog-manager/tick/<project-key>/` (`$BM_TICK_HOME`): `lock`; `last-decide.json`, the caps of the last `decide` that took a unit or found
nothing to do (`--peek` writes it too); and `state.json`, each item the tick failed on, by content hash, skipped, for that kind of unit, until it changes or a
person runs `forget` (a failed groom holds back execute too), and `recent`, the last results the breaker counts. `decide` refuses a linked worktree; `record`,
`status` and `forget` follow one to the main checkout. The server reads the files and writes none
([invariants](invariants.md#backlog-managertick-has-exactly-one-writer-and-the-tick-never-writes-run-state)).

### `pr-resolve`

The board's Resolve conflicts spawns `/backlog-manager:pr-resolve <owner>/<repo>#<N>` headless in the repo's main checkout; a terminal can run the same trigger.
It never asks. In a detached worktree at the PR's head (`.worktrees/pr-resolve-<N>`, and `-base` for comparing a failed check) it merges the base, resolves only
mechanical hunks and proves the merge with the project's checks; one judgment hunk, or a check failure the merge added, stops the whole resolve with nothing
pushed. It commits and pushes the PR's own head, never forced and never into a base. Every exit after the lock removes its trees, writes the outcome, posts one
PR comment and ends on `pr-resolve: pushed`, `pr-resolve: up to date — nothing pushed` or `pr-resolve: stopped — <reason>`. A stop before the lock is taken
posts no comment, and writes an outcome once the PR has been read; a lock stop writes none.

State is `~/.backlog-manager/pr-resolve/` (`$BM_PR_RESOLVE_HOME`): one `<owner>__<repo>__<N>.json` per PR (`{ sessionId, outcome, reason, fromSha, headSha, at
}`) and a lock per PR under `locks/`. An outcome older than 30 days is pruned by a later write. The server reads both and writes neither
([invariants](invariants.md#backlog-managerpr-resolve-has-exactly-one-writer-and-the-server-only-reads-it)).

### `backlog-resolve`

The board's Resolve parked on an ended run of this machine spawns `/backlog-manager:backlog-resolve --run <runId>` headless with remote control on, because it
asks questions; a terminal can run the same trigger. Tracker projects only, one session per project. It checks every parked item without changing anything, asks
in one round before any work, then finishes one item at a time, each in its own subagent that runs `backlog-execute` into the item's own PR; an item the check
settles (closed, a pull request already open, held elsewhere, already on the target, or left for the person) gets no subagent, and the session closes the issue
of one already on the target. Beyond a fetch, its own git writes are the clean-up alone, after a yes: `git worktree remove` without `--force` and `git branch
-d`. It merges nothing, and never writes the run file.

State is `~/.backlog-manager/resolve-parked/<encodeURIComponent(main checkout)>/` (`$BM_RESOLVE_PARKED_HOME`): one `<runId>.json` per run
(`{ project, runId, sessionId, startedAt, updatedAt, questions, items }`, an item being `{ id, state, note, pr, loop, loops, at }`) and one `lock`. An item's
`state` is `checking`, `asks`, `working`, `pr-open`, `closed`, `held` or `left`. The server reads both and writes neither.

**What a dashboard-started session may do** (checked 2026-12-27, headless, permission mode `auto`, remote control on): a subagent can start its own subagent and
has no `AskUserQuestion`, so only the main session asks. A question nobody answers in the dashboard's window (10 minutes by default) comes back as a refused
call, as do the session's later questions until the user replies, and so does one waiting when the dashboard stops. Each of these means there is no answer. The
refusals' wording was read from the dashboard's `server/lib/pending.ts`; the rest was seen in the session.

### `agents/`

`backlog-reviewer.md` and `backlog-finding-checker.md`, both read-only, published because `PUBLISHED_PATHS` (`scripts/sync-plugin.mjs`) names `agents`. The
reviewer takes one file group of the manifest `review.mjs scope` wrote, for orchestrate, execute's `pr` mode, `/backlog-review` and a Jira Execute Run with
`review` on (`skills/backlog-review/references/procedure.md`, `skills/jira/references/review.md`); `review.mjs merge` parses its report. The checker confirms or
refutes one finding or one `[risk]` clean claim.

## Interfaces

Each home has one writer:

- **The registry**: `backlog.mjs`.
- **Each files project's store**: the skills, one Markdown file per item.
- **The run file**: `orchestrate.mjs`; the API reads it. The server's control file for a run travels the other way, server to tool, as `settings/tick.json`,
  `settings/review.json`, `settings/headless.json` and `settings/pr-merge.json` do; it holds either a pause or a stop.
- **The retro home** `~/.backlog-manager/retro/` (`$BM_RETRO_HOME`): `retro.mjs record`, which refuses to overwrite a record. The server does not read it.
- **The tick home** (`$BM_TICK_HOME`): `tick.mjs`. The server's one write for it is `settings/tick.json`, which `decide` and `status` read.
- **The pr-resolve home**: `pr-resolve.mjs`.
- **The merge job's home** `~/.backlog-manager/pr-merge/` (`$BM_PR_MERGE_HOME`): `pr-merge.mjs`, which writes `state.json` and `log.jsonl` and holds `lock`
  while it runs. Its settings, `settings/pr-merge.json` (`$BM_PR_MERGE_FILE`), it only reads.
- **The resolve-parked home**: `resolve.mjs`.
- **The review home** `~/.backlog-manager/reviews/` (`$BM_REVIEW_HOME`): `review.mjs`. The server neither reads nor writes it.

A session runs the copy of a skill installed from the pushed `HEAD`: [workflows/publishing.md](../workflows/publishing.md).

## Invariants

The rules the tools enforce are in [invariants.md](invariants.md), and each skill's `SKILL.md` is the authority on how it behaves.

<!-- docs-sync:
  sources:
    - skills
    - agents
  kind: subsystem
  verified: 336aaafea17d20daf3bc1f8eef3b6bb1ef5cd490
-->
