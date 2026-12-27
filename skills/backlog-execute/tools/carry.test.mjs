// Cases for `carry.mjs`: the real CLI in a child process, against throwaway repositories with a bare `origin`. Every fixture holds at least two items, so an
// answer that forgot to scope itself to one of them is wrong here. `inspect` and `apply` go through `watched`, which compares the parked worktree's status,
// index bytes, branch tip and the local base before and after: the tool's one promise to the person whose work it reads.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { idsNamedIn, runBounded } from './carry.mjs';

const SCRIPT = fileURLToPath(new URL('./carry.mjs', import.meta.url));
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carry-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  // Commit, merge and fetch each start a maintenance process otherwise, which in a repository this small is most of what they cost.
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'maintenance.auto',
  GIT_CONFIG_VALUE_0: 'false'
};

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...ENV, GIT_OPTIONAL_LOCKS: '0' } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trimEnd();
}

const lines = (text) => text.split('\n').filter(Boolean);
const TEN = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
/** The ten-line file every conflict case edits, with one line replaced. */
const withLine = (n, text) => `${TEN.map((line, i) => (i + 1 === n ? text : line)).join('\n')}\n`;

let made = 0;
let template = null;
/** A main checkout on `main` with a bare origin, and an empty orchestrator home. Built once and copied, so a case pays only for the history it adds. */
function fixture() {
  template ??= buildTemplate();
  const dir = path.join(TMP, `fx-${(made += 1)}`);
  fs.cpSync(template, dir, { recursive: true });
  const fx = { dir, repo: path.join(dir, 'repo'), home: path.join(dir, 'home'), origin: path.join(dir, 'origin.git') };
  git(fx.repo, 'remote', 'set-url', 'origin', fx.origin);
  return fx;
}

function buildTemplate() {
  const dir = path.join(TMP, 'template');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', path.join(dir, 'origin.git'));
  commit(repo, 'first', {
    '.gitignore': '.worktrees\nnode_modules\n.env\n',
    'shared.txt': withLine(0, ''),
    'gone.txt': 'old\n',
    'one.txt': '1\n',
    'two.txt': '2\n',
    'three.txt': '3\n'
  });
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

function write(cwd, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
}

/** Write the files and commit them all. */
function commit(cwd, message, files = {}) {
  write(cwd, files);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
}

/** A worktree on a new `backlog/<id>` cut from `base`, as `orchestrate.mjs worktree` makes one. */
function cutItem(fx, id, base) {
  const tree = path.join(fx.repo, '.worktrees', id);
  git(fx.repo, 'worktree', 'add', '-q', '--no-track', '-b', `backlog/${id}`, tree, base);
  return tree;
}

/** A second item's work, merged into `branch` the way a run merges one. */
function mergeItem(fx, id, branch, files) {
  const tree = cutItem(fx, id, branch);
  commit(tree, `feat: work of ${id}\n\nItem: #${id}`, files);
  mergeInto(fx, branch, `backlog/${id}`);
}

/** A `--no-ff` merge made without a working tree, so no checkout of `branch` is needed. */
function mergeInto(fx, branch, from) {
  const tree = git(fx.repo, 'merge-tree', '--write-tree', branch, from);
  const sha = git(fx.repo, 'commit-tree', tree, '-p', branch, '-p', from, '-m', `Merge branch '${from}' into ${branch}`);
  git(fx.repo, 'update-ref', `refs/heads/${branch}`, sha);
}

/** One commit straight onto origin's `main`, through a clone, so the local checkout learns of it only by a fetch. */
function moveTarget(fx, message, files) {
  const clone = path.join(fx.dir, 'other-machine');
  if (!fs.existsSync(clone)) git(fx.dir, 'clone', '-q', fx.origin, clone);
  git(clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  commit(clone, message, files);
  git(clone, 'push', '-q', 'origin', 'main');
}

const pullHead = (fx, number, ref) => git(fx.repo, 'push', '-q', '-f', 'origin', `${ref}:refs/pull/${number}/head`);
const hoursAgo = (n) => new Date(Date.now() - n * 3600_000).toISOString();

/** Write one run file. `file` is `run.json` or an archived name; `items` maps an id to what its queue row holds besides the defaults. */
function writeRun(fx, { runId = 'run-20261220-100000', file = 'run.json', startedAt = hoursAgo(5), items, ...run }) {
  const dir = path.join(fx.home, encodeURIComponent(fx.repo), file === 'run.json' ? '' : 'runs');
  fs.mkdirSync(dir, { recursive: true });
  const queue = Object.entries(items).map(([id, item]) => ({ id, stage: 'parked', worktree: null, branch: null, ...item }));
  const body = { runId, project: fx.repo, status: 'done', startedAt, base: 'main', prTarget: null, prUrl: null, queue, ...run };
  fs.writeFileSync(path.join(dir, file), JSON.stringify(body));
}

const recorded = (fx, id, more = {}) => ({ branch: `backlog/${id}`, worktree: path.join(fx.repo, '.worktrees', id), ...more });
const prUrl = (n) => `https://github.com/acme/widget/pull/${n}`;

/** A `pr` run on `backlog/run-1`, cut from `main`. */
function prRun(fx, items, more = {}) {
  writeRun(fx, { base: 'backlog/run-1', prTarget: 'main', items, ...more });
}

function carry(fx, args, cwd = fx.repo, over = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd, env: { ...ENV, BM_ORCH_HOME: fx.home, ...over } });
  const text = r.stdout.trimEnd();
  assert.ok(!text.includes('\n'), `more than one line on stdout: ${text}`);
  return { status: r.status, out: text ? JSON.parse(text) : null, err: r.stderr };
}

/** What must not move: the parked worktree's status, its index file, its branch tip, and the local base. */
function snapshot(fx, id) {
  const tree = path.join(fx.repo, '.worktrees', id);
  const parked = fs.existsSync(tree);
  return {
    status: parked ? git(tree, 'status', '--porcelain', '--untracked-files=all') : null,
    index: parked ? fs.readFileSync(path.join(fx.repo, '.git', 'worktrees', id, 'index')).toString('base64') : null,
    refs: git(fx.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
    checkout: git(fx.repo, 'status', '--porcelain')
  };
}

function watched(fx, id, args, cwd) {
  const before = snapshot(fx, id);
  const answer = carry(fx, args, cwd);
  assert.deepEqual(snapshot(fx, id), before, 'the parked worktree, its branch or the local base changed');
  return answer;
}

function inspect(fx, id, { from = `backlog/${id}`, base = 'main', cwd } = {}) {
  const { status, out, err } = watched(fx, id, ['inspect', id, '--from', from, '--base', base], cwd);
  assert.equal(status, 0, `${err}${JSON.stringify(out)}`);
  assert.deepEqual(Object.keys(out), [
    'id', 'from', 'head', 'base', 'baseHead', 'verdict', 'why', 'cut', 'cutSource', 'commits', 'foreign', 'dirty', 'conflicts', 'inRunPull', 'sharedPaths'
  ]);
  return out;
}

const subjects = (out) => out.commits.map((c) => c.subject);
const pick = (out, ...keys) => Object.fromEntries(keys.map((key) => [key, out[key]]));

/** A fresh worktree on `execute/<id>` cut from origin's main, as backlog-execute makes one. */
function target(fx, id = '290') {
  git(fx.repo, 'fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main');
  const tree = path.join(fx.repo, '.worktrees', `execute-${id}`);
  git(fx.repo, 'worktree', 'add', '-q', '--no-track', '-b', `execute/${id}`, tree, 'origin/main');
  return tree;
}

const apply = (fx, id, into) => watched(fx, id, ['apply', id, '--from', `backlog/${id}`, '--base', 'main', '--into', into]);

// --- the shapes ---------------------------------------------------------------------------------------------------------------------------------------------

/** Shape 1: 290 cut from the run branch after 100 merged into it, six commits of its own, three of them with no `Item:` line. */
function shapeOne({ keepRunBranch = true, pull = true } = {}) {
  const fx = fixture();
  git(fx.repo, 'branch', 'backlog/run-1', 'main');
  mergeItem(fx, '100', 'backlog/run-1', { 'hundred.txt': 'a\n' });
  const tree = cutItem(fx, '290', 'backlog/run-1');
  for (const n of [1, 2, 3]) commit(tree, `feat: part ${n}\n\nItem: #290`, { [`part-${n}.txt`]: `${n}\n` });
  for (const n of [4, 5, 6]) commit(tree, `test: steady flaky case ${n}`, { [`part-${n}.txt`]: `${n}\n` });
  if (pull) pullHead(fx, 5, 'backlog/run-1');
  if (!keepRunBranch) git(fx.repo, 'branch', '-D', 'backlog/run-1');
  prRun(fx, { 100: recorded(fx, '100', { stage: 'merged' }), 290: recorded(fx, '290') }, { prUrl: pull ? prUrl(5) : null });
  return { fx, tree };
}

/** Shape 4: nothing committed, three modified files, one deleted and one untracked, plus ignored ones that must never show. */
function shapeFour() {
  const fx = fixture();
  git(fx.repo, 'branch', 'backlog/run-1', 'main');
  mergeItem(fx, '100', 'backlog/run-1', { 'hundred.txt': 'a\n' });
  const tree = cutItem(fx, '863', 'backlog/run-1');
  write(tree, { 'one.txt': '1 changed\n', 'two.txt': '2 changed\n', 'three.txt': '3 changed\n', 'new/tool.sh': '#!/bin/sh\n' });
  fs.chmodSync(path.join(tree, 'new/tool.sh'), 0o755);
  fs.rmSync(path.join(tree, 'gone.txt'));
  write(tree, { 'node_modules/x/index.js': 'x\n', '.env': 'NAME=value\n' });
  // Same content under a new timestamp: a plain `git status` rewrites the index to note it, which is the write the snapshot has to catch.
  fs.utimesSync(path.join(tree, '.gitignore'), new Date(), new Date(Date.now() - 60_000));
  pullHead(fx, 5, 'backlog/run-1');
  prRun(fx, { 100: recorded(fx, '100', { stage: 'merged' }), 863: recorded(fx, '863') }, { prUrl: prUrl(5) });
  return { fx, tree };
}

/** Shape 5: 877's two commits already merged into the run branch when it was parked. */
function shapeFive({ cutCommit = false, pull = true } = {}) {
  const fx = fixture();
  git(fx.repo, 'branch', 'backlog/run-1', 'main');
  mergeItem(fx, '100', 'backlog/run-1', { 'hundred.txt': 'a\n' });
  const cut = git(fx.repo, 'rev-parse', 'backlog/run-1');
  const tree = cutItem(fx, '877', 'backlog/run-1');
  commit(tree, 'feat: seven\n\nItem: 877', { 'seven.txt': '7\n', 'shared.txt': withLine(5, 'seven') });
  commit(tree, 'fix: seven again\n\nItem: #877 (fix loop 1)', { 'seven.txt': '77\n' });
  mergeInto(fx, 'backlog/run-1', 'backlog/877');
  if (pull) pullHead(fx, 5, 'backlog/run-1');
  const items = { 100: recorded(fx, '100', { stage: 'merged' }), 877: recorded(fx, '877', cutCommit ? { cutCommit: cut } : {}) };
  prRun(fx, items, { prUrl: pull ? prUrl(5) : null });
  return { fx, tree, cut };
}

/** 290 cut from `main` in a `merge` run, one commit that rewrites line 5 of the shared file. */
function fromMain() {
  const fx = fixture();
  const tree = cutItem(fx, '290', 'main');
  commit(tree, 'feat: five\n\nItem: #290', { 'shared.txt': withLine(5, 'ours'), 'five.txt': '5\n' });
  writeRun(fx, { items: { 100: { stage: 'merged', branch: 'backlog/100' }, 290: recorded(fx, '290') } });
  return { fx, tree };
}

test('inspect 1: cut from the run branch — six own commits, three with no Item line, measured from the pull request head', () => {
  const { fx, tree } = shapeOne();
  const out = inspect(fx, '290');
  assert.deepEqual(pick(out, 'id', 'from', 'base', 'verdict', 'why', 'cutSource', 'foreign', 'dirty', 'conflicts', 'inRunPull', 'sharedPaths'), {
    id: '290', from: 'backlog/290', base: 'main', verdict: 'ready', why: null, cutSource: 'pull', foreign: [], dirty: [], conflicts: [], inRunPull: null,
    sharedPaths: []
  });
  assert.deepEqual(subjects(out), ['feat: part 1', 'feat: part 2', 'feat: part 3', 'test: steady flaky case 4', 'test: steady flaky case 5', 'test: steady flaky case 6']);
  assert.deepEqual(out.commits.map((c) => c.items), [['290'], ['290'], ['290'], [], [], []]);
  assert.equal(out.head, git(tree, 'rev-parse', 'HEAD'));
  assert.equal(out.baseHead, git(fx.repo, 'rev-parse', 'refs/remotes/origin/main'));
  assert.equal(out.commits.at(-1).sha, out.head);
});

test('inspect 2: cut after another item merged into the run branch — only its own three commits, from inside a linked worktree too', () => {
  const fx = fixture();
  git(fx.repo, 'branch', 'backlog/run-1', 'main');
  mergeItem(fx, '100', 'backlog/run-1', { 'hundred.txt': 'a\n' });
  mergeItem(fx, '101', 'backlog/run-1', { 'hundred-one.txt': 'a\n' });
  const tree = cutItem(fx, '300', 'backlog/run-1');
  for (const n of [1, 2, 3]) commit(tree, `feat: three hundred ${n}\n\nItem: #300`, { [`part-${n}.txt`]: `${n}\n` });
  pullHead(fx, 5, 'backlog/run-1');
  prRun(fx, { 100: recorded(fx, '100'), 101: recorded(fx, '101'), 300: recorded(fx, '300') }, { prUrl: prUrl(5) });
  const out = inspect(fx, '300', { cwd: tree });
  assert.equal(out.verdict, 'ready');
  assert.deepEqual(subjects(out), ['feat: three hundred 1', 'feat: three hundred 2', 'feat: three hundred 3']);
});

test('inspect 3: moved onto a newer target later — only its own two, measured from the target', () => {
  const fx = fixture();
  git(fx.repo, 'branch', 'backlog/run-1', 'main');
  mergeItem(fx, '100', 'backlog/run-1', { 'hundred.txt': 'a\n' });
  pullHead(fx, 5, 'backlog/run-1');
  moveTarget(fx, 'chore: one\n\nItem: #7', { 'later-1.txt': '1\n' });
  moveTarget(fx, 'chore: two', { 'later-2.txt': '2\n' });
  git(fx.repo, 'fetch', '-q', 'origin');
  const tree = cutItem(fx, '301', 'origin/main');
  for (const n of [1, 2]) commit(tree, `feat: moved ${n}\n\nItem: #301`, { [`part-${n}.txt`]: `${n}\n` });
  prRun(fx, { 100: recorded(fx, '100'), 301: recorded(fx, '301') }, { prUrl: prUrl(5) });
  const out = inspect(fx, '301');
  assert.deepEqual([out.verdict, out.cutSource, subjects(out)], ['ready', 'target', ['feat: moved 1', 'feat: moved 2']]);
});

test('inspect 4: nothing committed — the five changed paths, the untracked one among them, and never an ignored one', () => {
  const { fx } = shapeFour();
  const out = inspect(fx, '863');
  assert.deepEqual(pick(out, 'verdict', 'commits', 'dirty', 'inRunPull'), {
    verdict: 'ready', commits: [], dirty: ['gone.txt', 'new/tool.sh', 'one.txt', 'three.txt', 'two.txt'], inRunPull: null
  });
});

test('inspect 5: already merged into the run branch — its two commits by their Item line, inside the pull request', () => {
  const { fx, cut } = shapeFive();
  const out = inspect(fx, '877');
  assert.deepEqual(pick(out, 'verdict', 'cutSource', 'inRunPull', 'cut'), { verdict: 'ready', cutSource: 'named', inRunPull: 5, cut });
  assert.deepEqual(subjects(out), ['feat: seven', 'fix: seven again']);
});

test('inspect 5b: the same with an edit never committed on top — the merged commits are still counted beside it', () => {
  const { fx, tree } = shapeFive();
  write(tree, { 'one.txt': 'one more edit\n' });
  const out = inspect(fx, '877');
  assert.deepEqual(pick(out, 'verdict', 'cutSource', 'inRunPull', 'dirty'), { verdict: 'ready', cutSource: 'named', inRunPull: 5, dirty: ['one.txt'] });
  assert.equal(out.commits.length, 2);
});

test('inspect 6: the same with the cut commit recorded — the same two, from the record', () => {
  const { fx, cut } = shapeFive({ cutCommit: true });
  const out = inspect(fx, '877');
  assert.deepEqual(pick(out, 'verdict', 'cutSource', 'inRunPull', 'cut'), { verdict: 'ready', cutSource: 'recorded', inRunPull: 5, cut });
  assert.deepEqual(subjects(out), ['feat: seven', 'fix: seven again']);
});

test('inspect 6b: merged into a run branch that never became a pull request — finished work, in no pull request', () => {
  const { fx } = shapeFive({ pull: false });
  const out = inspect(fx, '877');
  assert.deepEqual([out.verdict, out.cutSource, out.inRunPull, out.commits.length], ['ready', 'named', null, 2]);
});

test('inspect 6c: a branch checked out again by a later run keeps the cut commit the earlier run recorded', () => {
  const { fx, cut } = shapeFive({ cutCommit: true });
  prRun(fx, { 877: recorded(fx, '877', { cutCommit: cut }), 100: recorded(fx, '100') }, { file: 'run-a.json', runId: 'run-a', startedAt: hoursAgo(9) });
  prRun(fx, { 877: recorded(fx, '877', { cutCommit: null }), 200: {} }, { base: 'backlog/run-2', runId: 'run-b', startedAt: hoursAgo(1) });
  const out = inspect(fx, '877');
  assert.deepEqual([out.cutSource, out.cut, out.commits.length], ['recorded', cut, 2]);
});

test('inspect 7: the run branch is gone, the pull request head is still there — as case 1', () => {
  const { fx } = shapeOne({ keepRunBranch: false });
  const out = inspect(fx, '290');
  assert.deepEqual([out.verdict, out.cutSource, out.commits.length], ['ready', 'pull', 6]);
});

test('inspect 7b: a run branch that was never made a pull request but is still there gives the cut', () => {
  const { fx } = shapeOne({ pull: false });
  const out = inspect(fx, '290');
  assert.deepEqual([out.verdict, out.cutSource, out.commits.length], ['ready', 'run-branch', 6]);
});

test('inspect 8: no run branch, no pull request, no cut commit — unknown', () => {
  const { fx } = shapeOne({ keepRunBranch: false, pull: false });
  const out = inspect(fx, '290');
  assert.deepEqual(pick(out, 'verdict', 'cut', 'cutSource', 'commits'), { verdict: 'unknown-cut', cut: null, cutSource: null, commits: [] });
  assert.match(out.why, /backlog\/run-1/);
});

test('inspect 8b: no run on this machine recorded the branch — unknown, never measured from the target alone', () => {
  const { fx } = shapeOne();
  fs.rmSync(fx.home, { recursive: true });
  assert.equal(inspect(fx, '290').verdict, 'unknown-cut');
});

test('inspect 9: a later run used the run branch name again and there is no pull request — unknown, both runs named', () => {
  const { fx } = shapeOne({ pull: false });
  prRun(fx, { 100: recorded(fx, '100'), 290: recorded(fx, '290') }, { file: 'run-old.json', runId: 'run-old', startedAt: hoursAgo(9) });
  prRun(fx, { 290: {}, 500: {} }, { runId: 'run-new', startedAt: hoursAgo(1) });
  const out = inspect(fx, '290');
  assert.equal(out.verdict, 'unknown-cut');
  assert.match(out.why, /run-old/);
  assert.match(out.why, /run-new/);
});

test('inspect 9b: an EARLIER run that used the same name takes nothing away', () => {
  const { fx } = shapeOne({ pull: false });
  prRun(fx, { 290: {}, 500: {} }, { file: 'run-older.json', runId: 'run-older', startedAt: hoursAgo(30) });
  assert.equal(inspect(fx, '290').cutSource, 'run-branch');
});

const FOREIGN = [
  ['Item: 290', '290'], ['Item: #290', '290'], ['Item: #290, fix loop 2', '290'], ['Item: 290 (fix loop 2)', '290'], ['Item: #290 (fix loop 2)', '290'],
  ['Item: #290 (review fix loop 1)', '290'], ['Item: task-12', 'task-12']
];

test('inspect 10: a commit in the range that names another item, in every spelling a real commit holds, is a wrong cut', () => {
  const fx = fixture();
  const tree = cutItem(fx, '300', 'main');
  commit(tree, 'feat: own\n\nItem: #300', { 'own.txt': '1\n' });
  writeRun(fx, { items: { 290: { branch: 'backlog/290' }, 300: recorded(fx, '300') } });
  for (const [line, id] of FOREIGN) {
    commit(tree, `feat: other\n\nSome words.\n${line}\nMore words.`, { 'other.txt': `${line}\n` });
    const out = inspect(fx, '300');
    assert.deepEqual([out.verdict, out.foreign], ['wrong-cut', [id]], line);
    git(tree, 'reset', '-q', '--hard', 'HEAD^');
  }
});

test('idsNamedIn reads only a line that starts with Item:, and an id is never a prefix of a longer one', () => {
  for (const [line, id] of FOREIGN) assert.deepEqual(idsNamedIn(`x\n\n${line}`), [id], line);
  assert.deepEqual(idsNamedIn('Item: 290\nItem: #290 (fix loop 1)\nItem: 29'), ['290', '29']);
  assert.deepEqual(idsNamedIn('fix: Item: 290\n\nThe Item: 290 line\nItems: 290\nitem: 290\nItem: none\nItem: 290abc'), []);
});

test('inspect 11: 290 is foreign to a parked 29, and never read as its own work', () => {
  const fx = fixture();
  git(fx.repo, 'branch', 'backlog/run-1', 'main');
  const tree = cutItem(fx, '29', 'backlog/run-1');
  commit(tree, 'feat: other\n\nItem: 290', { 'other.txt': '1\n' });
  prRun(fx, { 29: recorded(fx, '29'), 290: { branch: 'backlog/290' } });
  assert.deepEqual(pick(inspect(fx, '29'), 'verdict', 'foreign'), { verdict: 'wrong-cut', foreign: ['290'] });
  // The same commits inside the run branch: 29 built nothing, so there is nothing of its own to find by name.
  mergeInto(fx, 'backlog/run-1', 'backlog/29');
  assert.deepEqual(pick(inspect(fx, '29'), 'verdict', 'commits', 'foreign'), { verdict: 'nothing', commits: [], foreign: [] });
});

test('inspect 12: work squash-merged into the target is on the base', () => {
  const { fx } = shapeOne();
  moveTarget(fx, 'feat: six parts (#9)\n\nItem: #290', Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`part-${n}.txt`, `${n}\n`])));
  const out = inspect(fx, '290');
  assert.deepEqual([out.verdict, out.commits.length], ['on-base', 6]);
});

test('inspect 12b: a run pull request merged with a merge commit leaves the item on the base, not unbuilt', () => {
  const { fx } = shapeFive();
  mergeInto(fx, 'main', 'backlog/run-1');
  git(fx.repo, 'push', '-q', 'origin', 'main');
  git(fx.repo, 'reset', '-q', '--hard', 'main');
  const out = inspect(fx, '877');
  assert.deepEqual(pick(out, 'verdict', 'cutSource', 'inRunPull'), { verdict: 'on-base', cutSource: 'named', inRunPull: 5 });
  assert.deepEqual(subjects(out), ['feat: seven', 'fix: seven again']);
});

test('inspect 12c: an older commit for the same item, from before this run, is not this run’s work', () => {
  const fx = fixture();
  const early = { GIT_AUTHOR_DATE: hoursAgo(48), GIT_COMMITTER_DATE: hoursAgo(48) };
  write(fx.repo, { 'first-try.txt': '1\n' });
  git(fx.repo, 'add', '-A');
  assert.equal(spawnSync('git', ['-C', fx.repo, 'commit', '-q', '-m', 'feat: first try\n\nItem: #290'], { env: { ...ENV, ...early } }).status, 0);
  git(fx.repo, 'push', '-q', 'origin', 'main');
  cutItem(fx, '290', 'main');
  writeRun(fx, { items: { 290: recorded(fx, '290'), 300: {} } });
  assert.equal(inspect(fx, '290').verdict, 'nothing');
});

test('inspect 13: merged into the local base and never pushed', () => {
  const { fx } = fromMain();
  mergeInto(fx, 'main', 'backlog/290');
  git(fx.repo, 'reset', '-q', '--hard', 'main');
  const out = inspect(fx, '290');
  assert.deepEqual([out.verdict, out.commits.length, out.cutSource], ['on-local-base', 1, 'target']);
});

test('inspect 13b: the same with an edit never committed is not finished bookkeeping', () => {
  const { fx, tree } = fromMain();
  mergeInto(fx, 'main', 'backlog/290');
  git(fx.repo, 'reset', '-q', '--hard', 'main');
  write(tree, { 'one.txt': 'extra\n' });
  assert.equal(inspect(fx, '290').verdict, 'ready');
});

test('inspect 14: a local base far behind the target changes nothing, and stays where it was', () => {
  const { fx } = fromMain();
  for (const n of [1, 2, 3]) moveTarget(fx, `chore: later ${n}`, { [`later-${n}.txt`]: `${n}\n` });
  const behind = git(fx.repo, 'rev-parse', 'main');
  const out = inspect(fx, '290');
  assert.deepEqual([out.verdict, out.commits.length], ['ready', 1]);
  assert.notEqual(out.baseHead, behind);
  git(fx.repo, 'merge', '-q', '--ff-only', 'origin/main');
  assert.deepEqual(inspect(fx, '290'), out);
});

test('inspect 15: the target changed the same lines — a conflict, with the paths', () => {
  const { fx } = fromMain();
  moveTarget(fx, 'feat: theirs', { 'shared.txt': withLine(5, 'theirs') });
  assert.deepEqual(pick(inspect(fx, '290'), 'verdict', 'conflicts'), { verdict: 'conflict', conflicts: ['shared.txt'] });
});

test('inspect 16: a run with no run branch is measured from the target', () => {
  const { fx } = fromMain();
  assert.deepEqual(pick(inspect(fx, '290'), 'verdict', 'cutSource'), { verdict: 'ready', cutSource: 'target' });
});

test('inspect 17: a parked branch that merged the target in has no later merge-base — unknown', () => {
  const { fx, tree } = shapeOne();
  moveTarget(fx, 'chore: later', { 'later.txt': '1\n' });
  git(fx.repo, 'fetch', '-q', 'origin');
  git(tree, 'merge', '-q', '--no-ff', '-m', 'Merge main', 'origin/main');
  assert.equal(inspect(fx, '290').verdict, 'unknown-cut');
});

test('inspect 18: a squash-merged run whose lines the target changed again is still found inside the pull request', () => {
  const { fx } = shapeFive();
  moveTarget(fx, 'run (#5)\n\nItem: #877', { 'hundred.txt': 'a\n', 'seven.txt': '77\n', 'shared.txt': withLine(5, 'seven') });
  moveTarget(fx, 'feat: later', { 'shared.txt': withLine(5, 'eight') });
  const out = inspect(fx, '877');
  assert.deepEqual([out.inRunPull, out.commits.length], [5, 2]);
});

test('inspect 19: from an earlier execute branch — ready on a moved target, a conflict when the same lines moved', () => {
  const { fx } = fromMain();
  const tree = target(fx, '290');
  commit(tree, 'feat: five\n\nItem: #290', { 'shared.txt': withLine(5, 'ours') });
  moveTarget(fx, 'chore: later', { 'later.txt': '1\n' });
  const out = inspect(fx, '290', { from: 'execute/290' });
  assert.deepEqual(pick(out, 'from', 'verdict', 'cutSource', 'inRunPull'), { from: 'execute/290', verdict: 'ready', cutSource: 'target', inRunPull: null });
  assert.equal(out.commits.length, 1);
  moveTarget(fx, 'feat: theirs', { 'shared.txt': withLine(5, 'theirs') });
  assert.deepEqual(pick(inspect(fx, '290', { from: 'execute/290' }), 'verdict', 'conflicts'), { verdict: 'conflict', conflicts: ['shared.txt'] });
});

test('inspect: the paths the item shares with code only the run has are named, the others are not', () => {
  const fx = fixture();
  git(fx.repo, 'branch', 'backlog/run-1', 'main');
  mergeItem(fx, '100', 'backlog/run-1', { 'shared.txt': withLine(2, 'hundred'), 'hundred.txt': 'a\n' });
  const tree = cutItem(fx, '290', 'backlog/run-1');
  commit(tree, 'feat: nine\n\nItem: #290', { 'shared.txt': `${withLine(2, 'hundred')}more\n`, 'nine.txt': '9\n' });
  prRun(fx, { 100: recorded(fx, '100'), 290: recorded(fx, '290') });
  assert.deepEqual(inspect(fx, '290').sharedPaths, ['shared.txt']);
});

test('inspect: commits that cancel each other out are nothing, never "already on the base"', () => {
  const { fx, tree } = fromMain();
  git(tree, 'revert', '--no-edit', 'HEAD');
  const out = inspect(fx, '290');
  assert.deepEqual([out.verdict, out.commits.length], ['nothing', 2]);
});

test('inspect: an item nothing was built for is nothing', () => {
  const fx = fixture();
  cutItem(fx, '290', 'main');
  writeRun(fx, { items: { 290: recorded(fx, '290'), 300: {} } });
  assert.deepEqual(pick(inspect(fx, '290'), 'verdict', 'commits', 'dirty'), { verdict: 'nothing', commits: [], dirty: [] });
});

test('inspect: a parked tree in the middle of a merge, or off its branch, is refused rather than half read', () => {
  const { fx, tree } = fromMain();
  moveTarget(fx, 'feat: theirs', { 'shared.txt': withLine(5, 'theirs') });
  git(fx.repo, 'fetch', '-q', 'origin');
  spawnSync('git', ['-C', tree, 'merge', 'origin/main'], { env: ENV });
  const args = ['inspect', '290', '--from', 'backlog/290', '--base', 'main'];
  const merging = watched(fx, '290', args);
  assert.equal(merging.status, 5);
  assert.match(merging.out.why, /middle of/);
  git(tree, 'merge', '--abort');
  git(tree, 'checkout', '-q', '--detach');
  const detached = watched(fx, '290', args);
  assert.equal(detached.status, 5);
  assert.match(detached.out.why, /not on backlog\/290/);
});

// --- source ------------------------------------------------------------------------------------------------------------------------------------------------

test('source: an item parked in three runs belongs to the newest one that recorded a branch, not to the newest', () => {
  const { fx } = fromMain();
  writeRun(fx, { file: 'run-1.json', runId: 'run-1', startedAt: hoursAgo(9), items: { 290: recorded(fx, '290'), 300: { branch: 'backlog/300' } } });
  writeRun(fx, { file: 'run-2.json', runId: 'run-2', startedAt: hoursAgo(6), items: { 290: {}, 300: { branch: 'backlog/300' } } });
  writeRun(fx, { runId: 'run-3', startedAt: hoursAgo(3), items: { 290: {}, 300: {} } });
  const { status, out } = carry(fx, ['source', '290', '--base', 'main']);
  assert.equal(status, 0);
  assert.deepEqual(out, {
    id: '290', runId: 'run-1', branch: 'backlog/290', worktree: path.join(fx.repo, '.worktrees', '290'), from: 'backlog/290', diverged: false,
    leftOut: false
  });
});

test('source: of two files with one start time the higher suffix is the newer, and a file that does not parse is skipped aloud', () => {
  const { fx } = fromMain();
  const startedAt = hoursAgo(2);
  writeRun(fx, { file: 'run-x.json', runId: 'run-x', startedAt, items: { 290: recorded(fx, '290', { worktree: '/first' }), 300: {} } });
  writeRun(fx, { file: 'run-x-2.json', runId: 'run-x', startedAt, items: { 290: recorded(fx, '290', { worktree: '/second' }), 300: {} } });
  fs.writeFileSync(path.join(fx.home, encodeURIComponent(fx.repo), 'runs', 'broken.json'), '{');
  const { out, err } = carry(fx, ['source', '#290', '--base', 'main']);
  assert.deepEqual([out.id, out.worktree], ['290', '/second']);
  assert.match(err, /broken\.json/);
});

test('source: no run recorded the item, or its branch is gone', () => {
  const { fx, tree } = fromMain();
  assert.deepEqual(carry(fx, ['source', '404', '--base', 'main']).out, { id: '404', runId: null, branch: null, worktree: null, from: null, diverged: false, leftOut: false });
  git(fx.repo, 'worktree', 'remove', '--force', tree);
  git(fx.repo, 'branch', '-D', 'backlog/290');
  const { out } = carry(fx, ['source', '290', '--base', 'main']);
  assert.deepEqual([out.branch, out.from], ['backlog/290', null]);
});

test('source: an execute branch comes first — local only, origin only, both with one ahead, both diverged', () => {
  const { fx } = fromMain();
  const tree = target(fx, '290');
  const answer = () => pick(carry(fx, ['source', '290', '--base', 'main']).out, 'branch', 'from', 'diverged');
  const found = { branch: 'backlog/290', from: 'execute/290', diverged: false };
  commit(tree, 'feat: a\n\nItem: #290', { 'a.txt': '1\n' });
  assert.deepEqual(answer(), found, 'local only');
  git(tree, 'push', '-q', 'origin', 'execute/290');
  commit(tree, 'fix: b\n\nItem: #290', { 'b.txt': '1\n' });
  assert.deepEqual(answer(), found, 'local ahead');
  git(fx.repo, 'push', '-q', 'origin', '--delete', 'execute/290');
  git(fx.repo, 'update-ref', 'refs/remotes/origin/execute/290', git(tree, 'rev-parse', 'HEAD^'));
  assert.deepEqual(answer(), found, 'a tracking ref origin no longer has is not a remote branch');
  git(tree, 'push', '-q', 'origin', 'execute/290');
  git(fx.repo, 'worktree', 'remove', '--force', tree);
  git(fx.repo, 'branch', '-D', 'execute/290');
  git(fx.repo, 'update-ref', '-d', 'refs/remotes/origin/execute/290');
  assert.deepEqual(answer(), found, 'origin only');
  assert.equal(inspect(fx, '290', { from: 'execute/290' }).commits.length, 2);
  git(fx.repo, 'branch', '--no-track', 'execute/290', 'origin/main');
  assert.deepEqual(answer(), found, 'origin ahead');
  assert.equal(inspect(fx, '290', { from: 'execute/290' }).commits.length, 2);
  const again = path.join(fx.repo, '.worktrees', 'execute-290');
  git(fx.repo, 'worktree', 'add', '-q', again, 'execute/290');
  commit(again, 'feat: c\n\nItem: #290', { 'c.txt': '1\n' });
  assert.deepEqual(answer(), { ...found, diverged: true }, 'diverged');
  const refused = watched(fx, '290', ['inspect', '290', '--from', 'execute/290', '--base', 'main']);
  assert.equal(refused.status, 5);
  assert.match(refused.out.why, /neither contains the other/);
});

/** What a first press leaves: the parked change in one commit on a fresh `execute/<id>`, with the line continue-from.md gives that commit. */
function takeOver(fx, id, resolve = {}) {
  const into = target(fx, id);
  const { out } = apply(fx, id, into);
  assert.equal(out.applied, true, JSON.stringify(out));
  write(into, resolve);
  git(into, 'add', '-A');
  git(into, 'commit', '-q', '-m', `feat: ${id}`, '-m', `${id}: continued from backlog/${id} at ${out.head}, tree ${out.tree}`, '-m', 'Execute-Base: main');
  return into;
}
const leftOut = (fx, id) => {
  const { status, out, err } = watched(fx, id, ['source', id, '--base', 'main']);
  assert.equal(status, 0, err);
  assert.equal(out.from, `execute/${id}`);
  return out.leftOut;
};

test('source: parked work an execute branch took over is not left out — committed, never committed, or changed while a conflict was resolved', () => {
  const committed = fromMain();
  takeOver(committed.fx, '290');
  assert.equal(leftOut(committed.fx, '290'), false, 'committed');

  const edits = shapeFour();
  const into = takeOver(edits.fx, '863');
  assert.equal(leftOut(edits.fx, '863'), false, 'never committed');
  commit(into, 'fix: more', { 'one.txt': 'fixed on\n' });
  assert.equal(leftOut(edits.fx, '863'), false, 'the execute branch went on');

  const conflict = fromMain();
  moveTarget(conflict.fx, 'feat: theirs', { 'shared.txt': withLine(5, 'theirs') });
  takeOver(conflict.fx, '290', { 'shared.txt': withLine(5, 'both') });
  assert.equal(leftOut(conflict.fx, '290'), false, 'a resolved conflict');
});

test('source: work the parked branch got after it was taken over is left out — a new commit, a new edit, or an edit on top of an edit', () => {
  const later = fromMain();
  takeOver(later.fx, '290');
  commit(later.tree, 'fix: a later run went on here\n\nItem: #290', { 'five.txt': '55\n' });
  assert.equal(leftOut(later.fx, '290'), true, 'a new commit');

  const edited = fromMain();
  takeOver(edited.fx, '290');
  write(edited.tree, { 'never-committed.txt': 'x\n' });
  assert.equal(leftOut(edited.fx, '290'), true, 'a new edit');

  const twice = shapeFour();
  takeOver(twice.fx, '863');
  write(twice.tree, { 'one.txt': '1 changed again\n' });
  assert.equal(leftOut(twice.fx, '863'), true, 'an edit on top of an edit');
});

test('source: the execute branch may be on the target already and the parked branch still hold newer work', () => {
  const { fx, tree } = fromMain();
  const into = takeOver(fx, '290');
  git(into, 'push', '-q', 'origin', 'execute/290:main');
  commit(tree, 'fix: newer\n\nItem: #290', { 'newer.txt': '1\n' });
  assert.equal(inspect(fx, '290', { from: 'execute/290' }).verdict, 'nothing');
  assert.equal(leftOut(fx, '290'), true);
});

test('source: an execute branch that does not say what it took over is not trusted, unless git shows the parked work is in it', () => {
  const { fx, tree } = fromMain();
  const into = target(fx);
  commit(into, 'feat: another way\n\nItem: #290', { 'a.txt': '1\n' });
  assert.equal(leftOut(fx, '290'), true, 'no line');
  git(into, 'commit', '-q', '--allow-empty', '-m', 'x', '-m', `300: continued from backlog/290 at x, tree ${git(tree, 'rev-parse', 'HEAD^{tree}')}`);
  assert.equal(leftOut(fx, '290'), true, 'a line about another item');
  git(into, 'merge', '-q', '--no-edit', 'backlog/290');
  assert.equal(leftOut(fx, '290'), false, 'merged in by hand');
  write(tree, { 'edit.txt': 'x\n' });
  assert.equal(leftOut(fx, '290'), true, 'merged in, and an edit since');
});

test('source: a parked branch that holds nothing, or nothing the target lacks, leaves nothing out', () => {
  const empty = fixture();
  cutItem(empty, '290', 'main');
  writeRun(empty, { items: { 290: recorded(empty, '290'), 300: {} } });
  commit(target(empty), 'feat: a', { 'a.txt': '1\n' });
  assert.equal(leftOut(empty, '290'), false, 'nothing');

  const { fx } = fromMain();
  commit(target(fx), 'feat: a', { 'a.txt': '1\n' });
  moveTarget(fx, 'feat: five (#8)', { 'shared.txt': withLine(5, 'ours'), 'five.txt': '5\n' });
  assert.equal(leftOut(fx, '290'), false, 'on the target');
});

test('source: a parked tree nobody can read counts as left out, and so does work beside two copies that both moved', () => {
  const { fx, tree } = fromMain();
  takeOver(fx, '290');
  const gitDir = git(tree, 'rev-parse', '--absolute-git-dir');
  fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), `${git(tree, 'rev-parse', 'HEAD')}\n`);
  assert.equal(leftOut(fx, '290'), true, 'in the middle of a merge');
  fs.rmSync(path.join(gitDir, 'MERGE_HEAD'));

  const into = path.join(fx.repo, '.worktrees', 'execute-290');
  commit(into, 'fix: pushed', { 'p.txt': '1\n' });
  git(into, 'push', '-q', 'origin', 'execute/290');
  git(into, 'reset', '-q', '--hard', 'HEAD^');
  commit(into, 'fix: here', { 'h.txt': '1\n' });
  assert.deepEqual(pick(carry(fx, ['source', '290', '--base', 'main']).out, 'diverged', 'leftOut'), { diverged: true, leftOut: false });
  write(tree, { 'edit.txt': 'x\n' });
  assert.deepEqual(pick(carry(fx, ['source', '290', '--base', 'main']).out, 'diverged', 'leftOut'), { diverged: true, leftOut: true });
});

// --- apply -------------------------------------------------------------------------------------------------------------------------------------------------

test('apply: the change of case 1 lands staged, with no commit made and nothing from the other item', () => {
  const { fx } = shapeOne();
  const into = target(fx);
  const before = git(into, 'rev-parse', 'HEAD');
  const { status, out } = apply(fx, '290', into);
  assert.deepEqual([status, out], [0, {
    applied: true, head: git(fx.repo, 'rev-parse', 'backlog/290'), tree: git(fx.repo, 'rev-parse', 'backlog/290^{tree}'), conflicts: []
  }]);
  assert.equal(git(into, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(lines(git(into, 'status', '--porcelain')), [1, 2, 3, 4, 5, 6].map((n) => `A  part-${n}.txt`));
});

test('apply: the uncommitted change of case 4 comes over whole — the new file, its mode and the deletion — and no ignored file', () => {
  const { fx } = shapeFour();
  const into = target(fx, '863');
  assert.equal(apply(fx, '863', into).status, 0);
  assert.deepEqual(lines(git(into, 'status', '--porcelain', '--ignored')).sort(), [
    'A  new/tool.sh', 'D  gone.txt', 'M  one.txt', 'M  three.txt', 'M  two.txt'
  ]);
  assert.equal(fs.statSync(path.join(into, 'new/tool.sh')).mode & 0o111, 0o111);
  assert.equal(fs.readFileSync(path.join(into, 'one.txt'), 'utf8'), '1 changed\n');
});

test('apply: a same-size edit made in the same instant as the last checkout is not missed', () => {
  const { fx, tree } = shapeFour();
  // Same length as the committed file, and the stamp the index already holds: only the content says it changed.
  const file = path.join(tree, 'one.txt');
  git(tree, 'checkout', '-q', '--', 'one.txt');
  const { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, '9\n');
  fs.utimesSync(file, atime, mtime);
  const index = git(tree, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  fs.utimesSync(index, atime, mtime);
  const into = target(fx, '863');
  assert.equal(apply(fx, '863', into).status, 0);
  assert.equal(fs.readFileSync(path.join(into, 'one.txt'), 'utf8'), '9\n');
});

test('apply: a conflict exits 4 with the markers in the tree, the path unmerged, and the rest of the change staged', () => {
  const { fx } = fromMain();
  moveTarget(fx, 'feat: theirs', { 'shared.txt': withLine(5, 'theirs') });
  const into = target(fx);
  const { status, out } = apply(fx, '290', into);
  assert.deepEqual([status, out.applied, out.conflicts], [4, true, ['shared.txt']]);
  assert.deepEqual(lines(git(into, 'status', '--porcelain')).sort(), ['A  five.txt', 'UU shared.txt']);
  const text = fs.readFileSync(path.join(into, 'shared.txt'), 'utf8');
  for (const part of ['<<<<<<<', 'theirs', '=======', 'ours', '>>>>>>>']) assert.ok(text.includes(part), part);
});

test('apply: every verdict but ready and conflict is refused and leaves the tree clean', () => {
  const nothing = () => {
    const fx = fixture();
    cutItem(fx, '290', 'main');
    writeRun(fx, { items: { 290: recorded(fx, '290'), 300: {} } });
    return fx;
  };
  const wrong = () => {
    const { fx, tree } = fromMain();
    commit(tree, 'feat: other\n\nItem: #300', { 'other.txt': '1\n' });
    return fx;
  };
  const onBase = () => {
    const { fx } = fromMain();
    moveTarget(fx, 'feat: five (#8)', { 'shared.txt': withLine(5, 'ours'), 'five.txt': '5\n' });
    return fx;
  };
  const onLocal = () => {
    const { fx } = fromMain();
    mergeInto(fx, 'main', 'backlog/290');
    git(fx.repo, 'reset', '-q', '--hard', 'main');
    return fx;
  };
  const shapes = {
    'wrong-cut': wrong, 'unknown-cut': () => shapeOne({ keepRunBranch: false, pull: false }).fx, nothing, 'on-base': onBase, 'on-local-base': onLocal
  };
  for (const [verdict, make] of Object.entries(shapes)) {
    const fx = make();
    const into = target(fx);
    const { status, out } = apply(fx, '290', into);
    assert.deepEqual([status, out.applied, out.verdict], [5, false, verdict]);
    assert.ok(out.why, verdict);
    assert.equal(git(into, 'status', '--porcelain'), '', verdict);
  }
});

test('apply: a tree that is dirty, holds its own commits, is the main checkout, is the parked one or is no tree of this project is refused untouched', () => {
  const { fx, tree } = fromMain();
  const into = target(fx);
  const refuse = (dir, why) => {
    const { status, out } = apply(fx, '290', dir);
    assert.equal(status, 5, why.source);
    assert.match(out.why, why);
  };
  write(into, { 'stray.txt': 'x\n' });
  refuse(into, /not clean/);
  assert.equal(git(into, 'status', '--porcelain'), '?? stray.txt');
  commit(into, 'chore: stray');
  refuse(into, /commits of its own/);
  refuse(fx.repo, /main checkout/);
  refuse(tree, /parked/);
  refuse(path.join(fx.dir, 'nowhere'), /not a worktree/);
  refuse(fixture().repo, /not a worktree/);
});

// --- arguments ---------------------------------------------------------------------------------------------------------------------------------------------

test('usage: a bad id, branch, base or flag exits 2 with nothing on stdout and nothing changed', () => {
  const { fx } = fromMain();
  const into = target(fx);
  const bad = [
    [], ['nope'], ['source'], ['source', 'x y'], ['source', '290'], ['source', '290', '291'], ['source', '--base'], ['source', '290abc'],
    ['inspect', '290'], ['inspect', '290', '--from', 'backlog/290'], ['inspect', '290', '--base', 'main'],
    ['inspect', '290', '--from', 'backlog/300', '--base', 'main'], ['inspect', '290', '--from', 'backlog/290', '--base', '-x'],
    ['inspect', '290', '--from', 'backlog/290', '--base', 'a b'], ['inspect', '290', '--from', 'backlog/290', '--base', 'main', '--into', into],
    ['inspect', '../290', '--from', 'backlog/../290', '--base', 'main'], ['inspect', '290', '--from', 'backlog/290', '--base', 'main', '--base', 'main'],
    ['apply', '290', '--from', 'backlog/290', '--base', 'main'], ['apply', '290', '--from', 'execute/290', '--base', 'main', '--into', into]
  ];
  for (const args of bad) {
    const { status, out, err } = watched(fx, '290', args);
    assert.deepEqual([status, out], [2, null], args.join(' '));
    assert.match(err, /usage: carry\.mjs/, args.join(' '));
  }
  assert.equal(git(into, 'status', '--porcelain'), '');
});

test('a parked branch that does not exist, or a base origin does not have, is refused with exit 5', () => {
  const { fx } = fromMain();
  const into = target(fx);
  for (const args of [
    ['inspect', '404', '--from', 'backlog/404', '--base', 'main'],
    ['inspect', '404', '--from', 'execute/404', '--base', 'main'],
    ['apply', '404', '--from', 'backlog/404', '--base', 'main', '--into', into],
    ['inspect', '290', '--from', 'backlog/290', '--base', 'release/none']
  ]) {
    const { status, out } = watched(fx, '290', args);
    assert.equal(status, 5, args.join(' '));
    assert.ok(out.why, args.join(' '));
  }
  assert.equal(git(into, 'status', '--porcelain'), '');
});

test('an origin that cannot be reached exits 1 with git’s own words', () => {
  const { fx } = fromMain();
  git(fx.repo, 'remote', 'set-url', 'origin', path.join(fx.dir, 'no-such.git'));
  const { status, out, err } = watched(fx, '290', ['inspect', '290', '--from', 'backlog/290', '--base', 'main']);
  assert.deepEqual([status, out], [1, null]);
  assert.match(err, /no-such\.git/);
});

// --- #913: every program this tool starts has a time limit -----------------------------------------------------------------------------------------------

test('the runner refuses a call without a limit, kills a late child by name, and hands back a failure that came in time', () => {
  assert.throws(() => runBounded('git', ['--version'], { encoding: 'utf8' }), /git was started without a time limit/);
  assert.throws(() => runBounded('sleep', ['30'], { timeout: 300 }), (e) => e.code === 1 && e.message === 'sleep 30 did not finish within 300 ms');
  const failed = runBounded('sh', ['-c', 'echo said >&2; exit 3'], { encoding: 'utf8', timeout: 20_000 });
  assert.deepEqual([failed.status, failed.stderr], [3, 'said\n']);
});

/** The environment of a run whose `git` does `act` on any call containing `pattern` and hands the rest to the real one, under a short limit. `exec`, so the limit
 *  kills the sleep itself and no orphan outlives the case. */
function badGit(fx, pattern, act = 'exec sleep 30') {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = fs.mkdtempSync(path.join(fx.dir, 'bad-git-'));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${pattern}"*) ${act};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}`, BM_SPAWN_TIMEOUT_MS: '2000' };
}

test('a git that hangs or is killed is no answer: exit 1, never "no such branch" and never "not on the target"', () => {
  const { fx } = fromMain();
  const source = ['source', '290', '--base', 'main'];
  const inspect = ['inspect', '290', '--from', 'backlog/290', '--base', 'main'];
  const killed = 'kill -9 $$';
  for (const [args, pattern, act, said] of [
    [inspect, 'fetch', undefined, /fetch .*did not finish within 2 s/],
    [source, 'rev-parse --quiet', undefined, /rev-parse .*did not finish within 2 s/],
    [source, 'rev-parse --quiet', killed, /git rev-parse: ended by SIGKILL/],
    [inspect, 'merge-base', killed, /git merge-base: ended by SIGKILL/],
    [inspect, 'merge-tree', killed, /git merge-tree: ended by SIGKILL/]
  ]) {
    const r = carry(fx, args, fx.repo, badGit(fx, pattern, act));
    assert.deepEqual([r.status, r.out], [1, null], `${pattern}: ${r.err}`);
    assert.match(r.err, said);
  }
});
