/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import JiraView from '../../client/src/components/jira/JiraView';
import { JiraSessionsContext, JiraSessionsProvider } from '../../client/src/hooks/JiraSessionsContext';
import { JiraProvider } from '../../client/src/hooks/JiraContext';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { setJiraPage } from '../../client/src/hooks/useJiraPage';
import { setJiraDetailTab } from '../../client/src/hooks/useJiraDetailTab';
import { resetJiraListFilters, setJiraListFilters } from '../../client/src/hooks/useJiraListFilters';
import { applyListFilters, DEFAULT_LIST_FILTERS, runKey, sessionsEmptyTitle, stubIssue, type ListRow } from '../../client/src/lib/jira-list';
import { runLabel } from '../../client/src/lib/jira-sessions';
import { NoGitlab } from '../helpers/no-gitlab';
import { daysAgoStamp } from '../helpers/dates';
import { settle } from '../helpers/settle';
import { JIRA_BUILTIN_LABELS } from '../../shared/types';
import type { JiraBoardStatus, JiraEndReason, JiraIssue, JiraLiveSession, JiraStatusPayload } from '../../shared/types';

/*
  Jira › Sessions (Jira sessions, Task 12, moved here from the Board's List by the Sessions-page spec; spec §7.2, C7; DESIGN.md §8.9.1) — the real page over a mocked `fetch`, rendered through `JiraView` because it hosts the
  section's one sessions provider the List reads. Sessions are links handed to the sessions answer, each with a state of its own; a Starting row is NOT a link
  but a status `live` reservation, as the server hands it out. Every instant is relative to the clock the assertion runs under (`test/helpers/dates.ts`).
*/

const ADA = { accountId: 'acc-ada', name: 'Ada Lovelace' };

function issue(key: string, summary: string): JiraIssue {
  return {
    key,
    id: `1${key.replace(/\D/g, '')}`,
    url: `https://acme.atlassian.net/browse/${key}`,
    summary,
    project: { key: key.split('-')[0], name: 'Payments' },
    type: { name: 'Task', level: 0, subtask: false },
    status: { name: 'To Do', category: 'new' },
    priority: null,
    assignee: null,
    reporter: null,
    parent: null,
    subtasks: 0,
    labels: [],
    sprint: null,
    created: daysAgoStamp(10),
    updated: daysAgoStamp(1),
    resolved: null
  };
}

const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();
const daysAgo = (d: number): string => hoursAgo(d * 24);

const ALPHA: JiraBoardStatus = {
  id: 'b_000a1fa0',
  name: 'Alpha board',
  roots: [],
  queries: [{ id: 'q_00000001', label: 'Mine', jql: 'assignee = currentUser()' }],
  interval: '1m',
  polledAt: new Date(Date.now() - 12_000).toISOString(),
  count: 4,
  truncated: false,
  failures: []
};
const BETA: JiraBoardStatus = { ...ALPHA, id: 'b_000be7a0', name: 'Beta board', count: 1 };

const ISSUES: Record<string, JiraIssue> = {
  'PAY-131': issue('PAY-131', 'Refund partial captures'),
  'PAY-120': issue('PAY-120', 'Refund flows'),
  'PAY-140': issue('PAY-140', 'Currency symbol missing on receipts'),
  'PAY-151': issue('PAY-151', 'Rounding wrong on invoices')
};

function status(over: Partial<JiraStatusPayload> = {}): JiraStatusPayload {
  return {
    configured: true,
    configUnreadable: null,
    site: 'acme.atlassian.net',
    me: ADA,
    tokenKind: 'classic',
    access: 'ok',
    detail: null,
    boards: [ALPHA, BETA],
    repos: { PAY: ['/home/ada/pay'] },
    repoDefaults: {},
    projects: [],
    skills: [],
    calls: { sweep: 0, last429At: null },
    live: {},
    armed: true,
    home: '/home/ada',
    mentions: null,
    ...over
  };
}

interface LinkOver {
  key: string;
  id: string;
  state: string;
  startedAt: string;
  endedAt?: string | null;
  how?: 'run' | 'branch' | 'manual';
  branch?: string | null;
  repo?: string;
  summary?: string;
}

/** One link as `GET /api/jira/sessions` carries it. `how: 'run'` gets an action so the Run column has a word; the others have none, as the store keeps them. */
function link(o: LinkOver) {
  const how = o.how ?? 'run';
  const ended = o.endedAt !== undefined && o.endedAt !== null;
  return {
    key: o.key,
    sessionId: o.id,
    how,
    action: how === 'run' ? 'context' : null,
    name: `session ${o.id}`,
    repo: o.repo ?? '/home/ada/pay',
    branch: o.branch ?? null,
    surface: 'dashboard',
    model: 'opus',
    effort: null,
    snapshot: { summary: o.summary ?? `Snapshot of ${o.key}`, type: 'Task', parentKey: null as string | null },
    startedAt: o.startedAt,
    endedAt: ended ? o.endedAt : null,
    endReason: ended ? ('stopped' as JiraEndReason) : null,
    quietSince: null,
    reattachedAt: null,
    state: ended ? 'ended' : o.state,
    row: null,
    stateSince: o.startedAt
  };
}

let statusAnswer: JiraStatusPayload;
let lists: Record<string, JiraIssue[]>;
let links: ReturnType<typeof link>[];
/** The sessions answer's `saveError`; `null` unless a case sets it. */
let saveError: { message: string; at: string } | null = null;

const ok = (body: unknown) =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(typeof body === 'string' ? body : '') } as Response);

beforeEach(() => {
  localStorage.clear();
  resetJiraListFilters();
  // The Detail's tab is a module store that outlives a mount (and the storage clear above): every case opens on Ticket, as a first open does.
  setJiraDetailTab('ticket');
  statusAnswer = status();
  lists = { [ALPHA.id]: Object.values(ISSUES), [BETA.id]: [ISSUES['PAY-131']] };
  links = [];
  saveError = null;
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/jira') return ok(statusAnswer);
    if (url.startsWith('/api/jira/sessions')) return ok({ links, reachable: true, rowsAt: null, saveError });
    const m = /^\/api\/jira\/boards\/([^/]+)\/issues$/.exec(url);
    if (m !== null) return ok({ issues: lists[decodeURIComponent(m[1])] ?? [], polledAt: ALPHA.polledAt });
    if (url === '/api/jira/worktrees') return ok({ worktrees: [], unavailable: [] });
    if (url === '/api/agents/status') return ok({ enabled: true, reachable: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits', projectPaths: [] });
    return ok({});
  }) as unknown as typeof fetch;
});

async function renderList(onOpenJiraPage: (p: string) => void = jest.fn()): Promise<void> {
  setJiraPage('sessions');
  render(
    <SettingsProvider>
      <JiraProvider>
        <JiraSessionsProvider open>
          <JiraView onOpenJiraPage={onOpenJiraPage} />
        </JiraSessionsProvider>
      </JiraProvider>
    </SettingsProvider>,
    { wrapper: NoGitlab }
  );
  await screen.findByRole('region', { name: 'Sessions' });
  // The sessions answer lands after the shell's: wait for the rows (or the empty line) rather than the section.
  await waitFor(() => expect(screen.queryByText('loading…')).toBeNull());
}

const rowTags = (): string[] => Array.from(document.querySelectorAll('tr.jira-list-row')).map((r) => `${r.getAttribute('data-key')}:${r.getAttribute('data-state')}`);
const group = (label: 'Live' | 'Ended'): HTMLElement => screen.getByRole('rowgroup', { name: label });
const groupTags = (label: 'Live' | 'Ended'): string[] =>
  Array.from(group(label).querySelectorAll('tr.jira-list-row')).map((r) => `${r.getAttribute('data-key')}:${r.getAttribute('data-state')}`);
const chip = (label: string): HTMLElement => within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: new RegExp(`^${label}\\b`) });
const chipCount = (label: string): string => chip(label).querySelector('.ui-seg-count')?.textContent ?? '';

/** Opens the Filters popover and returns its dialog; a second call finds it already open. */
async function filters(): Promise<HTMLElement> {
  if (screen.queryByRole('dialog', { name: 'Filters' }) === null) await userEvent.click(screen.getByRole('button', { name: /^Filters/ }));
  return screen.findByRole('dialog', { name: 'Filters' });
}

/** The fixture most cases share: five live sessions across the board's tickets (one started 10 d ago) and three ended ones (one 10 d ago). */
function standardLinks(): void {
  links = [
    link({ key: 'PAY-131', id: 'plan1', state: 'plan', startedAt: hoursAgo(3), branch: 'feat/refund-partial' }),
    link({ key: 'PAY-140', id: 'reply1', state: 'reply', startedAt: hoursAgo(8) }),
    link({ key: 'PAY-120', id: 'work1', state: 'working', startedAt: hoursAgo(5) }),
    // Live for ten days: the window filters ENDED rows only, so this one must stay.
    link({ key: 'PAY-120', id: 'work2', state: 'working', startedAt: daysAgo(10) }),
    link({ key: 'PAY-151', id: 'quiet1', state: 'quiet', startedAt: hoursAgo(1) }),
    link({ key: 'PAY-131', id: 'end1', state: 'ended', startedAt: daysAgo(3), endedAt: daysAgo(2) }),
    link({ key: 'PAY-120', id: 'end2', state: 'ended', startedAt: daysAgo(2), endedAt: daysAgo(1) }),
    link({ key: 'PAY-151', id: 'end3', state: 'ended', startedAt: daysAgo(11), endedAt: daysAgo(10) })
  ];
}

describe('the Sessions page', () => {
  it('groups Live above Ended and sorts each: Live by state then newest start, Ended by newest end', async () => {
    standardLinks();
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    expect(groupTags('Live')).toEqual(['PAY-131:plan', 'PAY-140:reply', 'PAY-120:working', 'PAY-120:working', 'PAY-151:quiet']);
    // The two working rows on PAY-120: the one started 5 h ago comes before the one started 10 d ago.
    const working = Array.from(group('Live').querySelectorAll('tr[data-state="working"]')).map((r) => r.textContent ?? '');
    expect(working).toHaveLength(2);
    expect(working[0]).toMatch(/5h/);
    expect(working[1]).toMatch(/10d/);
    // Ended: newest end first (1 d, then 2 d); the 10 d one is outside the default 7 d window.
    expect(groupTags('Ended')).toEqual(['PAY-120:ended', 'PAY-131:ended']);
    // Live is drawn before Ended in the document.
    expect(group('Live').compareDocumentPosition(group('Ended')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('rowgroup', { name: 'Live' })).toHaveTextContent('Live · 5');
    expect(screen.getByRole('rowgroup', { name: 'Ended' })).toHaveTextContent('Ended · 2');
  });

  it('keeps a live row started 10 d ago under the 7 d window and hides an ended row from 10 d ago', async () => {
    standardLinks();
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    const tags = rowTags();
    expect(tags.filter((t) => t === 'PAY-120:working')).toHaveLength(2);
    // PAY-151's ended session (10 d ago) is hidden; its live quiet one is not.
    expect(tags).not.toContain('PAY-151:ended');
    expect(tags).toContain('PAY-151:quiet');
    expect(screen.getByText(/ended sessions older than 7 d are hidden/)).toBeInTheDocument();

    // Widening the window to all brings the old ended row back; live rows did not move.
    act(() => setJiraListFilters({ window: 'all' }));
    await waitFor(() => expect(rowTags()).toContain('PAY-151:ended'));
    expect(groupTags('Ended')).toEqual(['PAY-120:ended', 'PAY-131:ended', 'PAY-151:ended']);
  });

  it('draws each chip with its count and filters to it', async () => {
    standardLinks();
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    // Needs you: plan + reply. Working: two. Ended: two inside the window. All: five live + two ended.
    expect(chipCount('All')).toBe('7');
    expect(chipCount('Needs you')).toBe('2');
    expect(chipCount('Working')).toBe('2');
    expect(chipCount('Ended')).toBe('2');

    await userEvent.click(chip('Needs you'));
    expect(rowTags()).toEqual(['PAY-131:plan', 'PAY-140:reply']);
    // A pressed chip does not shrink its neighbours' counts.
    expect(chipCount('Working')).toBe('2');
    expect(chip('Needs you')).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(chip('Working'));
    expect(rowTags()).toEqual(['PAY-120:working', 'PAY-120:working']);

    await userEvent.click(chip('Ended'));
    expect(rowTags()).toEqual(['PAY-120:ended', 'PAY-131:ended']);
    expect(screen.queryByRole('rowgroup', { name: 'Live' })).toBeNull();

    await userEvent.click(chip('All'));
    expect(rowTags()).toHaveLength(7);
  });

  it('All tickets shows a session on a key that is not on the board, with its snapshot summary', async () => {
    links = [
      link({ key: 'PAY-131', id: 'on1', state: 'working', startedAt: hoursAgo(2) }),
      link({ key: 'ZZ-9', id: 'off1', state: 'working', startedAt: hoursAgo(1), summary: 'Off board thing' })
    ];
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    expect(rowTags()).toEqual(['PAY-131:working']);
    expect(screen.queryByText('Off board thing')).toBeNull();
    expect(screen.getByText(/this board only/)).toBeInTheDocument();

    await userEvent.click(within(await filters()).getByRole('button', { name: 'All tickets' }));
    expect(await screen.findByText('Off board thing')).toBeInTheDocument();
    expect(rowTags()).toEqual(['ZZ-9:working', 'PAY-131:working']);
    expect(screen.queryByText(/this board only/)).toBeNull();
  });

  /*
    The rail's Needs-you badge counts every live link that needs the reader, whatever the board (`needsYouCount`), so a List scoped to the board drew `1` on the
    rail over a page with nothing to answer — a reply draft on a mentioned ticket that is on no board was the case that surfaced it. A live link that needs the
    reader is in scope with All tickets off; one that is merely working, or has ended, off the board is still not.
  */
  it('with All tickets off, a live off-board session that needs you is drawn — a working or ended off-board one is not', async () => {
    links = [
      link({ key: 'PAY-131', id: 'on1', state: 'working', startedAt: hoursAgo(3) }),
      link({ key: 'ZZ-7', id: 'off-q', state: 'reply', startedAt: hoursAgo(2), summary: 'Off board question' }),
      link({ key: 'ZZ-8', id: 'off-w', state: 'working', startedAt: hoursAgo(1), summary: 'Off board working' }),
      link({ key: 'ZZ-9', id: 'off-e', state: 'ended', startedAt: daysAgo(2), endedAt: daysAgo(1), summary: 'Off board ended' })
    ];
    await renderList();
    expect(await screen.findByText('Off board question')).toBeInTheDocument();
    expect([...rowTags()].sort()).toEqual(['PAY-131:working', 'ZZ-7:reply']);
    expect(screen.queryByText('Off board working')).toBeNull();
    expect(screen.queryByText('Off board ended')).toBeNull();
    expect(chipCount('Needs you')).toBe('1');
  });

  /*
    A session run on a sub-task's parent story (`Run on`, #499) is linked to the PARENT's key, and the parent is usually on no board — so with All tickets off
    the person's own running session vanished from Sessions. A parent of a sub-task the board holds is in scope, marked `via <SUB-TASK>`; a story's epic is
    not (the `Run on` toggle's own condition: only a sub-task's parent owns its branch).
  */
  it('a session on the off-board parent of a sub-task on the board is in scope with All tickets off, marked via the sub-task', async () => {
    const sub: JiraIssue = { ...issue('PAY-160', 'Refund sub-task'), type: { name: 'Sub-task', level: -1, subtask: true }, parent: { key: 'PAY-100', summary: 'Refunds story', type: null, status: null } };
    const story: JiraIssue = { ...issue('PAY-170', 'Story under an epic'), parent: { key: 'EP-1', summary: 'Payments epic', type: null, status: null } };
    lists = { ...lists, [ALPHA.id]: [...Object.values(ISSUES), sub, story] };
    links = [
      link({ key: 'PAY-100', id: 'par1', state: 'working', startedAt: hoursAgo(1), summary: 'Refunds story' }),
      link({ key: 'EP-1', id: 'epic1', state: 'working', startedAt: hoursAgo(2), summary: 'Payments epic' })
    ];
    await renderList();
    await waitFor(() => expect(rowTags()).toEqual(['PAY-100:working']));
    const row = screen.getByRole('row', { name: 'Session on PAY-100' });
    expect(row).toHaveTextContent('Refunds story');
    expect(row).toHaveTextContent('via PAY-160');
    expect(screen.queryByText('Payments epic')).toBeNull();

    // All tickets on: the epic's session joins, unmarked; the parent keeps its mark.
    await userEvent.click(within(await filters()).getByRole('button', { name: 'All tickets' }));
    await waitFor(() => expect(rowTags()).toEqual(['PAY-100:working', 'EP-1:working']));
    expect(screen.getByRole('row', { name: 'Session on EP-1' })).not.toHaveTextContent(/via /);
    expect(screen.getByRole('row', { name: 'Session on PAY-100' })).toHaveTextContent('via PAY-160');
  });

  it('an ended row gets Reopen, and Run ▾ when the ticket has only a live branch link', async () => {
    links = [
      link({ key: 'PAY-131', id: 'b1', state: 'working', startedAt: hoursAgo(2), how: 'branch', branch: 'feat/refund-partial' }),
      link({ key: 'PAY-131', id: 'e1', state: 'ended', startedAt: daysAgo(2), endedAt: daysAgo(1) }),
      // PAY-120 has a live RUN link: its ended row must not offer a second Start.
      link({ key: 'PAY-120', id: 'r1', state: 'working', startedAt: hoursAgo(2), how: 'run' }),
      link({ key: 'PAY-120', id: 'e2', state: 'ended', startedAt: daysAgo(2), endedAt: daysAgo(1) })
    ];
    statusAnswer = status({ live: { 'PAY-120': { name: 'run', sessionId: 'r1', startedAt: hoursAgo(2), repo: '/home/ada/pay', starting: false } as JiraLiveSession } });
    await renderList();
    await waitFor(() => expect(rowTags().length).toBe(4));
    const ended = (key: string): HTMLElement => within(group('Ended')).getByRole('row', { name: `Session on ${key}` });
    expect(within(ended('PAY-131')).getByRole('link', { name: 'Reopen' })).toBeInTheDocument();
    expect(within(ended('PAY-131')).getByRole('button', { name: 'Run PAY-131' })).toBeInTheDocument();
    expect(within(ended('PAY-120')).getByRole('link', { name: 'Reopen' })).toBeInTheDocument();
    expect(within(ended('PAY-120')).queryByRole('button', { name: /^Run PAY-120/ })).toBeNull();
    // A live row never carries Run ▾.
    expect(within(group('Live')).queryByRole('button', { name: /^Run PAY/ })).toBeNull();
  });

  it('a click anywhere on a row opens Detail; its own Run ▾, that menu\'s panel and a text selection do not', async () => {
    links = [
      link({ key: 'PAY-131', id: 'b1', state: 'working', startedAt: hoursAgo(2), how: 'branch', branch: 'feat/refund-partial' }),
      link({ key: 'PAY-131', id: 'e1', state: 'ended', startedAt: daysAgo(2), endedAt: daysAgo(1) })
    ];
    await renderList();
    await waitFor(() => expect(rowTags().length).toBe(2));
    const modal = (): Element | null => document.querySelector('[role="dialog"][aria-modal="true"]');
    const ended = (): HTMLElement => within(group('Ended')).getByRole('row', { name: 'Session on PAY-131' });

    // Run ▾ is the button's, and so is a click on the panel it opens inside the cell: neither opens Detail.
    await userEvent.click(within(ended()).getByRole('button', { name: 'Run PAY-131' }));
    const panel = ended().querySelector('[role="dialog"]');
    expect(panel).not.toBeNull();
    await userEvent.click(panel as HTMLElement);
    expect(modal()).toBeNull();
    await userEvent.keyboard('{Escape}');

    // A click that ends a text selection is someone copying, not opening.
    const selection = jest.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'feat/refund-partial' } as unknown as Selection);
    await userEvent.click(within(group('Live')).getByText('feat/refund-partial'));
    expect(modal()).toBeNull();
    selection.mockRestore();

    // A plain cell — the branch, nowhere near the summary — opens Detail for that row's ticket.
    await userEvent.click(within(group('Live')).getByText('feat/refund-partial'));
    expect(await screen.findByRole('dialog', { name: 'Refund partial captures' })).toHaveAttribute('aria-modal', 'true');
  });

  it('the Repository and Run cells carry their full text as a title, since both ellipsise (ui-verify D14, D15)', async () => {
    links = [link({ key: 'PAY-131', id: 'b1', state: 'working', startedAt: hoursAgo(2), how: 'branch', branch: 'feat/refund-partial', repo: '/home/ada/dev-api-gateway' })];
    await renderList();
    await waitFor(() => expect(rowTags().length).toBe(1));
    const row = within(group('Live')).getByRole('row', { name: 'Session on PAY-131' });
    expect(row.querySelector('td.jira-list-repo')).toHaveAttribute('title', 'dev-api-gateway · feat/refund-partial');
    const run = row.querySelector('td.jira-list-run') as HTMLElement;
    expect(run.textContent).not.toBe('');
    expect(run).toHaveAttribute('title', run.textContent as string);
  });

  it('draws a Starting row from the status reservation, with no buttons', async () => {
    statusAnswer = status({ live: { 'PAY-151': { name: 'jira run', sessionId: null, startedAt: hoursAgo(0.01), repo: '/home/ada/pay', starting: true } } });
    await renderList();
    await waitFor(() => expect(rowTags()).toEqual(['PAY-151:starting']));
    const row = screen.getByRole('row', { name: 'Session on PAY-151' });
    expect(within(row).queryAllByRole('button').map((b) => b.textContent)).toEqual(['Rounding wrong on invoices']);
  });

  it('search matches the branch, the key, the summary and the repo', async () => {
    standardLinks();
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    const search = screen.getByRole('searchbox', { name: 'Search sessions' });

    await userEvent.type(search, 'refund-partial');
    expect(rowTags()).toEqual(['PAY-131:plan']);

    await userEvent.clear(search);
    await userEvent.type(search, 'pay-140');
    expect(rowTags()).toEqual(['PAY-140:reply']);

    await userEvent.clear(search);
    await userEvent.type(search, 'currency symbol');
    expect(rowTags()).toEqual(['PAY-140:reply']);

    await userEvent.clear(search);
    await userEvent.type(search, 'nothing like this');
    expect(rowTags()).toEqual([]);
    expect(screen.getByText('No sessions match')).toBeInTheDocument();
  });

  it('one session on a ticket two boards hold is one row with All tickets on', async () => {
    links = [link({ key: 'PAY-131', id: 'only', state: 'working', startedAt: hoursAgo(2) })];
    await renderList();
    await waitFor(() => expect(rowTags().length).toBe(1));
    await userEvent.click(within(await filters()).getByRole('button', { name: 'All tickets' }));
    expect(rowTags()).toEqual(['PAY-131:working']);
    expect(document.querySelectorAll('tr.jira-list-row')).toHaveLength(1);
  });

  it('the Repo select narrows the rows to one repository', async () => {
    links = [
      link({ key: 'PAY-131', id: 'a', state: 'working', startedAt: hoursAgo(2), repo: '/home/ada/pay' }),
      link({ key: 'PAY-120', id: 'b', state: 'working', startedAt: hoursAgo(3), repo: '/home/ada/ledger' })
    ];
    await renderList();
    await waitFor(() => expect(rowTags().length).toBe(2));
    await userEvent.click(within(await filters()).getByRole('button', { name: 'ledger' }));
    await waitFor(() => expect(rowTags()).toEqual(['PAY-120:working']));
  });

  it('Ended within 30 d widens to the 10-day-old ended row, and Clear resets the popover filters but not the Show pick', async () => {
    standardLinks();
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    expect(rowTags()).not.toContain('PAY-151:ended');
    await userEvent.click(chip('Ended'));
    const dialog = await filters();
    await userEvent.click(within(dialog).getByRole('button', { name: '30 d' }));
    await waitFor(() => expect(rowTags()).toContain('PAY-151:ended'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'All tickets' }));
    expect(screen.getByRole('button', { name: 'Filters, 2 set' })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Clear all' }));
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '7 d' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByRole('button', { name: 'All tickets' })).toHaveAttribute('aria-pressed', 'false');
    expect(chip('Ended')).toHaveAttribute('aria-pressed', 'true');
  });

  it('rows carry the stripe in their state tone and the State cell reads the long word', async () => {
    standardLinks();
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    const plan = document.querySelector('tr[data-key="PAY-131"][data-state="plan"]') as HTMLElement;
    expect(plan).toHaveClass('ui-stripe');
    expect(plan).toHaveAttribute('data-tone', 'amber');
    expect(plan.querySelector('.jira-list-state')).toHaveTextContent('Waiting for plan approval');
    expect(document.querySelector('tr[data-state="ended"]')).toHaveAttribute('data-tone', 'grey');
  });

  it('an empty page names the board and the window, and offers the board and 30 days', async () => {
    links = [];
    const go = jest.fn();
    await renderList(go);
    act(() => setJiraListFilters({ window: '24h' }));
    expect(await screen.findByText('No sessions on Alpha board in the last 24 hours')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show 30 days' }));
    expect(await screen.findByText('No sessions on Alpha board in the last 30 days')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show 30 days' })).toBeNull();
    act(() => setJiraListFilters({ window: 'all' }));
    expect(await screen.findByText('No sessions on Alpha board')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show 30 days' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Go to the board' }));
    expect(go).toHaveBeenCalledWith('board');
  });

  /*
    #1141: the empty title is a claim about the whole board ("No sessions on Alpha board in the last 7 days"), and a Repository or Run filter that leaves no row
    does not make it true: in both cases below the board has a live session, in the other repository or under the other run. The option itself is offered because
    an ended row outside the window still carries it.
  */
  it.each([
    ['Repository', { repo: 'ledger' }],
    ['Run', { run: 'branch' }]
  ] as const)('a %s filter that leaves no row reads `No sessions match`, not the board\'s empty title, while another row is live', async (_filter, set) => {
    links = [
      link({ key: 'PAY-131', id: 'live1', state: 'working', startedAt: hoursAgo(2), repo: '/home/ada/pay' }),
      link({ key: 'PAY-120', id: 'old1', state: 'ended', how: 'branch', startedAt: daysAgo(11), endedAt: daysAgo(10), repo: '/home/ada/ledger' })
    ];
    await renderList();
    await waitFor(() => expect(rowTags()).toEqual(['PAY-131:working']));
    act(() => setJiraListFilters(set));
    expect(rowTags()).toEqual([]);
    expect(screen.getByText('No sessions match')).toBeInTheDocument();
    expect(screen.queryByText(/^No sessions on /)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Go to the board' })).toBeNull();

    // The same page with the filter off: the live row is back, so the filter alone emptied it.
    act(() => setJiraListFilters({ repo: null, run: null }));
    expect(rowTags()).toEqual(['PAY-131:working']);
  });

  /* #1025: the server answers 503 here on purpose, because "no sessions" would send a person to start a second Run beside a live one. */
  describe('sessions nobody has read yet', () => {
    async function renderUnread(error: string | null): Promise<void> {
      setJiraPage('sessions');
      render(
        <SettingsProvider>
          <JiraProvider>
            <JiraSessionsContext.Provider value={{ data: null, error, reload: () => Promise.resolve() }}>
              <JiraView onOpenJiraPage={jest.fn()} />
            </JiraSessionsContext.Provider>
          </JiraProvider>
        </SettingsProvider>,
        { wrapper: NoGitlab }
      );
      await screen.findByRole('region', { name: 'Sessions' });
      await settle();
    }
    const claimsNothing = (): void => {
      const page = screen.getByRole('region', { name: 'Sessions' });
      for (const claim of ['No sessions', 'No linked sessions', '0 sessions']) expect(page).not.toHaveTextContent(claim);
      expect(screen.queryByRole('button', { name: 'Go to the board' })).toBeNull();
    };

    it('reads loading… before the first answer, a search or a chip included', async () => {
      await renderUnread(null);
      expect(within(screen.getByRole('region', { name: 'Sessions' })).getByText('loading…')).toBeInTheDocument();
      claimsNothing();
      act(() => setJiraListFilters({ chip: 'working' }));
      expect(screen.queryByText('No sessions match')).toBeNull();
      act(() => setJiraListFilters({ chip: 'all', allTickets: true }));
      claimsNothing();
    });

    it('says why once a read has failed', async () => {
      await renderUnread('the link store is not loaded');
      // The page says `loading…` until the board read lands, which can be after the region the helper waits for.
      expect(await screen.findByText('Jira sessions cannot be read — the link store is not loaded')).toBeInTheDocument();
      claimsNothing();
    });

    it('still draws a Starting row, which the status knows', async () => {
      statusAnswer = status({ live: { 'PAY-131': { name: 'jira run', sessionId: null, startedAt: hoursAgo(0), repo: '/home/ada/pay', starting: true } } });
      await renderUnread('the link store is not loaded');
      // The row comes from the status read, which on a loaded machine can land after the region the helper waits for.
      await waitFor(() => expect(rowTags()).toEqual(['PAY-131:starting']));
      expect(screen.getByText('Jira sessions cannot be read — the link store is not loaded')).toBeInTheDocument();
      claimsNothing();
    });
  });

  it('keys no two rows alike: no React key warning across the whole fixture', async () => {
    const warn = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    standardLinks();
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    const keyWarnings = warn.mock.calls.filter((c) => String(c[0]).includes('same key') || String(c[0]).includes('unique "key"'));
    warn.mockRestore();
    expect(keyWarnings).toEqual([]);
  });

  /* The link store's save failing was a log line only, so the stack ran it memory-only for its whole life and every restart dropped every link (2026-11-04).
     The List says so while it lasts, and says nothing once a save lands. */
  it('warns above the rows while the link store cannot save, naming the error', async () => {
    standardLinks();
    saveError = { message: 'EROFS: read-only file system, open \'/x/.atomic-write.tmp\'', at: hoursAgo(0) };
    await renderList();
    const note = await screen.findByRole('status', { name: 'Link store' });
    expect(note.textContent).toBe("Jira links are not being saved — a server restart will drop them. EROFS: read-only file system, open '/x/.atomic-write.tmp'");
  });

  it('draws no warning when the answer has no saveError', async () => {
    standardLinks();
    await renderList();
    await waitFor(() => expect(rowTags().length).toBeGreaterThan(0));
    expect(screen.queryByRole('status', { name: 'Link store' })).toBeNull();
  });

  // Mock SessionsB.dc.html: the page's own band, not the Board page's.
  it('draws its own band: title Sessions, the board picker, Search sessions, and no Board | List switch and no Filters button', async () => {
    await renderList();
    expect(screen.getByRole('heading', { name: 'Sessions' })).toBeInTheDocument();
    expect(screen.getByText('Alpha board ·', { selector: '.jira-band-sub' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Pick a Jira board/ })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search sessions' })).toHaveAttribute('placeholder', 'search key, summary, repo, branch');
    expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
    // The filters live in the list's own bar, not the band.
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
  });

  /*
    The band's `M parents` is `bandSub`'s, one function for both pages (parent-lanes spec §1.5, §6.1): PAY-140 sits under on-board PAY-120 and PAY-131
    under off-board PAY-99 — two lanes with a parent behind them — and PAY-141 under PAY-140 makes PAY-140 a nested header, a third. Detail opened from a
    row gets the lanes' `childrenOf`, so its Children tree hangs PAY-141 under the PAY-140 the fresh read returned.
  */
  const withParents = (): JiraIssue[] => [
    ISSUES['PAY-120'],
    { ...ISSUES['PAY-140'], parent: { key: 'PAY-120', summary: 'Refund flows', type: null, status: null } },
    { ...issue('PAY-141', 'Receipt font fallback'), parent: { key: 'PAY-140', summary: 'Currency symbol missing on receipts', type: null, status: null } },
    { ...ISSUES['PAY-131'], parent: { key: 'PAY-99', summary: 'Payments platform', type: null, status: null } },
    ISSUES['PAY-151']
  ];

  it('the band reads `M parents` over the loaded list, as the Board page does', async () => {
    lists[ALPHA.id] = withParents();
    await renderList();
    await waitFor(() => expect(document.querySelectorAll('.jira-band-sub')[1]?.getAttribute('title')).toMatch(/^acme\.atlassian\.net · 5 issues from 1 query · 3 parents · polled /));
  });

  it('a row’s Detail still gets the lanes’ children: a grandchild on the board hangs under the child the read returned', async () => {
    lists[ALPHA.id] = withParents();
    links = [link({ key: 'PAY-120', id: 'w1', state: 'working', startedAt: hoursAgo(1) })];
    const base = global.fetch as jest.Mock;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/jira/issue/PAY-120'
        ? ok({ ...ISSUES['PAY-120'], description: '', children: [withParents()[1]], transitions: [], boards: [], session: null })
        : base(input, init)
    ) as unknown as typeof fetch;
    await renderList();
    await waitFor(() => expect(rowTags()).toEqual(['PAY-120:working']));
    await userEvent.click(within(screen.getByRole('row', { name: 'Session on PAY-120' })).getByRole('button', { name: 'Refund flows' }));
    const dialog = await screen.findByRole('dialog', { name: 'Refund flows' });
    // The Children rows are the Children & comments tab's since Jira detail tabs; the tree draws once the detail read has landed.
    await userEvent.click(within(dialog).getByRole('tab', { name: /^Children/ }));
    await waitFor(() => expect(dialog.querySelectorAll('.jira-tree > li').length).toBeGreaterThan(0));
    const tree = Array.from(dialog.querySelectorAll<HTMLElement>('.jira-tree > li')).map((li) => `${li.querySelector('.jira-tree-key')?.textContent}/${li.dataset.depth}`);
    expect(tree).toEqual(['PAY-140/0', 'PAY-141/1']);
  });

  it('with All tickets off and no boards, draws the bar and `No boards yet` with an Open Setup chip — and All tickets on draws the off-board rows', async () => {
    statusAnswer = status({ boards: [] });
    links = [link({ key: 'OFFBOARD-9', id: 'o1', state: 'working', startedAt: hoursAgo(1), summary: 'Off board thing' })];
    await renderList();
    expect(screen.getByRole('group', { name: 'Show' })).toBeInTheDocument();
    expect(within(await filters()).getByRole('button', { name: 'All tickets' })).toBeInTheDocument();
    expect(screen.getByText(/No boards yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Setup' })).toBeInTheDocument();
    await userEvent.click(within(await filters()).getByRole('button', { name: 'All tickets' }));
    expect(await screen.findByRole('row', { name: 'Session on OFFBOARD-9' })).toBeInTheDocument();
  });

  it('with All tickets on, the table draws while the board list fails', async () => {
    links = [
      link({ key: 'PAY-131', id: 'on1', state: 'working', startedAt: hoursAgo(2) }),
      link({ key: 'ZZ-9', id: 'off1', state: 'working', startedAt: hoursAgo(1) })
    ];
    const base = global.fetch as jest.Mock;
    global.fetch = jest.fn((input: RequestInfo | URL) =>
      /^\/api\/jira\/boards\/[^/]+\/issues$/.test(String(input)) ? Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}), text: () => Promise.resolve('') } as Response) : base(input)
    ) as unknown as typeof fetch;
    setJiraListFilters({ allTickets: true });
    await renderList();
    await waitFor(() => expect(rowTags()).toEqual(['ZZ-9:working', 'PAY-131:working']));
    expect(screen.queryByText('board unavailable', { selector: '.board-empty' })).toBeNull();
    // The band is the one place left that says the board is down.
    const down = await screen.findByText(/board unavailable/);
    expect(down).toHaveClass('failing');
    expect(down.closest('.ui-band-sub')).not.toBeNull();
  });

  it("the band shows the board's sweep failure in red", async () => {
    statusAnswer = status({ boards: [{ ...ALPHA, failures: [{ kind: 'query', id: 'q_00000001', message: "Field 'foo' does not exist" }] }, BETA] });
    await renderList();
    const sub = await screen.findByText(/Field 'foo' does not exist/);
    expect(sub.closest('.ui-pill')).toHaveClass('ui-pill-bad');
    expect(document.querySelector('.jira-band-row .ui-poll-dot')).toHaveAttribute('data-tone', 'red');
  });

  it('with All tickets off and the board list failing, the body reads `board unavailable` under the bar', async () => {
    const base = global.fetch as jest.Mock;
    global.fetch = jest.fn((input: RequestInfo | URL) =>
      /^\/api\/jira\/boards\/[^/]+\/issues$/.test(String(input)) ? Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}), text: () => Promise.resolve('') } as Response) : base(input)
    ) as unknown as typeof fetch;
    await renderList();
    expect(await screen.findByText('board unavailable')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Show' })).toBeInTheDocument();
    expect(document.querySelector('table')).toBeNull();
  });

  it("picking a board on the Sessions page is the Board page's pick", async () => {
    await renderList();
    await userEvent.click(screen.getByRole('button', { name: /^Pick a Jira board/ }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Boards' })).getByRole('button', { name: 'Beta board' }));
    expect(JSON.parse(localStorage.getItem('backlog-manager.jira-board') ?? 'null')).toBe(BETA.id);
    act(() => setJiraPage('board'));
    expect(await screen.findByRole('heading', { name: 'Beta board' })).toBeInTheDocument();
  });

  it('a row click opens Detail on the Sessions page, and a landed write re-reads the board list', async () => {
    links = [link({ key: 'PAY-131', id: 'w1', state: 'working', startedAt: hoursAgo(1) })];
    const base = global.fetch as jest.Mock;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/jira/issue/assign' ? ok({ ok: true }) : base(input, init)
    ) as unknown as typeof fetch;
    const reads = (): number => (global.fetch as jest.Mock).mock.calls.filter((c) => String(c[0]) === `/api/jira/boards/${ALPHA.id}/issues`).length;
    await renderList();
    await waitFor(() => expect(rowTags().length).toBe(1));
    await userEvent.click(within(screen.getByRole('row', { name: 'Session on PAY-131' })).getByRole('button', { name: 'Refund partial captures' }));
    const dialog = await screen.findByRole('dialog', { name: 'Refund partial captures' });
    const before = reads();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Assign to me' }));
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it("search is per page: text typed on Sessions is not in the Board page's search after a switch", async () => {
    await renderList();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search sessions' }), 'refund');
    act(() => setJiraPage('board'));
    expect(await screen.findByRole('searchbox', { name: 'Search issues' })).toHaveValue('');
  });

  it("a Sessions row's `Run ▾` › a pick opens the launch sheet", async () => {
    links = [link({ key: 'PAY-131', id: 'e1', state: 'ended', startedAt: daysAgo(2), endedAt: daysAgo(1) })];
    await renderList();
    await waitFor(() => expect(rowTags().length).toBe(1));
    await userEvent.click(screen.getByRole('button', { name: 'Run PAY-131' }));
    await userEvent.click(await within(await screen.findByRole('dialog', { name: 'Run menu' })).findByRole('button', { name: /Work it end to end/ }));
    expect(await screen.findByRole('dialog', { name: 'run PAY-131' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Refund partial captures' })).toBeNull();
  });

  it("a Sessions row's `Run` opens the menu, and a row in it opens the launch sheet", async () => {
    links = [link({ key: 'PAY-131', id: 'e1', state: 'ended', startedAt: daysAgo(2), endedAt: daysAgo(1) })];
    await renderList();
    await waitFor(() => expect(rowTags().length).toBe(1));
    await userEvent.click(screen.getByRole('button', { name: 'Run PAY-131' }));
    expect(screen.queryByRole('dialog', { name: 'run PAY-131' })).toBeNull();
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Run menu' })).getByRole('button', { name: /Work it end to end/ }));
    expect(await screen.findByRole('dialog', { name: 'run PAY-131' })).toBeInTheDocument();
  });
});

describe('stubIssue', () => {
  it("draws a parent with no summary, type or status — the snapshot knows only the parent's key", () => {
    expect(stubIssue('PAY-9', { summary: 's', type: 'Sub-task', parentKey: 'PAY-1' }, 'acme.atlassian.net').parent).toEqual({
      key: 'PAY-1',
      summary: '',
      type: null,
      status: null
    });
  });
});

describe('sessionsEmptyTitle', () => {
  it('names the board and the window, and drops the board when All tickets is on', () => {
    expect(sessionsEmptyTitle('Alpha', '24h', false)).toBe('No sessions on Alpha in the last 24 hours');
    expect(sessionsEmptyTitle('Alpha', '7d', false)).toBe('No sessions on Alpha in the last 7 days');
    expect(sessionsEmptyTitle('Alpha', '30d', false)).toBe('No sessions on Alpha in the last 30 days');
    expect(sessionsEmptyTitle('Alpha', 'all', false)).toBe('No sessions on Alpha');
    expect(sessionsEmptyTitle('Alpha', '24h', true)).toBe('No linked sessions in the last 24 hours');
    expect(sessionsEmptyTitle('Alpha', '7d', true)).toBe('No linked sessions in the last 7 days');
    expect(sessionsEmptyTitle('Alpha', '30d', true)).toBe('No linked sessions in the last 30 days');
    expect(sessionsEmptyTitle('Alpha', 'all', true)).toBe('No linked sessions');
  });
});

/*
  `Run on` on a Sessions row (spec `2026-11-11-jira-run-on-parent-design.md` §4.2, §6 case 13): an off-board sub-task's row holds a `stubIssue` built from the
  link's snapshot, whose parent summary is `''`. The toggle needs only the key; the parent read supplies the rest, and the row's closure must hand the menu's
  issue (the read parent) to the sheet, not the stub it closed over.
*/
describe('Run on: a Sessions row runs its sub-task\'s parent', () => {
  it("an off-board sub-task row, All tickets on: parent segment, read lands, Work it end to end → the sheet opens as the parent's", async () => {
    links = [{ ...link({ key: 'ZZ-9', id: 'e9', state: 'ended', startedAt: daysAgo(2), endedAt: daysAgo(1), summary: 'Off board sub-task' }), snapshot: { summary: 'Off board sub-task', type: 'Sub-task', parentKey: 'ZZ-1' } }];
    statusAnswer = status({ repos: { PAY: ['/home/ada/pay'], ZZ: ['/home/ada/zz'] } });
    const base = global.fetch as jest.Mock;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/jira/issue/ZZ-1') return ok({ ...issue('ZZ-1', 'Parent story'), description: '', children: [], transitions: [], boards: [], session: null });
      return base(input, init);
    }) as unknown as typeof fetch;
    await renderList();
    await userEvent.click(within(await filters()).getByRole('button', { name: 'All tickets' }));
    await screen.findByText('Off board sub-task');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Run ZZ-9' }));
    const menu = await screen.findByRole('dialog', { name: 'Run menu' });
    await userEvent.click(within(within(menu).getByRole('group', { name: 'Run on' })).getByRole('button', { name: /^ZZ-1\b/ }));
    const work = within(menu).getByRole('button', { name: /Work it end to end/ });
    await waitFor(() => expect(work).toBeEnabled());
    await userEvent.click(work);
    expect(await screen.findByRole('dialog', { name: 'run ZZ-1' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'run ZZ-9' })).toBeNull();
  });
});

describe('applyListFilters run options name a review skill', () => {
  it('labels a link on a review skill `Review the MR · <name>` and a run skill bare', () => {
    const skills = [
      { id: 's_rev', name: 'Check MR', group: 'review' as const },
      { id: 's_run', name: 'Groom ticket', group: 'run' as const }
    ];
    const row = (id: string, skill: string) =>
      ({ id, key: 'PAY-1', state: 'working', ended: false, issue: { summary: '' }, link: { action: { skill }, how: 'run' }, repo: '/r', branch: null }) as never;
    const view = applyListFilters([row('a', 's_rev'), row('b', 's_run')], DEFAULT_LIST_FILTERS, '', skills, Date.now());
    expect(view.runs.map((r) => r.label).sort()).toEqual(['Groom ticket', 'Review the MR · Check MR']);
  });
});

// #739: a `skill:` option is named by `runLabel` on the newest row of its key, so the filter and the rows it filters say one name. Before, the option
// looked the skill up in today's Settings and fell back to the bare `s_…` id, while the row preferred its spawn-time name and fell back to `deleted skill`.
describe('applyListFilters run options name a session the way its rows do (#739)', () => {
  type Link = { action: unknown; how: string; name?: string; skillAtSpawn?: { name: string; group: 'run' | 'review' } | null; triggerOnly?: boolean };
  const row = (id: string, link: Link, startedAt: string = hoursAgo(1)) =>
    ({
      id,
      key: 'PAY-1',
      state: 'working',
      ended: false,
      issue: { summary: '' },
      link: { name: `session ${id}`, skillAtSpawn: null, ...link },
      repo: '/r',
      branch: null,
      startedAt
    }) as never;
  const labels = (rows: never[], skills: { id: string; name: string; group: 'run' | 'review' }[] = []) =>
    applyListFilters(rows, DEFAULT_LIST_FILTERS, '', skills, Date.now()).runs;

  it('names a deleted skill `deleted skill`, not its bare id', () => {
    expect(labels([row('a', { action: { skill: 's_0123abcd' }, how: 'run' })])).toEqual([{ value: 'skill:s_0123abcd', label: 'deleted skill' }]);
  });

  it('names a renamed skill by its spawn-time name, as its row does', () => {
    const skills = [{ id: 's_old', name: 'New', group: 'run' as const }];
    expect(labels([row('a', { action: { skill: 's_old' }, how: 'run', skillAtSpawn: { name: 'Old', group: 'run' } })], skills)).toEqual([
      { value: 'skill:s_old', label: 'Old' }
    ]);
  });

  it('takes the newest row of a key when its spawn names differ', () => {
    const rows = [
      row('a', { action: { skill: 's_x' }, how: 'run', skillAtSpawn: { name: 'Old', group: 'run' } }, hoursAgo(5)),
      row('b', { action: { skill: 's_x' }, how: 'run', skillAtSpawn: { name: 'New', group: 'run' } }, hoursAgo(1)),
      row('c', { action: { skill: 's_x' }, how: 'run', skillAtSpawn: { name: 'Oldest', group: 'run' } }, hoursAgo(9))
    ];
    expect(labels(rows)).toEqual([{ value: 'skill:s_x', label: 'New' }]);
  });

  it('names a review-group skill `Review the MR · <name>`', () => {
    expect(labels([row('a', { action: { skill: 's_r' }, how: 'run', skillAtSpawn: { name: 'Check MR', group: 'review' } })])).toEqual([
      { value: 'skill:s_r', label: 'Review the MR · Check MR' }
    ]);
  });

  it('keeps the built-in label for review even when every row under it is trigger-only, and its own words for branch and manual', () => {
    const rows = [
      row('a', { action: 'review', how: 'run', triggerOnly: true }),
      row('b', { action: null, how: 'branch' }),
      row('c', { action: null, how: 'manual' })
    ];
    expect(labels(rows).map((r) => [r.value, r.label])).toEqual([
      ['branch', 'Found by branch'],
      ['manual', 'Linked by hand'],
      ['review', JIRA_BUILTIN_LABELS.review]
    ]);
  });

  it('labels every skill key the way runLabel reads its newest row', () => {
    const skills = [
      { id: 's_a', name: 'Alpha today', group: 'run' as const },
      { id: 's_b', name: 'Bravo', group: 'review' as const }
    ];
    const rows = [
      row('1', { action: { skill: 's_a' }, how: 'run', skillAtSpawn: { name: 'Alpha then', group: 'run' } }, hoursAgo(3)),
      row('2', { action: { skill: 's_a' }, how: 'run' }, hoursAgo(1)),
      row('3', { action: { skill: 's_b' }, how: 'run' }, hoursAgo(2)),
      row('4', { action: { skill: 's_gone' }, how: 'run' }, hoursAgo(4)),
      row('5', { action: 'execute', how: 'run' }, hoursAgo(1))
    ] as unknown as ListRow[];
    const options = new Map(applyListFilters(rows, DEFAULT_LIST_FILTERS, '', skills, Date.now()).runs.map((o) => [o.value, o.label]));
    const newest = new Map<string, ListRow>();
    for (const r of rows) {
      const k = runKey(r);
      if (k === null || !k.startsWith('skill:')) continue;
      const held = newest.get(k);
      if (held === undefined || Date.parse(r.startedAt) > Date.parse(held.startedAt)) newest.set(k, r);
    }
    expect(newest.size).toBe(3);
    for (const [k, r] of newest) expect(options.get(k)).toBe(runLabel(r.link!, skills));
  });
});

describe('applyListFilters: an ended row whose stamps do not parse (#587)', () => {
  // An unparseable `endedAt` used to read as epoch 0, so `now - 0` exceeded every bounded span and the row showed only under `All`. It must stay in every
  // window and sort after the dated rows; a garbage `endedAt` beside a good `since` falls back to `since` and is windowed on it.
  const ended = (id: string, endedAt: string | null, since: string) =>
    ({ id, key: id, state: 'ended', ended: true, issue: { summary: '' }, link: null, repo: '/r', branch: null, endedAt, since }) as never;
  const at = (window: '24h' | '7d' | '30d' | 'all', rows: never[]) =>
    applyListFilters(rows, { ...DEFAULT_LIST_FILTERS, window }, '', [], Date.now());

  it('keeps an undated ended row under every window, counts it, and sorts it after a dated one', () => {
    const rows = [ended('PAY-2', 'garbage', 'also garbage'), ended('PAY-1', daysAgoStamp(0), daysAgoStamp(0))];
    for (const window of ['24h', '7d', '30d', 'all'] as const) {
      const view = at(window, rows);
      expect(view.ended.map((r) => r.id)).toEqual(['PAY-1', 'PAY-2']);
      expect(view.counts.ended).toBe(2);
    }
  });

  it('falls back to `since` when `endedAt` does not parse', () => {
    const rows = [ended('PAY-3', 'garbage', daysAgoStamp(10))];
    expect(at('7d', rows).ended).toEqual([]);
    expect(at('30d', rows).ended.map((r) => r.id)).toEqual(['PAY-3']);
  });
});
