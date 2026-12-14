import { checkWidgets } from 'lookout-widgets/testkit';

import { createBacklogHub, openPrs, openTotal, projectRows, projectSubtitle, runStatus } from '../../server/src/hub/hub-widgets';
import rawFixture from '../fixtures/orchestrator-run.json';
import type { OrchestratorRun, OrchestratorRunsPayload, PrRepoView, ProjectSummary, PullRequestsPayload, RunStage, SectionCounts } from '../../shared/types';

/**
 * The four Lookout hub tiles (#249), fed by fixture getters — no Nest, no disk. The reductions are hit directly; `checkWidgets` from the package's own
 * testkit proves the served shapes satisfy contract v1, and its import is also the proof that `server/src/hub/lookout-widgets.d.ts` resolves under ts-jest.
 */

const fixture = rawFixture as OrchestratorRun;
type LocalRun = OrchestratorRunsPayload['runs'][number];

function project(name: string, counts: Partial<SectionCounts> = {}, over: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    name,
    path: `/home/dev/${name}`,
    createdAt: '2026-08-26T00:00:00.000Z',
    missing: false,
    counts: { bugs: 0, tasks: 0, ideas: 0, refactors: 0, 'out-of-scope': 0, ...counts },
    source: 'files',
    repo: null,
    polledAt: null,
    ...over
  } as ProjectSummary;
}

function run(projectPath: string, status: OrchestratorRun['status'], fresh: boolean, stages: RunStage[] = ['merged']): LocalRun {
  return {
    ...fixture,
    project: projectPath,
    status,
    queue: stages.map((stage, i) => ({ ...fixture.queue[0], id: `item-${i}`, stage })),
    fresh,
    pastRuns: 0,
    pauseRequested: false,
    stopRequested: false
  };
}

const payload = (...runs: LocalRun[]): OrchestratorRunsPayload => ({ runs, starting: [] }) as unknown as OrchestratorRunsPayload;

const NO_TOKEN: PullRequestsPayload = { token: false, repos: [] };

const hub = (projects: ProjectSummary[], runs: OrchestratorRunsPayload, prs: PullRequestsPayload = NO_TOKEN) =>
  createBacklogHub({ projects: async () => projects, runs: () => runs, prs: async () => prs });

/** One repo's PR view: read once successfully, `total` open PRs, nothing else of note. */
function repo(name: string, total: number, over: Partial<PrRepoView> = {}): PrRepoView {
  return {
    repo: name,
    polledAt: '2026-12-02T10:00:00.000Z',
    access: 'ok',
    detail: null,
    syncOff: null,
    methods: ['squash'],
    autoMergeAllowed: false,
    prs: [],
    total,
    truncated: false,
    checksDetail: null,
    ...over
  };
}

const prs = (...repos: PrRepoView[]): PullRequestsPayload => ({ token: true, repos });

describe('hub widgets', () => {
  describe('checkWidgets (contract v1, from the package testkit)', () => {
    it('finds nothing wrong with zero projects and no runs', async () => {
      expect(await checkWidgets(hub([], payload()))).toEqual([]);
    });

    it('finds nothing wrong with a mixed fixture and a crashed run', async () => {
      const projects = [
        project('app', { bugs: 2 }),
        project('gone', {}, { missing: true, source: null }),
        project('odd', {}, { source: 'unsupported' })
      ];
      expect(await checkWidgets(hub(projects, payload(run('/home/dev/app', 'running', false))))).toEqual([]);
    });

    it('finds nothing wrong with a mixed PR payload', async () => {
      const mixed = prs(repo('a/x', 4), repo('a/y', 1), repo('a/z', 3, { access: 'forbidden' }));
      expect(await checkWidgets(hub([], payload(), mixed))).toEqual([]);
    });
  });

  it('serves a contract-1 catalog naming backlog-manager, the four widgets in order, and no icon', async () => {
    const reply = await hub([], payload()).handle({ method: 'GET', path: '/api/hub/widgets', query: new URLSearchParams() });
    expect(reply?.status).toBe(200);
    const catalog = reply?.json as { contract: number; app: Record<string, unknown>; widgets: { id: string }[] };
    expect(catalog.contract).toBe(1);
    expect(catalog.app.name).toBe('backlog-manager');
    expect(catalog.app).not.toHaveProperty('icon');
    expect(catalog.widgets.map((w) => w.id)).toEqual(['open-total', 'projects', 'run', 'prs']);
  });

  it('opens the board from the two work widgets and Open PRs, and Runs › History from the Orchestrator', async () => {
    const reply = await hub([], payload()).handle({ method: 'GET', path: '/api/hub/widgets', query: new URLSearchParams() });
    const catalog = reply?.json as { widgets: { id: string; open?: string }[] };
    expect(Object.fromEntries(catalog.widgets.map((w) => [w.id, w.open]))).toEqual({
      'open-total': '/',
      projects: '/',
      run: '/?section=runs&runs=history',
      prs: '/?section=github&github=prs'
    });
  });

  describe('open-total', () => {
    it('sums bugs and tasks across projects, ignoring ideas and refactors, and warns on any bug', () => {
      const projects = [project('a', { bugs: 2, tasks: 3, ideas: 4, refactors: 1 }), project('b', { tasks: 1, ideas: 5 })];
      expect(openTotal(projects)).toEqual({ value: 6, caption: '2 bugs · 4 tasks', tone: 'warn' });
    });

    it('is ok with one task and no bugs, singular noun', () => {
      expect(openTotal([project('a', { tasks: 1 })])).toEqual({ value: 1, caption: '0 bugs · 1 task', tone: 'ok' });
    });

    it('is 0 and ok with zero projects', () => {
      expect(openTotal([])).toMatchObject({ value: 0, tone: 'ok' });
    });
  });

  describe('projects', () => {
    it('lists the non-zero open sections in board order', () => {
      expect(projectSubtitle(project('a', { bugs: 2, tasks: 1, ideas: 3, refactors: 0 }))).toBe('2 bugs · 1 task · 3 ideas');
    });

    it('says nothing open when every section is zero', () => {
      expect(projectSubtitle(project('a', { 'out-of-scope': 7 }))).toBe('nothing open');
    });

    it('names a lone refactor in the singular', () => {
      expect(projectSubtitle(project('a', { refactors: 1 }))).toBe('1 refactor');
    });

    it('marks a missing project error and an unsupported one warn, each with its own subtitle', () => {
      const { rows } = projectRows([project('gone', {}, { missing: true, source: null }), project('odd', { bugs: 3 }, { source: 'unsupported' })]);
      expect(rows.map((r) => [r.status, r.subtitle])).toEqual([
        ['error', 'no backlog/ directory'],
        ['warn', 'unsupported source']
      ]);
    });

    it('keys rows by path, so two projects sharing a name stay two rows, and totals the project count', () => {
      const list = projectRows([project('app', {}, { path: '/a/app' }), project('app', {}, { path: '/b/app' }), project('c')]);
      expect(list.rows.map((r) => [r.id, r.title, r.status])).toEqual([
        ['/a/app', 'app', 'ok'],
        ['/b/app', 'app', 'ok'],
        ['/home/dev/c', 'c', 'ok']
      ]);
      expect(list.total).toBe(3);
    });
  });

  describe('run', () => {
    it('is idle / no run with no runs, and carries no detail and no lines', () => {
      expect(runStatus(payload())).toEqual({ state: 'idle', label: 'no run' });
    });

    it('treats finished runs as history: done + failed is idle', () => {
      expect(runStatus(payload(run('/p/a', 'done', true), run('/p/b', 'failed', false)))).toEqual({ state: 'idle', label: 'no run' });
    });

    it('is ok / running for a fresh run whose items are all dispatched or merged, one line with its progress', () => {
      expect(runStatus(payload(run('/p/a', 'running', true, ['dispatched', 'merged'])))).toEqual({
        state: 'ok',
        label: 'running',
        lines: [{ label: 'a', value: '1/2', state: 'ok' }]
      });
    });

    it('is warn / needs a person for a fresh run holding a parked item, and a parked item counts as finished', () => {
      expect(runStatus(payload(run('/p/a', 'running', true, ['merged', 'parked'])))).toEqual({
        state: 'warn',
        label: 'needs a person',
        lines: [{ label: 'a', value: '2/2', state: 'warn' }]
      });
    });

    it('is warn / paused for a paused run', () => {
      expect(runStatus(payload(run('/p/a', 'paused', true)))).toEqual({ state: 'warn', label: 'paused', lines: [{ label: 'a', value: '1/1', state: 'warn' }] });
    });

    it('is error / crashed for a stale running run', () => {
      expect(runStatus(payload(run('/p/a', 'running', false)))).toEqual({ state: 'error', label: 'crashed', lines: [{ label: 'a', value: '1/1', state: 'error' }] });
    });

    it('reads 0/0 for a run with an empty queue', () => {
      expect(runStatus(payload(run('/p/a', 'running', true, [])))).toMatchObject({ lines: [{ label: 'a', value: '0/0' }] });
    });

    it('lets a crash outrank a pause, and lists the crashed project first', () => {
      expect(runStatus(payload(run('/p/a', 'running', false), run('/p/b', 'paused', true)))).toEqual({
        state: 'error',
        label: 'crashed',
        lines: [
          { label: 'a', value: '1/1', state: 'error' },
          { label: 'b', value: '1/1', state: 'warn' }
        ]
      });
    });

    it('keeps run order when a pause and a parked item tie at warn, and the label is the first met', () => {
      expect(runStatus(payload(run('/p/a', 'paused', true), run('/p/b', 'running', true, ['needs-answers'])))).toEqual({
        state: 'warn',
        label: 'paused',
        lines: [
          { label: 'a', value: '1/1', state: 'warn' },
          { label: 'b', value: '1/1', state: 'warn' }
        ]
      });
    });

    it('counts merged and failed as finished, pending and reviewing as not', () => {
      expect(runStatus(payload(run('/p/a', 'running', true, ['merged', 'failed', 'pending', 'reviewing'])))).toMatchObject({ lines: [{ value: '2/4' }] });
    });

    it('keeps ungroomed and skipped items out of both numbers and names them, so a run with nothing done never reads as most of the way there', () => {
      // run-20261214-114048: four items refused at preflight and one in flight read 4/5.
      const stages: RunStage[] = ['ungroomed', 'ungroomed', 'ungroomed', 'ungroomed', 'dispatched'];
      expect(runStatus(payload(run('/p/a', 'running', true, stages)))).toMatchObject({ lines: [{ value: '0/1 · 4 not run' }] });
      expect(runStatus(payload(run('/p/a', 'running', true, ['skipped', 'merged', 'reviewing'])))).toMatchObject({ lines: [{ value: '1/2 · 1 not run' }] });
    });

    it('reads 0/0 and the not-run count when the run let every item go unworked', () => {
      expect(runStatus(payload(run('/p/a', 'running', true, ['ungroomed', 'skipped'])))).toMatchObject({ lines: [{ value: '0/0 · 2 not run' }] });
    });

    it('counts the five worked exits as finished, none of the eight claimed stages, and the two never-worked exits as not run', () => {
      const all: RunStage[] = [
        'pending',
        'preflight',
        'dispatched',
        'inspecting',
        'reviewing',
        'fixing',
        'verifying',
        'merging',
        'merged',
        'branched',
        'failed',
        'skipped',
        'needs-answers',
        'ungroomed',
        'parked'
      ];
      expect(runStatus(payload(run('/p/a', 'running', true, all)))).toMatchObject({ lines: [{ value: '5/13 · 2 not run' }] });
    });

    it('orders lines worst first, ties in run order, and gives a finished run no line', () => {
      const r = runStatus(payload(run('/p/a', 'running', true), run('/p/b', 'paused', true), run('/p/c', 'done', true), run('/p/d', 'running', false)));
      expect(r.label).toBe('crashed');
      expect(r.lines?.map((l) => l.label)).toEqual(['d', 'b', 'a']);
    });

    it('counts a stage it does not know as finished', () => {
      const r = runStatus(payload(run('/p/a', 'running', true, ['legacy-stage' as RunStage, 'pending'])));
      expect(r).toMatchObject({ lines: [{ value: '1/2' }] });
    });

    it('gives two projects with the same name a line each, in run order', () => {
      const r = runStatus(payload(run('/x/p', 'running', true, ['merged']), run('/y/p', 'running', true, ['pending'])));
      expect(r.lines).toEqual([
        { label: 'p', value: '1/1', state: 'ok' },
        { label: 'p', value: '0/1', state: 'ok' }
      ]);
    });

    it('never sends detail while there are lines', () => {
      const cases = [
        payload(run('/p/a', 'running', true)),
        payload(run('/p/a', 'paused', true)),
        payload(run('/p/a', 'running', false), run('/p/b', 'paused', true))
      ];
      for (const c of cases) expect('detail' in runStatus(c)).toBe(false);
    });

    it('ignores remote runs: only this machine\'s run files count', () => {
      const p = { ...payload(), remote: [{ project: '/p/far', status: 'running' }] } as unknown as OrchestratorRunsPayload;
      expect(runStatus(p)).toEqual({ state: 'idle', label: 'no run' });
    });
  });

  describe('prs', () => {
    const line = (label: string, value: number, state: 'ok' | 'warn' | 'error') => ({ label, value: String(value), state });

    it('is idle / GitHub not connected with no token', () => {
      expect(openPrs(NO_TOKEN)).toEqual({ state: 'idle', label: 'GitHub not connected' });
    });

    it('is idle / no GitHub repos with a token and no repos', () => {
      expect(openPrs(prs())).toEqual({ state: 'idle', label: 'no GitHub repos' });
    });

    it('is idle / no open PRs when every read repo has none', () => {
      expect(openPrs(prs(repo('a/x', 0), repo('a/y', 0)))).toEqual({ state: 'idle', label: 'no open PRs' });
    });

    it('is ok with one PR in one repo', () => {
      expect(openPrs(prs(repo('a/x', 1)))).toEqual({ state: 'ok', label: '1 open', lines: [line('x', 1, 'ok')] });
    });

    it('colours each repo by its own count and the headline by the worst', () => {
      expect(openPrs(prs(repo('a/x', 2), repo('a/y', 1)))).toEqual({
        state: 'warn',
        label: '3 open',
        lines: [line('x', 2, 'warn'), line('y', 1, 'ok')]
      });
    });

    it('orders lines by count, highest first, and lets a 4 make the headline error', () => {
      expect(openPrs(prs(repo('a/x', 1), repo('a/y', 4), repo('a/z', 3)))).toEqual({
        state: 'error',
        label: '8 open',
        lines: [line('y', 4, 'error'), line('z', 3, 'warn'), line('x', 1, 'ok')]
      });
    });

    it('stays ok when many repos have one PR each, however large the total', () => {
      const names = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'];
      expect(openPrs(prs(...names.map((n) => repo(`a/${n}`, 1))))).toEqual({
        state: 'ok',
        label: '7 open',
        lines: names.map((n) => line(n, 1, 'ok'))
      });
    });

    it('keeps payload order on a tie', () => {
      expect(openPrs(prs(repo('a/y', 2), repo('a/x', 2)))).toEqual({
        state: 'warn',
        label: '4 open',
        lines: [line('y', 2, 'warn'), line('x', 2, 'warn')]
      });
    });

    it('leaves out a forbidden repo', () => {
      expect(openPrs(prs(repo('a/x', 3, { access: 'forbidden' }), repo('a/y', 1)))).toEqual({
        state: 'ok',
        label: '1 open',
        lines: [line('y', 1, 'ok')]
      });
    });

    it('still counts a rate-limited repo by its last known total', () => {
      expect(openPrs(prs(repo('a/x', 2, { access: 'rate-limited', detail: 'asleep until 11:00' }), repo('a/y', 0)))).toEqual({
        state: 'warn',
        label: '2 open',
        lines: [line('x', 2, 'warn')]
      });
    });

    it('labels two line-getting repos that share a short name by owner/repo', () => {
      expect(openPrs(prs(repo('a/x', 1), repo('b/x', 2)))).toEqual({
        state: 'warn',
        label: '3 open',
        lines: [line('b/x', 2, 'warn'), line('a/x', 1, 'ok')]
      });
    });

    it('keeps the short name when the namesake has no PRs', () => {
      expect(openPrs(prs(repo('a/x', 1), repo('b/x', 0)))).toEqual({ state: 'ok', label: '1 open', lines: [line('x', 1, 'ok')] });
    });

    it('counts total, not the 100 rows the read holds', () => {
      expect(openPrs(prs(repo('a/x', 150, { truncated: true })))).toEqual({ state: 'error', label: '150 open', lines: [line('x', 150, 'error')] });
    });

    it('cannot read PRs when no counted repo has ever been read, with the first detail', () => {
      const never = prs(
        repo('a/x', 0, { polledAt: null, access: 'error', detail: 'boom' }),
        repo('a/y', 0, { polledAt: null, access: 'rate-limited', detail: 'sleeps' })
      );
      expect(openPrs(never)).toEqual({ state: 'warn', label: 'cannot read PRs', detail: 'boom' });
    });

    it('cannot read PRs when every repo is forbidden or not found, and sends no detail when none is set', () => {
      expect(openPrs(prs(repo('a/x', 2, { access: 'forbidden' }), repo('a/y', 1, { access: 'not-found' })))).toEqual({
        state: 'warn',
        label: 'cannot read PRs'
      });
    });

    it('counts the readable repos when only some have been read', () => {
      expect(openPrs(prs(repo('a/x', 0, { polledAt: null, access: 'error', detail: 'boom' }), repo('a/y', 2)))).toEqual({
        state: 'warn',
        label: '2 open',
        lines: [line('y', 2, 'warn')]
      });
    });

    it('takes the first non-null detail, not the first repo\'s', () => {
      const never = prs(repo('a/x', 0, { polledAt: null, access: 'error' }), repo('a/y', 0, { polledAt: null, access: 'rate-limited', detail: 'sleeps' }));
      expect(openPrs(never)).toEqual({ state: 'warn', label: 'cannot read PRs', detail: 'sleeps' });
    });

    it('takes the detail from an excluded repo too', () => {
      expect(openPrs(prs(repo('a/x', 0, { access: 'forbidden', detail: 'no access' }), repo('a/y', 0, { access: 'not-found' })))).toEqual({
        state: 'warn',
        label: 'cannot read PRs',
        detail: 'no access'
      });
    });

    it('widens only the colliding labels to owner/repo', () => {
      expect(openPrs(prs(repo('a/x', 1), repo('b/x', 2), repo('a/y', 3)))).toEqual({
        state: 'warn',
        label: '6 open',
        lines: [line('y', 3, 'warn'), line('b/x', 2, 'warn'), line('a/x', 1, 'ok')]
      });
    });

    it('still counts a repo whose last read failed after an earlier success', () => {
      expect(openPrs(prs(repo('a/x', 2, { access: 'error', detail: 'boom' })))).toEqual({ state: 'warn', label: '2 open', lines: [line('x', 2, 'warn')] });
    });

    it('bands 1 ok, 2 and 3 warn, 4 error', () => {
      expect(openPrs(prs(repo('a/one', 1), repo('a/two', 2), repo('a/three', 3), repo('a/four', 4)))?.lines).toEqual([
        line('four', 4, 'error'),
        line('three', 3, 'warn'),
        line('two', 2, 'warn'),
        line('one', 1, 'ok')
      ]);
    });
  });
});
