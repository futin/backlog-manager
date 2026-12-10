import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Source guard (#753), in the shape `test/guards/fixture-clock.test.ts` uses: read the suites, assert on their text.
 *
 * A wait for a request the case did not await must be bounded by real time, never by a count of event-loop turns. A turn count holds only while the path
 * being waited on stays synchronous between its awaits; #749 put a Mongo read in front of most routes, and on a loaded CI runner that round trip outlasted
 * 400–500 `setImmediate` turns — CI runs 48379464694 (5 cases, `until: condition never held`) and 48383374132 (1 case, `Received number of calls: 0`) went red
 * after green local runs. The fix is `waitUntil` (`test/helpers/wait-until.ts`): fast turns first, then real 5 ms sleeps up to a real deadline.
 *
 * Behaviour cannot be the guard, for the reason it cannot in `fixture-clock.test.ts`: a turn-counted wait is green on every idle machine, so the suite that adds
 * the next one passes every check on the way in and goes red only on a busy runner, weeks later, under someone else's PR.
 *
 * What it flags: a `for`/`while` loop whose body awaits `setImmediate`, whose header compares against a numeric literal, and whose header and body name no real
 * clock — no `setTimeout` (a sleep, real by construction or captured as `realSetTimeout`), no `performance.now`, `Date.now` or `hrtime`. What it cannot see,
 * stated so nobody reads more into a green: a turn loop hidden behind a helper call (`await flush()` inside the loop), or a `setImmediate` wrapped in a named
 * promise outside the loop.
 */

/*
 * Comments are blanked before anything is matched, as `fixture-clock.test.ts` does: the suites and helpers explain at length why a turn-counted wait is
 * wrong, and several quote one. Quoted strings are blanked too, so a `{` or `)` inside a literal cannot unbalance the loop scanner. Newlines survive both, so
 * line numbers stay the file's own.
 */
function blank(src: string): string {
  const keepLines = (match: string): string => match.replace(/[^\n]/g, ' ');
  return src
    .replace(/\/\*[\s\S]*?\*\//g, keepLines)
    .replace(/(^|[^:])\/\/.*$/gm, (m, lead: string) => lead + keepLines(m.slice(lead.length)))
    .replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, (m) => m[0] + ' '.repeat(m.length - 2) + m[0]);
}

/** Index just past the bracket that closes the one at `open`, or -1 when the source never closes it. */
function closeOf(src: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const stack: string[] = [];
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

/** Index just past a single-statement loop body starting at `from`: the first `;` outside every bracket. */
function statementEnd(src: string, from: number): number {
  let depth = 0;
  for (let i = from; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '(' || ch === '{' || ch === '[') depth += 1;
    else if (ch === ')' || ch === '}' || ch === ']') depth -= 1;
    else if (ch === ';' && depth === 0) return i + 1;
  }
  return -1;
}

const NUMERIC_BOUND = /[<>]=?\s*\d[\d_]*/;
const REAL_CLOCK = /[sS]etTimeout|performance\.now|Date\.now|hrtime/;

/** Every turn-counted wait in `source`, as its 1-based line and that line's trimmed text — the pair an allowlist entry names. */
function turnBoundedWaits(source: string): { line: number; text: string }[] {
  const src = blank(source);
  const lines = source.split('\n');
  const found: { line: number; text: string }[] = [];
  for (const match of src.matchAll(/\b(for|while)\s*\(/g)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const headerEnd = closeOf(src, open);
    if (headerEnd < 0) continue;
    let bodyStart = headerEnd;
    while (/\s/.test(src[bodyStart] ?? '')) bodyStart += 1;
    const bodyEnd = src[bodyStart] === '{' ? closeOf(src, bodyStart) : statementEnd(src, bodyStart);
    if (bodyEnd < 0) continue;
    const header = src.slice(open, headerEnd);
    const body = src.slice(bodyStart, bodyEnd);
    if (!body.includes('setImmediate') || !NUMERIC_BOUND.test(header) || REAL_CLOCK.test(header + body)) continue;
    const line = src.slice(0, match.index).split('\n').length;
    found.push({ line, text: lines[line - 1].trim() });
  }
  return found;
}

/*
 * A closed allowlist: every entry names the file and the loop's own line (trimmed, so a re-indent or a moved line does not orphan it), and carries the reason
 * the fixed count is correct there. The reason IS the entry — a bare file name is a place the rule was switched off for no recorded cause.
 */
const ALLOWED: { file: string; text: string; why: string }[] = [
  {
    file: 'github/github-sweep-route.test.ts',
    text: 'for (let i = 0; i < 50; i += 1) await new Promise((r) => setImmediate(r));',
    why: 'a negative check: it asserts the press has NOT answered one millisecond before the bound, so a fixed count is the point — a real-time bound would only make the same assertion slower'
  },
  {
    file: 'gitlab/gitlab-poller.test.ts',
    text: 'for (let i = 0; i < 25; i++) await new Promise<void>((resolve) => setImmediate(resolve));',
    why: 'settle() is a generic flush, not a wait for one named request: the poller is built from in-process fakes with no Mongo read in front of the fetch it flushes, so the path stays turn-bounded, and half its 21 callers then assert that nothing happened'
  },
  {
    file: 'gitlab/gitlab-routes.test.ts',
    text: 'for (let i = 0; i < 25; i++) await new Promise<void>((resolve) => setImmediate(resolve));',
    why: 'settle() is a generic flush after an awaited bootstrap and an awaited sweep; no case waits through it for a named request — the assertions after it are on an awaited GET and on secrets being absent'
  }
];

const TEST_DIR = join(__dirname, '..');

function scannedFiles(): { file: string; source: string }[] {
  return readdirSync(TEST_DIR, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.test\.tsx?$/.test(file))
    .map((file) => ({ file: file.split('\\').join('/'), source: readFileSync(join(TEST_DIR, file), 'utf8') }));
}

const isAllowed = (file: string, text: string, allowed = ALLOWED): boolean => allowed.some((entry) => entry.file === file && entry.text === text);

function offenders(files: { file: string; source: string }[], allowed = ALLOWED): string[] {
  return files.flatMap(({ file, source }) =>
    turnBoundedWaits(source)
      .filter((hit) => !isAllowed(file, hit.text, allowed))
      .map((hit) => `${file}:${hit.line} — ${hit.text}`)
  );
}

describe('turnBoundedWaits', () => {
  it('flags a turn-counted wait for a condition', () => {
    /* Built from two halves so #753's own grep (`i < N && … await new Promise((r) => setImmediate`) does not list this file as an offender. */
    const loop = 'for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => ' + 'setImmediate(r));';
    const src = ['it("x", async () => {', `  ${loop}`, '});'].join('\n');
    expect(turnBoundedWaits(src)).toEqual([{ line: 2, text: loop }]);
  });

  it('flags a block-bodied loop and a numeric bound written with separators', () => {
    const src = 'for (let i = 0; i < 2_000; i += 1) {\n  if (done()) break;\n  await new Promise((r) => setImmediate(r));\n}';
    expect(turnBoundedWaits(src).map((hit) => hit.line)).toEqual([1]);
  });

  it('passes the shape the fixed suites used: fast turns, then a real-timer sleep up to a deadline', () => {
    const counted = 'for (let i = 0; i < 2_400 && !cond(); i += 1) {\n  await new Promise((r) => (i < 400 ? setImmediate(r) : realSetTimeout(r, 5)));\n}';
    const deadline = 'const deadline = performance.now() + ms;\nfor (let i = 0; !cond() && performance.now() < deadline; i++) {\n  await new Promise((r) => (i < 500 ? setImmediate(r) : setTimeout(r, 5)));\n}';
    expect(turnBoundedWaits(counted)).toEqual([]);
    expect(turnBoundedWaits(deadline)).toEqual([]);
  });

  it('passes the shared helper, a wall-clock while loop, and a loop that never touches setImmediate', () => {
    const helper = readFileSync(join(TEST_DIR, 'helpers/wait-until.ts'), 'utf8');
    expect(turnBoundedWaits(helper)).toEqual([]);
    expect(turnBoundedWaits('while (!done() && Date.now() - started < 2_000) await new Promise((r) => setImmediate(r));')).toEqual([]);
    expect(turnBoundedWaits('for (let i = 0; i < 3; i++) await tick();')).toEqual([]);
  });

  it('ignores a turn-counted wait quoted in a comment', () => {
    expect(turnBoundedWaits('/*\n for (let i = 0; i < 500 && x; i++) await new Promise((r) => ' + 'setImmediate(r));\n*/\n// for (let i = 0; i < 9; i++) setImmediate(r);')).toEqual([]);
  });

  it('passes an allowlisted negative check, and fails the same loop once its entry is removed', () => {
    const entry = ALLOWED[0];
    const files = [{ file: entry.file, source: `  ${entry.text}\n` }];
    expect(offenders(files)).toEqual([]);
    expect(offenders(files, ALLOWED.filter((e) => e !== entry))).toEqual([`${entry.file}:1 — ${entry.text}`]);
  });
});

describe('no jest suite waits for an unawaited request by counting event-loop turns', () => {
  /* A scan that finds nothing passes vacuously, so the count is asserted first. */
  it('finds the suites at all', () => {
    expect(scannedFiles().length).toBeGreaterThanOrEqual(200);
  });

  it('has no turn-counted wait outside the allowlist — use waitUntil (test/helpers/wait-until.ts)', () => {
    expect(offenders(scannedFiles())).toEqual([]);
  });

  /* Closed both ways: an entry that no longer matches a loop would let the next one into that file unremarked. */
  it('keeps no allowlist entry that has stopped being load-bearing', () => {
    const scanned = new Map(scannedFiles().map((entry) => [entry.file, entry.source]));
    const stale = ALLOWED.filter((entry) => !turnBoundedWaits(scanned.get(entry.file) ?? '').some((hit) => hit.text === entry.text));
    expect(stale).toEqual([]);
    expect(ALLOWED.filter((entry) => entry.why.trim() === '')).toEqual([]);
  });
});
