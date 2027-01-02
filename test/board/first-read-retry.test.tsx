/**
 * @jest-environment jsdom
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { act, cleanup, renderHook } from '@testing-library/react';
import * as ts from 'typescript';

import { ProjectsProvider, useProjectsContext } from '../../client/src/hooks/ProjectsContext';
import { TimeZoneProvider, useTimeZone } from '../../client/src/hooks/TimeZoneContext';
import { useAgents } from '../../client/src/hooks/useAgents';
import { useBoard } from '../../client/src/hooks/useBoard';
import { useDashboards } from '../../client/src/hooks/useDashboards';
import { useHeadlessSetting } from '../../client/src/hooks/useHeadlessSetting';
import { useOrchestratorArchive } from '../../client/src/hooks/useOrchestratorArchive';
import { useOrchestratorRuns } from '../../client/src/hooks/useOrchestratorRuns';
import { usePrMergeSettings } from '../../client/src/hooks/usePrMergeSettings';
import { FIRST_READ_RETRY_MS, withFirstReadRetry } from '../../client/src/hooks/useRefreshing';
import { useReviewPick, useReviewSetting } from '../../client/src/hooks/useReviewSetting';
import { useTicks } from '../../client/src/hooks/useTicks';
import { useWatchdog } from '../../client/src/hooks/useWatchdog';
import { DEFAULT_REVIEW_CONFIG } from '../../shared/agent';
import { DEFAULT_WATCHDOG_CONFIG } from '../../shared/types';
import type { DashboardsView, PrMergePayload, TicksPayload } from '../../shared/types';

/**
 * #1142: a surface whose FIRST read failed stayed on its "unavailable" state until somebody left the window and came back, because each hook's own `armed` is
 * worked out from the data that read never delivered. #864 (`useAgents`) and #880 (`useJiraBoard`) each repaired one hook, so the rule has one home now,
 * `withFirstReadRetry`, and one table here over every hook that reads on mount. The source scan at the end is what makes a new hook choose.
 */

interface Subject {
  name: string;
  mount: () => { unmount: () => void; result: { current: unknown } };
  /** What a URL answers once the API is back, in the world where the hook has nothing of its own to poll for. */
  body: (url: string) => unknown;
  /** The reads one request makes: `useBoard` asks for the items and the projects as a pair. */
  perRequest?: number;
  /** Window focus reads again after a good read, so a LATER read can fail. */
  focusReads?: boolean;
  /** `useAgents` retries any failed read, by its own rule (#864). */
  retriesLater?: boolean;
  /** Reads off the hook that the first good answer has landed. */
  landed: (current: never) => boolean;
}

const TICKS: TicksPayload = {
  config: { haltAfter: 3, maxPlans: 3, maxPrs: 2, lowRiskAutoMerge: false, maxUsage: null, maxPoints: null, source: 'default' },
  projects: []
};

const PR_MERGE: PrMergePayload = {
  config: { enabled: false, repos: [], mergeUnstarted: false, quietMinutes: 10, limit: 5, stuckHours: 24, source: 'default' },
  unseen: { total: 0, needsPerson: 0 },
  lastRun: null,
  scheduled: null,
  newest: null,
  error: null
} as unknown as PrMergePayload;

const DASHBOARDS: DashboardsView = {
  source: 'default',
  file: '/f',
  home: { label: 'Home' },
  dashboards: [],
  order: ['home'],
  strategy: 'prefer',
  threshold: 80
} as unknown as DashboardsView;

const SUBJECTS: Subject[] = [
  {
    name: 'useBoard',
    mount: () => renderHook(() => useBoard()),
    body: (url) => (url === '/api/items' ? { items: [], warnings: [] } : []),
    perRequest: 2,
    focusReads: true,
    landed: (c: ReturnType<typeof useBoard>) => c.items !== null && !c.error
  },
  {
    name: 'useTicks',
    mount: () => renderHook(() => useTicks({ live: false })),
    body: () => TICKS,
    focusReads: true,
    landed: (c: ReturnType<typeof useTicks>) => c.data !== null && c.error === null
  },
  {
    name: 'useWatchdog',
    mount: () => renderHook(() => useWatchdog({ live: false })),
    body: () => ({ phase: 'idle', nextTickAt: null, config: DEFAULT_WATCHDOG_CONFIG, watching: [], events: [] }),
    focusReads: true,
    landed: (c: ReturnType<typeof useWatchdog>) => c.status !== null && c.error === null
  },
  {
    name: 'usePrMergeSettings',
    mount: () => renderHook(() => usePrMergeSettings()),
    body: () => PR_MERGE,
    focusReads: true,
    landed: (c: ReturnType<typeof usePrMergeSettings>) => c.data !== null && c.error === null
  },
  {
    name: 'useDashboards',
    mount: () => renderHook(() => useDashboards()),
    body: () => DASHBOARDS,
    landed: (c: ReturnType<typeof useDashboards>) => c.view !== null && c.error === null
  },
  {
    name: 'useWholeSetting, the Orchestrator plugins card',
    mount: () => renderHook(() => useHeadlessSetting()),
    body: () => ({ config: { enabled: true, plugins: [] }, source: 'default', error: null }),
    landed: (c: ReturnType<typeof useHeadlessSetting>) => c.status === 'ok'
  },
  {
    name: 'useWholeSetting, the Reviewer card',
    mount: () => renderHook(() => useReviewSetting(true, { retryFirstRead: true })),
    body: () => DEFAULT_REVIEW_CONFIG,
    landed: (c: ReturnType<typeof useReviewSetting>) => c.status === 'ok'
  },
  {
    name: 'ProjectsProvider',
    mount: () => renderHook(() => useProjectsContext(), { wrapper: ProjectsProvider }),
    body: () => [],
    focusReads: true,
    landed: (c: ReturnType<typeof useProjectsContext>) => c.data !== null
  },
  {
    name: 'TimeZoneProvider',
    mount: () => renderHook(() => useTimeZone(), { wrapper: TimeZoneProvider }),
    body: () => ({ timeZone: 'Asia/Tokyo' }),
    focusReads: true,
    landed: (c: ReturnType<typeof useTimeZone>) => c.stored === 'Asia/Tokyo'
  },
  {
    name: 'useOrchestratorRuns',
    mount: () => renderHook(() => useOrchestratorRuns()),
    body: () => ({ runs: [], starting: [], remote: [], remoteStarting: [], usageHold: null }),
    focusReads: true,
    landed: (c: ReturnType<typeof useOrchestratorRuns>) => c.answered
  },
  {
    name: 'useOrchestratorArchive',
    mount: () => renderHook(() => useOrchestratorArchive()),
    body: () => ({ runs: [{ runId: 'r', project: '/p', current: false, queue: [] }] }),
    focusReads: true,
    landed: (c: ReturnType<typeof useOrchestratorArchive>) => c.runs.length === 1
  },
  {
    name: 'useAgents',
    mount: () => renderHook(() => useAgents()),
    body: () => ({ enabled: true, reachable: true, spawnAvailable: true, remoteAnswer: true, projectPaths: [] }),
    focusReads: true,
    retriesLater: true,
    landed: (c: ReturnType<typeof useAgents>) => c.status?.enabled === true
  }
];

let down: boolean;
let calls: string[];

beforeEach(() => {
  jest.useFakeTimers();
  down = true;
  calls = [];
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

/** `down`: what the Vite proxy answers while the API restarts. */
function serve(body: (url: string) => unknown): void {
  global.fetch = jest.fn((url: string) => {
    calls.push(url);
    const answer = down ? { ok: false, status: 500, json: () => Promise.reject(new Error('no body')) } : { ok: true, status: 200, json: () => Promise.resolve(body(url)) };
    return Promise.resolve(answer as unknown as Response);
  }) as unknown as typeof fetch;
}

const pass = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const focus = () => act(async () => void window.dispatchEvent(new Event('focus')));

describe.each(SUBJECTS)('a failed first read is asked again: $name', ({ mount, body, perRequest = 1, focusReads = false, retriesLater = false, landed }) => {
  const reads = () => calls.length / perRequest;

  it('asks nothing at 14,999 ms and once at 15,000 ms, and the good answer ends the retry', async () => {
    serve(body);
    const { result } = mount();
    await pass(0);
    expect(reads()).toBe(1);
    expect(landed(result.current as never)).toBe(false);

    await pass(14_999);
    expect(reads()).toBe(1);
    down = false;
    await pass(1);
    expect(reads()).toBe(2);
    expect(landed(result.current as never)).toBe(true);

    await pass(150_000);
    expect(reads()).toBe(2);
  });

  it('keeps asking every 15 s while the API stays down', async () => {
    serve(body);
    mount();
    await pass(0);
    await pass(45_000);
    expect(reads()).toBe(4);
  });

  it('asks nothing once it is unmounted', async () => {
    serve(body);
    const { unmount } = mount();
    await pass(0);
    unmount();
    await pass(150_000);
    expect(reads()).toBe(1);
  });

  if (focusReads && !retriesLater) {
    it('leaves a failed LATER read to the next focus', async () => {
      down = false;
      serve(body);
      const { result } = mount();
      await pass(0);
      expect(reads()).toBe(1);
      down = true;
      await focus();
      await pass(150_000);
      expect(reads()).toBe(2);
      // What was read stays readable; only `error`, where the hook has one, says the last read failed.
      expect(result.current).not.toBeNull();
    });
  }
});

describe('what counts as a failed first read, and who does not retry', () => {
  it('ProjectsProvider asks again after a 200 whose body is no array', async () => {
    down = false;
    let answer: unknown = { error: 'not a list' };
    serve(() => answer);
    const { result } = renderHook(() => useProjectsContext(), { wrapper: ProjectsProvider });
    await pass(0);
    answer = [];
    await pass(15_000);
    expect(calls).toHaveLength(2);
    expect(result.current.data).toEqual([]);
  });

  it('the two whole-setting cards also ask again on focus, and read Unavailable throughout', async () => {
    serve(() => DEFAULT_REVIEW_CONFIG);
    const seen: string[] = [];
    const { result } = renderHook(() => {
      const state = useReviewSetting(true, { retryFirstRead: true });
      seen.push(state.status);
      return state;
    });
    await pass(0);
    seen.length = 0;
    await focus();
    await pass(15_000);
    expect(calls).toHaveLength(3);
    expect(seen.filter((status) => status !== 'failed')).toEqual([]);
    expect(result.current.status).toBe('failed');
    down = false;
    await focus();
    expect(result.current.status).toBe('ok');
    await focus();
    expect(calls).toHaveLength(4);
  });

  it('a launch sheet’s reviewer pick makes one GET, failed or not (#534)', async () => {
    serve(() => DEFAULT_REVIEW_CONFIG);
    renderHook(() => useReviewPick(true));
    await pass(0);
    await focus();
    await pass(150_000);
    expect(calls).toHaveLength(1);
  });

  it('withFirstReadRetry gives way to the hook’s own poll, and is unarmed otherwise', () => {
    expect(withFirstReadRetry(true, { armed: true, intervalMs: 5_000 })).toEqual({ armed: true, intervalMs: 5_000 });
    expect(withFirstReadRetry(true, { armed: false, intervalMs: 5_000 })).toEqual({ armed: true, intervalMs: FIRST_READ_RETRY_MS });
    expect(withFirstReadRetry(true)).toEqual({ armed: true, intervalMs: FIRST_READ_RETRY_MS });
    expect(withFirstReadRetry(false, { armed: false, intervalMs: 5_000 }).armed).toBe(false);
    expect(withFirstReadRetry(false).armed).toBe(false);
  });
});

/*
  The scan: a poller whose `armed` is a condition has to say what happens when the read that condition is made of fails. Either it is armed always, or it goes
  through the helper, or it is listed here with the reason it needs neither.
*/
const CLIENT = join(__dirname, '..', '..', 'client', 'src');
const POLLERS = ['useRefreshing', 'useRefreshingPoll', 'useCoalescedPoll', 'useCoalescedFetch'];
const EXCEPTIONS: Record<string, string> = {
  'hooks/useRefreshing.ts': 'the wrapper: it passes its caller’s options on',
  'hooks/useCoalescedFetch.ts': 'the wrapper: it passes its caller’s options on',
  'hooks/useAgents.ts': 'retries after any failed read, which covers the first (#864)',
  'hooks/useJiraBoard.ts': 'retries a first read per board id, by its own `neverRead` (#880)',
  'hooks/useJiraSessions.ts': 'armed for as long as it is enabled; not enabled, it reads nothing'
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** The poller calls of one file that neither stay armed nor retry a failed first read. */
function unretried(name: string, src: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && POLLERS.includes(node.expression.text)) {
      const opts = node.arguments[1];
      const always =
        opts !== undefined &&
        ts.isObjectLiteralExpression(opts) &&
        opts.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'armed' && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
      const helper = opts !== undefined && ts.isCallExpression(opts) && opts.expression.getText() === 'withFirstReadRetry';
      if (!always && !helper) found.push(`${name}: ${node.expression.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(name, src, ts.ScriptTarget.Latest, true, name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return found;
}

describe('every poller in client/src answers for a failed first read', () => {
  const offenders = sourceFiles(CLIENT).flatMap((file) => unretried(relative(CLIENT, file).split(sep).join('/'), readFileSync(file, 'utf8')));

  it('is armed always, goes through withFirstReadRetry, or is listed with its reason', () => {
    expect(offenders.filter((o) => !(o.split(': ')[0] in EXCEPTIONS))).toEqual([]);
  });

  it('lists no exception that no longer needs one', () => {
    expect(Object.keys(EXCEPTIONS).filter((file) => !offenders.some((o) => o.startsWith(`${file}: `)))).toEqual([]);
  });

  it('fails a conditional poller and one with no options, and passes the two that answer', () => {
    expect(unretried('a.ts', 'useRefreshing(load, { armed: live, intervalMs: 5 }); useCoalescedPoll<void>(load);')).toEqual([
      'a.ts: useRefreshing',
      'a.ts: useCoalescedPoll'
    ]);
    expect(unretried('b.ts', 'useRefreshing(load, { armed: true, intervalMs: 5 }); useRefreshingPoll(load, withFirstReadRetry(unread));')).toEqual([]);
  });
});
