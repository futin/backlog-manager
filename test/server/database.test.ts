import { Controller, Get } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { InjectConnection, getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { mongo } from 'mongoose';
import type { Connection } from 'mongoose';
import request from 'supertest';

import { DatabaseModule } from '../../server/src/database/database.module';
import { DatabaseUnavailableError, asUnavailable, isDriverUnavailable } from '../../server/src/database/database-unavailable.error';
import { DEFAULT_MONGO_URL, mongoUrl } from '../../server/src/database/mongo-url.util';
import { HealthController } from '../../server/src/health/health.controller';
import { listenLoopback } from '../helpers/app';
import { testMongoUrl, withMongoDown } from '../helpers/mongo';
import { mongoProxy } from '../helpers/mongo-proxy';
import type { MongoProxy } from '../helpers/mongo-proxy';

/** A route that does nothing but let the error propagate — the filter, not the route, owns the 503. */
@Controller('api/boom')
class BoomController {
  @Get()
  boom(): never {
    throw new DatabaseUnavailableError();
  }
}

/** A route on top of a real read, as every store's route is. */
@Controller('api/read')
class ReadController {
  constructor(@InjectConnection() private readonly connection: Connection) {}
  @Get()
  async read(): Promise<{ found: boolean }> {
    return { found: (await asUnavailable(() => this.connection.collection('silent').findOne({}))) !== null };
  }
}

async function build(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule],
    controllers: [HealthController, BoomController, ReadController]
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  return app;
}

describe('mongoUrl', () => {
  it('defaults to the compose mongo service on its loopback-published port', () => {
    expect(mongoUrl({})).toBe('mongodb://127.0.0.1:27018/backlog-manager?replicaSet=rs0&directConnection=true');
    expect(DEFAULT_MONGO_URL).toBe(mongoUrl({}));
  });

  it('takes BM_MONGO_URL when set, and treats a blank value as unset', () => {
    expect(mongoUrl({ BM_MONGO_URL: 'mongodb://x:1/y' })).toBe('mongodb://x:1/y');
    expect(mongoUrl({ BM_MONGO_URL: '  ' })).toBe(DEFAULT_MONGO_URL);
  });
});

describe('asUnavailable', () => {
  it('turns a driver server-selection failure into DatabaseUnavailableError', async () => {
    const failure = new mongo.MongoServerSelectionError('no server', {} as never);
    await expect(asUnavailable(() => Promise.reject(failure))).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });

  it('turns a Mongoose "not connected, buffering is off" refusal into DatabaseUnavailableError', async () => {
    const refusal = new Error('Cannot call `items.find()` before initial connection is complete if `bufferCommands = false`.');
    Object.setPrototypeOf(refusal, (await import('mongoose')).MongooseError.prototype);
    await expect(asUnavailable(() => Promise.reject(refusal))).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });

  // The server's own "not now" answers: a primary stepping down or shutting down refuses the op it was handed. The driver retries once and usually ends in
  // server selection, but one that surfaces is still an outage, never a 500.
  it.each([
    [11600, 'InterruptedAtShutdown'],
    [91, 'ShutdownInProgress'],
    [10107, 'NotWritablePrimary'],
    [189, 'PrimarySteppedDown'],
    [13435, 'NotPrimaryNoSecondaryOk'],
    [11602, 'InterruptedDueToReplStateChange'],
    [13436, 'NotPrimaryOrSecondary']
  ])('turns a server state-change refusal (%i %s) into DatabaseUnavailableError', async (code, codeName) => {
    const refusal = new mongo.MongoServerError({ message: codeName, code, codeName });
    await expect(asUnavailable(() => Promise.reject(refusal))).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });

  it('counts an operation that ran out of time as unavailable (#879)', async () => {
    const late = new mongo.MongoNetworkTimeoutError('connection 1 to 127.0.0.1:27017 timed out');
    expect(isDriverUnavailable(late)).toBe(true);
    await expect(asUnavailable(() => Promise.reject(late))).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });

  // The driver does not export this class, so it is known by name alone; the silent-proxy case below meets the real one.
  it('counts the retry that got no pooled connection as unavailable, and no other driver error', () => {
    const named = (name: string) => Object.defineProperty(new mongo.MongoDriverError('Timed out while checking out a connection'), 'name', { value: name });
    expect(isDriverUnavailable(named('MongoWaitQueueTimeoutError'))).toBe(true);
    expect(isDriverUnavailable(named('MongoDriverError'))).toBe(false);
  });

  // The driver wraps whatever ended a bulk write in a `MongoBulkWriteError`, so the outage is one level down there and the outer class says nothing.
  it('looks inside a bulk write error: an outage in it is an outage, a duplicate key in it is not', async () => {
    const wrap = (cause: Error) => new mongo.MongoBulkWriteError(cause as never, {} as never);
    expect(isDriverUnavailable(wrap(new mongo.MongoNetworkTimeoutError('timed out')))).toBe(true);
    expect(isDriverUnavailable(wrap(new mongo.MongoServerError({ message: 'E11000 duplicate key', code: 11000 })))).toBe(false);
  });

  it('passes any other server error through unchanged: a duplicate key is the query, not the connection', async () => {
    const dup = new mongo.MongoServerError({ message: 'E11000 duplicate key', code: 11000, codeName: 'DuplicateKey' });
    await expect(asUnavailable(() => Promise.reject(dup))).rejects.toBe(dup);
  });

  it('passes any other error through unchanged', async () => {
    const bug = new TypeError('a bug');
    await expect(asUnavailable(() => Promise.reject(bug))).rejects.toBe(bug);
  });

  it('returns the operation\'s value when nothing fails', async () => {
    await expect(asUnavailable(() => Promise.resolve(7))).resolves.toBe(7);
  });
});

describe('with the test Mongo up', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await build();
    // `lazyConnection`: `app.init()` returns with the first connect still in flight, so a health check could otherwise answer `unavailable` on a loaded
    // worker. Awaited here, not in `build`, which the unreachable-at-boot cases below share.
    await app.get<Connection>(getConnectionToken()).asPromise();
  });
  afterAll(async () => {
    await app.close();
  });

  it('answers 503 { error } for a route that throws DatabaseUnavailableError', async () => {
    const res = await request(app.getHttpServer()).get('/api/boom');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'database unavailable' });
  });

  it('reports db: connected on /api/health', async () => {
    const res = await request(app.getHttpServer()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, db: 'connected' });
    expect(typeof res.body.bootedAt).toBe('string');
  });

  it('reports unavailable inside withMongoDown and connected after, and reopens when fn throws', async () => {
    const health = async (): Promise<string> => (await request(app.getHttpServer()).get('/api/health')).body.db;

    await expect(withMongoDown(app, health)).resolves.toBe('unavailable');
    await expect(health()).resolves.toBe('connected');

    await expect(
      withMongoDown(app, () => {
        throw new Error('fn failed');
      })
    ).rejects.toThrow('fn failed');
    await expect(health()).resolves.toBe('connected');
  });

  it('keeps one database per suite file', () => {
    expect(testMongoUrl()).toBe(process.env.BM_MONGO_URL);
    expect(testMongoUrl()).toBe(testMongoUrl());
  });
});

describe('with Mongo unreachable at boot', () => {
  const saved = process.env.BM_MONGO_URL;
  let app: INestApplication;
  beforeAll(() => {
    process.env.BM_MONGO_URL = 'mongodb://127.0.0.1:1/x?directConnection=true';
  });
  afterAll(async () => {
    await app?.close();
    process.env.BM_MONGO_URL = saved;
  });

  it('still boots, and /api/health answers db: unavailable inside 3 seconds', async () => {
    const started = Date.now();
    app = await build();
    const res = await request(app.getHttpServer()).get('/api/health');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, db: 'unavailable' });
  });

  it('keeps retrying in the background and connects once the database is reachable (a failed first attempt is never retried by Mongoose itself)', async () => {
    // The retry re-reads BM_MONGO_URL when it fires, so pointing it at the real test Mongo stands in for "Mongo came up".
    process.env.BM_MONGO_URL = saved;
    const deadline = Date.now() + 8000;
    let db = 'unavailable';
    while (db !== 'connected' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      db = (await request(app.getHttpServer()).get('/api/health')).body.db;
    }
    expect(db).toBe('connected');
  }, 15_000);
});

describe('with a Mongo that is connected and answers nothing (#879)', () => {
  const saved = process.env.BM_MONGO_URL;
  let app: INestApplication;
  let proxy: MongoProxy;
  beforeAll(async () => {
    proxy = await mongoProxy(testMongoUrl());
    process.env.BM_MONGO_URL = proxy.url;
    app = await build();
    await app.get<Connection>(getConnectionToken()).asPromise();
  });
  afterAll(async () => {
    proxy.resume();
    await app.close();
    await proxy.close();
    process.env.BM_MONGO_URL = saved;
  });

  it('through a silent proxy, a read, a write and a bulk write end as DatabaseUnavailableError and a route on top answers 503, all in under 8 seconds', async () => {
    const connection = app.get<Connection>(getConnectionToken());
    const read = () => asUnavailable(() => connection.collection('silent').findOne({}));
    const update = { filter: { n: 1 }, update: { $set: { n: 1 } } };
    const write = () => asUnavailable(() => connection.collection('silent').updateOne(update.filter, update.update));
    const bulk = () => asUnavailable(() => connection.collection('silent').bulkWrite([{ updateOne: update }]));
    // The proxy forwards: the pool holds a live connection, so what goes quiet below is an operation, not a connect.
    expect(await read()).toBeNull();
    proxy.silence();
    const started = Date.now();
    const [route, ...direct] = await Promise.all([
      request(app.getHttpServer()).get('/api/read'),
      ...[read(), write(), bulk()].map((op) => op.then(() => 'answered', (e: unknown) => e))
    ]);
    expect(Date.now() - started).toBeLessThan(8_000);
    for (const outcome of direct) expect(outcome).toBeInstanceOf(DatabaseUnavailableError);
    expect(route.status).toBe(503);
    expect(route.body).toEqual({ error: 'database unavailable' });
  }, 60_000);
});
