import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { DispatchRecordsService } from '../../server/src/items/dispatch-records.service';
import { RemoteStartingService } from '../../server/src/orchestrator/remote-starting.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { COMMIT_RULE, DEFAULT_MODEL, DEFAULT_REVIEW_CONFIG, finishClause } from '../../shared/agent';
import { CLAIM_HEARTBEAT_SKEW_MS } from '../../server/src/tracker/claim';
import { RUN_STALE_MS, type ClaimRecord } from '../../shared/types';
import { FakeGithub, FAKE_REPO } from '../helpers/github';
import { ACCOUNT_B, PICKED_B } from '../helpers/accounts';
import { listenLoopback } from '../helpers/app';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { item, makeProject, makeRegistry } from '../helpers/store';
import { waitUntil } from '../helpers/wait-until';

/**
 * Multi-dashboard task 5 — `POST /api/agents/dispatch` with a `machine`. Driven end to end through a real `AppModule`: GitHub is the in-memory fake (so the
 * tracker item is a real mapped issue with a real claim path), and every dashboard and the remote backlog-manager ("board") are real HTTP servers on
 * `127.0.0.1`, each recording the path, the `Authorization` header and the body of every request it was sent — which is how "the spawn went to Pro, with
 * Pro's token, at Pro's dirName" and "nothing was spawned anywhere" are asserted rather than inferred.
 *
 * The local project's path is a temp dir (the registry needs a real checkout with a committed marker), standing in for the brief's `/Users/me/bm`; Pro's
 * copy of the same repo is `/Users/p/bm`, which Pro's board reports and Pro's dashboard lists under its own dirName.
 */

const HOME_TOKEN = 'tok-home-123';
const PRO_TOKEN = 'tok-pro-456';
const REMOTE_PATH = '/Users/p/bm';
const PRO_DIRNAME = '-Users-p-bm';
const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: FAKE_REPO });
const GROOMED_BUG = item('bug-2', 'a known bug', '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n');
const HEALTH = { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' };
const NOW_ISO = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
const ACCOUNT = {
  usageStatus: 'ok',
  usage: { fiveHour: { utilization: 5, resetsAt: NOW_ISO(3_600_000) }, sevenDay: { utilization: 5, resetsAt: NOW_ISO(4 * 86_400_000) } }
};
const PROFILE = { exhaustAt: null, walkAbsent: null, resetsAt: NOW_ISO(4 * 86_400_000) };

interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  body: string;
}
interface Stub {
  url: string;
  seen: Seen[];
}

const servers: Server[] = [];
const dirs: string[] = [];

/**
 * A route's answer is its JSON body (200), a bare status code, or a function that answers by hand — how a case parks a spawn. Every request is recorded, its
 * body included, once it has been read in full.
 */
async function stub(routes: Record<string, unknown>): Promise<Stub> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      seen.push({ method: req.method ?? '', path, auth: req.headers.authorization, body });
      const answer = routes[path];
      if (answer === undefined) {
        res.writeHead(404).end();
        return;
      }
      if (typeof answer === 'function') {
        (answer as (res: ServerResponse) => void)(res);
        return;
      }
      if (typeof answer === 'number') {
        res.writeHead(answer).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** An origin nothing listens on: bind an ephemeral port, then give it back. */
async function deadUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return url;
}

const spawnsOf = (s: Stub): Seen[] => s.seen.filter((r) => r.path === '/api/spawn');

/** A claim Pro's session wrote — host `pro-mac`, the machine's `BM_MACHINE_NAME` — already released, as a groom that finished between two polls leaves it. */
const proClaim = (over: Partial<ClaimRecord> = {}): ClaimRecord => {
  const now = new Date().toISOString();
  return {
    v: 1,
    session: 'sess-pro',
    host: 'pro-mac',
    phase: 'groom',
    at: now,
    heartbeat: now,
    counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
    released: { at: now, reason: 'done', by: 'sess-pro' },
    ...over
  };
};

describe('POST /api/agents/dispatch with a machine', () => {
  let app: INestApplication | undefined;
  let gh: FakeGithub;
  let home: Stub;
  let pro: Stub;
  let board: Stub;
  let trackerPath: string;
  let filesPath: string;
  let settingsFile: string;
  const env = { ...process.env };

  const post = (body: Record<string, unknown>) => request(app!.getHttpServer()).post('/api/agents/dispatch').send(body);
  const urn = (n: number): string => `gh:${FAKE_REPO}#${n}`;
  const execute = (over: Record<string, unknown> = {}) =>
    post({ itemPath: urn(31), action: 'execute', prompt: 'Use the backlog-execute skill on #31.', permissionMode: 'acceptEdits', ...over });

  /** Seeds the dashboards store (Pro, plus `pro` overrides) once the app is up. `bmUrl` / `url` default to the live stubs. */
  async function start(pro_: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Promise<void> {
    const seed = {
      ...over,
      dashboards: [{ name: 'Pro', url: pro.url, bmUrl: board.url, host: 'pro-mac', models: ['opus', 'sonnet'], ...pro_ }]
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(
        makeRegistry([
          { name: 'bm', path: trackerPath },
          { name: 'alpha', path: filesPath }
        ])
      )
      .overrideProvider(GithubClient)
      .useValue(new GithubClient(gh.fetch))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await readyStore(app, 'dashboards', seed);
    app.get(GithubSource).settleMs = 0;
    // Seed the tracker cache the way a sweep would, then stand the poller down so no background tick races a case.
    const poller = app.get(TrackerPollerService);
    await poller.tick();
    poller.disarm();
  }

  /** The local clone the base is proved against — this machine's, never Pro's (the plan's "Base proof" decision). */
  function gitInit(): void {
    execFileSync('git', ['-C', trackerPath, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', trackerPath, 'add', '-A']);
    execFileSync('git', ['-C', trackerPath, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'commit', '-q', '-m', 'fixture']);
  }

  beforeEach(async () => {
    const root = mkdtempSync(join(tmpdir(), 'bm-dispatch-remote-'));
    dirs.push(root);
    settingsFile = join(root, 'settings', 'dashboards.json');
    process.env.BM_DASHBOARDS_FILE = settingsFile;
    process.env.BM_ORCH_HOME = join(root, 'orchestrator');
    process.env.BM_AGENTS = 'on';
    process.env.BM_AGENTS_TOKEN = HOME_TOKEN;
    process.env.BM_AGENTS_TOKEN_PRO = PRO_TOKEN;
    process.env[GITHUB_TOKEN_ENV] = 'ghp_task5RemoteDispatch';

    gh = new FakeGithub();
    gh.issue(); // #31, a groomed bug → execute
    gh.issue({ number: 32, body: '## Symptom\n\nx\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n' }); // → groom
    gh.issue({ number: 33, state: 'closed', state_reason: 'not_planned' }); // out-of-scope → capture

    trackerPath = makeProject('bm', [], GITHUB_MARKER);
    filesPath = makeProject('alpha', [{ leaf: 'bugs/open', filename: 'bug-2-a-known-bug.md', content: GROOMED_BUG }]);
    dirs.push(trackerPath, filesPath);

    home = await stub({
      '/api/health': HEALTH,
      '/api/configs': {
        projects: [
          { dirName: '-local-bm', path: trackerPath },
          { dirName: '-local-alpha', path: filesPath }
        ]
      },
      '/api/spawn': { sessionId: 'sess-home' }
    });
    process.env.BM_AGENTS_URL = home.url;
    pro = await stub({
      '/api/health': HEALTH,
      '/api/configs': { projects: [{ dirName: PRO_DIRNAME, path: REMOTE_PATH }] },
      '/api/account': ACCOUNT,
      '/api/usage/profile': PROFILE,
      '/api/spawn': { sessionId: 'sess-pro' }
    });
    board = await stub({ '/api/projects': [{ name: 'bm', path: REMOTE_PATH, source: 'github', repo: FAKE_REPO, interval: '1m' }] });
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.closeAllConnections();
            s.close(() => resolve());
          })
      )
    );
    process.env = { ...env };
  });

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('400s a machine that is not configured, and spawns nothing', async () => {
    await start();
    await execute({ base: 'main', machine: 'Nope' }).expect(400, { error: 'unknown machine "Nope"' });
    expect(spawnsOf(home)).toEqual([]);
    expect(spawnsOf(pro)).toEqual([]);
  });

  // Switched off in Settings after the sheet drew it. A 409 and not the unknown name's 400: the machine is configured, and the sentence says where to turn it on.
  it.each<[string, () => Record<string, unknown>]>([
    ['a remote', () => ({ enabled: false })],
    ['a second entry of this machine', () => ({ enabled: false, url: home.url })]
  ])('409s %s that is switched off, before any request to any dashboard or board', async (_label, over) => {
    gitInit();
    await start(over());
    const asked = () => [...home.seen, ...pro.seen, ...board.seen].length;
    const before = asked();
    await execute({ base: 'main', machine: 'Pro' }).expect(409, { error: 'Pro is turned off in Settings › Dashboards' });
    expect(asked()).toBe(before);
  });

  // The machine list is a gate: with the store down a launch is a 503 before ANY outbound call — Pro's dashboard, Pro's board and home's alike.
  it('503s a launch to a remote while Mongo is down, and calls no dashboard and no board', async () => {
    gitInit();
    await start();
    const asked = () => [...home.seen, ...pro.seen, ...board.seen].length;
    const before = asked();
    const res = await withMongoDown(app!, () => execute({ base: 'main', machine: 'Pro' }));
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'database unavailable' });
    expect(asked()).toBe(before);
    expect(spawnsOf(pro)).toEqual([]);
    expect(spawnsOf(home)).toEqual([]);
  });

  it('400s a files-backed project on a remote', async () => {
    await start();
    const res = await post({
      itemPath: join(filesPath, 'backlog', 'bugs/open', 'bug-2-a-known-bug.md'),
      action: 'execute',
      prompt: 'Use the backlog-execute skill on bug-2.',
      permissionMode: 'acceptEdits',
      base: 'main',
      machine: 'Pro'
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: `Pro runs tracker projects only — ${filesPath} is files-backed` });
    expect(spawnsOf(pro)).toEqual([]);
  });

  describe('finish on a remote', () => {
    it('400s finish in-place', async () => {
      await start();
      await execute({ finish: 'in-place', machine: 'Pro' }).expect(400, { error: 'finish must be pr on Pro' });
      expect(spawnsOf(pro)).toEqual([]);
    });

    it('finish absent with base main: spawned with the pr finish clause', async () => {
      gitInit();
      await start();
      await execute({ base: 'main', machine: 'Pro' }).expect(201, { sessionId: 'sess-pro' });
      const sent = JSON.parse(spawnsOf(pro)[0].body) as { prompt: string };
      expect(sent.prompt).toBe('Use the backlog-execute skill on #31. ' + finishClause('execute', 'pr', 'main'));
    });

    it('finish absent and no base: 400 base is required with finish pr', async () => {
      await start();
      await execute({ machine: 'Pro' }).expect(400, { error: 'base is required with finish pr' });
      expect(spawnsOf(pro)).toEqual([]);
    });

    it("proves the base against THIS machine's clone: a branch only Pro might have is a 400", async () => {
      gitInit();
      await start();
      await execute({ base: 'develop', machine: 'Pro' }).expect(400, {
        error: 'base must be an existing local branch — "develop" is not a branch in this project'
      });
      expect(spawnsOf(pro)).toEqual([]);
    });
  });

  // The pick is one of HOME's logins; Pro's dashboard would answer `unknown account`, or run on a namesake.
  it("never sends home's picked account to a remote, and does send it home", async () => {
    gitInit();
    await start({}, { home: PICKED_B.home });
    await execute({ base: 'main', machine: 'Pro' }).expect(201, { sessionId: 'sess-pro' });
    expect(JSON.parse(spawnsOf(pro)[0].body)).not.toHaveProperty('account');
    await post({ itemPath: urn(32), action: 'groom', prompt: 'Use the backlog-groom skill on #32.', permissionMode: 'acceptEdits' }).expect(201, { sessionId: 'sess-home' });
    expect(JSON.parse(spawnsOf(home)[0].body)).toMatchObject({ account: ACCOUNT_B });
  });

  describe('model and effort', () => {
    it("400s a known model outside Pro's list", async () => {
      await start();
      await execute({ base: 'main', machine: 'Pro', model: 'haiku' }).expect(400, { error: `model "haiku" is not in Pro's list (opus, sonnet)` });
      expect(spawnsOf(pro)).toEqual([]);
    });

    it('400s an unknown model on a remote — the remote dashboard would drop it silently', async () => {
      await start();
      await execute({ base: 'main', machine: 'Pro', model: 'gpt-9' }).expect(400, { error: `model "gpt-9" is not in Pro's list (opus, sonnet)` });
    });

    it("400s an effort outside Pro's list", async () => {
      await start({ efforts: ['low', 'medium'] });
      await execute({ base: 'main', machine: 'Pro', effort: 'max' }).expect(400, { error: `effort "max" is not in Pro's list (low, medium)` });
    });

    it("on home an unknown model is still dropped to DEFAULT_MODEL — today's behaviour, a remote's list notwithstanding", async () => {
      await start();
      await execute({ model: 'gpt-9' }).expect(201, { sessionId: 'sess-home' });
      expect((JSON.parse(spawnsOf(home)[0].body) as { model: string }).model).toBe(DEFAULT_MODEL);
      expect(spawnsOf(pro)).toEqual([]);
    });

    it("no model on a remote whose list lacks DEFAULT_MODEL: the machine's first listed model, never one it cannot run", async () => {
      gitInit();
      await start({ models: ['sonnet'] });
      await execute({ base: 'main', machine: 'Pro' }).expect(201);
      expect((JSON.parse(spawnsOf(pro)[0].body) as { model: string }).model).toBe('sonnet');
    });

    it("a model and an effort in Pro's lists reach Pro's /api/spawn body as picked — never dropped to the default, never swapped", async () => {
      gitInit();
      await start({ efforts: ['low', 'medium', 'high'] });
      // 'sonnet' is not DEFAULT_MODEL ('opus', listed first), so a pick dropped to the default would be visible; 'medium' is neither end of the list.
      await execute({ base: 'main', machine: 'Pro', model: 'sonnet', effort: 'medium' }).expect(201, { sessionId: 'sess-pro' });
      const body = JSON.parse(spawnsOf(pro)[0].body) as { model: string; effort?: string };
      expect(body.model).toBe('sonnet');
      expect(body.effort).toBe('medium');
      expect(spawnsOf(home)).toEqual([]);
    });
  });

  it('409s a remote that is not offered (board down), and spawns nothing', async () => {
    gitInit();
    board = { url: await deadUrl(), seen: [] };
    await start();
    const res = await execute({ base: 'main', machine: 'Pro' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(new RegExp(`^Pro is not offered for ${trackerPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: board unreachable — `));
    expect(spawnsOf(pro)).toEqual([]);
    expect(spawnsOf(home)).toEqual([]);
  });

  // T4 / final-review I1, at launch time: Pro's health answers and its project list does not, so the 409 names the dashboard as unreachable rather than
  // telling the person Pro has never seen the project.
  it("409s with 'dashboard unreachable' when Pro's /api/configs answers 500, and spawns nothing", async () => {
    gitInit();
    pro = await stub({ '/api/health': HEALTH, '/api/configs': 500, '/api/account': ACCOUNT, '/api/usage/profile': PROFILE, '/api/spawn': { sessionId: 'sess-pro' } });
    await start();
    const res = await execute({ base: 'main', machine: 'Pro' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(`Pro is not offered for ${trackerPath}: dashboard unreachable — /api/configs answered 500`);
    expect(spawnsOf(pro)).toEqual([]);
    expect(spawnsOf(home)).toEqual([]);
  });

  it("success: spawns on Pro with Pro's token at Pro's dirName for the remote path, records machine Pro, and blocks a second launch on home", async () => {
    gitInit();
    await start();
    await execute({ base: 'main', machine: 'Pro' }).expect(201, { sessionId: 'sess-pro' });

    const spawns = spawnsOf(pro);
    expect(spawns).toHaveLength(1);
    expect(spawns[0].auth).toBe(`Bearer ${PRO_TOKEN}`);
    const sent = JSON.parse(spawns[0].body) as Record<string, unknown>;
    expect(sent.project).toBe(PRO_DIRNAME);
    expect(sent.prompt).toBe('Use the backlog-execute skill on #31. ' + finishClause('execute', 'pr', 'main'));
    expect(sent.model).toBe(DEFAULT_MODEL);
    // Neither machine's path rides the body: membership is by dirName, Pro's own.
    expect(spawns[0].body).not.toContain(trackerPath);
    expect(spawns[0].body).not.toContain(REMOTE_PATH);
    expect(spawnsOf(home)).toEqual([]);
    // No token leaks to the board, whose read carries none.
    expect(board.seen.every((r) => r.auth === undefined)).toBe(true);

    expect(app!.get(DispatchRecordsService).get('sess-pro')?.machine).toBe('Pro');
    expect(app!.get(RemoteStartingService).itemBlock(trackerPath, '#31', Date.now())).toMatchObject({
      kind: 'dispatch',
      project: trackerPath,
      machine: 'Pro',
      itemId: '#31'
    });

    // The same item to home: refused until Pro's session claims it — nothing on the tracker yet says it is taken.
    await execute({}).expect(409, { error: '#31 is already starting on Pro' });
    expect(spawnsOf(home)).toEqual([]);
  });

  // Final-review I2 (T5). Retirement used to need a sweep to see the claim LIVE, and a groom claims and releases inside one or two poll intervals, so the
  // entry outlived it by up to RUN_STALE_MS and refused the item's natural next step. A release is an edit, so the comment stays in the cache: any claim
  // by the machine's host newer than the launch (a comment id above the floor taken at mark time) is its landing, live or released.
  describe('remoteStarting item entries (final-review I2)', () => {
    const runsRead = async () => (await request(app!.getHttpServer()).get('/api/orchestrator/runs').expect(200)).body as { remoteStarting: unknown[] };
    const sync = () => app!.get(TrackerPollerService).tick();
    const groom32 = () =>
      post({ itemPath: urn(32), action: 'groom', prompt: 'Groom #32. ' + COMMIT_RULE, permissionMode: 'acceptEdits', machine: 'Pro' }).expect(201);

    it('a groom on Pro that claims and releases between two sweeps: the next runs read retires its entry', async () => {
      await start();
      await groom32();
      expect((await runsRead()).remoteStarting).toEqual([
        { kind: 'dispatch', project: trackerPath, machine: 'Pro', itemId: '#32', requestedAt: expect.any(String) }
      ]);
      // Pro's groom claimed #32 and released it before this machine's poller looked again: no sweep ever saw the claim live.
      gh.claim(proClaim(), 32);
      await sync();
      expect((await runsRead()).remoteStarting).toEqual([]);
      expect(app!.get(RemoteStartingService).itemBlock(trackerPath, '#32', Date.now())).toBeNull();
    });

    it("the item's next launch is not refused as starting once the landing is cached, even before any runs read sweeps the entry", async () => {
      await start();
      await groom32();
      gh.claim(proClaim(), 32);
      await sync();
      // No runs read in between: the launch's own block has to see the landing.
      await post({ itemPath: urn(32), action: 'groom', prompt: 'Groom #32. ' + COMMIT_RULE, permissionMode: 'acceptEdits' }).expect(201, { sessionId: 'sess-home' });
    });

    it("a claim by Pro's host at or below the floor does not retire the entry; another host's does not either; Pro's next one does", async () => {
      // Already on the issue when the launch is sent — an earlier session's, not this launch's landing.
      gh.claim(proClaim(), 32, 500);
      await start();
      await groom32();
      expect((await runsRead()).remoteStarting).toHaveLength(1);
      gh.claim(proClaim({ session: 'sess-other', host: 'a@x', released: { at: new Date().toISOString(), reason: 'done', by: 'sess-other' } }), 32, 501);
      await sync();
      expect((await runsRead()).remoteStarting).toHaveLength(1);
      gh.claim(proClaim(), 32, 502);
      await sync();
      expect((await runsRead()).remoteStarting).toEqual([]);
    });

    /* #877 — the remote twin of the home case in tracker-dispatch.test.ts: the floor was read before the comments were, and last week's claim by the same
       machine arrives on the next sweep. Both ends of a spawn mark the entry, so both are asked. */
    for (const [label, answer, status] of [
      ['whose spawn answered with its session', { sessionId: 'sess-pro' }, 201],
      ['whose spawn nobody knows the outcome of', { ok: true }, 502]
    ] as const) {
      it(`a launch on Pro ${label}: an older claim by Pro the cache had not seen does not end it, its own does`, async () => {
        pro = await stub({ '/api/health': HEALTH, '/api/configs': { projects: [{ dirName: PRO_DIRNAME, path: REMOTE_PATH }] }, '/api/spawn': answer });
        await start();
        const groom = (machine?: string) =>
          post({ itemPath: urn(32), action: 'groom', prompt: 'Groom #32. ' + COMMIT_RULE, permissionMode: 'acceptEdits', ...(machine ? { machine } : {}) });
        await groom('Pro').expect(status);

        const old = NOW_ISO(-3_600_000);
        gh.claim(proClaim({ session: 'last-week', at: old, heartbeat: old, released: { at: old, reason: 'done', by: 'last-week' } }), 32, 101);
        await sync();
        await groom().expect(409, { error: '#32 is already starting on Pro' });
        expect((await runsRead()).remoteStarting).toHaveLength(1);
        expect(spawnsOf(home)).toEqual([]);

        gh.claim(proClaim(), 32, 102);
        await sync();
        await groom().expect(201, { sessionId: 'sess-home' });
      });
    }

    it('a capture on Pro marks no entry: it files a new item and never claims the one it was launched from', async () => {
      await start();
      await post({ itemPath: urn(33), action: 'capture', prompt: 'Capture from #33.', permissionMode: 'acceptEdits', machine: 'Pro' }).expect(201);
      expect(app!.get(RemoteStartingService).itemBlock(trackerPath, '#33', Date.now())).toBeNull();
      expect((await runsRead()).remoteStarting).toEqual([]);
    });
  });

  it('a groom on Pro with a finish is a 400: it has no finish on a remote machine', async () => {
    await start();
    await post({
      itemPath: urn(32),
      action: 'groom',
      prompt: 'Groom #32.',
      permissionMode: 'acceptEdits',
      machine: 'Pro',
      finish: 'pr',
      base: 'main'
    }).expect(400, { error: 'a groom on Pro has no finish' });
    expect(spawnsOf(pro)).toEqual([]);
  });

  // With no finish sent, a remote groom derives in-place, so a lone auto-merge tick is rule 6's refusal rather than an armed merge on nobody's PR.
  it('a groom on Pro with autoMerge is a 400: auto-merge applies only to a PR finish', async () => {
    await start();
    await post({ itemPath: urn(32), action: 'groom', prompt: 'Groom #32.', permissionMode: 'acceptEdits', machine: 'Pro', autoMerge: true }).expect(400, {
      error: 'autoMerge and fix apply only to finish pr'
    });
    expect(spawnsOf(pro)).toEqual([]);
  });

  it('an execute on Pro with autoMerge and fix: the sent prompt ends with the execute auto-merge-and-fix clause', async () => {
    gitInit();
    await start();
    await execute({ base: 'main', machine: 'Pro', autoMerge: true, fix: true }).expect(201);
    const sent = JSON.parse(spawnsOf(pro)[0].body) as { prompt: string };
    expect(sent.prompt).toBe('Use the backlog-execute skill on #31. ' + finishClause('execute', 'pr', 'main', { autoMerge: true, fix: true }));
  });

  it('an execute on Pro with lowRiskAutoMerge: the sent prompt ends with the low-risk clause', async () => {
    gitInit();
    await start();
    await execute({ base: 'main', machine: 'Pro', lowRiskAutoMerge: true }).expect(201);
    const sent = JSON.parse(spawnsOf(pro)[0].body) as { prompt: string };
    expect(sent.prompt).toBe('Use the backlog-execute skill on #31. ' + finishClause('execute', 'pr', 'main', { lowRiskAutoMerge: true }));
  });

  // A remote execute derives `pr` with no `finish` in the body, so the reviewer override is allowed there on the derived finish — the same derivation the base
  // rules use — and travels to Pro as text inside the clause's backticks. Pro's own review.json applies only when no override is sent.
  it('an execute on Pro with no finish and a review: the sent prompt carries the review flags inside the pr clause', async () => {
    gitInit();
    await start();
    await execute({ base: 'main', machine: 'Pro', review: DEFAULT_REVIEW_CONFIG }).expect(201);
    const sent = JSON.parse(spawnsOf(pro)[0].body) as { prompt: string };
    expect(sent.prompt).toBe('Use the backlog-execute skill on #31. ' + finishClause('execute', 'pr', 'main', { review: DEFAULT_REVIEW_CONFIG }));
    expect(sent.prompt).toContain('--review-small-max-lines 300`');
  });

  /* #877 — the remote half of the item reservation. `remoteStarting` is written once the spawn has answered, so before it two clicks inside one spawn both
     went out. Both spawns are parked, so the second launch is always inside the first one's window; one of the pair is home's, because the item is what is
     taken and not the machine. */
  for (const [label, second] of [
    ['both to Pro', { base: 'main', machine: 'Pro' }],
    ['one to Pro and one to home', {}]
  ] as const) {
    it(`two dispatches of one item at once, ${label}: one spawn, and the other a 409`, async () => {
      const parked: ServerResponse[] = [];
      const park = (res: ServerResponse): void => void parked.push(res);
      pro = await stub({ '/api/health': HEALTH, '/api/configs': { projects: [{ dirName: PRO_DIRNAME, path: REMOTE_PATH }] }, '/api/spawn': park });
      home = await stub({ '/api/health': HEALTH, '/api/configs': { projects: [{ dirName: '-local-bm', path: trackerPath }] }, '/api/spawn': park });
      process.env.BM_AGENTS_URL = home.url;
      gitInit();
      await start();
      const first = execute({ base: 'main', machine: 'Pro' }).then((r) => r);
      await waitUntil(() => parked.length === 1);

      await execute(second).expect(409, { error: '#31 is already starting' });
      expect([...spawnsOf(pro), ...spawnsOf(home)]).toHaveLength(1);

      parked[0].writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sessionId: 'sess-pro' }));
      expect((await first).status).toBe(201);
    });
  }

  /* #1027 — the launch resolved `Pro` before the rename and records after it, so the rename finds nothing to move and the record has to follow it. A spawn that
     answers with no session id leaves only the item mark, through the unknown-outcome path. */
  describe('a rename while the spawn is in flight', () => {
    async function launchThenRename(answer: Record<string, unknown>): Promise<number> {
      const parked: ServerResponse[] = [];
      const park = (res: ServerResponse): void => void parked.push(res);
      pro = await stub({ '/api/health': HEALTH, '/api/configs': { projects: [{ dirName: PRO_DIRNAME, path: REMOTE_PATH }] }, '/api/spawn': park });
      gitInit();
      await start();
      const launch = execute({ base: 'main', machine: 'Pro' }).then((r) => r);
      await waitUntil(() => parked.length === 1);
      await request(app!.getHttpServer())
        .post('/api/dashboards/entries')
        .send({ entry: { name: 'Laptop', url: pro.url, bmUrl: board.url, host: 'pro-mac', models: ['opus', 'sonnet'] }, replaces: 'Pro' })
        .expect(200);
      parked[0].writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
      return (await launch).status;
    }

    it('records the session and marks the item under the new name', async () => {
      expect(await launchThenRename({ sessionId: 'sess-pro' })).toBe(201);
      expect(app!.get(DispatchRecordsService).get('sess-pro')?.machine).toBe('Laptop');
      expect(app!.get(RemoteStartingService).itemBlock(trackerPath, '#31')?.machine).toBe('Laptop');
    });

    it('marks the item under the new name when the outcome is unknown', async () => {
      expect(await launchThenRename({})).toBe(502);
      expect(app!.get(RemoteStartingService).itemBlock(trackerPath, '#31')?.machine).toBe('Laptop');
    });
  });

  it('a launch on Pro asks Pro alone, and never for its usage: home and a third machine hear nothing', async () => {
    gitInit();
    const third = await stub({ '/api/health': HEALTH, '/api/configs': { projects: [] }, '/api/account': ACCOUNT, '/api/usage/profile': PROFILE });
    process.env.BM_AGENTS_TOKEN_MINI = 'tok-mini';
    await start();
    await readyStore(app!, 'dashboards', {
      dashboards: [
        { name: 'Pro', url: pro.url, bmUrl: board.url, host: 'pro-mac', models: ['opus', 'sonnet'] },
        { name: 'Mini', url: third.url, bmUrl: third.url, host: 'mini' }
      ]
    });

    await execute({ base: 'main', machine: 'Pro' }).expect(201);

    expect(spawnsOf(pro)).toHaveLength(1);
    expect(pro.seen.map((r) => r.path).filter((p) => p === '/api/account' || p === '/api/usage/profile')).toEqual([]);
    expect(home.seen).toEqual([]);
    expect(third.seen).toEqual([]);
  });

  it('groom and capture on Pro: the groom ends on the in-place clause (the commit rule), capture on its own text; no base, no 400', async () => {
    await start();
    await post({ itemPath: urn(32), action: 'groom', prompt: 'Groom #32. ' + COMMIT_RULE, permissionMode: 'acceptEdits', machine: 'Pro' }).expect(201);
    await post({ itemPath: urn(33), action: 'capture', prompt: 'Capture from #33.', permissionMode: 'acceptEdits', machine: 'Pro' }).expect(201);
    const prompts = spawnsOf(pro).map((s) => (JSON.parse(s.body) as { prompt: string }).prompt);
    expect(prompts).toEqual(['Groom #32. ' + COMMIT_RULE, 'Capture from #33.']);
  });
});

/** The service on its own: the sweep rules `list` applies, and the `RUN_STALE_MS` rule the two launch-time blocks apply. */
describe('RemoteStartingService', () => {
  const PRO = { id: 'Pro', host: 'pro-mac' };
  const T0 = Date.parse('2026-10-23T10:00:00.000Z');
  const none = { claimsOn: () => [], remoteRuns: [] };
  const by = (host: string | null, commentId: number) => ({ commentId, host, at: '2026-10-23T10:00:01.000Z' });

  it('an item entry: listed, blocks the item on any machine, and dies when a claim by its host above the floor is on the item', () => {
    const s = new RemoteStartingService();
    s.markItem('/p', '#31', PRO, 100, T0, T0);
    expect(s.itemBlock('/p', '#31', T0 + 1)).toEqual({
      kind: 'dispatch',
      project: '/p',
      machine: 'Pro',
      itemId: '#31',
      requestedAt: '2026-10-23T10:00:00.000Z'
    });
    expect(s.itemBlock('/p', '#32', T0 + 1)).toBeNull();
    // A claim by some OTHER host is not this launch's landing, nor is Pro's claim on another item.
    expect(s.list({ nowMs: T0 + 1, claimsOn: () => [by('a@x', 101)], remoteRuns: [] })).toHaveLength(1);
    expect(s.list({ nowMs: T0 + 1, claimsOn: (_p, id) => (id === '#32' ? [by('pro-mac', 101)] : []), remoteRuns: [] })).toHaveLength(1);
    expect(s.list({ nowMs: T0 + 1, claimsOn: (p, id) => (p === '/p' && id === '#31' ? [by('pro-mac', 101)] : []), remoteRuns: [] })).toEqual([]);
    expect(s.itemBlock('/p', '#31', T0 + 1)).toBeNull();
  });

  it('a claim by its host at or below the floor does not retire an item entry — it was on the issue before the launch', () => {
    const s = new RemoteStartingService();
    s.markItem('/p', '#31', PRO, 100, T0, T0);
    expect(s.list({ nowMs: T0 + 1, claimsOn: () => [by('pro-mac', 99), by('pro-mac', 100), by(null, 101)], remoteRuns: [] })).toHaveLength(1);
  });

  /* #877 — the floor is read from a cache that holds no comments right after a boot, so an old claim can turn up above it. Its age tells it apart; the five
     minutes are for the other machine's clock, which is the one that stamped it. */
  it('a claim above the floor retires an item entry only when it was made since the launch, less the clock skew allowed', () => {
    const s = new RemoteStartingService();
    // The spawn's answer took ten seconds: the claim is measured from when the launch was sent, not from when it was recorded.
    s.markItem('/p', '#31', PRO, 0, T0, T0 + 10_000);
    const madeAt = (at: string) => () => [{ commentId: 101, host: 'pro-mac', at }];
    const early = new Date(T0 - CLAIM_HEARTBEAT_SKEW_MS - 1).toISOString();
    for (const at of [early, 'not a date']) {
      expect(s.itemBlock('/p', '#31', T0 + 10_001, madeAt(at))).not.toBeNull();
      expect(s.list({ nowMs: T0 + 10_001, claimsOn: madeAt(at), remoteRuns: [] })).toHaveLength(1);
    }
    const allowed = new Date(T0 - CLAIM_HEARTBEAT_SKEW_MS).toISOString();
    expect(s.itemBlock('/p', '#31', T0 + 10_001, madeAt(allowed))).toBeNull();
    expect(s.list({ nowMs: T0 + 10_001, claimsOn: madeAt(allowed), remoteRuns: [] })).toEqual([]);
  });

  it('any entry is gone at RUN_STALE_MS + 1, and still there at RUN_STALE_MS', () => {
    const s = new RemoteStartingService();
    s.markItem('/p', '#31', PRO, 0, T0, T0);
    s.markProject('/p', PRO, T0);
    expect(s.itemBlock('/p', '#31', T0 + RUN_STALE_MS)).not.toBeNull();
    expect(s.list({ nowMs: T0 + RUN_STALE_MS, ...none })).toHaveLength(2);
    expect(s.itemBlock('/p', '#31', T0 + RUN_STALE_MS + 1)).toBeNull();
    expect(s.projectBlock('/p', 'Pro', T0 + RUN_STALE_MS + 1)).toBeNull();
    expect(s.list({ nowMs: T0 + RUN_STALE_MS + 1, ...none })).toEqual([]);
  });

  // #1027 — a project entry's key holds the machine's name, so an entry whose payload alone changed would be found under neither name.
  it('a rename moves the item and project entries of that machine, under a key the new name finds, and no other machine’s', () => {
    const s = new RemoteStartingService();
    s.markItem('/p', '#31', PRO, 100, T0, T0);
    s.markProject('/p', PRO, T0);
    s.markProject('/p', { id: 'Max', host: 'max-mac' }, T0);

    s.renameMachine('Pro', 'Laptop');

    expect(s.projectBlock('/p', 'Pro', T0 + 1)).toBeNull();
    expect(s.projectBlock('/p', 'Laptop', T0 + 1)?.machine).toBe('Laptop');
    expect(s.itemBlock('/p', '#31', T0 + 1)?.machine).toBe('Laptop');
    expect(s.projectBlock('/p', 'Max', T0 + 1)?.machine).toBe('Max');
    expect(s.list({ nowMs: T0 + 1, ...none }).map((e) => e.machine).sort()).toEqual(['Laptop', 'Laptop', 'Max']);
    // Still the same launch: the claim host that retires it did not change with the name.
    expect(s.list({ nowMs: T0 + 1, claimsOn: () => [by('pro-mac', 101)], remoteRuns: [] }).map((e) => e.itemId)).toEqual([null, null]);
  });

  it('a name read before a rename follows every later one, and a name read after it is left alone', () => {
    const s = new RemoteStartingService();
    const before = s.renameMark();
    s.renameMachine('Pro', 'Laptop');
    const between = s.renameMark();
    s.renameMachine('Laptop', 'Desk');

    expect(s.nameSince('Pro', before)).toBe('Desk');
    expect(s.nameSince('Laptop', between)).toBe('Desk');
    expect(s.nameSince('Max', before)).toBe('Max');
    // Another dashboard may take the freed name: a launch that began after the rename means that one.
    expect(s.nameSince('Pro', between)).toBe('Pro');
  });

  it('a project entry: blocks that machine only, and dies when a remote run on its host started at or after it', () => {
    const s = new RemoteStartingService();
    s.markProject('/p', PRO, T0);
    expect(s.projectBlock('/p', 'Pro', T0 + 1)).toMatchObject({ kind: 'orchestrate', machine: 'Pro', itemId: null });
    expect(s.projectBlock('/p', 'Max', T0 + 1)).toBeNull();
    const run = (host: string | null, startedAt: number) => ({ project: '/p', host, startedAt: new Date(startedAt).toISOString() });
    // Started before the launch, or on another host: not its landing.
    expect(s.list({ nowMs: T0 + 1, claimsOn: () => [], remoteRuns: [run('pro-mac', T0 - 1), run('a@x', T0 + 1)] })).toHaveLength(1);
    expect(s.list({ nowMs: T0 + 1, claimsOn: () => [], remoteRuns: [run('pro-mac', T0)] })).toEqual([]);
  });

  /* #1028 — two registered checkouts of one repo are one remote drain, so a project entry is the repo's. `/p` above resolves to no tracker and keeps its path. */
  it('a project entry of a tracker project is its repo’s: the second checkout reads the first one’s, another repo does not', () => {
    const checkout = (name: string, repo: string) => {
      const root = makeProject(name, [], JSON.stringify({ kind: 'github', repo }));
      dirs.push(root);
      return root;
    };
    const [first, second, other] = [checkout('one', 'futin/x'), checkout('two', 'futin/x'), checkout('three', 'futin/y')];
    const s = new RemoteStartingService();
    s.markProject(first, PRO, T0);
    expect(s.projectBlock(second, 'Pro', T0 + 1)).toMatchObject({ kind: 'orchestrate', project: first, machine: 'Pro' });
    expect(s.projectBlock(second, 'Max', T0 + 1)).toBeNull();
    expect(s.projectBlock(other, 'Pro', T0 + 1)).toBeNull();
  });

  it('a project entry of the second checkout dies on a run of the repo, whose `project` is the first', () => {
    const s = new RemoteStartingService();
    s.markProject('/second', PRO, T0);
    const run = { project: '/p', host: 'pro-mac', startedAt: new Date(T0).toISOString() };
    expect(s.list({ nowMs: T0 + 1, claimsOn: () => [], remoteRuns: [run] })).toHaveLength(1);
    expect(s.list({ nowMs: T0 + 1, claimsOn: () => [], remoteRuns: [{ ...run, projects: ['/p', '/second'] }] })).toEqual([]);
  });
});
