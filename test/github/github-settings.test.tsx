/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { PullRequestsProvider } from '../../client/src/hooks/PullRequestsContext';
import GithubSettingsView from '../../client/src/components/github/GithubSettingsView';
import { TrackersProvider } from '../../client/src/hooks/TrackersContext';
import { SYNC_INTERVALS } from '../../shared/types';
import type { PrRepoView, PullRequestsPayload, SyncInterval, TrackerProjectRow, TrackersPayload } from '../../shared/types';

/**
 * GitHub › Settings (source-sections spec, "Parts of the how"): each registered github project's sync picker, moved here off Settings' old
 * Trackers card (#17, spec §9 of the sync-interval design). What it must never do is show a value the server did not answer — the pill follows the
 * refetch, a refusal leaves the old value selected and says why in the row — and two checkouts of one repo are one setting.
 *
 * Mounted under the real `TrackersProvider`, so the refetch after a POST is the shell's own `useTrackers` read, not a stand-in.
 */

function row(over: Partial<TrackerProjectRow> = {}): TrackerProjectRow {
  return {
    name: 'alpha',
    path: '/abs/alpha',
    source: 'github',
    repo: 'futin/x',
    polledAt: new Date(Date.now() - 5_000).toISOString(),
    access: 'ok',
    detail: null,
    interval: '1m',
    connect: null,
    syncing: false,
    ...over
  };
}

const files = row({ name: 'beta', path: '/abs/beta', source: 'files', repo: null, polledAt: null, access: null, interval: null, connect: 'connect beta' });

let rows: TrackerProjectRow[];
let prs: PullRequestsPayload;
let posts: { body: unknown; contentType: string | undefined }[];
let answerPost: (body: { repo: string; interval: SyncInterval }) => { status: number; body: unknown };

function stubFetch(): void {
  posts = [];
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/trackers/sync') {
      const body = JSON.parse(String(init?.body)) as { repo: string; interval: SyncInterval };
      posts.push({ body, contentType: (init?.headers as Record<string, string> | undefined)?.['content-type'] });
      const res = answerPost(body);
      return Promise.resolve({ ok: res.status < 300, status: res.status, json: () => Promise.resolve(res.body) } as Response);
    }
    if (url === '/api/prs') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(prs) } as Response);
    const payload: TrackersPayload = {
      platforms: [{ kind: 'github', hasToken: true, login: 'futin', limit: 5000, remaining: 4930, reset: null }],
      projects: rows
    };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) } as Response);
  }) as jest.Mock;
}

/** The server's own behaviour, in miniature: one key per repo, every row on that repo answering the new value. */
function serverWrites(): void {
  answerPost = ({ repo, interval }) => {
    rows = rows.map((r) => (r.repo === repo ? { ...r, interval } : r));
    return { status: 200, body: rows.find((r) => r.repo === repo) };
  };
}

async function renderPage(waitFor_ = 'alpha'): Promise<void> {
  stubFetch();
  render(
    <TrackersProvider>
      <PullRequestsProvider>
        <GithubSettingsView />
      </PullRequestsProvider>
    </TrackersProvider>
  );
  await waitFor(() => expect(screen.getByText(waitFor_)).toBeInTheDocument());
}

const rowOf = (name: string): HTMLElement => screen.getByText(name).closest('.set-row') as HTMLElement;
const pillOf = (name: string): HTMLElement => within(rowOf(name)).getByRole('group', { name: 'Sync interval' });
const selected = (name: string): string | null => within(pillOf(name)).getByRole('button', { pressed: true }).textContent;
const hintOf = (name: string): string | null => rowOf(name).querySelector('.set-hint')?.textContent ?? null;

function prRepo(repo: string, over: Partial<PrRepoView> = {}): PrRepoView {
  return {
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
    checksDetail: null,
    ...over
  };
}

beforeEach(() => {
  rows = [row(), files];
  prs = { token: true, repos: [prRepo('futin/x')] };
  serverWrites();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GitHub › Settings: the sync card', () => {
  it('draws one row per github project — its name, its repo as the hint — and none for a files project', async () => {
    await renderPage();

    expect(hintOf('alpha')).toBe('futin/x');
    // A files project has no sync to set: it has no row here at all (its connect command is the Sources card's).
    expect(screen.queryByText('beta')).toBeNull();
    expect(screen.queryByText('connect beta')).toBeNull();
    // The card's own landmark and scope: everything on it is this machine's.
    const card = rowOf('alpha').closest('.set-group') as HTMLElement;
    expect(within(card).getByText('Sync')).toHaveClass('ui-sheet-title');
    expect(within(card).getByText('this machine')).toBeInTheDocument();
  });

  it('draws the four intervals with the repo’s interval selected', async () => {
    await renderPage();

    const labels = within(pillOf('alpha'))
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(labels).toEqual(['15s', '1m', '5m', 'off']);
    // The pin: the options ARE the shared constant's keys, never a second list.
    expect(labels).toEqual(Object.keys(SYNC_INTERVALS));
    expect(selected('alpha')).toBe('1m');
  });

  it('posts the choice as JSON and then shows the value the refetch answered', async () => {
    await renderPage();

    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: 'off' }));

    expect(posts).toEqual([{ body: { repo: 'futin/x', interval: 'off' }, contentType: 'application/json' }]);
    await waitFor(() => expect(selected('alpha')).toBe('off'));
  });

  it('never shows an optimistic value: a server that answered 200 but kept 1m still reads 1m', async () => {
    answerPost = () => ({ status: 200, body: rows[0] });
    await renderPage();

    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: '5m' }));

    await waitFor(() => expect(posts).toHaveLength(1));
    await waitFor(() => expect((global.fetch as jest.Mock).mock.calls.filter(([u]) => u === '/api/trackers').length).toBeGreaterThanOrEqual(2));
    expect(selected('alpha')).toBe('1m');
  });

  // #884: the pill came back at the POST's answer, still showing the old value, so a pick of that old value in the gap was dropped as "no change".
  it('shows the saved value, disabled, between the POST’s answer and the refetch', async () => {
    await renderPage();
    const base = global.fetch as jest.Mock;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/trackers' ? held.then(() => base(input, init)) : base(input, init)
    ) as jest.Mock;

    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: '5m' }));
    await waitFor(() => expect(selected('alpha')).toBe('5m'));
    for (const b of within(pillOf('alpha')).getAllByRole('button')) expect(b).toBeDisabled();

    release();
    await waitFor(() => expect(within(pillOf('alpha')).getByRole('button', { name: '1m' })).toBeEnabled());
    expect(selected('alpha')).toBe('5m');
  });

  it('keeps the saved value when the refetch fails, so picking the old one sends a request', async () => {
    rows = [row(), row({ name: 'gamma', path: '/abs/gamma', repo: 'futin/y' }), files];
    await renderPage();
    const base = global.fetch as jest.Mock;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/trackers' ? Promise.reject(new Error('down')) : base(input, init)
    ) as jest.Mock;

    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: '5m' }));
    await waitFor(() => expect(within(pillOf('alpha')).getByRole('button', { name: '1m' })).toBeEnabled());
    expect(selected('alpha')).toBe('5m');
    // The saved value goes into this repo's rows and no other's.
    expect(selected('gamma')).toBe('1m');
    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: '1m' }));
    await waitFor(() => expect(posts.map((p) => p.body)).toEqual([{ repo: 'futin/x', interval: '5m' }, { repo: 'futin/x', interval: '1m' }]));
  });

  // The write may have landed with nothing left to say so: the pill still reads the old value, and picking it must reach the server.
  it('sends the drawn value too when the last write never answered and the refetch failed', async () => {
    await renderPage();
    const base = global.fetch as jest.Mock;
    let dead = true;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => (dead ? Promise.reject(new Error('down')) : base(input, init))) as jest.Mock;
    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: '5m' }));
    await within(rowOf('alpha')).findByText('the server did not answer — the change may or may not be saved');
    await waitFor(() => expect(within(pillOf('alpha')).getByRole('button', { name: '1m' })).toBeEnabled());
    expect(selected('alpha')).toBe('1m');

    dead = false;
    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: '1m' }));
    await waitFor(() => expect(posts.map((p) => p.body)).toEqual([{ repo: 'futin/x', interval: '1m' }]));
    await waitFor(() => expect(hintOf('alpha')).toBe('futin/x'));
  });

  it('leaves the old value selected on a 409 and shows the refusal in place of the repo hint', async () => {
    answerPost = () => ({ status: 409, body: { error: 'sync cannot be turned off while a run is running in guide-manager (run r1)' } });
    await renderPage();

    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: 'off' }));

    expect(await within(rowOf('alpha')).findByText('sync cannot be turned off while a run is running in guide-manager (run r1)')).toBeInTheDocument();
    expect(hintOf('alpha')).toBe('sync cannot be turned off while a run is running in guide-manager (run r1)');
    expect(selected('alpha')).toBe('1m');
  });

  // Final review M6: clearing the refusal on ANY successful read let a scheduled poll or a focus refetch wipe it within a second of appearing — and a refused
  // pick does not move the pill, so the hint is the only sign the click was answered at all.
  it('keeps the refusal through an unrelated read, and clears it — back to the repo — on the next pick for that repo', async () => {
    answerPost = () => ({ status: 409, body: { error: 'sync cannot be turned off while a run is running in guide-manager (run r1)' } });
    await renderPage();
    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: 'off' }));
    await within(rowOf('alpha')).findByText(/sync cannot be turned off/);

    const reads = (): number => (global.fetch as jest.Mock).mock.calls.filter(([u]) => u === '/api/trackers').length;
    const before = reads();
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(reads()).toBe(before + 1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(within(rowOf('alpha')).getByText(/sync cannot be turned off/)).toBeInTheDocument();

    serverWrites();
    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: '5m' }));
    await waitFor(() => expect(selected('alpha')).toBe('5m'));
    expect(within(rowOf('alpha')).queryByText(/sync cannot be turned off/)).toBeNull();
    expect(hintOf('alpha')).toBe('futin/x');
  });

  it('moves every row on the repo together, since the repo is the setting (Review Focus 3)', async () => {
    rows = [row(), row({ name: 'alpha-twin', path: '/abs/alpha-twin' }), files];
    await renderPage();

    expect(hintOf('alpha-twin')).toBe('futin/x');
    await userEvent.click(within(pillOf('alpha')).getByRole('button', { name: '15s' }));

    await waitFor(() => expect(selected('alpha')).toBe('15s'));
    expect(selected('alpha-twin')).toBe('15s');
  });

  it('says `nothing registered yet` with no github project — the page is reachable only while the section is held', async () => {
    rows = [files];
    await renderPage('nothing registered yet');
    expect(screen.queryByRole('group', { name: 'Sync interval' })).toBeNull();
  });

  it('says `checking…` before the first answer', async () => {
    global.fetch = jest.fn(() => new Promise(() => {})) as jest.Mock;
    render(
      <TrackersProvider>
        <PullRequestsProvider>
          <GithubSettingsView />
        </PullRequestsProvider>
      </TrackersProvider>
    );
    expect(screen.getByText('checking…')).toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
  });
});

/**
 * The `Access` card (PRs-layouts spec, "GitHub › Settings › Access"): the repos GitHub PRs hides because the token cannot read them, with the error GitHub
 * gave and the fix. It reads `usePullRequestsContext` — the shell's one PR read — so it draws nothing until that answers and nothing when every repo reads.
 */
describe('GitHub › Settings: the Access card', () => {
  const card = (): HTMLElement => screen.getByText('Access').closest('.set-group') as HTMLElement;

  it('draws no Access card while every repo reads', async () => {
    await renderPage();
    await waitFor(() => expect((global.fetch as jest.Mock).mock.calls.some(([u]) => u === '/api/prs')).toBe(true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText('Access')).toBeNull();
  });

  it('lists exactly the repos the token cannot read, with GitHub’s detail, a count pill and the readable count', async () => {
    prs = {
      token: true,
      repos: [
        prRepo('futin/x'),
        prRepo('futin/z', { access: 'forbidden', detail: 'Resource not accessible by personal access token' }),
        prRepo('futin/w', { access: 'not-found', detail: 'Could not resolve to a Repository with the name futin/w' })
      ]
    };
    await renderPage();
    await waitFor(() => expect(screen.getByText('Access')).toBeInTheDocument());

    const c = card();
    expect(within(c).getByText('2 without access')).toHaveClass('ui-pill-bad');
    expect(within(c).getByText('this machine')).toBeInTheDocument();
    const z = within(c).getByText('futin/z').closest('.set-row') as HTMLElement;
    expect(within(z).getByText('Resource not accessible by personal access token')).toHaveClass('set-error');
    const w = within(c).getByText('futin/w').closest('.set-row') as HTMLElement;
    expect(within(w).getByText('Could not resolve to a Repository with the name futin/w')).toHaveClass('set-error');
    // A readable repo is not listed, only counted.
    expect(within(c).queryByText('futin/x')).toBeNull();
    expect(within(c).getByText('1 repo readable.')).toBeInTheDocument();
  });

  it('names the fix — repository access, all four permissions and BM_GITHUB_TOKEN — and never a token value', async () => {
    prs = { token: true, repos: [prRepo('futin/z', { access: 'forbidden', detail: 'nope' })] };
    await renderPage();
    await waitFor(() => expect(screen.getByText('Access')).toBeInTheDocument());

    const text = card().textContent ?? '';
    expect(text).toContain('BM_GITHUB_TOKEN');
    expect(text).toContain('Pull requests: Read and write');
    expect(text).toContain('Contents: Read and write');
    // A private repo's checks need their own permissions (the lookout case, 2026-11-02). A note that named two of the four sent a person to fix the wrong
    // thing — and one that named `Checks` sent them looking for a permission no fine-grained token offers (2026-12-04): the board reads Actions instead.
    expect(text).toContain('Actions: Read-only');
    expect(text).toContain('Commit statuses: Read-only');
    expect(text).not.toContain('Checks: Read-only');
    expect(text).toMatch(/repository access/i);
    expect(text).not.toMatch(/gh[pousr]_[A-Za-z0-9]{10,}|github_pat_/);
  });

  it('lists a repo whose checks the token may not read under its own row, and draws the card for that alone', async () => {
    prs = { token: true, repos: [prRepo('futin/x'), prRepo('futin/y', { checksDetail: 'Resource not accessible by personal access token' })] };
    await renderPage();
    await waitFor(() => expect(screen.getByText('Access')).toBeInTheDocument());

    const c = card();
    // Readable, so not "without access": the pill says what is actually missing.
    expect(within(c).queryByText(/without access/)).toBeNull();
    expect(within(c).getByText('1 without checks')).toHaveClass('ui-pill-warn');
    const y = within(c).getByText('futin/y').closest('.set-row') as HTMLElement;
    expect(within(y).getByText('Resource not accessible by personal access token')).toHaveClass('set-error');
    expect(within(c).queryByText('futin/x')).toBeNull();
    // Both repos read; a refused rollup does not make a repo unreadable.
    expect(within(c).getByText('2 repos readable.')).toBeInTheDocument();
    expect(c.textContent).toContain('Actions: Read-only');
  });

  it('a repo without access and one without checks each sit under their own row, with both pills', async () => {
    prs = {
      token: true,
      repos: [prRepo('futin/z', { access: 'forbidden', detail: 'nope' }), prRepo('futin/y', { checksDetail: 'Resource not accessible by personal access token' })]
    };
    await renderPage();
    await waitFor(() => expect(screen.getByText('Access')).toBeInTheDocument());

    const c = card();
    expect(within(c).getByText('1 without access')).toHaveClass('ui-pill-bad');
    expect(within(c).getByText('1 without checks')).toHaveClass('ui-pill-warn');
    expect(within(c).getByText('Not readable')).toBeInTheDocument();
    expect(within(c).getByText('Checks not readable')).toBeInTheDocument();
    const z = within(c).getByText('futin/z').closest('.set-row') as HTMLElement;
    expect(within(z).getByText('nope')).toHaveClass('set-error');
    const y = within(c).getByText('futin/y').closest('.set-row') as HTMLElement;
    expect(within(y).getByText('Resource not accessible by personal access token')).toHaveClass('set-error');
    // z is hidden from the PRs page, y is on it: one readable.
    expect(within(c).getByText('1 repo readable.')).toBeInTheDocument();
  });


  it('draws no card with no token, even when repos say forbidden', async () => {
    prs = { token: false, repos: [prRepo('futin/z', { access: 'forbidden', detail: 'nope' })] };
    await renderPage();
    await waitFor(() => expect((global.fetch as jest.Mock).mock.calls.some(([u]) => u === '/api/prs')).toBe(true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText('Access')).toBeNull();
  });
});
