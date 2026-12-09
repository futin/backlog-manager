import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { Connection } from 'mongoose';

import { AppModule } from '../../server/src/app.module';
import { MigrationService } from '../../server/src/database/migration.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { TrackerSyncRepository } from '../../server/src/tracker/tracker-sync.repository';
import { listenLoopback } from '../helpers/app';
import { readyStore, seedStore, testMongoUrl } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';

/**
 * `TrackerSyncRepository` against the suite's Mongo: the dotted repo that a Mongo field path could not have held, the seeded import, the upsert, the
 * invalid-value placement and the refusal of a bad `tracker-sync.json` (#270). The routes' own behaviour — 409 off, 503 down — is `tracker-sync-route.test.ts`
 * and `tracker-sync-refusals.test.ts`.
 */

const dirs: string[] = [];
const env = { ...process.env };
let app: INestApplication;
let dbN = 0;

/** A database of its own when `fresh`: an import is recorded once per database, so a case that boots with a file on disk needs one that never imported. */
async function boot({ fresh = false }: { fresh?: boolean } = {}): Promise<void> {
  if (fresh) {
    const url = new URL(testMongoUrl());
    url.pathname = `${url.pathname}-s${dbN++}`;
    process.env.BM_MONGO_URL = url.toString();
  }
  const root = makeProject('alpha', [], JSON.stringify({ kind: 'github', repo: 'acme/web.app' }));
  dirs.push(root);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(makeRegistry([{ name: 'alpha', path: root }]))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await app.get<Connection>(getConnectionToken()).asPromise();
  await app.get(MigrationService).run();
}

beforeEach(() => {
  delete process.env[GITHUB_TOKEN_ENV];
  process.env.BM_WATCHDOG = 'off';
});

afterEach(async () => {
  await app?.close();
  process.env = { ...env };
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('the trackerSync collection', () => {
  it('round-trips a repo whose name carries a dot', async () => {
    await boot();
    await readyStore(app, 'tracker-sync');
    const repo = app.get(TrackerSyncRepository);
    await repo.write('acme/web.app', '5m');
    expect(Object.fromEntries(await repo.readAll())).toEqual({ 'acme/web.app': '5m' });
  });

  it('writes a repo once: a second write replaces its interval, and the default is stored like any other value', async () => {
    await boot();
    await readyStore(app, 'tracker-sync');
    const repo = app.get(TrackerSyncRepository);
    await repo.write('a/one', 'off');
    await repo.write('a/one', '15s');
    expect(Object.fromEntries(await repo.readAll())).toEqual({ 'a/one': '15s' });
  });

  it('imports a seeded file, and leaves a bad value out of the map (it reads as 15s)', async () => {
    await boot();
    await readyStore(app, 'tracker-sync');
    await seedStore(app, 'tracker-sync', { 'acme/web.app': 'off', 'a/two': '2m', 'a/three': '1m' });
    expect(Object.fromEntries(await app.get(TrackerSyncRepository).readAll())).toEqual({ 'acme/web.app': 'off', 'a/three': '1m' });
  });

  it('a bad tracker-sync.json is refused at import: every read and write answers the refusal copy (503) and nothing was written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bm-sync-store-'));
    dirs.push(dir);
    const file = join(dir, 'settings', 'tracker-sync.json');
    process.env.BM_TRACKER_SYNC_FILE = file;
    mkdirSync(dirname(file), { recursive: true });
    const broken = '{"a/one":"5m",}';
    writeFileSync(file, broken);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await boot({ fresh: true });

    const res = await request(app.getHttpServer()).post('/api/trackers/sync').set('content-type', 'application/json').send(JSON.stringify({ repo: 'acme/web.app', interval: '1m' }));
    expect(res.status).toBe(503);
    expect(res.body.error).toBe(`${file} cannot be imported: does not parse as JSON — fix the file and restart; nothing was written`);
    await expect(app.get(TrackerSyncRepository).readAll()).rejects.toThrow('cannot be imported');
    // Nothing was written: the file is byte-identical and no `.migrated-*` sibling was made (#270 pinned this on the file era's reader and writer).
    expect(readFileSync(file, 'utf8')).toBe(broken);
    expect(readdirSync(dirname(file))).toEqual(['tracker-sync.json']);
  });
});
