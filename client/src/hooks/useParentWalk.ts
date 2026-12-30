import { useRef, useState } from 'react';

import { useParentRead } from './useParentRead';
import type { JiraIssue } from '../../../shared/types';

/** A frame's walk up to the parent of the ticket it shows (DESIGN.md §8.9.2): the crumb's `open`, its `busy` flag, and the read's failure sentence. */
export type ParentWalk = { open: () => void; busy: boolean; error: string | null };

/**
 * useParentWalk — the parent link's behaviour, lifted out of the ticket body so the modal and the page frames, which both draw a parent crumb, share one
 * copy (DESIGN.md §8.9.2). It holds the shared parent read (`useParentRead`, one read per parent key, also the Run menu's) and decides what a click does
 * with it; `step` is the frame's own move (the page pushes the walk, the modal swaps its issue), so the hook knows nothing about either.
 *
 * - **Busy is the read's `loading`, and `open` is a no-op while it is set.** The crumb button is `aria-disabled` rather than `disabled`, so its click still
 *   fires mid-read; this guard is what makes a double click one request and one step. It is the render-time flag, so a caller must read `open` from the
 *   render that carries `busy` — a stale closure from before it would not see it. The link is a read and not a write,
 *   so no write guard holds it: a Move or an Assign may be out at the same time.
 * - **The key ref.** An answer can land after the reader moved on — the modal swapped issue, the page walked or was left — so `step` fires only while the
 *   key shown now is still the one asked on. A ref, because the `.then` closure was made on the render that sent the ask; it is updated every render.
 * - **The "asked for" stamp.** The read's `failed` state is kept per parent key and shared, so on its own it would show a failure on a ticket that never
 *   asked (A fails, walk to B, walk back to A: A would open with a stale line). The stamp records which ticket's click produced the failure, and the error
 *   shows only while it equals the key now shown. It is reset DURING render on a key change (React's "adjust state when a prop changes"), not in an
 *   effect, so the swapped-in ticket's first frame carries none.
 * - **A null issue** holds no key and reads nothing: no error, never busy, `open` does nothing.
 */
export function useParentWalk(issue: JiraIssue | null, step: (parent: JiraIssue) => void): ParentWalk {
  const key = issue?.key ?? null;
  const { read, ask } = useParentRead(issue?.parent?.key ?? null);
  const keyRef = useRef(key);
  keyRef.current = key;

  const [shownKey, setShownKey] = useState(key);
  const [askedFor, setAskedFor] = useState<string | null>(null);
  if (shownKey !== key) {
    setShownKey(key);
    setAskedFor(null);
  }

  const busy = read.state === 'loading';
  const error = read.state === 'failed' && askedFor !== null && askedFor === key ? read.error : null;
  const open = (): void => {
    if (busy || issue === null || issue.parent === null) return;
    const asked = issue.key;
    setAskedFor(asked);
    void ask().then((parent) => {
      if (parent !== null && keyRef.current === asked) step(parent);
    });
  };
  return { open, busy, error };
}
