import { CLAIM_HEARTBEAT_SKEW_MS, claimsByIssue, parseClaim, renderClaim, type ParsedClaim } from '../../server/src/tracker/claim';
import type { GithubComment } from '../../server/src/tracker/github.client';
import { groomQueueByIssue, isNextList } from '../../server/src/tracker/groom-queue';
import type { WriterLookup } from '../../server/src/tracker/trust.util';
import { RUN_STALE_MS } from '../../shared/types';
import type { ClaimRecord } from '../../shared/types';

/**
 * Which issues a groom somewhere still means to come to, read off its claims. Pure over parsed claims and a clock it is handed, so every row of the lifetime
 * table is one line here: one minute inside the limit and one minute past it.
 */

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const MINUTE = 60_000;
const LIMIT = RUN_STALE_MS / MINUTE;

/** The stamp `minutes` before `NOW`; a negative number is ahead of it. */
const ago = (minutes: number): string => new Date(NOW - minutes * MINUTE).toISOString();

const released = (reason: string, minutes = 0): Partial<ClaimRecord> => ({ released: { at: ago(minutes), reason, by: 's-a' } });

function claim(commentId: number, over: Partial<ClaimRecord> = {}): ParsedClaim {
  return {
    commentId,
    record: {
      v: 1,
      session: 's-a',
      host: 'u@mac',
      phase: 'groom',
      at: ago(30),
      heartbeat: ago(1),
      counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
      ...over
    }
  };
}

const onPro: Partial<ClaimRecord> = { session: 's-b', host: 'u@pro' };

/** What a claims map queues at `NOW`, as a plain object so a whole answer is one assertion. */
const queued = (...claims: Array<[number, ParsedClaim[]]>) => Object.fromEntries(groomQueueByIssue(new Map(claims), NOW));

const A = { session: 's-a', host: 'u@mac' };
const B = { session: 's-b', host: 'u@pro' };

describe("groomQueueByIssue — a session's list", () => {
  it('queues every listed issue under the session and its host, and never the claimed one', () => {
    expect(queued([41, [claim(100, { next: [42, 43] })]])).toEqual({ 42: A, 43: A });
  });

  it('leaves host out when the claim has none', () => {
    const [entry] = groomQueueByIssue(new Map([[41, [claim(100, { host: undefined, next: [42] })]]]), NOW).values();
    expect(entry).toStrictEqual({ session: 's-a' });
  });

  it('drops the claimed issue from its own list', () => {
    expect(queued([41, [claim(100, { next: [41, 42] })]])).toEqual({ 42: A });
  });

  it('reads nothing off an execute claim, and keeps the groom list beside it', () => {
    expect(queued([41, [claim(100, { phase: 'execute', next: [42] })]])).toEqual({});
    expect(queued([41, [claim(100, { next: [42] })]], [44, [claim(101, { phase: 'execute', next: [45] })]])).toEqual({ 42: A });
  });
});

describe('groomQueueByIssue — the newest claim replaces the list before it', () => {
  const older = claim(100, { next: [42, 43], ...released('stopped', 1) });

  it.each([42, 40])('reads only the newer claim, taken on #%i', (issue) => {
    expect(queued([41, [older]], [issue, [claim(101, { next: [43] })]])).toEqual({ 43: A });
    expect(queued([issue, [claim(101, { next: [43] })]], [41, [older]])).toEqual({ 43: A });
  });

  it.each([42, 40])('queues nothing once the newer claim on #%i lists nothing', (issue) => {
    expect(queued([41, [older]], [issue, [claim(101)]])).toEqual({});
  });

  it('skips a newer claim that lost its race', () => {
    expect(queued([41, [older]], [42, [claim(101, { next: [43], ...released('lost') })]])).toEqual({ 42: A, 43: A });
  });
});

describe('groomQueueByIssue — how long a list counts', () => {
  const rows: Array<[string, (minutes: number) => Partial<ClaimRecord>]> = [
    ['unreleased, by its heartbeat', (minutes) => ({ heartbeat: ago(minutes) })],
    ['released as stopped, by the release', (minutes) => ({ heartbeat: ago(LIMIT * 4), ...released('stopped', minutes) })],
    ['released as abandoned, by the release', (minutes) => ({ heartbeat: ago(LIMIT * 4), ...released('abandoned', minutes) })]
  ];

  it.each(rows)('%s', (_name, over) => {
    expect(queued([41, [claim(100, { next: [42], ...over(LIMIT - 1) })]])).toEqual({ 42: A });
    expect(queued([41, [claim(100, { next: [42], ...over(LIMIT + 1) })]])).toEqual({});
  });

  it.each(['aborted', 'stale', 'resumed'])('not at all once released as %s', (reason) => {
    const release = { released: { at: new Date(NOW - 1000).toISOString(), reason, by: 's-a' } };
    expect(queued([41, [claim(100, { next: [42], ...release })]])).toEqual({});
  });

  it('refuses a release stamp that does not parse or lies past the clock skew', () => {
    const skew = CLAIM_HEARTBEAT_SKEW_MS / MINUTE;
    expect(queued([41, [claim(100, { next: [42], released: { at: 'not a date', reason: 'stopped', by: 's-a' } })]])).toEqual({});
    expect(queued([41, [claim(100, { next: [42], ...released('stopped', -(skew - 1)) })]])).toEqual({ 42: A });
    expect(queued([41, [claim(100, { next: [42], ...released('stopped', -(skew + 1)) })]])).toEqual({});
  });

  it('refuses a heartbeat that does not parse', () => {
    expect(queued([41, [claim(100, { next: [42], heartbeat: 'not a date' })]])).toEqual({});
  });

  it('shows the session that counts longest when two list one issue, in either map order', () => {
    const a: [number, ParsedClaim[]] = [41, [claim(100, { next: [44], heartbeat: ago(5) })]];
    const b: [number, ParsedClaim[]] = [47, [claim(101, { ...onPro, next: [44], heartbeat: ago(1) })]];
    expect(queued(a, b)).toEqual({ 44: B });
    expect(queued(b, a)).toEqual({ 44: B });
  });
});

const BAD_LISTS: unknown[] = [[], [0], [-1], [1.5], ['42'], [42, 42], '42', null];

describe('isNextList', () => {
  it('accepts distinct positive integers', () => {
    expect(isNextList([42])).toBe(true);
    expect(isNextList([42, 43])).toBe(true);
  });

  it.each(BAD_LISTS.map((value) => [JSON.stringify(value), value]))('refuses %s, and a claim that carries it queues nothing', (_name, value) => {
    expect(isNextList(value)).toBe(false);
    expect(queued([41, [claim(100, { next: value as number[] })]])).toEqual({});
  });
});

describe('groomQueueByIssue — off real comments', () => {
  const NO_WRITERS: WriterLookup = () => undefined;

  const comment = (record: ClaimRecord, over: Partial<GithubComment> = {}): GithubComment => ({
    id: 100,
    issue_url: 'https://api.github.com/repos/futin/x/issues/41',
    body: renderClaim(record),
    html_url: 'https://github.com/futin/x/issues/41#issuecomment-100',
    user: { login: 'futin' },
    created_at: ago(1),
    updated_at: ago(1),
    ...over
  });

  it("queues nothing off an outsider's comment", () => {
    const record = claim(100, { next: [45] }).record;
    const read = (association: string) => Object.fromEntries(groomQueueByIssue(claimsByIssue([comment(record, { author_association: association })], NO_WRITERS), NOW));
    expect(read('OWNER')).toEqual({ 45: A });
    expect(read('NONE')).toEqual({});
  });

  it.each(BAD_LISTS.map((value) => [JSON.stringify(value), value]))('still parses a claim whose next is %s', (_name, value) => {
    expect(parseClaim(comment(claim(100, { next: value as number[] }).record), NO_WRITERS)).toMatchObject({ session: 's-a', phase: 'groom' });
  });
});
