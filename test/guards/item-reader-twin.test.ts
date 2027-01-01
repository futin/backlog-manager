import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { deriveGroomed, headingLines, parseFrontmatter, parsePoints } from '../../server/src/items/parse.util';
import { POINTS } from '../../shared/types';
import { runMjs } from '../helpers/mjs-twin';

const REPO = join(__dirname, '..', '..');

/**
 * #910: an item file is split into frontmatter and body by five hand copies of one rule — the server's `parseFrontmatter`, `backlog.mjs`'s `parseFrontmatter`,
 * `orchestrate.mjs`'s `parseItemForGate` and `itemFrontmatterHasKey`, and `tick-lib.mjs`'s `readFrontmatter`. A skill's `tools/` imports nothing from `server/`
 * and nothing from another skill, so the copies cannot share code; until this guard only their comments named each other, and a file with Windows line endings
 * was read five ways. The worst of them failed open: the tick saw no frontmatter at all, so a plan still marked `plan-review` was executed.
 *
 * The rule: `\r\n` is `\n` before anything is split, a file opens with a `---` line and closes its block with another, and text that does not is REFUSED. How a
 * reader refuses is its own business and the adapters below map it — the server and `backlog.mjs` throw, the tick answers `complete: false`, the orchestrate
 * gate answers an empty body (which its gate then calls ungroomed; every text here has a body, so an empty one means nothing else).
 *
 * `itemFrontmatterHasKey` answers one question, "is this key there", so it is checked against each case's `keys`. It has one deliberate difference: on a block
 * that never closes it still reports a key it saw. `orchestrate.mjs abort` force-removes a worktree whose item carries no `phase:`, so answering "no" for a
 * file it could not finish reading would destroy uncommitted work; "yes" leaves the tree for a person.
 *
 * `groomed` is read out of sections, and a `## ` line in a code fence is content, never a heading (#1045): the fenced cases below hold a quoted template or a
 * shell comment, and `HEADING_CASES` runs the rule itself, `headingLines`, through every copy.
 *
 * Every answer is stated by hand in `CASES`. A red case means the copies disagree — change ALL FIVE, never only the side this suite reads.
 */
type Answer = { title: string; runnerFix: boolean; planReview: boolean; groomed: boolean; body: string };

type Case = {
  name: string;
  section: 'tasks' | 'bugs';
  text: string;
  want: Answer | 'refused';
  /** Which of `KEYS` a reader that only looks for a key must find. */
  keys: string[];
};

const KEYS = ['title', 'runner-fix', 'plan-review'];

const crlf = (text: string): string => text.replace(/\n/g, '\r\n');

const TASK_FRONT = '---\nid: task-1\ntitle: Read it: the same way\nrunner-fix: true\nplan-review: true\n---\n';
const TASK_BODY = '\n## Goal\n\nOne answer.\n\n## Plan\n\n1. Do the work.\n\n## Done when\n\nIt is done.\n';
const TASK: Answer = { title: 'Read it: the same way', runnerFix: true, planReview: true, groomed: true, body: TASK_BODY };

const task = (mark: string): string => `---\nid: task-1\ntitle: t\n${mark}\n---\n${TASK_BODY}`;

const BUG_FRONT = '---\nid: bug-1\ntitle: b\n---\n';
const BUG_BODY = '## Symptom\n\nIt breaks.\n\n## cause\n\nThe loop never exits.\n\n  ## Fix\n\nBreak out of it.\n';
const BUG_RAW_BODY = BUG_BODY.replace('Break out of it.', 'unknown');
const BUG: Answer = { title: 'b', runnerFix: false, planReview: false, groomed: true, body: BUG_BODY };

/** A code fence: three backticks, kept out of the bodies below so they can sit in template literals. */
const F = '```';

const fencedBug = (open: string, close: string, quoted: string, cause: string, fix: string): string =>
  `## Symptom\n\nThe template:\n\n${open}\n${quoted}\n${close}\n\n## Cause\n\n${cause}\n\n## Fix\n\n${fix}\n`;
const QUOTED = '## Cause\n\nquoted\n\n## Fix\n\nquoted';

// The orchestrate gate does not look at `## Cause`, so Cause and Fix get the same answer in every one of these.
const fencedBugCase = (name: string, body: string, groomed: boolean, text = BUG_FRONT + body): Case => ({
  name,
  section: 'bugs',
  text,
  want: { ...BUG, groomed, body },
  keys: ['title']
});

const QUOTED_BODY = fencedBug(F, F, QUOTED, 'unknown', 'unknown');
const FENCED_PLAN_BODY = `## Goal\n\nThe template:\n\n${F}\n## Plan\n\n1. Quoted.\n${F}\n\n## Plan\n\n## Done when\n\nIt is done.\n`;
const RULED_PLAN_BODY = `## Goal\n\n- x\n---\n  ${F}\n## Plan\n\nquoted\n  ${F}\n`;

const FENCED_CASES: Case[] = [
  fencedBugCase('a bug whose filled ## Cause and ## Fix are only quoted in a fence', QUOTED_BODY, false),
  fencedBugCase('that bug in CRLF', QUOTED_BODY, false, crlf(BUG_FRONT + QUOTED_BODY)),
  fencedBugCase('that bug with a ~~~ fence', fencedBug('~~~', '~~~', QUOTED, 'unknown', 'unknown'), false),
  fencedBugCase(
    'that bug with a four-backtick fence holding a three-backtick one',
    fencedBug('````md', '````', `${F}\n${QUOTED}\n${F}\n\n${QUOTED}`, 'unknown', 'unknown'),
    false
  ),
  fencedBugCase('a bug that quotes the template and is filled in', fencedBug(F, F, QUOTED, 'The loop never exits.', 'Break out of it.'), true),
  {
    name: 'a task whose filled ## Plan is only quoted in a fence',
    section: 'tasks',
    text: `---\nid: task-1\ntitle: t\n---\n${FENCED_PLAN_BODY}`,
    want: { title: 't', runnerFix: false, planReview: false, groomed: false, body: FENCED_PLAN_BODY },
    keys: ['title']
  },
  ...[RULED_PLAN_BODY, crlf(RULED_PLAN_BODY)].map(
    (body, i): Case => ({
      name: `a task whose ## Plan is only quoted in a fence under a rule that ends a list${i === 1 ? ', in CRLF' : ''}`,
      section: 'tasks',
      text: `---\nid: task-1\ntitle: t\n---\n${body}`,
      want: { title: 't', runnerFix: false, planReview: false, groomed: false, body: RULED_PLAN_BODY },
      keys: ['title']
    })
  ),
  fencedBugCase(
    'a bug whose ## Cause holds a fence that opens on a list marker',
    `## Cause\n\n- ${F}sh\n  pnpm test\n  ${F}\n\n## Fix\n\nBreak out of it.\n`,
    true
  ),
  fencedBugCase(
    'a bug with a fence never closed before its ## Cause and ## Fix',
    `## Symptom\n\n${F}\npnpm test\n\n## Cause\n\nThe loop never exits.\n\n## Fix\n\nBreak out of it.\n`,
    false
  )
];

/**
 * A tracker body keeps its groom anchor as an HTML comment on its last line, so it lands in the last section, and the readers are handed the body with it. The
 * comment draws as nothing: counted as content, an empty `## Plan` or `## Fix` passed the gate and every `deriveGroomed`.
 */
const ANCHOR = '\n<!-- bm:groomed-at abcdef1 -->\n';
const anchored = (name: string, section: Case['section'], body: string, groomed: boolean): Case[] =>
  [body, crlf(body)].map((text, i) => ({
    name: `${name}${i === 1 ? ', in CRLF' : ''}`,
    section,
    text: `---\ntitle: t\n---\n${text}`,
    want: { title: 't', runnerFix: false, planReview: false, groomed, body },
    keys: ['title']
  }));
const ANCHORED_CASES: Case[] = [
  ...anchored('a task whose last section is an empty ## Plan over the groom anchor', 'tasks', `## Plan\n${ANCHOR}`, false),
  ...anchored('a bug whose last section is an empty ## Fix over the groom anchor', 'bugs', `## Cause\n\nA loop.\n\n## Fix\n${ANCHOR}`, false),
  ...anchored('a task whose filled ## Plan is over the groom anchor', 'tasks', `## Plan\n\n1. Do the work.\n${ANCHOR}`, true)
];

const CASES: Case[] = [
  { name: 'an LF task with both marks', section: 'tasks', text: TASK_FRONT + TASK_BODY, want: TASK, keys: KEYS },
  { name: 'the same task in CRLF', section: 'tasks', text: crlf(TASK_FRONT + TASK_BODY), want: TASK, keys: KEYS },
  { name: 'LF frontmatter over a CRLF body', section: 'tasks', text: TASK_FRONT + crlf(TASK_BODY), want: TASK, keys: KEYS },
  { name: 'CRLF frontmatter over an LF body', section: 'tasks', text: crlf(TASK_FRONT) + TASK_BODY, want: TASK, keys: KEYS },
  {
    name: 'a bare plan-review: in CRLF',
    section: 'tasks',
    text: crlf(task('plan-review:')),
    want: { title: 't', runnerFix: false, planReview: true, groomed: true, body: TASK_BODY },
    keys: ['title', 'plan-review']
  },
  {
    name: 'plan-review: False in CRLF',
    section: 'tasks',
    text: crlf(task('plan-review: False')),
    want: { title: 't', runnerFix: false, planReview: false, groomed: true, body: TASK_BODY },
    keys: ['title', 'plan-review']
  },
  { name: 'a bug with a lower-case ## cause and an indented ## Fix', section: 'bugs', text: BUG_FRONT + BUG_BODY, want: BUG, keys: ['title'] },
  { name: 'that bug in CRLF', section: 'bugs', text: crlf(BUG_FRONT + BUG_BODY), want: BUG, keys: ['title'] },
  {
    name: 'that bug in CRLF with its indented ## Fix unknown',
    section: 'bugs',
    text: crlf(BUG_FRONT + BUG_RAW_BODY),
    want: { ...BUG, groomed: false, body: BUG_RAW_BODY },
    keys: ['title']
  },
  { name: 'no opening ---', section: 'tasks', text: (TASK_FRONT + TASK_BODY).slice('---\n'.length), want: 'refused', keys: [] },
  { name: 'a byte-order mark before the opening ---', section: 'tasks', text: `\uFEFF${TASK_FRONT}${TASK_BODY}`, want: 'refused', keys: [] },
  { name: 'no closing ---', section: 'tasks', text: TASK_FRONT.replace(/---\n$/, '') + TASK_BODY, want: 'refused', keys: KEYS },
  { name: 'no closing --- in CRLF', section: 'tasks', text: crlf(TASK_FRONT.replace(/---\n$/, '') + TASK_BODY), want: 'refused', keys: KEYS },
  ...FENCED_CASES,
  ...ANCHORED_CASES
];

const FULL_READERS = ['server parseFrontmatter', 'backlog.mjs parseFrontmatter', 'orchestrate.mjs parseItemForGate', 'tick-lib.mjs readFrontmatter'] as const;
type FullReader = (typeof FULL_READERS)[number];
const KEY_READER = 'orchestrate.mjs itemFrontmatterHasKey';

function serverAnswer(c: Case): Answer | 'refused' {
  // The presence rule is `parseRow`'s in `scan.util.ts`, restated: it reads `plan-review:` inline off these fields.
  const marked = (v: string | undefined): boolean => v !== undefined && v.toLowerCase() !== 'false';
  try {
    const { fm, body } = parseFrontmatter(c.text);
    return {
      title: fm.fields.title,
      runnerFix: marked(fm.fields['runner-fix']),
      planReview: marked(fm.fields['plan-review']),
      groomed: deriveGroomed(c.section, body) === true,
      body
    };
  } catch {
    return 'refused';
  }
}

describe('an item file is read by one rule in the server, backlog.mjs, orchestrate.mjs and tick-lib.mjs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'item-reader-twin-'));
  const files = CASES.map((c, i) => {
    const file = join(dir, `${i}.md`);
    writeFileSync(file, c.text);
    return file;
  });
  // `backlog.mjs` reads no mark off a files item, so its fields go through the tick's `isMarked`; `groomed` is its own copy of the rule (`points-refs --unscored`).
  const tools = runMjs<Array<{ backlog: Answer | 'refused'; gate: Answer | 'refused'; tick: Answer | 'refused'; keys: string[] }>>(
    {
      backlog: 'skills/backlog/tools/backlog.mjs',
      orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs',
      tick: 'skills/backlog-tick/tools/tick-lib.mjs'
    },
    `const answer = (section, fields, body, deriveGroomed = m.tick.deriveGroomed) => ({
       title: fields.title,
       runnerFix: m.tick.isMarked(fields['runner-fix']),
       planReview: m.tick.isMarked(fields['plan-review']),
       groomed: deriveGroomed(section, body) === true,
       body,
     });
     const fromBacklog = (c) => {
       try { const { data, body } = m.backlog.parseFrontmatter(c.text); return answer(c.section, data, body, m.backlog.deriveGroomed); } catch { return 'refused'; }
     };
     const fromGate = (c) => {
       const { title, body, runnerFix, planReview } = m.orchestrate.parseItemForGate(c.text);
       if (body === '') return 'refused';
       const { reasons } = c.section === 'tasks' ? m.orchestrate.gateTask(body) : m.orchestrate.gateBug(body);
       return { title, runnerFix, planReview, groomed: reasons.length === 0, body };
     };
     const fromTick = (c) => {
       const { fields, body, complete } = m.tick.readFrontmatter(c.text);
       return complete ? answer(c.section, fields, body) : 'refused';
     };
     return input.cases.map((c, i) => ({
       backlog: fromBacklog(c),
       gate: fromGate(c),
       tick: fromTick(c),
       keys: input.keys.filter((k) => m.orchestrate.itemFrontmatterHasKey(input.files[i], k)),
     }));`,
    { cases: CASES, files, keys: KEYS }
  );

  const answers: Record<FullReader, (i: number) => Answer | 'refused'> = {
    'server parseFrontmatter': (i) => serverAnswer(CASES[i]),
    'backlog.mjs parseFrontmatter': (i) => tools[i].backlog,
    'orchestrate.mjs parseItemForGate': (i) => tools[i].gate,
    'tick-lib.mjs readFrontmatter': (i) => tools[i].tick
  };

  describe.each(CASES.map((c, i) => [c.name, i] as const))('%s', (_name, i) => {
    it.each(FULL_READERS)('%s', (reader) => {
      expect(answers[reader](i)).toEqual(CASES[i].want);
    });

    it(`${KEY_READER}`, () => {
      expect(tools[i].keys).toEqual(CASES[i].keys);
    });
  });
});

// The table above meets one deferral word; the vocabulary is longer than that and has grown before (#494), so the copies' patterns are compared whole.
it('backlog.mjs and tick-lib.mjs carry the same UNKNOWN pattern as the server', () => {
  const server = readFileSync(join(REPO, 'server/src/items/parse.util.ts'), 'utf8');
  const patterns = runMjs<Array<{ source: string; flags: string }>>(
    { backlog: 'skills/backlog/tools/backlog.mjs', tick: 'skills/backlog-tick/tools/tick-lib.mjs' },
    `return [m.backlog.UNKNOWN, m.tick.UNKNOWN].map(({ source, flags }) => ({ source, flags }));`
  );
  for (const { source, flags } of patterns) {
    expect(server).toContain(source);
    expect(flags).toBe('i');
  }
});

/**
 * The rule those sections are cut by, on its own: the index of each `## ` line that is a heading. `import-lib.mjs` keeps a stricter copy, which takes a heading
 * at column 0 only because it cuts a body for GitHub, so it answers the rows with no indented heading. The rows on lists are the ones a plain toggle on three
 * backticks gets wrong: the closing line of a fence that opened on a list marker would open a fence, and hide every later heading.
 */
type HeadingCase = [name: string, lines: string[], want: number[]];

const HEADING_CASES: HeadingCase[] = [
  ['no lines', [''], []],
  ['headings of level two alone', ['# a', '## b', '### c', '##d', '## e'], [1, 4]],
  ['a backtick fence', ['## a', F, '## b', F, '## c'], [0, 4]],
  ['a tilde fence', ['~~~', '## a', '~~~', '## b'], [3]],
  ['a fence with an info string', [`${F}sh`, '## a', F, '## b'], [3]],
  ['a backtick fence holding a tilde one', [F, '~~~', '## a', F, '## b'], [4]],
  ['a fence closed only at its own length', ['````', F, '## a', '````', '## b'], [4]],
  ['a fence closed by a longer line', [F, '## a', '`````', '## b'], [3]],
  ['a closing line that carries text', [F, `${F}sh`, '## a', F, '## b'], [4]],
  ['a fence never closed', ['## a', F, '## b'], [0]],
  ['inline code at the start of a line', [`${F}x${F}`, '## a'], [1]],
  ['a fence indented three spaces', [`   ${F}`, '## a', `   ${F}`, '## b'], [3]],
  ['four spaces, which open no fence', [`    ${F}`, '## a'], [1]],
  ['a tab, which opens no fence', [`\t${F}`, '## a'], [1]],
  ['a fence on a bullet line', [`- ${F}sh`, '  pnpm test', `  ${F}`, '## a'], [3]],
  ['a fence on a numbered line', [`10. ${F}sh`, '    pnpm test', `    ${F}`, '## a'], [3]],
  ['a fence on its own line in an item', ['- run:', '', `  ${F}sh`, '  pnpm test', `  ${F}`, '', '## a'], [6]],
  ['tab-indented text in a list fence', [`- ${F}make`, '\tcc x.c', `  ${F}`, '## a'], [3]],
  ['a list fence never closed', [`- ${F}sh`, '  pnpm test', '## a'], [2]],
  ['a fence in a blockquote', [`> ${F}`, '> ## a', `> ${F}`, '## b'], [3]],
  ['a top-level fence after a list', ['- x', '', 'text', '', F, '## a', F, '## b'], [7]],
  // CommonMark lets only a `1` interrupt a paragraph, so a `2.` right under one is its text and the fence below is a top-level one (review of #1045).
  ['a number past one right under a paragraph', ['text', '2. x', `   ${F}`, '## a', `   ${F}`, '## b'], [5]],
  ['a one right under a paragraph', ['text', '1. x', `   ${F}`, '## a'], [3]],
  ['a bullet right under a paragraph', ['text', '- x', `  ${F}`, '## a'], [3]],
  ['a number past one after a blank line', ['text', '', '2. x', `   ${F}`, '## a'], [4]],
  ['a number past one in a list', ['1. x', '2. y', `   ${F}`, '## a'], [3]],
  ['a number past one under text that continues an item', ['1. x', 'y', 'z', '2. w', `   ${F}`, '## a'], [5]],
  ['a number past one under a heading', ['## a', '2. x', `   ${F}`, '## b'], [0, 3]],
  ['a number past one under a fence', [F, F, '2. x', `   ${F}`, '## a'], [4]],
  ['a number past one under a rule', ['text', '', '---', '2. x', `   ${F}`, '## a'], [5]],
  ['a number past one under a blockquote', ['> x', '2. y', `   ${F}`, '## a'], [3]],
  // Text at column 0 continues an item only when the item ends in an open paragraph. After a list fence or a heading it is a paragraph of its own.
  ['a number past one under text after a list fence', ['1. x', `   ${F}`, '   y', `   ${F}`, 'text', '2. z', `   ${F}`, '## a', `   ${F}`, '## b'], [9]],
  ['a number past one under text after a heading in an item', ['- # x', 'text', '2. y', `   ${F}`, '## a', `   ${F}`, '## b'], [6]],
  ['a list fence after text that continues the item', ['- x', 'text', `  ${F}`, '## a'], [3]],
  ['a list fence whose text is not indented', ['- x', `  ${F}`, 'text', `  ${F}`, '## a', F, '## b'], [6]],
  ['a fence under a rule that ends a list', ['- x', '---', `  ${F}`, '## a', `  ${F}`, '## b'], [5]],
  ['a fence under an empty heading that ends a list', ['- x', '#', `  ${F}`, '## a', `  ${F}`, '## b'], [5]],
  ['a fence in a nested item', ['- - x', 'text', `    ${F}`, '## a'], [3]],
  ['a list nested thousands deep', [`${'- '.repeat(30_000)}x`, '## a'], [1]]
];

const INDENTED_HEADING_CASES: HeadingCase[] = [
  ['an indented heading', ['## a', '  ## b', '    ## c', '\t## d'], [0, 1, 2, 3]],
  ['an indented heading inside a fence', [F, '  ## a', F, '  ## b'], [3]],
  ['an indented heading inside a list item', ['- x', '  ## a', '', '  ## b', '## c'], [4]],
  ['a heading indented less than the list item above it', ['- x', ' ## a'], [1]]
];

describe('headingLines is one rule in the server, both drift-lib.mjs copies, tick-lib.mjs and import-lib.mjs', () => {
  // Every row a second time with CRLF endings: `map-issue.ts` and the orchestrate gate pass an issue body as GitHub stored it, and a rule or an empty heading
  // that went unrecognised for its `\r` hid the fence below it, so a `## Plan` quoted in that fence passed the gate.
  const rows = [...HEADING_CASES, ...INDENTED_HEADING_CASES].flatMap(([name, lines, want], i) => {
    const imported = i < HEADING_CASES.length;
    return [
      { name, lines, want, imported },
      { name: `${name} (CRLF)`, lines: lines.map((l) => `${l}\r`), want, imported }
    ];
  });
  const tools = runMjs<Record<'drift' | 'orchestrate' | 'tick' | 'importer', number[][]>>(
    {
      drift: 'skills/backlog/tools/drift-lib.mjs',
      orchestrate: 'skills/backlog-orchestrate/tools/drift-lib.mjs',
      tick: 'skills/backlog-tick/tools/tick-lib.mjs',
      importer: 'skills/backlog/tools/import-lib.mjs'
    },
    `return Object.fromEntries(Object.entries(m).map(([name, lib]) => [name, input.map((lines) => lib.headingLines(lines))]));`,
    rows.map(({ lines }) => lines)
  );

  it.each(rows.map(({ name }, i) => [name, i] as const))('%s', (_name, i) => {
    const { lines, want, imported } = rows[i];
    expect({ server: headingLines(lines), drift: tools.drift[i], orchestrate: tools.orchestrate[i], tick: tools.tick[i] }).toEqual({
      server: want,
      drift: want,
      orchestrate: want,
      tick: want
    });
    if (imported) expect(tools.importer[i]).toEqual(want);
  });

  // The server reads every cached issue body on each board request, and an outsider writes some of them, so a line must cost time in proportion to its length.
  // A fence pattern that looked for a later backtick again at every length of the run took 2 s on a line that fits GitHub's body cap. The line here is
  // longer, so such a pattern takes over 2 s and a linear one a few milliseconds. No longer than this: it travels as one argument, which Linux caps at 128 KiB.
  describe('a very long run of backticks with a backtick after it is read in linear time', () => {
    const long = [`${'`'.repeat(120_000)} \``, '## a'];
    const timed = runMjs<Record<string, { got: number[]; ms: number }>>(
      {
        drift: 'skills/backlog/tools/drift-lib.mjs',
        orchestrate: 'skills/backlog-orchestrate/tools/drift-lib.mjs',
        tick: 'skills/backlog-tick/tools/tick-lib.mjs',
        importer: 'skills/backlog/tools/import-lib.mjs'
      },
      `return Object.fromEntries(Object.entries(m).map(([name, lib]) => {
         const from = performance.now();
         const got = lib.headingLines(input);
         return [name, { got, ms: performance.now() - from }];
       }));`,
      long
    );
    const from = performance.now();
    timed.server = { got: headingLines(long), ms: performance.now() - from };

    it.each(['server', 'drift', 'orchestrate', 'tick', 'importer'])('%s', (copy) => {
      expect(timed[copy].got).toEqual([1]);
      expect(timed[copy].ms).toBeLessThan(1000);
    });
  });
});

/**
 * A `points:` line is read by hand copies too — the server's `parsePoints`, `backlog.mjs`'s, orchestrate's and the tick's `pointsOf`. Each row is a whole item
 * text rather than a bare value, and goes through that side's own splitter first: the splitter is what decides line endings and which of two lines counts, so a table over bare values would pass while
 * a CRLF file or a doubled key read two ways.
 */
const pointsItem = (...values: string[]): string => ['---', 'id: task-1', 'title: t', ...values.map((v) => `points:${v}`), '---', TASK_BODY].join('\n');

const POINTS_CASES: Array<[name: string, text: string, want: number | null]> = [
  ...[1, 2, 3, 5, 8, 13].map((n): [string, string, number] => [`points: ${n}`, pointsItem(` ${n}`), n]),
  ['spaces around the value', pointsItem('   5  '), 5],
  ...[' 4', ' 0', ' 05', ' 5.0', ' five', ' -5', ''].map((v): [string, string, null] => [`points:${v}`, pointsItem(v), null]),
  ['no points line', pointsItem(), null],
  ['8 then 3', pointsItem(' 8', ' 3'), 3]
];

describe('a points: line is read by one rule in the server, backlog.mjs, orchestrate.mjs and tick-lib.mjs', () => {
  const rows = POINTS_CASES.flatMap(([name, text, want]) => [
    { name: `${name} (LF)`, text, want },
    { name: `${name} (CRLF)`, text: crlf(text), want }
  ]);
  const tools = runMjs<Array<{ backlog: number | null; gate: number | null; tick: number | null }>>(
    {
      backlog: 'skills/backlog/tools/backlog.mjs',
      orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs',
      tick: 'skills/backlog-tick/tools/tick-lib.mjs'
    },
    `return input.map(({ text }) => ({
       backlog: m.backlog.parsePoints(m.backlog.parseFrontmatter(text).data.points) ?? null,
       gate: m.orchestrate.parseItemForGate(text).points,
       tick: m.tick.pointsOf(m.tick.readFrontmatter(text).fields.points),
     }));`,
    rows
  );

  it.each(rows.map((row, i) => [row.name, i] as const))('%s', (_name, i) => {
    expect(parsePoints(parseFrontmatter(rows[i].text).fm.fields.points) ?? null).toBe(rows[i].want);
    expect(tools[i].backlog).toBe(rows[i].want);
    expect(tools[i].gate).toBe(rows[i].want);
    expect(tools[i].tick).toBe(rows[i].want);
  });

  // The retro reads a number out of a run file, not a line out of an item, so the table above cannot reach its copy of the scale.
  it('the retro’s copy of the scale is the shared one', () => {
    expect(runMjs<number[]>({ retro: 'skills/backlog-retro/tools/lib/run-files.mjs' }, 'return m.retro.POINTS;', null)).toEqual([...POINTS]);
  });
});

/**
 * The finder: a sixth reader would start its life with today's defect, and nothing would run it through the table. So every file that compares a line with
 * `---` has to be named here, and a name whose file no longer does has to go. `tick-state.mjs` is `contentHash`: it hashes the text rather than reading fields
 * out of it, so its cases — the CRLF and LF versions of one file hash the same, a tracker body hashes as its exact bytes — are in `tick-state.test.mjs`.
 */
const KNOWN_READERS = [
  'server/src/items/parse.util.ts',
  'skills/backlog-orchestrate/tools/orchestrate.mjs',
  'skills/backlog-tick/tools/tick-lib.mjs',
  'skills/backlog-tick/tools/tick-state.mjs',
  'skills/backlog/tools/backlog.mjs'
];

const FENCE = String.raw`(['"\`])---(?:\\r)?(?:\\n)?\1`;
const COMPARES_FENCE = [
  new RegExp(String.raw`[=!]==?\s*${FENCE}`),
  new RegExp(String.raw`${FENCE}\s*[=!]==?`),
  new RegExp(String.raw`\b(?:indexOf|lastIndexOf|startsWith|includes)\(\s*${FENCE}`),
  /\/\^---/
];
const comparesFence = (source: string): boolean => COMPARES_FENCE.some((re) => re.test(source));

function sources(): string[] {
  const tools = readdirSync(join(REPO, 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((d) => [join(REPO, 'skills', d.name, 'tools'), join(REPO, 'skills', d.name, 'tools', 'lib')])
    .flatMap((at) => {
      try {
        return readdirSync(at)
          .filter((n) => n.endsWith('.mjs') && !n.endsWith('.test.mjs') && !n.endsWith('-test-lib.mjs'))
          .map((n) => join(at, n));
      } catch {
        return []; // a skill with no tools/, or no lib/ in it
      }
    });
  const server = readdirSync(join(REPO, 'server', 'src'), { recursive: true, encoding: 'utf8' })
    .filter((n) => n.endsWith('.ts'))
    .map((n) => join(REPO, 'server', 'src', n));
  return [...tools, ...server];
}

const filesWhere = (matches: (source: string) => boolean): string[] =>
  sources()
    .filter((file) => matches(readFileSync(file, 'utf8')))
    .map((file) => relative(REPO, file).split('\\').join('/'))
    .sort();

describe('every reader of an item file is in the table above', () => {
  it('finds no file comparing a line with --- beyond the known ones', () => {
    expect(filesWhere(comparesFence)).toEqual(KNOWN_READERS);
  });

  it.each([
    [`if (lines[0] !== '---') return`, true],
    [`if ("---" === line) break`, true],
    [`lines.indexOf('---', 1)`, true],
    ['text.startsWith(`---\\n`)', true],
    [`/^---\\r?\\n/.exec(text)`, true],
    [`const lines = ['---']`, false],
    [`rule: () => '---'`, false]
  ])('%s', (source, want) => {
    expect(comparesFence(source)).toBe(want);
  });
});

/**
 * The same finder for a `## ` heading (#1045): five readers each found one by comparing single lines, so a line in a code fence cut a plan short or groomed a
 * bug nobody had diagnosed. A file that needs an item's section asks `headingLines`; one that tests a line for a heading itself has to be named here, with why.
 */
const HEADING_READERS: Record<string, string> = {
  'server/src/items/parse.util.ts': 'holds headingLines',
  'skills/backlog-orchestrate/tools/drift-lib.mjs': 'holds headingLines',
  'skills/backlog-orchestrate/tools/orchestrate.mjs': 'skips a `## Outcome` that is the first non-blank line, where no fence can be open yet',
  'skills/backlog-retro/tools/lib/reviews.mjs': 'reads reviewer reports, at any heading level, not items',
  'skills/backlog-review/tools/review.mjs': 'reads reviewer reports, at any heading level, not items',
  'skills/backlog-tick/tools/tick-lib.mjs': 'holds headingLines',
  'skills/backlog/tools/drift-lib.mjs': 'holds headingLines',
  'skills/backlog/tools/import-lib.mjs': 'holds headingLines, its stricter copy',
  'skills/pr-resolve/tools/pr-merge-lib.mjs': 'reads a PR body, not an item: one quoted in a fence only keeps that PR back for a person'
};

const COMPARES_HEADING = [/\bstartsWith\(\s*['"`]## /, /[/'"`]\^(?:\\s\*)?(?:##(?: |\\s)|#\{\d)/];
const comparesHeading = (source: string): boolean => COMPARES_HEADING.some((re) => re.test(source));

describe('every reader of a ## heading knows about code fences, or is listed with a reason', () => {
  it('finds no file comparing a line with a level-two heading beyond the known ones', () => {
    expect(filesWhere(comparesHeading)).toEqual(Object.keys(HEADING_READERS));
  });

  it.each([
    [`rest.findIndex((l) => l.trimStart().startsWith('## '))`, true],
    ['line.startsWith("## Plan")', true],
    ['line.startsWith(`## ${heading}`)', true],
    ['/^## /.test(line)', true],
    [String.raw`/^\s*## Outcome\s*$/.exec(line)`, true],
    [String.raw`/^##\s+Plan/m`, true],
    [String.raw`/^#{1,6}\s+/.test(line)`, true],
    ['new RegExp(`^#{1,6} ${name}`)', true],
    [`const lines = ['## Plan', '']`, false],
    [`line.startsWith('### ')`, false],
    ['/^#(\\d+)$/.exec(id)', false]
  ])('%s', (source, want) => {
    expect(comparesHeading(source)).toBe(want);
  });
});
