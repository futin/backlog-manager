import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { SWEEP_FLOOR_MS, TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { TrackerController } from '../../server/src/tracker/tracker.controller';
import { TrackerSyncRepository } from '../../server/src/tracker/tracker-sync.repository';
import { listenLoopback } from '../helpers/app';
import { FAKE_REPO, FakeGithub } from '../helpers/github';
import { readyStore } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';

/**
 * #934 — how many times one request reads the `trackerSync` collection. Each read is a whole-collection round trip, so the count must not grow with the number
 * of GitHub projects registered. Counted on `TrackerSyncRepository.readAll` itself, over the real app and the real store.
 */

const SECOND = 'futin/y';
const THIRD = 'futin/z';
const REPOS = [FAKE_REPO, SECOND, THIRD];
const env = { ...process.env };
const realNow = Date.now.bind(Date);
const dirs: string[] = [];
let skew = 0;
let app: INestApplication;
let poller: TrackerPollerService;
let readAll: jest.SpyInstance;

/** One project per repo, a `null` repo being a files project; the boot sweep is settled and its reads forgotten before the case starts. */
async function build(repos: (string | null)[], intervals: Record<string, string> = {}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'bm-read-counts-'));
  dirs.push(root);
  process.env[GITHUB_TOKEN_ENV] = 'tok';
  process.env.BM_WATCHDOG = 'off';
  process.env.BM_ORCH_HOME = join(root, 'orchestrator');
  const gh = new FakeGithub();
  gh.addRepo(SECOND);
  gh.addRepo(THIRD);
  const projects = repos.map((repo, i) => {
    const path = makeProject(`read-counts-${i}`, [], repo === null ? undefined : JSON.stringify({ kind: 'github', repo }));
    dirs.push(path);
    return { name: `p${i}`, path };
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(makeRegistry(projects))
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'tracker-sync', intervals);
  poller = app.get(TrackerPollerService);
  if (repos.some((repo) => repo !== null)) await poller.tick();
  // Past the sweep floor, so a press sweeps instead of answering from the boot sweep.
  skew += SWEEP_FLOOR_MS + 1_000;
  readAll = jest.spyOn(app.get(TrackerSyncRepository), 'readAll');
}

const get = (path: string) => request(app.getHttpServer()).get(path).expect(200);
const post = (path: string, body: unknown) =>
  request(app.getHttpServer()).post(path).set('content-type', 'application/json').send(JSON.stringify(body)).expect(200);

/** `readAll` calls made while `act` ran. */
async function readsDuring(act: () => Promise<unknown>): Promise<number> {
  readAll.mockClear();
  await act();
  return readAll.mock.calls.length;
}

/** `repo` → `interval`, off `/api/projects`' array or `/api/trackers`' `projects`. */
const intervalsOf = (rows: { repo: string | null; interval: string | null }[]) => Object.fromEntries(rows.map((r) => [r.repo, r.interval]));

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

describe('one interval read per request (#934)', () => {
  it.each(['/api/items', '/api/projects', '/api/trackers'])('GET %s reads the intervals once for three GitHub projects', async (path) => {
    await build(REPOS);
    expect(await readsDuring(() => get(path))).toBe(1);
  });

  it('POST /api/github/sweep reads them once for its rows, plus what the sweep itself reads', async () => {
    await build(REPOS);
    // The route answers with `this.trackers()`, so the rows' share is what is read while that runs: the reads before it are the sweep's own.
    const controller = app.get(TrackerController);
    const real = controller.trackers.bind(controller);
    let before = -1;
    let rows = -1;
    jest.spyOn(controller, 'trackers').mockImplementation(async () => {
      before = readAll.mock.calls.length;
      const payload = await real();
      rows = readAll.mock.calls.length - before;
      return payload;
    });
    const total = await readsDuring(() => post('/api/github/sweep', {}));
    expect(before).toBeGreaterThan(0);
    expect(rows).toBe(1);
    expect(total).toBe(before + 1);
  });

  it('GET /api/items on a files-only board reads nothing and leaves the poller unarmed', async () => {
    await build([null]);
    expect(await readsDuring(() => get('/api/items'))).toBe(0);
    expect((poller as unknown as { chain: { armed: boolean; running: unknown } }).chain).toMatchObject({ armed: false, running: null });
  });
});

describe('what the rows say is unchanged (#934)', () => {
  it('GET /api/projects shows each repo its own interval, an unset one as 15s', async () => {
    await build(REPOS, { [FAKE_REPO]: '1m', [SECOND]: 'off' });
    expect(intervalsOf((await get('/api/projects')).body)).toEqual({ [FAKE_REPO]: '1m', [SECOND]: 'off', [THIRD]: '15s' });
  });

  it('with the store down every row reads 15s and all three routes answer 200', async () => {
    await build(REPOS, { [FAKE_REPO]: '1m', [SECOND]: 'off' });
    readAll.mockRejectedValue(new DatabaseUnavailableError());
    const all15s = Object.fromEntries(REPOS.map((repo) => [repo, '15s']));
    await get('/api/items');
    expect(intervalsOf((await get('/api/projects')).body)).toEqual(all15s);
    expect(intervalsOf((await get('/api/trackers')).body.projects)).toEqual(all15s);
  });

  it('an interval saved by POST /api/trackers/sync shows on the next read', async () => {
    await build(REPOS);
    expect(intervalsOf((await get('/api/trackers')).body.projects)[SECOND]).toBe('15s');
    await post('/api/trackers/sync', { repo: SECOND, interval: '5m' });
    expect(intervalsOf((await get('/api/trackers')).body.projects)[SECOND]).toBe('5m');
    expect(intervalsOf((await get('/api/projects')).body)[SECOND]).toBe('5m');
  });
});
