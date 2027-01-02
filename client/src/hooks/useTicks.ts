import { useCallback, useMemo, useState } from 'react';

import { writeFailure } from '../lib/agents';
import { fetchTicks, resetTicks, updateTickConfig } from '../lib/ticks';
import { useMountedRef } from './useMountedRef';
import { useRefreshingPoll, withFirstReadRetry } from './useRefreshing';
import { patchEdit, useSettingSave, type SaveError } from './useSettingSave';
import type { TickConfigPatch, TicksPayload } from '../../../shared/types';

/**
 * How long after one `GET /api/ticks` settles the next is asked (#277: from the answer, not the wall clock), while the caller asked to be live. Ticks land
 * on a job's schedule — minutes apart at the fastest — and the page's halted badge and "last tick" ages only need to notice one within a quarter minute; 15 s
 * is the cadence `WATCHDOG_IDLE_POLL_MS` and `BOARD_TRACKER_POLL_MS` already use for the app's other "something may move with no event here" polls.
 */
export const TICKS_POLL_MS = 15_000;

/**
 * The tick breaker's state (spec `2026-10-22-tick-breaker-design.md`, "Client") — the one hook Runs › Ticks and the Settings card both read. Same shape as
 * `useWatchdog`: a mount + focus read through `useRefreshingPoll` (so never two of its own in flight, #277), a poll only while `live`, and writes that replace
 * `data` from the POST's own answer rather than a follow-up GET (every write route answers the whole `TicksPayload` for exactly that reason).
 *
 * `live: false` is the Settings card's setting: nothing on it ticks, so a poll would redraw identical output forever. It reads on mount and on focus, which is
 * how the card learns the setting changed on another device, and on a clock only while nothing has been read yet (`withFirstReadRetry`, #1142).
 *
 * `save` is `useSettingSave`'s, which owns the rules of the write; `data` carries the picks it has not settled yet, so a second press on a stepper starts from
 * the number on screen (#1024).
 *
 * `error` and `saveError` are two fields because they need two places on screen: a failed READ leaves `data` intact and says the page is stale; a failed WRITE
 * says THIS change did not stick (an unreadable `tick.json` answers 409 with its path) and is cleared only by the next write — a focus reload must not erase
 * that line. Neither failure replaces `data`: the last good payload stays on screen.
 *
 * `save` and `reset` also resolve to their OWN outcome — `null` on success, else the message — even after an unmount (the caller guards its own state). That is
 * the only place a failed `reset` is reported: Runs › Ticks keeps a refusal per project root (#808), and `saveError` is the Settings card's. A reset is a
 * click on one project, not a setting, so it is not queued or merged, but its answer replaces the same payload and may be lost the same way: it retires the
 * reads asked before it, and `writeFailure` says what counts as a refusal.
 */
export function useTicks(opts: { live?: boolean } = {}): {
  data: TicksPayload | null;
  error: string | null;
  saveError: SaveError | null;
  reload: () => Promise<void>;
  save: (patch: TickConfigPatch) => Promise<string | null>;
  reset: (project: string) => Promise<string | null>;
} {
  const { live = true } = opts;

  const [held, setHeld] = useState<TicksPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A request can land after the component is gone; every setState below checks this first.
  const mountedRef = useMountedRef();

  // `signal` is the poller's deadline (#758): a read that never answers is aborted and lands in the catch below.
  const load = async (signal: AbortSignal, isCurrent: () => boolean): Promise<void> => {
    try {
      const fresh = await fetchTicks(signal);
      if (!mountedRef.current || !isCurrent()) return;
      install(fresh);
      readLanded();
    } catch (e) {
      if (mountedRef.current && isCurrent()) setError(e instanceof Error ? e.message : 'failed to load ticks');
    }
  };

  const { trigger: reload, supersede } = useRefreshingPoll(
    load,
    withFirstReadRetry(held === null && error !== null, { armed: live, intervalMs: TICKS_POLL_MS })
  );

  const install = useCallback((fresh: TicksPayload): void => {
    setHeld(fresh);
    setError(null);
  }, []);

  const {
    pending,
    failure: saveError,
    save,
    readLanded
  } = useSettingSave<TickConfigPatch, TicksPayload>({
    write: updateTickConfig,
    install,
    supersede,
    reread: reload,
    shape: patchEdit(),
    holdsValue: held !== null
  });

  const reset = useCallback(
    async (project: string): Promise<string | null> => {
      try {
        const fresh = await resetTicks(project);
        if (mountedRef.current) {
          supersede();
          install(fresh);
        }
        return null;
      } catch (e) {
        const { message, refused } = writeFailure(e);
        if (!refused && mountedRef.current) {
          supersede();
          void reload();
        }
        return message;
      }
    },
    [install, mountedRef, reload, supersede]
  );

  const data = useMemo(() => (held === null || pending === null ? held : { ...held, config: { ...held.config, ...pending.edit } }), [held, pending]);

  return { data, error, saveError, reload, save, reset };
}
