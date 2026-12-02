import { githubBlocked, TRACK_CELLS, TRACK_LABEL, trackCells } from '../../client/src/lib/pr-track';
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
