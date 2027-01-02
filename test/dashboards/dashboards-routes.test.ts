import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { DashboardsService } from '../../server/src/agents/dashboards/dashboards.service';
import { MigrationService } from '../../server/src/database/migration.service';
import { UsageHoldService } from '../../server/src/agents/dashboards/usage-hold.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { SettingsRepository } from '../../server/src/settings/settings.repository';
import { ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, accountB, accountsBody } from '../helpers/accounts';
import { resetStore, seedStore, withMongoDown } from '../helpers/mongo';
import { makeRegistry } from '../helpers/store';
import type { DashboardsView, HomeUsageReading } from '../../shared/types';

/**
 * `GET /api/dashboards` and its five guarded POSTs end to end through a real `AppModule`, over the `dashboards` settings document — each case seeds it (`writeFixture`, applied once the app is
 * up) after a reset, because the suite file's cases share one database. `BM_DASHBOARDS_FILE` points at a path that does not exist, so no real file is ever imported. The two tokens below are the values the leak assertion
 * greps for: they are set in the environment, so a response that so much as echoed `process.env` would carry them (Review Focus 3).
 */

const HOME_TOKEN = 'tok-home-123';
const PRO_TOKEN = 'tok-pro-456';

const pro = { name: 'Pro', url: 'http://pro-mac:4173', bmUrl: 'http://pro-mac:4322', host: 'pro-mac' };

describe('the dashboards settings routes', () => {
  let app: INestApplication | undefined;
  let tmpRoot: string;
  let file: string;
  let pending: unknown;
  const env = { ...process.env };

  async function createApp(): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([]))
      .compile();
    const created = moduleRef.createNestApplication();
    await created.init();
    await listenLoopback(created);
    app = created;
    // The shared database remembers the previous case: connect, run the import pass, start from a clean store, then seed what the case asked for.
    await created.get<Connection>(getConnectionToken()).asPromise();
    await created.get(MigrationService).run();
    await resetStore(created, 'dashboards');
    if (pending !== undefined) await seedStore(created, 'dashboards', pending);
    pending = undefined;
    return created;
  }

  const get = async (): Promise<DashboardsView> =>
    (
      await request((await createApp()).getHttpServer())
        .get('/api/dashboards')
        .expect(200)
    ).body;
  const post = (path: string, body: unknown) =>
    request(app!.getHttpServer())
      .post(`/api/dashboards${path}`)
      .send(body as object);
  /** What the case wants stored: seeded by the next `createApp`, after its reset. */
  const writeFixture = (raw: unknown): void => {
    pending = raw;
  };
  const onDisk = async (): Promise<{ order: string[]; dashboards: { name: string }[]; strategy: string; threshold: number }> =>
    ((await app!.get(SettingsRepository).get('dashboards'))?.value ?? {}) as never;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-dashboards-routes-'));
    file = join(tmpRoot, 'settings', 'dashboards.json');
    pending = undefined;
    process.env.BM_DASHBOARDS_FILE = file;
    process.env.BM_AGENTS_TOKEN = HOME_TOKEN;
    process.env.BM_AGENTS_URL = 'http://home-dash.test:4173';
    process.env.BM_AGENTS_TOKEN_PRO = PRO_TOKEN;
    delete process.env.BM_AGENTS_TOKEN_STUDIO;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    process.env = { ...env };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('GET', () => {
    it('with nothing stored answers the default: home only, its token set, order [home]', async () => {
      const body = await get();
      expect(body.source).toBe('default');
      expect(body.file).toBe(file);
      expect(body.home).toMatchObject({ label: 'Home', url: 'http://home-dash.test:4173', account: null, tokenVar: 'BM_AGENTS_TOKEN', tokenSet: true });
      expect(body.home.models).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
      expect(body.dashboards).toEqual([]);
      expect(body.order).toEqual(['home']);
      expect(body.strategy).toBe('prefer');
      expect(body.threshold).toBe(80);
    });

    it('home.machine is the trimmed BM_MACHINE_NAME, null when unset or blank', async () => {
      process.env.BM_MACHINE_NAME = ' mac ';
      expect((await get()).home.machine).toBe('mac');
      process.env.BM_MACHINE_NAME = '  ';
      expect((await get()).home.machine).toBeNull();
      delete process.env.BM_MACHINE_NAME;
      expect((await get()).home.machine).toBeNull();
    });

    it('home tokenSet is false when BM_AGENTS_TOKEN is unset', async () => {
      process.env.BM_AGENTS_TOKEN = '';
      expect((await get()).home.tokenSet).toBe(false);
    });

    it('lists an entry with its token var and whether that token is set, read per call', async () => {
      await createApp();
      await post('/entries', { entry: pro }).expect(200);
      const first: DashboardsView = (await request(app!.getHttpServer()).get('/api/dashboards').expect(200)).body;
      expect(first.dashboards).toHaveLength(1);
      expect(first.dashboards[0]).toMatchObject({ ...pro, tokenVar: 'BM_AGENTS_TOKEN_PRO', tokenSet: true });
      expect(first.dashboards[0].models).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
      delete process.env.BM_AGENTS_TOKEN_PRO;
      const second: DashboardsView = (await request(app!.getHttpServer()).get('/api/dashboards').expect(200)).body;
      expect(second.dashboards[0].tokenSet).toBe(false);
    });

    it('never carries a token value, in the GET body or in any POST answer', async () => {
      await createApp();
      const answers = [
        (await post('/entries', { entry: pro }).expect(200)).text,
        (await post('/home', { label: 'Max' }).expect(200)).text,
        (await post('/settings', { threshold: 70 }).expect(200)).text,
        (await request(app!.getHttpServer()).get('/api/dashboards').expect(200)).text,
        (await post('/entries/delete', { name: 'Pro' }).expect(200)).text
      ];
      for (const text of answers) {
        expect(text).not.toContain(HOME_TOKEN);
        expect(text).not.toContain(PRO_TOKEN);
      }
    });

  });

  describe('GET /usage', () => {
    async function usageWith(reading: HomeUsageReading | null) {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(REGISTRY_FILE)
        .useValue(makeRegistry([]))
        .overrideProvider(UsageHoldService)
        .useValue({ homeFiveHour: jest.fn().mockResolvedValue(reading) })
        .compile();
      app = moduleRef.createNestApplication();
      await app.init();
      await listenLoopback(app);
      return request(app.getHttpServer()).get('/api/dashboards/usage').expect(200);
    }

    it('wraps a reading as { usage }', async () => {
      const reading = { fiveHour: { pct: 87.4, resetsAt: '2027-01-15T08:00:00.000Z' }, fetchedAt: '2027-01-15T06:59:15.000Z' };
      expect((await usageWith(reading)).body).toEqual({ usage: reading });
    });

    it('wraps no reading as { usage: null } rather than an empty body', async () => {
      expect((await usageWith(null)).body).toEqual({ usage: null });
    });

    describe('for one account', () => {
      const realFetch = global.fetch;
      let list: { status?: number; body?: unknown; reject?: boolean };
      let asked: string[];

      beforeEach(async () => {
        process.env.BM_AGENTS = 'on';
        process.env.BM_AGENTS_URL = 'http://dash.test:4173';
        list = { body: accountsBody() };
        asked = [];
        const far = new Date(Date.now() + 3_600_000).toISOString();
        const window = (utilization: number) => ({ utilization, resetsAt: far });
        global.fetch = jest.fn((input: RequestInfo | URL) => {
          const path = new URL(String(input)).pathname;
          asked.push(path);
          const answer = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
          if (path === '/api/accounts') return list.reject ? Promise.reject(new Error('connect ECONNREFUSED')) : answer(list.status ?? 200, list.body ?? {});
          if (path === '/api/account') return answer(200, { usageStatus: 'ok', usage: { fiveHour: window(12), sevenDay: window(28) } });
          if (path === '/api/health') return answer(200, { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' });
          return answer(200, { exhaustAt: null, walkAbsent: null, resetsAt: far });
        }) as typeof fetch;
        // B is picked throughout: this route answers about the caller's account and must never follow the pick.
        writeFixture({ home: { accountId: ACCOUNT_B, account: 'Studio Secondary' } });
        await createApp();
      });
      afterEach(() => {
        global.fetch = realFetch;
      });
      const usage = async (query = '') => (await request(app!.getHttpServer()).get(`/api/dashboards/usage${query}`).expect(200)).body as { usage: HomeUsageReading | null };

      it("answers the dashboard's default without the parameter, whatever is picked", async () => {
        expect((await usage()).usage?.fiveHour.pct).toBe(12);
        expect(asked).not.toContain('/api/accounts');
      });

      it('answers the named account', async () => {
        expect((await usage(`?account=${ACCOUNT_A}`)).usage?.fiveHour.pct).toBe(44);
        expect(asked).not.toContain('/api/account');
      });

      it('answers no reading for an account the dashboard does not list', async () => {
        expect(await usage('?account=dddddddd-0000-4000-8000-00000000000d')).toEqual({ usage: null });
      });

      it.each([
        ['a malformed id', '?account=../x'],
        ['an empty one', '?account='],
        ['a repeated parameter', `?account=${ACCOUNT_A}&account=${ACCOUNT_B}`]
      ])('answers no reading for %s, and asks the dashboard nothing', async (_name, query) => {
        asked.length = 0;
        expect(await usage(query)).toEqual({ usage: null });
        expect(asked).toEqual([]);
      });

      it('answers the default on a dashboard too old to list accounts', async () => {
        list = { status: 404 };
        expect((await usage(`?account=${ACCOUNT_A}`)).usage?.fiveHour.pct).toBe(12);
      });

      it.each([
        ['answers 500', { status: 500 }],
        ['does not answer', { reject: true }]
      ])('answers no reading when the list route %s: another account could be the full one', async (_name, broken) => {
        list = broken;
        expect(await usage(`?account=${ACCOUNT_A}`)).toEqual({ usage: null });
        expect(asked).not.toContain('/api/account');
      });
    });
  });

  describe('POST /entries', () => {
    it('a duplicate name in another case, without replaces, is a 400 and writes nothing', async () => {
      await createApp();
      await post('/entries', { entry: pro }).expect(200);
      const before = JSON.stringify(await onDisk());
      const res = await post('/entries', { entry: { ...pro, name: 'pro' } }).expect(400);
      expect(res.body.error).toBe('a dashboard named "pro" already exists');
      expect(JSON.stringify(await onDisk())).toBe(before);
    });

    // #1142: it used to be stored as an update, so a page with a stale list overwrote an entry added from another device without a word.
    it('the same name again, without replaces, is a 400 and writes nothing', async () => {
      await createApp();
      await post('/entries', { entry: { ...pro, account: 'Pro plan' } }).expect(200);
      const before = JSON.stringify(await onDisk());
      const res = await post('/entries', { entry: { ...pro, url: 'http://other:4173' } }).expect(400);
      expect(res.body.error).toBe('a dashboard named "Pro" already exists');
      expect(JSON.stringify(await onDisk())).toBe(before);
    });

    it('the same name with replaces is an edit: the entry is updated in place', async () => {
      await createApp();
      await post('/entries', { entry: pro }).expect(200);
      const res = await post('/entries', { entry: { ...pro, account: 'Pro plan' }, replaces: 'Pro' }).expect(200);
      expect(res.body.dashboards).toHaveLength(1);
      expect(res.body.dashboards[0].account).toBe('Pro plan');
    });

    it('a taken name on a full list says the name is taken, not that the list is full', async () => {
      await createApp();
      for (let i = 1; i <= 8; i++) await post('/entries', { entry: { ...pro, name: `M${i}`, host: `m${i}` } }).expect(200);
      expect((await post('/entries', { entry: { ...pro, name: 'M8' } }).expect(400)).body.error).toBe('a dashboard named "M8" already exists');
    });

    it('a ninth entry is a 400 `at most 8 dashboards` and writes nothing', async () => {
      await createApp();
      for (let i = 1; i <= 8; i++) await post('/entries', { entry: { ...pro, name: `M${i}`, host: `m${i}` } }).expect(200);
      const before = JSON.stringify(await onDisk());
      const res = await post('/entries', { entry: { ...pro, name: 'M9', host: 'm9' } }).expect(400);
      expect(res.body.error).toBe('at most 8 dashboards');
      expect(JSON.stringify(await onDisk())).toBe(before);
    });

    it('an eighth entry already present can still be edited', async () => {
      await createApp();
      for (let i = 1; i <= 8; i++) await post('/entries', { entry: { ...pro, name: `M${i}`, host: `m${i}` } }).expect(200);
      await post('/entries', { entry: { ...pro, name: 'M8', host: 'm8', account: 'x' }, replaces: 'M8' }).expect(200);
    });

    it('replaces renames the entry, in place, and the order follows it', async () => {
      await createApp();
      await post('/entries', { entry: pro }).expect(200);
      await post('/entries', { entry: { ...pro, name: 'Studio', host: 'studio-mini' } }).expect(200);
      await post('/settings', { order: ['Studio', 'home', 'Pro'] }).expect(200);
      const res = await post('/entries', { entry: { ...pro, name: 'Laptop' }, replaces: 'Pro' }).expect(200);
      expect(res.body.dashboards.map((d: { name: string }) => d.name)).toEqual(['Laptop', 'Studio']);
      expect(res.body.order).toEqual(['Studio', 'home', 'Laptop']);
      expect((await onDisk()).order).toEqual(['Studio', 'home', 'Laptop']);
    });

    it('a rename onto another entry that exists is a 400; onto itself in another case is allowed', async () => {
      await createApp();
      await post('/entries', { entry: pro }).expect(200);
      await post('/entries', { entry: { ...pro, name: 'Studio', host: 'studio-mini' } }).expect(200);
      const clash = await post('/entries', { entry: { ...pro, name: 'studio' }, replaces: 'Pro' }).expect(400);
      expect(clash.body.error).toBe('a dashboard named "studio" already exists');
      await post('/entries', { entry: { ...pro, name: 'PRO' }, replaces: 'Pro' }).expect(200);
    });

    it('replaces naming no entry is a 404', async () => {
      await createApp();
      const res = await post('/entries', { entry: pro, replaces: 'Ghost' }).expect(404);
      expect(res.body.error).toBe('no dashboard named "Ghost"');
    });

    it('a malformed entry is a 400 with the util message', async () => {
      await createApp();
      const res = await post('/entries', { entry: { ...pro, url: 'nope' } }).expect(400);
      expect(res.body.error).toBe('url must be an http(s) origin');
      expect((await post('/entries', {}).expect(400)).body.error).toBe('entry must be an object');
    });

  });

  describe('POST /entries/delete', () => {
    it('drops the entry and its id in order', async () => {
      await createApp();
      await post('/entries', { entry: pro }).expect(200);
      await post('/settings', { order: ['Pro', 'home'] }).expect(200);
      const res = await post('/entries/delete', { name: 'Pro' }).expect(200);
      expect(res.body.dashboards).toEqual([]);
      expect(res.body.order).toEqual(['home']);
      expect((await onDisk()).order).toEqual(['home']);
    });

    it('an unknown name is a 404 and a non-string one a 400', async () => {
      await createApp();
      expect((await post('/entries/delete', { name: 'Ghost' }).expect(404)).body.error).toBe('no dashboard named "Ghost"');
      expect((await post('/entries/delete', { name: 3 }).expect(400)).body.error).toBe('name must be a string');
    });
  });

  describe('POST /entries/enabled', () => {
    const studio = { name: 'Studio', url: 'http://studio:4173', bmUrl: 'http://studio:4322', host: 'studio-mini' };
    const rows = async (): Promise<unknown[]> => (await onDisk()).dashboards;
    const flags = (body: DashboardsView): Record<string, boolean> => Object.fromEntries(body.dashboards.map((d) => [d.name, d.enabled]));

    it('the view says which entries are on: the stored false is off, no key is on', async () => {
      writeFixture({ dashboards: [{ ...pro, enabled: false }, studio] });
      expect(flags(await get())).toEqual({ Pro: false, Studio: true });
    });

    it('switches one entry off and on again, answering the fresh view and storing no key for on', async () => {
      writeFixture({ dashboards: [pro, studio], order: ['Studio', 'Pro', 'home'] });
      await createApp();
      const off = await post('/entries/enabled', { name: 'Pro', enabled: false }).expect(200);
      expect(flags(off.body)).toEqual({ Pro: false, Studio: true });
      expect(off.body.order).toEqual(['Studio', 'Pro', 'home']);
      expect(await rows()).toEqual([{ ...pro, enabled: false }, studio]);

      const on = await post('/entries/enabled', { name: 'Pro', enabled: true }).expect(200);
      expect(flags(on.body)).toEqual({ Pro: true, Studio: true });
      expect(await rows()).toEqual([pro, studio]);
    });

    it('writing the state an entry already has is a 200 that changes nothing', async () => {
      writeFixture({ dashboards: [pro, { ...studio, enabled: false }] });
      await createApp();
      await post('/entries/enabled', { name: 'Pro', enabled: true }).expect(200);
      const res = await post('/entries/enabled', { name: 'Studio', enabled: false }).expect(200);
      expect(flags(res.body)).toEqual({ Pro: true, Studio: false });
      expect(await rows()).toEqual([pro, { ...studio, enabled: false }]);
    });

    it('changes the one key on the raw row: an unknown key, an invalid row of the same name and a shadowed duplicate stay as they were (#349)', async () => {
      // First by name but not the row the view drew: a writer that looked the name up in the raw rows would switch this one and leave the machine on.
      const broken = { name: 'Pro', url: 'not a url' };
      const shadowed = { ...pro, name: 'pro', host: 'shadow' };
      writeFixture({ dashboards: [broken, { ...pro, note: 'mine' }, shadowed] });
      await createApp();
      await post('/entries/enabled', { name: 'Pro', enabled: false }).expect(200);
      expect(await rows()).toEqual([broken, { ...pro, note: 'mine', enabled: false }, shadowed]);
    });

    it.each<[string, unknown, number, string]>([
      ['a body that is no object', [], 400, 'bad body'],
      ['a name that is no string', { name: 3, enabled: false }, 400, 'name must be a string'],
      ['no enabled', { name: 'Pro' }, 400, 'enabled must be true or false'],
      ['a string enabled', { name: 'Pro', enabled: 'false' }, 400, 'enabled must be true or false'],
      ['a null enabled', { name: 'Pro', enabled: null }, 400, 'enabled must be true or false'],
      ['an unknown name', { name: 'Ghost', enabled: false }, 404, 'no dashboard named "Ghost"'],
      ['the name in another case', { name: 'pro', enabled: false }, 404, 'no dashboard named "pro"']
    ])('refuses %s and writes nothing', async (_label, body, status, error) => {
      writeFixture({ dashboards: [pro] });
      await createApp();
      expect((await post('/entries/enabled', body).expect(status)).body.error).toBe(error);
      expect(await rows()).toEqual([pro]);
    });

    it('asks nothing of any machine, in either direction: the one being switched off is the one that does not answer', async () => {
      writeFixture({ dashboards: [pro] });
      await createApp();
      const fetchMock = jest.spyOn(globalThis, 'fetch');
      try {
        await post('/entries/enabled', { name: 'Pro', enabled: false }).expect(200);
        await post('/entries/enabled', { name: 'Pro', enabled: true }).expect(200);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        fetchMock.mockRestore();
      }
    });

    it('an entry that is off keeps its place: it counts toward the cap and can be moved in the order', async () => {
      const eight = Array.from({ length: 8 }, (_, i) => ({ name: `M${i}`, url: `http://m${i}:4173`, bmUrl: `http://m${i}:4322`, host: `m${i}` }));
      writeFixture({ dashboards: eight.map((d, i) => (i === 3 ? { ...d, enabled: false } : d)) });
      await createApp();
      expect((await post('/entries', { entry: pro }).expect(400)).body.error).toBe('at most 8 dashboards');
      const order = ['M3', 'home', ...eight.map((d) => d.name).filter((n) => n !== 'M3')];
      const moved = await post('/settings', { order }).expect(200);
      expect(moved.body.order).toEqual(order);
      expect(flags(moved.body).M3).toBe(false);
    });

    it('an edit and a rename keep an entry off, whatever `enabled` the body carries: the switch has one writer', async () => {
      writeFixture({ dashboards: [{ ...pro, enabled: false }, studio] });
      await createApp();
      const edited = await post('/entries', { entry: { ...pro, url: 'http://pro-mac:5000', enabled: true }, replaces: 'Pro' }).expect(200);
      expect(edited.body.dashboards[0].url).toBe('http://pro-mac:5000');
      expect(flags(edited.body)).toEqual({ Pro: false, Studio: true });
      const renamed = await post('/entries', { entry: { ...pro, name: 'Max' }, replaces: 'Pro' }).expect(200);
      expect(flags(renamed.body)).toEqual({ Max: false, Studio: true });
    });

    it('a sent enabled: false switches off neither a new entry nor one that is on', async () => {
      writeFixture({ dashboards: [pro] });
      await createApp();
      await post('/entries', { entry: { ...studio, enabled: false } }).expect(200);
      const res = await post('/entries', { entry: { ...pro, enabled: false }, replaces: 'Pro' }).expect(200);
      expect(flags(res.body)).toEqual({ Pro: true, Studio: true });
      expect(await rows()).toEqual([pro, studio]);
    });
  });

  describe('POST /settings', () => {
    it('rejects a strategy outside the three', async () => {
      await createApp();
      const res = await post('/settings', { strategy: 'fastest' }).expect(400);
      expect(res.body.error).toBe('strategy must be one of prefer, headroom, runway');
    });

    it('rejects a non-integer or out-of-range threshold — a POST does not clamp', async () => {
      await createApp();
      for (const threshold of [79.5, 0, 101, '80']) {
        const res = await post('/settings', { threshold }).expect(400);
        expect(res.body.error).toBe('threshold must be an integer 1–100');
      }
    });

    it.each([1, 100])('accepts and persists the threshold limit %i', async (threshold) => {
      await createApp();
      const res = await post('/settings', { threshold }).expect(200);
      expect(res.body.threshold).toBe(threshold);
      expect((await onDisk()).threshold).toBe(threshold);
    });

    it('rejects an order that repeats a machine, omits one or names a stranger', async () => {
      await createApp();
      await post('/entries', { entry: pro }).expect(200);
      for (const order of [['home', 'home'], ['home'], ['home', 'Pro', 'Ghost'], 'home']) {
        const res = await post('/settings', { order }).expect(400);
        expect(res.body.error).toBe('order must list configured machines once each');
      }
    });

    it('accepts and persists a full order, a strategy and a threshold', async () => {
      await createApp();
      await post('/entries', { entry: pro }).expect(200);
      const res = await post('/settings', { order: ['Pro', 'home'], strategy: 'runway', threshold: 65 }).expect(200);
      expect(res.body).toMatchObject({ order: ['Pro', 'home'], strategy: 'runway', threshold: 65 });
      expect((await onDisk())).toMatchObject({ order: ['Pro', 'home'], strategy: 'runway', threshold: 65 });
    });
  });

  describe('POST /home', () => {
    it('rejects an empty label', async () => {
      await createApp();
      const res = await post('/home', { label: '' }).expect(400);
      expect(res.body.error).toBe('label must be 1–24 characters');
    });

    it('persists a models list and GET reports it', async () => {
      await createApp();
      await post('/home', { models: ['opus'] }).expect(200);
      expect((await request(app!.getHttpServer()).get('/api/dashboards').expect(200)).body.home.models).toEqual(['opus']);
    });

    it('patches: an omitted key stays, null clears, label and account are trimmed', async () => {
      await createApp();
      await post('/home', { label: '  Max ', account: ' me@x ', efforts: ['low'] }).expect(200);
      const res = await post('/home', { account: null, models: ['sonnet'] }).expect(200);
      expect(res.body.home).toMatchObject({ label: 'Max', account: null, models: ['sonnet'], efforts: ['low'] });
    });

    it('rejects a models list outside the known ones', async () => {
      await createApp();
      const res = await post('/home', { models: ['gpt'] }).expect(400);
      expect(res.body.error).toMatch(/^models must be a non-empty subset of/);
    });

    it.each<[string, unknown]>([
      ['an unknown effort', ['turbo']],
      ['an empty list', []],
      ['a bare string', 'low']
    ])('rejects efforts given as %s', async (_label, efforts) => {
      await createApp();
      const res = await post('/home', { efforts }).expect(400);
      expect(res.body.error).toMatch(/^efforts must be a non-empty subset of/);
    });

    it('takes a 24-character label and rejects a 25-character one, keeping what is stored', async () => {
      await createApp();
      const label = 'x'.repeat(24);
      expect((await post('/home', { label }).expect(200)).body.home.label).toBe(label);
      expect((await post('/home', { label: 'y'.repeat(25) }).expect(400)).body.error).toBe('label must be 1–24 characters');
      expect(await onDisk()).toMatchObject({ home: { label } });
    });

    it('rejects an account that is not a string', async () => {
      await createApp();
      const res = await post('/home', { account: 7 }).expect(400);
      expect(res.body.error).toBe('account must be a string');
    });

    it('takes a 40-character account and rejects a 41-character one, keeping what is stored', async () => {
      await createApp();
      const account = 'a'.repeat(40);
      expect((await post('/home', { account }).expect(200)).body.home.account).toBe(account);
      expect((await post('/home', { account: 'b'.repeat(41) }).expect(400)).body.error).toBe('account must be at most 40 characters');
      expect(await onDisk()).toMatchObject({ home: { account } });
    });

    // A form that empties the field sends the empty string, not `null` — and the key must leave the document, not sit there as ''.
    it.each(['', '   '])('clears the stored account on %p, keeping the label', async (account) => {
      await createApp();
      await post('/home', { label: 'Max', account: 'me@x' }).expect(200);
      const res = await post('/home', { account }).expect(200);
      expect(res.body.home).toMatchObject({ label: 'Max', account: null });
      expect((await onDisk()) as unknown as { home: unknown }).toHaveProperty('home', { label: 'Max' });
    });
  });

  // The save table of the account pick: the id is checked against the home dashboard's own list, and its name is stored beside it as the label every other
  // surface already shows.
  describe('POST /home with an accountId', () => {
    let fetchMock: jest.SpyInstance;
    const listAnswers = (answer: () => Promise<Response>): void => {
      fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation((() => answer()) as typeof fetch);
    };
    const listed = (body: unknown = accountsBody()) => async () => new Response(JSON.stringify(body), { status: 200 });
    const home = async () => ((await onDisk()) as unknown as { home?: unknown }).home;

    beforeEach(() => {
      process.env.BM_AGENTS = 'on';
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('stores a listed, signed-in id with its name, and the view carries both', async () => {
      await createApp();
      listAnswers(listed());
      const res = await post('/home', { accountId: ACCOUNT_B }).expect(200);
      expect(await home()).toEqual({ accountId: ACCOUNT_B, account: 'Studio Secondary' });
      expect(res.body.home).toMatchObject({ accountId: ACCOUNT_B, account: 'Studio Secondary' });
    });

    it('cuts a name over 40 characters to 40', async () => {
      await createApp();
      listAnswers(listed(accountsBody({ accounts: [{ ...accountB, name: 'n'.repeat(41) }] })));
      await post('/home', { accountId: ACCOUNT_B }).expect(200);
      expect(await home()).toEqual({ accountId: ACCOUNT_B, account: 'n'.repeat(40) });
    });

    it('null clears the id and the name, without asking the dashboard', async () => {
      writeFixture({ home: { label: 'Max', accountId: ACCOUNT_B, account: 'Studio Secondary' } });
      await createApp();
      listAnswers(listed());
      const res = await post('/home', { accountId: null }).expect(200);
      expect(await home()).toEqual({ label: 'Max' });
      expect(res.body.home).toMatchObject({ accountId: null, account: null });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each<[string, unknown]>([
      ['an id the dashboard does not list', 'dddddddd-0000-4000-8000-00000000000d'],
      ['a value that is no id', '../x'],
      ['a number', 7]
    ])('refuses %s as an unknown account', async (_label, accountId) => {
      await createApp();
      listAnswers(listed());
      expect((await post('/home', { accountId }).expect(400)).body.error).toBe('unknown account');
      expect(await home()).toBeUndefined();
    });

    it('refuses an account without a login by its name', async () => {
      await createApp();
      listAnswers(listed());
      expect((await post('/home', { accountId: ACCOUNT_C }).expect(400)).body.error).toBe('Old Login has no login on this machine');
      expect(await home()).toBeUndefined();
    });

    it.each<[string, () => Promise<Response>]>([
      ['cannot be reached', async () => Promise.reject(new TypeError('fetch failed'))],
      ['has no such route', async () => new Response('', { status: 404 })]
    ])('is a 502 when the dashboard %s', async (_label, answer) => {
      await createApp();
      listAnswers(answer);
      expect((await post('/home', { accountId: ACCOUNT_B }).expect(502)).body.error).toBe('cannot check the account: the dashboard did not answer');
      expect(await home()).toBeUndefined();
    });

    it('account text alone is stored as before and clears the id', async () => {
      writeFixture({ home: { accountId: ACCOUNT_B, account: 'Studio Secondary' } });
      await createApp();
      await post('/home', { account: 'me@x' }).expect(200);
      expect(await home()).toEqual({ account: 'me@x' });
    });

    it('refuses both keys together', async () => {
      await createApp();
      listAnswers(listed());
      const res = await post('/home', { account: 'me', accountId: ACCOUNT_B }).expect(400);
      expect(res.body.error).toBe('send account or accountId, not both');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    // A label edit must save while the dashboard is down, and must not re-judge a pick whose login has gone since.
    it('a body with only a label asks nobody and keeps a stored pick whose account has no login', async () => {
      writeFixture({ home: { accountId: ACCOUNT_C, account: 'Old Login' } });
      await createApp();
      listAnswers(listed());
      await post('/home', { label: 'Max' }).expect(200);
      expect(await home()).toEqual({ label: 'Max', accountId: ACCOUNT_C, account: 'Old Login' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a malformed field beside the id is refused before the dashboard is asked', async () => {
      await createApp();
      listAnswers(listed());
      await post('/home', { accountId: ACCOUNT_B, label: '' }).expect(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('with the store down it is a 503 before the dashboard is asked', async () => {
      await createApp();
      listAnswers(listed());
      await withMongoDown(app!, async () => {
        expect((await post('/home', { accountId: ACCOUNT_B }).expect(503)).body).toEqual({ error: 'database unavailable' });
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('GET /accounts answers the list, and no list as a 200 too', async () => {
      await createApp();
      listAnswers(listed());
      const res = await request(app!.getHttpServer()).get('/api/dashboards/accounts').expect(200);
      expect(res.body.accounts.map((a: { id: string }) => a.id)).toEqual([ACCOUNT_A, ACCOUNT_B, ACCOUNT_C]);
      expect(res.body.defaultId).toBe(ACCOUNT_B);
      expect(res.text).not.toContain('@');
      expect(res.text).not.toContain(HOME_TOKEN);
      jest.restoreAllMocks();
      listAnswers(async () => Promise.reject(new TypeError('fetch failed')));
      expect((await request(app!.getHttpServer()).get('/api/dashboards/accounts').expect(200)).body).toEqual({ accounts: null, defaultId: null });
    });
  });

  // #349: the reader's repair is a view, never written back. Every write edits the raw file and keeps what it did not change — a row the reader dropped as
  // invalid, a later duplicate it shadowed, a row past the cap, an unknown top-level key and an unknown home key.
  // The saving table of an entry ON THIS MACHINE (its url is Home's own): it picks an account the way Home does, from Home's own list, and takes no text label;
  // an entry on another machine takes no pick. Locality is judged on the request's url, so a move away drops the pick.
  describe('POST /entries on this machine', () => {
    const HOME_URL = 'http://home-dash.test:4173';
    let fetchMock: jest.SpyInstance;
    const listAnswers = (answer: () => Promise<Response>): void => {
      fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation((() => answer()) as typeof fetch);
    };
    const listed = (body: unknown = accountsBody()) => async () => new Response(JSON.stringify(body), { status: 200 });
    const rows = async () => ((await onDisk()) as unknown as { dashboards: Record<string, unknown>[] }).dashboards;
    const local = (extra: Record<string, unknown> = {}) => ({ name: 'S', url: HOME_URL, ...extra });

    beforeEach(() => {
      process.env.BM_AGENTS = 'on';
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('stores a listed, signed-in pick with its name', async () => {
      await createApp();
      listAnswers(listed());
      const res = await post('/entries', { entry: local({ accountId: ACCOUNT_A }) }).expect(200);
      expect((await rows())[0]).toMatchObject({ name: 'S', accountId: ACCOUNT_A, account: 'Studio Main' });
      expect(res.body.dashboards[0]).toMatchObject({ local: true, accountId: ACCOUNT_A, account: 'Studio Main' });
    });

    it('keeps the stored pick on a rename that sends no accountId, asking nobody', async () => {
      writeFixture({ dashboards: [{ ...local(), accountId: ACCOUNT_A, account: 'Studio Main' }] });
      await createApp();
      listAnswers(async () => Promise.reject(new TypeError('fetch failed')));
      await post('/entries', { entry: { name: 'T', url: HOME_URL }, replaces: 'S' }).expect(200);
      expect((await rows())[0]).toMatchObject({ name: 'T', accountId: ACCOUNT_A, account: 'Studio Main' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('clears both keys on accountId null', async () => {
      writeFixture({ dashboards: [{ ...local(), accountId: ACCOUNT_A, account: 'Studio Main' }] });
      await createApp();
      await post('/entries', { entry: local({ accountId: null }), replaces: 'S' }).expect(200);
      const [row] = await rows();
      expect(row).not.toHaveProperty('accountId');
      expect(row).not.toHaveProperty('account');
    });

    it('drops a text account saved before local entries, on a save that sends neither key', async () => {
      writeFixture({ dashboards: [{ ...local(), bmUrl: 'http://home-dash.test:5177', host: 'TimifySecondary', account: 'Timify Secondary' }] });
      await createApp();
      await post('/entries', { entry: local(), replaces: 'S' }).expect(200);
      expect((await rows())[0]).not.toHaveProperty('account');
    });

    it.each([['x'], ['']])('refuses account text %j on this machine, writing nothing', async (account) => {
      await createApp();
      const res = await post('/entries', { entry: local({ account }) }).expect(400);
      expect(res.body.error).toBe('a dashboard on this machine picks its account; it takes no account text');
      expect((await onDisk()).dashboards ?? []).toEqual([]);
    });

    it('refuses an accountId on another machine, writing nothing; null there stores none', async () => {
      await createApp();
      const res = await post('/entries', { entry: { name: 'Linux', url: 'http://linux:4173', accountId: ACCOUNT_A } }).expect(400);
      expect(res.body.error).toBe("accountId is only for an entry on this machine's dashboard");
      expect((await onDisk()).dashboards ?? []).toEqual([]);
      await post('/entries', { entry: { name: 'Linux', url: 'http://linux:4173', accountId: null } }).expect(200);
      expect((await rows())[0]).not.toHaveProperty('accountId');
    });

    it('refuses a pick with no login, an unknown id, and answers 502 when the list is unavailable', async () => {
      await createApp();
      listAnswers(listed());
      expect((await post('/entries', { entry: local({ accountId: ACCOUNT_C }) }).expect(400)).body.error).toBe('Old Login has no login on this machine');
      expect((await post('/entries', { entry: local({ accountId: 'dddddddd-0000-4000-8000-00000000000d' }) }).expect(400)).body.error).toBe('unknown account');
      expect((await post('/entries', { entry: local({ accountId: 'bad id!' }) }).expect(400)).body.error).toBe('unknown account');
      jest.restoreAllMocks();
      listAnswers(async () => new Response('', { status: 404 }));
      expect((await post('/entries', { entry: local({ accountId: ACCOUNT_A }) }).expect(502)).body.error).toBe('cannot check the account: the dashboard did not answer');
      expect((await onDisk()).dashboards ?? []).toEqual([]);
    });

    it('drops the pick when the entry moves to another machine', async () => {
      writeFixture({ dashboards: [{ ...local(), accountId: ACCOUNT_A, account: 'Studio Main' }] });
      await createApp();
      await post('/entries', { entry: { name: 'S', url: 'http://linux:4173' }, replaces: 'S' }).expect(200);
      expect((await rows())[0]).not.toHaveProperty('accountId');
    });

    it('leaves a remote text label as it was', async () => {
      await createApp();
      await post('/entries', { entry: { name: 'Linux', url: 'http://linux:4173', account: 'Pro' } }).expect(200);
      expect((await rows())[0]).toMatchObject({ name: 'Linux', account: 'Pro' });
      expect((await rows())[0]).not.toHaveProperty('accountId');
    });
  });

  describe('a write keeps what the reader dropped', () => {
    const alpha = { ...pro, name: 'alpha', host: 'alpha-host' };
    const invalid = { name: 'Bad', url: 'not a url' };
    const dupe = { ...pro, name: 'ALPHA', host: 'alpha-dupe' };
    const fixture = { dashboards: [alpha, invalid, dupe], order: ['alpha', 'home'], home: { flavour: 'kept' }, note: 'keep me' };
    const disk = async (): Promise<Record<string, unknown> & { dashboards: Record<string, unknown>[] }> => (await onDisk()) as never;

    const view = async (): Promise<DashboardsView> => (await request(app!.getHttpServer()).get('/api/dashboards').expect(200)).body as DashboardsView;

    it('a threshold save leaves every raw row and the unknown key alone', async () => {
      writeFixture(fixture);
      await createApp();
      const res = await post('/settings', { threshold: 42 }).expect(200);
      expect(res.body.dashboards.map((d: { name: string }) => d.name)).toEqual(['alpha']);
      const after = await disk();
      expect(after.dashboards).toEqual(fixture.dashboards);
      expect(after.note).toBe('keep me');
      expect(after.home).toEqual({ flavour: 'kept' });
      expect(after.threshold).toBe(42);
    });

    it('a home label save patches the raw home, keeping its unknown key, and every row', async () => {
      writeFixture(fixture);
      await createApp();
      await post('/home', { label: 'Max' }).expect(200);
      const after = await disk();
      expect(after.home).toEqual({ flavour: 'kept', label: 'Max' });
      expect(after.dashboards).toEqual(fixture.dashboards);
      expect(after.note).toBe('keep me');
    });

    it('a new entry is appended after every raw row', async () => {
      writeFixture(fixture);
      await createApp();
      await post('/entries', { entry: { ...pro, name: 'beta', host: 'beta-host' } }).expect(200);
      const after = await disk();
      expect(after.dashboards.slice(0, 3)).toEqual(fixture.dashboards);
      expect(after.dashboards[3]).toMatchObject({ name: 'beta', host: 'beta-host' });
      expect(after.note).toBe('keep me');
    });

    // #588 extends #420's rule to upsert: a rename or an update replaces the kept row in place AND drops every other raw row of the OLD name in any case —
    // the duplicate it shadowed would otherwise be promoted by the next read and revive under the name the person just renamed away from.
    it('a rename replaces the row in place, the order follows, and the duplicate it shadowed goes', async () => {
      writeFixture(fixture);
      await createApp();
      await post('/entries', { entry: { ...alpha, name: 'gamma' }, replaces: 'alpha' }).expect(200);
      const after = await disk();
      expect(after.dashboards.map((d) => d.name)).toEqual(['gamma', 'Bad']);
      expect(after.dashboards[1]).toEqual(invalid);
      expect(after.order).toEqual(['gamma', 'home']);
      expect(after.note).toBe('keep me');
    });

    it('renaming Box to Cox over [Box, box] leaves only Cox, on disk and in the view', async () => {
      const box = { ...pro, name: 'Box', host: 'box-host' };
      writeFixture({ dashboards: [box, { ...pro, name: 'box', host: 'box-dupe' }] });
      await createApp();
      await post('/entries', { entry: { ...box, name: 'Cox' }, replaces: 'Box' }).expect(200);
      expect((await disk()).dashboards.map((d) => d.name)).toEqual(['Cox']);
      expect((await view()).dashboards.map((d) => d.name)).toEqual(['Cox']);
    });

    it('an in-place update drops the shadowed duplicate and keeps rows of other names', async () => {
      const box = { ...pro, name: 'Box', host: 'box-host' };
      const dev = { ...pro, name: 'Dev', host: 'dev-host' };
      writeFixture({ dashboards: [box, { ...pro, name: 'box', host: 'box-dupe' }, dev] });
      await createApp();
      await post('/entries', { entry: { ...box, host: 'box-new' }, replaces: 'Box' }).expect(200);
      expect((await disk()).dashboards).toEqual([{ ...box, host: 'box-new' }, dev]);
    });

    it('a case-only rename over [Pro, pro] is the same entry: no 400, and only PRO is left', async () => {
      const p1 = { ...pro, name: 'Pro', host: 'pro-host' };
      writeFixture({ dashboards: [p1, { ...pro, name: 'pro', host: 'pro-dupe' }] });
      await createApp();
      await post('/entries', { entry: { ...p1, name: 'PRO' }, replaces: 'Pro' }).expect(200);
      expect((await disk()).dashboards.map((d) => d.name)).toEqual(['PRO']);
    });

    it('a rename leaves an invalid row and a past-the-cap row of other names byte-identical', async () => {
      const eight = Array.from({ length: 8 }, (_, i) => ({ ...pro, name: `M${i + 1}`, host: `m${i + 1}` }));
      const bad = { name: 'Bad', url: 'not a url' };
      const ninth = { ...pro, name: 'Nine', host: 'nine-host' };
      writeFixture({ dashboards: [...eight, bad, ninth] });
      await createApp();
      await post('/entries', { entry: { ...eight[0], name: 'Renamed' }, replaces: 'M1' }).expect(200);
      expect((await disk()).dashboards).toEqual([{ ...eight[0], name: 'Renamed' }, ...eight.slice(1), bad, ninth]);
    });

    // #420 reverses #349's delete: a name is one machine case-insensitively, so a delete removes every raw row of that name — the shadowed duplicate
    // included — and nothing the next read could promote under the same identity is left behind. `jira.json`'s deleteBoard has the same contract.
    it('a delete removes the machine: the kept row and the duplicate it shadowed both go, every other row and key stays', async () => {
      writeFixture(fixture);
      await createApp();
      await post('/entries/delete', { name: 'alpha' }).expect(200);
      const after = await disk();
      expect(after.dashboards).toEqual([invalid]);
      expect(after.order).toEqual(['home']);
      expect(after.note).toBe('keep me');
      expect(after.home).toEqual({ flavour: 'kept' });
      expect((await view()).dashboards).toEqual([]);
    });

    it('a delete naming the drawn row in another case is a 404, and the document is unchanged', async () => {
      writeFixture(fixture);
      await createApp();
      const before = JSON.stringify(await onDisk());
      const res = await post('/entries/delete', { name: 'ALPHA' }).expect(404);
      expect(res.body.error).toBe('no dashboard named "ALPHA"');
      expect(JSON.stringify(await onDisk())).toBe(before);
    });

    it('a delete removes a half-broken row of the same name on either side of the kept row', async () => {
      const box = { ...pro, name: 'Box', host: 'box-host' };
      const beta = { ...pro, name: 'beta', host: 'beta-host' };
      writeFixture({ dashboards: [{ name: 'box', url: 'not a url' }, box, { name: 'BOX', url: 'not a url' }, beta] });
      await createApp();
      await post('/entries/delete', { name: 'Box' }).expect(200);
      expect((await disk()).dashboards).toEqual([beta]);
    });

    it('a delete leaves every row the name match must not touch, in order', async () => {
      const box = { ...pro, name: 'Box', host: 'box-host' };
      const rest = [3, null, { name: 7 }, { name: 'Bad', url: 'not a url' }];
      writeFixture({ dashboards: [box, ...rest] });
      await createApp();
      await post('/entries/delete', { name: 'Box' }).expect(200);
      expect((await disk()).dashboards).toEqual(rest);
    });

    it('a delete removes a duplicate of that name past the cap too', async () => {
      const eight = Array.from({ length: 8 }, (_, i) => ({ ...pro, name: `M${i + 1}`, host: `m${i + 1}` }));
      writeFixture({ dashboards: [...eight, { ...pro, name: 'm1', host: 'm1-dupe' }] });
      await createApp();
      await post('/entries/delete', { name: 'M1' }).expect(200);
      expect((await disk()).dashboards).toEqual(eight.slice(1));
      expect((await view()).dashboards.map((d) => d.name)).toEqual(['M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8']);
    });

    // A ninth row of ANOTHER name is another machine nobody asked to delete: it stays, and the freed slot draws it. That is the cap working, not a revival.
    it('a delete keeps a row of another name past the cap, and the view promotes it', async () => {
      const nine = Array.from({ length: 9 }, (_, i) => ({ ...pro, name: `M${i + 1}`, host: `m${i + 1}` }));
      writeFixture({ dashboards: nine });
      await createApp();
      await post('/entries/delete', { name: 'M1' }).expect(200);
      expect((await disk()).dashboards).toEqual(nine.slice(1));
      expect((await view()).dashboards.map((d) => d.name)).toEqual(['M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9']);
    });

    it('a threshold save keeps all nine valid rows on disk while the view still shows eight', async () => {
      const nine = Array.from({ length: 9 }, (_, i) => ({ ...pro, name: `M${i + 1}`, host: `m${i + 1}` }));
      writeFixture({ dashboards: nine });
      await createApp();
      const res = await post('/settings', { threshold: 55 }).expect(200);
      expect(res.body.dashboards).toHaveLength(8);
      expect((await disk()).dashboards).toEqual(nine);
    });
  });

  describe('DashboardsService lookups', () => {
    const studio = { name: 'Studio', url: 'http://studio:4173', bmUrl: 'http://studio:4322', host: 'studio-mini' };
    let svc: DashboardsService;

    beforeEach(async () => {
      writeFixture({ dashboards: [pro, studio] });
      svc = (await createApp()).get(DashboardsService);
    });

    it('machines() is home first, then the remotes in configured order, with the cfg each is called through', async () => {
      process.env.BM_AGENTS = 'on';
      process.env.BM_AGENTS_TOKEN_STUDIO = 'tok-studio-789';
      const machines = await svc.machines();
      expect(machines.map((m) => m.id)).toEqual(['home', 'Pro', 'Studio']);
      expect(machines[0]).toMatchObject({
        label: 'Home',
        home: true,
        host: null,
        bmUrl: null,
        cfg: { enabled: true, url: 'http://home-dash.test:4173', token: HOME_TOKEN }
      });
      expect(machines[1]).toMatchObject({
        label: 'Pro',
        home: false,
        host: 'pro-mac',
        bmUrl: 'http://pro-mac:4322',
        cfg: { enabled: true, url: 'http://pro-mac:4173', token: PRO_TOKEN }
      });
      expect(machines[2].cfg.token).toBe('tok-studio-789');
    });

    it("carries home's picked account, and never one for a remote", async () => {
      await seedStore(app!, 'dashboards', { home: { accountId: ACCOUNT_B, account: 'Second' }, dashboards: [{ ...pro, accountId: ACCOUNT_A }, studio] });
      expect((await svc.machines()).map((m) => m.accountId)).toEqual([ACCOUNT_B, null, null]);
      const view = await svc.view();
      expect(view.home.accountId).toBe(ACCOUNT_B);
      expect(view.dashboards[0].accountId).toBeNull();
      await seedStore(app!, 'dashboards', { home: { account: 'Second' }, dashboards: [] });
      expect((await svc.machines())[0].accountId).toBeNull();
      expect((await svc.view()).home.accountId).toBeNull();
    });

    it('a remote with no token env var has an empty token, not an error; a remote is enabled exactly when home is', async () => {
      delete process.env.BM_AGENTS;
      const [home, , studioMachine] = await svc.machines();
      expect(studioMachine.cfg.token).toBe('');
      expect(home.cfg.enabled).toBe(false);
      expect(studioMachine.cfg.enabled).toBe(false);
    });

    it('machine() resolves undefined and any case of home to home, a remote by id, and a stranger to null', async () => {
      expect((await svc.machine(undefined))?.id).toBe('home');
      expect((await svc.machine('HOME'))?.id).toBe('home');
      expect((await svc.machine('Pro'))?.id).toBe('Pro');
      expect(await svc.machine('nope')).toBeNull();
    });

    it('byHost() matches a remote host exactly, and never home or a stranger', async () => {
      expect((await svc.byHost('pro-mac')).map((m) => m.id)).toEqual(['Pro']);
      expect((await svc.byHost('studio-mini')).map((m) => m.id)).toEqual(['Studio']);
      expect(await svc.byHost('ghost')).toEqual([]);
      expect(await svc.byHost(undefined)).toEqual([]);
    });

    // #877 — two dashboards on one computer. Answering the first alone let its `no live session` speak for a session the second was running.
    it('byHost() answers every remote that carries the host, in stored order', async () => {
      await seedStore(app!, 'dashboards', { dashboards: [pro, { ...studio, host: 'pro-mac' }] });
      expect((await svc.byHost('pro-mac')).map((m) => m.id)).toEqual(['Pro', 'Studio']);
    });

    it('settings() reads the stored document per call', async () => {
      expect(await svc.settings()).toEqual({ order: ['home', 'Pro', 'Studio'], strategy: 'prefer', threshold: 80 });
      await seedStore(app!, 'dashboards', { dashboards: [pro, studio], order: ['Studio', 'home', 'Pro'], strategy: 'headroom', threshold: 55 });
      expect(await svc.settings()).toEqual({ order: ['Studio', 'home', 'Pro'], strategy: 'headroom', threshold: 55 });
    });

    it('with the store down machines() is a 503, and homeAloneWhileDown reads home alone (fail closed)', async () => {
      await withMongoDown(app!, async () => {
        await expect(svc.machines()).rejects.toThrow('database unavailable');
        await expect(svc.settings()).rejects.toThrow('database unavailable');
        expect((await svc.machines(process.env, { homeAloneWhileDown: true })).map((m) => m.id)).toEqual(['home']);
        expect(await svc.byHost('pro-mac', process.env, { homeAloneWhileDown: true })).toEqual([]);
        expect(await svc.machine('Pro', process.env, { homeAloneWhileDown: true })).toBeNull();
        expect((await svc.machine(undefined, process.env, { homeAloneWhileDown: true }))?.id).toBe('home');
      });
    });
  });
});
