import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { readyStore } from '../helpers/mongo';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerSyncRepository } from '../../server/src/tracker/tracker-sync.repository';
import type { SyncInterval } from '../../shared/types';
import { SWEEP_FLOOR_MS, TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_SWEEP_WAIT_MS } from '../../shared/types';
import { PR_TTL_MS, PullRequestsService } from '../../server/src/tracker/pulls.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { listenLoopback } from '../helpers/app';
import { FAKE_REPO, FakeGithub } from '../helpers/github';
import { makeProject, makeRegistry } from '../helpers/store';

/**
 * `POST /api/github/sweep` — the popover head's `Sync now` (plan 4 Task 5, spec §5). One app per case over an in-memory GitHub behind a real `GithubClient`.
 * `Date.now` is shifted by `skew` so a case can step past the floor or the PR cache's TTL without sleeping; the poller, the PR cache and the fake all read it.
 */

const OTHER = 'futin/y';
const OFF_REPO = 'futin/z';
const env = { ...process.env };
const realNow = Date.now.bind(Date);
/** Taken before any case installs fake timers, so `settleUntil`'s sleeps stay real under them. */
const realSetTimeout = setTimeout;
const dirs: string[] = [];
let skew = 0;
let app: INestApplication;
let gh: FakeGithub;
let poller: TrackerPollerService;

const marker = (repo: string) => JSON.stringify({ kind: 'github', repo });

/** `repos` are registered one project each; `intervals` is the tracker-sync file (`off` for a repo that is not polled). */
/**
 * Answers the interval read from memory instead of Mongo. Two cases here are about TIMING — a fake clock that must see the bound timer start, and a PR read
 * that has to still be in flight when the press reaches it — and a real round trip to the database between those two moments is exactly the gap they measure.
 * The repository's own behaviour has its suite in `tracker-sync-store.test.ts`.
 */
function intervalsFromMemory(intervals: Record<string, string>): void {
  jest.spyOn(app.get(TrackerSyncRepository), 'readAll').mockResolvedValue(new Map(Object.entries(intervals) as [string, SyncInterval][]));
}

async function build(repos: string[], opts: { intervals?: Record<string, string>; token?: boolean } = {}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'bm-gh-sweep-'));
  dirs.push(root);
  if (opts.token === false) delete process.env[GITHUB_TOKEN_ENV];
  else process.env[GITHUB_TOKEN_ENV] = 'tok';
  process.env.BM_WATCHDOG = 'off';
  process.env.BM_ORCH_HOME = join(root, 'orchestrator');
  gh = new FakeGithub();
  gh.addPr(FAKE_REPO, { number: 7 });
  gh.addRepo(OTHER);
  gh.addRepo(OFF_REPO);
  const registry = makeRegistry(repos.map((repo, i) => ({ name: `p${i}`, path: makeProject(`gh-sweep-${i}`, [], marker(repo)) })));
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(registry)
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'tracker-sync', opts.intervals ?? {});
  poller = app.get(TrackerPollerService);
  // The poller arms itself at bootstrap; settle that first sweep, then forget its calls so every count below is the press's own.
  await poller.tick();
  gh.calls.length = 0;
  skew += SWEEP_FLOOR_MS + 1_000;
}

const sweep = (body: unknown = {}) =>
  request(app.getHttpServer()).post('/api/github/sweep').set('content-type', 'application/json').send(JSON.stringify(body));
/** Issue-list reads per repo: the poller's one call per synced repo. */
const syncs = (repo: string) => gh.calls.filter((c) => c.method === 'GET' && c.url.includes(`/repos/${repo}/issues?`)).length;
const prReads = (repo: string) => gh.graphqlCalls('PullRequests', repo).length;
/** Polls `ready` on the macrotask queue: a held answer leaves the request in flight, and a case waits for the call it is about to race to have gone out. */
async function waitFor(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ready(); i += 1) await new Promise((r) => setTimeout(r, 5));
  if (!ready()) throw new Error('timed out waiting');
}
const stateOf = (repo: string) => (poller as unknown as { stateOf(r: string): { sleepUntil: number | null; secondaryUntil: number | null } }).stateOf(repo);

beforeEach(() => {
  skew = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await app.close();
  process.env = { ...env };
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('POST /api/github/sweep', () => {
  it('is 409 with no token, and makes no call', async () => {
    await build([FAKE_REPO], { token: false });
    expect((await sweep().expect(409)).body).toEqual({ message: 'GitHub is not being polled' });
    expect(gh.calls).toEqual([]);
  });

  it('a press whose sweep finds the token gone leaves no forced repo behind for the next one', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    // Armed (a timer is pending) but the token is removed before the sweep runs: the sweep exits at its no-token check.
    delete process.env[GITHUB_TOKEN_ENV];
    await poller.sweepNow();
    expect((poller as unknown as { forceNow: Set<string> }).forceNow.size).toBe(0);
  });

  it('is 409 when nothing is armed: every connected repo off, its cold sync spent', async () => {
    await build([OFF_REPO], { intervals: { [OFF_REPO]: 'off' } });
    expect((await sweep().expect(409)).body).toEqual({ message: 'GitHub is not being polled' });
  });

  it('skips an off repo, syncs the others regardless of due, and answers the trackers payload', async () => {
    await build([FAKE_REPO, OTHER, OFF_REPO], { intervals: { [FAKE_REPO]: '5m', [OTHER]: '5m', [OFF_REPO]: 'off' } });
    // 1h repos are not due a second after their cold sync; the press syncs them anyway.
    const res = await sweep().expect(200);
    expect(syncs(FAKE_REPO)).toBe(1);
    expect(syncs(OTHER)).toBe(1);
    expect(syncs(OFF_REPO)).toBe(0);
    expect(res.body.platforms[0]).toMatchObject({ kind: 'github', hasToken: true });
    expect(res.body.projects).toHaveLength(3);
    expect(JSON.stringify(res.body)).not.toContain('tok"');
  });

  // 2026-12-04: a press joining the boot sweep answered at the bound while that sweep still walked the rest; the payload must say which it still owes.
  it('GET /api/trackers names the repos a running sweep still owes as syncing, and none once it ends', async () => {
    await build([FAKE_REPO, OTHER, OFF_REPO], { intervals: { [FAKE_REPO]: '5m', [OTHER]: '5m', [OFF_REPO]: 'off' } });
    const target = poller as unknown as { syncRepo(repo: string, token: string): Promise<void> };
    const real = target.syncRepo.bind(poller);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    jest.spyOn(target, 'syncRepo').mockImplementation(async (repo, token) => {
      if (repo === OTHER) await held;
      return real(repo, token);
    });
    const press = poller.sweepNow();
    await waitFor(() => poller.syncing(OTHER) && !poller.syncing(FAKE_REPO));
    const syncingOf = (body: { projects: { repo: string | null; syncing: boolean }[] }) => Object.fromEntries(body.projects.map((p) => [p.repo, p.syncing]));
    const mid = await request(app.getHttpServer()).get('/api/trackers').expect(200);
    expect(syncingOf(mid.body)).toEqual({ [FAKE_REPO]: false, [OTHER]: true, [OFF_REPO]: false });
    release();
    await press;
    const after = await request(app.getHttpServer()).get('/api/trackers').expect(200);
    expect(syncingOf(after.body)).toEqual({ [FAKE_REPO]: false, [OTHER]: false, [OFF_REPO]: false });
  });

  it('a sync that throws ends the sweep owing nothing, so no repo after it reads syncing', async () => {
    await build([FAKE_REPO, OTHER], { intervals: { [FAKE_REPO]: '5m', [OTHER]: '5m' } });
    jest.spyOn(poller as unknown as { syncRepo(repo: string, token: string): Promise<void> }, 'syncRepo').mockRejectedValue(new Error('boom'));
    (poller as unknown as { forceNow: Set<string> }).forceNow.add(FAKE_REPO).add(OTHER);
    await expect((poller as unknown as { sweep(): Promise<void> }).sweep()).rejects.toThrow('boom');
    expect(poller.syncing(FAKE_REPO)).toBe(false);
    expect(poller.syncing(OTHER)).toBe(false);
  });

  it('two concurrent presses make one call per repo', async () => {
    await build([FAKE_REPO, OTHER], { intervals: { [FAKE_REPO]: '5m', [OTHER]: '5m' } });
    await Promise.all([sweep().expect(200), sweep().expect(200)]);
    expect(syncs(FAKE_REPO)).toBe(1);
    expect(syncs(OTHER)).toBe(1);
  });

  it('a press a second later makes no call', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    await sweep().expect(200);
    const after = gh.calls.length;
    skew += 1_000;
    await sweep().expect(200);
    expect(gh.calls.length).toBe(after);
  });

  it('names one repo: only it is synced', async () => {
    await build([FAKE_REPO, OTHER], { intervals: { [FAKE_REPO]: '5m', [OTHER]: '5m' } });
    await sweep({ repo: OTHER }).expect(200);
    expect(syncs(OTHER)).toBe(1);
    expect(syncs(FAKE_REPO)).toBe(0);
  });

  it('an unregistered repo is 404 with the existing sentence', async () => {
    await build([FAKE_REPO]);
    const res = await sweep({ repo: 'nobody/else' }).expect(404);
    expect(res.body).toEqual({ error: 'nobody/else is not the repo of a registered GitHub project' });
    expect(gh.calls).toEqual([]);
  });

  it.each([[{ repo: 3 }], [{ repo: 'not a repo' }], [{ repo: '' }]])('the body %j is 400', async (body) => {
    await build([FAKE_REPO]);
    const res = await sweep(body).expect(400);
    expect(res.body.error).toContain('repo');
    expect(gh.calls).toEqual([]);
  });

  it('an asleep named repo is 429 with the later of both ends, and makes no call', async () => {
    await build([FAKE_REPO]);
    const hourly = Date.now() + 600_000;
    const secondary = Date.now() + 900_000;
    Object.assign(stateOf(FAKE_REPO), { sleepUntil: hourly, secondaryUntil: secondary });
    const res = await sweep({ repo: FAKE_REPO }).expect(429);
    expect(res.body).toEqual({ message: 'rate limited', retryAt: new Date(secondary).toISOString() });
    expect(gh.calls).toEqual([]);
  });

  it('with no repo named, an asleep repo is left untouched and the rest is a 200', async () => {
    await build([FAKE_REPO, OTHER], { intervals: { [FAKE_REPO]: '5m', [OTHER]: '5m' } });
    Object.assign(stateOf(FAKE_REPO), { sleepUntil: Date.now() + 600_000 });
    await sweep().expect(200);
    expect(syncs(FAKE_REPO)).toBe(0);
    expect(syncs(OTHER)).toBe(1);
  });

  it('a 401 is a 200 and leaves the cache as it was, with access saying why', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    const polledBefore = (await request(app.getHttpServer()).get('/api/trackers')).body.projects[0].polledAt;
    gh.failNext = { fragment: `/repos/${FAKE_REPO}/issues`, status: 401, message: 'Bad credentials' };
    const res = await sweep().expect(200);
    expect(res.body.projects[0]).toMatchObject({ access: 'forbidden', polledAt: polledBefore });
  });

  it('a press naming no repo re-reads the PR cache once per swept repo, and only past its TTL', async () => {
    await build([FAKE_REPO, OTHER], { intervals: { [FAKE_REPO]: '5m', [OTHER]: '5m' } });
    // The cache is cold: the press fills it, one read per repo, joined by two presses.
    await Promise.all([sweep().expect(200), sweep().expect(200)]);
    expect(prReads(FAKE_REPO)).toBe(1);
    expect(prReads(OTHER)).toBe(1);
    // Past the floor but inside the TTL: the repos are swept again, the cache is not.
    skew += SWEEP_FLOOR_MS + 1_000;
    await sweep().expect(200);
    expect(syncs(FAKE_REPO)).toBe(2);
    expect(prReads(FAKE_REPO)).toBe(1);
    expect(prReads(OTHER)).toBe(1);
    // Past the TTL: one more read each.
    skew += PR_TTL_MS;
    await sweep().expect(200);
    expect(prReads(FAKE_REPO)).toBe(2);
    expect(prReads(OTHER)).toBe(2);
  });

  // #505: the PRs page polls every 60 s, so a sweep right after a merge almost always meets a fresh entry — a named press reads its repo regardless.
  it('a press naming a repo whose PR entry is inside its TTL re-reads that repo once, and no other', async () => {
    await build([FAKE_REPO, OTHER], { intervals: { [FAKE_REPO]: '5m', [OTHER]: '5m' } });
    await request(app.getHttpServer()).get('/api/prs').expect(200);
    expect(prReads(FAKE_REPO)).toBe(1);
    expect(prReads(OTHER)).toBe(1);
    skew += 1_000;
    await sweep({ repo: FAKE_REPO }).expect(200);
    expect(prReads(FAKE_REPO)).toBe(2);
    expect(prReads(OTHER)).toBe(1);
    // The forced read answered the due time: a GET straight after is served from the cache.
    await request(app.getHttpServer()).get('/api/prs').expect(200);
    expect(prReads(FAKE_REPO)).toBe(2);
  });

  it('a named press while that repo’s PR read is in flight joins it, with no second PR call', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    intervalsFromMemory({ [FAKE_REPO]: '5m' });
    const release = gh.holdAnswers('PullRequests');
    const listing = request(app.getHttpServer()).get('/api/prs').then((r) => r);
    await waitFor(() => prReads(FAKE_REPO) === 1);
    const pressing = sweep({ repo: FAKE_REPO }).then((r) => r);
    await waitFor(() => syncs(FAKE_REPO) === 1);
    release();
    expect((await pressing).status).toBe(200);
    expect((await listing).status).toBe(200);
    expect(prReads(FAKE_REPO)).toBe(1);
  });

  it('a named press for a repo asleep in the graphql pool makes no PR read and still answers the trackers payload', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    await request(app.getHttpServer()).get('/api/prs').expect(200);
    const entry = (app.get(PullRequestsService) as unknown as { entries: Map<string, { sleeps: Record<string, unknown> }> }).entries.get(FAKE_REPO)!;
    entry.sleeps.graphql = { until: Date.now() + 600_000, detail: 'rate limited until later' };
    const res = await sweep({ repo: FAKE_REPO }).expect(200);
    expect(prReads(FAKE_REPO)).toBe(1);
    expect(res.body.projects).toHaveLength(1);
  });

  it('two concurrent named presses for one repo make one sweep call and one PR read', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    await request(app.getHttpServer()).get('/api/prs').expect(200);
    skew += 1_000;
    // The first press's PR read is held, so the second press reaches the cache while it is out — the overlap a real GitHub round trip gives.
    const release = gh.holdAnswers('PullRequests');
    const presses = Promise.all([sweep({ repo: FAKE_REPO }).then((r) => r), sweep({ repo: FAKE_REPO }).then((r) => r)]);
    await waitFor(() => prReads(FAKE_REPO) === 2);
    await new Promise((r) => setTimeout(r, 50));
    release();
    expect((await presses).map((r) => r.status)).toEqual([200, 200]);
    expect(syncs(FAKE_REPO)).toBe(1);
    expect(prReads(FAKE_REPO)).toBe(2);
  });

  it('a read that started at or after a press answers it: a second refresh for the same press makes no PR read', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    await request(app.getHttpServer()).get('/api/prs').expect(200);
    skew += 1_000;
    const prs = app.get(PullRequestsService);
    const pressedAt = Date.now();
    await prs.refreshNow([FAKE_REPO], Date.now(), { pressedAt });
    expect(prReads(FAKE_REPO)).toBe(2);
    // The same press arriving again — the second of two presses whose sweeps were joined, landing after the first one's read did.
    skew += 10;
    await prs.refreshNow([FAKE_REPO], Date.now(), { pressedAt });
    expect(prReads(FAKE_REPO)).toBe(2);
    // A later press is not answered by that read.
    await prs.refreshNow([FAKE_REPO], Date.now(), { pressedAt: Date.now() });
    expect(prReads(FAKE_REPO)).toBe(3);
  });

  it('is refused by the guard from another origin and with no content type', async () => {
    await build([FAKE_REPO]);
    await sweep().set('origin', 'http://evil.test').expect(403);
    await request(app.getHttpServer()).post('/api/github/sweep').send('{}').expect(403);
    expect(gh.calls).toEqual([]);
  });
});

/**
 * A stalled GitHub holds one press for `GITHUB_SWEEP_WAIT_MS` and no longer (#643) — the Jira (#586) and GitLab sweep routes' bound, which this one lacked:
 * a sweep walks every connected repo, each request under the client's own deadline, so an unbounded wait held the request for repos × deadline. `sweep` is
 * replaced by one that never settles, so the only way `sweepNow` can answer is the bound. `Date` stays real (the suite's `skew` drives it); only the
 * bound's `setTimeout` is faked.
 */
describe('sweepNow under a GitHub that never answers', () => {
  const stall = () => jest.spyOn(poller as unknown as { sweep(): Promise<void> }, 'sweep').mockImplementation(() => new Promise<void>(() => undefined));
  const fake = () => jest.useFakeTimers({ doNotFake: ['Date', 'nextTick', 'setImmediate', 'queueMicrotask'] });

  /**
   * Turn the event loop until `cond` holds, for a press started without awaiting it. Bounded by real time, not by a count of turns: the route now crosses
   * Mongo (the sync-interval read) before it reaches the PR refresh, and on a loaded CI runner that round trip outlasted 400 `setImmediate` turns. The fast
   * turns come first, so an idle machine settles as quickly as before; after them each turn is a 5 ms sleep on the real `setTimeout`, captured at module
   * load because this block fakes the global one and also fakes `performance`.
   */
  async function settleUntil(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 2_400 && !cond(); i += 1) {
      await new Promise((r) => (i < 400 ? setImmediate(r) : realSetTimeout(r, 5)));
    }
  }

  async function answerAt(p: Promise<unknown>): Promise<unknown> {
    let answer: unknown = null;
    void p.then((r) => (answer = r));
    await jest.advanceTimersByTimeAsync(GITHUB_SWEEP_WAIT_MS - 1);
    expect(answer).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    return answer;
  }

  it('a fresh sweep answers done at the bound, and not before', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    intervalsFromMemory({ [FAKE_REPO]: '5m' });
    const sweepSpy = stall();
    fake();
    try {
      expect(await answerAt(poller.sweepNow())).toEqual({ kind: 'done' });
      expect(sweepSpy).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a press joining an in-flight sweep answers done at the bound', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    intervalsFromMemory({ [FAKE_REPO]: '5m' });
    const sweepSpy = stall();
    fake();
    try {
      void poller.tick();
      expect(await answerAt(poller.sweepNow())).toEqual({ kind: 'done' });
      expect(sweepSpy).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // #712 cause 2: the route bounded the sweep but then awaited the PR refresh with no bound, so a stalled GitHub held the press past the 20 s it promises.
  // The sweep and the refresh now share one budget from the press.
  it('POST /api/github/sweep answers 200 once GITHUB_SWEEP_WAIT_MS has elapsed since the press, with the PR refresh never settling', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    // One frozen instant, so the budget left after the sweep is exactly the whole bound and only the faked timer can move the answer.
    const frozen = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => frozen);
    let unstick!: () => void;
    const stuck = new Promise<void>((r) => (unstick = r));
    const refresh = jest.spyOn(app.get(PullRequestsService), 'refreshNow').mockImplementation(() => stuck);
    fake();
    try {
      let status: number | null = null;
      const pressing = sweep().then((r) => (status = r.status));
      await settleUntil(() => refresh.mock.calls.length > 0);
      expect(refresh).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(GITHUB_SWEEP_WAIT_MS - 1);
      for (let i = 0; i < 50; i += 1) await new Promise((r) => setImmediate(r));
      expect(status).toBeNull();
      await jest.advanceTimersByTimeAsync(1);
      await settleUntil(() => status !== null);
      expect(status).toBe(200);
      await pressing;
    } finally {
      // Released either way, so a red run cannot leave the request open and hang `app.close()`.
      unstick();
      jest.useRealTimers();
    }
  });

  it('two presses in one tick still join one sweep', async () => {
    await build([FAKE_REPO], { intervals: { [FAKE_REPO]: '5m' } });
    intervalsFromMemory({ [FAKE_REPO]: '5m' });
    const sweepSpy = stall();
    fake();
    try {
      const both = Promise.all([poller.sweepNow(), poller.sweepNow()]);
      expect(await answerAt(both)).toEqual([{ kind: 'done' }, { kind: 'done' }]);
      expect(sweepSpy).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
