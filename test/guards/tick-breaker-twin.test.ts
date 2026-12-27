import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTickFile, streakOf } from '../../server/src/tick/tick-breaker.util';
import { POINTS, TICK_CAP_LIMITS, TICK_HALT_LIMITS, TICK_USAGE_LIMITS, type TickRecentEntry } from '../../shared/types';
import { runMjs } from '../helpers/mjs-twin';

/**
 * #822 (audit F-20261215T200522-371a133-7): the tick breaker is written twice — `skills/backlog-tick/tools/tick-breaker.mjs`, which `tick.mjs decide` reads to
 * halt a project, and `server/src/tick/tick-breaker.util.ts`, which the board's Runs › Ticks page reads to say whether that project is halted. A skill's
 * `tools/` may not import `shared/` or `server/`, so the copy has to stay; before this guard the only thing holding the two together was two suites that each
 * carried "the same table, row for row" by hand, which nothing checked — a row changed on one side left the other side green.
 *
 * This suite RUNS both copies over the same inputs, the `claim-window-twin.test.ts` shape: the constants against `shared/types.ts`'s limits, the streak walk
 * over one case table, and the settings reader over one set of `tick.json` bodies, field by field. A red case means the copies disagree — change both, never
 * only the side this suite reads.
 */

// Times are strictly increasing minutes of one hour.
const T = (n: number): string => `2026-10-22T10:${String(n).padStart(2, '0')}:00.000Z`;
const e = (n: number, outcome: string): TickRecentEntry => ({ at: T(n), id: `bug-${n}`, kind: 'execute', outcome, reason: '' });

const STREAK_CASES: Array<[string, unknown, string | undefined]> = [
  ['empty recent', [], undefined],
  ['all ok', [e(1, 'ok'), e(2, 'ok')], undefined],
  ['three trailing failures', [e(1, 'ok'), e(2, 'failed'), e(3, 'failed'), e(4, 'failed')], undefined],
  ['failures broken by an ok', [e(1, 'failed'), e(2, 'ok'), e(3, 'failed')], undefined],
  ['released inside a failed run', [e(1, 'failed'), e(2, 'released'), e(3, 'failed')], undefined],
  ['resetAt after the last failure', [e(1, 'failed'), e(2, 'failed')], T(5)],
  ['resetAt between failures', [e(1, 'failed'), e(2, 'failed'), e(3, 'failed')], T(2)],
  ['unparseable resetAt', [e(1, 'failed'), e(2, 'failed')], 'not a date'],
  ['unparseable at stops the walk', [e(1, 'failed'), { ...e(2, 'failed'), at: 'garbage' }, e(3, 'failed')], undefined],
  ['recent not an array', 'nope', undefined]
];

const FILE_BODIES: Array<[string, string]> = [
  ['valid', JSON.stringify({ haltAfter: 5, maxPlans: 4, maxPrs: 6, lowRiskAutoMerge: true, maxUsage: 70, maxPoints: 8 })],
  ['out of range high', JSON.stringify({ haltAfter: 99, maxPlans: 99, maxPrs: 99, maxUsage: 101, maxPoints: 99 })],
  ['out of range low', JSON.stringify({ haltAfter: 0, maxPlans: -3, maxPrs: 0, maxUsage: 0, maxPoints: 0 })],
  ['floats', JSON.stringify({ haltAfter: 2.5, maxPlans: 1.5, maxPrs: 3.2, maxUsage: 50.5, maxPoints: 2.5 })],
  ['strings', JSON.stringify({ haltAfter: '5', maxPlans: '4', maxPrs: '6', maxUsage: '70', maxPoints: '5', lowRiskAutoMerge: 'true' })],
  ['nulls', JSON.stringify({ haltAfter: null, maxPlans: null, maxPrs: null, maxUsage: null, maxPoints: null, lowRiskAutoMerge: null })],
  ['a score between two', JSON.stringify({ maxPoints: 4 })],
  ['missing keys', JSON.stringify({})],
  ['lowRiskAutoMerge 1', JSON.stringify({ lowRiskAutoMerge: 1 })]
];

const FIELDS = ['haltAfter', 'maxPlans', 'maxPrs', 'maxUsage', 'maxPoints', 'lowRiskAutoMerge'] as const;

describe('the tick breaker is one rule in tick-breaker.mjs and server/src/tick/tick-breaker.util.ts', () => {
  let dir: string;
  let files: string[];
  let tool: {
    constants: Record<string, number>;
    streaks: Array<{ streak: number; since: string | null }>;
    reads: Array<Record<string, unknown>>;
    points: number[];
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tick-breaker-twin-'));
    files = FILE_BODIES.map(([, body], i) => {
      const file = join(dir, `tick-${i}.json`);
      writeFileSync(file, body);
      return file;
    });
    tool = runMjs(
      { b: 'skills/backlog-tick/tools/tick-breaker.mjs', lib: 'skills/backlog-tick/tools/tick-lib.mjs' },
      `const { HALT_DEFAULT, HALT_MIN, HALT_MAX, MAX_PLANS_DEFAULT, MAX_PRS_DEFAULT, CAP_MIN, CAP_MAX, USAGE_MIN, USAGE_MAX } = m.b;
       return {
         constants: { HALT_DEFAULT, HALT_MIN, HALT_MAX, MAX_PLANS_DEFAULT, MAX_PRS_DEFAULT, CAP_MIN, CAP_MAX, USAGE_MIN, USAGE_MAX },
         streaks: input.streaks.map(([recent, resetAt]) => m.b.streakOf(recent, resetAt ?? undefined)),
         reads: input.files.map((f) => m.b.readTickSettings(f)),
         points: m.lib.POINTS
       };`,
      { streaks: STREAK_CASES.map(([, recent, resetAt]) => [recent, resetAt ?? null]), files }
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('both caps share one range, since the tool has one CAP_MIN/CAP_MAX pair', () => {
    expect(TICK_CAP_LIMITS.maxPlans.min).toBe(TICK_CAP_LIMITS.maxPrs.min);
    expect(TICK_CAP_LIMITS.maxPlans.max).toBe(TICK_CAP_LIMITS.maxPrs.max);
  });

  it.each([
    ['HALT_DEFAULT', TICK_HALT_LIMITS.default],
    ['HALT_MIN', TICK_HALT_LIMITS.min],
    ['HALT_MAX', TICK_HALT_LIMITS.max],
    ['MAX_PLANS_DEFAULT', TICK_CAP_LIMITS.maxPlans.default],
    ['MAX_PRS_DEFAULT', TICK_CAP_LIMITS.maxPrs.default],
    ['CAP_MIN', TICK_CAP_LIMITS.maxPlans.min],
    ['CAP_MAX', TICK_CAP_LIMITS.maxPlans.max],
    ['USAGE_MIN', TICK_USAGE_LIMITS.min],
    ['USAGE_MAX', TICK_USAGE_LIMITS.max]
  ])('tick-breaker.mjs %s equals shared/types.ts', (name, expected) => {
    expect({ [name]: tool.constants[name] }).toEqual({ [name]: expected });
  });

  it('tick-lib.mjs POINTS equals shared/types.ts, the list maxPoints is read against', () => {
    expect(tool.points).toEqual([...POINTS]);
  });

  it.each(STREAK_CASES.map((c, i) => [c[0], i] as const))('streakOf agrees: %s', (_name, i) => {
    const [, recent, resetAt] = STREAK_CASES[i];
    expect(tool.streaks[i]).toEqual(streakOf(recent as readonly TickRecentEntry[], resetAt));
  });

  it.each(FILE_BODIES.map((c, i) => [c[0], i] as const))('readTickSettings and readTickFile agree: %s', (_name, i) => {
    const server = readTickFile(files[i]);
    const mine = tool.reads[i];
    expect(server.ok).toBe(true);
    expect(mine.ok).toBe(true);
    for (const field of FIELDS) {
      expect({ [field]: mine[field] }).toEqual({ [field]: (server as Record<string, unknown>)[field] });
    }
  });
});
