import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  MARKETPLACE,
  PLUGIN_ID,
  PUBLISHED_PATHS,
  driftedPaths,
  hashTree,
  main,
  missingSparsePaths,
  publishBlocker,
  publishedDigests,
  pruneOldVersions,
  readInstall,
  runBounded
} from './sync-plugin.mjs';

const clean = { dirty: [], ahead: 0, behind: 0 };

test('publishBlocker passes a committed, pushed tree', () => {
  assert.equal(publishBlocker(clean), undefined);
});

test('publishBlocker names the uncommitted files rather than just refusing', () => {
  const blocker = publishBlocker({ ...clean, dirty: [' M skills/backlog/SKILL.md'] });
  assert.match(blocker, /skills\/backlog\/SKILL\.md/);
  assert.match(blocker, /commit these first/);
});

test('publishBlocker refuses an unpushed HEAD — the marketplace clones from GitHub', () => {
  assert.match(publishBlocker({ ...clean, ahead: 2 }), /git push/);
});

test('publishBlocker refuses a stale HEAD, so a sync never installs backwards', () => {
  assert.match(publishBlocker({ ...clean, behind: 3 }), /git pull --ff-only/);
});

// Dirty beats unpushed: committing is the first step of pushing, so the
// message that comes out has to be the one the user can act on now.
test('publishBlocker reports the dirty tree before the unpushed commits', () => {
  assert.match(publishBlocker({ dirty: ['?? skills/new.md'], ahead: 4, behind: 0 }), /commit these first/);
});

test('hashTree notices content, renames and deletions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-plugin-'));
  const empty = mkdtempSync(join(tmpdir(), 'sync-plugin-empty-'));
  try {
    mkdirSync(join(dir, 'a'));
    writeFileSync(join(dir, 'a', 'one.md'), 'hello');
    const base = hashTree(dir);

    writeFileSync(join(dir, 'a', 'one.md'), 'hello!');
    assert.notEqual(hashTree(dir), base, 'edited content must change the digest');

    // Same bytes under a different name: a rename has to register, which is
    // why the digest eats the relative path and not just the file contents.
    writeFileSync(join(dir, 'a', 'one.md'), 'hello');
    writeFileSync(join(dir, 'a', 'two.md'), 'hello');
    rmSync(join(dir, 'a', 'one.md'));
    assert.notEqual(hashTree(dir), base, 'a rename must change the digest');

    rmSync(join(dir, 'a', 'two.md'));
    assert.equal(hashTree(dir), hashTree(empty), 'a deletion must change the digest back');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

// #270 row 11. The dirty check is `git status --porcelain`, which cannot see a git-IGNORED file — so a Finder `.DS_Store` under `skills/` hashed into the
// repo's digest, never reached the install (the installer clones git), and made every sync reinstall and then exit 1 still "drifted", blaming plugin.json.
// The repo side hashes what git tracks, which is exactly what an install can carry; the install side, a plain copy with no `.git`, keeps the walk.
test('publishedDigests over a git work tree hashes tracked files only, so an ignored file is not drift', () => {
  const repo = mkdtempSync(join(tmpdir(), 'sync-plugin-repo-'));
  const install = mkdtempSync(join(tmpdir(), 'sync-plugin-install-'));
  try {
    const gitIn = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    gitIn('init', '--quiet');
    for (const root of [repo, install]) {
      mkdirSync(join(root, 'skills', 'a'), { recursive: true });
      writeFileSync(join(root, 'skills', 'a', 'SKILL.md'), 'hello');
    }
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.DS_Store\n');
    gitIn('add', 'skills');
    // Ignored, so the dirty check is blind to it — the shape of the bug. An untracked-but-visible file is the dirty check's to refuse, not this one's.
    writeFileSync(join(repo, 'skills', 'a', '.DS_Store'), 'finder junk');

    assert.equal(publishedDigests(repo, { tracked: true }).skills, publishedDigests(install).skills);
    // The walk still sees it, which is what the install side wants: a stray file there IS a difference from what git would deliver.
    assert.notEqual(hashTree(join(repo, 'skills')), hashTree(join(install, 'skills')));

    // And a tracked file's edit, and a tracked path missing on disk, still move the repo digest.
    writeFileSync(join(repo, 'skills', 'a', 'SKILL.md'), 'hello!');
    assert.notEqual(publishedDigests(repo, { tracked: true }).skills, publishedDigests(install).skills);
    rmSync(join(repo, 'skills', 'a', 'SKILL.md'));
    assert.notEqual(publishedDigests(repo, { tracked: true }).skills, publishedDigests(install).skills);
    assert.equal(publishedDigests(repo, { tracked: true }).agents, '', 'a published path git tracks nothing under still digests as absent');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
  }
});

test('hashTree treats a missing tree as empty rather than throwing', () => {
  assert.equal(hashTree(join(tmpdir(), 'sync-plugin-does-not-exist')), '');
});

test('readInstall picks the user-scoped entry and tolerates a missing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-plugin-installed-'));
  try {
    const path = join(dir, 'installed_plugins.json');
    writeFileSync(
      path,
      JSON.stringify({
        plugins: {
          [PLUGIN_ID]: [
            { scope: 'project', installPath: '/project/copy', version: '0.1.0' },
            { scope: 'user', installPath: '/user/copy', version: '0.1.1', gitCommitSha: 'abc' }
          ]
        }
      })
    );
    assert.equal(readInstall(path).installPath, '/user/copy');

    writeFileSync(path, JSON.stringify({ plugins: {} }));
    assert.equal(readInstall(path), undefined);
    assert.equal(readInstall(join(dir, 'nope.json')), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A corrupt record is not a missing one: undefined would send main() to "not installed — run claude plugin install", hiding the corrupt file behind a
// reinstall. It throws, naming the file, which main()'s caller prints as the one line of a red sync.
test('readInstall refuses a malformed installed_plugins.json by name rather than reading it as not installed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-plugin-installed-'));
  try {
    const path = join(dir, 'installed_plugins.json');
    writeFileSync(path, '{"plugins": {');
    assert.throws(() => readInstall(path), (error) => error.message.startsWith(`${path} is not valid JSON`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The bug this pair of helpers exists for: the short-circuit used to hash
// `skills` alone, so an install whose `agents/` had never been checked out at
// all was byte-for-byte indistinguishable from a complete one and the sync
// declined to reinstall — forever, since the one path it measured never moved.
test('publishedDigests keys every published path, missing ones included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-plugin-surface-'));
  try {
    mkdirSync(join(dir, 'skills'));
    writeFileSync(join(dir, 'skills', 'one.md'), 'hello');
    mkdirSync(join(dir, '.claude-plugin'));
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), '{}');
    // `agents` deliberately absent — the bug's own shape.
    const digests = publishedDigests(dir);

    assert.deepEqual(Object.keys(digests).sort(), [...PUBLISHED_PATHS].sort());
    assert.equal(digests.agents, '', 'a path that is not on disk digests as empty');
    assert.notEqual(digests.skills, '');
    assert.notEqual(digests['.claude-plugin'], '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('driftedPaths reports nothing when the two surfaces agree', () => {
  const same = { skills: 'a', '.claude-plugin': 'b', agents: 'c' };
  assert.deepEqual(driftedPaths(same, { ...same }), []);
});

test('driftedPaths reports a published path the install never checked out', () => {
  const repo = { skills: 'a', '.claude-plugin': 'b', agents: 'c' };
  const install = { skills: 'a', '.claude-plugin': 'b', agents: '' };
  assert.deepEqual(driftedPaths(repo, install), ['agents']);
});

test('driftedPaths sees .claude-plugin too, and answers in PUBLISHED_PATHS order', () => {
  const repo = { skills: 'a', '.claude-plugin': 'b', agents: 'c' };
  assert.deepEqual(driftedPaths(repo, { ...repo, '.claude-plugin': 'x' }), ['.claude-plugin']);
  // Order is the list's, not the object's, so the message reads the same way
  // every run regardless of which key happened to be inserted first.
  assert.deepEqual(driftedPaths(repo, { skills: 'z', '.claude-plugin': 'y', agents: '' }), PUBLISHED_PATHS);
});

// The other half of the bug: the machine-local declaration. `settings.json` →
// extraKnownMarketplaces is the control; known_marketplaces.json is a cache
// reconciled from it, so what this helper reads is the thing that persists.
const settingsWith = (sparsePaths) => ({
  extraKnownMarketplaces: {
    [MARKETPLACE]: { source: { source: 'github', repo: 'futin/backlog-manager', ...(sparsePaths ? { sparsePaths } : {}) } }
  }
});

test('missingSparsePaths names the published paths a declaration leaves out', () => {
  assert.deepEqual(missingSparsePaths(settingsWith(['.claude-plugin', 'skills']), MARKETPLACE), ['agents']);
});

test('missingSparsePaths passes a declaration covering the whole surface', () => {
  assert.deepEqual(missingSparsePaths(settingsWith(['.claude-plugin', 'skills', 'agents']), MARKETPLACE), []);
});

// No sparsePaths key at all clones the whole repo, which carries every
// published path by definition. Warning about that would be warning about a
// correct machine.
test('missingSparsePaths passes a declaration with no sparsePaths at all', () => {
  assert.deepEqual(missingSparsePaths(settingsWith(undefined), MARKETPLACE), []);
});

// A machine can declare at any settings tier, or via `marketplace add --sparse`.
// The tier this script can read is one of several, so what it cannot see it
// must not warn about.
test('missingSparsePaths stays quiet when it cannot see a declaration', () => {
  assert.deepEqual(missingSparsePaths(undefined, MARKETPLACE), []);
  assert.deepEqual(missingSparsePaths({}, MARKETPLACE), []);
  assert.deepEqual(missingSparsePaths({ extraKnownMarketplaces: {} }, MARKETPLACE), []);
  assert.deepEqual(missingSparsePaths(settingsWith(['skills']), 'some-other-marketplace'), []);
});

// The prune's three survivors: the version just installed, a copy a running session still has open (`.in_use`), and anything that is not a directory —
// the versions directory is the plugin cache's, and a stray file in it is not a version this script made.
test('pruneOldVersions removes only stale version directories, keeping the installed one, an in-use one and any plain file', () => {
  const versions = mkdtempSync(join(tmpdir(), 'bm-prune-'));
  try {
    for (const name of ['0.1.0', '0.1.1', '0.2.0']) mkdirSync(join(versions, name));
    writeFileSync(join(versions, '0.1.1', '.in_use'), '');
    writeFileSync(join(versions, 'notes.txt'), 'not a version');

    const removed = pruneOldVersions(join(versions, '0.2.0'), '0.2.0');

    assert.equal(removed.length, 1);
    assert.match(removed[0], /^0\.1\.0 \(/);
    assert.equal(existsSync(join(versions, '0.1.0')), false);
    assert.equal(existsSync(join(versions, '0.1.1')), true);
    assert.equal(existsSync(join(versions, '0.2.0')), true);
    assert.equal(existsSync(join(versions, 'notes.txt')), true);
  } finally {
    rmSync(versions, { recursive: true, force: true });
  }
});

test('pruneOldVersions answers nothing when the versions directory does not exist', () => {
  assert.deepEqual(pruneOldVersions(join(tmpdir(), 'bm-prune-missing', 'nope', '0.2.0'), '0.2.0'), []);
});

// main() end to end, against a throwaway repo, a throwaway installed record and a fake `claude` — never the real CLI, which would reinstall this machine's
// plugin. The fake git answers the five reads main() makes (HEAD, fetch, the dirty check, ahead, behind); the repo digest is real, from `git ls-files` in a
// repo this case commits, because that is the half of main() the digests compare.
const HEAD = 'feedfacecafe0000000000000000000000000000';

function mainFixture(t, { dirty = '', ahead = 0, behind = 0, install: onInstall = 'copy', uninstall: onUninstall, update: onUpdate } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sync-plugin-main-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  for (const [rel, body] of [['skills/s/SKILL.md', 'skill'], ['.claude-plugin/plugin.json', '{}'], ['agents/r.md', 'agent']]) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-q', '-m', 'init');

  const installPath = join(dir, 'cache', '0.1.1');
  const installedPath = join(dir, 'installed_plugins.json');
  const record = (sha) =>
    writeFileSync(installedPath, JSON.stringify({ plugins: { [PLUGIN_ID]: [{ scope: 'user', installPath, version: '0.1.1', gitCommitSha: sha }] } }));
  const copyRepo = (paths = PUBLISHED_PATHS) => {
    rmSync(installPath, { recursive: true, force: true });
    mkdirSync(installPath, { recursive: true });
    for (const p of paths) cpSync(join(repo, p), join(installPath, p), { recursive: true });
  };
  // Installed copy starts stale: the old skill bytes, at an older commit.
  copyRepo();
  writeFileSync(join(installPath, 'skills', 's', 'SKILL.md'), 'old skill');
  record('0ld0000');

  const calls = [];
  const claude = (args) => {
    calls.push(args.join(' '));
    if (args[1] === 'marketplace') return onUpdate?.();
    if (args[1] === 'uninstall') return onUninstall?.({ installedPath });
    if (args[1] !== 'install') return;
    if (typeof onInstall === 'function') return onInstall();
    if (onInstall === 'throw') throw new Error('install exploded');
    if (onInstall === 'no-agents') copyRepo(['skills', '.claude-plugin']);
    else if (onInstall === 'stale-bytes') return record(HEAD);
    else if (onInstall === 'unrecorded') return writeFileSync(installedPath, JSON.stringify({ plugins: {} }));
    else copyRepo();
    record(HEAD);
  };
  const gitReads = [];
  const git = (args) => {
    gitReads.push(args.join(' '));
    if (args[0] === 'rev-parse') return HEAD;
    if (args[0] === 'status') return dirty;
    // Answered by range, so a main() that counts any other one gets a throw rather than a clean '0'.
    if (args[0] === 'rev-list') {
      const counts = { 'origin/main..HEAD': ahead, 'HEAD..origin/main': behind };
      assert.ok(Object.hasOwn(counts, args.at(-1)), `unexpected rev-list range: ${args.join(' ')}`);
      return String(counts[args.at(-1)]);
    }
    return '';
  };
  const out = { log: [], error: [], warn: [] };
  for (const level of Object.keys(out)) t.mock.method(console, level, (...a) => out[level].push(a.join(' ')));
  const run = () => main({ installedPath, settingsPath: join(dir, 'no-settings.json'), repoRoot: repo, git, claude });
  return { calls, gitReads, out, run, copyRepo, record, installPath, installedPath, repo };
}

const REINSTALL = [`plugin marketplace update ${MARKETPLACE}`, `plugin uninstall ${PLUGIN_ID}`, `plugin install ${PLUGIN_ID} -y`];

test('main reinstalls a drifted plugin: marketplace update, uninstall, then install, and exits 0 once the install matches the repo', (t) => {
  const fx = mainFixture(t);
  assert.equal(fx.run(), 0, fx.out.error.join('\n'));
  assert.deepEqual(fx.calls, REINSTALL);
  assert.ok(fx.gitReads.includes('fetch --quiet origin main'), 'it fetches before judging pushed state');
  assert.ok(fx.out.log.some((line) => line.startsWith('reinstalling — skills differ(s)')), fx.out.log.join('\n'));
  assert.ok(fx.out.log.some((line) => line.startsWith(`installed v0.1.1 @ ${HEAD.slice(0, 7)}`)), fx.out.log.join('\n'));
});

test('main does nothing to an install already at HEAD with the same published bytes', (t) => {
  const fx = mainFixture(t);
  fx.copyRepo();
  fx.record(HEAD);
  assert.equal(fx.run(), 0);
  assert.deepEqual(fx.calls, []);
  assert.ok(fx.out.log[0].startsWith('in sync — installed v0.1.1'), fx.out.log.join('\n'));
});

test('main refuses before the uninstall when the tree cannot be published, and when nothing is installed', (t) => {
  const dirty = mainFixture(t, { dirty: ' M skills/s/SKILL.md' });
  assert.equal(dirty.run(), 1);
  assert.deepEqual(dirty.calls, [], 'a blocked sync must never reach the uninstall');
  assert.ok(dirty.out.error.some((line) => line.includes('commit these first')), dirty.out.error.join('\n'));

  const missing = mainFixture(t);
  rmSync(missing.installPath, { recursive: true, force: true });
  writeFileSync(join(missing.installPath, '..', '..', 'installed_plugins.json'), JSON.stringify({ plugins: {} }));
  assert.equal(missing.run(), 1);
  assert.deepEqual(missing.calls, []);
  assert.ok(missing.out.error[0].includes('is not installed'), missing.out.error.join('\n'));
});

test('main refuses before the uninstall when HEAD is ahead of origin/main, or behind it', (t) => {
  for (const [counts, needle, remedy] of [
    [{ ahead: 2 }, 'HEAD is 2 commit(s) ahead of origin/main', 'git push'],
    [{ behind: 3 }, 'HEAD is 3 commit(s) behind origin/main', 'git pull --ff-only']
  ]) {
    const fx = mainFixture(t, counts);
    assert.equal(fx.run(), 1, needle);
    assert.deepEqual(fx.calls, [], needle);
    assert.ok(fx.out.error.some((line) => line.startsWith(needle) && line.endsWith(`\n  ${remedy}`)), fx.out.error.join('\n'));
  }
});

test('main counts both ranges only after the fetch, so a stale origin/main never judges the tree', (t) => {
  const fx = mainFixture(t);
  assert.equal(fx.run(), 0, fx.out.error.join('\n'));
  const fetched = fx.gitReads.indexOf('fetch --quiet origin main');
  assert.ok(fetched >= 0, 'it never fetched');
  for (const range of ['origin/main..HEAD', 'HEAD..origin/main']) {
    assert.ok(fx.gitReads.indexOf(`rev-list --count ${range}`) > fetched, `${range} was not read after the fetch:\n${fx.gitReads.join('\n')}`);
  }
});

// The one window that leaves the machine with no plugin: the uninstall ran and the install did not. The message has to say so and hand over the fix, and
// the error still propagates so the sync exits red.
test('main says the plugin is NOT installed, with the command that fixes it, when the install fails after the uninstall', (t) => {
  const fx = mainFixture(t, { install: 'throw' });
  assert.throws(() => fx.run(), /install exploded/);
  assert.deepEqual(fx.calls, REINSTALL);
  assert.deepEqual(fx.out.error, [
    `install failed after the uninstall — ${PLUGIN_ID} is NOT installed right now.`,
    `  claude plugin install ${PLUGIN_ID}`
  ]);
});

// A CLI that is interrupted but exits 0 lands here rather than in the install's catch, so this exit owes the repair command as well.
test('main exits 1 after the install when the plugin is no longer recorded as installed, with the command that fixes it', (t) => {
  const fx = mainFixture(t, { install: 'unrecorded' });
  assert.equal(fx.run(), 1);
  assert.deepEqual(fx.out.error, ['the plugin is no longer installed after the update', `  claude plugin install ${PLUGIN_ID}`]);
});

// bug-10's load-bearing half: a reinstall that completed but still differs is red, naming the path — and an absent path is the sparse checkout's fault, a
// present-but-stale one the version's.
test('main exits 1 when the fresh install still differs, naming the sparse checkout for an absent path and the version for stale bytes', (t) => {
  const absent = mainFixture(t, { install: 'no-agents' });
  assert.equal(absent.run(), 1);
  const absentErr = absent.out.error.join('\n');
  assert.match(absentErr, /installed agents still differ\(s\) from the repo/);
  assert.match(absentErr, /agents is absent from the install entirely, which is the sparse checkout/);

  const stale = mainFixture(t, { install: 'stale-bytes' });
  assert.equal(stale.run(), 1);
  const staleErr = stale.out.error.join('\n');
  assert.match(staleErr, /installed skills still differ\(s\) from the repo/);
  assert.match(staleErr, /a version bump in plugin\.json is the lever/);
  assert.doesNotMatch(staleErr, /sparse checkout/);
});

const FOREVER = 'setInterval(() => {}, 1000)';
const NOT_INSTALLED = [`install failed after the uninstall — ${PLUGIN_ID} is NOT installed right now.`, `  claude plugin install ${PLUGIN_ID}`];

test('runBounded kills a command that outlives its limit and says so, and rethrows every other failure unchanged', () => {
  const started = Date.now();
  assert.throws(() => runBounded(process.execPath, ['-e', FOREVER], { timeoutMs: 200 }), /timed out after 200 ms and was killed/);
  assert.ok(Date.now() - started < 5000, 'the limit did not end the wait');
  assert.throws(() => runBounded(process.execPath, ['-e', 'process.exit(3)'], { timeoutMs: 20_000 }), (error) => error.status === 3);
  assert.throws(() => runBounded(join(tmpdir(), 'no-such-command'), [], { timeoutMs: 20_000 }), (error) => error.code === 'ENOENT');
  assert.equal(runBounded(process.execPath, ['-e', 'console.log("out")'], { timeoutMs: 20_000, encoding: 'utf8' }), 'out\n');
});

// The real limits are minutes long and the real runner is the CLI this suite must never start, so the wiring of the two defaults is read from the source.
test('the default claude and git runners both go through runBounded', () => {
  const source = readFileSync(fileURLToPath(new URL('./sync-plugin.mjs', import.meta.url)), 'utf8');
  assert.match(source, /const git = .*runBounded\('git', args, \{.*timeoutMs: GIT_TIMEOUT_MS/);
  assert.match(source, /claude = .*runBounded\('claude', args, \{.*timeoutMs: CLAUDE_TIMEOUT_MS/);
  assert.doesNotMatch(source, /execFileSync\('claude'/);
});

test('main says the plugin is NOT installed when the install times out', (t) => {
  const fx = mainFixture(t, { install: () => runBounded(process.execPath, ['-e', FOREVER], { timeoutMs: 200 }) });
  assert.throws(() => fx.run(), /timed out after 200 ms and was killed/);
  assert.deepEqual(fx.out.error, NOT_INSTALLED);
});

// An uninstall that throws may or may not have removed the plugin, and only the installed record can tell. Either way the install never starts.
test('main says the plugin is still recorded when the uninstall fails before removing it', (t) => {
  const fx = mainFixture(t, {
    uninstall: () => {
      throw new Error('uninstall exploded');
    }
  });
  assert.throws(() => fx.run(), /uninstall exploded/);
  assert.deepEqual(fx.calls, REINSTALL.slice(0, 2));
  assert.equal(fx.out.error.length, 1, fx.out.error.join('\n'));
  assert.match(fx.out.error[0], /the uninstall did not finish — .* is still recorded as installed/);
});

test('main says the plugin is NOT installed when the uninstall fails after removing it', (t) => {
  const fx = mainFixture(t, {
    uninstall: ({ installedPath }) => {
      writeFileSync(installedPath, JSON.stringify({ plugins: {} }));
      throw new Error('uninstall exploded');
    }
  });
  assert.throws(() => fx.run(), /uninstall exploded/);
  assert.deepEqual(fx.calls, REINSTALL.slice(0, 2));
  assert.deepEqual(fx.out.error, NOT_INSTALLED);
});

// A CLI killed while it rewrites the record can leave half a file. readInstall throws on that, and its error must not replace the uninstall's own.
test('main names the unreadable record, and still throws the uninstall error, when a failed uninstall leaves it corrupt', (t) => {
  const fx = mainFixture(t, {
    uninstall: ({ installedPath }) => {
      writeFileSync(installedPath, '{"plugins": {');
      throw new Error('uninstall exploded');
    }
  });
  assert.throws(() => fx.run(), /uninstall exploded/);
  assert.match(fx.out.error[0], /the uninstall did not finish, and whether .* is installed is unknown — .* is not valid JSON/);
  assert.equal(fx.out.error[1], NOT_INSTALLED[1]);
});

test('main holds SIGINT from the uninstall on, not before it, and leaves no listener behind whether it returns or throws', (t) => {
  const before = process.listenerCount('SIGINT');
  const during = [];
  const count = () => during.push(process.listenerCount('SIGINT'));
  assert.equal(mainFixture(t, { update: count, uninstall: count }).run(), 0);
  assert.equal(process.listenerCount('SIGINT'), before);

  const fails = mainFixture(t, { uninstall: count, install: 'throw' });
  assert.throws(() => fails.run(), /install exploded/);
  assert.equal(process.listenerCount('SIGINT'), before);
  assert.deepEqual(during, [before, before + 1, before + 1], 'the interrupt is held during the uninstall and not during the marketplace update');
});

// Ctrl-C signals the terminal's whole foreground group, so the script and the CLI it waits on get SIGINT together. A real group with a real blocking child is
// the only way to prove the script outlives it: without the listener node dies inside execFileSync and the catch never runs.
test('Ctrl-C while the install runs still prints that the plugin is NOT installed and how to fix it', async (t) => {
  const fx = mainFixture(t);
  const script = join(fx.repo, '..', 'interrupted.mjs');
  writeFileSync(
    script,
    `import { main, runBounded } from ${JSON.stringify(new URL('./sync-plugin.mjs', import.meta.url).href)};
const git = (args) => (args[0] === 'rev-parse' ? '${HEAD}' : args[0] === 'rev-list' ? '0' : '');
const claude = (args) => {
  if (args[1] !== 'install') return;
  runBounded(process.execPath, ['-e', "console.log('INSTALL-BEGAN'); ${FOREVER}"], { timeoutMs: 20000, stdio: 'inherit' });
};
try {
  process.exitCode = main({ installedPath: ${JSON.stringify(fx.installedPath)}, settingsPath: '/no-such-settings', repoRoot: ${JSON.stringify(fx.repo)}, git, claude });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`
  );
  const child = spawn(process.execPath, [script], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const killGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const guard = setTimeout(() => killGroup('SIGKILL'), 20_000);
  t.after(() => {
    clearTimeout(guard);
    killGroup('SIGKILL');
  });
  let output = '';
  let interrupted = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (interrupted || !output.includes('INSTALL-BEGAN')) return;
      interrupted = true;
      killGroup('SIGINT');
    });
  }
  const [code, signal] = await new Promise((resolve) => child.on('close', (...result) => resolve(result)));
  assert.ok(interrupted, output);
  assert.deepEqual([code, signal], [1, null], output);
  for (const line of NOT_INSTALLED) assert.ok(output.includes(line), output);
});
