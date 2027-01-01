/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';

import { JiraBoardView } from '../../client/src/components/jira/JiraBoardView';
import JiraView from '../../client/src/components/jira/JiraView';
import { JiraProvider } from '../../client/src/hooks/JiraContext';
import { JiraSessionsProvider } from '../../client/src/hooks/JiraSessionsContext';
import { useDialogEscape } from '../../client/src/hooks/useDialogEscape';
import { setJiraPage } from '../../client/src/hooks/useJiraPage';
import { syncJiraTicket } from '../../client/src/hooks/useJiraTicketKey';
import { JIRA_BOARD_KEY } from '../../client/src/lib/jira-boards';
import type { JiraBoardStatus, JiraIssue, JiraStatusPayload, JiraTransition } from '../../shared/types';
import { daysAgoStamp } from '../helpers/dates';
import { NoGitlab } from '../helpers/no-gitlab';

/*
  Jira › Board drag-and-drop, the pointer half (Task 3; spec `2026-12-02-jira-board-dnd-design.md` §4.2–§4.5; DESIGN.md §8.9.1; mock
  `drag-over-zones.jpg`): lifting a card reads its transitions, draws one zone per transition in each tile of the card's OWN lane, dims every other lane,
  and a release over a zone writes `{ key, transitionId }` through the page's optimistic layer (`useJiraMoves`).

  The real page over a mocked `fetch`, as `jira-board.test.tsx` renders it. jsdom has no layout and dnd-kit resolves a drop by geometry, so the suite stubs
  `getBoundingClientRect`: every `[data-zone]` gets its own 200 × 80 box in a column at x = 1000 (assigned once per zone id, in the order zones are first
  measured), each lane card a box at the origin, and everything else an empty box at the origin — so a release anywhere a zone is not is a release over
  nothing, which is what the lane head, a tile head and another lane are to the drag. jsdom 26 has no `PointerEvent` either, and dnd-kit's pointer sensor
  reads `isPrimary` and `button` off the native event, so a minimal one built on `MouseEvent` is installed for this file. Both stay in this suite on purpose
  (not `test/helpers/`): they model exactly what this suite's sensor and collision strategy read, and nothing else should come to depend on them.
*/

class TestPointerEvent extends MouseEvent {
  pointerId: number;
  isPrimary: boolean;
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.isPrimary = init.isPrimary ?? true;
    this.pointerType = init.pointerType ?? 'mouse';
  }
}

const ZONE_SLOTS = new Map<string, number>();
const box = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
function rectOf(el: Element): DOMRect {
  const zone = el.getAttribute('data-zone');
  if (zone !== null) {
    if (!ZONE_SLOTS.has(zone)) ZONE_SLOTS.set(zone, ZONE_SLOTS.size);
    return box(1000, (ZONE_SLOTS.get(zone) as number) * 100, 200, 80);
  }
  // The floating copy (dnd-kit measures the overlay's one child) sits under the pointer, so a drop animation back to the origin card at 0,0 has a
  // distance to cover.
  if (el.closest('.jira-drag-float') !== null) return box(at.x, at.y, 200, 60);
  if (el.classList.contains('board-card')) return box(0, 0, 200, 60);
  return box(0, 0, 0, 0);
}

const realRect = Element.prototype.getBoundingClientRect;
const realPointer = (window as { PointerEvent?: unknown }).PointerEvent;
beforeAll(() => {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return rectOf(this);
  };
  (window as { PointerEvent?: unknown }).PointerEvent = TestPointerEvent;
});
afterAll(() => {
  Element.prototype.getBoundingClientRect = realRect;
  (window as { PointerEvent?: unknown }).PointerEvent = realPointer;
});
// After a drop, dnd-kit's pointer sensor keeps a click blocker on `document` for 50 ms (`detach()` in `@dnd-kit/core`). A case may end right after its drop and
// the next one may start with a click, which the blocker would swallow, so every case waits it out: the real 50 ms, plus a margin.
afterEach(async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
});

function issue(over: Partial<JiraIssue>): JiraIssue {
  const key = over.key ?? 'A-1';
  return {
    key,
    id: `1${key.replace(/\D/g, '')}`,
    url: `https://acme.atlassian.net/browse/${key}`,
    summary: `Summary of ${key}`,
    project: { key: 'A', name: 'Alpha' },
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
    resolved: null,
    ...over
  };
}

/* A-1 and A-2 share the `No parent` lane; B-1 sits under an off-board parent, so it is a second lane — the one that must dim. A-3 is the card a Starting
   reservation makes live. */
const A_1 = issue({ key: 'A-1', summary: 'Verify PROD data and possibly fix', updated: daysAgoStamp(0) });
const A_2 = issue({ key: 'A-2', summary: 'Second card in the lane', updated: daysAgoStamp(1) });
const A_3 = issue({ key: 'A-3', summary: 'A card with a live session', updated: daysAgoStamp(2) });
const B_1 = issue({
  key: 'B-1',
  summary: 'Card in another lane',
  parent: { key: 'P-9', summary: 'Company owner fields', type: null, status: null }
});

/* The mock's transitions (TIMIFY-29698's, in Jira's own order): `To Do` lands in the card's own status and draws no zone. */
const MOCK_TRANSITIONS: JiraTransition[] = [
  { id: '11', name: 'In Testing', to: { name: 'In Testing', category: 'new' } },
  { id: '21', name: 'To Do', to: { name: 'To Do', category: 'new' } },
  { id: '31', name: 'In progress', to: { name: 'In Progress', category: 'indeterminate' } },
  { id: '41', name: 'Done', to: { name: 'Done', category: 'done' } },
  { id: '51', name: 'In Review (2)', to: { name: 'In Review', category: 'new' } }
];

const BOARD: JiraBoardStatus = {
  id: 'b_000a1fa0',
  name: 'Alpha board',
  roots: [],
  queries: [],
  interval: 'off',
  polledAt: new Date(Date.now() - 12_000).toISOString(),
  count: 3,
  truncated: false,
  failures: []
};

function status(over: Partial<JiraStatusPayload> = {}): JiraStatusPayload {
  return {
    configured: true,
    configUnreadable: null,
    site: 'acme.atlassian.net',
    me: { accountId: 'acc-ada', name: 'Ada Lovelace' },
    tokenKind: 'classic',
    access: 'ok',
    detail: null,
    boards: [BOARD],
    repos: { A: ['/Users/ada/alpha'] },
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

const reply = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve('') }) as Response;
const ok = (body: unknown) => Promise.resolve(reply(200, body));
const detailOf = (i: JiraIssue, transitions: JiraTransition[]) => ({ key: i.key, status: i.status, transitions });

let statusAnswer: JiraStatusPayload;
let list: JiraIssue[];
let requested: { url: string; init?: RequestInit }[];
let detailAnswer: (key: string) => Promise<Response>;
let transitionAnswer: () => Promise<Response>;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(JIRA_BOARD_KEY, JSON.stringify(BOARD.id));
  window.history.replaceState(null, '', '/');
  act(() => syncJiraTicket('', 'board'));
  ZONE_SLOTS.clear();
  statusAnswer = status();
  list = [A_1, A_2, B_1];
  requested = [];
  detailAnswer = (key) => ok(detailOf(list.find((i) => i.key === key) ?? A_1, MOCK_TRANSITIONS));
  transitionAnswer = () => ok({ ok: true, reread: true });
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requested.push({ url, init });
    if (url === '/api/jira') return ok(statusAnswer);
    if (url.startsWith('/api/jira/sessions')) return ok({ links: [], reachable: true, rowsAt: null });
    if (/^\/api\/jira\/boards\/[^/]+\/issues$/.test(url)) return ok({ issues: list, polledAt: BOARD.polledAt });
    if (url === '/api/jira/issue/transition') return transitionAnswer();
    const detail = /^\/api\/jira\/issue\/([^/]+)\/transitions$/.exec(url);
    if (detail !== null && init?.method === undefined) return detailAnswer(decodeURIComponent(detail[1]));
    if (url === '/api/jira/worktrees') return ok({ worktrees: [], unavailable: [] });
    if (url === '/api/agents/status')
      return ok({ enabled: true, reachable: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits', projectPaths: [] });
    return ok({});
  }) as unknown as typeof fetch;
});

const posts = () => requested.filter((r) => r.url === '/api/jira/issue/transition');
const detailReads = (key: string) => requested.filter((r) => r.url === `/api/jira/issue/${key}/transitions`);
const boardReads = () => requested.filter((r) => r.url.startsWith('/api/jira/boards/'));

let unmountBoard: () => void;
let onOpenIssue: jest.Mock;
let onOpenPage: jest.Mock;

/**
 * The page as `jira-board.test.tsx`'s `renderPage` mounts it, plus `onOpenPage`; `nudge` can be moved by the returned function to re-read the list. `under`
 * is mounted first, so anything it puts on the Escape stack ranks below everything the page does.
 */
async function renderBoard(under: ReactNode = null): Promise<(nudge: number) => void> {
  onOpenIssue = jest.fn();
  onOpenPage = jest.fn();
  const page = (nudge: number) => (
    <>
      {under}
      <JiraProvider>
        <JiraBoardView onOpenJiraPage={jest.fn()} onOpenIssue={onOpenIssue} onOpenPage={onOpenPage} onRun={jest.fn()} nudge={nudge} />
      </JiraProvider>
    </>
  );
  const { rerender, unmount } = render(page(0), { wrapper: NoGitlab });
  unmountBoard = unmount;
  await screen.findByText('Verify PROD data and possibly fix');
  return (nudge) => rerender(page(nudge));
}

/** The lane card for `key` — never the floating copy the drag overlay draws, which is outside every cell. */
const cardOf = (key: string): HTMLElement | null => document.querySelector<HTMLElement>(`.jira-lane-cell [data-key="${key}"]`);
const columnOf = (key: string): string | null => cardOf(key)?.closest('.jira-lane-cell')?.getAttribute('data-col') ?? null;
const laneOf = (key: string): HTMLElement => cardOf(key)?.closest('.jira-lane') as HTMLElement;
const tile = (lane: HTMLElement, col: 'todo' | 'doing' | 'done'): HTMLElement => lane.querySelector(`.jira-lane-cell[data-col="${col}"]`) as HTMLElement;
const zoneNames = (el: HTMLElement): string[] =>
  Array.from(el.querySelectorAll('[data-zone] .jira-zone-name')).map((n) => n.textContent ?? '');
function zone(name: string): HTMLElement {
  const hit = Array.from(document.querySelectorAll<HTMLElement>('[data-zone]')).find((z) => z.querySelector('.jira-zone-name')?.textContent === name);
  if (hit === undefined) throw new Error(`no zone named ${name}`);
  return hit;
}

let at = { x: 0, y: 0 };
const pointer = (x: number, y: number) => ({ clientX: x, clientY: y, button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: 'mouse' });
/** Press on the card and move past the activation distance: the drag starts here, and its transitions read with it. */
function lift(key: string): void {
  at = { x: 10, y: 10 };
  fireEvent.pointerDown(cardOf(key) as HTMLElement, pointer(at.x, at.y));
  fireEvent.pointerMove(document, pointer(at.x + 20, at.y));
  fireEvent.pointerMove(document, pointer(at.x + 30, at.y));
  at = { x: at.x + 30, y: at.y };
}
function moveTo(x: number, y: number): void {
  at = { x, y };
  fireEvent.pointerMove(document, pointer(x, y));
}
function moveOver(name: string): void {
  const r = rectOf(zone(name));
  moveTo(r.left + r.width / 2, r.top + r.height / 2);
}
function release(): void {
  fireEvent.pointerUp(document, pointer(at.x, at.y));
}

/** Lifts `key` and waits for its zones to be drawn. */
async function liftReady(key: string): Promise<void> {
  lift(key);
  await waitFor(() => expect(document.querySelectorAll('[data-zone]').length).toBeGreaterThan(0));
}

describe('a click is still a click', () => {
  it('a click without movement opens the issue and posts nothing', async () => {
    await renderBoard();
    await userEvent.click(cardOf('A-1') as HTMLElement);
    expect(onOpenIssue).toHaveBeenCalledTimes(1);
    expect(onOpenIssue.mock.calls[0][0].key).toBe('A-1');
    expect(detailReads('A-1')).toHaveLength(0);
    expect(posts()).toHaveLength(0);
  });

  it('a Cmd-click opens the ticket page', async () => {
    await renderBoard();
    const card = cardOf('A-1') as HTMLElement;
    fireEvent.pointerDown(card, pointer(10, 10));
    fireEvent.pointerUp(document, pointer(10, 10));
    fireEvent.click(card, { metaKey: true });
    expect(onOpenPage).toHaveBeenCalledTimes(1);
    expect(onOpenIssue).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
  });

  it('a press on Run ▾ opens its menu and never starts a drag', async () => {
    await renderBoard();
    const more = within(cardOf('A-1') as HTMLElement).getByRole('button', { name: 'Run A-1' });
    // Even a press that wanders past the activation distance: it started on a button, so the sensor never takes it.
    fireEvent.pointerDown(more, pointer(10, 10));
    fireEvent.pointerMove(document, pointer(40, 10));
    fireEvent.pointerUp(document, pointer(40, 10));
    await userEvent.click(more);
    expect(screen.getByRole('dialog', { name: 'Run menu' })).toBeInTheDocument();
    expect(detailReads('A-1')).toHaveLength(0);
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
    expect(onOpenIssue).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
  });
});

describe('touch', () => {
  it('a touch pointer that moves past the activation distance never starts a drag (a swipe scrolls the board)', async () => {
    await renderBoard();
    const touch = (x: number, y: number) => ({ ...pointer(x, y), pointerType: 'touch' });
    fireEvent.pointerDown(cardOf('A-1') as HTMLElement, touch(10, 10));
    fireEvent.pointerMove(document, touch(40, 10));
    fireEvent.pointerMove(document, touch(80, 10));
    await macrotask();
    expect(detailReads('A-1')).toHaveLength(0);
    expect(document.querySelectorAll('[data-zone]')).toHaveLength(0);
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
    fireEvent.pointerUp(document, touch(80, 10));
    expect(posts()).toHaveLength(0);
  });
});

describe('zones', () => {
  it('lifting reads transitions: loading… in each lane tile, then the mock zones by landing column; other lanes dim with none', async () => {
    let answer: (r: Response) => void = () => {};
    detailAnswer = () => new Promise<Response>((r) => (answer = r));
    await renderBoard();
    const lane = laneOf('A-1');
    lift('A-1');
    expect(detailReads('A-1')).toHaveLength(1);
    for (const col of ['todo', 'doing', 'done'] as const) {
      expect(within(tile(lane, col)).getByText('loading…')).toBeInTheDocument();
      expect(tile(lane, col).querySelector('[data-zone]')).toBeNull();
    }
    await act(async () => answer(reply(200, detailOf(A_1, MOCK_TRANSITIONS))));
    expect(zoneNames(tile(lane, 'todo'))).toEqual(['In Testing', 'In Review (2)']);
    expect(zoneNames(tile(lane, 'doing'))).toEqual(['In progress']);
    expect(zoneNames(tile(lane, 'done'))).toEqual(['Done']);
    expect(zoneNames(document.body)).not.toContain('To Do');
    // A zone reads: the transition's name, an arrow, and the status it lands in as a pill.
    const progress = zone('In progress');
    expect(progress).toHaveTextContent('In progress↓In Progress');
    expect(progress.querySelector('.jira-zone-pill')).toHaveTextContent('In Progress');
    expect(progress).toHaveAttribute('data-zone', `${lane.getAttribute('data-lane')}/31`);
    expect(within(lane).queryByText('loading…')).toBeNull();

    const other = laneOf('B-1');
    expect(other).toHaveClass('jira-lane-dimmed');
    expect(other.querySelector('[data-zone]')).toBeNull();
    expect(within(other).queryByText('loading…')).toBeNull();
    expect(lane).not.toHaveClass('jira-lane-dimmed');

    // The origin slot stays in its tile, marked lifted; the floating copy is drawn outside every cell.
    expect(cardOf('A-1')).toHaveAttribute('data-drag', 'lifted');
    expect(document.querySelector('[data-drag="float"][data-key="A-1"]')).not.toBeNull();

    // Hovering a zone marks it.
    moveOver('In progress');
    await waitFor(() => expect(zone('In progress')).toHaveAttribute('data-over'));
    expect(zone('Done')).not.toHaveAttribute('data-over');
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
  });

  it('a failed transitions read shows transitions unavailable in each tile, titled with the sentence, and a release posts nothing', async () => {
    detailAnswer = () => Promise.resolve(reply(500, { error: 'Jira answered 500' }));
    await renderBoard();
    const lane = laneOf('A-1');
    lift('A-1');
    await waitFor(() => expect(within(lane).getAllByText('transitions unavailable')).toHaveLength(3));
    for (const col of ['todo', 'doing', 'done'] as const) {
      expect(within(tile(lane, col)).getByText('transitions unavailable')).toHaveAttribute('title', 'Jira answered 500');
    }
    expect(lane.querySelector('[data-zone]')).toBeNull();
    moveTo(1100, 40);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    expect(posts()).toHaveLength(0);
    expect(columnOf('A-1')).toBe('todo');
  });

  it('transitions only to the current status: every tile reads No move here and a release posts nothing', async () => {
    detailAnswer = () => ok(detailOf(A_1, [MOCK_TRANSITIONS[1]]));
    await renderBoard();
    const lane = laneOf('A-1');
    lift('A-1');
    await waitFor(() => expect(within(lane).getAllByText('No move here')).toHaveLength(3));
    expect(document.querySelector('[data-zone]')).toBeNull();
    moveTo(1100, 40);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    expect(posts()).toHaveLength(0);
  });
});

describe('the drop', () => {
  it('a drop on In progress posts { key, transitionId } and draws the card in the doing tile with moving…', async () => {
    transitionAnswer = () => new Promise<Response>(() => {});
    await renderBoard();
    await liftReady('A-1');
    moveOver('In progress');
    release();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0].init?.body as string)).toEqual({ key: 'A-1', transitionId: '31' });
    expect(columnOf('A-1')).toBe('doing');
    expect(within(cardOf('A-1') as HTMLElement).getByText('moving…')).toBeInTheDocument();
    expect(within(cardOf('A-1') as HTMLElement).getByText('In Progress')).toBeInTheDocument();
    expect(document.querySelector('[data-zone]')).toBeNull();
  });

  it('a refused drop snaps the card back to To Do with the sentence under its title, and the next lift clears it', async () => {
    transitionAnswer = () => Promise.resolve(reply(400, { error: 'transition not offered' }));
    await renderBoard();
    await liftReady('A-1');
    moveOver('In progress');
    release();
    await waitFor(() => expect(within(cardOf('A-1') as HTMLElement).getByRole('status')).toHaveTextContent('transition not offered'));
    expect(columnOf('A-1')).toBe('todo');
    expect(within(cardOf('A-1') as HTMLElement).queryByText('moving…')).toBeNull();

    lift('A-1');
    expect(within(cardOf('A-1') as HTMLElement).queryByRole('status')).toBeNull();
    moveTo(500, 500);
    release();
    await waitFor(() => expect(detailReads('A-1')).toHaveLength(2));
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
  });

  it('a release over the lane head or another lane posts nothing and leaves the card where it was', async () => {
    await renderBoard();
    await liftReady('A-1');
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    await liftReady('A-1');
    // Another lane's card sits at the origin in this geometry, and no tile outside the dragged card's lane registers a target.
    moveTo(5, 5);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    expect(posts()).toHaveLength(0);
    expect(columnOf('A-1')).toBe('todo');
    expect(document.querySelector('[data-drag="lifted"]')).toBeNull();
  });

  it('a moving card does not lift; another card in the lane does, and so does a card with a live session', async () => {
    transitionAnswer = () => new Promise<Response>(() => {});
    list = [A_1, A_2, A_3, B_1];
    const starting = { sessionId: null, name: 'jira A-3', startedAt: new Date().toISOString(), repo: '/Users/ada/alpha', starting: true };
    statusAnswer = status({ live: { 'A-3': starting } });
    await renderBoard();
    await liftReady('A-1');
    moveOver('In progress');
    release();
    await waitFor(() => expect(columnOf('A-1')).toBe('doing'));

    lift('A-1');
    expect(detailReads('A-1')).toHaveLength(1);
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
    release();

    lift('A-2');
    expect(detailReads('A-2')).toHaveLength(1);
    await waitFor(() => expect(document.querySelectorAll('[data-zone]').length).toBeGreaterThan(0));
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());

    expect(cardOf('A-3')).toHaveClass('ui-stripe');
    lift('A-3');
    expect(detailReads('A-3')).toHaveLength(1);
    await waitFor(() => expect(document.querySelectorAll('[data-zone]').length).toBeGreaterThan(0));
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    expect(posts()).toHaveLength(1);
  });

  it('a list re-read mid-drag that no longer holds the card turns the release into a cancel', async () => {
    const setNudge = await renderBoard();
    await liftReady('A-1');
    list = [A_2, B_1];
    setNudge(1);
    await waitFor(() => expect(cardOf('A-1')).toBeNull());
    // The lane is still there (A-2), and so are its zones.
    moveOver('In progress');
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    expect(posts()).toHaveLength(0);
  });

  it('a transitions answer that arrives after its drag ended is dropped: the next card shows its own loading…', async () => {
    const answers = new Map<string, (r: Response) => void>();
    detailAnswer = (key) => new Promise<Response>((r) => answers.set(key, r));
    await renderBoard();
    const lane = laneOf('A-1');
    lift('A-1');
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    lift('A-2');
    await act(async () => (answers.get('A-1') as (r: Response) => void)(reply(200, detailOf(A_1, MOCK_TRANSITIONS))));
    expect(within(lane).getAllByText('loading…')).toHaveLength(3);
    expect(document.querySelector('[data-zone]')).toBeNull();
    await act(async () => (answers.get('A-2') as (r: Response) => void)(reply(200, detailOf(A_2, [MOCK_TRANSITIONS[3]]))));
    expect(zoneNames(lane)).toEqual(['Done']);
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
  });
});

// #1026: a dropped answer is not a cancelled request. Each read left behind kept one of the browser's ~6 connections until Jira answered.
describe('a transitions read nobody waits for is cancelled', () => {
  const aborted = (key: string): (boolean | undefined)[] => detailReads(key).map((r) => r.init?.signal?.aborted);

  beforeEach(() => {
    detailAnswer = () => new Promise<Response>(() => {});
  });

  it('at the end of its drag, with no failure drawn', async () => {
    await renderBoard();
    lift('A-1');
    expect(aborted('A-1')).toEqual([false]);
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    expect(aborted('A-1')).toEqual([true]);
    expect(screen.queryByText('transitions unavailable')).toBeNull();
  });

  it('and lifting another card leaves only that card’s read out, its tiles still loading…', async () => {
    await renderBoard();
    const lane = laneOf('A-1');
    lift('A-1');
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    lift('A-2');
    await act(async () => {});
    expect([aborted('A-1'), aborted('A-2')]).toEqual([[true], [false]]);
    expect(within(lane).getAllByText('loading…')).toHaveLength(3);
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
  });

  it('when the board unmounts mid-lift', async () => {
    await renderBoard();
    lift('A-1');
    unmountBoard();
    await act(async () => {});
    expect(aborted('A-1')).toEqual([true]);
    expect(screen.queryByText('transitions unavailable')).toBeNull();
  });
});

describe('the page around the drop', () => {
  it('JiraBoardView: with the write still out, the card is in the doing tile before any list re-read', async () => {
    transitionAnswer = () => new Promise<Response>(() => {});
    await renderBoard();
    const lane = laneOf('A-1').getAttribute('data-lane') as string;
    const reads = boardReads().length;
    await liftReady('A-1');
    moveOver('In progress');
    release();
    await waitFor(() => expect(screen.getByTestId(`cell-${lane}-doing`).querySelector('[data-key="A-1"]')).not.toBeNull());
    expect(boardReads()).toHaveLength(reads);
  });

  it('a status filter that hides the landing status hides the moved card at once, and keeps the other To Do card', async () => {
    list = [A_1, A_2];
    transitionAnswer = () => new Promise<Response>(() => {});
    await renderBoard();
    await userEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    const dialog = screen.getByRole('dialog', { name: 'Filters' });
    await userEvent.click(within(within(dialog).getByRole('group', { name: 'Status' })).getByRole('button', { name: 'To Do' }));
    await liftReady('A-1');
    moveOver('In progress');
    release();
    await waitFor(() => expect(cardOf('A-1')).toBeNull());
    expect(cardOf('A-2')).not.toBeNull();
    expect(posts()).toHaveLength(1);
  });

  it('JiraView: a landed drop nudges a list re-read, and a list that agrees clears moving… at once', async () => {
    setJiraPage('board');
    render(
      <main>
        <JiraProvider>
          <JiraSessionsProvider open>
            <JiraView onOpenJiraPage={jest.fn()} />
          </JiraSessionsProvider>
        </JiraProvider>
      </main>,
      { wrapper: NoGitlab }
    );
    await screen.findByText('Verify PROD data and possibly fix');
    const reads = boardReads().length;
    await liftReady('A-1');
    // Jira now says In Progress: the read the nudge makes is the one that confirms the move.
    list = [issue({ ...A_1, status: { name: 'In Progress', category: 'indeterminate' } }), A_2, B_1];
    moveOver('In progress');
    release();
    await waitFor(() => expect(boardReads()).toHaveLength(reads + 1));
    await waitFor(() => expect(within(cardOf('A-1') as HTMLElement).queryByText('moving…')).toBeNull());
    expect(columnOf('A-1')).toBe('doing');
    expect(posts()).toHaveLength(1);
  });
});

/*
  The keyboard half (Task 4; spec §4.4 Keyboard, §4.6 Escape). dnd-kit's keyboard sensor reads `KeyboardEvent.code`, and the useDialogEscape stack reads
  `key`, so every press carries both. The sensor binds its own `keydown` listener one macrotask AFTER the lift (so the Space that lifted cannot also drop):
  `keyLift` waits that macrotask out inside `act`, and every case lets the drag's Escape entry go the same way before it ends.
*/
const KEY_OF = { Space: ' ', Enter: 'Enter', Escape: 'Escape', ArrowDown: 'ArrowDown', ArrowUp: 'ArrowUp' } as const;
function press(el: Element, code: keyof typeof KEY_OF): void {
  fireEvent.keyDown(el, { code, key: KEY_OF[code] });
}
async function macrotask(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}
/** Focuses `key`'s lane card and presses Space on it, then lets the sensor arm its key listener. Returns the card, which stays mounted for the drag. */
async function keyLift(key: string): Promise<HTMLElement> {
  const card = cardOf(key) as HTMLElement;
  card.focus();
  press(card, 'Space');
  await macrotask();
  return card;
}
/** dnd-kit's live region — portaled to the body, outside the board. */
const announced = (): string => document.querySelector('[id^="DndLiveRegion"]')?.textContent ?? '';
const overZone = (): string | null => document.querySelector('[data-zone][data-over] .jira-zone-name')?.textContent ?? null;

/** An Escape-stack entry mounted before the board — `jira-delivery-tab.test.tsx`'s `Under` — what a drag's Escape must NOT reach. */
function Under({ onEscape }: { onEscape: () => void }) {
  useDialogEscape(onEscape);
  return null;
}

describe('the keyboard', () => {
  it('Space on a focused card lifts it and opens nothing; Enter on a focused card with no drag opens the issue', async () => {
    await renderBoard();
    // The card points a screen reader at the instructions, which name both keys.
    // dnd-kit portals them in from a mount effect, so the element is looked up on every try.
    await waitFor(() => {
      const help = document.getElementById(cardOf('A-1')?.getAttribute('aria-describedby') ?? '');
      expect(help?.textContent).toMatch(/Space/);
      expect(help?.textContent).toMatch(/Escape/);
    });
    const card = await keyLift('A-1');
    expect(announced()).toBe('Lifted A-1');
    expect(card).toHaveAttribute('data-drag', 'lifted');
    expect(document.querySelector('.jira-lane-dimmed')).not.toBeNull();
    expect(onOpenIssue).not.toHaveBeenCalled();
    // The floating copy is a whole card, Run ▾ included: inert, so none of it is a tab stop for the length of the drag.
    expect(document.querySelector('[data-drag="float"]')?.closest('[inert]')).not.toBeNull();
    press(card, 'Escape');
    await macrotask();
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();

    press(cardOf('A-1') as HTMLElement, 'Enter');
    expect(onOpenIssue).toHaveBeenCalledTimes(1);
    expect(onOpenIssue.mock.calls[0][0].key).toBe('A-1');
    expect(posts()).toHaveLength(0);
  });

  it('Space, then Space with no zone focused, cancels and posts nothing', async () => {
    await renderBoard();
    const card = await keyLift('A-1');
    await waitFor(() => expect(document.querySelectorAll('[data-zone]').length).toBeGreaterThan(0));
    press(card, 'Space');
    await macrotask();
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
    expect(announced()).toBe('Cancelled');
    expect(posts()).toHaveLength(0);
    expect(onOpenIssue).not.toHaveBeenCalled();
  });

  it('ArrowDown steps the zones in reading order; Space on the third (In progress) posts it and announces the landing status', async () => {
    transitionAnswer = () => new Promise<Response>(() => {});
    await renderBoard();
    const card = await keyLift('A-1');
    await waitFor(() => expect(document.querySelectorAll('[data-zone]').length).toBeGreaterThan(0));
    // The lift focuses no zone.
    expect(overZone()).toBeNull();
    press(card, 'ArrowDown');
    await waitFor(() => expect(overZone()).toBe('In Testing'));
    expect(announced()).toBe('Over In Testing via In Testing');
    press(card, 'ArrowDown');
    await waitFor(() => expect(overZone()).toBe('In Review (2)'));
    press(card, 'ArrowDown');
    await waitFor(() => expect(overZone()).toBe('In progress'));
    expect(announced()).toBe('Over In Progress via In progress');
    press(card, 'Space');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0].init?.body as string)).toEqual({ key: 'A-1', transitionId: '31' });
    expect(announced()).toBe('Moved to In Progress');
    expect(columnOf('A-1')).toBe('doing');
    expect(onOpenIssue).not.toHaveBeenCalled();
    await macrotask();
  });

  it('the arrows stop at the ends: ArrowUp on the first zone stays on it, ArrowDown past the last stays on the last', async () => {
    await renderBoard();
    const card = await keyLift('A-1');
    await waitFor(() => expect(document.querySelectorAll('[data-zone]').length).toBeGreaterThan(0));
    press(card, 'ArrowUp');
    await waitFor(() => expect(overZone()).toBe('In Testing'));
    press(card, 'ArrowUp');
    await macrotask();
    expect(overZone()).toBe('In Testing');
    for (let i = 0; i < 6; i++) press(card, 'ArrowDown');
    await waitFor(() => expect(overZone()).toBe('Done'));
    press(card, 'ArrowDown');
    await macrotask();
    expect(overZone()).toBe('Done');
    press(card, 'Escape');
    await macrotask();
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it('while the lane reads loading… the arrows do nothing and Space cancels', async () => {
    detailAnswer = () => new Promise<Response>(() => {});
    await renderBoard();
    const card = await keyLift('A-1');
    expect(within(laneOf('A-1')).getAllByText('loading…')).toHaveLength(3);
    press(card, 'ArrowDown');
    press(card, 'Space');
    await macrotask();
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
    expect(announced()).toBe('Cancelled');
    expect(posts()).toHaveLength(0);
  });

  it('Space on Run ▾ inside a card lifts nothing', async () => {
    await renderBoard();
    const more = within(cardOf('A-1') as HTMLElement).getByRole('button', { name: 'Run A-1' });
    more.focus();
    press(more, 'Space');
    await macrotask();
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
    expect(detailReads('A-1')).toHaveLength(0);
    expect(announced()).toBe('');
  });

  it('Space on a moving… card cannot lift, so it is default-prevented (no page scroll) and opens nothing', async () => {
    transitionAnswer = () => new Promise<Response>(() => {});
    await renderBoard();
    await liftReady('A-1');
    moveOver('In progress');
    release();
    await waitFor(() => expect(within(cardOf('A-1') as HTMLElement).getByText('moving…')).toBeInTheDocument());
    const reads = detailReads('A-1').length;
    const card = cardOf('A-1') as HTMLElement;
    card.focus();
    // A disabled draggable has no listeners, so without the card's own guard the browser would scroll the page on this Space.
    expect(fireEvent.keyDown(card, { code: 'Space', key: ' ' })).toBe(false);
    await macrotask();
    expect(onOpenIssue).not.toHaveBeenCalled();
    expect(detailReads('A-1')).toHaveLength(reads);
    expect(card).not.toHaveAttribute('data-drag', 'lifted');
  });

  it('Enter in the middle of a drag opens nothing', async () => {
    await renderBoard();
    const card = await keyLift('A-1');
    press(card, 'Enter');
    expect(onOpenIssue).not.toHaveBeenCalled();
    expect(card).toHaveAttribute('data-drag', 'lifted');
    press(card, 'Escape');
    await macrotask();
    expect(onOpenIssue).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
  });
});

describe('Escape during a drag', () => {
  it('a keyboard drag over the open Filters popover: one Escape cancels the drag and leaves the popover open', async () => {
    await renderBoard();
    await userEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
    const card = await keyLift('A-1');
    expect(document.querySelector('.jira-lane-dimmed')).not.toBeNull();
    press(card, 'Escape');
    expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
    expect(announced()).toBe('Cancelled');
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
    await macrotask();
    expect(posts()).toHaveLength(0);
  });

  it('a pointer drag over an entry beneath: Escape cancels the drag only, and the entry is the stack top again one macrotask after', async () => {
    const under = jest.fn();
    await renderBoard(<Under onEscape={under} />);
    await liftReady('A-1');
    jest.useFakeTimers();
    try {
      press(document.body, 'Escape');
      expect(document.querySelector('.jira-lane-dimmed')).toBeNull();
      expect(under).not.toHaveBeenCalled();
      // Still the drag's until the macrotask: removing the entry in the same dispatch would let the stack's own listener reach the one beneath.
      press(document.body, 'Escape');
      expect(under).not.toHaveBeenCalled();
      act(() => {
        jest.runOnlyPendingTimers();
      });
      press(document.body, 'Escape');
      expect(under).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
    release();
    await macrotask();
    expect(posts()).toHaveLength(0);
  });
});

/*
  The snap-back: a drag that ends anywhere but a drop zone animates the floating copy back to the card it came from; a landed drop does not (the card has
  already been placed where it landed), and neither does anything under `prefers-reduced-motion: reduce`. jsdom has no Web Animations API, so
  `Element.prototype.animate` is a stub that records its receiver and finishes only when the case says so. dnd-kit reads the overlay's computed
  `transform` and parses only the `matrix(...)` form a browser resolves it to, where jsdom hands back the declared `translate3d(...)`, so the overlay's
  computed style answers a matrix.
*/
describe('the snap-back', () => {
  let animated: Element[];
  let finish: (() => void)[];
  const realMatchMedia = window.matchMedia;
  const realComputed = window.getComputedStyle;
  const reduceMotion = (on: boolean): void => {
    window.matchMedia = ((query: string) => ({
      matches: on && query.includes('prefers-reduced-motion: reduce'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {}
    })) as unknown as typeof window.matchMedia;
  };
  beforeEach(() => {
    animated = [];
    finish = [];
    (Element.prototype as { animate?: unknown }).animate = function (this: Element) {
      animated.push(this);
      const animation: { onfinish: (() => void) | null } = { onfinish: null };
      finish.push(() => animation.onfinish?.());
      return animation;
    };
    reduceMotion(false);
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      const real = realComputed(el, pseudo);
      if (!el.classList.contains('jira-drag-float')) return real;
      return new Proxy(real, { get: (target, prop) => (prop === 'transform' ? 'matrix(1, 0, 0, 1, 30, 0)' : Reflect.get(target, prop)) });
    }) as typeof window.getComputedStyle;
  });
  afterEach(() => {
    act(() => finish.forEach((f) => f()));
    delete (Element.prototype as { animate?: unknown }).animate;
    window.matchMedia = realMatchMedia;
    window.getComputedStyle = realComputed;
  });

  it('a release away from every zone animates the floating copy back, and posts nothing', async () => {
    await renderBoard();
    await liftReady('A-1');
    moveTo(500, 500);
    release();
    await waitFor(() => expect(animated).toHaveLength(1));
    expect(animated[0].classList.contains('jira-drag-float')).toBe(true);
    expect(posts()).toHaveLength(0);
    act(() => finish.forEach((f) => f()));
    await waitFor(() => expect(document.querySelector('.jira-drag-float [data-key]')).toBeNull());
    expect(columnOf('A-1')).toBe('todo');
  });

  it('Escape mid-drag animates the copy back', async () => {
    await renderBoard();
    await liftReady('A-1');
    press(document.body, 'Escape');
    await waitFor(() => expect(animated).toHaveLength(1));
    act(() => finish.forEach((f) => f()));
    await waitFor(() => expect(document.querySelector('.jira-drag-float [data-key]')).toBeNull());
    await macrotask();
    expect(posts()).toHaveLength(0);
    expect(columnOf('A-1')).toBe('todo');
  });

  it('a drop on a zone does not animate: the card is already in its new tile', async () => {
    transitionAnswer = () => new Promise<Response>(() => {});
    await renderBoard();
    await liftReady('A-1');
    moveOver('In progress');
    release();
    await waitFor(() => expect(posts()).toHaveLength(1));
    await macrotask();
    expect(animated).toHaveLength(0);
    expect(columnOf('A-1')).toBe('doing');
  });

  it('under prefers-reduced-motion a miss puts the card back without animating', async () => {
    reduceMotion(true);
    await renderBoard();
    await liftReady('A-1');
    moveTo(500, 500);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
    await macrotask();
    expect(animated).toHaveLength(0);
  });
});

/*
  The floating copy and the text scale (Settings → Text size). `.shell` carries `zoom: var(--font-scale)`, and dnd-kit positions its overlay with
  `position: fixed` at the lifted card's client rect plus the pointer's travel — both in screen pixels. Drawn inside the zoomed shell, every one of those
  pixels is multiplied by the zoom, so at 120% a card dragged to y = 600 painted at y = 720: the gap between pointer and card grew with the distance from the
  top of the screen, and the box came out zoom² wide. So the overlay is portalled to `document.body`, outside the zoom, where its pixels are the screen's, and
  only the card inside it is zoomed back up to the board's text size. jsdom has no layout, so the suite pins the two halves the browser check measured
  (2026-12-15): where the overlay is mounted, and the one rule that scales its card.
*/
describe('the floating copy and the text scale', () => {
  it('is drawn under document.body, outside the zoomed shell, and its card is wrapped in the zoom-restoring scale', async () => {
    await renderBoard();
    await liftReady('A-1');
    const float = document.querySelector('[data-drag="float"][data-key="A-1"]') as HTMLElement;
    const overlay = float.closest('.jira-drag-float') as HTMLElement;
    expect(overlay.parentElement).toBe(document.body);
    expect(float.closest('.jira-drag-scale')?.parentElement).toBe(overlay);
    release();
    await waitFor(() => expect(document.querySelector('.jira-lane-dimmed')).toBeNull());
  });

  it('styles.css zooms the floating card by --font-scale, and nothing zooms the overlay itself', () => {
    const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8');
    expect(css).toMatch(/\.jira-drag-scale\s*\{[^}]*zoom:\s*var\(--font-scale,\s*1\)/);
    expect(css).not.toMatch(/\.jira-drag-float\s*\{[^}]*zoom/);
  });
});
