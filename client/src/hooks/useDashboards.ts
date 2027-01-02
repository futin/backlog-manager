import { useCallback, useEffect, useState } from 'react';

import { fetchDashboards } from '../lib/dashboards';
import { useCoalescedPoll } from './useCoalescedFetch';
import { useMountedRef } from './useMountedRef';
import { FIRST_READ_RETRY_MS, withFirstReadRetry } from './useRefreshing';
import type { DashboardsView } from '../../../shared/types';

/**
 * The configured dashboards, read on mount (spec "Settings card"): what the Settings card draws and what `machineLabelByHost` names a remote run from. Once a
 * view is held there is no polling and no focus trigger, unlike `useTicks` — the file changes only when a person edits it, and every write answers the whole
 * view, so a page that makes one draws the write's answer rather than waiting on a clock. A burst of `useRefreshing`'s focus reads would cost a request per tab
 * switch to learn what the person who just came back already knows.
 *
 * A failed read leaves `view` as it was — the last good one stays on screen — and says why in `error`, which the next good read clears. With no view held yet
 * the read is asked again until one lands (`withFirstReadRetry`, #1142), since the page promises to fill in. `refresh` never rejects: its failure is `error`,
 * and the caller has nothing to catch.
 *
 * The hook holds the only view, a write's answer included (#1142). `install` puts that answer in and retires the reads asked before it, so a slow one cannot
 * draw the old view over the saved one. `reread` is for a write nobody answered cleanly, which may have landed: it settles with the first read asked AFTER the
 * write, and if that one fails the clock keeps asking until one succeeds, because the view on screen may be wrong.
 */
export function useDashboards(): {
  view: DashboardsView | null;
  error: string | null;
  refresh: () => Promise<void>;
  install: (view: DashboardsView) => void;
  reread: () => Promise<void>;
} {
  const [view, setView] = useState<DashboardsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A doubtful write has left the view in question, and no read asked since has succeeded.
  const [owed, setOwed] = useState(false);
  const mountedRef = useMountedRef();

  // `signal` is the poller's deadline (#758): a read that never answers is aborted and lands in the catch below.
  const load = async (signal: AbortSignal, isCurrent: () => boolean): Promise<void> => {
    try {
      const fresh = await fetchDashboards(signal);
      if (!mountedRef.current || !isCurrent()) return;
      setView(fresh);
      setError(null);
      setOwed(false);
    } catch (e) {
      if (mountedRef.current && isCurrent()) setError(e instanceof Error ? e.message : 'failed to load dashboards');
    }
  };
  const { trigger: refresh, supersede } = useCoalescedPoll(
    load,
    withFirstReadRetry(view === null && error !== null, { armed: owed, intervalMs: FIRST_READ_RETRY_MS })
  );

  const install = useCallback(
    (fresh: DashboardsView): void => {
      supersede();
      setView(fresh);
      setError(null);
      setOwed(false);
    },
    [supersede]
  );
  const reread = useCallback((): Promise<void> => {
    supersede();
    setOwed(true);
    return refresh();
  }, [supersede, refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { view, error, refresh, install, reread };
}
