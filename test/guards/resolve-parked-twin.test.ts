import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { OrchestratorService } from '../../server/src/orchestrator/orchestrator.service';
import {
  ABORT_MARK,
  RESOLVE_LOCK_TTL_MS,
  RESOLVE_PARKED_STATES,
  ResolveFiles,
  UNFINISHED_STATES,
  isRunId,
  limitOf,
  orderRuns,
  parkedIn,
  reasonOf,
  resolveParkedHome,
  resolvePaths,
  rowOf,
  sourceOf,
  verificationRed
} from '../../server/src/agents/resolve-parked.util';
import { runMjs } from '../helpers/mjs-twin';

/**
 * #251: the board reads what `resolve.mjs` writes and judges the same run files, and the server never imports a skill's tools, so
 * `server/src/agents/resolve-parked.util.ts` holds a COPY of the rules in `skills/backlog-resolve/tools/resolve-lib.mjs`. This suite RUNS the tool's side and
 * compares. A red case means the two sides disagree: change BOTH copies, never only the one named in the failure.
 *
 * What a drift costs: a path rule, and the board shows nothing while a session works; a picking rule, and the board offers an item the session then refuses, or
 * shows a reason and a hint from another run than the one the session reads.
 */

const LIB = { lib: 'skills/backlog-resolve/tools/resolve-lib.mjs' };

const envWith = (over: Record<string, string>): NodeJS.ProcessEnv => {
  const { BM_RESOLVE_PARKED_HOME: _home, BM_ORCH_HOME: _orch, ...rest } = process.env;
  return { ...rest, ...over };
};

describe('resolve-parked twin: names and constants', () => {
  it('the home: the override, and the default under the home directory', () => {
    const tool = (env: NodeJS.ProcessEnv): string => runMjs(LIB, 'return m.lib.resolveHome();', null, env);
    expect(tool(envWith({ BM_RESOLVE_PARKED_HOME: '/state/rp' }))).toBe('/state/rp');
    expect(resolveParkedHome({ BM_RESOLVE_PARKED_HOME: '/state/rp' })).toBe('/state/rp');
    const fallback = join(homedir(), '.backlog-manager', 'resolve-parked');
    expect(tool(envWith({ BM_RESOLVE_PARKED_HOME: '' }))).toBe(fallback);
    expect(resolveParkedHome({ BM_RESOLVE_PARKED_HOME: '' })).toBe(fallback);
  });

  it('the project directory, the lock and the progress file', () => {
    const [project, runId] = ['/work/my app # 1', 'run-20261223-134153'];
    const expected = { lockFile: '/rp/%2Fwork%2Fmy%20app%20%23%201/lock', progressFile: `/rp/%2Fwork%2Fmy%20app%20%23%201/${runId}.json` };
    expect(runMjs(LIB, 'return m.lib.paths(input.home, input.project, input.runId);', { home: '/rp', project, runId })).toEqual(expected);
    expect(resolvePaths('/rp', project, runId)).toEqual(expected);
  });

  it('what a run id looks like', () => {
    const cases: [unknown, boolean][] = [
      ['run-20261223-134153', true],
      ['run-20261223-134153-2', false],
      ['run-20261223-134153\n', false],
      ['../run-20261223-134153', false],
      ['run-2026-1', false],
      ['', false],
      [7, false],
      [null, false]
    ];
    const values = cases.map(([value]) => value);
    const expected = cases.map(([, ok]) => ok);
    expect(runMjs(LIB, 'return input.map(m.lib.isRunId);', values)).toEqual(expected);
    expect(values.map(isRunId)).toEqual(expected);
  });

  it("the states, the ones only a live session can be in, the lock's time limit and the words abort adds", () => {
    const tool = runMjs(LIB, 'const { STATES, UNFINISHED, LOCK_TTL_MS, ABORT_MARK } = m.lib; return { STATES, UNFINISHED, LOCK_TTL_MS, ABORT_MARK };');
    expect(tool).toEqual({
      STATES: ['checking', 'asks', 'working', 'pr-open', 'closed', 'held', 'left'],
      UNFINISHED: ['checking', 'asks', 'working'],
      LOCK_TTL_MS: 10_800_000,
      ABORT_MARK: 'KEPT by abort'
    });
    expect({ STATES: RESOLVE_PARKED_STATES, UNFINISHED: UNFINISHED_STATES, LOCK_TTL_MS: RESOLVE_LOCK_TTL_MS, ABORT_MARK }).toEqual(tool);
  });
});

// --- one set of run files, read by both sides ---------------------------------------------------------------------------------------------------------------

const PROJECT = '/work/app';
const GREEN = [{ cmd: 'pnpm test', ok: true, tail: '' }];
const RED = [{ cmd: 'pnpm test', ok: false, tail: '' }];

const row = (id: string, over: object = {}): object => ({
  id,
  title: `Item ${id}`,
  stage: 'parked',
  sessionId: null,
  worktree: null,
  branch: `backlog/${id}`,
  permissionMode: null,
  fixLoops: 0,
  stageAt: {},
  verification: GREEN,
  questions: [],
  note: null,
  assumptions: [],
  ...over
});
const parked = (id: string, detail: string, kind = 'parked'): object => ({ id, kind, detail });

interface RunFile {
  file: string;
  run: { runId: string; startedAt: string; queue: object[]; attention: object[] } & Record<string, unknown>;
}

const run = (file: string, runId: string, startedAt: string, queue: object[], attention: object[], over: object = {}): RunFile => ({
  file,
  run: { runId, project: PROJECT, status: 'done', startedAt, updatedAt: startedAt, base: 'main', maxItems: null, driver: null, queue, attention, ...over }
});

const FIRST = 'run-20261201-100000';
const TWIN = 'run-20261202-100000';
const LIMIT4 = 'run-20261203-100000';
const LAST = 'run-20261204-100000';

/** 41 is parked in three runs and its newest names no branch; 42's story is in the second file of one run id; 43 ran with a limit of four; 44 was finished. */
const RUNS: RunFile[] = [
  run('runs/' + FIRST + '.json', FIRST, '2026-12-01T10:00:00Z', [row('41', { fixLoops: 1 }), row('44'), row('45')], [parked('41', 'the first try'), parked('45', 'a')]),
  run('runs/' + TWIN + '.json', TWIN, '2026-12-02T10:00:00Z', [row('42', { fixLoops: 1 })], [parked('42', 'the older file')]),
  run(
    'runs/' + TWIN + '-2.json',
    TWIN,
    '2026-12-02T10:00:00Z',
    [row('#42', { fixLoops: 2, verification: [...GREEN, ...RED] }), row('41', { fixLoops: 2, verification: [...RED, ...GREEN] })],
    [parked('#42', 'the newer file'), parked('42', 'worktree /x KEPT by abort: it holds work'), parked('41', '2 fix loops (limit 2), still: x', 'fix-exhausted')]
  ),
  run('runs/' + LIMIT4 + '.json', LIMIT4, '2026-12-03T10:00:00Z', [row('43', { fixLoops: 2, verification: RED }), row('44', { stage: 'merged' })], [parked('43', 'red')], {
    fixLoopLimit: 4
  }),
  run(
    'run.json',
    LAST,
    '2026-12-04T10:00:00Z',
    [row('41', { branch: null }), row('42', { branch: null }), row('bug-3'), row('45', { stage: 'skipped', branch: null })],
    [parked('41', 'its worktree is in the way'), parked('42', 'its worktree is in the way'), parked('bug-3', 'from before the move')]
  )
];

const REFUSED: Record<string, unknown> = {
  [`runs/${TWIN}-2/logs/42.refused.json`]: [{ tool_name: 'Bash', tool_input: {}, message: 'm', blocking: true }],
  [`runs/${TWIN}-2/logs/41-fix-2.refused.json`]: [{ tool_name: 'Bash', blocking: false }],
  [`runs/${TWIN}/logs/41.refused.json`]: [{ tool_name: 'Bash', blocking: true }],
  [`runs/${LIMIT4}/logs/43-fix-1.refused.json`]: [{ tool_name: 'Bash', blocking: true }],
  [`runs/${LIMIT4}/logs/430.refused.json`]: [{ tool_name: 'Bash', blocking: true }]
};

interface Picked {
  run: string;
  id: string;
  source: string;
  reason: { kind: string | null; reason: string | null };
  limit: number;
  loops: number;
  red: boolean;
  refused: boolean;
}

/** What both sides must pick, by hand: the run file an item is parked in, the one that tells its story, and what that one says. */
const EXPECTED: Picked[] = [
  {
    run: 'run.json',
    id: '41',
    source: `runs/${TWIN}-2.json`,
    reason: { kind: 'fix-exhausted', reason: '2 fix loops (limit 2), still: x' },
    limit: 2,
    loops: 2,
    red: false,
    refused: false
  },
  { run: 'run.json', id: '42', source: `runs/${TWIN}-2.json`, reason: { kind: 'parked', reason: 'the newer file' }, limit: 2, loops: 2, red: true, refused: true },
  { run: `runs/${LIMIT4}.json`, id: '43', source: `runs/${LIMIT4}.json`, reason: { kind: 'parked', reason: 'red' }, limit: 4, loops: 2, red: true, refused: true },
  { run: `runs/${FIRST}.json`, id: '45', source: `runs/${FIRST}.json`, reason: { kind: 'parked', reason: 'a' }, limit: 2, loops: 0, red: false, refused: false }
];

describe('resolve-parked twin: one set of run files, picked alike', () => {
  let orch: string;
  let dir: string;
  let saved: string | undefined;

  beforeAll(() => {
    orch = mkdtempSync(join(tmpdir(), 'resolve-parked-twin-'));
    dir = join(orch, encodeURIComponent(PROJECT));
    const write = (file: string, content: unknown): void => {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), JSON.stringify(content));
    };
    for (const { file, run: content } of RUNS) write(file, content);
    for (const [file, content] of Object.entries(REFUSED)) write(file, content);
    saved = process.env.BM_ORCH_HOME;
    process.env.BM_ORCH_HOME = orch;
  });

  afterAll(() => {
    if (saved === undefined) delete process.env.BM_ORCH_HOME;
    else process.env.BM_ORCH_HOME = saved;
    rmSync(orch, { recursive: true, force: true });
  });

  const ORDER = ['run.json', `runs/${LIMIT4}.json`, `runs/${TWIN}-2.json`, `runs/${TWIN}.json`, `runs/${FIRST}.json`];

  it('the tool', () => {
    const { order, picked } = runMjs<{ order: string[]; picked: Picked[] }>(
      LIB,
      `const { readRuns, parkedIn, sourceOf, reasonOf, limitOf, rowOf, verificationRed, refusalsOf } = m.lib;
       const runs = readRuns(input.project);
       const rel = (file) => file.slice(input.dir.length + 1);
       const picked = runs.flatMap((entry) => parkedIn(runs, entry).map((id) => {
         const source = sourceOf(runs, id, entry);
         const item = rowOf(source.run, id);
         return { run: rel(entry.file), id, source: rel(source.file), reason: reasonOf(source.run, id), limit: limitOf(source.run), loops: item.fixLoops,
           red: verificationRed(item), refused: refusalsOf(source, id).length > 0 };
       }));
       return { order: runs.map(({ file }) => rel(file)), picked };`,
      { project: PROJECT, dir },
      { ...process.env, BM_ORCH_HOME: orch }
    );
    expect(order).toEqual(ORDER);
    expect(picked).toEqual(EXPECTED);
  });

  it('the server', async () => {
    const service = new OrchestratorService({} as never, {} as never);
    const runs = orderRuns(await service.archiveFiles());
    const files = new ResolveFiles();
    expect(runs.map(({ file }) => relative(dir, file))).toEqual(ORDER);
    const picked = runs.flatMap((entry) =>
      parkedIn(runs, entry).map((id): Picked => {
        const source = sourceOf(runs, id, entry);
        const item = rowOf(source.run, id);
        return {
          run: relative(dir, entry.file),
          id,
          source: relative(dir, source.file),
          reason: reasonOf(source.run, id),
          limit: limitOf(source.run),
          loops: item?.fixLoops ?? 0,
          red: verificationRed(item),
          refused: files.refused(source.file, id)
        };
      })
    );
    expect(picked).toEqual(EXPECTED);
  });
});
