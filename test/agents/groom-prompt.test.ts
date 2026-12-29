import { COMMIT_RULE, FINISH_FLAG, REVIEW_FLAG } from '../../shared/agent';
import { composePrompt } from '../../server/src/agents/prompt.util';
import { groupPrompt, groupSessionName, orderByPaths } from '../../server/src/agents/groom-prompt.util';
import type { BacklogItem } from '../../shared/types';

/**
 * groom-prompt.test.ts — what a groom group's session is told, what it is called, and the order its items go in. Pure: the route that uses them is
 * `agents-dispatch-groom.test.ts`'s.
 *
 * The two markers are spelled out here rather than imported, because `skills/backlog-groom/SKILL.md` matches on these exact bytes and
 * `groom-group-skill.test.ts` holds the skill to the same ones.
 */

const IDS = ['#1041', '#1040', '#1039'];
/** The dashboard's own rule for a `-n` name, copied for the reason `agents-prompt.test.ts` gives: a name that fails it is dropped without an error. */
const DASHBOARD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
const DASHBOARD_NAME_CAP = 60;

describe('groupPrompt', () => {
  it('names the groom skill in the words a single launch uses', () => {
    const single = composePrompt({ id: '#1', title: 't', section: 'bugs' } as BacklogItem, 'groom');
    const words = 'Use the backlog-manager:backlog-groom skill on ';
    expect(single.startsWith(words)).toBe(true);
    expect(groupPrompt(IDS, 'group').startsWith(words)).toBe(true);
    expect(groupPrompt(IDS, 'finish').startsWith(words)).toBe(true);
  });

  it.each(['group', 'finish'] as const)('%s: lists every id in the given order and ends with the in-place commit rule', (kind) => {
    const prompt = groupPrompt(IDS, kind);
    expect(prompt).toContain('#1041 #1040 #1039');
    expect(prompt.endsWith(COMMIT_RULE)).toBe(true);
  });

  it.each(['group', 'finish'] as const)('%s: holds no slash command and no flag a skill would parse', (kind) => {
    const prompt = groupPrompt(IDS, kind);
    expect(prompt).not.toMatch(/(^|\s)\/[a-z]/);
    expect(prompt).not.toMatch(FINISH_FLAG);
    expect(prompt).not.toMatch(REVIEW_FLAG);
  });

  it('marks the two cases apart: a group never asks, a finish asks once before its first claim', () => {
    const group = groupPrompt(IDS, 'group');
    const finish = groupPrompt(IDS, 'finish');
    expect(group).toContain('[backlog-group]');
    expect(group).not.toContain('[backlog-group-finish]');
    expect(group).toMatch(/never ask/i);
    expect(finish).toContain('[backlog-group-finish]');
    expect(finish).not.toContain('[backlog-group]');
    expect(finish).toMatch(/one round/i);
    expect(finish).toMatch(/before (you claim any|the first claim)/i);
  });

  it('says one item as one item', () => {
    expect(groupPrompt(['bug-1'], 'finish')).toContain(' 1 item ');
    expect(groupPrompt(IDS, 'finish')).toContain(' 3 items ');
  });
});

describe('groupSessionName', () => {
  it.each([
    [['#1041', '#1040', '#1039'], 'groom 3 items 1041 1040 1039'],
    [['#1041'], 'groom 1 item 1041'],
    [['bug-1', 'idea-2'], 'groom 2 items bug-1 idea-2']
  ])('%j → %s', (ids, name) => {
    expect(groupSessionName(ids)).toBe(name);
    expect(name).toMatch(DASHBOARD_NAME_RE);
  });

  it('adds an id only while it fits whole, and still says how many there are', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `#${1000 + i}`);
    const name = groupSessionName(ids);
    expect(name.length).toBeLessThanOrEqual(DASHBOARD_NAME_CAP);
    expect(name).toMatch(DASHBOARD_NAME_RE);
    expect(name.startsWith('groom 40 items 1000 1001 ')).toBe(true);
    const shown = name.split(' ').slice(3);
    expect(shown).toEqual(ids.slice(0, shown.length).map((id) => id.slice(1)));
    // Full: one more id would not have fitted.
    expect(name.length + 5).toBeGreaterThan(DASHBOARD_NAME_CAP);
  });
});

describe('orderByPaths', () => {
  const it_ = (id: string, ...paths: string[]) => ({ id, body: paths.map((p) => `See \`${p}\`.`).join('\n') });

  it('keeps the input order when nothing is shared', () => {
    expect(orderByPaths([it_('A', 'src/a.ts'), it_('B', 'src/b.ts'), it_('C')])).toEqual(['A', 'B', 'C']);
  });

  it('puts an item that cites the same file next to the first one that does', () => {
    expect(orderByPaths([it_('A', 'src/a.ts'), it_('B', 'src/b.ts'), it_('C', 'src/a.ts:12')])).toEqual(['A', 'C', 'B']);
  });

  it('follows a chain, though its ends share nothing', () => {
    expect(orderByPaths([it_('A', 'src/a.ts'), it_('B'), it_('C', 'src/a.ts', 'src/c.ts'), it_('D', 'src/c.ts')])).toEqual(['A', 'C', 'D', 'B']);
  });

  it('prefers a neighbour of the item just placed over one of an earlier item', () => {
    const items = [it_('A', 'x.ts', 'y.ts'), it_('B', 'x.ts', 'z.ts'), it_('C', 'y.ts'), it_('D', 'z.ts')];
    expect(orderByPaths(items)).toEqual(['A', 'B', 'D', 'C']);
  });

  it('leaves an item with an empty body in its place', () => {
    expect(orderByPaths([it_('A', 'src/a.ts'), it_('B'), it_('C', 'src/c.ts')])).toEqual(['A', 'B', 'C']);
  });

  it('is deterministic, and changes nothing it was given', () => {
    const items = [it_('A', 'src/a.ts'), it_('B'), it_('C', 'src/a.ts')];
    const before = JSON.stringify(items);
    expect(orderByPaths(items)).toEqual(orderByPaths(items));
    expect(JSON.stringify(items)).toBe(before);
  });
});
