# Resolve parked items Implementation Plan (Part 2 of resolve-parked)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One button on an ended run starts one session that checks every parked item, asks everything in one go, and finishes each item as its own pull
request.

**Architecture:** A new skill, `backlog-resolve`, checks and asks, then hands each item to `backlog-execute --finish pr` in a subagent. `backlog-execute` learns
to start from parked work through a small git tool, `carry.mjs`. The skill's own tool writes a progress file; the server starts the session and reads that file;
the run detail and the history row draw it.

**Tech Stack:** dependency-free Node CLIs with `node --test` (`skills/*/tools/*.mjs`), NestJS (`server/src`), React + Vite (`client/src`), shared types
(`shared/`), jest.

**Spec:** [2026-12-27-resolve-parked-design.md](../specs/2026-12-27-resolve-parked-design.md), section "Part 2 — resolving parked items" and everything after
it.

**Prerequisite:** Part 1 ([2026-12-27-fix-loop-limit.md](2026-12-27-fix-loop-limit.md)) is merged into `main`, and this branch is cut from that `main`. Check
with `grep -n "FIX_LOOP_LIMIT_MAX" shared/types.ts`; no hit means stop.

**Plan convention (overrides the writing-plans template):** steps give behaviour, signatures and exact test cases, never test or implementation code. Where a
test case names a value, that value is the requirement. The implementer writes the code and may disagree with a step, saying why. Any size hint is soft.

## Global Constraints

- Only ended runs (`done`, `failed`, `aborted`), only tracker-backed projects, only runs of this machine. One session per project at a time.
- The server writes no git, no item file and no progress file. The run file is never written by anything in this plan except Task 2's new field.
- Nothing here merges a pull request, arms auto-merge, force-pushes, deletes a branch or worktree without the user's answer, or writes in the main checkout.
- The parked worktree, its index and its branch are never changed. Fetching remote refs is allowed.
- A refused call is never tried another way.
- A skill's tool imports nothing from another skill, `server/` or `shared/`; it may run another skill's CLI. Each hand copy of a rule is pinned by a twin test.
- `$CLAUDE_PLUGIN_ROOT` is always braced in skill text. A skill's tool uses exit `0` ok, `2` usage, other codes as its task lists them, one JSON line on stdout.
- Fix loops: a whole number 1 to 6. The run's `fixLoopLimit`, or 2 when the run has none.
- pnpm only. Comments explain why, at the surrounding density. New prose wraps at 160 columns. Code and lasting docs cite `docs/subsystems/`, never
  `docs/superpowers/`.
- **Rule files:** an anchor in `invariants.md` has exactly one rule-file home, and a bullet without a link is at most 80 words. Only one new linked section is
  written here, in Task 7, and its home is `dispatch-watchdog.md`. Every other rule-file change extends an existing bullet or adds an unlinked one. Each task
  that touches `.claude/rules/`, `CLAUDE.md` or `invariants.md` runs `pnpm exec jest test/guards/claude-rules.test.ts`.
- Before editing a file by any route that does not `Read` it, read its rule file: `skills.md`, `orchestrator.md`, `dispatch-watchdog.md`, `tracker.md`,
  `board.md`, `tests.md`.
- Never run the whole `pnpm test`. Run the suites each task names, plus every hit of `grep -rl <symbol> test/` for a shared symbol whose callers changed.
- Commit messages end with the implementing session's own attribution trailer.

## Decisions the spec leaves open

- **Names.** Skill `skills/backlog-resolve/`; its tool `tools/resolve.mjs` over `tools/resolve-lib.mjs`; the git tool `skills/backlog-execute/tools/carry.mjs`;
  home `$BM_RESOLVE_PARKED_HOME`, else `~/.backlog-manager/resolve-parked/`; run-file field `cutCommit`.
- **Files.** `<home>/<encodeURIComponent(project)>/<runId>.json` for progress, `<home>/<encodeURIComponent(project)>/lock` for the lock. `runId` must match
  `^run-\d{8}-\d{6}$` before it becomes a path. An archived run file's `-2` suffix only keeps two file names apart and is not part of the id: match on the
  `runId` inside the file.
- **How parked work is carried.** The parked tree, uncommitted and untracked files included, is written as a git tree through a **temporary index file**, made a
  commit whose only parent is the cut point, and cherry-picked without committing onto the new branch. Git then does the three-way merge, and leaves ordinary
  conflict markers where it cannot.
- **Neither merge-base is later than the other** (a parked branch that has both the run branch's and the target's newer commits): the cut point is unknown, so
  it is a question.
- **"Already on the target" is judged by content**, not by commits: carrying the change onto `origin/<base>` leaves `origin/<base>` as it is. This repo merges
  by squash, so the commits themselves are never there.
- **Progress beats the tracker for a minute.** An item the session recorded as `pr-open` or `closed` keeps that until the tracker has synced after it. Otherwise
  the button would come back for one poll.
- **If Task 1 shows that nested agents do not work** in a dashboard-started session, the session runs `backlog-execute` itself, item after item. Only Task 6's
  text changes.

## Review Focus

1. **Work that was never committed and never tracked** (a new file in a refused-call park). It must reach the pull request, and the parked worktree must look
   the same afterwards. → Task 3
2. **A press on an old run whose items were parked again later.** The older run's block must not offer them, and the newer run's block must show the older run's
   reason. → Tasks 5, 7
3. **The browser is reloaded, or the server restarts, while a session waits for an answer.** The block must still say so, link to the session, and refuse a
   second press. → Task 7
4. **An item with no recorded reason, a 2,000-character reason, or one that quotes HTML.** The row stays readable and nothing is interpreted. → Task 8
5. **The user closes the pull request without merging, then presses again.** The session must ask before it picks that branch up, and `in-review` must not block
   it. → Tasks 4, 6

---

### Task 1: Prove nested agents and questions in a dashboard-started session

No code. Everything after it relies on the answer, and it was only checked in a desktop session so far.

- [ ] **Step 1:** Start one session the way the board does: the request `launch()` in `server/src/agents/agents.service.ts` sends to the dashboard, with
  permission mode `auto`, remote control on, and a scratch git repository as its project. Its prompt asks for three things in order: start a subagent that
  starts a second subagent which answers `nested ok`; have the first subagent list whether it has `Agent`, `Skill` and `AskUserQuestion`; then ask the user one
  `AskUserQuestion` with two options and print the answer.
- [ ] **Step 2:** Expected: `nested ok`; the subagent has `Agent` and `Skill` and no `AskUserQuestion`; the main session's question reaches the dashboard and
  its answer comes back. Let a second question time out, and write down exactly what the session sees then: Task 6 needs those words.
- [ ] **Step 3:** Record the result in one paragraph in `docs/subsystems/skills.md`, under the new skill's heading (Task 6 fills in the rest), and commit it:
  `docs(skills): record what a dashboard-started session may nest`.

If this run may not start sessions, hand the user the exact request and carry on with Tasks 2–5, which do not depend on it. Task 6 does.

### Task 2: The run records where an item was cut from

**Files:**
- Modify: `skills/backlog-orchestrate/tools/orchestrate.mjs` (`makeQueueItem`; `cmdWorktree`, after the add succeeds), `shared/types.ts` (`RunQueueItem`)
- Modify: `test/fixtures/orchestrator-run.json`, `.claude/rules/orchestrator.md` (one entry), `docs/subsystems/invariants.md` (one paragraph beside the run-file
  sections)
- Test: `skills/backlog-orchestrate/tools/orchestrate.test.mjs`

**Interfaces:**
- Produces: `cutCommit: string | null` on every queue item: the full sha the item's worktree was created at. `RunQueueItem.cutCommit?: string | null` (absent on
  older runs).

- [ ] **Step 1: Write the failing tests**
  - `init` writes `cutCommit: null` on every item, and the key set still equals the fixture's.
  - `worktree <id>` that prints `created: 'new'`, on a repository whose base has moved between `init` and this call: `cutCommit` is the base's sha **at the
    call**, 40 characters.
  - One that prints `created: 'reattached'`: an earlier value stays; a null one stays null. A reattached branch's own tip is never recorded.
  - A `git rev-parse` that fails after the add: the worktree is kept, `cutCommit` stays null, one line on stderr, exit `0`. The field only helps later, so it
    never fails an item.
- [ ] **Step 2: Run** `node scripts/test-tmpdir.mjs skills/backlog-orchestrate/tools/orchestrate.test.mjs` — Expected: FAIL on the new cases.
- [ ] **Step 3: Implement.** Read the sha inside the new worktree. Write it under the same lock and through the same writer as every other run-file change. The
  printed line (`{worktree, branch, created}`) stays as it is.
- [ ] **Step 4: Run** Step 2's command, `node --test skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs skills/backlog-retro/tools/*.test.mjs`,
  `pnpm exec jest test/guards/claude-rules.test.ts $(grep -rl "orchestrator-run.json" test)` and `pnpm run typecheck` — Expected: PASS. The field must not
  appear in a claim (`orchestrate-claim.test.mjs`).
- [ ] **Step 5: Commit** — `feat(orchestrate): record the commit an item was cut from`

### Task 3: `carry.mjs` finds an item's own change and brings it over

**Files:**
- Create: `skills/backlog-execute/tools/carry.mjs`, `skills/backlog-execute/tools/carry.test.mjs`
- Modify: `scripts/run-as-main.test.mjs` (its row; the constant `ELEVEN` is derived from the rows, so only its name needs changing),
  `skills/backlog/tools/backlog.test.mjs` (`CLI_SOURCES` and `ENTRY_SHAPES`)

**Interfaces:**
- Consumes: `cutCommit` (Task 2); run files under `$BM_ORCH_HOME`, else `~/.backlog-manager/orchestrator/`: `<encodeURIComponent(project)>/run.json` and
  `runs/*.json`.
- Produces three commands, run from anywhere inside the project, each printing one JSON line:
  - `carry.mjs source <id>` → `{ id, runId, branch, worktree, from, diverged }`. `runId`, `branch` and `worktree` come from the newest run that recorded a
    branch for the item (all null when none did). `from` is `execute/<id>` when that branch exists locally or on `origin`, else the recorded branch if it still
    exists, else null. `diverged` is true when a local and a remote `execute/<id>` exist and neither contains the other.
  - `carry.mjs inspect <id> --from <branch> --base <base>` →
    `{ id, from, head, base, baseHead, verdict, why, cut, cutSource, commits, foreign, dirty, conflicts, inRunPull, sharedPaths }`.
  - `carry.mjs apply <id> --from <branch> --base <base> --into <tree>` → `{ applied, head, conflicts }`.
- Exit codes: `0` ok; `2` usage; `4` applied with conflicts (markers are in `<tree>`); `5` refused, nothing changed, with `why`; `1` git or a fetch failed, with
  git's words.

**`inspect`'s fields.** `head` is the parked branch's tip. `commits` is `[{ sha, subject, items }]`, oldest first. `dirty` lists every changed or untracked, not
ignored path in the parked worktree. `foreign` lists other items' ids named in `commits`. `inRunPull` is the run's pull request number when `head` is inside
`refs/pull/<n>/head`, else null. `sharedPaths` lists paths the item changed that commits between `origin/<base>` and `cut` changed too: code that is only in the
run. `cutSource` is `recorded`, `pull`, `run-branch`, `target`, `named` or null.

**The verdict, first match wins:**

| Verdict | When |
| --- | --- |
| `unknown-cut` | the run had a run branch, recorded no `cutCommit`, has no pull request, and the branch is gone or a later run used the same name; or neither merge-base is later |
| `wrong-cut` | `foreign` is not empty |
| `nothing` | no commit and no dirty path is the item's own |
| `on-base` | carrying the change onto `origin/<base>` changes nothing |
| `on-local-base` | nothing is dirty, and `head` is inside local `<base>` and not inside `origin/<base>` |
| `conflict` | carrying it conflicts; `conflicts` lists the paths |
| `ready` | everything else |

**The cut point.** The commit to start from is `cutCommit`; else the fetched `refs/pull/<n>/head` of the run's `prUrl`; else the run branch (a run whose
`prTarget` is set), if no later run recorded the same `base`; else, for a run without a run branch, none. The cut is the later of that commit's merge-base with
`head` and `origin/<base>`'s merge-base with `head`. If that leaves no commit and nothing dirty, look for commits naming this item on `head`'s first-parent line
that `origin/<base>` lacks: the cut becomes the first parent of the oldest of them (`named`). A commit names an item with a line anywhere in its message that
reads `Item:`, an optional `#`, the id, then the end of the line or any character that cannot continue an id.

**With `--from execute/<id>`** there is nothing to work out: the cut is `origin/<base>`'s merge-base with it (`cutSource: target`), and `conflict` means merging
`origin/<base>` into that branch would conflict.

- [ ] **Step 1: Write the failing tests**, on throwaway repositories with a bare `origin`, each case with at least two items so that an unscoped answer fails:

| # | Shape | Expected |
| --- | --- | --- |
| 1 | Cut from the run branch; 6 own commits, 3 of them with no `Item:` line; no `cutCommit`; pull request head present | `ready`, 6 commits, `cutSource: pull` |
| 2 | Cut after another item merged into the run branch | only its own 3 commits |
| 3 | Moved onto a newer `origin/<base>` later | only its own 2, `cutSource: target` |
| 4 | No commit, 3 modified files, 1 deleted and 1 untracked | `ready`, 0 commits, 5 dirty paths |
| 5 | Already merged into the run branch; the run's pull request head contains it | `ready`, its 2 commits, `cutSource: named`, `inRunPull` set |
| 6 | Same as 5, with `cutCommit` recorded | the same 2 commits, `cutSource: recorded` |
| 6b | Merged into a run branch that still exists and never became a pull request | `ready`, its 2 commits, `cutSource: named`, `inRunPull: null` |
| 7 | Run branch gone, pull request head still there | as 1 |
| 8 | Run branch gone, no pull request, no `cutCommit` | `unknown-cut` |
| 9 | Run branch name used again by a later run, no pull request | `unknown-cut`; `why` names both runs |
| 10 | A commit inside the range names another item, once in each spelling: `Item: 290`, `Item: #290`, `Item: #290, fix loop 2`, `Item: 290 (fix loop 2)`, `Item: #290 (fix loop 2)`, `Item: #290 (review fix loop 1)`, `Item: task-12` | `wrong-cut`, `foreign` is `['290']`, or `['task-12']` for the last |
| 11 | Item `29` parked, commits naming `290` present | `290` is foreign, never the item's own |
| 12 | Work squash-merged into `origin/<base>` | `on-base` |
| 13 | Merged into local `<base>`, never pushed | `on-local-base` |
| 14 | Local `<base>` far behind `origin/<base>` | same result as with a current one; local `<base>` did not move |
| 15 | `origin/<base>` changed the same lines | `conflict` with the paths |
| 16 | No run branch at all (run base is `main`) | `cutSource: target` |
| 17 | The parked branch merged the target in, so neither merge-base contains the other | `unknown-cut` |
| 18 | The run's pull request was squash-merged, and the target then changed the same lines again | `inRunPull` set, whatever the verdict: the skill closes on the merged pull request |
| 19 | `--from execute/<id>`, one commit ahead, target moved | `ready`; with the same lines changed, `conflict` |

  - `source`: the item is parked in three runs, and only the oldest recorded a branch → that run. `execute/<id>` present only locally, only on `origin`, on both
    with one ahead, and on both diverged.
  - `apply` is for `backlog/<id>` only; `--from execute/<id>` → exit `2`. Case 1 leaves the change staged in `<tree>` with no commit made; case 4 brings the
    untracked file and the deletion over, with file modes kept; case 15 exits `4` with markers; `wrong-cut`, `unknown-cut`, `nothing`, `on-base` and
    `on-local-base` each exit `5` and leave `<tree>` clean.
  - After every case, byte for byte the same as before: the parked worktree's `git status --porcelain`, its index file, its branch tip, and local `<base>`.
  - An ignored file in the parked worktree (`node_modules`, `.env`) is never carried and never listed.
  - An id that is not one → exit `2`. `--from` a branch that does not exist, `--into` a tree that is dirty → exit `5`. Nothing changed in any of them.
- [ ] **Step 2: Run** `node scripts/test-tmpdir.mjs skills/backlog-execute/tools/carry.test.mjs` — Expected: FAIL, no such tool.
- [ ] **Step 3: Implement.** Judge conflicts and `on-base` without a working tree (`git merge-tree --write-tree` with the cut as merge base). Bound each git
  call; a fetch turns terminal prompts off, as the runner's own fetches do. `git` is called with argument arrays, never a shell string. Copy the orchestrator's
  home and project-directory rules by hand and pin them in a twin case.
- [ ] **Step 4: Run** Step 2's command and `node scripts/test-tmpdir.mjs scripts/run-as-main.test.mjs skills/backlog/tools/backlog.test.mjs` — Expected: PASS.
  Then read-only on real parked work, from each main checkout: audit-manager 290 → 6 commits, 300 → 3, 301 → 2; backlog-manager 863 → 0 commits and 5 dirty
  paths, 877 → 2 commits, `named`. Some of these are on their target by now, so the verdict may be `on-base`; the counts are what must match.
- [ ] **Step 5: Commit** — `feat(execute): find a parked item's own change and carry it over`

### Task 4: `backlog-execute` learns the three flags

**Files:**
- Modify: `skills/backlog-execute/SKILL.md` ("Finish mode"), `skills/backlog-execute/references/pr-mode.md` (§2, §3, §4, §7,
  §8, §9)
- Create: `skills/backlog-execute/references/continue-from.md` (read only with that flag, so an ordinary run does not pay for it)
- Modify: `docs/subsystems/skills.md` (the `backlog-execute` section), `docs/subsystems/invariants.md` (the execute and groom section near 847),
  `.claude/rules/skills.md`
- Test: `skills/backlog/tools/backlog.test.mjs` (beside the existing `pr-mode.md` prose guards)

**Interfaces:**
- Consumes: Task 3's three commands.
- Produces: `backlog-execute <id> --finish pr --base <base> [--continue-from <branch>] [--fix-rounds <n>] [--open-with-findings]`. Task 6 types exactly this.

- [ ] **Step 1: Change the prose guards first.** On whitespace-flattened text, the files must state each of these rules:
  - Each flag without `--finish pr`, or on a file-backed project → stop and name the rule. `--fix-rounds` outside 1 to 6 → stop, except `0` beside
    `--open-with-findings`; that flag without `--fix-rounds 0` → stop. `--open-with-findings` beside `--auto-merge` or `--low-risk-auto-merge` → stop. Under an
    `[orchestrator-run` marker all three are ignored, like every finish flag.
  - Without the flags, nothing changes: "at most two" still governs §7, red still stops at once, `execute/<id>` already there still means stop.
  - `--continue-from` is one of `backlog/<id>` and `execute/<id>`, with this item's own id. Anything else → stop.
  - One needle for each bullet of Step 3 below, taken from its operative words. Among them: the first press ends in one commit; a second press never cuts or
    squashes; `--fix-rounds` is one shared count from zero; with `--open-with-findings` and no round left, green checks open the pull request with
    `## Open findings` and red checks open nothing; `Continued from <branch> at <sha>`.
- [ ] **Step 2: Run** `node scripts/test-tmpdir.mjs skills/backlog/tools/backlog.test.mjs` — Expected: FAIL on the new guards.
- [ ] **Step 3: Write the prose.** What it must say:
  - **From `backlog/<id>`:** fetch; cut `.worktrees/execute-<id>` on `execute/<id>` from `origin/<base>`, and use that commit, not local `<base>`, wherever §3,
    §7 and the cleanup rule say `<base>`. Claim the item. `carry.mjs apply`. Exit `4`: resolve what is mechanical by `pr-resolve`'s own classification
    (`skills/pr-resolve/SKILL.md` §5); anything else ends the session with the paths. Then **one commit**, §6's shape, with `Execute-Base: <base>`, and §3 step
    4: green skips the build and goes to a full review, red continues the work.
  - **From `execute/<id>`:** never cut, never squash. Use its tree, or add it again when it is gone. Commit what lies uncommitted there. Merge
    `origin/execute/<id>` if it is ahead, after §3's `Execute-Base:` proof, then the fetched `origin/<base>`, with §6's subject and `Execute-Base: <base>` as
    the merge message. This is not §3's takeover merge: a mechanical conflict is resolved by the same classification as above, and any other is aborted and ends
    the session with the paths. Local and remote `execute/<id>` where neither contains the other → stop: that was a question for the caller.
  - Naming `backlog/<id>` while `execute/<id>` exists → stop and say so.
  - The takeover check in §3 is skipped with this flag: the branch to continue was already chosen.
  - **`--fix-rounds <n>`:** one count for red checks and review findings, starting at zero in this session. A red check with a round left is a fix round. Red
    with none left opens nothing. Each round is announced as `fix loop <k> of <n>`.
  - **`--open-with-findings`** (with `--fix-rounds 0`): the review says `fix` and checks are green → §8, with a `## Open findings` section above `## Outcome`
    holding every open Critical and Important line. A finding the caller did not list is marked `new`. It never arms auto-merge. An incomplete review, or no
    verdict, still opens nothing.
  - **The refusal gate stays as it is**, `in-review` included: Task 6's main session has taken that label off, on the user's yes, before this skill starts.
  - The pull request body and the last message carry `Continued from <branch> at <sha>`.
- [ ] **Step 4: Run** Step 2's command and
  `pnpm exec jest test/agents/agents-shared.test.ts test/guards/skill-descriptions.test.ts test/guards/skill-plugin-root.test.ts $(grep -rl "invariants.md\|claude/rules" test)`
  — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(execute): continue from parked work with a chosen number of fix rounds`

### Task 5: The skill's tool — lock, progress file, check

**Files:**
- Create: `skills/backlog-resolve/tools/resolve-lib.mjs`, `resolve.mjs`, `resolve.test.mjs`
- Modify: `scripts/run-as-main.test.mjs` and `skills/backlog/tools/backlog.test.mjs`, as in Task 3, for `resolve.mjs`

**Interfaces:**
- Consumes: `carry.mjs source` and `inspect`, `backlog.mjs show <id> --json`, both run as child processes.
- Produces, one JSON line each:
  - `resolve.mjs start --run <runId> [--reclaim <sessionId>]` → `{ project, runId, target, limit, items: [id…] }`. Takes the lock, writes the progress file with
    every item `checking`. Exit `3`: the lock is held (`why` names the session), or the run is not one it can take (`why` says which rule).
  - `resolve.mjs check --run <runId>` → `{ items: [Facts…] }`; writes nothing.
  - `resolve.mjs ask --run <runId> --questions <n> <id…>` → those items become `asks`, and the file's `questions` becomes `n`.
  - `resolve.mjs set <id> --run <runId> --state <state> [--note <text>] [--pr <url>] [--loop <k>] [--loops <n>]`.
  - `resolve.mjs finish --run <runId>` → releases the lock. An item still `checking`, `asks` or `working` becomes `left` with the note `not finished`.
- `Facts`:
  `{ id, title, issue: 'open'|'closed'|'unknown', claim, inReview, sourceRun, kind, reason, fixLoops, fixLoopLimit, verificationRed, refusals: [{ tool, input, message }], from, diverged, carry }`,
  where `carry` is `inspect`'s whole line, or null when `from` is null, and `fixLoopLimit` is the limit of the run its loops come from.
- **Progress file:** `{ project, runId, sessionId, startedAt, updatedAt, questions, items: [{ id, state, note, pr, loop, loops, at }] }`. States exactly
  `checking`, `asks`, `working`, `pr-open`, `closed`, `held`, `left`.

**Rules it holds.** The server keeps a copy of the first four, of `limit`, of `verificationRed`, and of whether saved blocking refusals exist and where; Task 7
pins them all:
- An item belongs to the **newest** run it is parked in, and to none when a later run finished it (`merged` or `branched`). `start` lists only the items for
  which that is `<runId>`, in queue order.
- Runs are told apart by file, not by id, and ordered by `startedAt`, then by the file's `-<n>` suffix. When two files carry the same run id, that id means the
  newer one.
- Its reason, kind, loops, branch and logs come from the newest run that recorded a branch for it, else from `<runId>`.
- The reason is the detail of that run's newest `parked` or `fix-exhausted` entry for it that `abort` did not write. Abort's entries are the ones whose text
  says `KEPT by abort`, with `cmdAbort`'s wording pinned by a test that reads `orchestrate.mjs`.
- `target` is `<runId>`'s `prTarget`, else its `base`. `limit`, the number offered again and passed on, is `<runId>`'s `fixLoopLimit`, else 2. Whether an item's
  loops are spent is judged against the limit of the run they come from.
- `verificationRed`: for each distinct `cmd` in the item's `verification`, its last row decides; one red is red.
- `refusals`: the `blocking` entries of `<id>.refused.json` and `<id>-fix-<n>.refused.json` under the source run's logs, newest file last. The directory follows
  the run file's own name, not the run id: `run.json` → `logs/`, `runs/<stem>.json` → `runs/<stem>/logs/`, and a stem can end in `-2`.
- Lock: `pr-resolve`'s rules, copied by hand: `wx` create, a 3 hour limit measured from the last write, `--reclaim` honoured only for the named session, release
  only by its owner. Every `ask` and `set` renews it, and refuses with exit `3` unless this session holds it.

- [ ] **Step 1: Write the failing tests**
  - `start`: a malformed run id → exit `2`; a run not on disk, a live or paused run, a file-backed project, no item left → exit `3`, each with its own `why`. No
    file and no lock is left behind.
  - `start` on a run that already has a finished progress file → the file starts over: no old state, note or link survives.
  - Item 863 parked in runs A (with branch, reason "real") and B (newer, no branch, reason "leftover worktree"): `start --run A` does not list it;
    `start --run B` does, and `check` gives A's reason and branch.
  - An item parked in run A and `branched` in the newer run C is in neither list. One that C only had as `queued`, `skipped` or `ungroomed` is still A's.
  - Attention for one item, in order: `fix-exhausted` "one", `fix-exhausted` "two", `parked` abort text → reason "two". Only an abort entry → reason null.
  - A file without `fixLoopLimit` → `limit: 2`; with `4` → `4`. `prTarget: 'develop'` and `base: 'backlog/run-…'` → `target: 'develop'`.
  - `refusals`: found for a current run, for an archived one, and for one archived as `<runId>-2.json`, beside a `<runId>.json` with the same id in which the
    item is parked too, with other refusals: the `-2` file's are found; a run without saved logs → an empty list.
  - `verificationRed`: rows `a red, b ok, a ok, b ok` → false; `a red, b ok, a red, b ok` → true; no rows → false.
  - Second `start` while the lock is held → exit `3`, the first session's file unchanged. The same with `--reclaim <that id>` → taken. With another id → exit
    `3`. A lock 3 h 1 min old → taken; one renewed by `set` after 2 h 59 min → held.
  - `set` with an unknown state, an id not in the file, `--loop 0`, `--loop 5 --loops 4`, or a `--pr` that is not `https://github.com/<owner>/<repo>/pull/<n>` →
    exit `2`, file unchanged.
  - `set --state working` clears `note`; `--state left` without `--note` → exit `2`: a left item always says why.
  - While another session holds the lock: `ask`, `set` and `finish` → exit `3`, file unchanged. When there is no lock: `finish` by the session named in the file
    → exit `0`, file unchanged (a second `finish`); `finish` by any other session, and every `ask` or `set` → exit `3`, file unchanged.
  - A crash between writes never leaves a half file (temp file and rename, in the same directory).
  - `check` when `backlog.mjs show` fails for one of two items → that item's `issue: 'unknown'`, the other complete.
- [ ] **Step 2: Run** `node scripts/test-tmpdir.mjs skills/backlog-resolve/tools/resolve.test.mjs` — Expected: FAIL.
- [ ] **Step 3: Implement.** `project` is the main checkout's path, as `orchestrate.mjs` resolves it, also from inside a worktree. `CLAUDE_CODE_SESSION_ID` is
  the session id, null when unset.
- [ ] **Step 4: Run** Step 2's command and `node scripts/test-tmpdir.mjs scripts/run-as-main.test.mjs skills/backlog/tools/backlog.test.mjs` — Expected: PASS.
  Then `check` read-only against `run-20261223-134153` in audit-manager's main checkout, with `$BM_RESOLVE_PARKED_HOME` in the scratchpad: four items, and 290's
  `verificationRed` true.
- [ ] **Step 5: Commit** — `feat(resolve): read a run's parked items and record progress on them`

### Task 6: The skill itself

**Files:**
- Create: `skills/backlog-resolve/SKILL.md`, `skills/backlog-resolve/references/finish-item.md` (the subagent's brief)
- Modify: `test/guards/skills-plugin-root.test.ts` (skill list, launcher count if it changes), `test/guards/skill-plugin-root.test.ts`
- Modify: `README.md`, `CLAUDE.md` (lines 3 and 47: eleven skills, nine backlog skills), `docs/overview.md` (lines 3, 24 and 124, and the skill lists),
  `docs/subsystems/skills.md` (counts, a new section, the CLI table), `.claude/rules/skills.md` (the state-directories entry)
- Create: `skills/backlog-resolve/tools/resolve-prompts.test.mjs`

**Interfaces:**
- Consumes: Task 4's trigger, Task 5's commands, Task 1's finding.
- Produces: the trigger `/backlog-manager:backlog-resolve --run <runId> [--reclaim <sessionId>]`, which Task 7 composes.

- [ ] **Step 1: Write the prose guards.** On whitespace-flattened text, `SKILL.md` and `finish-item.md` together must hold:
  - One needle for each of the seventeen rows of the spec's check table: what is found, what happens, whether it asks. The spec's table is the source; the
    skill's own table has the same rows in the same order.
  - `No item is changed before every question is answered or given up on.`
  - A question is shared only between items in the same row with the same offers; at most four per call; item questions in queue order, clean-up last; several
    calls follow each other before any work starts.
  - `Recommended first`: for spent loops with red checks, the run's own limit again; for findings only, the run's own limit again, then opening with findings,
    then leaving it. A larger number (`6`) is offered only when the run's limit is below it.
  - An unanswered call → its items and those of the calls not yet asked are `left`, note `not answered`; the rest go on. No `AskUserQuestion` tool → the same
    for every item that needs an answer. An unanswered clean-up question removes nothing.
  - One item at a time, in queue order, each in its own subagent, whose prompt says it cannot ask and must report instead.
  - Only the main session runs an approved call, once. Refused again → `left`, with the command for the user.
  - Never: merge a pull request, arm auto-merge, force, remove a worktree or branch without the user's yes, work in the main checkout.
  - `finish` runs on every way out, the failed ones included.
- [ ] **Step 2: Run** `node scripts/test-tmpdir.mjs skills/backlog-resolve/tools/resolve-prompts.test.mjs` — Expected: FAIL.
- [ ] **Step 3: Write the skill**, in the order start → check → ask → finish → report.
  - **Which table row an item is in** follows from `Facts`, and the skill says how: `issue: closed`; an open pull request (`gh pr list` for `Closes`, `Fixes` or
    `Refs #<id>`); `inReview` with the latest one closed unmerged; a fresh claim by another session; `refusals`; `carry.verdict` `on-base`, `on-local-base`,
    `conflict`, `wrong-cut`, `unknown-cut`, `nothing`; `inRunPull` with that pull request open; `sharedPaths` or `conflict` while the run's pull request is
    unmerged; `diverged`; `fixLoops` at the item's own `fixLoopLimit` with `verificationRed` true or false; `from: null`. An item that fits several rows takes
    the first in the table's order, save that a risky refused call is always asked about.
  - **On the target** (`on-base`, or `inRunPull` with that pull request `MERGED`, and nothing dirty): claim, comment what was found, close, release: the calls
    `backlog-execute` uses to archive a tracker item. The note names the commit.
  - **`on-local-base`:** `left`, with `git push origin <base>` for the user to run.
  - **`inRunPull` with that pull request `CLOSED`**, or merged with dirty paths beyond it: the first is finished work and goes on; the second is a question.
  - **`conflict`:** `carry.mjs` only says where. The session reads those hunks from git (`git show`), applies `pr-resolve`'s classification, and asks when one
    is not mechanical. With `from: execute/<id>` there is no free branch to redo on: `left` with the paths, no question.
  - **`unknown-cut`, `wrong-cut`:** redo on today's code with the old work as reference, or leave it.
  - **A pull request closed without merging**, on the user's yes: `backlog.mjs review <id> off`, right before the item is handed over.
  - **Risky refused call:** the spec's paragraph, word for word on what counts as risky, with its three offers.
  - **Clean-up question:** only for closed items, naming each worktree and branch and whether it holds uncommitted work. On yes: `git worktree remove` without
    `--force`, then `git branch -d`. What git refuses stays and is reported.
  - **Subagent brief (`finish-item.md`):** the item, its row, the user's answer, the exact `backlog-execute` trigger with `--base <target>` and `--fix-rounds`
    always present, `--continue-from <from>` unless the verdict is `nothing`, `from` is null or the answer was to redo; `--open-with-findings --fix-rounds 0`
    only on that answer, with the findings the user saw. Answers without a flag are sentences in the brief: redo with `<branch>` as something to read, never to
    merge; redo without the code in `<paths>`; go on without the refused call. It runs `resolve.mjs set <id> … --state working` when it starts and before every
    check run, review and fix loop, with `--loop <k> --loops <n>` for a loop: that is what the board shows and what keeps the lock. Its last message is one
    line: the pull request URL, `held`, or `left: <why>`.
  - The main session sets `working` before the subagent starts, and the final state from its last line. A subagent that ends without such a line → `gh pr list`
    once for the item, else `left`.
  - **Description** in the frontmatter: what it does, `/backlog-manager:backlog-resolve --run <runId>`, and that starting a drain is `backlog-orchestrate`'s
    job.
- [ ] **Step 4: Run** Step 2's command, `node scripts/test-tmpdir.mjs scripts/run-as-main.test.mjs skills/backlog/tools/backlog.test.mjs`, and
  `pnpm exec jest test/guards/skills-plugin-root.test.ts test/guards/skill-plugin-root.test.ts test/guards/skill-descriptions.test.ts $(grep -rl "claude/rules\|overview.md" test)`
  — Expected: PASS. `grep -rniE "ten skills|eight backlog" README.md CLAUDE.md docs .claude --include='*.md' --exclude-dir=superpowers` prints nothing.
- [ ] **Step 5: Commit** — `feat(resolve): add the skill that finishes a run's parked items`

### Task 7: The server — start, and what the board reads

**Files:**
- Create: `server/src/agents/resolve-parked.util.ts`, `resolve-parked.service.ts`, `resolve-parked.controller.ts`
- Modify: `server/src/agents/agents.module.ts`, `server/src/agents/agents.service.ts` (the check inside `homeOrchestrateLocks`),
  `server/src/tracker/poller.service.ts` (two small public reads), `shared/types.ts`
- Create: `test/agents/agents-resolve-parked.test.ts`, `test/guards/resolve-parked-twin.test.ts`
- Modify: `test/agents/agents-origin-guard.test.ts`, `test/server/outage.test.ts`, `test/agents/spawn-outcome.test.ts` (sixth launch),
  `test/guards/wire-types.test.ts`, `test/guards/env-isolation.test.ts` (`BM_RESOLVE_PARKED_HOME` joins `READ_ONLY`)
- Modify: `docs/subsystems/api.md`, `docs/subsystems/invariants.md` (new section "Resolving parked items: the session decides, the server only starts it and
  reads"), `.claude/rules/dispatch-watchdog.md`, `.claude/rules/tracker.md`

**Interfaces:**
- Consumes: Task 5's file shapes and the rules it lists as copied; Task 6's trigger.
- Produces, in `shared/types.ts`:
  - `ResolveParkedState` (the seven states) and `ResolveParkedRequest { project: string; runId: string }`.
  - `ResolveParkedItem { id: string; title: string; reason: string | null; hint: string; issue: 'open' | 'closed' | 'unknown'; pr: { number: number; url: string } | null; counts: boolean; state: ResolveParkedState | 'stopped' | null; note: string | null; loop: number | null; loops: number | null }`.
  - `ResolveParkedRun { project: string; runId: string; live: { sessionId: string | null } | null; questions: number; items: ResolveParkedItem[] }`,
    `ResolveParkedPayload { runs: ResolveParkedRun[] }`.
- Produces: `POST /api/agents/dispatch-resolve-parked` (201 → `AgentDispatchResult`) and `GET /api/agents/resolve-parked` (always 200).
- Produces, on `TrackerPollerService`: `openPull(repo: string, issue: number): number | null` (null also before the first sync) and
  `syncedAt(repo: string): number | null`.

**The order of refusals** (body `{ error }`). A store that cannot answer is a 503 `database unavailable` at the point it is asked, never one of these sentences:

| Case | Status | Text |
| --- | --- | --- |
| Not `{ project, runId }` strings, or a run id of another shape | 400 | `body must be { project, runId }` |
| No such run on this machine | 404 | `no run <runId> for this project` |
| The run is not `done`, `failed` or `aborted` | 409 | `this run has not ended` |
| File-backed project | 409 | `resolving parked items needs a GitHub-backed project` |
| Sync off for the repo | 409 | the poller's own `syncOffBlock` sentence |
| A live or starting run in the project | 409 | `an orchestrator run is live in this project` |
| `projectDispatchGate` | 409, or 502 when enabled but unreachable | its own sentence |
| No item counts any more | 409 | `no parked item is left in this run` |
| A resolve session is live in the project | 409 | `parked items of this project are already being resolved` |

- [ ] **Step 1: Write the failing tests.** Every jest suite that reaches this code points `BM_RESOLVE_PARKED_HOME` at its own temp directory.
  - Every row of the table, each with the ones before it satisfied; none of them spawns.
  - Success: prompt exactly `/backlog-manager:backlog-resolve --run run-20261223-134153`, name `resolve parked run-20261223-134153`, permission mode `auto`,
    `remoteControl: true`, the project's own path; 201 with the session id. Two runs in two projects, so a swapped project or run fails.
  - Two POSTs at once → one 201, one 409, one spawn. A POST for another run of the same project → 409; for another project → 201.
  - A leftover lock: fresh → 409; its session dead by the dashboard → the trigger ends in ` --reclaim <id>`; the dashboard throws → 409; no session id → by age
    alone.
  - A live session known only from the progress file and lock (server restarted): the POST is refused, and GET shows `live` with its session id.
  - Unknown spawn outcome: covered by the sixth row in `spawn-outcome.test.ts`'s `LAUNCHES`.
  - `GET`: a run with no parked item is absent; a live run is absent; a run whose items all moved to a newer run is absent.
  - `counts`: issue open, no pull request → true. Issue closed → false. Open pull request → false with its number and link. Pull request closed unmerged → true.
    Before the first sync → `issue: 'unknown'`, true.
  - A `pr-open` recorded at 12:00 with the tracker last synced at 11:59 → `counts: false`, `pr` from the file; synced at 12:01 and no open pull request →
    `counts: true`.
  - An item a later run finished (`merged`, `branched`) is absent from every run's answer.
  - States: session live → as in the file. Dead → `checking`, `asks`, `working` become `stopped` and count; `left` and `held` keep their note and count;
    `pr-open` and `closed` as above. No file → null.
  - A malformed, truncated or oversized progress file, or one whose `project` or `runId` does not match its own path → as if there were none, and the rest of
    the answer is intact.
  - Registry or tracker store down → GET still answers 200; POST answers 503.
  - The hint, first match wins:

    | Item | Hint |
    | --- | --- |
    | no run recorded a branch | `will start from scratch` |
    | loops at the run's limit or `fix-exhausted`, checks red | `will ask: more fix loops?` |
    | the same, checks not red | `will ask: more loops, or ship it?` |
    | saved blocking refusals | `will judge the call, then review` |
    | checks red | `will re-run the tests` |
    | anything else | `will look into it` |

    With a limit of 4 in the run its loops come from, an item at 2 loops with red checks reads `will re-run the tests`, and one at 4 reads
    `will ask: more fix loops?`.

  - Twin suite, by running the tool: home, project directory, file and lock names, the run-id rule, the state list, the lock's time limit, abort's marker text;
    and one shared set of run files on which the tool and the server pick the same newest run, source run, reason, limit, red checks and saved refusals for at
    least four items: one parked in three runs, one whose source run is archived as `<runId>-2.json`, and one in a run with limit 4.
- [ ] **Step 2: Run**
  `pnpm exec jest test/agents/agents-resolve-parked.test.ts test/guards/resolve-parked-twin.test.ts test/agents/spawn-outcome.test.ts test/agents/agents-origin-guard.test.ts`
  — Expected: FAIL.
- [ ] **Step 3: Implement**, following `pr-resolve.service.ts`: judge a stale entry before the reservation, then check and set with no `await` between; keep the
  reservation on an unknown outcome; delete an entry only while it is still the map's. The reservation is keyed by project path. Liveness is `isLive`'s ladder,
  except that no file ends it early: `finish` removes the lock, and a removed lock plus a file from that session is the end. Share what can be shared with
  `pr-resolve` only if that stays smaller than two copies. The progress file and the refusal files are read with a size cap and parsed only when their stat
  changed. Runs come from `OrchestratorService.archive()`, and the live or starting check is the one inside `AgentsService.homeOrchestrateLocks`. Pull its two
  conditions out into one method that answers and does not throw. `homeOrchestrateLocks` calls it and keeps its own two sentences and `RUN_IN_PROGRESS_CODE`;
  the new route calls it and answers with the table's sentence, without that code.
- [ ] **Step 4: Run** Step 2's command,
  `pnpm exec jest test/server/outage.test.ts test/guards/wire-types.test.ts test/guards/env-isolation.test.ts test/guards/claude-rules.test.ts $(grep -rl "TrackerPollerService\|AgentsModule" test)`
  and `pnpm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(api): start a session on a run's parked items and serve its progress`

### Task 8: The block in the run detail, and the marker

**Mocks — open them before drawing:** [before the press](../specs/2026-12-27-resolve-parked-mockups/design-1-block-before.png),
[after it](../specs/2026-12-27-resolve-parked-mockups/design-1-block-after.png), and for the marker only,
[design 3's list strip](../specs/2026-12-27-resolve-parked-mockups/design-3-in-place-before.png). The spec's "On screen" names the one state in the second mock
that cannot happen.

**Files:**
- Create: `client/src/lib/resolve-parked.ts` (pure), `client/src/lib/resolve-parked-api.ts`, `client/src/hooks/useResolveParked.ts`,
  `client/src/components/runs/ResolveParkedBlock.tsx`
- Modify: `client/src/components/runs/RunsView.tsx` (owns the hook; `HistoryRow`), `client/src/components/runs/RunDetail.tsx` (the block, right above the Items
  heading and below "Branches to merge"), `client/src/styles.css`
- Modify: `docs/subsystems/board.md`, `.claude/rules/board.md`
- Create: `test/runs/resolve-parked.test.ts`, `test/runs/resolve-parked-block.test.tsx`; Modify: `test/runs/runs-view.test.tsx`, `test/runs/run-detail.test.tsx`

**Interfaces:**
- Consumes: Task 7's types and routes; `sessionUrl(linkBase, id)`; `Pill`; the dispatch gate the Runs page already holds.
- Produces: `parkedHead(run: ResolveParkedRun): { title: string; sub: string }`, `parkedMarker(run: ResolveParkedRun): string | null`,
  `parkedPill(item: ResolveParkedItem): { text: string; tone: PillTone } | null`.

**Copy, exact:**

| Situation | Title | Sub line | Button | Marker |
| --- | --- | --- | --- | --- |
| 4 count, nothing live | `4 parked items` | `worktrees kept, nothing merged · each one becomes its own PR` | `Resolve parked` | `4 parked · worktrees kept` |
| 1 counts | `1 parked item` | `worktree kept, nothing merged · it becomes its own PR` | `Resolve parked` | `1 parked · worktree kept` |
| live, no session id yet | `Resolving 4 parked items` | `starting` | `Starting…`, disabled | `Resolving · 0 of 4 done` |
| live, none asked or worked on | the same | `checking 4 items` | `Open session` | `Resolving · 0 of 4 done` |
| live, some `asks`, 3 questions | the same | `3 questions are waiting for you` (`1 question is waiting for you`) | `Open session` | `Resolving · 0 of 4 done` |
| live, after that | the same | `2 of 4 done` | `Open session` | `Resolving · 2 of 4 done` |
| nothing counts, nothing live | no block | | | no marker |

Live, the number is every item in the session's file; otherwise it is the items that count. Done is `pr-open` plus `closed`.

| Item state | Pill | Beside it |
| --- | --- | --- |
| `checking` | `checking`, neutral | |
| `asks` | `needs your answer`, amber | |
| `working` | `fix loop 3 of 4`, or `working` without a loop; live tone | |
| `pr-open` | `PR open`, green | `#331`, a link |
| `closed` | `closed`, neutral | |
| `held` | `another session has it`, neutral | its note in place of the reason |
| `left` | `still parked`, amber | its note in place of the reason |
| `stopped` | `stopped`, amber | |
| null, counts | none: the muted hint | |
| null, issue closed | none: muted `closed since` | |
| null, open pull request | `PR open`, green | its link |

- [ ] **Step 1: Write the failing tests**
  - Every row of both tables through the pure functions, with four items in distinct states.
  - Block: rows in the run's own order; id, title, reason, hint; no reason → the line is absent, not empty; `<b>x</b>` in a reason is shown as text; a
    2,000-character reason is clamped by CSS and complete in `title`.
  - Press: posts exactly `{ project, runId }` once on a double click; the button is disabled while the request runs; a refusal's sentence appears in the block,
    and the button is back.
  - The gate's own reason disables the button and is its `title`, as the other launch buttons do it.
  - `Open session` is a link to `sessionUrl(linkBase, sessionId)` in a new tab with `noopener noreferrer`. No `linkBase` → the text `running in the dashboard`,
    no dead link.
  - Not drawn for a remote run, a live run, or a run the payload does not name. The PR and session links accept only the shapes the existing guards accept.
  - Detail order: branch list, block, Items; Attention stays the last section.
  - Marker: inside the row, text only, no button in a button; it does not appear on other rows.
  - Hook: one request per tick for the whole page; every 5 s while a session is live, else every 60 s; at once after a press; a failed poll keeps the last
    answer.
- [ ] **Step 2: Run**
  `pnpm exec jest test/runs/resolve-parked.test.ts test/runs/resolve-parked-block.test.tsx test/runs/runs-view.test.tsx test/runs/run-detail.test.tsx` —
  Expected: FAIL.
- [ ] **Step 3: Implement** with the tokens and components `.claude/DESIGN.md` names; the amber card is the mock's. Poll through `useRefreshing`, like its
  neighbours. At 390 px the pill or hint goes under the reason and the button under the head.
- [ ] **Step 4: Run** Step 2's command, `pnpm run typecheck`, `pnpm exec jest test/guards/claude-rules.test.ts`, and every hit of
  `grep -rl "RunsView\|RunDetail\|useRefreshing\|styles.css" test/` — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(runs): resolve a run's parked items from its detail`

### Task 9: Run it once for real, then look at it — `/ui-verify`

- [ ] **Step 1: Rehearse the whole path on a scratch GitHub-backed project, never on a real one.** It needs a remote, so ask the user before creating or pushing
  anything; without a yes, use a local bare `origin`, stop before §8's `gh pr create`, and report the pull request step as not proven. Three parked items: one
  uncommitted, one with spent loops and a finding left, one already on the target. Expected: one round of questions, two finished items, one closed, the
  progress file going through its states, and the parked worktrees unchanged.
- [ ] **Step 2:** Start the app from this worktree on spare ports with throwaway `BM_ORCH_HOME`, `BM_RESOLVE_PARKED_HOME` and registry fixtures, never the
  user's running stack on 4322/5177. Record the pid and kill only that. The fixtures need every row of Task 8's tables, a 2,000-character reason, a title of 120
  characters, and a run with twelve parked items.
- [ ] **Step 3:** Invoke `/ui-verify` against the three mocks, for the run detail before a press, in each live state and after a session, and for the history
  list. Widths: desktop and 390 px. Light theme. The after-press mock's mix of a waiting question beside open pull requests is a known difference.
- [ ] **Step 4:** Fix every defect it reports on this branch, re-run the suites those fixes touch, and commit them as `fix(runs): …`.
- [ ] **Step 5:** Report which views were seen and at which widths, and anything that could not be shown. The pull request body says `Closes #251` and carries
  the rollout line: merge, `pnpm run plugin:sync`, then the button works.
