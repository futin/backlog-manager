/**
 * @jest-environment jsdom
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { readStyles, ruleBlock } from '../helpers/css-rule';

import ArchiveView from '../../client/src/components/archive/ArchiveView';
import rawFixture from '../fixtures/orchestrator-run.json';
import type {
  AgentsStatus,
  BacklogItem,
  ItemsIndex,
  OrchestratorRun,
  OrchestratorRunsPayload,
  ProjectSummary,
  RunQueueItem,
  RunStage,
  StartingRun
} from '../../shared/types';
import { daysAgoDate, daysAgoStamp } from '../helpers/dates';
import { clearFilters, pickProject } from '../helpers/filter-bar';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';

/*
 * Every clock-dependent fixture here is RELATIVE to the moment the suite runs,
 * for the reason board.test.tsx states at length: a literal date silently
 * changes meaning as the calendar moves past it, and this suite's whole subject
 * is a 30-day window. `STALE` is comfortably outside the default window and
 * `FRESH` comfortably inside it, so neither can land on the boundary on some
 * particular day of the year.
 *
 * The one exception is the month-grouping case below, which needs three
 * DIFFERENT months and therefore builds its stamps by walking backwards from
 * today — see its own comment.
 *
 * `daysAgoStamp` was this file's own `daysAgo` until bug-44 gave the idiom one home in `test/helpers/dates.ts`; the rename is the point of the move,
 * because `board.test.tsx` spelled its date-only sibling `daysAgoDate` and two near-identical names returning two different shapes is its own trap.
 */
const STALE = daysAgoStamp(90);
const FRESH = daysAgoStamp(1);

function fakeItem(over: Partial<BacklogItem>): BacklogItem {
  // Annotated, not inferred: without a contextual type the object literal's
  // `section`/`status` widen to plain `string`. Same reasoning board.test.tsx
  // gives for its own factory.
  const base: BacklogItem = {
    id: 'bug-1',
    title: 'a bug',
    created: daysAgoDate(200),
    started: '',
    tags: [],
    // Stale by default — this is the Archive suite, so the interesting fixture
    // is the one that belongs here and the exceptions say so explicitly.
    updated: STALE,
    lastCommit: '',
    phase: '',
    groomElapsed: 0,
    executeElapsed: 0,
    groomTokens: 0,
    executeTokens: 0,
    kind: '',
    section: 'bugs',
    status: 'open',
    project: 'alpha',
    projectPath: '/abs/alpha',
    groomed: false,
    path: '/abs/alpha/backlog/bugs/open/bug-1.md',
    source: 'files',
    url: null,
    assignee: null,
    untyped: false,
    ...over
  };
  // Derived after the spread so every fixture has a unique key — ArchiveView
  // keys each card on `path`, and ids are only sequential within one project.
  return { ...base, path: over.path ?? `${base.projectPath}/backlog/${base.section}/${base.status}/${base.id}.md` };
}

const PROJECTS: ProjectSummary[] = [
  {
    name: 'alpha',
    path: '/abs/alpha',
    createdAt: '2026-08-26T00:00:00.000Z',
    missing: false,
    counts: { bugs: 1, ideas: 1, tasks: 0, refactors: 1, 'out-of-scope': 1 },
    source: 'files',
    repo: null,
    polledAt: null,
    access: null,
    detail: null,
    interval: null
  },
  {
    name: 'beta',
    path: '/abs/beta',
    createdAt: '2026-08-26T00:00:00.000Z',
    missing: false,
    counts: { bugs: 1, ideas: 0, tasks: 0, refactors: 0, 'out-of-scope': 0 },
    source: 'files',
    repo: null,
    polledAt: null,
    access: null,
    detail: null,
    interval: null
  }
];

// A real answer rather than an off/unreachable stand-in, so every archived card
// gets an ENABLED dispatch control and the two promotion-path cases below are
// asserting what a working dashboard actually produces.
const AGENTS_STATUS: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: ['/abs/alpha', '/abs/beta']
};

type RunPayload = OrchestratorRunsPayload['runs'][number];

/** One fresh run for `/abs/alpha` holding exactly `id` at `stage`. Built off
 *  the contract fixture, like every other suite that needs a run payload.
 *  bug-11 is what gave this surface a reason to vary the runs it is handed:
 *  before it, the only thing reading them here was `runClaimBlock`, which no
 *  case in this file exercises. */
function runHolding(id: string, stage: RunStage, over: Partial<RunPayload> = {}): RunPayload {
  const fixture = rawFixture as OrchestratorRun;
  const entry: RunQueueItem = { ...fixture.queue[0], id, stage };
  return { ...fixture, project: '/abs/alpha', queue: [entry], fresh: true, pastRuns: 0, pauseRequested: false, stopRequested: false, ...over };
}

function stubItems(
  items: BacklogItem[],
  errors: string[] = [],
  runs: RunPayload[] = [],
  // bug-21: the payload's second array, which Archive's dispatch block now
  // reads too. Defaulted so every existing case is untouched.
  starting: StartingRun[] = []
) {
  const index: ItemsIndex = { items, errors };
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    const payload: unknown = url.includes('/api/agents/status')
      ? AGENTS_STATUS
      : url.includes('/api/orchestrator/runs')
        ? ({ runs, starting, remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload)
        : url.includes('/api/projects')
          ? PROJECTS
          : index;
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) } as Response);
  }) as jest.Mock;
}

/** The default corpus: one of each thing Archive has an opinion about. */
const ITEMS: BacklogItem[] = [
  fakeItem({ id: 'bug-1', title: 'stale bug' }),
  fakeItem({ id: 'bug-2', title: 'fresh bug', updated: FRESH }),
  fakeItem({ id: 'idea-1', title: 'stale idea', section: 'ideas', groomed: null }),
  fakeItem({ id: 'ref-1', title: 'stale refactor', section: 'refactors', groomed: null, kind: 'debt' }),
  fakeItem({ id: 'task-1', title: 'stale task', section: 'tasks', groomed: true }),
  fakeItem({ id: 'oos-1', title: 'declined thing', section: 'out-of-scope', status: 'terminal', groomed: null, updated: FRESH }),
  fakeItem({ id: 'bug-8', title: 'old fixed bug', status: 'done', groomed: true }),
  fakeItem({ id: 'ref-8', title: 'old done refactor', section: 'refactors', status: 'done', groomed: null }),
  fakeItem({ id: 'task-8', title: 'old done task', section: 'tasks', status: 'done', groomed: true }),
  fakeItem({ id: 'bug-3', title: 'stale beta bug', project: 'beta', projectPath: '/abs/beta' })
];

/*
 * Waits on the loading state clearing, not on a column appearing: several cases
 * below assert an EMPTY state, where no column ever renders. The title is no
 * use either — it is outside the fetch-state ladder and is on screen from the
 * first paint.
 */
async function renderArchive(items: BacklogItem[] = ITEMS, errors: string[] = [], runs: RunPayload[] = [], starting: StartingRun[] = []) {
  stubItems(items, errors, runs, starting);
  render(<OrchestratorRunsProvider><ArchiveView source="files" /></OrchestratorRunsProvider>);
  await waitFor(() => expect(screen.queryByText('loading…')).not.toBeInTheDocument());
}

/** The column with this heading, or a failure naming what was there instead.
 *  `board-col` rather than the `archive-col` hook this used until task-39:
 *  Archive draws the Board's own `BoardColumn` now, so the column element is
 *  the component's and carries the component's test id. That the two surfaces
 *  answer to one hook is the point — a second hook here would have been a
 *  second column. */
function column(label: string): HTMLElement {
  const cols = screen.getAllByTestId('board-col');
  const found = cols.find((c) => within(c).getByTestId('col-name').textContent === label);
  if (found === undefined) {
    throw new Error(`no ${label} column; found ${cols.map((c) => within(c).getByTestId('col-name').textContent).join(', ')}`);
  }
  return found;
}

beforeEach(() => {
  localStorage.clear();
});

describe('ArchiveView', () => {
  it("titles itself Archive and renders the design's four columns in order", async () => {
    await renderArchive();
    // Refactoring · Ideas · Bugs · Out of scope — three of the Board's sections
    // seen from the far side of the window, plus the one it has no column for.
    // No Tasks column: a task never leaves the Board, so one here could only
    // ever be empty.
    // The `Band` primitive's own title, not the `.board-title` div the old
    // toolbar carried — Archive opens on the same band every other page does
    // (DESIGN.md §8.2/§8.5).
    expect(screen.getByText('Archive')).toHaveClass('ui-band-title');
    expect(screen.getAllByTestId('board-col').map((c) => within(c).getByTestId('col-name').textContent)).toEqual([
      'Refactoring',
      'Ideas',
      'Bugs',
      'Out of scope'
    ]);
  });

  it('renders an out-of-scope item in its own column and in no other', async () => {
    await renderArchive();
    expect(within(column('Out of scope')).getByText('declined thing')).toBeInTheDocument();
    for (const label of ['Refactoring', 'Ideas', 'Bugs']) {
      expect(within(column(label)).queryByText('declined thing')).not.toBeInTheDocument();
    }
  });

  it('archives a rejection however recently it was touched', async () => {
    // `oos-1` above carries a FRESH stamp deliberately: an out-of-scope item is
    // here on the strength of the rejection, never on the strength of a date,
    // so the section arm of the predicate has no age in it at all.
    await renderArchive();
    expect(within(column('Out of scope')).getByText('declined thing')).toBeInTheDocument();
  });

  // Archive draws the Board's own card, so a score has to survive the move when a groomed bug ages out of the Board.
  it('keeps the points on a scored bug that aged into Archive', async () => {
    await renderArchive([fakeItem({ id: 'bug-7', title: 'a stale scored bug', groomed: true, points: 8 })]);
    const card = within(column('Bugs')).getByText('a stale scored bug').closest('.board-card')!;
    expect(Array.from(card.querySelectorAll('.ui-marker')).map((el) => el.textContent)).toEqual(['8 points', 'groomed']);
  });

  it('renders the stale open refactor, idea and bug', async () => {
    // The positive case. Without it every "does not appear" assertion below
    // would pass just as happily on an Archive that renders nothing at all.
    await renderArchive();
    expect(within(column('Refactoring')).getByText('stale refactor')).toBeInTheDocument();
    expect(within(column('Ideas')).getByText('stale idea')).toBeInTheDocument();
    expect(within(column('Bugs')).getByText('stale bug')).toBeInTheDocument();
  });

  /*
   * bug-11, from the side that proves the two surfaces stayed complementary.
   * The Board case (test/board/board.test.tsx) shows the card arriving there; this
   * one shows it leaving here, on the same predicate and the same payload. If
   * the exemption had been written into BoardView's filter instead of into
   * `leavesBoard`, this test is the one that would still be red — the item
   * would be in both surfaces at once, which is the single thing the shared
   * module exists to make impossible.
   */
  it('drops a stale bug a fresh run holds', async () => {
    await renderArchive(ITEMS, [], [runHolding('bug-1', 'dispatched')]);
    await waitFor(() => expect(within(column('Bugs')).queryByText('stale bug')).not.toBeInTheDocument());
    // The other stale sections are untouched — this is one item's run, not a
    // blanket "some run exists, empty the surface".
    expect(within(column('Ideas')).getByText('stale idea')).toBeInTheDocument();
  });

  /* The control for the case above, and its own test rather than a second half
     of it: `column()` searches the whole document, so a second `renderArchive`
     in one case mounts a second tree and every query keeps answering out of
     the first one. */
  it('keeps that same bug once the run holding it has gone stale', async () => {
    await renderArchive(ITEMS, [], [runHolding('bug-1', 'dispatched', { fresh: false })]);
    expect(within(column('Bugs')).getByText('stale bug')).toBeInTheDocument();
  });

  /* bug-21 — the fourth `runClaimBlock` caller, and not a theoretical one.
     A long-untouched GROOMED open bug sits HERE precisely while no run holds
     it (`leavesBoard` pulls it back to the Board the moment one does), so
     during the starting window it is both rendered on this surface and about
     to be queued — and its card here was dispatchable while the Board's
     equivalent was not. That is the half-fixed state Archive's own
     `runBlockFor` comment already records having been added to close, one
     window earlier. */
  it("disables a card's dispatch control while its project has a run starting", async () => {
    await renderArchive(ITEMS, [], [], [{ project: '/abs/alpha', requestedAt: new Date().toISOString() }]);

    const card = within(column('Bugs')).getByText('stale bug').closest('.board-card') as HTMLElement;
    const button = within(card).getByRole('button', { name: 'groom' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAttribute('title', 'an orchestrator run is starting for this project');
  });

  /* The project match is the same absolute-registry-path compare the rest of
     the block uses. Without this, a block applied to every card regardless
     would still pass the case above — and `beta`'s bug is the one card here
     that can tell the difference. */
  it("leaves another project's card alone while one project is starting", async () => {
    await renderArchive(ITEMS, [], [], [{ project: '/abs/alpha', requestedAt: new Date().toISOString() }]);

    const card = within(column('Bugs')).getByText('stale beta bug').closest('.board-card') as HTMLElement;
    expect(within(card).getByRole('button', { name: 'groom' })).toHaveAttribute('aria-disabled', 'false');
  });

  // The window moves under an open tab: the clock has to be read again with no remount, by its own slow tick and by a focus (#884).
  /* A groom of another machine that will come to a stale item. Archive reads no dashboards, so the reason never names the machine. */
  it("disables a card's dispatch control while another machine's groom has it queued", async () => {
    await renderArchive(ITEMS.map((i) => (i.title === 'stale bug' ? { ...i, queuedGroom: { session: 'far', host: 'pro-mac' } } : i)));

    const card = within(column('Bugs')).getByText('stale bug').closest('.board-card') as HTMLElement;
    const button = within(card).getByRole('button', { name: 'groom' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAttribute('title', "bug-1 is queued in another session's groom");
  });

  describe('an item that turns stale while the page is open', () => {
    // Half an hour short of the 30-day window, so it is on the Board at mount and Archive's one hour later.
    const almostStale = (): BacklogItem => fakeItem({ id: 'bug-5', title: 'nearly stale bug', updated: new Date(Date.now() - 30 * 86_400_000 + 1_800_000).toISOString() });
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('arrives on the hourly tick', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
      await renderArchive([almostStale()]);
      expect(screen.queryByText('nearly stale bug')).not.toBeInTheDocument();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_600_000);
      });
      expect(within(column('Bugs')).getByText('nearly stale bug')).toBeInTheDocument();
    });

    it('arrives on a window focus, without waiting for the tick', async () => {
      await renderArchive([almostStale()]);
      expect(screen.queryByText('nearly stale bug')).not.toBeInTheDocument();
      const later = Date.now() + 3_600_000;
      jest.spyOn(Date, 'now').mockImplementation(() => later);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(await screen.findByText('nearly stale bug')).toBeInTheDocument();
    });
  });

  it('renders no done item in any column, however old', async () => {
    // Done is not stale — it is finished. `isStale` answers false for it, so it
    // is in neither surface's columns and is reachable only through the Board's
    // own Done status filter. All three fixtures carry the 90-day stamp.
    await renderArchive();
    for (const title of ['old fixed bug', 'old done refactor', 'old done task']) {
      expect(screen.queryByText(title)).not.toBeInTheDocument();
    }
  });

  it('renders no stale task — a task never leaves the Board', async () => {
    await renderArchive();
    expect(screen.queryByText('stale task')).not.toBeInTheDocument();
  });

  it('renders no fresh item', async () => {
    await renderArchive();
    expect(within(column('Bugs')).queryByText('fresh bug')).not.toBeInTheDocument();
  });

  it('draws no tone on its columns: only the Jira shelves carry data-tone', async () => {
    await renderArchive();
    for (const c of screen.getAllByTestId('board-col')) expect(c).not.toHaveAttribute('data-tone');
  });

  // Archive's sticky `.archive-month` paints `--board`, which would read as a white band across a steel ground, so Archive never opts in.
  it('draws no ground on its columns', async () => {
    await renderArchive();
    for (const c of screen.getAllByTestId('board-col')) expect(c).not.toHaveAttribute('data-ground');
  });

  it('counts what each column actually holds', async () => {
    await renderArchive();
    // refactors 1, ideas 1, bugs 2 (alpha's stale one and beta's), oos 1.
    expect(screen.getAllByTestId('board-col').map((c) => within(c).getByTestId('col-count').textContent)).toEqual(['1', '1', '2', '1']);
  });

  it('offers search and the Filters button, and neither a sort control nor a Status group', async () => {
    await renderArchive();
    expect(screen.getByLabelText('Search items')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
    // Archive's contents are defined by staleness and rejection, not by status
    // — a Status group here would be a control that either does nothing or
    // contradicts the surface it sits on. Sort is absent because the month
    // grouping is the ordering: no button, and no `Sort: ...` label beside it.
    expect(screen.queryByRole('button', { name: 'Change sort' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Sort')).not.toBeInTheDocument();
    expect(screen.queryByText(/^Sort:/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const dialog = screen.getByRole('dialog', { name: 'Filters' });
    expect(within(dialog).getByRole('group', { name: 'Project' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('group', { name: 'Status' })).not.toBeInTheDocument();
    // The Board's hint says why ITS picks are single-select (Orchestrate needs one); Archive has no Orchestrate control, so the heading is the bare word.
    expect(within(dialog).queryByText(/Orchestrate needs one/)).not.toBeInTheDocument();
    // `getByText('Project')` alone matches the title's own span and so passes with any hint beside it; the heading ELEMENT's whole text is what says "bare".
    expect(within(dialog).getByText('Project').parentElement).toHaveTextContent(/^Project$/);
  });

  it('states the count across projects, and in the project once one is picked', async () => {
    await renderArchive();
    // alpha: stale bug, stale idea, stale refactor, declined thing; beta: stale beta bug.
    expect(screen.getByText('5 archived across 2 projects')).toBeInTheDocument();

    await pickProject('alpha');
    expect(screen.getByText('4 archived in alpha')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filters, 1 set' })).toBeInTheDocument();
  });

  // FilterBar keeps which panel is open in its own state, and a pick does not close it — so the pick must not remount the bar. Same element before and
  // after, so a remount that happened to reopen would still fail.
  it('picking a project keeps the popover open, as the same element', async () => {
    await renderArchive();
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const before = screen.getByRole('dialog', { name: 'Filters' });

    await pickProject('beta');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBe(before);
  });

  it('Clear all restores all projects and leaves the search alone', async () => {
    await renderArchive();
    await userEvent.type(screen.getByLabelText('Search items'), 'bug');
    await pickProject('alpha');
    expect(screen.getByRole('button', { name: 'Filters, 1 set' })).toBeInTheDocument();

    await clearFilters();
    const picks = within(screen.getByRole('dialog', { name: 'Filters' })).getByRole('group', { name: 'Project' });
    expect(within(picks).getByRole('button', { pressed: true })).toHaveTextContent('All projects');
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
    expect(screen.getByLabelText('Search items')).toHaveValue('bug');
    // 'bug' matches alpha's stale bug and beta's: both projects are back.
    expect(screen.getByText('2 archived across 2 projects')).toBeInTheDocument();
  });

  // The Board's fail-open rule, restated here: a stored path whose project has since been unregistered reads as All projects on the badge, the pressed
  // chip and the count line alike, and the surface is not emptied by it.
  it('a stale stored project path reads as All projects: no badge, All projects pressed, no suffix', async () => {
    localStorage.setItem('backlog-manager.project.files', JSON.stringify('/abs/gone'));
    await renderArchive();
    const button = screen.getByRole('button', { name: 'Filters' });
    expect(button.querySelector('.filter-bar-badge')).toBeNull();
    expect(screen.getByText('5 archived across 2 projects')).toBeInTheDocument();

    await userEvent.click(button);
    const picks = within(screen.getByRole('dialog', { name: 'Filters' })).getByRole('group', { name: 'Project' });
    expect(within(picks).getByRole('button', { pressed: true })).toHaveTextContent('All projects');
  });

  it('groups a column under month subheaders, newest month first', async () => {
    /*
     * Stamps walked back from today rather than written literally, so the three
     * months are always three DIFFERENT months whatever the date is: 40, 75 and
     * 110 days ago cannot collapse into one calendar month, and all three are
     * outside the 30-day window.
     */
    const items = [
      // Deliberately not in date order in the fixture, so the assertion is
      // about the grouping rather than about the fetch order surviving.
      fakeItem({ id: 'bug-2', title: 'middle', updated: daysAgoStamp(75) }),
      fakeItem({ id: 'bug-3', title: 'oldest', updated: daysAgoStamp(110) }),
      fakeItem({ id: 'bug-1', title: 'newest', updated: daysAgoStamp(40) })
    ];
    await renderArchive(items);

    const headings = within(column('Bugs'))
      .getAllByTestId('archive-month')
      .map((h) => h.textContent);
    expect(headings).toHaveLength(3);
    // Three distinct months, and the cards under them in the same descending
    // order — a heading order that was right while the cards underneath were
    // shuffled would pass a headings-only assertion.
    expect(new Set(headings).size).toBe(3);
    expect(
      within(column('Bugs'))
        .getAllByText(/newest|middle|oldest/)
        .map((c) => c.textContent)
    ).toEqual(['newest', 'middle', 'oldest']);
  });

  it('sorts an item with no dates at all into an "undated" group, last', async () => {
    /*
     * Only reachable in the Out of scope column, and that is worth stating: an
     * item with no usable stamp reads as FRESH to `isStale` (a malformed file
     * has to stay where someone will see it), so it can never arrive in
     * Archive's three stale columns. A rejection arrives on the strength of the
     * rejection alone, so it can — and the grouping has to have an answer for
     * it rather than a NaN month.
     */
    const items = [
      fakeItem({ id: 'oos-1', title: 'no stamps at all', section: 'out-of-scope', status: 'terminal', groomed: null, created: '', updated: '' }),
      fakeItem({ id: 'oos-2', title: 'dated rejection', section: 'out-of-scope', status: 'terminal', groomed: null, updated: daysAgoStamp(40) })
    ];
    await renderArchive(items);

    const headings = within(column('Out of scope'))
      .getAllByTestId('archive-month')
      .map((h) => h.textContent);
    expect(headings).toHaveLength(2);
    // Last, though '' sorts FIRST as a string — the rule groupByMonth has to
    // apply by hand.
    expect(headings[1]).toBe('undated');
    expect(
      within(column('Out of scope'))
        .getAllByText(/no stamps at all|dated rejection/)
        .map((c) => c.textContent)
    ).toEqual(['dated rejection', 'no stamps at all']);
  });

  it('offers groom on a stale card — the path that brings it back to the Board', async () => {
    await renderArchive();
    // A groom session's own start/stop refreshes `updated:`, and the item is on
    // the Board at the next load. The board itself writes nothing.
    const card = within(column('Bugs')).getByText('stale bug').closest('.board-card') as HTMLElement;
    expect(within(card).getByRole('button', { name: 'groom' })).toBeInTheDocument();
  });

  /* #350 — the Board's half of this was #367: `open` is the snapshot a click took, and the modal has to draw the fresh copy the payload carries now, or a
     refetch that changed the item leaves the modal on the old row until it is reopened. */
  it('draws the fresh copy of the open item after a refetch changes it', async () => {
    await renderArchive();
    await userEvent.click(within(column('Bugs')).getByText('stale bug').closest('.board-card') as HTMLElement);
    expect(document.querySelector('.item-body-title')).toHaveTextContent('stale bug');

    stubItems(ITEMS.map((i) => (i.id === 'bug-1' ? { ...i, title: 'renamed bug' } : i)));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    // The card proves the refetch landed, so a modal still on `stale bug` is the snapshot and not a payload that never arrived.
    await within(column('Bugs')).findByText('renamed bug');
    expect(document.querySelector('.item-body-title')).toHaveTextContent('renamed bug');
  });

  it('offers capture on a rejected card — the path that revives it as a new item', async () => {
    await renderArchive();
    // Not groom, and not a move: `moveItem` refuses every move out of
    // out-of-scope, so reviving a rejection is a NEW item citing `from: oos-1`.
    // The word comes from the same `deriveAction` the server re-derives and
    // 409s against.
    const card = within(column('Out of scope')).getByText('declined thing').closest('.board-card') as HTMLElement;
    expect(within(card).getByRole('button', { name: 'capture' })).toBeInTheDocument();
  });

  it('narrows to one project', async () => {
    await renderArchive();
    expect(within(column('Bugs')).getByText('stale beta bug')).toBeInTheDocument();
    await pickProject('alpha');
    expect(within(column('Bugs')).queryByText('stale beta bug')).not.toBeInTheDocument();
    expect(within(column('Bugs')).getByText('stale bug')).toBeInTheDocument();
  });

  it('narrows on title', async () => {
    await renderArchive();
    await userEvent.type(screen.getByLabelText('Search items'), 'refactor');
    expect(screen.getByText('stale refactor')).toBeInTheDocument();
    expect(screen.queryByText('stale bug')).not.toBeInTheDocument();
  });

  it('says "nothing archived yet" when the corpus holds nothing stale or rejected', async () => {
    // Distinct from "no matches" on purpose: this one is good news about the
    // backlog, not a narrowing accident, and telling the reader to adjust
    // controls that are working would be the wrong instruction.
    await renderArchive([fakeItem({ id: 'bug-2', title: 'fresh bug', updated: FRESH })]);
    expect(screen.getByText('nothing archived yet')).toBeInTheDocument();
  });

  it('says "no matches" when a filter empties a non-empty archive', async () => {
    await renderArchive();
    await userEvent.type(screen.getByLabelText('Search items'), 'zzzz');
    expect(screen.getByText('no matches')).toBeInTheDocument();
    expect(screen.queryByText('nothing archived yet')).not.toBeInTheDocument();
  });

  it('says "no items yet", not "nothing registered yet", when the source has registered projects and no items (final review I2)', async () => {
    // `PROJECTS` registers a files project, so this page's rail row is drawn: the registry is not what is empty, the project's store is.
    await renderArchive([]);
    expect(screen.getByText('no items yet')).toBeInTheDocument();
    expect(screen.queryByText('nothing registered yet')).not.toBeInTheDocument();
  });

  it('says "nothing registered yet" only when the source has no registered project', async () => {
    stubItems([]);
    (global.fetch as jest.Mock).mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      const payload: unknown = url.includes('/api/orchestrator/runs')
        ? ({ runs: [], starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload)
        : url.includes('/api/projects')
          ? []
          : url.includes('/api/agents/status')
            ? AGENTS_STATUS
            : ({ items: [], errors: [] } satisfies ItemsIndex);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) } as Response);
    });
    render(<OrchestratorRunsProvider><ArchiveView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('nothing registered yet')).toBeInTheDocument());
  });

  it("reports the registry's own warnings, since Archive can be the landing section", async () => {
    await renderArchive(ITEMS, ['/abs/alpha/backlog/ideas/open/idea-9-broken.md: frontmatter has no closing --- line']);
    expect(within(screen.getByTestId('board-warn')).getByText(/idea-9-broken/)).toBeInTheDocument();
  });

  it('opens the drawer from a card', async () => {
    await renderArchive();
    await userEvent.click(within(column('Bugs')).getByText('stale bug'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('stale bug');
  });

  /*
   * task-39 — the redraw. Archive reuses the Board's card and column language
   * (DESIGN.md §8.5) instead of a second one, so what these cases pin is that
   * the reuse is literal: the same component, the same ramp, and the one place
   * the two surfaces deliberately differ (the fourth column's dot).
   */

  /**
   * The ramp, left to right, in §8.2's order — and the fourth column NOT on it.
   *
   * Asserted as the four dot classes in column order rather than one at a time,
   * for the reason `board-column.test.tsx` gives about the Board's own four: the
   * ORDER is half the rule, and four correct hues in the wrong columns would
   * pass four separate assertions. The `out-of-scope` reading is the half this
   * surface owns — a rejection is a verdict rather than a type, so its dot is
   * `Dot`'s toneless `--ink3` base and carries no `ui-dot-ramp-*` class at all.
   */
  it('heads three columns with the type ramp and out-of-scope with no ramp at all', async () => {
    await renderArchive();
    const dots = screen.getAllByTestId('board-col').map((col) => (col.querySelector('.board-col-head .ui-dot') as HTMLElement).className);
    expect(dots.slice(0, 3)).toEqual([
      expect.stringContaining('ui-dot-ramp-refactors'),
      expect.stringContaining('ui-dot-ramp-ideas'),
      expect.stringContaining('ui-dot-ramp-bugs')
    ]);
    expect(dots[3]).not.toMatch(/ui-dot-ramp-/);
    expect(dots[3].split(' ')).toEqual(['ui-dot', 'ui-dot-8']);
  });

  /** The count is the Board's `Pill`, in the same span that pushes it right —
   *  the whole header, not just its dot, is the one the Board draws. */
  it('carries each column count in a neutral Pill pushed right', async () => {
    await renderArchive();
    for (const count of screen.getAllByTestId('col-count')) {
      expect(count).toHaveClass('board-col-pill');
      expect(count.querySelector('.ui-pill')).toHaveClass('ui-pill-neutral');
    }
  });

  /**
   * No live strip, ever, and the case is built for the one item that can reach
   * this surface WHILE a fresh run holds it: an out-of-scope one. Every other
   * column's contents arrive here by staleness, and `leavesBoard` already pulls
   * a held item back to the Board — so a rejection, which arrives by section
   * with no date in it at all, is the only fixture that can be both archived
   * and claimed at once. `ArchiveView` passes `ItemCard` no `run` prop, which is
   * the single reason the strip cannot paint; this is that reason asserted
   * rather than assumed.
   */
  it('paints no live strip on a card a fresh run is holding', async () => {
    await renderArchive(ITEMS, [], [runHolding('oos-1', 'dispatched')]);
    const card = within(column('Out of scope')).getByText('declined thing').closest('.board-card') as HTMLElement;
    expect(card.querySelector('.board-card-live')).toBeNull();
    // And nowhere else on the surface either — a strip drawn on some other
    // card would pass a card-scoped query.
    expect(document.querySelector('.board-card-live')).toBeNull();
  });

  /**
   * The month kicker's ordering is `groupByMonth`'s and stays `groupByMonth`'s
   * (the cases above assert it); what task-39 changed is only its face. Read off
   * the stylesheet rather than off a rendered element, because jsdom applies no
   * stylesheet — and read as the three things the redraw actually claims: 13/500
   * `--ink2` on the `--board` ground, with no rule under it.
   */
  it('draws the month kicker on the board ground with no rule under it', () => {
    const block = ruleBlock(readStyles(), '.archive-month') as string;
    expect(block).toMatch(/font-size: *13px/);
    expect(block).toMatch(/font-weight: *500/);
    expect(block).toMatch(/color: *var\(--ink2\)/);
    expect(block).toMatch(/background: *var\(--board\)/);
    expect(block).not.toMatch(/border/);
  });

  /**
   * "No new derivation" (task-39's own test case 12), as a source guard rather
   * than a behaviour: the three modules this surface reads — the staleness
   * split, the month grouping and the action derivation — each have one home,
   * and the failure this catches is a redraw that quietly grew a second copy of
   * one of them here. A behavioural test cannot catch that, because a correct
   * second copy behaves identically until the day the first one changes.
   *
   * The `tasks` half is the same rule from the other side: `leavesBoard` never
   * lets a task leave the Board, so a fifth column here could only ever stand
   * empty — and a diff that added one would have to have reimplemented the
   * predicate to make it possible.
   */
  it('imports its three derivations and reimplements none of them', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'client', 'src', 'components', 'archive', 'ArchiveView.tsx'), 'utf8');
    expect(src).toMatch(/import \{ groupByMonth \} from '\.\.\/\.\.\/lib\/item-month'/);
    expect(src).toMatch(/import \{ leavesBoard \} from '\.\.\/\.\.\/lib\/item-stale'/);
    // The action derivation reaches this view through `itemRunBlock` since #739 (Board and Archive share it), and that one home still calls the shared
    // `runClaimBlock` rather than restating it — so the guard follows the import one hop.
    expect(src).toMatch(/import \{[^}]*\bitemRunBlock\b[^}]*\} from '\.\.\/\.\.\/lib\/item-surface'/);
    expect(src).not.toMatch(/runClaimBlock/);
    const surface = readFileSync(join(__dirname, '..', '..', 'client', 'src', 'lib', 'item-surface.ts'), 'utf8');
    expect(surface).toMatch(/import \{ [^}]*\brunClaimBlock\b[^}]* \} from '\.\.\/\.\.\/\.\.\/shared\/agent'/);
    // The four columns, and no fifth: the section names this file lists are
    // exactly the four, with `tasks` absent.
    const sections = [...src.matchAll(/\{ section: '([a-z-]+)', label:/g)].map((m) => m[1]);
    expect(sections).toEqual(['refactors', 'ideas', 'bugs', 'out-of-scope']);
  });
});

/*
 * Source sections (Task 5): one ArchiveView draws ONE source. A `files`, B `github`, C `unsupported`, each with one archived item under a distinct title.
 */
describe('ArchiveView source filter', () => {
  const summary = (name: string, source: ProjectSummary['source']): ProjectSummary => ({ ...PROJECTS[0], name, path: `/abs/${name}`, source });
  const SRC_PROJECTS = [summary('fileproj', 'files'), summary('ghproj', 'github'), summary('oddproj', 'unsupported')];
  const SRC_ITEMS = [
    fakeItem({ id: 'bug-1', title: 'files stale', project: 'fileproj', projectPath: '/abs/fileproj' }),
    fakeItem({ id: 'bug-2', title: 'github stale', project: 'ghproj', projectPath: '/abs/ghproj', source: 'github' }),
    fakeItem({ id: 'bug-3', title: 'odd stale', project: 'oddproj', projectPath: '/abs/oddproj' })
  ];

  function stubSources(): void {
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const payload: unknown = url.includes('/api/agents/status')
        ? AGENTS_STATUS
        : url.includes('/api/orchestrator/runs')
          ? ({ runs: [], starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload)
          : url.includes('/api/projects')
            ? SRC_PROJECTS
            : ({ items: SRC_ITEMS, errors: ['/abs/fileproj/backlog/ideas/open/idea-9-broken.md: bad'] } satisfies ItemsIndex);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) } as Response);
    }) as jest.Mock;
  }

  it('files lists the files and unsupported projects archived items, and the count line names that set', async () => {
    stubSources();
    render(<OrchestratorRunsProvider><ArchiveView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('files stale')).toBeInTheDocument());
    expect(screen.getByText('odd stale')).toBeInTheDocument();
    expect(screen.queryByText('github stale')).not.toBeInTheDocument();
    expect(screen.getByText('2 archived across 2 projects')).toBeInTheDocument();
    expect(screen.getByTestId('board-warn')).toHaveTextContent('idea-9-broken.md: bad');
  });

  it('github lists only the github archived items, with no files warnings', async () => {
    stubSources();
    render(<OrchestratorRunsProvider><ArchiveView source="github" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('github stale')).toBeInTheDocument());
    expect(screen.queryByText('files stale')).not.toBeInTheDocument();
    expect(screen.queryByText('odd stale')).not.toBeInTheDocument();
    expect(screen.getByText('1 archived across 1 project')).toBeInTheDocument();
    expect(screen.queryByTestId('board-warn')).not.toBeInTheDocument();
  });

  it('a stored project pick that belongs to the other source falls open to all on this page', async () => {
    localStorage.setItem('backlog-manager.project.github', JSON.stringify('/abs/fileproj'));
    stubSources();
    render(<OrchestratorRunsProvider><ArchiveView source="github" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('github stale')).toBeInTheDocument());
    expect(screen.getByText('1 archived across 1 project')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filters' }).querySelector('.filter-bar-badge')).toBeNull();
  });
});

/*
 * #848 — Archive's `ItemModal` offers the writes the Board's does. An aged plan-review bug leaves the Board (`leavesBoard` exempts only tasks and live or
 * run-held items), so its card here offered `Review plan` and opened a modal with no way to approve: `onApproved` and `onLifted` are optional, their absence
 * means "draw no control", and each had been handed to BoardView's mount alone.
 */
describe('ArchiveView item modal writes', () => {
  const GH_PROJECT: ProjectSummary = { ...PROJECTS[0], name: 'ghproj', path: '/abs/ghproj', source: 'github', repo: 'futin/x' };
  const trackerBug = (over: Partial<BacklogItem> = {}): BacklogItem =>
    fakeItem({
      id: '#41',
      title: 'aged bug',
      project: 'ghproj',
      projectPath: '/abs/ghproj',
      groomed: true,
      path: 'gh:futin/x#41',
      source: 'github',
      url: 'https://github.com/futin/x/issues/41',
      ...over
    });

  let posts: { url: string; body: unknown }[];
  let itemReads: number;

  /** Mounts Archive on `before`; the first POST switches the index to `after`, so a modal or column drawing `after` proves the re-read happened. */
  async function renderWith(before: BacklogItem, after: BacklogItem = before): Promise<void> {
    posts = [];
    itemReads = 0;
    let current = before;
    const answer = (payload: unknown): Promise<Response> =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload), headers: { get: () => 'h1' }, text: () => Promise.resolve('the plan body') } as unknown as Response);
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init.body)) });
        current = after;
        return answer({ id: before.id });
      }
      if (url === '/api/items') {
        itemReads += 1;
        return answer({ items: [current], errors: [] } satisfies ItemsIndex);
      }
      if (url.startsWith('/api/items/held')) return answer({ branch: false, tree: false });
      if (url.includes('/api/agents/status')) return answer({ ...AGENTS_STATUS, projectPaths: ['/abs/alpha', '/abs/ghproj'] } satisfies AgentsStatus);
      if (url.includes('/api/orchestrator/runs')) {
        return answer({ runs: [], starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload);
      }
      if (url.includes('/api/projects')) return answer([...PROJECTS, GH_PROJECT]);
      return answer({});
    }) as jest.Mock;
    render(<OrchestratorRunsProvider><ArchiveView source={before.source === 'github' ? 'github' : 'files'} /></OrchestratorRunsProvider>);
    await screen.findByText(before.title);
  }

  async function openModal(title: string): Promise<HTMLElement> {
    await userEvent.click(screen.getByText(title));
    await screen.findByText('the plan body');
    return screen.getByRole('dialog');
  }

  it('approves a stale plan-review bug from the modal its Review plan opens, once, and reads the board again', async () => {
    // The approval touches the issue, so the fresh copy is unmarked AND recent: it leaves Archive while its modal stays open on the note.
    await renderWith(trackerBug({ planReview: true }), trackerBug({ updated: FRESH }));
    await userEvent.click(await screen.findByRole('button', { name: 'Review plan' }));
    await screen.findByText('the plan body');
    const modal = screen.getByRole('dialog');
    const readsBefore = itemReads;

    await userEvent.click(within(modal).getByTestId('plan-approve'));
    await userEvent.click(within(modal).getByTestId('plan-approve-confirm-accept'));

    await waitFor(() => expect(document.querySelector('.board-card')).toBeNull());
    expect(within(modal).getByTestId('plan-approved')).toHaveTextContent('plan approved');
    expect(posts).toEqual([{ url: '/api/items/plan-review', body: { project: '/abs/ghproj', id: '#41', planReview: false, ifBodyHash: 'h1' } }]);
    expect(itemReads).toBe(readsBefore + 1);
  });

  it('offers Copy prompt, not a write, on a stale plan-review bug of a files project', async () => {
    await renderWith(fakeItem({ title: 'aged files bug', groomed: true, planReview: true }));
    const modal = await openModal('aged files bug');
    expect(within(modal).getByTestId('plan-approve-copy')).toHaveTextContent('Copy prompt');
    expect(within(modal).queryByTestId('plan-approve')).toBeNull();
  });

  it('lifts a stale in-review label no open PR answers for, and reads the board again', async () => {
    await renderWith(trackerBug({ inReview: true, inReviewNoPr: true }), trackerBug({ updated: FRESH }));
    const modal = await openModal('aged bug');
    const readsBefore = itemReads;

    await userEvent.click(within(modal).getByTestId('review-lift'));
    await userEvent.click(within(modal).getByTestId('review-lift-confirm-accept'));

    await waitFor(() => expect(document.querySelector('.board-card')).toBeNull());
    expect(within(modal).getByTestId('review-lifted')).toHaveTextContent('review lifted');
    expect(posts).toEqual([{ url: '/api/items/review', body: { project: '/abs/ghproj', id: '#41', inReview: false } }]);
    expect(itemReads).toBe(readsBefore + 1);
  });

  // Lift is drawn on an open item only, so a label that blocked a rejection's capture could not be cleared from the board at all (#995).
  it('offers an enabled capture on a rejected issue still labelled in-review', async () => {
    const review = { inReview: true as const, inReviewNoPr: true as const, reviewWork: { host: 'linux', onOrigin: null } };
    await renderWith(trackerBug({ section: 'out-of-scope', status: 'terminal', groomed: null, ...review }));
    expect(await screen.findByRole('button', { name: 'capture' })).toBeEnabled();
    expect(screen.queryByText(/in review, but no open PR/)).toBeNull();
  });

  it('draws neither control on a stale bug that carries neither mark', async () => {
    await renderWith(trackerBug());
    const modal = await openModal('aged bug');
    expect(within(modal).queryByTestId('plan-approve')).toBeNull();
    expect(within(modal).queryByTestId('review-lift')).toBeNull();
  });

  // A held OPEN item never reaches Archive, so the fixture is the one that can: a rejection arrives by section, whatever claim it still carries.
  it('never draws the claim-release control', async () => {
    const holder = { session: 'b1c2d3e4-5555-6666-7777-888899990000', host: 'laptop', heartbeat: new Date().toISOString() };
    await renderWith(trackerBug({ section: 'out-of-scope', status: 'terminal', groomed: null, holder }));
    const modal = await openModal('aged bug');
    expect(within(modal).queryByTestId('claim-release')).toBeNull();
  });
});

/**
 * #848 — every `<ItemModal` mount passes what the others pass. `ItemModal`'s callbacks are optional and an absent one silently draws no control, so a prop
 * added to one mount alone compiles, renders and says nothing (#368 and #610 both did exactly that). Read from the parsed source rather than by regex: the
 * props carry arrow functions and comments, either of which holds a `>`.
 */
describe('every ItemModal mount passes the same props', () => {
  /** What a mount leaves out on purpose, by file. A stale entry — the mount passes it after all, or no other mount does — fails too. */
  const EXCEPTIONS: Record<string, Record<string, string>> = {
    'components/archive/ArchiveView.tsx': {
      onReleased: 'an item with an abandoned claim never leaves the Board, so Archive has no claim-release control',
      queuedBehind: 'read by the claim-release control alone: how many more items a Stop & release ends the session for',
      remoteHosts: 'read by the claim-release control alone',
      trackerLine: 'the poll-age line is the Board’s reading; Archive prints none'
    }
  };
  const ROOT = join(__dirname, '..', '..', 'client', 'src');

  function mounts(): { file: string; props: string[] }[] {
    const found: { file: string; props: string[] }[] = [];
    for (const name of readdirSync(ROOT, { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.tsx')) continue;
      const file = name.replace(/\\/g, '/');
      const source = ts.createSourceFile(file, readFileSync(join(ROOT, name), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (node: ts.Node): void => {
        if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText() === 'ItemModal') {
          // A spread's text (`{...rest}`) stands in as a prop no other mount has, so it fails here instead of hiding what it carries.
          found.push({ file, props: node.attributes.properties.map((p) => (ts.isJsxAttribute(p) ? p.name.getText() : p.getText())) });
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    return found;
  }

  it('except the listed ones, each with its reason', () => {
    const all = mounts();
    expect(all.map((m) => m.file).sort()).toEqual(expect.arrayContaining(['components/archive/ArchiveView.tsx', 'components/board/BoardView.tsx']));
    const union = [...new Set(all.flatMap((m) => m.props))];
    const missing = all.map((m) => ({ file: m.file, missing: union.filter((p) => !m.props.includes(p)).sort() }));
    expect(missing).toEqual(all.map((m) => ({ file: m.file, missing: Object.keys(EXCEPTIONS[m.file] ?? {}).sort() })));
  });
});
