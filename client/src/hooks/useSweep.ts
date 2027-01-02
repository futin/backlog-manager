import { useCallback, useEffect, useRef, useState } from 'react';

import { postSweep, refusalText, refusalUntil, type SweepService } from '../lib/sweep';
import { useExpiringNotice } from './useExpiringNotice';

/**
 * The state behind `Sync now` and a GitHub row's sync icon — held by the CHIP, not the popover, which unmounts on close: closing it mid-sweep and opening it
 * again must still find the buttons disabled. `pending` is the one in-flight target (`''` for the site-wide ask); a ref guards the double click the state
 * cannot (a second click lands before React has re-rendered the disabled button), the reason `useAction` gives. One in flight at a time is the server's
 * own rule — it joins a sweep already running — so every sync button is disabled while any is out.
 *
 * A 200 re-reads the shell's status (`reload`); a 409 means nothing is being polled, so the buttons stay disabled with the server's sentence as their title
 * until the fact the 409 stands on next changes (`armedKey` is that fact as a string — Jira's `armed`, GitHub's token, registered tracker and whether any repo
 * syncs — NOT the status payload, which is a fresh object every poll and would re-enable the buttons after one interval with nothing changed; a new key clears
 * `blocked`, since the poller may be armed again); anything else is a notice, kept until the next ask, a change of `armedKey`, or — for a 429 — the clock it names (`useExpiringNotice`).
 */
export function useSweep(service: SweepService, reload: () => void, zone: string, armedKey: string) {
  const [pending, setPending] = useState<string | null>(null);
  const { notice, show, clear } = useExpiringNotice();
  const [blocked, setBlocked] = useState<string | null>(null);
  // A notice is a refusal's sentence, and a changed `armedKey` is the poller's own state moving, so it goes with `blocked`; a 429's also goes at the clock it names.
  useEffect(() => {
    setBlocked(null);
    clear();
  }, [armedKey, clear]);
  const out = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(
    (target?: string): void => {
      if (out.current) return;
      out.current = true;
      setPending(target ?? '');
      clear();
      void postSweep(service, target).then((outcome) => {
        out.current = false;
        if (!mounted.current) return;
        setPending(null);
        if (outcome.ok) {
          reload();
          return;
        }
        if (outcome.status === 409) setBlocked(outcome.message);
        else show(refusalText(service, outcome, zone), refusalUntil([outcome]));
      });
    },
    [service, reload, zone, show, clear]
  );

  return { pending, notice, blocked, run };
}
