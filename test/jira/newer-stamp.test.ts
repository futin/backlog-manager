import { newerStamp } from '../../client/src/lib/newer-stamp';

/** `client/src/lib/newer-stamp.ts`, the one "this stamp is later" (#1141): the Jira board's list, its band and the mentions page all ask it. */
describe('newerStamp', () => {
  const early = '2026-10-16T12:00:00.000Z';
  const late = '2026-10-16T12:00:01.000Z';

  it.each<[string, string, string | null, boolean]>([
    ['later', late, early, true],
    ['earlier', early, late, false],
    ['the same', early, early, false],
    ['the same instant, spelled another way', '2026-10-16T14:00:00+02:00', early, false],
    ['against no stamp', early, null, true],
    ['against an unreadable stamp', early, 'never', true],
    ['an unreadable stamp itself', 'never', early, false],
    ['an unreadable stamp against none', 'never', null, false]
  ])('%s', (_name, a, b, expected) => {
    expect(newerStamp(a, b)).toBe(expected);
  });
});
