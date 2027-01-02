import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { TrackerSyncRepository } from '../../server/src/tracker/tracker-sync.repository';
import { parseClaim } from '../../server/src/tracker/claim';
import { DispatchRecordsService } from '../../server/src/items/dispatch-records.service';
import { RemoteStartingService } from '../../server/src/orchestrator/remote-starting.service';
import { DashboardsRepository } from '../../server/src/agents/dashboards/dashboards.repository';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { FakeGithub, FAKE_REPO } from '../helpers/github';
import { listenLoopback } from '../helpers/app';
import { readyStore, seedStore, withMongoDown } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';
import { CLAIM_STALE_MS } from '../../shared/types';
import type { BacklogItem, ClaimRecord, ItemsIndex } from '../../shared/types';

/**
 * `POST /api/items/abort` (#225) — the board's release of a claim whose session was stopped and so never ran its own closing `stop`.
 *
 * Two fakes, kept apart for the reason `tracker-dispatch.test.ts` gives: GitHub is the in-memory `FakeGithub` behind a real `GithubClient`, and the
 * DASHBOARD is global `fetch`, because that is the one `AgentsService` and the abort path both call it through. `dash` below is what the dashboard answers
 * for the two calls an abort can make — the session stop (case A) and the holder's one row (case B), found in `sessions` — and `dashCalls` is every URL it was
 * asked for, so a case can say "the dashboard was never asked" as well as "it was asked once".
 *
 * Every case seeds the claim as comment 100 on issue #31 and asserts against the comment itself (`claimIn`), never only against the route's answer: the
 * release that matters is the one GitHub now holds.
 */

const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: FAKE_REPO });
const TOKEN = 'ghp_bug225AbortSentinel';
const HOST = 'laptop';

const dirs: string[] = [];
const env = { ...process.env };
const realFetch = global.fetch;

let app: INestApplication;
let gh: FakeGithub;
let filesPath: string;
let trackerPath: string;

type Answer = { status: number; body: unknown } | 'throw';
interface Dash {
  stop: Answer;
  sessions: Answer;
}
let dash: Dash;
/** Answers for one dashboard alone, by its origin, for the cases that need two dashboards to disagree; `dash` answers for every other. */
let dashAt: Map<string, Partial<Dash>>;
let dashCalls: { method: string; url: string }[];
/** The `authorization` header each call carried, keyed by URL — kept apart from `dashCalls` so the older `toEqual` assertions on it stay as they were. */
let dashAuth: Map<string, string | undefined>;

function project(name: string, marker?: string): string {
  const root = makeProject(name, [], marker);
  dirs.push(root);
  return root;
}

function answer(a: Answer): Promise<Response> {
  if (a === 'throw') return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
  return Promise.resolve({ ok: a.status >= 200 && a.status < 300, status: a.status, json: () => Promise.resolve(a.body) } as Response);
}

/** `GET /api/sessions/<id>/row` as the dashboard answers it from the sessions a case listed: the row, or its 404. A failure is passed through as it is. */
function rowOf(sessions: Answer, id: string): Answer {
  if (sessions === 'throw' || sessions.status !== 200) return sessions;
  const row = (sessions.body as { sessions: { id: string }[] }).sessions.find((s) => s.id === id);
  return row === undefined ? { status: 404, body: { error: 'no such session' } } : { status: 200, body: row };
}

function stubDashboard(): void {
  dashCalls = [];
  dashAt = new Map();
  dashAuth = new Map();
  dash = { stop: { status: 200, body: { stopped: true } }, sessions: { status: 200, body: { sessions: [] } } };
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    dashCalls.push({ method: init?.method ?? 'GET', url });
    dashAuth.set(url, (init?.headers as Record<string, string> | undefined)?.authorization);
    const here = { ...dash, ...dashAt.get(new URL(url).origin) };
    if (/\/api\/sessions\/[^/]+\/stop$/.test(url)) return answer(here.stop);
    const row = /\/api\/sessions\/([^/]+)\/row$/.exec(url);
    if (row !== null) return answer(rowOf(here.sessions, decodeURIComponent(row[1])));
    if (url.endsWith('/api/configs')) {
      return answer({ status: 200, body: { projects: [{ dirName: '-abs-gamma', name: 'gamma', path: trackerPath, lastActiveMs: 1 }] } });
    }
    if (url.endsWith('/api/spawn')) return answer({ status: 200, body: { sessionId: 'sess-1' } });
    return answer({ status: 200, body: { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' } });
  }) as jest.Mock;
}

function record(over: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    v: 1,
    session: 'A',
    host: HOST,
    phase: 'groom',
    at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat: new Date().toISOString(),
    counters: { groomElapsed: 11, executeElapsed: 22, groomTokens: 33, executeTokens: 44 },
    ...over
  };
}

function claimIn(id: number): ClaimRecord | null {
  const comment = gh.comments.get(id);
  return comment === undefined ? null : parseClaim(comment as never, () => undefined);
}

/** Seed #31 as claimed and in progress, then let the poller cache it — the state a stopped session leaves behind. */
async function seed(over: Partial<ClaimRecord> = {}): Promise<void> {
  gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }], assignees: [{ login: 'futin' }] });
  gh.claim(record(over), 31, 100);
  await sync();
}

/**
 * Seed #31 as claimed by a session the BOARD dispatched: the dispatch first, on an unclaimed issue, and the claim after — the order a real one happens in.
 * Seeding the claim first and dispatching over it was how #225's cases read, and #227 made the dispatch route refuse that: an item somebody holds is not
 * dispatchable, whether or not it is the id the stub dashboard is about to hand back.
 */
async function seedDispatched(over: Partial<ClaimRecord> = {}, machine?: string): Promise<void> {
  gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }], assignees: [{ login: 'futin' }] });
  await sync();
  await dispatch(machine);
  gh.claim(record({ session: 'sess-1', ...over }), 31, 100);
  await sync();
}

async function sync(): Promise<void> {
  const poller = app.get(TrackerPollerService);
  await poller.tick();
  poller.disarm();
  gh.calls.length = 0;
  dashCalls.length = 0;
}

function abort(body: Record<string, unknown> = { project: trackerPath, id: '#31' }): request.Test {
  return request(app.getHttpServer()).post('/api/items/abort').send(body);
}

/** `machine` names the dashboard entry to launch on — absent, Home, as every case but the second-entry ones sends. */
async function dispatch(machine?: string): Promise<void> {
  const res = await request(app.getHttpServer())
    .post('/api/agents/dispatch')
    .send({
      itemPath: `gh:${FAKE_REPO}#31`,
      action: 'execute',
      prompt: 'Use the backlog-execute skill on #31.',
      permissionMode: 'acceptEdits',
      ...(machine === undefined ? {} : { machine })
    })
    .expect(201);
  expect(res.body).toEqual({ sessionId: 'sess-1' });
  dashCalls.length = 0;
}

function stopCalls(): { method: string; url: string }[] {
  return dashCalls.filter((c) => c.url.includes('/stop'));
}

/** Every read of a session, row or list: what a case that needs neither, or exactly one row, asserts on. */
function sessionReads(): string[] {
  return dashCalls.filter((c) => c.method === 'GET' && c.url.includes('/api/sessions')).map((c) => c.url);
}

function commentPatches(): unknown[] {
  return gh.matching('/issues/comments/100', 'PATCH');
}

beforeEach(async () => {
  process.env.BM_AGENTS = 'on';
  process.env.BM_AGENTS_URL = 'http://dash.test:4173';
  process.env.BM_MACHINE_NAME = HOST;
  process.env[GITHUB_TOKEN_ENV] = TOKEN;

  gh = new FakeGithub();
  filesPath = project('alpha');
  trackerPath = project('gamma', GITHUB_MARKER);
  stubDashboard();

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(
      makeRegistry([
        { name: 'alpha', path: filesPath },
        { name: 'gamma', path: trackerPath }
      ])
    )
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'dashboards');
  await readyStore(app, 'tracker-sync');
  app.get(GithubSource).settleMs = 0;
});

afterEach(async () => {
  await app.close();
  process.env = { ...env };
  global.fetch = realFetch;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('case A — the board dispatched the holding session', () => {
  it('stops the session once, then releases the claim aborted, clearing in-progress and the assignee and keeping the counters', async () => {
    await seedDispatched({ session: 'sess-1' });

    const res = await abort().expect(201);

    expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
    expect(stopCalls()).toEqual([{ method: 'POST', url: 'http://dash.test:4173/api/sessions/sess-1/stop' }]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
    expect(claimIn(100)?.counters).toEqual({ groomElapsed: 11, executeElapsed: 22, groomTokens: 33, executeTokens: 44 });
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('in-progress');
    expect(gh.issues.get(31)?.assignees).toEqual([]);
  });

  /* #17 (final review M2). On a repo whose sync is off the release is refused — so the stop must be too, or the board kills the session and then reports a
     refusal with the claim still live. The refusal comes first, before the dashboard or GitHub is asked anything. */
  it('refuses on a repo whose sync is off BEFORE stopping the session, and edits nothing', async () => {
    await seedDispatched({ session: 'sess-1' });
    await app.get(TrackerSyncRepository).write(FAKE_REPO, 'off');

    const res = await abort().expect(409);

    expect(res.body).toEqual({ error: `sync is off for ${FAKE_REPO} — turn it on in GitHub › Settings` });
    expect(stopCalls()).toEqual([]);
    expect(gh.calls).toEqual([]);
    expect(claimIn(100)?.released).toBeUndefined();
  });

  /* Case A needs no host match and no session row: the board started this session itself, so the stop it just sent is the proof. */
  it('needs neither a host match nor the session’s row', async () => {
    delete process.env.BM_MACHINE_NAME;
    await seedDispatched({ session: 'sess-1', host: 'another-machine' });

    await abort().expect(201);
    expect(sessionReads()).toEqual([]);
    expect(claimIn(100)?.released?.reason).toBe('aborted');
  });

  /* A 404 `no live session` is a session with no process right now — gone, or a board-dispatched `claude -p` between turns — and the person asked to
     stop it, so the claim goes. `stopped: false` because nothing was stopped by this request. */
  it('still releases when the dashboard answers 404 no live session, reporting stopped: false', async () => {
    await seedDispatched({ session: 'sess-1' });
    dash.stop = { status: 404, body: { error: 'no live session' } };

    const res = await abort().expect(201);
    expect(res.body).toEqual({ id: '#31', released: true, stopped: false });
    expect(claimIn(100)?.released?.reason).toBe('aborted');
  });

  it('proceeds on a stopping answer too — the SIGTERM has been sent', async () => {
    await seedDispatched({ session: 'sess-1' });
    dash.stop = { status: 200, body: { stopping: true } };

    const res = await abort().expect(201);
    expect(res.body.stopped).toBe(true);
  });

  /* The dashboard answers 404 for a second reason with nothing to do with the session: remote answers switched off. That 404 says nothing about
     whether the process is alive, so it must not read as "no live session". */
  it('502s on a 404 that is NOT no-live-session, and edits nothing', async () => {
    await seedDispatched({ session: 'sess-1' });
    dash.stop = { status: 404, body: { error: 'remote answers disabled' } };

    await abort().expect(502);
    expect(commentPatches()).toEqual([]);
    expect(claimIn(100)?.released).toBeUndefined();
  });

  it('502s on a 500 from the stop, and edits nothing — the session may still be running', async () => {
    await seedDispatched({ session: 'sess-1' });
    dash.stop = { status: 500, body: { error: 'boom' } };

    await abort().expect(502);
    expect(commentPatches()).toEqual([]);
    expect(claimIn(100)?.released).toBeUndefined();
  });

  it('502s when the stop never comes back, and edits nothing', async () => {
    await seedDispatched({ session: 'sess-1' });
    dash.stop = 'throw';

    const res = await abort().expect(502);
    expect(res.body.error).toMatch(/ECONNREFUSED/);
    expect(commentPatches()).toEqual([]);
  });

  /* A second abort after a GitHub failure must still work: the record is kept until the release lands. */
  it('keeps the dispatch record until the release has landed', async () => {
    await seedDispatched({ session: 'sess-1' });
    gh.failNext = { fragment: '/issues/comments/100', status: 500 };

    await abort().expect(502);
    dash.stop = { status: 404, body: { error: 'no live session' } };
    await abort().expect(201);
    expect(stopCalls()).toHaveLength(2);
    expect(claimIn(100)?.released?.reason).toBe('aborted');
  });
});

describe('case B — no dispatch record', () => {
  it('releases a same-host claim the dashboard reports idle, with stopped: false and no stop call', async () => {
    await seed();
    dash.sessions = { status: 200, body: { sessions: [{ id: 'A', status: 'idle' }] } };

    const res = await abort().expect(201);
    expect(res.body).toEqual({ id: '#31', released: true, stopped: false });
    expect(stopCalls()).toEqual([]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('in-progress');
  });

  /* #877 — the list has a cap, so a session missing from it may be running. One row has none. */
  it('asks for the holder’s one row, never the whole session list', async () => {
    await seed();
    dash.sessions = { status: 200, body: { sessions: [{ id: 'A', status: 'idle' }] } };

    await abort().expect(201);
    expect(sessionReads()).toEqual(['http://dash.test:4173/api/sessions/A/row']);
  });

  it('releases a same-host claim the dashboard reports incomplete', async () => {
    await seed();
    dash.sessions = { status: 200, body: { sessions: [{ id: 'A', status: 'incomplete' }] } };
    await abort().expect(201);
  });

  for (const status of ['working', 'question']) {
    it(`refuses (409) a session the dashboard reports ${status}, and edits nothing`, async () => {
      await seed();
      dash.sessions = { status: 200, body: { sessions: [{ id: 'A', status }] } };

      const res = await abort().expect(409);
      expect(res.body.error).toMatch(new RegExp(status));
      expect(commentPatches()).toEqual([]);
    });
  }

  it('refuses (409) a session the dashboard does not know', async () => {
    await seed();
    dash.sessions = { status: 200, body: { sessions: [{ id: 'someone-else', status: 'idle' }] } };

    await abort().expect(409);
    expect(commentPatches()).toEqual([]);
  });

  it('502s when the dashboard cannot be reached, and edits nothing', async () => {
    await seed();
    dash.sessions = 'throw';

    await abort().expect(502);
    expect(commentPatches()).toEqual([]);
  });

  it('refuses (409) when agents are off on this machine — nothing to ask', async () => {
    process.env.BM_AGENTS = 'off';
    await seed();

    await abort().expect(409);
    expect(dashCalls).toEqual([]);
    expect(commentPatches()).toEqual([]);
  });

  it('refuses (409) a claim held on another machine, without asking the dashboard', async () => {
    await seed({ host: 'another-machine' });
    dash.sessions = { status: 200, body: { sessions: [{ id: 'A', status: 'idle' }] } };

    const res = await abort().expect(409);
    expect(res.body.error).toMatch(/another-machine/);
    expect(dashCalls).toEqual([]);
    expect(commentPatches()).toEqual([]);
  });

  /* The `sameHost` guard shape: absence never matches, on either side. */
  it('refuses (409) a claim that records no host', async () => {
    await seed({ host: undefined });
    dash.sessions = { status: 200, body: { sessions: [{ id: 'A', status: 'idle' }] } };

    await abort().expect(409);
    expect(commentPatches()).toEqual([]);
  });

  for (const blank of [undefined, '', '   ']) {
    it(`refuses (409) when this server has no machine name (${JSON.stringify(blank)})`, async () => {
      if (blank === undefined) delete process.env.BM_MACHINE_NAME;
      else process.env.BM_MACHINE_NAME = blank;
      await seed();
      dash.sessions = { status: 200, body: { sessions: [{ id: 'A', status: 'idle' }] } };

      const res = await abort().expect(409);
      expect(res.body.error).toMatch(/BM_MACHINE_NAME/);
      expect(commentPatches()).toEqual([]);
    });
  }
});

/**
 * Multi-dashboard task 7 — the stop goes to the machine the card was dispatched to. A remote's `dashboards.json` entry (`Pro`, host `pro-mac`) is read per
 * request, so each case writes its own file. The ladder: a dispatch record names its machine; with none, the claim's `host` finds a remote; otherwise today's
 * home-only path (and its refusals) runs unchanged — the two cases in `case B` above that name another machine and no host at all still land there.
 */
describe('stop routed to the machine', () => {
  const PRO = 'http://pro.test:4173';

  /** The stored machine list, replaced: the store is read per request, so the next abort sees it. */
  async function writeDashboards(entries: unknown[]): Promise<void> {
    await seedStore(app, 'dashboards', { dashboards: entries });
  }

  const pro = { name: 'Pro', url: PRO, bmUrl: 'http://pro.test:4322', host: 'pro-mac' };

  beforeEach(async () => {
    process.env.BM_AGENTS_TOKEN = 'home-token';
    process.env.BM_AGENTS_TOKEN_PRO = 'pro-token';
    await writeDashboards([pro]);
  });

  function recordFor(session: string, machine: string): void {
    app.get(DispatchRecordsService).record(session, { projectPath: trackerPath, itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', machine, at: Date.now() });
  }

  it('stops a card dispatched to Pro on Pro, with Pro’s token, then releases the claim aborted', async () => {
    await seed({ session: 'sess-pro', host: 'pro-mac' });
    recordFor('sess-pro', 'Pro');

    const res = await abort().expect(201);

    expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
    expect(stopCalls()).toEqual([{ method: 'POST', url: `${PRO}/api/sessions/sess-pro/stop` }]);
    expect(dashAuth.get(`${PRO}/api/sessions/sess-pro/stop`)).toBe('Bearer pro-token');
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
  });

  it('stops a record whose machine is home on home’s URL with home’s token, as before', async () => {
    await seed({ session: 'sess-home' });
    recordFor('sess-home', 'home');

    await abort().expect(201);

    expect(stopCalls()).toEqual([{ method: 'POST', url: 'http://dash.test:4173/api/sessions/sess-home/stop' }]);
    expect(dashAuth.get('http://dash.test:4173/api/sessions/sess-home/stop')).toBe('Bearer home-token');
  });

  /* Review Focus 4: this server restarted, so there is no record. The claim's host is the only trace of where the session runs. */
  it('with no record, finds Pro by the claim host, stops there, then releases without asking Pro about the session', async () => {
    await seed({ session: 'sess-pro', host: 'pro-mac' });

    const res = await abort().expect(201);

    expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
    expect(stopCalls()).toEqual([{ method: 'POST', url: `${PRO}/api/sessions/sess-pro/stop` }]);
    expect(dashAuth.get(`${PRO}/api/sessions/sess-pro/stop`)).toBe('Bearer pro-token');
    expect(sessionReads()).toEqual([]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
  });

  // Switching a machine off stops new work from going there; what already runs there must still be stoppable, or the switch would strand it.
  it.each([
    ['its dispatch record', true],
    ['the claim host alone', false]
  ])('still stops a session on Pro after Pro is switched off, found by %s', async (_label, recorded) => {
    await writeDashboards([{ ...pro, enabled: false }]);
    await seed({ session: 'sess-pro', host: 'pro-mac' });
    if (recorded) recordFor('sess-pro', 'Pro');

    const res = await abort().expect(201);

    expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
    expect(stopCalls()).toEqual([{ method: 'POST', url: `${PRO}/api/sessions/sess-pro/stop` }]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
  });

  /* #862. With no record nothing shows the board started this session, so Pro's `no live session` can mean "never one of mine" — a backlog-execute somebody
     typed at Pro's own terminal, still working. Pro's row for the session is the second question, and only a session it knows as not running is released. */
  describe('with no record and a stop that found no process on Pro', () => {
    const STOP = { method: 'POST', url: `${PRO}/api/sessions/sess-pro/stop` };
    const ROW = { method: 'GET', url: `${PRO}/api/sessions/sess-pro/row` };

    beforeEach(async () => {
      await seed({ session: 'sess-pro', host: 'pro-mac' });
      dash.stop = { status: 404, body: { error: 'no live session' } };
    });

    for (const status of ['working', 'question']) {
      it(`refuses (409) a session Pro reports ${status}, naming it and Pro, and the claim stays`, async () => {
        dash.sessions = { status: 200, body: { sessions: [{ id: 'sess-pro', status }] } };

        const res = await abort().expect(409);

        expect(res.body).toEqual({ error: `session sess-pro is ${status} on Pro — stop it there before releasing its claim` });
        expect(commentPatches()).toEqual([]);
        expect(claimIn(100)?.released).toBeUndefined();
      });
    }

    it('refuses (409) a session Pro does not know — not found is not the same as not running', async () => {
      dash.sessions = { status: 200, body: { sessions: [{ id: 'someone-else', status: 'idle' }] } };

      const res = await abort().expect(409);

      expect(res.body).toEqual({ error: 'the dashboard on Pro does not know session sess-pro, so nothing shows it is not running' });
      expect(commentPatches()).toEqual([]);
      expect(claimIn(100)?.released).toBeUndefined();
    });

    it('releases a session Pro reports idle, with stopped: false, asking Pro for its row with Pro’s token and never home’s', async () => {
      dash.sessions = { status: 200, body: { sessions: [{ id: 'sess-pro', status: 'idle' }] } };

      const res = await abort().expect(201);

      expect(res.body).toEqual({ id: '#31', released: true, stopped: false });
      expect(dashCalls).toEqual([STOP, ROW]);
      expect(dashAuth.get(ROW.url)).toBe('Bearer pro-token');
      expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
    });

    it('502s when Pro’s row cannot be read, and edits nothing', async () => {
      dash.sessions = { status: 500, body: { error: 'boom' } };

      await abort().expect(502);

      expect(dashCalls).toEqual([STOP, ROW]);
      expect(commentPatches()).toEqual([]);
      expect(claimIn(100)?.released).toBeUndefined();
    });
  });

  /* A record is what makes `no live session` enough: the board started that process, so the answer is about it. The row says `working` here, so a row that
     was read after all would refuse. */
  it('with a record for Pro, releases on Pro’s 404 no live session without asking Pro about the session', async () => {
    await seed({ session: 'sess-pro', host: 'pro-mac' });
    recordFor('sess-pro', 'Pro');
    dash.stop = { status: 404, body: { error: 'no live session' } };
    dash.sessions = { status: 200, body: { sessions: [{ id: 'sess-pro', status: 'working' }] } };

    const res = await abort().expect(201);

    expect(res.body).toEqual({ id: '#31', released: true, stopped: false });
    expect(dashCalls).toEqual([{ method: 'POST', url: `${PRO}/api/sessions/sess-pro/stop` }]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
  });

  it('with no record and a host that matches no machine, keeps today’s refusal and asks nobody', async () => {
    await seed({ host: 'ghost@box' });

    const res = await abort().expect(409);

    expect(res.body).toEqual({ error: `#31 is held on ghost@box, not this one (${HOST})` });
    expect(dashCalls).toEqual([]);
    expect(commentPatches()).toEqual([]);
  });

  it('with no record and the claim host equal to BM_MACHINE_NAME, runs today’s home path (working → 409)', async () => {
    await seed();
    dash.sessions = { status: 200, body: { sessions: [{ id: 'A', status: 'working' }] } };

    const res = await abort().expect(409);

    expect(res.body.error).toMatch(/working/);
    expect(stopCalls()).toEqual([]);
    expect(commentPatches()).toEqual([]);
  });

  it('502s when Pro’s stop fails, naming the untouched claim, and releases nothing', async () => {
    await seed({ session: 'sess-pro', host: 'pro-mac' });
    dash.stop = { status: 500, body: { error: 'boom' } };

    const res = await abort().expect(502);

    expect(res.body.error).toMatch(/the claim is untouched/);
    expect(stopCalls()).toHaveLength(1);
    expect(commentPatches()).toEqual([]);
    expect(claimIn(100)?.released).toBeUndefined();
  });

  it('409s a record whose machine was since removed from the file, and leaves the claim untouched', async () => {
    await seed({ session: 'sess-pro', host: 'pro-mac' });
    recordFor('sess-pro', 'Pro');
    await writeDashboards([]);

    const res = await abort().expect(409);

    expect(res.body).toEqual({ error: '#31 was dispatched to Pro, which is no longer configured' });
    expect(dashCalls).toEqual([]);
    expect(commentPatches()).toEqual([]);
    expect(claimIn(100)?.released).toBeUndefined();
  });

  /* #1027 — a record names its machine by the entry's name, and the name is what a rename changes. Left behind, it made the 409 above of a dashboard that is
     still configured. */
  describe('after the dashboard was renamed', () => {
    const LAPTOP = 'Laptop';

    function rename(from: string, to: string): request.Test {
      return request(app.getHttpServer())
        .post('/api/dashboards/entries')
        .send({ entry: { ...pro, name: to }, replaces: from });
    }

    beforeEach(async () => {
      process.env.BM_AGENTS_TOKEN_LAPTOP = 'laptop-token';
      await seed({ session: 'sess-pro', host: 'pro-mac' });
      recordFor('sess-pro', 'Pro');
    });

    it('stops the session on the renamed dashboard, with the new name’s token, and releases the claim', async () => {
      await rename('Pro', LAPTOP).expect(200);

      const res = await abort().expect(201);

      expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
      expect(stopCalls()).toEqual([{ method: 'POST', url: `${PRO}/api/sessions/sess-pro/stop` }]);
      expect(dashAuth.get(`${PRO}/api/sessions/sess-pro/stop`)).toBe('Bearer laptop-token');
      expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
    });

    it('works for a rename that only changes the case', async () => {
      await rename('Pro', 'PRO').expect(200);

      expect((await abort().expect(201)).body).toEqual({ id: '#31', released: true, stopped: true });
      expect(app.get(DispatchRecordsService).get('sess-pro')).toBeNull();
    });

    it('moves a launch still starting there as well, and leaves every other machine’s alone', async () => {
      const starting = app.get(RemoteStartingService);
      starting.markProject(trackerPath, { id: 'Pro', host: 'pro-mac' });
      recordFor('sess-home', 'home');

      await rename('Pro', LAPTOP).expect(200);

      expect(starting.projectBlock(trackerPath, LAPTOP)?.machine).toBe(LAPTOP);
      expect(starting.projectBlock(trackerPath, 'Pro')).toBeNull();
      expect(app.get(DispatchRecordsService).get('sess-home')?.machine).toBe('home');
    });

    it.each([
      ['refused (400, the name is taken)', async () => void (await rename('Pro', 'Mini').expect(400))],
      ['not written (503, the database is down)', async () => void (await withMongoDown(app, () => rename('Pro', LAPTOP).expect(503)))]
    ])('changes no record when the rename was %s', async (_label, failedRename) => {
      await writeDashboards([pro, { name: 'Mini', url: 'http://mini.test:4173', bmUrl: 'http://mini.test:4322', host: 'mini-mac' }]);
      app.get(RemoteStartingService).markProject(trackerPath, { id: 'Pro', host: 'pro-mac' });

      await failedRename();

      expect(app.get(DispatchRecordsService).get('sess-pro')?.machine).toBe('Pro');
      expect(app.get(RemoteStartingService).projectBlock(trackerPath, 'Pro')?.machine).toBe('Pro');
    });

    it('keeps the record’s name when the entry is saved under its own name, or deleted', async () => {
      await request(app.getHttpServer())
        .post('/api/dashboards/entries')
        .send({ entry: { ...pro, bmUrl: 'http://pro.test:5177' }, replaces: 'Pro' })
        .expect(200);
      await request(app.getHttpServer()).post('/api/dashboards/entries/delete').send({ name: 'Pro' }).expect(200);

      expect((await abort().expect(409)).body).toEqual({ error: '#31 was dispatched to Pro, which is no longer configured' });
    });
  });

  /* #877 — two dashboards on one computer carry one `host`, and `byHost` used to answer the first. Its 404 `no live session` then released the claim of a
     session the second one was running. */
  describe('two dashboards on the claim’s host', () => {
    const MINI = 'http://mini.test:4173';
    const noLive: Answer = { status: 404, body: { error: 'no live session' } };
    const reporting = (status: string): Answer => ({ status: 200, body: { sessions: [{ id: 'sess-pro', status }] } });

    beforeEach(async () => {
      process.env.BM_AGENTS_TOKEN_MINI = 'mini-token';
      await writeDashboards([pro, { name: 'Mini', url: MINI, bmUrl: 'http://mini.test:4322', host: 'pro-mac' }]);
      await seed({ session: 'sess-pro', host: 'pro-mac' });
    });

    for (const status of ['working', 'question']) {
      it(`keeps the claim (409) when the first knows no live session and the second reports it ${status}`, async () => {
        dashAt.set(PRO, { stop: noLive, sessions: reporting('idle') });
        dashAt.set(MINI, { stop: noLive, sessions: reporting(status) });

        const res = await abort().expect(409);

        expect(res.body).toEqual({ error: `session sess-pro is ${status} on Mini — stop it there before releasing its claim` });
        expect(commentPatches()).toEqual([]);
        expect(claimIn(100)?.released).toBeUndefined();
      });
    }

    it('releases, stopped, when the first knows no live session and the second stops it — each asked with its own token', async () => {
      dashAt.set(PRO, { stop: noLive });

      const res = await abort().expect(201);

      expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
      expect(stopCalls().map((c) => c.url)).toEqual([`${PRO}/api/sessions/sess-pro/stop`, `${MINI}/api/sessions/sess-pro/stop`]);
      expect(dashAuth.get(`${PRO}/api/sessions/sess-pro/stop`)).toBe('Bearer pro-token');
      expect(dashAuth.get(`${MINI}/api/sessions/sess-pro/stop`)).toBe('Bearer mini-token');
      expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
    });

    it('releases, stopped, even when the first is down: the session runs in one place, and that place stopped it', async () => {
      dashAt.set(PRO, { stop: 'throw' });

      expect((await abort().expect(201)).body.stopped).toBe(true);
    });

    it('releases, not stopped, when neither has it live and both report it idle', async () => {
      dash.stop = noLive;
      dash.sessions = reporting('idle');

      expect((await abort().expect(201)).body).toEqual({ id: '#31', released: true, stopped: false });
    });

    it('keeps the claim (409) when one of them does not know the session', async () => {
      dash.stop = noLive;
      dashAt.set(PRO, { sessions: reporting('idle') });

      const res = await abort().expect(409);

      expect(res.body).toEqual({ error: 'the dashboard on Mini does not know session sess-pro, so nothing shows it is not running' });
      expect(claimIn(100)?.released).toBeUndefined();
    });

    it('keeps the claim (502) when neither stopped it and one cannot be reached', async () => {
      dashAt.set(PRO, { stop: noLive, sessions: reporting('idle') });
      dashAt.set(MINI, { stop: 'throw' });

      expect((await abort().expect(502)).body.error).toBe('the dashboard session stop failed: ECONNREFUSED');
      expect(claimIn(100)?.released).toBeUndefined();
    });
  });

  /* #877 — Home may be one of the dashboards on the claim's computer: an entry at another port of this machine is a remote here (`isThisMachine` compares
     origins), and a session it runs claims under the same BM_MACHINE_NAME as Home's own. Its 404 `no live session` must not speak for a session of Home's. */
  describe('a dashboard that shares Home’s own machine name', () => {
    const HOME = 'http://dash.test:4173';
    const WIN = 'http://win.test:4173';
    const noLive: Answer = { status: 404, body: { error: 'no live session' } };
    const reporting = (status: string): Answer => ({ status: 200, body: { sessions: [{ id: 'sess-h', status }] } });

    beforeEach(async () => {
      process.env.BM_AGENTS_TOKEN_WIN = 'win-token';
      await writeDashboards([pro, { name: 'Win', url: WIN, bmUrl: 'http://win.test:4322', host: HOST }]);
      await seed({ session: 'sess-h', host: HOST });
    });

    for (const status of ['working', 'question']) {
      it(`keeps the claim (409) when Home reports the session ${status}, though the other one reports it idle`, async () => {
        dashAt.set(WIN, { stop: noLive, sessions: reporting('idle') });
        dashAt.set(HOME, { stop: noLive, sessions: reporting(status) });

        const res = await abort().expect(409);

        expect(res.body.error).toMatch(new RegExp(`^session sess-h is ${status} on .+ — stop it there before releasing its claim$`));
        expect(commentPatches()).toEqual([]);
        expect(claimIn(100)?.released).toBeUndefined();
      });
    }

    it('releases, stopped, when Home stops it — Home asked with its own token, and Pro, on another machine, never asked', async () => {
      dashAt.set(WIN, { stop: noLive });

      const res = await abort().expect(201);

      expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
      expect(
        stopCalls()
          .map((c) => c.url)
          .sort()
      ).toEqual([`${HOME}/api/sessions/sess-h/stop`, `${WIN}/api/sessions/sess-h/stop`]);
      expect(dashAuth.get(`${HOME}/api/sessions/sess-h/stop`)).toBe('Bearer home-token');
      expect(dashAuth.get(`${WIN}/api/sessions/sess-h/stop`)).toBe('Bearer win-token');
    });

    it('releases, not stopped, when neither has it live and both report it idle', async () => {
      dash.stop = noLive;
      dash.sessions = reporting('idle');

      expect((await abort().expect(201)).body).toEqual({ id: '#31', released: true, stopped: false });
    });

    it('asks the other one alone when this server has no BM_MACHINE_NAME: nothing says the claim is of this machine', async () => {
      delete process.env.BM_MACHINE_NAME;

      await abort().expect(201);

      expect(stopCalls().map((c) => c.url)).toEqual([`${WIN}/api/sessions/sess-h/stop`]);
    });
  });

  // A session launched on a second entry of THIS machine runs on Home's dashboard, and its dispatch record says `home` — so Stop reaches it whether the
  // entry is still there, was deleted since, or the dashboards document cannot be read. Seeded through a real dispatch: the record the route wrote is
  // what Stop reads, so a record that named the entry would show up here as the 409 `… was dispatched to S, which is no longer configured`.
  describe('a session launched on a second entry of this machine', () => {
    const S = { name: 'S', url: 'http://dash.test:4173' };

    beforeEach(async () => {
      await writeDashboards([pro, S]);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('is stopped on Home after the entry was deleted', async () => {
      await seedDispatched({}, 'S');
      await writeDashboards([pro]);

      const res = await abort().expect(201);

      expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
      expect(stopCalls()).toEqual([{ method: 'POST', url: 'http://dash.test:4173/api/sessions/sess-1/stop' }]);
      expect(dashAuth.get('http://dash.test:4173/api/sessions/sess-1/stop')).toBe('Bearer home-token');
    });

    it('is stopped on Home while the dashboards document cannot be read', async () => {
      await seedDispatched({}, 'S');
      jest.spyOn(app.get(DashboardsRepository), 'read').mockResolvedValue({ source: 'unavailable', error: new DatabaseUnavailableError() });

      await abort().expect(201);

      expect(stopCalls()).toEqual([{ method: 'POST', url: 'http://dash.test:4173/api/sessions/sess-1/stop' }]);
    });
  });

  // While Mongo is down the machine list reads as home alone, but the sync-interval gate (`syncOffBlock`) cannot be answered at all, and it runs before the
  // dashboard is asked: an abort of a tracker item answers 503 and stops and releases nothing, rather than guessing that sync is on (#270).
  describe('with Mongo down', () => {
    it('answers 503 database unavailable and stops and releases nothing', async () => {
      await seed({ session: 'sess-home' });
      recordFor('sess-home', 'home');

      const res = await withMongoDown(app, () => abort());

      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'database unavailable' });
      expect(stopCalls()).toEqual([]);
      expect(claimIn(100)?.released).toBeUndefined();
    });
  });
});

describe('refusals before any dashboard call', () => {
  it('refuses (409) a claim a run holds, naming the run', async () => {
    await seedDispatched({
      session: 'sess-1',
      run: { runId: 'run-9', startedAt: '2026-09-24T10:00:00Z', mergeMode: 'merge', questionMode: 'decide', maxItems: null, base: 'main' }
    });

    const res = await abort().expect(409);
    expect(res.body.error).toMatch(/run-9/);
    expect(dashCalls).toEqual([]);
    expect(commentPatches()).toEqual([]);
  });

  it('refuses (409) an item whose claim is already released — stale by any reading, but nothing is held', async () => {
    await seed({ heartbeat: new Date(Date.now() - 60 * 60_000).toISOString(), released: { at: new Date().toISOString(), reason: 'stopped', by: 'A' } });
    const res = await abort().expect(409);
    expect(res.body.error).toMatch(/not claimed/);
    expect(dashCalls).toEqual([]);
    expect(commentPatches()).toEqual([]);
  });

  it('refuses (409) an item nobody ever claimed', async () => {
    gh.issue();
    await sync();
    const res = await abort().expect(409);
    expect(res.body.error).toMatch(/not claimed/);
  });

  it('refuses a files project like every other write route (400), with no outbound call', async () => {
    await abort({ project: filesPath, id: 'bug-1' }).expect(400);
    expect(dashCalls).toEqual([]);
  });

  it('400s a missing id', async () => {
    await abort({ project: trackerPath }).expect(400);
  });
});

/* #1142: the confirm names one session, and the claim can move between the board's last read and the click. `ifSession` is the session the person agreed to let
   go of, so a claim somebody else holds by now is left alone, and its session with it. */
describe('a request that names the session it is about', () => {
  const A = 'aaaaaaaa-1111-4222-8333-444444444444';
  const named = (ifSession: unknown) => abort({ project: trackerPath, id: '#31', ifSession });

  it('refuses when the claim has moved to another session, stopping and releasing nothing', async () => {
    await seedDispatched();

    const res = await named(A).expect(409);

    expect(res.body).toEqual({ error: '#31 is now held by session sess-1, not aaaaaaaa — look again before releasing it' });
    expect(dashCalls).toEqual([]);
    expect(commentPatches()).toEqual([]);
    expect(claimIn(100)?.released).toBeUndefined();
  });

  it('shortens both ids, and refuses a STALE claim of another session before its probe', async () => {
    await seed({ session: 'bbbbbbbb-1111-4222-8333-444444444444', heartbeat: new Date(Date.now() - CLAIM_STALE_MS - 1_000).toISOString() });

    const res = await named(A).expect(409);

    expect(res.body).toEqual({ error: '#31 is now held by session bbbbbbbb, not aaaaaaaa — look again before releasing it' });
    expect(dashCalls).toEqual([]);
    expect(claimIn(100)?.released).toBeUndefined();
  });

  it('goes on as without it when the named session still holds the claim', async () => {
    await seedDispatched();

    const res = await named('sess-1').expect(201);

    expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
  });

  it('says of a claim a run holds what it always said, whoever it names', async () => {
    await seed({
      session: 'B',
      run: { runId: 'run-1', startedAt: '2026-09-24T10:00:00Z', mergeMode: 'merge', questionMode: 'decide', maxItems: null, base: 'main' }
    });
    expect((await named(A).expect(409)).body.error).toMatch(/is held by orchestrator run run-1/);
  });

  it('says of a claim that is gone that nothing is claimed', async () => {
    await seed({ session: 'B', released: { at: new Date().toISOString(), reason: 'stopped', by: 'B' } });
    expect((await named(A).expect(409)).body.error).toBe('#31 is not claimed');
  });

  it.each([[7], [''], ['  '], [null]])('refuses ifSession %j as a 400, asking nobody', async (ifSession) => {
    await seedDispatched();

    const res = await named(ifSession).expect(400);

    expect(res.body).toEqual({ error: 'ifSession must be a non-empty string' });
    expect(dashCalls).toEqual([]);
    expect(claimIn(100)?.released).toBeUndefined();
  });
});

/* The authority an abort carries is decided server-side and must never be reachable from a request body: `release` rebuilds its request field by field,
   so a caller that sends the field is still a stranger to somebody else's live claim. */
/**
 * #227 — a stale claim. Before, this route answered it `not claimed` and the board had no way to let go of an item nobody was on. A stale claim is forfeit
 * by protocol, so the release proceeds on every unknown and refuses only when this machine can positively show the holder is still running.
 */
describe('a stale claim', () => {
  const STALE = (): string => new Date(Date.now() - CLAIM_STALE_MS - 60_000).toISOString();
  const busy = (status: string): Answer => ({ status: 200, body: { sessions: [{ id: 'A', status }] } });

  it('releases a stale hand claim taken on another machine as stale, without asking the dashboard', async () => {
    await seed({ host: 'another-machine', heartbeat: STALE() });

    const res = await abort().expect(201);

    expect(res.body).toEqual({ id: '#31', released: true, stopped: false });
    expect(dashCalls).toEqual([]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'stale', by: 'board' });
    expect(claimIn(100)?.counters).toEqual({ groomElapsed: 11, executeElapsed: 22, groomTokens: 33, executeTokens: 44 });
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('in-progress');
    expect(gh.issues.get(31)?.assignees).toEqual([]);
  });

  it('releases a same-host stale claim the dashboard reports idle', async () => {
    dash.sessions = busy('idle');
    await seed({ heartbeat: STALE() });

    await abort().expect(201);

    expect(dashCalls).toEqual([{ method: 'GET', url: 'http://dash.test:4173/api/sessions/A/row' }]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'stale', by: 'board' });
  });

  for (const status of ['working', 'question']) {
    it(`refuses (409) a same-host stale claim the dashboard reports ${status} — a late heartbeat, not a dead session`, async () => {
      dash.sessions = busy(status);
      await seed({ heartbeat: STALE() });

      const res = await abort().expect(409);

      expect(res.body.error).toBe(`session A is ${status} on this machine — its heartbeat is late, not stopped; stop it before taking its claim`);
      expect(commentPatches()).toEqual([]);
      expect(claimIn(100)?.released).toBeUndefined();
    });
  }

  it('releases when the dashboard cannot be reached — the probe is a guard, not a gate', async () => {
    dash.sessions = 'throw';
    await seed({ heartbeat: STALE() });

    await abort().expect(201);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'stale' });
  });

  it('releases when agents are off, asking nothing', async () => {
    process.env.BM_AGENTS = 'off';
    await seed({ heartbeat: STALE() });

    await abort().expect(201);
    expect(dashCalls).toEqual([]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'stale' });
  });

  it('keeps case A for a stale claim the board dispatched: stops the session, then releases it aborted', async () => {
    await seedDispatched({ heartbeat: STALE() });

    const res = await abort().expect(201);

    expect(res.body).toEqual({ id: '#31', released: true, stopped: true });
    expect(stopCalls()).toEqual([{ method: 'POST', url: 'http://dash.test:4173/api/sessions/sess-1/stop' }]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'board' });
  });

  it('refuses (409) a stale claim a run holds — a crashed run is the watchdog’s', async () => {
    await seed({
      heartbeat: STALE(),
      run: { runId: 'run-9', startedAt: '2026-09-24T10:00:00Z', mergeMode: 'merge', questionMode: 'decide', maxItems: null, base: 'main' }
    });

    const res = await abort().expect(409);
    expect(res.body.error).toMatch(/run-9/);
    expect(dashCalls).toEqual([]);
    expect(commentPatches()).toEqual([]);
  });
});

it('POST /api/items/release ignores an authority field in the body — a non-holder is still refused', async () => {
  await seed();

  await request(app.getHttpServer())
    .post('/api/items/release')
    .send({ project: trackerPath, id: '#31', commentId: 100, session: 'B', reason: 'aborted', authority: 'board' })
    .expect(409);
  expect(claimIn(100)?.released).toBeUndefined();
});

describe('the item payload carries the holder', () => {
  async function item31(): Promise<BacklogItem | undefined> {
    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as ItemsIndex;
    return index.items.find((i) => i.id === '#31');
  }

  it('names the holding session, its host and heartbeat, and nothing else for a hand claim', async () => {
    const heartbeat = new Date().toISOString();
    await seed({ heartbeat });
    expect((await item31())?.holder).toEqual({ session: 'A', host: HOST, heartbeat });
  });

  it('marks a holder the board dispatched', async () => {
    await seedDispatched({ session: 'sess-1' });
    expect((await item31())?.holder?.dispatched).toBe(true);
  });

  it('names the run of a run-owned claim', async () => {
    await seed({ run: { runId: 'run-9', startedAt: '2026-09-24T10:00:00Z', mergeMode: 'merge', questionMode: 'decide', maxItems: null, base: 'main' } });
    expect((await item31())?.holder?.run).toBe('run-9');
  });

  it('carries no holder key once the claim is released', async () => {
    await seed({ released: { at: new Date().toISOString(), reason: 'stopped', by: 'A' } });
    expect(await item31()).not.toHaveProperty('holder');
  });
});
