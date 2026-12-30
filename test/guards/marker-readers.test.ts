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
 * It reads one expression at a time: a marker first copied into a variable of another name, then tested, is not seen. Review has to catch that one.
 *
 * A red case is fixed by calling the reader. Add an `exception` only for text that is not a comment record, and say why.
 */

const ROOT = join(__dirname, '..', '..');

type Role = 'defines' | 'writes' | 'reads' | 'refuses' | 'exception';

interface Entry {
  roles: readonly Role[];
  /**
   * The `const` patterns this file may declare — each is handed to the reader, never run by the file itself. `tick-lib.mjs` runs its one, because a skill's tool
   * cannot import the reader and the line is in an ISSUE BODY, not a comment. An `exception` would lift the checks on that file's comment marker as well.
   */
  patterns?: readonly string[];
  /** Required on an exception: why this file may look at a marker without the reader. */
  why?: string;
}

const FILES: Readonly<Record<string, Entry>> = {
  'shared/types.ts': { roles: ['defines'] },
  'server/src/tracker/marker.util.ts': { roles: ['defines'], patterns: ['ANY_MARKER_LINE'] },
  'server/src/tracker/attention.ts': { roles: ['defines', 'reads'], patterns: ['ATTENTION_LINE'] },
  'server/src/tracker/claim.ts': { roles: ['writes', 'reads'] },
  'server/src/tracker/tick-outcome.ts': { roles: ['reads'] },
  'server/src/items/items-write.controller.ts': { roles: ['refuses'] },
  'server/src/items/parse.util.ts': { roles: ['reads'], patterns: ['GROOMED_AT_LINE'] },
  'server/src/tracker/poller.service.ts': {
    roles: ['exception'],
    why: '`keepsBody` decides which comment texts the cache keeps, not what one means: it may keep too many and must never keep too few'
  },
  'skills/backlog-orchestrate/tools/orchestrate.mjs': { roles: ['writes'] },
  'skills/backlog-tick/tools/tick-lib.mjs': { roles: ['defines', 'writes'], patterns: ['GROOMED_AT_LINE'] },
  'skills/backlog/tools/import-lib.mjs': {
    roles: ['exception'],
    why: '`bm:imported` is the last line of an ISSUE BODY, not of a comment; whose issues a resumed import may trust is #870’s rule'
  },
  'skills/backlog/tools/drift-lib.mjs': {
    roles: ['exception'],
    why: '`bm:groomed-at` lives in the issue body, where its author can always change it: it dates a plan for a hint, and is dropped from a section’s text'
  },
  'skills/backlog-orchestrate/tools/drift-lib.mjs': {
    roles: ['exception'],
    why: 'the byte-equal copy of `skills/backlog/tools/drift-lib.mjs` — a skill’s tools import nothing from another skill'
  }
};

const NAMES = 'CLAIM_MARKER|TICK_OUTCOME_MARKER|ATTENTION_PREFIX|ATTENTION_LINE|ANY_MARKER_LINE';
/** The opening of any marker, as a string spells it or as a pattern does (`<!--\s*bm:`). */
const MARKER_TEXT = String.raw`<!--(?: |\\s[*+]?)*bm:`;
const NAMES_A_MARKER = new RegExp(String.raw`${MARKER_TEXT}|\b(?:${NAMES})\b`);

/** A string or template literal, up to the marker it spells out or interpolates. Whatever stands before the marker counts: a `^`, a newline, a group. */
const quoted = (q: string): string => String.raw`${q}(?:\\.|[^\\${q}])*?(?:${MARKER_TEXT}|\$\{\s*(?:${NAMES})\b)`;
/** A marker as an operand: one of the constants, or a string that carries one. A pattern literal is `LITERAL`'s. */
const OPERAND = String.raw`(?:\b(?:${NAMES})\b|${["'", '"', '`'].map(quoted).join('|')})`;
/** The arguments before the marker, whole strings skipped, so `'^' + CLAIM_MARKER` is seen and a parenthesis inside a string does not end the call. */
const ARGS = String.raw`(?:[^()'"\`]|'(?:\\.|[^\\'])*'|"(?:\\.|[^\\"])*"|\`(?:\\.|[^\\\`])*\`)*?`;

const BY_HAND: readonly [string, RegExp][] = [
  ['a string test', new RegExp(String.raw`\.(?:includes|indexOf|lastIndexOf|startsWith|endsWith|search|match|matchAll|split)\(${ARGS}${OPERAND}`)],
  ['a comparison', new RegExp(String.raw`[=!]==?\s*${OPERAND}|\b(?:${NAMES})\s*[=!]==?`)],
  ['its own run of a pattern', new RegExp(String.raw`\b(?:${NAMES})\.(?:exec|test)\(`)],
  ['a pattern built from a marker', new RegExp(String.raw`RegExp\(${ARGS}${OPERAND}`)]
];

/**
 * A regex literal that spells a marker out anywhere in it, with the `const` it is declared as when it is one. The slash must stand where an expression can start
 * and open no comment, so a path or a sentence that names a marker is not read as a pattern.
 */
const LITERAL = new RegExp(
  String.raw`(?:\bconst\s+(\w+)(?:\s*:[^=\n]+)?\s*=\s*)?(?<=(?:[=(,:[!&|?{};>]|\breturn)\s*)/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])*?${MARKER_TEXT}`,
  'g'
);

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
    ['a built pattern', 'const MINE = new RegExp(CLAIM_MARKER);'],
    ['a pattern that allows leading space', String.raw`const NOTE = /^\s*<!-- bm:note -->/m;`],
    ['a pattern that starts at any line', String.raw`const NOTE = /(?:^|\n)<!-- bm:note -->/;`],
    ['a pattern with a slash in a class', 'const NOTE = /^[^/]*<!-- bm:note -->/;'],
    ['a pattern that is loose about the space', String.raw`const NOTE = /^<!--\s*bm:note\s*-->/;`],
    ['an inline pattern with text before the marker', String.raw`return /^\s*<!-- bm:note -->/.test(body);`],
    ['a pattern built from a template', "return new RegExp(`^${CLAIM_MARKER}`, 'm').test(body);"],
    ['a pattern built from a template with a group', 'return new RegExp(`(?:^|\\n)${CLAIM_MARKER}`).test(body);'],
    ['a pattern built by joining strings', "return new RegExp('^' + CLAIM_MARKER).test(body);"],
    ['includes of a template', 'return body.includes(`${CLAIM_MARKER}\\n`);'],
    ['includes of a string that spells the marker after other text', String.raw`return body.includes('\n<!-- bm:note -->');`],
    ['a comparison with a template', 'return body === `${CLAIM_MARKER}\\n`;']
  ])('a listed reader that goes back to testing by hand is reported: %s', (_label, line) => {
    const file = 'server/src/tracker/claim.ts';
    const sources = tree.map((s) => (s.file === file ? { file, text: `${s.text}\n${line}\n` } : s));
    const found = offences(sources);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((o) => o.startsWith(`${file}: `))).toBe(true);
  });

  it.each([
    ['a writer', 'const text = `${CLAIM_MARKER}\\n${json}`;'],
    ['the reader beside an unrelated string test', "return body.includes('x') && readMarked(comment, writers, CLAIM_MARKER) !== null;"],
    ['a comment after a path', '// see a/b.ts: it writes <!-- bm:claim --> on line 1']
  ])('a listed file that does not test a marker by hand stays clean: %s', (_label, line) => {
    const file = 'server/src/tracker/claim.ts';
    expect(offences(tree.map((s) => (s.file === file ? { file, text: `${s.text}\n${line}\n` } : s)))).toEqual([]);
  });

  it('a table entry whose file names no marker any more is reported', () => {
    const file = 'server/src/tracker/tick-outcome.ts';
    expect(offences(tree.map((s) => (s.file === file ? { file, text: '' } : s)))).toEqual([`${file}: is in this guard's table and names no bm: marker`]);
  });
});
