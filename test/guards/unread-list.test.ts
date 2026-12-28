import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Source guard (#866): a list GitHub answered that could not be read is never taken for an empty one.
 *
 * Two loops read one issue's comments to the end and then act on what is MISSING from the list — the poller's reconcile deletes, the claim protocol decides
 * who holds an item. Both read `if (Array.isArray(page.data)) list.push(...page.data)` and went on, so a page nobody could read counted as a page with
 * nothing on it: a live claim was deleted from the cache, and would have been invisible to the next session that asked for the item.
 *
 * Behaviour cannot be the guard. The client answers `status: 0` for such a page (#865), so a third loop written the old way passes every suite that only fakes
 * the wire, and is wrong again the day that check moves.
 *
 * What it flags, in `server/src/tracker/` and `server/src/items/`:
 *  - `Array.isArray(<x>.data)` whose false side is nothing at all (an `if` with no `else`) or an empty list (`: []`), and `!Array.isArray(<x>.data) ? []`;
 *  - `<x>.data ?? []` and `<x>.data || []`, the same thing said without the call;
 *  - `...<x>.data` with no `!Array.isArray(<x>.data)` before it in the same function, which is what is left when a check is deleted outright.
 *
 * What it cannot see: a page's `data` read through a destructured or renamed variable.
 */

const ROOT = join(__dirname, '..', '..', 'server', 'src');
const DIRS = ['tracker', 'items'];

/** Reads where an unread page costs freshness and nothing else. `file` is relative to `server/src`, `text` the flagged line, trimmed. */
const ALLOWED: { file: string; text: string; reason: string }[] = [
  {
    file: 'tracker/poller.service.ts',
    text: 'this.absorbIssues(state, page.data ?? [], sentAt);',
    reason: 'the repo-wide issues read only ever adds and updates, so a page it could not read removes nothing from the cache'
  },
  {
    file: 'tracker/poller.service.ts',
    text: 'this.absorbComments(state, page.data ?? [], sentAt);',
    reason: 'the repo-wide comments read only ever adds and updates; what is missing is the per-issue reconcile’s question'
  }
];

/** Comments blanked with their newlines kept, so prose quoting the old shape is not flagged and line numbers stay the file's own. */
function code(src: string): string {
  const keepLines = (match: string): string => match.replace(/[^\n]/g, ' ');
  return src
    .replace(/\/\*[\s\S]*?\*\//g, keepLines)
    .replace(/(^|[^:])\/\/.*$/gm, (m, lead: string) => lead + keepLines(m.slice(lead.length)));
}

/** Index just past the bracket closing the one at `open`. */
function closeOf(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if ('([{'.includes(src[i])) depth += 1;
    else if (')]}'.includes(src[i]) && (depth -= 1) === 0) return i + 1;
  }
  return src.length;
}

/** Index just past the statement starting at `from`: its block, or its first `;` outside every bracket. */
function statementEnd(src: string, from: number): number {
  const start = from + src.slice(from).search(/\S/);
  if (src[start] === '{') return closeOf(src, start);
  for (let i = start; i < src.length; i += 1) {
    if ('([{'.includes(src[i])) i = closeOf(src, i) - 1;
    else if (src[i] === ';') return i + 1;
  }
  return src.length;
}

const DATA = String.raw`[\w$.]+\.data`;
/** Where a class member starts, near enough: two spaces of indent, then a name. Bounds how far back a check can speak for a spread. */
const MEMBER = /^ {2}(?:private |public |protected |static |async |\*)*[\w$]+\s*(?:<[^>]*>)?\(/gm;

function unreadLists(source: string): { line: number; text: string }[] {
  const src = code(source);
  const lines = source.split('\n');
  const at = new Set<number>();

  for (const m of src.matchAll(new RegExp(String.raw`(!?)Array\.isArray\(${DATA}\)`, 'g'))) {
    const end = m.index + m[0].length;
    const rest = src.slice(end);
    if (m[1] === '!') {
      if (/^[\s)]*\?\s*\[\s*\]/.test(rest)) at.add(m.index);
      continue;
    }
    // `… ? page.data : []`, up to the end of the statement.
    if (/^[\s)]*\?(?!\?)[^;]*?:\s*\[\s*\]/.test(rest)) at.add(m.index);
    // The innermost `if (` whose condition holds this call.
    const open = [...src.slice(0, m.index).matchAll(/\bif\s*\(/g)].map((i) => i.index + i[0].length - 1).filter((i) => closeOf(src, i) > end).at(-1);
    if (open === undefined) continue;
    const after = src.slice(statementEnd(src, closeOf(src, open)));
    if (!/^\s*else\b/.test(after)) at.add(m.index);
  }
  for (const m of src.matchAll(new RegExp(String.raw`${DATA}\s*(?:\?\?|\|\|)\s*\[\s*\]`, 'g'))) at.add(m.index);
  for (const m of src.matchAll(new RegExp(String.raw`\.\.\.(${DATA})\b`, 'g'))) {
    const member = [...src.slice(0, m.index).matchAll(MEMBER)].at(-1)?.index ?? 0;
    if (!src.slice(member, m.index).includes(`!Array.isArray(${m[1]})`)) at.add(m.index);
  }

  const found = [...at].sort((a, b) => a - b).map((i) => src.slice(0, i).split('\n').length);
  return [...new Set(found)].map((line) => ({ line, text: lines[line - 1].trim() }));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return name.endsWith('.ts') ? [full] : [];
  });
}

describe('a list that could not be read', () => {
  const found = DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir))).flatMap((full) =>
    unreadLists(readFileSync(full, 'utf8')).map((hit) => ({ file: relative(ROOT, full).replace(/\\/g, '/'), ...hit }))
  );

  it('is never taken for an empty one in the tracker or the item sources', () => {
    const unlisted = found.filter((hit) => !ALLOWED.some((a) => a.file === hit.file && a.text === hit.text));
    expect(unlisted.map((hit) => `server/src/${hit.file}:${hit.line} — ${hit.text}`)).toEqual([]);
  });

  it('has no exception that matches nothing any more', () => {
    expect(ALLOWED.filter((a) => !found.some((hit) => hit.file === a.file && hit.text === a.text))).toEqual([]);
  });

  /** The detector itself, so a green above means "none there" and not "nothing matched". */
  it.each([
    ['an if with no else', 'if (Array.isArray(page.data)) list.push(...page.data);'],
    ['a block with no else', 'if (page.status === 200 && Array.isArray(page.data)) {\n  use(page.data);\n}\nnext();'],
    ['a ternary onto an empty list', 'const list = Array.isArray(res.data) ? res.data : [];'],
    ['a negated ternary onto an empty list', 'const list = !Array.isArray(res.data) ? [] : res.data;'],
    ['a nullish empty list', 'absorb(page.data ?? []);'],
    ['a spread nobody checked', 'list.push(...page.data);']
  ])('flags %s', (_name, source) => {
    expect(unreadLists(source).map((hit) => hit.line)).toEqual([1]);
  });

  it.each([
    ['a refusal', 'if (!Array.isArray(page.data)) return refuse();\nlist.push(...page.data);'],
    ['an if with an else', 'if (Array.isArray(page.data)) use(page.data);\nelse complete = false;'],
    ['a comment quoting the old shape', '// if (Array.isArray(page.data)) list.push(...page.data);'],
    ['another field of data', 'const errors = Array.isArray(res.data.errors) ? res.data.errors : [];']
  ])('lets %s through', (_name, source) => {
    expect(unreadLists(source)).toEqual([]);
  });
});
