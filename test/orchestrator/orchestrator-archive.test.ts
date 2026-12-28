import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpException } from '@nestjs/common';

import type { RemoteRunsService } from '../../server/src/orchestrator/remote-runs.service';
import type { RemoteStartingService } from '../../server/src/orchestrator/remote-starting.service';
import { runDetailModel } from '../../client/src/lib/run-detail';
import { aggregateRuns } from '../../client/src/lib/run-stats';
import { groupByDay, mergeRuns, queueCounts, sortByStartedAtDesc } from '../../client/src/lib/runs-list';
import { OrchestratorController } from '../../server/src/orchestrator/orchestrator.controller';
import { OrchestratorService } from '../../server/src/orchestrator/orchestrator.service';
import { StartingRunsService } from '../../server/src/orchestrator/starting-runs.service';
import type { SettingsRepository } from '../../server/src/settings/settings.repository';
import { WatchdogConfigRepository } from '../../server/src/orchestrator/watchdog-config.repository';
import { WatchdogStateService } from '../../server/src/orchestrator/watchdog-state.service';
import { DEFAULT_REVIEW_CONFIG } from '../../shared/agent';
import type { OrchestratorArchiveRun, OrchestratorRun, RunQueueItem, RunVerification } from '../../shared/types';
import { DAMAGED_RUNS, without } from '../helpers/damaged-runs';
import { runStateDir, writeRunFile } from '../helpers/store';

// Same layout orchestrate.mjs's own projectDir()/runFilePath() write: <root>/<encodeURIComponent(absolute project path)>/run.json, plus a sibling runs/
// directory for archived runs. Its one copy is test/helpers/store.ts's `runStateDir`/`writeRunFile`.
//
// Module-scope (not nested inside a describe): both describe blocks below —
// OrchestratorService.archive (Task 1) and OrchestratorController.archivedRun
// (Task 2) — exercise the same on-disk shape against the same kind of
// scratch BM_ORCH_HOME, so this is one fixture harness shared by both rather
// than a second one built for the detail endpoint.
function projectDir(orchHome: string, project: string): string {
  return runStateDir(orchHome, project);
}

// One RunVerification with a non-trivial tail, so a test asserting the tail
// was stripped (archive) or preserved (detail) is checking a real fixture
// value rather than an already-empty string surviving by accident.
function verification(overrides: Partial<RunVerification> = {}): RunVerification {
  return { cmd: 'pnpm test', ok: true, tail: 'Tests: 46 passed, 46 total', ...overrides };
}

// Every RunQueueItem key, copied from shared/types.ts rather than recalled
// from memory — a field this helper silently dropped would let a fixture
// through that isPlausibleRun's downstream reads would never actually see on
// a real run file, hiding a bug the service under test might have on that
// field.
function queueItem(overrides: Partial<RunQueueItem> = {}): RunQueueItem {
  return {
    id: 'bug-1',
    title: 'Example item',
    stage: 'merged',
    sessionId: 'session-1',
    worktree: '/abs/project/.worktrees/bug-1',
    branch: 'backlog/bug-1',
    pid: null,
    permissionMode: 'auto',
    fixLoops: 0,
    stageAt: { pending: '2026-08-31T08:40:03Z', merged: '2026-08-31T08:59:55Z' },
    verification: [verification()],
    questions: [],
    note: null,
    assumptions: [],
    ...overrides
  };
}

// Every OrchestratorRun key. Callers override `project` and `runId` per
// case; the rest is filler that only has to be plausible, not meaningful.
function makeRun(overrides: Partial<OrchestratorRun> = {}): OrchestratorRun {
  return {
    runId: 'run-20260901-150701',
    project: '/abs/project-a',
    status: 'done',
    startedAt: '2026-08-31T08:40:03Z',
    updatedAt: '2026-08-31T09:36:40Z',
    maxItems: null,
    mergeMode: 'merge',
    mergeModeEffective: 'merge',
    mergeModeNote: null,
    prTarget: null,
    prUrl: null,
    base: 'main',
    questionMode: 'park',
    fixLoopLimit: 2,
    queue: [queueItem()],
    attention: [],
    ...overrides
  };
}

function writeCurrent(orchHome: string, run: OrchestratorRun): void {
  writeRunFile(orchHome, run.project, run);
}

// `content` is `unknown` rather than `OrchestratorRun` on purpose — several
// cases deliberately write garbage or an implausible shape into runs/, which
// a typed parameter would refuse to accept.
function writeArchived(orchHome: string, project: string, fileName: string, content: unknown): void {
  const runsDir = join(projectDir(orchHome, project), 'runs');
  mkdirSync(runsDir, { recursive: true });
  const body = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  writeFileSync(join(runsDir, fileName), body);
}

// Asserts `fn` throws exactly an HttpException with status 404 — the one
// shape every failure mode of the detail endpoint collapses to (missing
// param, bad runId shape, unregistered project, unknown run, mismatched
// run.json — GET /api/items/body's own "caller has no business learning
// which" stance). Calling `fn` twice (once inside `expect(...).toThrow`,
// once to catch and inspect) is safe: every case below is a read-only
// lookup against files this suite wrote, with no state to mutate between
// calls.
// task-31: a run's sidecar directories are archived to `runs/<stem>/`,
// beside — not inside — its `runs/<stem>.json`. That makes `runs/` a mixed
// listing of files and directories for the first time, which both readers of
// it (countPastRuns, archive()) have to stop counting blindly.
function writeArchivedSidecar(orchHome: string, project: string, stem: string, rel: string, body: string): void {
  const dir = join(projectDir(orchHome, project), 'runs', stem);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, rel), body);
}

function expectNotFound(fn: () => unknown): void {
  expect(fn).toThrow(HttpException);
  try {
    fn();
  } catch (e) {
    expect((e as HttpException).getStatus()).toBe(404);
  }
}

// Direct service/controller instantiation, not supertest-over-HTTP:
// OrchestratorService takes no constructor dependencies (no RegistryModule,
// see its own class doc comment), so there is nothing an HTTP-level test
// would exercise here that calling the controller method directly doesn't
// already reach. This is the same choice registry.test.ts makes for
// RegistryService, and it is deliberately different from
// orchestrator-runs.test.ts, which goes over HTTP specifically because that
// suite is also proving the controller wiring and the AppModule's
// REGISTRY_FILE override — neither is this file's job.
describe('OrchestratorService.archive', () => {
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  let service: OrchestratorService;

  beforeEach(() => {
    // orchHome itself is deliberately never created here, same reasoning as
    // orchestrator-runs.test.ts's identical beforeEach: a machine that has
    // never run the orchestrator has no ~/.backlog-manager/orchestrator/ at
    // all, and the missing-state-dir case below depends on that directory
    // genuinely not existing.
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-orch-archive-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;
    // archive() never touches WatchdogStateService or StartingRunsService
    // (only runs() does) — bare, unwired instances are enough to satisfy the
    // constructor here, the same "construct directly, no Nest DI needed"
    // style this suite already uses for OrchestratorService itself.
    service = new OrchestratorService(new WatchdogStateService(), new StartingRunsService());
  });

  afterEach(() => {
    process.env = { ...env };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('lists current and archived runs with correct flags', async () => {
    const project = '/abs/project-a';
    writeCurrent(orchHome, makeRun({ project, runId: 'run-20260901-150701', status: 'done' }));
    writeArchived(orchHome, project, 'run-20260831-211011.json', makeRun({ project, runId: 'run-20260831-211011' }));

    const result = await service.archive();
    expect(result.runs).toHaveLength(2);

    const current = result.runs.find((r) => r.runId === 'run-20260901-150701');
    const archived = result.runs.find((r) => r.runId === 'run-20260831-211011');
    expect(current?.current).toBe(true);
    expect(archived?.current).toBe(false);
  });

  it('strips verification tails but keeps cmd and ok', async () => {
    const project = '/abs/project-b';
    writeCurrent(
      orchHome,
      makeRun({
        project,
        queue: [queueItem({ verification: [{ cmd: 'pnpm test', ok: true, tail: 'BIG' }] })]
      })
    );

    const result = await service.archive();
    const entry = result.runs[0].queue[0].verification[0];
    expect(entry).toEqual({ cmd: 'pnpm test', ok: true });
    expect('tail' in entry).toBe(false);
  });

  it("sorts a project's runs newest first including suffix collisions", async () => {
    const project = '/abs/project-c';
    writeCurrent(orchHome, makeRun({ project, runId: 'run-20260901-150701' }));
    writeArchived(orchHome, project, 'a.json', makeRun({ project, runId: 'run-20260901-112815' }));
    writeArchived(orchHome, project, 'b.json', makeRun({ project, runId: 'run-20260901-112815-2' }));
    writeArchived(orchHome, project, 'c.json', makeRun({ project, runId: 'run-20260901-073202' }));

    const result = await service.archive();
    expect(result.runs.map((r) => r.runId)).toEqual(['run-20260901-150701', 'run-20260901-112815-2', 'run-20260901-112815', 'run-20260901-073202']);
  });

  it('skips an unreadable archived file without failing the payload', async () => {
    const project = '/abs/project-d';
    writeArchived(orchHome, project, 'garbage.json', 'not json');
    writeArchived(orchHome, project, 'good.json', makeRun({ project, runId: 'run-20260901-100000' }));

    const result = await service.archive();
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].runId).toBe('run-20260901-100000');
  });

  it('skips an implausible archived file', async () => {
    const project = '/abs/project-e';
    writeArchived(orchHome, project, 'run-20260901-000000.json', { hello: 1 });

    const result = await service.archive();
    expect(result.runs).toHaveLength(0);
  });

  it('returns empty runs for a missing state dir', async () => {
    // No writes at all in this case — beforeEach never creates orchHome
    // itself (see its own comment), so this is already the "state directory
    // does not exist" condition without any extra setup.
    expect(await service.archive()).toEqual({ runs: [] });
  });

  it('a project with runs/ but no run.json still lists its archive', async () => {
    const project = '/abs/project-f';
    writeArchived(orchHome, project, 'run-20260901-090000.json', makeRun({ project, runId: 'run-20260901-090000' }));

    const result = await service.archive();
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].current).toBe(false);
  });

  // task-31. The no-warning half is the whole point: handing a DIRECTORY to
  // readOneRun makes readFileSync throw EISDIR, which it dutifully reports
  // as "unreadable or not valid JSON, skipping" — once per archived run, per
  // request, on a route the Runs view fetches on mount and on every window
  // focus. The payload staying correct is necessary but not sufficient.
  it("ignores a run's archived sidecar directory sitting beside its run file, silently", async () => {
    const project = '/abs/project-g';
    const runId = 'run-20260901-090000';
    writeCurrent(orchHome, makeRun({ project, runId: 'run-20260902-100000', status: 'running' }));
    writeArchived(orchHome, project, `${runId}.json`, makeRun({ project, runId }));
    writeArchivedSidecar(orchHome, project, runId, 'log.jsonl', '{"kind":"log"}');

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await service.archive();
      expect(result.runs.map((r) => r.runId).sort()).toEqual(['run-20260901-090000', 'run-20260902-100000']);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// Task 2: the detail endpoint one run file, verbatim (tails included), for
// the archive view's detail pane. Unlike archive() above, this reaches
// through the controller (not just the service): the two guards this
// endpoint exists for — runId shape, then project-must-be-a-listing-entry —
// are what stand between a browser-supplied query string and the
// filesystem, and the brief's own security note is that the controller is
// where a caller-supplied `project`/`runId` actually originates (as query
// params), so proving the controller method rejects bad input is the point,
// not an HTTP-transport detail this suite can skip the way
// OrchestratorService.archive above skips it.
describe('OrchestratorController.archivedRun', () => {
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  let controller: OrchestratorController;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-orch-archive-detail-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;
    // archivedRun() calls straight through to OrchestratorService.archivedRun()
    // and never reads watchdogState — a bare unwired instance is enough here
    // too, for the same reason as OrchestratorService's own construction above.
    controller = new OrchestratorController(
      new OrchestratorService(new WatchdogStateService(), new StartingRunsService()),
      new WatchdogStateService(),
      new StartingRunsService(),
      // Never reached by archivedRun(); only runs() asks for remote runs.
      {} as RemoteRunsService,
      // Nor this one — only runs() lists the remote starting entries.
      {} as RemoteStartingService,
      // Nor this one — only runs() reads the watchdog settings.
      {} as WatchdogConfigRepository,
      // Nor this one — only runs() reads the picked Home account, for its usage hold.
      {} as SettingsRepository
    );
  });

  afterEach(() => {
    process.env = { ...env };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('serves an archived run verbatim, tail included', () => {
    const project = '/abs/project-a';
    const run = makeRun({
      project,
      runId: 'run-20260831-211011',
      queue: [queueItem({ verification: [verification({ tail: 'the tail' })] })]
    });
    writeArchived(orchHome, project, 'run-20260831-211011.json', run);

    const result = controller.archivedRun(project, 'run-20260831-211011');
    // Deep equality against the exact fixture written to disk — this fails
    // if the endpoint stripped the tail (it must not; that summarising is
    // archive()'s job, not this one's) or added a `current` key (the detail
    // endpoint returns the raw OrchestratorRun shape, never
    // OrchestratorArchiveRun — see the design doc's "no fresh, no pastRuns"
    // line, extended here to "no current" for the same reason).
    expect(result).toEqual(run);
    expect(result?.queue[0].verification[0].tail).toBe('the tail');
  });

  it('serves the current run when runId matches run.json, without warning about the archived-file miss', () => {
    const project = '/abs/project-b';
    const run = makeRun({ project, runId: 'run-20260901-150701' });
    writeCurrent(orchHome, run);

    // No runs/<runId>.json exists for this project at all — this is the
    // fix-round-1 regression case: archivedRun() always probes that path
    // first, and for a request naming the current run (this test's whole
    // scenario) that probe misses every time. Before the fix, readOneRun's
    // plain ENOENT handling logged that expected miss as if it were a
    // problem; pinning `console.warn` was never called proves the "no
    // archived file with this name" path stays quiet on this normal,
    // successful, 200-returning request.
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = controller.archivedRun(project, 'run-20260901-150701');
      expect(result).toEqual(run);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('still warns when an archived file exists under the requested name but is corrupt', () => {
    const project = '/abs/project-h';
    const runId = 'run-20260901-150701';
    // A file DOES exist at runs/<runId>.json — unlike the miss case above,
    // this is a real problem (broken JSON under a name the filename-trusting
    // archived branch expected to be able to parse straight through), not
    // the "genuinely not there" ENOENT the fix's `expectMiss` flag exists to
    // quiet. It must still warn, and — with no run.json to fall back to
    // either — still 404, exactly as before the fix.
    writeArchived(orchHome, project, `${runId}.json`, 'not json');

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expectNotFound(() => controller.archivedRun(project, runId));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`runs/${runId}.json`));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('404 for a well-formed runId that exists nowhere', () => {
    const project = '/abs/project-c';
    // The project directory has to actually be a readdirSync(orchHome())
    // entry for guard 2 to pass at all — an unrelated archived run (a
    // different runId) puts it on that listing without giving the
    // requested runId anything to match, which is the "guards pass, still
    // nothing to serve" case guard 2 alone can't catch.
    writeArchived(orchHome, project, 'run-20260101-000000.json', makeRun({ project, runId: 'run-20260101-000000' }));

    expectNotFound(() => controller.archivedRun(project, 'run-20260901-150701'));
  });

  it('404 for traversal-shaped runIds', () => {
    const project = '/abs/project-d';
    writeCurrent(orchHome, makeRun({ project, runId: 'run-20260901-150701' }));

    // The first two are path-traversal-shaped; if RUN_ID_RE failed to reject
    // them before any join/read, the implementation would attempt a
    // filesystem read at a path built from '..' segments and could throw a
    // raw fs error (ENOENT, naming a path outside the scratch dir) instead
    // of the clean HttpException expectNotFound checks for below — so this
    // case is also the traversal-escape check, not just a 404 check.
    const badRunIds = ['../../run', 'run-20260901-150701/../x', 'run-1; rm -rf', ''];
    for (const runId of badRunIds) {
      expectNotFound(() => controller.archivedRun(project, runId));
    }
  });

  it('404 for an unregistered project', () => {
    const project = '/abs/project-f/sub';
    writeCurrent(orchHome, makeRun({ project, runId: 'run-20260901-150701' }));

    // A real absolute path that was simply never registered.
    expectNotFound(() => controller.archivedRun('/abs/unregistered-project', 'run-20260901-150701'));

    // A PREFIX of the registered path (the registered path minus its last
    // segment). Guard 2 is exact string equality against a listing entry —
    // this proves it isn't a startsWith/prefix check a shared-prefix path
    // could slip through, the same distinction allow.util.ts's `dir + sep`
    // comment makes for the opposite direction (there the candidate is
    // longer than the allowed dir; here the candidate is shorter than the
    // registered one).
    expectNotFound(() => controller.archivedRun('/abs/project-f', 'run-20260901-150701'));
  });

  it('404 when run.json exists but its runId differs from the request', () => {
    const project = '/abs/project-g';
    writeCurrent(orchHome, makeRun({ project, runId: 'run-20260901-150701' }));

    expectNotFound(() => controller.archivedRun(project, 'run-20260831-000000'));
  });

  // Task 5: the same merge-mode sanitising runs() applies (see
  // orchestrator-runs.test.ts) has to hold here too — archivedRun() reaches
  // the file through its own readOneRun() calls, so passing there proves
  // nothing about this endpoint.
  it("carries a run's merge-mode fields through untouched when they already hold real values", () => {
    const project = '/abs/project-i';
    const run = makeRun({
      project,
      runId: 'run-20260901-150701',
      mergeMode: 'merge',
      mergeModeEffective: 'branch',
      mergeModeNote: 'merge classifier denied the merge; falling back to branch'
    });
    writeCurrent(orchHome, run);

    const result = controller.archivedRun(project, 'run-20260901-150701');
    expect(result?.mergeMode).toBe('merge');
    expect(result?.mergeModeEffective).toBe('branch');
    expect(result?.mergeModeNote).toBe('merge classifier denied the merge; falling back to branch');
  });

  it('defaults the merge fields to merge/merge/null for a run file written before this feature existed', () => {
    // Same single-most-important case as orchestrator-runs.test.ts's
    // identical scenario, exercised here because this endpoint reads through
    // its own readOneRun() calls — every
    // archived run.json on every machine predates this feature and has none
    // of these three keys at all.
    const project = '/abs/project-j';
    const full = makeRun({ project, runId: 'run-20260901-150701' });
    const { mergeMode: _mergeMode, mergeModeEffective: _mergeModeEffective, mergeModeNote: _mergeModeNote, ...legacyRun } = full;
    writeCurrent(orchHome, legacyRun as OrchestratorRun);

    const result = controller.archivedRun(project, 'run-20260901-150701');
    expect(result?.mergeMode).toBe('merge');
    expect(result?.mergeModeEffective).toBe('merge');
    expect(result?.mergeModeNote).toBeNull();
  });

  // task-31: the detail endpoint needs no change and this case is what says
  // so out loud. It probes the exact path `runs/<runId>.json`, which a
  // sibling DIRECTORY named `<runId>` cannot answer to, so the archived
  // run still resolves with its sidecars sitting right beside it.
  it('still resolves an archived run whose sidecar directory shares its name', () => {
    const project = '/abs/project-k';
    const runId = 'run-20260901-150701';
    writeArchived(orchHome, project, `${runId}.json`, makeRun({ project, runId }));
    writeArchivedSidecar(orchHome, project, runId, 'log.jsonl', '{"kind":"log"}');

    const result = controller.archivedRun(project, runId);
    expect(result?.runId).toBe(runId);
  });
});

// #349: `isPlausibleRun` checks only that `queue` is an array, so a hand-edited or pre-`verification` run file used to hand `toArchiveEntry` an item with no
// `verification` array — a TypeError, and a 500 for the whole Archive page. The reader now normalises each queue item where it reads the file.
describe('a queue item without a well-formed verification array', () => {
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  let service: OrchestratorService;
  const project = '/abs/project-v';

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-orch-archive-verif-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;
    service = new OrchestratorService(new WatchdogStateService(), new StartingRunsService());
  });

  afterEach(() => {
    process.env = { ...env };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // The item with no `verification` key at all, beside one whose rows are intact.
  function legacyRun(runId: string): Record<string, unknown> {
    const { verification: _dropped, ...bare } = queueItem({ id: 'bug-2' });
    return { ...makeRun({ project, runId }), queue: [queueItem({ id: 'bug-1' }), bare] };
  }

  it('archives a current run.json whose item lacks the key: 200-shaped, that item [] and the other intact', async () => {
    writeRunFile(orchHome, project, legacyRun('run-20260901-150701'));
    const result = await service.archive();
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].queue.map((q) => q.verification)).toEqual([[{ cmd: 'pnpm test', ok: true }], []]);
  });

  it('archives the same file under runs/, and its detail carries verification []', async () => {
    writeArchived(orchHome, project, 'run-20260831-211011.json', legacyRun('run-20260831-211011'));
    expect((await service.archive()).runs[0].queue[1].verification).toEqual([]);
    const detail = service.archivedRun(project, 'run-20260831-211011');
    expect(detail?.queue[1].verification).toEqual([]);
    expect(detail?.queue[0].verification).toEqual([verification()]);
  });

  it.each([['a string', 'x'], ['a malformed row', [{ cmd: 1 }]]])('%s becomes []', async (_label, value) => {
    writeRunFile(orchHome, project, { ...makeRun({ project }), queue: [{ ...queueItem(), verification: value }] });
    expect((await service.archive()).runs[0].queue[0].verification).toEqual([]);
  });

  it('drops a null queue entry and renders the rest', async () => {
    writeRunFile(orchHome, project, { ...makeRun({ project }), queue: [null, queueItem({ id: 'bug-9' })] });
    expect((await service.archive()).runs[0].queue.map((q) => q.id)).toEqual(['bug-9']);
  });
});

// #885: #349's repair stopped at `verification`, so a run file short of any other field a client reader dereferences still went out as it was — one item with
// no `stageAt` failed the whole Runs history. Both halves below read the file through the service, the way the archive list and the opened run do.
describe('a run file short of a field a reader dereferences (#885)', () => {
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  let service: OrchestratorService;
  const project = '/abs/project-damaged';
  const NOW = Date.parse('2026-08-31T10:00:00Z');

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-orch-archive-damaged-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;
    service = new OrchestratorService(new WatchdogStateService(), new StartingRunsService());
  });

  afterEach(() => {
    process.env = { ...env };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** What `archive()` lists for `run`: its rows without their tails, plus `current`. */
  function listed(run: OrchestratorRun): Record<string, unknown> {
    return { ...run, queue: run.queue.map((q) => ({ ...q, verification: q.verification.map(({ cmd, ok }) => ({ cmd, ok })) })), current: false };
  }

  it.each(DAMAGED_RUNS)('$name is repaired in the list and in the opened run', async ({ damage, repaired }) => {
    const runId = 'run-20260831-211011';
    const run = makeRun({ project, runId, queue: [queueItem(), queueItem({ id: 'bug-2' })] });
    writeArchived(orchHome, project, `${runId}.json`, damage(run));
    expect((await service.archive()).runs).toEqual([listed(repaired(run))]);
    expect(service.archivedRun(project, runId)).toEqual(repaired(run));
  });

  it('a healthy run beside a damaged one is handed on byte for byte', async () => {
    const healthy = makeRun({ project: '/abs/project-healthy', runId: 'run-20260831-084003', attention: [{ id: 'bug-1', kind: 'parked', detail: 'why' }] });
    writeArchived(orchHome, healthy.project, `${healthy.runId}.json`, healthy);
    const damagedId = 'run-20260831-211011';
    writeArchived(orchHome, project, `${damagedId}.json`, DAMAGED_RUNS[0].damage(makeRun({ project, runId: damagedId })));

    const { runs } = await service.archive();
    expect(runs).toHaveLength(2);
    expect(JSON.stringify(runs.find((r) => r.runId === healthy.runId))).toBe(JSON.stringify(listed(healthy)));
    expect(JSON.stringify(service.archivedRun(healthy.project, healthy.runId))).toBe(JSON.stringify(healthy));
  });

  // `Required`, so a field added to either type — an optional one too — does not compile until it is in the fixture, and the tables below then ask what a file
  // without it answers.
  const COMPLETE_ITEM: Required<RunQueueItem> = {
    ...queueItem({ note: 'merged clean', assumptions: [{ question: 'q', answer: 'a' }], questions: ['why?'], fixLoops: 1 }),
    points: 5,
    cutCommit: '02c1f4f0f24f0b497055212e84b1533cd1cbe2f9',
    usage: [
      {
        kind: 'execute',
        sessionId: 'session-1',
        model: 'claude',
        endedAt: '2026-08-31T08:50:00Z',
        costUsd: 1,
        turns: 2,
        inputTokens: 3,
        outputTokens: 4,
        cacheReadTokens: 5,
        cacheCreationTokens: 6,
        durationMs: 7
      }
    ],
    claim: { commentId: 1 },
    claimBilled: { ms: 1, tokens: 1 },
    landedAt: '2026-08-31T09:20:00Z',
    reopenedAt: '2026-08-31T09:30:00Z'
  };
  const COMPLETE_RUN: Required<OrchestratorRun> = {
    ...makeRun({ project, runId: 'run-20260831-211011', attention: [{ id: 'bug-1', kind: 'parked', detail: 'why' }], queue: [COMPLETE_ITEM] }),
    unpausedAt: '2026-08-31T09:00:00Z',
    baseTree: { path: '/abs/project-damaged', created: false },
    driver: { sessionId: 'driver-1', at: '2026-08-31T08:40:03Z' },
    reviewConfig: DEFAULT_REVIEW_CONFIG,
    fixLoopLimit: 2
  };

  /**
   * What a file without the field answers: `value` — the server fills it in; `refused` — the item, or the run, is not handed on at all; `absent` — the key
   * stays missing, with the reason no reader minds.
   */
  type Answer = { value: unknown } | 'refused' | { absent: string };

  const ITEM_ANSWERS: Record<keyof RunQueueItem, Answer> = {
    id: 'refused',
    stage: 'refused',
    title: { value: COMPLETE_ITEM.id },
    points: { absent: 'no client reader; the retro reads the file itself and takes absent for not scored' },
    stageAt: { value: {} },
    verification: { value: [] },
    questions: { value: [] },
    fixLoops: { value: 0 },
    sessionId: { absent: 'run-detail reads it as `?? null`' },
    pid: { absent: 'its one reader is the tool; the type says absent and null mean the same' },
    worktree: { absent: 'no client reader' },
    branch: { absent: 'drawn as `row.branch ?? backlog/<id>`' },
    cutCommit: { absent: 'no client reader; `backlog-resolve` reads the file itself and takes absent for unknown' },
    permissionMode: { absent: 'no client reader' },
    note: { absent: 'no client reader dereferences it' },
    assumptions: { absent: 'run-detail reads it as `?? []`' },
    usage: { absent: 'absent is a value: the run predates cost recording, and a default would draw it as measured' },
    claim: { absent: 'optional: a files run has none' },
    claimBilled: { absent: 'optional: only a re-claimed item has one' },
    landedAt: { absent: 'no client reader; the tool reads the file itself and takes absent for an item that never landed under `pr`' },
    reopenedAt: { absent: 'no client reader; `pr-draft` reads the file itself and takes absent for an issue left closed' }
  };

  const RUN_ANSWERS: Record<keyof OrchestratorRun, Answer> = {
    runId: 'refused',
    project: 'refused',
    status: 'refused',
    updatedAt: 'refused',
    queue: 'refused',
    attention: { value: [] },
    mergeMode: { value: 'merge' },
    mergeModeEffective: { value: 'merge' },
    mergeModeNote: { value: null },
    base: { value: 'main' },
    prTarget: { value: null },
    prUrl: { value: null },
    startedAt: { absent: 'every reader parses it, and an unparseable stamp already sorts last and draws no clock' },
    maxItems: { absent: 'no reader dereferences it' },
    questionMode: { absent: 'absent means `park`' },
    fixLoopLimit: { value: 2 },
    unpausedAt: { absent: 'optional: only an unpaused run has one' },
    baseTree: { absent: 'optional: only a run that merged has one' },
    driver: { absent: 'optional: an older run has none' },
    reviewConfig: { absent: 'optional: absent draws `Reviewer: default`' }
  };

  /** Everything the Runs page derives from one run, at each of the three tiers the detail sheet reads: the list's entry, the fetched file, the live poll. */
  function readEverywhere(summary: OrchestratorArchiveRun, detail: OrchestratorRun): void {
    const live = { ...detail, fresh: false, pastRuns: 0, pauseRequested: false, stopRequested: false };
    const inputs = [
      { summary, live: null, fetchedRun: null },
      { summary, live: null, fetchedRun: detail },
      { summary, live, fetchedRun: null }
    ];
    for (const input of inputs) expect(Number.isFinite(runDetailModel(input, NOW, 'UTC').fixLoopsTotal)).toBe(true);
    expect(Object.values(aggregateRuns([summary], NOW)).some(Number.isNaN)).toBe(false);
    expect(groupByDay(sortByStartedAtDesc(mergeRuns([summary], [live], [])), 'UTC')).toHaveLength(1);
    expect(queueCounts(summary).total).toBe(summary.queue.length);
  }

  function readBack(content: unknown): Promise<{ summary: OrchestratorArchiveRun | undefined; detail: OrchestratorRun | null }> {
    writeArchived(orchHome, project, `${COMPLETE_RUN.runId}.json`, content);
    return service.archive().then(({ runs }) => ({ summary: runs[0], detail: service.archivedRun(project, COMPLETE_RUN.runId) }));
  }

  // 2 is what every run before the field had, so a file that says nothing — or something no `init` writes — is served as that, and no client has to guess.
  it.each([
    [4, 4],
    [0, 2],
    [7, 2],
    ['4', 2],
    [null, 2]
  ])('a stored fixLoopLimit of %j is served as %j', async (stored, served) => {
    const { summary, detail } = await readBack({ ...COMPLETE_RUN, fixLoopLimit: stored });
    expect(detail?.fixLoopLimit).toBe(served);
    expect(summary).toBeDefined();
  });

  it.each(Object.keys(COMPLETE_ITEM) as (keyof RunQueueItem)[])('a queue item without `%s` has a defined answer and throws in no reader', async (key) => {
    const { summary, detail } = await readBack({ ...COMPLETE_RUN, queue: [without(COMPLETE_ITEM, key)] });
    if (summary === undefined || detail === null) throw new Error('one bad item must not hide its run');
    const answer = ITEM_ANSWERS[key];
    if (answer === 'refused') expect(detail.queue).toEqual([]);
    else if ('value' in answer) expect(detail.queue[0][key]).toEqual(answer.value);
    else expect(detail.queue[0]).not.toHaveProperty(key);
    readEverywhere(summary, detail);
  });

  it.each(Object.keys(COMPLETE_RUN) as (keyof OrchestratorRun)[])('a run without `%s` has a defined answer and throws in no reader', async (key) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { summary, detail } = await readBack(without(COMPLETE_RUN, key));
    warn.mockRestore();
    const answer = RUN_ANSWERS[key];
    if (answer === 'refused') {
      expect([summary, detail]).toEqual([undefined, null]);
      return;
    }
    if (summary === undefined || detail === null) throw new Error(`a run without ${key} must still be listed`);
    if ('value' in answer) expect(detail[key]).toEqual(answer.value);
    else expect(detail).not.toHaveProperty(key);
    readEverywhere(summary, detail);
  });
});

/**
 * #761 F1 — the machine-wide `usage-hold.json` (#628) sits in `orchHome()` beside the project dirs. Only DIRECTORIES are project dirs (`projectDirNames`), so
 * the file is neither a project with an unreadable `run.json` nor an allowlist entry `archivedRun` accepts.
 */
function writeUsageHold(orchHome: string): void {
  mkdirSync(orchHome, { recursive: true });
  writeFileSync(
    join(orchHome, 'usage-hold.json'),
    JSON.stringify({
      until: new Date(Date.now() + 3_600_000).toISOString(),
      resetKnown: true,
      detectedAt: new Date().toISOString(),
      rateLimitType: 'five_hour',
      message: 'limit',
      source: { project: '/abs/project-a', runId: 'run-20260901-150701', itemId: 'task-9', transcript: '/l/task-9.jsonl' }
    })
  );
}

describe('OrchestratorService and the usage-hold file in orchHome() (#761)', () => {
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  let service: OrchestratorService;
  let warnSpy: jest.SpyInstance;
  const project = '/abs/project-a';

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-orch-hold-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;
    service = new OrchestratorService(new WatchdogStateService(), new StartingRunsService());
    writeCurrent(orchHome, makeRun({ project, runId: 'run-20260901-150701' }));
    writeArchived(orchHome, project, 'run-20260831-211011.json', makeRun({ project, runId: 'run-20260831-211011' }));
    writeUsageHold(orchHome);
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    process.env = { ...env };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("runs() returns exactly the one project's run, with no warning", () => {
    const payload = service.runs();
    expect(payload.runs.map((r) => r.runId)).toEqual(['run-20260901-150701']);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("archive() returns that project's runs, with no warning", async () => {
    const { runs } = await service.archive();
    expect(runs.map((r) => r.runId)).toEqual(['run-20260901-150701', 'run-20260831-211011']);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("localRunIds() returns only that project's run ids", () => {
    expect([...service.localRunIds()].sort()).toEqual(['run-20260831-211011', 'run-20260901-150701']);
  });

  it("archivedRun('usage-hold.json', <a valid run id>) is null, without a warning", () => {
    expect(service.archivedRun('usage-hold.json', 'run-20260901-150701')).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a project DIRECTORY without run.json still warns, once however often it is read', () => {
    mkdirSync(join(orchHome, encodeURIComponent('/abs/empty-project')), { recursive: true });
    service.runs();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain(encodeURIComponent('/abs/empty-project'));
    service.runs();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

/** #934 — the board polls `runs()` every 5 s, so a bad run file is logged when it goes bad, never per read. What each read returns is unchanged. */
describe('OrchestratorService logs a bad run file once (#934)', () => {
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  let service: OrchestratorService;
  let warnSpy: jest.SpyInstance;
  const project = '/abs/project-bad';
  const other = '/abs/project-bad-too';
  const runId = 'run-20260901-150701';

  const corrupt = (which = project, text = 'not json') => writeRunFile(orchHome, which, text);
  const lines = () => warnSpy.mock.calls.map((c) => String(c[0]));

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-orch-warn-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;
    service = new OrchestratorService(new WatchdogStateService(), new StartingRunsService());
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    process.env = { ...env };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('three reads of one invalid run.json are one warning, and every read still skips it', () => {
    corrupt();
    for (let i = 0; i < 3; i++) expect(service.runs().runs).toEqual([]);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain(`run.json for "${encodeURIComponent(project)}" is unreadable or not valid JSON, skipping (`);
  });

  it('a file repaired, read and broken again is a second warning', () => {
    corrupt();
    service.runs();
    writeCurrent(orchHome, makeRun({ project, runId }));
    expect(service.runs().runs.map((r) => r.runId)).toEqual([runId]);
    corrupt();
    service.runs();
    service.runs();
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toBe(lines()[0]);
  });

  it('a file that is bad in another way is a second warning', () => {
    corrupt();
    service.runs();
    corrupt(project, '{}');
    service.runs();
    service.runs();
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toContain('parsed but is not a run, skipping');
  });

  it('one bad file read through runs(), archive() and archivedRun() is one warning', async () => {
    corrupt();
    service.runs();
    expect((await service.archive()).runs).toEqual([]);
    expect(service.archivedRun(project, runId)).toBeNull();
    expect(lines()).toHaveLength(1);
  });

  it('two project directories with a bad run.json are one warning each', () => {
    corrupt();
    corrupt(other);
    service.runs();
    service.runs();
    expect(lines()).toHaveLength(2);
    for (const which of [project, other]) expect(lines().filter((l) => l.includes(`"${encodeURIComponent(which)}"`))).toHaveLength(1);
  });

  it.each([
    ['runs()', () => service.runs()],
    ['archive()', () => service.archive()]
  ])('a project directory that goes away and comes back bad is a second warning, forgotten by %s', async (_name, read) => {
    corrupt();
    writeCurrent(orchHome, makeRun({ project: other, runId }));
    await read();
    rmSync(projectDir(orchHome, project), { recursive: true });
    await read();
    corrupt();
    await read();
    expect(lines()).toHaveLength(2);
  });

  it('the whole orchestrator home going away forgets every file', () => {
    corrupt();
    service.runs();
    rmSync(orchHome, { recursive: true });
    service.runs();
    corrupt();
    service.runs();
    expect(lines()).toHaveLength(2);
  });
});

/**
 * #761 F2 — `archive()` parses each ARCHIVED run file once per `(mtimeMs, size)`, `stat`ing it per request; `run.json` is read fresh every time. One service
 * instance per case, because the memo is an instance field.
 */
describe('OrchestratorService.archive memo (#761)', () => {
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  let service: OrchestratorService;
  const project = '/abs/project-memo';
  const runId = 'run-20260101-000000';

  function archivedPath(file = `${runId}.json`): string {
    return join(projectDir(orchHome, project), 'runs', file);
  }

  // A whole-second mtime, so `utimesSync` can put it back exactly: a filesystem's sub-millisecond mtime does not survive a round trip through a Date.
  const MTIME_S = 1_767_225_600;

  // Rewrites `path` with `title` and sets its mtime to MTIME_S (or MTIME_S + shiftMs), returning the new byte length.
  function rewrite(path: string, title: string, shiftMs = 0): number {
    writeFileSync(path, JSON.stringify(makeRun({ project, runId, queue: [queueItem({ title })] }), null, 2));
    utimesSync(path, MTIME_S + shiftMs / 1000, MTIME_S + shiftMs / 1000);
    return statSync(path).size;
  }

  function titleOf(runs: { runId: string; current: boolean; queue: { title: string }[] }[], current = false): string | undefined {
    return runs.find((r) => r.runId === runId && r.current === current)?.queue[0].title;
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-orch-memo-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;
    service = new OrchestratorService(new WatchdogStateService(), new StartingRunsService());
    writeArchived(orchHome, project, `${runId}.json`, makeRun({ project, runId, queue: [queueItem({ title: 'A' })] }));
    utimesSync(archivedPath(), MTIME_S, MTIME_S);
  });

  afterEach(() => {
    process.env = { ...env };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('serves an unchanged file from the memo', async () => {
    const size = statSync(archivedPath()).size;
    expect(titleOf((await service.archive()).runs)).toBe('A');
    expect(rewrite(archivedPath(), 'B')).toBe(size);
    expect(titleOf((await service.archive()).runs)).toBe('A');
  });

  it('re-reads a file whose mtime changed', async () => {
    await service.archive();
    rewrite(archivedPath(), 'B', 5_000);
    expect(titleOf((await service.archive()).runs)).toBe('B');
  });

  it('re-reads a file whose size changed', async () => {
    const size = statSync(archivedPath()).size;
    await service.archive();
    expect(rewrite(archivedPath(), 'a longer title')).not.toBe(size);
    expect(titleOf((await service.archive()).runs)).toBe('a longer title');
  });

  it('never memoes run.json', async () => {
    writeCurrent(orchHome, makeRun({ project, runId, queue: [queueItem({ title: 'A' })] }));
    const current = join(projectDir(orchHome, project), 'run.json');
    expect(titleOf((await service.archive()).runs, true)).toBe('A');
    const size = statSync(current).size;
    utimesSync(current, MTIME_S, MTIME_S);
    expect(titleOf((await service.archive()).runs, true)).toBe('A');
    writeFileSync(current, JSON.stringify(makeRun({ project, runId, queue: [queueItem({ title: 'B' })] }), null, 2));
    utimesSync(current, MTIME_S, MTIME_S);
    expect(statSync(current).size).toBe(size);
    expect(titleOf((await service.archive()).runs, true)).toBe('B');
  });

  it('never memoes a failure, and logs it once', async () => {
    writeArchived(orchHome, project, 'run-20260102-000000.json', 'not json');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await service.archive();
      await service.archive();
      expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('run-20260102-000000.json'))).toHaveLength(1);
      writeArchived(orchHome, project, 'run-20260102-000000.json', makeRun({ project, runId: 'run-20260102-000000' }));
      const { runs } = await service.archive();
      expect(runs.map((r) => r.runId)).toContain('run-20260102-000000');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('drops a deleted file from the payload', async () => {
    writeArchived(orchHome, project, 'run-20260102-000000.json', makeRun({ project, runId: 'run-20260102-000000' }));
    expect((await service.archive()).runs).toHaveLength(2);
    unlinkSync(archivedPath('run-20260102-000000.json'));
    expect((await service.archive()).runs.map((r) => r.runId)).toEqual([runId]);
    // And it leaves the memo, which never outgrows the archive on disk. Read through a cast: the memo is private on purpose.
    expect((service as unknown as { archiveMemo: Map<string, unknown> }).archiveMemo.size).toBe(1);
  });
});
