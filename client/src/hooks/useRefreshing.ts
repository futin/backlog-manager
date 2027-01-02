import { useEffect } from 'react';

import { useCoalescedPoll } from './useCoalescedFetch';
import { useWindowFocus } from './useWindowFocus';
import type { CoalescedPoll, PollTask } from '../lib/coalesced-poll';

/** How long after a failed FIRST read settles the next is asked: 15 s, the number the app's other retries use (`useAgents`, `SETTING_REREAD_MS`). */
export const FIRST_READ_RETRY_MS = 15_000;

/**
 * The one home of "the first read failed" (#1142). A hook's own `armed` is worked out from its data, so when the read that should have brought the data fails,
 * nothing arms, and the surface said "unavailable" until somebody left the window and came back. #864 and #880 each repaired one hook; every other one that
 * reads on mount hands its poller options through here.
 *
 * `unread` is "nothing has ever been read, and the last read failed". While it holds and the hook has no poll of its own running, the read is asked again every
 * `FIRST_READ_RETRY_MS`; the first good answer ends that. A LATER failure changes nothing: the last good answer is on screen, and the next focus asks again.
 * `test/board/first-read-retry.test.tsx` scans for a poller that neither comes through here nor is armed always.
 */
export function withFirstReadRetry(unread: boolean, own: { armed?: boolean; intervalMs?: number } = {}): { armed: boolean; intervalMs: number } {
  const { armed = false, intervalMs = 0 } = own;
  if (armed || !unread) return { armed, intervalMs };
  return { armed: true, intervalMs: FIRST_READ_RETRY_MS };
}

/**
 * The board's refresh cadence in one place (#285): `useCoalescedFetch`'s stable trigger, fired once on mount and once per window `focus` — the entry
 * every board poller (`useBoard`, `useAgents`, `useOrchestratorRuns`, `useWatchdog`, `useOrchestratorArchive`, `useMachines`) goes through.
 *
 * Why mount + focus and not a timer: almost everything these hooks read changes OUTSIDE this tab — a skill run in some terminal moves an item, a
 * dashboard starts, an orchestrator run archives its `run.json` — and the moment you come back to look is exactly the moment a `focus` event fires. A
 * timer would ask the same question worse, and an idle board left open all afternoon would pay for every tick of it. The polls that do exist (a tracker
 * project, a live run, a watched sweeper, a failed first read) are each caller's own `armed` condition, passed straight through to `useCoalescedFetch`;
 * mount and focus keep refreshing whether or not one is armed, which is what lets a quiet board notice a brand new run the instant you switch back to the tab.
 *
 * Every trigger goes through the one coalesced poller, so a focus storm or an explicit refresh that lands mid-flight folds into one follow-up rather than
 * stacking requests (#277). One focus asks for nothing: the one that arrives with the `visibilitychange` whose owed tick is already in flight, because that
 * read was asked for after the reader came back (`focus` in `lib/coalesced-poll.ts`, #1026). The mount and focus triggers discard their promise: each caller's
 * task already swallows its own failure, and this adds no `.catch` of its own, so an explicit caller of the returned trigger receives exactly what
 * `useCoalescedPoll` hands it.
 *
 * `useCoalescedFetch` stays the lower layer, for a caller that needs no mount/focus trigger — `useJiraBoard`, which triggers on its board id instead — and
 * it is what the tests and the invariant name.
 */
export function useRefreshing<T>(task: PollTask<T>, opts: { armed?: boolean; intervalMs?: number } = {}): () => Promise<T> {
  return useRefreshingPoll(task, opts).trigger;
}

/**
 * `useRefreshing` for a hook that also WRITES what it reads (`useTicks`, `useWatchdog`, `TimeZoneProvider`): the same mount and focus reads, plus the poller's
 * `supersede`, which the write's answer calls so that a read asked before it cannot land over it (#1024).
 */
export function useRefreshingPoll<T>(
  task: PollTask<T>,
  opts: { armed?: boolean; intervalMs?: number } = {}
): Pick<CoalescedPoll<T>, 'trigger' | 'supersede'> {
  const { trigger, focus, supersede } = useCoalescedPoll(task, opts);

  useEffect(() => {
    void trigger();
  }, [trigger]);

  useWindowFocus(focus);

  return { trigger, supersede };
}
