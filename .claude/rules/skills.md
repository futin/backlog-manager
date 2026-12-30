---
paths: ["skills/**", "agents/**", "server/src/tick/tick.service.ts", "server/src/tick/tick-breaker.util.ts", "scripts/sync-plugin.mjs"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **`~/.backlog-manager/registry.json` has exactly one writer**: `skills/backlog/tools/backlog.mjs`. The server only reads it. Register `registryRoot(root)`,
  never `resolveRoot`'s answer, write through a temp file and a rename, and never replace a registry that does not parse. Why:
  [invariants.md](docs/subsystems/invariants.md#registryjson-has-exactly-one-writer-and-a-linked-worktree-registers-its-main-tree)
- **`~/.backlog-manager/retro/` has exactly one writer, `retro.mjs record`, and `backlog-retro` never writes under the run-state directory** — `record` never
  overwrites a record, and `sweep` writes nothing (`skills/backlog-retro/tools/retro.mjs`). Why:
  [invariants.md](docs/subsystems/invariants.md#backlog-managerretro-has-exactly-one-writer-and-the-retro-never-writes-run-state)
- **`~/.backlog-manager/tick/` has exactly one writer, `tick.mjs`, and `backlog-tick` never writes the orchestrator's run-state directory.** Write only
  through `tick-state.mjs`, by temp file plus rename. Import nothing from another skill, `server/` or `shared/`: change a twin with its original. Write no git.
  Why: [invariants.md](docs/subsystems/invariants.md#backlog-managertick-has-exactly-one-writer-and-the-tick-never-writes-run-state)
- **`~/.backlog-manager/pr-resolve/` has exactly one writer, `pr-resolve.mjs`; the server only reads it.** The server writes neither outcome nor lock. Its
  copies of the tool's rules (`server/src/agents/pr-resolve.util.ts`) change with the tool. Why:
  [invariants.md](docs/subsystems/invariants.md#backlog-managerpr-resolve-has-exactly-one-writer-and-the-server-only-reads-it)
- **`~/.backlog-manager/resolve-parked/` has exactly one writer, `resolve.mjs`; the server only reads it.** One progress file a run, `<runId>.json` under the
  project's key, and one `lock` per project beside it, every write a temp file plus a rename; `$BM_RESOLVE_PARKED_HOME` overrides the home. The lock follows
  `pr-resolve`'s rules, every write renews it, and a session without it writes nothing. The run file is never written. The skill and its states are in
  `docs/subsystems/skills.md`.
- **A tick does at most one unit of work, only when the project is idle, and never executes a plan that still carries `plan-review`.** A new way of being busy
  goes in `busyReason`, a new gate on execute in both candidate picks (`skills/backlog-tick/tools/tick.mjs`). Write the mark in the same write as the plan. Why:
  [invariants.md](docs/subsystems/invariants.md#a-tick-does-one-unit-only-when-idle-and-never-executes-a-plan-that-awaits-review)
- **The only `started:` marker a tick clears is the one a killed tick left, identified by the verdict in its own stale lock.** Never widen `stop: true` beyond
  a files project's groom marker in the main checkout, and never clear a tracker claim (`recover`, `skills/backlog-tick/tools/tick.mjs`).
- **A tick halt is derived from `state.json`'s `recent` and the reset time, never stored, and only a person's Reset clears it.** Change `streakOf` or the
  `tick.json` reader in both copies, `skills/backlog-tick/tools/tick-breaker.mjs` and `server/src/tick/tick-breaker.util.ts`
  (`test/guards/tick-breaker-twin.test.ts`).
- **`backlog.mjs` in a tracker project and `jira.mjs` always need the stack up, and say so with exit `5` — save `jira.mjs worktree`.**
  The marker decides the mode — absent or `{"kind":"files"}` runs today's synchronous code byte for byte and makes no HTTP request on any verb;
  `{"kind":"github"}` with a valid repo routes every command through `http://127.0.0.1:${BM_API_PORT || 4322}`; anything else is exit `1` naming
  the marker, NEVER a fallback to files. There is no offline queue on purpose: a parked write would be a second source of truth on one laptop.
  An API that takes a request and never answers is exit `6` after 90 s, its sentence saying whether the write may have landed; so is an answer whose
  connection drops after the headers (`api-call.mjs`: `null` and `6`; `jira.mjs`: `3`). Ids are `31` /
  `#31` / this project's own URN; a file-shaped id and another repo's URN are each refused with their own sentence. `review <id> on|off` is the opposite —
  tracker-only, through `POST /api/items/review`, exit `1` in a files project. `jira.mjs` has no files mode at all: every command but
  `worktree` is an
  API call, a refused connection is exit `5` with a sentence naming the backlog-manager checkout (it runs in a mapped repository, where `pnpm run dev` means
  something else), and its other codes are `2` (a 4xx), `3` (a 5xx) and `6` (no answer within 90 s, `backlog.mjs`'s deadline). `worktree` makes no request — git
  only, so it works with the stack down — and exits `0`, `1` or `4` (git refused, or a re-check stopped the Run; nothing changed, or
  the sentence ends `left behind: …`, with the command that clears it where one is safe to offer; a killed fast-forward names only the `git status` to look
  with), never `2`, `3`, `5` or `6`. After a failed `worktree add` it reads the repo, not the exit
  code (`settleFailedAdd`, #886): a clean tree on the branch is a success with a `post-checkout hook failed: …` note — unless the add was killed at its 300 s
  limit (#913), which is exit `4` and names the tree as left behind; no tree means the branch this call made is deleted, only at the commit it was made from
  (`update-ref -d <ref> <commit>`); anything else is left and named; a branch it did not make is never
  deleted. A timeout from the fast-forward on names the tree as left behind too, an `entered` one included, with no command that clears it. Why:
  [invariants.md](docs/subsystems/invariants.md#backlogmjs-in-a-tracker-project-needs-the-stack-up)
- **`import` writes the marker first and deletes the files last, and the `bm:imported` footer is its idempotency key.** The thirteen write routes refuse a
  `files` project, so no request `backlog.mjs import github [owner/repo] [--no-forms]` makes could precede the marker; the deletion is the transaction's commit and runs
  only after pass 2 has rewritten every cross-link. A re-run rebuilds `old id → #n` from the `<!-- bm:imported from=<id> … -->` footer on each indexed issue and
  skips those items — the footer is on the tracker, where a crash cannot lose it, and the id is never read from the readable `_Imported from …_` line. A footer
  counts only as the body's last two lines (below them only a `bm:groomed-at` line), and one naming an item of this import on an issue without
  `filedByUs: true`, or on two issues, is exit `1` before any write, never a skip (#870); one naming any other id is ignored. A marker line
  anywhere else in a `filedByUs: true` issue (`strayImportMarkers`) is the same exit `1` unless another issue of ours claims that item. Counters
  ride ONE synthetic `claim` + `release` (`reason: 'imported'`) BEFORE the close, because `claim` refuses a closed issue — so both `done/` and a rejected
  `bug`/`task`/`idea`/`ref` item are created open and closed by a later `state` request, only a born-rejected `oos-N` is created closed, and an `oos-N` carrying
  counters is refused before the marker. A resume bills them only for an open issue whose four tracker counters are all zero (#806); while the stopped run's
  claim is still live it leaves that issue open, finishes the rest and deletes no file, so the next re-run can. The plan-review mark rides the `create`
  (`planReview: true`, by `isMarked`), never a later request, and a bug's or task's `groomed-at:` becomes the `bm:groomed-at` line right above the footer,
  both inside the body cap (#1023); a `bm:groomed-at` line a bug's or task's own text quotes is dropped, with or without an anchor to replace it; a resume adds
  neither to an issue that already exists. `IMPORT_KEYS` (`import-lib.mjs`) names every frontmatter key as
  carried or dropped, a guard holds it to the keys the readers read, and a key outside it is one stderr line per item, `<id>: not carried over: <keys>`,
  never a refusal. An over-cap body is cut at a
  `## ` boundary outside a code fence (a done item's Outcome is likewise its last unfenced `## Outcome`, #1029) and links the file at HEAD, which is why
  HEAD must be on an `origin/*` ref and `backlog/` must be clean — except that a resume ignores its own uncommitted marker
  (`?? backlog/source.json` or `A  backlog/source.json`, via `withoutResumeMarker`), which a stopped run always leaves and the link never points at;
  ` M backlog/source.json` still refuses. Every refusal leaves the project byte-identical, a mid-run
  failure deletes nothing, and `import` never commits. Why:
  [invariants.md](docs/subsystems/invariants.md#import-writes-the-marker-first-and-deletes-the-files-last)
- **`refactors/` is a peer section, not a facet on ideas**: ideas are new, refactors are existing things that should be improved. Prefix `ref`, lifecycle
  identical to ideas (`open/` → `done/`, promotable to a task with `from:`, rejectable). `kind: chore | debt` is written by `backlog-capture`, round-tripped by
  the CLI as an unknown key, passed through verbatim by the API, and badged only for the values `REFACTOR_KINDS` lists. `backlog-execute` refuses the section
  outright. Why: [invariants.md](docs/subsystems/invariants.md#refactors-is-a-peer-section-not-a-facet-on-ideas)
- **`started:` and `phase:` are the lifecycle keys allowed in frontmatter, and neither is a status** — the `status:` ban stands.
  `start <id> [--as groom|execute] [--next "<ids>"]` writes `started:` (second-precision UTC) and, with `--as`, `phase: groom` / `phase: execute` (`--next` goes
  on a tracker claim alone, only beside `--as groom`, and writes nothing here); `stop <id>` bills
  `groom-elapsed:`/`execute-elapsed:` and `groom-tokens:`/`execute-tokens:` — four permanent, accumulating integer counters behind ONE billable gate — then
  removes `phase:` and, unless `--keep-started`, `started:` too. Cache reads are excluded from the token count; attribution is whole-session-within-the-window;
  an unattributable count writes no key, never `0`. `updated:` is stamped by every `start` and every `stop`, never by `move`. Written only by `start`/`stop`,
  which round-trip unknown keys and the body byte-for-byte; "in progress" is decided in the client. `groomed-at:` (#322) is an anchor, not a lifecycle key:
  `new` stamps `HEAD` for a bug or task (a tracker body's one `bm:groomed-at` footer, kept to one by `body`), a groom `stop` re-stamps it,
  `import` moves it into the issue's body unchanged, and nothing else writes it — `drift <id>` derives from it and stores nothing.
  `plan-review: true` (backlog-tick) is the other non-lifecycle key a tool-written item can carry, `runner-fix:`'s family — a GATE, not a lifecycle key, and not
  a status: a files project's tick groom always writes it
  in the same write as the plan (no own-item skip there), every execute gate refuses an
  item that carries it, and a person approves by deleting the line and committing. It is read by PRESENCE, any value but `false` (trimmed, case-insensitive)
  counting, so a hand-typed `plan-review: yes` still gates. `points:` is the third non-lifecycle key a tool writes, and only a limit a person sets reads it (the
  Orchestrate sheet's `max points`, the tick's `maxPoints`, and the Board's `Max points` filter, which only narrows the view): `backlog.mjs points`
  sets, replaces or clears that one line and leaves every other byte alone (`updated:` is not restamped, so a score never brings an item back from Archive), and
  `import` carries it through `create`. A groom sets it by the command, never by hand. Why:
  [invariants.md](docs/subsystems/invariants.md#started-and-phase-are-the-lifecycle-keys-in-frontmatter-and-neither-is-a-status)
- **Every skill CLI ends with `process.exitCode = main(...)`, never `process.exit(main(...))`.** Writing to a pipe is asynchronous, so `process.exit()`
  drops everything past 65,536 bytes of a `--json` payload while a `> file.json` redirect stays fine — which is why the shipped instance passed every hand
  check. Safe only because none of them holds the event loop open (synchronous `fs`, `spawnSync` children, and `watch`'s `Atomics.wait` sleep); whoever
  adds a timer, server or async child closes the handle rather than restoring `process.exit()`. **`backlog.mjs`, `api-call.mjs` and `jira.mjs` may also end
  `process.exitCode = await main(...)`** (task-46, task-47, Jira phase 4): the rule is about `process.exit()` truncating a pipe, which asynchrony has nothing to
  do with, and each one's every `fetch` is awaited to completion with `connection: close`, so no pooled socket outlives the call. `orchestrate.mjs` and
  `retro.mjs` hold no asynchronous work and stay on the synchronous form, which the guard enforces per file — and `orchestrate.mjs` can, precisely because
  `api-call.mjs` is a CHILD it `spawnSync`s rather than a `fetch` it awaits. Each tool carries its own note on why _its_ file is safe;
  `retro.mjs`'s is the long-form copy. `backlog.test.mjs`'s `CLI_SOURCES` is where the list of files lives — never a count in prose — and it is the only one of
  the cases that covers an entry point nobody has written yet. Why:
  [invariants.md](docs/subsystems/invariants.md#every-skill-cli-exits-through-processexitcode-never-processexit)
- **`plan-check <id>` answers a thin plan with exit `4`, and nothing else in `backlog.mjs` may use that number.** `backlog-groom` fills the gaps on `4` and
  treats every other non-zero exit as a check that did not run, so a stack that is down never reads as a thin plan. The verb writes nothing, in either kind of
  project. `planGaps` (`plan-check-lib.mjs`) takes `deriveGroomed` as a parameter: `backlog.mjs` imports the lib, never the other way round.
- **No skill tool starts a program or sends a request without a limit, and a call that hit its limit is "no answer", never "no".** Each tool file that starts
  programs has ONE runner, a function named `runBounded(command, args, { timeout, … })`, which throws when it is given no positive limit; every other line of
  the file goes through it, and every `fetch` carries a `signal`. A copy per file, never an import: a skill's `tools/` imports nothing from another's, and
  `drift-lib.mjs` has its own, byte-identical in its two homes. Limits: 60 s for a local git or `ps` read and for `backlog.mjs show`, 300 s for a `git worktree`
  verb that writes or removes a checkout (`jira.mjs`'s fast-forward too) and for `resolve.mjs`'s `carry.mjs` calls, and each call that already had one keeps
  its own. On expiry the runner throws the
  tool's own error, naming the command and the limit; a call site with a real failure branch passes `timeoutAsResult` (where its runner has it), reads
  `timedOut` FIRST, and says so by name — it never falls into the branch that reads a non-zero exit as a missing branch, item, tree or process.
  Prose that tells a session to run a 300 s verb asks for the Bash tool's `timeout: 600000`, or the 120 s default ends the call first; `abort`'s children, and
  those of `pr-resolve.mjs lock take`'s cleanup, share 420 s, then get 10 s each (`abortLimit`, `cleanupLimit`). `abort` tears nothing down while an item's pid
  is alive and `ps` gave no name, whatever stopped `ps`. In `jira.mjs` a git that ended with an exit code is finished, even when a hook's background child held
  its pipe to the limit. `BM_SPAWN_TIMEOUT_MS`, `BM_WORKTREE_TIMEOUT_MS`, `BM_ABORT_BUDGET_MS` and `BM_CLEANUP_BUDGET_MS` shorten these for the suites alone.
  `test/guards/skill-spawn-bound.test.ts` parses every tool, fails on a tool the skills name or import that it did not read, and
  fails on a bare call; its one exception is `runVerifyCommand`'s in `orchestrate.mjs`, which carries its own `timeout` and a SIGKILL. Why:
  [invariants.md](docs/subsystems/invariants.md#a-skill-tool-never-waits-without-a-limit-and-a-timeout-is-never-an-answer)
- **A skill or agent `description:` carries routing only, as a `>-` block scalar with no `Trigger:` trailer; only `backlog-tick`, `backlog-retro` and
  `backlog-resolve` are typed-only.** Guarantees go in the SKILL.md body; `test/guards/skill-descriptions.test.ts` pins the shape and a byte ratchet. Why:
  [skills.md](docs/subsystems/skills.md#descriptions-carry-routing-only)
- **Editing `skills/` changes nothing until it is committed, pushed, and `pnpm run plugin:sync` runs.** An install is a copy of the pushed HEAD, never the
  working tree; the sync refuses dirty/unpushed/behind states. New skills load on the next Claude Code restart. Why:
  [invariants.md](docs/subsystems/invariants.md#editing-skills-changes-nothing-until-commit--push--pluginsync)
- **`agents/` is part of the plugin's publish surface.** An install carries only what `PUBLISHED_PATHS` (`scripts/sync-plugin.mjs`) and the marketplace's
  `sparsePaths` both list. The machine-local half is declared in `~/.claude/settings.json` → `extraKnownMarketplaces.<marketplace>.source.sparsePaths`, never in
  `known_marketplaces.json` — a cache, and hand-editing it triggers the revert. The sync measures every published path on both sides (bug-10). Why:
  [invariants.md](docs/subsystems/invariants.md#agents-is-part-of-the-plugins-publish-surface)
- **A new orchestrate rule enters SKILL.md as one statement; its story and its rare branches go to references/.** The body of
  `skills/backlog-orchestrate/SKILL.md` is resident for every turn of a run, so a new rule enters it as ONE imperative statement and nothing else. The
  incident that earned the rule — the bug or task id, the date, the measurement, what the failed version did — goes to `references/rationale.md`; the body
  carries no `bug-N` / `task-N` / `#N` (any width) / run-id (`run-YYYYMMDD-HHMMSS`) history outside a ``` or ~~~ fenced block, and the guard in
  `orchestrate-prompts.test.mjs` names the line that has one. A branch a clean
  run never takes (a failure path, a rare mode, one source kind) goes to its own `references/*.md` file, and the body names that file on a trigger the run
  can OBSERVE — a verdict, an exit code, a field of `backlog/source.json` — never on the driver's judgement that the case "might apply". The trigger has to
  be reachable on BOTH entry paths: a fresh run and a `--resume`, which skips the sections a fresh run finds the pointer in. Prose that only tells the driver
  to run a fixed sequence of commands and read the answer becomes an `orchestrate.mjs` subcommand, and the body keeps "run X, act on its verdict". Each
  statement the body keeps gets a `[needle, rule]` pair in the `RULES` list of the "the body keeps the rules whose stories moved to references/" case in
  `orchestrate-prompts.test.mjs` — the needle a phrase of the statement, the rule a sentence naming what was lost — so a later trim fails by rule name. The size
  report beside it (the body's size against its baselines, via `t.diagnostic`) is informational and must never become an assertion: a hard budget is how a
  load-bearing rule gets compressed away. Why:
  [invariants.md](docs/subsystems/invariants.md#a-new-orchestrate-rule-enters-skillmd-as-one-statement-its-story-and-its-rare-branches-go-to-references)
- **`--continue-from`, `--fix-rounds` and `--open-with-findings` are legal only beside `--finish pr` on a tracker project, and each loosens one rule of execute's
  pr mode for that session alone.** The parked worktree, its index and its branch are only read, through `carry.mjs`; an `execute/<id>` left empty is removed,
  because the next press would continue it; `--open-with-findings` needs `--fix-rounds 0`, green checks and a complete review, and is refused beside either
  auto-merge flag. The flow is `skills/backlog-execute/references/continue-from.md`.
