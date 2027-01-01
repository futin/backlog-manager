# PR merge — merge what can be merged, by rules the board holds

Date: 2027-01-01. Status: draft, awaiting approval. Figures were read from GitHub on that date. Mocks: `mocks/2027-01-01-pr-merge/index.html`.

## Intent

Merging PRs is most of the user's manual work now: several hundred merged in the two weeks to 2027-01-01, across all repos. Nothing tells them when a PR is
stuck. A script runs every 20 minutes, goes project by project, merges what can be merged, updates what is behind, leaves the rest for the next run, and pushes
to the phone when PRs need a person. What it may do is set on GitHub › Settings; what it did is shown on GitHub › PRs.

**Goals**: no manual merge for an ordinary PR; a push when PRs need a person; a log of what was merged; no Claude session and no tokens.
**Non-goals** (first version): starting `pr-resolve` on a conflict, fixing red CI, a Run now button on the board, GitLab, the changelog.
**Anti-goals**: merging a PR whose checks really failed; merging under a session that is still pushing; the same push every 20 minutes.

## Approaches

| Approach | Trade-off |
|---|---|
| **Script in this repo, fired by a dashboard Routine (picked)** | Next to `pr-resolve` and the PRs page, tested in CI, works while the stack is down |
| Script in a repo of its own | Independent, but a second home for PR rules |
| Timer in the Nest server | Stops with Docker, and the server has no PR timer on purpose |

GitHub's own auto-merge does not replace it: it never updates a PR that is behind, and it is off on the private repos.

## Shape

- `skills/pr-resolve/tools/pr-merge.mjs`, with its rules as pure functions in `pr-merge-lib.mjs`. No new skill and no new published path. Not
  named "sweep": here that word is the GitHub sync (`client/src/lib/sweep.ts`).
- **It is the one tool here that merges and is not `backlog-orchestrate`**, so the rule "`backlog-orchestrate` is the only skill that merges into a base" gets
  its second half in the same commit (`.claude/rules/skills.md` and `docs/subsystems/invariants.md`): no skill runs `pr-merge.mjs` and no
  session may; a schedule or a person starts it, and it squash-merges on GitHub only, under the rules the user set. The headline stays true of skills.
- It calls GitHub through `gh` with the user's sign-in, never through the board's API. It touches no checkout and runs no git.
- The job is `~/.claude/routines/jobs/pr-merge.md`: `run: shell`, no `foreach`, cron `7,27,47 * * * *` (off the hour, when `pull-all` runs), `timeout: 10m`. The
  cadence lives there and nowhere else. It runs the installed plugin's copy, resolved from `installed_plugins.json` as the tick job's `when:` line does.
- The script does not care who starts it: the Routine, a person in a terminal, or another scheduler. It reads the same settings each time. Two flags:
  `--dry-run` prints the decisions, changes nothing and writes nothing, and works while the switch is off; `--every <minutes>` is how a scheduler says how often
  it calls (the job passes `--every 20`), so the board can tell a schedule that stopped from a person who runs it now and then. A dry run may name repos
  (`--dry-run owner/name …`) and then reads those instead of the list in Settings, which is how it can be tried before any repo is picked.
- It is synchronous like `pr-resolve.mjs`: one repo after the other, each `gh` call bounded at 30 s. After 8 minutes it starts no further call and finishes,
  under the job's own 10; what it did not reach keeps its state and waits for the next run.
- **One run at a time**, by a lock in `pr-merge/` taken with `pr-resolve-lib.mjs`'s `takeLock`, which gains an optional age limit; its own three hours stay the
  default. The run passes a random id of its own where a resolve passes its session's, and releases the lock however it ends. A second run prints `another run
  is going`, exits `0` and writes nothing. A lock older than 15 minutes is a killed run's and is taken over. A run that finds the switch off takes the lock too,
  since it writes the state; a dry run takes none.

| File under `~/.backlog-manager/` | Holds | One writer |
|---|---|---|
| `settings/pr-merge.json` | the configuration | the server |
| `pr-merge/state.json` | last run, last scheduled call and its interval, PRs that need a person and since when, which were pushed, refused writes, failed reads in a row per repo and for the settings file, merges sent whose outcome is not known yet (`unsettled`), the last `seq` | the script |
| `pr-merge/log.jsonl` | the log, newest 2,000 entries, each with its `seq` | the script |

The next `seq` is one above the larger of the state's and the log's. With neither file it starts at the current epoch second, so a log that was deleted and
started over still numbers above what a device has stored.

A state file the script cannot parse is renamed to `state.json.bad-<epoch ms>` and a fresh one is used, so the run goes on: the cost is one repeated log line
and push per PR that needs a person, against a merge job that stops without a word. A log line that does not parse is skipped and dropped at the next write.
Neither counts as a failed read.

Every write is a temp file plus a rename. This is the split `tick.json` and the tick home already have, and the compose mounts already allow it.

## Settings (GitHub › Settings)

A `PR merge rules` card beside Sync, mock section "Settings: rules only". It has the shape of `Backlog tick`: rules a run follows, no log, no last run, and
**nothing that starts a run or sets a schedule**. The first row says so, because a card called "Scheduled merge" promised a schedule it does not set (the user,
2027-01-01). A run starts from a scheduled job, as a tick does, from Run now on the dashboard's Routines page, or from a terminal.

| Row | Key | Default | Meaning |
|---|---|---|---|
| Allow merging | `enabled` | off | whether a run may act, whoever starts it |
| Repos | `repos` | none | a pressed button per registered GitHub repo that takes part |
| Merge without CI | `mergeUnstarted` | off | on a private repo, merge when the only failures are jobs GitHub did not start |
| Wait after a push | `quietMinutes` | 30 (15, 30, 60, 120) | leave a PR alone this long after its last push |
| Notify at | `limit` | 3 (1–10) | the run fails when this many PRs need a person, over all repos |
| Notify after | `stuckHours` | 24 (6, 12, 24, 48) | the run also fails for a single PR that has needed a person this long |

**Off** means the script reads the setting, prints `off in Settings`, exits `0` and does nothing on GitHub. It still records that the schedule called it, so
turning the switch on again does not show `not running`. So the user can stop all merging from the phone, without finding and disabling the schedule. While off,
the card shows only the switch: the rows below are hidden, and their values are kept.
The switch also stops a run that is going: the file is read again before every write to GitHub, and nothing more is written once it says off or cannot be read,
nor in a repo that has left the list. What was not done stays as it was, and the run says on stdout that it stopped.
`mergeUnstarted` is read again there too: turned off during a run, a merge that rests on GitHub not having started the jobs is not sent. That PR is left for the
next run to judge, with no log line, and the run goes on with the others. Turned on during a run, it changes nothing in that run.

No file means off: a fresh machine merges nothing. A file that cannot be read merges nothing either, is never replaced, and disables the card with its reason,
as `tick.json` does. `POST /api/pr-merge/config` takes any subset of the keys, behind `SameOriginPostGuard`. A value outside its set is a `400` naming the key,
and a file that cannot be read is a `409` with nothing written. The routes live in a module of their own, `server/src/pr-merge/`.

**Which repos.** Two `owner/name` strings equal without case are one repo: the list holds it once, in the spelling first met (a repo already stored keeps its
stored spelling), and every compare and lookup ignores case, in the script and on the server. The owner may hold an underscore.

The list holds `owner/name`, and the script goes by it alone: it reads neither the registry nor the database, so it works while the stack is
down. The card offers the GitHub repos of the registered projects, and the server takes only those, or one already on the list. A repo on the list that is no
longer registered stays drawn, pressed, until the user takes it off, and the script goes on covering it until then. A repo's Sync interval, `off` included,
does not apply: that rule is about writes asked of this server, and this list is the user's own word per repo.

**Copy.** The steppers step through the set of their row. The band's sub-line becomes `how often this machine asks GitHub about each repo, and what a PR merge
run may do`. Hints, as in the mock: Allow merging `These rules do not start anything. A run of pr-merge, from a scheduled job or by hand, follows them. While
this is off, a run changes nothing.`; Repos `A run merges green PRs here, and updates one that is behind. A hold label keeps a PR back.`; Merge without CI
`On private repos, when GitHub does not start the jobs.`; Wait after a push `Merges only once nobody has pushed for this long, so a session can finish.`;
Notify at `A run fails when this many PRs need you. A Routine sends that to your phone.`; Notify after `A run also fails when one PR has needed you this long.`

## Merge log (GitHub › PRs)

The log is for checking what happened, not for reading every day, so it opens from a button and is not a layout: List and Cards stay the two layouts. Chosen by
the user on 2027-01-01 over a section under the list, a third view and a page of its own.

**The button.** A `Merge log` chip in the band, left of Refresh. On a phone both chips sit on the line above the layout switch. It carries one pill at most:

| Pill | When |
|---|---|
| `not running` (amber) | the last run that passed `--every` is more than three intervals old (at exactly three it is not), so the schedule stopped; it wins over a count. A run by hand never causes it |
| `N new` (red) | entries newer than the last seen one, at least one of them `needs you` or `not read` |
| `N new` (neutral) | entries newer than the last seen one, none of them asking for a person |

While the switch is off, or the settings file cannot be read, there is no button: the page is as it is today. The log is kept and comes back with the switch. On
but never run, the button has no pill.

**The modal.** `ui/Modal`'s single shape, which makes this its fifth composer, and the second of that shape: a design change its header asks to have recorded,
in the same commit. The head says `last run <time> · N repos`, or `never run` with one line in the body: `No run yet. A run starts from a scheduled job running
pr-merge, or by hand.` `never run` is only an empty log with no finished run. A run appends its lines as it writes and records itself at its end, so there can
be lines with no finished run: they are drawn, and the head says `no finished run on record`.

- One row per event, newest first: time, outcome, repo, PR number, title, and the reason under it. On a phone a row
  stacks instead of scrolling sideways, and a long repo name is cut with an ellipsis.
- Outcomes: `merged` (reason `merged without CI` where that applies), `updated` (`was behind <base>`), `needs you` (the reason, or GitHub's sentence when it
  refused a write) and
  `not read` (a repo that could not be read: amber, no PR number, `Could not read this repo` for a title, GitHub's sentence as the reason). `needs you` and `not
  read` are logged once, when they start. A run that did nothing logs nothing.
- **Filters**: outcome, a `Segmented` with a count per option (All, Needs you, Merged, Updated), and repo, a `Select` of the repos in the log. They combine, and
  the counts follow the repo. `Not read` is offered only when the log holds one. Filters start at `All` on every opening. No match says
  `Nothing in the log matches.`
- **Stats**, three figures under the filters: `needs you` (PRs that need a person now, from the last run, naming the longest-waiting one; red above zero),
  `last 24 h` and `last 7 days` (merged, with updated under it). They follow the repo filter and not the outcome filter, which would only zero them. The
  three stay side by side on a phone. The mock's first figure counts log lines and names the newest; build what this says instead. It also draws no `not read`.
- The PR number links to the PR on GitHub, in a new tab.
- 20 rows are drawn. With more matches, `Load more` under them adds 20 and says `20 of 283`. Changing a filter goes back to 20.
- **A filter change moves nothing but the rows** (asked for by the user on 2027-01-01). The shell centres a panel as tall as its content, so it would jump on
  every switch. This modal has a fixed height instead (820 px, or the screen less 48 px), a reserved scrollbar gutter, fixed column widths and the repo picker
  first, so its place does not depend on the counts. On a desktop the filters stay in view while the list scrolls. A change scrolls the list to its top. The
  height is an option of `ui/Modal`; the other composers keep theirs, Jira Detail included, though the mock's rule names every single-shape modal.
- A merge the user makes by hand is not in this log: it says what the script did.

**Last seen** follows the What's new drawer (ui-kit `dotState` and `useWhatsNew`), so both markers behave alike:

- Every log entry has a number that only grows (`seq`). The newest one seen is kept per device in `localStorage`, `backlog-manager.merge-log-last-seen`.
- The first visit on a device stores the newest entry, so a fresh browser does not call the whole log new. A device that read an empty, readable log has seen
  0, so the first entries written after that count as new.
- Opening the modal stores the newest entry and clears the count. The stored number never goes down. Storage that throws falls back to memory.
- Beyond What's new: the modal keeps the number it opened with, and draws the newer entries first under `New since you last looked`, then `Earlier`, until it
  closes. An entry that arrives while it is open joins the new ones and counts as seen.

`GET /api/pr-merge?since=<seq>` answers the configuration, the last run, the last scheduled call with its interval (the page decides `not running` by its own
clock), the newest `seq` and how many entries are newer than `since`, split by whether they need a person. The page reads it on the PR poll's own clock. `GET
/api/pr-merge/log` answers the whole log and the PRs that need a person now (repo, number, title, reason, since), and is read only while the modal is open. A
state or log file that cannot be read answers as never run, with the reason, which the modal shows in place of its one line, and a log line that does not parse
is skipped. A third route, `GET /api/pr-merge/repos`, gives the card the registered GitHub repos: finding them starts git once per project, which the poll must
not do.

## Rules

**Which PRs.** Open, authored by the signed-in account, head in the same repo, not a draft, base is the default branch, no `hold` label. Others are ignored and
never counted. That takes in every PR a session opened for the user, a ticked execute's too, whatever `Auto-merge low-risk PRs` says: that switch is about
GitHub's auto-merge on the day the PR opens, and this is the user's wider yes. One kind is the exception, in the table: a PR whose body has an `## Open
findings` heading was opened with known review findings and waits for a person (`backlog-execute`'s `--open-with-findings`).

**Each PR gets one verdict, the first that matches:**

| Verdict | When | Action |
|---|---|---|
| `wait` | last push under `quietMinutes` ago, unless the head is an update-branch commit | nothing |
| `needs-you` | conflict with the base; changes requested; open findings in the body; a check really failed; checks running for over 2 h, or none at all once the last push is `quietMinutes` old | count it |
| `wait` | checks running or not there yet; GitHub still computing | nothing |
| `update` | GitHub says `BEHIND` | update-branch, see below |
| `merge` | checks are green, or unstarted under `mergeUnstarted`, and `mergeStateStatus` is `CLEAN`, `HAS_HOOKS` or `UNSTABLE` (what an unstarted check leaves) | squash merge |
| `needs-you` | anything else, including a state word GitHub adds later | count it, with GitHub's word as the reason |

**The reason** shown in the log and in the push's list, the first that matches, in the table's order:

| Cause | Reason |
|---|---|
| a refused write | GitHub's sentence |
| conflict | `conflicts with <base>` |
| changes requested | `changes requested` |
| open findings | `open review findings` |
| a failed check | `<check name> failed`, or `N checks failed` |
| failed checks GitHub did not start, `mergeUnstarted` off | `GitHub did not start the checks` |
| checks over 2 h | `checks running for over 2 h` |
| no checks | `no checks` |
| anything else | `GitHub says <word>`, the word in lower case |

- **The last push** is the latest of the head commit's date, the PR's opening and the start of the head's first check. The commit date alone is not enough: a
  commit can be hours old when it is pushed.
- **An update-branch commit** has two parents, was committed by GitHub (`committer.name` `GitHub`, signed by GitHub) and is titled `Merge branch '<base>' into
  …`. A conflict resolved on github.com makes the same commit, and is treated the same: the person is done when it lands. Its date is its last push, so checks
  that have not shown up yet are `wait` for `quietMinutes` and only then `needs-you`.
- A chosen repo with no CI at all is never merged by the script: each of its PRs asks for a person after the wait, because "no checks" is not "green".
- A check counts once, by its newest run, as `latestChecks` (`server/src/tracker/pulls.query.ts`) counts it: a run a rerun replaced is not a failure. A skipped
  run ran nothing, so it does not replace a run that was not skipped, unless both are of one workflow run: a workflow triggered again by a label or a title edit
  would otherwise hide the push's failure, or its unfinished run. A workflow's run that does not count, set aside like this or replaced by a newer one, still
  holds the merge back while its own suite is unfinished. Running is measured from the oldest check still running; for an unfinished suite that has no check
  running, the latest start of its finished checks counts instead, so a re-run job beside jobs that passed hours ago is not stuck. More checks than one page
  holds (100) are read from GitHub's own overall state. A check of a workflow run is running until that run's check suite is completed too, because a job that
  waits on another has no check until the other ends. Another app's suite is not asked about: it can stay queued for ever.
- The wait protects a working session, which often opens a PR, sees green and pushes once more: 23 of audit-manager's and 21 of the dashboard's last 60 merged
  PRs got a push after they were opened. It comes first so that a red check a session is still fixing is not counted. Where GitHub does not
  start a job, it is the only delay, since such a job fails within seconds.
- Any failed check counts as red, required or not. audit-manager's `tests-sync / check` is not required, so GitHub would let it through; the script does not.
- **Unstarted** is narrow: the repo is private, and every failed check run on the head has a failure annotation that starts with
  `The job was not started because`. An annotation that cannot be read, or any other failure, is a real failure. Under
  `mergeUnstarted` such a PR merges without CI.

**Order within a repo**, oldest PR first, re-reading the PRs after every write:

1. Merge each `merge` PR. Send the head SHA with it, so a PR that moved since the read is refused by GitHub instead of merged.
2. Then update one `update` PR, and only when no other PR of that repo is up to date with running checks; one that needs a person does not count, so a
   stuck check cannot stop every update of the repo. Where GitHub requires up-to-date branches, every merge
   puts the others behind again, so updating more than one only burns CI.

One repo's failure never stops another. What a write's answer means:

- **Refused** (a `4xx` that is neither of the next two): the PR is `needs-you` with GitHub's message, and **stays so until a write on it succeeds or its head
  SHA changes**, whatever the next reads say. The write is tried again each run its verdict asks for one. So a PR GitHub refuses every time is logged and pushed
  once, not every 20 minutes.
- **Moved**: `wait`. Any `409`, or a `405` or `422` whose sentence says the head or base branch was modified, the expected head SHA did not match, or the base
  has no new commits. The merge before it in the same repo often causes this. A rate limit (`429`, or a `403` that names one) is `wait` too.
- **No answer** (a timeout, a network error, a `5xx`): the PR is read again by number. Merged is logged as `merged`; anything else is `wait`. A merge is saved
  in `state.json` (`unsettled`) before the `PUT`, so when that read fails too, or the run is killed, a later run asks again and logs it once.

Both writes go through `gh api` (`PUT …/pulls/<n>/merge` and `…/update-branch`), which ends a failure with `(HTTP <status>)` on stderr; that is where the status
is read. After a write GitHub computes the other PRs again, so a re-read that still says so for any of them is repeated twice more, 3 s apart, before it counts.

**Throughput.** Where up-to-date branches are required (the dashboard, audit-manager) a burst drains at about one PR per run, three an hour. The median CI run
there is about 6 minutes.

## The push

The Routine already pushes when a job fails, so the script exits `1` to push and holds no ntfy code or topic. Started any other way, it exits `1` and prints the
same list, and no push is sent. The card's two hints say this. The push reads `pr-merge · 1 of 1 failed`, and its tap opens the run, whose output **ends**
with the list of PRs: link, reason, how long, the longest-waiting first. The Routine keeps the last 20 lines, so the list is at most 18 of them under one
heading line, with `and N more` as the last when there are more. The line per repo prints above it on every run, whatever the exit code.

- **Exit 1** when `needs-you` reaches `limit`, or one PR has needed a person for `stuckHours`, **and** that set holds a PR not pushed before.
- "That set" is every PR that needs a person when `limit` is reached, else the ones past `stuckHours`. A push marks the whole set as pushed.
- **Only a run with `--every` marks anything as pushed or counts a failed read**, because only its exit code reaches the phone. A run by hand exits by the same
  rule and leaves the next scheduled run its push.
- A repo that could not be read keeps the PRs it had as they were.
- A PR that leaves `needs-you` is forgotten, so it pushes again if it comes back. Waiting only because GitHub is still computing `mergeable` or
  `mergeStateStatus` is not leaving it: while the head SHA is the same, the PR is kept unchanged. While `mergeable` is unknown that holds even if its checks
  are running.
- A repo, or the settings file, that cannot be read pushes once, on its third failed scheduled run in a row, and again only after a good read.
  Then the last line is `could not read <repo, or the settings file>, N runs in a row: <why>`.
- Otherwise exit `0`, with one line per repo: merged, updated, waiting, needs you.

The cost of this choice: such a run shows as failed on the dashboard's Routines page, and the phone shows no PR names before the tap. `docker-prune` already
works this way.

## Verification

- Unit tests per verdict row, the order rules, the unstarted rule (all unstarted; one real failure among them; annotation unreadable; public repo), the push
  rules (at the limit, same set again, one new PR, a PR that comes back, three failed reads, a run by hand before a scheduled one, a write refused on every run)
  and the settings reader (no file, off, unreadable, a repo not registered), the lock (held, over 15 minutes old), and the list's length (18 and 19 PRs).
- A fake `gh` on `PATH` for the whole run, including a head that moved and one repo failing.
- Route and component tests for the card and the log: off (only the switch on the card, no button on the page, values kept), never run, a schedule at and
  just over three intervals, an old run by hand, unreadable settings; each pill; both filters together; the stats under each filter; 20, 21 and 41 matches; the
  panel, filters and stats at one position for every filter pair, measured in a browser; the last-seen rules (first visit, opening, an entry arriving while
  open, storage that throws). Then `/ui-verify` against the mock at both widths.
- `--dry-run` against the real repos, compared by hand with GitHub, before the switch is turned on. Then one supervised real run.

## Rollout

Merge, `pnpm run plugin:sync`, create the `hold` label in each chosen repo, write the job file, dry run with the repos named, then turn the switch on and pick
the repos in Settings: nothing merges until one is picked. Add the tool to `docs/subsystems/skills.md` and the three
files' one-writer rules to `.claude/rules/`. It covers the push half of #672 for PRs that are stuck, and part of #432.

## My calls, for the user to check

20 minutes instead of hourly; the defaults in the settings table; the `hold` label's name; squash always; 2,000 log entries; where GitHub does not require an
up-to-date branch (`backlog-manager` and the private repos), a PR that is behind but has no conflict merges without an update.
