import { useCallback, useState } from 'react';

import { sendGet } from '../lib/http';
import { hasSyncingTracker } from '../lib/tracker';
import { useMountedRef } from './useMountedRef';
import { useRefreshing, withFirstReadRetry } from './useRefreshing';
import { TRACKER_POLL_MS, type ItemsIndex, type ProjectSummary } from '../../../shared/types';

/**
 * How long after one re-read of the payload settles the next starts, while a
 * tracker project is registered (task-45; the wait runs from the answer, not
 * the wall clock, since #277). Matched to the server's own `TRACKER_POLL_MS` rather
 * than tuned separately — the point is that the modal's rendered poll age stays close
 * to the real one, and a client interval slower than the server's would make
 * the board claim the items are older than they are, while a faster one would
 * ask the same question twice for the same answer.
 *
 * Derived from `TRACKER_POLL_MS` in `shared/types.ts` since #657: the browser bundle could never import `poller.service.ts`, which imports Nest, so this
 * was a hand copy of the number; the tick now lives in `shared/`, which both sides import. `test/tracker/tracker-board.test.tsx` still pins the two equal,
 * now as a check that nobody turns the derivation back into a literal.
 */
export const BOARD_TRACKER_POLL_MS = TRACKER_POLL_MS;

export interface BoardState {
  items: ItemsIndex | null;
  projects: ProjectSummary[] | null;
  loading: boolean;
  error: boolean;
  refetch: () => void;
}

/**
 * res.ok before res.json(). Nest answers a server-side failure with a JSON
 * error body, which parses perfectly well — so without this check a 500 landed
 * in state as if it were the index, `items.items` read as undefined, and the
 * board showed "nothing registered yet": the one message that sends you off to
 * run a backlog skill when the actual problem is on the server.
 */
async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  return sendGet(
    url,
    (res) => {
      if (!res.ok) throw new Error(`${url} answered ${res.status}`);
      return res.json() as Promise<T>;
    },
    signal
  );
}

/**
 * One fetch pair per mount, plus a refetch on window focus (`useRefreshing`,
 * whose header carries why that is the board's cadence).
 *
 * A TRACKER project is the case that argument does not cover, and task-45 adds
 * the one poll this hook has: its items move when someone edits an issue
 * on another machine, which this browser has no event for, and the item modal
 * renders the poll age as a live reading. So while any registered project
 * resolves to a tracker, the pair is re-read `BOARD_TRACKER_POLL_MS` after the
 * last answer settled — the same "poll only while there is something moving"
 * shape `useOrchestratorRuns` has, and it disarms the moment the last tracker
 * project leaves the registry.
 *
 * #277: at most one pair is ever in flight. The poll used to be a
 * wall-clock interval timer, which kept firing into a server that had stopped answering
 * and stacked a pending pair per tick; now a focus, a `refetch` or a tick that
 * lands mid-flight queues exactly ONE follow-up behind it
 * (`useRefreshing` → `useCoalescedFetch`).
 *
 * A failed refetch keeps whatever is already in state and raises `error`.
 * Nothing renders a staleness cue, so the board goes on showing the last good
 * data as though it were current; only a failure with nothing to keep reaches
 * BoardView's "board unavailable", and that one is asked again until the first
 * pair lands (`withFirstReadRetry`, #1142): `tracked` below is read off a
 * payload that failure never delivered.
 */
export function useBoard(): BoardState {
  const [state, setState] = useState<Omit<BoardState, 'refetch'>>({
    items: null,
    projects: null,
    loading: true,
    error: false
  });

  const mounted = useMountedRef();

  // The ONE way a request pair leaves this hook — mount, focus, `refetch` and the tracker poll all go through `useRefreshing` below, so the pair is
  // never in flight twice. `items` and `projects` are one request for that purpose: the follow-up re-reads both, together, once.
  // That is also what keeps an older answer from landing over a newer one (#270): with one pair in the air, the last to settle is always the newest
  // asked, so a read started before a claim was released can no longer paint it back after the read started after it.
  // `signal` is the poller's deadline (#758): a pair that never answers is aborted, and the catch below raises `error` and lets the chain re-arm.
  const load = useCallback(
    (signal: AbortSignal) =>
      Promise.all([fetchJson<ItemsIndex>('/api/items', signal), fetchJson<ProjectSummary[]>('/api/projects', signal)])
        .then(([items, projects]) => {
          if (mounted.current) setState({ items, projects, loading: false, error: false });
        })
        .catch(() => {
          if (mounted.current) setState((prev) => ({ items: prev.items, projects: prev.projects, loading: false, error: true }));
        }),
    [mounted]
  );

  // Armed off the LAST payload's own answer, so a board with no tracker
  // project keeps exactly the fetch-on-mount-and-focus behaviour it always
  // had once it has been read: no timer is armed at all, rather than one that ticks and does
  // nothing. `projects` being an input means connecting a project arms the
  // timer on the next payload and disconnecting the last one clears it — a
  // pair already in flight at that moment still lands, and nothing re-arms
  // after it.
  // A repo whose sync is `off` (#17) counts as no tracker here: its cache is
  // not moving, so re-reading it every fifteen seconds would re-read the same
  // bytes — and turning it back on refetches through GitHub › Settings' Sync
  // card's own answer, then this board's next mount or focus.
  const tracked = hasSyncingTracker(state.projects);
  const unread = state.error && state.items === null;
  const request = useRefreshing(load, withFirstReadRetry(unread, { armed: tracked, intervalMs: BOARD_TRACKER_POLL_MS }));
  const refetch = useCallback(() => {
    void request();
  }, [request]);

  return { ...state, refetch };
}
