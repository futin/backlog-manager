/* backlog-groom's side of a group started from the board. The board composes two prompts that differ in one marker, and everything that marker means is prose
   in the skill: a headless session obeys it, and no compiler and no other suite reads it. So each rule is pinned by a phrase and named by what would be lost. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SKILL = join(__dirname, '..', '..', 'skills', 'backlog-groom');
const read = (...rel: string[]) => readFileSync(join(SKILL, ...rel), 'utf8');
const skill = read('SKILL.md');
const files = [
  ['SKILL.md', skill],
  ...readdirSync(join(SKILL, 'references')).map((name) => [`references/${name}`, read('references', name)]),
] as [string, string][];

/** One section, from its heading to the next one of the same or a higher level, whitespace flattened: these files are hard-wrapped, and a reflow changes no rule. */
function section(heading: string): string {
  const lines = skill.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) throw new Error(`backlog-groom/SKILL.md no longer has "${heading}"`);
  const level = /^#+/.exec(heading)![0].length;
  const length = lines.slice(start + 1).findIndex((l) => new RegExp(`^#{1,${level}} `).test(l));
  return lines.slice(start, length === -1 ? undefined : start + 1 + length).join('\n').replace(/\s+/g, ' ');
}

const headingOf = (prefix: string) => skill.split('\n').find((l) => l.startsWith(prefix)) ?? prefix;

describe('body files', () => {
  /* Two groom sessions on one machine that share a fixed path overwrite each other's text, and one item's plan lands on another's issue. */
  it.each(files)('%s names no fixed /tmp/ path', (_name, text) => {
    expect(text).not.toContain('/tmp/');
  });

  it('the tracker section makes one directory per session, and says why the literal path is typed', () => {
    const tracker = section('## In a tracker project');
    expect(tracker).toContain('mktemp -d');
    expect(tracker).toContain('a shell variable does not survive');
  });
});

describe('plan-check runs before any item is released', () => {
  it.each(['### Promote', '### Plan the fix', '## In a tracker project'])('%s runs it', (prefix) => {
    expect(section(headingOf(prefix))).toContain('plan-check');
  });

  it.each(['### Promote', '### Plan the fix'])('%s runs it before its own stop', (prefix) => {
    const text = section(headingOf(prefix));
    const check = text.indexOf('backlog.mjs" plan-check');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(text.indexOf('backlog.mjs" stop'));
  });

  const RULES: [string, string][] = [
    ['before you release any item', 'plan-check runs before any release, in a group or alone'],
    ["the new task's id after a promote", 'a promote checks the new task, not the idea it came from'],
    ['never for a reject', 'a reject has no plan to check'],
    ['fill the gaps and run it again', 'exit 4 means fill the gaps'],
    ['name it in your last message and release the item all the same', 'a gap nobody can fill never holds a claim'],
    ['a failed check, not a thin plan', 'any other non-zero exit is not read as a gap'],
  ];
  it.each(RULES)('keeps "%s" — %s', (needle) => {
    expect(section('## Check the plan before you release')).toContain(needle);
  });
});

describe('a group started from the board', () => {
  const RULES: [string, string][] = [
    ['`[backlog-group]`', 'the group marker'],
    ['`[backlog-group-finish]`', 'the finishing marker'],
    ['Never call AskUserQuestion', 'a group never asks'],
    ['in the order given', 'the order the server worked out is kept'],
    ['Leave an unclear item unclaimed', 'an unclear item is left, not guessed at'],
    ['whose answers lead to different plans', 'the first unclear case: an open question'],
    ['you think it should be rejected', 'the second unclear case: a reject'],
    ['it is clearly project-sized', 'the third unclear case: its size'],
    ['a doubt about size is settled as not project-sized', 'the project route is not taken on a doubt'],
    ['written into the plan', 'a choice with an obvious default is made, not left'],
    ['in one round before the first claim', 'the finishing session asks once, before it holds anything'],
    ['nobody answered for stays unclaimed', 'an unanswered item is left again'],
    ['needs a groom of its own', 'a project-sized item is named, not worked, in the finishing session'],
    ['is skipped and named, in all three cases', 'a held or groomed item never stops the others'],
  ];
  it.each(RULES)('keeps "%s" — %s', (needle) => {
    expect(section('## Several items in one session')).toContain(needle);
  });

  /* The size rule lives where the session reads it: a groom that reaches Promote's own "take the project" would otherwise follow it. */
  it('the project route names the exception a group makes', () => {
    expect(section(headingOf('### Promote'))).toContain('Under `[backlog-group]` the doubt goes the other way');
  });

  it('a typed prompt keeps the one round at the end', () => {
    expect(section('## Several items in one session')).toContain('ask about all of those in one round at the end');
  });
});
