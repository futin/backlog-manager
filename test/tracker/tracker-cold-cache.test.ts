import { rmSync } from 'node:fs';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../server/src/database/database.module';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { ItemsModule } from '../../server/src/items/items.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { REGISTRY_FILE, RegistryService } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { FakeGithub, FAKE_REPO } from '../helpers/github';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';
import type { BacklogItem, ClaimRecord, ClaimResult, ItemsIndex } from '../../shared/types';

/**
 * A claim posted BEFORE this process started (task-46 fix pass, the review's
 * Critical).
 *
 * Every other suite in this branch seeds its claims and then ticks, so the
 * cache always saw the comment arrive. That is the easy half of the world. The
 * hard half — and the one the whole phase exists for — is a server that starts
 * up into a repo where somebody, possibly on another machine, is already
 * holding an item:
 *
 *   * `docker compose restart`, a `pnpm run dev` reload, a laptop reboot;
 *   * the SECOND machine's server, which has never seen the first machine's
 *     comments at all;
 *   * a `backlog.mjs stop` that is the first thing to touch a server nobody has
 *     opened the board on, so the poller has never even been armed.
 *
 * In all three the question is the same: does this build still know who holds
 * the item? Until this fix it did not, and the two answers it gave were the two
 * worst available — the board drew a held item as FREE with its dispatch button
 * enabled, and `backlog.mjs stop` printed `not in progress` and exited 1,
 * orphaning the claim with `in-progress` and the assignee still set and the
 * session's counters (which only the CLI can compute) lost for good.
 *
 * ## Why the timestamps in this file are exact
 *
 * The bug was arithmetic, not logic. `syncRepo` reads issues first and
 * `absorbIssues` advances the high-water mark to the newest issue's
 * `updated_at`; the comments request then sent THAT as its `since`. So a claim
 * is invisible exactly when some OTHER issue has been touched more recently
 * than the claimed one — which is the ordinary state of any repo with more than
 * one issue in it. #5 is claimed at 10:00 and #9 is edited at 10:05 below, and
 * those five minutes are the whole failure.
 */

const TOKEN = 'ghp_task46ColdCacheSentinel';
const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: FAKE_REPO });

const dirs: string[] = [];
const env = { ...process.env };

let app: INestApplication;
let gh: FakeGithub;
let trackerPath: string;

/** A live claim, held now — only its `at`/`heartbeat` matter to these cases. */
function record(over: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    v: 1,
    session: 'the-other-machine',
    phase: 'execute',
    at: '2026-09-18T10:00:00Z',
    heartbeat: new Date().toISOString(),
    counters: { groomElapsed: 0, executeElapsed: 42, groomTokens: 0, executeTokens: 900 },
    ...over
  };
}

/**
 * A repo as it looks to a server that has just started: #5 claimed at 10:00,
 * #9 touched at 10:05, and the claim comment stamped 10:00 like the issue it
 * sits on. Nothing is ticked here — each case decides whether the poller ever
 * runs, because that is the variable under test.
 */
async function build(): Promise<void> {
  gh = new FakeGithub();
  gh.issue({ number: 5, title: 'somebody is on this', updated_at: '2026-09-18T10:00:00Z' });
  gh.issue({ number: 9, title: 'edited more recently', updated_at: '2026-09-18T10:05:00Z' });
  const claim = gh.claim(record(), 5, 100);
  claim.created_at = '2026-09-18T10:00:00Z';
  claim.updated_at = '2026-09-18T10:00:00Z';

  trackerPath = makeProject('gamma', [], GITHUB_MARKER);
  dirs.push(trackerPath);

  /* The bootstrap hook arms the poller, and `arm()` starts its first sweep
     fire-and-forget — so an app built with a token present has already made a
     round of requests by the time a case looks at the log, and every count
     below would be off by one sweep it did not ask for. `disarm()` cannot undo
     it either: that clears the timer, not a sweep already in flight.

     Withholding the token across `init()` is what actually prevents it —
     `shouldPoll()` is false without one, so `arm()` clears the timer and
     returns having done nothing. The token goes back immediately afterwards,
     before any case runs, so the sweeps each case DOES ask for are ordinary. */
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

/** `#5` as `/api/items` renders it. */
async function itemFive(): Promise<{ started: string; phase: string; executeElapsed: number } | undefined> {
  const res = await request(app.getHttpServer()).get('/api/items').expect(200);
  return (res.body as ItemsIndex).items.find((i) => i.id === '#5');
}

/** One sweep, and no successor: `sweep()` schedules the next tick when it
 *  finishes, and a pending timer is one more thing that could fire between a
 *  case's act and its assert. */
async function sweep(): Promise<void> {
  const poller = app.get(TrackerPollerService);
  await poller.tick();
  poller.disarm();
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

/* A hold is read off a comment. A sync that got the issues and not the comments leaves `polledAt` looking healthy over a cache that has seen no claim, so
   the item has to say it itself, or a restart during a GitHub hiccup offers up everything a run stopped. */
describe('comments this process has not read to the end', () => {
  const unread = async (): Promise<unknown[]> => {
    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    return (res.body as ItemsIndex).items.map((i) => i.commentsUnread);
  };

  /** One item the way `dispatch` looks it up, which is a mapping of its own beside the list's. */
  const found = (number: number): Promise<BacklogItem | null> =>
    app.get(GithubSource).find(`gh:${FAKE_REPO}#${number}`, app.get(RegistryService).load());

  it('are said on every open item after a sync whose comments read failed, and not after the one that lands', async () => {
    gh.issue({ number: 3, title: 'closed long ago', state: 'closed', updated_at: '2026-09-18T09:00:00Z' });
    gh.failNext = { fragment: '/issues/comments', status: 500 };
    await sweep();
    // Before the request, because serving the index arms the poller again, and the sweep that starts may read the comments first.
    expect((await found(5))?.commentsUnread).toBe(true);
    expect((await found(3))?.commentsUnread).toBeUndefined();
    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    const said = Object.fromEntries((res.body as ItemsIndex).items.map((i) => [i.id, i.commentsUnread]));
    expect(said).toEqual({ '#3': undefined, '#5': true, '#9': true });
    expect(Object.keys(said)).toHaveLength(3);

    await sweep();
    expect(await unread()).toEqual([undefined, undefined, undefined]);
    expect((await found(5))?.commentsUnread).toBeUndefined();
    expect((await itemFive())?.started).toBe('2026-09-18T10:00:00Z');
  });

  it('are not said again when a later read fails: the cache is old then, which polledAt says', async () => {
    await sweep();
    gh.failNext = { fragment: '/issues/comments', status: 500 };
    await sweep();
    expect(gh.failNext).toBeNull();
    expect(await unread()).toEqual([undefined, undefined]);
  });

  it('are said while only the first page has been read', async () => {
    gh.pageSize = 1;
    const chatter = gh.claim(record(), 9, 50);
    chatter.body = 'just a conversation comment';
    chatter.updated_at = '2026-09-17T09:00:00Z';
    // The comments list's second page: its first request carries no `bm_page`.
    gh.failNext = { fragment: '/issues/comments?bm_page=', status: 500 };
    await sweep();
    expect(gh.failNext).toBeNull();
    expect(await unread()).toEqual([true, true]);
  });

  /* The comments can all be here and the claim still count for nothing: a member's claim is believed once their write access is known, and that read can fail
     after the comments landed. Drawn as free, the item is started under a person who has not settled it. */
  it('are said on the one issue whose claimant has no permission verdict yet, until it lands and the hold shows', async () => {
    const released = { at: '2026-09-18T10:00:00Z', reason: 'parked', by: 'the-other-machine' };
    const run: ClaimRecord['run'] = {
      runId: 'run-20260918-090000',
      startedAt: '2026-09-18T09:00:00Z',
      mergeMode: 'merge',
      questionMode: 'park',
      maxItems: null,
      base: 'main'
    };
    gh.comments.get(100)!.body = gh.claim(record({ run, released }), 5, 101).body;
    gh.comments.delete(101);
    Object.assign(gh.comments.get(100)!, { author_association: 'MEMBER', user: { login: 'm' } });
    gh.permissions.set('m', 'write');
    gh.failNext = { fragment: '/collaborators/', status: 500 };
    await sweep();
    expect(gh.failNext).toBeNull();
    const five = await found(5);
    expect([five?.commentsUnread, five?.hold]).toEqual([true, undefined]);
    expect((await found(9))?.commentsUnread).toBeUndefined();
    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    expect(Object.fromEntries((res.body as ItemsIndex).items.map((i) => [i.id, i.commentsUnread]))).toEqual({ '#5': true, '#9': undefined });

    await app.get(TrackerPollerService).resolveWriters(FAKE_REPO, ['m'], TOKEN, { fresh: true });
    const known = await found(5);
    expect(known?.commentsUnread).toBeUndefined();
    expect(known?.hold).toMatchObject({ kind: 'parked', commentId: 100 });
  });
});

describe('a claim made before this process started', () => {
  /**
   * The POLLER's half, and the one that cannot be papered over by a fallback:
   * `claimsByIssue` (`github.source.ts`'s `list`) reads the cache and nothing
   * else, so if the sweep did not bring the comment in, every board in the
   * world draws #5 as free while a session holds it.
   */
  it('is in the cache after one sweep, so the board draws the item as held', async () => {
    await sweep();

    const item = await itemFive();
    expect(item?.started).toBe('2026-09-18T10:00:00Z');
    expect(item?.phase).toBe('execute');
    // The counters ride the same claim: an item whose accrued cost reads zero
    // after a restart is the same defect wearing a different number.
    expect(item?.executeElapsed).toBe(42);
  });

  /**
   * The same sweep, through the read route — `backlog.mjs stop`'s lookup.
   * Asserted beside the board's because the two readers are independent and
   * the failure was worse on this one: the board merely looked wrong, while the
   * CLI ended the session by losing the counters.
   */
  it('is answered by GET /api/items/claim after one sweep', async () => {
    await sweep();

    const res = await request(app.getHttpServer())
      .get('/api/items/claim')
      .query({ project: trackerPath, id: '#5' })
      .expect(200);
    expect((res.body as ClaimResult).commentId).toBe(100);
    expect((res.body as ClaimResult).record.session).toBe('the-other-machine');
  });

  /**
   * The comments read must ask for a window of its OWN. Stated as a request
   * assertion rather than only as an outcome because the outcome above can be
   * made green by a fallback, and this is the line that actually decides
   * whether the cache is complete: the first sweep of a repo has seen no
   * comments, so it must send no `since` at all.
   */
  it('asks for every comment on the first sweep, never since the newest issue', async () => {
    await sweep();

    const commentReads = gh.calls.filter((c) => c.method === 'GET' && c.url.includes('/issues/comments'));
    expect(commentReads).toHaveLength(1);
    expect(commentReads[0].url).not.toContain('since=');
    // And the issues read DID send its own mark forward on the next sweep, so
    // the two marks are provably separate rather than both simply disabled.
    // Each mark is sent moved back by `SINCE_OVERLAP_MS` (five minutes).
    await sweep();
    const second = gh.calls.filter((c) => c.method === 'GET' && c.url.includes('/issues?state=all'));
    expect(second[1].url).toContain(`since=${encodeURIComponent('2026-09-18T10:00:00.000Z')}`);
  });

  /**
   * The second sweep asks from the newest COMMENT, not from zero: the mark has
   * to move or every tick re-reads the whole repo's comment history, which is
   * the cost `since` exists to avoid.
   */
  it('moves its own comments mark, so a later sweep asks from the newest comment', async () => {
    await sweep();
    await sweep();

    const commentReads = gh.calls.filter((c) => c.method === 'GET' && c.url.includes('/issues/comments'));
    expect(commentReads).toHaveLength(2);
    expect(commentReads[1].url).toContain(`since=${encodeURIComponent('2026-09-18T09:55:00.000Z')}`);
  });

  /**
   * `Link` is followed to the end. A repo with more than a page of comments
   * newer than the mark would otherwise land only its first page, and a claim
   * is as likely to be on the second — the issues loop one method up has always
   * paginated, and this one silently did not.
   */
  it('follows the comments pagination, so a claim on a later page still lands', async () => {
    // Two comments, one row per page, and the claim is the SECOND — so only a
    // caller that follows `rel="next"` ever sees it.
    gh.pageSize = 1;
    const chatter = gh.claim(record(), 9, 50);
    chatter.body = 'just a conversation comment';
    chatter.updated_at = '2026-09-17T09:00:00Z';

    await sweep();

    expect((await itemFive())?.started).toBe('2026-09-18T10:00:00Z');
  });

  /**
   * The COLD path, and the one the poller fix alone cannot reach: a server
   * nobody has opened the board on has never armed the poller, so its cache is
   * empty rather than merely incomplete. `readClaim` falls back to one fresh
   * read, because a cache miss means "this process has not seen it" and
   * answering `null` there is what orphans the claim.
   *
   * No tick anywhere in this case — that is the whole point of it.
   */
  it('is answered by GET /api/items/claim with no sweep at all, from a fresh read', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/items/claim')
      .query({ project: trackerPath, id: '#5' })
      .expect(200);

    expect((res.body as ClaimResult).commentId).toBe(100);
    expect((res.body as ClaimResult).record.counters.executeElapsed).toBe(42);
    // It really did go to the network, and only for this one issue's comments.
    expect(gh.calls.filter((c) => c.url.includes('/issues/5/comments'))).toHaveLength(1);
  });

  /** A genuinely unclaimed item still answers `null` — the fallback must not
   *  turn "nobody holds it" into an error or into a phantom claim. */
  it('answers null for an unclaimed item, having looked', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/items/claim')
      .query({ project: trackerPath, id: '#9' })
      .expect(200);

    expect(res.body).toEqual({});
    expect(gh.calls.filter((c) => c.url.includes('/issues/9/comments'))).toHaveLength(1);
  });

  /**
   * Two live claims on #5 — a race window (bug-58): the winner at 100, posted
   * first, and a loser at 101 that has not deleted its comment yet. `claim`
   * leaves such a comment standing for the full stale window when its delete
   * fails, so this is not a one-tick state. The route must name the WINNER,
   * the lowest live id, on both of its paths.
   *
   * Both comments are stamped as edited NOW, the way the heartbeat that keeps
   * a claim live edits its comment: since #266 a heartbeat is held to its
   * comment's `updated_at` plus `CLAIM_HEARTBEAT_SKEW_MS`, so `build`'s 10:00
   * stamp would clamp both claims stale and leave no live claim to choose from.
   */
  function seedLoser(): void {
    const now = new Date().toISOString();
    const loser = gh.claim(record({ session: 'the-loser' }), 5, 101);
    loser.created_at = '2026-09-18T10:00:00Z';
    loser.updated_at = now;
    gh.comments.get(100)!.updated_at = now;
  }

  it('answers the lowest live claim, not the newest, from the cache', async () => {
    seedLoser();
    await sweep();

    const res = await request(app.getHttpServer())
      .get('/api/items/claim')
      .query({ project: trackerPath, id: '#5' })
      .expect(200);
    expect((res.body as ClaimResult).commentId).toBe(100);
    expect((res.body as ClaimResult).record.session).toBe('the-other-machine');
  });

  it('answers the lowest live claim, not the newest, from the fresh read', async () => {
    seedLoser();

    const res = await request(app.getHttpServer())
      .get('/api/items/claim')
      .query({ project: trackerPath, id: '#5' })
      .expect(200);
    expect((res.body as ClaimResult).commentId).toBe(100);
    expect((res.body as ClaimResult).record.session).toBe('the-other-machine');
    expect(gh.calls.filter((c) => c.url.includes('/issues/5/comments'))).toHaveLength(1);
  });

  /** …and the cache is still the fast path: a claim already there costs no
   *  request at all, which is what keeps `stop` free in the common case. */
  it('makes no request when the cache already holds the claim', async () => {
    await sweep();
    gh.calls.length = 0;

    await request(app.getHttpServer()).get('/api/items/claim').query({ project: trackerPath, id: '#5' }).expect(200);
    expect(gh.calls).toEqual([]);
  });
});

/**
 * The read route's refusals carry the SAME statuses the twelve write routes give (bug #270): `readClaim` used to collapse every refusal but `not-found` into
 * a 502, so `backlog.mjs stop` was told "GitHub failed" for a token this machine is missing (a 503 — fix the environment) and for a rate limit (a 429 with
 * the reset time — wait). Both cases take the fresh-read path: no sweep, so the cache holds nothing and the route has to ask GitHub, or find it cannot.
 */
describe('GET /api/items/claim refusals', () => {
  it('answers 503 when this machine has no token', async () => {
    delete process.env[GITHUB_TOKEN_ENV];
    const res = await request(app.getHttpServer()).get('/api/items/claim').query({ project: trackerPath, id: '#5' }).expect(503);
    expect(res.body.error).toMatch(/BM_GITHUB_TOKEN/);
  });

  it('answers 429 with resetAt when GitHub rate-limits the fresh read', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    gh.failNext = { fragment: '/issues/5/comments', status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } };
    const res = await request(app.getHttpServer()).get('/api/items/claim').query({ project: trackerPath, id: '#5' }).expect(429);
    expect(res.body.resetAt).toBe(new Date(reset * 1000).toISOString());
  });
});
