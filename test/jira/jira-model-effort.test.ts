import { actionModelEffort, deriveModelEffort } from '../../client/src/lib/jira-model-effort';
import type { JiraSkill } from '../../shared/types';

const skill = (id: string, over: Partial<JiraSkill> = {}): JiraSkill => ({ id, name: id, prompt: '/x {key}', group: 'run', ...over });

describe('actionModelEffort', () => {
  it('reads a skill action from the skill, and an unknown skill id as unset', () => {
    const skills = [skill('s_1', { model: 'sonnet', effort: 'medium' }), skill('s_2', { model: 'opus', effort: 'max' })];
    expect(actionModelEffort({ skill: 's_1' }, skills, {})).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(actionModelEffort({ skill: 's_2' }, skills, {})).toEqual({ model: 'opus', effort: 'max' });
    expect(actionModelEffort({ skill: 's_gone' }, skills, {})).toEqual({});
  });

  it('reads execute, context and review from builtinModels, and a missing payload or entry as unset', () => {
    const builtin = { execute: { model: 'opus' }, review: { model: 'haiku', effort: 'medium' } };
    expect(actionModelEffort('execute', [], builtin)).toEqual({ model: 'opus' });
    expect(actionModelEffort('review', [], builtin)).toEqual({ model: 'haiku', effort: 'medium' });
    expect(actionModelEffort('context', [], builtin)).toEqual({});
    expect(actionModelEffort('context', [], undefined)).toEqual({});
  });

  it('gives any other built-in no pair', () => {
    expect(actionModelEffort('reply' as never, [], { execute: { model: 'opus' } })).toEqual({});
  });
});

describe('deriveModelEffort', () => {
  const settings = { dispatchDefaultModel: 'opus', dispatchDefaultEffort: 'high' };

  it('falls back from pick to the action pair to Settings, per field', () => {
    expect(deriveModelEffort({ model: null, effort: null }, { model: 'sonnet' }, settings)).toEqual({ model: 'sonnet', effort: 'high' });
    expect(deriveModelEffort({ model: 'haiku', effort: null }, { model: 'sonnet', effort: 'low' }, settings)).toEqual({ model: 'haiku', effort: 'low' });
  });

  it('treats an empty pick as a pick: the explicit default wins over the pair', () => {
    expect(deriveModelEffort({ model: '', effort: null }, { model: 'opus' }, settings)).toEqual({ model: '', effort: 'high' });
  });
});
