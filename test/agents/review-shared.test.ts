import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_REVIEW_CONFIG, REVIEW_FLAG, parseReviewConfig, reviewFlags, reviewWord, reviewerLabel } from '../../shared/agent';
import type { ReviewConfig } from '../../shared/types';

/** The reviewer config's shared helpers. `skills/backlog-review/tools/review.test.mjs` pins the twin in `review.mjs` against the same source. */
describe('parseReviewConfig', () => {
  const same = { ...DEFAULT_REVIEW_CONFIG, mode: 'same', same: { model: 'fable', effort: 'xhigh' } };

  it('accepts the default and a same config', () => {
    expect(parseReviewConfig(DEFAULT_REVIEW_CONFIG)).toEqual({ ok: true, config: DEFAULT_REVIEW_CONFIG });
    expect(parseReviewConfig(same)).toEqual({ ok: true, config: same });
  });

  it.each(['300', 300.5, 0, 10001, null])('rejects smallMaxLines %j', (n) => {
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, smallMaxLines: n })).toEqual({ ok: false, member: 'smallMaxLines' });
  });

  it('accepts both ends of the range', () => {
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, smallMaxLines: 1 }).ok).toBe(true);
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, smallMaxLines: 10000 }).ok).toBe(true);
  });

  // Optional, because every review.json and run file written before the cap existed has no such key; absent is the one spelling of "no cap" that comes out.
  it('takes maxGroups 1 to 50, and absent or null as no cap with no key', () => {
    for (const maxGroups of [1, 4, 50]) {
      expect(parseReviewConfig({ ...same, maxGroups })).toEqual({ ok: true, config: { ...same, maxGroups } });
    }
    for (const value of [same, { ...same, maxGroups: null }]) {
      const parsed = parseReviewConfig(value);
      expect(parsed).toEqual({ ok: true, config: same });
      expect(parsed.ok && 'maxGroups' in parsed.config).toBe(false);
    }
  });

  it.each(['4', 2.5, 0, 51, true])('rejects maxGroups %j', (maxGroups) => {
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, maxGroups })).toEqual({ ok: false, member: 'maxGroups' });
  });

  it('still names review for a missing key beside a cap', () => {
    const { smallMaxLines: _n, ...missing } = DEFAULT_REVIEW_CONFIG;
    expect(parseReviewConfig({ ...missing, maxGroups: 4 })).toEqual({ ok: false, member: 'review' });
  });

  it('names the failing member', () => {
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, big: { model: 'gpt', effort: null } })).toEqual({ ok: false, member: 'big.model' });
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, small: { model: null, effort: 'ultra' } })).toEqual({ ok: false, member: 'small.effort' });
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, mode: 'both' })).toEqual({ ok: false, member: 'mode' });
  });

  it('names a pair that is not an object, or has an extra or missing key', () => {
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, big: 'opus' })).toEqual({ ok: false, member: 'big' });
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, big: { model: null, effort: null, x: 1 } })).toEqual({ ok: false, member: 'big' });
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, same: { model: null } })).toEqual({ ok: false, member: 'same' });
  });

  it('names review itself for a non-object, an extra key or a missing pair', () => {
    expect(parseReviewConfig(null)).toEqual({ ok: false, member: 'review' });
    expect(parseReviewConfig([])).toEqual({ ok: false, member: 'review' });
    expect(parseReviewConfig({ ...DEFAULT_REVIEW_CONFIG, extra: 1 })).toEqual({ ok: false, member: 'review' });
    const { big: _big, ...missing } = DEFAULT_REVIEW_CONFIG;
    expect(parseReviewConfig(missing)).toEqual({ ok: false, member: 'review' });
  });
});

describe('reviewFlags', () => {
  it('spells the default config as split flags', () => {
    expect(reviewFlags(DEFAULT_REVIEW_CONFIG)).toEqual([
      '--review-mode', 'split', '--review-big-model', 'default', '--review-big-effort', 'default',
      '--review-small-model', 'sonnet', '--review-small-effort', 'default', '--review-small-max-lines', '300'
    ]);
  });

  it('spells a same config as mode, model and effort', () => {
    expect(reviewFlags({ ...DEFAULT_REVIEW_CONFIG, mode: 'same', same: { model: 'opus', effort: 'max' } })).toEqual([
      '--review-mode', 'same', '--review-model', 'opus', '--review-effort', 'max'
    ]);
  });

  // Last, and only when set: an installed skill older than the flag refuses it, so a config without a cap must not spell it.
  it('ends with the cap in both modes when one is set', () => {
    for (const mode of ['same', 'split'] as const) {
      const config = { ...DEFAULT_REVIEW_CONFIG, mode };
      expect(reviewFlags(config)).not.toContain('--review-max-groups');
      expect(reviewFlags({ ...config, maxGroups: 4 })).toEqual([...reviewFlags(config), '--review-max-groups', '4']);
    }
  });

  it('spells null as default', () => {
    expect(reviewFlags(null)).toEqual(['default']);
  });
});

/**
 * The seam between the two halves of the reviewer config: the board spells a config as flags with `reviewFlags`, and `backlog-review`'s `review.mjs config`
 * reads them back. Nothing else pins that the two agree on the flag NAMES — the twin-parity test in `review.test.mjs` pins the lists and the defaults — so a
 * flag renamed on one side only would pass every other suite and fail every pr-mode execute with an override at `scope` (final review M5).
 *
 * `BM_REVIEW_FILE` points at a path that does not exist, so no review.json on this machine leaks in (flags beat the file anyway; this makes it certain), and
 * `BM_REVIEW_HOME` at the same temp dir for the same reason. Flags carry only the active mode's members — `reviewFlags` writes no `same` pair in split mode and
 * no split members in same mode — and `review.mjs` fills the rest from its defaults, so each config below keeps its inactive members at the defaults: that is
 * the whole of what a round trip can carry.
 */
describe('reviewFlags → review.mjs config', () => {
  const REVIEW_MJS = join(__dirname, '..', '..', 'skills', 'backlog-review', 'tools', 'review.mjs');
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'bm-review-roundtrip-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const configs: [string, ReviewConfig][] = [
    ['same mode with a model and an effort', { ...DEFAULT_REVIEW_CONFIG, mode: 'same', same: { model: 'fable', effort: 'xhigh' } }],
    [
      'split mode with nulls in big and a non-default limit',
      { ...DEFAULT_REVIEW_CONFIG, big: { model: null, effort: null }, small: { model: 'haiku', effort: 'low' }, smallMaxLines: 75 }
    ],
    [
      'split mode with every field set',
      { ...DEFAULT_REVIEW_CONFIG, big: { model: 'opus', effort: 'max' }, small: { model: 'sonnet', effort: 'medium' }, smallMaxLines: 10000 }
    ],
    ['same mode with a cap', { ...DEFAULT_REVIEW_CONFIG, mode: 'same', maxGroups: 1 }],
    ['split mode with a cap', { ...DEFAULT_REVIEW_CONFIG, maxGroups: 50 }]
  ];

  it.each(configs)('reads %s back unchanged', (_name, config) => {
    const out = execFileSync(process.execPath, [REVIEW_MJS, 'config', ...reviewFlags(config)], {
      encoding: 'utf8',
      env: { ...process.env, BM_REVIEW_FILE: join(dir, 'absent', 'review.json'), BM_REVIEW_HOME: join(dir, 'reviews') }
    });
    expect(JSON.parse(out)).toEqual(config);
  });
});

describe('reviewerLabel', () => {
  it('reads the default', () => {
    expect(reviewerLabel(DEFAULT_REVIEW_CONFIG)).toBe('Reviewer: big Agent default · Default, small Sonnet · Default up to 300 lines');
  });

  it('reads a same config', () => {
    expect(reviewerLabel({ ...DEFAULT_REVIEW_CONFIG, mode: 'same', same: { model: 'fable', effort: 'xhigh' } })).toBe('Reviewer: Fable · XHigh');
  });

  it('ends with the cap when one is set', () => {
    expect(reviewerLabel({ ...DEFAULT_REVIEW_CONFIG, maxGroups: 4 })).toBe(
      'Reviewer: big Agent default · Default, small Sonnet · Default up to 300 lines, at most 4 reviewers'
    );
    expect(reviewerLabel({ ...DEFAULT_REVIEW_CONFIG, mode: 'same', maxGroups: 1 })).toBe('Reviewer: Agent default · Default, at most 1 reviewer');
  });

  it('reads an unset config', () => {
    expect(reviewerLabel(undefined)).toBe('Reviewer: default');
    expect(reviewerLabel(null)).toBe('Reviewer: default');
  });
});

// The one home of the Reviewer words (#533): the pickers and the Run detail line both read it, so these rows are what both surfaces print.
describe('reviewWord', () => {
  it.each<[string, string]>([
    ['xhigh', 'XHigh'],
    ['opus', 'Opus'],
    ['fable', 'Fable'],
    ['max', 'Max'],
    ['low', 'Low'],
    ['', '']
  ])('prints %j as %j', (input, expected) => {
    expect(reviewWord(input)).toBe(expected);
  });
});

describe('REVIEW_FLAG', () => {
  it('matches a review flag in a prompt', () => {
    expect(REVIEW_FLAG.test('run --review-model x')).toBe(true);
    expect(REVIEW_FLAG.test('`--review-mode`')).toBe(true);
  });

  it('does not match look-alikes', () => {
    expect(REVIEW_FLAG.test('--reviewed')).toBe(false);
    expect(REVIEW_FLAG.test('--preview-x')).toBe(false);
  });
});
