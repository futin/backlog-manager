---
paths: ["skills/**", "agents/**", "server/src/tick/tick.service.ts", "server/src/tick/tick-breaker.util.ts", "server/src/pr-merge/**", "scripts/sync-plugin.mjs"]
---

# Rules scoped to these paths — CLAUDE.md repeats only the cross-cutting ones' headlines; a reason is at the enforcing code or in docs/subsystems/invariants.md

- **`~/.backlog-manager/registry.json` has exactly one writer**: `skills/backlog/tools/backlog.mjs`. The server only reads it. Register `registryRoot(root)`,
  never `resolveRoot`'s answer, write through a temp file and a rename, and never replace a registry that could not be read or parsed: only a missing one
  (`ENOENT`) starts fresh. Why:
  [invariants.md](docs/subsystems/invariants.md#registryjson-has-exactly-one-writer-and-a-linked-worktree-registers-its-main-tree)
- **`~/.backlog-manager/retro/` has exactly one writer, `retro.mjs record`, and `backlog-retro` never writes under the run-state directory** — `record` never
  overwrites a record, and `sweep` writes nothing. Enforced in `skills/backlog-retro/tools/retro.mjs`, `lib/paths.mjs`.
- **`~/.backlog-manager/tick/` has exactly one writer, `tick.mjs`, and `backlog-tick` never writes the orchestrator's run-state directory.** Write only through
  `tick-state.mjs`: state by temp file plus rename, the lock by an exclusive link. Import nothing from another skill, `server/` or `shared/`, nor shell out to
  another skill's CLI: change a twin with its original, a reader of an item's `## ` sections too (#1045). Write no git. Its one write outside its home is the
  outcome comment on a tracker issue. Why:
  [invariants.md](docs/subsystems/invariants.md#backlog-managertick-has-exactly-one-writer-and-the-tick-never-writes-run-state)
- **`~/.backlog-manager/pr-resolve/` has exactly one writer, `pr-resolve.mjs`; the server only reads it.** The server writes neither outcome nor lock. Its
  copies of the tool's rules (`server/src/agents/pr-resolve.util.ts`) change with the tool. Why:
  [invariants.md](docs/subsystems/invariants.md#backlog-managerpr-resolve-has-exactly-one-writer-and-the-server-only-reads-it)
- **`~/.backlog-manager/pr-merge/` has exactly one writer, `pr-merge.mjs`, and `settings/pr-merge.json` has exactly one, the server.** Write each by temp file
  plus rename. The script appends a GitHub write to the log right after it, under the lock. Change the settings reader in both copies,
  `skills/pr-resolve/tools/pr-merge-lib.mjs` and `server/src/pr-merge/pr-merge.util.ts` (`test/guards/pr-merge-twin.test.ts`).
- **`backlog-orchestrate` is the only skill that merges into a base; `pr-merge.mjs` is no skill's to run.** No skill runs it and no session may: a schedule or
  a person starts it. It squash-merges on GitHub only, under the rules the user set, and runs no git. Enforced in `skills/pr-resolve/tools/pr-merge.mjs`.
- **`~/.backlog-manager/resolve-parked/` has exactly one writer, `resolve.mjs`; the server only reads it.** Write the progress file by temp file plus rename.
  The project's lock follows `pr-resolve`'s rules (exclusive create), and is also renewed in place: `ask` and `set` renew it, and a session without it writes
  nothing. Never write the run file. `$BM_RESOLVE_PARKED_HOME` overrides the home. The writer is `skills/backlog-resolve/tools/resolve.mjs`; the states are in
  `docs/subsystems/skills.md`.
- **A tick does at most one unit of work, only when the project is idle, and never executes a plan that still carries `plan-review`.** A new way of being busy
  goes in `busyReason`, a new gate on execute in both candidate picks (`skills/backlog-tick/tools/tick.mjs`). Write the mark in the same write as the plan; an
  issue a repo writer filed (`filedByUs`) gets none. A tick never merges, commits a groom, promotes an idea, rejects, asks or leaves anything running, except
  that `--low-risk-auto-merge` may leave auto-merge armed on its execute's own PR. Why:
  [invariants.md](docs/subsystems/invariants.md#a-tick-does-one-unit-only-when-idle-and-never-executes-a-plan-that-awaits-review)
- **The only `started:` marker a tick clears is the one a killed tick left, identified by the verdict in its own stale lock.** Never widen `stop: true` beyond
  a files project's groom marker in the main checkout, and never clear a tracker claim (`recover`, `skills/backlog-tick/tools/tick.mjs`).
- **A tick halt is derived from `state.json`'s `recent` and the reset time, never stored, and it never expires.** A person's Reset, a higher `haltAfter` or a
  later `ok` ends it; the tool never writes `tick.json`. Change `streakOf` or the `tick.json` reader in both copies,
  `skills/backlog-tick/tools/tick-breaker.mjs` and `server/src/tick/tick-breaker.util.ts` (`test/guards/tick-breaker-twin.test.ts`).
- **A tracker project's item commands in `backlog.mjs`, and `jira.mjs`, need the stack up, and say so with exit `5` — save `jira.mjs worktree`.** Read the mode
  from the marker alone; an unreadable one is exit `1`, never a fallback to files. Queue no write offline. Exits: `5` stack down, `6` no answer (say whether a
  write may have landed); a connection dropped mid-body is `6`, but `3` from `jira.mjs`. `jira.mjs worktree` alone makes no request: never `--force`, `-D`,
  `prune`, `reset` or a non-`--ff-only` merge there, and delete no branch that call did not make (`skills/backlog/tools/backlog.mjs`,
  `skills/jira/tools/jira.mjs`). Why:
  [invariants.md](docs/subsystems/invariants.md#backlogmjs-in-a-tracker-project-needs-the-stack-up)
- **`import` writes the marker first and deletes the files last, and the `bm:imported` footer is its idempotency key.** Delete files only after pass 2, and
  nothing on a failure or unbilled counters; never commit. A `bm:imported` footer counts only at the body's end; one naming an item of this import on an issue
  not `filedByUs`, or on two issues, is exit `1`, never a skip (#870), as is a marker elsewhere in a `filedByUs` body whose item no issue claims. Bill counters
  before the close; put the plan-review mark on the `create`. A new frontmatter key goes into `IMPORT_KEYS` (`skills/backlog/tools/import-lib.mjs`). Why:
  [invariants.md](docs/subsystems/invariants.md#import-writes-the-marker-first-and-deletes-the-files-last)
- **`refactors/` is a peer section, not a facet on ideas**: ideas are new, refactors are existing things to improve. Prefix `ref`, the lifecycle of ideas.
  `kind: chore | debt` passes through the CLI and API untouched, and the client badges only `REFACTOR_KINDS`. `backlog-execute` refuses the section by
  directory. Why: [invariants.md](docs/subsystems/invariants.md#refactors-is-a-peer-section-not-a-facet-on-ideas)
- **`started:` and `phase:` are the lifecycle keys allowed in frontmatter, and neither is a status** — the `status:` ban stands. Only `start`/`stop` write them,
  keeping unknown keys and body byte for byte and stamping `updated:`; `move` never does, so `stop` first. A token count that cannot be attributed writes no
  key, never `0`. Of the other tool-written keys, `plan-review` gates by presence (any value but `false`), `points:` is set by `backlog.mjs points` (never by
  hand; `import` carries it) without restamping a file's `updated:`, and `drift` derives from `groomed-at:`. Enforced by `skills/backlog/tools/backlog.mjs`.
  Why: [invariants.md](docs/subsystems/invariants.md#started-and-phase-are-the-lifecycle-keys-in-frontmatter-and-neither-is-a-status)
- **Every skill CLI ends with `process.exitCode = main(...)`, never `process.exit(main(...))`.** `process.exit()` cuts a piped `--json` payload at 65,536 bytes.
  Never bring it back: whoever adds a timer, server or async child closes the handle. `await main(...)` is for `backlog.mjs`, `api-call.mjs`, `jira.mjs` and
  `tick.mjs` alone. `skills/backlog/tools/backlog.test.mjs` enforces the shape per file (`CLI_SOURCES`, `ENTRY_SHAPES`).
- **`plan-check <id>` answers a thin plan with exit `4`, and nothing else in `backlog.mjs` may use that number.** `backlog-groom` fills the gaps on `4` and
  treats every other non-zero exit as a check that did not run, so a stack that is down never reads as a thin plan. The verb writes nothing, in either kind of
  project. `planGaps` (`plan-check-lib.mjs`) takes `deriveGroomed` as a parameter: `backlog.mjs` imports the lib, never the other way round.
- **No skill tool starts a program or sends a request without a limit, and a call that hit its limit is "no answer", never "no".** Start programs only through
  the file's `runBounded` (copied, never imported; `drift-lib.mjs`'s twins stay identical; one exception, `runVerifyCommand`;
  `test/guards/skill-spawn-bound.test.ts`); give every `fetch` a `signal`. `jira.mjs` keeps an exit code that came with a timeout; `abort` leaves an item's
  worktree and branch while its pid is alive and unnamed. A 300 s verb's prose asks `timeout: 600000`.
- **A skill or agent `description:` carries routing only, as a `>-` block scalar with no `Trigger:` trailer; only `backlog-tick`, `backlog-retro` and
  `backlog-resolve` are typed-only.** Guarantees go in the SKILL.md body; `test/guards/skill-descriptions.test.ts` pins the shape and a byte ratchet.
- **Editing `skills/` changes nothing until it is committed, pushed, and `pnpm run plugin:sync` runs.** An install is a copy of the pushed HEAD, never the
  working tree; `scripts/sync-plugin.mjs` refuses dirty, unpushed and behind states. New skills load on the next Claude Code restart. Why:
  [invariants.md](docs/subsystems/invariants.md#editing-skills-changes-nothing-until-commit--push--pluginsync)
- **`agents/` is part of the plugin's publish surface.** Publish a directory in both `PUBLISHED_PATHS` (`scripts/sync-plugin.mjs`) and the machine's
  `sparsePaths` (when it declares any), in `~/.claude/settings.json` → `extraKnownMarketplaces.<marketplace>.source`. Never hand-edit `known_marketplaces.json`,
  a cache reconciled from it. The sync fails when a published path differs (bug-10).
- **A new orchestrate rule enters SKILL.md as one statement; its story and its rare branches go to references/.** Its story goes to `references/rationale.md`; a
  rare branch to its own `references/*.md`, named on an observable trigger that a fresh and a `--resume` run both reach; a fixed command sequence becomes an
  `orchestrate.mjs` subcommand. The body carries no bug, task, issue or run-id history outside fenced blocks. Pin each body statement in
  `orchestrate-prompts.test.mjs`'s `RULES`, and never assert on the size report.
- **`--continue-from`, `--fix-rounds` and `--open-with-findings` are legal only beside `--finish pr` on a tracker project, and each loosens one rule of
  execute's pr mode for that session alone.** The parked worktree, its index and its branch are only read, through `carry.mjs`; an `execute/<id>` left empty is
  removed, because the next press would continue it; `--open-with-findings` needs `--fix-rounds 0`, green checks and a complete review, and is refused beside
  either auto-merge flag. The flow is `skills/backlog-execute/references/continue-from.md`.
