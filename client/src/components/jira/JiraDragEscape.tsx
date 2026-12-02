import { useCallback, useEffect, useRef, useState } from 'react';

import { useDialogEscape } from '../../hooks/useDialogEscape';

const NOTHING = (): void => {};

/**
 * JiraDragEscape — the Board drag's place on the Escape stack (Jira board drag-and-drop spec §4.6 Escape; .claude/DESIGN.md §8.9.1). It draws nothing.
 *
 * dnd-kit ends a drag on Escape through its own listeners — the keyboard sensor's cancel code on `document`, the pointer and touch sensors' own `keydown`
 * listener — and has no imperative cancel, so the stack (`hooks/useDialogEscape.ts`, the one owner of the key) cannot end a drag itself. What it must not do
 * is let the same press reach whatever sits beneath: the board's Filters popover, `Run ▾`'s panel, a sheet. So while a drag is live this is mounted, the
 * topmost entry by mount order, and its close does nothing — the press is absorbed, and dnd-kit's listener is what cancels. It is not a dialog and not one of
 * the ten counted, the same standing as `Confirm` and `Popover`.
 */
export function JiraDragEscape(): null {
  useDialogEscape(NOTHING);
  return null;
}

/**
 * When `JiraDragEscape` is mounted: from the drag's activation (`hold`) until one macrotask after it ends (`release`, a `setTimeout(…, 0)`), never in the
 * dispatch that ended it. dnd-kit's listener and the stack's `window` listener both see the one Escape, in an order neither controls (`document` before
 * `window` today, but a pointer drag's cancel is the sensor's, and React may flush the unmount between two listeners of one event), so unmounting on the
 * drag's end would let the stack's listener find the entry beneath on top and close it too. A later lift inside that macrotask cancels the pending release
 * and keeps the same entry; unmounting the board clears it.
 */
export function useDragEscape(): { held: boolean; hold: () => void; release: () => void } {
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = useCallback((): void => {
    if (timer.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  const hold = useCallback((): void => {
    clear();
    setHeld(true);
  }, [clear]);
  const release = useCallback((): void => {
    clear();
    timer.current = setTimeout(() => {
      timer.current = null;
      setHeld(false);
    }, 0);
  }, [clear]);
  return { held, hold, release };
}
