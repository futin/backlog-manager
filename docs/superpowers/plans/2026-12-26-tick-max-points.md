# A maximum score for the tick: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a tick executes only bugs and tasks scored at or below a maximum, set by `--max-points` or by a Settings row, and off by default.

**Architecture:** `maxPoints` joins `maxUsage` as a nullable key of `settings/tick.json`, written by the server and read by the server and by `tick.mjs`. The two
pick functions in `tick.mjs` skip items over the limit and count them, and `decide` puts that count in its reason. Grooming, order, lock and breaker stay as they
are.

**Tech stack:** Node ESM skill tools (`node --test`), NestJS, React, jest.

**Spec:** `docs/superpowers/specs/2026-12-26-tick-max-points-design.md`

**Conventions of this plan.** It gives behaviour, names, exact strings and exact test cases, never code. This overrides writing-plans' "test assertions as code".
Any size it names is soft. The implementer may disagree with a step and says so instead of working around it.

## Global constraints

- Scores are 1, 2, 3, 5, 8, 13. The limit is inclusive. `null` is off, off is the default, and off is exactly today's behaviour.
- `tick.mjs` and its siblings import nothing from `server/`, `shared/` or another skill. A copy names its original in a comment.
- Read `.claude/rules/tick.md`, `skills.md`, `board.md` and `tests.md` before editing what they cover. Comments say why, wrapped at 160 columns.
- Never touch the worktree `.worktrees/story-points`; another session has a merge open there.
- Commit by path. No push and no PR.

## Review focus

1. An API row with no `points` key (an older server) is held back and counted as not scored. Task 2.
2. A `points:` line that exists only on disk, not at the base, counts as not scored. Task 2.
3. A `runner-fix` item over the limit is not picked although it sorts first; the next one that fits is. Task 2.
4. `--peek` with only oversized items and nothing to groom exits 10 and gives the held-back reason. Task 2.
5. A Reset, or a save of another key, keeps `maxPoints`. Task 1.

---

### Task 1: the setting, on both sides of `tick.json`

**Files**
- Modify: `shared/types.ts` (`TickConfig`, `TICK_CONFIG_KEYS`, their comments, and the comment on `BacklogItem.points`,
  which says no tick reads it), `server/src/tick/tick-breaker.util.ts`,
  `server/src/tick/tick.service.ts`, `server/src/tick/tick.controller.ts`, `client/src/lib/ticks.ts`, `skills/backlog-tick/tools/tick-breaker.mjs`,
  `skills/backlog-tick/tools/tick-lib.mjs`
- Test: `test/tick/tick-breaker.test.ts`, `test/tick/tick-routes.test.ts`, `test/tick/ticks-lib.test.ts`, `test/guards/tick-breaker-twin.test.ts`,
  `test/ui/contract-pins.test.ts`, `skills/backlog-tick/tools/tick-breaker.test.mjs`
- Fixtures that spell a whole `TickConfig` and need `maxPoints: null`: `test/settings/settings-tick.test.tsx`, `test/board/poll-coalescing.test.tsx`,
  `test/agents/plan-review-chip.test.tsx` (two), `test/runs/runs-view.test.tsx`, `test/tick/ticks-hook.test.tsx`, `test/tick/tick-monitor.test.tsx`

**Produces**
- `shared/types.ts`: `TickConfig.maxPoints: Points | null`; `TICK_CONFIG_KEYS` ends with `'maxPoints'`; `TICK_POINTS_DEFAULT: Points`, value 3, the value the
  Settings switch writes and never a read fallback.
- `tick-lib.mjs`: `export const POINTS`, the six scores, a hand copy of the shared list; `tick-breaker.mjs` imports it.
- `tick-breaker.mjs`: `readTickSettings()` answers `maxPoints` in every `ok` result.
- `readPointsCap(v)` in `tick-breaker.mjs` and in `tick-breaker.util.ts`, the same rule twice.

**Reading rule** (`readPointsCap`): not a whole number → `null`; otherwise the highest score that is not above it, and 1 for anything below 1.

- [ ] **Step 1: write the failing tests.**
  - One clamp table, `POINTS_CAP_CLAMP`, carried by both `tick-breaker` suites as `USAGE_CLAMP` is: `1→1, 2→2, 3→3, 4→3, 5→5, 6→5, 7→5, 8→8, 12→8, 13→13, 14→13,
    99→13, 0→1, -5→1`; and `2.5, '5', true, null, [5]` and a missing key → `null`. A missing file → `null`.
  - The twin guard: `maxPoints` joins `FIELDS`; the bodies carry 8 (valid), 99 (high), 0 (low), 2.5 (floats), `'5'` (strings), `null` (nulls), and a new body with
    `maxPoints: 4`. A case checks the tool's `POINTS` against the shared one.
  - `writeTickFile`: a file with `maxPoints: 5` keeps it through a save of `haltAfter` and through a Reset; `null` stores `"maxPoints": null`; 8 stores 8.
    Whole-file expectations gain `maxPoints: null` after `maxUsage`, the byte-exact one included.
  - Routes: `GET` with no file, and with an unreadable one, answers `maxPoints: null`; `POST` takes each of the six and `null` and answers it back; `4, 0, 21, 2.5,
    '5', true` are each `400 maxPoints must be one of 1, 2, 3, 5, 8, 13 or null` with the file unchanged; a post over an unreadable file is 409 and leaves it
    byte-identical. The "every key in one body" case gains `maxPoints: 5`.
  - `ticks-lib`: a config without `maxPoints` is `malformed`; 5 and `null` are accepted, `'5'` is not.
  - `contract-pins`: the key list ends with `maxPoints`.
- [ ] **Step 2: run them and see them fail** for the missing key: `pnpm run test:jest -- test/tick test/guards/tick-breaker-twin.test.ts test/ui/contract-pins.test.ts`
  and `node scripts/test-tmpdir.mjs skills/backlog-tick/tools/tick-breaker.test.mjs`.
- [ ] **Step 3: implement.** The controller's `KIND` map gets a `points` kind that builds its message from the shared `POINTS`. The service's unreadable branch
  answers `null`. Comments that count keys ("five") are corrected where the count changes.
- [ ] **Step 4: run the same suites, the fixture suites named above, and `pnpm run typecheck`.** All pass.
- [ ] **Step 5: commit** `feat(tick): store a maximum score in tick.json`.

### Task 2: `decide` applies it

**Files**
- Modify: `skills/backlog-tick/tools/tick.mjs`, `skills/backlog-tick/tools/tick-lib.mjs`, `skills/backlog-tick/SKILL.md`
- Test: `skills/backlog-tick/tools/tick.test.mjs`, `skills/backlog/tools/backlog.test.mjs`, `test/guards/item-reader-twin.test.ts`

**Consumes:** `POINTS`, `readTickSettings().maxPoints`.

**Produces**
- `tick-lib.mjs`: `pointsOf(raw)`, a score or `null`, comparing as text as `pointsOrNull` in `orchestrate.mjs` does, so `05` and `5.0` are not scores.
- `decide --max-points N`. The effective limit is the flag, else the setting, else `null`.
- `filesExecuteCandidate` and `trackerExecuteCandidate` take the limit and answer `{ item, above, unscored }`; `item` is `null` when nothing qualified.

**Behaviour**
- The check runs after groomed, plan review, in review, unvetted and `executeTaken`, and before the body fetch and the failure record.
- A held-back item counts once, as `above` or as `unscored`. An early return makes the counts irrelevant, so they are used only when `item` is `null`.
- With `above + unscored > 0`, `executeWhy` is `no ready bug or task scored <max> or below (<n> held back: <a> over the limit, <u> not scored)`; a zero part is left
  out. Otherwise it stays `no ready bug or task`.
- The flag is read by the same text rule as `pointsOf`. A bad value is a usage error: `--max-points needs one of 1, 2, 3, 5, 8, 13, got <shown>`.
- `status` prints `caps: plans 3, PRs 2, points any (default)` or, from a file, `caps: plans 3, PRs 2, points up to 3 (tick.json)`, and `--json` puts `maxPoints` in `caps`. An unreadable file shows `any`.
- The verdict's own `caps` object and `last-decide.json` do not change: the board reads them by shape, and the reason already says what was held.

- [ ] **Step 1: write the failing tests** in `tick.test.mjs`. Fixtures hold one item at the limit and one on the next score up, so a wrong
  comparison shows.
  - Files, limit 3: `bug-1` at 8, `bug-2` unscored, `task-3` at 3 → `execute task-3`. The same with limit 2 and nothing to groom → `idle`, reason
    `nothing to do: no ready bug or task scored 2 or below (3 held back: 2 over the limit, 1 not scored); no ungroomed bug or refactor`.
  - Only oversized: `(1 held back: 1 over the limit)`. Only unscored: `(1 held back: 1 not scored)`.
  - Tracker, limit 3: `#1` at 5, `#2` with no `points` key, `#3` at 3 → `execute #3`, and the bodies of `#1` and `#2` are never requested. The
    same rows with limit 2 and nothing to groom → `idle` with `(3 held back: 2 over the limit, 1 not scored)`, and no body is requested.
  - No limit: `bug-1` at 13 executes, and so does an unscored one.
  - Limit 13: a 13 executes, an unscored one does not.
  - Setting 3 with flag 8 picks an 8; setting 8 with flag 3 does not.
  - A committed item with no score, scored 2 on disk only, is held back as not scored.
  - A `runner-fix` item at 8 with a plain task at 2, limit 3 → the task.
  - Files, limit 3: one item at 8 with a failure record for its current hash is still counted, `(1 held back: 1 over the limit)`.
  - Not counted as held back, each at 8 under limit 3: an item with `plan-review`, one whose branch exists, and on a tracker one in review and one unvetted.
  - Everything held back and an ungroomed bug present → `groom`, with the held-back text inside the groom reason, and an own item on a tracker is still groomed
    with `--own-item`.
  - `--peek` with only oversized items → exit 10, the held-back reason, no lock, `state.json` unchanged.
  - `--max-points` with `0, 4, 21, 2.5, x, 05`, an empty string and no value → exit 1, with `--peek` too.
  - `status`, text and JSON, for no file, `maxPoints: 3`, a file without the key (`points any (tick.json)`), and an unreadable file. The existing `caps:` expectations gain the new part.
  - In `skills/backlog/tools/backlog.test.mjs`, beside the `TICK_SKILL_MD` cases: the tick skill names `--max-points` in the flags the session passes through.
  - In `item-reader-twin`, `pointsOf` over `readFrontmatter` joins the `points:` table.
- [ ] **Step 2: run and see them fail.**
- [ ] **Step 3: implement**, with the file header, `USAGE` and the step 5 and step 6 comments brought in line. The step 6 comment on `ownAllowed` says the limit does
  not throttle own-item grooms, and that the user accepted plans collecting above it.
- [ ] **Step 4: update `SKILL.md`**: the flag in the pass-through list, the setting it falls back to, and one clause in the `idle` list saying the reason names
  held-back items and that nothing is to be done about it.
- [ ] **Step 5: run** every suite under `skills/backlog-tick/tools/`, `backlog.test.mjs`, `item-reader-twin`, `skill-descriptions`. All pass.
- [ ] **Step 6: commit** `feat(tick): execute only items at or below a maximum score`.

### Task 3: the Settings row

**Files**
- Modify: `client/src/components/settings/TickGroup.tsx`, `client/src/styles.css` only if the usage row's wrapper cannot be shared
- Test: `test/settings/settings-tick.test.tsx`

**Consumes:** `TICK_POINTS_DEFAULT`, `POINTS`, `TickConfig.maxPoints`.

- [ ] **Step 1: write the failing tests.**
  - The row **Largest item to execute** sits right after **Five-hour usage cap**. Its hint reads `A tick executes only bugs and tasks scored at or below this many
    points, and skips those with no score. Grooming is not limited. A job’s --max-points overrides it.` with the flag in `<code>`.
  - Off: the switch is off, and the stepper shows 3 and is disabled. Switching on posts exactly `{ maxPoints: 3 }`.
  - On at 5: one press up posts `{ maxPoints: 8 }`, one press down posts `{ maxPoints: 3 }`. At 13 up is disabled, at 1 down is.
  - Switching off posts `{ maxPoints: null }`. The card shows the answer, not the press.
  - An unreadable file disables both. The card still has exactly one spinbutton.
- [ ] **Step 2: see them fail. Step 3: implement** with `Switch` and `NumberField` in ladder mode over `POINTS`, unit `points`, labels `Largest item to execute`
  and `Largest item to execute value`, and correct the component comment's row count.
- [ ] **Step 4: run** `test/settings/settings-tick.test.tsx`, the style guards under `test/guards/`, and `pnpm run typecheck`. All pass.
- [ ] **Step 5: commit** `feat(board): set the tick's largest item in Runs settings`.

### Task 4: docs and the "never gate" sentences

**Files**
- Modify: `docs/subsystems/invariants.md`, `docs/subsystems/skills.md`, `docs/subsystems/api.md`, `docs/subsystems/board.md`, `docs/overview.md`, `README.md`,
  `.claude/DESIGN.md`, `.claude/rules/tick.md`, `.claude/rules/skills.md`, `.claude/rules/orchestrator.md`, `skills/backlog/SKILL.md`,
  `skills/backlog-groom/references/points.md`, `skills/backlog-tick/tools/*.mjs` comments if any still says otherwise

- [ ] **Step 1: the invariant.** Its heading becomes `Story points gate only where a person sets a limit, and they are relative to one project`; the anchor changes in
  every file that links it. The text says a score decides something in two places, both a limit a person sets and both saying what they hold back: the
  Orchestrate sheet's `max points` and the tick's `maxPoints`. Dispatch, the orchestrator's gate, order and `--max` still read none. It says why unscored items are
  held back under a limit, that an item over it still runs from the board, and what keeps a groom from scoring low to get an item
  through: a tick session can see the limit, so `points.md` forbids it, and a score is set against finished items.
- [ ] **Step 2: the tick docs.** The key, its reading rule, its 400 and its default join the text on `maxUsage` in `tick.md`, `api.md`, `invariants.md`, `board.md`
  and `DESIGN.md` §8.6. Counts change with it ("five keys", "all five", "the one key whose absence means off"). `rules/skills.md` and `docs/subsystems/skills.md`
  describe the check, the reason text, and that grooming goes on. `overview.md` and the README row name the setting.
- [ ] **Step 3: the skill prose.** `skills/backlog/SKILL.md` and `points.md` say that the one thing that skips an item for its score is a limit a person set, on the
  sheet or for the tick. `points.md` also gains `A limit you have seen, in a prompt or in a tick's reason, is never a reason for a lower score.` Add a case beside
  the one that pins `The item stays executable` in `skills/backlog/tools/backlog.test.mjs` for that sentence, and keep the pinned one true.
- [ ] **Step 4: check.** `grep -rnE "never gate|gates? nothing|no gate reads|nothing refuses an item|story-points-inform"` over `docs/subsystems`, `docs/*.md`,
  `.claude`, `skills`, `shared`, `server/src`, `client/src` leaves no line that the new limit makes false. Run `test/guards/claude-rules.test.ts`, the doc-link
  guards, and `skills/backlog/tools/backlog.test.mjs`. All pass.
- [ ] **Step 5: commit** `docs: describe the tick's maximum score`.

### Task 5: see it work

- [ ] **Step 1: the tool.** In a scratch files project with a `BM_TICK_HOME` and `BM_TICK_FILE` of its own, run `decide --dry-run` with no limit, with `--max-points 3`,
  and with the setting. The three answers match Task 2.
- [ ] **Step 2: the row.** `/ui-verify` on Runs › Settings, light theme: off, on at 5, on at 13, unreadable, and at phone width. There is no mock; the row is
  compared with the usage-cap row above it.
- [ ] **Step 3: the touched suites once more**, `pnpm run typecheck` and `pnpm run build`. Never the full `pnpm test`: CI runs that.
