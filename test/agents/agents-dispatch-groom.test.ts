import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { DashboardsRepository } from '../../server/src/agents/dashboards/dashboards.repository';
import { AppModule } from '../../server/src/app.module';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { GroomGroupsStore } from '../../server/src/agents/groom-groups.store';
import { DispatchRecordsService } from '../../server/src/items/dispatch-records.service';
import { ItemsService } from '../../server/src/items/items.service';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { RemoteStartingService } from '../../server/src/orchestrator/remote-starting.service';
import { StartingRunsService } from '../../server/src/orchestrator/starting-runs.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { COMMIT_RULE } from '../../shared/agent';
import type { BacklogItem, ClaimRecord, GroomRefusal, OrchestratorRun } from '../../shared/types';
import rawRun from '../fixtures/orchestrator-run.json';
import { listenLoopback } from '../helpers/app';
import { FakeGithub, FAKE_REPO } from '../helpers/github';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { waitUntil } from '../helpers/wait-until';
import { item, makeProject, makeRegistry, writeRunFile, type FixtureItem } from '../helpers/store';

/**
 * `POST /api/agents/dispatch-groom`: one session for many items. Driven through the real app, with an in-memory GitHub behind one project and item files behind
 * two more, and every dashboard on the global `fetch`. What a group must agree on with a single launch (the refusals' words, the reservation) is asserted by
 * launching the same item both ways, so a sentence that changes for one and not for the other fails here.
 */

const TRACKER = JSON.stringify({ kind: 'github', repo: FAKE_REPO });
const HOME = 'http://dash.test:4173';
const PRO = 'http://pro.test:4173';
const PRO_BOARD = 'http://pro-board.test:4322';
const REMOTE_PATH = '/Users/p/bm';
const run = rawRun as OrchestratorRun;

const raw = (cites = ''): string => `## Symptom\n\nx ${cites}\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n`;
const groomed = '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n';
const fileBug = (n: number, body = raw()): FixtureItem => ({ leaf: 'bugs/open', filename: `bug-${n}-b${n}.md`, content: item(`bug-${n}`, `b${n}`, body) });

let env: NodeJS.ProcessEnv;
let root: string;
let app: INestApplication;
let gh: FakeGithub;
let tracker: string;
let alpha: string;
let beta: string;
/** The spawns, by the dashboard that took each. */
let spawns: { url: string; body: Record<string, unknown> }[];
let spawnAnswer: () => Promise<Response>;
let homeUp: boolean;
const realFetch = global.fetch;

const reply = (status: number, body: unknown): Promise<Response> =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response);

function stubDashboards(): void {
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${PRO_BOARD}/api/projects`) return reply(200, [{ name: 'gamma', path: REMOTE_PATH, source: 'github', repo: FAKE_REPO, interval: '1m' }]);
    const pro = url.startsWith(PRO);
    if (!pro && !homeUp) return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    if (url.endsWith('/api/spawn')) {
      spawns.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return spawnAnswer();
    }
    if (url.endsWith('/api/configs')) {
      const paths = pro ? [REMOTE_PATH] : [tracker, alpha, beta];
      return reply(200, { projects: paths.map((path, i) => ({ dirName: `-dir-${i}`, name: `p${i}`, path, lastActiveMs: 1 })) });
    }
    if (url.endsWith('/api/health')) return reply(200, { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' });
    return reply(404, { error: 'not found' });
  }) as jest.Mock;
}

const claim = (over: Partial<ClaimRecord> = {}): ClaimRecord => ({
  v: 1,
  session: 'other',
  phase: 'groom',
  at: new Date(Date.now() - 60_000).toISOString(),
  heartbeat: new Date().toISOString(),
  counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
  ...over
});

/** Brings the poller's cache level with the fake, as a sweep would, and leaves no timer behind. */
async function sync(): Promise<void> {
  const poller = app.get(TrackerPollerService);
  // Twice: a board read arms the poller, and `tick()` joins a sweep already running, which may have listed the issues before the change this call is for.
  await poller.tick();
  await poller.tick();
  poller.disarm();
}

const post = (path: string, body: object): request.Test => request(app.getHttpServer()).post(path).send(body);
const PICKS = { permissionMode: 'acceptEdits', remoteControl: true };
const group = (project: string, ids: unknown, over: object = {}): request.Test => post('/api/agents/dispatch-groom', { project, ids, ...PICKS, ...over });
/** The single launch of the same item, for "in the same words" and "still free". */
const single = (project: string, id: string): request.Test => {
  const itemPath = project === tracker ? `gh:${FAKE_REPO}${id}` : join(project, 'backlog/bugs/open', `${id}-b${id.split('-')[1]}.md`);
  return post('/api/agents/dispatch', { itemPath, action: 'groom', prompt: `Use the backlog-groom skill on ${id}.`, ...PICKS });
};
const refusedIds = (res: request.Response): string[] => (res.body.refused as GroomRefusal[]).map((r) => r.id);

beforeEach(async () => {
  env = { ...process.env };
  root = mkdtempSync(join(tmpdir(), 'bm-groom-'));
  Object.assign(process.env, {
    BM_ORCH_HOME: join(root, 'orchestrator'),
    BM_ORCH_CONTROL_HOME: join(root, 'orchestrator-control'),
    BM_WATCHDOG: 'off',
    BM_AGENTS: 'on',
    BM_AGENTS_URL: HOME,
    BM_AGENTS_TOKEN: 's3cret',
    BM_AGENTS_TOKEN_PRO: 'pr0',
    [GITHUB_TOKEN_ENV]: 'ghp_groomGroup'
  });
  gh = new FakeGithub();
  gh.issue({ number: 41, body: raw('`src/a.ts`') });
  gh.issue({ number: 40, body: raw() });
  gh.issue({ number: 39, body: raw('`src/a.ts:12`') });
  gh.issue({ number: 38, body: raw() });
  tracker = makeProject('gamma', [], TRACKER);
  alpha = makeProject('alpha', [fileBug(1), fileBug(2), fileBug(3), fileBug(4), fileBug(9, groomed)]);
  beta = makeProject('beta', [fileBug(1), fileBug(2)]);
  spawns = [];
  homeUp = true;
  spawnAnswer = () => reply(200, { sessionId: `sess-${spawns.length}` });
  stubDashboards();

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(
      makeRegistry([
        { name: 'gamma', path: tracker },
        { name: 'alpha', path: alpha },
        { name: 'beta', path: beta }
      ])
    )
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'dashboards', { dashboards: [{ name: 'Pro', url: PRO, bmUrl: PRO_BOARD, host: 'pro-mac', models: ['opus', 'sonnet'] }] });
  await readyStore(app, 'tracker-sync');
  app.get(GithubSource).settleMs = 0;
  await sync();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await app.close();
  process.env = env;
  global.fetch = realFetch;
  for (const dir of [root, tracker, alpha, beta]) rmSync(dir, { recursive: true, force: true });
});

describe('what a group starts', () => {
  it('starts one session for both items, one-shot, with the picked modes', async () => {
    const res = await group(tracker, ['#40', '#38'], { model: 'sonnet', effort: 'high' });
    expect({ status: res.status, body: res.body }).toEqual({ status: 201, body: { sessionId: 'sess-1' } });
    expect(spawns).toHaveLength(1);
    expect(spawns[0].body).toMatchObject({
      project: '-dir-0',
      name: 'groom 2 items 40 38',
      oneShot: true,
      model: 'sonnet',
      effort: 'high',
      permissionMode: 'acceptEdits',
      remoteControl: true
    });
    const prompt = String(spawns[0].body.prompt);
    expect(prompt).toContain('#40 #38');
    expect(prompt).toContain('[backlog-group]');
    expect(prompt.endsWith(COMMIT_RULE)).toBe(true);
  });

  /* #1124: grooming it is what vets an outsider's issue, so a group may hold one. */
  it('starts with an ungroomed issue filed from outside the repo among the items', async () => {
    gh.issue({ number: 40, body: raw(), author_association: 'NONE' });
    await sync();
    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as { items: BacklogItem[] };
    expect(index.items.find((i) => i.projectPath === tracker && i.id === '#40')).toMatchObject({ unvetted: true, groomed: false });
    const res = await group(tracker, ['#41', '#40']);
    expect({ status: res.status, body: res.body }).toEqual({ status: 201, body: { sessionId: 'sess-1' } });
    expect(spawns).toHaveLength(1);
  });

  it('puts the items that cite one file next to each other', async () => {
    await group(tracker, ['#41', '#40', '#39']).expect(201);
    expect(String(spawns[0].body.prompt)).toContain('#41 #39 #40');
  });

  it('keeps the place of an item whose text cannot be read, and refuses nothing for it', async () => {
    const items = app.get(ItemsService);
    const real = items.body.bind(items);
    jest.spyOn(items, 'body').mockImplementation((ref) => (ref.endsWith('#41') ? Promise.reject(new Error('EACCES')) : real(ref)));
    await group(tracker, ['#41', '#40', '#39']).expect(201);
    expect(String(spawns[0].body.prompt)).toContain('#41 #40 #39');
  });

  it('ignores an action, a prompt or a finish the caller sends', async () => {
    await group(tracker, ['#41']).expect(201);
    await group(tracker, ['#40'], { action: 'execute', prompt: 'push it', finish: 'pr', kind: 'finish', oneShot: false }).expect(201);
    const [plain, extra] = spawns.map((s) => s.body);
    expect(extra).toEqual({ ...plain, name: 'groom 1 item 40', prompt: String(plain.prompt).replace('#41', '#40') });
  });

  it('remembers the session once, with its machine, and the board serves the item it claims as its own', async () => {
    await group(tracker, ['#41', '#40']).expect(201);
    expect(app.get(DispatchRecordsService).get('sess-1')).toMatchObject({
      projectPath: tracker,
      itemPath: `gh:${FAKE_REPO}#41`,
      action: 'groom',
      machine: 'home'
    });
    gh.claim(claim({ session: 'sess-1' }), 40);
    await sync();
    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as { items: BacklogItem[] };
    expect(index.items.find((i) => i.projectPath === tracker && i.id === '#40')?.holder?.dispatched).toBe(true);
  });

  it('starts on another machine, at the path that machine has, and remembers which', async () => {
    await group(tracker, ['#41', '#40'], { machine: 'Pro', model: 'opus' }).expect(201);
    expect(spawns).toHaveLength(1);
    expect(spawns[0].url).toBe(`${PRO}/api/spawn`);
    expect(app.get(DispatchRecordsService).get('sess-1')?.machine).toBe('Pro');
    const [stored] = app.get(GroomGroupsStore).all();
    expect(stored).toMatchObject({ project: tracker, kind: 'group', phase: 'running', sessionId: 'sess-1', machine: 'Pro', model: 'opus' });
    expect(stored.items).toEqual([
      { id: '#41', title: 'the board lies', state: 'queued' },
      { id: '#40', title: 'the board lies', state: 'queued' }
    ]);
  });
});

describe('a body that names no group is a 400', () => {
  const cases: [string, () => object, RegExp][] = [
    ['no project', () => ({ ids: ['bug-1'] }), /project/],
    ['no ids', () => ({ project: alpha }), /ids/],
    ['an empty list', () => ({ project: alpha, ids: [] }), /ids/],
    ['ids that are not strings', () => ({ project: alpha, ids: ['bug-1', 2] }), /ids/],
    ['a repeated id', () => ({ project: alpha, ids: ['bug-1', 'bug-2', 'bug-1'] }), /bug-1/],
    ['an id of another project', () => ({ project: beta, ids: ['bug-1', 'bug-3'] }), /bug-3/],
    ['a project nobody registered', () => ({ project: '/nowhere', ids: ['bug-1'] }), /\/nowhere/],
    ['another machine for a files project', () => ({ project: alpha, ids: ['bug-1'], machine: 'Pro' }), /Pro/],
    ['a machine nobody configured', () => ({ project: tracker, ids: ['#41'], machine: 'Zed' }), /unknown machine "Zed"/]
  ];
  it.each(cases)('%s', async (_name, body, error) => {
    const res = await post('/api/agents/dispatch-groom', { ...PICKS, ...body() });
    expect({ status: res.status, spawns }).toEqual({ status: 400, spawns: [] });
    expect(res.body.error).toMatch(error);
  });

  it('a list whose prompt passes the dashboard limit, and nothing stays reserved', async () => {
    const many = makeProject('many', Array.from({ length: 700 }, (_, i) => fileBug(i + 1)));
    await app.close();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([{ name: 'many', path: many }]))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await readyStore(app, 'dashboards');
    beta = many; // seen by the dashboard, and removed with the rest
    const res = await group(
      many,
      Array.from({ length: 700 }, (_, i) => `bug-${i + 1}`)
    );
    expect({ status: res.status, body: res.body, spawns }).toEqual({ status: 400, body: { error: 'prompt too long' }, spawns: [] });
    await single(many, 'bug-1').expect(201);
  }, 30_000);
});

describe('an item that cannot be groomed refuses the whole group', () => {
  it('names every such item with its reason, starts nothing and reserves none', async () => {
    gh.issue({ number: 40, body: groomed });
    gh.claim(claim(), 39);
    await sync();
    const res = await group(tracker, ['#41', '#40', '#39', '#38']);
    expect({ status: res.status, spawns }).toEqual({ status: 409, spawns: [] });
    expect(res.body.refused).toEqual([
      { id: '#40', reason: "this item's next step is execute, not groom" },
      { id: '#39', reason: '#39 is in progress — session other holds its claim' }
    ]);
    expect(res.body.error).toEqual(expect.any(String));
    await single(tracker, '#41').expect(201);
    await single(tracker, '#38').expect(201);
  });

  /** Each state, then the item it stops. The group's reason has to be the single launch's sentence, whatever that is. */
  const blocks: [string, () => string, string[], string, () => void | Promise<void>][] = [
    [
      'a live run that holds one item',
      () => alpha,
      ['bug-1', 'bug-2'],
      'bug-2',
      () => {
        const queue = [{ ...run.queue[0], id: 'bug-2', stage: 'reviewing' as const }];
        writeRunFile(process.env.BM_ORCH_HOME as string, alpha, { ...run, project: alpha, status: 'running', updatedAt: new Date().toISOString(), queue });
      }
    ],
    ['a run that is starting', () => alpha, ['bug-1'], 'bug-1', () => app.get(StartingRunsService).mark(alpha)],
    ['a project an orchestrate has reserved', () => alpha, ['bug-1'], 'bug-1', () => app.get(StartingRunsService).reserve(alpha)],
    ['sync switched off', () => tracker, ['#41'], '#41', () => readyStore(app, 'tracker-sync', { [FAKE_REPO]: 'off' })],
    [
      'an item in review',
      () => tracker,
      ['#41', '#40'],
      '#40',
      async () => {
        gh.issue({ number: 40, body: raw(), labels: [{ name: 'type:bug' }, { name: 'in-review' }] });
        await sync();
      }
    ],
    [
      'an item starting on another machine',
      () => tracker,
      ['#41', '#40'],
      '#41',
      () => app.get(RemoteStartingService).markItem(tracker, '#41', { id: 'Pro', label: 'Pro', host: 'pro-mac' } as never, 0, Date.now())
    ]
  ];
  it.each(blocks)('%s, in the words a single launch uses', async (_name, project, ids, blocked, arrange) => {
    await arrange();
    const one = await single(project(), blocked);
    expect(one.status).toBe(409);
    const res = await group(project(), ids);
    expect({ status: res.status, refused: res.body.refused, spawns }).toEqual({ status: 409, refused: [{ id: blocked, reason: one.body.error }], spawns: [] });
  });

  it('dispatch switched off is a 409, an unreachable dashboard a 502', async () => {
    homeUp = false;
    expect((await group(tracker, ['#41'])).status).toBe(502);
    process.env.BM_AGENTS = 'off';
    expect((await group(tracker, ['#41'])).status).toBe(409);
    expect(spawns).toEqual([]);
  });

  it.each([
    ['the machine list', (): string => alpha, 'bug-1'],
    ['the sync setting', (): string => tracker, '#41']
  ])('%s that cannot be read is a 503', async (_name, project, id) => {
    const res = await withMongoDown(app, () => group(project(), [id]));
    expect({ status: res.status, body: res.body, spawns }).toEqual({ status: 503, body: { error: 'database unavailable' }, spawns: [] });
  });
});

describe('two launches that overlap', () => {
  it('starts exactly one of two groups that share an item, and leaves the loser’s other item free', async () => {
    const answers = await Promise.all([group(tracker, ['#41', '#40']), group(tracker, ['#40', '#39'])]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(spawns).toHaveLength(1);
    const lost = answers.findIndex((a) => a.status === 409);
    expect(refusedIds(answers[lost])).toEqual(['#40']);
    await single(tracker, lost === 0 ? '#41' : '#39').expect(201);
  });

  it('starts one of two groups on different items of a files project', async () => {
    const answers = await Promise.all([group(alpha, ['bug-1']), group(alpha, ['bug-2'])]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(spawns).toHaveLength(1);
  });

  /* The other half of the race: a group that started and answered while this one was still reading its items' texts. Its reservations are gone by then. */
  it('sees a group that started while this one was still being prepared', async () => {
    const items = app.get(ItemsService);
    const real = items.body.bind(items);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let waiting = false;
    jest.spyOn(items, 'body').mockImplementationOnce(async (ref) => {
      waiting = true;
      await gate;
      return real(ref);
    });
    const slow = group(tracker, ['#41', '#40']).then((r) => r);
    await waitUntil(() => waiting);
    await group(tracker, ['#40', '#39']).expect(201);
    open();
    const res = await slow;
    expect({ status: res.status, refused: res.body.refused }).toEqual({
      status: 409,
      refused: [{ id: '#40', reason: '#40 is queued in a groom of 2 items' }]
    });
    expect(spawns).toHaveLength(1);
  });

  it('sees an orchestrate that reserved the project while this group was still being prepared', async () => {
    const items = app.get(ItemsService);
    const real = items.body.bind(items);
    jest.spyOn(items, 'body').mockImplementationOnce((ref) => {
      app.get(StartingRunsService).reserve(tracker);
      return real(ref);
    });
    const res = await group(tracker, ['#41', '#40']);
    const reason = 'an orchestrator run is starting for this project';
    expect({ status: res.status, refused: res.body.refused, spawns }).toEqual({
      status: 409,
      refused: [
        { id: '#41', reason },
        { id: '#40', reason }
      ],
      spawns: []
    });
    app.get(StartingRunsService).unreserve(tracker);
    await single(tracker, '#41').expect(201);
  });

  it('a refused spawn is the dashboard’s own status, leaves no group and frees every item', async () => {
    spawnAnswer = () => reply(429, { error: 'too many launches in flight' });
    const res = await group(tracker, ['#41', '#40']);
    expect({ status: res.status, body: res.body }).toEqual({ status: 429, body: { error: 'too many launches in flight' } });
    expect(app.get(GroomGroupsStore).all()).toEqual([]);
    spawnAnswer = () => reply(200, { sessionId: 'sess-2' });
    await single(tracker, '#41').expect(201);
    await single(tracker, '#40').expect(201);
  });
});

describe('while a group is live', () => {
  const QUEUED = '#40 is queued in a groom of 2 items';

  it('refuses a single launch of a queued item, and the sheet reads the same sentence', async () => {
    await group(tracker, ['#41', '#40']).expect(201);
    const res = await single(tracker, '#40');
    expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: { error: QUEUED } });
    const plan = await post('/api/agents/plan', { itemPath: `gh:${FAKE_REPO}#40` }).expect(201);
    expect(plan.body.blocked).toBe(QUEUED);
    const again = await group(tracker, ['#40', '#38']);
    expect({ status: again.status, refused: again.body.refused }).toEqual({ status: 409, refused: [{ id: '#40', reason: QUEUED }] });
  });

  it('lets a second group start on other items of a tracker project, and none on a files project', async () => {
    await group(tracker, ['#41', '#40']).expect(201);
    await group(tracker, ['#39', '#38']).expect(201);
    await group(alpha, ['bug-1', 'bug-2']).expect(201);
    const res = await group(alpha, ['bug-3']);
    expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: { error: 'a groom of 2 items is still running in this project' } });
    // Another files project is not this one, even for the id that is queued here.
    await single(beta, 'bug-1').expect(201);
    await group(beta, ['bug-2']).expect(201);
    expect(spawns).toHaveLength(5);
  });

  it('keeps the items of a spawn nobody can vouch for, without a session to link', async () => {
    spawnAnswer = () => reply(200, { ok: true });
    const res = await group(tracker, ['#41', '#40']);
    expect(res.status).toBe(502);
    expect(app.get(GroomGroupsStore).all()).toEqual([expect.objectContaining({ phase: 'unsure', sessionId: null })]);
    expect((await single(tracker, '#40')).body).toEqual({ error: QUEUED });
  });
});

describe("while another machine's groom has items queued", () => {
  const ON_PRO = '#40 is queued in a groom on Pro';
  const ELSEWHERE = "#40 is queued in another session's groom";
  /** A groom this server did not start: it holds #41 and has said that #40 and #39 come next. */
  const foreignGroom = async (host?: string): Promise<void> => {
    gh.claim(claim({ next: [40, 39], ...(host === undefined ? {} : { host }) }), 41);
    await sync();
  };
  const blockedOf = async (id: string): Promise<unknown> => (await post('/api/agents/plan', { itemPath: `gh:${FAKE_REPO}${id}` }).expect(201)).body.blocked;

  it('refuses a queued item to a card, its sheet and a group, naming the machine', async () => {
    await foreignGroom('pro-mac');
    const res = await single(tracker, '#40');
    expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: { error: ON_PRO } });
    expect(await blockedOf('#40')).toBe(ON_PRO);
    const both = await group(tracker, ['#39', '#38']);
    expect({ status: both.status, refused: both.body.refused }).toEqual({
      status: 409,
      refused: [{ id: '#39', reason: '#39 is queued in a groom on Pro' }]
    });
    expect(spawns).toEqual([]);
  });

  it.each([
    ['a machine Settings does not list', 'other-mac'],
    ['a machine the claim does not name', undefined]
  ])('says another session for %s', async (_name, host) => {
    await foreignGroom(host);
    const res = await single(tracker, '#40');
    expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: { error: ELSEWHERE } });
    expect(await blockedOf('#40')).toBe(ELSEWHERE);
  });

  it('leaves an item the list does not name free', async () => {
    await foreignGroom('pro-mac');
    expect(await blockedOf('#38')).toBeUndefined();
    await single(tracker, '#38').expect(201);
  });

  it('refuses one that also carries a stale claim, which alone would let it through', async () => {
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    gh.claim(claim({ session: 'gone', at: old, heartbeat: old }), 40);
    await foreignGroom('pro-mac');
    expect((await single(tracker, '#40')).body).toEqual({ error: ON_PRO });
    expect(await blockedOf('#40')).toBe(ON_PRO);
  });

  it('names no machine while Settings cannot be read, and the launches stay their 503', async () => {
    await foreignGroom('pro-mac');
    jest.spyOn(app.get(DashboardsRepository), 'read').mockResolvedValue({ source: 'unavailable', error: new DatabaseUnavailableError() });
    expect(await blockedOf('#40')).toBe(ELSEWHERE);
    expect((await single(tracker, '#40')).status).toBe(503);
    expect((await group(tracker, ['#40', '#38'])).status).toBe(503);
    expect(spawns).toEqual([]);
  });
});
