import { getConnectionToken } from '@nestjs/mongoose';
import type { INestApplication } from '@nestjs/common';
import type { Connection } from 'mongoose';

import { MONGO_CONNECT_OPTIONS } from '../../server/src/database/mongo-url.util';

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
