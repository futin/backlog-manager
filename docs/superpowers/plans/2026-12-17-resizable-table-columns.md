# Resizable Table Columns Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan specifies behaviour, signatures, exact values and test cases — never literal code.** Write the bodies yourself; where you disagree with a
> decision here, say so in your report rather than transcribing around it. The size of each task is a soft budget, never a reason to drop a rule.

**Goal:** Every `<table>` on the board gets drag/keyboard-resizable columns whose widths persist board-wide in the `settings` Mongo collection.

**Architecture:** A shared column registry (`shared/table-columns.ts`) is the one source of table ids, column keys, floors and validation. The server adds a
`table-columns` settings store with GET (decoration) and POST (write, replaces one table's entry). The client loads the store once in a provider, and a
`useResizableTable` hook plus a `ResizeHandle` primitive turn a table into a fixed-layout table drawn from a full width snapshot.

**Tech Stack:** NestJS + Mongoose (server), React + Vite (client), Jest (`ts-jest`, jsdom for `.tsx` suites with `@jest-environment jsdom`), supertest.

**Spec:** `docs/superpowers/specs/2026-12-17-resizable-table-columns-design.md`

## Global Constraints

- Store id and route: `table-columns`; `GET /api/settings/table-columns`, `POST /api/settings/table-columns`.
- Value shape `{ [tableId]: { [columnKey]: integer px } }`; width range `[floor, 1200]`; default floor 40 px.
- 400 body exactly `{ error: 'invalid table columns' }`; POST `@HttpCode(200)`, guarded by `SameOriginPostGuard`, answers the whole value.
- File override `BM_TABLE_COLUMNS_FILE`, default `~/.backlog-manager/settings/table-columns.json`.
- Narrow breakpoint: `useNarrow()` (`client/src/hooks/useNarrow.ts`, `(max-width: 700px)`) — never a new `matchMedia` literal.
- Accessible name `Resize {label} column`; `role="separator"`, `aria-orientation="vertical"`, `aria-valuenow` = width.
- Keyboard step 8 px, Shift 32 px; keyboard save 500 ms after the last key; pointer save on `pointerup`; no POST when the width did not change.
- Reset (double-click, Delete, Backspace) is whole-table: POST `widths: null`.
- Handle look: 8 px hit area centred on the cell's right border, full height, `cursor: col-resize`; nothing at rest; 2 px `--ink3` line on hover/drag;
  focus uses the board's focus ring (`outline: 2px solid var(--ink3)` as `styles.css`'s other `:focus-visible` rules).
- Every new component cites its `.claude/DESIGN.md` subsection in a header comment; a shared look lives in `client/src/components/ui/` (`.claude/rules/board.md`).
- Comments: one sentence on why, wrapped at 160 columns.

## Review Focus

1. **Issues table without GitLab** (Delivery undrawn): first drag must still save a full entry (Delivery = 256) and the table width must exclude Delivery.
2. **Snapshot of fractional / oversize / tiny columns** (Mentions `22%`, an auto column on a wide monitor, a Runs min-content column): rounded and clamped,
   so the POST is never a silent 400.
3. **Double-click on a handle**: the two clicks POST nothing; only the reset `null` goes out.
4. **Stored entry missing a key** (a column added later) or naming an unknown table: ignored, CSS layout drawn, no crash.
5. **Two tables saved concurrently**: the server's `apply` keeps the other table's entry.

---

### Task 1: Shared column registry and validation

**Files:**
- Create: `shared/table-columns.ts`
- Test: `test/settings/table-columns-registry.test.ts`

**Interfaces:**
- Produces:
  - `type TableId = 'jira-sessions' | 'jira-issues' | 'jira-mentions' | 'runs-ticks' | 'runs-watchdog'`
  - `interface TableColumn { key: string; label: string; floor: number; defaultWidth?: number }`
  - `const TABLE_COLUMNS: Record<TableId, readonly TableColumn[]>` (ordered as drawn)
  - `type ColumnWidths = Record<string, number>`; `type TableColumnsValue = Partial<Record<TableId, ColumnWidths>>`
  - `const MAX_COLUMN_WIDTH = 1200`
  - `isTableId(value: unknown): value is TableId`
  - `clampWidth(column: TableColumn, px: number): number` — rounds to integer then clamps into `[floor, 1200]`
  - `parseTableColumnsBody(body: unknown): { ok: true; tableId: TableId; widths: ColumnWidths | null } | { ok: false }` — server validation
  - `readEntry(tableId: TableId, raw: unknown): ColumnWidths | null` — client read rule

Registry (key / label / floor / defaultWidth):

| tableId | columns |
|---|---|
| `jira-sessions` | ticket/Ticket, state/State, run/Run, repository/Repository, where/Where, model/Model, context/Context, started/Started, for/For, open/Open floor 192 |
| `jira-issues` | type/Type, status/Status, key/Key, summary/Summary, updated/Updated, delivery/Delivery default 256, session/Session, assignee/Assignee, sprint/Sprint, priority/Priority, run/Run floor 164 |
| `jira-mentions` | key/Key, summary/Summary, asked-by/Asked by, comment/Comment, status/Status, boards/Boards, when/When, actions/Actions floor 132 |
| `runs-ticks` | time/time, outcome/outcome, project/project, did/did, item/item, detail/what happened |
| `runs-watchdog` | time/time, kind/kind, project/project, run/run, detail/what the sweeper did |

All floors not listed are 40.

- [ ] **Step 1: Write failing tests** in `test/settings/table-columns-registry.test.ts`:
  - `parseTableColumnsBody` accepts `{ tableId: 'runs-watchdog', widths: { time: 90, kind: 80, project: 120, run: 70, detail: 400 } }` → ok with those widths.
  - accepts `{ tableId: 'jira-issues', widths: null }` → ok, `widths: null`.
  - rejects each: unknown `tableId: 'nope'`; a missing key (watchdog without `detail`); an extra key `extra: 50`; `time: 39` (below floor);
    `jira-sessions` `open: 191` (below its 192 floor); `detail: 1201`; `time: 90.5`; `time: '90'`; `widths: []`; `widths: {}`; body `null`; body `'x'`.
  - `readEntry('runs-watchdog', full entry)` returns it; with `detail` missing → `null`; with an extra key → the entry without it; `time: 10` → `40`;
    `detail: 5000` → `1200`; raw `null` / `'x'` / `[]` → `null`.
  - `clampWidth` on the 40-floor column: `123.6` → `124`, `12` → `40`, `1500` → `1200`; on `jira-sessions` `open`: `100` → `192`.
  - Every table's keys are unique, and every `defaultWidth` lies in `[floor, 1200]`.
- [ ] **Step 2: Run** `pnpm test:jest test/settings/table-columns-registry.test.ts` — expect FAIL (module missing).
- [ ] **Step 3: Implement** `shared/table-columns.ts` with the interfaces above. `parseTableColumnsBody` requires exactly the registry key set, every value a
  `Number.isInteger` in `[floor, 1200]`. `readEntry` requires every registry key present as a finite number, drops extras, clamps.
- [ ] **Step 4: Run** the test — expect PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(settings): shared table-columns registry and validation`.

### Task 2: Server `table-columns` store and routes

**Files:**
- Modify: `server/src/database/store-importer.ts:3` (`StoreName` gains `'table-columns'`)
- Modify: `server/src/settings/settings.schema.ts:6` (`SettingsId` gains `'table-columns'`; doc comment's store list)
- Modify: `server/src/settings/settings.repository.ts:16-22` (`STORE_OF['table-columns'] = 'table-columns'`)
- Modify: `server/src/settings/timezone-config.util.ts` (add `tableColumnsFile`)
- Create: `server/src/settings/table-columns.repository.ts`, `server/src/settings/table-columns.controller.ts`
- Modify: `server/src/settings/settings.module.ts` (register both)
- Modify: `test/helpers/env.ts:153-160` (pin `BM_TABLE_COLUMNS_FILE` to a temp path, `=` not `||=`, add to the block comment's list)
- Modify: `test/guards/test-mongo.test.ts:21-30` (add `'BM_TABLE_COLUMNS_FILE'`)
- Test: `test/server/table-columns.controller.test.ts` (copy `test/server/timezone.controller.test.ts`'s boot/teardown pattern), `test/server/timezone-config.test.ts` (extend)

**Interfaces:**
- Consumes: Task 1's `parseTableColumnsBody`, `isTableId`, `TableColumnsValue`.
- Produces: `tableColumnsFile(env?: NodeJS.ProcessEnv): string`; `TableColumnsRepository.read(): Promise<TableColumnsValue>`;
  `TableColumnsRepository.writeTable(tableId: TableId, widths: ColumnWidths | null): Promise<TableColumnsValue>`; routes per Global Constraints.

- [ ] **Step 1: Write failing tests:**
  - `timezone-config.test.ts`: `tableColumnsFile({ BM_TABLE_COLUMNS_FILE: '/x/y.json' })` → `/x/y.json`; with `{}` → ends with `.backlog-manager/settings/table-columns.json`.
  - `table-columns.controller.test.ts` (real `AppModule`, test Mongo):
    - GET with no document → 200 `{}`.
    - POST valid `runs-watchdog` entry → 200 whole value containing it; a following GET returns the same.
    - POST `jira-issues` entry, then POST `runs-watchdog` entry → GET holds both (Review Focus 5).
    - POST `{ tableId: 'runs-watchdog', widths: null }` after saving it → entry gone, others kept.
    - POST invalid (missing key) → 400 `{ error: 'invalid table columns' }` and the stored document is unchanged.
    - POST without same-origin headers → refused by the guard exactly as the timezone suite asserts.
    - Mongo down (`withMongoDown`): GET → 200 `{}`; POST → 503 `{ error: 'database unavailable' }`.
    - A stored value that is not an object (seed `'garbage'` via `seedStore`) → GET answers `{}`.
- [ ] **Step 2: Run** `pnpm test:jest test/server/table-columns.controller.test.ts test/server/timezone-config.test.ts test/guards/test-mongo.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.** Repository mirrors `timezone.repository.ts`: registers `settingsImporter({ store: 'table-columns', id: 'table-columns', file: () =>
  tableColumnsFile(), badRule: 'empty', parse: parseJsonObject, model })`. `read()` returns the stored object or `{}` for any non-object.
  `writeTable` calls `settings.update('table-columns', apply)` where `apply` is a pure function of the raw value that copies the other tables' entries and sets
  or deletes this one. Controller GET catches only `DatabaseUnavailableError` → `{}`, logging once per outage (the decoration rule in
  `.claude/rules/database.md`); POST lets every error propagate. Header comments cite the spec and the database rule.
- [ ] **Step 4: Run** the tests — expect PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(settings): table-columns settings store and routes`.

### Task 3: Client API and `TableColumnsProvider`

**Files:**
- Modify: `client/src/lib/settings-api.ts` (add two calls)
- Create: `client/src/hooks/TableColumnsContext.tsx`
- Modify: `client/src/App.tsx:85-106` (mount the provider beside `TimeZoneProvider`)
- Test: `test/settings/table-columns-context.test.tsx` (jsdom, `global.fetch` mocked as `settings-timezone.test.tsx` does)

**Interfaces:**
- Consumes: Task 1's `TableId`, `ColumnWidths`, `TableColumnsValue`, `readEntry`.
- Produces:
  - `fetchTableColumns(): Promise<TableColumnsValue>`; `updateTableColumns(tableId: TableId, widths: ColumnWidths | null): Promise<void>`
  - `TableColumnsProvider({ children })`
  - `useColumnWidths(tableId: TableId): { widths: ColumnWidths | null; save: (widths: ColumnWidths | null) => void }` — `widths` is `readEntry` of the
    local value; `save` updates local state at once and queues the POST.

Rules: GET once on mount (no refetch on focus — a refetch would overwrite a drag in flight); a failed GET leaves `{}`. Saves for one table go out one at a time
in call order (a later save waits for the earlier to settle); the POST answer is discarded; a failed POST keeps local state and `console.error`s. Bare (no
provider) default: `widths: null`, `save` a no-op, never fetches.

- [ ] **Step 1: Write failing tests:**
  - With GET answering `{ 'runs-watchdog': full entry }`, `useColumnWidths('runs-watchdog').widths` equals it after settle; `'jira-issues'` → `null`.
  - GET answering an entry missing a key → `null` (Review Focus 4); GET rejecting → `null`, no throw.
  - `save(w)` → `widths` is `w` immediately; exactly one POST to `/api/settings/table-columns` with body `{ tableId, widths: w }`.
  - Two `save` calls back to back with the first POST held pending → the second POST is not sent until the first resolves, and the bodies arrive in order.
  - A POST answering 503 → `widths` stays the saved value; `console.error` called.
  - No provider: `widths` `null`, `save` sends nothing.
- [ ] **Step 2: Run** `pnpm test:jest test/settings/table-columns-context.test.tsx` — expect FAIL.
- [ ] **Step 3: Implement** per the rules above; `updateTableColumns` uses `sendJson` + `unwrap` like `updateTimeZone`.
- [ ] **Step 4: Run** — expect PASS; existing `test/settings/settings-timezone.test.tsx` still green.
- [ ] **Step 5: Commit** `feat(client): table-columns provider and useColumnWidths`.

### Task 4: `ResizeHandle` primitive and `useResizableTable`

**Files:**
- Create: `client/src/components/ui/ResizeHandle.tsx`, `client/src/hooks/useResizableTable.ts`
- Modify: `client/src/styles.css` (one `.ui-resize-handle` class family, plus `[data-resized]` table rules: `table-layout: fixed`, `min-width: 0`)
- Modify: `.claude/DESIGN.md` (new `### 8.12 Resizable columns` subsection: the look, the rules, the narrow-screen fold; both files cite it)
- Test: `test/ui/resize-handle.test.tsx`, `test/ui/use-resizable-table.test.tsx` (jsdom)

**Interfaces:**
- Consumes: Task 1's registry and `clampWidth`; Task 3's `useColumnWidths`; `useNarrow`.
- Produces:
  - `ResizeHandle({ label, width, onResize, onCommit, onReset })` — `onResize(px)` during a drag or per key, `onCommit()` on `pointerup` / 500 ms after the
    last key, `onReset()` on double-click / Delete / Backspace.
  - `useResizableTable(tableId: TableId, drawn: readonly string[]): { tableProps: { ref; style?; 'data-resized'?: '' }; headerProps(key: string): { 'data-col': string; style? }; handle(key: string): ReactNode | null }`
    — `drawn` is the column keys rendered now (Issues passes it without `delivery` when there is no GitLab).

Rules (spec "Layout of a resized table", "Resizing", "Saving"):
- Applied entry (not narrow, `widths !== null`): every drawn `<th>` gets `style.width` px, the table `style.width` = sum over drawn keys only, `data-resized`.
- No entry or narrow: no styles, no `data-resized`; `handle()` returns `null` when narrow.
- `handle(key)` is `null` for the last drawn key.
- First drag with no entry: measure each drawn `<th>` (`getBoundingClientRect().width` via `[data-col]` under the table ref), `clampWidth` each, fill every
  undrawn registry key with its `defaultWidth` (or its floor when it has none), then apply the drag delta to the dragged column only.
- During drag/keys the width lives in local state; `onCommit` calls `save` only if the final width differs from the width at drag/key start.
- `onReset` cancels a pending keyboard commit and calls `save(null)`.

- [ ] **Step 1: Write failing tests:**
  - `resize-handle.test.tsx`: has role `separator`, name `Resize Ticket column`, `aria-valuenow` = width; ArrowRight → `onResize(width + 8)`, Shift+ArrowLeft →
    `onResize(width - 32)`; `onCommit` fires once 500 ms after the last of three keys (fake timers), not before; double-click → `onReset` and no `onCommit`;
    Delete and Backspace → `onReset`; pointerdown at x=100, pointermove to x=130, pointerup → `onResize(width + 30)` then `onCommit` once.
  - `use-resizable-table.test.tsx` (harness table under `TableColumnsProvider`, fetch mocked, `getBoundingClientRect` stubbed per `[data-col]`):
    - No entry: no `data-resized`, no inline widths.
    - `jira-issues` with `drawn` lacking `delivery`, stubbed widths incl. `summary` 333.4 and `type` 12: dragging `status` by +20 POSTs a full entry with
      `delivery: 256`, `summary: 333`, `type: 40`, `status` = measured + 20; table width = sum excluding delivery (Review Focus 1, 2).
    - `jira-mentions` stubbed `summary` 1500 → POSTed `summary: 1200`.
    - Pointer down/up without movement → no POST; double-click → only one POST, body `widths: null` (Review Focus 3).
    - `useNarrow` true (stub `matchMedia`): with a stored entry → no inline widths, `handle()` null.
    - Last drawn column has no handle.
- [ ] **Step 2: Run** `pnpm test:jest test/ui/resize-handle.test.tsx test/ui/use-resizable-table.test.tsx` — expect FAIL.
- [ ] **Step 3: Implement** the component, hook, CSS and DESIGN.md subsection.
- [ ] **Step 4: Run** — expect PASS; `pnpm test:jest test/guards` green (design guards cover new CSS: no sub-11 px sizes, no uppercase).
- [ ] **Step 5: Commit** `feat(ui): ResizeHandle and useResizableTable`.

### Task 5: Wire the three Jira tables

**Files:**
- Modify: `client/src/components/jira/JiraSessionList.tsx:211-225`, `client/src/components/jira/JiraIssueList.tsx:157-175`,
  `client/src/components/jira/JiraMentionList.tsx:60-71`
- Modify: `client/src/styles.css` near `1906-1913` and `1997-2006`: `.jira-list-scroll` / `.jira-issues-scroll` get `overflow-x: auto` whenever their table has
  `data-resized` (e.g. `:has(> table[data-resized])` or a `data-resized` mirrored on the scroll box — implementer's choice, outside the container queries).
- Test: extend the existing suites for each list under `test/jira/` (grep for the component name) with one case each.

**Interfaces:**
- Consumes: Task 4's `useResizableTable`.

- [ ] **Step 1: Write failing tests** (one per table): with a stored entry for the table, the first `<th>` has the stored inline width and a
  `Resize {label} column` separator; the last `<th>` has none. Issues without GitLab: no `delivery` header, table width excludes 256.
- [ ] **Step 2: Run** the three suites — expect FAIL on the new cases only.
- [ ] **Step 3: Implement**: spread `tableProps` on `<table>`, `headerProps(key)` on each `<th>` (keys from Task 1's registry), render `handle(key)` inside it;
  `<th>` needs `position: relative` for the handle (in the `.ui-resize-handle` rules from Task 4 if not already).
- [ ] **Step 4: Run** the full Jira test directory — expect PASS.
- [ ] **Step 5: Commit** `feat(jira): resizable columns on Sessions, Issues and Mentions tables`.

### Task 6: Wire the two Runs tables

**Files:**
- Modify: `client/src/components/runs/TickMonitor.tsx:172-181`, `client/src/components/runs/WatchdogMonitor.tsx:487-495`
- Modify: `client/src/styles.css` near `3113-3131`: under `.watchdog-table[data-resized]`, `th` and non-detail `td` get `overflow: hidden; text-overflow: ellipsis`;
  `td.watchdog-table-detail` keeps wrapping.
- Test: extend the existing TickMonitor / WatchdogMonitor suites under `test/runs/` or `test/watchdog/` (grep) with one case each.

- [ ] **Step 1: Write failing tests**: with a stored entry, `<th>`s carry the inline widths and the table has `data-resized`; `detail` has no handle (last).
- [ ] **Step 2: Run** — expect FAIL on the new cases.
- [ ] **Step 3: Implement** as Task 5.
- [ ] **Step 4: Run** `pnpm test` (all suites) — expect PASS; `pnpm typecheck` and `pnpm build` clean.
- [ ] **Step 5: Commit** `feat(runs): resizable columns on Ticks and Watchdog tables`.

### Task 7: `/ui-verify`

- [ ] Run `/ui-verify` against the spec (no mocks exist; the spec's "Layout of a resized table", "Look" and "Narrow screens" sections are the reference) on all
  five tables: at 1440 px drag a column on each, reload, confirm the width holds; confirm the box scrolls sideways and the page does not; confirm Runs cells
  ellipsise when narrowed; at 375 px confirm no handles and the CSS layout. Fix defects on the branch; commit `fix(ui): <defect>` per fix.
