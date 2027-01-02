/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mainOf, moreOf, menuRow } from '../helpers/pr-keys';
import '@testing-library/jest-dom';

import PullRequestsView from '../../client/src/components/github/PullRequestsView';
import type { PrLayoutProps } from '../../client/src/components/github/pr-layout-props';
import { PR_LAYOUT_KEY } from '../../client/src/lib/pr-layouts';
import { FOLD_MIN_HOLD_MS } from '../../client/src/lib/pr-merge-flow';
import { UPDATING_MS } from '../../client/src/lib/prs';
import { RUN_HELD_STAGES } from '../../shared/agent';
import type { AgentsStatus, OrchestratorRun, PrRepoView, PrResolveState, PullRequestRow, PullRequestsPayload, RunQueueItem } from '../../shared/types';
import { PullRequestsProvider } from '../../client/src/hooks/PullRequestsContext';
import { TrackersContext } from '../../client/src/hooks/TrackersContext';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';

/**
 * GitHub › PRs (source-sections spec, Goal 2 and "Left to the builder"; `.claude/DESIGN.md` §8.11). The page draws the server's PR cache grouped by repo and
 * offers the three writes. What it must never do: show a payload's order instead of its own (`byRepoName` for repos, `byCreated` for PRs), send a method the repo does not allow, let a blocked
 * write be clicked, paraphrase the server's refusal, or forget an `updating…` mark it set.
 *
 * Every PR differs in every field a row draws (number, title, author, head, SHA, timestamp), so a row that drew a neighbour's value fails here. The board and
 * run hooks are stubbed — their own suites cover them; this page only reads them for the run-in-progress warning — and `fetch` answers `/api/prs` and the
 * three POSTs. The clock is fake and every date is relative to it.
 */

const mockBoard: { items: unknown[]; projects: unknown[] } = { items: [], projects: [] };
const mockRuns: { runs: OrchestratorRun[] } = { runs: [] };

jest.mock('../../client/src/hooks/useBoard', () => ({
  useBoard: () => ({ items: { items: mockBoard.items, errors: [] }, projects: mockBoard.projects, loading: false, error: false, refetch: () => {} })
}));
/**
 * The props the page last handed Cards. `PrCards` still renders for real; the wrapper only records what it was given, so a case can read state the layout
 * does not draw yet — the folded `receipts` (drawn by the Cards foot in a later change) and each held record's `group`.
 */
const mockCards: { props: PrLayoutProps | null } = { props: null };
jest.mock('../../client/src/components/github/PrCards', () => {
  const actual = jest.requireActual<typeof import('../../client/src/components/github/PrCards')>('../../client/src/components/github/PrCards');
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return {
    ...actual,
    PrCards: (p: PrLayoutProps) => {
      mockCards.props = p;
      return createElement(actual.PrCards, p);
    }
  };
});
jest.mock('../../client/src/hooks/useOrchestratorRuns', () => ({
  useOrchestratorRuns: () => ({
    runs: mockRuns.runs,
    starting: [],
    remote: [],
    remoteStarting: [],
    refresh: () => Promise.resolve(),
    noteResume: () => {},
    resuming: null
  })
}));

const NOW = Date.parse('2026-10-29T12:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const SHA7 = '7'.repeat(40);
const SHA9 = '9'.repeat(40);
const SHA12 = 'c'.repeat(40);
const SYNC_OFF_Y = 'sync is off for futin/y — turn it on in GitHub › Settings';

function pr(over: Partial<PullRequestRow> & Pick<PullRequestRow, 'number'>): PullRequestRow {
  return {
    title: `title ${over.number}`,
    url: `https://github.com/futin/x/pull/${over.number}`,
    author: `author${over.number}`,
    draft: false,
    head: `feature/${over.number}`,
    headSha: 'f'.repeat(40),
    base: 'main',
    crossRepository: false,
    maintainerCanModify: true,
    createdAt: '2026-10-25T07:50:00Z',
    updatedAt: ago(60_000),
    mergeable: 'mergeable',
    mergeState: 'clean',
    review: null,
    checks: 'success',
    checkCounts: null,
    autoMerge: null,
    canUpdateBranch: true,
    origin: null,
    ...over
  };
}

const PR7 = pr({
  number: 7,
  title: 'Draft the importer',
  author: 'ana',
  head: 'feature/importer',
  headSha: SHA7,
  base: 'main',
  draft: true,
  updatedAt: ago(20 * 60_000)
});
const PR9 = pr({
  number: 9,
  title: 'Fix the fork',
  author: 'bo',
  head: 'patch-1',
  headSha: SHA9,
  base: 'develop',
  crossRepository: true,
  maintainerCanModify: false,
  updatedAt: ago(5 * 60_000)
});
const PR12 = pr({
  number: 12,
  title: 'Ship the queue',
  author: 'cy',
  head: 'backlog/12',
  headSha: SHA12,
  base: 'main',
  url: 'https://github.com/futin/y/pull/12',
  updatedAt: ago(60_000)
});

function repo(over: Partial<PrRepoView> & Pick<PrRepoView, 'repo'>): PrRepoView {
  return {
    polledAt: ago(12_000),
    access: 'ok',
    detail: null,
    syncOff: null,
    methods: ['squash', 'merge', 'rebase'],
    autoMergeAllowed: true,
    prs: [],
    total: 0,
    truncated: false,
    checksDetail: null,
    ...over
  };
}

/** `futin/x` arrives FIRST and oldest-PR-first: the page must reorder both. */
function basePayload(): PullRequestsPayload {
  return {
    token: true,
    repos: [
      repo({ repo: 'futin/x', polledAt: ago(12_000), methods: ['merge', 'rebase'], autoMergeAllowed: false, prs: [PR7, PR9], total: 2 }),
      repo({ repo: 'futin/y', polledAt: ago(40_000), prs: [PR12], total: 1 })
    ]
  };
}

let payload: PullRequestsPayload;
let reads: number;
let posts: { url: string; body: unknown }[];
let answerPost: (url: string, body: unknown) => { status: number; body: unknown };
/** The post-merge GitHub sweeps (#505), kept apart from `posts` so every PR-write case still reads exactly the writes it made. */
let sweeps: unknown[];
let answerSweep: () => { status: number; body: unknown };
/** The shell's trackers `reload`, which the page calls after a sweep the server accepted. */
let reloadTrackers: jest.Mock;
/** Every request in the order it left: a case that needs the sweep BEFORE the page's re-read reads it here. */
let order: string[];

/** `GET /api/agents/pr-resolve`'s states (the page's second read beside `/api/prs`). */
let resolveStates: PrResolveState[];
/** `GET /api/agents/status` — every project visible and dispatch on, so the Resolve conflicts row is drawn unless a case says otherwise. */
let agentsStatus: AgentsStatus;
/** `GET /api/dashboards` — null is a failed read, which must never touch the PR list. */
let dashboardsView: unknown;

/** A fresh copy per answer, as a real `json()` gives: a case that edits `payload` between reads must not edit the answer the page already holds. */
const respond = (status: number, body: unknown) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(JSON.parse(JSON.stringify(body)) as unknown) } as Response);

/** The two agents reads the page makes beside `/api/prs`, answered the same way by every stub in this file (a hung one would hold the PR read with it). */
function agentsRead(url: string): Promise<Response> | null {
  if (url === '/api/agents/pr-resolve') return respond(200, { resolves: resolveStates });
  if (url === '/api/agents/status') return respond(200, agentsStatus);
  return null;
}

/** The layout is a stored per-device choice (`PR_LAYOUT_KEY`); a case that asserts one layout's anatomy pins it before it renders. */
const storeLayout = (layout: 'list' | 'cards'): void => localStorage.setItem(PR_LAYOUT_KEY, JSON.stringify(layout));

beforeEach(() => {
  localStorage.clear();
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  payload = basePayload();
  reads = 0;
  posts = [];
  mockBoard.items = [];
  mockBoard.projects = [
    { name: 'x', path: '/p/x', repo: 'futin/x', source: 'github' },
    { name: 'y', path: '/p/y', repo: 'futin/y', source: 'github' }
  ];
  mockRuns.runs = [];
  mockCards.props = null;
  answerPost = () => ({ status: 200, body: { ok: true, outcome: 'merged', pr: null, reread: true } });
  sweeps = [];
  answerSweep = () => ({ status: 200, body: { platforms: [], projects: [] } });
  reloadTrackers = jest.fn();
  order = [];
  resolveStates = [];
  dashboardsView = null;
  agentsStatus = { enabled: true, reachable: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto', projectPaths: ['/p/x', '/p/y'] };
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    order.push(url);
    const agents = agentsRead(url);
    if (agents !== null) return agents;
    if (url === '/api/dashboards') return dashboardsView === null ? Promise.reject(new Error('dashboards down')) : respond(200, dashboardsView);
    if (url === '/api/prs' && init?.method !== 'POST') {
      reads += 1;
      return respond(200, payload);
    }
    if (url === '/api/github/sweep') {
      sweeps.push(JSON.parse(String(init?.body)));
      const res = answerSweep();
      return respond(res.status, res.body);
    }
    const body: unknown = JSON.parse(String(init?.body));
    posts.push({ url, body });
    const res = answerPost(url, body);
    return respond(res.status, res.body);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  jest.useRealTimers();
});

/** Microtask turns enough for a write's whole chain (POST, `.json()`, the re-read, its `.json()`, the page's in-flight release) to run to its end. */
const drain = async (): Promise<void> => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

/** Lets the fetches and their `.json()` settle. */
async function flush(): Promise<void> {
  await act(async () => {
    await drain();
  });
}

/**
 * Clicks a control that starts a write and lets the write finish, all inside ONE act scope. `user.click` cannot do this: it leaves React's act environment as
 * it returns, with the write's last link (the page's in-flight release, after the re-read) still to run, so that state update lands bare and warns — and
 * wrapping `user.click` in `act` only trades that for "not configured to support act", because user-event switches the environment off while it runs. A plain
 * `fireEvent.click` is all a button needs here, and it keeps the click and the whole chain under one scope.
 */
async function clickAndSettle(el: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(el);
    await drain();
  });
}

async function mount(props: { onOpenSettings?: () => void } = {}) {
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  // The shell's PR read is enabled by a registered GitHub project, so the page is mounted under a trackers answer that holds one.
  const trackers = { data: { platforms: [], projects: [{ source: 'github' }] } as never, loading: false, error: false, reload: reloadTrackers, saveInterval: () => Promise.resolve(), refusals: {} };
  const tree = (page: boolean) => (
    <TrackersContext.Provider value={trackers}>
      <OrchestratorRunsProvider>
        <PullRequestsProvider>
          {page && <PullRequestsView {...props} />}
        </PullRequestsProvider>
      </OrchestratorRunsProvider>
    </TrackersContext.Provider>
  );
  const view = render(tree(true));
  await flush();
  // `leave` is a switch to another page: the shell's providers, and the PR list they hold, stay.
  return { user, leave: () => view.rerender(tree(false)), ...view };
}

const row = (key: string): HTMLElement => screen.getByTestId(`pr-row-${key}`);
/**
 * A control of one row's key strip, by the name it had before the split Merge: `Merge` is the main half (whatever mode it is in), `Auto-merge` is the menu's
 * Enable/Disable auto-merge row and `Update` its Update branch row. A menu row is read through `menuRow`, which opens the menu itself.
 */
const strip = (key: string): HTMLElement => row(key).querySelector('.prs-keys-side') as HTMLElement;
const mainHalf = (key: string): HTMLElement => mainOf(strip(key));
const chevron = (key: string): HTMLElement => moreOf(strip(key));
function action(key: string, name: 'Merge' | 'Auto-merge' | 'Update'): HTMLElement {
  if (name === 'Merge') return mainHalf(key);
  if (name === 'Update') return menuRow(strip(key), 'Update branch');
  const armed = within(row(key)).queryByRole('button', { name: /^Auto-merge on #/ }) !== null;
  return menuRow(strip(key), armed ? 'Disable auto-merge' : 'Enable auto-merge');
}
const keysIn = (root: ParentNode = document): string[] =>
  [...root.querySelectorAll('[data-testid^="pr-row-"]')].map((el) => el.getAttribute('data-testid') ?? '');

describe('PullRequestsView — grouping and the rows', () => {
  beforeEach(() => storeLayout('cards'));

  it('orders repos by name and PRs oldest first, not by the payload', async () => {
    // `futin/y` holds the most recently updated PR and `#9` was updated after `#7`: neither moves anything. `#7` and `#9` share a `createdAt`, so the tie
    // goes to the lower number.
    payload.repos.reverse();
    await mount();
    const repos = [...document.querySelectorAll('[data-testid^="pr-repo-"]')].map((el) => el.getAttribute('data-testid'));
    expect(repos).toEqual(['pr-repo-futin/x', 'pr-repo-futin/y']);
    expect(keysIn()).toEqual(['pr-row-futin/x#7', 'pr-row-futin/x#9', 'pr-row-futin/y#12']);
  });

  it("draws each PR's own title, author, link and head → base on its own row", async () => {
    await mount();
    const r12 = row('futin/y#12');
    expect(r12).toHaveTextContent('Ship the queue');
    expect(r12).toHaveTextContent('cy');
    expect(r12).toHaveTextContent('backlog/12 → main');
    expect(within(r12).getByRole('link', { name: '#12' })).toHaveAttribute('href', 'https://github.com/futin/y/pull/12');
    expect(within(r12).getByRole('link', { name: '#12' })).toHaveAttribute('target', '_blank');
    const r9 = row('futin/x#9');
    expect(r9).toHaveTextContent('Fix the fork');
    expect(r9).toHaveTextContent('bo');
    expect(r9).toHaveTextContent('patch-1 → develop');
    expect(r9).not.toHaveTextContent('Ship the queue');
    const r7 = row('futin/x#7');
    expect(r7).toHaveTextContent('Draft the importer');
    expect(r7).toHaveTextContent('feature/importer → main');
    // A draft is a fact of two track cells now, not a pill (spec 2026-12-02-prs-track-redesign-design.md, "Track").
    expect(r7.querySelector('.prs-track-cell[data-cell="review"]')).toHaveTextContent('Review: draft');
    expect(r7.querySelector('.ui-pill')).toBeNull();
  });

  it('heads each card with a dark 28 px repo tile, the short repo name, the `N open` pill, then the age at the trailing edge', async () => {
    payload.repos[0] = repo({ repo: 'futin/x', prs: [PR7, { ...PR9, checks: 'failure' }] });
    await mount();
    const head = screen.getByTestId('pr-head-futin/x');
    const tile = head.querySelector('.ui-glyph-tile') as HTMLElement;
    const name = head.querySelector('.prs-repo-name') as HTMLElement;
    const pill = within(head).getByText('2 open');
    const age = within(head).getByText('polled 12 s ago');
    // The tile is the repo's mark, not a checks reading: dark, 28 px — the worst row's red lives on that row's own tile.
    expect(tile).toHaveAttribute('data-tone', 'ink');
    expect(tile).toHaveAttribute('data-size', '28');
    expect(name).toHaveTextContent(/^x$/);
    // The short name drops the owner, so the full `owner/name` is on hover, as the List's repo label has it.
    expect(name).toHaveAttribute('title', 'futin/x');
    expect(pill).toHaveClass('ui-pill');
    expect(head.querySelectorAll('.ui-glyph-tile')).toHaveLength(1);
    const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(tile, name)).toBe(true);
    expect(follows(name, pill)).toBe(true);
    expect(follows(pill, age)).toBe(true);
    // The age is not inside the title group with the pill: it sits in the head's trailing slot, so a wide card pushes it to the edge.
    expect(age.closest('.ui-sheet-head-right')).not.toBeNull();
    expect(pill.closest('.ui-sheet-head-right')).toBeNull();
  });

  it('keeps the full owner/name in a head when another shown repo shares the short name (repoShortName)', async () => {
    payload.repos.push(repo({ repo: 'acme/x', prs: [pr({ number: 31, headSha: 'c'.repeat(40) })], total: 1 }));
    await mount();
    expect(screen.getByTestId('pr-head-futin/x').querySelector('.prs-repo-name')).toHaveTextContent('futin/x');
    expect(screen.getByTestId('pr-head-acme/x').querySelector('.prs-repo-name')).toHaveTextContent('acme/x');
    expect(screen.getByTestId('pr-head-futin/y').querySelector('.prs-repo-name')).toHaveTextContent(/^y$/);
  });

  it('shortens against every shown repo, drawn or not, so Cards agrees with the List', async () => {
    payload.repos.push(
      repo({ repo: 'acme/ui-kit', prs: [pr({ number: 41, headSha: 'c'.repeat(40) })], total: 1 }),
      repo({ repo: 'futin/ui-kit', prs: [], total: 0 })
    );
    await mount();
    // `futin/ui-kit` has no card, but it is shown, so `acme/ui-kit` must keep its owner here just as it does on the List's rows.
    expect(screen.queryByTestId('pr-head-futin/ui-kit')).toBeNull();
    expect(screen.getByTestId('pr-head-acme/ui-kit').querySelector('.prs-repo-name')).toHaveTextContent(/^acme\/ui-kit$/);
  });

  it('flows the repo sheets in a `.prs-cards-grid` and keeps the `Can\'t read` notes outside it', async () => {
    payload.repos.push(repo({ repo: 'futin/z', access: 'rate-limited', detail: 'rate limited — retrying at 12:30', prs: [], total: 0 }));
    await mount();
    const grid = document.querySelector('.prs-cards-grid') as HTMLElement;
    expect(grid).not.toBeNull();
    const sheets = Array.from(document.querySelectorAll('[data-testid^="pr-repo-"]')).map((el) => el.parentElement);
    expect(sheets).toHaveLength(2);
    for (const sheet of sheets) expect(sheet?.parentElement).toBe(grid);
    expect(grid.children).toHaveLength(2);
    const note = screen.getByTestId('pr-cantread-futin/z');
    expect(grid.contains(note)).toBe(false);
    expect(note.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('draws each card row with a 28 px tile, one pills-and-meta line and no repo name — the head already says it', async () => {
    await mount();
    const r = row('futin/y#12');
    expect(r.querySelector('.ui-glyph-tile')).toHaveAttribute('data-size', '28');
    const line = r.querySelector('.prs-line') as HTMLElement;
    expect(line.querySelector('.prs-meta')).not.toBeNull();
    expect(r.querySelector('.prs-row-repo')).toBeNull();
  });

  it('draws each card row with its checks tile, the four-cell track and the split', async () => {
    await mount();
    const r = row('futin/y#12');
    expect(r.firstElementChild).toHaveClass('ui-glyph-tile');
    expect(r.querySelector('.prs-chips')).toBeNull();
    expect(r.querySelectorAll('.prs-track > .prs-track-cell')).toHaveLength(4);
    expect(within(r).getByRole('button', { name: 'Merge options for #12' })).toBeInTheDocument();
  });

  it("states each repo's own poll age", async () => {
    await mount();
    expect(screen.getByTestId('pr-repo-futin/x')).toHaveTextContent('polled 12 s ago');
    expect(screen.getByTestId('pr-repo-futin/y')).toHaveTextContent('polled 40 s ago');
  });

  it('says how many it left out when a repo is truncated', async () => {
    const many = Array.from({ length: 100 }, (_, i) => pr({ number: 1000 + i, headSha: String(i).padStart(40, '0'), updatedAt: ago(i * 1_000) }));
    payload.repos[0] = repo({ repo: 'futin/x', prs: many, total: 140, truncated: true });
    await mount();
    expect(screen.getByTestId('pr-repo-futin/x')).toHaveTextContent('showing 100 of 140');
    expect(screen.getByTestId('pr-repo-futin/y')).not.toHaveTextContent('showing');
  });

  it('draws no card for an ok repo that lists nothing', async () => {
    payload.repos.push(repo({ repo: 'futin/z', prs: [], total: 0 }));
    await mount();
    expect(screen.queryByTestId('pr-repo-futin/z')).toBeNull();
    expect(screen.getByTestId('pr-repo-futin/x')).toBeInTheDocument();
    expect(screen.getByTestId('pr-repo-futin/y')).toBeInTheDocument();
  });

  it('says no open pull requests once, and draws no card, when every repo lists nothing', async () => {
    payload = { ...basePayload(), repos: [repo({ repo: 'futin/x', prs: [], total: 0 }), repo({ repo: 'futin/y', prs: [], total: 0 })] };
    await mount();
    expect(screen.getAllByText('no open pull requests')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid^="pr-repo-"]')).toHaveLength(0);
  });

  it('shows the instruction and no repo when there is no token', async () => {
    payload = { token: false, repos: [] };
    await mount();
    expect(screen.getByText('no token — set BM_GITHUB_TOKEN in .env and restart')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-testid^="pr-repo-"]')).toHaveLength(0);
  });

  it("keeps a failed repo's card for its rows and says it could not read it once, under the cards", async () => {
    payload.repos[1] = { ...payload.repos[1], access: 'rate-limited', detail: 'rate limited — retrying at 12:30' };
    await mount();
    expect(screen.getByTestId('pr-repo-futin/y')).not.toHaveTextContent('rate limited');
    expect(screen.getByTestId('pr-cantread-futin/y')).toHaveTextContent("Can't read · futin/y — rate limited — retrying at 12:30");
    expect(screen.getByTestId('pr-repo-futin/x')).toBeInTheDocument();
  });

  it('draws only the line, and no card, for a failed repo that lists nothing', async () => {
    payload.repos[1] = { ...payload.repos[1], access: 'rate-limited', detail: 'rate limited — retrying at 12:30', prs: [], total: 0 };
    await mount();
    expect(screen.queryByTestId('pr-repo-futin/y')).toBeNull();
    expect(screen.getByTestId('pr-cantread-futin/y')).toBeInTheDocument();
    expect(screen.getByTestId('pr-repo-futin/x')).toBeInTheDocument();
  });

  it('keeps the card of a repo whose only PR departed, with the outcome and no empty reading', async () => {
    // A refusal whose re-read no longer lists the PR (closed elsewhere meanwhile): the outcome departs with it. A landed merge leaves a record instead.
    answerPost = () => ({ status: 409, body: { error: 'Pull Request is not mergeable' } });
    await mount();
    payload = { ...basePayload(), repos: [basePayload().repos[0], repo({ repo: 'futin/y', prs: [], total: 0 })] };
    await clickAndSettle(action('futin/y#12', 'Merge'));
    const card = screen.getByTestId('pr-repo-futin/y');
    expect(card).toHaveTextContent('#12 Pull Request is not mergeable');
    expect(card).not.toHaveTextContent('showing');
    expect(card).not.toHaveTextContent('no open pull requests');
  });

  it("draws no page-level truncated or departed line beside the cards' own (spec 249)", async () => {
    answerPost = () => ({ status: 409, body: { error: 'Pull Request is not mergeable' } });
    await mount();
    payload = {
      ...basePayload(),
      repos: [repo({ repo: 'futin/x', prs: basePayload().repos[0].prs, total: 5, truncated: true }), repo({ repo: 'futin/y', prs: [], total: 0 })]
    };
    await clickAndSettle(action('futin/y#12', 'Merge'));
    expect(screen.getByTestId('pr-repo-futin/x')).toHaveTextContent('showing 2 of 5');
    expect(document.querySelectorAll('[data-testid^="pr-truncated-"]')).toHaveLength(0);
    // One departed line, the refused #12's, and it is the card's own: none stands outside a repo's card.
    const departed = document.querySelectorAll('[data-testid^="pr-departed-"]');
    expect(departed).toHaveLength(1);
    expect(screen.getByTestId('pr-repo-futin/y')).toContainElement(departed[0] as HTMLElement);
  });
});

/**
 * Cards (spec 2026-12-02-prs-track-redesign-design.md §4.5, §4.3 step 3, §4.7; edges 14, 19, 23): the cards keep one order by repo name and the rows one order
 * by `createdAt`, whatever updates; a repo whose only PR merged keeps its card and its slot through the hold and the fold; each head carries a refresh icon
 * driven by the shell's one `pressing` slot; the folded merges are receipts at the card's foot.
 */
describe('PullRequestsView — Cards order, refresh and receipts', () => {
  beforeEach(() => storeLayout('cards'));

  const DAY = 24 * 3_600_000;
  const cardOrder = (): string[] =>
    [...document.querySelectorAll('[data-testid^="pr-repo-"]')].map((el) => (el.getAttribute('data-testid') ?? '').slice('pr-repo-'.length));
  const head = (name: string): HTMLElement => screen.getByTestId(`pr-head-${name}`);
  const refreshIcon = (name: string): HTMLElement => within(head(name)).getByRole('button', { name: `Refresh ${name}` });

  /** One PR of `name`, every drawn field its own, opened `created` ms ago and updated `updated` ms ago. */
  function cardPr(name: string, number: number, created: number, updated: number): PullRequestRow {
    return pr({
      number,
      title: `${name} change ${number}`,
      url: `https://github.com/${name}/pull/${number}`,
      author: `dev${number}`,
      head: `feature/${name.split('/')[1]}-${number}`,
      headSha: number.toString(16).padStart(40, '0'),
      createdAt: ago(created),
      updatedAt: ago(updated)
    });
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      jest.advanceTimersByTime(ms);
      await drain();
    });
  }

  async function reread(): Promise<void> {
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
  }

  it('orders the cards by repo name, and an update in another repo moves none', async () => {
    // The payload's order is neither, and `zeta/c` holds the newest update — `groupRepos` would have put it first.
    payload = {
      token: true,
      repos: [
        repo({ repo: 'zeta/c', prs: [cardPr('zeta/c', 31, 5 * DAY, 30_000)], total: 1 }),
        repo({ repo: 'futin/b', prs: [cardPr('futin/b', 21, 4 * DAY, 20 * 60_000)], total: 1 }),
        repo({ repo: 'futin/a', prs: [cardPr('futin/a', 11, 6 * DAY, 40 * 60_000)], total: 1 })
      ]
    };
    await mount();
    expect(cardOrder()).toEqual(['futin/a', 'futin/b', 'zeta/c']);

    payload.repos[1] = { ...payload.repos[1], prs: [cardPr('futin/b', 21, 4 * DAY, 0)] };
    await reread();
    expect(cardOrder()).toEqual(['futin/a', 'futin/b', 'zeta/c']);
  });

  it('orders the rows inside a card oldest first, and an update to the oldest keeps it first', async () => {
    const make = (updated10: number) =>
      repo({
        repo: 'futin/a',
        prs: [cardPr('futin/a', 10, 3 * DAY, updated10), cardPr('futin/a', 12, 3_600_000, 2 * 60_000), cardPr('futin/a', 11, 2 * DAY, 3 * 60_000)],
        total: 3
      });
    payload = { token: true, repos: [make(50 * 60_000), repo({ repo: 'futin/b', prs: [cardPr('futin/b', 20, DAY, 4 * 60_000)], total: 1 })] };
    await mount();
    expect(keysIn(screen.getByTestId('pr-repo-futin/a'))).toEqual(['pr-row-futin/a#10', 'pr-row-futin/a#11', 'pr-row-futin/a#12']);

    payload.repos[0] = make(0);
    await reread();
    expect(keysIn(screen.getByTestId('pr-repo-futin/a'))).toEqual(['pr-row-futin/a#10', 'pr-row-futin/a#11', 'pr-row-futin/a#12']);
  });

  it('repo with only a held row keeps its card and slot', async () => {
    const B21 = cardPr('futin/b', 21, 4 * DAY, 20 * 60_000);
    // `futin/e` is read and empty, so the toolbar counts exactly one repo — `futin/b`, once its PR is gone, must never be counted beside it.
    const withB = (prs: PullRequestRow[]): PullRequestsPayload => ({
      token: true,
      repos: [
        repo({ repo: 'zeta/c', prs: [cardPr('zeta/c', 31, 5 * DAY, 30_000)], total: 1 }),
        repo({ repo: 'futin/e', prs: [], total: 0 }),
        repo({ repo: 'futin/b', prs, total: prs.length }),
        repo({ repo: 'futin/a', prs: [cardPr('futin/a', 11, 6 * DAY, 40 * 60_000)], total: 1 })
      ]
    });
    payload = withB([B21]);
    await mount();
    expect(cardOrder()).toEqual(['futin/a', 'futin/b', 'zeta/c']);
    expect(screen.getByTestId('pr-toolbar')).toHaveTextContent(/^1 repo with no open PRs$/);

    // The merge's own re-read no longer lists #21: the held row is all `futin/b` has.
    payload = withB([]);
    await clickAndSettle(mainHalf('futin/b#21'));
    expect(row('futin/b#21').querySelector('.prs-merged-line')).not.toBeNull();
    expect(cardOrder()).toEqual(['futin/a', 'futin/b', 'zeta/c']);
    expect(screen.getByTestId('pr-toolbar')).toHaveTextContent(/^1 repo with no open PRs$/);

    // The fold: the row becomes a receipt, and the receipt keeps the card where it was.
    await advance(1_500);
    expect(screen.queryByTestId('pr-row-futin/b#21')).toBeNull();
    expect(within(screen.getByTestId('pr-repo-futin/b')).getByTestId('pr-receipt-futin/b#21')).toBeInTheDocument();
    expect(cardOrder()).toEqual(['futin/a', 'futin/b', 'zeta/c']);
    expect(screen.getByTestId('pr-toolbar')).toHaveTextContent(/^1 repo with no open PRs$/);
  });

  it('heads every card with the four column names', async () => {
    await mount();
    for (const name of ['futin/x', 'futin/y']) {
      const header = screen.getByTestId(`pr-repo-${name}`).querySelector('.prs-track-head') as HTMLElement;
      expect([...header.children].map((el) => el.textContent)).toEqual(['Checks', 'Review', 'Base', 'Merge']);
      expect(header).toHaveAttribute('aria-hidden', 'true');
    }
  });

  it('puts every row’s keys in its title line, so each track spans the text column under the column names (mock B-Track)', async () => {
    await mount();
    for (const key of ['futin/x#7', 'futin/x#9', 'futin/y#12']) {
      const keys = row(key).querySelector('.prs-keys-side') as HTMLElement;
      expect(keys.parentElement).toHaveClass('prs-row-title');
      const track = row(key).querySelector('.prs-row-main > .prs-track') as HTMLElement;
      expect(track).not.toBeNull();
      expect(keys.contains(track)).toBe(false);
    }
    // The header is a tile-wide spacer and a full-width track, nothing for a keys column to size.
    const colhead = screen.getByTestId('pr-repo-futin/x').querySelector('.prs-cards-colhead') as HTMLElement;
    expect([...colhead.children].map((el) => el.className)).toEqual(['prs-track prs-track-head']);
  });

  it("draws the folded merges as receipts at the card's foot, and a departed refusal as its plain line", async () => {
    // #12 merges; #9's merge is refused and its re-read no longer lists it (closed elsewhere meanwhile), so it departs with its sentence.
    answerPost = (_url, body) =>
      (body as { number: number }).number === 9
        ? { status: 409, body: { error: 'Pull Request is not mergeable' } }
        : { status: 200, body: { ok: true, outcome: 'merged', pr: null, reread: true } };
    await mount();
    payload = { ...basePayload(), repos: [basePayload().repos[0], repo({ repo: 'futin/y', prs: [], total: 0 })] };
    await clickAndSettle(mainHalf('futin/y#12'));
    payload = { ...basePayload(), repos: [{ ...basePayload().repos[0], prs: [PR7], total: 1 }, repo({ repo: 'futin/y', prs: [], total: 0 })] };
    await clickAndSettle(mainHalf('futin/x#9'));
    await advance(1_500);
    // Two minutes after the merge landed, by the page's own clock.
    await advance(120_000);
    const receipt = within(screen.getByTestId('pr-repo-futin/y')).getByTestId('pr-receipt-futin/y#12');
    expect(receipt).toHaveTextContent(/^✓ #12 Ship the queue · Merged into main · squash · 2m ago$/);
    const departed = within(screen.getByTestId('pr-repo-futin/x')).getByText('#9 Pull Request is not mergeable');
    // Its row is gone, so nothing else on screen says what became of the press: the line is announced, in Cards as in the List (#936).
    expect(departed).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('pr-repo-futin/x').querySelector('[data-testid^="pr-receipt-"]')).toBeNull();
  });

  // #936: Cards drew the line without the role the List had, so a screen reader heard nothing when an armed pull request left the page.
  it("announces a settled write on a departed row, not only a refusal", async () => {
    answerPost = () => ({ status: 200, body: { ok: true, outcome: 'auto-merge-enabled', pr: null, reread: true } });
    await mount();
    payload = { ...basePayload(), repos: [basePayload().repos[0], repo({ repo: 'futin/y', prs: [], total: 0 })] };
    await clickAndSettle(action('futin/y#12', 'Auto-merge'));
    await advance(1_500);
    const line = within(screen.getByTestId('pr-repo-futin/y')).getByTestId('pr-departed-futin/y#12');
    expect(line.tagName).toBe('P');
    expect(line).toHaveAttribute('role', 'status');
    expect(line).toHaveTextContent(/^#12 .*auto-merge armed/);
  });

  describe('the head refresh icon', () => {
    /** Each `POST /api/prs/refresh` waits here, in order, until a case answers it with the current `payload`. */
    let refreshes: { body: unknown; answer: () => void }[];

    beforeEach(() => {
      refreshes = [];
      const stub = global.fetch;
      global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) !== '/api/prs/refresh') return stub(input, init);
        const body: unknown = JSON.parse(String(init?.body));
        return new Promise<Response>((resolve) => {
          refreshes.push({ body, answer: () => void respond(200, payload).then(resolve) });
        });
      }) as unknown as typeof fetch;
    });

    async function answerRefresh(i: number): Promise<void> {
      await act(async () => {
        refreshes[i].answer();
        await drain();
      });
    }

    const spinning = (name: string): boolean => refreshIcon(name).querySelector('.prs-spin') !== null;

    it('names the repo, presses it, and spins, disables and says refreshing… only on its own card while its press is out', async () => {
      await mount();
      expect(refreshIcon('futin/x')).toHaveAttribute('title', 'Refresh futin/x');
      expect(refreshIcon('futin/x')).toBeEnabled();
      expect(spinning('futin/x')).toBe(false);

      await clickAndSettle(refreshIcon('futin/x'));
      expect(refreshes.map((r) => r.body)).toEqual([{ repo: 'futin/x' }]);
      expect(refreshIcon('futin/x')).toBeDisabled();
      expect(spinning('futin/x')).toBe(true);
      expect(head('futin/x')).toHaveTextContent('refreshing…');
      expect(head('futin/x')).not.toHaveTextContent('polled');
      // A named press on another repo leaves this one alone.
      expect(refreshIcon('futin/y')).toBeEnabled();
      expect(spinning('futin/y')).toBe(false);
      expect(head('futin/y')).toHaveTextContent('polled 40 s ago');

      await answerRefresh(0);
      expect(refreshIcon('futin/x')).toBeEnabled();
      expect(spinning('futin/x')).toBe(false);
      expect(head('futin/x')).not.toHaveTextContent('refreshing…');
    });

    it('spins and disables every card while an unnamed press is out', async () => {
      await mount();
      // x goes out; y parks behind it; x again while y is parked is a second repo, so the two merge into one unnamed press.
      await clickAndSettle(refreshIcon('futin/x'));
      await clickAndSettle(refreshIcon('futin/y'));
      expect(refreshIcon('futin/x')).toBeEnabled();
      await clickAndSettle(refreshIcon('futin/x'));
      for (const name of ['futin/x', 'futin/y']) {
        expect(refreshIcon(name)).toBeDisabled();
        expect(spinning(name)).toBe(true);
        expect(head(name)).toHaveTextContent('refreshing…');
      }

      await answerRefresh(0);
      expect(refreshes.map((r) => r.body)).toEqual([{ repo: 'futin/x' }, {}]);
      expect(refreshIcon('futin/y')).toBeDisabled();
      await answerRefresh(1);
      for (const name of ['futin/x', 'futin/y']) {
        expect(refreshIcon(name)).toBeEnabled();
        expect(head(name)).not.toHaveTextContent('refreshing…');
      }
    });

    it('says not read yet for a repo never polled, and its icon still works', async () => {
      payload.repos[1] = { ...payload.repos[1], polledAt: null };
      await mount();
      expect(head('futin/y')).toHaveTextContent('not read yet');
      expect(head('futin/y')).not.toHaveTextContent('polled');
      await clickAndSettle(refreshIcon('futin/y'));
      expect(refreshes.map((r) => r.body)).toEqual([{ repo: 'futin/y' }]);
      await answerRefresh(0);
    });
  });
});

describe('PullRequestsView — merge', () => {
  beforeEach(() => storeLayout('cards'));

  it("clears a PR's outcome the moment its next write leaves", async () => {
    answerPost = () => ({ status: 409, body: { error: 'Head branch was modified. Review and try the merge again.' } });
    const { user } = await mount();
    await clickAndSettle(action('futin/y#12', 'Merge'));
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent('Head branch was modified');

    let release: (v: Response) => void = () => {};
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/prs' && init?.method !== 'POST') return respond(200, payload);
      const agents = agentsRead(String(input));
      if (agents !== null) return agents;
      return new Promise<Response>((r) => {
        release = r;
      });
    }) as unknown as typeof fetch;
    await user.click(action('futin/y#12', 'Auto-merge'));
    expect(within(row('futin/y#12')).queryByTestId('pr-outcome')).toBeNull();
    await act(async () => {
      release({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, outcome: 'auto-merge-enabled', pr: null, reread: true }) } as Response);
    });
    await flush();
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent('auto-merge armed');
  });

  it('keeps only the newest three departed lines on a repo', async () => {
    // Refusals whose re-read drops the PR each time: the departed-outcome path is every write's but a landed merge's, and it still caps at three.
    answerPost = () => ({ status: 409, body: { error: 'Pull Request is not mergeable' } });
    const prs = [12, 13, 14, 15].map((number) => ({ ...PR12, number }));
    payload.repos[1] = repo({ repo: 'futin/y', prs, total: prs.length });
    await mount();
    for (const number of [12, 13, 14, 15]) {
      payload = { ...payload, repos: [payload.repos[0], repo({ repo: 'futin/y', prs: payload.repos[1].prs.filter((p) => p.number !== number) })] };
      await clickAndSettle(action(`futin/y#${number}`, 'Merge'));
    }
    const card = screen.getByTestId('pr-repo-futin/y');
    expect(card).not.toHaveTextContent('#12 Pull Request is not mergeable');
    for (const number of [13, 14, 15]) expect(card).toHaveTextContent(`#${number} Pull Request is not mergeable`);
  });

  it("shows a 409 refusal's text verbatim, and re-reads", async () => {
    answerPost = () => ({ status: 409, body: { error: 'Head branch was modified. Review and try the merge again.' } });
    await mount();
    const before = reads;
    await clickAndSettle(action('futin/y#12', 'Merge'));
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent(/^Head branch was modified\. Review and try the merge again\.$/);
    expect(reads).toBe(before + 1);
  });

  it("shows a 502 permission answer's text", async () => {
    answerPost = () => ({ status: 502, body: { error: 'the token lacks permission for this — Resource not accessible by integration' } });
    await mount();
    await clickAndSettle(action('futin/y#12', 'Merge'));
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent(
      'the token lacks permission for this — Resource not accessible by integration'
    );
  });
});

/* ---------------------------------------------------------------------------------------------------------------------------------------------------------
   The merge flow (spec 2026-12-02-prs-track-redesign-design.md §4.3, §4.6; edges 1–5, 18, 20–22): Merge merges at once, the row is `merging` until the
   answer lands — not until the sweep and re-read after it — then merged in place, held until no merge on the page is in flight and the newest landing has
   been on screen for the minimum hold, and then every held row folds together into receipts. Drawn in Cards; the List's half waits for the List itself.
   ------------------------------------------------------------------------------------------------------------------------------------------------------- */

describe('PullRequestsView — the merge flow', () => {
  beforeEach(() => storeLayout('cards'));

  const MERGED = { ok: true, outcome: 'merged', pr: null, reread: true };
  const NO_ANSWER = 'no answer from GitHub yet — the next read shows whether it merged';

  /** Each merge POST waits here, by PR number, until a case answers it. */
  let merges: Map<number, (status: number, body: unknown) => void>;
  /** While set, every `/api/prs` read is left unanswered and counted in `pendingReads`, so a case can look at the page before the re-read lands. */
  let holdReads: boolean;
  let pendingReads: number;
  /** One per held read: answers it with the payload as it is when called. */
  let heldReads: (() => void)[];

  /** `fetch` with every merge POST held per call; reads, the agents reads and the sweep answer as in the file's own stub. */
  function stubMerges(): void {
    merges = new Map();
    holdReads = false;
    pendingReads = 0;
    heldReads = [];
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const agents = agentsRead(url);
      if (agents !== null) return agents;
      if (url === '/api/prs' && init?.method !== 'POST') {
        reads += 1;
        if (!holdReads) return respond(200, payload);
        pendingReads += 1;
        return new Promise<Response>((resolve) => heldReads.push(() => resolve(respond(200, payload))));
      }
      if (url === '/api/github/sweep') {
        sweeps.push(JSON.parse(String(init?.body)));
        return respond(200, { platforms: [], projects: [] });
      }
      const body = JSON.parse(String(init?.body)) as { number: number };
      posts.push({ url, body });
      return new Promise<Response>((resolve) => {
        merges.set(body.number, (status, answer) => resolve({ ok: status < 300, status, json: () => Promise.resolve(answer) } as Response));
      });
    }) as unknown as typeof fetch;
  }

  async function answer(number: number, status: number, body: unknown): Promise<void> {
    await act(async () => {
      merges.get(number)?.(status, body);
      await drain();
    });
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      jest.advanceTimersByTime(ms);
      await drain();
    });
  }

  const mergedLine = (key: string): HTMLElement | null => row(key).querySelector('.prs-merged-line');
  const mergeCell = (key: string): HTMLElement => row(key).querySelector('[data-cell="merge"]') as HTMLElement;

  /**
   * `futin/a` and `futin/b`, two open PRs each, every PR distinct in number, title, head, SHA and both stamps. The lower number is the older PR, so Cards'
   * oldest-first order (`byCreated`) is number order.
   */
  function flowPr(name: string, number: number): PullRequestRow {
    return pr({
      number,
      title: `${name} change ${number}`,
      url: `https://github.com/${name}/pull/${number}`,
      author: `dev${number}`,
      head: `feature/${name.split('/')[1]}-${number}`,
      headSha: String(number).repeat(40),
      createdAt: ago((20 - number) * 3_600_000),
      updatedAt: ago(number * 60_000)
    });
  }
  const A1 = flowPr('futin/a', 1);
  const B2 = flowPr('futin/b', 2);
  const A3 = flowPr('futin/a', 3);
  const B4 = flowPr('futin/b', 4);
  function flowPayload(a: PullRequestRow[], b: PullRequestRow[]): PullRequestsPayload {
    return { token: true, repos: [repo({ repo: 'futin/a', prs: a, total: a.length }), repo({ repo: 'futin/b', prs: b, total: b.length })] };
  }

  it('merges at once with the only method', async () => {
    payload.repos[1] = { ...payload.repos[1], methods: ['squash'] };
    await mount();
    await clickAndSettle(mainHalf('futin/y#12'));
    expect(posts).toEqual([{ url: '/api/prs/merge', body: { repo: 'futin/y', number: 12, method: 'squash', headSha: SHA12 } }]);
    expect(screen.queryByTestId('pr-merge-confirm')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Merge method' })).toBeNull();
  });

  it('menu method merges with its own method', async () => {
    const SHA13 = 'd'.repeat(40);
    const PR13 = pr({ number: 13, title: 'Tidy the queue', author: 'di', head: 'backlog/13', headSha: SHA13, url: 'https://github.com/futin/y/pull/13' });
    payload.repos[1] = { ...payload.repos[1], prs: [PR12, PR13], total: 2 };
    await mount();
    await clickAndSettle(menuRow(strip('futin/y#12'), 'Rebase and merge'));
    await clickAndSettle(mainHalf('futin/y#13'));
    expect(posts).toEqual([
      { url: '/api/prs/merge', body: { repo: 'futin/y', number: 12, method: 'rebase', headSha: SHA12 } },
      { url: '/api/prs/merge', body: { repo: 'futin/y', number: 13, method: 'squash', headSha: SHA13 } }
    ]);
  });

  it('merging shows spinner, Merging… and merging… then clears on the answer', async () => {
    stubMerges();
    await mount();
    await clickAndSettle(mainHalf('futin/y#12'));
    expect(row('futin/y#12').querySelector('.prs-tile[data-tile="merging"]')).not.toBeNull();
    expect(mainHalf('futin/y#12')).toHaveAccessibleName('Merging… #12');
    expect(mainHalf('futin/y#12')).toBeDisabled();
    expect(chevron('futin/y#12')).toBeDisabled();
    expect(mergeCell('futin/y#12')).toHaveTextContent('merging…');

    // The answer lands while the re-read after it is still out, so the write is still in flight: the row must not wait for that read to say it merged.
    holdReads = true;
    await answer(12, 200, MERGED);
    expect(pendingReads).toBe(1);
    expect(mergedLine('futin/y#12')).toHaveTextContent(/^Merged into main · squash · just now$/);
    expect(row('futin/y#12').querySelector('[data-tile="merging"]')).toBeNull();
  });

  it('fold waits for the last answer and ignores a refusal', async () => {
    stubMerges();
    payload = flowPayload([A1, A3], [B2, B4]);
    await mount();
    for (const key of ['futin/a#1', 'futin/b#2', 'futin/a#3']) await clickAndSettle(mainHalf(key));
    expect(posts.map((p) => (p.body as { number: number }).number)).toEqual([1, 2, 3]);

    payload = flowPayload([A3], [B2, B4]);
    await answer(1, 200, MERGED);
    expect(mergedLine('futin/a#1')).toHaveTextContent('Merged into main · squash');

    await answer(3, 409, { error: 'Head branch was modified. Review and try the merge again.' });
    expect(mergedLine('futin/a#3')).toBeNull();
    expect(within(row('futin/a#3')).getByTestId('pr-outcome')).toHaveTextContent(/^Head branch was modified\. Review and try the merge again\.$/);
    expect(mainHalf('futin/a#3')).toHaveAccessibleName('Merge #3');
    expect(mainHalf('futin/a#3')).toBeEnabled();

    // #2 is still in flight, so #1 holds however long it has been on screen.
    await advance(5_000);
    expect(mergedLine('futin/a#1')).not.toBeNull();

    payload = flowPayload([A3], [B4]);
    await answer(2, 200, MERGED);
    await advance(1_499);
    expect(mergedLine('futin/a#1')).not.toBeNull();
    expect(mergedLine('futin/b#2')).not.toBeNull();

    await advance(1);
    expect(screen.queryByTestId('pr-row-futin/a#1')).toBeNull();
    expect(screen.queryByTestId('pr-row-futin/b#2')).toBeNull();
    expect(document.querySelector('.prs-merged-line')).toBeNull();
    expect(mockCards.props?.receipts.map((r) => r.key)).toEqual(['futin/a#1', 'futin/b#2']);
    expect(mockCards.props?.held.size).toBe(0);
  });

  it('holds the merged row past the hold while its own re-read is out, so it never redraws as open, and folds once the read lands', async () => {
    stubMerges();
    payload = flowPayload([A1, A3], [B2, B4]);
    await mount();
    await clickAndSettle(mainHalf('futin/a#1'));
    // The page's payload is still the pre-merge one, which lists #1; the re-read that drops it is held well past the 1.5 s hold.
    holdReads = true;
    await answer(1, 200, MERGED);
    expect(pendingReads).toBe(1);
    await advance(5_000);
    expect(mergedLine('futin/a#1')).toHaveTextContent('Merged into main · squash');
    expect(screen.queryByRole('button', { name: 'Merge #1' })).toBeNull();
    expect(mockCards.props?.receipts).toEqual([]);

    // The read lands without #1: only now does the fold run, and #1 is a receipt, not an open row.
    payload = flowPayload([A3], [B2, B4]);
    await act(async () => {
      heldReads.forEach((release) => release());
      await drain();
    });
    await advance(FOLD_MIN_HOLD_MS);
    expect(screen.queryByTestId('pr-row-futin/a#1')).toBeNull();
    expect(mockCards.props?.receipts.map((r) => r.key)).toEqual(['futin/a#1']);
  });

  it('held row survives a read without its PR', async () => {
    stubMerges();
    payload = flowPayload([A1, A3], [B2, B4]);
    await mount();
    const before = keysIn(screen.getByTestId('pr-repo-futin/a'));
    expect(before).toEqual(['pr-row-futin/a#1', 'pr-row-futin/a#3']);
    await clickAndSettle(mainHalf('futin/a#1'));
    const readsBefore = reads;
    payload = flowPayload([A3], [B2, B4]);
    await answer(1, 200, MERGED);
    expect(reads).toBe(readsBefore + 1);
    expect(keysIn(screen.getByTestId('pr-repo-futin/a'))).toEqual(before);
    expect(mergedLine('futin/a#1')).toHaveTextContent(/^Merged into main · squash · just now$/);
    expect(within(row('futin/a#1')).getByText('futin/a change 1')).toBeInTheDocument();
  });

  it('held row keeps its group', async () => {
    const PR13 = pr({ number: 13, title: 'Tidy the queue', author: 'di', head: 'backlog/13', headSha: 'd'.repeat(40), url: 'https://github.com/futin/y/pull/13' });
    payload.repos[1] = { ...payload.repos[1], prs: [PR12, PR13], total: 2 };
    stubMerges();
    await mount();
    await clickAndSettle(mainHalf('futin/y#12'));
    // The re-read after the merge still lists #12, now failing — `prGroup` would put it under Needs you; the held row stays where it was, Ready to merge.
    payload.repos[1] = { ...payload.repos[1], prs: [{ ...PR12, checks: 'failure' }, PR13], total: 2 };
    await answer(12, 200, MERGED);
    expect(mockCards.props?.held.get('futin/y#12')?.group).toBe('ready');
    expect(mergedLine('futin/y#12')).not.toBeNull();

    // A later read omits it altogether: still held, still in the group it had.
    payload.repos[1] = { ...payload.repos[1], prs: [PR13], total: 1 };
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(mockCards.props?.held.get('futin/y#12')?.group).toBe('ready');
    expect(mergedLine('futin/y#12')).not.toBeNull();
  });

  it('layout switch keeps the flow (edge 22)', async () => {
    stubMerges();
    payload = flowPayload([A1, A3], [B2, B4]);
    await mount();
    await clickAndSettle(mainHalf('futin/a#1'));
    // Cards → List mid-merge: the List mounts fresh, and the merge it did not start is still drawn as one.
    await clickAndSettle(within(switcher()).getByRole('button', { name: 'List' }));
    expect(screen.getByTestId('pr-list')).toBeInTheDocument();
    expect(mainHalf('futin/a#1')).toHaveAccessibleName('Merging… #1');

    payload = flowPayload([A3], [B2, B4]);
    await answer(1, 200, MERGED);
    expect(within(screen.getByTestId('pr-group-ready')).getByTestId('pr-row-futin/a#1')).toBeInTheDocument();
    expect(mergedLine('futin/a#1')).toHaveTextContent(/^Merged into main · squash · just now$/);

    // A focus read that no longer lists it: still held, still under Ready to merge.
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(within(screen.getByTestId('pr-group-ready')).getByTestId('pr-row-futin/a#1')).toBeInTheDocument();

    await advance(1_500);
    expect(screen.queryByTestId('pr-row-futin/a#1')).toBeNull();
    expect(within(screen.getByTestId('pr-list-foot')).getByTestId('pr-receipt-futin/a#1')).toBeInTheDocument();
  });

  it('a merge landing under a filtered-out group folds on its own clock, and the held row shows when the filter clears (edge 3)', async () => {
    storeLayout('list');
    stubMerges();
    const failing = { ...A3, checks: 'failure' as const };
    payload = flowPayload([A1, failing], [B2, B4]);
    await mount();
    const segment = (name: RegExp): HTMLElement => within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name });
    await clickAndSettle(mainHalf('futin/a#1'));
    await clickAndSettle(segment(/^Needs you/));
    expect(screen.queryByTestId('pr-row-futin/a#1')).toBeNull();

    payload = flowPayload([failing], [B2, B4]);
    await answer(1, 200, MERGED);
    expect(screen.queryByTestId('pr-row-futin/a#1')).toBeNull();
    await advance(1_499);
    await clickAndSettle(segment(/^Needs you/));
    expect(mergedLine('futin/a#1')).not.toBeNull();

    await advance(1);
    expect(screen.queryByTestId('pr-row-futin/a#1')).toBeNull();
    expect(screen.getByTestId('pr-receipt-futin/a#1')).toBeInTheDocument();
  });

  // #1043: the filter was the List's own state, so a look at Cards and back dropped it. It is the page's, like the holds and the outcomes above.
  it('keeps the Show filter across a switch to Cards and back, and a new mount opens on every group', async () => {
    storeLayout('list');
    stubMerges();
    payload = flowPayload([A1, { ...A3, checks: 'failure' }], [B2, B4]);
    const { unmount } = await mount();
    const needs = (): HTMLElement => within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: /^Needs you/ });
    await clickAndSettle(needs());
    expect(screen.queryByTestId('pr-group-ready')).toBeNull();

    await clickAndSettle(within(switcher()).getByRole('button', { name: 'Cards' }));
    expect(screen.queryByTestId('pr-list')).toBeNull();
    await clickAndSettle(within(switcher()).getByRole('button', { name: 'List' }));
    expect(needs()).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('pr-group-needs-you')).toBeInTheDocument();
    expect(screen.queryByTestId('pr-group-ready')).toBeNull();

    // Not stored, on purpose: a filter remembered from yesterday would hide what became ready since.
    unmount();
    await mount();
    expect(needs()).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('pr-group-ready')).toBeInTheDocument();
  });

  it('already-merged shows no method', async () => {
    answerPost = () => ({ status: 200, body: { ok: true, outcome: 'already-merged', pr: null, reread: true } });
    await mount();
    await clickAndSettle(mainHalf('futin/y#12'));
    expect(mergedLine('futin/y#12')).toHaveTextContent(/^Merged into main · just now$/);
    expect(within(row('futin/y#12')).queryByTestId('pr-outcome')).toBeNull();
    await advance(1_500);
    expect(mockCards.props?.receipts).toHaveLength(1);
    expect(mockCards.props?.receipts[0]).toMatchObject({ key: 'futin/y#12', method: null, base: 'main', title: 'Ship the queue' });
  });

  it('no answer within 30 s', async () => {
    stubMerges();
    await mount();
    await clickAndSettle(mainHalf('futin/y#12'));
    // A second merge lands while #12 is still unanswered, so it holds — until #12's cap lets the fold run.
    payload = { ...payload, repos: [{ ...payload.repos[0], prs: [PR7], total: 1 }, payload.repos[1]] };
    await clickAndSettle(mainHalf('futin/x#9'));
    await answer(9, 200, MERGED);
    expect(mergedLine('futin/x#9')).toHaveTextContent('Merged into develop · merge');

    await advance(29_999);
    expect(mainHalf('futin/y#12')).toHaveAccessibleName('Merging… #12');
    expect(mergedLine('futin/x#9')).not.toBeNull();

    await advance(1);
    expect(mergeCell('futin/y#12')).not.toHaveTextContent('merging…');
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent(new RegExp(`^${NO_ANSWER}$`));
    // The POST is not aborted, so the write is still in flight: the half is plain `Merge` again, and disabled outright.
    expect(mainHalf('futin/y#12')).toHaveAccessibleName('Merge #12');
    expect(mainHalf('futin/y#12')).toBeDisabled();
    await advance(0);
    expect(screen.queryByTestId('pr-row-futin/x#9')).toBeNull();
    expect(mockCards.props?.receipts.map((r) => r.key)).toEqual(['futin/x#9']);

    // A late answer still counts: merged replaces the red line with merged in place.
    await answer(12, 200, MERGED);
    expect(within(row('futin/y#12')).queryByTestId('pr-outcome')).toBeNull();
    expect(mergedLine('futin/y#12')).toHaveTextContent(/^Merged into main · squash · just now$/);
  });

  it('a merge still posts its GitHub sweep', async () => {
    await mount();
    await clickAndSettle(mainHalf('futin/y#12'));
    expect(sweeps).toEqual([{ repo: 'futin/y' }]);
    expect(reloadTrackers).toHaveBeenCalledTimes(1);
  });
});

describe('PullRequestsView — blocked actions', () => {
  beforeEach(() => storeLayout('cards'));

  it('sync-off repo disables all three actions', async () => {
    payload.repos[1] = { ...payload.repos[1], syncOff: SYNC_OFF_Y };
    payload.repos[0] = { ...payload.repos[0], autoMergeAllowed: true };
    await mount();
    for (const name of ['Merge', 'Auto-merge', 'Update'] as const) {
      const key = action('futin/y#12', name);
      expect(key).toHaveAttribute('aria-disabled', 'true');
      expect(key).toHaveAccessibleDescription('sync off');
    }
    const heading = screen.getByTestId('pr-head-futin/y');
    expect(within(heading).getByText('sync off')).toBeInTheDocument();
    expect(heading.textContent?.split(SYNC_OFF_Y).length).toBe(2);
    expect(action('futin/x#9', 'Merge')).not.toHaveAttribute('aria-disabled');
    expect(action('futin/x#9', 'Auto-merge')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('pr-repo-futin/x')).not.toHaveTextContent('sync off');
  });

  it("puts a PR's own reason on the key and a repo's reason on the why-line", async () => {
    payload.repos[1].prs = [{ ...PR12, checks: 'failure' }];
    await mount();
    const merge = action('futin/y#12', 'Merge');
    expect(merge).toHaveAttribute('aria-disabled', 'true');
    expect(merge).toHaveAttribute('title', 'checks failing');
    expect(merge).toHaveAccessibleDescription('checks failing');
    expect(within(row('futin/y#12')).queryByText('checks failing', { selector: '.prs-why' })).toBeNull();
    expect(action('futin/x#7', 'Merge')).toHaveAccessibleDescription('draft');
    expect(action('futin/x#9', 'Update')).toHaveAccessibleDescription('fork does not allow edits');
    const auto = action('futin/x#9', 'Auto-merge');
    expect(auto).toHaveAttribute('aria-disabled', 'true');
    expect(auto).toHaveAccessibleDescription('auto-merge not enabled on the repo');
    expect(within(row('futin/x#9')).getByText(/auto-merge not enabled on the repo/, { selector: '.prs-why' })).toBeVisible();
    expect(action('futin/y#12', 'Update')).not.toHaveAttribute('aria-disabled');
  });

  it('disables every action of a row while its write is in flight', async () => {
    let release: (v: Response) => void = () => {};
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/prs' && init?.method !== 'POST') return respond(200, payload);
      const agents = agentsRead(String(input));
      if (agents !== null) return agents;
      return new Promise<Response>((r) => {
        release = r;
      });
    }) as unknown as typeof fetch;
    const { user } = await mount();
    await user.click(action('futin/y#12', 'Update'));
    expect(mainHalf('futin/y#12')).toBeDisabled();
    expect(chevron('futin/y#12')).toBeDisabled();
    expect(mainHalf('futin/x#9')).toBeEnabled();
    expect(chevron('futin/x#9')).toBeEnabled();
    await act(async () => {
      release({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, outcome: 'update-requested', pr: null, reread: false }) } as Response);
    });
    await flush();
    // The flight is over, but the answer left an update mark, and a marked PR's next move is `Updating…` — busy, so the split stays off under that name
    // until the head moves (spec 2026-12-02-prs-track-redesign-design.md, "Next move"). The neighbour was never held.
    expect(mainHalf('futin/y#12')).toHaveAccessibleName('Updating… #12');
    expect(mainHalf('futin/y#12')).toBeDisabled();
    expect(chevron('futin/y#12')).toBeDisabled();
    expect(mainHalf('futin/x#9')).toBeEnabled();
  });
});

describe('PullRequestsView — a merge syncs its repo (#505)', () => {
  beforeEach(() => storeLayout('cards'));

  async function merge(key: string): Promise<void> {
    await clickAndSettle(action(key, 'Merge'));
  }

  it.each(['merged', 'already-merged'])('a Merge answered %s posts one sweep naming its repo, reloads the trackers, then re-reads /api/prs', async (outcome) => {
    answerPost = () => ({ status: 200, body: { ok: true, outcome, pr: null, reread: true } });
    await mount();
    const before = reads;
    order.length = 0;
    await merge('futin/y#12');
    expect(sweeps).toEqual([{ repo: 'futin/y' }]);
    expect(reloadTrackers).toHaveBeenCalledTimes(1);
    expect(reads).toBe(before + 1);
    // The re-read is the hook's whole tick: `/api/prs` and, beside it, the resolve states (spec 2026-11-17-pr-conflict-resolve-design.md) and the merge job's status.
    expect(order).toEqual(['/api/prs/merge', '/api/github/sweep', '/api/prs', '/api/agents/pr-resolve', '/api/pr-merge']);
  });

  it('an update-branch answered update-requested posts no sweep', async () => {
    answerPost = () => ({ status: 202, body: { ok: true, outcome: 'update-requested', pr: null, reread: false } });
    await mount();
    await clickAndSettle(action('futin/y#12', 'Update'));
    expect(posts.map((p) => p.url)).toEqual(['/api/prs/update-branch']);
    expect(sweeps).toEqual([]);
    expect(reloadTrackers).not.toHaveBeenCalled();
  });

  it('an auto-merge arm answered auto-merge-enabled posts no sweep', async () => {
    answerPost = () => ({ status: 200, body: { ok: true, outcome: 'auto-merge-enabled', pr: null, reread: true } });
    await mount();
    await clickAndSettle(action('futin/y#12', 'Auto-merge'));
    expect(posts.map((p) => p.url)).toEqual(['/api/prs/auto-merge']);
    expect(sweeps).toEqual([]);
  });

  it('a Merge the server refused posts no sweep', async () => {
    answerPost = () => ({ status: 409, body: { error: 'Head branch was modified. Review and try the merge again.' } });
    await mount();
    await merge('futin/y#12');
    expect(sweeps).toEqual([]);
    expect(reloadTrackers).not.toHaveBeenCalled();
  });

  it('a merged PR whose sweep is answered 429 still reads merged, with no error text, no trackers reload, and the page re-reads', async () => {
    answerSweep = () => ({ status: 429, body: { error: 'rate limited', retryAt: new Date(NOW + 600_000).toISOString() } });
    await mount();
    const before = reads;
    await merge('futin/y#12');
    expect(sweeps).toEqual([{ repo: 'futin/y' }]);
    expect(reloadTrackers).not.toHaveBeenCalled();
    expect(reads).toBe(before + 1);
    // Merged in place, from its record: a landed merge draws no outcome line of its own.
    expect(row('futin/y#12').querySelector('.prs-merged-line')).toHaveTextContent(/^Merged into main · squash · just now$/);
    expect(within(row('futin/y#12')).queryByTestId('pr-outcome')).toBeNull();
    expect(screen.queryByText(/rate limited|asked to wait/)).toBeNull();
  });

  it('with two repos on the page, a merge in one posts the sweep for that repo only', async () => {
    await mount();
    await merge('futin/x#9');
    expect(sweeps).toEqual([{ repo: 'futin/x' }]);
  });
});

describe('PullRequestsView — auto-merge and update branch', () => {
  beforeEach(() => storeLayout('cards'));

  it('arms auto-merge with the picked method', async () => {
    answerPost = () => ({ status: 200, body: { ok: true, outcome: 'auto-merge-enabled', pr: null, reread: true } });
    const { user } = await mount();
    await clickAndSettle(action('futin/y#12', 'Auto-merge'));
    expect(posts).toEqual([{ url: '/api/prs/auto-merge', body: { repo: 'futin/y', number: 12, enable: true, method: 'squash' } }]);
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent('auto-merge armed');
  });

  it('reads Auto-merge on #12 on an armed PR, and a click sends enable: false — from the main half and from the menu row alike', async () => {
    payload.repos[1].prs = [{ ...PR12, autoMerge: { method: 'merge', enabledAt: ago(3_600_000) } }];
    answerPost = () => ({ status: 200, body: { ok: true, outcome: 'auto-merge-disabled', pr: null, reread: true } });
    await mount();
    expect(row('futin/y#12').querySelector('.prs-track-cell[data-cell="merge"]')).toHaveTextContent('Merge: auto · merge');
    const auto = mainHalf('futin/y#12');
    expect(auto).toHaveAccessibleName('Auto-merge on #12');
    expect(auto).toHaveTextContent(/^Auto-merge on$/);
    await clickAndSettle(auto);
    expect(posts.map((p) => p.body)).toEqual([{ repo: 'futin/y', number: 12, enable: false }]);
    expect(action('futin/y#12', 'Auto-merge')).toHaveTextContent('Disable auto-merge');
  });

  it('says branch updated once a re-read brings a new head SHA, and still says it 30 s and a read later', async () => {
    answerPost = () => ({ status: 202, body: { ok: true, outcome: 'update-requested', pr: null, reread: false } });
    await mount();
    await clickAndSettle(action('futin/y#12', 'Update'));
    expect(posts).toEqual([{ url: '/api/prs/update-branch', body: { repo: 'futin/y', number: 12, headSha: SHA12 } }]);
    expect(row('futin/y#12')).toHaveTextContent('updating…');

    payload.repos[1].prs = [{ ...PR12, headSha: 'd'.repeat(40) }];
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(row('futin/y#12')).not.toHaveTextContent('updating…');
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent('branch updated');

    const before = reads;
    await act(async () => {
      jest.advanceTimersByTime(UPDATING_MS);
    });
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(reads).toBeGreaterThan(before);
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent('branch updated');
  });

  it("says branch updated when the timer's own re-read brings the new head, and frees the split only once that re-read is in", async () => {
    answerPost = () => ({ status: 202, body: { ok: true, outcome: 'update-requested', pr: null, reread: false } });
    await mount();
    await clickAndSettle(action('futin/y#12', 'Update'));
    // A marked PR's next move is the busy `Updating…`, which holds the whole split — the menu's Update row is out of reach until the mark drops.
    const updating = () => {
      expect(mainHalf('futin/y#12')).toHaveAccessibleName('Updating… #12');
      expect(mainHalf('futin/y#12')).toBeDisabled();
      expect(chevron('futin/y#12')).toBeDisabled();
    };
    updating();

    let release: (v: Response) => void = () => {};
    const ok = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/prs' && init?.method !== 'POST') {
        reads += 1;
        return new Promise<Response>((r) => {
          release = r;
        });
      }
      return (ok as jest.Mock)(input, init) as Promise<Response>;
    }) as unknown as typeof fetch;
    const before = reads;
    await act(async () => {
      jest.advanceTimersByTime(UPDATING_MS);
    });
    await flush();
    expect(reads).toBe(before + 1);
    updating();

    payload.repos[1].prs = [{ ...PR12, headSha: 'd'.repeat(40) }];
    const answer = JSON.parse(JSON.stringify(payload)) as unknown;
    await act(async () => {
      release({ ok: true, status: 200, json: () => Promise.resolve(answer) } as Response);
      await drain();
    });
    await flush();
    expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent('branch updated');
    expect(row('futin/y#12')).not.toHaveTextContent('updating…');
    expect(action('futin/y#12', 'Update')).not.toHaveAttribute('aria-disabled');
  });

  it("drops the mark and clears updating… when the timer's re-read rejects", async () => {
    answerPost = () => ({ status: 202, body: { ok: true, outcome: 'update-requested', pr: null, reread: false } });
    await mount();
    await clickAndSettle(action('futin/y#12', 'Update'));
    expect(row('futin/y#12')).toHaveTextContent('updating…');
    const ok = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/prs' && init?.method !== 'POST') return Promise.reject(new Error('network down'));
      return (ok as jest.Mock)(input, init) as Promise<Response>;
    }) as unknown as typeof fetch;
    await act(async () => {
      jest.advanceTimersByTime(UPDATING_MS);
    });
    await flush();
    expect(row('futin/y#12')).not.toHaveTextContent('updating…');
    expect(action('futin/y#12', 'Update')).not.toHaveAttribute('aria-disabled');
  });

  it("sends nothing and logs nothing when the page unmounts while the timer's re-read is pending (Review Focus 1)", async () => {
    answerPost = () => ({ status: 202, body: { ok: true, outcome: 'update-requested', pr: null, reread: false } });
    const { unmount } = await mount();
    await clickAndSettle(action('futin/y#12', 'Update'));
    let release: (v: Response) => void = () => {};
    let gone = false;
    let sentAfter = 0;
    const ok = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (gone) sentAfter += 1;
      if (String(input) === '/api/prs' && init?.method !== 'POST') {
        reads += 1;
        return new Promise<Response>((r) => {
          release = r;
        });
      }
      return (ok as jest.Mock)(input, init) as Promise<Response>;
    }) as unknown as typeof fetch;
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const before = reads;
      await act(async () => {
        jest.advanceTimersByTime(UPDATING_MS);
      });
      await flush();
      expect(reads).toBe(before + 1);

      unmount();
      gone = true;
      payload.repos[1].prs = [{ ...PR12, headSha: 'd'.repeat(40) }];
      const answer = JSON.parse(JSON.stringify(payload)) as unknown;
      await act(async () => {
        release({ ok: true, status: 200, json: () => Promise.resolve(answer) } as Response);
        await drain();
      });
      await act(async () => {
        jest.advanceTimersByTime(UPDATING_MS * 2);
        await drain();
      });
      expect(sentAfter).toBe(0);
      expect(reads).toBe(before + 1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  // #1142: the answer used to arm the 30 s timer on a page whose unmount had already cleared them all, and the shell's list was read for nobody.
  it('arms no timer when the 202 lands after the page is gone', async () => {
    const { leave } = await mount();
    let land: (v: Response) => void = () => {};
    const ok = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/prs/update-branch' ? new Promise<Response>((r) => (land = r)) : ok(input, init)
    ) as unknown as typeof fetch;
    await clickAndSettle(action('futin/y#12', 'Update'));
    leave();
    await act(async () => {
      land({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, outcome: 'update-requested', pr: null, reread: false }) } as Response);
      await drain();
    });
    const before = reads;
    await act(async () => {
      jest.advanceTimersByTime(UPDATING_MS);
      await drain();
    });
    expect(reads).toBe(before);
  });

  it('clears updating… after 30 s on the same SHA, with one extra read at that moment', async () => {
    answerPost = () => ({ status: 202, body: { ok: true, outcome: 'update-requested', pr: null, reread: false } });
    const { user } = await mount();
    await clickAndSettle(action('futin/y#12', 'Update'));
    expect(row('futin/y#12')).toHaveTextContent('updating…');
    const before = reads;

    await act(async () => {
      jest.advanceTimersByTime(UPDATING_MS - 1_000);
    });
    await flush();
    expect(row('futin/y#12')).toHaveTextContent('updating…');
    expect(reads).toBe(before);

    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    await flush();
    expect(row('futin/y#12')).not.toHaveTextContent('updating…');
    expect(reads).toBe(before + 1);
  });
});

describe('PullRequestsView — run-in-progress warning', () => {
  beforeEach(() => storeLayout('cards'));

  it('warns on the PR whose branch a live run holds, and leaves its actions enabled', async () => {
    mockRuns.runs = [
      {
        runId: 'r1',
        project: '/p/y',
        status: 'running',
        base: 'main',
        queue: [{ id: '12', title: 'item 12', stage: 'pending' } as RunQueueItem],
        updatedAt: ago(5_000)
      } as OrchestratorRun
    ];
    await mount();
    expect(within(row('futin/y#12')).getByText('run in progress on this machine')).toBeInTheDocument();
    expect(row('futin/x#9')).not.toHaveTextContent('run in progress');
    expect(row('futin/x#7')).not.toHaveTextContent('run in progress');
    expect(action('futin/y#12', 'Merge')).toBeEnabled();
    expect(action('futin/y#12', 'Update')).toBeEnabled();
  });
});

describe('PullRequestsView — the origin session link', () => {
  const SID = '7f3c2b1a-0d4e-4c55-9a1e-3b2f6c8d9e01';
  beforeEach(() => {
    storeLayout('cards');
    payload.repos[1] = repo({ repo: 'futin/y', prs: [{ ...PR12, origin: { session: SID, machine: 'mac', items: [] } }], total: 1 });
  });

  it('links the session through the dashboards view', async () => {
    dashboardsView = { source: 'file', file: '', home: { label: 'Home', machine: 'mac' }, dashboards: [], order: [], threshold: 0 };
    await mount();
    expect(within(row('futin/y#12')).getByRole('link', { name: 'session ↗' })).toHaveAttribute('href', `http://127.0.0.1:5174/?session=${SID}`);
  });

  it('a failed dashboards read still draws the list, with the plain-text id', async () => {
    await mount();
    expect(keysIn()).toEqual(['pr-row-futin/x#7', 'pr-row-futin/x#9', 'pr-row-futin/y#12']);
    expect(row('futin/y#12')).toHaveTextContent('session 7f3c2b1a');
    expect(within(row('futin/y#12')).queryByRole('link', { name: /session/ })).toBeNull();
  });
});

/* ---------------------------------------------------------------------------------------------------------------------------------------------------------
   The layout switcher and the no-access repos (spec `2026-10-29-prs-layouts-design.md`, "The page"). The cases above pin Cards; these say which layout is
   drawn, what the toolbar reads, which repos never reach a layout, and that a write belongs to the page and not to the layout that started it.
   ------------------------------------------------------------------------------------------------------------------------------------------------------- */

const switcher = (): HTMLElement => screen.getByRole('group', { name: 'Layout' });
/** The band's sub-line: the one place the page counts and dates itself. */
const bandSub = (): HTMLElement => screen.getByRole('banner').querySelector<HTMLElement>('.ui-band-sub')!;
const stored = (): unknown => JSON.parse(localStorage.getItem(PR_LAYOUT_KEY) ?? 'null');
const FORBIDDEN_Z = repo({
  repo: 'futin/z',
  access: 'forbidden',
  detail: 'the token cannot read futin/z',
  polledAt: ago(5_000),
  prs: [pr({ number: 31, title: 'Hidden by reach' })],
  total: 4
});

afterEach(() => {
  Reflect.deleteProperty(window as unknown as Record<string, unknown>, 'matchMedia');
});

describe('PullRequestsView — the layout switcher', () => {
  it('draws the List by default, with List and Cards on offer', async () => {
    await mount();
    expect(screen.getByTestId('pr-list')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-testid^="pr-repo-"]')).toHaveLength(0);
    expect(
      within(switcher())
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['List', 'Cards']);
    expect(within(switcher()).getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('stores the choice, and a fresh render draws it', async () => {
    const { user, unmount } = await mount();
    await user.click(within(switcher()).getByRole('button', { name: 'Cards' }));
    expect(stored()).toBe('cards');
    expect(screen.queryByTestId('pr-list')).toBeNull();
    unmount();

    await mount();
    expect(screen.queryByTestId('pr-list')).toBeNull();
    expect(within(switcher()).getByRole('button', { name: 'Cards' })).toHaveAttribute('aria-pressed', 'true');
  });

  it.each(['inbox', 'matrix', 'wall'])('reads a stored %s as the List', async (word) => {
    localStorage.setItem(PR_LAYOUT_KEY, JSON.stringify(word));
    await mount();
    expect(screen.getByTestId('pr-list')).toBeInTheDocument();
    expect(within(switcher()).getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
  });

  it("states the band's polled age from the newest shown repo, and draws it nowhere else", async () => {
    await mount();
    expect(bandSub()).toHaveTextContent('polled 12 s ago');
    expect(document.querySelector('.prs-toolbar-age')).toBeNull();
  });
});

/* The shared head (restyle fixes I5; mocks `PRs.dc.html` and `PRsLayouts.dc.html`): one band for all three layouts — a live dot and `N open in M repos ·
   polled <age>` under the title, the layout switch in the band's trailing slot, and no `N open` pill. */
describe('PullRequestsView — the band', () => {
  it.each(['list', 'cards'] as const)('reads `3 open in 2 repos` led by a live dot, in %s', async (layout) => {
    storeLayout(layout);
    await mount();
    expect(bandSub()).toHaveTextContent(/^3 open in 2 repos · polled 12 s ago$/);
    expect(bandSub().querySelector('.prs-band-dot')).not.toBeNull();
  });

  it('says `in 1 repo` for one repo', async () => {
    payload.repos = [payload.repos[0]];
    await mount();
    expect(bandSub()).toHaveTextContent(/^2 open in 1 repo · polled 12 s ago$/);
  });

  it('counts only the shown repos that hold an open PR in M', async () => {
    payload.repos.push(repo({ repo: 'futin/w', prs: [], total: 0 }), FORBIDDEN_Z);
    await mount();
    expect(bandSub()).toHaveTextContent(/^3 open in 2 repos/);
  });

  it('drops the polled reading when no shown repo has been read', async () => {
    payload.repos = [repo({ repo: 'futin/x', polledAt: null, prs: [PR7], total: 1 })];
    await mount();
    expect(bandSub()).toHaveTextContent(/^1 open in 1 repo$/);
  });

  it.each(['list', 'cards'] as const)('holds the layout switch inside the band, not the toolbar, in %s', async (layout) => {
    storeLayout(layout);
    await mount();
    expect(screen.getByRole('banner')).toContainElement(switcher());
    expect(screen.queryByTestId('pr-toolbar')).toBeNull();
  });

  it('draws no `N open` pill in the band', async () => {
    await mount();
    expect(within(screen.getByRole('banner')).queryByText(/^\d+ open$/)).toBeNull();
    expect(screen.getByRole('banner').querySelector('.ui-pill')).toBeNull();
  });

  it('keeps the old static sub-line until there is a read to count', async () => {
    payload = { token: false, repos: [] };
    await mount();
    expect(screen.getByRole('banner')).toHaveTextContent("open pull requests on this machine's GitHub repos");
    expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull();
  });
});

/* The band's `Refresh` chip (spec `2026-12-02-prs-track-redesign-design.md` §4.7; mock `B-Track.dc.html`): one unnamed press for every repo, drawn in both
   layouts beside the switch. While it is out the chip, the sub-line and every repo control say so; a named press leaves the chip alone. */
describe('PullRequestsView — the band Refresh chip', () => {
  /** Each `POST /api/prs/refresh` waits here, in order, until a case answers it — with the current `payload` unless the case names another answer. */
  let refreshes: { body: unknown; answer: (status: number, body: unknown) => void }[];

  beforeEach(() => {
    refreshes = [];
    const stub = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== '/api/prs/refresh') return stub(input, init);
      const body: unknown = JSON.parse(String(init?.body));
      return new Promise<Response>((resolve) => {
        refreshes.push({ body, answer: (status, answer) => void respond(status, answer).then(resolve) });
      });
    }) as unknown as typeof fetch;
  });

  async function answerRefresh(i: number, status = 200, body: unknown = payload): Promise<void> {
    await act(async () => {
      refreshes[i].answer(status, body);
      await drain();
    });
  }

  const bandChip = (): HTMLElement => screen.getByTestId('pr-band-refresh');
  /** Every per-repo refresh control on the page: the List's repo chips or the Cards heads' icons. */
  const repoControls = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[title^="Refresh futin/"]')];

  it.each(['list', 'cards'] as const)('sits in the band before the layout switch, reading Refresh with its icon, in %s', async (layout) => {
    storeLayout(layout);
    await mount();
    expect(screen.getByRole('banner')).toContainElement(bandChip());
    expect(bandChip()).toHaveTextContent(/^Refresh$/);
    expect(bandChip().querySelector('.prs-refresh-glyph svg')).not.toBeNull();
    expect(bandChip().compareDocumentPosition(switcher()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(['list', 'cards'] as const)('presses every repo, says Refreshing… and refreshing…, and holds every repo control while out, in %s', async (layout) => {
    storeLayout(layout);
    await mount();
    await clickAndSettle(bandChip());
    expect(refreshes.map((r) => r.body)).toEqual([{}]);
    expect(bandChip()).toHaveTextContent(/^Refreshing…$/);
    expect(bandChip()).toBeDisabled();
    expect(bandChip().querySelector('.prs-spin')).not.toBeNull();
    expect(bandSub()).toHaveTextContent(/^3 open in 2 repos · refreshing…$/);
    expect(repoControls()).toHaveLength(2);
    for (const control of repoControls()) expect(control).toBeDisabled();

    await answerRefresh(0);
    expect(bandChip()).toHaveTextContent(/^Refresh$/);
    expect(bandChip()).toBeEnabled();
    expect(bandChip().querySelector('.prs-spin')).toBeNull();
    expect(bandSub()).toHaveTextContent(/^3 open in 2 repos · polled 12 s ago$/);
    for (const control of repoControls()) expect(control).toBeEnabled();
  });

  it('leaves the band chip and the sub-line alone while a named press is out', async () => {
    storeLayout('list');
    await mount();
    await clickAndSettle(screen.getByTestId('pr-chip-futin/x'));
    expect(refreshes.map((r) => r.body)).toEqual([{ repo: 'futin/x' }]);
    expect(bandChip()).toBeEnabled();
    expect(bandChip()).toHaveTextContent(/^Refresh$/);
    expect(bandSub()).toHaveTextContent(/^3 open in 2 repos · polled 12 s ago$/);
    expect(screen.getByTestId('pr-chip-futin/x')).toBeDisabled();
    expect(screen.getByTestId('pr-chip-futin/y')).toBeEnabled();
    await answerRefresh(0);
  });

  it("says refresh failed — <the server's error> when the press is refused", async () => {
    await mount();
    await clickAndSettle(bandChip());
    await answerRefresh(0, 502, { error: 'GitHub did not answer' });
    expect(screen.getByRole('alert')).toHaveTextContent(/^refresh failed — GitHub did not answer$/);
    expect(bandChip()).toBeEnabled();
  });
});

describe('PullRequestsView — repos the token cannot read', () => {
  it.each(['list', 'cards'] as const)('keeps a no-access repo out of %s, out of the band count, and says so in the toolbar', async (layout) => {
    storeLayout(layout);
    payload.repos.push(FORBIDDEN_Z);
    const onOpenSettings = jest.fn();
    const { user } = await mount({ onOpenSettings });
    expect(document.body).not.toHaveTextContent('futin/z');
    expect(document.body).not.toHaveTextContent('Hidden by reach');
    expect(bandSub()).toHaveTextContent(/^3 open in 2 repos/);
    const toolbar = screen.getByTestId('pr-toolbar');
    expect(toolbar).toHaveTextContent('1 repo hidden — no access');
    expect(toolbar).not.toHaveTextContent('polled 5 s ago');
    await user.click(within(toolbar).getByRole('button', { name: /GitHub › Settings/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('counts hidden repos in the plural, and treats not-found like forbidden', async () => {
    payload.repos.push(FORBIDDEN_Z, repo({ repo: 'futin/gone', access: 'not-found', detail: 'no such repo' }));
    await mount();
    expect(screen.getByTestId('pr-toolbar')).toHaveTextContent('2 repos hidden — no access');
  });

  it("keeps a rate-limited repo shown, and says it can't read it", async () => {
    storeLayout('cards');
    payload.repos[1] = { ...payload.repos[1], access: 'rate-limited', detail: 'rate limited — retrying at 12:30' };
    await mount();
    expect(screen.getByTestId('pr-repo-futin/y')).toBeInTheDocument();
    expect(screen.getByTestId('pr-cantread-futin/y')).toHaveTextContent('rate limited — retrying at 12:30');
    expect(screen.queryByTestId('pr-toolbar')).toBeNull();
  });

  it('brings a hidden repo back on the next read that says ok, and drops the note', async () => {
    payload.repos.push(FORBIDDEN_Z);
    await mount();
    expect(screen.getByTestId('pr-toolbar')).toHaveTextContent('1 repo hidden');
    expect(document.body).not.toHaveTextContent('Hidden by reach');

    payload.repos[2] = { ...FORBIDDEN_Z, access: 'ok', detail: null };
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(screen.queryByTestId('pr-toolbar')).toBeNull();
    expect(document.body).toHaveTextContent('Hidden by reach');
    expect(bandSub()).toHaveTextContent(/^7 open in 3 repos/);
  });

  it('says no repo this token can read when every repo is hidden, and still offers the way to Settings', async () => {
    payload.repos = [FORBIDDEN_Z, repo({ repo: 'futin/gone', access: 'not-found' })];
    await mount({ onOpenSettings: () => {} });
    expect(screen.getByText('no repo this token can read')).toBeInTheDocument();
    expect(screen.queryByText('no GitHub repo registered')).toBeNull();
    expect(screen.getByTestId('pr-toolbar')).toHaveTextContent('2 repos hidden — no access');
    expect(bandSub()).toHaveTextContent(/^0 open in 0 repos/);
  });

  it('says no GitHub repo registered when the payload has none', async () => {
    payload.repos = [];
    await mount();
    expect(screen.getByText('no GitHub repo registered')).toBeInTheDocument();
    expect(screen.queryByText('no repo this token can read')).toBeNull();
  });

  it('draws no toolbar when no repo is hidden and none is counted empty', async () => {
    await mount();
    expect(screen.queryByTestId('pr-toolbar')).toBeNull();
  });

  it('draws no toolbar for a server with no token', async () => {
    payload = { token: false, repos: [] };
    await mount();
    expect(screen.getByText('no token — set BM_GITHUB_TOKEN in .env and restart')).toBeInTheDocument();
    expect(screen.queryByTestId('pr-toolbar')).toBeNull();
  });
});

describe('PullRequestsView — the Cards toolbar count', () => {
  const EMPTY_W = repo({ repo: 'futin/w', prs: [], total: 0 });
  /** The toolbar's own parts after the switcher, by class, in document order. */
  const parts = (): string[] => [...screen.getByTestId('pr-toolbar').children].map((el) => el.className).filter((c) => c.startsWith('prs-toolbar-'));

  it('counts one ok empty repo, after the hidden-repos note', async () => {
    storeLayout('cards');
    payload.repos.push(EMPTY_W, FORBIDDEN_Z);
    await mount({ onOpenSettings: () => {} });
    expect(parts()).toEqual(['prs-toolbar-note', 'prs-toolbar-note']);
    const notes = screen.getByTestId('pr-toolbar').querySelectorAll('.prs-toolbar-note');
    expect(notes[0]).toHaveTextContent('1 repo hidden — no access');
    expect(notes[1]).toHaveTextContent(/^1 repo with no open PRs$/);
  });

  it('counts two in the plural, in place of the hidden-repos note when there is none', async () => {
    storeLayout('cards');
    payload.repos.push(EMPTY_W, repo({ repo: 'futin/v', prs: [], total: 0 }));
    await mount();
    expect(parts()).toEqual(['prs-toolbar-note']);
    expect(screen.getByTestId('pr-toolbar')).toHaveTextContent('2 repos with no open PRs');
  });

  it.each(['list'] as const)('draws no count in %s', async (layout) => {
    storeLayout(layout);
    payload.repos.push(EMPTY_W);
    await mount();
    expect(document.body).not.toHaveTextContent('with no open PRs');
  });

  it('draws no count when every shown repo lists nothing', async () => {
    storeLayout('cards');
    payload = { ...basePayload(), repos: [repo({ repo: 'futin/x', prs: [], total: 0 }), EMPTY_W] };
    await mount();
    expect(document.body).not.toHaveTextContent('with no open PRs');
    expect(screen.getAllByText('no open pull requests')).toHaveLength(1);
  });

  it('does not count a repo not read yet', async () => {
    storeLayout('cards');
    payload.repos.push(repo({ repo: 'futin/w', polledAt: null, prs: [], total: 0 }));
    await mount();
    expect(document.body).not.toHaveTextContent('with no open PRs');
  });
});

describe('PullRequestsView — the page owns marks, outcomes and writes', () => {
  const switchTo = async (user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> => {
    await user.click(within(switcher()).getByRole('button', { name }));
  };

  it('keeps an updating… mark set in Cards when the layout changes', async () => {
    storeLayout('cards');
    answerPost = () => ({ status: 202, body: { ok: true, outcome: 'update-requested', pr: null, reread: false } });
    const { user } = await mount();
    await clickAndSettle(action('futin/y#12', 'Update'));
    expect(row('futin/y#12')).toHaveTextContent('updating…');

    await switchTo(user, 'List');
    expect(row('futin/y#12')).toHaveTextContent('updating…');
  });

  type Layout = 'cards' | 'list';
  type Kind = 'merge' | 'auto-merge' | 'update';

  /** Runs one write for futin/y#12 through its strip in this layout, by clicks alone. */
  async function runWrite(kind: Kind): Promise<void> {
    const strip = row('futin/y#12');
    if (kind === 'update') await clickAndSettle(menuRow(strip, 'Update branch'));
    else if (kind === 'auto-merge') await clickAndSettle(menuRow(strip, 'Enable auto-merge'));
    else await clickAndSettle(mainOf(strip));
  }

  const WRITES: Record<Kind, { url: string; body: unknown; answer: unknown; says: string }> = {
    merge: {
      url: '/api/prs/merge',
      body: { repo: 'futin/y', number: 12, method: 'squash', headSha: SHA12 },
      answer: { ok: true, outcome: 'merged', pr: null, reread: true },
      // A landed merge says it on the merged-in-place row, not on an outcome line (spec §4.3).
      says: 'Merged into main · squash · just now'
    },
    'auto-merge': {
      url: '/api/prs/auto-merge',
      body: { repo: 'futin/y', number: 12, enable: true, method: 'squash' },
      answer: { ok: true, outcome: 'auto-merge-enabled', pr: null, reread: true },
      says: 'auto-merge armed'
    },
    update: {
      url: '/api/prs/update-branch',
      body: { repo: 'futin/y', number: 12, headSha: SHA12 },
      answer: { ok: true, outcome: 'update-requested', pr: null, reread: false },
      says: 'updating…'
    }
  };

  const CASES = (['cards', 'list'] as const).flatMap((layout) =>
    (['merge', 'auto-merge', 'update'] as const).map((kind) => [layout, kind] as const)
  );

  it.each(CASES)('%s: %s sends the same POST and leaves the same outcome line', async (layout, kind) => {
    storeLayout(layout);
    const w = WRITES[kind];
    answerPost = () => ({ status: w.answer && kind === 'update' ? 202 : 200, body: w.answer });
    if (kind === 'update') payload.repos[1].prs = [{ ...PR12, mergeState: 'behind' }];
    await mount();
    await runWrite(kind);
    expect(posts).toEqual([{ url: w.url, body: w.body }]);
    const shown = kind === 'merge' ? [...document.querySelectorAll('.prs-merged-line')] : screen.getAllByTestId('pr-outcome');
    expect(shown).toHaveLength(1);
    expect(shown[0]).toHaveTextContent(w.says);
    if (kind === 'merge') expect(screen.queryAllByTestId('pr-outcome')).toHaveLength(0);
  });

  it("keeps a PR's keys disabled in whatever layout is drawn while its write is still running", async () => {
    storeLayout('list');
    let release: (v: Response) => void = () => {};
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/prs' && init?.method !== 'POST') return respond(200, payload);
      const agents = agentsRead(String(input));
      if (agents !== null) return agents;
      return new Promise<Response>((r) => {
        release = r;
      });
    }) as unknown as typeof fetch;
    const { user } = await mount();

    await user.click(menuRow(row('futin/y#12'), 'Update branch'));

    // Cards: a full strip drawn after the write started — every key of that PR is still off, the neighbour's are not.
    await switchTo(user, 'Cards');
    expect(mainHalf('futin/y#12')).toBeDisabled();
    expect(chevron('futin/y#12')).toBeDisabled();
    expect(mainHalf('futin/x#9')).toBeEnabled();

    // List: a strip mounted fresh by the switch must not forget the write either.
    await switchTo(user, 'List');
    expect(mainHalf('futin/y#12')).toBeDisabled();
    expect(chevron('futin/y#12')).toBeDisabled();

    await act(async () => {
      release({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, outcome: 'update-requested', pr: null, reread: false }) } as Response);
    });
    await flush();
    // The flight is over, but the answer left an update mark, and a marked PR's next move is `Updating…` — busy, so the split stays off under that name
    // until the head moves (spec 2026-12-02-prs-track-redesign-design.md, "Next move"). The neighbour was never held.
    expect(mainHalf('futin/y#12')).toHaveAccessibleName('Updating… #12');
    expect(mainHalf('futin/y#12')).toBeDisabled();
    expect(chevron('futin/y#12')).toBeDisabled();
    expect(mainHalf('futin/x#9')).toBeEnabled();
  });

  /** A write that ENDS badly must release its PR as surely as one that ends well, or its keys stay dead until a reload. */
  describe.each([
    {
      name: 'the POST answers 409',
      arrange: (): void => {
        answerPost = () => ({ status: 409, body: { error: 'Head branch was modified. Review and try the merge again.' } });
      },
      press: (): HTMLElement => action('futin/y#12', 'Merge'),
      says: 'Head branch was modified. Review and try the merge again.'
    },
    {
      // An auto-merge arm, not a merge: a merge that lands is drawn merged in place, with no keys to enable again.
      name: 'the /api/prs re-read rejects',
      arrange: (): void => {
        answerPost = () => ({ status: 200, body: { ok: true, outcome: 'auto-merge-enabled', pr: null, reread: true } });
        const ok = global.fetch;
        global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
          // The first read is the mount's; every later one is the write's re-read (or the poll), and it fails.
          if (String(input) === '/api/prs' && init?.method !== 'POST' && reads > 0) return Promise.reject(new Error('network down'));
          return (ok as jest.Mock)(input, init) as Promise<Response>;
        }) as unknown as typeof fetch;
      },
      press: (): HTMLElement => action('futin/y#12', 'Auto-merge'),
      says: 'auto-merge armed'
    }
  ])('when $name', ({ arrange, press, says }) => {
    it.each(['list', 'cards'] as const)('enables the keys again in %s once the write has settled', async (layout) => {
      storeLayout('cards');
      const { user } = await mount();
      arrange();
      await clickAndSettle(press());
      expect(posts).toHaveLength(1);
      expect(within(row('futin/y#12')).getByTestId('pr-outcome')).toHaveTextContent(says);

      // Cards is the layout the write started in, so it is reached by leaving and returning — the strip is a fresh mount either way.
      await switchTo(user, 'List');
      if (layout === 'cards') await switchTo(user, 'Cards');
      const strip = row('futin/y#12');
      expect(mainOf(strip)).toBeEnabled();
      expect(moreOf(strip)).toBeEnabled();
    });
  });
});

/* ---------------------------------------------------------------------------------------------------------------------------------------------------------
   Resolve conflicts (spec `2026-11-17-pr-conflict-resolve-design.md`, "The board"): the page reads the agents status for the gate, threads the run warning to
   the row in every layout, runs the dispatch through the same in-flight set as a write, and draws a refusal on the outcome line.
   ------------------------------------------------------------------------------------------------------------------------------------------------------- */

describe('PullRequestsView — Resolve conflicts', () => {
  const PR3 = pr({
    number: 3,
    title: 'Untangle the queue',
    author: 'di',
    head: 'backlog/3',
    headSha: '3'.repeat(40),
    base: 'main',
    url: 'https://github.com/futin/y/pull/3',
    mergeable: 'conflicting',
    mergeState: 'dirty',
    updatedAt: ago(30_000)
  });
  const KEY = 'futin/y#3';
  const DISPATCH = '/api/agents/dispatch-pr-resolve';
  const dispatches = () => posts.filter((p) => p.url === DISPATCH);
  /** A live run on `/p/y` whose queue holds item 3 at a held stage — the warning `prRunWarning` reads for head `backlog/3`. */
  const holdRun = (): void => {
    mockRuns.runs = [
      {
        runId: 'r1',
        project: '/p/y',
        status: 'running',
        base: 'main',
        queue: [{ id: '3', title: 'item 3', stage: RUN_HELD_STAGES[0] } as RunQueueItem],
        updatedAt: ago(5_000)
      } as OrchestratorRun
    ];
  };

  beforeEach(() => {
    payload.repos[1] = { ...payload.repos[1], prs: [PR3, PR12], total: 2 };
  });

  it("List: a run holding the PR's item is the Resolve row's reason", async () => {
    storeLayout('list');
    holdRun();
    await mount();
    const resolve = menuRow(strip(KEY), 'Resolve conflicts');
    expect(resolve).toHaveAttribute('aria-disabled', 'true');
    expect(resolve).toHaveAccessibleDescription('run in progress on this machine');
    fireEvent.click(resolve);
    expect(dispatches()).toEqual([]);
  });

  it('draws no Resolve row while dispatch is off (a hidden gate)', async () => {
    storeLayout('cards');
    agentsStatus = { ...agentsStatus, enabled: false };
    await mount();
    expect(() => menuRow(strip(KEY), 'Resolve conflicts')).toThrow();
    expect(within(strip(KEY)).getByRole('dialog', { name: 'Merge menu' })).not.toHaveTextContent('Resolve conflicts');
  });

  it('holds the PR in flight before the POST answers: the chevron is disabled, opens nothing, and one POST left (Review Focus 3)', async () => {
    storeLayout('cards');
    const ok = global.fetch;
    let release: (v: Response) => void = () => {};
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === DISPATCH) {
        posts.push({ url: DISPATCH, body: JSON.parse(String(init?.body)) as unknown });
        return new Promise<Response>((r) => {
          release = r;
        });
      }
      return (ok as jest.Mock)(input, init) as Promise<Response>;
    }) as unknown as typeof fetch;
    await mount();
    // Opened outside the async `act`: `menuRow`'s own sync `act` nested inside one would not commit the menu before it queries it.
    const resolveRow = menuRow(strip(KEY), 'Resolve conflicts');
    await act(async () => {
      fireEvent.click(resolveRow);
      await drain();
    });
    expect(chevron(KEY)).toBeDisabled();
    fireEvent.click(chevron(KEY));
    expect(within(strip(KEY)).queryByRole('dialog', { name: 'Merge menu' })).toBeNull();
    expect(dispatches()).toEqual([{ url: DISPATCH, body: { repo: 'futin/y', number: 3 } }]);
    expect(chevron('futin/y#12')).toBeEnabled();

    resolveStates = [{ repo: 'futin/y', number: 3, live: { sessionId: 's1' }, outcome: null }];
    await act(async () => {
      release({ ok: true, status: 202, json: () => Promise.resolve({ sessionId: 's1' }) } as Response);
      await drain();
    });
    await flush();
    // The flight is over, and the live resolve session that the re-read brought is the next move now: `Resolving…`, busy, so the split stays off under
    // that name for as long as the session lives (spec 2026-12-02-prs-track-redesign-design.md, "Next move").
    expect(mainHalf(KEY)).toHaveAccessibleName('Resolving… #3');
    expect(mainHalf(KEY)).toBeDisabled();
    expect(chevron(KEY)).toBeDisabled();
    // A dispatch that stood records no outcome line; the re-read's live state says it instead, and is now the row's reason.
    expect(within(row(KEY)).queryByTestId('pr-outcome')).toBeNull();
    expect(within(row(KEY)).getByTestId('pr-resolve')).toHaveTextContent('resolving…');
  });

  it("draws a refused POST's sentence verbatim on the outcome line, in the error kind, and re-reads", async () => {
    storeLayout('cards');
    const REFUSED = 'a resolve of futin/y#3 is already running — wait for it to finish';
    answerPost = (url) => (url === DISPATCH ? { status: 409, body: { error: REFUSED } } : { status: 200, body: {} });
    await mount();
    const before = reads;
    await clickAndSettle(menuRow(strip(KEY), 'Resolve conflicts'));
    expect(dispatches()).toHaveLength(1);
    const line = within(row(KEY)).getByTestId('pr-outcome');
    expect(line).toHaveTextContent(REFUSED);
    expect(line).toHaveClass('prs-outcome-error');
    expect(reads).toBe(before + 1);
    expect(chevron(KEY)).toBeEnabled();
  });

  it.each(['cards', 'list'] as const)(
    'a resolve state for a PR no repo lists renders nothing and throws nothing in %s (Review Focus 4)',
    async (layout) => {
      storeLayout(layout);
      resolveStates = [
        { repo: 'futin/y', number: 99, live: { sessionId: 's1' }, outcome: null },
        { repo: 'futin/gone', number: 1, live: null, outcome: { outcome: 'stopped', reason: 'x', fromSha: 'a', headSha: 'a', sessionId: null } }
      ];
      await mount();
      expect(screen.queryByTestId('pr-resolve')).toBeNull();
      expect(screen.queryByText(/resolve stopped/)).toBeNull();
    }
  );
});
