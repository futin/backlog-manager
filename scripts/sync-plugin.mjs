#!/usr/bin/env node
// Reinstalls this repo's own plugin into ~/.claude/plugins so the installed
// copy of the skills matches what this repo has published.
//
// It exists because a plugin install is a *copy*, not a link: editing
// skills/ changes nothing for the running Claude Code until the plugin is
// reinstalled. That gap is silent and it bites — the `started` marker
// shipped in fcd3d16 and the installed plugin sat on the first commit for
// weeks.
//
// The marketplace source is the private GitHub repo (SSH), sparse-checked
// out to `.claude-plugin skills agents`, so what lands is ~400KB of tracked files
// rather than the ~215MB full-directory copy the old `directory` source
// made — node_modules, dist and all, since the CLI honours no ignore file.
// The CLI also rejects a `file://` source (checked against 2.1.246), so a
// local-only git source is not an alternative.
// The price of that is git's own rule: the installer sees committed,
// pushed work and nothing else. So this script refuses to run on anything
// less rather than installing stale code and reporting success.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'backlog-manager@backlog-manager-marketplace';
export const MARKETPLACE = 'backlog-manager-marketplace';

// The paths the marketplace sparse-checkout carries. Anything a skill needs
// at runtime has to live under one of them, so the check below is not
// paranoia: a skill that reaches outside these is broken once installed,
// and broken in a way that only shows up on someone else's machine.
//
// `agents` joined this list once backlog-reviewer (agents/backlog-reviewer.md)
// existed to publish: Claude Code discovers a plugin's agents the same way it
// discovers skills, by walking a root-level directory in the installed copy,
// so an agent left out of this list is invisible post-install even though it
// sits right there in the repo. This list is only this script's half of that
// fix — the other half is each machine's own sparse checkout, declared in
// ~/.claude/settings.json under
// extraKnownMarketplaces.<marketplace>.source.sparsePaths (NOT in
// known_marketplaces.json, which is a cache reconciled from it on session
// start), and that declaration needs `agents` too before the agent resolves.
// missingSparsePaths warns about the gap; the post-install check fails on it.
export const PUBLISHED_PATHS = ['skills', '.claude-plugin', 'agents'];

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLED = join(homedir(), '.claude', 'plugins', 'installed_plugins.json');
// The *declaration* of what the marketplace sparse-checks out. Its cache,
// ~/.claude/plugins/known_marketplaces.json, is re-materialized from this file
// on every session start, so this is the copy worth reading and the only one
// worth telling anyone to edit. Read-only here: see missingSparsePaths.
const SETTINGS = join(homedir(), '.claude', 'settings.json');

// Limits for the two commands that can reach the network. The `claude` CLI has a git timeout of its own for plugins (`CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS`),
// and its message is the better one, so the limit here is generous enough to let it win and exists for a CLI that never returns at all. `git` covers the
// `fetch`.
const CLAUDE_TIMEOUT_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 2 * 60_000;

// "10 min" for a shipped limit, "200 ms" for a test's.
const formatLimit = (ms) => (ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms} ms`);

// `execFileSync` with a limit (#1057): without one a stalled `git fetch` or clone held the sync forever, and between the uninstall and the install that is a
// machine with no plugin and no message saying so. SIGKILL, because a blocking spawn sends its signal once and then waits — a child that ignores SIGTERM
// would bring the hang back. Every failure but the timeout is rethrown as it came, so a caller still sees the exit status or ENOENT.
export function runBounded(command, args, { timeoutMs, ...options }) {
  try {
    return execFileSync(command, args, { ...options, timeout: timeoutMs, killSignal: 'SIGKILL' });
  } catch (error) {
    if (error.code !== 'ETIMEDOUT') throw error;
    throw new Error(`${[command, ...args].join(' ')} timed out after ${formatLimit(timeoutMs)} and was killed`);
  }
}

const git = (args, cwd = REPO_ROOT) => runBounded('git', args, { cwd, encoding: 'utf8', timeoutMs: GIT_TIMEOUT_MS }).trim();

// Hashes path + bytes, not just bytes, so a rename or a deletion changes the
// digest too. Sorted, because readdir order is not a promise.
//
// Two ways to list the files, and which side gets which is the whole of #270. `tracked: true` asks git (`git ls-files`) and is for the REPO side: the
// installer clones git, so what git tracks is the most an install can ever carry, and the dirty check (`git status --porcelain`) cannot see a git-ignored
// file. Walking the repo instead hashed a Finder `.DS_Store` under `skills/` into the repo's digest — invisible to the dirty check, never delivered by the
// clone — so every sync reinstalled, still differed afterwards, and exited 1 telling the user to bump plugin.json. The walk stays for the INSTALL side, a
// plain copy with no `.git` to ask, where any stray file really is a difference from what git delivered.
//
// A tracked path that is missing on disk (deleted, not yet committed) is left out, the same as the walk would leave it out — the deletion moves the digest,
// and the dirty check is what refuses to publish it. A tree git tracks nothing under answers '' exactly as a missing one does: git has no empty
// directories, so no install can be cloned with anything there.
export function hashTree(root, { tracked = false } = {}) {
  if (!existsSync(root)) return '';
  const files = tracked ? trackedFiles(root) : walkFiles(root);
  if (tracked && files.length === 0) return '';
  const digest = createHash('sha256');
  for (const file of files.sort()) {
    digest.update(relative(root, file).split('\\').join('/'));
    digest.update('\0');
    digest.update(readFileSync(file));
    digest.update('\0');
  }
  return digest.digest('hex');
}

function walkFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(root);
  return files;
}

// `-z` so a path git would otherwise quote (non-ASCII, a space) comes back verbatim. Run with `cwd: root`, so the list is scoped to the tree and relative to
// it. Regular files only, by lstat: the walk skips symlinks, and the two listings must agree on what a file is or the sides could never match.
function trackedFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: root, encoding: 'utf8' });
  return out
    .split('\0')
    .filter(Boolean)
    .map((rel) => join(root, rel))
    .filter((full) => {
      try {
        return lstatSync(full).isFile();
      } catch {
        return false;
      }
    });
}

// One digest per published path, keyed by the path. This replaced a lone
// hashTree('skills') pair that was the whole of bug-10: `agents/` was never
// hashed on either side, so an install whose sparse checkout had never written
// it at all was indistinguishable from a complete one, and the short-circuit
// below declined to reinstall forever — the one path it measured never moved.
//
// hashTree answers '' for a root that is not there, so an absent path *is*
// drift here with no separate existence check to keep in sync. `gitCommitSha`
// cannot cover for this: it records which commit the install was cloned from,
// not which paths the sparse checkout wrote out of it, and the same sha
// legitimately yields an install with or without `agents/`.
//
// `options` is hashTree's: the repo side passes `{ tracked: true }`, the install side nothing (see hashTree for why the two sides list files differently).
export function publishedDigests(root, options) {
  return Object.fromEntries(PUBLISHED_PATHS.map((path) => [path, hashTree(join(root, path), options)]));
}

// The published paths whose digests disagree, in PUBLISHED_PATHS order rather
// than object-key order, so the reason a reinstall is happening reads the same
// way every run.
export function driftedPaths(repoDigests, installDigests) {
  return PUBLISHED_PATHS.filter((path) => repoDigests[path] !== installDigests[path]);
}

// The published paths this machine's marketplace declaration leaves out of its
// sparse checkout — the reason an install can come up short of the repo even
// when the sync did everything right.
//
// Two silences are deliberate. No `sparsePaths` key at all clones the whole
// repo, which carries every published path by definition. And a declaration
// this script cannot see is not a declaration that is wrong: the lever
// legitimately lives at any settings tier (user, project, local, managed) or in
// `claude plugin marketplace add --sparse`, so an absent entry warns about
// nothing. The post-install check is the authoritative one; this is a hint.
export function missingSparsePaths(settings, marketplace = MARKETPLACE) {
  const declared = settings?.extraKnownMarketplaces?.[marketplace]?.source?.sparsePaths;
  if (!Array.isArray(declared)) return [];
  return PUBLISHED_PATHS.filter((path) => !declared.includes(path));
}

// Absent, unreadable or malformed settings all mean the same thing to the
// caller — nothing to hint from — so they collapse into one undefined.
export function readSettings(settingsPath = SETTINGS) {
  try {
    return JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch {
    return undefined;
  }
}

// The installed record is the only thing that knows where the copy landed
// and which commit it came from; neither is reconstructable from the repo
// once the two have drifted.
//
// A malformed file is NOT the missing-file case: answering undefined would send main() to "not installed — run claude plugin install", which is false
// and would hide a corrupt record behind a reinstall. It throws naming the file instead, so the sync stops with a line that says what to look at.
export function readInstall(installedPath = INSTALLED) {
  if (!existsSync(installedPath)) return undefined;
  let record;
  try {
    record = JSON.parse(readFileSync(installedPath, 'utf8'));
  } catch (error) {
    throw new Error(`${installedPath} is not valid JSON (${error.message}) — fix or restore it, then run this again`);
  }
  const entries = record?.plugins?.[PLUGIN_ID];
  if (!Array.isArray(entries)) return undefined;
  return entries.find((entry) => entry.scope === 'user') ?? entries[0];
}

// Returns the reason this tree cannot be published, or undefined when it
// can. Split out from main so the tests can drive it with fake git output
// rather than a real repo in a broken state.
export function publishBlocker({ dirty, ahead, behind }) {
  if (dirty.length > 0) {
    return (
      `uncommitted changes under ${PUBLISHED_PATHS.join('/, ')}/:\n${dirty.map((f) => `  ${f}`).join('\n')}\n` +
      'The installer reads git, not the working tree — commit these first.'
    );
  }
  if (ahead > 0) {
    return `HEAD is ${ahead} commit(s) ahead of origin/main. The marketplace clones from GitHub, so push first:\n  git push`;
  }
  if (behind > 0) {
    return `HEAD is ${behind} commit(s) behind origin/main — pull before syncing, or the install will move backwards:\n  git pull --ff-only`;
  }
  return undefined;
}

function du(dir) {
  try {
    return execFileSync('du', ['-sh', dir], { encoding: 'utf8' }).split('\t')[0].trim();
  } catch {
    return '?';
  }
}

// The old `directory` source left a full ~215MB copy of the repo per
// version and nothing reaped them. The sparse git source makes new copies
// small, but the fat ones from before are still on disk, so the prune stays.
// Exported for sync-plugin.test.mjs, which pins the three entries it must never remove.
export function pruneOldVersions(installPath, keptVersion) {
  const versionsDir = dirname(installPath);
  if (!existsSync(versionsDir)) return [];
  const removed = [];
  for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === keptVersion) continue;
    const stale = join(versionsDir, entry.name);
    // .in_use marks a copy some running session still has open. Leaving it
    // is the conservative call: a stale directory costs disk, a yanked one
    // costs somebody's session mid-command.
    if (existsSync(join(stale, '.in_use'))) {
      console.log(`  kept ${entry.name} (${du(stale)}, .in_use — a session still has it open)`);
      continue;
    }
    const size = du(stale);
    rmSync(stale, { recursive: true, force: true });
    removed.push(`${entry.name} (${size})`);
  }
  return removed;
}

// The two lines for a machine left with no plugin: what happened, and the one command that repairs it.
function reportNotInstalled() {
  console.error(`install failed after the uninstall — ${PLUGIN_ID} is NOT installed right now.`);
  console.error(`  claude plugin install ${PLUGIN_ID}`);
}

// An uninstall that threw may have removed the plugin before it did, and only the installed record can tell. Reading that record can throw too — a CLI killed
// while rewriting it leaves half a file — and that must not replace the uninstall's own error, so it becomes the third answer here instead.
function reportUnfinishedUninstall(installedPath) {
  let install;
  try {
    install = readInstall(installedPath);
  } catch (error) {
    console.error(`the uninstall did not finish, and whether ${PLUGIN_ID} is installed is unknown — ${error.message}`);
    console.error(`  claude plugin install ${PLUGIN_ID}`);
    return;
  }
  if (install) console.error(`the uninstall did not finish — ${PLUGIN_ID} is still recorded as installed. Run this again to finish the sync.`);
  else reportNotInstalled();
}

// Every outside effect main() has — the installed record, the settings file, the repo it measures, git and the `claude` CLI — is a parameter with the real
// one as its default, and main() answers an exit code instead of calling process.exit. That is what lets sync-plugin.test.mjs drive the whole sequence
// (uninstall then install, the recovery message when the install fails in between, the post-install drift check) against a throwaway repo and a fake
// `claude`: without it the only way to run main() was to really reinstall this machine's plugin, so no test ever did and only the helpers were pinned.
export function main({
  installedPath = INSTALLED,
  settingsPath = SETTINGS,
  repoRoot = REPO_ROOT,
  git: runGit = (args) => git(args, repoRoot),
  claude = (args) => runBounded('claude', args, { stdio: 'inherit', timeoutMs: CLAUDE_TIMEOUT_MS })
} = {}) {
  const install = readInstall(installedPath);
  if (!install) {
    console.error(`${PLUGIN_ID} is not installed. Install it once, then this script keeps it current:`);
    console.error(`  claude plugin install ${PLUGIN_ID}`);
    return 1;
  }

  const head = runGit(['rev-parse', 'HEAD']);
  const repoDigests = publishedDigests(repoRoot, { tracked: true });
  const drifted = driftedPaths(repoDigests, publishedDigests(install.installPath));

  if (drifted.length === 0 && install.gitCommitSha === head) {
    // Name what was compared. The old wording — "same skills as the working
    // tree" — was true and read as "the install is current", which is how an
    // install with no agents/ at all went unnoticed through repeated syncs.
    console.log(`in sync — installed v${install.version} is ${head.slice(0, 7)}, same ${PUBLISHED_PATHS.join(', ')} as the working tree`);
    return 0;
  }

  console.log(
    drifted.length > 0
      ? `reinstalling — ${drifted.join(', ')} differ(s) from the working tree`
      : `reinstalling — installed commit ${install.gitCommitSha?.slice(0, 7) ?? 'unknown'}, repo HEAD ${head.slice(0, 7)}`
  );

  // origin is the marketplace's actual source, so its idea of main is what
  // gets installed. Fetch before comparing or a stale ref makes a pushed
  // tree look unpushed.
  runGit(['fetch', '--quiet', 'origin', 'main']);
  const blocker = publishBlocker({
    dirty: runGit(['status', '--porcelain', '--', ...PUBLISHED_PATHS])
      .split('\n')
      .filter(Boolean),
    ahead: Number(runGit(['rev-list', '--count', 'origin/main..HEAD'])),
    behind: Number(runGit(['rev-list', '--count', 'HEAD..origin/main']))
  });
  if (blocker) {
    console.error(blocker);
    return 1;
  }

  // Before anything is removed, not after: the actionable line has to be
  // readable rather than buried under install output. It only ever warns —
  // aborting here is fine, but this check must never be able to abort between
  // the uninstall and the install, the one window that leaves the machine with
  // no plugin at all.
  const undeclared = missingSparsePaths(readSettings(settingsPath));
  if (undeclared.length > 0) {
    console.warn(`warning: ${settingsPath} declares this marketplace without ${undeclared.join(', ')} —`);
    console.warn(`  extraKnownMarketplaces.${MARKETPLACE}.source.sparsePaths`);
    console.warn('  the install will come up short of the repo until those are added there.');
  }

  const run = claude;
  run(['plugin', 'marketplace', 'update', MARKETPLACE]);

  // Not `plugin update`: that compares the version in plugin.json and stops
  // at "already at the latest version (0.1.1)" no matter how far the commit
  // behind it has moved. The cache directory is keyed by version, so the
  // only ways past it are a patch bump on every skills edit — which is
  // another commit and another push before anything installs — or this:
  // uninstall, install, and let the fresh clone carry whatever HEAD says.
  // The reinstall is cheap precisely because the source is sparse (~400KB).
  //
  // Ctrl-C reaches this process and the CLI together, and node's default is to die inside the blocking spawn, before any `catch` below could print. A SIGINT
  // listener that does nothing keeps this process alive while the CLI still dies, so the spawn throws and the message comes out. Held for this window only:
  // before the uninstall nothing has been removed, and Ctrl-C should simply stop the script.
  const holdInterrupt = () => {};
  process.on('SIGINT', holdInterrupt);
  try {
    try {
      run(['plugin', 'uninstall', PLUGIN_ID]);
    } catch (error) {
      reportUnfinishedUninstall(installedPath);
      throw error;
    }
    try {
      run(['plugin', 'install', PLUGIN_ID, '-y']);
    } catch (error) {
      // The uninstall already happened, so a failure here leaves the machine
      // with no plugin at all. Say so plainly and hand over the one command
      // that fixes it rather than letting a stack trace imply a smaller mess.
      reportNotInstalled();
      throw error;
    }
  } finally {
    process.removeListener('SIGINT', holdInterrupt);
  }

  const after = readInstall(installedPath);
  if (!after) {
    console.error('the plugin is no longer installed after the update');
    console.error(`  claude plugin install ${PLUGIN_ID}`);
    return 1;
  }
  const afterDigests = publishedDigests(after.installPath);
  const stillDrifted = driftedPaths(repoDigests, afterDigests);
  if (stillDrifted.length > 0) {
    // This is the load-bearing half of the bug-10 fix: it turns "the reviewer
    // agent silently is not there" into a red sync naming the file to edit.
    console.error(`installed ${stillDrifted.join(', ')} still differ(s) from the repo at ${after.installPath}`);
    console.error(`installed commit ${after.gitCommitSha?.slice(0, 7) ?? 'unknown'}, repo HEAD ${head.slice(0, 7)}`);

    // A reinstall that completed and still has *nothing* at a published path
    // is the sparse-checkout shortfall by elimination — the clone never
    // carried it, so no reinstall through any route can produce it.
    const absent = stillDrifted.filter((path) => afterDigests[path] === '');
    if (absent.length > 0) {
      console.error(
        `\n${absent.join(', ')} ${absent.length === 1 ? 'is' : 'are'} absent from the install entirely, which is the sparse checkout, not this sync. Add ${absent.length === 1 ? 'it' : 'them'} here:`
      );
      console.error(`  ${settingsPath} → extraKnownMarketplaces.${MARKETPLACE}.source.sparsePaths`);
      console.error(
        'Not known_marketplaces.json — that file is a cache reconciled from the above on the next session start, so an edit to it is reverted (and is itself what triggers the revert).'
      );
      console.error('Then start a Claude Code session so the marketplace clone is re-sparsed, and run this again.');
    } else {
      // The cache directory is keyed by the version in plugin.json, so an
      // update that carries new files under an unchanged version has to
      // overwrite in place. When it doesn't, a version bump is the lever.
      console.error('the install carries every published path but not the current bytes — a version bump in plugin.json is the lever.');
    }
    return 1;
  }

  console.log(`installed v${after.version} @ ${after.gitCommitSha?.slice(0, 7) ?? '?'} → ${after.installPath} (${du(after.installPath)})`);
  const removed = pruneOldVersions(after.installPath, after.version);
  if (removed.length > 0) console.log(`pruned ${removed.length} stale copy/copies: ${removed.join(', ')}`);
  console.log('restart Claude Code for the new skills to load');
  return 0;
}

// Twin of `isMain` in `skills/backlog/tools/backlog.mjs`, which carries the reasoning; `scripts/run-as-main.test.mjs` pins every copy.
function isMain(url) {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

// Guarded so the test file can import the helpers without reinstalling
// anything as a side effect.
if (isMain(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
