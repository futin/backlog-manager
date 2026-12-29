/**
 * @jest-environment jsdom
 */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { App } from '../../client/src/App';
import { JiraChip } from '../../client/src/components/JiraChip';
import { TimeZoneContext } from '../../client/src/hooks/TimeZoneContext';
import { JiraContext } from '../../client/src/hooks/JiraContext';
import type { JiraState } from '../../client/src/hooks/useJira';
import { resetJiraBoardSweeps } from '../../client/src/hooks/useJiraBoardSweeps';
import { setJiraPage } from '../../client/src/hooks/useJiraPage';
import { NARROW_QUERY } from '../../client/src/hooks/useNarrow';
import { JIRA_BOARD_KEY, accessPhrase } from '../../client/src/lib/jira-boards';
import type { Section } from '../../client/src/lib/sections';
import type { JiraBoardStatus, JiraStatusPayload } from '../../shared/types';

/**
 * The Jira chip and its popover (Jira phase 2; spec §6.5; DESIGN.md §8.9.4). The context is provided directly, as `tracker-chip.test.tsx` does for
 * its own: what this suite owns is what the chip READS off a status payload, and `use-jira.test.tsx` owns how the payload arrives. The two home cases at the
 * bottom mount the real `App` instead, because "one chip in exactly one home" is a fact about the shell. Fake timers pin `useNow`'s one-second tick.
 */
jest.mock('../../client/src/components/board/BoardView', () => ({
  __esModule: true,
  default: () => require('react').createElement('div', null, 'board stub')
}));
jest.mock('../../client/src/components/settings/SettingsView', () => ({
  __esModule: true,
  default: () => require('react').createElement('div', null, 'settings stub')
}));

const NOW = Date.parse('2026-09-18T12:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

function board(over: Partial<JiraBoardStatus> = {}): JiraBoardStatus {
  return { id: 'b_00000001', name: 'Platform', roots: ['PLAT-1'], queries: [], interval: '1m', polledAt: ago(5_000), count: 4, truncated: false, failures: [], ...over };
}

function status(over: Partial<JiraStatusPayload> = {}): JiraStatusPayload {
  return {
    configured: true,
    configUnreadable: null,
    site: 'acme.atlassian.net',
    me: { accountId: 'a1', name: 'Ada Lovelace' },
    tokenKind: 'classic',
    access: 'ok',
    detail: null,
    boards: [board()],
    repos: {},
    repoDefaults: {},
    projects: [],
    skills: [],
    calls: { sweep: 12, last429At: null },
    live: {},
    armed: true,
    home: '/home/x',
    mentions: null,
    ...over
  };
}

let openSetup: jest.Mock;
let reloadMock: jest.Mock;

function wrap(data: JiraStatusPayload | null, section: Section) {
  const value: JiraState = { data, loading: false, error: false, reload: reloadMock };
  return (
    // Pinned to UTC so a wait end reads one clock, as `jira-mentions-page.test.tsx` does.
    <TimeZoneContext.Provider value={{ zone: 'UTC', stored: 'UTC', browser: 'UTC', save: () => Promise.resolve(null), saveError: null }}>
      <JiraContext.Provider value={value}>
        <JiraChip section={section} onOpenSetup={openSetup} />
      </JiraContext.Provider>
    </TimeZoneContext.Provider>
  );
}

function renderChip(data: JiraStatusPayload | null, section: Section = 'github') {
  const utils = render(wrap(data, section));
  return { ...utils, update: (next: JiraStatusPayload | null, nextSection: Section = section) => utils.rerender(wrap(next, nextSection)) };
}

const chip = () => screen.getByTestId('jira-chip');
const dotTone = () => chip().querySelector('.ui-status-dot')?.getAttribute('data-tone');

let user: ReturnType<typeof userEvent.setup>;
let fetchMock: jest.Mock;
let answer: (res: { ok: boolean; status: number; body: unknown }) => void;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  openSetup = jest.fn();
  reloadMock = jest.fn();
  fetchMock = jest.fn(
    () =>
      new Promise((resolve) => {
        answer = ({ ok, status, body }) => resolve({ ok, status, json: () => Promise.resolve(body) });
      })
  );
  (globalThis as { fetch?: unknown }).fetch = fetchMock;
});

afterEach(() => {
  // The board sweeps and the Jira page are module stores that outlive a render: a case that pressed a sync or turned a page leaves neither behind.
  act(() => {
    resetJiraBoardSweeps();
    setJiraPage('board');
  });
  localStorage.clear();
  jest.useRealTimers();
  Reflect.deleteProperty(globalThis, 'fetch');
  Reflect.deleteProperty(window as unknown as Record<string, unknown>, 'matchMedia');
});

describe('the Jira pill', () => {
  it('draws nothing while Jira is unconfigured, or before the first answer', () => {
    const { update } = renderChip(status({ configured: false, site: null, me: null, access: 'unconfigured', boards: [] }));
    expect(screen.queryByTestId('jira-chip')).toBeNull();
    update(null);
    expect(screen.queryByTestId('jira-chip')).toBeNull();
    update(status());
    expect(chip()).toBeInTheDocument();
  });

  it('draws the word Jira and the newest age, named for a screen reader', () => {
    renderChip(status({ boards: [board({ polledAt: ago(20_000) }), board({ id: 'b_00000002', name: 'Growth', polledAt: ago(5_000) })] }));
    expect(within(chip()).getByText('Jira')).toBeInTheDocument();
    expect(within(chip()).getByText('5 s')).toBeInTheDocument();
    expect(chip()).toHaveAccessibleName('Jira: on time');
    expect(dotTone()).toBe('green');
  });

  it('is red and named down while access is not ok or rate-limited', () => {
    const { update } = renderChip(status({ access: 'unauthorized' }));
    expect(dotTone()).toBe('red');
    expect(chip()).toHaveAccessibleName('Jira: down');
    update(status({ access: 'ok' }));
    expect(dotTone()).toBe('green');
  });

  it('names its grey: sync off with every board off, nothing connected with no board, not polled yet before the first sweep', () => {
    const { update } = renderChip(status({ boards: [board({ interval: 'off', polledAt: ago(60_000) })] }));
    expect(dotTone()).toBe('grey');
    expect(chip()).toHaveAccessibleName('Jira: sync off');
    update(status({ boards: [] }));
    expect(dotTone()).toBe('grey');
    expect(chip()).toHaveAccessibleName('Jira: nothing connected');
    update(status({ boards: [board({ polledAt: null })] }));
    expect(chip()).toHaveAccessibleName('Jira: not polled yet');
  });

  // The server answers 200 with no boards while its settings store is down: the boards may well be there, so neither the name nor the popover may count none.
  it('says the settings are unreadable, on the pill and in the popover, rather than that nothing is connected or syncing', async () => {
    renderChip(status({ boards: [], configUnreadable: 'database unavailable' }));
    expect(dotTone()).toBe('grey');
    expect(chip()).toHaveAccessibleName('Jira: settings unreadable');
    await user.click(chip());
    const pop = screen.getByRole('dialog', { name: 'Jira' });
    expect(within(pop).getByText('Jira settings cannot be read — database unavailable')).toBeInTheDocument();
    expect(within(pop).getByText('settings unreadable')).toBeInTheDocument();
    expect(pop).not.toHaveTextContent('sync off');
    expect(pop).not.toHaveTextContent('not yet');
  });

  it('is amber while rate-limited, and past twice a board’s own interval; a 5m board four minutes old is on time', () => {
    const { update } = renderChip(status({ access: 'rate-limited' }));
    expect(dotTone()).toBe('amber');
    update(status({ boards: [board({ interval: '1m', polledAt: ago(121_000) })] }));
    expect(dotTone()).toBe('amber');
    update(status({ boards: [board({ interval: '5m', polledAt: ago(4 * 60_000) }), board({ id: 'b_00000002', name: 'Growth', interval: '15s', polledAt: ago(31_000) })] }));
    expect(dotTone()).toBe('amber');
    update(status({ boards: [board({ interval: '5m', polledAt: ago(4 * 60_000) })] }));
    expect(dotTone()).toBe('green');
  });

  it('is grey with nothing polled, and ignores off boards', () => {
    const { update } = renderChip(status({ boards: [board({ polledAt: null })] }));
    expect(dotTone()).toBe('grey');
    update(status({ boards: [board({ interval: 'off', polledAt: ago(86_400_000) }), board({ id: 'b_00000002', name: 'Growth', polledAt: ago(5_000) })] }));
    expect(dotTone()).toBe('green');
  });

  it('closes on Escape and on a change of section', async () => {
    const { update } = renderChip(status());
    await user.click(chip());
    expect(screen.getByRole('dialog', { name: 'Jira' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(chip());
    update(status(), 'runs');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the popover', () => {
  const syncNow = () => screen.getByRole('button', { name: 'Sync now' });
  const rowOf = (name: string) => screen.getAllByTestId('jira-chip-board').find((r) => r.querySelector('.tracker-row-name')?.textContent === name) as HTMLElement;

  it('shows the disc, name, connected · site, the two figures, and a row per board with Jira’s own failure', async () => {
    renderChip(
      status({
        access: 'rate-limited',
        detail: 'Retry-After 60',
        calls: { sweep: 12, last429At: ago(4 * 60_000) },
        boards: [
          board({ id: 'b_00000001', name: 'Platform', polledAt: ago(12_000) }),
          board({ id: 'b_00000002', name: 'Growth', polledAt: null }),
          board({ id: 'b_00000003', name: 'Ops', polledAt: ago(90_000), failures: [{ kind: 'query', id: 'q_00000001', message: "Field 'foo' does not exist" }] })
        ]
      })
    );
    await user.click(chip());
    const pop = screen.getByRole('dialog', { name: 'Jira' });
    expect(within(pop).getByText('AL')).toBeInTheDocument();
    expect(within(pop).getByText('Ada Lovelace')).toBeInTheDocument();
    expect(within(pop).getByText(/connected · acme\.atlassian\.net/)).toBeInTheDocument();
    expect(within(pop).getByText('12 · last 429 4m ago')).toBeInTheDocument();
    const lines = within(pop).getAllByTestId('jira-chip-board');
    // By name (`boardsByName`), the order the picker and Setup use.
    expect(lines.map((l) => [l.querySelector('.tracker-row-name')?.textContent, l.querySelector('.jira-chip-board-line')?.textContent])).toEqual([
      ['Growth', 'not polled yet · every 1m'],
      ['Ops', "polled 1m ago · every 1m · Field 'foo' does not exist"],
      ['Platform', 'polled 12 s ago · every 1m']
    ]);
    expect(within(pop).getByText(accessPhrase('rate-limited') as string)).toBeInTheDocument();
    expect(within(pop).getByText(/Retry-After 60/)).toBeInTheDocument();
  });

  it('puts focus on Sync now, and the Jira setup link navigates to Jira › Setup', async () => {
    renderChip(status());
    await user.click(chip());
    expect(syncNow()).toHaveFocus();
    await user.click(screen.getByRole('button', { name: /Jira setup/ }));
    expect(openSetup).toHaveBeenCalledWith('setup');
    expect(screen.queryByRole('dialog', { name: 'Jira' })).toBeNull();
  });

  it('Sync now posts once on a double click with no body, is disabled while pending, then reloads', async () => {
    const { update } = renderChip(status());
    await user.click(chip());
    await user.dblClick(syncNow());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/jira/sweep');
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(syncNow()).toBeDisabled();
    expect(reloadMock).not.toHaveBeenCalled();
    await act(async () => answer({ ok: true, status: 200, body: {} }));
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(syncNow()).toBeEnabled();
    update(status({ boards: [board({ polledAt: ago(1_000) })] }));
    expect(chip()).toHaveAccessibleName('Jira: on time');
  });

  it('a 429 reads `Jira asked to wait until HH:MM`', async () => {
    renderChip(status());
    await user.click(chip());
    await user.click(syncNow());
    await act(async () => answer({ ok: false, status: 429, body: { error: 'slow down', retryAt: '2026-09-18T12:05:00Z' } }));
    expect(screen.getByText(/^Jira asked to wait until \d\d:\d\d$/)).toBeInTheDocument();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(syncNow()).toBeEnabled();
  });

  it('a fetch that rejects reads `API unreachable`, and puts Sync now back to enabled', async () => {
    let fail: (err: Error) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    renderChip(status());
    await user.click(chip());
    await user.click(syncNow());
    expect(syncNow()).toBeDisabled();
    await act(async () => fail(new TypeError('Failed to fetch')));
    expect(screen.getByText('API unreachable')).toBeInTheDocument();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(syncNow()).toBeEnabled();
  });

  it('a 409 disables Sync now and puts the server’s sentence in its title', async () => {
    renderChip(status());
    await user.click(chip());
    await user.click(syncNow());
    await act(async () => answer({ ok: false, status: 409, body: { error: 'Jira is not being polled' } }));
    expect(syncNow()).toBeDisabled();
    expect(syncNow()).toHaveAttribute('title', 'Jira is not being polled');
  });

  it('a 429 notice goes when the clock it names passes', async () => {
    renderChip(status());
    await user.click(chip());
    await user.click(syncNow());
    await act(async () => answer({ ok: false, status: 429, body: { error: 'slow down', retryAt: new Date(NOW + 60_000).toISOString() } }));
    expect(screen.getByText(/^Jira asked to wait until/)).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(61_000);
    });
    expect(screen.queryByText(/^Jira asked to wait until/)).toBeNull();
  });

  it('a 409 survives a status poll that changes nothing, and clears when `armed` flips', async () => {
    const { update } = renderChip(status());
    await user.click(chip());
    await user.click(syncNow());
    await act(async () => answer({ ok: false, status: 409, body: { error: 'Jira is not being polled' } }));
    update(status());
    expect(syncNow()).toBeDisabled();
    update(status({ armed: false }));
    expect(syncNow()).toBeEnabled();
  });

  it('Last sweep names the fastest board interval, not a fixed 15 s', async () => {
    renderChip(status({ boards: [board({ interval: '1m' }), board({ id: 'b_00000002', name: 'Growth', interval: '5m' })] }));
    await user.click(chip());
    expect(screen.getByText(/^5 s ago · every 1m$/)).toBeInTheDocument();
  });

  // Slower first, and an `off` board ahead of both: the line reads the shortest of the intervals, not the first row's.
  it('Last sweep names the fastest board interval when a slower board is listed first', async () => {
    renderChip(
      status({
        boards: [
          board({ interval: 'off' }),
          board({ id: 'b_00000002', name: 'Growth', interval: '5m' }),
          board({ id: 'b_00000003', name: 'Core', interval: '15s' })
        ]
      })
    );
    await user.click(chip());
    expect(screen.getByText(/^5 s ago · every 15s$/)).toBeInTheDocument();
  });

  describe('a board’s sync icon', () => {
    it('POSTs the board’s id to boards/sweep, reads syncing… and is disabled until the answer, then re-reads the status once', async () => {
      renderChip(status({ boards: [board({ id: 'b_00000001', name: 'Platform' }), board({ id: 'b_00000002', name: 'Growth' })] }));
      await user.click(chip());
      await user.click(screen.getByRole('button', { name: 'Sync Platform' }));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('/api/jira/boards/sweep');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({ id: 'b_00000001' });
      expect(rowOf('Platform').querySelector('.jira-chip-board-line')?.textContent).toMatch(/^syncing…/);
      expect(screen.getByRole('button', { name: 'Sync Platform' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Sync Growth' })).toBeEnabled();
      expect(reloadMock).not.toHaveBeenCalled();
      await act(async () => answer({ ok: true, status: 200, body: { ok: true } }));
      expect(reloadMock).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Sync Platform' })).toBeEnabled();
      expect(rowOf('Platform').querySelector('.jira-chip-board-line')?.textContent).not.toMatch(/syncing…/);
    });

    it('still reads syncing… when the popover is closed and opened again mid-sweep', async () => {
      renderChip(status());
      await user.click(chip());
      await user.click(screen.getByRole('button', { name: 'Sync Platform' }));
      await user.keyboard('{Escape}');
      await user.click(chip());
      expect(rowOf('Platform').querySelector('.jira-chip-board-line')?.textContent).toMatch(/^syncing…/);
      await act(async () => answer({ ok: true, status: 200, body: { ok: true } }));
    });

    it('a refusal is drawn red in that row with the server’s sentence, and the next sync clears it', async () => {
      renderChip(status());
      await user.click(chip());
      await user.click(screen.getByRole('button', { name: 'Sync Platform' }));
      await act(async () => answer({ ok: false, status: 404, body: { error: 'unknown board' } }));
      expect(within(rowOf('Platform')).getByText('unknown board')).toHaveClass('jira-setup-failure');
      // A refused sweep still re-reads the status: a board deleted elsewhere is exactly the case where the list is stale.
      expect(reloadMock).toHaveBeenCalledTimes(1);
      await user.click(screen.getByRole('button', { name: 'Sync Platform' }));
      expect(within(rowOf('Platform')).queryByText('unknown board')).toBeNull();
      await act(async () => answer({ ok: true, status: 200, body: { ok: true } }));
    });

    it('an `off` board reads sync off and keeps its sync icon enabled', async () => {
      renderChip(status({ boards: [board({ interval: 'off' })] }));
      await user.click(chip());
      expect(rowOf('Platform').querySelector('.jira-chip-board-line')?.textContent).toBe('last polled 5 s ago · sync off');
      expect(screen.getByRole('button', { name: 'Sync Platform' })).toBeEnabled();
    });
  });
});

describe('the “this page” mark', () => {
  // Platform and Growth, plus a Mentions summary, so every case can say which ONE row is marked — or that none is.
  const both = () =>
    status({
      boards: [board({ id: 'b_00000001', name: 'Platform' }), board({ id: 'b_00000002', name: 'Growth' })],
      mentions: { polledAt: ago(60_000), count: 3, detail: null, truncated: false, retryAt: null }
    });
  const marked = (): string[] =>
    [...document.querySelectorAll('.tracker-row[data-here]')].map((r) => r.querySelector('.tracker-row-name')?.textContent ?? '');
  const openOn = async (section: Section, page: Parameters<typeof setJiraPage>[0]) => {
    act(() => setJiraPage(page));
    renderChip(both(), section);
    await user.click(chip());
  };

  it('marks nothing outside the Jira section, whatever Jira page is stored', async () => {
    await openOn('github', 'mentions');
    expect(marked()).toEqual([]);
  });

  it('marks the Mentions row, and only it, on Jira › Mentions', async () => {
    await openOn('jira', 'mentions');
    expect(marked()).toEqual(['Mentions · 3']);
  });

  it('marks the picked board on Jira › Board and on Jira › Sessions, which share the pick', async () => {
    localStorage.setItem(JIRA_BOARD_KEY, JSON.stringify('b_00000002'));
    await openOn('jira', 'board');
    expect(marked()).toEqual(['Growth']);
    await user.keyboard('{Escape}');
    act(() => setJiraPage('sessions'));
    await user.click(chip());
    expect(marked()).toEqual(['Growth']);
  });

  it('with no stored pick, marks the board those pages draw — the first by name', async () => {
    await openOn('jira', 'board');
    expect(marked()).toEqual(['Growth']);
  });

  it('marks nothing on Jira › Setup', async () => {
    await openOn('jira', 'setup');
    expect(marked()).toEqual([]);
  });
});

describe('the Jira chip’s homes', () => {
  function installMatchMedia(matches: boolean) {
    const mql = { matches, media: NARROW_QUERY, addEventListener: jest.fn(), removeEventListener: jest.fn() };
    Object.defineProperty(window, 'matchMedia', { value: jest.fn(() => mql), configurable: true, writable: true });
  }

  function stubFetch(jira: JiraStatusPayload) {
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const body = String(input) === '/api/jira' ? jira : { ok: true };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
    }) as unknown as typeof fetch;
  }

  const count = (): number => document.querySelectorAll('[data-testid="jira-chip"]').length;

  beforeEach(() => localStorage.clear());

  it('draws one chip in the strip at desktop width, beside the tracker chip’s home', async () => {
    installMatchMedia(false);
    stubFetch(status());
    render(<App />);
    const el = await screen.findByTestId('jira-chip');
    expect(el.closest('.topstrip')).not.toBeNull();
    expect(count()).toBe(1);
    expect(document.querySelector('.rail-bar')).toBeNull();
  });

  it('draws one chip in the rail bar below 700 px, and none in the strip', async () => {
    installMatchMedia(true);
    stubFetch(status());
    render(<App />);
    const el = await screen.findByTestId('jira-chip');
    expect(el.closest('.rail-bar')).not.toBeNull();
    expect(el.closest('.topstrip')).toBeNull();
    expect(count()).toBe(1);
  });

  it('draws no chip anywhere while unconfigured', async () => {
    installMatchMedia(false);
    stubFetch(status({ configured: false, site: null, me: null, access: 'unconfigured', boards: [], home: null }));
    // A real stored section, held while the projects answer is unknown (this fetch gives no array) — no stored key would paint the loading shape instead.
    localStorage.setItem('backlog-manager.section', JSON.stringify('github'));
    render(<App />);
    await screen.findByText('board stub');
    await act(async () => {
      await Promise.resolve();
    });
    expect(count()).toBe(0);
  });
});

describe('the Mentions row', () => {
  const summary = (over: Partial<NonNullable<JiraStatusPayload['mentions']>> = {}): NonNullable<JiraStatusPayload['mentions']> => ({
    polledAt: ago(60_000),
    count: 3,
    detail: null,
    truncated: false,
    retryAt: null,
    ...over
  });
  const row = () => screen.getByTestId('jira-chip-mentions');
  const icon = () => screen.getByRole('button', { name: 'Check mentions now' });
  const open = async (m: JiraStatusPayload['mentions']) => {
    renderChip(status({ mentions: m }));
    await user.click(chip());
  };
  const mentionsPosts = () => fetchMock.mock.calls.filter(([url]) => url === '/api/jira/mentions/sweep');

  it('is absent while mentions is null', async () => {
    await open(null);
    expect(screen.queryByTestId('jira-chip-mentions')).toBeNull();
  });

  it('reads the count and the age under the boards', async () => {
    await open(summary());
    expect(row().querySelector('.tracker-row-name')?.textContent).toBe('Mentions · 3');
    expect(row().querySelector('.jira-chip-board-line')?.textContent).toBe('checked 1 min ago · every 3m');
  });

  it('appends the cap tail when the search was truncated, as the page band does', async () => {
    await open(summary({ truncated: true }));
    expect(row().querySelector('.jira-chip-board-line')?.textContent).toBe('checked 1 min ago · every 3m · newest 100 tickets checked');
  });

  it('shows a dash for a count that is not known yet', async () => {
    await open(summary({ count: null, polledAt: null }));
    expect(row().querySelector('.tracker-row-name')?.textContent).toBe('Mentions · —');
  });

  it('draws the cache detail in red', async () => {
    await open(summary({ detail: 'Jira answered 500' }));
    expect(within(row()).getByText('Jira answered 500')).toHaveClass('jira-setup-failure');
  });

  it('posts the mentions sweep, disables the icon while out, then re-reads the status', async () => {
    await open(summary());
    await user.click(icon());
    expect(mentionsPosts()).toHaveLength(1);
    expect(icon()).toBeDisabled();
    expect(within(row()).getByText(/checking…/)).toBeInTheDocument();
    await act(async () => answer({ ok: true, status: 200, body: { configured: true, polledAt: ago(0), detail: null, truncated: false, retryAt: null, window: 30, me: null, issues: [], dismissed: [] } }));
    expect(icon()).toBeEnabled();
    expect(reloadMock).toHaveBeenCalled();
  });

  // userEvent never fires a click on a disabled button, so a second `user.click` would pin the attribute and not the guard. Two native clicks inside ONE
  // act land before React has re-rendered the icon disabled — the window the `mentionsBusy` ref exists for.
  it('posts once for two clicks that land before the icon disables (the ref guard, not the attribute)', async () => {
    await open(summary());
    act(() => {
      icon().click();
      icon().click();
    });
    expect(mentionsPosts()).toHaveLength(1);
  });

  it('words a refused 429 press as Jira asked to wait, and holds the icon off until then with that tooltip', async () => {
    await open(summary());
    await user.click(icon());
    await act(async () => answer({ ok: false, status: 429, body: { error: 'rate limited', retryAt: new Date(NOW + 150_000).toISOString() } }));
    expect(within(row()).getByText('Jira asked to wait until 12:02')).toBeInTheDocument();
    expect(icon()).toBeDisabled();
    expect(icon()).toHaveAttribute('title', 'Jira asked to wait until 12:02');
  });

  it('words a refused 409 press in red as the server said it', async () => {
    await open(summary());
    await user.click(icon());
    await act(async () => answer({ ok: false, status: 409, body: { error: 'Jira is not being polled' } }));
    expect(within(row()).getByText('Jira is not being polled')).toHaveClass('jira-setup-failure');
    expect(icon()).toBeEnabled();
  });

  it('reads the wait the server stored, with no press, and holds the icon off with its end as the tooltip', async () => {
    await open(summary({ retryAt: new Date(NOW + 150_000).toISOString() }));
    expect(within(row()).getByText('Jira asked to wait until 12:02')).toHaveClass('jira-setup-failure');
    expect(icon()).toBeDisabled();
    expect(icon()).toHaveAttribute('title', 'Jira asked to wait until 12:02');
  });

  it('reads no wait once the stored one has passed', async () => {
    await open(summary({ retryAt: ago(1_000) }));
    expect(within(row()).queryByText(/Jira asked to wait/)).toBeNull();
    expect(icon()).toBeEnabled();
    expect(icon()).toHaveAttribute('title', 'Check mentions now');
  });

  it('puts the wait before the detail, and the detail before a refused press', async () => {
    const { update } = renderChip(status({ mentions: summary({ retryAt: new Date(NOW + 150_000).toISOString(), detail: 'Jira answered 500' }) }));
    await user.click(chip());
    expect(within(row()).getByText('Jira asked to wait until 12:02')).toBeInTheDocument();
    expect(within(row()).queryByText('Jira answered 500')).toBeNull();
    update(status({ mentions: summary({ detail: 'Jira answered 500' }) }));
    await user.click(icon());
    await act(async () => answer({ ok: false, status: 409, body: { error: 'Jira is not being polled' } }));
    expect(within(row()).getByText('Jira answered 500')).toHaveClass('jira-setup-failure');
    expect(within(row()).queryByText('Jira is not being polled')).toBeNull();
  });

  it('holds the icon off under a blocking access, with the access sentence as its tooltip — the page chip does the same', async () => {
    renderChip(status({ access: 'unauthorized', mentions: summary() }));
    await user.click(chip());
    expect(icon()).toBeDisabled();
    expect(icon()).toHaveAttribute('title', accessPhrase('unauthorized'));
  });

  it('drops a refused press once a newer check has stamped the summary, and keeps it while the stamp has not moved', async () => {
    const { update } = renderChip(status({ mentions: summary() }));
    await user.click(chip());
    await user.click(icon());
    await act(async () => answer({ ok: false, status: 409, body: { error: 'Jira is not being polled' } }));
    expect(within(row()).getByText('Jira is not being polled')).toBeInTheDocument();
    // The status re-read the press asked for, same stamp: the refusal still describes the cache as it stands.
    update(status({ mentions: summary() }));
    expect(within(row()).getByText('Jira is not being polled')).toBeInTheDocument();
    // A background check has landed since: a fresh age beside the old red would be a stale failure.
    update(status({ mentions: summary({ polledAt: ago(10_000) }) }));
    expect(row().querySelector('.jira-chip-board-line')?.textContent).toBe('checked 10 s ago · every 3m');
  });
});
