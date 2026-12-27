# Fix-loop limit Implementation Plan (Part 1 of resolve-parked)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user choose how many fix loops an orchestrated item gets, from 1 to 6, as a setting with a per-launch override.

**Architecture:** One run-scoped whole number, `fixLoopLimit`, copies the route question mode already takes: browser setting → Orchestrate sheet → request →
prompt flag → `init` flag → `run.json`. The driver reads the limit back from the run file, never from its own head. The skill's prose stops saying "two" and
names the recorded limit.

**Tech Stack:** NestJS (`server/src`), React + Vite (`client/src`), shared TypeScript (`shared/`), a dependency-free Node CLI
(`skills/backlog-orchestrate/tools/orchestrate.mjs`), jest and `node --test`.

**Spec:** [2026-12-27-resolve-parked-design.md](../specs/2026-12-27-resolve-parked-design.md), section "Part 1 — the fix-loop limit". Part 2 has its own plan
and its own pull request, after this one merges.

**Plan convention (overrides the writing-plans template):** steps give behaviour, signatures and exact test cases, never test or implementation code. Where a
test case names a value, that value is the requirement. The implementer writes the code and may disagree with a step, saying why. Any size hint is soft.

## Global Constraints

- `fixLoopLimit` is a whole number from **1 to 6**, default **2**. One shared limit per item: review findings and failing checks spend the same counter.
- The flag is `--fix-loops <n>`, spelled the same in the prompt and in `init`.
- **Absent means 2 at every hop.** The default appends nothing to the prompt, so a default launch composes the byte-identical prompt it composes today.
- **Present and invalid** is a 400 from the server and exit `1` from `init`, with nothing written. Never a clamp, never a drop. (The browser setting is the one
  place that clamps, like every other stored setting.)
- Resume keeps the run file's value: no resume or continue path sends or changes it.
- `fixLoops` stays the count, still written only by `stage --fix-loop`.
- Board-started single-item runs keep their own two rounds. Nothing under `skills/backlog-execute/` changes in this part.
- `skills/**` tools import nothing from `shared/`; each hand copy is pinned by a test reading both sources.
- pnpm only. Comments explain why, at the surrounding density. New prose wraps at 160 columns. Code and lasting docs cite `docs/subsystems/`, never
  `docs/superpowers/`.
- Before editing a file by any route that does not `Read` it, read its rule file: `.claude/rules/orchestrator.md`, `dispatch-watchdog.md`, `board.md`,
  `items.md`, `skills.md`, `tests.md`.
- Never run the whole `pnpm test`. Run the suites each task names, plus every hit of `grep -rl <symbol> test/` for a shared symbol whose callers changed.
- Commit messages end with the trailer `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Decisions the spec leaves open

- **Names.** Field `fixLoopLimit` (request, run file, shared types); setting key `orchestrateDefaultFixLoops`; label "Fix loops per item" in both places.
- **The tool never refuses a loop past the limit.** With someone to ask, `references/check-failures.md` lets a person say "keep fixing", so a count above the
  limit is legal.
- **A remote run shows only its count.** A claim comment carries no limit, and adding one would change a published shape read by older installs. So a remote
  run's limit is unknown, not 2, and its badge stays `×n`.
- **Rollout order, for the pull request body:** merge, `pnpm run plugin:sync` on every machine that runs the orchestrator, and only then raise the setting. A
  skill that predates the flag reads its number as an issue number. The default sends nothing, so nothing breaks before someone raises it.
- **The archive reads an absent or malformed field as 2**, in the server's run reader, so the client never has to guess for a local run.

## Review Focus

1. **Clicking the words "Fix loops per item" in the sheet.** The stepper holds two buttons, and a `<label>` around them would press the first one, "−". Clicking
   the name must change nothing. → Task 4
2. **A count above the limit** (a person said "keep fixing"). The badge must not read "3 of 2". → Task 5
3. **A stored setting that is off the scale** (a hand-edited `99`, or `'abc'`). The stepper must show a figure from 1 to 6 and the launch must send that figure,
   never something the server answers with a 400. → Task 4
4. **A run started before this change, resumed after it.** Its file has no field; the driver must read 2. → Task 2
5. **`--fix-loops` with a value `Number()` accepts but nobody means** (`''`, `' 3 '`, `3.0`, `1e0`, `0x2`). `init` refuses all of them. → Task 2

---

### Task 1: Shared vocabulary and the server's gate

**Files:**
- Modify: `shared/types.ts` (beside `QUESTION_MODES`; `StartOrchestrateRequest`; `OrchestratorRun`, beside `questionMode`)
- Modify: `shared/agent.ts` (beside `isQuestionMode`)
- Modify: `server/src/agents/orchestrate-args.service.ts` (beside `resolveQuestionMode`)
- Modify: `server/src/agents/agents.service.ts` (`AgentOrchestrateRequest`, `OrchestrateWidenedKey`, the prompt composition in `orchestrate`)
- Modify: `server/src/agents/agents.controller.ts` (the orchestrate handler, beside `questionMode: body?.questionMode`)
- Modify: `server/src/orchestrator/orchestrator.service.ts` (`sanitizeMergeFields`)
- Create: `test/orchestrator/fix-loop-limit.test.ts`
- Test: `test/agents/agents-shared.test.ts`, `test/agents/agents-orchestrate-remote.test.ts`, `test/orchestrator/orchestrator-archive.test.ts` (its `makeRun`
  and `COMPLETE_RUN` gain the field)

**Interfaces:**
- Produces, in `shared/types.ts`: `FIX_LOOP_LIMIT_MIN = 1`, `FIX_LOOP_LIMIT_MAX = 6`, `FIX_LOOP_LIMIT_DEFAULT = 2` (each its own `export const` on one line,
  which Task 2's twin test reads); `StartOrchestrateRequest.fixLoopLimit?: number`; `OrchestratorRun.fixLoopLimit?: number`, whose comment says absent means a
  remote run.
- Produces, in `shared/agent.ts`: `isFixLoopLimit(value: unknown): value is number`.
- Produces, in `OrchestrateArgsService`: `resolveFixLoopLimit(value: unknown): number`.

- [ ] **Step 1: Write the failing tests**

`isFixLoopLimit` in `agents-shared.test.ts`: true for `1`, `2`, `6`; false for `0`, `7`, `-1`, `2.5`, `NaN`, `Infinity`, `'2'`, `''`, `null`, `undefined`,
`[2]`.

`fix-loop-limit.test.ts`, a sibling of `question-mode.test.ts` with its own stubs, as that file's header explains. Prompts are asserted as whole strings:

| Request body beyond `project` | Spawned prompt |
| --- | --- |
| nothing | `/backlog-orchestrate` |
| `fixLoopLimit: 2` | `/backlog-orchestrate` |
| `fixLoopLimit: 4` | `/backlog-orchestrate --fix-loops 4` |
| `fixLoopLimit: 1` | `/backlog-orchestrate --fix-loops 1` |
| `ids: ['bug-1'], mergeMode: 'branch', questionMode: 'decide', fixLoopLimit: 6` | `/backlog-orchestrate bug-1 --merge-mode branch --question-mode decide --fix-loops 6` |
| the row above plus a `base` that exists in the fixture repo and a valid `review` | the flag sits after `--question-mode decide` and before `--base` |

Refusals: `0`, `7`, `2.5`, `'4'`, `''`, `null`, `true`, `[4]` each answer 400 with
`{ error: 'fixLoopLimit must be a whole number from 1 to 6 — <value as JSON> is not one' }` and send no `/api/spawn`. A live run plus `fixLoopLimit: 9` answers
the coded 409 (`RUN_IN_PROGRESS_CODE`), not the 400.

`agents-orchestrate-remote.test.ts`, beside "mergeMode absent": a launch on another machine with `fixLoopLimit: 4` spawns
`/backlog-orchestrate --merge-mode pr --fix-loops 4` there, and without the field `/backlog-orchestrate --merge-mode pr`.

`orchestrator-archive.test.ts`: a stored `4` is served as `4`; an absent field, `0`, `7`, `'4'` and `null` are each served as `2`.

- [ ] **Step 2: Run them to see them fail**

Run:
`pnpm exec jest test/orchestrator/fix-loop-limit.test.ts test/agents/agents-shared.test.ts test/agents/agents-orchestrate-remote.test.ts test/orchestrator/orchestrator-archive.test.ts`
Expected: FAIL, on the missing guard and on prompts without the flag.

- [ ] **Step 3: Implement**

`resolveFixLoopLimit`: `undefined` → 2; `isFixLoopLimit` → the value; anything else throws the 400 above. Echo the value through the same
truncate-then-`JSON.stringify` convention as `resolveQuestionMode`. Unlike that neighbour, `''` is refused: no request ever sent an empty string for a number.
Call it beside `resolveQuestionMode`, after the run lock. `AgentOrchestrateRequest.fixLoopLimit` is `unknown`, and `OrchestrateWidenedKey` gains the key; also
correct the counts in the comments beside both, and the numbered composition comment above `ORCHESTRATE_PROMPT` (the flag becomes item 4, `--base` 5, the review
flags 6; "up to four flag groups" becomes five). The paragraphs below that list name its members by number and count ("All five", "A base (4)", "two of four",
"The review flags (5) sit with 2 and 3, not with 4", "all five members above"): every one follows the renumbering, and the block says which kind of safe the new
member is, a number the server checked against 1 to 6 and printed itself. The controller passes the field through unjudged. In `sanitizeMergeFields`, anything
failing `isFixLoopLimit` becomes 2.

- [ ] **Step 4: Run the tests and the type check**

Run:
`pnpm exec jest test/orchestrator test/agents/agents-shared.test.ts test/agents/agents-orchestrate-remote.test.ts $(grep -rl "orchestrator-run.json" test --include='*.ts' --include='*.tsx')`
and `pnpm run typecheck` Expected: PASS. Where an existing suite compares a whole served run to a fixture without the field, extend its expectation with
`fixLoopLimit: 2`.

- [ ] **Step 5: Commit** — `feat(orchestrate): accept a fix-loop limit on a board launch`

### Task 2: The runner records the limit and reads it back

**Files:**
- Modify: `skills/backlog-orchestrate/tools/orchestrate.mjs` (constants beside `QUESTION_MODES`; `INIT_USAGE`; `cmdInit`'s defaults, argv loop, pre-write checks
  and `newRun`; `cmdStage`'s final `out(...)`; the comments that say "two" in `applyQueueItemFields` and
  `cmdStage`, and "the second loop" near line 6967)
- Modify: `test/fixtures/orchestrator-run.json` (`"fixLoopLimit": 2`, after `questionMode`)
- Test: `skills/backlog-orchestrate/tools/orchestrate.test.mjs`

**Interfaces:**
- Consumes: the three constants of Task 1, by hand copy.
- Produces: `init --fix-loops <n>`; `run.json`'s top-level `fixLoopLimit`; `stage <id> fixing --fix-loop` prints
  `{"id":…,"stage":"fixing","fixLoops":<n>,"fixLoopLimit":<limit>}`. Task 3's prose relies on that line.

- [ ] **Step 1: Write the failing tests**

- `init` with no flag writes `fixLoopLimit: 2`, and the key set still equals the fixture's.
- `init --fix-loops 4` writes `4`; `1` and `6` are accepted too.
- `init --fix-loops <bad>` for `0`, `7`, `2.5`, `two`, `''`, `' 3 '`, `3.0`, `1e0`, `0x2`, `+3`, `-1`: exit `1`, stderr
  `--fix-loops must be a whole number from 1 to 6 (got <value>)`, and nothing at all written under `BM_ORCH_HOME`.
- `init --fix-loops` as the last argument: exit `1`, the same sentence with `(got no value)`, nothing written.
- With an existing `run.json`, `init --fix-loops 9` leaves that file byte-identical and archives nothing.
- `init --merge-mode branch --question-mode decide --fix-loops 5` sets all three.
- `stage task-4 fixing --fix-loop` prints `fixLoopLimit: 2` on a default run, `4` on a run started with 4, and `2` on a run file with the field deleted. The
  deleted field is not written back.
- A third `--fix-loop` on a limit-2 run succeeds and prints `fixLoops: 3`.
- `stage` without `--fix-loop` keeps its two-key line.
- Twin test beside the `QUESTION_MODES` one: the tool's three constants equal those in `shared/types.ts`, and equal 1, 6 and 2.

- [ ] **Step 2: Run to see them fail**

Run: `node scripts/test-tmpdir.mjs skills/backlog-orchestrate/tools/orchestrate.test.mjs`
Expected: FAIL on the new cases only.

- [ ] **Step 3: Implement**

Accept only text matching a single digit 1–6; do not go through `Number()`. The check sits in the pre-write block beside `--question-mode`'s, for the reason its
comment gives: `init` archives the old run before writing. The value written is a number. One field, no "effective" twin: nothing moves it mid-run. Rewrite
those three comments so they name the recorded limit, and say why the tool does not refuse a loop past it.

- [ ] **Step 4: Run the runner's suites and every reader of the fixture**

Run: `node --test skills/backlog-orchestrate/tools/orchestrate*.test.mjs skills/backlog-retro/tools/*.test.mjs` in one call, and in parallel
`pnpm exec jest $(grep -rl "orchestrator-run.json" test --include='*.ts' --include='*.tsx')` Expected: PASS. A claim's published `run` block stays at its seven
keys (`orchestrate-claim.test.mjs` pins them); if that test fails, the limit leaked into `claimRunOf`: remove it there.

- [ ] **Step 5: Commit** — `feat(orchestrate): record the fix-loop limit in the run file`

### Task 3: The skill names the recorded limit

**Files:**
- Modify: `skills/backlog-orchestrate/SKILL.md` (trigger line and its explanation near lines 29–36; `init` flags near 282; §7 near 873–874 and 935–950; §8 near
  1027)
- Modify: `skills/backlog-orchestrate/references/check-failures.md` (lines 1–6, 53–66, 72, 81–96). `references/merge-failures.md` already says "the shared
  ceiling": leave it
- Modify: `agents/backlog-reviewer.md` (line 342), `skills/backlog-review/references/procedure.md` (line 124)
- Modify: `docs/subsystems/invariants.md` (new section after "Question mode is run-scoped…"; the trigger grammar near 1912; the prompt-safety list near
  1896–1946), `.claude/rules/orchestrator.md` (one entry after the question-mode one, with its `Why:` link), `.claude/rules/dispatch-watchdog.md` (the "prompts
  are composed server-side" entry: `--fix-loops <n>` joins the listed order, between ` --question-mode decide` and ` --base <ref>`)
- Test: `skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs` (the `RULES` needle at 1214, the trigger at 1158, the two templates at 1203–1204)

**Interfaces:**
- Consumes: Task 2's flag, field and echoed line.

- [ ] **Step 1: Change the prose guards first**

In `orchestrate-prompts.test.mjs`:

- The `check-failures.md` trigger becomes: review says `fix` with `fixLoops` already at the run's `fixLoopLimit`.
- The two needles become `<limit> fix loops, still:` and `<limit> fix loops, verification still red`.
- The body needle `At most two fix loops per item` becomes `At most <limit> fix loops per item`.
- New: `SKILL.md`, `check-failures.md`, `merge-failures.md`, `agents/backlog-reviewer.md` and `backlog-review/references/procedure.md` together match none of
  `/two(?:-| )(?:fix )?loops?\b/i`, `/both (?:its )?loops/i`, `/\b2 fix loops/i`, `/fixLoops`? (?:is )?already (?:at )?`?2/i`, `/second loop on/i`,
  `/two (?:review|verify) loops/i`, `/one of two chances/i`, `/parks a correct item after two/i`, on whitespace-flattened text.
- New: `SKILL.md`, on whitespace-flattened text, contains these two sentences word for word: ``a run file without `fixLoopLimit` reads as `2` `` and
  ``When the trigger carries `--fix-loops <n>`, add `--fix-loops <n>` to `init` ``.

- [ ] **Step 2: Run to see them fail**

Run: `node --test skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs` — Expected: FAIL on exactly those cases.

- [ ] **Step 3: Rewrite the prose**

What the text must say:

- Trigger: `[--fix-loops <n>]` after `[--question-mode decide]`, explained in one line: how many fix loops an item gets before it is handed to a human, 1 to 6,
  2 when absent.
- `init`: when the trigger carries `--fix-loops <n>`, add that flag and change nothing else. Its own sentence, for the reason given beside question mode's.
- §7: `<limit>` is the run file's `fixLoopLimit`. It is read from the line `stage --fix-loop` echoes, or from `status --json` before the first loop; a run file
  without it reads as `2`. Never remembered from the trigger, because a resumed driver never saw one. The example line gains the field.
- §7, a refusal inside a fix loop: "rather than spending another loop on a session that could not work", instead of "the second loop".
- §8 and `check-failures.md`: the shared limit, in place of every literal two. The two `attention --detail` templates start with `<limit> fix loops`.
- The reviewer's agent file and the review procedure do not know the run's limit and are not told it: they say "a limited number of fix loops" and "after its
  last one".
- Kept as they are: "keep fixing" as a person's choice past the limit; "Never merge red"; the limit being shared; a usage-limit continuation costing no loop.
- `invariants.md`, new section "The fix-loop limit is run-scoped, and read from the run file": the route; absent means 2; invalid is a 400 or exit `1`; one
  shared counter; the tool does not refuse a loop past the limit, and why; a claim carries no limit, so a remote run's is unknown; single-item runs keep their
  own two.
- The rule entry holds the mechanism and the `Why:` link only.
- `dispatch-watchdog.md`: the flag is not a compile-time literal. It is a number the server checked against 1 to 6 and printed itself, so no caller character
  reaches the prompt. That makes three caller-derived values, not two.

- [ ] **Step 4: Run the prose and docs guards**

Run: `node --test skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs skills/backlog-review/tools/review.test.mjs` and
`pnpm exec jest test/guards/skill-descriptions.test.ts test/guards/skill-plugin-root.test.ts $(grep -rl "claude/rules\|invariants.md" test --include='*.ts' --include='*.tsx')`
Expected: PASS.

- [ ] **Step 5: Commit** — `feat(orchestrate): hand an item over at the run's own fix-loop limit`

### Task 4: The setting and the sheet's stepper

**Mock:** [fix-loop-setting.png](../specs/2026-12-27-resolve-parked-mockups/fix-loop-setting.png) — open it before writing the row. The sheet's stepper has no
mock and follows the sheet's own fields.

**Files:**
- Modify: `client/src/lib/settings.ts` (`Settings`, `DEFAULT_SETTINGS`, `LIMITS`, `clampSettings`)
- Modify: `client/src/components/settings/OrchestratorGroup.tsx`
- Modify: `client/src/hooks/useOrchestrateDraft.ts`, `client/src/lib/orchestrate-draft.ts` (`StartInputs`, `buildStartRequest`),
  `client/src/components/board/orchestrate/ModesStep.tsx`
- Modify: `docs/subsystems/board.md` (the "Modes" paragraph: seven pickers, five of them seeded from Settings); the two comments in `OrchestratorGroup.tsx` that
  say "the two run-scoped defaults" (three now)
- Test: `test/settings/settings.test.ts`, `test/runs/runs-settings.test.tsx`, `test/orchestrator/orchestrate-draft.test.ts`, `orchestrate-steps.test.tsx`,
  `orchestrator-start-ui.test.tsx`, `orchestrate-uncommitted.test.tsx`

**Interfaces:**
- Consumes: Task 1's constants and `StartOrchestrateRequest.fixLoopLimit`; `NumberField` in its **ladder** form (`ladder={[1, 2, 3, 4, 5, 6]}`), which draws the
  figure as text between the two buttons, as the mock does, and takes no typing.
- Produces: `Settings.orchestrateDefaultFixLoops: number`; on the draft, `fixLoopLimit: number` and `setFixLoopLimit(n: number): void`;
  `StartInputs.fixLoopLimit: number`.

- [ ] **Step 1: Write the failing tests**

- `clampSettings`: absent → `2`; `4` → `4`; `0` → `1`; `99` → `6`; `'abc'` and `null` → `2`.
- Runs › Settings, Orchestrator card: the row names are exactly `['Default merge mode', 'Default question mode', 'Fix loops per item']`. Pressing "Increase Fix
  loops per item" from 2 stores `3` under `orchestrateDefaultFixLoops`. At 6 the increase button is disabled, at 1 the decrease button is.
- `buildStartRequest` always carries `fixLoopLimit`, the default included: extend the exact-body case with `fixLoopLimit: 2`, and add one with `5`.
- Modes step: the stepper shows the draft's `4`; "Increase" calls `setFixLoopLimit(5)`. **Clicking the text "Fix loops per item" calls nothing.**
- Through the whole sheet: a stored setting of `4` seeds the stepper and an untouched launch posts `fixLoopLimit: 4`. Stepping to `5` in the sheet posts `5` and
  leaves the stored setting at `4`. A stored `99` shows and posts `6`; a stored `'abc'` shows and posts `2`.
- The exact bodies in `orchestrator-start-ui.test.tsx` and the two in `orchestrate-uncommitted.test.tsx` gain `fixLoopLimit: 2`.

- [ ] **Step 2: Run to see them fail**

Run:
`pnpm exec jest test/settings/settings.test.ts test/runs/runs-settings.test.tsx test/orchestrator/orchestrate-draft.test.ts test/orchestrator/orchestrate-steps.test.tsx test/orchestrator/orchestrator-start-ui.test.tsx test/orchestrator/orchestrate-uncommitted.test.tsx`
Expected: FAIL on the new cases and the extended bodies.

- [ ] **Step 3: Implement**

- Setting: the row is the card's third, a `SettingsRow` with the ladder stepper. Name `Fix loops per item`; hint exactly
  `review and test failures share it · 1 to 6 · overridable per launch`. Its `more` text says that an item still failing after its last loop is parked for you,
  and that a single-item run started from the board keeps its own two rounds.
- Sheet: after Question mode, before Base branch, seeded from the setting and not remembered between launches. The field's wrapper is a
  `<div className="sheet-field">`, not a `<label>`, with a comment naming the reason in Review Focus 1. Both places build the ladder from one constant exported
  by `client/src/lib/settings.ts` beside `LIMITS`, derived from the shared min and max.
- The request field is unconditional, for `questionMode`'s reason: the value is written into the run file, and "told 2" differs from "nobody said".

- [ ] **Step 4: Run Step 2's command, `pnpm run typecheck`, and every hit of
  `grep -rl "OrchestrateSheet\|useOrchestrateDraft\|OrchestratorGroup\|ModesStep\|buildStartRequest\|NumberField" test/`** — Expected: PASS.

- [ ] **Step 5: Commit** — `feat(board): set the fix loops an orchestrated item gets`

### Task 5: Run detail reads "2 of 4"

**Files:**
- Modify: `client/src/components/runs/StageTrack.tsx` (props; the `run-track-loops` badge), `client/src/components/runs/RunDetail.tsx` (the `<StageTrack …>`
  call)
- Modify: `client/src/styles.css` (`.run-track-loops`, only if the longer text needs it); `.claude/DESIGN.md` (the two places that show the fix-loop badge),
  `docs/subsystems/api.md` (near 544: `fixLoopLimit` joins the fields `sanitizeMergeFields` gives a default)
- Test: `test/runs/stage-track.test.tsx`, `test/runs/run-detail.test.tsx`

**Interfaces:**
- Consumes: `OrchestratorRun.fixLoopLimit?: number` (Task 1; always present on a local run, absent on a remote one).
- Produces: `StageTrack` prop `fixLoopLimit: number | undefined`, required so that no caller forgets it.

- [ ] **Step 1: Write the failing tests**

| `fixLoops` | `fixLoopLimit` | Badge text | `title` and `aria-label` |
| --- | --- | --- | --- |
| 2 | 4 | `2 of 4` | `2 of 4 fix loops` |
| 1 | 2 | `1 of 2` | `1 of 2 fix loops` |
| 1 | 1 | `1 of 1` | `1 of 1 fix loop` |
| 3 | 2 | `×3` | `3 fix loops, limit 2` |
| 2 | undefined | `×2` | `2 fix loops` |
| 1 | undefined | `×1` | `1 fix loop` |
| 0 | 4 | no badge | — |

In `run-detail.test.tsx`: an archived run with limit 4 and an item at 2 shows `2 of 4` in that item's track; the header chip still shows the run's total,
unchanged.

- [ ] **Step 2: Run to see them fail**

Run: `pnpm exec jest test/runs/stage-track.test.tsx test/runs/run-detail.test.tsx` — Expected: FAIL on the new rows.

- [ ] **Step 3: Implement**

The plural follows the limit when it is shown, else the count. The badge sits absolutely beside the `fixing` dot, and `2 of 4` is about three times as wide as
`×2`: it must stay on one line and must not cover the next node's dot, at desktop width and at 390 px. If it does not fit, move the badge, never shorten the
text. Every existing `<StageTrack …>` in `stage-track.test.tsx` (24 of them) gains `fixLoopLimit={undefined}` and keeps its expected text: the prop is required,
and the type check covers `test/`.

- [ ] **Step 4: Run Step 2's command, `pnpm run typecheck`, and the style guards `test/runs/run-track-style.test.ts test/runs/run-stepper-style.test.ts`** —
  Expected: PASS.

- [ ] **Step 5: Commit** — `feat(runs): show an item's fix loops against the run's limit`

### Task 6: Look at it — `/ui-verify`

- [ ] **Step 1:** Start the app from this worktree on spare ports with throwaway `BM_ORCH_HOME` and registry fixtures, never the user's running stack on
  4322/5177. Record the pid and kill only that. The run fixture needs a limit-4 run with items at 0, 2 and 5 loops, and a run file without the field.
- [ ] **Step 2:** Invoke `/ui-verify` against [fix-loop-setting.png](../specs/2026-12-27-resolve-parked-mockups/fix-loop-setting.png) for the settings row, and
  against the sheet's own neighbouring fields for the stepper, which has no mock. Views: Runs › Settings, the sheet's Modes step, a run detail. Widths: desktop
  and 390 px. Light theme.
- [ ] **Step 3:** Fix every defect it reports on this branch, re-run the suites those fixes touch, and commit them as `fix(board): …`.
- [ ] **Step 4:** Report which views were seen and at which widths, and anything that could not be shown.
