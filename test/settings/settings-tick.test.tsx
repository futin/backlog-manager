/**
 * @jest-environment jsdom
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import SettingsView from '../../client/src/components/settings/SettingsView';
import { RunsSettings } from '../../client/src/components/runs/RunsSettings';
import { TickGroup } from '../../client/src/components/settings/TickGroup';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { TrackersProvider } from '../../client/src/hooks/TrackersContext';
import { SETTINGS_STORAGE_KEY } from '../../client/src/lib/settings';
import type { AgentsStatus, Points, TicksPayload } from '../../shared/types';
import { NoGitlab } from '../helpers/no-gitlab';
import { settle } from '../helpers/settle';

/**
 * Task 7 of the tick breaker: the `Backlog tick` card on Runs › Settings (it left Settings › General in settings-by-product task 3) — `haltAfter` 1–10, and
 * since #378 the two tick caps `maxPlans` and `maxPrs`, each its own 1–10 Select, over `useTicks({ live: false })`. The card is rendered bare for everything
 * about the controls, and through `RunsSettings` / `SettingsView` only for the question that is about the page (on Runs › Settings, and on neither Settings
 * page).
 */

const AGENTS_STATUS: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: []
};

function payload(haltAfter: number, over: Partial<TicksPayload['config']> = {}): TicksPayload {
  return { config: { haltAfter, maxPlans: 3, maxPrs: 2, lowRiskAutoMerge: false, maxUsage: null, maxPoints: null, source: 'file', ...over }, projects: [] };
}

function respond(status: number, body: unknown): Promise<Response> {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as unknown as Response);
}

/** `GET /api/ticks` answers `get`; `POST /api/ticks/config` answers `post(body)`. Anything else is the agents status, which is all `SettingsView`'s other
 *  cards need to mount quietly. */
function stubFetch(opts: { get: TicksPayload | 'reject' | 'pending'; post?: (body: { haltAfter?: number; maxUsage?: number | null; maxPoints?: Points | null }) => { status: number; body: unknown } }): jest.Mock {
  const fn = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/ticks/config')) {
      const answer = (opts.post ?? ((b) => ({ status: 200, body: payload(b.haltAfter ?? 3) })))(JSON.parse(String(init?.body ?? '{}')));
      return respond(answer.status, answer.body);
    }
    if (url.endsWith('/api/ticks')) {
      if (opts.get === 'pending') return new Promise<Response>(() => {});
      return opts.get === 'reject' ? Promise.reject(new Error('ticks unreachable')) : respond(200, opts.get);
    }
    return respond(200, AGENTS_STATUS);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

const posts = (fn: jest.Mock) => fn.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

describe('TickGroup', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  it('titles the card Backlog tick, scoped to this machine, and shows the payload value', async () => {
    stubFetch({ get: payload(4) });
    render(<TickGroup />);

    const halt = await screen.findByLabelText('Halt after');
    await waitFor(() => expect(halt.textContent).toBe('4'));
    expect(document.querySelector('.ui-sheet-title')).toHaveTextContent('Backlog tick');
    expect(document.querySelector('.ui-pill-neutral')).toHaveTextContent('this machine');
    expect(screen.getByText('failures in a row')).toBeInTheDocument();
    expect(screen.getByText('A halted project stops ticking until reset on Runs › Ticks.')).toBeInTheDocument();
    // 1 through 10, nothing else: the bounds the server clamps to, so no press can be quietly corrected — the stepper stops at both ends.
    // The one textbox on the card is the usage cap's free field; the four ladders have none.
    expect(screen.getAllByRole('spinbutton').map((el) => el.getAttribute('aria-label'))).toEqual(['Five-hour usage cap value']);
    expect(screen.getByRole('button', { name: 'Increase Halt after' })).toBeEnabled();
  });

  it('posts {haltAfter: 4} once from `Increase Halt after` and shows the answer, not the press', async () => {
    // The server answers 6, not 4: the stepper must redraw from the POST's own answer.
    const fn = stubFetch({ get: payload(3), post: () => ({ status: 200, body: payload(6) }) });
    render(<TickGroup />);

    const halt = await screen.findByLabelText('Halt after');
    await waitFor(() => expect(halt.textContent).toBe('3'));
    await userEvent.click(screen.getByRole('button', { name: 'Increase Halt after' }));

    await waitFor(() => expect(screen.getByLabelText('Halt after').textContent).toBe('6'));
    expect(posts(fn)).toHaveLength(1);
    expect(posts(fn)[0][0]).toBe('/api/ticks/config');
    expect(JSON.parse(String((posts(fn)[0][1] as RequestInit).body))).toEqual({ haltAfter: 4 });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // #1024: the second press used to start from the last server answer too, so it repeated the first.
  it('two presses before the first answer move two rungs', async () => {
    const bodies: unknown[] = [];
    let answerFirst!: () => void;
    global.fetch = jest.fn((url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return respond(200, payload(3));
      const body = JSON.parse(String(init.body)) as { haltAfter: number };
      bodies.push(body);
      const answer = respond(200, payload(body.haltAfter));
      return bodies.length > 1 ? answer : new Promise<Response>((resolve) => (answerFirst = () => resolve(answer)));
    }) as unknown as typeof fetch;
    render(<TickGroup />);

    const plus = await screen.findByRole('button', { name: 'Increase Halt after' });
    await userEvent.click(plus);
    expect(screen.getByLabelText('Halt after').textContent).toBe('4');
    await userEvent.click(plus);
    expect(screen.getByLabelText('Halt after').textContent).toBe('5');
    expect(bodies).toEqual([{ haltAfter: 4 }]);

    answerFirst();
    await waitFor(() => expect(bodies).toEqual([{ haltAfter: 4 }, { haltAfter: 5 }]));
    await settle();
    expect(screen.getByLabelText('Halt after').textContent).toBe('5');
  });

  it('draws the two caps beside Halt after, each showing the payload value', async () => {
    stubFetch({ get: payload(3, { maxPlans: 4, maxPrs: 6 }) });
    render(<TickGroup />);

    const plans = await screen.findByLabelText('Plans awaiting review');
    await waitFor(() => expect(plans.textContent).toBe('4'));
    expect(screen.getByLabelText('Open execute PRs').textContent).toBe('6');
    // Each hint names the job flag that still wins over the setting.
    expect(screen.getByText('--max-plans')).toBeInTheDocument();
    expect(screen.getByText('--max-prs')).toBeInTheDocument();
    // The plans hint also says which plans the cap never counts: a groom of an issue a repo writer filed skips review (backlog-tick's own-item skip), so
    // a person reading "stops grooming once this many plans wait" is not left wondering why own plans pile past it. textContent, so the <code> vanishes.
    expect(screen.getByText('--max-plans').parentElement?.textContent).toBe(
      'A tick stops grooming once this many plans wait for review. A plan for an issue filed by a repo writer skips review and is not counted. A job’s --max-plans overrides it.',
    );
  });

  it('posts {maxPlans: 4} once — only the key that was picked — and shows the answer', async () => {
    const fn = stubFetch({ get: payload(3), post: () => ({ status: 200, body: payload(3, { maxPlans: 5 }) }) });
    render(<TickGroup />);

    const plans = await screen.findByLabelText('Plans awaiting review');
    await waitFor(() => expect(plans.textContent).toBe('3'));
    await userEvent.click(screen.getByRole('button', { name: 'Increase Plans awaiting review' }));

    await waitFor(() => expect(screen.getByLabelText('Plans awaiting review').textContent).toBe('5'));
    expect(posts(fn)).toHaveLength(1);
    expect(JSON.parse(String((posts(fn)[0][1] as RequestInit).body))).toEqual({ maxPlans: 4 });
  });

  it('posts {maxPrs: 3} from `Increase Open execute PRs`', async () => {
    const fn = stubFetch({ get: payload(3), post: () => ({ status: 200, body: payload(3, { maxPrs: 4 }) }) });
    render(<TickGroup />);

    const prs = await screen.findByLabelText('Open execute PRs');
    await waitFor(() => expect(prs.textContent).toBe('2'));
    await userEvent.click(screen.getByRole('button', { name: 'Increase Open execute PRs' }));

    await waitFor(() => expect(screen.getByLabelText('Open execute PRs').textContent).toBe('4'));
    expect(JSON.parse(String((posts(fn)[0][1] as RequestInit).body))).toEqual({ maxPrs: 3 });
  });

  it('draws the Auto-merge low-risk PRs row and posts exactly {lowRiskAutoMerge: true} when it is switched on', async () => {
    const fn = stubFetch({ get: payload(3), post: () => ({ status: 200, body: payload(3, { lowRiskAutoMerge: true }) }) });
    render(<TickGroup />);

    expect(await screen.findByText('Auto-merge low-risk PRs', { selector: '.set-name' })).toBeInTheDocument();
    expect(screen.getByText('ticked executes arm auto-merge and fix when the PR is docs-only, tests-only or a small patch')).toBeInTheDocument();
    const sw = await screen.findByRole('switch', { name: 'Auto-merge low-risk PRs' });
    expect(sw).not.toBeChecked();
    await userEvent.click(sw);

    await waitFor(() => expect(screen.getByRole('switch', { name: 'Auto-merge low-risk PRs' })).toBeChecked());
    expect(posts(fn)).toHaveLength(1);
    expect(JSON.parse(String((posts(fn)[0][1] as RequestInit).body))).toEqual({ lowRiskAutoMerge: true });
  });

  it('posts {lowRiskAutoMerge: false} when it is switched off', async () => {
    const fn = stubFetch({ get: payload(3, { lowRiskAutoMerge: true }), post: () => ({ status: 200, body: payload(3) }) });
    render(<TickGroup />);

    await userEvent.click(await screen.findByRole('switch', { name: 'Auto-merge low-risk PRs' }));
    await waitFor(() => expect(posts(fn)).toHaveLength(1));
    expect(JSON.parse(String((posts(fn)[0][1] as RequestInit).body))).toEqual({ lowRiskAutoMerge: false });
  });

  it('shows the refusal and keeps every old value on a 409', async () => {
    stubFetch({ get: payload(3), post: () => ({ status: 409, body: { error: 'tick.json unreadable' } }) });
    render(<TickGroup />);

    const halt = await screen.findByLabelText('Halt after');
    await waitFor(() => expect(halt.textContent).toBe('3'));
    await userEvent.click(screen.getByRole('button', { name: 'Increase Plans awaiting review' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved — tick.json unreadable. The values shown are the ones still on the server.');
    expect(['Halt after', 'Plans awaiting review', 'Open execute PRs'].map((l) => screen.getByLabelText(l).textContent)).toEqual(['3', '3', '2']);
  });

  it('disables every stepper and names the file when tick.json is unreadable', async () => {
    // The shape the server sends since fix round 1: `<path>: <reason>`.
    stubFetch({ get: payload(3, { source: 'unreadable', error: '/home/me/.backlog-manager/settings/tick.json: Unexpected token } in JSON at position 12' }) });
    render(<TickGroup />);

    await screen.findByLabelText('Halt after');
    // All three go together: the server refuses every write to an unreadable file, so no control may offer one — both buttons of each stepper are off.
    for (const l of ['Halt after', 'Plans awaiting review', 'Open execute PRs']) {
      expect(screen.getByRole('button', { name: `Increase ${l}` })).toBeDisabled();
      expect(screen.getByRole('button', { name: `Decrease ${l}` })).toBeDisabled();
    }
    expect(screen.getByRole('switch', { name: 'Auto-merge low-risk PRs' })).toBeDisabled();
    expect(
      screen.getByText('/home/me/.backlog-manager/settings/tick.json: Unexpected token } in JSON at position 12 — fix or remove the file by hand.')
    ).toBeInTheDocument();
    // The ordinary hint is replaced, not stacked beside it.
    expect(screen.queryByText(/A halted project stops ticking/)).toBeNull();
  });

  it('says it is unavailable, and draws no control, once the GET has failed', async () => {
    stubFetch({ get: 'reject' });
    render(<TickGroup />);

    expect(await screen.findByText(/Could not reach the tick settings — ticks unreachable/)).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  // #644: before the first GET settles the card has no answer AND no error, and that is loading, not a failure — every open of Runs › Settings on a slow
  // API used to read "Could not reach" until the answer landed.
  it('says Loading, with no "Could not reach" and no stepper, while the first GET is still out', async () => {
    stubFetch({ get: 'pending' });
    render(<TickGroup />);

    expect(await screen.findByText('Loading')).toBeInTheDocument();
    expect(screen.queryByText('Unavailable')).toBeNull();
    expect(screen.queryByText(/Could not reach/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Increase/ })).toBeNull();
  });
});

describe('TickGroup — Five-hour usage cap', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  /** The server's own rule for this key: an integer 1–100 or null, else a 400 — so a row that forgot to round or clamp draws the not-saved alert. */
  const strictPost = (b: { maxUsage?: number | null }) => {
    const v = b.maxUsage;
    if (v !== null && v !== undefined && (!Number.isInteger(v) || v < 1 || v > 100)) {
      return { status: 400, body: { error: 'maxUsage must be an integer 1–100 or null' } };
    }
    return { status: 200, body: payload(3, { maxUsage: v ?? null }) };
  };
  const body = (fn: jest.Mock, i = 0) => JSON.parse(String((posts(fn)[i][1] as RequestInit).body));
  const typeAndBlur = async (text: string) => {
    const field = await screen.findByLabelText('Five-hour usage cap value');
    await userEvent.clear(field);
    await userEvent.type(field, text);
    await userEvent.tab();
  };

  it('draws the row after Open execute PRs: switch off, field disabled showing 80, the exact hint', async () => {
    stubFetch({ get: payload(3) });
    render(<TickGroup />);

    await screen.findByRole('switch', { name: 'Five-hour usage cap' });
    const names = [...document.querySelectorAll('.set-name')].map((el) => el.textContent);
    expect(names.indexOf('Five-hour usage cap')).toBe(names.indexOf('Open execute PRs') + 1);
    expect(screen.getByRole('switch', { name: 'Five-hour usage cap' })).not.toBeChecked();
    const field = screen.getByLabelText('Five-hour usage cap value');
    expect(field).toBeDisabled();
    expect(field).toHaveValue(80);
    expect(screen.getByText('% used')).toBeInTheDocument();
    expect(screen.getByText('--max-usage').parentElement?.textContent).toBe(
      'A tick does no work while this machine’s five-hour window is at or over this much. Off, or no fresh reading, and ticks run. A job’s --max-usage overrides it.'
    );
  });

  it('posts {maxUsage: 80} when switched on, and {maxUsage: null} when switched off', async () => {
    const on = stubFetch({ get: payload(3), post: strictPost });
    render(<TickGroup />);
    await userEvent.click(await screen.findByRole('switch', { name: 'Five-hour usage cap' }));
    await waitFor(() => expect(posts(on)).toHaveLength(1));
    expect(body(on)).toEqual({ maxUsage: 80 });
    cleanup();

    const off = stubFetch({ get: payload(3, { maxUsage: 70 }), post: strictPost });
    render(<TickGroup />);
    const sw = await screen.findByRole('switch', { name: 'Five-hour usage cap' });
    expect(sw).toBeChecked();
    expect(screen.getByLabelText('Five-hour usage cap value')).toHaveValue(70);
    await userEvent.click(sw);
    await waitFor(() => expect(posts(off)).toHaveLength(1));
    expect(body(off)).toEqual({ maxUsage: null });
  });

  it.each([
    ['85', 85],
    ['150', 100],
    ['0', 1],
    ['79.5', 80]
  ])('typing %s posts {maxUsage: %d} and draws no not-saved alert', async (text, expected) => {
    const fn = stubFetch({ get: payload(3, { maxUsage: 70 }), post: strictPost });
    render(<TickGroup />);
    await typeAndBlur(text);

    await waitFor(() => expect(posts(fn)).toHaveLength(1));
    expect(body(fn)).toEqual({ maxUsage: expected });
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('posts nothing when the typed value is the one already held', async () => {
    const fn = stubFetch({ get: payload(3, { maxUsage: 70 }), post: strictPost });
    render(<TickGroup />);
    await typeAndBlur('70');
    await settle();

    expect(posts(fn)).toHaveLength(0);
  });

  it('disables the switch and the field when tick.json is unreadable', async () => {
    stubFetch({ get: payload(3, { source: 'unreadable', error: 'tick.json: bad' }) });
    render(<TickGroup />);

    expect(await screen.findByRole('switch', { name: 'Five-hour usage cap' })).toBeDisabled();
    expect(screen.getByLabelText('Five-hour usage cap value')).toBeDisabled();
  });
});

describe('TickGroup — Largest item to execute', () => {
  const ROW = 'Largest item to execute';
  const VALUE = 'Largest item to execute value';
  const echo = (b: { maxPoints?: Points | null }) => ({ status: 200, body: payload(3, { maxPoints: b.maxPoints ?? null }) });
  const sent = (fn: jest.Mock) => posts(fn).map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  const press = async (dir: 'Increase' | 'Decrease') => userEvent.click(await screen.findByRole('button', { name: `${dir} ${VALUE}` }));

  it('draws the row after Five-hour usage cap: switch off, stepper disabled showing 3, the exact hint', async () => {
    stubFetch({ get: payload(3) });
    render(<TickGroup />);

    const sw = await screen.findByRole('switch', { name: ROW });
    const names = [...document.querySelectorAll('.set-name')].map((el) => el.textContent);
    expect(names.indexOf(ROW)).toBe(names.indexOf('Five-hour usage cap') + 1);
    expect(sw).not.toBeChecked();
    expect(screen.getByLabelText(VALUE)).toHaveTextContent(/^3$/);
    expect(screen.getByText('points')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Increase ${VALUE}` })).toBeDisabled();
    expect(screen.getByRole('button', { name: `Decrease ${VALUE}` })).toBeDisabled();
    expect(screen.getByText('--max-points', { selector: 'code' }).parentElement?.textContent).toBe(
      'A tick executes only bugs and tasks scored at or below this many points, and skips those with no score. Grooming is not limited. A job’s --max-points overrides it.'
    );
  });

  it('posts {maxPoints: 3} when switched on and shows the answer, not the press', async () => {
    // The server answers 8, so a card that drew its own press would read 3.
    const fn = stubFetch({ get: payload(3), post: () => echo({ maxPoints: 8 }) });
    render(<TickGroup />);
    await userEvent.click(await screen.findByRole('switch', { name: ROW }));

    await waitFor(() => expect(screen.getByRole('switch', { name: ROW })).toBeChecked());
    expect(screen.getByLabelText(VALUE)).toHaveTextContent(/^8$/);
    expect(sent(fn)).toEqual([{ maxPoints: 3 }]);
  });

  it('posts {maxPoints: null} when switched off', async () => {
    const fn = stubFetch({ get: payload(3, { maxPoints: 5 }), post: echo });
    render(<TickGroup />);
    const sw = await screen.findByRole('switch', { name: ROW });
    expect(sw).toBeChecked();
    await userEvent.click(sw);

    await waitFor(() => expect(screen.getByRole('switch', { name: ROW })).not.toBeChecked());
    expect(sent(fn)).toEqual([{ maxPoints: null }]);
  });

  it.each([
    ['Increase', 8],
    ['Decrease', 3]
  ] as const)('%s from 5 posts the next score, %d', async (dir, next) => {
    const fn = stubFetch({ get: payload(3, { maxPoints: 5 }), post: echo });
    render(<TickGroup />);
    await press(dir);

    await waitFor(() => expect(screen.getByLabelText(VALUE)).toHaveTextContent(new RegExp(`^${next}$`)));
    expect(sent(fn)).toEqual([{ maxPoints: next }]);
  });

  it.each([
    [13, 'Increase', 'Decrease'],
    [1, 'Decrease', 'Increase']
  ] as const)('stops at %d', async (maxPoints, stopped, open) => {
    stubFetch({ get: payload(3, { maxPoints }) });
    render(<TickGroup />);

    expect(await screen.findByRole('button', { name: `${stopped} ${VALUE}` })).toBeDisabled();
    expect(screen.getByRole('button', { name: `${open} ${VALUE}` })).toBeEnabled();
  });

  it('disables the switch and the stepper when tick.json is unreadable', async () => {
    stubFetch({ get: payload(3, { source: 'unreadable', error: 'tick.json: bad' }) });
    render(<TickGroup />);

    expect(await screen.findByRole('switch', { name: ROW })).toBeDisabled();
    expect(screen.getByRole('button', { name: `Increase ${VALUE}` })).toBeDisabled();
    expect(screen.getByRole('button', { name: `Decrease ${VALUE}` })).toBeDisabled();
  });
});

describe('the Backlog tick card, by page', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  async function renderView(scope: 'general' | 'dashboards') {
    if (scope === 'dashboards') localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ settingsScope: 'dashboards' }));
    render(
      <SettingsProvider>
        <TrackersProvider>
          <NoGitlab><SettingsView /></NoGitlab>
        </TrackersProvider>
      </SettingsProvider>
    );
    await settle();
  }

  const titles = () => [...document.querySelectorAll('.set-group .ui-sheet-title')].map((el) => el.textContent);

  it('is on Runs › Settings, under the orchestrator card in the left column', async () => {
    stubFetch({ get: payload(3) });
    render(
      <SettingsProvider>
        <TrackersProvider>
          <NoGitlab><RunsSettings onOpenWatchdog={() => undefined} /></NoGitlab>
        </TrackersProvider>
      </SettingsProvider>
    );
    await settle();
    await screen.findByLabelText('Halt after');

    expect(titles()).toContain('Backlog tick');
    expect(titles().indexOf('Backlog tick')).toBe(titles().indexOf('Orchestrator') + 1);
  });

  it('is not on General, and General never asks for ticks', async () => {
    const fn = stubFetch({ get: payload(3) });
    await renderView('general');

    expect(titles()).not.toContain('Backlog tick');
    expect(screen.queryByRole('combobox', { name: 'Halt after' })).toBeNull();
    expect(fn.mock.calls.some(([url]) => String(url).endsWith('/api/ticks'))).toBe(false);
  });

  it('is not on Dashboards, and Dashboards never asks for ticks', async () => {
    const fn = stubFetch({ get: payload(3) });
    await renderView('dashboards');

    expect(titles()).not.toContain('Backlog tick');
    expect(screen.queryByRole('combobox', { name: 'Halt after' })).toBeNull();
    expect(fn.mock.calls.some(([url]) => String(url).endsWith('/api/ticks'))).toBe(false);
  });
});
