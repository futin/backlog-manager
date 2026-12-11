# Per-skill model and effort; the default skill goes — design

Date: 2026-12-11. Size: small change (short design). Mock: [`mocks/2026-12-11-skill-model-effort-B.jpg`](mocks/2026-12-11-skill-model-effort-B.jpg) (variant B,
drawn over the live Jira › Setup › Skills card; the `Make default` chips and the `default` badge are already gone in it).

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
- Anti-goal: a skill's stored model silently overriding a choice the user made in the open sheet. Seeding happens on open, never after.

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
anything else) and an update that omits them clears them — the editor always sends the full skill. The built-ins' pair is stored server-side next to the
skills in the same Jira config, keyed by built-in id (`execute`, `context`, `review-bot`), written through one new route under `/api/jira/` (builder's call
on its exact shape; it is a config write like `/skills`, so it follows that route's guard, store and fail-closed rules). Server-side, like the skills
themselves, so every device sees the same pairs.

**Setup card (mock B).** The inline editor (`SkillEditor`) gains a `Model` and an `Effort` select after the prompt, first option `Settings default`, with the
hint "preselected on Run · still changeable there". A built-in's editor shows the head, those two selects and Save/Cancel only. Each row's sub-line appends
` · <model> · <effort>` or ` · Settings default` when neither is set (one set, one unset: show the set one, the other as `default`). The built-in rows gain an
`Edit` chip.

**Launch sheet.** `JiraLaunchSheet` seeds `model` / `effort` from the picked action's stored pair, each field independently falling back to
`settings.dispatchDefaultModel` / `dispatchDefaultEffort`. The review launch path seeds the same way from the review skill (or Review bot).

**Removal.** Gone: `Settings.jiraDefaultAction` (type, default, limit, clamp — a stored value in localStorage is simply ignored), the `Make default` chips and
the `default` badge on the Skills card, the "Default action" row in Launch defaults, the split Run button's left half (`onMain`) in `JiraRunMenu` — Run is a
single button opening the menu — and `JiraAgentTab`'s use of the default. `resolveJiraAction` / `jiraSettingOf` stay only if something else still needs them;
otherwise they go with their tests. `RunPanel`'s `preferred` highlight goes with the default it pointed at.

## Left to the builder

- The built-in pair route's name and body; whether built-in pairs share the skills document or sit beside it.
- Copy of the sub-line separators, as long as it matches the mock.
- Which existing tests pin the default (`test/jira/jira-{setup,launch,board,detail}.test.tsx`, `test/settings/settings.test.ts`) and rewriting them; the
  source-guard `grep` from CLAUDE.md for every new caller.
- Docs: `docs/subsystems/board.md` and `.claude/DESIGN.md` §8.9.3 where they describe the default action or the split Run button.
