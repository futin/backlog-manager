/**
 * @jest-environment jsdom
 */
import { act, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { TrackersProvider, useTrackersContext } from '../../client/src/hooks/TrackersContext';
import { TRACKER_FETCH_SLACK_MS, useTrackers } from '../../client/src/hooks/useTrackers';
import { TRACKER_CYCLE_MS } from '../../client/src/lib/tracker';
import { POLL_FETCH_TIMEOUT_MS, WRITE_FETCH_TIMEOUT_MS } from '../../client/src/lib/http';
import type { TrackerProjectRow, TrackersPayload } from '../../shared/types';

/**
 * `useTrackers` on the server's poll clock (the tracker strip spec, §4): one fetch on mount, then exactly one pending timer after every answer, aimed just
 * past the server's next tick so each read lands after the poll it is waiting for instead of drifting. Fake timers throughout; every fetch is counted.
 */

const NOW = Date.parse('2026-09-18T12:00:00Z');

function row(over: Partial<TrackerProjectRow> = {}): TrackerProjectRow {
  return { name: 'x', path: '/abs/x', source: 'github', repo: 'futin/x', polledAt: null, access: 'ok', detail: null, interval: null, connect: null, syncing: false, ...over };
}

function payload(rows: TrackerProjectRow[]): TrackersPayload {
  return {
    platforms: [{ kind: 'github', hasToken: true, login: 'futin', limit: 5000, remaining: 4930, reset: 1_790_000_000 }],
    projects: rows
  };
}

const answer = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
const healthy = () => payload([row({ polledAt: new Date(NOW - 5_000).toISOString() })]);

/** A GET that never answers until its `signal` aborts — what a fetch does on a dropped link, given the poll's deadline (#758). */
function hungUntilAborted(_url: string, init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}

let fetchMock: jest.Mock;

function Probe() {
  const { data } = useTrackers();
  return <span>{data?.platforms[0]?.login ?? 'none'}</span>;
}

function ContextProbe({ testId }: { testId?: string }) {
  const { data } = useTrackersContext();
  return <span data-testid={testId}>{data?.platforms[0]?.login ?? 'none'}</span>;
}

/** Flush the fetch promise chain and whatever state it sets. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  await flush();
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  fetchMock = jest.fn(() => answer(healthy()));
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useTrackers', () => {
  it('aborts a read with no answer in POLL_FETCH_TIMEOUT_MS, raises error, and reads again a cycle later (#758)', async () => {
    let error: boolean | null = null;
    function ErrorProbe() {
      error = useTrackers().error;
      return null;
    }
    fetchMock.mockImplementation(hungUntilAborted);
    render(<ErrorProbe />);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(POLL_FETCH_TIMEOUT_MS - 1);
    expect(error).toBe(false);
    await advance(1);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(error).toBe(true);
    fetchMock.mockImplementation(() => answer(healthy()));
    await advance(TRACKER_CYCLE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error).toBe(false);
  });

  // #1026: the shell half of the poll's `focus()` — window focus is wired to it, not to `reload`, which read twice and dropped the first answer.
  it('reads once when a parked tab is returned to, though visibilitychange and focus both fire', async () => {
    const show = (state: 'hidden' | 'visible'): void => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
    };
    try {
      render(<Probe />);
      await flush();
      show('hidden');
      await advance(2 * TRACKER_CYCLE_MS);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      show('visible');
      act(() => void window.dispatchEvent(new Event('focus')));
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });

  it('fetches once on mount', async () => {
    render(<Probe />);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/trackers', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByText('futin')).toBeInTheDocument();
  });

  it("schedules the next fetch just after the server's next tick", async () => {
    // polledAt + cycle + slack − now = −5_000 + 17_000 + 500.
    expect(TRACKER_CYCLE_MS + TRACKER_FETCH_SLACK_MS - 5_000).toBe(12_500);
    render(<Probe />);
    await flush();
    await advance(12_499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('floors the schedule at one second when the deadline is nearer than that', async () => {
    // Review Focus 2, the "never in the past" half: 17_000 + 500 − 16_800 is 700 ms, under the floor.
    fetchMock.mockImplementation(() => answer(payload([row({ polledAt: new Date(NOW - 16_800).toISOString() })])));
    render(<Probe />);
    await flush();
    await advance(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('waits a whole cycle, not the floor, once the newest stamp is overdue', async () => {
    // Review Focus 2, the "never a tight loop" half: a background tab or a stalled poller leaves every stamp two cycles old, the deadline long past and
    // nothing due. The server is not restamping, so asking every second would be 3,600 reads an hour that learn nothing; one cycle keeps `overdue` honest.
    fetchMock.mockImplementation(() => answer(payload([row({ polledAt: new Date(NOW - 60_000).toISOString() })])));
    render(<Probe />);
    await flush();
    await advance(TRACKER_CYCLE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advance(TRACKER_CYCLE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('waits a whole cycle when every repo is failing, whatever its stamp', async () => {
    // A failing repo's stamp does not move, so its deadline passes once and stays passed: the same loop as the overdue case, reached in 17.5 s.
    fetchMock.mockImplementation(() => answer(payload([row({ polledAt: new Date(NOW - 20_000).toISOString(), access: 'forbidden' })])));
    render(<Probe />);
    await flush();
    await advance(TRACKER_CYCLE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refetches at the floor while another repo of the same sweep is still due', async () => {
    // The server stamps repos one after another (~0.8 s each), so an answer taken mid-sweep holds one fresh stamp and others a cycle old; aiming at the
    // newest alone would leave those rows reading 0s for a whole cycle. Measured on the running stack with five repos: a 4 s spread.
    fetchMock.mockImplementation(() =>
      answer(payload([row({ polledAt: new Date(NOW - 2_000).toISOString() }), row({ path: '/abs/y', polledAt: new Date(NOW - 18_000).toISOString() })]))
    );
    render(<Probe />);
    await flush();
    await advance(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not hurry for a repo that is overdue or failing, only for one that is due', async () => {
    // Overdue (two cycles silent) means the server is not polling it, and a failing repo's stamp does not move — fetching every second for either would
    // be a loop that learns nothing. Both fall back to the newest stamp's deadline: 17_000 + 500 − 2_000.
    fetchMock.mockImplementation(() =>
      answer(
        payload([
          row({ polledAt: new Date(NOW - 2_000).toISOString() }),
          row({ path: '/abs/y', polledAt: new Date(NOW - 40_000).toISOString() }),
          row({ path: '/abs/z', polledAt: new Date(NOW - 20_000).toISOString(), access: 'forbidden' })
        ])
      )
    );
    render(<Probe />);
    await flush();
    await advance(15_499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('falls back to one cycle when no row has polled yet', async () => {
    fetchMock.mockImplementation(() => answer(payload([row({ polledAt: null })])));
    render(<Probe />);
    await flush();
    await advance(TRACKER_CYCLE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // 2026-12-04: after a restart the boot sweep stamps repos one at a time over minutes; aiming at the stamped ones' next cycle left the rest unread.
  it('refetches at the floor while the server says any repo is syncing, stamped or not', async () => {
    const midSweep = () => payload([row({ interval: '5m', polledAt: new Date(Date.now() - 5_000).toISOString() }), row({ name: 'y', path: '/abs/y', repo: 'futin/y', interval: '5m', syncing: true })]);
    fetchMock.mockImplementation(() => answer(midSweep()));
    render(<Probe />);
    await flush();
    await advance(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The sweep ends: the schedule goes back to the stamps, the earliest of which is a 5m cycle out.
    fetchMock.mockImplementation(() => answer(payload([row({ interval: '5m', polledAt: new Date(Date.now()).toISOString() })])));
    await advance(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await advance(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // #17: each repo's next stamp lands on its own interval, so the schedule aims at the earliest of them and never hurries for a slow one between polls.
  it('aims at a 5m repo’s own next stamp, not at a 15s cycle', async () => {
    // 40 s old on a 340 s cycle (twenty client cycles): the next stamp is 300 s away, plus the slack.
    fetchMock.mockImplementation(() => answer(payload([row({ interval: '5m', polledAt: new Date(NOW - 40_000).toISOString() })])));
    render(<Probe />);
    await flush();
    await advance(300_499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not hurry for a slowed repo whose age merely passed fifteen seconds', async () => {
    // A 1m repo 20 s old is not due, whatever a 15s one that age would be; the 15s repo beside it sets the schedule.
    fetchMock.mockImplementation(() =>
      answer(payload([row({ polledAt: new Date(NOW - 5_000).toISOString() }), row({ path: '/abs/y', interval: '1m', polledAt: new Date(NOW - 20_000).toISOString() })]))
    );
    render(<Probe />);
    await flush();
    await advance(12_499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sets no timer when every tracker repo is off — nothing on the server is moving', async () => {
    fetchMock.mockImplementation(() => answer(payload([row({ interval: 'off', polledAt: new Date(NOW - 5_000).toISOString() })])));
    render(<Probe />);
    await flush();
    await advance(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sets no timer when no project is a tracker', async () => {
    fetchMock.mockImplementation(() => answer(payload([row({ source: 'files', polledAt: new Date(NOW - 5_000).toISOString() })])));
    render(<Probe />);
    await flush();
    await advance(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-arms after an error at one cycle', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('down')));
    function ErrorProbe() {
      const { error } = useTrackers();
      return <span>{error ? 'error' : 'fine'}</span>;
    }
    render(<ErrorProbe />);
    await flush();
    expect(screen.getByText('error')).toBeInTheDocument();
    await advance(TRACKER_CYCLE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  /*
   * The two guards between the fetch and the state. Each body below carries a login the probe would print, so a guard that let it through shows as `other`
   * on screen rather than only as a missing `error`.
   */
  describe('an answer that is not a usable payload', () => {
    function StateProbe() {
      const { data, error } = useTrackers();
      return <span data-testid="state">{`${data?.platforms[0]?.login ?? 'none'} ${error ? 'error' : 'fine'}`}</span>;
    }
    const other = { ...healthy(), platforms: [{ ...healthy().platforms[0]!, login: 'other' }] };
    const wrongShaped = () => answer({ platforms: other.platforms });
    const notOk = () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve(other) } as Response);

    const bads: [string, () => Promise<Response>][] = [
      ['a wrong-shaped 200', wrongShaped],
      ['a non-ok status', notOk]
    ];

    it.each(bads)('treats %s as a failed read, keeping nothing from it and re-arming at one cycle', async (_label, bad) => {
      fetchMock.mockImplementation(bad);
      render(<StateProbe />);
      await flush();
      expect(screen.getByTestId('state')).toHaveTextContent('none error');
      await advance(TRACKER_CYCLE_MS - 1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each(bads)('keeps the previous answer on screen when the next read is %s', async (_label, bad) => {
      fetchMock.mockImplementationOnce(() => answer(healthy())).mockImplementation(bad);
      render(<StateProbe />);
      await flush();
      expect(screen.getByTestId('state')).toHaveTextContent('futin fine');
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await flush();
      expect(screen.getByTestId('state')).toHaveTextContent('futin error');
    });
  });

  it('refetches on focus and re-arms from that answer', async () => {
    // First answer: stamp 5 s old → deadline 12_500. Second (the focus fetch): stamp 1 s old → deadline 16_500.
    fetchMock
      .mockImplementationOnce(() => answer(healthy()))
      .mockImplementationOnce(() => answer(payload([row({ polledAt: new Date(NOW - 1_000).toISOString() })])));
    render(<Probe />);
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advance(12_500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advance(16_500 - 12_500);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  /*
   * #231: two reads can be in flight at once — the focus refetch, the timer's read, `saveInterval`'s refetch — and resolve out of order. Only the newest may
   * write: a superseded answer that landed last used to repaint old stamps, re-aim the timer from them, and (if it failed) raise `error` over a good answer.
   * Each case starts read 1 on mount and read 2 on focus, and settles them by hand; `login` tells the two payloads apart.
   */
  describe('overlapping reads', () => {
    function deferred() {
      let resolve!: (res: Response) => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<Response>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }
    const reply = (login: string, ageMs: number) =>
      ({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ...payload([row({ polledAt: new Date(NOW - ageMs).toISOString() })]), platforms: [{ ...payload([]).platforms[0], login }] })
      }) as Response;

    function StateProbe() {
      const { data, error } = useTrackers();
      return <span>{`${data?.platforms[0]?.login ?? 'none'} ${error ? 'error' : 'fine'}`}</span>;
    }

    async function twoReads() {
      const first = deferred();
      const second = deferred();
      fetchMock.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
      render(<StateProbe />);
      await flush();
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      return { first, second };
    }

    async function settle(fn: () => void): Promise<void> {
      await act(async () => {
        fn();
      });
      for (let i = 0; i < 4; i++) await flush();
    }

    it('keeps the newer answer when the older one lands last', async () => {
      const { first, second } = await twoReads();
      await settle(() => second.resolve(reply('new', 1_000)));
      expect(screen.getByText('new fine')).toBeInTheDocument();
      await settle(() => first.resolve(reply('old', 5_000)));
      expect(screen.getByText('new fine')).toBeInTheDocument();
    });

    it('does not let the older answer re-aim the schedule', async () => {
      // Read 2's stamp is 1 s old: deadline 17_000 + 500 − 1_000 = 16_500. Read 1's is 18 s old — DUE, so obeyed it would arm the one-second floor.
      const { first, second } = await twoReads();
      await settle(() => second.resolve(reply('new', 1_000)));
      await settle(() => first.resolve(reply('old', 18_000)));
      await advance(1_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await advance(16_500 - 1_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('does not raise error when the older read fails after the newer one succeeded', async () => {
      const { first, second } = await twoReads();
      await settle(() => second.resolve(reply('new', 1_000)));
      await settle(() => first.reject(new Error('down')));
      expect(screen.getByText('new fine')).toBeInTheDocument();
      // No cycle-long retry replaced read 2's own timer: it still fires at 16_500, not at 17_000.
      await advance(16_500);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('still applies both answers when they land in order', async () => {
      // Read 1 (5 s old) would arm 12_500; read 2 (1 s old) re-arms 16_500 and renders.
      const { first, second } = await twoReads();
      await settle(() => first.resolve(reply('old', 5_000)));
      await settle(() => second.resolve(reply('new', 1_000)));
      expect(screen.getByText('new fine')).toBeInTheDocument();
      await advance(12_500);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await advance(16_500 - 12_500);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  it('clears the pending timer on unmount', async () => {
    const { unmount } = render(<Probe />);
    await flush();
    unmount();
    await advance(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

/*
 * A refused `POST /api/trackers/sync`: the reason sits beside the row, read through `errorOf` like every other refusal on the board (#464). The sentence must be
 * non-empty, because an empty one renders an empty alert and says less than the status does; a body that is not JSON falls to the status the same way.
 */
describe('saveInterval refusals', () => {
  function SaveProbe() {
    const { saveInterval, refusals } = useTrackers();
    return (
      <div>
        <button onClick={() => void saveInterval('futin/x', '5m')}>save</button>
        <span data-testid="refusal">{JSON.stringify(refusals)}</span>
      </div>
    );
  }

  function refuseWith(res: Partial<Response>): void {
    fetchMock.mockImplementation((url: string) => (url === '/api/trackers/sync' ? Promise.resolve({ ok: false, ...res } as Response) : answer(healthy())));
  }

  async function refusalAfterSave(): Promise<unknown> {
    render(<SaveProbe />);
    await flush();
    await act(async () => {
      screen.getByRole('button', { name: 'save' }).click();
    });
    await flush();
    return JSON.parse(screen.getByTestId('refusal').textContent ?? 'null');
  }

  it('reads the server sentence of a 400', async () => {
    refuseWith({ status: 400, json: () => Promise.resolve({ error: 'nope' }) });
    expect(await refusalAfterSave()).toEqual({ 'futin/x': 'nope' });
  });

  it('reads an empty sentence as the status, never as an empty alert', async () => {
    refuseWith({ status: 400, json: () => Promise.resolve({ error: '' }) });
    expect(await refusalAfterSave()).toEqual({ 'futin/x': 'refused (400)' });
  });

  it('reads a body that is not JSON as the status, and claims nothing about the change', async () => {
    refuseWith({ status: 502, json: () => Promise.reject(new SyntaxError('Unexpected token <')) });
    expect(await refusalAfterSave()).toEqual({ 'futin/x': 'request failed (502) — the change may or may not be saved' });
  });

  // #1024: one 409 means the `off` WAS stored and could not be undone. Read as "nothing changed", the pill kept the old interval and the next read, showing
  // `off`, deleted the only sentence that said so.
  describe('a refusal that names the interval now stored', () => {
    const STUCK = 'sync cannot be turned off while a run is starting in x — and sync stayed off';
    const at = (interval: '5m' | 'off') => payload([row({ interval, polledAt: new Date(NOW - 5_000).toISOString() })]);

    function OffProbe() {
      const { data, reload, saveInterval, refusals } = useTrackers();
      return (
        <div>
          <button onClick={() => void saveInterval('futin/x', 'off')}>save</button>
          <button onClick={reload}>reload</button>
          <span data-testid="interval">{data?.projects[0]?.interval}</span>
          <span data-testid="refusal">{refusals['futin/x']}</span>
        </div>
      );
    }
    const text = (id: string) => screen.getByTestId(id).textContent;
    const press = async (name: string) => {
      await act(async () => screen.getByRole('button', { name }).click());
      for (let i = 0; i < 6; i++) await flush();
    };

    /** The refusal's body is `body`, or whatever a function there does; every GET after it answers `after`, or never when `after` is null. */
    async function refuseOff(body: unknown, after: '5m' | 'off' | null, status = 409): Promise<void> {
      let refused = false;
      fetchMock.mockImplementation((url: string) => {
        if (url !== '/api/trackers/sync') return !refused ? answer(at('5m')) : after === null ? new Promise(() => {}) : answer(at(after));
        refused = true;
        return Promise.resolve({ ok: false, status, json: typeof body === 'function' ? body : () => Promise.resolve(body) } as Response);
      });
      render(<OffProbe />);
      await flush();
      expect(text('interval')).toBe('5m');
      await press('save');
    }

    it('shows the stuck off at once, before any read', async () => {
      await refuseOff({ error: STUCK, interval: 'off' }, null);
      expect([text('interval'), text('refusal')]).toEqual(['off', STUCK]);
    });

    it('keeps the sentence through the next read', async () => {
      await refuseOff({ error: STUCK, interval: 'off' }, 'off');
      await press('reload');
      expect([text('interval'), text('refusal')]).toEqual(['off', STUCK]);
    });

    it('drops an older read that was out when the refusal came', async () => {
      await refuseOff({ error: 'plain' }, '5m');
      let late!: () => void;
      let n = 0;
      fetchMock.mockImplementation((url: string) => {
        if (url === '/api/trackers/sync')
          return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: STUCK, interval: 'off' }) } as Response);
        n += 1;
        return n === 1 ? new Promise((resolve) => (late = () => resolve(answer(at('5m'))))) : answer(at('off'));
      });
      await press('reload');
      await press('save');
      late();
      for (let i = 0; i < 6; i++) await flush();
      expect([text('interval'), text('refusal')]).toEqual(['off', STUCK]);
    });

    // The read after it answers `off`, so a refetch would move the pill: there is none.
    it.each([[{ error: 'plain' }], [{ error: 'plain', interval: 'sometimes' }]])('leaves the pill alone for %j', async (body) => {
      await refuseOff(body, 'off');
      expect([text('interval'), text('refusal')]).toEqual(['5m', 'plain']);
    });

    // Neither says that nothing changed: the lost body may have been the stuck 409's, and a 5xx may follow a write that landed.
    describe.each([
      ['a refusal whose body was lost', 409, () => Promise.reject(new TypeError('network error')), 'request failed (409) — the change may or may not be saved'],
      ['a 5xx with no body', 500, () => Promise.reject(new SyntaxError('Unexpected end')), 'request failed (500) — the change may or may not be saved'],
      ['a 5xx with a sentence', 503, () => Promise.resolve({ error: 'database unavailable' }), 'database unavailable']
    ])('%s', (_what, status, json, message) => {
      it('reads again and shows the off that is stored', async () => {
        await refuseOff(json, 'off', status);
        expect(text('interval')).toBe('off');
      });

      it('keeps its message while the old interval is what the read shows', async () => {
        await refuseOff(json, '5m', status);
        expect([text('interval'), text('refusal')]).toEqual(['5m', message]);
      });
    });
  });

  // #884: an aborted write may have landed (#818), so the sentence may not promise otherwise, and a refetch is what finds out. The repo is `off` throughout, so
  // no timer is armed and every read counted here is one `saveInterval` asked for.
  describe('a write with no answer in WRITE_FETCH_TIMEOUT_MS', () => {
    const rowAt = (interval: '5m' | 'off') => payload([row({ interval, polledAt: new Date(NOW - 5_000).toISOString() })]);
    let landed: boolean;
    const reads = (): number => fetchMock.mock.calls.filter(([url]) => url === '/api/trackers').length;

    async function abortTheWrite(write: typeof hungUntilAborted = hungUntilAborted): Promise<unknown> {
      fetchMock.mockImplementation((url: string, init?: RequestInit) =>
        url === '/api/trackers/sync' ? write(url, init) : answer(rowAt(landed && reads() > 1 ? '5m' : 'off'))
      );
      await refusalAfterSave();
      expect(reads()).toBe(1);
      await advance(WRITE_FETCH_TIMEOUT_MS);
      for (let i = 0; i < 6; i++) await flush();
      return JSON.parse(screen.getByTestId('refusal').textContent ?? 'null');
    }

    it('says the change may or may not be saved, and refetches once', async () => {
      landed = false;
      expect(await abortTheWrite()).toEqual({ 'futin/x': 'the server did not answer — the change may or may not be saved' });
      expect(reads()).toBe(2);
    });

    // #1026: a refusal's status arrived but its sentence never did, so nothing on screen may claim to know what the server said.
    it('says the same when a refusal stalls in its body', async () => {
      landed = false;
      const stalled = () => Promise.resolve({ ok: false, status: 409, json: () => new Promise(() => {}) } as Response);
      expect(await abortTheWrite(stalled)).toEqual({ 'futin/x': 'the server did not answer — the change may or may not be saved' });
      expect(reads()).toBe(2);
    });

    it('drops the refusal when that refetch shows the write had landed', async () => {
      landed = true;
      expect(await abortTheWrite()).toEqual({});
      expect(reads()).toBe(2);
    });
  });

  // #884: what a control waits on to open again. Settled at the POST's answer, it opened over the old value.
  it.each([
    ['landed', () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) } as Response)],
    ['got no answer', () => Promise.reject(new TypeError('Failed to fetch'))]
  ])('stays pending until the refetch after a write that %s has answered', async (_how, post) => {
    let settled = false;
    let answerRead!: () => void;
    function Awaiting() {
      const { saveInterval } = useTrackers();
      return <button onClick={() => void saveInterval('futin/x', '5m').then(() => (settled = true))}>save</button>;
    }
    render(<Awaiting />);
    await flush();
    fetchMock.mockImplementation((url: string) =>
      url === '/api/trackers/sync'
        ? post()
        : new Promise((resolve) => (answerRead = () => resolve(answer(healthy()))))
    );
    await act(async () => {
      screen.getByRole('button', { name: 'save' }).click();
    });
    for (let i = 0; i < 6; i++) await flush();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/trackers')).toHaveLength(2);
    expect(settled).toBe(false);
    await act(async () => answerRead());
    for (let i = 0; i < 6; i++) await flush();
    expect(settled).toBe(true);
  });
});

describe('TrackersContext', () => {
  it('the provider hands one state to every reader', async () => {
    render(
      <TrackersProvider>
        <ContextProbe testId="a" />
        <ContextProbe testId="b" />
      </TrackersProvider>
    );
    await flush();
    expect(screen.getByTestId('a')).toHaveTextContent('futin');
    expect(screen.getByTestId('b')).toHaveTextContent('futin');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a reader without a provider sees the loading state and does not throw', async () => {
    render(<ContextProbe />);
    await flush();
    expect(screen.getByText('none')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/** Flips `document.visibilityState` (a getter jsdom pins to `visible`) and fires the event `useNewestReadPoll` listens for. */
function setVisibility(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

describe('useTrackers in a hidden tab (#822)', () => {
  afterEach(() => {
    // Back to jsdom's own getter, so no later case inherits a hidden page.
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  it('asks nothing while hidden however far the clock runs, then once the moment the tab is visible again', async () => {
    render(<Probe />);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    setVisibility('hidden');
    await advance(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    setVisibility('visible');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
