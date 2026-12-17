import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { fetchTableColumns, updateTableColumns } from '../lib/settings-api';
import { readEntry, type ColumnWidths, type TableColumnsValue, type TableId } from '../../../shared/table-columns';
import { useMountedRef } from './useMountedRef';

/**
 * The board's saved column widths, read once in the shell and handed to every resizable table through `useColumnWidths`.
 *
 * One GET on mount and never again: unlike the time zone there is no focus refetch, because a refetch landing mid-drag would overwrite the widths the
 * person is dragging. A failed GET leaves `{}`, so every table draws its defaults. A table saved before the GET answers keeps its own value — the late answer
 * fills only the tables nobody has touched.
 *
 * `save` updates local state at once and queues the POST. Saves for one table go out one at a time, in call order, so two quick drags cannot reach the file
 * out of order; the POST's answer is discarded and a failed one only logs — the widths on screen stay what the person set.
 *
 * The default value — no provider mounted — is `null` widths and a `save` that does nothing and never fetches, so every suite that renders a table bare is
 * untouched.
 */
export interface ColumnWidthsState {
  widths: ColumnWidths | null;
  save: (widths: ColumnWidths | null) => void;
}

interface TableColumnsState {
  value: TableColumnsValue;
  save: (tableId: TableId, widths: ColumnWidths | null) => void;
}

const BARE: TableColumnsState = { value: {}, save: () => {} };

const TableColumnsContext = createContext<TableColumnsState>(BARE);

export function TableColumnsProvider({ children }: { children: ReactNode }) {
  const [value, setValue] = useState<TableColumnsValue>({});
  const mountedRef = useMountedRef();
  const savedTablesRef = useRef(new Set<TableId>());
  const queuesRef = useRef(new Map<TableId, Promise<void>>());

  useEffect(() => {
    fetchTableColumns().then(
      (fetched) => {
        if (!mountedRef.current) return;
        setValue((current) => {
          const next = { ...fetched };
          for (const tableId of savedTablesRef.current) {
            if (current[tableId] === undefined) delete next[tableId];
            else next[tableId] = current[tableId];
          }
          return next;
        });
      },
      () => {
        // Nothing stored is the same picture as nothing readable: the tables draw their defaults.
      }
    );
  }, [mountedRef]);

  const save = useCallback((tableId: TableId, widths: ColumnWidths | null) => {
    savedTablesRef.current.add(tableId);
    setValue((current) => {
      const next = { ...current };
      if (widths === null) delete next[tableId];
      else next[tableId] = widths;
      return next;
    });
    const previous = queuesRef.current.get(tableId) ?? Promise.resolve();
    const queued = previous.then(() =>
      updateTableColumns(tableId, widths).catch((error: unknown) => {
        console.error(`could not save ${tableId} column widths`, error);
      })
    );
    queuesRef.current.set(tableId, queued);
  }, []);

  const state = useMemo<TableColumnsState>(() => ({ value, save }), [value, save]);
  return <TableColumnsContext.Provider value={state}>{children}</TableColumnsContext.Provider>;
}

export function useColumnWidths(tableId: TableId): ColumnWidthsState {
  const { value, save } = useContext(TableColumnsContext);
  const widths = useMemo(() => readEntry(tableId, value[tableId]), [tableId, value]);
  const saveForTable = useCallback((next: ColumnWidths | null) => save(tableId, next), [save, tableId]);
  return useMemo(() => ({ widths, save: saveForTable }), [widths, saveForTable]);
}
