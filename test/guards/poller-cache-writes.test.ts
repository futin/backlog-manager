import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Source guard for #876 over `server/src/tracker/poller.service.ts`. Four reads each put rows into the issue, comment and PR maps with a bare `.set`, so an
 * answer already in flight when this server wrote overwrote the newer copy; and three reads each kept page 1's ETag as if it spoke for the whole list. Both
 * defects were one line repeated, so both have one home now: `upsertNewer` decides which copy stays, `wholeListEtag` which ETag is kept.
 *
 * Behaviour cannot be the guard: the next read added with its own `.set` works in every case but the race. The fix for a red here is to go through the helper,
 * never to widen the patterns.
 */
const FILE = join(__dirname, '..', '..', 'server', 'src', 'tracker', 'poller.service.ts');

/** Line comments and block comments blanked, line count kept, so a hit names its real line and prose about the old code is no hit. */
function blankComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/^[ \t]*\/\/.*$/gm, '');
}

const BARE_WRITE = /\.(issues|comments|pulls)\.set\(/;
/** An ETag kept straight off an answer: `x.issuesEtag = first.etag`, `{ etag: first.etag, … }`. The remembered one a request sends is `prior?.etag`. */
const BARE_ETAG = /etag\s*[:=]\s*\w+\.etag\b/i;

const lines = blankComments(readFileSync(FILE, 'utf8')).split('\n');
const hits = (pattern: RegExp): string[] => lines.flatMap((line, i) => (pattern.test(line) ? [`${i + 1}: ${line.trim()}`] : []));

describe('the poller’s cache writes', () => {
  it('reads the file it guards, and both helpers are in it', () => {
    expect(lines.some((l) => l.includes('function upsertNewer<'))).toBe(true);
    expect(lines.some((l) => l.includes('function wholeListEtag('))).toBe(true);
    expect(BARE_WRITE.test('      state.issues.set(issue.number, issue);')).toBe(true);
    expect(BARE_ETAG.test('      state.issuesEtag = first.etag;')).toBe(true);
    expect(BARE_ETAG.test('        check = { etag: first.etag, ids };')).toBe(true);
  });

  it('puts a row into issues, comments or pulls only through upsertNewer', () => {
    expect(hits(BARE_WRITE)).toEqual([]);
  });

  it('keeps a list’s ETag only through wholeListEtag', () => {
    expect(hits(BARE_ETAG)).toEqual([]);
  });
});
