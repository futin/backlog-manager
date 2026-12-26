# Story points on groomed items

Status: waiting for approval. Branch `feat/story-points`.

## Why

Choosing what goes into an orchestrator run is guesswork today: the Orchestrate sheet shows an item's id, title and action, and nothing about how hard it is.
The user wants every groomed bug and task to carry a score that works like Jira story points, and wants to filter the sheet by it.

`execute-tokens` already works as a rough measure of difficulty, but it exists only after the work is done.

**Evidence that a plan predicts difficulty.** 35 past run items of this repo whose cost and plan could be matched, split by how many files the plan names:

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

- Points never gate anything. No dispatch rule, tick rule or orchestrator rule reads them, and an item without points runs as it does today.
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

One of 1, 2, 3, 5, 8, 13, or no points. No points means "not scored", is drawn as `–`, and is never read as 0.

- **Tracker project:** a label, `points:1` to `points:13`. Six labels join the list in `labels.ts`, and the poller creates them as it does the others. The mapper
  consumes them, so they never show up as tags. Two points labels on one issue: the higher one counts, and the mapper reports an error for the item.
- **Files project:** a `points: 5` frontmatter line. Any other value reads as not scored.
- `BacklogItem.points` is a number, or absent when the item is not scored.

### Setting it

One new command, `backlog.mjs points <id> <1|2|3|5|8|13|none>`, is the only thing of ours that writes points, in both kinds of project. In a tracker project it
calls a new write route, `POST /api/items/points`, built like `review`'s with the same guards; it leaves exactly one points label, or none. Adding or removing the
label does not touch the issue's body, so the pin on an outsider's issue stays valid.

The user overrides a score with the same command, or by changing the label on GitHub.

### How the groom scores

This applies to *Promote* and *Plan the fix*, attended or not, and happens after the plan is written and before the marker is released.

1. Run `backlog.mjs points-refs`. It is read-only and prints up to two finished items per value for this project: id, title, points and execute tokens. When a
   value has more than two, it prints the two whose execute tokens are closest to that value's median, so one odd item does not bend the scale.
2. Compare the plan with them on four things: files and areas touched, number of steps, how much is still unknown, and how hard the result is to prove.
3. Set the points, and add a `## Points` section to the item with one line saying why, naming the items it was compared with. The line does not repeat the number,
   so an override cannot make it wrong.
4. **13 means too big.** The groom says so and suggests a split. Unattended, it writes the suggestion on that same line. The item stays executable.

With fewer than three scored finished items there is nothing to compare with, and the groom uses a fixed description instead:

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

Without scored finished items the first months would run on descriptions alone. So, once per project and only when the user asks, a session scores about 12
finished items spread from cheap to expensive, then the open groomed ones. The user sees the 12 before they are written, because every later score leans on them.
On 2026-12-26 this repo had 308 finished bugs and tasks with recorded execute tokens, and 28 open groomed ones.

### The Orchestrate sheet

    max points  [ any ▾ ]        6 of 9 selected · 17 points · 1 not scored
    3 hidden: 2 above 5, 1 not scored

    [x] 921   Test merge-check's dirty-path probe     3   execute
    [x] 922   Test pr-draft, pr --url and finish      5   execute

- Every row shows its points, or `–`.
- The filter offers any, 1, 2, 3, 5, 8 and 13, and includes the value picked: "5" shows 1, 2, 3 and 5. It opens on "any" every time.
- **A hidden row is not in the run.** With a limit set, the run is the ticked rows that are visible. Items that are not scored are hidden too, since nobody can say
  they are under the limit, and the line under the filter counts what is hidden and why.
- Ticks survive the filter: going back to "any" restores them. "Select all" and "select none" act on the visible rows only.
- **With a limit set, the sheet always sends the list of ids, even when every row passes.** Otherwise it would ask for the whole queue, and an item groomed a minute
  later could join the run above the limit.
- No visible rows is the existing "pick at least one item" refusal.

The item modal shows points beside its token counts. Cards do not.

### Checking the scale

`orchestrate.mjs init` copies each item's points into the run file, so a later change does not rewrite history. `backlog-retro` adds one table: per value, the
number of items, median cost and share that needed a fix loop. If a 5 does not cost more than a 2, the table shows it.

## Constraints

- Files-project frontmatter is read by hand-copied parsers in the server and the skill tools; a new key they read must be pinned by
  `test/guards/item-reader-twin.test.ts`.
- The docs and rule files state "eleven write routes" and "eleven labels" in several places; all of them change in the same branch.
- Skill edits take effect only after push and `pnpm run plugin:sync`.

## Left to the builder

Label colours, exact wording and placement in the sheet within `.claude/DESIGN.md`, the output format of `points-refs`, and how the work is cut into tasks.
