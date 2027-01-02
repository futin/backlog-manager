import { useCallback, useState } from 'react';

import { fetchAgentsStatus } from '../lib/agents';
import { useMountedRef } from './useMountedRef';
import { useRefreshing } from './useRefreshing';
import type { AgentsStatus } from '../../../shared/types';

/**
 * How long after a FAILED read settles the next is asked (#864). Nothing on the page announces that the API is back — a laptop that woke before its network
 * did gets one focus event, and that read is the one that failed — so without a timer the hook would wait for the next blur and focus. 15 s, the same number
 * as `BOARD_TRACKER_POLL_MS` (useBoard.ts), the app's other "something may move without an event here" poll. Only a failure arms it: a healthy status has
 * no timer. ANY failed read, so more than `withFirstReadRetry` (`useRefreshing.ts`), the rule of the hooks that retry a first read alone.
 */
const AGENTS_RETRY_MS = 15_000;

/** What a failed read resolves to, and what the state reads when no read has ever succeeded: an environment-level block, so nothing offers a dispatch. */
const OFF: AgentsStatus = {
  enabled: false,
  reachable: false,
  remoteAnswer: false,
  spawnAvailable: false,
  spawnMaxPermission: null,
  projectPaths: []
};

/**
 * The dispatch status, on mount and on window focus (`useRefreshing`, whose
 * header carries why): what changes it — a dashboard started, a session opened
 * in another repo — happens outside this tab, and the server's project-map
 * cache means a focus refetch is nearly free.
 *
 * #864: a failed read never replaces a status the server did send. It says our own API did not answer, nothing about the dashboard, and overwriting the
 * good answer with "off" made every dispatch control vanish until the next focus. So a control the held status enables stays enabled through an outage, and a
 * click on it acts with no re-ask (the board's chips open their sheet). That is safe because nothing starts without the server, which checks again when a
 * dispatch or a run is started, and refuses it there. While the last read failed, the hook asks again every `AGENTS_RETRY_MS`.
 *
 * #277: never two requests in flight FROM ONE HOOK INSTANCE. Focus storms and
 * explicit `reload`s each used to start their own `/api/agents/status` (the
 * duplicate pending requests seen when the server stalled); now a trigger that
 * lands mid-flight queues exactly ONE follow-up behind it
 * (`useRefreshing` → `useCoalescedFetch`), so the answer a late caller gets was requested after
 * it asked. The coalescing is per instance, not per page: two components that
 * each call `useAgents` still each hold their own poller.
 *
 * `null` means "not answered yet". Callers render no button in that state
 * rather than a disabled one, so a board load does not flash a dead control.
 *
 * bug-13: `reload` RESOLVES to the status it fetched rather than returning
 * void. The setState it also performs is enough for every caller that only
 * wants the board to re-render with a newer answer — but not for the one that
 * has to act on that answer inside the handler that asked for it
 * (`DispatchButton`, deciding whether a click on a project-visibility block
 * may open the sheet after all). That state lands on a later render, which is
 * one render too late for the click that provoked it, so the answer is handed
 * back directly as well. A caller that asks while a request is in flight is
 * handed the follow-up's answer — the same promise as every other caller that
 * asked during that flight.
 */
export function useAgents(): { status: AgentsStatus | null; reload: () => Promise<AgentsStatus> } {
  const [status, setStatus] = useState<AgentsStatus | null>(null);
  // The last read failed: the only thing that arms the retry timer.
  const [failed, setFailed] = useState(false);

  const mounted = useMountedRef();

  // `signal` is the poller's deadline (#758): a read that never answers is aborted and lands in the catch below.
  const load = useCallback(
    (signal: AbortSignal) =>
      fetchAgentsStatus(signal)
        .then((fresh) => {
          if (mounted.current) {
            setStatus(fresh);
            setFailed(false);
          }
          return fresh;
        })
        // A failing status endpoint is our own API being down, and nothing else on the page says so once the board has loaded: `useBoard` keeps its last
        // rows in silence. So a status already held stays (#864). With none held the state becomes "off" rather than staying null forever: null means
        // "still asking".
        //
        // Resolved, never rejected, and always to "off", even while the state keeps an older good answer: an awaiting caller is inside a click
        // handler, where an unhandled rejection would be an uncaught error in
        // the UI, and `enabled: false` already reads as an environment-level
        // block — i.e. "open nothing" — to the caller that awaited it. Only a
        // click on a project-visibility block awaits it (`GatedChip`); a click
        // on a control the held status enables never asks, and still acts.
        .catch(() => {
          if (mounted.current) {
            setStatus((held) => held ?? OFF);
            setFailed(true);
          }
          return OFF;
        }),
    [mounted]
  );

  // Mount, focus and the retry discard the promise (`useRefreshing`); it is the return of an explicit re-ask (bug-13), and none of those triggers has anything
  // to do with the answer beyond the setState `load` performs itself.
  const reload = useRefreshing(load, { armed: failed, intervalMs: AGENTS_RETRY_MS });

  return { status, reload };
}
