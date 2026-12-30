import { createElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';

import { ResizeHandle } from '../components/ui/ResizeHandle';
import { clampWidth, TABLE_COLUMNS, type ColumnWidths, type TableColumn, type TableId } from '../../../shared/table-columns';
import { useColumnWidths } from './TableColumnsContext';
import { useNarrow } from './useNarrow';

/**
 * useResizableTable — everything a board table needs to draw resizable columns (.claude/DESIGN.md §8.12): props for the `<table>` and for each `<th>`, and
 * the `ResizeHandle` each header carries.
 *
 * A table with an applied entry is laid out from that entry alone — `table-layout: fixed`, every drawn header but the last at its px width and the table at
 * their sum, never narrower than its box (the last column takes any slack) —
 * because the five tables' own CSS widths differ in kind (fixed with an auto column, `22%`, fully auto) and none of them can be trusted to honour a saved
 * width. Those three go inline rather than under `[data-resized]` in the sheet: `.jira-issues-scroll[data-delivery] .jira-issues-table` sets a `min-width`
 * that would out-rank a plain attribute selector. With no entry, or on a narrow screen, the hook adds nothing and the table draws its CSS layout.
 *
 * The first touch of a table with no entry snapshots every drawn header's rendered width, so the dragged column starts from what is on screen and the others
 * stay put; a column not drawn now (Issues' Delivery without GitLab) takes its default, since a saved entry must hold every registry key. That snapshot is a
 * local draft until the drag or key run ends, and is saved only if a width moved — a press that changed nothing leaves the table with no entry at all.
 */
export interface ResizableTable {
  tableProps: { ref: RefObject<HTMLTableElement | null>; style?: CSSProperties; 'data-resized'?: '' };
  headerProps: (key: string) => { 'data-col': string; 'aria-label'?: string; style?: CSSProperties };
  handle: (key: string) => ReactNode | null;
}

/** A width that could not be measured (nothing laid out yet, or a column not drawn) falls back to the column's own default, else its floor. */
function fallbackWidth(tableColumn: TableColumn): number {
  return tableColumn.defaultWidth ?? tableColumn.floor;
}

function widthOrFallback(tableColumn: TableColumn, measured: number | undefined): number {
  return measured !== undefined && Number.isFinite(measured) && measured > 0 ? clampWidth(tableColumn, measured) : fallbackWidth(tableColumn);
}

function measureHeaders(table: HTMLTableElement | null): Record<string, number> {
  const measured: Record<string, number> = {};
  if (!table) return measured;
  for (const cell of table.querySelectorAll<HTMLElement>('[data-col]')) {
    const key = cell.getAttribute('data-col') as string;
    if (!(key in measured)) measured[key] = cell.getBoundingClientRect().width;
  }
  return measured;
}

function sameWidths(left: Record<string, number>, right: Record<string, number>): boolean {
  const leftKeys = Object.keys(left);
  return leftKeys.length === Object.keys(right).length && leftKeys.every((key) => left[key] === right[key]);
}

export function useResizableTable(tableId: TableId, drawn: readonly string[]): ResizableTable {
  const { widths, save } = useColumnWidths(tableId);
  const narrow = useNarrow();
  const tableRef = useRef<HTMLTableElement>(null);
  const [draft, setDraft] = useState<ColumnWidths | null>(null);
  // The draft's source of truth: a key run can fire several resizes before React renders, and each must build on the last.
  const draftRef = useRef<ColumnWidths | null>(null);
  const startRef = useRef<ColumnWidths | null>(null);
  const [measured, setMeasured] = useState<Record<string, number>>({});

  const columns = TABLE_COLUMNS[tableId];
  const applied = narrow ? null : (draft ?? widths);
  const isMeasuring = !narrow && applied === null;

  // Kept current so a handle's resting width — the start of its first key press or drag — is the width on screen, not one from an earlier layout.
  const remeasure = useCallback(() => {
    const next = measureHeaders(tableRef.current);
    setMeasured((current) => (sameWidths(current, next) ? current : next));
  }, []);
  useLayoutEffect(() => {
    if (isMeasuring) remeasure();
  });
  useEffect(() => {
    if (!isMeasuring) return;
    window.addEventListener('resize', remeasure);
    return () => window.removeEventListener('resize', remeasure);
  }, [isMeasuring, remeasure]);

  const snapshot = (): ColumnWidths => {
    const rendered = measureHeaders(tableRef.current);
    return Object.fromEntries(
      columns.map((tableColumn) => [tableColumn.key, widthOrFallback(tableColumn, drawn.includes(tableColumn.key) ? rendered[tableColumn.key] : undefined)])
    );
  };

  const resize = (tableColumn: TableColumn, px: number) => {
    if (draftRef.current === null) {
      startRef.current = widths ?? snapshot();
      draftRef.current = startRef.current;
    }
    const next = { ...draftRef.current, [tableColumn.key]: clampWidth(tableColumn, px) };
    draftRef.current = next;
    setDraft(next);
  };

  const dropDraft = () => {
    draftRef.current = null;
    startRef.current = null;
    setDraft(null);
  };

  const commit = () => {
    const finished = draftRef.current;
    const start = startRef.current;
    dropDraft();
    if (finished && start && !sameWidths(finished, start)) save(finished);
  };

  const reset = () => {
    dropDraft();
    save(null);
  };

  const drawnColumns = columns.filter((tableColumn) => drawn.includes(tableColumn.key));
  const lastDrawnKey = drawn[drawn.length - 1];

  // `minWidth: '100%'` replaces the CSS `min-width` (0 would do that too) and keeps a table whose widths sum to less than its box from stopping short of
  // the box's right edge, its rows and header ending in mid-sheet on a wide screen. The leftover goes to the last drawn column, the one that carries no
  // handle: headerProps gives it `width: auto`, and under `table-layout: fixed` an auto column takes what the table's width leaves. While the sum
  // is at least the box, the table is the sum and that remainder is the column's own saved width, so nothing moves; every column a person can drag still
  // draws at exactly the width its handle reports. The last columns are the Jira tables' right-aligned action cells and the Runs tables' wrapping detail.
  // Measured on the live Issues list (2026-12-17): saved widths summing to 2326 px in a wider box left the rows and header short of the sheet's edge.
  const tableProps: ResizableTable['tableProps'] = applied
    ? {
        ref: tableRef,
        style: { tableLayout: 'fixed', width: drawnColumns.reduce((sum, tableColumn) => sum + applied[tableColumn.key], 0), minWidth: '100%' },
        'data-resized': ''
      }
    : { ref: tableRef };

  // The separator inside the header would otherwise join its own name ("Ticket Resize Ticket column") into the header's accessible name.
  const headerProps = (key: string) => {
    const label = columns.find((tableColumn) => tableColumn.key === key)?.label;
    const base = { 'data-col': key, ...(label === undefined ? {} : { 'aria-label': label }) };
    if (!applied || !(key in applied)) return base;
    // `auto`, not no width: the sheet sizes every table's last column (Run 164, Open 192, Actions 132), and that rule would otherwise stand.
    return { ...base, style: { width: key === lastDrawnKey ? 'auto' : applied[key] } };
  };

  const handle = (key: string): ReactNode | null => {
    const tableColumn = drawnColumns.find((candidate) => candidate.key === key);
    if (narrow || !tableColumn || key === lastDrawnKey) return null;
    return createElement(ResizeHandle, {
      label: tableColumn.label,
      width: applied ? applied[key] : widthOrFallback(tableColumn, measured[key]),
      onResize: (px: number) => resize(tableColumn, px),
      onCommit: commit,
      onReset: reset
    });
  };

  return { tableProps, headerProps, handle };
}
