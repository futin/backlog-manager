# backlog-orchestrate — why the rules are what they are

Every rule in `SKILL.md` still states itself there, in full, as a rule. What lives here is the _evidence_: the run that broke, the command that was measured,
the failure that was watched happening. None of it changes what you type.

Read a section of this file when you are about to argue with the rule it explains — when a rule looks like overcaution, or like something a tidier edit could
simplify away. Every one of these was written after the failure, not before it.

Headings match the section of `SKILL.md` the rule lives in.

---

## Where commands run

**The run that appeared to vanish.** The tool resolves _which project it is acting on_ by walking up from its own cwd to the first `.git` it finds. A linked
worktree has its own `.git` (a file, not a directory), so a worktree cwd used to resolve to the worktree itself and key the run file under a directory nothing
else ever reads. `status` then reported "no run exists" for a run that was very much alive.

Since bug-2 the tool refuses that outright rather than resolving it. The failure is loud now, but the rule is unchanged and still yours to keep — a refusal
mid-run is still a run that stopped.

**The scope is wider than the `cd`s this file prescribes.** _Anything_ that leaves the shell inside a worktree arms it. The run that surfaced this was broken by
a one-off `pnpm exec jest --version` probe — not by any command the skill told anyone to run.

**Why a bare `cd` was worse than it looked, before the refusal existed.** `watch` exited `3`, which §4 documents as "still running, call me again"; §4 duly told
the session to call `watch` again as many times as it takes; and the run looped until somebody killed it. The exit code that means "no run exists" and the exit
code that means "call me again" are the same `3`, which is survivable everywhere except here.

**Why the way back is spelled out.** On 2026-12-23 (`run-20261223-134153`) a driver ran a bare `cd` into an item's worktree to look at a lockfile diff. Claude Code
answered the new cwd with an environment note: this is a git worktree, run everything from here, do NOT `cd` to the original repository root. The body forbade the
`cd` but named no way back, so the driver obeyed the note, dispatched the item by hand, asked the user for permission to return and ended its turn. Nobody was
there. It exited with the item committed but still `dispatched`, and seven more were never started, until the watchdog resumed the run in a new session. The note is
right for a session whose work belongs in the worktree. The driver's never does.

---

## §4 — Dispatch the headless session

### Why `--verbose` is required rather than advisable

With `--print`, the installed CLI refuses the stream-json format without it — verified on this machine rather than assumed:

```
$ printf '' | claude -p --output-format stream-json --input-format stream-json
Error: When using --print, --output-format=stream-json requires --verbose
```

In `-p` mode `--verbose` is also what _produces_ the event stream at all, so the one flag does both jobs.

Leaving it off is the quietest failure in the whole skill, and it fires on the first item of the first run. The shell redirect creates the `.jsonl` before
`claude` is even exec'd, so `watch`'s missing-file check never fires. The error goes to the `.err` that nothing on this path reads. The process is gone inside a
second, so `watch` returns `0` — "the child is gone". No `system`/`init` event ever lands, so the session id stays null. Step 5 then reads exactly the shape it
calls a crashed session, parks the item, and moves on — for every item in the queue. The run merges nothing and reports that the sessions kept dying.

### Why `--permission-mode auto`, and not the rung above it

What makes running an unattended session tolerable is not trust in the session, it is the four walls around it: the session can only write inside a **disposable
worktree** created seconds ago from the run's **base** (`main` unless the run was started with `--base`); its output faces an **independent review** before
anything moves; it faces **verification commands** that must come back green; and the **merge is the only door back into the base**, walked by this skill,
never by the session. Remove any one of those four and dispatching
unattended stops being defensible at any rung.

Those four walls are what the run is safe _because of_. They were never an argument for reaching the top of the ladder specifically, and `auto` already clears
an execute session's entire real workload. Measured on this machine against CLI 2.1.250: of twelve probed actions under headless `auto`, eleven ran unprompted —
`pnpm test`, arbitrary `node`, `git commit`, `git reset --hard`, `git push --force`, recursive deletes, writes outside the cwd — and exactly one was denied:
uploading a local file's contents to an external host, a class `backlog-execute` has no business performing.

`acceptEdits`, the rung below, is genuinely not enough — arbitrary `pnpm test` and `git` still prompt there — so `auto` is the lowest rung that works, not the
mildest one available.

Read the eleven-of-twelve as what `auto` typically permits, never as a contract. The boundary is a classifier's judgment weighing cwd and context, not a fixed
list, so the same mode name can return different verdicts on different days. The design has to tolerate a denial happening, which is what the denials check
exists for.

### Why a denial is silent in every signal but one

There is no hang to fear. A refused call comes back as an ordinary `tool_result` with `is_error: true`, and the session reads it and improvises around it. That
is the actual hazard, and it is quieter than a hang: the run's final result event still reports `subtype: "success"` and `is_error: false`, and the process
still exits `0` — **even when every tool call in the session was refused**. The one machine-readable trace is `permission_denials` on that same result event,
which is why step 5 reads it before it judges anything else.

### Why who refused a call decides whether the item stops

Every refusal used to stop its item, and on 2026-12-24 that was what most parked items had in common: finished work, sitting uncommitted in a kept worktree,
because the session had once written a multi-part shell command the permission check wants a person to approve, or had met one of the user's own hooks. So
`orchestrate.mjs` sorts each refused call by how the refusal's text starts:

| kind | who refused | stops the item |
| --- | --- | --- |
| `permission-check` | the permission check, on a multi-part Bash command it cannot match to a rule | no |
| `hook` | a `PreToolUse` hook | no |
| `classifier` | the auto-mode classifier | yes |
| `unrecognised` | anything else, and a refused call with no result to read | yes |

The first two are about a command's form, or enforce a rule the user wrote, and they tell the session what is wrong. A session that then finished did so
another way, and the review and the verify judge what it finished — with the refused calls in the reviewer's hands, because a claim that rests on a command
that never ran is the one thing a green verify does not show. The classifier's refusal is a verdict that the call itself was dangerous, so a person looks at
what the session was trying to do.

**`unrecognised` stops the item on purpose.** It holds a deny rule (the user naming a call that must never run), the built-in removal check, and a classifier
that was down or gave no verdict; and it is where any wording Claude Code changes later ends up. A reworded refusal therefore parks an item that could have gone
on, which costs a look, and never waves through one that should have stopped. The match is on the START of the text for the same reason: hook and classifier
messages quote commands, so a known phrase further in proves nothing.

### Why "tighten it to `dontAsk` plus an allowlist" is dead on arrival

It was probed. Under `--permission-mode dontAsk` with no allowlist, `pnpm test` was refused outright — _"Permission to use Bash has been denied because Claude
Code is running in don't ask mode"_ — and the run still finished `subtype: "success"`. Making it work means enumerating every command the session will ever need
before the work starts, which is the one thing a session doing unenumerated work cannot have. Tighter is not better when the tightening has to be guessed ahead
of the work.

### Why the main tree's `settings.local.json` rides `--settings`, and is never copied into the worktree

The session's permissions are not only its mode. Explicit allow and deny rules sit beside `auto`, and the ones a user grants a project by hand usually land in
`.claude/settings.local.json` — the file Claude Code writes when someone answers "always allow", and the one every repo gitignores because it is personal. A
per-item worktree is a checkout, so it has the tracked `.claude/settings.json` and never the local file. The driver, at the project root, ran with the user's
rules; the execute session it dispatched, one directory down, ran without them, and the gap showed up as a session occasionally refused something the same
user's interactive sessions in the same project were never asked about.

Three ways to close it were weighed:

- **`--settings <root>/.claude/settings.local.json` on the launch line — chosen.** The CLI loads the file as an additional settings source; nothing is written
  into the worktree, so there is no file for §6's `add -A` to commit in a repo whose `.gitignore` happens not to list it, and no new entry for §4's exclude
  list. The path is resolved before the `cd` and the flag is omitted when the file is absent. Since #625 the flag names the plugin-allowlist file
  `orchestrate.mjs headless-settings` printed whenever it printed one — that file already carries `settings.local.json` merged in — and falls back to this
  path otherwise ("Why a per-item session loads only an allowlist of plugins", below).
- **Copy it in after `worktree add`.** Works, but it is one more runner-written file inside the net `add -A` casts, protected only by an exclude line — the
  exact shape bug-37 was.
- **Symlink it in**, the `node_modules` idiom. The same exposure, plus the symlink-blob behaviour bug-37 already paid for once.

Probed on this machine: a headless `claude -p --permission-mode auto` under `sh -c`, given `--settings` naming a file whose only content is
`{"permissions":{"deny":["Bash(echo bmprobe:*)"]}}`, reported the `echo bmprobe hello` call in `permission_denials`; the identical line without the flag ran it.
So the file's rules are live in exactly the mode this skill dispatches under. The same probe typed straight into zsh failed with `unknown option '--settings
<path>'`, because zsh does not split an unquoted `${VAR:+word}` — the line is only correct inside the `sh -c` body it lives in.

### Why a per-item session loads only an allowlist of plugins

#625, from #622, 2026-11-26. A per-item session loaded every plugin enabled on the machine — its skills listing, its agents, its SessionStart hooks — and a
headless execute uses almost none of them: across 51 orchestrator transcripts of the 40 days before, the only skills invoked were two `superpowers` ones and
`/backlog-execute` itself, no subagent type, and no MCP but `playwright`. Measured on this machine (`claude -p` haiku, one turn, two repeats each), trimming
to `backlog-manager` + `superpowers` took the per-turn preamble from **50.1k to 41.9k input tokens** (skills listed 92 → 67, plugins 19 → 7, the caveman and
superpowers SessionStart output gone) — paid again on every one of an execute's turns.

What the probes settled, and why the launch lines have the shape they do:

- **`--settings` does not stack: only the LAST flag applies.** A file disabling one plugin followed by a JSON string disabling another left the first one on.
  So the allowlist cannot ride a second flag beside the `settings.local.json` one (the section above) — that would silently drop the person's local
  permissions. `orchestrate.mjs headless-settings <id>` writes ONE file, `settings.local.json` with `enabledPlugins: { <plugin>: false }` merged in, and the
  line passes that file in place of the local one.
- **`enabledPlugins: { "<id>": false }` in a `--settings` source switches a plugin off headless** for every scope seen — user marketplace plugins, `@inline`
  (`CLAUDE_CODE_PLUGIN_DIRS`), `@synced` and `@builtin` — and a disabled plugin's SessionStart hooks stop firing.
- **`@builtin` plugins are never denied** (the desktop app's security, privacy and telemetry plugins). `claude plugin list --json` does not even list them
  today, so the rule is defensive; it is keyed on the id suffix because that is the one thing `init.plugins` and the inventory would agree on.
- **`backlog-manager` is always kept**, whatever the list says: the session's first command is `/backlog-execute`, which lives in it.
- **The verb never fails a launch.** The setting off, an unreadable allowlist, a failing or hung `claude plugin list`, nothing to disable — each prints
  nothing, and the line falls back to `settings.local.json` alone, which is the session it launched before. A misread allowlist trims nothing rather than
  falling back to the default list: guessing which plugins a person meant to keep is how a run loses one it needed. The verb's stderr goes to
  `logs/<id>.headless.err`.
- **The allowlist is `~/.backlog-manager/settings/headless.json`, written only by the server** (`POST /api/settings/headless`, Runs › Settings) and only read
  by the tool, the relationship `review.json` has. A tool's `tools/` imports nothing from `shared/`, so the default list, the name shape and the cap are a hand
  twin, pinned by `test/guards/headless-twin.test.ts`.
- **Orchestrator per-item sessions only, for now.** Sessions spawned through the dashboard's `/api/spawn` — board dispatch, Jira runs, ticks, `pr-resolve`
  and the driver itself — pass no `--settings` at all today; trimming them is a follow-up in that repo.

### Why `--model opus` is spelled on every launch line

A bare `claude -p` takes whatever model the host's CLI defaults to, and on this machine that was Sonnet: task-48's execute session ran on it twice while the
driver, spawned with `--model opus`, did not — so the run looked Opus from the board and was not. The flag is on the retry line and the fix-loop line too, for
the same reason; `--resume` does not promise to carry a model forward.

### Why `BM_ORCH_RUN` rides the launch line, and where on it

It says "a run owns this process" to a reader that cannot see the prompt at all: the machine's `Stop` hook, which holds a finished turn open at the dashboard
for up to ten minutes so a remote answer can arrive. That hold is right for a hand-started headless session — no terminal to type into means the dashboard is
its only channel — and pure wall-clock for a dispatched one, which nobody is going to answer and which is under orders to ignore a dashboard message anyway. A
hook set up to read the variable notifies and exits instead; a machine without that hook is unaffected, so the assignment costs nothing either way.

It is substituted from this run exactly like the prompt marker's own `<runId>`, and safe inside the single-quoted body by construction: a run id is
`run-YYYYMMDD-HHMMSS`, no quote, space or metacharacter in it. It goes **inside** the `sh -c '…'` body as a prefix on `exec` — POSIX puts a simple command's
assignments in the environment of the program it execs — rather than in front of `nohup`, where it would be one more thing a stray space can detach from the
command. §5's `--resume` retry carries it too, unlike the prompt marker, which that line deliberately does not repeat: a resumed session keeps its original
prompt but gets a brand-new environment, so the assignment has to be made again or the retry pays the hold the fresh dispatch was spared.

### Why every launch line unsets `COREPACK_ROOT` (#294)

A driver started from the claude-agents-dashboard (run-20261017-190335, #285) inherited `COREPACK_ROOT` from that server's own `pnpm`, and with Homebrew's pnpm
11 ahead of the nvm corepack shim on PATH, pnpm read the variable as "corepack invoked me" and refused the `packageManager` pin instead of switching to it:
every check red before a line ran. `verify` strips it from its own children (`verifyEnv` in `orchestrate.mjs`, with the `npm_*` keys a parent run injects); the
launch lines strip it from the execute session, which runs pnpm through its own Bash tool. Only `COREPACK_ROOT` there — the `npm_*` keys are harmless to a
`claude` process. It opens the body rather than prefixing `exec` because a `;` in front of `exec` would cut it loose from the `cd … &&` and `test -s … &&`
guards ahead of it, and it is inside the body, never in front of `nohup`, for the reason `BM_ORCH_RUN` is. PATH is deliberately left alone: reordering a
person's PATH is guessing at their toolchain, and the leaked variable — not the PATH order — is what turned "wrong pnpm first" into "every check red".

### Why `-n` names the session by item id

The prompt marker is read by the model, `BM_ORCH_RUN` by a hook, and `-n` by whoever opens the dashboard mid-run to see what is happening — the channel follows
the reader, three times on one line. Without it this was the one session in the whole system with no display name: every other spawn goes through the board's
own server, which composes one (`orchestrate <project>`, `<action> <id> <title>`, `resume <project>`, `watchdog resume <project>`) and posts it to the dashboard,
while this line spawns `claude` itself and reached none of that code. An unnamed session's row falls back to the bare project name, so the session actually
doing the work read exactly like one somebody started in a terminal, identifiable only by opening its transcript.

The name is the **item id**, not the project and not the run id. The worktree cwd already files the row under a project of its own
(`…backlog-manager--worktrees-<id>`), `run.json` maps session id to run for anything machine-side, and `BM_ORCH_RUN` carries the run id to the one reader that
needs it — so spending the name on either would repeat what is already on screen instead of the one thing a reader is looking for. It also keeps the whole name
far under the dashboard's 60-character cap, which matters because going over it is silent (`parseSpawnRequest` drops an over-long or mis-charactered name and the
row falls back to the project name, with no failed request anywhere to notice). Same reason there is no `:` or `/` in it and the separator is a space: the
dashboard's `NAME_RE` is `/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/`, which is what the three server-side helpers each concluded independently.

§5's `--resume` retry names itself `orch <id> retry 1`, the same counter its own `<id>-retry-1.jsonl` carries. `-n` on a resume renames the existing row rather
than adding a second one (measured on CLI 2.1.250: the flag appends a fresh `custom-title` record to the same transcript, and the dashboard reads the newest),
which is what should happen — the row says the item is on its retry, while still reading as the same item. Double-quoted inside the single-quoted body because the
name holds a space; unquoted it would split, and `claude` would take `orch` as the name and the id as a stray argument.

### Why the dispatch prompt carries a marker at all

The prompt is the _entire_ channel from this run to that session — after it the two processes share nothing but a directory — and everything else the session
could infer is genuinely ambiguous: a worktree cwd is also what a human makes by hand, and a `backlog/<id>` branch is also what a _previous_ run leaves behind
for a hand-merge (§3 has a probe for exactly that state). Left as the bare trigger, a dispatched session reads as a hand-started one, and the one that was
messaged through the dashboard mid-run answered the user instead of leaving the problem for this run to find — three message round-trips with the whole queue
idle behind it.

### Why prose this run did not compose never rides a command line (bug-31)

"No apostrophes" governs the fixed marker text _this run writes itself_, and can be obeyed by choosing different words. The words in a fix-loop or retry prompt
belong to somebody else — a reviewer quoting `` `rowId` `` is simply what a code review looks like, and no rule aimed at the driver can make that text safe in a
command position. Every `"…"` inside the single-quoted `sh -c` body is still a command position: `sh` performs command substitution (`` `x` `` and `$(x)`) and
parameter expansion (`$x`) there, and one apostrophe ends the body outright. Three `.err` files across three projects on this machine are that rule being
learned the other way. The tool already works this way for the payloads it takes — `attention --questions-json <file>` and `assume --json <file>` — and §5's
retry launcher, §7's fix loop and §3's two questions payloads are the prose halves that now match it.

`attention --detail`, `stage --note` and `merge-mode --note` stay inline arguments on purpose: they are one short line each, they are what the run drawer
renders, and routing every one of them through a file would trade a real cost for a hazard that paraphrasing removes outright. What makes that safe is that the
copy of record already exists somewhere else and the entry names it — the reviewer's report at `<dir>/reviews/<id>-<n>.md`, a verify attempt's rows in
`status --json`, a session's own `<dir>/logs/<id>.jsonl`. So each value is a pointer plus a sentence, and pasting the thing it points at both duplicates the
record and puts model output on a command line.

The marker also arrives in the session as `$2`…`$N`, substituted into `backlog-execute`'s SKILL.md before it is read. That is safe only because no fenced block
under `skills/` reads a positional parameter — the bug-9 guard, which this line makes load-bearing for a second, unrelated reason.

### Why the retry launcher has the shape it has (bug-31)

Each of the three details was a defect before it was a rule. `$(cat "<file>")`: the _output_ of a command substitution is not re-scanned for expansions, so argv
arrives byte-identical to what the Write tool put on disk — backticks, `$(…)`, `var(--ink)` and apostrophes all intact, nothing executed; the inner double quotes
around the path keep a path containing a space in one piece, and both sit inside the single-quoted body, which is otherwise unchanged. `test -s "<file>" &&`
ahead of the assignment: a missing or empty prompt file spawns nothing at all — `sh` exits, `watch` sees a dead pid within a second, and the driver treats it as
the dispatch failure it is — whereas without the guard `$(cat …)` degrades to `""` and the run spends its one retry on a session resumed with no instruction,
which on every surface looks exactly like a session that simply failed to improve. The Write tool, never a heredoc and never `printf`: a heredoc delimiter that
happens to appear in the text ends the document early, and `printf '%s' '…'` re-introduces the apostrophe problem the file-carried prompt exists to remove; the
prompt is prose, and the tool that writes prose takes it as an argument rather than as shell syntax.

The fix-loop launcher is the same line without `--resume`, and all three details hold for it unchanged. Reviewer prose is the text in this system most certain to
carry the backticks, `$(…)` and apostrophes the prose-in-argv rule is about, and pasting it into the launcher instead is what bug-31 was.

### Why the retry prompt ends with the fresh dispatch's background rule (#221)

A retry is exactly the session most tempted to background — it is re-running a suite it already watched take long — and a headless `-p` session that ends its
turn waiting on a notification exits with no Outcome, so the one retry is spent on nothing.

### Why the pid is recorded twice (bug-39, bug-43)

`stage <id> dispatched --pid` puts the number `watch --pid` reads where `status --json` and anyone reading the run can see it. It is the **second** copy of that
number, not the only one: a stop landing between the `echo $!` and that call refuses it with exit `10` — the stop gate refuses every transition — and the child is
still reachable, because `--abort` reads `<dir>/logs/<id>.pid` itself and prefers it to the run file's copy. So a refusal there costs a field on the run file and
nothing more. What the tool depends on is the `echo $!` line writing **that exact path**; renaming it would blind `abort` silently.

### Why `watch` exit `10` leaves the session id alone (bug-39, bug-50)

A stop makes `watch` signal the child by the pid it was given and return `10`, after which every `stage` transition refuses with the same `10`. If that last
tick had just read the child's init event, the session id is already on the run file — recorded on the way out (bug-50) — so §10's recovery can still tell a
resumable session from an item that never got one.

---

## §7 — Review

### Why the fix loop has two modes, and why `fix-mode` decides (#226)

The design is this repo's `docs/superpowers/specs/2026-09-25-fresh-session-fix-loop-design.md`. A resumed fix loop inherits every token the session it resumes ever
read, and the 2026-09-24 retro put 69% of measured spend on sessions that peaked above 200k tokens — a tier the price fit does not even model — with more than
half of all fix sessions among them. Resuming keeps the executor's reasoning, which is worth keeping while it is cheap; past 150k it is not, and the margin below
200k is there because a fix loop only grows the context it resumes. The decision is the tool's so that a `--resume`d driver reaches the answer the crashed one
would have, from the run file alone.

### Why a review starts `keepalive`, and why it looks for the driver's process (#951)

The reviewers are foreground agents of the driver's own session, so from the dispatch to the last report the driver makes no call to `orchestrate.mjs`. `watch`
stamps the run through a dispatched session and through a verification; nothing stamped it through a review. A review longer than fifteen minutes therefore
read as a crash, and the watchdog did what it does about one: it resumed the run, and the second session's `claim` was granted, because a stale run is claimable
by anybody. Two drivers, one run, and the first one found out from an exit `7` when its review came back.

Asking the driver to run `heartbeat` during the review cannot work — it is waiting on its own agents — and raising the fifteen minutes would only make every
real crash take longer to see. So a helper beats beside it. A helper that beats unconditionally is worse than none: the driver dies, the helper goes on, and
the run reads healthy with nobody in it. `keepalive` finds the driver's process in Claude Code's session registry before its first beat, refuses to start when
it cannot, and checks it again before every beat, so a killed driver reads as crashed fifteen minutes later exactly as before. The hour's cap bounds the one
thing no process check can see, a driver that is running and doing nothing: one interrupted by hand in a terminal left open reads as running until then.

Its pid is recorded nowhere on purpose. `<dir>/logs/<id>.pid` is what `--abort` signals as the item's `claude` session, and nothing needs the helper stopped:
the first beat after the item leaves `reviewing` ends it.

---

## §8 — Verify

### Why the verification is detached rather than run inline

A project's whole baseline suite is the longest step in this loop — `pnpm test` plus a typecheck plus a build is minutes on a small repo and much more on a
large one, and `verify` bounds each command only at an hour (#585: the bound exists to end a command that never exits, not to judge a slow one) — and a Bash
call cannot outlive ten minutes even with its timeout at the maximum. Run inline, a suite that outruns the call is killed
mid-flight, and `verify` has then written nothing and returned no exit code this section has a branch for: an undefined state at the merge gate, in an
unattended loop, which is the one place this design cannot afford one. Detached, the ceiling stops applying to the suite and applies only to the polling, which
is built to be re-called.

### Why `rm -f` is a merge-gate rule rather than housekeeping

`<dir>` belongs to the _run_, not to the attempt: nothing removes those three files afterwards, and `finish` does not clean `<dir>` at all — so a second attempt
on the same item would inherit the first attempt's `.status` verbatim. Both "the verification did not finish" branches are predicated on that file being
**absent**, so from the second attempt onward neither of them could fire.

The failure that produces is precise, and it is the worst one this skill can produce: attempt one passes and writes `0`; attempt two is killed mid-suite and
writes nothing; the probe reads the stale `0`; the section says _merge_. A green merge gate on a verification that never finished — the one thing this whole
design exists to make impossible.

It is reachable unattended without anybody doing anything unusual. §9 parks an item _after_ a green verify when the tree holding the base is not on `<base>`
or the merge conflicts; the item stays open with its branch; the next run resumes it at Inspect — where its verify is the second attempt.

`.out` and `.pid` are cleared on the same rule: a stale `.pid` would be polled as though it were this attempt's child (and pids are recycled), and a stale
`.out` would satisfy `watch`'s missing-file check for a run that never started.

Step 4 needs no equivalent line because its transcripts are already scoped per attempt — `<id>.jsonl`, then `<id>-retry-1.jsonl` — and because nothing there is
read as a gate.

### Why the launcher carries named env variables and never a positional

The quotes have to stay single so `$?` reaches the inner shell instead of being expanded by the outer one, which rules out reading the plugin root as a shell
variable in there — no shell exports one, and `${CLAUDE_PLUGIN_ROOT}` is a placeholder Claude Code fills in as text when it loads SKILL.md (bug #14), so outside
the quotes it has already become a literal path. `env` hands that path, and the run directory, to the child under names it can expand, without the outer shell
touching anything.

The obvious alternative — pass them positionally and read the first and second arguments — is the one thing that must not be done, and the reason is not style.
**Slash-command argument substitution rewrites positional parameters in a SKILL.md before the session ever reads it, fenced code included.** Invoked as
`/backlog-orchestrate bug-2 bug-3 …`, an earlier version of that very line arrived in a live session as `node "bug-3/skills/…"`, with the bullet explaining it
rewritten to match, so it read as deliberate rather than corrupt. That failure was loud by luck; a substitution producing a readable path would fail silently,
and this is the launcher the merge gate depends on.

The substitution is 0-indexed — `$0` is the first argument, which is why `$1` became `bug-3` above — and it knows nothing about languages, so an awk program's
`$0` is rewritten exactly like a shell positional. §9's base-tree lookup read `$0` that way until #238, and printed nothing on every run started with an id.

`$PWD` needs none of this care — every shell sets it and no substitution pass touches it, which is why step 4's line uses it directly.

### Why `BM_RUN_DIR` stands in for the `<dir>` placeholder inside the verify launcher (bug-31)

`<dir>` was pasted three times into that one line, and each paste was a chance to redirect an attempt's output at the wrong run's directory, so it is substituted
once, into `env`. The other line that pastes `<dir>` more than once is §5's retry launcher — four times since bug-31 (the `test -s` guard, the `$(cat …)`, the
`.jsonl` and the `.err`) — and it cannot take the same treatment, because its body is single-quoted so that `$(cat …)` runs in the child, and an `env` name would
be a fourth `BM_` variable the file does not own. Its protection is different: the guard and the `$(cat …)` name the same file, so a mismatched paste between those
two spawns **nothing** rather than reading the wrong prompt.

---

## §9 — Merge

### Why the merge site is resolved per merge, into three outcomes — and why `merge-check` does it

`merge-check` (`orchestrate.mjs`) is what §9's prose used to be: the scan for the tree that holds `<base>`, the create when none does, and the two
preconditions. The reasoning that prose carried:

**git refuses to check one branch out twice** — `fatal: '<base>' is already used by worktree at '<path>'` — and `--force` is not the way round it: two trees on
one branch is exactly the state "this run's authority stops at worktrees it created itself" exists to avoid. So the site is resolved, not created uniformly, and
the outcomes are exhaustive: (1) a tree holds `<base>` — merge there (for a `main` run that is the project root); (2) none does — create
`.worktrees/_base-<sanitised>`, where **every character outside `A-Za-z0-9._-` becomes a single `-`** (`feature/tracker-backed` →
`.worktrees/_base-feature-tracker-backed`); the `_base-` prefix cannot collide with an item worktree because no id `backlog.mjs` mints begins with `_`, and a
leftover at that path holding something other than `<base>` is a park, never a guess (a leftover holding `<base>` is outcome 1 and is reused); (3) none does and
`worktree add` refuses — a tree that is mid-rebase or mid-bisect reports `detached` in `worktree list --porcelain`, so the scan cannot see it while git still
knows it owns the branch (measured), and the create failing is how it is detected. All three outcomes run in the tool; outcome 3 parks quoting git's `fatal:`
line.

**The scan is a tool, not an `awk` one-liner, for a reason that cost a run:** slash-command substitution rewrites `$0` to the run's first argument, so a run
started as `/backlog-orchestrate 172` read `substr(172,10)` and the old `awk` form always printed nothing (#238).

**Precondition 1 reads the exit status, not just the output.** `symbolic-ref HEAD` on a detached HEAD prints nothing and exits non-zero
(`fatal: ref HEAD is not a symbolic ref`); a bare comparison of an empty string against `refs/heads/<base>` can look like a mismatch you handled rather than a
command that failed. It is re-asked inside `merge-check` although the scan just answered it, because the seconds in between are enough for the person whose repo
it is to switch branches. **Precondition 2 includes `diff --cached`** because a staged uncommitted change refuses a merge exactly as an unstaged one does, and a
`git diff`-only probe reads clean over it; it runs in the base tree because that is the tree being written to (observed live on bug-4, run-20260901-112815:
an item passed review and verification and then had its merge refused by uncommitted work). The tool also diffs with `--no-renames`, so a staged `git mv`
reports both names.

### Why the merge is one Bash call of its own

The permission classifier returns one verdict per Bash call, judged over the whole call, and the two failures a merge-and-push can meet take different paths:
a denied merge degrades the run to branch mode, a denied push parks the item. Chaining them makes the push's question get answered on the merge's path. That
is what happened in run-20260923-154625 (claude-agents-dashboard): `git merge …; git push origin main` went out as one call, the classifier denied it as
`[Merge Without Review]` for an item whose review had approved it and whose verification was green, and the run degraded to branch mode for the rest of its
queue. #222 introduced the rule that the merge is a call of its own, chained with nothing — not the push, not an `echo`, not the stage — so the exit status
the driver reads, and the verdict the classifier gives, belong to the merge alone.

### Why undoing a completed merge is `git revert -m 1`, never `git reset --hard`

Proved empirically before this skill was written, not reasoned out. `reset --hard` resets the working tree and index in full, and it silently discarded an
_unrelated, uncommitted_ modification in the main tree along with the merge it was meant to undo — with no reflog recovery, because that modification had never
been staged or committed. The identical scenario undone with `git revert -m 1 --no-edit <merge-sha>` left that modification byte-for-byte intact.

An unattended run can never rule out that the user has uncommitted work sitting in their main tree, so the noisier history a revert commit leaves behind is the
price, knowingly paid, of never destroying something nobody backed up.

### Why `git worktree remove` gets two responses, and where the numbers come from

Two runs of this repo paged a human over build output: `run-20260903-112622` (bug-14) and `run-20260905-213627` (task-19). Both merged green, both then recorded
`attention … --kind parked`, and both driver transcripts (`5cc699d1-08ca-4f95-9355-4ae4f29593df`, `309af058-c96d-44e6-b40c-34d34d80bb42`) carry the identical
three lines:

```
{"id":"task-19","stage":"merged"}
error: failed to delete '/…/.worktrees/task-19': Directory not empty
remove_exit=255
Deleted branch backlog/task-19 (was 838048d).
```

The bug filed against this blamed the ignored `dist/` step 8's build leaves behind, and proposed `--force`. Both halves are wrong, and the measurement is why
`cleanup` branches on git's message instead (`classifyWorktreeRemove` in `orchestrate.mjs`). Measured on `git version 2.50.1 (Apple Git-155)`, in a throwaway
repo with `dist/` ignored — the same three cases the test `git worktree remove: ignored build output alone removes cleanly, and a failed delete deregisters
first` re-measures on every run of `pnpm run test:skills`:

| Worktree contents                                | `git worktree remove`                                                                        | After it                                           |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Nothing but an ignored `dist/`                   | exit `0`                                                                                     | directory gone, `dist/` deleted with it            |
| An untracked or modified file                    | exit `128`, `fatal: '<path>' contains modified or untracked files, use --force to delete it` | nothing deleted, still registered                  |
| Tracked, unmodified, one child git cannot unlink | exit `255`, `error: failed to delete '<path>': <errno>`                                      | admin entry already gone, directory partly deleted |

Three consequences, in the order §9 needs them:

- **Ignored build output never refuses**, so `--force` was a fix for a failure that has not happened here. The reported occurrences were the third row.
- **The clean check and the delete are different failures with opposite preconditions.** The first fires _before_ anything is touched and means something in
  there was never committed — the one state in which `--force` both works and destroys. The second fires _after_ git certified the tree clean, so nothing
  uncommitted can be in what survives.
- **After the third row the worktree is not a worktree any more.** git removes `.git/worktrees/<id>` first and the directory second, so `git worktree list` no
  longer names it, `git worktree remove --force` answers `fatal: '<path>' is not a working tree` (exit `128`), and `git worktree prune` prunes nothing. Both
  recorded attention details told a human to run `prune`; both were no-ops. That is why `cleanup` never reaches for any of the three: it finishes the delete git
  began and checks the path is gone, rather than leaving a session to discover the dead ends.

Why only `dist/` survived in those two runs is the ordinary shape of a half-finished recursive delete, not a property of ignored files: git walks the tree and
ends with `rmdir` on the root, which reports `ENOTEMPTY` for whatever the walk missed or could not unlink. In the reproduction here a _tracked_ `src/` survived.
So the response keys on git's message, which is exact, and never on inspecting the leftovers, which carry no information.

`--abort`'s `git worktree remove --force` (§10) is untouched by all of this: it acts on a worktree that is still registered and may hold uncommitted work the
run is deliberately discarding, which is the one state where forcing means anything.

### Why `branch -d` is read only as a statement about the tree it ran in

`branch -d` is safe delete rather than `-D`, so a refusal carries information — but **only about the tree it ran in**, which is why `cleanup` runs it in the base
tree and never `$PWD`: it is HEAD-relative, and on a `--base` run the project root's HEAD is a different branch (bug-38). When `branchDeleted` is `false` and
`branchMergedIntoBase` is present there are two readings: **a refusal from the base tree** (`branchMergedIntoBase: false`) means the merge you think happened
did not, and that _is_ worth stopping to understand before the next item builds on a base you may have misread. `branchMergedIntoBase: true` means the delete
was **pointed at the wrong tree**, and says nothing about the merge — `cleanup` asked `git branch --merged <base>`, which settles it. **Absent**, with a
`branchError` that names a limit, means git was stopped before it answered (#913): the field is left out rather than guessed, because `false` there stops the
run over a merge that may be perfectly real. The general rule: every
cleanup command that follows a merge belongs in the tree that merge happened in.

---

## §4 — Create the worktree

### What the post-checkout probe actually prevents

Not a crash. A session dropped into a worktree with no item file does not fail: `backlog.mjs show` exits `1` there, the session reads that as a lookup problem,
searches, finds the one copy that _does_ exist — in the main tree — and works **that** one. The branch ends up carrying code with no lifecycle move on it, the
item gets archived as a loose uncommitted change in somebody else's tree, and every stage of the run reports success.

§1's gate refuses an uncommitted item before a run ever starts, so on the ordinary path the probe never fires. It is there because it catches strictly more than
the gate can: a project root the gate could not read as a git work tree at all (it falls back to the working copy there, deliberately), a base tree not
actually on `<base>`, an item committed only on some other branch, a race between the gate and the checkout, and any future drift between the ref `worktree add` uses and
the one the gate defaults to.

### Why `info/exclude`, `--git-common-dir`, and a check before the append

- **`--git-common-dir`, and the check-before-append.** `info/exclude` lives in the repository's _shared common_ git directory — one file for the repo and every
  worktree of it, not one per worktree. Appending blindly on each item would grow duplicate lines in a file the user owns, and change `git status` output
  repo-wide, including in their main tree.
- **Whole line, fixed string** (`worktree` compares exactly as `grep -qxF` did). A substring or regex match would either miss an existing entry or match an
  unrelated one — `node_modules_old` — and skip an append that was actually needed.
- **`info/exclude`, never `.gitignore`.** `.gitignore` is tracked: editing it would be an uncommitted change in the user's repo at best, and a stray commit
  riding a merge into the base at worst. `info/exclude` is local, untracked, and reversible by deleting a line.
- **The list covers the runner's own scaffolding, not just `.worktrees/` (bug-37).** A per-item worktree is a fresh checkout with no `node_modules` of its own,
  so on a machine where the project's test command cannot resolve its dependencies without one, the runner links the main tree's directory in — and then §6's
  `git add -A` picks that link up, because `.gitignore`'s own `node_modules/` pattern is directory-only and git stores a symlink as a blob with mode `120000`.
  The result rode onto `backlog/task-45` in run `run-20260918-081422`: a root-level `node_modules` blob whose target (`../../node_modules`) resolves only inside
  the worktree that created it, and which `git status` never once reported, because an untracked path that looks ignored is quiet in exactly the check a run
  makes before committing. Merging such a blob into a tree that already has a real `node_modules/` directory there makes git refuse to clobber it — a run-level
  failure, not a code defect — and if it does land, every clone gets a dangling root symlink and a broken `pnpm install`.

  The repo's own `.gitignore` was widened to a bare `node_modules` (`test/guards/gitignore-node-modules.test.ts` pins it), but that fixes one repo. The exclude list is
  the general guard: it is local, it is written before the first dispatch, and it holds in any project whose `.gitignore` has the same gap. So the rule is
  stated as a rule — whatever the run writes into a worktree to make verification possible is excluded here and never committed — and the entry is bare, with no
  trailing slash, for the same reason the `.gitignore` one now is. The next such file will not be called `node_modules`; it goes in this same list, in the same
  edit that introduces it.

---

## §2 — Merge mode, and why the probe cannot promise anything

**The three runs.** On 2026-09-03 a `claude-agents-dashboard` run finished four items — reviewed, `test` + `typecheck` + `build` green on all four — and merged
none of them. Every merge attempt came back:

```
Permission for this action was denied by the Claude Code auto mode
classifier. Reason: Blocked by classifier.
```

| Run              | Project                 | `permissions.allow` present | Merge         |
| ---------------- | ----------------------- | --------------------------- | ------------- |
| 2026-09-01 18:57 | claude-agents-dashboard | none                        | allowed ×3    |
| 2026-09-03 11:26 | backlog-manager         | none                        | allowed ×4    |
| 2026-09-03 18:49 | claude-agents-dashboard | none                        | **denied ×4** |

All three were board-spawned (`custom-title: "orchestrate <project>"`), headless, `claude -p --permission-mode auto`, issuing the identical
`git -C "$PWD" merge --no-ff --no-edit backlog/<id>`. The dashboard's `.claude/settings.json` carrying `Bash(git merge:*)` is dated 2026-09-03 22:34 — written
_after_ the failure, staged, never committed. **Nothing about permissions differed between the runs that merged and the run that did not.**

_(2026-09-04 note: the skill has since dropped the `-C "$PWD"` clause from both this command and the merge-mode probe (SKILL.md §2) — a no-op removed, since the
session's cwd was already the project root at every call site. Claude Code's `permissions.allow` grammar matches an entry against the literal command line by
prefix, so `Bash(git merge:*)` — the very rule the dashboard staged above — would not actually have matched the line quoted above; it starts `git -C`, not
`git merge`. Dropping the clause made that rule cover the command SKILL.md issued then — until run-scoped bases put `-C "<base tree>"` back into the merge
(SKILL.md §9; the probe still has none), after which it matched no real merge again (#269). `server/src/agents/merge-check.util.ts` now judges a rule against
both shapes, and the Orchestrate sheet recommends `mergeAllowRules` (`shared/agent.ts`): `Bash(git merge --no-ff *)` for the probe and
`Bash(git -C "<project>" merge --no-ff *)` for the merges — the project's literal path, because a `*` before `merge` would also match git's `-c`. The quote
itself is left exactly as these three runs issued it.)_

The denied run's own notes diagnosed that missing `Bash(git merge:*)` rule. It is a valid _remedy_ and a wrong _explanation_: an `allow` rule takes the
classifier out of the path for matching commands, so it is worth having and worth telling the user about, but it is not what differed between these three runs.
Auto mode is a per-call model classifier, and its verdict on an identical command varies between runs.

Two things follow, and they are the whole of merge mode:

1. Merging is a **choice**, not the only outcome. A run that stops at four reviewed branches is a successful run.
2. A run that _wanted_ to merge and was refused **degrades to that outcome** rather than parking work that is perfectly good.

**What the probe buys, and what it does not.** It cannot promise the merge — the table above is the proof — so it is not a gate and a passing probe is not
permission. It converts a denial discovered at item four's merge, after four hours of a run that merges nothing, into one discovered in ten seconds before item
one. That is all of it, and it is enough on its own.

**Why a denial is not a park, and not a fourth attention kind.** `ATTENTION_KINDS` stays the closed set of three (`needs-answers`, `parked`, `fix-exhausted`).
The attention list means "a human must look at _this item_", and a green, reviewed branch does not qualify — four green branches reported as four parks is
exactly what made 2026-09-03 read as a failed run. One classifier verdict is one run-level fact and is recorded once, in `mergeModeNote`; N per-item rows would
be N copies of the same sentence in a list whose whole meaning is per item.

### Why the probe's downgrade note is fixed text

The denial's second half is a free-text `Reason:` written by a model, so the prose-in-argv rule (§4) applies to it exactly as it applies to a reviewer's findings:
it does not go on a command line. What is lost by paraphrasing is small — `mergeModeNote` answers "why is this run in branch mode", and which of the two denial
sites asked is the whole of that answer; the `Reason:` text itself is in the session's own transcript, beside the command that provoked it, which is where a
person goes when the one line is not enough. A resumed or unpaused session probes before its first merge because the verdict belongs to the session asking: a run
paused before item 1 and unpaused later reaches §9 having never asked at all, which is how #222's run met its first denial at a real merge.

---

## §2 — Why a stale `running` run refuses `init` exactly like a live one

A stale `running` run is not an idle lock. It is the last surviving record of a run that died mid-item, with possibly a worktree on disk, a branch, and an item
file still carrying an in-progress marker that is billing time to nobody. Deleting the run file to get past the refusal throws that record away — and with it
the only map back to what is still on disk.

---

## §4 — Why the executor sweeps for contradicted prose and proves its tests red

Measured 2026-09-06, across every fix-verdict review this machine had produced by then — 27 first passes and 2 second passes, four projects — each finding
classified by what it actually was:

| Finding class                                         | Count | Examples                                                                                                                                                                                                                                                        |
| ----------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| another statement of the old contract left standing   | 14    | `CLAUDE.md:227` and `docs/subsystems/invariants.md:408` (bug-4), `CLAUDE.md:522` (task-20), a JSDoc on `RUN_IN_PROGRESS_CODE` (bug-21, twice), `README:12` (task-4), docker-compose `MAX_SESSIONS=10` (dashboard bug-4), `docs/overview.md` (dashboard task-11) |
| a new test that still passes with the change reverted | 5     | a `styles.css` rule invisible to the suite (bug-16), a conditional `TZ` pin (task-15), a dedupe test that cannot tell pre- from post-slice (dashboard bug-15), `bookingDate` never pinned (finance task-4)                                                      |
| a genuine defect                                      | 8     | pause cleared on watchdog resume (task-17), a NUL byte in a source file (task-18), the lease bricking `--abort` (bug-19)                                                                                                                                        |
| other                                                 | 2     |                                                                                                                                                                                                                                                                 |

Nineteen of 29 were the first two rows, and both are mechanical checks over a diff the executing session already has open — not judgement calls the reviewer is
better placed to make. A fix loop costs a median 22.6 minutes and about
$5.60 all in (the fix session, the re-review, and roughly ten driver turns);
the 26 loops in that corpus cost it about $145 and 9.4 hours.

So `backlog-execute`'s SKILL.md gained a "Before you call it done" step carrying exactly those two checks, and `## Outcome` gained the two fixed lines
(`Contract sweep:` and `Red proof:`) that let the reviewer see they ran — missing pair, Important finding. The step lives in `backlog-execute` rather than in
§4's dispatch prompt on purpose: the executor already loads that skill and would load a longer prompt on every dispatch instead, and §4's prompt is carried in a
run's context for its whole life while the skill body is read once per item, inside the session that needs it.

Both classes share a shape worth naming, because it is why the executing session catches them and the reviewer only catches them late: **the evidence is never
in the diff.** The stale contract sentence is in a file the change did not touch, and a test that cannot fail looks identical to one that can until something
reverts the change under it. Reading the diff harder finds neither.

Dated deliberately. The next cross-run sweep can compare the fix-verdict rate against the 27-of-91 this one measured and say whether the step moved it; if it
did not, this section is the record of what was tried.

## §5 — Why a plan-stale Outcome is staged `ungroomed`, and why the mark is keyed by the plan's hash

#322, 2026-10-20. A plan is written against one commit and executed against another, sometimes weeks later. Before this, an execute session that found its
plan contradicted by the code had two options and both were bad: execute it anyway, which produced a diff the reviewer sent back and a fix loop that could not
converge because the approach itself was gone (the median fix loop costs 22.6 minutes and about $5.60, §4 above), or write a failure Outcome, which the driver
read as "it tried and failed" and offered to retry — the same session, against the same stale plan, with the same result. Nothing remembered the verdict, so
the next run's gate read the item `ready` again and dispatched it again.

So the session's verdict gets a fixed first line, `Plan no longer holds: …`, and the driver reads it mechanically (`inspect`'s `planStale`) rather than judging
an Outcome's prose. `stage --plan-stale` re-reads that same line itself and refuses a `--note`: the line is the session's words, and §4's rule that prose this
run did not compose never rides a command line holds for it exactly as it does for a review — one apostrophe and the driver's shell call breaks. The item is
staged `ungroomed`, not `parked` or `failed`: the session did its job and the work is waiting on a groom, which is exactly what `ungroomed` already means to the
drawer, the finishing summary and the claim release. Review, verify, retry and park are all skipped because each would spend a session on a plan that has
already been ruled out.

`stage --plan-stale` also files a mark in `stale-plans.json` in the project's run-state directory, and the gate reads it at every later `plan` and `init`. It is
keyed by the sha256 of the plan's own text, read from the same bytes the gate reads — at `<base>` for a files project, from the API for a tracker one — trimmed,
CRLF normalised and with the `bm:groomed-at` footer stripped. That key is the whole of how a mark is cleared: a re-groom changes the plan's words, so the hash
no longer matches and the mark is ignored, while a re-stamp of the anchor, a line-ending rewrite or a heartbeat changes nothing a person decided and leaves it
standing. There is no "clear" command on purpose — a second way to clear it would be a second way to dispatch the same stale plan.

The file outlives the run that wrote it, so `archiveSidecars` keeps it out of the archive by name: it is project-level state, not a run's sidecar, and archiving
it with the run that filed it would unmark every item at the very next `init`. `plan` reads it without ever creating the directory, and a missing or malformed
file reads as no marks — execute's own drift re-check is the backstop, so failing open costs one session at most.

The worktree and branch stay where they are, as a parked item's do. No cleanup path removes a tree for any stage but `merged`/`branched`, and a files worktree
still holds the uncommitted Outcome, which is the evidence the re-groom needs.
