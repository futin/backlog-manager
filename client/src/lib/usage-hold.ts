import { zonedDayClock } from './time-zone';
import type { UsageHold } from '../../../shared/types';

/**
 * The Runs head's hold pill (#628): `Usage limit · held until 09:00` on the reset's own day, `… held until Sat 03:10` on a later one, in the board's shared
 * zone — the clock every run time on the board prints in, and the same today/weekday split `resetClockText` (`lib/dashboards.ts`) draws for the usage meter,
 * so the two readings of one reset never word it two ways. "Today" is `now`'s calendar day in that zone, not UTC's: a reset at 23:30 UTC is already Saturday
 * in Berlin, and a person reads the clock on their wall.
 *
 * `~` leads the whole time when the reset is a guess (`resetKnown: false` — the transcript named none, or one implausibly far off, and the tool clamped it),
 * because a precise-looking clock on a guess is a promise the board cannot keep.
 *
 * `null` once `until` has passed or does not parse: the hold is over, the watchdog is about to resume the run, and a pill saying "held until" a time already
 * behind the reader would read as a bug. The pill is drawn only for a non-null answer.
 */
export function usageHoldChipText(h: UsageHold, nowMs: number, zone: string): string | null {
  const at = Date.parse(h.until);
  if (Number.isNaN(at) || at <= nowMs) return null;
  return `Usage limit · held until ${h.resetKnown ? '' : '~'}${zonedDayClock(at, nowMs, zone)}`;
}

/**
 * Where the hold came from, for the pill's `title`: the transcript that hit the limit (which item, in which run, and the limit's own words), or the usage
 * meter that read a full window. Two sources because the server combines two — the hold file a session wrote and the meter the watchdog read — and a person
 * deciding whether to trust the hold needs to know which one they are looking at.
 */
export function usageHoldChipTitle(h: UsageHold): string {
  if (h.source === 'meter') {
    const window = h.window === 'seven_day' ? 'weekly' : '5-hour';
    return `usage meter (${window} window full)`;
  }
  const head = `transcript of ${h.itemId ?? 'an item'} in ${h.runId ?? 'a run'}`;
  return h.message ? `${head} — ${h.message}` : head;
}
