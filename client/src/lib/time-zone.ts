/**
 * time-zone.ts — the one home of wall-clock and calendar math on this board (#241).
 *
 * Every reading the board draws that depends on WHERE the reader is — a run's `HH:MM`, the Runs list's day groups and day headings, the today/week/month
 * windows, the tracker's rate-limit reset, a machine's usage reset, a card's created date for a full stamp, Archive's month groups — goes through a function
 * in this file, and every function here takes the zone as an explicit argument. The zone is a fact about the work, not about the screen: two devices looking at
 * the same run must read the same clock, the same day and the same week, so the board reads ONE zone, chosen on Settings › General and stored on the API host
 * (the API host's `timezone` settings document), and falls back to each browser's own zone only while nobody has chosen one. `useTimeZone` hands it out.
 *
 * Why one file, guarded by `test/guards/time-zone-guard.test.ts`: a `Date`'s local getters (`getHours`, `getDay`, `setHours` …) and the locale formatters
 * (`toLocaleTimeString`, `toLocaleDateString`) silently read the BROWSER's zone, so a single one left anywhere else reintroduces exactly the disagreement this
 * setting removes, and nothing on screen would say which reading is the odd one out. Here, every reading is `Intl.DateTimeFormat` with `timeZone` set, and the
 * guard refuses those calls in every other client file.
 *
 * Pure functions, no `Date.now()` — `now` stays the caller's parameter, the convention `run-stats.ts` and `run-range.ts` state in their own headers.
 */

/** The calendar and clock fields of one instant, read in one zone. `month` is 1–12, `weekday` is `Date#getUTCDay` order (0 = Sunday), `hour` is 0–23. */
export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
}

/** This browser's own zone — what every reading uses while the shared setting is unset. */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * One formatter per zone id, built on first use and kept for the page's life. Constructing an `Intl.DateTimeFormat` is the expensive part — far more than
 * formatting with one — and the Runs list reads a clock per row per render, so this is a memo of formatters, never of answers: nothing it holds goes stale.
 *
 * `en-US` with numeric fields only, because only the NUMBERS are read off `formatToParts`, never the text — the locale decides nothing a reader sees.
 * `hourCycle: 'h23'` rather than `hour12: false`, which renders midnight as `24` on some engines and would print `24:30` for half past midnight.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric'
    });
    formatters.set(zone, f);
  }
  return f;
}

/**
 * The calendar date and clock `ms` reads as in `zone`.
 *
 * The weekday is derived from the date with `Date.UTC` rather than asked of the formatter: a calendar date's weekday is the same in every zone, and reading
 * it as a number avoids parsing a locale's weekday name. The `% 24` folds the `24` an engine that ignores `hourCycle` would print back to `0`.
 */
export function zonedParts(ms: number, zone: string): ZonedParts {
  const parts = formatterFor(zone).formatToParts(ms);
  const field = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value ?? NaN);
  const year = field('year');
  const month = field('month');
  const day = field('day');
  return {
    year,
    month,
    day,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    hour: field('hour') % 24,
    minute: field('minute')
  };
}

/** The zone's offset from UTC at instant `ms`, in ms (east positive) — the gap between the wall clock `ms` reads as and `ms` itself, to the minute. */
function offsetAt(ms: number, zone: string): number {
  const p = zonedParts(ms, zone);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return wall - (ms - (((ms % 60_000) + 60_000) % 60_000));
}

/**
 * `<zone> · UTC+1` — the Settings select's option label, so a reader can tell two zones apart by their clocks and not only by a city's name. A whole-hour
 * offset prints bare (`UTC+1`), a part-hour one prints its minutes (`UTC+5:30`), and a zero offset prints `UTC` alone (`UTC · UTC`). The offset is the one in
 * force at `now`, so a DST zone reads its summer or winter figure honestly, and a zone this engine rejects is its bare id; `now` stays the caller's parameter like every function in this file.
 */
export function zoneOffsetLabel(zone: string, now: number): string {
  let minutes: number;
  try {
    minutes = Math.round(offsetAt(now, zone) / 60_000);
  } catch {
    // A stored zone this browser rejects (`readableZone`'s case) still has to be an option, or the select reads as its first one; it has no offset to print.
    return zone;
  }
  if (minutes === 0) return `${zone} · UTC`;
  const abs = Math.abs(minutes);
  const mm = abs % 60;
  return `${zone} · UTC${minutes < 0 ? '-' : '+'}${Math.floor(abs / 60)}${mm === 0 ? '' : `:${String(mm).padStart(2, '0')}`}`;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Epoch ms of the first instant of the calendar day `year-month-day` in `zone` — what week and month stepping use: step the calendar DATE with `Date.UTC`
 * arithmetic, then convert it here, because adding multiples of 24 h to an instant lands an hour off on every day a DST change sits between.
 *
 * Local midnight is `wall − offset`, but the offset in force at midnight is the thing being solved for, and a DST day has two. So every offset the zone
 * shows within a day either side is tried, each candidate is kept only if it really reads as `year-month-day` in `zone`, and the earliest survivor wins:
 * - an ordinary day has one offset and one candidate, at 00:00;
 * - a day whose change is at 02:00 or 03:00 (most of Europe) keeps the midnight candidate and drops, or out-ranks, the other;
 * - a day whose spring-forward skips midnight itself (America/Santiago) has no 00:00 at all — the old offset's candidate reads 01:00, the first instant that
 *   exists, and that is the answer;
 * - a fall-back from 00:00 to the previous day's 23:00 leaves the old offset's candidate reading the previous day, so it is dropped and the second midnight —
 *   the one the day actually starts on — wins.
 */
export function zonedDayStart(year: number, month: number, day: number, zone: string): number {
  const wall = Date.UTC(year, month - 1, day);
  const offsets = new Set([offsetAt(wall - MS_PER_DAY, zone), offsetAt(wall, zone), offsetAt(wall + MS_PER_DAY, zone)]);
  let best: number | null = null;
  for (const off of offsets) {
    const candidate = wall - off;
    const p = zonedParts(candidate, zone);
    if (p.year === year && p.month === month && p.day === day && (best === null || candidate < best)) best = candidate;
  }
  // Unreachable for any zone the platform ships — every day has an instant that reads as it — but a number is owed, and the plain conversion is the one
  // a day with no offset change would have produced.
  return best ?? wall - offsetAt(wall, zone);
}

/** Epoch ms of the first instant of the calendar day `ms` falls on in `zone`. */
export function startOfZonedDay(ms: number, zone: string): number {
  const p = zonedParts(ms, zone);
  return zonedDayStart(p.year, p.month, p.day, zone);
}

function pad2(n: number): string {
  return `${n}`.padStart(2, '0');
}

/**
 * `HH:MM`, 24-hour and zero-padded, in `zone` — the one clock every surface prints. Hand-shaped rather than a locale's time string so it reads `09:59` on
 * every machine, never `9:59 AM` on one, and keeps its width in the mono columns it sits in.
 */
export function formatZonedClock(ms: number, zone: string): string {
  const p = zonedParts(ms, zone);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/**
 * The weekday names every surface prints, in `ZonedParts.weekday` order (the platform's `getUTCDay` convention — index 0 is Sunday). A fixed English table
 * rather than `Intl` so a line, and its tests, do not move with the machine's locale. One home (#822): four hand copies of it had grown across `lib/`, and a
 * lowercase reader (`run-stats.ts`'s day headings) lower-cases this one rather than keeping a fifth.
 */
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/**
 * The month names the board's short dates print, January first (`ZonedParts.month - 1`). Hardcoded rather than `toLocaleString('en', { month: 'short' })`: the
 * board is a shared view of shared files, and a date that renders `aug` on one machine and `ago` on another (Catalan, same abbreviation slot) is a date two
 * people cannot talk about. Lowercase to sit with the mono meta line it prints into rather than shouting over it.
 *
 * Moved here from `item-age.ts` (#883), beside the weekday names, because `zonedDatedClock` below needs it and that file reads this one. `item-age.ts`'s card
 * dates, `item-month.ts`'s Archive subheaders, `jira-list.ts`'s Started column and `run-stats.ts`'s day headings read it from here, so the locale decision
 * above is stated once.
 */
export const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const;

/**
 * `at` as a wall clock in `zone`, named by weekday once it is not on `now`'s day: `09:00` when `at` falls on `now`'s calendar day in `zone`, else
 * `Sat 03:10`. "Today" is the zone's calendar day, not UTC's: an instant at 23:30 UTC is already the next day in Berlin, and a person reads the clock on their
 * wall. The one home of the today-or-weekday split (#822) the usage meter's reset, the Runs head's hold pill and the Jira Sessions' Started column each
 * wrote by hand — the prefixes around it (`resets`, `held until`, `~`) stay with each caller, which is where they differ.
 */
export function zonedDayClock(at: number, now: number, zone: string): string {
  const clock = formatZonedClock(at, zone);
  const then = zonedParts(at, zone);
  const today = zonedParts(now, zone);
  return then.year === today.year && then.month === today.month && then.day === today.day ? clock : `${WEEKDAYS[then.weekday]} ${clock}`;
}

/**
 * Whether `at` is recent enough for a weekday to name its day without doubt: on `now`'s zoned day or one of the six before it. The seventh day back carries
 * today's own weekday name, so from there a reading needs the date. The one boundary `zonedDatedClock` and the Jira Sessions' Started column (`startedLabel`)
 * share; a stamp later than `now` (clock skew) is inside it.
 *
 * The six days are calendar days, stepped as `zonedDayStart` says to. Six times 24 h back from midnight lands an hour off when a DST change sits between: in
 * spring it let in the last hour of the seventh day, which then read as today's weekday, and in autumn it left out the first hour of the sixth.
 */
export function withinZonedWeek(at: number, now: number, zone: string): boolean {
  const today = zonedParts(now, zone);
  const sixth = new Date(Date.UTC(today.year, today.month - 1, today.day - 6));
  return at >= zonedDayStart(sixth.getUTCFullYear(), sixth.getUTCMonth() + 1, sixth.getUTCDate(), zone);
}

/**
 * `at` as a wall clock that also says which day it means: `09:12` today, `Mon 09:12` within the last six days, `12 oct 09:12` before that. For a stamp that
 * may be days old where nothing beside it carries a date (#883) — a tick, a halt, a watchdog event, a crashed run's last heartbeat — since a bare `09:12`
 * reads as this morning's. A clock inside something that already names its day keeps `formatClock`; `test/guards/one-home.test.ts` lists those.
 */
export function zonedDatedClock(at: number, now: number, zone: string): string {
  if (withinZonedWeek(at, now, zone)) return zonedDayClock(at, now, zone);
  const p = zonedParts(at, zone);
  return `${p.day} ${MONTHS[p.month - 1]} ${formatZonedClock(at, zone)}`;
}

/**
 * The zone a reading may actually be drawn in: `stored` when this browser's engine accepts it, else `browser`. The stored id was picked on whichever device
 * last saved it, from THAT engine's list, so a newer IANA id (`America/Coyhaique`) can reach a browser whose ICU predates it — and `Intl.DateTimeFormat`
 * throws a `RangeError` on an id it does not know, which mid-render takes the whole board down on that device, on every reload. Falling back to the
 * browser's own zone draws that one device as if the setting were unset; Settings still shows the stored id (`timeZoneOptions` keeps it), so the
 * disagreement is visible where it can be fixed.
 */
export function readableZone(stored: string | null, browser: string): string {
  if (stored === null) return browser;
  try {
    formatterFor(stored);
    return stored;
  } catch {
    return browser;
  }
}

/**
 * The Settings select's zones: every id the platform lists, plus `UTC` — which `Intl.supportedValuesOf('timeZone')` leaves out on current engines although
 * every engine accepts it — plus `current` when it is set and missing, so a stored zone this browser does not list still shows as the selected value rather
 * than the select silently reading as the first option. De-duplicated and sorted.
 */
export function timeZoneOptions(current: string | null): string[] {
  const zones = new Set(Intl.supportedValuesOf('timeZone'));
  zones.add('UTC');
  if (current !== null) zones.add(current);
  return [...zones].sort();
}
