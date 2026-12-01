import { useCallback, useEffect, useRef, useState } from 'react';

import { useMountedRef } from './useMountedRef';

/**
 * The copy-to-clipboard state machine every copy button shares (#658) — once typed by hand in `JiraWorktreeRow`, `PlanApprove` and `JiraLaunchSheet`:
 *
 * - `canCopy` is whether this browser exposes `navigator.clipboard.writeText` at all, read on each render (an insecure origin, an old browser, or jsdom has
 *   none). What a site DOES without it is the site's posture, not this hook's: `PlanApprove` and `JiraWorktreeRow` draw the text itself as the fallback, while
 *   `JiraLaunchSheet` hides its button, since its preview is already selectable text.
 * - `copy(text)` with no clipboard API marks `refused` and returns. Otherwise it writes; success clears `refused` and reads `copied` for 2 s, a second copy
 *   inside that window restarting it rather than stacking a second timer (one ref, cleared before each arm); a rejected write marks `refused` and leaves
 *   `copied` as it was.
 * - The timer is cleared on unmount, and a write that settles after unmount sets no state (`useMountedRef`, the repo's guard for a settled promise).
 */
export function useCopy(): { canCopy: boolean; copied: boolean; refused: boolean; copy: (text: string) => void } {
  const canCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';
  const [copied, setCopied] = useState(false);
  const [refused, setRefused] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useMountedRef();
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    },
    []
  );
  const copy = useCallback(
    (text: string): void => {
      if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
        setRefused(true);
        return;
      }
      navigator.clipboard.writeText(text).then(
        () => {
          if (!mounted.current) return;
          setRefused(false);
          setCopied(true);
          if (timer.current !== null) clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            timer.current = null;
            setCopied(false);
          }, 2000);
        },
        () => {
          if (mounted.current) setRefused(true);
        }
      );
    },
    [mounted]
  );
  return { canCopy, copied, refused, copy };
}
