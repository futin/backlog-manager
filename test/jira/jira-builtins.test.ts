import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { JIRA_BUILTINS, JIRA_BUILTIN_LABELS, isJiraBuiltin, jiraActionParam, parseJiraAction, parseJiraActionParam } from '../../shared/types';

/**
 * #657: the four built-in Jira actions are ONE tuple, `JIRA_BUILTINS` (`shared/types.ts`), and every reader asks `isJiraBuiltin`. Before it the four words
 * were a hand-written `=== 'execute' || … || === 'reply'` chain at four sites, and `reply` arriving later had to find each one — a site it missed would have
 * labelled a reply link by its raw key, or refused it as an unknown action. The behaviour cases pin what the tuple feeds; the source case pins that no chain
 * comes back, which behaviour cannot see: a fresh chain that happens to list all four today is green until the fifth built-in.
 */
describe('the Jira built-in actions are one tuple', () => {
  it('lists the four built-ins, and the labels cover exactly those', () => {
    expect([...JIRA_BUILTINS]).toEqual(['execute', 'context', 'review', 'reply']);
    expect(Object.keys(JIRA_BUILTIN_LABELS).sort()).toEqual([...JIRA_BUILTINS].sort());
  });

  it('isJiraBuiltin accepts each built-in and nothing else', () => {
    for (const b of JIRA_BUILTINS) expect(isJiraBuiltin(b)).toBe(true);
    for (const raw of ['Execute', 'skill', 'skill:s_0123abcd', '', ' reply', 'reply ', 'branch', 'manual', null, undefined, 1, { skill: 's_0123abcd' }]) {
      expect(isJiraBuiltin(raw)).toBe(false);
    }
  });

  it('both parsers take every built-in, and the query form round-trips', () => {
    for (const b of JIRA_BUILTINS) {
      expect(parseJiraAction(b)).toBe(b);
      expect(parseJiraActionParam(b)).toBe(b);
      expect(parseJiraActionParam(jiraActionParam(b))).toBe(b);
    }
    expect(parseJiraAction('triage')).toBeNull();
    expect(parseJiraActionParam('triage')).toBeNull();
  });

  it('no source file spells the built-ins as a chain of comparisons', () => {
    const root = join(__dirname, '..', '..');
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name.startsWith('.')) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name)) {
          readFileSync(path, 'utf8')
            .split('\n')
            .forEach((line, i) => {
              // Three or more built-in words compared in one condition is the shape of a hand-kept copy of the list. Two is left alone on purpose:
              // `resolveJiraAction` (`client/src/lib/jira-actions.ts`) asks `execute || context` because those two are the only built-ins a default may be — a
              // deliberate subset, not the list.
              const words = line.match(/===\s*'(execute|context|review|reply)'/g) ?? [];
              if (words.length >= 3 && /\|\|/.test(line)) hits.push(`${relative(root, path)}:${i + 1}`);
            });
        }
      }
    };
    for (const dir of ['shared', 'client/src', 'server/src']) walk(join(root, dir));
    expect(hits).toEqual([]);
  });
});
