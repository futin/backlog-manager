/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import GithubSettingsView from '../../client/src/components/github/GithubSettingsView';
import { PrMergeGroup } from '../../client/src/components/github/PrMergeGroup';
import { PullRequestsProvider } from '../../client/src/hooks/PullRequestsContext';
import { TrackersProvider } from '../../client/src/hooks/TrackersContext';
import { PR_MERGE_DEFAULTS } from '../../shared/types';
import type { PrMergeConfigPatch, PrMergePayload, PrMergeSettings } from '../../shared/types';
import { settle } from '../helpers/settle';

/** GitHub › Settings' `PR merge rules` card: rules an unattended script follows, and nothing that starts a run or sets a schedule. */

const ON: PrMergeSettings = { ...PR_MERGE_DEFAULTS, enabled: true, repos: ['acme/web', 'acme/api'], source: 'file' };
const FILE_ERROR = '/tmp/x/pr-merge.json: Unexpected token';

let config: PrMergeSettings;
let registered: string[];
let posts: PrMergeConfigPatch[];
let failRead: boolean;
let hangRead: boolean;
let failRepos: boolean;
let refusal: string | null;
/** Set to hold every POST open: each call parks its release here, and the server takes the patch only then. */
let heldPosts: (() => void)[] | null;
/** Answer a POST with a 500, after which nobody knows whether it landed. */
let lostPost: boolean;

const payload = (): PrMergePayload => ({
  config,
  lastRun: null,
  scheduled: null,
  newest: null,
  unseen: { total: 0, needsPerson: 0 },
  error: null
});

const answer = (status: number, body: unknown) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) } as Response);

beforeEach(() => {
  config = ON;
  registered = ['acme/web', 'acme/api', 'futin/backlog-manager'];
  posts = [];
  failRead = false;
  hangRead = false;
  failRepos = false;
  refusal = null;
  heldPosts = null;
  lostPost = false;
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/pr-merge/config') {
      const patch = JSON.parse(String(init?.body)) as PrMergeConfigPatch;
      posts.push(patch);
      if (refusal !== null) return answer(400, { error: refusal });
      if (lostPost) return answer(500, { error: 'boom' });
      const take = () => {
        config = { ...config, ...patch };
        return answer(200, payload());
      };
      const holding = heldPosts;
      if (holding !== null) return new Promise<Response>((resolve) => holding.push(() => resolve(take())));
      return take();
    }
    if (url === '/api/pr-merge/repos') return failRepos ? answer(503, { error: 'registry unreadable' }) : answer(200, { repos: registered });
    if (url === '/api/pr-merge') {
      if (hangRead) return new Promise<Response>(() => {});
      return failRead ? answer(500, { error: 'boom' }) : answer(200, payload());
    }
    if (url === '/api/prs') return answer(200, { token: true, repos: [] });
    return answer(200, { platforms: [], projects: [] });
  }) as jest.Mock;
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function renderCard(): Promise<void> {
  render(<PrMergeGroup />);
  await settle();
}

const card = (): HTMLElement => screen.getByRole('heading', { name: 'PR merge rules' }).closest('section') as HTMLElement;
const names = (): (string | null)[] => [...card().querySelectorAll('.set-name')].map((n) => n.textContent);
const hints = (): (string | null)[] => [...card().querySelectorAll('.set-hint')].map((n) => n.textContent);
const chips = (): string[] =>
  [...card().querySelectorAll('.set-plugins button')].map((b) => `${b.textContent} ${b.getAttribute('aria-pressed')}`);
const press = async (name: string): Promise<void> => {
  await userEvent.click(screen.getByRole('button', { name }));
};
const valueOf = (label: string): string | null => within(card()).getByLabelText(label).textContent;

const ALL_ROWS = ['Allow merging', 'Repos', 'Merge without CI', 'Wait after a push', 'Notify at', 'Notify after'];
const ALLOW_HINT =
  'These rules do not start anything. A run of pr-merge, from a scheduled job or by hand, follows them. While this is off, a run changes nothing.';

describe('the PR merge rules card', () => {
  it('off draws the switch row alone, and reads no repos', async () => {
    config = { ...ON, enabled: false };
    await renderCard();

    expect(names()).toEqual(['Allow merging']);
    expect(hints()).toEqual([ALLOW_HINT]);
    expect(screen.getByRole('switch', { name: 'Allow merging' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryAllByRole('button')).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalledWith('/api/pr-merge/repos', expect.anything());
    expect(within(card()).getByText('this machine')).toBeInTheDocument();
  });

  it('on draws the six rows in order with their copy', async () => {
    await renderCard();

    expect(names()).toEqual(ALL_ROWS);
    expect(hints()).toEqual([
      ALLOW_HINT,
      'A run merges green PRs here, and updates one that is behind. A hold label keeps a PR back.',
      'On private repos, when GitHub does not start the jobs.',
      'Merges only once nobody has pushed for this long, so a session can finish.',
      'A run fails when this many PRs need you. A Routine sends that to your phone.',
      'A run also fails when one PR has needed you this long.'
    ]);
    expect(chips()).toEqual(['web true', 'api true', 'backlog-manager false']);
    expect(valueOf('Wait after a push')).toBe('30');
    expect(valueOf('Notify at')).toBe('3');
    expect(valueOf('Notify after')).toBe('24');
    expect([...card().querySelectorAll('.ui-number-unit')].map((u) => u.textContent)).toEqual(['min', 'PRs', 'hours']);
  });

  it('says schedule in the first hint and nowhere else on the card', async () => {
    await renderCard();

    expect(card().textContent?.match(/schedul/gi)).toHaveLength(1);
    expect(hints()[0]).toMatch(/scheduled job/);
  });

  it('shows the kept values again after off and on', async () => {
    config = { ...ON, quietMinutes: 120, limit: 7, stuckHours: 6, mergeUnstarted: true };
    await renderCard();

    await userEvent.click(screen.getByRole('switch', { name: 'Allow merging' }));
    expect(names()).toEqual(['Allow merging']);
    await userEvent.click(screen.getByRole('switch', { name: 'Allow merging' }));
    await settle();

    expect(posts).toEqual([{ enabled: false }, { enabled: true }]);
    expect(names()).toEqual(ALL_ROWS);
    expect(chips()).toEqual(['web true', 'api true', 'backlog-manager false']);
    expect(screen.getByRole('switch', { name: 'Merge without CI' })).toHaveAttribute('aria-checked', 'true');
    expect([valueOf('Wait after a push'), valueOf('Notify at'), valueOf('Notify after')]).toEqual(['120', '7', '6']);
  });

  it('posts the whole new list on a chip press, on and off', async () => {
    await renderCard();

    await press('backlog-manager');
    await press('web');

    expect(posts).toEqual([{ repos: ['acme/web', 'acme/api', 'futin/backlog-manager'] }, { repos: ['acme/api', 'futin/backlog-manager'] }]);
    expect(chips()).toEqual(['web false', 'api true', 'backlog-manager true']);
  });

  it('draws a stored repo nobody registers pressed, and drops it once taken off', async () => {
    config = { ...ON, repos: ['acme/gone'] };
    await renderCard();

    expect(chips()).toEqual(['web false', 'api false', 'backlog-manager false', 'gone true']);
    await press('gone');
    expect(posts).toEqual([{ repos: [] }]);
    expect(chips()).toEqual(['web false', 'api false', 'backlog-manager false']);
  });

  it('draws one chip for a repo stored under another spelling, pressed, and takes it off under either', async () => {
    config = { ...ON, repos: ['Acme/Web', 'acme/api'] };
    registered = ['acme/web'];
    await renderCard();

    expect(chips()).toEqual(['web true', 'api true']);
    await press('web');
    expect(posts).toEqual([{ repos: ['acme/api'] }]);
  });

  it('cuts a long repo name to its row and keeps the full name in the title', async () => {
    const long = `acme/${'a'.repeat(100)}`;
    registered = [long];
    config = { ...ON, repos: [long] };
    await renderCard();

    const chip = screen.getByRole('button', { name: 'a'.repeat(100) });
    expect(chip).toHaveClass('ui-chip-clip');
    expect(chip).toHaveAttribute('title', long);
  });

  it('names the owner where two repos share a name', async () => {
    registered = ['acme/web', 'futin/web'];
    config = { ...ON, repos: [] };
    await renderCard();

    expect(chips()).toEqual(['acme/web false', 'futin/web false']);
  });

  it('keeps the stored repos and says so when the registered ones cannot be read', async () => {
    failRepos = true;
    await renderCard();

    expect(chips()).toEqual(['web true', 'api true']);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read the registered repos — registry unreadable.');
  });

  it('turns Merge without CI on', async () => {
    await renderCard();

    await userEvent.click(screen.getByRole('switch', { name: 'Merge without CI' }));

    expect(posts).toEqual([{ mergeUnstarted: true }]);
  });

  it.each([
    ['Wait after a push', 'quietMinutes', 'Increase', 30, [60, 120]],
    ['Wait after a push', 'quietMinutes', 'Decrease', 30, [15]],
    ['Notify after', 'stuckHours', 'Decrease', 24, [12, 6]],
    ['Notify after', 'stuckHours', 'Increase', 24, [48]],
    ['Notify at', 'limit', 'Decrease', 3, [2, 1]],
    ['Notify at', 'limit', 'Increase', 8, [9, 10]]
  ] as const)('%s: %s %s from %d steps through %p and stops', async (label, key, way, from, steps) => {
    config = { ...ON, [key]: from };
    await renderCard();

    for (const step of steps) {
      await press(`${way} ${label}`);
      expect(valueOf(label)).toBe(String(step));
    }

    expect(posts).toEqual(steps.map((step) => ({ [key]: step })));
    expect(screen.getByRole('button', { name: `${way} ${label}` })).toBeDisabled();
  });

  it('unreadable disables the card and names the file', async () => {
    config = { ...PR_MERGE_DEFAULTS, repos: [], source: 'unreadable', error: FILE_ERROR };
    await renderCard();

    expect(names()).toEqual(['Allow merging']);
    expect(hints()).toEqual([`${FILE_ERROR} — fix or remove the file by hand.`]);
    expect(screen.getByRole('switch', { name: 'Allow merging' })).toBeDisabled();
  });

  it('draws no control while loading', async () => {
    hangRead = true;
    await renderCard();

    expect(names()).toEqual(['Loading']);
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('draws no control after a failed read', async () => {
    failRead = true;
    await renderCard();

    expect(names()).toEqual(['Unavailable']);
    expect(hints()[0]).toContain('boom');
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says a refused save was not saved, and shows the server value', async () => {
    refusal = 'nope';
    await renderCard();

    await userEvent.click(screen.getByRole('switch', { name: 'Merge without CI' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not saved — nope. The value shown is the one still on the server.'));
    expect(screen.getByRole('switch', { name: 'Merge without CI' })).toHaveAttribute('aria-checked', 'false');
  });

  it('builds a second chip press on the first while its POST is still out', async () => {
    const releases: (() => void)[] = [];
    heldPosts = releases;
    await renderCard();

    fireEvent.click(screen.getByRole('button', { name: 'backlog-manager' }));
    fireEvent.click(screen.getByRole('button', { name: 'web' }));
    expect(chips()).toEqual(['web false', 'api true', 'backlog-manager true']);

    // One POST at a time: the second goes out only once the first is answered.
    expect(releases).toHaveLength(1);
    releases[0]();
    await settle();
    expect(releases).toHaveLength(2);
    releases[1]();
    await settle();

    expect(posts).toEqual([{ repos: ['acme/web', 'acme/api', 'futin/backlog-manager'] }, { repos: ['acme/api', 'futin/backlog-manager'] }]);
    expect(chips()).toEqual(['web false', 'api true', 'backlog-manager true']);
  });

  it('locks the chips after an unanswered save until a read succeeds', async () => {
    await renderCard();
    lostPost = true;
    failRead = true;

    await userEvent.click(screen.getByRole('button', { name: 'backlog-manager' }));
    await settle();

    expect(screen.getByRole('alert')).not.toHaveTextContent('Not saved');
    for (const name of ['web', 'api', 'backlog-manager']) expect(screen.getByRole('button', { name })).toBeDisabled();

    failRead = false;
    fireEvent.focus(window);
    await settle();

    expect(screen.getByRole('button', { name: 'web' })).toBeEnabled();
  });
});

describe('GitHub › Settings with the PR merge card', () => {
  it('draws the card in the second column and says what a run may do in the band', async () => {
    render(
      <TrackersProvider>
        <PullRequestsProvider>
          <GithubSettingsView />
        </PullRequestsProvider>
      </TrackersProvider>
    );
    await settle();

    expect(screen.getByText('how often this machine asks GitHub about each repo, and what a PR merge run may do')).toBeInTheDocument();
    expect(card().closest('.set-col')).toBe(document.querySelectorAll('.set-col')[1]);
  });
});
