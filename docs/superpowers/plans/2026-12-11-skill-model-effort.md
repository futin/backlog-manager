# Per-skill model/effort, default skill removed — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Override of the writing-plans template:** this plan specifies behaviour, signatures, exact values and test *cases* — never literal code. Write the bodies
> yourself; disagree with the plan where the code shows it is wrong, and say so in the task report. Size targets anywhere here are soft.

**Goal:** Every Jira skill and the three built-ins carry an optional model/effort pair that the Jira launch sheet preselects; the default-skill feature goes.

**Architecture:** `JiraSkill` gains optional `model`/`effort`, stored on the skill's own Mongo row; the built-ins' pairs live in a new `jiraBuiltinModels`
collection shaped like `jiraRepoDefaults`, written by a new `POST /api/jira/builtin-models` and shipped on the Jira status payload as `builtinModels`. The
client derives the sheet's model/effort from `pick ?? action pair ?? Settings`. The default action setting, chips, badge, select and split-Run half go.

**Tech Stack:** NestJS + Mongoose (server), React + Vite (client), jest (`pnpm run test:jest <path>`), TypeScript (`pnpm run typecheck`).

**Spec:** `docs/superpowers/specs/2026-12-11-skill-model-effort-design.md` (read it whole first). Mock: `docs/superpowers/specs/mocks/2026-12-11-skill-model-effort-B.jpg`.

**Worktree:** `/Users/andrejajevtic/Documents/custom-projects/backlog-manager-wt/skill-model-effort`, branch `feat/skill-model-effort`. Never touch the main checkout.

## Global Constraints

- Model values: `MODELS` (`shared/agent.ts:218` — `opus`, `sonnet`, `haiku`, `fable`); effort values: `EFFORTS` (`shared/agent.ts:230` — `low`, `medium`, `high`,
  `xhigh`, `max`). Stored and shown as the bare alias. Absent = "Settings default".
- Built-in keys with a pair: exactly `execute`, `context`, `review` (a subset of `JIRA_BUILTINS`, `shared/types.ts:1135`). `reply` gets none.
- A stored value outside the lists reads as ABSENT — the skill (or built-in entry) is kept; only that field falls back.
- Clearing a field on update is `$unset`, never `$set: undefined`.
- Every new route is under `/api/jira/`, is a config write guarded like `POST /api/jira/skills` (same guard, `migration.assertReady('jira')`, `asUnavailable`).
- Read `.claude/rules/jira.md`, `.claude/rules/board.md`, `.claude/rules/items.md`, `.claude/rules/tests.md`, `.claude/rules/database.md` before editing files
  under their `paths:` (CLAUDE.md § Rule files). Comments explain why, at the existing density. Text wraps at 160 columns.
- Before pushing (not part of this plan — push is held), `grep -l <symbol> test/` for every symbol the diff adds a caller of.
- Copy, exact: editor hint `preselected on Run · still changeable there`; select first option label `Settings default`; sub-line pair ` · opus · high`,
  ` · Settings default`, ` · opus · default`, ` · default · high` (no leading ` · ` when the skill has no command); Agent band sub-line `last run <age>`; Run
  button accessible name `Run <KEY>`.

## Review Focus

1. A skill stored with `model: 'gpt-4'` (or a future-removed alias) must still list, edit and run — with Settings' model in the sheet.
2. In the sheet: open on a Sonnet skill, switch tile to `End to end` with no pick → model follows `execute`'s pair; pick `haiku`, switch back → stays `haiku`.
3. Picking the select's `default` option on a skill that stores `opus` keeps `default` (sends no `--model`), never snaps back to `opus`.
4. Jira status read failing or `builtinModels` absent (old server) → sheet opens with Settings' values, no crash.
5. A localStorage blob still holding `jiraDefaultAction` loads without error and the key is dropped on the next save.

---

### Task 1: Skill rows carry model/effort (shared + server)

**Files:**
- Modify: `shared/types.ts` (`JiraSkill` ~1058, `JiraSkillWrite` ~1081)
- Modify: `server/src/jira/config.util.ts` (`readSkill` ~203, `parseSkillWrite` ~304)
- Modify: `server/src/jira/jira-config.repository.ts` (`writeSkill` ~234, `importFile` path that writes skills)
- Modify: `server/src/jira/jira-config.schemas.ts` (skill schema, if it is strict about fields)
- Test: `test/jira/jira-config.test.ts`, `test/jira/jira-config-repository-writes.test.ts`, `test/jira/jira-write-routes.test.ts`

**Interfaces:**
- Produces: `JiraSkill { id; name; prompt; group; model?: string; effort?: string }`; `JiraSkillWrite` gains the same two optional fields. A helper
  `readModelEffort(value: unknown): { model?: string; effort?: string }` in `config.util.ts` (exported — Task 2 reuses it) that keeps a field only when it is in
  `MODELS` / `EFFORTS`.

- [ ] **Step 1: Failing tests.**
  - `parseSkillWrite`: `{name:'a',prompt:'/x',model:'sonnet',effort:'low'}` → ok, value carries both; `model:'gpt-4'` → `{ ok:false, error:'model must be one of opus, sonnet, haiku, fable' }`;
    `effort:'huge'` → `error:'effort must be one of low, medium, high, xhigh, max'`; `model:null` / absent → ok, no `model` key; `model:''` → ok, no key
    (the client's `Settings default` value).
  - `readSkill`: a row with `model:'sonnet', effort:'max'` → both kept; `model:'gpt-4', effort:'max'` → skill returned, no `model`, `effort:'max'`, and no
    drop warning; `model: 7` → same, kept without model.
  - Repository `writeSkill`: create with `model:'opus'` then read → has `opus`; update the same id with no model/effort → read has neither (stored doc has no
    `model` field — assert on the raw doc, proving `$unset`); update with `effort:'high'` only → `effort` set, `model` absent.
  - Route `POST /api/jira/skills` with `model:'gpt-4'` → 400 with the message above.
- [ ] **Step 2: Run** `pnpm run test:jest test/jira/jira-config.test.ts test/jira/jira-config-repository-writes.test.ts test/jira/jira-write-routes.test.ts` → the new cases FAIL.
- [ ] **Step 3: Implement.** Validation in `parseSkillWrite`; `readSkill` spreads `readModelEffort(value)` and never drops for these two; `writeSkill` create
  includes present fields, update `$set`s present ones and `$unset`s absent ones in the same `updateOne`; the returned skill includes them. The file importer
  (`importFile`) carries them through when present.
- [ ] **Step 4: Run** the same command → PASS. `pnpm run typecheck` → clean.
- [ ] **Step 5: Commit** `feat(jira): skills carry an optional model and effort`.

### Task 2: Built-in pairs — store, route, status payload

**Files:**
- Modify: `server/src/jira/jira-config.schemas.ts` (new `JIRA_BUILTIN_MODELS_MODEL = 'JiraBuiltinModels'`, collection `jiraBuiltinModels`, doc `{ builtin: string (unique), value: {model?, effort?} }`, shaped like `jiraRepoDefaults` ~43-51)
- Modify: `server/src/jira/jira.module.ts` (register the model)
- Modify: `server/src/jira/config.util.ts` (`JiraConfig.builtinModels`, `readBuiltinModels`, `parseBuiltinModelsWrite`)
- Modify: `server/src/jira/jira-config.repository.ts` (inject, `read()` loads it, `writeBuiltinModels`, `models()` at ~104 includes it)
- Modify: `server/src/jira/jira-write.controller.ts` (new `@Post('builtin-models')`; update the header comment's route list/count)
- Modify: `server/src/jira/poller.service.ts` (every `JiraConfig` literal at ~626, 635, 1249, 1379 gets `builtinModels: {}`; the payload at ~665 ships it)
- Modify: `shared/types.ts` (`JiraBuiltinModelKey = 'execute' | 'context' | 'review'`, `JiraModelEffort = { model?: string; effort?: string }`, status payload
  `builtinModels?: Partial<Record<JiraBuiltinModelKey, JiraModelEffort>>` beside `skills` ~1457 — OPTIONAL on the payload, so the ~31 status fixtures need no
  edit and an old server reads as "all unset"; REQUIRED on the server's `JiraConfig`)
- Modify: every exact-equality config/payload literal — `test/helpers/jira-config.ts:28` (return `builtinModels: {}`), `test/jira/jira-config-repository.test.ts:72`,
  `test/jira/jira-config.test.ts:21,50`, `test/jira/jira-write-routes.test.ts:51`, `test/jira/jira-poller.test.ts:177-193` (the unconfigured status payload,
  `poller.service.ts:614-628`, also ships `builtinModels: {}`); confirm with `grep -rn "repoDefaults: {}, skills" test`
- Modify: `test/server/outage.test.ts` (~39-41 route inventory and the tier-2 503 table ~262-265: add `builtin-models`)
- Test: `test/jira/jira-config-repository-writes.test.ts`, `test/jira/jira-config.test.ts`, `test/jira/jira-write-routes.test.ts`, `test/server/outage.test.ts`

**Interfaces:**
- Consumes: `readModelEffort` (Task 1).
- Produces: `POST /api/jira/builtin-models` body `{ builtin: 'execute'|'context'|'review', model: string|null, effort: string|null }` → answers
  `{ builtin, model?, effort? }` as stored; both `null` deletes the entry. Status payload `builtinModels` (absent key = both unset). No client helper: Task 4
  posts through the Skills card's own `write()` (`JiraSkillsGroup.tsx:173`), as the skill routes do.

- [ ] **Step 1: Failing tests.**
  - parse: `{builtin:'execute',model:'opus',effort:null}` ok; `builtin:'reply'` → 400 `builtin must be execute, context or review`; `model:'gpt-4'` → 400
    (Task 1's message).
  - repository: write `execute` `{opus, high}` and `review` `{sonnet, null}` → `read().builtinModels` is `{ execute:{model:'opus',effort:'high'}, review:{model:'sonnet'} }`;
    write `execute` both null → `execute` key gone and the doc deleted; a raw doc `{builtin:'execute', value:{model:'gpt-4', effort:'low'}}` reads as
    `{ effort:'low' }`; a raw doc for `builtin:'reply'` is ignored.
  - route: POST then GET status → `builtinModels.execute` present; a second POST for another key leaves the first intact (two docs).
  - status payload configured with nothing stored, and unconfigured → `builtinModels: {}` in both.
  - guard/fail-closed, as the `/skills` route tests do: POST without an allowed Origin → 403; store unconfigured/unready → 503; outage inventory lists it.
- [ ] **Step 2: Run** the suites → FAIL.
- [ ] **Step 3: Implement** following `writeRepoDefaults` (upsert on key, `deleteOne` when empty). Register in the importer's `models()` so a reset/import treats it
  like the others; the importer itself does not need to import pairs from the legacy file (none exist there).
- [ ] **Step 4: Run** → PASS; `pnpm run typecheck` clean.
- [ ] **Step 5: Commit** `feat(jira): store a model and effort per built-in run action`.

### Task 3: Launch sheet derives model/effort

**Files:**
- Create: `client/src/lib/jira-model-effort.ts`
- Modify: `client/src/components/jira/JiraLaunchSheet.tsx` (state at ~162-163, the tile switch ~336-339, the selects ~597-602, the long comment at ~78)
- Test: `test/jira/jira-model-effort.test.ts` (new, jest), `test/jira/jira-launch.test.tsx`

**Interfaces:**
- Consumes: `JiraSkill.model/effort` (Task 1), status `builtinModels` (Task 2), `JiraAction` (existing: `'execute' | 'context' | 'review' | {skill}`), `Settings`.
- Produces: `actionModelEffort(action: JiraAction, skills: JiraSkill[], builtinModels: JiraStatusPayload['builtinModels'] | undefined): JiraModelEffort` and
  `deriveModelEffort(pick: { model: string | null; effort: string | null }, actionPair: JiraModelEffort, settings: Pick<Settings,'dispatchDefaultModel'|'dispatchDefaultEffort'>): { model: string; effort: string }`.

- [ ] **Fixture rule for this task:** at least two skills with different pairs (`s_1` sonnet/low, `s_2` opus/max) and two built-in keys with different pairs
  (`execute` opus/—, `review` haiku/medium); Settings stored as `dispatchDefaultModel:'fable'`, `dispatchDefaultEffort:'xhigh'` in every sheet test, so a fallback
  to Settings is distinguishable from a fallback to `''`. The literal values below are illustrations; keep them distinct.
- [ ] **Step 1: Failing tests** (pure, `jira-model-effort.test.ts`):
  - `actionModelEffort({skill:'s_1'}, [{id:'s_1',…,model:'sonnet',effort:'medium'}], {})` → `{model:'sonnet',effort:'medium'}`; unknown skill id → `{}`;
    `'execute'` with `{execute:{model:'opus'}}` → `{model:'opus'}`; `'context'` with `builtinModels` undefined → `{}`; `'reply'`-like/other built-in → `{}`.
  - `deriveModelEffort({model:null,effort:null},{model:'sonnet'},{dispatchDefaultModel:'opus',dispatchDefaultEffort:'high'})` → `{model:'sonnet',effort:'high'}`;
    pick `{model:'',effort:null}` with pair `{model:'opus'}` → `{model:'',effort:'high'}` (explicit `default` wins); pick `{model:'haiku',…}` beats the pair.
  - Sheet (`jira-launch.test.tsx`): open on a skill with `sonnet`/`low` → Model select shows `sonnet`, Effort `low`; switch tile to End to end with
    `builtinModels.execute={model:'opus'}` → Model `opus`, Effort = Settings default; pick `haiku`, switch back to the skill → still `haiku`; choose Model
    `default` on a skill storing `opus` → stays `default` and the dispatch body has no `model`; status `builtinModels` absent → Settings values; the review
    sheet (`initialAction 'review'`) seeds from `builtinModels.review`.
- [ ] **Step 2: Run** `pnpm run test:jest test/jira/jira-model-effort.test.ts test/jira/jira-launch.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** Sheet state becomes `pickedModel/pickedEffort: string | null` (init `null`); shown/sent values come from `deriveModelEffort` each
  render (the `pickedMode ?? default` pattern already there). Do NOT reset picks on tile switch. Rewrite the ~78 comment: seed from the action's pair, else
  Settings — never the last launch.
- [ ] **Step 4: Run** → PASS; typecheck clean.
- [ ] **Step 5: Commit** `feat(jira): the launch sheet preselects the skill's model and effort`.

### Task 4: Skills card — editor selects, built-in Edit, sub-line; default chips gone

**Mock:** `docs/superpowers/specs/mocks/2026-12-11-skill-model-effort-B.jpg` — and the spec's list of where the spec wins over it (alias labels, built-in
`Edit`, `Group` kept, selects after `Group`).

**Files:**
- Modify: `client/src/components/jira/JiraSkillsGroup.tsx` (`BUILT_INS` ~76, `row()` ~265-300, `SkillEditor` ~498+, the review-bot row ~388, header comment ~81-100)
- Modify: `client/src/styles.css` only if the pair span needs a class (reuse `set-hint`-like quiet styling; no new colours)
- Test: `test/jira/jira-setup.test.tsx`

**Interfaces:**
- Consumes: Task 1 fields, Task 2 route `POST /api/jira/builtin-models` (via the card's `write()`) and payload `builtinModels`, `MODEL_OPTIONS`/`EFFORT_OPTIONS` (`client/src/lib/agents.ts:435-436`, whose `''`
  option is relabelled `Settings default` here only — pass a mapped copy, do not change the shared constant used by other sheets).

- [ ] **Step 1: Failing tests:**
  - No element with text `Make default` and no `default` badge anywhere on the card (Run and Review groups).
  - A skill `{prompt:'/timify-jira:plan {key}', model:'opus', effort:'high'}` row: sub-line has the code span `/timify-jira:plan` and a separate span
    `· opus · high`; with neither set → `· Settings default`; with only effort `high` → `· default · high`; a skill whose prompt is `do the thing` (no
    command) with `model:'sonnet'` → sub-line text exactly `sonnet · default`.
  - Edit a user skill → editor shows Name, Prompt, Group, then `Model` and `Effort` selects (first option `Settings default`) and hint
    `preselected on Run · still changeable there`; choosing `sonnet` + `medium` and Save posts `/api/jira/skills` with `model:'sonnet', effort:'medium'`;
    choosing `Settings default` posts no `model` key.
  - Built-in rows' sub-lines are prose (`Work the ticket end to end`, `A session, you drive`, `request a review, or fix what it found`), never code spans; the
    pair is the same quiet span after them. Fixture `builtinModels: { execute:{model:'opus',effort:'high'}, review:{model:'sonnet'} }`, `context` unset →
    `Work the ticket end to end · opus · high`, `A session, you drive · Settings default`, `request a review, or fix what it found · sonnet · default`.
  - `Work it end to end`, `Open with the ticket loaded` and (Review group) `Review bot` rows each have an `Edit` chip; its editor keeps the head
    (`Editing <label>`, `Esc cancels`), has no Name/Prompt/Group, and shows the two selects + hint + Save/Cancel; Save posts `/api/jira/builtin-models` with `{builtin:'execute'|'context'|'review', model, effort}` (`null` for
    Settings default). Esc cancels (existing `useDialogEscape` behaviour).
- [ ] **Step 2: Run** `pnpm run test:jest test/jira/jira-setup.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** Built-in editor: a small sibling of `SkillEditor` or a `builtin` mode on it — implementer's call, but one Escape owner.
  Remove the `preferred`/`isDefault` logic and the green tone that marked the default. In THIS task, delete or rewrite the `jira-setup.test.tsx` cases that
  pinned `Make default` / the `default` badge (around `:1406-1419`, `:1567-1573`, `:1807-1817` — grep `Make default` and `jira-setup-default`), listing each.
  The `jiraDefaultAction` setting itself stays until Task 5 (only the card stops reading/writing it).
- [ ] **Step 4: Run** → PASS; typecheck clean.
- [ ] **Step 5: Commit** `feat(jira): set a model and effort per skill in Setup`.

### Task 5: Remove the default action

**Files:**
- Modify: `client/src/lib/settings.ts` (`jiraDefaultAction` ~192, 227, 251, 428 — remove; loading an old blob that has the key must not throw)
- Modify: `client/src/components/jira/JiraLaunchDefaultsGroup.tsx` (drop the Default action row)
- Modify: `client/src/components/jira/JiraRunMenu.tsx` (~109, ~137-154: `SplitChip` → one chip opening the menu, accessible name `Run <KEY>`, `Chevron` mark;
  `RunPanel`'s `preferred` prop goes)
- Modify: `client/src/components/jira/JiraAgentTab.tsx` (~94-98: sub-line `last run <age>`, not drawn with no ended run)
- Modify: `client/src/lib/jira-actions.ts` (delete `resolveJiraAction` / `jiraSettingOf` if no caller remains — grep first)
- Test: `test/settings/settings.test.ts`, `test/jira/jira-run-menu.test.tsx`, `test/jira/jira-board.test.tsx`, `test/jira/jira-detail.test.tsx`,
  `test/jira/jira-setup.test.tsx`, `test/jira/jira-launch.test.tsx`, `test/jira/jira-ticket-body.test.tsx` (~493 pins `default: Work it end to end · last run …`)
  — and every hit of `grep -rln "jiraDefaultAction\|resolveJiraAction\|jiraSettingOf\|Make default\|Run options for\|default: " test/`

- [ ] **Step 1: Failing tests:** settings load of `{jiraDefaultAction:'execute', …}` → no `jiraDefaultAction` in the result; Run on a card is ONE button named
  `Run TIMIFY-1` and clicking it opens the menu (no dispatch); no `Run options for` control; Launch defaults has no Default action row; Agent tab with no
  ended run draws no sub-line, with one ended 5 min ago draws exactly `last run ` + `pollAge(endedAt, now)` (`client/src/lib/tracker.ts:38`) — assert the string the existing
  Agent-tab test already expects after `· last run `, minus the `default: … · ` prefix.
  Delete or rewrite tests that pinned the removed behaviour — list each in the task report.
- [ ] **Step 2: Run** those suites → FAIL.
- [ ] **Step 3: Implement.** If `SplitChip` loses its last caller, leave it (other callers may exist — grep); do not delete shared UI primitives unasked.
- [ ] **Step 4: Run** the suites → PASS; `pnpm run typecheck` clean; also `grep -rn "jiraDefaultAction" client server shared` → no hits.
- [ ] **Step 5: Commit** `feat(jira)!: drop the default run action; Run opens the menu`.

### Task 6: Docs and the reversed rule

**Files (Modify):** `.claude/rules/board.md` (~206 rule), `.claude/rules/jira.md` (default action mentions; config-writer count +1), `docs/subsystems/invariants.md`
(the seed-from-Settings entry ~2346; the `jiraDefaultAction` fallback ~4649), `docs/subsystems/jira.md` (~18, 47, 717, 756-760, 834), `docs/subsystems/board.md`,
`docs/subsystems/api.md` (~280 "seven config writes" → eight, add the route), `.claude/DESIGN.md` (§8.9.3 and ~672, 763, 864), `README.md` (~379).

- [ ] **Step 1:** `grep -rniE "default action|jiraDefaultAction|Make default|seven config|seven writers|four collections|eleven POST|nine write|seed from Settings" docs .claude README.md server/src`
  — every hit outside `docs/superpowers/` is edited or justified in the report (known: `.claude/rules/jira.md:8,16`, `docs/subsystems/jira.md:58,76,151,325,758`,
  `jira-write.controller.ts:34-37`, `jira.module.ts:31,56`, `jira-config.repository.ts:74`, `config.util.ts:219`). Collection and writer counts grow by one.
- [ ] **Step 2:** The board.md rule (`.claude/rules/board.md:206-210`) is narrowed, not replaced: the BOARD launch sheet, the Finish picker and the Base select
  keep their wording; a sentence is added that the JIRA launch sheet's model/effort seed from the action's stored pair, else Settings — never the last launch.
  The invariants entry says the same. Cite `docs/subsystems/` only, never `docs/superpowers/` (global rule).
- [ ] **Step 3:** `pnpm run test:jest test/guards` (doc/rule guards) → PASS.
- [ ] **Step 4: Commit** `docs: per-skill model/effort and the removed default action`.

### Task 7: /ui-verify

- [ ] Run `/ui-verify` against the mock `docs/superpowers/specs/mocks/2026-12-11-skill-model-effort-B.jpg` (light `daylight` theme), Jira › Setup › Skills with
  fixture skills covering: command + pair, command + no pair, no command + pair, a long name; the built-in editor open; the Run sheet on a skill with a pair;
  a card's single Run button. Fix defects on the branch; the report goes to the final reviewer.
