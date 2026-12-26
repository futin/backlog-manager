# Story points on groomed items

Status: approved by the user on 2026-12-26 through autopilot. Branch `feat/story-points`.

## Why

Choosing what goes into an orchestrator run is guesswork today: the Orchestrate sheet shows an item's id, title and action, and nothing about how hard it is.
The user wants every groomed bug and task to carry a score that works like Jira story points, and wants to filter the sheet by it.

`execute-tokens` already works as a rough measure of difficulty, but it exists only after the work is done.

**Evidence that a plan predicts difficulty.** 35 past run items of this repo whose cost and plan could be matched, sorted by how many files the plan names and
cut into thirds, so neighbouring rows share an edge. Source: `retro.mjs sweep --json` joined with the issue bodies on 2026-12-26.

| Files named | Items | Median cost | Needed a fix loop |
| ----------- | ----- | ----------- | ----------------- |
| 2–5         | 11    | $2.15       | 9%                |
| 5–7         | 11    | $2.06       | 27%               |
| 7–24        | 13    | $4.40       | 46%               |

The sample is small and the rank correlation with cost is about 0.5. File count is a useful input and too weak to be the score.

## Goals

- Every groom that plans a bug or a task also gives it points: 1, 2, 3, 5, 8 or 13.
- Points are relative: an item is scored by comparing it with finished items of the same project.
- The Orchestrate sheet shows points and can show, and run, only items up to a chosen limit.
- We can check later whether points match real cost.

## Not goals

- Points never gate anything. No dispatch, tick or orchestrator gate reads them, and an item without points runs as it does today.
- Points are not hours, tokens or dollars, and nothing converts them.
- No reading or writing of Jira's own story points field.
- No editing of points on the board, and no `--max-points` flag on `/backlog-orchestrate`. Both can follow if they are missed.
- No "fill to N points" button. It was in the chat proposal; the filter and the total do that job with one control less.

## Approaches

| Approach                 | Trade-off                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| **A. Compare (picked)**  | The groom compares the plan with finished items. Closest to Jira, sees a small but hard change; two sessions can differ |
| B. Formula               | A script scores from plan facts. Same answer every time, but the facts predict cost only moderately                    |
| C. The user confirms     | Most like planning poker, but unattended grooming would wait for a person                                             |

The user picked A on 2026-12-26.

## Design

### The value

One of 1, 2, 3, 5, 8, 13, or no points. No points means "not scored", is drawn as `—`, and is never read as 0.

- **Tracker project:** a label, `points:1` to `points:13`. Six labels join the list in `labels.ts`, and the poller creates them as it does the others. The
  mapper consumes them, so they never show up as tags. Two points labels on one issue: the higher one counts, and the mapper reports an error for the item. Any
  other `points:` label, such as `points:4`, is not ours: the item is not scored and the label stays an ordinary tag.
- **Files project:** a `points: 5` frontmatter line. Any other value reads as not scored. With two such lines the last one counts, as for every other key.
- `BacklogItem.points` is a number, or absent when the item is not scored.
- Only bugs and tasks, open or finished, are given points. The readers show a score wherever they find one, and nothing uses it on any other item.
- `import` carries a valid `points:` line over: the label rides in the request that creates the issue, so a stopped import has no score left to repair.

### Setting it

One new command, `backlog.mjs points <id> <1|2|3|5|8|13|none>`, is the only thing of ours that changes points on an existing item, in both kinds of project. It
refuses a number on an idea, a refactor or a rejected item with "<id> is not a bug or a task", exit 1; `none` is accepted on any item, so a stray score can be
cleared. In a files project it rewrites the one frontmatter line and nothing else.

In a tracker project it calls a new write route, `POST /api/items/points`, with the guards every item write has:

- Body `{ project, id, points }`, where `points` is one of the six numbers or `null`. Anything else is a 400. A number for an issue that is not a bug or a task,
  judged on the fresh read below, is a 409 with no label touched.
- On the item's own write chain it reads the issue fresh, adds the wanted label, then removes every other of our six labels that the issue carries. It never
  sends a whole label set. A removal answered 404 is success.
- If the add fails, nothing has changed. If a removal fails after the add, the answer is a refusal and the issue has two points labels, which the mapper already
  reads as the higher one with an error; running the command again repairs it.
- After a landed write the issue is re-read into the cache, so the sheet shows the score at once.

A label write does not touch the issue's body, so the pin on an outsider's issue stays valid.

The user overrides a score with the same command, or by changing the label on GitHub.

### How the groom scores

This applies to *Promote* and *Plan the fix*, attended or not. The item scored is the one that carries the plan: the bug itself, or the **new task** a promote
files, never the idea or refactor it came from.

1. Draft the plan, then run `backlog.mjs points-refs`. It is read-only and prints up to two finished items per value for this project: id, title, points and
   execute tokens. Finished means a bug or task in `done`, not a rejected one. When a value has more than two, it prints the two whose execute tokens are
   closest to that value's median, so one odd item does not bend the scale. An item with no recorded tokens is used only when a value has fewer than two that
   have them; a tie goes to the newer item.
2. Compare the plan with them on four things: files and areas touched, number of steps, how much is still unknown, and how hard the result is to prove.
3. Write the plan with a `## Points` section right after `## Verify`, in the same write as the plan. It is one line saying why, naming the items
   it was compared with. It does not repeat the number, so an override cannot make it wrong.
4. Run `points <id> <n>`, before the marker is released.
5. **13 means too big.** The groom says so and suggests a split. Unattended, it writes the suggestion on that same line. The item stays executable.

With fewer than three scored finished items, or when `points-refs` fails, there is nothing to compare with, and the groom uses a fixed description instead:

| Points | Meaning                                                             |
| ------ | ------------------------------------------------------------------- |
| 1      | One obvious edit, such as a lockfile bump or a corrected sentence   |
| 2      | One place, known fix, one test                                      |
| 3      | A few files in one area, nothing unknown                            |
| 5      | Several files or two areas, or one real unknown                     |
| 8      | Crosses server, client and skills, or changes a shared contract     |
| 13     | Too big for one session to do and prove                             |

If setting points fails, for example against an older server, the groom reports it and finishes. The item is simply not scored.

### Starting the scale

Without scored finished items the first months would run on descriptions alone. So `/backlog-groom` gets one more job, *Score only*, run once per project and
only when the user asks ("score the backlog"). It scores up to 12 finished items spread from cheap to expensive, then the open groomed ones. The user sees the
finished ones before they are written, because every later score leans on them; without a person to ask, it writes nothing.

`backlog.mjs points-refs --unscored` picks the items, and is read-only too. It prints two lists:

- **Finished bugs and tasks without points that have recorded execute tokens**, sorted by those tokens and taken at even steps, the cheapest and the dearest
  included. It takes as many as are missing to make 12 scored finished items, all of them when there are fewer, and none when 12 are already scored.
- **Open groomed bugs and tasks without points**, all of them.

So a second run only fills gaps and never changes a score. A project with no recorded tokens has an empty first list; its open items are then scored by the
fixed descriptions.

*Score only* runs `points` and nothing else: no marker, no `## Points` line, no body edit. In a files project the changed lines stay uncommitted, and the
closing line says so, as it does for any groom there.

On 2026-12-26 this repo had 308 finished bugs and tasks with recorded execute tokens, and 28 open groomed ones.

### The Orchestrate sheet

    max points  [ 5 v ]          2 of 3 selected · 8 points
    3 hidden: 2 above 5, 1 not scored

    [x] #921   Test merge-check's dirty-path probe     3   execute
    [x] #922   Test pr-draft, pr --url and finish      5   execute
    [ ] #924   Count only the watch's own heartbeats   2   execute

- Every row shows its points, or `—`.
- The filter offers any, 1, 2, 3, 5, 8 and 13, and includes the value picked: "5" shows 1, 2, 3 and 5. It opens on "any" every time, and is absent when the
  queue is empty, unless a limit is already set: it then stays, so the person can lift it, and next and start stay refused.
- **A hidden row is not in the run.** With a limit set, the run is the ticked rows that are visible. Items that are not scored are hidden too, ungroomed ones
  among them, since nobody can say they are under the limit.
- **Counts.** "2 of 3 selected" is ticked visible rows out of visible rows. The points are the sum over those ticked rows, left out when none of them is scored.
  With "any", ticked rows without a score add "· 1 not scored". The hidden line appears only when something is hidden, and leaves out a zero part.
- Ticks survive the filter: going back to "any" restores them. "Select all", "select none", "deselect uncommitted" and the uncommitted note act on and count the
  visible rows only.
- **With a limit set, the sheet always sends the list of ids, even when every row passes.** Otherwise it would ask for the whole queue, and an item groomed a
  minute later could join the run above the limit.
- **Refusals.** With a limit set, nothing visible reads "nothing in this queue is scored 5 or below. Raise the limit, or pick any." With rows visible and none
  ticked it reads "pick at least one item." Both hold back next and start, as the existing refusal does. With "any", that refusal and its text are unchanged.
- **The order step** lists only the items in the run. Its note says that resetting leaves the run draining whatever the gate finds, which is false under a
  limit; the whole note is then replaced by "the points limit already pins this run to these items. Reset only restores the queue's own order."

The item modal shows points beside its token counts. Cards do not (reversed the same day: `2026-12-26-card-points-design.md`).

### Checking the scale

`orchestrate.mjs init` copies each item's points into the run file, so a later change does not rewrite history. It copies what the run itself reads, which in a
files project is the committed item. The sheet shows the file on disk, so a score that is not committed yet filters the sheet but is recorded as not scored.
`backlog-retro` adds one table over every dispatched item in the sweep: per value, the number of items, median cost and share that needed a fix loop. Items from
older run files, and items that had no points at `init`, share one "not scored" row. An item without a recorded cost still counts as an item but is left out of
the median. If a 5 does not cost more than a 2, the table shows it.

## Constraints

- Files-project frontmatter is read by hand-copied parsers in the server and the skill tools; a new key they read must be pinned by
  `test/guards/item-reader-twin.test.ts`.
- Docs, rule files, skill prose and code comments state "eleven write routes" and "eleven labels" in many places; all of them change in the same branch. So does
  the rule in `.claude/rules/skills.md` that lists which commands write which frontmatter keys.
- Skill edits take effect only after push and `pnpm run plugin:sync`.

## Left to the builder

Label colours, exact wording and placement in the sheet within `.claude/DESIGN.md`, the output format of `points-refs`, and how the work is cut into tasks.
