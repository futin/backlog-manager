import { gzipSync } from 'node:zlib';

import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { MigrationService } from '../../server/src/database/migration.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { resetStore } from '../helpers/mongo';
import { makeRegistry } from '../helpers/store';

/**
 * What a client of this app sees when Express's JSON parser refuses a body (#929). Nest registers `body-parser` in front of every route, before any guard, and
 * nothing here configures it, so its defaults are this API's behaviour and a lockfile bump can change them. `POST /api/settings/timezone` stands in for every
 * POST: it is the smallest one, and it answers with the value it parsed.
 *
 * Each refusal is followed by an ordinary request, because the failure that matters is not a wrong status. body-parser 2.3.0 (GHSA-27r3-jxmh-p828) answered a
 * gzip body with trailing bytes normally and only THEN threw, from a decompression stream nobody listened to any more: an uncaught exception, which ends the
 * server process. Under jest the process survives and the running test fails instead, so the follow-up request is also what keeps the test running while the
 * late error arrives.
 */
describe('a POST body the parser refuses', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(makeRegistry([])).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await app.get(MigrationService).whenReady('timezone');
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => resetStore(app, 'timezone'));

  const post = (body: string) => request(app.getHttpServer()).post('/api/settings/timezone').set('content-type', 'application/json').send(body);

  /** Bytes as they are: superagent would otherwise JSON-encode a Buffer sent under a JSON content type. */
  const postGzip = (body: Buffer) =>
    request(app.getHttpServer())
      .post('/api/settings/timezone')
      .set('content-type', 'application/json')
      .set('content-encoding', 'gzip')
      .serialize((raw) => raw as unknown as string)
      .send(body);

  const expectServing = async () => {
    const res = await post('{"timeZone":"Asia/Tokyo"}');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ timeZone: 'Asia/Tokyo' });
  };

  it('answers a normal JSON body, plain and gzipped', async () => {
    await expectServing();
    const res = await postGzip(gzipSync('{"timeZone":"Europe/Belgrade"}'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ timeZone: 'Europe/Belgrade' });
  });

  it('answers 400 to JSON that breaks off, and keeps serving', async () => {
    const res = await post('{"a":');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ statusCode: 400, error: 'Bad Request' });
    await expectServing();
  });

  it('answers 413 to a body over the default 100 KB, and keeps serving', async () => {
    const res = await post(JSON.stringify({ timeZone: 'UTC', pad: 'x'.repeat(100 * 1024) }));
    expect(res.status).toBe(413);
    await expectServing();
  });

  /*
   * Two shapes, because zlib treats them differently. A non-zero byte straight after the gzip member reads as the header of a second member and fails at once.
   * A NUL there ends the stream cleanly, so the body is parsed and answered while the rest of the request is still arriving — the shape that crashed 2.3.0.
   * The tail is long so that it arrives in more than one chunk; a short one is swallowed with the member.
   */
  it.each([
    ['garbage', Buffer.alloc(16, 'A')],
    ['a NUL and a long tail', Buffer.concat([Buffer.alloc(16), Buffer.alloc(300_000, 'A')])]
  ])('answers a gzip body followed by %s within a second, and keeps serving', async (_name, tail) => {
    const res = await postGzip(Buffer.concat([gzipSync('{"timeZone":"UTC"}'), tail])).timeout(1000);
    // A 4xx or the route's own answer: which one is zlib's and the parser's business, an answer at all is this app's.
    if (res.status === 200) expect(res.body).toEqual({ timeZone: 'UTC' });
    else expect(String(res.status)).toMatch(/^4\d\d$/);
    await expectServing();
  });
});
