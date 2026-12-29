import { useEffect } from 'react';

import { useCoalescedPoll } from './useCoalescedFetch';
import { useWindowFocus } from './useWindowFocus';
import type { CoalescedPoll, PollTask } from '../lib/coalesced-poll';

/**
 * The board's refresh cadence in one place (#285): `useCoalescedFetch`'s stable trigger, fired once on mount and once per window `focus` — the entry
 * every board poller (`useBoard`, `useAgents`, `useOrchestratorRuns`, `useWatchdog`, `useOrchestratorArchive`, `useMachines`) goes through.
 *
 * Why mount + focus and not a timer: almost everything these hooks read changes OUTSIDE this tab — a skill run in some terminal moves an item, a
 * dashboard starts, an orchestrator run archives its `run.json` — and the moment you come back to look is exactly the moment a `focus` event fires. A
 * timer would ask the same question worse, and an idle board left open all afternoon would pay for every tick of it. The polls that do exist (a tracker
 * project, a live run, a watched sweeper, a failed status read) are each caller's own `armed` condition, passed straight through to `useCoalescedFetch`;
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
