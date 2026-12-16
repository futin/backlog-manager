import { isJiraBuiltinModelKey, type JiraAction, type JiraModelEffort, type JiraSkill, type JiraStatusPayload } from '../../../shared/types';
import { EFFORTS, MODELS } from '../../../shared/agent';
import type { Settings } from './settings';

/**
 * The model and effort a Jira action stores, for the launch sheet to preselect. A `{ skill }` action reads the skill's own pair (an id the list no longer
 * holds reads `{}`, like any unset one); `execute`, `context` and `review` read their built-in entry of the status payload's `builtinModels` — absent on an
 * old server or a failed status read, which is every field unset, never an error, so the sheet degrades to Settings and is never blocked. Any other
 * built-in (`reply`) has no pair.
 */
export function actionModelEffort(action: JiraAction, skills: JiraSkill[], builtinModels: JiraStatusPayload['builtinModels'] | undefined): JiraModelEffort {
  if (typeof action !== 'string') {
    const skill = skills.find((k) => k.id === action.skill);
    return skill === undefined ? {} : pick(skill);
  }
  if (!isJiraBuiltinModelKey(action)) return {};
  return pick(builtinModels?.[action] ?? {});
}

const pick = (pair: JiraModelEffort): JiraModelEffort => ({
  ...(pair.model !== undefined ? { model: pair.model } : {}),
  ...(pair.effort !== undefined ? { effort: pair.effort } : {})
});

/**
 * What the sheet shows and sends: the reader's pick if they made one, else the current action's stored pair, else Settings' default — per field. `null`
 * alone is "untouched"; the select's `default` option stores `''`, which IS a pick and wins, so choosing `default` on a skill that stores `opus` stays
 * `default` (and sends no flag) instead of snapping back. Derived each render, never seeded, so a pair that arrives after mount still lands and switching
 * the action tile re-derives an untouched field.
 */
export function deriveModelEffort(
  picked: { model: string | null; effort: string | null },
  actionPair: JiraModelEffort,
  settings: Pick<Settings, 'dispatchDefaultModel' | 'dispatchDefaultEffort'>
): { model: string; effort: string } {
  return {
    model: picked.model ?? actionPair.model ?? settings.dispatchDefaultModel,
    effort: picked.effort ?? actionPair.effort ?? settings.dispatchDefaultEffort
  };
}

/**
 * A stored pair as the Skills card reads it: a value outside `MODELS`/`EFFORTS` (a hand-edited file, an alias a later build dropped) reads as ABSENT, so the
 * row and the editor fall back to `Settings default` for that field alone and never claim a pick the launch could not make.
 */
export function knownPair(pair: JiraModelEffort): { model: string; effort: string } {
  return {
    model: pair.model !== undefined && MODELS.includes(pair.model) ? pair.model : '',
    effort: pair.effort !== undefined && EFFORTS.includes(pair.effort) ? pair.effort : ''
  };
}

/** The pair as the row's quiet sub-line says it: `opus · high`, a missing half `default`, both missing `Settings default` (the sentence, not two words). */
export function pairLabel(pair: JiraModelEffort): string {
  const { model, effort } = knownPair(pair);
  if (model === '' && effort === '') return 'Settings default';
  return `${model || 'default'} · ${effort || 'default'}`;
}
