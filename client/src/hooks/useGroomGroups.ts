import { useCallback, useState } from 'react';

import { useMountedRef } from './useMountedRef';
import { useRefreshing } from './useRefreshing';
import { dismissGroom, fetchGroomGroups, finishGroom, stopGroom } from '../lib/groom-groups-api';
import { liveGroups } from '../lib/groom-groups';
import type { GroomFinishResult, GroomGroup, GroomStopResult } from '../../../shared/types';

/** With no group at work only another tab's press changes the answer. */
export const GROOM_GROUPS_POLL_MS = 60_000;
/** While one works: soon enough that a card's mark goes when the session takes the item. */
export const GROOM_GROUPS_LIVE_POLL_MS = 5_000;

export interface GroomGroups {
  groups: GroomGroup[];
  stop: (groupId: string) => Promise<GroomStopResult>;
  dismiss: (groupId: string) => Promise<void>;
  finish: (groupId: string) => Promise<GroomFinishResult>;
  refresh: () => Promise<void>;
}

/**
 * The groom groups this server remembers, and the three presses on one (.claude/DESIGN.md §8.3). Called once, by `BoardView`: one read feeds the lines, the
 * cards' marks and the launch block, so they cannot show different moments of one group.
 *
 * It polls for as long as the board is mounted, because a group can be started from another tab. A failed read keeps the last answer, as `useResolveParked`
 * does: a queued item whose mark vanished on one lost request would read as free.
 *
 * A press settles only after the groups have been read again, on both paths, for that hook's reason: the read is what changes the line, and settling earlier
 * would show the old button for a moment and invite a second press.
 */
export function useGroomGroups(): GroomGroups {
  const [groups, setGroups] = useState<GroomGroup[]>([]);
  const mountedRef = useMountedRef();

  const load = useCallback(
    (signal: AbortSignal) =>
      fetchGroomGroups(signal)
        .then((payload) => {
          if (mountedRef.current) setGroups(payload.groups);
        })
        .catch(() => {}),
    [mountedRef]
  );

  const live = liveGroups(groups).length > 0;
  const refresh = useRefreshing(load, { armed: true, intervalMs: live ? GROOM_GROUPS_LIVE_POLL_MS : GROOM_GROUPS_POLL_MS });

  const thenRefresh = useCallback(
    async <T>(call: Promise<T>): Promise<T> => {
      try {
        return await call;
      } finally {
        await refresh();
      }
    },
    [refresh]
  );

  const stop = useCallback((groupId: string) => thenRefresh(stopGroom(groupId)), [thenRefresh]);
  const dismiss = useCallback((groupId: string) => thenRefresh(dismissGroom(groupId)), [thenRefresh]);
  const finish = useCallback((groupId: string) => thenRefresh(finishGroom(groupId)), [thenRefresh]);

  return { groups, stop, dismiss, finish, refresh };
}
