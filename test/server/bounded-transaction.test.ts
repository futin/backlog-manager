import mongoose, { mongo } from 'mongoose';
import type { Connection } from 'mongoose';

import { boundedTransaction } from '../../server/src/database/bounded-transaction.util';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { MONGO_CONNECT_OPTIONS } from '../../server/src/database/mongo-url.util';
import { testMongoUrl } from '../helpers/mongo';
import { mongoProxy, setGeneralLimit } from '../helpers/mongo-proxy';
import type { MongoProxy } from '../helpers/mongo-proxy';

/**
 * The driver repeats a transaction for up to 120 seconds while its error is one a retry could cure, and an operation that ran out of time is one. So the cases
 * that matter here ask how LONG a failure takes, against a Mongo that is only slow; `database.test.ts` holds the silent one.
 */
const GENERAL_MS = 300;
const SLOW_MS = 600;
const LIMIT_MS = 1_000;

let proxy: MongoProxy;
let conn: Connection;
let undo: () => void;

beforeEach(async () => {
  proxy = await mongoProxy(testMongoUrl());
  undo = setGeneralLimit(GENERAL_MS);
  conn = await mongoose.createConnection(proxy.url, MONGO_CONNECT_OPTIONS).asPromise();
  await conn.collection('tx').deleteMany({});
  await conn.collection('tx').insertOne({ _id: 'a' as never, n: 0 });
});
afterEach(async () => {
  undo();
  await conn.close();
  await proxy.close();
});

const bump = (session: mongoose.ClientSession) => conn.collection('tx').updateOne({ _id: 'a' as never }, { $inc: { n: 1 } }, { session });
const stored = async (): Promise<unknown> => (await conn.collection('tx').findOne({ _id: 'a' as never }))?.n;
/** An error the driver answers with another attempt, as a WriteConflict is. */
const transient = (): Error => new mongo.MongoServerError({ message: 'WriteConflict', code: 112, errorLabels: ['TransientTransactionError'] });

describe('boundedTransaction', () => {
  it('commits what the callback wrote', async () => {
    await boundedTransaction(conn, LIMIT_MS, async (session) => void (await bump(session)));
    expect(await stored()).toBe(1);
  });

  it('passes the callback\'s own error through unchanged and writes nothing', async () => {
    const stale = new Error('stale');
    const run = boundedTransaction(conn, LIMIT_MS, async (session) => {
      await bump(session);
      throw stale;
    });
    await expect(run).rejects.toBe(stale);
    expect(await stored()).toBe(0);
  });

  it('retries a transient error, and only the last attempt lands', async () => {
    let attempts = 0;
    await boundedTransaction(conn, 10_000, async (session) => {
      await bump(session);
      if (++attempts < 3) throw transient();
    });
    expect(attempts).toBe(3);
    expect(await stored()).toBe(1);
  });

  it('starts no attempt after the limit: an error that stays transient ends as DatabaseUnavailableError', async () => {
    const started = Date.now();
    const run = boundedTransaction(conn, LIMIT_MS, async () => {
      throw transient();
    });
    await expect(run).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(LIMIT_MS - 50);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it.each([
    ['a write', 'update'],
    ['the commit', 'commitTransaction']
  ])('%s that never answers in time ends as DatabaseUnavailableError soon after the limit, not after the 120 seconds of the driver', async (_what, command) => {
    proxy.slow(command, SLOW_MS);
    const started = Date.now();
    await expect(boundedTransaction(conn, LIMIT_MS, async (session) => void (await bump(session)))).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(proxy.slowed(command)).toBeGreaterThan(1);
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});
