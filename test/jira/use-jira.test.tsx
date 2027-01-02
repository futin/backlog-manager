/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { JiraContext, JiraProvider, useJiraContext } from '../../client/src/hooks/JiraContext';
import { BOARD_TRACKER_POLL_MS } from '../../client/src/hooks/useBoard';
import { JIRA_STATUS_FLOOR_MS, useJira } from '../../client/src/hooks/useJira';
import { useJiraBoard } from '../../client/src/hooks/useJiraBoard';
import { dispatchJira, stopJira } from '../../client/src/lib/jira-api';
import { TRACKER_FETCH_SLACK_MS } from '../../client/src/hooks/useTrackers';
import { POLL_FETCH_TIMEOUT_MS } from '../../client/src/lib/http';
import type { JiraBoardStatus, JiraIssue, JiraLiveSession, JiraStatusPayload, SyncInterval } from '../../shared/types';

/**
 * `useJira` on the boards' own clock (Jira phase 2): one read of `GET /api/jira` on mount and on focus, then exactly one pending timer aimed at
 * the soonest board's next poll, plus `useJiraBoard`'s coalesced poll of one board's list. Fake timers throughout; every fetch is counted and every
 * date is relative to the clock the assertion runs under.
 */

const NOW = Date.parse('2026-10-16T12:00:00Z');

function board(over: Partial<JiraBoardStatus> = {}): JiraBoardStatus {
  return { id: 'b_00000001', name: 'Board', roots: ['AB-1'], queries: [], interval: '1m', polledAt: null, count: 0, truncated: false, failures: [], ...over };
}

function boardPolled(agoMs: number, interval: SyncInterval = '1m'): JiraBoardStatus {
  return board({ interval, polledAt: new Date(Date.now() - agoMs).toISOString() });
}

function status(boards: JiraBoardStatus[], over: Partial<JiraStatusPayload> = {}): JiraStatusPayload {
  return {
    configured: true,
    configUnreadable: null,
    site: 'x.atlassian.net',
    me: { accountId: 'a1', name: 'Ada' },
    tokenKind: 'classic',
    access: 'ok',
    detail: null,
    boards,
    repos: {},
    repoDefaults: {},
    projects: [],
    skills: [],
    calls: { sweep: 0, last429At: null },
    live: {},
    armed: true,
    home: '/home/x',
    mentions: null,
    ...over
  };
}

const answer = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);

function deferred() {
  let resolve!: (res: Response) => void;
  const promise = new Promise<Response>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A GET that never answers until its `signal` aborts — what a fetch does on a dropped link, given the poll's deadline (#758). */
function hungUntilAborted(_url: string, init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}

let fetchMock: jest.Mock;

function Probe() {
  const { data, error, loading } = useJira();
  return <span data-testid="p">{`${data?.site ?? 'none'}|${error}|${loading}`}</span>;
}

function ContextProbe({ testId }: { testId: string }) {
  const { data } = useJiraContext();
  return <span data-testid={testId}>{data?.site ?? 'none'}</span>;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  await flush();
}

const jiraCalls = (): number => fetchMock.mock.calls.filter(([url]) => url === '/api/jira').length;

beforeEach(() => {
  // `queueMicrotask` stays real: React 19 schedules its own work through it, and a faked one is counted by `jest.getTimerCount()` beside the hook's timers.
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  jest.setSystemTime(NOW);
  fetchMock = jest.fn(() => answer(status([boardPolled(10_000)])));
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useJira', () => {
  it('aborts a read with no answer in POLL_FETCH_TIMEOUT_MS, raises error, and reads again at the floor (#758)', async () => {
    fetchMock.mockImplementation(hungUntilAborted);
    render(<Probe />);
    await flush();
    expect(jiraCalls()).toBe(1);
    await advance(POLL_FETCH_TIMEOUT_MS - 1);
    expect(screen.getByTestId('p')).toHaveTextContent('none|false|true');
    await advance(1);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(screen.getByTestId('p')).toHaveTextContent('none|true|false');
    fetchMock.mockImplementation(() => answer(status([boardPolled(10_000)])));
    await advance(JIRA_STATUS_FLOOR_MS - 1);
    expect(jiraCalls()).toBe(1);
    await advance(1);
    expect(jiraCalls()).toBe(2);
    expect(screen.getByTestId('p')).toHaveTextContent('|false|false');
  });

  it('fetches /api/jira once on mount', async () => {
    render(<Probe />);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/jira', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByTestId('p')).toHaveTextContent('x.atlassian.net|false|false');
  });

  it('refetches on focus at once and leaves exactly one pending timer', async () => {
    render(<Probe />);
    await flush();
    expect(jest.getTimerCount()).toBe(1);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('aims the next fetch at the soonest board polled-at plus its interval plus the slack', async () => {
    // A 1m board polled 10 s ago: 50 s to its next poll, then the slack.
    const due = 50_000 + TRACKER_FETCH_SLACK_MS;
    render(<Probe />);
    await flush();
    await advance(due - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('floors the schedule at JIRA_STATUS_FLOOR_MS when the deadline is nearer than that', async () => {
    // Polled 55 s ago: the deadline is 5.5 s away, below the 15 s floor.
    fetchMock.mockImplementation(() => answer(status([boardPolled(55_000)])));
    render(<Probe />);
    await flush();
    await advance(JIRA_STATUS_FLOOR_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('floors a board that has never polled — it is due now, and asking faster than the floor learns nothing', async () => {
    fetchMock.mockImplementation(() => answer(status([board({ polledAt: null })])));
    render(<Probe />);
    await flush();
    await advance(JIRA_STATUS_FLOOR_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('arms no timer at all when every board is off', async () => {
    fetchMock.mockImplementation(() => answer(status([boardPolled(1_000, 'off'), board({ id: 'b_00000002', interval: 'off' })])));
    render(<Probe />);
    await flush();
    expect(jest.getTimerCount()).toBe(0);
    await advance(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('arms no timer when there are no boards', async () => {
    fetchMock.mockImplementation(() => answer(status([])));
    render(<Probe />);
    await flush();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('arms no timer while unconfigured', async () => {
    fetchMock.mockImplementation(() => answer(status([boardPolled(10_000)], { configured: false, armed: false, home: null })));
    render(<Probe />);
    await flush();
    expect(jest.getTimerCount()).toBe(0);
    await advance(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the previous data, raises error and retries at the floor when a fetch fails', async () => {
    render(<Probe />);
    await flush();
    fetchMock.mockImplementation(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as Response));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('x.atlassian.net|true|false');
    expect(jest.getTimerCount()).toBe(1);
    const before = fetchMock.mock.calls.length;
    await advance(JIRA_STATUS_FLOOR_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(before);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(before + 1);
  });

  it('treats a wrong-shaped 200 as a failed read, keeping nothing from it', async () => {
    fetchMock.mockImplementation(() => answer({ configured: true }));
    render(<Probe />);
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('none|true|false');
  });

  it('lets only the newest read write when two reloads settle in reverse order', async () => {
    const first = deferred();
    const second = deferred();
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<Probe />);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve({ ok: true, status: 200, json: () => Promise.resolve(status([boardPolled(1_000)], { site: 'new.atlassian.net' })) } as Response);
    });
    await flush();
    await act(async () => {
      first.resolve({ ok: true, status: 200, json: () => Promise.resolve(status([boardPolled(5_000)], { site: 'old.atlassian.net' })) } as Response);
    });
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('new.atlassian.net|false|false');
    expect(jest.getTimerCount()).toBe(1);
  });

  it('lets a late failure of a superseded read raise nothing over a newer good answer', async () => {
    const first = deferred();
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(first.promise).mockImplementationOnce(() => answer(status([boardPolled(1_000)], { site: 'new.atlassian.net' })));
    render(<Probe />);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    await act(async () => {
      first.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as Response);
    });
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('new.atlassian.net|false|false');
  });
});

describe('useJira with a mentions summary', () => {
  const summary = (agoMs: number | null) => ({
    polledAt: agoMs === null ? null : new Date(Date.now() - agoMs).toISOString(),
    count: 0,
    detail: null,
    truncated: false,
    retryAt: null
  });

  it('with no boards, aims at the mentions poll plus the slack', async () => {
    fetchMock.mockImplementation(() => answer(status([], { mentions: summary(60_000) })));
    render(<Probe />);
    await flush();
    await advance(120_500 - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('arms nothing when every board is off and mentions is null', async () => {
    fetchMock.mockImplementation(() => answer(status([boardPolled(1_000, 'off')], { mentions: null })));
    render(<Probe />);
    await flush();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('takes the sooner of the two deadlines, floored at 15 s', async () => {
    fetchMock.mockImplementation(() => answer(status([boardPolled(50_000)], { mentions: summary(60_000) })));
    render(<Probe />);
    await flush();
    await advance(JIRA_STATUS_FLOOR_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // The other direction: a board on a longer interval (5 min, due at 300 500) must not hold the mentions count back for that whole interval. A board that
  // wins whenever it is present (`board ?? mentions`) passes the case above and fails this one.
  it('takes the mentions deadline when it is the sooner one, beside a slow board', async () => {
    fetchMock.mockImplementation(() => answer(status([boardPolled(0, '5m')], { mentions: summary(60_000) })));
    render(<Probe />);
    await flush();
    await advance(120_500 - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reads the floor for a mentions summary that was never stamped', async () => {
    fetchMock.mockImplementation(() => answer(status([], { mentions: summary(null) })));
    render(<Probe />);
    await flush();
    await advance(JIRA_STATUS_FLOOR_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // `isJiraStatusPayload` checks the slice: the popover prints `count` and `detail` as React children, so an object there would throw in a render.
  it('refuses a status whose mentions slice is the wrong shape, as a failed read', async () => {
    fetchMock.mockImplementation(() => answer(status([], { mentions: { ...summary(60_000), count: { n: 3 } } as unknown as JiraStatusPayload['mentions'] })));
    render(<Probe />);
    await flush();
    expect(screen.getByTestId('p')).toHaveTextContent('none|true|false');
  });
});

describe('JiraProvider', () => {
  it('hands one instance to every reader — one fetch, however many consumers', async () => {
    render(
      <JiraProvider>
        <ContextProbe testId="a" />
        <ContextProbe testId="b" />
      </JiraProvider>
    );
    await flush();
    expect(jiraCalls()).toBe(1);
    expect(screen.getByTestId('a')).toHaveTextContent('x.atlassian.net');
    expect(screen.getByTestId('b')).toHaveTextContent('x.atlassian.net');
  });

  it('draws the loading default without a provider and never fetches', async () => {
    render(<ContextProbe testId="a" />);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('a')).toHaveTextContent('none');
  });
});

function issue(key: string): JiraIssue {
  return {
    key,
    id: key,
    url: `https://x.atlassian.net/browse/${key}`,
    summary: `Summary ${key}`,
    project: { key: 'AB', name: 'Ab' },
    type: { name: 'Task', level: 0, subtask: false },
    status: { name: 'To Do', category: 'new' },
    priority: null,
    assignee: null,
    reporter: null,
    parent: null,
    subtasks: 0,
    labels: [],
    sprint: null,
    created: new Date(Date.now() - 86_400_000).toISOString(),
    updated: new Date(Date.now() - 3_600_000).toISOString(),
    resolved: null
  };
}

let boardFetch: jest.Mock;
const boardUrl = (id: string): string => `/api/jira/boards/${id}/issues`;
const listFor = (id: string) => ({ issues: [issue(`${id.toUpperCase()}-1`)], polledAt: new Date(Date.now() - 2_000).toISOString() });

function BoardProbe({ id, interval, nudge = 0 }: { id: string | null; interval: SyncInterval | null; nudge?: number }) {
  const { issues, polledAt, loading, error, reload } = useJiraBoard(id, interval, nudge);
  return (
    <div>
      <span data-testid="b">{`${issues.map((i) => i.key).join(',') || 'empty'}|${polledAt === null ? 'null' : 'stamp'}|${loading}|${error}`}</span>
      <button onClick={() => void reload()}>reload</button>
    </div>
  );
}

describe('useJiraBoard', () => {
  beforeEach(() => {
    boardFetch = jest.fn((url: string) => answer(listFor(url.split('/')[4])));
    global.fetch = boardFetch as unknown as typeof fetch;
  });

  it('fetches the board list on mount and again at BOARD_TRACKER_POLL_MS', async () => {
    render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    expect(boardFetch).toHaveBeenCalledTimes(1);
    expect(boardFetch).toHaveBeenCalledWith(boardUrl('b_1'), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByTestId('b')).toHaveTextContent('B_1-1|stamp|false|false');
    await advance(BOARD_TRACKER_POLL_MS - 1);
    expect(boardFetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(boardFetch).toHaveBeenCalledTimes(2);
    await advance(BOARD_TRACKER_POLL_MS);
    expect(boardFetch).toHaveBeenCalledTimes(3);
  });

  it('fetches once and never again with interval off', async () => {
    render(<BoardProbe id="b_1" interval="off" />);
    await flush();
    await advance(10 * 60_000);
    expect(boardFetch).toHaveBeenCalledTimes(1);
  });

  // #880: nothing asked again after a failed first read, so an API restart left an `off` board empty until a remount.
  it('an off board whose first two reads fail is read again on the timer, and has no timer once one succeeds', async () => {
    const failed = (): Promise<Response> => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response);
    boardFetch.mockImplementationOnce(failed).mockImplementationOnce(failed);
    render(<BoardProbe id="b_1" interval="off" />);
    await flush();
    expect(screen.getByTestId('b')).toHaveTextContent('empty|null|false|true');
    await advance(BOARD_TRACKER_POLL_MS);
    expect(boardFetch).toHaveBeenCalledTimes(2);
    await advance(BOARD_TRACKER_POLL_MS);
    expect(boardFetch).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('b')).toHaveTextContent('B_1-1|stamp|false|false');
    await advance(10 * 60_000);
    expect(boardFetch).toHaveBeenCalledTimes(3);
  });

  it('an off board read once keeps no timer when a later read fails', async () => {
    render(<BoardProbe id="b_1" interval="off" />);
    await flush();
    boardFetch.mockImplementation(() => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response));
    await act(async () => screen.getByRole('button', { name: 'reload' }).click());
    await flush();
    expect(screen.getByTestId('b')).toHaveTextContent('B_1-1|stamp|false|true');
    await advance(10 * 60_000);
    expect(boardFetch).toHaveBeenCalledTimes(2);
  });

  it('fetches nothing for a null id', async () => {
    render(<BoardProbe id={null} interval="1m" />);
    await flush();
    await advance(10 * 60_000);
    expect(boardFetch).not.toHaveBeenCalled();
    expect(screen.getByTestId('b')).toHaveTextContent('empty|null|false|false');
  });

  it('fetches the new board at once when the id changes, never showing the old board under the new id', async () => {
    const { rerender } = render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    const slow = deferred();
    boardFetch.mockImplementation(() => slow.promise);
    rerender(<BoardProbe id="b_2" interval="1m" />);
    await flush();
    expect(boardFetch).toHaveBeenLastCalledWith(boardUrl('b_2'), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByTestId('b')).toHaveTextContent('empty|null|true|false');
    await act(async () => {
      slow.resolve({ ok: true, status: 200, json: () => Promise.resolve(listFor('b_2')) } as Response);
    });
    await flush();
    expect(screen.getByTestId('b')).toHaveTextContent('B_2-1|stamp|false|false');
  });

  it('drops a late answer for the board the id has left', async () => {
    const old = deferred();
    boardFetch.mockImplementationOnce(() => old.promise);
    const { rerender } = render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    rerender(<BoardProbe id="b_2" interval="1m" />);
    await flush();
    await act(async () => {
      old.resolve({ ok: true, status: 200, json: () => Promise.resolve(listFor('b_1')) } as Response);
    });
    await flush();
    expect(boardFetch).toHaveBeenLastCalledWith(boardUrl('b_2'), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByTestId('b')).toHaveTextContent('B_2-1|stamp|false|false');
  });

  // #1141: the new board used to wait for the old board's answer, up to its 60 s deadline, for a list nobody would draw.
  it('a board switch aborts the old board’s read and asks for the new one without waiting for it', async () => {
    boardFetch.mockImplementationOnce(hungUntilAborted);
    const { rerender } = render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    rerender(<BoardProbe id="b_2" interval="1m" />);
    await flush();
    expect((boardFetch.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(boardFetch.mock.calls.map(([url]) => url)).toEqual([boardUrl('b_1'), boardUrl('b_2')]);
    await flush();
    expect(screen.getByTestId('b')).toHaveTextContent('B_2-1|stamp|false|false');
  });

  it('a board that is picked again before its aborted read has settled shows no error and is read afresh', async () => {
    boardFetch.mockImplementationOnce(hungUntilAborted);
    const { rerender } = render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    const again = deferred();
    boardFetch.mockImplementation(() => again.promise);
    // Two commits and no turn between them, so the aborted read settles only after b_1 is the id again.
    rerender(<BoardProbe id="b_2" interval="1m" />);
    rerender(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    expect(screen.getByTestId('b')).toHaveTextContent('empty|null|true|false');
    await act(async () => {
      again.resolve(await answer(listFor('b_1')));
    });
    await flush();
    expect(screen.getByTestId('b')).toHaveTextContent('B_1-1|stamp|false|false');
  });

  it('a null id aborts the read that is out and asks for nothing', async () => {
    boardFetch.mockImplementationOnce(hungUntilAborted);
    const { rerender } = render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    rerender(<BoardProbe id={null} interval={null} />);
    await flush();
    expect((boardFetch.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(boardFetch).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('b')).toHaveTextContent('empty|null|false|false');
  });

  it.each([
    ['older than', 60_000, 1],
    ['the same as', 2_000, 1],
    ['newer than', 1_000, 2]
  ])('a status stamp %s the list’s (%i ms ago) leaves %i read(s) (#1141)', async (_name, agoMs, reads) => {
    const listStamp = new Date(Date.now() - 2_000).toISOString();
    boardFetch.mockImplementation(() => answer({ issues: [issue('B_1-1')], polledAt: listStamp }));
    const data = status([board({ id: 'b_1', polledAt: new Date(Date.now() - agoMs).toISOString() })]);
    render(
      <JiraContext.Provider value={{ data, loading: false, error: false, reload: () => {} }}>
        <BoardProbe id="b_1" interval="1m" />
      </JiraContext.Provider>
    );
    await flush();
    await flush();
    expect(boardFetch).toHaveBeenCalledTimes(reads);
  });

  it('reload() fetches at once whatever the interval', async () => {
    render(<BoardProbe id="b_1" interval="off" />);
    await flush();
    await act(async () => {
      screen.getByText('reload').click();
    });
    await flush();
    expect(boardFetch).toHaveBeenCalledTimes(2);
  });

  // Jira phase 3, ruling R7: the modal's landed write bumps a counter `JiraView` owns, and the board re-reads at once — `off` included, because a board
  // that never polls would otherwise never show the write at all (spec §6.1).
  it('re-reads at once when nudge changes, even with interval off', async () => {
    const { rerender } = render(<BoardProbe id="b_1" interval="off" nudge={0} />);
    await flush();
    expect(boardFetch).toHaveBeenCalledTimes(1);
    rerender(<BoardProbe id="b_1" interval="off" nudge={1} />);
    await flush();
    expect(boardFetch).toHaveBeenCalledTimes(2);
    expect(boardFetch).toHaveBeenLastCalledWith(boardUrl('b_1'), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('fetches nothing for a re-render that leaves nudge where it was', async () => {
    const { rerender } = render(<BoardProbe id="b_1" interval="off" nudge={3} />);
    await flush();
    rerender(<BoardProbe id="b_1" interval="off" nudge={3} />);
    await flush();
    expect(boardFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the last list and raises error on a failed poll', async () => {
    render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    boardFetch.mockImplementation(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as Response));
    await advance(BOARD_TRACKER_POLL_MS);
    expect(screen.getByTestId('b')).toHaveTextContent('B_1-1|stamp|false|true');
  });

  it('reads a 200 with no issues array as a failed poll, keeping the last list', async () => {
    render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    boardFetch.mockImplementation(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ issues: 'x' }) } as Response));
    await advance(BOARD_TRACKER_POLL_MS);
    expect(screen.getByTestId('b')).toHaveTextContent('B_1-1|stamp|false|true');
  });

  it('drops a bad row and keeps the rest, because one bad row must not blank a board', async () => {
    const good = issue('B_1-2');
    const body = { issues: [null, { key: 'B_1-3' }, good], polledAt: null };
    boardFetch.mockImplementation(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response));
    render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    expect(screen.getByTestId('b')).toHaveTextContent('B_1-2|null|false|false');
  });

  it('asks for an id percent-encoded, as the modal does', async () => {
    render(<BoardProbe id="b/1 x" interval="1m" />);
    await flush();
    expect(boardFetch).toHaveBeenCalledWith('/api/jira/boards/b%2F1%20x/issues', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  // A 404 is a board deleted in another browser: the shell's status is re-read at once (so the page falls to the next board), and a plain failure is not.
  it('re-reads the shell status on a 404 from the list, and on no other failure', async () => {
    const reload = jest.fn();
    const withShell = (id: string) => (
      <JiraContext.Provider value={{ data: null, loading: false, error: false, reload }}>
        <BoardProbe id={id} interval="1m" />
      </JiraContext.Provider>
    );
    boardFetch.mockImplementation(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as Response));
    const { rerender } = render(withShell('b_1'));
    await flush();
    expect(screen.getByTestId('b')).toHaveTextContent('empty|null|false|true');
    expect(reload).not.toHaveBeenCalled();

    boardFetch.mockImplementation(() => Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) } as Response));
    rerender(withShell('b_2'));
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('b')).toHaveTextContent('empty|null|false|true');
  });

  it('has at most one request of its own in flight when a poll tick lands mid-flight', async () => {
    const slow = deferred();
    boardFetch.mockImplementationOnce(() => slow.promise);
    render(<BoardProbe id="b_1" interval="1m" />);
    await flush();
    await act(async () => {
      screen.getByText('reload').click();
      screen.getByText('reload').click();
    });
    expect(boardFetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      slow.resolve({ ok: true, status: 200, json: () => Promise.resolve(listFor('b_1')) } as Response);
    });
    await flush();
    // The two clicks folded into ONE follow-up.
    expect(boardFetch).toHaveBeenCalledTimes(2);
  });
});

/*
  Reload-after-write (Jira phase 5, spec §11): a Start and a Stop are the first Jira writes whose result is a row on the BOARD, in `live`, and the status
  poll alone runs on the boards' own clock — minutes away. So each write's caller reloads the shared status the moment the write resolves: exactly one
  `GET /api/jira`, no timer waited for. The probe is those two callers' shape (`JiraLaunchSheet`'s `onStarted`, the modal's Stop `onSuccess`) over the real
  wire helpers and the real provider; the components' own wiring is asserted in their suites.
*/
const LIVE: JiraLiveSession = { sessionId: 's1', name: 'jira PAY-131', startedAt: '2026-10-16T09:00:00Z', repo: '/Users/ada/pay', starting: false };

function WriteProbe() {
  const { data, reload } = useJiraContext();
  return (
    <div>
      <span data-testid="strip">{Object.keys(data?.live ?? {}).join(',') || 'none'}</span>
      <button
        onClick={() =>
          void dispatchJira({
            key: 'PAY-131',
            repo: '/Users/ada/pay',
            action: 'execute',
            assign: false,
            transitionId: null,
            mode: 'none',
            permissionMode: 'plan',
            remoteControl: false
          }).then(reload)
        }
      >
        start
      </button>
      <button onClick={() => void stopJira('PAY-131', LIVE.sessionId as string).then(reload)}>stop</button>
    </div>
  );
}

describe('reload-after-write', () => {
  /** `GET /api/jira` answers `live` from whatever the test last set; each POST resolves and flips it. */
  function wire(initialLive: Record<string, JiraLiveSession>, afterWrite: Record<string, JiraLiveSession>): void {
    let live = initialLive;
    fetchMock = jest.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        live = afterWrite;
        return answer({ ok: true });
      }
      return answer(status([boardPolled(10_000)], { live }));
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  }

  it('a resolved dispatch-jira costs exactly one GET /api/jira, and the strip appears', async () => {
    wire({}, { 'PAY-131': LIVE });
    render(
      <JiraProvider>
        <WriteProbe />
      </JiraProvider>
    );
    await flush();
    expect(jiraCalls()).toBe(1);
    expect(screen.getByTestId('strip')).toHaveTextContent('none');

    await act(async () => {
      fireEvent.click(screen.getByText('start'));
    });
    await flush();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/agents/dispatch-jira', expect.objectContaining({ method: 'POST' }));
    expect(jiraCalls()).toBe(2);
    expect(screen.getByTestId('strip')).toHaveTextContent('PAY-131');
  });

  it('a resolved jira-stop does the same, and the strip is gone', async () => {
    wire({ 'PAY-131': LIVE }, {});
    render(
      <JiraProvider>
        <WriteProbe />
      </JiraProvider>
    );
    await flush();
    expect(screen.getByTestId('strip')).toHaveTextContent('PAY-131');

    await act(async () => {
      fireEvent.click(screen.getByText('stop'));
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledWith('/api/agents/jira-stop', expect.objectContaining({ method: 'POST', body: '{"key":"PAY-131","sessionId":"s1"}' }));
    expect(jiraCalls()).toBe(2);
    expect(screen.getByTestId('strip')).toHaveTextContent('none');
  });
});

/** Flips `document.visibilityState` (a getter jsdom pins to `visible`) and fires the event `useNewestReadPoll` listens for. */
function setVisibility(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

describe('useJira in a hidden tab (#822)', () => {
  afterEach(() => {
    // Back to jsdom's own getter, so no later case inherits a hidden page.
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  it('asks nothing while hidden however far the clock runs, then once the moment the tab is visible again', async () => {
    render(<Probe />);
    await flush();
    expect(jiraCalls()).toBe(1);
    setVisibility('hidden');
    // The answer aimed the timer 50.5 s out; ten minutes of a hidden tab must not ask once.
    await advance(10 * 60_000);
    expect(jiraCalls()).toBe(1);
    setVisibility('visible');
    await flush();
    expect(jiraCalls()).toBe(2);
    expect(jest.getTimerCount()).toBe(1);
  });
});
