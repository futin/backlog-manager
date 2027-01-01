/**
 * @jest-environment jsdom
 */
import { act, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import '@testing-library/jest-dom';

import { PRS_POLL_MS, usePullRequests } from '../../client/src/hooks/usePullRequests';
import { PullRequestsProvider, usePullRequestsContext } from '../../client/src/hooks/PullRequestsContext';
import { TrackersContext } from '../../client/src/hooks/TrackersContext';
import { needsYouCount } from '../../client/src/lib/pr-layouts';
import { POLL_FETCH_TIMEOUT_MS } from '../../client/src/lib/http';
import { fetchPrResolves, fetchPullRequests, mergePr, refreshPullRequests, updateBranch } from '../../client/src/lib/prs-api';
import type { PrResolveState, PullRequestsPayload } from '../../shared/types';
import { expectAbortReachesFetch } from '../helpers/abort-reaches-fetch';

/**
 * `usePullRequests` and `prs-api` (GitHub › PRs, task 6): one read on mount, one a minute later and none sooner, none after unmount, two refreshes during one
 * flight folding into one follow-up, a failed read keeping the last rows, and a refused write carrying the server's own sentence. Same posture as
 * `test/dashboards/machines-hook.test.tsx`: jsdom, fake timers, a per-suite fetch stub.
 */

function payload(repo: string): PullRequestsPayload {
  return {
    token: true,
    repos: [
      {
        repo,
        polledAt: '2026-10-29T10:00:00Z',
        access: 'ok',
        detail: null,
        syncOff: null,
        methods: ['squash'],
        autoMergeAllowed: true,
        prs: [],
        total: 0,
        truncated: false,
        checksDetail: null
      }
    ]
  };
}

function res(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response;
}

/** A fetch that never answers until its `signal` aborts — what a request does on a dropped link, given the poll's deadline (#804). */
function hungUntilAborted(_url: string, init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}

const realFetch = global.fetch;

/**
 * Each tick reads `GET /api/prs`, `GET /api/agents/pr-resolve` AND `GET /api/pr-merge` (spec 2026-11-17-pr-conflict-resolve-design.md). The cases below that
 * pin the PR read's own cadence hand their stub to `routed`, which answers the resolves read on its own (`resolveCalls`, `answerResolves`) so `fn`'s count and
 * its `mockImplementationOnce` sequence stay the PR read's alone.
 */
let resolveCalls: number;
let answerResolves: () => Promise<Response>;
const routed = (fn: jest.Mock): typeof fetch =>
  ((...args: Parameters<typeof fetch>) => {
    if (String(args[0]) === '/api/agents/pr-resolve') {
      resolveCalls += 1;
      return answerResolves();
    }
    // The third read of a tick, the merge job's status: refused, which keeps it out of every count here. Its own cases are `test/pr-merge`'s.
    if (String(args[0]).startsWith('/api/pr-merge')) return Promise.resolve(res(500, {}));
    return fn(...args) as Promise<Response>;
  }) as typeof fetch;

beforeEach(() => {
  resolveCalls = 0;
  answerResolves = () => Promise.resolve(res(200, { resolves: [] }));
});

async function flush(): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

describe('usePullRequests', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
  });

  it('reads once on mount, again at 60 s and not at 59 s', async () => {
    const fn = jest.fn(() => Promise.resolve(res(200, payload('futin/x'))));
    global.fetch = routed(fn);
    const { result } = renderHook(() => usePullRequests());

    expect(PRS_POLL_MS).toBe(60_000);
    expect(result.current.data).toBeNull();
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('/api/prs', { signal: expect.any(AbortSignal) });
    expect(result.current.data).toEqual(payload('futin/x'));

    await advance(59_000);
    expect(fn).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  // #804: both GETs of a tick, and the POST a press turns the tick into, leave under the poller's one deadline.
  it.each([
    ['a plain tick', '/api/prs', false],
    ['a press', '/api/prs/refresh', true]
  ])('aborts every request of %s with no answer in POLL_FETCH_TIMEOUT_MS', async (_label, url, pressed) => {
    const fn = jest.fn(hungUntilAborted);
    const settled = jest.fn(() => Promise.resolve(res(200, { ...payload('futin/x'), resolves: [] })));
    global.fetch = settled as unknown as typeof fetch;
    const { result } = renderHook(() => usePullRequests());
    await flush();
    global.fetch = fn as unknown as typeof fetch;

    act(() => void (pressed ? result.current.press('futin/x') : result.current.refresh()));
    await advance(POLL_FETCH_TIMEOUT_MS - 1);
    expect(fn.mock.calls.map(([asked]) => asked)).toEqual([url, '/api/agents/pr-resolve', '/api/pr-merge']);
    expect(fn.mock.calls.map(([, init]) => init?.signal?.aborted)).toEqual([false, false, false]);
    await advance(1);
    expect(fn.mock.calls.slice(0, 3).map(([, init]) => init?.signal?.aborted)).toEqual([true, true, true]);
    expect(result.current.error).toBe('no answer in 60 s');
    expect(result.current.pressing).toBeNull();
    expect(result.current.data).toMatchObject(payload('futin/x'));
  });

  it('stops reading when the page unmounts', async () => {
    const fn = jest.fn(() => Promise.resolve(res(200, payload('futin/x'))));
    global.fetch = routed(fn);
    const { unmount } = renderHook(() => usePullRequests());
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);

    unmount();
    await advance(120_000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('folds two refreshes during one flight into one follow-up', async () => {
    let release: (r: Response) => void = () => {};
    const fn = jest
      .fn()
      .mockImplementationOnce(() => Promise.resolve(res(200, payload('futin/x'))))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)))
      .mockImplementation(() => Promise.resolve(res(200, payload('futin/y'))));
    global.fetch = routed(fn);
    const { result } = renderHook(() => usePullRequests());
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);

    await act(async () => {
      void result.current.refresh();
      void result.current.refresh();
      void result.current.refresh();
    });
    expect(fn).toHaveBeenCalledTimes(2); // one in flight, the other two queued behind it

    await act(async () => {
      release(res(200, payload('futin/x')));
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(fn).toHaveBeenCalledTimes(3); // exactly one follow-up for the two that arrived mid-flight
    expect(result.current.data).toEqual(payload('futin/y'));
  });

  describe('press', () => {
    const posts = (fn: jest.Mock) => fn.mock.calls.filter((c) => c[0] === '/api/prs/refresh');

    it('press calls POST /api/prs/refresh and stores its payload', async () => {
      const fn = jest.fn((url: string) => Promise.resolve(res(200, payload(url === '/api/prs/refresh' ? 'futin/pressed' : 'futin/x'))));
      global.fetch = routed(fn as unknown as jest.Mock);
      const { result } = renderHook(() => usePullRequests());
      await flush();
      expect(result.current.pressing).toBeNull();
      const resolvesBefore = resolveCalls;

      await act(async () => {
        await result.current.press('futin/a');
      });
      expect(posts(fn)).toHaveLength(1);
      expect(posts(fn)[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ repo: 'futin/a' }) });
      expect(result.current.data).toEqual(payload('futin/pressed'));
      expect(result.current.pressing).toBeNull();
      expect(resolveCalls).toBe(resolvesBefore + 1);

      await act(async () => {
        await result.current.press(null);
      });
      expect(posts(fn)[1][1]).toMatchObject({ body: '{}' });
      // the 60 s chain re-armed from the press's answer, not from the clock: nothing fired early
      await advance(59_000);
      expect(fn.mock.calls.filter((c) => c[0] === '/api/prs')).toHaveLength(1);
    });

    it('press during a poll becomes the follow-up', async () => {
      let release: (r: Response) => void = () => {};
      let gets = 0;
      const fn = jest.fn((url: string) => {
        if (url === '/api/prs/refresh') return Promise.resolve(res(200, payload('futin/pressed')));
        gets += 1;
        return gets === 1 ? Promise.resolve(res(200, payload('futin/x'))) : new Promise<Response>((resolve) => (release = resolve));
      });
      global.fetch = routed(fn as unknown as jest.Mock);
      const { result } = renderHook(() => usePullRequests());
      await flush();
      await advance(60_000); // the poll, held open
      expect(gets).toBe(2);

      let pressed: Promise<unknown> = Promise.resolve();
      let refreshed: Promise<unknown> = Promise.resolve();
      await act(async () => {
        pressed = result.current.press('futin/a');
        refreshed = result.current.refresh();
      });
      expect(posts(fn)).toHaveLength(0);
      expect(result.current.pressing).toEqual({ repo: 'futin/a' });

      await act(async () => {
        release(res(200, payload('futin/x')));
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(posts(fn)).toHaveLength(1);
      expect(gets).toBe(2);
      expect(result.current.data).toEqual(payload('futin/pressed'));
      await expect(pressed).resolves.toEqual(payload('futin/pressed'));
      await expect(refreshed).resolves.toEqual(payload('futin/pressed'));
    });

    it('pending presses merge', async () => {
      let release: (r: Response) => void = () => {};
      let gets = 0;
      const fn = jest.fn((url: string) => {
        if (url === '/api/prs/refresh') return Promise.resolve(res(200, payload('futin/pressed')));
        gets += 1;
        return gets === 1 ? Promise.resolve(res(200, payload('futin/x'))) : new Promise<Response>((resolve) => (release = resolve));
      });
      global.fetch = routed(fn as unknown as jest.Mock);
      const { result } = renderHook(() => usePullRequests());
      await flush();
      await advance(60_000);

      await act(async () => {
        void result.current.press('futin/a');
      });
      expect(result.current.pressing).toEqual({ repo: 'futin/a' });
      await act(async () => {
        void result.current.press('futin/b');
      });
      expect(result.current.pressing).toEqual({ repo: null });

      await act(async () => {
        release(res(200, payload('futin/x')));
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(posts(fn)).toHaveLength(1);
      expect(posts(fn)[0][1]).toMatchObject({ body: '{}' });
      expect(result.current.pressing).toBeNull();
    });

    it('press failure sets error and clears pressing', async () => {
      const fn = jest.fn((url: string) => Promise.resolve(url === '/api/prs/refresh' ? res(502, { error: 'github is down' }) : res(200, payload('futin/x'))));
      global.fetch = routed(fn as unknown as jest.Mock);
      const { result } = renderHook(() => usePullRequests());
      await flush();

      let answer: unknown = 'unset';
      await act(async () => {
        answer = await result.current.press('futin/a');
      });
      expect(answer).toBeNull();
      expect(result.current.error).toBe('github is down');
      expect(result.current.pressing).toBeNull();
      expect(result.current.data).toEqual(payload('futin/x'));
    });
  });

  it('keeps the last data when a later read fails, and says why', async () => {
    const fn = jest
      .fn()
      .mockImplementationOnce(() => Promise.resolve(res(200, payload('futin/x'))))
      .mockImplementation(() => Promise.resolve(res(500, { error: 'GitHub is having a day' })));
    global.fetch = routed(fn);
    const { result } = renderHook(() => usePullRequests());
    await flush();
    expect(result.current.error).toBeNull();

    await advance(PRS_POLL_MS);
    expect(result.current.data).toEqual(payload('futin/x'));
    expect(result.current.error).toBe('GitHub is having a day');
  });

  it('clears the error when the next read succeeds', async () => {
    const fn = jest
      .fn()
      .mockImplementationOnce(() => Promise.resolve(res(500, null)))
      .mockImplementation(() => Promise.resolve(res(200, payload('futin/y'))));
    global.fetch = routed(fn);
    const { result } = renderHook(() => usePullRequests());
    await flush();
    expect(result.current.data).toBeNull();
    expect(result.current.error).toBe('could not read pull requests (500)');

    await advance(PRS_POLL_MS);
    expect(result.current.error).toBeNull();
    expect(result.current.data).toEqual(payload('futin/y'));
  });

  it('refresh resolves the payload it stored, so a caller can judge the re-read it just awaited', async () => {
    // The mount read and the refresh answer different repos, so a resolved value that is really the stale `data` (or the mount's payload) cannot pass.
    const fn = jest
      .fn()
      .mockImplementationOnce(() => Promise.resolve(res(200, payload('futin/mounted'))))
      .mockImplementation(() => Promise.resolve(res(200, payload('futin/refreshed'))));
    global.fetch = routed(fn);
    const { result } = renderHook(() => usePullRequests());
    await flush();
    expect(result.current.data).toEqual(payload('futin/mounted'));

    let resolved: PullRequestsPayload | null | undefined;
    await act(async () => {
      resolved = await result.current.refresh();
    });

    expect(fn).toHaveBeenCalledTimes(2);
    expect(resolved).toEqual(payload('futin/refreshed'));
    expect(result.current.data).toEqual(resolved);
    expect(result.current.error).toBeNull();
  });

  it('refresh resolves null when the read rejects, with the rejection already in error and the last data kept', async () => {
    const fn = jest
      .fn()
      .mockImplementationOnce(() => Promise.resolve(res(200, payload('futin/mounted'))))
      .mockImplementation(() => Promise.reject(new Error('stub: the refresh could not connect')));
    global.fetch = routed(fn);
    const { result } = renderHook(() => usePullRequests());
    await flush();
    expect(result.current.data).toEqual(payload('futin/mounted'));

    let resolved: PullRequestsPayload | null | undefined;
    await act(async () => {
      resolved = await result.current.refresh();
    });

    expect(fn).toHaveBeenCalledTimes(2);
    expect(resolved).toBeNull();
    expect(result.current.error).toBe('stub: the refresh could not connect');
    expect(result.current.data).toEqual(payload('futin/mounted'));
  });

  it('one tick issues one each of /api/prs, /api/agents/pr-resolve and /api/pr-merge, and returns the resolves beside the rows', async () => {
    const live: PrResolveState = { repo: 'futin/x', number: 5, live: { sessionId: 's1' }, outcome: null };
    const fn = jest.fn((input: RequestInfo | URL) =>
      Promise.resolve(String(input) === '/api/agents/pr-resolve' ? res(200, { resolves: [live] }) : res(200, payload('futin/x')))
    );
    global.fetch = fn as unknown as typeof fetch;
    const { result } = renderHook(() => usePullRequests());
    expect(result.current.resolves).toEqual([]);
    await flush();
    const tick = ['/api/prs', '/api/agents/pr-resolve', '/api/pr-merge'];
    expect(fn.mock.calls.map((c) => String(c[0]))).toEqual(tick);
    expect(result.current.resolves).toEqual([live]);
    await advance(PRS_POLL_MS);
    expect(fn.mock.calls.map((c) => String(c[0]))).toEqual([...tick, ...tick]);
  });

  it('a 500 on the resolves read keeps the previous resolves and leaves error null; refresh still resolves the PR payload', async () => {
    const live: PrResolveState = { repo: 'futin/x', number: 5, live: { sessionId: 's1' }, outcome: null };
    let resolvesFail = false;
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      if (String(input) !== '/api/agents/pr-resolve') return Promise.resolve(res(200, payload('futin/x')));
      return Promise.resolve(resolvesFail ? res(500, { error: 'boom' }) : res(200, { resolves: [live] }));
    }) as unknown as typeof fetch;
    const { result } = renderHook(() => usePullRequests());
    await flush();
    expect(result.current.resolves).toEqual([live]);

    resolvesFail = true;
    let resolved: PullRequestsPayload | null | undefined;
    await act(async () => {
      resolved = await result.current.refresh();
    });
    expect(resolved).toEqual(payload('futin/x'));
    expect(result.current.resolves).toEqual([live]);
    expect(result.current.error).toBeNull();
  });
});

describe('prs-api', () => {
  afterEach(() => {
    global.fetch = realFetch;
  });

  // The poller's deadline (#804) reaches `fetch` through each read a poll tick can make, the press's POST included.
  it.each([
    ['fetchPullRequests', '/api/prs', (signal: AbortSignal) => fetchPullRequests(signal)],
    ['fetchPrResolves', '/api/agents/pr-resolve', (signal: AbortSignal) => fetchPrResolves(signal)],
    ['refreshPullRequests', '/api/prs/refresh', (signal: AbortSignal) => refreshPullRequests(undefined, signal)]
  ])('aborting the signal handed to %s aborts its request', async (_name, url, call) => {
    await expectAbortReachesFetch(call, url);
  });

  it('rejects a refused merge with the server sentence, verbatim', async () => {
    const sentence = 'head moved: expected a1b2c3 but the PR is at d4e5f6 — reload the page';
    const fn = jest.fn(() => Promise.resolve(res(409, { error: sentence })));
    global.fetch = routed(fn);

    await expect(mergePr({ repo: 'futin/x', number: 17, method: 'squash', headSha: 'a'.repeat(40) })).rejects.toThrow(new Error(sentence));
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/prs/merge');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ repo: 'futin/x', number: 17, method: 'squash', headSha: 'a'.repeat(40) });
  });

  it('falls back to the status when the refusal carries no sentence, and resolves the write result otherwise', async () => {
    global.fetch = jest.fn(() => Promise.resolve(res(502, null))) as unknown as typeof fetch;
    await expect(fetchPullRequests()).rejects.toThrow('could not read pull requests (502)');

    const ok = { ok: true, outcome: 'merged', pr: null, reread: true };
    global.fetch = jest.fn(() => Promise.resolve(res(200, ok))) as unknown as typeof fetch;
    await expect(mergePr({ repo: 'futin/y', number: 3, method: 'merge', headSha: 'b'.repeat(40) })).resolves.toEqual(ok);
  });

  it('a 200 whose body is not the payload rejects with the one sentence, never resolving something the page would read as rows', async () => {
    // A proxy's HTML page: the body does not parse as JSON at all.
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token <')) } as Response)
    ) as unknown as typeof fetch;
    await expect(fetchPullRequests()).rejects.toThrow(new Error('unexpected /api/prs response'));

    for (const body of ['<html>', {}]) {
      global.fetch = jest.fn(() => Promise.resolve(res(200, body))) as unknown as typeof fetch;
      await expect(fetchPullRequests()).rejects.toThrow(new Error('unexpected /api/prs response'));
    }
  });

  /**
   * #1043: a client rebuilt against an API that is not yet. `checkCounts`, `checksDetail`, `origin`, `createdAt` and `access` all joined the payload after the
   * route shipped, and the page dereferences or sorts by each, so an answer without them must read as one that says "not known", never throw.
   */
  describe.each([
    ['the poll', () => fetchPullRequests()],
    ['the refresh press', () => refreshPullRequests()]
  ])('%s fills what an older API leaves out', (_name, call) => {
    const row = { number: 4, title: 'four', updatedAt: '2026-10-29T09:00:00Z' };
    const repoWith = (over: object) => {
      const { access: _access, checksDetail: _checksDetail, ...older } = payload('futin/x').repos[0];
      return { ...older, prs: [row], total: 1, ...over };
    };
    const answer = (repo: object): void => {
      global.fetch = jest.fn(() => Promise.resolve(res(200, { token: true, repos: [repo] }))) as unknown as typeof fetch;
    };

    it('gives a row null counts, a null origin and its update time as its creation time', async () => {
      answer(repoWith({}));
      const { repos } = await call();
      expect(repos[0].prs[0]).toEqual({ ...row, checkCounts: null, origin: null, createdAt: '2026-10-29T09:00:00Z' });
      expect(repos[0].checksDetail).toBeNull();
    });

    it('reads a repo without access as ok when it says nothing is wrong, and as an error when it does', async () => {
      answer(repoWith({ detail: null }));
      expect((await call()).repos[0].access).toBe('ok');
      answer(repoWith({ detail: 'rate limited until 11:00' }));
      expect((await call()).repos[0].access).toBe('error');
    });

    it('leaves what a current API sends as it came', async () => {
      const sent = {
        ...row,
        createdAt: '2026-10-28T09:00:00Z',
        checkCounts: { total: 3, failing: 1, running: 0 },
        origin: { session: 's-1', machine: 'pro', items: [] }
      };
      answer(repoWith({ prs: [sent], access: 'forbidden', detail: 'no access', checksDetail: 'Checks not readable' }));
      const { repos } = await call();
      expect(repos[0].prs[0]).toEqual(sent);
      expect(repos[0]).toMatchObject({ access: 'forbidden', checksDetail: 'Checks not readable' });
    });
  });

  it('a 200 whose body is not a write result goes down the error path, never resolving a garbage outcome', async () => {
    // A proxy's HTML page: the body does not parse as JSON at all.
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token <')) } as Response)
    ) as unknown as typeof fetch;
    await expect(mergePr({ repo: 'futin/x', number: 17, method: 'squash', headSha: 'a'.repeat(40) })).rejects.toThrow('merge failed (200)');

    // JSON, but not ours: an outcome this page has no word for.
    global.fetch = jest.fn(() => Promise.resolve(res(200, { ok: true, outcome: 'exploded', pr: null, reread: true }))) as unknown as typeof fetch;
    await expect(updateBranch({ repo: 'futin/y', number: 3, headSha: 'b'.repeat(40) })).rejects.toThrow('update branch failed (200)');
  });
});

/** The shell's PR read: on only while a GitHub project is registered, one request a minute however many readers there are. */
describe('PullRequestsProvider', () => {
  const trackers = (sources: string[]) => ({
    data: { platforms: [], projects: sources.map((source) => ({ source })) } as never,
    loading: false,
    error: false,
    reload: () => {},
    saveInterval: () => Promise.resolve(),
    refusals: {}
  });
  const wrap = (sources: string[]) =>
    function Wrapper({ children }: { children: ReactNode }) {
      return (
        <TrackersContext.Provider value={trackers(sources)}>
          <PullRequestsProvider>{children}</PullRequestsProvider>
        </TrackersContext.Provider>
      );
    };

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
  });

  it('asks nothing, on mount or after 60 s, while no GitHub project is registered', async () => {
    const fn = jest.fn(() => Promise.resolve(res(200, payload('futin/x'))));
    global.fetch = routed(fn);
    const { result } = renderHook(() => usePullRequestsContext(), { wrapper: wrap(['files']) });
    await flush();
    await advance(PRS_POLL_MS * 2);
    expect(fn).not.toHaveBeenCalled();
    expect(resolveCalls).toBe(0);
    expect(result.current.enabled).toBe(false);
    expect(result.current.data).toBeNull();
    expect(result.current.error).toBeNull();
    await expect(result.current.refresh()).resolves.toBeNull();
  });

  it('with a GitHub project, two readers make ONE request per 60 s', async () => {
    const fn = jest.fn(() => Promise.resolve(res(200, payload('futin/x'))));
    global.fetch = routed(fn);
    function Reader({ id }: { id: string }) {
      const { data } = usePullRequestsContext();
      return <p>{`${id}:${data === null ? 'none' : data.repos.length}`}</p>;
    }
    render(
      <TrackersContext.Provider value={trackers(['github'])}>
        <PullRequestsProvider>
          <Reader id="view" />
          <Reader id="access" />
        </PullRequestsProvider>
      </TrackersContext.Provider>
    );
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(screen.getByText('view:1')).toBeInTheDocument();
    expect(screen.getByText('access:1')).toBeInTheDocument();
    await advance(PRS_POLL_MS);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('a registered project with no token is enabled and counts nothing', async () => {
    global.fetch = routed(jest.fn(() => Promise.resolve(res(200, { token: false, repos: [] }))));
    const { result } = renderHook(() => usePullRequestsContext(), { wrapper: wrap(['github']) });
    await flush();
    expect(result.current.enabled).toBe(true);
    expect(result.current.data).toEqual({ token: false, repos: [] });
    expect(needsYouCount(result.current.data)).toBe(0);
  });

  it('throws outside the provider', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => renderHook(() => usePullRequestsContext())).toThrow('inside <PullRequestsProvider>');
    spy.mockRestore();
  });
});
