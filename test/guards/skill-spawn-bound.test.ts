import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';

import { runMjs } from '../helpers/mjs-twin';

/**
 * Every program a skill tool starts, and every request it sends, carries a time limit (#913). The tools are synchronous CLIs run by unattended sessions: one
 * `spawnSync('git', …)` with no `timeout` against a stalled disk, a hung hook or a dead mount blocks the driver for good while it holds a run's lease or a
 * tick's lock, and nothing outside can tell it from slow work. The limits were added call by call (#585, #586, #760) and each new call was born without one.
 *
 * So the rule is on the SHAPE, read from the source: a tool file reaches `node:child_process` only inside its own `runBounded`, which passes a `timeout` and
 * refuses a call that names none; and a `fetch` spells its `signal` at the call. Source, not behaviour, because nothing goes red at runtime until the day
 * something hangs. The AST rather than a regex, so a comment that quotes `spawnSync(` is not a call and an aliased import is still one.
 *
 * Why, and what a caller does with a timeout: `docs/subsystems/invariants.md`, "No child process or request in a skill tool is unbounded".
 */

const REPO = join(__dirname, '..', '..');
const RUNNER = 'runBounded';
const CHILD_PROCESS = new Set(['node:child_process', 'child_process']);

interface Finding {
  file: string;
  line: number;
  call: string;
  why: string;
}

interface Exception {
  file: string;
  /** The finding's `call`, exactly. */
  call: string;
  reason: string;
}

/** Calls allowed to break the rule, each with its reason. Empty on purpose: every call in the tree fits it. An entry that matches nothing fails the suite. */
const EXCEPTIONS: Exception[] = [];

/** The tool files that ship: every `.mjs` under a skill's `tools/`, any depth, less the suites and the libraries only a suite imports. */
function toolFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const at = join(dir, entry.name);
      if (entry.isDirectory()) return walk(at);
      return entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs') && !entry.name.endsWith('-test-lib.mjs') ? [at] : [];
    });
  return readdirSync(join(REPO, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      try {
        return walk(join(REPO, 'skills', entry.name, 'tools'));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw e;
      }
    })
    .map((file) => relative(REPO, file))
    .sort();
}

const property = (node: ts.Expression | undefined, name: string): boolean =>
  node !== undefined && ts.isObjectLiteralExpression(node) && node.properties.some((p) => p.name !== undefined && ts.isIdentifier(p.name) && p.name.text === name);

/** Every unbounded child process or request in one file's source. */
function findings(file: string, source: string): Finding[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found: Finding[] = [];
  const report = (node: ts.Node, call: string, why: string): void => {
    found.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, call, why });
  };

  // The local names bound to `child_process`: named, aliased, default and namespace imports alike.
  const childNames = new Set<string>();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !CHILD_PROCESS.has(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause?.name) childNames.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) childNames.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) childNames.add(element.name.text);
  }

  const visit = (node: ts.Node, inRunner: boolean): void => {
    if (ts.isImportDeclaration(node)) return;
    // Loaded any other way — `require`, a dynamic `import()`, a re-export — the names below cannot be followed, so the load itself is the finding.
    if (ts.isStringLiteral(node) && CHILD_PROCESS.has(node.text)) report(node, node.text, 'child_process is loaded some way other than a static import');

    if (ts.isIdentifier(node) && childNames.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
      // `cp.spawnSync(…)` through a namespace: the callee is the property access around the identifier.
      const callee = ts.isPropertyAccessExpression(node.parent) ? node.parent : node;
      const call = ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : null;
      const name = callee.getText(tree);
      if (!inRunner) report(node, name, `outside ${RUNNER}`);
      else if (call === null || !call.arguments.some((arg) => property(arg, 'timeout'))) report(node, name, `${RUNNER} passes it no timeout`);
    }

    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === RUNNER) {
      const options = node.arguments[2];
      const literal = options !== undefined && ts.isObjectLiteralExpression(options);
      const spread = literal && options.properties.some(ts.isSpreadAssignment);
      if (options === undefined || (literal && !spread && !property(options, 'timeout'))) report(node, RUNNER, 'called without a timeout');
    }

    if (ts.isIdentifier(node) && node.text === 'fetch' && !ts.isPropertyAssignment(node.parent)) {
      const callee = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
      const isGlobal = callee === node || callee.getText(tree) === 'globalThis.fetch';
      const call = ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : null;
      if (isGlobal && !property(call?.arguments[1], 'signal')) report(node, 'fetch', 'its options carry no signal');
    }

    const named = ts.isFunctionDeclaration(node) && node.name?.text === RUNNER;
    ts.forEachChild(node, (child) => visit(child, inRunner || named));
  };
  visit(tree, false);
  return found;
}

/** `found` less what the table allows, and the table's entries that allowed nothing. */
function applyExceptions(found: Finding[], exceptions: Exception[]): { left: Finding[]; stale: Exception[] } {
  const matches = (f: Finding, e: Exception): boolean => f.file === e.file && f.call === e.call;
  return { left: found.filter((f) => !exceptions.some((e) => matches(f, e))), stale: exceptions.filter((e) => !found.some((f) => matches(f, e))) };
}

const FILES = toolFiles();
const sources = new Map(FILES.map((file) => [file, readFileSync(join(REPO, file), 'utf8')]));
const scan = (planted: Record<string, string> = {}): Finding[] =>
  [...sources, ...Object.entries(planted)].flatMap(([file, source]) => findings(file, source));

describe('the skill tools as they are', () => {
  it('finds the tool files on disk and leaves the suites out', () => {
    expect(FILES).toContain('skills/backlog-orchestrate/tools/orchestrate.mjs');
    expect(FILES).toContain('skills/backlog-retro/tools/lib/paths.mjs');
    expect(FILES.filter((file) => /test/.test(file))).toEqual([]);
  });

  it('starts no program and sends no request without a time limit', () => {
    const { left, stale } = applyExceptions(scan(), EXCEPTIONS);
    expect(left).toEqual([]);
    expect(stale).toEqual([]);
  });
});

describe('a planted defect is reported by file and line', () => {
  const FILE = 'skills/planted/tools/planted.mjs';

  it('a bare spawnSync outside the runner', () => {
    const source = "import { spawnSync } from 'node:child_process';\n\nexport const head = () => spawnSync('git', ['rev-parse', 'HEAD'], { timeout: 5 });\n";
    expect(scan({ [FILE]: source })).toEqual([{ file: FILE, line: 3, call: 'spawnSync', why: 'outside runBounded' }]);
  });

  it('a runner whose call passes no timeout', () => {
    const source =
      "import { spawnSync } from 'node:child_process';\nfunction runBounded(cmd, args, options) {\n  return spawnSync(cmd, args, options);\n}\nrunBounded('git', [], { timeout: 5 });\n";
    expect(scan({ [FILE]: source })).toEqual([{ file: FILE, line: 3, call: 'spawnSync', why: 'runBounded passes it no timeout' }]);
  });

  it('a fetch whose options carry no signal', () => {
    const source = "export async function send(url, method) {\n  return fetch(url, { method });\n}\n";
    expect(scan({ [FILE]: source })).toEqual([{ file: FILE, line: 2, call: 'fetch', why: 'its options carry no signal' }]);
  });

  it.each([
    ['an aliased import', "import { execFileSync as run } from 'child_process';\nrun('git', []);\n", 'run', 2],
    ['a namespace import', "import * as cp from 'node:child_process';\ncp.exec('git status');\n", 'cp.exec', 2],
    ['a default import', "import cp from 'node:child_process';\ncp.spawn('git');\n", 'cp.spawn', 2],
    ['a function handed on rather than called', "import { spawn } from 'node:child_process';\nexport const start = spawn;\n", 'spawn', 2],
    ['a dynamic import', "const cp = await import('node:child_process');\n", 'node:child_process', 1],
    ['a runner call with no options', "import { runBounded } from './lib.mjs';\nrunBounded('git', []);\n", 'runBounded', 2],
    ['a runner call whose options name no timeout', "import { runBounded } from './lib.mjs';\nrunBounded('git', [], { cwd: '/' });\n", 'runBounded', 2],
    ['a fetch with no options', "await fetch('http://127.0.0.1');\n", 'fetch', 1],
    ['a fetch handed on rather than called', "export const send = fetch;\n", 'fetch', 1],
    ['a fetch through globalThis', "await globalThis.fetch('http://127.0.0.1', {});\n", 'fetch', 1]
  ])('%s', (_name, source, call, line) => {
    expect(findings(FILE, source).map((f) => [f.call, f.line])).toEqual([[call, line]]);
  });

  it('a comment or a string that only mentions a call is not one', () => {
    expect(findings(FILE, "// spawnSync('git', []) and fetch(url)\nexport const text = 'spawnSync fetch';\nexport const o = { fetch: 1 };\n")).toEqual([]);
  });
});

describe('the exceptions table', () => {
  const finding: Finding = { file: 'a.mjs', line: 3, call: 'spawnSync', why: 'outside runBounded' };

  it('lets a listed call through, and no other', () => {
    const other = { ...finding, call: 'spawn' };
    expect(applyExceptions([finding, other], [{ file: 'a.mjs', call: 'spawnSync', reason: 'x' }])).toEqual({ left: [other], stale: [] });
  });

  it('reports an entry that matches nothing', () => {
    const stale = { file: 'gone.mjs', call: 'spawnSync', reason: 'x' };
    expect(applyExceptions([finding], [stale])).toEqual({ left: [finding], stale: [stale] });
  });
});

// Every runner on disk, found rather than listed, so a copy added to a new tool is held to the same behaviour the day it lands.
const RUNNERS = FILES.filter((file) => new RegExp(`function ${RUNNER}\\(`).test(sources.get(file) ?? ''));

describe('each file that starts a program has a runner that behaves', () => {
  it('has one runner per file that imports child_process', () => {
    expect(RUNNERS).toEqual(FILES.filter((file) => /from '(node:)?child_process'/.test(sources.get(file) ?? '')));
    expect(RUNNERS.length).toBeGreaterThan(0);
  });

  it.each(RUNNERS)('%s', (file) => {
    const out = runMjs<{
      refused: string[];
      thrown: { message: string; timedOut: unknown; ms: number };
      asked: { status: number | null; timeoutMessage: string };
      nonZero: { status: number; stdout: string; hasMessage: boolean };
    }>(
      { tool: file },
      `
      const refused = [undefined, {}, { timeout: 0 }, { timeout: -1 }, { timeout: Infinity }].map((options) => {
        try { m.tool.runBounded('true', [], options); return 'ran'; } catch (e) { return e.name; }
      });
      const from = Date.now();
      let thrown = null;
      try { m.tool.runBounded('sleep', ['30'], { timeout: 200 }); } catch (e) { thrown = { message: e.message, timedOut: e.timedOut, ms: Date.now() - from }; }
      const killed = m.tool.runBounded('sleep', ['30'], { timeout: 1000, timeoutAsResult: true });
      const done = m.tool.runBounded('sh', ['-c', 'echo said; exit 3'], { timeout: 20000, encoding: 'utf8' });
      return {
        refused,
        thrown,
        asked: { status: killed.status, timeoutMessage: killed.timeoutMessage },
        nonZero: { status: done.status, stdout: done.stdout, hasMessage: 'timeoutMessage' in done }
      };`
    );
    expect(out.refused).toEqual(['TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError']);
    expect(out.thrown.message).toBe('sleep 30 did not finish within 200 ms');
    expect(out.thrown.timedOut).toBe(true);
    expect(out.thrown.ms).toBeLessThan(20_000);
    expect(out.asked).toEqual({ status: null, timeoutMessage: 'sleep 30 did not finish within 1 s' });
    expect(out.nonZero).toEqual({ status: 3, stdout: 'said\n', hasMessage: false });
  });
});
