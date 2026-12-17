# Resizable table columns — design

## Intent

Every table on the board gets columns the user can widen or narrow by dragging the header edge, so a column that clips (Repository, Where, Context…) can be
opened up and a roomy one (Ticket) tightened. The chosen widths persist in the database like the other settings, so a reload or another desktop shows the same
layout.

## Scope

The five `<table>`s on the board today:

| tableId     | Component                                   | Notes                                                    |
|-------------|---------------------------------------------|----------------------------------------------------------|
| `jira-sessions` | `client/src/components/jira/JiraSessionList.tsx` | `.jira-list-table`, `table-layout: fixed`, CSS nth-child widths |
| `jira-issues`   | `client/src/components/jira/JiraIssueList.tsx`   | `.jira-issues-table`; the delivery column is conditional |
| `jira-mentions` | `client/src/components/jira/JiraMentionList.tsx` | `.jira-issues-table.jira-mentions-table`               |
| `runs-ticks`    | `client/src/components/runs/TickMonitor.tsx`     | `.watchdog-table` inside `Ledger` (no grid)              |
| `runs-watchdog` | `client/src/components/runs/WatchdogMonitor.tsx` | `.watchdog-table` inside `Ledger` (no grid)              |

Grid-laid ledgers (`Ledger` with `columns`) are not tables and are out of scope.

## Decisions (user's)

- **Shared, desktop only.** One set of widths, stored board-wide in the `settings` Mongo collection and applied on every device; below the narrow-screen
  breakpoint (`max-width: 700px`, the one `styles.css` already uses) saved widths are ignored and the current CSS layout is drawn.
- **Approach A: in-house hook + header drag handle.** No new dependency, no table rewrite.

## Approaches considered

- **A — in-house `useColumnWidths` hook + drag handle (picked).** Small, keeps the existing markup and the ui-verified CSS widths as the defaults; the tables
  are already `table-layout: fixed`, so an inline width on a `<th>` is all a column needs.
- **B — TanStack Table column sizing.** Resizing built in, but all five tables would be rebuilt on its model and their verified layouts redone. Rejected: churn.
- **C — native CSS `resize: horizontal` on `<th>`.** Unreliable on table cells, a tiny corner grip, no "drag ended" moment to save on. Rejected.

## Design

**Server.** A new settings store `table-columns` in the existing `settings` collection (`SettingsId` gains it; `SettingsRepository`'s compare-and-set does the
write). Value shape: `{ [tableId: string]: { [columnKey: string]: number } }`, widths in CSS px. `GET /api/settings/table-columns` returns the whole value
(`{}` when absent). `POST /api/settings/table-columns` takes `{ tableId, widths }` and replaces that one table's entry; `widths: null` or `{}` removes it
(reset). The POST is guarded by `SameOriginPostGuard` and validated: `tableId` and each key a short `[a-z0-9-]` string, each width a finite integer within a
sane range (e.g. 40–1200), entry count capped; anything else is a 400. It has no legacy JSON file to import.

**Client.** `useColumnWidths(tableId)` reads the store once (shared across tables, like the time-zone context) and returns the table's widths plus a setter
that updates locally at once and POSTs when the drag ends — one request per release, never per pointer move. A `ResizeHandle` sits on the right edge of each
resizable `<th>`: pointer drag resizes, double-click clears that column back to its CSS default, and it is keyboard-reachable (focus + arrow keys) with an
accessible label. A saved width is applied as an inline `width` on the `<th>`, overriding the stylesheet's nth-child width; columns with no saved width keep
the CSS one. Each column is identified by a stable `columnKey` (not its index), so a conditional column (Issues' delivery column) cannot shift the others.

**Rules.** Minimum width per column (a default floor, ~40 px, overridable for columns whose content needs more, such as the Open/Run action column). Below
700 px no handle is drawn and saved widths are not applied. A save that fails leaves the local width in place for the session and shows nothing modal.

## Non-goals

- Reordering or hiding columns.
- Per-device or per-user widths.
- Resizing grid ledgers.

## Left to the builder

Exact component split and file names, the column keys for each table, the floor per action column, how the client shares the one GET, and test layout (server
validation cases, hook save-on-release, handle reset/keyboard). The last plan task is `/ui-verify` across all five tables at desktop width and at ≤700 px.
