import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Connection } from 'mongoose';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { MigrationService } from '../../server/src/database/migration.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { SettingsRepository } from '../../server/src/settings/settings.repository';
import { listenLoopback } from '../helpers/app';
import { resetStore, seedStore, testMongoUrl, withMongoDown } from '../helpers/mongo';
import { makeRegistry } from '../helpers/store';
import type { DashboardsView } from '../../shared/types';

/**
 * The dashboards settings in Mongo (the `dashboards` settings document), through the real routes of a real `AppModule`. What the file era pinned and must still
 * hold: two POSTs landing together both survive, and a stored document keeps what the reader's view dropped (#349/#420/#588). What is new: a lost race that
 * survives its one retry is a 409, a store that is down or whose file was refused answers 503, and a fixed file is imported at the next boot.
 */

const CONFLICT = 'settings changed while saving — try again; nothing was written';
const pro = { name: 'Pro', url: 'http://pro-mac:4173', bmUrl: 'http://pro-mac:4322', host: 'pro-mac' };

describe('dashboards settings in mongo', () => {
  let app: INestApplication | undefined;
  let root: string;
  let file: string;
  let dbN = 0;
  const env = { ...process.env };

  async function createApp({ freshDb = false, reset = true }: { freshDb?: boolean; reset?: boolean } = {}): Promise<INestApplication> {
    if (freshDb) {
      const url = new URL(testMongoUrl());
      url.pathname = `${url.pathname}-d${dbN++}`;
      process.env.BM_MONGO_URL = url.toString();
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([]))
      .compile();
    const created = moduleRef.createNestApplication();
    await created.init();
    await listenLoopback(created);
    app = created;
    await created.get<Connection>(getConnectionToken()).asPromise();
    await created.get(MigrationService).run();
    if (!freshDb && reset) await resetStore(created, 'dashboards');
    return created;
  }

  const post = (path: string, body: unknown) =>
    request(app!.getHttpServer())
      .post(`/api/dashboards${path}`)
      .send(body as object);
  const stored = async (): Promise<Record<string, unknown> | undefined> => (await app!.get(SettingsRepository).get('dashboards'))?.value as Record<string, unknown>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bm-dashboards-store-'));
    file = join(root, 'settings', 'dashboards.json');
    process.env.BM_DASHBOARDS_FILE = file;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
    app = undefined;
    process.env = { ...env };
    rmSync(root, { recursive: true, force: true });
  });

  it('two concurrent POSTs, /home and /settings, both land', async () => {
    await createApp();
    const [a, b] = await Promise.all([post('/home', { label: 'Max' }), post('/settings', { threshold: 70 })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await stored()).toMatchObject({ home: { label: 'Max' }, threshold: 70 });
  });

  it('a seeded document with a malformed remote and an unknown top-level key keeps both across an unrelated POST (#349), and a delete takes every row of the name (#420, #588)', async () => {
    await createApp();
    const broken = { name: 'Broken', url: 'not a url' };
    await seedStore(app!, 'dashboards', { dashboards: [pro, broken, { ...pro, name: 'pro' }], mystery: { keep: true }, threshold: 60 });
    await post('/settings', { threshold: 70 }).expect(200);
    expect(await stored()).toEqual({ dashboards: [pro, broken, { ...pro, name: 'pro' }], mystery: { keep: true }, threshold: 70 });

    await post('/entries/delete', { name: 'Pro' }).expect(200);
    const after = (await stored()) as { dashboards: { name: string }[]; mystery: unknown };
    expect(after.dashboards.map((d) => d.name)).toEqual(['Broken']);
    expect(after.mystery).toEqual({ keep: true });
  });

  it('answers the GET view from the stored document', async () => {
    await createApp();
    await seedStore(app!, 'dashboards', { dashboards: [pro], strategy: 'headroom' });
    const view: DashboardsView = (await request(app!.getHttpServer()).get('/api/dashboards').expect(200)).body;
    expect(view.dashboards.map((d) => d.name)).toEqual(['Pro']);
    expect(view.strategy).toBe('headroom');
  });

  it('two POSTs to /settings racing a writer that bumps rev between every read and write answer 409 with the conflict copy', async () => {
    await createApp();
    await seedStore(app!, 'dashboards', { threshold: 50 });
    const { model } = app!.get(SettingsRepository);
    const original = model.findOneAndUpdate.bind(model);
    jest.spyOn(model, 'findOneAndUpdate').mockImplementation(((...args: Parameters<typeof original>) => ({
      exec: () => model.collection.updateOne({ _id: 'dashboards' as never }, { $inc: { rev: 1 } }).then(() => original(...args).exec())
    })) as never);
    const [a, b] = await Promise.all([post('/settings', { threshold: 70 }), post('/settings', { threshold: 71 })]);
    expect([a.status, b.status]).toEqual([409, 409]);
    expect(a.body).toEqual({ error: CONFLICT });
    expect((await stored())?.threshold).toBe(50);
  });

  it('while Mongo is down every dashboards read and write answers 503 database unavailable', async () => {
    await createApp();
    await withMongoDown(app!, async () => {
      for (const res of [
        await request(app!.getHttpServer()).get('/api/dashboards'),
        await request(app!.getHttpServer()).get('/api/dashboards/offers').query({ project: '/abs/p' }),
        await post('/home', { label: 'Max' }),
        await post('/settings', { threshold: 70 }),
        await post('/entries', { entry: pro }),
        await post('/entries/delete', { name: 'Pro' }),
        await post('/entries/enabled', { name: 'Pro', enabled: false })
      ]) {
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ error: 'database unavailable' });
      }
    });
    await post('/settings', { threshold: 70 }).expect(200);
  });

  it('a bad dashboards.json is refused: every write answers the refusal copy, the file is byte-identical, and the fixed file is imported at the next boot', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mkdirSync(dirname(file), { recursive: true });
    const broken = '{"dashboards": [';
    writeFileSync(file, broken);
    await createApp({ freshDb: true });
    for (const [path, body] of [
      ['/home', { label: 'Max' }],
      ['/settings', { threshold: 70 }],
      ['/entries', { entry: pro }],
      ['/entries/delete', { name: 'Pro' }],
      ['/entries/enabled', { name: 'Pro', enabled: false }]
    ] as const) {
      const res = await post(path, body).expect(503);
      expect(res.body.error).toContain('cannot be imported: does not parse as JSON');
      expect(res.body.error).toContain('nothing was written');
    }
    await request(app!.getHttpServer()).get('/api/dashboards').expect(503);
    expect(readFileSync(file, 'utf8')).toBe(broken);
    expect(readdirSync(dirname(file))).toEqual(['dashboards.json']);

    const url = process.env.BM_MONGO_URL;
    await app!.close();
    writeFileSync(file, JSON.stringify({ dashboards: [pro] }));
    process.env.BM_MONGO_URL = url;
    await createApp({ reset: false });
    // The boot's own pass imported it, before anything could reset the store: the file was renamed and the view already shows Pro.
    expect(readdirSync(dirname(file)).some((n) => n.startsWith('dashboards.json.migrated'))).toBe(true);
    const view: DashboardsView = (await request(app!.getHttpServer()).get('/api/dashboards').expect(200)).body;
    expect(view.dashboards.map((d) => d.name)).toEqual(['Pro']);
  });
});
