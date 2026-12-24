import { UsageService } from '../../server/src/agents/dashboards/usage.service';
import type { Machine } from '../../server/src/agents/dashboards/dashboards.service';
import { ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, accountA, accountB, accountsBody } from '../helpers/accounts';

/**
 * `UsageService.read` against a stubbed `fetch` (the dashboard repo is not available to a test, and a test must never reach a network). `NOW` is the clock the
 * service is handed, so ages are exact; the dashboard's two answers are the shapes `GET /api/account` and `GET /api/usage/profile` document.
 */

const NOW = Date.parse('2026-10-23T10:00:00.000Z');
const MIN = 60_000;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const machine = (url = 'http://pro-mac:4173'): Machine => ({
  id: 'Pro',
  label: 'Pro',
  home: false,
  host: 'pro-mac',
  account: null,
  accountId: null,
  models: [],
  efforts: [],
  off: false,
  cfg: { enabled: true, url, token: 'tok-pro-456' } as Machine['cfg'],
  bmUrl: 'http://pro-mac:4322'
});

const account = (
  fiveHour: unknown = { utilization: 12, resetsAt: iso(3 * 3_600_000) },
  sevenDay: unknown = { utilization: 28, resetsAt: iso(4 * 86_400_000) }
) => ({
  usageStatus: 'ok',
  usage: { fiveHour, sevenDay }
});
const profile = (over: Record<string, unknown> = {}) => ({ exhaustAt: null, walkAbsent: null, resetsAt: iso(4 * 86_400_000), ...over });

type Answers = { account?: unknown | (() => Promise<Response>); profile?: unknown | (() => Promise<Response>) };

let fetchMock: jest.SpyInstance;
const calls = (route: string) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(route)).length;

/** Stub fetch by route; a function answer is called as the response (so it can reject or hang), anything else is a 200 JSON body. */
function stub(answers: Answers): void {
  fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(((url: string) => {
    const route = String(url).endsWith('/api/account') ? answers.account : answers.profile;
    if (typeof route === 'function') return (route as () => Promise<Response>)();
    return Promise.resolve(new Response(JSON.stringify(route), { status: 200, headers: { 'content-type': 'application/json' } }));
  }) as typeof fetch);
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('UsageService.read — what counts as usage', () => {
  it('reads both windows as percents and a safe projection', async () => {
    stub({ account: account(), profile: profile() });
    const r = await new UsageService().read(machine(), NOW);
    expect(r.ageMs).toBe(0);
    expect(r.usage).toMatchObject({ fiveHour: { pct: 12 }, week: { pct: 28 }, projection: 'safe', exhaustAt: null });
    expect(r.usage?.fetchedAt).toBe(iso(0));
  });

  it("sends the machine's bearer token on both routes", async () => {
    stub({ account: account(), profile: profile() });
    await new UsageService().read(machine(), NOW);
    expect(fetchMock.mock.calls).toHaveLength(2);
    for (const [, init] of fetchMock.mock.calls) expect((init as RequestInit).headers).toEqual({ authorization: 'Bearer tok-pro-456' });
  });

  it('has no usage when signed out', async () => {
    stub({ account: { usageStatus: 'signed-out' }, profile: profile() });
    expect((await new UsageService().read(machine(), NOW)).usage).toBeNull();
  });

  it('has no usage when the answer carries none (SHOW_USAGE off)', async () => {
    stub({ account: { usageStatus: 'ok' }, profile: profile() });
    expect((await new UsageService().read(machine(), NOW)).usage).toBeNull();
  });

  it('has no usage when either window has a null utilization', async () => {
    stub({ account: account({ utilization: null, resetsAt: null }), profile: profile() });
    expect((await new UsageService().read(machine(), NOW)).usage).toBeNull();
    stub({ account: account(undefined, { utilization: null, resetsAt: null }), profile: profile() });
    expect((await new UsageService().read(machine('http://other:4173'), NOW)).usage).toBeNull();
  });

  it('clamps a utilization above 100 to 100', async () => {
    stub({ account: account({ utilization: 130, resetsAt: null }), profile: profile() });
    expect((await new UsageService().read(machine(), NOW)).usage?.fiveHour.pct).toBe(100);
  });
});

describe('UsageService.read — the projection', () => {
  it('runs out when exhaustAt falls before the weekly reset', async () => {
    stub({ account: account(), profile: profile({ exhaustAt: iso(2 * 86_400_000) }) });
    const r = await new UsageService().read(machine(), NOW);
    expect(r.usage?.projection).toBe('runs-out');
    expect(r.usage?.exhaustAt).toBe(iso(2 * 86_400_000));
  });

  it('is safe when exhaustAt is at or after the weekly reset', async () => {
    stub({ account: account(), profile: profile({ exhaustAt: iso(5 * 86_400_000) }) });
    expect((await new UsageService().read(machine(), NOW)).usage?.projection).toBe('safe');
  });

  it('is unknown for a walkAbsent reason', async () => {
    stub({ account: account(), profile: profile({ walkAbsent: 'no-rate' }) });
    expect((await new UsageService().read(machine(), NOW)).usage?.projection).toBe('unknown');
  });

  it('is unknown when the weekly reset is already past, even with a null exhaustAt', async () => {
    stub({ account: account(), profile: profile({ resetsAt: iso(-MIN) }) });
    expect((await new UsageService().read(machine(), NOW)).usage?.projection).toBe('unknown');
  });

  it('keeps the usage and reads the projection as unknown when only the profile fetch fails', async () => {
    stub({ account: account(), profile: () => Promise.reject(new Error('connect ECONNREFUSED')) });
    const r = await new UsageService().read(machine(), NOW);
    expect(r.usage).toMatchObject({ fiveHour: { pct: 12 }, week: { pct: 28 }, projection: 'unknown', exhaustAt: null });
  });

  // #643: a non-2xx threw without reading or cancelling the body, so its socket waited for the collector — on every failed profile read, every 60 s per
  // machine. `remote-board.util.ts`'s answer to the same thing is `res.body?.cancel()` before the throw.
  it('releases the body of a non-2xx profile answer, and still reads usage from the account', async () => {
    let cancels = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: () => undefined,
      cancel: () => {
        cancels += 1;
      }
    });
    stub({ account: account(), profile: () => Promise.resolve(new Response(body, { status: 404 })) });
    const r = await new UsageService().read(machine(), NOW);
    expect(cancels).toBe(1);
    expect(r.usage).toMatchObject({ fiveHour: { pct: 12 }, week: { pct: 28 }, projection: 'unknown', exhaustAt: null });
  });
});

describe('UsageService.read — the cache', () => {
  it('shares one fetch per route between concurrent reads of one dashboard', async () => {
    stub({ account: account(), profile: profile() });
    const svc = new UsageService();
    const [a, b] = await Promise.all([svc.read(machine(), NOW), svc.read(machine(), NOW)]);
    expect(a).toEqual(b);
    expect(calls('/api/account')).toBe(1);
    expect(calls('/api/usage/profile')).toBe(1);
  });

  it('keys the cache by the dashboard url', async () => {
    stub({ account: account(), profile: profile() });
    const svc = new UsageService();
    await Promise.all([svc.read(machine('http://a:4173'), NOW), svc.read(machine('http://b:4173'), NOW)]);
    expect(calls('/api/account')).toBe(2);
  });

  it('serves a second read within 60 s from the cache and refetches past it', async () => {
    stub({ account: account(), profile: profile() });
    const svc = new UsageService();
    await svc.read(machine(), NOW);
    const second = await svc.read(machine(), NOW + 59 * 1000);
    expect(calls('/api/account')).toBe(1);
    expect(second.ageMs).toBe(59_000);
    const third = await svc.read(machine(), NOW + 61 * 1000);
    expect(calls('/api/account')).toBe(2);
    expect(third.ageMs).toBe(0);
  });

  it('keeps the previous answer, aged, when a refetch fails', async () => {
    stub({ account: account(), profile: profile() });
    const svc = new UsageService();
    await svc.read(machine(), NOW);
    stub({ account: () => Promise.reject(new Error('connect ECONNREFUSED')), profile: profile() });
    const r = await svc.read(machine(), NOW + 5 * MIN);
    expect(r.ageMs).toBe(5 * MIN);
    expect(r.usage).toMatchObject({ fiveHour: { pct: 12 } });
  });

  it('keeps the previous answer when a refetch answers a non-200', async () => {
    stub({ account: account(), profile: profile() });
    const svc = new UsageService();
    await svc.read(machine(), NOW);
    stub({ account: () => Promise.resolve(new Response('nope', { status: 500 })), profile: profile() });
    expect((await svc.read(machine(), NOW + 2 * MIN)).usage).not.toBeNull();
  });

  it('reports no usage, with its age, once the kept answer is older than 10 minutes', async () => {
    stub({ account: account(), profile: profile() });
    const svc = new UsageService();
    await svc.read(machine(), NOW);
    stub({ account: () => Promise.reject(new Error('connect ECONNREFUSED')), profile: profile() });
    const r = await svc.read(machine(), NOW + 11 * MIN);
    expect(r).toEqual({ usage: null, ageMs: 11 * MIN });
  });

  it('answers no usage and no age when the first fetch fails', async () => {
    stub({ account: () => Promise.reject(new Error('connect ECONNREFUSED')), profile: profile() });
    expect(await new UsageService().read(machine(), NOW)).toEqual({ usage: null, ageMs: null });
  });
});

describe('UsageService.read — a dashboard that hangs (Review Focus 2)', () => {
  it('settles within the 5 s timeout with no usage', async () => {
    jest.useFakeTimers();
    stub({ account: () => new Promise<Response>(() => undefined), profile: () => new Promise<Response>(() => undefined) });
    let settled: { usage: unknown; ageMs: number | null } | undefined;
    const p = new UsageService().read(machine(), NOW).then((r: { usage: unknown; ageMs: number | null }) => (settled = r));
    await jest.advanceTimersByTimeAsync(4_999);
    expect(settled).toBeUndefined();
    await jest.advanceTimersByTimeAsync(2);
    await p;
    expect(settled).toEqual({ usage: null, ageMs: null });
  });

  it('keeps usage when only the profile hangs', async () => {
    jest.useFakeTimers();
    stub({ account: account(), profile: () => new Promise<Response>(() => undefined) });
    const p = new UsageService().read(machine(), NOW);
    await jest.advanceTimersByTimeAsync(5_001);
    const r = await p;
    expect(r.usage).toMatchObject({ fiveHour: { pct: 12 }, projection: 'unknown' });
  });
});

/** One account's figures (A 44/69, B 15/6), from the dashboard's list and the profile it answers for that account; the default account reads 12/28 by the old route. */
describe('UsageService.read — one account', () => {
  const home = (accountId: string | null = null): Machine => ({ ...machine('http://home:4173'), id: 'home', label: 'Home', home: true, accountId });
  type Route = unknown | (() => Promise<Response>);
  let asked: string[];
  let routes: Record<string, Route>;

  beforeEach(() => {
    asked = [];
    routes = { '/api/accounts': accountsBody(), '/api/account': account(), '/api/usage/profile': profile() };
    jest.spyOn(globalThis, 'fetch').mockImplementation(((url: string) => {
      const u = new URL(String(url));
      asked.push(`${u.pathname}${u.search}`);
      const route = routes[u.pathname];
      if (typeof route === 'function') return (route as () => Promise<Response>)();
      return Promise.resolve(new Response(JSON.stringify(route), { status: 200, headers: { 'content-type': 'application/json' } }));
    }) as typeof fetch);
  });
  const status = (code: number) => () => Promise.resolve(new Response('{}', { status: code }));
  const PAIR_B = ['/api/accounts', `/api/usage/profile?account=${ACCOUNT_B}`];

  it("reads the picked account's entry and profile, and never the default's route", async () => {
    const r = await new UsageService().read(home(ACCOUNT_B), NOW);
    expect(r).toMatchObject({ ageMs: 0, usage: { fiveHour: { pct: 15 }, week: { pct: 6 }, projection: 'safe', fetchedAt: iso(0) } });
    expect([...asked].sort()).toEqual(PAIR_B);
  });

  it('reads the default by the two routes it always used when no account is picked, or when `null` is asked for beside a pick', async () => {
    const svc = new UsageService();
    expect((await svc.read(home(), NOW)).usage).toMatchObject({ fiveHour: { pct: 12 }, week: { pct: 28 } });
    expect((await svc.read(home(ACCOUNT_B), NOW, null)).usage).toMatchObject({ fiveHour: { pct: 12 }, week: { pct: 28 } });
    expect([...asked].sort()).toEqual(['/api/account', '/api/usage/profile']);
  });

  it('keeps two accounts of one dashboard apart, and asks once per account inside the TTL', async () => {
    const svc = new UsageService();
    expect((await svc.read(home(ACCOUNT_B), NOW)).usage?.fiveHour.pct).toBe(15);
    expect((await svc.read(home(), NOW + 1_000, ACCOUNT_A)).usage?.fiveHour.pct).toBe(44);
    expect((await svc.read(home(ACCOUNT_B), NOW + 30_000)).usage?.fiveHour.pct).toBe(15);
    expect(asked).toHaveLength(4);
    expect(asked).toContain(`/api/usage/profile?account=${ACCOUNT_A}`);
  });

  it('shares one pair between concurrent reads of one account, and none between two', async () => {
    const svc = new UsageService();
    const [b1, b2, a] = await Promise.all([svc.read(home(ACCOUNT_B), NOW), svc.read(home(ACCOUNT_B), NOW), svc.read(home(ACCOUNT_A), NOW)]);
    expect([b1.usage?.week.pct, b2.usage?.week.pct, a.usage?.week.pct]).toEqual([6, 6, 69]);
    expect(asked).toHaveLength(4);
  });

  it('has no reading for an account the list does not hold, or whose status is not ok', async () => {
    expect((await new UsageService().read(home(ACCOUNT_C), NOW)).usage).toBeNull();
    routes['/api/accounts'] = accountsBody({ accounts: [accountA] });
    const r = await new UsageService().read(home(ACCOUNT_B), NOW);
    expect(r.usage).toBeNull();
    expect(r).not.toHaveProperty('listAbsent');
  });

  it('drops the figure of an account that has left the list, even one read before', async () => {
    const svc = new UsageService();
    await svc.read(home(ACCOUNT_B), NOW);
    routes['/api/accounts'] = accountsBody({ accounts: [accountA] });
    expect((await svc.read(home(ACCOUNT_B), NOW + 61_000)).usage).toBeNull();
  });

  it('has no reading when the list was never read, and keeps an earlier one ageing until the freshness limit when it fails later', async () => {
    routes['/api/accounts'] = status(500);
    expect(await new UsageService().read(home(ACCOUNT_B), NOW)).toEqual({ usage: null, ageMs: null });

    routes['/api/accounts'] = accountsBody();
    const svc = new UsageService();
    await svc.read(home(ACCOUNT_B), NOW);
    routes['/api/accounts'] = status(500);
    expect(await svc.read(home(ACCOUNT_B), NOW + 2 * MIN)).toMatchObject({ ageMs: 2 * MIN, usage: { fiveHour: { pct: 15 } } });
    expect(await svc.read(home(ACCOUNT_B), NOW + 11 * MIN)).toEqual({ usage: null, ageMs: 11 * MIN });
  });

  it('keeps the usage and reads the projection as unknown when only the profile fails', async () => {
    routes['/api/usage/profile'] = status(500);
    expect((await new UsageService().read(home(ACCOUNT_B), NOW)).usage).toMatchObject({ fiveHour: { pct: 15 }, projection: 'unknown' });
  });

  it('says the dashboard has no account list at all (404), and only then', async () => {
    routes['/api/accounts'] = status(404);
    const svc = new UsageService();
    expect(await svc.read(home(ACCOUNT_B), NOW)).toEqual({ usage: null, ageMs: null, listAbsent: true });
    expect(await svc.read(home(), NOW)).not.toHaveProperty('listAbsent');
  });

  it("reads no window it cannot trust: B's own null utilization is no usage", async () => {
    routes['/api/accounts'] = accountsBody({ accounts: [{ ...accountB, usage: { fiveHour: { utilization: null, resetsAt: null }, sevenDay: { utilization: 6, resetsAt: null } } }] });
    expect((await new UsageService().read(home(ACCOUNT_B), NOW)).usage).toBeNull();
  });
});
