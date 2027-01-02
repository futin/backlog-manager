import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

import { fetchTimeZone, updateTimeZone } from '../lib/settings-api';
import { browserTimeZone, readableZone } from '../lib/time-zone';
import type { TimeZoneSetting } from '../../../shared/types';
import { useMountedRef } from './useMountedRef';
import { useRefreshingPoll, withFirstReadRetry } from './useRefreshing';
import { useSettingSave, wholeEdit, type SaveError } from './useSettingSave';

/**
 * The board's one shared time zone (#241), read once in the shell and handed to every surface that draws a clock, a day or a week.
 *
 * `zone` is what every reading uses: the zone stored on the API host (`stored`) when somebody chose one on Settings › General, else this browser's own
 * (`browser`) — so with nothing on disk every surface draws exactly what it drew before the setting existed. A stored id this browser's engine rejects
 * reads as `browser` too (`readableZone`), because a formatter built on it would throw mid-render.
 *
 * Fetched on mount and on window focus, through `useRefreshingPoll` — the `useWatchdog` posture for a setting: it changes only when a person changes it, so a
 * poll would redraw identical output forever, and focus is how a tab learns another device changed it. A failed read keeps the last good `stored`: a hiccup
 * must not move every clock on the page. A first read that fails leaves `null`, the browser's zone, and is asked again until one lands (`withFirstReadRetry`).
 *
 * `stored` is the picked zone from the moment it is picked: `useSettingSave` holds the edit until an answer settles it, and owns every rule of the save.
 *
 * The default value — no provider mounted — is the browser's zone and no stored one, so every suite that renders a component bare keeps today's readings and
 * stays green untouched. It never fetches; only the provider does.
 */
export interface TimeZoneState {
  zone: string;
  stored: string | null;
  browser: string;
  save: (zone: string | null) => Promise<string | null>;
  saveError: SaveError | null;
}

const BARE: TimeZoneState = { zone: browserTimeZone(), stored: null, browser: browserTimeZone(), save: () => Promise.resolve(null), saveError: null };

export const TimeZoneContext = createContext<TimeZoneState>(BARE);

export function TimeZoneProvider({ children }: { children: ReactNode }) {
  // Boxed: `null` inside is "no zone stored", which the server said; no box is "no answer yet", where the card shows the browser's zone on nobody's word.
  const [held, setHeld] = useState<{ zone: string | null } | null>(null);
  // The last read failed; read beside `held` being null, since only a FIRST read is asked again by the clock.
  const [failed, setFailed] = useState(false);
  const mountedRef = useMountedRef();

  const load = async (signal: AbortSignal, isCurrent: () => boolean): Promise<void> => {
    try {
      const fresh = await fetchTimeZone(signal);
      if (!mountedRef.current || !isCurrent()) return;
      setHeld({ zone: fresh.timeZone });
      setFailed(false);
      readLanded();
    } catch {
      // The last good zone stays — see the header.
      if (mountedRef.current && isCurrent()) setFailed(true);
    }
  };
  const { trigger, supersede } = useRefreshingPoll(load, withFirstReadRetry(held === null && failed));

  const {
    pending,
    failure: saveError,
    save,
    readLanded
  } = useSettingSave<string | null, TimeZoneSetting>({
    write: updateTimeZone,
    install: (fresh) => setHeld({ zone: fresh.timeZone }),
    supersede,
    reread: trigger,
    shape: wholeEdit(),
    holdsValue: held !== null
  });
  const stored = pending !== null ? pending.edit : (held?.zone ?? null);

  const value = useMemo<TimeZoneState>(() => {
    const browser = browserTimeZone();
    return { zone: readableZone(stored, browser), stored, browser, save, saveError };
  }, [stored, save, saveError]);

  return <TimeZoneContext.Provider value={value}>{children}</TimeZoneContext.Provider>;
}

export function useTimeZone(): TimeZoneState {
  return useContext(TimeZoneContext);
}
