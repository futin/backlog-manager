import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';
import { HttpException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { MigrationService } from '../../server/src/database/migration.service';
import { AgentsService } from '../../server/src/agents/agents.service';
import { WatchdogService } from '../../server/src/agents/watchdog.service';
import { UsageHoldService } from '../../server/src/agents/dashboards/usage-hold.service';
import { OrchestratorService } from '../../server/src/orchestrator/orchestrator.service';
import { controlFile, readPauseRequest, writePauseRequest } from '../../server/src/orchestrator/pause-control.util';
import { WatchdogConfigRepository } from '../../server/src/orchestrator/watchdog-config.repository';
import { WatchdogStateService, type WatchdogEntry } from '../../server/src/orchestrator/watchdog-state.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { HomeAccountsService } from '../../server/src/agents/dashboards/home-accounts.service';
import { ACCOUNT_A, ACCOUNT_B, accountA, accountB, accountC, accountsBody, overlayDashboard, PICKED_B } from '../helpers/accounts';
import { listenLoopback } from '../helpers/app';
import { resetStore, seedStore, withMongoDown } from '../helpers/mongo';
import { waitUntil } from '../helpers/wait-until';
import { makeProject, makeRegistry, writeRunFile } from '../helpers/store';
import { COUPLING_ROWS, rowWatchdog } from '../helpers/watchdog-coupling';
import { DEFAULT_MODEL, watchdogStoodDown } from '../../shared/agent';
import rawFixture from '../fixtures/orchestrator-run.json';
import { RUN_IN_PROGRESS_CODE } from '../../shared/types';
import type { OrchestratorRun, RunWatchdog, UsageHold, WatchdogEventKind } from '../../shared/types';

/**
 * The sweeper, end to end through a real `AppModule` — the one suite in this
 * repo that deliberately turns the watchdog ON.
 *
 * `test/helpers/env.ts` sets `BM_WATCHDOG=off` for every jest suite, because
 * the sweeper's bootstrap scan reads `orchHome()` and that is the developer's
 * REAL `~/.backlog-manager/orchestrator/` wherever `BM_ORCH_HOME` is unset
 * (`env.ts` gives it a temp default too). This suite deletes that variable in `beforeEach`
 * — but only AFTER pointing `BM_ORCH_HOME` at a fresh `mkdtempSync` directory
 * and `BM_WATCHDOG_FILE` at a path inside it. That ordering is the whole
 * safety argument: at no instant between the delete and the app being built
 * is there a live sweeper pointed at anything but this test's own temp
 * directory.
 *
 * Two structural choices worth stating up front, because every case below
 * depends on them:
 *
 *  1. **The app is built per case, not in `beforeEach`.** `app.init()` fires
 *     `onApplicationBootstrap`, which arms and takes the first tick — so
 *     WHEN the app is created relative to when a `run.json` is written is
 *     itself part of each case's setup. Most cases build the app over an
 *     EMPTY orchestrator directory, so the bootstrap tick provably does
 *     nothing (no running run → disarm → idle) and every spawn the case
 *     observes is attributable to a `tick()` the case made itself. The
 *     fake-timer cases (16, 17, 18, 20) do the opposite on purpose: they
 *     write a run first, so the bootstrap tick arms and schedules the chain
 *     they are there to measure.
 *  2. **`tick()` is driven directly for every policy case.** Fake timers
 *     are used only where the case is about SCHEDULING. A policy case that
 *     went through the timer would be testing jest's clock as much as the
 *     sweeper's rules.
 *
 * The dashboard is stubbed the same way `test/agents/agents-resume.test.ts` stubs
 * it — duplicated rather than shared, matching this repo's convention that
 * each e2e suite owns its own stub.
 */

// Same translation agents-resume.test.ts does: the fixture is plain JSON, so
// TS widens its string fields to `string` instead of the narrower literal
// unions (`RunStage`, `MergeMode`, …) the shared types declare.
const fixture = rawFixture as OrchestratorRun;

/** Beta's runId — distinct from the fixture's, so case 21 can tell the two
 *  runs apart in `watching` by id rather than by array position. */
const BETA_RUN_ID = 'run-20260831-084004';

interface Sent {
  url: string;
  init?: RequestInit;
}

interface StubOptions {
  /** What `POST /api/spawn` answers. Defaults to 200 `{ sessionId: 'sess-1' }`. */
  spawn?: { ok?: boolean; status?: number; body?: unknown };
  /** Hold every `/api/spawn` response open until `release()` is called (case 19). */
  pendingSpawn?: boolean;
  /** The dashboard's `spawnMaxPermission` ceiling. */
  ceiling?: string;
  /** Reject every fetch, health included — an unreachable dashboard (case 10). */
  reject?: boolean;
  /**
   * Reject `/api/spawn` ALONE, with this value, health and /api/configs
   * still resolving (bug-26). `reject` above never reaches `spawn()`: the
   * gate refuses on the health probe first, so it proves nothing about what
   * the seam inside `spawn()` does with a rejection.
   */
  spawnReject?: unknown;
  /** What `/api/configs` lists. Defaults to both projects. */
  projects?: Array<{ dirName: string; path: string }>;
}

describe('watchdog sweeper', () => {
  let app: INestApplication | undefined;
  let projectPath: string;
  let projectPathB: string;
  let tmpRoot: string;
  let orchRoot: string;
  let configFile: string;
  let pendingConfig: unknown;
  const env = { ...process.env };
  const realFetch = global.fetch;

  function stubDashboard(opts: StubOptions = {}) {
    const sent: Sent[] = [];
    let releaseSpawn: (() => void) | undefined;
    const gate = opts.pendingSpawn
      ? new Promise<void>((resolve) => {
          releaseSpawn = resolve;
        })
      : undefined;

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      // Recorded BEFORE any awaiting, so a request that is still in flight is
      // still visible to an assertion — case 19 depends on exactly that.
      sent.push({ url, init });
      if (opts.reject) throw new Error('ECONNREFUSED');
      if (url.endsWith('/api/spawn')) {
        if (gate) await gate;
        if ('spawnReject' in opts) throw opts.spawnReject;
        const spawn = opts.spawn ?? {};
        const ok = spawn.ok ?? true;
        return {
          ok,
          status: spawn.status ?? (ok ? 200 : 429),
          json: () => Promise.resolve(spawn.body ?? { sessionId: 'sess-1' })
        } as Response;
      }
      const projects = opts.projects ?? [
        { dirName: '-abs-alpha', path: projectPath },
        { dirName: '-abs-beta', path: projectPathB }
      ];
      return {
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            url.endsWith('/api/configs')
              ? { projects: projects.map((p) => ({ ...p, name: p.dirName, lastActiveMs: 1 })) }
              : {
                  ok: true,
                  remoteAnswer: true,
                  spawnAvailable: true,
                  spawnMaxPermission: opts.ceiling ?? 'auto'
                }
          )
      } as Response;
    }) as jest.Mock;

    return {
      sent,
      spawns: () => sent.filter((s) => s.url.endsWith('/api/spawn')),
      release: () => releaseSpawn?.()
    };
  }

  /* `listen` is opt-in, and it has to be: most cases here call
     `jest.useFakeTimers()` BEFORE createApp(), and a real `listen()` awaited
     under a fake clock could never settle. Only the cases that actually hand
     this app to supertest ask for it — those run under real timers — and they
     need it for the reason `helpers/app.ts` states: without the host argument
     supertest's dial can land on another process's 127.0.0.1 socket (bug-33).
     The alternative, moving `jest.useFakeTimers()` after createApp(), is not
     available: the watchdog arms its chain during `init()`, and those cases
     exist to drive that chain from the fake clock. */
  async function createApp({ listen = false }: { listen?: boolean } = {}): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(
        makeRegistry([
          { name: 'alpha', path: projectPath },
          { name: 'beta', path: projectPathB }
        ])
      )
      .compile();
    const created = moduleRef.createNestApplication();
    // No enableShutdownHooks(): that is only for OS signals, and it would add
    // (and, on a failing case, leak) process listeners once per case. Nest's
    // `app.close()` calls onApplicationShutdown on its own, which is what
    // afterEach relies on to disarm the chain before the temp directory goes.
    await created.init();
    if (listen) await listenLoopback(created);
    app = created;
    // Connected, one import pass, then a clean `watchdog` store (the shared database remembers the previous case's saves) holding what the case seeded.
    await created.get<Connection>(getConnectionToken()).asPromise();
    await created.get(MigrationService).run();
    await resetStore(created, 'watchdog');
    await resetStore(created, 'dashboards');
    if (pendingConfig !== undefined) await seedStore(created, 'watchdog', pendingConfig);
    return created;
  }

  const svc = (): WatchdogService => app!.get(WatchdogService);

  /**
   * Advance the fake clock, then wait for the sweep that timer started to finish its Mongo read and everything after it. The sweep's reads are real socket
   * round trips that `advanceTimersByTimeAsync` (microtasks and fake timers only) never waits for, so the helper awaits the service's own in-flight tick
   * (`tick()` returns that very promise while one runs) instead of a fixed real-time sleep: a loaded run can never turn a positive assertion red, nor a
   * negative one ("no further tick ran") green because the tick had not yet reached its first read. The field is read by cast in this one place.
   */
  async function advance(ms: number): Promise<void> {
    await jest.advanceTimersByTimeAsync(ms);
    const inFlight = (): Promise<void> | null => (svc() as unknown as { inFlight: Promise<void> | null }).inFlight;
    for (let running = inFlight(); running !== null; running = inFlight()) await running;
    await jest.advanceTimersByTimeAsync(0);
  }
  const state = (): WatchdogStateService => app!.get(WatchdogStateService);
  const kinds = (kind: WatchdogEventKind) =>
    state()
      .events()
      .filter((e) => e.kind === kind);

  /** `<BM_ORCH_HOME>/<encodeURIComponent(project)>/run.json`, through `writeRunFile` (test/helpers/store.ts). */
  function writeRun(run: OrchestratorRun): void {
    writeRunFile(orchRoot, run.project, run);
  }

  /**
   * Rewind BOTH of an entry's spawn clocks by `ms` — grace's `lastSpawnAt`
   * and bug-19's `resumeSpawnAt`.
   *
   * Both, because they are two different windows over the same event and a
   * case that ages only one is testing a state the clock can never actually
   * produce: real time moves both stamps together. Cases 6, 7 and 7c used to
   * rewind `lastSpawnAt` alone, which is fine while grace is the only thing
   * holding a second spawn back and wrong the moment the resume lock (15m,
   * RUN_STALE_MS) outlives the grace window (10m by default) it sits behind —
   * see case 6b for that interaction pinned on its own.
   */
  function rewind(entry: WatchdogEntry, ms: number): void {
    if (entry.lastSpawnAt !== null) entry.lastSpawnAt = new Date(Date.parse(entry.lastSpawnAt) - ms).toISOString();
    if (entry.resumeSpawnAt !== null) {
      entry.resumeSpawnAt = new Date(Date.parse(entry.resumeSpawnAt) - ms).toISOString();
    }
  }

  /** What the case wants stored: seeded at once when the app is up, else right after the next `createApp`. */
  async function writeConfig(raw: unknown): Promise<void> {
    if (app) await seedStore(app, 'watchdog', raw);
    else pendingConfig = raw;
  }

  /** A run whose heartbeat is 20 minutes old — past RUN_STALE_MS (15m), so
   *  `runs()` reads it `fresh: false` while `status` is still `running`:
   *  design §1's "crashed run", the sweeper's only subject. */
  function crashedRun(project: string, over: Partial<OrchestratorRun> = {}): OrchestratorRun {
    return {
      ...fixture,
      project,
      status: 'running',
      updatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
      ...over
    };
  }

  function freshRun(project: string, over: Partial<OrchestratorRun> = {}): OrchestratorRun {
    return {
      ...fixture,
      project,
      status: 'running',
      updatedAt: new Date().toISOString(),
      ...over
    };
  }

  /** This suite's own run out of a runs payload — a `GET /api/orchestrator/runs`
   *  body, or the `OrchestratorService.runs()` object the endpoint serializes.
   *  Typed loosely because supertest hands back `any`; the assertions are what
   *  narrow it. */
  function runEntry(payload: { runs: Array<{ runId: string; watchdog?: RunWatchdog }> }) {
    const run = payload.runs.find((r) => r.runId === fixture.runId);
    if (run === undefined) throw new Error('the fixture run is missing from the payload');
    return run;
  }

  function spawnBody(sent: Sent): Record<string, unknown> {
    return JSON.parse(String(sent.init?.body)) as Record<string, unknown>;
  }

  beforeEach(() => {
    projectPath = makeProject('alpha', []);
    projectPathB = makeProject('beta', []);

    // A fresh, empty orchestrator home per case — deliberately NOT created,
    // so the "no run.json anywhere" case (4) is the natural starting state
    // rather than something a case has to arrange.
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-watchdog-'));
    orchRoot = join(tmpRoot, 'orchestrator');
    configFile = join(tmpRoot, 'settings', 'watchdog.json');

    process.env.BM_ORCH_HOME = orchRoot;
    process.env.BM_WATCHDOG_FILE = configFile;
    pendingConfig = undefined;
    process.env.BM_AGENTS = 'on';
    process.env.BM_AGENTS_URL = 'http://dash.test:4173';
    process.env.BM_AGENTS_TOKEN = 's3cret';

    // LAST, and only now: everything a sweeper could read is already pointed
    // at this case's own temp directory. See the suite header.
    delete process.env.BM_WATCHDOG;
  });

  afterEach(async () => {
    // The control file lives under the process-wide `BM_ORCH_CONTROL_HOME`
    // (test/helpers/env.ts), which is shared by every case in this file — and
    // a leaked STOP is not the harmless leftover a leaked pause is: the
    // sweeper reads it and would stand down in every case that followed.
    // Cleared unconditionally rather than by the cases that write one, so a
    // case added later cannot forget. Removed by hand, because no writer of
    // this server deletes an effective stop.
    rmSync(controlFile(projectPath), { force: true });
    if (app) {
      // Closed while any fake clock is still installed, so the sweeper's
      // clearTimeout() matches the setTimeout() that made the handle.
      await app.close();
      app = undefined;
    }
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.env = { ...env };
    global.fetch = realFetch;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // --- 1: the whole point of the feature ------------------------------------

  it('spawns exactly one resume for a crashed run, and records it', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    const body = spawnBody(dash.spawns()[0]);
    expect(body.prompt).toBe('/backlog-orchestrate --resume');
    expect(String(body.name).startsWith('watchdog resume ')).toBe(true);
    expect(body.permissionMode).toBe('auto');
    // #640 — a watchdog resume goes through spawnResume too, so it names the model.
    expect(body.model).toBe(DEFAULT_MODEL);

    const entry = state().entry(fixture.runId);
    expect(entry?.attempts).toBe(1);
    expect(entry?.lastSessionId).toBe('sess-1');
    expect(entry?.lastError).toBeNull();

    const spawned = kinds('spawned');
    expect(spawned).toHaveLength(1);
    expect(spawned[0].detail).toContain('1/2');
    expect(spawned[0].detail).toContain('sess-1');
  });

  // --- 2: a healthy run keeps the chain alive and spawns nothing ------------

  it('leaves a fresh running run alone, stays armed, and schedules the next tick', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(freshRun(projectPath));

    await svc().tick();

    expect(dash.spawns()).toHaveLength(0);
    expect(svc().armed).toBe(true);
    expect(state().nextTickAt).not.toBeNull();
  });

  // --- 3 & 4: nothing running → stand down ---------------------------------
  // One `idle` event, not one per tick: the event marks the TRANSITION into
  // idle, so a sweeper that sits idle for a week does not fill its own ring
  // buffer with fifty identical lines and push every real event out of it.

  it('stands down for a finished run, with exactly one idle event', async () => {
    const dash = stubDashboard();
    writeRun({ ...fixture, project: projectPath, status: 'done' });
    await createApp();

    await svc().tick();

    expect(dash.spawns()).toHaveLength(0);
    expect(svc().armed).toBe(false);
    expect(state().phase).toBe('idle');
    expect(kinds('idle')).toHaveLength(1);
  });

  // task-17: `paused` is the fifth run status and the sweeper needs no code
  // to know about it — the sweeper walks `running` runs, and a paused run is
  // not one. That is the whole reason `paused` is a status rather than a flag
  // beside `running`, and this case is what pins it: a paused run must look
  // exactly like a finished one to the sweeper, not like a crashed one it
  // should rescue. A person stopped this run; nobody is coming to restart it
  // but them.
  it('stands down for a paused run, with exactly one idle event and no spawn', async () => {
    const dash = stubDashboard();
    writeRun({ ...fixture, project: projectPath, status: 'paused' });
    await createApp();

    await svc().tick();

    expect(dash.spawns()).toHaveLength(0);
    expect(svc().armed).toBe(false);
    expect(state().phase).toBe('idle');
    expect(kinds('idle')).toHaveLength(1);
  });

  // The converse, and the one that would break if the gates were wired the
  // other way round: a pause REQUEST is not a pause. A run that crashed
  // before it ever reached a dispatch gate never saw the request, so the
  // watchdog's job is unchanged — resume it, and let the resumed session
  // decide what the request means.
  it('still resumes a crashed run that has a pause request waiting for it', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    // No explicit root: `controlHome()` reads the process-wide
    // `BM_ORCH_CONTROL_HOME` that `test/helpers/env.ts` already points at a
    // temp directory, which is the same path the server under test will read.
    writePauseRequest(projectPath, fixture);

    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    // The half this case's own comment used to only CLAIM: "let the resumed
    // session decide what the request means" is only true if the request is
    // still there for it to read. The sweeper resumes through
    // `AgentsService.resume()`, whose clear is guarded on `status ===
    // 'paused'` precisely so this path does not delete a request nothing has
    // acted on yet (design §4.4). Asserting the spawn count alone left that
    // guard unpinned — and it shipped inverted on this branch's first cut.
    expect(readPauseRequest(projectPath)).not.toBeNull();
  });

  it('stands down when there is no run file at all, with exactly one idle event', async () => {
    const dash = stubDashboard();
    await createApp();

    await svc().tick();

    expect(dash.spawns()).toHaveLength(0);
    expect(svc().armed).toBe(false);
    expect(state().phase).toBe('idle');
    expect(kinds('idle')).toHaveLength(1);
  });

  // --- 5: grace, not the in-flight guard ------------------------------------
  // The first tick is AWAITED before the second is made, so the in-flight
  // dedup (case 19) is provably not what produces the single spawn here —
  // grace is. Called without awaiting, this case would be a duplicate of 19.

  it('does not spawn twice back to back — grace holds the second tick off', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();
    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    expect(state().entry(fixture.runId)?.attempts).toBe(1);
  });

  // --- 6: past grace, the second attempt lands ------------------------------

  it('spawns a second resume once grace has elapsed', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();
    const entry = state().entry(fixture.runId)!;
    // Sixteen minutes, not eleven: past grace AND past the resume lock, which
    // is what "the second attempt lands" actually requires now (case 6b is the
    // eleven-minute state, pinned on its own).
    rewind(entry, 16 * 60 * 1000);

    await svc().tick();

    expect(dash.spawns()).toHaveLength(2);
    expect(state().entry(fixture.runId)?.attempts).toBe(2);
  });

  // --- 6b (bug-19): past grace but inside the resume lock -------------------
  // The documented consequence of the lock being RUN_STALE_MS (15m) while
  // grace defaults to 10m: a sweeper retry at t+11m is REFUSED, because the
  // resume session it spawned at t+0 is still alive by this app's own
  // definition of alive. That is correct — a second `--resume` into a run
  // somebody is already resuming is the whole bug — and it delays attempt 2,
  // so it is pinned here rather than left to be discovered and "fixed" by
  // shortening the lock. Since #268 the refusal is silent and uncounted. Attempt 2 lands near t+20m instead: the
  // refusal re-stamps grace, so the next tick past the lock is the one that
  // spawns.

  it('is refused past grace but inside the resume lock, and spawns once the lock expires', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();
    const entry = state().entry(fixture.runId)!;
    rewind(entry, 11 * 60 * 1000);

    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    expect(entry.attempts).toBe(1);
    // #268 — the lock's refusal is "not yet", not a failure: the session the
    // sweeper spawned itself is what holds the lock, so counting it would
    // spend the refusal ceiling on the sweeper's own previous success.
    expect(kinds('failed')).toHaveLength(0);
    expect(entry.consecutiveFailures).toBe(0);

    // The refusal re-stamped grace (a refused spawn is still an attempt by
    // design §1's definition), so both clocks have to move for the retry.
    rewind(entry, 16 * 60 * 1000);
    await svc().tick();

    expect(dash.spawns()).toHaveLength(2);
    expect(entry.attempts).toBe(2);
  });

  // --- 6c (#268): grace at its 5-minute floor never stalls on its own lock ---
  // With graceMs 300000 and the default cap of 2, the retries at t+5m and
  // t+10m both land inside the 15-minute resume lock the t+0 spawn took. They
  // used to count as two consecutive failures, so the run stood down as
  // "stalled — resume refused 2× in a row" after ONE real attempt. The lock
  // refusal now carries `RESUME_LOCKED_CODE` and the sweeper does not count it,
  // so the second real spawn lands once the lock lapses.

  it('does not stand a run down on refusals from its own resume lock when grace is shorter than the lock', async () => {
    const dash = stubDashboard();
    await writeConfig({ graceMs: 300_000 });
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();
    const entry = state().entry(fixture.runId)!;
    expect(dash.spawns()).toHaveLength(1);

    // t+5m and t+10m: each past grace, each inside the lock.
    rewind(entry, 5 * 60 * 1000 + 1000);
    await svc().tick();
    rewind(entry, 5 * 60 * 1000 + 1000);
    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    expect(entry.consecutiveFailures).toBe(0);
    expect(kinds('failed')).toHaveLength(0);
    expect(kinds('stalled')).toHaveLength(0);

    // t+15m: past grace again and past the lock, so the second real attempt lands.
    rewind(entry, 5 * 60 * 1000 + 1000);
    await svc().tick();

    expect(dash.spawns()).toHaveLength(2);
    expect(entry.attempts).toBe(2);
    expect(kinds('stalled')).toHaveLength(0);
  });

  // --- 7: the cap, and the once-only exhausted line -------------------------

  it('stops at maxAttempts, logging exhausted exactly once however many ticks follow', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();
    const entry = state().entry(fixture.runId)!;
    rewind(entry, 16 * 60 * 1000);
    await svc().tick();
    rewind(entry, 16 * 60 * 1000);

    await svc().tick();

    expect(dash.spawns()).toHaveLength(2);
    expect(state().entry(fixture.runId)?.exhaustedLogged).toBe(true);
    expect(kinds('exhausted')).toHaveLength(1);

    await svc().tick();
    expect(kinds('exhausted')).toHaveLength(1);
    expect(dash.spawns()).toHaveLength(2);
  });

  // --- 7b: exhausted is decided BEFORE grace --------------------------------
  // Not one of the brief's 22 rows, and added because the ordering of design
  // §2.2's steps 3 and 4 is otherwise unpinned: with grace checked first, a
  // run that just used its LAST attempt would sit un-`exhausted` for the
  // whole grace window, and the strip's Resume button — which renders on
  // `exhausted` — would appear ten minutes after the sweeper had already
  // given up. Making a person wait to be told nobody is coming is exactly
  // what this feature exists to stop.

  it('marks a run exhausted on the next tick even while grace is still running', async () => {
    const dash = stubDashboard();
    await writeConfig({ maxAttempts: 1 });
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();
    expect(state().entry(fixture.runId)?.attempts).toBe(1);

    // No lastSpawnAt rewind: this second tick is squarely inside graceMs.
    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    expect(state().entry(fixture.runId)?.exhaustedLogged).toBe(true);
    expect(kinds('exhausted')).toHaveLength(1);
  });

  // --- 7c: the cap is DERIVED, so raising it un-exhausts the run ------------
  //
  // The whole-branch review's Critical, end to end through the two surfaces a
  // person actually uses. `exhausted` used to be a flag written `true` once
  // and never cleared, while the sweeper's own stand-down re-derived
  // `attempts >= maxAttempts` from a config it reads fresh every tick. So the
  // operator who read "exhausted after 1 — resume by hand" on the strip and
  // did the obvious thing that sentence invites — raised "Give up after" in
  // Settings — restarted the sweeper while the payload went on reporting
  // `exhausted: true`, which is what keeps the strip's Resume control
  // rendered. A click there and the sweeper's next spawn are then both live
  // `--resume` sessions against one `run.json`.
  //
  // Both halves are asserted, because either alone would let the defect back:
  // the second spawn proves the sweeper moved, and the payload's own
  // `exhausted: false` proves the board moved with it.

  it('resumes again, and reports exhausted: false, once maxAttempts is raised past the attempts spent', async () => {
    const dash = stubDashboard();
    await writeConfig({ maxAttempts: 1 });
    await createApp({ listen: true }); // hands this app to supertest below
    writeRun(crashedRun(projectPath));

    await svc().tick();
    await svc().tick();
    expect(dash.spawns()).toHaveLength(1);
    expect(kinds('exhausted')).toHaveLength(1);

    const before = await request(app!.getHttpServer()).get('/api/orchestrator/runs').expect(200);
    expect(runEntry(before.body).watchdog).toMatchObject({ attempts: 1, maxAttempts: 1, exhausted: true });

    // The Settings save. Written straight to the file rather than through
    // `POST /api/agents/watchdog/config` on purpose: that route also kicks a
    // tick of its own, and this case is about what the NEXT tick derives, not
    // about the route's arming behaviour (which has its own case in
    // test/watchdog/watchdog-routes.test.ts).
    await writeConfig({ maxAttempts: 3 });
    // Past grace AND past bug-19's resume lock — otherwise step 4, or the
    // lock inside `resume()` itself, would hold the spawn back for a reason
    // that has nothing to do with the cap, and this case would pass while
    // proving nothing.
    rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);

    await svc().tick();

    expect(dash.spawns()).toHaveLength(2);
    const after = await request(app!.getHttpServer()).get('/api/orchestrator/runs').expect(200);
    expect(runEntry(after.body).watchdog).toMatchObject({ attempts: 2, maxAttempts: 3, exhausted: false });
  });

  // --- 7d: the sweeper half of the Resume coupling --------------------------
  //
  // Driven from `COUPLING_ROWS` (test/helpers/watchdog-coupling.ts), the same
  // table `test/watchdog/watchdog-coupling.test.tsx` drives the client's half from.
  // Together the two suites assert the one rule that keeps a board click
  // and a sweep from both spawning `--resume` into one run: **the board offers
  // a hand resume exactly when this sweeper declines to spawn one.** Neither
  // suite can hold both halves — one needs a real Nest app, and the other
  // needed jsdom until task-37 deleted the control it rendered (that file's
  // own header has where the rendering half went) — so the table is what
  // joins them, and the row's own `standsDown`
  // literal is what keeps `watchdogStoodDown` from being broken into a
  // constant that both halves would then agree with.
  //
  // Each row asserts the wire record FIRST (what the board would be handed at
  // that moment) and only then ticks, so the spawn count is compared against
  // the same state the board was reading rather than the state the tick left
  // behind.

  it.each(COUPLING_ROWS)('$name: the sweeper stands down iff the strip offers Resume', async (row) => {
    const dash = stubDashboard();
    await writeConfig({ enabled: row.configEnabled, maxAttempts: row.maxAttempts });
    await createApp();
    writeRun(crashedRun(projectPath));
    // Attempts are set directly rather than spent through real spawns: the
    // row is a STATE, and driving it through N ticks would also drag grace,
    // event counts and the dashboard stub's own call log into a case that is
    // about one comparison. `lastSpawnAt` stays null, so grace never fires
    // and the only thing that can withhold a spawn here is the rule under
    // test.
    if (row.attempts > 0 || row.consecutiveFailures > 0) {
      const seeded = state().upsert(fixture.runId, projectPath);
      seeded.attempts = row.attempts;
      seeded.consecutiveFailures = row.consecutiveFailures;
    }

    // Read straight off `OrchestratorService.runs()` — the object the
    // endpoint serializes — rather than over HTTP, deliberately: the
    // controller's own `observe()` would arm the sweeper and kick an
    // UNAWAITED tick, putting a second, racing sweep inside a case whose
    // whole subject is what one tick does. The endpoint's serialization of
    // this same annotation is covered end to end by case 7c and by
    // test/orchestrator/orchestrator-runs.test.ts.
    const watchdog = runEntry(app!.get(OrchestratorService).runs(await app!.get(WatchdogConfigRepository).read())).watchdog;
    expect(watchdog).toEqual(rowWatchdog(row));
    expect(watchdogStoodDown(watchdog!)).toBe(row.standsDown);

    await svc().tick();

    expect(dash.spawns()).toHaveLength(row.standsDown ? 0 : 1);
  });

  // --- 7e (bug-35): a refusal that can never clear on its own ---------------
  //
  // The defect end to end, driven through the real refusal path rather than a
  // stubbed service: the dashboard answers `/api/spawn` with a 409, which
  // `AgentsService.resume()` relays as an `HttpException` and `spawn()`'s
  // catch turns into a `failed` event. Not one of those refusals starts a
  // session, so `attempts` never moves — and until this fix that made
  // `watchdogExhausted` permanently false and the sweeper's only exit
  // unreachable. Observed in the field as 17 identical `failed` lines over
  // 5h20m, a third of the event ring, while the crashed run sat unresumed.
  //
  // The red proof here is the CALL COUNT taken from the dashboard stub, not
  // the event log: today's code makes one spawn call per tick forever, so an
  // assertion that only counted events would go green the moment the log
  // stopped growing, for a sweeper still hammering the dashboard.

  it('stops asking after maxAttempts refusals in a row, and resumes again once the cap is raised', async () => {
    const dash = stubDashboard({ spawn: { ok: false, status: 409, body: { error: 'remote answers are off in the dashboard' } } });
    await writeConfig({ maxAttempts: 3 });
    await createApp();
    writeRun(crashedRun(projectPath));

    for (let i = 0; i < 3; i++) {
      await svc().tick();
      // Past grace AND past bug-19's resume lock, so the only thing that can
      // withhold the next spawn is the rule under test.
      rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);
    }

    const entry = state().entry(fixture.runId)!;
    expect(entry.consecutiveFailures).toBe(3);
    // The counter the cap used to be read from, untouched by every one of
    // those refusals — which is the bug in one assertion.
    expect(entry.attempts).toBe(0);
    expect(dash.spawns()).toHaveLength(3);
    // Nothing is logged yet, and that is the same shape exhaustion has: the
    // ceiling is REACHED by the third refusal and DETECTED by the tick after
    // it, because the stand-down branch runs before the spawn, not after.
    expect(kinds('stalled')).toHaveLength(0);

    // The tick that detects it: one `stalled` line, and no fourth call.
    await svc().tick();
    rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);

    expect(dash.spawns()).toHaveLength(3);
    expect(kinds('stalled')).toHaveLength(1);
    expect(kinds('stalled')[0].detail).toContain('resume refused 3× in a row');
    // Never reported as exhaustion — `attempts` is 0, so "exhausted after 0
    // attempts" would be the line, which is true and tells a reader nothing.
    expect(kinds('exhausted')).toHaveLength(0);

    // Two further ticks: still no call, no fourth `failed` line, and still
    // exactly one `stalled` — the once-per-condition guard holding.
    await svc().tick();
    rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);
    await svc().tick();

    expect(dash.spawns()).toHaveLength(3);
    expect(kinds('failed')).toHaveLength(3);
    expect(kinds('stalled')).toHaveLength(1);

    // The re-entry a person is invited to: raise "Give up after", and the run
    // is tried again through the same path an exhausted one re-enters by.
    await writeConfig({ maxAttempts: 4 });
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/spawn')) return { ok: true, status: 200, json: () => Promise.resolve({ sessionId: 'sess-ok' }) } as Response;
      return {
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            url.endsWith('/api/configs')
              ? { projects: [{ dirName: '-abs-alpha', path: projectPath, name: '-abs-alpha', lastActiveMs: 1 }] }
              : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' }
          )
      } as Response;
    }) as jest.Mock;
    rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);

    await svc().tick();

    const after = state().entry(fixture.runId)!;
    expect(after.attempts).toBe(1);
    // Cleared by the spawn that finally started a session: the refusals are
    // over, and the next one to arrive is the first of a new run of them.
    expect(after.consecutiveFailures).toBe(0);
    expect(kinds('spawned')).toHaveLength(1);
  });

  // --- 7f (bug-35): the two events that prove the refusal has cleared -------
  //
  // A person clicking the control this stand-down exists to reveal must not
  // have to click it twice, and a run that comes back on its own must not
  // carry a ceiling into its next crash.

  it('clears the refusal count when the run recovers, and when a person resumes from the board', async () => {
    const dash = stubDashboard({ spawn: { ok: false, status: 409, body: { error: 'remote answers are off in the dashboard' } } });
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();
    rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);
    await svc().tick();
    expect(state().entry(fixture.runId)?.consecutiveFailures).toBe(2);
    expect(dash.spawns()).toHaveLength(2);

    // The run heartbeats again. `recovered` is logged only after a spawn that
    // started a session, and none of these refusals did — so this asserts
    // the counter is cleared on the branch itself, not on the event.
    writeRun(freshRun(projectPath));
    await svc().tick();
    expect(state().entry(fixture.runId)?.consecutiveFailures).toBe(0);

    // And the hand resume: crash it again, refuse once more, then record a
    // board resume the way `AgentsController.resume` does.
    writeRun(crashedRun(projectPath));
    rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);
    await svc().tick();
    expect(state().entry(fixture.runId)?.consecutiveFailures).toBe(1);

    svc().noteBoardResume(projectPath, 'sess-by-hand');

    expect(state().entry(fixture.runId)?.consecutiveFailures).toBe(0);
  });

  /**
   * bug-39's leg of the same table, and the reason it is a SECOND pass over
   * `COUPLING_ROWS` rather than a `stopRequested` column on each row: the
   * answer under a stop does not vary by row. A column would be the literal
   * `true` on every row, beside verdicts that differ, which reads as data
   * and is really one rule — so the rule is stated once, here, and swept over
   * every row to prove it holds even for the rows where the sweeper would
   * otherwise spawn.
   *
   * `stopRequested` is deliberately not an input to `watchdogStoodDown`: that
   * predicate being TRUE is what makes the board OFFER a Resume, so a stop
   * expressed through it would light the button up on exactly the runs a
   * person just stopped. Both sides read the one payload field instead, which
   * is what `test/watchdog/watchdog-coupling.test.tsx`'s own stop leg pins on the
   * client.
   */
  it.each(COUPLING_ROWS)('$name: a stop request stands the sweeper down whatever the row says', async (row) => {
    const dash = stubDashboard();
    await writeConfig({ enabled: row.configEnabled, maxAttempts: row.maxAttempts });
    await createApp();
    const run = crashedRun(projectPath);
    writeRun(run);
    if (row.attempts > 0 || row.consecutiveFailures > 0) {
      const seeded = state().upsert(fixture.runId, projectPath);
      seeded.attempts = row.attempts;
      seeded.consecutiveFailures = row.consecutiveFailures;
    }
    // Written through the server's own writer, against this run's id and
    // stamped now — the two clauses the predicate checks — so the case cannot
    // pass on a request the tool would have judged ineffective.
    writePauseRequest(projectPath, run, new Date(), undefined, 'stop');

    expect(app!.get(OrchestratorService).runs().runs[0].stopRequested).toBe(true);

    await svc().tick();

    expect(dash.spawns()).toHaveLength(0);
    // The `stopped` event, not the spawn count alone, is what pins THIS
    // layer. A stop is refused twice by design — the sweeper returns early
    // here, and `AgentsService.resume()` refuses a stopped run underneath it
    // — so a spawn count of zero is satisfied by the second layer on its own
    // and would stay green with this branch deleted. The event only exists if
    // the sweeper made the decision itself.
    expect(kinds('stopped')).toHaveLength(1);
    expect(kinds('failed')).toHaveLength(0);
  });

  /**
   * The `stopped` line is logged once per CONDITION, not once per tick — the
   * shape `disabled` and `exhausted` already use, and for the identical
   * reason: the event log is a ring buffer and cannot answer "did I already
   * say this" once fifty other events have pushed the line out.
   */
  it('logs stopped once across several ticks, and spawns again once the control file is gone', async () => {
    const dash = stubDashboard();
    await createApp();
    const run = crashedRun(projectPath);
    writeRun(run);
    writePauseRequest(projectPath, run, new Date(), undefined, 'stop');

    await svc().tick();
    await svc().tick();
    await svc().tick();

    expect(dash.spawns()).toHaveLength(0);
    expect(kinds('stopped')).toHaveLength(1);
    expect(kinds('stopped')[0].detail).toMatch(/stop was requested/);

    // Removed by hand (the server offers no way to withdraw a stop): the
    // control file is the whole of the fact, so deleting it returns the run to an ordinary crashed one and the very next tick
    // resumes it. Nothing about the stop is remembered — `stoppedLogged`
    // guards a log line, not a verdict.
    rmSync(controlFile(projectPath), { force: true });
    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
  });

  // --- 8: a rejected spawn starts grace but burns no attempt ----------------

  it('records a rejected spawn without counting it against the cap', async () => {
    const dash = stubDashboard({ spawn: { ok: false, status: 429, body: { error: 'busy' } } });
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();

    const entry = state().entry(fixture.runId);
    expect(entry?.attempts).toBe(0);
    expect(entry?.lastError).toBe('busy');
    expect(entry?.lastSpawnAt).not.toBeNull();

    const failed = kinds('failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].detail).toContain('busy');
    expect(failed[0].detail).toContain('the attempt cap is untouched');
  });

  // --- 8b (bug-26): the sweeper reads the seam's wording, not `fetch failed`
  // This is the case that proves the catch belongs inside AgentsService and
  // not in a Nest exception filter: the sweeper reaches resume() in-process,
  // over no HTTP at all, so a filter would never run on this path and this
  // Activity line would still read the bare `fetch failed` for the exact
  // outage a reader opened the Watchdog console to understand. Without this
  // case, that argument is prose nothing enforces.

  it('records the connection detail, not "fetch failed", when the resume spawn is refused', async () => {
    const dash = stubDashboard({
      spawnReject: Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:4173' }
      })
    });
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    const entry = state().entry(fixture.runId);
    // A spawn that never reached the dashboard is not an attempt spent — the
    // same rule case 8 above pins for a REJECTED spawn, restated for one
    // that never got an answer at all.
    expect(entry?.attempts).toBe(0);
    expect(entry?.lastError).toContain('ECONNREFUSED');
    expect(entry?.lastError).not.toBe('fetch failed');

    const failed = kinds('failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].detail).toContain('ECONNREFUSED');
    expect(failed[0].detail).toContain('the attempt cap is untouched');
  });

  // --- 9: grace covers failures too -----------------------------------------
  // "A dashboard that is down for a day must not burn the cap, and a spawn
  // that failed must not be retried every tick" (design §2.2).

  it('does not retry a failed spawn on the very next tick', async () => {
    const dash = stubDashboard({ spawn: { ok: false, status: 429, body: { error: 'busy' } } });
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();
    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    expect(state().entry(fixture.runId)?.attempts).toBe(0);
  });

  // --- 9b (bug-19): the resume lock refuses the sweeper too -----------------
  // The lock lives in `AgentsService.resume()`, the one method both origins
  // share, so the sweeper obeys it without a second expression of it here.
  // What that refusal must NOT do is spend an attempt: a refused spawn started
  // no session, the same split cases 8 and 9 above already pin for a rejected
  // one. Since #268 it does not count as a refusal either (`RESUME_LOCKED_CODE`):
  // a resume is on its way, so this is "not yet", not a failure. `lastSpawnAt` is re-stamped regardless, so the sweeper backs off for
  // a grace window rather than asking again every tick while the resume it was
  // refused for is still on its way.
  //
  // `lastSpawnAt` is left null in the setup on purpose: a real board resume
  // stamps grace as well (`noteBoardResume`), which would refuse this tick one
  // step earlier and prove nothing about the lock.

  it('spends no attempt and counts no failure when a resume is already in flight', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    const entry = state().upsert(fixture.runId, projectPath);
    entry.resumeSpawnAt = new Date().toISOString();

    await svc().tick();

    expect(dash.spawns()).toHaveLength(0);
    expect(entry.attempts).toBe(0);
    expect(entry.lastSpawnAt).not.toBeNull();
    // #268 — a lock refusal is "not yet": no `failed` line, and the refusal
    // ceiling is untouched, because nothing failed — a resume is on its way.
    expect(entry.consecutiveFailures).toBe(0);
    expect(entry.lastError).toBeNull();
    expect(kinds('failed')).toHaveLength(0);
  });

  // --- 9c (bug-19, review round 1): a sweep must not drop the resume lock ---
  // `sweep()` prunes every entry whose run is not `running`, and a PAUSED run
  // never is — so any tick, including one armed by a completely different
  // project, used to delete the whole entry and with it `resumeSpawnAt`. The
  // next Resume click then spawned a second session into a run that was
  // already being resumed, which is the exact failure layer 2 exists to
  // prevent. Crashed runs were never exposed (a crashed run IS `running`), so
  // this is the paused path specifically.

  it('keeps the resume lock across a sweep that prunes the run it belongs to', async () => {
    const dash = stubDashboard();
    await createApp({ listen: true }); // hands this app to supertest below
    writeRun({ ...fixture, project: projectPath, status: 'paused', updatedAt: new Date().toISOString() });

    await request(app!.getHttpServer()).post('/api/agents/resume').send({ project: projectPath }).expect(201);
    expect(dash.spawns()).toHaveLength(1);

    // The tick that used to wipe it: a paused run is not `running`, so it is
    // not in `keep`.
    await svc().tick();
    expect(state().entry(fixture.runId)?.resumeSpawnAt).not.toBeNull();

    await request(app!.getHttpServer()).post('/api/agents/resume').send({ project: projectPath }).expect(409);
    expect(dash.spawns()).toHaveLength(1);

    // The retention is "still resumable", not "forever": the moment that run
    // genuinely ends, its entry is pruned on the next tick exactly as it
    // always has been (the case below pins the same thing for a run that
    // recovered and finished).
    writeRun({ ...fixture, project: projectPath, status: 'done', updatedAt: new Date().toISOString() });
    await svc().tick();
    expect(state().entry(fixture.runId)).toBeUndefined();
  });

  // --- 10: the gate refusing is a failure, recorded the same way ------------

  it("records the gate's own wording when the dashboard is unreachable", async () => {
    const dash = stubDashboard({ reject: true });
    await createApp();
    writeRun(crashedRun(projectPath));

    await svc().tick();

    expect(dash.spawns()).toHaveLength(0);
    const entry = state().entry(fixture.runId);
    expect(entry?.attempts).toBe(0);
    expect(entry?.lastError).toContain('unreachable');
    expect(kinds('failed')).toHaveLength(1);
  });

  // --- 11: BM_AGENTS off — nothing on this server can spawn -----------------

  it('reports phase off with the BM_AGENTS reason and makes no call of any kind', async () => {
    delete process.env.BM_AGENTS;
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    svc().arm();
    await svc().tick();

    expect(state().phase).toBe('off');
    expect(state().reason).toBe('BM_AGENTS off');
    expect(dash.sent).toHaveLength(0);
    expect(svc().armed).toBe(false);
  });

  // --- 12: BM_WATCHDOG=off — the operator's kill switch ---------------------
  // `arm()` still SAYS what it is doing (phase + reason are what the Settings
  // State row reads); "no-op" means no timer and no tick, which is what the
  // `runs()` spy proves.

  it('reports phase off with the BM_WATCHDOG reason, and arms nothing', async () => {
    process.env.BM_WATCHDOG = 'off';
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    const runsSpy = jest.spyOn(OrchestratorService.prototype, 'runs');
    svc().arm();

    expect(state().phase).toBe('off');
    expect(state().reason).toBe('BM_WATCHDOG off');
    expect(svc().armed).toBe(false);
    expect(runsSpy).not.toHaveBeenCalled();
    expect(dash.sent).toHaveLength(0);
  });

  // --- 13: the Settings toggle — watch, report, never spawn -----------------

  it('keeps watching but never spawns while the config toggle is off', async () => {
    const dash = stubDashboard();
    await writeConfig({ enabled: false });
    await createApp({ listen: true }); // hands this app to supertest below
    writeRun(crashedRun(projectPath));

    await svc().tick();
    await svc().tick();
    await svc().tick();

    expect(state().phase).toBe('armed');
    expect(dash.sent).toHaveLength(0);
    expect(kinds('disabled')).toHaveLength(1);

    const res = await request(app!.getHttpServer()).get('/api/orchestrator/runs').expect(200);
    const run = res.body.runs.find((r: { runId: string }) => r.runId === fixture.runId);
    expect(run.watchdog.enabled).toBe(false);
  });

  // --- 14 & 15: the run comes back, then finishes ---------------------------

  it('logs recovered once when a spawned-at run starts heartbeating again', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    await svc().tick();
    expect(dash.spawns()).toHaveLength(1);

    writeRun(freshRun(projectPath));
    await svc().tick();

    expect(kinds('recovered')).toHaveLength(1);
    expect(dash.spawns()).toHaveLength(1);
    expect(state().entry(fixture.runId)).toBeDefined();
  });

  // --- 14b (#878): one crash's bookkeeping ends with that crash --------------

  it('logs recovered once per resume that worked: two for crash, resume, fresh twice over, however many fresh sweeps follow', async () => {
    const dash = stubDashboard();
    await writeConfig({ maxAttempts: 3 });
    await createApp();
    writeRun(crashedRun(projectPath));
    await svc().tick();
    writeRun(freshRun(projectPath));
    for (let i = 0; i < 10; i += 1) await svc().tick();
    expect(kinds('recovered')).toHaveLength(1);

    writeRun(crashedRun(projectPath));
    rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);
    await svc().tick();
    expect(dash.spawns()).toHaveLength(2);
    writeRun(freshRun(projectPath));
    await svc().tick();

    expect(kinds('recovered')).toHaveLength(2);
  });

  it('a fresh run ends everything that belongs to the crash, and nothing else on the entry', async () => {
    stubDashboard();
    await createApp();
    writeRun(freshRun(projectPath));
    const at = '2026-01-01T00:00:00.000Z';
    // Every member set, by a typed literal: a field added to `WatchdogEntry` later does not compile here until somebody decides below whether it outlives a
    // crash, and one that is reset nowhere fails the whole-object comparison.
    const seeded: WatchdogEntry = {
      runId: fixture.runId,
      project: projectPath,
      attempts: 1,
      lastSpawnAt: at,
      resumeSpawnAt: at,
      consecutiveFailures: 1,
      lastSessionId: 'sess-1',
      lastError: 'refused',
      awaitingRecovery: true,
      exhaustedLogged: true,
      stalledLogged: true,
      disabledLogged: true,
      stoppedLogged: true,
      heldLogged: true,
      heldResumePending: true
    };
    Object.assign(state().upsert(fixture.runId, projectPath), seeded);

    await svc().tick();

    expect(state().entry(fixture.runId)).toEqual({
      runId: fixture.runId,
      project: projectPath,
      // The cap is per run, and the two clocks answer for the last spawn, whatever became of it.
      attempts: 1,
      lastSpawnAt: at,
      resumeSpawnAt: at,
      lastSessionId: 'sess-1',
      // Over with the crash.
      consecutiveFailures: 0,
      lastError: null,
      awaitingRecovery: false,
      heldLogged: false,
      heldResumePending: false,
      // Over because this sweep reads the switch as on, not because of the heartbeat.
      disabledLogged: false,
      // Conditions a heartbeat does not end: the cap is still spent, the stop still asked for. `stalledLogged` is cleared by the ladder,
      // on the first crashed sweep that is not standing down.
      exhaustedLogged: true,
      stalledLogged: true,
      stoppedLogged: true
    });
  });

  // --- 13b (#878): the disabled line is once per switch-off, not per run -----

  it('logs disabled again after off, on, off with a crashed run, and once across three sweeps while off', async () => {
    stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));

    await writeConfig({ enabled: false });
    for (let i = 0; i < 3; i += 1) await svc().tick();
    expect(kinds('disabled')).toHaveLength(1);
    await writeConfig({ enabled: true });
    await svc().tick();
    await writeConfig({ enabled: false });
    await svc().tick();

    expect(kinds('disabled')).toHaveLength(2);
  });

  it('logs disabled again after off, on, off for a run that is exhausted', async () => {
    stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    state().upsert(fixture.runId, projectPath).attempts = 2;

    await writeConfig({ enabled: false });
    await svc().tick();
    await writeConfig({ enabled: true });
    await svc().tick();
    expect(kinds('exhausted')).toHaveLength(1);
    await writeConfig({ enabled: false });
    await svc().tick();

    expect(kinds('disabled')).toHaveLength(2);
  });

  it.each([
    ['fresh', () => freshRun(projectPath)],
    ['paused', () => crashedRun(projectPath, { status: 'paused' })]
  ])('logs disabled again when the switch was on only while the run was %s', async (_state, between) => {
    stubDashboard();
    await createApp();

    await writeConfig({ enabled: false });
    writeRun(crashedRun(projectPath));
    await svc().tick();
    expect(kinds('disabled')).toHaveLength(1);
    // Still off: coming back is not a switch-on, so the same outage of the watchdog stays one line.
    writeRun(between());
    await svc().tick();
    writeRun(crashedRun(projectPath));
    await svc().tick();
    expect(kinds('disabled')).toHaveLength(1);

    writeRun(between());
    await writeConfig({ enabled: true });
    await svc().tick();
    await writeConfig({ enabled: false });
    await svc().tick();
    writeRun(crashedRun(projectPath));
    await svc().tick();

    expect(kinds('disabled')).toHaveLength(2);
  });

  // --- 9d (#878): the run came back between the sweep's read and its spawn ---

  it('counts no failure and logs nothing when the run is fresh again by the time of the resume (RUN_IN_PROGRESS_CODE)', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    // The hold read sits between the sweep's one `runs()` read and the resume, which is exactly the window: the run heartbeats inside it.
    jest.spyOn(app!.get(UsageHoldService), 'current').mockImplementation(async () => {
      writeRun(freshRun(projectPath));
      return { hold: null, meter: { hold: null, fetchedAtMs: null } };
    });
    const resume = jest.spyOn(app!.get(AgentsService), 'resume');

    await svc().tick();

    // The refusal is the real one, so this case follows the code `resume()` throws.
    expect(resume).toHaveBeenCalledTimes(1);
    const refusal = (await resume.mock.results[0].value.catch((e: unknown) => e)) as HttpException;
    expect(refusal.getResponse()).toMatchObject({ code: RUN_IN_PROGRESS_CODE });
    expect(dash.spawns()).toHaveLength(0);
    const entry = state().entry(fixture.runId)!;
    expect(entry).toMatchObject({ attempts: 0, consecutiveFailures: 0, lastError: null });
    expect(kinds('failed')).toHaveLength(0);
  });

  it('still counts a 409 that carries no code', async () => {
    stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    jest.spyOn(app!.get(AgentsService), 'resume').mockRejectedValue(new HttpException({ error: 'refused' }, 409));

    await svc().tick();

    expect(state().entry(fixture.runId)).toMatchObject({ attempts: 0, consecutiveFailures: 1, lastError: 'refused' });
    expect(kinds('failed')).toHaveLength(1);
  });

  it('prunes the entry and goes idle once the recovered run finishes', async () => {
    stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    await svc().tick();
    writeRun(freshRun(projectPath));
    await svc().tick();

    writeRun({ ...freshRun(projectPath), status: 'done' });
    await svc().tick();

    expect(state().entry(fixture.runId)).toBeUndefined();
    expect(state().phase).toBe('idle');
  });

  // --- 16: the chain reschedules itself -------------------------------------
  // Measured with a spy on OrchestratorService.prototype.runs rather than by
  // counting readFileSync: a spy is deterministic, where an fs counter would
  // couple the assertion to how many files this case's temp directory happens
  // to hold.

  it('reschedules itself: a tick runs again one tickMs later', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'hrtime', 'performance', 'queueMicrotask'] });
    stubDashboard();
    writeRun(freshRun(projectPath));
    await createApp();

    const runsSpy = jest.spyOn(OrchestratorService.prototype, 'runs');
    await advance(60_000);

    expect(runsSpy).toHaveBeenCalled();
  });

  // --- 17: a config change between ticks is honoured ------------------------
  // The pending timer keeps the interval it was SCHEDULED with — a setTimeout
  // chain reads its interval when it schedules, not when it fires — so the
  // new 30s cadence starts from the next tick, not from the write.

  it('honours a tickMs written between ticks, from the next tick onwards', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'hrtime', 'performance', 'queueMicrotask'] });
    stubDashboard();
    writeRun(freshRun(projectPath));
    await createApp();

    await writeConfig({ tickMs: 30_000 });
    const runsSpy = jest.spyOn(OrchestratorService.prototype, 'runs');

    await advance(30_000);
    expect(runsSpy).not.toHaveBeenCalled();

    await advance(30_000);
    expect(runsSpy).toHaveBeenCalledTimes(1);

    await advance(30_000);
    expect(runsSpy).toHaveBeenCalledTimes(2);
  });

  // --- 18: arm() is idempotent ----------------------------------------------

  it('arms once however many times arm() is called', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'hrtime', 'performance', 'queueMicrotask'] });
    stubDashboard();
    writeRun(freshRun(projectPath));
    await createApp();

    const runsSpy = jest.spyOn(OrchestratorService.prototype, 'runs');
    svc().arm();
    svc().arm();
    await Promise.resolve();

    expect(jest.getTimerCount()).toBe(1);
    expect(runsSpy).not.toHaveBeenCalled();
    expect(kinds('armed')).toHaveLength(1);
    expect(svc().armed).toBe(true);
  });

  // --- 19: two ticks can never overlap --------------------------------------

  it('returns the in-flight promise rather than starting a second tick', async () => {
    const dash = stubDashboard({ pendingSpawn: true });
    await createApp();
    writeRun(crashedRun(projectPath));

    const first = svc().tick();
    const second = svc().tick();
    expect(second).toBe(first);

    dash.release();
    await first;

    expect(dash.spawns()).toHaveLength(1);
  });

  // --- 20: shutdown stops the chain dead ------------------------------------

  it('disarms on shutdown and fires no further tick', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'hrtime', 'performance', 'queueMicrotask'] });
    stubDashboard();
    writeRun(freshRun(projectPath));
    await createApp();
    expect(svc().armed).toBe(true);

    svc().onApplicationShutdown();
    expect(svc().armed).toBe(false);

    const runsSpy = jest.spyOn(OrchestratorService.prototype, 'runs');
    await advance(120_000);
    expect(runsSpy).not.toHaveBeenCalled();
  });

  // --- 20b: shutdown mid-await must not let the tick reschedule itself -----
  //
  // Case 20 only pins the EASY half of the shutdown race: a timer already
  // pending, which disarm()'s own clearTimer() reaches directly. The HARD
  // half — shutdown landing while a tick is mid-`await`, after sweep() has
  // already cleared its OWN timer at the top but before it reaches the
  // `setTimeout` at the bottom — is exactly what the `stopped` flag exists
  // for (the check after the sweep's awaits in watchdog.service.ts). Case 20
  // never has a tick in flight when shutdown lands, so it cannot exercise
  // that check: deleting `if (this.stopped) return;` leaves case 20 green.
  // This case forces a tick to still be running by suspending it on its
  // Mongo config read (the body says how); the dashboard's `pendingSpawn`
  // gate is released before any spawn is sent, so it holds nothing here.
  it('does not schedule a new tick when shutdown lands mid-await', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'hrtime', 'performance', 'queueMicrotask'] });
    const dash = stubDashboard({ pendingSpawn: true });
    await createApp();
    // Written AFTER createApp(), so the run is not there for any sweep the
    // boot made — matching case 19's structure, so every runs() read below is
    // attributable to the tick() this case makes itself, not to bootstrap.
    writeRun(crashedRun(projectPath));

    // Installed after createApp() and after the run is written, so this spy
    // counts only reads made by the tick() below — case 16's own technique
    // for turning "no further tick ran" into a checkable count rather than
    // an assertion of absence.
    const runsSpy = jest.spyOn(OrchestratorService.prototype, 'runs');

    const p = svc().tick();
    // The tick is suspended on its first await — the Mongo read of the watchdog
    // config — when shutdown lands, so `stopped` is already set when the sweep
    // resumes; `dash.release()` resolves the spawn gate in advance, so the
    // resumed sweep goes on through its spawn and reaches the bottom of
    // sweep() with `stopped` set. (The count below is a captured baseline, not
    // a literal: a SUCCESSFUL spawn makes `agents.resume()` re-read
    // `orchestrator.runs()` on its own — see `agents.service.ts`'s `resume()` —
    // and that second read is unrelated to rescheduling.)
    svc().onApplicationShutdown();
    dash.release();
    await p;

    // Shutdown's own disarm() is what makes this false; the assertion that
    // matters is the one below.
    expect(svc().armed).toBe(false);

    // Baseline AFTER the in-flight tick has fully settled (its own top-level
    // read, plus resume()'s internal re-check, both done). Comparing against
    // this rather than a literal number is what keeps the assertion honest:
    // it is about whether a NEW tick ran, not about how many times a single
    // tick happens to call runs() internally.
    const callsOnceSettled = runsSpy.mock.calls.length;

    // Advance well past the default 60s tickMs. If `stopped` were not
    // checked at the bottom of sweep(), the tick that just finished
    // resolving its spawn would have gone on to schedule a fresh
    // setTimeout right before returning, and that timer would fire in this
    // window and take at least one further runs() read.
    await advance(120_000);
    expect(runsSpy.mock.calls.length).toBe(callsOnceSettled);
  });

  // --- 21: two projects, one crashed ----------------------------------------

  it('spawns only for the crashed project while watching both', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    writeRun(freshRun(projectPathB, { runId: BETA_RUN_ID }));

    await svc().tick();

    expect(dash.spawns()).toHaveLength(1);
    expect(spawnBody(dash.spawns()[0]).project).toBe('-abs-alpha');
    expect((await svc().status()).watching.sort()).toEqual([fixture.runId, BETA_RUN_ID].sort());
  });

  // --- 21b: Mongo down — the settings are unknowable, so the sweep spawns nothing -------------------------------------------------------------------

  it('spawns nothing and warns once while Mongo is down, keeps its timer, and spawns on the first sweep after Mongo answers', async () => {
    const dash = stubDashboard();
    await createApp();
    // A successful sweep BEFORE the run exists: the public path that resets the once-per-outage dedupe, so the warning below is pinned from a real state.
    await svc().tick();
    writeRun(crashedRun(projectPath));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const down = () => warn.mock.calls.filter((c) => String(c[0]).includes('watchdog: settings unavailable (database unavailable) — no spawns this sweep'));
    warn.mockClear();

    await withMongoDown(app!, async () => {
      await svc().tick();
      await svc().tick();
      expect(dash.spawns()).toHaveLength(0);
      expect(down()).toHaveLength(1);
      expect(svc().armed).toBe(true);
    });

    await svc().tick();
    expect(dash.spawns()).toHaveLength(1);
  });

  // --- 21c: a settings read that fails for any other reason — the chain survives it (R11, R5b-1, #712) ----------------------------------------------

  it('spawns nothing, keeps its timer and logs once when the settings read throws a non-database error, then spawns once the read answers', async () => {
    const dash = stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    warn.mockClear();
    const read = jest.spyOn(app!.get(WatchdogConfigRepository), 'read').mockRejectedValue(new Error('InterruptedAtShutdown'));
    const failed = () => warn.mock.calls.filter((c) => String(c[0]).includes('watchdog: settings unreadable (InterruptedAtShutdown) — no spawns this sweep'));

    // Before the fix the rejection escaped `tick()` — through every `void this.tick()` caller an unhandled rejection — and the timer was already cleared.
    await expect(svc().tick()).resolves.toBeUndefined();
    await expect(svc().tick()).resolves.toBeUndefined();
    expect(dash.spawns()).toHaveLength(0);
    expect(failed()).toHaveLength(1);
    expect(svc().armed).toBe(true);

    read.mockRestore();
    await svc().tick();
    expect(dash.spawns()).toHaveLength(1);
  });

  it('keeps the chain alive and logs the failure when anything else in the sweep throws', async () => {
    stubDashboard();
    await createApp();
    writeRun(crashedRun(projectPath));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(app!.get(OrchestratorService), 'runs').mockImplementation(() => {
      throw new Error('run dir vanished');
    });

    await expect(svc().tick()).resolves.toBeUndefined();
    expect(warn.mock.calls.filter((c) => String(c[0]) === 'watchdog sweep failed: run dir vanished')).toHaveLength(1);
    expect(svc().armed).toBe(true);
  });

  // --- 21d: a Settings save that lands while a sweep is running -------------
  //
  // A sweep read its settings once at the top, and between that read and its spawn it waits on the dashboard several times. A person who switched the watchdog
  // off in those seconds was told it was off and got a session anyway; and since `tick()` hands back the sweep already running, the save's own kick started
  // nothing, so the new settings waited a whole `tickMs`.
  describe('a save during a sweep', () => {
    /** Parks every sweep at its first usage read until `release()`, and counts the sweeps that got as far as reading the runs. */
    function parkAtUsageRead() {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const usage = jest.spyOn(app!.get(UsageHoldService), 'current').mockImplementation(async () => {
        await gate;
        return { hold: null, meter: { hold: null, fetchedAtMs: null } };
      });
      // Only a sweep hands `runs()` the settings it read; `resume()`, which reads the runs too, passes nothing.
      const runs = jest.spyOn(app!.get(OrchestratorService), 'runs');
      return { release, parked: () => waitUntil(() => usage.mock.calls.length > 0), sweeps: () => runs.mock.calls.filter(([config]) => config !== undefined).length };
    }
    /** Every sweep that follows from what was started, the one a save asked for included. */
    async function settled(): Promise<void> {
      const inFlight = (): Promise<void> | null => (svc() as unknown as { inFlight: Promise<void> | null }).inFlight;
      for (let running = inFlight(); running !== null; running = inFlight()) await running;
    }

    it('spawns nothing when enabled: false is saved while the sweep waits on the usage read, and logs disabled once', async () => {
      const dash = stubDashboard();
      await createApp();
      await settled();
      writeRun(crashedRun(projectPath));
      const park = parkAtUsageRead();
      void svc().tick();
      await park.parked();

      await svc().configure({ enabled: false });
      park.release();
      await settled();

      expect(dash.spawns()).toHaveLength(0);
      expect(kinds('disabled')).toHaveLength(1);
      expect(state().entry(fixture.runId)?.lastSpawnAt).toBeNull();
    });

    it('spawns nothing when the cap is lowered under the attempts already made meanwhile', async () => {
      const dash = stubDashboard();
      await createApp();
      await settled();
      writeRun(crashedRun(projectPath));
      state().upsert(fixture.runId, projectPath).attempts = 1;
      const park = parkAtUsageRead();
      void svc().tick();
      await park.parked();

      await svc().configure({ maxAttempts: 1 });
      park.release();
      await settled();

      expect(dash.spawns()).toHaveLength(0);
      expect(kinds('exhausted')).toHaveLength(1);
    });

    it.each([
      ['one save', 1],
      ['two saves', 2]
    ])('sweeps exactly once more, at once and not on the timer, after %s during a sweep', async (_label, saves) => {
      stubDashboard();
      await createApp();
      await settled();
      writeRun(freshRun(projectPath));
      const park = parkAtUsageRead();
      void svc().tick();
      await park.parked();
      expect(park.sweeps()).toBe(1);

      for (let i = 0; i < saves; i += 1) await svc().configure({ tickMs: 120_000 + i * 60_000 });
      const before = Date.now();
      park.release();
      await settled();

      expect(park.sweeps()).toBe(2);
      // The next link is on the period saved last, not on the one the first sweep read.
      expect(Date.parse(state().nextTickAt!) - before).toBeGreaterThanOrEqual(120_000 + (saves - 1) * 60_000);
    });

    it('spawns nothing when the settings cannot be read again right before the spawn', async () => {
      const dash = stubDashboard();
      await createApp();
      await settled();
      writeRun(crashedRun(projectPath));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const repo = app!.get(WatchdogConfigRepository);
      const read = repo.read.bind(repo);
      let reads = 0;
      jest.spyOn(repo, 'read').mockImplementation(async () => {
        reads += 1;
        if (reads === 2) throw new Error('InterruptedAtShutdown');
        return read();
      });

      await svc().tick();
      expect(reads).toBe(2);
      expect(dash.spawns()).toHaveLength(0);
      expect(state().entry(fixture.runId)?.lastSpawnAt).toBeNull();
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('InterruptedAtShutdown'))).toHaveLength(1);
      expect(svc().armed).toBe(true);

      await svc().tick();
      expect(dash.spawns()).toHaveLength(1);
    });
  });

  // --- 22: what GET /api/agents/watchdog will serve -------------------------

  // The first sweep of a boot resumes a run that crashed before it, and a run with no driver takes the picked account out of the `dashboards` store. Swept before
  // that store had its import, the resume is refused and grace holds the next try back for ten minutes, on every restart.
  it('waits for every store before the boot sweep, so a run that crashed before a restart is resumed by it and not refused', async () => {
    const dash = stubDashboard();
    writeRun(crashedRun(projectPath, { driver: null }));
    await createApp();
    await svc().tick();

    expect((await svc().status()).events.filter((e) => e.kind === 'failed')).toEqual([]);
    expect(dash.spawns()).toHaveLength(1);
  });

  it('reports phase, the clamped config, newest-first events and a due nextTickAt', async () => {
    stubDashboard();
    await writeConfig({ tickMs: 30_000 });
    writeRun(crashedRun(projectPath));
    await createApp();
    await svc().tick();

    const status = (await svc().status());
    expect(status.phase).toBe('armed');
    expect(status.config).toEqual({
      enabled: true,
      tickMs: 30_000,
      graceMs: 600_000,
      maxAttempts: 2
    });
    expect(status.watching).toEqual([fixture.runId]);

    expect(status.events.length).toBeGreaterThanOrEqual(2);
    expect(status.events[0].kind).toBe('spawned');
    expect(status.events[status.events.length - 1].kind).toBe('armed');
    const times = status.events.map((e) => Date.parse(e.at));
    for (let i = 1; i < times.length; i += 1) expect(times[i - 1]).toBeGreaterThanOrEqual(times[i]);

    const due = Date.parse(status.nextTickAt!) - Date.now();
    expect(due).toBeGreaterThan(0);
    expect(due).toBeLessThanOrEqual(30_000);
  });
  // --- #628: the usage hold ---------------------------------------------------
  //
  // `UsageHoldService.current` is stubbed per case: what it answers is its own suite's question (test/dashboards/usage-hold.test.ts), and this one is
  // what the sweeper does with the answer. Spied AFTER createApp, whose bootstrap tick sees an empty directory and so never reads the hold.

  // The hold is an ACCOUNT's, so each crashed run is judged by the limits of the account it will resume on. Through the real `UsageHoldService`, over a stub
  // dashboard whose three accounts have figures of their own.
  describe('the usage hold, per account', () => {
    const RESETS = '2099-01-01T08:00:00.000Z';
    const FULL = { fiveHour: { utilization: 100, resetsAt: RESETS }, sevenDay: { utilization: 6, resetsAt: null } };
    const FREE = { fiveHour: { utilization: 15, resetsAt: RESETS }, sevenDay: { utilization: 6, resetsAt: null } };
    const ROW = (id: string) => `/api/sessions/${id}/row`;
    const driven = (project: string, sessionId: string, over: Partial<OrchestratorRun> = {}) =>
      crashedRun(project, { driver: { sessionId, at: new Date().toISOString() }, ...over });
    const row = (accountUuid?: string | null) => ({ body: { status: 'idle', ...(accountUuid === undefined ? {} : { accountUuid }) } });

    /** The dashboard's figures: which accounts are full, which one is its default, and what each session's row says. */
    function accounts(full: string[], rows: Record<string, { status?: number; body?: unknown }>, defaultId = ACCOUNT_A): string[] {
      const usageOf = (id: string) => (full.includes(id) ? FULL : FREE);
      return overlayDashboard({
        '/api/accounts': {
          body: accountsBody({
            accounts: [{ ...accountA, usage: usageOf(ACCOUNT_A) }, { ...accountB, usage: usageOf(ACCOUNT_B) }, accountC],
            defaultAccountUuid: defaultId
          })
        },
        '/api/account': { body: { usageStatus: 'ok', usage: usageOf(defaultId) } },
        '/api/usage/profile': { body: {} },
        ...rows
      });
    }
    function holdFile(accountId: string | null): void {
      mkdirSync(orchRoot, { recursive: true });
      writeFileSync(join(orchRoot, accountId === null ? 'usage-hold.json' : `usage-hold-${accountId}.json`), JSON.stringify({ until: RESETS, source: {} }));
    }
    const pickB = () => seedStore(app!, 'dashboards', PICKED_B);
    const accountOf = (sent: Sent) => spawnBody(sent).account;

    it('holds only the run whose own account is full', async () => {
      const dash = stubDashboard();
      accounts([ACCOUNT_A], { [ROW('drv-a')]: row(ACCOUNT_A), [ROW('drv-b')]: row(ACCOUNT_B) });
      await createApp();
      writeRun(driven(projectPath, 'drv-a'));
      writeRun(driven(projectPathB, 'drv-b', { runId: BETA_RUN_ID }));

      await svc().tick();

      expect(kinds('held').map((e) => e.runId)).toEqual([fixture.runId]);
      expect(dash.spawns().map(accountOf)).toEqual([ACCOUNT_B]);
    });

    it('asks once per run for its account and once per account for its limits', async () => {
      const dash = stubDashboard();
      const answered = accounts([], { [ROW('drv-1')]: row(ACCOUNT_B), [ROW('drv-2')]: row(ACCOUNT_B) });
      await createApp();
      await pickB();
      const current = jest.spyOn(app!.get(UsageHoldService), 'current');
      writeRun(driven(projectPath, 'drv-1'));
      writeRun(driven(projectPathB, 'drv-2', { runId: BETA_RUN_ID }));

      await svc().tick();

      expect(dash.spawns().map(accountOf)).toEqual([ACCOUNT_B, ACCOUNT_B]);
      expect(answered.filter((p) => p.startsWith('/api/sessions/')).sort()).toEqual([ROW('drv-1'), ROW('drv-2')]);
      expect(current).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["another account's hold file", () => holdFile(ACCOUNT_B), []],
      ["another account's full meter", () => undefined, [ACCOUNT_B]]
    ])('a run whose account cannot be read is held by %s', async (_name, arrange, full) => {
      const dash = stubDashboard();
      accounts(full, { [ROW('drv-1')]: { status: 500 } });
      await createApp();
      arrange();
      writeRun(driven(projectPath, 'drv-1'));

      await svc().tick();

      expect(kinds('held')).toHaveLength(1);
      expect(dash.spawns()).toHaveLength(0);
    });

    it('a run whose account cannot be read, with no hold anywhere, goes on to the resume, which refuses it', async () => {
      const dash = stubDashboard();
      accounts([], { [ROW('drv-1')]: { status: 500 } });
      await createApp();
      writeRun(driven(projectPath, 'drv-1'));

      await svc().tick();

      expect(kinds('held')).toHaveLength(0);
      expect(dash.spawns()).toHaveLength(0);
      expect(state().entry(fixture.runId)?.consecutiveFailures).toBe(1);
    });

    describe.each([
      ['the dashboard has no such session', { status: 404 }],
      ['the row names no account', row(null)]
    ])('%s', (_name, answer) => {
      it('with B picked and the default full, resumes on B', async () => {
        const dash = stubDashboard();
        accounts([ACCOUNT_A], { [ROW('drv-1')]: answer });
        await createApp();
        await pickB();
        writeRun(driven(projectPath, 'drv-1'));
        await svc().tick();
        expect(dash.spawns().map(accountOf)).toEqual([ACCOUNT_B]);
      });

      it('with B picked and full, is held', async () => {
        const dash = stubDashboard();
        accounts([ACCOUNT_B], { [ROW('drv-1')]: answer });
        await createApp();
        await pickB();
        writeRun(driven(projectPath, 'drv-1'));
        await svc().tick();
        expect(kinds('held')).toHaveLength(1);
        expect(dash.spawns()).toHaveLength(0);
      });

      it('with nothing picked, is held by the full default', async () => {
        const dash = stubDashboard();
        accounts([ACCOUNT_A], { [ROW('drv-1')]: answer });
        await createApp();
        writeRun(driven(projectPath, 'drv-1'));
        await svc().tick();
        expect(kinds('held')).toHaveLength(1);
        expect(dash.spawns()).toHaveLength(0);
      });
    });

    it("with nothing picked reads the account list once, the default's meter the default's way, and counts only the default's files", async () => {
      const dash = stubDashboard();
      const answered = accounts([], { [ROW('drv-1')]: row() });
      await createApp();
      const list = jest.spyOn(app!.get(HomeAccountsService), 'read');
      holdFile(ACCOUNT_B);
      writeRun(driven(projectPath, 'drv-1'));

      await svc().tick();

      expect(list).toHaveBeenCalledTimes(1);
      expect(answered.filter((p) => p === '/api/accounts')).toHaveLength(1);
      expect(answered).toContain('/api/account');
      expect(dash.spawns()).toHaveLength(1);
      expect(state().defaultAccount(Date.now())).toBe(ACCOUNT_A);
    });

    it('with nothing picked and no default to read, any hold file holds the run', async () => {
      stubDashboard();
      overlayDashboard({ '/api/accounts': { status: 404 }, [ROW('drv-1')]: row() });
      await createApp();
      holdFile(ACCOUNT_B);
      writeRun(driven(projectPath, 'drv-1'));
      await svc().tick();
      expect(kinds('held')).toHaveLength(1);
    });

    it("with an account picked does not look the dashboard's default up", async () => {
      stubDashboard();
      accounts([], { [ROW('drv-1')]: row() });
      await createApp();
      await pickB();
      const list = jest.spyOn(app!.get(HomeAccountsService), 'read');
      writeRun(driven(projectPath, 'drv-1'));
      await svc().tick();
      expect(list).not.toHaveBeenCalled();
    });

    it('a fresh run costs no row read', async () => {
      stubDashboard();
      const answered = accounts([], { [ROW('drv-1')]: row(ACCOUNT_A) });
      await createApp();
      writeRun(freshRun(projectPath, { driver: { sessionId: 'drv-1', at: new Date().toISOString() } }));
      await svc().tick();
      expect(answered).not.toContain(ROW('drv-1'));
    });

    it('asks no dashboard with the toggle off, and none with agents off', async () => {
      const dash = stubDashboard();
      await writeConfig({ enabled: false });
      await createApp();
      writeRun(driven(projectPath, 'drv-1'));
      await svc().tick();
      expect(dash.sent).toHaveLength(0);

      await writeConfig({ enabled: true });
      process.env.BM_AGENTS = 'off';
      await svc().tick();
      expect(dash.sent).toHaveLength(0);
    });

    it("the runs route shows a held run's hold while the picked account is free, until a sweep holds nothing", async () => {
      stubDashboard();
      accounts([ACCOUNT_A], { [ROW('drv-a')]: row(ACCOUNT_A) });
      await createApp({ listen: true });
      await pickB();
      writeRun(driven(projectPath, 'drv-a'));
      const pill = async () => (await request(app!.getHttpServer()).get('/api/orchestrator/runs').expect(200)).body.usageHold;

      await svc().tick();
      expect(await pill()).toMatchObject({ until: RESETS, source: 'meter' });

      writeRun(crashedRun(projectPath, { status: 'done' }));
      await svc().tick();
      expect(await pill()).toBeNull();
    });
  });

  describe('the usage hold (#628)', () => {
    const HOLD: UsageHold = {
      until: '2099-01-01T08:00:00.000Z',
      resetKnown: true,
      source: 'transcript',
      window: 'five_hour',
      message: null,
      project: null,
      runId: null,
      itemId: null
    };
    const HELD_LINE = 'held for the Claude usage limit — resuming after the reset';

    /** Stubs the hold; `set(null)` ends it. Returns the spy so a case can count the sweep's reads. */
    function holdStub(initial: UsageHold | null = HOLD) {
      let current = initial;
      const spy = jest
        .spyOn(app!.get(UsageHoldService), 'current')
        .mockImplementation(async () => ({ hold: current, meter: { hold: null, fetchedAtMs: null } }));
      return {
        spy,
        set: (next: UsageHold | null) => {
          current = next;
        }
      };
    }

    it('spawns nothing for a held crashed run, counts nothing, and logs one held line', async () => {
      const dash = stubDashboard();
      await createApp();
      holdStub();
      writeRun(crashedRun(projectPath));

      await svc().tick();

      expect(dash.spawns()).toHaveLength(0);
      const entry = state().entry(fixture.runId)!;
      expect(entry.attempts).toBe(0);
      expect(entry.consecutiveFailures).toBe(0);
      expect(kinds('held').map((e) => e.detail)).toEqual([HELD_LINE]);
    });

    it('logs held once across several sweeps, even when the until moves', async () => {
      stubDashboard();
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));

      await svc().tick();
      await svc().tick();
      hold.set({ ...HOLD, until: '2099-01-02T08:00:00.000Z' });
      await svc().tick();

      expect(kinds('held')).toHaveLength(1);
    });

    it('resumes once the hold ends, without spending an attempt', async () => {
      const dash = stubDashboard();
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));
      await svc().tick();

      hold.set(null);
      await svc().tick();

      expect(dash.spawns()).toHaveLength(1);
      expect(state().entry(fixture.runId)?.attempts).toBe(0);
      expect(kinds('spawned')).toHaveLength(1);
      expect(kinds('spawned')[0].detail).toContain('resumed after the usage limit — not counted');
    });

    it('a second outage on the same run is held and resumed uncounted again, and never exhausts', async () => {
      const dash = stubDashboard();
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));
      await svc().tick();
      hold.set(null);
      await svc().tick();

      const entry = state().entry(fixture.runId)!;
      rewind(entry, 16 * 60 * 1000);
      hold.set(HOLD);
      await svc().tick();
      hold.set(null);
      await svc().tick();

      expect(dash.spawns()).toHaveLength(2);
      expect(entry.attempts).toBe(0);
      expect(kinds('held')).toHaveLength(2);
      expect(kinds('exhausted')).toHaveLength(0);
    });

    it('a refused resume after the hold counts a failure as today, and the next one that starts a session is still uncounted', async () => {
      stubDashboard({ spawn: { ok: false, status: 429, body: { error: 'too many launches in flight' } } });
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));
      await svc().tick();
      hold.set(null);
      await svc().tick();

      const entry = state().entry(fixture.runId)!;
      expect(entry.consecutiveFailures).toBe(1);
      expect(entry.heldResumePending).toBe(true);

      const dash = stubDashboard();
      rewind(entry, 16 * 60 * 1000);
      await svc().tick();

      expect(dash.spawns()).toHaveLength(1);
      expect(entry.attempts).toBe(0);
      expect(entry.heldResumePending).toBe(false);
    });

    it('counts the next spawn once the uncounted resume is spent and the run crashes again with no hold', async () => {
      const dash = stubDashboard();
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));
      await svc().tick();
      hold.set(null);
      await svc().tick();

      const entry = state().entry(fixture.runId)!;
      rewind(entry, 16 * 60 * 1000);
      await svc().tick();

      expect(dash.spawns()).toHaveLength(2);
      expect(entry.attempts).toBe(1);
    });

    it('counts the spawn of a later crash when the held run came back through a terminal', async () => {
      stubDashboard();
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));
      await svc().tick();
      writeRun(freshRun(projectPath));
      await svc().tick();

      hold.set(null);
      writeRun(crashedRun(projectPath));
      await svc().tick();

      expect(state().entry(fixture.runId)?.attempts).toBe(1);
      expect(kinds('spawned').map((e) => e.detail)).toEqual(['spawned resume 1/2 → session sess-1']);
    });

    it('counts the spawn of a later crash when the held run was resumed from the board, with no fresh sweep between', async () => {
      stubDashboard();
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));
      await svc().tick();
      svc().noteBoardResume(projectPath, 'sess-by-hand');

      hold.set(null);
      rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);
      await svc().tick();

      expect(state().entry(fixture.runId)?.attempts).toBe(1);
      expect(kinds('spawned')[0].detail).toBe('spawned resume 1/2 → session sess-1');
    });

    it('logs held again when a held run comes back and crashes while the limit is still hit', async () => {
      stubDashboard();
      await createApp();
      holdStub();
      writeRun(crashedRun(projectPath));
      await svc().tick();
      writeRun(freshRun(projectPath));
      await svc().tick();
      writeRun(crashedRun(projectPath));
      await svc().tick();

      expect(kinds('held')).toHaveLength(2);
    });

    it('logs recovered for the uncounted resume after a hold', async () => {
      stubDashboard();
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));
      await svc().tick();
      hold.set(null);
      await svc().tick();
      writeRun(freshRun(projectPath));
      await svc().tick();

      expect(state().entry(fixture.runId)?.attempts).toBe(0);
      expect(kinds('recovered')).toHaveLength(1);
    });

    it('reads the hold once per sweep for two crashed runs, holds each, and resumes both uncounted', async () => {
      const dash = stubDashboard();
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));
      writeRun(crashedRun(projectPathB, { runId: BETA_RUN_ID }));

      await svc().tick();
      expect(hold.spy).toHaveBeenCalledTimes(1);
      expect(kinds('held').map((e) => e.runId).sort()).toEqual([fixture.runId, BETA_RUN_ID].sort());

      hold.set(null);
      await svc().tick();
      expect(dash.spawns()).toHaveLength(2);
      expect(state().entry(fixture.runId)?.attempts).toBe(0);
      expect(state().entry(BETA_RUN_ID)?.attempts).toBe(0);
    });

    it('counts an ordinary crash with no hold, as it always has', async () => {
      const dash = stubDashboard();
      await createApp();
      holdStub(null);
      writeRun(crashedRun(projectPath));

      await svc().tick();

      expect(dash.spawns()).toHaveLength(1);
      expect(state().entry(fixture.runId)?.attempts).toBe(1);
    });

    it('stores the meter half of the read for the runs route', async () => {
      stubDashboard();
      await createApp();
      const now = Date.now();
      const meter = { ...HOLD, source: 'meter' as const };
      jest.spyOn(app!.get(UsageHoldService), 'current').mockResolvedValue({ hold: meter, meter: { hold: meter, fetchedAtMs: now } });
      writeRun(crashedRun(projectPath));

      await svc().tick();

      expect(state().meterHold(null, now)).toEqual(meter);
    });

    it('reads no hold while the toggle is off, and logs disabled alone', async () => {
      const dash = stubDashboard();
      await writeConfig({ enabled: false });
      await createApp();
      const hold = holdStub();
      writeRun(crashedRun(projectPath));

      await svc().tick();

      expect(hold.spy).not.toHaveBeenCalled();
      expect(dash.sent).toHaveLength(0);
      expect(kinds('disabled')).toHaveLength(1);
      expect(kinds('held')).toHaveLength(0);
    });

    it('reads no hold when no run is running', async () => {
      stubDashboard();
      await createApp();
      const hold = holdStub();

      await svc().tick();

      expect(hold.spy).not.toHaveBeenCalled();
    });

    it('logs exhausted alone for an exhausted run under a hold', async () => {
      stubDashboard();
      await writeConfig({ maxAttempts: 1 });
      await createApp();
      const hold = holdStub(null);
      writeRun(crashedRun(projectPath));
      await svc().tick();

      hold.set(HOLD);
      rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);
      await svc().tick();

      expect(kinds('exhausted')).toHaveLength(1);
      expect(kinds('held')).toHaveLength(0);
    });

    it('logs stalled alone for a stalled run under a hold', async () => {
      stubDashboard({ spawn: { ok: false, status: 429, body: { error: 'too many launches in flight' } } });
      await writeConfig({ maxAttempts: 1 });
      await createApp();
      const hold = holdStub(null);
      writeRun(crashedRun(projectPath));
      await svc().tick();

      hold.set(HOLD);
      rewind(state().entry(fixture.runId)!, 16 * 60 * 1000);
      await svc().tick();

      expect(kinds('stalled')).toHaveLength(1);
      expect(kinds('held')).toHaveLength(0);
    });
  });
});
