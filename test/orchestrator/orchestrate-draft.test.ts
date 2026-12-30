import {
  ALL_IN_PROGRESS,
  NOTHING_GROOMED,
  ALL_ON_HOLD,
  arrangeOrder,
  branchOptions,
  buildStartRequest,
  effectiveMergeMode,
  hiddenText,
  moveRow,
  orchestrateQueue,
  pointsSummary,
  resolveSelection,
  selectionRefusal,
  selectVisible,
  splitByPoints,
  splitHeld,
  splitInProgress,
  toggleSelected,
  uncommittedFates,
  withinPoints,
  withoutIds,
  type StartInputs
} from '../../client/src/lib/orchestrate-draft';
import { DEFAULT_REVIEW_CONFIG } from '../../shared/agent';
import { CLAIM_STALE_MS } from '../../shared/types';
import type { BacklogItem, ItemHold, ItemHolder, Points } from '../../shared/types';

/**
 * #306 — the Orchestrate sheet's derivations, out of its render body and into `lib/orchestrate-draft.ts`. Node env on purpose: the point of the move is that
 * none of these needs a DOM to be tested. The sheet-level behaviour they add up to stays pinned by `test/orchestrator/orchestrator-start-ui.test.tsx` and
 * `test/orchestrator/orchestrate-uncommitted.test.tsx`, unchanged.
 */

function item(over: Partial<BacklogItem>): BacklogItem {
  return {
    id: 'task-1',
    title: 'a task',
    created: '2026-10-01',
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

const ids = (s: Set<string>): string[] => [...s].sort();

describe('orchestrateQueue', () => {
  it('keeps groomed open bugs and tasks only, each with its action, in input order', () => {
    const rows = orchestrateQueue([
      item({ id: 'idea-1', section: 'ideas', groomed: null, path: '/i1' }),
      item({ id: 'ref-1', section: 'refactors', groomed: null, path: '/r1' }),
      item({ id: 'task-9', section: 'tasks', status: 'done', path: '/t9' }),
      item({ id: 'bug-1', section: 'bugs', groomed: false, path: '/b1' }),
      item({ id: 'bug-2', section: 'bugs', groomed: true, path: '/b2' }),
      item({ id: 'task-1', section: 'tasks', groomed: false, path: '/t1' }),
      item({ id: 'task-2', section: 'tasks', groomed: true, path: '/t2' })
    ]);
    expect(rows.map((r) => [r.item.id, r.action])).toEqual([
      ['bug-2', 'execute'],
      ['task-2', 'execute']
    ]);
  });
});

describe('splitInProgress', () => {
  const NOW = Date.parse('2026-12-27T12:00:00Z');
  const stamp = (ageMs: number): string => new Date(NOW - ageMs).toISOString();
  const split = (items: BacklogItem[]) => {
    const { free, inProgress } = splitInProgress(orchestrateQueue(items), NOW);
    return { free: free.map((r) => r.item.id), inProgress: inProgress.map((r) => r.item.id) };
  };
  /** A tracker item claimed two hours ago whose holder last beat `beatMs` ago: `started` is old on purpose, so only the heartbeat can make the claim live. */
  const claimed = (id: string, beatMs: number, over: Partial<ItemHolder> = {}): BacklogItem =>
    item({
      id,
      path: `gh:futin/alpha${id}`,
      source: 'github',
      started: stamp(2 * 60 * 60 * 1000),
      phase: 'execute',
      holder: { session: `session-${id}`, heartbeat: stamp(beatMs), ...over }
    });

  it('leaves out a files stamp and a live tracker claim, and keeps the item nobody holds', () => {
    expect(
      split([item({ id: 'task-1', path: '/t1' }), item({ id: 'task-2', path: '/t2', started: stamp(60_000), phase: 'groom' }), claimed('#3', 60_000)])
    ).toEqual({ free: ['task-1'], inProgress: ['task-2', '#3'] });
  });

  it('offers a hand claim again once it is stale, and never one a run or the board still holds', () => {
    expect(
      split([
        claimed('#1', CLAIM_STALE_MS),
        claimed('#2', CLAIM_STALE_MS, { run: 'run-1' }),
        claimed('#3', CLAIM_STALE_MS, { dispatched: true }),
        claimed('#4', CLAIM_STALE_MS - 1)
      ])
    ).toEqual({ free: ['#1'], inProgress: ['#2', '#3', '#4'] });
  });

  it('keeps the queue order on both sides, and answers an empty queue with two empty lists', () => {
    expect(
      split([item({ id: 'a', path: '/a' }), item({ id: 'b', path: '/b', started: stamp(0) }), item({ id: 'c', path: '/c' }), item({ id: 'd', path: '/d', started: stamp(0) })])
    ).toEqual({ free: ['a', 'c'], inProgress: ['b', 'd'] });
    expect(split([])).toEqual({ free: [], inProgress: [] });
  });
});

describe('splitHeld', () => {
  const hold: ItemHold = { kind: 'parked', at: '2026-12-26T10:00:00Z', commentId: 9001, run: 'run-1' };

  it('sets a held item apart in place, and never sees an ungroomed one, held or not', () => {
    const { queue, held } = splitHeld(
      orchestrateQueue([
        item({ id: '#1', path: '/p1', points: 2 }),
        item({ id: '#2', path: '/p2', points: 3, hold }),
        item({ id: '#3', path: '/p3', points: 8 }),
        item({ id: '#4', path: '/p4', points: 1, groomed: false, hold })
      ])
    );
    expect(queue.map((r) => r.item.id)).toEqual(['#1', '#3']);
    expect(held.map((r) => r.item.id)).toEqual(['#2']);
  });
});

describe('resolveSelection', () => {
  it('reads null as the whole queue, not narrowed', () => {
    const s = resolveSelection(['a', 'b', 'c'], null, []);
    expect(s.selectedIds).toEqual(['a', 'b', 'c']);
    expect(s.narrowed).toBe(false);
  });

  it('does not call a full explicit set narrowed — the strict-subset rule', () => {
    expect(resolveSelection(['a', 'b', 'c'], new Set(['a', 'b', 'c']), []).narrowed).toBe(false);
  });

  it('ignores an id that has left the queue', () => {
    expect(resolveSelection(['a', 'b'], new Set(['a', 'gone']), []).selectedIds).toEqual(['a']);
  });

  // Without this, unticking an item that somebody then picks up would leave every visible row ticked: the request would lose its `ids`, become the whole
  // queue, and take the unticked item back the moment it was released.
  it('is narrowed by an unticked row that is in progress, though that row is not in the queue', () => {
    expect(resolveSelection(['a'], null, ['b']).narrowed).toBe(false);
    expect(resolveSelection(['a'], new Set(['a', 'b']), ['b']).narrowed).toBe(false);
    const s = resolveSelection(['a'], new Set(['a']), ['b']);
    expect(s.narrowed).toBe(true);
    expect(s.selectedIds).toEqual(['a']);
  });
});

/** The story-points fixture: `#1` 3, `#2` 5, `#3` 2, `#4` 8, `#5` 13 and `#6` not scored, in queue order. */
const SCORES: (Points | undefined)[] = [3, 5, 2, 8, 13, undefined];
const scored = orchestrateQueue(SCORES.map((points, i) => item({ id: `#${i + 1}`, path: `/p${i + 1}`, ...(points === undefined ? {} : { points }) })));
const rows = (...wanted: string[]) => scored.filter((r) => wanted.includes(r.item.id));

describe('withinPoints', () => {
  const at = (points?: Points): BacklogItem => ({ ...scored[0].item, points });

  it('lets everything through without a limit, a missing score included', () => {
    expect(withinPoints(at(), null)).toBe(true);
    expect(withinPoints(at(13), null)).toBe(true);
  });

  it('keeps a score up to the limit itself, and never a missing one', () => {
    expect(withinPoints(at(5), 8)).toBe(true);
    expect(withinPoints(at(5), 5)).toBe(true);
    expect(withinPoints(at(5), 3)).toBe(false);
    expect(withinPoints(at(), 13)).toBe(false);
  });
});

describe('splitByPoints', () => {
  const split = (max: Points | null) => {
    const { visible, above, unscored } = splitByPoints(scored, max);
    return { visible: visible.map((r) => r.item.id), above, unscored };
  };

  it('hides nothing without a limit', () => {
    expect(split(null)).toEqual({ visible: ['#1', '#2', '#3', '#4', '#5', '#6'], above: 0, unscored: 0 });
  });

  it('shows the limit itself and everything under it, and counts the two reasons a row is hidden apart', () => {
    expect(split(5)).toEqual({ visible: ['#1', '#2', '#3'], above: 2, unscored: 1 });
    expect(split(1)).toEqual({ visible: [], above: 5, unscored: 1 });
    expect(split(13)).toEqual({ visible: ['#1', '#2', '#3', '#4', '#5'], above: 0, unscored: 1 });
  });
});

describe('hiddenText', () => {
  it('names each reason that hides something and leaves out a zero one', () => {
    expect(hiddenText(0, 2, 1, 5)).toBe('3 hidden: 2 above 5, 1 not scored');
    expect(hiddenText(0, 2, 0, 5)).toBe('2 hidden: 2 above 5');
    expect(hiddenText(0, 0, 1, 13)).toBe('1 hidden: 1 not scored');
  });

  it('counts the items in progress first, with or without a limit', () => {
    expect(hiddenText(1, 0, 0, null)).toBe('1 hidden: 1 in progress');
    expect(hiddenText(1, 2, 0, 5)).toBe('3 hidden: 1 in progress, 2 above 5');
    expect(hiddenText(1, 2, 3, 5)).toBe('6 hidden: 1 in progress, 2 above 5, 3 not scored');
  });

  it('is null when nothing is hidden', () => {
    expect(hiddenText(0, 0, 0, 5)).toBeNull();
    expect(hiddenText(0, 0, 0, null)).toBeNull();
  });
});

describe('pointsSummary', () => {
  it('sums the ticked rows, singular at one', () => {
    expect(pointsSummary(rows('#1', '#2'), 5)).toBe(' · 8 points');
    const one = orchestrateQueue([item({ id: '#7', points: 1 })]);
    expect(pointsSummary(one, 5)).toBe(' · 1 point');
  });

  it('adds the ticked rows without a score under "any" only', () => {
    expect(pointsSummary(scored, null)).toBe(' · 31 points · 1 not scored');
    expect(pointsSummary(rows('#6'), null)).toBe(' · 1 not scored');
    expect(pointsSummary(rows('#1', '#6'), 5)).toBe(' · 3 points');
    expect(pointsSummary(rows('#1', '#6'), null)).toBe(' · 3 points · 1 not scored');
  });

  it('is empty when nothing is ticked', () => {
    expect(pointsSummary([], null)).toBe('');
    expect(pointsSummary([], 5)).toBe('');
  });
});

describe('selectionRefusal', () => {
  it('says nothing is under the limit when the limit hides every row', () => {
    expect(selectionRefusal(6, 0, 0, 1, 0, 0)).toBe('nothing in this queue is scored 1 or below. Raise the limit, or pick any.');
  });

  it('asks for one item when rows are visible and none is ticked', () => {
    expect(selectionRefusal(6, 3, 0, 5, 0, 0)).toBe('pick at least one item.');
    expect(selectionRefusal(6, 6, 0, null, 0, 0)).toBe('pick at least one item, or select all to drain the queue.');
  });

  it('refuses nothing for a ticked row', () => {
    expect(selectionRefusal(6, 3, 2, 5, 0, 0)).toBeNull();
    expect(selectionRefusal(6, 6, 6, null, 0, 0)).toBeNull();
  });

  it('says nothing is groomed when the queue is empty for no other reason, limit or not', () => {
    expect(NOTHING_GROOMED).toBe('nothing groomed and open in this project');
    expect(selectionRefusal(0, 0, 0, null, 0, 0)).toBe(NOTHING_GROOMED);
    expect(selectionRefusal(0, 0, 0, 5, 0, 0)).toBe(NOTHING_GROOMED);
  });

  it('says everything is being worked on when that is why the queue is empty, limit or not', () => {
    expect(ALL_IN_PROGRESS).toBe('every groomed bug and task here is already being worked on.');
    expect(selectionRefusal(0, 0, 0, null, 2, 0)).toBe(ALL_IN_PROGRESS);
    expect(selectionRefusal(0, 0, 0, 5, 2, 0)).toBe(ALL_IN_PROGRESS);
  });

  it('says everything is on hold when that is why the queue is empty, before the limit and the items in progress', () => {
    expect(ALL_ON_HOLD).toBe('every item in this queue is on hold. Clear a hold first.');
    expect(selectionRefusal(0, 0, 0, null, 0, 1)).toBe(ALL_ON_HOLD);
    expect(selectionRefusal(0, 0, 0, 5, 0, 1)).toBe(ALL_ON_HOLD);
    expect(selectionRefusal(0, 0, 0, null, 2, 1)).toBe(ALL_ON_HOLD);
  });

  it('lets an item on hold refuse nothing while something else can run', () => {
    expect(selectionRefusal(2, 2, 2, null, 0, 1)).toBeNull();
    expect(selectionRefusal(2, 0, 0, 1, 0, 1)).toBe('nothing in this queue is scored 1 or below. Raise the limit, or pick any.');
  });

  it('keeps the plain refusal while something is still free', () => {
    expect(selectionRefusal(2, 2, 0, null, 1, 0)).toBe('pick at least one item, or select all to drain the queue.');
  });
});

describe('selectVisible', () => {
  const all = ['a', 'b', 'c'];

  it('adds the visible ids and leaves a hidden unticked one alone', () => {
    expect(ids(selectVisible(new Set(['b']), all, ['a'])!)).toEqual(['a', 'b']);
  });

  it('collapses to null once the whole queue is ticked again, and keeps null', () => {
    expect(selectVisible(new Set(['b', 'c']), all, ['a'])).toBeNull();
    expect(selectVisible(new Set(), all, all)).toBeNull();
    expect(selectVisible(null, all, ['a'])).toBeNull();
  });
});

describe('arrangeOrder and moveRow', () => {
  it('reconciles a hand order against the live selection', () => {
    expect(arrangeOrder(null, ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(arrangeOrder(['c', 'a'], ['a', 'b', 'c'])).toEqual(['c', 'a', 'b']);
    expect(arrangeOrder(['c', 'gone', 'a'], ['a', 'c'])).toEqual(['c', 'a']);
  });

  it('moves one row and leaves its input alone', () => {
    const list = ['a', 'b', 'c'];
    expect(moveRow(list, 2, -1)).toEqual(['a', 'c', 'b']);
    expect(moveRow(list, 0, 1)).toEqual(['b', 'a', 'c']);
    expect(list).toEqual(['a', 'b', 'c']);
  });
});

describe('the selection updaters', () => {
  it('turns "the whole queue" into an explicit set on the first toggle, and back', () => {
    const off = toggleSelected(null, ['a', 'b', 'c'], 'b');
    expect(ids(off)).toEqual(['a', 'c']);
    expect(ids(toggleSelected(off, ['a', 'b', 'c'], 'b'))).toEqual(['a', 'b', 'c']);
  });

  it('removes a list of ids from the whole queue', () => {
    expect(ids(withoutIds(null, ['a', 'b', 'c'], ['b', 'c']))).toEqual(['a']);
  });
});

describe('uncommittedFates', () => {
  const p1 = item({ id: 't1', path: '/p1' });
  const p2 = item({ id: 't2', path: '/p2' });
  const queue = orchestrateQueue([p1, p2]);

  it('flags nothing when the server could not make the read', () => {
    const f = uncommittedFates(queue, { paths: ['/p1', '/p2'], absent: ['/p2'], known: false });
    expect(f.uncommittedIds).toEqual([]);
    expect(f.fateOf('/p1')).toBeNull();
    expect(f.fateOf('/p2')).toBeNull();
  });

  it('splits the flagged rows by fate, ignoring an absent path that is not flagged', () => {
    const f = uncommittedFates(queue, { paths: ['/p1', '/p2'], absent: ['/p2', '/p9'], known: true });
    expect(f.fateOf('/p1')).toBe('stale');
    expect(f.fateOf('/p2')).toBe('absent');
    expect(f.absentCount).toBe(1);
    expect(f.staleCount).toBe(1);
    expect(f.absentCount + f.staleCount).toBe(f.uncommittedIds.length);
  });
});

describe('branchOptions', () => {
  it('unions main in front when the list lacks it, and keeps a list that has it', () => {
    expect(branchOptions({ status: 'ok', value: ['dev'] })).toEqual(['main', 'dev']);
    expect(branchOptions({ status: 'ok', value: ['dev', 'main'] })).toEqual(['dev', 'main']);
  });

  it('offers main alone for anything but an answer', () => {
    expect(branchOptions({ status: 'failed', value: null })).toEqual(['main']);
    expect(branchOptions({ status: 'pending', value: null })).toEqual(['main']);
  });
});

describe('effectiveMergeMode', () => {
  it('lets pr stand only on a github source', () => {
    expect(effectiveMergeMode('pr', 'github', false)).toBe('pr');
    expect(effectiveMergeMode('pr', 'files', false)).toBe('merge');
    expect(effectiveMergeMode('pr', null, false)).toBe('merge');
    expect(effectiveMergeMode('pr', 'unsupported', false)).toBe('merge');
    expect(effectiveMergeMode('branch', 'files', false)).toBe('branch');
  });

  it('forces pr under a remote machine’s lock, whatever was picked', () => {
    expect(effectiveMergeMode('branch', 'files', true)).toBe('pr');
  });
});

describe('buildStartRequest', () => {
  const inputs = (over: Partial<StartInputs> = {}): StartInputs => ({
    project: '/abs/alpha',
    model: '',
    effort: '',
    mergeMode: 'merge',
    machine: {},
    remote: false,
    questionMode: 'park',
    fixLoopLimit: 2,
    base: 'main',
    narrowed: false,
    limited: false,
    order: null,
    arranged: ['a', 'b'],
    mode: 'auto',
    reviewSeed: null,
    review: null,
    ...over
  });

  it('sends no model/effort/ids/machine keys at their defaults, and the five always-sent fields', () => {
    const body = buildStartRequest(inputs());
    expect('model' in body).toBe(false);
    expect('effort' in body).toBe(false);
    expect('ids' in body).toBe(false);
    expect('machine' in body).toBe(false);
    expect(body).toEqual({ project: '/abs/alpha', mergeMode: 'merge', questionMode: 'park', fixLoopLimit: 2, base: 'main', permissionMode: 'auto' });
  });

  // Sent as picked, the default included (the case above): the value ends up in the run file, where "told 2" is a different fact from "nobody said".
  it('sends the picked fix-loop limit', () => {
    expect(buildStartRequest(inputs({ fixLoopLimit: 5 })).fixLoopLimit).toBe(5);
  });

  it('sends the arranged list once an order exists, even with nothing deselected', () => {
    expect(buildStartRequest(inputs({ order: ['b', 'a'], arranged: ['b', 'a'] })).ids).toEqual(['b', 'a']);
  });

  // A points limit is a membership decision even when every row passes it: without the list, an item groomed a minute later could join above the limit.
  it('sends ids under a points limit with nothing narrowed and no order', () => {
    expect(buildStartRequest(inputs({ limited: true })).ids).toEqual(['a', 'b']);
  });

  it('sends ids for a narrowed selection, and a remote machine’s name', () => {
    const body = buildStartRequest(inputs({ narrowed: true, arranged: ['a'], machine: { machine: 'Pro' } }));
    expect(body.ids).toEqual(['a']);
    expect(body.machine).toBe('Pro');
  });

  // Reviewer coverage task 11, ruling R11: the server answers `review: null` with a 400, so "no override" is the key's absence, never a null.
  it('sends no review key with no seed yet, or with a pick equal to the seed', () => {
    expect('review' in buildStartRequest(inputs())).toBe(false);
    expect('review' in buildStartRequest(inputs({ reviewSeed: null, review: DEFAULT_REVIEW_CONFIG }))).toBe(false);
    expect('review' in buildStartRequest(inputs({ reviewSeed: DEFAULT_REVIEW_CONFIG, review: { ...DEFAULT_REVIEW_CONFIG } }))).toBe(false);
  });

  it('sends the whole edited config as review once the pick differs from the seed', () => {
    const edited = { ...DEFAULT_REVIEW_CONFIG, small: { model: 'haiku' as const, effort: null } };
    expect(buildStartRequest(inputs({ reviewSeed: DEFAULT_REVIEW_CONFIG, review: edited })).review).toEqual(edited);
    // A mode switch is a change even with every pair untouched: the flags it hands the skill differ.
    const same = { ...DEFAULT_REVIEW_CONFIG, mode: 'same' as const };
    expect(buildStartRequest(inputs({ reviewSeed: DEFAULT_REVIEW_CONFIG, review: same })).review).toEqual(same);
  });

  // #1043: another machine reads its OWN review.json, so "same as Settings" there is not what the sheet showed.
  it('sends an untouched pick to another machine, and still nothing before the seed lands', () => {
    const remote = { machine: { machine: 'Pro' }, remote: true };
    expect(buildStartRequest(inputs({ ...remote, reviewSeed: DEFAULT_REVIEW_CONFIG, review: { ...DEFAULT_REVIEW_CONFIG } })).review).toEqual(DEFAULT_REVIEW_CONFIG);
    expect('review' in buildStartRequest(inputs(remote))).toBe(false);
  });
});
