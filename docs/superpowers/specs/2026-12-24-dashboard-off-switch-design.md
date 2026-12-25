# An off switch per dashboard — design

## Intent

One configured dashboard (`Linux`) is down. Every read that asks all machines waits for its 5 s timeout: measured 2026-12-24, `GET /api/dashboards/offers` took
5.02 s and 5.04 s and `GET /api/dashboards/machines` 5.01 s, while the other three machines answered. So each launch sheet, each launch on another machine and
the Settings › Dashboards page wait 5 s. The only way out today is Remove, which loses the entry's URL, account, models and place in the order.

## Goals

- Each added dashboard has an on/off switch in Settings › Dashboards. New and existing entries are on; nothing is migrated.
- A dashboard that is off is never contacted by the offers read, the machines read or a launch, so it costs no time there.
- It is not offered: `Run on` does not list it and the suggestion never picks it.
- It keeps everything stored on it, and its place in the prefer order. It still counts toward the cap of eight and still moves with ↑ ↓.
- Stop and release still reach it, so work already running there can be stopped.

**Anti-goal:** an entry that comes back on by itself, or goes off by itself. Only the switch changes it.

## Non-goals

- Skipping a dashboard automatically after a timeout. Offered, not picked.
- A switch for Home. `BM_AGENTS` is Home's switch, and it turns the whole feature off.
- Stopping work that is running on a dashboard when it is switched off.

## Approaches

1. **A switch stored on the entry (picked).** One optional key, read where machines are listed. Needs a person to press it.
2. **The switch plus a server-side cooldown after a timeout.** Covers unplanned outages too, but a machine that has just come back stays hidden for the cooldown,
   and it is a second mechanism with its own state.
3. **Remove and re-add.** No code, but loses the entry's settings each time.

## Design

**Stored.** `DashboardEntry` gains `enabled?: false`. Absent means on, so an entry that is on is stored exactly as today. Only the literal `false` is off; any
other value in a hand-edited document is dropped as a key and the row is kept, as a malformed `accountId` is.

**One writer for the key.** `POST /api/dashboards/entries/enabled` with `{ name, enabled }`, behind `SameOriginPostGuard`, answers the fresh view like its siblings.
It changes that one key on the raw row the view drew (`true` removes it) and makes no outbound call. Writing the state it already has is a 200. 400 `bad body`,
400 `name must be a string`, 400 `enabled must be true or false`, 404
`no dashboard named "<name>"`. `POST /entries` ignores a sent `enabled` and keeps the stored one through an edit and a rename, so saving the edit sheet
never switches a dashboard back on.

**View.** Every entry in `DashboardsView.dashboards` carries `enabled: boolean`; the view type and `DashboardEntryInput` both omit the stored key first.

**Machine list.** `Machine` gains `off: boolean` (Home always `false`). It is separate from `cfg.enabled`, which means `BM_AGENTS` and has its own wording.
`machines()`, `machine(id)` and `byHost()` still return a machine that is off, because Stop and release resolve through them.

| Reader | A machine that is off |
| ------ | --------------------- |
| Offers | dropped before anything is judged. With only Home left, the answer is today's home-only answer, with no usage read |
| Machines read | no outbound call, and no entry in the answer. After it is switched on, the page then says `checking…` until the next read lands |
| Dispatch and orchestrate | 409 `<label> is turned off in Settings › Dashboards`, before any outbound call |
| Stop and release | unchanged |
| Labels for claims and PRs made there | unchanged |

A local entry (this machine, another account) has the switch too: off, it leaves `Run on` and a launch naming it is refused the same way.

**Settings › Dashboards.** The detail head gets the existing `Switch`, labelled `Use <label>`, before ↑ ↓ Edit Remove. Home has none. It is disabled while a save is
in flight, and a refusal shows in the `list` notice under the head.

```
 On                                             Off
 [4] ● Linux    [Off|ON] ↑ ↓ Edit Remove        [4] ○ Linux    [OFF|On] ↑ ↓ Edit Remove
 connected · spawn on · ceiling: auto           ○ turned off — not contacted, and not offered for launches
 5 h ▓▓░░ 41%     week ▓░░░ 12%                 (no usage block)

 List row, off:   [4] ○ Linux  (Pro)  (off)
```

The page reads "off" from the view, not from the machines read, so it is right at once and before that read lands. An older machines answer that still holds
the entry is ignored while the view says off: the page hands neither its health nor its usage to the status line, the dot or the meters. The `off` in the row
is a `Pill` beside the account's, and Remove's `Confirm` replaces the switch with the rest of the head's controls.

## Left to the builder

Where the off check sits in the service, and the class names. Work in flight on `execute/877` edits `agents.service.ts`, `dashboards.service.ts` and
`offers.service.ts`, so changes there stay small.

Lasting docs to update: `.claude/DESIGN.md` §8.6, `.claude/rules/dispatch-watchdog.md`, `docs/subsystems/api.md`, `docs/subsystems/board.md`, `docs/subsystems/invariants.md`.
