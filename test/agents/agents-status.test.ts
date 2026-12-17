import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import type { AgentsConfig } from '../../server/src/agents/config.util';
import { DashboardStatusService } from '../../server/src/agents/dashboard-status.service';
import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { makeRegistry } from '../helpers/store';

const HEALTH = {
  ok: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto'
};
const MANAGEMENT = {
  projects: [
    { dirName: '-abs-alpha', name: 'alpha', path: '/abs/alpha', lastActiveMs: 1 },
    { dirName: '-abs-beta', name: 'beta', path: '/abs/beta', lastActiveMs: 2 },
    // A malformed entry must be dropped, not crash the map build.
    { name: 'nameless' }
  ]
};

/** Answers the dashboard's two GETs and counts what was asked for. */
function stubDashboard() {
  const calls: string[] = [];
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const payload = url.endsWith('/api/configs') ? MANAGEMENT : HEALTH;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) } as Response);
  }) as jest.Mock;
  return calls;
}

describe('GET /api/agents/status', () => {
  let app: INestApplication;
  const env = { ...process.env };
  // Captured once and handed back after every case, the way
  // test/agents/agents-dispatch.test.ts does it: a suite that leaves a mock on
  // global.fetch hands it to whatever runs next in the same worker, where a
  // case that forgot to stub passes on someone else's leftovers instead of
  // failing loudly on a real network call.
  const realFetch = global.fetch;

  beforeEach(async () => {
    process.env.BM_AGENTS = 'on';
    process.env.BM_AGENTS_URL = 'http://dash.test:4173';
    delete process.env.BM_AGENTS_TOKEN;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([]))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
  });

  afterEach(async () => {
    await app.close();
    process.env = { ...env };
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  it('reports the dashboard probe and the resolvable project paths', async () => {
    stubDashboard();
    const res = await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    expect(res.body).toEqual({
      enabled: true,
      reachable: true,
      remoteAnswer: true,
      spawnAvailable: true,
      spawnMaxPermission: 'auto',
      projectPaths: ['/abs/alpha', '/abs/beta']
    });
  });

  it('makes no request at all when BM_AGENTS is off', async () => {
    const calls = stubDashboard();
    process.env.BM_AGENTS = 'off';
    const res = await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    expect(calls).toEqual([]);
    expect(res.body).toEqual({
      enabled: false,
      reachable: false,
      remoteAnswer: false,
      spawnAvailable: false,
      spawnMaxPermission: null,
      projectPaths: []
    });
  });

  it('reports why it is unreachable instead of failing the request', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('connect ECONNREFUSED'))) as jest.Mock;
    const res = await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.reachable).toBe(false);
    expect(res.body.error).toContain('ECONNREFUSED');
  });

  it('keeps a good health read when the heavy project scan fails', async () => {
    global.fetch = jest.fn((input: RequestInfo | URL) =>
      String(input).endsWith('/api/configs')
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(HEALTH) } as Response)
    ) as jest.Mock;
    const res = await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    expect(res.body.reachable).toBe(true);
    expect(res.body.projectPaths).toEqual([]);
  });

  it('reads an unrecognised ceiling as null rather than passing it through', async () => {
    global.fetch = jest.fn((input: RequestInfo | URL) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(String(input).endsWith('/api/configs') ? MANAGEMENT : { ...HEALTH, spawnMaxPermission: 'godmode' })
      } as Response)
    ) as jest.Mock;
    const res = await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    expect(res.body.spawnMaxPermission).toBeNull();
  });

  it('fetches the heavy project list once per TTL, health every time', async () => {
    const calls = stubDashboard();
    await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    expect(calls.filter((u) => u.endsWith('/api/configs'))).toHaveLength(1);
    expect(calls.filter((u) => u.endsWith('/api/health'))).toHaveLength(2);
  });

  it('re-fetches the project list once the TTL has passed', async () => {
    const calls = stubDashboard();
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    clock.mockReturnValue(start + 61_000);
    await request(app.getHttpServer()).get('/api/agents/status').expect(200);
    expect(calls.filter((u) => u.endsWith('/api/configs'))).toHaveLength(2);
  });
});

/**
 * The project map's in-flight sharing (#826), on the service itself: the cases are about what two callers get while one `/api/configs` is still out, which
 * needs the answer held open. Every request is recorded with its `authorization` header and settled by hand, in the order it was made.
 */
describe('DashboardStatusService.projectMap, concurrent callers', () => {
  const realFetch = global.fetch;
  const HOME: AgentsConfig = { enabled: true, url: 'http://dash.test:4173', token: 'one' };
  interface Held {
    url: string;
    authorization: string | null;
    answer: (body?: unknown) => void;
    fail: (error: Error) => void;
  }
  let held: Held[];

  beforeEach(() => {
    held = [];
    global.fetch = jest.fn(
      (input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          held.push({
            url: String(input),
            authorization: new Headers(init?.headers).get('authorization'),
            answer: (body = MANAGEMENT) => resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response),
            fail: reject
          });
        })
    ) as jest.Mock;
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  it('shares one /api/configs request between two concurrent callers', async () => {
    const service = new DashboardStatusService();
    const both = [service.projectMap(HOME), service.projectMap(HOME)];
    expect(held.map((h) => h.url)).toEqual(['http://dash.test:4173/api/configs']);
    held[0].answer();
    for (const map of await Promise.all(both)) expect([...map.keys()]).toEqual(['/abs/alpha', '/abs/beta']);
    // Settled: the answer is the cached slot now, so a third caller asks nothing.
    await service.projectMap(HOME);
    expect(held).toHaveLength(1);
  });

  it('hands one failure to everyone who joined it, and remembers none of it', async () => {
    const service = new DashboardStatusService();
    const both = Promise.allSettled([service.projectMap(HOME), service.projectMap(HOME)]);
    expect(held).toHaveLength(1);
    held[0].fail(new Error('connect ECONNREFUSED'));
    for (const outcome of await both) {
      expect(outcome.status).toBe('rejected');
      const { reason } = outcome as PromiseRejectedResult;
      expect(reason.getStatus()).toBe(502);
      expect(reason.getResponse()).toEqual({ error: 'connect ECONNREFUSED' });
    }

    // The next caller asks again at once — a gate read must not be refused on a dashboard that has already recovered.
    const retry = service.projectMap(HOME);
    // Handled here so that a remembered failure fails the next line instead of ending the worker on an unhandled rejection.
    retry.catch(() => undefined);
    expect(held).toHaveLength(2);
    held[1].answer();
    expect([...(await retry).keys()]).toEqual(['/abs/alpha', '/abs/beta']);
  });

  it("does not join a request carrying another token: each caller's answer is its own credential's", async () => {
    const service = new DashboardStatusService();
    const stale = service.projectMap(HOME);
    const current = service.projectMap({ ...HOME, token: 'two' });
    expect(held.map((h) => h.authorization)).toEqual(['Bearer one', 'Bearer two']);
    held[0].fail(new Error('/api/configs answered 401'));
    held[1].answer();
    await expect(stale).rejects.toMatchObject({ status: 502 });
    expect((await current).size).toBe(2);
  });

  it('does not join a request with another deadline, whose timeout would come sooner than its own', async () => {
    const service = new DashboardStatusService();
    const both = [service.projectMap(HOME, 15_000), service.projectMap(HOME, 5_000)];
    expect(held).toHaveLength(2);
    for (const h of held) h.answer();
    await Promise.all(both);
  });

  it('does not share between dashboards', async () => {
    const service = new DashboardStatusService();
    const both = [service.projectMap(HOME), service.projectMap({ ...HOME, url: 'http://other.test:4173' })];
    expect(held.map((h) => h.url)).toEqual(['http://dash.test:4173/api/configs', 'http://other.test:4173/api/configs']);
    held[0].answer();
    held[1].answer({ projects: [{ dirName: '-o', path: '/other' }] });
    expect((await Promise.all(both)).map((m) => [...m.keys()])).toEqual([['/abs/alpha', '/abs/beta'], ['/other']]);
  });
});
