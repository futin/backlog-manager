/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import BoardView from '../../client/src/components/board/BoardView';
import { PlanReviewChip } from '../../client/src/components/board/PlanReviewChip';
import { daysAgoDate } from '../helpers/dates';
import { clearFilters, pickProject, pickStatus } from '../helpers/filter-bar';
import type { AgentsStatus, BacklogItem, OrchestratorRunsPayload, ProjectSummary, TicksPayload } from '../../shared/types';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';

/**
 * #367 — the band's plan-review reading, and the board half of Approve: the card's `Review plan` opens the item, and after an approval the open modal
 * draws the FRESH item from the re-read payload rather than the snapshot it was opened on.
 */
describe('PlanReviewChip', () => {
  const blocked = { projectPath: '/abs/alpha', name: 'alpha', count: 2, cap: 2, blocked: true };
  const under = { projectPath: '/abs/beta', name: 'beta', count: 1, cap: 3, blocked: false };

  it('draws nothing when there is nothing to say', () => {
    const { container } = render(<PlanReviewChip tallies={[]} projectValue={null} pressed={false} onToggle={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('paints the paused dot while a project in scope is at its cap, and titles every project', () => {
    render(<PlanReviewChip tallies={[blocked, under]} projectValue={null} pressed={false} onToggle={() => {}} />);
    const chip = screen.getByTestId('plan-review-chip');
    expect(chip).toHaveTextContent('3 plans awaiting review · tick blocked in alpha');
    expect(chip.querySelector('.ui-dot-paused')).not.toBeNull();
    expect(chip).toHaveAttribute('title', 'alpha: 2/2\nbeta: 1/3');
  });

  it('draws a toneless dot when the project in scope is under its cap', () => {
    render(<PlanReviewChip tallies={[blocked, under]} projectValue="/abs/beta" pressed={false} onToggle={() => {}} />);
    const chip = screen.getByTestId('plan-review-chip');
    expect(chip).toHaveTextContent('1/3 plan awaiting review');
    expect(chip.querySelector('.ui-dot-paused')).toBeNull();
    expect(chip.querySelector('.ui-dot')).not.toBeNull();
  });

  // #422: the label and the dot were scoped to the picked project and the title was not, so one control said two different things. The title now names only
  // the project in scope; the all-projects title is the `titles every project` case above, unchanged.
  it('titles only the picked project, under its cap', () => {
    render(<PlanReviewChip tallies={[blocked, under]} projectValue="/abs/beta" pressed={false} onToggle={() => {}} />);
    expect(screen.getByTestId('plan-review-chip')).toHaveAttribute('title', 'beta: 1/3');
  });

  it('titles only the picked project, at its cap', () => {
    render(<PlanReviewChip tallies={[blocked, under]} projectValue="/abs/alpha" pressed={false} onToggle={() => {}} />);
    expect(screen.getByTestId('plan-review-chip')).toHaveAttribute('title', 'alpha: 2/2');
  });

  it('titles a picked project with no cap known by its bare count', () => {
    const uncapped = { projectPath: '/abs/gamma', name: 'gamma', count: 1, cap: null, blocked: false };
    render(<PlanReviewChip tallies={[blocked, under, uncapped]} projectValue="/abs/gamma" pressed={false} onToggle={() => {}} />);
    expect(screen.getByTestId('plan-review-chip')).toHaveAttribute('title', 'gamma: 1');
  });

  it('is a button named by its reading, aria-pressed as told', () => {
    const { rerender } = render(<PlanReviewChip tallies={[blocked, under]} projectValue={null} pressed={false} onToggle={() => {}} />);
    const button = screen.getByRole('button', { name: '3 plans awaiting review · tick blocked in alpha' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    rerender(<PlanReviewChip tallies={[blocked, under]} projectValue={null} pressed onToggle={() => {}} />);
    expect(screen.getByRole('button', { name: '3 plans awaiting review · tick blocked in alpha' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('calls onToggle once per click', async () => {
    const onToggle = jest.fn();
    render(<PlanReviewChip tallies={[under]} projectValue={null} pressed={false} onToggle={onToggle} />);
    await userEvent.click(screen.getByTestId('plan-review-chip'));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('draws nothing with no tallies, whatever pressed says', () => {
    const { container } = render(<PlanReviewChip tallies={[]} projectValue={null} pressed onToggle={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('BoardView and plan review', () => {
  const PROJECTS: ProjectSummary[] = [
    {
      name: 'alpha',
      path: '/abs/alpha',
      createdAt: '2026-08-26T00:00:00.000Z',
      missing: false,
      counts: { bugs: 0, ideas: 0, tasks: 1, refactors: 0, 'out-of-scope': 0 },
      source: 'files',
      repo: null,
      polledAt: null,
      access: null,
      detail: null,
      interval: null
    }
  ];
  const AGENTS_STATUS: AgentsStatus = {
    enabled: true,
    reachable: true,
    remoteAnswer: true,
    spawnAvailable: true,
    spawnMaxPermission: 'auto',
    projectPaths: ['/abs/alpha']
  };
  const MARKED: BacklogItem = {
    id: '#41',
    title: 'a reviewed plan',
    created: daysAgoDate(2),
    tags: [],
    updated: '',
    lastCommit: '',
    phase: '',
    groomElapsed: 0,
    executeElapsed: 0,
    groomTokens: 0,
    executeTokens: 0,
    kind: '',
    section: 'tasks',
    status: 'open',
    project: 'alpha',
    projectPath: '/abs/alpha',
    groomed: true,
    started: '',
    path: 'gh:futin/x#41',
    source: 'github',
    url: 'https://github.com/futin/x/issues/41',
    assignee: null,
    untyped: false,
    planReview: true
  };
  const TICKS: TicksPayload = {
    config: { haltAfter: 3, maxPlans: 3, maxPrs: 2, lowRiskAutoMerge: false, maxUsage: null, maxPoints: null, source: 'default' },
    projects: [
      {
        root: '/abs/alpha',
        name: 'alpha',
        lock: null,
        recent: [],
        lastDecide: { at: new Date().toISOString(), verdict: 'idle', caps: { openPrs: 0, maxPrs: 3, planReview: 1, maxPlans: 1 } }
      }
    ]
  };

  const realFetch = global.fetch;
  let items: BacklogItem[];
  let posts: { url: string; body: unknown }[];

  beforeEach(() => {
    items = [MARKED];
    posts = [];
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init.body)) });
        // The server lifts the label; the board's next read carries the item without it.
        items = items.map(({ planReview: _gone, ...rest }) => rest);
        return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ id: '#41', planReview: false }) } as Response);
      }
      const payload: unknown = url.includes('/api/agents/status')
        ? AGENTS_STATUS
        : url.includes('/api/orchestrator/runs')
          ? ({ runs: [], starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload)
          : url.includes('/api/projects')
            ? PROJECTS
            : url.includes('/api/ticks')
              ? TICKS
              : url.includes('/api/items/body')
                ? null
                : { items, errors: [] };
      return Promise.resolve({ ok: true, json: () => Promise.resolve(payload), headers: { get: () => 'h1' }, text: () => Promise.resolve('## Plan\n\nthe plan') } as unknown as Response);
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
    localStorage.clear();
  });

  // All projects is the band's default scope, which sums counts and names the blocked project — the cap itself is the title's.
  it('reads the tick’s cap in the band', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByTestId('plan-review-chip')).toHaveTextContent('1 plan awaiting review · tick blocked in alpha'));
    expect(screen.getByTestId('plan-review-chip')).toHaveAttribute('title', 'alpha: 1/1');
  });

  it('opens the item from the card’s Review plan, and after Approve the modal draws the fresh item', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await userEvent.click(await screen.findByTestId('review-plan'));
    const approve = await screen.findByTestId('plan-approve');
    await userEvent.click(approve);
    await userEvent.click(screen.getByTestId('plan-approve-confirm-accept'));

    await waitFor(() => expect(screen.getByTestId('plan-approved')).toBeInTheDocument());
    expect(posts).toEqual([{ url: '/api/items/plan-review', body: { project: '/abs/alpha', id: '#41', planReview: false, ifBodyHash: 'h1' } }]);
    // The re-read landed: the band has nothing to say, the card offers execute again, and the modal's chip no longer gives the plan-review reason.
    await waitFor(() => expect(screen.queryByTestId('plan-review-chip')).toBeNull());
    expect(screen.queryByTestId('review-plan')).toBeNull();
    const modalChip = within(document.querySelector('.item-facts-dispatch') as HTMLElement).getByRole('button', { name: 'execute' });
    expect(modalChip.getAttribute('title') ?? '').not.toContain('this plan awaits review');
  });
});

/**
 * #387 — the `Awaiting review` filter: the band chip and the Filters panel's `Plan review` chip are two hands on one `useState` in BoardView, which narrows
 * the board to `awaitsPlanReview` items, composes with project, status and search, counts in the badge, is cleared by Clear all, and is never persisted.
 */
describe('BoardView plan-review filter', () => {
  const project = (name: string): ProjectSummary => ({
    name,
    path: `/abs/${name}`,
    createdAt: '2026-08-26T00:00:00.000Z',
    missing: false,
    counts: { bugs: 0, ideas: 0, tasks: 0, refactors: 0, 'out-of-scope': 0 },
    source: 'files',
    repo: null,
    polledAt: null,
    access: null,
    detail: null,
    interval: null
  });
  const card = (name: string, id: string, title: string, over: Partial<BacklogItem> = {}): BacklogItem => ({
    id,
    title,
    created: daysAgoDate(2),
    tags: [],
    updated: '',
    lastCommit: '',
    phase: '',
    groomElapsed: 0,
    executeElapsed: 0,
    groomTokens: 0,
    executeTokens: 0,
    kind: '',
    section: 'tasks',
    status: 'open',
    project: name,
    projectPath: `/abs/${name}`,
    groomed: true,
    started: '',
    path: `gh:futin/${name}${id}`,
    source: 'github',
    url: `https://github.com/futin/${name}/issues/${id.slice(1)}`,
    assignee: null,
    untyped: false,
    ...over
  });
  // Five open items in alpha, two of them awaiting review (a bug and a task), and one done task that still carries the mark.
  const ALPHA: BacklogItem[] = [
    card('alpha', '#1', 'marked bug', { section: 'bugs', planReview: true }),
    card('alpha', '#2', 'marked task', { planReview: true }),
    card('alpha', '#3', 'plain task one'),
    card('alpha', '#4', 'plain task two'),
    card('alpha', '#5', 'plain bug', { section: 'bugs' }),
    card('alpha', '#6', 'done marked task', { status: 'done', planReview: true })
  ];

  const realFetch = global.fetch;
  let projects: ProjectSummary[];
  let items: BacklogItem[];

  beforeEach(() => {
    projects = [project('alpha')];
    items = ALPHA;
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const payload: unknown = url.includes('/api/agents/status')
        ? ({ enabled: true, reachable: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto', projectPaths: projects.map((p) => p.path) } satisfies AgentsStatus)
        : url.includes('/api/orchestrator/runs')
          ? ({ runs: [], starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload)
          : url.includes('/api/projects')
            ? projects
            : url.includes('/api/ticks')
              ? ({ config: { haltAfter: 3, maxPlans: 3, maxPrs: 2, lowRiskAutoMerge: false, maxUsage: null, maxPoints: null, source: 'default' }, projects: [] } satisfies TicksPayload)
              : { items, errors: [] };
      return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) } as Response);
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
    localStorage.clear();
  });

  const titles = (): string[] => Array.from(document.querySelectorAll('.board-card-title'), (el) => el.textContent ?? '').sort();
  const ALL_OPEN = ['marked bug', 'marked task', 'plain bug', 'plain task one', 'plain task two'];
  const MARKED_OPEN = ['marked bug', 'marked task'];
  const panelChip = (): HTMLElement =>
    within(within(screen.getByRole('dialog', { name: 'Filters' })).getByRole('group', { name: 'Plan review' })).getByRole('button', {
      name: 'Awaiting review'
    });

  it('the band chip narrows to the open plan-review cards, and a second click restores the board', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    const chip = await screen.findByTestId('plan-review-chip');
    await waitFor(() => expect(titles()).toEqual(ALL_OPEN));

    await userEvent.click(chip);
    expect(titles()).toEqual(MARKED_OPEN);
    expect(screen.getByTestId('plan-review-chip')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Filters, 1 set' })).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('plan-review-chip'));
    expect(titles()).toEqual(ALL_OPEN);
    expect(screen.getByTestId('plan-review-chip')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
  });

  it('the panel’s Awaiting review chip is the same state as the band chip', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await screen.findByTestId('plan-review-chip');
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    expect(panelChip()).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(panelChip());
    expect(titles()).toEqual(MARKED_OPEN);
    expect(panelChip()).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('plan-review-chip')).toHaveAttribute('aria-pressed', 'true');
  });

  // #1043: the band beside this sentence says `2 plans awaiting review`, so an empty board under another filter must not say there are none.
  it('with Status Done it is empty, and says no matches while plans still wait', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await userEvent.click(await screen.findByTestId('plan-review-chip'));
    await pickStatus('Done');
    expect(titles()).toEqual([]);
    expect(screen.getByTestId('plan-review-chip')).toHaveTextContent('2 plans awaiting review');
    expect(screen.getByText('no matches')).toBeInTheDocument();
    expect(screen.queryByText('no plans awaiting review')).toBeNull();
    expect(screen.getByRole('button', { name: 'Filters, 2 set' })).toBeInTheDocument();
  });

  it('a search that hides the one waiting plan says no matches', async () => {
    items = ALPHA.filter((item) => item.id !== '#1');
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await userEvent.click(await screen.findByTestId('plan-review-chip'));
    await userEvent.type(screen.getByLabelText('Search items'), 'nothing is called this');
    expect(titles()).toEqual([]);
    expect(screen.getByText('no matches')).toBeInTheDocument();
  });

  it('a waiting plan that aged into Archive says no matches: the band still counts it', async () => {
    items = [card('alpha', '#1', 'marked bug', { section: 'bugs', planReview: true, created: daysAgoDate(90) }), card('alpha', '#3', 'plain task one')];
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await userEvent.click(await screen.findByTestId('plan-review-chip'));
    expect(titles()).toEqual([]);
    expect(screen.getByTestId('plan-review-chip')).toHaveTextContent('1 plan awaiting review');
    expect(screen.getByText('no matches')).toBeInTheDocument();
  });

  it('with no plan waiting it says there are none', async () => {
    items = ALPHA.map((item) => ({ ...item, planReview: undefined }));
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(titles()).toEqual(ALL_OPEN));
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    await userEvent.click(panelChip());
    expect(titles()).toEqual([]);
    expect(screen.getByText('no plans awaiting review')).toBeInTheDocument();
  });

  // #1043: a repo no poll has read yet lists no items, so an empty pile there is not a pile known to be empty.
  describe('with a repo no poll has read yet', () => {
    const tracked = (name: string, polledAt: string | null): ProjectSummary => ({
      ...project(name),
      source: 'github',
      repo: `futin/${name}`,
      polledAt,
      access: polledAt === null ? null : 'ok',
      interval: '1m'
    });
    const openOnlyWaiting = async (scope: string | null): Promise<void> => {
      items = ALPHA.map((item) => ({ ...item, planReview: undefined }));
      projects = [tracked('alpha', new Date().toISOString()), tracked('beta', null)];
      render(<OrchestratorRunsProvider><BoardView source="github" /></OrchestratorRunsProvider>);
      await waitFor(() => expect(titles()).toEqual(ALL_OPEN));
      if (scope !== null) await pickProject(scope);
      else await userEvent.click(screen.getByRole('button', { name: /^Filters/ }));
      await userEvent.click(panelChip());
      expect(titles()).toEqual([]);
    };

    it('says no matches with that repo picked', async () => {
      await openOnlyWaiting('beta');
      expect(screen.getByText('no matches')).toBeInTheDocument();
    });

    it('says no matches over all projects while one of them is unread', async () => {
      await openOnlyWaiting(null);
      expect(screen.getByText('no matches')).toBeInTheDocument();
    });

    it('says there are none with a repo picked that has been read', async () => {
      await openOnlyWaiting('alpha');
      expect(screen.getByText('no plans awaiting review')).toBeInTheDocument();
    });
  });

  it('Clear all turns it off along with the status', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await userEvent.click(await screen.findByTestId('plan-review-chip'));
    await pickStatus('Done');
    await clearFilters();
    expect(panelChip()).toHaveAttribute('aria-pressed', 'false');
    expect(within(within(screen.getByRole('dialog', { name: 'Filters' })).getByRole('group', { name: 'Status' })).getByRole('button', { pressed: true })).toHaveTextContent(
      'Open'
    );
    expect(titles()).toEqual(ALL_OPEN);
  });

  it('composes with the search, which is never counted', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await userEvent.click(await screen.findByTestId('plan-review-chip'));
    await userEvent.type(screen.getByLabelText('Search items'), 'marked bug');
    expect(titles()).toEqual(['marked bug']);
    expect(screen.getByRole('button', { name: 'Filters, 1 set' })).toBeInTheDocument();
  });

  it('leaves the picked project as it is', async () => {
    projects = [project('alpha'), project('beta')];
    items = [...ALPHA, card('beta', '#7', 'beta marked', { planReview: true }), card('beta', '#8', 'beta plain')];
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await screen.findByTestId('plan-review-chip');
    await pickProject('beta');
    await userEvent.click(screen.getByTestId('plan-review-chip'));
    expect(titles()).toEqual(['beta marked']);
    // The click outside closed the panel; reopen it to read the pick.
    if (screen.queryByRole('dialog', { name: 'Filters' }) === null) await userEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    expect(
      within(within(screen.getByRole('dialog', { name: 'Filters' })).getByRole('group', { name: 'Project' })).getByRole('button', { pressed: true })
    ).toHaveTextContent('beta');
  });

  it('is not persisted: a remount starts with it off, and it writes no storage key', async () => {
    const { unmount } = render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await screen.findByTestId('plan-review-chip');
    const keys = Object.keys(localStorage).sort();
    await userEvent.click(screen.getByTestId('plan-review-chip'));
    expect(titles()).toEqual(MARKED_OPEN);
    unmount();

    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(titles()).toEqual(ALL_OPEN));
    expect(screen.getByTestId('plan-review-chip')).toHaveAttribute('aria-pressed', 'false');
    expect(Object.keys(localStorage).sort()).toEqual(keys);
  });
});
