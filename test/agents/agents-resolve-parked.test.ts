import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import rawFixture from '../fixtures/orchestrator-run.json';
import { AgentsService } from '../../server/src/agents/agents.service';
import { JIRA_LIVE_GRACE_MS } from '../../server/src/agents/jira-live.service';
import { ResolveParkedService } from '../../server/src/agents/resolve-parked.service';
import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { TrackerSyncRepository } from '../../server/src/tracker/tracker-sync.repository';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { clampMode, DEFAULT_MODEL, projectDispatchGate } from '../../shared/agent';
import type { OrchestratorRun, ResolveParkedItem, ResolveParkedRun, RunQueueItem } from '../../shared/types';
import { listenLoopback } from '../helpers/app';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { makeProject, makeRegistry, runStateDir, writeRunFile } from '../helpers/store';

/**
 * `POST /api/agents/dispatch-resolve-parked` and `GET /api/agents/resolve-parked`: the ladder, the one-session-a-project reservation, the leftover lock, and
 * what the board is told about every parked item. The whole `AppModule` on a socket, so the origin guard and the Host allowlist are the real ones. The dashboard
 * is faked on `global.fetch`; the tracker's cache is answered per case through the poller's three reads, whose own rules `tracker-review-lift.test.ts` pins.
 * Run files, progress files and locks are real files in temp homes, written by hand in the shape `resolve.mjs` writes: `resolve-parked-twin.test.ts` is what
 * holds this server's copies of the tool's rules to the tool.
 *
 * Time moves only through a `Date.now` stub, never fake timers: a fake clock would also fire the spawn's own timeout.
 */

const REPO = 'acme/web';
const API = 'acme/api';
const RUN = 'run-20261223-134153';
const LATER = 'run-20261224-090000';
const GRACE = JIRA_LIVE_GRACE_MS;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RUNNING = 'parked items of this project are already being resolved';

interface Dash {
  spawnStatus?: number;
  hang?: boolean;
  healthDown?: boolean;
  paths?: string[];
  rows: Record<string, { processLive?: boolean; stopState?: string } | 'down'>;
}

let env: NodeJS.ProcessEnv;
let app: INestApplication;
let root: string;
let orch: string;
let home: string;
let web: string;
let api: string;
let registryFile: string;
let registryText: string;
let dash: Dash;
let spawns: Record<string, unknown>[];
let urls: string[];
let hung: (() => void)[];
const realFetch = global.fetch;

function stubDashboard(): void {
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    const reply = (body: unknown, status = 200): Promise<Response> =>
      Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response);
    if (url.endsWith('/api/spawn')) {
      spawns.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (dash.hang === true) return new Promise<Response>((resolve) => hung.push(() => resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as Response)));
      return dash.spawnStatus === undefined ? reply({ sessionId: `sess-${spawns.length}` }) : reply({ error: 'boom' }, dash.spawnStatus);
    }
    const row = /\/api\/sessions\/([^/]+)\/row$/.exec(url);
    if (row !== null) {
      const answer = dash.rows[decodeURIComponent(row[1])];
      if (answer === 'down') return Promise.reject(new TypeError('fetch failed'));
      return answer === undefined ? reply({ error: 'no such session' }, 404) : reply({ status: 'working', ...answer });
    }
    if (url.endsWith('/api/health') && dash.healthDown === true) return Promise.reject(new TypeError('fetch failed'));
    if (url.endsWith('/api/configs')) {
      return reply({ projects: (dash.paths ?? [web, api]).map((path, i) => ({ dirName: `-dir-${i}`, name: `p${i}`, path, lastActiveMs: 1 })) });
    }
    return reply({ ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits' });
  }) as jest.Mock;
}

// --- fixtures -----------------------------------------------------------------------------------------------------------------------------------------------

const FIXTURE = rawFixture as unknown as OrchestratorRun;

const row = (id: string, over: Partial<RunQueueItem> = {}): RunQueueItem => ({
  ...FIXTURE.queue[0],
  id,
  title: `Item ${id}`,
  stage: 'parked',
  branch: `backlog/${id}`,
  worktree: null,
  fixLoops: 1,
  verification: [{ cmd: 'pnpm test', ok: true, tail: '' }],
  note: null,
  ...over
});

function runOf(project: string, runId: string, queue: RunQueueItem[], over: Partial<OrchestratorRun> = {}): OrchestratorRun {
  const [, y, mo, d, h, mi, s] = /^run-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/.exec(runId) as RegExpExecArray;
  return {
    ...FIXTURE,
    runId,
    project,
    status: 'done',
    startedAt: `${y}-${mo}-${d}T${h}:${mi}:${s}Z`,
    updatedAt: `${y}-${mo}-${d}T${h}:${mi}:${s}Z`,
    queue,
    attention: queue.filter((item) => item.stage === 'parked').map(({ id }) => ({ id, kind: 'parked', detail: `${id}: one finding is left` })),
    ...over
  };
}

/** Archived under `runs/<stem>.json`, the way the next run's `init` leaves it. */
function archiveRun(project: string, run: OrchestratorRun, stem = run.runId): void {
  const dir = join(runStateDir(orch, project), 'runs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${stem}.json`), JSON.stringify(run));
}

function refused(project: string, stem: string | null, name: string, calls: unknown): void {
  const dir = stem === null ? join(runStateDir(orch, project), 'logs') : join(runStateDir(orch, project), 'runs', stem, 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), typeof calls === 'string' ? calls : JSON.stringify(calls));
}

const fileItem = (id: string, state: string, over: object = {}): object => ({
  id,
  state,
  note: null,
  pr: null,
  loop: null,
  loops: null,
  at: '2026-12-27T12:00:00.000Z',
  ...over
});

function writeProgress(project: string, runId: string, sessionId: string | null, items: object[], over: object = {}): void {
  const dir = join(home, encodeURIComponent(project));
  mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(join(dir, `${runId}.json`), JSON.stringify({ project, runId, sessionId, startedAt: at, updatedAt: at, questions: 0, items, ...over }));
}

function writeLock(project: string, sessionId: string | null, age: number): void {
  const dir = join(home, encodeURIComponent(project));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'lock'), JSON.stringify({ sessionId, at: new Date(Date.now() - age).toISOString() }));
}
const dropLock = (project: string): void => rmSync(join(home, encodeURIComponent(project), 'lock'), { force: true });

/** What the tracker's cache answers: every issue open, no pull request and never synced, unless a case says otherwise. */
function tracker(over: { issues?: Record<number, 'open' | 'closed'>; pulls?: Record<number, number>; open?: number[]; synced?: string | null }): void {
  const poller = app.get(TrackerPollerService);
  jest.spyOn(poller, 'issue').mockImplementation((_repo, n) => {
    const state = over.issues?.[n];
    return state === undefined ? undefined : ({ number: n, title: `Issue ${n}`, state } as never);
  });
  jest.spyOn(poller, 'openPull').mockImplementation((_repo, n) => over.pulls?.[n] ?? null);
  jest.spyOn(poller, 'pullOpen').mockImplementation((_repo, n) => over.open?.includes(n) ?? false);
  jest.spyOn(poller, 'syncedAt').mockReturnValue(over.synced == null ? null : Date.parse(over.synced));
}

async function boot(): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(registryFile).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'tracker-sync');
}

/** A new app for every case: what a start leaves in memory is what these cases are about. */
function perCase(): void {
  beforeEach(boot);
  afterEach(() => app.close());
}

/**
 * One app for the block, booted by its first case and not in `beforeAll`: the environment above is set per case, and an app must never come up on this machine's
 * own. The one thing a case leaves in it is a session it started, which is forgotten here as a restart would.
 */
function perBlock(): void {
  let up = false;
  beforeEach(async () => {
    if (!up) await boot();
    up = true;
  });
  afterEach(() => (app.get(ResolveParkedService) as unknown as { live: Map<string, unknown> }).live.clear());
  afterAll(() => app.close());
}

const post = (body: object): request.Test => request(app.getHttpServer()).post('/api/agents/dispatch-resolve-parked').send(body);
const get = (): request.Test => request(app.getHttpServer()).get('/api/agents/resolve-parked');
const listed = async (): Promise<ResolveParkedRun[]> => (await get().expect(200)).body.runs as ResolveParkedRun[];
const itemsOf = async (project = web): Promise<ResolveParkedItem[]> => (await listed()).find((r) => r.project === project)?.items ?? [];
const later = (ms: number): void => {
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now + ms);
};

async function until(done: () => boolean, ms = 3000): Promise<void> {
  const end = performance.now() + ms;
  while (!done()) {
    if (performance.now() > end) throw new Error('the condition never came true');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/* The projects and the registry are one set for the whole file, so that the cases which only read can share one app: a boot costs more than most of them. */
beforeAll(() => {
  web = makeProject('rp-web', [], JSON.stringify({ kind: 'github', repo: REPO }));
  api = makeProject('rp-api', [], JSON.stringify({ kind: 'github', repo: API }));
  registryFile = makeRegistry([
    { name: 'web', path: web },
    { name: 'api', path: api }
  ]);
  registryText = readFileSync(registryFile, 'utf8');
});
afterAll(() => [web, api].forEach((dir) => rmSync(dir, { recursive: true, force: true })));

beforeEach(() => {
  env = { ...process.env };
  root = mkdtempSync(join(tmpdir(), 'bm-resolve-parked-'));
  orch = join(root, 'orchestrator');
  home = join(root, 'resolve-parked');
  Object.assign(process.env, {
    BM_ORCH_HOME: orch,
    BM_ORCH_CONTROL_HOME: join(root, 'orchestrator-control'),
    BM_RESOLVE_PARKED_HOME: home,
    BM_PR_RESOLVE_HOME: join(root, 'pr-resolve'),
    BM_WATCHDOG: 'off',
    BM_AGENTS: 'on',
    BM_AGENTS_URL: 'http://dash.test:4173',
    BM_AGENTS_TOKEN: 's3cret'
  });
  process.env[GITHUB_TOKEN_ENV] = '';
  delete process.env.BM_ALLOWED_HOSTS;
  dash = { rows: {} };
  spawns = [];
  urls = [];
  hung = [];
  writeFileSync(join(web, 'backlog', 'source.json'), JSON.stringify({ kind: 'github', repo: REPO }));
  writeFileSync(registryFile, registryText);
  writeRunFile(orch, web, runOf(web, RUN, [row('41'), row('42')]));
  stubDashboard();
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const release of hung) release();
  process.env = env;
  global.fetch = realFetch;
  rmSync(root, { recursive: true, force: true });
});

describe('POST: the refusals, in order', () => {
  perCase();

  it.each([
    ['no body', {}],
    ['no run id', { project: '/x' }],
    ['a project that is not a string', { project: 7, runId: RUN }],
    ['an archived file name', { project: '/x', runId: `${RUN}-2` }],
    ['a path', { project: '/x', runId: `../${RUN}` }],
    ['a trailing newline', { project: '/x', runId: `${RUN}\n` }]
  ])('400s %s', async (_name, body) => {
    expect((await post(body).expect(400)).body).toEqual({ error: 'body must be { project, runId }' });
  });

  it('503s while the registry cannot be read', async () => {
    writeFileSync(registryFile, '{ not json');
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await post({ project: web, runId: RUN }).expect(503);
  });

  it('404s a run this machine does not have, and a project that is not registered', async () => {
    expect((await post({ project: web, runId: LATER }).expect(404)).body).toEqual({ error: `no run ${LATER} for this project` });
    const stray = makeProject('rp-stray', [], JSON.stringify({ kind: 'github', repo: REPO }));
    writeRunFile(orch, stray, runOf(stray, RUN, [row('41')]));
    expect((await post({ project: stray, runId: RUN }).expect(404)).body).toEqual({ error: `no run ${RUN} for this project` });
  });

  it.each(['running', 'paused'] as const)('409s a run that is %s', async (status) => {
    writeRunFile(orch, web, runOf(web, RUN, [row('41')], { status, updatedAt: new Date().toISOString() }));
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: 'this run has not ended' });
  });

  it('409s a file-backed project', async () => {
    rmSync(join(web, 'backlog', 'source.json'));
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: 'resolving parked items needs a GitHub-backed project' });
  });

  it("409s with the poller's sentence while sync is off for the repo", async () => {
    await app.get(TrackerSyncRepository).write(REPO, 'off');
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: `sync is off for ${REPO} — turn it on in GitHub › Settings` });
  });

  it('503s while the sync setting cannot be read', async () => {
    const res = await withMongoDown(app, () => post({ project: web, runId: RUN }));
    expect([res.status, res.body]).toEqual([503, { error: 'database unavailable' }]);
  });

  it('409s while an orchestrator run of the project is live, without the code that closes the launch sheet', async () => {
    archiveRun(web, runOf(web, RUN, [row('41')]));
    writeRunFile(orch, web, runOf(web, LATER, [row('50', { stage: 'pending' })], { status: 'running', updatedAt: new Date().toISOString() }));
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: 'an orchestrator run is live in this project' });
  });

  it('409s while an orchestrator run of the project is starting', async () => {
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: web }).expect(201);
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: 'an orchestrator run is live in this project' });
    expect(spawns).toHaveLength(1);
  });

  it("answers the dashboard gate's own sentence: 409 for a project it does not list, 502 while it is unreachable", async () => {
    dash.paths = [api];
    const unlisted = projectDispatchGate(await app.get(AgentsService).status(), web);
    const res = await post({ project: web, runId: RUN }).expect(409);
    expect(res.body).toEqual({ error: unlisted.control === 'enabled' ? 'the gate let it through' : unlisted.reason });
    dash = { rows: {}, healthDown: true };
    const down = projectDispatchGate(await app.get(AgentsService).status(), web);
    expect((await post({ project: web, runId: RUN }).expect(502)).body).toEqual({ error: down.control === 'enabled' ? 'the gate let it through' : down.reason });
  });

  it('409s with dispatch switched off', async () => {
    process.env.BM_AGENTS = 'off';
    await post({ project: web, runId: RUN }).expect(409);
  });

  it('409s when nothing in the run counts any more', async () => {
    tracker({ issues: { 41: 'closed', 42: 'open' }, pulls: { 42: 331 }, synced: '2026-12-27T12:00:00Z' });
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: 'no parked item is left in this run' });
  });

  it('409s when a later run took every item over', async () => {
    archiveRun(web, runOf(web, RUN, [row('41')]));
    writeRunFile(orch, web, runOf(web, LATER, [row('41')]));
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: 'no parked item is left in this run' });
  });

  afterEach(() => expect(spawns.filter((s) => String(s.prompt).includes('backlog-resolve'))).toHaveLength(0));
});

describe('POST: the start', () => {
  perCase();

  it('starts one session with remote control on, in the right project, for the right run', async () => {
    writeRunFile(orch, api, runOf(api, LATER, [row('7')]));
    expect((await post({ project: web, runId: RUN }).expect(201)).body).toEqual({ sessionId: 'sess-1' });
    expect((await post({ project: api, runId: LATER }).expect(201)).body).toEqual({ sessionId: 'sess-2' });
    const mode = clampMode('auto', (await app.get(AgentsService).status()).spawnMaxPermission);
    expect(spawns).toEqual([
      expect.objectContaining({
        project: '-dir-0',
        prompt: `/backlog-manager:backlog-resolve --run ${RUN}`,
        name: `resolve parked ${RUN}`,
        permissionMode: mode,
        remoteControl: true,
        model: DEFAULT_MODEL
      }),
      expect.objectContaining({ project: '-dir-1', prompt: `/backlog-manager:backlog-resolve --run ${LATER}`, name: `resolve parked ${LATER}` })
    ]);
  });

  it('two presses at once start one session', async () => {
    const [a, b] = await Promise.all([post({ project: web, runId: RUN }).then((r) => r), post({ project: web, runId: RUN }).then((r) => r)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a, b].find((r) => r.status === 409)?.body).toEqual({ error: RUNNING });
    expect(spawns).toHaveLength(1);
  });

  it('refuses another run of the same project, and lets another project through', async () => {
    archiveRun(web, runOf(web, RUN, [row('41')]));
    writeRunFile(orch, web, runOf(web, LATER, [row('42')]));
    writeRunFile(orch, api, runOf(api, RUN, [row('7')]));
    await post({ project: web, runId: RUN }).expect(201);
    expect((await post({ project: web, runId: LATER }).expect(409)).body).toEqual({ error: RUNNING });
    await post({ project: api, runId: RUN }).expect(201);
  });

  it('refuses when an orchestrator run took the project while the dashboard was being asked, and holds nothing after', async () => {
    const lock = jest.spyOn(app.get(AgentsService), 'homeRunLock').mockReturnValueOnce(null).mockReturnValueOnce('starting');
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: 'an orchestrator run is live in this project' });
    expect([lock.mock.calls.length, spawns]).toEqual([2, []]);
    lock.mockRestore();
    await post({ project: web, runId: RUN }).expect(201);
  });

  it('a start that failed can be pressed again at once', async () => {
    dash.spawnStatus = 500;
    expect((await post({ project: web, runId: RUN })).status).toBe(502);
    dash.spawnStatus = undefined;
    await post({ project: web, runId: RUN }).expect(201);
  });

  it('a session that is gone can be followed by another', async () => {
    await post({ project: web, runId: RUN }).expect(201);
    later(GRACE + 1000);
    dash.rows = { 'sess-1': { processLive: true } };
    await post({ project: web, runId: RUN }).expect(409);
    dash.rows = { 'sess-1': { stopState: 'ready' } };
    await post({ project: web, runId: RUN }).expect(409);
    dash.rows = { 'sess-1': { processLive: false } };
    await post({ project: web, runId: RUN }).expect(201);
  });

  it('a session that finished can be followed by another at once: its file is there and its lock is not', async () => {
    await post({ project: web, runId: RUN }).expect(201);
    dash.rows = { 'sess-1': { processLive: true } };
    writeProgress(web, RUN, 'sess-1', [fileItem('41', 'left'), fileItem('42', 'left')]);
    writeLock(web, 'sess-1', 0);
    await post({ project: web, runId: RUN }).expect(409);
    dropLock(web);
    await post({ project: web, runId: RUN }).expect(201);
  });

  it("an earlier session's file ends nothing", async () => {
    writeProgress(web, RUN, 'old', [fileItem('41', 'left')]);
    await post({ project: web, runId: RUN }).expect(201);
    await post({ project: web, runId: RUN }).expect(409);
  });
});

describe('POST: a leftover lock', () => {
  perCase();

  it('a fresh one refuses, with no question to the dashboard, and leaves no reservation behind', async () => {
    writeLock(web, 'old', MINUTE);
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: RUNNING });
    expect(urls.filter((u) => u.includes('/api/sessions/'))).toEqual([]);
    dropLock(web);
    await post({ project: web, runId: RUN }).expect(201);
  });

  it("a dead session's is reclaimed through the trigger", async () => {
    writeLock(web, 'old', 10 * MINUTE);
    await post({ project: web, runId: RUN }).expect(201);
    expect(spawns[0].prompt).toBe(`/backlog-manager:backlog-resolve --run ${RUN} --reclaim old`);
  });

  it.each([
    ['a session that is live', { processLive: true }],
    ['a session the dashboard can stop', { stopState: 'ready' }],
    ['a dashboard that does not answer', 'down' as const]
  ])('%s refuses, however old the lock is', async (_name, answer) => {
    writeLock(web, 'old', 5 * HOUR);
    dash.rows = { old: answer };
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: RUNNING });
    expect(spawns).toEqual([]);
  });

  it.each([
    ['no session id', null],
    ['an id that is no plain token', 'x\n/other-skill']
  ])('one with %s is judged by its age, and never reaches the prompt', async (_name, id) => {
    writeLock(web, id, HOUR);
    await post({ project: web, runId: RUN }).expect(409);
    writeLock(web, id, 4 * HOUR);
    await post({ project: web, runId: RUN }).expect(201);
    expect(spawns[0].prompt).toBe(`/backlog-manager:backlog-resolve --run ${RUN}`);
  });
});

describe('GET: which runs are in the answer', () => {
  perBlock();

  it('lists an ended run with its parked items, in queue order, and nothing live', async () => {
    const runs = await listed();
    expect(runs).toEqual([
      {
        project: web,
        runId: RUN,
        live: null,
        questions: 0,
        items: ['41', '42'].map((id) => ({
          id,
          title: `Item ${id}`,
          reason: `${id}: one finding is left`,
          hint: 'will look into it',
          issue: 'unknown',
          pr: null,
          counts: true,
          state: null,
          note: null,
          loop: null,
          loops: null
        }))
      }
    ]);
  });

  it.each([
    ['nothing parked', (): void => void writeRunFile(orch, web, runOf(web, RUN, [row('41', { stage: 'merged' })]))],
    ['a live run', (): void => void writeRunFile(orch, web, runOf(web, RUN, [row('41')], { status: 'running', updatedAt: new Date().toISOString() }))],
    ['a file-backed project', (): void => rmSync(join(web, 'backlog', 'source.json'))],
    ['a project no longer registered', (): void => writeFileSync(registryFile, JSON.stringify({ projects: [] }))]
  ])('leaves out %s', async (_name, arrange) => {
    arrange();
    expect(await listed()).toEqual([]);
  });

  it('lists an item only under the newest run that parked it', async () => {
    archiveRun(web, runOf(web, RUN, [row('41'), row('42')]));
    writeRunFile(orch, web, runOf(web, LATER, [row('41')]));
    expect((await listed()).map((r) => [r.runId, r.items.map((i) => i.id)]).sort()).toEqual([
      [RUN, ['42']],
      [LATER, ['41']]
    ]);
  });

  it('of two files with one run id lists the newer alone: a request names a run by its id, and that is the file it would get', async () => {
    archiveRun(web, runOf(web, RUN, [row('41'), row('55')]));
    writeRunFile(orch, web, runOf(web, RUN, [row('41')]));
    expect((await listed()).map((run) => [run.runId, run.items.map(({ id }) => id)])).toEqual([[RUN, ['41']]]);
  });

  it('leaves out a run whose items all moved to a newer one', async () => {
    archiveRun(web, runOf(web, RUN, [row('41')]));
    writeRunFile(orch, web, runOf(web, LATER, [row('41')]));
    expect((await listed()).map((r) => r.runId)).toEqual([LATER]);
  });

  it.each(['merged', 'branched'] as const)('leaves out an item a later run %s, from every run', async (stage) => {
    archiveRun(web, runOf(web, RUN, [row('41'), row('42')]));
    writeRunFile(orch, web, runOf(web, LATER, [row('41', { stage })]));
    expect((await listed()).map((r) => [r.runId, r.items.map((i) => i.id)])).toEqual([[RUN, ['42']]]);
  });

  it('leaves out an item from before the project moved to GitHub: it names no issue', async () => {
    writeRunFile(orch, web, runOf(web, RUN, [row('bug-3'), row('#41')]));
    expect((await itemsOf()).map((i) => i.id)).toEqual(['41']);
  });

  it('still answers with the registry or the store down', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await withMongoDown(app, () => get())).body.runs).toHaveLength(1);
    writeFileSync(registryFile, '{ not json');
    expect(await listed()).toHaveLength(1);
  });
});

describe('GET: what still counts', () => {
  perBlock();

  const one = async (): Promise<ResolveParkedItem> => (await itemsOf())[0];

  it('an open issue with no pull request counts, under the title the issue has now', async () => {
    tracker({ issues: { 41: 'open' }, synced: '2026-12-27T12:00:00Z' });
    expect(await one()).toMatchObject({ title: 'Issue 41', issue: 'open', pr: null, counts: true, state: null });
  });

  it('a closed issue does not', async () => {
    tracker({ issues: { 41: 'closed' }, synced: '2026-12-27T12:00:00Z' });
    expect(await one()).toMatchObject({ issue: 'closed', pr: null, counts: false, state: null });
  });

  it('an open pull request stops it, with its number and link', async () => {
    tracker({ issues: { 41: 'open' }, pulls: { 41: 331 }, synced: '2026-12-27T12:00:00Z' });
    expect(await one()).toMatchObject({ pr: { number: 331, url: `https://github.com/${REPO}/pull/331` }, counts: false, state: null });
  });

  it('before the first sync the issue is unknown, and counts', async () => {
    tracker({ issues: { 41: 'open' }, synced: null });
    expect(await one()).toMatchObject({ issue: 'unknown', counts: true });
  });

  const PR = `https://github.com/${REPO}/pull/77`;

  it("a pull request the session opened after the tracker's last sync is taken from the file", async () => {
    writeProgress(web, RUN, 's', [fileItem('41', 'pr-open', { pr: PR })]);
    tracker({ issues: { 41: 'open' }, synced: '2026-12-27T11:59:00Z' });
    expect(await one()).toMatchObject({ pr: { number: 77, url: PR }, counts: false, state: 'pr-open' });
  });

  it('once the tracker has synced since, it decides: no open pull request means parked again', async () => {
    writeProgress(web, RUN, 's', [fileItem('41', 'pr-open', { pr: PR })]);
    tracker({ issues: { 41: 'open' }, synced: '2026-12-27T12:01:00Z' });
    expect(await one()).toMatchObject({ pr: null, counts: true, state: null });
  });

  it("a recorded pull request that names no issue, the run's own, holds for as long as it is open", async () => {
    writeProgress(web, RUN, 's', [fileItem('41', 'pr-open', { pr: PR })]);
    tracker({ issues: { 41: 'open' }, open: [77], synced: '2026-12-27T12:01:00Z' });
    expect(await one()).toMatchObject({ pr: { number: 77, url: PR }, counts: false, state: 'pr-open' });
    tracker({ issues: { 41: 'open' }, open: [78], synced: '2026-12-27T12:02:00Z' });
    expect(await one()).toMatchObject({ pr: null, counts: true, state: null });
  });

  it('a link into another repository, or beside another state, holds nothing', async () => {
    tracker({ issues: { 41: 'open' }, open: [77], synced: '2026-12-27T12:01:00Z' });
    writeProgress(web, RUN, 's', [fileItem('41', 'pr-open', { pr: 'https://github.com/other/repo/pull/77' })]);
    expect(await one()).toMatchObject({ pr: null, counts: true, state: null });
    writeProgress(web, RUN, 's', [fileItem('41', 'left', { pr: PR, note: 'x' })]);
    expect(await one()).toMatchObject({ pr: null, counts: true, state: 'left' });
  });

  it('and a pull request that is still open keeps its state', async () => {
    writeProgress(web, RUN, 's', [fileItem('41', 'pr-open', { pr: PR })]);
    tracker({ issues: { 41: 'open' }, pulls: { 41: 77 }, synced: '2026-12-27T12:01:00Z' });
    expect(await one()).toMatchObject({ pr: { number: 77, url: PR }, counts: false, state: 'pr-open' });
  });

  it('an issue the session closed stays closed until a later sync says otherwise', async () => {
    writeProgress(web, RUN, 's', [fileItem('41', 'closed', { note: 'already on main in 1a2b3c4' })]);
    tracker({ issues: { 41: 'open' }, synced: '2026-12-27T11:59:00Z' });
    expect(await one()).toMatchObject({ counts: false, state: 'closed', note: 'already on main in 1a2b3c4' });
    tracker({ issues: { 41: 'closed' }, synced: '2026-12-27T12:01:00Z' });
    expect(await one()).toMatchObject({ counts: false, state: 'closed' });
    tracker({ issues: { 41: 'open' }, synced: '2026-12-27T12:01:00Z' });
    expect(await one()).toMatchObject({ counts: true, state: null, note: null });
  });
});

describe('GET: the session and its states', () => {
  perBlock();

  const STATES = ['checking', 'asks', 'working', 'pr-open', 'closed', 'held', 'left'];
  const PR = `https://github.com/${REPO}/pull/77`;
  const everyState = (): object[] =>
    STATES.map((state, i) => fileItem(String(41 + i), state, { note: `note ${state}`, pr: state === 'pr-open' ? PR : null, loop: 3, loops: 4 }));

  beforeEach(() => {
    writeRunFile(orch, web, runOf(web, RUN, STATES.map((_, i) => row(String(41 + i)))));
  });

  it('a press shows as live with no id until the session answers, and with its id after', async () => {
    dash.hang = true;
    void post({ project: web, runId: RUN }).then((r) => r);
    await until(() => spawns.length === 1);
    expect((await listed())[0].live).toEqual({ sessionId: null });
  });

  it('live: every state, note and loop as the file has them, and the questions', async () => {
    await post({ project: web, runId: RUN }).expect(201);
    writeProgress(web, RUN, 'sess-1', everyState(), { questions: 3 });
    writeLock(web, 'sess-1', 0);
    const [run] = await listed();
    expect([run.live, run.questions]).toEqual([{ sessionId: 'sess-1' }, 3]);
    expect(run.items.map((i) => [i.state, i.note, i.loop, i.loops])).toEqual(STATES.map((state) => [state, `note ${state}`, 3, 4]));
  });

  it("live: a file an earlier session left says nothing about this one", async () => {
    writeProgress(web, RUN, 'old', everyState(), { questions: 3 });
    await post({ project: web, runId: RUN }).expect(201);
    const [run] = await listed();
    expect([run.live, run.questions]).toEqual([{ sessionId: 'sess-1' }, 0]);
    expect(run.items.every((i) => i.state === null && i.note === null)).toBe(true);
  });

  it('gone: what only a live session can be in reads as stopped and counts, the rest keeps its state', async () => {
    writeProgress(web, RUN, 'old', everyState(), { questions: 3 });
    const [run] = await listed();
    expect([run.live, run.questions]).toEqual([null, 0]);
    expect(run.items.map((i) => [i.state, i.note, i.counts])).toEqual([
      ['stopped', 'note checking', true],
      ['stopped', 'note asks', true],
      ['stopped', 'note working', true],
      ['pr-open', 'note pr-open', false],
      ['closed', 'note closed', false],
      ['held', 'note held', true],
      ['left', 'note left', true]
    ]);
  });

  it('gone: an item with an open pull request or a closed issue drops what the session said about it', async () => {
    writeProgress(web, RUN, 'old', everyState());
    tracker({ issues: { 42: 'closed', 43: 'open' }, pulls: { 47: 9 }, synced: '2026-12-27T12:01:00Z' });
    const items = await itemsOf();
    expect(items[1]).toMatchObject({ state: null, note: null, counts: false, issue: 'closed' });
    expect(items[6]).toMatchObject({ state: null, note: null, counts: false, pr: { number: 9 } });
  });

  it('a live session this server did not start is found through its lock and its file, and refuses a press', async () => {
    writeProgress(web, RUN, 'typed', everyState(), { questions: 1 });
    writeLock(web, 'typed', 10 * MINUTE);
    dash.rows = { typed: { processLive: true } };
    const [run] = await listed();
    expect([run.live, run.questions, run.items[2].state]).toEqual([{ sessionId: 'typed' }, 1, 'working']);
    expect((await post({ project: web, runId: RUN }).expect(409)).body).toEqual({ error: RUNNING });
    dash.rows = {};
    expect((await listed())[0].live).toBeNull();
  });

  it('a start whose answer never came is known by its lock once the session is up, and ends with it', async () => {
    dash.hang = true;
    void post({ project: web, runId: RUN }).then((r) => r);
    await until(() => spawns.length === 1);
    writeProgress(web, RUN, 'late', everyState(), { startedAt: new Date(Date.now() + 1000).toISOString() });
    writeLock(web, 'late', -1000);
    dash.rows = { late: { processLive: true } };
    expect((await listed())[0].live).toEqual({ sessionId: 'late' });
    dropLock(web);
    expect((await listed())[0].live).toBeNull();
  });

  it("a start whose answer never came is not named after the dead session whose lock it was told to reclaim", async () => {
    writeProgress(web, RUN, 'old', everyState());
    writeLock(web, 'old', 10 * MINUTE);
    dash.hang = true;
    void post({ project: web, runId: RUN }).then((r) => r);
    await until(() => spawns.length === 1);
    expect(spawns[0].prompt).toContain('--reclaim old');
    expect((await listed())[0].live).toEqual({ sessionId: null });
  });

  it('with dispatch off no session is asked about: a lock is judged by its age', async () => {
    process.env.BM_AGENTS = 'off';
    writeProgress(web, RUN, 'typed', everyState());
    writeLock(web, 'typed', 10 * MINUTE);
    expect((await listed())[0].live).toEqual({ sessionId: 'typed' });
    writeLock(web, 'typed', 4 * HOUR);
    expect((await listed())[0].live).toBeNull();
    expect(urls.filter((u) => u.includes('/api/sessions/'))).toEqual([]);
  });

  const text = (over: object): string =>
    JSON.stringify({ project: web, runId: RUN, sessionId: 'old', startedAt: '2026-12-27T12:00:00Z', updatedAt: '2026-12-27T12:00:00Z', questions: 0, items: everyState(), ...over });
  it.each([
    ['cut short', (): string => text({}).slice(0, -20)],
    ['not an object', (): string => '[]'],
    ["another project's", (): string => text({ project: api })],
    ["another run's", (): string => text({ runId: LATER })],
    ['with a state this server does not know', (): string => text({ items: [fileItem('41', 'done')] })],
    ['with items that are no list', (): string => text({ items: {} })],
    ['with a link that is no pull request', (): string => text({ items: [fileItem('41', 'pr-open', { pr: 'javascript:alert(1)' })] })],
    ['with a loop that is no number', (): string => text({ items: [fileItem('41', 'working', { loop: '3' })] })],
    ['too big to read', (): string => text({ pad: 'x'.repeat(2 * 1024 * 1024) })]
  ])('a progress file %s reads as none, and the rest of the answer is whole', async (_name, content) => {
    writeRunFile(orch, api, runOf(api, RUN, [row('7')]));
    writeProgress(api, RUN, 'old', [fileItem('7', 'left', { note: 'kept' })]);
    const dir = join(home, encodeURIComponent(web));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${RUN}.json`), content());
    expect((await itemsOf()).map((i) => i.state)).toEqual(STATES.map(() => null));
    expect(await itemsOf(api)).toEqual([expect.objectContaining({ id: '7', state: 'left', note: 'kept' })]);
  });

  it('reads a progress file again once it changed', async () => {
    writeProgress(web, RUN, 'old', [fileItem('41', 'left', { note: 'first' })]);
    expect((await itemsOf())[0].note).toBe('first');
    writeProgress(web, RUN, 'old', [fileItem('41', 'left', { note: 'the second' })]);
    expect((await itemsOf())[0].note).toBe('the second');
  });
});

describe('GET: the reason and the hint', () => {
  perBlock();

  const RED = [{ cmd: 'pnpm test', ok: false, tail: '' }];
  const hintOf = async (item: RunQueueItem, over: Partial<OrchestratorRun> = {}): Promise<string> => {
    writeRunFile(orch, web, runOf(web, RUN, [item], over));
    return (await itemsOf())[0].hint;
  };
  const exhausted = { attention: [{ id: '41', kind: 'fix-exhausted' as const, detail: '2 fix loops (limit 2), still: x' }] };

  it.each([
    ['no run recorded a branch', row('41', { branch: null, verification: RED, fixLoops: 2 }), {}, 'will start from scratch'],
    ['loops at the limit, checks red', row('41', { fixLoops: 2, verification: RED }), {}, 'will ask: more fix loops?'],
    ['loops at the limit, checks green', row('41', { fixLoops: 2 }), {}, 'will ask: more loops, or ship it?'],
    ['fix-exhausted, checks red', row('41', { fixLoops: 1, verification: RED }), exhausted, 'will ask: more fix loops?'],
    ['fix-exhausted, checks green', row('41', { fixLoops: 1 }), exhausted, 'will ask: more loops, or ship it?'],
    ['checks red', row('41', { verification: RED }), {}, 'will re-run the tests'],
    ['checks red, then green', row('41', { verification: [...RED, { cmd: 'pnpm test', ok: true, tail: '' }] }), {}, 'will look into it'],
    ['two loops of four, checks red', row('41', { fixLoops: 2, verification: RED }), { fixLoopLimit: 4 }, 'will re-run the tests'],
    ['four loops of four, checks red', row('41', { fixLoops: 4, verification: RED }), { fixLoopLimit: 4 }, 'will ask: more fix loops?'],
    ['anything else', row('41'), {}, 'will look into it']
  ])('%s', async (_name, item, over, hint) => {
    expect(await hintOf(item, over)).toBe(hint);
  });

  it('a saved refusal that parked the item is a call to judge, before red checks and after spent loops', async () => {
    refused(web, null, '41-fix-1.refused.json', [{ tool_name: 'Bash', tool_input: { command: 'git push' }, message: 'no', blocking: true }]);
    expect(await hintOf(row('41', { verification: RED }))).toBe('will judge the call, then review');
    expect(await hintOf(row('41', { verification: RED, fixLoops: 2 }))).toBe('will ask: more fix loops?');
  });

  it.each([
    ['that blocked nothing', [{ tool_name: 'Bash', blocking: false }]],
    ['of another item', null],
    ['that does not parse', '[{'],
    ['that is no list', '{}'],
    ['too big to read', JSON.stringify([{ blocking: true, message: 'x'.repeat(5 * 1024 * 1024) }])]
  ])('a refusal %s is none', async (_name, calls) => {
    if (calls === null) refused(web, null, '410.refused.json', [{ blocking: true }]);
    else refused(web, null, '41.refused.json', calls);
    expect(await hintOf(row('41'))).toBe('will look into it');
  });

  it('the story comes from the newest run that recorded a branch, and its logs from the archived file it is in', async () => {
    archiveRun(web, runOf(web, RUN, [row('41')], { attention: [{ id: '41', kind: 'parked', detail: 'the push was refused' }] }), `${RUN}-2`);
    refused(web, `${RUN}-2`, '41.refused.json', [{ tool_name: 'Bash', blocking: true }]);
    writeRunFile(orch, web, runOf(web, LATER, [row('41', { branch: null })], { attention: [{ id: '41', kind: 'parked', detail: 'its worktree is in the way' }] }));
    const [run] = await listed();
    expect([run.runId, run.items[0].reason, run.items[0].hint]).toEqual([LATER, 'the push was refused', 'will judge the call, then review']);
  });

  it("abort's own line is not the reason", async () => {
    writeRunFile(
      orch,
      web,
      runOf(web, RUN, [row('41')], {
        status: 'aborted',
        attention: [
          { id: '41', kind: 'parked', detail: 'the merge conflicted' },
          { id: '41', kind: 'parked', detail: 'worktree /x KEPT by abort: it holds unmerged work' }
        ]
      })
    );
    expect((await itemsOf())[0].reason).toBe('the merge conflicted');
  });
});
