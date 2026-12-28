/**
 * @jest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { ReactNode } from 'react';

import { JiraAgentDeck } from '../../client/src/components/jira/JiraAgentDeck';
import { JiraCard } from '../../client/src/components/jira/JiraCard';
import { JiraIssueList } from '../../client/src/components/jira/JiraIssueList';
import { GitlabContext } from '../../client/src/hooks/GitlabContext';
import { JiraContext } from '../../client/src/hooks/JiraContext';
import { JiraSessionsContext } from '../../client/src/hooks/JiraSessionsContext';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { TableColumnsProvider } from '../../client/src/hooks/TableColumnsContext';
import { laneBoard, laneViews } from '../../client/src/lib/jira-lanes';
import type { DeckEntry } from '../../client/src/lib/jira-deck';
import type { GitlabMr, GitlabReview, GitlabPayload, GitlabProjectView, GitlabStatus, JiraBoard, JiraIssue, JiraStatusPayload } from '../../shared/types';
import { daysAgoStamp } from '../helpers/dates';
import { settle } from '../helpers/settle';
import type { ColumnWidths, TableColumnsValue, TableId } from '../../shared/table-columns';

/**
 * The board's delivery surfaces (GitLab connection spec §7.2 and §7.3; mocks `Cards.dc.html` and `List.dc.html`): the MR chip in a shelf card's marker row and
 * on a deck card, and the List's Delivery column. Each component is rendered alone under the RAW contexts the shell would fill — `GitlabContext` with a
 * payload in hand, so no fetch runs — and every word asserted is `lib/delivery.ts`'s, whose own cases live in `delivery-lib.test.ts`: what this suite owns is
 * WHERE each surface draws it, and that a surface draws nothing it should not. The band's GitLab line is in `jira-board.test.tsx`'s band block.
 *
 * MR stamps are relative to the real clock (the ages are never asserted here); the issues' `created`/`updated` go through `daysAgoStamp` for the fixture-clock
 * guard.
 */

const now = Date.now();
const ago = (minutes: number): string => new Date(now - minutes * 60_000).toISOString();

function mr(over: Partial<GitlabMr> = {}): GitlabMr {
  const iid = over.iid ?? 412;
  return {
    project: 'development/backend/microservice',
    iid,
    title: `change ${iid}`,
    webUrl: `https://gitlab.example.test/development/backend/microservice/-/merge_requests/${iid}`,
    state: 'opened',
    draft: false,
    sourceBranch: `change-${iid}`,
    targetBranch: 'develop',
    createdAt: ago(120),
    updatedAt: ago(30),
    mergedAt: null,
    headSha: null,
    pipeline: 'success',
    changes: null,
    keys: ['TIMIFY-123'],
    review: null,
    ...over
  };
}

const MICRO: GitlabProjectView = { path: 'development/backend/microservice', repo: 'microservice', polledAt: ago(5), capped: false, failed: false, repos: [] };

function gitlabStatus(over: Partial<GitlabStatus> = {}): GitlabStatus {
  return {
    state: 'connected',
    site: 'gitlab.example.test',
    malformedSite: false,
    user: { username: 'ada', name: 'Ada' },
    httpStatus: null,
    reason: null,
    armed: true,
    retryAt: null,
    mappedRepos: 1,
    foundHosts: [],
    problems: [],
    interval: '1m',
    ...over
  };
}

function payload(mrs: GitlabMr[], jiraProjects: Record<string, GitlabProjectView[]> = { TIMIFY: [MICRO] }, st: Partial<GitlabStatus> = {}): GitlabPayload {
  return { status: gitlabStatus(st), jiraProjects, mrs };
}

function issue(key: string, over: Partial<JiraIssue> = {}): JiraIssue {
  return {
    key,
    id: `id-${key}`,
    url: `https://acme.atlassian.net/browse/${key}`,
    summary: `summary of ${key}`,
    project: { key: key.split('-')[0], name: key.split('-')[0] },
    type: { name: 'Story', level: 0, subtask: false },
    status: { name: 'In Progress', category: 'indeterminate' },
    priority: null,
    assignee: null,
    reporter: null,
    parent: null,
    subtasks: 0,
    labels: [],
    sprint: null,
    created: daysAgoStamp(10),
    updated: daysAgoStamp(1),
    resolved: null,
    ...over
  };
}

const sub = (key: string, parent: string, over: Partial<JiraIssue> = {}): JiraIssue =>
  issue(key, { type: { name: 'Sub-task', level: -1, subtask: true }, parent: { key: parent, summary: `summary of ${parent}`, type: null, status: null }, ...over });
const done = { status: { name: 'Done', category: 'done' as const } };

function jiraStatus(): JiraStatusPayload {
  return {
    configured: true,
    configUnreadable: null,
    site: 'acme.atlassian.net',
    me: null,
    tokenKind: 'classic',
    access: 'ok',
    detail: null,
    boards: [],
    repos: { TIMIFY: ['/r/timify'], PAY: ['/r/pay'] },
    repoDefaults: {},
    projects: [],
    skills: [],
    calls: { sweep: 0, last429At: null },
    live: {},
    armed: true,
    home: '/home/ada',
    mentions: null
  };
}

function shell(data: GitlabPayload | null, children: ReactNode) {
  return render(
    <SettingsProvider>
      <JiraContext.Provider value={{ data: jiraStatus(), loading: false, error: false, reload: jest.fn() }}>
        <JiraSessionsContext.Provider value={{ data: null, error: null, reload: jest.fn(() => Promise.resolve()) }}>
          <GitlabContext.Provider value={{ data, error: null, refresh: () => Promise.resolve(data) }}>{children}</GitlabContext.Provider>
        </JiraSessionsContext.Provider>
      </JiraContext.Provider>
    </SettingsProvider>
  );
}

const OPEN_REVIEW: GitlabReview = {
  open: 2,
  resolved: 25,
  worst: 'major',
  bySeverity: { critical: 0, major: 1, minor: 1, trivial: 0, other: 0 },
  triggeredAt: ago(30),
  landedAt: ago(4),
  commitsSince: 0,
  capped: false,
  readAt: ago(1),
  failed: false
};

const BOARD: JiraBoard = { id: 'b1', name: 'Timify', roots: [], queries: [], interval: '5m' };

/** One lane card for `top` — no parent, no session, as a card in the `No parent` lane draws. */
function drawCard(top: JiraIssue, data: GitlabPayload | null) {
  return shell(
    data,
    <JiraCard issue={top} board={BOARD} me={null} now={now} parent={null} session={null} ended={[]} trees={[]} onOpen={jest.fn()} onRun={jest.fn()} />
  );
}

const markers = (): HTMLElement => screen.getByTestId('marker-row');
const chips = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('.jira-mr-chip'));

afterEach(cleanup);

describe('the lane card’s MR chip', () => {
  it('draws the lead MR in the marker row, before Run ▾', () => {
    drawCard(issue('TIMIFY-123'), payload([mr({ iid: 415, pipeline: 'failed' })]));
    const chip = within(markers()).getByText('!415 · ✕ pipeline failed');
    expect(chip).toHaveAttribute('data-tone', 'red');
    expect(chip).not.toHaveAttribute('title');
    const run = within(markers()).getAllByRole('button')[0];
    // DOCUMENT_POSITION_FOLLOWING: Run ▾ comes after the chip, so the chip ellipsises before Run gives any width.
    expect(chip.compareDocumentPosition(run) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('adds the amber `not merged` chip to a done ticket whose own lead MR is open', () => {
    drawCard(issue('TIMIFY-123', done), payload([mr({ iid: 401 })]));
    expect(within(markers()).getByText('!401 · ✓ pipeline')).toBeInTheDocument();
    expect(within(markers()).getByText('not merged')).toHaveAttribute('data-tone', 'amber');
  });

  it('marks an inherited MR `via <PARENT-KEY>` and never raises `not merged` for it', () => {
    drawCard(sub('TIMIFY-131', 'TIMIFY-100', done), payload([mr({ iid: 401, keys: ['TIMIFY-100'] })]));
    expect(within(markers()).getByText('!401 · ✓ pipeline')).toHaveAttribute('title', 'via TIMIFY-100');
    expect(screen.queryByText('not merged')).toBeNull();
  });

  it('draws nothing for a known ticket with no MR — no chip, and no `no MR` text', () => {
    drawCard(issue('TIMIFY-123'), payload([mr({ keys: ['TIMIFY-999'] })]));
    expect(chips()).toEqual([]);
    expect(screen.queryByText(/no MR/)).toBeNull();
  });

  it('draws nothing on a parent whose child has an MR and the parent none — the chip is the issue’s own', () => {
    const top = issue('TIMIFY-100');
    drawCard(top, payload([mr({ iid: 415, keys: ['TIMIFY-131'] })]));
    expect(chips()).toEqual([]);
  });

  it('draws nothing while GitLab is unconfigured, and nothing for a project that maps no GitLab project', () => {
    drawCard(issue('TIMIFY-123'), payload([mr()], {}, { state: 'unconfigured', armed: false }));
    expect(chips()).toEqual([]);
    cleanup();
    drawCard(issue('PAY-120'), payload([mr({ keys: ['PAY-120'] })]));
    expect(chips()).toEqual([]);
  });
});

describe('the review chip (CodeRabbit spec §5.3, variant X)', () => {
  it('the card’s chip reads `!<iid> · <n> to fix` in amber, with nothing added beside it', () => {
    drawCard(issue('TIMIFY-123'), payload([mr({ iid: 15958, review: OPEN_REVIEW })]));
    expect(chips().map((c) => c.textContent)).toEqual(['!15958 · 2 to fix']);
    expect(chips()[0]).toHaveAttribute('data-tone', 'amber');
  });
});

describe('the deck card’s MR chip', () => {
  it('reads the session’s own ticket — a child’s MR, not its parent’s', () => {
    const child = sub('TIMIFY-131', 'TIMIFY-100');
    const entry: DeckEntry = {
      id: 'TIMIFY-131',
      state: 'starting',
      group: 'other',
      issue: child,
      parent: child.parent,
      link: null,
      starting: { name: 'timify-131', sessionId: null, startedAt: ago(1), repo: '/r/timify', starting: true },
      startedAt: ago(1),
      since: ago(1)
    };
    shell(
      payload([mr({ iid: 401, keys: ['TIMIFY-100'] }), mr({ iid: 415, keys: ['TIMIFY-131'] })]),
      <JiraAgentDeck entries={[entry]} now={now} onOpenIssue={jest.fn()} />
    );
    const card = screen.getByRole('article', { name: 'Session on TIMIFY-131' });
    expect(within(card).getByText('!415 · ✓ pipeline')).toBeInTheDocument();
    expect(within(card).queryByText(/!401/)).toBeNull();
  });
});

// #644: the deck card's type mark was the one hand-written tile #473's `data-tone` never reached — a bare glyph with no tile and no tint. It is the board
// card's `IssueTypeTile` now, so the two heads draw one type the same way.
describe('the deck card’s type tile', () => {
  const deckOf = (key: string, type: JiraIssue['type']): DeckEntry => ({
    id: key,
    state: 'starting',
    group: 'other',
    issue: issue(key, { type }),
    parent: null,
    link: null,
    starting: { name: key.toLowerCase(), sessionId: null, startedAt: ago(1), repo: '/r/timify', starting: true },
    startedAt: ago(1),
    since: ago(1)
  });

  it.each([
    ['Bug', 'bug'],
    ['Story', 'story'],
    ['Task', 'neutral']
  ])('a %s draws a tinted tile with data-tone="%s"', (name, tone) => {
    shell(null, <JiraAgentDeck entries={[deckOf('TIMIFY-7', { name, level: 0, subtask: false })]} now={now} onOpenIssue={jest.fn()} />);
    const card = screen.getByRole('article', { name: 'Session on TIMIFY-7' });
    const tile = card.querySelector('.jira-card-head [data-tone]');
    expect(tile).not.toBeNull();
    expect(tile).toHaveAttribute('data-tone', tone);
    expect(tile).toHaveAttribute('title', name);
  });
});

describe('the List’s Delivery column', () => {
  /* The List as the page draws it — the loaded issues as lanes, nothing filtered, every lane open — without the page around it: the folds and the off-board
     read are the page's hooks, so they are stood in for here; the Delivery cell reads neither. */
  function drawList(issues: JiraIssue[], data: GitlabPayload | null, wrap: (list: ReactNode) => ReactNode = (list) => list) {
    const lanes = laneBoard(issues);
    return shell(
      data,
      wrap(
      <JiraIssueList
        views={laneViews(lanes, () => true)}
        folds={{ isOpen: () => true, toggle: () => {}, locked: false }}
        sessions={new Map()}
        parentOf={lanes.parentOf}
        site="acme.atlassian.net"
        read={{ reading: null, failed: null, ask: jest.fn() }}
        now={now}
        filtered={false}
        onOpenIssue={jest.fn()}
        onRun={jest.fn()}
      />
      )
    );
  }
  const headers = (): string[] => screen.getAllByRole('columnheader').map((h) => h.textContent || h.getAttribute('aria-label') || '');
  /** The Delivery cell of `key`'s row, found by the column's index in the head — so a cell is never read from the wrong column. */
  const cell = (key: string): HTMLElement => {
    const at = headers().indexOf('Delivery');
    const row = document.querySelector(`tr[data-key="${key}"]`);
    if (at < 0 || row === null) throw new Error(`no Delivery cell for ${key}`);
    return row.querySelectorAll<HTMLElement>('td')[at];
  };

  it('puts Delivery after Status, between it and Priority', () => {
    drawList([issue('TIMIFY-123')], payload([mr()]));
    expect(headers()).toEqual(['Type', 'Status', 'Key', 'Summary', 'Updated', 'Delivery', 'Session', 'Assignee', 'Sprint', 'Priority', 'Run']);
  });

  it('draws the lead MR as a link out, its word, and `+N MR` for the others', () => {
    drawList([issue('TIMIFY-123')], payload([mr({ iid: 412 }), mr({ iid: 420, updatedAt: ago(300) })]));
    const c = cell('TIMIFY-123');
    const link = within(c).getByRole('link', { name: '!412' });
    expect(link).toHaveAttribute('href', 'https://gitlab.example.test/development/backend/microservice/-/merge_requests/412');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noreferrer');
    expect(within(c).getByText('pipeline passed')).toHaveAttribute('data-tone', 'green');
    expect(within(c).getByText('+1 MR')).toBeInTheDocument();
    expect(c.querySelector('.jira-dlv-track')).not.toBeNull();
  });

  it('draws the review’s word beside the link and five dots in the compact track', () => {
    drawList([issue('TIMIFY-123', done)], payload([mr({ iid: 15958, review: OPEN_REVIEW })]));
    const c = cell('TIMIFY-123');
    expect(within(c).getByRole('link', { name: '!15958' })).toBeInTheDocument();
    expect(within(c).getByText('2 to fix')).toHaveAttribute('data-tone', 'amber');
    expect(c.querySelectorAll('.jira-dlv-cell')).toHaveLength(5);
    expect(c.querySelector('.jira-dlv-track')?.children[2].querySelector('.jira-dlv-dot')).toHaveAttribute('data-mark', 'amber');
  });

  it('adds `not merged` after the word on a done row whose own lead MR is open', () => {
    drawList([issue('TIMIFY-123', done)], payload([mr()]));
    const c = cell('TIMIFY-123');
    const word = within(c).getByText('pipeline passed');
    const chip = within(c).getByText('not merged');
    expect(word.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('reads `no MR` for a known ticket, `—` for an unknown one, and nothing for a project GitLab does not map', () => {
    const unread: GitlabProjectView = { ...MICRO, path: 'development/other', repo: 'other', polledAt: null };
    drawList(
      [issue('TIMIFY-123'), issue('OPS-7'), issue('PAY-120')],
      payload([mr({ keys: ['TIMIFY-999'] })], { TIMIFY: [MICRO], OPS: [unread] })
    );
    expect(cell('TIMIFY-123').textContent).toBe('no MR');
    expect(cell('OPS-7').textContent).toBe('—');
    expect(cell('PAY-120').textContent).toBe('');
  });

  it('leaves an off-board header row’s Delivery cell empty, even when the parent’s own key has an MR — the row is a stub, not a read issue', () => {
    const parent = { key: 'PAY-1', summary: 'Platform epic', type: null, status: null };
    drawList([issue('PAY-123', { parent })], payload([mr({ keys: ['PAY-1'] })], { PAY: [MICRO] }));
    const row = document.querySelector('tr[data-lane="PAY-1"]') as HTMLElement;
    const at = headers().indexOf('Delivery');
    expect(row.querySelectorAll('td')).toHaveLength(headers().length);
    expect(row.querySelectorAll('td')[at].textContent).toBe('');
    expect(cell('PAY-123').textContent).toBe('no MR');
  });

  describe('resizable columns', () => {
    class TestPointerEvent extends MouseEvent {
      pointerId = 1;
      isPrimary = true;
      pointerType = 'mouse';
    }
    const realPointer = (window as { PointerEvent?: unknown }).PointerEvent;
    beforeAll(() => {
      (window as { PointerEvent?: unknown }).PointerEvent = TestPointerEvent;
    });
    afterAll(() => {
      (window as { PointerEvent?: unknown }).PointerEvent = realPointer;
    });

    const STORED: ColumnWidths = {
      type: 100, status: 116, key: 110, summary: 300, updated: 60, delivery: 256, session: 126, assignee: 124, sprint: 76, priority: 116, run: 164
    };
    const UNCONFIGURED = (): GitlabPayload => payload([], {}, { state: 'unconfigured', armed: false });

    /** Mocks the table-columns store: GETs answer `stored`, POSTs are collected. */
    function stubColumns(stored: TableColumnsValue) {
      const fn = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.method === 'POST' ? {} : stored;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as unknown as Response);
      });
      global.fetch = fn as unknown as typeof fetch;
      return () =>
        fn.mock.calls
          .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
          .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { tableId: TableId; widths: ColumnWidths | null });
    }
    const withColumns = (list: ReactNode) => <TableColumnsProvider>{list}</TableColumnsProvider>;
    const th = (): HTMLElement[] => screen.getAllByRole('columnheader');

    it('draws every saved width but Run, which takes the slack, a handle on every header but Run, and the table at their sum', async () => {
      stubColumns({ 'jira-issues': STORED });
      drawList([issue('TIMIFY-123')], payload([mr()]), withColumns);
      await settle();
      expect(th()[0].style.width).toBe('100px');
      expect(screen.getByRole('separator', { name: 'Resize Type column' })).toBeInTheDocument();
      expect(th()[th().length - 1].style.width).toBe('auto');
      expect(th()[th().length - 1].querySelector('[role="separator"]')).toBeNull();
      const table = document.querySelector<HTMLElement>('.jira-issues-table')!;
      expect(table).toHaveAttribute('data-resized');
      expect(table.style.width).toBe(`${Object.values(STORED).reduce((sum, width) => sum + width, 0)}px`);
      expect(table.style.minWidth).toBe('100%');
    });

    it('leaves Delivery out of the table width without GitLab, and the first drag still saves a full entry with Delivery at 256', async () => {
      const posts = stubColumns({});
      drawList([issue('TIMIFY-123')], UNCONFIGURED(), withColumns);
      await settle();
      expect(headers()).not.toContain('Delivery');
      const handle = screen.getByRole('separator', { name: 'Resize Type column' });
      fireEvent.pointerDown(handle, { clientX: 500, button: 0 });
      fireEvent.pointerMove(window, { clientX: 560 });
      const table = document.querySelector<HTMLElement>('.jira-issues-table')!;
      fireEvent.pointerUp(window, { clientX: 560 });
      await settle();
      const [saved] = posts();
      expect(Object.keys(saved.widths ?? {})).toHaveLength(11);
      expect(saved.widths?.delivery).toBe(256);
      const total = Object.entries(saved.widths ?? {}).reduce((sum, [key, width]) => (key === 'delivery' ? sum : sum + width), 0);
      expect(table.style.width).toBe(`${total}px`);
      expect(table.style.minWidth).toBe('100%');
    });
  });

  it('draws no Delivery column while GitLab is unconfigured', () => {
    drawList([issue('TIMIFY-123')], payload([], {}, { state: 'unconfigured', armed: false }));
    expect(headers()).toEqual(['Type', 'Status', 'Key', 'Summary', 'Updated', 'Session', 'Assignee', 'Sprint', 'Priority', 'Run']);
    expect(document.querySelector('[data-delivery]')).toBeNull();
  });

  it('keeps every row and column on a rejected, still-armed GitLab whose projects were never read, each mapped cell `—`', () => {
    const tops = [issue('TIMIFY-123'), issue('TIMIFY-124'), issue('PAY-120')];
    drawList(tops, payload([], { TIMIFY: [{ ...MICRO, polledAt: null, failed: true }] }, { state: 'rejected', httpStatus: 401, user: null }));
    expect(headers()).toContain('Delivery');
    // Three issue rows; the `No parent` header row above them is the lane's heading and has no key.
    expect(document.querySelectorAll('tbody tr[data-key]')).toHaveLength(3);
    expect(cell('TIMIFY-123').textContent).toBe('—');
    expect(cell('TIMIFY-124').textContent).toBe('—');
    expect(cell('PAY-120').textContent).toBe('');
  });
});

// jsdom never applies the stylesheet, so the band's one-row rule is pinned in source (mock A, 2026-11-18): `Band` puts `sub` in one `<p>`, and the GitLab
// half sits on the Jira half's row, after a divider, only while both are inline flex boxes — a block box (spec §7.2's old second line) breaks the row.
describe('the band’s GitLab half', () => {
  it('is an inline flex row, so it sits beside the Jira half rather than under it', () => {
    const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8');
    expect(css).toMatch(/^\.jira-band-row,\s*\.jira-band-gitlab\s*\{[^}]*display:\s*inline-flex/m);
    expect(css).not.toMatch(/^\.jira-band-gitlab\s*\{[^}]*display:\s*block/m);
  });
});
