/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { DashboardsPage } from '../../client/src/components/settings/DashboardsPage';
import { resetClockText, usagePercent, usageTone } from '../../client/src/lib/dashboards';
import { MODELS } from '../../shared/agent';
import { BAD_DASHBOARD_URLS } from '../helpers/bad-dashboard-urls';
import type { AgentsStatus, DashboardsView, HomeAccounts, MachinesStatus, MachineStatus, MachineUsage } from '../../shared/types';

/**
 * The zone every reading below is taken in (#241) — the global `TZ` pin (`test/helpers/global-setup.ts`), so the expected values written before the zone
 * became an argument still hold, and so a component mounted without `TimeZoneProvider` (whose default is the browser's zone) reads the same one.
 */
const ZONE = 'America/New_York';

/**
 * Settings › Dashboards (spec 2026-10-23): the page body under the band — the Suggest card, the machine list, the selected machine's detail and the footer.
 * Rendered bare: which page and which rail entry is `settings-view.test.tsx`'s. A stub answers `GET /api/dashboards` with `view`, `GET
 * /api/dashboards/machines` with `machines` (health and usage per machine), `GET /api/agents/status` with `agents`, and every POST with whatever the case
 * hands it, defaulting to the unchanged view. Every case of the old card's suite (multi-dashboard task 11) survives, moved to where the page draws it.
 */

// A secret the stub puts on the wire beside the fields the real payload has, to prove the page draws named fields and never an entry wholesale. The real
// server never sends one (`dashboards-routes.test.ts`); this is the page's own half of that promise.
const SECRET = 'tok-do-not-render-9f3a';

const HOME: DashboardsView['home'] = {
  label: 'Home',
  machine: null,
  url: 'http://127.0.0.1:4310',
  account: null,
  accountId: null,
  models: ['opus', 'sonnet', 'haiku', 'fable'],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  tokenVar: 'BM_AGENTS_TOKEN',
  tokenSet: true
};

const PRO: DashboardsView['dashboards'][number] = {
  name: 'Pro',
  url: 'http://pro.local:4310',
  bmUrl: 'http://pro.local:4322',
  host: 'pro-mac',
  account: 'Pro plan',
  models: ['sonnet', 'haiku'],
  efforts: ['low', 'medium'],
  tokenVar: 'BM_AGENTS_TOKEN_PRO',
  tokenSet: false,
  enabled: true,
  local: false,
  accountId: null
};

const MAX: DashboardsView['dashboards'][number] = {
  name: 'Max',
  url: 'http://max.local:4310',
  bmUrl: 'http://max.local:4322',
  host: 'max-mac',
  models: ['opus', 'sonnet', 'haiku', 'fable'],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  tokenVar: 'BM_AGENTS_TOKEN_MAX',
  tokenSet: true,
  enabled: true,
  local: false,
  accountId: null
};

function viewOf(over: Partial<DashboardsView> = {}): DashboardsView {
  return {
    source: 'file',
    file: '/home/me/.backlog-manager/settings/dashboards.json',
    home: HOME,
    dashboards: [PRO, MAX],
    order: ['home', 'Pro', 'Max'],
    strategy: 'prefer',
    threshold: 80,
    ...over
  };
}

function usageOf(five: number, week: number, resets: { five?: string | null; week?: string | null } = {}): MachineUsage {
  return {
    fiveHour: { pct: five, resetsAt: resets.five ?? null },
    week: { pct: week, resetsAt: resets.week ?? null },
    projection: 'safe',
    exhaustAt: null,
    fetchedAt: '2026-10-24T10:00:00.000Z'
  };
}

function machineOf(machine: string, over: Partial<MachineStatus> = {}): MachineStatus {
  return {
    machine,
    enabled: true,
    reachable: true,
    remoteAnswer: true,
    spawnAvailable: true,
    spawnMaxPermission: 'auto',
    usage: null,
    usageAgeMs: null,
    ...over
  };
}

/**
 * Home and Pro healthy with distinct usage on each window, Max unreachable — the brief's default. Pro's ceiling differs from Home's so a line cannot pass
 * by reading the wrong one.
 */
const MACHINES: MachinesStatus = {
  machines: [
    machineOf('home', { usage: usageOf(12, 30), usageAgeMs: 4_000 }),
    machineOf('Pro', { spawnMaxPermission: 'acceptEdits', usage: usageOf(64, 81), usageAgeMs: 9_000 }),
    machineOf('Max', { reachable: false, error: 'connect ECONNREFUSED max.local', usage: null, usageAgeMs: null })
  ]
};

function respond(status: number, body: unknown): Promise<Response> {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as unknown as Response);
}

type Answer = { status: number; body: unknown };

const HEALTHY: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: ['/a', '/b', '/c']
};

/**
 * `get` answers the read (`'reject'` for a failed one, a function for an answer that changes between reads); `post` answers a write by route name and parsed
 * body, defaulting to the same view, and a `post` of `'reject'` is a connection that drops; `machines`
 * answers the health/usage read (`'pending'` for one that never answers, a function for an answer that changes between reads), and a `post` of `'pending'`
 * leaves the write in flight; `agents` answers Home's dispatch report; `accounts` answers the Home sheet's
 * account list, by default the answer of a dashboard that has none, which keeps the sheet's text field.
 */
function stubFetch(
  opts: {
    get?: DashboardsView | 'reject' | (() => DashboardsView | 'reject' | 'pending' | Promise<DashboardsView>);
    post?: (route: string, body: Record<string, unknown>) => Answer | Promise<Answer> | 'pending' | 'reject' | undefined;
    agents?: AgentsStatus;
    machines?: MachinesStatus | 'pending' | (() => MachinesStatus | 'pending');
    accounts?: HomeAccounts | 'pending' | 'reject';
  } = {}
): jest.Mock {
  const first = opts.get ?? viewOf();
  const fn = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // The Home detail's dispatch line (`useAgents`), answered healthy unless a case says otherwise.
    if (url.endsWith('/api/agents/status')) return respond(200, opts.agents ?? HEALTHY);
    if (url.endsWith('/api/dashboards/machines')) {
      const machines = typeof opts.machines === 'function' ? opts.machines() : (opts.machines ?? MACHINES);
      return machines === 'pending' ? new Promise<Response>(() => {}) : respond(200, machines);
    }
    if (url.endsWith('/api/dashboards/accounts')) {
      const accounts = opts.accounts ?? { accounts: null, defaultId: null };
      if (accounts === 'reject') return Promise.reject(new Error('accounts unreachable'));
      return accounts === 'pending' ? new Promise<Response>(() => {}) : respond(200, accounts);
    }
    const route = url.replace(/^.*\/api\/dashboards\/?/, '');
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      const answer = opts.post?.(route, body) ?? { status: 200, body: typeof first === 'object' ? first : viewOf() };
      if (answer === 'reject') return Promise.reject(new TypeError('Failed to fetch'));
      if (answer === 'pending') return new Promise<Response>(() => {});
      return Promise.resolve(answer).then(({ status, body: said }) => respond(status, said));
    }
    const got = typeof first === 'function' ? first() : first;
    if (got === 'reject') return Promise.reject(new Error('dashboards unreachable'));
    if (got === 'pending') return new Promise<Response>(() => {});
    return Promise.resolve(got).then((v) =>
      respond(200, { ...v, dashboards: v.dashboards.map((d) => ({ ...d, token: SECRET })), home: { ...v.home, token: SECRET } })
    );
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

const posts = (fn: jest.Mock) =>
  fn.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
    .map(([url, init]) => ({
      route: String(url).replace(/^.*\/api\/dashboards\//, ''),
      body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>
    }));

/** How many times `GET /api/dashboards` itself went out. */
const viewReads = (fn: jest.Mock) =>
  fn.mock.calls.filter(([url, init]) => String(url).endsWith('/api/dashboards') && (init as RequestInit | undefined)?.method !== 'POST').length;

const machineReads = (fn: jest.Mock) => fn.mock.calls.filter(([url]) => String(url).endsWith('/api/dashboards/machines')).length;

const listRows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.dash-page-row')];

/** The machine names down the list, top to bottom. */
const names = () => listRows().map((r) => r.querySelector('.dash-page-name')?.textContent);

/** The list row whose name is `name`, so a case reads its pills and meters without matching another machine's. */
function rowOf(name: string): HTMLElement {
  const row = listRows().find((r) => r.querySelector('.dash-page-name')?.textContent === name);
  if (!row) throw new Error(`no machine row named ${name}`);
  return row;
}

function detail(): HTMLElement {
  const el = document.querySelector<HTMLElement>('.dash-page-detail');
  if (!el) throw new Error('no detail drawn');
  return el;
}

const detailName = () => detail().querySelector('.dash-page-name')?.textContent;

/** The value cell of the detail's fact (or list) whose label is `label`. */
function factOf(label: string): HTMLElement {
  const dt = [...detail().querySelectorAll('dt')].find((el) => el.textContent === label);
  if (!dt) throw new Error(`no fact labelled ${label}`);
  return dt.nextElementSibling as HTMLElement;
}

const toneOf = (el: HTMLElement): string | null => {
  const dot = el.querySelector('.ui-dot');
  if (!dot) throw new Error('no dot');
  return [...dot.classList].find((c) => /^ui-dot-(live|paused|crashed)$/.test(c)) ?? null;
};

/** A meter's label and value, as `5 h 64%`. */
const metersOf = (el: HTMLElement): string[] =>
  [...el.querySelectorAll('.ui-meter')].map((m) => `${m.querySelector('.ui-meter-label')?.textContent} ${m.querySelector('.ui-meter-value')?.textContent}`);

async function select(name: string) {
  await userEvent.click(rowOf(name));
}

async function renderPage() {
  render(<DashboardsPage />);
  await screen.findByText('Prefer order');
}

/** The page once the machines read has landed too — Pro's 5 h figure is drawn on its row only then. */
async function renderSettled() {
  await renderPage();
  await waitFor(() => expect(metersOf(rowOf('Pro'))).toEqual(['5 h 64%', 'week 81%']));
}

describe('DashboardsPage', () => {
  describe('the two-pane restyle (plan 4 Task 10)', () => {
    it('draws a list row as order, status dot, name, the this-machine tag on Home only, account, and two toned meters', async () => {
      stubFetch();
      await renderSettled();
      const home = rowOf('Home');
      expect(home.querySelector('.ui-dot')).not.toBeNull();
      expect(within(home).getByText('this machine')).toHaveClass('ui-pill');
      expect(within(rowOf('Pro')).queryByText('this machine')).toBeNull();
      expect(within(rowOf('Max')).queryByText('this machine')).toBeNull();
      const meters = [...rowOf('Pro').querySelectorAll<HTMLElement>('.ui-meter')];
      expect(meters.map((m) => m.dataset.tone)).toEqual(['green', 'amber']);
      expect(within(rowOf('Pro')).getByText('Pro plan')).toHaveClass('ui-pill');
    });

    it('draws a 76 % week meter amber and a 91 % one red', async () => {
      stubFetch({ machines: { machines: [machineOf('home', { usage: usageOf(12, 76) }), machineOf('Pro', { usage: usageOf(91, 30) }), machineOf('Max')] } });
      await renderPage();
      await waitFor(() => expect(metersOf(rowOf('Home'))).toEqual(['5 h 12%', 'week 76%']));
      expect([...rowOf('Home').querySelectorAll<HTMLElement>('.ui-meter')].map((m) => m.dataset.tone)).toEqual(['green', 'amber']);
      expect([...rowOf('Pro').querySelectorAll<HTMLElement>('.ui-meter')].map((m) => m.dataset.tone)).toEqual(['red', 'green']);
      expect(document.body.textContent).not.toMatch(/sessions in use/i);
    });

    it('draws two usage tiles in the detail, each a meter over its reset text', async () => {
      const now = new Date(2026, 9, 24, 12, 0, 0).getTime();
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const five = new Date(now + 2 * 3_600_000).toISOString();
      const week = new Date(now + 3 * 86_400_000).toISOString();
      stubFetch({ machines: { machines: [machineOf('home'), machineOf('Pro', { usage: usageOf(64, 81, { five, week }) }), machineOf('Max')] } });
      await renderPage();
      await select('Pro');
      await within(detail()).findByText(resetClockText(five, now, ZONE) as string);
      const tiles = [...detail().querySelectorAll<HTMLElement>('.dash-page-tile')];
      expect(tiles).toHaveLength(2);
      expect(tiles.map((t) => t.querySelector('.ui-meter')?.getAttribute('data-tone'))).toEqual(['green', 'amber']);
      expect(tiles[0]).toHaveTextContent(resetClockText(five, now, ZONE) as string);
      expect(tiles[1]).toHaveTextContent(resetClockText(week, now, ZONE) as string);
    });

    it('draws no tile while the machine has no figure', async () => {
      stubFetch();
      await renderPage();
      await select('Max');
      expect(detail().querySelectorAll('.dash-page-tile')).toHaveLength(0);
    });

    it('draws a Models and an Efforts pill row, the disallowed ones off and titled', async () => {
      stubFetch();
      await renderPage();
      await select('Pro');
      for (const label of ['Models', 'Efforts']) expect(factOf(label).querySelectorAll('.ui-pill').length).toBeGreaterThan(0);
      const off = factOf('Models').querySelector('.ui-pill-off') as HTMLElement;
      expect(off).toHaveAttribute('title', 'not run on Pro');
    });

    it('draws a remote’s four facts — dashboard URL, board URL, machine name, account — and Home’s two it has', async () => {
      stubFetch();
      await renderPage();
      await select('Pro');
      const labels = () => [...detail().querySelectorAll('dt')].map((d) => d.textContent);
      expect(labels()).toEqual(expect.arrayContaining(['Dashboard', 'Board', 'Machine name', 'Account']));
      expect(factOf('Account')).toHaveTextContent('Pro plan');
      await select('Max');
      expect(factOf('Account')).toHaveTextContent('—');
      await select('Home');
      expect(labels()).toEqual(expect.arrayContaining(['Dashboard', 'Account']));
      expect(labels()).not.toContain('Board');
    });

    it('states the Suggest card’s scope as a pill, like the machine cards on General', async () => {
      stubFetch();
      await renderPage();
      const card = screen.getByText('Suggest').closest('section') as HTMLElement;
      expect(within(card).getByText('this machine')).toHaveClass('ui-pill');
    });

    it('stacks the two panes below 1100 px in the page’s own selector', () => {
      const css = require('fs').readFileSync(require('path').join(__dirname, '../../client/src/styles.css'), 'utf8') as string;
      const block = /@media \(max-width: 1100px\) \{([^}]*\{[^}]*\}[^}]*)\}/g;
      const hits = [...css.matchAll(block)].map((m) => m[1]).filter((b) => b.includes('.dash-page-cols'));
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]).toMatch(/grid-template-columns: minmax\(0, 1fr\)/);
    });
  });

  afterEach(() => {
    cleanup();
    jest.restoreAllMocks();
  });

  describe('this machine’s dispatch report in Home’s detail (was the Claude Agents card)', () => {
    it('draws the dispatch line in Home’s detail and no setup steps while healthy', async () => {
      stubFetch();
      await renderPage();
      expect(detailName()).toBe('Home');
      expect(await within(detail()).findByText(/dispatch.*connected · spawn on · ceiling: auto · 3 projects/)).toBeInTheDocument();
      expect(screen.queryByText('Setting it up')).toBeNull();
    });
    it('opens the setup steps in Home’s detail when dispatch is off', async () => {
      stubFetch({ agents: { ...HEALTHY, enabled: false, reachable: false } });
      await renderPage();
      expect(await within(detail()).findByText(/off — dispatch is not enabled on the API/)).toBeInTheDocument();
      expect(within(detail()).getByText('Setting it up')).toBeInTheDocument();
      expect(screen.getByText(/BM_AGENTS=on/)).toBeInTheDocument();
    });
    // The three dot tones the old card's dispatch row drew (`dispatchDotTone`), now on Home's detail head — the same dot the list row reads.
    it('draws an unreachable dashboard as a crashed dot', async () => {
      stubFetch({
        agents: { ...HEALTHY, reachable: false, remoteAnswer: false, spawnAvailable: false, spawnMaxPermission: null, projectPaths: [], error: 'ECONNREFUSED' }
      });
      await renderPage();
      expect(await within(detail()).findByText(/unreachable/)).toBeInTheDocument();
      expect(toneOf(detail())).toBe('ui-dot-crashed');
    });
    it('draws a reachable dashboard with no CLAUDE_BIN as a paused dot and shows the setup steps', async () => {
      // The case the old three-colour dot drew green: every launch to this dashboard is a 404, and nothing on the row said so.
      stubFetch({ agents: { ...HEALTHY, spawnAvailable: false, projectPaths: ['/a'] } });
      await renderPage();
      expect(await within(detail()).findByText(/no CLAUDE_BIN/)).toBeInTheDocument();
      expect(toneOf(detail())).toBe('ui-dot-paused');
      expect(screen.getByText(/BM_AGENTS=on/)).toBeInTheDocument();
    });
    it('draws a healthy dashboard as a live dot, with the project count and the ceiling', async () => {
      stubFetch({ agents: { ...HEALTHY, projectPaths: ['/a', '/b'] } });
      await renderPage();
      expect(await within(detail()).findByText(/connected/)).toBeInTheDocument();
      expect(within(detail()).getByText(/ceiling: auto/)).toBeInTheDocument();
      expect(within(detail()).getByText(/2 projects/)).toBeInTheDocument();
      expect(toneOf(detail())).toBe('ui-dot-live');
      expect(screen.queryByText(/BM_AGENTS=on/)).not.toBeInTheDocument();
    });
    it('still reports dispatch while GET /api/dashboards fails', async () => {
      stubFetch({ get: 'reject' });
      render(<DashboardsPage />);
      expect(await screen.findByText(/connected · spawn on/)).toBeInTheDocument();
      expect(await screen.findByText('Unavailable')).toBeInTheDocument();
      // The card states where it saves with the same neutral pill every other machine card wears, not a sub-line.
      expect(screen.getByText('this machine')).toHaveClass('ui-pill');
    });
  });

  describe('the machines', () => {
    it('titles the Suggest card with its hint and lists every machine in the view’s order', async () => {
      stubFetch();
      await renderPage();
      expect(document.querySelector('.ui-sheet-title')).toHaveTextContent('Suggest');
      expect(document.querySelector('.ui-sheet-sub')).toHaveTextContent('Which machine a launch sheet starts on. You can still pick another there.');
      expect(names()).toEqual(['Home', 'Pro', 'Max']);
    });

    it('draws home read-only from env: BM_AGENTS_URL’s value, the token as set, and the models', async () => {
      stubFetch();
      await renderPage();
      expect(within(factOf('Dashboard')).getByText('BM_AGENTS_URL')).toBeInTheDocument();
      expect(factOf('Dashboard')).toHaveTextContent('http://127.0.0.1:4310');
      expect(factOf('Token')).toHaveTextContent(/^BM_AGENTS_TOKEN ✓ set$/);
      const on = (label: string) => [...factOf(label).querySelectorAll('.ui-pill:not(.ui-pill-off)')].map((p) => p.textContent);
      expect(on('Models')).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
      expect(on('Efforts')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      // Read-only: no field in the detail holds the URL, home has no Board or Machine name fact, and there is no Remove for home.
      expect(within(detail()).queryByRole('textbox')).toBeNull();
      expect([...detail().querySelectorAll('dt')].map((d) => d.textContent)).not.toContain('Board');
      expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    });

    it('draws a remote’s URLs, machine name, account and lists, and says an unset token is not set and when it is needed', async () => {
      stubFetch();
      await renderPage();
      await select('Pro');
      expect(factOf('Dashboard')).toHaveTextContent(/^http:\/\/pro\.local:4310$/);
      expect(factOf('Board')).toHaveTextContent(/^http:\/\/pro\.local:4322$/);
      expect(factOf('Machine name')).toHaveTextContent(/^pro-mac$/);
      expect(within(rowOf('Pro')).getByText('Pro plan')).toHaveClass('ui-pill');
      // The account is a fact of the detail (Task 10), drawn once there as a pill, not repeated in the head beside the name.
      expect(within(factOf('Account')).getByText('Pro plan')).toHaveClass('ui-pill');
      expect(detail().querySelectorAll('.dash-page-ident .ui-pill')).toHaveLength(0);
      expect([...factOf('Models').querySelectorAll('.ui-pill:not(.ui-pill-off)')].map((p) => p.textContent)).toEqual(['sonnet', 'haiku']);
      expect(factOf('Token')).toHaveTextContent(
        /^BM_AGENTS_TOKEN_PRO not set — needed only if that dashboard does not trust this machine; then add it to \.env and restart$/
      );
      await select('Max');
      expect(factOf('Token')).toHaveTextContent(/^BM_AGENTS_TOKEN_MAX ✓ set$/);
      // A machine with no account says so, muted, rather than drawing an empty pill.
      expect(within(rowOf('Max')).getByText('no account set')).not.toHaveClass('ui-pill');
    });

    it('never renders a token value, whatever else the payload carries', async () => {
      stubFetch();
      await renderSettled();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Edit Pro' }));
      expect(document.body.innerHTML).not.toContain(SECRET);
      // Nor the value of any input — a form field holding a token would not show in `innerHTML`.
      for (const input of document.querySelectorAll('input')) expect((input as HTMLInputElement).value).not.toContain(SECRET);
    });

    it('shows no machines and an unavailable line when the first read fails', async () => {
      stubFetch({ get: 'reject' });
      render(<DashboardsPage />);
      expect(await screen.findByText('Unavailable')).toBeInTheDocument();
      expect(screen.getByText(/dashboards unreachable/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Add dashboard' })).toBeNull();
      expect(listRows()).toHaveLength(0);
    });

    it('says the page, not the card, will fill in once the read answers again', async () => {
      stubFetch({ get: 'reject' });
      render(<DashboardsPage />);
      expect(
        await screen.findByText(
          'Could not read the dashboards — dashboards unreachable. This page will fill in once the API answers GET /api/dashboards again.'
        )
      ).toBeInTheDocument();
    });
  });

  describe('the list and the selection', () => {
    it('draws one row per machine in machineIds order, numbered from 1', async () => {
      const TEAM = { ...MAX, name: 'Team', host: 'team-mac', tokenVar: 'BM_AGENTS_TOKEN_TEAM' };
      // Max placed before home, and Team absent from the order — drawn last rather than hidden.
      stubFetch({ get: viewOf({ dashboards: [PRO, MAX, TEAM], order: ['Max', 'home', 'Pro'] }) });
      await renderPage();
      expect(names()).toEqual(['Max', 'Home', 'Pro', 'Team']);
      expect(listRows().map((r) => r.querySelector('.dash-page-order')?.textContent)).toEqual(['1', '2', '3', '4']);
      expect(within(rowOf('Home')).getByText('this machine')).toHaveClass('ui-pill');
      expect(within(rowOf('Max')).queryByText('this machine')).toBeNull();
    });

    it('selects the first machine on load, and a click selects another and draws its facts', async () => {
      stubFetch();
      await renderPage();
      expect(rowOf('Home')).toHaveAttribute('aria-pressed', 'true');
      expect(rowOf('Pro')).toHaveAttribute('aria-pressed', 'false');
      expect(detailName()).toBe('Home');
      await select('Pro');
      expect(rowOf('Pro')).toHaveAttribute('aria-pressed', 'true');
      expect(rowOf('Home')).toHaveAttribute('aria-pressed', 'false');
      expect(detailName()).toBe('Pro');
      expect(factOf('Board')).toHaveTextContent('http://pro.local:4322');
      expect(factOf('Machine name')).toHaveTextContent('pro-mac');
      await select('Max');
      expect(factOf('Board')).toHaveTextContent('http://max.local:4322');
      expect(factOf('Machine name')).toHaveTextContent('max-mac');
    });

    it('draws each machine’s own usage on its row, and none on a machine without a figure', async () => {
      stubFetch();
      await renderSettled();
      expect(metersOf(rowOf('Home'))).toEqual(['5 h 12%', 'week 30%']);
      expect(metersOf(rowOf('Pro'))).toEqual(['5 h 64%', 'week 81%']);
      expect(metersOf(rowOf('Max'))).toEqual([]);
      // Home's detail draws its own two windows full width, lower-case.
      expect(metersOf(detail())).toEqual(['5 h 12%', 'week 30%']);
      await select('Pro');
      expect(metersOf(detail())).toEqual(['5 h 64%', 'week 81%']);
    });

    it('draws an unreachable machine red, with the error in the server’s words and no usage', async () => {
      stubFetch();
      await renderSettled();
      expect(toneOf(rowOf('Max'))).toBe('ui-dot-crashed');
      await select('Max');
      expect(toneOf(detail())).toBe('ui-dot-crashed');
      expect(within(detail()).getByText(/unreachable — connect ECONNREFUSED max\.local/)).toBeInTheDocument();
      expect(within(detail()).getByText('unreachable', { selector: '.dash-page-usage *' })).toBeInTheDocument();
      expect(metersOf(detail())).toEqual([]);
    });

    it('draws a remote that cannot take a launch amber and names why, and a healthy one green', async () => {
      stubFetch({
        machines: {
          machines: [
            machineOf('home', { usage: usageOf(12, 30) }),
            machineOf('Pro', { remoteAnswer: false, spawnMaxPermission: 'acceptEdits' }),
            machineOf('Max', { spawnAvailable: false, spawnMaxPermission: null })
          ]
        }
      });
      await renderPage();
      await waitFor(() => expect(toneOf(rowOf('Pro'))).toBe('ui-dot-paused'));
      expect(toneOf(rowOf('Home'))).toBe('ui-dot-live');
      expect(toneOf(rowOf('Max'))).toBe('ui-dot-paused');
      await select('Pro');
      expect(within(detail()).getByText(/connected — remote answers off · ceiling: acceptEdits/)).toBeInTheDocument();
      await select('Max');
      expect(within(detail()).getByText(/connected — no CLAUDE_BIN · ceiling: unknown/)).toBeInTheDocument();
      // A remote's line never counts projects — the machines read does not carry them.
      expect(detail().textContent).not.toMatch(/projects/);
    });

    it('draws a healthy remote’s line as spawn on with its own ceiling', async () => {
      stubFetch();
      await renderSettled();
      expect(toneOf(rowOf('Pro'))).toBe('ui-dot-live');
      await select('Pro');
      expect(within(detail()).getByText(/connected · spawn on · ceiling: acceptEdits/)).toBeInTheDocument();
    });

    it('reads Home’s dot from useAgents, not from the machines answer', async () => {
      stubFetch({ machines: { machines: [machineOf('home', { reachable: false, error: 'nope' }), machineOf('Pro'), machineOf('Max')] } });
      await renderPage();
      await waitFor(() => expect(toneOf(rowOf('Pro'))).toBe('ui-dot-live'));
      expect(toneOf(rowOf('Home'))).toBe('ui-dot-live');
    });

    it('draws every model and effort as a pill, the ones a machine may not run off', async () => {
      stubFetch({ get: viewOf({ dashboards: [{ ...PRO, models: ['opus'] }, MAX] }) });
      await renderPage();
      await select('Pro');
      const pills = [...factOf('Models').querySelectorAll('.ui-pill')];
      expect(pills.map((p) => p.textContent)).toEqual([...MODELS]);
      for (const p of pills) {
        if (p.textContent === 'opus') {
          expect(p).not.toHaveClass('ui-pill-off');
          expect(p).not.toHaveAttribute('title');
        } else {
          expect(p).toHaveClass('ui-pill-off');
          expect(p).toHaveAttribute('title', 'not run on Pro');
        }
      }
      expect([...factOf('Efforts').querySelectorAll('.ui-pill-off')].map((p) => p.textContent)).toEqual(['high', 'xhigh', 'max']);
    });

    it('draws an empty list as every member allowed', async () => {
      stubFetch({ get: viewOf({ dashboards: [{ ...PRO, models: [], efforts: [] }, MAX] }) });
      await renderPage();
      await select('Pro');
      expect(detail().querySelectorAll('.ui-pill-off')).toHaveLength(0);
    });

    it('puts each window’s reset under it as a local clock time', async () => {
      // Local noon, so two hours on is the same local day under every TZ the suite might run in.
      const now = new Date(2026, 9, 24, 12, 0, 0).getTime();
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const five = new Date(now + 2 * 3_600_000).toISOString();
      const week = new Date(now + 3 * 86_400_000 + 5 * 60_000).toISOString();
      stubFetch({
        machines: { machines: [machineOf('home'), machineOf('Pro', { usage: usageOf(64, 81, { five, week }), usageAgeMs: 9_000 }), machineOf('Max')] }
      });
      await renderPage();
      await select('Pro');
      const fiveText = resetClockText(five, now, ZONE) as string;
      const weekText = resetClockText(week, now, ZONE) as string;
      expect(fiveText).toMatch(/^resets \d\d:\d\d$/);
      expect(weekText).toMatch(/^resets [A-Z][a-z]{2} \d\d:\d\d$/);
      expect(await within(detail()).findByText(fiveText)).toBeInTheDocument();
      expect(within(detail()).getByText(weekText)).toBeInTheDocument();
      // Home's windows carry no reset time, so no reset line is drawn for them.
      await select('Home');
      expect(within(detail()).queryByText(/^resets/)).toBeNull();
    });

    it('says a stale figure’s age rather than drawing it', async () => {
      stubFetch({ machines: { machines: [machineOf('home'), machineOf('Pro', { usage: null, usageAgeMs: 14 * 60_000 }), machineOf('Max')] } });
      await renderPage();
      await select('Pro');
      expect(await within(detail()).findByText('no fresh figure · usage 14 min ago')).toBeInTheDocument();
    });

    it('draws the list, the facts and every control while the machines read never answers', async () => {
      stubFetch({ machines: 'pending' });
      await renderPage();
      expect(names()).toEqual(['Home', 'Pro', 'Max']);
      // Home's dot is left out on purpose: it reads `useAgents`, which answered here, not the machines read that never does.
      expect(toneOf(rowOf('Pro'))).toBeNull();
      expect(toneOf(rowOf('Max'))).toBeNull();
      expect(metersOf(rowOf('Pro'))).toEqual([]);
      expect(within(detail()).getByText('checking…', { selector: '.dash-page-usage *' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Add dashboard' })).toBeEnabled();
      await select('Pro');
      expect(factOf('Board')).toHaveTextContent('http://pro.local:4322');
      expect(toneOf(detail())).toBeNull();
      expect(within(detail()).getByText('checking…', { selector: '.dash-page-status *' })).toBeInTheDocument();
      expect(within(detail()).getByText('checking…', { selector: '.dash-page-usage *' })).toBeInTheDocument();
      for (const name of ['Move Pro up', 'Move Pro down', 'Edit Pro', 'Remove Pro']) expect(screen.getByRole('button', { name })).toBeEnabled();
      for (const r of screen.getAllByRole('radio')) expect(r).toBeEnabled();
    });

    it('ignores a machine the view lacks, and reads a view machine the answer lacks as checking', async () => {
      stubFetch({ machines: { machines: [machineOf('home'), machineOf('Pro', { usage: usageOf(64, 81) }), machineOf('Ghost', { usage: usageOf(5, 6) })] } });
      await renderPage();
      await waitFor(() => expect(metersOf(rowOf('Pro'))).toEqual(['5 h 64%', 'week 81%']));
      expect(names()).toEqual(['Home', 'Pro', 'Max']);
      expect(screen.queryByText('Ghost')).toBeNull();
      expect(toneOf(rowOf('Max'))).toBeNull();
      await select('Max');
      expect(within(detail()).getByText('checking…', { selector: '.dash-page-status *' })).toBeInTheDocument();
      expect(within(detail()).getByText('checking…', { selector: '.dash-page-usage *' })).toBeInTheDocument();
    });

    it('keeps the selection on a machine moved up, by id', async () => {
      stubFetch({ post: () => ({ status: 200, body: viewOf({ order: ['Pro', 'home', 'Max'] }) }) });
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Move Pro up' }));
      await waitFor(() => expect(names()).toEqual(['Pro', 'Home', 'Max']));
      expect(rowOf('Pro')).toHaveAttribute('aria-pressed', 'true');
      expect(detailName()).toBe('Pro');
      expect(detail().querySelector('.dash-page-order')).toHaveTextContent('1');
    });

    it('keeps the default selection on the first machine moved down with no click at all', async () => {
      stubFetch({ post: () => ({ status: 200, body: viewOf({ order: ['Pro', 'home', 'Max'] }) }) });
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: 'Move Home down' }));
      await waitFor(() => expect(names()).toEqual(['Pro', 'Home', 'Max']));
      expect(rowOf('Home')).toHaveAttribute('aria-pressed', 'true');
      expect(rowOf('Home').querySelector('.dash-page-order')).toHaveTextContent('2');
      expect(detailName()).toBe('Home');
    });

    it('falls back to the first machine once the selected one is removed', async () => {
      stubFetch({ post: () => ({ status: 200, body: viewOf({ dashboards: [MAX], order: ['home', 'Max'] }) }) });
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Remove Pro' }));
      await userEvent.click(screen.getByTestId('dashboard-delete-Pro-accept'));
      await waitFor(() => expect(names()).toEqual(['Home', 'Max']));
      expect(rowOf('Home')).toHaveAttribute('aria-pressed', 'true');
      expect(detailName()).toBe('Home');
    });

    it('follows a rename made through Edit', async () => {
      const PRO2 = { ...PRO, name: 'Pro2', tokenVar: 'BM_AGENTS_TOKEN_PRO2' };
      stubFetch({ post: () => ({ status: 200, body: viewOf({ dashboards: [PRO2, MAX], order: ['home', 'Pro2', 'Max'] }) }) });
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Edit Pro' }));
      const name = screen.getByRole('textbox', { name: 'Name' });
      await userEvent.clear(name);
      await userEvent.type(name, 'Pro2');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(names()).toEqual(['Home', 'Pro2', 'Max']));
      expect(rowOf('Pro2')).toHaveAttribute('aria-pressed', 'true');
      expect(detailName()).toBe('Pro2');
    });

    it('selects a machine once Add stores it', async () => {
      const LINUX = { ...MAX, name: 'Linux', url: 'http://linux:4310', host: 'linux-box', tokenVar: 'BM_AGENTS_TOKEN_LINUX' };
      stubFetch({ post: () => ({ status: 200, body: viewOf({ dashboards: [PRO, MAX, LINUX], order: ['home', 'Pro', 'Max', 'Linux'] }) }) });
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: 'Add dashboard' }));
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Linux');
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://linux:4310');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(names()).toEqual(['Home', 'Pro', 'Max', 'Linux']));
      expect(rowOf('Linux')).toHaveAttribute('aria-pressed', 'true');
      expect(factOf('Machine name')).toHaveTextContent('linux-box');
    });

    it('asks for the machines again after every successful write, and not after a refused one', async () => {
      let refuse = false;
      const fn = stubFetch({ post: () => (refuse ? { status: 400, body: { error: 'threshold must be an integer 1–100' } } : undefined) });
      await renderSettled();
      const before = machineReads(fn);
      await userEvent.click(screen.getByRole('radio', { name: 'Most headroom' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      await waitFor(() => expect(machineReads(fn)).toBe(before + 1));

      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Move Pro down' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(2));
      await waitFor(() => expect(machineReads(fn)).toBe(before + 2));

      refuse = true;
      const field = screen.getByRole('spinbutton', { name: 'Threshold' });
      await userEvent.clear(field);
      await userEvent.type(field, '101');
      await userEvent.tab();
      expect(await screen.findByRole('alert')).toHaveTextContent('threshold must be an integer 1–100');
      expect(machineReads(fn)).toBe(before + 2);
    });

    it('draws every machine quiet and without usage while BM_AGENTS is off', async () => {
      const off = { enabled: false, reachable: false, remoteAnswer: false, spawnAvailable: false, spawnMaxPermission: null };
      stubFetch({
        agents: { ...HEALTHY, enabled: false, reachable: false },
        machines: { machines: [machineOf('home', off), machineOf('Pro', off), machineOf('Max', off)] }
      });
      await renderPage();
      await waitFor(() => expect(within(detail()).getByText('no usage figure')).toBeInTheDocument());
      for (const n of ['Home', 'Pro', 'Max']) expect(toneOf(rowOf(n))).toBeNull();
      await select('Pro');
      expect(within(detail()).getByText('no usage figure')).toBeInTheDocument();
      expect(within(detail()).getByText(/off — dispatch is not enabled on the API/)).toBeInTheDocument();
    });
  });

  describe('home’s own presentation', () => {
    it('edits label, account, models and efforts and posts a patch to /home, ticking every box as null', async () => {
      const fn = stubFetch({
        post: () => ({ status: 200, body: viewOf({ home: { ...HOME, label: 'Studio', account: 'Max 20x', models: ['opus', 'sonnet'] } }) })
      });
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: 'Edit Home' }));

      const label = screen.getByRole('textbox', { name: 'Label' });
      expect(label).toHaveValue('Home');
      await userEvent.clear(label);
      await userEvent.type(label, 'Studio');
      await userEvent.type(await screen.findByRole('textbox', { name: 'Account' }), 'Max 20x');
      for (const m of ['haiku', 'fable']) await userEvent.click(within(screen.getByRole('group', { name: 'Models' })).getByRole('checkbox', { name: m }));
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({
        route: 'home',
        body: { label: 'Studio', account: 'Max 20x', models: ['opus', 'sonnet'], efforts: null }
      });
      // The page draws the server's answer and closes the form.
      await waitFor(() => expect(names()).toEqual(['Studio', 'Pro', 'Max']));
      expect(screen.queryByRole('textbox', { name: 'Label' })).toBeNull();
      expect(detailName()).toBe('Studio');
      expect([...factOf('Models').querySelectorAll('.ui-pill:not(.ui-pill-off)')].map((p) => p.textContent)).toEqual(['opus', 'sonnet']);
      expect(within(rowOf('Studio')).getByText('Max 20x')).toHaveClass('ui-pill');
    });

    it('sends null for an emptied label and account so the server goes back to its defaults', async () => {
      const fn = stubFetch({ get: viewOf({ home: { ...HOME, label: 'Studio', account: 'Max' } }) });
      render(<DashboardsPage />);
      await userEvent.click(await screen.findByRole('button', { name: 'Edit Studio' }));
      await userEvent.clear(screen.getByRole('textbox', { name: 'Label' }));
      await userEvent.clear(await screen.findByRole('textbox', { name: 'Account' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0].body).toEqual({ label: null, account: null, models: null, efforts: null });
    });

    it('disables Save, with the reason, while no model is ticked', async () => {
      const fn = stubFetch();
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: 'Edit Home' }));
      for (const m of ['opus', 'sonnet', 'haiku', 'fable']) await userEvent.click(screen.getByRole('checkbox', { name: m }));
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(screen.getByText('tick at least one model')).toBeInTheDocument();
      expect(posts(fn)).toHaveLength(0);
    });

    // #778: the sheet knows the server's length limits — the shared `DASHBOARD_*` constants — instead of learning them from the 400 after Save.
    it('caps Label at 24 and Account at 40 characters in Home’s sheet, and Account at 40 in a remote’s', async () => {
      stubFetch();
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: 'Edit Home' }));
      expect(screen.getByRole('textbox', { name: 'Label' })).toHaveAttribute('maxLength', '24');
      expect(await screen.findByRole('textbox', { name: 'Account' })).toHaveAttribute('maxLength', '40');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await userEvent.click(screen.getByRole('button', { name: 'Add dashboard' }));
      expect(screen.getByRole('textbox', { name: 'Account' })).toHaveAttribute('maxLength', '40');
    });

    it('holds Save on a stored label already past 24 characters, in the server’s words, until it is trimmed to 24', async () => {
      const long = 'A'.repeat(25);
      const fn = stubFetch({ get: viewOf({ home: { ...HOME, label: long } }) });
      render(<DashboardsPage />);
      await userEvent.click(await screen.findByRole('button', { name: `Edit ${long}` }));
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(screen.getByText('label must be 1–24 characters')).toBeInTheDocument();
      await userEvent.type(screen.getByRole('textbox', { name: 'Label' }), '{Backspace}');
      expect(screen.getByRole('textbox', { name: 'Label' })).toHaveValue('A'.repeat(24));
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      expect(screen.queryByText('label must be 1–24 characters')).toBeNull();
      expect(posts(fn)).toHaveLength(0);
    });

    it('holds Save on a stored account already past 40 characters, Home and remote alike', async () => {
      const long = 'b'.repeat(41);
      stubFetch({ get: viewOf({ home: { ...HOME, account: long }, dashboards: [{ ...PRO, account: long }, MAX] }) });
      render(<DashboardsPage />);
      await userEvent.click(await screen.findByRole('button', { name: 'Edit Home' }));
      expect(await screen.findByText('account must be at most 40 characters')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Edit Pro' }));
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(screen.getByText('account must be at most 40 characters')).toBeInTheDocument();
    });

    it('puts no hint beside home’s models that suggests they narrow its launch sheets', async () => {
      stubFetch();
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: 'Edit Home' }));
      expect(screen.getByRole('dialog', { name: 'Edit Home' }).textContent ?? '').not.toMatch(/narrow|limit|restrict|only offer/i);
      // Nor does the page's own Home detail.
      expect(detail().textContent ?? '').not.toMatch(/narrow|limit|restrict|only offer/i);
    });

    describe('the account select', () => {
      const LIST: HomeAccounts = {
        accounts: [
          { id: 'a-1', name: 'Studio Main', plan: 'Max 20×', signedIn: true, fiveHourPct: 40, weekPct: 51 },
          { id: 'b-2', name: 'Studio Secondary', plan: 'Max 5×', signedIn: true, fiveHourPct: 15, weekPct: 6 }
        ],
        defaultId: 'a-1'
      };
      const PICKED = viewOf({ home: { ...HOME, account: 'Studio Secondary', accountId: 'b-2' } });
      const accountReads = (fn: jest.Mock) => fn.mock.calls.filter(([url]) => String(url).endsWith('/api/dashboards/accounts')).length;
      const box = () => screen.getByRole('combobox', { name: 'Account' }) as HTMLSelectElement;
      const shown = () => box().selectedOptions[0]?.textContent;
      const loaded = () => waitFor(() => expect(box()).toBeEnabled());
      const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));
      async function open(opts: Parameters<typeof stubFetch>[0] = {}): Promise<jest.Mock> {
        const fn = stubFetch({ accounts: LIST, ...opts });
        await renderPage();
        expect(accountReads(fn)).toBe(0);
        await userEvent.click(screen.getByRole('button', { name: 'Edit Home' }));
        return fn;
      }

      it('offers the accounts the dashboard lists, read once per open and not before it', async () => {
        const fn = await open();
        await loaded();
        expect([...box().options].map((o) => o.textContent)).toEqual([
          'Dashboard default · Studio Main',
          'Studio Main · Max 20× · 5 h 40% · week 51%',
          'Studio Secondary · Max 5× · 5 h 15% · week 6%'
        ]);
        expect(shown()).toBe('Dashboard default · Studio Main');
        expect(box()).toHaveAccessibleDescription('New sessions this board starts on Home run on this account.');
        expect(screen.queryByRole('textbox', { name: 'Account' })).toBeNull();
        expect(accountReads(fn)).toBe(1);
      });

      it('posts the picked account’s id and never the text beside it', async () => {
        const fn = await open();
        await loaded();
        await userEvent.selectOptions(box(), 'b-2');
        await save();
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0]).toEqual({ route: 'home', body: { label: 'Home', accountId: 'b-2', models: null, efforts: null } });
      });

      it('posts neither when only the label changed', async () => {
        const fn = await open({ get: PICKED });
        await loaded();
        expect(shown()).toBe('Studio Secondary · Max 5× · 5 h 15% · week 6%');
        await userEvent.type(screen.getByRole('textbox', { name: 'Label' }), '2');
        await save();
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0].body).toEqual({ label: 'Home2', models: null, efforts: null });
      });

      it('posts null for Dashboard default', async () => {
        const fn = await open({ get: PICKED });
        await loaded();
        await userEvent.selectOptions(box(), '');
        await save();
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0].body).toEqual({ label: 'Home', accountId: null, models: null, efforts: null });
      });

      // An account name typed before there was a pick, beside a select that says `Dashboard default`: saving what the sheet shows has to retire it, or the card
      // goes on naming an account no launch runs on, with no field left to clear it in.
      it('retires a hand-typed account name on Save once the select stands in its place', async () => {
        const fn = await open({ get: viewOf({ home: { ...HOME, account: 'Studio Secondary' } }) });
        await loaded();
        expect(shown()).toBe('Dashboard default · Studio Main');
        await save();
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0].body).toEqual({ label: 'Home', accountId: null, models: null, efforts: null });
      });

      it('leaves a hand-typed account name alone while the list is still loading', async () => {
        const fn = await open({ get: viewOf({ home: { ...HOME, account: 'Studio Secondary' } }), accounts: 'pending' });
        await save();
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0].body).toEqual({ label: 'Home', models: null, efforts: null });
      });

      it('shows the server’s refusal and keeps the sheet and the pick', async () => {
        await open({ post: () => ({ status: 400, body: { error: 'Studio Secondary has no login on this machine' } }) });
        await loaded();
        await userEvent.selectOptions(box(), 'b-2');
        await save();
        expect(await screen.findByText('Studio Secondary has no login on this machine')).toBeInTheDocument();
        expect(box()).toHaveValue('b-2');
      });

      it('reads Loading accounts… and saves the other fields while the list is on its way', async () => {
        const fn = await open({ get: PICKED, accounts: 'pending' });
        expect(box()).toBeDisabled();
        expect(shown()).toBe('Loading accounts…');
        await userEvent.type(screen.getByRole('textbox', { name: 'Label' }), '2');
        await save();
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0].body).toEqual({ label: 'Home2', models: null, efforts: null });
      });

      it('keeps a stored account whose login is gone selected, named as such, and still saves the rest', async () => {
        const gone = { ...LIST, accounts: [LIST.accounts![0], { ...LIST.accounts![1], signedIn: false }] };
        const fn = await open({ get: PICKED, accounts: gone });
        await loaded();
        expect(shown()).toBe('Studio Secondary · no login');
        expect(box().selectedOptions[0]).toBeDisabled();
        await userEvent.type(screen.getByRole('textbox', { name: 'Label' }), '2');
        await save();
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0].body).toEqual({ label: 'Home2', models: null, efforts: null });
      });

      it('keeps the select, by the stored name, when a stored account’s list cannot be read', async () => {
        await open({ get: PICKED, accounts: 'reject' });
        await loaded();
        expect([...box().options].map((o) => o.textContent)).toEqual(['Dashboard default', 'Studio Secondary']);
        expect(shown()).toBe('Studio Secondary');
      });

      it('goes back to the text field when the list cannot be read and nothing is stored', async () => {
        await open({ accounts: 'reject' });
        expect(await screen.findByRole('textbox', { name: 'Account' })).toBeEnabled();
        expect(screen.queryByRole('combobox', { name: 'Account' })).toBeNull();
      });

      it('leaves a remote’s sheet its text field and asks for no list', async () => {
        const fn = stubFetch({ accounts: LIST });
        await renderPage();
        await select('Pro');
        await userEvent.click(screen.getByRole('button', { name: 'Edit Pro' }));
        expect(screen.getByRole('textbox', { name: 'Account' })).toHaveValue('Pro plan');
        expect(accountReads(fn)).toBe(0);
      });
    });
  });

  describe('adding a dashboard', () => {
    async function openAdd() {
      await userEvent.click(screen.getByRole('button', { name: 'Add dashboard' }));
    }

    it('opens a form with Name, Dashboard URL, Board URL, Machine name (naming BM_MACHINE_NAME) and model and effort checkboxes, all ticked', async () => {
      stubFetch();
      await renderPage();
      await openAdd();
      for (const f of ['Name', 'Dashboard URL', 'Board URL', 'Machine name']) expect(screen.getByRole('textbox', { name: f })).toHaveValue('');
      expect(screen.getByText('BM_MACHINE_NAME')).toBeInTheDocument();
      const models = within(screen.getByRole('group', { name: 'Models' })).getAllByRole('checkbox');
      const efforts = within(screen.getByRole('group', { name: 'Efforts' })).getAllByRole('checkbox');
      expect(models.map((c) => (c as HTMLInputElement).checked)).toEqual([true, true, true, true]);
      expect(efforts.map((c) => (c as HTMLInputElement).checked)).toEqual([true, true, true, true, true]);
    });

    it('names the token the new entry will read as the name is typed', async () => {
      stubFetch();
      await renderPage();
      await openAdd();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Team');
      expect(screen.getByText('BM_AGENTS_TOKEN_TEAM')).toBeInTheDocument();
    });

    it('keeps Save disabled until Name and Dashboard URL hold something — Board URL and Machine name are optional', async () => {
      stubFetch();
      await renderPage();
      await openAdd();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Team');
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://team:4310');
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it('shows the defaults as placeholders and leaves blank optional fields out of the POST', async () => {
      const fn = stubFetch();
      await renderPage();
      await openAdd();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Team');
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://team.tail1.ts.net:4173/');
      expect(screen.getByRole('textbox', { name: 'Board URL' })).toHaveAttribute('placeholder', 'http://team.tail1.ts.net:5177');
      expect(screen.getByRole('textbox', { name: 'Machine name' })).toHaveAttribute('placeholder', 'Team');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({ route: 'entries', body: { entry: { name: 'Team', url: 'http://team.tail1.ts.net:4173/' } } });
    });

    it('posts the entry with no lists when every box is ticked, and with the ticked ones when not', async () => {
      const fn = stubFetch();
      await renderPage();
      await openAdd();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), ' Team ');
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://team:4310');
      await userEvent.type(screen.getByRole('textbox', { name: 'Board URL' }), 'http://team:4322');
      await userEvent.type(screen.getByRole('textbox', { name: 'Machine name' }), 'team-mac');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({
        route: 'entries',
        body: { entry: { name: 'Team', url: 'http://team:4310', bmUrl: 'http://team:4322', host: 'team-mac' } }
      });

      await openAdd();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Lite');
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://lite:4310');
      await userEvent.type(screen.getByRole('textbox', { name: 'Board URL' }), 'http://lite:4322');
      await userEvent.type(screen.getByRole('textbox', { name: 'Machine name' }), 'lite-mac');
      await userEvent.type(screen.getByRole('textbox', { name: 'Account' }), 'Pro');
      await userEvent.click(within(screen.getByRole('group', { name: 'Models' })).getByRole('checkbox', { name: 'opus' }));
      await userEvent.click(within(screen.getByRole('group', { name: 'Efforts' })).getByRole('checkbox', { name: 'max' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(2));
      expect(posts(fn)[1].body).toEqual({
        entry: {
          name: 'Lite',
          url: 'http://lite:4310',
          bmUrl: 'http://lite:4322',
          host: 'lite-mac',
          account: 'Pro',
          models: ['sonnet', 'haiku', 'fable'],
          efforts: ['low', 'medium', 'high', 'xhigh']
        }
      });
    });

    it('shows a 400’s message inline, keeps the form and what was typed, and changes nothing else', async () => {
      const fn = stubFetch({ post: () => ({ status: 400, body: { error: 'a dashboard named "team" already exists' } }) });
      await renderPage();
      await openAdd();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Team');
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://team:4310');
      await userEvent.type(screen.getByRole('textbox', { name: 'Board URL' }), 'http://team:4322');
      await userEvent.type(screen.getByRole('textbox', { name: 'Machine name' }), 'team-mac');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('a dashboard named "team" already exists');
      expect(screen.getByRole('textbox', { name: 'Dashboard URL' })).toHaveValue('http://team:4310');
      expect(names()).toEqual(['Home', 'Pro', 'Max']);
      expect(rowOf('Home')).toHaveAttribute('aria-pressed', 'true');
      expect(posts(fn)).toHaveLength(1);
      // The refusal frees the guard: a corrected Save can go out.
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it('holds a new name that repeats an existing one at the form, in the words the server refuses it with', async () => {
      const fn = stubFetch();
      await renderPage();
      await openAdd();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Pro');
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://x:4310');
      await userEvent.type(screen.getByRole('textbox', { name: 'Board URL' }), 'http://x:4322');
      await userEvent.type(screen.getByRole('textbox', { name: 'Machine name' }), 'x');
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(screen.getByText('a dashboard named "Pro" already exists')).toBeInTheDocument();
      expect(posts(fn)).toHaveLength(0);
    });

    // #824: the name and machine-name rules, held before the POST in the server's own words.
    describe('the name and machine-name rules', () => {
      const NAME_RULE = 'name must match ^[A-Za-z][A-Za-z0-9_]{0,23}$';
      const HOST_RULE = 'host must be 1–64 characters with no whitespace';
      const field = (name: string) => screen.getByRole('textbox', { name });
      const save = () => screen.getByRole('button', { name: 'Save' });

      async function openWithUrl() {
        const fn = stubFetch();
        await renderPage();
        await openAdd();
        fireEvent.change(field('Dashboard URL'), { target: { value: 'http://team:4310' } });
        return fn;
      }

      it('caps Name at 24 and Machine name at 64 characters', async () => {
        await openWithUrl();
        expect(field('Name')).toHaveAttribute('maxLength', '24');
        expect(field('Machine name')).toHaveAttribute('maxLength', '64');
      });

      it('takes an underscore in the name and shows its token variable', async () => {
        await openWithUrl();
        fireEvent.change(field('Name'), { target: { value: 'linux_secondary' } });
        expect(save()).toBeEnabled();
        expect(screen.getByText('BM_AGENTS_TOKEN_LINUX_SECONDARY')).toBeInTheDocument();
      });

      it.each([
        ['pro-2', NAME_RULE],
        ['2pro', NAME_RULE],
        ['_pro', NAME_RULE],
        ['T'.repeat(25), NAME_RULE],
        ['Home', 'name "home" is reserved']
      ])('holds Save on the name %s and posts nothing', async (name, sentence) => {
        const fn = await openWithUrl();
        fireEvent.change(field('Name'), { target: { value: name } });
        expect(save()).toBeDisabled();
        expect(screen.getByText(sentence)).toBeInTheDocument();
        fireEvent.click(save());
        expect(posts(fn)).toHaveLength(0);
      });

      it.each([['team mac'], ['m'.repeat(65)]])('holds Save on the machine name %s and posts nothing', async (host) => {
        const fn = await openWithUrl();
        fireEvent.change(field('Name'), { target: { value: 'Team' } });
        fireEvent.change(field('Machine name'), { target: { value: host } });
        expect(save()).toBeDisabled();
        expect(screen.getByText(HOST_RULE)).toBeInTheDocument();
        fireEvent.click(save());
        expect(posts(fn)).toHaveLength(0);
      });

      // #884: the URL rule, which the sheet did not know: `pro.tailnet.ts.net:4173` enabled Save and came back a 400.
      it.each(BAD_DASHBOARD_URLS)('holds Save on the Dashboard URL %s and posts nothing', async (value) => {
        const fn = await openWithUrl();
        fireEvent.change(field('Name'), { target: { value: 'Team' } });
        expect(save()).toBeEnabled();
        fireEvent.change(field('Dashboard URL'), { target: { value } });
        expect(save()).toBeDisabled();
        expect(screen.getByText('url must be an http(s) origin')).toBeInTheDocument();
        fireEvent.click(save());
        expect(posts(fn)).toHaveLength(0);
      });

      it.each(BAD_DASHBOARD_URLS)('holds Save on the Board URL %s, and not on a blank one', async (value) => {
        const fn = await openWithUrl();
        fireEvent.change(field('Name'), { target: { value: 'Team' } });
        fireEvent.change(field('Board URL'), { target: { value } });
        expect(save()).toBeDisabled();
        expect(screen.getByText('bmUrl must be an http(s) origin')).toBeInTheDocument();
        fireEvent.click(save());
        expect(posts(fn)).toHaveLength(0);
        fireEvent.change(field('Board URL'), { target: { value: '  ' } });
        expect(save()).toBeEnabled();
      });

      it('asks for a blank Name rather than quoting the rule at it', async () => {
        await openWithUrl();
        expect(save()).toBeDisabled();
        expect(screen.getByText('needs a Name and a Dashboard URL')).toBeInTheDocument();
        expect(screen.queryByText(NAME_RULE)).toBeNull();
      });

      it('asks for the Dashboard URL when only a Name is there', async () => {
        stubFetch();
        await renderPage();
        await openAdd();
        fireEvent.change(field('Name'), { target: { value: 'Team' } });
        expect(save()).toBeDisabled();
        expect(screen.getByText('needs a Name and a Dashboard URL')).toBeInTheDocument();
        expect(screen.queryByText('url must be an http(s) origin')).toBeNull();
      });

      // A machine reached on this computer has no board of its own to name: its Board URL field is not drawn, so what was typed there may not hold Save.
      it('drops a bad Board URL once the Dashboard URL is this machine’s own', async () => {
        const fn = await openWithUrl();
        fireEvent.change(field('Name'), { target: { value: 'Team' } });
        fireEvent.change(field('Board URL'), { target: { value: BAD_DASHBOARD_URLS[0] } });
        expect(save()).toBeDisabled();
        fireEvent.change(field('Dashboard URL'), { target: { value: 'http://localhost:4310' } });
        expect(save()).toBeEnabled();
        await userEvent.click(save());
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0].body).toEqual({ entry: { name: 'Team', url: 'http://localhost:4310' } });
      });

      it('judges what it sends, so spaces around a name and a blank Machine name still save', async () => {
        const fn = await openWithUrl();
        fireEvent.change(field('Name'), { target: { value: ' Team ' } });
        fireEvent.change(field('Machine name'), { target: { value: '   ' } });
        expect(save()).toBeEnabled();
        await userEvent.click(save());
        await waitFor(() => expect(posts(fn)).toHaveLength(1));
        expect(posts(fn)[0]).toEqual({ route: 'entries', body: { entry: { name: 'Team', url: 'http://team:4310' } } });
      });
    });

    it('cancels without posting', async () => {
      const fn = stubFetch();
      await renderPage();
      await openAdd();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
      expect(posts(fn)).toHaveLength(0);
    });

    it('opens as a dialog over the page, and Escape and the scrim close it without posting', async () => {
      const fn = stubFetch();
      await renderPage();
      await openAdd();
      expect(screen.getByRole('dialog', { name: 'Add dashboard' })).toBeInTheDocument();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Team');
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();

      await openAdd();
      // Re-opened, it starts empty: what was typed before the Escape went with the sheet.
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('');
      await userEvent.click(document.querySelector('.ui-form-sheet-scrim') as HTMLElement);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(posts(fn)).toHaveLength(0);
    });

    it.each([
      ['a remote’s', 'Add dashboard', 'Name'],
      ['Home’s', 'Edit Home', 'Label']
    ])('#880: %s sheet ignores Escape, the scrim and ✕ while its save is out, and shows the refusal over what was typed', async (_who, open, field) => {
      const fn = stubFetch();
      let land: (r: Promise<Response>) => void = () => undefined;
      global.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === 'POST' ? new Promise<Response>((r) => (land = r)) : fn(input, init)) as typeof fetch;
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: open }));
      const typed = screen.getByRole('textbox', { name: field });
      await userEvent.clear(typed);
      await userEvent.type(typed, 'Team');
      if (field === 'Name') await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://team:4310');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));

      await userEvent.keyboard('{Escape}');
      await userEvent.click(document.querySelector('.ui-form-sheet-scrim') as HTMLElement);
      expect(screen.getByRole('button', { name: 'close' })).toBeDisabled();
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      await act(async () => land(respond(503, { error: 'settings are not available' })));
      expect(await screen.findByRole('alert')).toHaveTextContent('settings are not available');
      expect(screen.getByRole('textbox', { name: field })).toHaveValue('Team');
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('closes the sheet once the server stores the entry, and draws the answer', async () => {
      const TEAM = { ...MAX, name: 'Team', url: 'http://team:4310', host: 'Team', tokenVar: 'BM_AGENTS_TOKEN_TEAM' };
      stubFetch({ post: () => ({ status: 200, body: viewOf({ dashboards: [PRO, MAX, TEAM], order: ['home', 'Pro', 'Max', 'Team'] }) }) });
      await renderPage();
      await openAdd();
      await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Team');
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://team:4310');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(names()).toEqual(['Home', 'Pro', 'Max', 'Team']));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('disables Add dashboard at eight remotes, saying why', async () => {
      const eight = Array.from({ length: 8 }, (_, i) => ({ ...MAX, name: `M${i}`, host: `m${i}` }));
      stubFetch({ get: viewOf({ dashboards: eight, order: ['home', ...eight.map((d) => d.name)] }) });
      await renderPage();
      expect(screen.getByRole('button', { name: 'Add dashboard' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add dashboard' })).toHaveAttribute('title', 'at most 8 dashboards');
    });
  });

  describe('editing and removing a dashboard', () => {
    it('edits in a sheet, pre-filled, and posts the entry with `replaces` naming the row it came from', async () => {
      const fn = stubFetch();
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Edit Pro' }));

      const name = screen.getByRole('textbox', { name: 'Name' });
      expect(name).toHaveValue('Pro');
      expect(screen.getByRole('textbox', { name: 'Machine name' })).toHaveValue('pro-mac');
      expect(screen.getByRole('textbox', { name: 'Account' })).toHaveValue('Pro plan');
      expect((screen.getByRole('checkbox', { name: 'opus' }) as HTMLInputElement).checked).toBe(false);
      expect((screen.getByRole('checkbox', { name: 'sonnet' }) as HTMLInputElement).checked).toBe(true);
      // A sheet over the page, titled with the row it edits — not a form in place inside the detail.
      expect(screen.getByRole('dialog', { name: 'Edit dashboard Pro' })).toBeInTheDocument();
      expect(detail().querySelector('input[type="text"]')).toBeNull();

      await userEvent.clear(name);
      await userEvent.type(name, 'Pro2');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({
        route: 'entries',
        body: {
          entry: {
            name: 'Pro2',
            url: 'http://pro.local:4310',
            bmUrl: 'http://pro.local:4322',
            host: 'pro-mac',
            account: 'Pro plan',
            models: ['sonnet', 'haiku'],
            efforts: ['low', 'medium']
          },
          replaces: 'Pro'
        }
      });
    });

    it('asks before removing, posts entries/delete only on Remove, and keeps the row on Keep', async () => {
      const fn = stubFetch({ post: () => ({ status: 200, body: viewOf({ dashboards: [MAX], order: ['home', 'Max'] }) }) });
      await renderPage();
      await select('Pro');

      await userEvent.click(screen.getByRole('button', { name: 'Remove Pro' }));
      expect(screen.getByTestId('dashboard-delete-Pro')).toHaveTextContent('Remove Pro? Launches can no longer go there; its token stays in .env.');
      // The question stands in place of the head's controls.
      expect(screen.queryByRole('button', { name: 'Edit Pro' })).toBeNull();
      await userEvent.click(screen.getByTestId('dashboard-delete-Pro-dismiss'));
      expect(posts(fn)).toHaveLength(0);
      expect(names()).toEqual(['Home', 'Pro', 'Max']);

      await userEvent.click(screen.getByRole('button', { name: 'Remove Pro' }));
      await userEvent.click(screen.getByTestId('dashboard-delete-Pro-accept'));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({ route: 'entries/delete', body: { name: 'Pro' } });
      await waitFor(() => expect(names()).toEqual(['Home', 'Max']));
    });

    // #1043: every write of this page shares one guard, so a Remove accepted while another was out was dropped, and its question closed as if it had been sent.
    it('keeps an open remove question open while another write is out, held, and it works once that write has settled', async () => {
      let land: (answer: Answer) => void = () => {};
      const fn = stubFetch({ post: (route) => (route === 'entries/delete' ? undefined : new Promise<Answer>((resolve) => (land = resolve))) });
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Remove Pro' }));
      await userEvent.click(screen.getByRole('radio', { name: 'Most headroom' }));

      const accept = screen.getByTestId('dashboard-delete-Pro-accept');
      expect(accept).toHaveAttribute('aria-disabled', 'true');
      expect(accept).toHaveAttribute('title', 'waiting for the request in flight');
      await userEvent.click(accept);
      expect(posts(fn).map((p) => p.route)).not.toContain('entries/delete');
      expect(screen.getByTestId('dashboard-delete-Pro')).toBeInTheDocument();

      await act(async () => land({ status: 200, body: viewOf() }));
      await waitFor(() => expect(accept).not.toHaveAttribute('aria-disabled'));
      await userEvent.click(accept);
      await waitFor(() => expect(posts(fn).map((p) => p.route)).toContain('entries/delete'));
      expect(screen.queryByTestId('dashboard-delete-Pro')).toBeNull();
    });

    it('shows a refused remove’s message and keeps the row', async () => {
      stubFetch({ post: () => ({ status: 404, body: { error: 'no dashboard named "Pro"' } }) });
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Remove Pro' }));
      await userEvent.click(screen.getByTestId('dashboard-delete-Pro-accept'));
      // In the detail, under its head — the `list` scope.
      expect(await within(detail()).findByRole('alert')).toHaveTextContent('no dashboard named "Pro"');
      expect(names()).toEqual(['Home', 'Pro', 'Max']);
      expect(rowOf('Pro')).toHaveAttribute('aria-pressed', 'true');
    });
  });

  /*
    #1142: a write whose answer is not a 4xx may have landed. The page used to print it as a plain failure over the view it already had, so a remote that was
    gone stayed on screen until a reload. `writeFailure` says which failures those are, and the view is read again before the sentence is drawn.
  */
  describe('a write nobody answered cleanly', () => {
    const UNANSWERED = 'the server did not answer — the change may or may not be saved';
    const BARE_500 = 'request failed (500) — the change may or may not be saved';
    const GONE = viewOf({ dashboards: [MAX], order: ['home', 'Max'] });
    const PRO2 = viewOf({ dashboards: [{ ...PRO, name: 'Pro2' }, MAX], order: ['home', 'Pro2', 'Max'] });

    /** The view the API holds: `before` until a write has reached it, `after` from then on. */
    function stubLanded(after: DashboardsView, answer: Answer | 'reject') {
      let held = viewOf();
      return stubFetch({
        get: () => held,
        post: () => {
          held = after;
          return answer;
        }
      });
    }

    function removePro() {
      fireEvent.click(rowOf('Pro'));
      fireEvent.click(screen.getByRole('button', { name: 'Remove Pro' }));
      fireEvent.click(screen.getByTestId('dashboard-delete-Pro-accept'));
    }

    async function renamePro() {
      fireEvent.click(rowOf('Pro'));
      fireEvent.click(screen.getByRole('button', { name: 'Edit Pro' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Pro2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    }

    it('reads the view again after a bare 500, so a remove that landed is gone, and says nobody knows', async () => {
      const fn = stubLanded(GONE, { status: 500, body: null });
      await renderSettled();
      const machinesBefore = machineReads(fn);
      removePro();
      expect(await screen.findByRole('alert')).toHaveTextContent(BARE_500);
      expect(names()).toEqual(['Home', 'Max']);
      expect(viewReads(fn)).toBe(2);
      expect(machineReads(fn)).toBe(machinesBefore + 1);
      expect(posts(fn)).toHaveLength(1);
    });

    it('reads it again once after a dropped connection', async () => {
      const fn = stubLanded(viewOf(), 'reject');
      await renderPage();
      removePro();
      expect(await screen.findByRole('alert')).toHaveTextContent(UNANSWERED);
      expect(names()).toEqual(['Home', 'Pro', 'Max']);
      expect(viewReads(fn)).toBe(2);
    });

    it('keeps a worded 503’s own sentence, and reads again all the same', async () => {
      const fn = stubLanded(viewOf(), { status: 503, body: { error: 'database unavailable' } });
      await renderPage();
      removePro();
      expect((await screen.findByRole('alert')).textContent).toBe('database unavailable');
      expect(viewReads(fn)).toBe(2);
    });

    it('reads nothing again after a 400: the server said no', async () => {
      const fn = stubLanded(viewOf(), { status: 400, body: { error: 'name must be a string' } });
      await renderPage();
      removePro();
      expect((await screen.findByRole('alert')).textContent).toBe('name must be a string');
      expect(viewReads(fn)).toBe(1);
    });

    it('stays busy, with nothing said, until the second read has settled', async () => {
      let land: (v: DashboardsView) => void = () => {};
      let reads = 0;
      stubFetch({ get: () => (++reads === 1 ? viewOf() : new Promise((resolve) => (land = resolve))), post: () => ({ status: 500, body: null }) });
      await renderPage();
      fireEvent.click(rowOf('Pro'));
      fireEvent.click(screen.getByRole('switch', { name: 'Use Pro' }));
      await waitFor(() => expect(reads).toBe(2));
      expect(screen.getByRole('switch', { name: 'Use Pro' })).toBeDisabled();
      expect(screen.queryByRole('alert')).toBeNull();
      await act(async () => land(viewOf({ dashboards: [{ ...PRO, enabled: false }, MAX] })));
      expect(screen.getByRole('alert')).toHaveTextContent(BARE_500);
      expect(screen.getByRole('switch', { name: 'Use Pro' })).toBeEnabled();
      expect(screen.getByRole('switch', { name: 'Use Pro' })).toHaveAttribute('aria-checked', 'false');
    });

    it('closes the sheet of a rename that landed, and keeps the sentence on screen until a machine is picked', async () => {
      stubLanded(PRO2, { status: 500, body: null });
      await renderPage();
      await renamePro();
      expect(await within(detail()).findByRole('alert')).toHaveTextContent(BARE_500);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(names()).toEqual(['Home', 'Pro2', 'Max']);
      fireEvent.click(rowOf('Max'));
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps the sheet of a rename that did not land, with what was typed', async () => {
      stubLanded(viewOf(), { status: 500, body: null });
      await renderPage();
      await renamePro();
      const sheet = screen.getByRole('dialog', { name: 'Edit dashboard Pro' });
      expect(await within(sheet).findByRole('alert')).toHaveTextContent(BARE_500);
      expect(within(sheet).getByRole('textbox', { name: 'Name' })).toHaveValue('Pro2');
      expect(screen.getAllByRole('alert')).toHaveLength(1);
    });

    it('leaves the sheet of an add that landed open, held by the name that now exists', async () => {
      const LINUX = { ...MAX, name: 'Linux' };
      const fn = stubLanded(viewOf({ dashboards: [PRO, MAX, LINUX], order: ['home', 'Pro', 'Max', 'Linux'] }), 'reject');
      await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Add dashboard' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Linux' } });
      fireEvent.change(screen.getByRole('textbox', { name: 'Dashboard URL' }), { target: { value: 'http://linux:4310' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(UNANSWERED);
      expect(screen.getByText('a dashboard named "Linux" already exists')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(names()).toEqual(['Home', 'Pro', 'Max', 'Linux']);
      expect(posts(fn)).toHaveLength(1);
    });

    describe('on the clock', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());
      const pass = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

      it('asks again 15 s after a second read that failed, until one lands', async () => {
        let reads = 0;
        const fn = stubFetch({ get: () => (++reads === 1 ? viewOf() : reads < 4 ? 'reject' : GONE), post: () => 'reject' });
        render(<DashboardsPage />);
        await pass(0);
        removePro();
        await pass(0);
        expect(screen.getByRole('alert')).toHaveTextContent(UNANSWERED);
        expect(names()).toEqual(['Home', 'Pro', 'Max']);
        expect(viewReads(fn)).toBe(2);
        await pass(14_999);
        expect(viewReads(fn)).toBe(2);
        await pass(1);
        expect(viewReads(fn)).toBe(3);
        await pass(15_000);
        expect(names()).toEqual(['Home', 'Max']);
        await pass(150_000);
        expect(viewReads(fn)).toBe(4);
      });

      it('draws the list 15 s after a first read that failed, with no focus event', async () => {
        let reads = 0;
        stubFetch({ get: () => (++reads === 1 ? 'reject' : viewOf()) });
        render(<DashboardsPage />);
        await pass(0);
        expect(screen.getByText('Unavailable')).toBeInTheDocument();
        await pass(15_000);
        expect(names()).toEqual(['Home', 'Pro', 'Max']);
      });

      it('asks nothing for a page that is gone', async () => {
        let drop: (a: Answer) => void = () => {};
        const fn = stubFetch({ post: () => new Promise<Answer>((resolve) => (drop = resolve)) });
        const { unmount } = render(<DashboardsPage />);
        await pass(0);
        removePro();
        unmount();
        drop({ status: 500, body: null });
        await pass(60_000);
        expect(viewReads(fn)).toBe(1);
      });
    });
  });

  // A dashboard that is off is never asked by the server, so the page says so from its own view: the machines read either lacks the machine or, for one read
  // around the switch, still carries the answer taken while it was on.
  describe('switching a dashboard off and on', () => {
    const PRO_OFF = { ...PRO, enabled: false };
    const OFF_VIEW = viewOf({ dashboards: [PRO_OFF, MAX] });
    const OFF_LINE = 'turned off — not contacted, and not offered for launches';
    const WITHOUT_PRO: MachinesStatus = { machines: MACHINES.machines.filter((m) => m.machine !== 'Pro') };

    const statusLine = () => detail().querySelector('.dash-page-status')?.textContent;

    /** Pro drawn as off, on its row and in the detail — the same reading whatever the machines read says. */
    function expectProOff() {
      expect(within(rowOf('Pro')).getByText('off')).toHaveClass('ui-pill');
      expect(toneOf(rowOf('Pro'))).toBeNull();
      expect(metersOf(rowOf('Pro'))).toEqual([]);
      expect(toneOf(detail())).toBeNull();
      expect(statusLine()).toBe(OFF_LINE);
      expect(detail().querySelector('.dash-page-usage')).toBeNull();
      expect(screen.getByRole('switch', { name: 'Use Pro' })).toHaveAttribute('aria-checked', 'false');
    }

    it('draws a switch, on, in a dashboard’s detail and none in Home’s', async () => {
      stubFetch();
      await renderSettled();
      expect(detailName()).toBe('Home');
      expect(screen.queryByRole('switch')).toBeNull();
      await select('Pro');
      expect(screen.getByRole('switch', { name: 'Use Pro' })).toHaveAttribute('aria-checked', 'true');
      expect(within(rowOf('Pro')).queryByText('off')).toBeNull();
    });

    it('posts the entry’s name and state once, and draws the answered view', async () => {
      const fn = stubFetch({ post: () => ({ status: 200, body: OFF_VIEW }) });
      await renderSettled();
      await select('Pro');
      const max = rowOf('Max').outerHTML;
      await userEvent.click(screen.getByRole('switch', { name: 'Use Pro' }));
      await waitFor(() => expect(within(rowOf('Pro')).getByText('off')).toBeInTheDocument());
      expect(posts(fn)).toEqual([{ route: 'entries/enabled', body: { name: 'Pro', enabled: false } }]);
      expectProOff();
      expect(rowOf('Max').outerHTML).toBe(max);
      // What is stored stays on the page: the account on the row, the facts in the detail.
      expect(within(rowOf('Pro')).getByText('Pro plan')).toBeInTheDocument();
      expect(factOf('Board')).toHaveTextContent('http://pro.local:4322');
    });

    it('draws off from the view while the machines read never answers', async () => {
      stubFetch({ get: OFF_VIEW, machines: 'pending' });
      await renderPage();
      await select('Pro');
      expectProOff();
    });

    it('draws off from the view over a machines answer that still holds the machine healthy with usage', async () => {
      stubFetch({ get: OFF_VIEW });
      await renderPage();
      await waitFor(() => expect(metersOf(rowOf('Home'))).toEqual(['5 h 12%', 'week 30%']));
      await select('Pro');
      expectProOff();
    });

    // One element reused across machines would slide its thumb from one's state to the next's, as if the person had just pressed it.
    it('draws a switch of its own for each machine, so selecting another never plays the toggle', async () => {
      stubFetch({ get: OFF_VIEW });
      await renderPage();
      await select('Pro');
      const pro = screen.getByRole('switch', { name: 'Use Pro' });
      await select('Max');
      expect(screen.getByRole('switch', { name: 'Use Max' })).not.toBe(pro);
    });

    // jsdom lays nothing out, so the space between the row's two pills is held in the stylesheet: without it they touch and read as one word.
    it('keeps the account’s pill and the off pill apart', () => {
      const css = require('fs').readFileSync(require('path').join(__dirname, '../../client/src/styles.css'), 'utf8') as string;
      expect(css.match(/^\.dash-page-account \{([^}]*)\}/m)?.[1]).toMatch(/gap: 6px 8px/);
    });

    it('says checking… from switching on until the next machines read lands', async () => {
      let reads = 0;
      const fn = stubFetch({
        get: OFF_VIEW,
        machines: () => (reads++ === 0 ? WITHOUT_PRO : 'pending'),
        post: () => ({ status: 200, body: viewOf() })
      });
      await renderPage();
      await waitFor(() => expect(metersOf(rowOf('Home'))).toEqual(['5 h 12%', 'week 30%']));
      await select('Pro');
      await userEvent.click(screen.getByRole('switch', { name: 'Use Pro' }));
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Use Pro' })).toHaveAttribute('aria-checked', 'true'));
      expect(posts(fn)).toEqual([{ route: 'entries/enabled', body: { name: 'Pro', enabled: true } }]);
      expect(within(rowOf('Pro')).queryByText('off')).toBeNull();
      expect(statusLine()).toBe('checking…');
      expect(within(detail()).getByText('checking…', { selector: '.dash-page-usage *' })).toBeInTheDocument();
      expect(machineReads(fn)).toBe(2);
    });

    it('gives way to the Remove question, and is back after Keep', async () => {
      stubFetch();
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Remove Pro' }));
      expect(screen.queryByRole('switch')).toBeNull();
      await userEvent.click(screen.getByTestId('dashboard-delete-Pro-dismiss'));
      expect(screen.getByRole('switch', { name: 'Use Pro' })).toBeInTheDocument();
    });

    it('leaves a machine that is off movable, editable and removable', async () => {
      const fn = stubFetch({ get: OFF_VIEW });
      await renderPage();
      await select('Pro');
      for (const name of ['Move Pro up', 'Move Pro down', 'Edit Pro', 'Remove Pro']) expect(screen.getByRole('button', { name })).toBeEnabled();
      await userEvent.click(screen.getByRole('button', { name: 'Move Pro up' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0].body).toEqual({ order: ['Pro', 'home', 'Max'] });
    });

    it('shows a refusal in the server’s words under the head and keeps the switch as it was', async () => {
      stubFetch({ post: () => ({ status: 503, body: { error: 'database unavailable' } }) });
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('switch', { name: 'Use Pro' }));
      expect(await within(detail()).findByRole('alert')).toHaveTextContent('database unavailable');
      expect(screen.getByRole('switch', { name: 'Use Pro' })).toHaveAttribute('aria-checked', 'true');
      expect(within(rowOf('Pro')).queryByText('off')).toBeNull();
    });

    it('is disabled while a save is in flight, and a second press sends nothing', async () => {
      const fn = stubFetch({ post: () => 'pending' });
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('switch', { name: 'Use Pro' }));
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Use Pro' })).toBeDisabled());
      await userEvent.click(screen.getByRole('switch', { name: 'Use Pro' }));
      expect(posts(fn)).toHaveLength(1);
    });
  });

  // An entry at Home's own address is this machine with another Claude account (spec "The sheet", "The list"): its sheet picks the account from Home's list
  // and hides the fields nothing reads, and the list tags it the way it tags Home.
  describe('an entry on this machine', () => {
    const LIST: HomeAccounts = {
      accounts: [
        { id: 'a-1', name: 'Timify Main', plan: 'Max 20×', signedIn: true, fiveHourPct: 40, weekPct: 51 },
        { id: 'b-2', name: 'Timify Secondary', plan: 'Max 5×', signedIn: true, fiveHourPct: 15, weekPct: 6 }
      ],
      defaultId: 'a-1'
    };
    const S: DashboardsView['dashboards'][number] = {
      name: 'S',
      url: HOME.url,
      bmUrl: 'http://127.0.0.1:5177',
      host: 'S',
      account: 'Timify Secondary',
      models: [],
      efforts: [],
      tokenVar: 'BM_AGENTS_TOKEN',
      tokenSet: true,
      enabled: true,
      local: true,
      accountId: 'b-2'
    };
    const WITH_S = viewOf({ dashboards: [S, PRO], order: ['home', 'S', 'Pro'] });
    const box = () => screen.getByRole('combobox', { name: 'Account' }) as HTMLSelectElement;
    const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const entryPosted = async (fn: jest.Mock) => {
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      return posts(fn)[0].body.entry as Record<string, unknown>;
    };
    async function edit(opts: Parameters<typeof stubFetch>[0] = {}): Promise<jest.Mock> {
      const fn = stubFetch({ get: WITH_S, accounts: LIST, ...opts });
      await renderPage();
      await select('S');
      await userEvent.click(screen.getByRole('button', { name: 'Edit S' }));
      return fn;
    }

    it('picks from Home’s accounts, hides Board URL and Machine name, and says whose token it uses', async () => {
      await edit();
      await waitFor(() => expect(box()).toBeEnabled());
      expect(box().selectedOptions[0]?.textContent).toBe('Timify Secondary · Max 5× · 5 h 15% · week 6%');
      expect(box()).toHaveAccessibleDescription('New sessions started on this entry run on this account.');
      expect(screen.queryByRole('textbox', { name: 'Board URL' })).toBeNull();
      expect(screen.queryByRole('textbox', { name: 'Machine name' })).toBeNull();
      expect(screen.queryByRole('textbox', { name: 'Account' })).toBeNull();
      const hint = "Letters, digits and underscores, starting with a letter. This machine: uses Home's token.";
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAccessibleDescription(hint);
    });

    it('saves Dashboard default as accountId null, with no account text and no board URL or machine name', async () => {
      const fn = await edit();
      await waitFor(() => expect(box()).toBeEnabled());
      await userEvent.selectOptions(box(), '');
      await save();
      expect(await entryPosted(fn)).toEqual({ name: 'S', url: HOME.url, accountId: null });
    });

    it('sends neither account key when the pick did not change', async () => {
      const fn = await edit();
      await waitFor(() => expect(box()).toBeEnabled());
      await save();
      expect(await entryPosted(fn)).toEqual({ name: 'S', url: HOME.url });
    });

    it('draws no Account field and sends neither key when Home lists no accounts and nothing is picked', async () => {
      const unpicked = viewOf({ dashboards: [{ ...S, accountId: null, account: undefined }, PRO], order: ['home', 'S', 'Pro'] });
      const fn = await edit({ get: unpicked, accounts: 'reject' });
      await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Account' })).toBeNull());
      expect(screen.queryByRole('textbox', { name: 'Account' })).toBeNull();
      await save();
      expect(await entryPosted(fn)).toEqual({ name: 'S', url: HOME.url });
    });

    it('brings the usual fields back, blank, once the URL is another machine’s', async () => {
      await edit();
      const url = screen.getByRole('textbox', { name: 'Dashboard URL' });
      await userEvent.clear(url);
      await userEvent.type(url, 'http://linux:4173');
      expect(screen.getByRole('textbox', { name: 'Board URL' })).toHaveValue('');
      expect(screen.getByRole('textbox', { name: 'Machine name' })).toHaveValue('');
      expect(screen.getByRole('textbox', { name: 'Account' })).toHaveValue('');
      expect(screen.queryByRole('combobox', { name: 'Account' })).toBeNull();
    });

    // A row that was a remote when the sheet opened may still store a pick from an earlier life at Home's address ("ignored, not dropped"), which the view
    // never shows. Re-pointed at Home's URL, the sheet says `Dashboard default`, so its save must say so too, or the server would keep the hidden pick.
    it('clears any hidden pick when a remote is re-pointed at Home’s address and saved on Dashboard default', async () => {
      const fn = stubFetch({ get: WITH_S, accounts: LIST });
      await renderPage();
      await select('Pro');
      await userEvent.click(screen.getByRole('button', { name: 'Edit Pro' }));
      const url = screen.getByRole('textbox', { name: 'Dashboard URL' });
      await userEvent.clear(url);
      await userEvent.type(url, HOME.url);
      await waitFor(() => expect(box()).toBeEnabled());
      await save();
      const entry = await entryPosted(fn);
      expect(entry).toEqual({ name: 'Pro', url: HOME.url, accountId: null, models: PRO.models, efforts: PRO.efforts });
    });

    it('reads a new entry typed as localhost as this machine when Home is host.docker.internal on the same port', async () => {
      stubFetch({ get: viewOf({ home: { ...HOME, url: 'http://host.docker.internal:4173' } }), accounts: LIST });
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: 'Add dashboard' }));
      await userEvent.type(screen.getByRole('textbox', { name: 'Dashboard URL' }), 'http://localhost:4173');
      await waitFor(() => expect(box()).toBeEnabled());
      expect(screen.queryByRole('textbox', { name: 'Board URL' })).toBeNull();
    });

    it('tags the entry this machine in the list, and not the remote', async () => {
      stubFetch({ get: WITH_S });
      await renderPage();
      expect(within(rowOf('S')).getByText('this machine')).toBeInTheDocument();
      expect(within(rowOf('Pro')).queryByText('this machine')).toBeNull();
    });

    it('shows Home’s token line in its detail, and no board URL or machine name', async () => {
      stubFetch({ get: WITH_S });
      await renderPage();
      await select('S');
      expect(factOf('Token')).toHaveTextContent('BM_AGENTS_TOKEN ✓ set');
      expect([...detail().querySelectorAll('dt')].map((d) => d.textContent)).not.toContain('Machine name');
      expect(screen.getByRole('button', { name: 'Remove S' })).toBeInTheDocument();
    });
  });

  describe('the prefer order', () => {
    it('moves a machine down by posting the whole new order, home included', async () => {
      const fn = stubFetch({ post: () => ({ status: 200, body: viewOf({ order: ['Pro', 'home', 'Max'] }) }) });
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: 'Move Home down' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({ route: 'settings', body: { order: ['Pro', 'home', 'Max'] } });
      // Drawn from the answer.
      await waitFor(() => expect(names()).toEqual(['Pro', 'Home', 'Max']));
    });

    it('moves a machine up', async () => {
      const fn = stubFetch();
      await renderPage();
      await select('Max');
      await userEvent.click(screen.getByRole('button', { name: 'Move Max up' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0].body).toEqual({ order: ['home', 'Max', 'Pro'] });
    });

    it('cannot move the first machine up or the last one down', async () => {
      stubFetch();
      await renderPage();
      expect(screen.getByRole('button', { name: 'Move Home up' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Move Home down' })).toBeEnabled();
      await select('Max');
      expect(screen.getByRole('button', { name: 'Move Max down' })).toBeDisabled();
      await select('Pro');
      expect(screen.getByRole('button', { name: 'Move Pro up' })).toBeEnabled();
    });
  });

  describe('the suggestion', () => {
    it('draws three strategies as a radio group with the stored one chosen and a line each', async () => {
      stubFetch({ get: viewOf({ strategy: 'headroom' }) });
      await renderPage();
      const group = screen.getByRole('radiogroup', { name: 'Suggestion strategy' });
      const radios = within(group).getAllByRole('radio');
      expect(radios.map((r) => r.getAttribute('aria-labelledby') && document.getElementById(r.getAttribute('aria-labelledby') as string)?.textContent)).toEqual(
        ['Prefer order', 'Most headroom', 'Least likely to run out']
      );
      expect(screen.getByRole('radio', { name: 'Most headroom' })).toBeChecked();
      expect(screen.getByRole('radio', { name: 'Prefer order' })).not.toBeChecked();
      // One short line each, tied to its radio.
      for (const r of radios) {
        const line = document.getElementById(r.getAttribute('aria-describedby') as string)?.textContent ?? '';
        expect(line.length).toBeGreaterThan(0);
        expect(line.length).toBeLessThan(90);
      }
    });

    it('words the order as the prefer order, since the list is no longer above the strategies', async () => {
      stubFetch();
      await renderPage();
      const lines = within(screen.getByRole('radiogroup', { name: 'Suggestion strategy' }))
        .getAllByRole('radio')
        .map((r) => document.getElementById(r.getAttribute('aria-describedby') as string)?.textContent);
      expect(lines).toEqual([
        'The first in the prefer order that is under the threshold on both windows',
        'The lowest used figure — the higher of its 5 h and weekly percent',
        'One projected to last past its weekly reset; ties go to the prefer order'
      ]);
    });

    it('posts the strategy picked and draws the answer', async () => {
      const fn = stubFetch({ post: () => ({ status: 200, body: viewOf({ strategy: 'runway' }) }) });
      await renderPage();
      await userEvent.click(screen.getByRole('radio', { name: 'Least likely to run out' }));
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({ route: 'settings', body: { strategy: 'runway' } });
      await waitFor(() => expect(screen.getByRole('radio', { name: 'Least likely to run out' })).toBeChecked());
    });

    it('posts the threshold on commit, and not when it did not change', async () => {
      const fn = stubFetch({ post: () => ({ status: 200, body: viewOf({ threshold: 90 }) }) });
      await renderPage();
      const field = screen.getByRole('spinbutton', { name: 'Threshold' });
      expect(field).toHaveValue(80);
      await userEvent.click(field);
      await userEvent.tab();
      expect(posts(fn)).toHaveLength(0);

      await userEvent.clear(field);
      await userEvent.type(field, '90');
      await userEvent.tab();
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({ route: 'settings', body: { threshold: 90 } });
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Threshold' })).toHaveValue(90));
    });

    // The route refuses all three (`dashboards-routes.test.ts`), so before #935 each typed one drew its 400 instead of saving.
    it.each([
      ['79.5', 81, 80],
      ['150', 80, 100],
      ['0', 80, 1]
    ])('rounds and clamps a typed %s before it posts it', async (typed, stored, sent) => {
      const fn = stubFetch({ get: viewOf({ threshold: stored }), post: () => ({ status: 200, body: viewOf({ threshold: sent }) }) });
      render(<DashboardsPage />);
      const field = await screen.findByRole('spinbutton', { name: 'Threshold' });
      await userEvent.clear(field);
      await userEvent.type(field, typed);
      await userEvent.tab();
      await waitFor(() => expect(posts(fn)).toHaveLength(1));
      expect(posts(fn)[0]).toEqual({ route: 'settings', body: { threshold: sent } });
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Threshold' })).toHaveValue(sent));
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('posts nothing for a typed value that clamps to the stored one, and shows the stored one again', async () => {
      const fn = stubFetch({ get: viewOf({ threshold: 100 }) });
      render(<DashboardsPage />);
      const field = await screen.findByRole('spinbutton', { name: 'Threshold' });
      await userEvent.clear(field);
      await userEvent.type(field, '150');
      await userEvent.tab();
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Threshold' })).toHaveValue(100));
      expect(posts(fn)).toHaveLength(0);
    });

    it('shows a refused threshold write and puts the stored value back in the field', async () => {
      const fn = stubFetch({ post: () => ({ status: 503, body: { error: 'the settings store is not reachable' } }) });
      await renderPage();
      const field = screen.getByRole('spinbutton', { name: 'Threshold' });
      await userEvent.clear(field);
      await userEvent.type(field, '70');
      await userEvent.tab();

      expect(await screen.findByRole('alert')).toHaveTextContent('the settings store is not reachable');
      expect(posts(fn)[0].body).toEqual({ threshold: 70 });
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Threshold' })).toHaveValue(80));

      // The same refused value again: nothing about the card's props has changed since, so the field cannot lean on a change to be put back (#936).
      const again = screen.getByRole('spinbutton', { name: 'Threshold' });
      await userEvent.clear(again);
      await userEvent.type(again, '101');
      await userEvent.tab();
      await waitFor(() => expect(posts(fn)).toHaveLength(2));
      await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Threshold' })).toHaveValue(80));
    });
  });

  describe('the footer', () => {
    it('says where the values live and carries the lead line, once', async () => {
      stubFetch();
      await renderPage();
      expect(screen.getByText("Stored in the API host's database").closest('.dash-page-foot')).not.toBeNull();
      expect(
        screen.getAllByText('Listed in prefer order — move a machine with ↑ ↓. Tokens are never entered here: each is an environment variable, set in .env.')
      ).toHaveLength(1);
    });
  });
});

describe('usageTone and usagePercent — the meter thresholds at their exact bounds', () => {
  it('turns amber at exactly 75 % and red at exactly 90 %, one below each staying the calmer tone', () => {
    expect(usageTone(74)).toBe('green');
    expect(usageTone(75)).toBe('amber');
    expect(usageTone(89)).toBe('amber');
    expect(usageTone(90)).toBe('red');
    expect(usageTone(100)).toBe('red');
  });
  it('judges the rounded percent: 74.6 rounds to 75 and is amber, 74.4 rounds to 74 and is green, 89.5 is red', () => {
    expect(usagePercent(74.6)).toBe(75);
    expect(usageTone(74.6)).toBe('amber');
    expect(usagePercent(74.4)).toBe(74);
    expect(usageTone(74.4)).toBe('green');
    expect(usageTone(89.5)).toBe('red');
  });
  it('clamps to 0–100 and reads a non-finite percent as 0', () => {
    expect(usagePercent(130)).toBe(100);
    expect(usagePercent(-5)).toBe(0);
    expect(usagePercent(Number.NaN)).toBe(0);
    expect(usagePercent(Number.POSITIVE_INFINITY)).toBe(0);
    expect(usageTone(Number.NaN)).toBe('green');
  });
});
