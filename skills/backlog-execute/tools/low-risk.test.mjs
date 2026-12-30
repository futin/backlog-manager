// Cases for `low-risk.mjs`: a table over the pure `classify`, then the real CLI in a child process against a temp git repo with an `origin` remote.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpawnTimeoutError, classify, runBounded } from './low-risk.mjs';

const SCRIPT = fileURLToPath(new URL('./low-risk.mjs', import.meta.url));

// Entry builders. `m` is a plain modification, `a` an addition; `x` overrides any field.
const m = (p, added = 1, deleted = 0, x = {}) => ({ status: 'M', path: p, oldMode: '100644', newMode: '100644', added, deleted, ...x });
const a = (p, added = 1, deleted = 0, x = {}) => ({ status: 'A', path: p, oldMode: '000000', newMode: '100644', added, deleted, ...x });
const other = (status, p, x = {}) => ({ status, path: p, oldMode: '100644', newMode: '100644', added: 1, deleted: 0, ...x });

// The refusal every file outside the listed kinds gets (#911).
const unlisted = (p) => `${p} is not on the low-risk list`;

const CASES = [
  ['empty list', [], false, null, 'empty diff'],
  ['only backlog/ rename', [other('R', 'backlog/bugs/done/x.md', { oldPath: 'backlog/bugs/open/x.md', added: 0 })], false, null, 'empty diff'],
  ['backlog/ ignored next to docs', [other('R', 'backlog/bugs/done/x.md', { oldPath: 'backlog/bugs/open/x.md', added: 0 }), m('README.md', 3, 1)], true, 'docs'],
  ['docs no size limit', [m('docs/guide.md', 500, 200)], true, 'docs'],
  ['docs/conf.py is patch', [m('docs/conf.py', 1, 1)], true, 'patch'],
  ['CMakeLists.txt is no longer patch: not listed (#911)', [m('CMakeLists.txt', 1, 0)], false, null, unlisted('CMakeLists.txt')],
  ['LICENSE.txt docs', [m('LICENSE.txt', 900, 0)], true, 'docs'],
  ['license docs', [m('license', 900, 0)], true, 'docs'],
  ['CLAUDE.md patch', [m('CLAUDE.md', 1, 0)], true, 'patch'],
  ['nested AGENTS.md too big for patch', [m('sub/AGENTS.md', 80, 0)], false, null, '80 lines, patch limit 40'],
  ['agents/x.md patch', [m('agents/x.md', 2, 0)], true, 'patch'],
  ['tests with README', [m('test/a.test.ts', 300, 10), m('README.md', 5, 0)], true, 'tests'],
  ['spec file added', [a('src/foo.spec.ts', 50, 0)], true, 'tests'],
  ['tests/test_x.py added', [a('tests/test_x.py', 5, 0)], true, 'tests'],
  // TEST_NAME reads whole name parts: `_test.` before the extension (Go's spelling) and `test_` at the very start. 80 lines is over the patch limit, so a name
  // that only looks like a test and is read as one changes the verdict, not just the category (#1064).
  ['pkg/server_test.go is tests', [m('pkg/server_test.go', 300, 10)], true, 'tests'],
  ...['src/latest_news.ts', 'src/contest_rules.py', 'src/mytest.ts'].map((p) => [
    `only looks like a test ${p}`, [m(p, 80, 0)], false, null, '80 lines, patch limit 40',
  ]),
  ['test/jest.config.ts is no longer patch: a runner config (#911)', [m('test/jest.config.ts', 1, 0)], false, null, unlisted('test/jest.config.ts')],
  ['setup-env.ts is patch', [m('test/setup-env.ts', 1, 0)], true, 'patch'],
  ['conftest.py is no longer patch: a runner config (#911)', [m('conftest.py', 1, 0)], false, null, unlisted('conftest.py')],
  // #806: source under a test dir with no test name is harness — it changes how many suites behave, so it answers to patch's limits. Data files stay tests.
  ['test/helpers/env.ts is patch', [m('test/helpers/env.ts', 1, 0)], true, 'patch'],
  ['test/helpers/global-setup.ts is patch', [m('test/helpers/global-setup.ts', 1, 0)], true, 'patch'],
  ['test/helpers/act-guard.ts too big for patch', [m('test/helpers/act-guard.ts', 80, 0)], false, null, '80 lines, patch limit 40'],
  ['tests/support/helper.py is patch', [m('tests/support/helper.py', 1, 0)], true, 'patch'],
  ['harness beside a big test is too big for patch', [m('test/a.test.ts', 300, 0), m('test/helpers/env.ts', 1, 0)], false, null, '301 lines, patch limit 40'],
  ['test fixture data is tests', [m('test/fixtures/data.json', 300, 0)], true, 'tests'],
  ['snapshot is tests', [m('test/__snapshots__/a.test.ts.snap', 50, 0)], true, 'tests'],
  ['worked patch example', [m('src/a.ts', 12, 3), m('src/b.ts', 4, 1), m('README.md', 10, 0)], true, 'patch'],
  ['patch plus added test', [m('src/a.ts', 12, 3), m('src/b.ts', 4, 1), m('README.md', 10, 0), a('test/a.test.ts', 5, 0)], false, null, 'test/a.test.ts added'],
  ['four files', [1, 2, 3, 4].map((n) => m(`src/${n}.ts`, 1, 0)), false, null, '4 files, patch limit 3'],
  ['41 lines', [m('src/a.ts', 30, 11)], false, null, '41 lines, patch limit 40'],
  ['40 lines', [m('src/a.ts', 30, 10)], true, 'patch'],
  ['binary', [m('assets/logo.png', null, null)], false, null, 'assets/logo.png is binary'],
  ['deleted', [other('D', 'src/a.ts')], false, null, 'src/a.ts deleted'],
  ['renamed', [other('R', 'src/b.ts', { oldPath: 'src/a.ts' })], false, null, 'src/a.ts renamed'],
  ['copied', [other('C', 'src/b.ts', { oldPath: 'src/a.ts' })], false, null, 'src/a.ts copied'],
  ['type change', [other('T', 'src/a.ts')], false, null, 'src/a.ts changed type'],
  ['unmerged', [other('U', 'src/a.ts')], false, null, 'src/a.ts unmerged'],
  ['status X', [other('X', 'src/a.ts')], false, null, 'src/a.ts: status X'],
  ['submodule', [m('vendor/lib', 1, 1, { oldMode: '160000', newMode: '160000' })], false, null, 'vendor/lib is a submodule'],
  ['symlink', [a('link', 1, 0, { newMode: '120000' })], false, null, 'link is a symlink'],
  ['mode change', [m('run.sh', 0, 0, { newMode: '100755' })], false, null, 'run.sh mode changed'],
  ['add with 000000 old mode', [a('new.md', 1, 0)], true, 'docs'],
  ...[
    'package.json', 'packages/x/package.json', 'pnpm-lock.yaml', 'requirements-dev.txt', 'Gemfile.lock', 'composer.json', '.github/workflows/ci.yml',
    '.gitlab-ci.yml', 'Dockerfile.prod', 'docker-compose.dev.yml', 'db/migrations/001.sql', 'src/migrate/x.ts', '.env.local', 'config/.env',
    '.claude/rules/x.md', 'skills/foo/SKILL.md',
  ].map((p) => [`deny ${p}`, [m(p, 1, 0)], false, null, `${p} is never low-risk`]),
  ['docs/skills not denied', [m('docs/skills/x.md', 1, 0)], true, 'docs'],
  // #1030: Markdown an agent or a tool reads as instructions is never documentation, wherever it lives and however small the change.
  ...[
    'a/.github/x.md', 'packages/x/.github/a.md', 'packages/x/.claude/skills/deploy/SKILL.md', 'packages/x/.claude/commands/a.md',
    'plugins/a/skills/b/SKILL.md', 'plugins/a/skills/b/references/x.md', '.agents/skills/x/SKILL.md', '.codex/prompts/a.md', '.cursor/rules/a.md',
    '.clinerules/a.md', 'packages/x/agents/a.md', 'commands/a.md', 'packages/x/Hooks/a.md', 'packages/x/skill.MD', 'docs/x/SKILL.md', 'docs/.claude/a.md',
    'CLAUDE.local.md', 'AGENTS.override.md', 'packages/x/gemini.local.md',
  ].flatMap((p) => [1, 500].map((lines) => [`agent instructions at depth ${p}, ${lines} lines`, [m(p, lines, 0)], false, null, unlisted(p)])),
  ...['docs/skills/x.md', 'doc/agents/x.md', 'Docs/rules/x.md', 'README.md', 'packages/x/README.md'].map((p) => [
    `still docs ${p}`, [m(p, 500, 0)], true, 'docs',
  ]),
  ['a nested CLAUDE.md is still patch', [m('packages/x/CLAUDE.md', 5, 0)], true, 'patch'],
  ['binary beats deny', [m('package.json', null, null)], false, null, 'package.json is binary'],
  ['deny beats docs', [m('.github/x.md', 1, 0)], false, null, '.github/x.md is never low-risk'],
  ['rule-major: binary beats earlier deleted', [other('D', 'src/a.ts'), m('b.png', null, null)], false, null, 'b.png is binary'],
  ['deleted manifest says deleted', [other('D', 'package.json')], false, null, 'package.json deleted'],
  ['mode change beats deny', [m('package.json', 0, 0, { newMode: '100755' })], false, null, 'package.json mode changed'],
  ['only top-level backlog/ ignored', [m('src/backlog/x.ts', 50, 0)], false, null, '50 lines, patch limit 40'],
  // #759: only item files under backlog/ are execute's bookkeeping; the store's config (verify.json, source.json) and furniture are behaviour, never low-risk.
  ['backlog/verify.json alone denied', [m('backlog/verify.json', 1, 3)], false, null, 'backlog/verify.json is never low-risk'],
  ['backlog/verify.json beside docs denied', [m('backlog/verify.json', 1, 3), m('README.md', 3, 1)], false, null, 'backlog/verify.json is never low-risk'],
  ['backlog/source.json denied', [m('backlog/source.json', 1, 1)], false, null, 'backlog/source.json is never low-risk'],
  ['backlog/README.md denied', [m('backlog/README.md', 1, 0)], false, null, 'backlog/README.md is never low-risk'],
  ['in-place item edit stays bookkeeping', [m('backlog/bugs/open/x.md', 5, 0), m('README.md', 3, 1)], true, 'docs'],
  ['only item rename to done', [other('R', 'backlog/tasks/done/x.md', { oldPath: 'backlog/tasks/open/x.md', added: 0 })], false, null, 'empty diff'],
  // An archive rename in the two sections execute never works itself is still the store's own move; `test/guards/item-dirs-twin.test.ts` pins the whole list.
  ...['ideas', 'refactors'].map((section) => [
    `${section} item rename to done stays bookkeeping`,
    [other('R', `backlog/${section}/done/x.md`, { oldPath: `backlog/${section}/open/x.md`, added: 0 }), m('README.md', 3, 1)], true, 'docs',
  ]),
  ['out-of-scope item stays bookkeeping', [m('backlog/out-of-scope/x.md', 2, 0), m('README.md', 1, 0)], true, 'docs'],
  ['nested path under a leaf denied', [m('backlog/bugs/open/sub/x.md', 1, 0)], false, null, 'backlog/bugs/open/sub/x.md is never low-risk'],
  // The exemption is for `.md` item files only: a script dropped into an item directory is judged, not ignored as bookkeeping.
  ['non-.md file in an item dir denied', [m('backlog/bugs/open/run.sh', 1, 0), m('README.md', 3, 1)], false, null, 'backlog/bugs/open/run.sh is never low-risk'],
  ['item renamed out of backlog/', [other('R', 'notes/x.md', { oldPath: 'backlog/bugs/open/x.md' })], false, null, 'backlog/bugs/open/x.md renamed'],
  // The mirror: a source file moved INTO an item directory is a source file removed, not bookkeeping.
  ['source renamed into an item dir', [other('R', 'backlog/bugs/open/a.md', { oldPath: 'src/a.ts' }), m('README.md', 3, 1)], false, null, 'src/a.ts renamed'],
  // #911: a file is one of the listed kinds or the change is refused. The first 18 each came out as low risk before that.
  ...[
    'compose.yaml', 'compose.yml', 'docker-compose.yaml', '.npmrc', '.husky/pre-push', 'Makefile', 'Jenkinsfile', '.circleci/config.yml',
    'pnpm-workspace.yaml', '.pnpmfile.cjs', 'Containerfile', 'bun.lockb', 'setup.py', 'scripts/deploy.sh', 'vite.config.ts', 'tsconfig.json',
    'tests/run.sh', 'test/tsconfig.json',
  ].map((p) => [`unlisted ${p}`, [m(p, 1, 0)], false, null, unlisted(p)]),
  ...['src/thing.unknownext', 'src/Makefile', 'NOTES'].map((p) => [`unknown kind ${p}`, [m(p, 1, 0)], false, null, unlisted(p)]),
  ...[
    'packages/x/vite.config.ts', 'packages/x/setup.py', 'packages/x/scripts/build.mjs', '.github-tools/x.ts', 'packages/x/bin/cli.js', 'tools/ci/x.ts',
    'packages/x/.eslintrc.js', 'packages/x/vitest.setup.ts', 'packages/x/conftest.py', 'packages/x/noxfile.py', 'packages/x/gulpfile.mjs',
    'packages/x/Gruntfile.js', 'app/build.gradle.kts', 'packages/x/.storybook/main.ts',
  ].map((p) => [`steers a tool at depth ${p}`, [m(p, 1, 0)], false, null, unlisted(p)]),
  ['a root source file is not listed', [m('index.js', 1, 0)], false, null, unlisted('index.js')],
  ['a refused file beside docs refuses the change', [m('README.md', 3, 1), m('Makefile', 1, 0)], false, null, unlisted('Makefile')],
  ['unlisted beats added and the patch limits', [a('src/a.ts', 90, 0), m('Makefile', 1, 0)], false, null, unlisted('Makefile')],
  ['test/setup.mts is patch', [m('test/setup.mts', 1, 0)], true, 'patch'],
  ['test/setup.mts too big for patch', [m('test/setup.mts', 80, 0)], false, null, '80 lines, patch limit 40'],
  ...['src/a.ts', 'src/a.mts', 'src/app.css', 'sub/AGENTS.md', 'GEMINI.md', 'agents/x.ts'].map((p) => [`still patch ${p}`, [m(p, 1, 0)], true, 'patch']),
  ['agent instructions below scripts/ are not listed', [m('scripts/CLAUDE.md', 1, 0)], false, null, unlisted('scripts/CLAUDE.md')],
  ['test data named like agent instructions is patch', [m('test/fixtures/CLAUDE.md', 80, 0)], false, null, '80 lines, patch limit 40'],
  ['a .snap anywhere below a test dir is tests', [a('test/ui/a.snap', 300, 0)], true, 'tests'],
  ['golden .txt below a test dir is tests', [a('pkg/spec/golden/out.txt', 300, 0)], true, 'tests'],
  ['a test name on an unlisted extension is not listed', [m('src/deploy.test.sh', 1, 0)], false, null, unlisted('src/deploy.test.sh')],
  ['an unlisted extension in a fixture dir is not listed', [m('test/fixtures/run.sh', 1, 0)], false, null, unlisted('test/fixtures/run.sh')],
  ['a runner config in a fixture dir is not listed', [m('test/fixtures/jest.config.json', 1, 0)], false, null, unlisted('test/fixtures/jest.config.json')],
  ['a runner config with a test name is not a test', [m('src/jest.config.test.ts', 1, 0)], false, null, unlisted('src/jest.config.test.ts')],
  ['a fixture dir outside a test dir is not listed', [m('src/fixtures/data.json', 1, 0)], false, null, unlisted('src/fixtures/data.json')],
  // Outside a test dir, test data is tests only with a test name (a jest snapshot beside its suite); without one it answered to patch's limits before #911
  // and still does.
  ['testdata outside a test dir is patch', [m('pkg/testdata/in.json', 40, 0)], true, 'patch'],
  ['testdata outside a test dir too big for patch', [m('pkg/testdata/in.json', 300, 0)], false, null, '300 lines, patch limit 40'],
  ['testdata outside a test dir added', [a('pkg/testdata/in.json', 5, 0)], false, null, 'pkg/testdata/in.json added'],
  ['a snapshot beside its suite is tests', [a('src/__snapshots__/a.test.tsx.snap', 300, 0)], true, 'tests'],
  // Case: extensions and special names read the same in any case — except where reading MORE names as tests would lift the size limits.
  ['src/A.TS is patch', [m('src/A.TS', 1, 0)], true, 'patch'],
  ...['packages/x/Vite.Config.ts', 'packages/x/Scripts/build.mjs', 'packages/x/SETUP.PY'].map((p) => [
    `any case ${p}`, [m(p, 1, 0)], false, null, unlisted(p),
  ]),
  ...['packages/x/Package.JSON', '.GitHub/x.md'].map((p) => [`deny in any case ${p}`, [m(p, 1, 0)], false, null, `${p} is never low-risk`]),
  ['an upper-case test name does not lift the limits', [m('src/a.TEST.ts', 80, 0)], false, null, '80 lines, patch limit 40'],
  ['an upper-case test dir does not lift the limits', [m('Test/testdata/a.json', 80, 0)], false, null, '80 lines, patch limit 40'],
];

for (const [name, entries, lowRisk, category, reason] of CASES) {
  test(`classify: ${name}`, () => {
    const result = classify(entries);
    assert.equal(result.lowRisk, lowRisk);
    assert.equal(result.category, category);
    if (reason !== undefined) assert.equal(result.reason, reason);
  });
}

test('classify: counts exclude ignored backlog/ entries', () => {
  const result = classify([other('R', 'backlog/bugs/done/x.md', { oldPath: 'backlog/bugs/open/x.md', added: 0 }), m('README.md', 3, 1)]);
  assert.equal(result.files, 1);
  assert.equal(result.lines, 4);
});

test('classify: worked patch example counts 3 files, 30 lines', () => {
  const result = classify([m('src/a.ts', 12, 3), m('src/b.ts', 4, 1), m('README.md', 10, 0)]);
  assert.equal(result.files, 3);
  assert.equal(result.lines, 30);
});

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'low-risk-'));
after(() => fs.rmSync(work, { recursive: true, force: true }));

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const run = (cwd, args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(work, 'case-'));
  const origin = path.join(dir, 'origin.git');
  const tree = path.join(dir, 'tree');
  git(dir, 'init', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-b', 'main', tree);
  fs.writeFileSync(path.join(tree, 'README.md'), 'hello\n');
  git(tree, 'add', 'README.md');
  git(tree, 'commit', '-m', 'init');
  git(tree, 'remote', 'add', 'origin', origin);
  git(tree, 'push', 'origin', 'main');
  return tree;
}

test('cli: judges against origin/<base>, not local <base>', () => {
  const tree = makeRepo();
  fs.mkdirSync(path.join(tree, 'src'));
  fs.writeFileSync(path.join(tree, 'src/x.ts'), 'x\n'.repeat(50));
  git(tree, 'add', 'src/x.ts');
  git(tree, 'commit', '-m', 'unpushed base work');
  git(tree, 'switch', '-c', 'feature');
  fs.writeFileSync(path.join(tree, 'README.md'), 'hello\nmore\n');
  git(tree, 'commit', '-am', 'docs');
  const r = run(tree, ['--base', 'main']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.lowRisk, false);
  assert.equal(out.reason, 'src/x.ts added');
  assert.equal(out.files, 2);
});

test('cli: a docs-only branch is low-risk docs', () => {
  const tree = makeRepo();
  git(tree, 'switch', '-c', 'feature');
  fs.writeFileSync(path.join(tree, 'README.md'), 'hello\nmore\n');
  git(tree, 'commit', '-am', 'docs');
  const out = JSON.parse(run(tree, ['--base', 'main']).stdout);
  assert.deepEqual(out, { lowRisk: true, category: 'docs', reason: out.reason, files: 1, lines: 1 });
});

test('classify: a missing line count is unknown, never zero', () => {
  const result = classify([{ status: 'M', path: 'src/a.ts', oldMode: '100644', newMode: '100644' }]);
  assert.equal(result.lowRisk, false);
  assert.equal(result.reason, 'src/a.ts is binary');
});

test('cli: a rename with an edit and spaced paths is refused with the old path verbatim', () => {
  const tree = makeRepo();
  fs.mkdirSync(path.join(tree, 'old dir'));
  fs.writeFileSync(path.join(tree, 'old dir/my file.ts'), Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join(''));
  git(tree, 'add', 'old dir/my file.ts');
  git(tree, 'commit', '-m', 'add');
  git(tree, 'push', 'origin', 'main');
  git(tree, 'switch', '-c', 'feature');
  fs.mkdirSync(path.join(tree, 'new dir'));
  git(tree, 'mv', 'old dir/my file.ts', 'new dir/your file.ts');
  fs.appendFileSync(path.join(tree, 'new dir/your file.ts'), 'extra\n');
  git(tree, 'add', '-A');
  git(tree, 'commit', '-m', 'rename');
  const out = JSON.parse(run(tree, ['--base', 'main']).stdout);
  assert.equal(out.lowRisk, false);
  assert.equal(out.reason, 'old dir/my file.ts renamed');
});

test('cli: a binary file is refused as binary', () => {
  const tree = makeRepo();
  git(tree, 'switch', '-c', 'feature');
  fs.writeFileSync(path.join(tree, 'logo.png'), Buffer.from([0, 1, 2, 0, 255, 0]));
  git(tree, 'add', 'logo.png');
  git(tree, 'commit', '-m', 'bin');
  const out = JSON.parse(run(tree, ['--base', 'main']).stdout);
  assert.equal(out.lowRisk, false);
  assert.equal(out.reason, 'logo.png is binary');
});

test('cli: a --base starting with a dash is a usage error', () => {
  const r = run(makeRepo(), ['--base', '--upload-pack=x']);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('usage: low-risk.mjs --base <base>'), r.stderr);
});

test('cli: an unknown base is a lowRisk:false verdict, exit 0', () => {
  const tree = makeRepo();
  const r = run(tree, ['--base', 'nope']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.lowRisk, false);
  assert.equal(out.category, null);
  assert.ok(out.reason.startsWith('git: '), out.reason);
});

test('cli: missing --base is a usage error', () => {
  const r = run(makeRepo(), []);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('usage: low-risk.mjs --base <base>'), r.stderr);
});

// --- #913: every program this tool starts has a time limit -----------------------------------------------------------------------------------------------

test('the runner refuses a call without a limit, kills a late child by name, and hands back a failure that came in time', () => {
  assert.throws(() => runBounded('git', ['--version'], { encoding: 'utf8' }), /git was started without a time limit/);
  assert.throws(() => runBounded('sleep', ['30'], { timeout: 300 }), (e) => e instanceof SpawnTimeoutError && e.message === 'sleep 30 did not finish within 300 ms');
  const failed = runBounded('sh', ['-c', 'echo said >&2; exit 3'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(failed.status, 3);
  assert.equal(failed.stderr, 'said\n');
});

/** The environment of a run whose `git` hangs on any call containing `pattern` and hands the rest to the real one, under a 2 s limit. `exec`, so the limit
 *  kills the sleep itself and no orphan outlives the case. */
function hangingGit(dir, pattern) {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = fs.mkdtempSync(path.join(dir, 'hanging-git-'));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${pattern}"*) exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, BM_SPAWN_TIMEOUT_MS: '2000', BM_WORKTREE_TIMEOUT_MS: '2000' };
}

test('cli: a git that hangs is a lowRisk:false verdict naming the command and the limit', () => {
  const tree = makeRepo();
  for (const [pattern, said] of [['fetch origin', 'git: git fetch origin main did not finish within 2 s'], ['merge-base', 'git: git merge-base HEAD origin/main did not finish within 2 s']]) {
    const r = spawnSync(process.execPath, [SCRIPT, '--base', 'main'], { cwd: tree, encoding: 'utf8', env: hangingGit(work, pattern) });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual([out.lowRisk, out.reason], [false, said]);
  }
});
