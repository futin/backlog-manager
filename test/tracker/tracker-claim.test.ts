import { rmSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import {
  CLAIM_HEARTBEAT_SKEW_MS,
  claimantLogins,
  claimsFor,
  currentClaim,
  isLive,
  issuesWithUnresolvedClaimant,
  newestClaim,
  newestExecuteClaim,
  parseClaim,
  renderClaim,
  unresolvedClaimants,
  winner
} from '../../server/src/tracker/claim';
import { STOP_WHY_MAX, readStopped } from '../../server/src/tracker/claim-state';
import { trustedAssociation, writerLogins, type WriterLookup } from '../../server/src/tracker/trust.util';
import { CLAIM_MARKER, CLAIM_STALE_MS } from '../../shared/types';
import type { ClaimRecord } from '../../shared/types';
import { DatabaseModule } from '../../server/src/database/database.module';
import { ItemsModule } from '../../server/src/items/items.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient, type GithubComment } from '../../server/src/tracker/github.client';
import { mapIssue } from '../../server/src/tracker/map-issue';
import { TrackerPollerService, bodyHash } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { listenLoopback } from '../helpers/app';
import { FakeGithub, FAKE_REPO, UNREADABLE_BODIES, UNREADABLE_PAGES } from '../helpers/github';
import { readyStore } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';

/**
 * The claim protocol's readable half (task-46, spec §6.3), one case per row.
 *
 * Every function under test is pure over values handed to it, which is the
 * point: the WRITING half is a sequence of network calls with a settle window
 * in the middle, and a suite that could only drive it through that sequence
 * would have no way to state "exactly `CLAIM_STALE_MS` old is dead" as a case.
 * Here it is one line.
 *
 * The last describe is the exception (#866): what the protocol does when the
 * comments it decides from cannot be read. That is a fact about the network
 * half, so it runs the write routes over the in-memory GitHub.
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

  /* Once, not twice: `parseClaim` reads line 1 alone, so a body carrying the
     marker twice would still parse — but a RENDERED claim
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

  /* The total only decorates the Runs page, so a bad one must not cost the claim its standing: a dropped claim is an item two machines both work. */
  it('keeps a claim whose run carries a queueTotal nobody writes', () => {
    const run = { runId: 'r', startedAt: 's', mergeMode: 'merge', questionMode: 'park', maxItems: null, base: 'main', queueTotal: 'ten' };
    expect(parseClaim(comment({ body: forged({ run }) }), NO_WRITERS)).not.toBeNull();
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

describe('readStopped', () => {
  const HOSTILE = 'blocked --> <!-- bm:claim -->\n```json\n{"v":1}\n```\n<script>alert(1)</script> **#437**';

  it.each([
    ['one character', 'x', 'x'],
    ['exactly the maximum', 'x'.repeat(STOP_WHY_MAX), 'x'.repeat(STOP_WHY_MAX)],
    ['one over', 'x'.repeat(STOP_WHY_MAX + 1), `${'x'.repeat(STOP_WHY_MAX - 1)}…`],
    ['100 kB', 'y'.repeat(100_000), `${'y'.repeat(STOP_WHY_MAX - 1)}…`],
    ['padding, trimmed before it is measured', `\n  ${'x'.repeat(STOP_WHY_MAX)}  \n`, 'x'.repeat(STOP_WHY_MAX)]
  ])('keeps a reason: %s', (_name, why, kept) => {
    expect(STOP_WHY_MAX).toBe(1000);
    expect(readStopped({ why })).toEqual({ why: kept });
  });

  it.each([
    ['whitespace only', { why: ' \n\t ' }],
    ['an empty object', {}],
    ['a why that is a number', { why: 5 }],
    ['a string', 'blocked by #437'],
    ['a number', 5],
    ['an array', [{ why: 'x' }]],
    ['null', null]
  ])('reads no reason from %s, and the claim still counts', (_name, stopped) => {
    expect(readStopped(stopped)).toBeNull();
    const body = renderClaim({ ...record(), stopped: stopped as never });
    expect(parseClaim(comment({ body }), NO_WRITERS)).toMatchObject({ session: 'A' });
  });

  it('keeps a branch and uncommitted: true, and drops any other value of either without losing the reason', () => {
    expect(readStopped({ why: 'x', branch: 'execute/31', uncommitted: true })).toEqual({ why: 'x', branch: 'execute/31', uncommitted: true });
    for (const bad of [{ branch: '' }, { branch: 7 }, { uncommitted: false }, { uncommitted: 'true' }, { uncommitted: 1 }]) {
      expect(readStopped({ why: 'x', ...bad })).toEqual({ why: 'x' });
    }
  });

  it('round-trips a hostile reason through the comment, and a 100 kB one', () => {
    for (const why of [HOSTILE, `${HOSTILE}\n${'z'.repeat(100_000)}`]) {
      const r = record({ stopped: { why }, released: { at: '2026-09-18T12:00:00.000Z', reason: 'stopped', by: 'A' } });
      expect(parseClaim(comment({ body: renderClaim(r) }), NO_WRITERS)).toEqual(r);
    }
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

  /* A `lost` claim is a race loser's comment whose delete failed (#807), or one whose call could not read the second list (#866): its counters are a copy of
     the seed it was posted with, so as the newest it would hide everything the winner billed after it. */
  it('skips a claim released as lost, however new', () => {
    const lost = { commentId: 41, record: record({ released: { at: '2026-09-18T11:00:00Z', reason: 'lost', by: 'B' } }) };
    expect(newestClaim([{ commentId: 40, record: record() }, lost])?.commentId).toBe(40);
    expect(newestClaim([lost])).toBeNull();
  });

  it('answers null for an issue nobody has claimed', () => {
    expect(newestClaim([])).toBeNull();
  });
});

/** Whose machine did the work an `in-review` label guards (#995): the newest claim that EXECUTED, whatever became of it. */
describe('newestExecuteClaim', () => {
  const released = (reason: string): Partial<ClaimRecord> => ({ released: { at: '2026-09-18T11:00:00Z', reason, by: 'A' } });
  const execute = (commentId: number, over: Partial<ClaimRecord> = {}): { commentId: number; record: ClaimRecord } => ({
    commentId,
    record: record({ phase: 'execute', ...over })
  });

  it('is not hidden by a later groom claim', () => {
    const claims = [execute(10, { host: 'mac' }), { commentId: 20, record: record({ host: 'linux' }) }];
    expect(newestExecuteClaim(claims)?.commentId).toBe(10);
  });

  it('picks the highest id, whatever the list order', () => {
    expect(newestExecuteClaim([execute(30), execute(10)])?.commentId).toBe(30);
    expect(newestExecuteClaim([execute(10), execute(30)])?.commentId).toBe(30);
  });

  it('skips a lost claim, which did no work', () => {
    expect(newestExecuteClaim([execute(10), execute(30, released('lost'))])?.commentId).toBe(10);
  });

  it('counts an unreleased claim and an aborted one: either may have left work', () => {
    expect(newestExecuteClaim([execute(10)])?.commentId).toBe(10);
    expect(newestExecuteClaim([execute(10, released('aborted'))])?.commentId).toBe(10);
  });

  it('answers null when nobody executed the item', () => {
    expect(newestExecuteClaim([{ commentId: 20, record: record() }])).toBeNull();
    expect(newestExecuteClaim([])).toBeNull();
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

/* #914, and finding 2 of #887. Our own comments carry text we did not write — an Outcome that quotes a report, a note a person pasted — so the author check
   alone let a stranger's record through: the comment is trusted, the claim inside it is theirs. The `pin` is the sharp half, because it vets the plan of the
   very outsider who wrote it. */
describe('a claim quoted inside a trusted comment (#914)', () => {
  const PLAN = '## Plan\n\n1. run this\n';
  const pinned = renderClaim(record({ pin: bodyHash(PLAN) }));
  const mapped = (body: string) =>
    mapIssue(
      {
        number: 31,
        title: 'do this',
        body: PLAN,
        html_url: 'https://github.com/futin/x/issues/31',
        state: 'open',
        state_reason: null,
        created_at: '2026-09-01T10:11:12Z',
        updated_at: '2026-09-02T08:00:00Z',
        labels: [{ name: 'type:task' }],
        assignees: [],
        author_association: 'NONE',
        user: { login: 'stranger' }
      },
      'futin/x',
      { name: 'alpha', path: '/abs/alpha', createdAt: '2026-08-26T00:00:00.000Z' },
      claimsFor(31, [comment({ body, author_association: 'OWNER' })], NO_WRITERS),
      NO_WRITERS
    );

  it('a complete quoted claim with a pin, below one sentence, is no claim and leaves the outsider’s issue unvetted', () => {
    const quoted = `The reporter pasted this:\n${pinned}`;
    expect(parseClaim(comment({ body: quoted, author_association: 'OWNER' }), NO_WRITERS)).toBeNull();
    expect(mapped(quoted)?.item.unvetted).toBe(true);
    // The same record as its own comment is a real pin — so the red above is the position check speaking, not a pin that does not match.
    expect('unvetted' in (mapped(pinned)?.item ?? {})).toBe(false);
  });
});

/* #595 and #914. `GithubSource.allClaims` refuses every claim operation on an issue while this list is non-empty, so naming somebody who claimed nothing hands
   any org member a way to block an issue by quoting the marker. */
describe('claimantLogins / unresolvedClaimants', () => {
  const member = (login: string, body: string): GithubComment => comment({ body, author_association: 'MEMBER', user: { login } });
  const starts = member('claimant', renderClaim(record()));
  const quotes = member('talker', `what does ${CLAIM_MARKER} mean?\n\n${renderClaim(record())}`);

  it('names a member with unknown permission whose comment starts with the marker, and not one who quotes it mid-text', () => {
    expect(unresolvedClaimants([starts, quotes], NO_WRITERS)).toEqual(['claimant']);
    expect([...claimantLogins([starts, quotes])]).toEqual(['claimant']);
  });

  it.each([true, false])('names nobody once the permission is known (%s)', (verdict) => {
    expect(unresolvedClaimants([starts], writers(verdict))).toEqual([]);
  });

  it('names each member once, and never the OWNER or an outsider', () => {
    const claimBy = (author_association: string): GithubComment => comment({ body: renderClaim(record()), author_association });
    expect(unresolvedClaimants([starts, starts, claimBy('OWNER'), claimBy('NONE')], NO_WRITERS)).toEqual(['claimant']);
  });

  // The per-issue reading of the same question: which rows may be missing a claim, and a hold with it.
  it('names the issue of every such claim, a released one too, and no other issue', () => {
    const on = (number: number, over: Partial<GithubComment>): GithubComment =>
      comment({ author_association: 'MEMBER', user: { login: 'claimant' }, issue_url: `https://api.github.com/repos/futin/x/issues/${number}`, ...over });
    const released = record({ released: { at: '2026-09-18T11:00:00.000Z', reason: 'parked', by: 'A' } });
    const all = [
      on(5, { body: renderClaim(released) }),
      on(6, { body: 'only talking' }),
      on(7, { body: `what does ${CLAIM_MARKER} mean?` }),
      on(8, { body: renderClaim(record()), author_association: 'NONE' }),
      on(9, { body: renderClaim(record()) }),
      on(9, { body: renderClaim(record()) })
    ];
    expect([...issuesWithUnresolvedClaimant(all, NO_WRITERS)]).toEqual([5, 9]);
    expect(issuesWithUnresolvedClaimant(all, writers(true)).size).toBe(0);
    // "May not write" is an answer: the claim is known to be nobody's, so nothing is missing.
    expect(issuesWithUnresolvedClaimant(all, writers(false)).size).toBe(0);
  });
});

/**
 * An unread comment list is not an empty one (#866). A live claim on the page nobody could read is invisible, so a `claim` that went on would win an item
 * somebody holds, and a `release` or a `heartbeat` would report the caller's own claim as gone. All three read through `allComments`, and all three refuse.
 *
 * `UNREADABLE_BODIES` is what the wire carries, where the client answers `status: 0` (#865); `UNREADABLE_PAGES` is the same page handed over as a `200`,
 * which is what pins `allComments`' own check.
 */
describe('the write routes when the comment list cannot be read (#866)', () => {
  const env = { ...process.env };
  const UNREAD = 'the comments of #31 could not be read';
  let app: INestApplication;
  let gh: FakeGithub;
  let project: string;

  /** A live claim, heartbeat now, so nothing here turns on staleness. */
  const live = (session: string): ClaimRecord => record({ session, at: new Date(Date.now() - 60_000).toISOString(), heartbeat: new Date().toISOString() });
  const post = (route: string, body: Record<string, unknown>): request.Test =>
    request(app.getHttpServer())
      .post(`/api/items/${route}`)
      .send({ project, id: '#31', ...body });
  const claimIn = (id: number): ClaimRecord | null => parseClaim(gh.comments.get(id) as never, NO_WRITERS);
  const writes = (): string[] => gh.calls.filter((c) => c.method !== 'GET').map((c) => c.method);

  beforeEach(async () => {
    process.env[GITHUB_TOKEN_ENV] = 'ghp_bug866ClaimSentinel';
    gh = new FakeGithub();
    gh.issue({ number: 31, title: 'contested' });
    project = makeProject('gamma', [], JSON.stringify({ kind: 'github', repo: FAKE_REPO }));
    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule, ItemsModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([{ name: 'gamma', path: project }]))
      .overrideProvider(GithubClient)
      .useValue(new GithubClient(gh.fetch))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await readyStore(app, 'tracker-sync');
    app.get(GithubSource).settleMs = 0;
    // One sweep and no successor, then a clean log: every call recorded from here is the case's own.
    await app.get(TrackerPollerService).tick();
    app.get(TrackerPollerService).disarm();
    gh.calls.length = 0;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
    process.env = { ...env };
    rmSync(project, { recursive: true, force: true });
  });

  it.each(UNREADABLE_BODIES)('claim refuses with a 502 and posts nothing when the first list %s', async (_name, body) => {
    gh.claim(live('holder'), 31, 100);
    gh.failNext = { fragment: '/issues/31/comments', status: 200, ...body };

    await post('claim', { session: 'late', phase: 'execute' }).expect(502);
    expect(writes()).toEqual([]);
  });

  it.each(UNREADABLE_PAGES)('claim refuses with a 502, says whose comments, and posts nothing when the first list carries %s', async (_name, page) => {
    gh.claim(live('holder'), 31, 100);
    jest.spyOn(app.get(GithubClient), 'issueComments').mockResolvedValueOnce(page);

    const res = await post('claim', { session: 'late', phase: 'execute' }).expect(502);
    expect(res.body.error).toContain(UNREAD);
    expect(writes()).toEqual([]);
  });

  it.each(UNREADABLE_PAGES)('claim refuses when page 1 reads and page 2 carries %s', async (_name, page) => {
    gh.claim(live('holder'), 31, 100);
    gh.claim(record({ session: 'done', released: { at: '2026-09-18T12:01:00.000Z', reason: 'stopped', by: 'done' } }), 31, 90);
    gh.pageSize = 1;
    jest.spyOn(app.get(GithubClient), 'page').mockResolvedValueOnce(page as never);

    const res = await post('claim', { session: 'late', phase: 'execute' }).expect(502);
    expect(res.body.error).toContain(UNREAD);
    expect(writes()).toEqual([]);
  });

  it.each(UNREADABLE_PAGES)('claim releases its own comment as lost when the second list carries %s, so no live claim stays behind', async (_name, page) => {
    const client = app.get(GithubClient);
    const real = client.issueComments.bind(client);
    jest.spyOn(client, 'issueComments').mockImplementationOnce(real).mockResolvedValueOnce(page);

    const res = await post('claim', { session: 'first', phase: 'execute' }).expect(502);
    expect(res.body.error).toContain(UNREAD);
    expect(writes()).toEqual(['POST', 'PATCH']);
    const [id] = [...gh.comments.keys()];
    expect(claimIn(id)?.released).toMatchObject({ reason: 'lost', by: 'first' });
    // The cache says the same, so this board does not draw the item as held either.
    const cached = [...app.get(TrackerPollerService).comments(FAKE_REPO)].find((c) => c.id === id);
    expect(parseClaim(cached!, NO_WRITERS)?.released?.reason).toBe('lost');

    // And the item is free: the next session takes it without waiting out the stale window.
    await post('claim', { session: 'second', phase: 'execute' }).expect(201);
  });

  /** Any failed second read, not only an unreadable one: the caller is told it holds nothing, whatever the reason. */
  it('claim releases its own comment when the second list is a 502', async () => {
    const client = app.get(GithubClient);
    const real = client.issueComments.bind(client);
    jest
      .spyOn(client, 'issueComments')
      .mockImplementationOnce(real)
      .mockImplementationOnce((repo, number, opts) => {
        gh.failNext = { fragment: '/issues/31/comments', status: 502 };
        return real(repo, number, opts);
      });

    await post('claim', { session: 'first', phase: 'execute' }).expect(502);
    const [id] = [...gh.comments.keys()];
    expect(claimIn(id)?.released?.reason).toBe('lost');
  });

  /** The second list fails, and each of `methods` is answered as given on the comment this call posted, in the order the calls are made. */
  const failSecondListAnd = (...methods: { method: 'PATCH' | 'DELETE'; status: number; headers?: Record<string, string>; breaksOff?: true }[]): void => {
    const client = app.get(GithubClient);
    const list = client.issueComments.bind(client);
    const edit = client.updateComment.bind(client);
    const remove = client.deleteComment.bind(client);
    const arm = (method: string): void => {
      const f = methods.find((m) => m.method === method);
      if (f !== undefined) gh.failNext = { fragment: '/issues/comments/', ...f };
    };
    jest
      .spyOn(client, 'issueComments')
      .mockImplementationOnce(list)
      .mockImplementationOnce((...args) => {
        gh.failNext = { fragment: '/issues/31/comments', status: 502, message: 'second list broke' };
        return list(...args);
      });
    jest.spyOn(client, 'updateComment').mockImplementationOnce((...args) => {
      arm('PATCH');
      return edit(...args);
    });
    jest.spyOn(client, 'deleteComment').mockImplementationOnce((...args) => {
      arm('DELETE');
      return remove(...args);
    });
  };
  const cachedIds = (): number[] => [...app.get(TrackerPollerService).comments(FAKE_REPO)].map((c) => c.id);

  it('claim deletes its own comment when the second list and the release both fail, so the item is free at once', async () => {
    failSecondListAnd({ method: 'PATCH', status: 502 });

    const res = await post('claim', { session: 'first', phase: 'execute' }).expect(502);
    // Nothing is left behind, so the refusal is the second list's own and says nothing more.
    expect(res.body.error).toBe('second list broke');
    expect(writes()).toEqual(['POST', 'PATCH', 'DELETE']);
    expect(gh.comments.size).toBe(0);
    expect(cachedIds()).toEqual([]);

    await post('claim', { session: 'second', phase: 'execute' }).expect(201);
  });

  /* A PATCH answered 200 has landed whatever its body looks like, so a delete after it would throw away the record it had just written. */
  it('claim deletes nothing when the release answers 200 with a body that breaks off', async () => {
    failSecondListAnd({ method: 'PATCH', status: 200, breaksOff: true });

    const res = await post('claim', { session: 'first', phase: 'execute' }).expect(502);
    expect(res.body.error).toBe('second list broke');
    expect(writes()).toEqual(['POST', 'PATCH']);
    expect(gh.comments.size).toBe(1);
  });

  /* GitHub refusing every write leaves nothing to send. What is left is a claim that still blocks the item, and the refusal has to say so: which comment, whose
     session, until when — and the one way to clear it sooner, which the end of this case takes. */
  it('claim names the comment it could not take back when the release and the delete both fail', async () => {
    const limited = { status: 403, headers: { 'retry-after': '60' } };
    failSecondListAnd({ method: 'PATCH', ...limited }, { method: 'DELETE', ...limited });

    const res = await post('claim', { session: 'first', phase: 'execute' }).expect(502);
    expect(writes()).toEqual(['POST', 'PATCH', 'DELETE']);
    const [id] = [...gh.comments.keys()];
    const left = claimIn(id)!;
    expect(left.released).toBeUndefined();
    expect(cachedIds()).toEqual([id]);
    const until = new Date(Date.parse(left.heartbeat) + CLAIM_STALE_MS).toISOString();
    expect(res.body.error).toBe(
      `second list broke — and GitHub confirmed neither the release nor the deletion of claim comment ${id}, which this call posted: ` +
        `#31 can read as held by session first until ${until}, unless that session releases it sooner`
    );

    // True as said: the item is blocked, and the session named is the one that can free it.
    const blocked = await post('claim', { session: 'second', phase: 'execute' }).expect(409);
    expect(blocked.body.holder).toMatchObject({ session: 'first', commentId: id });
    await post('release', { session: 'first', commentId: id, reason: 'stopped' }).expect(201);
    await post('claim', { session: 'second', phase: 'execute' }).expect(201);
  });

  it.each(UNREADABLE_PAGES)('heartbeat and release refuse and edit nothing when the list carries %s', async (_name, page) => {
    gh.claim(live('holder'), 31, 100);
    const before = gh.comments.get(100)!.body;
    const read = jest.spyOn(app.get(GithubClient), 'issueComments');

    for (const [route, body] of [
      ['heartbeat', { session: 'holder' }],
      ['release', { session: 'holder', reason: 'stopped' }]
    ] as const) {
      read.mockResolvedValueOnce(page);
      const res = await post(route, { commentId: 100, ...body }).expect(502);
      expect(res.body.error).toContain(UNREAD);
    }
    expect(writes()).toEqual([]);
    expect(gh.comments.get(100)!.body).toBe(before);
  });
});
