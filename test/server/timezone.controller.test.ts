import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { MigrationService } from '../../server/src/database/migration.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { resetStore, seedStore, testMongoUrl, withMongoDown } from '../helpers/mongo';
import { makeRegistry } from '../helpers/store';

/**
 * `GET` and `POST /api/settings/timezone` (#241) over the real `AppModule` and the test Mongo: the canonical id round-trips, a malformed body is a 400 that
 * writes nothing, the POST is guarded like every other one, a bad `timezone.json` at boot starts the store empty, and Mongo down is a 503.
 */
const savedFile = process.env.BM_TIMEZONE_FILE;
const savedUrl = process.env.BM_MONGO_URL;
const dirs: string[] = [];
const apps: INestApplication[] = [];

async function boot(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(makeRegistry([])).compile();
  const app = moduleRef.createNestApplication();
  apps.push(app);
  await app.init();
  await listenLoopback(app);
  // Booted against a Mongo that may still be connecting (`lazyConnection`): the store is usable once its import has settled.
  await app.get(MigrationService).whenReady('timezone');
  return app;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('/api/settings/timezone', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await boot();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => resetStore(app, 'timezone'));

  const get = () => request(app.getHttpServer()).get('/api/settings/timezone');
  const post = (body: unknown) =>
    request(app.getHttpServer()).post('/api/settings/timezone').set('content-type', 'application/json').send(JSON.stringify(body));

  it('answers null with nothing stored', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ timeZone: null });
  });

  it('reads a seeded zone back, canonical', async () => {
    await seedStore(app, 'timezone', { timeZone: 'europe/belgrade' });
    expect((await get()).body).toEqual({ timeZone: 'Europe/Belgrade' });
  });

  it.each([[{ timeZone: 'Mars/Olympus' }], [{}], [{ timeZone: 5 }]])('a seeded %j reads null', async (raw) => {
    await seedStore(app, 'timezone', raw);
    expect((await get()).body).toEqual({ timeZone: null });
  });

  it('stores a zone, and the next GET agrees', async () => {
    const res = await post({ timeZone: 'Europe/Belgrade' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ timeZone: 'Europe/Belgrade' });
    expect((await get()).body).toEqual({ timeZone: 'Europe/Belgrade' });
  });

  it('answers the canonical id', async () => {
    const res = await post({ timeZone: 'etc/utc' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ timeZone: 'UTC' });
  });

  it('clears to null', async () => {
    await post({ timeZone: 'Europe/Belgrade' });
    const res = await post({ timeZone: null });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ timeZone: null });
    expect((await get()).body).toEqual({ timeZone: null });
  });

  it.each([[{ timeZone: 'Mars/Olympus' }], [{ timeZone: 42 }], [{}], [[]]])('refuses %j with a 400 and leaves the stored zone alone', async (body) => {
    await post({ timeZone: 'Europe/Belgrade' });
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'timeZone must be an IANA time zone id or null' });
    expect((await get()).body).toEqual({ timeZone: 'Europe/Belgrade' });
  });

  it('refuses a non-JSON content type', async () => {
    const res = await request(app.getHttpServer()).post('/api/settings/timezone').set('content-type', 'text/plain').send('{"timeZone":"UTC"}');
    expect(res.status).toBe(403);
  });

  it('refuses a foreign origin', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/settings/timezone')
      .set('content-type', 'application/json')
      .set('origin', 'http://evil.example')
      .send(JSON.stringify({ timeZone: 'UTC' }));
    expect(res.status).toBe(403);
  });

  it('Mongo down: GET and POST answer 503, and both work again once it is back', async () => {
    await seedStore(app, 'timezone', { timeZone: 'Asia/Tokyo' });
    await withMongoDown(app, async () => {
      for (const res of [await get(), await post({ timeZone: 'UTC' })]) {
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ error: 'database unavailable' });
      }
    });
    expect((await get()).body).toEqual({ timeZone: 'Asia/Tokyo' });
    // The write half of "both work again": a POST after the reopen lands, and a read sees it.
    expect((await post({ timeZone: 'UTC' })).status).toBe(200);
    expect((await get()).body).toEqual({ timeZone: 'UTC' });
  });
});

describe('a bad timezone.json at boot', () => {
  let bootApp: INestApplication;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bm-timezone-bad-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'timezone.json'), '{not json');
    process.env.BM_TIMEZONE_FILE = join(dir, 'timezone.json');
    // A database of its own: the import records `bad` once per database, so it must not be the one the cases above already settled.
    const url = new URL(testMongoUrl());
    url.pathname = `${url.pathname}-bad`;
    process.env.BM_MONGO_URL = url.toString();
    bootApp = await boot();
  });
  afterAll(async () => {
    await bootApp.close();
    process.env.BM_TIMEZONE_FILE = savedFile;
    process.env.BM_MONGO_URL = savedUrl;
  });

  it('is recorded bad: GET answers null, a POST then writes normally, and the file is left where it was', async () => {
    const server = bootApp.getHttpServer();
    expect((await request(server).get('/api/settings/timezone')).body).toEqual({ timeZone: null });
    const res = await request(server).post('/api/settings/timezone').set('content-type', 'application/json').send('{"timeZone":"Asia/Tokyo"}');
    expect(res.status).toBe(200);
    expect((await request(server).get('/api/settings/timezone')).body).toEqual({ timeZone: 'Asia/Tokyo' });
    expect(readdirSync(dir)).toEqual(['timezone.json']);
  });
});
