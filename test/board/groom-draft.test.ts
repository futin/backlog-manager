import {
  GROOM_WARNING,
  groomRows,
  groomWarning,
  openingSelection,
  sectionTicks,
  selectedIds,
  toggleRow,
  toggleSection,
  type GroomRow
} from '../../client/src/lib/groom-draft';
import type { BacklogItem, Section } from '../../shared/types';

/**
 * groom-draft.test.ts — the Groom side's derivations (`client/src/lib/groom-draft.ts`), without a DOM: which items it lists, what it opens with, and what a
 * section box says. The rule under most of these cases is one: a tick is only ever a person's, so a new item is never swept in, and a blocked one never sent.
 */
function item(id: string, section: Section, over: Partial<BacklogItem> = {}): BacklogItem {
  return {
    id,
    title: `title of ${id}`,
    created: '2026-12-01',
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

const free = (): null => null;
/** Nothing has aged off the Board. */
const none = (): boolean => false;
const ids = (rows: GroomRow[]): string[] => rows.map((row) => row.item.id);
const tick = (rows: GroomRow[], selected: string[], section: Section) => sectionTicks(rows, selected).find((s) => s.section === section);

const MIXED = [item('task-1', 'tasks'), item('idea-1', 'ideas'), item('ref-1', 'refactors'), item('bug-1', 'bugs'), item('ref-2', 'refactors')];

describe('groomRows', () => {
  it('lists every open item whose next step is a groom, section by section, each section in the order the board gave', () => {
    expect(ids(groomRows(MIXED, free, none))).toEqual(['bug-1', 'ref-1', 'ref-2', 'idea-1', 'task-1']);
  });

  it('leaves out a groomed item, a closed one and an out-of-scope one', () => {
    const rows = groomRows(
      [
        item('bug-1', 'bugs', { groomed: true }),
        item('task-1', 'tasks', { groomed: true }),
        item('ref-1', 'refactors', { status: 'done' }),
        item('oos-1', 'out-of-scope', { status: 'open' }),
        item('bug-2', 'bugs')
      ],
      free,
      none
    );
    expect(ids(rows)).toEqual(['bug-2']);
  });

  it('keeps a blocked item, with its reason', () => {
    const rows = groomRows(MIXED, (i) => (i.id === 'ref-1' ? 'somebody is on it' : null), none);
    expect(rows.find((row) => row.item.id === 'ref-1')?.block).toBe('somebody is on it');
    expect(rows.filter((row) => row.block === null)).toHaveLength(4);
  });

  it('leaves out an archived item, a blocked one too, so neither its section count nor the opening ticks have it', () => {
    const rows = groomRows(MIXED, (i) => (i.id === 'ref-2' ? 'taken' : null), (i) => i.id === 'ref-1' || i.id === 'ref-2');
    expect(ids(rows)).toEqual(['bug-1', 'idea-1', 'task-1']);
    expect(openingSelection(rows)).toEqual(['bug-1', 'task-1']);
    expect(tick(rows, [], 'refactors')).toMatchObject({ total: 0, disabled: true });
  });

  it('drops a ticked item that is archived while the sheet is open from what Start sends', () => {
    expect(selectedIds(groomRows(MIXED, free, (i) => i.id === 'ref-1'), ['bug-1', 'ref-1'])).toEqual(['bug-1']);
  });
});

describe('the opening selection', () => {
  it('is every eligible bug, refactor and task, and no idea', () => {
    expect(openingSelection(groomRows(MIXED, free, none))).toEqual(['bug-1', 'ref-1', 'ref-2', 'task-1']);
  });

  it('holds no blocked row', () => {
    expect(openingSelection(groomRows(MIXED, (i) => (i.id === 'ref-1' ? 'taken' : null), none))).toEqual(['bug-1', 'ref-2', 'task-1']);
  });
});

describe('section boxes', () => {
  const rows = groomRows(MIXED, free, none);

  it('come in the order Bugs, Refactors, Ideas, Tasks, each with its count of eligible items', () => {
    expect(sectionTicks(rows, []).map(({ label, total }) => [label, total])).toEqual([
      ['Bugs', 1],
      ['Refactors', 2],
      ['Ideas', 1],
      ['Tasks', 1]
    ]);
  });

  it('are ticked only while every eligible row of the section is selected', () => {
    expect(tick(rows, ['ref-1', 'ref-2'], 'refactors')?.ticked).toBe(true);
    expect(tick(rows, ['ref-1'], 'refactors')?.ticked).toBe(false);
  });

  it('do not wait for a blocked row, and do not count it', () => {
    const held = groomRows(MIXED, (i) => (i.id === 'ref-2' ? 'taken' : null), none);
    expect(tick(held, ['ref-1'], 'refactors')).toMatchObject({ ticked: true, total: 1, disabled: false });
  });

  it('are disabled and unticked with nothing eligible, blocked rows or none at all', () => {
    const held = groomRows(MIXED, (i) => (i.section === 'refactors' ? 'taken' : null), none);
    expect(tick(held, ['ref-1', 'ref-2'], 'refactors')).toMatchObject({ ticked: false, total: 0, disabled: true });
    expect(tick([], [], 'bugs')).toMatchObject({ ticked: false, total: 0, disabled: true });
  });

  it('select the whole section on a tick and clear it on an untick, leaving the other sections as they were', () => {
    const all = toggleSection(rows, ['bug-1', 'ref-1'], 'refactors');
    expect(selectedIds(rows, all)).toEqual(['bug-1', 'ref-1', 'ref-2']);
    expect(selectedIds(rows, toggleSection(rows, all, 'refactors'))).toEqual(['bug-1']);
  });
});

describe('what is selected', () => {
  const rows = groomRows(MIXED, free, none);

  it('reads in the order the rows are drawn, not the order they were ticked', () => {
    expect(selectedIds(rows, toggleRow(toggleRow([], 'task-1'), 'bug-1'))).toEqual(['bug-1', 'task-1']);
  });

  it('loses a row on a second press', () => {
    expect(selectedIds(rows, toggleRow(['bug-1', 'ref-1'], 'bug-1'))).toEqual(['ref-1']);
  });

  it('drops an item that became blocked while the sheet was open', () => {
    const later = groomRows(MIXED, (i) => (i.id === 'ref-1' ? 'taken' : null), none);
    expect(selectedIds(later, ['bug-1', 'ref-1'])).toEqual(['bug-1']);
  });

  it('drops an item that was groomed while the sheet was open', () => {
    const later = groomRows(
      MIXED.map((i) => (i.id === 'bug-1' ? { ...i, groomed: true } : i)),
      free,
      none
    );
    expect(selectedIds(later, ['bug-1', 'ref-1'])).toEqual(['ref-1']);
  });

  it('never takes in an item filed meanwhile, also when its section box was ticked', () => {
    const picked = toggleSection(rows, [], 'refactors');
    const later = groomRows([...MIXED, item('ref-3', 'refactors')], free, none);
    expect(ids(later)).toContain('ref-3');
    expect(selectedIds(later, picked)).toEqual(['ref-1', 'ref-2']);
    expect(tick(later, picked, 'refactors')).toMatchObject({ ticked: false, total: 3 });
  });
});

describe('the size warning', () => {
  it('is silent at eight and speaks at nine', () => {
    expect(groomWarning(8)).toBeNull();
    expect(groomWarning(9)).toBe(GROOM_WARNING);
    expect(GROOM_WARNING).toBe('More than 8 items in one session: later plans tend to get thinner.');
  });
});
