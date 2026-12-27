import { useCallback, useState } from 'react';

import { useMountedRef } from './useMountedRef';
import { useRefreshing } from './useRefreshing';
import { dispatchResolveParked, fetchResolveParked } from '../lib/resolve-parked-api';
import type { ResolveParkedRequest, ResolveParkedRun } from '../../../shared/types';

/** With no session at work only a run that ends, an issue that closes or a pull request that opens changes the answer, and the server hears of those by the minute. */
export const RESOLVE_PARKED_POLL_MS = 60_000;
/** While one works: soon enough that "3 questions are waiting for you" is news, and the read is files on this machine. */
export const RESOLVE_PARKED_LIVE_POLL_MS = 5_000;

/**
 * This machine's ended runs with parked items, and the press that starts a session on one (.claude/DESIGN.md §8.4.1). Called once, by `RunsView`: one read
 * feeds the detail's block and every history row's marker, so the two cannot show two different moments.
 *
 * It polls for as long as the page is mounted, because a session can be started from another tab or typed by hand, and nothing else here would hear of it. A
 * failed read keeps the last answer, as `useOrchestratorArchive` does and for its reason: there is nothing to draw an error on.
 *
 * `resolve` settles only after the page has been read again, on both paths. On success that read is what turns the button into `Open session`, so settling
 * earlier would show the old button for a moment and invite a second press. A failure can mean the session is up all the same (#877), and the server is what knows.
 */
export function useResolveParked(): { runs: ResolveParkedRun[]; resolve: (req: ResolveParkedRequest) => Promise<void> } {
  const [runs, setRuns] = useState<ResolveParkedRun[]>([]);
  const mountedRef = useMountedRef();

  const load = useCallback(
    (signal: AbortSignal) =>
      fetchResolveParked(signal)
        .then((payload) => {
          if (mountedRef.current) setRuns(payload.runs);
        })
        .catch(() => {}),
    [mountedRef]
  );

  const live = runs.some((run) => run.live !== null);
  const refresh = useRefreshing(load, { armed: true, intervalMs: live ? RESOLVE_PARKED_LIVE_POLL_MS : RESOLVE_PARKED_POLL_MS });

  const resolve = useCallback(
    async (req: ResolveParkedRequest): Promise<void> => {
      try {
        await dispatchResolveParked(req);
      } finally {
        await refresh();
      }
    },
    [refresh]
  );

  return { runs, resolve };
}
