/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import { JIRA_SESSIONS_POLL_MS, useJiraSessions } from '../../client/src/hooks/useJiraSessions';
import { POLL_FETCH_TIMEOUT_MS } from '../../client/src/lib/http';
import { fetchJiraSessions } from '../../client/src/lib/jira-api';
import type { JiraSessionsPayload } from '../../shared/types';
import { expectAbortReachesFetch } from '../helpers/abort-reaches-fetch';

/**
 * `useJiraSessions` (Jira sessions Task 10) — the Jira section's one sessions poll. Pinned here: one read on mount carrying `?open=1` for a page and not for a
 * reader that is not one, one more a period (15 s) later, a failed or malformed read that keeps the last answer, and a `reload` that reads at once. Same
 * posture as `test/dashboards/machines-hook.test.tsx`: jsdom, fake timers, a per-suite fetch stub.
 */

const payload = (rowsAt: string): JiraSessionsPayload => ({ links: [], reachable: true, rowsAt });
const okResponse = (body: unknown): Response => ({ ok: true, status: 200, json: () => Promise.resolve(body) }) as Response;
const realFetch = global.fetch;

/** A fetch that never answers until its `signal` aborts — what a request does on a dropped link, given the poll's deadline (#804). */
function hungUntilAborted(_url: string, init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
}

describe('useJiraSessions', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
  });

  it('polls every 15 seconds, the server’s own fast reconciler rate', () => {
    expect(JIRA_SESSIONS_POLL_MS).toBe(15_000);
  });

  it('reads once on mount with ?open=1 and again a period later', async () => {
    const fn = jest.fn(() => Promise.resolve(okResponse(payload('a'))));
    global.fetch = fn as unknown as typeof fetch;
    const { result } = renderHook(() => useJiraSessions({ open: true }));
    expect(result.current.data).toBeNull();
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('/api/jira/sessions?open=1', { signal: expect.any(AbortSignal) });
    expect(result.current.data).toEqual(payload('a'));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(JIRA_SESSIONS_POLL_MS);
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('aborting the signal handed to fetchJiraSessions aborts its request (#804)', async () => {
    await expectAbortReachesFetch((signal) => fetchJiraSessions(true, signal), '/api/jira/sessions?open=1');
  });

  it('aborts a read with no answer in POLL_FETCH_TIMEOUT_MS and keeps the last answer (#804)', async () => {
    const fn = jest.fn(hungUntilAborted).mockImplementationOnce(() => Promise.resolve(okResponse(payload('first'))));
    global.fetch = fn as unknown as typeof fetch;
    const { result } = renderHook(() => useJiraSessions({ open: true }));
    await flush();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(JIRA_SESSIONS_POLL_MS + POLL_FETCH_TIMEOUT_MS - 1);
    });
    const signal = fn.mock.calls[1][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(signal?.aborted).toBe(true);
    expect(result.current.data).toEqual(payload('first'));
  });

  it('asks without ?open=1 when the reader is not a page', async () => {
    const fn = jest.fn(() => Promise.resolve(okResponse(payload('a'))));
    global.fetch = fn as unknown as typeof fetch;
    renderHook(() => useJiraSessions({ open: false }));
    await flush();
    expect(fn).toHaveBeenCalledWith('/api/jira/sessions', { signal: expect.any(AbortSignal) });
  });

  it('keeps the last answer through a rejected read and through a malformed one', async () => {
    const fn = jest
      .fn()
      .mockImplementationOnce(() => Promise.resolve(okResponse(payload('first'))))
      .mockImplementationOnce(() => Promise.reject(new Error('down')))
      .mockImplementation(() => Promise.resolve(okResponse({ nope: true })));
    global.fetch = fn as unknown as typeof fetch;
    const { result } = renderHook(() => useJiraSessions({ open: true }));
    await flush();
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(JIRA_SESSIONS_POLL_MS);
      });
    }
    expect(fn).toHaveBeenCalledTimes(3);
    expect(result.current.data).toEqual(payload('first'));
  });

  it('says why a read failed until one succeeds, and a failure after a good read keeps the data (#1025)', async () => {
    const refused = { ok: false, status: 503, json: () => Promise.resolve({ error: 'the link store is not loaded' }) } as Response;
    const fn = jest
      .fn()
      .mockImplementationOnce(() => Promise.resolve(refused))
      .mockImplementationOnce(() => Promise.resolve(okResponse(payload('first'))))
      .mockImplementation(() => Promise.resolve(refused));
    global.fetch = fn as unknown as typeof fetch;
    const { result } = renderHook(() => useJiraSessions({ open: true }));
    expect(result.current.error).toBeNull();
    await flush();
    expect(result.current).toMatchObject({ data: null, error: 'the link store is not loaded' });
    const poll = () =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(JIRA_SESSIONS_POLL_MS);
      });
    await poll();
    expect(result.current).toMatchObject({ data: payload('first'), error: null });
    await poll();
    expect(result.current).toMatchObject({ data: payload('first'), error: 'the link store is not loaded' });
  });

  it('reload() reads at once, and nothing fires after unmount', async () => {
    const fn = jest.fn(() => Promise.resolve(okResponse(payload('a'))));
    global.fetch = fn as unknown as typeof fetch;
    const { result, unmount } = renderHook(() => useJiraSessions({ open: true }));
    await flush();
    await act(async () => {
      await result.current.reload();
    });
    expect(fn).toHaveBeenCalledTimes(2);

    unmount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(JIRA_SESSIONS_POLL_MS * 3);
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('reads nothing while it is not enabled, and starts reading — once — when it becomes so', async () => {
    const fn = jest.fn(() => Promise.resolve(okResponse(payload('a'))));
    global.fetch = fn as unknown as typeof fetch;
    const { result, rerender } = renderHook(({ enabled }) => useJiraSessions({ open: false, enabled }), { initialProps: { enabled: false } });
    await flush();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(JIRA_SESSIONS_POLL_MS * 2);
    });
    expect(fn).not.toHaveBeenCalled();
    expect(result.current.data).toBeNull();

    rerender({ enabled: true });
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('/api/jira/sessions', { signal: expect.any(AbortSignal) });
    expect(result.current.data).toEqual(payload('a'));
  });

  it('re-asks once, at the fast flag, when the section opens, rather than waiting out the period', async () => {
    const fn = jest.fn(() => Promise.resolve(okResponse(payload('a'))));
    global.fetch = fn as unknown as typeof fetch;
    const { rerender } = renderHook(({ open }) => useJiraSessions({ open }), { initialProps: { open: false } });
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenLastCalledWith('/api/jira/sessions', { signal: expect.any(AbortSignal) });
    rerender({ open: true });
    await flush();
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenLastCalledWith('/api/jira/sessions?open=1', { signal: expect.any(AbortSignal) });
  });
});
