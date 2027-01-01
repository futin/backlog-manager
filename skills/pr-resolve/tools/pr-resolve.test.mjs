// Cases for `pr-resolve.mjs` and its lib — target parsing, the per-PR lock and the outcome file. Every case works in a throwaway directory used as
// `BM_PR_RESOLVE_HOME`, so nothing here touches a real `~/.backlog-manager/pr-resolve`.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as tool from './pr-resolve.mjs';
import { SpawnTimeoutError, runBounded } from './pr-resolve.mjs';
import { claimStale, fileKey, parseKey, parseTarget, paths, prResolveHome, releaseLock, takeLock, writeOutcome } from './pr-resolve-lib.mjs';

const CLI = fileURLToPath(new URL('./pr-resolve.mjs', import.meta.url));
const NOW = Date.parse('2026-11-17T12:00:00.000Z');
const H = 3 * 60 * 60 * 1000;

function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pr-resolve-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lockAt(dir, sessionId, atMs) {
  const file = path.join(dir, 'locks', 'x.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ sessionId, at: new Date(atMs).toISOString() }));
  return file;
}

function cli(home, args, env = {}, cwd = home) {
  const e = { ...process.env, BM_PR_RESOLVE_HOME: home, ...env };
  if (env.CLAUDE_CODE_SESSION_ID === undefined) delete e.CLAUDE_CODE_SESSION_ID;
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: e, cwd });
}

// git in a throwaway repo, with an identity and signing pinned so a machine's global config cannot fail the commit.
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

test('parseTarget accepts owner/repo#N and nothing else', () => {
  assert.deepEqual(parseTarget('acme/web#12'), { owner: 'acme', name: 'web', repo: 'acme/web', number: 12 });
  assert.equal(parseTarget('acme/web.js#3').name, 'web.js');
  assert.equal(parseTarget('acme/my__lib#12').repo, 'acme/my__lib');
  for (const bad of ['acme/web', 'acme/web#0', 'acme/web#-1', 'acme/web#1x', 'acme_x/web#1', '', 'acme/web#12 ']) assert.equal(parseTarget(bad), null, JSON.stringify(bad));
});

test('prResolveHome reads the env per call', () => {
  assert.equal(prResolveHome({ BM_PR_RESOLVE_HOME: '/x' }), '/x');
  assert.equal(prResolveHome({}), path.join(os.homedir(), '.backlog-manager', 'pr-resolve'));
});

test('fileKey and paths', () => {
  assert.equal(fileKey('acme/my__lib', 12), 'acme__my__lib__12');
  assert.deepEqual(paths('/r', '/h', parseTarget('acme/web#12')), {
    tree: '/r/.worktrees/pr-resolve-12',
    baseTree: '/r/.worktrees/pr-resolve-12-base',
    lockFile: '/h/locks/acme__web__12.lock',
    outcomeFile: '/h/acme__web__12.json',
  });
});

test('takeLock: fresh take, then a second claimer is refused', (t) => {
  const file = path.join(tmp(t), 'locks', 'k.lock');
  assert.deepEqual(takeLock(file, { sessionId: 's1', now: NOW, reclaim: null }), { taken: true, recovered: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { sessionId: 's1', at: new Date(NOW).toISOString() });
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: NOW, reclaim: null }), { taken: false });
});

test('takeLock: stale by age at the 3 h boundary', (t) => {
  const dir = tmp(t);
  const file = lockAt(dir, 's1', NOW - H - 1000);
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: NOW, reclaim: null }), { taken: true, recovered: true });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sessionId, 's2');
  fs.rmSync(file);
  lockAt(dir, 's1', NOW - H + 1000);
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: NOW, reclaim: null }), { taken: false });
  // Exactly 3 h is still live: stale is strictly OLDER than the ttl, so a `>=` would take over a resolve's lock at its boundary.
  fs.rmSync(file);
  lockAt(dir, 's1', NOW - H);
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: NOW, reclaim: null }), { taken: false });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sessionId, 's1');
});

test('takeLock: `ttlMs` replaces the 3 h age limit', (t) => {
  const ttlMs = 15 * 60 * 1000;
  const claim = (age) => takeLock(lockAt(tmp(t), 's1', NOW - age), { sessionId: 's2', now: NOW, reclaim: null, ttlMs });
  assert.deepEqual(claim(ttlMs - 1000), { taken: false });
  assert.deepEqual(claim(ttlMs), { taken: false });
  assert.deepEqual(claim(ttlMs + 1000), { taken: true, recovered: true });
  // A lock that does not parse is judged by its mtime, against the same limit.
  const file = path.join(tmp(t), 'k.lock');
  fs.writeFileSync(file, 'garbage');
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: Date.now() + ttlMs + 60_000, reclaim: null, ttlMs }), { taken: true, recovered: true });
});

test('takeLock: reclaim matches the recorded session; a null never matches', (t) => {
  const dir = tmp(t);
  const file = lockAt(dir, 's1', NOW);
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: NOW, reclaim: 's9' }), { taken: false });
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: NOW, reclaim: 's1' }), { taken: true, recovered: true });
  fs.rmSync(file);
  lockAt(dir, null, NOW);
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: NOW, reclaim: null }), { taken: false });
});

test('takeLock: an unparseable lock is judged by mtime', (t) => {
  const file = path.join(tmp(t), 'locks', 'k.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'garbage');
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: Date.now(), reclaim: null }), { taken: false });
  assert.deepEqual(takeLock(file, { sessionId: 's2', now: Date.now() + H + 60_000, reclaim: null }), { taken: true, recovered: true });
});

test('claimStale: two claimers — the first wins, the second gets null', (t) => {
  const file = lockAt(tmp(t), 's1', NOW - 2 * H);
  const raw = fs.readFileSync(file, 'utf8');
  const claimed = claimStale(file, raw);
  assert.match(path.basename(claimed), /^x\.lock\.recover-\d+-[0-9a-f]{8}$/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(claimStale(file, raw), null);
});

test('claimStale: a newer lock written after the judge is restored, not claimed', (t) => {
  const file = lockAt(tmp(t), 's1', NOW - 2 * H);
  const raw = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, JSON.stringify({ sessionId: 's3', at: new Date(NOW).toISOString() }));
  const fresh = fs.readFileSync(file, 'utf8');
  assert.equal(claimStale(file, raw), null);
  assert.equal(fs.readFileSync(file, 'utf8'), fresh);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['x.lock']);
});

test('releaseLock removes only the matching session (null matches null)', (t) => {
  const dir = tmp(t);
  const file = lockAt(dir, 's1', NOW);
  assert.equal(releaseLock(file, 's2'), false);
  assert.equal(fs.existsSync(file), true);
  assert.equal(releaseLock(file, 's1'), true);
  assert.equal(fs.existsSync(file), false);
  lockAt(dir, null, NOW);
  assert.equal(releaseLock(file, null), true);
  assert.equal(fs.existsSync(file), false);
});

// The two refusals before the session check: no lock to release, and a lock nobody can read. A corrupt lock is left byte-identical — it may be a
// successor's half-written `wx` create, which `takeLock` judges by mtime, and deleting it would free the PR under a live resolve.
test('releaseLock answers false for a missing lock and for an unparseable one, which it leaves in place', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'locks', 'x.lock');
  assert.equal(releaseLock(file, 's1'), false);
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const raw of ['garbage', '{"sessionId":', 'null', '"s1"']) {
    fs.writeFileSync(file, raw);
    assert.equal(releaseLock(file, 's1'), false, raw);
    assert.equal(releaseLock(file, null), false, raw);
    assert.equal(fs.readFileSync(file, 'utf8'), raw, raw);
  }
});

test('writeOutcome writes the exact shape and leaves no temp file', (t) => {
  const file = path.join(tmp(t), 'deep', 'k.json');
  writeOutcome(file, { sessionId: 's1', outcome: 'pushed', reason: 'ok', fromSha: 'aaa', headSha: 'bbb', now: NOW });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    sessionId: 's1', outcome: 'pushed', reason: 'ok', fromSha: 'aaa', headSha: 'bbb', at: new Date(NOW).toISOString(),
  });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['k.json']);
});

// #747: the home's one writer prunes month-old outcomes, best-effort, and nothing else.
function aged(file, ageMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  const at = new Date(NOW - ageMs);
  fs.utimesSync(file, at, at);
}
const DAY = 24 * 60 * 60 * 1000;

test('parseKey inverts fileKey and refuses anything that is not a key', () => {
  assert.deepEqual(parseKey(fileKey('acme/my__lib', 12)), parseTarget('acme/my__lib#12'));
  for (const bad of ['notes', 'acme__web', '__web__1', 'acme__web__0', 'acme__web__x', 'ac_me__web__1']) assert.equal(parseKey(bad), null, bad);
});

test('writeOutcome prunes only other outcomes older than 30 days, leaving locks, temp and unparseable files alone', (t) => {
  const home = tmp(t);
  const old = path.join(home, `${fileKey('acme/web', 1)}.json`);
  const fresh = path.join(home, `${fileKey('acme/web', 2)}.json`);
  const lock = path.join(home, 'locks', `${fileKey('acme/web', 1)}.lock`);
  const notes = path.join(home, 'notes.json');
  const temp = path.join(home, `.${fileKey('acme/web', 3)}.json.1-ab.tmp`);
  aged(old, 31 * DAY);
  aged(fresh, 1 * DAY);
  aged(lock, 90 * DAY);
  aged(notes, 90 * DAY);
  aged(temp, 90 * DAY);
  const mine = path.join(home, `${fileKey('acme/web', 9)}.json`);
  writeOutcome(mine, { sessionId: 's1', outcome: 'pushed', reason: 'ok', fromSha: 'a', headSha: 'b', now: NOW });
  assert.equal(fs.existsSync(old), false);
  for (const kept of [fresh, lock, notes, temp, mine]) assert.equal(fs.existsSync(kept), true, kept);
  assert.equal(JSON.parse(fs.readFileSync(mine, 'utf8')).reason, 'ok');
});

test('writeOutcome still succeeds when a prune unlink fails', (t) => {
  const home = tmp(t);
  const old = path.join(home, `${fileKey('acme/web', 1)}.json`);
  aged(old, 31 * DAY);
  const unlink = mock.method(fs, 'unlinkSync', () => {
    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  });
  t.after(() => unlink.mock.restore());
  const mine = path.join(home, `${fileKey('acme/web', 9)}.json`);
  assert.doesNotThrow(() => writeOutcome(mine, { sessionId: 's1', outcome: 'pushed', reason: 'ok', fromSha: 'a', headSha: 'b', now: NOW }));
  assert.equal(unlink.mock.callCount(), 1);
  assert.equal(fs.existsSync(mine), true);
  assert.equal(fs.existsSync(old), true);
});

test('CLI parse', (t) => {
  const home = tmp(t);
  const r = cli(home, ['parse', 'acme/web#12']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.reclaim, null);
  assert.equal(out.repo, 'acme/web');
  assert.equal(out.number, 12);
  assert.equal(out.lockFile, path.join(home, 'locks', 'acme__web__12.lock'));
  assert.equal(out.outcomeFile, path.join(home, 'acme__web__12.json'));
  assert.equal(out.tree, path.join(home, '.worktrees', 'pr-resolve-12'));
  assert.equal(JSON.parse(cli(home, ['parse', 'acme/web#12', '--reclaim', 's1']).stdout).reclaim, 's1');
  assert.equal(cli(home, ['parse', 'acme/web#12', '--reclaim']).status, 2);
  const bad = cli(home, ['parse', 'acme/web']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /not owner\/repo#N: acme\/web/);
});

test('CLI lock take twice, then release', (t) => {
  const home = tmp(t);
  const env = { CLAUDE_CODE_SESSION_ID: 's1' };
  const a = cli(home, ['lock', 'take', 'acme/web#12'], env);
  assert.equal(a.status, 0);
  assert.deepEqual(JSON.parse(a.stdout), { taken: true, recovered: false });
  const b = cli(home, ['lock', 'take', 'acme/web#12'], { CLAUDE_CODE_SESSION_ID: 's2' });
  assert.equal(b.status, 3);
  assert.deepEqual(JSON.parse(b.stdout), { taken: false, reason: 'another resolve of #12 is running' });
  assert.deepEqual(JSON.parse(cli(home, ['lock', 'release', 'acme/web#12'], { CLAUDE_CODE_SESSION_ID: 's2' }).stdout), { released: false });
  assert.deepEqual(JSON.parse(cli(home, ['lock', 'release', 'acme/web#12'], env).stdout), { released: true });
});

test('CLI outcome: shape, null session, and the head rules', (t) => {
  const home = tmp(t);
  const ok = cli(home, ['outcome', 'acme/web#12', '--outcome', 'pushed', '--reason', 'done', '--from', 'aaa', '--head', 'bbb']);
  assert.equal(ok.status, 0);
  const file = JSON.parse(ok.stdout).written;
  assert.equal(file, path.join(home, 'acme__web__12.json'));
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rec.sessionId, null);
  assert.equal(rec.headSha, 'bbb');
  const stopped = cli(home, ['outcome', 'acme/web#12', '--outcome', 'stopped', '--reason', 'r', '--from', 'aaa']);
  assert.equal(stopped.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).headSha, 'aaa');
  assert.equal(cli(home, ['outcome', 'acme/web#12', '--outcome', 'stopped', '--reason', 'r', '--from', 'aaa', '--head', 'bbb']).status, 2);
  assert.equal(cli(home, ['outcome', 'acme/web#12', '--outcome', 'pushed', '--reason', 'r', '--from', 'aaa']).status, 2);
});

// A recovered lock is a resolve that died mid-flight, so `lock take` cleans up after it before handing over (`cleanup` in pr-resolve.mjs). Three leftovers,
// one per branch of that function: a real worktree at the PR's tree path (removed), a plain directory at the base-tree path (`worktree remove` refuses it, and
// the refusal is reported in `cleanup` rather than thrown), and a worktree whose directory is already gone (only `git worktree prune` clears its entry).
test('CLI lock take on a recovered lock removes the dead resolve’s trees, prunes, and reports what it could not remove', (t) => {
  const home = tmp(t);
  const repo = tmp(t);
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const p = paths(repo, home, parseTarget('acme/web#12'));
  git(repo, 'worktree', 'add', '-q', p.tree, '-b', 'pr-resolve-12');
  fs.mkdirSync(p.baseTree, { recursive: true });
  const gone = path.join(repo, '.worktrees', 'gone');
  git(repo, 'worktree', 'add', '-q', gone, '-b', 'gone');
  fs.rmSync(gone, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(p.lockFile), { recursive: true });
  fs.writeFileSync(p.lockFile, JSON.stringify({ sessionId: 's1', at: new Date(Date.now() - H - 60_000).toISOString() }));

  const r = cli(home, ['lock', 'take', 'acme/web#12'], { CLAUDE_CODE_SESSION_ID: 's2' }, repo);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.taken, true);
  assert.equal(out.recovered, true);
  assert.equal(out.cleanup.length, 1, JSON.stringify(out.cleanup));
  assert.match(out.cleanup[0], /pr-resolve-12-base/);
  assert.equal(fs.existsSync(p.tree), false, 'the dead resolve’s worktree is removed');
  const listed = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
  assert.deepEqual(listed, [`worktree ${repo}`], 'prune dropped the entry whose directory was already gone');
  assert.equal(JSON.parse(fs.readFileSync(p.lockFile, 'utf8')).sessionId, 's2');
});

test('CLI outcome: up-to-date is accepted and keeps --from as the head', (t) => {
  const home = tmp(t);
  const r = cli(home, ['outcome', 'acme/web#12', '--outcome', 'up-to-date', '--reason', 'nothing to merge', '--from', 'aaa']);
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(fs.readFileSync(JSON.parse(r.stdout).written, 'utf8'));
  assert.equal(rec.outcome, 'up-to-date');
  assert.equal(rec.reason, 'nothing to merge');
  assert.equal(rec.headSha, 'aaa');
});

test('CLI refusals: an unknown --outcome, a missing --reason or --from, and lock without take or release are usage, and write nothing', (t) => {
  const home = tmp(t);
  const cases = [
    [['outcome', 'acme/web#12', '--outcome', 'merged', '--reason', 'r', '--from', 'aaa'], '--outcome must be pushed, stopped or up-to-date'],
    [['outcome', 'acme/web#12', '--reason', 'r', '--from', 'aaa'], '--outcome must be pushed, stopped or up-to-date'],
    [['outcome', 'acme/web#12', '--outcome', 'stopped', '--from', 'aaa'], '--reason is required'],
    [['outcome', 'acme/web#12', '--outcome', 'stopped', '--reason', 'r'], '--from is required'],
    [['lock'], 'lock needs take or release'],
    [['lock', 'grab', 'acme/web#12'], 'lock needs take or release'],
  ];
  for (const [args, sentence] of cases) {
    const r = cli(home, args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
    assert.equal(r.stderr.split('\n')[0], sentence, args.join(' '));
  }
  assert.deepEqual(fs.readdirSync(home), [], 'no outcome file and no lock were written');
});

// --- #913: every program this tool starts has a time limit -----------------------------------------------------------------------------------------------

test('the runner refuses a call without a limit, kills a late child by name, and hands back a failure that came in time', () => {
  assert.throws(() => runBounded('git', ['--version'], { encoding: 'utf8' }), /git was started without a time limit/);
  assert.throws(() => runBounded('sleep', ['30'], { timeout: 300 }), (e) => e instanceof SpawnTimeoutError && e.message === 'sleep 30 did not finish within 300 ms');
  const failed = runBounded('sh', ['-c', 'echo said >&2; exit 3'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(failed.status, 3);
  assert.equal(failed.stderr, 'said\n');
});

// The lock is already this session's when the cleanup starts, so a removal that hangs must cost a message and never the lock: a throw here would leave the PR
// locked for three hours under a session that was told it had failed.
for (const [pattern, said] of [
  ['worktree remove', /^git worktree remove --force .*pr-resolve-12 did not finish within 2 s$/],
  ['worktree prune', /^git worktree prune did not finish within 2 s$/],
]) {
  test(`CLI lock take --reclaim: a hanging \`git ${pattern}\` still takes the lock and is named in cleanup`, (t) => {
    const home = tmp(t);
    const repo = tmp(t);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const p = paths(repo, home, parseTarget('acme/web#12'));
    git(repo, 'worktree', 'add', '-q', p.tree, '-b', 'pr-resolve-12');
    fs.mkdirSync(path.dirname(p.lockFile), { recursive: true });
    fs.writeFileSync(p.lockFile, JSON.stringify({ sessionId: 's1', at: new Date().toISOString() }));
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const bin = tmp(t);
    // `exec`, so the limit kills the sleep itself and no orphan outlives the case.
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${pattern}"*) exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });

    const env = { CLAUDE_CODE_SESSION_ID: 's2', PATH: `${bin}${path.delimiter}${process.env.PATH}`, BM_WORKTREE_TIMEOUT_MS: '2000' };
    const r = cli(home, ['lock', 'take', 'acme/web#12', '--reclaim', 's1'], env, repo);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual([out.taken, out.recovered], [true, true]);
    assert.equal(out.cleanup.length, 1, JSON.stringify(out.cleanup));
    assert.match(out.cleanup[0], said);
    assert.equal(JSON.parse(fs.readFileSync(p.lockFile, 'utf8')).sessionId, 's2');
  });
}

// Three calls of 300 s would pass the ten minutes the Bash tool allows at most, and a call it cuts off prints nothing about a lock it already took.
test('lock take --reclaim: the cleanup calls share one budget, and a stall after it is spent gets ten seconds', (t) => {
  assert.equal(tool.cleanupLimit(300_000, 420_000), 300_000, 'the first stall gets the ordinary limit');
  assert.equal(tool.cleanupLimit(300_000, 120_000), 120_000, 'the second gets what is left');
  assert.equal(tool.cleanupLimit(300_000, -5), 10_000, 'an overspent budget still leaves a healthy tree time to go');
  assert.equal(tool.cleanupLimit(2_000, 120_000), 2_000, "never more than the call's own limit");

  const home = tmp(t);
  const repo = tmp(t);
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const p = paths(repo, home, parseTarget('acme/web#12'));
  fs.mkdirSync(path.dirname(p.lockFile), { recursive: true });
  fs.writeFileSync(p.lockFile, JSON.stringify({ sessionId: 's1', at: new Date().toISOString() }));
  const bin = tmp(t);
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexec sleep 40\n', { mode: 0o755 });
  const env = { CLAUDE_CODE_SESSION_ID: 's2', PATH: `${bin}${path.delimiter}${process.env.PATH}`, BM_CLEANUP_BUDGET_MS: '1', BM_WORKTREE_TIMEOUT_MS: '30000' };
  const r = cli(home, ['lock', 'take', 'acme/web#12', '--reclaim', 's1'], env, repo);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { taken: true, recovered: true, cleanup: ['git worktree prune did not finish within 10 s'] });
});

test('SKILL.md raises the Bash timeout on every `lock take`, and says what a call cut off anyway leaves', () => {
  const text = fs.readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8');
  const calls = [...text.matchAll(/pr-resolve\.mjs" lock take .*\n```\n([\s\S]{0,900})/g)];
  assert.equal(calls.length, 1, 'a call was added or removed: the scan above has to reach every one');
  assert.match(calls[0][1], /timeout: 600000/);
  assert.match(calls[0][1], /cut off/);
});
