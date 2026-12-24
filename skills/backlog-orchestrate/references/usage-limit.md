# backlog-orchestrate — the Claude usage limit

Read this file **in full** on any of three triggers: `watch` exits `12`; `inspect` prints a non-null `limit`; `reconcile` suggests `resume-after-limit`. All
three mean one thing — the session working the item stopped because the account's Claude usage limit was hit, not because the work failed — and the run's
answer is to wait for the reset and then continue that same session where it stopped.

Section and step numbers below name sections of `SKILL.md`. A reference file is read with the Read tool and never has `${CLAUDE_PLUGIN_ROOT}` filled in: replace
`${CLAUDE_PLUGIN_ROOT}` with the plugin root the body was loaded with before running any command here.

### Why a limit is not a failure

A session the limit cut off exits like a crash: no `## Outcome`, an empty final message, a transcript ending in an error result. Read as a failure it would
cost a retry, a park or a `fixLoops` round, and every item after it in the queue would hit the same limit within seconds and park the same way — a whole run
burnt in a minute, and a morning of work for a person to unwind. The limit is the one failure that fixes itself on a known clock, so the run waits it out.

`watch` and `inspect` detect it from the transcript, record it on the item (`limit` on the queue item: `at`, `until`, `transcript`) and in the hold file of the
Claude account this run is on, `usage-hold-<accountUuid>.json` under the orchestrator home (`$BM_ORCH_HOME`, else `~/.backlog-manager/orchestrator/`), and print
`{ until, resetKnown }`. The account is the one logged in for this session; when the tool cannot tell which, the file is `usage-hold.json`, which counts for
every account. `until` is the reset the transcript announced; `resetKnown: false` means none was announced, or it was implausibly far off, and the hold is a
guess. The holds are read by the board's watchdog and by `backlog-tick`, so neither starts more work on that account before `until`.

Decide from the item's own `limit.until` (`status --json`), or from the `until` the command just printed — never by opening a hold file: another account's file
says nothing about this run.

### A future `until`: stop here

Stage nothing, record no attention entry, run no `finish`, and end the turn. The item keeps its stage, its worktree, its branch and its session; the run stays
`running`. The board's watchdog resumes the run once `until` has passed, and that resume is not counted against its attempts. A run with no watchdog watching it
(the board was never opened) waits for a person to resume it; either way the resumed driver starts at `reconcile`, which suggests `resume-after-limit` for this
item and brings you back here.

### A past `until`: continue the session

The reset has already happened (a resumed driver, or a limit that cleared while `watch` slept). Continue the session that was cut off, in place, with step 5's
retry line and exactly three substitutions — nothing else on the line changes:

1. **The files.** `<id>-retry-1` becomes `<id>-limit-<n>` everywhere it appears: the prompt file `<dir>/prompts/<id>-limit-<n>.txt`, the transcript
   `<dir>/logs/<id>-limit-<n>.jsonl` and the error file `<dir>/logs/<id>-limit-<n>.err`. `<n>` is `reconcile`'s `limitSlot` on the resume path; on the main path
   it is one past the highest `<id>-limit-<n>.jsonl` already in `<dir>/logs/`, `1` when there is none. Never overwrite an earlier continuation's transcript: a
   chain of outages keeps one file each.
2. **The session name.** `-n "orch <id> retry 1"` becomes `-n "orch <id> limit <n>"`.
3. **The prompt.** Write the prompt file with the Write tool first, as for a retry. It says the previous turn was cut off by the Claude usage limit, that
   nothing about the work failed, and that the session should continue exactly where it stopped. End it with the fresh dispatch's background rule, word for
   word: "Never run a command in the background, and never end a turn with one still running; run tests, typecheck and build in the foreground. One exception: a dev server for Playwright browser verification, its pid recorded in the call that starts it and killed by that pid, never by pattern, before the turn ends."

The line resumes `--resume <session>`, where `<session>` is the session the cut-off transcript belongs to: `reconcile`'s `limitSessionId` on the resume path,
`status --json`'s `sessionId` on the main path (`watch` records the newest session on the item, which after a fix loop is the fixer's — the one that was cut
off). With no session id there is nothing to resume, and `reconcile` does not suggest this verdict; fall back to the suggestion it does give.

Then `watch` the new transcript exactly as step 4 does. Once the transcript has named the session (its `init` event — `watch` reads it on the first tick),
re-stage the item at the stage it already has, with `--session <session>`:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" stage <id> <its current stage> --session <session>
```

`--session` is what drops the item's `limit` stamp; nothing else does, so a continuation that skips this keeps reading as limited to the next `reconcile`.

When `watch` exits `0`, re-enter the loop at the step that launched the session that was cut off: Inspect, with `--jsonl "<dir>/logs/<id>-limit-<n>.jsonl"`,
for an execute or retry session; for a fix session, step 7's own `denials` and `usage` lines on that transcript, then the re-review. A second exit `12` is a
second outage: start this file again.

**Then judge the refused calls of the whole session, not of its last part.** The continuation's transcript names only the calls refused since the reset, so what
`inspect` or step 7's `denials` line just printed for it leaves out everything from before the limit. Name every transcript the session was written to, oldest
first — the one that was cut off (`<id>.jsonl`, `<id>-retry-<n>.jsonl` or `<id>-fix-<n>.jsonl`), any earlier `-limit-` file of the same session, then this one:

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" denials --jsonl "<the cut-off transcript>" --jsonl "<dir>/logs/<id>-limit-<n>.jsonl" --save
```

This line's `blocking` and `refusedFile` replace the ones printed before it: act on `blocking` as step 5 says for an execute or retry session, or as step 7
says for a fix session, and hand `refusedFile` to the review that follows.

### What a limit never touches

- **No counter moves.** A continuation is never `--fix-loop` and never a retry slot: a later real failure still gets `<id>-retry-1`, and a fix loop still
  gets the number it would have had. The continuation's cost is recorded under its own `limit` slot.
- **No attention entry, no park, no `failed`.** The item did not fail and nobody needs to look at it.
- **No new dispatch.** A fresh `claude -p` would pay the whole context again and start the work over; `--resume` continues it.

### A wrong hold

A hold that should not be there — a transcript misread, a reset the account no longer has — is cleared by a person deleting that account's
`usage-hold-<accountUuid>.json` under the orchestrator home, and `usage-hold.json` beside it if there is one. Nothing else clears them, and a later limit simply
writes a new one. The item's own `limit` stamp is cleared by the next
`stage --session`, as above.

### After an update: the server first

A backlog-manager server from before the per-account files reads only `usage-hold.json`, so its watchdog would spend its attempts on a run whose account is
still limited. Rebuild the stack (`pnpm run docker:sync`) before installing a new version of this skill with `pnpm run plugin:sync`. The other order is the
harmless one: a new server still reads the `usage-hold.json` an older skill writes, and counts it for every account.
