/**
 * @jest-environment jsdom
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import BoardView from '../../client/src/components/board/BoardView';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';
import { GROOM_WARNING } from '../../client/src/lib/groom-draft';
import { groupLine } from '../../client/src/lib/groom-groups';
import type { SourceSection } from '../../client/src/lib/sources';
import type { AgentsStatus, BacklogItem, DashboardsView, GroomGroup, GroomItemState, OrchestratorRunsPayload, ProjectSummary } from '../../shared/types';
import { daysAgoDate, daysAgoStamp } from '../helpers/dates';
import { pickProject } from '../helpers/filter-bar';
import { homeOffer } from '../helpers/offers';

/**
 * groom-group-lines.test.tsx — what the board shows of a groom group while it runs and after it ended (.claude/DESIGN.md §8.3): the line and its buttons, the
 * mark on a queued item's card and modal, and when the board asks again.
 *
 * Every case but the wording table goes through `BoardView` with only `fetch` replaced, because what can break here is the wiring: which groups reach which
 * card, and whether a press is followed by a read.
 */

const ALPHA = '/abs/alpha';
const BETA = '/abs/beta';
const FILES = '/abs/files';
const SESSION = 'aaaaaaaa-1111-4222-8333-444444444444';

type Items = GroomGroup['items'];

/** `n` items in one state, numbered on from `from`. */
function some(n: number, state: GroomItemState, from = 1, prefix = '#'): Items {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}${from + i}`, title: `issue ${from + i}`, state }));
}

function group(over: Partial<GroomGroup> = {}): GroomGroup {
  return {
    id: 'g1',
    project: ALPHA,
    kind: 'group',
    phase: 'running',
    note: null,
    sessionId: SESSION,
    machine: 'home',
    startedAt: 1,
    items: [...some(4, 'done'), ...some(1, 'in-progress', 5), ...some(6, 'queued', 6)],
    stamped: [],
    ...over
  };
}

const ended = (done: number, left: number, over: Partial<GroomGroup> = {}): GroomGroup =>
  group({ phase: 'ended', items: [...some(done, 'done'), ...some(left, 'left', done + 1)], ...over });

describe('groupLine', () => {
  it.each<[string, GroomGroup, string]>([
    ['running', group(), 'Grooming 11 · 4 done · 1 in progress · 6 queued'],
    ['running, nothing done yet', group({ items: [...some(1, 'in-progress'), ...some(2, 'queued', 2)] }), 'Grooming 3 · 1 in progress · 2 queued'],
    ['running, between two items', group({ items: [...some(1, 'done'), ...some(1, 'queued', 2)] }), 'Grooming 2 · 1 done · 1 queued'],
    ['ended with items left', ended(9, 2), 'Groomed 11 · 9 done · 2 left, they need your answer'],
    ['ended with one left', ended(9, 1), 'Groomed 10 · 9 done · 1 left, it needs your answer'],
    ['ended with nothing left', ended(3, 0), 'Groomed 3 · 3 done'],
    ['ended with nothing done', ended(0, 2), 'Groomed 2 · 2 left, they need your answer'],
    [
      'not vouched for',
      group({ phase: 'unsure', note: 'may-have-started', sessionId: null, items: [...some(1, 'done'), ...some(2, 'queued', 2)] }),
      'Grooming 3 · 1 done · 2 queued · may have started'
    ],
    [
      'on a machine that is not configured any more',
      group({ phase: 'unsure', note: 'machine-gone', machine: 'Pro', items: [...some(1, 'done'), ...some(2, 'queued', 2)] }),
      'Grooming 3 · 1 done · 2 queued · Pro is no longer configured'
    ],
    ['ended with no sign of a session', ended(0, 11, { note: 'no-sign', sessionId: null }), 'Groom of 11 · no sign of a session']
  ])('%s', (_name, given, expected) => {
    expect(groupLine(given)).toBe(expected);
  });
});

function issue(n: number, over: Partial<BacklogItem> = {}): BacklogItem {
  return {
    id: `#${n}`,
    title: `issue ${n}`,
    created: daysAgoDate(2),
    started: '',
    updated: daysAgoStamp(0),
    lastCommit: '',
    phase: '',
    groomElapsed: 0,
    executeElapsed: 0,
    groomTokens: 0,
    executeTokens: 0,
    kind: '',
    tags: [],
    section: 'bugs',
    status: 'open',
    project: 'alpha',
    projectPath: ALPHA,
    groomed: false,
    path: `gh:o/alpha#${n}`,
    source: 'github',
    url: `https://github.com/o/alpha/issues/${n}`,
    assignee: null,
    untyped: false,
    ...over
  };
}

const filesBug = (): BacklogItem =>
  issue(1, { id: 'bug-1', project: 'files', projectPath: FILES, path: `${FILES}/backlog/bugs/open/bug-1.md`, source: 'files', url: null });

/** The item the group's session is on: claimed by it, from this machine's board. */
const claimed = (n: number): BacklogItem =>
  issue(n, { started: daysAgoStamp(0), phase: 'groom', holder: { session: SESSION, host: 'home-host', heartbeat: new Date().toISOString(), dispatched: true } });

function project(name: string, path: string, source: 'github' | 'files'): ProjectSummary {
  return {
    name,
    path,
    createdAt: daysAgoStamp(10),
    missing: false,
    counts: { bugs: 1, ideas: 0, tasks: 0, refactors: 0, 'out-of-scope': 0 },
    source,
    repo: source === 'github' ? `o/${name}` : null,
    polledAt: source === 'github' ? new Date().toISOString() : null,
    access: source === 'github' ? 'ok' : null,
    detail: null,
    interval: null
  };
}

const PROJECTS = [project('alpha', ALPHA, 'github'), project('beta', BETA, 'github'), project('files', FILES, 'files')];

const AGENTS: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: [ALPHA, BETA, FILES]
};

const DASHBOARDS: DashboardsView = {
  source: 'file',
  file: '/home/me/.backlog-manager/settings/dashboards.json',
  home: { label: 'Home', machine: null, url: 'http://127.0.0.1:4310', account: null, accountId: null, models: [], efforts: [], tokenVar: 'BM_AGENTS_TOKEN', tokenSet: false },
  dashboards: [
    { name: 'Pro', url: 'http://pro.local:4310', bmUrl: 'http://pro.local:4322', host: 'pro-mac', tokenVar: 'T', tokenSet: true, enabled: true, local: false, accountId: null, models: [], efforts: [] },
    { name: 'Second', url: 'http://127.0.0.1:4310', bmUrl: '', host: '', tokenVar: 'T', tokenSet: true, enabled: true, local: true, accountId: null, models: [], efforts: [] }
  ],
  order: ['home', 'Pro', 'Second'],
  strategy: 'prefer',
  threshold: 80
};

const NO_RUNS: OrchestratorRunsPayload = { runs: [], starting: [], remote: [], remoteStarting: [], usageHold: null };

interface World {
  groups: GroomGroup[] | 'down';
  items: BacklogItem[];
  runs: OrchestratorRunsPayload;
  /** What a POST answers, by the last part of its path; it may change the world first, as the server would. */
  posts: Record<string, () => { status: number; body: unknown }>;
}

let world: World;
let calls: { method: string; path: string; body: unknown }[];
const realFetch = global.fetch;

const reads = (path: string): number => calls.filter((c) => c.method === 'GET' && c.path === path).length;
const sent = (path: string): unknown[] => calls.filter((c) => c.method === 'POST' && c.path === path).map((c) => c.body);

function answer(path: string): unknown {
  switch (path) {
    case '/api/agents/status':
      return AGENTS;
    case '/api/orchestrator/runs':
      return world.runs;
    case '/api/projects':
      return PROJECTS;
    case '/api/dashboards':
      return DASHBOARDS;
    case '/api/dashboards/offers':
      return { project: ALPHA, source: 'default', suggested: 'home', strategy: 'prefer', threshold: 80, machines: [homeOffer()] };
    default:
      return { items: world.items, errors: [] };
  }
}

beforeEach(() => {
  world = { groups: [], items: [issue(1)], runs: NO_RUNS, posts: {} };
  calls = [];
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split('?')[0];
    const method = init?.method ?? 'GET';
    calls.push({ method, path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    const reply = (status: number, body: unknown): Promise<Response> =>
      Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve('') } as Response);
    if (method === 'POST') {
      const handler = world.posts[path.split('/').pop() as string];
      if (handler === undefined) return reply(500, { error: `no answer for ${path}` });
      const { status, body } = handler();
      return reply(status, body);
    }
    if (path === '/api/agents/groom-groups') return world.groups === 'down' ? reply(500, { error: 'down' }) : reply(200, { groups: world.groups });
    return reply(200, answer(path));
  }) as jest.Mock;
});

afterEach(() => {
  global.fetch = realFetch;
  localStorage.clear();
});

async function board(source: SourceSection = 'github'): Promise<void> {
  render(
    <OrchestratorRunsProvider>
      <BoardView source={source} />
    </OrchestratorRunsProvider>
  );
  await waitFor(() => expect(screen.getByText('Bugs')).toBeInTheDocument());
  await act(async () => {});
}

const lines = (): HTMLElement[] => screen.queryAllByTestId('groom-line');
const line = (): HTMLElement => {
  expect(lines()).toHaveLength(1);
  return lines()[0];
};
const text = (el: HTMLElement): string | null => within(el).getByTestId('groom-line-text').textContent;
const button = (name: string): HTMLElement | null => within(line()).queryByRole('button', { name });
const link = (): HTMLElement | null => within(line()).queryByRole('link', { name: 'open session' });
const card = (title: string): HTMLElement => screen.getByText(title).closest('.board-card') as HTMLElement;
const band = (title: string): HTMLElement | null => card(title).querySelector('.board-card-queued');

async function press(name: string): Promise<void> {
  const el = button(name);
  if (el === null) throw new Error(`no ${name} on the line`);
  await userEvent.click(el);
  await act(async () => {});
}

describe('the line’s buttons', () => {
  it('a running group: open session and stop', async () => {
    world.groups = [group()];
    await board();

    expect(text(line())).toBe('Grooming 11 · 4 done · 1 in progress · 6 queued');
    expect(link()).toHaveAttribute('href', expect.stringContaining(`/?session=${SESSION}`));
    expect(within(line()).getAllByRole('button').map((b) => b.textContent)).toEqual(['stop']);
  });

  it('an ended one with items left: open session, dismiss, Answer and finish', async () => {
    world.groups = [ended(9, 2)];
    await board();

    expect(link()).not.toBeNull();
    expect(within(line()).getAllByRole('button').map((b) => b.textContent)).toEqual(['dismiss', 'Answer and finish']);
  });

  it('an ended one with nothing left has nothing to finish', async () => {
    world.groups = [ended(3, 0)];
    await board();

    expect(within(line()).getAllByRole('button').map((b) => b.textContent)).toEqual(['dismiss']);
  });

  it('one nobody can vouch for: dismiss alone, no link', async () => {
    world.groups = [group({ phase: 'unsure', note: 'may-have-started', sessionId: null })];
    await board();

    expect(link()).toBeNull();
    expect(within(line()).getAllByRole('button').map((b) => b.textContent)).toEqual(['dismiss']);
  });

  it('one on a machine that is not configured any more: dismiss alone, no link', async () => {
    world.groups = [group({ phase: 'unsure', note: 'machine-gone', machine: 'Gone' })];
    await board();

    expect(link()).toBeNull();
    expect(within(line()).getAllByRole('button').map((b) => b.textContent)).toEqual(['dismiss']);
  });

  it('draws no line, and no empty row, with no group', async () => {
    await board();
    expect(lines()).toEqual([]);
    expect(screen.queryByTestId('groom-lines')).toBeNull();
  });
});

describe('the session link', () => {
  const href = (): string | null | undefined => link()?.getAttribute('href');

  it('opens a remote’s session on that remote’s dashboard', async () => {
    world.groups = [group({ machine: 'Pro' })];
    await board();
    expect(href()).toBe(`http://pro.local:4310/?session=${SESSION}`);
  });

  it('opens a second account of this machine where Home’s sessions open', async () => {
    world.groups = [group({ id: 'a', machine: 'Second' }), group({ id: 'b', machine: 'home' })];
    await board();
    const hrefs = lines().map((l) => within(l).getByRole('link', { name: 'open session' }).getAttribute('href'));
    expect(hrefs[0]).toBe(hrefs[1]);
  });

  it('draws no link for a machine that is no longer configured, rather than a guessed one', async () => {
    world.groups = [group({ machine: 'Gone' })];
    await board();
    expect(link()).toBeNull();
    expect(button('stop')).not.toBeNull();
  });
});

describe('the over-8 note', () => {
  it('stands beside Answer and finish with 9 left', async () => {
    world.groups = [ended(1, 9)];
    await board();
    expect(line()).toHaveTextContent(GROOM_WARNING);
  });

  it('is not there with 8 left', async () => {
    world.groups = [ended(1, 8)];
    await board();
    expect(line()).not.toHaveTextContent(GROOM_WARNING);
  });

  it('is not there on a running group, however long its queue: there is no button to weigh', async () => {
    world.groups = [group({ items: some(12, 'queued') })];
    await board();
    expect(line()).not.toHaveTextContent(GROOM_WARNING);
  });
});

describe('stop', () => {
  const stopped = (): void => {
    world.posts['groom-stop'] = () => {
      world.groups = [ended(4, 7)];
      return { status: 200, body: { stopped: true, released: '#5' } };
    };
  };

  it('asks first, and keeping it sends nothing', async () => {
    world.groups = [group()];
    stopped();
    await board();

    await press('stop');
    expect(sent('/api/agents/groom-stop')).toEqual([]);
    const question = within(line()).getByTestId('groom-stop-confirm');
    expect(question).toHaveTextContent('6 items it has not reached');
    expect(question).not.toHaveTextContent('--abandon');

    await userEvent.click(within(question).getByRole('button', { name: 'Keep grooming' }));
    expect(sent('/api/agents/groom-stop')).toEqual([]);
    expect(button('stop')).not.toBeNull();
  });

  it('sends the group’s id once agreed, and reads the groups and the items again at once', async () => {
    world.groups = [group()];
    stopped();
    await board();
    const before = { groups: reads('/api/agents/groom-groups'), items: reads('/api/items') };

    await press('stop');
    await press('Stop');

    expect(sent('/api/agents/groom-stop')).toEqual([{ groupId: 'g1' }]);
    expect(reads('/api/agents/groom-groups')).toBe(before.groups + 1);
    expect(reads('/api/items')).toBe(before.items + 1);
    expect(text(line())).toBe('Groomed 11 · 4 done · 7 left, they need your answer');
  });

  it('prints the server’s refusal on the line and still reads again', async () => {
    world.groups = [group()];
    world.posts['groom-stop'] = () => ({ status: 502, body: { error: 'dashboard unreachable' } });
    await board();
    const before = reads('/api/agents/groom-groups');

    await press('stop');
    await press('Stop');

    expect(line()).toHaveTextContent('dashboard unreachable');
    expect(reads('/api/agents/groom-groups')).toBe(before + 1);
  });

  it('on a files project says a started item keeps its stamp, before the press', async () => {
    world.groups = [group({ project: FILES, items: some(3, 'queued', 1, 'bug-') })];
    world.items = [filesBug()];
    await board('files');

    await press('stop');
    const question = within(line()).getByTestId('groom-stop-confirm');
    expect(question).toHaveTextContent('keeps its started: stamp');
    expect(question).toHaveTextContent('backlog.mjs stop <id> --abandon');
  });

  it('names the command for each item an ended files session left stamped', async () => {
    world.groups = [ended(0, 2, { project: FILES, items: some(2, 'left', 4, 'bug-'), stamped: ['bug-4'] })];
    world.items = [filesBug()];
    await board('files');
    expect(line()).toHaveTextContent('backlog.mjs stop bug-4 --abandon');
  });
});

describe('dismiss', () => {
  it('sends the group’s id and the line goes at once', async () => {
    world.groups = [ended(9, 2)];
    world.posts['groom-dismiss'] = () => {
      world.groups = [];
      return { status: 200, body: { groupId: 'g1' } };
    };
    await board();

    await press('dismiss');
    expect(sent('/api/agents/groom-dismiss')).toEqual([{ groupId: 'g1' }]);
    expect(lines()).toEqual([]);
  });
});

describe('Answer and finish', () => {
  it('starts the finishing session and shows its line at once', async () => {
    world.groups = [ended(9, 2)];
    world.posts['groom-finish'] = () => {
      world.groups = [group({ id: 'g2', kind: 'finish', items: some(2, 'queued', 10) })];
      return { status: 200, body: { sessionId: 'next', dropped: [] } };
    };
    await board();

    await press('Answer and finish');
    expect(sent('/api/agents/groom-finish')).toEqual([{ groupId: 'g1' }]);
    expect(text(line())).toBe('Grooming 2 · 2 queued');
    expect(screen.queryByTestId('groom-note')).toBeNull();
  });

  it('names each item it left out with its reason, though the old line is gone', async () => {
    world.groups = [ended(9, 2)];
    world.posts['groom-finish'] = () => {
      world.groups = [group({ id: 'g2', kind: 'finish', items: some(1, 'queued', 10) })];
      return { status: 200, body: { sessionId: 'next', dropped: [{ id: '#11', reason: 'a groom session holds it' }] } };
    };
    await board();

    await press('Answer and finish');
    const note = screen.getByTestId('groom-note');
    expect(note).toHaveTextContent('Left out: #11, a groom session holds it');

    await userEvent.click(within(note).getByRole('button', { name: 'ok' }));
    expect(screen.queryByTestId('groom-note')).toBeNull();
  });

  it('says that nothing started and why, in the button’s place', async () => {
    world.groups = [ended(9, 2)];
    world.posts['groom-finish'] = () => ({
      status: 200,
      body: {
        sessionId: null,
        dropped: [
          { id: '#10', reason: 'a groom session holds it' },
          { id: '#11', reason: 'a PR is open for this item' }
        ]
      }
    });
    await board();

    await press('Answer and finish');
    expect(within(line()).getByTestId('groom-note')).toHaveTextContent(
      'Nothing started: #10, a groom session holds it; #11, a PR is open for this item'
    );
    expect(button('Answer and finish')).toBeNull();

    await press('ok');
    expect(button('Answer and finish')).not.toBeNull();
  });
});

describe('which groups are drawn', () => {
  const three = (): GroomGroup[] => [
    group({ id: 'a' }),
    group({ id: 'b', project: BETA, items: some(2, 'queued') }),
    group({ id: 'c', project: FILES, items: some(3, 'queued', 1, 'bug-') })
  ];

  it('all of this page’s projects when the board is unfiltered, each named', async () => {
    world.groups = three();
    await board();
    expect(lines().map((l) => within(l).getByTestId('groom-line-project').textContent)).toEqual(['alpha', 'beta']);
  });

  it('only the picked project’s, unnamed, once one is picked', async () => {
    world.groups = three();
    await board();
    await pickProject('beta');
    expect(text(line())).toBe('Grooming 2 · 2 queued');
    expect(within(line()).queryByTestId('groom-line-project')).toBeNull();
  });
});

describe('a queued item', () => {
  const REASON = '#6 is queued in a groom of 11 items';

  it('wears the band and a disabled groom button titled with the server’s sentence', async () => {
    world.groups = [group()];
    world.items = [issue(6), issue(20)];
    await board();

    expect(band('issue 6')).toHaveTextContent(/^queued for groom$/);
    const groom = within(card('issue 6')).getByRole('button', { name: /groom/i });
    expect(groom).toHaveAttribute('aria-disabled', 'true');
    expect(groom).toHaveAttribute('title', REASON);

    expect(band('issue 20')).toBeNull();
    expect(within(card('issue 20')).getByRole('button', { name: /groom/i })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('is free again once the group has ended', async () => {
    world.groups = [ended(4, 7)];
    world.items = [issue(6)];
    await board();
    expect(band('issue 6')).toBeNull();
    expect(within(card('issue 6')).getByRole('button', { name: /groom/i })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('of another project with the same number is not marked', async () => {
    world.groups = [group()];
    world.items = [issue(6, { project: 'beta', projectPath: BETA, path: 'gh:o/beta#6' })];
    await board();
    expect(band('issue 6')).toBeNull();
  });

  it('gives its place to today’s groom band once the session claims it', async () => {
    world.groups = [group()];
    world.items = [claimed(5)];
    await board();
    expect(band('issue 5')).toBeNull();
    expect(card('issue 5').querySelector('.board-card-live')).toHaveTextContent('grooming');
  });

  it('that the orchestrator queued too wears one band, the orchestrator’s', async () => {
    world.groups = [group()];
    world.items = [issue(6, { queued: true })];
    await board();
    expect(card('issue 6').querySelectorAll('.board-card-queued')).toHaveLength(1);
    expect(band('issue 6')).toHaveTextContent(/^queued · stale$/);
  });

  it('has the same block on its modal’s chip', async () => {
    world.groups = [group()];
    world.items = [issue(6)];
    await board();
    await userEvent.click(screen.getByText('issue 6'));
    const groom = within(await screen.findByRole('dialog')).getByRole('button', { name: /groom/i });
    expect(groom).toHaveAttribute('aria-disabled', 'true');
    expect(groom).toHaveAttribute('title', REASON);
  });
});

describe('an item queued in a groom of another machine', () => {
  const ON_PRO = '#6 is queued in a groom on Pro';
  const queuedOn = (host: string, over: Partial<BacklogItem> = {}): BacklogItem => issue(6, { queuedGroom: { session: 'far', host }, ...over });
  const groomButton = (within_: HTMLElement): HTMLElement => within(within_).getByRole('button', { name: /groom/i });

  it('wears the band with the machine’s name and a disabled groom button with the reason', async () => {
    world.items = [queuedOn('pro-mac')];
    await board();
    expect(band('issue 6')).toHaveTextContent(/^queued for groom · on Pro$/);
    expect(groomButton(card('issue 6'))).toHaveAttribute('aria-disabled', 'true');
    expect(groomButton(card('issue 6'))).toHaveAttribute('title', ON_PRO);
  });

  it('wears the plain band for a host Settings does not list, which is never printed', async () => {
    world.items = [queuedOn('me@other-mac')];
    await board();
    expect(band('issue 6')).toHaveTextContent(/^queued for groom$/);
    expect(groomButton(card('issue 6'))).toHaveAttribute('title', "#6 is queued in another session's groom");
    expect(document.documentElement.outerHTML).not.toContain('other-mac');
  });

  it('is not marked when this server started that session: the groups answer for it', async () => {
    world.items = [issue(6, { queuedGroom: { session: 'far', host: 'pro-mac', dispatched: true } })];
    await board();
    expect(band('issue 6')).toBeNull();
    expect(groomButton(card('issue 6'))).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('wears the orchestrator’s band when that queued it too', async () => {
    const run = { project: ALPHA, status: 'running', updatedAt: new Date().toISOString(), fresh: true, queue: [] } as unknown as OrchestratorRunsPayload['runs'][number];
    world.runs = { ...NO_RUNS, runs: [run] };
    world.items = [queuedOn('pro-mac', { queued: true })];
    await board();
    expect(band('issue 6')).toHaveTextContent(/^queued$/);
  });

  it('is this board’s own group’s first, when both have it', async () => {
    world.groups = [group()];
    world.items = [queuedOn('pro-mac')];
    await board();
    expect(band('issue 6')).toHaveTextContent(/^queued for groom$/);
    expect(groomButton(card('issue 6'))).toHaveAttribute('title', '#6 is queued in a groom of 11 items');
  });

  it('has the same block on its modal’s chip', async () => {
    world.items = [queuedOn('pro-mac')];
    await board();
    await userEvent.click(screen.getByText('issue 6'));
    const groom = groomButton(await screen.findByRole('dialog'));
    expect(groom).toHaveAttribute('aria-disabled', 'true');
    expect(groom).toHaveAttribute('title', ON_PRO);
  });

  it('is listed on the sheet’s Groom side with the reason, and cannot be ticked', async () => {
    world.items = [queuedOn('pro-mac'), issue(20)];
    await board();
    await pickProject('alpha');
    await userEvent.click(screen.getByRole('button', { name: /orchestrate/i }));
    await act(async () => {});
    const sheet = within(screen.getByRole('dialog', { name: /alpha/ }));
    await userEvent.click(sheet.getByRole('button', { name: 'Groom' }));
    const row = sheet.getByRole('checkbox', { name: 'select #6' });
    expect(row).toBeDisabled();
    expect(row).not.toBeChecked();
    expect(row).toHaveAccessibleDescription(ON_PRO);
    expect(sheet.getByRole('checkbox', { name: 'select #20' })).toBeChecked();
  });
});

describe('Stop & release on an item of a running group', () => {
  const ask = async (title: string): Promise<HTMLElement> => {
    await userEvent.click(screen.getByText(title));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Stop & release' }));
    return screen.getByTestId('claim-release-confirm');
  };

  it('says how many other items the session was still to groom', async () => {
    world.groups = [group()];
    world.items = [claimed(5)];
    await board();
    expect(await ask('issue 5')).toHaveTextContent('This ends the session for 6 more items.');
  });

  it('says one item in the singular', async () => {
    world.groups = [group({ items: [...some(1, 'in-progress', 5), ...some(1, 'queued', 6)] })];
    world.items = [claimed(5)];
    await board();
    expect(await ask('issue 5')).toHaveTextContent('This ends the session for 1 more item.');
  });

  it('says nothing of it when the claim is another session’s, or nothing is queued behind it', async () => {
    world.groups = [group({ sessionId: 'someone-else' }), group({ id: 'g2', items: some(1, 'in-progress', 5) })];
    world.items = [claimed(5)];
    await board();
    expect(await ask('issue 5')).not.toHaveTextContent('This ends the session for');
  });
});

describe('reading the groups', () => {
  it('a successful Start shows the new group at once', async () => {
    world.items = [issue(1)];
    world.posts['dispatch-groom'] = () => {
      world.groups = [group({ items: some(1, 'queued') })];
      return { status: 201, body: { sessionId: SESSION } };
    };
    await board();
    await pickProject('alpha');
    await userEvent.click(screen.getByRole('button', { name: /orchestrate/i }));
    await act(async () => {});
    const sheet = within(screen.getByRole('dialog', { name: /alpha/ }));
    await userEvent.click(sheet.getByRole('button', { name: 'Groom' }));
    await userEvent.click(sheet.getByRole('button', { name: 'next' }));
    await userEvent.click(sheet.getByRole('button', { name: /^start/i }));
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(sent('/api/agents/dispatch-groom')).toHaveLength(1);
  });

  it('a failed read keeps the last groups', async () => {
    world.groups = [group()];
    await board();
    const before = reads('/api/agents/groom-groups');
    world.groups = 'down';
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(reads('/api/agents/groom-groups')).toBe(before + 1);
    expect(text(line())).toBe('Grooming 11 · 4 done · 1 in progress · 6 queued');
  });

  it('has one caller, BoardView: two would show two moments of one group', () => {
    const src = join(__dirname, '../../client/src');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
    const callers = files.filter((f) => /(?<!function )\buseGroomGroups\(\)/.test(readFileSync(join(src, f), 'utf8')));
    expect(callers).toEqual(['components/board/BoardView.tsx']);
  });
});
