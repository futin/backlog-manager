# An off switch per dashboard — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended) or superpowers:subagent-driven-development to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each added dashboard gets an on/off switch in Settings › Dashboards; one that is off is never contacted by offers, the machines read or a launch.

**Architecture:** One optional stored key, `enabled: false`, on the entry. A route of its own writes it; the entry upsert carries it over untouched.
`machinesOf` turns it into `Machine.off`; the offers and the machines read filter on it, `resolveMachine` refuses it, and the stop path ignores it.

**Tech Stack:** NestJS + TypeScript server, React + Vite client, jest (`test/<feature>/`), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-24-dashboard-off-switch-design.md`

**How to read this plan (the user's standing rule):** tasks specify behaviour, signatures, exact values and exact test *cases*, never literal code.
If a stated fact disagrees with the code, the code wins: say so and do what the spec means. Sizes are soft.

## Global Constraints

- Absent key means on; an entry that is on is stored without the key. Only the literal `false` is off; any other stored value is dropped as a key, row kept.
- Only `POST /api/dashboards/entries/enabled` changes the key. `POST /entries` ignores a sent one and keeps the stored one.
- The compare-and-set `mutate` in `DashboardsService.edit` stays pure, and edits the RAW object: unknown keys and other rows survive (#349).
- `machines()`, `machine(id)` and `byHost()` keep returning a machine that is off: Stop and release resolve through them.
- `cfg.enabled` keeps meaning `BM_AGENTS`. Never set it from the switch.
- Exact copy: 400 `bad body`; 400 `name must be a string`; 400 `enabled must be true or false`; 404 `no dashboard named "<name>"`; 409 `<label> is turned off in Settings ›
  Dashboards`; status line `turned off — not contacted, and not offered for launches`; list pill `off`; switch label `Use <label>`.
- Prose and comments wrap at 160 columns; commit bodies at 72. Every commit ends with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. `git add`
  named paths only.
- `execute/877` edits `agents.service.ts`, `dashboards.service.ts` and `offers.service.ts` in another worktree: keep edits there small and local.

## Review Focus

1. An edit or a rename through the sheet must not switch a dashboard back on (Task 1).
2. Off means no outbound call at all, counted at the stub, not only absent from the answer (Task 2).
3. Stop still reaches a dashboard that is off (Task 2).
4. After switching on, the page must not show the machine as unreachable, or as `dispatch is not enabled`, before the new read lands (Task 3).

---

### Task 1: Store the switch

**Files:** Modify `shared/types.ts`, `server/src/agents/dashboards/dashboards-file.util.ts`, `server/src/agents/dashboards/dashboards.service.ts`,
`server/src/agents/dashboards/dashboards.controller.ts`. Test: `test/dashboards/dashboards-file.test.ts`, `test/dashboards/dashboards-routes.test.ts`,
`test/dashboards/dashboards-store.test.ts`, `test/agents/agents-origin-guard.test.ts`, `test/server/outage.test.ts`.

**Produces:** `DashboardEntry.enabled?: false`; `DashboardEntryInput` omits `enabled`; `DashboardsView.dashboards[n].enabled: boolean`;
`DashboardsService.setEntryEnabled(body: unknown): Promise<DashboardsView>`; route `POST /api/dashboards/entries/enabled`, 200, `SameOriginPostGuard`.

- [ ] Failing tests:
  - File: a row with `enabled: false` keeps it; `true`, `'false'`, `0` and `null` are each dropped as a key with the row kept.
  - View: with `Pro` off and `Studio` on, `enabled` is `false` and `true` respectively; no key stored reads `true`.
  - `{ name: 'Pro', enabled: false }` stores `enabled: false` on Pro only; `enabled: true` then removes the key; both answer the fresh view.
  - Writing the state an entry already has is a 200 that stores the same rows, in both directions; and neither direction makes an outbound call.
  - Raw rows, in order: an invalid `Pro`, the valid `Pro` with an unknown key, a shadowed `pro`. The key lands on the valid `Pro` only and every other byte
    survives; `order` is unchanged.
  - An off entry counts toward the cap (eight stored, one off, a ninth add is 400 `at most 8 dashboards`) and a `POST /settings` order that moves it is stored.
  - Refusals: a body that is no object; name `3`; `enabled` absent, `'false'`, `null`; unknown name `Ghost` (404); `pro` for `Pro` (404, exact spelling, as delete).
  - With Pro off: an edit that changes its `url` keeps it off, even when it sends `enabled: true`; a rename `Pro` → `Max` keeps it off; an entry sent with `enabled: false` for a new name is on.
  - The route is in the guarded list (403 cross-origin) and the outage list (503 while Mongo is down).
- [ ] Implement, run the five suites, typecheck. Fixtures typed as `DashboardsView` gain `enabled: true`:
  `settings-dashboards`, `dashboards-client`, `runs-view` and `remote-starting-ui`; run those four too.
- [ ] Commit `feat(settings): store an off switch per dashboard`.

### Task 2: Leave a dashboard that is off alone

**Files:** Modify `server/src/agents/dashboards/dashboards.service.ts`, `offers.service.ts`, `machines.service.ts` (same directory),
`server/src/agents/agents.service.ts` (`resolveMachine`). Test: `test/dashboards/dashboards-offers.test.ts`, `dashboards-machines.test.ts`,
`test/agents/agents-dispatch-remote.test.ts`, `test/agents/agents-orchestrate-remote.test.ts`, `test/tracker/tracker-abort.test.ts`; typed `Machine` fixtures in
`test/dashboards/dashboards-usage.test.ts` and `usage-hold.test.ts`.

**Consumes:** the stored key from Task 1. **Produces:** `Machine.off: boolean`, `false` for Home.

- [ ] Failing tests:
  - Offers, tracker project, Pro off: machines are `['home']`, suggestion is home by default, and Pro's dashboard and board stubs saw 0 requests.
  - Offers with only Pro off beside a local entry that is on, Pro first in the order: Home and the local entry remain, with usage read, and Pro is not suggested.
  - Offers, files project, local entry off: Home alone, and no usage route is asked.
  - Machines read, two remotes, one off: the other two answer in order, the off one is absent, and its stub saw 0 requests.
  - Dispatch and orchestrate naming Pro while off: 409 with the exact copy, no request to home, Pro or the board, no spawn. A local entry that is off: same.
  - Stop: a record naming Pro, and separately a claim whose `host` is Pro's, both with Pro off: the stop reaches Pro and the claim is released.
- [ ] Implement, run the suites, typecheck.
- [ ] Commit `feat(agents): never contact a dashboard that is switched off`.

### Task 3: The switch on the page

**Files:** Modify `client/src/lib/dashboards.ts`, `client/src/components/settings/DashboardsPage.tsx`, `DashboardsList.tsx`, `DashboardDetail.tsx`. Test:
`test/dashboards/dashboards-client.test.ts`, `test/settings/settings-dashboards.test.tsx`. Look: the text sketch in the spec, "Settings › Dashboards".

**Consumes:** the route and `view.dashboards[n].enabled`. **Produces:** `setEntryEnabled(name: string, enabled: boolean): Promise<DashboardsView>`;
`ListMachine.off: boolean`.

- [ ] Failing tests:
  - Client: posts `{ name: 'Pro', enabled: false }` to `/api/dashboards/entries/enabled`.
  - Home's detail has no switch; Pro's is a `switch` named `Use Pro`, checked.
  - Pressing it posts once, and the page draws the answered view: row pill `off`, quiet dot, no meters; detail status line with the exact copy, no usage block.
    Max's row is unchanged.
  - Off is drawn from the view even while the machines read never answers, and even when an older machines answer still holds Pro as healthy with usage.
  - Switching on draws `checking…` until the next machines read lands: the fixture's last answer was taken while Pro was off, so it lacks Pro, and the next is held.
  - Remove's `Confirm` replaces the switch: no `switch` in the head while it shows, and it is back after cancel. ↑ ↓ stay usable on a machine that is off.
  - A refusal shows in the server's words under the head, and the switch keeps its old state. The switch is disabled while a save is in flight.
- [ ] Implement with the existing `Switch`, `Pill` and `Dot`; no new CSS unless the look needs it. Run the suites plus the `test/` hits of every shared symbol
  the diff adds a caller of, and typecheck.
- [ ] Commit `feat(settings): switch a dashboard off from Settings`.

### Task 4: Lasting docs

**Files:** Modify `.claude/DESIGN.md`, `.claude/rules/dispatch-watchdog.md`, `docs/subsystems/api.md`, `docs/subsystems/board.md`, `docs/subsystems/invariants.md`.

- [ ] `DESIGN.md` §8.6: the `off` pill in the row, the switch in the head (not on Home), the status line and the missing usage block.
- [ ] Rule file: the key in the stored shape, the fifth POST, the 409, and which readers skip an entry that is off. Mechanism only.
- [ ] `api.md`: the route with its refusals, `enabled` in the view, offers and machines leaving it out, the launch 409.
- [ ] `board.md`: the switch, and that "off" is read from the view.
- [ ] `invariants.md`: why Stop still reaches it, why the key has one writer, why it is not `cfg.enabled`. Fix every "four POSTs" count these files state.
- [ ] Run the guards under `test/guards/` that read docs and rules. Commit `docs: the off switch per dashboard`.

### Task 5: `/ui-verify`

- [ ] Settings › Dashboards at 1440 px and 375 px, daylight theme, against the spec's sketch: one entry on, one off, one unreachable, with fixture data. Check
  that the head's controls wrap without overflow and that the list row fits its account pill and the `off` pill.
