import { rmSync } from 'node:fs';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../server/src/database/database.module';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { ItemsModule } from '../../server/src/items/items.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { deriveRemoteRuns } from '../../server/src/orchestrator/remote-runs.util';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import type { RegistryService } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { LABELS_RETRY_MS, PRESENCE_CHECK_MS, PRESENCE_READS_MAX, RECONCILE_GRACE_MS, SWEEP_FLOOR_MS, TrackerPollerService } from '../../server/src/tracker/poller.service';
import { parseClaim, renderClaim } from '../../server/src/tracker/claim';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { FakeGithub, FAKE_REPO, UNREADABLE_BODIES, UNREADABLE_PAGES } from '../helpers/github';
import { ISSUE_COMMENTS_READ, listServer } from '../helpers/github-lists';
import type { ListServer } from '../helpers/github-lists';
import { fakeSyncStore } from '../helpers/tracker-sync';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';
import type { ClaimRecord, ClaimResult, ClaimRun, ItemsIndex } from '../../shared/types';

/**
 * A claim deleted by ANOTHER machine's server leaves the cache (bug-55).
 *
 * The poller's repository-wide comment read is incremental — `since` plus an
 * ETag — and a deleted comment is simply never mentioned again by any later
 * response. `forgetComment` closes that hole for the deletions this process
 * makes itself: a claim it posted seconds earlier that lost the race, or whose
 * second list and release both failed (#866). A loser on the OTHER machine is
 * deleted by that machine's server, so on this one it sat in the cache
 * for good: a phantom remote run in `GET /api/orchestrator/runs`, an `executing`
 * card on the board, and the answer `GET /api/items/claim` gave — observed live
 * on 2026-09-22, twice, once per lost race.
 *
 * The fix re-reads, once per tick, the comments of every issue the cache holds
 * an UNRELEASED claim on, and lets that list be the truth for that issue (a closed
 * issue whose claims have all lapsed is left out, #1049, below). Every
 * case here is against the in-memory GitHub (`helpers/github.ts`), so "the
 * other machine deleted it" is one `gh.comments.delete(id)`.
 */

const TOKEN = 'ghp_bug55ReconcileSentinel';
const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: FAKE_REPO });
const WINNER_RUN: ClaimRun = { runId: 'run-20260922-201553', startedAt: '2026-09-22T20:15:53.000Z', mergeMode: 'merge', questionMode: 'park', maxItems: null, base: 'main' };
const LOSER_RUN: ClaimRun = { ...WINNER_RUN, runId: 'run-20260922-201615', startedAt: '2026-09-22T20:16:15.000Z' };

/** A `200` list with nothing on it: an incremental read that has not caught up with a change yet. */
const EMPTY_LIST = { status: 200, data: [], etag: null, next: null, retryAfter: null, secondary: false, error: null, rate: { limit: 5000, remaining: 4000, reset: null } };

const dirs: string[] = [];
const env = { ...process.env };

let app: INestApplication;
let gh: FakeGithub;
let trackerPath: string;

/** A live, unreleased claim on #5. `at` is ten minutes back, so the comment
 *  the fake stamps from it is well outside the reconcile's grace window. */
function record(over: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    v: 1,
    session: 'mac-driver',
    phase: 'execute',
    at: new Date(Date.now() - 10 * 60_000).toISOString(),
    heartbeat: new Date().toISOString(),
    counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
    run: WINNER_RUN,
    ...over
  };
}

/**
 * #5 with two unreleased claims — the winner (100) and the loser (200) — the
 * state the Mac's cache was in the moment it absorbed the Linux run's claim.
 * The app is built with the token withheld across `init()`, for the reason
 * `tracker-cold-cache.test.ts` gives: otherwise the bootstrap's own sweep lands
 * in the call log before any case asks for one.
 */
async function build(): Promise<void> {
  gh = new FakeGithub();
  gh.issue({ number: 5, title: 'raced', updated_at: '2026-09-22T20:00:00Z' });
  gh.claim(record(), 5, 100);
  gh.claim(record({ session: 'linux-driver', run: LOSER_RUN }), 5, 200);

  trackerPath = makeProject('gamma', [], GITHUB_MARKER);
  dirs.push(trackerPath);

  delete process.env[GITHUB_TOKEN_ENV];
  const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule, ItemsModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(makeRegistry([{ name: 'gamma', path: trackerPath }]))
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'tracker-sync');
  app.get(GithubSource).settleMs = 0;
  app.get(TrackerPollerService).disarm();
  process.env[GITHUB_TOKEN_ENV] = TOKEN;
}

function poller(): TrackerPollerService {
  return app.get(TrackerPollerService);
}

/** One sweep and no successor — see `tracker-cold-cache.test.ts`'s `sweep`. */
async function sweep(): Promise<void> {
  await poller().tick();
  poller().disarm();
}

function cachedIds(): number[] {
  return [...poller().comments(FAKE_REPO)].map((c) => c.id).sort((a, b) => a - b);
}

function issueReads(): Array<{ url: string; ifNoneMatch?: string }> {
  return gh.calls.filter((c) => c.method === 'GET' && /\/issues\/\d+\/comments/.test(c.url));
}

/** The loser deletes its own comment — on the other machine, so this
 *  process's `forgetComment` never hears of it. */
function otherMachineDeletes(id: number): void {
  gh.comments.delete(id);
}

beforeEach(async () => {
  await build();
});

afterEach(async () => {
  await app.close();
  process.env = { ...env };
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('a claim deleted by another machine', () => {
  it('leaves the cache on the next tick, and no remote run is derived from it', async () => {
    await sweep();
    expect(cachedIds()).toEqual([100, 200]);

    otherMachineDeletes(200);
    await sweep();

    expect(cachedIds()).toEqual([100]);
    const remote = deriveRemoteRuns({
      repo: FAKE_REPO,
      projects: [trackerPath],
      comments: poller().comments(FAKE_REPO),
      issueTitle: () => 'raced',
      localRunIds: new Set(),
      nowMs: Date.now(),
      writers: poller().writerLookup(FAKE_REPO)
    });
    expect(remote.map((r) => r.runId)).toEqual([WINNER_RUN.runId]);
  });

  /**
   * The case the rejected mapper-side filter ("ignore a claim with a lower live
   * rival") would have got wrong: once the winner releases, the ghost is the
   * lowest UNRELEASED claim and would be drawn as the holder again.
   */
  it('stays gone once the winner releases, so the item maps as free', async () => {
    await sweep();

    const winner = gh.comments.get(100)!;
    gh.comments.set(100, {
      ...winner,
      body: renderClaim(record({ released: { at: new Date().toISOString(), reason: 'aborted', by: 'mac-driver' } })),
      updated_at: new Date().toISOString()
    });
    otherMachineDeletes(200);
    await sweep();

    expect(cachedIds()).toEqual([100]);
    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    const five = (res.body as ItemsIndex).items.find((i) => i.id === '#5');
    expect(five?.started).toBe('');
  });

  it('answers GET /api/items/claim with the surviving claim, not the ghost', async () => {
    await sweep();
    otherMachineDeletes(200);
    await sweep();

    const res = await request(app.getHttpServer()).get('/api/items/claim').query({ project: trackerPath, id: '#5' }).expect(200);
    expect((res.body as ClaimResult).commentId).toBe(100);
  });
});

describe('what the reconcile costs', () => {
  it('makes no per-issue request for a repo whose claims are all released', async () => {
    const released = { at: new Date().toISOString(), reason: 'done', by: 'mac-driver' };
    for (const id of [100, 200]) {
      const c = gh.comments.get(id)!;
      gh.comments.set(id, { ...c, body: renderClaim(record({ released })) });
    }

    await sweep();
    await sweep();

    expect(cachedIds()).toEqual([100, 200]);
    expect(issueReads()).toEqual([]);
  });

  it('makes no per-issue request for a repo with no claims at all', async () => {
    gh.comments.clear();

    await sweep();

    expect(issueReads()).toEqual([]);
  });

  it('sends the per-issue ETag back, and a 304 leaves the cache as it was', async () => {
    await sweep();
    const before = JSON.stringify([...poller().comments(FAKE_REPO)]);

    await sweep();

    const reads = issueReads();
    expect(reads).toHaveLength(2);
    expect(reads[0].ifNoneMatch).toBeUndefined();
    expect(reads[1].ifNoneMatch).toEqual(expect.any(String));
    expect(JSON.stringify([...poller().comments(FAKE_REPO)])).toBe(before);
  });

  it('stops re-checking an issue whose last unreleased claim is gone', async () => {
    await sweep();
    gh.comments.clear();
    await sweep();
    expect(cachedIds()).toEqual([]);

    const before = issueReads().length;
    await sweep();
    expect(issueReads()).toHaveLength(before);
  });
});

/**
 * A closed issue nobody released its claim on was asked about on every sync, for good (#1049): nothing ever takes that claim out of the cache. Once every
 * unreleased claim on it has lapsed there is no holder left to be wrong about, so the issue leaves the list. "Closed" alone is not enough — a session may
 * close its issue before it releases.
 *
 * #7 is the issue under test and only its own reads are counted, as none or at least one: how many sweeps ran is another case's subject.
 */
describe('a closed issue with a lapsed claim', () => {
  const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();
  const lapsed = (): ClaimRecord => record({ session: 'gone', at: minutesAgo(30), heartbeat: minutesAgo(16) });
  const live = (): ClaimRecord => record({ session: 'finishing', at: minutesAgo(30) });
  const readsOf7 = () => issueReads().filter((c) => c.url.includes('/issues/7/comments'));

  function seven(state: 'open' | 'closed', updated_at = '2026-09-22T20:00:00Z'): void {
    gh.issue({ number: 7, title: 'closed, never released', state, state_reason: state === 'closed' ? 'completed' : null, updated_at });
  }

  it('is not read, and the claim stays cached', async () => {
    seven('closed');
    gh.claim(lapsed(), 7, 300);

    await sweep();
    await sweep();

    expect(readsOf7()).toEqual([]);
    expect(cachedIds()).toContain(300);
  });

  it('is read while the claim is live, and a second claim deleted on GitHub leaves the cache', async () => {
    seven('closed');
    gh.claim(live(), 7, 300);
    gh.claim(live(), 7, 301);
    await sweep();
    expect(readsOf7().length).toBeGreaterThan(0);
    expect(cachedIds()).toEqual(expect.arrayContaining([300, 301]));

    otherMachineDeletes(301);
    await sweep();

    expect(cachedIds()).toContain(300);
    expect(cachedIds()).not.toContain(301);
  });

  it('is read when one claim has lapsed and another is live', async () => {
    seven('closed');
    gh.claim(lapsed(), 7, 300);
    gh.claim(live(), 7, 301);

    await sweep();

    expect(readsOf7().length).toBeGreaterThan(0);
  });

  it('an OPEN issue with a lapsed claim is still read', async () => {
    seven('open');
    gh.claim(lapsed(), 7, 300);

    await sweep();

    expect(readsOf7().length).toBeGreaterThan(0);
  });

  it('reopened, is read in full: the ETag of its last read went when it left the list', async () => {
    seven('closed');
    gh.claim(live(), 7, 300);
    await sweep();
    const whileLive = readsOf7().length;
    expect(whileLive).toBeGreaterThan(0);

    // The same claim, sixteen minutes later: the heartbeat is an edit nobody makes any more, so it is set back instead of the clock forward.
    gh.comments.set(300, { ...gh.comments.get(300)!, body: renderClaim(lapsed()), updated_at: new Date().toISOString() });
    await sweep();
    expect(readsOf7()).toHaveLength(whileLive);

    seven('open', new Date().toISOString());
    await sweep();

    const reopened = readsOf7().slice(whileLive);
    expect(reopened.length).toBeGreaterThan(0);
    expect(reopened[0].ifNoneMatch).toBeUndefined();
  });

  it('a heartbeat that does not parse counts as lapsed', async () => {
    seven('closed');
    const claim = gh.claim(record({ session: 'garbled', heartbeat: 'not a date' }), 7, 300);
    gh.comments.set(300, { ...claim, updated_at: minutesAgo(1) });

    await sweep();
    await sweep();

    expect(readsOf7()).toEqual([]);
    expect(cachedIds()).toContain(300);
    expect((await poller().summary(FAKE_REPO)).access).toBe('ok');
  });
});

describe('the grace window', () => {
  /**
   * GitHub's comment listing is eventually consistent — the reason the claim
   * protocol unions two lists — so a claim this process absorbed a second ago
   * can be missing from a list made now. Dropping it would draw a held item as
   * free.
   */
  it('keeps a just-absorbed claim the per-issue list does not show yet', async () => {
    await sweep();
    const young = gh.claim(record({ session: 'fresh', at: new Date().toISOString() }), 5, 300);
    poller().absorbComment(FAKE_REPO, young);
    gh.hideFromIssueLists.add(300);

    await sweep();

    expect(cachedIds()).toContain(300);
  });

  it('drops the same claim once it is older than the grace', async () => {
    await sweep();
    const old = gh.claim(record({ session: 'old', at: new Date(Date.now() - RECONCILE_GRACE_MS - 5_000).toISOString() }), 5, 300);
    poller().absorbComment(FAKE_REPO, old);
    gh.comments.delete(300);

    await sweep();

    expect(cachedIds()).not.toContain(300);
  });

  /** A 304 must not freeze a young comment in: the list it vouches for did not
   *  have it, so once the grace lapses a 304 drops it just as a 200 would. */
  it('drops a grace-kept comment on a later 304 once the grace has lapsed', async () => {
    await sweep();
    const young = gh.claim(record({ session: 'ghost', at: new Date().toISOString() }), 5, 300);
    poller().absorbComment(FAKE_REPO, young);
    gh.comments.delete(300);
    await sweep();
    expect(cachedIds()).toContain(300);

    const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + RECONCILE_GRACE_MS + 5_000);
    try {
      await sweep();
    } finally {
      spy.mockRestore();
    }

    expect(issueReads().at(-1)?.ifNoneMatch).toEqual(expect.any(String));
    expect(cachedIds()).not.toContain(300);
  });
});

describe('failures', () => {
  it('leaves the issue untouched on a rate limit and makes no further per-issue request that tick', async () => {
    gh.issue({ number: 6, title: 'also claimed', updated_at: '2026-09-22T20:00:00Z' });
    gh.claim(record({ session: 'six' }), 6, 150);
    await sweep();
    expect(cachedIds()).toEqual([100, 150, 200]);

    otherMachineDeletes(200);
    otherMachineDeletes(150);
    const before = issueReads().length;
    gh.failNext = { fragment: '/issues/5/comments', status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) } };
    await sweep();

    expect(cachedIds()).toEqual([100, 150, 200]);
    expect((await poller().summary(FAKE_REPO)).access).toBe('rate-limited');
    // #5 is asked first (ascending) and fails; #6 is never asked.
    expect(issueReads().slice(before).map((c) => c.url.match(/\/issues\/(\d+)\//)?.[1])).toEqual(['5']);
  });

  /**
   * #1028 — GitHub answers `410` for a deleted issue and `404` for one the token can no longer see, and neither is the repo's failure: the repo-wide reads
   * just succeeded. The `410` used to be one, so a repo holding a deleted issue's claim read `error` for good, and everything after the reconcile — the
   * labels among it — was never reached again. Either answer means the ISSUE is gone, so its row goes with its comments.
   */
  it.each([404, 410])('a %d on a claimed issue forgets it, row and comments, and the sync goes on to the labels', async (status) => {
    // The bootstrap is still owed: its first list was refused, so the sync under test is the one that has to reach it.
    gh.failNext = { fragment: '/labels', status: 500 };
    await sweep();
    expect(cachedIds()).toEqual([100, 200]);
    const labelReads = () => gh.calls.filter((c) => c.method === 'GET' && c.url.includes(`/repos/${FAKE_REPO}/labels`)).length;
    const before = labelReads();

    const later = Date.now() + LABELS_RETRY_MS;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    gh.failNext = { fragment: '/issues/5/comments', status };
    try {
      await sweep();
    } finally {
      clock.mockRestore();
    }

    expect(cachedIds()).toEqual([]);
    expect(poller().issue(FAKE_REPO, 5)).toBeUndefined();
    expect(await poller().summary(FAKE_REPO)).toMatchObject({ access: 'ok', detail: null });
    expect(labelReads()).toBe(before + 1);
  });

  it('a 500 on a claimed issue is the repo’s failure as before: nothing is forgotten', async () => {
    await sweep();
    gh.failNext = { fragment: '/issues/5/comments', status: 500 };
    await sweep();

    expect(cachedIds()).toEqual([100, 200]);
    expect(poller().issue(FAKE_REPO, 5)).toBeDefined();
    expect((await poller().summary(FAKE_REPO)).access).toBe('error');
  });

  /** GitHub's reads are eventually consistent, so an issue this process has just created and claimed can still answer `404`. */
  it('keeps an issue younger than the grace on a 404, and forgets it once it is older', async () => {
    const created_at = new Date().toISOString();
    gh.issue({ number: 7, title: 'just filed', created_at, updated_at: created_at });
    gh.claim(record({ session: 'filer', at: created_at }), 7, 300);
    gh.failNext = { fragment: '/issues/7/comments', status: 404 };
    await sweep();
    expect(gh.failNext).toBeNull();
    expect(poller().issue(FAKE_REPO, 7)).toBeDefined();
    expect(cachedIds()).toContain(300);

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + RECONCILE_GRACE_MS + 5_000);
    gh.failNext = { fragment: '/issues/7/comments', status: 404 };
    try {
      await sweep();
    } finally {
      clock.mockRestore();
    }
    expect(poller().issue(FAKE_REPO, 7)).toBeUndefined();
    expect(cachedIds()).toEqual([100, 200]);
  });
});

/**
 * An OPEN issue that left the repo without being claimed (#1028). The incremental read never mentions it again and nothing above asks about it, so its row
 * stayed on the board as open work until a restart. Once an hour, and once per `Sync now`, the open issues are listed whole and what is missing is asked for
 * by number; only that answer forgets anything.
 */
describe('the presence check', () => {
  const real = Date.now.bind(Date);
  let ahead = 0;
  const openLists = () => gh.calls.filter((c) => c.method === 'GET' && c.url.includes('/issues?state=open'));
  const singleReads = () => gh.calls.filter((c) => c.method === 'GET' && /\/issues\/\d+$/.test(c.url)).map((c) => Number(c.url.split('/').pop()));
  const cached = (number: number) => poller().issue(FAKE_REPO, number);

  /** #9, open and unclaimed, cached by a first sync. */
  async function withNine(): Promise<void> {
    gh.issue({ number: 9, title: 'unclaimed', updated_at: '2026-09-22T20:00:00Z' });
    await sweep();
    expect(cached(9)).toBeDefined();
    expect(openLists()).toEqual([]);
  }

  async function hourLater(): Promise<void> {
    ahead += PRESENCE_CHECK_MS;
    await sweep();
  }

  beforeEach(() => {
    ahead = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each<[string, 404 | 410]>([
    ['deleted', 410],
    ['out of the token’s sight', 404]
  ])('forgets an open issue that is %s (%d)', async (_name, status) => {
    await withNine();
    if (status === 410) gh.left.set(9, 410);
    else gh.issues.delete(9);
    await hourLater();

    expect(singleReads()).toEqual([9]);
    expect(cached(9)).toBeUndefined();
    expect(cached(5)).toBeDefined();
    expect((await poller().summary(FAKE_REPO)).access).toBe('ok');
  });

  it('forgets an issue transferred to another repo', async () => {
    await withNine();
    gh.left.set(9, 'futin/elsewhere');
    await hourLater();
    expect(cached(9)).toBeUndefined();
  });

  it('forgets the last open issue when it is transferred, though the empty list names no repo', async () => {
    await withNine();
    Object.assign(gh.issues.get(5)!, { state: 'closed', state_reason: 'completed', updated_at: '2026-09-22T21:00:00Z' });
    gh.left.set(9, 'futin/elsewhere');
    await hourLater();
    expect(cached(9)).toBeUndefined();
    expect(cached(5)).toMatchObject({ state: 'closed' });
  });

  /**
   * A renamed repo answers under its new name for every issue, those cached before the rename included, so a name unlike the marker's is not a transfer. The
   * incremental read is stubbed empty, as GitHub's is for issues nobody touched: the fake ignores `since` and would bring the new name before the check ran.
   */
  describe('in a repo renamed since its rows were cached, whose open list comes back empty', () => {
    const renamed = 'https://api.github.com/repos/futin/new-name';
    const nameReads = () => gh.calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/repos/${FAKE_REPO}`));

    beforeEach(async () => {
      await withNine();
      gh.fullName = 'Futin/New-Name';
      for (const issue of gh.issues.values()) issue.repository_url = renamed;
      jest.spyOn(app.get(GithubClient), 'issues').mockResolvedValue({ ...EMPTY_LIST });
      jest.spyOn(app.get(GithubClient), 'openIssues').mockResolvedValue({ ...EMPTY_LIST });
    });

    it('keeps its issues, asking for the repo’s name once', async () => {
      await hourLater();
      expect(singleReads()).toEqual([5, 9]);
      expect(cached(5)).toMatchObject({ repository_url: renamed });
      expect(cached(9)).toBeDefined();
      expect(nameReads()).toHaveLength(1);
    });

    it('still forgets one that was transferred', async () => {
      gh.left.set(5, 'futin/elsewhere');
      await hourLater();
      expect(cached(5)).toBeUndefined();
      expect(cached(9)).toBeDefined();
    });

    it.each<[string, object]>([
      ['fails', { status: 500, data: null, error: 'boom' }],
      ['states no name', { data: {} }]
    ])('changes nothing when the read of the name %s', async (_name, answer) => {
      const repository = jest.spyOn(app.get(GithubClient), 'repository').mockResolvedValue({ ...EMPTY_LIST, data: null, ...answer });
      await hourLater();
      expect(repository).toHaveBeenCalledTimes(1);
      expect(cached(5)).toBeDefined();
      expect(cached(5)!.repository_url).toBeUndefined();
      expect((await poller().summary(FAKE_REPO)).access).toBe('ok');
    });

    it('stops at a limit on the read of the name, with nothing forgotten', async () => {
      jest.spyOn(app.get(GithubClient), 'repository').mockResolvedValue({ ...EMPTY_LIST, status: 429, data: null, retryAfter: 60, secondary: true });
      await hourLater();
      expect(singleReads()).toEqual([5]);
      expect(cached(5)).toBeDefined();
      expect((await poller().summary(FAKE_REPO)).access).toBe('rate-limited');
    });
  });

  it('stores the row of a missing issue that is still here: closed since', async () => {
    await withNine();
    // Closed behind the incremental read: its stamp is older than the mark, which is how a lagging list loses a change.
    Object.assign(gh.issues.get(9)!, { state: 'closed', state_reason: 'completed' });
    jest.spyOn(app.get(GithubClient), 'issues').mockResolvedValueOnce({ ...EMPTY_LIST });
    await hourLater();
    expect(singleReads()).toEqual([9]);
    expect(cached(9)).toMatchObject({ state: 'closed' });
  });

  it.each([500, 403])('changes nothing when the single read answers %d, and leaves access alone', async (status) => {
    await withNine();
    gh.left.set(9, 410);
    gh.failNext = { fragment: '/issues/9', status };
    await hourLater();
    expect(gh.failNext).toBeNull();
    expect(cached(9)).toBeDefined();
    expect((await poller().summary(FAKE_REPO)).access).toBe('ok');
  });

  it('forgets nothing when the second page fails', async () => {
    await withNine();
    gh.issue({ number: 10, title: 'second page', updated_at: '2026-09-22T20:00:01Z' });
    gh.issue({ number: 11, title: 'third page', updated_at: '2026-09-22T20:00:02Z' });
    await sweep();
    gh.left.set(9, 410);
    gh.pageSize = 1;
    gh.failNext = { fragment: '&state=open', status: 500 };
    await hourLater();
    expect(gh.failNext).toBeNull();
    expect(openLists()).toHaveLength(1);
    expect(singleReads()).toEqual([]);
    expect(cached(9)).toBeDefined();
  });

  it.each(UNREADABLE_PAGES)('forgets nothing when the list carries %s', async (_name, page) => {
    await withNine();
    gh.left.set(9, 410);
    jest.spyOn(app.get(GithubClient), 'openIssues').mockResolvedValueOnce(page as never);
    await hourLater();
    expect(singleReads()).toEqual([]);
    expect(cached(9)).toBeDefined();
  });

  it('reads the list to its last page before it calls anything missing', async () => {
    await withNine();
    gh.pageSize = 1;
    await hourLater();
    expect(singleReads()).toEqual([]);
    expect(cached(9)).toBeDefined();
    expect(cached(5)).toBeDefined();
  });

  it('keeps an issue created five seconds ago that the list does not show yet', async () => {
    await withNine();
    ahead += PRESENCE_CHECK_MS;
    const created_at = new Date(Date.now() - 5_000).toISOString();
    poller().absorbIssue(FAKE_REPO, gh.issue({ number: 12, title: 'just filed', created_at, updated_at: created_at }));
    gh.issues.delete(12);
    await sweep();
    expect(openLists()).toHaveLength(1);
    expect(singleReads()).toEqual([]);
    expect(cached(12)).toBeDefined();
  });

  it('asks at most once an hour', async () => {
    await withNine();
    ahead += PRESENCE_CHECK_MS - 60_000;
    await sweep();
    expect(openLists()).toHaveLength(0);
    ahead += 60_000;
    await sweep();
    expect(openLists()).toHaveLength(1);
    ahead += PRESENCE_CHECK_MS - 60_000;
    await sweep();
    expect(openLists()).toHaveLength(1);
  });

  it('asks nothing of a repo with no open issue cached', async () => {
    gh.issues.clear();
    gh.comments.clear();
    // One closed issue: a repo with none at all has no mark, so every issues read is a whole one and counts as the check by itself.
    gh.issue({ number: 9, title: 'closed', state: 'closed', state_reason: 'completed', updated_at: '2026-09-22T20:00:00Z' });
    await sweep();
    expect(cached(9)).toMatchObject({ state: 'closed' });
    await hourLater();
    expect(openLists()).toEqual([]);
  });

  it('asks once for each Sync now, whatever the hour', async () => {
    await withNine();
    gh.left.set(9, 410);
    ahead += SWEEP_FLOOR_MS;
    await poller().arm();
    await poller().tick();
    ahead += SWEEP_FLOOR_MS;
    const before = openLists().length;
    expect(await poller().sweepNow()).toEqual({ kind: 'done' });
    expect(openLists()).toHaveLength(before + 1);
    expect(cached(9)).toBeUndefined();

    // The press is spent: the next timed sweep asks nothing.
    await sweep();
    expect(openLists()).toHaveLength(before + 1);
  });

  it('a press inside the floor, which sweeps nothing, is answered by the next sweep', async () => {
    await withNine();
    await poller().arm();
    await poller().tick();
    expect(await poller().sweepNow()).toEqual({ kind: 'done' });
    expect(openLists()).toEqual([]);
    await sweep();
    expect(openLists()).toHaveLength(1);
  });

  it(`reads at most ${PRESENCE_READS_MAX} missing issues per check, and the rest at the next`, async () => {
    const numbers = Array.from({ length: PRESENCE_READS_MAX + 3 }, (_, i) => 20 + i);
    for (const number of numbers) gh.issue({ number, title: `n${number}`, updated_at: '2026-09-22T20:00:00Z' });
    await sweep();
    for (const number of numbers) gh.left.set(number, 410);
    await hourLater();
    expect(singleReads()).toEqual(numbers.slice(0, PRESENCE_READS_MAX));
    expect(numbers.filter((n) => cached(n) !== undefined)).toEqual(numbers.slice(PRESENCE_READS_MAX));
    await hourLater();
    expect(numbers.filter((n) => cached(n) !== undefined)).toEqual([]);
  });

  it('ends on a rate limit, recorded as the repo’s, with no further read', async () => {
    gh.issue({ number: 9, title: 'one', updated_at: '2026-09-22T20:00:00Z' });
    gh.issue({ number: 10, title: 'two', updated_at: '2026-09-22T20:00:00Z' });
    await sweep();
    gh.left.set(9, 410);
    gh.left.set(10, 410);
    ahead += PRESENCE_CHECK_MS;
    gh.failNext = { fragment: '/issues/9', status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) } };
    await sweep();
    expect(singleReads()).toEqual([9]);
    expect(cached(9)).toBeDefined();
    expect((await poller().summary(FAKE_REPO)).access).toBe('rate-limited');
  });

  it('forgets a transferred issue’s comments with its row', async () => {
    await withNine();
    gh.claim(record({ session: 'nine', released: { at: new Date().toISOString(), reason: 'stop', by: 'nine' } }), 9, 400);
    await sweep();
    expect(cachedIds()).toContain(400);
    gh.left.set(9, 'futin/elsewhere');
    await hourLater();
    expect(cachedIds()).toEqual([100, 200]);
  });
});

/**
 * A `200` whose list cannot be read says nothing about which comments exist (#866). It used to count as an empty, complete one, so every comment on the
 * issue older than the grace was deleted — a live claim included — and the board showed an item a session was working on as free.
 *
 * Two layers, two groups of cases: what the wire carries, where the client's own check (#865) answers `status: 0`, and the same page handed to the poller
 * as a `200`, which is what pins the reconcile's check beside its delete.
 */
describe('a 200 whose comment list cannot be read', () => {
  async function holderOf(id: string): Promise<string | undefined> {
    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    return (res.body as ItemsIndex).items.find((i) => i.id === id)?.holder?.session;
  }

  /** The next per-issue read in the client's place, and only that one. */
  function nextIssueRead(page: (typeof UNREADABLE_PAGES)[number][1]): jest.SpyInstance {
    return jest.spyOn(app.get(GithubClient), 'issueComments').mockResolvedValueOnce(page);
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(UNREADABLE_BODIES)('keeps a live claim in the cache, and the row still names its holder, when the body %s', async (_name, body) => {
    await sweep();
    gh.failNext = { fragment: '/issues/5/comments', status: 200, headers: { etag: '"unreadable"' }, ...body };
    await sweep();

    expect(gh.failNext).toBeNull();
    expect(cachedIds()).toEqual([100, 200]);
    expect(await holderOf('#5')).toBe('mac-driver');
  });

  it.each(UNREADABLE_PAGES)('keeps a live claim in the cache, and the row still names its holder, when the page carries %s', async (_name, page) => {
    await sweep();
    const read = nextIssueRead(page);
    await sweep();

    expect(read).toHaveBeenCalledTimes(1);
    expect(cachedIds()).toEqual([100, 200]);
    expect(await holderOf('#5')).toBe('mac-driver');
  });

  it.each(UNREADABLE_PAGES)('deletes nothing when page 1 reads and page 2 carries %s', async (_name, page) => {
    await sweep();
    gh.pageSize = 1;
    // Moves the list's ETag, so the next read is a paginated `200` and not a `304`.
    gh.comments.get(100)!.updated_at = new Date().toISOString();
    // The repo-wide reads paginate at this size too, so every other page is the real one.
    const client = app.get(GithubClient);
    const real = client.page.bind(client);
    const second = jest
      .spyOn(client, 'page')
      .mockImplementation(((url, opts) => (/\/issues\/5\/comments/.test(url) ? Promise.resolve(page) : real(url, opts))) as typeof client.page);
    await sweep();

    expect(second.mock.calls.filter(([url]) => /\/issues\/5\/comments/.test(url))).toHaveLength(1);
    expect(cachedIds()).toEqual([100, 200]);
  });

  it('asks again on the next tick with the ETag of the last good read, and a readable list that lacks the claim deletes it', async () => {
    await sweep();
    otherMachineDeletes(200);
    nextIssueRead(UNREADABLE_PAGES[0][1]);
    await sweep();
    expect(cachedIds()).toEqual([100, 200]);

    const before = issueReads();
    await sweep();
    const next = issueReads().slice(before.length);
    expect(next).toHaveLength(1);
    expect(next[0].ifNoneMatch).toBeDefined();
    expect(next[0].ifNoneMatch).not.toBe('"unreadable"');
    expect(cachedIds()).toEqual([100]);
  });

  it('counts an empty array as readable: every comment on the issue is gone', async () => {
    await sweep();
    otherMachineDeletes(100);
    otherMachineDeletes(200);
    await sweep();
    expect(cachedIds()).toEqual([]);
  });
});

describe('the repo-wide stream', () => {
  /** `commentsHwm` belongs to the repository-wide read alone — the task-46
   *  incident that field's doc describes is what a shared mark re-opens. */
  it('does not move the comments high-water mark from a reconcile', async () => {
    await sweep();

    // A comment only the per-issue list returns, stamped far in the future so
    // any mark it moved would show up in the next repo-wide `since`.
    const late = gh.claim(record({ session: 'late' }), 5, 400);
    late.updated_at = '2099-01-01T00:00:00Z';
    gh.hideFromRepoStream.add(400);

    await sweep();
    expect(cachedIds()).toContain(400);

    await sweep();
    const reads = gh.calls.filter((c) => c.url.includes('/issues/comments?'));
    expect(reads.at(-1)?.url).not.toContain(encodeURIComponent('2099-01-01T00:00:00Z'));
  });
});

/** #876: page 1's ETag of a long comment list, and a reconcile answer that is older than a write of this server. Driven through `listServer`, whose ETag covers
 *  one page as GitHub's is assumed to; `FakeGithub`'s digests the whole list, which is the very thing these cases cannot assume. */
describe('a long comment list and a late reconcile answer (#876)', () => {
  const OLD = '2026-09-22T20:00:00Z';
  const row = (id: number, body: string, updated = OLD): Record<string, unknown> => ({
    id,
    issue_url: `https://api.github.com/repos/${FAKE_REPO}/issues/5`,
    html_url: `https://github.com/${FAKE_REPO}/issues/5#issuecomment-${id}`,
    created_at: OLD,
    updated_at: updated,
    user: { login: 'futin' },
    author_association: 'OWNER',
    body
  });
  const released = { at: OLD, reason: 'done', by: 'mac-driver' };

  function over(lists: ListServer): TrackerPollerService {
    const registry = { load: () => ({ projects: [{ name: 'gamma', path: trackerPath, createdAt: OLD }] }) } as unknown as RegistryService;
    return new TrackerPollerService(registry, new GithubClient(lists.fetch), fakeSyncStore().repo);
  }
  const ids = (p: TrackerPollerService): number[] => [...p.comments(FAKE_REPO)].map((c) => c.id).sort((a, b) => a - b);

  it('an issue with 101 comments: a comment the repo-wide read cached is still there after the reconcile', async () => {
    const lists = listServer();
    const rows = [row(1000, renderClaim(record())), ...Array.from({ length: 100 }, (_, i) => row(1001 + i, 'talk'))];
    lists.repoComments = [...rows] as never;
    lists.issueComments = [...rows] as never;
    const p = over(lists);
    await p.tick();
    expect(ids(p)).toHaveLength(101);

    // Well past the grace, so only the list itself can say it exists; page 1 of that list has not changed.
    const late = row(1200, 'parked question', '2026-09-22T20:30:00Z');
    lists.repoComments.push(late as never);
    lists.issueComments.push(late as never);
    await p.tick();
    expect(ids(p)).toContain(1200);
    p.disarm();
  });

  it.each([
    ['a newer stamp', '2026-09-22T20:30:00Z'],
    ['the same stamp', OLD]
  ])('a claim released while the reconcile read was out stays released: %s', async (_name, updated) => {
    const lists = listServer();
    lists.repoComments = [row(1000, renderClaim(record()))] as never;
    lists.issueComments = [row(1000, renderClaim(record()))] as never;
    const p = over(lists);
    const { reached, release } = lists.hold(ISSUE_COMMENTS_READ);
    const tick = p.tick();
    await reached;
    p.absorbComment(FAKE_REPO, row(1000, renderClaim(record({ released })), updated) as never);
    release();
    await tick;
    const [claim] = [...p.comments(FAKE_REPO)];
    expect(parseClaim(claim, p.writerLookup(FAKE_REPO))?.released).toEqual(released);
    p.disarm();
  });

  it('a claim deleted while the reconcile read was out is not put back', async () => {
    const lists = listServer();
    lists.repoComments = [row(1000, renderClaim(record())), row(1001, renderClaim(record({ session: 'loser' })))] as never;
    lists.issueComments = [...lists.repoComments];
    const p = over(lists);
    const { reached, release } = lists.hold(ISSUE_COMMENTS_READ);
    const tick = p.tick();
    await reached;
    p.forgetComment(FAKE_REPO, 1001);
    release();
    await tick;
    expect(ids(p)).toEqual([1000]);
    p.disarm();
  });
});
