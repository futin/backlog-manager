import { HomeAccountsService } from '../../server/src/agents/dashboards/home-accounts.service';
import { isAccountId, pickedAccountId } from '../../server/src/settings/home-account.util';
import { ACCOUNT_A, ACCOUNT_B, ACCOUNT_C, accountA, accountB, accountsBody } from '../helpers/accounts';

/**
 * The one read of the home dashboard's account list (`fetchAccountList` through `HomeAccountsService`), against a stubbed `fetch`. `read()` keeps the reasons a
 * list is missing apart, because the usage route treats a dashboard too old for the route differently from one that failed; `list()` is what the browser gets.
 */

const env = { ...process.env };
let fetchMock: jest.SpyInstance;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function stub(answer: () => Promise<Response>): void {
  fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation((() => answer()) as typeof fetch);
}
const NONE = { accounts: null, defaultId: null };

beforeEach(() => {
  process.env.BM_AGENTS = 'on';
  process.env.BM_AGENTS_URL = 'http://home-dash.test:4173';
  process.env.BM_AGENTS_TOKEN = 'tok-home-123';
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  process.env = { ...env };
});

describe('HomeAccountsService.list', () => {
  it('maps every account to its six fields, in order, with the default', async () => {
    stub(async () => json(accountsBody()));
    // toEqual on the whole answer: an e-mail, a folder or any other upstream key passed on fails here.
    expect(await new HomeAccountsService().list()).toEqual({
      accounts: [
        { id: ACCOUNT_A, name: 'Studio Main', plan: 'Pro', signedIn: true, fiveHourPct: 44, weekPct: 69 },
        { id: ACCOUNT_B, name: 'Studio Secondary', plan: 'Max 5×', signedIn: true, fiveHourPct: 15, weekPct: 6 },
        { id: ACCOUNT_C, name: 'Old Login', plan: null, signedIn: false, fiveHourPct: null, weekPct: null }
      ],
      defaultId: ACCOUNT_B
    });
    expect(fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).headers])).toEqual([
      ['http://home-dash.test:4173/api/accounts', { authorization: 'Bearer tok-home-123' }]
    ]);
  });

  it('clamps the percentages to 0–100', async () => {
    const usage = { fiveHour: { utilization: 130 }, sevenDay: { utilization: -2 } };
    stub(async () => json(accountsBody({ accounts: [{ ...accountA, usage }] })));
    expect((await new HomeAccountsService().list()).accounts?.[0]).toMatchObject({ fiveHourPct: 100, weekPct: 0 });
  });

  it('drops an entry without a valid id or a name and keeps the rest', async () => {
    const accounts = [{ ...accountA, accountUuid: '../x' }, { ...accountA, name: ' ' }, null, 7, accountB];
    stub(async () => json(accountsBody({ accounts })));
    expect((await new HomeAccountsService().list()).accounts?.map((a) => a.id)).toEqual([ACCOUNT_B]);
  });

  it('reads a default that is no account id as none', async () => {
    stub(async () => json(accountsBody({ defaultAccountUuid: '../x' })));
    expect((await new HomeAccountsService().list()).defaultId).toBeNull();
  });

  it.each<[string, () => Promise<Response>]>([
    ['a 404', async () => new Response('', { status: 404 })],
    ['a fetch that throws', async () => Promise.reject(new TypeError('fetch failed'))],
    ['a body without an accounts array', async () => json({ accounts: 'x' })]
  ])('answers no list for %s', async (_label, answer) => {
    stub(answer);
    expect(await new HomeAccountsService().list()).toEqual(NONE);
  });

  it('answers no list with BM_AGENTS off, and asks nobody', async () => {
    process.env.BM_AGENTS = 'off';
    stub(async () => json(accountsBody()));
    expect(await new HomeAccountsService().list()).toEqual(NONE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives up on a dashboard that hangs after 5 s', async () => {
    jest.useFakeTimers();
    stub(() => new Promise<Response>(() => undefined));
    let settled: unknown;
    const p = new HomeAccountsService().list().then((r) => (settled = r));
    await jest.advanceTimersByTimeAsync(4_999);
    expect(settled).toBeUndefined();
    await jest.advanceTimersByTimeAsync(2);
    await p;
    expect(settled).toEqual(NONE);
  });
});

describe('HomeAccountsService.read tells the missing lists apart', () => {
  it('absent for a 404: a dashboard too old for the route', async () => {
    stub(async () => new Response('', { status: 404 }));
    expect(await new HomeAccountsService().read()).toEqual({ kind: 'absent' });
  });

  it('off with BM_AGENTS off', async () => {
    delete process.env.BM_AGENTS;
    stub(async () => json(accountsBody()));
    expect(await new HomeAccountsService().read()).toEqual({ kind: 'off' });
  });

  it('failed for a 500 and for a body without the array', async () => {
    stub(async () => json({ error: 'x' }, 500));
    expect(await new HomeAccountsService().read()).toEqual({ kind: 'failed' });
    stub(async () => json([]));
    expect(await new HomeAccountsService().read()).toEqual({ kind: 'failed' });
  });

  it('failed for a hang', async () => {
    jest.useFakeTimers();
    stub(() => new Promise<Response>(() => undefined));
    const p = new HomeAccountsService().read();
    await jest.advanceTimersByTimeAsync(5_001);
    expect(await p).toEqual({ kind: 'failed' });
  });
});

describe('pickedAccountId and isAccountId', () => {
  it('reads the stored id', () => {
    expect(pickedAccountId({ home: { accountId: ACCOUNT_B, account: 'Studio Secondary' }, dashboards: [] })).toBe(ACCOUNT_B);
  });

  it.each<[string, unknown]>([
    ['no document', undefined],
    ['a document that is no object', 'x'],
    ['no home', { dashboards: [] }],
    ['a home without the key', { home: { account: 'me' } }],
    ['an id outside the rule', { home: { accountId: '../x' } }]
  ])('is null for %s', (_label, doc) => {
    expect(pickedAccountId(doc)).toBeNull();
  });

  it.each<[unknown, boolean]>([
    [ACCOUNT_A, true],
    ['a'.repeat(64), true],
    ['a'.repeat(65), false],
    ['', false],
    ['a b', false],
    [`${ACCOUNT_A}\n`, false],
    [7, false],
    [null, false]
  ])('isAccountId(%p) is %p', (value, expected) => {
    expect(isAccountId(value)).toBe(expected);
  });
});
