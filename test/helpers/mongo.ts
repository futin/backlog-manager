import { getConnectionToken } from '@nestjs/mongoose';
import type { INestApplication } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import type { Connection } from 'mongoose';

import { MigrationService } from '../../server/src/database/migration.service';
import { MONGO_CONNECT_OPTIONS } from '../../server/src/database/mongo-url.util';
import type { StoreName } from '../../server/src/database/store-importer';

/**
 * This suite file's own database on the run's replica set. `test/helpers/env.ts` computed it once for the file and put it in `BM_MONGO_URL`, so reading it back
 * is stable: every app one suite builds — and `withMongoDown`'s reopen — lands in the same database.
 */
export function testMongoUrl(): string {
  const url = process.env.BM_MONGO_URL;
  if (!url) throw new Error('BM_MONGO_URL is not set — test/helpers/env.ts did not run, or global-setup did not start the test Mongo');
  return url;
}

/**
 * "Mongo is down, then back" for ONE app: closes this app's own Mongoose connection, runs `fn`, then reopens it on `testMongoUrl()` and waits for `connected`
 * — also when `fn` throws. It is the only such mechanism in the suite, on purpose: the memory server is shared by every jest worker, so a suite that stopped it
 * would take every concurrent suite down with it. A closed connection answers exactly as an unreachable one does (`readyState` 0, `bufferCommands: false`).
 */
export async function withMongoDown<T>(app: INestApplication, fn: () => Promise<T>): Promise<T> {
  const connection = app.get<Connection>(getConnectionToken());
  await connection.close();
  try {
    return await fn();
  } finally {
    await connection.openUri(testMongoUrl(), MONGO_CONNECT_OPTIONS);
    // `openUri` resolves on `connected`; asserted rather than assumed, because a suite that carries on against a half-open connection fails somewhere else.
    if (connection.readyState !== 1) throw new Error('withMongoDown: connection did not come back');
  }
}

/** Both a running app and a bare `TestingModule` can hand out the service; neither needs the other's surface. */
type Ctx = Pick<INestApplication | TestingModule, 'get'>;

/**
 * Seeds a store through the SAME importer a real file goes through (`MigrationService.importFromValue`), so a seeded document is one the importer would have
 * written. It replaces a suite's old "write `BM_*_FILE` before boot". Needs a Nest context: a bare `Connection` has no `MigrationService`.
 */
export async function seedStore(app: Ctx, store: StoreName, raw: unknown): Promise<void> {
  await app.get(MigrationService).importFromValue(store, raw);
}

/** Drops the store's documents and its `migrations` row, empties its memory and re-runs its import, so it is ready again on a clean slate. */
export async function resetStore(app: Ctx, store: StoreName): Promise<void> {
  await app.get(MigrationService).reset(store);
}

/**
 * A fresh app's store, ready and in a known state: waits for the connection and one import pass, empties the store (a suite file's cases share one database, and
 * the previous case's document is still there), then seeds `raw` when given. For a suite whose cases boot a whole `AppModule` per case and used to write a store's
 * file before boot — the file is never read again once the first import is recorded, so the seed goes through the importer instead.
 */
export async function readyStore(app: INestApplication, store: StoreName, raw?: unknown): Promise<void> {
  await app.get<Connection>(getConnectionToken()).asPromise();
  await app.get(MigrationService).run();
  await resetStore(app, store);
  if (raw !== undefined) await seedStore(app, store, raw);
}
