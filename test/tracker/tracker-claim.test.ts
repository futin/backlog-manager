import {
  CLAIM_HEARTBEAT_SKEW_MS,
  claimsFor,
  currentClaim,
  isLive,
  newestClaim,
  parseClaim,
  renderClaim,
  trustedAssociation,
  winner,
  writerLogins,
  type WriterLookup
} from '../../server/src/tracker/claim';
import { CLAIM_MARKER, CLAIM_STALE_MS } from '../../shared/types';
import type { ClaimRecord } from '../../shared/types';
import type { GithubComment } from '../../server/src/tracker/github.client';

/**
 * The claim protocol's readable half (task-46, spec §6.3), one case per row.
 *
 * Every function under test is pure over values handed to it, which is the
 * point: the WRITING half is a sequence of network calls with a settle window
 * in the middle, and a suite that could only drive it through that sequence
 * would have no way to state "exactly `CLAIM_STALE_MS` old is dead" as a case.
 * Here it is one line.
 */

const NOW = Date.parse('2026-09-18T12:00:00.000Z');

/** A lookup that has resolved nobody — what a fresh process reads before the poller's first permission check. Every fixture below with no
 *  `author_association` reads as trusted without asking it, so this changes nothing for them; the #595 rows pass their own. */
const NO_WRITERS: WriterLookup = () => undefined;

/** A lookup answering `verdict` for every login — the two ends of #595's write check. */
const writers =
  (verdict: boolean | undefined): WriterLookup =>
  () =>
    verdict;

function record(over: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    v: 1,
    session: 'A',
    phase: 'groom',
    at: '2026-09-18T11:50:00.000Z',
    heartbeat: '2026-09-18T11:59:00.000Z',
    counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
    ...over
  };
}

function comment(over: Partial<GithubComment> = {}): GithubComment {
  return {
    id: 100,
    issue_url: 'https://api.github.com/repos/futin/x/issues/31',
    body: renderClaim(record()),
    html_url: 'https://github.com/futin/x/issues/31#issuecomment-100',
    user: { login: 'futin' },
    created_at: '2026-09-18T11:50:00Z',
    updated_at: '2026-09-18T11:59:00Z',
    ...over
  };
}

describe('renderClaim / parseClaim', () => {
  it('round-trips a plain record', () => {
    const r = record();
    expect(parseClaim(comment({ body: renderClaim(r) }), NO_WRITERS)).toEqual(r);
  });

  /* `released`, `run` and `state` together. `run` became a declared shape in
     task-47 (the server branches on its `runId`); `state` is still carried
     opaque, and the round-trip is what a mixed-version pair of machines rests
     on — a reader of this version has to hand `state` back byte-identical or
     an old build writing one heartbeat erases a newer build's item state. */
  it('round-trips a released record carrying a run and phase 4-s opaque state', () => {
    const r = record({
      released: { at: '2026-09-18T12:01:00.000Z', reason: 'stopped', by: 'A' },
      run: { runId: 'run-1', startedAt: '2026-09-18T11:00:00Z', mergeMode: 'merge', questionMode: 'park', maxItems: null, base: 'main' },
      state: ['anything', 7, null]
    });
    expect(parseClaim(comment({ body: renderClaim(r) }), NO_WRITERS)).toEqual(r);
  });

  /* Once, not twice: `parseClaim`'s membership test is a substring check, so a
     body carrying the marker twice would still parse — but a RENDERED claim
     containing it twice would mean the marker had leaked into the human line or
     the JSON, and a later edit that split on it would then find two halves. */
  it('writes the marker exactly once', () => {
    const body = renderClaim(record());
    expect(body.split(CLAIM_MARKER)).toHaveLength(2);
  });

  it('renders the human sentence for a held claim', () => {
    expect(renderClaim(record())).toContain('session A holds this issue (groom) since 2026-09-18T11:50:00.000Z');
  });

  it('renders the human sentence for a released claim', () => {
    const r = record({ released: { at: '2026-09-18T12:01:00.000Z', reason: 'stale', by: 'B' } });
    expect(renderClaim(r)).toContain('released stale at 2026-09-18T12:01:00.000Z');
  });

  /* bug-46. A session id names a transcript on exactly one machine, so it is
     the one identifier a reader on another machine cannot resolve — and the
     check they CAN run — a listing of `~/.claude/projects` for that id —
     answers "no" for every
     foreign claim, live or dead. The host is what turns that "no" back into
     "made elsewhere" rather than "dead". */
  it('names the host in the human sentence when the record carries one', () => {
    expect(renderClaim(record({ host: 'futin@mac' }))).toContain(
      'session A on futin@mac holds this issue (groom) since 2026-09-18T11:50:00.000Z'
    );
  });

  /* Byte for byte, not merely "similar": every claim written before bug-46 has
     no host, and a hostless one must read exactly as it always did rather than
     acquiring an empty clause a reader has to interpret. */
  it('leaves the sentence exactly as it was when no host was recorded', () => {
    expect(renderClaim(record()).endsWith('session A holds this issue (groom) since 2026-09-18T11:50:00.000Z\n')).toBe(true);
  });

  it('round-trips a record carrying a host', () => {
    const r = record({ host: 'futin@linux-box' });
    expect(parseClaim(comment({ body: renderClaim(r) }), NO_WRITERS)).toEqual(r);
  });

  /* No `v: 2` for this field: a claim an older build wrote parses here with
     `host` simply absent, and absent means "the machine was not recorded" —
     never "local", which is the inference this whole bug is about. */
  it('parses a v-1 claim with no host key, leaving host undefined', () => {
    const parsed = parseClaim(comment(), NO_WRITERS);
    expect(parsed?.host).toBeUndefined();
    expect(parsed?.session).toBe('A');
  });

  it('answers null for a comment with no marker', () => {
    expect(parseClaim(comment({ body: 'just a conversation comment' }), NO_WRITERS)).toBeNull();
  });

  it('answers null for a marker with no fenced block', () => {
    expect(parseClaim(comment({ body: `${CLAIM_MARKER}\n\nsomebody deleted the json\n` }), NO_WRITERS)).toBeNull();
  });

  it('answers null for a fenced block that is not JSON', () => {
    expect(parseClaim(comment({ body: `${CLAIM_MARKER}\n\n\`\`\`json\n{ not json\n\`\`\`\n` }), NO_WRITERS)).toBeNull();
  });

  it('answers null for a version this build does not know', () => {
    const body = renderClaim(record()).replace('"v": 1', '"v": 2');
    expect(parseClaim(comment({ body }), NO_WRITERS)).toBeNull();
  });

  it('answers null for a body this app never wrote at all', () => {
    expect(parseClaim(comment({ body: null }), NO_WRITERS)).toBeNull();
  });
});

/* #266. Every claim this app reads comes off a repository's comment stream, and on a public repo anybody can write to that stream. These rows pin the
   three things `parseClaim` now refuses to take on trust: who wrote the comment, the shape of what it says, and a heartbeat from the future. */
describe('parseClaim and untrusted comments (#266)', () => {
  /** A claim body with `patch` merged over a valid record — the raw JSON, so a field can be `null` or the wrong type, which `renderClaim` would never write. */
  function forged(patch: Record<string, unknown>): string {
    return `${CLAIM_MARKER}\n\n\`\`\`json\n${JSON.stringify({ ...record(), ...patch })}\n\`\`\`\n`;
  }

  it.each(['NONE', 'CONTRIBUTOR', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'MANNEQUIN'])('ignores a claim written by an outsider (%s)', (association) => {
    expect(parseClaim(comment({ author_association: association }), NO_WRITERS)).toBeNull();
  });

  it('accepts a claim written by the OWNER without asking the write lookup', () => {
    expect(parseClaim(comment({ author_association: 'OWNER' }), writers(false))).toEqual(record());
  });

  /* #595: MEMBER and COLLABORATOR say nothing about write access — an org member with read access, or an outside collaborator added read-only, carries one
     and can comment on any public issue. Each is trusted only once the poller's permission check has answered `write` for that very login. */
  it.each(['MEMBER', 'COLLABORATOR'])('accepts a claim written by a %s with write access', (association) => {
    expect(parseClaim(comment({ author_association: association, user: { login: 'writer' } }), (login) => login === 'writer')).toEqual(record());
  });

  it.each(['MEMBER', 'COLLABORATOR'])('ignores a claim written by a read-only %s (#595)', (association) => {
    expect(parseClaim(comment({ author_association: association, user: { login: 'reader' } }), writers(false))).toBeNull();
  });

  it.each(['MEMBER', 'COLLABORATOR'])('ignores a claim written by a %s whose write access is not resolved yet — fail closed', (association) => {
    expect(parseClaim(comment({ author_association: association, user: { login: 'unknown' } }), NO_WRITERS)).toBeNull();
  });

  it('ignores the audit-s repro: a run with nothing but an id, and a null finished', () => {
    expect(parseClaim(comment({ body: forged({ run: { runId: 'x' }, finished: null }) }), NO_WRITERS)).toBeNull();
  });

  it.each([
    ['run: null', { run: null }],
    ['released: null', { released: null }],
    ['finished: null', { finished: null }],
    ['a released stamp missing its reason', { released: { at: '2026-09-18T12:00:00Z', by: 'A' } }],
    ['a finished status nobody writes', { finished: { at: '2026-09-18T12:00:00Z', status: 'exploded' } }],
    ['a run whose mergeMode is unknown', { run: { runId: 'r', startedAt: 's', mergeMode: 'yolo', questionMode: 'park', maxItems: null, base: 'main' } }],
    ['a run whose maxItems is negative', { run: { runId: 'r', startedAt: 's', mergeMode: 'merge', questionMode: 'park', maxItems: -1, base: 'main' } }],
    ['a numeric session', { session: 7 }],
    ['an empty session', { session: '' }],
    ['a phase nobody writes', { phase: 'lunch' }],
    ['a missing heartbeat', { heartbeat: undefined }],
    ['null counters', { counters: null }],
    ['a counter that is not a number', { counters: { groomElapsed: '1', executeElapsed: 0, groomTokens: 0, executeTokens: 0 } }],
    ['a non-string host', { host: 42 }]
  ])('ignores a claim with %s', (_label, patch) => {
    expect(parseClaim(comment({ body: forged(patch) }), NO_WRITERS)).toBeNull();
  });

  /* A heartbeat is stamped by the server a moment before the edit that carries it, so the comment's own `updated_at` — GitHub's clock, not the writer's —
     bounds it. A far-future one is clamped to that bound plus the skew allowance, and then goes stale on the ordinary clock. */
  it('clamps a heartbeat from the future to the comment-s updated_at plus the skew allowance', () => {
    const parsed = parseClaim(comment({ body: forged({ heartbeat: '2099-01-01T00:00:00.000Z' }), updated_at: '2026-09-18T11:59:00Z' }), NO_WRITERS);
    expect(parsed?.heartbeat).toBe(new Date(Date.parse('2026-09-18T11:59:00Z') + CLAIM_HEARTBEAT_SKEW_MS).toISOString());
    expect(isLive(parsed!, Date.parse('2026-09-18T11:59:00Z') + CLAIM_HEARTBEAT_SKEW_MS + CLAIM_STALE_MS)).toBe(false);
  });

  it('leaves a heartbeat inside the skew allowance exactly as written', () => {
    const heartbeat = new Date(Date.parse('2026-09-18T11:59:00Z') + CLAIM_HEARTBEAT_SKEW_MS - 1000).toISOString();
    expect(parseClaim(comment({ body: forged({ heartbeat }) }), NO_WRITERS)?.heartbeat).toBe(heartbeat);
  });
});

describe('claimsFor', () => {
  /* `/issues/310` is the case: it ENDS with `310`, so a substring test for
     `/issues/31` would match it and mix two issues' claims together. */
  it('keeps only the named issue-s claims, ascending by comment id', () => {
    const claims = claimsFor(31, [
      comment({ id: 40 }),
      comment({ id: 12 }),
      comment({ id: 99, issue_url: 'https://api.github.com/repos/futin/x/issues/310' }),
      comment({ id: 33 }),
      comment({ id: 50, body: 'not a claim' })
    ], NO_WRITERS);
    expect(claims.map((c) => c.commentId)).toEqual([12, 33, 40]);
  });

  it('answers an empty list for an issue with no claims', () => {
    expect(claimsFor(7, [comment({ id: 1 })], NO_WRITERS)).toEqual([]);
  });
});

describe('isLive', () => {
  it('is live one millisecond inside the window', () => {
    expect(isLive(record({ heartbeat: new Date(NOW - CLAIM_STALE_MS + 1).toISOString() }), NOW)).toBe(true);
  });

  /* Exactly the window is DEAD — the comparison is `<`, not `<=`. Stated as its
     own case because the boundary is the whole difference between "a claim
     expires" and "a claim expires eventually". */
  it('is dead exactly at the window', () => {
    expect(isLive(record({ heartbeat: new Date(NOW - CLAIM_STALE_MS).toISOString() }), NOW)).toBe(false);
  });

  it('is dead once released, however fresh the heartbeat', () => {
    const r = record({ heartbeat: new Date(NOW).toISOString(), released: { at: '2026-09-18T12:00:00Z', reason: 'stopped', by: 'A' } });
    expect(isLive(r, NOW)).toBe(false);
  });

  it('is dead for an unparseable heartbeat', () => {
    expect(isLive(record({ heartbeat: 'whenever' }), NOW)).toBe(false);
  });
});

describe('newestClaim and winner', () => {
  /* Lowest live id wins — posted first. The list is deliberately handed over
     out of order so the answer cannot come from the array's own order. */
  it('picks the lowest live comment id', () => {
    const live = [40, 12, 33].map((id) => ({ commentId: id, record: record() }));
    expect(winner(live)?.commentId).toBe(12);
  });

  it('answers null when nothing is live', () => {
    expect(winner([])).toBeNull();
  });

  /* Highest id, released or not: the newest claim carries the item-s current
     counters whether or not anybody holds it. */
  it('picks the highest comment id for newest, released included', () => {
    const claims = [
      { commentId: 12, record: record() },
      { commentId: 40, record: record({ released: { at: '2026-09-18T11:00:00Z', reason: 'stopped', by: 'A' } }) }
    ];
    expect(newestClaim(claims)?.commentId).toBe(40);
  });

  /* A `lost` claim is a race loser's comment whose delete failed (#807): its counters are a copy of the seed it was posted with, so as the newest it would
     hide everything the winner billed after it. */
  it('skips a claim released as lost, however new', () => {
    const lost = { commentId: 41, record: record({ released: { at: '2026-09-18T11:00:00Z', reason: 'lost', by: 'B' } }) };
    expect(newestClaim([{ commentId: 40, record: record() }, lost])?.commentId).toBe(40);
    expect(newestClaim([lost])).toBeNull();
  });

  it('answers null for an issue nobody has claimed', () => {
    expect(newestClaim([])).toBeNull();
  });
});

/**
 * What the read route answers (bug-58): the HOLDER by the protocol's own rule —
 * the lowest live id, the answer `claim` reaches — and the newest claim only
 * when nobody holds the issue. Inside a race window the loser's comment is
 * both live and newer, and answering "newest" there named the loser as the
 * holder to `stop`, `heartbeat`, `abort` and `show`.
 */
describe('currentClaim', () => {
  const released = { released: { at: '2026-09-18T11:59:30Z', reason: 'stopped' as const, by: 'A' } };
  const stale = { heartbeat: new Date(NOW - CLAIM_STALE_MS).toISOString() };

  it('answers the lower id when two claims are live, not the newer one', () => {
    const claims = [
      { commentId: 101, record: record({ session: 'loser' }) },
      { commentId: 100, record: record({ session: 'winner' }) }
    ];
    expect(currentClaim(claims, NOW)?.commentId).toBe(100);
  });

  it('answers the live claim over an older released one', () => {
    const claims = [
      { commentId: 100, record: record(released) },
      { commentId: 101, record: record() }
    ];
    expect(currentClaim(claims, NOW)?.commentId).toBe(101);
  });

  it('answers the live claim over an older stale one', () => {
    const claims = [
      { commentId: 100, record: record(stale) },
      { commentId: 101, record: record() }
    ];
    expect(currentClaim(claims, NOW)?.commentId).toBe(101);
  });

  /* Nothing live: the newest claim, released or not — the counters live there,
     and `stop`'s released and stale paths depend on getting it back. */
  it('answers the newest claim when every claim is released', () => {
    const claims = [
      { commentId: 101, record: record(released) },
      { commentId: 100, record: record(released) }
    ];
    expect(currentClaim(claims, NOW)?.commentId).toBe(101);
  });

  it('answers the newest claim when nothing is live, stale included', () => {
    const claims = [
      { commentId: 100, record: record(released) },
      { commentId: 101, record: record(stale) }
    ];
    expect(currentClaim(claims, NOW)?.commentId).toBe(101);
  });

  it('answers null for an issue nobody has claimed', () => {
    expect(currentClaim([], NOW)).toBeNull();
  });
});

/* #595. The one trust rule over an `author_association`: absent and OWNER on their own say-so, MEMBER and COLLABORATOR only behind a write verdict for the
   author's login, and everything else never — whatever the lookup answers. */
describe('trustedAssociation (#595)', () => {
  it.each<[string | undefined, string | null | undefined, boolean | undefined, boolean]>([
    [undefined, undefined, undefined, true],
    ['OWNER', 'owner', false, true],
    ['MEMBER', 'm', true, true],
    ['MEMBER', 'm', false, false],
    ['COLLABORATOR', 'c', undefined, false],
    ['COLLABORATOR', 'c', true, true],
    ['MEMBER', null, true, false],
    ['MEMBER', undefined, true, false],
    ['MEMBER', '', true, false],
    ['CONTRIBUTOR', 'x', true, false],
    ['NONE', 'x', true, false],
    ['FIRST_TIME_CONTRIBUTOR', 'x', true, false]
  ])('%s by %s with the lookup answering %s → %s', (assoc, login, verdict, expected) => {
    expect(trustedAssociation(assoc, login, writers(verdict))).toBe(expected);
  });

  it('asks the lookup for the author’s own login, and only for a MEMBER or COLLABORATOR', () => {
    const asked: string[] = [];
    const lookup: WriterLookup = (login) => {
      asked.push(login);
      return true;
    };
    trustedAssociation('OWNER', 'o', lookup);
    trustedAssociation(undefined, 'a', lookup);
    trustedAssociation('NONE', 'n', lookup);
    trustedAssociation('MEMBER', 'm', lookup);
    expect(asked).toEqual(['m']);
  });
});

describe('writerLogins (#595)', () => {
  it('collects each distinct MEMBER and COLLABORATOR login once, and nobody else', () => {
    const logins = writerLogins([
      { author_association: 'OWNER', user: { login: 'o' } },
      { author_association: 'MEMBER', user: { login: 'm' } },
      { author_association: 'MEMBER', user: { login: 'm' } },
      { author_association: 'COLLABORATOR', user: { login: 'c' } },
      { author_association: 'NONE', user: { login: 'n' } },
      { user: { login: 'absent' } },
      { author_association: 'MEMBER', user: null }
    ]);
    expect([...logins].sort()).toEqual(['c', 'm']);
  });
});
