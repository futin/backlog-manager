// Cases for `resolve.mjs`: the real CLI in a child process against a throwaway repository, run-state home and progress home. The rules the server keeps a copy
// of (which run an item belongs to, its reason, target, limit, red checks, saved refusals) are called in-process. Every fixture holds at least two items, so an
// answer that forgot to scope itself to one of them is wrong here.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ABORT_MARK,
  claimStale,
  limitOf,
  parkedIn,
  readRuns,
  reasonOf,
  refusalsOf,
  resolveHome,
  runById,
  sourceOf,
  targetOf,
  verificationRed,
  writeProgress
} from './resolve-lib.mjs';
import { runBounded } from './resolve.mjs';

const SCRIPT = fileURLToPath(new URL('./resolve.mjs', import.meta.url));
const ORCHESTRATE = fileURLToPath(new URL('../../backlog-orchestrate/tools/orchestrate.mjs', import.meta.url));
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// Whoever runs this suite is a Claude session of its own, with homes and an id that must not leak into a case.
const { CLAUDE_CODE_SESSION_ID: _id, BM_ORCH_HOME: _orch, BM_RESOLVE_PARKED_HOME: _home, BM_API_PORT: _port, ...CLEAN } = process.env;
const ENV = {
  ...CLEAN,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'maintenance.auto',
  GIT_CONFIG_VALUE_0: 'false'
};

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trimEnd();
}

// --- fixtures -----------------------------------------------------------------------------------------------------------------------------------------------

let made = 0;
let template = null;
/** A tracker-backed main checkout, an empty run-state home and an empty progress home. The repository is made once and copied. */
function fixture() {
  if (!template) {
    template = path.join(TMP, 'template');
    fs.mkdirSync(path.join(template, 'backlog'), { recursive: true });
    fs.writeFileSync(path.join(template, 'backlog', 'source.json'), '{"kind":"github","repo":"acme/web"}\n');
    git(template, 'init', '-q', '-b', 'main');
    git(template, 'add', '.');
    git(template, 'commit', '-q', '-m', 'one');
  }
  const dir = path.join(TMP, `fx-${(made += 1)}`);
  const repo = path.join(dir, 'repo');
  fs.cpSync(template, repo, { recursive: true });
  const key = encodeURIComponent(repo);
  const state = path.join(dir, 'orch', key);
  const progress = path.join(dir, 'home', key);
  fs.mkdirSync(path.join(state, 'runs'), { recursive: true });
  return { dir, repo, state, orch: path.join(dir, 'orch'), home: path.join(dir, 'home'), progress, lock: path.join(progress, 'lock') };
}

const A = 'run-20261201-100000';
const B = 'run-20261202-100000';
const C = 'run-20261203-100000';
const startOf = (runId) => `${runId.slice(4, 8)}-${runId.slice(8, 10)}-${runId.slice(10, 12)}T${runId.slice(13, 15)}:00:00.000Z`;

const row = (id, over = {}) => ({ id, title: `Item ${id}`, stage: 'parked', branch: `backlog/${id}`, worktree: null, fixLoops: 0, verification: [], ...over });
const runOf = (runId, queue, over = {}) => ({ runId, status: 'done', startedAt: startOf(runId), base: 'main', prTarget: null, queue, attention: [], ...over });

/** Writes a run file, `runs/<stem>.json` unless `file` says otherwise. */
function save(fx, run, file = path.join('runs', `${run.runId}.json`)) {
  fs.writeFileSync(path.join(fx.state, file), JSON.stringify({ project: fx.repo, ...run }));
}

function saveRefused(fx, dir, name, entries) {
  const logs = path.join(fx.state, dir, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, `${name}.refused.json`), JSON.stringify(entries));
}
const refused = (command, over = {}) => ({ tool_name: 'Bash', tool_use_id: 't', tool_input: { command }, kind: 'classifier', blocking: true, message: `no ${command}`, ...over });
const commands = (list) => list.map((entry) => entry.input.command);

const envOf = (fx, session, over = {}) => ({
  ...ENV,
  BM_ORCH_HOME: fx.orch,
  BM_RESOLVE_PARKED_HOME: fx.home,
  ...(session === null ? {} : { CLAUDE_CODE_SESSION_ID: session }),
  ...over
});

function cli(fx, session, args, cwd = fx.repo, over = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env: envOf(fx, session, over) });
  return { code: r.status, err: r.stderr, out: r.stdout ? JSON.parse(r.stdout) : null };
}

/** A run A with items 41 and 42 parked, and its session `s1` started. */
function started(over = {}) {
  const fx = fixture();
  save(fx, runOf(A, [row('41'), row('42')], over));
  const r = cli(fx, 's1', ['start', '--run', A]);
  assert.equal(r.code, 0, r.err || JSON.stringify(r.out));
  return fx;
}

const fileOf = (fx, runId = A) => path.join(fx.progress, `${runId}.json`);
const progressOf = (fx, runId = A) => JSON.parse(fs.readFileSync(fileOf(fx, runId), 'utf8'));
const itemOf = (fx, id) => progressOf(fx).items.find((item) => item.id === id);
const lockOf = (fx) => JSON.parse(fs.readFileSync(fx.lock, 'utf8'));
const lockBy = (fx, sessionId, age) => {
  fs.mkdirSync(fx.progress, { recursive: true });
  fs.writeFileSync(fx.lock, JSON.stringify({ sessionId, at: new Date(Date.now() - age).toISOString() }));
};

/** Runs `act` and asserts that the progress file came through byte for byte. */
function unchanged(fx, act) {
  const before = fs.readFileSync(fileOf(fx), 'utf8');
  const result = act();
  assert.equal(fs.readFileSync(fileOf(fx), 'utf8'), before, 'the progress file changed');
  return result;
}

const runsOf = (fx) => {
  const saved = process.env.BM_ORCH_HOME;
  process.env.BM_ORCH_HOME = fx.orch;
  try {
    return readRuns(fx.repo);
  } finally {
    if (saved === undefined) delete process.env.BM_ORCH_HOME;
    else process.env.BM_ORCH_HOME = saved;
  }
};
const listed = (fx, runId) => {
  const runs = runsOf(fx);
  return parkedIn(runs, runById(runs, runId));
};

// --- start --------------------------------------------------------------------------------------------------------------------------------------------------

test('start takes the lock and lists every parked item as checking', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('42'), row('40', { stage: 'merged' }), row('#41')], { fixLoopLimit: 4 }));
  const r = cli(fx, 's1', ['start', '--run', A]);
  assert.deepEqual([r.code, r.out], [0, { project: fx.repo, runId: A, target: 'main', limit: 4, items: ['42', '41'] }]);
  const { startedAt, updatedAt, items, ...rest } = progressOf(fx);
  assert.deepEqual(rest, { project: fx.repo, runId: A, sessionId: 's1', questions: 0 });
  assert.equal(startedAt, updatedAt);
  assert.ok(Date.now() - Date.parse(startedAt) < MINUTE);
  assert.deepEqual(items, ['42', '41'].map((id) => ({ id, state: 'checking', note: null, pr: null, loop: null, loops: null, at: startedAt })));
  assert.equal(lockOf(fx).sessionId, 's1');
});

test('start from inside a linked worktree is the main checkout\'s project', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('41'), row('42')]));
  const tree = path.join(fx.repo, '.worktrees', 'x');
  git(fx.repo, 'worktree', 'add', '-q', '--detach', tree);
  const r = cli(fx, 's1', ['start', '--run', A], tree);
  assert.deepEqual([r.code, r.out.project], [0, fx.repo]);
});

test('without a session id the lock and the file record null, and that caller holds them', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('41'), row('42')]));
  assert.equal(cli(fx, null, ['start', '--run', A]).code, 0);
  assert.deepEqual([lockOf(fx).sessionId, progressOf(fx).sessionId], [null, null]);
  assert.equal(cli(fx, null, ['set', '41', '--run', A, '--state', 'working']).code, 0);
  assert.equal(cli(fx, 's2', ['set', '41', '--run', A, '--state', 'working']).code, 3);
});

for (const bad of ['20261201-100000', 'run-2026-1', `${A}-2`, `../${A}`, `${A}\n`]) {
  test(`start refuses the run id ${JSON.stringify(bad)} as a usage error`, () => {
    const fx = fixture();
    const r = cli(fx, 's1', ['start', '--run', bad]);
    assert.equal(r.code, 2);
    assert.match(r.err, /usage: resolve\.mjs/);
    assert.equal(fs.existsSync(fx.home), false);
  });
}

const REFUSED = [
  ['a run that is not on disk', () => {}, /no run run-20261201-100000/],
  ['a live run', (fx) => save(fx, runOf(A, [row('41'), row('42')], { status: 'running' }), 'run.json'), /is running/],
  ['a paused run', (fx) => save(fx, runOf(A, [row('41'), row('42')], { status: 'paused' }), 'run.json'), /is paused/],
  [
    'a file-backed project',
    (fx) => {
      save(fx, runOf(A, [row('bug-1'), row('bug-2')]));
      fs.rmSync(path.join(fx.repo, 'backlog', 'source.json'));
    },
    /tracker/
  ],
  ['a run with no parked item left', (fx) => save(fx, runOf(A, [row('41', { stage: 'merged' }), row('42', { stage: 'skipped' })])), /no parked item/]
];
for (const [name, arrange, why] of REFUSED) {
  test(`start refuses ${name} and leaves nothing behind`, () => {
    const fx = fixture();
    arrange(fx);
    const r = cli(fx, 's1', ['start', '--run', A]);
    assert.equal(r.code, 3, r.err);
    assert.match(r.out.why, why);
    assert.equal(fs.existsSync(fx.home), false);
  });
}

test('start again after a finished session starts the file over', () => {
  const fx = started();
  cli(fx, 's1', ['ask', '--run', A, '--questions', '3', '41']);
  cli(fx, 's1', ['set', '41', '--run', A, '--state', 'pr-open', '--pr', 'https://github.com/acme/web/pull/7', '--loop', '1', '--loops', '2']);
  cli(fx, 's1', ['set', '42', '--run', A, '--state', 'left', '--note', 'not answered']);
  assert.equal(cli(fx, 's1', ['finish', '--run', A]).code, 0);
  assert.equal(cli(fx, 's2', ['start', '--run', A]).code, 0);
  const again = progressOf(fx);
  assert.deepEqual([again.sessionId, again.questions], ['s2', 0]);
  for (const { at, ...item } of again.items) {
    assert.equal(at, again.startedAt);
    assert.deepEqual(item, { id: item.id, state: 'checking', note: null, pr: null, loop: null, loops: null });
  }
});

// --- which run an item belongs to ---------------------------------------------------------------------------------------------------------------------------

test('an item parked again without a branch is the newer run\'s, with the older run\'s reason, branch and loops', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('863', { fixLoops: 2 }), row('864')], { attention: [{ id: '863', kind: 'fix-exhausted', detail: 'real' }] }));
  const again = row('863', { branch: null, fixLoops: 0 });
  save(fx, runOf(B, [again, row('865')], { attention: [{ id: '863', kind: 'parked', detail: 'leftover worktree' }] }));
  assert.deepEqual([listed(fx, A), listed(fx, B)], [['864'], ['863', '865']]);
  const runs = runsOf(fx);
  const from = sourceOf(runs, '863', runById(runs, B));
  assert.equal(from.run.runId, A);
  assert.deepEqual(reasonOf(from.run, '863'), { kind: 'fix-exhausted', reason: 'real' });
});

test('an item from before the project moved to GitHub is no parked item: its id names no issue', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('bug-3'), row('#41'), row('task-12')]));
  assert.deepEqual(listed(fx, A), ['41']);
  save(fx, runOf(A, [row('bug-3'), row('task-12')]));
  const r = cli(fx, 's1', ['start', '--run', A]);
  assert.deepEqual([r.code, /no parked item/.test(r.out.why)], [3, true]);
});

test('an item no run recorded a branch for keeps the asked run as its source', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('41', { branch: null }), row('42')], { attention: [{ id: '41', kind: 'parked', detail: 'older' }] }));
  save(fx, runOf(B, [row('41', { branch: null }), row('43')], { attention: [{ id: '41', kind: 'parked', detail: 'newer' }] }));
  const runs = runsOf(fx);
  assert.equal(sourceOf(runs, '41', runById(runs, B)).run.runId, B);
});

test('an item a later run finished is parked nowhere, one it only skipped still is', () => {
  const fx = fixture();
  save(fx, runOf(A, ['1', '2', '3', '4', '5'].map((id) => row(id))));
  const later = { 1: 'branched', 2: 'merged', 3: 'queued', 4: 'skipped', 5: 'ungroomed' };
  save(fx, runOf(C, Object.entries(later).map(([id, stage]) => row(id, { stage, branch: null }))), 'run.json');
  assert.deepEqual([listed(fx, A), listed(fx, C)], [['3', '4', '5'], []]);
});

test('two files with one run id are two runs, and the id means the newer', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('41'), row('42')]));
  save(fx, runOf(A, [row('41'), row('43')]), path.join('runs', `${A}-2.json`));
  assert.deepEqual(listed(fx, A), ['41', '43']);
  // The older file still holds item 42, and no run id reaches it any more: it is listed nowhere rather than under a run it is not in.
  assert.deepEqual(runsOf(fx).map(({ file }) => path.basename(file)), [`${A}-2.json`, `${A}.json`]);
  // Numbers, not names: by name `-3` sorts after `-2`, which is the older, and `-10` before it.
  save(fx, runOf(A, [row('41'), row('44')]), path.join('runs', `${A}-3.json`));
  assert.deepEqual(listed(fx, A), ['41', '44']);
  save(fx, runOf(A, [row('41'), row('45')]), path.join('runs', `${A}-10.json`));
  assert.deepEqual(listed(fx, A), ['41', '45']);
});

test('a run file that does not parse is skipped, not fatal', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('41'), row('42')]));
  fs.writeFileSync(path.join(fx.state, 'runs', `${B}.json`), '{"runId":');
  const r = cli(fx, 's1', ['start', '--run', A]);
  assert.equal(r.code, 0);
  assert.match(r.err, new RegExp(`${B}\\.json`));
});

// --- the reason, the target, the limit, the checks ----------------------------------------------------------------------------------------------------------

test('the reason is the newest entry abort did not write', () => {
  const abort = `worktree /w and branch backlog/41 were ${ABORT_MARK} (not removed)`;
  const attention = [
    { id: '41', kind: 'fix-exhausted', detail: 'one' },
    { id: '41', kind: 'fix-exhausted', detail: 'two' },
    { id: '42', kind: 'parked', detail: 'another item' },
    { id: '41', kind: 'needs-answers', detail: 'a question' },
    { id: '41', kind: 'parked', detail: abort }
  ];
  const run = runOf(A, [row('41'), row('42')], { attention });
  assert.deepEqual(reasonOf(run, '41'), { kind: 'fix-exhausted', reason: 'two' });
  assert.deepEqual(reasonOf({ ...run, attention: attention.slice(4) }, '41'), { kind: null, reason: null });
  assert.deepEqual(reasonOf({ ...run, attention: undefined }, '41'), { kind: null, reason: null });
});

test('abort\'s own entries carry the words that tell them apart', () => {
  const source = fs.readFileSync(ORCHESTRATE, 'utf8');
  const body = source.slice(source.indexOf('\nfunction cmdAbort() {'));
  const kept = body.slice(body.indexOf('if (KEPT_BY_ABORT_STAGES.has(item.stage)) {'), body.indexOf('keptItemIds.push(item.id);'));
  assert.ok(kept.length > 100 && kept.length < 2000, 'cmdAbort no longer has the branch this reads');
  assert.ok(kept.includes(ABORT_MARK), `cmdAbort's entry for a kept parked item no longer says ${ABORT_MARK}`);
});

test('the target is the pull request\'s, else the base; the limit is the run\'s, else 2', () => {
  assert.equal(targetOf(runOf(A, [], { base: `backlog/${A}`, prTarget: 'develop' })), 'develop');
  assert.equal(targetOf(runOf(A, [], { base: 'main' })), 'main');
  assert.equal(limitOf(runOf(A, [], { fixLoopLimit: 4 })), 4);
  assert.equal(limitOf(runOf(A, [])), 2);
});

test('the last row of each command decides whether the checks were red', () => {
  const rows = (text) => text.split(' ').map((word) => ({ cmd: word[0], ok: word[1] === '+' }));
  assert.equal(verificationRed({ verification: rows('a- b+ a+ b+') }), false);
  assert.equal(verificationRed({ verification: rows('a- b+ a- b+') }), true);
  assert.equal(verificationRed({ verification: [] }), false);
  assert.equal(verificationRed({}), false);
});

test('the refused calls come from the logs beside the run file, by its own name', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('41'), row('42')]));
  save(fx, runOf(A, [row('41'), row('42')]), path.join('runs', `${A}-2.json`));
  save(fx, runOf(B, [row('43'), row('44')]));
  save(fx, runOf(C, [row('45'), row('46')]), 'run.json');
  saveRefused(fx, path.join('runs', A), '41', [refused('older file')]);
  saveRefused(fx, path.join('runs', `${A}-2`), '41-fix-10', [refused('fix ten')]);
  saveRefused(fx, path.join('runs', `${A}-2`), '41-fix-2', [refused('fix two')]);
  saveRefused(fx, path.join('runs', `${A}-2`), '41', [refused('first'), refused('harmless', { blocking: false })]);
  saveRefused(fx, path.join('runs', `${A}-2`), '42', [refused('another item')]);
  saveRefused(fx, path.join('runs', `${A}-2`), '410', [refused('another item whose id begins the same')]);
  saveRefused(fx, '.', '45', [refused('current')]);
  const runs = runsOf(fx);
  assert.deepEqual(commands(refusalsOf(runById(runs, A), '41')), ['first', 'fix two', 'fix ten']);
  assert.deepEqual(refusalsOf(runById(runs, A), '42'), [{ tool: 'Bash', input: { command: 'another item' }, message: 'no another item' }]);
  assert.deepEqual(commands(refusalsOf(runById(runs, C), '45')), ['current']);
  assert.deepEqual(refusalsOf(runById(runs, B), '43'), []);
  assert.deepEqual(refusalsOf(runById(runs, C), '46'), []);
});

// --- the lock -----------------------------------------------------------------------------------------------------------------------------------------------

test('a held lock refuses a second session, by name, and leaves the first one\'s file alone', () => {
  const fx = started();
  save(fx, runOf(B, [row('43'), row('44')]));
  for (const runId of [A, B]) {
    const r = unchanged(fx, () => cli(fx, 's2', ['start', '--run', runId]));
    assert.equal(r.code, 3);
    assert.match(r.out.why, /\bs1\b/);
  }
  assert.equal(fs.existsSync(fileOf(fx, B)), false);
  assert.equal(lockOf(fx).sessionId, 's1');
});

test('--reclaim takes the lock from the session it names and from no other', () => {
  const fx = started();
  assert.equal(unchanged(fx, () => cli(fx, 's2', ['start', '--run', A, '--reclaim', 's9'])).code, 3);
  assert.equal(cli(fx, 's2', ['start', '--run', A, '--reclaim', 's1']).code, 0);
  assert.deepEqual([lockOf(fx).sessionId, progressOf(fx).sessionId], ['s2', 's2']);
});

test('a lock three hours without a write is free, one renewed before that is not', () => {
  const fx = started();
  lockBy(fx, 's1', 3 * HOUR - MINUTE);
  assert.equal(cli(fx, 's1', ['set', '41', '--run', A, '--state', 'working']).code, 0);
  assert.ok(Date.now() - Date.parse(lockOf(fx).at) < MINUTE, 'set did not renew the lock');
  assert.equal(cli(fx, 's2', ['start', '--run', A]).code, 3);
  lockBy(fx, 's1', 3 * HOUR - MINUTE);
  assert.equal(cli(fx, 's1', ['ask', '--run', A, '--questions', '1', '41']).code, 0);
  assert.ok(Date.now() - Date.parse(lockOf(fx).at) < MINUTE, 'ask did not renew the lock');
  lockBy(fx, 's1', 3 * HOUR + MINUTE);
  assert.equal(cli(fx, 's2', ['start', '--run', A]).code, 0);
  assert.equal(lockOf(fx).sessionId, 's2');
  assert.deepEqual(fs.readdirSync(fx.progress).sort(), ['lock', `${A}.json`]);
});

test('while another session holds the lock nothing is written', () => {
  const fx = started();
  lockBy(fx, 's2', MINUTE);
  for (const args of [
    ['ask', '--run', A, '--questions', '1', '41'],
    ['set', '41', '--run', A, '--state', 'working'],
    ['finish', '--run', A]
  ]) {
    const r = unchanged(fx, () => cli(fx, 's1', args));
    assert.equal(r.code, 3, args[0]);
    assert.match(r.out.why, /\bs2\b/);
  }
  assert.equal(lockOf(fx).sessionId, 's2');
});

test('with no lock only a second finish by the same session is fine', () => {
  const fx = started();
  assert.equal(cli(fx, 's1', ['finish', '--run', A]).code, 0);
  assert.equal(fs.existsSync(fx.lock), false);
  assert.equal(unchanged(fx, () => cli(fx, 's1', ['finish', '--run', A])).code, 0);
  assert.equal(unchanged(fx, () => cli(fx, 's2', ['finish', '--run', A])).code, 3);
  assert.equal(unchanged(fx, () => cli(fx, 's1', ['ask', '--run', A, '--questions', '1', '41'])).code, 3);
  assert.equal(unchanged(fx, () => cli(fx, 's1', ['set', '41', '--run', A, '--state', 'working'])).code, 3);
  assert.equal(fs.existsSync(fx.lock), false);
});

test('holding the lock for one run gives no hand in another run\'s file', () => {
  const fx = started();
  save(fx, runOf(B, [row('43'), row('44')]));
  cli(fx, 's1', ['finish', '--run', A]);
  assert.equal(cli(fx, 's2', ['start', '--run', B]).code, 0);
  assert.equal(unchanged(fx, () => cli(fx, 's2', ['set', '41', '--run', A, '--state', 'working'])).code, 3);
  assert.equal(unchanged(fx, () => cli(fx, 's2', ['finish', '--run', A])).code, 3);
  assert.equal(cli(fx, 's2', ['finish', '--run', C]).code, 3);
  assert.equal(lockOf(fx).sessionId, 's2');
});

test('claimStale gives back a lock that was written after it was judged', () => {
  const fx = started();
  assert.equal(claimStale(fx.lock, '{"at":"old"}'), null);
  assert.equal(lockOf(fx).sessionId, 's1');
});

// --- ask, set, finish ---------------------------------------------------------------------------------------------------------------------------------------

test('ask marks the named items and records how many questions wait', () => {
  const fx = started();
  assert.equal(cli(fx, 's1', ['ask', '--run', A, '--questions', '2', '42']).code, 0);
  assert.equal(progressOf(fx).questions, 2);
  assert.deepEqual([itemOf(fx, '41').state, itemOf(fx, '42').state], ['checking', 'asks']);
});

test('set records a state, a note, a link and a loop on one item', () => {
  const fx = started();
  const before = itemOf(fx, '42');
  assert.equal(cli(fx, 's1', ['set', '41', '--run', A, '--state', 'working', '--loops', '4']).code, 0);
  assert.equal(cli(fx, 's1', ['set', '#41', '--run', A, '--state', 'working', '--loop', '3']).code, 0);
  assert.deepEqual([itemOf(fx, '41').loop, itemOf(fx, '41').loops], [3, 4]);
  assert.equal(cli(fx, 's1', ['set', '41', '--run', A, '--state', 'pr-open', '--pr', 'https://github.com/acme/web/pull/7', '--note', 'two\n lines']).code, 0);
  const { at, ...item } = itemOf(fx, '41');
  assert.deepEqual(item, { id: '41', state: 'pr-open', note: 'two lines', pr: 'https://github.com/acme/web/pull/7', loop: 3, loops: 4 });
  assert.ok(Date.now() - Date.parse(at) < MINUTE);
  assert.deepEqual(itemOf(fx, '42'), before);
});

test('a note belongs to the state it was given with', () => {
  const fx = started();
  cli(fx, 's1', ['set', '41', '--run', A, '--state', 'left', '--note', 'push main']);
  assert.equal(itemOf(fx, '41').note, 'push main');
  cli(fx, 's1', ['set', '41', '--run', A, '--state', 'working']);
  assert.equal(itemOf(fx, '41').note, null);
});

test('a note in words nobody here chose comes from a file', () => {
  const fx = started();
  const file = path.join(fx.dir, 'note.txt');
  fs.writeFileSync(file, "it's `red`:\n $(id) \n");
  assert.equal(cli(fx, 's1', ['set', '41', '--run', A, '--state', 'left', '--note-file', file]).code, 0);
  assert.equal(itemOf(fx, '41').note, "it's `red`: $(id)");
});

const USAGE = [
  ['set with a note file that is not there', ['set', '41', '--run', A, '--state', 'left', '--note-file', '/no/such/file']],
  ['set with a note and a note file', ['set', '41', '--run', A, '--state', 'left', '--note', 'x', '--note-file', '/dev/null']],
  ['set to left with an empty note file', ['set', '41', '--run', A, '--state', 'left', '--note-file', '/dev/null']],
  ['set with an unknown state', ['set', '41', '--run', A, '--state', 'done']],
  ['set with no state', ['set', '41', '--run', A]],
  ['set on an item that is not in the file', ['set', '99', '--run', A, '--state', 'working']],
  ['set with two items', ['set', '41', '42', '--run', A, '--state', 'working']],
  ['set with loop 0', ['set', '41', '--run', A, '--state', 'working', '--loop', '0']],
  ['set with a loop past its count', ['set', '41', '--run', A, '--state', 'working', '--loop', '5', '--loops', '4']],
  ['set to left without a note', ['set', '41', '--run', A, '--state', 'left']],
  ['set to pr-open without a link', ['set', '41', '--run', A, '--state', 'pr-open']],
  ['set with a link to another host', ['set', '41', '--run', A, '--state', 'pr-open', '--pr', 'https://example.com/acme/web/pull/7']],
  ['set with a link that is no pull request', ['set', '41', '--run', A, '--state', 'pr-open', '--pr', 'https://github.com/acme/web/issues/7']],
  ['set with a link that goes on', ['set', '41', '--run', A, '--state', 'pr-open', '--pr', 'https://github.com/acme/web/pull/7/files']],
  ['set with a flag it does not know', ['set', '41', '--run', A, '--state', 'working', '--force', 'x']],
  ['ask on an item that is not in the file', ['ask', '--run', A, '--questions', '1', '41', '99']],
  ['ask without items', ['ask', '--run', A, '--questions', '1']],
  ['ask with no question', ['ask', '--run', A, '--questions', '0', '41']],
  ['an unknown command', ['drop', '--run', A]],
  ['no run', ['finish']]
];
test('a usage error exits 2 and changes nothing', async (t) => {
  const fx = started();
  for (const [name, args] of USAGE) {
    await t.test(name, () => {
      const r = unchanged(fx, () => cli(fx, 's1', args));
      assert.equal(r.code, 2, r.err || JSON.stringify(r.out));
      assert.match(r.err, /usage: resolve\.mjs/);
    });
  }
});

test('a loop past the count already recorded is refused too', () => {
  const fx = started();
  cli(fx, 's1', ['set', '41', '--run', A, '--state', 'working', '--loops', '2']);
  assert.equal(unchanged(fx, () => cli(fx, 's1', ['set', '41', '--run', A, '--state', 'working', '--loop', '3'])).code, 2);
});

test('finish releases the lock and leaves no item half way', () => {
  const fx = started();
  cli(fx, 's1', ['set', '41', '--run', A, '--state', 'pr-open', '--pr', 'https://github.com/acme/web/pull/7']);
  cli(fx, 's1', ['set', '42', '--run', A, '--state', 'working', '--loop', '1', '--loops', '2']);
  const kept = itemOf(fx, '41');
  assert.deepEqual(cli(fx, 's1', ['finish', '--run', A]).out, { released: true, left: ['42'] });
  assert.equal(fs.existsSync(fx.lock), false);
  assert.deepEqual(itemOf(fx, '41'), kept);
  assert.deepEqual([itemOf(fx, '42').state, itemOf(fx, '42').note], ['left', 'not finished']);
});

test('a write that dies half way leaves the old file whole', () => {
  const fx = started();
  const file = fileOf(fx);
  const rename = fs.renameSync;
  let temp = null;
  fs.renameSync = (from) => {
    temp = from;
    throw new Error('killed');
  };
  try {
    unchanged(fx, () => assert.throws(() => writeProgress(file, { items: [] }), /killed/));
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(path.dirname(temp), path.dirname(file));
  assert.deepEqual(fs.readdirSync(fx.progress).sort(), ['lock', `${A}.json`]);
});

test('the progress home is the override, else under the person\'s home', () => {
  assert.equal(resolveHome({ BM_RESOLVE_PARKED_HOME: '/x' }), '/x');
  assert.equal(resolveHome({}), path.join(os.homedir(), '.backlog-manager', 'resolve-parked'));
});

// --- check --------------------------------------------------------------------------------------------------------------------------------------------------

/** The board's API as `backlog.mjs show` reads it: `issues` by number, and a 500 for a body in `broken`. */
async function api(t, project, issues, broken = [], silent = []) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(body);
    if (url.pathname === '/api/items') {
      const items = Object.entries(issues).map(([n, { claim: _claim, ...item }]) => ({
        id: `#${n}`,
        projectPath: project,
        path: `gh:acme/web#${n}`,
        status: 'open',
        updated: '2026-12-01T00:00:00Z',
        ...item
      }));
      return send(200, JSON.stringify({ items }));
    }
    if (url.pathname === '/api/items/body') {
      const n = url.searchParams.get('path').split('#')[1];
      if (silent.includes(n)) return undefined;
      return broken.includes(n) ? send(500, '{"error":"no body"}') : send(200, 'the body');
    }
    if (url.pathname === '/api/items/claim') return send(200, JSON.stringify(issues[url.searchParams.get('id').slice(1)].claim ?? null));
    return send(404, '{"error":"no route"}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return String(server.address().port);
}

/** `check`, without blocking this process: the API above answers from its event loop. */
function check(fx, port, runId = A, over = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, 'check', '--run', runId], { cwd: fx.repo, env: envOf(fx, 's1', { BM_API_PORT: port, ...over }) });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('close', (code) => resolve({ code, err, out: out ? JSON.parse(out) : null }));
  });
}

const claimOf = (session, age, over = {}) => ({
  commentId: 1,
  record: { v: 1, session, host: 'a@b', phase: 'execute', at: '2026-12-01T00:00:00Z', heartbeat: new Date(Date.now() - age).toISOString(), ...over }
});

/** `fx` with a bare origin and a committed parked branch for each id. */
function withOrigin(fx, ids) {
  const origin = path.join(fx.dir, 'origin.git');
  git(fx.dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(fx.repo, 'remote', 'add', 'origin', origin);
  git(fx.repo, 'push', '-q', 'origin', 'main');
  for (const id of ids) {
    git(fx.repo, 'switch', '-q', '-c', `backlog/${id}`, 'main');
    fs.writeFileSync(path.join(fx.repo, `${id}.txt`), id);
    git(fx.repo, 'add', '.');
    git(fx.repo, 'commit', '-q', '-m', `${id}: work`);
  }
  git(fx.repo, 'switch', '-q', 'main');
  return git(fx.repo, 'rev-parse', 'main');
}

test('check gathers what the item, the run and the branch say, and one unreadable item spoils no other', async (t) => {
  const fx = fixture();
  const cutCommit = withOrigin(fx, ['41', '43']);
  const verification = [{ cmd: 'pnpm test', ok: false }];
  const attention = [{ id: '41', kind: 'fix-exhausted', detail: 'still red' }];
  const prUrl = 'https://github.com/o/r/pull/9';
  const run = { fixLoopLimit: 3, attention, prUrl };
  save(fx, runOf(A, [row('41', { fixLoops: 3, verification, cutCommit, worktree: '/w/41' }), row('42', { branch: null, title: 'From the run' })], run));
  save(fx, runOf(B, [row('41', { branch: null }), row('42', { branch: null, title: 'From the run' }), row('43', { cutCommit })]));
  saveRefused(fx, path.join('runs', A), '41', [refused('git push')]);
  const reviews = path.join(fx.state, 'runs', A, 'reviews');
  fs.mkdirSync(reviews);
  for (const name of ['41-2.md', '41-10.md', '41-10.g1.md', '41-11.check-C1.md', '141-12.md']) fs.writeFileSync(path.join(reviews, name), '');
  const heartbeat = claimOf('s7', MINUTE);
  const port = await api(
    t,
    fx.repo,
    { 41: { title: 'From the tracker', claim: heartbeat, inReview: true }, 42: { title: 'Unread' }, 43: { title: 'Third', status: 'done', claim: claimOf('s8', HOUR) } },
    ['42']
  );
  const r = await check(fx, port, B);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.existsSync(fx.home), false);
  assert.deepEqual(r.out.items.map((item) => item.id), ['41', '42', '43']);
  const [first, second, third] = r.out.items;
  const { carry, ...facts } = first;
  assert.deepEqual(facts, {
    id: '41',
    title: 'From the tracker',
    issue: 'open',
    claim: { session: 's7', host: 'a@b', heartbeat: heartbeat.record.heartbeat, fresh: true },
    inReview: true,
    sourceRun: A,
    kind: 'fix-exhausted',
    reason: 'still red',
    fixLoops: 3,
    fixLoopLimit: 3,
    verificationRed: true,
    refusals: [{ tool: 'Bash', input: { command: 'git push' }, message: 'no git push' }],
    runPull: prUrl,
    review: path.join(reviews, '41-10.md'),
    branch: 'backlog/41',
    worktree: '/w/41',
    from: 'backlog/41',
    diverged: false,
    leftOut: false
  });
  assert.deepEqual([carry.verdict, carry.from, carry.base, carry.commits.length], ['ready', 'backlog/41', 'main', 1]);
  assert.deepEqual(second, {
    id: '42',
    title: 'From the run',
    issue: 'unknown',
    claim: null,
    inReview: null,
    sourceRun: B,
    kind: null,
    reason: null,
    fixLoops: 0,
    fixLoopLimit: 2,
    verificationRed: false,
    refusals: [],
    runPull: null,
    review: null,
    branch: null,
    worktree: null,
    from: null,
    diverged: false,
    leftOut: false,
    carry: null
  });
  assert.match(r.err, /42: .*no body/);
  assert.deepEqual([third.issue, third.claim.fresh, third.inReview, third.carry.verdict], ['closed', false, false, 'ready']);
});

test('check says so when git cannot answer, and reads a released claim as none', async (t) => {
  const fx = fixture();
  withOrigin(fx, ['41', '42']);
  git(fx.repo, 'remote', 'set-url', 'origin', path.join(fx.dir, 'gone.git'));
  save(fx, runOf(A, [row('41'), row('42')]));
  const released = claimOf('s7', MINUTE, { released: { at: '2026-12-01T00:00:00Z', reason: 'finished', by: 's7' } });
  const r = await check(fx, await api(t, fx.repo, { 41: { title: 'x', claim: released }, 42: { title: 'y' } }));
  assert.equal(r.code, 0, r.err);
  for (const item of r.out.items) {
    assert.deepEqual([item.issue, item.claim, item.from, item.carry.verdict], ['open', null, null, null]);
    assert.match(item.carry.why, /gone\.git/);
  }
});

test('check reads a claim the board itself started as held however long it is silent, and no other old one', async (t) => {
  const fx = fixture();
  withOrigin(fx, ['41', '42', '43']);
  save(fx, runOf(A, [row('41'), row('42'), row('43')]));
  const holder = (session, over = {}) => ({ session, host: 'a@b', heartbeat: '2026-12-01T00:00:00Z', ...over });
  const r = await check(fx, await api(t, fx.repo, {
    // It waits for an answer, and a session that waits sends no heartbeat.
    41: { title: 'x', claim: claimOf('s7', HOUR), holder: holder('s7', { dispatched: true }) },
    42: { title: 'y', claim: claimOf('s8', HOUR), holder: holder('s8') },
    // The list is older than the claim: somebody else took the item since.
    43: { title: 'z', claim: claimOf('s9', HOUR), holder: holder('s7', { dispatched: true }) }
  }));
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.items.map((item) => item.claim.fresh), [true, false, false]);
});

test('check refuses the runs start refuses', async () => {
  const fx = fixture();
  assert.equal((await check(fx, '1')).code, 3);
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
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}`, BM_SPAWN_TIMEOUT_MS: '5000' };
}

test('a git that hangs stops start by name, before any lock is taken', () => {
  const fx = fixture();
  save(fx, runOf(A, [row('41')]));
  const r = cli(fx, 's1', ['start', '--run', A], fx.repo, badGit(fx, 'worktree list'));
  assert.deepEqual([r.code, r.out], [1, null]);
  assert.match(r.err, /git worktree list --porcelain did not finish within 5 s/);
  assert.equal(fs.existsSync(fx.lock), false);
});

test('check says which program did not answer, and one that hangs spoils no other item', async (t) => {
  const fx = fixture();
  withOrigin(fx, ['41', '42']);
  save(fx, runOf(A, [row('41'), row('42')]));
  const port = await api(t, fx.repo, { 41: { title: 'x', claim: claimOf('s7', MINUTE) }, 42: { title: 'y' } }, [], ['41']);
  const r = await check(fx, port, A, badGit(fx, 'inspect-nothing'));
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /^41: its issue could not be read: backlog\.mjs show 41 --json did not finish within 5 s$/m);
  assert.deepEqual(r.out.items.map((item) => [item.issue, item.claim, item.carry.verdict]), [['unknown', null, 'ready'], ['open', null, 'ready']]);

  const deaf = await check(fx, await api(t, fx.repo, { 41: { title: 'x' }, 42: { title: 'y' } }), A, badGit(fx, 'fetch'));
  assert.equal(deaf.code, 0, deaf.err);
  for (const item of deaf.out.items) {
    // The branch was found; what it holds was not, and that is said in words, never as "nothing there".
    assert.deepEqual([item.issue, item.from, item.carry.verdict], ['open', `backlog/${item.id}`, null]);
    assert.match(item.carry.why, /fetch .*did not finish within 5 s/);
  }
});
