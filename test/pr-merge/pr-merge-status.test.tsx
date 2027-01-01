/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import PullRequestsView from '../../client/src/components/github/PullRequestsView';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';
import { PullRequestsProvider } from '../../client/src/hooks/PullRequestsContext';
import { TrackersContext } from '../../client/src/hooks/TrackersContext';
import { PRS_POLL_MS } from '../../client/src/hooks/usePullRequests';
import { fetchPrMerge, MERGE_LOG_SEEN_KEY, pillOf, seenState } from '../../client/src/lib/pr-merge';
import type { PrMergePayload, PrMergeScheduled, PrMergeSettings, PullRequestsPayload } from '../../shared/types';

/**
 * The `Merge log` chip on GitHub › PRs and what a device remembers about the log. The fetch stub counts unseen entries from the `since` it was asked with, as
 * the server does, so a case can tell an answer asked before the press from one asked after it.
 */

jest.mock('../../client/src/hooks/useBoard', () => ({
  useBoard: () => ({ items: { items: [], errors: [] }, projects: [], loading: false, error: false, refetch: () => {} })
}));
jest.mock('../../client/src/hooks/useOrchestratorRuns', () => ({
  useOrchestratorRuns: () => ({
    runs: [],
    starting: [],
    remote: [],
    remoteStarting: [],
    refresh: () => Promise.resolve(),
    noteResume: () => {},
    resuming: null
  })
}));

const NOW = Date.parse('2027-01-01T12:00:00Z');
const MIN = 60_000;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const ON: PrMergeSettings = { enabled: true, repos: ['acme/web'], mergeUnstarted: false, quietMinutes: 30, limit: 3, stuckHours: 24, source: 'file' };

const PRS: PullRequestsPayload = {
  token: true,
  repos: [
    {
      repo: 'acme/web',
      polledAt: ago(1000),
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

let config: PrMergeSettings;
/** The log as the server holds it: `seq`, and whether the entry asks for a person. */
let log: { seq: number; needs: boolean }[];
let scheduled: PrMergeScheduled | null;
let lastRun: PrMergePayload['lastRun'];
let failStatus: boolean;
/** The reason the server gives for a state or log it could not read; its `newest` is `null` then. */
let unreadable: string | null;
/** Set to hold status answers: each read parks its release here, its body already computed from the `since` it was asked with. */
let held: (() => void)[] | null;
let asked: string[];
/** The signal each status request went out with. */
let signals: AbortSignal[];
/** How many times `/api/prs` was asked, and what it (and a forced refresh) answers. */
let prReads: number;
let prs: PullRequestsPayload;

const entries = (...seqs: number[]) => seqs.map((seq) => ({ seq, needs: false }));

function statusBody(url: string): PrMergePayload {
  const raw = new URL(url, 'http://x').searchParams.get('since');
  const unseen = raw === null ? [] : log.filter((e) => e.seq > Number(raw));
  return {
    config,
    lastRun,
    scheduled,
    newest: unreadable !== null || log.length === 0 ? null : Math.max(...log.map((e) => e.seq)),
    unseen: { total: unseen.length, needsPerson: unseen.filter((e) => e.needs).length },
    error: unreadable
  };
}

const answer = (status: number, body: unknown) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(JSON.parse(JSON.stringify(body)) as unknown) } as Response);

beforeEach(() => {
  localStorage.clear();
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  config = ON;
  log = [];
  scheduled = null;
  lastRun = null;
  failStatus = false;
  unreadable = null;
  held = null;
  asked = [];
  signals = [];
  prReads = 0;
  prs = PRS;
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/prs') prReads += 1;
    if (url === '/api/prs' || url === '/api/prs/refresh') return answer(200, prs);
    if (url === '/api/agents/pr-resolve') return answer(200, { resolves: [] });
    if (url === '/api/pr-merge' || url.startsWith('/api/pr-merge?')) {
      asked.push(url);
      signals.push(init?.signal as AbortSignal);
      if (failStatus) return answer(500, { error: 'boom' });
      const body = statusBody(url);
      const parked = held;
      if (parked !== null) return new Promise<Response>((resolve) => parked.push(() => resolve(answer(200, body))));
      return answer(200, body);
    }
    return answer(500, { error: 'not stubbed' });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function mount(): Promise<() => void> {
  const trackers = {
    data: { platforms: [], projects: [{ source: 'github' }] } as never,
    loading: false,
    error: false,
    reload: () => {},
    saveInterval: () => Promise.resolve(),
    refusals: {}
  };
  const { unmount } = render(
    <TrackersContext.Provider value={trackers}>
      <OrchestratorRunsProvider>
        <PullRequestsProvider>
          <PullRequestsView />
        </PullRequestsProvider>
      </OrchestratorRunsProvider>
    </TrackersContext.Provider>
  );
  await advance(0);
  return unmount;
}

const button = (): HTMLElement | null => screen.queryByRole('button', { name: /^Merge log/ });
const pill = (): HTMLElement | null => (button()?.querySelector('.ui-pill') as HTMLElement | null) ?? null;
const stored = (): string | null => localStorage.getItem(MERGE_LOG_SEEN_KEY);
/** Presses the chip and closes the log again: an open log marks whatever arrives as seen (`merge-log.test.tsx`), and these cases are about the chip. */
const press = async (): Promise<void> => {
  await act(async () => {
    fireEvent.click(button() as HTMLElement);
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'close' }));
  });
};

describe('pillOf', () => {
  const none = { total: 0, needsPerson: 0 };
  const every = (at: string): PrMergeScheduled => ({ at, everyMinutes: 20 });

  it('says nothing at exactly three intervals', () => {
    expect(pillOf({ scheduled: every(ago(60 * MIN)), unseen: none, now: NOW })).toBeNull();
  });

  it('counts the schedule’s own interval, not a fixed one', () => {
    expect(pillOf({ scheduled: { at: ago(120 * MIN), everyMinutes: 60 }, unseen: none, now: NOW })).toBeNull();
  });

  it('says not running one second past them, over a count too', () => {
    const late = every(ago(60 * MIN + 1000));
    expect(pillOf({ scheduled: late, unseen: none, now: NOW })).toEqual({ tone: 'warn', text: 'not running' });
    expect(pillOf({ scheduled: late, unseen: { total: 4, needsPerson: 1 }, now: NOW })).toEqual({ tone: 'warn', text: 'not running' });
  });

  it('is red when one new entry asks for a person, neutral when none does', () => {
    expect(pillOf({ scheduled: null, unseen: { total: 4, needsPerson: 1 }, now: NOW })).toEqual({ tone: 'bad', text: '4 new' });
    expect(pillOf({ scheduled: every(ago(MIN)), unseen: { total: 2, needsPerson: 0 }, now: NOW })).toEqual({ tone: 'neutral', text: '2 new' });
  });
});

describe('seenState', () => {
  it('stores the newest on a first visit and counts nothing', () => {
    expect(seenState(7, null, false)).toEqual({ count: false, seed: 7 });
  });

  it('stores nothing for an empty log', () => {
    expect(seenState(null, null, false)).toEqual({ count: false, seed: null });
    expect(seenState(null, 5, true)).toEqual({ count: false, seed: null });
  });

  it('counts above the stored number, and stores on opening', () => {
    expect(seenState(9, 7, false)).toEqual({ count: true, seed: null });
    expect(seenState(9, 7, true)).toEqual({ count: false, seed: 9 });
  });

  it('never lowers the stored number', () => {
    expect(seenState(9, 12, false)).toEqual({ count: false, seed: null });
    expect(seenState(9, 12, true)).toEqual({ count: false, seed: null });
    expect(seenState(9, 9, true)).toEqual({ count: false, seed: null });
  });
});

describe('the status payload guard', () => {
  it.each([
    ['lastRun', { at: 5, repos: 1 }],
    ['lastRun', 'yesterday'],
    ['scheduled', { at: ago(0) }],
    ['scheduled', { everyMinutes: 20 }],
    ['newest', '9'],
    ['error', 3]
  ])('refuses a wrong %s', async (key, value) => {
    global.fetch = jest.fn(() => answer(200, { ...statusBody('/api/pr-merge'), [key]: value })) as unknown as typeof fetch;
    await expect(fetchPrMerge(null)).rejects.toThrow('malformed /api/pr-merge response');
  });
});

describe('the Merge log button', () => {
  it('is drawn without a pill while the job has never run, left of Refresh, before the layout switch', async () => {
    await mount();
    expect(button()).toBeInTheDocument();
    expect(pill()).toBeNull();
    const refresh = screen.getByTestId('pr-band-refresh');
    const layout = screen.getByRole('group', { name: 'Layout' });
    expect((button() as HTMLElement).compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(refresh.compareDocumentPosition(layout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['off', { enabled: false }],
    ['unreadable', { source: 'unreadable' as const }]
  ])('is absent while the settings are %s', async (_name, patch) => {
    config = { ...ON, ...patch };
    await mount();
    expect(screen.getByTestId('pr-band-refresh')).toBeInTheDocument();
    expect(button()).toBeNull();
  });

  it('is absent when the status read fails before any answer, and stays after a later failure', async () => {
    failStatus = true;
    await mount();
    expect(screen.getByTestId('pr-band-refresh')).toBeInTheDocument();
    expect(button()).toBeNull();
    failStatus = false;
    await advance(PRS_POLL_MS);
    expect(button()).toBeInTheDocument();
    failStatus = true;
    await advance(PRS_POLL_MS);
    expect(button()).toBeInTheDocument();
  });

  it('does not hold the PR rows back while the status read is out', async () => {
    held = [];
    await mount();
    expect(screen.getByRole('group', { name: 'Layout' })).toBeInTheDocument();
    expect(button()).toBeNull();
    await act(async () => {
      held?.[0]?.();
    });
    await advance(0);
    expect(button()).toBeInTheDocument();
  });

  // The hung read's own deadline is `PRS_POLL_MS` too, so "no second request" is checked on a focus read halfway there, and the timer's poll after it.
  it('neither delays the next PR read nor is asked twice while it hangs', async () => {
    held = [];
    await mount();
    await advance(PRS_POLL_MS / 2);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await advance(0);
    expect(prReads).toBe(2);
    expect(asked).toHaveLength(1);
    await advance(PRS_POLL_MS);
    expect(prReads).toBe(3);
    // The first one ended at its deadline before the second went out: never two at once.
    expect(signals.map((x) => x.aborted)).toEqual([true, false]);
  });

  it('leaves Refresh to settle with the new rows while it hangs', async () => {
    held = [];
    await mount();
    prs = { ...PRS, repos: [{ ...PRS.repos[0]!, total: 5 }] };
    await act(async () => {
      fireEvent.click(screen.getByTestId('pr-band-refresh'));
    });
    await advance(0);
    expect(document.querySelector('.ui-band-sub')).toHaveTextContent('5 open in 1 repo');
    expect(screen.getByTestId('pr-band-refresh')).toHaveTextContent(/^Refresh$/);
    expect(asked).toHaveLength(1);
  });

  it('aborts a status read still out when the board unmounts', async () => {
    held = [];
    const unmount = await mount();
    expect(signals[0]?.aborted).toBe(false);
    unmount();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('says not running once the schedule is past three intervals', async () => {
    scheduled = { at: ago(60 * MIN + 1000), everyMinutes: 20 };
    await mount();
    expect(pill()).toHaveTextContent('not running');
    expect(pill()).toHaveClass('ui-pill-warn');
  });

  it('says nothing for an old run by hand', async () => {
    lastRun = { at: ago(24 * 60 * MIN), repos: 1 };
    await mount();
    expect(button()).toBeInTheDocument();
    expect(pill()).toBeNull();
  });

  it('stores the newest entry on the first visit, shows no count, and asks from it after that', async () => {
    log = entries(3, 4);
    await mount();
    expect(asked).toEqual(['/api/pr-merge']);
    expect(stored()).toBe('4');
    expect(pill()).toBeNull();
    await advance(PRS_POLL_MS);
    expect(asked).toEqual(['/api/pr-merge', '/api/pr-merge?since=4']);
  });

  it('stores 0 for a readable empty log, so the first entries logged later count as new', async () => {
    await mount();
    expect(stored()).toBe('0');
    expect(pill()).toBeNull();
    log = [{ seq: 1, needs: true }, { seq: 2, needs: false }];
    await advance(PRS_POLL_MS);
    expect(asked.at(-1)).toBe('/api/pr-merge?since=0');
    expect(pill()).toHaveTextContent('2 new');
    expect(pill()).toHaveClass('ui-pill-bad');
  });

  it('stores nothing for a log that could not be read, and counts none of it once it can', async () => {
    unreadable = 'log.jsonl unreadable';
    log = entries(3, 4);
    await mount();
    expect(stored()).toBeNull();
    unreadable = null;
    await advance(PRS_POLL_MS);
    expect(stored()).toBe('4');
    expect(pill()).toBeNull();
  });

  it('reads storage again on every use, so a number another tab raised is asked from and never lowered', async () => {
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    log = entries(1, 2);
    await mount();
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '9');
    await advance(PRS_POLL_MS);
    expect(asked.at(-1)).toBe('/api/pr-merge?since=9');
    await press();
    expect(stored()).toBe('9');
  });

  it.each(['junk', '-3', '2.5', ''])('reads %j in storage as a first visit', async (value) => {
    localStorage.setItem(MERGE_LOG_SEEN_KEY, value);
    log = entries(3, 4);
    await mount();
    expect(asked).toEqual(['/api/pr-merge']);
    expect(stored()).toBe('4');
    expect(pill()).toBeNull();
  });

  it('counts the new entries, and pressing it stores the newest and clears the count', async () => {
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    log = [{ seq: 1, needs: false }, { seq: 2, needs: false }, { seq: 3, needs: true }];
    await mount();
    expect(pill()).toHaveTextContent('2 new');
    expect(pill()).toHaveClass('ui-pill-bad');
    await press();
    expect(stored()).toBe('3');
    expect(pill()).toBeNull();
  });

  it('counts again for an entry that arrives after the press', async () => {
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    log = entries(1, 2);
    await mount();
    await press();
    log = entries(1, 2, 3);
    await advance(PRS_POLL_MS);
    expect(pill()).toHaveTextContent('1 new');
    expect(pill()).toHaveClass('ui-pill-neutral');
  });

  it('leaves a stored number above the newest', async () => {
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '50');
    log = entries(3, 4);
    await mount();
    expect(pill()).toBeNull();
    await press();
    expect(stored()).toBe('50');
  });

  it('does not bring the count back from an answer asked for before the press', async () => {
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    log = entries(1, 2, 3);
    await mount();
    expect(pill()).toHaveTextContent('2 new');
    held = [];
    await advance(PRS_POLL_MS);
    expect(held).toHaveLength(1);
    await press();
    expect(pill()).toBeNull();
    await act(async () => {
      held?.[0]?.();
    });
    await advance(0);
    expect(pill()).toBeNull();
    expect(stored()).toBe('3');
  });

  it('does not count seen entries again from such an answer when one more has arrived, and counts that one from the next read', async () => {
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    log = entries(1, 2, 3);
    await mount();
    held = [];
    log = entries(1, 2, 3, 4);
    await advance(PRS_POLL_MS);
    await press();
    await act(async () => {
      held?.[0]?.();
    });
    await advance(0);
    expect(pill()).toBeNull();
    held = null;
    await advance(PRS_POLL_MS);
    expect(pill()).toHaveTextContent('1 new');
  });

  it('clears and stays cleared when storage throws on read and on write', async () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    log = entries(1);
    await mount();
    expect(pill()).toBeNull();
    log = entries(1, 2);
    await advance(PRS_POLL_MS);
    expect(pill()).toHaveTextContent('1 new');
    await press();
    expect(pill()).toBeNull();
    await advance(PRS_POLL_MS);
    expect(asked.at(-1)).toBe('/api/pr-merge?since=2');
    expect(pill()).toBeNull();
  });
});
