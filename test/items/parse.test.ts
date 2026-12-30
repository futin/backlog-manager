import { ItemParseError, clampPhase, deriveGroomed, parseElapsed, parseFrontmatter, sectionText } from '../../server/src/items/parse.util';

const BUG_GROOMED = `## Symptom

It breaks.

## Repro

Run it.

## Affects

src/a.ts:1

## Cause

The check uses < instead of <=.

## Fix

Use <=.
`;

const BUG_UNGROOMED = `## Symptom

It breaks.

## Cause

unknown

## Fix

unknown
`;

describe('parseFrontmatter', () => {
  it('parses fields, splits tags on commas, returns the body', () => {
    const { fm, body } = parseFrontmatter('---\nid: bug-1\ntitle: it breaks\ncreated: 2026-08-26\ntags: ui, board\n---\n\n## Symptom\n');
    expect(fm.fields.id).toBe('bug-1');
    expect(fm.fields.title).toBe('it breaks');
    expect(fm.tags).toEqual(['ui', 'board']);
    expect(body).toContain('## Symptom');
  });

  it('defaults tags to [] when absent', () => {
    expect(parseFrontmatter('---\nid: x-1\ntitle: t\n---\n').fm.tags).toEqual([]);
  });

  it('rejects a status: key — the directory is the status', () => {
    expect(() => parseFrontmatter('---\nid: x-1\nstatus: open\n---\n')).toThrow(ItemParseError);
  });

  it('rejects a missing opening or closing fence', () => {
    expect(() => parseFrontmatter('id: x-1\n---\n')).toThrow(ItemParseError);
    expect(() => parseFrontmatter('---\nid: x-1\n')).toThrow(ItemParseError);
  });

  // #910: a file saved with Windows line endings is a valid item, not a malformed one, and its body comes back LF.
  it('reads a CRLF file as its LF version: same fields, tags and body', () => {
    const lf = `---\nid: bug-1\ntitle: it breaks\ntags: ui, board\n---\n\n${BUG_GROOMED}`;
    const got = parseFrontmatter(lf.replace(/\n/g, '\r\n'));
    expect(got).toEqual(parseFrontmatter(lf));
    expect(got).toEqual({ fm: { fields: { id: 'bug-1', title: 'it breaks' }, tags: ['ui', 'board'] }, body: `\n${BUG_GROOMED}` });
  });
});

describe('sectionText', () => {
  it('returns the text between a heading and the next ## heading, trimmed', () => {
    expect(sectionText(BUG_GROOMED, 'Cause')).toBe('The check uses < instead of <=.');
  });

  it('returns the trailing section to end of body', () => {
    expect(sectionText(BUG_GROOMED, 'Fix')).toBe('Use <=.');
  });

  it('returns empty string for a heading the body lacks', () => {
    expect(sectionText(BUG_GROOMED, 'Plan')).toBe('');
  });

  it('matches headings case-insensitively', () => {
    expect(sectionText('## cause\n\nx\n', 'Cause')).toBe('x');
  });

  /* #348: the start match was already trimmed, the end match was not — so an indented heading was found as a START but read past as a BOUNDARY, and the
     section before it swallowed it. Cause then read as `## Fix\nreal fix`, filled and not unknown, and the board called a bug with an empty Cause groomed
     while the orchestrate gate (`extractSection`, which trims) refused it. */
  it('ends a section at an indented ## heading, as the orchestrate gate does', () => {
    const body = '## Cause\n\n  ## Fix\nreal fix\n';
    expect(sectionText(body, 'Cause')).toBe('');
    expect(deriveGroomed('bugs', body)).toBe(false);
  });

  it('still finds an indented heading as the start of its own section', () => {
    expect(sectionText('  ## Plan\nsteps\n', 'Plan')).toBe('steps');
  });

  /* #1045: a `## ` line inside a code fence is content. A bug that quotes the item template above its own `unknown` Cause and Fix read as groomed. */
  it('reads no heading inside a code fence', () => {
    const body = '## Symptom\n\n```\n## Cause\nquoted\n## Fix\nquoted\n```\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n';
    expect(sectionText(body, 'Cause')).toBe('unknown');
    expect(sectionText(body, 'Symptom')).toBe('```\n## Cause\nquoted\n## Fix\nquoted\n```');
    expect(deriveGroomed('bugs', body)).toBe(false);
  });

  // A rule ends the list, so the fence below it is a top-level one. Read with its `\r`, `---` was text of the list item and the quoted Plan groomed the task.
  it('ends a list at a rule in a CRLF body', () => {
    const body = ['## Goal', '', '- x', '---', '  ```', '## Plan', '', 'quoted', '  ```'];
    expect(deriveGroomed('tasks', body.join('\n'))).toBe(false);
    expect(deriveGroomed('tasks', body.join('\r\n'))).toBe(false);
  });

  // An issue body reaches the reader through `map-issue.ts` with whatever line endings GitHub stored.
  it('reads a fence in a CRLF body', () => {
    expect(sectionText('## Plan\r\n```\r\n## a\r\n```\r\nlast\r\n## Done when\r\n', 'Plan')).toBe('```\r\n## a\r\n```\r\nlast');
  });
});

describe('deriveGroomed', () => {
  it('bug with filled Cause and Fix is groomed', () => {
    expect(deriveGroomed('bugs', BUG_GROOMED)).toBe(true);
  });

  it('bug with unknown Cause/Fix (with or without a trailing period) is not', () => {
    expect(deriveGroomed('bugs', BUG_UNGROOMED)).toBe(false);
    expect(deriveGroomed('bugs', '## Cause\n\nUnknown.\n\n## Fix\n\nx\n')).toBe(false);
  });

  // The whole reason the sentinel is a pattern and not a string compare: an
  // exact match read every real ungroomed bug on the board as groomed, because
  // nobody writing "unknown" stops there. Both strings below are verbatim from
  // items that were showing an execute button.
  it('bug whose unknown keeps talking is still not groomed', () => {
    const cause = '## Cause\n\nunknown — likely just that `SessionList` receives the already\n' + 'filtered array.\n\n## Fix\n\nUse <=.\n';
    expect(deriveGroomed('bugs', cause)).toBe(false);

    const fix = '## Cause\n\nThe check uses < instead of <=.\n\n## Fix\n\n' + '**Unknown — gated on the repro above.** Three options are on the table.\n';
    expect(deriveGroomed('bugs', fix)).toBe(false);

    expect(deriveGroomed('bugs', '## Cause\n\nunknown. Needs grooming.\n\n## Fix\n\nx\n')).toBe(false);
    expect(deriveGroomed('bugs', '## Cause\n\n**Unknown**\n\n## Fix\n\nx\n')).toBe(false);
    expect(deriveGroomed('bugs', '## Cause\n\nunknown, so far.\n\n## Fix\n\nx\n')).toBe(false);
  });

  // The shape a careful capture actually writes, and the one the first version
  // of this pattern missed: the sentinel alone on its line, then a paragraph
  // saying why the answer is being deferred. Two open bugs looked like this
  // and both showed an execute button. Only spaces may sit between
  // the word and the newline — anything else on that line is prose about the
  // word, covered by the test below.
  it('bug whose unknown is followed by a deferral paragraph is not groomed', () => {
    const cause = '## Cause\n\nunknown\n\nThe mechanism is not in doubt \u2014 the digest covers\n' + 'one of three published paths.\n\n## Fix\n\nUse <=.\n';
    expect(deriveGroomed('bugs', cause)).toBe(false);

    const fix =
      '## Cause\n\nThe check uses < instead of <=.\n\n## Fix\n\nunknown\n\n' + 'Worth weighing when this is groomed:\n\n- hash all of PUBLISHED_PATHS\n';
    expect(deriveGroomed('bugs', fix)).toBe(false);

    expect(deriveGroomed('bugs', '## Cause\n\n**Unknown**\n\nThree shapes.\n\n## Fix\n\nx\n')).toBe(false);
    expect(deriveGroomed('bugs', '## Cause\n\nunknown   \n\nStill digging.\n\n## Fix\n\nx\n')).toBe(false);
  });

  // The other side of that bias. A cause is allowed to be about the word.
  it('bug whose Cause merely opens with the word is groomed', () => {
    const body = '## Cause\n\nUnknown option names reach renderFrontmatter and survive as\n' + 'strings.\n\n## Fix\n\nDrop them.\n';
    expect(deriveGroomed('bugs', body)).toBe(true);
  });

  // #494: `unknown` is not the only way a Fix says "not decided yet". ixray #58's Fix opened `Not decided — this is a spec-level gap…`, read as groomed, and
  // a tick spent a whole execute session on it to be refused. The sentinel is a vocabulary of deferrals now, under the same shape rules as the bare word.
  it('bug whose Fix is a deferral other than unknown is not groomed', () => {
    const fixes = [
      'Not decided — this is a spec-level gap, not an implementation defect, and\nneeds grooming before it is planned.',
      'TBD',
      '**TBD.**',
      'undecided\n\nWaiting on the contract.',
      'To be determined: depends on #12.',
      'Not yet decided.',
      'Needs design — two options below.',
      'NOT DECIDED',
    ];
    for (const fix of fixes) {
      expect([fix, deriveGroomed('bugs', `## Cause\n\nReal cause.\n\n## Fix\n\n${fix}\n`)]).toEqual([fix, false]);
    }
  });

  // The other side again: each deferral word may open a real fix, as long as more prose follows on the SAME line.
  it('bug whose Fix merely opens with a deferral word is groomed', () => {
    const fixes = [
      'Not decided by the caller, so default to stratified.',
      'TBD markers in the parser are stripped first.',
      'Undecided votes count as abstentions in tally().',
      'Use <=.',
    ];
    for (const fix of fixes) {
      expect([fix, deriveGroomed('bugs', `## Cause\n\nReal cause.\n\n## Fix\n\n${fix}\n`)]).toEqual([fix, true]);
    }
  });

  it('bug missing the sections entirely is not groomed', () => {
    expect(deriveGroomed('bugs', '## Symptom\n\nx\n')).toBe(false);
  });

  it('task with a Plan is groomed; without one is not', () => {
    expect(deriveGroomed('tasks', '## Goal\n\ng\n\n## Plan\n\n1. do it\n')).toBe(true);
    expect(deriveGroomed('tasks', '## Goal\n\ng\n\n## Plan\n\n## Test cases\n')).toBe(false);
  });

  // #627: groom now writes a `## Verify` checklist, and it is deliberately NOT part of groomed-ness — requiring it would flip every item groomed before it
  // existed to ungroomed and make the orchestrator gate skip them. Regression pins, green before and after: each fixture carries a filled Verify (two list
  // items), so together they prove Verify neither grants groomed-ness to an unplanned item nor is read when deciding it.
  const VERIFY = '## Verify\n\n- `pnpm test` exits 0\n- `grep -n x y` prints one line\n';

  it('task with a Plan and a filled ## Verify is groomed', () => {
    expect(deriveGroomed('tasks', `## Goal\n\ng\n\n## Plan\n\n1. do it\n\n## Done when\n\nd\n\n${VERIFY}`)).toBe(true);
  });

  it('task with an empty Plan is not groomed, however filled its ## Verify', () => {
    expect(deriveGroomed('tasks', `## Goal\n\ng\n\n## Plan\n\n## Done when\n\nd\n\n${VERIFY}`)).toBe(false);
  });

  it('bug with unknown Cause and Fix is not groomed, however filled its ## Verify', () => {
    expect(deriveGroomed('bugs', `## Cause\n\nunknown\n\n## Fix\n\nunknown\n\n${VERIFY}`)).toBe(false);
  });

  // The groom writes its one-line reason for the score under `## Points`, after `## Verify`. It is no part of groomed-ness either.
  it('task with a Plan and a ## Points line after its ## Verify is groomed, and the line alone does not groom a task', () => {
    const points = '## Points\n\nLike #31 and #40: one area, nothing unknown.\n';
    expect(deriveGroomed('tasks', `## Goal\n\ng\n\n## Plan\n\n1. do it\n\n## Done when\n\nd\n\n${VERIFY}\n${points}`)).toBe(true);
    expect(deriveGroomed('tasks', `## Goal\n\ng\n\n## Plan\n\n## Done when\n\nd\n\n${VERIFY}\n${points}`)).toBe(false);
  });

  it('ideas and out-of-scope have no groomed state', () => {
    expect(deriveGroomed('ideas', 'anything')).toBeNull();
    expect(deriveGroomed('out-of-scope', 'anything')).toBeNull();
  });
});

describe('clampPhase', () => {
  it('accepts groom', () => {
    expect(clampPhase('groom')).toBe('groom');
  });

  it('accepts execute', () => {
    expect(clampPhase('execute')).toBe('execute');
  });

  it('clamps an unrecognised value to empty rather than throwing', () => {
    expect(clampPhase('wat')).toBe('');
  });

  it('clamps an absent value to empty', () => {
    expect(clampPhase(undefined)).toBe('');
  });
});

describe('parseElapsed', () => {
  it('parses a plain digit string as whole seconds', () => {
    expect(parseElapsed('90')).toBe(90);
  });

  it('clamps a negative value to 0', () => {
    expect(parseElapsed('-5')).toBe(0);
  });

  it('clamps a fractional value to 0', () => {
    expect(parseElapsed('1.5')).toBe(0);
  });

  it('clamps scientific notation to 0', () => {
    expect(parseElapsed('1e3')).toBe(0);
  });

  it('clamps a non-numeric value to 0', () => {
    expect(parseElapsed('abc')).toBe(0);
  });

  it('clamps an empty string to 0', () => {
    expect(parseElapsed('')).toBe(0);
  });

  it('clamps an absent value to 0', () => {
    expect(parseElapsed(undefined)).toBe(0);
  });
});
