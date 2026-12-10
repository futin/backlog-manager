import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Body, Controller, Logger, Post } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection, Model } from 'mongoose';
import request from 'supertest';

import { DatabaseModule } from '../../server/src/database/database.module';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { MIGRATION_MODEL } from '../../server/src/database/migration.schemas';
import type { MigrationDoc } from '../../server/src/database/migration.schemas';
import { MigrationService } from '../../server/src/database/migration.service';
import { SettingsConflictError } from '../../server/src/settings/settings-conflict.error';
import { settingsImporter } from '../../server/src/settings/settings-importer';
import { SettingsModule } from '../../server/src/settings/settings.module';
import { SettingsRepository } from '../../server/src/settings/settings.repository';
import { SETTINGS_MODEL } from '../../server/src/settings/settings.schema';
import type { SettingsDoc } from '../../server/src/settings/settings.schema';
import { listenLoopback } from '../helpers/app';
import { resetStore, seedStore, withMongoDown } from '../helpers/mongo';

const CONFLICT = 'settings changed while saving — try again; nothing was written';
const UNREACHABLE = 'mongodb://127.0.0.1:1/x?directConnection=true';

/** A route over `update`, so the 409 mapping is asserted where it is observed: on the wire. */
@Controller('api/test-settings')
class SaveController {
  constructor(private readonly repo: SettingsRepository) {}
  @Post()
  save(@Body() body: Record<string, unknown>): Promise<unknown> {
    return this.repo.update('dashboards', (raw) => ({ ...((raw as object | undefined) ?? {}), ...body }));
  }
}

const savedUrl = process.env.BM_MONGO_URL;
const apps: INestApplication[] = [];

/**
 * `dashboards` is the stand-in store: a settings-backed document nobody else in this task registers, so every case controls it alone. The importer is the
 * shared `settingsImporter`, i.e. the code every real settings store uses.
 */
async function build(url?: string, file = '/nonexistent/dashboards.json'): Promise<{ app: INestApplication; repo: SettingsRepository; model: Model<SettingsDoc> }> {
  if (url) process.env.BM_MONGO_URL = url;
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule, SettingsModule],
    controllers: [SaveController],
    providers: [
      {
        provide: 'DASHBOARDS_IMPORTER',
        inject: [SettingsRepository, MigrationService],
        useFactory: (repo: SettingsRepository, mig: MigrationService) =>
          mig.register(
            settingsImporter({
              store: 'dashboards',
              id: 'dashboards',
              file: () => file,
              badRule: 'empty',
              parse: (text) => ({ ok: true, raw: JSON.parse(text) }),
              model: repo.model
            })
          )
      }
    ]
  }).compile();
  const app = moduleRef.createNestApplication();
  apps.push(app);
  await app.init();
  await listenLoopback(app);
  if (!url) await app.get(MigrationService).whenReady('dashboards');
  return { app, repo: app.get(SettingsRepository), model: app.get<Model<SettingsDoc>>(getModelToken(SETTINGS_MODEL)) };
}

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
  process.env.BM_MONGO_URL = savedUrl;
});

describe('SettingsRepository', () => {
  it('get on an absent id answers null', async () => {
    const { app, repo } = await build();
    await resetStore(app, 'dashboards');
    expect(await repo.get('dashboards')).toBeNull();
  });

  it('get answers the seeded raw value at rev 1', async () => {
    const { app, repo } = await build();
    await seedStore(app, 'dashboards', { a: 1 });
    expect(await repo.get('dashboards')).toEqual({ value: { a: 1 }, rev: 1 });
  });

  it('keeps an empty object an empty object', async () => {
    const { app, repo } = await build();
    await seedStore(app, 'dashboards', {});
    expect((await repo.get('dashboards'))?.value).toEqual({});
  });

  it('an update that writes {} reads back as {}, not null and not missing', async () => {
    const { app, repo } = await build();
    await resetStore(app, 'dashboards');
    await repo.update('dashboards', () => ({}));
    expect(await repo.get('dashboards')).toEqual({ value: {}, rev: 1 });
    await repo.update('dashboards', () => ({}));
    expect(await repo.get('dashboards')).toEqual({ value: {}, rev: 2 });
  });

  it('two concurrent updates of different keys on an absent document both land, at rev 2', async () => {
    const { app, repo } = await build();
    await resetStore(app, 'dashboards');
    const add = (key: string) => repo.update('dashboards', (raw) => ({ ...((raw as object | undefined) ?? {}), [key]: true }));
    await Promise.all([add('a'), add('b')]);
    expect(await repo.get('dashboards')).toEqual({ value: { a: true, b: true }, rev: 2 });
  });

  it('two concurrent updates of different keys on an existing document both land, one rev each', async () => {
    const { app, repo } = await build();
    await seedStore(app, 'dashboards', { seed: 1 });
    const add = (key: string) => repo.update('dashboards', (raw) => ({ ...(raw as object), [key]: true }));
    await Promise.all([add('a'), add('b')]);
    expect(await repo.get('dashboards')).toEqual({ value: { seed: 1, a: true, b: true }, rev: 3 });
  });

  it('a lost race is re-applied to the winner’s value, not to the stale read', async () => {
    const { app, repo, model } = await build();
    await seedStore(app, 'dashboards', { n: 1 });
    const original = model.findOneAndUpdate.bind(model);
    let bumped = false;
    jest.spyOn(model, 'findOneAndUpdate').mockImplementation(((...args: Parameters<typeof original>) => {
      if (!bumped) {
        bumped = true;
        // The competing writer lands exactly between this call's read and its write.
        return { exec: () => model.collection.updateOne({ _id: 'dashboards' as never }, { $set: { value: { n: 10 } }, $inc: { rev: 1 } }).then(() => original(...args).exec()) };
      }
      return { exec: () => original(...args).exec() };
    }) as never);
    const seen: unknown[] = [];
    await repo.update('dashboards', (raw) => {
      seen.push(raw);
      return { n: (raw as { n: number }).n + 1 };
    });
    expect(seen).toEqual([{ n: 1 }, { n: 10 }]);
    expect(await repo.get('dashboards')).toEqual({ value: { n: 11 }, rev: 3 });
  });

  it('a conflict that survives the one retry throws SettingsConflictError, writes nothing and answers 409 on the wire', async () => {
    const { app, repo, model } = await build();
    await seedStore(app, 'dashboards', { n: 0 });
    const original = model.findOneAndUpdate.bind(model);
    let rival = 0;
    jest.spyOn(model, 'findOneAndUpdate').mockImplementation(((...args: Parameters<typeof original>) => {
      rival++;
      return { exec: () => model.collection.updateOne({ _id: 'dashboards' as never }, { $set: { value: { rival } }, $inc: { rev: 1 } }).then(() => original(...args).exec()) };
    }) as never);

    await expect(repo.update('dashboards', () => ({ mine: true }))).rejects.toThrow(SettingsConflictError);
    await expect(repo.update('dashboards', () => ({ mine: true }))).rejects.toThrow(CONFLICT);
    // Two attempts per call, so the rival wrote four times; the stored value is the last rival's, never ours.
    expect((await repo.get('dashboards'))?.value).toEqual({ rival: 4 });

    const res = await request(app.getHttpServer()).post('/api/test-settings').set('content-type', 'application/json').send('{"x":1}');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: CONFLICT });
  });

  it('get and update before the store is ready throw DatabaseUnavailableError', async () => {
    const { repo } = await build(UNREACHABLE);
    await expect(repo.get('dashboards')).rejects.toThrow(DatabaseUnavailableError);
    await expect(repo.update('dashboards', () => ({}))).rejects.toThrow(DatabaseUnavailableError);
  });

  it('a ready store with Mongo down answers DatabaseUnavailableError, and 503 on the wire', async () => {
    const { app, repo } = await build();
    await seedStore(app, 'dashboards', { a: 1 });
    await withMongoDown(app, async () => {
      await expect(repo.get('dashboards')).rejects.toThrow(DatabaseUnavailableError);
      const res = await request(app.getHttpServer()).post('/api/test-settings').set('content-type', 'application/json').send('{"x":1}');
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'database unavailable' });
    });
  });
});

describe('settingsImporter.holdsData (bug #757)', () => {
  it('answers for its own document only: another store’s document in the shared settings collection is not this store’s data', async () => {
    const { app, model } = await build();
    await resetStore(app, 'dashboards');
    const importer = settingsImporter({
      store: 'dashboards',
      id: 'dashboards',
      file: () => '/nonexistent/dashboards.json',
      badRule: 'empty',
      parse: (text) => ({ ok: true, raw: JSON.parse(text) }),
      model
    });
    await model.replaceOne({ _id: 'timezone' }, { _id: 'timezone', value: { tz: 'UTC' }, rev: 1 }, { upsert: true });
    try {
      expect(await importer.holdsData?.()).toBe(false);
      await model.replaceOne({ _id: 'dashboards' }, { _id: 'dashboards', value: { a: 1 }, rev: 1 }, { upsert: true });
      expect(await importer.holdsData?.()).toBe(true);
    } finally {
      await model.deleteOne({ _id: 'timezone' });
    }
  });
});

describe('a settings store after a lost volume, then a save (bug #757)', () => {
  it('boots with the post-loss rev 1 document, records none, and warns once naming the migrated copy it skipped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bm-settings-757-'));
    const file = join(dir, 'dashboards.json');
    const copy = `${file}.migrated-2026-12-01T00-00-00.000Z`;
    writeFileSync(copy, JSON.stringify({ stale: 'copy' }));
    try {
      // The volume was lost (no `dashboards` row, no document), then a Settings save wrote a fresh rev-1 document before this boot.
      const { app: first, model } = await build();
      await first.get<Connection>(getConnectionToken()).model<MigrationDoc>(MIGRATION_MODEL).deleteOne({ _id: 'dashboards' });
      await model.replaceOne({ _id: 'dashboards' }, { _id: 'dashboards', value: { fresh: 'after the loss' }, rev: 1 }, { upsert: true });
      await first.close();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { app, repo } = await build(undefined, file);
      expect(await repo.get('dashboards')).toEqual({ value: { fresh: 'after the loss' }, rev: 1 });
      const row = await app.get<Connection>(getConnectionToken()).model<MigrationDoc>(MIGRATION_MODEL).findById('dashboards').lean();
      expect(row).toMatchObject({ status: 'none', from: null, imported: 0, unplaced: 0 });
      const naming = warn.mock.calls.filter((c) => String(c[0]).includes(copy));
      expect(naming).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
