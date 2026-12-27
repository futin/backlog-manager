import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { JIRA_BUILTINS, JIRA_BUILTIN_LABELS, JIRA_BUILTIN_TILE_LABELS, isJiraBuiltin, jiraActionParam, parseJiraAction, parseJiraActionParam } from '../../shared/types';

/**
 * #657: the four built-in Jira actions are ONE tuple, `JIRA_BUILTINS` (`shared/types.ts`), and every reader asks `isJiraBuiltin`. Before it the four words
 * were a hand-written `=== 'execute' || … || === 'reply'` chain at four sites, and `reply` arriving later had to find each one — a site it missed would have
 * labelled a reply link by its raw key, or refused it as an unknown action. The behaviour cases pin what the tuple feeds; the source case pins that no chain
 * comes back, which behaviour cannot see: a fresh chain that happens to list all four today is green until the fifth built-in.
 */
/** Whether `line` compares three or more built-in words in one chain: `=== …` joined by `||`, or `!== …` joined by `&&`. */
function chainsBuiltins(line: string): boolean {
  const equal = line.match(/===\s*'(execute|context|review|reply)'/g) ?? [];
  const unequal = line.match(/!==\s*'(execute|context|review|reply)'/g) ?? [];
  return (equal.length >= 3 && /\|\|/.test(line)) || (unequal.length >= 3 && /&&/.test(line));
}

describe('the Jira built-in actions are one tuple', () => {
  it('lists the four built-ins, and the labels cover exactly those', () => {
    expect([...JIRA_BUILTINS]).toEqual(['execute', 'context', 'review', 'reply']);
    expect(Object.keys(JIRA_BUILTIN_LABELS).sort()).toEqual([...JIRA_BUILTINS].sort());
  });

  it('the launch sheet’s tiles have short titles of their own, for the two built-ins it offers', () => {
    expect(JIRA_BUILTIN_TILE_LABELS).toEqual({ execute: 'End to end', context: 'Ticket loaded' });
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

  it('the chain detector sees both spellings and leaves a pair alone', () => {
    expect(chainsBuiltins("a === 'execute' || a === 'context' || a === 'review'")).toBe(true);
    expect(chainsBuiltins("if (a !== 'execute' && a !== 'context' && a !== 'review') return {};")).toBe(true);
    expect(chainsBuiltins("a === 'execute' || a === 'reply'")).toBe(false);
    expect(chainsBuiltins("a !== 'execute' && a !== 'reply'")).toBe(false);
    // Mixed operators are not one list's copy: `!==` words joined by `||` is always true, and that bug is not this guard's.
    expect(chainsBuiltins("a !== 'execute' || a !== 'context' || a !== 'review'")).toBe(false);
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
              // Three or more built-in words compared in one condition is the shape of a hand-kept copy of the list. Two is left alone on purpose: a pair
              // is a deliberate subset, not the list. Both spellings: `=== … ||` asks "is it one of these", and `!== … &&` asks "is it none of these" —
              // the same copy negated, which the guard missed until #811 found one in `client/src/lib/jira-model-effort.ts`.
              if (chainsBuiltins(line)) hits.push(`${relative(root, path)}:${i + 1}`);
            });
        }
      }
    };
    for (const dir of ['shared', 'client/src', 'server/src']) walk(join(root, dir));
    expect(hits).toEqual([]);
  });
});
