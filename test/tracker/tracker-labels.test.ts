import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  IN_REVIEW_LABEL,
  PLAN_REVIEW_LABEL,
  POINTS_LABELS,
  QUEUED_LABEL,
  TRACKER_LABELS,
  TRACKER_LABEL_NAMES,
  TYPE_LABELS,
  pointsLabel,
  pointsOnIssue
} from '../../server/src/tracker/labels';

/**
 * The label set has one home — `server/src/tracker/labels.ts` — and one place
 * that cannot import it: `skills/backlog/tools/backlog.mjs`, whose `connect`
 * command writes four issue forms that each pre-apply a `type:*` label.
 *
 * A skill's `tools/` is installed as a standalone copy of what was pushed,
 * with no build step and no path back into `server/`, and `.claude/rules/tracker.md` forbids
 * one skill's tools reaching into another's for exactly that reason. So the
 * agreement between the two lists is enforced the other way round: this suite
 * reads the SKILL'S SOURCE as text and asserts the labels its forms apply are
 * exactly the four this build's mapping reads. A comment asking two files to
 * stay in step is what drifts; a red test is what does not.
 *
 * The same technique the cross-skill prose guards in
 * `skills/backlog/tools/backlog.test.mjs` already use — read the other file,
 * never import it.
 */
const CONNECT_SOURCE = readFileSync(join(__dirname, '..', '..', 'skills', 'backlog', 'tools', 'backlog.mjs'), 'utf8');

/** Every `label: 'type:…'` the issue-form table assigns. Matched on the text
 *  rather than by importing the table, because importing it is precisely what
 *  the boundary rules out. */
function formLabels(): string[] {
  return [...CONNECT_SOURCE.matchAll(/label:\s*'(type:[a-z]+)'/g)].map((m) => m[1]).sort();
}

describe('the seventeen labels', () => {
  it('names exactly the set spec §5.2 lists, plus orchestrator:queued, in-review, plan-review and the six points labels last', () => {
    expect(TRACKER_LABEL_NAMES).toEqual([
      'type:bug',
      'type:idea',
      'type:task',
      'type:refactor',
      'kind:chore',
      'kind:debt',
      'runner-fix',
      'in-progress',
      'orchestrator:queued',
      'in-review',
      'plan-review',
      'points:1',
      'points:2',
      'points:3',
      'points:5',
      'points:8',
      'points:13'
    ]);
    expect(TRACKER_LABELS).toHaveLength(17);
  });

  /* The ninth label arrived with the orchestrator:queued spec (§1), appended
     rather than inserted so the bootstrap's diff against an existing repo is
     exactly one create. Its name has one spelling, exported, so the write
     route and the Stop sweep import it instead of repeating the string. */
  it('carries orchestrator:queued, exported as QUEUED_LABEL with the description the spec fixes', () => {
    expect(QUEUED_LABEL).toBe('orchestrator:queued');
    expect(TRACKER_LABELS[8]).toEqual({
      name: QUEUED_LABEL,
      color: expect.stringMatching(/^[0-9a-f]{6}$/),
      description: "In a live orchestrator run's queue, not yet picked up — a plan, not a claim"
    });
  });

  /* The tenth arrived with the execute pr-mode spec (decision 9), appended for
     the same reason the ninth was: the bootstrap's diff against an existing
     repo is exactly one create. Unlike the queued label it IS read by gates. */
  it('carries in-review, exported as IN_REVIEW_LABEL with the description the spec fixes', () => {
    expect(IN_REVIEW_LABEL).toBe('in-review');
    expect(TRACKER_LABELS[9]).toEqual({
      name: IN_REVIEW_LABEL,
      color: expect.stringMatching(/^[0-9a-f]{6}$/),
      description: 'A PR for this item is open — the work lands when it merges'
    });
  });

  /* The eleventh arrived with backlog-tick: a plan written unattended carries it until a human removes it. Appended, like the two before it, so the
     bootstrap's diff against an existing repo is exactly one create. */
  it('the eleventh label is plan-review, after in-review', () => {
    expect(PLAN_REVIEW_LABEL).toBe('plan-review');
    expect(TRACKER_LABELS[10]).toEqual({
      name: 'plan-review',
      color: expect.stringMatching(/^[0-9a-f]{6}$/),
      description: 'A plan written unattended — remove this label to approve it for execution'
    });
    expect(TRACKER_LABELS[9].name).toBe('in-review');
  });

  /* The last six are the story points, one label per value. Appended like the three before them, so a bootstrapped repo's diff is exactly six creates. Their
     names are built from the shared value list, and spelled out here so that a changed list is a red test and not a silent new label. */
  it('ends with the six points labels, ascending', () => {
    expect(POINTS_LABELS).toEqual(['points:1', 'points:2', 'points:3', 'points:5', 'points:8', 'points:13']);
    expect(TRACKER_LABEL_NAMES.slice(-6)).toEqual([...POINTS_LABELS]);
    expect(pointsLabel(13)).toBe('points:13');
  });

  it('reads only our six points labels off an issue, ascending as numbers', () => {
    expect(pointsOnIssue(['ui', 'points:13', 'points:4', 'points:2', 'points:05', 'points:'])).toEqual([2, 13]);
    expect(pointsOnIssue(['ui'])).toEqual([]);
  });

  it('gives every label a colour and a description GitHub will accept', () => {
    for (const label of TRACKER_LABELS) {
      expect(label.color).toMatch(/^[0-9a-f]{6}$/);
      expect(label.description.length).toBeGreaterThan(0);
      // GitHub truncates a label description past 100 characters, which would
      // make the created label differ from the one this file describes.
      expect(label.description.length).toBeLessThanOrEqual(100);
    }
  });

  it('agrees with the type labels the connect command’s issue forms apply', () => {
    expect(formLabels()).toEqual([...TYPE_LABELS].sort());
  });

  it('keeps out-of-scope off the type list, because it is a closed state and not a type', () => {
    expect(TYPE_LABELS).not.toContain('type:out-of-scope');
    // The state a rejected issue reaches is `closed` with a reason other than
    // `completed`; its type label stays on it so the original type is
    // recoverable (spec §5.3).
    expect(TRACKER_LABEL_NAMES.filter((n) => n.startsWith('type:'))).toEqual([...TYPE_LABELS]);
  });
});
