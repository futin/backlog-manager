# Groom many items from the board — design

Date: 2026-12-29. Status: approved under autopilot after two reviews. Extends [backlog-manager
969](https://github.com/futin/backlog-manager/issues/969), "Groom several selected items from the board in one session".

## Intent

The board can start work on many groomed items at once (Orchestrate), but it grooms one item at a time: one sheet and one session each. The user asked for the
groom counterpart: pick whole sections (bugs, refactors, ideas) or individual items, and choose between one session, "automatic", and a maximum number of
agents. Tasks that have no plan yet are offered as a fourth section, because they are groomed the same way.

Why it matters, from a review of 82 groom sessions between 2026-08-26 and 2026-12-25. The samples below are the runs whose cost per item could be read, item
difficulty was not controlled for, and the source is `docs/subsystems/skills.md`:

| Way of working | Billable tokens per item | Sample |
| --- | --- | --- |
| Several items in one session, in sequence | 37–72k | 4 runs, 78 items |
| One session per item | about 107k (median) | 48 board runs |
| One session handing items to six subagents | 153k, and not faster | 1 run, 22 items |

About 60% of a single-item groom is start-up context. Too many items in one session costs as well: a session that groomed 51 items compacted 16 times, and
rebuilding its context was 47% of its bill. So the number of items per session is the thing to get right, and the board should choose it by default.

**Success**

- Grooming all open refactors of a project takes one sheet and one click on Start.
- Items that need the user's decision come back as one round of questions, not one round per session.
- A plan written in a group is as complete as one written alone.

**Non-goals**

- Executing items in parallel. The orchestrator stays strictly one item at a time; "max agents" exists for grooming only.
- A `pr` finish for a group. That finish is one tree and one pull request per item, and the groom skill already refuses it for several items.
- Scheduling groups. The tick keeps grooming one item per tick by its own rules.
- Pausing a group at a usage limit (#12 is that idea, for runs).
- Rejecting items in a group. A reject is always asked.

**Anti-goals**

- A guessed plan for an item whose shape only the user can settle.
- A group that starts more sessions than its items justify because the maximum was set high.
- Items marked as being worked on when no session holds them.

## Decided by the user

1. **Unclear items are skipped and asked about at the end.** The sessions groom everything that is clear, leave the rest untouched, and the questions come in
   one round. After the answers, those items are groomed.
2. **Approach A, in two steps.** Step 1: selection and one session. Step 2: automatic and max agents.
3. **Selection is by section or by individual item, and any maximum number of agents is allowed.**

## Approaches

| | What it is | Trade-off |
| --- | --- | --- |
| **A. The server starts ordinary groom sessions** (picked) | The server splits the selection and starts one or more `/backlog-groom` sessions, each with its own list of ids | No coordinating session to pay for, and a group can run beside an orchestrator run. The server has to keep track of the group |
| B. A groom mode inside the orchestrator | A driver session starts and watches the grooms, as a run on the Runs page | Pause and resume come with it, but the driver costs tokens while it waits, it breaks "one item in flight, always", and worktree, review and merge do nothing for a groom |
| C. One session only | Issue 969 as written | Smallest and cheapest per item, but no automatic mode and no max agents. It is step 1 of A |

## How it works today

- `POST /api/agents/dispatch` takes one `itemPath`. The server derives the action, runs every per-item check, and starts one session on the dashboard
  with the prompt the sheet sent, which `plan` composed and the user could edit. A launch reserves its item in server memory until the spawn has answered.
- `skills/backlog-groom/SKILL.md` has a section, "Several items in one session": in sequence, no subagents, one claim at a time, and questions in one round at
  the end. Only a typed prompt reaches it.
- A tracker item is claimed by a comment on its issue when its turn comes, never earlier.
- The Orchestrate button is not drawn while a run is live in the project.

## Step 1: select, one session

### The sheet

The project's Orchestrate sheet gets a switch at the top, **Execute** or **Groom**. Execute is today's sheet, unchanged. Groom has two steps, items and modes:

```
 orchestrate  backlog-manager                                   ✕
 [ Execute ]  [ Groom ]                    1 · items   2 · modes
 ─────────────────────────────────────────────────────────────────
 Sections   [.] Bugs 0   [-] Refactors 11   [ ] Ideas 17   [.] Tasks 0

 [x] #1041  Client and server suites: gaps from the audit
 [x] #1040  Skill and script suites: gaps from the audit
 [ ] #1035  Correct the wrong statements in docs/subsystems
      …
 10 of 11 selected · 1 session
 ⚠ More than 8 items in one session: later plans tend to get thinner
 ─────────────────────────────────────────────────────────────────
                                            [ cancel ]  [ next ]
```

- **Section boxes** select or clear every eligible item of that section, and a box is ticked only while all of them are selected. Each row can be changed on its
  own afterwards. The sheet opens with bugs, refactors and tasks selected and ideas not, because ideas most often need the user. A section with no eligible item
  is disabled and unticked.
- **Eligible** means the server would derive `groom` for the item and nothing blocks it: open, not already groomed, not claimed, not starting, not in another
  group. A blocked item stays in the list, disabled, with its reason.
- **Modes** is what a single groom launch offers today: machine, model, effort, permission mode and remote control. There is no finish picker (always in place),
  no desktop launch, and no editable prompt. Another machine can be picked for a GitHub-backed project only, as for a single launch.
- While an orchestrator run is live, the sheet still opens, on Groom, with Execute disabled and the reason shown. Items that run holds are blocked by the
  existing run check. In the few minutes while a run is still starting, that check blocks every item of the project, and the sheet says so in place of the list.
  This changes a written rule: `.claude/rules/board.md` and `docs/subsystems/invariants.md` say the toolbar control hides on a starting entry, and it hides on a
  live run too. The control now stays, for Groom. Starting a second run is refused exactly as before, and both texts are changed in the same pull request.

In the sketch `[.]` is a disabled box and `[-]` a partly selected section, whose box is not ticked. The sketch settles content, not looks. The looks are in two
mockups drawn over the live board: [the sheet's items step](2026-12-29-multi-groom-mockups/groom-sheet-items.jpg) and [the group lines and queued mark on the
board](2026-12-29-multi-groom-mockups/board-group-lines.jpg). The user handed the pick of the look to the author together with the unattended build.

### Starting a group

A new route, `POST /api/agents/dispatch-groom`, takes the project, the item ids and the mode choices.

- **The action is derived for every item, and never accepted from the caller.** If any item would not derive `groom`, or any per-item check that a single launch
  runs refuses it, the whole request is refused with 409, naming each item and its reason, and nothing starts.
- **All items are reserved together** before the spawn, by the same reservation a single launch uses, and all are let go if the spawn is refused. Once the spawn
  has answered, the group itself is what keeps a second launch off its items, on this machine and on another one alike.
- **A spawn nobody can vouch for** (it timed out and may have started) still makes a group. Its line reads `may have started`, with no link and no Stop, and
  it never gets them: a claim that appears on one of its items can be the tick's or a typed groom's, and Stop must not end a session the group did not start.
  Progress is counted as usual. With no session to ask about, the group ends once no item of it has been claimed or finished for 15 minutes and none is in
  progress. If nothing was ever claimed or finished, the line then reads `no sign of a session`, which claims no more than the server knows. This holds for
  GitHub-backed and file-based projects alike.
- **Sections are resolved to ids on the client.** The server only ever sees ids, so an item filed after the sheet opened is never swept in.
- An empty list, a repeated id, or an id from another project is a 400.
- **A single launch of an item that is queued in a live group is refused** with a 409 that names the group, and the card's groom button is disabled with the
  same reason. It is let through again once the group has ended.
- **A file-based project has one group at a time.** A second one is refused with 409 while the first has not ended, because two sessions promoting at once can
  give two tasks the same number. Two single grooms can still do that, as today.
- The server composes the prompt: it names the groom skill and every id in order, says it is a group started from the board, and ends with the in-place commit
  rule. Titles are left out, which keeps a large group far below the dashboard's prompt limit of 4,000 characters. This server already holds that number for
  Jira prompts, so the group's prompt is measured against it before anything is reserved, and one that is too long is a 400, `prompt too long`.
- The session's name says it is a group and how many items it has, for example `groom 11 items 1041 1040 1039`, within the dashboard's 60-character rule. An id
  is added only while it fits whole.

### Order

Items whose text cites the same files are placed next to each other, so the second uses what the first one read. The server works this out from the paths in the
item bodies it already holds. No model call is made for it. Without shared paths the board's own order stands.

### While it runs

- An item that belongs to a group but has not been claimed yet shows a **queued for groom** mark on its card. It is worded differently from the orchestrator's
  queued band, because no run is involved. Like that band it is a plan and not a claim: only this server's launch checks read it.
- Once the session claims an item, the card shows what it shows today for any groom.
- The project's board shows one line per group: `Grooming 11 · 4 done · 1 in progress · 6 queued`, with a link to each session and **Stop**.
- **Done** is read from the items, not reported by the session: the server would no longer derive `groom` for the item. That covers a bug or task that is now
  groomed, an idea or refactor that was closed, and an item somebody rejected or closed meanwhile.
- **Stop** ends the group's session, then releases the claim it holds, if any, under the rules Stop & release has today for a session the board started. Between
  two items a session holds no claim, and today's route refuses that case, so the group needs its own way to stop a session. Items not reached lose their mark.
- **Stop on a file-based project** ends the session and releases nothing, because the server may not write an item file. An item that still carries its
  `started:` stamp is named on the group line with the command that clears it, `backlog.mjs stop <id> --abandon`. The confirmation says this before the user
  agrees.
- **Stop & release** on one card of a group ends that whole session, so its confirmation says how many other items that affects.

### Where the group is remembered

In server memory only, like a starting run and like the record of which session the board started. A server restart loses the group line and the queued marks;
the session goes on, and claims still keep two sessions off one item. Answer and finish is lost with the line, and the left items are groomed through a new
group or one by one. This is deliberate: a stored group would be a second record of what the items already say.

A group ends when its session has ended; every item is then done or left. The line stays until the user dismisses it or no left item remains in it. Only an
ended group can be dismissed, or one whose line reads `may have started`, whose items are then let go at once. An item belongs to its newest group only, so a
new group that takes some of the left items removes just those from the older line.

### Unclear items, and Answer and finish

**A group session never asks.** A question on the dashboard is held for 10 minutes by default, and after one unanswered question the session's later ones are
refused until the user replies. A group is started to run while the user is away, so its questions would mostly expire. The session leaves an unclear item
unclaimed, goes on, and names it with its question in its last message.

An item is **unclear** when any of these is true:

- it has an open question whose answers lead to different plans, and neither the item nor the code settles it;
- the session thinks it should be rejected;
- it is project-sized, meaning it needs a design document, which the user has to approve before a plan is written.

The groom skill says to take the project route when the size is in doubt. In a group that would leave most refactors behind, so there a doubt is settled the
other way: only an item that is clearly project-sized is left. A choice with an obvious default is made and written into the plan, not left.

When the session has ended, whatever is still ungroomed is **left**. The group line reads `9 done · 2 left`, with a button, **Answer and finish**. It starts one
more session with the left items, which looks at them, asks everything in one round before it claims any, and then grooms them with the answers. The user
presses it, so they are there to answer. It always starts with remote control on, because that is what brings its questions to the user. An item nobody answered
for stays left, and the button stays. A project-sized item is named as needing a groom of its own and is not worked there.

The finishing session reuses the group's machine, model, effort and permission mode, with no sheet in between. Left items that can no longer be groomed when the
button is pressed (claimed, held by a run, already groomed) are dropped, and the answer names them with their reasons. This differs from Start, which refuses
the whole request, because here the user picked no list. If none remains, nothing starts and the button's place says why. With more than 8 items left, for
example after an early Stop, the over-8 note of the sheet stands on the line beside the button before it is pressed.

The skill needs to tell three cases apart, so the server composes two prompts, both held to the 4,000 characters. `[backlog-group]` marks a group: never ask.
`[backlog-group-finish]` marks the finishing session: look at every item, ask in one round before the first claim, then groom. A typed prompt has neither marker
and keeps today's rule, questions in one round at the end. The section of the groom skill that changes is "Several items in one session".

The list of left items is read from the items themselves. That also covers items never reached because the session was stopped or crashed: the finishing session
grooms those without asking when they are clear. The cost is one more start-up, about 64k tokens, and only when something was left.

### Plan depth

Tasks promoted in batches had plans about a quarter as long as those promoted alone. The groom skill already asks for full depth, and nothing checks it.

`backlog.mjs` gets a read-only command, `plan-check <id>`, that prints what a groomed item lacks: a filled plan (or cause and fix, for a bug), at least one
reference to a file that exists or to a new file in a directory that exists, at least one `## Verify` line, and a `## Points` line. "Something is missing" has
an exit code of its own, 4 (1, 2, 3, 5 and 6 are taken), so a caller never mistakes a failed command for a thin plan. After a promote the id is the new task's;
after a bug or task is planned it is the item's own; a reject is not checked. The groom skill runs it before it releases **any** item, in a group or alone, and
fills the gaps first. A gap it cannot fill is named in its last message, and the item is still released, so a claim is never held for it. The command checks
presence and not length, because a minimum length would only be padded.

### Body files

The groom skill hands item texts to `backlog.mjs` through fixed paths such as `/tmp/item.md`. Two groom sessions on one machine can overwrite each other's file,
and one item's plan then lands on another's issue. A group makes that likelier, so in step 1 the skill changes to a fresh temporary directory per session.

## Step 2: automatic and max agents

### Choosing the number of sessions

The modes step gains one control, **Sessions**: `Auto` (default), `One`, or `Max` with a number field and shortcuts 5, 10 and 20.

| Choice | Sessions started for `n` items |
| --- | --- |
| One | 1 |
| Auto | `ceil(n / 8)`, at most 5 |
| Max `m` | `ceil(n / 8)`, at most `m` |

The server works out the count and the split, and the sheet shows what the server answered. A choice that is not `one`, `auto` or a whole number from 1 is a
400, and so is a choice that would start more than one session on a file-based project.

So 11 refactors start 2 sessions, under Auto and under Max 20 alike, and 28 items start 4. `m` is any whole number from 1. It is a ceiling: it never makes
sessions smaller than the items justify. The sheet shows the result before Start: `28 items → 4 sessions, 7 each`, or `11 items → 2 sessions, 6 and 5`. When the
ceiling leaves more than 8 items per session, the step 1 warning shows.

"Agents" are separate sessions, never subagents. The table at the top is why.

"Automatic" is this fixed rule and not a model's choice. It costs nothing, and the sheet can show its answer before anything starts.

### Splitting

Items that cite the same files go to the same session, and groups are then evened out so that no session has more than one item more than another. Where the two
conflict, even sizes win.

### File-based projects stay at one session

A file-based project gives a new task its number from the highest one on disk, and the file is written a moment later. Two sessions promoting at the same time
can take the same number. The Sessions control is therefore fixed at One there, with that reason shown. Projects backed by GitHub issues have no such race.

### Starting several sessions

Every item is checked and reserved first. The sessions are then started one after another, and the group line shows `starting 3 of 5` meanwhile, so the sheet
does not wait for all of them. The dashboard refuses a launch while four earlier ones have not shown up yet, about three seconds each, so a refusal for that
reason is waited out and tried again, for a minute at most. If a session still fails to start, the remaining ones are started all the same, its items are
let go and count as left, and the line says so. A start nobody can vouch for is treated as in step 1, for that session's items only.

### Questions, once for the whole group

Nothing new is needed: no session asks, and **Answer and finish** appears when every session has ended. It is always one session, so there is one round of
questions however many sessions groomed.

### Stop

Stop also cancels the sessions not started yet. It ends every session of the group and releases each claim. A session that cannot be stopped is named, and its
claim stays, as today.

## Rules that must keep holding

- Dispatch derives the action and never accepts one.
- An item is claimed when its turn comes, one at a time per session, and the lowest live claim comment wins.
- The server writes no item file and makes no git write.
- A repo whose sync is off refuses a group, as it refuses a single launch.
- A stored setting that cannot be read refuses the launch: the machine list and the sync setting both decide whether something starts.
- The tick and the orchestrator do not know about groups. If either takes a queued item first (the tick can only do so between two items of a session, when no
  claim is live), the groom session finds it claimed or groomed, skips it and says so.
- Every launch of this server handles a failed or unknown spawn the same way. `test/agents/spawn-outcome.test.ts` runs one table of failures through all six
  launches, and the group route joins it as the seventh.

## Checking it worked

- Step 1, on this repo: groom at least five open items from the board in one session, one of them an unclear idea. Every groomed one passes `plan-check`, the
  group line matches the issues, and Answer and finish asks about the idea and then grooms it.
- Step 2, on this repo: a group of more than eight items with at least two unclear ideas. Two sessions run at the same time, no item is claimed twice, and the
  questions come in one round.
- After both: compare tokens per item with the table at the top. The estimate for 11 items is about 540k in one session, 600k in two and 1.18M in eleven. It is
  a calculation from the 107k median above, split 60/40 (64k start-up, 43k per item), and ignores compaction.

## Left to the builder

- Names of the new types, services and components, and how the per-item checks of a single launch are shared with the group route.
- How paths are recognised in an item body, and the tie-breaks when splitting.
- How the group reaches the client: on an existing polled payload or a route of its own.
- The exact wording of prompts, marks and refusals.

## Delivery

Two pull requests, each with its own plan. Step 1 is useful alone, and closes 969. Step 2 is planned after step 1 has been used on real items, and its numbers
(8 per session, 5 at most) are to be checked against that use first. The skill changes take effect only after merge and `pnpm run plugin:sync`.
