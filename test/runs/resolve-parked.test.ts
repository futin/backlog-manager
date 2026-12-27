import {
  parkedAside,
  parkedFor,
  parkedHead,
  parkedMarker,
  parkedPill,
  parkedPr,
  parkedText,
  type ParkedSubject
} from '../../client/src/lib/resolve-parked';
import type { ResolveParkedItem, ResolveParkedRun } from '../../shared/types';

/**
 * `client/src/lib/resolve-parked.ts`: every word the run detail's parked block and the history row's marker say. The two tables below are the design's own, row
 * for row, so a sentence reworded in one place only turns one of them red.
 */

const PR = { number: 331, url: 'https://github.com/futin/web/pull/331' };

function item(id: string, over: Partial<ResolveParkedItem> = {}): ResolveParkedItem {
  return {
    id,
    title: `Item ${id}`,
    reason: `reason ${id}`,
    hint: 'will look into it',
    issue: 'open',
    pr: null,
    counts: true,
    state: null,
    note: null,
    loop: null,
    loops: null,
    ...over
  };
}

function run(items: ResolveParkedItem[], over: Partial<ResolveParkedRun> = {}): ResolveParkedRun {
  return { project: '/abs/web', runId: 'run-20261223-134153', live: null, questions: 0, items, ...over };
}

const LIVE = { live: { sessionId: 's-1' } };
const four = (...states: ResolveParkedItem['state'][]): ResolveParkedItem[] =>
  ['851', '852', '862', '863'].map((id, i) => item(id, { state: states[i] ?? null, counts: states[i] !== 'pr-open' && states[i] !== 'closed' }));

describe('the head and the marker', () => {
  it.each<[string, ResolveParkedRun, string, string, string]>([
    [
      'four count and nothing is live',
      run(four()),
      '4 parked items',
      'worktrees kept, nothing merged · each one becomes its own PR',
      '4 parked · worktrees kept'
    ],
    [
      'one counts',
      run([item('851'), item('852', { counts: false, issue: 'closed' }), item('862', { counts: false, pr: PR })]),
      '1 parked item',
      'worktree kept, nothing merged · it becomes its own PR',
      '1 parked · worktree kept'
    ],
    ['live with no session id yet', run(four(), { live: { sessionId: null } }), 'Resolving 4 parked items', 'starting', 'Resolving · 0 of 4 done'],
    ['live, its file not written yet', run(four(), LIVE), 'Resolving 4 parked items', 'checking 4 items', 'Resolving · 0 of 4 done'],
    [
      'live, still checking',
      run(four('checking', 'checking', 'checking', 'checking'), LIVE),
      'Resolving 4 parked items',
      'checking 4 items',
      'Resolving · 0 of 4 done'
    ],
    [
      'live, three questions open',
      run(four('asks', 'asks', 'checking', 'asks'), { ...LIVE, questions: 3 }),
      'Resolving 4 parked items',
      '3 questions are waiting for you',
      'Resolving · 0 of 4 done'
    ],
    [
      'live, one question for two items',
      run(four('asks', 'asks', 'checking', 'checking'), { ...LIVE, questions: 1 }),
      'Resolving 4 parked items',
      '1 question is waiting for you',
      'Resolving · 0 of 4 done'
    ],
    [
      'live, answered and nothing worked on yet',
      run(four('checking', 'checking', 'checking', 'checking'), { ...LIVE, questions: 3 }),
      'Resolving 4 parked items',
      '0 of 4 done',
      'Resolving · 0 of 4 done'
    ],
    [
      'live, two done, one worked on, one waiting',
      run(four('pr-open', 'closed', 'working', 'checking'), LIVE),
      'Resolving 4 parked items',
      '2 of 4 done',
      'Resolving · 2 of 4 done'
    ],
    [
      'live, one left and one held count as not done',
      run(four('left', 'held', 'pr-open', 'working'), LIVE),
      'Resolving 4 parked items',
      '1 of 4 done',
      'Resolving · 1 of 4 done'
    ],
    ['live on one item', run([item('851', { state: 'checking' })], LIVE), 'Resolving 1 parked item', 'checking 1 item', 'Resolving · 0 of 1 done']
  ])('%s', (_name, value, title, sub, marker) => {
    expect(parkedHead(value)).toEqual({ title, sub });
    expect(parkedMarker(value)).toBe(marker);
  });

  it('live, the number is the items in the session’s file, not those over before the press', () => {
    const value = run([...four('checking', 'working', 'pr-open', 'closed'), item('900', { counts: false, issue: 'closed' })], LIVE);
    expect(parkedHead(value)).toEqual({ title: 'Resolving 4 parked items', sub: '2 of 4 done' });
    expect(parkedMarker(value)).toBe('Resolving · 2 of 4 done');
  });

  it('after the session only what still counts is in the number', () => {
    const value = run(four('pr-open', 'closed', 'left', 'stopped'));
    expect(parkedHead(value).title).toBe('2 parked items');
    expect(parkedMarker(value)).toBe('2 parked · worktrees kept');
  });

  it('nothing counts and nothing is live: no marker', () => {
    expect(parkedMarker(run([item('851', { counts: false, issue: 'closed' }), item('852', { counts: false, pr: PR })]))).toBeNull();
    expect(parkedMarker(run([]))).toBeNull();
  });
});

describe('one item’s row', () => {
  it.each<[string, Partial<ResolveParkedItem>, { text: string; tone: string } | null, string | null]>([
    ['checking', { state: 'checking' }, { text: 'checking', tone: 'neutral' }, null],
    ['asks', { state: 'asks' }, { text: 'needs your answer', tone: 'warn' }, null],
    ['working in a loop', { state: 'working', loop: 3, loops: 4 }, { text: 'fix loop 3 of 4', tone: 'live' }, null],
    ['working before its first loop', { state: 'working', loops: 4 }, { text: 'working', tone: 'live' }, null],
    ['working in a loop of unknown size', { state: 'working', loop: 3 }, { text: 'working', tone: 'live' }, null],
    ['pr-open', { state: 'pr-open', counts: false, pr: PR }, { text: 'PR open', tone: 'done' }, null],
    ['closed', { state: 'closed', counts: false }, { text: 'closed', tone: 'neutral' }, null],
    ['held', { state: 'held' }, { text: 'another session has it', tone: 'neutral' }, null],
    ['left', { state: 'left' }, { text: 'still parked', tone: 'warn' }, null],
    ['stopped', { state: 'stopped' }, { text: 'stopped', tone: 'warn' }, null],
    ['untouched', {}, null, 'will look into it'],
    ['untouched, its issue closed', { counts: false, issue: 'closed' }, null, 'closed since'],
    ['untouched, closed with a pull request still open', { counts: false, issue: 'closed', pr: PR }, null, 'closed since'],
    ['untouched, a pull request open', { counts: false, pr: PR }, { text: 'PR open', tone: 'done' }, null]
  ])('%s', (_name, over, pill, aside) => {
    expect(parkedPill(item('851', over))).toEqual(pill);
    expect(parkedAside(item('851', over))).toBe(aside);
  });

  it('links the pull request beside its pill, and beside nothing else', () => {
    expect(parkedPr(item('851', { state: 'pr-open', counts: false, pr: PR }))).toEqual(PR);
    expect(parkedPr(item('851', { counts: false, pr: PR }))).toEqual(PR);
    expect(parkedPr(item('851', { state: 'pr-open', counts: false }))).toBeNull();
    expect(parkedPr(item('851', { state: 'working', pr: PR }))).toBeNull();
    expect(parkedPr(item('851', { counts: false, issue: 'closed', pr: PR }))).toBeNull();
  });

  it.each(['javascript:alert(1)', 'https://github.com.evil.io/a/b/pull/1', 'https://github.com/a/b/issues/1'])('never links %s', (url) => {
    expect(parkedPr(item('851', { state: 'pr-open', counts: false, pr: { number: 1, url } }))).toBeNull();
  });

  it('a held or left item says its note in place of the reason; every other one keeps the reason', () => {
    expect(parkedText(item('851', { state: 'left', note: 'not answered' }))).toBe('not answered');
    expect(parkedText(item('851', { state: 'held', note: 'held by s-9' }))).toBe('held by s-9');
    expect(parkedText(item('851', { state: 'left' }))).toBe('reason 851');
    expect(parkedText(item('851', { state: 'working', note: 'running checks' }))).toBe('reason 851');
    expect(parkedText(item('851', { reason: null }))).toBeNull();
    expect(parkedText(item('851', { reason: '  ' }))).toBeNull();
  });
});

describe('which run a row or the detail is about', () => {
  const runs = [run(four()), run([item('7')], { project: '/abs/api' })];
  const subject = (over: Partial<ParkedSubject> = {}): ParkedSubject => ({ project: '/abs/web', runId: 'run-20261223-134153', remote: false, status: 'done', ...over });

  it.each(['done', 'failed', 'aborted'] as const)('finds a %s run by project and run id', (status) => {
    expect(parkedFor(runs, subject({ status }))).toBe(runs[0]);
    expect(parkedFor(runs, subject({ status, project: '/abs/api' }))).toBe(runs[1]);
  });

  it.each<[string, Partial<ParkedSubject>]>([
    ["another machine's run", { remote: true }],
    ['a running run', { status: 'running' }],
    ['a paused run', { status: 'paused' }],
    ['a run the answer does not name', { runId: 'run-20261224-090000' }],
    ['a project the answer does not name', { project: '/abs/other' }]
  ])('answers nothing for %s', (_name, over) => {
    expect(parkedFor(runs, subject(over))).toBeNull();
  });

  it('answers nothing for a run with nothing left to say', () => {
    expect(parkedFor([run([item('851', { counts: false, issue: 'closed' })])], subject())).toBeNull();
  });
});
