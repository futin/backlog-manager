/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';

import { useAgents } from '../../client/src/hooks/useAgents';
import type { AgentsStatus } from '../../shared/types';

const READY: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: ['/abs/alpha']
};

/** Same shape test/orchestrator/orchestrator-hook.test.tsx's own `stubFetch` uses. */
function stubFetch(body: AgentsStatus): jest.Mock {
  const fn = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response));
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

/**
 * The hook's cadence is covered where it is decided, and its retry while a read
 * fails in the describe below — this one is about `reload`'s RETURN, which bug-13 made
 * load-bearing. `DispatchButton` re-asks the status on a click that a
 * project-visibility block would otherwise swallow, and it has to decide
 * whether to open the sheet from THAT answer: the setState `reload` also
 * performs lands on a later render, which is one render too late for the
 * handler that provoked it.
 */
describe('useAgents reload', () => {
  it('resolves to the status it just fetched', async () => {
    stubFetch(READY);
    const { result } = renderHook(() => useAgents());
    await waitFor(() => expect(result.current.status).toEqual(READY));

    let answered: AgentsStatus | null = null;
    await act(async () => {
      answered = await result.current.reload();
    });

    expect(answered).toEqual(READY);
  });

  /* And it never rejects. The hook's own `.catch` already maps a failing
     status endpoint onto a flatly-off status (our API being down), and a caller awaiting the answer to decide
     whether to open a sheet must get that same "off" rather than an unhandled
     rejection inside a click handler. `enabled: false` reads as an
     environment-level block, so the decision it feeds is "open nothing". */
  it('resolves to an off status rather than rejecting when the fetch fails', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch;
    const { result } = renderHook(() => useAgents());
    await waitFor(() => expect(result.current.status).not.toBeNull());

    let answered: AgentsStatus | null = null;
    await act(async () => {
      answered = await result.current.reload();
    });

    expect(answered).toMatchObject({ enabled: false, reachable: false, projectPaths: [] });
  });
});

/**
 * #864: a read that fails says nothing about the dashboard, so it must not replace what the server last said — the flat "off" it used to write hid every
 * dispatch control until the next focus. The good answer stays, and the hook asks again every `AGENTS_RETRY_MS` until a read succeeds; a healthy status has
 * no timer. Every request is settled by hand, so "in flight" is a state the case holds.
 */
describe('useAgents while the status read fails (#864)', () => {
  const NEWER: AgentsStatus = { ...READY, projectPaths: ['/abs/alpha', '/abs/beta'] };
  const OFF = { enabled: false, reachable: false, projectPaths: [] };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  }

  function focus(): void {
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
  }

  /** A `fetch` that hangs until the case settles its oldest open request; `open` is how many are in flight. */
  function heldFetch() {
    const waiting: { resolve: (r: Response) => void; reject: (e: Error) => void }[] = [];
    const fn = jest.fn(() => new Promise<Response>((resolve, reject) => waiting.push({ resolve, reject })));
    global.fetch = fn as unknown as typeof fetch;
    return {
      fn,
      open: () => waiting.length,
      async answer(body: AgentsStatus) {
        waiting.shift()!.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
        await advance(0);
      },
      async fail() {
        waiting.shift()!.reject(new Error('ECONNREFUSED'));
        await advance(0);
      }
    };
  }

  it('keeps the good status when a focus refetch fails', async () => {
    const f = heldFetch();
    const { result } = renderHook(() => useAgents());
    await f.answer(READY);
    focus();
    await f.fail();

    expect(f.fn).toHaveBeenCalledTimes(2);
    expect(result.current.status).toEqual(READY);
  });

  it('asks again 15 seconds after the failure, draws the new answer, and then sends nothing further', async () => {
    const f = heldFetch();
    const { result } = renderHook(() => useAgents());
    await f.answer(READY);
    focus();
    await f.fail();

    await advance(14_999);
    expect(f.fn).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(f.fn).toHaveBeenCalledTimes(3);
    await f.answer(NEWER);
    expect(result.current.status).toEqual(NEWER);

    await advance(10 * 60_000);
    expect(f.fn).toHaveBeenCalledTimes(3);
  });

  it('reads off after a failed first read, and replaces it 15 seconds later without a focus', async () => {
    const f = heldFetch();
    const { result } = renderHook(() => useAgents());
    expect(result.current.status).toBeNull();
    await f.fail();
    expect(result.current.status).toMatchObject(OFF);

    await advance(15_000);
    await f.answer(READY);
    expect(result.current.status).toEqual(READY);
  });

  it('sends one request every 15 seconds through three failures in a row, never two at once', async () => {
    const f = heldFetch();
    renderHook(() => useAgents());
    await f.answer(READY);
    focus();
    for (let sent = 2; sent <= 4; sent += 1) {
      expect(f.fn).toHaveBeenCalledTimes(sent);
      expect(f.open()).toBe(1);
      // The answer is slow; the clock runs while it is out and starts no second one.
      await advance(5_000);
      expect(f.open()).toBe(1);
      await f.fail();
      await advance(14_999);
      expect(f.fn).toHaveBeenCalledTimes(sent);
      await advance(1);
    }
    expect(f.fn).toHaveBeenCalledTimes(5);
    expect(f.open()).toBe(1);
  });

  it('sends nothing in ten minutes while the status is healthy', async () => {
    const f = heldFetch();
    renderHook(() => useAgents());
    await f.answer(READY);
    await advance(10 * 60_000);

    expect(f.fn).toHaveBeenCalledTimes(1);
  });

  it('resolves reload to off during an outage while the state keeps the good status', async () => {
    const f = heldFetch();
    const { result } = renderHook(() => useAgents());
    await f.answer(READY);

    let asked!: Promise<AgentsStatus>;
    act(() => {
      asked = result.current.reload();
    });
    await f.fail();

    await expect(asked).resolves.toMatchObject(OFF);
    expect(result.current.status).toEqual(READY);
  });

  it('draws a real off answer from the server at once, after a good one', async () => {
    const f = heldFetch();
    const { result } = renderHook(() => useAgents());
    await f.answer(READY);
    focus();
    const off: AgentsStatus = { ...READY, enabled: false, reachable: false, projectPaths: [] };
    await f.answer(off);

    expect(result.current.status).toEqual(off);
    await advance(10 * 60_000);
    expect(f.fn).toHaveBeenCalledTimes(2);
  });
});
