import { useCallback, useEffect, useRef, useState } from 'react';

import { useMountedRef } from './useMountedRef';

/**
 * One notice line that may carry its own end: a refused sweep's sentence, which for a rate limit names the clock the wait is over at, and is wrong from that
 * moment on. `show(text, retryAt)` draws `text` until the next `show` or `clear`, or until `retryAt` (an ISO time) when there is one; a `null` or unreadable
 * time never expires by itself. Which time a refusal carries — and that a refusal beside a non-429 one carries none — is `refusalUntil`'s (`lib/sweep.ts`).
 *
 * The one home of the timer: the chips' `Sync now` (`useSweep`) had it and Settings' `Read again` did not, so the card went on saying "asked to wait until
 * 14:20" at 14:50. One timer at a time, dropped by the next `show`, by `clear` and on unmount; a `show` after unmount — a sweep's late answer — arms nothing.
 */
export function useExpiringNotice(): { notice: string | null; show: (text: string, retryAt: string | null) => void; clear: () => void } {
  const [notice, setNotice] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useMountedRef();

  const disarm = useCallback((): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => disarm, [disarm]);

  const clear = useCallback((): void => {
    disarm();
    setNotice(null);
  }, [disarm]);

  const show = useCallback(
    (text: string, retryAt: string | null): void => {
      if (!mounted.current) return;
      disarm();
      setNotice(text);
      const until = retryAt === null ? NaN : Date.parse(retryAt);
      if (!Number.isNaN(until)) timer.current = setTimeout(() => setNotice(null), Math.max(0, until - Date.now()));
    },
    [disarm, mounted]
  );

  return { notice, show, clear };
}
