import { useEffect, useRef } from 'react';

import { createNewestReadPoll, type NewestReadPoll } from '../lib/newest-read-poll';
import { useWindowFocus } from './useWindowFocus';

/** The page is in a background tab or a minimised window — the `hidden` the pure poller is handed, since it may not read `document` itself. */
function pageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export interface NewestReadPollHandlers<T> {
  /** Guard-checked answer of the newest read: write the state, return the next delay (`null`: no timer). */
  onAnswer: (data: T) => number | null;
  /** The newest read failed, with what it rejected with: write the error state, return the retry delay. */
  onFailure: (error: unknown) => number | null;
  /** Default true. While false nothing reads, no timer runs and focus is a no-op; the false → true edge reads at once. */
  enabled?: boolean;
}

/**
 * The React shell around `lib/newest-read-poll.ts` (#822) — `useTrackers`, `useJira` and `useJiraMentions` hand it their fetch body and their two
 * handlers, and keep their own delays, floors, payload guards and state. See that module's header for the newest-read-wins rule and why these three are
 * not built on `useCoalescedFetch`.
 *
 * What this owns: the instance, its life (`start` and one read on mount or on the `enabled` false → true edge, `stop` on unmount or true → false), the
 * `visibilitychange` → `wake` listener (subscribed exactly while the poll is active, the shape `useCoalescedFetch` uses), and the window-focus refetch
 * through `useWindowFocus`, which joins the read a `wake` for the same return to the tab started (`focus`, #1026). `task` and both handlers are read through
 * refs, so a caller may pass fresh closures each render; the returned `reload` and `supersede` are stable.
 */
export function useNewestReadPoll<T>(
  task: (signal: AbortSignal) => Promise<T>,
  handlers: NewestReadPollHandlers<T>
): Pick<NewestReadPoll, 'reload' | 'supersede'> {
  const { enabled = true } = handlers;
  const taskRef = useRef(task);
  taskRef.current = task;
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const pollRef = useRef<NewestReadPoll | null>(null);
  if (pollRef.current === null) {
    pollRef.current = createNewestReadPoll((signal) => taskRef.current(signal), {
      onAnswer: (data) => handlersRef.current.onAnswer(data),
      onFailure: (error) => handlersRef.current.onFailure(error),
      hidden: pageHidden
    });
  }
  const poll = pollRef.current;

  useEffect(() => {
    if (!enabled) return;
    poll.start();
    void poll.reload();
    const onVisibility = (): void => {
      if (!pageHidden()) poll.wake();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      poll.stop();
    };
  }, [poll, enabled]);

  useWindowFocus(poll.focus);

  return poll;
}
