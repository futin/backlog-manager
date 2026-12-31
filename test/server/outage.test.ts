import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { GroomGroupsStore } from '../../server/src/agents/groom-groups.store';
import type { StoredGroom } from '../../server/src/agents/groom-groups.store';
import { JiraLinksRepository } from '../../server/src/jira/links.repository';
import { JiraLiveService } from '../../server/src/jira/live.service';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { JiraClient } from '../../server/src/jira/jira.client';
import { JiraPollerService } from '../../server/src/jira/poller.service';
import { mentionsJql } from '../../server/src/jira/mentions.util';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { JIRA_MENTIONS_WINDOW_DAYS } from '../../shared/types';
import type { JiraSessionsPayload } from '../../shared/types';
import { PICKED_B } from '../helpers/accounts';
import { listenLoopback } from '../helpers/app';
import { FakeGithub, FAKE_REPO } from '../helpers/github';
import { FakeJira, makeRawIssue } from '../helpers/jira';
import type { SeededComment } from '../helpers/jira';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { item, makeProject, makeRegistry, writeRunFile } from '../helpers/store';
import rawFixture from '../fixtures/orchestrator-run.json';
import type { OrchestratorRun } from '../../shared/types';

/**
 * The outage sweep: ONE app with every Mongo-backed store loaded, then every write route answers as the spec's "Mongo unavailable" says while that app's own
 * connection is closed (`withMongoDown` — never the shared memory server, which every other jest worker is using). The per-module suites each pin their own
 * route; this one exists so a route added later, or a call site a module missed, cannot slip through, and so the claims that cut across modules are asserted
 * on ONE set of fakes: nothing outbound happened (GitHub, Jira, either dashboard), nothing was spawned, and no request waited out the 2 s server-selection
 * timeout — a closed connection with `bufferCommands: false` must refuse at once. `SLOW_MS` (1.5 s) sits under that timeout, so a route that waits it out and
 * then answers 503 is caught, not only one that hangs; the plan's 3 s ceiling would have let it through. The slowest request measured ~125 ms, so the margin
 * is wide. The refusals themselves are asserted by status and by the absence of every outbound call.
 *
 * Route inventory — every `@Post` under `server/src`, by what it writes:
 *   covered, tier 2 settings (503; `settings/table-columns` has its case in test/server/table-columns.controller.test.ts): Jira boards, boards/delete,
 *   boards/sweep, repos, repo-defaults, skills, skills/delete, skills/order, builtin-models; dashboards entries, entries/delete, entries/enabled, home,
 *   settings; time zone; GitLab sync; tracker sync; watchdog config.
 *   covered, tier 1 (memory is the truth): jira-link and jira-unlink answer 200 with `saveError` set; Jira mentions dismiss, restore, draft, discard and reply
 *   answer 503 and (reply) post nothing to Jira.
 *   covered, a read of the Jira settings (503): dispatch-jira, refused before the reservation, the assign or the spawn.
 *   covered, gated by the sync setting (`syncOffBlock`, 503 `database unavailable`, never the sync-off 409): the twelve `/api/items/*` writes, dispatch, dispatch-groom, plan,
 *   orchestrate and resume of a tracker project, abort, a dispatch to a remote dashboard, prs/merge, prs/auto-merge, prs/update-branch, dispatch-pr-resolve
 *   and dispatch-resolve-parked (zero GitHub calls), and groom-finish and groom-stop of a tracker project's group. Recovery paths that work from memory succeed:
 *   agents/stop, jira-stop, groom-stop of a files project's group, and groom-dismiss.
 *   excluded, they write no Mongo-backed state: review / headless / tick config and tick reset (files under `settings/`, which stay files by design); Jira
 *   issue/assign, issue/transition and sweep (Jira writes or reads only); GitLab sweep (GitLab only); tracker github/sweep, pulls refresh
 *   (GitHub only); pause (a control file); jira-open-desktop (a dashboard call); mentions/sweep (a Jira read).
 */

const fixture = rawFixture as OrchestratorRun;
const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: FAKE_REPO });
const HOME = 'http://dash.test:4173';
const PRO = 'http://pro.test:4173';
const PRO_BOARD = 'http://pro-board.test:4322';
/** Below the 2 s `serverSelectionTimeoutMS` on purpose, so a route that waits server selection out and only then answers 503 is caught. Measured: ~125 ms. */
const SLOW_MS = 1500;
const DOWN = { error: 'database unavailable' };
const KEYS = [
  'BM_JIRA_SITE',
  'BM_JIRA_EMAIL',
  'BM_JIRA_TOKEN',
  'BM_AGENTS',
  'BM_AGENTS_URL',
  'BM_AGENTS_TOKEN',
  'BM_AGENTS_TOKEN_PRO',
  'BM_ORCH_HOME',
  'BM_ORCH_CONTROL_HOME',
  'BM_RESOLVE_PARKED_HOME',
  GITHUB_TOKEN_ENV
] as const;

let saved: Record<string, string | undefined>;
let tmp: string;
let trackerPath: string;
let filesPath: string;
let app: INestApplication;
let gh: FakeGithub;
let jira: FakeJira;
let live: JiraLiveService;
/** Every URL the dashboards (home, Pro, Pro's board) were asked for, and the spawn bodies among them. */
let outbound: string[];
let spawnBodies: Record<string, unknown>[];
const realFetch = global.fetch;
const slow: string[] = [];

/** The home dashboard, Pro's dashboard and Pro's board in one `fetch`: every call recorded, every answer a healthy one. */
function stubFetch(): void {
  outbound = [];
  spawnBodies = [];
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    outbound.push(url);
    const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    let body: unknown = { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' };
    if (path === '/api/spawn') {
      spawnBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      body = { sessionId: 'sess-spawn' };
    }
    else if (path === '/api/configs') body = { projects: [{ dirName: '-bm', name: 'bm', path: trackerPath, lastActiveMs: 1 }] };
    else if (path === '/api/projects') body = [{ name: 'bm', path: '/Users/p/bm', source: 'github', repo: FAKE_REPO, interval: '1m' }];
    else if (path.startsWith('/api/sessions/')) {
      body = {
        id: 'sess-link',
        status: 'working',
        surface: 'dashboard',
        sessionName: 'pay work',
        gitBranch: 'feat/x',
        projectPath: '/work/pay',
        model: 'opus',
        effort: 'high'
      };
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
  }) as jest.Mock;
}

const spawns = (): string[] => outbound.filter((u) => u.endsWith('/api/spawn'));
const jiraWrites = (): string[] =>
  jira.calls.filter((c) => c.method === 'PUT' || (c.method === 'POST' && !c.url.endsWith('/search/jql'))).map((c) => `${c.method} ${c.url}`);

/** The comment a mention reply would have posted: none may exist after a refused reply. */
const commentPosts = (): number => jira.posted.length;

/** Every request in the file goes through here: the answer, and a recorded time that the last test asserts on. */
async function timed<T extends request.Test>(req: T): Promise<request.Response> {
  const start = Date.now();
  const res = await req;
  const took = Date.now() - start;
  if (took >= SLOW_MS) slow.push(`${req.method} ${req.url} took ${took} ms`);
  return res;
}

const api = (method: 'post' | 'get', path: string, body?: unknown): request.Test => {
  const r = request(app.getHttpServer())[method](path);
  return method === 'post' ? r.set('content-type', 'application/json').send(JSON.stringify(body ?? {})) : r;
};
const post = (path: string, body?: unknown) => timed(api('post', path, body));
const get = (path: string) => timed(api('get', path));

function seedMention(key: string, n: number): void {
  jira.issues.set(key, makeRawIssue({ key }));
  const comment: SeededComment = {
    id: String(30_000 + n),
    author: { accountId: 'acc-m', displayName: 'Mara Ilić' },
    created: new Date(Date.now() - 30 * 60_000).toISOString(),
    body: {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mention', attrs: { id: jira.me.accountId, text: '@Ada Lovelace' } },
            { type: 'text', text: ' please look at the refund cron' }
          ]
        }
      ]
    }
  };
  jira.addComments(key, [comment]);
  const jql = mentionsJql(jira.me.accountId, JIRA_MENTIONS_WINDOW_DAYS);
  jira.answers.set(jql, [...(jira.answers.get(jql) ?? []), key]);
}

beforeAll(async () => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  tmp = mkdtempSync(join(tmpdir(), 'bm-outage-'));
  process.env.BM_JIRA_SITE = 'acme.atlassian.net';
  process.env.BM_JIRA_EMAIL = 'ada@example.com';
  process.env.BM_JIRA_TOKEN = 't0k3n';
  process.env.BM_AGENTS = 'on';
  process.env.BM_AGENTS_URL = HOME;
  process.env.BM_AGENTS_TOKEN = 'tok-home';
  process.env.BM_AGENTS_TOKEN_PRO = 'tok-pro';
  process.env.BM_ORCH_HOME = join(tmp, 'orchestrator');
  process.env.BM_ORCH_CONTROL_HOME = join(tmp, 'settings', 'orchestrator-control');
  process.env.BM_RESOLVE_PARKED_HOME = join(tmp, 'resolve-parked');
  process.env[GITHUB_TOKEN_ENV] = 'ghp_outageSweepSentinel';

  gh = new FakeGithub();
  gh.issue(); // #31
  trackerPath = makeProject('bm', [], GITHUB_MARKER);
  filesPath = makeProject('notes', [{ leaf: 'bugs/open', filename: 'bug-1-b.md', content: item('bug-1', 'a bug', '## Symptom\n\nx\n') }]);
  jira = new FakeJira();
  jira.issues.set('PAY-1', makeRawIssue({ key: 'PAY-1' }));
  seedMention('SUP-1', 0);
  seedMention('SUP-2', 1);
  stubFetch();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(makeRegistry([
        { name: 'bm', path: trackerPath },
        { name: 'notes', path: filesPath }
      ]))
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .overrideProvider(JiraClient)
    .useValue(new JiraClient(jira.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  // Every store ready, in a known state: the Jira settings map PAY to a checkout and hold a skill; Pro is a configured machine;
  // the sync setting is its default.
  await readyStore(app, 'jira', { repos: { PAY: ['/work/pay'] }, skills: [{ id: 's_0123abcd', name: 'Review', prompt: 'Review {key}' }] });
  await readyStore(app, 'jira-links');
  await readyStore(app, 'jira-mentions');
  await readyStore(app, 'tracker-sync');
  await readyStore(app, 'gitlab-sync');
  await readyStore(app, 'watchdog');
  await readyStore(app, 'timezone');
  await readyStore(app, 'dashboards', { home: PICKED_B.home, dashboards: [{ name: 'Pro', url: PRO, bmUrl: PRO_BOARD, host: 'pro-mac', models: ['opus'] }] });
  app.get(GithubSource).settleMs = 0;
  live = app.get(JiraLiveService);
  // The caches a real run has: the tracker sweep's issues and the Jira poller's mention, then the pollers stood down so no background tick lands in a log.
  const tracker = app.get(TrackerPollerService);
  await tracker.tick();
  tracker.disarm();
  // The Jira credentials are set, so this one armed at bootstrap and would otherwise tick every `JIRA_POLL_MS` for the whole file, into the down windows too.
  const jiraPoller = app.get(JiraPollerService);
  await jiraPoller.tick();
  jiraPoller.disarm();
  // A reply session on SUP-1, so the draft route reaches the store instead of its own 409.
  live.addLink({
    key: 'SUP-1',
    sessionId: 'rep-1',
    how: 'reply',
    action: null,
    name: 'rep-1',
    repo: '/work/pay',
    branch: null,
    surface: null,
    model: null,
    effort: null,
    snapshot: { summary: 's', type: 'Bug', parentKey: null },
    startedAt: new Date().toISOString()
  } as never);
  await live.settled();
  // State for the two routes that only write when there is something to remove: a dismissed mention to restore and a draft to discard.
  await api('post', '/api/jira/mentions/dismiss', { key: 'SUP-2', commentIds: ['30001'] }).expect(200);
  await api('post', '/api/jira/mentions/draft', { key: 'SUP-1', sessionId: 'rep-1', text: 'draft' }).expect(200);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await app.close();
  global.fetch = realFetch;
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
  rmSync(trackerPath, { recursive: true, force: true });
  rmSync(filesPath, { recursive: true, force: true });
});

describe('with Mongo down', () => {
  it('answers GET /api/health with db unavailable, and ok', async () => {
    const res = await withMongoDown(app, () => get('/api/health'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, db: 'unavailable' });
    expect((await get('/api/health')).body).toMatchObject({ db: 'connected' });
  });

  it.each([
    ['/api/jira/boards', { name: 'Payments', roots: ['PAY-120'], queries: [], interval: '1m' }],
    ['/api/jira/boards/delete', { id: 'b_0123abcd' }],
    ['/api/jira/boards/sweep', { id: 'b_0123abcd' }],
    ['/api/jira/repos', { project: 'PAY', paths: ['/a/b'] }],
    ['/api/jira/repo-defaults', { path: '/a/b', base: 'develop', namePattern: null }],
    ['/api/jira/skills', { name: 'Review', prompt: 'Review {key}' }],
    ['/api/jira/skills/delete', { id: 's_0123abcd' }],
    ['/api/jira/skills/order', { ids: [] }],
    ['/api/jira/builtin-models', { builtin: 'execute', model: 'opus', effort: null }],
    ['/api/dashboards/entries', { entry: { name: 'Pro2', url: 'http://pro2.test:4173', bmUrl: 'http://pro2.test:4322', host: 'pro2' } }],
    ['/api/dashboards/entries/delete', { name: 'Pro' }],
    ['/api/dashboards/entries/enabled', { name: 'Pro', enabled: false }],
    ['/api/dashboards/home', { label: 'Max' }],
    ['/api/dashboards/settings', { threshold: 70 }],
    ['/api/settings/timezone', { timeZone: 'Europe/Belgrade' }],
    ['/api/gitlab/sync', { interval: '5m' }],
    ['/api/trackers/sync', { repo: FAKE_REPO, interval: '1m' }],
    ['/api/agents/watchdog/config', { enabled: false }]
  ])('POST %s is 503 database unavailable, with no Jira write and no spawn', async (path, body) => {
    const before = { writes: jiraWrites().length, spawns: spawns().length };
    const res = await withMongoDown(app, () => post(path, body));
    expect(res.status).toBe(503);
    expect(res.body).toEqual(DOWN);
    expect(jiraWrites()).toHaveLength(before.writes);
    expect(spawns()).toHaveLength(before.spawns);
  });

  it.each([
    ['create', { project: () => trackerPath, section: 'bugs', title: 't', body: 'b' }],
    ['state', { project: () => trackerPath, id: '#31', status: 'done', outcome: 'it worked' }],
    ['claim', { project: () => trackerPath, id: '#31', phase: 'groom', session: 'A' }],
    ['release', { project: () => trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'stopped' }],
    ['heartbeat', { project: () => trackerPath, id: '#31', commentId: 100, session: 'A' }],
    ['body', { project: () => trackerPath, id: '#31', body: 'new text', ifUpdatedAt: '2026-09-02T10:00:00Z' }],
    ['comment', { project: () => trackerPath, id: '#31', body: 'hello' }],
    ['queue', { project: () => trackerPath, id: '#31', queued: true }],
    ['review', { project: () => trackerPath, id: '#31', inReview: true }],
    ['plan-review', { project: () => trackerPath, id: '#31', planReview: true }],
    ['points', { project: () => trackerPath, id: '#31', points: 5 }],
    ['unhold', { project: () => trackerPath, id: '#31', commentId: 100 }]
  ])('POST /api/items/%s on a tracker project is 503, not the sync-off 409, and calls GitHub never', async (route, shape) => {
    const body = { ...shape, project: shape.project() };
    gh.calls.length = 0;
    const res = await withMongoDown(app, () => post(`/api/items/${route}`, body));
    expect(res.status).toBe(503);
    expect(res.body).toEqual(DOWN);
    expect(gh.calls).toEqual([]);
  });

  it('answers a tracker dispatch, groom group, orchestrate and resume with 503, and plan with the item blocked, spawning and calling nothing', async () => {
    gh.calls.length = 0;
    const before = outbound.length;
    const spawnsBefore = spawns().length;
    await withMongoDown(app, async () => {
      const dispatch = await post('/api/agents/dispatch', { itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' });
      expect(dispatch.status).toBe(503);
      expect(dispatch.body).toEqual(DOWN);
      const group = await post('/api/agents/dispatch-groom', { project: trackerPath, ids: ['#31'], permissionMode: 'acceptEdits', remoteControl: false });
      expect({ status: group.status, body: group.body }).toEqual({ status: 503, body: DOWN });
      const orchestrate = await post('/api/agents/orchestrate', { project: trackerPath });
      expect(orchestrate.status).toBe(503);
      expect(orchestrate.body).toEqual(DOWN);
      writeRunFile(join(tmp, 'orchestrator'), trackerPath, { ...fixture, project: trackerPath, status: 'paused', updatedAt: new Date().toISOString() });
      const resume = await post('/api/agents/resume', { project: trackerPath });
      expect(resume.status).toBe(503);
      expect(resume.body).toEqual(DOWN);
      const plan = await post('/api/agents/plan', { itemPath: `gh:${FAKE_REPO}#31` });
      expect(plan.status).toBe(201);
      expect(plan.body.blocked).toBe('database unavailable');
    });
    expect(gh.calls).toEqual([]);
    expect(spawns()).toHaveLength(spawnsBefore);
    // `plan` and the gates may ask the home dashboard what it lists; they may not spawn, and nothing reaches Pro or Pro's board.
    expect(outbound.slice(before).filter((u) => !u.startsWith(HOME))).toEqual([]);
  });

  it('answers an abort of a tracker item with 503 and releases nothing', async () => {
    gh.calls.length = 0;
    const spawnsBefore = spawns().length;
    const res = await withMongoDown(app, () => post('/api/items/abort', { project: trackerPath, id: '#31' }));
    expect(res.status).toBe(503);
    expect(res.body).toEqual(DOWN);
    expect(gh.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(spawns()).toHaveLength(spawnsBefore);
  });

  /** A groom group as its launch leaves it, put in the store by hand: what is asked here is what its verbs do while the settings cannot be read. */
  const group = (project: string, id: string, phase: StoredGroom['phase']): string => {
    const stored = app.get(GroomGroupsStore).add({
      project,
      kind: 'group',
      phase,
      sessionId: 'sess-groom',
      machine: 'home',
      dashboard: 'home',
      permissionMode: 'acceptEdits',
      remoteControl: false,
      items: [{ id, title: 't' }]
    });
    if (phase === 'ended') stored.items[0].state = 'left';
    return stored.id;
  };

  it('answers a finish and a Stop of a tracker groom group with 503, and neither spawns, stops nor releases', async () => {
    gh.calls.length = 0;
    const before = outbound.length;
    await withMongoDown(app, async () => {
      const finish = await post('/api/agents/groom-finish', { groupId: group(trackerPath, '#31', 'ended') });
      expect({ status: finish.status, body: finish.body }).toEqual({ status: 503, body: DOWN });
      const stop = await post('/api/agents/groom-stop', { groupId: group(trackerPath, '#31', 'running') });
      expect({ status: stop.status, body: stop.body }).toEqual({ status: 503, body: DOWN });
      expect((await get('/api/agents/groom-groups')).body.groups).toMatchObject([{ phase: 'running' }]);
    });
    // Listing the items may wake the poller, as a board's read does; a write is what must not happen.
    expect(gh.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(outbound.slice(before)).toEqual([]);
  });

  it('lets Stop of a files groom group and a Dismiss succeed: neither needs a setting', async () => {
    await withMongoDown(app, async () => {
      const id = group(filesPath, 'bug-1', 'running');
      const stop = await post('/api/agents/groom-stop', { groupId: id });
      expect({ status: stop.status, body: stop.body }).toEqual({ status: 200, body: { stopped: true, released: null } });
      expect(outbound.at(-1)).toBe(`${HOME}/api/sessions/sess-groom/stop`);
      const dismiss = await post('/api/agents/groom-dismiss', { groupId: id });
      expect({ status: dismiss.status, body: dismiss.body }).toEqual({ status: 200, body: { groupId: id } });
    });
  });

  it('answers a launch to a remote dashboard with 503 and asks no dashboard and no board', async () => {
    gh.calls.length = 0;
    const before = outbound.length;
    const res = await withMongoDown(app, () =>
      post('/api/agents/dispatch', {
        itemPath: `gh:${FAKE_REPO}#31`,
        action: 'execute',
        prompt: 'x',
        permissionMode: 'acceptEdits',
        base: 'main',
        machine: 'Pro'
      })
    );
    expect(res.status).toBe(503);
    expect(res.body).toEqual(DOWN);
    expect(outbound.length).toBe(before);
    expect(gh.calls).toEqual([]);
  });

  it('lets Stop succeed: the run is asked to end and the abort session is spawned without the account nobody can read, nothing refused', async () => {
    const spawnsBefore = spawns().length;
    writeRunFile(join(tmp, 'orchestrator'), trackerPath, { ...fixture, project: trackerPath, status: 'running', updatedAt: new Date().toISOString() });
    const res = await withMongoDown(app, () => post('/api/agents/stop', { project: trackerPath }));
    expect(res.status).toBe(200);
    expect(res.body.stopRequested).toBe(true);
    expect(spawns().length).toBeGreaterThan(spawnsBefore);
    expect(spawnBodies.at(-1)).not.toHaveProperty('account');
  });

  it('keeps jira-link and jira-unlink on memory: 200, the link changes, saveError names the failure, and Mongo catches up after', async () => {
    const stored = async () => (await app.get(JiraLinksRepository).loadAll()).links.some((l) => l.key === 'PAY-1' && l.sessionId === 'sess-link');
    await withMongoDown(app, async () => {
      const link = await post('/api/agents/jira-link', { key: 'PAY-1', sessionId: 'sess-link' });
      expect(link.status).toBe(200);
      expect(link.body).toEqual({ ok: true, linked: 'added' });
      await live.settled();
      const sessions = (await get('/api/jira/sessions')).body as JiraSessionsPayload;
      expect(sessions.saveError?.message).toEqual(expect.any(String));
      expect(sessions.links.some((l) => l.sessionId === 'sess-link')).toBe(true);
    });
    await live.settled();
    expect(live.saveError()).toBeNull();
    expect(await stored()).toBe(true);
    await withMongoDown(app, async () => {
      const unlink = await post('/api/agents/jira-unlink', { key: 'PAY-1', sessionId: 'sess-link' });
      expect(unlink.status).toBe(200);
    });
    await live.settled();
    expect(live.saveError()).toBeNull();
    expect(await stored()).toBe(false);
  }, 30_000);

  it('lets jira-stop succeed from memory: a live linked session is stopped on the dashboard and ended while Mongo is down', async () => {
    const link = await post('/api/agents/jira-link', { key: 'PAY-1', sessionId: 'sess-link' });
    expect(link.status).toBe(200);
    const res = await withMongoDown(app, () => post('/api/agents/jira-stop', { key: 'PAY-1', sessionId: 'sess-link' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(live.liveLinks().some((l) => l.sessionId === 'sess-link')).toBe(false);
    await live.settled();
  }, 30_000);

  it.each([
    ['merge', '/api/prs/merge', { repo: FAKE_REPO, number: 7, method: 'squash', headSha: 'a'.repeat(40) }],
    ['auto-merge', '/api/prs/auto-merge', { repo: FAKE_REPO, number: 7, enable: true, method: 'squash' }],
    ['update-branch', '/api/prs/update-branch', { repo: FAKE_REPO, number: 7, headSha: 'a'.repeat(40) }],
    ['dispatch-pr-resolve', '/api/agents/dispatch-pr-resolve', { repo: FAKE_REPO, number: 7 }]
  ])('answers %s with 503 and calls GitHub zero times: its sync gate cannot read the setting', async (_name, path, body) => {
    gh.calls.length = 0;
    const spawnsBefore = spawns().length;
    const res = await withMongoDown(app, () => post(path, body));
    expect(res.status).toBe(503);
    expect(res.body).toEqual(DOWN);
    expect(gh.calls).toEqual([]);
    expect(spawns()).toHaveLength(spawnsBefore);
  });

  it('answers dispatch-resolve-parked with 503 and calls GitHub zero times: its run is on disk, its sync gate is not', async () => {
    const queue = [{ ...fixture.queue[0], id: '31', stage: 'parked' as const }];
    writeRunFile(join(tmp, 'orchestrator'), trackerPath, { ...fixture, runId: 'run-20261223-134153', project: trackerPath, status: 'done', queue });
    gh.calls.length = 0;
    const spawnsBefore = spawns().length;
    const res = await withMongoDown(app, () => post('/api/agents/dispatch-resolve-parked', { project: trackerPath, runId: 'run-20261223-134153' }));
    expect({ status: res.status, body: res.body }).toEqual({ status: 503, body: DOWN });
    expect(gh.calls).toEqual([]);
    expect(spawns()).toHaveLength(spawnsBefore);
  });

  it('answers a Jira Run with 503 before the reservation, the assign or the spawn: its repo mapping is a read of the settings it cannot get', async () => {
    const spawnsBefore = spawns().length;
    const res = await withMongoDown(app, () =>
      post('/api/agents/dispatch-jira', {
        key: 'PAY-1',
        repo: '/work/pay',
        action: 'execute',
        assign: true,
        transitionId: '31',
        mode: 'new',
        branch: 'pay-1-export',
        base: 'develop',
        permissionMode: 'acceptEdits',
        remoteControl: false
      })
    );
    expect(res.status).toBe(503);
    expect(res.body).toEqual(DOWN);
    expect(jiraWrites()).toEqual([]);
    expect(spawns()).toHaveLength(spawnsBefore);
    expect(live.links().some((l) => l.key === 'PAY-1' && l.how === 'run')).toBe(false);
  });

  it.each([
    ['dismiss', '/api/jira/mentions/dismiss', { key: 'SUP-1', commentIds: ['30000'] }],
    ['restore', '/api/jira/mentions/restore', { key: 'SUP-2' }],
    ['draft', '/api/jira/mentions/draft', { key: 'SUP-1', sessionId: 'rep-1', text: 'hi' }],
    ['discard', '/api/jira/mentions/draft/discard', { key: 'SUP-1' }],
    ['reply', '/api/jira/mentions/reply', { key: 'SUP-1', text: 'Thanks' }]
  ])('answers mentions %s with 503, and a reply posts nothing to Jira', async (_name, path, body) => {
    const posts = commentPosts();
    const res = await withMongoDown(app, () => post(path, body));
    expect(res.status).toBe(503);
    expect(res.body).toEqual(DOWN);
    expect(commentPosts()).toBe(posts);
  });

  it('did not wait out a server-selection timeout on any request above (none took SLOW_MS, which is under it)', () => {
    expect(slow).toEqual([]);
  });
});
