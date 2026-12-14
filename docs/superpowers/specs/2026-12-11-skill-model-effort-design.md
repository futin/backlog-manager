# Per-skill model and effort; the default skill goes — design

Date: 2026-12-11. Size: small change (short design). Mock: [`mocks/2026-12-11-skill-model-effort-B.jpg`](mocks/2026-12-11-skill-model-effort-B.jpg) (variant B,
drawn over the live Jira › Setup › Skills card; the `Make default` chips and the `default` badge are already gone in it). Where the mock and this spec differ,
this spec wins: the mock's labels read `Opus 5.5`, the stored and shown value is the bare alias `opus`; the mock's built-in rows have no `Edit` chip, they
gain one; the mock's editor has no `Group` switch, the real one keeps it, and the two selects sit after `Group`, before Save/Cancel.

## Intent

The user runs a ticket as a *sequence* of skills — plan, then execute, then review — and wants each one to start on the model and effort that suits it
(Opus for planning, Sonnet for execution) without picking them in the Run sheet every time. Today the Jira launch sheet seeds Model and Effort from the
per-device Settings defaults (`dispatchDefaultModel` / `dispatchDefaultEffort`) for every action alike.

For the same reason a single "default skill" is not useful: there is no one action they always want, so the one-click left half of the split Run button and
the setting behind it go.

## Goals

1. Every Jira skill — the user's run and review skills, and the built-ins `Work it end to end`, `Open with the ticket loaded` and `Review bot` — can carry an
   optional model and an optional effort.
2. Opening the Jira launch sheet for a skill preselects that skill's model/effort; a field the skill leaves unset falls back to Settings' default as today.
   Both stay editable per launch.
3. The default-skill feature is removed end to end.

## Non-goals / anti-goals

- Not a per-launch memory ("last used"): the user chose removal, not a replacement quick-run.
- Not a model/effort setting for board (backlog) launches or orchestrator runs — Jira skills only.
- Anti-goal: a skill's stored model silently overriding a choice the user made in the open sheet. The pair is derived, never written over a value the user
  picked (see Launch sheet).
- The `reply` built-in (a mention's reply draft, Jira › Mentions) has no Skills-card row and gets no pair.

## Approaches (picked in conversation)

| | Where the setting lives | Trade-off |
|-|-|-|
| A | A pill per row (`Opus · high`), click opens a Model/Effort popover | Visible at a glance, one click; busiest row |
| **B — picked** | Model + Effort selects inside the skill's inline editor; the row's sub-line shows the pair as quiet text | Least clutter; changing it takes an Edit |
| C | A separate "Model & effort per skill" table under the list | Easy bulk edit; draws the skill list twice |

Built-ins have no editor today. Picked: give them an `Edit` whose editor shows **only** Model and Effort (name and prompt are fixed). Rejected: built-ins
always on Settings' default.

Removing the default: picked "Run becomes one button that opens the menu". Rejected: a last-used quick-run on the left half.

## Design

**Data.** `JiraSkill` and `JiraSkillWrite` gain optional `model` and `effort`. Values are the existing `MODELS` aliases and `EFFORTS` from `shared/agent.ts`
(an alias, so `opus` follows the newest Opus with no edit here); absent means "Settings default". `parseSkillWrite` validates both against those lists (400 on
anything else) and an update that omits them clears them (an `$unset`, not a `$set` of `undefined` — the repository only `$set`s today) — the editor always
sends the full skill. On read, a stored `model`/`effort` outside the current lists reads as absent: the skill is KEPT and that field falls back, unlike
`readSkill`'s drop on other bad fields, so an alias that later leaves `MODELS` never makes a skill vanish. The built-ins' pairs are stored server-side next to
the skills in the same Jira config, keyed by `JiraBuiltin` id — `execute`, `context` and `review` (the Skills card's `Review bot` row; one pair serves its
request and fix halves and any trigger sheet that draws the selects) — written through one new route under `/api/jira/` (builder's call on its exact shape;
it is a config write like `/skills`, so it follows that route's guard, store and fail-closed rules), with the same read-as-absent rule. The client reads them
from the Jira status payload as a new field beside `skills`: `builtinModels: Partial<Record<'execute' | 'context' | 'review', { model?: string; effort?:
string }>>`; an absent key means both unset. Server-side, like the skills themselves, so every device sees the same pairs.

**Setup card (mock B).** The inline editor (`SkillEditor`) gains a `Model` and an `Effort` select after the prompt, first option `Settings default`, with the
hint "preselected on Run · still changeable there". A built-in's editor shows the head, those two selects and Save/Cancel only. Each row's sub-line appends
the alias text exactly: ` · opus · high`, ` · Settings default` when neither is set, and with one set ` · opus · default` / ` · default · high`. The
built-in rows gain an `Edit` chip. The pair is its own quiet span after the code-styled command span, never inside it; a skill whose prompt starts with no
slash command (`skillCommand` → `null`, so no sub-line today) gets the pair as its whole sub-line with no leading ` · `.

**Launch sheet.** Model and effort are derived, the way the permission mode already is (`pickedMode ?? default`): each field is the user's pick in this sheet
if they made one (state `string | null`: `null` alone means untouched; picking the select's `default` option stores `''`, which is a pick and wins — a
test case), else the CURRENT action's stored pair, else `settings.dispatchDefaultModel` / `dispatchDefaultEffort`. So switching the action tile
in the sheet re-derives an untouched field, a pick survives a switch, and a pair that arrives after mount (status loading late) still lands. A failed or
missing status read degrades to Settings and never blocks the sheet. The review launch path derives the same way from the review skill (or Review bot's
`review` pair).

**Removal.** Gone: `Settings.jiraDefaultAction` (type, default, limit, clamp — a stored value in localStorage is simply ignored), the `Make default` chips and
the `default` badge on the Skills card, the "Default action" row in Launch defaults, the split Run button's left half (`onMain`) in `JiraRunMenu` — Run is a
single button opening the menu, accessible name `Run <KEY>`, with the `Chevron` mark — and `JiraAgentTab`'s use of the default: its band sub-line becomes
`last run <age>`, not drawn when there is no ended run. `resolveJiraAction` / `jiraSettingOf` stay only if something else still needs them;
otherwise they go with their tests. `RunPanel`'s `preferred` highlight goes with the default it pointed at.

## Left to the builder

- The built-in pair route's name and body. Not as rows in the `skills` collection (`readSkill` would refuse them on every read and `/skills/delete` could
  remove them): their own collection or document beside `skills`, registered in the importer's `models()` (`jira-config.repository.ts`). `.claude/rules/jira.md`'s
  count of config writers grows by one.
- Copy of the sub-line separators, as long as it matches the mock.
- Which existing tests pin the default (`test/jira/jira-{setup,launch,board,detail}.test.tsx`, `test/settings/settings.test.ts`) and rewriting them; the
  source-guard `grep` from CLAUDE.md for every new caller.
- Docs, in the same PR: `docs/subsystems/board.md`, `docs/subsystems/jira.md` (the default action, split Run, Agent band), `.claude/DESIGN.md` §8.9.3 and its
  other default-action mentions, `.claude/rules/jira.md`, `README.md` (launch defaults), `docs/subsystems/invariants.md`'s `jiraDefaultAction` fallback
  entry, `docs/subsystems/api.md`'s "seven config writes" count. **This reverses a written rule**: `.claude/rules/board.md` "The launch sheet's model/effort pickers
  seed from Settings, never the last launch" (also the comment in `JiraLaunchSheet.tsx` and its `docs/subsystems/invariants.md` entry) becomes "seed from the
  action's stored pair, else Settings — never the last launch".
