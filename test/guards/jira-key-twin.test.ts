import { JIRA_KEY_RE, isJiraKey } from '../../shared/types';
import { runMjs } from '../helpers/mjs-twin';

/**
 * #657: what counts as a Jira issue key is written twice — `JIRA_KEY_RE` in `shared/types.ts`, behind `isJiraKey` (every route that takes a key, the JQL
 * quoting, the deep link), and a hand copy in `skills/jira/tools/jira.mjs`, behind `normaliseKey`, because a skill's `tools/` imports nothing from `shared/`.
 * Before this guard only the copy's comment held them together. A copy that grew looser would send the server a key it then answers 400; one that grew
 * stricter would refuse, before any request, a key the board shows and links — and either drift is invisible until somebody types that key.
 *
 * Two checks: the pattern itself (`.source` and `.flags` — the `m`-flag point in both comments is a flags question, so it is compared), and the answer each
 * copy gives over the same rows, every answer stated by hand in `ROWS`. A red case means the copies disagree — change BOTH, never only the side this suite
 * reads.
 */
const ROWS: Array<[string, boolean]> = [
  ['PAY-131', true],
  ['TIMIFY-1', true],
  ['A1-2', true],
  ['A_B-3', true],
  ['a-1', false],
  ['pay-1', false],
  ['PAY-', false],
  ['-1', false],
  ['P-1', false],
  ['PAY-1a', false],
  ['PAY 1', false],
  ['PAY-1\n', false],
  ['1PAY-1', false],
  ['', false],
];

describe('a Jira key is one pattern in shared/types.ts and jira.mjs', () => {
  const tool = runMjs<{ source: string; flags: string; answers: boolean[] }>(
    { jira: 'skills/jira/tools/jira.mjs' },
    'return { source: m.jira.JIRA_KEY_RE.source, flags: m.jira.JIRA_KEY_RE.flags, answers: input.map((k) => m.jira.JIRA_KEY_RE.test(k)) };',
    ROWS.map(([key]) => key)
  );

  it('jira.mjs holds the same pattern, flags included', () => {
    expect({ source: tool.source, flags: tool.flags }).toEqual({ source: JIRA_KEY_RE.source, flags: JIRA_KEY_RE.flags });
  });

  it.each(ROWS.map(([key, want], i) => [JSON.stringify(key), want, key, i] as const))('%s is a key: %s, on both sides', (_label, want, key, i) => {
    expect({ shared: isJiraKey(key), tool: tool.answers[i] }).toEqual({ shared: want, tool: want });
  });
});
