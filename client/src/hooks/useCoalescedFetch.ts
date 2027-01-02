import { useEffect, useRef } from 'react';

import { createCoalescedPoll, type CoalescedPoll, type PollTask } from '../lib/coalesced-poll';

/** The page is in a background tab or a minimised window — the `hidden` the pure poller is handed, since it may not read `document` itself. */
function pageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/**
 * The React shell around `lib/coalesced-poll.ts` (#277): the stable `trigger` a hook calls for its mount, its focus and its explicit refresh — one
 * request in flight, every trigger that lands during it folded into one follow-up — plus, when `armed`, the timer chain that re-asks `intervalMs` after
 * each answer settles. See that module's header for why the chain is armed by an answer rather than by the clock.
 *
 * `armed` is each caller's OWN condition for "there is something moving worth polling" (a live run, a syncing tracker, a watched sweeper) or "a read failed":
 * the first one for most hooks (`withFirstReadRetry`, `useRefreshing.ts`), any one for `useAgents` (#864). Flipping it false clears the pending timer on that
 * render; a request already in flight may still land and set state, but nothing re-arms after it. Leaving it out is a hook with no clock at all: the in-flight
 * coalescing and nothing else.
 *
 * The hook that calls this owns what a settled request DOES — its state, and its `useMountedRef` guard on that state. What this owns is only WHEN the
 * next request may start. Unmount clears the timer and drops a queued follow-up; the request already in the air finishes into the caller's guard.
 *
 * Convention, not a requirement: callers declare this hook above the effect that does their mount fetch. Nothing depends on it — every effect of a commit
 * flushes before any fetch can settle, and a request that settles after the lifecycle effect has run finds the poller active either way.
 *
 * `task` is read through a ref, so a caller may pass a fresh closure on every render without re-arming anything; the returned `trigger` is stable. It is
 * handed the flight's `AbortSignal`: every flight carries the poller's deadline (`POLL_FETCH_TIMEOUT_MS`, #758), so one request that never answers settles
 * as a failure and re-arms the chain instead of stopping it for good. A task that hands the signal to its fetcher also releases the hung connection; one that
 * ignores it is still unstuck, because the poller races its promise against the deadline.
 *
 * A hidden tab parks the timer chain (`lib/coalesced-poll.ts`'s header has the why): this shell supplies the `document.visibilityState` read the pure
 * module is not allowed to make, and wakes the poller on `visibilitychange` back to visible, so a tick skipped in the background runs the moment the tab is
 * looked at again. The listener lives in the same effect as `start`/`stop`, so it is subscribed exactly while the poller is active.
 */
export function useCoalescedFetch<T>(task: PollTask<T>, opts: { armed?: boolean; intervalMs?: number } = {}): () => Promise<T> {
  return useCoalescedPoll(task, opts).trigger;
}

/**
 * `useCoalescedFetch` for the callers that need more of the poller than its `trigger`: `useRefreshing.ts`, whose focus refetch joins the read the same
 * return to the tab has already started (#1026), `useWholeSetting`, which retries a lost read on focus and retires one on a save (`supersede`, #1024), and
 * `useDashboards`, whose write's answer retires the reads asked before it.
 * Everything else takes `useCoalescedFetch`, so no explicit refresh can reach for `focus` by mistake.
 */
export function useCoalescedPoll<T>(
  task: PollTask<T>,
  opts: { armed?: boolean; intervalMs?: number } = {}
): Pick<CoalescedPoll<T>, 'trigger' | 'focus' | 'supersede'> {
  const { armed = false, intervalMs = 0 } = opts;

  const taskRef = useRef(task);
  taskRef.current = task;

  const pollRef = useRef<CoalescedPoll<T> | null>(null);
  if (pollRef.current === null) pollRef.current = createCoalescedPoll((signal, isCurrent) => taskRef.current(signal, isCurrent), { hidden: pageHidden });
  const poll = pollRef.current;

  useEffect(() => {
    poll.start();
    const onVisibility = (): void => {
      if (!pageHidden()) poll.wake();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      poll.stop();
    };
  }, [poll]);

  useEffect(() => {
    poll.schedule(armed, intervalMs);
  }, [poll, armed, intervalMs]);

  return poll;
}
