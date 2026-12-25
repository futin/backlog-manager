import {
  WEEKDAYS,
  formatZonedClock,
  readableZone,
  startOfZonedDay,
  timeZoneOptions,
  withinZonedWeek,
  zoneOffsetLabel,
  zonedDatedClock,
  zonedDayClock,
  zonedDayStart,
  zonedParts
} from '../../client/src/lib/time-zone';
import { usageHoldChipText } from '../../client/src/lib/usage-hold';
import { resetClockText } from '../../client/src/lib/dashboards';
import { formatDatedClock } from '../../client/src/lib/run-time';

/**
 * The zone helper every board reading goes through (#241). Every case names its zone, so nothing here depends on the `TZ` the run happens under — the
 * global `America/New_York` pin (`test/helpers/global-setup.ts`) included. Instants are UTC; the expected values were computed with `Intl` and checked by hand
 * against each zone's offset on that day.
 */
const at = (iso: string): number => Date.parse(iso);

describe('zonedParts', () => {
  const ms = at('2026-09-01T22:30:00Z');

  it.each([
    ['UTC', { year: 2026, month: 9, day: 1, weekday: 2, hour: 22, minute: 30 }],
    ['Europe/Belgrade', { year: 2026, month: 9, day: 2, weekday: 3, hour: 0, minute: 30 }],
    ['America/New_York', { year: 2026, month: 9, day: 1, weekday: 2, hour: 18, minute: 30 }],
    ['Asia/Kolkata', { year: 2026, month: 9, day: 2, weekday: 3, hour: 4, minute: 0 }]
  ])('reads 2026-09-01T22:30Z in %s', (zone, expected) => {
    expect(zonedParts(ms, zone)).toEqual(expected);
  });

  it('reads the hour before a DST jump as the old offset', () => {
    expect(zonedParts(at('2026-03-29T00:30:00Z'), 'Europe/Belgrade')).toMatchObject({ year: 2026, month: 3, day: 29, hour: 1, minute: 30 });
  });
});

describe('startOfZonedDay', () => {
  it('a DST-start day starts at the old offset’s midnight', () => {
    expect(startOfZonedDay(at('2026-03-29T12:00:00Z'), 'Europe/Belgrade')).toBe(at('2026-03-28T23:00:00Z'));
  });

  it('a DST-end day starts at the summer offset’s midnight', () => {
    expect(startOfZonedDay(at('2026-10-25T12:00:00Z'), 'Europe/Belgrade')).toBe(at('2026-10-24T22:00:00Z'));
  });

  it('a half-hour offset', () => {
    expect(startOfZonedDay(at('2026-10-01T20:00:00Z'), 'Asia/Kolkata')).toBe(at('2026-10-01T18:30:00Z'));
  });

  it('a day whose midnight does not exist starts at the first instant that does (01:00)', () => {
    expect(startOfZonedDay(at('2026-09-06T15:00:00Z'), 'America/Santiago')).toBe(at('2026-09-06T04:00:00Z'));
  });

  it('agrees with zonedDayStart on the calendar date', () => {
    expect(zonedDayStart(2026, 3, 29, 'Europe/Belgrade')).toBe(at('2026-03-28T23:00:00Z'));
  });
});

describe('formatZonedClock', () => {
  it('prints half past midnight as 00:30, never 24:30', () => {
    expect(formatZonedClock(at('2026-09-01T22:30:00Z'), 'Europe/Belgrade')).toBe('00:30');
  });
});

/**
 * #883: the clock for a stamp that may be days old. Its first caller printed a halt from last week as a bare `20:15`, the reading today's ticks have. Read in
 * Berlin (UTC+2 on these days) against stamps late in the UTC evening, so a helper that split the days in UTC names the wrong one in every case but the last.
 */
describe('zonedDatedClock', () => {
  // Thursday 22 Oct 2026, 14:00 in Berlin.
  const now = at('2026-10-22T12:00:00Z');
  const berlin = (iso: string): string => zonedDatedClock(at(iso), now, 'Europe/Berlin');

  it('prints the bare clock for today, and today is the zone’s: 22:30 UTC on the 21st is already the 22nd', () => {
    expect(berlin('2026-10-21T22:30:00Z')).toBe('00:30');
    expect(zonedDatedClock(at('2026-10-21T22:30:00Z'), now, 'UTC')).toBe('Wed 22:30');
  });

  it('names the weekday three days back', () => {
    expect(berlin('2026-10-18T22:30:00Z')).toBe('Mon 00:30');
  });

  it('names the weekday up to six days back, and the date from the seventh, where that weekday’s name would be today’s', () => {
    expect(berlin('2026-10-15T22:30:00Z')).toBe('Fri 00:30');
    expect(berlin('2026-10-15T21:30:00Z')).toBe('15 oct 23:30');
  });

  it('prints the date three weeks back', () => {
    expect(berlin('2026-10-01T07:12:00Z')).toBe('1 oct 09:12');
  });

  it('withinZonedWeek is the one boundary: midnight of the sixth day back is inside, the instant before it is not', () => {
    expect(withinZonedWeek(at('2026-10-15T22:00:00Z'), now, 'Europe/Berlin')).toBe(true);
    expect(withinZonedWeek(at('2026-10-15T21:59:59Z'), now, 'Europe/Berlin')).toBe(false);
  });

  // The six days are calendar days. Counted as 144 hours, each of these windows starts an hour off, because one of its days is 23 or 25 hours long.
  it('a spring-forward inside the window does not let the seventh day back in under today’s weekday name', () => {
    // Monday 30 Mar 2026, 10:00 in Berlin; the clocks went forward on Sunday the 29th, and Monday the 23rd is the seventh day back.
    const spring = at('2026-03-30T08:00:00Z');
    expect(zonedDatedClock(at('2026-03-23T22:30:00Z'), spring, 'Europe/Berlin')).toBe('23 mar 23:30');
    expect(withinZonedWeek(at('2026-03-23T22:59:59Z'), spring, 'Europe/Berlin')).toBe(false);
    expect(zonedDatedClock(at('2026-03-23T23:00:00Z'), spring, 'Europe/Berlin')).toBe('Tue 00:00');
  });

  it('a fall-back inside the window does not push the first hour of the sixth day out of it', () => {
    // Monday 26 Oct 2026, 10:00 in Berlin; the clocks went back on Sunday the 25th, and Tuesday the 20th is the sixth day back.
    const autumn = at('2026-10-26T09:00:00Z');
    expect(zonedDatedClock(at('2026-10-19T22:30:00Z'), autumn, 'Europe/Berlin')).toBe('Tue 00:30');
    expect(withinZonedWeek(at('2026-10-19T22:00:00Z'), autumn, 'Europe/Berlin')).toBe(true);
    expect(zonedDatedClock(at('2026-10-19T21:59:00Z'), autumn, 'Europe/Berlin')).toBe('19 oct 23:59');
  });

  it('steps back over a month boundary', () => {
    // Tuesday 3 Mar 2026: the sixth day back is Wednesday 25 Feb.
    const march = at('2026-03-03T12:00:00Z');
    expect(zonedDatedClock(at('2026-02-25T00:00:00Z'), march, 'UTC')).toBe('Wed 00:00');
    expect(zonedDatedClock(at('2026-02-24T23:59:00Z'), march, 'UTC')).toBe('24 feb 23:59');
  });

  it('formatDatedClock is the same reading off a stamp, null when it will not parse', () => {
    expect(formatDatedClock('2026-10-18T22:30:00Z', now, 'Europe/Berlin')).toBe('Mon 00:30');
    expect(formatDatedClock('not-a-date', now, 'Europe/Berlin')).toBeNull();
    expect(formatDatedClock(undefined, now, 'Europe/Berlin')).toBeNull();
  });
});

// #822: the one home of the today-or-weekday split three surfaces wrote by hand. 2027-01-15 is a Friday.
describe('zonedDayClock', () => {
  const now = at('2027-01-15T06:00:00Z');

  it('prints the bare clock on now’s zoned day', () => {
    expect(zonedDayClock(at('2027-01-15T09:00:00Z'), now, 'UTC')).toBe('09:00');
  });

  it('names the weekday on the next zoned day', () => {
    expect(zonedDayClock(at('2027-01-16T03:10:00Z'), now, 'UTC')).toBe('Sat 03:10');
  });

  it('reads "today" in the zone, not UTC: 23:30 UTC is already Saturday in Berlin', () => {
    expect(zonedDayClock(at('2027-01-15T23:30:00Z'), now, 'UTC')).toBe('23:30');
    expect(zonedDayClock(at('2027-01-15T23:30:00Z'), now, 'Europe/Berlin')).toBe('Sat 00:30');
  });

  it('WEEKDAYS is ZonedParts.weekday order, Sunday first', () => {
    expect(WEEKDAYS[zonedParts(at('2027-01-17T12:00:00Z'), 'UTC').weekday]).toBe('Sun');
    expect(WEEKDAYS).toHaveLength(7);
  });

  it('the hold pill and the usage meter print the same time token for one reset', () => {
    const until = '2027-01-16T02:10:00Z';
    const pill = usageHoldChipText({ until, resetKnown: true } as Parameters<typeof usageHoldChipText>[0], Date.parse('2027-01-15T10:00:00Z'), 'Europe/Berlin');
    const meter = resetClockText(until, Date.parse('2027-01-15T10:00:00Z'), 'Europe/Berlin');
    expect(pill).toBe('Usage limit · held until Sat 03:10');
    expect(meter).toBe('resets Sat 03:10');
  });
});

describe('timeZoneOptions', () => {
  it('lists UTC and the platform zones, sorted', () => {
    const zones = timeZoneOptions(null);
    expect(zones).toContain('UTC');
    expect(zones).toContain('Europe/Belgrade');
    expect(zones).toEqual([...zones].sort());
  });

  it('keeps a stored zone the platform does not list', () => {
    expect(timeZoneOptions('Mars/Olympus')).toContain('Mars/Olympus');
  });
});

describe('readableZone', () => {
  it('is the stored zone when this engine accepts it', () => {
    expect(readableZone('Europe/Belgrade', 'America/New_York')).toBe('Europe/Belgrade');
  });

  it('is the browser zone while nothing is stored', () => {
    expect(readableZone(null, 'America/New_York')).toBe('America/New_York');
  });

  it('is the browser zone for a stored id this engine rejects, rather than throwing', () => {
    expect(readableZone('Mars/Olympus', 'America/New_York')).toBe('America/New_York');
  });
});

describe('zoneOffsetLabel', () => {
  const JAN = Date.UTC(2026, 0, 15, 12);
  const JUL = Date.UTC(2026, 6, 15, 12);

  it('prints a whole-hour offset bare and a part-hour one with its minutes', () => {
    expect(zoneOffsetLabel('Europe/Belgrade', JAN)).toBe('Europe/Belgrade · UTC+1');
    expect(zoneOffsetLabel('Asia/Kolkata', JAN)).toBe('Asia/Kolkata · UTC+5:30');
    expect(zoneOffsetLabel('Asia/Kathmandu', JAN)).toBe('Asia/Kathmandu · UTC+5:45');
  });

  it('prints a west offset with a minus, and zero as a bare UTC', () => {
    expect(zoneOffsetLabel('America/New_York', JAN)).toBe('America/New_York · UTC-5');
    expect(zoneOffsetLabel('America/St_Johns', JAN)).toBe('America/St_Johns · UTC-3:30');
    expect(zoneOffsetLabel('UTC', JAN)).toBe('UTC · UTC');
  });

  it('reads the offset in force at `now`, so a DST zone moves with the season', () => {
    expect(zoneOffsetLabel('Europe/Belgrade', JUL)).toBe('Europe/Belgrade · UTC+2');
  });

  it('returns the bare id for a zone this engine rejects, instead of throwing', () => {
    expect(zoneOffsetLabel('Mars/Olympus', JAN)).toBe('Mars/Olympus');
  });
});
