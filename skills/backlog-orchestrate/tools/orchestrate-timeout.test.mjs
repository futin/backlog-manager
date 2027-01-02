// What a command does when a program it started never answers: the runner's own contract, and every branch where "no answer" must not read as "no" (#913).
// orchestrate.mjs's suite is split across the orchestrate*.test.mjs files beside it, because `node --test` runs files in parallel and the tests inside one
// file one after another (#390). The shared harness is orchestrate-test-lib.mjs. A new case goes into the file for its topic; a file that grows past ~60 s
// on an idle run is split again rather than grown — docs/subsystems/invariants.md, "Where a test file sits decides which runner executes it".
//
// These cases sit together rather than beside the commands they exercise because each one waits its limit out for real: here that costs one file's wall
// clock, in the cleanup, merge and control suites it would lengthen three.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// The namespace import is for exports a later case reaches for by name, so a missing export fails ITS case rather
// than the whole file's link step.
import * as orch from './orchestrate.mjs';
import {
  MC_ID,
  SCRIPT,
  TEST_SESSION_ID,
  assertRefused,
  basedFixture,
  branchList,
  commitEverything,
  gitOk,
  mergeCheck,
  mergeCheckFixture,
  readRunJson,
  run,
  runFile,
  seedReadyTask,
  stageOf,
  treeListing
} from './orchestrate-test-lib.mjs';

// Long enough that a healthy git or node on a loaded machine never reaches it, short enough that a case is over in seconds.
const LIMIT_MS = 2000;
const NO_ANSWER = /did not finish within 2 s/;

/**
 * Runs one command with `program` replaced on PATH by a script that hangs when its arguments contain one of `patterns`, and passes every other call to the
 * real program. `first` is shell run before the hang, for a program that did its work and then stalled. The hang `exec`s its sleep, so the kill at the limit
 * reaches the sleep itself and leaves nothing behind.
 */
function runHanging(fx, { program = 'git', patterns, first = ':', env = {} }, ...args) {
  const bin = path.join(fx.home, 'hanging-bin');
  fs.mkdirSync(bin, { recursive: true });
  const real = spawnSync('which', [program], { encoding: 'utf8' }).stdout.trim();
  const shim = path.join(bin, program);
  const cases = patterns.map((pattern) => `*${JSON.stringify(pattern)}*`).join('|');
  fs.writeFileSync(shim, `#!/bin/sh\nreal=${JSON.stringify(real)}\ncase "$*" in ${cases}) ${first}; exec sleep 30 ;; esac\nexec "$real" "$@"\n`);
  fs.chmodSync(shim, 0o755);
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    cwd: fx.project,
    env: {
      ...process.env,
      BM_ORCH_HOME: fx.home,
      BM_ORCH_CONTROL_HOME: `${fx.home}-control`,
      CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID,
      BM_MACHINE_NAME: '',
      BM_SPAWN_TIMEOUT_MS: String(LIMIT_MS),
      BM_WORKTREE_TIMEOUT_MS: String(LIMIT_MS),
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      ...env
    }
  });
}

const jsonOf = (out) => {
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout.trim());
};

const treeOf = (fx, id = MC_ID) => path.join(fx.project, '.worktrees', id);

/** An item whose branch is really merged into the base tree `merge-check` recorded, staged `merged` — what `cleanup` runs after. */
function mergedFixture(t) {
  const fx = mergeCheckFixture(t);
  const verdict = jsonOf(mergeCheck(fx, MC_ID));
  assert.equal(verdict.verdict, 'merge');
  gitOk(verdict.baseTree, 'merge', '--no-ff', '--no-edit', `backlog/${MC_ID}`);
  assert.equal(run(fx.project, fx.home, 'stage', MC_ID, 'merged').status, 0);
  return fx;
}

/** A run with `ids` staged `dispatched`, each with a real worktree and branch and no `phase:` marker, so an abort tears every one of them down. */
function dispatchedFixture(t, ids) {
  const fx = mergeCheckFixture(t, { ids });
  for (const id of ids) {
    const staged = run(fx.project, fx.home, 'stage', id, 'dispatched', '--worktree', treeOf(fx, id), '--branch', `backlog/${id}`);
    assert.equal(staged.status, 0, staged.stderr);
  }
  return fx;
}

test('the runner refuses a call without a limit, and names the command and the limit of one that hit it', () => {
  for (const timeout of [undefined, 0, -1, 1.5, '60000']) {
    assert.throws(() => orch.runBounded('git', ['--version'], { timeout }), /git was started without a time limit/, `timeout ${timeout}`);
  }
  assert.throws(
    () => orch.runBounded('sleep', ['30'], { timeout: 300 }),
    (e) => e instanceof orch.OrchestrateError && e.code === 1 && e.message === 'sleep 30 did not finish within 300 ms'
  );
  const asResult = orch.runBounded('sleep', ['30'], { timeout: 300 }, { timeoutAsResult: true });
  assert.equal(asResult.timedOut, 'sleep 30 did not finish within 300 ms');

  const refused = orch.runBounded('sh', ['-c', 'echo said >&2; exit 3'], { encoding: 'utf8', timeout: 10_000 });
  assert.deepEqual([refused.status, refused.stderr, refused.timedOut], [3, 'said\n', null], 'an ordinary failure is a result, never a throw');
});

/**
 * Every call in `source` whose result is kept but whose exit status nobody reads (#1139), and how many calls were looked at. A result is a `const`, so only its
 * own block can read it, and the block ends at the first line indented less than the declaration. Comment lines are dropped first: one that names
 * `removed.status` reads nothing. Passing means `<name>.status` appears, or the result goes back to the caller, whole or spread.
 */
function unreadStatuses(source) {
  const lines = source.split('\n').map((line) => (/^\s*(\/\/|\/?\*)/.test(line) ? '' : line));
  const unread = [];
  let calls = 0;
  lines.forEach((line, at) => {
    const found = /^(\s*)const ([\w$]+) = (?:runBounded|spawnSync)\(/.exec(line);
    if (found === null) return;
    calls += 1;
    const [, indent, name] = found;
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => l.trim() !== '' && l.search(/\S/) < indent.length);
    const block = (end === -1 ? rest : rest.slice(0, end)).join('\n');
    const id = name.replaceAll('$', '\\$');
    if (!new RegExp(`(?<![\\w$.])${id}\\??\\.status\\b|\\breturn (?:\\{ \\.\\.\\.)?${id}\\b(?![.?])`).test(block)) unread.push(at + 1);
  });
  return { calls, unread };
}

test('no tool keeps the result of a program it ran without reading its exit status: a refusal comes back with no timeout and no error (#1139)', () => {
  const bad = 'function f() {\n  const r = runBounded(a);\n  // r.status\n  if (r.timedOut !== null) return r.timedOut;\n}\nfunction g(r) {\n  return r.status;\n}\n';
  assert.deepEqual(unreadStatuses(bad), { calls: 1, unread: [2] }, 'a comment, another function or a returned field was read as the status');
  for (const use of ['if (r.status !== 0) stop();', 'return r;', 'return { ...r, timedOut: null };']) {
    assert.deepEqual(unreadStatuses(`function f() {\n  const r = spawnSync(a);\n  ${use}\n}\n`), { calls: 1, unread: [] }, use);
  }

  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const files = ['skills', 'scripts']
    .flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true }).map((file) => path.join(dir, file)))
    .filter((file) => file.endsWith('.mjs') && !file.endsWith('.test.mjs'));
  let calls = 0;
  const offenders = [];
  for (const file of files) {
    const read = unreadStatuses(fs.readFileSync(path.join(root, file), 'utf8'));
    calls += read.calls;
    offenders.push(...read.unread.map((line) => `${file}:${line}`));
  }
  assert.deepEqual(offenders, []);
  // 62 when this was written. Far fewer means the runner was renamed and nothing was checked, not that the tools stopped starting programs.
  assert.ok(calls >= 40, `only ${calls} calls found`);
});

test('worktree: a timed-out show parks the item without saying it is missing or uncommitted', (t) => {
  const fx = basedFixture(t);
  seedReadyTask(fx.project, MC_ID, 'Item');
  commitEverything(fx.project, 'seed');
  assert.equal(run(fx.project, fx.home, 'init', '--project', fx.project).status, 0);

  const out = jsonOf(runHanging(fx, { program: 'node', patterns: [`show ${MC_ID}`] }, 'worktree', MC_ID));

  assert.equal(out.verdict, 'park');
  assert.match(out.detail, NO_ANSWER);
  assert.doesNotMatch(out.detail, /not present|missing|commit backlog/);
  assert.equal(stageOf(fx), 'parked');
  assert.deepEqual(
    readRunJson(fx).attention.map((a) => [a.id, a.kind, a.detail]),
    [[MC_ID, 'parked', out.detail]]
  );
  assert.ok(treeListing(fx.project).includes(treeOf(fx)), 'the worktree must be kept');
});

test('cleanup: a timed-out git worktree remove that left the directory — still merged, nothing deleted, a person is told', (t) => {
  const fx = mergedFixture(t);

  const out = jsonOf(runHanging(fx, { patterns: ['worktree remove'] }, 'cleanup', MC_ID));

  assert.equal(out.removed, 'failed');
  assert.equal(out.branchDeleted, false);
  assert.match(out.gitError, NO_ANSWER);
  assert.equal(stageOf(fx), 'merged');
  assert.ok(fs.existsSync(path.join(treeOf(fx), 'src', 'a.ts')), 'a remove that never answered is no licence to delete');
  assert.ok(branchList(fx.project).includes(`backlog/${MC_ID}`));
  const attention = readRunJson(fx).attention;
  assert.equal(attention.length, 1);
  assert.ok(attention[0].detail.startsWith(`merged; worktree ${treeOf(fx)} `), attention[0].detail);
  assert.match(attention[0].detail, NO_ANSWER);
});

test('cleanup: a timed-out git worktree remove whose directory is gone — still merged, the branch goes, nobody is told', (t) => {
  const fx = mergedFixture(t);

  const out = jsonOf(runHanging(fx, { patterns: ['worktree remove'], first: '"$real" "$@"' }, 'cleanup', MC_ID));

  assert.equal(out.removed, 'deleted');
  assert.equal(out.branchDeleted, true);
  assert.match(out.gitError, NO_ANSWER);
  assert.equal(stageOf(fx), 'merged');
  assert.equal(fs.existsSync(treeOf(fx)), false);
  assert.deepEqual(branchList(fx.project), ['main']);
  assert.deepEqual(readRunJson(fx).attention, []);
});

test('cleanup: a timed-out git branch -d is an error beside a kept branch, never a reading of whether it merged', (t) => {
  const fx = mergedFixture(t);

  const out = jsonOf(runHanging(fx, { patterns: ['branch -d'] }, 'cleanup', MC_ID));

  assert.equal(out.removed, 'ok');
  assert.equal(out.branchDeleted, false);
  assert.match(out.branchError, NO_ANSWER);
  assert.equal('branchMergedIntoBase' in out, false, 'the refusal git never made was given a meaning');
  assert.deepEqual(out.runnerFix, { skill: false, cli: false }, 'the rest of the cleanup still ran');
  assert.equal(stageOf(fx), 'merged');
});

test('cleanup: a branch -d git refused, then a --merged listing that timed out — both errors reported, and still no reading of the merge', (t) => {
  const fx = mergedFixture(t);
  // A held ref lock makes `branch -d` refuse a branch that IS in the base, so a `false` here would stop the run over a real merge.
  fs.writeFileSync(path.join(fx.project, '.git', 'refs', 'heads', 'backlog', `${MC_ID}.lock`), '');

  const out = jsonOf(runHanging(fx, { patterns: ['branch --merged'] }, 'cleanup', MC_ID));

  assert.equal(out.branchDeleted, false);
  assert.match(out.branchError, /lock.*; .*branch --merged.* did not finish within 2 s$/, "git's refusal first, then the limit SKILL.md §9 reads off the end");
  assert.equal('branchMergedIntoBase' in out, false, 'a listing that never answered was read as a merge that did not happen');
  assert.equal(stageOf(fx), 'merged');
});

// Not a timeout: the shim answers, with git's own refusal. It sits here because `runHanging` is what can fail this one git call and no other, and
// `{ skill: false, cli: false }` alone reads as "no runner fix in this merge" — the error beside it is the only sign that nobody could look.
test('cleanup: a runner-fix diff git refused is reported as an error beside the unread answer, and the cleanup still succeeds', (t) => {
  const fx = mergedFixture(t);

  const out = jsonOf(runHanging(fx, { patterns: ['HEAD^1'], first: "echo 'fatal: bad revision' >&2; exit 128" }, 'cleanup', MC_ID));

  assert.equal(out.removed, 'ok');
  assert.deepEqual(out.runnerFix, { skill: false, cli: false });
  assert.equal(out.runnerFixError, 'fatal: bad revision');
});

test('abort: a timed-out git worktree remove is named and not listed as removed, and the next item is still torn down', (t) => {
  const fx = dispatchedFixture(t, ['task-1', 'task-2']);

  const out = runHanging(fx, { patterns: [`remove --force ${treeOf(fx, 'task-1')}`] }, 'abort');

  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /removed 1 item\(s\) \(task-2\);/);
  assert.equal(fs.existsSync(treeOf(fx, 'task-2')), false);
  assert.deepEqual(branchList(fx.project), ['backlog/task-1', 'main'], 'the branch of a tree that may still hold it was deleted');
  const state = readRunJson(fx);
  assert.equal(state.status, 'aborted');
  assert.deepEqual(
    state.attention.map((a) => [a.id, a.kind]),
    [['task-1', 'parked']]
  );
  assert.ok(state.attention[0].detail.includes(treeOf(fx, 'task-1')), state.attention[0].detail);
  assert.match(state.attention[0].detail, NO_ANSWER);
});

test('abort: a branched item whose worktree remove timed out is never told its worktree was removed', (t) => {
  const fx = dispatchedFixture(t, ['task-1']);
  assert.equal(run(fx.project, fx.home, 'merge-mode', 'branch', '--note', 'for this case').status, 0);
  assert.equal(run(fx.project, fx.home, 'stage', 'task-1', 'branched').status, 0);

  const out = runHanging(fx, { patterns: ['remove --force'] }, 'abort');

  assert.equal(out.status, 0, out.stderr);
  const details = readRunJson(fx).attention.map((a) => a.detail);
  assert.equal(details.length, 1, details.join('\n'));
  assert.match(details[0], NO_ANSWER);
  assert.match(details[0], /deliverable/);
  assert.doesNotMatch(details[0], /still removed|branch -D/);
  assert.ok(branchList(fx.project).includes('backlog/task-1'));
});

test('abort: a live pid that ps would not name in time is not "not a claude process": nothing of its item is touched, and the next one is torn down', (t) => {
  const fx = dispatchedFixture(t, ['task-1', 'task-2']);
  const session = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => session.kill('SIGKILL'));
  assert.equal(run(fx.project, fx.home, 'stage', 'task-1', 'reviewing', '--pid', String(session.pid)).status, 0);

  const out = runHanging(fx, { program: 'ps', patterns: ['args='] }, 'abort');

  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /signalled 0 live session\(s\)/);
  assert.match(out.stdout, /removed 1 item\(s\) \(task-2\);/);
  assert.match(out.stdout, /could not finish 1 item\(s\) \(task-1 /);
  process.kill(session.pid, 0);
  assert.ok(fs.existsSync(treeOf(fx, 'task-1')), 'the worktree of a session that may be live was removed');
  assert.deepEqual(branchList(fx.project), ['backlog/task-1', 'main']);
  const state = readRunJson(fx);
  assert.equal(state.status, 'aborted');
  assert.deepEqual(
    state.attention.map((a) => [a.id, a.kind]),
    [['task-1', 'parked']]
  );
  for (const said of [NO_ANSWER, new RegExp(`pid ${session.pid} `), /NOT signalled/]) assert.match(state.attention[0].detail, said);
  assert.ok(state.attention[0].detail.includes(treeOf(fx, 'task-1')), state.attention[0].detail);
});

// The same missing answer without the limit: `ps` that cannot run, or that fails. `pidAlive` reads its own failed `ps` as alive, so nothing else stops the
// teardown.
for (const [how, script, said] of [
  ['exits non-zero', 'echo "ps: cannot open /proc" >&2; exit 1', /ps: cannot open \/proc/],
  ['is killed', 'kill -9 $$', /SIGKILL/],
  ['prints nothing', 'exit 0', /printed nothing/]
]) {
  test(`abort: a live pid whose ps ${how} was never named either: its tree and branch stay, and the next item is torn down`, (t) => {
    const fx = dispatchedFixture(t, ['task-1', 'task-2']);
    const session = spawn('sleep', ['60'], { stdio: 'ignore' });
    t.after(() => session.kill('SIGKILL'));
    assert.equal(run(fx.project, fx.home, 'stage', 'task-1', 'reviewing', '--pid', String(session.pid)).status, 0);

    const out = runHanging(fx, { program: 'ps', patterns: ['-o'], first: script }, 'abort');

    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /signalled 0 live session\(s\)/);
    assert.match(out.stdout, /removed 1 item\(s\) \(task-2\);/);
    assert.match(out.stdout, /could not finish 1 item\(s\) \(task-1 /);
    process.kill(session.pid, 0);
    assert.ok(fs.existsSync(treeOf(fx, 'task-1')), 'the worktree of a session that may be live was removed');
    assert.deepEqual(branchList(fx.project), ['backlog/task-1', 'main']);
    const state = readRunJson(fx);
    assert.equal(state.status, 'aborted');
    assert.deepEqual(
      state.attention.map((a) => [a.id, a.kind]),
      [['task-1', 'parked']]
    );
    for (const part of [said, new RegExp(`pid ${session.pid} `), /NOT signalled/]) assert.match(state.attention[0].detail, part);
  });
}

test('abort: a pid that is gone by the time ps is asked for its name is no live session, so its item is torn down', (t) => {
  const fx = dispatchedFixture(t, ['task-1']);
  const session = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => session.kill('SIGKILL'));
  assert.equal(run(fx.project, fx.home, 'stage', 'task-1', 'reviewing', '--pid', String(session.pid)).status, 0);

  // Ended between the two reads of `ps`. This process never reaps it while `runHanging` blocks, so it is a zombie by then: dead, and still holding the pid.
  const out = runHanging(fx, { program: 'ps', patterns: ['args='], first: `kill -9 ${session.pid}; sleep 0.2; exit 1` }, 'abort');

  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /removed 1 item\(s\) \(task-1\);/);
  assert.deepEqual(branchList(fx.project), ['main']);
  assert.deepEqual(readRunJson(fx).attention, []);
});

test('abort: once its budget is spent a stalled remove is given ten seconds, whatever its own limit is', (t) => {
  assert.equal(orch.abortLimit(300_000, 420_000), 300_000, 'the first stall gets the ordinary limit');
  assert.equal(orch.abortLimit(300_000, 120_000), 120_000, 'the second gets what is left');
  assert.equal(orch.abortLimit(300_000, -5), 10_000, 'an overspent budget still leaves a healthy tree time to go');
  assert.equal(orch.abortLimit(2_000, 120_000), 2_000, "never more than the call's own limit");

  const fx = dispatchedFixture(t, ['task-1']);
  const env = { BM_ABORT_BUDGET_MS: '1', BM_WORKTREE_TIMEOUT_MS: '60000' };
  const out = runHanging(fx, { patterns: ['remove --force'], env }, 'abort');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readRunJson(fx).status, 'aborted');
  assert.match(readRunJson(fx).attention[0].detail, /did not finish within 10 s/);
});

test('merge-check: a timed-out show-ref is an error, not "there is no branch"', (t) => {
  const fx = mergeCheckFixture(t);

  const out = runHanging(fx, { patterns: ['show-ref'] }, 'merge-check', MC_ID);

  assertRefused(out, 1, /show-ref .*did not finish within 2 s/);
  assert.doesNotMatch(out.stderr, /there is no branch/);
  assert.notEqual(stageOf(fx), 'merging', 'the refusal came after a write');
});

test('merge-check: a timed-out scan for the base tree parks, and never creates a second one', (t) => {
  const fx = mergeCheckFixture(t);
  const trees = treeListing(fx.project);

  const out = jsonOf(runHanging(fx, { patterns: ['worktree list'] }, 'merge-check', MC_ID));

  assert.equal(out.verdict, 'park');
  assert.match(out.detail, NO_ANSWER);
  assert.equal(stageOf(fx), 'parked');
  assert.deepEqual(treeListing(fx.project), trees);
});

test('merge-check: a base tree whose HEAD could not be read in time is not called detached', (t) => {
  const fx = mergeCheckFixture(t);

  const out = jsonOf(runHanging(fx, { patterns: ['symbolic-ref HEAD'] }, 'merge-check', MC_ID));

  assert.equal(out.verdict, 'park');
  assert.match(out.detail, NO_ANSWER);
  assert.doesNotMatch(out.detail, /detached/);
});

// The overlap check is three diffs, and one that gave no answer is not an empty one (#1061). A person's edit to `src/a.ts` overlaps the branch in each case, so
// a check that went missing would answer `merge` or `overlap`; only the park says that nothing was compared.
for (const { what, patterns, first, said } of [
  { what: 'a diff of the branch that hangs', patterns: ['refs/heads/main...'], said: /^git .* did not finish within 2 s\)/ },
  { what: 'a diff of the staged paths that hangs', patterns: ['-z --cached'], said: /^git .* did not finish within 2 s\)/ },
  {
    what: 'a diff of the branch that fails',
    patterns: ['refs/heads/main...'],
    first: "echo 'fatal: bad object backlog/task-1' >&2; exit 128",
    said: /^fatal: bad object backlog\/task-1\)/
  }
]) {
  test(`merge-check: ${what} parks the item as not compared, never as no overlap`, (t) => {
    const fx = mergeCheckFixture(t);
    fs.writeFileSync(path.join(fx.project, 'src', 'a.ts'), 'a person is editing this\n');

    const out = jsonOf(runHanging(fx, { patterns, first }, 'merge-check', MC_ID));

    assert.equal(out.verdict, 'park');
    assert.equal(stageOf(fx), 'parked');
    const opening = `could not compare backlog/${MC_ID} with the uncommitted paths in ${fx.project} (git: `;
    assert.ok(out.detail.startsWith(opening), out.detail);
    assert.match(out.detail.slice(opening.length), said);
  });
}

test('merge-check: a base worktree add that hit its limit parks, names the partial checkout and records no base tree', (t) => {
  const fx = mergeCheckFixture(t, { base: 'feature/x' });

  const out = jsonOf(runHanging(fx, { patterns: ['worktree add'] }, 'merge-check', MC_ID));

  assert.deepEqual([out.verdict, out.baseTree, out.created], ['park', null, false]);
  assert.ok(out.detail.startsWith('git worktree add for feature/x did not finish within 2 s'), out.detail);
  assert.ok(out.detail.includes(`${treeOf(fx, '_base-feature-x')} may hold a partial checkout`), out.detail);
  assert.equal(stageOf(fx), 'parked');
  assert.equal(readRunJson(fx).baseTree, undefined, 'a tree nobody proved was recorded as the merge site');
});

test('worktree: a worktree add that hit its limit is an error naming the partial checkout, and nothing is recorded', (t) => {
  const fx = basedFixture(t);
  seedReadyTask(fx.project, MC_ID, 'Item');
  commitEverything(fx.project, 'seed');
  assert.equal(run(fx.project, fx.home, 'init', '--project', fx.project).status, 0);
  const before = fs.readFileSync(runFile(fx.home, fx.project), 'utf8');

  const out = runHanging(fx, { patterns: ['worktree add'] }, 'worktree', MC_ID);

  assertRefused(out, 1, /git worktree add did not finish within 2 s/);
  assert.match(out.stderr, /Nothing was recorded/);
  assert.ok(out.stderr.includes(`${treeOf(fx)} may hold a partial checkout`), out.stderr);
  assert.equal(fs.readFileSync(runFile(fx.home, fx.project), 'utf8'), before);
});

test('plan: a drift read that hit its limit ends the command with its sentence, never as "no drift" and never as a stack trace', (t) => {
  const fx = basedFixture(t);
  seedReadyTask(fx.project, MC_ID, 'Item');
  commitEverything(fx.project, 'seed');

  const out = runHanging(fx, { patterns: ['rev-list -1'] }, 'plan', '--project', fx.project, '--json');

  assertRefused(out, 1, /^git .*rev-list -1 .*did not finish within 2 s\n$/);
  assert.equal(out.stdout, '');
});

test('finish: a pr run whose empty run branch could not be read in time still ends, and says so on stderr', (t) => {
  const fx = basedFixture(t);
  seedReadyTask(fx.project, MC_ID, 'Item');
  commitEverything(fx.project, 'seed');
  assert.equal(run(fx.project, fx.home, 'init', '--project', fx.project).status, 0);
  // Hand-moved into `pr` mode, as `handPrRun` in orchestrate-pr.test.mjs is: `init` takes that mode in a tracker project only.
  const branch = 'backlog/run-2026-10-15-1';
  gitOk(fx.project, 'branch', branch, 'main');
  const written = { ...readRunJson(fx), mergeMode: 'pr', mergeModeEffective: 'pr', base: branch, prTarget: 'main', prUrl: null };
  fs.writeFileSync(runFile(fx.home, fx.project), `${JSON.stringify(written, null, 2)}\n`);

  const out = runHanging(fx, { patterns: ['rev-list --count'] }, 'finish', '--status', 'done');

  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, NO_ANSWER);
  assert.ok(out.stderr.includes(`run branch ${branch} was kept`), out.stderr);
  assert.equal(readRunJson(fx).status, 'done');
  assert.ok(branchList(fx.project).includes(branch));
});
