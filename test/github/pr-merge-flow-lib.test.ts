import type { PrRepoView, PullRequestRow } from '../../shared/types';
import {
  FOLD_MIN_HOLD_MS,
  lastLanding,
  MERGE_ANSWER_CAP_MS,
  mergedLine,
  receiptsBlock,
  receiptsByRepo,
  recordRepos,
  shouldFold,
  shownRecords,
  unlistedHeld,
  type MergeRecord,
} from '../../client/src/lib/pr-merge-flow';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);

function rec(over: Partial<MergeRecord> & { at?: number } = {}): MergeRecord {
  const { at, ...rest } = over;
  const repo = rest.repo ?? 'futin/a';
  return {
    key: `${repo}#1`,
    repo,
    number: 1,
    title: 't',
    base: 'main',
    method: 'squash',
    group: 'ready',
    landedAt: at ?? T0,
    snapshot: { repo: {} as PrRepoView, pr: {} as PullRequestRow },
    ...rest,
  };
}

describe('constants', () => {
  it('pins the hold and the answer cap', () => {
    expect(FOLD_MIN_HOLD_MS).toBe(1500);
    expect(MERGE_ANSWER_CAP_MS).toBe(30_000);
  });
});

describe('shouldFold', () => {
  it('is false while any key is merging', () => {
    expect(shouldFold(new Set(['a#1']), new Set(), [rec()], T0 + 10_000)).toBe(false);
  });
  it('is false within the hold of the last landing, true after', () => {
    const held = [rec({ at: T0 - 5000 }), rec({ at: T0 })];
    expect(shouldFold(new Set(), new Set(), held, T0 + 1499)).toBe(false);
    expect(shouldFold(new Set(), new Set(), held, T0 + 1500)).toBe(true);
  });
  it("is false while a held row's own write is still in flight, whatever the hold says", () => {
    const held = [rec({ repo: 'futin/a', at: T0 }), rec({ repo: 'futin/b', at: T0 })];
    expect(shouldFold(new Set(), new Set(['futin/b#1']), held, T0 + 10_000)).toBe(false);
    // A key in flight that is not a held row (another PR's update) does not hold the fold.
    expect(shouldFold(new Set(), new Set(['futin/c#1']), held, T0 + 10_000)).toBe(true);
  });
  it('skips a non-finite landing instead of holding the fold forever', () => {
    const held = [rec({ repo: 'futin/a', at: Number.NaN }), rec({ repo: 'futin/b', at: T0 })];
    expect(shouldFold(new Set(), new Set(), held, T0 + 1499)).toBe(false);
    expect(shouldFold(new Set(), new Set(), held, T0 + 1500)).toBe(true);
    expect(shouldFold(new Set(), new Set(), [rec({ at: Number.NaN })], T0)).toBe(true);
  });
});

describe('lastLanding', () => {
  it('is the newest finite stamp, -Infinity when there is none', () => {
    expect(lastLanding([rec({ at: T0 - 5 }), rec({ at: Number.NaN }), rec({ at: T0 })])).toBe(T0);
    expect(lastLanding([])).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe('mergedLine', () => {
  it.each([
    ['squash', 'Merged into main · squash · just now'],
    ['merge', 'Merged into main · merge · just now'],
    ['rebase', 'Merged into main · rebase · just now'],
    [null, 'Merged into main · just now'],
  ] as const)('prints method %s', (method, line) => {
    expect(mergedLine(rec({ method }), T0)).toBe(line);
  });
  it('prints the age and the base', () => {
    expect(mergedLine(rec(), T0 + 120_000)).toBe('Merged into main · squash · 2m ago');
    expect(mergedLine(rec({ base: 'develop', method: 'rebase' }), T0)).toBe('Merged into develop · rebase · just now');
  });
  it('leaves the age out when it cannot be read', () => {
    expect(mergedLine(rec({ at: Number.NaN }), T0)).toBe('Merged into main · squash');
  });
});

describe('receipts', () => {
  it('cuts per repo to the newest 3, ordered by landedAt', () => {
    const records = [
      ...[1, 2, 3, 4].map((i) => rec({ repo: 'futin/a', key: `futin/a#${i}`, at: T0 + i })),
      ...[5, 6].map((i) => rec({ repo: 'futin/b', key: `futin/b#${i}`, at: T0 + i })),
    ];
    const m = receiptsByRepo(records);
    expect(m.get('futin/a')!.map((r) => r.landedAt - T0)).toEqual([2, 3, 4]);
    expect(m.get('futin/b')!.map((r) => r.landedAt - T0)).toEqual([5, 6]);
  });
  it('flattens one block across repos, newest last', () => {
    const at = (repo: string, t: number) => rec({ repo, key: `${repo}@${t}`, at: T0 + t });
    const out = receiptsBlock([at('futin/a', 1), at('futin/a', 3), at('futin/a', 5), at('futin/a', 6), at('futin/b', 2), at('futin/b', 4)]);
    expect(out.map((r) => `${r.repo.slice(-1)}${r.landedAt - T0}`)).toEqual(['b2', 'a3', 'b4', 'a5', 'a6']);
  });
});

describe('shownRecords and unlistedHeld', () => {
  const view = (name: string, numbers: number[]) => ({ repo: name, prs: numbers.map((number) => ({ number }) as PullRequestRow) }) as PrRepoView;
  const a5 = rec({ repo: 'futin/a', key: 'futin/a#5', number: 5 });
  const a6 = rec({ repo: 'futin/a', key: 'futin/a#6', number: 6 });
  const b7 = rec({ repo: 'futin/b', key: 'futin/b#7', number: 7 });

  it('keeps only the records whose repo is shown', () => {
    expect(shownRecords([a5, b7], [view('futin/a', [])]).map((r) => r.key)).toEqual(['futin/a#5']);
    expect(shownRecords([a5, b7], [])).toEqual([]);
  });

  it('returns a held record only when its shown repo no longer lists its PR', () => {
    // #5 is still listed (already a row), #6 is not (drawn from its snapshot), futin/b is not shown at all (drawn by neither layout).
    expect(unlistedHeld([a5, a6, b7], [view('futin/a', [5])]).map((r) => r.key)).toEqual(['futin/a#6']);
    // The same number in another repo does not count as listed.
    expect(unlistedHeld([b7], [view('futin/a', [7]), view('futin/b', [])]).map((r) => r.key)).toEqual(['futin/b#7']);
  });
});

describe('recordRepos', () => {
  it('names every repo a held record or a receipt belongs to, once', () => {
    const held = [rec({ repo: 'futin/a', key: 'futin/a#1' }), rec({ repo: 'futin/b', key: 'futin/b#2' })];
    const receipts = [rec({ repo: 'futin/b', key: 'futin/b#3' }), rec({ repo: 'zeta/c', key: 'zeta/c#4' })];
    expect([...recordRepos(held, receipts)].sort()).toEqual(['futin/a', 'futin/b', 'zeta/c']);
    expect(recordRepos([], []).size).toBe(0);
  });
});
