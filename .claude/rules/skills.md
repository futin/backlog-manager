---
paths: ["skills/**", "agents/**", "server/src/tick/tick.service.ts", "server/src/tick/tick-breaker.util.ts", "scripts/sync-plugin.mjs"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **`~/.backlog-manager/registry.json` has exactly one writer**: `skills/backlog/tools/backlog.mjs` (`init`/`new` upsert, plus `unregister`, the one removal
  path). The server re-reads it per request, never writes, never caches. What gets written is `registryRoot(root)`, not the root `resolveRoot` returned
  (bug-17): a linked worktree registers its **main tree**, a bare main repo registers nothing (non-fatal stderr note), and `resolveRoot` itself is deliberately
  unchanged. The discriminator is a `commondir` entry in the `gitdir:` target, never "`.git` is a file". Every write is temp file + `rename` in the registry's
  own directory, and only `ENOENT` starts fresh — an unparseable registry is left untouched, copied to `registry.json.corrupt-<ts>`, and the registration
  skipped with a stderr line (#255). Why:
  [invariants.md](docs/subsystems/invariants.md#registryjson-has-exactly-one-writer-and-a-linked-worktree-registers-its-main-tree)
- **`~/.backlog-manager/retro/` has exactly one writer, `retro.mjs record`, and `backlog-retro` never writes under the run-state directory** — the same
  relationship `registry.json` and `run.json` each have with their writer, stated for the third directory under `~/.backlog-manager` a tool owns. A record is
  evidence, so `record` refuses to overwrite one (exit `2`): the fix for a wrong record is the next sweep, never an edit. `sweep` reads four homes and writes
  none of them — the run-state home, the retro home (for deltas), `registry.json` (for project names) and, by recorded lease id alone, one driver transcript per
  run. Why: [invariants.md](docs/subsystems/invariants.md#backlog-managerretro-has-exactly-one-writer-and-the-retro-never-writes-run-state)
- **`~/.backlog-manager/tick/` has exactly one writer, `tick.mjs`, and `backlog-tick` never writes the orchestrator's run-state directory.** The directory is
  `<home>/<project-key>/` with a `lock`, a `state.json` and a `last-decide.json` (the caps `decide` saw, a display record it never reads back), the key
  being `encodeURIComponent(<absolute main-checkout path>)` — the key `orchestrate.mjs`'s
  `projectDir` computes — and `$BM_TICK_HOME` overrides the home for the reason `$BM_ORCH_HOME` and `$BM_RETRO_HOME` exist. Only `tick-state.mjs` writes there,
  every write a temp file in the same directory plus a `rename`/`link`, never in place. `decide` opens the run-state home read-only, to see a `running` or
  `paused` run, and nothing else: no `run.json`, no control file, no sidecar. The tool is self-contained by the same rule every skill's is: it imports nothing
  from another skill's `tools/`, from `server/` or from `shared/`, and shells out to neither `orchestrate.mjs` nor `backlog.mjs`, so every rule it shares with
  one of them is a TWIN whose comment names the original, and a prune of one skill never breaks another. Some of those twins are also RUN against their
  originals, every answer stated by hand (#657): the claim window by `test/guards/claim-window-twin.test.ts`, the execute branch and tree names by
  `execute-held-twin.test.ts`, the `source.json` reader by `source-marker-twin.test.ts`, the stale-lock claim by `lock-claim-twin.test.ts`, the tick-outcome
  comment (#835, `renderTickOutcome` against the server's `parseTickOutcome`) by `tick-outcome-twin.test.ts`, the usage hold (#628, `readUsageHoldTwin` against
  orchestrate's `readUsageHold` and the server's `readHoldFiles`) by `usage-hold-twin.test.ts` and the item-file reader (#910, `readFrontmatter`
  beside orchestrate's two, `backlog.mjs`'s and the server's: `\r\n` is `\n` before the split) by `item-reader-twin.test.ts`, which also fails on a new file
  that compares a line with `---` — a change to one copy is a change to every copy. The same suite runs every section reader (#1045): a `## ` line inside a
  code fence is content, never a heading, by `headingLines` in `import-lib.mjs`, both `drift-lib.mjs` files, `tick-lib.mjs` and the server's `parse.util.ts`,
  and a new file that looks for a `## ` line by itself fails until it is listed there with a reason.
  It writes no git either — every git call is a read. Its ONE write outside the home is on a tracker project: `record … failed` with a hash POSTs a
  `<!-- bm:tick-outcome -->` comment through `/api/items/comment` (a refused post warns on stderr and keeps the exit), a `recover` posts its
  `killed at timeout` the same way (#886), and `forget` posts `forgotten` when the
  row's `tickOutcome` is `failed` (exit 1 when that post is refused, or when neither a local nor a shared record exists); `decide` skips an item whose row
  `tickOutcome` passes `isSkipped`, exactly as for a local record, and never copies it into `state.json`.
  The server reads this directory too (`GET /api/ticks`, the board's Runs › Ticks page) and writes none of it: a Reset is a stamp in `settings/tick.json`, never a
  file here. Why: [invariants.md](docs/subsystems/invariants.md#backlog-managertick-has-exactly-one-writer-and-the-tick-never-writes-run-state)
- **`~/.backlog-manager/pr-resolve/` has exactly one writer, `pr-resolve.mjs`; the server only reads it.** The home holds one outcome file per PR,
  `<owner>__<repo>__<N>.json` — `{ sessionId, outcome, reason, fromSha, headSha, at }`, written by `outcome` as a temp file in the same directory plus a
  `rename`, after which it prunes every other outcome file older than 30 days, best-effort (#747) — and one lock per PR under `locks/`, `<owner>__<repo>__<N>.lock` — `{ sessionId, at }`, taken by `lock take` with an exclusive create (`'wx'`) and
  removed by `lock release` only when it records the caller's own session. `$BM_PR_RESOLVE_HOME` overrides the home, read per call, for the reason
  `$BM_TICK_HOME` exists. A stale lock (older than 3 hours, or one whose session `--reclaim` names exactly) is claimed by `claimStale`, a TWIN of
  `tick-state.mjs`'s `claimStaleLock` whose comment names it, pinned to it by `test/guards/lock-claim-twin.test.ts`, which runs both over the same lock
  states. The tool imports nothing from another skill's `tools/`, from `server/` or from `shared/`; the
  `pr-resolve` skill writes the home only through it. The server reads the outcome files and the locks to answer the board and to derive a dispatch, and writes
  none of either. Its copies of the tool's rules — `prResolveHome`, `fileKey`, `parseFileKey` (the tool's `parseKey`, which the outcome prune uses), the target grammar, the outcome list and the lock TTL, all in
  `server/src/agents/pr-resolve.util.ts` — are pinned against the tool by `test/guards/pr-resolve-twin.test.ts`, and a change to one is a change to both. Why:
  [invariants.md](docs/subsystems/invariants.md#backlog-managerpr-resolve-has-exactly-one-writer-and-the-server-only-reads-it)
- **`~/.backlog-manager/resolve-parked/` has exactly one writer, `resolve.mjs`; the server only reads it.** One progress file a run, `<runId>.json` under the
  project's key, and one `lock` per project beside it, every write a temp file plus a rename; `$BM_RESOLVE_PARKED_HOME` overrides the home. The lock follows
  `pr-resolve`'s rules, every write renews it, and a session without it writes nothing. The run file is never written. The skill and its states are in
  `docs/subsystems/skills.md`.
- **A tick does at most one unit of work, only when the project is idle, and never executes a plan that still carries `plan-review`.** `tick.mjs decide` prints
  ONE verdict — `execute`, `groom`, `recover`, `busy` or `idle` — and writes the lock only for the first two; the skill carries that verdict out in its own
  session and ends with `record`, which releases it. Busy is any of: a `running` or `paused` orchestrator run, a board-started run with no run file yet (read
  through the API, so skipped with the stack down), a `started:` marker on any open item in the main checkout or a linked worktree (the orchestrator's
  `.worktrees/<id>`, execute's `.worktrees/execute-<id>` and a PR-mode groom's `.worktrees/groom-<id>` trees skipped), a live claim, an open tracker item with
  `queuedGroom`, `dispatched` or not (`groom queue on <id>`, said after any live claim), or a remote run
  that is `running` and `fresh`, or `paused` with an `updatedAt` younger than 15 minutes (the server calls no finished status fresh, #878).
  Execute is capped by the open PRs whose head starts `execute/` (`gh pr list --state open --limit 500`; no `gh`, a failure,
  a `gh` still running after 15 s, unparseable output or 500 results is `cannot count open PRs`) and groom by the items carrying `plan-review`, each cap the
  flag, else `tick.json`'s `maxPrs`/`maxPlans`, else 2/3. With a largest item set (`--max-points S`, else `tick.json`'s `maxPoints`, else off) an execute picks
  only an item scored S or below (`heldByPoints`), passes over one with no score, and says how many it held back when nothing fits (`nothingReady`); it records
  nothing for them and no groom reads the limit. A groom only plans an ungroomed bug or promotes a refactor, and skips an item whose
  `groom/<id>` branch or `.worktrees/groom-<id>` tree exists (`groomTaken`). A base that is not a local branch (`branchExists`, #886) gives no execute in either
  source, reason `base <name> is not a local branch — pass --base, or run git remote set-head origin -a`, said before any PR cap; grooms still run, own-item
  ones aside. The mark is the label on a tracker project and a `plan-review: true`
  frontmatter line on a files project — where an item whose frontmatter is not complete (no opening or closing `---`) counts as marked and is no candidate for
  either kind of work (#910) — written in the SAME write as the plan — `backlog.mjs body|new --plan-review`, or the frontmatter groom prints — so no
  moment exists where an approved-looking plan has no mark, and every gate refuses it with one sentence, `this plan awaits review` (`PLAN_REVIEW_REASON`,
  `shared/agent.ts`, with hand-kept copies in `orchestrate.mjs` and the execute skill): the board's Run, the server's `plan`/`dispatch` ladder
  (`planReviewBlock`, always after `inReviewBlock`), the orchestrator's queue and `backlog-execute`'s own refusal. An outsider-filed tracker item carries a rung
  between those two, `unvettedBlock` (`UNVETTED_REASON`, #341), lifted only by a groom's pinned `body` write, and one a run stopped for a person a rung above
  that, `holdBlock` (`HOLD_REASON`), which a tick skips and `backlog-execute` refuses, a `--fix-rounds` trigger excepted.
  Both refuse a `commentsUnread` item too. No skill
  clears a hold, save that a finished groom that wrote the body (its claim carries a `pin`) lifts one left by a question.
  The mark is written for an outsider-filed tracker item and on every files project; a groom whose verdict carries
  `planReview: false` — `args` with `--own-item` before the marker, chosen by `decide` from the API row's `filedByUs: true` — writes none, and is offered only
  while execute is not capped (the base a local branch, and open `execute/*` PRs counted and under the cap); otherwise the groom half of `idle` reads
  `own-item grooms wait while execute is capped`, and a full `maxPlans` pile blocks it like any groom. A tick never merges, never commits a groom,
  never promotes an idea, never rejects, never asks and never leaves anything running — save an execute that carries `--low-risk-auto-merge`, which may leave an
  auto-merge armed on its own PR (GitHub merges it, not the tick) and may wait up to 45 minutes for it while holding the lock, which is why `decide` appends the
  flag only when `--lock-ttl` is at least 180. `decide --peek` runs the same ladder with dry-run's lock semantics (no
  lock, no stale-lock claim, no `state.json`), writes `last-decide.json` only on the final `idle`, and exits `10` for `idle`/`busy`; a tracker lock carries
  the health answer's `bootedAt`, and `record … failed` on a tracker project under its own lock stores `released` (no hash) when health is down or its
  `bootedAt` differs from the lock's, at most once in a row (`environment twice: ` → `failed`). `decide` answers `idle`, reason
  `held: Claude usage limit until <until>`, while the hold file of the tick's own Claude account (`<orchHome>/usage-hold-<accountUuid>.json`, `ownAccountUuid`)
  or `usage-hold.json` holds a future `until` — every file when it cannot tell its account — (step 3c, after the breaker, before any API read), through
  `readUsageHoldTwin` (`tick-hold.mjs`), a twin of `orchestrate.mjs`'s `readUsageHold` held to it by `test/guards/usage-hold-twin.test.ts`. Step 3d, right
  after it, holds the tick as `idle`, reason
  `held: five-hour usage <n>% ≥ <cap>%[ until <resetsAt>]`, while `GET /api/dashboards/usage?account=<own>` reports that account's five-hour window at or over
  the cap
  (`--max-usage P`, else `tick.json`'s `maxUsage`, else off and no request is made); it records nothing and FAILS OPEN — no reading, a down stack, a timeout or
  a malformed body all pass the tick. Why:
  [invariants.md](docs/subsystems/invariants.md#a-tick-does-one-unit-only-when-idle-and-never-executes-a-plan-that-awaits-review)
- **The only `started:` marker a tick clears is the one a killed tick left, identified by the verdict in its own stale lock.** A lock older than `--lock-ttl`
  (default 180 minutes) is a tick the dashboard killed; `decide` claims it (`claimStaleLock` renames it aside and owns it only if the bytes are the ones judged
  stale, so two ticks cannot both recover), records the item `failed` — `killed at timeout` — and answers `recover`. On a tracker project
  it then publishes that failure on the issue as `record` does, unless it has no hash or `environmentOf` finds health down or a `bootedAt` other than the dead
  lock's; `--dry-run` and `--peek` publish nothing, and a refused post is one stderr warning (#886). It sets `stop: true` only where the marker
  is provably its own: a FILES project, the lock's verdict a `groom`, and that id's file in the main checkout carrying `started:` with `phase: groom`. The skill
  then runs `backlog.mjs stop <id> --abandon` on that one id. A tracker claim is never cleared by a tick (it goes stale after 15 minutes and the next `start`
  retires it), an execute's marker lives in `.worktrees/execute-<id>` and a PR-mode groom's in `.worktrees/groom-<id>`, and neither is ever touched, and every
  other marker is a person's or another session's and keeps
  blocking the project. Why: [invariants.md](docs/subsystems/invariants.md#the-only-started-marker-a-tick-clears-is-the-one-a-killed-tick-left)
- **A tick halt is derived from `state.json`'s `recent` and the reset time, never stored, and only a person's Reset clears it.** `streakOf(recent, resetAt)` in
  `skills/backlog-tick/tools/tick-breaker.mjs` walks `recent` newest first: an `at` that does not parse (`Date.parse` NaN) stops the walk, checked BEFORE the
  outcome; an `at` at or before `resetAt` stops it; `ok` stops it; `failed` counts; any other outcome neither counts nor stops. `since` is the oldest counted
  `at`, and halted is `streak >= haltAfter` (`haltAfter` an integer 1–10, default 3, from `tick.json` via `readTickSettings`). Nothing writes a `halted` flag, so
  lowering N below a streak halts at the next `decide` and raising it un-halts; groom and execute failures count together, a `recover`'s `killed at timeout`
  counts, and `forget <id>` leaves `recent` alone (it is the per-item retry, Reset the per-project one); a failure another machine published on a tracker
  issue (#835, the row's `tickOutcome`) never enters `recent`, so it skips the item here and never counts. `decide` checks it as step 3b — after the lock and
  `recover` steps, before any API read — and answers `idle`, reason `halted: <streak> failures in a row (halt after <N>) — reset on the board, Runs › Ticks`, so
  a halted project costs one call and no API traffic and the check works with the stack down; a stale lock is still recovered while halted, and an unreadable
  `tick.json` is `idle` too (`<path> unreadable — fix or remove it by hand`), never a default. `status` prints `breaker: N of M failures in a row` or `breaker:
  HALTED — N failures in a row (halt after M) since <at>`, plus ` (reset <resetAt>)`, and `status --json` carries `breaker: { streak, haltAfter, halted, resetAt,
  settings }` and `caps: { maxPlans, maxPrs, maxPoints, source }`. The rule has TWO copies — `tick-breaker.mjs` and `server/src/tick/tick-breaker.util.ts` —
  because a skill's `tools/` never imports `server/` or
  `shared/`; the same `streakOf` table is pinned row for row in `tick-breaker.test.mjs` and `test/tick/tick-breaker.test.ts`, and `test/guards/tick-breaker-twin.test.ts`
  runs both copies — constants, `streakOf` and the `tick.json` reader — over one case set, so a change to one is a change to both.
  Reset is a `resetAt` stamp the server writes — `max(now, newest parseable at)` — and the tool never writes `tick.json`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-tick-halt-is-derived-from-the-records-and-the-reset-time-never-stored-and-only-a-persons-reset-clears-it)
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
