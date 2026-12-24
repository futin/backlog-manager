import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Source guard (#850): a run queue entry's id meets an item's id in `queueItemIs` (`shared/agent.ts`) and nowhere else.
 *
 * A tracker item is `31` inside a run and `#31` on the board, so an exact match between the two is right for every files project and never matches on a GitHub
 * one. `BoardView` keyed a map by the queue's id and read it with the card's, and no GitHub card showed its run stage. Behaviour cannot be the guard: a new
 * lookup of that shape passes every suite written against files items, which is most of them.
 *
 * What it flags, one pattern per half of the mistake, so putting either half back fails:
 *  - a collection keyed by a queue entry's id: `queue.map((q) => [q.id, …])`, or `.set(q.id, …)` inside a `for … of …queue` loop;
 *  - a queue scan that compares the entry's id itself: `queue.find((q) => q.id === …)`;
 *  - a lookup or a comparison by the item's id: `.get(item.id)`, `.has(item.id)`, `x.id === item.id`.
 * What it cannot see, stated so nobody reads more into a green: an item under a name other than `item` or `i`, or an id copied to a variable first and then
 * looked up outside a queue scan.
 */

const ROOT = join(__dirname, '..', '..');
const SCOPES = ['client/src', 'server/src'];

const PATTERNS: readonly RegExp[] = [
  /\bqueue\b[^;]*?\.map\(\s*\(?(\w+)[^)=]*\)?\s*=>\s*\[\s*\1\.id\b/g,
  /\bfor\s*\(\s*const (\w+) of [^)]*\bqueue\b[^)]*\)[^}]*?\.set\(\s*\1\.id\b/g,
  /\bqueue\??\.(?:some|find|findIndex|filter|every)\(\s*\(?(\w+)[^)=]*\)?\s*=>[^;]*?\b\1\.id\s*[!=]==/g,
  /\.(?:get|has)\(\s*(?:item|i)\.id\s*\)/g,
  /\.id\s*[!=]==\s*(?:item|i)\.id\b/g,
  /\b(?:item|i)\.id\s*[!=]==\s*\w+\.id\b/g
];

/** A closed allowlist: the file, the line's own trimmed text (so a moved line does not orphan it), and the reason an exact match is correct there. */
const ALLOWED: readonly { file: string; text: string; why: string }[] = [
  {
    file: 'client/src/lib/pr-run.ts',
    text: "const holds = (run: Pick<OrchestratorRun, 'queue'>): boolean => run.queue.some((entry) => entry.id === id && RUN_HELD_STAGES.includes(entry.stage));",
    why: 'no item is involved: `id` is the bare number cut from a pull request’s head branch, so both sides already have the queue’s spelling'
  },
  {
    file: 'client/src/lib/item-surface.ts',
    text: 'return all.find((i) => i.projectPath === open.projectPath && i.id === open.id) ?? open;',
    why: 'an item against an item: both sides are `BacklogItem.id`, and no run queue is read'
  }
];

/** Comments are blanked, since several explain the wrong lookup by quoting it. Newlines survive, so line numbers stay the file's own. */
function blankComments(src: string): string {
  const blank = (m: string): string => m.replace(/[^\n]/g, ' ');
  return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[^:])\/\/.*$/gm, (m, lead: string) => lead + blank(m.slice(lead.length)));
}

/** Every hit in `source`, as the 1-based line the match ends on and that line's trimmed text — the pair an allowlist entry names. */
function rawMatches(source: string): { line: number; text: string }[] {
  const src = blankComments(source);
  const lines = source.split('\n');
  const hits = new Set(PATTERNS.flatMap((p) => [...src.matchAll(p)].map((m) => src.slice(0, m.index + m[0].length).split('\n').length)));
  return [...hits].sort((a, b) => a - b).map((line) => ({ line, text: lines[line - 1].trim() }));
}

const FILES = SCOPES.flatMap((scope) =>
  readdirSync(join(ROOT, scope), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => join(ROOT, scope, f))
).map((path) => ({ file: relative(ROOT, path).split(sep).join('/'), source: readFileSync(path, 'utf8') }));

describe('a run queue id is matched to an item only by queueItemIs (#850)', () => {
  it('no client or server file matches a run queue id to an item id by itself', () => {
    expect(FILES.length).toBeGreaterThan(0);
    const offenders = FILES.flatMap(({ file, source }) =>
      rawMatches(source)
        .filter(({ text }) => !ALLOWED.some((a) => a.file === file && a.text === text))
        .map(({ line, text }) => `${file}:${line} ${text} — use queueItemIs in shared/agent.ts`)
    );
    expect(offenders).toEqual([]);
  });

  it('every allowlist entry still names a line the guard flags', () => {
    const orphans = ALLOWED.filter((a) => !FILES.some(({ file, source }) => file === a.file && rawMatches(source).some(({ text }) => text === a.text)));
    expect(orphans).toEqual([]);
  });

  it.each([
    ['a map keyed by the entry id', 'const m = new Map(run.queue.map((q) => [q.id, q.stage]));'],
    ['the same with a typed parameter', 'const m = new Map(run.queue.map((q: RunQueueItem) => [q.id, q]));'],
    ['a map filled in a loop', 'for (const q of run.queue) { m.set(q.id, q.stage); }'],
    ['a scan comparing the entry id', 'const e = run.queue.find((q) => q.id === wanted);'],
    ['a lookup by the item id', 'const e = entries.get(item.id);'],
    ['a membership test by the item id', 'if (held.has(i.id)) return true;'],
    ['a comparison with the item id', 'return entry.id === item.id;'],
    ['the comparison the other way round', 'return item.id === entry.id;']
  ])('flags %s', (_what, code) => {
    expect(rawMatches(code)).toHaveLength(1);
  });

  it.each([
    ['queueItemIs itself', 'const e = run.queue.find((q) => queueItemIs(q.id, item) && stages.includes(q.stage));'],
    ['a queue listed for display', 'return run.queue.map((q) => ({ id: q.id, stage: q.stage }));'],
    ['the wrong lookup quoted in a comment', '// it once read entries.get(item.id)']
  ])('leaves %s alone', (_what, code) => {
    expect(rawMatches(code)).toEqual([]);
  });
});
