import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { DashboardsService } from '../../server/src/agents/dashboards/dashboards.service';
import { OffersService } from '../../server/src/agents/dashboards/offers.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { EFFORTS, MODELS } from '../../shared/agent';
import type { MachineOffer, ProjectOffers } from '../../shared/types';
import { ACCOUNT_A, ACCOUNT_B, accountsBody } from '../helpers/accounts';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';

/**
 * `GET /api/dashboards/offers?project=` end to end through a real `AppModule`. Every outbound peer is a real HTTP server on `127.0.0.1` — home's dashboard,
 * Pro's dashboard and Pro's backlog-manager ("board") — so the timeouts, the connection failures and the request log are the real ones, not a mock's idea of
 * them. Each stub records every path it was asked for, which is how the "no usage request" and "no token to the board" cases are proven.
 *
 * The local project is a real tracker project (a committed `backlog/source.json` naming `futin/backlog-manager`); the files case uses a project with no marker.
 */

const HOME_TOKEN = 'tok-home-123';
const PRO_TOKEN = 'tok-pro-456';
const REMOTE_PATH = '/Users/p/bm';
const REPO = 'futin/backlog-manager';

const HEALTH = { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' };
const NOW_ISO = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
const ACCOUNT = (five: number, week: number) => ({
  usageStatus: 'ok',
  usage: { fiveHour: { utilization: five, resetsAt: NOW_ISO(3_600_000) }, sevenDay: { utilization: week, resetsAt: NOW_ISO(4 * 86_400_000) } }
});
const PROFILE = () => ({ exhaustAt: null, walkAbsent: null, resetsAt: NOW_ISO(4 * 86_400_000) });

/** A route's answer: a JSON body (200), a bare status code, or `'hang'` — the request is accepted and never answered. */
type Answer = unknown;
interface Stub {
  url: string;
  seen: { path: string; auth: string | undefined }[];
  close(): Promise<void>;
}

const servers: Server[] = [];

async function stub(routes: Record<string, Answer>): Promise<Stub> {
  const seen: Stub['seen'] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '').split('?')[0];
    seen.push({ path, auth: req.headers.authorization });
    const answer = routes[path];
    if (answer === 'hang') return;
    if (answer === undefined) {
      res.writeHead(404).end();
      return;
    }
    if (typeof answer === 'number') {
      res.writeHead(answer).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

/** An origin nothing listens on: bind an ephemeral port, then give it back. A request there is refused at once. */
async function deadUrl(): Promise<string> {
  const s = await stub({});
  await s.close();
  servers.splice(servers.length - 1, 1);
  return s.url;
}

const homeDashboard = (projectPath: string, account: unknown = ACCOUNT(10, 20)) =>
  stub({
    '/api/health': HEALTH,
    '/api/configs': { projects: [{ dirName: '-local', path: projectPath }] },
    '/api/account': account,
    '/api/usage/profile': PROFILE()
  });
const proDashboard = (paths: string[] = [REMOTE_PATH], account: unknown = ACCOUNT(5, 5)) =>
  stub({
    '/api/health': HEALTH,
    '/api/configs': { projects: paths.map((p, i) => ({ dirName: `-p${i}`, path: p })) },
    '/api/account': account,
    '/api/usage/profile': PROFILE()
  });
const boardEntry = (over: Record<string, unknown> = {}) => ({
  name: 'bm',
  path: REMOTE_PATH,
  createdAt: '2026-08-26T00:00:00.000Z',
  missing: false,
  counts: {},
  source: 'github',
  repo: 'Futin/backlog-manager',
  polledAt: null,
  access: 'ok',
  detail: null,
  interval: '1m',
  ...over
});
const proBoard = (projects: unknown = [boardEntry()]) => stub({ '/api/projects': projects });

const USAGE_ROUTES = ['/api/account', '/api/usage/profile'];
const askedForUsage = (s: Stub): boolean => s.seen.some((r) => USAGE_ROUTES.includes(r.path));

describe('GET /api/dashboards/offers', () => {
  let app: INestApplication | undefined;
  let tracker: string;
  let files: string;
  const env = { ...process.env };

  async function offers(project: string): Promise<ProjectOffers> {
    const res = await request(app!.getHttpServer()).get('/api/dashboards/offers').query({ project }).expect(200);
    return res.body as ProjectOffers;
  }
  const byId = (o: ProjectOffers, id: string): MachineOffer => o.machines.find((m) => m.machine === id)!;

  async function start(dashboards: { url: string; bmUrl: string }[] | null, extra: Record<string, unknown> = {}): Promise<void> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(
        makeRegistry([
          { name: 'bm', path: tracker },
          { name: 'plain', path: files }
        ])
      )
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await readyStore(
      app,
      'dashboards',
      dashboards === null ? undefined : { dashboards: dashboards.map((d) => ({ name: 'Pro', url: d.url, bmUrl: d.bmUrl, host: 'pro-mac' })), ...extra }
    );
  }

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), 'bm-offers-'));
    tracker = makeProject('bm', [], JSON.stringify({ kind: 'github', repo: REPO }));
    files = makeProject('plain', []);
    process.env.BM_DASHBOARDS_FILE = join(root, 'settings', 'dashboards.json');
    process.env.BM_AGENTS = 'on';
    process.env.BM_AGENTS_TOKEN = HOME_TOKEN;
    process.env.BM_AGENTS_TOKEN_PRO = PRO_TOKEN;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.closeAllConnections();
            s.close(() => resolve());
          })
      )
    );
    process.env = { ...env };
  });

  it('home-only (no file): home alone, offered and suggested by default, and no request to any usage route (Review Focus 1)', async () => {
    const home = await homeDashboard(tracker);
    process.env.BM_AGENTS_URL = home.url;
    await start(null);
    const body = await offers(tracker);
    expect(body).toEqual({
      project: tracker,
      machines: [
        {
          machine: 'home',
          label: 'Home',
          home: true,
          url: null,
          account: null,
          offered: true,
          reason: null,
          usage: null,
          usageAgeMs: null,
          maxPermission: 'auto',
          models: [...MODELS],
          efforts: [...EFFORTS]
        }
      ],
      suggestion: { machine: 'home', reason: 'No usage figures — Home by default', basis: 'default' }
    });
    expect(askedForUsage(home)).toBe(false);
  });

  it('a files project with a Pro entry: home alone, and Pro is never asked anything', async () => {
    const home = await homeDashboard(files);
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const body = await offers(files);
    expect(body.machines.map((m) => m.machine)).toEqual(['home']);
    expect(body.machines[0].offered).toBe(true);
    expect(body.suggestion).toEqual({ machine: 'home', reason: 'No usage figures — Home by default', basis: 'default' });
    expect(proDash.seen).toEqual([]);
    expect(board.seen).toEqual([]);
    expect(askedForUsage(home)).toBe(false);
  });

  it('offers Pro when its board lists the repo (compared case-insensitively) with sync on, with its usage', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const body = await offers(tracker);
    expect(body.machines.map((m) => m.machine)).toEqual(['home', 'Pro']);
    const pro = byId(body, 'Pro');
    expect(pro).toMatchObject({ label: 'Pro', home: false, offered: true, reason: null });
    expect(pro.usage).toMatchObject({ fiveHour: { pct: 5 }, week: { pct: 5 } });
    expect(pro.usageAgeMs).toBe(0);
    expect(byId(body, 'home')).toMatchObject({ offered: true, reason: null, usage: { fiveHour: { pct: 10 }, week: { pct: 20 } } });
    // Prefer order defaults to home first, and home is under 80% on both windows.
    expect(body.suggestion).toEqual({ machine: 'home', reason: 'Prefer order: Home comes first under 80% on both windows', basis: 'usage' });
  });

  // #884: the sheets offer the modes the PICKED machine can run, and a ceiling of Home's says nothing about Pro's.
  it("carries each machine's own permission ceiling, as its own health answered it", async () => {
    const home = await homeDashboard(tracker);
    const proDash = await stub({
      '/api/health': { ...HEALTH, spawnMaxPermission: 'acceptEdits' },
      '/api/configs': { projects: [{ dirName: '-p0', path: REMOTE_PATH }] },
      '/api/account': ACCOUNT(5, 5),
      '/api/usage/profile': PROFILE()
    });
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const body = await offers(tracker);
    expect(byId(body, 'home')).toMatchObject({ offered: true, maxPermission: 'auto' });
    expect(byId(body, 'Pro')).toMatchObject({ offered: true, maxPermission: 'acceptEdits' });
    // The ceiling comes off the status the offer was judged from: one health read a machine, as before.
    expect(proDash.seen.filter((r) => r.path === '/api/health')).toHaveLength(1);
  });

  it('answers a null ceiling for a machine it cannot offer', async () => {
    const home = await homeDashboard(tracker);
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: await deadUrl(), bmUrl: board.url }]);
    expect(byId(await offers(tracker), 'Pro')).toMatchObject({ offered: false, maxPermission: null });
  });

  // Its health did answer `auto`, but a ceiling beside `offered: false` would be one nobody can launch under.
  it('answers a null ceiling for Home too, when its dashboard is up but does not list the project', async () => {
    const home = await homeDashboard('/somewhere/else');
    process.env.BM_AGENTS_URL = home.url;
    await start(null);
    expect(byId(await offers(tracker), 'home')).toMatchObject({ offered: false, maxPermission: null });
  });

  // #849: the launch sheet links a remote session to that machine's own dashboard. Home's address is Docker-internal, so it is never offered.
  it("carries a remote's dashboard url, null for Home, and no token", async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const body = await offers(tracker);
    expect(byId(body, 'Pro').url).toBe(proDash.url);
    expect(byId(body, 'home').url).toBeNull();
    const text = JSON.stringify(body);
    expect(text).not.toContain(PRO_TOKEN);
    expect(text).not.toContain(HOME_TOKEN);
    expect(text).not.toContain(home.url);
  });

  it('lists machines in the prefer order the file sets, and the suggestion follows it', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }], { order: ['Pro', 'home'] });
    const body = await offers(tracker);
    expect(body.machines.map((m) => m.machine)).toEqual(['Pro', 'home']);
    expect(body.suggestion).toEqual({ machine: 'Pro', reason: 'Prefer order: Pro comes first under 80% on both windows', basis: 'usage' });
  });

  it("offers Home with the picked account's usage, and Pro with its own as before", async () => {
    const home = await stub({
      '/api/health': HEALTH,
      '/api/configs': { projects: [{ dirName: '-local', path: tracker }] },
      '/api/account': ACCOUNT(10, 20),
      '/api/accounts': accountsBody(),
      '/api/usage/profile': PROFILE()
    });
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }], { home: { account: 'Studio Secondary', accountId: ACCOUNT_B } });
    const body = await offers(tracker);
    expect(byId(body, 'home').usage).toMatchObject({ fiveHour: { pct: 15 }, week: { pct: 6 } });
    expect(byId(body, 'Pro').usage).toMatchObject({ fiveHour: { pct: 5 }, week: { pct: 5 } });
    expect(proDash.seen.map((r) => r.path)).not.toContain('/api/accounts');
  });

  // A second entry of THIS machine (its url is Home's) is a home in every check: offered for a files project, judged by Home's dashboard gate, never sent
  // to a board, and read for its own account's usage. accountsBody's A is at 44/69 and B at 15/6, so each card's figures say which account was read.
  describe('a second entry of this machine', () => {
    const accountsDashboard = (path: string) =>
      stub({
        '/api/health': HEALTH,
        '/api/configs': { projects: [{ dirName: '-local', path }] },
        '/api/account': ACCOUNT(10, 20),
        '/api/accounts': accountsBody(),
        '/api/usage/profile': PROFILE()
      });
    async function startLocal(home: Stub, entryAccount: string, extra: Record<string, unknown> = {}, more: unknown[] = []): Promise<void> {
      await start(null);
      await readyStore(app!, 'dashboards', {
        home: { account: 'Studio Main', accountId: ACCOUNT_A },
        dashboards: [{ name: 'S', url: home.url, accountId: entryAccount, account: 'x' }, ...more],
        ...extra
      });
    }
    const profileReads = (s: Stub) => s.seen.filter((r) => r.path === '/api/usage/profile').length;

    it("offers a files project on Home and the entry, each with its own account's usage, and suggests by usage", async () => {
      const home = await accountsDashboard(files);
      process.env.BM_AGENTS_URL = home.url;
      await startLocal(home, ACCOUNT_B, { strategy: 'headroom' });
      const body = await offers(files);
      expect(body.machines.map((m) => [m.machine, m.home, m.offered])).toEqual([
        ['home', true, true],
        ['S', true, true]
      ]);
      expect(byId(body, 'S').url).toBeNull();
      expect(byId(body, 'home').usage).toMatchObject({ fiveHour: { pct: 44 }, week: { pct: 69 } });
      expect(byId(body, 'S').usage).toMatchObject({ fiveHour: { pct: 15 }, week: { pct: 6 } });
      expect(body.suggestion).toMatchObject({ machine: 'S', basis: 'usage' });
    });

    it('reads one account once when Home and the entry share it', async () => {
      const home = await accountsDashboard(files);
      process.env.BM_AGENTS_URL = home.url;
      await startLocal(home, ACCOUNT_A);
      const body = await offers(files);
      expect(byId(body, 'S').usage).toEqual(byId(body, 'home').usage);
      expect(profileReads(home)).toBe(1);
    });

    it('offers a tracker project on all three, judging the entry by Home\'s dashboard and never asking a board for it', async () => {
      const home = await accountsDashboard(tracker);
      const proDash = await proDashboard();
      const board = await proBoard();
      process.env.BM_AGENTS_URL = home.url;
      await startLocal(home, ACCOUNT_B, {}, [{ name: 'Pro', url: proDash.url, bmUrl: board.url, host: 'pro-mac' }]);
      const body = await offers(tracker);
      expect(body.machines.map((m) => [m.machine, m.offered])).toEqual([
        ['home', true],
        ['S', true],
        ['Pro', true]
      ]);
      expect(byId(body, 'S')).toMatchObject({ home: true, reason: null, usage: { fiveHour: { pct: 15 } } });
      expect(board.seen).toHaveLength(1);
    });
  });

  // The switch in Settings › Dashboards. Off is judged from the stored row alone, before any request: the machine it is for is the one that does not answer,
  // and one question to it would cost every launch sheet the whole timeout.
  describe('an entry that is switched off', () => {
    it('is not in the offers of a tracker project, and neither its dashboard nor its board is asked', async () => {
      const home = await homeDashboard(tracker);
      const proDash = await proDashboard();
      const board = await proBoard();
      process.env.BM_AGENTS_URL = home.url;
      await start(null);
      await readyStore(app!, 'dashboards', {
        dashboards: [{ name: 'Pro', url: proDash.url, bmUrl: board.url, host: 'pro-mac', enabled: false }],
        order: ['Pro', 'home']
      });
      const body = await offers(tracker);
      expect(body.machines.map((m) => [m.machine, m.offered])).toEqual([['home', true]]);
      expect(body.suggestion).toEqual({ machine: 'home', reason: 'No usage figures — Home by default', basis: 'default' });
      expect(proDash.seen).toEqual([]);
      expect(board.seen).toEqual([]);
    });

    it('leaves the other machines offered with their usage, and is not suggested though it comes first in the order', async () => {
      const home = await stub({
        '/api/health': HEALTH,
        '/api/configs': { projects: [{ dirName: '-local', path: tracker }] },
        '/api/account': ACCOUNT(10, 20),
        '/api/accounts': accountsBody(),
        '/api/usage/profile': PROFILE()
      });
      const proDash = await proDashboard();
      const board = await proBoard();
      process.env.BM_AGENTS_URL = home.url;
      await start(null);
      await readyStore(app!, 'dashboards', {
        home: { account: 'Studio Main', accountId: ACCOUNT_A },
        dashboards: [
          { name: 'Pro', url: proDash.url, bmUrl: board.url, host: 'pro-mac', enabled: false },
          { name: 'S', url: home.url, accountId: ACCOUNT_B, account: 'x' }
        ],
        order: ['Pro', 'S', 'home']
      });
      const body = await offers(tracker);
      expect(body.machines.map((m) => [m.machine, m.offered])).toEqual([
        ['S', true],
        ['home', true]
      ]);
      expect(byId(body, 'S').usage).toMatchObject({ fiveHour: { pct: 15 }, week: { pct: 6 } });
      expect(byId(body, 'home').usage).toMatchObject({ fiveHour: { pct: 44 }, week: { pct: 69 } });
      expect(body.suggestion).toMatchObject({ machine: 'S', basis: 'usage' });
      expect([...proDash.seen, ...board.seen]).toEqual([]);
    });

    it('a files project whose second entry of this machine is off is Home alone, with no usage read', async () => {
      const home = await homeDashboard(files);
      process.env.BM_AGENTS_URL = home.url;
      await start(null);
      await readyStore(app!, 'dashboards', { dashboards: [{ name: 'S', url: home.url, accountId: ACCOUNT_B, account: 'x', enabled: false }] });
      const body = await offers(files);
      expect(body.machines.map((m) => m.machine)).toEqual(['home']);
      expect(askedForUsage(home)).toBe(false);
    });
  });

  it('sync off on Pro → not offered, and its usage is never fetched', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard([boardEntry({ interval: 'off' })]);
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const pro = byId(await offers(tracker), 'Pro');
    expect(pro).toMatchObject({ offered: false, reason: 'sync is off for futin/backlog-manager on Pro', usage: null, usageAgeMs: null });
    expect(askedForUsage(proDash)).toBe(false);
  });

  it('a board entry with no interval reads as sync off', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard([boardEntry({ interval: null })]);
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    expect(byId(await offers(tracker), 'Pro').reason).toBe('sync is off for futin/backlog-manager on Pro');
  });

  it('Pro board lacks the repo → not registered, and no usage request', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    // A files entry at the same path and a github entry for another repo: neither is this project.
    const board = await proBoard([boardEntry({ source: 'files', repo: null }), boardEntry({ repo: 'futin/other' })]);
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const pro = byId(await offers(tracker), 'Pro');
    expect(pro).toMatchObject({ offered: false, reason: 'futin/backlog-manager is not registered on Pro' });
    expect(askedForUsage(proDash)).toBe(false);
  });

  it('Pro board down → board unreachable', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: await deadUrl() }]);
    const pro = byId(await offers(tracker), 'Pro');
    expect(pro.offered).toBe(false);
    expect(pro.reason).toMatch(/^board unreachable — \S/);
  });

  it('Pro dashboard down → dashboard unreachable', async () => {
    const home = await homeDashboard(tracker);
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: await deadUrl(), bmUrl: board.url }]);
    const pro = byId(await offers(tracker), 'Pro');
    expect(pro.offered).toBe(false);
    expect(pro.reason).toMatch(/^dashboard unreachable — \S/);
  });

  it('both down → the dashboard reason, which is checked first', async () => {
    const home = await homeDashboard(tracker);
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: await deadUrl(), bmUrl: await deadUrl() }]);
    expect(byId(await offers(tracker), 'Pro').reason).toMatch(/^dashboard unreachable — \S/);
  });

  it("Pro's dashboard does not list the remote path → not offered", async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard(['/Users/p/elsewhere']);
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const pro = byId(await offers(tracker), 'Pro');
    expect(pro).toMatchObject({ offered: false, reason: "Pro's dashboard does not list /Users/p/bm" });
    expect(askedForUsage(proDash)).toBe(false);
  });

  // T4 / final-review I1: health answered, the heavy project-list read did not. On a remote that is a dashboard failing, not a dashboard that has never
  // seen the project, so the reason is rung 1's — never rung 5's "does not list", which would send the person to open a session on a machine whose
  // dashboard is the thing that is broken.
  it("Pro's /api/configs answers 500 → dashboard unreachable with that error, not 'does not list'", async () => {
    const home = await homeDashboard(tracker);
    const proDash = await stub({ '/api/health': HEALTH, '/api/configs': 500, '/api/account': ACCOUNT(5, 5), '/api/usage/profile': PROFILE() });
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const body = await offers(tracker);
    expect(byId(body, 'Pro')).toMatchObject({ offered: false, reason: 'dashboard unreachable — /api/configs answered 500', usage: null });
    expect(askedForUsage(proDash)).toBe(false);
    expect(byId(body, 'home')).toMatchObject({ offered: true, reason: null });
  });

  it("Pro's /api/configs hangs past the 5 s read limit → dashboard unreachable, timed out", async () => {
    const home = await homeDashboard(tracker);
    const proDash = await stub({ '/api/health': HEALTH, '/api/configs': 'hang' });
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const t0 = Date.now();
    const body = await offers(tracker);
    expect(Date.now() - t0).toBeLessThan(7_000);
    expect(byId(body, 'Pro')).toMatchObject({ offered: false, reason: 'dashboard unreachable — the dashboard project list timed out after 5000ms' });
    expect(byId(body, 'home')).toMatchObject({ offered: true, reason: null });
  }, 15_000);

  // Home keeps the swallow (Review Focus 1): `GET /api/agents/status` has always read a failed project list as an empty one, and the offers judge home
  // through that same read, so home's reason stays rung 5's.
  it("home's /api/configs answering 500 still reads as 'does not list' — home's swallow is unchanged", async () => {
    const home = await stub({ '/api/health': HEALTH, '/api/configs': 500 });
    process.env.BM_AGENTS_URL = home.url;
    await start(null);
    expect(byId(await offers(tracker), 'home')).toMatchObject({ offered: false, reason: `Home's dashboard does not list ${tracker}` });
    const status = await request(app!.getHttpServer()).get('/api/agents/status').expect(200);
    expect(status.body).toMatchObject({ enabled: true, reachable: true, projectPaths: [] });
    expect(status.body.error).toBeUndefined();
  });

  it('Pro board hangs → offers answers within the timeout, Pro not offered, home offered and suggested (Review Focus 2)', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await stub({ '/api/projects': 'hang' });
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const t0 = Date.now();
    const body = await offers(tracker);
    const took = Date.now() - t0;
    expect(took).toBeLessThan(7_000);
    expect(byId(body, 'Pro')).toMatchObject({ offered: false });
    expect(byId(body, 'Pro').reason).toMatch(/^board unreachable — .*timed out/);
    expect(byId(body, 'home')).toMatchObject({ offered: true, reason: null });
    expect(body.suggestion?.machine).toBe('home');
  }, 15_000);

  it('carries no token value, and the board is never sent one (Review Focus 3)', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const res = await request(app!.getHttpServer()).get('/api/dashboards/offers').query({ project: tracker }).expect(200);
    expect(res.text).not.toContain(HOME_TOKEN);
    expect(res.text).not.toContain(PRO_TOKEN);
    // Each dashboard gets its own token, and the board — another app entirely — gets none.
    expect(home.seen.every((r) => r.auth === `Bearer ${HOME_TOKEN}`)).toBe(true);
    expect(proDash.seen.every((r) => r.auth === `Bearer ${PRO_TOKEN}`)).toBe(true);
    expect(board.seen.length).toBeGreaterThan(0);
    expect(board.seen.every((r) => r.auth === undefined)).toBe(true);
  });

  it("reading Pro's project map never evicts home's: each dashboard's /api/configs is fetched once per TTL", async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    await offers(tracker);
    await offers(tracker);
    await request(app!.getHttpServer()).get('/api/agents/status').expect(200);
    const configs = (s: Stub) => s.seen.filter((r) => r.path === '/api/configs').length;
    expect(configs(home)).toBe(1);
    expect(configs(proDash)).toBe(1);
  });

  it('a matching board entry with a missing or empty path is skipped, never handed over as the working directory (remote-board.util.ts)', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    // Two half-shaped entries for this very repo: neither carries a path a session could start in, so the repo reads as not registered.
    const board = await proBoard([boardEntry({ path: undefined }), boardEntry({ path: '' })]);
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    expect(byId(await offers(tracker), 'Pro')).toMatchObject({ offered: false, reason: 'futin/backlog-manager is not registered on Pro' });
    const proM = (await app!.get(DashboardsService, { strict: false }).machines())[1];
    await expect(app!.get(OffersService, { strict: false }).judge(tracker, proM)).resolves.toEqual({
      reason: 'futin/backlog-manager is not registered on Pro'
    });
  });

  it('a half-shaped entry ahead of a whole one is skipped, and the whole one is the path', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard([boardEntry({ path: '' }), boardEntry()]);
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    expect(byId(await offers(tracker), 'Pro').offered).toBe(true);
    const proM = (await app!.get(DashboardsService, { strict: false }).machines())[1];
    await expect(app!.get(OffersService, { strict: false }).judge(tracker, proM)).resolves.toMatchObject({ path: REMOTE_PATH });
  });

  it('a board whose /api/projects body is not an array → board unreachable, answered no project list', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard({ projects: [boardEntry()] });
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const pro = byId(await offers(tracker), 'Pro');
    expect(pro.offered).toBe(false);
    expect(pro.reason).toBe('board unreachable — GET /api/projects answered no project list');
  });

  it('a board answering a non-2xx → board unreachable, naming the status', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard(503);
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const pro = byId(await offers(tracker), 'Pro');
    expect(pro.offered).toBe(false);
    expect(pro.reason).toMatch(/^board unreachable — .*503/);
  });

  it('a request with no project is a 400', async () => {
    const home = await homeDashboard(tracker);
    process.env.BM_AGENTS_URL = home.url;
    await start(null);
    await request(app!.getHttpServer()).get('/api/dashboards/offers').expect(400);
  });

  it('judge: the board path and the status it was judged by for a registered repo, the reason otherwise', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const svc = app!.get(OffersService, { strict: false });
    const proM = (await app!.get(DashboardsService, { strict: false }).machines())[1];
    await expect(svc.judge(tracker, proM)).resolves.toMatchObject({ path: REMOTE_PATH, status: { enabled: true, reachable: true } });
    await expect(svc.judge(files, proM)).resolves.toEqual({ reason: `Pro runs tracker projects only — ${files} is files-backed` });
  });

  it('judge: sync off is a reason, not a path', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard([boardEntry({ interval: 'off' })]);
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const svc = app!.get(OffersService, { strict: false });
    const proM = (await app!.get(DashboardsService, { strict: false }).machines())[1];
    await expect(svc.judge(tracker, proM)).resolves.toEqual({ reason: 'sync is off for futin/backlog-manager on Pro' });
  });

  // #877 — a launch knows its machine, so it pays for that machine alone: `list` asks every dashboard, and for its usage, which ranks a picker and gates
  // nothing.
  it('judge asks the one machine it is given and never for its usage, where the picker asks both for both', async () => {
    const home = await homeDashboard(tracker);
    const proDash = await proDashboard();
    const board = await proBoard();
    process.env.BM_AGENTS_URL = home.url;
    await start([{ url: proDash.url, bmUrl: board.url }]);
    const proM = (await app!.get(DashboardsService, { strict: false }).machines())[1];
    home.seen.length = 0;
    await app!.get(OffersService, { strict: false }).judge(tracker, proM);
    expect(home.seen).toEqual([]);
    expect(askedForUsage(proDash)).toBe(false);
    await offers(tracker);
    expect(home.seen).not.toEqual([]);
    expect(askedForUsage(proDash)).toBe(true);
  });
});
