import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { GithubClient, GITHUB_TIMEOUT_MS } from '../../server/src/tracker/github.client';
import { AgentsService } from '../../server/src/agents/agents.service';
import { UNQUEUE_BUDGET_MS } from '../../server/src/agents/unqueue-budget.util';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { readPauseRequest, writePauseRequest } from '../../server/src/orchestrator/pause-control.util';
import { stopSessionName } from '../../server/src/agents/prompt.util';
import { DEFAULT_MODEL } from '../../shared/agent';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { ACCOUNT_B, PICKED_B } from '../helpers/accounts';
import { listenLoopback } from '../helpers/app';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { FakeGithub } from '../helpers/github';
import { makeProject, makeRegistry, writeRunFile } from '../helpers/store';
import rawFixture from '../fixtures/orchestrator-run.json';
import type { OrchestratorRun, RunQueueItem } from '../../shared/types';

const fixture = rawFixture as OrchestratorRun;

let projectPath: string;

/**
 * `POST /api/agents/stop` (bug-39) — `pause`'s sibling in every respect but
 * one, and this suite is organised around that one.
 *
 * A pause records a fact and stops there. A stop records a fact AND attempts
 * one spawn, so the two outcomes are separable and the assertions keep them
 * separate throughout: `stopRequested` is what landed on disk and is
 * guaranteed; `abortSession`/`abortRefused` are what became of the spawn and
 * are not. A route that collapsed them — a 502 when the dashboard is down,
 * say — would tell a caller the stop did not land when the half that
 * actually ends the run did.
 *
 * The dashboard is stubbed per case rather than shared, matching this repo's
 * convention that each e2e suite owns its own stub.
 */
describe('POST /api/agents/stop', () => {
  let app: INestApplication;
  let tmpRoot: string;
  let orchHome: string;
  let controlRoot: string;
  const env = { ...process.env };
  const realFetch = global.fetch;
  let sent: string[];

  function writeRun(run: OrchestratorRun): void {
    writeRunFile(orchHome, run.project, run);
  }

  const runningRun = (over: Partial<OrchestratorRun> = {}): OrchestratorRun => ({
    ...fixture,
    project: projectPath,
    status: 'running',
    updatedAt: new Date().toISOString(),
    ...over
  });

  /** A dashboard that answers everything, so a case asserting a REFUSAL is
   *  asserting this app's own decision rather than a stub that could not have
   *  succeeded anyway. */
  function stubDashboard(opts: { spawnOk?: boolean; reject?: boolean } = {}): void {
    sent = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      sent.push(url);
      if (opts.reject) throw new Error('ECONNREFUSED');
      if (url.endsWith('/api/spawn')) {
        return {
          ok: opts.spawnOk ?? true,
          status: (opts.spawnOk ?? true) ? 200 : 429,
          json: () => Promise.resolve((opts.spawnOk ?? true) ? { sessionId: 'sess-abort' } : { error: 'too many launches in flight' })
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            url.endsWith('/api/configs')
              ? { projects: [{ dirName: '-abs-alpha', path: projectPath, name: 'alpha', lastActiveMs: 1 }] }
              : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' }
          )
      } as Response;
    }) as jest.Mock;
  }

  /** `gh` is the tracker suite's GitHub, behind a REAL `GithubClient` — the
   *  files cases pass none and never reach one. */
  async function createApp(gh?: FakeGithub): Promise<void> {
    let builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([{ name: 'alpha', path: projectPath }]));
    if (gh !== undefined) builder = builder.overrideProvider(GithubClient).useValue(new GithubClient(gh.fetch));
    const moduleRef = await builder.compile();
    app = moduleRef.createNestApplication();
    await app.init();
    // `listenLoopback`, never a bare `listen(0)` — see test/helpers/app.ts
    // and bug-33 for what the wildcard bind does to supertest's dial.
    await listenLoopback(app);
    await readyStore(app, 'tracker-sync');
  }

  beforeEach(async () => {
    projectPath = makeProject('alpha', []);

    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-orch-stop-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;
    controlRoot = join(tmpRoot, 'settings', 'orchestrator-control');
    process.env.BM_ORCH_CONTROL_HOME = controlRoot;

    process.env.BM_AGENTS = 'on';
    process.env.BM_AGENTS_URL = 'http://dash.test:4173';
    process.env.BM_WATCHDOG = 'off';

    stubDashboard();
    await createApp();
  });

  afterEach(async () => {
    await app.close();
    process.env = { ...env };
    global.fetch = realFetch;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const post = (body: unknown) =>
    request(app.getHttpServer())
      .post('/api/agents/stop')
      .send(body as object);

  const spawns = () => sent.filter((url) => url.endsWith('/api/spawn'));

  it('400s a missing, empty or blank project', async () => {
    for (const body of [{}, { project: '' }, { project: '  ' }]) {
      const res = await post(body).expect(400);
      expect(res.body).toEqual({ error: 'project is required' });
    }
    expect(spawns()).toHaveLength(0);
  });

  it('409s when the project has no run at all', async () => {
    const res = await post({ project: projectPath }).expect(409);
    expect(res.body).toEqual({ error: 'no running or paused run to stop for this project' });
  });

  // `paused` is not in this list since #305: a paused run still holds claims, queued labels and parked worktrees that only an abort clears, so it is
  // admitted — see the `a paused run` block below.
  it.each([['done'], ['aborted'], ['failed']] as const)('409s a run whose status is already %s', async (status) => {
    writeRun(runningRun({ status }));
    const res = await post({ project: projectPath }).expect(409);
    expect(res.body).toEqual({ error: 'no running or paused run to stop for this project' });
    // Nothing written on a refusal, for pause's reason: a request naming a run
    // that cannot act on it would sit there and be judged against the NEXT
    // run of this project instead.
    expect(readPauseRequest(projectPath, controlRoot)).toBeNull();
    expect(spawns()).toHaveLength(0);
  });

  it('writes a stop pinned to the run and spawns one --abort session', async () => {
    writeRun(runningRun());

    const res = await post({ project: projectPath }).expect(200);

    expect(res.body).toEqual({ stopRequested: true, abortSession: 'sess-abort', abortRefused: null });
    expect(readPauseRequest(projectPath, controlRoot)).toEqual({
      runId: fixture.runId,
      requestedAt: expect.any(String),
      kind: 'stop'
    });
    expect(spawns()).toHaveLength(1);
  });

  /**
   * bug-54 pins what the server KEEPS. A fresh run naming a driver is the one
   * that driver is about to end itself — its `watch` returns `10` and it runs
   * `--abort` — and the spawned session is then redundant, refused by
   * `orchestrate.mjs abort`'s own mark. Gating the spawn here instead would
   * strand a run whose driver dies after the stop lands, because the client
   * draws no second Stop once one is on file. So the spawn stays
   * unconditional; a liveness gate reintroduced here must come with a re-stop
   * control, and this case is what makes that a decision rather than a drift.
   */
  it('spawns the --abort session even for a fresh run whose driver is live', async () => {
    const now = new Date().toISOString();
    writeRun(runningRun({ updatedAt: now, driver: { sessionId: 'sess-driver', at: now } }));

    const res = await post({ project: projectPath }).expect(200);

    expect(res.body).toEqual({ stopRequested: true, abortSession: 'sess-abort', abortRefused: null });
    expect(spawns()).toHaveLength(1);
    const call = (global.fetch as jest.Mock).mock.calls.find(([url]: [string]) => String(url).endsWith('/api/spawn'));
    expect(JSON.parse(String((call?.[1] as RequestInit).body)).prompt).toBe('/backlog-orchestrate --abort');
  });

  /**
   * The case this whole bug is about. A driver killed by hand leaves a run
   * that is `running` with a dead heartbeat for fifteen minutes, and until
   * bug-39 nothing could end it: `abort` refused on the dead session's lease,
   * `init` refused the project, and the watchdog resumed it. `fresh` is
   * deliberately not part of this gate.
   */
  it('accepts a stale running run — the state this bug was filed about', async () => {
    writeRun(runningRun({ updatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() }));

    const res = await post({ project: projectPath }).expect(200);

    expect(res.body.stopRequested).toBe(true);
    expect(readPauseRequest(projectPath, controlRoot)?.kind).toBe('stop');
  });

  it('spawns the documented trigger and nothing a caller could influence', async () => {
    writeRun(runningRun());
    await post({ project: projectPath, prompt: 'rm -rf /', ids: ['task-1'], model: 'haiku' }).expect(200);

    const call = (global.fetch as jest.Mock).mock.calls.find(([url]: [string]) => String(url).endsWith('/api/spawn'));
    const body = JSON.parse(String((call?.[1] as RequestInit).body)) as Record<string, unknown>;
    // The prompt is a compile-time constant, so neither of the two fields the
    // request carried above can reach it. `project` is the dashboard's own
    // dirName, never the path — see "a project the dashboard cannot see
    // cannot be dispatched to".
    expect(body.prompt).toBe('/backlog-orchestrate --abort');
    expect(body.project).toBe('-abs-alpha');
    expect(body).not.toHaveProperty('ids');
    // #640 — the model is the constant, never omitted (no `--model` runs the
    // abort on the host CLI's default) and never the caller's 'haiku'.
    expect(body.model).toBe(DEFAULT_MODEL);
  });

  /**
   * bug-53 — a stop cannot be withdrawn, and the route says so rather than
   * pretending. By the time a `cancel` could arrive, the request that recorded
   * the stop has already awaited the `--abort` spawn, so deleting the control
   * file would restore no child, no worktree, no branch and no run. Refused
   * with a 409 rather than dropped from the body, because an old client still
   * sends `cancel: true` from a `Cancel stop` chip, and a route that ignored
   * the flag would read that click as a SECOND stop — a second `--abort` spawn
   * into a run that is already ending.
   */
  it('refuses cancel: true, leaving the stop on file and spawning nothing', async () => {
    writeRun(runningRun());
    await post({ project: projectPath }).expect(200);
    sent = [];

    const res = await post({ project: projectPath, cancel: true }).expect(409);

    expect(res.body.error).toMatch(/cannot be withdrawn/);
    // Uncoded: RUN_IN_PROGRESS_CODE reads as a silent success to both of its
    // readers, and this is a refusal a person has to read.
    expect(res.body.code).toBeUndefined();
    expect(readPauseRequest(projectPath, controlRoot)?.kind).toBe('stop');
    expect(spawns()).toHaveLength(0);
  });

  /* Refused before the run is looked up: "a stop cannot be withdrawn" is true
     of every run, so a project with none gets the same answer rather than the
     no-run 409 that would suggest a withdrawal might work on another. */
  it('refuses cancel: true the same way for a project with no run', async () => {
    const res = await post({ project: projectPath, cancel: true }).expect(409);

    expect(res.body.error).toMatch(/cannot be withdrawn/);
    expect(spawns()).toHaveLength(0);
  });

  // `cancel` selects the direction that undoes a human's decision, so only the
  // strict boolean counts — the same strictness `pause` applies, for the same
  // reason.
  it('treats any non-boolean cancel as a stop, not a cancel', async () => {
    writeRun(runningRun());

    const res = await post({ project: projectPath, cancel: 'true' }).expect(200);

    expect(res.body.stopRequested).toBe(true);
    expect(readPauseRequest(projectPath, controlRoot)?.kind).toBe('stop');
  });

  /**
   * One control fact per project is ONE FILE, and a stop is the last one a
   * run gets: it replaces a pause, and no pause replaces it. Two files would
   * be two facts to reconcile ("stopped but also paused") and the
   * reconciliation would be a third rule nobody reads.
   */
  it('overwrites a pause with a stop, and never a stop with a pause', async () => {
    writeRun(runningRun());
    writePauseRequest(projectPath, fixture, new Date(), controlRoot);
    expect(readPauseRequest(projectPath, controlRoot)?.kind).toBe('pause');

    await post({ project: projectPath }).expect(200);
    expect(readPauseRequest(projectPath, controlRoot)?.kind).toBe('stop');

    await request(app.getHttpServer()).post('/api/agents/pause').send({ project: projectPath }).expect(409);
    expect(readPauseRequest(projectPath, controlRoot)?.kind).toBe('stop');
  });

  /**
   * A gate refusal is a 200 carrying a sentence, never an error status. The
   * request is already on disk, the sweeper is already standing down on it and
   * `abort` will already take the lease on the strength of it — so the honest
   * answer names the one command a person can run instead.
   */
  it('reports a spawn refusal in the body and still records the stop', async () => {
    stubDashboard({ spawnOk: false });
    writeRun(runningRun());

    const res = await post({ project: projectPath }).expect(200);

    expect(res.body.stopRequested).toBe(true);
    expect(res.body.abortSession).toBeNull();
    expect(res.body.abortRefused).toMatch(/--abort/);
    expect(readPauseRequest(projectPath, controlRoot)?.kind).toBe('stop');
  });

  it('reports an unreachable dashboard the same way, and still records the stop', async () => {
    stubDashboard({ reject: true });
    writeRun(runningRun());

    const res = await post({ project: projectPath }).expect(200);

    expect(res.body.stopRequested).toBe(true);
    expect(res.body.abortSession).toBeNull();
    expect(res.body.abortRefused).toMatch(/--abort/);
  });

  /**
   * Independent of `BM_AGENTS`, for the reason `pause` is: gating it on that
   * switch would mean a run started while agents were on could never be ended
   * after somebody turned them off — the exact moment a person most wants to
   * end one. The spawn half simply does not happen, and says so.
   */
  it('works with agents off — the fact is recorded, only the spawn is refused', async () => {
    await app.close();
    delete process.env.BM_AGENTS;
    await createApp();
    writeRun(runningRun());

    const res = await post({ project: projectPath }).expect(200);

    expect(res.body.stopRequested).toBe(true);
    expect(res.body.abortSession).toBeNull();
    expect(res.body.abortRefused).toMatch(/agents are off/);
    expect(readPauseRequest(projectPath, controlRoot)?.kind).toBe('stop');
    expect(spawns()).toHaveLength(0);
  });

  it('the runs payload reports the stop — and no pause — on the very next read', async () => {
    writeRun(runningRun());
    await post({ project: projectPath }).expect(200);

    const res = await request(app.getHttpServer()).get('/api/orchestrator/runs').expect(200);
    const entry = res.body.runs.find((r: { project: string }) => r.project === projectPath);
    expect(entry.stopRequested).toBe(true);
    // Disjoint over one file: a stop is not also a pause, or the run would
    // take the cooperative path for a request whose whole point is that the
    // cooperative path is not reaching it.
    expect(entry.pauseRequested).toBe(false);
  });

  it('refuses a resume while a stop is on file', async () => {
    // Crashed: the shape `resume` otherwise accepts, so the refusal below is
    // attributable to the stop and to nothing else.
    writeRun(runningRun({ updatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() }));
    await post({ project: projectPath }).expect(200);

    const res = await request(app.getHttpServer()).post('/api/agents/resume').send({ project: projectPath }).expect(409);

    expect(res.body.error).toMatch(/stop request/);
    // Uncoded, unlike the fresh-run refusal: both callers treat
    // RUN_IN_PROGRESS_CODE as a silent success, and this one needs a person
    // to read it — a stopped run is over, and its work is a new run's.
    expect(res.body.code).toBeUndefined();
  });

  /**
   * #305 — a paused run is the second status the gate admits. Its driver has exited at a dispatch gate, but the run still holds whatever an abort clears
   * (claims, `orchestrator:queued` labels, parked worktrees), so before this the only ways to end it were Resume-then-Stop — a driver session spent just to
   * tear the run down — or typing `--abort` by hand. Everything after the gate is the `running` pipeline unchanged.
   */
  describe('a paused run', () => {
    const pausedRun = (over: Partial<OrchestratorRun> = {}): OrchestratorRun =>
      runningRun({ status: 'paused', updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), ...over });

    it('writes a stop pinned to the run and spawns one --abort session', async () => {
      writeRun(pausedRun());

      const res = await post({ project: projectPath }).expect(200);

      expect(res.body).toEqual({ stopRequested: true, abortSession: 'sess-abort', abortRefused: null });
      expect(readPauseRequest(projectPath, controlRoot)).toEqual({ runId: fixture.runId, requestedAt: expect.any(String), kind: 'stop' });
      expect(spawns()).toHaveLength(1);
      const call = (global.fetch as jest.Mock).mock.calls.find(([url]: [string]) => String(url).endsWith('/api/spawn'));
      const body = JSON.parse(String((call?.[1] as RequestInit).body)) as Record<string, unknown>;
      expect(body.prompt).toBe('/backlog-orchestrate --abort');
      expect(body.name).toBe(stopSessionName(projectPath));
    });

    // Paused, resumed, paused again: `unpausedAt` is set, and the stop written now must still post-date it or the payload would read as not stopped.
    it('reports stopRequested for a run that was unpaused once before', async () => {
      writeRun(pausedRun({ unpausedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString() }));

      const res = await post({ project: projectPath }).expect(200);

      expect(res.body.stopRequested).toBe(true);
    });

    it('works with agents off — the stop is recorded and the refusal names --abort', async () => {
      await app.close();
      delete process.env.BM_AGENTS;
      await createApp();
      writeRun(pausedRun());

      const res = await post({ project: projectPath }).expect(200);

      expect(res.body.stopRequested).toBe(true);
      expect(res.body.abortSession).toBeNull();
      expect(res.body.abortRefused).toMatch(/\/backlog-orchestrate --abort/);
      expect(spawns()).toHaveLength(0);
    });

    // The fence: a stopped paused run must not be resumable from the board, or its Resume would cancel the stop.
    it('refuses a resume afterwards and spawns nothing more', async () => {
      writeRun(pausedRun());
      await post({ project: projectPath }).expect(200);
      sent = [];

      const res = await request(app.getHttpServer()).post('/api/agents/resume').send({ project: projectPath }).expect(409);

      expect(res.body.error).toMatch(/has a stop request on file — nothing resumes a stopped run/);
      expect(spawns()).toHaveLength(0);
    });
  });

  /**
   * The queue sweep (the orchestrator:queued spec, §3.1 and §3.2): a Stop
   * takes `orchestrator:queued` off every queue item the run never claimed,
   * server-side and before the abort spawns, so the label stops advertising a
   * plan that is off within the one request — not when a driver that may be
   * mid-session, or dead, next reaches a dispatch gate.
   *
   * The tracker is the in-memory GitHub of `test/helpers/github.ts`, behind a
   * real `GithubClient`, so a refusal here is the client's and the source's own
   * reading of a real 403 rather than a stubbed method's return value.
   */
  describe('the queue sweep', () => {
    let gh: FakeGithub;

    /** A queue entry spelled the way `run.json` spells a tracker item: the
     *  bare issue number, `'31'`, never `'#31'`. */
    const entry = (id: string, over: Partial<RunQueueItem> = {}): RunQueueItem => ({
      ...fixture.queue[0],
      id,
      title: `item ${id}`,
      stage: 'pending',
      sessionId: null,
      worktree: null,
      branch: null,
      claim: undefined,
      ...over
    });

    const trackerRun = (): OrchestratorRun =>
      runningRun({ queue: [entry('31', { stage: 'dispatched', claim: { commentId: 900 } }), entry('32'), entry('33')] });

    /** Every removal of the label, in the order GitHub received them, by the
     *  issue number each one named. */
    const removals = (): number[] =>
      gh
        .matching('/labels/orchestrator%3Aqueued', 'DELETE')
        .map((c) => Number(/\/issues\/(\d+)\//.exec(c.url)?.[1]));

    beforeEach(async () => {
      // The outer `beforeEach` built a files app; this one replaces it with a
      // tracker project, keeping every other piece of the outer setup.
      await app.close();
      process.env[GITHUB_TOKEN_ENV] = 'ghp_stopSweepSentinelToken';
      gh = new FakeGithub();
      for (const number of [31, 32, 33]) gh.issue({ number, labels: [{ name: 'type:task' }, { name: 'orchestrator:queued' }] });
      projectPath = makeProject('alpha', [], JSON.stringify({ kind: 'github', repo: 'futin/x' }));
      stubDashboard();
      await createApp(gh);
      app.get(GithubSource).settleMs = 0;
      // Seed and stand the poller down, then forget its calls: every request
      // counted below is one the stop itself made.
      const poller = app.get(TrackerPollerService);
      await poller.tick();
      poller.disarm();
      gh.calls.length = 0;
    });

    it('removes the label from every never-claimed item, in queue order, and still spawns the abort', async () => {
      writeRun(trackerRun());

      const res = await post({ project: projectPath }).expect(200);

      // 31 holds a claim: its claim already swapped the label for in-progress,
      // and a sweep that touched it would be writing to an item a session is
      // working right now.
      expect(removals()).toEqual([32, 33]);
      expect(gh.issues.get(32)?.labels.map((l) => l.name)).not.toContain('orchestrator:queued');
      expect(gh.issues.get(33)?.labels.map((l) => l.name)).not.toContain('orchestrator:queued');
      expect(res.body.stopRequested).toBe(true);
      expect(res.body.abortSession).toBe('sess-abort');
      expect(spawns()).toHaveLength(1);
      // Present only when something was refused — a clean sweep adds no key.
      expect(res.body).not.toHaveProperty('unqueueFailed');
    });

    it('reports a refused removal in unqueueFailed, finishes the sweep, and still stops', async () => {
      writeRun(trackerRun());
      gh.failNext = { fragment: '/issues/32/labels/orchestrator', status: 403, headers: { 'x-ratelimit-remaining': '0' } };

      const res = await post({ project: projectPath }).expect(200);

      // The id as the run file spells it, so a caller can match it against the
      // queue it already holds.
      expect(res.body.unqueueFailed).toEqual(['32']);
      expect(gh.issues.get(33)?.labels.map((l) => l.name)).not.toContain('orchestrator:queued');
      expect(res.body.stopRequested).toBe(true);
      expect(spawns()).toHaveLength(1);
    });

    it('writes the stop first, sweeps second and spawns the abort last', async () => {
      writeRun(trackerRun());
      // What was true at the moment each removal reached GitHub: the stop
      // must already be on file (so a sweep that throws cannot lose it), and
      // no abort may have been spawned yet (so the abort's own sweep finds
      // the server's already done).
      const seen: { stopOnFile: boolean; spawnsBefore: number }[] = [];
      const inner = gh.fetch;
      gh.fetch = (async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE' && url.includes('orchestrator%3Aqueued')) {
          seen.push({ stopOnFile: readPauseRequest(projectPath, controlRoot)?.kind === 'stop', spawnsBefore: spawns().length });
        }
        return inner(url, init);
      }) as typeof fetch;
      // The client captured the fetch at construction, so rebuild the app
      // around the wrapper rather than mutating a field it never reads again.
      await app.close();
      await createApp(gh);
      app.get(TrackerPollerService).disarm();

      await post({ project: projectPath }).expect(200);

      expect(seen).toEqual([
        { stopOnFile: true, spawnsBefore: 0 },
        { stopOnFile: true, spawnsBefore: 0 }
      ]);
      expect(spawns()).toHaveLength(1);
    });

    /** Rebuild the app around a `gh.fetch` wrapper — the client captured the
     *  fetch at construction, so mutating the field alone reaches nothing. */
    async function wrapDeletes(onDelete: (url: string, init: RequestInit, inner: typeof fetch) => Promise<Response> | undefined): Promise<void> {
      const inner = gh.fetch;
      gh.fetch = (async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE' && url.includes('orchestrator%3Aqueued')) {
          const held = onDelete(url, init, inner);
          if (held !== undefined) return held;
        }
        return inner(url, init);
      }) as typeof fetch;
      await app.close();
      await createApp(gh);
      app.get(TrackerPollerService).disarm();
    }

    it('holds the whole sweep to a budget below the GitHub client’s per-call deadline', () => {
      // Below, so one hung call cannot by itself hold the Stop for the full
      // per-call deadline before the abort spawns.
      expect(UNQUEUE_BUDGET_MS).toBe(5_000);
      expect(UNQUEUE_BUDGET_MS).toBeLessThan(GITHUB_TIMEOUT_MS);
    });

    it('abandons a hung removal at the budget, reports it and every entry after it, and still spawns the abort', async () => {
      writeRun(trackerRun());
      // The DELETE on 32 never answers until the test lets it go, so only the
      // budget can end the sweep; released at the end so no call outlives
      // the case.
      let release: () => void = () => undefined;
      let landed: Promise<unknown> = Promise.resolve();
      await wrapDeletes((url, init, inner) => {
        if (!url.includes('/issues/32/')) return undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const call = gate.then(() => inner(url, init));
        landed = call;
        return call;
      });
      app.get(AgentsService).unqueueBudgetMs = 50;

      const started = Date.now();
      const res = await post({ project: projectPath }).expect(200);
      const took = Date.now() - started;

      expect(took).toBeLessThan(1_000);
      expect(res.body.unqueueFailed).toEqual(['32', '33']);
      // 33 was never asked: the budget was spent by the time its turn came.
      expect(removals()).not.toContain(33);
      expect(res.body.stopRequested).toBe(true);
      expect(spawns()).toHaveLength(1);

      release();
      await landed;
    });

    it('leaves no time for the rest after a slow first removal, and still spawns the abort', async () => {
      writeRun(trackerRun());
      let landed: Promise<unknown> = Promise.resolve();
      await wrapDeletes((url, init, inner) => {
        if (!url.includes('/issues/32/')) return undefined;
        const call = new Promise((resolve) => setTimeout(resolve, 30)).then(() => inner(url, init));
        landed = call;
        return call;
      });
      app.get(AgentsService).unqueueBudgetMs = 20;

      const res = await post({ project: projectPath }).expect(200);

      expect(res.body.unqueueFailed).toEqual(['32', '33']);
      expect(spawns()).toHaveLength(1);

      // The abandoned call is not cancelled and may still land — a removal is
      // idempotent, so that is harmless; waited for only so it ends in-case.
      await landed;
    });

    // A paused run keeps `orchestrator:queued` on its never-claimed entries on purpose (finish `paused` leaves them), so its stop sweeps them the same way.
    it('sweeps the never-claimed entries of a paused run', async () => {
      writeRun({ ...runningRun({ queue: [entry('31', { stage: 'parked', claim: { commentId: 900 } }), entry('32')] }), status: 'paused' });

      const res = await post({ project: projectPath }).expect(200);

      expect(removals()).toEqual([32]);
      expect(res.body.stopRequested).toBe(true);
    });

    it('409s a project with no running run and sweeps nothing', async () => {
      writeRun({ ...trackerRun(), status: 'done' });

      await post({ project: projectPath }).expect(409);

      expect(removals()).toEqual([]);
    });

    it('never reaches the item writer for a files project', async () => {
      // Rebuilt around a files project with the same GitHub wired in, so the
      // assertion is about the stop's own decision and not about a tracker
      // that was never there to be called.
      await app.close();
      projectPath = makeProject('alpha', []);
      stubDashboard();
      await createApp(gh);
      app.get(TrackerPollerService).disarm();
      const queue = jest.spyOn(app.get(GithubSource), 'queue');
      writeRun(trackerRun());

      const res = await post({ project: projectPath }).expect(200);

      expect(queue).not.toHaveBeenCalled();
      expect(removals()).toEqual([]);
      expect(res.body).not.toHaveProperty('unqueueFailed');
      expect(res.body.stopRequested).toBe(true);
    });
  });

  describe('the picked Home account', () => {
    const spawnBody = () => {
      const call = (global.fetch as jest.Mock).mock.calls.find(([url]: [string]) => String(url).endsWith('/api/spawn'));
      return JSON.parse(String((call?.[1] as RequestInit).body)) as Record<string, unknown>;
    };

    it('sends no account key when nothing is picked', async () => {
      await readyStore(app, 'dashboards');
      writeRun(runningRun());
      await post({ project: projectPath }).expect(200);
      expect(spawnBody()).not.toHaveProperty('account');
    });

    it('spawns the abort session on the picked account', async () => {
      await readyStore(app, 'dashboards', PICKED_B);
      writeRun(runningRun());
      await post({ project: projectPath }).expect(200);
      expect(spawns()).toHaveLength(1);
      expect(spawnBody()).toMatchObject({ account: ACCOUNT_B });
    });

    // A Stop must never wait for the database: ending the run on the dashboard's default account beats not ending it.
    it('still spawns it while Mongo is down, without an account', async () => {
      await readyStore(app, 'dashboards', PICKED_B);
      writeRun(runningRun());
      const res = await withMongoDown(app, () => post({ project: projectPath }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ stopRequested: true, abortSession: 'sess-abort', abortRefused: null });
      expect(spawns()).toHaveLength(1);
      expect(spawnBody()).not.toHaveProperty('account');
    });
  });
});
