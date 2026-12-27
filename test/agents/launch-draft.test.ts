import { buildDispatchRequest, lowRiskArmed, type LaunchDraft } from '../../client/src/lib/launch-draft';
import type { AgentDispatchRequest, ReviewConfig } from '../../shared/types';

/**
 * #936: the Board launch sheet's request as a pure function of its picks. `launch-sheet.test.tsx` presses the buttons and reads the body off the call; this
 * suite walks the picks that reach the body, one row each, as EXACT objects, because an extra key is what the server refuses (`finish` on a remote groom, a
 * base in place) and an absent one is what it silently defaults.
 */
const DRAFT: LaunchDraft = {
  itemPath: '/abs/alpha/backlog/tasks/open/task-12.md',
  action: 'execute',
  prompt: 'do it my way',
  permissionMode: 'acceptEdits',
  model: '',
  effort: '',
  remoteControl: true,
  hasFinish: true,
  finish: 'in-place',
  base: 'main',
  autoMerge: false,
  fix: false,
  lowRisk: false,
  reviewer: {},
  machine: {},
  surface: null
};
const COMMON = { itemPath: DRAFT.itemPath, action: 'execute' as const, prompt: 'do it my way', permissionMode: 'acceptEdits' as const, remoteControl: true };
const PR = { finish: 'pr' as const, base: 'main', autoMerge: false, fix: false };
const REVIEW = { mode: 'same' } as unknown as ReviewConfig;

const ROWS: [string, Partial<LaunchDraft>, AgentDispatchRequest][] = [
  ['an untouched execute names its finish', {}, { ...COMMON, finish: 'in-place' }],
  [
    'in place, picks made under PR and then abandoned stay behind',
    { base: 'develop', autoMerge: true, fix: true, lowRisk: true, reviewer: { review: REVIEW } },
    { ...COMMON, finish: 'in-place' }
  ],
  ['a PR carries its base and every toggle', { finish: 'pr' }, { ...COMMON, ...PR, lowRiskAutoMerge: false }],
  ['another base', { finish: 'pr', base: 'develop' }, { ...COMMON, ...PR, base: 'develop', lowRiskAutoMerge: false }],
  ['auto-merge with fix', { finish: 'pr', autoMerge: true, fix: true }, { ...COMMON, ...PR, autoMerge: true, fix: true, lowRiskAutoMerge: false }],
  ['fix without auto-merge is sent off', { finish: 'pr', fix: true }, { ...COMMON, ...PR, lowRiskAutoMerge: false }],
  ['auto-merge if low-risk', { finish: 'pr', lowRisk: true }, { ...COMMON, ...PR, lowRiskAutoMerge: true }],
  ['an explicit auto-merge beats it', { finish: 'pr', autoMerge: true, lowRisk: true }, { ...COMMON, ...PR, autoMerge: true, lowRiskAutoMerge: false }],
  ['a reviewer picked for this launch', { finish: 'pr', reviewer: { review: REVIEW } }, { ...COMMON, ...PR, lowRiskAutoMerge: false, review: REVIEW }],
  ['a groom on home, in place', { action: 'groom' }, { ...COMMON, action: 'groom', finish: 'in-place' }],
  ['a groom’s PR has no low-risk key', { action: 'groom', finish: 'pr', lowRisk: true }, { ...COMMON, ...PR, action: 'groom' }],
  [
    'a launch with no Finish picker (a remote groom) sends none of its keys',
    { action: 'groom', hasFinish: false, finish: 'pr', autoMerge: true, fix: true, lowRisk: true, machine: { machine: 'Pro' } },
    { ...COMMON, action: 'groom', machine: 'Pro' }
  ],
  ['a remote execute names its machine', { machine: { machine: 'Pro' } }, { ...COMMON, finish: 'in-place', machine: 'Pro' }],
  ['an Open in pick', { surface: 'desktop' }, { ...COMMON, finish: 'in-place', surface: 'desktop' }],
  ['a model and an effort', { model: 'opus', effort: 'high' }, { ...COMMON, finish: 'in-place', model: 'opus', effort: 'high' }],
  ['one of the two alone', { effort: 'high' }, { ...COMMON, finish: 'in-place', effort: 'high' }]
];

describe('buildDispatchRequest', () => {
  // `toStrictEqual`, not `toEqual`: a key present with `undefined` is a rule that leaked, even though JSON would drop it.
  it.each(ROWS)('%s', (_what, over, expected) => {
    expect(buildDispatchRequest({ ...DRAFT, ...over })).toStrictEqual(expected);
  });
});

describe('lowRiskArmed', () => {
  it('is an execute’s alone, and only while auto-merge is off', () => {
    expect(lowRiskArmed({ action: 'execute', autoMerge: false, lowRisk: true })).toBe(true);
    expect(lowRiskArmed({ action: 'execute', autoMerge: true, lowRisk: true })).toBe(false);
    expect(lowRiskArmed({ action: 'execute', autoMerge: false, lowRisk: false })).toBe(false);
    expect(lowRiskArmed({ action: 'groom', autoMerge: false, lowRisk: true })).toBe(false);
  });
});
