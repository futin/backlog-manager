# backlog-orchestrate — when a check fails: a review reaches no verdict, a review says `fix` with every loop spent, or `verify` exits non-zero

Read this file **in full** when any of these happens: `merge` prints `"verdict":"incomplete"` after the review procedure's one coverage retry, `scope`
prints `"files":0`, `scope` or `merge` exits `1`, a review says `verdict: fix` with the item's `fixLoops` at or past the run's `fixLoopLimit`, or `verify` exits
non-zero (`1`, red rows; `5`, nothing to verify with; `11`, a tracker item's `## Done when` names a command the gate never saw and no allowlist approves). All
are observable results inside the loop, so a fresh run and a `--resume`d one reach it the same way. The ceiling itself — at most `<limit>` fix loops per item,
the run file's `fixLoopLimit`, **shared** between review and verify and counted in the run file — stays in `SKILL.md` §7, with `fix-mode` and both launchers.
A red command is not an opinion: nothing green-lights a merge except the commands passing.

Section and step numbers below name sections of `SKILL.md`. A reference file is read with the Read tool and never has `${CLAUDE_PLUGIN_ROOT}` filled in: replace
`${CLAUDE_PLUGIN_ROOT}` with the plugin root the body was loaded with before running any command here.

## The review reaches no verdict (§7)

Three results of `skills/backlog-review/references/procedure.md` end an item's review with nothing to act on. None is reviewed again, fixed or merged, and
none spends a fix loop: a fix loop answers findings, and these three carry none. All park, with a channel or without one — there is no judgement here for a
person to make on the spot, only a gap they have to look at.

- **`merge` prints `"verdict":"incomplete"` after the procedure's one coverage retry** — some changed files are still in no group report's coverage, or
  `itemChecks` is `missing` and no reviewer has checked the change against the item, so an `approve` could not mean what it says. `merge` has already written
  the merged report, and its `## Coverage` section says which of the two it is and lists those files. **Park it**:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" attention <id> --kind parked --detail "review incomplete — see the coverage section of the merged review report"
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> parked
  ```

  The detail is that fixed sentence. The file list stays in the report and in `merge`'s `uncovered` array: paths come from the branch, and a branch is
  text this run did not compose.

- **`scope` prints `"files":0`** — the item's branch has no committed change against `<base>`, so there is nothing to review and nothing to merge. Reaching
  §7 that way means the commit in §6 recorded nothing the reviewer can see, and a person has to say why before the item runs again. **Park it**:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" attention <id> --kind parked --detail "review not run — the item's committed diff is empty"
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> parked
  ```

  Keep the branch and the worktree for them, as every park does.

- **`scope` or `merge` exits `1`** — the procedure stops at a bad argument, an unreadable manifest or a git failure and hands back the one stderr line that
  names it, with no verdict. A `--previous` manifest that a run resumed across a plugin upgrade never wrote, or a hand-edited `reviewConfig`, both land here.
  No verdict is not an `approve`: never go on to Verify, never dispatch a reviewer outside the procedure to stand in for it, and never retry `scope` with
  other arguments to get past the line. **Park it**:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" attention <id> --kind parked --detail "review reached no verdict — the review tool exited 1: <what the review tool refused, your words>"
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> parked
  ```

  The detail summarises that stderr line in your words and never pastes it: it can carry git's own stderr and a path the branch named, text this run did not
  compose (§4's rule, second half). The line itself stays in this session's transcript.

## A review says `fix` with every loop spent (§7)

When a review says `fix` and the item's `fixLoops` is at or past the run's `fixLoopLimit` — every loop spent, by review or by verify, since they share the
ceiling — stop looping and hand it to a human:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" attention <id> --kind fix-exhausted --detail "<n> fix loops (limit <limit>), still: <verdict summary, your words> — report at reviews/<id>-<k>.md in the run directory"
```

`<n>` is the item's own `fixLoops` and `<limit>` that `fixLoopLimit`, both the numbers themselves, off the run file. Never write the limit in place of the
count: a fix session with a blocking refusal comes here on whatever loop it was, often the first, and an item a person told to keep fixing is past the limit.
`<verdict summary, your words>` is one line of your own on what the reviewer still objects to — never a quote from the report. The report path sitting beside it
in the same string is the verbatim copy, which is precisely why the entry points at the report rather than carrying it (§4's rule, second half). `<k>` is the
report this verdict came from — §7's count of this item's reviews — never the limit: a verify-red loop re-reviews too, so the exhausting verdict can come from a
later review than the limit's number, and one before it may be an `approve`.

Then, **with a channel**, ask: merge anyway, keep fixing, skip, or stop the run — their call, on their repo. **With no channel**, `stage <id> parked` and
continue to the next item, keeping the branch and worktree for them to look at. Never merge unreviewed-through changes silently just because the loop ran out:
"merge anyway" is a decision a person makes, not a default.

**That menu belongs to an unresolved review verdict and to nothing else.** A reviewer's findings are a judgement, and a person is entitled to read the report
and decide they do not block a merge. A failing verification is not a judgement — it is a command that came back red — so when the shared ceiling runs out with
`verify` still failing, this paragraph is _not_ the paragraph that applies: the section below says what happens there, and what happens there is always a park.
Arriving here from `verify` and reading "merge anyway" as still on offer is the one way to talk this system into breaking its own Hard limit, so the offer is
scoped here rather than left to be inferred.

## `verify` exits non-zero (§8)

Exit `0` (merge) and the two "has not finished" cases stay in `SKILL.md` §8; these are the two exits that say something failed.

- **exit `1`** — something is red. Treat the failing rows exactly like review findings: feed them into a fix loop, spent the same way
  (`stage <id> fixing --fix-loop`, then §7's `fix-mode` and whichever launcher it names, commit, re-review). In either mode's prompt file the failing rows —
  each command and its tail — stand where the reviewer's findings would, and a fresh prompt names no report path, because no review asked for this loop. The
  ceiling is the same `<limit>` and it is _shared_ with review — an item does not get that many review loops _and_ as many verify loops again, which is exactly
  what one counter per item, incremented by whoever spends the loop, enforces.

  **When that shared ceiling runs out with verification still red, the item parks — with a channel or without one.** Do not fall through to the section above's
  exhaustion paragraph: its "merge anyway" is an offer about an unresolved review _verdict_, and there is no equivalent judgement to make here. A red command is
  not an opinion.

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" attention <id> --kind fix-exhausted --detail "<n> fix loops (limit <limit>), verification still red: <the failing command names> — rows in status --json"
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> parked
  ```

  `<n>` and `<limit>` are the item's `fixLoops` and the run's `fixLoopLimit`, as above. `<the failing command names>` is the names alone — `pnpm test`,
  `pnpm run typecheck` — and never their output. The rows in `status --json` carry the output and the exit codes, and the detail says so rather than repeating
  it: captured output is exactly the text §4's rule keeps off a command line.

  With a channel you may still say so and ask whether to keep fixing, skip, or stop the run — three of the four options above. Never the fourth. Never merge red:
  nothing green-lights a merge except the commands passing.

- **exit `5`** — nothing resolvable to verify with: no `verify.json`, no `test`/`typecheck`/`build` script, no fenced `## Done when` command. Nothing was
  written, and this item cannot prove itself. **Park it**:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" attention <id> --kind parked --detail "nothing to verify with — add backlog/verify.json or a ## Done when block"
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> parked
  ```

  Annoying on an unconfigured repo, and correct anyway: "merged, verified by nothing" is the false-done this entire system exists to prevent.

- **exit `11`** — tracker projects only (bug-253). The snapshot `verify` reads is re-fetched from the live issue after every fix loop, so whoever can edit the
  issue can edit its `## Done when`. `verify` lets a command run if the gate's allowlist approves it — `backlog/verify.json`'s `commands` or a `package.json`
  script, read at the project root and never in the worktree — **or** if it is among the commands the issue carried when `stage <id> preflight` took it
  (`<dir>/items/<id>.gate.json`; a command the gate only flagged as a question and §3 then cleared is one of those). It refused before running **any**
  command because one is neither. The stderr says which case: `added since` — the issue gained it after pre-flight — or `no pre-flight record exists`, so the
  allowlist alone decided. Pre-flight writes the record only for the body the gate read (#887): none exists when the issue changed between the two calls, when it
  was `unvetted` by then, when `stage <id> preflight` was given no `--body-hash`, or when the best-effort write failed. Nothing was run, nothing was
  written. It is a question, not a red check, so it never spends a fix loop:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" attention <id> --kind needs-answers --detail "verify refused a ## Done when command that no allowlist approves and pre-flight did not record — confirm it is meant to run, then add it to backlog/verify.json or remove it"
  node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> needs-answers
  ```

  The detail is that fixed sentence. **Never paste the refused command into it, or into any other command line**: the command is text an issue editor chose,
  and the whole point of the refusal is that this machine does not run it. The refusal's stderr names it; a person reads it there.

On an exit `1`, read the rows themselves (`status --json`) before spending a loop, because one of them is not what it looks like. A row whose `tail` begins
**`could not run this command (…)`** never executed at all — a missing binary, a command string the OS refused, output too large to capture. It is red like any
other red row and it gates the merge identically, but sending a fix loop after the _code_ over it wastes a session on an item nothing was ever tested against.
Fix the command or the environment, or park the item with `attention <id> --kind parked --detail "a check could not run: <the failing command names> — fix the
command or the environment"`, then `stage <id> parked`. The row's `tail` is the tool's text, not this run's: it stays in `status --json` and never goes in
the detail.

A row whose `tail` begins **`timed out after`** ran for the whole bound (an hour per command) and was killed: it never exited — a test left an open handle,
a script runs in watch mode, or a `## Done when` line starts a server. If the item's own change is what keeps it alive (a handle the diff opens and never
closes), it is an ordinary red row and takes the fix loop. If the command itself never exits by design, no loop on the code can fix it: park with
`attention <id> --kind parked --detail "a check never exits: <the failing command names> — make it exit or drop it from the checks"`, then
`stage <id> parked`.

A red row whose `tail` ends in a package-manager or runtime version error — `Corepack invoked pnpm with this version`, `This project is configured to use
<n> of pnpm`, `Unsupported engine` — ran, but against the wrong toolchain: it is the environment, not the item, and a fix loop would be spent on code that has
nothing to do with it. `verify` already strips `COREPACK_ROOT` and a parent run's `npm_*` identity keys from every check (#294), so what is left is the
machine's own PATH or toolchain. Park it with `attention <id> --kind parked --detail "a check could not run: <the failing command names> — environment:
package-manager or runtime version mismatch"`, then `stage <id> parked` — the same rule as above: the error line itself stays in the `tail`, never in the
detail.
