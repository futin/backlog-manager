/**
 * The home dashboard's `GET /api/accounts` answer, as three accounts whose figures never coincide: A is at 44/69, B at 15/6 and the dashboard's default, C has no
 * login. One fixture for every suite that reads the list, so "the reading came from the right account" is provable from the number alone. The keys this server
 * must not pass on (an address, a folder, a badge) are in it on purpose: an answer that spreads an entry instead of picking its fields carries them.
 */
export const ACCOUNT_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
export const ACCOUNT_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
export const ACCOUNT_C = 'cccccccc-0000-4000-8000-00000000000c';

const window = (utilization: number, resetsAt: string | null) => ({ utilization, resetsAt });

export const accountA = {
  accountUuid: ACCOUNT_A,
  number: 1,
  name: 'Studio Main',
  badge: '1',
  email: 'main@example.test',
  dir: '/Users/x/.claude',
  plan: 'Pro' as string | null,
  signedIn: true,
  usageStatus: 'ok',
  usage: { fiveHour: window(44, null), sevenDay: window(69, null) } as unknown
};
export const accountB = {
  ...accountA,
  accountUuid: ACCOUNT_B,
  number: 2,
  name: 'Studio Secondary',
  badge: '2',
  email: 'second@example.test',
  plan: 'Max 5×' as string | null,
  usage: { fiveHour: window(15, null), sevenDay: window(6, null) } as unknown
};
export const accountC = { ...accountA, accountUuid: ACCOUNT_C, number: 3, name: 'Old Login', badge: '3', plan: null, signedIn: false, usageStatus: 'signed-out', usage: null };

export const accountsBody = (over: Record<string, unknown> = {}) => ({
  accounts: [accountA, accountB, accountC] as unknown[],
  defaultAccountUuid: ACCOUNT_B as string | null,
  editable: true,
  machine: 'mac',
  ...over
});

/** The `dashboards` document of a board whose Home launches run on B — the account the suites pick, so a run whose driver is on A can never match it by luck. */
export const PICKED_B = { dashboards: [], home: { account: accountB.name, accountId: ACCOUNT_B } };

/**
 * Lays answers over whatever `global.fetch` a suite's own dashboard stub installed: a request whose path is a key gets that answer, every other request goes to
 * the stub. Called after the stub, and undone by the suite's own restore of the real `fetch`. Returns the paths it answered, in order.
 */
export function overlayDashboard(routes: Record<string, { status?: number; body?: unknown }>): string[] {
  const under = global.fetch;
  const answered: string[] = [];
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const route = routes[path];
    if (route === undefined) return under(input, init);
    answered.push(path);
    const status = route.status ?? 200;
    return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(route.body ?? {}) } as Response);
  }) as jest.Mock;
  return answered;
}
