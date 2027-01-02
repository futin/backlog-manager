/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { JiraDetail } from '../../client/src/components/jira/JiraDetail';
import JiraView from '../../client/src/components/jira/JiraView';
import { JiraSessionsProvider } from '../../client/src/hooks/JiraSessionsContext';
import { GitlabContext } from '../../client/src/hooks/GitlabContext';
import { JiraContext } from '../../client/src/hooks/JiraContext';
import { JiraSessionsContext } from '../../client/src/hooks/JiraSessionsContext';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { setJiraDetailTab } from '../../client/src/hooks/useJiraDetailTab';
import { setJiraPage } from '../../client/src/hooks/useJiraPage';
import { JIRA_WORKTREES_POLL_MS } from '../../client/src/hooks/useJiraWorktrees';
import { formatCreated } from '../../client/src/lib/item-age';
import { pollAge } from '../../client/src/lib/tracker';
import type { JiraChildrenIndex } from '../../client/src/lib/jira-lanes';
import { daysAgoStamp } from '../helpers/dates';
import { glyphSvg } from '../helpers/glyph-svg';
import { NoGitlab } from '../helpers/no-gitlab';
import { resolveFixture, ticketBodyCases, type BodyFixture, type ResolvedFixture } from '../helpers/ticket-body-cases';
import { JIRA_BUILTIN_LABELS, type AgentsStatus, type DashboardRow, type JiraLink, type JiraSessionsPayload, type JiraAction, type JiraBoardStatus, type JiraIssue, type JiraIssueDetail, type JiraStatusPayload } from '../../shared/types';

/**
 * The zone every reading below is taken in (#241) — the global `TZ` pin (`test/helpers/global-setup.ts`), so the expected values written before the zone
 * became an argument still hold, and so a component mounted without `TimeZoneProvider` (whose default is the browser's zone) reads the same one.
 */
const ZONE = 'America/New_York';

/*
  Jira › the issue modal (Jira phase 2; spec §6.3 minus its controls; DESIGN.md §8.9.2) — the real modal over a mocked `fetch`. It composes `ui/Modal`, so the
  scrim, the close control and the Escape key are the shell's and are asserted here only as far as "this surface still gets them". What it owns: the facts
  column (drawn from the CARD's issue while the detail loads, and kept when the read fails), the description through the sanitising renderer, the Children
  tree (grouped-board spec §6) and its row swap inside the one modal, and — since Jira phase 3 — the controls row: `Assign to me` and `Move to…`, posting
  through `/api/jira/issue/*`, one write at a time, re-reading the detail after a landed one (R8) and nudging the board (R7). Fixture stamps are relative
  to the clock the assertion runs under (`test/helpers/dates.ts`).
*/

const ADA = { accountId: 'acc-ada', name: 'Ada Lovelace' };

const CARD: JiraIssue = {
  key: 'PAY-131',
  id: '10131',
  url: 'https://acme.atlassian.net/browse/PAY-131',
  summary: 'Refund partial captures',
  project: { key: 'PAY', name: 'Payments' },
  type: { name: 'Story', level: 0, subtask: false },
  status: { name: 'In Review', category: 'indeterminate' },
  priority: 'High',
  assignee: ADA,
  reporter: 'Grace Hopper',
  parent: { key: 'PAY-120', summary: 'Refund flows', type: null, status: null },
  subtasks: 2,
  labels: ['payments', 'refunds'],
  sprint: 'Sprint 42',
  created: daysAgoStamp(10),
  updated: daysAgoStamp(1),
  resolved: null
};

const BOARD: JiraBoardStatus = {
  id: 'b_0a1b2c3d',
  name: 'Payments',
  roots: ['PAY-120'],
  queries: [],
  interval: '1m',
  polledAt: daysAgoStamp(0),
  count: 3,
  truncated: false,
  failures: []
};

function detail(over: Partial<JiraIssueDetail> = {}): JiraIssueDetail {
  return { ...CARD, description: 'Partial captures are **not** refunded.', children: [], transitions: [], boards: [BOARD.id], session: null, ...over };
}

function status(over: Partial<JiraStatusPayload> = {}): JiraStatusPayload {
  return {
    configured: true,
    configUnreadable: null,
    site: 'acme.atlassian.net',
    me: ADA,
    tokenKind: 'classic',
    access: 'ok',
    detail: null,
    boards: [BOARD, { ...BOARD, id: 'b_ffffffff', name: 'Platform' }],
    repos: { PAY: ['/Users/ada/pay'] },
    repoDefaults: {},
    projects: [{ key: 'PAY', name: 'Payments' }],
    skills: [],
    calls: { sweep: 0, last429At: null },
    live: {},
    armed: true,
    home: '/Users/ada',
    mentions: null,
    ...over
  };
}

let urls: string[];
let answer: () => Response | Promise<Response>;
/** Every request with its init, POSTs included — `urls` keeps its phase 2 meaning for the reads, and the writes are asserted from here. */
let calls: { url: string; init?: RequestInit }[];
/** What a POST answers. The default is the routes' own 200 (`JiraIssueWriteResult`). */
let post: (url: string) => Response | Promise<Response>;
/** What `GET /api/jira/worktrees` answers — read by the Worktrees list, and kept out of `urls` (which is the issue reads) like the agents-status one. */
let worktrees: () => Response | Promise<Response>;

function json(body: unknown, init: { status?: number } = {}): Response {
  const status = init.status ?? 200;
  // A plain object, not `new Response`: jsdom has no `Response`, and the other jira suites' mocks are this shape too.
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response;
}

/** What `GET /api/agents/status` answers. The modal asks it only while a confirmed session is shown (Stop's gate), and never lands in `urls`. */
let agentsStatus: AgentsStatus;
const AGENTS_ON: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'acceptEdits',
  projectPaths: ['/Users/ada/pay']
};

let onOpenIssue: jest.Mock;
let onBack: jest.Mock;
let reload: jest.Mock;
let onWrote: jest.Mock;
let onRun: jest.Mock;
let reloadSessions: jest.Mock;

function mount(
  opts: {
    status?: Partial<JiraStatusPayload>;
    issue?: JiraIssue;
    onClose?: () => void;
    childrenOf?: JiraChildrenIndex | null;
    onOpenIssue?: jest.Mock;
    /** The issue one step up `JiraView`'s walk; absent is the walk's first issue (`null`). */
    back?: JiraIssue | null;
    /** `GET /api/jira/sessions`' answer, handed to the context the section's provider would fill; absent is "not landed yet" (`null`). */
    sessions?: JiraSessionsPayload | null;
    /** `Open full page ↗`'s handler (Jira detail tabs Task 8 wires it); absent, the head draws no such chip. */
    onOpenPage?: (key: string) => void;
  } = {}
) {
  reloadSessions = jest.fn(() => Promise.resolve());
  onOpenIssue = opts.onOpenIssue ?? jest.fn();
  onBack = jest.fn();
  reload = jest.fn();
  onWrote = jest.fn();
  onRun = jest.fn();
  return render(
    <SettingsProvider>
      <JiraContext.Provider value={{ data: status(opts.status), loading: false, error: false, reload }}>
        <JiraSessionsContext.Provider value={{ data: opts.sessions ?? null, error: null, reload: reloadSessions }}>
          <JiraDetail
            issue={opts.issue ?? CARD}
            childrenOf={opts.childrenOf ?? null}
            onOpenIssue={onOpenIssue}
            back={opts.back ?? null}
            onBack={onBack}
            onWrote={onWrote}
            onRun={onRun}
            onOpenPage={opts.onOpenPage}
            onClose={opts.onClose ?? (() => {})}
          />
        </JiraSessionsContext.Provider>
      </JiraContext.Provider>
    </SettingsProvider>,
    // The Delivery pane reads the shell's GitLab answer, which throws outside a provider: a pending one draws no pane and costs no fetch. A `wrapper`, so a
    // `rerender` keeps it.
    { wrapper: NoGitlab }
  );
}

/** The POSTs sent so far, in order. */
const posts = (): { url: string; init?: RequestInit }[] => calls.filter((c) => c.init?.method === 'POST');
/** How many times one issue's detail was read. */
const reads = (key: string, from: readonly string[] = urls): number => from.filter((u) => u === `/api/jira/issue/${key}`).length;
const assignChip = (): HTMLElement => within(screen.getByRole('dialog')).getByRole('button', { name: 'Assign to me' });
/** The Status chip — `Move to` is its accessible name and the popover's too, so the chip is looked up inside the Modal's own dialog, by role button. */
const moveSelect = (): HTMLElement => within(modal()).getByRole('button', { name: 'Move to' });
/** The open Move-to popover's rows, in document order. */
const moveRows = (): HTMLElement[] => within(screen.getByRole('dialog', { name: 'Move to' })).getAllByRole('button');
const rowNames = (): string[] => moveRows().map((r) => r.textContent ?? '');
/** Neither assigned to `me` (ADA) nor anyone: the case every Assign click mounts, since the default CARD is ADA's own. */
const UNASSIGNED: JiraIssue = { ...CARD, assignee: null };
const TRANSITIONS: JiraIssueDetail['transitions'] = [
  { id: '31', name: 'Start', to: { name: 'In Progress', category: 'indeterminate' } },
  { id: '41', name: 'Done', to: { name: 'Done', category: 'done' } }
];

/** A promise and its resolver, for a request held open across a step. */
function held(): { promise: Promise<Response>; release: (r: Response) => void } {
  let release: (r: Response) => void = () => {};
  const promise = new Promise<Response>((resolve) => (release = resolve));
  return { promise, release };
}

/** A child of the open issue: CARD with its own key, summary, status category and parent. */
const kid = (key: string, summary: string, category: JiraIssue['status']['category'], parent = 'PAY-131', name?: string): JiraIssue => ({
  ...CARD,
  key,
  summary,
  status: { name: name ?? { new: 'To Do', indeterminate: 'In Progress', done: 'Done' }[category], category },
  parent: { key: parent, summary: 'parent', type: null, status: null }
});

/** The tree's rows, as `KEY/depth`, in document order. */
const treeRows = (): string[] =>
  Array.from(document.querySelectorAll<HTMLElement>('.jira-tree > li')).map((li) => `${li.querySelector('.jira-tree-key')?.textContent}/${li.dataset.depth}`);

/** The Detail dialog itself — the `ui/Modal` shell, whatever its name — as opposed to a popover's dialog inside it. */
const modal = (): HTMLElement => document.querySelector('.ui-modal[role="dialog"]') as HTMLElement;
/** Selects one of the body's tabs (Jira detail tabs §1.3), as the reader's click would: everything below the strip is a tab's since Task 7. */
/**
 * Selects a tab, flushed inside `act`: the pane it mounts may start a read of its own (the Agent pane asks the agents status for Stop), and a case that
 * asserts nothing about that answer would otherwise end with it landing outside `act` — a stray warning.
 */
const openTab = async (name: RegExp): Promise<void> => {
  await act(async () => {
    fireEvent.click(within(modal()).getByRole('tab', { name }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
/** The Children & comments tab, selected, once its tree has drawn — the detail read must land with children first. */
async function childrenTree(): Promise<HTMLElement> {
  await openTab(/^Children/);
  return waitFor(() => {
    const tree = document.querySelector<HTMLElement>('.jira-tree');
    if (tree === null) throw new Error('no Children tree yet');
    return tree;
  });
}
/**
 * The detail read has landed: the strip's Status chip carries a title only then (`no transitions offered` for the default detail, which offers none). The
 * sync point for a case that opens on a tab other than Ticket, where the description it used to wait for is not drawn.
 */
const landed = (): Promise<void> =>
  waitFor(() => expect(within(modal()).getByRole('button', { name: 'Move to' })).toHaveAttribute('title', 'no transitions offered'));
/** Opens the Agent tab's `History` fold (closed by default, spec §5.2). */
const openHistory = (): void => {
  fireEvent.click(within(modal()).getByText('History', { selector: '.jira-fold-label' }));
};
/** The Children fold's direct count — the pill the old section head carried, on the fold's summary since the tabs. */
const childCount = (): string | null =>
  Array.from(document.querySelectorAll('.jira-fold-label'))
    .find((l) => l.textContent === 'Children')
    ?.parentElement?.querySelector('.jira-tab-count')?.textContent ?? null;

/** A fact's value for one label — a strip cell or a Details fact, both a `<dt>`/`<dd>` pair — or null when that fact is not drawn. */
function fact(label: string): HTMLElement | null {
  const dialog = screen.getByRole('dialog');
  const dt = within(dialog)
    .queryAllByText(label)
    .find((n) => n.tagName === 'DT');
  return dt === undefined ? null : (dt.nextElementSibling as HTMLElement);
}

beforeEach(() => {
  // The remembered tab is a module store shared by every mount: each case opens on Ticket, as a first open would.
  setJiraDetailTab('ticket');
  urls = [];
  calls = [];
  answer = () => json(detail());
  post = () => json({ ok: true, reread: true });
  agentsStatus = AGENTS_ON;
  worktrees = () => json({ worktrees: [], unavailable: [] });
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    if (init?.method === 'POST') return post(String(input));
    if (String(input) === '/api/agents/status') return json(agentsStatus);
    if (String(input) === '/api/jira/worktrees') return worktrees();
    urls.push(String(input));
    return answer();
  }) as unknown as typeof fetch;
});

describe('JiraDetail — the read', () => {
  it('fetches /api/jira/issue/PAY-131 once, and nothing that is not /api/jira', async () => {
    mount();
    await screen.findByText(/not/);
    expect(urls).toEqual(['/api/jira/issue/PAY-131']);
  });

  it("draws the fixture's facts, and the link out is the server's url in a new tab with no referrer", async () => {
    mount();
    await screen.findByText(/not/);

    expect(screen.getByRole('dialog', { name: 'Refund partial captures' })).toBeInTheDocument();
    // The project, parent, key and sprint ride the head's crumbs (the Jira-style path; the flex gap is the space jsdom does not see, so the text is
    // collapsed); the sprint is a fact in the ticket pane too, and the parent is the crumb alone — the strip's Parent cell is gone.
    const crumbs = screen.getByRole('navigation', { name: 'Issue path' });
    expect((crumbs.textContent ?? '').replace(/\s+/g, ' ')).toBe('PPAY/PAY-120/PAY-131· Sprint 42');
    expect(fact('Parent')).toBeNull();
    expect(fact('Status')).toHaveTextContent('In Review');
    expect(fact('Priority')).toHaveTextContent('High');
    expect(fact('Sprint')).toHaveTextContent('Sprint 42');
    expect(fact('Assignee')).toHaveTextContent('Ada Lovelace');
    expect(fact('Reporter')).toHaveTextContent('Grace Hopper');
    expect(Array.from(fact('Labels')?.querySelectorAll('.jira-detail-label') ?? []).map((n) => n.textContent)).toEqual(['payments', 'refunds']);
    // created is a short date, updated the board's relative age (`1d`): the fixture is 10 days old and updated 1 day ago.
    expect(fact('Created · updated')).toHaveTextContent(`${formatCreated(CARD.created, Date.now(), ZONE)} · 1d`);
    // Only the board whose id the detail names, by NAME — `Platform` is a board the issue is not on.
    expect(fact('On boards')).toHaveTextContent('Payments');
    expect(fact('On boards')).not.toHaveTextContent('Platform');
    expect(fact('Repository')).toHaveTextContent('~/pay');

    const link = screen.getByRole('link', { name: 'Open in Jira ↗' });
    expect(link).toHaveAttribute('href', CARD.url);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noreferrer');
  });
});

/*
  The frame (Jira detail tabs spec §7, mock `B-Modal.html`): `Modal`'s single shape — a head band and one body, no facts slot. The head holds the crumbs,
  `Open full page ↗`, `Open in Jira ↗`, `Run ▾` and the shell's close; the body is `JiraTicketBody`, whose tablist is the proof it is the one drawn.
*/
const dialog = (): HTMLElement => screen.getByRole('dialog', { name: 'Refund partial captures' });
const head = (): HTMLElement => dialog().querySelector('.ui-modal-head') as HTMLElement;

describe('JiraDetail — the frame (Jira detail tabs §7)', () => {
  it('holds the crumbs, Open full page, Open in Jira, Run ▾ and the close in the head, and the tabbed body under it', async () => {
    mount({ onOpenPage: jest.fn() });
    await screen.findByText(/not/);
    expect(within(head()).getByText('PAY-131')).toBeInTheDocument();
    expect((within(head()).getByRole('navigation', { name: 'Issue path' }).textContent ?? '').replace(/\s+/g, ' ')).toBe('PPAY/PAY-120/PAY-131· Sprint 42');
    expect(within(head()).getByRole('button', { name: 'Open full page ↗' })).toBeInTheDocument();
    expect(within(head()).getByRole('link', { name: 'Open in Jira ↗' })).toHaveAttribute('href', CARD.url);
    expect(within(head()).getByRole('button', { name: 'Run PAY-131' })).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'close' })).toBeInTheDocument();
    const body = dialog().querySelector('.ui-modal-body') as HTMLElement;
    expect(within(body).getByRole('tablist')).toBeInTheDocument();
    expect(within(body).getByRole('tabpanel')).toBeInTheDocument();
  });

  it('draws no facts column: the single shape, not the split', async () => {
    mount();
    await screen.findByText(/not/);
    expect(dialog()).toHaveClass('ui-modal-single');
    expect(dialog()).not.toHaveClass('ui-modal-split');
    expect(dialog().querySelector('.ui-modal-facts')).toBeNull();
  });

  it('is named by the body’s one title: aria-labelledby points at the single h2', async () => {
    mount();
    await screen.findByText(/not/);
    const titles = within(dialog()).getAllByRole('heading', { level: 2 });
    expect(titles).toHaveLength(1);
    expect(dialog()).toHaveAttribute('aria-labelledby', titles[0].id);
    expect(titles[0]).toHaveTextContent('Refund partial captures');
    expect(dialog()).not.toHaveAttribute('aria-label');
  });

  it('`Open full page ↗` hands the key up, and is not drawn without `onOpenPage`', async () => {
    const onOpenPage = jest.fn();
    const view = mount({ onOpenPage });
    await screen.findByText(/not/);
    fireEvent.click(within(head()).getByRole('button', { name: 'Open full page ↗' }));
    expect(onOpenPage).toHaveBeenCalledWith('PAY-131');
    view.unmount();
    mount();
    await screen.findByText(/not/);
    expect(within(head()).queryByRole('button', { name: 'Open full page ↗' })).toBeNull();
  });

  it('Escape closes the whole dialog, on any tab', async () => {
    const onClose = jest.fn();
    mount({ onClose });
    await screen.findByText(/not/);
    fireEvent.click(screen.getByRole('tab', { name: /^Agent/ }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the walk’s `← <key>` still pops', async () => {
    const child = kid('PAY-140', 'Partial refund API', 'new');
    answer = () => json(detail({ ...child }));
    mount({ issue: child, back: CARD });
    await screen.findByText(/not/);
    const body = screen.getByRole('dialog', { name: 'Partial refund API' }).querySelector('.ui-modal-body') as HTMLElement;
    fireEvent.click(within(body).getByRole('button', { name: 'Back to PAY-131' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe('JiraDetail — the body', () => {
  it('renders the description as Markdown', async () => {
    mount();
    const strong = await screen.findByText('not');
    expect(strong.tagName).toBe('STRONG');
  });

  // jsdom has no layout, so every box measures 0 × 0 and the description always "fits"; the overflow case stubs the two heights the clamp reads.
  it('draws no Show more when the description fits its clamp', async () => {
    mount();
    await screen.findByText('not');
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('clamps an overflowing description behind Show more, which opens and closes it', async () => {
    const scroll = jest.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('jira-desc') ? 600 : 0;
    });
    const client = jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('jira-desc') ? 144 : 0;
    });
    try {
      mount();
      await screen.findByText('not');
      const box = screen.getByRole('dialog').querySelector('.jira-desc') as HTMLElement;
      const more = await screen.findByRole('button', { name: 'Show more' });
      expect(box).toHaveClass('clamped');
      expect(more).toHaveAttribute('aria-expanded', 'false');

      await userEvent.click(more);
      expect(box).toHaveClass('open');
      expect(box).not.toHaveClass('clamped');
      const less = screen.getByRole('button', { name: 'Show less' });
      expect(less).toHaveAttribute('aria-expanded', 'true');

      await userEvent.click(less);
      expect(box).toHaveClass('clamped');
      expect(screen.getByRole('button', { name: 'Show more' })).toBeInTheDocument();
    } finally {
      scroll.mockRestore();
      client.mockRestore();
    }
  });

  it('renders no javascript: href for a hostile link', async () => {
    answer = () => json(detail({ description: 'see [x](javascript:alert(1)) here' }));
    mount();
    await screen.findByText(/see/);
    const body = screen.getByRole('dialog').querySelector('.item-body') as HTMLElement;
    expect(body.innerHTML).not.toMatch(/javascript:/i);
  });

  // Grouped-board spec §6: Subtasks became Children. With no `childrenOf` (no board behind the modal) the tree is the direct children only, so nothing
  // is deeper and no `in all` is drawn.
  it('lists the children with their raw status names under a Children heading, with the direct count in its pill', async () => {
    answer = () =>
      json(
        detail({
          children: [
            kid('PAY-132', 'Wire the refund call', 'new', 'PAY-131', 'Selected for Development'),
            kid('PAY-133', 'Receipt copy', 'new', 'PAY-131', 'Blocked')
          ]
        })
      );
    mount();

    expect(await childrenTree()).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Subtasks' })).toBeNull();
    expect(childCount()).toBe('2');
    const rows = within(document.querySelector('.jira-tree') as HTMLElement).getAllByRole('button');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAccessibleName(expect.stringContaining('PAY-132'));
    expect(rows[0]).toHaveAccessibleName(expect.stringContaining('Wire the refund call'));
    expect(rows[0]).toHaveTextContent('Selected for Development');
    expect(rows[1]).toHaveAccessibleName(expect.stringContaining('PAY-133 Receipt copy'));
    expect(rows[1]).toHaveTextContent('Blocked');
    expect(screen.queryByText(/in all/)).toBeNull();
  });

  it('draws no Children heading when there are none', async () => {
    mount();
    await screen.findByText('not');
    expect(screen.queryByRole('heading', { name: 'Children' })).toBeNull();
  });

  // The snapshot's descendants hang under the fresh direct children, depth-first in the index's own order, indented 22 px a level (R10).
  it("hangs the board snapshot's grandchildren under their direct child, and counts every row in all", async () => {
    answer = () => json(detail({ children: [kid('PAY-160', 'Ledger story', 'indeterminate'), kid('PAY-170', 'Payout story', 'done')] }));
    const childrenOf: JiraChildrenIndex = new Map([
      ['PAY-160', [kid('PAY-162', 'Ledger rounding fix', 'new', 'PAY-160'), kid('PAY-161', 'Ledger schema', 'done', 'PAY-160')]]
    ]);
    mount({ childrenOf });

    await childrenTree();
    expect(treeRows()).toEqual(['PAY-160/0', 'PAY-162/1', 'PAY-161/1', 'PAY-170/0']);
    const lis = Array.from(document.querySelectorAll<HTMLElement>('.jira-tree > li'));
    expect(lis.map((li) => li.style.paddingLeft)).toEqual(['0px', '22px', '22px', '0px']);
    expect(childCount()).toBe('2');
    expect(screen.getByText('4 in all')).toBeInTheDocument();
    expect(screen.getByRole('dialog').querySelector('.ui-spread-caption')).toHaveTextContent('2 done · 1 in progress · 1 to do');
  });

  // Review Focus 4's modal half: the fresh read holds a child the board does not, so the snapshot has nothing under it.
  it('draws a direct child the board does not hold at depth 0 with nothing under it', async () => {
    answer = () => json(detail({ children: [kid('PAY-160', 'Ledger story', 'indeterminate'), kid('PAY-175', 'New child', 'new')] }));
    mount({ childrenOf: new Map([['PAY-160', [kid('PAY-161', 'Ledger schema', 'done', 'PAY-160')]]]) });

    await childrenTree();
    expect(treeRows()).toEqual(['PAY-160/0', 'PAY-161/1', 'PAY-175/0']);
    expect(screen.getByText('3 in all')).toBeInTheDocument();
    expect(screen.getByRole('dialog').querySelector('.ui-spread-caption')).toHaveTextContent('1 done · 1 in progress · 1 to do');
  });

  // Reparented since the last poll: the fresh read says PAY-161 is a direct child, the stale snapshot still files it under PAY-160 — drawn once, where the
  // fresh read puts it.
  it('draws an issue reparented since the last poll once, as the direct child the fresh read says it is', async () => {
    answer = () => json(detail({ children: [kid('PAY-160', 'Ledger story', 'indeterminate'), kid('PAY-161', 'Ledger schema', 'done')] }));
    mount({
      childrenOf: new Map([['PAY-160', [kid('PAY-161', 'Ledger schema', 'done', 'PAY-160'), kid('PAY-162', 'Ledger rounding fix', 'new', 'PAY-160')]]])
    });

    await childrenTree();
    expect(treeRows()).toEqual(['PAY-160/0', 'PAY-162/1', 'PAY-161/0']);
    expect(screen.getByText('3 in all')).toBeInTheDocument();
  });

  it('hands a row click to onOpenIssue with that row and the very snapshot the modal was given', async () => {
    const deep = kid('PAY-162', 'Ledger rounding fix', 'new', 'PAY-160');
    answer = () => json(detail({ children: [kid('PAY-160', 'Ledger story', 'indeterminate')] }));
    const childrenOf: JiraChildrenIndex = new Map([['PAY-160', [deep]]]);
    mount({ childrenOf });

    await childrenTree();
    await userEvent.click(screen.getByRole('button', { name: /PAY-162 Ledger rounding fix/ }));
    expect(onOpenIssue).toHaveBeenCalledTimes(1);
    expect(onOpenIssue.mock.calls[0][0]).toBe(deep);
    expect(onOpenIssue.mock.calls[0][1]).toBe(childrenOf);
  });

  it('draws no Back chip on the issue the walk started at', async () => {
    mount();
    await screen.findByRole('heading', { name: CARD.summary });
    expect(screen.queryByRole('button', { name: /^Back to / })).toBeNull();
  });

  it('draws `← <key>` for the issue one step up, titled with its summary, at the head of the crumbs, and a press hands up onBack alone', async () => {
    const parent = { ...CARD, key: 'PAY-100', summary: 'Payments epic' };
    mount({ back: parent });
    const chip = await screen.findByRole('button', { name: 'Back to PAY-100' });
    expect(chip).toHaveTextContent('← PAY-100');
    expect(chip).toHaveAttribute('title', 'Back to PAY-100 Payments epic');
    expect(chip.parentElement?.firstElementChild).toBe(chip);
    await userEvent.click(chip);
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onOpenIssue).not.toHaveBeenCalled();
  });

  it('says where comments are, with the link', async () => {
    mount();
    await screen.findByText('not');
    // The Children & comments tab's closed `Comments` fold (spec §6).
    await openTab(/^Children/);
    fireEvent.click(within(modal()).getByText('Comments', { selector: '.jira-fold-label' }));
    const line = screen.getByText(/Comments are not shown here\. Mentions of you, and your replies, are on Jira › Mentions\./);
    expect(within(line).getByRole('link')).toHaveAttribute('href', CARD.url);
  });
});

describe('JiraDetail — the repository fact', () => {
  it('writes a path under $HOME with `~`', async () => {
    mount({ status: { repos: { PAY: ['/Users/ada/pay'] }, home: '/Users/ada' } });
    await screen.findByText('not');
    expect(fact('Repository')).toHaveTextContent('~/pay');
  });

  it('says where to map one when the project has none', async () => {
    mount({ status: { repos: {} } });
    await screen.findByText('not');
    expect(fact('Repository')).toHaveTextContent('no repository mapped for PAY — Jira › Setup › Repositories');
  });
});

describe('JiraDetail — while loading, and when the read fails', () => {
  it("draws the card's own facts before the detail arrives, with no body to read yet", async () => {
    let release: (r: Response) => void = () => {};
    answer = () => new Promise<Response>((resolve) => (release = resolve));
    mount();

    expect(fact('Status')).toHaveTextContent('In Review');
    expect(Array.from(fact('Labels')?.querySelectorAll('.jira-detail-label') ?? []).map((n) => n.textContent)).toEqual(['payments', 'refunds']);
    expect(screen.getByText('loading…')).toBeInTheDocument();
    // `on boards` comes from the detail, so it is not guessed at while that is in flight.
    expect(fact('On boards')).toBeNull();

    release(json(detail()));
    await screen.findByText('not');
    expect(fact('On boards')).toHaveTextContent('Payments');
  });

  it("keeps the card's facts and says what the server said when the read is a 502", async () => {
    answer = () => json({ error: 'Jira unreachable: timeout' }, { status: 502 });
    mount();

    expect(await screen.findByText('could not read the ticket — Jira unreachable: timeout')).toBeInTheDocument();
    expect(fact('Status')).toHaveTextContent('In Review');
    expect(fact('Assignee')).toHaveTextContent('Ada Lovelace');
    expect(screen.queryByText('loading…')).toBeNull();
  });

  it('treats a body that is not a ticket as a failed read rather than throwing in a render', async () => {
    answer = () => json({});
    mount();
    expect(await screen.findByText('could not read the ticket — malformed response')).toBeInTheDocument();
    expect(fact('Status')).toHaveTextContent('In Review');
  });

  it('says `malformed response` for an HTML 200, never the parser\'s `Unexpected token` (#587)', async () => {
    // A proxy or an HTML error page answering 200: the body does not parse, and the read must fail in the guard's words, not the SyntaxError's.
    answer = () => ({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("Unexpected token '<', \"<html>\" is not valid JSON")) }) as Response;
    mount();
    expect(await screen.findByText('could not read the ticket — malformed response')).toBeInTheDocument();
    expect(screen.queryByText(/Unexpected token/)).toBeNull();
  });

  it('does not paint a late answer for the issue the modal has since been reopened on', async () => {
    const resolvers = new Map<string, (r: Response) => void>();
    global.fetch = jest.fn((input: RequestInfo | URL) => new Promise<Response>((resolve) => resolvers.set(String(input), resolve))) as unknown as typeof fetch;
    const view = mount();
    const other: JiraIssue = { ...CARD, key: 'PAY-9', summary: 'Another' };
    view.rerender(
      <JiraContext.Provider value={{ data: status(), loading: false, error: false, reload: () => {} }}>
        <JiraDetail issue={other} childrenOf={null} onOpenIssue={jest.fn()} back={null} onBack={jest.fn()} onWrote={jest.fn()} onRun={jest.fn()} onClose={() => {}} />
      </JiraContext.Provider>
    );

    resolvers.get('/api/jira/issue/PAY-131')?.(json(detail({ description: 'STALE ANSWER' })));
    resolvers.get('/api/jira/issue/PAY-9')?.(json(detail({ ...other, description: 'FRESH ANSWER' })));
    await screen.findByText('FRESH ANSWER');
    expect(screen.queryByText('STALE ANSWER')).toBeNull();
  });
});

/** A session started three hours ago, so the elapsed reading is `3h` for the whole of a case. */
const threeHoursAgo = (): string => new Date(Date.now() - 3 * 3_600_000).toISOString();
const SESSION = (over: Partial<{ starting: boolean }> = {}) => ({
  'PAY-131': { sessionId: 's1', name: 'jira PAY-131', startedAt: threeHoursAgo(), repo: '/Users/ada/pay', starting: false, ...over }
});
const modalRun = (): HTMLElement => within(screen.getByRole('dialog')).getByRole('button', { name: 'Run PAY-131' });
// Run is one button that opens the menu; the split's chevron half is gone, so the opener is `modalRun`.
const modalMore = modalRun;
/** The card's one control now: the split Open's chevron, which is there exactly when its menu would hold a row (Unlink, Stop, or an offered secondary Open). */
const moreChip = (scope: HTMLElement = document.body): HTMLElement | null => within(scope).queryByRole('button', { name: 'More for PAY-131' });
/** Whether the card's `Session actions` menu holds a row: opens it (a card whose menu has no rows has no chevron) and closes it again. */
async function menuHas(name: string, scope: HTMLElement = document.body): Promise<boolean> {
  const chev = moreChip(scope);
  if (chev === null) return false;
  await userEvent.click(chev);
  const has = within(screen.getByRole('dialog', { name: 'Session actions' })).queryByRole('button', { name }) !== null;
  await userEvent.click(chev);
  return has;
}
/** Opens the card's `Session actions` menu and presses one row of it. */
async function pressRow(name: string, scope: HTMLElement = document.body): Promise<void> {
  await userEvent.click(within(scope).getByRole('button', { name: 'More for PAY-131' }));
  await userEvent.click(within(screen.getByRole('dialog', { name: 'Session actions' })).getByRole('button', { name }));
}
/** Agents-status reads, which the modal mounts only for a confirmed session and which are kept out of `urls`. */
const agentsReads = (): number => calls.filter((c) => c.url === '/api/agents/status').length;

type SessionLink = JiraSessionsPayload['links'][number];
const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();
/** One entry of `GET /api/jira/sessions`: a live `run` link on PAY-131 started three hours ago, `working`, with no dashboard row unless the case gives one. */
function link(over: Partial<SessionLink> = {}): SessionLink {
  const base: JiraLink = {
    key: 'PAY-131',
    sessionId: 's1',
    how: 'run',
    action: 'context',
    name: 'jira PAY-131',
    repo: '/Users/ada/pay',
    branch: null,
    surface: 'dashboard',
    model: null,
    effort: null,
    snapshot: { summary: 'Refund partial captures', type: 'Story', parentKey: null },
    startedAt: threeHoursAgo(),
    endedAt: null,
    endReason: null,
    quietSince: null,
    reattachedAt: null,
    skillAtSpawn: null
  };
  return { ...base, state: 'working', row: null, stateSince: threeHoursAgo(), ...over };
}
const payload = (...links: SessionLink[]): JiraSessionsPayload => ({ links, reachable: true, rowsAt: new Date().toISOString() });
const row = (over: Partial<DashboardRow> = {}): DashboardRow => ({ id: 's1', status: 'busy', stopState: 'ready', ...over });
/** The one confirmed live session the Stop cases need: a Run link whose row says the dashboard can end it. */
const STOPPABLE = (): JiraSessionsPayload => payload(link({ row: row() }));
/** The cards in the agent column, in document order. */
const cards = (): HTMLElement[] => within(screen.getByRole('dialog')).queryAllByRole('article');

describe('JiraDetail — the session fact (Jira phase 5)', () => {
  it('reads `<name> · <repo> · <elapsed>` for a confirmed session', async () => {
    mount({ status: { live: SESSION() } });
    await screen.findByText('not');
    expect(fact('Session')).toHaveTextContent('jira PAY-131 · pay · 3h');
  });

  it('keeps counting while the modal stays open: the elapsed reading follows the clock', async () => {
    jest.useFakeTimers();
    try {
      mount({ status: { live: { 'PAY-131': { ...SESSION()['PAY-131'], startedAt: new Date(Date.now() - 59 * 60_000).toISOString() } } } });
      await screen.findByText('not');
      expect(fact('Session')).toHaveTextContent('jira PAY-131 · pay · 59m');
      // Async, because the minute also runs the worktrees poll of a live session, whose answer has to land inside this `act`.
      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(fact('Session')).toHaveTextContent('jira PAY-131 · pay · 1h');
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads `starting` while the key is only reserved', async () => {
    mount({ status: { live: SESSION({ starting: true }) } });
    await screen.findByText('not');
    expect(fact('Session')).toHaveTextContent(/^starting$/);
  });

  it('reads `—` with no session on the key, and ignores another key\'s', async () => {
    mount({ status: { live: { 'PAY-9': SESSION()['PAY-131'] } } });
    await screen.findByText('not');
    expect(fact('Session')).toHaveTextContent(/^—$/);
  });
});

describe('JiraDetail — Run ▾ (Jira phase 5)', () => {
  it('draws the chip in the frame’s head, and a pick hands the issue and the action up', async () => {
    mount({ status: { skills: [{ id: 's_0a1b2c3d', name: 'Groom ticket', prompt: '/jira-groom {key}', group: 'run' }] } });
    await screen.findByText('not');
    // The frame's head since Jira detail tabs (spec §7.1), beside `Open in Jira ↗`.
    expect(modal().querySelector('.ui-modal-head')).toContainElement(modalRun());

    await userEvent.click(modalMore());
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Run menu' })).getByRole('button', { name: new RegExp(JIRA_BUILTIN_LABELS.context) }));
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ key: 'PAY-131' }), 'context' satisfies JiraAction);

    await userEvent.click(modalMore());
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Run menu' })).getByRole('button', { name: /Groom ticket/ }));
    expect(onRun).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'PAY-131' }), { skill: 's_0a1b2c3d' });
  });

  it('Run is one button: pressing it opens the menu and hands nothing up', async () => {
    mount();
    await screen.findByText('not');
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Run options for PAY-131' })).toBeNull();
    await userEvent.click(modalRun());
    expect(screen.getByRole('dialog', { name: 'Run menu' })).toBeInTheDocument();
    expect(onRun).not.toHaveBeenCalled();
  });

  it('opens its 300 px panel, every label as a title, and scrolled into view', async () => {
    // jsdom has no layout and no `scrollIntoView`, so the call is stubbed onto the prototype and the width is read off the custom property `Popover` sets.
    // The CSS half — the head's actions row (`.jira-detail-acts`) as the positioning parent — is layout, left to the running board, not pinned here.
    const scrolled = jest.fn();
    Element.prototype.scrollIntoView = scrolled;
    try {
      mount({ status: { skills: [{ id: 's_0a1b2c3d', name: 'A very long skill name that the narrow panel ellipsises', prompt: '/x {key}', group: 'run' }] } });
      await screen.findByText('not');
      await userEvent.click(modalMore());
      const menu = screen.getByRole('dialog', { name: 'Run menu' });
      expect(menu.style.getPropertyValue('--ui-popover-width')).toBe('300px');
      expect(within(menu).getByRole('button', { name: /A very long skill name/ })).toHaveAttribute('title', 'A very long skill name that the narrow panel ellipsises');
      expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
      expect(scrolled.mock.contexts[0]).toBe(menu);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('is disabled with the reason while a session runs on the key, and dashed with the hint when the project has no repository', async () => {
    const view = mount({ status: { live: SESSION() } });
    await screen.findByText('not');
    expect(modalRun()).toBeDisabled();
    expect(modalRun()).toHaveAttribute('title', 'a Run on PAY-131 is not quiet yet');
    expect(modalRun()).toHaveTextContent('Running · 3h');
    view.unmount();

    mount({ status: { repos: {} } });
    await screen.findByText('not');
    const noRepo = 'no repository mapped for PAY — Jira › Setup › Repositories';
    expect(modalRun()).toHaveAttribute('title', noRepo);
    expect(modalRun()).toBeDisabled();
    await userEvent.click(modalRun());
    expect(screen.queryByRole('dialog', { name: 'Run menu' })).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
  });

  it('with only a live run link on the sessions payload, the button reads Running with that link\'s age', async () => {
    mount({ sessions: payload(link({ startedAt: hoursAgo(2) })) });
    await screen.findByText('not');
    expect(modalRun()).toBeDisabled();
    expect(modalRun()).toHaveTextContent('Running · 2h');
  });

  it('with an older working Run and a newer quiet one, the title and the age are both the working one’s (#936)', async () => {
    const working = link({ sessionId: 'a', startedAt: hoursAgo(3), row: row({ id: 'a', status: 'working' }) });
    const quiet = link({
      sessionId: 'b',
      startedAt: hoursAgo(1 / 6),
      quietSince: hoursAgo(1 / 12),
      state: 'quiet',
      row: row({ id: 'b', status: 'idle' })
    });
    // The server's live entry is the NEWEST live Run, here the quiet one: the age must not be read off it.
    const entry = { ...SESSION()['PAY-131'], sessionId: 'b', startedAt: quiet.startedAt };
    mount({ status: { live: { 'PAY-131': entry } }, sessions: payload(working, quiet) });
    await screen.findByText('not');
    expect(modalRun()).toHaveAttribute('title', 'a Run on PAY-131 is still working');
    expect(modalRun()).toHaveTextContent('Running · 3h');
  });
});

describe('JiraDetail — Stop session (Jira phase 5)', () => {
  // The session cards, the band and History are the Agent tab's since Jira detail tabs (spec §5); the head's `Run ▾` and the strip are on every tab.
  beforeEach(() => setJiraDetailTab('agent'));


  it('is drawn for a session whose row says it can be stopped, with agents on, and asks before it posts', async () => {
    mount({ status: { live: SESSION() }, sessions: STOPPABLE() });
    await landed();
    await waitFor(() => expect(moreChip()).not.toBeNull());

    await pressRow('Stop session');
    expect(screen.getByTestId('jira-stop-confirm')).toBeInTheDocument();
    expect(posts()).toHaveLength(0);

    await userEvent.click(screen.getByTestId('jira-stop-confirm-dismiss'));
    expect(screen.queryByTestId('jira-stop-confirm')).toBeNull();
    expect(moreChip()).not.toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it('posts `{ key, sessionId }` to /api/agents/jira-stop on accept, then reloads the status and nudges the board', async () => {
    mount({ status: { live: SESSION() }, sessions: STOPPABLE() });
    await landed();
    await waitFor(() => expect(moreChip()).not.toBeNull());

    await pressRow('Stop session');
    await userEvent.click(screen.getByTestId('jira-stop-confirm-accept'));
    await waitFor(() => expect(onWrote).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
    const [{ url, init }] = posts();
    expect(url).toBe('/api/agents/jira-stop');
    expect((init?.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(init?.body).toBe('{"key":"PAY-131","sessionId":"s1"}');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says the server\'s sentence and reloads nothing when the stop is refused', async () => {
    post = () => json({ error: 'no live session on PAY-131' }, { status: 409 });
    mount({ status: { live: SESSION() }, sessions: STOPPABLE() });
    await landed();
    await waitFor(() => expect(moreChip()).not.toBeNull());

    await pressRow('Stop session');
    await userEvent.click(screen.getByTestId('jira-stop-confirm-accept'));
    expect(await screen.findByRole('alert')).toHaveTextContent('no live session on PAY-131');
    expect(reload).not.toHaveBeenCalled();
    expect(onWrote).not.toHaveBeenCalled();
  });

  it('is not drawn with agents off, for a starting entry, or with no session — and a key with none never asks the agents status', async () => {
    agentsStatus = { ...AGENTS_ON, enabled: false };
    const off = mount({ status: { live: SESSION() }, sessions: STOPPABLE() });
    await landed();
    await waitFor(() => expect(agentsReads()).toBeGreaterThan(0));
    // The card's menu still holds its secondary Open (a disabled Desktop), so the chevron stays; Stop is the row that is not there.
    expect(await menuHas('Stop session')).toBe(false);
    off.unmount();

    agentsStatus = AGENTS_ON;
    calls = [];
    const starting = mount({ status: { live: SESSION({ starting: true }) }, sessions: payload() });
    await landed();
    expect(moreChip()).toBeNull();
    expect(agentsReads()).toBe(0);
    starting.unmount();

    mount();
    await landed();
    expect(moreChip()).toBeNull();
    expect(agentsReads()).toBe(0);
  });
});

describe('JiraDetail — the agent column (Jira sessions, spec §7.3)', () => {
  // The session cards, the band and History are the Agent tab's since Jira detail tabs (spec §5); the head's `Run ▾` and the strip are on every tab.
  beforeEach(() => setJiraDetailTab('agent'));

  it('draws one card per live session, newest first, and counts live and ended in its heading', async () => {
    mount({
      sessions: payload(
        link({ sessionId: 'old-one', startedAt: hoursAgo(5), stateSince: hoursAgo(5) }),
        link({ sessionId: 'new-one', startedAt: hoursAgo(1), stateSince: hoursAgo(1), how: 'branch', action: null, branch: 'PAY-131-refunds' }),
        link({ sessionId: 'gone-one', startedAt: hoursAgo(9), endedAt: hoursAgo(8), endReason: 'idle', state: 'ended' })
      )
    });
    await landed();
    expect(cards().map((c) => c.getAttribute('aria-label'))).toEqual(['Session new-one', 'Session old-one']);
    // The band's old `2 live · 1 ended` label is the tab's count since the tabs (spec §1.3); the ended one is History's.
    expect(within(modal()).getByRole('tab', { name: 'Agent 2 live' })).toBeInTheDocument();
    expect(within(modal()).getByText('1 ended', { exact: false, selector: '.jira-fold-meta' })).toBeInTheDocument();
    // The strip says the state and how long it has held, in the one age the page uses everywhere.
    expect(within(cards()[1]).getByText('Working')).toBeInTheDocument();
    expect(within(cards()[1]).getByText(pollAge(hoursAgo(5), Date.now()) as string)).toBeInTheDocument();
  });

  it('draws the linked-how tag and the short id on each card, and names a waiting state without ever showing a question', async () => {
    mount({
      sessions: payload(
        link({ sessionId: '0123456789abcdef', how: 'manual', action: null, name: 'my own session', state: 'answer', row: row({ remoteQuestion: true }) })
      )
    });
    await landed();
    const [card] = cards();
    expect(within(card).getByText('linked by hand')).toBeInTheDocument();
    expect(within(card).getByText('0123…cdef')).toBeInTheDocument();
    expect(within(card).getByText('Waiting on your answer')).toBeInTheDocument();
  });

  it('offers Unlink only on a `branch` link, and posts `{ key, sessionId }` to jira-unlink, then reloads both reads and nudges the board', async () => {
    mount({
      sessions: payload(
        link({ sessionId: 'run-one', startedAt: hoursAgo(1), stateSince: hoursAgo(1) }),
        link({ sessionId: 'branch-one', how: 'branch', action: null, branch: 'PAY-131-x', startedAt: hoursAgo(2), stateSince: hoursAgo(2) })
      )
    });
    await landed();
    const [runCard, branchCard] = cards();
    // A run link offers neither row, so its card has no menu at all; a branch link's menu holds Unlink.
    expect(moreChip(runCard)).toBeNull();
    await pressRow('Unlink', branchCard);
    await waitFor(() => expect(onWrote).toHaveBeenCalledTimes(1));
    const [{ url, init }] = posts();
    expect(url).toBe('/api/agents/jira-unlink');
    expect(init?.body).toBe('{"key":"PAY-131","sessionId":"branch-one"}');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadSessions).toHaveBeenCalledTimes(1);
  });

  it('offers Stop only with a `stopState`, and the POST names the card\'s own session', async () => {
    mount({
      status: { live: SESSION() },
      sessions: payload(
        link({ sessionId: 'with-stop', startedAt: hoursAgo(1), stateSince: hoursAgo(1), row: row({ id: 'with-stop' }) }),
        link({ sessionId: 'no-stop', startedAt: hoursAgo(2), stateSince: hoursAgo(2), row: row({ id: 'no-stop', stopState: undefined }) }),
        link({ sessionId: 'no-row', startedAt: hoursAgo(3), stateSince: hoursAgo(3), row: null })
      )
    });
    await landed();
    await waitFor(() => expect(moreChip(cards()[0])).not.toBeNull());
    expect(await menuHas('Stop session', cards()[1])).toBe(false);
    expect(await menuHas('Stop session', cards()[2])).toBe(false);

    await pressRow('Stop session', cards()[0]);
    await userEvent.click(screen.getByTestId('jira-stop-confirm-accept'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].url).toBe('/api/agents/jira-stop');
    expect(posts()[0].init?.body).toBe('{"key":"PAY-131","sessionId":"with-stop"}');
    await waitFor(() => expect(reloadSessions).toHaveBeenCalledTimes(1));
  });

  it('asks the agents status once for several live cards, not once per card (#478)', async () => {
    mount({
      status: { live: SESSION() },
      sessions: payload(
        link({ sessionId: 'with-stop', startedAt: hoursAgo(1), stateSince: hoursAgo(1), row: row({ id: 'with-stop' }) }),
        link({ sessionId: 'no-stop', startedAt: hoursAgo(2), stateSince: hoursAgo(2), row: row({ id: 'no-stop', stopState: undefined }) }),
        link({ sessionId: 'no-row', startedAt: hoursAgo(3), stateSince: hoursAgo(3), row: null })
      )
    });
    await landed();
    await waitFor(() => expect(cards()).toHaveLength(3));
    // The first card's chevron is there once the agents answer has landed (its Stop row needs agents on), so every read the cards would make has been made.
    await waitFor(() => expect(moreChip(cards()[0])).not.toBeNull());
    expect(agentsReads()).toBe(1);
  });

  it('draws a `Starting…` card from the shell\'s reservation, which the sessions payload never carries', async () => {
    mount({ status: { live: SESSION({ starting: true }) }, sessions: payload() });
    await landed();
    const [card] = cards();
    expect(card).toHaveAttribute('aria-label', 'Session starting');
    expect(within(card).getByText('Starting…')).toBeInTheDocument();
    expect(within(card).queryByRole('button')).toBeNull();
    await openTab(/^Ticket/);
    expect(fact('Session')).toHaveTextContent(/^starting$/);
  });

  it('says so when no session is running, and reads from the shell\'s live entry until the sessions payload lands', async () => {
    const none = mount({ sessions: payload() });
    await landed();
    expect(within(screen.getByRole('dialog')).queryByText('no session is running on this ticket')).toBeNull();
    expect(within(screen.getByRole('dialog')).getByText('No session on this ticket')).toBeInTheDocument();
    none.unmount();

    // `sessions: null` is "not landed yet": no card can be drawn, but the fact and the Run gate still read the shell's entry (the old behaviour).
    mount({ status: { live: SESSION() } });
    await landed();
    expect(cards()).toHaveLength(0);
    expect(modalRun()).toBeDisabled();
    await openTab(/^Ticket/);
    expect(fact('Session')).toHaveTextContent('jira PAY-131 · pay · 3h');
  });

  it('draws the history newest first, `<what ran> · ended <age> ago` with the age pollAge gives, and a Reopen on each', async () => {
    const run = hoursAgo(2);
    const branch = hoursAgo(5);
    mount({
      sessions: payload(
        link({ sessionId: 'older-br', how: 'branch', action: null, startedAt: hoursAgo(7), endedAt: branch, endReason: 'idle', state: 'ended' }),
        // A skill since deleted from Settings: the head reads the name the link kept at spawn, not `run` and not the bare id.
        link({
          sessionId: 'newer-run',
          action: { skill: 's_deleted0' },
          skillAtSpawn: { name: 'Setup branch', group: 'run' },
          startedAt: hoursAgo(3),
          endedAt: run,
          endReason: 'stopped',
          state: 'ended'
        })
      )
    });
    await landed();
    openHistory();
    const items = Array.from(document.querySelectorAll<HTMLElement>('.jira-hist'));
    expect(items).toHaveLength(2);
    expect(within(items[0]).getByText(`Setup branch · ended ${pollAge(run, Date.now())} ago`)).toBeInTheDocument();
    expect(within(items[1]).getByText(`branch · ended ${pollAge(branch, Date.now())} ago`)).toBeInTheDocument();
    expect(pollAge(run, Date.now())).toBe('2h');
    expect(within(items[0]).getByRole('link', { name: 'Reopen' })).toHaveAttribute('href', expect.stringContaining('newer-run'));
    // An ended line has no live card, and draws no Unlink or Stop.
    expect(cards()).toHaveLength(0);
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Unlink' })).toBeNull();
  });

  it('keeps Run ▾ enabled with only a branch link live, and disables it for a live run link or a starting reservation', async () => {
    const branch = mount({ sessions: payload(link({ how: 'branch', action: null, branch: 'PAY-131-x' })) });
    await landed();
    expect(modalRun()).toBeEnabled();
    branch.unmount();

    const manual = mount({ sessions: payload(link({ how: 'manual', action: null })) });
    await landed();
    expect(modalRun()).toBeEnabled();
    manual.unmount();

    const run = mount({ sessions: payload(link()) });
    await landed();
    expect(modalRun()).toBeDisabled();
    expect(modalRun()).toHaveAttribute('title', 'a Run on PAY-131 is not seen by the dashboard');
    run.unmount();

    // An ENDED run link does not hold the gate, and a reservation does even though no link exists for it yet.
    const ended = mount({ sessions: payload(link({ endedAt: hoursAgo(1), endReason: 'idle', state: 'ended' })) });
    await landed();
    expect(modalRun()).toBeEnabled();
    ended.unmount();

    mount({ status: { live: SESSION({ starting: true }) }, sessions: payload() });
    await landed();
    expect(modalRun()).toBeDisabled();
  });

  it('draws Run ▾ in the frame’s head, and the Agent band precedes the history', async () => {
    mount({ sessions: payload(link({ how: 'branch', action: null }), link({ sessionId: 'e1', endedAt: hoursAgo(1), state: 'ended', endReason: 'idle' })) });
    await landed();
    openHistory();
    const band = document.querySelector('.jira-detail-agent-band') as HTMLElement;
    // `Run ▾` left the band for the frame's head (spec §7.1), so it is on every tab.
    expect(modal().querySelector('.ui-modal-head')).toContainElement(modalRun());
    expect(band).not.toContainElement(modalRun());
    expect(band.compareDocumentPosition(document.querySelector('.jira-hist-list') as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('draws the empty band with the last run only (no default action), and a live card inside the band', async () => {
    const none = mount({ sessions: payload() });
    await landed();
    const band = document.querySelector('.jira-detail-agent-band') as HTMLElement;
    expect(within(band).getByText('No session on this ticket')).toBeInTheDocument();
    expect(band).not.toHaveTextContent('default');
    expect(band).not.toHaveTextContent('last run');
    expect(band.querySelector('.jira-detail-agent-sub')).toBeNull();
    none.unmount();

    // A stored default from before the setting was removed is not read: the sub-line is the last run alone.
    localStorage.setItem('backlog-manager.settings', JSON.stringify({ jiraDefaultAction: 's_0a1b2c3d' }));
    const skilled = mount({
      status: { skills: [{ id: 's_0a1b2c3d', name: 'Groom ticket', prompt: '/jira-groom {key}', group: 'run' }] },
      sessions: payload(link({ sessionId: 'e1', startedAt: hoursAgo(2), endedAt: hoursAgo(1), state: 'ended', endReason: 'idle' }))
    });
    await landed();
    const again = document.querySelector('.jira-detail-agent-band') as HTMLElement;
    expect(again).not.toHaveTextContent('default');
    expect(again.querySelector('.jira-detail-agent-sub')?.textContent).toBe('last run 1h');
    localStorage.removeItem('backlog-manager.settings');
    skilled.unmount();

    mount({ sessions: payload(link()) });
    await landed();
    const live = document.querySelector('.jira-detail-agent-band') as HTMLElement;
    expect(live.querySelector('.jira-sess')).not.toBeNull();
    expect(within(live).queryByText('No session on this ticket')).toBeNull();
    expect(within(live).getByText('Next Run can start once this one is quiet.')).toBeInTheDocument();
  });

  // The quiet-only Run gate (spec 2026-11-17-jira-quiet-run-gate-design.md): a live Run that is quiet and seen by the dashboard no longer holds Run ▾, and
  // the band line says which of the two the ticket is in; with no live Run on the key there is nothing to wait for, so no line.
  it('opens Run ▾ beside a quiet Run and says so, and draws no band line with only a branch link live', async () => {
    const quiet = mount({ sessions: payload(link({ quietSince: hoursAgo(1), state: 'quiet', row: row({ status: 'idle' }) })) });
    await landed();
    expect(modalRun()).toBeEnabled();
    expect(modalRun()).not.toHaveAttribute('title');
    const band = document.querySelector('.jira-detail-agent-band') as HTMLElement;
    expect(band.querySelector('.jira-detail-next')?.textContent).toBe('Quiet — a new Run can start now.');
    quiet.unmount();

    mount({ sessions: payload(link({ how: 'branch', action: null, branch: 'PAY-131-x', row: row({ status: 'working' }), state: 'working' })) });
    await landed();
    expect(modalRun()).toBeEnabled();
    expect(document.querySelector('.jira-detail-next')).toBeNull();
  });

  it('draws the priority as a toned pill, each label as a chip, and every Details fact label behind an aria-hidden glyph', async () => {
    mount();
    await landed();
    await openTab(/^Ticket/);
    const high = fact('Priority')?.querySelector('[data-tone]');
    expect(high).toHaveAttribute('data-tone', 'high');
    // The pill's own svg: the fact's label has a glyph too, so the one asked for is inside the pill.
    expect(high?.querySelector('svg')?.outerHTML).toBe(glyphSvg('up', 10));
    const labels = document.querySelectorAll('.jira-detail-label');
    expect(Array.from(labels).map((n) => n.textContent)).toEqual(['payments', 'refunds']);
    const dts = Array.from(document.querySelectorAll('.jira-detail-facts dt'));
    expect(dts.map((d) => Array.from(d.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''))).toEqual(
      expect.arrayContaining(['Reporter', 'Priority', 'Labels', 'Created · updated', 'Repository', 'Session'])
    );
    for (const d of dts) expect(d.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    // Status, Assignee and Sprint are the strip's cells since the tabs (spec §1.2), label over value, with no glyph; the parent is the head crumb's.
    const cells = Array.from(screen.getByRole('group', { name: 'Summary' }).querySelectorAll('dt')).map((d) => d.textContent);
    expect(cells).toEqual(expect.arrayContaining(['Status', 'Assignee', 'Sprint']));
    expect(cells).not.toContain('Parent');
  });
});

describe('JiraDetail — the priority fact', () => {
  it.each([null, ''])('is not drawn for a priority of %p', async (priority) => {
    // The detail's own read replaces the card's issue once it lands, so both carry the empty priority.
    answer = () => json(detail({ priority }));
    mount({ issue: { ...CARD, priority } });
    await landed();
    await openTab(/^Ticket/);
    expect(fact('Labels')).toBeTruthy();
    expect(fact('Priority')).toBeFalsy();
  });
});

describe('JiraDetail — a session on a child (the epic that reads `Working` on the List)', () => {
  const deep = (): JiraIssue => kid('PAY-162', 'Ledger rounding fix', 'new', 'PAY-160');
  const childrenOf = (): JiraChildrenIndex => new Map([['PAY-160', [deep()]]]);
  const rowOf = (key: string): HTMLElement => within(screen.getByRole('dialog')).getByRole('button', { name: new RegExp(`^${key} `) });

  it('wears the session\u2019s state on the Children row it runs on, at any depth, and on no other row', async () => {
    answer = () => json(detail({ children: [kid('PAY-160', 'Ledger story', 'indeterminate'), kid('PAY-170', 'Payout story', 'done')] }));
    mount({ childrenOf: childrenOf(), sessions: payload(link({ key: 'PAY-162', sessionId: 'deep', state: 'plan' })) });
    await childrenTree();
    expect(within(rowOf('PAY-162')).getByText('Waiting for plan approval')).toBeInTheDocument();
    expect(rowOf('PAY-162').querySelector('.jira-tree-session .ui-stripe-dot')).toHaveAttribute('data-tone', 'amber');
    for (const key of ['PAY-160', 'PAY-170']) expect(rowOf(key).querySelector('.jira-tree-session')).toBeNull();
  });

  it('names the child in the empty agent band and opens it, with the snapshot, in one press', async () => {
    answer = () => json(detail({ children: [kid('PAY-160', 'Ledger story', 'indeterminate')] }));
    const index = childrenOf();
    mount({ childrenOf: index, sessions: payload(link({ key: 'PAY-162', sessionId: 'deep' }), link({ key: 'PAY-160', sessionId: 'mid', startedAt: hoursAgo(6) })) });
    await screen.findByText('not');
    await openTab(/^Agent/);
    const line = await screen.findByRole('button', { name: /^Working on PAY-162 →/ });
    expect(within(screen.getByRole('dialog')).getByText('No session on this ticket')).toBeInTheDocument();
    expect(line).toHaveTextContent('+1 more');
    await userEvent.click(line);
    expect(onOpenIssue).toHaveBeenCalledTimes(1);
    expect(onOpenIssue.mock.calls[0][0]).toMatchObject({ key: 'PAY-162' });
    expect(onOpenIssue.mock.calls[0][1]).toBe(index);
  });

  it('draws no child line while this ticket has a session of its own, nor when no child has one', async () => {
    answer = () => json(detail({ children: [kid('PAY-160', 'Ledger story', 'indeterminate')] }));
    const own = mount({ sessions: payload(link(), link({ key: 'PAY-160', sessionId: 'kid' })) });
    await childrenTree();
    expect(screen.queryByRole('button', { name: /on PAY-160 →/ })).toBeNull();
    own.unmount();

    mount({ sessions: payload(link({ key: 'PAY-160', sessionId: 'old', state: 'ended', endedAt: hoursAgo(1) })) });
    await childrenTree();
    expect(screen.queryByRole('button', { name: / on PAY-160 →/ })).toBeNull();
    expect(document.querySelector('.jira-tree-session')).toBeNull();
  });
});

describe('JiraDetail — Assign to me and Move to… (Jira phase 3)', () => {
  it('posts the assign as JSON with the key alone, then reloads the status, nudges the board and re-reads the detail', async () => {
    answer = () => json(detail({ assignee: null }));
    mount({ issue: UNASSIGNED });
    await screen.findByText('not');

    await userEvent.click(assignChip());
    await waitFor(() => expect(onWrote).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
    const [{ url, init }] = posts();
    expect(url).toBe('/api/jira/issue/assign');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(init?.body).toBe('{"key":"PAY-131"}');
    expect(reload).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reads('PAY-131')).toBe(2));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says why Assign is disabled: no identity, or already yours', async () => {
    const view = mount({ status: { me: null }, issue: UNASSIGNED });
    answer = () => json(detail({ assignee: null }));
    await screen.findByText('not');
    expect(assignChip()).toBeDisabled();
    expect(assignChip()).toHaveAttribute('title', 'no identity');
    view.unmount();

    answer = () => json(detail());
    mount();
    await screen.findByText('not');
    expect(assignChip()).toBeDisabled();
    expect(assignChip()).toHaveAttribute('title', 'already assigned to you');
  });

  it('lists the offered transitions by the status each lands in, and a pick posts once and closes the popover', async () => {
    answer = () => json(detail({ transitions: TRANSITIONS }));
    mount();
    await screen.findByText('not');
    expect(screen.queryByRole('dialog', { name: 'Move to' })).toBeNull();
    expect(moveSelect()).toHaveAttribute('aria-haspopup', 'dialog');
    expect(moveSelect()).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(moveSelect());
    expect(moveSelect()).toHaveAttribute('aria-expanded', 'true');
    expect(rowNames()).toEqual(['In Progress', 'Done']);
    expect(screen.getByText('Jira transitions, applied on click')).toBeInTheDocument();
    // The dot on a row is the landing status's own tone, like the chip's.
    expect(moveRows().map((r) => r.querySelector('.jira-status-dot')?.getAttribute('data-tone'))).toEqual(['doing', 'done']);

    await userEvent.click(moveRows()[0]);
    await waitFor(() => expect(onWrote).toHaveBeenCalledTimes(1));
    expect(posts().map((c) => [c.url, c.init?.body])).toEqual([['/api/jira/issue/transition', '{"key":"PAY-131","transitionId":"31"}']]);
    expect(screen.queryByRole('dialog', { name: 'Move to' })).toBeNull();
  });

  it('draws the status as a toned dot and the raw name, with no category word', async () => {
    answer = () => json(detail());
    mount();
    await screen.findByText('not');
    const chip = moveSelect();
    expect(chip).toHaveTextContent('In Review');
    expect(chip.querySelector('.jira-status-dot')).toHaveAttribute('data-tone', 'doing');
    expect(fact('Status')).not.toHaveTextContent('in progress');
  });

  // Two transitions landing in one status would read as two identical rows, so only those two bring their own name back.
  it('names a transition only when another offered one lands in the same status, and pins every current-status row first', async () => {
    answer = () =>
      json(
        detail({
          transitions: [
            { id: '11', name: 'In testing', to: { name: 'In Testing', category: 'indeterminate' } },
            { id: '21', name: 'In Review', to: { name: 'In Review', category: 'indeterminate' } },
            { id: '22', name: 'In Review (2)', to: { name: 'In Review', category: 'indeterminate' } }
          ]
        })
      );
    mount();
    await screen.findByText('not');
    await userEvent.click(moveSelect());
    expect(rowNames()).toEqual(['In Review', 'In Review (2)', 'In Testing']);
    expect(moveRows().map((r) => r.getAttribute('aria-disabled'))).toEqual(['true', 'true', null]);
  });

  it('pins the current status first and disabled, leaves Jira order for the rest, and focuses the first enabled row', async () => {
    answer = () =>
      json(
        detail({
          transitions: [
            { id: '1', name: 'Start', to: { name: 'In Progress', category: 'indeterminate' } },
            { id: '2', name: 'Back to review', to: { name: 'In Review', category: 'indeterminate' } },
            { id: '3', name: 'Done', to: { name: 'Done', category: 'done' } }
          ]
        })
      );
    mount();
    await screen.findByText('not');
    await userEvent.click(moveSelect());
    expect(rowNames()).toEqual(['In Review', 'In Progress', 'Done']);
    expect(moveRows()[0]).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(moveRows()[1]);
    // Clicking the current-status row does nothing: no post, popover still open.
    await userEvent.click(moveRows()[0]);
    expect(posts()).toHaveLength(0);
    expect(screen.getByRole('dialog', { name: 'Move to' })).toBeInTheDocument();
  });

  it('closes on Escape and hands focus back to the Move to chip', async () => {
    answer = () => json(detail({ transitions: TRANSITIONS }));
    mount();
    await screen.findByText('not');
    await userEvent.click(moveSelect());
    expect(document.activeElement).toBe(moveRows()[0]);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Move to' })).toBeNull();
    expect(modal()).toBeInTheDocument();
    expect(document.activeElement).toBe(moveSelect());
  });

  it('disables Move while the detail is in flight, and with transitions unavailable once it failed — Assign stays usable', async () => {
    const slow = held();
    answer = () => slow.promise;
    const view = mount({ issue: UNASSIGNED });
    expect(moveSelect()).toBeDisabled();
    expect(moveSelect()).not.toHaveAttribute('title');
    view.unmount();

    answer = () => json({ error: 'Jira unreachable: timeout' }, { status: 502 });
    mount({ issue: UNASSIGNED });
    await screen.findByText('could not read the ticket — Jira unreachable: timeout');
    expect(moveSelect()).toBeDisabled();
    expect(moveSelect()).toHaveAttribute('title', 'transitions unavailable');
    expect(assignChip()).toBeEnabled();
  });

  it('disables Move for a detail that offers no transition', async () => {
    mount();
    await screen.findByText('not');
    expect(moveSelect()).toBeDisabled();
  });

  it("draws a refusal's own sentence in an alert, keeps the modal open and both controls usable, and nudges nothing", async () => {
    answer = () => json(detail({ assignee: null, transitions: TRANSITIONS }));
    post = () => json({ error: 'Jira refused: User cannot be assigned' }, { status: 409 });
    mount({ issue: UNASSIGNED });
    await screen.findByText('not');

    await userEvent.click(assignChip());
    expect(await screen.findByRole('alert')).toHaveTextContent('Jira refused: User cannot be assigned');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(assignChip()).toBeEnabled();
    expect(moveSelect()).toBeEnabled();
    expect(onWrote).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(reads('PAY-131')).toBe(1);
  });

  it("falls back to HTTP <status>, then to the network's message, and the next write clears the line", async () => {
    answer = () => json(detail({ assignee: null }));
    post = () => ({ ok: false, status: 502, json: () => Promise.reject(new SyntaxError('not JSON')) }) as unknown as Response;
    mount({ issue: UNASSIGNED });
    await screen.findByText('not');

    await userEvent.click(assignChip());
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 502');

    const dropped = held();
    post = () => dropped.promise;
    await userEvent.click(assignChip());
    // Cleared the moment the next write leaves, not when it settles: the line describes the last attempt, and that one is still out.
    expect(screen.queryByRole('alert')).toBeNull();
    post = () => Promise.reject(new TypeError('Failed to fetch'));
    await act(async () => dropped.release(json({ ok: true, reread: true })));
    await userEvent.click(assignChip());
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch');
  });

  // Review Focus 1: the guard is a ref, so two clicks dispatched before React re-renders — both inside one act — cannot both pass a `disabled` that has
  // not been painted yet. A state-only guard sends three POSTs here.
  it('sends exactly one POST for a double click while that write is out, and the Move chip is disabled meanwhile', async () => {
    answer = () => json(detail({ assignee: null, transitions: TRANSITIONS }));
    const out = held();
    post = () => out.promise;
    mount({ issue: UNASSIGNED });
    await screen.findByText('not');

    act(() => {
      assignChip().click();
      assignChip().click();
    });
    expect(posts()).toHaveLength(1);
    expect(assignChip()).toBeDisabled();
    expect(moveSelect()).toBeDisabled();

    await act(async () => out.release(json({ ok: true, reread: true })));
    await waitFor(() => expect(onWrote).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
  });

  // Ruling R8: the re-read after a write is a refresh, not a reopen — the last detail of the same key stays on screen while it is out.
  it('keeps the description on screen, with no loading line, while the re-read after a write is out', async () => {
    let n = 0;
    const reread = held();
    answer = () => (++n === 1 ? json(detail({ assignee: null })) : reread.promise);
    mount({ issue: UNASSIGNED });
    await screen.findByText('not');

    await userEvent.click(assignChip());
    await waitFor(() => expect(reads('PAY-131')).toBe(2));
    expect(screen.getByText('not')).toBeInTheDocument();
    expect(screen.queryByText('loading…')).toBeNull();

    await act(async () => reread.release(json(detail({ assignee: ADA, description: 'Now **assigned**.' }))));
    expect(await screen.findByText('assigned')).toBeInTheDocument();
    expect(fact('Assignee')).toHaveTextContent('Ada Lovelace');
    expect(assignChip()).toHaveAttribute('title', 'already assigned to you');
  });

  // Review Focus 5's client half: `reread: false` says the SERVER's re-read failed after the write landed. That is a 200 and the write stood — no alert,
  // the board still nudged, and the modal's own re-read still goes out.
  it('treats a landed write whose server re-read failed as a success', async () => {
    answer = () => json(detail({ assignee: null }));
    post = () => json({ ok: true, reread: false });
    mount({ issue: UNASSIGNED });
    await screen.findByText('not');

    await userEvent.click(assignChip());
    await waitFor(() => expect(onWrote).toHaveBeenCalledTimes(1));
    expect(reload).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reads('PAY-131')).toBe(2));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('JiraDetail — the exit', () => {
  it('closes on Escape, which the Modal shell owns', async () => {
    const onClose = jest.fn();
    mount({ onClose });
    await screen.findByText('not');
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('JiraView — the open-issue slot draws the modal', () => {
  it('opens the modal from a card click and closes it on its close control', async () => {
    window.localStorage.clear();
    setJiraPage('board');
    const board = status();
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/jira/issue/')) return json(detail());
      if (url.includes('/issues')) return json({ issues: [CARD], polledAt: daysAgoStamp(0) });
      return json(board);
    }) as unknown as typeof fetch;

    render(
      <JiraContext.Provider value={{ data: board, loading: false, error: false, reload: () => {} }}>
        <JiraSessionsProvider open>
          <JiraView onOpenJiraPage={jest.fn()} />
        </JiraSessionsProvider>
      </JiraContext.Provider>,
      { wrapper: NoGitlab }
    );

    await userEvent.click(await screen.findByRole('button', { name: /Refund partial captures/ }));
    expect(await screen.findByRole('dialog', { name: 'Refund partial captures' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  // The sheet is hosted by JiraView and mounted after the modal, so it is the topmost entry of the one dialog stack: Escape closes it and leaves the modal.
  it('with the launch sheet open over the modal, Escape closes only the sheet, and the next one closes the modal', async () => {
    window.localStorage.clear();
    setJiraPage('board');
    const board = status();
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/agents/status') return json(AGENTS_ON);
      if (url.startsWith('/api/jira/prompt')) return json('a prompt');
      if (url.startsWith('/api/jira/issue/')) return json(detail());
      if (url.includes('/issues')) return json({ issues: [CARD], polledAt: daysAgoStamp(0) });
      return json(board);
    }) as unknown as typeof fetch;
    render(
      <SettingsProvider>
        <JiraContext.Provider value={{ data: board, loading: false, error: false, reload: () => {} }}>
          <JiraSessionsProvider open>
            <JiraView onOpenJiraPage={jest.fn()} />
          </JiraSessionsProvider>
        </JiraContext.Provider>
      </SettingsProvider>,
      { wrapper: NoGitlab }
    );

    await userEvent.click(await screen.findByRole('button', { name: /Refund partial captures/ }));
    const modal = await screen.findByRole('dialog', { name: 'Refund partial captures' });
    await userEvent.click(within(modal).getByRole('button', { name: 'Run PAY-131' }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Run menu' })).getByRole('button', { name: new RegExp(JIRA_BUILTIN_LABELS.execute) }));
    expect(await screen.findByRole('dialog', { name: 'run PAY-131' })).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'run PAY-131' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Refund partial captures' })).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  // Task 3's GROUP slice, rebuilt here (suites share no fixtures): PAY-120 the epic, PAY-160 and PAY-170 under it, PAY-161 and PAY-162 under PAY-160 —
  // with the board suite's `updated` ages too, because the fold index lists siblings newest first, which is what puts PAY-162 above PAY-161.
  const groupIssue = (
    key: string,
    summary: string,
    category: JiraIssue['status']['category'],
    parent: string | null,
    type: JiraIssue['type'],
    days: number
  ): JiraIssue => ({
    ...kid(key, summary, category, parent ?? 'none'),
    parent: parent === null ? null : { key: parent, summary: 'parent', type: null, status: null },
    type,
    updated: daysAgoStamp(days)
  });
  const STORY = { name: 'Story', level: 0, subtask: false };
  const SUB = { name: 'Sub-task', level: -1, subtask: true };
  const G_120 = groupIssue('PAY-120', 'Payments epic', 'new', null, { name: 'Epic', level: 1, subtask: false }, 5);
  const G_160 = groupIssue('PAY-160', 'Ledger story', 'indeterminate', 'PAY-120', STORY, 4);
  const G_161 = groupIssue('PAY-161', 'Ledger schema', 'done', 'PAY-160', SUB, 3);
  const G_162 = groupIssue('PAY-162', 'Ledger rounding fix', 'new', 'PAY-160', SUB, 0);
  const G_170 = groupIssue('PAY-170', 'Payout story', 'done', 'PAY-120', STORY, 6);
  const GROUP = [G_120, G_160, G_161, G_162, G_170];

  /** JiraView over GROUP, each issue's detail answered by its URL; returns the URLs requested. A POST is answered by `onPost`, and is not in the list. */
  function mountView(
    details: Record<string, Partial<JiraIssueDetail>>,
    onPost: () => Promise<Response> = async () => json({ ok: true, reread: true })
  ): string[] {
    window.localStorage.clear();
    setJiraPage('board');
    const board = status();
    const requested: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') return onPost();
      requested.push(url);
      const key = url.match(/^\/api\/jira\/issue\/([^/?]+)/)?.[1];
      if (key !== undefined) {
        const own = GROUP.find((g) => g.key === key) ?? { key };
        return json(detail({ ...own, children: [], ...details[key] }));
      }
      // The board's own stamp, not a fresh one: `useJiraBoard` re-reads once whenever the list's stamp differs from the status's, so a stamp minted at fetch time
      // (second precision, a different second under load) adds a list read at an arbitrary moment — which the swap test below counts.
      if (url.includes('/issues')) return json({ issues: GROUP, polledAt: board.boards[0]!.polledAt });
      return json(board);
    }) as unknown as typeof fetch;
    render(
      <JiraContext.Provider value={{ data: board, loading: false, error: false, reload: () => {} }}>
        <JiraSessionsProvider open>
          <JiraView onOpenJiraPage={jest.fn()} />
        </JiraSessionsProvider>
      </JiraContext.Provider>,
      { wrapper: NoGitlab }
    );
    return requested;
  }

  // Grouped-board spec §6: a row swaps the ONE modal's issue — never a second Modal, so Escape still has one owner — and the snapshot taken at the card
  // click is what hangs PAY-162 under PAY-160.
  it("swaps the one modal to a tree row's issue, fetching it once, and Escape closes it", async () => {
    const requested = mountView({ 'PAY-120': { children: [G_160, G_170] } });

    await userEvent.click(await screen.findByRole('button', { name: /Payments epic/ }));
    expect(await screen.findByRole('dialog', { name: 'Payments epic' })).toBeInTheDocument();
    await childrenTree();
    expect(treeRows()).toEqual(['PAY-160/0', 'PAY-162/1', 'PAY-161/1', 'PAY-170/0']);

    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /PAY-162/ }));
    expect(await screen.findByRole('dialog', { name: 'Ledger rounding fix' })).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await waitFor(() => expect(requested.filter((u) => u.startsWith('/api/jira/issue/PAY-162'))).toHaveLength(1));

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  // Review Focus 4: a direct child the board list does not hold still opens, in the same single dialog, from the issue the row carries.
  it('opens a direct child the board does not hold in the same single dialog', async () => {
    const PAY_175 = groupIssue('PAY-175', 'New child', 'new', 'PAY-120', STORY, 0);
    mountView({ 'PAY-120': { children: [G_160, PAY_175] }, 'PAY-175': { ...PAY_175, children: [] } });

    await userEvent.click(await screen.findByRole('button', { name: /Payments epic/ }));
    await childrenTree();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /PAY-175/ }));

    expect(await screen.findByRole('dialog', { name: 'New child' })).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Children' })).toBeNull());
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  // Review Focus 2: the write is stamped with the key it was sent for. Swapped to a child while it is out, the late answer neither draws its refusal on the
  // child nor re-reads the parent's detail into a modal that no longer shows it.
  it('drops a late refusal for the issue the modal has since swapped away from', async () => {
    const out = held();
    const requested = mountView({ 'PAY-120': { children: [G_160, G_170], assignee: null } }, () => out.promise);
    await userEvent.click(await screen.findByRole('button', { name: /Payments epic/ }));
    await childrenTree();
    await waitFor(() => expect(assignChip()).toBeEnabled());

    await userEvent.click(assignChip());
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /PAY-160/ }));
    await screen.findByRole('dialog', { name: 'Ledger story' });
    const before = reads('PAY-120', requested);

    await act(async () => out.release(json({ error: 'Jira refused: User cannot be assigned' }, { status: 409 })));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(reads('PAY-120', requested)).toBe(before);
  });

  it("re-reads nothing of the old key after a swap, but a landed write still nudges the board's list", async () => {
    const out = held();
    const requested = mountView({ 'PAY-120': { children: [G_160, G_170], assignee: null } }, () => out.promise);
    await userEvent.click(await screen.findByRole('button', { name: /Payments epic/ }));
    await childrenTree();
    await waitFor(() => expect(assignChip()).toBeEnabled());

    await userEvent.click(assignChip());
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /PAY-160/ }));
    await screen.findByRole('dialog', { name: 'Ledger story' });
    const before = reads('PAY-120', requested);
    const lists = (): number => requested.filter((u) => u.includes('/issues')).length;
    const listsBefore = lists();

    await act(async () => out.release(json({ ok: true, reread: true })));
    await waitFor(() => expect(lists()).toBe(listsBefore + 1));
    expect(reads('PAY-120', requested)).toBe(before);
    expect(reads('PAY-160', requested)).toBe(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not bring the modal back for an issue the reader left on when the page returns to Board', async () => {
    window.localStorage.clear();
    setJiraPage('board');
    const board = status();
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/jira/issue/')) return json(detail());
      if (url.includes('/issues')) return json({ issues: [CARD], polledAt: daysAgoStamp(0) });
      return json(board);
    }) as unknown as typeof fetch;
    render(
      <JiraContext.Provider value={{ data: board, loading: false, error: false, reload: () => {} }}>
        <JiraSessionsProvider open>
          <JiraView onOpenJiraPage={jest.fn()} />
        </JiraSessionsProvider>
      </JiraContext.Provider>,
      { wrapper: NoGitlab }
    );
    await userEvent.click(await screen.findByRole('button', { name: /Refund partial captures/ }));
    await screen.findByRole('dialog', { name: 'Refund partial captures' });

    act(() => setJiraPage('setup'));
    expect(screen.queryByRole('dialog', { name: 'Refund partial captures' })).toBeNull();
    act(() => setJiraPage('board'));
    await screen.findByRole('button', { name: /Refund partial captures/ });
    expect(screen.queryByRole('dialog', { name: 'Refund partial captures' })).toBeNull();
  });
});

/* The Worktrees list (Jira repo/branch, spec §5.5; DESIGN.md §8.9.2): the trees this ticket has, each with a Remove that only copies the command — the board
   never writes git — and is off while the board knows of a session on the key. The main tree never gets a row. */
describe('JiraDetail — Worktrees (Jira repo/branch)', () => {
  const PAY_TREE = { repo: '/Users/ada/pay', path: '/Users/ada/pay/.worktrees/PAY-131-refund', branch: 'PAY-131-refund', main: false };
  const worktreeCalls = (): number => calls.filter((c) => c.url === '/api/jira/worktrees').length;
  // The list is a closed fold now (Jira detail tabs §4.6), on the Ticket tab here because `NoGitlab` draws no Delivery tab: open it once, then hand it back.
  const section = async (): Promise<HTMLElement> => {
    const fold = await waitFor(() => {
      const f = document.querySelector<HTMLDetailsElement>('.jira-wt-fold');
      if (f === null) throw new Error('no Worktrees fold yet');
      return f;
    });
    if (!fold.open) await userEvent.click(fold.querySelector('summary') as HTMLElement);
    return fold;
  };
  const setClipboard = (value: { writeText: jest.Mock } | undefined): void => {
    Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
  };
  afterEach(() => setClipboard(undefined));

  it('lists the ticket\'s trees — branch, path and repo through displayPath — and never the main tree or another ticket\'s', async () => {
    worktrees = () =>
      json({
        worktrees: [
          { ...PAY_TREE, branch: 'main', path: '/Users/ada/pay', main: true },
          PAY_TREE,
          { ...PAY_TREE, branch: 'PAY-999-other', path: '/Users/ada/pay/.worktrees/PAY-999-other' }
        ],
        unavailable: []
      });
    mount();
    const rows = within(await section()).getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('PAY-131-refund');
    expect(rows[0]).toHaveTextContent('~/pay/.worktrees/PAY-131-refund');
    expect(rows[0]).toHaveTextContent('~/pay');
    expect(worktreeCalls()).toBe(1);
  });

  it('draws no Worktrees fold when the ticket has no tree, and none when the read fails', async () => {
    mount();
    await screen.findByText('not');
    expect(document.querySelector('.jira-wt-fold')).toBeNull();
    expect(worktreeCalls()).toBe(1);

    cleanup();
    worktrees = () => json({ error: 'git down' }, { status: 502 });
    mount();
    await screen.findByText('not');
    await waitFor(() => expect(worktreeCalls()).toBe(2));
    expect(document.querySelector('.jira-wt-fold')).toBeNull();
  });

  it('Remove copies the quoted command, with no --force, and runs nothing', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    const odd = { ...PAY_TREE, repo: '/Users/ada/my repos/pay', path: "/Users/ada/my repos/pay/.worktrees/it's-PAY-131", branch: "it's-PAY-131" };
    worktrees = () => json({ worktrees: [odd], unavailable: [] });
    mount();
    const remove = within(await section()).getByRole('button', { name: /^Remove/ });
    expect(remove).toBeEnabled();
    expect(remove).toHaveAttribute(
      'title',
      'Copies the command. Sessions the board did not start — Copy prompt, a terminal — cannot be seen: make sure none is using this tree.'
    );
    await userEvent.click(remove);
    expect(writeText).toHaveBeenCalledWith(
      "git -C '/Users/ada/my repos/pay' worktree remove '/Users/ada/my repos/pay/.worktrees/it'\\''s-PAY-131'"
    );
    expect(writeText.mock.calls[0][0]).not.toContain('--force');
    expect(await within(await section()).findByText('Copied')).toBeInTheDocument();
    // Nothing was sent anywhere: no POST, and no other route asked.
    expect(posts()).toEqual([]);
  });

  it('shows the command itself when the clipboard refuses or does not exist', async () => {
    worktrees = () => json({ worktrees: [PAY_TREE], unavailable: [] });
    setClipboard({ writeText: jest.fn().mockRejectedValue(new Error('denied')) });
    mount();
    await userEvent.click(within(await section()).getByRole('button', { name: /^Remove/ }));
    expect(await within(await section()).findByText("git -C '/Users/ada/pay' worktree remove '/Users/ada/pay/.worktrees/PAY-131-refund'")).toBeInTheDocument();
  });

  /*
    #1141: a Run's session cuts its own tree some time AFTER it goes live, so the read its start triggers lands before the tree exists, and the fold never drew it
    until the session ended. The trees are read again on a clock while a session is live, and at once when another one goes live.
  */
  describe('while a session is live', () => {
    const NONE = { worktrees: [], unavailable: [] };
    const fold = (): HTMLElement | null => document.querySelector('.jira-wt-fold');
    const tick = (ms: number): Promise<void> => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
    /** The dialog over one sessions answer — `mount`'s tree, as an element, so a rerender keeps the body mounted. */
    const frame = (sessions: JiraSessionsPayload, issue: JiraIssue = CARD) => (
      <SettingsProvider>
        <JiraContext.Provider value={{ data: status(), loading: false, error: false, reload }}>
          <JiraSessionsContext.Provider value={{ data: sessions, error: null, reload: reloadSessions }}>
            <JiraDetail issue={issue} childrenOf={null} onOpenIssue={onOpenIssue} back={null} onBack={onBack} onWrote={onWrote} onRun={onRun} onClose={() => {}} />
          </JiraSessionsContext.Provider>
        </JiraContext.Provider>
      </SettingsProvider>
    );
    async function open(sessions: JiraSessionsPayload) {
      reload = jest.fn();
      reloadSessions = jest.fn(() => Promise.resolve());
      onOpenIssue = jest.fn();
      onBack = jest.fn();
      onWrote = jest.fn();
      onRun = jest.fn();
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      const view = render(frame(sessions), { wrapper: NoGitlab });
      await tick(0);
      return view;
    }
    afterEach(() => jest.useRealTimers());

    it('reads the trees again after JIRA_WORKTREES_POLL_MS, so the tree the session cut for itself gets its fold', async () => {
      worktrees = () => json(NONE);
      await open(payload(link()));
      expect(worktreeCalls()).toBe(1);
      expect(fold()).toBeNull();

      worktrees = () => json({ worktrees: [PAY_TREE], unavailable: [] });
      await tick(JIRA_WORKTREES_POLL_MS - 1);
      expect(worktreeCalls()).toBe(1);
      await tick(1);
      expect(worktreeCalls()).toBe(2);
      expect(fold()).not.toBeNull();
    });

    it('reads at once when a second session goes live, and not when a poll hands back the same ones', async () => {
      const view = await open(payload(link()));
      expect(worktreeCalls()).toBe(1);
      view.rerender(frame(payload(link())));
      await tick(0);
      expect(worktreeCalls()).toBe(1);
      view.rerender(frame(payload(link(), link({ sessionId: 's2' }))));
      await tick(0);
      expect(worktreeCalls()).toBe(2);
    });

    it('with no session live, reads once however long the clock runs', async () => {
      await open(payload());
      await tick(JIRA_WORKTREES_POLL_MS * 5);
      expect(worktreeCalls()).toBe(1);
    });

    it('stops reading when the session ends, after the one read its end asks for', async () => {
      const view = await open(payload(link()));
      view.rerender(frame(payload()));
      await tick(0);
      expect(worktreeCalls()).toBe(2);
      await tick(JIRA_WORKTREES_POLL_MS * 5);
      expect(worktreeCalls()).toBe(2);
    });

    it('a failed re-read keeps the fold, and the next one is still asked', async () => {
      worktrees = () => json({ worktrees: [PAY_TREE], unavailable: [] });
      await open(payload(link()));
      expect(fold()).not.toBeNull();
      worktrees = () => json({ error: 'git down' }, { status: 502 });
      await tick(JIRA_WORKTREES_POLL_MS);
      expect(worktreeCalls()).toBe(2);
      expect(fold()).not.toBeNull();
      await tick(JIRA_WORKTREES_POLL_MS);
      expect(worktreeCalls()).toBe(3);
    });

    it('a walk to another ticket draws nothing from the answer read for the last one', async () => {
      const both = { worktrees: [PAY_TREE, { ...PAY_TREE, branch: 'PAY-140-api', path: '/Users/ada/pay/.worktrees/PAY-140-api' }], unavailable: [] };
      worktrees = () => json(both);
      const view = await open(payload());
      expect(fold()).not.toBeNull();
      const slow = held();
      worktrees = () => slow.promise;
      view.rerender(frame(payload(), kid('PAY-140', 'Partial refund API', 'new')));
      await tick(0);
      expect(worktreeCalls()).toBe(2);
      expect(fold()).toBeNull();
      await act(async () => slow.release(await json(both)));
      expect(fold()).not.toBeNull();
    });

    it('a walk made while the last ticket’s read is still out aborts it and asks for the new ticket at once', async () => {
      // As a real `fetch` on a stalled link: no answer, and a rejection only once its own signal aborts.
      const treesCall = (n: number): RequestInit | undefined => calls.filter((c) => c.url === '/api/jira/worktrees')[n].init;
      worktrees = () =>
        new Promise<Response>((_, reject) => {
          const signal = treesCall(0)?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason));
        });
      const view = await open(payload());
      expect(worktreeCalls()).toBe(1);
      worktrees = () => json({ worktrees: [{ ...PAY_TREE, branch: 'PAY-140-api', path: '/Users/ada/pay/.worktrees/PAY-140-api' }], unavailable: [] });
      view.rerender(frame(payload(), kid('PAY-140', 'Partial refund API', 'new')));
      await tick(0);
      expect(treesCall(0)?.signal?.aborted).toBe(true);
      expect(worktreeCalls()).toBe(2);
      expect(fold()).not.toBeNull();
    });
  });

  it('disables Remove, titled with the key, while a session is live on it, and enables it again when the session goes', async () => {
    worktrees = () => json({ worktrees: [PAY_TREE], unavailable: [] });
    setClipboard({ writeText: jest.fn().mockResolvedValue(undefined) });
    const view = mount({ status: { live: SESSION() } });
    const remove = within(await section()).getByRole('button', { name: /^Remove/ });
    expect(remove).toBeDisabled();
    expect(remove).toHaveAttribute('title', 'a session is running on PAY-131');
    expect(remove.closest('.jira-wt-row')).not.toBeNull();

    view.rerender(
      <JiraContext.Provider value={{ data: status({ live: {} }), loading: false, error: false, reload }}>
        <JiraDetail issue={CARD} childrenOf={null} onOpenIssue={onOpenIssue} back={null} onBack={jest.fn()} onWrote={onWrote} onRun={onRun} onClose={() => {}} />
      </JiraContext.Provider>
    );
    // The rerender's wrapper differs from mount's, so the body remounts with its fold closed again: `section()` re-opens it.
    await waitFor(async () => expect(within(await section()).getByRole('button', { name: /^Remove/ })).toBeEnabled());
  });
});

describe('JiraDetail — a sub-task\'s parent: the link, its read and the parent-live line (spec 2026-11-11-jira-run-on-parent §4.1, §4.3)', () => {
  /*
    A sub-task under P-1, a parent that is on no board — the case the feature exists for. `P-1` is answered by `parentAnswer`, which a case may hold open
    (`held()`) to decide when the read lands relative to a second click, a rerender or the Run menu's own ask; every other issue read answers SUB's detail.
  */
  const SUB: JiraIssue = {
    ...CARD,
    key: 'PAY-175',
    summary: 'Prepare refund TODOs',
    type: { name: 'Sub-task', level: -1, subtask: true },
    parent: { key: 'P-1', summary: 'S', type: null, status: null },
    assignee: null,
    subtasks: 0
  };
  const PARENT: JiraIssueDetail = detail({ key: 'P-1', id: '1001', summary: 'S', url: 'https://acme.atlassian.net/browse/P-1', project: { key: 'P', name: 'Parent project' }, parent: null });
  let parentAnswer: () => Response | Promise<Response>;
  const minutesAgo = (m: number): string => new Date(Date.now() - m * 60_000).toISOString();
  // The one parent link: the head crumb's button (`JiraCrumbs`), titled with the parent's summary. Its read and its failure line are the head's too.
  const parentLink = (): HTMLElement => within(screen.getByRole('navigation', { name: 'Issue path' })).getByRole('button', { name: 'P-1' });
  const alerts = (): string[] => within(modal()).queryAllByRole('alert').map((a) => a.textContent ?? '');

  beforeEach(() => {
    parentAnswer = () => json(PARENT);
    answer = () => (urls[urls.length - 1] === '/api/jira/issue/P-1' ? parentAnswer() : json(detail({ ...SUB })));
  });

  it('links the parent in the head crumb; a double click reads P-1 once and pushes it with the same childrenOf', async () => {
    const pending = held();
    parentAnswer = () => pending.promise;
    const index: JiraChildrenIndex = new Map();
    mount({ issue: SUB, childrenOf: index });
    await screen.findByText(/not/);
    const crumbs = screen.getByRole('navigation', { name: 'Issue path' });
    expect((crumbs.textContent ?? '').replace(/\s+/g, ' ')).toBe('PPAY/P-1/PAY-175· Sprint 42');
    expect(crumbs.querySelector('.jira-detail-crumb-in')).toBeNull();
    expect(parentLink()).toHaveAttribute('title', 'S');
    expect(within(modal()).getAllByRole('button', { name: 'P-1' })).toHaveLength(1);
    await userEvent.click(parentLink());
    await userEvent.click(parentLink());
    expect(reads('P-1')).toBe(1);
    expect(parentLink()).toHaveAttribute('aria-busy', 'true');
    await act(async () => pending.release(json(PARENT)));
    await waitFor(() => expect(onOpenIssue).toHaveBeenCalledTimes(1));
    expect(onOpenIssue.mock.calls[0][0].key).toBe('P-1');
    expect(onOpenIssue.mock.calls[0][1]).toBe(index);
  });

  it('a failed read says so in an alert and stays on the sub-task', async () => {
    parentAnswer = () => json({ error: 'boom' }, { status: 500 });
    mount({ issue: SUB });
    await screen.findByText(/not/);
    await userEvent.click(parentLink());
    await waitFor(() => expect(alerts()).toEqual(['boom']));
    expect(document.querySelector('.jira-detail-head')).toContainElement(within(modal()).getByRole('alert'));
    expect(onOpenIssue).not.toHaveBeenCalled();
  });

  it('draws no link and no Run on without a parent', async () => {
    const orphan: JiraIssue = { ...SUB, parent: null };
    answer = () => json(detail({ ...orphan }));
    mount({ issue: orphan });
    await screen.findByText(/not/);
    expect(within(screen.getByRole('navigation', { name: 'Issue path' })).queryByRole('button')).toBeNull();
    expect(fact('Parent')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Run PAY-175' }));
    expect(screen.queryByRole('group', { name: 'Run on' })).toBeNull();
  });

  it('drops a parent read that lands after the Detail swapped to another issue (Review Focus 1)', async () => {
    const pending = held();
    parentAnswer = () => pending.promise;
    const view = mount({ issue: SUB });
    await screen.findByText(/not/);
    await userEvent.click(parentLink());
    const other: JiraIssue = { ...CARD, key: 'PAY-9', summary: 'Another' };
    view.rerender(
      <SettingsProvider>
        <JiraContext.Provider value={{ data: status(), loading: false, error: false, reload }}>
          <JiraSessionsContext.Provider value={{ data: null, error: null, reload: reloadSessions }}>
            <JiraDetail issue={other} childrenOf={null} onOpenIssue={onOpenIssue} back={null} onBack={onBack} onWrote={onWrote} onRun={onRun} onClose={() => {}} />
          </JiraSessionsContext.Provider>
        </JiraContext.Provider>
      </SettingsProvider>
    );
    await act(async () => pending.release(json(PARENT)));
    await act(async () => {});
    expect(onOpenIssue).not.toHaveBeenCalled();
  });

  it('opens nothing when the parent read lands after the Detail closed (final review)', async () => {
    const pending = held();
    parentAnswer = () => pending.promise;
    const view = mount({ issue: SUB });
    await screen.findByText(/not/);
    await userEvent.click(parentLink());
    view.unmount();
    await act(async () => pending.release(json(PARENT)));
    await act(async () => {});
    expect(onOpenIssue).not.toHaveBeenCalled();
  });

  it("joins the link's pending read when the Detail's Run menu picks the parent (Review Focus 3)", async () => {
    const pending = held();
    parentAnswer = () => pending.promise;
    mount({ issue: SUB });
    await screen.findByText(/not/);
    await userEvent.click(parentLink());
    await userEvent.click(screen.getByRole('button', { name: 'Run PAY-175' }));
    await userEvent.click(within(screen.getByRole('group', { name: 'Run on' })).getByRole('button', { name: /^P-1\b/ }));
    expect(reads('P-1')).toBe(1);
    await act(async () => pending.release(json(PARENT)));
  });

  it('draws the parent-live line under the empty band\'s title (no sub-line without an ended run), and its click opens the parent', async () => {
    mount({ issue: SUB, sessions: payload(link({ key: 'P-1', sessionId: 'p', state: 'working', repo: '/r/microservice' })) });
    await screen.findByText(/not/);
    await openTab(/^Agent/);
    const line = screen.getByRole('button', { name: 'Parent P-1 · Working · microservice →' });
    expect(line.previousElementSibling).toHaveClass('jira-detail-agent-none');
    expect(line.querySelector('.ui-stripe-dot')).toHaveAttribute('data-tone');
    await userEvent.click(line);
    await waitFor(() => expect(onOpenIssue).toHaveBeenCalledTimes(1));
    expect(onOpenIssue.mock.calls[0][0].key).toBe('P-1');
  });

  it("leads the live band with the parent's newest live session, right under the next-step line, with +1 more", async () => {
    mount({
      issue: SUB,
      sessions: payload(
        link({ key: 'PAY-175', sessionId: 'own', state: 'plan', repo: '/r/web', startedAt: minutesAgo(3), stateSince: minutesAgo(3) }),
        link({ key: 'P-1', sessionId: 'older', state: 'quiet', repo: '/r/api', startedAt: minutesAgo(30), stateSince: minutesAgo(30) }),
        link({ key: 'P-1', sessionId: 'newer', state: 'working', repo: '/r/microservice', startedAt: minutesAgo(25), stateSince: minutesAgo(25) })
      )
    });
    await screen.findByText(/not/);
    await openTab(/^Agent/);
    const line = document.querySelector('.jira-detail-agent-band .jira-detail-parent-line') as HTMLElement;
    // The Agent tab's band has no label row since Run ▾ moved to the modal head (Task 7): the next-step line is the one row above the parent line.
    expect(line.previousElementSibling).toHaveClass('jira-detail-next');
    expect(line.previousElementSibling?.previousElementSibling ?? null).toBeNull();
    expect(line.querySelector('.jira-detail-agent-child-text')).toHaveTextContent(/^Parent P-1 · Working · microservice →$/);
    expect(line).toHaveTextContent('+1 more');
  });

  it('draws the read alert in the head and the write alert under the strip; the next crumb click clears only the read one', async () => {
    parentAnswer = () => json({ error: 'boom' }, { status: 500 });
    post = () => json({ error: 'Jira refused: nope' }, { status: 502 });
    mount({ issue: SUB });
    await screen.findByText(/not/);
    await userEvent.click(parentLink());
    await waitFor(() => expect(alerts()).toEqual(['boom']));
    await userEvent.click(assignChip());
    await waitFor(() => expect(alerts()).toEqual(['boom', 'Jira refused: nope']));
    const pending = held();
    parentAnswer = () => pending.promise;
    await userEvent.click(parentLink());
    expect(alerts()).toEqual(['Jira refused: nope']);
    await act(async () => pending.release(json(PARENT)));
  });

  it("shows a menu's failure only in the menu, and a link's failure only in the Detail (spec §4.2)", async () => {
    parentAnswer = () => json({ error: 'boom' }, { status: 500 });
    mount({ issue: SUB });
    await screen.findByText(/not/);
    await userEvent.click(screen.getByRole('button', { name: 'Run PAY-175' }));
    await userEvent.click(within(screen.getByRole('group', { name: 'Run on' })).getByRole('button', { name: /^P-1\b/ }));
    await waitFor(() => expect(document.querySelector('.jira-run-target-note')).toHaveTextContent('boom'));
    expect(alerts()).toEqual([]);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(parentLink());
    await waitFor(() => expect(alerts()).toEqual(['boom']));
    const pending = held();
    parentAnswer = () => pending.promise;
    await userEvent.click(screen.getByRole('button', { name: 'Run PAY-175' }));
    await userEvent.click(within(screen.getByRole('group', { name: 'Run on' })).getByRole('button', { name: /^P-1\b/ }));
    expect(document.querySelector('.jira-run-target-note')).toBeNull();
    await act(async () => pending.release(json(PARENT)));
  });

  it("draws no parent line for a story whose epic is live — only a sub-task's parent gets one", async () => {
    mount({ sessions: payload(link({ key: 'PAY-120', sessionId: 'epic' })) });
    await screen.findByText(/not/);
    expect(screen.queryByRole('button', { name: /^Parent PAY-120/ })).toBeNull();
    expect(document.querySelector('.jira-detail-parent-line')).toBeNull();
  });
});

/*
  §9 cases 8–16 through the modal (Jira detail tabs Task 7): the body's shared table (`test/helpers/ticket-body-cases.ts`), whose fixtures reach the screen
  the way the shell's would — the GitLab, Jira and sessions answers through their contexts, the detail through this frame's own read. The page runs the same
  table through its frame (Task 8). The fetch stub answers only the fixture's own key, so a stray read of another issue stays pending rather than drawing a
  ticket the case did not ask for; a landed write is the modal's `onWrote` plus its re-read of the detail, which is what the body's `onWrote(true)` asks of it.
*/
describe('JiraDetail — the ticket body, through the modal', () => {
  let current: ResolvedFixture;
  let sent: string[];
  let detailReads: Record<string, number>;

  beforeEach(() => {
    sent = [];
    detailReads = {};
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        sent.push(url);
        return json({ ok: true, reread: true });
      }
      if (url === '/api/agents/status') return json(current.agents);
      if (url === '/api/jira/worktrees') return json({ worktrees: [], unavailable: [] });
      if (url.startsWith('/api/jira/issue/')) {
        const key = url.slice('/api/jira/issue/'.length);
        detailReads[key] = (detailReads[key] ?? 0) + 1;
        if (key === current.issue.key) return json(current.detail);
      }
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
  });

  interface Frame {
    onOpenIssue: jest.Mock;
    onBack: jest.Mock;
    onReview: jest.Mock;
    onWrote: jest.Mock;
  }
  const frame = (f: ResolvedFixture, cb: Frame) => (
    <SettingsProvider>
      <GitlabContext.Provider value={{ data: f.gitlab, error: null, refresh: () => Promise.resolve(f.gitlab) }}>
        <JiraContext.Provider value={{ data: f.status, loading: false, error: false, reload: jest.fn() }}>
          <JiraSessionsContext.Provider value={{ data: f.sessions, error: null, reload: jest.fn(() => Promise.resolve()) }}>
            <JiraDetail
              issue={f.issue}
              childrenOf={null}
              onOpenIssue={cb.onOpenIssue}
              back={f.back}
              onBack={cb.onBack}
              onWrote={cb.onWrote}
              onRun={jest.fn()}
              onReview={cb.onReview}
              onClose={() => {}}
            />
          </JiraSessionsContext.Provider>
        </JiraContext.Provider>
      </GitlabContext.Provider>
    </SettingsProvider>
  );
  /** Waits for the shown key's read to be asked, then lets every answer already queued — the detail, the agents status, the worktrees — land inside `act`. */
  const settle = async (key: string): Promise<void> => {
    await waitFor(() => expect(detailReads[key] ?? 0).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  ticketBodyCases(async (f: BodyFixture) => {
    current = resolveFixture(f);
    const cb: Frame = { onOpenIssue: jest.fn(), onBack: jest.fn(), onReview: jest.fn(), onWrote: jest.fn() };
    const view = render(frame(current, cb));
    await settle(current.issue.key);
    return {
      rerender: async (next: BodyFixture) => {
        current = resolveFixture(next);
        view.rerender(frame(current, cb));
        await settle(current.issue.key);
      },
      onOpenIssue: cb.onOpenIssue,
      onBack: cb.onBack,
      onReview: cb.onReview,
      posts: () => [...sent],
      wrote: async () => {
        await waitFor(() => expect(cb.onWrote).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(detailReads[current.issue.key]).toBe(2));
      }
    };
  });
});
