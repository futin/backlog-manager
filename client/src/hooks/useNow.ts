import { useCallback, useEffect, useState } from 'react';

import { useWindowFocus } from './useWindowFocus';

/** The period of a clock nobody reads as a duration: it only decides which side of a window measured in days an item falls on (`leavesBoard`), so an hour is
 *  exact enough, and a wakeup an hour costs nothing. */
export const SLOW_CLOCK_MS = 3_600_000;

/**
 * A clock that re-renders its caller on a fixed period, and only while it has
 * something to be a clock for.
 *
 * The board's data refreshes on mount and on window focus (`useBoard`,
 * `useAgents`), which is the right cadence for items: what changes them happens
 * outside this tab. An in-progress card's elapsed label is the one thing on the
 * board that goes stale with no event at all — `20m` becomes wrong sixty
 * seconds later whether or not anybody touches anything. So the label needs a
 * timer. The staleness split is the slow second case (#884): a refetch replaces the items and not the instant they are judged against, so the Board and
 * Archive never drop below `SLOW_CLOCK_MS`.
 *
 * `enabled` exists so a view whose readings are all finished installs no interval:
 * its output is then a pure function of props that cannot change, and a wakeup
 * a minute forever to re-render identical output is pure cost. The caller
 * decides — it is the one that knows whether anything it renders still ages.
 *
 * While enabled it also reads the clock on window focus: a background tab's timers are throttled and a suspended machine's stand still, so the moment
 * somebody comes back is the moment the reading is most likely to be old.
 *
 * Returned as a value rather than each card calling `Date.now()` itself so the
 * cards stay pure functions of their props: the board's tests pin the clock by
 * passing a number, and only this hook's own suite has to fake timers.
 */
export function useNow(enabled: boolean, periodMs: number = 60_000): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    // Read the clock fresh on enable as well as on every tick: the value may
    // have been frozen for a long time while this was disabled, and the first
    // render after switching on should not show that stale number for up to a
    // whole period.
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), periodMs);
    return () => clearInterval(id);
  }, [enabled, periodMs]);

  useWindowFocus(
    useCallback(() => {
      if (enabled) setNow(Date.now());
    }, [enabled])
  );

  return now;
}
