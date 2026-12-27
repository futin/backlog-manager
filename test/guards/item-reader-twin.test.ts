import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { deriveGroomed, parseFrontmatter, parsePoints } from '../../server/src/items/parse.util';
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
  { name: 'no closing --- in CRLF', section: 'tasks', text: crlf(TASK_FRONT.replace(/---\n$/, '') + TASK_BODY), want: 'refused', keys: KEYS }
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
    .flatMap((d) => {
      const at = join(REPO, 'skills', d.name, 'tools');
      try {
        return readdirSync(at)
          .filter((n) => n.endsWith('.mjs') && !n.endsWith('.test.mjs') && !n.endsWith('-test-lib.mjs'))
          .map((n) => join(at, n));
      } catch {
        return []; // a skill with no tools/
      }
    });
  const server = readdirSync(join(REPO, 'server', 'src'), { recursive: true, encoding: 'utf8' })
    .filter((n) => n.endsWith('.ts'))
    .map((n) => join(REPO, 'server', 'src', n));
  return [...tools, ...server];
}

describe('every reader of an item file is in the table above', () => {
  it('finds no file comparing a line with --- beyond the known ones', () => {
    const found = sources()
      .filter((file) => comparesFence(readFileSync(file, 'utf8')))
      .map((file) => relative(REPO, file).split('\\').join('/'))
      .sort();
    expect(found).toEqual(KNOWN_READERS);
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
