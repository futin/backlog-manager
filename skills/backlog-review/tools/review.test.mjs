// Cases for `review.mjs config` and `review.mjs scope`, each run as the real CLI in a child process. Every case points BM_REVIEW_HOME and BM_REVIEW_FILE
// into a temp dir, so none reads or writes a real `~/.backlog-manager`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpawnTimeoutError, runBounded } from './review.mjs';

const SCRIPT = fileURLToPath(new URL('./review.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const DEFAULTS = {
  mode: 'split',
  same: { model: null, effort: null },
  big: { model: null, effort: null },
  small: { model: 'sonnet', effort: null },
  smallMaxLines: 300,
};

let counter = 0;
function run(args, fileContent) {
  const dir = fs.mkdtempSync(path.join(root, `c${counter++}-`));
  const file = path.join(dir, 'review.json');
  if (fileContent !== undefined) fs.writeFileSync(file, typeof fileContent === 'string' ? fileContent : JSON.stringify(fileContent));
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, BM_REVIEW_HOME: dir, BM_REVIEW_FILE: file },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('config with no flags and no file prints the default config', () => {
  const r = run(['config']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${JSON.stringify(DEFAULTS)}\n`);
  assert.equal(r.stderr, '');
});

test('config reads review.json', () => {
  const written = {
    mode: 'same',
    same: { model: 'fable', effort: 'high' },
    big: { model: 'opus', effort: 'max' },
    small: { model: 'haiku', effort: 'low' },
    smallMaxLines: 50,
  };
  const r = run(['config'], written);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), written);
});

// `maxGroups` is optional: a review.json written before it existed must keep every value it holds, and nothing prints the key for a config without a cap — an
// older installed review.mjs refuses a key it does not know.
test('config reads a file without maxGroups as no cap, prints the key only when set, and takes null as unset', () => {
  const old = { ...DEFAULTS, mode: 'same', same: { model: 'opus', effort: 'high' } };
  for (const [file, expected] of [
    [old, old],
    [{ ...old, maxGroups: null }, old],
    [{ ...old, maxGroups: 4 }, { ...old, maxGroups: 4 }],
    [{ ...old, maxGroups: 1 }, { ...old, maxGroups: 1 }],
    [{ ...old, maxGroups: 50 }, { ...old, maxGroups: 50 }],
  ]) {
    const r = run(['config'], file);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.equal(r.stdout, `${JSON.stringify(expected)}\n`);
  }
});

test('--review-max-groups is taken in both modes', () => {
  const same = run(['config', '--review-mode', 'same', '--review-max-groups', '4']);
  assert.equal(same.status, 0, same.stderr);
  assert.deepEqual(JSON.parse(same.stdout), { ...DEFAULTS, mode: 'same', maxGroups: 4 });
  const split = run(['config', '--review-mode', 'split', '--review-max-groups=50'], { ...DEFAULTS, maxGroups: 2 });
  assert.equal(split.status, 0, split.stderr);
  assert.deepEqual(JSON.parse(split.stdout), { ...DEFAULTS, maxGroups: 50 });
  // Flags replace the file, its cap included.
  const none = run(['config', '--review-mode', 'split'], { ...DEFAULTS, maxGroups: 2 });
  assert.deepEqual(JSON.parse(none.stdout), DEFAULTS);
});

test('a bad maxGroups is one warning and the defaults from a file, and exit 1 from --review-config', () => {
  for (const maxGroups of [0, 51, 2.5, '4', true]) {
    const bad = { ...DEFAULTS, mode: 'same', maxGroups };
    const file = run(['config'], bad);
    assert.equal(file.status, 0);
    assert.equal(file.stderr.trim().split('\n').length, 1, file.stderr);
    assert.ok(file.stderr.includes('maxGroups must be an integer 1-50'), file.stderr);
    assert.deepEqual(JSON.parse(file.stdout), DEFAULTS);
    const arg = run(['config', '--review-config', JSON.stringify(bad)]);
    assert.equal(arg.status, 1);
    assert.ok(arg.stderr.includes('--review-config is invalid: maxGroups must be an integer 1-50'), arg.stderr);
    assert.equal(arg.stdout, '');
  }
});

test('config flags override the file', () => {
  const file = { ...DEFAULTS, mode: 'same', same: { model: 'opus', effort: null } };
  const r = run(['config', '--review-mode', 'split', '--review-big-model', 'fable', '--review-small-max-lines', '120'], file);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ...DEFAULTS, big: { model: 'fable', effort: null }, smallMaxLines: 120 });
});

test('config accepts the default keyword and --flag=value', () => {
  const r = run(['config', '--review-mode=split', '--review-small-model=default', '--review-big-effort', 'xhigh']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ...DEFAULTS, small: { model: null, effort: null }, big: { model: null, effort: 'xhigh' } });
});

test('config with an unparseable file warns once and prints defaults', () => {
  const r = run(['config'], '{not json');
  assert.equal(r.status, 0);
  const lines = r.stderr.trim().split('\n');
  assert.equal(lines.length, 1, r.stderr);
  assert.ok(lines[0].includes('review.json'), lines[0]);
  assert.deepEqual(JSON.parse(r.stdout), DEFAULTS);
});

test('config with an invalid file value warns once and prints defaults', () => {
  for (const bad of [
    { ...DEFAULTS, smallMaxLines: '300' },
    { ...DEFAULTS, smallMaxLines: 300.5 },
    { ...DEFAULTS, same: { model: 'gpt', effort: null } },
  ]) {
    const r = run(['config'], bad);
    assert.equal(r.status, 0);
    const lines = r.stderr.trim().split('\n');
    assert.equal(lines.length, 1, r.stderr);
    assert.ok(lines[0].includes('review.json'), lines[0]);
    assert.deepEqual(JSON.parse(r.stdout), DEFAULTS);
  }
});

// The limits themselves, each way a value comes in: the flag has a comparison of its own, the file and --review-config share `validateConfig`'s (#1064).
test('smallMaxLines takes 1 and 10000 from the flag, the file and --review-config', () => {
  for (const n of [1, 10000]) {
    const given = { ...DEFAULTS, smallMaxLines: n };
    for (const [way, r] of [
      ['flag', run(['config', '--review-mode', 'split', '--review-small-max-lines', String(n)])],
      ['file', run(['config'], given)],
      ['--review-config', run(['config', '--review-config', JSON.stringify(given)])],
    ]) {
      assert.equal(r.status, 0, `${way} ${n}: ${r.stderr}`);
      assert.equal(r.stderr, '', `${way} ${n}`);
      assert.deepEqual(JSON.parse(r.stdout), given, `${way} ${n}`);
    }
  }
});

test('smallMaxLines 0 and 10001 are one warning and the defaults from a file, and exit 1 from --review-config', () => {
  for (const smallMaxLines of [0, 10001]) {
    // `mode` differs from the default, so printing them proves the whole file was dropped.
    const bad = { ...DEFAULTS, mode: 'same', smallMaxLines };
    const file = run(['config'], bad);
    assert.equal(file.status, 0);
    assert.equal(file.stderr.trim().split('\n').length, 1, file.stderr);
    assert.ok(file.stderr.includes('smallMaxLines must be an integer 1-10000'), file.stderr);
    assert.deepEqual(JSON.parse(file.stdout), DEFAULTS);
    const arg = run(['config', '--review-config', JSON.stringify(bad)]);
    assert.equal(arg.status, 1);
    assert.ok(arg.stderr.includes('--review-config is invalid: smallMaxLines must be an integer 1-10000'), arg.stderr);
    assert.equal(arg.stdout, '');
  }
});

test('an invalid flag exits 1 naming it', () => {
  const cases = [
    [['--review-model', 'gpt'], '--review-model'],
    [['--review-mode', 'same', '--review-model', 'gpt'], '--review-model'],
    [['--review-mode', 'split', '--review-small-max-lines', '0'], '--review-small-max-lines'],
    [['--review-mode', 'split', '--review-small-max-lines', '10001'], '--review-small-max-lines'],
    [['--review-mode', 'split', '--review-small-max-lines', '3.5'], '--review-small-max-lines'],
    [['--review-mode', 'same', '--review-max-groups', '0'], '--review-max-groups must be an integer 1-50, got "0"'],
    [['--review-mode', 'split', '--review-max-groups', '51'], '--review-max-groups must be an integer 1-50, got "51"'],
    [['--review-mode', 'split', '--review-max-groups', '2.5'], '--review-max-groups'],
    [['--review-mode', 'split', '--review-max-groups', 'default'], '--review-max-groups'],
    [['--review-mode', 'split', '--review-max-groups='], '--review-max-groups'],
    [['--review-mode', 'split', '--review-max-groups'], '--review-max-groups needs a value'],
    [['--review-max-groups', '4'], '--review-max-groups requires --review-mode'],
    [['--review-model', 'opus'], '--review-mode'],
    [['--review-mode', 'same', '--review-big-model', 'opus'], '--review-big-model'],
    [['--review-mode', 'split', '--review-model', 'opus'], '--review-model'],
    [['--review-mode', 'bogus'], '--review-mode'],
    [['--review-nope', 'x'], '--review-nope'],
  ];
  for (const [flags, name] of cases) {
    const r = run(['config', ...flags]);
    assert.equal(r.status, 1, flags.join(' '));
    assert.ok(r.stderr.includes(name), `${flags.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '');
  }
});

test('--review-config and flags together are an error', () => {
  const r = run(['config', '--review-config', JSON.stringify(DEFAULTS), '--review-mode', 'same']);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('--review-config') && r.stderr.includes('--review-mode'), r.stderr);
  assert.equal(r.stdout, '');
});

test('a valid --review-config is used as given and beats the file', () => {
  const given = { ...DEFAULTS, mode: 'same', same: { model: 'haiku', effort: 'low' } };
  const r = run(['config', '--review-config', JSON.stringify(given)], { ...DEFAULTS, smallMaxLines: 9 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), given);
});

test('an invalid --review-config exits 1 naming it', () => {
  for (const bad of ['{bad', '[]', '{"mode":"split"}']) {
    const r = run(['config', '--review-config', bad]);
    assert.equal(r.status, 1, bad);
    assert.ok(r.stderr.includes('--review-config'), r.stderr);
    assert.equal(r.stdout, '');
  }
});

// `--defaults` is what a resumed orchestrate run whose run file predates the reviewer config passes on: the config the run would have had then, never a
// review.json someone has edited since the run began — so it must not read the file even when the file is valid and different.
test('config --defaults ignores review.json', () => {
  for (const file of [{ ...DEFAULTS, mode: 'same', same: { model: 'haiku', effort: 'low' } }, '{not json']) {
    const r = run(['config', '--defaults'], file);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${JSON.stringify(DEFAULTS)}\n`);
    assert.equal(r.stderr, '', 'an unreadable review.json was read — --defaults must not open it');
  }
});

// Ruling R2: `--defaults` says "no config but the defaults", so any other source of a config beside it is a contradiction, refused like flags beside
// `--review-config` are.
test('config --defaults with a review flag or --review-config exits 1 naming both', () => {
  for (const [extra, name] of [
    [['--review-mode', 'same'], '--review-mode'],
    [['--review-config', JSON.stringify(DEFAULTS)], '--review-config'],
  ]) {
    const r = run(['config', '--defaults', ...extra]);
    assert.equal(r.status, 1, extra.join(' '));
    assert.ok(r.stderr.includes('--defaults') && r.stderr.includes(name), r.stderr);
    assert.equal(r.stdout, '');
  }
});

test('an unknown subcommand exits 1', () => {
  const r = run(['zzz-nope']);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('unknown command: zzz-nope'), r.stderr);
});

// The TS twin rejects extra keys and a pair without both members, so the CLI must too — in the file (warn + defaults) and in --review-config (exit 1).
const SHAPE_BAD = {
  'an extra top-level key': { ...DEFAULTS, extra: 1 },
  'an extra pair key': { ...DEFAULTS, big: { model: null, effort: null, extra: 1 } },
  'a pair missing effort': { ...DEFAULTS, big: { model: null } },
};

test('review.json with extra or missing keys warns once and prints defaults', () => {
  for (const [name, bad] of Object.entries(SHAPE_BAD)) {
    const r = run(['config'], bad);
    assert.equal(r.status, 0, name);
    assert.equal(r.stderr.trim().split('\n').length, 1, `${name}: ${r.stderr}`);
    assert.ok(r.stderr.includes('review.json'), name);
    assert.deepEqual(JSON.parse(r.stdout), DEFAULTS, name);
  }
});

test('--review-config with extra or missing keys exits 1 naming it', () => {
  for (const [name, bad] of Object.entries(SHAPE_BAD)) {
    const r = run(['config', '--review-config', JSON.stringify(bad)]);
    assert.equal(r.status, 1, name);
    assert.ok(r.stderr.includes('--review-config'), `${name}: ${r.stderr}`);
    assert.equal(r.stdout, '', name);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// `review.mjs scope`. Each case builds a throwaway repo under the temp root with a `main` and a feature branch, then runs the real CLI against it.

// Every git call the fixtures make: argv, no shell, an identity on the command line (CI has none globally), and GIT_OPTIONAL_LOCKS=0 so a fixture's own
// `git status` cannot refresh the index the dirty-tree case compares byte for byte.
function g(repo, ...args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

function write(repo, rel, content) {
  const file = path.join(repo, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const lines = (n, tag = 'l') => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('');

function commitAll(repo, message) {
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '--allow-empty', '-m', message);
}

// A repo whose `main` holds `base` (path → content), checked out on `feat` with `feat` (path → content, null deletes) committed on top.
function repoWith(base = {}, feat = {}) {
  const repo = fs.mkdtempSync(path.join(root, `repo${counter++}-`));
  g(repo, 'init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries({ 'README.md': 'readme\n', ...base })) write(repo, rel, content);
  commitAll(repo, 'base');
  g(repo, 'checkout', '-q', '-b', 'feat');
  for (const [rel, content] of Object.entries(feat)) {
    if (content === null) fs.rmSync(path.join(repo, rel));
    else write(repo, rel, content);
  }
  commitAll(repo, 'feat');
  return repo;
}

// Runs `scope` on `repo` against `main` (unless args name a --base); returns the exit, the output and the parsed manifest (null when none was written).
// `home` is BM_REVIEW_HOME, a fresh dir per call unless a case needs the default state path to persist between calls.
function scope(repo, args = [], fileContent, home) {
  const dir = fs.mkdtempSync(path.join(root, `s${counter++}-`));
  const out = path.join(dir, 'manifest.json');
  const file = path.join(dir, 'review.json');
  if (fileContent !== undefined) fs.writeFileSync(file, typeof fileContent === 'string' ? fileContent : JSON.stringify(fileContent));
  const base = args.includes('--base') ? [] : ['--base', 'main'];
  const r = spawnSync(process.execPath, [SCRIPT, 'scope', '--tree', repo, ...base, '--out', out, ...args], {
    encoding: 'utf8',
    env: { ...process.env, BM_REVIEW_HOME: home ?? dir, BM_REVIEW_FILE: file },
  });
  const manifest = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, manifest, out };
}

const fileOf = (manifest, p) => manifest.files.find((f) => f.path === p);
const groupOf = (manifest, p) => manifest.groups.find((grp) => grp.files.includes(p));

test('scope gives each skip reason, and reviews a plain file', () => {
  const repo = repoWith(
    { 'old.mjs': 'old\n', 'keep.mjs': 'keep\n' },
    {
      'pnpm-lock.yaml': 'lock\n',
      'dist/a.js': 'built\n',
      'img.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
      'old.mjs': null,
      'backlog/open/task-1.md': '# item\n',
      'keep.mjs': 'keep\nmore\n',
    },
  );
  const r = scope(repo, ['--item', 'backlog/open/task-1.md']);
  assert.equal(r.status, 0, r.stderr);
  const expected = {
    'pnpm-lock.yaml': 'lockfile',
    'dist/a.js': 'generated',
    'img.png': 'binary',
    'old.mjs': 'deleted',
    'backlog/open/task-1.md': 'item',
  };
  for (const [p, reason] of Object.entries(expected)) {
    assert.deepEqual([fileOf(r.manifest, p)?.decision, fileOf(r.manifest, p)?.reason], ['skip', reason], p);
  }
  assert.deepEqual(fileOf(r.manifest, 'keep.mjs'), {
    path: 'keep.mjs',
    oldPath: null,
    status: 'M',
    added: 1,
    deleted: 0,
    decision: 'review',
    reason: null,
  });
  assert.equal(r.manifest.item, 'backlog/open/task-1.md');
  assert.equal(r.stdout, `${JSON.stringify({ mode: 'full', files: 6, review: 1, skip: 5, groups: 1 })}\n`);
  assert.deepEqual(r.manifest.groups.map((grp) => grp.files), [['keep.mjs']]);
});

// The name rules behind `lockfile` and `generated`. The reviewed ones only look alike: a rule loosened to a substring would skip real source, and a
// generated directory's name counts only for a directory, never for a file called that. `web/` is a package, which is what makes `web/coverage/` output.
test('scope skips every lockfile name, minified scripts and source maps, and not files named like them', () => {
  const lockfiles = ['package-lock.json', 'web/yarn.lock', 'Cargo.lock', 'poetry.lock', 'go.sum', 'Gemfile.lock', 'composer.lock'];
  const generated = ['public/app.min.js', 'public/app.css.map', 'dist/a.js', 'build/out.js', 'web/coverage/report.js', 'web/node_modules/dep/index.js'];
  const reviewedFiles = ['src/lock.mjs', 'src/map.mjs', 'src/min.js', 'scripts/build.mjs', 'src/coverage.mjs', 'scripts/dist', 'my-node_modules/a.mjs'];
  const repo = repoWith({ 'web/package.json': '{}\n' }, Object.fromEntries([...lockfiles, ...generated, ...reviewedFiles].map((p) => [p, 'x\n'])));
  const r = scope(repo);
  assert.equal(r.status, 0, r.stderr);
  for (const p of lockfiles) assert.deepEqual([fileOf(r.manifest, p)?.decision, fileOf(r.manifest, p)?.reason], ['skip', 'lockfile'], p);
  for (const p of generated) assert.deepEqual([fileOf(r.manifest, p)?.decision, fileOf(r.manifest, p)?.reason], ['skip', 'generated'], p);
  for (const p of reviewedFiles) assert.equal(fileOf(r.manifest, p)?.decision, 'review', p);
});

// Asserts each path's decision, reason and `generatedBy` at once; `undefined` for a file nobody took for generated, which must not carry the key at all.
function assertGenerated(manifest, expected) {
  for (const [p, by] of Object.entries(expected)) {
    const file = fileOf(manifest, p);
    assert.deepEqual([file?.decision, file?.reason, file?.generatedBy], by === undefined ? ['review', null, undefined] : ['skip', 'generated', by], p);
    assert.equal(Object.hasOwn(file, 'generatedBy'), by !== undefined, p);
  }
}

// #1106: a source module may be called `coverage`, `build` or `dist`. Taken for generated, it goes unread and the review still approves.
test('scope reviews a source folder named like build output', () => {
  const sources = ['server/src/coverage/a.ts', 'server/src/build/b.ts', 'src/dist/c.ts'];
  const repo = repoWith({ 'package.json': '{}\n' }, Object.fromEntries(sources.map((p) => [p, 'x\n'])));
  const r = scope(repo);
  assert.equal(r.status, 0, r.stderr);
  assertGenerated(r.manifest, Object.fromEntries(sources.map((p) => [p, undefined])));
  for (const p of sources) assert.ok(groupOf(r.manifest, p), `${p} is in no group`);
});

test('scope skips build output under the repo root and under a package root', () => {
  const bare = scope(repoWith({}, { 'dist/a.js': 'x\n', 'build/out.js': 'x\n', 'coverage/lcov.info': 'x\n', 'dist/app.min.js': 'x\n', 'public/app.min.js': 'x\n' }));
  assert.equal(bare.status, 0, bare.stderr);
  assertGenerated(bare.manifest, {
    'dist/a.js': 'dist/',
    'build/out.js': 'build/',
    'coverage/lcov.info': 'coverage/',
    'dist/app.min.js': 'dist/',
    'public/app.min.js': 'public/app.min.js',
  });
  // Every manifest name makes a package root, not `package.json` alone.
  const manifests = ['package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod', 'Gemfile', 'composer.json'];
  const repo = repoWith(
    { 'packages/a/package.json': '{}\n', ...Object.fromEntries(manifests.map((name, i) => [`apps/p${i}/${name}`, 'x\n'])) },
    {
      'packages/a/dist/deep/x.js': 'x\n',
      'packages/a/dist/deep/build/z.js': 'x\n',
      'packages/a/coverage/lcov-report/y.html': 'x\n',
      'packages/b/dist/x.js': 'x\n',
      ...Object.fromEntries(manifests.map((_, i) => [`apps/p${i}/build/x.js`, 'x\n'])),
    },
  );
  const r = scope(repo);
  assert.equal(r.status, 0, r.stderr);
  assertGenerated(r.manifest, {
    'packages/a/dist/deep/x.js': 'packages/a/dist/',
    'packages/a/dist/deep/build/z.js': 'packages/a/dist/',
    'packages/a/coverage/lcov-report/y.html': 'packages/a/coverage/',
    'packages/b/dist/x.js': undefined,
    ...Object.fromEntries(manifests.map((_, i) => [`apps/p${i}/build/x.js`, `apps/p${i}/build/`])),
  });
});

test('scope reads package roots from the snapshot: a new manifest counts, a deleted one does not', () => {
  const repo = repoWith({ 'packages/gone/package.json': '{}\n' }, { 'packages/gone/package.json': null, 'packages/gone/dist/x.js': 'x\n', 'packages/new/dist/x.js': 'x\n' });
  const before = scope(repo, ['--mode', 'full']);
  assert.equal(before.status, 0, before.stderr);
  assertGenerated(before.manifest, { 'packages/gone/dist/x.js': undefined, 'packages/new/dist/x.js': undefined });
  // Untracked and uncommitted, as a package somebody is just adding is.
  write(repo, 'packages/new/package.json', '{}\n');
  const after = scope(repo, ['--mode', 'full']);
  assert.equal(after.status, 0, after.stderr);
  assertGenerated(after.manifest, { 'packages/gone/dist/x.js': undefined, 'packages/new/dist/x.js': 'packages/new/dist/' });
});

test('scope skips node_modules at any depth with no package root near it', () => {
  const r = scope(repoWith({}, { 'a/b/node_modules/dep/index.js': 'x\n', 'a/b/node_modules/dep/dist/index.js': 'x\n' }));
  assert.equal(r.status, 0, r.stderr);
  assertGenerated(r.manifest, { 'a/b/node_modules/dep/index.js': 'a/b/node_modules/', 'a/b/node_modules/dep/dist/index.js': 'a/b/node_modules/' });
});

// The listing covers the whole repo, so it is read only when a folder's name leaves the question open, and once however many files ask it. An unreadable one
// fails the scope: read as "no package roots" it would hand reviewers a build, and nobody would learn why.
test('scope lists the snapshot at most once, only when it has to, and fails when git cannot', () => {
  const runWith = (repo, action) => {
    const dir = fs.mkdtempSync(path.join(root, `ls${counter++}-`));
    const log = path.join(dir, 'calls');
    fs.writeFileSync(log, '');
    const env = { ...hangingGit(root, ' ls-tree ', `echo call >> "${log}"${action}`), BM_REVIEW_HOME: dir, BM_REVIEW_FILE: path.join(dir, 'none.json') };
    const out = path.join(dir, 'manifest.json');
    const r = spawnSync(process.execPath, [SCRIPT, 'scope', '--tree', repo, '--base', 'main', '--mode', 'full', '--out', out], { encoding: 'utf8', env });
    return { ...r, calls: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length, wrote: fs.existsSync(out) };
  };
  const open = repoWith({}, { 'src/dist/a.js': 'x\n', 'src/dist/b.js': 'x\n', 'lib/build/c.js': 'x\n' });
  const once = runWith(open, '');
  assert.deepEqual([once.status, once.calls], [0, 1], once.stderr);
  const plain = runWith(repoWith({}, { 'src/a.js': 'x\n', 'dist/a.js': 'x\n' }), '');
  assert.deepEqual([plain.status, plain.calls], [0, 0], plain.stderr);
  const failed = runWith(open, '; echo boom >&2; exit 128');
  assert.deepEqual([failed.status, failed.stdout, failed.stderr, failed.wrote], [1, '', 'git ls-tree failed: boom\n', false]);
});

// Every work-tree file (outside .git) with its bytes, for a before/after comparison.
function treeBytes(repo) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(repo, full)] = fs.readFileSync(full).toString('base64');
    }
  };
  walk(repo);
  return out;
}

test('scope snapshots a dirty tree without touching the index or the work tree', () => {
  const repo = repoWith({ '.gitignore': '*.log\n', 'a.mjs': 'a\n' }, { 'a.mjs': 'a\nfeat\n' });
  write(repo, 'a.mjs', 'a\nfeat\ndirty\n');
  write(repo, 'new.mjs', 'untracked\n');
  write(repo, 'debug.log', 'ignored\n');
  // The index bytes first, before the fixture's own status call could touch anything.
  const indexBefore = fs.readFileSync(path.join(repo, '.git', 'index'));
  const statusBefore = g(repo, 'status', '--porcelain');
  const filesBefore = treeBytes(repo);
  const r = scope(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.manifest.files.map((f) => f.path).sort(), ['a.mjs', 'new.mjs']);
  assert.equal(fileOf(r.manifest, 'a.mjs').added, 2);
  assert.equal(fileOf(r.manifest, 'new.mjs').status, 'A');
  assert.ok(fs.readFileSync(path.join(repo, '.git', 'index')).equals(indexBefore), 'the real index is byte-identical');
  assert.equal(g(repo, 'status', '--porcelain'), statusBefore);
  assert.deepEqual(treeBytes(repo), filesBefore);
});

test('scope snapshots the work tree, and the real index keeps its staged content', () => {
  const repo = repoWith({ 's.mjs': 'base\n' }, {});
  write(repo, 's.mjs', 'staged A\n');
  g(repo, 'add', 's.mjs');
  write(repo, 's.mjs', 'work tree B\n');
  const r = scope(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(g(repo, 'cat-file', '-p', `${r.manifest.to}:s.mjs`), 'work tree B\n');
  assert.match(g(repo, 'diff', r.manifest.from, r.manifest.to, '--', 's.mjs'), /^\+work tree B$/m);
  assert.match(g(repo, 'diff', '--cached'), /^\+staged A$/m);
});

test('scope lists a rename into a path with a space, and a work-tree deletion as deleted', () => {
  const repo = repoWith({ 'a.mjs': lines(20), 'gone.mjs': 'gone\n' }, {});
  g(repo, 'mv', 'a.mjs', 'b c.mjs');
  fs.rmSync(path.join(repo, 'gone.mjs'));
  const r = scope(repo);
  assert.equal(r.status, 0, r.stderr);
  const renamed = fileOf(r.manifest, 'b c.mjs');
  assert.deepEqual([renamed.oldPath, renamed.status, renamed.decision], ['a.mjs', 'R', 'review']);
  assert.equal(fileOf(r.manifest, 'a.mjs'), undefined);
  assert.deepEqual([fileOf(r.manifest, 'gone.mjs').decision, fileOf(r.manifest, 'gone.mjs').reason], ['skip', 'deleted']);
});

test("scope on a clean tree takes HEAD's tree as to", () => {
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  const r = scope(repo, ['--mode', 'full']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.manifest.to, g(repo, 'rev-parse', 'HEAD^{tree}').trim());
  assert.equal(r.manifest.head, g(repo, 'rev-parse', 'HEAD').trim());
  assert.equal(r.manifest.tree, g(repo, 'rev-parse', '--show-toplevel').trim());
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason, r.manifest.base], ['full', null, 'main']);
});

test('scope does not list a nested checkout, with or without a commit', () => {
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  write(repo, 'nested/inner.txt', 'inner\n');
  g(path.join(repo, 'nested'), 'init', '-q');
  commitAll(path.join(repo, 'nested'), 'inner');
  write(repo, 'empty/inner.txt', 'inner\n');
  g(path.join(repo, 'empty'), 'init', '-q');
  write(repo, 'beside.mjs', 'beside\n');
  const r = scope(repo);
  assert.equal(r.status, 0, r.stderr);
  const listed = r.manifest.files.map((f) => f.path);
  assert.ok(!listed.some((p) => p.startsWith('nested') || p.startsWith('empty')), listed.join(', '));
  assert.ok(listed.includes('beside.mjs') && listed.includes('x.mjs'), listed.join(', '));
});

test('scope in full mode diffs from the merge base with the given base', () => {
  const repo = repoWith({}, {});
  g(repo, 'checkout', '-q', 'main');
  g(repo, 'checkout', '-q', '-b', 'develop');
  write(repo, 'dev.mjs', 'dev\n');
  commitAll(repo, 'develop');
  g(repo, 'checkout', '-q', '-b', 'feat2');
  write(repo, 'feat.mjs', 'feat\n');
  commitAll(repo, 'feat2');
  const r = scope(repo, ['--base', 'develop']);
  assert.equal(r.status, 0, r.stderr);
  const developBase = g(repo, 'merge-base', 'develop', 'HEAD').trim();
  assert.notEqual(developBase, g(repo, 'merge-base', 'main', 'HEAD').trim());
  assert.deepEqual([r.manifest.from, r.manifest.mergeBase], [developBase, developBase]);
  assert.deepEqual(r.manifest.files.map((f) => f.path), ['feat.mjs']);
});

// git reads `refs/tags/` before `refs/heads/`, so a short base name beside an older tag of that name measured the review from the tag (#1027).
test('scope measures from the base branch, not from an older tag of the same name', () => {
  const repo = repoWith({}, {});
  g(repo, 'checkout', '-q', 'main');
  g(repo, 'tag', 'v1.2');
  g(repo, 'checkout', '-q', '-b', 'v1.2');
  write(repo, 'earlier.mjs', 'earlier\n');
  commitAll(repo, 'landed on the branch since the tag');
  const branchTip = g(repo, 'rev-parse', 'refs/heads/v1.2').trim();
  g(repo, 'checkout', '-q', '-b', 'item');
  write(repo, 'item.mjs', 'item\n');
  commitAll(repo, 'item');
  const r = scope(repo, ['--base', 'v1.2']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.from, r.manifest.mergeBase], [branchTip, branchTip]);
  assert.deepEqual(r.manifest.files.map((f) => f.path), ['item.mjs']);
  // The manifest and the state keep the name as given: the mode check compares it with the last review's.
  assert.equal(r.manifest.base, 'v1.2');
});

test('scope still takes a base that is no branch: a tag, a commit, a full ref', () => {
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  const tip = g(repo, 'rev-parse', 'main').trim();
  g(repo, 'tag', 'only-a-tag', 'main');
  for (const base of ['only-a-tag', tip, 'refs/heads/main']) {
    const r = scope(repo, ['--base', base]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.manifest.base, r.manifest.from], [base, tip]);
  }
});

// c/'s lines in the fixtures nothing folds: 60 over 8 files, so b/ (3 files, 30 lines) cannot join it, while 50 stays between the two groups' sizes.
const C_LINES = [8, 8, 8, 8, 7, 7, 7, 7];

// `count` files under `dir`, each `each` lines long (a single number, or one per file).
function many(dir, count, each, prefix = 'f') {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`${dir}/${prefix}${String(i + 1).padStart(2, '0')}.mjs`, lines(Array.isArray(each) ? each[i] : each)]),
  );
}

test('scope does not group at both thresholds', () => {
  const r = scope(repoWith({}, many('src', 12, 100)));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.manifest.groups.length, 1);
  assert.deepEqual([r.manifest.groups[0].label, r.manifest.groups[0].files.length, r.manifest.groups[0].lines], ['all files', 12, 1200]);
});

test('scope groups above either threshold', () => {
  const byCount = scope(repoWith({}, many('src', 13, 1)));
  assert.equal(byCount.status, 0, byCount.stderr);
  assert.ok(byCount.manifest.groups.length > 1, JSON.stringify(byCount.manifest.groups));
  const byLines = scope(repoWith({}, { 'a/x.mjs': lines(700), 'b/y.mjs': lines(501) }));
  assert.equal(byLines.status, 0, byLines.stderr);
  assert.deepEqual(byLines.manifest.groups.map((grp) => grp.files), [['a/x.mjs'], ['b/y.mjs']]);
});

test('scope never splits a test/source pair', () => {
  const feat = { ...many('lib', 9, 1, 'a'), 'lib/x.mjs': 'x\n', 'lib/x.test.mjs': 'test\n', ...many('lib', 3, 1, 'z') };
  const r = scope(repoWith({}, feat));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.manifest.files.length, 14);
  assert.ok(r.manifest.groups.length > 1);
  assert.equal(groupOf(r.manifest, 'lib/x.mjs'), groupOf(r.manifest, 'lib/x.test.mjs'));
});

test('scope pairs a flat test/ suite with its one source anywhere in scope', () => {
  // Nine other files in the module, so without the pairing `test/` would be a one-file bucket that cannot fold into the full module group.
  const feat = { ...many('server/src/items', 9, 1), 'server/src/items/thing.service.ts': 'x\n', 'test/thing.service.test.ts': 't\n', ...many('docs', 4, 1) };
  const r = scope(repoWith({}, feat));
  assert.equal(r.status, 0, r.stderr);
  const grp = groupOf(r.manifest, 'test/thing.service.test.ts');
  assert.ok(grp.files.includes('server/src/items/thing.service.ts'), JSON.stringify(r.manifest.groups));
  assert.equal(grp.label, 'server/src/items/');
});

test('scope leaves a flat test/ suite unpaired when several sources share its name', () => {
  // Both modules are full at 10 files, so an unpaired suite keeps a group of its own and a pairing with either source would move it and split that module.
  const a = { 'a/index.ts': 'x\n', ...many('a', 9, 1) };
  const b = { 'b/index.tsx': 'x\n', ...many('b', 9, 1) };
  const r = scope(repoWith({}, { ...a, ...b, 'test/index.test.ts': 't\n' }));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    r.manifest.groups.map((grp) => [grp.label, grp.files]),
    [['a/', Object.keys(a).sort()], ['b/', Object.keys(b).sort()], ['test/', ['test/index.test.ts']]],
  );
});

test('scope folds a one-file bucket into the previous bucket, else the next', () => {
  const previous = scope(repoWith({}, { ...many('a', 6, 1), 'b/one.mjs': 'one\n', ...many('c', 6, 1) }));
  assert.equal(previous.status, 0, previous.stderr);
  assert.deepEqual(
    previous.manifest.groups.map((grp) => [grp.label, grp.files.length]),
    [['a/', 7], ['c/', 6]],
  );
  assert.ok(groupOf(previous.manifest, 'b/one.mjs').files.includes('a/f01.mjs'));
  // a/ is full at 10 files, so b/ goes forward into c/ and that group is labelled by its first file's bucket.
  const next = scope(repoWith({}, { ...many('a', 10, 1), 'b/one.mjs': 'one\n', ...many('c', 2, 1) }));
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(
    next.manifest.groups.map((grp) => [grp.label, grp.files]),
    [['a/', Object.keys(many('a', 10, 1))], ['b/', ['b/one.mjs', 'c/f01.mjs', 'c/f02.mjs']]],
  );
});

// [label, file count] per group, after checking that every file sits in exactly one group and each group's files are in path order.
function shapeOf(r, feat) {
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.manifest.groups.flatMap((grp) => grp.files).sort(), Object.keys(feat).sort());
  for (const grp of r.manifest.groups) assert.deepEqual(grp.files, [...grp.files].sort());
  return r.manifest.groups.map((grp) => [grp.label, grp.files.length]);
}

test('scope folds a small bucket of several files into its neighbour', () => {
  const back = { ...many('a', 6, 1), ...many('b', 2, 1), ...many('c', 6, 1) };
  assert.deepEqual(shapeOf(scope(repoWith({}, back)), back), [['a/', 8], ['c/', 6]]);
  const forward = { ...many('a', 10, 1), ...many('b', 2, 1), ...many('c', 3, 1) };
  assert.deepEqual(shapeOf(scope(repoWith({}, forward)), forward), [['a/', 10], ['b/', 5]]);
});

test('scope folds a run of small buckets into the fewest groups', () => {
  // 20 files. Joining the smallest pair first would end at 8, 8 and 4 files; two full groups are possible.
  const feat = Object.assign({}, ...[2, 2, 2, 2, 1, 1, 2, 2, 2, 2, 2].map((n, i) => many(`d${String(i + 1).padStart(2, '0')}`, n, 1)));
  assert.deepEqual(shapeOf(scope(repoWith({}, feat)), feat), [['d01/', 10], ['d07/', 10]]);
});

test('scope folds up to the group limits and not past them', () => {
  const files = (b) => ({ ...many('a', 5, 1), ...many('b', b, 1), ...many('c', 10, 1) });
  assert.deepEqual(shapeOf(scope(repoWith({}, files(5))), files(5)), [['a/', 10], ['c/', 10]]);
  assert.deepEqual(shapeOf(scope(repoWith({}, files(6))), files(6)), [['a/', 5], ['b/', 6], ['c/', 10]]);
  const sized = (b) => ({ 'a/x.mjs': lines(500), 'b/y.mjs': lines(b), 'c/z.mjs': lines(700) });
  assert.deepEqual(shapeOf(scope(repoWith({}, sized(300))), sized(300)), [['a/', 2], ['c/', 1]]);
  assert.deepEqual(shapeOf(scope(repoWith({}, sized(301))), sized(301)), [['a/', 1], ['b/', 1], ['c/', 1]]);
  const huge = { 'a/huge.mjs': lines(900), ...many('b', 2, 1), ...many('c', 11, 1) };
  assert.deepEqual(groupOf(scope(repoWith({}, huge)).manifest, 'a/huge.mjs').files, ['a/huge.mjs']);
});

// a/ (10 files), b/ (3), c/ (8): nothing folds, so only a cap can bring it under three groups.
const UNFOLDED = { ...many('a', 10, 1), ...many('b', 3, 10), ...many('c', 8, C_LINES) };
const cap = (n, mode = 'split') => ['--mode', 'full', '--review-mode', mode, '--review-max-groups', String(n)];

test('a cap joins the smallest neighbouring groups past the limits, in both modes', () => {
  const repo = repoWith({}, UNFOLDED);
  for (const mode of ['same', 'split']) {
    // b+c is 11 files and a+b is 13, so the later pair joins, over the 10-file limit.
    assert.deepEqual(shapeOf(scope(repo, cap(2, mode)), UNFOLDED), [['a/', 10], ['b/', 11]], mode);
    assert.deepEqual(shapeOf(scope(repo, cap(1, mode)), UNFOLDED), [['a/', 21]], mode);
    for (const n of [3, 50]) assert.deepEqual(shapeOf(scope(repo, cap(n, mode)), UNFOLDED), [['a/', 10], ['b/', 3], ['c/', 8]], `${mode} ${n}`);
  }
  const two = scope(repo, cap(2)).manifest.groups;
  assert.deepEqual(two.map((grp) => [grp.n, grp.lines]), [[1, 10], [2, 90]]);
});

test('a cap weighs lines as well as files', () => {
  // By files the later pair is smaller (2 against 11); by lines it is 1,400 of 800 and the earlier one 710.
  const feat = { ...many('a', 10, 1), 'b/x.mjs': lines(700), 'c/y.mjs': lines(700) };
  assert.deepEqual(shapeOf(scope(repoWith({}, feat), cap(2)), feat), [['a/', 11], ['c/', 1]]);
});

test('a joined group takes the big pair when it passes smallMaxLines, and a pair stays whole', () => {
  const feat = { ...many('a', 10, 1), 'b/p.mjs': lines(30), 'b/p.test.mjs': lines(20), ...many('c', 9, 1) };
  const repo = repoWith({}, feat);
  const args = ['--review-big-model', 'opus', '--review-small-model', 'haiku', '--review-small-max-lines', '50'];
  const before = scope(repo, [...cap(3), ...args]).manifest.groups;
  assert.deepEqual(before.map((grp) => [grp.lines, grp.model]), [[10, 'opus'], [50, 'haiku'], [9, 'haiku']]);
  const after = scope(repo, [...cap(2), ...args]).manifest;
  assert.deepEqual(after.groups.map((grp) => [grp.lines, grp.model]), [[10, 'opus'], [59, 'opus']]);
  assert.equal(groupOf(after, 'b/p.mjs'), groupOf(after, 'b/p.test.mjs'));
});

test('a cap in review.json applies with no flag', () => {
  const r = scope(repoWith({}, UNFOLDED), ['--mode', 'full'], { ...DEFAULTS, maxGroups: 2 });
  assert.equal(r.stderr, '');
  assert.deepEqual(shapeOf(r, UNFOLDED), [['a/', 10], ['b/', 11]]);
  assert.equal(r.manifest.config.maxGroups, 2);
});

test('scope gives the same groups for the same input', () => {
  const repo = repoWith({}, { ...many('server/src/items', 14, 3), ...many('client/src/views', 5, 40), 'docs/one.md': 'one\n' });
  const first = scope(repo);
  const second = scope(repo);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(second.manifest.groups, first.manifest.groups);
});

test('scope splits a bucket over the cap', () => {
  const r = scope(repoWith({}, many('server/src/items', 25, 2)));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.manifest.groups.length >= 3, JSON.stringify(r.manifest.groups));
  for (const grp of r.manifest.groups) {
    assert.ok(grp.files.length <= 10, JSON.stringify(grp));
    assert.equal(grp.label, 'server/src/items/');
  }
  assert.deepEqual(r.manifest.groups.map((grp) => grp.n), r.manifest.groups.map((_, i) => i + 1));
  assert.deepEqual(r.manifest.groups.flatMap((grp) => grp.files), Object.keys(many('server/src/items', 25, 2)));
});

test('scope gives one file, or one pair, over the cap a group of its own', () => {
  const file = scope(repoWith({}, { 'big/huge.mjs': lines(900), ...many('lib', 13, 1) }));
  assert.equal(file.status, 0, file.stderr);
  assert.deepEqual(groupOf(file.manifest, 'big/huge.mjs').files, ['big/huge.mjs']);
  const pair = scope(repoWith({}, { 'lib/p.mjs': lines(450), 'lib/p.test.mjs': lines(450), ...many('lib', 13, 1, 's') }));
  assert.equal(pair.status, 0, pair.stderr);
  assert.deepEqual(groupOf(pair.manifest, 'lib/p.mjs').files, ['lib/p.mjs', 'lib/p.test.mjs']);
});

test('scope on an empty diff lists nothing and dispatches nothing', () => {
  const r = scope(repoWith({}, {}), ['--item', 'backlog/open/task-1.md']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${JSON.stringify({ mode: 'full', files: 0, review: 0, skip: 0, groups: 0 })}\n`);
  assert.deepEqual([r.manifest.files, r.manifest.groups], [[], []]);
});

test('scope with every file skipped keeps an empty group 1 only for an item', () => {
  const repo = repoWith({}, { 'pnpm-lock.yaml': 'lock\n' });
  const withItem = scope(repo, ['--item', 'backlog/open/task-1.md']);
  assert.equal(withItem.status, 0, withItem.stderr);
  assert.equal(withItem.manifest.groups.length, 1);
  assert.deepEqual([withItem.manifest.groups[0].n, withItem.manifest.groups[0].files], [1, []]);
  const without = scope(repo);
  assert.equal(without.status, 0, without.stderr);
  assert.deepEqual(without.manifest.groups, []);
  assert.equal(without.stdout, `${JSON.stringify({ mode: 'full', files: 1, review: 0, skip: 1, groups: 0 })}\n`);
});

test('scope accepts an item outside the tree as an absolute path', () => {
  const repo = repoWith({}, { 'pnpm-lock.yaml': 'lock\n' });
  const outside = fs.mkdtempSync(path.join(root, `item${counter++}-`));
  write(outside, 'item.md', '# tracker item\n');
  const r = scope(repo, ['--item', path.join(outside, 'item.md')]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.manifest.item, path.join(fs.realpathSync(outside), 'item.md'));
  assert.ok(!r.manifest.files.some((f) => f.reason === 'item'), JSON.stringify(r.manifest.files));
  assert.deepEqual(r.manifest.groups.map((grp) => [grp.n, grp.files]), [[1, []]]);
});

test('scope takes an in-tree item through a symlinked absolute path as in the tree', () => {
  const repo = repoWith({}, { 'backlog/open/task-1.md': '# item\n', 'x.mjs': 'x\n' });
  const link = path.join(root, `link${counter++}`);
  fs.symlinkSync(repo, link);
  const r = scope(repo, ['--item', path.join(link, 'backlog/open/task-1.md')]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.manifest.item, 'backlog/open/task-1.md');
  assert.equal(fileOf(r.manifest, 'backlog/open/task-1.md').reason, 'item');
});

test('scope skips a renamed item passed by its old path', () => {
  const repo = repoWith({ 'backlog/open/task-1.md': lines(10, 'item') }, { 'x.mjs': 'x\n' });
  fs.mkdirSync(path.join(repo, 'backlog/done'));
  g(repo, 'mv', 'backlog/open/task-1.md', 'backlog/done/task-1.md');
  const r = scope(repo, ['--item', 'backlog/open/task-1.md']);
  assert.equal(r.status, 0, r.stderr);
  const moved = fileOf(r.manifest, 'backlog/done/task-1.md');
  assert.deepEqual([moved.oldPath, moved.status, moved.decision, moved.reason], ['backlog/open/task-1.md', 'R', 'skip', 'item']);
});

test('scope gives each group its model and effort', () => {
  // Three buckets, none foldable: a/ (10 files, 10 lines), b/ (3 files, 30 lines), c/ (8 files, 60 lines) — 21 files, so partitioned.
  const repo = repoWith({}, { ...many('a', 10, 1), ...many('b', 3, 10), ...many('c', 8, C_LINES) });
  const pairs = (m) => m.groups.map((grp) => [grp.label, grp.lines, grp.model, grp.effort, grp.rerun, grp.earlier.length]);

  const same = scope(repo, ['--review-mode', 'same', '--review-model', 'fable', '--review-effort', 'high']);
  assert.equal(same.status, 0, same.stderr);
  assert.deepEqual(pairs(same.manifest), [
    ['a/', 10, 'fable', 'high', true, 0],
    ['b/', 30, 'fable', 'high', true, 0],
    ['c/', 60, 'fable', 'high', true, 0],
  ]);

  const split = scope(repo, ['--review-mode', 'split', '--review-small-max-lines', '50', '--review-big-model', 'opus', '--review-small-effort', 'low']);
  assert.equal(split.status, 0, split.stderr);
  assert.deepEqual(pairs(split.manifest), [
    ['a/', 10, 'opus', null, true, 0],
    ['b/', 30, 'sonnet', 'low', true, 0],
    ['c/', 60, 'opus', null, true, 0],
  ]);

  const given = { ...DEFAULTS, mode: 'same', same: { model: 'haiku', effort: 'max' } };
  const json = scope(repo, ['--review-config', JSON.stringify(given)], { ...DEFAULTS, mode: 'same', same: { model: 'opus', effort: null } });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.manifest.config, given);
  assert.ok(json.manifest.groups.every((grp) => grp.model === 'haiku' && grp.effort === 'max'));

  const flagsWin = scope(repo, ['--review-mode', 'split'], { ...DEFAULTS, mode: 'same', same: { model: 'opus', effort: null } });
  assert.equal(flagsWin.status, 0, flagsWin.stderr);
  assert.deepEqual(flagsWin.manifest.config, DEFAULTS);

  const fromFile = scope(repo, [], { ...DEFAULTS, mode: 'same', same: { model: 'opus', effort: null } });
  assert.ok(fromFile.manifest.groups.every((grp) => grp.model === 'opus'));

  // `--mode full` so the one stderr line counted is the warning, not the `full review: no earlier review` an omitted mode prints.
  const broken = scope(repo, ['--mode', 'full'], '{not json');
  assert.equal(broken.status, 0);
  assert.equal(broken.stderr.trim().split('\n').length, 1, broken.stderr);
  assert.deepEqual(broken.manifest.config, DEFAULTS);
  assert.deepEqual(broken.manifest.groups.map((grp) => grp.model), [null, 'sonnet', 'sonnet']);
});

test('scope keeps a later group of exactly smallMaxLines on the small model, and one line over goes big', () => {
  // b/ is 30 lines.
  const repo = repoWith({}, { ...many('a', 10, 1), ...many('b', 3, 10) });
  const modelOfB = (max) => {
    const r = scope(repo, ['--review-mode', 'split', '--review-big-model', 'opus', '--review-small-max-lines', max]);
    assert.equal(r.status, 0, r.stderr);
    const grp = groupOf(r.manifest, 'b/f01.mjs');
    return [grp.n, grp.lines, grp.model];
  };
  assert.deepEqual(modelOfB('30'), [2, 30, 'sonnet']);
  assert.deepEqual(modelOfB('29'), [2, 30, 'opus']);
});

test('an invalid scope flag exits 1 naming it and writes no manifest', () => {
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  const cases = [
    [['--review-mode', 'same', '--review-effort', 'extreme'], '--review-effort'],
    [['--review-config', '{bad'], '--review-config'],
    [['--mode', 'sideways'], '--mode'],
    [['--nope', '1'], '--nope'],
  ];
  for (const [args, name] of cases) {
    const r = scope(repo, args);
    assert.equal(r.status, 1, args.join(' '));
    assert.ok(r.stderr.includes(name), `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.manifest, null, args.join(' '));
    assert.equal(r.stdout, '');
  }
  const noOut = spawnSync(process.execPath, [SCRIPT, 'scope', '--tree', repo, '--base', 'main'], {
    encoding: 'utf8',
    env: { ...process.env, BM_REVIEW_HOME: root, BM_REVIEW_FILE: path.join(root, 'none.json') },
  });
  assert.equal(noOut.status, 1);
  assert.ok(noOut.stderr.includes('--out'), noOut.stderr);
  const badBase = scope(repo, ['--base', 'no-such-branch']);
  assert.equal(badBase.status, 1);
  assert.ok(badBase.stderr.includes('merge-base'), badBase.stderr);
  assert.equal(badBase.manifest, null);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// State file, mode selection, earlier findings, `--previous`. The state is hand-written here from a manifest, in the shape `merge` (a later task) writes.

const FULL_REASON = (reason) => `full review: ${reason}\n`;

function stateFrom(manifest, extra = {}) {
  const { base, head, mergeBase, to } = manifest;
  return { base, head, mergeBase, to, report: '/reviews/review-1.md', at: '2026-11-12T10:00:00Z', verdict: 'fix', open: [], ...extra };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

const stateFile = () => path.join(fs.mkdtempSync(path.join(root, `state${counter++}-`)), 'state.json');
const finding = (id, p, extra = {}) => ({ id, severity: 'Important', path: p, line: p === null ? null : 1, text: `finding ${id}`, anchor: null, ...extra });

// A reviewed branch: `feat` with x.mjs, scoped in full, its state written to a --state file. Returns the repo, the state path and the first manifest.
function reviewed(feat = { 'x.mjs': 'x\n' }, extra = {}) {
  const repo = repoWith({}, feat);
  const first = scope(repo, ['--mode', 'full']);
  assert.equal(first.status, 0, first.stderr);
  const state = stateFile();
  writeJson(state, stateFrom(first.manifest, extra));
  return { repo, state, first };
}

test('no state is full with no earlier review', () => {
  const r = scope(repoWith({}, { 'x.mjs': 'x\n' }), ['--state', stateFile()]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason], ['full', 'no earlier review']);
  assert.equal(r.stderr, FULL_REASON('no earlier review'));
});

test('all conditions hold is incremental', () => {
  const { repo, state, first } = reviewed();
  write(repo, 'y.mjs', 'y\n');
  commitAll(repo, 'second');
  const r = scope(repo, ['--state', state]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason, r.manifest.from], ['incremental', null, first.manifest.to]);
  assert.equal(r.manifest.mergeBase, first.manifest.mergeBase);
  assert.deepEqual(r.manifest.files.map((f) => f.path), ['y.mjs']);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, `${JSON.stringify({ mode: 'incremental', files: 1, review: 1, skip: 0, groups: 1 })}\n`);
  // An explicit --mode incremental selects the same way as an omitted one.
  const explicit = scope(repo, ['--state', state, '--mode', 'incremental']);
  assert.deepEqual([explicit.manifest.mode, explicit.manifest.from], ['incremental', first.manifest.to]);
});

test('base ref changed', () => {
  const { repo, state, first } = reviewed();
  writeJson(state, stateFrom(first.manifest, { base: 'develop' }));
  const r = scope(repo, ['--state', state]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason, r.manifest.from], ['full', 'base changed', first.manifest.mergeBase]);
  assert.equal(r.stderr, FULL_REASON('base changed'));
});

test('merge-base moved', () => {
  const { repo, state } = reviewed();
  g(repo, 'checkout', '-q', 'main');
  write(repo, 'main.mjs', 'main\n');
  commitAll(repo, 'main advances');
  g(repo, 'checkout', '-q', 'feat');
  g(repo, 'merge', '-q', '--no-edit', 'main');
  const r = scope(repo, ['--state', state]);
  assert.equal(r.status, 0, r.stderr);
  const reason = 'base moved — merged or rebased onto a newer base';
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason], ['full', reason]);
  assert.equal(r.stderr, FULL_REASON(reason));
});

test('recorded head not an ancestor', () => {
  const { repo, state } = reviewed();
  g(repo, 'commit', '-q', '--amend', '-m', 'amended');
  const r = scope(repo, ['--state', state]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason], ['full', 'history rewritten']);
  assert.equal(r.stderr, FULL_REASON('history rewritten'));
});

test('snapshot gone', () => {
  const { repo, state, first } = reviewed();
  writeJson(state, stateFrom(first.manifest, { to: 'deadbeef'.repeat(5) }));
  const r = scope(repo, ['--state', state]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason], ['full', 'earlier snapshot gone']);
  assert.equal(r.stderr, FULL_REASON('earlier snapshot gone'));
});

test('an unparseable state file is treated as no earlier review', () => {
  const { repo, state, first } = reviewed();
  // Half-written JSON (a concurrent writer), and whole JSON missing a field the checks read: neither may stop the review.
  for (const content of ['{"base":"main","he', JSON.stringify({ ...stateFrom(first.manifest), to: undefined }), '[]']) {
    writeJson(state, content);
    const r = scope(repo, ['--state', state]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.manifest.mode, r.manifest.modeReason], ['full', 'no earlier review'], content);
    assert.equal(r.stderr, FULL_REASON('no earlier review'));
  }
});

test('full forces full', () => {
  const { repo, state, first } = reviewed();
  write(repo, 'y.mjs', 'y\n');
  commitAll(repo, 'second');
  const r = scope(repo, ['--state', state, '--mode', 'full']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason, r.manifest.from], ['full', null, first.manifest.mergeBase]);
  assert.deepEqual(r.manifest.files.map((f) => f.path), ['x.mjs', 'y.mjs']);
  assert.equal(r.stderr, '');
});

test('incremental with no change prints the no-change line', () => {
  const { repo, state } = reviewed({ 'x.mjs': 'x\n' }, { report: '/runs/r1/reviews/task-3-1.md', verdict: 'approve', open: [finding('E1', 'x.mjs')] });
  const r = scope(repo, ['--state', state]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${JSON.stringify({ mode: 'incremental', files: 0, review: 0, skip: 0, groups: 0, noChange: true })}\n`);
  assert.equal(r.stderr, 'no changes since the last review (/runs/r1/reviews/task-3-1.md) — its verdict stands: approve\n');
  assert.deepEqual([r.manifest.mode, r.manifest.files, r.manifest.groups], ['incremental', [], []]);
});

// #868: "its verdict stands" is only true for the item that verdict was given on. Each step is the real scope and merge, so the state is the one merge writes.
test('no change since the last review, but this item was never checked: a full review, not the old verdict', () => {
  const NOT_CHECKED = 'the last review did not check this item';
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  const state = stateFile();
  const items = fs.mkdtempSync(path.join(root, `items${counter++}-`));
  const itemFile = (name, text) => {
    fs.writeFileSync(path.join(items, name), text);
    return ['--item', path.join(items, name)];
  };
  const review = (args) => {
    const s = scope(repo, ['--state', state, ...args]);
    assert.equal(s.status, 0, s.stderr);
    if (JSON.parse(s.stdout).noChange) return s;
    const dir = path.dirname(s.out);
    const g1 = reportFile(dir, 'r.g1.md', { coverage: clean('x.mjs') });
    const m = spawnSync(process.execPath, [SCRIPT, 'merge', '--manifest', s.out, '--out', path.join(dir, 'r.md'), '--reports', g1], { encoding: 'utf8' });
    assert.equal(JSON.parse(m.stdout.split('\n')[0]).verdict, 'approve', m.stderr);
    return s;
  };
  const noChange = (s) => JSON.parse(s.stdout).noChange === true;

  review([]);
  const first = review(itemFile('a.md', 'plan A\n'));
  assert.deepEqual([noChange(first), first.manifest.mode, first.stderr], [false, 'full', FULL_REASON(NOT_CHECKED)]);
  assert.equal(groupOf(first.manifest, 'x.mjs').n, 1);
  // The same item text again stands, under another path too: a tracker item is a fresh temp snapshot each time. So does a review that names no item.
  assert.equal(noChange(review(itemFile('a-again.md', 'plan A\n'))), true);
  assert.equal(noChange(review([])), true);
  // Another item, or this one with its text edited, was not what that verdict was given on; nor was one that cannot be read.
  assert.equal(review(itemFile('b.md', 'plan B\n')).stderr, FULL_REASON(NOT_CHECKED));
  assert.equal(review(['--item', path.join(items, 'gone.md')]).stderr, FULL_REASON(NOT_CHECKED));
  assert.equal(review(['--item', path.join(items, 'gone.md')]).stderr, FULL_REASON(NOT_CHECKED));
});

test('a state written before items were recorded does not vouch for one', () => {
  const { repo, state } = reviewed({ 'x.mjs': 'x\n' }, { verdict: 'approve' });
  const item = path.join(path.dirname(state), 'item.md');
  fs.writeFileSync(item, 'plan\n');
  const r = scope(repo, ['--state', state, '--item', item]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.mode, r.manifest.groups.length], ['full', 1]);
});

test('detached HEAD is always full', () => {
  // The default state path: BM_REVIEW_HOME/<basename of the common dir's parent>-<sha1 of the common dir itself, 8 hex>/<branch, / as __>.json.
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  g(repo, 'checkout', '-q', '-b', 'topic/x');
  const home = fs.mkdtempSync(path.join(root, `home${counter++}-`));
  const first = scope(repo, ['--mode', 'full'], undefined, home);
  const common = g(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim();
  const key = `${path.basename(path.dirname(common))}-${createHash('sha1').update(common).digest('hex').slice(0, 8)}`;
  writeJson(path.join(home, key, 'topic__x.json'), stateFrom(first.manifest));
  write(repo, 'y.mjs', 'y\n');
  commitAll(repo, 'second');
  const onBranch = scope(repo, [], undefined, home);
  assert.deepEqual([onBranch.manifest.mode, onBranch.manifest.from], ['incremental', first.manifest.to], onBranch.stderr);
  g(repo, 'checkout', '-q', '--detach');
  const detached = scope(repo, [], undefined, home);
  assert.equal(detached.status, 0, detached.stderr);
  assert.deepEqual([detached.manifest.mode, detached.manifest.modeReason], ['full', 'no earlier review']);
  assert.equal(detached.stderr, FULL_REASON('no earlier review'));
});

// A branch reviewed in a linked worktree and then checked out in the main tree is the same branch, so its review is found there: the state is keyed on the git
// common dir, the one path both trees share. The state goes where the tool itself said (`statePath`), so the case depends on the key and not on its spelling.
test('a review recorded in a linked worktree is found from the main tree', () => {
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  g(repo, 'checkout', '-q', 'main');
  const tree = path.join(fs.mkdtempSync(path.join(root, `tree${counter++}-`)), 'feat');
  g(repo, 'worktree', 'add', '-q', tree, 'feat');
  const home = fs.mkdtempSync(path.join(root, `home${counter++}-`));
  const first = scope(tree, ['--mode', 'full'], undefined, home);
  assert.equal(first.status, 0, first.stderr);
  writeJson(first.manifest.statePath, stateFrom(first.manifest));
  write(tree, 'y.mjs', 'y\n');
  commitAll(tree, 'second');
  g(repo, 'worktree', 'remove', tree);
  g(repo, 'checkout', '-q', 'feat');
  const fromMain = scope(repo, [], undefined, home);
  assert.equal(fromMain.manifest.statePath, first.manifest.statePath);
  assert.deepEqual([fromMain.manifest.mode, fromMain.manifest.from], ['incremental', first.manifest.to], fromMain.stderr);
});

const earlierIds = (m) => m.groups.map((grp) => grp.earlier.map((f) => f.id));

test('earlier findings are assigned', () => {
  const item = 'backlog/open/task-1.md';
  const { repo, state, first } = reviewed({ 'x.mjs': 'x\n', 'gone.mjs': 'gone\n', [item]: '# item\n' });
  const open = [
    finding('IN', 'c/f01.mjs'),
    finding('OUT', 'x.mjs'),
    finding('NONE', null),
    finding('ITEM', item),
    finding('DEL', 'gone.mjs', { severity: 'Critical' })
  ];
  writeJson(state, stateFrom(first.manifest, { open }));
  // 13 files in the increment, so it partitions: a/ with b/one.mjs folded in, then c/.
  for (const [rel, content] of Object.entries({ ...many('a', 6, 1), 'b/one.mjs': 'one\n', ...many('c', 6, 1), [item]: '# item, edited\n' })) {
    write(repo, rel, content);
  }
  fs.rmSync(path.join(repo, 'gone.mjs'));
  commitAll(repo, 'second');
  const r = scope(repo, ['--state', state, '--item', item]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.manifest.mode, 'incremental');
  assert.deepEqual(r.manifest.groups.map((grp) => grp.label), ['a/', 'c/']);
  assert.deepEqual(earlierIds(r.manifest), [['OUT', 'NONE', 'ITEM', 'DEL'], ['IN']]);
  assert.deepEqual(r.manifest.groups[1].earlier[0], open[0]);

  // Only a lockfile changed, no item, one open finding: group 1 is created with no files of its own to carry it.
  const lock = reviewed({ 'x.mjs': 'x\n' });
  writeJson(lock.state, stateFrom(lock.first.manifest, { open: [finding('E1', 'x.mjs')] }));
  write(lock.repo, 'pnpm-lock.yaml', 'lock\n');
  commitAll(lock.repo, 'lock');
  const only = scope(lock.repo, ['--state', lock.state]);
  assert.equal(only.status, 0, only.stderr);
  assert.deepEqual(
    only.manifest.groups.map((grp) => [grp.n, grp.label, grp.files, grp.model, grp.rerun]),
    [[1, 'all files', [], null, true]]
  );
  assert.deepEqual(earlierIds(only.manifest), [['E1']]);
  assert.equal(only.stdout, `${JSON.stringify({ mode: 'incremental', files: 1, review: 0, skip: 1, groups: 1 })}\n`);
});

// Three buckets, none foldable — a/ (10 files, 10 lines), b/ (3 files, 30 lines), c/ (8 files, 60 lines) — scoped with a split config whose models differ
// per group, so a later round that copies them (and passes no config of its own) is visible.
const PARTITIONED = { ...many('a', 10, 1), ...many('b', 3, 10), ...many('c', 8, C_LINES) };
const SPLIT_ARGS = ['--review-mode', 'split', '--review-small-max-lines', '50', '--review-big-model', 'opus', '--review-small-effort', 'low'];
const partitionOf = (m) => m.groups.map((grp) => [grp.n, grp.label, grp.files, grp.model, grp.effort]);

test('--previous keeps the partition', () => {
  const repo = repoWith({}, PARTITIONED);
  const first = scope(repo, ['--mode', 'full', ...SPLIT_ARGS]);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(first.manifest.groups.map((grp) => grp.label), ['a/', 'b/', 'c/']);
  writeJson(`${first.out}.findings.json`, [
    finding('A', 'a/f01.mjs'),
    finding('B', 'b/f01.mjs'),
    finding('C', 'c/f02.mjs'),
    finding('NONE', null)
  ]);
  write(repo, 'c/f01.mjs', lines(9));
  write(repo, 'd/new.mjs', 'new\n');
  commitAll(repo, 'fix');
  const r = scope(repo, ['--previous', first.out]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.manifest.mode, r.manifest.modeReason, r.manifest.from], ['full', null, first.manifest.mergeBase]);
  assert.equal(r.stderr, '');
  const expected = partitionOf(first.manifest);
  expected[0][2] = [...expected[0][2], 'd/new.mjs'];
  assert.deepEqual(partitionOf(r.manifest), expected);
  assert.deepEqual(r.manifest.groups.map((grp) => grp.rerun), [true, false, true]);
  // B's owner (group 2) does not re-run, so group 1 takes it; C's owner does.
  assert.deepEqual(earlierIds(r.manifest), [['A', 'B', 'NONE'], [], ['C']]);
  assert.deepEqual(r.manifest.groups.map((grp) => grp.lines), [11, 30, 61]);
});

// A `--carried` report finds its group by number, so a cap that joined groups between rounds would credit one group's report to another's files.
test('--previous keeps its groups under a lower cap, and a round with none is partitioned under the cap', () => {
  const repo = repoWith({}, PARTITIONED);
  const first = scope(repo, ['--mode', 'full', ...SPLIT_ARGS]);
  writeJson(`${first.out}.findings.json`, []);
  write(repo, 'c/f01.mjs', lines(9));
  commitAll(repo, 'fix');
  const kept = scope(repo, ['--previous', first.out, '--review-mode', 'split', '--review-max-groups', '1']);
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(partitionOf(kept.manifest), partitionOf(first.manifest));

  const empty = repoWith({}, { 'pnpm-lock.yaml': 'lock\n' });
  const none = scope(empty, ['--mode', 'full']);
  writeJson(`${none.out}.findings.json`, []);
  for (const [rel, content] of Object.entries(PARTITIONED)) write(empty, rel, content);
  commitAll(empty, 'fix');
  const fresh = scope(empty, ['--previous', none.out, '--review-mode', 'split', '--review-max-groups', '2']);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(fresh.manifest.groups.map((grp) => [grp.label, grp.files.length]), [['a/', 10], ['b/', 11]]);
});

test('--previous does not re-run a later group whose files the fix all removed', () => {
  const repo = repoWith({}, PARTITIONED);
  const first = scope(repo, ['--mode', 'full', ...SPLIT_ARGS]);
  writeJson(`${first.out}.findings.json`, []);
  for (const p of Object.keys(many('b', 3, 10))) fs.rmSync(path.join(repo, p));
  commitAll(repo, 'fix');
  const r = scope(repo, ['--previous', first.out]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.manifest.groups.map((grp) => [grp.label, grp.files.length, grp.rerun]), [['a/', 10, true], ['b/', 0, false], ['c/', 8, false]]);
});

test('--previous after a round with no groups partitions afresh', () => {
  const repo = repoWith({}, { 'pnpm-lock.yaml': 'lock\n' });
  const first = scope(repo, ['--mode', 'full']);
  assert.deepEqual(first.manifest.groups, []);
  writeJson(`${first.out}.findings.json`, []);
  write(repo, 'src/x.mjs', 'x\n');
  commitAll(repo, 'fix');
  const r = scope(repo, ['--previous', first.out]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.manifest.groups.map((grp) => [grp.n, grp.label, grp.files, grp.lines, grp.rerun]), [[1, 'all files', ['src/x.mjs'], 1, true]]);
});

test('three rounds carry round-2 findings', () => {
  const repo = repoWith({}, PARTITIONED);
  const m1 = scope(repo, ['--mode', 'full', ...SPLIT_ARGS]);
  writeJson(`${m1.out}.findings.json`, []);
  write(repo, 'b/f01.mjs', lines(11));
  commitAll(repo, 'fix 1');
  const m2 = scope(repo, ['--previous', m1.out]);
  assert.equal(m2.status, 0, m2.stderr);
  assert.deepEqual(m2.manifest.groups.map((grp) => grp.rerun), [true, true, false]);
  const f2 = finding('F2', 'b/f02.mjs');
  writeJson(`${m2.out}.findings.json`, [f2]);
  write(repo, 'c/f01.mjs', lines(9));
  commitAll(repo, 'fix 2');
  const m3 = scope(repo, ['--previous', m2.out]);
  assert.equal(m3.status, 0, m3.stderr);
  assert.deepEqual(partitionOf(m3.manifest), partitionOf(m1.manifest));
  assert.deepEqual(m3.manifest.groups.map((grp) => grp.rerun), [true, false, true]);
  assert.deepEqual(m3.manifest.groups.flatMap((grp) => grp.earlier), [f2]);
  assert.deepEqual(earlierIds(m3.manifest), [['F2'], [], []]);
});

test('an unreadable --previous exits 1 and writes no manifest', () => {
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  const first = scope(repo, ['--mode', 'full']);
  const cases = [
    [['--previous', path.join(root, 'no-such-manifest.json')], 'no-such-manifest.json'],
    // merge always writes the findings file beside the manifest, so its absence is an error, never "no earlier findings".
    [['--previous', first.out], '.findings.json'],
    [['--previous', first.out, '--mode', 'incremental'], '--previous']
  ];
  for (const [args, needle] of cases) {
    const r = scope(repo, args);
    assert.equal(r.status, 1, args.join(' '));
    assert.ok(r.stderr.includes(needle), `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.manifest, null, args.join(' '));
    assert.equal(r.stdout, '');
  }
});

// #589: a previous round that parses but is the wrong shape is refused the same way, never read as a round with fewer findings.
test('a --previous manifest or findings file of the wrong shape exits 1 and writes no manifest', () => {
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  const first = scope(repo, ['--mode', 'full']);
  const dropKey = (key) => ({ ...first.manifest, groups: first.manifest.groups.map(({ [key]: _, ...grp }) => grp) });
  const manifests = [
    ['no hex to', { ...first.manifest, to: 'HEAD' }],
    ['no to', (({ to: _, ...m }) => m)(first.manifest)],
    ['group without label', dropKey('label')],
    ['group without model', dropKey('model')],
    ['group without effort', dropKey('effort')],
  ];
  const cases = [
    ...manifests.map(([name, manifest]) => [name, manifest, [], 'is not a scope manifest']),
    ['findings an object', first.manifest, {}, 'is not an array of findings'],
    ['findings not findings', first.manifest, [{ id: 'F1' }], 'is not an array of findings'],
  ];
  for (const [name, manifest, findings, needle] of cases) {
    const file = path.join(fs.mkdtempSync(path.join(root, `prev${counter++}-`)), 'manifest.json');
    writeJson(file, manifest);
    writeJson(`${file}.findings.json`, findings);
    const r = scope(repo, ['--previous', file]);
    assert.equal(r.status, 1, name);
    assert.ok(r.stderr.includes(needle), `${name}: ${r.stderr}`);
    assert.equal(r.manifest, null, name);
    assert.equal(r.stdout, '', name);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// merge. Manifests and group reports are hand-written in a temp dir; the one case that needs a real `scope` says so.

// The retro filename shape, which no group, retry or merged-by-name file of ours may match for any group file.
const RETRO_NAME = /^((?:[a-z]+-)?\d+)-(\d+)\.md$/;

// A hand-written manifest: `groups` is [{ files, rerun?, earlier? }]; every file is a `review` file, `skipped` adds skipped ones as [path, reason,
// generatedBy?]. Returns the dir and paths.
// `toFiles` / `fromFiles` ({ path: content }) seed a real repo the anchors resolve against: `from` is a commit of `fromFiles`, `to` a commit of `toFiles`. By
// default every group file holds `const x = 1;` … `const x = 100;`, so an anchor `const x = N;` resolves to line N.
function mergeFixture({ groups, skipped = [], extra = {}, toFiles = null, fromFiles = {} }) {
  const dir = fs.mkdtempSync(path.join(root, `merge${counter++}-`));
  const manifestPath = path.join(dir, 'manifest.json');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const sh = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
  const numbered = Array.from({ length: 100 }, (_, i) => `const x = ${i + 1};`).join('\n');
  const commitAll = (files) => {
    for (const f of fs.readdirSync(repo)) if (f !== '.git') fs.rmSync(path.join(repo, f), { recursive: true });
    for (const [p, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
      fs.writeFileSync(path.join(repo, p), content);
    }
    sh('add', '-A');
    sh('commit', '-q', '--allow-empty', '-m', 'c');
    return sh('rev-parse', 'HEAD');
  };
  sh('init', '-q');
  const fromId = commitAll(fromFiles);
  const toId = commitAll(toFiles ?? Object.fromEntries(groups.flatMap((grp) => grp.files).map((p) => [p, numbered])));
  const hex = (c) => c.repeat(40);
  const files = [
    ...groups.flatMap((grp) => grp.files).map((p) => ({ path: p, oldPath: null, status: 'M', added: 1, deleted: 0, decision: 'review', reason: null })),
    ...skipped.map(([p, reason, by]) => ({ path: p, oldPath: null, status: 'M', added: 1, deleted: 0, decision: 'skip', reason, ...(by ? { generatedBy: by } : {}) })),
  ];
  const manifest = {
    tree: repo, base: 'main', mode: 'full', modeReason: null, from: fromId, to: toId, mergeBase: hex('a'), head: hex('c'), item: null, config: DEFAULTS, files,
    groups: groups.map((grp, i) => ({ n: i + 1, label: `grp${i + 1}`, files: grp.files, lines: 1, model: null, effort: null, rerun: grp.rerun ?? true, earlier: grp.earlier ?? [] })),
    ...extra,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return { dir, manifestPath, manifest, out: path.join(dir, 'task-1-1.md'), state: path.join(dir, 'state', 'branch.json') };
}

// A group report as a reviewer writes it. `coverage` lines are written verbatim after `- `; `checked` lines go verbatim under `## Checked and clean`, and
// absent means the report has no such section.
function reportFile(dir, name, { verdict = 'approve', coverage = [], critical = [], important = [], minor = [], earlier = null, checked = null } = {}) {
  const lines = [`verdict: ${verdict}`, '', '## Coverage', ...coverage.map((c) => `- ${c}`), '', '## Critical', ...critical, '', '## Important', ...important, '', '## Minor', ...minor];
  if (earlier) lines.push('', '## Earlier findings', ...earlier.map((e) => `- ${e}`));
  if (checked) lines.push('', '## Checked and clean', ...checked);
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function merge(fx, args = [], { state = true } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, 'merge', '--manifest', fx.manifestPath, '--out', fx.out, ...(state ? ['--state', fx.state] : []), ...args], {
    encoding: 'utf8',
    env: { ...process.env, BM_REVIEW_HOME: fx.dir, BM_REVIEW_FILE: path.join(fx.dir, 'review.json') },
  });
  const [first, ...rest] = r.stdout.split('\n').filter(Boolean);
  return { status: r.status, stderr: r.stderr, stdout: r.stdout, summary: first ? JSON.parse(first) : null, lines: rest };
}

const clean = (...p) => p.map((x) => `${x} — clean`);
const importantEntry = (p, line, text) => [`- ${p}:${line} — ${text}`, `  anchor: ${p} | const x = ${line};`];

test('coverage complete gives an empty uncovered list', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs', 'b.mjs'] }, { files: ['c.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: [...clean('a.mjs'), 'b.mjs — findings'] });
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { coverage: clean('c.mjs') });
  const r = merge(fx, ['--reports', g1, g2]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.summary, {
    verdict: 'approve', mode: 'full', uncovered: [], generated: [], itemChecks: 'none', unanchored: 0, stillOpen: 0, minor: 0,
    minorByKind: { bug: 0, test: 0, docs: 0, trivial: 0 }, minorCarried: 0, minorUntouched: 0, minorResolved: 0,
    check: [], checked: 0, refuted: 0, unchecked: 0, ...NO_CLAIMS,
  });
  assert.match(fs.readFileSync(fx.out, 'utf8'), /all 3 files covered/);
});

test('missing line, not reviewed, and missing report file are uncovered', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs', 'b.mjs'] }, { files: ['c.mjs'] }, { files: ['d.mjs'] }] });
  fs.mkdirSync(path.dirname(fx.state), { recursive: true });
  fs.writeFileSync(fx.state, 'previous state bytes');
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { coverage: ['c.mjs — not reviewed: ran out of budget'] });
  const g3 = path.join(fx.dir, 'task-1-1.g3.md');
  const r = merge(fx, ['--reports', g1, g2, g3]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.summary.uncovered], ['incomplete', ['b.mjs', 'c.mjs', 'd.mjs']]);
  assert.match(fs.readFileSync(fx.out, 'utf8'), /^verdict: incomplete$/m);
  assert.equal(fs.readFileSync(fx.state, 'utf8'), 'previous state bytes');
});

test('a retry report\'s coverage counts for any file', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }, { files: ['b.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const retry = reportFile(fx.dir, 'task-1-1.retry.md', { coverage: clean('b.mjs') });
  const r = merge(fx, ['--reports', g1, path.join(fx.dir, 'task-1-1.g2.md'), '--retry', retry]);
  assert.deepEqual([r.summary.verdict, r.summary.uncovered], ['approve', []]);
});

test('a carried report counts for coverage only', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }, { files: ['b.mjs'], rerun: false }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const carried = reportFile(fx.dir, 'task-1-1.g2.md', { verdict: 'fix', coverage: ['b.mjs — findings'], critical: importantEntry('b.mjs', 4, 'old critical') });
  const r = merge(fx, ['--reports', g1, '--carried', carried]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.summary.uncovered, r.lines], ['approve', [], []]);
});

test('earlier finding marks', () => {
  const earlier = [finding('E1', 'a.mjs'), finding('E2', 'a.mjs', { severity: 'Critical' })];
  const run = (marks) => {
    const fx = mergeFixture({ groups: [{ files: ['a.mjs'], earlier }] });
    const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), earlier: marks });
    return { fx, ...merge(fx, ['--reports', g1]) };
  };
  const resolved = run(['E1 — resolved — fixed in a test', 'E2 — resolved — gone']);
  assert.deepEqual([resolved.summary.verdict, resolved.summary.stillOpen], ['approve', 0]);
  const open = run(['E1 — resolved — fixed', 'E2 — open — still wrong']);
  assert.deepEqual([open.summary.verdict, open.summary.stillOpen], ['fix', 1]);
  assert.deepEqual(open.lines, ['a.mjs:1 — Critical: finding E2 (earlier)']);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${open.fx.manifestPath}.findings.json`, 'utf8')).map((f) => f.id), ['E2']);
  const unmarked = run(['E1 — resolved — fixed']);
  assert.deepEqual([unmarked.summary.verdict, unmarked.summary.stillOpen], ['fix', 1]);
  assert.deepEqual(unmarked.lines, ['a.mjs:1 — Critical: finding E2 (earlier)']);
});

// Two reports that disagree about one earlier finding, in either order. Each kind goes to its own safe side: a Critical/Important closed by a reviewer who did
// not look at the right code is the costlier mistake, so `open` wins; a Minor never touches the verdict, so `resolved` wins and the list can shrink.
test('two reports disagreeing on an earlier finding: open wins for a Critical or Important, resolved for a Minor', () => {
  const run = (earlier, marks) => {
    const fx = mergeFixture({ groups: [{ files: ['a.mjs'], earlier: [earlier] }, { files: ['b.mjs'] }] });
    const reports = marks.map((mark, i) =>
      reportFile(fx.dir, `task-1-1.g${i + 1}.md`, { coverage: clean(['a.mjs', 'b.mjs'][i]), earlier: [`${earlier.id} — ${mark} — says group ${i + 1}`] }));
    const r = merge(fx, ['--reports', ...reports]);
    assert.equal(r.status, 0, r.stderr);
    return r.summary;
  };
  for (const marks of [['open', 'resolved'], ['resolved', 'open']]) {
    for (const severity of ['Critical', 'Important']) {
      const s = run(finding('E1', 'a.mjs', { severity }), marks);
      assert.deepEqual([s.verdict, s.stillOpen], ['fix', 1], `${severity}: ${marks}`);
    }
    const minor = run(finding('M1', 'a.mjs', { severity: 'Minor', kind: 'bug' }), marks);
    assert.deepEqual([minor.verdict, minor.minor, minor.minorResolved], ['approve', 0, 1], `Minor: ${marks}`);
  }
});

test('verdict fix on a re-run group\'s fix, on a new Important, approve otherwise', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }, { files: ['b.mjs'] }] });
  const cov = (n, f, extra = {}) => reportFile(fx.dir, `task-1-1.g${n}.md`, { coverage: clean(f), ...extra });
  assert.equal(merge(fx, ['--reports', cov(1, 'a.mjs'), cov(2, 'b.mjs', { verdict: 'fix' })]).summary.verdict, 'fix');
  const imp = merge(fx, ['--reports', cov(1, 'a.mjs'), cov(2, 'b.mjs', { important: importantEntry('b.mjs', 9, 'bad thing') })]);
  assert.deepEqual([imp.summary.verdict, imp.lines], ['fix', ['b.mjs:9 — Important: bad thing']]);
  assert.equal(merge(fx, ['--reports', cov(1, 'a.mjs'), cov(2, 'b.mjs')]).summary.verdict, 'approve');
});

test('a finding keeps its claimed location and its anchor text', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), critical: ['- a.mjs:7 — it breaks', '  anchor: a.mjs | const x = 7;', '- no location here'] });
  const r = merge(fx, ['--reports', g1]);
  assert.deepEqual(r.lines, ['a.mjs:7 — Critical: it breaks', '(no location) — Critical: no location here (unanchored)']);
  assert.equal(r.summary.unanchored, 1);
  const open = JSON.parse(fs.readFileSync(`${fx.manifestPath}.findings.json`, 'utf8'));
  assert.deepEqual(open.map((f) => [f.severity, f.path, f.line, f.anchor]), [['Critical', 'a.mjs', 7, 'a.mjs | const x = 7;'], ['Critical', null, null, null]]);
  assert.equal(new Set(open.map((f) => f.id)).size, 2);
});

// A reviewer with nothing to report may say so in a bullet instead of leaving the section empty.
test('a none, n/a or nothing bullet is not a finding', () => {
  for (const none of ['None.', 'none', 'n/a', 'N/A.', 'Nothing.', '—', '-']) {
    const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
    const entry = [`- ${none}`];
    const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), critical: entry, important: entry, minor: entry });
    const r = merge(fx, ['--reports', g1]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.summary.verdict, r.summary.minor, r.lines], ['approve', 0, []], none);
  }
});

// Reviewers do not all type an em dash: coverage lines, finding locations, earlier marks and risk claims each take an en dash or a spaced hyphen too.
test('a report written with an en dash or a spaced hyphen reads like one written with an em dash', () => {
  for (const sep of ['–', '-']) {
    const fx = mergeFixture({ groups: [{ files: ['a.mjs'], earlier: [finding('F1', 'a.mjs')] }] });
    const g1 = reportFile(fx.dir, 'task-1-1.g1.md', {
      coverage: [`a.mjs ${sep} clean`],
      important: [`- a.mjs:7 ${sep} it breaks`, '  anchor: a.mjs | const x = 7;'],
      earlier: [`F1 ${sep} resolved`],
      checked: [`- a.mjs:5 ${sep} [risk] empty set denies`, '  anchor: a.mjs | const x = 5;'],
    });
    const r = merge(fx, ['--reports', g1]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.summary.uncovered, r.summary.stillOpen, r.lines], [[], 0, ['a.mjs:7 — Important: it breaks']], sep);
    assert.deepEqual(claimsOf(fx).map((c) => [c.path, c.line, c.text]), [['a.mjs', 5, 'empty set denies']], sep);
  }
});

// An Important finding claiming `claimed` and quoting `quote` in a.mjs.
const quoted = (claimed, quote, text = 'bad') => [`- a.mjs:${claimed} — ${text}`, `  anchor: a.mjs | ${quote}`];
const oneGroup = (extra = {}) => mergeFixture({ groups: [{ files: ['a.mjs'] }], ...extra });
const mergedA = (fx, important) => merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), important })]);
const openOf = (fx) => JSON.parse(fs.readFileSync(`${fx.manifestPath}.findings.json`, 'utf8'));

test('exact anchor resolves to its line', () => {
  const fx = oneGroup();
  const r = mergedA(fx, quoted(5, 'const x = 20;'));
  assert.deepEqual([r.summary.unanchored, r.lines], [0, ['a.mjs:20 — Important: bad']]);
  assert.equal(openOf(fx)[0].line, 20);
  assert.match(fs.readFileSync(fx.out, 'utf8'), /- a\.mjs:20 — bad/);
  assert.equal(JSON.parse(fs.readFileSync(fx.state, 'utf8')).open[0].line, 20);
});

test('anchor with CRLF and surrounding spaces resolves', () => {
  const crlf = Array.from({ length: 12 }, (_, i) => `  const x = ${i + 1};  `).join('\r\n');
  const fx = oneGroup({ toFiles: { 'a.mjs': crlf } });
  const r = mergedA(fx, quoted(1, '   const x = 9;\t'));
  assert.deepEqual([r.summary.unanchored, r.lines], [0, ['a.mjs:9 — Important: bad']]);
});

test('nearest of several', () => {
  const body = Array.from({ length: 100 }, (_, i) => ([10, 40, 90].includes(i + 1) ? '});' : `const x = ${i + 1};`)).join('\n');
  const fx = oneGroup({ toFiles: { 'a.mjs': body } });
  assert.deepEqual(mergedA(fx, quoted(42, '});')).lines, ['a.mjs:40 — Important: bad']);
  const tie = oneGroup({ toFiles: { 'a.mjs': body } });
  assert.deepEqual(mergedA(tie, quoted(25, '});')).lines, ['a.mjs:10 — Important: bad']);
});

test('no match is kept and marked unanchored', () => {
  const fx = oneGroup();
  const r = mergedA(fx, quoted(33, 'nothing like this'));
  assert.deepEqual([r.summary.unanchored, r.summary.verdict, r.lines], [1, 'fix', ['a.mjs:33 — Important: bad (unanchored)']]);
  assert.equal(openOf(fx)[0].line, 33);
});

test('anchor on a removed file resolves against from', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }], toFiles: {}, fromFiles: { 'a.mjs': 'one\ntwo\nthree\n' } });
  const r = mergedA(fx, quoted(9, 'three'));
  assert.deepEqual([r.summary.unanchored, r.lines], [0, ['a.mjs:3 — Important: bad (removed code)']]);
});

test('de-dup keeps the highest severity and both texts', () => {
  const fx = oneGroup();
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', {
    coverage: clean('a.mjs'),
    critical: quoted(7, 'const x = 8;', 'leaks'),
    important: [...quoted(8, 'const x = 8;', 'races'), ...quoted(8, 'const x = 8;', 'leaks')],
  });
  const r = merge(fx, ['--reports', g1]);
  assert.deepEqual(r.lines, ['a.mjs:8 — Critical: leaks / races']);
  assert.deepEqual(openOf(fx).map((f) => [f.severity, f.line, f.text]), [['Critical', 8, 'leaks / races']]);
  assert.match(fs.readFileSync(fx.out, 'utf8'), /## Critical\n\n- a\.mjs:8 — leaks \/ races/);
});

// A report's Criticals are read before its Importants, so only a later report can raise an entry already kept as Important.
test('de-dup raises an Important to Critical when a later report rates the same line higher', () => {
  const fx = oneGroup();
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), important: quoted(8, 'const x = 8;', 'races') });
  const retry = reportFile(fx.dir, 'task-1-1.retry.md', { coverage: clean('a.mjs'), critical: quoted(8, 'const x = 8;', 'leaks') });
  const r = merge(fx, ['--reports', g1, '--retry', retry]);
  assert.deepEqual(r.lines, ['a.mjs:8 — Critical: races / leaks']);
  assert.deepEqual(openOf(fx).map((f) => [f.severity, f.line, f.text]), [['Critical', 8, 'races / leaks']]);
});

test('identical quoted text on different lines stays two findings', () => {
  const body = Array.from({ length: 30 }, (_, i) => ([5, 25].includes(i + 1) ? '});' : `const x = ${i + 1};`)).join('\n');
  const fx = oneGroup({ toFiles: { 'a.mjs': body } });
  const r = mergedA(fx, [...quoted(5, '});', 'first'), ...quoted(25, '});', 'second')]);
  assert.deepEqual(r.lines, ['a.mjs:5 — Important: first', 'a.mjs:25 — Important: second']);
});

test('unanchored findings are never merged', () => {
  const fx = oneGroup();
  const r = mergedA(fx, [...quoted(4, 'no such line', 'one'), ...quoted(4, 'no such line', 'two'), '- a.mjs:4 — three']);
  assert.equal(r.summary.unanchored, 3);
  assert.equal(r.lines.length, 3);
  assert.equal(openOf(fx).length, 3);
});

test('minor is counted, never printed', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), minor: ['- a.mjs:2 — rename zebra', '- a.mjs:3 — tidy giraffe'] });
  const r = merge(fx, ['--reports', g1]);
  assert.deepEqual([r.summary.minor, r.summary.verdict, r.lines], [2, 'approve', []]);
  assert.doesNotMatch(r.stdout, /zebra|giraffe/);
  assert.match(fs.readFileSync(fx.out, 'utf8'), /## Minor\n\n- a\.mjs:2 — \[bug\] rename zebra/);
});

test('merged report keeps the retro shape', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), critical: importantEntry('a.mjs', 1, 'boom') });
  const r = merge(fx, ['--reports', g1]);
  const text = fs.readFileSync(fx.out, 'utf8');
  assert.equal(/^verdict:\s*(\S+)\s*$/im.exec(text)[1], r.summary.verdict);
  assert.match(text, /^## Critical$/m);
  assert.match(text, /^## Important$/m);
  assert.match(text, /^\| 1 \| grp1 \| 1 \| default \| default \| yes \|$/m);
  for (const name of ['task-1-1.g1.md', 'task-1-1.g12.md', 'task-1-1.retry.md']) assert.doesNotMatch(name, RETRO_NAME);
  assert.match(path.basename(fx.out), RETRO_NAME);
});

test('state is rewritten with head and merge-base', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), important: importantEntry('a.mjs', 3, 'wrong') });
  const r = merge(fx, ['--reports', g1]);
  assert.equal(r.status, 0, r.stderr);
  const state = JSON.parse(fs.readFileSync(fx.state, 'utf8'));
  const { head, mergeBase, to, base } = fx.manifest;
  assert.deepEqual([state.head, state.mergeBase, state.to, state.base, state.verdict, state.report], [head, mergeBase, to, base, 'fix', fx.out]);
  assert.deepEqual(state.open.map((f) => [f.severity, f.path, f.line]), [['Important', 'a.mjs', 3]]);
  assert.ok(!Number.isNaN(Date.parse(state.at)));
  assert.deepEqual(fs.readdirSync(path.dirname(fx.state)), ['branch.json']);
});

test('fallbacks are listed', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const r = merge(fx, ['--reports', g1, '--fallback', '2:model', '--fallback', '3:effort']);
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(fx.out, 'utf8');
  assert.match(text, /group 2 ran without its model/);
  assert.match(text, /group 3 ran without its effort/);
  // A fresh fixture: this one has already merged, so it could not show that the refusal writes nothing.
  const bad = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const report = reportFile(bad.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  assertMergeRefused(bad, merge(bad, ['--reports', report, '--fallback', '2:speed']), '--fallback must be <n>:model or <n>:effort, got "2:speed"', '2:speed');
});

// #1106: a wrongly skipped file is not `uncovered`, so without this key an `approve` says nothing about it.
test('merge names the generated files nobody read', () => {
  const skipped = [
    ['public/app.min.js', 'generated', 'public/app.min.js'],
    ['dist/a.js', 'generated', 'dist/'],
    ['dist/b.js', 'generated', 'dist/'],
    ['dist/cjs/c.js', 'generated', 'dist/'],
    ['pnpm-lock.yaml', 'lockfile'],
  ];
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }], skipped });
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') })]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.summary.uncovered], ['approve', []]);
  assert.deepEqual(r.summary.generated, [{ path: 'dist/', files: 3 }, { path: 'public/app.min.js', files: 1 }]);
  assert.deepEqual(Object.keys(r.summary).slice(0, 4), ['verdict', 'mode', 'uncovered', 'generated']);
  // The report still lists files, not folders.
  assert.match(fs.readFileSync(fx.out, 'utf8'), /^- dist\/cjs\/c\.js — generated$/m);
  // A manifest an older `scope` wrote has no `generatedBy`.
  const old = mergeFixture({ groups: [], skipped: [['dist/b.js', 'generated'], ['dist/a.js', 'generated']] });
  assert.deepEqual(merge(old).summary.generated, [{ path: 'dist/a.js', files: 1 }, { path: 'dist/b.js', files: 1 }]);
});

test('no groups and no reports', () => {
  const fx = mergeFixture({ groups: [], skipped: [['pnpm-lock.yaml', 'lockfile']] });
  const r = merge(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.summary.uncovered], ['approve', []]);
  const text = fs.readFileSync(fx.out, 'utf8');
  assert.match(text, /pnpm-lock\.yaml — lockfile/);
  assert.equal(JSON.parse(fs.readFileSync(fx.state, 'utf8')).verdict, 'approve');
});

test('scope --state X then merge without --state writes X', () => {
  const repo = repoWith({}, { 'x.mjs': 'x\n' });
  const state = stateFile();
  const s = scope(repo, ['--state', state]);
  assert.equal(s.status, 0, s.stderr);
  assert.equal(s.manifest.statePath, path.resolve(state));
  const dir = path.dirname(s.out);
  const g1 = reportFile(dir, 'task-1-1.g1.md', { coverage: clean('x.mjs') });
  const r = spawnSync(process.execPath, [SCRIPT, 'merge', '--manifest', s.out, '--out', path.join(dir, 'task-1-1.md'), '--reports', g1], {
    encoding: 'utf8',
    env: { ...process.env, BM_REVIEW_HOME: dir, BM_REVIEW_FILE: path.join(dir, 'review.json') },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).to, s.manifest.to);
  // With neither --state nor a recorded path (a detached HEAD), no state is written.
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }], extra: { statePath: null } });
  const none = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') })], { state: false });
  assert.equal(none.status, 0, none.stderr);
  assert.ok(!fs.existsSync(fx.state));
});

// Each refusal is asserted by its own sentence: `main` turns every throw into exit 1, so the status alone would pass on a crash.
test('merge exits 1 on bad arguments and an unreadable manifest, and writes nothing', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  assertMergeRefused(fx, merge(fx, ['--reports', path.join(fx.dir, 'oops.md')]), 'oops.md is not a group report', '--reports');
  assertMergeRefused(fx, merge(fx, ['--bogus', 'x']), 'unknown argument: --bogus', '--bogus');
  assertMergeRefused(fx, run(['merge', '--out', fx.out, '--state', fx.state]), 'merge needs --manifest', 'no --manifest');
  assertMergeRefused(fx, run(['merge', '--manifest', fx.manifestPath, '--state', fx.state]), 'merge needs --out', 'no --out');
  fs.writeFileSync(fx.manifestPath, '{nope');
  assertMergeRefused(fx, merge(fx), `--manifest: cannot read ${fx.manifestPath}`, 'unreadable');
});

// #714: merge's own input refusals. Each must stop the merge before it writes anything — a merged report, a findings file or a state file built from a
// damaged round would read as a real review. `--manifest` of the wrong shape is the twin of #589's `--previous` case above.
function assertMergeRefused(fx, r, needle, label) {
  assert.equal(r.status, 1, `${label}: ${r.stderr}`);
  assert.ok(r.stderr.includes(needle), `${label}: ${r.stderr}`);
  assert.equal(r.stdout, '', label);
  assert.ok(!fs.existsSync(fx.out), `${label}: wrote the merged report`);
  assert.ok(!fs.existsSync(`${fx.manifestPath}.findings.json`), `${label}: wrote the findings file`);
  assert.ok(!fs.existsSync(fx.state), `${label}: wrote the state file`);
}

test('a --manifest that parses but is not a scope manifest exits 1 and writes nothing', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const good = JSON.parse(fs.readFileSync(fx.manifestPath, 'utf8'));
  const report = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const shapes = [
    ['an array', []],
    ['null', null],
    ['no files', (({ files: _, ...m }) => m)(good)],
    ['groups not an array', { ...good, groups: {} }],
    ['to not a string', { ...good, to: 7 }],
    ['a group without an integer n', { ...good, groups: good.groups.map((grp) => ({ ...grp, n: '1' })) }],
    ['a group without files', { ...good, groups: good.groups.map(({ files: _, ...grp }) => grp) }],
  ];
  for (const [label, manifest] of shapes) {
    fs.writeFileSync(fx.manifestPath, JSON.stringify(manifest));
    assertMergeRefused(fx, merge(fx, ['--reports', report]), 'is not a scope manifest', label);
  }
});

test('a group report for a group the manifest does not have exits 1 and writes nothing', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const g9 = reportFile(fx.dir, 'task-1-1.g9.md', { coverage: clean('a.mjs') });
  assertMergeRefused(fx, merge(fx, ['--reports', g1, g9]), 'the manifest has no group 9', '--reports');
  assertMergeRefused(fx, merge(fx, ['--reports', g1, '--carried', g9]), 'the manifest has no group 9', '--carried');
});

test('one finding checked twice exits 1 and writes nothing', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { verdict: 'fix', coverage: ['a.mjs — findings'], important: importantEntry('a.mjs', 1, 'one') });
  // Two files whose suffixes both name F1: one beside the merged report, one in a sibling directory, so neither overwrites the other.
  const first = fx.out.replace(/\.md$/, '.check-F1.md');
  fs.writeFileSync(first, 'check: confirmed\nevidence: a.mjs:1\n');
  const other = path.join(fx.dir, 'again');
  fs.mkdirSync(other);
  const second = path.join(other, path.basename(first));
  fs.writeFileSync(second, 'check: refuted\nevidence: a.mjs:2\n');
  assertMergeRefused(fx, merge(fx, ['--reports', g1, '--checks', first, second]), 'F1 is checked twice', '--checks');
});

test('headings at any level or with trailing text still carry findings', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'], earlier: [finding('E1', 'a.mjs')] }] });
  const file = path.join(fx.dir, 'task-1-1.g1.md');
  fs.writeFileSync(file, ['verdict: fix', '', '### Coverage', '- a.mjs — findings', '', '### Critical', '- a.mjs:2 — deep one', '', '## Important (Must Fix)',
    '- a.mjs:3 — trailing text one', '', '#### MINOR', '- a.mjs:4 — small', '', '### Earlier Findings', '- E1 — resolved — done', ''].join('\n'));
  const r = merge(fx, ['--reports', file]);
  assert.deepEqual(r.lines, ['a.mjs:2 — Critical: deep one (unanchored)', 'a.mjs:3 — Important: trailing text one (unanchored)']);
  assert.deepEqual([r.summary.uncovered, r.summary.minor, r.summary.stillOpen], [[], 1, 0]);
});

test('a re-run group saying fix with no findings is noted in the merged report', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }, { files: ['b.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { verdict: 'fix', coverage: clean('b.mjs') });
  const r = merge(fx, ['--reports', g1, g2]);
  assert.equal(r.summary.verdict, 'fix');
  assert.match(fs.readFileSync(fx.out, 'utf8'), /group 2 said verdict: fix but its report has no Critical or Important finding/);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The check pass (#558): `check` names what the procedure dispatches a `backlog-finding-checker` on, and `--checks` reads what each one decided.

// A checker's file, beside the merged report: `<report>.check-F<n>.md`, first line the result, second the evidence.
function checkFile(fx, id, verdict, evidence = 'see a.mjs:1') {
  const file = fx.out.replace(/\.md$/, `.check-${id}.md`);
  fs.writeFileSync(file, `check: ${verdict}\nevidence: ${evidence}\n`);
  return file;
}
const checkPath = (fx, id) => fx.out.replace(/\.md$/, `.check-${id}.md`);
const twoImportant = (fx, extra = {}) =>
  reportFile(fx.dir, 'task-1-1.g1.md', { verdict: 'fix', coverage: ['a.mjs — findings'], important: [...importantEntry('a.mjs', 1, 'one'), ...importantEntry('a.mjs', 2, 'two')], ...extra });

test('check lists fresh code-located findings only', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'], earlier: [finding('E1', 'a.mjs')] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', {
    verdict: 'fix',
    coverage: ['a.mjs — findings'],
    critical: importantEntry('a.mjs', 1, 'boom'),
    important: ['- the plan was not kept'],
    earlier: ['E1 — open — still wrong'],
  });
  const r = merge(fx, ['--reports', g1]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.summary.check, ['F2']);
  assert.deepEqual([r.summary.checked, r.summary.refuted, r.summary.unchecked], [0, 0, 0]);
});

test('approve has an empty check list', () => {
  const fx = oneGroup();
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') })]);
  assert.deepEqual([r.summary.verdict, r.summary.check], ['approve', []]);
});

test('ids are stable across two merges', () => {
  const fx = oneGroup();
  const g1 = twoImportant(fx);
  const first = merge(fx, ['--reports', g1]);
  const bytes = fs.readFileSync(`${fx.manifestPath}.findings.json`, 'utf8');
  const second = merge(fx, ['--reports', g1]);
  assert.equal(fs.readFileSync(`${fx.manifestPath}.findings.json`, 'utf8'), bytes);
  assert.deepEqual(second.summary.check, first.summary.check);
  assert.deepEqual(first.summary.check, ['F1', 'F2']);
});

test('one refuted finding of two', () => {
  const fx = oneGroup();
  const g1 = twoImportant(fx);
  const r = merge(fx, ['--reports', g1, '--checks', checkFile(fx, 'F1', 'refuted', 'guard at a.mjs:3'), checkFile(fx, 'F2', 'confirmed')]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.summary.verdict, 'fix');
  assert.deepEqual(r.lines, ['a.mjs:2 — Important: two']);
  assert.deepEqual([r.summary.checked, r.summary.refuted, r.summary.unchecked], [2, 1, 0]);
  assert.deepEqual(openOf(fx).map((f) => f.id), ['F2']);
  const text = fs.readFileSync(fx.out, 'utf8');
  assert.match(text, /## Important\n\n- a\.mjs:2 — two\n/);
  assert.doesNotMatch(text, /## Important\n\n[^#]*a\.mjs:1 — one/);
  // A refuted finding joins the Minors as a `bug` (#531's safe-side kind for a Minor nobody tagged).
  assert.match(text, /## Minor\n\n- a\.mjs:1 — \[bug\] refuted by check: one — guard at a\.mjs:3/);
  assert.match(text, /## Checks\n\n2 checked, 1 refuted, 0 unchecked\n- F1 — refuted — guard at a\.mjs:3/);
});

test('all refuted turns fix into approve', () => {
  const fx = oneGroup();
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { verdict: 'fix', coverage: ['a.mjs — findings'], important: importantEntry('a.mjs', 1, 'one') });
  const r = merge(fx, ['--reports', g1, '--checks', checkFile(fx, 'F1', 'refuted')]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.lines, r.summary.minor], ['approve', [], 1]);
  assert.deepEqual(openOf(fx), []);
});

test('all refuted but an earlier finding still open stays fix', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'], earlier: [finding('E1', 'a.mjs')] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', {
    verdict: 'fix',
    coverage: ['a.mjs — findings'],
    important: importantEntry('a.mjs', 1, 'one'),
    earlier: ['E1 — open — still wrong'],
  });
  const r = merge(fx, ['--reports', g1, '--checks', checkFile(fx, 'F2', 'refuted')]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.lines], ['fix', ['a.mjs:1 — Important: finding E1 (earlier)']]);
});

test('emptyFix still forces fix when every finding is refuted', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }, { files: ['b.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { verdict: 'fix', coverage: clean('a.mjs') });
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { verdict: 'fix', coverage: ['b.mjs — findings'], important: importantEntry('b.mjs', 4, 'four') });
  const r = merge(fx, ['--reports', g1, g2, '--checks', checkFile(fx, 'F1', 'refuted')]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.summary.refuted, r.lines], ['fix', 1, []]);
  assert.match(fs.readFileSync(fx.out, 'utf8'), /group 1 said verdict: fix but its report has no Critical or Important finding/);
});

test('a missing or garbled check file confirms its finding', () => {
  const fx = oneGroup();
  const g1 = twoImportant(fx);
  const r = merge(fx, ['--reports', g1, '--checks', checkPath(fx, 'F1'), checkFile(fx, 'F2', 'maybe')]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.summary.verdict, 'fix');
  assert.deepEqual(r.lines, ['a.mjs:1 — Important: one', 'a.mjs:2 — Important: two']);
  assert.deepEqual([r.summary.checked, r.summary.refuted, r.summary.unchecked], [0, 0, 2]);
  assert.match(fs.readFileSync(fx.out, 'utf8'), /## Checks\n\n0 checked, 0 refuted, 2 unchecked\n/);
});

test('a badly named check file is exit 1 and writes nothing', () => {
  const fx = oneGroup();
  const g1 = twoImportant(fx);
  assert.equal(merge(fx, ['--reports', g1]).status, 0);
  const before = [fx.out, `${fx.manifestPath}.findings.json`, fx.state].map((f) => [fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs]);
  for (const bad of [path.join(fx.dir, 'x.md'), path.join(fx.dir, 'r.check-F99.md')]) {
    fs.writeFileSync(bad, 'check: refuted\nevidence: nothing\n');
    const r = merge(fx, ['--reports', g1, '--checks', bad]);
    assert.equal(r.status, 1, bad);
    assert.ok(r.stderr.includes(bad), r.stderr);
  }
  const after = [fx.out, `${fx.manifestPath}.findings.json`, fx.state].map((f) => [fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs]);
  assert.deepEqual(after, before);
});

test('no --checks leaves the report as it was and the counts at zero', () => {
  const fx = oneGroup();
  const r = merge(fx, ['--reports', twoImportant(fx)]);
  assert.deepEqual([r.summary.verdict, r.summary.check, r.summary.checked, r.summary.refuted, r.summary.unchecked], ['fix', ['F1', 'F2'], 0, 0, 0]);
  assert.deepEqual(r.lines, ['a.mjs:1 — Important: one', 'a.mjs:2 — Important: two']);
  const text = fs.readFileSync(fx.out, 'utf8');
  assert.doesNotMatch(text, /## Checks|refuted by check/);
  assert.match(text, /## Minor\n\nnone\n/);
});

test('--previous hands on only the findings the check left standing', () => {
  const numbered = Array.from({ length: 10 }, (_, i) => `const x = ${i + 1};`).join('\n');
  const repo = repoWith({}, { 'a.mjs': `${numbered}\n` });
  const s = scope(repo, ['--mode', 'full']);
  assert.equal(s.status, 0, s.stderr);
  const dir = path.dirname(s.out);
  const fx = { dir, manifestPath: s.out, out: path.join(dir, 'task-1-1.md'), state: path.join(dir, 'state', 'branch.json') };
  const g1 = twoImportant(fx);
  const r = merge(fx, ['--reports', g1, '--checks', checkFile(fx, 'F1', 'refuted'), checkFile(fx, 'F2', 'confirmed')]);
  assert.equal(r.status, 0, r.stderr);
  write(repo, 'a.mjs', `${numbered}\nconst y = 1;\n`);
  commitAll(repo, 'fix');
  const next = scope(repo, ['--previous', s.out]);
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(earlierIds(next.manifest), [['F2']]);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Risk-path clean claims (#799): a `[risk]` entry under `## Checked and clean` is listed as `C<n>`, checked like a finding, and a refuted one becomes an
// Important finding — on an approve too, which is where the replay of #798 lost a real defect.

// A `[risk]` clean claim as a reviewer writes it, quoting `const x = <line>;`. `claimed` is the line it claims, off by default so the anchor must correct it.
const riskEntry = (p, line, text, claimed = line + 1) => [`- ${p}:${claimed} — [risk] ${text}`, `  anchor: ${p} | const x = ${line};`];
const claimsOf = (fx) => JSON.parse(fs.readFileSync(`${fx.manifestPath}.claims.json`, 'utf8'));
const claimsSection = (text) => text.slice(text.indexOf('## Claims\n'), text.indexOf('## Critical'));
const oneClaim = (fx, extra = {}) => reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), checked: riskEntry('a.mjs', 5, 'empty set denies'), ...extra });
const claimCounts = (r) => [r.summary.claimsChecked, r.summary.claimsRefuted, r.summary.claimsUnchecked, r.summary.claimsOverCap];

test('risk claims are listed with their resolved lines, and untagged clean lines stay prose', () => {
  const fx = oneGroup();
  const checked = [...riskEntry('a.mjs', 5, 'empty set denies'), '- git history: 2 hunks checked, zebra',
    ...riskEntry('a.mjs', 9, 'default is deny').map((l) => l.replace('[risk]', '[RISK]'))];
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), checked })]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.summary.claims, r.summary.check, r.lines], ['approve', ['C1', 'C2'], [], []]);
  assert.deepEqual(claimCounts(r), [0, 0, 0, 0]);
  assert.deepEqual(claimsOf(fx), [
    { id: 'C1', path: 'a.mjs', line: 5, text: 'empty set denies', anchor: 'a.mjs | const x = 5;', status: 'unchecked' },
    { id: 'C2', path: 'a.mjs', line: 9, text: 'default is deny', anchor: 'a.mjs | const x = 9;', status: 'unchecked' },
  ]);
  const text = fs.readFileSync(fx.out, 'utf8');
  assert.equal(claimsSection(text), '## Claims\n\n- C1 — unchecked — a.mjs:5 — empty set denies\n- C2 — unchecked — a.mjs:9 — default is deny\n\n');
  assert.doesNotMatch(text, /zebra/);
});

test('a report past the cap of 3 risk claims lists the fourth as over cap', () => {
  const fx = oneGroup();
  const checked = [1, 2, 3, 4].flatMap((n) => riskEntry('a.mjs', n, `claim ${n}`));
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), checked })]);
  assert.deepEqual([r.summary.claims, r.summary.claimsOverCap], [['C1', 'C2', 'C3'], 1]);
  assert.deepEqual(claimsOf(fx)[3], { id: null, path: 'a.mjs', line: 4, text: 'claim 4', anchor: 'a.mjs | const x = 4;', status: 'over cap' });
  assert.match(claimsSection(fs.readFileSync(fx.out, 'utf8')), /^- — — over cap — a\.mjs:4 — claim 4$/m);
});

test('the risk-claim cap is per report, and ids follow the group number', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }, { files: ['b.mjs'] }] });
  const of = (p) => [1, 2, 3].flatMap((n) => riskEntry(p, n, `${p} ${n}`));
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), checked: of('a.mjs') });
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { coverage: clean('b.mjs'), checked: of('b.mjs') });
  // Handed over in reverse, so an id taken from the command line's order would name the wrong claim.
  const r = merge(fx, ['--reports', g2, g1]);
  assert.deepEqual([r.summary.claims, r.summary.claimsOverCap], [['C1', 'C2', 'C3', 'C4', 'C5', 'C6'], 0]);
  assert.deepEqual(claimsOf(fx).map((c) => c.text), ['a.mjs 1', 'a.mjs 2', 'a.mjs 3', 'b.mjs 1', 'b.mjs 2', 'b.mjs 3']);
});

test('a risk claim with no location and no anchor is not checkable', () => {
  const fx = oneGroup();
  const r = merge(fx, ['--reports', oneClaim(fx, { checked: ['- [risk] nothing to point at', ...riskEntry('a.mjs', 5, 'empty set denies')] })]);
  assert.deepEqual([r.summary.claims, r.summary.claimsOverCap], [['C1'], 0]);
  assert.deepEqual(claimsOf(fx).map((c) => [c.id, c.status, c.text]), [[null, 'no location', 'nothing to point at'], ['C1', 'unchecked', 'empty set denies']]);
});

test('a risk claim whose quote matches nothing is unanchored and still checkable', () => {
  const fx = oneGroup();
  const r = merge(fx, ['--reports', oneClaim(fx, { checked: ['- a.mjs:33 — [risk] empty set denies', '  anchor: a.mjs | nothing like this'] })]);
  assert.deepEqual([r.summary.claims, r.summary.unanchored], [['C1'], 0]);
  assert.deepEqual(claimsOf(fx).map((c) => [c.id, c.line, c.text]), [['C1', 33, 'empty set denies (unanchored)']]);
});

// A claim the parser drops reads as a claim that was checked, so a location it cannot read must cost the claim its location at most, never its place in the list.
test('a risk claim is listed whatever its location looks like: a path with a space, a line range, no line', () => {
  const fx = mergeFixture({ groups: [{ files: ['my file.mjs', 'b.mjs'] }] });
  const checked = [
    '- my file.mjs:6 — [risk] empty list denies', '  anchor: my file.mjs | const x = 5;',
    '- b.mjs:7-9 — [risk] default is deny',
    '- b.mjs — [risk] fallback is deny', '  anchor: b.mjs | const x = 3;',
  ];
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('my file.mjs', 'b.mjs'), checked })]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.summary.claims], ['approve', ['C1', 'C2', 'C3']]);
  assert.deepEqual(claimsOf(fx).map((c) => [c.id, c.path, c.line, c.text]), [
    ['C1', 'my file.mjs', 5, 'empty list denies'],
    ['C2', 'b.mjs', 7, 'default is deny (unanchored)'],
    ['C3', 'b.mjs', 3, 'b.mjs — fallback is deny'],
  ]);
});

test('a clean line that only mentions the risk tag stays prose', () => {
  const fx = oneGroup();
  const checked = ['- a.mjs:5 — the [risk] entries below are the three riskiest', '- no [risk] path in this group'];
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), checked })]);
  assert.deepEqual([r.summary.claims, r.summary.claimsOverCap, claimsOf(fx)], [[], 0, []]);
});

test('a carried report\'s risk claims are not listed, a retry report\'s are', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }, { files: ['b.mjs'], rerun: false }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const checked = riskEntry('b.mjs', 7, 'fallback is deny');
  const g2 = reportFile(fx.dir, 'task-1-0.g2.md', { coverage: clean('b.mjs'), checked });
  const carried = merge(fx, ['--reports', g1, '--carried', g2]);
  assert.equal(carried.status, 0, carried.stderr);
  assert.deepEqual([carried.summary.claims, claimsOf(fx)], [[], []]);
  const retry = reportFile(fx.dir, 'task-1-1.retry.md', { coverage: clean('b.mjs'), checked });
  const retried = merge(fx, ['--reports', g1, '--carried', g2, '--retry', retry]);
  assert.deepEqual([retried.summary.claims, claimsOf(fx).map((c) => c.line)], [['C1'], [7]]);
});

test('a report with no clean section has no risk claims', () => {
  const fx = oneGroup();
  const r = merge(fx, ['--reports', twoImportant(fx)]);
  assert.deepEqual(Object.fromEntries(Object.keys(NO_CLAIMS).map((k) => [k, r.summary[k]])), NO_CLAIMS);
  assert.deepEqual(claimsOf(fx), []);
  assert.equal(claimsSection(fs.readFileSync(fx.out, 'utf8')), '## Claims\n\nnone\n\n');
});

test('two merges of the same reports give the same risk claims', () => {
  const fx = oneGroup();
  const g1 = oneClaim(fx);
  const first = merge(fx, ['--reports', g1]);
  const bytes = fs.readFileSync(`${fx.manifestPath}.claims.json`, 'utf8');
  const second = merge(fx, ['--reports', g1]);
  assert.deepEqual([first.summary.claims, second.summary.claims], [['C1'], ['C1']]);
  assert.equal(fs.readFileSync(`${fx.manifestPath}.claims.json`, 'utf8'), bytes);
});

test('a refuted risk claim turns an approve into an Important finding', () => {
  const fx = oneGroup();
  const r = merge(fx, ['--reports', oneClaim(fx), '--checks', checkFile(fx, 'C1', 'refuted', 'a.mjs:6 allows when the list is []')]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.summary.verdict, 'fix');
  assert.deepEqual(claimCounts(r), [1, 1, 0, 0]);
  assert.deepEqual([r.summary.check, r.summary.checked, r.summary.refuted, r.summary.unchecked], [[], 0, 0, 0]);
  const text = 'refuted clean claim: empty set denies — a.mjs:6 allows when the list is []';
  assert.deepEqual(r.lines, [`a.mjs:5 — Important: ${text}`]);
  const open = [{ id: 'F1', severity: 'Important', path: 'a.mjs', line: 5, text, anchor: 'a.mjs | const x = 5;' }];
  assert.deepEqual(openOf(fx), open);
  assert.deepEqual(JSON.parse(fs.readFileSync(fx.state, 'utf8')).open, open);
  assert.equal(claimsOf(fx)[0].status, 'refuted');
  const report = fs.readFileSync(fx.out, 'utf8');
  assert.match(report, /## Checks\n\n0 checked, 0 refuted, 0 unchecked; claims: 1 checked, 1 refuted, 0 unchecked\n- C1 — refuted — a\.mjs:6 allows/);
  assert.match(report, /## Important\n\n- a\.mjs:5 — refuted clean claim: empty set denies/);
});

test('a confirmed risk claim holds and leaves the approve standing', () => {
  const fx = oneGroup();
  const r = merge(fx, ['--reports', oneClaim(fx), '--checks', checkFile(fx, 'C1', 'confirmed')]);
  assert.deepEqual([r.summary.verdict, r.lines, claimCounts(r)], ['approve', [], [1, 0, 0, 0]]);
  assert.equal(claimsOf(fx)[0].status, 'holds');
});

test('a missing or garbled check file leaves its risk claim standing, unchecked', () => {
  for (const file of [checkPath, (fx, id) => checkFile(fx, id, 'maybe')]) {
    const fx = oneGroup();
    const r = merge(fx, ['--reports', oneClaim(fx), '--checks', file(fx, 'C1')]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.summary.verdict, r.lines, claimCounts(r)], ['approve', [], [0, 0, 1, 0]]);
    assert.equal(claimsOf(fx)[0].status, 'unchecked');
  }
});

test('a check file for a risk claim this merge does not list, or for one listed twice, exits 1 and writes nothing', () => {
  const fx = oneGroup();
  const g1 = oneClaim(fx);
  const noClaimsFile = (label) => assert.ok(!fs.existsSync(`${fx.manifestPath}.claims.json`), `${label}: wrote the claims file`);
  const c9 = checkFile(fx, 'C9', 'refuted');
  const r = merge(fx, ['--reports', g1, '--checks', c9]);
  assertMergeRefused(fx, r, 'C9 is not a claim this merge checks', 'unknown id');
  assert.ok(r.stderr.includes(c9), r.stderr);
  noClaimsFile('unknown id');
  const c1 = checkFile(fx, 'C1', 'refuted');
  assertMergeRefused(fx, merge(fx, ['--reports', g1, '--checks', c1, c1]), 'C1 is checked twice', 'twice');
  noClaimsFile('twice');
});

test('a refuted finding beside a refuted risk claim: the finding is demoted, the claim still makes fix', () => {
  const fx = oneGroup();
  const g1 = oneClaim(fx, { verdict: 'fix', coverage: ['a.mjs — findings'], important: importantEntry('a.mjs', 1, 'one') });
  const r = merge(fx, ['--reports', g1, '--checks', checkFile(fx, 'F1', 'refuted', 'guard at a.mjs:3'), checkFile(fx, 'C1', 'refuted', 'a.mjs:6 allows')]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.summary.verdict, r.summary.check, r.summary.refuted, r.summary.claimsRefuted], ['fix', ['F1'], 1, 1]);
  assert.deepEqual(r.lines, ['a.mjs:5 — Important: refuted clean claim: empty set denies — a.mjs:6 allows']);
  assert.deepEqual(openOf(fx).map((f) => f.id), ['F2']);
  assert.deepEqual(minorOf(fx).map((f) => [f.kind, f.text]), [['bug', 'refuted by check: one — guard at a.mjs:3']]);
});

test('a refuted unfiltered-allow claim over zero resources reaches the next --previous round as an earlier Important', () => {
  const numbered = Array.from({ length: 10 }, (_, i) => `const x = ${i + 1};`).join('\n');
  const repo = repoWith({}, { 'a.mjs': `${numbered}\n` });
  const s = scope(repo, ['--mode', 'full']);
  assert.equal(s.status, 0, s.stderr);
  const dir = path.dirname(s.out);
  const fx = { dir, manifestPath: s.out, out: path.join(dir, 'task-1-1.md'), state: path.join(dir, 'state', 'branch.json') };
  const claim = 'zero resources yields calendarReadAllAllowed (0 === 0), an unfiltered allow, consistent with nothing to filter';
  const evidence = 'a.mjs:4 skips the filter for a booking of a contact in a branch with no resources, read by an app call without EVENTS READ';
  const r = merge(fx, ['--reports', oneClaim(fx, { checked: riskEntry('a.mjs', 4, claim) }), '--checks', checkFile(fx, 'C1', 'refuted', evidence)]);
  assert.equal(r.status, 0, r.stderr);
  const text = `refuted clean claim: ${claim} — ${evidence}`;
  assert.deepEqual(r.lines, [`a.mjs:4 — Important: ${text}`]);
  write(repo, 'a.mjs', `${numbered}\nconst y = 1;\n`);
  commitAll(repo, 'fix');
  const next = scope(repo, ['--previous', s.out]);
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(next.manifest.groups.flatMap((grp) => grp.earlier).map((f) => [f.id, f.severity, f.path, f.line, f.text]), [['F1', 'Important', 'a.mjs', 4, text]]);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Minor kinds and the carry (#531). A Minor carries a kind — bug, test, docs, trivial — that `merge` counts and renders per kind, and an incremental review
// and a `--previous` fix-loop round (#589) carry earlier rounds' open Minors forward through the state instead of dropping them.

const ZERO_CARRY = { minorCarried: 0, minorUntouched: 0, minorResolved: 0 };
// What a merge run without `--checks` and without a `[risk]` claim adds to the summary after the Minor counts (#558, #799).
const NO_CLAIMS = { claims: [], claimsChecked: 0, claimsRefuted: 0, claimsUnchecked: 0, claimsOverCap: 0 };
const NO_CHECKS = { check: [], checked: 0, refuted: 0, unchecked: 0, ...NO_CLAIMS };
const minorOf = (fx) => JSON.parse(fs.readFileSync(fx.state, 'utf8')).minor;
const minorSection = (text) => text.slice(text.indexOf('## Minor\n'), text.indexOf('## Earlier findings'));
const minorFinding = (id, p, kind, extra = {}) => ({ id, severity: 'Minor', path: p, line: p === null ? null : 1, kind, text: `minor ${id}`, ...extra });

test('a Minor tag sets its kind; untagged and unknown tags count as bug', () => {
  const fx = oneGroup();
  const minor = ['- a.mjs:1 — [bug] one', '- a.mjs:2 — [TEST] two', '- a.mjs:3 — [docs] three', '- a.mjs:4 — [trivial] four', '- a.mjs:5 — five',
    '- a.mjs:6 — [style] x', '- [docs] y'];
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), minor })]);
  assert.equal(r.status, 0, r.stderr);
  const byText = Object.fromEntries(minorOf(fx).map((m) => [m.text, [m.kind, m.path, m.line]]));
  assert.deepEqual(byText, {
    one: ['bug', 'a.mjs', 1],
    two: ['test', 'a.mjs', 2],
    three: ['docs', 'a.mjs', 3],
    four: ['trivial', 'a.mjs', 4],
    five: ['bug', 'a.mjs', 5],
    '[style] x': ['bug', 'a.mjs', 6],
    y: ['docs', null, null],
  });
});

test('merge counts Minors per kind on stdout and prints none of them', () => {
  const fx = oneGroup();
  const minor = ['- a.mjs:1 — [bug] b1', '- a.mjs:2 — b2', '- a.mjs:3 — [bug] b3', '- a.mjs:4 — [test] t1', '- a.mjs:5 — [test] t2', '- a.mjs:6 — [docs] d1',
    '- a.mjs:7 — [trivial] v1', '- a.mjs:8 — [trivial] v2', '- a.mjs:9 — [trivial] v3', '- a.mjs:10 — [trivial] v4'];
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), minor })]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    `${JSON.stringify({ verdict: 'approve', mode: 'full', uncovered: [], generated: [], itemChecks: 'none', unanchored: 0, stillOpen: 0, minor: 10, minorByKind: { bug: 3, test: 2, docs: 1, trivial: 4 }, ...ZERO_CARRY, ...NO_CHECKS })}\n`,
  );
});

test('the merged ## Minor is kind-tagged, kind-ordered and holds no heading', () => {
  const fx = oneGroup();
  const minor = ['- a.mjs:1 — [trivial] v', '- a.mjs:2 — [docs] d', '- a.mjs:3 — [test] t', '- a.mjs:4 — b', '- [docs] item level'];
  merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), minor })]);
  const section = minorSection(fs.readFileSync(fx.out, 'utf8'));
  assert.deepEqual(section.split('\n').filter((l) => l.startsWith('- ')), [
    '- a.mjs:4 — [bug] b',
    '- a.mjs:3 — [test] t',
    '- a.mjs:2 — [docs] d',
    '- [docs] item level',
    '- a.mjs:1 — [trivial] v',
  ]);
  assert.deepEqual(section.split('\n').slice(1).filter((l) => l.startsWith('#')), []);
});

test('an unrequested: Minor is an ordinary bug Minor to merge, its tag kept in the text', () => {
  // #568 added the tag to the reviewer's prose only: no new kind, no parser change. This pins that the grammar it rides already carries it through.
  const fx = oneGroup();
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), minor: ['- a.mjs:3 — [bug] unrequested: new --quiet flag'] })]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.summary.verdict, 'approve');
  assert.equal(r.summary.minorByKind.bug, 1);
  const lines = minorSection(fs.readFileSync(fx.out, 'utf8')).split('\n').filter((l) => l.startsWith('- '));
  assert.deepEqual(lines, ['- a.mjs:3 — [bug] unrequested: new --quiet flag']);
});

test('no Minor of any kind, fresh or earlier and open, makes fix', () => {
  // M1 sits on a line no fresh Minor names: a fresh one at an open earlier Minor's `path:line` is that Minor re-found, and merges into it (#589).
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'], earlier: [minorFinding('M1', 'a.mjs', 'bug', { line: 9 })] }] });
  const minor = ['- a.mjs:1 — [bug] b', '- a.mjs:2 — [test] t', '- a.mjs:3 — [docs] d', '- a.mjs:4 — [trivial] v'];
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), minor, earlier: ['M1 — open — still there'] })]);
  assert.deepEqual([r.summary.verdict, r.summary.stillOpen, r.summary.minor, r.lines], ['approve', 0, 5, []]);
  assert.deepEqual(openOf(fx), []);
});

test('merge writes open Minors to the state with M ids in render order; Critical/Important stay in open', () => {
  const fx = oneGroup();
  const minor = ['- a.mjs:1 — [trivial] v', '- a.mjs:2 — [docs] d', '- a.mjs:3 — b'];
  merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs'), important: importantEntry('a.mjs', 9, 'imp'), minor })]);
  const state = JSON.parse(fs.readFileSync(fx.state, 'utf8'));
  assert.deepEqual(state.minor.map((m) => [m.id, m.severity, m.kind, m.text]), [
    ['M1', 'Minor', 'bug', 'b'],
    ['M2', 'Minor', 'docs', 'd'],
    ['M3', 'Minor', 'trivial', 'v'],
  ]);
  assert.deepEqual(state.open.map((f) => f.severity), ['Important']);
});

test('a state without minor is incremental with nothing carried; a damaged minor is full', () => {
  const { repo, state, first } = reviewed();
  write(repo, 'y.mjs', 'y\n');
  commitAll(repo, 'second');
  const old = scope(repo, ['--state', state]);
  assert.equal(old.status, 0, old.stderr);
  assert.deepEqual([old.manifest.mode, old.manifest.carriedMinor, old.manifest.droppedMinor], ['incremental', [], []]);
  writeJson(state, stateFrom(first.manifest, { minor: 'x' }));
  const bad = scope(repo, ['--state', state]);
  assert.equal(bad.status, 0, bad.stderr);
  assert.equal(bad.manifest.mode, 'full');
  assert.equal(bad.stderr, FULL_REASON('no earlier review'));
});

test('scope hands a carried Minor to the group owning its changed file, and carries the rest', () => {
  const item = 'backlog/open/task-1.md';
  const { repo, state, first } = reviewed({ 'x.mjs': 'x\n', 'gone.mjs': 'gone\n', 'ren.mjs': lines(20, 'ren'), 'c/f01.mjs': 'old\n', [item]: '# item\n' });
  const minor = [
    minorFinding('M1', 'c/f01.mjs', 'test'),
    minorFinding('M2', 'x.mjs', 'docs'),
    minorFinding('M3', null, 'bug'),
    minorFinding('M4', 'ren.mjs', 'trivial', { line: 7 }),
    minorFinding('M5', 'gone.mjs', 'bug'),
  ];
  writeJson(state, stateFrom(first.manifest, { minor }));
  for (const [rel, content] of Object.entries({ ...many('a', 6, 1), 'b/one.mjs': 'one\n', ...many('c', 6, 1), [item]: '# item, edited\n' })) {
    write(repo, rel, content);
  }
  fs.rmSync(path.join(repo, 'gone.mjs'));
  fs.renameSync(path.join(repo, 'ren.mjs'), path.join(repo, 'c/ren.mjs'));
  commitAll(repo, 'second');
  const r = scope(repo, ['--state', state, '--item', item]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.manifest.mode, 'incremental');
  assert.deepEqual(r.manifest.groups.map((grp) => grp.label), ['a/', 'c/']);
  assert.deepEqual(earlierIds(r.manifest), [[], ['M1', 'M4']]);
  assert.deepEqual(r.manifest.groups[1].earlier[0], minor[0]);
  assert.deepEqual(r.manifest.groups[1].earlier[1], { ...minor[3], path: 'c/ren.mjs' });
  assert.deepEqual(r.manifest.carriedMinor.map((m) => m.id), ['M2', 'M3']);
  assert.deepEqual(r.manifest.droppedMinor.map((m) => m.id), ['M5']);
  assert.equal(r.stdout, `${JSON.stringify({ mode: 'incremental', files: r.manifest.files.length, review: 14, skip: 2, groups: 2 })}\n`);

  // Only a lockfile changed, no item, nothing Critical/Important open: a carried Minor creates no group 1.
  const lock = reviewed({ 'x.mjs': 'x\n' });
  writeJson(lock.state, stateFrom(lock.first.manifest, { minor: [minorFinding('M1', 'x.mjs', 'bug')] }));
  write(lock.repo, 'pnpm-lock.yaml', 'lock\n');
  commitAll(lock.repo, 'lock');
  const only = scope(lock.repo, ['--state', lock.state]);
  assert.equal(only.status, 0, only.stderr);
  assert.deepEqual([only.manifest.groups, only.manifest.carriedMinor.map((m) => m.id)], [[], ['M1']]);
  assert.equal(only.stdout, `${JSON.stringify({ mode: 'incremental', files: 1, review: 0, skip: 1, groups: 0 })}\n`);
});

const noMinor = (m) => m.groups.flatMap((grp) => grp.earlier).filter((f) => f.severity === 'Minor');

test('a full review and a fallback to full carry no Minors', () => {
  const { repo, state, first } = reviewed({ 'x.mjs': 'x\n', 'y.mjs': 'y\n' });
  writeJson(state, stateFrom(first.manifest, { minor: [minorFinding('M1', 'x.mjs', 'bug'), minorFinding('M2', 'y.mjs', 'docs')] }));
  write(repo, 'x.mjs', 'x changed\n');
  commitAll(repo, 'second');
  const full = scope(repo, ['--state', state, '--mode', 'full']);
  assert.deepEqual([full.manifest.mode, full.manifest.carriedMinor, full.manifest.droppedMinor, noMinor(full.manifest)], ['full', [], [], []]);
  writeJson(state, stateFrom(first.manifest, { base: 'develop', minor: [minorFinding('M1', 'x.mjs', 'bug'), minorFinding('M2', 'y.mjs', 'docs')] }));
  const fallback = scope(repo, ['--state', state]);
  assert.deepEqual([fallback.manifest.mode, fallback.manifest.carriedMinor, noMinor(fallback.manifest)], ['full', [], []]);
});

// #589: a fix-loop round used to carry nothing, so the state its merge wrote held only that round's fresh Minors and every earlier one was gone for good.
// The branch's state after the previous round holds exactly that round's open Minors; `--previous` splits them by what the fix commit did to their file.
// `gone.mjs` is new on the branch, so its deletion leaves no trace in the full diff — only the increment since the previous snapshot shows it.
function previousWithMinors() {
  const { repo, state, first } = reviewed({ 'x.mjs': 'x\n', 'y.mjs': 'y\n', 'gone.mjs': 'gone\n' });
  const minor = [
    minorFinding('M1', 'x.mjs', 'bug'),
    minorFinding('M2', 'y.mjs', 'docs'),
    minorFinding('M3', 'gone.mjs', 'test'),
    minorFinding('M4', null, 'trivial'),
  ];
  writeJson(state, stateFrom(first.manifest, { minor }));
  writeJson(`${first.out}.findings.json`, []);
  write(repo, 'x.mjs', 'x fixed\n');
  fs.rmSync(path.join(repo, 'gone.mjs'));
  commitAll(repo, 'fix');
  return { repo, state, first, minor };
}

test('--previous carries the open Minors the previous round left: re-checked where the fix touched them, dropped where it deleted them', () => {
  const { repo, state, first, minor } = previousWithMinors();
  const r = scope(repo, ['--state', state, '--previous', first.out]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(earlierIds(r.manifest), [['M1']]);
  assert.deepEqual(r.manifest.carriedMinor.map((m) => m.id), ['M2', 'M4']);
  assert.deepEqual(r.manifest.droppedMinor.map((m) => m.id), ['M3']);

  // A state that is not the previous round's — another snapshot recorded there — says nothing about this loop's Minors, so nothing is carried from it;
  // the fallback is the previous manifest's own record (#720), and this one, from a fresh full scope, recorded no Minor at all.
  writeJson(state, stateFrom(first.manifest, { to: 'f'.repeat(40), minor }));
  const other = scope(repo, ['--state', state, '--previous', first.out]);
  assert.equal(other.status, 0, other.stderr);
  assert.deepEqual([other.manifest.carriedMinor, other.manifest.droppedMinor, noMinor(other.manifest)], [[], [], []]);
});

test('the state a --previous round writes still holds the earlier open Minors, once each', () => {
  const { repo, state, first } = previousWithMinors();
  const r = scope(repo, ['--state', state, '--previous', first.out]);
  assert.equal(r.status, 0, r.stderr);
  const dir = path.dirname(r.out);
  const fx = { dir, manifestPath: r.out, out: path.join(dir, 'task-1-2.md'), state };
  // The reviewer re-reads group 1's whole files, so it re-reports M1 and M2 at their own lines beside one Minor that really is new.
  const g1 = reportFile(dir, 'task-1-2.g1.md', {
    coverage: clean('x.mjs', 'y.mjs'),
    minor: ['- x.mjs:1 — [bug] M1 again', '- y.mjs:1 — [docs] M2 again', '- y.mjs:2 — [bug] new'],
    earlier: ['M1 — open — still there'],
  });
  const m = merge(fx, ['--reports', g1]);
  assert.equal(m.status, 0, m.stderr);
  assert.deepEqual(minorOf(fx).map((f) => f.id).sort(), ['M1', 'M2', 'M4', 'M5']);
  assert.deepEqual([m.summary.minor, m.summary.minorCarried, m.summary.minorUntouched, m.summary.minorResolved], [4, 3, 2, 1]);
});

// #720: a previous round whose `merge` was incomplete wrote no state, so the branch's state is still the round before it and its `to` does not match.
// The earlier Minors that round was handed are still recorded in its own manifest — `carriedMinor` and the Minor entries of its groups' `earlier` — and
// are carried from there instead of being lost when the next complete merge rewrites the state.
function previousIncomplete() {
  const { repo, state, first } = reviewed({ 'x.mjs': 'x\n', 'y.mjs': 'y\n', 'gone.mjs': 'gone\n' });
  const f1 = finding('F1', 'x.mjs');
  const manifest = JSON.parse(fs.readFileSync(first.out, 'utf8'));
  manifest.carriedMinor = [minorFinding('M2', 'y.mjs', 'docs'), minorFinding('M4', null, 'trivial'), minorFinding('M3', 'gone.mjs', 'test')];
  manifest.groups[0].earlier = [minorFinding('M1', 'x.mjs', 'bug'), f1];
  writeJson(first.out, manifest);
  writeJson(`${first.out}.findings.json`, [f1]);
  // The state is an older round's: another snapshot, and Minors this loop never saw.
  writeJson(state, stateFrom(first.manifest, { to: 'f'.repeat(40), minor: [minorFinding('M9', 'y.mjs', 'bug')] }));
  write(repo, 'x.mjs', 'x fixed\n');
  fs.rmSync(path.join(repo, 'gone.mjs'));
  commitAll(repo, 'fix');
  return { repo, state, first };
}

test('--previous with a state from another round carries the earlier Minors the previous manifest recorded', () => {
  const { repo, state, first } = previousIncomplete();
  const r = scope(repo, ['--state', state, '--previous', first.out]);
  assert.equal(r.status, 0, r.stderr);
  // F1 reaches group 1 through the previous findings, as before; M1 joins it because the fix touched x.mjs; the Important F1 is not read as a Minor.
  assert.deepEqual(earlierIds(r.manifest), [['F1', 'M1']]);
  assert.deepEqual(r.manifest.carriedMinor.map((m) => m.id), ['M2', 'M4']);
  assert.deepEqual(r.manifest.droppedMinor.map((m) => m.id), ['M3']);
  assert.equal(r.manifest.groups[0].earlier.filter((f) => f.id === 'F1').length, 1);
});

test('a complete merge after that fallback writes the carried earlier Minors and the fresh one to the state, once each', () => {
  const { repo, state, first } = previousIncomplete();
  const r = scope(repo, ['--state', state, '--previous', first.out]);
  assert.equal(r.status, 0, r.stderr);
  const dir = path.dirname(r.out);
  const fx = { dir, manifestPath: r.out, out: path.join(dir, 'task-1-3.md'), state };
  const g1 = reportFile(dir, 'task-1-3.g1.md', {
    coverage: clean('x.mjs', 'y.mjs'),
    minor: ['- x.mjs:1 — [bug] M1 again', '- y.mjs:1 — [docs] M2 again', '- y.mjs:2 — [bug] new'],
    earlier: ['F1 — resolved — fixed', 'M1 — open — still there'],
  });
  const m = merge(fx, ['--reports', g1]);
  assert.equal(m.status, 0, m.stderr);
  const ids = minorOf(fx).map((f) => f.id);
  assert.deepEqual([...ids].sort(), ['M1', 'M2', 'M4', 'M5']);
  assert.equal(new Set(ids).size, ids.length);
});

test('merge folds carried and re-checked earlier Minors in with the fresh ones', () => {
  const carriedMinor = [minorFinding('M2', 'b.mjs', 'bug'), minorFinding('M5', 'b.mjs', 'docs'), minorFinding('M9', null, 'bug')];
  const earlier = [minorFinding('M3', 'a.mjs', 'test'), minorFinding('M4', 'a.mjs', 'bug'), minorFinding('M6', 'a.mjs', 'test')];
  const run = (extra) => {
    const fx = mergeFixture({ groups: [{ files: ['a.mjs'], earlier }], extra: { carriedMinor, droppedMinor: [], ...extra } });
    const g1 = reportFile(fx.dir, 'task-1-1.g1.md', {
      coverage: clean('a.mjs'),
      minor: ['- a.mjs:5 — [bug] fresh bug', '- a.mjs:6 — [docs] fresh docs'],
      earlier: ['M3 — resolved — tested now', 'M4 — open — still latent'],
    });
    return { fx, ...merge(fx, ['--reports', g1]) };
  };
  const r = run({});
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.summary, {
    verdict: 'approve', mode: 'full', uncovered: [], generated: [], itemChecks: 'none', unanchored: 0, stillOpen: 0, minor: 7,
    minorByKind: { bug: 4, test: 1, docs: 2, trivial: 0 }, minorCarried: 5, minorUntouched: 3, minorResolved: 1, ...NO_CHECKS,
  });
  assert.deepEqual(r.lines, []);
  const text = fs.readFileSync(r.fx.out, 'utf8');
  const entries = minorSection(text).split('\n').filter((l) => l.startsWith('- '));
  assert.equal(entries.length, 7);
  assert.equal(entries.filter((l) => l.endsWith(' (earlier)')).length, 5);
  const ids = minorOf(r.fx).map((m) => m.id);
  assert.deepEqual([ids.length, ids.includes('M3'), ids.filter((id) => !['M2', 'M4', 'M5', 'M6', 'M9'].includes(id)).sort()], [7, false, ['M10', 'M11']]);
  const earlierSection = text.slice(text.indexOf('## Earlier findings'));
  assert.match(earlierSection, /^- M3 — resolved — /m);
  assert.match(earlierSection, /^- M4 — open — /m);
  assert.match(earlierSection, /^- M6 — open — /m);
  assert.doesNotMatch(earlierSection, /M2|M5|M9/);

  const dropped = run({ droppedMinor: [minorFinding('M7', 'gone.mjs', 'bug'), minorFinding('M8', 'gone.mjs', 'test')] });
  assert.deepEqual([dropped.summary.minor, dropped.summary.minorCarried, dropped.summary.minorResolved], [7, 5, 3]);
  const droppedIds = minorOf(dropped.fx).map((m) => m.id);
  assert.deepEqual([droppedIds.includes('M7'), droppedIds.includes('M8'), droppedIds.filter((id) => /^M1\d$/.test(id)).sort()], [false, false, ['M10', 'M11']]);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The item checks (#868). Only group 1 — or the one retry, when it was dispatched with them — judges the change against the item, so a manifest with an item
// whose item checks nobody did is an incomplete review, exactly as one with an unread file is.

const ITEM = { item: 'backlog/open/bug-1.md' };
const STATE_BEFORE = 'previous state bytes';
function withState(fx) {
  fs.mkdirSync(path.dirname(fx.state), { recursive: true });
  fs.writeFileSync(fx.state, STATE_BEFORE);
  return fx;
}
const coverageSection = (fx) => {
  const text = fs.readFileSync(fx.out, 'utf8');
  return text.slice(text.indexOf('## Coverage\n'), text.indexOf('## Claims'));
};
const NOBODY_CHECKED = /nobody checked this change against the item/;
// The merge ended incomplete for the item checks alone: every file is covered, the branch's state is untouched, and the merged report says what is missing.
function assertItemChecksMissing(fx, r, label) {
  assert.equal(r.status, 0, `${label}: ${r.stderr}`);
  assert.deepEqual([r.summary.verdict, r.summary.itemChecks, r.summary.uncovered], ['incomplete', 'missing', []], label);
  assert.equal(fs.readFileSync(fx.state, 'utf8'), STATE_BEFORE, `${label}: wrote the state`);
  assert.match(coverageSection(fx), NOBODY_CHECKED, label);
}
function assertItemChecksDone(fx, r, label) {
  assert.equal(r.status, 0, `${label}: ${r.stderr}`);
  assert.deepEqual([r.summary.verdict, r.summary.itemChecks, r.summary.uncovered], ['approve', 'done', []], label);
  assert.equal(JSON.parse(fs.readFileSync(fx.state, 'utf8')).verdict, 'approve', label);
  assert.doesNotMatch(coverageSection(fx), NOBODY_CHECKED, label);
}
const twoGroups = () => withState(mergeFixture({ groups: [{ files: ['a.mjs'] }, { files: ['b.mjs'] }], extra: ITEM }));

test('the only reviewer of an item-only group 1 wrote no report: incomplete, no state', () => {
  const fx = withState(mergeFixture({ groups: [{ files: [] }], skipped: [['gone.mjs', 'deleted']], extra: ITEM }));
  assertItemChecksMissing(fx, merge(fx, ['--reports', path.join(fx.dir, 'task-1-1.g1.md')]), 'no report');
});

test('an item-only group 1 whose report exists did the item checks', () => {
  const fx = withState(mergeFixture({ groups: [{ files: [] }], skipped: [['gone.mjs', 'deleted']], extra: ITEM }));
  assertItemChecksDone(fx, merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g1.md')]), 'report');
});

test('group 1 died and the retry covered its files without the item checks: incomplete', () => {
  const fx = twoGroups();
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { coverage: clean('b.mjs') });
  const retry = reportFile(fx.dir, 'task-1-1.retry.md', { coverage: clean('a.mjs') });
  assertItemChecksMissing(fx, merge(fx, ['--reports', path.join(fx.dir, 'task-1-1.g1.md'), g2, '--retry', retry]), 'no flag');
});

test('group 1 died and the retry did the item checks: approve, and the state is written', () => {
  const fx = twoGroups();
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { coverage: clean('b.mjs') });
  const retry = reportFile(fx.dir, 'task-1-1.retry.md', { coverage: clean('a.mjs') });
  assertItemChecksDone(fx, merge(fx, ['--reports', path.join(fx.dir, 'task-1-1.g1.md'), g2, '--retry', retry, '--retry-item-checks']), 'flag');
});

test('--retry-item-checks counts only with a retry report that exists and has a readable verdict', () => {
  const g1Gone = (fx) => path.join(fx.dir, 'task-1-1.g1.md');
  const missing = withState(mergeFixture({ groups: [{ files: [] }], extra: ITEM }));
  assertItemChecksMissing(missing, merge(missing, ['--reports', g1Gone(missing), '--retry', path.join(missing.dir, 'task-1-1.retry.md'), '--retry-item-checks']), 'no retry report');
  const cut = withState(mergeFixture({ groups: [{ files: ['a.mjs'] }], extra: ITEM }));
  const retry = path.join(cut.dir, 'task-1-1.retry.md');
  fs.writeFileSync(retry, '## Coverage\n- a.mjs — clean\n');
  assertItemChecksMissing(cut, merge(cut, ['--reports', g1Gone(cut), '--retry', retry, '--retry-item-checks']), 'retry without a verdict');
});

test("group 1's report with its coverage but no readable verdict did not do the item checks", () => {
  for (const [label, verdictLine] of [['no verdict line', ''], ['the template, unfilled', 'verdict: approve|fix\n']]) {
    const fx = withState(mergeFixture({ groups: [{ files: ['a.mjs'] }], extra: ITEM }));
    const g1 = path.join(fx.dir, 'task-1-1.g1.md');
    fs.writeFileSync(g1, `${verdictLine}## Coverage\n- a.mjs — clean\n`);
    assertItemChecksMissing(fx, merge(fx, ['--reports', g1]), label);
  }
});

test("another group's report never stands in for the item checks", () => {
  const fx = withState(mergeFixture({ groups: [{ files: [] }, { files: ['b.mjs'] }], extra: ITEM }));
  assertItemChecksMissing(fx, merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g2.md', { coverage: clean('b.mjs') })]), 'group 2 only');
});

test('a --previous round with group 1 only as --carried has no item checks: the item is judged against the whole change', () => {
  const fx = twoGroups();
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { coverage: clean('b.mjs') });
  assertItemChecksMissing(fx, merge(fx, ['--reports', g2, '--carried', g1]), 'carried');
});

test('missing item checks make a fix incomplete too, its findings still printed', () => {
  const fx = twoGroups();
  const g2 = reportFile(fx.dir, 'task-1-1.g2.md', { verdict: 'fix', coverage: clean('b.mjs'), important: importantEntry('b.mjs', 9, 'bad thing') });
  const retry = reportFile(fx.dir, 'task-1-1.retry.md', { coverage: clean('a.mjs') });
  const r = merge(fx, ['--reports', g2, '--retry', retry]);
  assertItemChecksMissing(fx, r, 'fix');
  assert.deepEqual(r.lines, ['b.mjs:9 — Important: bad thing']);
});

test('uncovered files and missing item checks are both named in the merged report', () => {
  const fx = twoGroups();
  const r = merge(fx, ['--reports', reportFile(fx.dir, 'task-1-1.g2.md', { coverage: clean('b.mjs') })]);
  assert.deepEqual([r.summary.verdict, r.summary.itemChecks, r.summary.uncovered], ['incomplete', 'missing', ['a.mjs']]);
  assert.match(coverageSection(fx), /1 of 2 files not covered:\n- a\.mjs/);
  assert.match(coverageSection(fx), NOBODY_CHECKED);
});

test('no item: a dead group 1 whose files the retry covered still approves', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const retry = reportFile(fx.dir, 'task-1-1.retry.md', { coverage: clean('a.mjs') });
  const r = merge(fx, ['--reports', path.join(fx.dir, 'task-1-1.g1.md'), '--retry', retry]);
  assert.deepEqual([r.summary.verdict, r.summary.itemChecks], ['approve', 'none']);
  assert.doesNotMatch(coverageSection(fx), NOBODY_CHECKED);
});

test('--retry-item-checks without --retry, or with a value, exits 1 and writes nothing', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }], extra: ITEM });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { coverage: clean('a.mjs') });
  const retry = reportFile(fx.dir, 'task-1-1.retry.md', { coverage: clean('a.mjs') });
  assertMergeRefused(fx, merge(fx, ['--reports', g1, '--retry-item-checks']), '--retry-item-checks needs --retry', 'no --retry');
  assertMergeRefused(fx, merge(fx, ['--reports', g1, '--retry', retry, '--retry-item-checks=yes']), '--retry-item-checks takes no value', 'a value');
});

// The tool cannot tell a retry that was sent the item checks from one that was not; the procedure's caller says so with the flag. A §4 that stopped naming
// any of the three would make every such review end incomplete with nobody told why.
test('procedure.md retries the item checks by the key and the flag merge knows', () => {
  const text = fs.readFileSync(fileURLToPath(new URL('../references/procedure.md', import.meta.url)), 'utf8');
  const section = (from, to) => text.slice(text.indexOf(from), text.indexOf(to));
  assert.ok(section('## 3. Merge', '## 4. ').includes('"itemChecks"'), '§3 no longer lists the itemChecks key');
  const retry = section('## 4. ', '## 4b');
  for (const needle of ['`itemChecks` is `missing`', 'item checks: yes', '--retry-item-checks']) assert.ok(retry.includes(needle), `§4 lost: ${needle}`);
});

// Twin parity: the closed lists, the range and the defaults here must equal `shared/agent.ts`, which the board validates against. Read as TEXT — a skill's
// test imports nothing from `shared/` — and the same guard `tick-lib.test.mjs` runs on `deriveGroomed`.
test('review.mjs agrees with shared/agent.ts on the lists, the range and the defaults', () => {
  const shared = fs.readFileSync(fileURLToPath(new URL('../../../shared/agent.ts', import.meta.url)), 'utf8');
  const list = (name) => JSON.parse(new RegExp(`export const ${name} = (\\[[^\\]]*\\])`).exec(shared)[1].replaceAll("'", '"'));
  const num = (name) => Number(new RegExp(`export const ${name} = (\\d+);`).exec(shared)[1]);
  const defaults = new Function(`return ${/export const DEFAULT_REVIEW_CONFIG: ReviewConfig = (\{[\s\S]*?\n\});/.exec(shared)[1]}`)();
  const source = fs.readFileSync(SCRIPT, 'utf8');
  const mjsList = (name) => JSON.parse(new RegExp(`const ${name} = (\\[[^\\]]*\\])`).exec(source)[1].replaceAll("'", '"'));
  const mjsNum = (name) => Number(new RegExp(`const ${name} = (\\d+);`).exec(source)[1]);

  assert.deepEqual(mjsList('MODELS'), list('REVIEW_MODELS'));
  assert.deepEqual(mjsList('EFFORTS'), list('REVIEW_EFFORTS'));
  assert.equal(mjsNum('SMALL_MAX_LINES_MIN'), num('REVIEW_SMALL_MAX_LINES_MIN'));
  assert.equal(mjsNum('SMALL_MAX_LINES_MAX'), num('REVIEW_SMALL_MAX_LINES_MAX'));
  assert.equal(mjsNum('MAX_GROUPS_MIN'), num('REVIEW_MAX_GROUPS_MIN'));
  assert.equal(mjsNum('MAX_GROUPS_MAX'), num('REVIEW_MAX_GROUPS_MAX'));
  assert.deepEqual(defaults, DEFAULTS);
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
 *  kills the sleep itself and no orphan outlives the case. `action` is what the shim does there instead of hanging. */
function hangingGit(dir, pattern, action = 'exec sleep 30') {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = fs.mkdtempSync(path.join(dir, 'hanging-git-'));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${pattern}"*) ${action};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, BM_SPAWN_TIMEOUT_MS: '2000', BM_WORKTREE_TIMEOUT_MS: '2000' };
}

// Each of these is a call whose own failure MEANS something — a detached HEAD, a rewritten history, a snapshot gone, no branch of the base's name, no merge
// base — so a git that never answered would pick a review mode or a wrong base, or blame the branch, on no evidence.
for (const [pattern, wrong] of [
  ['symbolic-ref', /./],
  ['--is-ancestor', /history rewritten/],
  ['cat-file', /snapshot gone/],
  ['show-ref', /no merge base/],
  ['merge-base refs/heads/main', /no merge base/],
]) {
  test(`scope fails by name when \`git ${pattern}\` hangs, instead of reading it as an answer`, () => {
    const { repo, state } = reviewed();
    const out = path.join(path.dirname(state), 'manifest.json');
    // The state path is given except where finding it is the case: only then does `scope` ask which branch it is on.
    const stateArgs = pattern === 'symbolic-ref' ? [] : ['--state', state];
    const env = { ...hangingGit(root, pattern), BM_REVIEW_HOME: path.dirname(state), BM_REVIEW_FILE: path.join(path.dirname(state), 'none.json') };
    const r = spawnSync(process.execPath, [SCRIPT, 'scope', '--tree', repo, '--base', 'main', '--out', out, ...stateArgs], { encoding: 'utf8', env });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /^git .* did not finish within 2 s\n$/);
    if (pattern !== 'symbolic-ref') assert.doesNotMatch(r.stderr, wrong);
    assert.equal(fs.existsSync(out), false, 'no manifest on a scope that could not read the branch');
  });

  // What the OOM killer leaves: a null status, no spawn error and an empty stderr, which is also how git says a quiet "no".
  test(`scope fails by name when \`git ${pattern}\` is killed, instead of reading it as an answer`, () => {
    const { repo, state } = reviewed();
    const out = path.join(path.dirname(state), 'manifest.json');
    const stateArgs = pattern === 'symbolic-ref' ? [] : ['--state', state];
    const home = path.dirname(state);
    const env = { ...hangingGit(root, pattern, 'kill -KILL $$'), BM_REVIEW_HOME: home, BM_REVIEW_FILE: path.join(home, 'none.json') };
    const r = spawnSync(process.execPath, [SCRIPT, 'scope', '--tree', repo, '--base', 'main', '--out', out, ...stateArgs], { encoding: 'utf8', env });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /^git [a-z-]+ gave no answer: it was ended by SIGKILL\n$/);
    assert.equal(fs.existsSync(out), false, 'no manifest on a scope that could not read the branch');
  });
}

test('scope fails by name when `git merge-base` cannot be started, instead of reporting no merge base', () => {
  const { repo, state } = reviewed();
  const out = path.join(path.dirname(state), 'manifest.json');
  // The shim answers the call just before `merge-base` and then removes itself. It is the only `git` on this PATH, so the next one cannot start.
  const sh = (name) => spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
  const bin = fs.mkdtempSync(path.join(root, 'vanishing-git-'));
  const real = sh('git');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"show-ref"*) "${sh('rm')}" "$0";; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: bin, BM_REVIEW_HOME: path.dirname(state), BM_REVIEW_FILE: path.join(path.dirname(state), 'none.json') };
  const r = spawnSync(process.execPath, [SCRIPT, 'scope', '--tree', repo, '--base', 'main', '--out', out, '--state', state], { encoding: 'utf8', env });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /^git merge-base gave no answer: spawnSync git ENOENT\n$/);
  assert.equal(fs.existsSync(out), false);
});

test('merge fails by name when `git show` hangs, instead of marking the finding unanchored', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { verdict: 'fix', coverage: ['a.mjs — findings'], important: importantEntry('a.mjs', 4, 'bad') });
  const env = { ...hangingGit(root, ' show '), BM_REVIEW_HOME: fx.dir, BM_REVIEW_FILE: path.join(fx.dir, 'review.json') };
  const r = spawnSync(process.execPath, [SCRIPT, 'merge', '--manifest', fx.manifestPath, '--out', fx.out, '--reports', g1], { encoding: 'utf8', env });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /^git .*show .* did not finish within 2 s\n$/);
  assert.equal(fs.existsSync(fx.out), false);
});

test('merge fails by name when `git show` is killed, instead of marking the finding unanchored', () => {
  const fx = mergeFixture({ groups: [{ files: ['a.mjs'] }] });
  const g1 = reportFile(fx.dir, 'task-1-1.g1.md', { verdict: 'fix', coverage: ['a.mjs — findings'], important: importantEntry('a.mjs', 4, 'bad') });
  const env = { ...hangingGit(root, ' show ', 'kill -KILL $$'), BM_REVIEW_HOME: fx.dir, BM_REVIEW_FILE: path.join(fx.dir, 'review.json') };
  const r = spawnSync(process.execPath, [SCRIPT, 'merge', '--manifest', fx.manifestPath, '--out', fx.out, '--reports', g1], { encoding: 'utf8', env });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /^git show gave no answer: it was ended by SIGKILL\n$/);
  assert.equal(fs.existsSync(fx.out), false);
});
