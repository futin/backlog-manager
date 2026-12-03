import { githubBlocked, mergeMenuRows, nextMove, TRACK_CELLS, TRACK_LABEL, trackCells } from '../../client/src/lib/pr-track';
import { repo, row } from '../helpers/pr-fixtures';
import type { PrRepoView, PullRequestRow } from '../../shared/types';

/** The track's four cells (spec §4.1): one case per mapping-table row, and for each cell a fixture matching two branches pins the first-match order. */

const idle = { merging: false, updating: false };
const cell = (which: 'checks' | 'review' | 'base' | 'merge', pr: Partial<PullRequestRow>, r: Partial<PrRepoView> = {}, state = idle) =>
  trackCells(row(pr), repo(r), state)[which];

describe('track constants', () => {
  it('lists the cells in row order with their labels', () => {
    expect(TRACK_CELLS).toEqual(['checks', 'review', 'base', 'merge']);
    expect(TRACK_LABEL).toEqual({ checks: 'Checks', review: 'Review', base: 'Base', merge: 'Merge' });
  });
});

describe('Checks cell', () => {
  it.each([
    ['success', { checks: 'success', checkCounts: { total: 9, failing: 0, running: 0 } }, 'ok', '9 passed'],
    ['failure', { checks: 'failure', checkCounts: { total: 9, failing: 2, running: 1 } }, 'bad', '2 of 9 failing'],
    ['pending', { checks: 'pending', checkCounts: { total: 9, failing: 1, running: 3 } }, 'run', '3 of 9 running'],
    ['unknown', { checks: 'unknown' }, 'na', 'unknown'],
    ['none', { checks: 'none' }, 'na', 'no checks'],
    ['failure, no counts', { checks: 'failure', checkCounts: null }, 'bad', 'failing'],
    ['success, no counts', { checks: 'success', checkCounts: null }, 'ok', 'passed'],
    ['pending, no counts', { checks: 'pending', checkCounts: null }, 'run', 'running']
  ] as const)('%s', (_n, pr, tone, word) => {
    expect(cell('checks', pr as Partial<PullRequestRow>)).toEqual({ tone, word });
  });
});

describe('Review cell', () => {
  it.each([
    ['draft beats approved', { draft: true, review: 'approved' }, 'na', 'draft'],
    ['approved', { review: 'approved' }, 'ok', 'approved'],
    ['changes requested', { review: 'changes-requested' }, 'bad', 'changes'],
    ['review required', { review: 'review-required' }, 'warn', 'required'],
    ['no decision', { review: null }, 'na', 'not required']
  ] as const)('%s', (_n, pr, tone, word) => {
    expect(cell('review', pr as Partial<PullRequestRow>)).toEqual({ tone, word });
  });
});

describe('Base cell', () => {
  it.each([
    ['update mark beats conflicts', { mergeable: 'conflicting' }, { merging: false, updating: true }, 'run', 'updating…'],
    ['conflicts beat behind', { mergeable: 'conflicting', mergeState: 'behind' }, idle, 'bad', 'conflicts'],
    ['computing beats behind', { mergeable: 'unknown', mergeState: 'behind' }, idle, 'run', 'computing'],
    ['behind names the base', { mergeState: 'behind', base: 'release/2' }, idle, 'warn', 'behind release/2'],
    ['up to date', {}, idle, 'ok', 'up to date']
  ] as const)('%s', (_n, pr, state, tone, word) => {
    expect(cell('base', pr as Partial<PullRequestRow>, {}, state)).toEqual({ tone, word });
  });
});

describe('Merge cell', () => {
  const armed = { autoMerge: { method: 'squash', enabledAt: '2026-10-29T09:00:00Z' } } as const;
  it.each([
    ['merging beats sync off', {}, { syncOff: 'sync is off' }, { merging: true, updating: false }, 'run', 'merging…'],
    ['sync off beats armed', armed, { syncOff: 'sync is off' }, idle, 'na', 'sync off'],
    ['armed beats draft', { ...armed, draft: true }, {}, idle, 'run', 'auto · squash'],
    ['draft beats failing', { draft: true, checks: 'failure' }, {}, idle, 'na', 'draft'],
    ['failing', { checks: 'failure' }, {}, idle, 'na', 'blocked'],
    ['conflicting beats no method', { mergeable: 'conflicting' }, { methods: [] }, idle, 'na', 'blocked'],
    ['no method beats changes', { review: 'changes-requested' }, { methods: [] }, idle, 'na', 'no method'],
    ['changes beat behind', { review: 'changes-requested', mergeState: 'behind' }, {}, idle, 'na', 'after changes'],
    ['behind beats pending', { mergeState: 'behind', checks: 'pending' }, {}, idle, 'na', 'update first'],
    ['pending beats unknown', { checks: 'pending', mergeable: 'unknown' }, {}, idle, 'na', 'after checks'],
    ['mergeable unknown beats review', { mergeable: 'unknown', review: 'review-required' }, {}, idle, 'na', 'waiting'],
    ['review required', { review: 'review-required' }, {}, idle, 'na', 'needs review'],
    ['review required beats unstable', { review: 'review-required', mergeState: 'unstable' }, {}, idle, 'na', 'needs review'],
    ['unstable alone', { mergeState: 'unstable' }, {}, idle, 'warn', 'unstable'],
    ['blocked alone', { mergeState: 'blocked' }, {}, idle, 'warn', 'blocked'],
    ['clean', { mergeState: 'clean', checks: 'success' }, {}, idle, 'go', 'ready'],
    ['checks unknown, clean', { checks: 'unknown' }, {}, idle, 'go', 'ready']
  ] as const)('%s', (_n, pr, r, state, tone, word) => {
    expect(cell('merge', pr as Partial<PullRequestRow>, r as Partial<PrRepoView>, state)).toEqual({ tone, word });
  });

  it('names the armed method, whichever it is', () => {
    expect(cell('merge', { autoMerge: { method: 'rebase', enabledAt: '' } })).toEqual({ tone: 'run', word: 'auto · rebase' });
  });
});

describe('githubBlocked', () => {
  it.each([
    ['blocked', { mergeState: 'blocked', checks: 'success' }, true],
    ['unstable', { mergeState: 'unstable', checks: 'none' }, true],
    ['blocked while checks run', { mergeState: 'blocked', checks: 'pending' }, false],
    ['clean', { mergeState: 'clean' }, false],
    ['behind', { mergeState: 'behind' }, false]
  ] as const)('%s', (_n, pr, expected) => {
    expect(githubBlocked(row(pr as Partial<PullRequestRow>))).toBe(expected);
  });
});

type MoveState = { merging: boolean; resolveLive: boolean; updating: boolean; resolveGate: 'hidden' | 'shown'; resolveBlock: string | null };
const quiet: MoveState = { merging: false, resolveLive: false, updating: false, resolveGate: 'hidden', resolveBlock: null };
const move = (pr: Partial<PullRequestRow>, r: Partial<PrRepoView> = {}, state: Partial<MoveState> = {}) => nextMove(row(pr), repo(r), { ...quiet, ...state });
const armedPr = { autoMerge: { method: 'squash', enabledAt: '2026-10-29T09:00:00Z' } } as const;

describe('nextMove', () => {
  // The last column is `busy` for the three in-flight kinds, `ink` for Merge, and unused (false) elsewhere.
  it.each([
    ['merging beats everything', {}, {}, { merging: true, resolveLive: true, updating: true }, 'merging', 'Merging…', null, true],
    ['resolve live', { mergeable: 'conflicting' }, {}, { resolveLive: true }, 'resolving', 'Resolving…', null, true],
    ['update mark', { mergeState: 'behind' }, {}, { updating: true }, 'updating', 'Updating…', null, true],
    ['armed', armedPr, {}, {}, 'disarm', 'Auto-merge on', null, false],
    ['armed + sync off', armedPr, { syncOff: 'sync is off' }, {}, 'disarm', 'Auto-merge on', 'sync off', false],
    ['behind + failing → Update', { mergeState: 'behind', checks: 'failure' }, {}, {}, 'update', 'Update', null, false],
    ['conflicting, gate shown', { mergeable: 'conflicting' }, {}, { resolveGate: 'shown' }, 'resolve', 'Resolve', null, false],
    ['conflicting, gate hidden', { mergeable: 'conflicting' }, {}, {}, 'blocked', 'Blocked', 'conflicts', false],
    ['conflicting, resolve blocked', { mergeable: 'conflicting' }, {}, { resolveGate: 'shown', resolveBlock: 'a fork' }, 'blocked', 'Blocked', 'conflicts', false],
    ['draft', { draft: true }, {}, {}, 'blocked', 'Blocked', 'draft', false],
    ['no methods', {}, { methods: [] }, {}, 'blocked', 'Blocked', 'no merge method allowed', false],
    ['sync off, behind', { mergeState: 'behind' }, { syncOff: 'sync is off' }, {}, 'blocked', 'Blocked', 'sync off', false],
    ['failing, not behind', { checks: 'failure' }, {}, {}, 'blocked', 'Blocked', 'checks failing', false],
    ['pending, arm allowed', { checks: 'pending' }, {}, {}, 'arm', 'Auto-merge', null, false],
    ['pending, arm not allowed', { checks: 'pending' }, { autoMergeAllowed: false }, {}, 'merge', 'Merge', null, false],
    ['clean', {}, {}, {}, 'merge', 'Merge', null, true],
    ['review required', { review: 'review-required' }, {}, {}, 'merge', 'Merge', null, false],
    ['changes requested', { review: 'changes-requested' }, {}, {}, 'merge', 'Merge', null, false]
  ] as const)('%s', (_n, pr, r, state, kind, label, block, flag) => {
    const m = move(pr as Partial<PullRequestRow>, r as Partial<PrRepoView>, state as Partial<MoveState>);
    expect(m).toMatchObject({ kind, label, block });
    const busyKind = kind === 'merging' || kind === 'resolving' || kind === 'updating';
    expect(m.busy).toBe(busyKind);
    expect(m.ink).toBe(kind === 'merge' && flag);
  });
});

describe('mergeMenuRows', () => {
  const rows = (pr: Partial<PullRequestRow>, r: Partial<PrRepoView> = {}, state: Partial<MoveState> = {}) => {
    const s = { ...quiet, ...state };
    return mergeMenuRows(row(pr), repo(r), nextMove(row(pr), repo(r), s), s);
  };
  const three: Partial<PrRepoView> = { methods: ['squash', 'merge', 'rebase'] };

  it('lists one row per method with the default first and ticked', () => {
    const r = rows({}, three);
    expect(r.slice(0, 3).map((x) => [x.label, x.line, x.ticked])).toEqual([
      ['Squash and merge', 'merges into main now · default', true],
      ['Create a merge commit', 'merges into main now', false],
      ['Rebase and merge', 'merges into main now', false]
    ]);
    expect(r.slice(0, 3).map((x) => x.method)).toEqual(['squash', 'merge', 'rebase']);
    expect(r.slice(3).map((x) => x.label)).toEqual(['Enable auto-merge', 'Update branch']);
  });
  it('makes the first allowed method the default', () => {
    expect(rows({}, { methods: ['merge', 'rebase'] })[0]).toMatchObject({ label: 'Create a merge commit', ticked: true });
  });
  it('one method → one Merge row', () => {
    const r = rows({}, { methods: ['rebase'] });
    expect(r[0]).toMatchObject({ id: 'merge', label: 'Merge', line: 'merges into main now', ticked: true });
    expect(r.filter((x) => x.id.startsWith('merge'))).toHaveLength(1);
  });
  it('no method → one disabled Merge row', () => {
    expect(rows({}, { methods: [] })[0]).toMatchObject({ id: 'merge', label: 'Merge', line: 'no merge method allowed', block: 'no merge method allowed', ticked: false });
  });
  it('ticks the row the main half repeats', () => {
    expect(rows({ checks: 'pending' }).find((x) => x.ticked)?.label).toBe('Enable auto-merge');
    expect(rows(armedPr).find((x) => x.ticked)?.label).toBe('Disable auto-merge');
    expect(rows({ mergeState: 'behind' }).find((x) => x.ticked)?.label).toBe('Update branch');
    expect(rows({ mergeable: 'conflicting' }, {}, { resolveGate: 'shown' }).find((x) => x.ticked)?.label).toBe('Resolve conflicts');
  });
  it('ticks nothing when Blocked, busy, or an armed sync-off disarm', () => {
    expect(rows({ draft: true }).some((x) => x.ticked)).toBe(false);
    expect(rows({}, {}, { merging: true }).some((x) => x.ticked)).toBe(false);
    expect(rows(armedPr, { syncOff: 'sync is off' }).some((x) => x.ticked)).toBe(false);
  });
  it('resolve row: absent when hidden, blocked with its reason when set', () => {
    expect(rows({ mergeable: 'conflicting' }).some((x) => x.id === 'resolve')).toBe(false);
    expect(rows({ mergeable: 'conflicting' }, {}, { resolveGate: 'shown', resolveBlock: 'a fork' }).find((x) => x.id === 'resolve')).toMatchObject({
      block: 'a fork',
      ticked: false
    });
  });
  it('keeps today\'s sub-lines on the auto-merge, update and resolve rows', () => {
    const line = (r: ReturnType<typeof rows>, id: string) => r.find((x) => x.id === id)?.line;
    const open = rows({ head: 'groom/655', mergeable: 'conflicting' }, {}, { resolveGate: 'shown' });
    expect(line(open, 'auto-merge')).toBe('GitHub merges when checks pass');
    expect(line(open, 'update')).toBe('merge main into groom/655');
    expect(line(open, 'resolve')).toBe('merge main in with a headless session');
    expect(line(rows(armedPr), 'auto-merge')).toBe('GitHub stops waiting to merge');
  });
  it('carries each block reason in place of its line', () => {
    const r = rows({ draft: true }, three);
    expect(r.filter((x) => x.id.startsWith('merge')).every((x) => x.block === 'draft')).toBe(true);
    expect(r.find((x) => x.id === 'auto-merge')?.block).toBe('draft');
  });
});
