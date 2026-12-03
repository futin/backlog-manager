import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { PR_TTL_MS, PullRequestsService } from '../../server/src/tracker/pulls.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { listenLoopback } from '../helpers/app';
import { FakeGithub } from '../helpers/github';
import { makeProject, makeRegistry } from '../helpers/store';
import type { PrRepoView, PullRequestsPayload } from '../../shared/types';

/**
 * `POST /api/prs/refresh` (PRs track redesign, task 2, spec §4.7): the forcing read behind the page's Refresh controls. Two registered repos — `futin/a`
 * and `futin/b`, `futin/b` sync-off — over an in-memory GitHub behind a real `GithubClient`. `Date.now` is shifted by `skew` so a case can step inside or
 * past the TTL without sleeping; the cache and the fake both read it.
 */

const A = 'futin/a';
const B = 'futin/b';
const env = { ...process.env };
const realNow = Date.now.bind(Date);
const dirs: string[] = [];
let skew = 0;
let app: INestApplication;
let gh: FakeGithub;

async function build(opts: { token?: boolean; repos?: string[] } = {}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'bm-prs-refresh-'));
  dirs.push(root);
  if (opts.token === false) delete process.env[GITHUB_TOKEN_ENV];
  else process.env[GITHUB_TOKEN_ENV] = 'tok';
  process.env.BM_WATCHDOG = 'off';
  process.env.BM_ORCH_HOME = join(root, 'orchestrator');
  mkdirSync(join(root, 'settings'));
  process.env.BM_TRACKER_SYNC_FILE = join(root, 'settings', 'tracker-sync.json');
  writeFileSync(process.env.BM_TRACKER_SYNC_FILE, JSON.stringify({ [B]: 'off' }));
  gh = new FakeGithub();
  gh.addPr(A, { number: 7 });
  gh.addPr(B, { number: 12 });
  const registry = makeRegistry(
    (opts.repos ?? [A, B]).map((repo, i) => ({ name: `p${i}`, path: makeProject(`prs-refresh-${i}`, [], JSON.stringify({ kind: 'github', repo })) }))
  );
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(registry)
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  // The poller arms itself at bootstrap; settle that first sweep, then forget its calls so every count below is the press's own.
  await app.get(TrackerPollerService).tick();
  gh.calls.length = 0;
}

const get = () => request(app.getHttpServer()).get('/api/prs');
const press = (body: unknown = {}) =>
  request(app.getHttpServer()).post('/api/prs/refresh').set('content-type', 'application/json').send(JSON.stringify(body));
const reads = (repo: string) => gh.graphqlCalls('PullRequests', repo).length;
const viewOf = (body: PullRequestsPayload, repo: string): PrRepoView => {
  const found = body.repos.find((r) => r.repo === repo);
  if (found === undefined) throw new Error(`no view for ${repo}`);
  return found;
};
async function waitFor(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ready(); i += 1) await new Promise((r) => setTimeout(r, 5));
  if (!ready()) throw new Error('timed out waiting');
}

beforeEach(() => {
  skew += 10 * PR_TTL_MS;
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await app?.close();
  process.env = { ...env };
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('POST /api/prs/refresh', () => {
  it('unnamed press reads every PR-list repo inside the TTL', async () => {
    await build();
    await get().expect(200);
    expect([reads(A), reads(B)]).toEqual([1, 1]);
    gh.pulls.get(A)![0].title = 'second read A';
    gh.pulls.get(B)![0].title = 'second read B';

    skew += 5_000;
    const res = await press().expect(200);

    expect([reads(A), reads(B)]).toEqual([2, 2]);
    expect(viewOf(res.body, A).prs[0].title).toBe('second read A');
    expect(viewOf(res.body, B).prs[0].title).toBe('second read B');
    expect(viewOf(res.body, B).syncOff).not.toBeNull();
  });

  it('named press forces only its repo', async () => {
    await build();
    await get().expect(200);

    skew += 5_000;
    const res = await press({ repo: A }).expect(200);

    expect([reads(A), reads(B)]).toEqual([2, 1]);
    expect(res.body.repos.map((r: PrRepoView) => r.repo)).toEqual([A, B]);
  });

  it('named press re-reads another repo past its TTL as GET would', async () => {
    await build();
    await get().expect(200);

    skew += PR_TTL_MS + 1_000;
    await press({ repo: A }).expect(200);

    expect([reads(A), reads(B)]).toEqual([2, 2]);
  });

  it('press joins a read in flight', async () => {
    await build({ repos: [A] });
    const release = gh.holdAnswers('PullRequests');
    const first = get().then((r) => r);
    await waitFor(() => reads(A) === 1);
    // Release only once the press has reached the service: `forceRefresh` checks `reading` synchronously on entry, so a call counted here has already
    // seen the read in flight. A fixed sleep instead is a false red on a loaded worker, where the loopback round trip can outlast it.
    const forced = jest.spyOn(app.get(PullRequestsService), 'forceRefresh');
    const pressed = press().then((r) => r);
    await waitFor(() => forced.mock.calls.length === 1);
    release();
    await Promise.all([first, pressed]);

    expect(reads(A)).toBe(1);
    skew += 1_000;
    await get().expect(200);
    expect(reads(A)).toBe(1);
  });

  it('asleep repo is not read', async () => {
    await build();
    // A sleep shorter than the TTL, so the last step below can land past the reset and still inside the failed read's TTL.
    const reset = Math.floor((realNow() + skew) / 1000) + 20;
    gh.failNext = {
      fragment: '/graphql',
      status: 403,
      message: 'rate limited',
      repo: A,
      graphqlError: { type: 'RATE_LIMITED', message: 'API rate limit exceeded' },
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }
    };
    await get().expect(200);
    expect(reads(A)).toBe(1);

    skew += 5_000;
    const unnamed = await press().expect(200);
    const named = await press({ repo: A }).expect(200);

    expect(reads(A)).toBe(1);
    expect(viewOf(unnamed.body, A).access).toBe('rate-limited');
    expect(viewOf(named.body, A).access).toBe('rate-limited');

    // The half of the sleep rule only `forceRefresh` owns: a press on an asleep repo leaves no due time behind. `build` skips an asleep repo either way,
    // so the presses alone read nothing whether or not the press set one; a due time left standing would fire on the first GET after the sleep ends,
    // inside the TTL, and read A again.
    skew += 20_000;
    await get().expect(200);
    expect(reads(A)).toBe(1);
  });

  it('no token answers token false', async () => {
    await build({ token: false });
    const res = await press().expect(200);
    expect(res.body.token).toBe(false);
    expect(gh.calls).toEqual([]);
  });

  it('malformed repo is 400', async () => {
    await build();
    await press({ repo: 'nope' }).expect(400);
    await press({ repo: 7 }).expect(400);
    expect(gh.calls).toEqual([]);
  });

  it('unknown repo is 404', async () => {
    await build();
    const res = await press({ repo: 'futin/zzz' }).expect(404);
    expect(res.body.error).toMatch(/futin\/zzz/);
    expect(gh.calls).toEqual([]);
  });

  it('unknown repo is 404 before the no-token answer', async () => {
    await build({ token: false });
    await press({ repo: 'futin/zzz' }).expect(404);
  });
});
