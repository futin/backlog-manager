---
name: backlog-groom
description: >-
  Groom one open backlog item into something executable: promote an idea or refactor into a planned task, fill in a bug's cause and fix, or reject it as out of
  scope. Use to groom the backlog, plan idea 3, plan ref 2, reject task 5, score the backlog, or make this executable. Not for doing the work — that is
  /backlog-execute.
trigger: /backlog-groom
---

# /backlog-groom — turn an item into something executable

Groom gives one open item a verdict: **promote** it, **plan its fix** in place, or **reject** it. It never files anything new — that's `backlog-capture` — and
it never does the actual work — that's `backlog-execute`. Every verdict below ends with a file that's either fully rewritten or left fully alone; there's no
half-done state this skill leaves behind on purpose.

It never commits unless the trigger says `--finish pr` ("Finish mode" below). The skills that commit by their own rules are `backlog-orchestrate`,
`pr-resolve`, and `backlog-execute` and this skill in `pr` mode, each in a worktree of its own; in `pr` mode it commits only in the tree it cut for this
groom, pushes only that tree's own branch, never `<base>` and never with force, and never merges — with `--auto-merge`
it arms GitHub auto-merge on its own PR and GitHub merges (`references/pr-mode.md`).
Otherwise a groom lands **on disk only**, and an orchestrator run reads each
item at the commit its worktree is created from rather than off the working tree. An executable item that was never committed is therefore invisible to a run,
which is why the two verdicts that produce one end by saying so out loud (see "Groomed on disk only" below).

## Am I inside a tick?

The token `[backlog-tick]` anywhere after the id means `backlog-tick` dispatched this session unattended, and this file is read narrowed. Only two verdicts
exist — plan a bug's fix, or promote a refactor to a task — never a reject, an out-of-scope or an idea's promotion. Never ask: do not invoke
`superpowers:brainstorming` or `superpowers:writing-plans`, settle each open question inline and list it, with the answer chosen, under `## Assumptions
(unattended)` in the plan. The plan carries the `plan-review` mark, written in the same write as the plan and never after it — unless the prompt carries
`--own-item` on a tracker project, which writes the plan unmarked. A cause you cannot find with
confidence, an item that should be rejected, or any refusal writes no verdict, runs your own `stop` as usual and ends with one line starting `failed:` and the
reason — and on a files project never takes over a `started:` marker you did not set. Read
`${CLAUDE_PLUGIN_ROOT}/skills/backlog-groom/references/backlog-tick.md` in full, before `show`: it holds the mark's spelling per source and the stops.

## Finish mode: `in-place` or `pr`

Under a `[backlog-tick]` marker skip this section entirely: a tick never passes a finish, and its groom stays on disk. Otherwise read it from the trigger,
once, before `show`:

- **No `--finish`, or `--finish in-place`** — today's behaviour, unchanged and unannounced. Everything below applies as written. A `--base` beside it is
  ignored, and one line says so.
- **`--finish pr`** — `<base>` is the trigger's `--base <ref>`, else the remote's default branch, else `main` (`references/pr-mode.md` §1 has the git
  read). Say `finish mode: pr → PR into <base>` in one line, ask nothing, and read `${CLAUDE_PLUGIN_ROOT}/skills/backlog-groom/references/pr-mode.md` in
  full before Pick an item. It cuts the tree every later command runs in, and it replaces this file's never-commits text and the `Groomed on disk only`
  line where it says so.
- **Any other `--finish` value** — stop and say the two legal values are `in-place` and `pr`. **Both `--finish pr` and `--finish in-place`** — stop and name
  both. Never fall back to either mode.
- **The `--finish pr` token is the one signal**, typed or inside the board's closing sentence (pr-mode.md §1 quotes it). A board prompt ending in the
  "commit … Do not push." rule is `in-place`. Generic commit or PR wording elsewhere in a prompt switches nothing, and this skill never offers a switch.
- **`--auto-merge` and `--fix` are read in the same pass**, from the same place, and only beside `--finish pr`: `--auto-merge` arms GitHub auto-merge on the
  PR this session opens, `--fix` keeps the session fixing failing checks and conflicts with `<base>` until GitHub merges it. `--auto-merge` without
  `--finish pr`, or `--fix` without both `--finish pr` and `--auto-merge` → stop and name that rule; never fall back to a mode without the flag, nor to one
  without the PR. With either present the mode line names them — `finish mode: pr → PR into <base>, auto-merge, fix`, each flag only when present — and
  `${CLAUDE_PLUGIN_ROOT}/skills/backlog-execute/references/auto-merge.md` is read in full where pr-mode.md §8 says, never earlier. Generic "merge" wording
  in a prompt arms nothing.

## Pick an item

If the trigger already named one ("plan idea 3", "reject task 5"), use that id directly. If it named several, or a whole section ("groom all open bugs"), read
"Several items in one session" below before the first `start`. Otherwise show what's open first — run `/backlog`, or:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" board
```

— and ask the user which item, and which verdict.

**"score the backlog" is not a groom.** It means *Score only*: read `${CLAUDE_PLUGIN_ROOT}/skills/backlog-groom/references/points.md` in full and do what that
section says — no `start`, no verdict, and nothing below applies. With `--finish pr` beside it, stop and say that *Score only* commits nothing. Never offer it
or run it unasked.

To shorten these commands, put only the path in a variable and keep `node` outside it: `B="<path to backlog.mjs>"; node "$B" show <id>`. zsh does not split a
variable into words, so `B="node <path>"; $B show <id>` fails with `no such file or directory`.

This skill never runs `init`. If a command below exits `3`, there's no `backlog/` store in this repo yet — that's `backlog-capture`'s job, not this one; send
the user there instead of creating it yourself. If a command exits `2`, you're not inside a git repository at all.

Every verdict starts the same way:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" show <id>
```

This prints the item's absolute path on line 1, then its frontmatter block — **never the body**. Read the file at that printed path yourself to see the actual
headings and content; there's no tool command that prints the body, and none is needed.

## Several items in one session

For a trigger that names several ids or a whole section. Under `[backlog-tick]` it never applies. Under `--finish pr` a groom is one item, one tree and one PR:
stop, and say that a `pr` groom takes one item per session.

- **Work the items here, in sequence, and never hand them to subagents.** Each subagent pays the whole start-up context again, and it is no faster (82 sessions
  to 2026-12-25: 37–72k billable tokens an item in sequence, about 107k in a session of its own, 60% of that the start-up context, and 153k in the one run that
  used subagents).
- **List the ids and their order first**, from one `board`. Leave out an item that is already groomed or that another session holds, and say which. Put items
  that cite the same files next to each other, so the second uses what the first one read.
- **One claim at a time.** `start` an item when its turn comes, and finish it — its verdict written and its marker released, as its own section below says —
  before the next `start`. A marker taken early locks an item nobody is working on, and on a tracker project it goes stale after 15 minutes.
- **Say what is still to come.** Every `start` of the session passes the ids not come to yet, in order, as `--next`, also where a verdict's own section shows
  the command without it:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" start <id> --as groom --next "<the ids still to come>"
  ```

  Other machines then show those items as queued for groom and do not start them. Drop an id you left as unclear or skipped, so that it reads as free again.
  The last item's `start` leaves `--next` out. A files project takes the flag and has nobody to tell.
- **Every item gets the full procedure of its verdict, and a plan as deep as it would get alone**: the same headings, `file:line` references, exact test cases
  and `## Verify` lines. If the later items would come out thinner, stop after the one in hand and name the ids that are left.
- **The trigger confirms Promote and Plan the fix for every item it covers, but never a Reject it did not ask for.** Leave an item that you think should be
  rejected, or whose shape only the user can settle, unclaimed; go on with the others, and ask about all of those in one round at the end. A prompt from the
  board that carries a group marker says otherwise ("Started from the board" below).
- **After a context compaction, trust the store and not the summary.** Run `board` again to see what is done, and before a promote check that no task from that
  item exists yet.

End with one line per item: its id, its verdict, and the new task's id for a promote.

### Started from the board: `[backlog-group]` and `[backlog-group-finish]`

The board writes one of these markers into the prompt of a group, and it holds for one item as for twenty. Everything above still applies, except where the
marker's own rule says something else. A prompt with neither marker is a typed one, and nothing here applies to it.

**`[backlog-group]` — the user may be away.** Questions would expire unanswered, so nobody is asked anything:

- **Never call AskUserQuestion**, and do not invoke `superpowers:brainstorming` or `superpowers:writing-plans`, which ask. Settle an item's open questions from
  the item and the code. A choice with an obvious default is made and written into the plan, with the reason, so the user can see it was a choice.
- **Work the ids in the order given; do not reorder them.** The server already put items that cite the same files next to each other.
- **Leave an unclear item unclaimed**, go on with the next one, and name it with its question in your last message. Unclear means one of three things: it has an
  open question whose answers lead to different plans, and neither the item nor the code settles it; or you think it should be rejected; or it is clearly
  project-sized, so it needs a design document the user has to approve. **Here a doubt about size is settled as not project-sized**, the reverse of Promote
  step 2's own rule, which would leave most refactors behind. An item that turns out unclear after its `start` is released with `stop <id> --abandon` and left.
- The board offers the left items again under **Answer and finish**, so nothing is lost by leaving one. A guessed plan is what costs.

**`[backlog-group-finish]` — the user is there, and pressed the button to answer:**

- **Look at every id first** (`show`, and the code it names), then ask everything you need in one round before the first claim, with AskUserQuestion. Then groom,
  one claim at a time, with the answers. Do not open a second round, and do not invoke `superpowers:brainstorming`: a detail that comes up later is settled as in
  a group and written into the plan.
- An item that is clear already is groomed without a question. An item you think should be rejected is asked about, and rejected only on a yes that comes with a
  reason and a condition that would change the answer.
- An item nobody answered for stays unclaimed. Name it with its question in your last message.
- A project-sized item is not worked here. Name it as one that needs a groom of its own.

**An id that is already groomed, or that somebody else holds, is skipped and named, in all three cases** — both markers and a typed prompt. Under a marker that
includes an "already in progress" refusal you would otherwise ask the user about: never take over a `started:` stamp you did not set. A tracker claim older than
15 minutes needs no question, because `start` retires it.

## In a tracker project

A project whose `backlog/source.json` says `github` has no item files: the three verdicts below are unchanged in every judgement they ask you to make, and
every WRITE goes through the API instead of through a file. The differences are these, and they are worth reading before you pick a verdict rather than after.

**`show <id>` prints the body.** In a files project it deliberately prints the path and the frontmatter only, and you open the file yourself; here there is no
file, so `show` is the whole item. Use `show <id> --json` when you are about to patch the body — you need the `updatedAt` it carries.

**Every text you hand to a command goes through a file in this session's own directory.** Make it once, before the first one:

```bash
mktemp -d
```

The path it prints is `<tmp>` in every command below. Type that literal path each time: a shell variable does not survive from one Bash call to the next. Never
use a fixed path instead. Two groom sessions on one machine would overwrite each other's file, and one item's plan would land on another's issue.

**Only groom patches a body, and it does so through one command:**

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" body <id> --body <tmp>/item.md --if-updated-at <updatedAt from show --json>
```

`--if-updated-at` is not ceremony. It is what stops two machines' grooms from silently overwriting each other: the server re-reads the issue and refuses if its
body changed since you read it. Your own `start` and `heartbeat` move the issue's stamp too, and they do not count — only a body edit does. **A refusal
that says `changed since you read it` means re-read and re-apply** — `show --json` again, redo your edit against the body you get back, and call `body` again
with the new stamp. Never work around it. **Re-reading cures no other refusal**, such as `sync is off for <repo>`: relay the sentence as printed and stop
retrying; if the groom ends there, "If the session ends without a verdict" below applies.
**Run `body` as a command of its own, and run `stop` only after `body` exits `0`, or when the groom ends on such a refusal** — never chain `stop` after it with
`;`, which runs `stop` even when `body` is refused. A `body` refused for a concurrent edit must leave the claim in place for the retry; releasing it means the
retry needs a second `start`, and that leaves a second claim comment on the issue that is never deleted. **A `body` that exits `6`** — the API took the write
and did not answer within 90 s — may have landed: run `show <id> --json`, and call `body` again only if the body you get back is not yours, with the stamp it
carries. Do not run `stop` until the body is.

**`body` pins the issue's body to your live claim** — which is why it runs before `stop` — and that pin is what vets an item filed from outside the repo
(`"unvetted":true` in `show --json`): no execute gate runs one until a groom of ours has pinned it. Without a live claim of this session's the write still
lands, unpinned; a pin that was due and failed is one `warning:` line on stderr, and `body` still exits `0`.

**Promote** is two calls rather than a write-then-move: file the new task with `new tasks "<title>" --body <tmp>/task.md --from #<n>`, then close the original
with `move #<n> done --outcome <tmp>/promoted.md`, whose text is `Promoted to #45.` The closing comment is what `promoted-to:` was in frontmatter; the server
prepends the matching `_From #<n>._` line to the new issue.

**Reject** is `move <id> out-of-scope --outcome <tmp>/rejection.md`, carrying the three rejection headings as the closing comment — and it does **not** rewrite
the body. That is deliberate: the body is what was asked for, the comment is the decision about it, and a rejection that edited the original would destroy the
record it exists to make.

**Plan the fix** is `body`, above, and then the score.

**`plan-check` comes after the score and before `stop`** ("Check the plan before you release"). On a promote its `<id>` is the number `new` printed, and a gap
there is filled with `body` on that same number. `plan-check` only reads. Exit `5` or `6` means the API did not answer, which says nothing about the plan.

**The score is a label, set by a command of its own** (`references/points.md`): `points <id> <n>`, after `body` or `new` exits `0` and before `stop`. On a
promote `<id>` is the number `new` printed. It touches the label and never the body, so it cannot make a later `body` refuse. A failed one is reported and never holds
the groom up.

**The runner-fix marker is a flag on that one `body` call, and on `new` for a promotion.** Where a files groom adds `runner-fix: true` to the item's own
frontmatter (see both verdicts below for exactly when that judgement applies — it has not changed), a tracker item carries a `runner-fix` label instead, and
there is no file to write a line into:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" body <id> --body <tmp>/item.md --if-updated-at <updatedAt> --runner-fix
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" new tasks "<title>" --body <tmp>/task.md --from #<n> --runner-fix
```

`--no-runner-fix` removes it, for the groom that decides an item no longer repairs the runner. **Passing neither leaves the label exactly as it is** — which
is what makes a re-groom safe: a body patch that said nothing about the marker would otherwise clear a decision somebody made deliberately. Passing both
is a usage error, exit `1`, with nothing sent.

**"Already in progress" reads differently here.** The refusal names the holder's session and the machine it is on, how long ago its heartbeat was, and —
after `—` — the id and machine of THIS session, so the two are comparable without going looking for either (bug-45, bug-46). A claim recorded before bug-46,
or by a build that does not send one, has no machine to name: there the line degrades whole and names neither side's, because "their session, nowhere" printed
beside "ours, here" is exactly the reading this skill must not take. Either way:

- **Stale past 15 minutes** — the protocol retires it for you the moment you claim. The takeover is `start <id> --as groom` alone; do **not** `stop --abandon`
  first, and do not ask the user. A dead claim is litter, not somebody's property.
- **Live, held on ANOTHER machine** — that is another session working right now. This is the three-way question this skill has always asked the user,
  unchanged, and the answer is theirs. **A holder you cannot find locally is not a dead holder** (bug-46): a session id names a transcript under
  `~/.claude/projects/` on exactly one host, so `ls` and `ps` answer "no" for every claim taken on another machine, live or dead. The heartbeat age in the
  refusal is the liveness evidence; the holder's machine, when the claim records one, is why the local search was always going to come up empty.
- **Live, held on THIS machine by a session that is gone** — a session killed mid-item releases nothing, so its claim stays live for the rest of the fifteen
  minutes with nobody behind it. This is the one case a session may take the item back, because this is the one machine that can check:
  `abort <id>` releases the claim with `reason: 'aborted'`, keeping its counters, and then `start <id> --as groom` succeeds. It refuses unless the claim's host
  is this one AND Claude Code's session registry shows no running process for the holder, so a live neighbour on this laptop is safe from it — and refuses
  too when it cannot read that registry. A board-dispatched session is one `claude -p` process per turn, so while it waits on a reply it has no registry entry and reads as gone — check the dashboard before aborting its claim. The board's **Release claim** in the item modal is the non-terminal equivalent of `abort` (#225) — and for a session the board itself dispatched, **Stop & release** stops the session first. Do not reach for it on the
  bullet above: on a foreign claim an unfindable session id is bug-46's false negative, and `abort` refuses that claim anyway.

**`Groomed on disk only` is NOT printed for a tracker project.** There is nothing on disk and nothing to commit: the groom is on GitHub the moment the call
returns, visible to every machine, and an orchestrator run reads it from there. Printing it would send the user looking for a file to `git add` that does not
exist. The line and its whole section below apply to a files project only.

**Heartbeat between long steps.** A groom that spends ten minutes reading code with no `heartbeat <id>` has a claim another session is entitled to retire. It
is not a way to ask whether the item is still yours: only the holder may beat, so a heartbeat on another session's claim is refused naming both of them, and
`show`'s `claim-session:`/`claim-host:` and `this-session:`/`this-host:` lines are the reading to take.

## Refusals — rule these out before picking a verdict

- **Unknown id.** `show` and `move` both exit `1` naming it. Relay that message; don't guess a path yourself.
- **Already in `out-of-scope/`.** Rejection is terminal, and the tool itself enforces this one — a second `move <id> out-of-scope` on the same id exits `1` with
  a message saying so. Tell the user to capture a fresh item instead of trying to resurrect this one.

Reject has one more refusal of its own — see its section below. It doesn't apply to Promote or Plan the fix, so it isn't listed here with the two above.

## Three verdicts — choose one with the user

| The item is...                                                 | Verdict                               |
| -------------------------------------------------------------- | ------------------------------------- |
| an idea whose shape is now settled enough to plan              | **Promote** — becomes a new task      |
| a refactor whose shape is now settled enough to plan           | **Promote** — becomes a new task      |
| a bug whose cause and fix are now known (or worth chasing now) | **Plan the fix** — filled in place    |
| an open bug, idea, refactor, or task that shouldn't happen     | **Reject** — moved to `out-of-scope/` |

A refactor and an idea take the _same_ verdict for the same reason: neither has a groomed state of its own, so the only thing grooming can do for either is turn
it into a task with a plan. That is why the board never shows a refactor as groomed or ungroomed — being promoted is the state it's waiting for.

Say which verdict you think applies and why, then wait for the user to confirm or pick a different one. Don't infer a verdict silently and act on it — grooming
is a decision made _with_ the user, not a classification you run on their behalf.
Under `[backlog-tick]` the prompt is that confirmation and nobody is there to wait for (see "Am I inside a tick?").

### Mark it in progress

Only once both are confirmed — the item and the verdict — say so on disk, before any of the three verdicts below touches the file:

**Usually they were confirmed before this session started.** A prompt that already named the item and the verdict — "groom bug-23, fill in Cause and Fix, leave
it in `bugs/open/`", or "reject task 5" — _is_ that confirmation, and there is nothing left to wait for: run `start` now, as the very next command after `show`,
before any investigation. A directed groom is the ordinary case, not an exception to the rule above. The gate is about _consent_, never about _sequence_, and a
prompt is allowed to satisfy it in one turn.

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" start <id> --as groom
```

Not any earlier — and not any later. The stamp costs something in both directions. Too early: an item nobody has agreed to work on yet isn't "in progress," and
stamping it ahead of the confirmation above would tell the board a session is running when the conversation might still end in "let's not." Too late: `start`'s
"already in progress" refusal is the only mutex an item has, so every minute before the stamp leaves the item unlocked for a second groom or a `backlog-execute`
to claim, and shows nobody on it on the board — while `groom-elapsed:` and `groom-tokens:` both bill from `started:`, so that same window is invisible in two
counters that are permanent, accumulating and have no supported repair after the fact. A bug whose `## Cause` and `## Fix` _are_ the investigation is where too
late bites hardest: hold the stamp until the verdict is written and you have billed the cheapest minute of the session while leaving the expensive part unlocked
and unrecorded. Nothing sits between `show` and `start` but the verdict decision itself.

This is the same `started:` marker `backlog-execute` writes when it picks up a groomed item — grooming is active work on the item too, and the board's `»`
column (see `skills/backlog/SKILL.md`) now means "someone is on this right now" for either skill, not execute alone.

Exit `1` here is one of two very different things:

- **anything other than "already in progress"** (done, out of scope). A real refusal — relay it the way the Refusals section above relays refusals, and stop;
  there's no verdict to give an item that can't be started.
- **"already in progress."** Not a refusal, and not an answer either — it means the file already carries a `started:` stamp, and the tool cannot tell you whose.
  Read the next section before doing anything else.

### "Already in progress" — find out whose marker it is first

`started:` records _when_, never _who_, so that one message covers three genuinely different situations:

1. **Another session is on this item right now** — a `backlog-execute` mid-fix, or another groom already carrying out a verdict on the same id.
2. **An earlier groom of this same item was interrupted** — crash, `/clear`, context loss — after its `start` and before its `stop`. Nobody is working it; the
   stamp outlived the session that wrote it.
3. **A hand-run `start` left a stamp** nobody is acting on.

Case 1 is not yours to touch. Cases 2 and 3 are stamps that nothing will clear on its own if you decline to: a person can always hand-run
`backlog.mjs stop <id>` — that is how case 3 got there in the first place — but no _skill_ reaches for one it did not set, so nothing will do it unprompted.
Until somebody does, the board shows a permanent false "someone is on this" and every later `backlog-execute start <id>` refuses on behalf of a session that
stopped existing days ago. Proceeding blind is wrong in both directions: guess "stale" on case 1 and a Reject verdict rewrites an item's entire body and moves
the file out from under a running session; guess "live" on case 2 and you strand the very marker you left there last time.

So don't guess — surface it. The refusal message already names the stamp (`bug-7 is already in progress (started 2026-08-28T14:03:07Z)`); print now in the same
shape so you can tell the user how old it is instead of reading a raw timestamp at them:

```bash
date -u +%Y-%m-%dT%H:%M:%SZ
```

A stamp from before timestamps existed is a bare `YYYY-MM-DD` and is only ever aged in whole days — such a value is old by definition, and worth saying so. Give
the user the stamp and its age, say which of the three you think it is and why (minutes old usually means live; hours or days old on an item nobody mentions
working usually means abandoned), and let them decide. This is the same rule as the verdict itself: grooming is a decision made _with_ the user, and "whose
marker is this" is exactly the kind of question only they can answer.

Then, by their answer:

- **A session is live on it.** Stop, and say so. No verdict, no edit, no `move` — the way `backlog-execute` answers the mirror case, under its own heading:
  "Losing the claim race ends this session's work on this item". Groom has more reason to stop than execute does, not less: a Reject replaces the item's whole body and relocates the
  file, so working over a live session here doesn't merely duplicate effort, it destroys in-flight state.
- **The stamp is stale** (case 2 or 3 — and case 2 is exactly the state "If the session ends without a verdict" below exists to prevent, so it is a state this
  skill knows it can produce). Once the user confirms it, take the marker over properly:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop <id> --abandon
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" start <id> --as groom
  ```

  Both lines, in that order. `start` refuses to re-stamp a file that already carries a stamp, so the clear has to come first; and the point of the second line
  is that from here on this is an ordinary groom session — the marker is _yours_, every `stop` below applies exactly as written, and if this session is itself
  interrupted the abandonment section clears it like any other. Clearing without re-taking would leave the item unmarked while you actively work it, which is
  the same lie as a stale stamp with the sign flipped.

  `--abandon` on that first line, not a plain `stop`: the interval between whenever that stale stamp was set and right now is not work anyone did — nobody was
  grooming this item while it sat there over a crash, a `/clear`, or a weekend — and a plain `stop` would bill that whole dead stretch into `groom-elapsed:` —
  and every token this session spent in it into `groom-tokens:` — as if it had been real grooming, permanently, since neither total is ever reset. `--abandon`
  clears `started:` and `phase:` and stamps `updated:` exactly as a plain `stop` does; it just skips the billing that would otherwise turn a stale marker into
  fabricated history.

- **They know a session is live and want to proceed anyway.** Their call, and the only case in which you work an item whose marker isn't yours. Give the verdict
  below as normal, but skip every `stop` it ends with: clearing that marker would tell the board the other session had finished when it hasn't.

One rule holds across all three: **groom never clears a marker another session is actively holding.** Re-taking a stale stamp doesn't bend that rule — it
applies it to a marker whose holder is already gone.

### Promote — an idea or a refactor becomes a task

Written throughout as `idea-N`, because that is the common case. **Every step reads the same for a `ref-N`**: the id, the `--from`, the `promoted-to:` and the
`move ... done` all take the refactor's id instead, and nothing else changes. Where the two genuinely differ is called out in the steps themselves — there is
exactly one such place, step 1's headings.

1. Invoke `superpowers:brainstorming` to settle the idea's `## Open questions` — but only if those questions are real. An idea like "mention the license in the
   README" has none worth a full interactive process; settle it inline and move to step 2. Keep brainstorming mandatory whenever the open questions actually
   need working through — that's the whole reason the section exists. The idea's own `## Problem` / `## Rough shape` / `## Open questions` can stay exactly as
   captured either way — that's the record of how the idea started; only its frontmatter changes, in step 5.

   A refactor has no `## Open questions` to settle — its headings are `## What exists today` / `## Why it should change` / `## Rough shape`. Read the first two
   as the brief instead: they already name the code and the cost being paid, which is what an idea's open questions exist to establish. Brainstorm when the
   _shape_ of the change is genuinely unsettled (three call sites or thirty, one commit or a migration), not merely because a refactor touches existing code.
   Its `kind:` line stays on the refactor and is deliberately NOT copied to the task: `chore` and `debt` describe why the work was owed, and once there is a
   plan the work is simply planned work.

2. Turn whatever came out of step 1 into a plan, written directly into the new task's `## Plan` section — **that section is the plan artifact; there is no
   separate plan document to produce.** Which route you take follows the size brainstorming names out loud in its "Size the Work" step — or the size the user
   overrode it to — not a separate decision:
   - **A project with a written design** → let brainstorming write its design document where it says (`docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`,
     committed in a software repo) and get it approved, then invoke `superpowers:writing-plans` and put its plan's content into `## Plan`. That heading is where
     the plan lives; writing-plans is never asked to produce a standalone file for this. `## Plan` cites the spec — by path on a files project, by permalink
     on a tracker one (step 4) — so the executing session can read the design the plan came from.
   - **A small change**, **a quick, clear task**, or a brainstorm the user opted out of → don't invoke `superpowers:writing-plans` at all — brainstorming's own
     rule for these sizes is to build "through the normal workflow" with no design document, and writing-plans is only ever invoked after a project's document
     is approved. Write `## Plan` straight from what brainstorming already settled in chat. This is not a workaround or a shortcut: it's the correct reading of
     both files together, not a contradiction between them.

   When the size is in doubt between a small change and a project, take the project: reaching for the smaller size to skip the document is the doubt itself, and
   the document is what the person reviewing the groom reads. Under `[backlog-group]` the doubt goes the other way, and a clearly project-sized item is left
   unclaimed ("Several items in one session"). A groom never takes brainstorming's spike route — a spike builds, and a groom never builds.

   These are superpowers 7's size names. Earlier versions called the two routes **Architectural** (the project route) and **Bounded** (the small-change route);
   if the brainstorming skill you loaded still uses those words, map them the same way.

   Every route ends the same way: `## Plan` must come out real and substantive. `backlog-execute` refuses a task whose `## Plan` is absent, empty, or a
   placeholder — an under-planned promote doesn't fail here, it fails later, in execute, and the user won't know why. That's what keeps this requirement
   non-negotiable even after the shortest brainstorm.

   **Score the plan once the plan is drafted and before you write it.** Read `${CLAUDE_PLUGIN_ROOT}/skills/backlog-groom/references/points.md` ("Score a plan"),
   then list the finished items to compare with:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" points-refs
   ```

   What comes out is one of `1, 2, 3, 5, 8, 13` and one line saying why. The line goes into the body in step 4, and the number is set right after it.

3. Create the new task:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" new tasks "<title>" --from idea-N
   ```

   This prints the new task's path and frontmatter, already carrying `from: idea-N`. The title doesn't have to match the idea's own — use whatever fits the plan
   from step 2, whether or not writing-plans was the one that produced it.

4. Write that file: keep the printed frontmatter block exactly as printed — the only lines you add to it are the mark lines, `runner-fix: true` below and, under
   `[backlog-tick]`, `plan-review: true`; `points:` is added by the command, never by hand — then add the six task headings — `## Goal`, `## Plan`,
   `## Test cases`, `## Done when`, `## Verify`, `## Points` — filled in for real. `## Plan` is the one heading `backlog-execute` gates on, but a task that's
   actually executable needs every one of them answered, not just that one.

   **`## Verify` is the checklist execute proves line by line** — the contract below, shared with a bug's (Plan the fix, step 3). It is a separate heading
   rather than a stricter `## Done when` because `## Done when` already has a machine reader: the orchestrator's `verify` stage runs the fenced commands in it,
   behind the tracker allowlist snapshot, and reshaping it into a checklist would tangle with both. `## Done when` keeps exactly that meaning; nothing in the
   orchestrator reads `## Verify`. `backlog-execute` records one `Verify <n>:` line per item in `## Outcome`, and the reviewer checks them off.

   - Spelled exactly `## Verify`, level two. On a task it follows `## Done when`; on a bug it follows `## Fix`.
   - 3–8 lines, each a markdown list item (`- `), numbered by position: line 1 is the first `- ` item.
   - Each line is a yes/no check answered by running something: a named command or test file and what its output must show, a CLI invocation and its exit
     code, or — for anything user-visible when the project's `.mcp.json` configures a browser MCP server — a line starting with the literal
     `In the browser (playwright MCP tools):`, then the page, the action and the expected result.
   - Never a judgement line ("code is clean", "matches the style", "works correctly"): if running something cannot answer it, it is not a Verify line.
   - **A line about the diff must hold before the commit, on a branch that already carries other items' work.** An orchestrated session never commits, and its
     branch is cut from the run's branch, so `git diff origin/main...HEAD` lists the earlier items and not this one, and `git diff --exit-code` fails on the
     item's own edits. Write `git diff --name-only HEAD` plus `git status --short` for untracked files; for "a generator changes nothing", compare checksums
     before and after it runs.
   - **Run each command once before you write its line**, and read what it prints: a test command must name the cases it ran. When the file or the case does not
     exist yet, run the same command on a suite that does. A command that exits `0` and prints nothing proves nothing, however broken the fix is. One you cannot
     run here (it needs another machine, or it publishes) says so on its own line.

   **`## Verify` is not part of groomed-ness.** A bug is still groomed on Cause and Fix, a task on Plan, and an item without `## Verify` executes exactly as it
   did before this section existed — requiring it would flip every item groomed earlier to ungroomed and make the orchestrator skip them. So a groom that
   cannot write a real one still produces an executable item; write it anyway, every time.

   On a project whose backlog lives in a tracker rather than in files, this body becomes the issue's body, rendered outside the repo — so cite a repo document
   by a commit-pinned permalink (`https://github.com/<owner>/<repo>/blob/<sha>/<path>`), never by a relative path and never by pasting the document in. A
   relative path is dead the moment it leaves the tree, a `blob/main` link drifts off whatever was approved when the plan was written, and a tracker caps a
   body's length (GitHub: 65,536 characters), so a long design document pasted in is a body that fails to save. The plan a promote produces still goes in
   `## Plan` as prose either way — the permalink is how that prose cites a standalone spec, not a replacement for it.

   `## Test cases`, `## Done when` and `## Verify` are read by a headless `backlog-execute` session — under the orchestrator that session has no interactive
   browser pane and nobody watching the screen, so every check must be one it can run itself. When the change is user-visible in the browser (client code,
   anything rendered) and the project's `.mcp.json` configures a browser MCP server — this repo's is Playwright — write the browser check as an executable test
   case that begins with the literal words `In the browser (playwright MCP tools):` followed by the page to open, the action to take, and the thing that must be
   visible. The prefix is what tells the executing session which tool the check runs on; a check phrased for a human ("visual inspection", "verify manually") is
   a check that session skips.

   **If executing this task would change `backlog-orchestrate`'s SKILL.md, its CLI (`skills/backlog-orchestrate/tools/orchestrate.mjs`), the reviewer agent
   (`agents/backlog-reviewer.md`) or the dispatch route (`server/src/agents/`), add `runner-fix: true` to the new task's frontmatter** — that exact key
   spelling, hyphenated. The orchestrator hoists a marked item to the front of its queue, so the rest of the run is not executed by the version this item exists
   to repair. It is a judgement, which is why it is asked here and not derived from paths: most `skills/` edits do not affect a running orchestrator, and a
   dispatch-route fix that does need not name any of those paths.

   **Then set the score**, on the new task's id, never the idea's or the refactor's:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" points task-N <n>
   ```

   A failure here is reported and the groom goes on; the task is simply not scored.

   **Then check the new task's body**, and fill what is missing before you go on ("Check the plan before you release" below):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" plan-check task-N
   ```

5. Only now edit the idea: add a `promoted-to: task-N` line inside its existing frontmatter block, before the closing `---`, leaving every other line untouched.
6. Release the marker on the idea — not on the task step 3 just created; nobody has started working that yet:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop idea-N
   ```

   `stop` doesn't check location, so running it here rather than after the move below is a style choice, not a requirement — a session resuming after an
   interruption that already moved the idea to `done/` can still run this and clear the stamp there. Skip this line entirely in one case only: you are working
   over another session's live marker because the user chose to — see "Already in progress" above. If you re-took a stale stamp there, the marker is this
   session's own and this line runs as written.

7. Move the idea:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" move idea-N done
   ```

8. Print the **Groomed on disk only** line (below), naming the _new task's_ path from step 3 — not the idea's. The task is what a run would pick up; the idea is
   done.

If you're resuming this after an interruption, `show` the idea first and check whether a task carrying `from: idea-N` already exists before creating a second
one.

### Plan the fix — bug stays a bug

1. Invoke `superpowers:brainstorming` only if the fix actually needs design work — a diagnosed one-line fix doesn't. Find the cause in the code, so `## Cause`
   can cite `file:line`.
2. Search the whole repository for the same defect, once the cause is known: look for the call or pattern the cause names, not for the symptom's wording.
   Include tests, scripts and the other skills' tools, because several tools keep hand-copied twins of one rule. The most common reason a fixed problem comes
   back is that the reported place was repaired and its copies were left. What the search finds goes into the edit of step 3:

   - **Every site with the same defect**, as `file:line` in `## Affects`. `## Fix` says which of them this item fixes and which are left, each left one with
     a reason.
   - **One `Sibling search:` line in `## Fix`**, in exactly one of these shapes, holding the search you actually ran — `backlog-execute` runs it again, and the
     reviewer after it:

     ```
     Sibling search: <command or query> — <n> sites, <f> fixed here, <l> left
     Sibling search: <command or query> — none found
     ```

     `<n>` counts the reported site too, so `<n>` is `<f>` plus `<l>`; `none found` means no site beyond the reported one. Write the line when nothing was found
     too: without it, nobody can tell an empty search from a skipped one.
   - **One shared home for the rule and one guard test, named in `## Fix`** — when there is more than one site, or when the same cause was fixed before (look at
     the closed items, and at `git log` for the cited lines). The guard bans the pattern everywhere it looks and lists only exceptions, each with a reason: a
     guard that lists the known sites cannot see the next one, which is how routes outside a guard's list of seven drifted while it stayed green (#889). Where
     one shared home is impossible — a skill's `tools/` may import nothing from another skill, `server/` or `shared/` — the guard is a test that runs one table
     of cases through every copy. When you name a guard, `## Verify` carries a line for it.
   - **A one-site bug whose search found nothing needs no guard**, unless that cause was fixed before.
   - **A site too large for this change** is left with the reason `needs its own item` and named in the final message, so a person can file it with
     `backlog-capture`; never file it from here.

   **Score the fix once the fix is drafted and before you write it**, as Promote step 2 does — "Score a plan" in
   `${CLAUDE_PLUGIN_ROOT}/skills/backlog-groom/references/points.md`:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" points-refs
   ```

3. Edit `## Cause` and `## Fix` **in the bug's own file**, replacing `unknown` with the real answer, and add step 2's results in the same edit. No new file, no
   promotion, no id churn — a bug stays a bug from capture through to done, so the whole story of one defect lives in one place.

   When the defect is user-visible in the browser and the project's `.mcp.json` configures a browser MCP server — this repo's is Playwright — end `## Fix` with
   the browser check that proves the defect gone, beginning with the literal words `In the browser (playwright MCP tools):` followed by the page to open, the
   action to take, and the expected result. Same reason a task's `## Test cases` carries one — the headless session that executes this fix can drive that
   browser, and it only will if the fix names the tool.

   Write `## Verify` after `## Fix`, in the same edit that fills Cause and Fix — on a tracker project, the same `body` call. Its contract is Promote step 4's:
   3–8 `- ` lines, each a yes/no check answered by running something, a browser one carrying the same prefix. It is not part of groomed-ness either, so a bug
   without it still executes; write it anyway.

   Write `## Points` right after `## Verify`, in the same edit: one line saying why the fix has the size it has, never the number itself.

   **If fixing this bug would change `backlog-orchestrate`'s SKILL.md, its CLI (`skills/backlog-orchestrate/tools/orchestrate.mjs`), the reviewer agent
   (`agents/backlog-reviewer.md`) or the dispatch route (`server/src/agents/`), add `runner-fix: true` to the bug's own frontmatter** — that exact key spelling,
   hyphenated. The orchestrator hoists a marked item to the front of its queue, so the rest of the run is not executed by the version this bug exists to repair.
   It is a judgement, which is why it is asked here and not derived from paths: most `skills/` edits do not affect a running orchestrator, and a dispatch-route
   fix that does need not name any of those paths.

4. Set the score — a failure is reported and the groom goes on — then check the body and fill what is missing ("Check the plan before you release" below), and
   then release the marker, each as a command of its own:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" points <id> <n>
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" plan-check <id>
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop <id>
   ```

   Skip the `stop` only if you are working over another session's live marker at the user's explicit request — see "Already in progress" above; that marker
   belongs to another session, not this one. A stale stamp you re-took is your own, so this line runs.

5. Print the **Groomed on disk only** line (below), naming the bug's own path — the one `show` printed; it hasn't moved.

That's the entire verdict. It's the one that never calls `move`, so `stop` is simply its last command rather than something to place before a move — the bug
stays in `bugs/open/`, now groomed, until `backlog-execute` finishes it and archives it to `bugs/done/`.

### Reject — out of scope, open items only

Check the global Refusals above first (unknown id, already-terminal). Then this refusal, which belongs to Reject alone: **refuse anything already in `done/`, in
any section.**

Reject replaces the item's _entire_ body (step 2 below) — and a done item's body is a record, not a draft. An idea's record is `promoted-to:`, naming the task
it became. A bug's or task's record is `## Outcome`, naming what was done and the command output that proved it. Rejecting a done item would silently destroy
whichever of those it holds, and nothing stops that but this paragraph: the tool has no notion of "done" blocking a move to `out-of-scope/` —
`move <done-id> out-of-scope` succeeds whether the id is a bug, a task, an idea or a refactor — and nothing else in this file checks it either. If `show` puts
the id under a `done/` directory, stop here and say so.

If finished work turns out to have been a mistake, that's a **new item** citing the old one — that's what `from:` exists for — not a rewrite of the record
proving what was actually done.

Otherwise, for an open bug, idea, refactor, or task:

1. If the user hasn't already given a rejection reason and a condition that would change the answer, ask for both — same as `backlog-capture` requires at filing
   time. Don't invent either one — that rule is about the skill not answering for the user, not about needing someone else in the room, so a solo user answering
   their own question satisfies it fine.
2. Replace the **entire** body with the three out-of-scope headings, verbatim: `## What was proposed`, `## Why rejected`, `## What would change the answer`.
   Whatever headings were there before — a bug's `## Symptom` / `## Repro` / ..., a task's `## Goal` / ... — are gone. This is a full rewrite, not an addition.
3. Add a `rejected: <today>` line to the frontmatter, in the same `YYYY-MM-DD` format as `created`.
4. Release the marker, before the move below:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop <id>
   ```

   Same reasoning as Promote's release: `stop` doesn't check location, so this could run after the move too — a session resuming here after an interruption that
   already moved the item into `out-of-scope/` can still clear the stamp there. Skip this line only if you are working over another session's live marker at the
   user's explicit request — see "Already in progress" above; that marker belongs to another session, not this one. A stale stamp you re-took is your own, so
   this line runs.

5. Move it:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" move <id> out-of-scope
   ```

   The id and filename never change — `move` only relocates the file; it never renames it and never touches its bytes. A rejected `bug-7` is still
   `bug-7-<slug>.md`, now living under `out-of-scope/`.

## Write before you move

Write the file first. Call `move` only once that write is on disk. A failed write leaves the item exactly where it was; a moved file with a half-written body is
the one state re-running this skill cannot repair. This applies to promote's idea and to every rejection — plan-the-fix never calls `move` at all, so it doesn't
arise there.

The commit a plan was written against is stamped for you: `new` writes `groomed-at:` for a bug or task, and a groom `stop` re-stamps it, so
`backlog-execute` can measure how far the code has moved under that plan since — never write the key, or the tracker footer, by hand.

## Check the plan before you release

Run `plan-check <id>` before you release any item you planned, in a group or alone: the new task's id after a promote, the item's own after a plan, never for a
reject. It reads the body and prints one line per thing it lacks: the plan (a bug's cause and fix), a reference to a real file, `## Verify`, `## Points`.

- **Exit `0`** — complete. Release.
- **Exit `4`** — something is missing: fill the gaps and run it again. Fill them for real, because the check only sees that a section is there. When you cannot
  fill one, name it in your last message and release the item all the same: a claim is never held for it.
- **Any other non-zero exit** is a failed check, not a thin plan. Say so in your last message, and release.

## Groomed on disk only

A groom that leaves an item executable ends by printing this line, verbatim, with `<path>` replaced by the real path of the item a run would pick up:

> Groomed on disk only. A run reads `<path>` at the commit it starts from, so commit it before `/backlog-orchestrate` — uncommitted, the gate skips it as
> ungroomed.

Print the path rather than describing it: that's what lets a `git add` be pasted straight off the line.

Why a fixed line and not a judgement call: `backlog-orchestrate`'s gate reads each candidate's content **at the ref its worktree is created from**, never off
the working tree, because those are the only bytes a dispatched session will ever see. An item groomed a minute ago and not committed therefore arrives at that
gate as ungroomed and is skipped — `not committed on <base> — the worktree this run creates from <base> would not contain backlog/…`, where `<base>` is the
branch that run was started on (`main` unless it was told otherwise). That verdict fired five times
across three projects in the 2026-09-06 sweep, and each one cost a run slot and a person a second trip. This skill is what creates the uncommitted state, so it
is the only place the sentence can be said at the moment it becomes true. It stops there: in place the commit is the user's own act, since no in-place groom
commits for them (`--finish pr` is the one mode that does, in a worktree of its own), and `backlog.mjs` has no notion of whether a file is committed — giving it
one would make the registry's writer a git
reader for a message this file can print by itself.

**Not printed for a rejection, and not for an idea or refactor left as one.** A rejected item is closed and an un-promoted idea is not a candidate, so no run
would pick either one up and committing it changes nothing about that.

**Not printed in `pr` mode.** The sentence stays exactly as above and is still the in-place ending; a `--finish pr` groom commits what it wrote in its own
worktree and opens a PR, so there is no uncommitted state for the line to warn about, and the final message carries the PR instead
(`references/pr-mode.md` §9). Once that PR merges and the local `<base>` is pulled — a run cuts from local `<base>` — an orchestrator run on it sees the
item.

## If the session ends without a verdict

If the user walks away mid-groom — no verdict given yet, or one chosen but the steps above never finished — clear the marker before the turn ends:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop <id>
```

A stamp left on the file reads on the board as a session still actively working it, long after this one is gone. Worse, the next `backlog-execute start <id>` on
the same item refuses with "already in progress" — for a session that no longer exists to finish anything. That is the exact state "Already in progress" above
has to untangle by hand, one conversation later; clearing it here is what keeps it from arising at all.

Skip this whenever there is no marker of this session's own to leave behind. **That sentence is the whole test — apply it, don't match against a list of
cases**, because the ways to end up holding no marker are not enumerable in advance. Both live-session outcomes in "Already in progress" above are examples: you
stopped because another session holds the item, or you are working over that live marker at the user's explicit request — either way the stamp on disk is
somebody else's and clearing it here would be the same lie in reverse. So is a `start` that refused outright, on a done or out-of-scope item: you never took a
marker, and `stop` is permissive enough to strip the `started:` an archived item keeps as history, which is a real record erased for nothing. So is having never
reached `start` at all.

The one case where this section _does_ apply after a refusal is a stale stamp you re-took with `stop` then `start` — the marker is this session's own from that
point on, and everything here holds for it in full.

**In `pr` mode** this `stop` runs in the tree the groom cut, under the same test, and then `references/pr-mode.md` §7 removes that tree and its branch — only
while the branch has nothing of its own, and never anything a person might want — and says `nothing to commit — no PR` with the reason.

## Next

A promoted idea or a fixed-in-place bug is ready for **`backlog-execute`** — and, once committed (in `pr` mode: once its PR merges into `<base>`), for
**`backlog-orchestrate`** too. A rejected item is closed —
nothing further happens to it. Either way, `/backlog` shows the updated board.
