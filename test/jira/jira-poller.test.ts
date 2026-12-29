import { homedir } from 'node:os';

import { JIRA_BOARD_CAP, JIRA_MENTIONS_WINDOW_DAYS, type JiraBoard, type JiraQuery } from '../../shared/types';
import { JIRA_RATE_LIMIT_DEFAULT_MS } from '../../server/src/jira/errors.util';
import { JIRA_BACKOFF_MAX_MS, JIRA_BACKOFF_MIN_MS, JiraBootState, nextBackoff } from '../../server/src/jira/identity';
import { JiraClient } from '../../server/src/jira/jira.client';
import { JIRA_ISSUE_FIELDS } from '../../server/src/jira/map-issue';
import {
  JIRA_DESCENDANT_ROUNDS,
  JIRA_PAGE_SIZE,
  JIRA_POLL_MS,
  JIRA_PREVIEW_CAP,
  JIRA_PREVIEW_TTL_MS,
  JIRA_QUERY_CAP,
  JIRA_ROOT_CAP,
  JIRA_SAVE_SWEEP_WAIT_MS,
  JIRA_SEARCH_LIMIT,
  JIRA_SEARCH_MAX_CHARS,
  JIRA_STATUSES_TTL_MS,
  JiraPollerService
} from '../../server/src/jira/poller.service';
import { mentionsJql } from '../../server/src/jira/mentions.util';
import { fakeJiraConfig, type FakeJiraConfig } from '../helpers/jira-config';
import { FakeJira, makeRawIssue, type FakeTransition, type JiraCall } from '../helpers/jira';
import { waitUntil } from '../helpers/wait-until';

/**
 * Jira phase 1 — `identity.ts` and `poller.service.ts` (spec §3, §5 and §8; plan Review Focus 2, 3 and 5; preflight rulings P1–P5, P13).
 *
 * Every sweep is driven by `await poller.tick()`, never by a real timer: the chain's `setTimeout` is observed only through `armed`, and every case shuts the
 * poller down afterwards so no link outlives its case. The clock is `Date.now`, mocked and moved by hand — the poller builds every instant from it, so the
 * fixtures below are arithmetic on `T0` and nothing here is a literal that ages.
 */

const T0 = Date.parse('2026-10-16T12:00:00Z');
const DAY = 86_400_000;
const EMAIL = 'ada@example.com';
const TOKEN = 't0k3n-SECRET';
const B1 = 'b_0123abcd';
const B2 = 'b_0123abce';
const Q1 = 'q_0123abcd';
const SPRINT = 'customfield_10020';
const SWEEP_FIELDS = [...JIRA_ISSUE_FIELDS, SPRINT];

const KEYS = ['BM_JIRA_SITE', 'BM_JIRA_EMAIL', 'BM_JIRA_TOKEN'] as const;

let fake: FakeJira;
let poller: JiraPollerService;
let now: number;
let cfg: FakeJiraConfig;
let saved: Record<string, string | undefined>;
/** Every call every case's fake saw — the token case reads the whole suite's log. */
const suiteCalls: JiraCall[] = [];

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  process.env.BM_JIRA_SITE = 'acme.atlassian.net';
  process.env.BM_JIRA_EMAIL = EMAIL;
  process.env.BM_JIRA_TOKEN = TOKEN;
  now = T0;
  cfg = fakeJiraConfig();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  fake = new FakeJira();
  poller = new JiraPollerService(new JiraClient(fake.fetch), cfg.repo);
});

afterEach(() => {
  poller.disarm();
  poller.onApplicationShutdown();
  suiteCalls.push(...fake.calls);
  jest.restoreAllMocks();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const iso = (ms: number) => new Date(ms).toISOString();

function board(over: Partial<JiraBoard> = {}): JiraBoard {
  return { id: B1, name: 'Payments', roots: [], queries: [], interval: '1m', ...over };
}

function writeConfig(boards: JiraBoard[], repos: Record<string, string[]> = {}): void {
  cfg.set({ boards, repos });
}

/** A short name per call, so a case can assert the exact sequence. */
function label(c: JiraCall): string {
  const u = new URL(c.url);
  if (u.hostname === 'acme.atlassian.net') return u.pathname === '/_edge/tenant_info' ? 'tenant_info' : 'site myself';
  const path = u.pathname.replace(/^\/ex\/jira\/[^/]+\/rest\/api\/3/, '');
  if (path === '/search/jql') return `search ${(c.body as { jql: string }).jql}`;
  return path.slice(1);
}

/**
 * The mentions step (Jira › Mentions) rides every tick it is due on — at once after boot, then every 3 minutes — so its search and comment reads would land
 * in every sequence this suite pins. They are `jira-mentions-poller.test.ts`'s to assert; these helpers see the board sweep, the boot and the routes only.
 */
const MENTIONS_JQL = mentionsJql('acc-1', JIRA_MENTIONS_WINDOW_DAYS);
const isMentionCall = (c: JiraCall) => (c.body as { jql?: string } | undefined)?.jql === MENTIONS_JQL || /\/issue\/[^/]+\/comment\?/.test(c.url);
const boardCalls = () => fake.calls.filter((c) => !isMentionCall(c));
const labels = () => boardCalls().map(label);
const searches = () => boardCalls().filter((c) => c.url.endsWith('/search/jql')).map((c) => (c.body as { jql: string }).jql);
const searchBodies = () => boardCalls().filter((c) => c.url.endsWith('/search/jql')).map((c) => c.body as Record<string, unknown>);
const isGatewayMyself = (url: string) => url.startsWith('https://api.atlassian.com/') && url.endsWith('/myself');
const isSearch = (url: string) => url.endsWith('/search/jql');
const keysOf = async (id = B1) => (await poller.boardIssues(id))?.issues.map((i) => i.key);

const BOOT = ['tenant_info', 'serverInfo', 'myself', 'site myself', 'field'];

/** The epic PAY-120 → stories PAY-131, PAY-134 → PAY-131's subtasks PAY-132, PAY-133. */
function seedTree(): void {
  const epic = { name: 'Epic', hierarchyLevel: 1, subtask: false };
  const sub = { name: 'Sub-task', hierarchyLevel: -1, subtask: true };
  const parent = (key: string) => ({ key, fields: { summary: `Summary of ${key}` } });
  fake.issues.set('PAY-120', makeRawIssue({ key: 'PAY-120', fields: { issuetype: epic } }));
  fake.issues.set('PAY-131', makeRawIssue({ key: 'PAY-131', fields: { parent: parent('PAY-120') } }));
  fake.issues.set('PAY-134', makeRawIssue({ key: 'PAY-134', fields: { parent: parent('PAY-120') } }));
  fake.issues.set('PAY-132', makeRawIssue({ key: 'PAY-132', fields: { parent: parent('PAY-131'), issuetype: sub } }));
  fake.issues.set('PAY-133', makeRawIssue({ key: 'PAY-133', fields: { parent: parent('PAY-131'), issuetype: sub } }));
}

/** `n` issues `<prefix>-<from>`…, seeded into the fake and returned as keys. */
function seedMany(n: number, prefix = 'PAY', from = 1, fields: Record<string, unknown> = {}): string[] {
  const keys: string[] = [];
  for (let i = from; i < from + n; i++) {
    const key = `${prefix}-${i}`;
    fake.issues.set(key, makeRawIssue({ key, fields }));
    keys.push(key);
  }
  return keys;
}

function query(jql: string, id = Q1, label = 'mine'): JiraQuery {
  return { id, label, jql };
}

/**
 * The board owes nothing more: the next tick, one poll later, searches no board. `armed` used to say this, but mentions now keep the chain armed whatever
 * the boards owe (Jira › Mentions spec "Poller arming"), so a case that pinned "nothing owed" through `armed` pins it here instead.
 */
async function expectBoardSpent(): Promise<void> {
  fake.calls.length = 0;
  now += JIRA_POLL_MS;
  await poller.tick();
  expect(searches()).toEqual([]);
}

/** Boot the poller with nothing configured, then forget the boot's calls. */
async function booted(): Promise<void> {
  await poller.tick();
  fake.calls.length = 0;
}

describe('constants', () => {
  it('are the numbers of the global constraints', () => {
    expect(JIRA_POLL_MS).toBe(15_000);
    expect(JIRA_QUERY_CAP).toBe(200);
    expect(JIRA_ROOT_CAP).toBe(200);
    expect(JIRA_BOARD_CAP).toBe(500);
    expect(JIRA_DESCENDANT_ROUNDS).toBe(2);
    expect(JIRA_SEARCH_LIMIT).toBe(20);
    expect(JIRA_SEARCH_MAX_CHARS).toBe(100);
    expect(JIRA_PAGE_SIZE).toBe(100);
    expect(JIRA_BACKOFF_MIN_MS).toBe(15_000);
    expect(JIRA_BACKOFF_MAX_MS).toBe(300_000);
  });
});

describe('unconfigured', () => {
  it('never arms, never calls, and says which key is missing', async () => {
    process.env.BM_JIRA_SITE = '';
    poller.arm();
    expect(poller.armed).toBe(false);
    await poller.tick();
    expect(fake.calls).toEqual([]);
    expect(poller.armed).toBe(false);
    expect(await poller.status()).toEqual({
      configured: false,
      configUnreadable: null,
      site: null,
      me: null,
      tokenKind: null,
      access: 'unconfigured',
      detail: 'BM_JIRA_SITE is not set',
      boards: [],
      repos: {},
      repoDefaults: {},
      projects: [],
      skills: [],
      builtinModels: {},
      calls: { sweep: 0, last429At: null },
      live: {},
      mentions: null,
      armed: false,
      home: null
    });
  });
});

describe('before the first tick', () => {
  it('reads as connecting, with no identity yet', async () => {
    const s = await poller.status();
    expect(s).toMatchObject({ configured: true, access: 'ok', detail: 'connecting', me: null, site: 'acme.atlassian.net', tokenKind: null });
    expect(fake.calls).toEqual([]);
  });
});

describe('boot, no boards', () => {
  it('asks the five boot calls once, in order, then the mentions check, and is still armed for mentions', async () => {
    await poller.tick();
    expect(labels()).toEqual(BOOT);
    // `labels()` leaves the mention calls out; the check is the one search after the boot, with the mentions JQL.
    expect(fake.calls.filter(isMentionCall).map((c) => (c.body as { jql: string }).jql)).toEqual([MENTIONS_JQL]);
    expect(fake.calls.findIndex(isMentionCall)).toBe(BOOT.length);
    expect(await poller.status()).toMatchObject({
      access: 'ok',
      detail: null,
      me: { accountId: 'acc-1', name: 'Ada Lovelace' },
      tokenKind: 'classic',
      // The five boot calls and the mentions search that runs at once after boot (Jira › Mentions spec "Poller arming").
      calls: { sweep: 6, last429At: null }
    });
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")

    fake.calls.length = 0;
    now += 60_000;
    await poller.tick();
    expect(fake.calls).toEqual([]);
  });

  it('records a scoped token when the site probe answers 401', async () => {
    fake.siteMyselfStatus = 401;
    await poller.tick();
    expect((await poller.status()).tokenKind).toBe('scoped');
  });

  it.each([
    ['403', () => (fake.siteMyselfStatus = 403)],
    ['500', () => (fake.siteMyselfStatus = 500)],
    ['a transport failure', () => (fake.failNext = (c) => (c.url.startsWith('https://acme.atlassian.net/rest/') ? 'transport' : null))]
  ])('leaves tokenKind null for the process on %s from the site probe, asked once', async (_, arrange) => {
    arrange();
    await poller.tick();
    const s = await poller.status();
    expect(s.tokenKind).toBeNull();
    expect(s.access).toBe('ok');
    expect(s.me).not.toBeNull();
    fake.failNext = null;
    fake.siteMyselfStatus = 200;
    now += 600_000;
    await poller.tick();
    expect(labels().filter((l) => l === 'site myself')).toHaveLength(1);
    expect((await poller.status()).tokenKind).toBeNull();
  });

  it('sends the site probe only after the gateway myself answered 200 — a bad token is not recorded as scoped (P2)', async () => {
    fake.siteMyselfStatus = 401;
    fake.failNext = (c) => (isGatewayMyself(c.url) ? { status: 401, body: { errorMessages: ['Client must be authenticated.'] } } : null);
    await poller.tick();
    expect(labels()).toEqual(['tenant_info', 'serverInfo', 'myself']);
    expect((await poller.status()).tokenKind).toBeNull();

    fake.failNext = null;
    now += JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    expect(labels().slice(3)).toEqual(['myself', 'site myself', 'field']);
    expect((await poller.status()).tokenKind).toBe('scoped');
  });
});

describe('boot failures', () => {
  async function expectOwed(): Promise<void> {
    const s = await poller.status();
    expect(s.me).toBeNull();
    expect(searches()).toEqual([]);
    expect(poller.armed).toBe(true);
  }

  beforeEach(() => writeConfig([board()]));

  it('tenant_info unreachable: unreachable with the error, and nothing else asked that tick (Review Focus 2)', async () => {
    fake.failNext = (c) => (c.url.endsWith('/_edge/tenant_info') ? 'transport' : null);
    await poller.tick();
    expect(labels()).toEqual(['tenant_info']);
    expect(await poller.status()).toMatchObject({ access: 'unreachable', detail: 'fetch failed' });
    await expectOwed();
  });

  it('tenant_info 404 (a mistyped host): unreachable, Jira answered 404, retried on the back-off', async () => {
    fake.failNext = (c) => (c.url.endsWith('/_edge/tenant_info') ? { status: 404 } : null);
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'unreachable', detail: 'Jira answered 404' });
    await expectOwed();
    now += JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    expect(labels()).toEqual(['tenant_info', 'tenant_info']);
  });

  it.each([
    ['deploymentType Server', () => (fake.deploymentType = 'Server')],
    ['a 404 on serverInfo', () => (fake.failNext = (c: { url: string }) => (c.url.endsWith('/serverInfo') ? { status: 404 } : null))]
  ])('%s: unsupported, final, and disarmed (P5)', async (_, arrange) => {
    arrange();
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'unsupported', detail: 'Jira Server/DC is not supported', me: null });
    expect(searches()).toEqual([]);
    expect(poller.armed).toBe(false);
    fake.calls.length = 0;
    fake.deploymentType = 'Cloud';
    fake.failNext = null;
    now += JIRA_BACKOFF_MAX_MS * 2;
    await poller.tick();
    poller.arm();
    expect(fake.calls).toEqual([]);
    expect(poller.armed).toBe(false);
  });

  it('myself 401: unauthorized with Jira’s message', async () => {
    fake.failNext = (c) => (isGatewayMyself(c.url) ? { status: 401, body: { errorMessages: ['Client must be authenticated.'] } } : null);
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'unauthorized', detail: 'Client must be authenticated.' });
    await expectOwed();
  });

  it('myself 403: forbidden', async () => {
    fake.failNext = (c) => (isGatewayMyself(c.url) ? { status: 403, body: { errorMessages: ['No.'] } } : null);
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'forbidden', detail: 'No.' });
    await expectOwed();
  });

  it('field 500: unreachable, Jira answered 500', async () => {
    fake.failNext = (c) => (c.url.endsWith('/field') ? { status: 500 } : null);
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'unreachable', detail: 'Jira answered 500' });
    await expectOwed();
  });
});

describe('back-off', () => {
  it('pins nextBackoff', () => {
    expect(nextBackoff(null)).toBe(15_000);
    expect(nextBackoff(15_000)).toBe(30_000);
    expect(nextBackoff(160_000)).toBe(300_000);
    expect(nextBackoff(300_000)).toBe(300_000);
  });

  it('JiraBootState: due when never asked or once the back-off has passed; a null access is unreachable', () => {
    const s = new JiraBootState();
    expect(s.due(T0)).toBe(true);
    s.fail(null, 'Jira answered 404', T0);
    expect(s).toMatchObject({ access: 'unreachable', detail: 'Jira answered 404', failedAt: T0, backoffMs: 15_000 });
    expect(s.due(T0 + 14_999)).toBe(false);
    expect(s.due(T0 + 15_000)).toBe(true);
  });

  it('waits 15 s, then doubles to a 5 min cap, and a success resets it', async () => {
    fake.failWith = 'transport';
    await poller.tick();
    expect(fake.calls).toHaveLength(1);

    now = T0 + 10_000;
    await poller.tick();
    expect(fake.calls).toHaveLength(1);
    now = T0 + 15_000;
    await poller.tick();
    expect(fake.calls).toHaveLength(2);

    let at = now;
    for (const gap of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
      const before = fake.calls.length;
      now = at + gap - 1;
      await poller.tick();
      expect(fake.calls).toHaveLength(before);
      now = at + gap;
      await poller.tick();
      expect(fake.calls).toHaveLength(before + 1);
      at = now;
    }

    // A success: the next tick past the back-off boots whole.
    fake.failWith = null;
    now = at + 300_000;
    fake.calls.length = 0;
    await poller.tick();
    expect(labels()).toEqual(BOOT);

    // ...and resets the back-off: a 401 on a later call waits 15 s again, not 5 min.
    writeConfig([board({ roots: ['PAY-1'] })]);
    fake.unauthorized = true;
    at = now;
    await poller.tick();
    expect((await poller.status()).access).toBe('unauthorized');
    fake.calls.length = 0;
    now = at + 14_999;
    await poller.tick();
    expect(fake.calls).toEqual([]);
    now = at + 15_000;
    await poller.tick();
    expect(labels()).toEqual(['myself']);
  });
});

describe('boards wait for boot', () => {
  it('searches nothing until every boot call has answered, then sweeps in that same tick', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    fake.failNext = (c) => (c.url.endsWith('/_edge/tenant_info') ? 'transport' : null);
    await poller.tick();
    expect(searches()).toEqual([]);
    expect(await poller.boardIssues(B1)).toEqual({ issues: [], polledAt: null });

    fake.failNext = null;
    now += JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    expect(labels().slice(1, 6)).toEqual(BOOT);
    expect(searches()[0]).toBe('key = "PAY-120"');
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(now));
  });
});

describe('whole-board versus per-entry failures', () => {
  beforeEach(async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] }), board({ id: B2, name: 'Ops', roots: ['PAY-131'] })]);
    await poller.tick();
    expect(await keysOf()).toHaveLength(5);
    fake.calls.length = 0;
    now += 60_000;
  });

  it.each([
    ['a transport failure', 'transport' as const, 'fetch failed'],
    ['a 500', { status: 500 }, 'Jira answered 500']
  ])('%s keeps the last good list and polledAt, marks unreachable and ends the sweep', async (_, answer, detail) => {
    fake.failNext = (c) => (isSearch(c.url) ? answer : null);
    await poller.tick();
    expect(await keysOf()).toHaveLength(5);
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(T0));
    expect(await poller.status()).toMatchObject({ access: 'unreachable', detail });
    // The sweep ended at the first board: the second was not searched.
    expect(searches()).toEqual(['key = "PAY-120"']);

    // The next good sweep puts access back.
    fake.failNext = null;
    now += JIRA_POLL_MS;
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'ok', detail: null });
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(now));
  });

  it.each([400, 403, 404])('a %i on one root is that root’s failure; the rest proceeds and access is unchanged', async (status) => {
    writeConfig([board({ roots: ['PAY-131', 'PAY-120'] })]);
    fake.failNext = (c) =>
      isSearch(c.url) && (c.body as { jql: string }).jql === 'key = "PAY-131"' ? { status, body: { errorMessages: [`refused ${status}`] } } : null;
    await poller.tick();
    const s = await poller.status();
    expect(s.access).toBe('ok');
    expect(s.boards[0].failures).toEqual([{ kind: 'root', id: 'PAY-131', message: `refused ${status}` }]);
    expect(await keysOf()).toEqual(['PAY-120', 'PAY-131', 'PAY-134', 'PAY-132', 'PAY-133']);
    expect(s.boards[0].polledAt).toBe(iso(now));
  });
});

describe('a 401 on a later call', () => {
  it('resets me, reads unauthorized, keeps the list and restarts the boot retry', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    now += 60_000;
    fake.unauthorized = true;
    await poller.tick();
    const s = await poller.status();
    expect(s).toMatchObject({ me: null, access: 'unauthorized', detail: 'Unauthorized' });
    expect(await keysOf()).toHaveLength(5);
    expect(s.boards[0].polledAt).toBe(iso(T0));
    expect(poller.armed).toBe(true);

    fake.unauthorized = false;
    fake.calls.length = 0;
    now += JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    // Only `myself` is re-asked (the token kind was decided once), then the board is swept again in the same tick.
    expect(labels()[0]).toBe('myself');
    expect(labels()).not.toContain('site myself');
    expect(await poller.status()).toMatchObject({ access: 'ok', me: { accountId: 'acc-1', name: 'Ada Lovelace' } });
    expect(searches()[0]).toBe('key = "PAY-120"');
  });
});

describe('one root', () => {
  it('walks the root, its children and grandchildren — two rounds and no third', async () => {
    seedTree();
    const b = board({ roots: ['PAY-120'] });
    writeConfig([b]);
    await poller.tick();
    expect(await keysOf()).toEqual(['PAY-120', 'PAY-131', 'PAY-134', 'PAY-132', 'PAY-133']);
    expect(searches()).toEqual(['key = "PAY-120"', 'parent in ("PAY-120")', 'parent in ("PAY-131", "PAY-134")']);
    for (const body of searchBodies()) {
      expect(body.fields).toEqual(SWEEP_FIELDS);
      expect(body.maxResults).toBe(100);
    }
    expect((await poller.status()).boards[0]).toEqual({ ...b, polledAt: iso(T0), count: 5, truncated: false, failures: [] });
  });
});

describe('a root Jira does not know', () => {
  beforeEach(() => seedTree());

  it('is a failure when Jira answers no issue, and the other root is walked (P3)', async () => {
    writeConfig([board({ roots: ['ZZZ-1', 'PAY-120'] })]);
    await poller.tick();
    expect((await poller.status()).boards[0].failures).toEqual([{ kind: 'root', id: 'ZZZ-1', message: 'Jira knows no issue ZZZ-1' }]);
    expect(await keysOf()).toHaveLength(5);
  });

  it('carries Jira’s message when the root search answers 400', async () => {
    writeConfig([board({ roots: ['PAY-120'] })]);
    fake.failNext = (c) => (isSearch(c.url) ? { status: 400, body: { errorMessages: ["An issue with key 'PAY-120' does not exist."] } } : null);
    await poller.tick();
    expect((await poller.status()).boards[0].failures[0].message).toBe("An issue with key 'PAY-120' does not exist.");
  });

  it('is a failure when its walk hits 403, while the rest of the board proceeds and access stays ok', async () => {
    writeConfig([board({ roots: ['PAY-120', 'PAY-131'] })]);
    fake.failNext = (c) =>
      isSearch(c.url) && (c.body as { jql: string }).jql === 'parent in ("PAY-120")' ? { status: 403, body: { errorMessages: ['Not yours.'] } } : null;
    await poller.tick();
    const s = await poller.status();
    expect(s.access).toBe('ok');
    expect(s.boards[0].failures).toEqual([{ kind: 'root', id: 'PAY-120', message: 'Not yours.' }]);
    expect(await keysOf()).toEqual(expect.arrayContaining(['PAY-131', 'PAY-132', 'PAY-133']));
  });
});

describe('one query', () => {
  it('sends the JQL verbatim', async () => {
    seedTree();
    fake.answers.set('assignee = currentUser()', ['PAY-131', 'PAY-134']);
    writeConfig([board({ queries: [query('assignee = currentUser()')] })]);
    await poller.tick();
    expect(searchBodies()).toEqual([{ jql: 'assignee = currentUser()', fields: SWEEP_FIELDS, maxResults: 100 }]);
    expect(await keysOf()).toEqual(['PAY-131', 'PAY-134']);
  });

  it('is a query failure when Jira refuses it with 400', async () => {
    writeConfig([board({ queries: [query('sprnt = 1')] })]);
    await poller.tick();
    expect((await poller.status()).boards[0].failures).toEqual([
      { kind: 'query', id: Q1, message: "Field 'sprnt' does not exist or you do not have permission to view it." }
    ]);
  });
});

describe('paging and the caps', () => {
  it('a query of 250 pages twice and keeps 200, silently', async () => {
    fake.answers.set('project = PAY', seedMany(250));
    writeConfig([board({ queries: [query('project = PAY')] })]);
    await poller.tick();
    const bodies = searchBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[0].nextPageToken).toBeUndefined();
    expect(bodies[1].nextPageToken).toBe('p1');
    expect(await keysOf()).toHaveLength(200);
    expect((await poller.status()).boards[0].truncated).toBe(false);
  });

  it('a page claiming isLast: false with no token ends the walk at that page (Review Focus 3)', async () => {
    fake.answers.set('project = PAY', seedMany(150));
    fake.omitNextPageToken = true;
    writeConfig([board({ queries: [query('project = PAY')] })]);
    await poller.tick();
    expect(searchBodies()).toHaveLength(1);
    expect(await keysOf()).toHaveLength(100);
    expect((await poller.status()).boards[0].truncated).toBe(false);
  });

  it('a root with 250 children keeps 200, the root counting as the first', async () => {
    fake.issues.set('PAY-1000', makeRawIssue({ key: 'PAY-1000' }));
    seedMany(250, 'PAY', 1, { parent: { key: 'PAY-1000', fields: { summary: 'root' } } });
    writeConfig([board({ roots: ['PAY-1000'] })]);
    await poller.tick();
    const keys = (await keysOf())!;
    expect(keys).toHaveLength(200);
    expect(keys[0]).toBe('PAY-1000');
    expect(keys[199]).toBe('PAY-199');
    expect(searches()).toEqual(['key = "PAY-1000"', 'parent in ("PAY-1000")', 'parent in ("PAY-1000")']);
    expect((await poller.status()).boards[0].truncated).toBe(false);
  });

  it('three queries of 200 cap the board at 500, in query order, truncated', async () => {
    fake.answers.set('q one', seedMany(200, 'AAA', 1));
    fake.answers.set('q two', seedMany(200, 'BBB', 1));
    fake.answers.set('q three', seedMany(200, 'CCC', 1));
    writeConfig([
      board({ queries: [query('q one', 'q_00000001', 'one'), query('q two', 'q_00000002', 'two'), query('q three', 'q_00000003', 'three')] })
    ]);
    await poller.tick();
    const keys = (await keysOf())!;
    expect(keys).toHaveLength(500);
    expect(keys[0]).toBe('AAA-1');
    expect(keys[200]).toBe('BBB-1');
    expect(keys[400]).toBe('CCC-1');
    expect(keys[499]).toBe('CCC-100');
    expect((await poller.status()).boards[0]).toMatchObject({ count: 500, truncated: true });
  });
});

describe('dedupe and order', () => {
  beforeEach(() => seedTree());

  it('a key from a query and from a root walk is one entry, at the query’s position', async () => {
    fake.answers.set('labels = x', ['PAY-131']);
    writeConfig([board({ roots: ['PAY-120'], queries: [query('labels = x')] })]);
    await poller.tick();
    expect(await keysOf()).toEqual(['PAY-131', 'PAY-120', 'PAY-134', 'PAY-132', 'PAY-133']);
  });

  it('two roots sharing descendants list each key once', async () => {
    writeConfig([board({ roots: ['PAY-120', 'PAY-131'] })]);
    await poller.tick();
    expect(await keysOf()).toEqual(['PAY-120', 'PAY-131', 'PAY-134', 'PAY-132', 'PAY-133']);
  });
});

describe('the Done window inside a walk', () => {
  const done = () => ({
    status: { name: 'Done', statusCategory: { key: 'done' } },
    resolutiondate: new Date(Date.now() - 15 * DAY).toISOString()
  });

  it('drops an expired child but still walks it — its live subtask is kept', async () => {
    seedTree();
    fake.issues.set('PAY-134', makeRawIssue({ key: 'PAY-134', fields: { ...done(), parent: { key: 'PAY-120', fields: { summary: 'x' } } } }));
    fake.issues.set('PAY-135', makeRawIssue({ key: 'PAY-135', fields: { parent: { key: 'PAY-134', fields: { summary: 'y' } } } }));
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    expect(await keysOf()).not.toContain('PAY-134');
    expect(await keysOf()).toContain('PAY-135');
    expect(searches()[2]).toBe('parent in ("PAY-131", "PAY-134")');
  });

  it('drops an expired ROOT without a failure, and walks from it', async () => {
    seedTree();
    fake.issues.set('PAY-120', makeRawIssue({ key: 'PAY-120', fields: done() }));
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    expect(await keysOf()).toEqual(['PAY-131', 'PAY-134', 'PAY-132', 'PAY-133']);
    expect((await poller.status()).boards[0].failures).toEqual([]);
  });
});

describe('due intervals', () => {
  beforeEach(() => seedTree());

  it('a 1m board is not swept at +30 s and is at +60 s', async () => {
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    fake.calls.length = 0;
    now = T0 + 30_000;
    await poller.tick();
    expect(searches()).toEqual([]);
    now = T0 + 60_000;
    await poller.tick();
    expect(searches()[0]).toBe('key = "PAY-120"');
  });

  it('an off board gets one cold sweep and never another; the chain stays armed for mentions', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: 'off' })]);
    await poller.tick();
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(T0));
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    fake.calls.length = 0;
    now = T0 + DAY;
    await poller.tick();
    expect(boardCalls()).toEqual([]);
  });

  it('an off board whose cold sweep failed whole-board stays owed until one succeeds', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: 'off' })]);
    fake.failNext = (c) => (isSearch(c.url) ? 'transport' : null);
    await poller.tick();
    expect(poller.armed).toBe(true);
    expect((await poller.boardIssues(B1))?.polledAt).toBeNull();

    fake.failNext = null;
    fake.calls.length = 0;
    now += JIRA_POLL_MS;
    await poller.tick();
    expect(searches()[0]).toBe('key = "PAY-120"');
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(now));
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    await expectBoardSpent();
  });

  it('a cold sweep with only per-entry failures has succeeded', async () => {
    writeConfig([board({ roots: ['ZZZ-1'], interval: 'off' })]);
    await poller.tick();
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(T0));
    expect((await poller.status()).boards[0].failures).toHaveLength(1);
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    await expectBoardSpent();
  });

  it('1m and 5m boards: at +60 s only the first is re-swept', async () => {
    writeConfig([board({ roots: ['PAY-120'] }), board({ id: B2, name: 'Slow', roots: ['PAY-131'], interval: '5m' })]);
    await poller.tick();
    fake.calls.length = 0;
    now = T0 + 60_000;
    await poller.tick();
    expect(searches()[0]).toBe('key = "PAY-120"');
    expect(searches()).not.toContain('key = "PAY-131"');
    expect((await poller.boardIssues(B2))?.polledAt).toBe(iso(T0));
  });
});

describe('armed', () => {
  it('is true after a tick for any configured site — a 1m board no longer decides it (Jira › Mentions spec "Poller arming")', async () => {
    writeConfig([board()]);
    await poller.tick();
    expect(poller.armed).toBe(true);
  });

  it('is true with only an off board once boot has answered — mentions are owed (Jira › Mentions spec "Poller arming")', async () => {
    writeConfig([board({ interval: 'off' })]);
    await poller.tick();
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
  });

  it('is true while boot is unanswered: configured and not unsupported is the whole rule (Jira › Mentions spec "Poller arming")', async () => {
    writeConfig([board({ interval: 'off' })]);
    fake.failWith = 'transport';
    await poller.tick();
    expect(poller.armed).toBe(true);
  });

  it('arm() starts the chain when something is owed', async () => {
    poller.arm();
    await poller.tick();
    expect(labels()).toEqual(BOOT);
  });
});

describe('429', () => {
  beforeEach(async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    now = T0 + 60_000;
  });

  it('keeps the list, reads rate-limited, refuses every call inside the window, and recovers at its end', async () => {
    fake.rateLimit = { retryAfter: 30 };
    await poller.tick();
    const until = iso(T0 + 90_000);
    const s = await poller.status();
    expect(s.access).toBe('rate-limited');
    expect(s.detail).toContain(until);
    expect(s.calls.last429At).toBe(iso(T0 + 60_000));
    expect(await keysOf()).toHaveLength(5);
    expect(s.boards[0].polledAt).toBe(iso(T0));

    fake.rateLimit = null;
    fake.calls.length = 0;
    now = T0 + 70_000;
    await poller.tick();
    expect(fake.calls).toEqual([]);
    expect(poller.armed).toBe(true);

    now = T0 + 90_000;
    await poller.tick();
    expect(searches()[0]).toBe('key = "PAY-120"');
    expect(await poller.status()).toMatchObject({ access: 'ok', detail: null });
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(now));
  });

  it('without Retry-After the window is JIRA_RATE_LIMIT_DEFAULT_MS', async () => {
    fake.rateLimit = { retryAfter: null };
    await poller.tick();
    fake.rateLimit = null;
    fake.calls.length = 0;
    now = T0 + 60_000 + JIRA_RATE_LIMIT_DEFAULT_MS - 1;
    await poller.tick();
    expect(fake.calls).toEqual([]);
    now = T0 + 60_000 + JIRA_RATE_LIMIT_DEFAULT_MS;
    await poller.tick();
    expect(searches()).not.toEqual([]);
  });
});

describe('settings the database cannot read', () => {
  it('is reported, its boards are none, and boot still runs', async () => {
    cfg.down();
    await poller.tick();
    expect(labels()).toEqual(BOOT);
    expect(await poller.status()).toMatchObject({ configUnreadable: 'database unavailable', boards: [] });
  });
});

describe('boardIssues and boardsHolding', () => {
  it('answers null for an unknown board, empty before a sweep, the cache after', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    expect(await poller.boardIssues('b_ffffffff')).toBeNull();
    expect(await poller.boardIssues(B1)).toEqual({ issues: [], polledAt: null });
    expect(await poller.boardsHolding('PAY-131')).toEqual([]);
    await poller.tick();
    expect(await poller.boardIssues(B1)).toEqual({ issues: expect.any(Array), polledAt: iso(T0) });
    expect(await keysOf()).toHaveLength(5);
  });

  it('boardsHolding names every board whose cache holds the key', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] }), board({ id: B2, name: 'Ops', roots: ['PAY-131'] })]);
    await poller.tick();
    expect(await poller.boardsHolding('PAY-131')).toEqual([B1, B2]);
    expect(await poller.boardsHolding('PAY-134')).toEqual([B1]);
    expect(await poller.boardsHolding('ZZZ-9')).toEqual([]);
  });
});

describe('projects in status()', () => {
  it('is the union of cached and mapped project keys, sorted, with no outbound call', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })], { OPS: ['/repo/ops'], PAY: ['/repo/pay'] });
    await poller.tick();
    const before = fake.calls.length;
    expect((await poller.status()).projects).toEqual([
      { key: 'OPS', name: 'OPS' },
      { key: 'PAY', name: 'PAY project' }
    ]);
    expect(fake.calls).toHaveLength(before);
  });
});

describe('issueDetail', () => {
  const description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Refund the rest.' }] }] };

  beforeEach(() => {
    seedTree();
    const old = { status: { name: 'Done', statusCategory: { key: 'done' } }, resolutiondate: new Date(T0 - 30 * DAY).toISOString() };
    fake.issues.set('PAY-131', makeRawIssue({ key: 'PAY-131', fields: { ...old, description, parent: { key: 'PAY-120', fields: { summary: 'Epic' } } } }));
    fake.issues.set('PAY-133', makeRawIssue({ key: 'PAY-133', fields: { ...old, parent: { key: 'PAY-131', fields: { summary: 'x' } } } }));
    fake.transitions.set('PAY-131', [{ id: '21', name: 'Reopen', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } }]);
  });

  it('reads the issue, its children and its transitions, window off', async () => {
    writeConfig([board({ roots: ['PAY-120'] })]);
    await booted();
    const r = await poller.issueDetail('PAY-131');
    expect(labels()).toEqual(['issue/PAY-131', 'search parent in ("PAY-131")', 'issue/PAY-131/transitions']);
    expect(new URL(fake.calls[0].url).searchParams.get('fields')!.split(',')).toEqual([...SWEEP_FIELDS, 'description']);
    if (!r.ok) throw new Error('expected ok');
    expect(r.value).toMatchObject({
      key: 'PAY-131',
      status: { name: 'Done', category: 'done' },
      description: 'Refund the rest.',
      transitions: [{ id: '21', name: 'Reopen', to: { name: 'In Progress', category: 'indeterminate' } }],
      session: null
    });
    expect(r.value.children.map((c) => c.key)).toEqual(['PAY-132', 'PAY-133']);
    // The board's cache does not hold the expired PAY-131 (the sweep drops it); a detail read is not the sweep.
    expect(r.value.boards).toEqual([]);
  });

  it.each([
    [199, 199, false],
    [200, 200, false],
    [201, 200, true],
    // Past a second full page: the cut is seen from the page Jira still offers, not only from the issues read beyond the cap.
    [350, 200, true]
  ])('%i children: %i are listed, childrenTruncated %s (#881)', async (n, listed, cut) => {
    fake.issues.set('PAY-1000', makeRawIssue({ key: 'PAY-1000' }));
    seedMany(n, 'KID', 1, { parent: { key: 'PAY-1000', fields: { summary: 'root' } } });
    writeConfig([board({ roots: ['PAY-120'] })]);
    await booted();
    const r = await poller.issueDetail('PAY-1000');
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.children).toHaveLength(listed);
    expect(r.value.childrenTruncated).toBe(cut);
  });

  it('names the boards holding the key, and renders a null description as empty (Review Focus 5)', async () => {
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    fake.calls.length = 0;
    const r = await poller.issueDetail('PAY-134');
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.description).toBe('');
    expect(r.value.boards).toEqual([B1]);
    expect(r.value.children).toEqual([]);
    expect(r.value.transitions).toEqual([]);
  });

  it('a key on no board answers with boards: [] (Review Focus 5)', async () => {
    await booted();
    const r = await poller.issueDetail('PAY-132');
    expect(r.ok && r.value.boards).toEqual([]);
  });

  it('a 404 and a transport failure are failures that leave access alone', async () => {
    await booted();
    const missing = await poller.issueDetail('PAY-999');
    expect(missing).toMatchObject({ ok: false, response: { status: 404 } });
    fake.failWith = 'transport';
    const down = await poller.issueDetail('PAY-131');
    expect(down).toMatchObject({ ok: false, response: { status: 0 } });
    fake.failWith = 403;
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, response: { status: 403 } });
    expect((await poller.status()).access).toBe('ok');
  });

  it('fails whole when the children search or the transitions read fails (P4)', async () => {
    await booted();
    fake.failNext = (c) => (isSearch(c.url) ? { status: 500 } : null);
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, response: { status: 500 } });
    fake.failNext = (c) => (c.url.endsWith('/transitions') ? { status: 403, body: { errorMessages: ['No.'] } } : null);
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, response: { status: 403, message: 'No.' } });
  });

  it('a 401 resets me, reads unauthorized and restarts the boot retry', async () => {
    await booted();
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    fake.unauthorized = true;
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, response: { status: 401 } });
    expect(await poller.status()).toMatchObject({ me: null, access: 'unauthorized' });
    expect(poller.armed).toBe(true);
  });

  it('a 429 opens the window; a read inside it is refused with the stored instant and no call (P1)', async () => {
    await booted();
    fake.rateLimit = { retryAfter: 30 };
    const first = await poller.issueDetail('PAY-131');
    const until = iso(T0 + 30_000);
    expect(first).toMatchObject({ ok: false, response: { status: 429 }, retryAt: until });
    expect(await poller.status()).toMatchObject({ access: 'rate-limited', calls: { last429At: iso(T0) } });
    fake.calls.length = 0;
    now += 5_000;
    const second = await poller.issueDetail('PAY-131');
    expect(second).toMatchObject({ ok: false, response: { status: 429 }, retryAt: until });
    expect(fake.calls).toEqual([]);
  });

  it('before boot has a cloudId: no call, the boot state’s answer (P3)', async () => {
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, response: { status: 0, message: 'connecting' } });
    fake.failNext = (c) => (c.url.endsWith('/_edge/tenant_info') ? 'transport' : null);
    await poller.tick();
    fake.calls.length = 0;
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, response: { status: 0, message: 'fetch failed' } });
    expect(await poller.search('PAY-131')).toMatchObject({ ok: false, response: { status: 0 } });
    expect(await poller.projects()).toMatchObject({ ok: false, response: { status: 0 } });
    expect(await poller.checkJql('x = 1')).toMatchObject({ ok: false, response: { status: 0 } });
    expect(fake.calls).toEqual([]);
  });

  it('before boot has a cloudId, a 401 boot state answers the 401 (P3)', async () => {
    fake.failNext = (c) => (c.url.endsWith('/_edge/tenant_info') ? { status: 401 } : null);
    await poller.tick();
    fake.calls.length = 0;
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, response: { status: 401 } });
    expect(fake.calls).toEqual([]);
  });
});

/*
  #882: the launch sheet previews a prompt per action, and each preview read the ticket from Jira in three calls although its text names the key and the project
  alone. `issueDetailForPreview` is the one reader allowed an answer up to a minute old; `issueDetail` keeps asking. The route-level cases are
  `jira-routes.test.ts`'s — here are the ones that need the clock or an answer held in flight.
*/
describe('issueDetailForPreview (#882)', () => {
  const START: FakeTransition = { id: '31', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } };
  /** The ticket reads alone: a detail is three calls, and `issue/<KEY>` is the one only a detail (or a write's splice) makes. */
  const reads = (key: string) => labels().filter((l) => l === `issue/${key}`).length;
  const summaryOf = async (key: string) => {
    const r = await poller.issueDetailForPreview(key);
    if (!r.ok) throw new Error('expected ok');
    return r.value.summary;
  };

  beforeEach(async () => {
    seedMany(JIRA_PREVIEW_CAP + 1);
    fake.transitions.set('PAY-1', [START]);
    await booted();
  });

  it('answers from the last good read for a minute, and asks again at 60 s', async () => {
    const read = await poller.issueDetail('PAY-1');
    expect(await poller.issueDetailForPreview('PAY-1')).toEqual(read);
    now += JIRA_PREVIEW_TTL_MS - 1;
    await poller.issueDetailForPreview('PAY-1');
    expect(reads('PAY-1')).toBe(1);
    now += 1;
    await poller.issueDetailForPreview('PAY-1');
    expect(reads('PAY-1')).toBe(2);
  });

  it('joins a read of the same ticket already in flight, and shares its failure without keeping it', async () => {
    const [read, preview] = await Promise.all([poller.issueDetail('PAY-1'), poller.issueDetailForPreview('PAY-1')]);
    expect(preview).toEqual(read);
    expect(reads('PAY-1')).toBe(1);

    fake.failNext = ({ url }) => (url.includes('/issue/PAY-2?') ? { status: 500 } : null);
    const failed = await Promise.all([poller.issueDetail('PAY-2'), poller.issueDetailForPreview('PAY-2')]);
    expect(failed.map((r) => r.ok)).toEqual([false, false]);
    expect(reads('PAY-2')).toBe(1);
    fake.failNext = null;
    expect((await poller.issueDetailForPreview('PAY-2')).ok).toBe(true);
    expect(reads('PAY-2')).toBe(2);
  });

  it('issueDetail never answers from it, and never joins', async () => {
    await poller.issueDetailForPreview('PAY-1');
    await poller.issueDetail('PAY-1');
    expect(reads('PAY-1')).toBe(2);
    await Promise.all([poller.issueDetail('PAY-1'), poller.issueDetail('PAY-1')]);
    expect(reads('PAY-1')).toBe(4);
  });

  it(`keeps the ${JIRA_PREVIEW_CAP} newest tickets: one more drops the oldest alone`, async () => {
    for (let i = 1; i <= JIRA_PREVIEW_CAP; i++) await poller.issueDetailForPreview(`PAY-${i}`);
    // Read again, so PAY-1 is the newest and PAY-2 the oldest.
    await poller.issueDetail('PAY-1');
    await poller.issueDetailForPreview(`PAY-${JIRA_PREVIEW_CAP + 1}`);
    fake.calls.length = 0;
    await poller.issueDetailForPreview('PAY-1');
    await poller.issueDetailForPreview('PAY-3');
    expect(fake.calls).toEqual([]);
    await poller.issueDetailForPreview('PAY-2');
    expect(reads('PAY-2')).toBe(1);
  });

  it.each([
    ['an assign', () => poller.assignToMe('PAY-1')],
    ['a transition', () => poller.transitionIssue('PAY-1', '31')]
  ])('%s through this app drops the ticket, and no other', async (_label, write) => {
    await poller.issueDetailForPreview('PAY-1');
    await poller.issueDetailForPreview('PAY-2');
    expect(await write()).toMatchObject({ ok: true });
    fake.calls.length = 0;
    await poller.issueDetailForPreview('PAY-1');
    await poller.issueDetailForPreview('PAY-2');
    expect([reads('PAY-1'), reads('PAY-2')]).toEqual([1, 0]);
  });

  it('a write whose answer never came drops the ticket too, since it may have landed', async () => {
    await poller.issueDetailForPreview('PAY-1');
    fake.failNext = ({ method }) => (method === 'PUT' ? 'transport' : null);
    expect((await poller.assignToMe('PAY-1')).ok).toBe(false);
    fake.failNext = null;
    fake.calls.length = 0;
    await poller.issueDetailForPreview('PAY-1');
    expect(reads('PAY-1')).toBe(1);
  });

  it('a read that began before a write is not kept, though it answers after it', async () => {
    // The read's children search is parked, so the ticket itself has been read — before the write — when the assign goes out.
    const release = fake.holdNextSearch();
    const read = poller.issueDetail('PAY-1');
    await waitUntil(() => labels().includes('search parent in ("PAY-1")'));
    expect((await poller.assignToMe('PAY-1')).ok).toBe(true);
    release();
    await read;
    fake.issues.get('PAY-1')!.fields.summary = 'After the write';
    expect(await summaryOf('PAY-1')).toBe('After the write');
  });
});

describe('issueTransitions', () => {
  beforeEach(() => {
    seedTree();
    fake.issues.set('PAY-131', makeRawIssue({ key: 'PAY-131', fields: { status: { name: 'In Review', statusCategory: { key: 'new' } } } }));
    fake.transitions.set('PAY-131', [
      { id: '21', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
      { id: '31', name: 'Close', to: { name: 'Done', statusCategory: { key: 'done' } } }
    ]);
  });

  it('reads the status and the transitions in ONE call: fields=status, expand=transitions', async () => {
    await booted();
    const r = await poller.issueTransitions('PAY-131');
    expect(labels()).toEqual(['issue/PAY-131']);
    const url = new URL(fake.calls[0].url);
    expect(url.searchParams.get('fields')).toBe('status');
    expect(url.searchParams.get('expand')).toBe('transitions');
    expect(r).toEqual({
      ok: true,
      value: {
        key: 'PAY-131',
        status: { name: 'In Review', category: 'new' },
        transitions: [
          { id: '21', name: 'Start', to: { name: 'In Progress', category: 'indeterminate' } },
          { id: '31', name: 'Close', to: { name: 'Done', category: 'done' } }
        ]
      }
    });
  });

  it('an issue offering nothing answers transitions: []', async () => {
    await booted();
    const r = await poller.issueTransitions('PAY-132');
    expect(r.ok && r.value.transitions).toEqual([]);
  });

  it('a 404 and a 403 are failures that leave access alone', async () => {
    await booted();
    expect(await poller.issueTransitions('PAY-999')).toMatchObject({ ok: false, response: { status: 404 } });
    fake.failWith = 403;
    expect(await poller.issueTransitions('PAY-131')).toMatchObject({ ok: false, response: { status: 403 } });
    expect((await poller.status()).access).toBe('ok');
  });

  it('inside a 429 window it is refused with no call (P1)', async () => {
    await booted();
    fake.rateLimit = { retryAfter: 30 };
    expect(await poller.issueTransitions('PAY-131')).toMatchObject({ ok: false, response: { status: 429 } });
    fake.calls.length = 0;
    now += 5_000;
    expect(await poller.issueTransitions('PAY-131')).toMatchObject({ ok: false, response: { status: 429 }, retryAt: iso(T0 + 30_000) });
    expect(fake.calls).toEqual([]);
  });

  it('before boot has a cloudId: no call (P3)', async () => {
    expect(await poller.issueTransitions('PAY-131')).toMatchObject({ ok: false, response: { status: 0, message: 'connecting' } });
    expect(fake.calls).toEqual([]);
  });
});

describe('issueSummary', () => {
  beforeEach(async () => {
    seedTree();
    await booted();
    fake.calls.length = 0;
  });

  it('one issue read with the sweep fields, mapped', async () => {
    const r = await poller.issueSummary('PAY-131');
    expect(labels()).toEqual(['issue/PAY-131']);
    expect(new URL(fake.calls[0].url).searchParams.get('fields')!.split(',')).toEqual([...SWEEP_FIELDS]);
    expect(r.ok && r.value.key).toBe('PAY-131');
  });

  it('a 404 is a failure the caller can tell apart, and leaves access alone', async () => {
    const r = await poller.issueSummary('PAY-999');
    expect(r).toMatchObject({ ok: false, response: { status: 404 } });
    expect((await poller.status()).access).toBe('ok');
  });

  it('a 429 opens the window and the next read is refused with no call', async () => {
    fake.failWith = 429;
    expect(await poller.issueSummary('PAY-131')).toMatchObject({ ok: false, response: { status: 429 } });
    fake.failWith = null;
    fake.calls.length = 0;
    expect(await poller.issueSummary('PAY-131')).toMatchObject({ ok: false, response: { status: 429 } });
    expect(fake.calls).toEqual([]);
  });

  it('a 401 moves the site state, as any route read does', async () => {
    fake.unauthorized = true;
    expect(await poller.issueSummary('PAY-131')).toMatchObject({ ok: false, response: { status: 401 } });
  });

  it('a Done-window issue still reads ok — detection links on the key, not on whether a board would show it', async () => {
    fake.issues.set(
      'PAY-140',
      makeRawIssue({ key: 'PAY-140', fields: { status: { name: 'Done', statusCategory: { key: 'done' } }, resolutiondate: new Date(T0 - 30 * DAY).toISOString() } })
    );
    const r = await poller.issueSummary('PAY-140');
    expect(r.ok && r.value.key).toBe('PAY-140');
  });
});

describe('search', () => {
  beforeEach(async () => {
    seedTree();
    await booted();
  });

  it('a key is an exact key search, upper-cased, 20 at most', async () => {
    const r = await poller.search('pay-131');
    expect(searchBodies()).toEqual([{ jql: 'key = "PAY-131"', fields: SWEEP_FIELDS, maxResults: 20 }]);
    expect(r.ok && r.value.map((i) => i.key)).toEqual(['PAY-131']);
  });

  it('anything else is a summary prefix search with " and \\ escaped', async () => {
    fake.answers.set('summary ~ "refund \\"x\\"*"', ['PAY-131']);
    await poller.search('refund "x"');
    expect(searches()).toEqual(['summary ~ "refund \\"x\\"*"']);
  });

  it('blank is [] with no call', async () => {
    expect(await poller.search('   ')).toEqual({ ok: true, value: [] });
    expect(fake.calls).toEqual([]);
  });

  it('a 400 is a failure', async () => {
    fake.failNext = () => ({ status: 400, body: { errorMessages: ['bad'] } });
    expect(await poller.search('refund')).toMatchObject({ ok: false, response: { status: 400 } });
  });

  it('maps with the window off', async () => {
    fake.issues.set(
      'PAY-131',
      makeRawIssue({ key: 'PAY-131', fields: { status: { name: 'Done', statusCategory: { key: 'done' } }, resolutiondate: iso(T0 - 60 * DAY) } })
    );
    const r = await poller.search('PAY-131');
    expect(r.ok && r.value.map((i) => i.key)).toEqual(['PAY-131']);
  });
});

describe('projects()', () => {
  it('pages by startAt and answers the union sorted by key (P13)', async () => {
    fake.projects = Array.from({ length: 70 }, (_, i) => ({ key: `P${String(69 - i).padStart(2, '0')}X`, name: `Project ${i}` }));
    await booted();
    const r = await poller.projects();
    expect(fake.calls.map((c) => new URL(c.url).searchParams.get('startAt'))).toEqual(['0', '50']);
    if (!r.ok) throw new Error('expected ok');
    expect(r.value).toHaveLength(70);
    expect(r.value[0].key).toBe('P00X');
    expect(r.value[69].key).toBe('P69X');
  });
});

describe('boardStatuses()', () => {
  const st = (name: string, category: string) => ({ name, category });
  const TASK = { type: 'Task', statuses: [st('To Do', 'new'), st('In Progress', 'indeterminate'), st('In Testing', 'indeterminate'), st('Done', 'done')] };
  const EPIC = { type: 'Epic', statuses: [st('Discovery', 'new'), st('Done', 'done')] };
  const statusCalls = () => fake.calls.map(label).filter((l) => l.endsWith('/statuses'));

  /** A board of PAY Tasks, swept once, then the call log cleared — so a case sees the catalogue's calls alone. */
  async function sweptBoard(over: Partial<JiraBoard> = {}): Promise<void> {
    seedMany(2);
    writeConfig([board({ queries: [query('project = PAY')], ...over })]);
    fake.answers.set('project = PAY', ['PAY-1', 'PAY-2']);
    await poller.tick();
    fake.calls.length = 0;
  }

  it('is null for a board jira.json does not hold, with no call', async () => {
    await sweptBoard();
    expect(await poller.boardStatuses('b_nope0000')).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  it('answers every status of the issue types on the board, from each project its issues and roots name', async () => {
    fake.projectStatuses.set('PAY', [TASK, EPIC]);
    fake.projectStatuses.set('OPS', [{ type: 'Task', statuses: [st('Blocked', 'indeterminate')] }]);
    await sweptBoard({ roots: ['OPS-9'] });
    const r = await poller.boardStatuses(B1);
    // OPS-9 is a root Jira does not know, so the cache holds no OPS issue — the root still names its project. `Discovery` is the Epic's: no Epic is on it.
    expect(statusCalls()).toEqual(['project/OPS/statuses', 'project/PAY/statuses']);
    expect(r).toEqual({
      ok: true,
      value: {
        statuses: [
          { name: 'Blocked', category: 'indeterminate' },
          { name: 'To Do', category: 'new' },
          { name: 'In Progress', category: 'indeterminate' },
          { name: 'In Testing', category: 'indeterminate' },
          { name: 'Done', category: 'done' }
        ]
      }
    });
  });

  it('takes every issue type while the board holds no issue', async () => {
    fake.projectStatuses.set('PAY', [TASK, EPIC]);
    writeConfig([board({ roots: ['PAY-404'] })]);
    await poller.tick();
    const r = await poller.boardStatuses(B1);
    if (r === null || !r.ok) throw new Error('expected ok');
    expect(r.value.statuses.map((s) => s.name)).toEqual(['To Do', 'In Progress', 'In Testing', 'Done', 'Discovery']);
  });

  it('asks each project once an hour: a re-read inside the hour costs no call, one past it asks again', async () => {
    fake.projectStatuses.set('PAY', [TASK]);
    await sweptBoard();
    await poller.boardStatuses(B1);
    await poller.boardStatuses(B1);
    expect(statusCalls()).toEqual(['project/PAY/statuses']);
    now += JIRA_STATUSES_TTL_MS - 1;
    await poller.boardStatuses(B1);
    expect(statusCalls()).toHaveLength(1);
    now += 1;
    await poller.boardStatuses(B1);
    expect(statusCalls()).toHaveLength(2);
  });

  it('keeps a project Jira answers 404 for as empty for the hour, and still answers the others', async () => {
    fake.projectStatuses.set('OPS', [{ type: 'Task', statuses: [st('Blocked', 'indeterminate')] }]);
    await sweptBoard({ roots: ['OPS-9'] });
    expect(await poller.boardStatuses(B1)).toEqual({ ok: true, value: { statuses: [{ name: 'Blocked', category: 'indeterminate' }] } });
    await poller.boardStatuses(B1);
    expect(statusCalls()).toEqual(['project/OPS/statuses', 'project/PAY/statuses']);
  });

  it('fails through routeFailed on a 429, and sends nothing while the window is open', async () => {
    fake.projectStatuses.set('PAY', [TASK]);
    await sweptBoard();
    fake.failNext = ({ url }) => (url.endsWith('/statuses') ? { status: 429, headers: { 'retry-after': '30' } } : null);
    expect(await poller.boardStatuses(B1)).toMatchObject({ ok: false, response: { status: 429 } });
    fake.failNext = null;
    fake.calls.length = 0;
    expect(await poller.boardStatuses(B1)).toMatchObject({ ok: false, response: { status: 429 } });
    expect(fake.calls).toEqual([]);
  });

  /** Three projects: PAY from the issues, OPS and WEB from the roots — a cold board, so one read owes one call per project. */
  async function threeProjects(): Promise<void> {
    fake.projectStatuses.set('PAY', [TASK]);
    fake.projectStatuses.set('OPS', [{ type: 'Task', statuses: [st('Blocked', 'indeterminate')] }]);
    fake.projectStatuses.set('WEB', [{ type: 'Task', statuses: [st('Live', 'done')] }]);
    await sweptBoard({ roots: ['OPS-9', 'WEB-9'] });
  }

  it('two reads at once share their Jira calls: three projects are three calls, not six, and both answer the same (#882)', async () => {
    await threeProjects();
    const [a, b] = await Promise.all([poller.boardStatuses(B1), poller.boardStatuses(B1)]);
    expect(statusCalls()).toEqual(['project/OPS/statuses', 'project/PAY/statuses', 'project/WEB/statuses']);
    if (a === null || !a.ok) throw new Error('expected ok');
    expect(a.value.statuses.map((s) => s.name)).toEqual(['Blocked', 'To Do', 'In Progress', 'In Testing', 'Done', 'Live']);
    expect(b).toEqual(a);
  });

  it('two reads at once share a failure too, and the next read asks the project that failed again (#882)', async () => {
    await threeProjects();
    fake.failNext = ({ url }) => (url.endsWith('/project/PAY/statuses') ? { status: 500 } : null);
    const [a, b] = await Promise.all([poller.boardStatuses(B1), poller.boardStatuses(B1)]);
    expect(a).toMatchObject({ ok: false, response: { status: 500 } });
    expect(b).toEqual(a);
    expect(statusCalls()).toEqual(['project/OPS/statuses', 'project/PAY/statuses']);

    fake.failNext = null;
    fake.calls.length = 0;
    expect(await poller.boardStatuses(B1)).toMatchObject({ ok: true });
    // OPS answered before the failure and is kept; the failed PAY and the never-asked WEB go out.
    expect(statusCalls()).toEqual(['project/PAY/statuses', 'project/WEB/statuses']);
  });

  it('skips a status entry with no name and maps an unknown category to new (P5)', async () => {
    fake.projectStatuses.set('PAY', [{ type: 'Task', statuses: [st('', 'new'), st('Parked', 'undefined'), st('Done', 'done')] }]);
    await sweptBoard();
    expect(await poller.boardStatuses(B1)).toEqual({
      ok: true,
      value: {
        statuses: [
          { name: 'Parked', category: 'new' },
          { name: 'Done', category: 'done' }
        ]
      }
    });
  });
});

describe('checkJql', () => {
  beforeEach(async () => {
    fake.counts.set('assignee = currentUser()', 875);
    fake.parseErrors.set('sprnt = 1', ["Field 'sprnt' does not exist or you do not have permission to view it."]);
    await booted();
  });

  it('a good query is its count', async () => {
    expect(await poller.checkJql('assignee = currentUser()')).toEqual({ ok: true, value: { ok: true, count: 875 } });
  });

  it('a parse error is the message, with no count call', async () => {
    expect(await poller.checkJql('sprnt = 1')).toEqual({
      ok: true,
      value: { ok: false, message: "Field 'sprnt' does not exist or you do not have permission to view it." }
    });
    expect(labels()).toEqual(['jql/parse']);
  });

  it('an unbounded query passes parse and is refused by the count (P8)', async () => {
    expect(await poller.checkJql('order by updated desc')).toEqual({
      ok: true,
      value: { ok: false, message: 'Unbounded JQL queries are not allowed here. Please add a search restriction to your query.' }
    });
  });

  /** Aborts while the parse call is out, so the signal is already aborted when its answer is handled. */
  function abortDuringParse(): AbortSignal {
    const abort = new AbortController();
    fake.failNext = (c) => {
      if (c.url.includes('/jql/parse')) abort.abort();
      return null;
    };
    return abort.signal;
  }

  it('a caller gone by the time the parse answers gets no count call, and the poller state does not move', async () => {
    const before = await poller.status();
    const res = await poller.checkJql('assignee = currentUser()', abortDuringParse());
    expect(res).toMatchObject({ ok: false, response: { status: 0, message: 'the check was abandoned' } });
    expect(labels()).toEqual(['jql/parse']);
    const after = await poller.status();
    expect(before.access).toBe('ok');
    expect({ access: after.access, detail: after.detail, last429At: after.calls.last429At }).toEqual({
      access: before.access,
      detail: before.detail,
      last429At: before.calls.last429At
    });
  });

  it('a signal that is never aborted changes nothing: both calls, and the count', async () => {
    expect(await poller.checkJql('assignee = currentUser()', new AbortController().signal)).toEqual({ ok: true, value: { ok: true, count: 875 } });
    expect(labels()).toEqual(['jql/parse', 'search/approximate-count']);
  });

  it('an abandoned check whose parse found an error still answers that error, with no count call', async () => {
    expect(await poller.checkJql('sprnt = 1', abortDuringParse())).toEqual({
      ok: true,
      value: { ok: false, message: "Field 'sprnt' does not exist or you do not have permission to view it." }
    });
    expect(labels()).toEqual(['jql/parse']);
  });

  it('a 401 on the parse of an abandoned check is still a fact about the site', async () => {
    const abort = new AbortController();
    abort.abort();
    fake.failNext = (c) => (c.url.includes('/jql/parse') ? { status: 401 } : null);
    expect(await poller.checkJql('assignee = currentUser()', abort.signal)).toMatchObject({ ok: false, response: { status: 401 } });
    expect((await poller.status()).access).toBe('unauthorized');
  });
});

describe('route verdicts against the sweep (review round 1)', () => {
  const jqlOf = (c: { body: unknown }) => (c.body as { jql: string }).jql;

  it('a route 429 met while a sweep awaits is not cleared by that sweep (I1)', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    now = T0 + 60_000;
    let route: Promise<unknown> | null = null;
    fake.failNext = (c) => {
      if (!isSearch(c.url)) return null;
      if (jqlOf(c).startsWith('summary ~')) return { status: 429 };
      if (route === null) route = poller.search('refund');
      return null;
    };
    await poller.tick();
    await route;
    expect(await poller.status()).toMatchObject({
      access: 'rate-limited',
      detail: `Jira rate limit — retry after ${iso(T0 + 60_000 + JIRA_RATE_LIMIT_DEFAULT_MS)}`
    });
  });

  it('a route 401 met while a sweep awaits is not cleared by that sweep (I1)', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    now = T0 + 60_000;
    let route: Promise<unknown> | null = null;
    fake.failNext = (c) => {
      if (c.url.includes('/issue/PAY-131')) return { status: 401 };
      if (isSearch(c.url) && route === null) route = poller.issueDetail('PAY-131');
      return null;
    };
    await poller.tick();
    await route;
    expect(await poller.status()).toMatchObject({ access: 'unauthorized', me: null });
    expect(poller.armed).toBe(true);
  });

  it('a route 401 met while the boot awaits leaves the boot unanswered (I1)', async () => {
    let route: Promise<unknown> | null = null;
    fake.failNext = (c) => {
      if (c.url.includes('/issue/')) return { status: 401 };
      if (c.url.endsWith('/field') && route === null) route = poller.issueDetail('PAY-131');
      return null;
    };
    await poller.tick();
    await route;
    expect(await poller.status()).toMatchObject({ access: 'unauthorized', me: null });
    expect(poller.armed).toBe(true);
    fake.failNext = null;
    fake.calls.length = 0;
    now += JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    expect(labels()).toEqual(['myself']);
    expect(await poller.status()).toMatchObject({ access: 'ok', me: { accountId: 'acc-1', name: 'Ada Lovelace' } });
  });

  it('a route 429 on a disarmed poller lapses on its own at the window end (I2)', async () => {
    await booted();
    fake.rateLimit = { retryAfter: 30 };
    expect(await poller.checkJql('assignee = currentUser()')).toMatchObject({ ok: false, response: { status: 429 } });
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    expect((await poller.status()).access).toBe('rate-limited');
    fake.rateLimit = null;
    now = T0 + 29_999;
    expect((await poller.status()).access).toBe('rate-limited');
    now = T0 + 30_000;
    expect(await poller.status()).toMatchObject({ access: 'ok', detail: null });
    fake.counts.set('assignee = currentUser()', 875);
    expect(await poller.checkJql('assignee = currentUser()')).toEqual({ ok: true, value: { ok: true, count: 875 } });
  });

  it('a board saved and arm()ed while a sweep is in flight is owed when it ends (I3)', async () => {
    seedTree();
    const cold = board({ roots: ['PAY-120'], interval: 'off' });
    const added = board({ id: B2, name: 'Ops', roots: ['PAY-131'], interval: '1m' });
    writeConfig([cold]);
    let wrote = false;
    fake.failNext = (c) => {
      if (isSearch(c.url) && !wrote) {
        wrote = true;
        writeConfig([cold, added]);
        poller.arm();
      }
      return null;
    };
    await poller.tick();
    expect(poller.armed).toBe(true);
    // Due-ness was judged on the file as read at the top of that sweep: the new board waits for the next tick.
    expect(await poller.boardIssues(B2)).toEqual({ issues: [], polledAt: null });
    now += JIRA_POLL_MS;
    await poller.tick();
    expect((await poller.boardIssues(B2))?.polledAt).toBe(iso(now));
  });

  it('a serverInfo 2xx with no deploymentType is retried, not final (M1)', async () => {
    fake.deploymentType = undefined as unknown as string;
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'unreachable', detail: 'serverInfo carried no deploymentType' });
    expect(poller.armed).toBe(true);
    fake.deploymentType = 'Cloud';
    now += JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'ok', detail: null });
  });

  it('repeated route 401s restart the boot retry once, not compound its back-off (M3)', async () => {
    await booted();
    fake.unauthorized = true;
    await poller.issueDetail('PAY-131');
    await poller.issueDetail('PAY-131');
    fake.unauthorized = false;
    fake.calls.length = 0;
    now += JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    expect(labels()).toEqual(['myself']);
  });
});

describe('the 429 window never drifts (P1, final review I2)', () => {
  const RA = (seconds: number) => ({ 'retry-after': String(seconds) });
  /** Awaited by the next fetch before it reaches the fake: the one way to land another caller's WHOLE answer inside a call's await. */
  let before: ((url: string) => Promise<void>) | null = null;

  /** Rebuild the poller over a fetch that awaits `before` first. A hook clears `before` before it awaits, so its own calls pass straight through. */
  function interleaved(): void {
    poller.onApplicationShutdown();
    before = null;
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const hook = before;
      if (hook !== null) await hook(url);
      return fake.fetch(url, init);
    };
    poller = new JiraPollerService(new JiraClient(fetchImpl as unknown as typeof fetch), cfg.repo);
  }

  it('two route reads that both meet a 429 answer the FIRST window end; the second never moves it', async () => {
    await booted();
    let n = 0;
    fake.failNext = (c) => (c.url.includes('/issue/PAY-131') ? { status: 429, headers: RA(++n === 1 ? 30 : 90) } : null);
    const [a, b] = await Promise.all([poller.issueDetail('PAY-131'), poller.issueDetail('PAY-131')]);
    expect(n).toBe(2);
    const until = iso(T0 + 30_000);
    expect(a).toMatchObject({ ok: false, response: { status: 429 }, retryAt: until });
    expect(b).toMatchObject({ ok: false, response: { status: 429 }, retryAt: until });
    expect(await poller.status()).toMatchObject({ access: 'rate-limited', detail: `Jira rate limit — retry after ${until}` });
    now += 1_000;
    expect(await poller.search('refund')).toMatchObject({ ok: false, retryAt: until });
  });

  it.each([
    ['serverInfo', ['tenant_info', 'search summary ~ "refund*"', 'serverInfo'], ['myself', 'site myself', 'field']],
    ['myself', ['tenant_info', 'serverInfo', 'search summary ~ "refund*"', 'myself'], ['site myself', 'field']]
  ])('a route 429 landing while the boot awaits %s: no further boot call inside the window', async (call, inWindow, afterWindow) => {
    interleaved();
    fake.failNext = (c) => (isSearch(c.url) ? { status: 429, headers: RA(30) } : null);
    before = async (url) => {
      if (!url.endsWith(`/${call}`) || url.startsWith('https://acme.atlassian.net/')) return;
      before = null;
      await poller.search('refund');
    };
    await poller.tick();
    const until = iso(T0 + 30_000);
    // The call the route landed inside answered 200 and is kept; nothing after it is asked until the window ends, and then only what is still missing.
    expect(labels()).toEqual(inWindow);
    expect(await poller.status()).toMatchObject({ access: 'rate-limited', detail: `Jira rate limit — retry after ${until}`, me: null });
    expect(poller.armed).toBe(true);

    fake.failNext = null;
    fake.calls.length = 0;
    now = T0 + 30_000;
    await poller.tick();
    expect(labels()).toEqual(afterWindow);
    expect(await poller.status()).toMatchObject({ access: 'ok', detail: null, me: { accountId: 'acc-1' } });
  });

  it.each([
    ['a 500', { status: 500 }],
    ['a 429 with Retry-After: 90', { status: 429, headers: RA(90) }]
  ])('a boot call answering %s inside a route-opened window leaves the window and rate-limited standing', async (_, answer) => {
    interleaved();
    fake.failNext = (c) => (isSearch(c.url) ? { status: 429, headers: RA(30) } : c.url.endsWith('/serverInfo') ? answer : null);
    before = async (url) => {
      if (!url.endsWith('/serverInfo')) return;
      before = null;
      await poller.search('refund');
    };
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'rate-limited', detail: `Jira rate limit — retry after ${iso(T0 + 30_000)}` });
    expect(await poller.search('refund')).toMatchObject({ ok: false, retryAt: iso(T0 + 30_000) });
  });

  it('a sweep 429 opened while a detail read awaits its issue: the read answers the sweep’s instant, and a synthetic refusal opens nothing', async () => {
    interleaved();
    seedTree();
    await booted();
    writeConfig([board({ roots: ['PAY-120'] })]);
    fake.failNext = (c) => (isSearch(c.url) && (c.body as { jql: string }).jql === 'key = "PAY-120"' ? { status: 429, headers: RA(5) } : null);
    before = async (url) => {
      if (!url.includes('/issue/PAY-131')) return;
      before = null;
      await poller.tick();
      now = T0 + 1_000;
    };
    const r = await poller.issueDetail('PAY-131');
    expect(r).toMatchObject({ ok: false, response: { status: 429 }, retryAt: iso(T0 + 5_000) });
    expect(await poller.status()).toMatchObject({
      access: 'rate-limited',
      detail: `Jira rate limit — retry after ${iso(T0 + 5_000)}`,
      calls: { last429At: iso(T0) }
    });
    // The children search was refused up front, and the transitions read never sent.
    expect(labels()).toEqual(['search key = "PAY-120"', 'issue/PAY-131']);

    fake.failNext = null;
    fake.calls.length = 0;
    now = T0 + 5_000;
    expect((await poller.issueDetail('PAY-131')).ok).toBe(true);
    expect(labels()[0]).toBe('issue/PAY-131');
  });

  it('a window opened while a detail read awaits its children: the transitions read is never sent', async () => {
    interleaved();
    seedTree();
    await booted();
    fake.failNext = (c) => (c.url.includes('/project/search') ? { status: 429, headers: RA(30) } : null);
    before = async (url) => {
      if (!isSearch(url)) return;
      before = null;
      await poller.projects();
    };
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, response: { status: 429 }, retryAt: iso(T0 + 30_000) });
    expect(labels()).toEqual(['issue/PAY-131', 'project/search', 'search parent in ("PAY-131")']);
  });

  it('a sweep 5xx landing inside a window a route opened while it awaited leaves rate-limited standing', async () => {
    interleaved();
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    now = T0 + 60_000;
    fake.failNext = (c) => (c.url.includes('/project/search') ? { status: 429, headers: RA(30) } : isSearch(c.url) ? { status: 502 } : null);
    before = async (url) => {
      if (!isSearch(url)) return;
      before = null;
      await poller.projects();
    };
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'rate-limited', detail: `Jira rate limit — retry after ${iso(T0 + 90_000)}` });
  });

  it('a sweep 401 landing after a route already recorded unauthorized does not double the back-off (final review minor 5)', async () => {
    interleaved();
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    now = T0 + 60_000;
    fake.failNext = (c) => (c.url.includes('/issue/PAY-131') || isSearch(c.url) ? { status: 401 } : null);
    before = async (url) => {
      if (!isSearch(url)) return;
      before = null;
      await poller.issueDetail('PAY-131');
    };
    await poller.tick();
    expect(await poller.status()).toMatchObject({ access: 'unauthorized', me: null });
    fake.failNext = null;
    fake.calls.length = 0;
    now = T0 + 60_000 + JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    expect(labels()[0]).toBe('myself');
  });

  it('a window expiring over an unauthorized boot reads unauthorized again, not ok (final review minor 7)', async () => {
    await booted();
    fake.unauthorized = true;
    await poller.issueDetail('PAY-131');
    expect(await poller.status()).toMatchObject({ access: 'unauthorized', detail: 'Unauthorized' });
    fake.unauthorized = false;
    fake.rateLimit = { retryAfter: 30 };
    expect(await poller.search('refund')).toMatchObject({ ok: false, response: { status: 429 } });
    expect((await poller.status()).access).toBe('rate-limited');
    fake.rateLimit = null;
    now = T0 + 30_000;
    expect(await poller.status()).toMatchObject({ access: 'unauthorized', detail: 'Unauthorized', me: null });
  });

  it('an unsupported site refuses a fresh read with access unsupported, not unreachable (final review minor 4)', async () => {
    fake.deploymentType = 'Server';
    await poller.tick();
    expect(await poller.issueDetail('PAY-131')).toMatchObject({ ok: false, access: 'unsupported', response: { message: 'Jira Server/DC is not supported' } });
  });
});

/**
 * Jira phase 2 — a saved board is swept at once. Fake timers live in this describe only: `boardSaved` races its sweep against a
 * `setTimeout`, so the cap has to be a clock the case moves. `Date` stays on the suite's own mock (`now`), because every instant the poller stores is
 * arithmetic on it.
 */
describe('boardSaved and boardDeleted', () => {
  let client: JiraClient;
  const MIN5 = 300_000;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['Date'] });
    seedTree();
    client = new JiraClient(fake.fetch);
    poller = new JiraPollerService(client, cfg.repo);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /** Everything the poller has to say, flushed: microtasks and zero-delay timers, no clock movement. */
  const flush = () => jest.advanceTimersByTimeAsync(0);

  /** Holds the first `only` `search` calls the poller makes (all of them when omitted) until the case releases them, then answers each for real. */
  function holdSearches(only?: number): { release: (i: number) => void; readonly held: number } {
    const real = client.search.bind(client);
    const calls: (() => void)[] = [];
    let seen = 0;
    jest.spyOn(client, 'search').mockImplementation((...args) => {
      seen += 1;
      if (only !== undefined && seen > only) return real(...args);
      return new Promise((resolve) => calls.push(() => resolve(real(...args))));
    });
    return {
      release: (i) => calls[i](),
      get held() {
        return calls.length;
      }
    };
  }

  it('a 5m board swept 10 s ago is swept at once, its polledAt moves and its next due time is 5 m from THIS sweep', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: '5m' })]);
    await poller.tick();
    now = T0 + 10_000;
    fake.calls.length = 0;
    await poller.tick();
    expect(searches()).toEqual([]);

    await poller.boardSaved(B1);
    expect(searches()[0]).toBe('key = "PAY-120"');
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(T0 + 10_000));

    fake.calls.length = 0;
    now = T0 + 10_000 + MIN5 - 1;
    await poller.tick();
    expect(searches()).toEqual([]);
    now = T0 + 10_000 + MIN5;
    await poller.tick();
    expect(searches()[0]).toBe('key = "PAY-120"');
  });

  it('an off board swept once is swept once more, and nothing more for it (the chain stays armed for mentions alone)', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: 'off' })]);
    await poller.tick();
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    now = T0 + 10_000;
    fake.calls.length = 0;

    await poller.boardSaved(B1);
    expect(searches()[0]).toBe('key = "PAY-120"');
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(T0 + 10_000));
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")

    fake.calls.length = 0;
    now = T0 + DAY;
    await poller.tick();
    expect(boardCalls()).toEqual([]);
  });

  it('forces only the saved board: a second 5m board swept 10 s ago gets no call from that sweep', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: '5m' }), board({ id: B2, name: 'Other', roots: ['PAY-131'], interval: '5m' })]);
    await poller.tick();
    now = T0 + 10_000;
    fake.calls.length = 0;

    await poller.boardSaved(B1);
    expect(searches()).toContain('key = "PAY-120"');
    expect(searches()).not.toContain('key = "PAY-131"');
    expect((await poller.boardIssues(B2))?.polledAt).toBe(iso(T0));
  });

  // A sweep clears the timer on entry, so the `armed` getter is false for its whole length; `status()` counts the tick in flight, because a poll that is
  // running is the opposite of `idle` on the Connection card and the chip popover. The getter itself stays timer-only (`arm()`'s own test).
  it('status() reports armed while a sweep is in flight, though the timer getter does not', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: '5m' })]);
    const hold = holdSearches(1);
    const sweep = poller.tick();
    await flush();
    expect(hold.held).toBe(1);
    expect(poller.armed).toBe(false);
    expect((await poller.status()).armed).toBe(true);

    hold.release(0);
    await sweep;
    expect(poller.armed).toBe(true);
    expect((await poller.status()).armed).toBe(true);
  });

  it('a sweep already in flight is not the answer: it resolves only after a sweep that STARTED after the call has finished', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: '5m' })]);
    const hold = holdSearches(1);
    const first = poller.tick();
    await flush();
    expect(hold.held).toBe(1);

    // The "save": the in-flight sweep read jira.json before this line, so it knows nothing of B2.
    writeConfig([board({ roots: ['PAY-120'], interval: '5m' }), board({ id: B2, name: 'Other', roots: ['PAY-131'], interval: '5m' })]);
    let resolved = false;
    const saved = poller.boardSaved(B2).then(() => {
      resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);

    hold.release(0);
    await first;
    await saved;
    expect(resolved).toBe(true);
    expect((await poller.boardIssues(B2))?.polledAt).toBe(iso(T0));
    expect(await keysOf(B2)).toContain('PAY-131');
  });

  it('an in-flight sweep that spends the force on an older copy of the board does not spend the save: the board is swept again after it', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: '5m' })]);
    await poller.tick();
    // B2 is new and cold, listed first; B1 swept at T0 is not due at +10 s — only a force makes it due.
    writeConfig([board({ id: B2, name: 'New', roots: ['PAY-131'], interval: '5m' }), board({ roots: ['PAY-120'], interval: '5m' })]);
    now = T0 + 10_000;
    fake.calls.length = 0;
    const hold = holdSearches(1);
    const first = poller.tick();
    await flush();
    expect(hold.held).toBe(1);

    const saved = poller.boardSaved(B1);
    hold.release(0);
    await first;
    await saved;
    // Once inside the in-flight sweep (which read the file before the save), once more in the sweep the save asked for.
    expect(searches().filter((j) => j === 'key = "PAY-120"')).toHaveLength(2);
  });

  it('an edited off board whose save-sweep fails whole-board keeps its force: armed, and re-swept once Jira recovers', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: 'off' })]);
    await poller.tick();
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    const before = await keysOf();

    // The save: a new definition, whose sweep Jira answers with a 503.
    writeConfig([board({ roots: ['PAY-131'], interval: 'off' })]);
    now = T0 + 10_000;
    fake.failNext = (c) => (isSearch(c.url) ? { status: 503 } : null);
    await poller.boardSaved(B1);
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(T0));
    expect(await keysOf()).toEqual(before);
    expect(poller.armed).toBe(true);

    fake.failNext = null;
    fake.calls.length = 0;
    now += JIRA_POLL_MS;
    await poller.tick();
    expect(searches()[0]).toBe('key = "PAY-131"');
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(now));
    expect(await keysOf()).toContain('PAY-131');
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    await expectBoardSpent();
  });

  it('with the boot unanswered it resolves, the board is not polled, and it stays owed', async () => {
    writeConfig([board({ roots: ['PAY-120'], interval: 'off' })]);
    fake.failWith = 'transport';
    await poller.boardSaved(B1);
    expect((await poller.boardIssues(B1))?.polledAt).toBeNull();
    expect(poller.armed).toBe(true);

    fake.failWith = null;
    now += JIRA_BACKOFF_MIN_MS;
    await poller.tick();
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(now));
  });

  it('inside a 429 window it resolves without a search call, and the force is kept for the sweep that finally can run', async () => {
    // An `off` board: nothing but the force can make it due again, so the final sweep proves the force survived the window.
    writeConfig([board({ roots: ['PAY-120'], interval: 'off' })]);
    await poller.tick();
    now = T0 + 10_000;
    fake.rateLimit = { retryAfter: 30 };
    await poller.search('payments');
    expect((await poller.status()).access).toBe('rate-limited');
    fake.rateLimit = null;
    fake.calls.length = 0;

    await poller.boardSaved(B1);
    expect(fake.calls).toEqual([]);
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(T0));
    expect(poller.armed).toBe(true);

    now += 30_000;
    await poller.tick();
    expect(searches()[0]).toBe('key = "PAY-120"');
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(now));
    expect(poller.armed).toBe(true); // mentions keep the chain alive (Jira › Mentions spec "Poller arming")
    await expectBoardSpent();
  });

  it('a sweep slower than JIRA_SAVE_SWEEP_WAIT_MS stops being waited for at the cap, and its answer still lands in the cache', async () => {
    expect(JIRA_SAVE_SWEEP_WAIT_MS).toBe(20_000);
    await booted();
    seedMany(3, 'SLO');
    for (let i = 0; i < 3; i++) fake.answers.set(`slow ${i}`, [`SLO-${i + 1}`]);
    writeConfig([
      board({
        interval: '5m',
        queries: [0, 1, 2].map((i) => query(`slow ${i}`, `q_0000000${'abc'[i]}`, `slow ${i}`))
      })
    ]);
    const hold = holdSearches();
    let resolved = false;
    const saved = poller.boardSaved(B1).then(() => {
      resolved = true;
    });

    await flush();
    expect(hold.held).toBe(1);
    await jest.advanceTimersByTimeAsync(8_000);
    hold.release(0);
    await flush();
    expect(hold.held).toBe(2);
    await jest.advanceTimersByTimeAsync(8_000);
    hold.release(1);
    await flush();
    expect(hold.held).toBe(3);
    expect(resolved).toBe(false);

    await jest.advanceTimersByTimeAsync(3_999);
    expect(resolved).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await saved;
    expect(resolved).toBe(true);
    expect((await poller.boardIssues(B1))?.polledAt).toBeNull();

    now += 20_000;
    hold.release(2);
    await flush();
    expect((await poller.boardIssues(B1))?.polledAt).toBe(iso(now));
    expect(await keysOf()).toEqual(['SLO-1', 'SLO-2', 'SLO-3']);
  });

  it('boardDeleted drops the cache now: the id reads null once the file lacks it, and a board re-created under it starts cold', async () => {
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    expect(await keysOf()).toHaveLength(5);

    writeConfig([]);
    poller.boardDeleted(B1);
    expect(await poller.boardIssues(B1)).toBeNull();
    expect((poller as unknown as { caches: Map<string, unknown> }).caches.has(B1)).toBe(false);

    writeConfig([board({ roots: ['PAY-120'] })]);
    expect(await poller.boardIssues(B1)).toEqual({ issues: [], polledAt: null });
  });

  it('status() carries armed from the chain and home from the host, and null home while unconfigured', async () => {
    writeConfig([board({ interval: 'off' })]);
    await poller.tick();
    expect(await poller.status()).toMatchObject({ armed: true, home: homedir() });

    writeConfig([board({ interval: '1m' })]);
    await poller.tick();
    expect(poller.armed).toBe(true);
    expect((await poller.status()).armed).toBe(true);

    delete process.env.BM_JIRA_TOKEN;
    expect(await poller.status()).toMatchObject({ configured: false, armed: false, home: null });
  });
});

/**
 * Jira phase 3 — the two issue writes in the poller (plan Task 2, rulings R1, R2, R4, R5, R6; Review Focus 3 and 5). One board whose saved query answers
 * `PAY-1`, swept once, is the ground every case stands on. `PAY-1`'s `updated` is the fixture's `created` — two days before `T0`, so well in the past — and
 * the fake stamps a write with the REAL clock (`new Date()`, which the `Date.now` mock does not reach), so the written copy is always strictly newer than the
 * swept one and no same-millisecond tie can make a newest-wins case flaky.
 */
describe('issue writes', () => {
  const B3 = 'b_0123abcf';
  const PAY = 'project = PAY';
  const START: FakeTransition = { id: '31', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } };
  let client: JiraClient;

  beforeEach(() => {
    client = new JiraClient(fake.fetch);
    poller = new JiraPollerService(client, cfg.repo);
    fake.issues.set('PAY-1', makeRawIssue({ key: 'PAY-1' }));
    fake.issues.set('PAY-2', makeRawIssue({ key: 'PAY-2' }));
    fake.answers.set(PAY, ['PAY-1']);
    fake.answers.set('project = OTHER', ['PAY-2']);
    fake.transitions.set('PAY-1', [START]);
  });

  /** `METHOD path`, the gateway prefix and the query string dropped — the writes and their reads share a path, so the method is what tells them apart. */
  const sent = () => fake.calls.map((c) => `${c.method} ${new URL(c.url).pathname.replace(/^\/ex\/jira\/[^/]+\/rest\/api\/3/, '')}`);
  const writes = () => sent().filter((s) => s.startsWith('PUT ') || s.endsWith('/transitions'));
  const cached = async (id = B1) => (await poller.boardIssues(id))!.issues.find((i) => i.key === 'PAY-1');

  async function swept(boards: JiraBoard[] = [board({ queries: [query(PAY)] })]): Promise<void> {
    writeConfig(boards);
    await poller.tick();
    fake.calls.length = 0;
  }

  it('assignToMe sends one PUT with my accountId and splices the re-read in place', async () => {
    fake.answers.set(PAY, ['PAY-2', 'PAY-1']);
    await swept();
    expect(await keysOf()).toEqual(['PAY-2', 'PAY-1']);
    expect(await poller.assignToMe('PAY-1')).toEqual({ ok: true, value: { ok: true, reread: true } });
    expect(fake.calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ accountId: 'acc-1' }]);
    expect(sent()).toEqual(['PUT /issue/PAY-1/assignee', 'GET /issue/PAY-1']);
    // The re-read asks the sweep's own field list, so the spliced card is drawn from exactly what a swept one is.
    expect(new URL(fake.calls[1].url).searchParams.get('fields')!.split(',')).toEqual(SWEEP_FIELDS);
    expect(await keysOf()).toEqual(['PAY-2', 'PAY-1']);
    expect((await cached())!.assignee).toEqual({ accountId: 'acc-1', name: 'Ada Lovelace' });
    // A splice is not a sweep: the list's age is still the sweep's.
    expect((await poller.boardIssues((B1)))!.polledAt).toBe(iso(T0));
  });

  it('splices into every board holding the key, and adds it to none that does not (R4)', async () => {
    await swept([
      board({ queries: [query(PAY)] }),
      board({ id: B2, name: 'Ops', queries: [query(PAY)] }),
      board({ id: B3, name: 'Other', queries: [query('project = OTHER')] })
    ]);
    expect(await poller.assignToMe('PAY-1')).toEqual({ ok: true, value: { ok: true, reread: true } });
    expect((await cached(B1))!.assignee).toEqual({ accountId: 'acc-1', name: 'Ada Lovelace' });
    expect((await cached(B2))!.assignee).toEqual({ accountId: 'acc-1', name: 'Ada Lovelace' });
    expect(await keysOf(B3)).toEqual(['PAY-2']);
  });

  it('transitionIssue reads the transitions fresh, then posts, then splices the new status', async () => {
    await swept();
    expect(await poller.transitionIssue('PAY-1', '31')).toEqual({ ok: true, value: { ok: true, reread: true } });
    expect(sent()).toEqual(['GET /issue/PAY-1/transitions', 'POST /issue/PAY-1/transitions', 'GET /issue/PAY-1']);
    expect(fake.calls[1].body).toEqual({ transition: { id: '31' } });
    expect((await cached())!.status).toEqual({ name: 'In Progress', category: 'indeterminate' });
  });

  it('a transition the issue does not offer is refused, and nothing is posted', async () => {
    await swept();
    expect(await poller.transitionIssue('PAY-1', '99')).toEqual({ ok: false, refusal: 'transition not offered' });
    expect(sent()).toEqual(['GET /issue/PAY-1/transitions']);
    expect((await cached())!.status).toEqual({ name: 'To Do', category: 'new' });
  });

  it('a failed transitions read is the read’s failure, and nothing is posted', async () => {
    await swept();
    fake.failNext = (c) => (c.url.endsWith('/transitions') ? { status: 404, body: { errorMessages: ['Issue does not exist'] } } : null);
    expect(await poller.transitionIssue('PAY-1', '31')).toMatchObject({ ok: false, response: { status: 404, message: 'Issue does not exist' } });
    expect(writes()).toEqual(['GET /issue/PAY-1/transitions']);
  });

  it('a write Jira refuses is its failure, and splices nothing', async () => {
    await swept();
    const before = JSON.stringify(await poller.boardIssues(B1));
    fake.failNext = (c) => (c.method === 'PUT' ? { status: 403, body: { errorMessages: ['You cannot assign issues.'] } } : null);
    expect(await poller.assignToMe('PAY-1')).toMatchObject({ ok: false, response: { status: 403, message: 'You cannot assign issues.' } });
    expect(sent()).toEqual(['PUT /issue/PAY-1/assignee']);
    expect(JSON.stringify(await poller.boardIssues(B1))).toBe(before);
    expect((await poller.status()).access).toBe('ok');
  });

  it('identity unknown (myself 403): assign is refused with no call, transition still goes through (R2)', async () => {
    fake.failNext = (c) => (isGatewayMyself(c.url) ? { status: 403, body: { errorMessages: ['No.'] } } : null);
    writeConfig([board({ queries: [query(PAY)] })]);
    await poller.tick();
    fake.failNext = null;
    fake.calls.length = 0;
    expect(await poller.status()).toMatchObject({ access: 'forbidden', me: null });
    expect(await poller.assignToMe('PAY-1')).toEqual({ ok: false, refusal: 'no identity' });
    expect(fake.calls).toEqual([]);
    expect(await poller.transitionIssue('PAY-1', '31')).toEqual({ ok: true, value: { ok: true, reread: true } });
    expect(sent()).toEqual(['GET /issue/PAY-1/transitions', 'POST /issue/PAY-1/transitions', 'GET /issue/PAY-1']);
  });

  it('after a 401 on a later read, both writes answer the 401 and send nothing (R2)', async () => {
    await swept();
    fake.unauthorized = true;
    expect(await poller.issueDetail('PAY-1')).toMatchObject({ ok: false, response: { status: 401 } });
    expect(await poller.status()).toMatchObject({ access: 'unauthorized', me: null });
    fake.unauthorized = false;
    fake.calls.length = 0;
    expect(await poller.assignToMe('PAY-1')).toMatchObject({ ok: false, response: { status: 401 } });
    expect(await poller.transitionIssue('PAY-1', '31')).toMatchObject({ ok: false, response: { status: 401 } });
    expect(fake.calls).toEqual([]);
  });

  it('inside a 429 window both are refused with the stored instant and send nothing', async () => {
    await swept();
    fake.rateLimit = { retryAfter: 30 };
    expect(await poller.issueDetail('PAY-1')).toMatchObject({ ok: false, response: { status: 429 } });
    fake.rateLimit = null;
    fake.calls.length = 0;
    now += 5_000;
    const until = iso(T0 + 30_000);
    expect(await poller.assignToMe('PAY-1')).toMatchObject({ ok: false, response: { status: 429 }, retryAt: until });
    expect(await poller.transitionIssue('PAY-1', '31')).toMatchObject({ ok: false, response: { status: 429 }, retryAt: until });
    expect(fake.calls).toEqual([]);
  });

  it('a window another read opened while the transitions read was out: the write is never sent', async () => {
    await swept();
    // The transitions read answers (offering `31`), and before the poller sees that answer a route meets a 429 — the issueDetail pattern's case.
    const real = client.transitions.bind(client);
    jest.spyOn(client, 'transitions').mockImplementation(async (auth, key) => {
      const res = await real(auth, key);
      fake.failNext = (c) => (c.url.includes('/project/search') ? { status: 429, headers: { 'retry-after': '30' } } : null);
      await poller.projects();
      fake.failNext = null;
      return res;
    });
    expect(await poller.transitionIssue('PAY-1', '31')).toMatchObject({ ok: false, response: { status: 429 }, retryAt: iso(T0 + 30_000) });
    expect(sent()).toEqual(['GET /issue/PAY-1/transitions', 'GET /project/search']);
  });

  it('a write that lands but whose re-read fails is still ok, reread false, and the cache is untouched (R1, Review Focus 5)', async () => {
    await swept();
    const before = JSON.stringify(await poller.boardIssues(B1));
    let wrote = false;
    fake.failNext = (c) => {
      if (c.method === 'PUT') wrote = true;
      return wrote && c.method === 'GET' && new URL(c.url).pathname.endsWith('/issue/PAY-1') ? { status: 500 } : null;
    };
    expect(await poller.assignToMe('PAY-1')).toEqual({ ok: true, value: { ok: true, reread: false } });
    expect(sent()).toEqual(['PUT /issue/PAY-1/assignee', 'GET /issue/PAY-1']);
    expect(JSON.stringify(await poller.boardIssues(B1))).toBe(before);
    // The assign itself landed — Jira holds it; the next sweep is what catches the cache up.
    expect((fake.issues.get('PAY-1')!.fields.assignee as { accountId: string }).accountId).toBe('acc-1');
  });

  it('a re-read that meets a 401 still answers ok, and moves the site state as any read does (R1)', async () => {
    await swept();
    let wrote = false;
    fake.failNext = (c) => {
      if (c.method === 'PUT') wrote = true;
      return wrote && c.method === 'GET' ? { status: 401 } : null;
    };
    expect(await poller.assignToMe('PAY-1')).toEqual({ ok: true, value: { ok: true, reread: false } });
    expect(await poller.status()).toMatchObject({ access: 'unauthorized', me: null });
  });

  describe('newest updated wins in the sweep (R5, Review Focus 3)', () => {
    it('a lagging index answering the pre-write copy does not undo the splice; a strictly newer copy does', async () => {
      await swept();
      const prewrite = structuredClone(fake.issues.get('PAY-1')!);
      await poller.assignToMe('PAY-1');
      const spliced = (await cached())!;
      expect(spliced.assignee).toEqual({ accountId: 'acc-1', name: 'Ada Lovelace' });
      expect(Date.parse(spliced.updated)).toBeGreaterThan(Date.parse(prewrite.fields.updated as string));

      fake.issues.set('PAY-1', structuredClone(prewrite));
      await poller.boardSaved(B1);
      expect(await cached()).toEqual(spliced);
      // The sweep did run — its age moved — it only kept the newer copy of the one issue.
      now += 1_000;
      await poller.boardSaved(B1);
      expect((await poller.boardIssues((B1)))!.polledAt).toBe(iso(T0 + 1_000));
      expect(await cached()).toEqual(spliced);

      const newer = iso(Date.parse(spliced.updated) + 60_000);
      fake.issues.set('PAY-1', makeRawIssue({ key: 'PAY-1', fields: { summary: 'Renamed in Jira', updated: newer } }));
      await poller.boardSaved(B1);
      expect(await cached()).toMatchObject({ summary: 'Renamed in Jira', updated: newer, assignee: null });
    });

    it('a sweep already in flight with the pre-write copy keeps the splice that landed while it was out', async () => {
      fake.issues.set('OPS-1', makeRawIssue({ key: 'OPS-1' }));
      await swept([board({ queries: [query(PAY)], roots: ['OPS-1'] })]);
      // Hold the root's search — sent after the query answered with the pre-write PAY-1 — until the assign and its splice are done.
      const real = client.search.bind(client);
      let write: Promise<unknown> | null = null;
      jest.spyOn(client, 'search').mockImplementation(async (auth, body) => {
        if (body.jql.startsWith('key = "OPS-1"') && write === null) {
          write = poller.assignToMe('PAY-1');
          await write;
        }
        return real(auth, body);
      });
      now += 60_000;
      await poller.tick();
      expect(await write).toEqual({ ok: true, value: { ok: true, reread: true } });
      expect((await poller.boardIssues((B1)))!.polledAt).toBe(iso(T0 + 60_000));
      expect(await keysOf()).toEqual(['PAY-1', 'OPS-1']);
      expect((await cached())!.assignee).toEqual({ accountId: 'acc-1', name: 'Ada Lovelace' });
    });

    it('an equal or unparseable updated on either side: the sweep’s copy wins', async () => {
      await swept();
      await poller.assignToMe('PAY-1');
      const spliced = (await cached())!;
      expect(spliced.assignee).toEqual({ accountId: 'acc-1', name: 'Ada Lovelace' });

      fake.issues.set('PAY-1', makeRawIssue({ key: 'PAY-1', fields: { summary: 'Same instant', updated: spliced.updated } }));
      await poller.boardSaved(B1);
      expect(await cached()).toMatchObject({ summary: 'Same instant', assignee: null });

      await poller.assignToMe('PAY-1');
      expect((await cached())!.assignee).toEqual({ accountId: 'acc-1', name: 'Ada Lovelace' });
      fake.issues.set('PAY-1', makeRawIssue({ key: 'PAY-1', fields: { summary: 'No date', updated: 'not a date' } }));
      await poller.boardSaved(B1);
      expect(await cached()).toMatchObject({ summary: 'No date', assignee: null });
    });
  });
});

describe('the token', () => {
  it('appears in no status payload', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    const text = JSON.stringify(await poller.status());
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(EMAIL);
  });

  // Last on purpose: it reads the call log of every case above.
  it('appears, over the whole suite, only in authorization headers', () => {
    const pair = Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64');
    expect(suiteCalls.length).toBeGreaterThan(100);
    const secrets = [TOKEN, EMAIL, pair];
    const leaks = (text: string) => secrets.filter((secret) => text.includes(secret));
    let carried = 0;
    for (const c of suiteCalls) {
      expect(leaks(c.url)).toEqual([]);
      expect(leaks(JSON.stringify(c.body ?? null))).toEqual([]);
      for (const [name, value] of Object.entries(c.headers)) {
        if (name === 'authorization') {
          expect(value).toBe(`Basic ${pair}`);
          carried += 1;
        } else {
          expect(leaks(value)).toEqual([]);
        }
      }
    }
    expect(carried).toBeGreaterThan(0);
  });
});

/**
 * #712 cause 3: `sweep()` ran `run()` inside a `try/finally` with no `catch`, so a throw skipped `if (this.owed()) this.schedule()` — the chain stopped until
 * restart and the rejection escaped through `void this.tick()`. Nothing in `run` throws by design; this pins the defence the GitLab poller already has.
 */
describe('a sweep that throws (#712)', () => {
  it('logs jira sweep failed:, does not reject, and the next timer tick sweeps again', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const target = poller as unknown as { run(...args: unknown[]): Promise<void> };
    const real = target.run.bind(poller);
    const run = jest.spyOn(target, 'run').mockImplementationOnce(() => Promise.reject(new Error('boom'))).mockImplementation((...a) => real(...a));
    jest.useFakeTimers({ doNotFake: ['Date', 'nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      await expect(poller.tick()).resolves.toBeUndefined();
      expect(warn.mock.calls.map((c) => String(c[0]))).toContain('jira sweep failed: boom');
      expect(poller.armed).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(JIRA_POLL_MS);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('a 200 that is not JSON (#865)', () => {
  it('a board sweep that gets an HTML page keeps the board’s issues and polledAt, and says why', async () => {
    seedTree();
    writeConfig([board({ roots: ['PAY-120'] })]);
    await poller.tick();
    const before = await poller.boardIssues(B1);
    expect(before?.issues.length).toBeGreaterThan(0);

    now = T0 + 60_000;
    const swept = searches().length;
    fake.failNext = ({ url }) => (isSearch(url) ? { status: 200, raw: '<html>sign in</html>' } : null);
    await poller.tick();
    const after = await poller.boardIssues(B1);
    expect(searches().length).toBeGreaterThan(swept);
    expect(after?.issues).toEqual(before?.issues);
    expect(after?.polledAt).toBe(before?.polledAt);
    expect(await poller.status()).toMatchObject({ access: 'unreachable', detail: 'Jira answered 200 with a body that could not be read' });
  });
});
