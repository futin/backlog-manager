# backlog-groom — story points

Read this file **in full, once**, when a groom reaches the point where its plan is drafted, or when the trigger is "score the backlog". Points say how much work
an item is, on the scale `1, 2, 3, 5, 8, 13`, so that a person can plan by size. The one thing that skips an item for its score, or
for having none, is a limit a person set: on the board's Orchestrate sheet, or for the tick. A reference file is read with the Read tool and never has
`${CLAUDE_PLUGIN_ROOT}` filled in: replace it in any command copied from here with the
absolute path SKILL.md's own commands show.

## Score a plan

For *Promote* and *Plan the fix*, attended or not. The item scored is the one that carries the plan: the bug itself, or the **new task** a promote files — never
the idea or the refactor it came from.

1. **Draft the plan, then see what finished work of each size looked like here.** The command is read-only and prints up to two of the newest finished
   items per value: points, id and title.

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" points-refs
   ```

2. **Compare the plan with them on four things**: files and areas touched, number of steps, how much is still unknown, and how hard the result is to prove. Pick
   the value whose items are most like this one. Open one of them with `show <id>` when its title does not say enough.
   A limit you have seen, in a prompt or in a tick's reason, is never a reason for a lower score.

3. **Write the plan with a `## Points` section right after `## Verify`, in the same write as the plan.** It is one line that says why, naming the items you
   compared with. Do not repeat the number there: a person can change the score later, and a line that states it would then be wrong.

   > Like #31 and #40: one area and a known fix, but the result needs a browser check.

4. **Set the score before the marker is released**, as a command of its own:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" points <id> <n>
   ```

   If it fails — an older server does not know the route — report it and finish the groom. The plan is what matters; the item is simply not scored. Never write
   the number by hand instead.

5. **13 means too big for one session.** Say so and suggest a split, naming the parts. Unattended, write the suggestion on that same line under `## Points`. The
   item stays executable: a 13 is advice to a person, and only a limit a person set skips it.

**With fewer than three scored finished items, or when `points-refs` fails**, there is nothing to compare with. The command says so itself in the first case.
Use the fixed descriptions, and let the `## Points` line say that you did:

| Points | Meaning |
| --- | --- |
| 1 | One obvious edit, such as a lockfile bump or a corrected sentence |
| 2 | One place, known fix, one test |
| 3 | A few files in one area, nothing unknown |
| 5 | Several files or two areas, or one real unknown |
| 8 | Crosses server, client and skills, or changes a shared contract |
| 13 | Too big for one session to do and prove |

## Score only

Run once per project, and only when the user asks for it ("score the backlog"). It gives later grooms something to compare with. It is not a verdict: no
`start`, no `## Points`, no body edit, no `stop`. It runs the two commands below and nothing else that writes.

1. **Let the tool pick the items.** It prints a `finished:` list, spread from the cheapest to the most expensive, and an `open:` list of the groomed items:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" points-refs --unscored
   ```

   Score only what it prints. An item that already has points is not in either list, so a second run fills gaps and never changes a score.

2. **Score the finished items first**, by reading each one and what its work came to, against the fixed descriptions above. The execute tokens beside each are
   evidence, not the answer: a small change can cost a lot to prove. The count also leaves out a session that was killed, and holds the reviewers only for an
   item that was not run by the orchestrator, so never compare two items by it.

3. **Show the finished items with their proposed scores to the user, before you write any score**, and take their corrections, because every later score leans
   on these. Without a person to ask, write nothing: say that *Score only* needs somebody to agree the first scores, and stop.

4. **Write the agreed scores**, one `points <id> <n>` each, and then score the open items by comparing them with the finished ones, as "Score a plan" does. When
   the finished list is `none`, score the open items by the fixed descriptions, or by `points-refs` when at least three finished items were scored before.

5. **End with one line per item**: its id, its points and its title, and any `points` that failed. In a files project the changed `points:` lines stay
   uncommitted, and the closing line says so: `Scored on disk only. Commit the changed files under backlog/ to keep the scores.`
