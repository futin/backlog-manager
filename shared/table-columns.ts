/**
 * table-columns.ts — the resizable columns of every board table, written once for both sides.
 *
 * The server validates a saved width set against this registry and the client reads a stored one through it, so a column added or renamed here changes both
 * at once; like `shared/agent.ts` it is pure — no I/O, no DOM. The registry's order is the order the columns are drawn in. A column's floor is the least
 * width its header and content stay legible at, so neither a drag nor a stored value can go under it.
 */

import type { Unchecked } from './types';

export type TableId = 'jira-sessions' | 'jira-issues' | 'jira-mentions' | 'runs-ticks' | 'runs-watchdog';

export interface TableColumn {
  key: string;
  label: string;
  /** The least width, in px, the column can be dragged or stored at. */
  floor: number;
  /** The width the table gives the column before anyone resizes it; absent means the browser's own auto layout decides. */
  defaultWidth?: number;
}

export type ColumnWidths = Record<string, number>;

export type TableColumnsValue = Partial<Record<TableId, ColumnWidths>>;

/** `POST /api/settings/table-columns`'s body: one table's whole width set, or `null` to reset it. */
export interface TableColumnsWrite {
  tableId: TableId;
  widths: ColumnWidths | null;
}

/** The widest a column can be, so a stray drag or a hand-edited value cannot push a table off any screen. */
export const MAX_COLUMN_WIDTH = 1200;

const DEFAULT_FLOOR = 40;

const column = (key: string, label: string, floor = DEFAULT_FLOOR, defaultWidth?: number): TableColumn => ({
  key,
  label,
  floor,
  ...(defaultWidth === undefined ? {} : { defaultWidth })
});

export const TABLE_COLUMNS: Record<TableId, readonly TableColumn[]> = {
  'jira-sessions': [
    column('ticket', 'Ticket'),
    column('state', 'State'),
    column('run', 'Run'),
    column('repository', 'Repository'),
    column('where', 'Where'),
    column('model', 'Model'),
    column('context', 'Context'),
    column('started', 'Started'),
    column('for', 'For'),
    column('open', 'Open', 192)
  ],
  'jira-issues': [
    column('type', 'Type'),
    column('status', 'Status'),
    column('key', 'Key'),
    column('summary', 'Summary'),
    column('updated', 'Updated'),
    column('delivery', 'Delivery', DEFAULT_FLOOR, 256),
    column('session', 'Session'),
    column('assignee', 'Assignee'),
    column('sprint', 'Sprint'),
    column('priority', 'Priority'),
    column('run', 'Run', 164)
  ],
  'jira-mentions': [
    column('key', 'Key'),
    column('summary', 'Summary'),
    column('asked-by', 'Asked by'),
    column('comment', 'Comment'),
    column('status', 'Status'),
    column('boards', 'Boards'),
    column('when', 'When'),
    column('actions', 'Actions', 132)
  ],
  'runs-ticks': [
    column('time', 'time'),
    column('outcome', 'outcome'),
    column('project', 'project'),
    column('did', 'did'),
    column('item', 'item'),
    column('detail', 'what happened')
  ],
  'runs-watchdog': [
    column('time', 'time'),
    column('kind', 'kind'),
    column('project', 'project'),
    column('run', 'run'),
    column('detail', 'what the sweeper did')
  ]
};

export function isTableId(value: unknown): value is TableId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TABLE_COLUMNS, value);
}

/** Rounds first so a fractional drag lands on a whole pixel, then holds the result inside the column's range. */
export function clampWidth(tableColumn: TableColumn, px: number): number {
  return Math.min(MAX_COLUMN_WIDTH, Math.max(tableColumn.floor, Math.round(px)));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The server's rule for a save: exactly the registry's key set, every width a whole number inside its column's range. `widths: null` is a reset. Strict,
 * where `readEntry` is forgiving — a bad write is refused, a bad stored value is repaired.
 */
export function parseTableColumnsBody(body: unknown): { ok: true; tableId: TableId; widths: ColumnWidths | null } | { ok: false } {
  if (!isPlainRecord(body)) return { ok: false };
  const { tableId, widths } = body as Unchecked<TableColumnsWrite>;
  if (!isTableId(tableId)) return { ok: false };
  if (widths === null) return { ok: true, tableId, widths: null };
  if (!isPlainRecord(widths)) return { ok: false };
  const columns = TABLE_COLUMNS[tableId];
  if (Object.keys(widths).length !== columns.length) return { ok: false };
  const parsed: ColumnWidths = {};
  for (const tableColumn of columns) {
    const width = widths[tableColumn.key];
    if (typeof width !== 'number' || !Number.isInteger(width) || width < tableColumn.floor || width > MAX_COLUMN_WIDTH) return { ok: false };
    parsed[tableColumn.key] = width;
  }
  return { ok: true, tableId, widths: parsed };
}

/**
 * The client's rule for a stored entry: every registry key must be present as a finite number or the whole entry is dropped (a half-saved set would draw a
 * lopsided table); keys the registry no longer has are ignored and out-of-range widths are clamped.
 */
export function readEntry(tableId: TableId, raw: unknown): ColumnWidths | null {
  if (!isPlainRecord(raw)) return null;
  const entry: ColumnWidths = {};
  for (const tableColumn of TABLE_COLUMNS[tableId]) {
    const width = raw[tableColumn.key];
    if (typeof width !== 'number' || !Number.isFinite(width)) return null;
    entry[tableColumn.key] = clampWidth(tableColumn, width);
  }
  return entry;
}
