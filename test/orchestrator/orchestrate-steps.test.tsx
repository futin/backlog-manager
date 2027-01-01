/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';

import { ItemsStep } from '../../client/src/components/board/orchestrate/ItemsStep';
import { ModesStep } from '../../client/src/components/board/orchestrate/ModesStep';
import { OrderStep } from '../../client/src/components/board/orchestrate/OrderStep';
import type { OrchestrateDraft } from '../../client/src/hooks/useOrchestrateDraft';
import type { RunOnState } from '../../client/src/hooks/useRunOn';
import { EFFORT_OPTIONS, MODEL_OPTIONS } from '../../client/src/lib/agents';
import { mergeModeOptionLabels } from '../../client/src/lib/merge-mode';
import {
  ALL_IN_PROGRESS,
  ALL_ON_HOLD,
  arrangeOrder,
  orchestrateQueue,
  resolveSelection,
  selectionRefusal,
  splitByPoints,
  splitHeld,
  splitInProgress,
  uncommittedFates
} from '../../client/src/lib/orchestrate-draft';
import { HOLD_REASON } from '../../shared/agent';
import { daysAgoDate, daysAgoStamp } from '../helpers/dates';
import type { BacklogItem, ItemHold, Points, UncommittedItems } from '../../shared/types';

/**
 * #306 — each Orchestrate step rendered ALONE, from a hand-built `OrchestrateDraft`: the capability the split exists to buy. No `SettingsProvider`, no fetch
 * stub — a step that still needed either would fail here, which is the point. The sheet as a whole, walked step to step, stays
 * `test/orchestrator/orchestrator-start-ui.test.tsx`'s.
 */

function item(over: Partial<BacklogItem>): BacklogItem {
  return {
    id: 'task-1',
    title: 'a task',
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
    section: 'tasks',
    status: 'open',
    project: 'alpha',
    projectPath: '/abs/alpha',
    groomed: true,
    path: '/abs/alpha/backlog/tasks/open/task-1.md',
    source: 'files',
    url: null,
    assignee: null,
    untyped: false,
    ...over
  };
}

const A = item({ id: 'task-a', title: 'first', path: '/abs/alpha/backlog/tasks/open/task-a.md' });
const B = item({ id: 'task-b', title: 'second', path: '/abs/alpha/backlog/tasks/open/task-b.md' });

/** The story-points fixture: `#1` 3, `#2` 5, `#3` 2, `#4` 8, `#5` 13 and `#6` not scored, in queue order. */
const scored = (n: number, points?: Points): BacklogItem =>
  item({ id: `#${n}`, title: `item ${n}`, path: `gh:futin/alpha#${n}`, ...(points === undefined ? {} : { points }) });
const SIX = [scored(1, 3), scored(2, 5), scored(3, 2), scored(4, 8), scored(5, 13), scored(6)];

/** Being worked on by a session: a files stamp, which blocks at any age. */
const held = (over: Partial<BacklogItem>): BacklogItem => item({ started: daysAgoStamp(0), phase: 'execute', ...over });
const HELD_B = held({ id: 'task-b', title: 'second', path: B.path });

const homeRunOn: RunOnState = {
  offers: null,
  machine: 'home',
  pick: () => {},
  remote: false,
  label: null,
  linkBase: null,
  lock: { prOnly: false, models: [], efforts: [] },
  ceiling: 'acceptEdits',
  model: '',
  setModel: () => {},
  effort: '',
  setEffort: () => {},
  modelOptions: MODEL_OPTIONS,
  effortOptions: EFFORT_OPTIONS,
  request: {},
  blocked: false,
  loading: false,
  note: null
};

/**
 * A draft built the way the hook builds one — through the same lib derivations — from a handful of inputs, so a fixture cannot describe a state the hook
 * could never produce. Every action is an inert `jest.fn()` the case can assert on.
 */
function makeDraft(
  over: Partial<OrchestrateDraft> & {
    items?: BacklogItem[];
    uncommitted?: UncommittedItems | null;
    order?: string[] | null;
    maxPoints?: Points | null;
    selected?: Set<string> | null;
  } = {}
): OrchestrateDraft {
  const { items = [A, B], uncommitted = null, order = null, maxPoints = null, selected = null, ...rest } = over;
  const rows = orchestrateQueue(items);
  const { free, inProgress } = splitInProgress(rows, Date.now());
  const { queue, held: onHold } = splitHeld(free);
  const queueIds = rows.map(({ item: i }) => i.id);
  const { visible } = splitByPoints(queue, maxPoints);
  const selection = resolveSelection(
    visible.map(({ item: i }) => i.id),
    selected,
    splitByPoints([...inProgress, ...onHold], maxPoints).visible.map(({ item: i }) => i.id)
  );
  const fates = uncommittedFates(visible, uncommitted);
  const refusal = selectionRefusal(queue.length, visible.length, selection.selectedIds.length, maxPoints, inProgress.length, onHold.length);
  return {
    project: '/abs/alpha',
    allowedModes: ['plan', 'acceptEdits'],
    mode: 'acceptEdits',
    setMode: jest.fn(),
    runOn: homeRunOn,
    prOffered: true,
    mergeMode: 'merge',
    setMergeMode: jest.fn(),
    mergeModeLabels: mergeModeOptionLabels('main'),
    questionMode: 'park',
    setQuestionMode: jest.fn(),
    fixLoopLimit: 2,
    setFixLoopLimit: jest.fn(),
    base: 'main',
    setBase: jest.fn(),
    branches: ['main'],
    mergeCoverage: null,
    queue,
    queueIds,
    inProgress: inProgress.length,
    maxPoints,
    setMaxPoints: jest.fn(),
    visible,
    listed: rows.filter((row) => onHold.includes(row) || visible.includes(row)),
    refusal,
    emptySelection: refusal !== null,
    ...selection,
    ...fates,
    uncommittedSelected: fates.uncommittedIds.filter(selection.isSelected),
    order,
    arranged: arrangeOrder(order, selection.selectedIds),
    byId: new Map(queue.map(({ item: i }) => [i.id, i])),
    toggle: jest.fn(),
    selectAll: jest.fn(),
    selectNone: jest.fn(),
    deselectUncommitted: jest.fn(),
    move: jest.fn(),
    resetOrder: jest.fn(),
    busy: false,
    error: null,
    start: jest.fn(),
    review: null,
    setReview: jest.fn(),
    reviewLimitInvalid: false,
    setReviewLimitInvalid: jest.fn(),
    ...rest
  };
}

describe('ItemsStep', () => {
  it('renders the queue and the uncommitted note, and a checkbox calls toggle with its row’s id', () => {
    const draft = makeDraft({ uncommitted: { paths: [B.path], absent: [B.path], known: true } });
    render(<ItemsStep draft={draft} />);
    expect(screen.getByTestId('orchestrate-step-items')).toBeInTheDocument();
    expect(within(screen.getByTestId('orchestrate-queue')).getAllByRole('checkbox')).toHaveLength(2);
    expect(screen.getByTestId('orchestrate-uncommitted-note')).toHaveTextContent('1 is missing from main altogether');
    fireEvent.click(screen.getByRole('checkbox', { name: 'select task-b' }));
    expect(draft.toggle).toHaveBeenCalledWith('task-b');
  });

  it('draws no uncommitted note without an answer', () => {
    render(<ItemsStep draft={makeDraft({ uncommitted: null })} />);
    expect(screen.queryByTestId('orchestrate-uncommitted-note')).not.toBeInTheDocument();
  });

  const picker = () => screen.queryByRole('combobox', { name: 'max points' }) as HTMLSelectElement | null;
  const boxes = () => within(screen.getByTestId('orchestrate-queue')).getAllByRole('checkbox');

  it('offers any and the whole scale as max points, and hands the pick on', () => {
    const draft = makeDraft({ items: SIX });
    render(<ItemsStep draft={draft} />);
    expect(Array.from(picker()!.options).map((o) => o.textContent)).toEqual(['any', '1', '2', '3', '5', '8', '13']);
    expect(picker()).toHaveDisplayValue('any');
    fireEvent.change(picker()!, { target: { value: '5' } });
    expect(draft.setMaxPoints).toHaveBeenLastCalledWith(5);
    fireEvent.change(picker()!, { target: { value: 'any' } });
    expect(draft.setMaxPoints).toHaveBeenLastCalledWith(null);
  });

  it('draws no max points over an empty queue, unless a limit is there to lift', () => {
    const { unmount } = render(<ItemsStep draft={makeDraft({ items: [] })} />);
    expect(picker()).toBeNull();
    unmount();
    render(<ItemsStep draft={makeDraft({ items: [], maxPoints: 5 })} />);
    expect(picker()).toHaveDisplayValue('5');
    expect(screen.getAllByText('nothing groomed and open in this project')).toHaveLength(1);
  });

  it('draws every row’s points, or a dash, with a name a screen reader can read', () => {
    render(<ItemsStep draft={makeDraft({ items: [scored(1, 3), scored(2, 1), scored(3)] })} />);
    expect(screen.getByLabelText('3 points')).toHaveTextContent(/^3$/);
    expect(screen.getByLabelText('1 point')).toHaveTextContent(/^1$/);
    expect(screen.getByLabelText('not scored')).toHaveTextContent(/^—$/);
  });

  it('counts the visible rows, sums the ticked ones and says what is hidden', () => {
    render(<ItemsStep draft={makeDraft({ items: SIX, maxPoints: 5, selected: new Set(['#1', '#2', '#4', '#5', '#6']) })} />);
    expect(screen.getByText('2 of 3 selected · 8 points')).toBeInTheDocument();
    expect(screen.getByText('3 hidden: 2 above 5, 1 not scored')).toBeInTheDocument();
    expect(boxes()).toHaveLength(3);
  });

  it('says only the selected items run under a limit, even with every visible row ticked', () => {
    const { unmount } = render(<ItemsStep draft={makeDraft({ items: SIX })} />);
    expect(screen.queryByText(/only the/)).not.toBeInTheDocument();
    unmount();
    render(<ItemsStep draft={makeDraft({ items: SIX, maxPoints: 5 })} />);
    expect(screen.getByText(/only the 3 selected items will run\./)).toBeInTheDocument();
  });

  it('enables select all for an unticked visible row, and not for a hidden one', () => {
    const { unmount } = render(<ItemsStep draft={makeDraft({ items: SIX, maxPoints: 5, selected: new Set(['#1', '#3', '#4']) })} />);
    expect(screen.getByRole('button', { name: 'select all' })).toBeEnabled();
    unmount();
    render(<ItemsStep draft={makeDraft({ items: SIX, maxPoints: 5, selected: new Set(['#1', '#2', '#3']) })} />);
    expect(screen.getByRole('button', { name: 'select all' })).toBeDisabled();
  });

  it('asks for one item, without offering the whole queue, when no visible row is ticked', () => {
    render(<ItemsStep draft={makeDraft({ items: SIX, maxPoints: 5, selected: new Set(['#4']) })} />);
    expect(screen.getByText('pick at least one item.')).toBeInTheDocument();
  });

  it('leaves out an item in progress and says so, with no limit set', () => {
    render(<ItemsStep draft={makeDraft({ items: [A, HELD_B] })} />);
    expect(boxes()).toHaveLength(1);
    expect(screen.queryByRole('checkbox', { name: 'select task-b' })).not.toBeInTheDocument();
    expect(screen.getByText('1 hidden: 1 in progress')).toBeInTheDocument();
  });

  it('counts an item both in progress and hidden by the limit once, as in progress', () => {
    const items = [scored(1, 3), held({ ...scored(4, 8), started: daysAgoStamp(0) }), held({ ...scored(6), started: daysAgoStamp(0) }), scored(5, 13)];
    render(<ItemsStep draft={makeDraft({ items, maxPoints: 5 })} />);
    expect(screen.getByText('3 hidden: 2 in progress, 1 above 5')).toBeInTheDocument();
  });

  it.each([null, 5] as (Points | null)[])('says once that everything is being worked on, under a limit of %s', (maxPoints) => {
    render(<ItemsStep draft={makeDraft({ items: [held({ id: 'task-a', path: A.path }), HELD_B], maxPoints })} />);
    expect(screen.getAllByText(ALL_IN_PROGRESS)).toHaveLength(1);
    expect(screen.queryByText('nothing groomed and open in this project')).not.toBeInTheDocument();
    expect(screen.queryByText(/hidden:/)).not.toBeInTheDocument();
  });

  describe('an item on hold', () => {
    const HOLD: ItemHold = { kind: 'parked', at: daysAgoStamp(1), commentId: 9001, run: 'run-1' };
    const onHold = (n: number, points: Points): BacklogItem => ({ ...scored(n, points), hold: HOLD });
    const FOUR = [scored(1, 2), onHold(2, 3), scored(3, 8), scored(4, 1)];
    const box = (id: string) => screen.getByRole('checkbox', { name: `select ${id}` });

    it('is listed in its place, cannot be ticked, and says why on the row and to a screen reader', () => {
      render(<ItemsStep draft={makeDraft({ items: FOUR })} />);
      expect(boxes().map((b) => b.getAttribute('aria-label'))).toEqual(['select #1', 'select #2', 'select #3', 'select #4']);
      expect(box('#2')).toBeDisabled();
      expect(box('#2')).not.toBeChecked();
      expect(box('#2')).toHaveAccessibleDescription(HOLD_REASON);
      expect(screen.getAllByText(HOLD_REASON)).toHaveLength(1);
      // In the title's own column: beside the row's head it began under the checkbox instead of under the title it is about.
      expect(screen.getByText(HOLD_REASON).closest('.run-drawer-item-title')).toHaveTextContent(/^item 2/);
      for (const id of ['#1', '#3', '#4']) {
        expect(box(id)).toBeEnabled();
        expect(box(id)).toBeChecked();
        expect(box(id)).not.toHaveAttribute('aria-describedby');
      }
      expect(screen.getByText('3 of 3 selected · 11 points')).toBeInTheDocument();
      expect(screen.queryByText(/hidden:/)).not.toBeInTheDocument();
    });

    it('stays listed under a limit, and out of the counts', () => {
      render(<ItemsStep draft={makeDraft({ items: FOUR, maxPoints: 5 })} />);
      expect(box('#2')).toBeInTheDocument();
      expect(screen.getByText('2 of 2 selected · 3 points')).toBeInTheDocument();
      expect(screen.getByText('1 hidden: 1 above 5')).toBeInTheDocument();
    });

    it.each([null, 5] as (Points | null)[])('is shown with the refusal when nothing else is left, under a limit of %s', (maxPoints) => {
      render(<ItemsStep draft={makeDraft({ items: [onHold(2, 3)], maxPoints })} />);
      expect(box('#2')).toBeDisabled();
      expect(screen.getAllByText(ALL_ON_HOLD)).toHaveLength(1);
      expect(screen.queryByText('nothing groomed and open in this project')).not.toBeInTheDocument();
    });

    it('is still listed beside an item in progress, and the refusal is the hold’s', () => {
      render(<ItemsStep draft={makeDraft({ items: [onHold(2, 3), held({ ...scored(5, 1), started: daysAgoStamp(0) })] })} />);
      expect(boxes()).toHaveLength(1);
      expect(screen.getByText('1 hidden: 1 in progress')).toBeInTheDocument();
      expect(screen.getByText(ALL_ON_HOLD)).toBeInTheDocument();
      expect(screen.queryByText(ALL_IN_PROGRESS)).not.toBeInTheDocument();
    });
  });

  it('lists no ungroomed item, nor counts it as hidden, and does not blame a session for a queue that is only ungroomed', () => {
    const ungroomed = item({ id: 'task-b', title: 'second', path: B.path, groomed: false });
    const { unmount } = render(<ItemsStep draft={makeDraft({ items: [A, ungroomed] })} />);
    expect(boxes().map((b) => b.getAttribute('aria-label'))).toEqual(['select task-a']);
    expect(screen.getByText(/^1 of 1 selected/)).toBeInTheDocument();
    expect(screen.queryByText(/hidden:/)).not.toBeInTheDocument();
    unmount();
    // Being groomed right now: still nothing a run could take, and "already being worked on" is a sentence about groomed items.
    render(<ItemsStep draft={makeDraft({ items: [{ ...ungroomed, started: daysAgoStamp(0), phase: 'groom' }] })} />);
    expect(screen.getByText('nothing groomed and open in this project')).toBeInTheDocument();
    expect(screen.queryByText(ALL_IN_PROGRESS)).not.toBeInTheDocument();
  });

  it('still says nothing is groomed and open when there is nothing at all', () => {
    render(<ItemsStep draft={makeDraft({ items: [] })} />);
    expect(screen.getAllByText('nothing groomed and open in this project')).toHaveLength(1);
    expect(screen.queryByText(ALL_IN_PROGRESS)).not.toBeInTheDocument();
  });
});

describe('OrderStep', () => {
  it('draws the arranged rows in order, moves one, and disables the two moves off the ends', () => {
    const draft = makeDraft();
    render(<OrderStep draft={draft} />);
    const rows = screen.getAllByTestId('orchestrate-order-row');
    expect(rows.map((r) => r.getAttribute('data-id'))).toEqual(['task-a', 'task-b']);
    fireEvent.click(screen.getByRole('button', { name: 'move task-b up' }));
    expect(draft.move).toHaveBeenCalledWith(1, -1);
    expect(screen.getByRole('button', { name: 'move task-a up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'move task-b down' })).toBeDisabled();
  });

  const note = () => screen.getByTestId('orchestrate-step-order').querySelector('.sheet-note')?.textContent;

  it('says what an order costs under "any"', () => {
    render(<OrderStep draft={makeDraft({ items: SIX })} />);
    expect(note()).toBe(
      'arranging the queue pins this run to these items — anything groomed after now will not join it. Reset to leave the run draining whatever the gate finds.'
    );
  });

  // Reset cannot leave the run draining whatever the gate finds while a limit is set: the limit sends the ids by itself.
  it('says the limit already pins the run, and what reset is left to do', () => {
    render(<OrderStep draft={makeDraft({ items: SIX, maxPoints: 5 })} />);
    expect(note()).toBe("the points limit already pins this run to these items. Reset only restores the queue's own order.");
    expect(screen.getAllByTestId('orchestrate-order-row').map((r) => r.getAttribute('data-id'))).toEqual(['#1', '#2', '#3']);
  });

  // The queue is polled, so it can empty while this step is open; the run is then refused, and must not be described as one that will drain.
  it('gives the refusal, not a promise to drain, when a limit leaves nothing to arrange', () => {
    render(<OrderStep draft={makeDraft({ items: [scored(4, 8)], maxPoints: 5 })} />);
    expect(screen.queryByText(/will drain whatever the gate finds/)).not.toBeInTheDocument();
    expect(screen.getByText('nothing in this queue is scored 5 or below. Raise the limit, or pick any.')).toBeInTheDocument();
  });

  // Start is refused in both states, so a promise that the run will drain would be false under "any" too.
  it('gives the refusal under "any" too: everything in progress, or nothing ticked', () => {
    const { unmount } = render(<OrderStep draft={makeDraft({ items: [HELD_B] })} />);
    expect(screen.getByText(ALL_IN_PROGRESS)).toBeInTheDocument();
    expect(screen.queryByText(/will drain whatever the gate finds/)).not.toBeInTheDocument();
    unmount();
    render(<OrderStep draft={makeDraft({ selected: new Set() })} />);
    expect(screen.getByText('pick at least one item, or select all to drain the queue.')).toBeInTheDocument();
    expect(screen.queryByText(/will drain whatever the gate finds/)).not.toBeInTheDocument();
  });

  // A tracker item can carry `runnerFix`, a files item never does: one note has to be true of both, so it gives no reason that holds for only one of them.
  it('draws one runner-fix note for a marked tracker item and for files items, and claims no file behind it', () => {
    const runnerFixNote = () => {
      const notes = [...screen.getByTestId('orchestrate-step-order').querySelectorAll('.sheet-note')].filter((n) => n.textContent?.includes('runner-fix'));
      expect(notes).toHaveLength(1);
      return notes[0].textContent;
    };
    const { unmount } = render(<OrderStep draft={makeDraft({ items: [{ ...scored(1, 3), source: 'github', runnerFix: true }, scored(2, 5)] })} />);
    const tracker = runnerFixNote();
    unmount();
    render(<OrderStep draft={makeDraft()} />);
    expect(runnerFixNote()).toBe(tracker);
    expect(tracker).toContain('hoisted to the front, above this order');
    expect(tracker).not.toMatch(/cannot tell|copy on disk|runner-fix:/);
  });

  it('says nothing is groomed over a queue with nothing in it at all', () => {
    render(<OrderStep draft={makeDraft({ items: [] })} />);
    expect(screen.getByText('nothing groomed and open in this project')).toBeInTheDocument();
  });
});

describe('ModesStep', () => {
  const mergeOptions = (): string[] =>
    Array.from((screen.getByRole('combobox', { name: 'Merge mode' }) as HTMLSelectElement).options).map((o) => o.value);

  it('offers pr only when the draft says the source can run it', () => {
    const { unmount } = render(<ModesStep draft={makeDraft({ prOffered: false })} />);
    expect(mergeOptions()).not.toContain('pr');
    unmount();
    render(<ModesStep draft={makeDraft({ prOffered: true })} />);
    expect(mergeOptions()).toContain('pr');
  });

  it('draws the setup hint for an uncovered merge run, and not under branch mode', () => {
    const uncovered = { covered: false, source: null, missing: ['Bash(git merge --no-ff *)', 'Bash(git -C "/abs/alpha" merge --no-ff *)'], blocked: [], unread: [] };
    const { unmount } = render(<ModesStep draft={makeDraft({ mergeCoverage: uncovered, mergeMode: 'merge' })} />);
    expect(screen.getByText('/abs/alpha/.claude/settings.local.json')).toBeInTheDocument();
    expect(screen.getByText(/Bash\(git merge --no-ff \*\)/)).toBeInTheDocument();
    unmount();
    render(<ModesStep draft={makeDraft({ mergeCoverage: uncovered, mergeMode: 'branch' })} />);
    expect(screen.queryByText('/abs/alpha/.claude/settings.local.json')).not.toBeInTheDocument();
  });

  // #1027: pasting an allow rule does nothing under a deny or an ask rule, so the snippet would be the wrong thing to tell the reader.
  it('names the rules that stop git merge instead of the snippet, one of them or several', () => {
    const blocked = { covered: false, source: null, missing: ['Bash(git merge --no-ff *)'], blocked: ['Bash(git merge *)', 'Bash(git -C *)'], unread: [] };
    const { container, unmount } = render(<ModesStep draft={makeDraft({ mergeCoverage: blocked, mergeMode: 'merge' })} />);
    expect(container.querySelector('.orchestrate-merge-hint')).toHaveTextContent(
      'These rules in your settings stop git merge: Bash(git merge *), Bash(git -C *).'
    );
    expect(screen.queryByText('/abs/alpha/.claude/settings.local.json')).not.toBeInTheDocument();
    expect(container.querySelector('.orchestrate-merge-hint-json')).toBeNull();
    unmount();
    const branch = render(<ModesStep draft={makeDraft({ mergeCoverage: blocked, mergeMode: 'branch' })} />);
    expect(branch.container.querySelector('.orchestrate-merge-hint')).toBeNull();
  });

  // #1027: "covered" speaks for the files the server read. In the Docker stack it never sees the user's own, where a deny rule would stop every merge.
  it('names a settings file the server could not read, covered or not, and not under branch mode', () => {
    const file = '/home/me/.claude/settings.json';
    const covered = { covered: true, source: null, missing: [], blocked: [], unread: [file] };
    const { container, rerender } = render(<ModesStep draft={makeDraft({ mergeCoverage: covered, mergeMode: 'merge' })} />);
    expect(screen.getByText(file)).toBeInTheDocument();
    expect(container).toHaveTextContent(`The server could not read ${file}, so rules there are not counted here.`);
    expect(container.querySelector('.orchestrate-merge-hint')).toBeNull();
    rerender(<ModesStep draft={makeDraft({ mergeCoverage: { ...covered, covered: false, blocked: ['Bash(git merge *)'] }, mergeMode: 'pr' })} />);
    expect(screen.getByText(file)).toBeInTheDocument();
    expect(container.querySelector('.orchestrate-merge-hint')).toHaveTextContent('Bash(git merge *)');
    rerender(<ModesStep draft={makeDraft({ mergeCoverage: { ...covered, unread: [] }, mergeMode: 'merge' })} />);
    expect(container).not.toHaveTextContent('could not read');
    rerender(<ModesStep draft={makeDraft({ mergeCoverage: covered, mergeMode: 'branch' })} />);
    expect(container).not.toHaveTextContent('could not read');
  });

  it('steps the draft’s fix-loop limit', () => {
    const draft = makeDraft({ fixLoopLimit: 4 });
    render(<ModesStep draft={draft} />);
    expect(screen.getByLabelText('Fix loops per item')).toHaveTextContent(/^4$/);
    fireEvent.click(screen.getByRole('button', { name: 'Increase Fix loops per item' }));
    expect(draft.setFixLoopLimit).toHaveBeenCalledTimes(1);
    expect(draft.setFixLoopLimit).toHaveBeenCalledWith(5);
  });

  // Every other field here is a `<label>`, and a label passes a click on its words to the first control inside it. Around a stepper that control is `−`, so
  // reading the field's name with a finger would take a loop away.
  it('changes nothing when the words "Fix loops per item" are clicked', () => {
    const draft = makeDraft({ fixLoopLimit: 4 });
    render(<ModesStep draft={draft} />);
    fireEvent.click(screen.getByText('Fix loops per item'));
    expect(draft.setFixLoopLimit).not.toHaveBeenCalled();
  });

  // Step 1 is where a refusal is normally met, but the queue is polled: the last ticked item can be picked up by a session while this step is open, and a
  // `start` that greys out with no word looks broken.
  it('says why start is refused, and nothing when it is not', () => {
    const { unmount } = render(<ModesStep draft={makeDraft({ items: [HELD_B] })} />);
    expect(screen.getByText(ALL_IN_PROGRESS)).toBeInTheDocument();
    unmount();
    render(<ModesStep draft={makeDraft()} />);
    expect(screen.queryByText(ALL_IN_PROGRESS)).not.toBeInTheDocument();
    expect(screen.queryByText(/pick at least one item/)).not.toBeInTheDocument();
  });

  it('shows start’s error', () => {
    render(<ModesStep draft={makeDraft({ error: 'boom' })} />);
    expect(screen.getByText('boom')).toBeInTheDocument();
  });
});
