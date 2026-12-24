import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { WatchdogService } from '../../server/src/agents/watchdog.service';
import { MigrationService } from '../../server/src/database/migration.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { waitUntil } from '../helpers/wait-until';
import { makeProject, makeRegistry, writeRunFile } from '../helpers/store';
import rawFixture from '../fixtures/orchestrator-run.json';
import type { OrchestratorRun } from '../../shared/types';

/**
 * Which read arms the sweeper for a run started from a terminal (#851): `GET /api/orchestrator/runs`, through `observe()`, and never `GET /api/agents/watchdog`,
 * which only reports. The Watchdog page's poll therefore asks for the runs too (test/watchdog/watchdog-runs-refresh.test.tsx) rather than the status route
 * growing a second side effect — a status that armed would still leave that page's list empty.
 *
 * The sweeper is really on here, so `BM_WATCHDOG` is deleted LAST, once `BM_ORCH_HOME` already points at this case's own temp directory — the ordering
 * `test/watchdog/watchdog-routes.test.ts` explains.
 */
describe('which read arms the sweeper for a run started from a terminal', () => {
  let app: INestApplication;
  let tmpRoot: string;
  let project: string;
  const env = { ...process.env };
  const realFetch = global.fetch;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-arms-sweeper-'));
    project = makeProject('alpha', []);
    process.env.BM_ORCH_HOME = join(tmpRoot, 'orchestrator');
    process.env.BM_WATCHDOG_FILE = join(tmpRoot, 'settings', 'watchdog.json');
    process.env.BM_AGENTS = 'on';
    process.env.BM_AGENTS_URL = 'http://dash.test:4173';
    process.env.BM_AGENTS_TOKEN = 's3cret';
    delete process.env.BM_WATCHDOG;
    // No dashboard behind it: the run below is fresh, so no sweep has anything to resume.
    global.fetch = jest.fn(() => Promise.reject(new Error('no dashboard in this suite'))) as jest.Mock;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([{ name: 'alpha', path: project }]))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await app.get<Connection>(getConnectionToken()).asPromise();
    await app.get(MigrationService).run();
    // The boot's own sweep, over an empty state directory: the machine is idle before the run starts.
    await app.get(WatchdogService).tick();
  });

  afterEach(async () => {
    await app.close();
    process.env = { ...env };
    global.fetch = realFetch;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('GET /api/agents/watchdog alone leaves it idle, and GET /api/orchestrator/runs arms it', async () => {
    const run = { ...(rawFixture as OrchestratorRun), project, status: 'running' as const, updatedAt: new Date().toISOString() };
    writeRunFile(process.env.BM_ORCH_HOME as string, project, run);

    for (let i = 0; i < 2; i += 1) {
      const idle = await request(app.getHttpServer()).get('/api/agents/watchdog').expect(200);
      expect(idle.body).toMatchObject({ phase: 'idle', watching: [] });
    }

    await request(app.getHttpServer()).get('/api/orchestrator/runs').expect(200);
    // The read kicks a sweep it does not await. Waited for, never driven with a `tick()` of this case's own: that would arm the sweeper by itself and pass with
    // the route's `observe()` gone.
    await waitUntil(() => app.get(WatchdogService).armed);

    const after = await request(app.getHttpServer()).get('/api/agents/watchdog').expect(200);
    expect(after.body).toMatchObject({ phase: 'armed', watching: [run.runId] });
  });
});
