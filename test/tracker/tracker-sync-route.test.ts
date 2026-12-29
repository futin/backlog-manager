import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { HttpException, INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { StartingRunsService } from '../../server/src/orchestrator/starting-runs.service';
import { TrackerSyncController } from '../../server/src/orchestrator/tracker-sync.controller';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { TrackerSyncRepository } from '../../server/src/tracker/tracker-sync.repository';
import { listenLoopback } from '../helpers/app';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { waitUntil } from '../helpers/wait-until';
import { makeProject, makeRegistry, writeRunFile } from '../helpers/store';
import rawFixture from '../fixtures/orchestrator-run.json';
import type { OrchestratorRun, SyncInterval, TrackersPayload } from '../../shared/types';

/**
 * `POST /api/trackers/sync` (#17, spec §6 with the plan's amendments 1 and 3) — every row of the status table, the guard, and two projects on one repo.
 *
 * No token for the whole suite, deliberately: the route calls nothing outbound, `connectedRepos()` resolves markers without one, and a poller that never
 * arms is a poller that can never reach api.github.com from a test.
 */

const fixture = rawFixture as OrchestratorRun;

let app: INestApplication;
let tmpRoot: string;
let orchHome: string;
let trackerPath: string;
let twinPath: string;
let filesPath: string;
const env = { ...process.env };

function writeRun(project: string, status: OrchestratorRun['status']): void {
  writeRunFile(orchHome, project, { ...fixture, project, status, runId: 'run-20260928-120000' });
}

async function build(projects: { name: string; path: string }[]): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(makeRegistry(projects))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'tracker-sync');
}

const post = (body: unknown) =>
  request(app.getHttpServer()).post('/api/trackers/sync').set('content-type', 'application/json').send(JSON.stringify(body));

/** What the `trackerSync` collection holds, as the file used to read: `{ repo: interval }`. */
const stored = async (): Promise<unknown> => Object.fromEntries(await app.get(TrackerSyncRepository).readAll());

beforeEach(async () => {
  delete process.env[GITHUB_TOKEN_ENV];
  tmpRoot = mkdtempSync(join(tmpdir(), 'bm-sync-route-'));
  orchHome = join(tmpRoot, 'orchestrator');
  process.env.BM_ORCH_HOME = orchHome;
  process.env.BM_WATCHDOG = 'off';
  trackerPath = makeProject('alpha', [], JSON.stringify({ kind: 'github', repo: 'a/one' }));
  twinPath = makeProject('alpha-twin', [], JSON.stringify({ kind: 'github', repo: 'a/one' }));
  filesPath = makeProject('beta', []);
  await build([
    { name: 'alpha', path: trackerPath },
    { name: 'beta', path: filesPath }
  ]);
});

afterEach(async () => {
  await app.close();
  process.env = { ...env };
  for (const dir of [tmpRoot, trackerPath, twinPath, filesPath]) rmSync(dir, { recursive: true, force: true });
});

describe('POST /api/trackers/sync', () => {
  it('writes the interval and answers the repo row, which GET /api/trackers then shows', async () => {
    const res = await post({ repo: 'a/one', interval: '5m' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ repo: 'a/one', interval: '5m', polledAt: null });
    expect(await stored()).toEqual({ 'a/one': '5m' });
    const trackers = (await request(app.getHttpServer()).get('/api/trackers')).body as TrackersPayload;
    expect(trackers.projects.find((p) => p.name === 'alpha')?.interval).toBe('5m');
    expect(trackers.projects.find((p) => p.name === 'beta')?.interval).toBeNull();
  });

  it.each([
    ['a non-string repo', { repo: 42, interval: '5m' }],
    ['a repo that is not owner/name', { repo: 'not a repo', interval: '5m' }],
    ['an unknown interval', { repo: 'a/one', interval: '2m' }],
    ['a missing interval', { repo: 'a/one' }],
    ['a body that is not an object', ['a/one', 'off']]
  ])('refuses %s with 400 and writes nothing', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(await stored()).toEqual({});
  });

  it('answers 404 for a repo no registered project is connected to, and stores nothing', async () => {
    const res = await post({ repo: 'x/unknown', interval: 'off' });
    expect(res.status).toBe(404);
    expect(await stored()).toEqual({});
  });

  it('refuses off while a run is running on the repo, and allows any other interval', async () => {
    writeRun(trackerPath, 'running');
    const off = await post({ repo: 'a/one', interval: 'off' });
    expect(off.status).toBe(409);
    expect(off.body.error).toContain('alpha');
    expect(off.body.error).toContain('run-20260928-120000');
    expect(await stored()).toEqual({});
    expect((await post({ repo: 'a/one', interval: '1m' })).status).toBe(200);
  });

  it('refuses off under a paused run too (amendment 1), and allows it once the run is done', async () => {
    writeRun(trackerPath, 'paused');
    expect((await post({ repo: 'a/one', interval: 'off' })).status).toBe(409);
    writeRun(trackerPath, 'done');
    expect((await post({ repo: 'a/one', interval: 'off' })).status).toBe(200);
    expect(await stored()).toEqual({ 'a/one': 'off' });
  });

  it('refuses off while a starting entry exists for a project on the repo', async () => {
    app.get(StartingRunsService).mark(trackerPath);
    const res = await post({ repo: 'a/one', interval: 'off' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('alpha');
  });

  /* #877 — the starting entry is written only once the spawn has answered, and an orchestrate waits seconds for that. Both halves of the race, end to end:
     `off` against a spawn already on its way, and an orchestrate against an `off` that landed while it was still looking. */
  describe('against an orchestrate still on its way', () => {
    const realFetch = global.fetch;
    let spawns: number;
    let answerSpawn: (r: Response) => void;
    const json = (body: unknown): Response => ({ ok: true, status: 200, json: () => Promise.resolve(body) }) as Response;
    const orchestrate = () => request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: trackerPath });

    beforeEach(async () => {
      Object.assign(process.env, { BM_AGENTS: 'on', BM_AGENTS_URL: 'http://dash.test:4173', BM_AGENTS_TOKEN: 's3cret' });
      await readyStore(app, 'dashboards');
      spawns = 0;
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/spawn')) {
          spawns += 1;
          return new Promise<Response>((resolve) => (answerSpawn = resolve));
        }
        if (url.endsWith('/api/configs')) {
          return json({ projects: [{ dirName: '-abs-alpha', name: 'alpha', path: trackerPath, lastActiveMs: 1 }] });
        }
        return json({ ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits' });
      }) as jest.Mock;
    });

    afterEach(() => {
      global.fetch = realFetch;
    });

    it('refuses off while an orchestrate awaits its spawn, and stores nothing', async () => {
      const launch = orchestrate().then((r) => r);
      await waitUntil(() => spawns === 1);

      const off = await post({ repo: 'a/one', interval: 'off' });
      expect(off.status).toBe(409);
      expect(off.body).toEqual({ error: 'sync cannot be turned off while a run is starting in alpha' });
      expect(await stored()).toEqual({});

      answerSpawn(json({ sessionId: 'sess-1' }));
      expect((await launch).status).toBe(201);
    });

    it('allows off again once the orchestrate it waited on was refused by the dashboard', async () => {
      const launch = orchestrate().then((r) => r);
      await waitUntil(() => spawns === 1);
      answerSpawn({ ok: false, status: 429, json: () => Promise.resolve({ error: 'too many launches in flight' }) } as Response);
      expect((await launch).status).toBe(429);

      expect((await post({ repo: 'a/one', interval: 'off' })).status).toBe(200);
    });

    it('an orchestrate whose repo went off after its first check and before it reserved spawns nothing', async () => {
      const poller = app.get(TrackerPollerService);
      const real = poller.syncOffBlock.bind(poller);
      // The first check answers from before the write, and the `off` lands right behind it: the gap the second read is there for.
      jest.spyOn(poller, 'syncOffBlock').mockImplementationOnce(async (project) => {
        const before = await real(project);
        await app.get(TrackerSyncRepository).write('a/one', 'off');
        return before;
      });

      const res = await orchestrate();

      expect(res.status).toBe(409);
      expect(res.body.error).toContain('sync is off for a/one');
      expect(spawns).toBe(0);
      expect(app.get(StartingRunsService).isReserved(trackerPath)).toBe(false);
    });
  });

  it('reverts an off and answers 409 when a run starts on the repo while the write was in flight', async () => {
    await app.get(TrackerSyncRepository).write('a/one', '5m');
    const repo = app.get(TrackerSyncRepository);
    const realWrite = repo.write.bind(repo);
    // The write is async now, so an orchestrate POST can slip its starting entry in between the handler's check and the write committing.
    const spy = jest.spyOn(repo, 'write').mockImplementationOnce(async (r, i) => {
      app.get(StartingRunsService).mark(trackerPath);
      await realWrite(r, i);
    });
    const res = await post({ repo: 'a/one', interval: 'off' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('starting');
    // The old interval is back, so there is no other one to name.
    expect(res.body).not.toHaveProperty('interval');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await stored()).toEqual({ 'a/one': '5m' });
  });

  it('still answers the 409 when the revert itself fails, and says the off stuck', async () => {
    await app.get(TrackerSyncRepository).write('a/one', '5m');
    const repo = app.get(TrackerSyncRepository);
    const realWrite = repo.write.bind(repo);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest
      .spyOn(repo, 'write')
      .mockImplementationOnce(async (r, i) => {
        app.get(StartingRunsService).mark(trackerPath);
        await realWrite(r, i);
      })
      .mockImplementationOnce(async () => {
        throw new DatabaseUnavailableError();
      });
    const res = await post({ repo: 'a/one', interval: 'off' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('starting');
    expect(res.body.error).toContain('sync stayed off');
    expect(res.body.interval).toBe('off');
    expect(await stored()).toEqual({ 'a/one': 'off' });
    expect(warnSpy.mock.calls.some(([m]) => String(m).includes('could not restore sync 5m'))).toBe(true);
    warnSpy.mockRestore();
  });

  /*
    Two tabs. The controller is called directly, so the second POST has certainly arrived before the first is let go. The `readAll` after it is a round trip
    asked later than any read the second one makes, which gives a handler that does not wait its turn the time to go wrong.
  */
  describe('two POSTs for one repo take turns', () => {
    const outcome = (interval: SyncInterval) =>
      app
        .get(TrackerSyncController)
        .sync({ repo: 'a/one', interval })
        .then(
          () => ({ status: 200, body: null as unknown }),
          (e: HttpException) => ({ status: e.getStatus(), body: e.getResponse() as unknown })
        );
    const latch = () => {
      let open!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      return { open, opened };
    };

    it('a second off does not take the first one’s off for the interval to put back', async () => {
      const repo = app.get(TrackerSyncRepository);
      await repo.write('a/one', '5m');
      const realWrite = repo.write.bind(repo);
      const [wrote, release, restored] = [latch(), latch(), latch()];
      let offs = 0;
      jest.spyOn(repo, 'write').mockImplementation(async (r, i) => {
        const first = i === 'off' && ++offs === 1;
        // Only a handler that did not wait gets here before the first one's revert; its `off` lands after that revert.
        if (i === 'off' && !first) await restored.opened;
        await realWrite(r, i);
        if (i === '5m') restored.open();
        if (first) {
          wrote.open();
          await release.opened;
        }
      });

      const one = outcome('off');
      await wrote.opened;
      const two = outcome('off');
      await repo.readAll();
      app.get(StartingRunsService).mark(trackerPath);
      release.open();

      for (const answer of [await one, await two]) {
        expect(answer).toMatchObject({ status: 409, body: { error: expect.stringContaining('starting') } });
        expect(answer.body).not.toHaveProperty('interval');
      }
      expect(await stored()).toEqual({ 'a/one': '5m' });
    });

    it('an interval picked while an off is being put back is not overwritten by it', async () => {
      const repo = app.get(TrackerSyncRepository);
      await repo.write('a/one', '5m');
      const realWrite = repo.write.bind(repo);
      const [restoring, release] = [latch(), latch()];
      jest.spyOn(repo, 'write').mockImplementation(async (r, i) => {
        if (i === 'off') app.get(StartingRunsService).mark(trackerPath);
        if (i === '5m') {
          restoring.open();
          await release.opened;
        }
        await realWrite(r, i);
      });

      const off = outcome('off');
      await restoring.opened;
      const picked = outcome('1m');
      await repo.readAll();
      release.open();

      expect((await off).status).toBe(409);
      expect((await picked).status).toBe(200);
      expect(await stored()).toEqual({ 'a/one': '1m' });
    });
  });

  it('answers 503 database unavailable while Mongo is down, never 409, and writes nothing', async () => {
    const res = await withMongoDown(app, () => post({ repo: 'a/one', interval: '1m' }));
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'database unavailable' });
    expect(await stored()).toEqual({});
  });

  it('keeps the default interval as a stored row, like any other value (R5b-2)', async () => {
    expect((await post({ repo: 'a/one', interval: '15s' })).status).toBe(200);
    expect(await stored()).toEqual({ 'a/one': '15s' });
  });

  it('round-trips a repo whose name carries a dot, the key the file format could hold and a Mongo path could not', async () => {
    const res = await post({ repo: 'acme/web.app', interval: '5m' });
    // Not a registered project, so the route says so — the dot is proved against the repository below, where no registry stands in the way.
    expect(res.status).toBe(404);
    await app.get(TrackerSyncRepository).write('acme/web.app', '5m');
    expect(await stored()).toEqual({ 'acme/web.app': '5m' });
  });

  it('ignores a run on a project connected to a different repo', async () => {
    writeRun(filesPath, 'running');
    expect((await post({ repo: 'a/one', interval: 'off' })).status).toBe(200);
  });

  it('is guarded like the agents POSTs: wrong content type and foreign origin are refused', async () => {
    const wrongType = await request(app.getHttpServer()).post('/api/trackers/sync').set('content-type', 'text/plain').send('{"repo":"a/one","interval":"off"}');
    expect(wrongType.status).toBe(403);
    const foreign = await post({ repo: 'a/one', interval: 'off' }).set('origin', 'http://evil.test');
    expect(foreign.status).toBe(403);
    expect(await stored()).toEqual({});
  });

  it('calls arm() after the write, so turning a repo back on restarts the poller', async () => {
    const arm = jest.spyOn(app.get(TrackerPollerService), 'arm');
    await post({ repo: 'a/one', interval: 'off' });
    arm.mockClear();
    expect((await post({ repo: 'a/one', interval: '15s' })).status).toBe(200);
    expect(arm).toHaveBeenCalledTimes(1);
  });
});

describe('two registered projects on one repo (Review Focus 3)', () => {
  beforeEach(async () => {
    await app.close();
    await build([
      { name: 'alpha', path: trackerPath },
      { name: 'alpha-twin', path: twinPath }
    ]);
  });

  it('share one key: one POST changes both rows', async () => {
    expect((await post({ repo: 'a/one', interval: '1m' })).status).toBe(200);
    const trackers = (await request(app.getHttpServer()).get('/api/trackers')).body as TrackersPayload;
    expect(trackers.projects.map((p) => [p.name, p.interval])).toEqual([
      ['alpha', '1m'],
      ['alpha-twin', '1m']
    ]);
    expect(await stored()).toEqual({ 'a/one': '1m' });
  });

  it('refuses off when the run is on the OTHER checkout of the repo', async () => {
    writeRun(twinPath, 'running');
    const res = await post({ repo: 'a/one', interval: 'off' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('alpha-twin');
  });
});
