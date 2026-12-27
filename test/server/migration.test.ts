import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Controller, Get, Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Schema, mongo } from 'mongoose';
import type { Connection, Model } from 'mongoose';
import request from 'supertest';

import { DatabaseModule } from '../../server/src/database/database.module';
import { DatabaseUnavailableError, asUnavailable } from '../../server/src/database/database-unavailable.error';
import { MIGRATION_MODEL, UNPLACED_MODEL, recordUnplaced } from '../../server/src/database/migration.schemas';
import type { MigrationDoc } from '../../server/src/database/migration.schemas';
import { MigrationService } from '../../server/src/database/migration.service';
import { MIGRATION_TIMEOUT_MS } from '../../server/src/database/mongo-url.util';
import type { StoreImporter } from '../../server/src/database/store-importer';
import { listenLoopback } from '../helpers/app';
import { resetStore, seedStore, testMongoUrl, withMongoDown } from '../helpers/mongo';
import { mongoProxy, setGeneralLimit } from '../helpers/mongo-proxy';
import type { MongoProxy } from '../helpers/mongo-proxy';
import { waitUntil } from '../helpers/wait-until';

interface Entry {
  key: string;
  value?: unknown;
}

const fakeSchema = new Schema({ key: { type: String, required: true, unique: true }, value: Schema.Types.Mixed }, { collection: 'fakeEntries', versionKey: false });

@Controller('api/gated')
class GatedController {
  constructor(private readonly migration: MigrationService) {}
  @Get()
  get(): { ok: true } {
    this.migration.assertReady('timezone');
    return { ok: true };
  }
}

interface Built {
  app: INestApplication;
  mig: MigrationService;
  connection: Connection;
  fake: Model<Entry>;
  write: jest.Mock;
  file: string;
  dir: string;
  /** The database this app booted on: a `restart` boots its second app on the same one. */
  url: string;
  /** Tier 1 only (`BuildOpts.tier1`): the store's memory, filled by `load` and re-sent whole by `resync`. */
  memory: Entry[];
  /** How many times `load` ran. */
  loads: () => number;
}

interface BuildOpts {
  badRule?: 'empty' | 'refuse';
  text?: string | null;
  url?: string;
  asDir?: boolean;
  writeError?: { message: string | null; make?: () => Error };
  /** An existing file path to import from; `build` then writes nothing, so a restart finds the file exactly as the case left it. */
  file?: string;
  /** Leaves the file's directory at mode 000 (unsearchable): `stat` on the file fails with EACCES, not ENOENT. Restored in `afterEach`. */
  locked?: boolean;
  /**
   * Makes the store tier 1: `load` fills `Built.memory` from the collection and `resync` re-sends all of it. `resyncError.message` set makes `resync` reject for
   * as long as the case leaves it set. `onResync` runs at the start of each `resync`, before it writes anything.
   */
  tier1?: { resyncError?: { message: string | null }; onResync?: (timeoutMS?: number) => Promise<void> };
}

const UNREACHABLE = 'mongodb://127.0.0.1:1/x?directConnection=true';
let dbN = 0;
const apps: INestApplication[] = [];
/** Directories a case left at mode 000: put back before the run's temp root is removed, which a mode-000 directory would refuse. */
const locked: string[] = [];
const savedUrl = process.env.BM_MONGO_URL;

/** The suite's test Mongo, under a database name of its own for this one test: no case sees another's documents or `migrations` rows. */
function freshUrl(): string {
  const url = new URL(testMongoUrl());
  url.pathname = `/${url.pathname.slice(1)}-m${dbN++}`;
  return url.toString();
}

async function build(opts: BuildOpts = {}): Promise<Built> {
  const dir = opts.file ? dirname(opts.file) : mkdtempSync(join(tmpdir(), 'bm-migration-'));
  const file = opts.file ?? join(dir, 'x.json');
  if (opts.file) {
    // The case owns the file: a restart must find it as the previous app left it.
  } else if (opts.asDir) mkdirSync(file);
  else if (opts.text !== null) writeFileSync(file, opts.text ?? JSON.stringify([{ key: 'a', value: 1 }, { key: 'b', value: 2 }]));
  if (opts.locked) {
    chmodSync(dir, 0o000);
    locked.push(dir);
  }
  const url = opts.url ?? freshUrl();
  process.env.BM_MONGO_URL = url;
  let fake!: Model<Entry>;
  const write = jest.fn();
  const memory: Entry[] = [];
  let loads = 0;
  const tier1: Pick<StoreImporter, 'load' | 'resync'> = opts.tier1
    ? {
        load: async () => {
          loads++;
          memory.splice(0, memory.length, ...(await fake.find().sort({ key: 1 }).lean()).map((d) => ({ key: d.key, value: d.value })));
        },
        resync: async (timeoutMS) => {
          await opts.tier1?.onResync?.(timeoutMS);
          if (opts.tier1?.resyncError?.message) throw new Error(opts.tier1.resyncError.message);
          for (const e of memory) await fake.updateOne({ key: e.key }, { $set: { value: e.value } }, { upsert: true });
        }
      }
    : {};
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule],
    controllers: [GatedController],
    providers: [
      {
        provide: 'FAKE_IMPORTER',
        inject: [getConnectionToken(), MigrationService],
        useFactory: (connection: Connection, mig: MigrationService) => {
          fake = connection.model<Entry>('Fake', fakeSchema);
          const importer: StoreImporter = {
            store: 'timezone',
            file: () => file,
            badRule: opts.badRule ?? 'empty',
            parse: (text) => {
              try {
                const raw: unknown = JSON.parse(text);
                return Array.isArray(raw) ? { ok: true, raw } : { ok: false, reason: 'not an array' };
              } catch {
                return { ok: false, reason: 'does not parse as JSON' };
              }
            },
            write: async (raw, session) => {
              write(raw);
              // A deterministic failure while Mongo stays up (a `$`-prefixed key `replaceOne` refuses): thrown for as long as the case leaves it set.
              if (opts.writeError?.message) throw opts.writeError.make?.() ?? new Error(opts.writeError.message);
              const unplaced: { entry: unknown; reason: string }[] = [];
              let imported = 0;
              for (const entry of raw as Entry[]) {
                if (!entry || typeof entry.key !== 'string') {
                  unplaced.push({ entry, reason: 'no usable key' });
                  continue;
                }
                await fake.updateOne({ key: entry.key }, { $set: { value: entry.value } }, { upsert: true, session });
                imported++;
              }
              return { imported, unplaced: await recordUnplaced(connection, 'timezone', unplaced, session) };
            },
            models: () => [fake],
            ...tier1
          };
          mig.register(importer);
          return importer;
        }
      }
    ]
  }).compile();
  const app = moduleRef.createNestApplication();
  apps.push(app);
  await app.init();
  await listenLoopback(app);
  return {
    app,
    mig: app.get(MigrationService),
    connection: app.get<Connection>(getConnectionToken()),
    fake,
    write,
    file,
    dir,
    url,
    memory,
    loads: () => loads
  };
}

/**
 * A restart: the first app is closed and a second boots on the SAME database and the same file, with fresh memory — so the second `MigrationService` knows
 * only what Mongo holds, which is what a real restart after a crash, a bad file or a normal import looks like. Calling `b.mig.run()` again on one app cannot
 * stand in for this: its store is already `ready` in memory, so `pass` never reaches `importOne` and the `migrations` row is never consulted.
 */
async function restart(b: Built, opts: Omit<BuildOpts, 'url' | 'file'> = {}): Promise<Built> {
  apps.splice(apps.indexOf(b.app), 1);
  await b.app.close();
  return build({ ...opts, url: b.url, file: b.file });
}

const entries = async (b: Built): Promise<[string, unknown][]> => (await b.fake.find().sort({ key: 1 }).lean()).map((d) => [d.key, d.value]);

const row = (b: Built): Promise<MigrationDoc | null> => b.connection.model<MigrationDoc>(MIGRATION_MODEL).findById('timezone').lean();

/** Polls until `done()` holds; the retry runs on its own timer, so no `run()` here may stand in for it. */
async function until(done: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The newest `.migrated-*` copy the boot import left beside `b.file`. */
const migratedCopy = (b: Built): string => {
  const names = readdirSync(b.dir).filter((n) => n.startsWith('x.json.migrated-')).sort();
  return join(b.dir, names[names.length - 1]);
};

/** "Mongo lost its data while the server ran": the store's documents and its `migrations` row are gone, and the app's memory still says ready. */
async function loseVolume(b: Built): Promise<void> {
  await b.fake.deleteMany({});
  await b.connection.model<MigrationDoc>(MIGRATION_MODEL).deleteMany({});
}

/**
 * Holds the store model's NEXT index build open until `release` is called: the window in which a wiped database is being rebuilt. `started` says the pass has
 * reached it. Only the first build waits, so a queued second pass cannot hang a case that has already released.
 */
function holdIndexBuild(b: Built): { started: () => boolean; release: () => void } {
  const real = b.fake.createIndexes.bind(b.fake);
  let begun = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  jest.spyOn(b.fake, 'createIndexes').mockImplementationOnce(async () => {
    begun = true;
    await gate;
    await real();
  });
  return { started: () => begun, release };
}

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
  warn.mockRestore();
  await Promise.all(apps.splice(0).map((a) => a.close()));
  process.env.BM_MONGO_URL = savedUrl;
});

describe('MigrationService import', () => {
  it('records a missing file as none and opens the store', async () => {
    const b = await build({ text: null });
    await b.mig.whenReady('timezone');
    expect(await row(b)).toMatchObject({ _id: 'timezone', status: 'none', imported: 0, from: null });
    expect(await b.fake.countDocuments()).toBe(0);
  });

  it('imports a good file, records it, renames it and opens the store', async () => {
    const b = await build();
    await b.mig.whenReady('timezone');
    expect(await b.fake.countDocuments()).toBe(2);
    expect(await row(b)).toMatchObject({ status: 'imported', imported: 2, unplaced: 0, from: b.file });
    expect(existsSync(b.file)).toBe(false);
    const names = readdirSync(b.dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^x\.json\.migrated-\d{4}-\d{2}-\d{2}T/);
    expect(() => b.mig.assertReady('timezone')).not.toThrow();
  });

  it('a restart after a crash between the commit and the rename does not import the file again', async () => {
    const rename = jest.spyOn(MigrationService.prototype as unknown as { renameFile(a: string, b: string): void }, 'renameFile').mockImplementationOnce(() => {
      throw new Error('EIO');
    });
    let a!: Built;
    try {
      a = await build();
      await a.mig.whenReady('timezone');
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      rename.mockRestore();
    }
    expect(existsSync(a.file)).toBe(true); // the rename failed, the record committed
    expect(await row(a)).toMatchObject({ status: 'imported', imported: 2 });
    // An edit made after the import: re-importing the file left in place would upsert its stale `a: 1` back over it.
    await a.fake.updateOne({ key: 'a' }, { $set: { value: 99 } });

    const b = await restart(a);
    await b.mig.whenReady('timezone');
    expect(b.write).not.toHaveBeenCalled();
    expect(await entries(b)).toEqual([
      ['a', 99],
      ['b', 2]
    ]);
    expect(await b.connection.model<MigrationDoc>(MIGRATION_MODEL).countDocuments({ _id: 'timezone' })).toBe(1);
    expect(existsSync(b.file)).toBe(true); // a recorded store's file is never read again, so it is not renamed either
  });

  it('a restart after a normal import does not re-import the migrated copy over later edits', async () => {
    const a = await build();
    await a.mig.whenReady('timezone');
    expect(existsSync(a.file)).toBe(false);
    await a.fake.updateOne({ key: 'a' }, { $set: { value: 99 } });

    // No file now, only its `.migrated-*` copy: without the record, step 2 would take that copy for a lost volume and upsert the old snapshot.
    const b = await restart(a);
    await b.mig.whenReady('timezone');
    expect(b.write).not.toHaveBeenCalled();
    expect(await entries(b)).toEqual([
      ['a', 99],
      ['b', 2]
    ]);
    expect(await row(b)).toMatchObject({ status: 'imported', from: a.file });
  });

  it("badRule 'empty': imports nothing, records bad, leaves the file byte-identical, opens the store and never retries", async () => {
    const b = await build({ text: '{ not json', badRule: 'empty' });
    await b.mig.whenReady('timezone');
    expect(await row(b)).toMatchObject({ status: 'bad', imported: 0 });
    expect(readFileSync(b.file, 'utf8')).toBe('{ not json');
    expect(b.write).not.toHaveBeenCalled();
  });

  it("badRule 'empty': a restart does not import a recorded bad file, even once it parses", async () => {
    const a = await build({ text: '{ not json', badRule: 'empty' });
    await a.mig.whenReady('timezone');
    expect(await row(a)).toMatchObject({ status: 'bad' });
    // Data written after the store opened empty, then the file is fixed: importing it now would put its stale `newer: 0` over the newer `5`.
    await a.fake.create({ key: 'newer', value: 5 });
    writeFileSync(a.file, '[{"key":"newer","value":0}]');

    const b = await restart(a, { badRule: 'empty' });
    await b.mig.whenReady('timezone');
    expect(b.write).not.toHaveBeenCalled();
    expect(await entries(b)).toEqual([['newer', 5]]);
    expect(await row(b)).toMatchObject({ status: 'bad' });
    expect(readFileSync(b.file, 'utf8')).toBe('[{"key":"newer","value":0}]');
  });

  it("badRule 'refuse': records nothing, leaves the file, refuses with the copy, and imports once the file is fixed", async () => {
    const b = await build({ text: '{ not json', badRule: 'refuse' });
    await b.connection.asPromise();
    await b.mig.run();
    expect(await row(b)).toBeNull();
    expect(readFileSync(b.file, 'utf8')).toBe('{ not json');
    expect(b.mig.isReady('timezone')).toBe(false);
    expect(() => b.mig.assertReady('timezone')).toThrow(
      new DatabaseUnavailableError(`${b.file} cannot be imported: does not parse as JSON — fix the file and restart; nothing was written`)
    );
    // The global filter puts the refusal copy in the body, not `database unavailable`.
    const res = await request(b.app.getHttpServer()).get('/api/gated');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: `${b.file} cannot be imported: does not parse as JSON — fix the file and restart; nothing was written` });

    writeFileSync(b.file, '[{"key":"a"}]');
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await b.fake.countDocuments()).toBe(1);
    expect((await request(b.app.getHttpServer()).get('/api/gated')).status).toBe(200);
  });

  it("badRule 'empty': a file that cannot be read (EISDIR) records nothing, leaves the store not ready, and imports once it is readable", async () => {
    const b = await build({ asDir: true, badRule: 'empty' });
    await b.connection.asPromise();
    await b.mig.run(); // the bootstrap pass may still be in flight; this one settles it
    warn.mockClear();
    await b.mig.run(); // one pass, one warning
    expect(await row(b)).toBeNull();
    expect(b.mig.isReady('timezone')).toBe(false);
    expect(() => b.mig.assertReady('timezone')).toThrow(DatabaseUnavailableError);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('could not be read'))).toHaveLength(1);
    expect(b.write).not.toHaveBeenCalled();

    rmSync(b.file, { recursive: true });
    writeFileSync(b.file, '[{"key":"a","value":1}]');
    await b.mig.run();
    expect(await row(b)).toMatchObject({ status: 'imported', imported: 1 });
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await b.fake.countDocuments()).toBe(1);
  });

  it('settled() ends with the run, not with the store: a refused store never opens, and nothing that waits for the run hangs on it', async () => {
    const b = await build({ text: '{ not json', badRule: 'refuse' });
    await b.connection.asPromise();
    const run = b.mig.run();
    let over = false;
    void run.then(() => (over = true));
    await b.mig.settled();
    await Promise.resolve();
    expect(over).toBe(true);
    expect(b.mig.isReady('timezone')).toBe(false);
    await b.mig.settled(); // nothing running: resolves at once
  });

  it("badRule 'refuse': booted with Mongo down, then Mongo comes up — still refuses with the copy, records nothing, and imports once the file is fixed", async () => {
    const good = freshUrl();
    const b = await build({ url: UNREACHABLE, text: '{ not json', badRule: 'refuse' });
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(false);

    process.env.BM_MONGO_URL = good; // DbStateService's background reopen picks this up: "Mongo came up"
    const deadline = Date.now() + 10_000;
    while (b.connection.readyState !== 1) {
      if (Date.now() > deadline) throw new Error('never reconnected');
      await new Promise((r) => setTimeout(r, 50));
    }
    await b.mig.run();
    const copy = `${b.file} cannot be imported: does not parse as JSON — fix the file and restart; nothing was written`;
    expect(await row(b)).toBeNull();
    expect(readFileSync(b.file, 'utf8')).toBe('{ not json');
    expect(b.mig.isReady('timezone')).toBe(false);
    const res = await request(b.app.getHttpServer()).get('/api/gated');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: copy });

    writeFileSync(b.file, '[{"key":"a"}]');
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await b.fake.countDocuments()).toBe(1);
  }, 20_000);

  it('lost volume: no record, no file, two migrated copies — imports the newest by name, warns once naming it, renames neither', async () => {
    const b = await build({ text: null });
    await b.mig.whenReady('timezone');
    await b.fake.deleteMany({});
    await b.connection.model<MigrationDoc>(MIGRATION_MODEL).deleteMany({});
    writeFileSync(`${b.file}.migrated-2026-01-01T00-00-00.000Z`, '[{"key":"january"}]');
    const february = `${b.file}.migrated-2026-02-01T00-00-00.000Z`;
    writeFileSync(february, '[{"key":"february"}]');
    warn.mockClear();
    await b.mig.reset('timezone');
    expect((await b.fake.find().lean()).map((d) => d.key)).toEqual(['february']);
    expect(await row(b)).toMatchObject({ status: 'imported', from: february });
    expect(readdirSync(b.dir).sort()).toEqual(['x.json.migrated-2026-01-01T00-00-00.000Z', 'x.json.migrated-2026-02-01T00-00-00.000Z']);
    const naming = warn.mock.calls.filter((c) => String(c[0]).includes(february));
    expect(naming).toHaveLength(1);
  });

  // Skipped as root, where a mode-300 directory is still listable.
  (process.getuid?.() === 0 ? it.skip : it)(
    'lost volume: a directory that can be searched but not listed is not "no copy" — nothing is recorded, and the copy imports once it lists',
    async () => {
      const b = await build({ text: null });
      await b.mig.whenReady('timezone');
      await b.fake.deleteMany({});
      await b.connection.model<MigrationDoc>(MIGRATION_MODEL).deleteMany({});
      writeFileSync(`${b.file}.migrated-2026-02-01T00-00-00.000Z`, '[{"key":"february"}]');
      // Search without read: `existsSync` on the file still answers (missing), but `readdirSync` on the directory is EACCES. Answering "no copy" there
      // would record `none` and open the store empty over the copy.
      chmodSync(b.dir, 0o300);
      locked.push(b.dir);
      await b.mig.reset('timezone');
      expect(await row(b)).toBeNull();
      expect(b.mig.isReady('timezone')).toBe(false);
      expect(() => b.mig.assertReady('timezone')).toThrow(DatabaseUnavailableError);

      chmodSync(b.dir, 0o700);
      await b.mig.run();
      expect(b.mig.isReady('timezone')).toBe(true);
      expect((await b.fake.find().lean()).map((d) => d.key)).toEqual(['february']);
    },
    15_000
  );

  it('lost volume, then writes: no record and no file, but the collection already holds a document written since — keeps it, records none, skips the copy', async () => {
    const b = await build({ text: JSON.stringify([{ key: 'stale', value: 'copy' }]) });
    await b.mig.whenReady('timezone');
    const copy = migratedCopy(b);
    // Lost while the server ran, then a save landed in the empty database before the restart (a post-loss Settings save is a fresh `rev: 1` document).
    await loseVolume(b);
    await b.fake.create({ key: 'fresh', value: 'after the loss' });
    warn.mockClear();
    const c = await restart(b);
    await c.mig.whenReady('timezone');
    expect(await entries(c)).toEqual([['fresh', 'after the loss']]);
    expect(await row(c)).toMatchObject({ status: 'none', from: null, imported: 0, unplaced: 0 });
    expect(c.write).not.toHaveBeenCalled();
    const naming = warn.mock.calls.filter((call) => String(call[0]).includes(copy));
    expect(naming).toHaveLength(1);
    expect(String(naming[0][0])).toContain('keeping them, not importing');
  });

  it('files an entry with no usable identity in importUnplaced, raw, with its store and reason, and counts it', async () => {
    const b = await build({ text: JSON.stringify([{ key: 'a' }, { nokey: true }]) });
    await b.mig.whenReady('timezone');
    expect(await b.fake.countDocuments()).toBe(1);
    const rows = await b.connection.model(UNPLACED_MODEL).find().lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ store: 'timezone', reason: 'no usable key', entry: { nokey: true } });
    expect(await row(b)).toMatchObject({ imported: 1, unplaced: 1 });
  });
});

describe('MigrationService retries a failed import while Mongo stays connected', () => {
  const failedCopy = (reason: string) =>
    `database unavailable — the timezone import failed (${reason}) and is retried on its own; the server log has the cause`;

  it('a file that cannot be read is retried on a timer, with no reconnect and no restart, and the 503 names the cause but not the path', async () => {
    const b = await build({ asDir: true, badRule: 'empty' });
    await b.connection.asPromise();
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(false);
    const res = await request(b.app.getHttpServer()).get('/api/gated');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: failedCopy('its file could not be read') });
    expect(res.body.error).not.toContain(b.dir);

    // Fixed while Mongo stays connected: no `connected` event will come, so only the retry can open the store. The first retry is 2 s after the failure.
    rmSync(b.file, { recursive: true });
    writeFileSync(b.file, '[{"key":"a","value":1}]');
    await until(() => b.mig.isReady('timezone'), 8_000);
    expect(await row(b)).toMatchObject({ status: 'imported', imported: 1 });
    expect((await request(b.app.getHttpServer()).get('/api/gated')).status).toBe(200);
  }, 15_000);

  // Skipped as root, where a mode-000 directory is still searchable and the file simply imports.
  (process.getuid?.() === 0 ? it.skip : it)(
    'a file whose directory cannot be searched (EACCES) is not a missing file: nothing is recorded, and it imports once the directory is readable',
    async () => {
      const b = await build({ locked: true });
      await b.connection.asPromise();
      await b.mig.run();
      // `existsSync` says false for EACCES too: recording `none` here would open the store empty and never read the real file, even after a fix.
      expect(await row(b)).toBeNull();
      expect(b.mig.isReady('timezone')).toBe(false);
      expect((await request(b.app.getHttpServer()).get('/api/gated')).body).toEqual({ error: failedCopy('its file could not be read') });
      expect(b.write).not.toHaveBeenCalled();

      chmodSync(b.dir, 0o700);
      await until(() => b.mig.isReady('timezone'), 8_000);
      expect(await row(b)).toMatchObject({ status: 'imported', imported: 2 });
    },
    15_000
  );

  it("a refused store that later fails another way answers that failure, not the stale refusal, and the retry timer picks it up", async () => {
    const delay = jest.spyOn(MigrationService.prototype as unknown as { retryDelayMs(attempt: number): number }, 'retryDelayMs').mockReturnValue(20);
    try {
      const b = await build({ text: '{ not json', badRule: 'refuse' });
      await b.connection.asPromise();
      await b.mig.run();
      expect((await request(b.app.getHttpServer()).get('/api/gated')).body.error).toContain('fix the file and restart');

      // The file is now unreadable, and a later pass (as a reconnect's would) meets it: the refusal no longer describes the store.
      rmSync(b.file);
      mkdirSync(b.file);
      await b.mig.run();
      expect((await request(b.app.getHttpServer()).get('/api/gated')).body).toEqual({ error: failedCopy('its file could not be read') });

      // No longer refused, so the retry timer re-reads it: a good file opens the store with no `run()` from here.
      rmSync(b.file, { recursive: true });
      writeFileSync(b.file, '[{"key":"a"}]');
      await until(() => b.mig.isReady('timezone'), 8_000);
      expect(await row(b)).toMatchObject({ status: 'imported', imported: 1 });
    } finally {
      delay.mockRestore();
    }
  });

  it('a write the database refuses is retried on a backoff that never overlaps a pass, stops on module destroy, and the 503 hides the raw error', async () => {
    const delay = jest.spyOn(MigrationService.prototype as unknown as { retryDelayMs(attempt: number): number }, 'retryDelayMs').mockReturnValue(20);
    let active = 0;
    let most = 0;
    const proto = MigrationService.prototype as unknown as { pass(): Promise<void> };
    const pass = proto.pass;
    const overlap = jest.spyOn(proto, 'pass').mockImplementation(async function (this: unknown) {
      most = Math.max(most, ++active);
      try {
        return await pass.call(this);
      } finally {
        active--;
      }
    });
    try {
      const writeError = { message: "key '$where' must not start with '$'" as string | null };
      const b = await build({ writeError });
      await until(() => b.write.mock.calls.length >= 4, 8_000);
      expect(b.mig.isReady('timezone')).toBe(false);
      expect(most).toBe(1);
      const res = await request(b.app.getHttpServer()).get('/api/gated');
      expect(res.body).toEqual({ error: failedCopy('the database refused its write') });
      // The backoff's attempt number grows with each consecutive failure.
      const attempts = delay.mock.calls.map(([n]) => n);
      expect(attempts.slice(0, 3)).toEqual([0, 1, 2]);

      // Module destroy clears the pending retry: no pass runs after the app is closed.
      await Promise.all(apps.splice(0).map((a) => a.close()));
      const settled = b.write.mock.calls.length;
      await new Promise((r) => setTimeout(r, 150));
      expect(b.write.mock.calls.length).toBe(settled);
    } finally {
      delay.mockRestore();
      overlap.mockRestore();
    }
  });

  it('a primary that steps down mid-import is an outage (plain copy), and is still retried: the connection never drops, so no `connected` event comes', async () => {
    const delay = jest.spyOn(MigrationService.prototype as unknown as { retryDelayMs(attempt: number): number }, 'retryDelayMs').mockReturnValue(20);
    try {
      const writeError = {
        message: 'PrimarySteppedDown' as string | null,
        make: () => new mongo.MongoServerError({ message: 'PrimarySteppedDown', code: 189, codeName: 'PrimarySteppedDown' })
      };
      const b = await build({ writeError });
      await until(() => b.write.mock.calls.length >= 2, 8_000);
      expect(b.mig.isReady('timezone')).toBe(false);
      expect((await request(b.app.getHttpServer()).get('/api/gated')).body).toEqual({ error: 'database unavailable' });
      writeError.message = null;
      await until(() => b.mig.isReady('timezone'), 8_000);
    } finally {
      delay.mockRestore();
    }
  });

  it('the backoff doubles from 2 s and is bounded at 5 minutes', () => {
    const mig = Object.create(MigrationService.prototype) as { retryDelayMs(attempt: number): number };
    expect([0, 1, 2, 3, 7, 8, 50].map((n) => mig.retryDelayMs(n))).toEqual([2_000, 4_000, 8_000, 16_000, 256_000, 300_000, 300_000]);
  });
});

describe('MigrationService repairs a ready store whose record vanished under a running server', () => {
  it('tier 2: the next connected pass re-imports the store from its migrated copy, and the store answers the copy', async () => {
    const b = await build({ text: JSON.stringify([{ key: 'a', value: 1 }]) });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    const copy = migratedCopy(b);
    await loseVolume(b);
    warn.mockClear();
    await withMongoDown(b.app, async () => undefined);
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await entries(b)).toEqual([['a', 1]]);
    expect(await row(b)).toMatchObject({ status: 'imported', from: copy });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('its import record is gone'))).toHaveLength(1);
  });

  it('tier 2: a document written after the loss is kept, and the copy is not imported over it', async () => {
    const b = await build({ text: JSON.stringify([{ key: 'a', value: 1 }]) });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    await loseVolume(b);
    await b.fake.create({ key: 'fresh', value: 2 });
    await withMongoDown(b.app, async () => undefined);
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await entries(b)).toEqual([['fresh', 2]]);
    expect(await row(b)).toMatchObject({ status: 'none' });
  });

  it('tier 1: memory is re-sent whole and recorded restored; the copy never replaces memory', async () => {
    const b = await build({ text: JSON.stringify([{ key: 'stale', value: 'copy' }]), tier1: {} });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    // Memory moved on since the import (the copy still says `stale`), as a tier-1 store's memory does.
    b.memory.splice(0, b.memory.length, { key: 'mem-1', value: 1 }, { key: 'mem-2', value: 2 });
    await loseVolume(b);
    await withMongoDown(b.app, async () => undefined);
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await entries(b)).toEqual([
      ['mem-1', 1],
      ['mem-2', 2]
    ]);
    expect(await row(b)).toMatchObject({ status: 'restored', from: null, unplaced: 0 });
    expect(b.memory.map((e) => e.key)).toEqual(['mem-1', 'mem-2']);
    expect(b.loads()).toBe(1);
  });

  it('tier 1: a resend that rejects records nothing, keeps the store ready, and is retried by the timer with no reconnect', async () => {
    const delay = jest.spyOn(MigrationService.prototype as unknown as { retryDelayMs(attempt: number): number }, 'retryDelayMs').mockReturnValue(20);
    try {
      const resyncError = { message: 'write concern timed out' as string | null };
      const b = await build({ tier1: { resyncError } });
      await b.mig.whenReady('timezone');
      await b.mig.run();
      await loseVolume(b);
      warn.mockClear();
      await withMongoDown(b.app, async () => undefined);
      await b.mig.run();
      expect(await row(b)).toBeNull();
      expect(b.mig.isReady('timezone')).toBe(true);
      // Retried on the timer: still failing, still one warning for the detection and one for the failure, not one per attempt.
      await new Promise((r) => setTimeout(r, 150));
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('its import record is gone'))).toHaveLength(1);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('resend after a lost volume failed'))).toHaveLength(1);

      resyncError.message = null;
      await until(async () => (await row(b)) !== null, 8_000);
      expect(await row(b)).toMatchObject({ status: 'restored' });
      expect(await entries(b)).toEqual([
        ['a', 1],
        ['b', 2]
      ]);
    } finally {
      delay.mockRestore();
    }
  });

  it('tier 2: not ready while the indexes rebuild, then ready with the copy imported', async () => {
    const b = await build({ text: JSON.stringify([{ key: 'a', value: 1 }]) });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    const copy = migratedCopy(b);
    await loseVolume(b);
    const build2 = holdIndexBuild(b);
    await withMongoDown(b.app, async () => undefined);
    const pass = b.mig.run();
    try {
      await waitUntil(build2.started);
      expect(b.mig.isReady('timezone')).toBe(false);
    } finally {
      build2.release();
      await pass;
    }
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await entries(b)).toEqual([['a', 1]]);
    expect(await row(b)).toMatchObject({ status: 'imported', from: copy });
  });

  it('tier 2: a write attempted while the indexes rebuild is refused, so the copy is imported instead of skipped', async () => {
    const b = await build({ text: JSON.stringify([{ key: 'a', value: 'saved' }]) });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    const copy = migratedCopy(b);
    await loseVolume(b);
    // What every repository's write does: the gate, then the model. A default written past the gate is a document `importOne` would keep over the copy.
    const save = async (): Promise<void> => {
      b.mig.assertReady('timezone');
      await b.fake.create({ key: 'a', value: 'default' });
    };
    const build2 = holdIndexBuild(b);
    await withMongoDown(b.app, async () => undefined);
    const pass = b.mig.run();
    try {
      await waitUntil(build2.started);
      await expect(save()).rejects.toBeInstanceOf(DatabaseUnavailableError);
    } finally {
      build2.release();
      await pass;
    }
    expect(await entries(b)).toEqual([['a', 'saved']]);
    expect(await row(b)).toMatchObject({ status: 'imported', from: copy });
  });

  it('tier 1: memory is re-sent only after the indexes exist, and the store keeps serving meanwhile', async () => {
    const resyncs: string[][] = [];
    // `indexes()` on the dropped collection throws, and a throw here would fail the resend instead of recording that it came too early: read it as none.
    const indexNames = async (): Promise<string[]> => (await b.fake.collection.indexes().catch(() => [])).map((i) => String(i.name));
    const b = await build({ tier1: { onResync: async () => void resyncs.push(await indexNames()) } });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    await b.fake.collection.drop();
    await b.connection.model<MigrationDoc>(MIGRATION_MODEL).deleteMany({});
    const build2 = holdIndexBuild(b);
    await withMongoDown(b.app, async () => undefined);
    const pass = b.mig.run();
    try {
      await waitUntil(build2.started);
      expect(b.mig.isReady('timezone')).toBe(true);
      expect(resyncs).toEqual([]);
    } finally {
      build2.release();
      await pass;
    }
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0]).toContain('key_1');
    expect(await row(b)).toMatchObject({ status: 'restored' });
  });

  it('tier 2: an index build that fails after the detection leaves the store not ready, and the next pass imports the copy', async () => {
    const b = await build({ text: JSON.stringify([{ key: 'a', value: 1 }]) });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    const copy = migratedCopy(b);
    await loseVolume(b);
    // Failing for as long as it stands, not once: `run()` below joins the pass `connected` started and queues one more, which would heal a single failure.
    const broken = jest.spyOn(b.fake, 'createIndexes').mockRejectedValue(new Error('index build refused'));
    await withMongoDown(b.app, async () => undefined);
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(false);
    expect(() => b.mig.assertReady('timezone')).toThrow(/indexes could not be built/);
    expect(await row(b)).toBeNull();
    broken.mockRestore();
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await entries(b)).toEqual([['a', 1]]);
    expect(await row(b)).toMatchObject({ status: 'imported', from: copy });
  });

  it('tier 1: an index build that fails after the detection keeps the store serving, and the resend lands on the next pass with one detection line', async () => {
    const b = await build({ tier1: {} });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    await loseVolume(b);
    warn.mockClear();
    // Failing for as long as it stands, not once: `run()` below joins the pass `connected` started and queues one more, which would heal a single failure.
    const broken = jest.spyOn(b.fake, 'createIndexes').mockRejectedValue(new Error('index build refused'));
    await withMongoDown(b.app, async () => undefined);
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await row(b)).toBeNull();
    broken.mockRestore();
    await b.mig.run();
    expect(await row(b)).toMatchObject({ status: 'restored' });
    expect(await entries(b)).toEqual([
      ['a', 1],
      ['b', 2]
    ]);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('its import record is gone'))).toHaveLength(1);
  });

  it('tier 1: a resend that fails after an index build failed is still logged, once', async () => {
    const resyncError = { message: null as string | null };
    const b = await build({ tier1: { resyncError } });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    await loseVolume(b);
    const broken = jest.spyOn(b.fake, 'createIndexes').mockRejectedValue(new Error('index build refused'));
    await withMongoDown(b.app, async () => undefined);
    await b.mig.run();
    broken.mockRestore();
    resyncError.message = 'write concern timed out';
    warn.mockClear();
    await b.mig.run();
    await b.mig.run();
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('resend after a lost volume failed'))).toHaveLength(1);
  });

  it('register refuses a store that has load() but no resync()', async () => {
    const b = await build();
    const importer: StoreImporter = {
      store: 'watchdog',
      file: () => b.file,
      badRule: 'empty',
      parse: () => ({ ok: true, raw: [] }),
      write: async () => ({ imported: 0, unplaced: 0 }),
      load: async () => undefined,
      models: () => []
    };
    expect(() => b.mig.register(importer)).toThrow("store 'watchdog' has load() but no resync()");
  });
});

/** #879: the one read that finds a lost volume can itself fail, and nothing else in the pass notices. */
describe('MigrationService retries a detection that could not read the records', () => {
  /** An error the retry may not mistake for an outage: the server answered, and said no. */
  const refused = () => new mongo.MongoServerError({ message: 'Executor error during find command', code: 96, codeName: 'OperationFailed' });
  type Svc = { retryDelayMs(attempt: number): number; retryTimer: NodeJS.Timeout | undefined };
  let delay: jest.SpyInstance<number, [number]>;
  beforeEach(() => {
    delay = jest.spyOn(MigrationService.prototype as unknown as Svc, 'retryDelayMs').mockReturnValue(20);
  });
  afterEach(() => {
    delay.mockRestore();
  });
  const timer = (b: Built) => (b.mig as unknown as Svc).retryTimer;

  /** Boots the store ready with every pass settled, then makes the next `times` reads of `migrations` fail and counts the `connected` events from there. */
  async function readyThenUnreadable(opts: BuildOpts, times: number): Promise<{ b: Built; find: jest.SpyInstance; connected: () => number }> {
    const b = await build(opts);
    await b.mig.whenReady('timezone');
    await b.mig.run();
    delay.mockClear();
    let connected = 0;
    b.connection.on('connected', () => connected++);
    const find = jest.spyOn(b.connection.model<MigrationDoc>(MIGRATION_MODEL), 'find');
    for (let i = 0; i < times; i++) {
      find.mockImplementationOnce(() => {
        throw refused();
      });
    }
    return { b, find, connected: () => connected };
  }

  it('tier 2: the first read of the records fails, a retry is armed, and it imports the lost store again with no second connected event', async () => {
    const { b, connected } = await readyThenUnreadable({ text: JSON.stringify([{ key: 'a', value: 1 }]) }, 1);
    const copy = migratedCopy(b);
    await loseVolume(b);
    await withMongoDown(b.app, async () => undefined);
    await until(async () => (await row(b)) !== null && b.mig.isReady('timezone'), 8_000);
    expect(delay).toHaveBeenCalledTimes(1);
    expect(await entries(b)).toEqual([['a', 1]]);
    expect(await row(b)).toMatchObject({ status: 'imported', from: copy });
    expect(connected()).toBe(1);
  });

  it('tier 1: the first read of the records fails, a retry is armed, and it re-sends memory with no second connected event', async () => {
    const { b, connected } = await readyThenUnreadable({ tier1: {} }, 1);
    await loseVolume(b);
    await withMongoDown(b.app, async () => undefined);
    await until(async () => (await row(b)) !== null, 8_000);
    expect(delay).toHaveBeenCalledTimes(1);
    expect(await entries(b)).toEqual([
      ['a', 1],
      ['b', 2]
    ]);
    expect(await row(b)).toMatchObject({ status: 'restored' });
    expect(connected()).toBe(1);
  });

  it('an outage error counts too: the connection never drops, so no connected event would bring the next read', async () => {
    const { b, find } = await readyThenUnreadable({ text: JSON.stringify([{ key: 'a', value: 1 }]) }, 0);
    find.mockImplementationOnce(() => {
      throw new mongo.MongoServerError({ message: 'PrimarySteppedDown', code: 189, codeName: 'PrimarySteppedDown' });
    });
    await loseVolume(b);
    await b.mig.run();
    expect(delay).toHaveBeenCalledTimes(1);
    await until(async () => (await row(b)) !== null, 8_000);
    expect(await entries(b)).toEqual([['a', 1]]);
  });

  it('a second failed read waits longer, and a read that succeeds leaves no timer and starts the count again', async () => {
    const { b, find } = await readyThenUnreadable({}, 2);
    await b.mig.run();
    await until(() => find.mock.calls.length >= 3, 8_000);
    await b.mig.settled();
    expect(delay.mock.calls.map(([attempt]) => attempt)).toEqual([0, 1]);
    expect(timer(b)).toBeUndefined();
    find.mockImplementationOnce(() => {
      throw refused();
    });
    await b.mig.run();
    expect(delay.mock.calls.map(([attempt]) => attempt)).toEqual([0, 1, 0]);
  });

  it('no record is missing when the retry reads them: no store is closed, imported or re-sent', async () => {
    const onResync = jest.fn(async () => undefined);
    const { b, find } = await readyThenUnreadable({ tier1: { onResync } }, 1);
    const before = await row(b);
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(true);
    await until(() => find.mock.calls.length >= 2, 8_000);
    await b.mig.settled();
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(onResync).not.toHaveBeenCalled();
    expect(b.write).toHaveBeenCalledTimes(1);
    expect(b.loads()).toBe(1);
    expect(await row(b)).toEqual(before);
    expect(timer(b)).toBeUndefined();
  });

  it('an index build that ran out of time with every store ready is retried: no store carries that failure and the connection never dropped', async () => {
    const { b } = await readyThenUnreadable({}, 0);
    await b.fake.collection.dropIndex('key_1');
    jest.spyOn(b.fake, 'createIndexes').mockRejectedValueOnce(new mongo.MongoNetworkTimeoutError('connection 1 to 127.0.0.1:27017 timed out'));
    await b.mig.run();
    expect(delay).toHaveBeenCalledTimes(1);
    await until(async () => (await b.fake.collection.indexes()).some((i) => i.name === 'key_1'), 8_000);
  });
});

/**
 * #879: the general limit on every operation (`socketTimeoutMS`) is for a request that somebody waits on. Building an index and importing a file may take longer
 * on a healthy Mongo. An index build carries a limit of its own, and whether that limit ARRIVES at the driver is what its case asks, by making the general one
 * shorter than the work: Mongoose drops an option it does not know without a word. An import has the general limit for each write and a longer one for the whole.
 */
describe('MigrationService work outlives the general operation limit', () => {
  const GENERAL_MS = 1_000;
  const SLOW_MS = 1_500;
  /** Under the general limit alone, over it for the three writes of the import together. */
  const SLOW_WRITE_MS = 600;

  /** Boots through a proxy that holds every `command` for `ms`, by default longer than the general limit allows, and returns once the boot's passes are done. */
  async function bootSlow(commands: string[], ms = SLOW_MS): Promise<{ b: Built; proxy: MongoProxy; undo: () => Promise<void> }> {
    const proxy = await mongoProxy(freshUrl());
    for (const command of commands) proxy.slow(command, ms);
    const restoreLimit = setGeneralLimit(GENERAL_MS);
    const undo = async (): Promise<void> => {
      restoreLimit();
      // The app before the proxy: closing a client whose server is already gone waits for nothing useful.
      await Promise.all(apps.splice(0).map((a) => a.close()));
      await proxy.close();
    };
    try {
      const b = await build({ url: proxy.url, text: JSON.stringify([{ key: 'a', value: 1 }, { value: 'no key' }]) });
      await b.connection.asPromise();
      await b.mig.run();
      return { b, proxy, undo };
    } catch (err) {
      await undo();
      throw err;
    }
  }

  it('the general limit does cut an ordinary operation off, so the cases below prove something', async () => {
    const { b, proxy, undo } = await bootSlow([]);
    try {
      proxy.slow('find', SLOW_MS);
      await expect(b.fake.findOne().lean().exec()).rejects.toBeInstanceOf(mongo.MongoNetworkTimeoutError);
    } finally {
      await undo();
    }
  }, 30_000);

  it('an index build that takes longer than the general limit finishes, and the store opens', async () => {
    const { b, proxy, undo } = await bootSlow(['createIndexes']);
    try {
      expect(proxy.slowed('createIndexes')).toBeGreaterThan(0);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('index build failed'))).toEqual([]);
      expect(b.mig.isReady('timezone')).toBe(true);
      expect((await b.fake.collection.indexes()).map((i) => i.name)).toContain('key_1');
    } finally {
      await undo();
    }
  }, 60_000);

  it('an import that takes longer than the general limit finishes, its unplaced rows included', async () => {
    const { b, proxy, undo } = await bootSlow(['update', 'insert'], SLOW_WRITE_MS);
    try {
      expect((proxy.slowed('update') + proxy.slowed('insert')) * SLOW_WRITE_MS).toBeGreaterThan(GENERAL_MS);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('import did not finish'))).toEqual([]);
      expect(b.mig.isReady('timezone')).toBe(true);
      expect(await entries(b)).toEqual([['a', 1]]);
      expect(await row(b)).toMatchObject({ status: 'imported', imported: 1, unplaced: 1 });
      expect(await b.connection.model(UNPLACED_MODEL).countDocuments({ store: 'timezone' })).toBe(1);
    } finally {
      await undo();
    }
  }, 60_000);

  it('a resend is handed the same longer limit', async () => {
    const onResync = jest.fn(async (_timeoutMS?: number) => undefined);
    const b = await build({ tier1: { onResync } });
    await b.mig.whenReady('timezone');
    await b.mig.run();
    await loseVolume(b);
    await b.mig.run();
    expect(onResync).toHaveBeenCalledWith(MIGRATION_TIMEOUT_MS);
    expect(MIGRATION_TIMEOUT_MS).toBe(60_000);
  });
});

describe('MigrationService gate', () => {
  it("assertReady throws DatabaseUnavailableError('database unavailable') before the import ran; whenReady resolves after it", async () => {
    const b = await build();
    // `app.init()` does not await the import, and a lazy connection is not up yet: the gate is closed until the first pass finishes.
    expect(b.mig.isReady('timezone')).toBe(false);
    expect(() => b.mig.assertReady('timezone')).toThrow(new DatabaseUnavailableError('database unavailable'));
    const res = await request(b.app.getHttpServer()).get('/api/gated');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'database unavailable' });
    await b.mig.whenReady('timezone');
    expect(b.mig.isReady('timezone')).toBe(true);
    expect((await request(b.app.getHttpServer()).get('/api/gated')).status).toBe(200);
  });

  // A refused store stays not-ready for the life of the process, and `GET /api/jira/issue/:key` asks `whenReady` on every request: a resolver per call
  // grew without bound, so every caller shares the store's one promise.
  it('whenReady on a store that is not ready hands every caller the same promise, settles it once the store opens, and starts afresh after', async () => {
    const b = await build({ text: '{ not json', badRule: 'refuse' });
    await b.connection.asPromise();
    await b.mig.run();
    expect(b.mig.isReady('timezone')).toBe(false);
    const first = b.mig.whenReady('timezone');
    for (let i = 0; i < 50; i++) expect(b.mig.whenReady('timezone')).toBe(first);
    writeFileSync(b.file, '[{"key":"a"}]');
    await b.mig.run();
    await expect(first).resolves.toBeUndefined();
    expect(b.mig.whenReady('timezone')).not.toBe(first);
    await expect(b.mig.whenReady('timezone')).resolves.toBeUndefined();
  });

  it('seedStore goes through the importer, and resetStore leaves the store ready and empty', async () => {
    const b = await build({ text: null });
    await b.mig.whenReady('timezone');
    await seedStore(b.app, 'timezone', [{ key: 'seeded', value: 9 }]);
    expect((await b.fake.find().lean()).map((d) => d.key)).toEqual(['seeded']);
    expect(await row(b)).toMatchObject({ status: 'imported', from: null, imported: 1 });
    await resetStore(b.app, 'timezone');
    expect(b.mig.isReady('timezone')).toBe(true);
    expect(await b.fake.countDocuments()).toBe(0);
    expect(await row(b)).toMatchObject({ status: 'none' });
  });
});

describe('MigrationService indexes', () => {
  it("on a normal boot, the importer's unique index exists before the first request", async () => {
    const b = await build();
    await b.mig.whenReady('timezone');
    const names = (await b.fake.collection.indexes()).map((i) => i.name);
    expect(names).toContain('key_1');
    await expect(b.fake.create({ key: 'a' })).rejects.toThrow(/duplicate key/);
  });

  it('a connected event after a reopen rebuilds a missing index, and a duplicate insert then fails', async () => {
    const b = await build();
    await b.mig.whenReady('timezone');
    await b.mig.run(); // a `connected` event during the boot pass queues one more pass; let it finish so it cannot rebuild what is dropped next
    await b.fake.collection.dropIndex('key_1');
    await withMongoDown(b.app, async () => undefined);
    // `connected` fires inside `openUri`, so the pass it starts is already running here; joining it makes "the index is rebuilt" a settled fact (a listing
    // taken mid-build shows the index before it enforces anything).
    await b.mig.run();
    expect((await b.fake.collection.indexes()).map((i) => i.name)).toContain('key_1');
    await expect(b.fake.create({ key: 'a' })).rejects.toThrow(/duplicate key/);
  });
});

describe('MigrationService resumes on reconnect', () => {
  it('a boot against an unreachable Mongo has every store not ready, then imports and builds indexes with no restart once DbStateService reopens it', async () => {
    const good = freshUrl();
    const b = await build({ url: UNREACHABLE });
    await b.mig.run(); // not connected: returns at once, imports nothing
    expect(b.mig.isReady('timezone')).toBe(false);
    expect(() => b.mig.assertReady('timezone')).toThrow(DatabaseUnavailableError);
    expect(existsSync(b.file)).toBe(true);

    // DbStateService re-reads BM_MONGO_URL when its retry fires; pointing it at the test Mongo stands in for "Mongo came up".
    process.env.BM_MONGO_URL = good;
    await Promise.race([b.mig.whenReady('timezone'), new Promise((_r, rej) => setTimeout(() => rej(new Error('never became ready')), 10_000))]);
    expect(await b.fake.countDocuments()).toBe(2);
    expect((await b.fake.collection.indexes()).map((i) => i.name)).toContain('key_1');
    expect(existsSync(b.file)).toBe(false);
  }, 20_000);
});

describe('isDriverUnavailable against a real Mongoose call', () => {
  it('maps a model call on a closed connection to DatabaseUnavailableError', async () => {
    const b = await build({ text: null });
    await b.mig.whenReady('timezone');
    await withMongoDown(b.app, async () => {
      await expect(asUnavailable(() => b.fake.find().lean().exec())).rejects.toBeInstanceOf(DatabaseUnavailableError);
      await expect(asUnavailable(() => b.fake.updateOne({ key: 'a' }, { $set: { value: 1 } }, { upsert: true }).exec())).rejects.toBeInstanceOf(
        DatabaseUnavailableError
      );
    });
  });
});
