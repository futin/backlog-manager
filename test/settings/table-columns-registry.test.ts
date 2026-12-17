import { MAX_COLUMN_WIDTH, TABLE_COLUMNS, clampWidth, isTableId, parseTableColumnsBody, readEntry } from '../../shared/table-columns';
import type { TableColumn } from '../../shared/table-columns';

/** The registry is the one list of resizable columns both the server's validation and the client's read rule judge a stored width against. */
const column = (tableId: keyof typeof TABLE_COLUMNS, key: string): TableColumn => {
  const found = TABLE_COLUMNS[tableId].find(candidate => candidate.key === key);
  if (!found) throw new Error(`no column ${tableId}/${key}`);
  return found;
};

const watchdogWidths = { time: 90, kind: 80, project: 120, run: 70, detail: 400 };

describe('parseTableColumnsBody', () => {
  it('accepts a full entry', () => {
    expect(parseTableColumnsBody({ tableId: 'runs-watchdog', widths: watchdogWidths })).toEqual({ ok: true, tableId: 'runs-watchdog', widths: watchdogWidths });
  });

  it('accepts null widths as a reset', () => {
    expect(parseTableColumnsBody({ tableId: 'jira-issues', widths: null })).toEqual({ ok: true, tableId: 'jira-issues', widths: null });
  });

  const { detail: _omitted, ...withoutDetail } = watchdogWidths;
  const sessionsWidths = Object.fromEntries(TABLE_COLUMNS['jira-sessions'].map(col => [col.key, 200]));
  it.each([
    ['an unknown tableId', { tableId: 'nope', widths: watchdogWidths }],
    ['a missing key', { tableId: 'runs-watchdog', widths: withoutDetail }],
    ['an extra key', { tableId: 'runs-watchdog', widths: { ...watchdogWidths, extra: 50 } }],
    ['a width below the default floor', { tableId: 'runs-watchdog', widths: { ...watchdogWidths, time: 39 } }],
    ['a width below a raised floor', { tableId: 'jira-sessions', widths: { ...sessionsWidths, open: 191 } }],
    ['a width above the maximum', { tableId: 'runs-watchdog', widths: { ...watchdogWidths, detail: 1201 } }],
    ['a fractional width', { tableId: 'runs-watchdog', widths: { ...watchdogWidths, time: 90.5 } }],
    ['a string width', { tableId: 'runs-watchdog', widths: { ...watchdogWidths, time: '90' } }],
    ['an array of widths', { tableId: 'runs-watchdog', widths: [] }],
    ['empty widths', { tableId: 'runs-watchdog', widths: {} }],
    ['a null body', null],
    ['a string body', 'x']
  ])('rejects %s', (_name, body) => {
    expect(parseTableColumnsBody(body)).toEqual({ ok: false });
  });
});

describe('readEntry', () => {
  it('returns a full entry', () => {
    expect(readEntry('runs-watchdog', watchdogWidths)).toEqual(watchdogWidths);
  });

  it('returns null when a column is missing', () => {
    const { detail: _omitted, ...withoutDetail } = watchdogWidths;
    expect(readEntry('runs-watchdog', withoutDetail)).toBeNull();
  });

  it('drops an extra key', () => {
    expect(readEntry('runs-watchdog', { ...watchdogWidths, extra: 50 })).toEqual(watchdogWidths);
  });

  it('clamps out-of-range widths', () => {
    expect(readEntry('runs-watchdog', { ...watchdogWidths, time: 10, detail: 5000 })).toEqual({ ...watchdogWidths, time: 40, detail: 1200 });
  });

  it.each([null, 'x', []])('returns null for %j', raw => {
    expect(readEntry('runs-watchdog', raw)).toBeNull();
  });
});

describe('clampWidth', () => {
  it('rounds then clamps to the floor and the maximum', () => {
    const time = column('runs-watchdog', 'time');
    expect(clampWidth(time, 123.6)).toBe(124);
    expect(clampWidth(time, 12)).toBe(40);
    expect(clampWidth(time, 1500)).toBe(MAX_COLUMN_WIDTH);
  });

  it('honours a raised floor', () => {
    expect(clampWidth(column('jira-sessions', 'open'), 100)).toBe(192);
  });
});

describe('TABLE_COLUMNS', () => {
  it.each(Object.entries(TABLE_COLUMNS))('%s has unique keys and defaults inside its floor and the maximum', (tableId, columns) => {
    expect(isTableId(tableId)).toBe(true);
    expect(new Set(columns.map(col => col.key)).size).toBe(columns.length);
    for (const col of columns) {
      if (col.defaultWidth !== undefined) {
        expect(col.defaultWidth).toBeGreaterThanOrEqual(col.floor);
        expect(col.defaultWidth).toBeLessThanOrEqual(MAX_COLUMN_WIDTH);
      }
    }
  });

  it('rejects a non-table id', () => {
    expect(isTableId('nope')).toBe(false);
    expect(isTableId(3)).toBe(false);
  });
});
