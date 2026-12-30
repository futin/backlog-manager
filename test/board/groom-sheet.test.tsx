/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { OrchestrateSheet } from '../../client/src/components/board/OrchestrateSheet';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import type { BacklogItem, ProjectOffers, Section } from '../../shared/types';
import { readStyles, ruleBlock } from '../helpers/css-rule';
import { daysAgoDate } from '../helpers/dates';
import { homeOffer, homeOnly, proOffer } from '../helpers/offers';
import { settle } from '../helpers/settle';

/**
 * groom-sheet.test.tsx — the Groom side of the Orchestrate sheet (.claude/DESIGN.md §8.7): the switch, its two steps, what Start sends and what it says when
 * the server refuses. The derivations behind the rows and boxes are `groom-draft.test.ts`'s; BoardView's half, the chip and the reasons it hands down, is in
 * `orchestrator-start-ui.test.tsx`.
 */
function item(id: string, section: Section, over: Partial<BacklogItem> = {}): BacklogItem {
  return {
    id,
    title: `title of ${id}`,
    created: daysAgoDate(2),
    started: '',
    tags: [],
    updated: '',
    lastCommit: '',
    phase: '',
    groomElapsed: 0,
    executeElapsed: 0,
    groomTokens: 0,
    executeTokens: 0,
    kind: '',
    section,
    status: 'open',
    project: 'alpha',
    projectPath: '/abs/alpha',
    groomed: section === 'bugs' || section === 'tasks' ? false : null,
    path: `/abs/alpha/backlog/${section}/open/${id}.md`,
    source: 'files',
    url: null,
    assignee: null,
    untyped: false,
    ...over
  };
}

const many = (section: Section, prefix: string, count: number): BacklogItem[] => Array.from({ length: count }, (_, i) => item(`${prefix}-${i + 1}`, section));
/** The mock's own list: 11 refactors and 17 ideas. */
const MOCK_LIST = [...many('refactors', 'ref', 11), ...many('ideas', 'idea', 17)];
const FEW = [item('bug-1', 'bugs'), item('ref-1', 'refactors'), item('idea-1', 'ideas')];
const WARNING = 'More than 8 items in one session: later plans tend to get thinner.';

type Answer = { ok: boolean; status: number; body: unknown };
const STARTED: Answer = { ok: true, status: 201, body: { sessionId: 'sess-1' } };

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

function stub(answer: Answer = STARTED, offers: ProjectOffers = homeOnly()): { url: string; body: unknown }[] {
  const calls: { url: string; body: unknown }[] = [];
  const respond = (status: number, body: unknown) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) } as Response);
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/dashboards/offers')) return respond(200, offers);
    if (url.includes('/api/agents/merge-check')) return respond(200, { covered: true, source: null, missing: [] });
    if (url.includes('/api/agents/branches')) return respond(200, { branches: ['main'] });
    if (url.includes('/api/items/uncommitted')) return respond(200, { paths: [], absent: [], known: true });
    if (init?.method !== 'POST') return respond(404, { error: 'not stubbed' });
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return respond(answer.status, answer.body);
  }) as unknown as typeof fetch;
  return calls;
}

type SheetProps = Partial<Parameters<typeof OrchestrateSheet>[0]>;

async function renderSheet(props: SheetProps = {}) {
  const onClose = jest.fn();
  const refresh = jest.fn();
  const ui = (over: SheetProps) => (
    <SettingsProvider>
      <OrchestrateSheet
        project="/abs/alpha"
        projectName="alpha"
        source="github"
        items={FEW}
        spawnMaxPermission="acceptEdits"
        now={Date.now()}
        executeBlock={null}
        groomBlockFor={() => null}
        isArchived={() => false}
        starting={false}
        onClose={onClose}
        refresh={refresh}
        {...props}
        {...over}
      />
    </SettingsProvider>
  );
  const { rerender } = render(ui({}));
  await settle();
  return { onClose, refresh, rerender: (over: SheetProps) => rerender(ui(over)) };
}

const press = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }));
const toGroom = () => press('Groom');
const row = (id: string) => screen.getByRole('checkbox', { name: `select ${id}` });
const steps = () => within(screen.getByRole('list', { name: /steps$/ })).getAllByRole('listitem').map((li) => li.textContent);

/** Two clicks before React re-renders, which is what reaches `useAction`'s ref guard; `userEvent.click` awaits between them. */
function doubleClick(el: HTMLElement): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('the switch', () => {
  it('reads Execute and Groom, and opens on Execute when no run is live', async () => {
    stub();
    await renderSheet();
    const group = screen.getByRole('group', { name: 'what the session does' });
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['Execute', 'Groom']);
    expect(within(group).getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-pressed', 'true');
    expect(steps()).toEqual(['1 · items', '2 · order', '3 · modes']);
  });

  it('shows two steps on Groom', async () => {
    stub();
    await renderSheet();
    await toGroom();
    expect(steps()).toEqual(['1 · items', '2 · modes']);
  });

  it('opens on Groom with Execute disabled and its reason drawn, when a run is live', async () => {
    stub();
    await renderSheet({ executeBlock: 'an orchestrator run is live for this project' });
    expect(screen.getByRole('button', { name: 'Groom' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Execute' })).toBeDisabled();
    expect(screen.getByText(/an orchestrator run is live for this project/)).toBeInTheDocument();
    expect(row('bug-1')).toBeChecked();
  });

  it('says why in place of the list while a run is starting', async () => {
    stub();
    const reason = 'an orchestrator run is starting for this project';
    await renderSheet({ executeBlock: reason, starting: true, groomBlockFor: () => reason });
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText(/an orchestrator run is starting, and until it has, every item of this project is held/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'next' })).toBeDisabled();
  });

  it('keeps each side’s own selection and step', async () => {
    stub();
    await renderSheet({ items: [...FEW, item('task-9', 'tasks', { groomed: true })] });
    await userEvent.click(row('task-9'));
    await toGroom();
    await userEvent.click(row('idea-1'));
    await press('Execute');
    expect(row('task-9')).not.toBeChecked();
    await toGroom();
    expect(row('idea-1')).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: 'select task-9' })).not.toBeInTheDocument();
  });

  it('cannot start an execute run once one is live, on a sheet that was already open', async () => {
    stub();
    const { rerender } = await renderSheet({ items: [item('task-9', 'tasks', { groomed: true })] });
    await press('next');
    await press('next');
    expect(screen.getByRole('button', { name: 'start' })).toBeEnabled();
    rerender({ executeBlock: 'an orchestrator run is live for this project' });
    expect(screen.getByRole('button', { name: 'start' })).toBeDisabled();
    expect(screen.getByText(/an orchestrator run is live for this project/)).toBeInTheDocument();
  });
});

describe('the items step', () => {
  it('opens with bugs, refactors and tasks ticked, ideas not, and says how many', async () => {
    stub();
    await renderSheet({ items: MOCK_LIST });
    await toGroom();
    expect(screen.getByText('11 of 28 selected · 1 session')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Refactors 11' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Ideas 17' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Bugs 0' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Tasks 0' })).toBeDisabled();
  });

  it('ticks and clears a whole section from its box', async () => {
    stub();
    await renderSheet({ items: MOCK_LIST });
    await toGroom();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ideas 17' }));
    expect(screen.getByText('28 of 28 selected · 1 session')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Refactors 11' }));
    expect(screen.getByText('17 of 28 selected · 1 session')).toBeInTheDocument();
  });

  it('refuses next with nothing selected', async () => {
    stub();
    await renderSheet();
    await toGroom();
    await userEvent.click(row('bug-1'));
    expect(screen.getByRole('button', { name: 'next' })).toBeEnabled();
    await userEvent.click(row('ref-1'));
    expect(screen.getByRole('button', { name: 'next' })).toBeDisabled();
  });

  it('warns at nine items and not at eight', async () => {
    stub();
    await renderSheet({ items: many('refactors', 'ref', 9) });
    await toGroom();
    expect(screen.getByText(WARNING)).toBeInTheDocument();
    await userEvent.click(row('ref-1'));
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('keeps a blocked item in the list, disabled, unticked and described by its reason', async () => {
    stub();
    await renderSheet({ groomBlockFor: (i) => (i.id === 'ref-1' ? 'a session is grooming this item' : null) });
    await toGroom();
    expect(row('ref-1')).toBeDisabled();
    expect(row('ref-1')).not.toBeChecked();
    expect(row('ref-1')).toHaveAccessibleDescription('a session is grooming this item');
    expect(screen.getByText('1 of 2 selected · 1 session')).toBeInTheDocument();
  });

  it('says so when the project has nothing to groom', async () => {
    stub();
    await renderSheet({ items: [item('bug-1', 'bugs', { groomed: true })] });
    await toGroom();
    expect(screen.getByText('nothing on this project’s board is waiting for a groom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'next' })).toBeDisabled();
  });

  it('says the same when everything left to groom is archived', async () => {
    stub();
    await renderSheet({ isArchived: () => true });
    await toGroom();
    expect(screen.getByText('nothing on this project’s board is waiting for a groom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'next' })).toBeDisabled();
  });

  it('keeps the count and the footer outside the list, however long it is', async () => {
    stub();
    const long = 'x'.repeat(120);
    await renderSheet({ items: MOCK_LIST.map((i, n) => (n === 0 ? { ...i, title: long } : i)) });
    await toGroom();
    const list = screen.getByTestId('groom-queue');
    expect(within(list).getAllByRole('checkbox')).toHaveLength(28);
    expect(within(list).getByText(long)).toBeInTheDocument();
    expect(list).not.toContainElement(screen.getByText('11 of 28 selected · 1 session'));
    expect(list).not.toContainElement(screen.getByRole('button', { name: 'next' }));
    expect(screen.getByText('11 of 28 selected · 1 session').closest('.groom-pinned')).not.toBeNull();
  });
});

describe('the modes step', () => {
  async function toModes(props: SheetProps = {}) {
    const sheet = await renderSheet(props);
    await toGroom();
    await press('next');
    return sheet;
  }

  it('offers model, effort, permission mode and remote control, and none of a single launch’s other fields', async () => {
    stub();
    await toModes();
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Effort' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Permission mode' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'remote control' })).toBeChecked();
    expect(screen.queryByText(/finish/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/desktop/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Run on' })).not.toBeInTheDocument();
  });

  it('names the picked machine in the request and on the button', async () => {
    const calls = stub(STARTED, { ...homeOnly(), machines: [homeOffer(), proOffer()] });
    await toModes();
    await userEvent.click(await screen.findByRole('button', { name: /^Pro/ }));
    await press('Start on Pro');
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ machine: 'Pro' });
  });

  it('sends exactly the selected ids in the order shown, once for a double click, then closes and refreshes', async () => {
    const calls = stub();
    const { onClose, refresh } = await toModes();
    doubleClick(screen.getByRole('button', { name: 'start' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/agents/dispatch-groom');
    expect(calls[0].body).toMatchObject({ project: '/abs/alpha', ids: ['bug-1', 'ref-1'], permissionMode: 'acceptEdits', remoteControl: true });
    expect(calls[0].body).not.toHaveProperty('machine');
  });

  it('leaves out an item that became blocked on the way, instead of failing the whole start', async () => {
    const calls = stub();
    const { rerender, onClose } = await toModes();
    rerender({ groomBlockFor: (i) => (i.id === 'bug-1' ? 'taken' : null) });
    await press('start');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls[0].body).toMatchObject({ ids: ['ref-1'] });
  });

  it('refuses to start once nothing selected is left', async () => {
    stub();
    const { rerender } = await toModes();
    rerender({ groomBlockFor: () => 'taken' });
    expect(screen.getByRole('button', { name: 'start' })).toBeDisabled();
  });

  it('lists every refused item with its reason and stays open', async () => {
    stub({
      ok: false,
      status: 409,
      body: {
        error: '2 of 2 items cannot be groomed, so nothing was started',
        refused: [
          { id: 'bug-1', reason: 'already groomed' },
          { id: 'ref-1', reason: 'a session is on it' }
        ]
      }
    });
    const { onClose } = await toModes();
    await press('start');
    expect(await screen.findByText('2 of 2 items cannot be groomed, so nothing was started')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'refused items' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['bug-1 — already groomed', 'ref-1 — a session is on it']);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the server’s own sentence on a 502, with no list, and stays open', async () => {
    stub({ ok: false, status: 502, body: { error: 'the dashboard did not answer' } });
    const { onClose } = await toModes();
    await press('start');
    expect(await screen.findByText('the dashboard did not answer')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'refused items' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape', async () => {
    stub();
    const { onClose } = await toModes();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

/** jsdom lays nothing out, so what a long title and a long list do on screen is pinned as the declarations that decide it. */
describe('groom sheet stylesheet rules', () => {
  const css = readStyles();

  it('wraps a title anywhere and lets it shrink, so it never widens its row', () => {
    const title = ruleBlock(css, '.groom-queue .run-drawer-item-title') as string;
    expect(title).toMatch(/overflow-wrap\s*:\s*anywhere/);
    expect(title).toMatch(/min-width\s*:\s*0/);
  });

  it('pins the section boxes and the count to the top of the scrolling body', () => {
    const pinned = ruleBlock(css, '.groom-pinned') as string;
    expect(pinned).toMatch(/position\s*:\s*sticky/);
    expect(pinned).toMatch(/background\s*:\s*var\(--strip\)/);
  });
});
