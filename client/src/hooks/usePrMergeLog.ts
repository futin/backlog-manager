import { useState } from 'react';

import { useMountedRef } from './useMountedRef';
import { PRS_POLL_MS } from './usePullRequests';
import { useRefreshing } from './useRefreshing';
import { fetchPrMergeLog } from '../lib/pr-merge';
import type { PrMergeLogPayload } from '../../../shared/types';

/** The log's last answer, and why the newest read failed, if it did. `log` outlives a failed read. */
export interface PrMergeLogRead {
  log: PrMergeLogPayload | null;
  error: string | null;
}

/**
 * `GET /api/pr-merge/log`, for as long as its caller is mounted and no longer: only the open modal calls this, so the whole log is never part of a poll. On
 * mount, on focus, and on the PR poll's interval, so an entry written while the modal is open joins it.
 */
export function usePrMergeLog(): PrMergeLogRead {
  const [read, setRead] = useState<PrMergeLogRead>({ log: null, error: null });
  const mounted = useMountedRef();
  useRefreshing(
    async (signal) => {
      try {
        const log = await fetchPrMergeLog(signal);
        if (mounted.current) setRead({ log, error: null });
      } catch (e) {
        if (mounted.current) setRead((prev) => ({ log: prev.log, error: e instanceof Error ? e.message : String(e) }));
      }
    },
    { armed: true, intervalMs: PRS_POLL_MS }
  );
  return read;
}
