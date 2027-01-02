import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { DashboardsRepository } from '../../server/src/agents/dashboards/dashboards.repository';
import { ItemsAbortService } from '../../server/src/agents/items-abort.service';
import { AppModule } from '../../server/src/app.module';
import { ItemsService } from '../../server/src/items/items.service';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { parseClaim } from '../../server/src/tracker/claim';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import type { ClaimRecord, GroomGroup } from '../../shared/types';
import { listenLoopback } from '../helpers/app';
import { FakeGithub, FAKE_REPO } from '../helpers/github';
import { readyStore } from '../helpers/mongo';
import { item, makeProject, makeRegistry, type FixtureItem } from '../helpers/store';

/**
 * What becomes of a groom group once it runs: the read that follows it, and Stop, Dismiss and Answer and finish. Real app, an in-memory GitHub behind one
 * project, item files behind another, both dashboards on the global `fetch`. A session here is a row the dashboard answers and the claims seeded in its name.
 */

const TRACKER = JSON.stringify({ kind: 'github', repo: FAKE_REPO });
const HOME = 'http://dash.test:4173';
const PRO = 'http://pro.test:4173';
const PRO_BOARD = 'http://pro-board.test:4322';
const REMOTE_PATH = '/Users/p/bm';
const WITH_PRO = { dashboards: [{ name: 'Pro', url: PRO, bmUrl: PRO_BOARD, host: 'pro-mac', models: ['opus', 'sonnet'] }] };
const MINUTE = 60_000;

const RAW = '## Symptom\n\nx\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n';
const GROOMED = '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n';
const fileBug = (n: number, body = RAW): FixtureItem => ({ leaf: 'bugs/open', filename: `bug-${n}-b${n}.md`, content: item(`bug-${n}`, `b${n}`, body) });

let env: NodeJS.ProcessEnv;
let root: string;
let app: INestApplication;
let gh: FakeGithub;
let tracker: string;
let alpha: string;
let spawns: { url: string; body: Record<string, unknown> }[];
let spawnAnswer: () => Promise<Response>;
/** What the dashboard says about a session's row, by id. Absent is a session that is working. */
let rows: Map<string, () => Promise<Response>>;
let rowReads: string[];
let stops: string[];
let stopAnswer: () => Promise<Response>;
/** How far the clock is ahead of the real one. */
let skew: number;
const realFetch = global.fetch;
const realNow = Date.now.bind(Date);

const reply = (status: number, body: unknown): Promise<Response> =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response);
const refusedConnection = (): Promise<Response> => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

function stubDashboards(): void {
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${PRO_BOARD}/api/projects`) return reply(200, [{ name: 'gamma', path: REMOTE_PATH, source: 'github', repo: FAKE_REPO, interval: '1m' }]);
    if (url.endsWith('/api/spawn')) {
      spawns.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return spawnAnswer();
    }
    const row = /\/api\/sessions\/([^/]+)\/row$/.exec(url);
    if (row !== null) {
      rowReads.push(url);
      return (rows.get(row[1]) ?? (() => reply(200, { id: row[1], status: 'working', processLive: true })))();
    }
    if (url.endsWith('/stop')) {
      stops.push(url);
      return stopAnswer();
    }
    if (url.endsWith('/api/configs')) {
      const paths = url.startsWith(PRO) ? [REMOTE_PATH] : [tracker, alpha];
      return reply(200, { projects: paths.map((path, i) => ({ dirName: `-dir-${i}`, name: `p${i}`, path, lastActiveMs: 1 })) });
    }
    if (url.endsWith('/api/health')) return reply(200, { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' });
    return reply(404, { error: 'not found' });
  }) as jest.Mock;
}

const stamp = (ms = Date.now()): string => new Date(ms).toISOString();
const claimBy = (session: string, issue: number, over: Partial<ClaimRecord> = {}): number =>
  gh.claim(
    {
      v: 1,
      session,
      phase: 'groom',
      at: stamp(),
      heartbeat: stamp(),
      counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
      ...over
    },
    issue
  ).id;
/** The claim as GitHub holds it now. */
const claimed = (id: number): ClaimRecord => {
  const comment = gh.comments.get(id);
  const parsed = comment === undefined ? null : parseClaim(comment as never, () => undefined);
  if (parsed === null) throw new Error(`comment ${id} is no claim`);
  return parsed;
};
const releaseClaim = (id: number): void => {
  const comment = gh.comments.get(id);
  if (comment === undefined) throw new Error(`no comment ${id}`);
  const record = claimed(id);
  const issue = Number(/(\d+)$/.exec(comment.issue_url)?.[1]);
  gh.claim({ ...record, released: { at: stamp(), reason: 'stopped', by: record.session } }, issue, id);
};

async function sync(): Promise<void> {
  const poller = app.get(TrackerPollerService);
  // Twice: a board read arms the poller, and `tick()` joins a sweep already running, which may have listed the issues before the change this call is for.
  await poller.tick();
  await poller.tick();
  poller.disarm();
}
const groomIssue = async (...numbers: number[]): Promise<void> => {
  for (const number of numbers) gh.issue({ number, body: GROOMED, updated_at: stamp() });
  await sync();
};

const later = (ms: number): void => {
  skew += ms;
};
const gone = (session: string): void => void rows.set(session, () => reply(404, { error: 'no such session' }));
/** The session's process ends, and the clock passes the grace in which a missing one means "not yet". */
const endSession = (session: string): void => {
  rows.set(session, () => reply(200, { id: session, status: 'idle' }));
  later(3 * MINUTE);
};

const post = (path: string, body: object): request.Test => request(app.getHttpServer()).post(path).send(body);
const PICKS = { permissionMode: 'acceptEdits', remoteControl: true };
const start = (project: string, ids: string[], over: object = {}): request.Test => post('/api/agents/dispatch-groom', { project, ids, ...PICKS, ...over });
const single = (project: string, id: string): request.Test => {
  const itemPath = project === tracker ? `gh:${FAKE_REPO}${id}` : join(project, 'backlog/bugs/open', `${id}-b${id.split('-')[1]}.md`);
  return post('/api/agents/dispatch', { itemPath, action: 'groom', prompt: `Use the backlog-groom skill on ${id}.`, ...PICKS });
};
const verb = (name: 'stop' | 'dismiss' | 'finish', groupId: string): request.Test => post(`/api/agents/groom-${name}`, { groupId });

async function groups(): Promise<GroomGroup[]> {
  const res = await request(app.getHttpServer()).get('/api/agents/groom-groups').expect(200);
  return (res.body as { groups: GroomGroup[] }).groups;
}
async function only(): Promise<GroomGroup> {
  const all = await groups();
  expect(all).toHaveLength(1);
  return all[0];
}
const states = (group: GroomGroup): Record<string, string> => Object.fromEntries(group.items.map((i) => [i.id, i.state]));

/** Every file under `dir`, with its text and the time it was last written. */
const snapshot = (dir: string): string[] =>
  (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => `${path} ${statSync(path).mtimeMs} ${readFileSync(path, 'utf8')}`)
    .sort();
const bugFile = (n: number): string => join(alpha, 'backlog/bugs/open', `bug-${n}-b${n}.md`);
const stampFile = (n: number, at = stamp()): void => writeFileSync(bugFile(n), item(`bug-${n}`, `b${n}`, RAW, `started: ${at}\nphase: groom\n`));

beforeEach(async () => {
  env = { ...process.env };
  root = mkdtempSync(join(tmpdir(), 'bm-groups-'));
  Object.assign(process.env, {
    BM_ORCH_HOME: join(root, 'orchestrator'),
    BM_ORCH_CONTROL_HOME: join(root, 'orchestrator-control'),
    BM_WATCHDOG: 'off',
    BM_AGENTS: 'on',
    BM_AGENTS_URL: HOME,
    BM_AGENTS_TOKEN: 's3cret',
    BM_AGENTS_TOKEN_PRO: 'pr0',
    [GITHUB_TOKEN_ENV]: 'ghp_groomGroups'
  });
  skew = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
  gh = new FakeGithub();
  for (const number of [41, 40, 39, 38]) gh.issue({ number, title: `bug ${number}`, body: RAW });
  tracker = makeProject('gamma', [], TRACKER);
  alpha = makeProject('alpha', [
    fileBug(1),
    fileBug(2),
    fileBug(3),
    { leaf: 'ideas/open', filename: 'idea-1-i.md', content: item('idea-1', 'i', 'an idea\n') },
    { leaf: 'tasks/open', filename: 'task-5-t.md', content: item('task-5', 't', '## Goal\n\nx\n') }
  ]);
  spawns = [];
  rows = new Map();
  rowReads = [];
  stops = [];
  spawnAnswer = () => reply(200, { sessionId: `sess-${spawns.length}` });
  stopAnswer = () => reply(200, { ok: true, stopState: 'stopping' });
  stubDashboards();

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(
      makeRegistry([
        { name: 'gamma', path: tracker },
        { name: 'alpha', path: alpha }
      ])
    )
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'dashboards', WITH_PRO);
  await readyStore(app, 'tracker-sync');
  app.get(GithubSource).settleMs = 0;
  await sync();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await app.close();
  process.env = env;
  global.fetch = realFetch;
  for (const dir of [root, tracker, alpha]) rmSync(dir, { recursive: true, force: true });
});

describe('following a group whose session is known', () => {
  it('reads each item’s state from the item', async () => {
    await start(tracker, ['#41', '#40', '#39', '#38']).expect(201);
    claimBy('sess-1', 40);
    await groomIssue(41);
    const group = await only();
    expect(group).toEqual({
      id: expect.any(String),
      project: tracker,
      kind: 'group',
      phase: 'running',
      note: null,
      sessionId: 'sess-1',
      machine: 'home',
      startedAt: expect.any(Number),
      items: [
        { id: '#41', title: 'bug 41', state: 'done' },
        { id: '#40', title: 'bug 40', state: 'in-progress' },
        { id: '#39', title: 'bug 39', state: 'queued' },
        { id: '#38', title: 'bug 38', state: 'queued' }
      ],
      stamped: []
    });
  });

  it('answers no group as an empty list, and asks no dashboard for it', async () => {
    expect(await groups()).toEqual([]);
    expect(rowReads).toEqual([]);
  });

  it('lists the newest group first', async () => {
    await start(tracker, ['#41']).expect(201);
    await start(tracker, ['#40']).expect(201);
    expect((await groups()).map((g) => g.sessionId)).toEqual(['sess-2', 'sess-1']);
  });

  it('counts a promoted idea, a rejected task and an item that is gone as done', async () => {
    await start(alpha, ['idea-1', 'task-5', 'bug-1', 'bug-2']).expect(201);
    renameSync(join(alpha, 'backlog/ideas/open/idea-1-i.md'), join(alpha, 'backlog/ideas/done/idea-1-i.md'));
    renameSync(join(alpha, 'backlog/tasks/open/task-5-t.md'), join(alpha, 'backlog/out-of-scope/task-5-t.md'));
    rmSync(bugFile(1));
    expect(states(await only())).toEqual({ 'idea-1': 'done', 'task-5': 'done', 'bug-1': 'done', 'bug-2': 'queued' });
  });

  it('reads a files item that carries `started:` as in progress', async () => {
    await start(alpha, ['bug-1', 'bug-2']).expect(201);
    stampFile(1);
    expect(states(await only())).toEqual({ 'bug-1': 'in-progress', 'bug-2': 'queued' });
  });

  it('keeps the last states of a project whose items cannot be read', async () => {
    await start(alpha, ['bug-1', 'bug-2']).expect(201);
    stampFile(1);
    await groups();
    writeFileSync(join(alpha, 'backlog/source.json'), '{ not json');
    expect(states(await only())).toEqual({ 'bug-1': 'in-progress', 'bug-2': 'queued' });
    jest.spyOn(app.get(ItemsService), 'index').mockRejectedValue(new Error('EACCES'));
    expect(states(await only())).toEqual({ 'bug-1': 'in-progress', 'bug-2': 'queued' });
  });

  it('keeps the last state of an item whose own file does not parse', async () => {
    await start(alpha, ['bug-1', 'bug-2']).expect(201);
    writeFileSync(bugFile(1), 'half a wri');
    expect(states(await only())).toEqual({ 'bug-1': 'queued', 'bug-2': 'queued' });
  });

  it('reads an item another session holds as in progress, and one whose claim went stale as still queued', async () => {
    claimBy('dead', 39, { at: stamp(Date.now() - 60 * MINUTE), heartbeat: stamp(Date.now() - 60 * MINUTE) });
    await sync();
    await start(tracker, ['#41', '#40', '#39']).expect(201);
    claimBy('tick', 40);
    await sync();
    expect(states(await only())).toEqual({ '#41': 'queued', '#40': 'in-progress', '#39': 'queued' });
  });

  it('keeps its own session’s item in progress however old the heartbeat is', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    claimBy('sess-1', 41);
    await sync();
    later(20 * MINUTE);
    expect(states(await only())).toEqual({ '#41': 'in-progress', '#40': 'queued' });
  });

  it.each(['ready', 'stopping'])('runs on past the grace while the dashboard holds the process itself (stopState %s, no processLive)', async (stopState) => {
    await start(tracker, ['#41', '#40']).expect(201);
    rows.set('sess-1', () => reply(200, { id: 'sess-1', status: 'working', stopState }));
    later(3 * MINUTE);
    const group = await only();
    expect(group.phase).toBe('running');
    expect(states(group)).toEqual({ '#41': 'queued', '#40': 'queued' });
    await verb('finish', group.id).expect(409);
    expect(spawns).toHaveLength(1);
  });

  it('ends when the session has no process after the grace, and what it left can be launched at once', async () => {
    await start(tracker, ['#41', '#40', '#39']).expect(201);
    await groomIssue(41);
    endSession('sess-1');
    const group = await only();
    expect({ phase: group.phase, note: group.note }).toEqual({ phase: 'ended', note: null });
    expect(states(group)).toEqual({ '#41': 'done', '#40': 'left', '#39': 'left' });
    await single(tracker, '#40').expect(201);
  });

  it.each([
    ['one item', (): request.Test => single(tracker, '#40')],
    ['a group', (): request.Test => start(tracker, ['#40', '#39'])]
  ])('a launch of %s finds out by itself that the session is over', async (_name, launch) => {
    await start(tracker, ['#41', '#40', '#39']).expect(201);
    endSession('sess-1');
    await launch().expect(201);
  });

  it('a files project takes its next group as soon as the last session is over', async () => {
    await start(alpha, ['bug-1']).expect(201);
    endSession('sess-1');
    await start(alpha, ['bug-2']).expect(201);
  });

  it('the launch sheet of a left item reads no refusal', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    endSession('sess-1');
    expect((await post('/api/agents/plan', { itemPath: `gh:${FAKE_REPO}#40` }).expect(201)).body.blocked).toBeUndefined();
  });

  it('is still running inside the grace, whatever the dashboard says', async () => {
    await start(tracker, ['#41']).expect(201);
    gone('sess-1');
    later(MINUTE);
    expect((await only()).phase).toBe('running');
    later(2 * MINUTE);
    expect((await only()).phase).toBe('ended');
  });

  it.each([
    ['answers 500', (): Promise<Response> => reply(500, { error: 'boom' })],
    ['does not answer', refusedConnection]
  ])('stays running while the dashboard %s, and the items still move', async (_name, answer) => {
    await start(tracker, ['#41', '#40']).expect(201);
    rows.set('sess-1', answer);
    later(3 * MINUTE);
    await groomIssue(41);
    const group = await only();
    expect(group.phase).toBe('running');
    expect(states(group)).toEqual({ '#41': 'done', '#40': 'queued' });
    expect((await single(tracker, '#40')).body).toEqual({ error: '#40 is queued in a groom of 2 items' });
  });

  it('asks the dashboard of the machine the session runs on, once', async () => {
    await start(tracker, ['#41', '#40'], { machine: 'Pro' }).expect(201);
    later(3 * MINUTE);
    expect((await only()).machine).toBe('Pro');
    expect(rowReads).toEqual([`${PRO}/api/sessions/sess-1/row`]);
  });

  it('is gone once the session is over and nothing is left, and stays while something is', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    await groomIssue(41);
    endSession('sess-1');
    expect(states(await only())).toEqual({ '#41': 'done', '#40': 'left' });
    await groomIssue(40);
    expect(await groups()).toEqual([]);
  });

  it('names the stamps an ended group left on a files project, and none that a later session wrote', async () => {
    await start(alpha, ['bug-1', 'bug-2', 'bug-3']).expect(201);
    stampFile(1);
    expect((await only()).stamped).toEqual([]);
    endSession('sess-1');
    expect(await only()).toMatchObject({ phase: 'ended', stamped: ['bug-1'] });
    later(MINUTE);
    stampFile(2);
    expect((await only()).stamped).toEqual(['bug-1']);
  });

  it('stays for the stamp of an item that is done, until the stamp is cleared', async () => {
    await start(alpha, ['bug-1']).expect(201);
    writeFileSync(bugFile(1), item('bug-1', 'b1', GROOMED, `started: ${stamp()}\nphase: groom\n`));
    await verb('stop', (await only()).id).expect(200);
    const group = await only();
    expect(group).toMatchObject({ phase: 'ended', stamped: ['bug-1'] });
    expect(states(group)).toEqual({ 'bug-1': 'done' });
    writeFileSync(bugFile(1), item('bug-1', 'b1', GROOMED));
    expect(await groups()).toEqual([]);
  });

  it('does not name the stamp of a session that executes an item the group had finished', async () => {
    await start(alpha, ['bug-1', 'bug-2']).expect(201);
    writeFileSync(bugFile(1), item('bug-1', 'b1', GROOMED, `started: ${stamp()}\nphase: execute\n`));
    endSession('sess-1');
    expect(await only()).toMatchObject({ phase: 'ended', stamped: [] });
  });
});

describe('a group whose machine is taken out of Settings', () => {
  const configure = (value: object): Promise<void> => readyStore(app, 'dashboards', value);

  beforeEach(async () => {
    await start(tracker, ['#41', '#40'], { machine: 'Pro' }).expect(201);
    later(3 * MINUTE);
  });

  it('says so, cannot be stopped, and lets its items go when it is dismissed', async () => {
    expect((await only()).phase).toBe('running');
    await configure({ dashboards: [] });
    const group = await only();
    expect(group).toMatchObject({ phase: 'unsure', note: 'machine-gone', machine: 'Pro', sessionId: 'sess-1' });
    expect(states(group)).toEqual({ '#41': 'queued', '#40': 'queued' });
    expect((await single(tracker, '#40')).body).toEqual({ error: '#40 is queued in a groom of 2 items' });
    const stop = await verb('stop', group.id);
    expect([stop.status, stop.body]).toEqual([409, { error: 'this groom runs on Pro, which is no longer configured' }]);
    await verb('dismiss', group.id).expect(200);
    await single(tracker, '#40').expect(201);
  });

  it('ends 15 minutes after that was first seen, however long nothing had moved before', async () => {
    later(60 * MINUTE);
    await configure({ dashboards: [] });
    expect((await only()).phase).toBe('unsure');
    later(14 * MINUTE);
    expect((await only()).phase).toBe('unsure');
    later(MINUTE);
    const group = await only();
    expect(group).toMatchObject({ phase: 'ended', note: null });
    expect(states(group)).toEqual({ '#41': 'left', '#40': 'left' });
  });

  it('is not kept by the claim of its own session once that heartbeat is stale', async () => {
    claimBy('sess-1', 41, { host: 'pro-mac' });
    await sync();
    await configure({ dashboards: [] });
    const group = await only();
    expect(group.phase).toBe('unsure');
    expect(states(group)).toEqual({ '#41': 'in-progress', '#40': 'queued' });
    later(16 * MINUTE);
    expect(states(await only())).toEqual({ '#41': 'queued', '#40': 'queued' });
    later(15 * MINUTE);
    expect((await only()).phase).toBe('ended');
  });

  it('runs on when the machine is configured again', async () => {
    await configure({ dashboards: [] });
    expect((await only()).phase).toBe('unsure');
    await configure(WITH_PRO);
    expect(await only()).toMatchObject({ phase: 'running', note: null });
    endSession('sess-1');
    expect((await only()).phase).toBe('ended');
  });

  it('is running again as soon as the machine is configured, whether its dashboard answers or not', async () => {
    await configure({ dashboards: [] });
    expect((await only()).phase).toBe('unsure');
    rows.set('sess-1', refusedConnection);
    await configure(WITH_PRO);
    expect(await only()).toMatchObject({ phase: 'running', note: null });
  });

  it('changes nothing while the settings cannot be read', async () => {
    const down = jest.spyOn(app.get(DashboardsRepository), 'read').mockResolvedValue({ source: 'unavailable', error: new Error('down') } as never);
    expect(await only()).toMatchObject({ phase: 'running', note: null });
    down.mockRestore();
    await configure({ dashboards: [] });
    expect((await only()).phase).toBe('unsure');
    jest.spyOn(app.get(DashboardsRepository), 'read').mockResolvedValue({ source: 'unavailable', error: new Error('down') } as never);
    expect(await only()).toMatchObject({ phase: 'unsure', note: 'machine-gone' });
  });
});

describe('an item belongs to its newest group', () => {
  it('leaves the older group with the rest, and drops that group when nothing of it remains', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    endSession('sess-1');
    await groups();
    await start(tracker, ['#41']).expect(201);
    expect((await groups()).map((g) => [g.sessionId, states(g)])).toEqual([
      ['sess-2', { '#41': 'queued' }],
      ['sess-1', { '#40': 'left' }]
    ]);
    await start(tracker, ['#40']).expect(201);
    expect((await groups()).map((g) => g.sessionId)).toEqual(['sess-3', 'sess-2']);
  });
});

describe('a spawn nobody can vouch for', () => {
  beforeEach(async () => {
    spawnAnswer = () => reply(200, { ok: true });
    await start(tracker, ['#41', '#40']).expect(502);
    spawnAnswer = () => reply(200, { sessionId: `sess-${spawns.length}` });
  });

  it('may have started, and a claim changes the claimed item alone', async () => {
    expect(await only()).toMatchObject({ phase: 'unsure', note: 'may-have-started', sessionId: null });
    claimBy('somebody', 41);
    await sync();
    const group = await only();
    expect(group).toMatchObject({ phase: 'unsure', note: 'may-have-started', sessionId: null });
    expect(states(group)).toEqual({ '#41': 'in-progress', '#40': 'queued' });
    expect(rowReads).toEqual([]);
  });

  it('ends after 15 minutes without a sign', async () => {
    later(14 * MINUTE);
    expect((await only()).phase).toBe('unsure');
    later(MINUTE);
    const group = await only();
    expect(group).toMatchObject({ phase: 'ended', note: 'no-sign' });
    expect(states(group)).toEqual({ '#41': 'left', '#40': 'left' });
  });

  it('counts its 15 minutes from the last thing that moved', async () => {
    later(14 * MINUTE);
    const id = claimBy('somebody', 41);
    await sync();
    await groups();
    later(MINUTE);
    releaseClaim(id);
    await sync();
    expect((await only()).phase).toBe('unsure');
    later(14 * MINUTE);
    expect((await only()).phase).toBe('unsure');
    later(MINUTE);
    expect(await only()).toMatchObject({ phase: 'ended', note: null });
  });

  it('does not end while an item is claimed', async () => {
    const id = claimBy('somebody', 41);
    await sync();
    later(40 * MINUTE);
    gh.claim({ ...claimed(id), heartbeat: stamp() }, 41, id);
    await sync();
    expect((await only()).phase).toBe('unsure');
    // The first look at a claim that came after the 15 minutes still finds it, so the rest of the group is not launched under a session that is there.
    expect((await single(tracker, '#40')).body).toEqual({ error: '#40 is queued in a groom of 2 items' });
  });

  it('has no session to stop, and lets its items go when it is dismissed', async () => {
    const { id } = await only();
    const res = await verb('stop', id);
    expect({ status: res.status, stops }).toEqual({ status: 409, stops: [] });
    await verb('dismiss', id).expect(200);
    expect(await groups()).toEqual([]);
    await single(tracker, '#40').expect(201);
  });
});

describe('Stop', () => {
  it('stops the session on its own machine, releases the claim it holds and leaves the rest', async () => {
    await start(tracker, ['#41', '#40', '#39'], { machine: 'Pro' }).expect(201);
    await groomIssue(41);
    const id = claimBy('sess-1', 40, { host: 'pro-mac' });
    await sync();
    const res = await verb('stop', (await only()).id);
    expect({ status: res.status, body: res.body }).toEqual({ status: 200, body: { stopped: true, released: '#40' } });
    expect(stops).toEqual([`${PRO}/api/sessions/sess-1/stop`]);
    // A live claim of somebody else's session is released by the board only under `authority: 'board'`.
    expect(claimed(id).released).toMatchObject({ reason: 'aborted', by: 'board' });
    const group = await only();
    expect(group.phase).toBe('ended');
    expect(states(group)).toEqual({ '#41': 'done', '#40': 'left', '#39': 'left' });
  });

  it('between two items stops the session and releases nothing', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    const res = await verb('stop', (await only()).id);
    expect({ status: res.status, body: res.body, stops }).toEqual({
      status: 200,
      body: { stopped: true, released: null },
      stops: [`${HOME}/api/sessions/sess-1/stop`]
    });
    expect((await only()).phase).toBe('ended');
    await single(tracker, '#40').expect(201);
  });

  it('releases an item the session took while it was being stopped', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    await groomIssue(41);
    const { id } = await only();
    let taken = 0;
    stopAnswer = () => {
      if (taken === 0) taken = claimBy('sess-1', 40);
      return reply(200, { ok: true });
    };
    const res = await verb('stop', id);
    expect({ status: res.status, body: res.body }).toEqual({ status: 200, body: { stopped: true, released: '#40' } });
    expect(claimed(taken).released).toMatchObject({ reason: 'aborted', by: 'board' });
  });

  it('releases the claim of an item that is groomed already', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    const id = claimBy('sess-1', 41);
    await groomIssue(41);
    const res = await verb('stop', (await only()).id);
    expect(res.body).toEqual({ stopped: true, released: '#41' });
    expect(claimed(id).released).toBeDefined();
  });

  it('refuses while sync is off, before the session is touched', async () => {
    await start(tracker, ['#41']).expect(201);
    const { id } = await only();
    await readyStore(app, 'tracker-sync', { [FAKE_REPO]: 'off' });
    const res = await verb('stop', id);
    expect({ status: res.status, stops }).toEqual({ status: 409, stops: [] });
    expect(res.body.error).toMatch(/sync is off/);
    expect((await only()).phase).toBe('running');
  });

  it.each([
    ['with a claim held', true],
    ['between two items', false]
  ])('passes on a stop the dashboard refuses, %s, and changes nothing', async (_name, held) => {
    await start(tracker, ['#41', '#40']).expect(201);
    const id = held ? claimBy('sess-1', 41) : null;
    await sync();
    const group = await only();
    stopAnswer = () => reply(500, { error: 'no signal' });
    const res = await verb('stop', group.id);
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/no signal/);
    if (id !== null) expect(claimed(id).released).toBeUndefined();
    expect((await only()).phase).toBe('running');
  });

  it('of a session already gone still releases what it left', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    const id = claimBy('sess-1', 41);
    await sync();
    const group = await only();
    stopAnswer = () => reply(404, { error: 'no live session' });
    const res = await verb('stop', group.id);
    expect({ status: res.status, body: res.body }).toEqual({ status: 200, body: { stopped: false, released: '#41' } });
    expect(claimed(id).released).toBeDefined();
  });

  it('never releases another session’s claim', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    const first = claimBy('tick', 41);
    await sync();
    const { id } = await only();
    const second = claimBy('person', 40);
    const res = await verb('stop', id);
    expect({ status: res.status, body: res.body }).toEqual({ status: 200, body: { stopped: true, released: null } });
    expect([claimed(first).released, claimed(second).released]).toEqual([undefined, undefined]);
  });

  // #1142: the claim can change hands between the read that found this session's item and the abort's own, and the abort used to stop whoever it found.
  it('leaves an item another session took over in between, and that session too', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    const own = claimBy('sess-1', 41);
    await sync();
    const { id } = await only();
    const aborts = app.get(ItemsAbortService);
    const abort = aborts.abort.bind(aborts);
    let theirs = 0;
    jest.spyOn(aborts, 'abort').mockImplementationOnce(async (...args) => {
      releaseClaim(own);
      theirs = claimBy('person', 41, { host: 'pro-mac' });
      await sync();
      return abort(...args);
    });
    const res = await verb('stop', id);
    expect({ status: res.status, body: res.body }).toEqual({ status: 200, body: { stopped: true, released: null } });
    expect(stops).toEqual([`${HOME}/api/sessions/sess-1/stop`]);
    expect(claimed(theirs).released).toBeUndefined();
  });

  it('writes no file of a files project', async () => {
    await start(alpha, ['bug-1', 'bug-2']).expect(201);
    stampFile(1);
    const { id } = await only();
    const before = snapshot(alpha);
    const res = await verb('stop', id);
    expect({ status: res.status, body: res.body }).toEqual({ status: 200, body: { stopped: true, released: null } });
    expect(snapshot(alpha)).toEqual(before);
    expect(await only()).toMatchObject({ phase: 'ended', stamped: ['bug-1'] });
  });

  it('of a group that has ended is a 409', async () => {
    await start(tracker, ['#41']).expect(201);
    endSession('sess-1');
    const res = await verb('stop', (await only()).id);
    expect({ status: res.status, stops }).toEqual({ status: 409, stops: [] });
  });
});

describe('Dismiss', () => {
  it('drops an ended group and refuses a running one', async () => {
    await start(tracker, ['#41', '#40']).expect(201);
    const { id } = await only();
    expect((await verb('dismiss', id)).status).toBe(409);
    endSession('sess-1');
    await groups();
    await verb('dismiss', id).expect(200);
    expect(await groups()).toEqual([]);
    await single(tracker, '#41').expect(201);
  });
});

it.each(['stop', 'dismiss', 'finish'] as const)('%s of a group nobody knows is a 404, and of a body without one a 400', async (name) => {
  expect((await verb(name, 'nope')).status).toBe(404);
  expect((await post(`/api/agents/groom-${name}`, {})).status).toBe(400);
  expect({ stops, spawns }).toEqual({ stops: [], spawns: [] });
});

describe('Answer and finish', () => {
  /** A group on another machine with no pick at its default, its session over: #41 is done, #40 and #39 are left. */
  async function leftOnPro(): Promise<string> {
    await start(tracker, ['#41', '#40', '#39'], { machine: 'Pro', model: 'sonnet', effort: 'high', remoteControl: false }).expect(201);
    await groomIssue(41);
    endSession('sess-1');
    return (await only()).id;
  }

  it('starts one session with the left items and the group’s own picks', async () => {
    const res = await verb('finish', await leftOnPro());
    expect({ status: res.status, body: res.body }).toEqual({ status: 200, body: { sessionId: 'sess-2', dropped: [] } });
    expect(spawns).toHaveLength(2);
    const { url, body } = spawns[1];
    expect(url).toBe(`${PRO}/api/spawn`);
    expect(body).toMatchObject({ model: 'sonnet', effort: 'high', permissionMode: 'acceptEdits', remoteControl: true });
    expect(body).not.toHaveProperty('oneShot');
    expect(String(body.prompt)).toContain('[backlog-group-finish]');
    expect(String(body.prompt)).toContain('#40 #39');
    expect(String(body.prompt)).not.toContain('#41');
    // The older group has nothing left to say.
    expect(await only()).toMatchObject({ kind: 'finish', sessionId: 'sess-2', machine: 'Pro', phase: 'running' });
  });

  it('drops an item somebody else took meanwhile, with the reason, and starts the other', async () => {
    const id = await leftOnPro();
    claimBy('tick', 40);
    await sync();
    const res = await verb('finish', id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sessionId: 'sess-2', dropped: [{ id: '#40', reason: '#40 is in progress — session tick holds its claim' }] });
    expect(String(spawns[1].body.prompt)).toContain('#39');
    expect(String(spawns[1].body.prompt)).not.toContain('#40');
    expect((await groups()).map((g) => [g.kind, states(g)])).toEqual([
      ['finish', { '#39': 'queued' }],
      ['group', { '#41': 'done', '#40': 'left' }]
    ]);
  });

  it('starts nothing when none of them remains', async () => {
    const id = await leftOnPro();
    claimBy('tick', 40);
    claimBy('tick-2', 39);
    await sync();
    const res = await verb('finish', id);
    expect({ status: res.status, sessionId: res.body.sessionId }).toEqual({ status: 200, sessionId: null });
    expect((res.body.dropped as { id: string }[]).map((d) => d.id)).toEqual(['#40', '#39']);
    expect(spawns).toHaveLength(1);
  });

  it('starts nothing when the last left items were groomed since the line was drawn', async () => {
    const id = await leftOnPro();
    await groomIssue(40, 39);
    const res = await verb('finish', id);
    expect({ status: res.status, sessionId: res.body.sessionId, spawned: spawns.length }).toEqual({ status: 200, sessionId: null, spawned: 1 });
  });

  it('starts one session for two presses', async () => {
    const id = await leftOnPro();
    const answers = await Promise.all([verb('finish', id), verb('finish', id)]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(answers.map((a) => a.body.sessionId as string | null).filter((s) => s !== null)).toEqual(['sess-2']);
    expect(spawns).toHaveLength(2);
  });

  it('refuses while the group has not ended, and while sync is off', async () => {
    await start(tracker, ['#41']).expect(201);
    const { id } = await only();
    expect((await verb('finish', id)).status).toBe(409);
    endSession('sess-1');
    await groups();
    await readyStore(app, 'tracker-sync', { [FAKE_REPO]: 'off' });
    const res = await verb('finish', id);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/sync is off/);
    expect(spawns).toHaveLength(1);
  });

  it('refuses on a files project while another group is live there', async () => {
    await start(alpha, ['bug-1', 'bug-2']).expect(201);
    endSession('sess-1');
    const { id } = await only();
    await start(alpha, ['bug-3']).expect(201);
    const res = await verb('finish', id);
    expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: { error: 'a groom of 1 item is still running in this project' } });
    expect(spawns).toHaveLength(2);
  });

  it('keeps the items of a finish nobody can vouch for', async () => {
    const id = await leftOnPro();
    spawnAnswer = () => reply(200, { ok: true });
    expect((await verb('finish', id)).status).toBe(502);
    expect(await only()).toMatchObject({ kind: 'finish', phase: 'unsure', note: 'may-have-started' });
  });
});

describe('a queue published on a claim', () => {
  /** A group started here whose session got as far as #41, published that #40 is next, and is over. Its claim is still live. */
  async function endedWithQueue(): Promise<string> {
    await start(tracker, ['#41', '#40']).expect(201);
    claimBy('sess-1', 41, { next: [40] });
    await sync();
    endSession('sess-1');
    const group = await only();
    expect([group.phase, states(group)['#40']]).toEqual(['ended', 'left']);
    return group.id;
  }

  it('does not hold back what this server’s own ended group left', async () => {
    await endedWithQueue();
    await single(tracker, '#40').expect(201);
  });

  it('does not after the group is dismissed either', async () => {
    await verb('dismiss', await endedWithQueue()).expect(200);
    await single(tracker, '#40').expect(201);
  });

  it('lets Answer and finish start it', async () => {
    const res = await verb('finish', await endedWithQueue());
    expect(res.status).toBe(200);
    expect(res.body.sessionId).toBe('sess-2');
    expect(String(spawns[1].body.prompt)).toContain('#40');
  });

  it('holds an item back for 15 minutes after the last heartbeat of a session started elsewhere', async () => {
    claimBy('far', 41, { host: 'pro-mac', next: [40] });
    await sync();
    later(14 * MINUTE);
    expect((await single(tracker, '#40')).body).toEqual({ error: '#40 is queued in a groom on Pro' });
    later(MINUTE);
    await single(tracker, '#40').expect(201);
  });
});
