import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { renderTicketBlock } from '../../server/src/jira/block';
import { JIRA_JQL_MAX_CHARS } from '../../server/src/jira/config.util';
import { JiraClient } from '../../server/src/jira/jira.client';
import { JiraLiveService } from '../../server/src/jira/live.service';
import { JiraPollerService } from '../../server/src/jira/poller.service';
import * as refsUtil from '../../server/src/jira/refs.util';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import type { JiraIssueDetail, JiraIssueTransitions, JiraRepoRefs, JiraStatusPayload, JiraWorktree } from '../../shared/types';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { listenLoopback } from '../helpers/app';
import { FakeJira, makeRawIssue, RUN_META } from '../helpers/jira';
import { makeRegistry } from '../helpers/store';
import { waitUntil } from '../helpers/wait-until';

/**
 * Jira phase 1 — the six read routes under `/api/jira` over the real `AppModule` (spec §8 and §12; preflight rulings P3, P8, P9, P10, P11, P14, P18).
 *
 * One app per describe, because the configuration IS the describe: the keys and the fake's switches must be in place BEFORE `app.init()` (the poller's boot
 * tick runs at init), and a 429 window or a 401 opened by one case would turn every later case in the same app into that refusal. Every app is built on
 * a `JiraClient` over a fake `fetch`, so nothing here can reach a real Jira, and `REGISTRY_FILE` points at a temp registry so no real one is read.
 */

const EMAIL = 'ada@example.com';
const TOKEN = 't0k3n-SECRET';
const B1 = 'b_0123abcd';
const KEYS = ['BM_JIRA_SITE', 'BM_JIRA_EMAIL', 'BM_JIRA_TOKEN'] as const;

let saved: Record<string, string | undefined>;
let fake: FakeJira;
let app: INestApplication;
let poller: JiraPollerService;

function configure(on: boolean): void {
  process.env.BM_JIRA_SITE = on ? 'acme.atlassian.net' : '';
  process.env.BM_JIRA_EMAIL = on ? EMAIL : '';
  process.env.BM_JIRA_TOKEN = on ? TOKEN : '';
}

/** The epic PAY-120 → story PAY-131 → subtask PAY-132, plus PAY-500, which no board's roots reach. */
function seed(f: FakeJira): void {
  const parent = (key: string) => ({ key, fields: { summary: `Summary of ${key}` } });
  f.issues.set('PAY-120', makeRawIssue({ key: 'PAY-120', fields: { issuetype: { name: 'Epic', hierarchyLevel: 1, subtask: false } } }));
  f.issues.set('PAY-131', makeRawIssue({ key: 'PAY-131', fields: { parent: parent('PAY-120') } }));
  f.issues.set(
    'PAY-132',
    makeRawIssue({ key: 'PAY-132', fields: { parent: parent('PAY-131'), issuetype: { name: 'Sub-task', hierarchyLevel: -1, subtask: true } } })
  );
  f.issues.set('PAY-500', makeRawIssue({ key: 'PAY-500' }));
  f.transitions.set('PAY-131', [{ id: '31', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } }]);
}

/** What the Jira settings hold when the next app is built (a describe's `beforeAll` sets it, `build` seeds it after `app.init()` and clears it). */
let boot: unknown;

/** Builds the app on `fake` and waits for the boot tick, so a case starts from a settled poller. */
async function build(boards: boolean): Promise<void> {
  if (boards) boot = { boards: [{ id: B1, name: 'Payments', roots: ['PAY-120'], queries: [], interval: '1m' }] };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(makeRegistry([]))
    .overrideProvider(JiraClient)
    .useValue(new JiraClient(fake.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await readyStore(app, 'jira', boot ?? {});
  await readyStore(app, 'jira-links');
  boot = undefined;
  await listenLoopback(app);
  poller = app.get(JiraPollerService);
  await poller.tick();
}

beforeAll(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
});

afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** A fresh fake and a fresh `jira.json` path per describe. */
function prepare(name: string, on = true): void {
  configure(on);
  fake = new FakeJira();
  seed(fake);
}

const get = (path: string) => request(app.getHttpServer()).get(`/api/jira${path}`);
const searches = () => fake.calls.filter((c) => c.url.endsWith('/search/jql')).map((c) => (c.body as { jql: string }).jql);

describe('unconfigured', () => {
  beforeAll(async () => {
    prepare('unconfigured', false);
    await build(false);
  });
  afterAll(() => app.close());

  it('GET /api/jira is 200 with configured: false, and the poller is not armed', async () => {
    const res = await get('').expect(200);
    expect(res.body).toMatchObject({ configured: false, access: 'unconfigured', detail: 'BM_JIRA_SITE is not set', boards: [] });
    expect(poller.armed).toBe(false);
  });

  it('GET /api/jira keeps its unconfigured payload while the link store has not loaded: no configUnreadable, live {}', async () => {
    // `configured: false` carries every other field's empty value (JiraStatusPayload); an unloaded link store is no reason to claim the settings unreadable.
    const ready = jest.spyOn(app.get(JiraLiveService), 'ready').mockReturnValue(false);
    try {
      expect((await get('').expect(200)).body).toMatchObject({ configured: false, configUnreadable: null, boards: [], live: {} });
    } finally {
      ready.mockRestore();
    }
  });

  // Well-formed parameters throughout (P9): a malformed one is a 400 before the 503, so a case that sent one would not be asking about configuration.
  it.each([
    [`/boards/${B1}/issues`],
    ['/issue/PAY-131'],
    ['/issue/PAY-131?format=text'],
    ['/issue/PAY-131/transitions'],
    ['/search?q=pay'],
    ['/search?q='],
    ['/projects'],
    [`/statuses?board=${B1}`],
    ['/jql/check?jql=assignee%20%3D%20currentUser()'],
    ['/prompt?key=PAY-131&action=execute&repo=%2Fwork%2Fpay&mode=new&branch=pay-131-export&base=develop'],
    ['/refs?repo=%2Fwork%2Fpay'],
    ['/worktrees']
  ])('GET /api/jira%s is 503 Jira is not configured', async (path) => {
    const res = await get(path).expect(503);
    expect(res.body).toEqual({ error: 'Jira is not configured' });
    expect(fake.calls).toEqual([]);
  });

  it('answers a malformed parameter with its 400 before the 503', async () => {
    expect((await get('/issue/pay-1').expect(400)).body).toEqual({ error: 'invalid issue key' });
    expect((await get('/search').expect(400)).body).toEqual({ error: 'q is required' });
    expect((await get('/prompt?key=pay-1&action=execute&repo=%2Fwork%2Fpay').expect(400)).body).toEqual({ error: 'invalid issue key' });
    // The branch choice is shape too (Task 6): a missing mode is a 400 where the same request with a mode is a 503.
    expect((await get('/prompt?key=PAY-131&action=execute&repo=%2Fwork%2Fpay').expect(400)).body).toEqual({ error: 'mode must be new, continue or none' });
    expect((await get('/prompt?key=PAY-131&action=execute&repo=%2Fwork%2Fpay&mode=continue&branch=x&review=maybe').expect(400)).body).toEqual({
      error: 'review must be true or false'
    });
    expect((await get('/refs').expect(400)).body).toEqual({ error: 'repo is required' });
    expect((await get('/refs?repo=%2Fwork%2Fpay&key=pay-1').expect(400)).body).toEqual({ error: 'invalid issue key' });
  });
});

describe('configured, against a healthy Jira', () => {
  beforeAll(async () => {
    prepare('healthy');
    fake.projects = [
      { key: 'ZED', name: 'Zed' },
      { key: 'PAY', name: 'Payments' }
    ];
    fake.counts.set('assignee = currentUser()', 875);
    fake.parseErrors.set('assignee = = x', ['Error in the JQL Query: unexpected token']);
    await build(true);
  });
  afterAll(() => app.close());
  afterEach(() => {
    fake.failNext = null;
    fake.failWith = null;
  });

  describe('GET /api/jira', () => {
    it('is 200 with the site, identity, token kind and board statuses, and never the credentials', async () => {
      const res = await get('').expect(200);
      const body = res.body as JiraStatusPayload;
      expect(body).toMatchObject({
        configured: true,
        site: 'acme.atlassian.net',
        me: { accountId: 'acc-1', name: 'Ada Lovelace' },
        tokenKind: 'classic',
        access: 'ok'
      });
      expect(body.boards).toEqual([expect.objectContaining({ id: B1, name: 'Payments', count: 3, truncated: false, failures: [] })]);
      expect(res.text).not.toContain(TOKEN);
      expect(res.text).not.toContain(EMAIL);
    });

    it('carries a reserved key in `live`, starting until confirmed, and is {} once nothing is held', async () => {
      expect((await get('').expect(200)).body.live).toEqual({});
      const live = app.get(JiraLiveService);
      live.reserve('PAY-131', '/work/pay');
      try {
        const starting = (await get('').expect(200)).body as JiraStatusPayload;
        expect(starting.live).toEqual({ 'PAY-131': { sessionId: null, name: 'jira PAY-131', startedAt: expect.any(String), repo: '/work/pay', starting: true } });
        live.confirm('PAY-131', 'sess-1', RUN_META);
        expect(((await get('').expect(200)).body as JiraStatusPayload).live['PAY-131'].starting).toBe(false);
      } finally {
        // Whichever state an early assertion failure left it in: `release` drops a `starting` reservation, `end` a confirmed run (each a no-op on the other).
        live.release('PAY-131');
        live.end('PAY-131', 'sess-1', 'stopped');
      }
      expect((await get('').expect(200)).body.live).toEqual({});
    });

    it('while only the link store has not loaded: the boards and the settings verdict stand, and live is {}', async () => {
      // The stores import independently: Jira settings readable and Mongo up with `jira-links` still loading (or its import failed) must not read as
      // "Jira settings cannot be read" in place of every board — dispatch already 503s on the link store by itself.
      const live = app.get(JiraLiveService);
      live.reserve('PAY-131', '/work/pay');
      const ready = jest.spyOn(live, 'ready').mockReturnValue(false);
      try {
        const body = (await get('').expect(200)).body as JiraStatusPayload;
        expect(body).toMatchObject({ configured: true, configUnreadable: null, live: {} });
        expect(body.boards).toEqual([expect.objectContaining({ id: B1, name: 'Payments' })]);
      } finally {
        ready.mockRestore();
        live.release('PAY-131');
      }
    });

    it('arms the poller for a configured site, the 1m board not deciding it (Jira › Mentions spec "Poller arming")', () => {
      // `armed` reads false mid-tick, so it is asked after `await poller.tick()`, which `build` did. Any configured site that is not `unsupported` arms
      // the chain now — mentions are owed — so this pins the configured case, not the board's interval.
      expect(poller.armed).toBe(true);
    });

    it('is refused for a Host the allowlist does not know', async () => {
      await get('').set('host', 'evil.example:4322').expect(403);
    });
  });

  describe('GET /api/jira/boards/:id/issues', () => {
    it('is 200 { issues, polledAt } for a board the file holds', async () => {
      const res = await get(`/boards/${B1}/issues`).expect(200);
      expect(res.body.issues.map((i: { key: string }) => i.key).sort()).toEqual(['PAY-120', 'PAY-131', 'PAY-132']);
      expect(typeof res.body.polledAt).toBe('string');
    });

    it.each([
      ['a well-formed id the file does not hold', 'b_ffffffff'],
      ['an id that is not one', 'b_zz'],
      ['a query id (P10: the board form only)', 'q_0123abcd']
    ])('is 404 unknown board for %s', async (_label, id) => {
      expect((await get(`/boards/${id}/issues`).expect(404)).body).toEqual({ error: 'unknown board' });
    });
  });

  describe('GET /api/jira/statuses', () => {
    it('is 200 { statuses } for a board the file holds: its projects\' workflow statuses, for the issue types on it', async () => {
      fake.projectStatuses.set('PAY', [
        { type: 'Task', statuses: [{ name: 'In Testing', category: 'indeterminate' }] },
        { type: 'Unused type', statuses: [{ name: 'Never drawn', category: 'new' }] }
      ]);
      const res = await get(`/statuses?board=${B1}`).expect(200);
      expect(res.body.statuses).toContainEqual({ name: 'In Testing', category: 'indeterminate' });
      expect(res.body.statuses).not.toContainEqual(expect.objectContaining({ name: 'Never drawn' }));
    });

    it.each([
      ['no board', ''],
      ['a well-formed id the file does not hold', '?board=b_ffffffff'],
      ['an id that is not one', '?board=b_zz'],
      ['a query id (P10: the board form only)', '?board=q_0123abcd']
    ])('is 404 unknown board for %s', async (_label, q) => {
      expect((await get(`/statuses${q}`).expect(404)).body).toEqual({ error: 'unknown board' });
    });
  });

  describe('GET /api/jira/issue/:key', () => {
    it('400 for a key that is not one, and for a format that is not text', async () => {
      expect((await get('/issue/pay-1').expect(400)).body).toEqual({ error: 'invalid issue key' });
      expect((await get('/issue/PAY-131?format=html').expect(400)).body).toEqual({ error: 'format must be text' });
    });

    it('404 issue not found for a key the fake does not hold', async () => {
      expect((await get('/issue/PAY-999').expect(404)).body).toEqual({ error: 'issue not found' });
    });

    it('200 with the JiraIssueDetail JSON', async () => {
      const res = await get('/issue/PAY-131').expect(200);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      const body = res.body as JiraIssueDetail;
      expect(body).toMatchObject({ key: 'PAY-131', boards: [B1], session: null });
      expect(body.children.map((c) => c.key)).toEqual(['PAY-132']);
      expect(body.transitions).toEqual([{ id: '31', name: 'Start', to: { name: 'In Progress', category: 'indeterminate' } }]);
    });

    it('200 with boards: [] for a key on no board — the read is fresh, the caches have no say', async () => {
      const res = await get('/issue/PAY-500').expect(200);
      expect(res.body).toMatchObject({ key: 'PAY-500', boards: [] });
    });

    it('carries `session` for a live key and null for any other', async () => {
      const live = app.get(JiraLiveService);
      live.reserve('PAY-131', '/work/pay');
      try {
        const body = (await get('/issue/PAY-131').expect(200)).body as JiraIssueDetail;
        expect(body.session).toEqual({ sessionId: null, name: 'jira PAY-131', startedAt: expect.any(String), repo: '/work/pay', starting: true });
        expect(((await get('/issue/PAY-500').expect(200)).body as JiraIssueDetail).session).toBeNull();
      } finally {
        live.release('PAY-131');
      }
      expect(((await get('/issue/PAY-131').expect(200)).body as JiraIssueDetail).session).toBeNull();
    });

    it('a link store still loading at the read gets until the Jira read lands, and one that never loads reads session null, never a hang', async () => {
      const live = app.get(JiraLiveService);
      live.reserve('PAY-131', '/work/pay');
      let loaded = false;
      let finishLoad!: () => void;
      const ready = jest.spyOn(live, 'ready').mockImplementation(() => loaded);
      const when = jest.spyOn(live, 'whenReady').mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishLoad = () => {
              loaded = true;
              resolve();
            };
          })
      );
      // The Jira read is held until the case lets it land, so the two orders below are decided by the case, not by which fake answers first.
      const realDetail = poller.issueDetail.bind(poller);
      let landRead!: () => void;
      const detail = jest.spyOn(poller, 'issueDetail').mockImplementation(async (key) => {
        await new Promise<void>((resolve) => (landRead = resolve));
        return realDetail(key);
      });
      const until = async (done: () => boolean): Promise<void> => {
        const started = Date.now();
        while (!done() && Date.now() - started < 2_000) await new Promise((r) => setImmediate(r));
      };
      try {
        // The store finishes loading while the Jira read is still out: the answer carries the live link.
        const pending = get('/issue/PAY-131').then((r) => r);
        await until(() => finishLoad !== undefined && landRead !== undefined);
        finishLoad();
        landRead();
        const first = await pending;
        expect(first.status).toBe(200);
        expect((first.body as JiraIssueDetail).session).toMatchObject({ repo: '/work/pay', starting: true });

        // A store that never loads: the Jira read ends the wait, and `session` is null rather than memory that is not the truth.
        loaded = false;
        detail.mockRestore();
        when.mockImplementation(() => new Promise<void>(() => undefined));
        expect(((await get('/issue/PAY-131').expect(200)).body as JiraIssueDetail).session).toBeNull();
      } finally {
        detail.mockRestore();
        ready.mockRestore();
        when.mockRestore();
        live.release('PAY-131');
      }
    });

    it('?format=text is unchanged by a live session: the ticket block of the JSON answer minus the session', async () => {
      const live = app.get(JiraLiveService);
      const before = (await get('/issue/PAY-131?format=text').expect(200)).text;
      live.reserve('PAY-131', '/work/pay');
      try {
        expect((await get('/issue/PAY-131?format=text').expect(200)).text).toBe(before);
      } finally {
        live.release('PAY-131');
      }
    });

    it('?format=text is text/plain with the ticket block of the JSON answer (P14, P18)', async () => {
      const json = (await get('/issue/PAY-131').expect(200)).body as JiraIssueDetail;
      const res = await get('/issue/PAY-131?format=text').expect(200);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.text).toBe(renderTicketBlock(json));
    });

    it('403 → 502 Jira refused, and the site state is left alone', async () => {
      fake.failNext = (c) =>
        c.url.includes('/issue/PAY-131') && !c.url.endsWith('/transitions') ? { status: 403, body: { errorMessages: ['No access'] } } : null;
      const res = await get('/issue/PAY-131').expect(502);
      expect(res.body).toEqual({ error: 'Jira refused: No access', access: 'forbidden' });
      expect((await get('').expect(200)).body.access).toBe('ok');
    });

    it('a transport failure → 502 Jira unreachable', async () => {
      fake.failWith = 'transport';
      const res = await get('/issue/PAY-131').expect(502);
      expect(res.body).toEqual({ error: 'Jira unreachable: fetch failed', access: 'unreachable' });
    });

    it('a 500 → 502 Jira answered 500', async () => {
      fake.failWith = 500;
      const res = await get('/issue/PAY-131').expect(502);
      expect(res.body).toEqual({ error: 'Jira answered 500', access: 'unreachable' });
    });
  });

  describe('GET /api/jira/issue/:key/transitions', () => {
    it('400 for a key that is not one', async () => {
      expect((await get('/issue/pay-1/transitions').expect(400)).body).toEqual({ error: 'invalid issue key' });
    });

    it('404 issue not found for a key the fake does not hold', async () => {
      expect((await get('/issue/PAY-999/transitions').expect(404)).body).toEqual({ error: 'issue not found' });
    });

    it('200 with the status and transitions, from one Jira call', async () => {
      fake.calls.length = 0;
      const body = (await get('/issue/PAY-131/transitions').expect(200)).body as JiraIssueTransitions;
      expect(body).toEqual({
        key: 'PAY-131',
        status: expect.objectContaining({ name: expect.any(String) }),
        transitions: [{ id: '31', name: 'Start', to: { name: 'In Progress', category: 'indeterminate' } }]
      });
      expect(fake.calls.map((c) => new URL(c.url).pathname.replace(/^.*\/rest\/api\/3/, ''))).toEqual(['/issue/PAY-131']);
    });

    it('a 500 → 502 Jira answered 500', async () => {
      fake.failWith = 500;
      expect((await get('/issue/PAY-131/transitions').expect(502)).body).toEqual({ error: 'Jira answered 500', access: 'unreachable' });
    });
  });

  describe('GET /api/jira/search', () => {
    it('400 q is required without a q', async () => {
      expect((await get('/search').expect(400)).body).toEqual({ error: 'q is required' });
    });

    it.each([[''], ['%20%20']])('200 [] for a blank q (%j)', async (q) => {
      const before = fake.calls.length;
      expect((await get(`/search?q=${q}`).expect(200)).body).toEqual([]);
      expect(fake.calls.length).toBe(before);
    });

    it('?q=pay-131 finds the one issue, asked as an exact key', async () => {
      const res = await get('/search?q=pay-131').expect(200);
      expect(res.body.map((i: { key: string }) => i.key)).toEqual(['PAY-131']);
      expect(searches().at(-1)).toBe('key = "PAY-131"');
    });

    it('400 for a q of 101 characters, 200 for 100', async () => {
      expect((await get(`/search?q=${'a'.repeat(101)}`).expect(400)).body).toEqual({ error: 'q is too long (max 100)' });
      // The fake answers a summary search only from `answers`, by exact JQL; the one at the limit is seeded so it is a 200, not Jira's field error.
      fake.answers.set(`summary ~ "${'a'.repeat(100)}*"`, []);
      expect((await get(`/search?q=${'a'.repeat(100)}`).expect(200)).body).toEqual([]);
    });

    it('a Jira 400 → 409 Jira refused', async () => {
      fake.failNext = (c) => (c.url.endsWith('/search/jql') ? { status: 400, body: { errorMessages: ['bad query'] } } : null);
      expect((await get('/search?q=pay').expect(409)).body).toEqual({ error: 'Jira refused: bad query' });
    });
  });

  describe('GET /api/jira/projects', () => {
    it('is the list sorted by key', async () => {
      expect((await get('/projects').expect(200)).body).toEqual([
        { key: 'PAY', name: 'Payments' },
        { key: 'ZED', name: 'Zed' }
      ]);
    });
  });

  describe('GET /api/jira/jql/check', () => {
    it('400 jql is required without one, or with a blank one', async () => {
      expect((await get('/jql/check').expect(400)).body).toEqual({ error: 'jql is required' });
      expect((await get('/jql/check?jql=%20').expect(400)).body).toEqual({ error: 'jql is required' });
    });

    it('200 { ok: true, count } for a query Jira parses', async () => {
      expect((await get('/jql/check?jql=assignee%20%3D%20currentUser()').expect(200)).body).toEqual({ ok: true, count: 875 });
    });

    it('200 { ok: false, message } for a parse error — an answer, not a 4xx', async () => {
      const res = await get(`/jql/check?jql=${encodeURIComponent('assignee = = x')}`).expect(200);
      expect(res.body).toEqual({ ok: false, message: 'Error in the JQL Query: unexpected token' });
    });

    it(`400 over JIRA_JQL_MAX_CHARS characters (P11), and not at the limit`, async () => {
      expect(JIRA_JQL_MAX_CHARS).toBe(2000);
      const over = await get(`/jql/check?jql=${'a'.repeat(JIRA_JQL_MAX_CHARS + 1)}`).expect(400);
      expect(over.body).toEqual({ error: 'jql is too long (max 2000)' });
      await get(`/jql/check?jql=${'a'.repeat(JIRA_JQL_MAX_CHARS)}`).expect(200);
    });

    it('a client that went away while Jira parsed costs no count call, and the next check still answers', async () => {
      const counts = () => fake.calls.filter((c) => c.url.endsWith('/search/approximate-count')).length;
      const before = counts();
      const client = app.get(JiraClient);
      const parseJql = client.parseJql.bind(client);
      let parsing = false;
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const parse = jest.spyOn(client, 'parseJql').mockImplementationOnce(async (...args) => {
        parsing = true;
        await held;
        return parseJql(...args);
      });
      const check = jest.spyOn(poller, 'checkJql');
      const server = app.getHttpServer() as Server;
      let closed = false;
      server.once('request', (_req: IncomingMessage, res: ServerResponse) => res.once('close', () => (closed = true)));
      try {
        const { port } = server.address() as AddressInfo;
        const req = httpGet({ host: '127.0.0.1', port, path: '/api/jira/jql/check?jql=assignee%20%3D%20currentUser()' });
        req.on('error', () => undefined);
        await waitUntil(() => parsing);
        req.destroy();
        await waitUntil(() => closed);
        release();
        // The route's own answer, so "no count call" is read once the check is over and not merely before it got there.
        expect(await check.mock.results[0].value).toMatchObject({ ok: false, response: { status: 0 } });
        expect(counts()).toBe(before);
      } finally {
        release();
        parse.mockRestore();
        check.mockRestore();
      }
      expect((await get('/jql/check?jql=assignee%20%3D%20currentUser()').expect(200)).body).toEqual({ ok: true, count: 875 });
      expect(counts()).toBe(before + 1);
    });
  });

});

describe('configured, tenant_info unreachable at boot (P3, Review Focus 2)', () => {
  let callsAfterBoot: number;

  beforeAll(async () => {
    prepare('tenant-down');
    fake.failNext = (c) => (c.url.endsWith('/_edge/tenant_info') ? 'transport' : null);
    await build(true);
    callsAfterBoot = fake.calls.length;
  });
  afterAll(() => app.close());

  it('GET /api/jira is still 200: unreachable, with the error in detail', async () => {
    const res = await get('').expect(200);
    expect(res.body).toMatchObject({ configured: true, access: 'unreachable', detail: 'fetch failed', me: null });
  });

  it('a fresh read sends no call and answers 502 Jira unreachable: <detail>', async () => {
    const res = await get('/issue/PAY-1').expect(502);
    expect(res.body).toEqual({ error: 'Jira unreachable: fetch failed', access: 'unreachable' });
    expect(fake.calls.length).toBe(callsAfterBoot);
  });
});

describe('configured, an unsupported site (P5, final review minor 4)', () => {
  beforeAll(async () => {
    prepare('unsupported');
    fake.deploymentType = 'Server';
    await build(false);
  });
  afterAll(() => app.close());

  it('a fresh read answers 502 with access unsupported — what GET /api/jira says — and sends no call', async () => {
    expect((await get('').expect(200)).body.access).toBe('unsupported');
    const calls = fake.calls.length;
    const res = await get('/issue/PAY-131').expect(502);
    expect(res.body).toEqual({ error: 'Jira unreachable: Jira Server/DC is not supported', access: 'unsupported' });
    expect(fake.calls.length).toBe(calls);
  });
});

describe('configured, a route meets a 429 (P8)', () => {
  beforeAll(async () => {
    prepare('rate-limited');
    // Boot finishes normally: the window must be opened by the ROUTE's own 429, not by the boot's.
    await build(false);
  });
  afterAll(() => app.close());

  it('503 with retryAt, then the same 503 and the same retryAt for a read inside the window, with no call sent', async () => {
    fake.rateLimit = { retryAfter: 30 };
    const first = await get('/issue/PAY-131').expect(503);
    expect(first.body.error).toMatch(/^Jira rate limit — retry after /);
    expect(first.body).toMatchObject({ access: 'rate-limited', error: `Jira rate limit — retry after ${first.body.retryAt}` });
    expect(Date.parse(first.body.retryAt)).toBeGreaterThan(Date.now());

    const callsInWindow = fake.calls.length;
    const second = await get('/issue/PAY-131').expect(503);
    expect(second.body).toEqual(first.body);
    expect(fake.calls.length).toBe(callsInWindow);
    expect((await get('/projects').expect(503)).body.retryAt).toBe(first.body.retryAt);
    expect(fake.calls.length).toBe(callsInWindow);
    expect((await get('').expect(200)).body.access).toBe('rate-limited');
  });
});

describe('configured, the credentials are rejected', () => {
  beforeAll(async () => {
    prepare('unauthorized');
    await build(false);
  });
  afterAll(() => app.close());

  it('a 401 on a route is 503 Jira rejected the credentials, moves the site state, and holds for the next route', async () => {
    fake.unauthorized = true;
    const res = await get('/issue/PAY-131').expect(503);
    expect(res.body).toEqual({ error: 'Jira rejected the credentials', access: 'unauthorized' });
    expect((await get('/projects').expect(503)).body).toEqual({ error: 'Jira rejected the credentials', access: 'unauthorized' });
    expect((await get('').expect(200)).body).toMatchObject({ access: 'unauthorized', me: null });
  });
});

/**
 * `GET /api/jira/prompt` (Jira phase 5, Task 4; spec §5 and §8) — what the launch sheet previews and Copy prompt copies. Its own app, because the route reads
 * `repos` and `skills` from `jira.json` and the fixture the other describes use holds neither. The refusals are asserted in the order the route makes them
 * (key, action, repo, unconfigured, unreadable file, unknown skill, Jira's own answer, the mapping, the cap): each case sends a request that is wrong in
 * exactly that way AND in every later way, so a route that checked them in another order would answer a different sentence.
 */
describe('GET /api/jira/prompt', () => {
  const SKILL = { id: 's_0123abcd', name: 'Review it', prompt: 'Review {key} in {repo}, then stop.' };
  const REVIEW_SKILL = { id: 's_1123abcd', name: 'MR critic', group: 'review', prompt: 'Review {mr.url} ({mr.source} into {mr.target}) for {key}.' };
  const REPO = '/work/pay';
  const q = (params: Record<string, string>) => `/prompt?${new URLSearchParams(params).toString()}`;
  const ok = { key: 'PAY-131', action: 'execute', repo: REPO, mode: 'new', branch: 'pay-131-export', base: 'develop' };
  /** The same ticket and repo with no branch: what context and skill ask, and what a request wrong BEFORE the branch choice is checked sends. */
  const NONE = { key: 'PAY-131', repo: REPO, mode: 'none' };
  const branch = (name: string, worktree: string | null = null) => ({
    name,
    local: true,
    remote: true,
    sync: 'same' as const,
    committedAt: '2026-01-01T00:00:00.000Z',
    worktree,
    ticket: true
  });
  const refsOf = (branches: ReturnType<typeof branch>[], mainBranch: string | null = 'develop'): JiraRepoRefs => ({
    repo: REPO,
    available: true,
    fetchedAt: null,
    mainBranch,
    defaultBase: 'develop',
    branches
  });

  beforeAll(async () => {
    prepare('prompt');
    boot = { repos: { PAY: [REPO] }, skills: [SKILL, REVIEW_SKILL] };
    await build(false);
  });
  afterAll(() => app.close());
  afterEach(() => jest.restoreAllMocks());

  it('400 invalid issue key comes first, whatever else is wrong', async () => {
    expect((await get(q({ key: 'pay-1', action: 'nope' })).expect(400)).body).toEqual({ error: 'invalid issue key' });
    expect((await get('/prompt').expect(400)).body).toEqual({ error: 'invalid issue key' });
  });

  it.each([['absent', undefined], ['unknown', 'nope'], ['a skill: with no id', 'skill:'], ['a board id', 'skill:b_0123abcd']])(
    '400 on an action that is %s, before the repo is looked at',
    async (_label, action) => {
      const params: Record<string, string> = { key: 'PAY-131' };
      if (action !== undefined) params.action = action;
      expect((await get(q(params)).expect(400)).body).toEqual({ error: 'action must be execute, context, review, reply or skill:<id>' });
    }
  );

  it.each([['absent', undefined], ['empty', ''], ['blank', '   ']])('400 repo is required when the repo is %s', async (_label, repo) => {
    const params: Record<string, string> = { key: 'PAY-131', action: 'execute' };
    if (repo !== undefined) params.repo = repo;
    expect((await get(q(params)).expect(400)).body).toEqual({ error: 'repo is required' });
  });

  it('503 while unconfigured comes after the three parameter checks and before any file or Jira read', async () => {
    configure(false);
    try {
      expect((await get(q(ok)).expect(503)).body).toEqual({ error: 'Jira is not configured' });
      expect((await get(q({ ...ok, repo: '' })).expect(400)).body).toEqual({ error: 'repo is required' });
      // The branch choice is shape, so it too answers before the 503.
      expect((await get(q({ ...ok, mode: 'nope' })).expect(400)).body).toEqual({ error: 'mode must be new, continue or none' });
    } finally {
      configure(true);
    }
  });

  it('503 database unavailable when the Jira settings cannot be read, ahead of an unknown skill and of any Jira call', async () => {
    const calls = fake.calls.length;
    await withMongoDown(app, async () => {
      const res = await get(q({ ...NONE, action: 'skill:s_ffffffff' })).expect(503);
      expect(res.body).toEqual({ error: 'database unavailable' });
      expect(fake.calls.length).toBe(calls);
    });
  });

  it('400 unknown skill <id> for a well-formed id the file does not hold, before Jira is asked', async () => {
    const calls = fake.calls.length;
    const res = await get(q({ ...NONE, key: 'PAY-999', action: 'skill:s_ffffffff' })).expect(400);
    expect(res.body).toEqual({ error: 'unknown skill s_ffffffff' });
    expect(fake.calls.length).toBe(calls);
  });

  it("404 issue not found passes through unwrapJira's mapping, ahead of the repo check", async () => {
    expect((await get(q({ ...NONE, action: 'context', key: 'PAY-999', repo: '/elsewhere' })).expect(404)).body).toEqual({ error: 'issue not found' });
  });

  it("400 <repo> is not mapped to <PROJECT>, quoting the repo as sent and using the issue's own project key", async () => {
    expect((await get(q({ ...ok, repo: '/elsewhere' })).expect(400)).body).toEqual({ error: '/elsewhere is not mapped to PAY' });
    // A project with no `repos` entry at all is the same refusal.
    fake.issues.set('ZED-1', makeRawIssue({ key: 'ZED-1', fields: { project: { key: 'ZED', name: 'Zed' } } }));
    expect((await get(q({ ...ok, key: 'ZED-1', branch: 'zed-1-export' })).expect(400)).body).toEqual({ error: `${REPO} is not mapped to ZED` });
  });

  it('200 text/plain for a mapped repo: the workspace block first, then the execute text, and no copy of the ticket', async () => {
    const res = await get(q(ok)).expect(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    // The workspace block leads (Task 6); with refs the server cannot read the worktree is the conventional path.
    expect(res.text.startsWith(`Workspace: repository ${REPO}, mode new, branch pay-131-export cut from develop, expected worktree ${REPO}/.worktrees/pay-131-export. `)).toBe(true);
    expect(res.text).toContain('Work on Jira ticket PAY-131 in this repository, end to end');
    expect(res.text).toContain('`jira.mjs show PAY-131`');
    expect(res.text).not.toContain('TICKET');
  });

  describe('action=review', () => {
    const review = { ...NONE, action: 'review', mrProject: 'grp/proj', mrIid: '15958', half: 'fix' };

    it('200 text/plain naming the MR, and no GitLab call (the module has no GitLab provider here)', async () => {
      const res = await get(q(review)).expect(200);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.text).toContain('!15958');
      expect(res.text).toContain('grp/proj');
    });

    it('400 mr must be { project, iid } for a missing or malformed MR', async () => {
      const { mrIid: _drop, ...noIid } = review;
      expect((await get(q(noIid)).expect(400)).body).toEqual({ error: 'mr must be { project, iid }' });
      expect((await get(q({ ...review, mrIid: '1e3' })).expect(400)).body).toEqual({ error: 'mr must be { project, iid }' });
      expect((await get(q({ ...review, mrProject: '../x' })).expect(400)).body).toEqual({ error: 'mr must be { project, iid }' });
    });

    it('400 half must be request, fix or trigger', async () => {
      expect((await get(q({ ...review, half: 'both' })).expect(400)).body).toEqual({ error: 'half must be request, fix or trigger' });
    });

    it('200 the trigger text for half=trigger, with no gate check', async () => {
      const res = await get(q({ ...review, half: 'trigger' })).expect(200);
      expect(res.text).toContain('!15958');
      expect(res.text).toMatch(/then stop/i);
      expect(res.text).not.toContain('fix them, verify, push');
    });
  });

  describe('action=skill:<review id>', () => {
    const MR = { mrProject: 'grp/proj', mrIid: '15958', mrUrl: 'https://gitlab.example.com/grp/proj/-/merge_requests/15958', mrSource: 'pay-131-export', mrTarget: 'develop' };
    const skill = { ...NONE, action: `skill:${REVIEW_SKILL.id}` };
    const SHAPE = { error: 'mr must be { project, iid, url, source, target }' };

    it('200 composing against the MR it was sent', async () => {
      const res = await get(q({ ...skill, ...MR })).expect(200);
      expect(res.text).toBe(`Review ${MR.mrUrl} (pay-131-export into develop) for PAY-131.`);
    });

    it.each([['mrUrl'], ['mrIid'], ['mrProject'], ['mrSource'], ['mrTarget']])('400 the shape sentence when %s is missing', async (name) => {
      const { [name]: _drop, ...rest } = MR as Record<string, string>;
      expect((await get(q({ ...skill, ...rest })).expect(400)).body).toEqual(SHAPE);
    });

    it('400 the shape sentence for a source that is not a branch name or a url that is not http(s)', async () => {
      expect((await get(q({ ...skill, ...MR, mrSource: 'a..b' })).expect(400)).body).toEqual(SHAPE);
      expect((await get(q({ ...skill, ...MR, mrUrl: 'ftp://x/y' })).expect(400)).body).toEqual(SHAPE);
    });

    it('400 a review skill needs an MR when none is sent, and a run skill takes none when one is', async () => {
      expect((await get(q(skill)).expect(400)).body).toEqual({ error: 'MR critic is a review skill and needs an MR' });
      expect((await get(q({ ...NONE, action: `skill:${SKILL.id}`, ...MR })).expect(400)).body).toEqual({ error: 'Review it is a run skill and takes no MR' });
    });

    it("400 half is the review bot's only, even with a good MR", async () => {
      expect((await get(q({ ...skill, ...MR, half: 'request' })).expect(400)).body).toEqual({ error: "half is the review bot's only" });
    });
  });

  it('the context built-in answers its own text', async () => {
    const res = await get(q({ ...NONE, action: 'context' })).expect(200);
    expect(res.text.startsWith('Read Jira ticket PAY-131 first')).toBe(true);
  });

  it("skill:<id> answers the template's text with its placeholders filled, and no ticket block", async () => {
    const res = await get(q({ ...NONE, action: `skill:${SKILL.id}` })).expect(200);
    expect(res.text).toBe(`Review PAY-131 in ${REPO}, then stop.`);
  });

  it.each([
    ['a trailing slash', `${REPO}/`],
    ['surrounding whitespace', `  ${REPO} `]
  ])('matches the stored path after normalising %s', async (_label, repo) => {
    const res = await get(q({ ...ok, repo })).expect(200);
    expect(res.text).toContain('Work on Jira ticket PAY-131');
  });

  it('matches a ~ spelling against the absolute path stored for it, and quotes the caller\'s spelling when it does not match', async () => {
    const stored = join(homedir(), 'proj');
    await readyStore(app, 'jira', { repos: { PAY: [stored] }, skills: [SKILL] });
    try {
      await get(q({ ...ok, repo: '~/proj' })).expect(200);
      await get(q({ ...ok, repo: stored })).expect(200);
      expect((await get(q({ ...ok, repo: '~/other' })).expect(400)).body).toEqual({ error: '~/other is not mapped to PAY' });
    } finally {
      await readyStore(app, 'jira', { repos: { PAY: [REPO] }, skills: [SKILL, REVIEW_SKILL] });
    }
  });

  it('a repo that cannot be normalised (relative) matches nothing and is quoted as sent', async () => {
    expect((await get(q({ ...ok, repo: 'work/pay' })).expect(400)).body).toEqual({ error: 'work/pay is not mapped to PAY' });
  });

  it('400 mode must be new, continue or none after the repo and before the configured check, the issue lookup and any git read', async () => {
    const refs = jest.spyOn(refsUtil, 'readRepoRefs');
    const calls = fake.calls.length;
    const bare = { key: 'PAY-131', action: 'execute', repo: REPO };
    expect((await get(q(bare)).expect(400)).body).toEqual({ error: 'mode must be new, continue or none' });
    expect((await get(q({ ...bare, mode: 'fork' })).expect(400)).body).toEqual({ error: 'mode must be new, continue or none' });
    expect((await get(q({ ...bare, repo: '/elsewhere' })).expect(400)).body).toEqual({ error: 'mode must be new, continue or none' });
    expect(fake.calls.length).toBe(calls);
    expect(refs).not.toHaveBeenCalled();
  });

  it.each([
    ['execute with none', { ...NONE, action: 'execute' }, 'execute needs a branch (mode new or continue)'],
    ['a branch with none', { ...NONE, action: 'context', branch: 'pay-131-x' }, 'branch is not for mode none'],
    ['a new branch with no name', { ...ok, branch: '' }, 'branch is empty'],
    ['a new branch with no base', { ...ok, base: '' }, 'base is empty'],
    ['a new branch that does not carry the key', { ...ok, branch: 'export' }, 'branch must carry PAY-131'],
    ['openMr that is neither true nor false', { ...ok, openMr: 'yes' }, 'openMr must be true or false'],
    ['an MR for context', { ...ok, action: 'context', openMr: 'true' }, 'openMr is only for execute with a branch'],
    ['a target for a new branch', { ...ok, openMr: 'true', target: 'release/9' }, 'target is only for continue with openMr or review'],
    [
      'a target for a continued branch with neither switch',
      { key: 'PAY-131', action: 'execute', repo: REPO, mode: 'continue', branch: 'pay-131-hand', target: 'release/9' },
      'target is only for continue with openMr or review'
    ]
  ])('400 for %s, before the configured check, the issue lookup and any git read', async (_label, params, error) => {
    const refs = jest.spyOn(refsUtil, 'readRepoRefs');
    const calls = fake.calls.length;
    expect((await get(q(params)).expect(400)).body).toEqual({ error });
    expect(fake.calls.length).toBe(calls);
    expect(refs).not.toHaveBeenCalled();
  });

  it('reads the refs after the mapping check, with the repo, the key and the stored base, and answers the workspace the refs name', async () => {
    const refs = jest.spyOn(refsUtil, 'readRepoRefs').mockResolvedValue(refsOf([branch('develop', REPO), branch('pay-131-hand', '/work/pay-hand-made')]));
    // Unmapped: the 400 comes first and nothing is read.
    await get(q({ ...ok, repo: '/elsewhere' })).expect(400);
    expect(refs).not.toHaveBeenCalled();
    const { base: _base, ...noBase } = ok;
    const res = await get(q({ ...noBase, mode: 'continue', branch: 'pay-131-hand', openMr: 'true', target: 'release/9' })).expect(200);
    expect(res.text.startsWith(`Workspace: repository ${REPO}, mode continue, branch pay-131-hand, expected worktree /work/pay-hand-made. `)).toBe(true);
    expect(res.text).toContain('release/9');
    expect(refs.mock.calls.map((c) => [c[0], c[1], c[3]])).toEqual([[REPO, 'PAY-131', null]]);
  });

  it('a continued branch under review with the MR off takes a target, and the review sentence names it (#567)', async () => {
    jest.spyOn(refsUtil, 'readRepoRefs').mockResolvedValue(refsOf([branch('develop', REPO), branch('pay-131-hand')]));
    const params = { key: 'PAY-131', action: 'execute', repo: REPO, mode: 'continue', branch: 'pay-131-hand', review: 'true', target: 'release/9' };
    const res = await get(q(params)).expect(200);
    expect(res.text).toContain('against release/9');
    expect(res.text).not.toContain('open one merge request');
  });

  it('409 <branch> exists — switch to Continue for a new branch whose name is listed', async () => {
    jest.spyOn(refsUtil, 'readRepoRefs').mockResolvedValue(refsOf([branch('develop', REPO), branch('pay-131-export')]));
    expect((await get(q(ok)).expect(409)).body).toEqual({ error: 'pay-131-export exists — switch to Continue' });
  });

  it('409 for a continued branch the mapped checkout holds', async () => {
    jest.spyOn(refsUtil, 'readRepoRefs').mockResolvedValue(refsOf([branch('pay-131-export', REPO)], 'pay-131-export'));
    const params = { key: 'PAY-131', action: 'execute', repo: REPO, mode: 'continue', branch: 'pay-131-export' };
    expect((await get(q(params)).expect(409)).body).toEqual({ error: `pay-131-export is checked out in the mapped checkout ${REPO}` });
  });

  it('mode none reads no refs', async () => {
    const refs = jest.spyOn(refsUtil, 'readRepoRefs');
    await get(q({ ...NONE, action: 'context' })).expect(200);
    expect(refs).not.toHaveBeenCalled();
  });

  it('400 prompt too long when the template and the facts alone are over the cap, with nothing left to trim', async () => {
    // A template whose every placeholder is the ticket's url: filled, it is far past 4 000, and a skill's prompt has nothing to trim.
    const tpl = { ...SKILL, prompt: '{url}'.repeat(300) };
    fake.issues.set('PAY-600', makeRawIssue({ key: 'PAY-600', fields: { summary: 'S'.repeat(300) } }));
    await readyStore(app, 'jira', { repos: { PAY: [REPO] }, skills: [tpl] });
    try {
      const res = await get(q({ key: 'PAY-600', action: `skill:${SKILL.id}`, repo: REPO, mode: 'none' })).expect(400);
      expect(res.body).toEqual({ error: 'prompt too long' });
    } finally {
      await readyStore(app, 'jira', { repos: { PAY: [REPO] }, skills: [SKILL, REVIEW_SKILL] });
    }
  });
});

/**
 * #882: the launch sheet asks for a preview per action (and per typed branch letter, debounced), and each one read the ticket again. The prompt route alone may
 * answer from a read up to a minute old. A key per case, because the app — and so what it remembers — is the describe's.
 */
describe('GET /api/jira/prompt remembers the ticket (#882)', () => {
  const REPO = '/work/pay';
  const SKILL = { id: 's_0123abcd', name: 'Review it', prompt: 'Review {key} in {repo}, then stop.' };
  const START = { id: '31', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } };
  const reads = (key: string) => fake.calls.filter((c) => c.method === 'GET' && c.url.includes(`/issue/${key}?`)).length;
  const preview = (key: string, params: Record<string, string> = { action: 'context', mode: 'none' }) =>
    get(`/prompt?${new URLSearchParams({ key, repo: REPO, ...params }).toString()}`);
  /** The three actions a person clicks through: their texts differ, and one ticket read is behind all of them. */
  const threePreviews = async (key: string): Promise<string[]> => [
    (await preview(key, { action: 'execute', mode: 'new', branch: `${key.toLowerCase()}-export`, base: 'develop' }).expect(200)).text,
    (await preview(key).expect(200)).text,
    (await preview(key, { action: `skill:${SKILL.id}`, mode: 'none' }).expect(200)).text
  ];

  beforeAll(async () => {
    prepare('prompt-memory');
    for (const key of ['PAY-701', 'PAY-702', 'PAY-703', 'PAY-704', 'PAY-705']) {
      fake.issues.set(key, makeRawIssue({ key }));
      fake.transitions.set(key, [START]);
    }
    boot = { repos: { PAY: [REPO] }, skills: [SKILL] };
    await build(false);
  });
  afterAll(() => app.close());
  afterEach(() => {
    fake.failNext = null;
    jest.restoreAllMocks();
  });

  it('the ticket read, then three previews: one read of the ticket from Jira, and three different texts', async () => {
    await get('/issue/PAY-701').expect(200);
    expect(new Set(await threePreviews('PAY-701')).size).toBe(3);
    expect(reads('PAY-701')).toBe(1);
  });

  it('a preview after 60 seconds reads the ticket again', async () => {
    await get('/issue/PAY-702').expect(200);
    await preview('PAY-702').expect(200);
    expect(reads('PAY-702')).toBe(1);
    const later = Date.now() + 60_000;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
    await preview('PAY-702').expect(200);
    expect(reads('PAY-702')).toBe(2);
  });

  it('a preview after a transition through this app reads the ticket again', async () => {
    await preview('PAY-703').expect(200);
    await request(app.getHttpServer())
      .post('/api/jira/issue/transition')
      .set('content-type', 'application/json')
      .send(JSON.stringify({ key: 'PAY-703', transitionId: '31' }))
      .expect(200);
    const after = reads('PAY-703');
    await preview('PAY-703').expect(200);
    expect(reads('PAY-703')).toBe(after + 1);
  });

  it('GET /issue/:key twice reads the ticket twice, a remembered one included', async () => {
    await preview('PAY-704').expect(200);
    await get('/issue/PAY-704').expect(200);
    await get('/issue/PAY-704').expect(200);
    expect(reads('PAY-704')).toBe(3);
  });

  it('a failed read is not remembered: the next preview asks again', async () => {
    fake.failNext = ({ url }) => (url.includes('/issue/PAY-705?') ? { status: 500 } : null);
    const refused = await preview('PAY-705');
    expect(refused.status).toBeGreaterThanOrEqual(500);
    fake.failNext = null;
    await preview('PAY-705').expect(200);
    expect(reads('PAY-705')).toBe(2);
  });
});

/**
 * `GET /api/jira/refs` and `GET /api/jira/worktrees` (Jira repo/branch, Task 3; spec §4 and §5.2) — the launch sheet's branch picker and Setup's warnings. The
 * git reads are stubbed here (`jira-refs.test.ts` runs them against real git): what this suite owns is the contract around them — the order of the refusals,
 * the mapping check, the distinct-path rule and the shape handed back. Its own app for the same reason the prompt's is: the routes read `repos` from
 * `jira.json`.
 */
describe('GET /api/jira/refs and /api/jira/worktrees', () => {
  const PAY = '/work/pay';
  const SHARED = '/work/shared';
  const OTHER = '/work/other';
  const REFS: JiraRepoRefs = {
    repo: PAY,
    available: true,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    mainBranch: 'develop',
    defaultBase: 'develop',
    branches: [{ name: 'develop', local: true, remote: true, sync: 'same', committedAt: '2026-01-01T00:00:00.000Z', worktree: PAY, ticket: false }]
  };
  let refs: jest.SpyInstance;
  let trees: jest.SpyInstance;

  beforeAll(async () => {
    prepare('refs');
    boot = { repos: { PAY: [PAY, SHARED], OPS: [SHARED, OTHER] }, repoDefaults: { [OTHER]: { base: 'release/9' } } };
    await build(false);
  });
  afterAll(() => app.close());
  beforeEach(() => {
    refs = jest.spyOn(refsUtil, 'readRepoRefs').mockResolvedValue(REFS);
    trees = jest.spyOn(refsUtil, 'readWorktrees').mockResolvedValue([]);
  });
  afterEach(() => jest.restoreAllMocks());

  const q = (params: Record<string, string>) => `/refs?${new URLSearchParams(params).toString()}`;

  it.each([['absent', undefined], ['empty', ''], ['blank', '   ']])('400 repo is required when the repo is %s', async (_label, repo) => {
    expect((await get(repo === undefined ? '/refs' : q({ repo })).expect(400)).body).toEqual({ error: 'repo is required' });
    expect(refs).not.toHaveBeenCalled();
  });

  it.each([['lower case', 'pay-1'], ['no number', 'PAY'], ['empty', '']])('400 invalid issue key for a key that is %s, before the repo is looked at', async (_label, key) => {
    expect((await get(q({ repo: '/not/mapped', key })).expect(400)).body).toEqual({ error: 'invalid issue key' });
    expect(refs).not.toHaveBeenCalled();
  });

  it('400 <repo> is not mapped when the normalised path is in no project\'s list, quoting the repo as sent', async () => {
    expect((await get(q({ repo: '/work/elsewhere' })).expect(400)).body).toEqual({ error: '/work/elsewhere is not mapped' });
    expect((await get(q({ repo: 'work/pay' })).expect(400)).body).toEqual({ error: 'work/pay is not mapped' });
    expect(refs).not.toHaveBeenCalled();
  });

  it('200 hands the stubbed refs back unchanged, for a path in ANY project\'s list, with a trailing slash dropped', async () => {
    expect((await get(q({ repo: PAY })).expect(200)).body).toEqual(REFS);
    await get(q({ repo: `${OTHER}/` })).expect(200);
    expect(refs.mock.calls[1][0]).toBe(OTHER);
  });

  it('passes the repo\'s stored default base, found by the normalised path, and null for a repo with none', async () => {
    await get(q({ repo: `${OTHER}/`, key: 'PAY-1' })).expect(200);
    await get(q({ repo: SHARED })).expect(200);
    expect(refs.mock.calls.map((c) => [c[0], c[3]])).toEqual([[OTHER, 'release/9'], [SHARED, null]]);
  });

  it('passes the key (null without one), the roots from the environment and a null stored base', async () => {
    const saved = process.env.BM_REPO_ROOTS;
    process.env.BM_REPO_ROOTS = '/work:/more';
    try {
      await get(q({ repo: PAY, key: 'PAY-131' })).expect(200);
      await get(q({ repo: PAY })).expect(200);
    } finally {
      if (saved === undefined) delete process.env.BM_REPO_ROOTS;
      else process.env.BM_REPO_ROOTS = saved;
    }
    expect(refs.mock.calls).toEqual([
      [PAY, 'PAY-131', ['/work', '/more'], null],
      [PAY, null, ['/work', '/more'], null]
    ]);
  });

  it('answers an unavailable repo as a 200 with its reason — the sheet shows it, it is not an error', async () => {
    const down: JiraRepoRefs = { repo: PAY, available: false, reason: 'not mounted into the board' };
    refs.mockResolvedValue(down);
    expect((await get(q({ repo: PAY })).expect(200)).body).toEqual(down);
  });

  it('503 database unavailable when the Jira settings cannot be read, on both routes', async () => {
    await withMongoDown(app, async () => {
      for (const path of [q({ repo: PAY }), '/worktrees']) {
        const res = await get(path).expect(503);
        expect(res.body).toEqual({ error: 'database unavailable' });
      }
    });
    expect(refs).not.toHaveBeenCalled();
    expect(trees).not.toHaveBeenCalled();
  });

  it('/worktrees reads every distinct mapped path once, even when two projects map it, and reports an unavailable one', async () => {
    const tree: JiraWorktree = { repo: PAY, path: PAY, branch: 'develop', main: true };
    trees.mockImplementation(async (repo: string) => (repo === OTHER ? 'does not exist' : repo === PAY ? [tree] : []));
    const res = await get('/worktrees').expect(200);
    expect(res.body).toEqual({ worktrees: [tree], unavailable: [{ repo: OTHER, reason: 'does not exist' }] });
    expect(trees.mock.calls.map((c) => c[0]).sort()).toEqual([OTHER, PAY, SHARED]);
  });

  it('/worktrees is an empty payload when nothing is mapped', async () => {
    const good = { repos: { PAY: [PAY, SHARED], OPS: [SHARED, OTHER] } };
    await readyStore(app, 'jira', {});
    try {
      expect((await get('/worktrees').expect(200)).body).toEqual({ worktrees: [], unavailable: [] });
      expect(trees).not.toHaveBeenCalled();
    } finally {
      await readyStore(app, 'jira', good);
    }
  });
});

describe('unconfigured — GET /api/jira/sessions', () => {
  beforeAll(async () => {
    prepare('sessions-unconfigured', false);
    await build(false);
  });
  afterAll(() => app.close());

  it('is 200 with no links, the dashboard presumed reachable and no read yet — memory only, no outbound call', async () => {
    expect((await get('/sessions').expect(200)).body).toEqual({ links: [], reachable: true, rowsAt: null, saveError: null });
    expect(fake.calls).toEqual([]);
  });
});

describe('configured — GET /api/jira/sessions', () => {
  const SNAPSHOT = { summary: 'A ticket', type: 'Task', parentKey: null };
  const pair = (key: string, sessionId: string) => ({
    key,
    sessionId,
    how: 'branch' as const,
    action: null,
    name: `session ${sessionId}`,
    repo: '/work/pay',
    branch: `${key}-work`,
    surface: null,
    model: null,
    effort: null,
    snapshot: SNAPSHOT,
    startedAt: new Date(Date.now() - 60_000).toISOString()
  });
  let live: JiraLiveService;

  beforeAll(async () => {
    prepare('sessions-configured');
    await build(false);
    live = app.get(JiraLiveService);
  });
  afterAll(() => app.close());

  it('serves each link with its derived state, its row (null once ended) and the dashboard read\'s own time and reachability', async () => {
    live.addLink(pair('PAY-131', 'live-1'));
    live.addLink(pair('PAY-132', 'gone-1'));
    live.end('PAY-132', 'gone-1', 'stopped');
    live.setRows([{ id: 'live-1', status: 'question', permissionWait: true, model: 'opus' }], Date.parse('2026-11-03T10:00:00Z'));

    const outbound = fake.calls.length; // the boot tick's own calls are not this route's
    const body = (await get('/sessions').expect(200)).body;
    expect(body.reachable).toBe(true);
    expect(body.rowsAt).toBe('2026-11-03T10:00:00.000Z');
    expect(body.links).toHaveLength(2);
    const liveOne = body.links.find((l: { sessionId: string }) => l.sessionId === 'live-1');
    const gone = body.links.find((l: { sessionId: string }) => l.sessionId === 'gone-1');
    expect(liveOne).toMatchObject({ key: 'PAY-131', state: 'permission', row: { id: 'live-1', permissionWait: true, model: 'opus' } });
    expect(gone).toMatchObject({ key: 'PAY-132', state: 'ended', row: null, endReason: 'stopped' });
    expect(liveOne.stateSince).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(liveOne.stateSince))).toBe(false);
    expect(fake.calls).toHaveLength(outbound);
  });

  it('a dashboard that did not answer turns a live link Lost contact and leaves an ended one Ended', async () => {
    live.markUnreachable(Date.now());
    try {
      const body = (await get('/sessions').expect(200)).body;
      expect(body.reachable).toBe(false);
      const byId = Object.fromEntries(body.links.map((l: { sessionId: string; state: string }) => [l.sessionId, l.state]));
      expect(byId).toEqual({ 'live-1': 'lost', 'gone-1': 'ended' });
    } finally {
      live.setRows([{ id: 'live-1', status: 'question', permissionWait: true }], Date.now());
    }
  });

  it('stateSince holds while the state holds and moves when the state changes', async () => {
    live.setRows([{ id: 'live-1', status: 'working' }], Date.now());
    const first = (await get('/sessions').expect(200)).body.links.find((l: { sessionId: string }) => l.sessionId === 'live-1');
    expect(first.state).toBe('working');
    await new Promise((r) => setTimeout(r, 15));
    const second = (await get('/sessions').expect(200)).body.links.find((l: { sessionId: string }) => l.sessionId === 'live-1');
    expect(second.stateSince).toBe(first.stateSince);

    await new Promise((r) => setTimeout(r, 15));
    live.setRows([{ id: 'live-1', status: 'question' }], Date.now());
    const third = (await get('/sessions').expect(200)).body.links.find((l: { sessionId: string }) => l.sessionId === 'live-1');
    expect(third.state).toBe('answer');
    expect(Date.parse(third.stateSince)).toBeGreaterThan(Date.parse(first.stateSince));
  });

  it('?open=1 marks a Jira page open and a read without it does not', async () => {
    const note = jest.spyOn(live, 'notePageRead');
    try {
      await get('/sessions').expect(200);
      expect(note).not.toHaveBeenCalled();
      await get('/sessions?open=0').expect(200);
      expect(note).not.toHaveBeenCalled();
      await get('/sessions?open=1').expect(200);
      expect(note).toHaveBeenCalledTimes(1);
      expect(live.pageOpen(Date.now())).toBe(true);
    } finally {
      note.mockRestore();
    }
  });

  // #936: the client's review gate compares repos, and only this side can read the `.git` file that says whose worktree a folder is.
  it('serves each live link’s `folders`, for the folder it was linked with and for its row’s, and null once ended', async () => {
    const base = mkdtempSync(join(tmpdir(), 'bm-sessions-folders-'));
    try {
      const main = join(base, 'pay');
      mkdirSync(join(main, '.git'), { recursive: true });
      const worktree = (path: string, name: string): string => {
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, '.git'), `gitdir: ${main}/.git/worktrees/${name}\n`);
        return path;
      };
      const inside = worktree(join(main, '.worktrees', 'feat-x'), 'feat-x');
      const beside = worktree(join(base, 'pay-x'), 'pay-x');
      live.addLink({ ...pair('PAY-140', 'unlocated'), repo: inside });
      live.addLink({ ...pair('PAY-141', 'located'), repo: '/work/other' });
      live.addLink({ ...pair('PAY-142', 'over'), repo: inside });
      // Started in a subfolder: of the main checkout with no row, of a linked worktree with one.
      const client = join(main, 'client');
      mkdirSync(client);
      mkdirSync(join(inside, 'client'));
      live.addLink({ ...pair('PAY-143', 'sub-unlocated'), repo: client });
      live.addLink({ ...pair('PAY-144', 'sub-located'), repo: '/work/other' });
      live.end('PAY-142', 'over', 'stopped');
      live.setRows(
        [
          { id: 'located', status: 'working', gitBranch: 'feat/x', projectPath: beside },
          { id: 'sub-located', status: 'working', gitBranch: 'feat/x', projectPath: join(inside, 'client') }
        ],
        Date.now()
      );

      const body = (await get('/sessions').expect(200)).body;
      const folders = Object.fromEntries(
        body.links.map((l: { sessionId: string; folders: { repo: string[]; row: string[] } | null }) => [l.sessionId, l.folders])
      );
      const trees = join(main, '.worktrees');
      // `/work` is on no disk here: with no `.git` to say where the checkout ends, every folder above counts.
      const other = ['/work/other', '/work', '/'];
      expect(folders).toMatchObject({
        'live-1': { repo: ['/work/pay', '/work', '/'] },
        'gone-1': null,
        unlocated: { repo: [inside, trees, main], row: [] },
        located: { repo: other, row: [beside, main] },
        over: null,
        'sub-unlocated': { repo: [client, main], row: [] },
        'sub-located': { repo: other, row: [join(inside, 'client'), inside, trees, main] }
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
