/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import '@testing-library/jest-dom';

import { ResolveParkedBlock } from '../../client/src/components/runs/ResolveParkedBlock';
import { RESOLVE_PARKED_LIVE_POLL_MS, RESOLVE_PARKED_POLL_MS, useResolveParked } from '../../client/src/hooks/useResolveParked';
import { fetchResolveParked } from '../../client/src/lib/resolve-parked-api';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { SETTINGS_STORAGE_KEY } from '../../client/src/lib/settings';
import type { ResolveParkedItem, ResolveParkedPayload, ResolveParkedRun } from '../../shared/types';
import { expectAbortReachesFetch } from '../helpers/abort-reaches-fetch';

/**
 * The parked block with the hook that feeds it, over a stubbed `fetch`: what it draws, what a press sends, and how often it asks. The words themselves are
 * `resolve-parked.test.ts`'s; where the block sits in the run detail, and the row's marker, are `run-detail.test.tsx`'s and `runs-view.test.tsx`'s.
 */

const READ = '/api/agents/resolve-parked';
const PRESS = '/api/agents/dispatch-resolve-parked';
const RUN = 'run-20261223-134153';
const PR = { number: 331, url: 'https://github.com/futin/web/pull/331' };
const OPEN = { canResume: true, blockedReason: null };

function item(id: string, over: Partial<ResolveParkedItem> = {}): ResolveParkedItem {
  return {
    id,
    title: `Item ${id}`,
    reason: `reason ${id}`,
    hint: 'will look into it',
    issue: 'open',
    pr: null,
    counts: true,
    state: null,
    note: null,
    loop: null,
    loops: null,
    ...over
  };
}

function run(items: ResolveParkedItem[], over: Partial<ResolveParkedRun> = {}): ResolveParkedRun {
  return { project: '/abs/web', runId: RUN, live: null, questions: 0, items, ...over };
}

const res = (status: number, body: unknown): Response => ({ ok: status < 300, status, json: () => Promise.resolve(body) }) as Response;

const realFetch = global.fetch;
let answer: () => Promise<Response>;
let press: () => Promise<Response>;
let reads: number;
let presses: unknown[];

const answers = (...runs: ResolveParkedRun[]): void => {
  answer = () => Promise.resolve(res(200, { runs } satisfies ResolveParkedPayload));
};

beforeEach(() => {
  reads = 0;
  presses = [];
  answers();
  press = () => Promise.resolve(res(200, { sessionId: 's-1' }));
  global.fetch = ((url: string, init?: RequestInit) => {
    if (url === PRESS && init?.method === 'POST') {
      presses.push(JSON.parse(String(init.body)));
      return press();
    }
    if (url === READ && init?.method === undefined) {
      reads += 1;
      return answer();
    }
    throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${url}`);
  }) as typeof fetch;
  localStorage.clear();
});
afterEach(() => {
  jest.useRealTimers();
  global.fetch = realFetch;
});

/** The block over the real hook, as the Runs page mounts it. */
function Page({ gate }: { gate: { canResume: boolean; blockedReason: string | null } }) {
  const { runs, resolve } = useResolveParked();
  return runs[0] === undefined ? null : <ResolveParkedBlock run={runs[0]} gate={gate} onResolve={resolve} />;
}

async function show(value: ResolveParkedRun, gate = OPEN as { canResume: boolean; blockedReason: string | null }): Promise<HTMLElement> {
  answers(value);
  render(
    <SettingsProvider>
      <Page gate={gate} />
    </SettingsProvider>
  );
  return screen.findByTestId('resolve-parked');
}
const button = (): HTMLElement => screen.getByRole('button', { name: 'Resolve parked' });

describe('what it draws', () => {
  it('names every item in the run’s own order: id, title, reason and what would happen first', async () => {
    const block = await show(run([item('863', { hint: 'more fix loops, or open the pull request with the findings' }), item('851', { reason: null }), item('852')]));
    const rows = within(block).getAllByRole('listitem');
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual(['resolve-parked-863', 'resolve-parked-851', 'resolve-parked-852']);
    expect(rows[0]).toHaveTextContent('863');
    expect(rows[0]).toHaveTextContent('Item 863');
    expect(rows[0]).toHaveTextContent('reason 863');
    expect(rows[0]).toHaveTextContent('more fix loops, or open the pull request with the findings');
    // No reason: the line is absent, not an empty one that still takes its height.
    expect(rows[0].querySelector('.parked-row-reason')).not.toBeNull();
    expect(rows[1].querySelector('.parked-row-reason')).toBeNull();
    expect(block).toHaveTextContent('3 parked items');
    expect(block).toHaveTextContent('worktrees kept, nothing merged · each one becomes its own PR');
  });

  it('shows markup in a reason as text, and a very long one whole in its title', async () => {
    const long = 'x'.repeat(2000);
    await show(run([item('1', { reason: 'broken by <b>x</b>' }), item('2', { reason: long })]));
    const markup = screen.getByTestId('resolve-parked-1');
    expect(markup).toHaveTextContent('broken by <b>x</b>');
    expect(markup.querySelector('b')).toBeNull();
    expect(screen.getByTestId('resolve-parked-2').querySelector('.parked-row-reason')).toHaveAttribute('title', long);
  });

  it('clamps the reason in the stylesheet, so no reason can push the next item off the screen', () => {
    const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8');
    expect(/\.parked-row-reason\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/-webkit-line-clamp:\s*\d/);
  });

  it('puts each item’s pill in the hint’s place, with the pull request linked beside it', async () => {
    await show(
      run([item('1', { state: 'working', loop: 3, loops: 4 }), item('2', { state: 'pr-open', counts: false, pr: PR }), item('3', { state: 'checking' })], {
        live: { sessionId: 's-1' }
      })
    );
    expect(screen.getByTestId('resolve-parked-1').querySelector('.ui-pill-live')).toHaveTextContent('fix loop 3 of 4');
    expect(screen.getByTestId('resolve-parked-1')).not.toHaveTextContent('will look into it');
    const done = screen.getByTestId('resolve-parked-2');
    expect(done.querySelector('.ui-pill-done')).toHaveTextContent('PR open');
    const link = within(done).getByRole('link', { name: '#331' });
    expect(link).toHaveAttribute('href', PR.url);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('draws no link for an address that is no pull request', async () => {
    const block = await show(run([item('1', { state: 'pr-open', counts: false, pr: { number: 1, url: 'javascript:alert(1)' } }), item('2')]));
    expect(within(block).queryByRole('link')).toBeNull();
    expect(block).toHaveTextContent('PR open');
  });
});

describe('the press', () => {
  it('sends the project and the run once however often it is clicked, and is disabled until the session is known', async () => {
    let land: (r: Response) => void = () => {};
    press = () => new Promise((resolve) => (land = resolve));
    await show(run([item('1')]));
    const chip = button();
    fireEvent.click(chip);
    fireEvent.click(chip);
    expect(presses).toEqual([{ project: '/abs/web', runId: RUN }]);
    expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled();

    // The answer alone does not bring the old button back: the page is read again first, and that read is what names the session.
    answers(run([item('1', { state: 'checking' })], { live: { sessionId: 's-1' } }));
    await act(async () => land(res(200, { sessionId: 's-1' })));
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('link', { name: 'Open session' })).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it('says a refusal in the block and gives the button back', async () => {
    press = () => Promise.resolve(res(409, { error: 'an orchestrator run is live in this project' }));
    const block = await show(run([item('1')]));
    await act(async () => void fireEvent.click(button()));
    expect(within(block).getByRole('alert')).toHaveTextContent('an orchestrator run is live in this project');
    expect(button()).toBeEnabled();
    await act(async () => void fireEvent.click(button()));
    expect(presses).toHaveLength(2);
  });

  it('reads the page again after a start whose outcome nobody knows, because the session may be up', async () => {
    press = () => Promise.resolve(res(502, { error: 'the dashboard did not answer — the session may have started' }));
    const block = await show(run([item('1')]));
    answers(run([item('1')], { live: { sessionId: null } }));
    await act(async () => void fireEvent.click(button()));
    expect(within(block).getByRole('alert')).toHaveTextContent('the session may have started');
    expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled();
    expect(block).toHaveTextContent('Resolving 1 parked item');
  });

  it('is off with the gate’s own reason as its title, and says nothing to the server', async () => {
    const reason = 'the dashboard does not list /abs/web';
    await show(run([item('1')]), { canResume: true, blockedReason: reason });
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveAttribute('title', reason);
    fireEvent.click(button());
    expect(presses).toEqual([]);
  });

  it('is not drawn while the dashboard cannot start anything for anyone; the items still are', async () => {
    const block = await show(run([item('1')]), { canResume: false, blockedReason: null });
    expect(within(block).queryByRole('button')).toBeNull();
    expect(block).toHaveTextContent('Item 1');
  });
});

describe('the session', () => {
  const LIVE = run([item('1', { state: 'checking' })], { live: { sessionId: 'a&b #1' } });

  it('opens on the device’s own dashboard address, in a new tab', async () => {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ linkBase: 'https://laptop.tail.example' }));
    // With the gate closed too: reading a session that is already up starts nothing.
    await show(LIVE, { canResume: false, blockedReason: null });
    const link = screen.getByRole('link', { name: 'Open session' });
    expect(link).toHaveAttribute('href', 'https://laptop.tail.example/?session=a%26b%20%231');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noreferrer'));
  });
});

describe('how often it asks', () => {
  const tick = (ms: number): Promise<void> => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
  beforeEach(() => jest.useFakeTimers());

  it('once a minute while no session is live, and every five seconds while one is', async () => {
    expect([RESOLVE_PARKED_POLL_MS, RESOLVE_PARKED_LIVE_POLL_MS]).toEqual([60_000, 5_000]);
    answers(run([item('1')]));
    const { result, unmount } = renderHook(() => useResolveParked());
    await tick(0);
    expect(reads).toBe(1);
    await tick(59_000);
    expect(reads).toBe(1);

    answers(run([item('1', { state: 'checking' })], { live: { sessionId: 's-1' } }), run([item('2')], { project: '/abs/api' }));
    await tick(1_000);
    expect(reads).toBe(2);
    expect(result.current.runs).toHaveLength(2);
    await tick(5_000);
    expect(reads).toBe(3);

    answers(run([item('1')]));
    await tick(5_000);
    expect(reads).toBe(4);
    await tick(59_000);
    expect(reads).toBe(4);

    unmount();
    await tick(120_000);
    expect(reads).toBe(4);
  });

  it('keeps the last answer when a read fails or answers nonsense', async () => {
    answers(run([item('1')]));
    const { result } = renderHook(() => useResolveParked());
    await tick(0);
    answer = () => Promise.resolve(res(503, { error: 'the registry cannot be read' }));
    await tick(60_000);
    answer = () => Promise.resolve(res(200, { nothing: true }));
    await tick(60_000);
    answer = () => Promise.reject(new TypeError('Failed to fetch'));
    await tick(60_000);
    expect(reads).toBe(4);
    expect(result.current.runs).toEqual([run([item('1')])]);
  });

  it('hands the poll’s deadline to the request', async () => {
    jest.useRealTimers();
    await expectAbortReachesFetch(fetchResolveParked, READ);
  });
});
