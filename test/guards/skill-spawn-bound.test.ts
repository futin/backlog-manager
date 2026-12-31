import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';

/**
 * Source guard (#913): no tool under `skills/` starts a program or sends a request without a time limit.
 *
 * The tools are synchronous CLIs that an unattended session waits on, so one child that never exits — a `post-checkout` hook, a git on a dead network mount, a
 * credential prompt — holds the session, its claim and a run's lease for as long as it likes. Limits had been added one call at a time (#586, #760), and each
 * fix left the next bare call to be found by the next audit (#886).
 *
 * Behaviour cannot be the guard: a call with no limit is green in every case that does not hang that one call, which is every case but the one nobody wrote.
 * So this reads the source. Each tool file that starts programs has ONE runner, a function named `runBounded`, which refuses to run without a limit; the guard
 * holds every other line of the file to going through it. The runner is copied, never imported, because a skill's `tools/` imports nothing from another's:
 * pruning one skill must not break the rest.
 *
 * A 300 s limit is past the Bash tool's 120 s default, so the SKILL.md prose at such a call asks for `timeout: 600000`. The signal at the limit is SIGTERM, on
 * which git removes its lock files. A child that ignored it would still be waited for: accepted, because git does not, and SIGKILL would leave the lock files.
 *
 * It parses rather than matching text, unlike its neighbours: these tools carry long comments that quote `spawnSync(`, regexes that hold quotes, and nested
 * template strings, and a hand-written blanker over those would be a second thing to keep right. What it cannot see, stated so nobody reads more into a green:
 * whether the limit a call passes is a sensible one (the runner refuses only a missing or non-positive one), and a request made by anything but `fetch`.
 */

const RUNNER = 'runBounded';
const STARTERS = new Set(['spawnSync', 'execFileSync', 'execSync', 'spawn', 'exec', 'execFile', 'fork']);
const CHILD_PROCESS = /^(?:node:)?child_process$/;

interface Hit {
  line: number;
  text: string;
  why: string;
}

/** True when an object literal among `args` names `key` itself; a spread or a variable does not count, because the guard cannot see into it. */
function passes(args: ts.NodeArray<ts.Expression>, key: string): boolean {
  return args.some(
    (arg) =>
      ts.isObjectLiteralExpression(arg) &&
      arg.properties.some((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name) && p.name.text === key)
  );
}

/** Whether `node` sits inside the file's runner. */
function inRunner(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent) {
    if (ts.isFunctionDeclaration(at) && at.name?.text === RUNNER) return true;
  }
  return false;
}

/** Every unbounded program start and request in `source`, in line order. */
function unbounded(source: string): Hit[] {
  const file = ts.createSourceFile('tool.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const lines = source.split('\n');
  const hits: Hit[] = [];
  const report = (node: ts.Node, why: string): void => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    hits.push({ line, text: lines[line - 1].trim(), why });
  };

  /* The names this file gave `child_process`'s functions, so a renamed import is held to the same rule as a plain one. */
  const starters = new Set(STARTERS);
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !CHILD_PROCESS.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (statement.importClause?.name || !bindings || !ts.isNamedImports(bindings)) report(statement, 'child_process imported whole, so its calls cannot be told apart');
    else for (const element of bindings.elements) starters.add(element.name.text);
  }

  const visit = (node: ts.Node): void => {
    /* An import only names the functions, and it has been read above. */
    if (ts.isImportDeclaration(node)) return;
    if (ts.isStringLiteral(node) && CHILD_PROCESS.test(node.text)) report(node, 'child_process loaded outside a named import');
    if (ts.isIdentifier(node) && starters.has(node.text)) {
      const { parent } = node;
      /* `pattern.exec(…)` and an object key named `spawn` are not `child_process`'s function. */
      const isMember = (ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isPropertyAssignment(parent) && parent.name === node);
      if (!isMember) {
        const called = ts.isCallExpression(parent) && parent.expression === node;
        if (!inRunner(node)) report(node, called ? `${node.text} outside ${RUNNER}` : `${node.text} used as a value`);
        else if (!called || !passes(parent.arguments, 'timeout')) report(node, `${RUNNER} passes ${node.text} no timeout`);
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isFetch =
        (ts.isIdentifier(callee) && callee.text === 'fetch') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fetch' && ts.isIdentifier(callee.expression) && callee.expression.text === 'globalThis');
      if (isFetch && !passes(node.arguments, 'signal')) report(node, 'fetch with no signal');
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits.sort((a, b) => a.line - b.line);
}

/*
 * A closed allowlist: the file, the call's own line (trimmed, so a moved line does not orphan it) and the reason it may stay outside the runner. The reason IS
 * the entry — a bare file name is a place the rule was switched off for no recorded cause.
 */
const EXCEPTIONS: { file: string; call: string; why: string }[] = [
  {
    file: 'backlog-orchestrate/tools/orchestrate.mjs',
    call: 'const result = spawnSync(cmd, {',
    why:
      "the verify command is a shell line a person wrote, not a program this tool chose: it has its own limit (`verifyTimeoutMs()`), its own kill signal, and its timeout is a red row in the run's record rather than an error"
  }
];

const SKILLS = join(__dirname, '..', '..', 'skills');

/** Every tool on disk, `tools/lib/` included. Tests and the libraries only tests import are not tools: they start programs to hang them. */
function tools(): { file: string; source: string }[] {
  return readdirSync(SKILLS, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split('\\').join('/'))
    .filter((file) => /^[^/]+\/tools\/.*\.mjs$/.test(file) && !FOR_TESTS.test(file) && !file.includes('/fixtures/'))
    .map((file) => ({ file, source: readFileSync(join(SKILLS, file), 'utf8') }));
}

/** A test, or a library only tests import: it starts programs in order to hang them, so it is no tool. */
const FOR_TESTS = /(?:\.test|-test-lib)\.mjs$/;

/**
 * The tools that `prose` (every skill's Markdown) and the scanned files themselves name but the scan did not read. This is what "the scan reached everything"
 * rests on, and it is asked of two sources the glob has no part in: a session runs the entry points its SKILL.md names by path, and an entry point names the
 * rest by relative path, in an `import` or a `new URL`. A count could not do it: a floor low enough not to need an edit per new tool is one a whole skill can
 * leave under.
 */
function unscanned(files: { file: string; source: string }[], prose: string): string[] {
  const scanned = new Set(files.map(({ file }) => file));
  const named = [...prose.matchAll(/\bskills\/([\w./-]+\.mjs)\b/g)].map((match) => match[1]);
  const imported = files.flatMap(({ file, source }) =>
    [...source.matchAll(/(?:from |import\(|new URL\()'(\.{1,2}\/[\w./-]+\.mjs)'/g)].map((match) => posix.join(posix.dirname(file), match[1]))
  );
  return [...new Set([...named, ...imported])].filter((file) => !FOR_TESTS.test(file) && !scanned.has(file)).sort();
}

const skillProse = (): string =>
  readdirSync(SKILLS, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.md'))
    .map((file) => readFileSync(join(SKILLS, file), 'utf8'))
    .join('\n');

function offenders(files: { file: string; source: string }[], exceptions = EXCEPTIONS): string[] {
  return files.flatMap(({ file, source }) =>
    unbounded(source)
      .filter((hit) => !exceptions.some((entry) => entry.file === file && entry.call === hit.text))
      .map((hit) => `${file}:${hit.line} — ${hit.why} — ${hit.text}`)
  );
}

const RUNNER_SOURCE = [
  "import { spawnSync } from 'node:child_process'",
  'export function runBounded(command, args, { timeout, ...options }) {',
  '  return spawnSync(command, args, { ...options, timeout })',
  '}'
].join('\n');

describe('the scan reports a planted defect by file and line', () => {
  it('reports a bare spawnSync outside the runner', () => {
    const call = "const r = spawnSync('git', ['-C', root, 'status'], { encoding: 'utf8', timeout: 5 })";
    expect(offenders([{ file: 'x/tools/x.mjs', source: `${RUNNER_SOURCE}\n${call}` }])).toEqual([`x/tools/x.mjs:5 — spawnSync outside runBounded — ${call}`]);
  });

  it('reports a runner whose call passes no timeout', () => {
    const call = 'return spawnSync(command, args, options)';
    const source = `import { spawnSync } from 'node:child_process'\nfunction runBounded(command, args, options) {\n  ${call}\n}`;
    expect(offenders([{ file: 'x/tools/x.mjs', source }])).toEqual([`x/tools/x.mjs:3 — runBounded passes spawnSync no timeout — ${call}`]);
  });

  it('reports a fetch whose options carry no signal', () => {
    const call = 'const res = await fetch(url, { method })';
    expect(offenders([{ file: 'x/tools/x.mjs', source: `const method = 'GET'\n${call}` }])).toEqual([`x/tools/x.mjs:2 — fetch with no signal — ${call}`]);
  });

  it('reports the ways round a call by name: a renamed import, a function passed on, the module imported whole or loaded late', () => {
    const renamed = "import { execFileSync as run } from 'child_process'\nrun('git', [])";
    expect(unbounded(renamed).map((hit) => hit.line)).toEqual([2]);
    expect(unbounded("import { spawnSync } from 'node:child_process'\nconst go = spawnSync").map((hit) => hit.line)).toEqual([2]);
    expect(unbounded("import * as cp from 'node:child_process'").map((hit) => hit.line)).toEqual([1]);
    expect(unbounded("const cp = await import('node:child_process')").map((hit) => hit.line)).toEqual([1]);
    expect(unbounded('await fetch(url)').map((hit) => hit.line)).toEqual([1]);
  });

  it('passes a bounded runner, a fetch with a signal, a regex exec and a call quoted in a comment or a string', () => {
    expect(unbounded(RUNNER_SOURCE)).toEqual([]);
    expect(unbounded('await fetch(url, { method, signal: AbortSignal.timeout(5) })\nawait fetch(url, { signal })')).toEqual([]);
    expect(unbounded("const m = /a'b/.exec(text)\n// spawnSync('git', [])\nconst s = `spawnSync('git') and ${m}`")).toEqual([]);
  });
});

describe('the scan says which tools it did not read', () => {
  const entry = { file: 'x/tools/x.mjs', source: "import { y } from './lib/y.mjs'\nconst z = new URL('./z.mjs', import.meta.url)" };
  const rest = [
    { file: 'x/tools/lib/y.mjs', source: "import { x } from '../x.mjs'" },
    { file: 'x/tools/z.mjs', source: '' }
  ];
  const prose = 'node "${CLAUDE_PLUGIN_ROOT}/skills/x/tools/x.mjs" go, pinned by `skills/x/tools/x.test.mjs`';

  it('is content when every tool named or imported was read', () => {
    expect(unscanned([entry, ...rest], prose)).toEqual([]);
  });

  it('names an entry point that moved out of tools/, and a library the glob no longer reaches', () => {
    expect(unscanned(rest, prose)).toEqual(['x/tools/x.mjs']);
    expect(unscanned([entry], prose)).toEqual(['x/tools/lib/y.mjs', 'x/tools/z.mjs']);
  });

  /* The two losses a count let through, on the real tree. */
  it('notices the jira tool gone, and every tools/lib/ gone', () => {
    const found = tools();
    const docs = skillProse();
    expect(unscanned(found.filter(({ file }) => !file.startsWith('jira/')), docs)).toEqual(['jira/tools/jira.mjs']);
    expect(unscanned(found.filter(({ file }) => !file.includes('/lib/')), docs)).not.toEqual([]);
  });
});

describe('no skill tool starts a program or sends a request without a limit', () => {
  /* A scan that misses a tool passes over it in silence, so what it read is checked first. */
  it('reads every tool the skills name or import, and finds a runner in every one that imports child_process', () => {
    const found = tools();
    const prose = skillProse();
    /* Per skill, so that neither the scan nor the prose it is checked against can be empty unnoticed. */
    const withTools = [...new Set(found.map(({ file }) => file.split('/')[0]))];
    expect(withTools.filter((skill) => !new RegExp(`\\bskills/${skill}/tools/[\\w-]+\\.mjs`).test(prose))).toEqual([]);
    expect(withTools).toContain('backlog');
    expect(unscanned(found, prose)).toEqual([]);
    const starting = found.filter(({ source }) => /from '(?:node:)?child_process'/.test(source));
    expect(starting.filter(({ source }) => !source.includes(`function ${RUNNER}(`)).map(({ file }) => file)).toEqual([]);
  });

  it('has no call outside its runner and no request without a signal', () => {
    expect(offenders(tools())).toEqual([]);
  });

  /* Closed both ways: an entry that no longer matches a call would let the next one into that file unremarked. */
  it('keeps no exception that has stopped being load-bearing', () => {
    const scanned = new Map(tools().map(({ file, source }) => [file, unbounded(source)]));
    expect(EXCEPTIONS.filter((entry) => !(scanned.get(entry.file) ?? []).some((hit) => hit.text === entry.call))).toEqual([]);
    expect(EXCEPTIONS.filter((entry) => entry.why.trim() === '')).toEqual([]);
  });
});
