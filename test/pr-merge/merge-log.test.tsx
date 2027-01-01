/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';

import PullRequestsView from '../../client/src/components/github/PullRequestsView';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';
import { PullRequestsProvider } from '../../client/src/hooks/PullRequestsContext';
import { TimeZoneProvider } from '../../client/src/hooks/TimeZoneContext';
import { TrackersContext } from '../../client/src/hooks/TrackersContext';
import { PRS_POLL_MS } from '../../client/src/hooks/usePullRequests';
import { logView, MERGE_LOG_SEEN_KEY } from '../../client/src/lib/pr-merge';
import type { PrMergeLogEntry, PrMergeLogPayload, PrMergeNeed, PrMergePayload, PrMergeSettings, PullRequestsPayload } from '../../shared/types';

/**
 * The merge log modal on GitHub › PRs, opened through the band's chip so that the number it opens with, the marking seen and the reopening are the page's own.
 * The board's time zone is Tokyo (UTC+9) on purpose, far from any machine's likely zone, so a clock read in the browser's zone fails here.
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
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const ON: PrMergeSettings = { enabled: true, repos: ['acme/web', 'acme/api'], mergeUnstarted: false, quietMinutes: 30, limit: 3, stuckHours: 24, source: 'file' };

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

let seq = 0;
/** An entry; each call numbers above the last, so a list built oldest first is passed to `serve` in any order. */
function entry(over: Partial<PrMergeLogEntry> = {}): PrMergeLogEntry {
  seq += 1;
  return { seq, at: ago(13 * MIN), outcome: 'merged', repo: 'acme/web', number: seq, title: `title ${seq}`, reason: '', ...over };
}
const need = (over: Partial<PrMergeNeed> = {}): PrMergeNeed => ({ repo: 'acme/web', number: 12, title: 'a stuck one', reason: 'changes requested', since: ago(HOUR), ...over });

let config: PrMergeSettings;
let log: PrMergeLogPayload;
let failLog: boolean;
let logReads: number;

const serve = (entries: PrMergeLogEntry[], over: Partial<PrMergeLogPayload> = {}): void => {
  log = { entries: [...entries].sort((a, b) => b.seq - a.seq), needs: [], lastRun: { at: ago(13 * MIN), repos: 5 }, error: null, ...over };
};

function statusBody(): PrMergePayload {
  return {
    config,
    lastRun: log.lastRun,
    scheduled: null,
    newest: log.error !== null || log.entries.length === 0 ? null : log.entries[0].seq,
    unseen: { total: 0, needsPerson: 0 },
    error: log.error
  };
}

const answer = (status: number, body: unknown) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(JSON.parse(JSON.stringify(body)) as unknown) } as Response);

beforeEach(() => {
  seq = 0;
  localStorage.clear();
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  config = ON;
  serve([]);
  failLog = false;
  logReads = 0;
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/prs' || url === '/api/prs/refresh') return answer(200, PRS);
    if (url === '/api/agents/pr-resolve') return answer(200, { resolves: [] });
    if (url === '/api/settings/timezone') return answer(200, { timeZone: 'Asia/Tokyo' });
    if (url === '/api/pr-merge/log') {
      logReads += 1;
      return failLog ? answer(500, { error: 'boom' }) : answer(200, log);
    }
    if (url === '/api/pr-merge' || url.startsWith('/api/pr-merge?')) return answer(200, statusBody());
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

async function mount(): Promise<void> {
  const trackers = {
    data: { platforms: [], projects: [{ source: 'github' }] } as never,
    loading: false,
    error: false,
    reload: () => {},
    saveInterval: () => Promise.resolve(),
    refusals: {}
  };
  render(
    <TimeZoneProvider>
      <TrackersContext.Provider value={trackers}>
        <OrchestratorRunsProvider>
          <PullRequestsProvider>
            <PullRequestsView />
          </PullRequestsProvider>
        </OrchestratorRunsProvider>
      </TrackersContext.Provider>
    </TimeZoneProvider>
  );
  await advance(0);
}

async function open(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: /^Merge log/ }));
  await advance(0);
}

async function mountOpen(): Promise<void> {
  await mount();
  await open();
}

const close = async (): Promise<void> => {
  fireEvent.click(within(dialog()).getByRole('button', { name: 'close' }));
  await advance(0);
};

const dialog = (): HTMLElement => screen.getByRole('dialog', { name: 'Merge log' });
const rows = (): HTMLElement[] => Array.from(dialog().querySelectorAll<HTMLElement>('tbody tr:not(.mlog-div)'));
const titleOf = (row: HTMLElement): string => row.querySelector('.mlog-d')?.childNodes[0]?.textContent ?? '';
const titles = (): string[] => rows().map(titleOf);
/** Every body row top to bottom, a divider as its own words. */
const lines = (): string[] =>
  Array.from(dialog().querySelectorAll<HTMLElement>('tbody tr')).map((tr) => (tr.classList.contains('mlog-div') ? (tr.textContent ?? '') : titleOf(tr)));
const outcomes = (): HTMLElement => within(dialog()).getByRole('group', { name: 'Outcome' });
const options = (): string[] => within(outcomes()).getAllByRole('button').map((b) => b.textContent ?? '');
const pickOutcome = (name: string): void => {
  fireEvent.click(within(outcomes()).getByRole('button', { name: new RegExp(`^${name} \\d+$`) }));
};
const pickRepo = (repo: string): void => {
  fireEvent.change(within(dialog()).getByRole('combobox', { name: 'Repo' }), { target: { value: repo } });
};
const figure = (id: 'needs' | 'day' | 'week'): HTMLElement => within(dialog()).getByTestId(`mlog-fig-${id}`);
const figureText = (id: 'needs' | 'day' | 'week'): string[] =>
  ['.ui-figure-label', '.ui-figure-value', '.ui-figure-line'].map((s) => figure(id).querySelector(s)?.textContent ?? '');
const sub = (): string => dialog().querySelector('.ui-sheet-sub')?.textContent ?? '';

describe('logView', () => {
  const view = (over: Partial<Parameters<typeof logView>[0]>) =>
    logView({ entries: [], needs: [], repo: 'all', outcome: 'all', shown: 20, seenSeq: null, now: NOW, ...over });

  it('splits the drawn rows at the seen number, and leaves them all earlier without one', () => {
    const entries = [entry({ seq: 3 }), entry({ seq: 2 }), entry({ seq: 1 })];
    expect(view({ entries, seenSeq: 1 }).fresh.map((e) => e.seq)).toEqual([3, 2]);
    expect(view({ entries, seenSeq: 1 }).earlier.map((e) => e.seq)).toEqual([1]);
    expect(view({ entries, seenSeq: null }).fresh).toEqual([]);
    expect(view({ entries, seenSeq: 0, shown: 2 })).toMatchObject({ total: 3, earlier: [] });
  });

  it('names the longest-waiting of the repo’s needs, whatever order they come in', () => {
    // The longest waiting is neither first nor last, of all the needs and of `acme/web`'s.
    const needs = [
      need({ number: 1, since: ago(HOUR) }),
      need({ repo: 'acme/api', number: 3, since: ago(9 * HOUR) }),
      need({ number: 2, since: ago(3 * HOUR) }),
      need({ number: 4, since: ago(2 * HOUR) })
    ];
    expect(view({ needs }).stats.needs).toMatchObject({ count: 4, longest: { repo: 'acme/api', number: 3 } });
    expect(view({ needs, repo: 'acme/web' }).stats.needs).toMatchObject({ count: 3, longest: { number: 2 } });
    expect(view({}).stats.needs).toEqual({ count: 0, longest: null });
  });
});

describe('the log’s head', () => {
  it('says the last run in the board’s zone and how many repos it read', async () => {
    serve([entry()]);
    await mountOpen();
    // 11:47 UTC is 20:47 in Tokyo.
    expect(sub()).toBe('last run 20:47 · 5 repos');
  });

  it('says `1 repo` for one', async () => {
    serve([entry()], { lastRun: { at: ago(13 * MIN), repos: 1 } });
    await mountOpen();
    expect(sub()).toBe('last run 20:47 · 1 repo');
  });

  it('says never run, with the one line and no filters', async () => {
    serve([], { lastRun: null });
    await mountOpen();
    expect(sub()).toBe('never run');
    expect(dialog()).toHaveTextContent('No run yet. A run starts from a scheduled job running pr-merge, or by hand.');
    expect(within(dialog()).queryByRole('combobox')).toBeNull();
    expect(within(dialog()).queryByRole('group', { name: 'Outcome' })).toBeNull();
    expect(dialog().querySelector('table')).toBeNull();
    expect(dialog().querySelector('.ui-figure-strip')).toBeNull();
  });

  // The script logs each write as it makes it and records the run only at its end, so a first run, and one after a killed run, looks like this.
  it('draws the rows of a log that no finished run has recorded, and counts only what it drew as seen', async () => {
    serve([entry({ title: 'one' }), entry({ title: 'two' })], { lastRun: null, needs: [need()] });
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    await mountOpen();
    expect(sub()).toBe('no finished run on record');
    expect(dialog()).not.toHaveTextContent('No run yet');
    expect(lines()).toEqual(['New since you last looked', 'two', 'Earlier', 'one']);
    expect(options()).toEqual(['All 2', 'Needs you 0', 'Merged 2', 'Updated 0']);
    expect(figureText('needs')).toEqual(['needs you', '1PR', 'web #12']);
    expect(localStorage.getItem(MERGE_LOG_SEEN_KEY)).toBe('2');
  });

  it('shows the server’s reason in that line’s place when a file cannot be read', async () => {
    serve([], { lastRun: null, error: 'state.json unreadable (bad JSON)' });
    await mountOpen();
    expect(sub()).toBe('never run');
    expect(dialog()).toHaveTextContent('state.json unreadable (bad JSON)');
    expect(dialog()).not.toHaveTextContent('No run yet');
    expect(within(dialog()).queryByRole('combobox')).toBeNull();
  });

  it('says so when the first read fails, and draws no rows', async () => {
    failLog = true;
    await mountOpen();
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('log unavailable — boom');
    expect(rows()).toEqual([]);
  });

  it('keeps the last rows and says so when a later read fails', async () => {
    serve([entry()]);
    await mountOpen();
    failLog = true;
    await advance(PRS_POLL_MS);
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('refresh failed — boom');
    expect(titles()).toEqual(['title 1']);
    failLog = false;
    await advance(PRS_POLL_MS);
    expect(within(dialog()).queryByRole('alert')).toBeNull();
  });
});

describe('the log’s rows', () => {
  it('draws each outcome’s pill, and the reason under the title', async () => {
    serve([
      entry({ title: 'm', reason: 'merged without CI' }),
      entry({ title: 'u', outcome: 'updated', reason: 'was behind main' }),
      entry({ title: 'n', outcome: 'needs you', reason: 'conflicts with main' }),
      entry({ title: 'Could not read this repo', outcome: 'not read', number: null, reason: 'Could not resolve to a Repository' })
    ]);
    await mountOpen();
    const seen = rows().map((row) => [row.querySelector('.ui-pill')?.className, row.querySelector('.ui-pill')?.textContent, titleOf(row)]);
    expect(seen).toEqual([
      ['ui-pill ui-pill-warn', 'not read', 'Could not read this repo'],
      ['ui-pill ui-pill-bad', 'needs you', 'n'],
      ['ui-pill ui-pill-neutral', 'updated', 'u'],
      ['ui-pill ui-pill-done', 'merged', 'm']
    ]);
    expect(rows().map((row) => row.querySelector('.mlog-why')?.textContent)).toEqual([
      'Could not resolve to a Repository',
      'conflicts with main',
      'was behind main',
      'merged without CI'
    ]);
    // No number and no link on a repo that could not be read.
    expect(rows()[0].querySelector('a')).toBeNull();
    expect(rows()[0].querySelector('.mlog-n')?.textContent).toBe('');
  });

  it('links the number to the PR on GitHub in a new tab', async () => {
    serve([entry({ repo: 'acme/api', number: 41 })]);
    await mountOpen();
    const link = within(dialog()).getByRole('link', { name: '#41' });
    expect(link).toHaveAttribute('href', 'https://github.com/acme/api/pull/41');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
  });

  it('reads times in the board’s zone, naming the day once it is not today', async () => {
    serve([entry({ at: ago(3 * DAY) }), entry({ at: ago(13 * MIN) })]);
    await mountOpen();
    // 29 Dec 12:00 UTC is Tuesday 21:00 in Tokyo, and 11:47 UTC on 1 Jan is 20:47 the same day.
    expect(rows().map((row) => row.querySelector('time')?.textContent)).toEqual(['20:47', 'Tue 21:00']);
  });
});

describe('repo names in the log', () => {
  const rowNames = (): (string | null)[][] => rows().map((row) => [row.querySelector('.mlog-r')?.textContent ?? null, row.querySelector('.mlog-r')?.getAttribute('title') ?? null]);
  const picker = (): HTMLElement => within(dialog()).getByRole('combobox', { name: 'Repo' });
  const choices = (): string[][] => Array.from(picker().querySelectorAll('option')).map((o) => [o.value, o.textContent ?? '']);
  const needLine = (): HTMLElement => figure('needs').querySelector('.mlog-fig-need') as HTMLElement;

  it('are short in the rows, the picker and the needs line, with the owner in the title', async () => {
    serve([entry({ repo: 'acme/api' })], { needs: [need({ repo: 'acme/web', number: 12 })] });
    await mountOpen();
    expect(rowNames()).toEqual([['api', 'acme/api']]);
    expect(choices()).toEqual([
      ['all', 'All repos'],
      ['acme/api', 'api']
    ]);
    expect(picker()).not.toHaveAttribute('title');
    pickRepo('acme/api');
    expect(picker()).toHaveAttribute('title', 'acme/api');
    pickRepo('all');
    // The number is its own box, so a long name is cut before it and never over it.
    expect(needLine()).toHaveAttribute('title', 'acme/web #12');
    expect(needLine().querySelector('.mlog-fig-repo')?.textContent).toBe('web');
    expect(needLine().querySelector('.mlog-fig-num')?.textContent).toBe('#12');
  });

  it('keep the owner where two repos of the log share a short name, and only for those', async () => {
    serve([entry({ repo: 'acme/web' }), entry({ repo: 'futin/web' }), entry({ repo: 'acme/api' })]);
    await mountOpen();
    expect(rowNames().map(([name]) => name)).toEqual(['api', 'futin/web', 'acme/web']);
    expect(choices().map(([, label]) => label)).toEqual(['All repos', 'api', 'acme/web', 'futin/web']);
  });

  it('count a repo the needs list alone holds as sharing its short name', async () => {
    serve([entry({ repo: 'acme/web' })], { needs: [need({ repo: 'futin/web', number: 3 })] });
    await mountOpen();
    expect(rowNames()).toEqual([['acme/web', 'acme/web']]);
    expect(needLine().querySelector('.mlog-fig-repo')?.textContent).toBe('futin/web');
  });
});

// GitHub ignores case in a repo name, and the log keeps whatever spelling the settings held when a line was written.
describe('a repo the log spells two ways', () => {
  const both = (): PrMergeLogEntry[] => [
    entry({ title: 'old', repo: 'Acme/Web' }),
    entry({ title: 'api', repo: 'acme/api' }),
    entry({ title: 'new', repo: 'acme/web', outcome: 'updated' })
  ];
  const picker = (): HTMLElement => within(dialog()).getByRole('combobox', { name: 'Repo' });
  const choices = (): string[][] => Array.from(picker().querySelectorAll('option')).map((o) => [o.value, o.textContent ?? '']);
  const needs = [need({ repo: 'ACME/WEB', number: 7, since: ago(3 * HOUR) }), need({ repo: 'acme/web', number: 8 })];

  it('is one choice, under the newest entry’s spelling, with all its rows, counts and figures', async () => {
    serve(both(), { needs });
    await mountOpen();
    expect(choices()).toEqual([
      ['all', 'All repos'],
      ['acme/api', 'api'],
      ['acme/web', 'web']
    ]);
    expect(rows().map((row) => row.querySelector('.mlog-r')?.textContent)).toEqual(['web', 'api', 'web']);
    expect(figureText('needs')).toEqual(['needs you', '2PRs', 'web #7']);
    pickRepo('acme/web');
    expect(titles()).toEqual(['new', 'old']);
    expect(options()).toEqual(['All 2', 'Needs you 0', 'Merged 1', 'Updated 1']);
    expect([figureText('needs'), figureText('day'), figureText('week')]).toEqual([
      ['needs you', '2PRs', 'web #7'],
      ['last 24 h', '1merged', '1 updated'],
      ['last 7 days', '1merged', '1 updated']
    ]);
  });

  it('keeps the pick when a newer entry brings the other spelling', async () => {
    serve(both());
    await mountOpen();
    pickRepo('acme/web');
    serve([...log.entries, entry({ title: 'newest', repo: 'Acme/Web' })]);
    await advance(PRS_POLL_MS);
    expect(picker()).toHaveValue('Acme/Web');
    expect(choices().map(([value]) => value)).toEqual(['all', 'Acme/Web', 'acme/api']);
    expect(titles()).toEqual(['newest', 'new', 'old']);
  });
});

describe('the log’s filters', () => {
  const mixed = (): PrMergeLogEntry[] => [
    entry({ title: 'web merged' }),
    entry({ title: 'web needs', outcome: 'needs you' }),
    entry({ title: 'api merged', repo: 'acme/api' }),
    entry({ title: 'api updated', repo: 'acme/api', outcome: 'updated' })
  ];

  it('filters by outcome, by repo and by both, the counts following the repo', async () => {
    serve(mixed());
    await mountOpen();
    expect(options()).toEqual(['All 4', 'Needs you 1', 'Merged 2', 'Updated 1']);
    expect(Array.from(within(dialog()).getByRole('combobox', { name: 'Repo' }).querySelectorAll('option')).map((o) => o.textContent)).toEqual([
      'All repos',
      'api',
      'web'
    ]);

    pickOutcome('Merged');
    expect(titles()).toEqual(['api merged', 'web merged']);
    expect(options()).toEqual(['All 4', 'Needs you 1', 'Merged 2', 'Updated 1']);

    pickRepo('acme/api');
    expect(titles()).toEqual(['api merged']);
    expect(options()).toEqual(['All 2', 'Needs you 0', 'Merged 1', 'Updated 1']);

    pickOutcome('All');
    expect(titles()).toEqual(['api updated', 'api merged']);
  });

  it('offers Not read only when the log holds one, whichever repo is picked', async () => {
    serve([...mixed(), entry({ repo: 'acme/api', outcome: 'not read', number: null, title: 'Could not read this repo' })]);
    await mountOpen();
    expect(options()).toEqual(['All 5', 'Needs you 1', 'Merged 2', 'Updated 1', 'Not read 1']);
    pickRepo('acme/web');
    expect(options()).toEqual(['All 2', 'Needs you 1', 'Merged 1', 'Updated 0', 'Not read 0']);
  });

  it('holds every count at the width of its whole-log value, so picking a repo moves no segment', async () => {
    serve([...Array.from({ length: 10 }, () => entry()), entry({ repo: 'acme/api', outcome: 'updated' })]);
    await mountOpen();
    const widths = (): string[] => Array.from(outcomes().querySelectorAll<HTMLElement>('.ui-seg-count')).map((c) => c.style.minWidth);
    // All 11, Needs you 0, Merged 10, Updated 1.
    expect(widths()).toEqual(['2ch', '1ch', '2ch', '1ch']);
    pickRepo('acme/api');
    expect(options()).toEqual(['All 1', 'Needs you 0', 'Merged 0', 'Updated 1']);
    expect(widths()).toEqual(['2ch', '1ch', '2ch', '1ch']);
  });

  it('puts the repo picker before the outcome switch, where no count can move it', async () => {
    serve([entry()]);
    await mountOpen();
    const picker = within(dialog()).getByRole('combobox', { name: 'Repo' });
    expect(picker.compareDocumentPosition(outcomes()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says when nothing matches', async () => {
    serve([entry()]);
    await mountOpen();
    pickOutcome('Updated');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent('Nothing in the log matches.');
  });

  it('starts both at All on every opening', async () => {
    serve(mixed());
    await mountOpen();
    pickRepo('acme/api');
    pickOutcome('Updated');
    await close();
    await open();
    expect(within(dialog()).getByRole('combobox', { name: 'Repo' })).toHaveValue('all');
    expect(within(outcomes()).getByRole('button', { name: 'All 4' })).toHaveAttribute('aria-pressed', 'true');
    expect(rows()).toHaveLength(4);
  });
});

describe('the log’s three figures', () => {
  const merged = (age: number, repo = 'acme/web') => entry({ at: ago(age), repo });
  const updated = (age: number, repo = 'acme/web') => entry({ at: ago(age), repo, outcome: 'updated' });

  it('follow the repo filter and not the outcome filter', async () => {
    serve(
      [merged(HOUR), merged(2 * DAY), updated(HOUR), merged(HOUR, 'acme/api'), merged(HOUR, 'acme/api'), updated(2 * DAY, 'acme/api')],
      {
        needs: [
          need({ number: 7, since: ago(HOUR) }),
          need({ repo: 'acme/api', number: 9, since: ago(5 * HOUR) }),
          need({ repo: 'acme/api', number: 10, since: ago(2 * HOUR) })
        ]
      }
    );
    await mountOpen();
    const all = [figureText('needs'), figureText('day'), figureText('week')];
    expect(all).toEqual([
      ['needs you', '3PRs', 'api #9'],
      ['last 24 h', '3merged', '1 updated'],
      ['last 7 days', '4merged', '2 updated']
    ]);
    pickOutcome('Updated');
    expect([figureText('needs'), figureText('day'), figureText('week')]).toEqual(all);

    pickRepo('acme/web');
    expect([figureText('needs'), figureText('day'), figureText('week')]).toEqual([
      ['needs you', '1PR', 'web #7'],
      ['last 24 h', '1merged', '1 updated'],
      ['last 7 days', '2merged', '1 updated']
    ]);
    pickRepo('acme/api');
    expect([figureText('needs'), figureText('day'), figureText('week')]).toEqual([
      ['needs you', '2PRs', 'api #9'],
      ['last 24 h', '2merged', '0 updated'],
      ['last 7 days', '2merged', '1 updated']
    ]);
  });

  it('count the PRs that need a person now, not the log’s lines, red above zero', async () => {
    serve([entry({ outcome: 'needs you' }), entry({ outcome: 'needs you' }), entry({ outcome: 'needs you' })], { needs: [need()] });
    await mountOpen();
    expect(figureText('needs')).toEqual(['needs you', '1PR', 'web #12']);
    expect(figure('needs').querySelector('.ui-figure-value')).toHaveClass('ui-figure-bad');
  });

  it('are not red at zero, and say nothing is stuck', async () => {
    serve([entry({ outcome: 'needs you' })]);
    await mountOpen();
    expect(figureText('needs')).toEqual(['needs you', '0PRs', 'nothing is stuck']);
    expect(figure('needs').querySelector('.ui-figure-value')).not.toHaveClass('ui-figure-bad');
  });

  it.each([
    ['day', DAY, '1merged'],
    ['day', DAY + SEC, '0merged'],
    ['week', 7 * DAY, '1merged'],
    ['week', 7 * DAY + SEC, '0merged']
  ] as const)('the %s figure at an age of %i ms reads %s', (id, age, value) => {
    const stats = logView({ entries: [merged(age)], needs: [], repo: 'all', outcome: 'all', shown: 20, seenSeq: null, now: NOW }).stats;
    expect(`${stats[id].merged}merged`).toBe(value);
  });
});

describe('the log’s paging', () => {
  const many = (n: number): PrMergeLogEntry[] => Array.from({ length: n }, () => entry());
  const more = (): HTMLElement | null => within(dialog()).queryByRole('button', { name: 'Load more' });
  const count = (): string => dialog().querySelector('.mlog-more')?.textContent ?? '';

  it('draws 20 of 20 with no Load more and no count', async () => {
    serve(many(20));
    await mountOpen();
    expect(rows()).toHaveLength(20);
    expect(more()).toBeNull();
    expect(count()).toBe('');
  });

  it('draws 20 of 21, then 21', async () => {
    serve(many(21));
    await mountOpen();
    expect(rows()).toHaveLength(20);
    expect(count()).toBe('Load more20 of 21');
    fireEvent.click(more() as HTMLElement);
    expect(rows()).toHaveLength(21);
    expect(more()).toBeNull();
    expect(count()).toBe('21 of 21');
  });

  it('takes two presses for 41', async () => {
    serve(many(41));
    await mountOpen();
    fireEvent.click(more() as HTMLElement);
    expect(rows()).toHaveLength(40);
    expect(count()).toBe('Load more40 of 41');
    fireEvent.click(more() as HTMLElement);
    expect(rows()).toHaveLength(41);
    expect(more()).toBeNull();
  });

  it('offers more and counts by the rows that match, not by the log’s length', async () => {
    serve([...many(21), ...Array.from({ length: 20 }, () => entry({ outcome: 'updated' }))]);
    await mountOpen();
    pickOutcome('Updated');
    expect(rows()).toHaveLength(20);
    expect(more()).toBeNull();
    expect(count()).toBe('');
    pickOutcome('Merged');
    expect(count()).toBe('Load more20 of 21');
  });

  /** jsdom lays nothing out, so the scroller's `scrollTop` is a stored number here. */
  const scroller = (): { top: number } => {
    const body = dialog().querySelector('.ui-modal-body') as HTMLElement;
    const state = { top: 500 };
    Object.defineProperty(body, 'scrollTop', { configurable: true, get: () => state.top, set: (v: number) => void (state.top = v) });
    return state;
  };

  it.each([
    ['outcome', () => pickOutcome('Merged')],
    ['repo', () => pickRepo('acme/web')]
  ])('goes back to 20 and scrolls to the top when the %s filter changes', async (_name, change) => {
    serve(many(45));
    await mountOpen();
    fireEvent.click(more() as HTMLElement);
    const state = scroller();
    // Loading more keeps the reader's place.
    fireEvent.click(more() as HTMLElement);
    expect(state.top).toBe(500);
    change();
    expect(state.top).toBe(0);
    expect(rows()).toHaveLength(20);
    expect(count()).toBe('Load more20 of 45');
  });
});

describe('last seen in the log', () => {
  const three = (): PrMergeLogEntry[] => [entry({ title: 'one' }), entry({ title: 'two' }), entry({ title: 'three' })];

  it('draws the entries newer than the opening number first, then Earlier', async () => {
    serve(three());
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    await mountOpen();
    expect(lines()).toEqual(['New since you last looked', 'three', 'two', 'Earlier', 'one']);
    expect(localStorage.getItem(MERGE_LOG_SEEN_KEY)).toBe('3');
  });

  it('draws no dividers when nothing is new', async () => {
    serve(three());
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '3');
    await mountOpen();
    expect(lines()).toEqual(['three', 'two', 'one']);
  });

  it('draws no Earlier when everything drawn is new', async () => {
    serve(three());
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '0');
    await mountOpen();
    expect(lines()).toEqual(['New since you last looked', 'three', 'two', 'one']);
  });

  it('puts an entry arriving while open in the first group, and counts it seen', async () => {
    serve(three());
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '3');
    await mountOpen();
    serve([...log.entries, entry({ title: 'four' })]);
    await advance(PRS_POLL_MS);
    expect(lines()).toEqual(['New since you last looked', 'four', 'Earlier', 'three', 'two', 'one']);
    expect(localStorage.getItem(MERGE_LOG_SEEN_KEY)).toBe('4');
    await close();
    expect(screen.getByRole('button', { name: /^Merge log/ }).textContent).toBe('Merge log');
  });

  it('counts the first entry of a log that was empty at opening as new', async () => {
    serve([]);
    await mountOpen();
    serve([entry({ title: 'first' })]);
    await advance(PRS_POLL_MS);
    expect(lines()).toEqual(['New since you last looked', 'first']);
  });

  it('draws nothing as new when the log could not be read at the press and nothing is stored', async () => {
    serve([], { lastRun: null, error: 'log.jsonl unreadable' });
    await mountOpen();
    expect(localStorage.getItem(MERGE_LOG_SEEN_KEY)).toBeNull();
    serve(three());
    await advance(PRS_POLL_MS);
    expect(lines()).toEqual(['three', 'two', 'one']);
  });

  it('keeps the number it opened with when the chip is pressed again behind the open log', async () => {
    serve(three());
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    await mountOpen();
    await open();
    expect(lines()).toEqual(['New since you last looked', 'three', 'two', 'Earlier', 'one']);
  });

  it('marks seen only what its own read has drawn, not what the status read is ahead by', async () => {
    serve(three());
    await mountOpen();
    failLog = true;
    serve([...log.entries, entry({ title: 'four' })]);
    await advance(PRS_POLL_MS);
    expect(titles()).toEqual(['three', 'two', 'one']);
    expect(localStorage.getItem(MERGE_LOG_SEEN_KEY)).toBe('3');
    failLog = false;
    await advance(PRS_POLL_MS);
    expect(localStorage.getItem(MERGE_LOG_SEEN_KEY)).toBe('4');
  });

  it('drops the first group after closing and reopening', async () => {
    serve(three());
    localStorage.setItem(MERGE_LOG_SEEN_KEY, '1');
    await mountOpen();
    await close();
    await open();
    expect(lines()).toEqual(['three', 'two', 'one']);
  });
});

describe('the log read and the shell', () => {
  it('reads the log only while the modal is open', async () => {
    serve([entry()]);
    await mount();
    await advance(PRS_POLL_MS);
    expect(logReads).toBe(0);
    await open();
    expect(logReads).toBe(1);
    await close();
    await advance(3 * PRS_POLL_MS);
    expect(logReads).toBe(1);
  });

  it('is the tall single shape', async () => {
    await mountOpen();
    expect(dialog()).toHaveClass('ui-modal-single', 'ui-modal-tall');
  });

  it('stays open when the switch is turned off elsewhere, with only the button gone', async () => {
    serve([entry()]);
    await mountOpen();
    config = { ...ON, enabled: false };
    await advance(PRS_POLL_MS);
    expect(screen.queryByRole('button', { name: /^Merge log/ })).toBeNull();
    expect(titles()).toEqual(['title 1']);
    await act(async () => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
