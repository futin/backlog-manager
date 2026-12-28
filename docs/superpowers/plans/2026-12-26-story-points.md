# Story Points on Groomed Items Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended here) or superpowers:subagent-driven-development to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every groomed bug and task can carry a Jira-style score (1, 2, 3, 5, 8, 13), and the Orchestrate sheet can show and run only items up to a chosen
score.

**Architecture:** The score is a `points:<n>` label on a tracker issue or a `points:` frontmatter line in a files project, read into `BacklogItem.points`. One
CLI verb, `backlog.mjs points`, writes it, through a twelfth write route on a tracker project. The groom skill scores by comparing with finished items that
`backlog.mjs points-refs` prints. The sheet's filter is client-side only: with a limit it sends the visible ticked ids.

**Tech Stack:** NestJS, React, TypeScript, jest, `node --test` for the skill tools, plain ESM `.mjs` CLIs.

**Spec:** [docs/superpowers/specs/2026-12-26-story-points-design.md](../specs/2026-12-26-story-points-design.md). Read it before Task 1.

## How to read this plan

This plan fixes **behaviour and exact test cases, not code**. That replaces the writing-plans default of assertions as code: the implementer writes every body
and every assertion. Signatures, names, literal strings and expected values below are binding. If one of them is wrong when you meet the real code, say so and
fix the plan line; do not bend the code around it. Any size remark is a guide, never a reason to drop a rule or a case.

## Global Constraints

- The values are exactly `1, 2, 3, 5, 8, 13`. No points is "not scored": the key is absent, it is drawn as `—`, and it is never read as `0`.
- Nothing gates on points: no dispatch, tick or orchestrator gate reads them.
- Skill tools import nothing from `server/`, `shared/` or another skill's `tools/`. A shared rule is a hand copy pinned by a guard test.
- Read the matching `.claude/rules/*.md` before editing under its paths: `items.md`, `tracker.md` and, for `map-issue.ts`, `orchestrator.md` (server),
  `skills.md` and `orchestrator.md` (skills), `board.md` (client), `tests.md` (tests).
- Comments explain why, at the density of the file they are in. New prose wraps at 160 columns; existing text is not reflowed. Code and lasting docs cite
  `docs/subsystems/`, never `docs/superpowers/`.
- pnpm only. Jest suites live in `test/<feature>/`; node suites sit beside their tool.
- Per task, run the suites it names **plus** every guard that mentions a symbol you gave a new caller (`grep -rl <symbol> test/`). Do not run the whole
  `pnpm test`: CI is the full gate. Independent suites can run side by side in one call.
- Commit after every task; commit bodies wrap at 72 and end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Do not push and do not open a PR
  without the user's word.

## Review Focus

1. A limit is set and the queue then empties while the sheet is open: Start must stay refused. A plain whole-queue request here would run items above the limit.
   → Task 5.
2. "Select none" or "select all" under a limit, then back to "any": ticks of rows that were hidden must be as the person left them. → Task 5.
3. A files item with CRLF line endings or unusual frontmatter spacing gets a score: only the points line changes, in the file's own line ending. → Task 3.
4. A plan that ends in `## Points` must still read as groomed, still be executable, and still give the same `## Verify` checks. → Task 4.
5. A label change half lands (added, then a removal fails): the item must not lose its score, and the same command must repair it. → Task 2.

## Files

| File | Change | Task |
| ---- | ------ | ---- |
| `shared/types.ts` | Modify: `POINTS`, `Points`, `isPoints`, `BacklogItem.points`, `ItemCreateRequest.points`, `ItemPointsRequest`, `ItemPointsResult`, `RunQueueItem.points` | 1, 2, 6 |
| `server/src/tracker/labels.ts`, `server/src/tracker/map-issue.ts`, `server/src/items/scan.util.ts`, `server/src/items/parse.util.ts` | Modify | 1 |
| `server/src/items/items-write.controller.ts`, `server/src/items/sources/source.ts`, `server/src/items/sources/github.source.ts` | Modify | 2 |
| `skills/backlog/tools/backlog.mjs` | Modify | 3 |
| `skills/backlog-groom/SKILL.md`, `skills/backlog-groom/references/pr-mode.md`, `skills/backlog-groom/references/backlog-tick.md` | Modify | 4 |
| `skills/backlog-groom/references/points.md` | **Create** | 4 |
| `client/src/lib/orchestrate-draft.ts`, `client/src/hooks/useOrchestrateDraft.ts`, `client/src/components/board/OrchestrateSheet.tsx`, `client/src/components/board/orchestrate/ItemsStep.tsx`, `client/src/components/board/orchestrate/OrderStep.tsx`, `client/src/components/board/ItemModal.tsx`, `client/src/styles.css` | Modify | 5 |
| `skills/backlog-orchestrate/tools/orchestrate.mjs`, `test/fixtures/orchestrator-run.json`, `skills/backlog-retro/tools/lib/{run-files,totals,text}.mjs`, `skills/backlog-retro/SKILL.md` | Modify | 6 |
| Docs and rule files listed in Task 7 | Modify | 7 |

---

### Task 1: The value, its labels and both readers

**Files:** Modify `shared/types.ts` (`BacklogItem`, ~296–385), `server/src/tracker/labels.ts`, `server/src/tracker/map-issue.ts` (186–225, ~300–322),
`server/src/items/scan.util.ts` (`parseRow`, ~69–125), `server/src/items/parse.util.ts`. Test `test/tracker/tracker-labels.test.ts`,
`test/tracker/tracker-map.test.ts`, `test/tracker/tracker-poll.test.ts` (617–627, 664, 705), `test/items/items.test.ts`.

**Interfaces — produces:**

- `shared/types.ts`: `POINTS: readonly [1, 2, 3, 5, 8, 13]`; `type Points = (typeof POINTS)[number]`; `isPoints(value: unknown): value is Points` (numbers only,
  so `'5'` is false); `BacklogItem.points?: Points`, present or absent, never `null` or `undefined` as a key.
- `labels.ts`: `POINTS_LABELS: readonly string[]` (`points:1` … `points:13`, ascending); `pointsLabel(points: Points): string`;
  `pointsOnIssue(names: string[]): Points[]` (ours only, ascending).
- `server/src/items/parse.util.ts`: `parsePoints(raw: string | undefined): Points | undefined`, the files reader's one rule.

- [ ] **Step 1: Write the failing tests**
  - `tracker-labels`: `TRACKER_LABELS` holds 17 names; the last six are `points:1, points:2, points:3, points:5, points:8, points:13`, in that order, after
    `plan-review`. Correct with it the count at 47, the positional assertions at 56, 68, 79 and 84, and the title at 77
    (`the last label is plan-review, after in-review`), since `plan-review` is no longer the last. Every new label has a six-digit colour and a description of
    at most 100 characters (GitHub's limit).
  - `tracker-poll`: a repo that already has the older eleven gets exactly six create calls, for the six new names. Correct the expectations around it that name
    or count the old eleven (the `eight` fixture at 617 filters by name and must drop the six too).
  - `tracker-map`, one case each:

    | Labels on the issue | `item.points` | `item.tags` | errors |
    | --- | --- | --- | --- |
    | `type:task`, `points:5`, `ui` | 5 | `['ui']` | none |
    | `type:task`, `ui` | key absent (`'points' in item` is false) | `['ui']` | none |
    | `type:task`, `points:8`, `points:3` | 8 | `[]` | one: `gh:<owner>/<repo>#<n>: 2 points labels (points:3, points:8) — using points:8` |
    | `type:task`, `points:4` | absent | `['points:4']` | none |
    | `type:task`, `points:4`, `points:2` | 2 | `['points:4']` | none |
    | `type:bug`, `points:13`, closed as completed | 13 | `[]` | none |

    Add a case whose two labels sort differently as text and as numbers, listed as `points:2` then `points:13`: the answer is 13 and the error ends
    `2 points labels (points:2, points:13) — using points:13`.
  - An unlabelled issue with `points:5` keeps `points: 5` on its `ideas` row: the readers do not judge the section.
  - `items.test.ts`, files frontmatter: two lines, `points: 8` then `points: 3` → 3, the last one. `points: 5` → 5; `points: 13` in `done/` → 13; `4`, `05`,
    `5.0`, `five`, an empty value and `0` → key absent, and the item is still listed with no scan error.
- [ ] **Step 2: Run them; expect failures** on the missing names and the count of 11: `pnpm run test:jest test/tracker/tracker-labels.test.ts
  test/tracker/tracker-map.test.ts test/tracker/tracker-poll.test.ts test/items/items.test.ts`
- [ ] **Step 3: Implement.** The mapper takes the highest value of `pointsOnIssue`, filters exactly our six out of `tags`, and spreads `points` like the other
  optional marks. The files reader accepts only a trimmed value whose text is exactly one of the six.
- [ ] **Step 4: Run Step 2's command and `pnpm run typecheck`; expect a pass.**
- [ ] **Step 5: Commit** `feat(tracker): read story points off labels and frontmatter`

---

### Task 2: The write route

**Files:** Modify `shared/types.ts` (beside `ItemPlanReviewRequest`, ~4405; `ItemCreateRequest`, 4135), `server/src/items/items-write.controller.ts` (`create`
~100–130, `review` 303, `plan-review` 324), `server/src/items/sources/source.ts` (`ItemWriter`, 192–256), `server/src/items/sources/github.source.ts` (`create`
~280, `planReview` 1138). Test `test/tracker/tracker-write.test.ts`, `test/tracker/tracker-sync-refusals.test.ts` (149), `test/server/outage.test.ts` (301),
`test/agents/agents-origin-guard.test.ts` (route list ~151–180), `test/guards/wire-types.test.ts`.

**Interfaces**

- Consumes: Task 1's `Points`, `isPoints`, `POINTS_LABELS`, `pointsLabel`, `pointsOnIssue`.
- Produces: `ItemPointsRequest extends ItemWriteRequest { id: string; points: Points | null }`; `ItemPointsResult { id: string; points: Points | null }`;
  `ItemWriter.points(project, marker, req: ItemPointsRequest): Promise<WriteOutcome<ItemPointsResult>>`; `POST /api/items/points`;
  `ItemCreateRequest.points?: Points` (used only by `import`, so that a scored item is never created without its score).

- [ ] **Step 1: Write the failing tests**, modelled on the `plan-review` block at `tracker-write.test.ts:920`.
  - Body: `points` of `4`, `0`, `'5'`, `true` or absent → 400 `{ error: 'points must be one of 1, 2, 3, 5, 8, 13, or null' }` and no GitHub call. A missing
    `project` or `id` → the 400 the other routes give.
  - Label calls, in order, after one fresh issue read:

    | Issue carries | Request | Calls | Answer |
    | --- | --- | --- | --- |
    | `type:task` | 5 | add `points:5` | `{ id: '#31', points: 5 }` |
    | `type:task`, `points:3` | 5 | add `points:5`, remove `points:3` | 5 |
    | `type:task`, `points:5` | 5 | none | 5 |
    | `type:task`, `points:5`, `points:8` | 5 | remove `points:8` | 5 |
    | `type:task`, `points:3`, `points:8`, `points:4` | null | remove `points:3`, remove `points:8` | null |
    | `type:task` | null | none | null |

  - **Only bugs and tasks.** A number for an issue whose fresh read is an idea, a refactor, unlabelled or closed as not planned → 409
    `{ error: '#31 is not a bug or a task' }` and no label call; the cache is allowed to say otherwise, the fresh read decides. `null` for the same four is
    accepted and removes our labels.
  - Added labels go through the add-labels call with that one name; no request ever sends a whole label set, and the issue body is never sent.
  - A removal answered 404 is success. A failed fresh read is a refusal with no label call. A failed add is a refusal with no removal call.
  - **Half-landed:** the issue carries `points:3`, the request is 8, the add lands, the removal answers 500. The answer is a refusal; the cached item reads 8
    with the mapper's two-label error; sending the same request again, with the issue now carrying both, makes one removal and succeeds.
  - After a landed write `GET /api/items` shows the new score with no poll. A failed re-read after a landed write is still a success.
  - An issue closed as completed is accepted. An id of another repo is refused as `plan-review` refuses it. Two concurrent requests for one issue do not
    interleave their calls.
  - `create` with `points: 5` sends `points:5` in the create call's own labels; `points: 4` is a 400 with no call; without the key the labels are what they are
    today.
  - `wire-types.test.ts` runs as a guard only: no client code calls this route, so its `ROUTES` table gets no row.
  - Add the route to the shared lists: sync off, files project, database outage, foreign origin.
- [ ] **Step 2: Run; expect failures** (404 on the route): `pnpm run test:jest test/tracker/tracker-write.test.ts test/tracker/tracker-sync-refusals.test.ts
  test/server/outage.test.ts test/agents/agents-origin-guard.test.ts test/guards/wire-types.test.ts`
- [ ] **Step 3: Implement.** The section rule is the mapper's own: extract it from `mapIssue`, where it is inline (186–225), export it and call it, never a
  second copy. Everything happens inside the item's `writeChain`. The re-read into the cache runs after any label call that landed, the half-landed case
  included.
- [ ] **Step 4: Run Step 2's command and `pnpm run typecheck`; expect a pass.**
- [ ] **Step 5: Commit** `feat(items): add the points write route`

---

### Task 3: `backlog.mjs points` and `points-refs`

**Files:** Modify `skills/backlog/tools/backlog.mjs` (usages 2285–2351, `writeItemFile` 1499, `review`/`plan-review` verbs 3876–3935, import create payload
~3755). Test `skills/backlog/tools/backlog.test.mjs`, `test/guards/item-reader-twin.test.ts`.

**Interfaces**

- Consumes: `POST /api/items/points` and `ItemCreateRequest.points` from Task 2; `BacklogItem.points` in `GET /api/items`.
- Produces: the two verbs below, and two exported pure functions over `{ id, title, points, executeTokens, created }`:
  `pickPointsRefs(finished): Array<{ points, items }>` and `pickUnscored(finished): items` (the sample below). Also exported from `backlog.mjs`:
  `parsePoints(raw: string | undefined): Points | undefined`, the twin of the server's.

**`points <id> <1|2|3|5|8|13|none>`** prints `<id> points <n>` or `<id> not scored`, exit 0. The tracker id prints as the full URN, as `review` prints it. Wrong
arguments print the usage and exit 1 before any request. A number for a files item that is not a bug or a task, or is rejected, prints
`<id> is not a bug or a task` and exits 1; `none` works on any item. Other exits are the ones `plan-review` has.

**`points-refs`** without a flag writes nothing and exits 0. It prints one line per reference item, ascending by points:
`<points>  <id>  <execute tokens, or —>  <title>`. The last line is `scored finished items: <count of all, not only those printed>`. When that count is under 3
it adds `fewer than 3: score by the fixed descriptions`.

Where both forms read: a tracker project takes this project's rows from `GET /api/items`. A files project reads the item files itself, `execute-tokens:` and
`created:` from their frontmatter, and makes no request, so it works with the stack down.

**`points-refs --unscored`** writes nothing and exits 0. It prints `finished:` and its items cheapest first, then `open:` and its items, one line each in the
same columns with `—` for the points; an empty list prints `none` under its heading. Any other argument prints the usage and exits 1. The finished sample: take
`k = 12 − <scored finished items>`, at least 0; sort the unscored finished items that have execute tokens by tokens, then by id number; when there are `k` or
fewer take all; otherwise take the positions `round(i × (n − 1) ÷ (k − 1))` for `i = 0 … k − 1`, and for `k = 1` the middle one, `floor((n − 1) ÷ 2)`.

- [ ] **Step 1: Write the failing tests for `points` in a files project**
  - An item without the key gains `points: 5` as the last frontmatter line. An item with `points: 3` has that line replaced in place. `none` removes the line,
    and on an unscored item leaves the file's bytes unchanged.
  - A file with two `points:` lines ends with one, holding the new value; `none` removes both.
  - An open idea, an open refactor and a rejected bug refuse `5` with the sentence above, bytes unchanged; `none` clears a stray line from each.
  - Compare whole files as bytes: every other line is identical, `updated:` and an unknown key with odd spacing included, and so is the body.
  - A CRLF file stays CRLF, the points line included. A `points: 9` line inside the body, below the frontmatter, is not touched.
  - A `done/` item works. An unknown id, `4`, `05` and an extra argument each exit 1 with the file unchanged. A file with no closing `---` exits 1, unchanged.
  - The write is a temp file plus rename: a failed rename leaves the original bytes and no `.tmp` file.
- [ ] **Step 2: Write the failing tests for `points` on a tracker.** `points 31 5` posts `{ project, id: '#31', points: 5 }`; `none` posts `points: null`; a
  refusal prints the server's sentence and exits as `plan-review` does; with the API down the exit is 5.
- [ ] **Step 3: Write the failing tests for `points-refs`**
  - `pickPointsRefs`, value 3 with tokens 100, 200, 300 and 1000: the median is 250, so it picks 200 and 300, not 1000.
  - Value 5 with tokens 100, 200 and 300 where 300 is the newest item: it picks 200 and then 300 (tie at distance 100 → newer by `created`, then by the higher
    id number).
  - Value 8 with one item that has tokens and two without: it picks the one with tokens and the newer of the other two. Value 2 with one item: it prints one.
    `executeTokens` of 0 counts as no recorded tokens.
  - Both kinds of project: only `done` bugs and tasks of **this** project count. The fixture also holds a scored open task, a scored rejected bug, a scored done
    idea and a scored done task of another project; none is printed or counted.
  - Counts 0 and 2 print the "fewer than 3" line; count 3 does not. On a tracker project with the API down the exit is 5.
  - `pickUnscored` over 23 unscored items with tokens 100, 200 … 2300 and none scored: 12 items, 100, 300, 500 … 2300. With 10 scored: 100 and 2300. With 11
    scored: 1200. With 12 or 15 scored: none. Over 5 unscored items: all 5. Items without tokens are never picked.
  - `--unscored` open list: groomed open bugs and tasks without points. The fixture also holds an ungroomed one, a scored one, an open idea and one of another
    project; none is printed.
- [ ] **Step 4: Write the failing test for `import`.** An item with `points: 5` is created with `points: 5` in the create payload; one with `points: 4` is
  created without the key, and the import finishes.
- [ ] **Step 5: Extend the twin guard, then run; expect failures.** In `test/guards/item-reader-twin.test.ts` add a second table of frontmatter values and their
  hand-stated answers: `1`, `2`, `3`, `5`, `8`, `13` and `  5  ` → the number; `4`, `0`, `05`, `5.0`, `five`, `-5` and an empty value → none; `8` then `3` → 3.
  Each row is a whole item text, not a bare value: the text goes through that side's own `parseFrontmatter` and then its `parsePoints`, for the server and for
  `backlog.mjs`, because the splitter is what decides line endings and which of two lines counts. Run every row in LF and in CRLF. Then
  `node scripts/test-tmpdir.mjs skills/backlog/tools/backlog.test.mjs` and `pnpm run test:jest test/guards/item-reader-twin.test.ts`.
- [ ] **Step 6: Implement.** "Groomed" on a files project has no reader in `backlog.mjs` yet: copy the rule `tick-lib.mjs` holds, name the original in the
  comment, and add the copy to `item-reader-twin.test.ts`, which already runs the others. The files write edits one line of the raw text and does not go through
  `renderFrontmatter`, which would restamp `updated:` and normalise spacing. Share the temp-and-rename part of `writeItemFile` rather than copying it. The list
  of six is a hand copy, pinned by Step 5's table.
- [ ] **Step 7: Run Step 5's commands; expect a pass.**
- [ ] **Step 8: Commit** `feat(skills): set story points and list reference items from the CLI`

---

### Task 4: The groom scores

**Files:** Create `skills/backlog-groom/references/points.md`. Modify `skills/backlog-groom/SKILL.md` (description; Promote ~287–397; Plan the fix ~398–460),
`skills/backlog-groom/references/pr-mode.md`, `skills/backlog-groom/references/backlog-tick.md`. Test `skills/backlog/tools/backlog.test.mjs` (groom prose
cases), `test/items/parse.test.ts`, `skills/backlog-orchestrate/tools/orchestrate.test.mjs`, `test/guards/skill-descriptions.test.ts`.

**Interfaces — consumes:** Task 3's two verbs, called as `node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" …` in SKILL.md. A reference file never
gets that variable filled in, so `points.md` repeats the sentence `pr-mode.md` has about it.

`points.md` holds the spec's "How the groom scores" (five steps, the fixed description table, the failure rule) and "Starting the scale". SKILL.md keeps short
statements and points to it from Promote, Plan the fix and the trigger "score the backlog".

- [ ] **Step 1: Write the failing prose tests.** Each needle is asserted in the file named.
  - SKILL.md, both verdicts: `points-refs` runs after the plan is drafted and before it is written; `## Points` is written in the same write as the plan, after
    `## Verify`; `points <id> <n>` comes **before** `stop`. Promote says that the score goes to the **new task's** id, never the idea's or refactor's.
  - `points.md`: all six table rows; the four comparison questions; "do not repeat the number"; 13 suggests a split, unattended on the same line, and stays
    executable; a failed `points` is reported and the groom finishes; fewer than three scored finished items, or a failing `points-refs`, means the fixed
    descriptions.
  - `points.md`, *Score only*: it reads `points-refs --unscored` and scores only what that prints; it shows the finished items to the user before writing any
    score, and writes nothing without a person; with an empty finished list it scores the open items by the fixed descriptions; no marker, no `## Points`, no
    body edit, and a files project's changes stay uncommitted with a closing line that says so.
  - `pr-mode.md`: the `points` command runs in the groom's own tree before its one commit. `backlog-tick.md`: a tick scores like any groom, and never runs
    *Score only*.
  - Description: contains `score the backlog`. The guard's budget is 2,600 bytes over all descriptions; shorten this description to fit before raising it.
- [ ] **Step 2: Write the tests that pin Review Focus 4.** They should pass at once; if one fails, that is a real defect. A task whose body ends `## Verify` …
  `## Points` … derives `groomed: true` in `parse.test.ts` and is `ready` in the orchestrator's gate. The same task without `## Points` gives the same verify
  commands and the same plan hash.
- [ ] **Step 3: Run; expect the prose cases to fail:** `node scripts/test-tmpdir.mjs skills/backlog/tools/backlog.test.mjs
  skills/backlog-orchestrate/tools/orchestrate.test.mjs` and `pnpm run test:jest test/items/parse.test.ts test/guards/skill-descriptions.test.ts`
- [ ] **Step 4: Write the prose.** Read the whole of SKILL.md's two verdicts first: "the only lines added to the frontmatter are the mark lines" (~335) must now
  say that `points:` is added by the command, not by hand.
- [ ] **Step 5: Run Step 3's commands and `pnpm run test:jest test/guards/skill-plugin-root.test.ts test/guards/skills-plugin-root.test.ts`; expect a pass.**
- [ ] **Step 6: Commit** `feat(skills): score every groomed plan against finished items`

---

### Task 5: The filter in the Orchestrate sheet

**Mock:** the sketch under "The Orchestrate sheet" in the spec. Read it, that whole section and `.claude/DESIGN.md` §8.7 before drawing anything.

**Files:** Modify `client/src/lib/orchestrate-draft.ts` (69–114, 211, 255–326), `client/src/hooks/useOrchestrateDraft.ts` (52–70, 300–352, 387, 472–486),
`client/src/components/board/OrchestrateSheet.tsx` (188, 194), `client/src/components/board/orchestrate/ItemsStep.tsx`,
`client/src/components/board/orchestrate/OrderStep.tsx`, `client/src/components/board/ItemModal.tsx` (219–220), `client/src/styles.css`. Test
`test/orchestrator/orchestrate-draft.test.ts`, `test/orchestrator/orchestrate-draft-hook.test.tsx`, `test/orchestrator/orchestrate-steps.test.tsx`,
`test/orchestrator/orchestrate-uncommitted.test.tsx`, `test/orchestrator/orchestrator-start-ui.test.tsx`, `test/items/item-modal.test.tsx`,
`test/board/board.test.tsx`.

**Interfaces**

- Consumes: `POINTS`, `Points`, `BacklogItem.points`.
- Produces, in `lib/orchestrate-draft.ts`, all pure:
  - `splitByPoints(queue: QueueRow[], max: Points | null): { visible: QueueRow[]; above: number; unscored: number }`. With `null`: everything visible, both 0.
  - `pointsSummary(ticked: QueueRow[], max: Points | null): string`: the text after "2 of 3 selected", or `''`.
  - `hiddenText(above: number, unscored: number, max: Points | null): string | null`.
  - `selectionRefusal(queueLength: number, visibleLength: number, tickedLength: number, max: Points | null): string | null`.
  - `StartInputs` gains `limited: boolean`; `ids` is sent when `narrowed || order !== null || limited`.
- Produces, on the hook: `maxPoints: Points | null`, `setMaxPoints(max: Points | null)`, `visible: QueueRow[]`, `refusal: string | null`. `emptySelection` is
  `refusal !== null`, so the disabled states of next and start follow it.

**Fixture for every case below**, in queue order: `#1` 3 points, `#2` 5 points, `#3` 2 points, `#4` 8 points, `#5` 13 points, `#6` not scored.

- [ ] **Step 1: Write the failing pure tests**
  - `splitByPoints` at 5: visible `#1 #2 #3`, above 2, unscored 1. At 1: nothing visible, above 5, unscored 1. At 13: `#1`–`#5`, above 0, unscored 1.
  - `hiddenText(2, 1, 5)` → `3 hidden: 2 above 5, 1 not scored`; `(2, 0, 5)` → `2 hidden: 2 above 5`; `(0, 1, 13)` → `1 hidden: 1 not scored`; `(0, 0, 5)` →
    `null`.
  - `pointsSummary`: `#1 #2` at 5 → ` · 8 points`; a single 1-point row → ` · 1 point`; all six with "any" → ` · 31 points · 1 not scored`; only `#6` with "any"
    → ` · 1 not scored`; nothing ticked → `''`. `max` only decides the not-scored part: `#1 #6` at 5 → ` · 3 points`, with "any" → ` · 3 points · 1 not scored`.
  - `selectionRefusal(6, 0, 0, 1)` → `nothing in this queue is scored 1 or below. Raise the limit, or pick any.`; `(6, 3, 0, 5)` → `pick at least one item.`;
    `(6, 6, 0, null)` → the existing `pick at least one item, or select all to drain the queue.`; `(0, 0, 0, null)` → `null`; `(0, 0, 0, 5)` → the first
    sentence with 5 (Review Focus 1); `(6, 3, 2, 5)` → `null`.
  - `buildStartRequest` with `limited` true, nothing narrowed and no order sends `ids`. With `limited` false it sends exactly what it sends today.
- [ ] **Step 2: Write the failing hook tests**
  - Opens on `null`; a new mount after a limit was set opens on `null` again.
  - Limit 5 with nothing touched: the request's `ids` are `#1 #2 #3`. Limit 13 on a queue without `#6`, where every row passes: `ids` are still sent.
  - Untick `#4`, set 5, press select none, set any: ticked are `#5 #6` only. Then limit 5, select all, any: `#1 #2 #3 #5 #6`; `#4` stays unticked.
  - Nothing unticked, limit 5, select none, select all, any: the request sends no `ids`, since it is the whole queue again.
  - An unticked `#2` under limit 5: "select all" is enabled; with `#1 #2 #3` all ticked it is disabled, whatever `#4` is.
  - Limit 5 and the polled queue becomes empty: start is refused and `onStart` cannot send a request. The polled queue adds `#7` with 2 points while limited: it
    is visible and ticked, because the person's set was never narrowed.
  - Order moved under "any", then limit 5: `arranged` keeps the moved order for the visible rows; back to any, `#4 #5 #6` are in it again.
- [ ] **Step 3: Write the failing component tests**
  - The select is labelled `max points` and offers `any, 1, 2, 3, 5, 8, 13`. It is absent on an empty queue with no limit set, and stays when a limit is set and
    the queue empties, so that the person can lift it.
  - Each row shows its number, or `—`, with an accessible name (`3 points`, `1 point`, `not scored`).
  - At 5 with `#3` unticked: `2 of 3 selected · 8 points`, `3 hidden: 2 above 5, 1 not scored`, and three checkboxes.
  - With a limit set, the "only the N selected items will run" sentence shows even when every visible row is ticked.
  - The uncommitted note and `deselect uncommitted (N)` count visible rows only: `#1` and `#4` uncommitted at limit 5 reads 1, and pressing it leaves `#4`
    ticked once the limit is lifted.
  - Order step under a limit: the whole note is `the points limit already pins this run to these items. Reset only restores the queue's own order.`; under "any"
    its text is unchanged.
  - Item modal: `points` beside the token counts for a scored item; no such line for one that is not scored. In `test/board/board.test.tsx`, a card for an item
    with 5 points has no text `5 points` and no element labelled so; this one case passes before the implementation too, and is there to keep the score off the
    card.
- [ ] **Step 4: Run; expect failures:** `pnpm run test:jest test/orchestrator/orchestrate-draft.test.ts test/orchestrator/orchestrate-draft-hook.test.tsx
  test/orchestrator/orchestrate-steps.test.tsx test/orchestrator/orchestrate-uncommitted.test.tsx test/orchestrator/orchestrator-start-ui.test.tsx
  test/items/item-modal.test.tsx test/board/board.test.tsx`
- [ ] **Step 5: Implement.** `resolveSelection` and `uncommittedFates` get the visible rows; `selected` keeps its stored meaning. Under a limit, "select all"
  adds the visible ids to the ticked set and collapses to `null` when the set then covers the whole queue; "select none" removes only the visible ids. Use the
  existing `ui/Select.tsx`; add no colour.
- [ ] **Step 6: Run Step 4's command, `pnpm run typecheck`, and `test/guards/design-guards.test.ts`, `one-home.test.ts`, `chevrons.test.ts`; expect a pass.**
- [ ] **Step 7: Commit** `feat(client): filter the Orchestrate sheet by story points`

---

### Task 6: Snapshot in the run file, table in the retro

**Files:** Modify `shared/types.ts` (`RunQueueItem`, 2581; check the second shape at ~4061), `test/fixtures/orchestrator-run.json`,
`skills/backlog-orchestrate/tools/orchestrate.mjs` (`makeQueueItem` 1460, `parseItemForGate` ~1619, `buildGatedQueue` 1909–2025, tracker map ~2310, call at
3720), `skills/backlog-retro/tools/lib/run-files.mjs` (`readItem` 96), `totals.mjs` (`computeTotals` 139), `text.mjs` (45–75), `skills/backlog-retro/SKILL.md`
§3. Test `orchestrate.test.mjs` (81–93, 921–932), `orchestrate-tracker.test.mjs`, `retro-lib.test.mjs`, `retro.test.mjs`,
`test/orchestrator/orchestrator-shapes.test.ts`, `test/guards/item-reader-twin.test.ts`.

**Interfaces — produces:** `RunQueueItem.points?: Points | null` (optional in the type because older run files lack it; `init` always writes it, `null` for not
scored); retro `totals.byPoints: Array<{ points: number | null, items: number, medianCostUsd: number | null, fixLoopShare: number }>`, the share a fraction from
0 to 1.

- [ ] **Step 1: Write the failing orchestrator tests**
  - Every queue item `init` writes has `points`, and the key set equals the fixture's. Give the fixture's items different values, one of them `null`.
  - Files project: the committed item says `points: 3` and the working file says `points: 8` → the run file says 3. No line, or `points: 4` → `null`.
  - Tracker project: the API row's `points: 5` → 5; no key → `null`. Two items with different scores keep their own.
  - Twin guard: `parseItemForGate(text).points` joins the points table in `test/guards/item-reader-twin.test.ts` as its third reader, over the same item texts,
    with `null` for none.
  - A score never changes a verdict or the order: the queue built with and without scores is the same apart from `points`.
- [ ] **Step 2: Write the failing retro tests.** One sweep, all dispatched unless said otherwise:

  | Item | points | session costs | fixLoops |
  | --- | --- | --- | --- |
  | a | 2 | 1.00 + 0.50 | 0 |
  | b | 2 | 2.50 | 1 |
  | c | 5 | 4.00 | 2 |
  | d | 5 | none recorded | 0 |
  | e | absent (older file) | 7.00 | 1 |
  | f | `null` | 5.00 | 1 |
  | g | 8, never dispatched | none | 0 |
  | h | 2 | 9.00 | 0 |

  Rows: `2` → 3 items, $2.50 (the mean would be $4.33), 33%; `5` → 2 items, $4.00, 50%; not scored → 2 items, $6.00, 100%. No row for 8. Order: ascending, "not
  scored" last. A value whose items have no recorded cost has `null` and prints `—`; an item without a cost counts in the item number and not in the median. An
  empty sweep gives `[]` and prints no table. A run file whose `points` is `'x'`, `4` or `0` reads as not scored. Two items with the same id in different
  projects or runs do not share costs.
- [ ] **Step 3: Run; expect failures:** `node scripts/test-tmpdir.mjs skills/backlog-orchestrate/tools/orchestrate.test.mjs
  skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs skills/backlog-retro/tools/retro.test.mjs skills/backlog-retro/tools/retro-lib.test.mjs` and
  `pnpm run test:jest test/orchestrator/orchestrator-shapes.test.ts test/guards/item-reader-twin.test.ts`
- [ ] **Step 4: Implement.** Points ride through the gated queue item to `makeQueueItem`. An item's cost is the sum of the sessions the existing join gives it
  (`sessionKeys`). SKILL.md §3's "Where the money went" gains one sentence: the table by points, and that a 5 not costing more than a 2 is a finding.
- [ ] **Step 5: Run Step 3's commands and every suite that reads the fixture (`grep -rl orchestrator-run.json test/`); expect a pass.**
- [ ] **Step 6: Commit** `feat(skills): record points per run item and report them in the retro`

---

### Task 7: Docs and rules

**Files:** Modify what this command prints, except the lines that count something else (Popover composers, `scripts/run-as-main.test.mjs`, `SettingsRow.tsx`,
`rationale.md`, ages and minutes, `audits/`): `git grep -nwiE "eleven|eleventh" -- ':!docs/superpowers' ':!CHANGELOG.md' ':!.env*'`

The write routes become **twelve** (`points` is the twelfth, in `items-write.controller.ts`, which so holds eleven of them). The labels become **seventeen**.
Known places for eleven → twelve or seventeen: `CLAUDE.md:94`; `README.md:94`; `docs/overview.md:80`; `docs/subsystems/api.md:94,120,150`;
`docs/subsystems/invariants.md:856–857, 4240, 4677, 4693, 4773–4774, 4793, 5616`; `.claude/rules/items.md:7, 32, 43, 47`; `.claude/rules/skills.md:127`;
`.claude/rules/tracker.md:136`; `skills/backlog/SKILL.md:172`; comments in `server/src/tracker/labels.ts`, `server/src/items/items-write.controller.ts`,
`server/src/items/write-gate.util.ts`, `poller.service.ts:761`, `github.source.ts`, `source.ts`, `shared/types.ts`, `backlog.mjs:453`; test titles in
`tracker-labels.test.ts:32` and `tracker-poll.test.ts:664, 705`. History stays true: `plan-review` is still the eleventh route and the eleventh label.

Places that say **ten**, meaning the controller's own routes or the `GithubSource` writes, become eleven: `.claude/rules/items.md:12`;
`.claude/rules/tracker.md:172`; `docs/overview.md:149`; `docs/subsystems/api.md:57, 177`; `docs/subsystems/invariants.md:4082`;
`server/src/items/items-write.controller.ts:28, 36, 213, 367`; `server/src/items/items.service.ts:308, 369`; `server/src/items/sources/source.ts:126`;
`server/src/items/write-gate.util.ts:7`; `shared/types.ts:3809`; `test/agents/agents-origin-guard.test.ts:102`; `test/server/outage.test.ts:46`;
`test/tracker/tracker-cold-cache.test.ts:328`. `server/src/tracker/poller.service.ts:1545, 1572` say "the ten labels", already one behind: they become
seventeen. The Jira module's ten routes are another count and stay.

**`.env.example` also says "the eleven labels" and is off limits:** the permission rules deny reading `./.env.*`, so no session edits it by any route. Report it
to the user as a one-word change for them to make.

- [ ] **Step 1: Change the counts.** The heading at `invariants.md:4677` changes, so its anchor does too: update every link to it
  (`git grep -n "the-eleven-item-write-routes"`).
- [ ] **Step 2: Add the new facts**, once each: `items.md` (the twelfth route's body, call order, half-landed case), `tracker.md` (two labels, `points:4`),
  `skills.md` (who writes `points:`: `backlog.mjs points`, and `import` through `create`; `updated:` is not restamped), `orchestrator.md` (`init` copies points,
  no gate reads them), `board.md` (a limit always sends ids, and why), `docs/subsystems/api.md` (the route), `docs/subsystems/board.md` (the filter),
  `docs/subsystems/skills.md` (both verbs, *Score only*), `docs/subsystems/invariants.md` (one section: points never gate, and why they are relative),
  `skills/backlog/SKILL.md` (the two verbs), `.claude/DESIGN.md` §8.7 (the filter row).
- [ ] **Step 3: Check.** Run the command above, and, over the whole repo,
  `git grep -nwi ten -- ':!docs/superpowers' ':!CHANGELOG.md' ':!.env*' ':!audits' | grep -iE "rout|write|label"`. Every line left either counts something else
  (Popover composers, the retro's eleven measures, `run-as-main`, ages, Jira routes), names `plan-review` or `review` by its place in history, or counts the
  controller's own eleven. Also `the-eleven-item-write-routes` has no hits. Then `pnpm run test:jest test/guards/claude-rules.test.ts
  test/guards/dialog-count-docs.test.ts test/guards/marker-readers.test.ts test/guards/design-guards.test.ts` passes. `CLAUDE.md` stays under 19 KB (18,686
  bytes before this branch), and its headline stays equal to the rule file's copy.
- [ ] **Step 4: Commit** `docs: describe story points and correct the route and label counts`

---

### Task 8: `/ui-verify`

**Mock:** the sketch under "The Orchestrate sheet" in the spec.

- [ ] **Step 1: Run `/ui-verify`** on the built app with fixture data, in light and dark, at desktop width and 390 px. Never against a registered project's real
  data for a write, and never press Start. Serve on a free port, record the pid and stop only that pid. States to draw:
  - the sketch itself: limit 5 with the counts and the hidden line;
  - "any" with a not-scored row; a limit with nothing visible; rows visible and none ticked; an empty queue;
  - overflow: a 120-character title beside `13`, the action and the `uncommitted` pill; 40 rows, so the totals reach three digits;
  - step 2 under a limit; the item modal of a scored item and of one that is not.
- [ ] **Step 2: Fix every defect found on this branch**, with a test where jsdom can see it, and rerun the suites of the task that owns the view.
- [ ] **Step 3: Commit** `fix(client): correct the points filter against its mock` (skip when nothing changed), and give the report's path to the final
  reviewer.

## After the last task

1. The whole-branch review gets this plan, the spec, the Review Focus list and the `/ui-verify` report.
2. Held for the user's word: `git push -u origin feat/story-points`, then a PR titled `feat: story points on groomed items`, with
   `.github/pull_request_template.md` filled in and `## What's new`.
3. After the merge: `pnpm run plugin:sync` and a rebuilt stack. Until both are done, an installed skill meets an older server, `points` fails, and the groom
   reports it.
4. Only when the user asks: "score the backlog", which writes labels to GitHub.
