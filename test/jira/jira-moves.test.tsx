/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';

import { JiraContext, type JiraContextValue } from '../../client/src/hooks/JiraContext';
import { useJiraMoves } from '../../client/src/hooks/useJiraMoves';
import { usePickedJiraBoard } from '../../client/src/hooks/usePickedJiraBoard';
import { JIRA_BOARD_KEY } from '../../client/src/lib/jira-boards';
import { MOVE_SETTLE_MS, type JiraMove } from '../../client/src/lib/jira-moves';
import type { JiraBoardStatus, JiraIssue, JiraStatusPayload, JiraTransition } from '../../shared/types';
import { daysAgoStamp } from '../helpers/dates';

/*
  `useJiraMoves` (Jira board drag-and-drop, Task 2) — the optimistic layer between a drop and the poll that confirms it — and the `moves` parameter of
  `usePickedJiraBoard` that lays it over the polled list before the lanes are built. Fake timers throughout: the settle clock (`MOVE_SETTLE_MS`) and the
  failure line's 6 s are the behaviour.
*/

function issue(key: string, status = 'To Do'): JiraIssue {
  return {
    key,
    id: `1${key.replace(/\D/g, '')}`,
    url: `https://acme.atlassian.net/browse/${key}`,
    summary: `Summary of ${key}`,
    project: { key: 'A', name: 'Alpha' },
    type: { name: 'Task', level: 0, subtask: false },
    status: { name: status, category: status === 'Done' ? 'done' : status === 'To Do' ? 'new' : 'indeterminate' },
    priority: null,
    assignee: null,
    reporter: null,
    parent: null,
    subtasks: 0,
    labels: [],
    sprint: null,
    created: daysAgoStamp(10),
    updated: daysAgoStamp(1),
    resolved: null
  };
}
const toInProgress: JiraTransition = { id: '31', name: 'Start', to: { name: 'In Progress', category: 'indeterminate' } };
const toDone: JiraTransition = { id: '41', name: 'Finish', to: { name: 'Done', category: 'done' } };

const realFetch = global.fetch;
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }) as Response;
const flush = () => act(async () => void (await jest.advanceTimersByTimeAsync(0)));
const advance = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

// `queueMicrotask` stays real: React 19 schedules its own work through it, and a faked one is counted by `jest.getTimerCount()` beside the hook's timers.
beforeEach(() => jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }));
afterEach(() => {
  jest.useRealTimers();
  global.fetch = realFetch;
});

describe('useJiraMoves', () => {
  function setup(answer: (url: string, init: RequestInit) => Promise<Response> = () => Promise.resolve(reply(200, { ok: true, reread: false }))) {
    const fetchFn = jest.fn((url: string, init: RequestInit) => answer(url, init));
    global.fetch = fetchFn as unknown as typeof fetch;
    const onWrote = jest.fn();
    const hook = renderHook(() => useJiraMoves(onWrote));
    return { ...hook, fetchFn, onWrote };
  }
  const bodyOf = (fn: jest.Mock, n: number) => JSON.parse((fn.mock.calls[n][1] as RequestInit).body as string);

  it('holds the move at once and writes { key, transitionId } exactly once', async () => {
    let finish: (r: Response) => void = () => {};
    const { result, fetchFn } = setup(() => new Promise<Response>((r) => (finish = r)));
    act(() => result.current.move(issue('A-1'), toInProgress));
    expect(result.current.moves.get('A-1')).toEqual({ to: toInProgress.to, landedAt: null });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0][0]).toBe('/api/jira/issue/transition');
    expect(bodyOf(fetchFn, 0)).toEqual({ key: 'A-1', transitionId: '31' });
    await act(async () => finish(reply(200, { ok: true, reread: false })));
  });

  it('a 200 with reread false is a landing: onWrote once, the entry stays stamped', async () => {
    const { result, onWrote } = setup();
    act(() => result.current.move(issue('A-1'), toInProgress));
    await flush();
    expect(onWrote).toHaveBeenCalledTimes(1);
    expect(result.current.moves.get('A-1')?.landedAt).not.toBeNull();
  });

  it('reconcile keeps the entry while the poll says the old status and drops it at the destination name', async () => {
    const { result } = setup();
    act(() => result.current.move(issue('A-1'), toInProgress));
    await flush();
    act(() => result.current.reconcile([issue('A-1', 'To Do')]));
    expect(result.current.moves.has('A-1')).toBe(true);
    act(() => result.current.reconcile([issue('A-1', 'In Progress')]));
    expect(result.current.moves.has('A-1')).toBe(false);
  });

  it('a landed, unconfirmed move clears MOVE_SETTLE_MS after its landing, not a millisecond before', async () => {
    const { result } = setup();
    act(() => result.current.move(issue('A-1'), toInProgress));
    await flush();
    await advance(MOVE_SETTLE_MS - 1);
    expect(result.current.moves.has('A-1')).toBe(true);
    await advance(1);
    expect(result.current.moves.has('A-1')).toBe(false);
  });

  it('a refused write snaps the card back, keeps the sentence 6 s, and clearFailure clears it at once', async () => {
    const { result, onWrote } = setup(() => Promise.resolve(reply(400, { error: 'transition not available' })));
    act(() => result.current.move(issue('A-1'), toInProgress));
    await flush();
    expect(result.current.moves.has('A-1')).toBe(false);
    expect(result.current.failures.get('A-1')).toBe('transition not available');
    expect(onWrote).not.toHaveBeenCalled();
    await advance(5_999);
    expect(result.current.failures.has('A-1')).toBe(true);
    await advance(1);
    expect(result.current.failures.has('A-1')).toBe(false);

    act(() => result.current.move(issue('A-1'), toInProgress));
    await flush();
    expect(result.current.failures.has('A-1')).toBe(true);
    act(() => result.current.clearFailure('A-1'));
    expect(result.current.failures.has('A-1')).toBe(false);
  });

  it('a second move of a key already moving writes nothing', async () => {
    const { result, fetchFn } = setup(() => new Promise<Response>(() => {}));
    act(() => result.current.move(issue('A-1'), toInProgress));
    act(() => result.current.move(issue('A-1'), toDone));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(result.current.moves.get('A-1')?.to.name).toBe('In Progress');
  });

  it('a write that lands after unmount still calls onWrote, sets no state and leaves no timer', async () => {
    let finish: (r: Response) => void = () => {};
    const { result, unmount, onWrote } = setup(() => new Promise<Response>((r) => (finish = r)));
    act(() => result.current.move(issue('A-1'), toInProgress));
    unmount();
    await act(async () => finish(reply(200, { ok: true, reread: true })));
    expect(onWrote).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a late answer of a write reconciled away mid-flight leaves a newer move of the same key alone', async () => {
    // The poll confirmed A-1 before its first write answered, the user dragged A-1 again, and only then did the first write fail: its handler must act on
    // its OWN move, never on whatever entry the key holds by then.
    const finishes: ((r: Response) => void)[] = [];
    const { result, fetchFn } = setup(() => new Promise<Response>((r) => finishes.push(r)));
    act(() => result.current.move(issue('A-1'), toInProgress));
    act(() => result.current.reconcile([issue('A-1', 'In Progress')]));
    expect(result.current.moves.has('A-1')).toBe(false);
    act(() => result.current.move(issue('A-1', 'In Progress'), toDone));
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await act(async () => finishes[0](reply(400, { error: 'transition not offered' })));
    expect(result.current.moves.get('A-1')).toEqual({ to: toDone.to, landedAt: null });
    expect(result.current.failures.has('A-1')).toBe(false);
    await act(async () => finishes[1](reply(200, { ok: true, reread: true })));
    expect(result.current.moves.get('A-1')?.landedAt).not.toBeNull();
  });

  describe('two cards', () => {
    it('writes each its own body and reconciles each on its own status', async () => {
      const { result, fetchFn } = setup();
      act(() => {
        result.current.move(issue('A-1'), toInProgress);
        result.current.move(issue('B-2'), toDone);
      });
      await flush();
      expect(bodyOf(fetchFn, 0)).toEqual({ key: 'A-1', transitionId: '31' });
      expect(bodyOf(fetchFn, 1)).toEqual({ key: 'B-2', transitionId: '41' });
      act(() => result.current.reconcile([issue('A-1', 'In Progress'), issue('B-2', 'To Do')]));
      expect([...result.current.moves.keys()]).toEqual(['B-2']);
    });

    it('settles each 30 s after its own landing', async () => {
      const { result } = setup();
      act(() => result.current.move(issue('A-1'), toInProgress));
      await flush();
      await advance(10_000);
      act(() => result.current.move(issue('B-2'), toDone));
      await flush();
      await advance(MOVE_SETTLE_MS - 10_000);
      expect([...result.current.moves.keys()]).toEqual(['B-2']);
      await advance(10_000);
      expect(result.current.moves.size).toBe(0);
    });

    it('a refusal of one leaves the other pending and only the refused one in failures', async () => {
      let finishA: (r: Response) => void = () => {};
      const { result } = setup((_u, init) =>
        JSON.parse(init.body as string).key === 'A-1' ? new Promise<Response>((r) => (finishA = r)) : Promise.resolve(reply(400, { error: 'nope' }))
      );
      act(() => {
        result.current.move(issue('A-1'), toInProgress);
        result.current.move(issue('B-2'), toDone);
      });
      await flush();
      expect([...result.current.failures.keys()]).toEqual(['B-2']);
      expect([...result.current.moves.keys()]).toEqual(['A-1']);
      await act(async () => finishA(reply(200, {})));
    });
  });
});

describe('usePickedJiraBoard with moves', () => {
  const board: JiraBoardStatus = {
    id: 'b1',
    name: 'Alpha',
    interval: 'off',
    polledAt: null,
    count: 2,
    truncated: false,
    failures: []
  } as unknown as JiraBoardStatus;
  const status = { configured: true, configUnreadable: null, boards: [board] } as unknown as JiraStatusPayload;
  const ctx: JiraContextValue = { data: status, loading: false, error: false, reload: () => {} };
  const wrap = ({ children }: { children: ReactNode }) => <JiraContext.Provider value={ctx}>{children}</JiraContext.Provider>;

  beforeEach(() => {
    localStorage.setItem(JIRA_BOARD_KEY, JSON.stringify('b1'));
    global.fetch = jest.fn(() =>
      Promise.resolve(reply(200, { issues: [issue('A-1'), issue('A-2')], polledAt: new Date().toISOString() }))
    ) as unknown as typeof fetch;
  });
  afterEach(() => localStorage.clear());

  it('patches list and lanes, leaves raw untouched, and keeps lanes stable under an empty map', async () => {
    const moves = new Map<string, JiraMove>([['A-1', { to: toInProgress.to, landedAt: null }]]);
    const { result, rerender } = renderHook(({ m }) => usePickedJiraBoard(0, m), { wrapper: wrap, initialProps: { m: moves as ReadonlyMap<string, JiraMove> } });
    await flush();
    const status = (k: string, from: readonly JiraIssue[]) => from.find((i) => i.key === k)?.status.name;
    expect(status('A-1', result.current.list.issues)).toBe('In Progress');
    expect(status('A-2', result.current.list.issues)).toBe('To Do');
    expect(status('A-1', result.current.raw)).toBe('To Do');
    expect(JSON.stringify(result.current.lanes)).toContain('In Progress');

    rerender({ m: new Map() });
    expect(status('A-1', result.current.list.issues)).toBe('To Do');
    const lanes = result.current.lanes;
    rerender({ m: new Map() });
    expect(result.current.lanes).toBe(lanes);
  });
});
