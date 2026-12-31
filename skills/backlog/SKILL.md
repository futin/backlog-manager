---
name: backlog
description: >-
  Print the backlog board — the open bugs, ideas, tasks and refactors in this repo — read-only. Use for /backlog, "what's open", "show my backlog" or "what am I
  working on next". Not for filing an item — that is /backlog-capture.
trigger: /backlog
---

# /backlog — the read-only board

One command, and it changes nothing on disk:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" board
```

This skill only reads `backlog/` and prints what's open. No moves, no captures, no
edits — it never touches an item's file. If the ask is to log a bug, note an idea, or file
anything new, hand off to `backlog-capture` instead of doing it here.

## The command

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" board
```

Prints four headers, in this fixed order, every time — `bugs`, `ideas`, `tasks`,
`refactors` — including `(0 open)` for a section with nothing in it. `out-of-scope/` never
appears here: those items were already decided against, not left open.

One section only:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" board --section bugs
```

`--section` takes `bugs`, `ideas`, `tasks`, or `refactors` — not `out-of-scope`.

Machine-readable:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" board --json
```

Each row is `<id>  <age>d  <title>`. A `»` before a title means someone is on that item
right now — `backlog-execute` marks it when it picks the item up, and `backlog-groom`
marks it too, for as long as a groom session is actively deciding that item's verdict.
The column only appears when something on the board is in progress, so a board without
it isn't hiding anything.
`--json` carries the same thing as `started`, the UTC timestamp the work began (`""` when
nobody has started it; a bare `YYYY-MM-DD` on items picked up before it stamped a time).

## Story points

Two commands, the same in both kinds of project. `backlog-groom` runs them; run them by hand only when the user asks about or corrects a score.

- `points <id> <1|2|3|5|8|13|none>` sets a bug's or a task's story points, or clears them. In a files project it rewrites the item's `points:` line and nothing
  else, and the change stays uncommitted. Points say how much work an item is; the one thing that skips an item for its
  score, or for having none, is a limit a person set, on the board's Orchestrate sheet or for the tick.
- `points-refs [--unscored]` prints finished items a new plan can be compared with, up to two of the newest per score: points, id, title. With `--unscored` it
  prints the items that still need a score, and that form alone prints execute tokens, between id and title. It writes nothing.

## In a tracker project

A project whose `backlog/source.json` says `github` has **no item files**: its items are GitHub issues, and every command above routes through the
backlog-manager API running on this machine, which holds the credential. Nothing about how you invoke them changes — `board`, `board --section bugs` and
`board --json` print the same thing off the same tool. What changes is what has to be true for them to work, and the vocabulary for naming an item.

**The stack must be running.** There is no offline mode and deliberately no queue: a write parked on one laptop would be a second source of truth for an item
nobody else can see. A refused connection is **exit `5`**, naming the port and both ways to start the stack (`pnpm run dev`, `pnpm run docker:up`). Treat it
exactly like exit `2` — a precondition to fix, not a backlog to report.

**An API that takes the request and never answers is exit `6`**, after 90 s — and so is one that drops the connection mid-answer, whose sentence says
`dropped the connection` instead. Something is listening, so starting the stack is not the fix. A read (`board`,
`show`) says `nothing was written` and can simply be run again. A write says `the write may have landed; run \`show <id> --json\` before retrying` — the
server may have reached GitHub before it stalled, so read the item back and retry only what did not land. Never retry a write blind.

**An item is `#31`.** `31`, `#31` and the full URN `gh:<owner>/<repo>#31` all name the same issue, so use whichever the context hands you; a file-shaped id
(`task-31`) is refused with its own message, because in a tracker project there is no such thing. A URN naming a different repository is refused too.

The commands and flags that exist only here, one line each:

- `show <id>` prints the item's URN, a frontmatter-shaped block, `---`, and then **the body** — there is no file for a skill to read afterwards, so this is
  the whole of what an item says. `show <id> --json` adds `updatedAt` and the current claim, which `groom` and `stop` both need.
- `new <section> "<title>" --body <file>` — `--body` is REQUIRED here (and refused in a files project): with no file to write, the body travels with the
  request. Prints three lines: the id, the url, the URN.
- `move <id> done|out-of-scope [--outcome <file>]` — the outcome file becomes the issue's closing comment. A bare or repeated `--outcome`, or any other
  token, is usage exit `1` and sends nothing: the issue stays open.
- `start <id> --as groom|execute` takes the item by posting a claim comment; `--as` is required, because the claim records which phase is running.
  `--next "<ids>"`, beside `--as groom` only, puts the ids a session has not come to yet on the claim, and every board shows them as queued for groom.
- `heartbeat <id>` says this session is still alive. **A claim reads stale after 15 minutes without one**, at which point the next session to contest the item
  retires it — so heartbeat between long steps. It is NOT a test of whether the item is yours: only the holder may beat, so a heartbeat on somebody else's
  claim is refused naming both sessions. To ask who holds an item, read `show`'s `claim-session:`/`claim-host:` and `this-session:`/`this-host:` lines. A
  holder on another machine is the ordinary case, not litter: an empty `claim-host:` means the claim was written before machines were recorded, never that
  the holder is on this one.
- `comment <id> --body <file>` appends a comment without moving anything.
- `body <id> --body <file> --if-updated-at <iso>` replaces the item's body, refusing if the body changed since you read it (a claim's own label or comment write does not count). Only `backlog-groom` uses it.
- `review <id> on|off` sets or clears the issue's `in-review` label — the guard every gate reads as `a PR is open for this item`, so pushed work waiting on a
  reviewer is never executed twice. `backlog-execute` in `pr` mode runs `on` after its last push, whether or not the PR opened. The claim covers the earlier
  pushes, one after each commit: a label there would keep the next session from taking the branch over. In `in-place` mode it runs `on` in place of closing the
  issue, so committed-but-unpushed work is guarded too; run `off` yourself when the PR closes without merging or the in-place work is dropped.
  A `Refs #<n>` PR merged into the default branch stops the guard blocking by itself (the board derives it); `off` then only tidies the label.
  Refused in a files project, which has no label to carry it.
- `plan-review <id> on|off` sets or clears the issue's `plan-review` label — the guard every gate reads as `this plan awaits review`, put there by an unattended
  `backlog-tick` groom so a plan nobody has read is never executed. `off` is how a person approves it. Refused in a files project, where the mark is a
  `plan-review: true` frontmatter line: delete it and commit.
- `unhold <id>` clears the hold an orchestrator run left on an item it stopped for a person — the guard every gate reads as `a run stopped this item for a
  person — clear the hold first`. The board's `Clear hold` does the same. Run it only when the user asks for it, never to get an item past a refusal: the hold
  means somebody has to look at a worktree or answer a question first. Refused in a files project, which keeps no claim to read a hold off.

## Print it as returned

Show the command's own output as-is. Don't re-summarise it, re-sort it, drop rows, or
turn it into prose — the tool's ordering and completeness are the contract. A board you've
reworded is a board the next reader can't trust to be complete.

## Exit codes

- **`0`** — normal. Show the board.
- **`2`** — not inside a git repository, so there is no backlog here to read. `cd` into
  the project first, then rerun.
- **`3`** — no `backlog/` store in this repo yet. Run **`backlog-capture`** — it creates
  the store on its own. Do not run `init` by hand: creating the store belongs to exactly
  one skill, and it isn't this one.
- **`1`** — the board still printed, but at least one open item's file is malformed (its
  path is named on stderr). Show whatever printed anyway — that's a real, partial board,
  not a failed command.

## Connecting a project to GitHub

`backlog.mjs` carries one command this skill does not print a board with, and it is here because this
file is where the tool's commands are documented:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" connect github [owner/repo] [--no-forms]
```

It writes `backlog/source.json` — the committed marker that tells every machine's board this project's
items are GitHub issues rather than files — and, unless `--no-forms`, four issue forms under
`.github/ISSUE_TEMPLATE/`, one per type, each pre-applying its `type:*` label and carrying that
section's `## ` headings so an issue filed in the web UI has the skeleton the board reads. It prints
the files to commit and writes nothing else: the registry is untouched, no network call is made, and
the marker does nothing until it is committed and the machine running the board has pulled it.

It refuses rather than guesses: inside a linked worktree, outside a git repository, with no
`owner/repo` argument and no GitHub `origin` to take one from, on a project that still has item files
under `backlog/` (that is `import`'s job), and on a project that already has a marker.

## Moving an existing project onto GitHub

`connect` is for an empty store. A project whose items are already files is moved by `import`, which is a one-shot migration of the whole `backlog/` store:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" import github [owner/repo] [--no-forms]
```

Run it with the Bash tool's `timeout: 600000`. The writes are paced, so an item costs about 2-4 seconds and a store of some 50 items already outlasts the
two-minute default; about 150 fit in the ten-minute maximum. A run that is killed or times out is resumed by running the same command again, as often as it
takes: it picks up from the `bm:imported` footers.

The order is the whole design. It writes `backlog/source.json` and the issue forms FIRST, because the server refuses every item write to a project whose marker
still says `files`. Then one issue per item, open items by `created` then done then out-of-scope, one request a second (`BM_IMPORT_PACE_MS`): each body keeps
the item's own text and gains a `bm:imported` footer carrying the old id, the `created` date and the `tags:`. Two things a groom left in the frontmatter move
with the item: `plan-review:` becomes the `plan-review` label in the same request that creates the issue, so a plan nobody has approved stays blocked, and a
bug's or task's `groomed-at:` becomes the `bm:groomed-at` line above the footer, so `drift` still measures from the groom. An item with any of the four counters
is given one
synthetic claim which is released immediately with those counters billed onto it, before the item is closed — a claim cannot be taken on a closed issue. So a
done item, and a rejected item that started life as a bug, task, idea or refactor, are both created open (the rejected one under its original section, keeping
its `type:*` label) and closed by a later request; only a born-rejected `oos-N` is created closed. A done item's `## Outcome` — the last one outside
a code fence — becomes its closing comment rather than part of the body. Then a second pass rewrites every cross-link (`bug-2` becomes `#5`, `from:` becomes a
`_From #4._` line) now that every number is known.
Only then are the item files deleted, and the files to commit are printed — the marker and the deletions are one change and have to be committed together. It
never commits and never pushes.

It refuses rather than guesses, and each refusal leaves the project exactly as it found it: inside a linked worktree; outside a git repository; on an unreadable
marker, an explicit `{"kind":"files"}` marker, or a `github` marker with no item files left to move (already done); on a store with no item files at all (that is
`connect`); with no `owner/repo` argument and no GitHub `origin` to take one from; with uncommitted or untracked changes under `backlog/`, or a HEAD that is on no
`origin/*` branch (the truncation link below pins files at HEAD, so HEAD has to be pushed); on a malformed item file, a refactor whose `kind:` is neither `chore`
nor `debt`, an OPEN item with a `started:` stamp — somebody is working it — or an `oos-N` file carrying any of the four counters, whose issue would be closed
at creation where no claim can bill them (remove them from the frontmatter first). Exit `5` means the stack is not running; nothing has been written.

A failure mid-run stops at the item it names, writes nothing further and deletes nothing. Run the same command again: `import` reads the `bm:imported` footer off
every issue on the tracker, skips the items it finds there, bills the counters of an item whose open issue shows none, closes a `done/` or `out-of-scope/`
item whose issue is still open, and carries on. When the stopped run's own claim still blocks that billing, the import says which item, leaves its issue open,
does the rest, and ends with `import not finished`: every item file is kept and nothing is to be committed — run it again after 15 minutes. The footer is
the whole record — it is on the tracker, where a crash cannot lose it. The `backlog/source.json` the first run wrote needs no commit first: while no commit
carries it (untracked or staged), a resume leaves it out of the uncommitted-changes check. Every other change under `backlog/` — a hand edit to a committed
marker included — still refuses.

A resume believes a footer only when it is the last thing in the issue's body (a `bm:groomed-at` line below it is fine) and only on an issue filed by somebody
with confirmed write access, because anyone can write one into an issue on a public repository. In three cases the command exits `1` before writing anything and
names the issues:

- **Filed by somebody without confirmed write access** — not yours: remove the footer from that issue. Yours: run the same command again once the server has
  synced and confirmed the author's permission; a server too old to report it needs an update first.
- **Two issues of yours name the same item** — remove the footer from the one that is not that item's import.
- **An issue of yours carries an item's marker line, but not in a footer that ends the body**, and no other issue of yours is that item's import — text was added
  below the footer: move the footer's two lines back to the end. The issue only quotes a footer: remove the marker line.

Removing or moving a footer edits somebody's issue, so show the user the refusal and let them decide; never do it on your own.

Three things do not survive the move. A body over GitHub's 65,536-character cap is cut at a `## ` heading boundary and gains a line linking the full file at
HEAD. `tags:` live in the footer only, since the tracker's label set is a closed seventeen. And the file's git history stays in the repository — the issue is dated
by its `created` frontmatter, not by the commit that filed it.

A frontmatter key the import does not know stops nothing: it prints `<id>: not carried over: <keys>` on stderr, one line per item, before it writes anything. A
`groomed-at:` that is no commit hash is named the same way. Pass those lines on to the user, because the files are deleted at the end. An issue that an older
version created without its `plan-review` label is not repaired by a resume, which cannot tell a lost mark from a plan approved since:
`backlog.mjs plan-review <id> on` puts it back.

## Next

An item on the board is rarely done being planned:

- Shape not settled yet → **`backlog-groom`** turns it into something executable.
- Already planned and ready → **`backlog-execute`** builds it.
