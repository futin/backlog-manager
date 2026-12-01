import { usageHoldChipText, usageHoldChipTitle } from '../../client/src/lib/usage-hold';
import type { UsageHold } from '../../shared/types';

// The Runs head's hold pill (#628). Every clock is Europe/Berlin (UTC+1 in January) against a fixed `now`, so the day split is the board zone's, not UTC's.
const ZONE = 'Europe/Berlin';
const NOW = Date.parse('2027-01-15T07:00:00Z');

function hold(over: Partial<UsageHold> = {}): UsageHold {
  return {
    until: '2027-01-15T08:00:00Z',
    resetKnown: true,
    source: 'transcript',
    window: null,
    message: null,
    project: '/p',
    runId: 'run-20270115-060000',
    itemId: 'task-9',
    ...over
  };
}

describe('usageHoldChipText', () => {
  it('names the clock alone for a reset later today', () => {
    expect(usageHoldChipText(hold(), NOW, ZONE)).toBe('Usage limit · held until 09:00');
  });

  it('names the weekday for a reset on a later day', () => {
    expect(usageHoldChipText(hold({ until: '2027-01-16T02:10:00Z' }), NOW, ZONE)).toBe('Usage limit · held until Sat 03:10');
  });

  it("compares the day in the board's zone, not UTC's", () => {
    // Still the 15th in UTC, already the 16th in Berlin.
    expect(usageHoldChipText(hold({ until: '2027-01-15T23:30:00Z' }), NOW, ZONE)).toBe('Usage limit · held until Sat 00:30');
  });

  it('marks a guessed reset with a leading ~', () => {
    expect(usageHoldChipText(hold({ until: '2027-01-15T07:30:00Z', resetKnown: false }), NOW, ZONE)).toBe('Usage limit · held until ~08:30');
  });

  it('puts the ~ before the whole time, weekday included', () => {
    expect(usageHoldChipText(hold({ until: '2027-01-16T02:10:00Z', resetKnown: false }), NOW, ZONE)).toBe('Usage limit · held until ~Sat 03:10');
  });

  it('draws nothing once the reset has passed, or for an until that does not parse', () => {
    expect(usageHoldChipText(hold({ until: '2027-01-15T07:00:00Z' }), NOW, ZONE)).toBeNull();
    expect(usageHoldChipText(hold({ until: '2027-01-15T06:00:00Z' }), NOW, ZONE)).toBeNull();
    expect(usageHoldChipText(hold({ until: 'soon' }), NOW, ZONE)).toBeNull();
  });
});

describe('usageHoldChipTitle', () => {
  it('names the transcript, the item, the run and the limit message', () => {
    expect(usageHoldChipTitle(hold({ message: "You've hit your session limit" }))).toBe(
      "transcript of task-9 in run-20270115-060000 — You've hit your session limit"
    );
  });

  it('names the meter window that is full', () => {
    const meter = { source: 'meter' as const, runId: null, itemId: null, project: null };
    expect(usageHoldChipTitle(hold({ ...meter, window: 'five_hour' }))).toBe('usage meter (5-hour window full)');
    expect(usageHoldChipTitle(hold({ ...meter, window: 'seven_day' }))).toBe('usage meter (weekly window full)');
  });
});
