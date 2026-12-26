import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * #914: every `bm:` comment marker is read through `server/src/tracker/marker.util.ts`, which is where "a repo writer wrote it" and "it is line 1" are decided.
 * Each marker used to have a parser of its own, and two of the three had left the position check out, so a stranger's record quoted in one of our own
 * comments was a valid claim. Behaviour cannot guard the NEXT marker — its parser would be new code with its own green tests — so this suite reads source:
 *
 * - every file under `server/src/`, `shared/` and every skill's `tools/` that names a marker must be in `FILES` with what it does with it, and an entry whose file
 *   names none any more fails too;
 * - a file that is no exception may not test a marker by hand: `readMarked` and `hasMarkerLine` are the two ways to ask.
 *
 * Raw source, comments included. A comment that spells out such a test is easy to reword, while stripping comments with a regex can blank real code.
 *
 * A red case is fixed by calling the reader. Add an `exception` only for text that is not a comment record, and say why.
 */

const ROOT = join(__dirname, '..', '..');

type Role = 'defines' | 'writes' | 'reads' | 'refuses' | 'exception';

interface Entry {
  roles: readonly Role[];
  /** The `const` patterns this file may declare — each is handed to the reader, never run by the file itself. */
  patterns?: readonly string[];
  /** Required on an exception: why this file may look at a marker without the reader. */
  why?: string;
}

const FILES: Readonly<Record<string, Entry>> = {
  'shared/types.ts': { roles: ['defines'] },
  'server/src/tracker/marker.util.ts': { roles: ['defines'], patterns: ['ANY_MARKER_LINE'] },
  'server/src/tracker/claim.ts': { roles: ['writes', 'reads'] },
  'server/src/tracker/tick-outcome.ts': { roles: ['reads'] },
  'server/src/orchestrator/remote-runs.util.ts': { roles: ['defines', 'reads'], patterns: ['ATTENTION_LINE'] },
  'server/src/items/items-write.controller.ts': { roles: ['refuses'] },
  'server/src/tracker/poller.service.ts': {
    roles: ['exception'],
    why: '`keepsBody` decides which comment texts the cache keeps, not what one means: it may keep too many and must never keep too few'
  },
  'skills/backlog-orchestrate/tools/orchestrate.mjs': { roles: ['writes'] },
  'skills/backlog-tick/tools/tick-lib.mjs': { roles: ['defines', 'writes'] },
  'skills/backlog/tools/import-lib.mjs': {
    roles: ['exception'],
    why: '`bm:imported` is the last line of an ISSUE BODY, not of a comment; whose issues a resumed import may trust is #870’s rule'
  },
  'skills/backlog/tools/drift-lib.mjs': {
    roles: ['exception'],
    why: '`bm:groomed-at` lives in the issue body, where its author can always change it, and only feeds a hint about how old a plan is'
  },
  'skills/backlog-orchestrate/tools/drift-lib.mjs': {
    roles: ['exception'],
    why: 'the byte-equal copy of `skills/backlog/tools/drift-lib.mjs` — a skill’s tools import nothing from another skill'
  }
};

const NAMES = 'CLAIM_MARKER|TICK_OUTCOME_MARKER|ATTENTION_PREFIX|ATTENTION_LINE|ANY_MARKER_LINE';
const MARKER_TEXT = '<!-- bm:';
const NAMES_A_MARKER = new RegExp(`${MARKER_TEXT}|\\b(?:${NAMES})\\b`);

/** A marker as an argument or operand: one of the constants, or a string or pattern that spells one out. */
const OPERAND = `(?:(?:${NAMES})\\b|['"\`]${MARKER_TEXT}|/\\^?${MARKER_TEXT})`;

const BY_HAND: readonly [string, RegExp][] = [
  ['a string test', new RegExp(`\\.(?:includes|indexOf|lastIndexOf|startsWith|endsWith|search|match|matchAll|split)\\(\\s*${OPERAND}`)],
  ['a comparison', new RegExp(`[=!]==?\\s*${OPERAND}|\\b(?:${NAMES})\\s*[=!]==?`)],
  ['its own run of a pattern', new RegExp(`\\b(?:${NAMES})\\.(?:exec|test)\\(`)],
  ['a pattern built from a marker', new RegExp(`RegExp\\(\\s*${OPERAND}`)]
];

/** A regex literal that spells a marker out, with the `const` it is declared as when it is one. The slash cannot be a comment's: those never precede `<!--`. */
const LITERAL = new RegExp(`(?:\\bconst\\s+(\\w+)(?:\\s*:[^=\\n]+)?\\s*=\\s*)?/\\^?${MARKER_TEXT}`, 'g');

interface Source {
  file: string;
  text: string;
}

/** Every offence, each naming its file. */
function offences(sources: readonly Source[]): string[] {
  const out: string[] = [];
  const marked = sources.filter((s) => NAMES_A_MARKER.test(s.text));
  for (const { file, text } of marked) {
    const entry = Object.prototype.hasOwnProperty.call(FILES, file) ? FILES[file] : undefined;
    if (entry === undefined) out.push(`${file}: names a bm: marker and is not in this guard's table`);
    if (entry?.roles.includes('exception')) continue;
    for (const [what, pattern] of BY_HAND) {
      if (pattern.test(text)) out.push(`${file}: tests a marker by hand (${what}) — use readMarked or hasMarkerLine`);
    }
    for (const literal of text.matchAll(LITERAL)) {
      if (literal[1] === undefined || !entry?.patterns?.includes(literal[1])) {
        out.push(`${file}: has a marker pattern of its own (${literal[1] ?? 'inline'}) — use readMarked or hasMarkerLine`);
      }
    }
  }
  const found = new Set(marked.map((s) => s.file));
  for (const file of Object.keys(FILES)) if (!found.has(file)) out.push(`${file}: is in this guard's table and names no bm: marker`);
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(path);
    return /\.(?:ts|tsx|mjs|js)$/.test(e.name) && !/\.test\.\w+$/.test(e.name) ? [path] : [];
  });
}

const skills = join(ROOT, 'skills');
const dirs = [
  join(ROOT, 'server', 'src'),
  join(ROOT, 'shared'),
  ...readdirSync(skills, { withFileTypes: true })
    .filter((e) => e.isDirectory() && readdirSync(join(skills, e.name)).includes('tools'))
    .map((e) => join(skills, e.name, 'tools'))
];
const tree: Source[] = dirs
  .flatMap(sourceFiles)
  .map((path) => ({ file: relative(ROOT, path).split(sep).join('/'), text: readFileSync(path, 'utf8') }));

describe('every bm: comment marker is read through marker.util.ts (#914)', () => {
  it('the tree names a marker only in the files listed here, and tests one only through the reader', () => {
    expect(offences(tree)).toEqual([]);
  });

  it('every exception says why, and only an exception does', () => {
    for (const [file, entry] of Object.entries(FILES)) {
      expect([file, (entry.why ?? '') !== '']).toEqual([file, entry.roles.includes('exception')]);
    }
  });

  it('a planted file that tests body.includes(CLAIM_MARKER) is reported by name', () => {
    const planted = { file: 'server/src/tracker/planted.ts', text: 'export const isClaim = (body: string) => body.includes(CLAIM_MARKER);\n' };
    expect(offences([...tree, planted])).toEqual([
      "server/src/tracker/planted.ts: names a bm: marker and is not in this guard's table",
      'server/src/tracker/planted.ts: tests a marker by hand (a string test) — use readMarked or hasMarkerLine'
    ]);
  });

  it.each([
    ['includes', 'if (!body.includes(CLAIM_MARKER)) return null;'],
    ['indexOf on the spelled-out marker', "const at = body.indexOf('<!-- bm:claim -->');"],
    ['startsWith', 'return body.startsWith(ATTENTION_PREFIX);'],
    ['a comparison', 'return first === CLAIM_MARKER;'],
    ['its own exec', 'const match = ATTENTION_LINE.exec(first);'],
    ['its own pattern', 'const MINE = /^<!-- bm:claim -->/;'],
    ['an inline pattern', 'return /<!-- bm:claim -->/.test(body);'],
    ['a built pattern', 'const MINE = new RegExp(CLAIM_MARKER);']
  ])('a listed reader that goes back to testing by hand is reported: %s', (_label, line) => {
    const file = 'server/src/tracker/claim.ts';
    const sources = tree.map((s) => (s.file === file ? { file, text: `${s.text}\n${line}\n` } : s));
    const found = offences(sources);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((o) => o.startsWith(`${file}: `))).toBe(true);
  });

  it('a table entry whose file names no marker any more is reported', () => {
    const file = 'server/src/tracker/tick-outcome.ts';
    expect(offences(tree.map((s) => (s.file === file ? { file, text: '' } : s)))).toEqual([`${file}: is in this guard's table and names no bm: marker`]);
  });
});
