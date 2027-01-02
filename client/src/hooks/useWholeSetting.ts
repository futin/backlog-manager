import { useCallback, useState } from 'react';

import { useCoalescedPoll } from './useCoalescedFetch';
import { useFetched, type Fetched } from './useFetched';
import { useMountedRef } from './useMountedRef';
import { withFirstReadRetry } from './useRefreshing';
import { useSettingSave, wholeEdit, type SettingSave } from './useSettingSave';
import { useWindowFocus } from './useWindowFocus';

/** How long after a failed re-read the next one is asked — the `AGENTS_RETRY_MS` cadence, for the same "the last read failed" question. */
export const SETTING_REREAD_MS = 15_000;

/**
 * A setting that is read ONCE and saved WHOLE: `useReviewSetting` and `useHeadlessSetting` (#1024). One GET on mount through `useFetched`, not repeated on
 * focus or a clock once it has answered, and `useSettingSave` for the write.
 *
 * With `retryFirstRead`, a GET that FAILED is asked again after `FIRST_READ_RETRY_MS` and on focus until one lands (#1142): the two Settings cards say they will
 * fill in once the API answers. `fetched` stays `failed` meanwhile, so the card does not flicker back to loading. The launch sheets leave it off, because a
 * sheet makes at most one GET (`useReviewPick`, #534).
 *
 * The other exception is an unanswered save. Every edit of these cards posts the entire config, built on the one on screen, so an edit made on a value that is no
 * longer the server's would silently revert whatever landed. So such a save reads the setting again, `unsure` keeps the card locked until a read has
 * succeeded, and a read that fails is retried after `SETTING_REREAD_MS` and on focus. The first success ends it.
 *
 * `value` is the server's: the newest of a save's answer and a re-read, else the first GET's. The caller draws `pending` over it.
 */
export function useWholeSetting<R, E>(opts: {
  /** `null`: no request at all, as in `useFetched`. */
  read: ((signal: AbortSignal) => Promise<R>) | null;
  write: (edit: E) => Promise<E>;
  /** What the server holds once it answered a save with `saved`. */
  saved: (saved: E) => R;
  /** Ask a failed first GET again, on a clock and on focus. Off: one GET, whatever its outcome. */
  retryFirstRead?: boolean;
}): { value: R | null; fetched: Fetched<R> } & Omit<SettingSave<E>, 'readLanded'> {
  const { read, write, saved, retryFirstRead = false } = opts;
  const fetched = useFetched(read, []);
  const [held, setHeld] = useState<{ value: R } | null>(null);
  const mounted = useMountedRef();

  const [retrying, setRetrying] = useState(false);
  const reread = async (signal: AbortSignal, isCurrent: () => boolean): Promise<void> => {
    if (read === null) return;
    try {
      const value = await read(signal);
      if (!mounted.current || !isCurrent()) return;
      setHeld({ value });
      setRetrying(false);
      readLanded();
    } catch {
      // Still unread, or still unsure: the card stays as it is and the timer below asks again.
    }
  };
  const value = held !== null ? held.value : fetched.value;
  const unread = retryFirstRead && value === null && fetched.status === 'failed';
  const { trigger, focus, supersede } = useCoalescedPoll(reread, withFirstReadRetry(unread, { armed: retrying, intervalMs: SETTING_REREAD_MS }));

  const { readLanded, ...saver } = useSettingSave<E, E>({
    write,
    install: (answer) => {
      setHeld({ value: saved(answer) });
      setRetrying(false);
    },
    supersede,
    reread: () => {
      setRetrying(true);
      return trigger();
    },
    shape: wholeEdit(),
    holdsValue: value !== null
  });

  // Focus asks nothing of a card whose value is known: it is a one-shot read.
  useWindowFocus(
    useCallback(() => {
      if (retrying || unread) void focus();
    }, [retrying, unread, focus])
  );

  return { value, fetched, ...saver };
}
