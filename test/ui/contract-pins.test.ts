import { postJiraMentions, postJiraWrite } from '../../client/src/lib/jira-api';
import { githubDown, jiraDown } from '../../client/src/lib/service-status';
import { TICK_CONFIG_KEYS, type TickConfigPatch } from '../../shared/types';

/**
 * Compile-time pins for the wire contracts #778 moved into `shared/types.ts`. The assertions that matter here are the `@ts-expect-error` lines: each one is a
 * shape a caller used to be able to send or pass because a body was typed `object`/`Record<string, string>` or a parameter was a plain `string`, and each
 * one must now be a type error. `pnpm run typecheck` covers `test/**`, so a loosened type makes the directive unused and the typecheck fails — that, not jest,
 * is the gate. Nothing below calls `fetch`: the calls sit inside functions that are never invoked, so the suite needs no network stub.
 */

// Never called — the bodies exist only for the compiler.
export function wrongShapes(): void {
  // @ts-expect-error — `JiraAccess` spells it `rate-limited`; an underscore variant must not type-check.
  jiraDown('rate_limited');
  // @ts-expect-error — `GithubAccess` is a closed union, not any string.
  githubDown(true, ['nope']);
  // @ts-expect-error — the key is `maxPlans`; `TickConfigPatch` is built from `TICK_CONFIG_KEYS`, so a near-miss is not a patch.
  const patch: TickConfigPatch = { maxPlan: 1 };
  void patch;
  // @ts-expect-error — `JiraIssueTransitionRequest` names the field `transitionId`.
  void postJiraWrite('transition', { key: 'PAY-1', transitionID: '31' });
  // @ts-expect-error — `assign` takes `JiraIssueAssignRequest`, which carries no transition.
  void postJiraWrite('assign', { key: 'PAY-1', transitionId: '31' });
  // @ts-expect-error — `JiraMentionsDismissRequest` names the field `commentIds`.
  void postJiraMentions('dismiss', { key: 'PAY-1', commentId: ['1'] });
}

// The right shapes still compile — a pin that only rejected would pass for a signature that rejects everything.
export function rightShapes(): void {
  void postJiraWrite('transition', { key: 'PAY-1', transitionId: '31' });
  void postJiraWrite('assign', { key: 'PAY-1' });
  void postJiraMentions('dismiss', { key: 'PAY-1', commentIds: ['1'] });
  void postJiraMentions('sweep', {});
  const patch: TickConfigPatch = { maxPlans: 1, lowRiskAutoMerge: true };
  void patch;
  void jiraDown('rate-limited');
  void githubDown(true, ['ok', null]);
}

describe('#778 contract pins', () => {
  it('is checked by the typecheck; at runtime the shared key list still names every tick setting', () => {
    expect([...TICK_CONFIG_KEYS]).toEqual(['haltAfter', 'maxPlans', 'maxPrs', 'lowRiskAutoMerge', 'maxUsage', 'maxPoints']);
    expect(typeof wrongShapes).toBe('function');
    expect(typeof rightShapes).toBe('function');
  });
});
