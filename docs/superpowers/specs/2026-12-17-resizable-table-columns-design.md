# Resizable table columns — design

## Intent

Every table on the board gets columns the user can widen or narrow by dragging the header edge, so a column that clips (Repository, Where, Context…) can be
opened up and a roomy one (Ticket) tightened. The chosen widths persist in the database like the other settings, so a reload or another desktop shows the same
layout.

## Scope

The five `<table>`s on the board today:

| tableId     | Component                                   | Notes                                                    |
|-------------|---------------------------------------------|----------------------------------------------------------|
| `jira-sessions` | `client/src/components/jira/JiraSessionList.tsx` | `.jira-list-table`: `table-layout: fixed`, px nth-child widths, Ticket the one auto column |
| `jira-issues`   | `client/src/components/jira/JiraIssueList.tsx`   | `.jira-issues-table`: fixed, Summary the auto column; the Delivery column is conditional |
| `jira-mentions` | `client/src/components/jira/JiraMentionList.tsx` | `.jira-issues-table.jira-mentions-table`: fixed, Summary `22%`, Comment `auto` |
| `runs-ticks`    | `client/src/components/runs/TickMonitor.tsx`     | `.watchdog-table` inside `Ledger` (no grid): **auto layout**, no column widths, nowrap cells but the wrapping detail |
| `runs-watchdog` | `client/src/components/runs/WatchdogMonitor.tsx` | `.watchdog-table`, same as above                         |

The layouts differ (fixed with one auto column vs fully auto), so the design never relies on a table's own CSS widths once the user has resized it: see
**Layout of a resized table** below.

## Decisions (user's)

- **Shared, desktop only.** One set of widths, stored board-wide in the `settings` Mongo collection and applied on every device; below the narrow-screen
  breakpoint (`max-width: 700px`, the one `styles.css` already uses) saved widths are ignored and the current CSS layout is drawn.
- **Approach A: in-house hook + header drag handle.** No new dependency, no table rewrite.

## Approaches considered

- **A — in-house `useColumnWidths` hook + drag handle (picked).** Small, keeps the existing markup and the ui-verified CSS widths as the default layout of
  every table nobody has resized.
- **B — TanStack Table column sizing.** Resizing built in, but all five tables would be rebuilt on its model and their verified layouts redone. Rejected: churn.
- **C — native CSS `resize: horizontal` on `<th>`.** Unreliable on table cells, a tiny corner grip, no "drag ended" moment to save on. Rejected.

## Design

**Column registry.** One shared module (in `shared/`, read by server and client) lists the five `tableId`s and, per table, its ordered columns: a stable
`columnKey`, the label used in the handle's accessible name, and a minimum width (default 40 px; the action columns — Sessions' Open, Issues' Run, Mentions'
Actions — take their current CSS width as their floor so their buttons never clip). It is the only source of valid ids and keys. A column that is not
always drawn (Issues' Delivery, only with a GitLab connection) also carries a default width (Delivery: 256 px, its CSS width today); a stored entry always
holds every registry key, drawn or not, but the table's width and the inline widths cover only the columns drawn now.

**Server.** A new settings store `table-columns` in the existing `settings` collection. `SettingsId` gains `'table-columns'` and `StoreName` gains
`'table-columns'` (with its `STORE_OF` entry), and the store registers a `settingsImporter` like `timezone.repository.ts` does — `badRule: 'empty'`,
`parse: parseJsonObject`, file from a new `tableColumnsFile(env = process.env)` beside `timeZoneFile` (`server/src/settings/timezone-config.util.ts`):
`BM_TABLE_COLUMNS_FILE` or `~/.backlog-manager/settings/table-columns.json`. `test/helpers/env.ts` pins `BM_TABLE_COLUMNS_FILE` to a temp path like the
other settings files, and `test/guards/test-mongo.test.ts`'s list gains it. No such file has ever existed, so the import records it
missing and the store is ready at once; registering it is what lets `MigrationService.assertReady` pass, since a store without an importer is never ready.

Value shape: `{ [tableId]: { [columnKey]: number } }`, widths in integer CSS px.

- `GET /api/settings/table-columns` → 200 with the whole value (`{}` when there is no document). It is a DECORATION in `.claude/rules/database.md`'s sense
  (only drawing reads it): on `DatabaseUnavailableError` it answers `{}` and logs a non-outage failure once.
- `POST /api/settings/table-columns`, body `{ tableId, widths }`, guarded by `SameOriginPostGuard`, `@HttpCode(200)`. It is a write through
  `SettingsRepository.update`, whose `apply` replaces only that table's entry (`widths: null` deletes it) and leaves the other tables' entries as read, so two
  desktops resizing different tables never overwrite each other; two resizing the same table → last write wins. Answers 200 with the whole value after the
  write. 503 (unavailable) and 409 (`SettingsConflictError` after its retry) come from the existing filters unchanged.
- Validation, all-or-nothing, 400 `{ error: 'invalid table columns' }`: `tableId` is one of the registry's five ids; `widths` is `null` or an object whose
  keys are exactly that table's registry keys, every one present, each value an integer between that column's floor and 1200.

**Client data.** One provider, mounted with the app shell like the time-zone context, GETs the store once on load; `useColumnWidths(tableId)` returns that
table's saved widths (or none) and a setter. Until the GET lands, or if it fails, every table draws its CSS layout — a table may change layout once when the
answer arrives, which is accepted. On read, a table's entry is applied only if it has every key the registry lists for that table now; an entry with a
missing key (a column added since) or an unknown `tableId` is ignored — the table draws its CSS layout and the next resize writes a full new entry. Unknown
extra keys are dropped and every width is clamped into [floor, 1200]. The client never prunes the stored document.

**Layout of a resized table.** A table with an applied entry is laid out from that entry alone: `table-layout: fixed`, an inline px `width` on every
`<th>`, and the table's own width set to the sum of those widths (its CSS `width: 100%` and `min-width` no longer apply), so every column draws exactly at
its saved width; a sum narrower than the box leaves space at the right. Its scroll box then scrolls sideways whenever the table is wider than the box
(`overflow-x: auto` while an entry applies, keyed on a data attribute, alongside the existing container queries); the page never scrolls. That box clips the
Run and `Session actions` menus the same way it already does under today's narrow-width container query — accepted, not new. On the Runs tables the detail
column keeps wrapping inside its saved width; their other (nowrap) cells and their sticky header cells get `overflow: hidden; text-overflow: ellipsis`
while an entry applies, as the Jira rows already do, so a narrowed column clips instead of overprinting its neighbour.

**Resizing.** The first drag on a table with no applied entry first measures every column's rendered width (so `22%`, `auto` and auto-layout columns start
from what is on screen), rounds each to an integer, clamps it into [floor, 1200], fills every undrawn registry column with its default width, and treats
that as the entry; the dragged column then changes and only it. Every column, the auto ones included, has a handle,
except the last column of each table. Pointer: the width follows the pointer, clamped to [floor, 1200]; one POST on `pointerup`, never per move.
Keyboard: the handle is a focusable `role="separator"` with `aria-orientation="vertical"`, `aria-valuenow` the width; ArrowLeft / ArrowRight change it by
8 px (Shift: 32 px), and the POST is sent 500 ms after the last key. Double-click on a handle, or Delete / Backspace while it has focus, resets the WHOLE
table: POST `widths: null`, back to the CSS layout. Accessible name: `Resize {label} column`, the label from the registry (for the headers with no visible
text: `Open`, `Run`, `Actions`).

**Saving.** No POST when a drag or key sequence ends at the width it started from (so the two clicks of a double-click send nothing). A reset cancels a
pending keyboard save before sending `null`. Saves per table go out one at a time in the order made; the client keeps its own local state and discards the
POST's whole-value answer.

**Failure.** A POST that fails (network, 400, 409, 503) keeps the local widths for this page load and shows nothing; the console logs it. The next reload
draws what the server holds.

**Narrow screens.** Below 700 px (the breakpoint `styles.css` already uses) no handle is drawn and no entry is applied: the CSS layout, as today.

**Look.** `ResizeHandle` lives in `components/ui/` (a look several surfaces draw, per `.claude/rules/board.md`) and the work adds a `.claude/DESIGN.md`
subsection for it, which its header comment cites. Hit area 8 px wide, flush inside the header cell's right edge (a resized Runs header clips its overflow), the cell's full height, cursor
`col-resize`. At rest it draws nothing; on hover and while dragging a 2 px vertical line in `--ink3`; on keyboard focus the board's existing focus ring.

## Non-goals

- Reordering or hiding columns.
- Per-device or per-user widths.
- Resizing grid-laid lists that are not `<table>`s — the GitHub PRs List (`client/src/components/github/PrList.tsx`, a CSS grid with a table-like head)
  and any `Ledger` with `columns`.
- Resetting a single column (reset is per table).

## Left to the builder

Exact component split and file names, the column keys, and test layout (server validation cases incl. a missing key, an unknown id and an out-of-range
width; the `apply` keeping other tables' entries; the hook's stale-entry and clamp rules; save-on-release and the 500 ms keyboard debounce; whole-table
reset). The last plan task is `/ui-verify` across all five tables at desktop width and at ≤700 px.
