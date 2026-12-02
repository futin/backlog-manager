# Tick: skip plan-review for items we filed — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan's own convention (overrides the writing-plans template):** it specifies BEHAVIOUR, exact names, exact values and exact test CASES — never literal
> code. The implementer writes the bodies and the test code; disagree with the plan where the code says otherwise, and say so in the commit. Any size budget
> in here is soft.

**Goal:** a tick's groom of a tracker item filed by a repo writer lands its plan WITHOUT the `plan-review` mark, so the next idle tick can execute it; every
other groom keeps the mark exactly as today.

**Architecture:** the server derives a positive `filedByUs: true` per tracker item from the issue author (`trustedAssociation`); `tick.mjs decide` reads it on
the item it picked, prints `planReview: true|false` on a groom verdict and, only for `false`, adds the skip token `--own-item` to the groom's args; the groom
skill omits `--plan-review` only when that token is present. A throttle keeps own-item grooms off while execute is capped.

**Tech Stack:** NestJS server (TypeScript, jest), skill CLI `tick.mjs` (plain Node ESM, `node --test`), skill prose (Markdown), React client (jsdom jest).

**Spec:** `docs/superpowers/specs/2026-12-02-tick-skip-plan-review-for-own-items-design.md` — read it before Task 1; every task argues from it.

## Global Constraints

- The skip token is spelled exactly `--own-item`, and sits immediately before the marker: `<id>, plan the fix --own-item [backlog-tick]` /
  `<id>, promote it to a task --own-item [backlog-tick]`. No other args change.
- `filedByUs` is `true` or ABSENT, never `false` — the conditional-spread rule `planReview`/`unvetted` follow in `mapIssue`. Absent reads "not ours".
- `planReview` appears on a `groom` verdict only, as a boolean. Not in the lock, not in `last-decide.json`'s caps, not on any other verdict; `record` unchanged.
- Files projects: `planReview` is always `true`, no token, whatever any field says.
- Fail closed everywhere: any unknown (absent field, old server, unresolved writer, token missing) means the mark is written.
- `maxPlans` still blocks EVERY groom (ours included, `--max-plans 0` included); its count is unchanged in code.
- Idle reason groom half when the throttle leaves nothing: exactly `own-item grooms wait while execute is capped`.
- Settings hint for row `Plans awaiting review` (name unchanged), exactly: `A tick stops grooming once this many plans wait for review. A plan for an issue
  filed by a repo writer skips review and is not counted. A job’s <code>--max-plans</code> overrides it.` (curly `’`; `--max-plans` stays in a `<code>`).
- The CLAUDE.md invariant headline stays byte-equal. Docs and comments cite `docs/subsystems/` or the spec path only where comments already cite specs
  (`tick.mjs` cites `docs/superpowers/specs/…` today — keep to that file's habit), never add a `docs/superpowers/` link to a lasting doc or rule file.
- New prose wraps at 160 columns; comments explain why, at the existing density. Commits: `git add <paths>` then `git commit` as separate commands, message
  ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- `tick.mjs` stays self-contained: it imports nothing from `server/`, `shared/` or another skill's `tools/` (`.claude/rules/skills.md`).

## Review Focus

1. **A refactor filed by an outsider, promoted by a tick** — the new task is authored by us, but the decision must read the REFACTOR's `filedByUs` before the
   promote; the promoted task must carry the mark. (Task 2 test: outsider refactor → `planReview: true`, no token.)
2. **An item with `filedByUs` absent while `unvetted` is also absent** (older server, hand-built fixture) — must still mark. (Task 2 test.)
3. **Throttle with only our items and execute capped, beside a full `maxPlans` pile** — the reason must name the pile first (the `maxPlans` gate runs before the
   candidate search), not the throttle. (Task 2 test: capped + `planReview >= maxPlans` + our bug → reason's groom half is the existing `… plans awaiting
   review (cap N)`.)
4. **The token and the groom reference drifting apart** — `tick.mjs` emits a token the groom skill never names, so every own groom silently marks (safe but
   useless). (Task 3 test runs `decide`, takes the token from its `args`, and asserts `skills/backlog-groom/references/backlog-tick.md` names that string.)
5. **A whole-item equality somewhere in the server suites** — every fixture with no `author_association` now maps `filedByUs: true`, so `toEqual` on a mapped
   item changes. (Task 1 step: run every suite that maps issues and update each whole-item expectation by ADDING the key, never by loosening the matcher.)

---

### Task 1: Server — `filedByUs` on every tracker item

**Files:**
- Modify: `server/src/tracker/map-issue.ts` (the spread block around line 316, beside `unvetted`; a doc comment for the new rule near `isUnvetted`, ~line 130–158)
- Modify: `shared/types.ts` (`BacklogItem`, a documented `filedByUs?: true` right after `unvetted?: true`, ~line 354)
- Modify: `.claude/rules/tracker.md` (the "An outsider's tracker issue…" bullet: `trustedAssociation`'s caller list gains `filedByUs`; one sentence on what it
  is — the bare authorship fact, every section, no pin changes it, read by `tick.mjs decide` alone)
- Test: `test/tracker/tracker-map.test.ts` (new `describe('filedByUs', …)` beside `describe('unvetted', …)`, reusing its `map(over, claims, writers)` helper,
  `GROOMED` — declared inside `describe('unvetted')` today, so hoist it to file scope — and `claim()`)

**Interfaces:**
- Produces: `BacklogItem.filedByUs?: true` — set by `mapIssue` iff `trustedAssociation(issue.author_association, issue.user?.login, writers)` is true, in every
  section (bugs, tasks, ideas, refactors, out-of-scope). Carried unchanged through `GET /api/items` and `backlog.mjs show --json` (which prints `item` as the
  API returned it — no `backlog.mjs` change needed; confirm by reading `skills/backlog/tools/backlog.mjs` ~line 2607).

- [ ] **Step 1: Write the failing tests** in `describe('filedByUs')`, each asserting presence with `'filedByUs' in item` (absence) or `.toBe(true)`:
  - `author_association: 'OWNER'`, any writer lookup (`() => false`) → `filedByUs` is `true`.
  - `MEMBER`, login `writer`, lookup `(l) => l === 'writer'` → `true`; same for `COLLABORATOR` (`it.each`).
  - `MEMBER`, login `reader`, lookup answering `undefined` (unresolved) → key absent; answering `false` → absent.
  - `NONE` and `CONTRIBUTOR` (`it.each`) → absent.
  - A refactor (`type:refactor` label — copy how the existing suite labels sections) and an idea (no type label) by `OWNER` → `true`; the same two by `NONE`
    → absent.
  - An outsider's (`NONE`) groomed bug whose body a claim pins (`claim({ pin: bodyHash(GROOMED) })`) → neither `filedByUs` nor `unvetted` in the item.
  - No `author_association` at all → `true` (the shared "absent is trusted" rule; say so in the test name).
- [ ] **Step 2: Run** `pnpm exec jest test/tracker/tracker-map.test.ts` — expected: the new cases FAIL (key never present).
- [ ] **Step 3: Implement** in `mapIssue`: one conditional spread `...(trustedAssociation(...) ? { filedByUs: true as const } : {})` placed after the
  `unvetted` spread, with a comment in the file's style saying: why positive (an absent field must fail closed in `tick.mjs`), why every section (a refactor's
  promote reads the refactor's author), and that no pin changes it (contrast with `unvetted`). Add the `shared/types.ts` doc block in `unvetted`'s shape:
  optional, `true` or absent, never `false`, one writer (`map-issue.ts`), never on a files item, and its one reader (`tick.mjs decide`'s groom verdict).
- [ ] **Step 4: Run** `pnpm exec jest test/tracker test/items test/agents test/runs` — expected: the new cases PASS. Any whole-item `toEqual`/`toStrictEqual` that now
  fails only on the new key: add `filedByUs: true` to the expected object (Review Focus 5). Anything else failing is a real regression — stop and fix.
- [ ] **Step 5: Edit `.claude/rules/tracker.md`** as listed under Files, then run `pnpm exec jest test/guards/claude-rules.test.ts` — expected PASS.
- [ ] **Step 6: Typecheck** `pnpm run typecheck` — expected clean.
- [ ] **Step 7: Commit** `server/src/tracker/map-issue.ts shared/types.ts .claude/rules/tracker.md` plus every test file touched, message
  `feat(tracker): mark items filed by a repo writer filedByUs`.

### Task 2: `tick.mjs decide` — `planReview`, the skip token, the throttle

**Files:**
- Modify: `skills/backlog-tick/tools/tick.mjs` — step 6 "Groom" (~lines 542–554), `trackerGroomCandidate` (~line 723), the idle reason (~line 558), the
  `decide` header comment that lists the verdict fields (top of file, ~lines 1–30, if it lists them).
- Test: `skills/backlog-tick/tools/tick.test.mjs` (helpers to reuse: `project(t, { tracker: true })`, `apiItem(fx, n, over)`, `trackerRoutes`, `withApi`,
  `decide`, `setGh(fx, list | 'fail')`, `item(fx, id, body, fields)`, `BUG_RAW`, `ANY_BODY`).

**Interfaces:**
- Consumes: `filedByUs: true` on `/api/items` rows (Task 1).
- Produces (verdict JSON, groom only): `planReview: boolean`; args gain ` --own-item` before ` [backlog-tick]` iff `planReview === false`. Printed through
  `act(…, { …, extra: { planReview } })`, the same channel as `lowRiskAutoMerge`.

Behaviour to implement:
- `ownAllowed` = execute was NOT capped: `caps.openPrs !== null && caps.openPrs < caps.maxPrs` (i.e. step 5 searched and found nothing).
- The `maxPlans` check stays first and unchanged.
- `trackerGroomCandidate(ctx, mine, state, ownAllowed)`: when `!ownAllowed`, an item with `filedByUs === true` is skipped, and the function reports that it
  skipped at least one (shape is the builder's: a second return field, an out-param, or a counted pre-filter).
- `filesGroomCandidate` is untouched (files never skip by author).
- `planReview` = `tracker && groom.filedByUs === true ? false : true`. For a refactor, `groom` IS the refactor row, so its own flag is read.
- Groom half of the idle reason: `no ungroomed bug or refactor` as today, EXCEPT when the only reason nothing was found is the throttle (at least one own item
  was skipped and nothing else qualified) → `own-item grooms wait while execute is capped`. "Skipped" counts every open own item the author filter removed,
  applied before `groomTaken`, the body read and the failure record — so an own item those checks would also have dropped still reads as throttled.
- Comment the throttle at length: why (an unmarked groom never counts toward `maxPlans`, so a capped tick would otherwise groom one own item per tick with no
  bound), what it does NOT guarantee (one unexecuted own plan at most — a skipped execute lets the next uncapped tick groom another), and why `maxPlans`
  still blocks own grooms (autopilot decision 4 in the spec).

- [ ] **Step 1: Write the failing tests** (tracker unless named files; `--dry-run` unless the case needs a lock; "our" = `filedByUs: true`):
  1. Our ungroomed bug `#4` (`groomed: false, filedByUs: true`), gh `[]` → `verdict: 'groom'`, `id: '#4'`, `planReview: false`,
     `args: '#4, plan the fix --own-item [backlog-tick]'`.
  2. Outsider's ungroomed bug `#4` (no `filedByUs`, `unvetted: true` as a real unpinned outsider bug carries) → `planReview: true`,
     `args: '#4, plan the fix [backlog-tick]'`; and `filedByUs: 'true'` (a string) also → `planReview: true` (the comparison is strict).
  3. Our refactor `#2` (`section: 'refactors', groomed: null, filedByUs: true`) → `planReview: false`, `args: '#2, promote it to a task --own-item [backlog-tick]'`.
  4. Outsider's refactor `#2` → `planReview: true`, no token.
  5. `filedByUs` absent AND `unvetted` absent on an ungroomed bug → `planReview: true`, no token (Review Focus 2 — name the older-server case).
  6. Files: `bug-4` `BUG_RAW` → `planReview: true`, `args: 'bug-4, plan the fix [backlog-tick]'` — and the same with a hand-added `filedByUs: true` frontmatter
     line (an impossible field the files path must ignore).
  7. Throttle, capped (`setGh` two `execute/*` heads, cap 2), only our bug → `verdict: 'idle'`, reason
     `nothing to do: 2 open execute PRs (cap 2); own-item grooms wait while execute is capped`. The same reason when `#4` also has a `failed` groom record.
  8. Throttle, capped, our bug `#4` AND outsider's bug `#5` (`orderGroom` in `tick-lib.mjs` takes bugs by number, so a missing filter would pick `#4`) →
     `groom` of `#5`, `planReview: true`, no token. Same shape for refactors: our refactor `#2` beside an outsider's refactor `#3` → `groom` of `#3`.
  9. Not capped (gh `[]`), no ready item, our bug → `groom`, `planReview: false` (same as 1, but asserted beside `caps.openPrs === 0`).
  10. `setGh(fx, 'fail')` (cannot count open PRs) with only our bug → `idle`, reason ends `; own-item grooms wait while execute is capped`, and starts
      `nothing to do: cannot count open PRs`.
  11. Pile full: not capped, one outsider task carrying `planReview: true` and `--max-plans 1`, plus our ungroomed bug → `idle`, reason
      `nothing to do: no ready bug or task; 1 plans awaiting review (cap 1)`.
  12. `--max-plans 0` with only our ungroomed bug → `idle`, reason ends `; 0 plans awaiting review (cap 0)`.
  13. Capped AND pile full (Review Focus 3): two `execute/*` heads, one outsider task with `planReview: true`, `--max-plans 1`, our ungroomed bug → `idle`,
      reason exactly `nothing to do: 2 open execute PRs (cap 2); 1 plans awaiting review (cap 1)` — the pile sentence, not the throttle one.
  14. Non-dry-run of case 1: the lock file's `verdict` is exactly `{ kind: 'groom', id: '#4' }` (no `planReview` stored), and `last-decide.json`'s `caps`
      has exactly the four keys it has today.
  - Update existing groom assertions that `deepEqual` a whole groom verdict (if any) by adding `planReview: true`; `args` assertions on existing files and
    tracker cases stay byte-identical.
- [ ] **Step 2: Run** `node --test skills/backlog-tick/tools/tick.test.mjs` — expected: cases 1, 3, 7, 8, 9, 10 and the `planReview` field asserts FAIL;
  the rest (11, 12, 13 among them — the `maxPlans` check already runs before the candidate search) may already pass: they pin unchanged behaviour.
- [ ] **Step 3: Implement** the behaviour listed above in `tick.mjs`.
- [ ] **Step 4: Run** `node --test skills/backlog-tick/tools/tick.test.mjs skills/backlog-tick/tools/tick-lib.test.mjs skills/backlog-tick/tools/tick-state.test.mjs`
  — expected: all PASS.
- [ ] **Step 5: Run the twin guards** `pnpm exec jest test/guards/claim-window-twin.test.ts test/guards/execute-held-twin.test.ts test/guards/source-marker-twin.test.ts test/guards/lock-claim-twin.test.ts`
  — expected PASS (nothing they pin should move; a failure means the change touched a twin).
- [ ] **Step 6: Commit** `skills/backlog-tick/tools/tick.mjs skills/backlog-tick/tools/tick.test.mjs`, message
  `feat(tick): skip plan-review on grooms of items a repo writer filed`.

### Task 3: Skill prose — the groom obeys the token, the tick judges by `planReview`

**Files:**
- Modify: `skills/backlog-groom/references/backlog-tick.md` — opening (lines 4–5: the prompt is one of the two shapes, optionally with `--own-item` before the
  marker); "Never ask" bullets (lines 24–27: "the person approving the plan" → the person reads the plan and `## Assumptions (unattended)` on the item —
  before executing it when marked, on the PR's issue when not); the plan-review mark section (lines 33–51: write the mark exactly as today UNLESS the prompt
  carries `--own-item`; then omit `--plan-review` on the tracker `body` / `new tasks … --from` call; on a FILES project the mark is written even if the token
  is somehow present; the decision is `tick.mjs`'s, never the session's — the session never reads the author itself).
- Modify: `skills/backlog-groom/SKILL.md` line 27 — "carries the `plan-review` mark …" becomes conditional: unless the prompt carries `--own-item`.
- Modify: `skills/backlog-tick/SKILL.md`:
  - description (lines 3–5): replace "groom one into a plan marked plan-review" with routing-only wording that no longer claims every plan is marked (e.g.
    "or groom one into a plan"). Keep `>-`, no `Trigger:` trailer.
  - step 1 field list (~line 40): `groom` also carries a TOP-LEVEL `planReview` (a boolean — not `caps.planReview`, the count) — `true` when the plan must land marked, `false` when `args` carries `--own-item`.
  - step 3 `ok` rule (lines 74–77): `ok` when groomed AND, if the verdict said `planReview: true`, marked; a `planReview: false` plan that came back marked
    anyway is still `ok`. Keep the "an unmarked plan would be executed unseen" reasoning, scoped to `planReview: true`.
  - step 4 final message (~line 108): "its plan awaits review" only when `planReview: true`, otherwise "its plan is ready to execute".
- Test: `skills/backlog/tools/backlog.test.mjs` (the prose-pin suite; `GROOM_TICK_MD` already exists ~line 3048).

**Interfaces:**
- Consumes: the token `--own-item` and the `planReview` field (Task 2).

- [ ] **Step 1: Write the failing prose pins** in `backlog.test.mjs`, one `test(…)` named for the seam, each `assert.ok(text.includes(needle), '<rule lost>')`:
  - `GROOM_TICK_MD` includes `` `--own-item` `` and states that a files project marks regardless (pick a needle phrase from your wording).
  - `skills/backlog-groom/SKILL.md` includes `--own-item`.
  - `skills/backlog-tick/SKILL.md` includes both `planReview: true` and `planReview: false` (absent today — line 85's `item.planReview` must not satisfy the
    pin) and the phrase `its plan is ready to execute`; its description no longer includes `marked plan-review`.
  - In `skills/backlog-tick/tools/tick.test.mjs`, token/reference agreement (Review Focus 4): run `decide --dry-run` on Task 2 case 1's fixture, take the
    token from its `args` (the word between `plan the fix ` and ` [backlog-tick]`), read `../../backlog-groom/references/backlog-tick.md` (a read, never an
    import) and assert the token starts with `--` and the file contains it. Name the test so its failure says the two skills disagree.
- [ ] **Step 2: Run** `node --test skills/backlog/tools/backlog.test.mjs skills/backlog-tick/tools/tick.test.mjs` — expected: the new pins and the agreement
  case FAIL.
- [ ] **Step 3: Edit the three Markdown files** as listed. Existing pins in `backlog.test.mjs` (the `## Verify` / `## Assumptions (unattended)` case ~line
  3097) must keep passing — keep their needles' text intact.
- [ ] **Step 4: Run** `node --test skills/backlog/tools/backlog.test.mjs skills/backlog-tick/tools/tick.test.mjs` and
  `pnpm exec jest test/guards/skill-descriptions.test.ts` — expected: all PASS, the token/reference agreement case included.
- [ ] **Step 5: Commit** the three Markdown files, `backlog.test.mjs` and `skills/backlog-tick/tools/tick.test.mjs`, message `feat(skills): groom and tick honour the own-item skip`.

### Task 4: Settings hint

**Files:**
- Modify: `client/src/components/settings/TickGroup.tsx` (lines 86–93, the `Plans awaiting review` hint)
- Test: `test/settings/settings-tick.test.tsx` (the "draws the two caps beside Halt after" case, ~line 97)

- [ ] **Step 1: Write the failing assertion**: the hint's text content (the row's hint element, found the way the suite already finds `--max-plans`) equals
  exactly `A tick stops grooming once this many plans wait for review. A plan for an issue filed by a repo writer skips review and is not counted. A job’s
  --max-plans overrides it.` (as `textContent`, so the `<code>` tags vanish), and `--max-plans` is still found by `getByText`.
- [ ] **Step 2: Run** `pnpm exec jest test/settings/settings-tick.test.tsx` — expected FAIL on the text.
- [ ] **Step 3: Change the hint** to the Global Constraints string, keeping `--max-plans` in its `<code>` element and the row label unchanged.
- [ ] **Step 4: Run** the same suite — expected PASS (and no act() warning; `.claude/rules/tests.md`).
- [ ] **Step 5: Commit** `client/src/components/settings/TickGroup.tsx test/settings/settings-tick.test.tsx`, message
  `feat(settings): say own-item plans skip review in the tick hint`.

A copy-only change in one existing row; no mock, so no `/ui-verify` task.

### Task 5: Reference docs and the skills rule file

**Files:**
- Modify: `docs/subsystems/skills.md` (~line 316, "**Unattended means a gate.**"): the mark is written for an outsider-filed tracker item and on every files
  project; a tick's groom of an item a repo writer filed carries none (`filedByUs`, decided by `tick.mjs`, the `--own-item` token), under the throttle; the
  review of such a plan moves to its PR, and its `## Assumptions (unattended)` are read on the issue.
- Modify: `docs/subsystems/invariants.md` (§ "A tick does one unit, only when idle, and never executes a plan that awaits review", ~line 289): add the why —
  authorship is the only fact that tells a plan nobody trusted asked for apart from ours; a tick's own groom pins an outsider's body, which clears `unvetted`,
  so `plan-review` is the outsider's last gate and the skip must key on the AUTHOR; fail-closed skew; the throttle and why `maxPlans` still blocks own grooms.
- Modify: `.claude/rules/skills.md`, the tick bullet: the sentence "The mark is … written in the SAME write as the plan …" gains that it is written for an
  outsider-filed tracker item and on every files project, and that a groom whose verdict carries `planReview: false` (args `--own-item`) writes none, offered
  only while execute is not capped; the idle reason; the `plan-review: true` frontmatter sentence in the `started:`/`phase:` bullet says a files tick groom
  always writes it. CLAUDE.md's headline for this rule stays byte-equal — only text after the headline changes.

- [ ] **Step 1: Edit the three files.** New text only; never reflow untouched lines.
- [ ] **Step 2: Run** `pnpm exec jest test/guards/claude-rules.test.ts` and any docs guard that reads these files (`grep -l "invariants.md\|subsystems/skills.md" test/guards/`)
  — expected PASS.
- [ ] **Step 3: Commit** the three files, message `docs: record the own-item plan-review skip`.

### Task 6: Verify the branch

- [ ] **Step 1:** `grep -rl "filedByUs\|own-item" test/ skills/*/tools/*.test.mjs` — add every hit not already run to the run below (source guards).
- [ ] **Step 2:** Run the touched suites only (CI runs the full one): `node --test skills/backlog-tick/tools/*.test.mjs skills/backlog/tools/backlog.test.mjs`
  and `pnpm exec jest test/tracker test/items test/agents test/runs test/settings/settings-tick.test.tsx test/guards` — expected all PASS; `pnpm run typecheck` clean.
- [ ] **Step 3:** `git diff main --stat` lists only the files named in Tasks 1–5 plus the spec, plan and review reports.
