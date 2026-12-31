// `merge-check`, the leftover probe and worktree creation: what the run checks before it merges, and the tree it cuts for an item.
// orchestrate.mjs's suite is split across the orchestrate*.test.mjs files beside it, because `node --test` runs files in parallel and the tests inside one
// file one after another (#390). The shared harness is orchestrate-test-lib.mjs. A new case goes into the file for its topic; a file that grows past ~60 s
// on an idle run is split again rather than grown — docs/subsystems/invariants.md, "Where a test file sits decides which runner executes it".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
// The namespace import is for exports a later case reaches for by name, so a missing export fails ITS case rather
// than the whole file's link step.
import * as orch from './orchestrate.mjs';
import {
  GROOMED_BUG_BODY,
  MC_ID,
  SCRIPT,
  TEST_SESSION_ID,
  apiItem,
  asTracker,
  assertRefused,
  basedFixture,
  branchList,
  claimRoutes,
  commitEverything,
  effectiveStop,
  gateRoutes,
  gitOk,
  leftover,
  mergeCheck,
  mergeCheckFixture,
  publishedDetail,
  readRunJson,
  run,
  runApi,
  runAs,
  runFile,
  seedReadyTask,
  stageOf,
  trackerFixture,
  treeListing,
  withApi
} from './orchestrate-test-lib.mjs';

// --- merge-check: the base tree and both merge preconditions -----------------
//
// SKILL.md §9 used to spell out finding the tree that holds the base, creating
// one when none does, and the two preconditions on it, as ~7.6k chars of prose a
// model re-read every turn. `merge-check <id>` runs that sequence. The cases
// below ARE the behaviour the prose used to describe, run against real temp git
// repos — including the three outcomes of the base-tree scan, which no test
// could execute while they lived in markdown.

test('merge-check 1: base checked out in the project root and clean — merge, root is the base tree, nothing created, stage merging', (t) => {
  const fx = mergeCheckFixture(t);

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'merge');
  assert.equal(verdict.baseTree, fx.project);
  assert.equal(verdict.created, false);
  assert.equal(stageOf(fx), 'merging');
  assert.deepEqual(readRunJson(fx).baseTree, { path: fx.project, created: false });
  // The two scratch files go under the run's own directory, as the prose always put them.
  const verifyDir = path.join(path.dirname(runFile(fx.home, fx.project)), 'verify');
  assert.equal(fs.readFileSync(path.join(verifyDir, `${MC_ID}.branch-paths`), 'utf8').trim(), 'src/a.ts');
  assert.equal(fs.readFileSync(path.join(verifyDir, `${MC_ID}.dirty-paths`), 'utf8').trim(), '');
});

test('merge-check 2: a base held by no tree gets .worktrees/_base-<sanitised> — created true on stdout and in the run file, merge', (t) => {
  const fx = mergeCheckFixture(t, { base: 'feature/tracker-backed' });

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  const expected = path.join(fx.project, '.worktrees', '_base-feature-tracker-backed');
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'merge');
  assert.equal(verdict.baseTree, expected);
  assert.equal(verdict.created, true);
  assert.deepEqual(readRunJson(fx).baseTree, { path: expected, created: true });
  assert.equal(gitOk(expected, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/feature/tracker-backed');
  assert.ok(treeListing(fx.project).includes(expected));
  assert.equal(stageOf(fx), 'merging');
});

test('merge-check 3: _base-<x> already exists and holds another branch — park naming that path, no new worktree', (t) => {
  const fx = mergeCheckFixture(t, { base: 'x' });
  const squatter = path.join(fx.project, '.worktrees', '_base-x');
  gitOk(fx.project, 'worktree', 'add', squatter, '-b', 'something-else', 'main');
  const before = treeListing(fx.project);

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'park');
  assert.ok(verdict.detail.includes(squatter), `the detail does not name the path: ${verdict.detail}`);
  assert.ok(verdict.detail.includes('kept for a manual merge'));
  assert.equal(stageOf(fx), 'parked');
  assert.deepEqual(readRunJson(fx).attention, [{ id: MC_ID, kind: 'parked', detail: verdict.detail }], 'the park is the same attention entry the prose wrote');
  assert.deepEqual(treeListing(fx.project), before, 'a worktree was created');
  assert.equal(readRunJson(fx).baseTree, undefined, 'nothing was created or found, so no base tree is recorded');
});

// Cases 4-5 are NOT reachable through the full command: treeHoldingBranch only matches
// `branch refs/heads/<base>`, so a detached or switched tree is never chosen as the base tree and the tool creates
// `_base-<base>` instead, as the prose did. Precondition 1 now guards the window inside one process, which is why it
// is exercised here as an exported function on a prepared tree.
test('merge-check 4 (precondition-1 function, not the full command): a base tree on a detached HEAD parks, with the template filled as "a detached HEAD"', (t) => {
  const fx = mergeCheckFixture(t);
  const tree = path.join(fx.project, '.worktrees', 'detached-tree');
  gitOk(fx.project, 'worktree', 'add', '--detach', tree, 'main');

  const result = orch.baseTreePrecondition(tree, 'main', MC_ID);

  assert.equal(result.verdict, 'park');
  assert.equal(result.detail, `base tree ${tree} is on a detached HEAD, not refs/heads/main — branch backlog/${MC_ID} kept for a manual merge`);
  assert.ok(result.detail.includes('is on a detached HEAD, not refs/heads/main'));
});

test('merge-check 5 (precondition-1 function, not the full command): a base tree on refs/heads/other parks naming that ref', (t) => {
  const fx = mergeCheckFixture(t);
  const tree = path.join(fx.project, '.worktrees', 'other-tree');
  gitOk(fx.project, 'worktree', 'add', tree, '-b', 'other', 'main');

  const result = orch.baseTreePrecondition(tree, 'main', MC_ID);

  assert.equal(result.verdict, 'park');
  assert.equal(result.detail, `base tree ${tree} is on refs/heads/other, not refs/heads/main — branch backlog/${MC_ID} kept for a manual merge`);
  assert.equal(orch.baseTreePrecondition(fx.project, 'main', MC_ID), null, 'a tree on the base passes');
});

test('merge-check 6: an unstaged edit the branch also touches is an overlap — nothing parked; --park-on-overlap parks with the exact template', (t) => {
  const fx = mergeCheckFixture(t);
  fs.writeFileSync(path.join(fx.project, 'src', 'a.ts'), 'edited by a person\n');

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'overlap');
  assert.deepEqual(verdict.paths, ['src/a.ts']);
  assert.equal(stageOf(fx), 'merging', 'an overlap parks nothing — the body may still resolve on the worktree side');
  assert.deepEqual(readRunJson(fx).attention, []);

  const parked = mergeCheck(fx, MC_ID, '--park-on-overlap');

  assert.equal(parked.status, 0, parked.stderr);
  const parkVerdict = JSON.parse(parked.stdout.trim());
  assert.equal(parkVerdict.verdict, 'park');
  assert.equal(
    parkVerdict.detail,
    `merge would be refused: src/a.ts are uncommitted in ${fx.project} and this branch also touches them — commit or stash them, then merge backlog/${MC_ID} by hand`
  );
  assert.equal(stageOf(fx), 'parked');
  assert.deepEqual(readRunJson(fx).attention, [{ id: MC_ID, kind: 'parked', detail: parkVerdict.detail }]);
});

test('merge-check 7: a STAGED-only edit the branch also touches is an overlap (a git-diff-only probe reads clean over it)', (t) => {
  const fx = mergeCheckFixture(t);
  fs.writeFileSync(path.join(fx.project, 'src', 'a.ts'), 'staged by a person\n');
  gitOk(fx.project, 'add', 'src/a.ts');
  assert.equal(gitOk(fx.project, 'diff', '--name-only'), '', 'the fixture must be staged-only');

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'overlap');
  assert.deepEqual(verdict.paths, ['src/a.ts']);
});

test('merge-check 8: a dirty file the branch does not touch is not an overlap — merge', (t) => {
  const fx = mergeCheckFixture(t);
  fs.writeFileSync(path.join(fx.project, 'README.md'), 'a person is editing this\n');

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout.trim()).verdict, 'merge');
  const verifyDir = path.join(path.dirname(runFile(fx.home, fx.project)), 'verify');
  assert.equal(fs.readFileSync(path.join(verifyDir, `${MC_ID}.dirty-paths`), 'utf8').trim(), 'README.md');
});

test('merge-check 8f: a staged rename of a file the branch edits is an overlap, named by its OLD path', (t) => {
  const fx = mergeCheckFixture(t);
  // With rename detection the probe would list only `src/b.ts`, which the branch never touched, and the merge would read as clean.
  gitOk(fx.project, 'mv', 'src/a.ts', 'src/b.ts');

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'overlap');
  assert.deepEqual(verdict.paths, ['src/a.ts']);
});

// Outcome 1 with a tree that is neither the project root nor one the run made: a person's own worktree. `created: true` here would hand §10 the
// authority to remove it.
test('merge-check 8g: a base held by a worktree a person made is the base tree, with created false', (t) => {
  const fx = mergeCheckFixture(t, { base: 'feature/x' });
  const theirs = path.join(fx.project, '.worktrees', 'my-own-tree');
  gitOk(fx.project, 'worktree', 'add', theirs, 'feature/x');
  const trees = treeListing(fx.project);

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'merge');
  assert.equal(verdict.baseTree, theirs);
  assert.equal(verdict.created, false);
  assert.deepEqual(readRunJson(fx).baseTree, { path: theirs, created: false });
  assert.deepEqual(treeListing(fx.project), trees, 'a second base worktree was created');
});

// Cases 6-8 run on the default base, where the base tree IS the project root, so a probe that read the root would pass all three. 8b-8e split the
// two trees with `--base`: the dirt that can refuse a merge is the dirt in the tree being WRITTEN to, and dirt in the root says nothing about it.

/** A `--base` run whose first `merge-check` has already created the base tree, clean. `baseTree` is that tree, never the project root. */
function splitBaseFixture(t) {
  const fx = mergeCheckFixture(t, { base: 'feature/tracker-backed' });
  const baseTree = path.join(fx.project, '.worktrees', '_base-feature-tracker-backed');
  const first = verdictOf(mergeCheck(fx, MC_ID));
  assert.equal(first.verdict, 'merge', 'the base tree must start clean');
  assert.equal(first.baseTree, baseTree);
  const dirtyPathsFile = path.join(path.dirname(runFile(fx.home, fx.project)), 'verify', `${MC_ID}.dirty-paths`);
  return { ...fx, baseTree, dirtyPathsFile };
}

test('merge-check 8b: on a --base run, an unstaged edit in the BASE tree the branch also touches is an overlap', (t) => {
  const fx = splitBaseFixture(t);
  fs.writeFileSync(path.join(fx.baseTree, 'src', 'a.ts'), 'edited by a person\n');

  const verdict = verdictOf(mergeCheck(fx, MC_ID));

  assert.equal(verdict.verdict, 'overlap');
  assert.deepEqual(verdict.paths, ['src/a.ts']);
  assert.equal(verdict.baseTree, fx.baseTree);
});

test('merge-check 8c: on a --base run, a STAGED-only edit in the BASE tree the branch also touches is an overlap', (t) => {
  const fx = splitBaseFixture(t);
  fs.writeFileSync(path.join(fx.baseTree, 'src', 'a.ts'), 'staged by a person\n');
  gitOk(fx.baseTree, 'add', 'src/a.ts');
  assert.equal(gitOk(fx.baseTree, 'diff', '--name-only'), '', 'the fixture must be staged-only');

  const verdict = verdictOf(mergeCheck(fx, MC_ID));

  assert.equal(verdict.verdict, 'overlap');
  assert.deepEqual(verdict.paths, ['src/a.ts']);
  assert.equal(verdict.baseTree, fx.baseTree);
});

test('merge-check 8d: on a --base run, the same path dirty in the project root only, unstaged then staged, is not an overlap — merge', (t) => {
  const fx = splitBaseFixture(t);
  // Unstaged first, then staged-only, each asserted alone: dirt in both states at once would not say which of the two reads went to the root.
  fs.writeFileSync(path.join(fx.project, 'src', 'a.ts'), 'edited by a person\n');
  assert.equal(gitOk(fx.project, 'diff', '--name-only').trim(), 'src/a.ts', 'the root must be dirty, unstaged');

  const unstaged = verdictOf(mergeCheck(fx, MC_ID));

  assert.equal(unstaged.verdict, 'merge');
  assert.equal(unstaged.baseTree, fx.baseTree);
  assert.equal(fs.readFileSync(fx.dirtyPathsFile, 'utf8'), '');

  gitOk(fx.project, 'add', 'src/a.ts');
  assert.equal(gitOk(fx.project, 'diff', '--name-only'), '', 'the root must now be staged-only');
  assert.equal(gitOk(fx.project, 'diff', '--cached', '--name-only').trim(), 'src/a.ts');

  const staged = verdictOf(mergeCheck(fx, MC_ID));

  assert.equal(staged.verdict, 'merge');
  assert.equal(staged.baseTree, fx.baseTree);
  assert.equal(fs.readFileSync(fx.dirtyPathsFile, 'utf8'), '');
});

test('merge-check 8e: on a --base run, a dirty file in the BASE tree the branch does not touch is recorded, not an overlap — merge', (t) => {
  const fx = splitBaseFixture(t);
  fs.writeFileSync(path.join(fx.baseTree, 'README.md'), 'a person is editing this\n');

  const verdict = verdictOf(mergeCheck(fx, MC_ID));

  assert.equal(verdict.verdict, 'merge');
  assert.equal(verdict.baseTree, fx.baseTree);
  assert.equal(fs.readFileSync(fx.dirtyPathsFile, 'utf8'), 'README.md\n');
});

test('merge-check 9: no run exits 3, a foreign lease 7, an unknown id 1, a missing backlog/<id> 1 — and none of them writes the run file', (t) => {
  // No run at all.
  const bare = basedFixture(t);
  assert.equal(run(bare.project, bare.home, 'merge-check', MC_ID).status, 3);
  assert.equal(fs.existsSync(runFile(bare.home, bare.project)), false);

  const fx = mergeCheckFixture(t, { ids: [MC_ID, 'task-2'] });
  // task-2 is queued but its branch is deleted.
  gitOk(fx.project, 'worktree', 'remove', '--force', path.join(fx.project, '.worktrees', 'task-2'));
  gitOk(fx.project, 'branch', '-D', 'backlog/task-2');
  const file = runFile(fx.home, fx.project);
  const before = fs.readFileSync(file);

  assertRefused(run(fx.project, fx.home, 'merge-check'), 1, /^usage: orchestrate\.mjs merge-check <itemId>/m, 'no id is a usage error');
  assertRefused(run(fx.project, fx.home, 'merge-check', MC_ID, '--bogus'), 1, /^usage: orchestrate\.mjs merge-check <itemId>/m, 'an unknown flag is a usage error');
  assertRefused(run(fx.project, fx.home, 'merge-check', 'task-99'), 1, /unknown item id: task-99/, 'an unknown id');
  const missing = run(fx.project, fx.home, 'merge-check', 'task-2');
  assertRefused(missing, 1, /there is no branch backlog\/task-2 in /);
  assert.ok(before.equals(fs.readFileSync(file)), 'a refusal wrote the run file');

  // A foreign driver: the run is led by sess-a, so sess-b is refused.
  const led = basedFixture(t);
  seedReadyTask(led.project, MC_ID, 'Item');
  commitEverything(led.project, 'seed');
  assert.equal(runAs('sess-a', led.project, led.home, 'init', '--project', led.project).status, 0);
  gitOk(led.project, 'branch', `backlog/${MC_ID}`);
  const ledBefore = fs.readFileSync(runFile(led.home, led.project));
  assert.equal(runAs('sess-b', led.project, led.home, 'merge-check', MC_ID).status, 7);
  assert.ok(ledBefore.equals(fs.readFileSync(runFile(led.home, led.project))), 'a foreign lease refusal wrote the run file');
});

test('merge-check 10: a second item on a run that created the base tree reuses it — same path, created still true, one worktree', (t) => {
  const fx = mergeCheckFixture(t, { base: 'feature/tracker-backed', ids: [MC_ID, 'task-2'] });
  const first = JSON.parse(mergeCheck(fx, MC_ID).stdout.trim());
  assert.equal(first.created, true);
  const trees = treeListing(fx.project);

  const out = mergeCheck(fx, 'task-2');

  assert.equal(out.status, 0, out.stderr);
  const second = JSON.parse(out.stdout.trim());
  assert.equal(second.verdict, 'merge');
  assert.equal(second.baseTree, first.baseTree);
  assert.equal(second.created, true, 'once true, created stays true — the run still owns that worktree');
  assert.deepEqual(readRunJson(fx).baseTree, { path: first.baseTree, created: true });
  assert.deepEqual(treeListing(fx.project), trees, 'a second base worktree was created');
});

test('merge-check 11: status --json after a created base tree carries baseTree.created true (what §10 and a resumed run read)', (t) => {
  const fx = mergeCheckFixture(t, { base: 'feature/tracker-backed' });
  assert.equal(mergeCheck(fx, MC_ID).status, 0);

  const status = run(fx.project, fx.home, 'status', '--json');

  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).baseTree.created, true);
  assert.equal(JSON.parse(status.stdout).baseTree.path, path.join(fx.project, '.worktrees', '_base-feature-tracker-backed'));
});

test('merge-check 12: a base held only by a worktree mid-rebase is invisible to the scan, `worktree add` refuses, and it parks quoting git — nothing created, created not set', (t) => {
  const fx = mergeCheckFixture(t, { base: 'feature/x' });
  // A REAL mid-rebase tree: feature/x conflicts with main, so `rebase` stops and leaves HEAD detached.
  const holder = path.join(fx.project, '.worktrees', 'rebasing');
  gitOk(fx.project, 'worktree', 'add', holder, 'feature/x');
  fs.writeFileSync(path.join(holder, 'src', 'a.ts'), 'feature side\n');
  gitOk(holder, 'commit', '-q', '-am', 'feature side');
  fs.writeFileSync(path.join(fx.project, 'src', 'a.ts'), 'main side\n');
  gitOk(fx.project, 'commit', '-q', '-am', 'main side');
  const rebase = spawnSync('git', ['-C', holder, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'rebase', 'main'], { encoding: 'utf8' });
  assert.notEqual(rebase.status, 0, 'the fixture needs a rebase that stops on a conflict');
  assert.ok(gitOk(fx.project, 'worktree', 'list', '--porcelain').includes('detached'), 'the holder must report detached, or this is not outcome 3');
  const before = treeListing(fx.project);

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 0, out.stderr);
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'park');
  // git's own wording is quoted verbatim, and it changed in 2.42: "is already checked out at" became "is already used by worktree at". Both are
  // accepted so the suite holds on an older git too — node:22's Debian image ships 2.39 (docs/workflows/ci.md's Linux repro), this Mac 2.50.
  const quoted = verdict.detail.match(/\(git: fatal: 'feature\/x' is already (?:used by worktree|checked out) at '(.*)'\)/);
  assert.ok(quoted, verdict.detail);
  assert.equal(
    verdict.detail,
    `feature/x is checked out at ${holder} but not cleanly (${quoted[0].slice(1, -1)}) — branch backlog/${MC_ID} kept for a manual merge`
  );
  assert.equal(quoted[1], holder);
  assert.equal(stageOf(fx), 'parked');
  assert.equal(verdict.created, false);
  assert.equal(readRunJson(fx).baseTree, undefined, 'a refused add must not record a base tree');
  assert.deepEqual(treeListing(fx.project), before, 'a worktree was created');
});

test('merge-check 13: a stop request exits 10 from the `stage merging` step — no baseTree written, no worktree created', (t) => {
  const fx = mergeCheckFixture(t, { base: 'feature/x' });
  effectiveStop(fx.home, fx.project);
  const file = runFile(fx.home, fx.project);
  const before = fs.readFileSync(file);
  const trees = treeListing(fx.project);

  const out = mergeCheck(fx, MC_ID);

  assert.equal(out.status, 10, out.stderr);
  assert.match(out.stderr, /stop was requested/);
  assert.ok(before.equals(fs.readFileSync(file)), 'the refused call wrote the run file');
  assert.equal(readRunJson(fx).baseTree, undefined);
  assert.deepEqual(treeListing(fx.project), trees);
});

// #1119: git works between the lease check and the `baseTree` write, long enough for a board Stop's abort to take the run. A `git` on PATH plays that abort at
// the `worktree add`, then runs the real git, so the tree really is created and only its record is refused.
test('merge-check 14: the lease moves while git creates the base worktree — exit 7 from the run lock, the new lease kept, the tree named on stderr', (t) => {
  const fx = mergeCheckFixture(t, { base: 'feature/tracker-backed' });
  const lease = { sessionId: 'sess-abort', at: '2026-01-01T00:00:00.000Z', aborting: '2026-01-01T00:00:00.000Z' };
  const bin = path.join(fx.home, 'shim-bin');
  fs.mkdirSync(bin);
  const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const file = JSON.stringify(runFile(fx.home, fx.project));
  const writer = path.join(bin, 'writer.cjs');
  fs.writeFileSync(
    writer,
    `const fs = require('node:fs');\nconst run = JSON.parse(fs.readFileSync(${file}, 'utf8'));\nrun.driver = ${JSON.stringify(lease)};\n` +
      `fs.writeFileSync(${file}, JSON.stringify(run, null, 2));\n`
  );
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"worktree add"*) node ${JSON.stringify(writer)} ;; esac\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });

  const out = spawnSync('node', [SCRIPT, 'merge-check', MC_ID], {
    encoding: 'utf8',
    cwd: fx.project,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, BM_ORCH_HOME: fx.home, BM_ORCH_CONTROL_HOME: `${fx.home}-control`, CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID }
  });

  const created = path.join(fx.project, '.worktrees', '_base-feature-tracker-backed');
  assertRefused(out, 7, /driven by session sess-abort/);
  assert.ok(out.stderr.split('\n').some((l) => l.includes(created)), `stderr does not name the tree it created: ${out.stderr}`);
  assert.ok(treeListing(fx.project).includes(created), 'the tree is named, never deleted');
  const after = readRunJson(fx);
  assert.deepEqual(after.driver, lease);
  assert.equal('baseTree' in after, false, 'a base tree was recorded over the new holder');
});

// --- leftover and worktree: §3's leftover probe and §4's worktree creation ---
//
// SKILL.md §3 and §4 each spelled out the same three-probe block (branch, registered worktree, directory) as shell a
// model ran and read, then §4 went on to create the worktree, prove the item survived the checkout and append two
// lines to `info/exclude`. `leftover <id>` is the read-only classification; `worktree <id>` re-runs it, refuses
// anything but `none` or `reattach`, and does the rest. The cases below ARE the behaviour that prose described, run
// against real temp git repos — including the `node_modules_old` input no happy path exercises.

const LW_ID = 'task-1';

/** A committed project with groomed tasks `ids` on `main`, and a run initialised on it. No item branch or worktree exists yet. */
function leftoverFixture(t, { ids = [LW_ID] } = {}) {
  const fx = basedFixture(t);
  for (const id of ids) seedReadyTask(fx.project, id, `Item ${id}`);
  commitEverything(fx.project, 'seed tasks');
  assert.equal(run(fx.project, fx.home, 'init', '--project', fx.project).status, 0);
  return fx;
}

function worktreeCmd(fx, ...args) {
  return run(fx.project, fx.home, 'worktree', ...args);
}

function verdictOf(out) {
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout.trim());
}

/** Makes `backlog/<id>` with one extra commit via a throwaway worktree. `keep` leaves that worktree at `.worktrees/<id>`. */
function seedItemBranch(fx, id, { keep = false, archive = false } = {}) {
  const tree = path.join(fx.project, '.worktrees', id);
  gitOk(fx.project, 'worktree', 'add', tree, '-b', `backlog/${id}`, 'main');
  if (archive) {
    fs.mkdirSync(path.join(tree, 'backlog', 'tasks', 'done'), { recursive: true });
    gitOk(tree, 'mv', path.join('backlog', 'tasks', 'open', `${id}-fixture.md`), path.join('backlog', 'tasks', 'done', `${id}-fixture.md`));
  } else {
    fs.writeFileSync(path.join(tree, 'extra.txt'), `${id} extra\n`);
    gitOk(tree, 'add', '-A');
  }
  gitOk(tree, 'commit', '-q', '-m', `${id} work`);
  if (!keep) gitOk(fx.project, 'worktree', 'remove', tree);
  return tree;
}

test('leftover/worktree unit: the verdict table covers every probe combination, and the archive check only matters for a branch alone', () => {
  const v = (branch, worktree, dir, archived = null) => orch.classifyLeftover({ branch, worktree, dir, archived });
  assert.equal(v(false, false, false), 'none');
  assert.equal(v(true, false, false, true), 'archived');
  assert.equal(v(true, false, false, false), 'reattach');
  assert.equal(v(true, true, true), 'resume-or-park');
  assert.equal(v(true, true, true, true), 'resume-or-park', 'the archive check is not applied once a worktree exists');
  for (const combo of [
    [false, true, true],
    [false, false, true],
    [false, true, false],
    [true, true, false],
    [true, false, true]
  ]) {
    assert.equal(v(...combo), 'park', `branch=${combo[0]} worktree=${combo[1]} dir=${combo[2]}`);
  }
});

test('leftover/worktree unit: ensureExcludeLines appends only absent whole lines, and a file with no trailing newline does not glue the first one on', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-exclude-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'info', 'exclude');
  assert.deepEqual(orch.ensureExcludeLines(dir, ['.worktrees/', 'node_modules']), ['.worktrees/', 'node_modules'], 'a missing file and directory are created');
  assert.equal(fs.readFileSync(file, 'utf8'), '.worktrees/\nnode_modules\n');
  assert.deepEqual(orch.ensureExcludeLines(dir, ['.worktrees/', 'node_modules']), [], 'a second call appends nothing');

  fs.writeFileSync(file, 'keep-me');
  assert.deepEqual(orch.ensureExcludeLines(dir, ['.worktrees/']), ['.worktrees/']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep-me\n.worktrees/\n');
});

test('leftover/worktree 1: a fresh item is `none`; worktree creates .worktrees/<id> on a new backlog/<id> cut from the base, absolute, created "new"', (t) => {
  const fx = leftoverFixture(t);
  const file = runFile(fx.home, fx.project);
  const before = fs.readFileSync(file);

  const probe = verdictOf(leftover(fx, LW_ID));

  assert.deepEqual(probe, { branch: false, worktree: false, dir: false, archived: null, verdict: 'none' });
  assert.ok(before.equals(fs.readFileSync(file)), 'leftover wrote the run file');
  assert.deepEqual(branchList(fx.project), ['main'], 'leftover touched the repo');

  const out = verdictOf(worktreeCmd(fx, LW_ID));

  const tree = path.join(fx.project, '.worktrees', LW_ID);
  assert.deepEqual(out, { worktree: tree, branch: `backlog/${LW_ID}`, created: 'new' });
  assert.ok(path.isAbsolute(out.worktree));
  assert.equal(gitOk(tree, 'symbolic-ref', 'HEAD').trim(), `refs/heads/backlog/${LW_ID}`);
  assert.equal(gitOk(tree, 'rev-parse', 'HEAD').trim(), gitOk(fx.project, 'rev-parse', 'main').trim(), 'the branch is cut from the base');
  assert.ok(treeListing(fx.project).includes(tree));
  assert.ok(fs.existsSync(path.join(tree, 'backlog', 'tasks', 'open', `${LW_ID}-fixture.md`)), 'the item is in the new worktree');
});

test('leftover/worktree 1b: on a --base run the new branch is cut from that base, not from main', (t) => {
  const fx = basedFixture(t);
  seedReadyTask(fx.project, LW_ID, 'Item');
  commitEverything(fx.project, 'seed');
  gitOk(fx.project, 'branch', 'feature/x');
  gitOk(fx.project, 'checkout', '-q', 'feature/x');
  fs.writeFileSync(path.join(fx.project, 'only-on-feature.txt'), 'x\n');
  commitEverything(fx.project, 'feature work');
  gitOk(fx.project, 'checkout', '-q', 'main');
  assert.equal(run(fx.project, fx.home, 'init', '--project', fx.project, '--base', 'feature/x').status, 0);

  verdictOf(worktreeCmd(fx, LW_ID));

  assert.ok(fs.existsSync(path.join(fx.project, '.worktrees', LW_ID, 'only-on-feature.txt')), 'the worktree was cut from main, not from the run base');
});

// The board offers a branch that shares its name with a tag, and git reads `refs/tags/` before `refs/heads/` for a short name (#1027). The tag sits one commit
// behind the branch here, and the item is on the branch alone, so every read of the short name gives a different answer from the right one.
function taggedBaseFixture(t) {
  const fx = basedFixture(t);
  gitOk(fx.project, 'tag', 'v1.2');
  gitOk(fx.project, 'checkout', '-q', '-b', 'v1.2');
  seedReadyTask(fx.project, LW_ID, 'Item');
  fs.writeFileSync(path.join(fx.project, 'only-on-branch.txt'), 'x\n');
  commitEverything(fx.project, 'work after the tag');
  gitOk(fx.project, 'checkout', '-q', 'main');
  // `checkout main` took the item off disk, and the candidate list is a directory read.
  seedReadyTask(fx.project, LW_ID, 'Item');
  const out = run(fx.project, fx.home, 'init', '--project', fx.project, '--base', 'v1.2');
  assert.equal(out.status, 0, out.stderr);
  return fx;
}

test('leftover/worktree 1c: a base that shares its name with a tag — the new branch is cut from the branch, not from the tag', (t) => {
  const fx = taggedBaseFixture(t);

  assert.deepEqual(verdictOf(worktreeCmd(fx, LW_ID)), { worktree: path.join(fx.project, '.worktrees', LW_ID), branch: `backlog/${LW_ID}`, created: 'new' });

  assert.equal(gitOk(path.join(fx.project, '.worktrees', LW_ID), 'rev-parse', 'HEAD').trim(), gitOk(fx.project, 'rev-parse', 'refs/heads/v1.2').trim());
});

test('leftover/worktree 1d: beside a tag of the base\'s name, the leftover probe and merge-check compare the item with the branch', (t) => {
  const fx = taggedBaseFixture(t);
  const tree = path.join(fx.project, '.worktrees', LW_ID);
  // The base has archived this id since the tag, so a comparison with the tag finds a `done/` path the item branch never made.
  const baseTree = path.join(fx.project, '.worktrees', '_base-v1.2');
  gitOk(fx.project, 'worktree', 'add', baseTree, 'v1.2');
  fs.mkdirSync(path.join(baseTree, 'backlog', 'tasks', 'done'), { recursive: true });
  fs.writeFileSync(path.join(baseTree, 'backlog', 'tasks', 'done', `${LW_ID}-older.md`), 'older\n');
  commitEverything(baseTree, 'an older item of the same id');
  gitOk(fx.project, 'worktree', 'remove', baseTree);
  gitOk(fx.project, 'worktree', 'add', tree, '-b', `backlog/${LW_ID}`, 'refs/heads/v1.2');
  fs.writeFileSync(path.join(tree, 'extra.txt'), 'extra\n');
  commitEverything(tree, 'item work');
  gitOk(fx.project, 'worktree', 'remove', tree);

  assert.equal(verdictOf(leftover(fx, LW_ID)).verdict, 'reattach');

  // No tree holds the base, so merge-check creates one, and it has to be ON the branch: a merge into a detached HEAD would move nothing.
  const verdict = verdictOf(mergeCheck(fx, LW_ID));
  assert.equal(verdict.verdict, 'merge');
  assert.equal(gitOk(verdict.baseTree, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/v1.2');
  assert.equal(gitOk(verdict.baseTree, 'status', '--porcelain').trim(), '');
  assert.ok(fs.existsSync(path.join(verdict.baseTree, 'only-on-branch.txt')));
  const paths = path.join(path.dirname(runFile(fx.home, fx.project)), 'verify', `${LW_ID}.branch-paths`);
  assert.equal(fs.readFileSync(paths, 'utf8').trim(), 'extra.txt');
});

// The same lookup order on the item's side (#1066): `merge-check` answers about the branch, so the merge a session types after it has to name the branch too.
// Beside a tag the base already holds, the short name prints `Already up to date.` and exits 0, and the run would record a merge that never happened. The line
// is read out of SKILL.md, because that text is the command.
test('leftover/worktree 1e: beside a tag of the item branch\'s name, merge-check answers merge and SKILL.md\'s merge line merges the branch', (t) => {
  const fx = leftoverFixture(t);
  gitOk(fx.project, 'tag', `backlog/${LW_ID}`);
  seedItemBranch(fx, LW_ID);
  const verdict = verdictOf(mergeCheck(fx, LW_ID));
  assert.equal(verdict.verdict, 'merge');

  const skill = fs.readFileSync(path.join(path.dirname(SCRIPT), '..', 'SKILL.md'), 'utf8');
  const lines = skill.split('\n').filter((l) => l.startsWith('git -C "<base tree>" merge --no-ff --no-edit '));
  assert.equal(lines.length, 1, `expected one files merge line, found ${lines.length}`);
  const command = lines[0].replaceAll('<base tree>', verdict.baseTree).replaceAll('<id>', LW_ID);
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const sh = (line) => spawnSync('bash', ['-c', line], { cwd: fx.project, env, encoding: 'utf8' });
  const merged = path.join(verdict.baseTree, 'extra.txt');

  // The short name first: exit 0 with nothing merged is what makes this fixture the reported one.
  const short = sh(command.replace('refs/heads/', ''));
  assert.equal(short.status, 0, short.stderr);
  assert.ok(!fs.existsSync(merged), 'the short name merged the branch, so this fixture does not reproduce the tag case');

  const full = sh(command);
  assert.equal(full.status, 0, full.stderr);
  assert.ok(fs.existsSync(merged), `the merge line left the item's work out of the base: ${command}\n${full.stdout}`);
  assert.equal(gitOk(verdict.baseTree, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length, 3, 'HEAD is not a merge of two parents');
});

test('leftover/worktree 2: a branch alone is `reattach`; worktree checks the existing branch out (extra commit present), created "reattached"', (t) => {
  const fx = leftoverFixture(t);
  seedItemBranch(fx, LW_ID);
  const tip = gitOk(fx.project, 'rev-parse', `backlog/${LW_ID}`).trim();

  const probe = verdictOf(leftover(fx, LW_ID));
  assert.deepEqual(probe, { branch: true, worktree: false, dir: false, archived: false, verdict: 'reattach' });

  const out = verdictOf(worktreeCmd(fx, LW_ID));

  const tree = path.join(fx.project, '.worktrees', LW_ID);
  assert.deepEqual(out, { worktree: tree, branch: `backlog/${LW_ID}`, created: 'reattached' });
  assert.equal(fs.readFileSync(path.join(tree, 'extra.txt'), 'utf8'), `${LW_ID} extra\n`);
  assert.equal(gitOk(tree, 'rev-parse', 'HEAD').trim(), tip, 'the branch was not recreated');
});

test('leftover/worktree 3: branch, worktree and dir all present is `resume-or-park`; worktree exits 1 and changes nothing', (t) => {
  const fx = leftoverFixture(t);
  const tree = seedItemBranch(fx, LW_ID, { keep: true });
  fs.writeFileSync(path.join(tree, 'uncommitted.txt'), 'precious\n');
  const file = runFile(fx.home, fx.project);
  const before = fs.readFileSync(file);
  const trees = treeListing(fx.project);
  const excludeFile = path.join(fx.project, '.git', 'info', 'exclude');
  const excludeBefore = fs.readFileSync(excludeFile, 'utf8');

  const probe = verdictOf(leftover(fx, LW_ID));
  assert.deepEqual(probe, { branch: true, worktree: true, dir: true, archived: null, verdict: 'resume-or-park' });

  const out = worktreeCmd(fx, LW_ID);

  assertRefused(out, 1, /the leftover verdict is resume-or-park/);
  assert.ok(before.equals(fs.readFileSync(file)), 'the refusal wrote the run file');
  assert.deepEqual(treeListing(fx.project), trees);
  assert.equal(fs.readFileSync(path.join(tree, 'uncommitted.txt'), 'utf8'), 'precious\n');
  assert.equal(fs.readFileSync(excludeFile, 'utf8'), excludeBefore, 'the refusal appended to info/exclude');
});

test('leftover/worktree 4: a branch alone whose diff moves the item to done/ is `archived`; with its worktree and dir too it is `resume-or-park`', (t) => {
  const fx = leftoverFixture(t);
  const tree = seedItemBranch(fx, LW_ID, { keep: true, archive: true });

  assert.equal(verdictOf(leftover(fx, LW_ID)).verdict, 'resume-or-park', 'the archive check is not applied once the worktree exists');

  gitOk(fx.project, 'worktree', 'remove', tree);
  const probe = verdictOf(leftover(fx, LW_ID));
  assert.deepEqual(probe, { branch: true, worktree: false, dir: false, archived: true, verdict: 'archived' });

  const refused = worktreeCmd(fx, LW_ID);
  assertRefused(refused, 1, /the leftover verdict is archived/, 'an archived branch is staged `branched` by the body, never given a worktree');
  assert.equal(fs.existsSync(tree), false);
});

test('leftover/worktree 5: a directory with no branch is `park`, the detail names the directory from the project root, and worktree refuses', (t) => {
  const fx = leftoverFixture(t);
  const dir = path.join(fx.project, '.worktrees', LW_ID);
  fs.mkdirSync(dir, { recursive: true });

  const probe = verdictOf(leftover(fx, LW_ID));

  assert.equal(probe.verdict, 'park');
  assert.deepEqual([probe.branch, probe.worktree, probe.dir], [false, false, true]);
  // The driver passes this text on as `attention --detail`, which a tracker project publishes (#1030), so it never holds the project's own path.
  assert.ok(probe.detail.includes(`directory .worktrees/${LW_ID} exists`), `the detail must name the directory: ${probe.detail}`);
  assert.ok(!probe.detail.includes(fx.project), `the detail must not name the project root: ${probe.detail}`);
  assertRefused(worktreeCmd(fx, LW_ID), 1, /the leftover verdict is park \(unexpected leftover state/);
  assert.ok(fs.existsSync(dir), 'nothing was removed');
});

test('leftover/worktree 5b: a registered worktree whose directory is gone is `park` too, and the detail names what each probe found', (t) => {
  const fx = leftoverFixture(t);
  const tree = seedItemBranch(fx, LW_ID, { keep: true });
  fs.rmSync(tree, { recursive: true, force: true });

  const probe = verdictOf(leftover(fx, LW_ID));

  assert.equal(probe.verdict, 'park');
  assert.deepEqual([probe.branch, probe.worktree, probe.dir], [true, true, false]);
  assert.match(probe.detail, /branch/);
  assert.match(probe.detail, /worktree/);
  assert.match(probe.detail, /directory/);
});

test('leftover/worktree 6: info/exclude holding node_modules_old still gets node_modules and .worktrees/ lines, once — a second item adds neither', (t) => {
  const fx = leftoverFixture(t, { ids: [LW_ID, 'task-2'] });
  const excludeFile = path.join(fx.project, '.git', 'info', 'exclude');
  fs.appendFileSync(excludeFile, 'node_modules_old\n');

  verdictOf(worktreeCmd(fx, LW_ID));

  const lines = fs.readFileSync(excludeFile, 'utf8').split('\n');
  assert.ok(lines.includes('node_modules_old'), 'an existing line was lost');
  assert.equal(lines.filter((l) => l === 'node_modules').length, 1, 'a substring match skipped the node_modules append');
  assert.equal(lines.filter((l) => l === '.worktrees/').length, 1);
  assert.ok(!lines.includes('node_modules/'), 'a trailing slash cannot match the symlink a worktree gets');
  const afterFirst = fs.readFileSync(excludeFile, 'utf8');

  verdictOf(worktreeCmd(fx, 'task-2'));

  assert.equal(fs.readFileSync(excludeFile, 'utf8'), afterFirst, 'a second worktree run appended again');
});

test('leftover/worktree 7: the exclude lines land in the main repo’s .git/info/exclude, not in the worktree’s own gitdir', (t) => {
  const fx = leftoverFixture(t);

  verdictOf(worktreeCmd(fx, LW_ID));

  const main = fs.readFileSync(path.join(fx.project, '.git', 'info', 'exclude'), 'utf8').split('\n');
  assert.ok(main.includes('.worktrees/') && main.includes('node_modules'));
  const own = path.join(fx.project, '.git', 'worktrees', LW_ID, 'info', 'exclude');
  assert.equal(fs.existsSync(own), false, 'a per-worktree exclude was written');
  assert.equal(gitOk(fx.project, 'status', '--porcelain').includes('.worktrees'), false, '.worktrees/ shows up in git status');
});

test('leftover/worktree 8: an item that is not committed on the base parks with the post-checkout template, stage parked, worktree and branch kept', (t) => {
  const fx = leftoverFixture(t);
  gitOk(fx.project, 'rm', '-q', '-r', 'backlog');
  gitOk(fx.project, 'commit', '-q', '-m', 'item no longer on base');
  // Present in the MAIN tree, uncommitted: the state grooming leaves. A probe run from the project root would find it, so
  // only a probe whose cwd is the new worktree parks here.
  seedReadyTask(fx.project, LW_ID, `Item ${LW_ID}`);

  const out = verdictOf(worktreeCmd(fx, LW_ID));

  const detail = `${LW_ID} is not present in the worktree checked out from main — commit backlog/ on main, then re-run`;
  assert.equal(out.verdict, 'park');
  assert.equal(out.detail, detail);
  const state = readRunJson(fx);
  assert.equal(stageOf(fx), 'parked');
  assert.deepEqual(state.attention.filter((a) => a.id === LW_ID).map((a) => [a.kind, a.detail]), [['parked', detail]]);
  const tree = path.join(fx.project, '.worktrees', LW_ID);
  assert.ok(treeListing(fx.project).includes(tree), 'the worktree must be kept');
  assert.ok(branchList(fx.project).includes(`backlog/${LW_ID}`), 'the branch must be kept');
});

test('leftover/worktree 5c: when the archive diff fails the park detail is fixed wording, and git\'s own line rides in gitError', (t) => {
  const fx = basedFixture(t);
  seedReadyTask(fx.project, LW_ID, 'Item');
  commitEverything(fx.project, 'seed');
  gitOk(fx.project, 'branch', 'feature/x');
  assert.equal(run(fx.project, fx.home, 'init', '--project', fx.project, '--base', 'feature/x').status, 0);
  seedItemBranch(fx, LW_ID);
  gitOk(fx.project, 'branch', '-D', 'feature/x');

  const probe = verdictOf(leftover(fx, LW_ID));

  assert.equal(probe.verdict, 'park');
  assert.equal(probe.archived, null);
  assert.equal(probe.detail, `could not tell whether backlog/${LW_ID} is a finished item: the comparison with feature/x failed`);
  assert.match(probe.gitError, /feature\/x|fatal|unknown revision/);
  assert.ok(!probe.detail.includes(probe.gitError), 'git\'s line must not be inside the detail the body puts on a command line');
  assertRefused(worktreeCmd(fx, LW_ID), 1, /the leftover verdict is park \(could not tell whether /);
});

test('leftover/worktree 8b: when `git worktree add` itself refuses, exit 1 quotes git\'s fatal line and nothing is recorded', (t) => {
  const fx = leftoverFixture(t);
  seedItemBranch(fx, LW_ID);
  // The branch is checked out somewhere else, which the leftover probe does not look for: the verdict is still `reattach`, and git says no.
  gitOk(fx.project, 'worktree', 'add', path.join(fx.project, '.worktrees', 'elsewhere'), `backlog/${LW_ID}`);
  assert.equal(verdictOf(leftover(fx, LW_ID)).verdict, 'reattach');
  const file = runFile(fx.home, fx.project);
  const before = fs.readFileSync(file);

  const out = worktreeCmd(fx, LW_ID);

  const tree = path.join(fx.project, '.worktrees', LW_ID);
  assertRefused(out, 1, /git worktree add .* failed \(git: fatal: .*elsewhere/);
  assert.equal(out.stdout, '');
  assert.ok(out.stderr.includes(`git worktree add ${tree} backlog/${LW_ID} failed (git: fatal: `), out.stderr);
  assert.match(out.stderr, /elsewhere/);
  assert.match(out.stderr, /Nothing was recorded/);
  assert.ok(before.equals(fs.readFileSync(file)), 'the refusal wrote the run file');
  assert.equal(fs.existsSync(tree), false);
});

test('leftover/worktree 9: a tracker project has no item file, so no presence probe runs and nothing parks', async (t) => {
  const fx = trackerFixture(t);
  fs.writeFileSync(path.join(fx.project, 'README.md'), 'tracker fixture\n');
  commitEverything(fx.project, 'seed');
  const gate = gateRoutes([apiItem(fx.project, 3, { section: 'bugs' })], { 3: GROOMED_BUG_BODY });
  const { out: init } = await withApi(gate, (port) => runApi(fx.project, fx.home, port, 'init', '--project', fx.project));
  assert.equal(init.status, 0, init.stderr);

  // `init` above ran as `sess-test` (runApi pins it), so this call must be the same driver.
  const out = verdictOf(runAs('sess-test', fx.project, fx.home, 'worktree', '3'));

  assert.equal(out.created, 'new');
  assert.equal(out.verdict, undefined, 'a tracker worktree must not park for a missing item file');
  assert.ok(treeListing(fx.project).includes(path.join(fx.project, '.worktrees', '3')));
  assert.deepEqual(readRunJson(fx).attention ?? [], []);
});

// --- #1030: the two texts of a park --------------------------------------------
//
// A park this tool words itself names paths, files and git's own line, which the person at this machine needs and a public issue must not carry. Each case
// runs the real command against a fake API and compares what the run file says with what the comment says.

const commentRoutes = (project) => claimRoutes(project, { '/api/items/comment': { status: 201, body: { id: '#1' } } });

/** What every published text owes: the branch and the base, and nothing off this machine's disk or out of git's mouth. */
function assertPublishable(text, fx, { base = 'main', item = MC_ID } = {}) {
  assert.ok(text.includes(`backlog/${item}`), `no branch: ${text}`);
  assert.ok(text.includes(base), `no base: ${text}`);
  for (const said of [fx.project, '.worktrees', 'src/a.ts', 'fatal:', 'git:']) assert.ok(!text.includes(said), `published ${said}: ${text}`);
}

test('merge-check published text 1: --park-on-overlap publishes a count and the machine, never the file or the root; the run file and stdout keep both', async (t) => {
  const fx = asTracker(mergeCheckFixture(t));
  fs.writeFileSync(path.join(fx.project, 'src', 'a.ts'), 'edited by a person\n');

  const { out, requests } = await withApi(commentRoutes(fx.project), (port) => runApi(fx.project, fx.home, port, 'merge-check', MC_ID, '--park-on-overlap'));

  assert.equal(out.status, 0, out.stderr);
  const verdict = JSON.parse(out.stdout.trim());
  assert.equal(verdict.verdict, 'park');
  for (const said of [fx.project, 'src/a.ts']) assert.ok(verdict.detail.includes(said), verdict.detail);
  assert.deepEqual(readRunJson(fx).attention, [{ id: MC_ID, kind: 'parked', detail: verdict.detail }]);
  const published = publishedDetail(requests);
  assert.ok(!published.includes(fx.project) && !published.includes('a.ts'), published);
  assert.match(
    published,
    new RegExp(`^@futin merge would be refused: 1 file this branch changes have uncommitted edits in the base checkout on \\S+ — commit or stash them, then merge backlog/${MC_ID} by hand$`)
  );
});

test('merge-check published text 2: a base another tree holds mid-rebase — the comment quotes neither git nor the tree it named', async (t) => {
  const fx = asTracker(mergeCheckFixture(t, { base: 'feature/x' }));
  const holder = path.join(fx.project, '.worktrees', 'rebasing');
  gitOk(fx.project, 'worktree', 'add', holder, 'feature/x');
  fs.writeFileSync(path.join(holder, 'src', 'a.ts'), 'feature side\n');
  gitOk(holder, 'commit', '-q', '-am', 'feature side');
  fs.writeFileSync(path.join(fx.project, 'src', 'a.ts'), 'main side\n');
  gitOk(fx.project, 'commit', '-q', '-am', 'main side');
  const rebase = spawnSync('git', ['-C', holder, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'rebase', 'main'], { encoding: 'utf8' });
  assert.notEqual(rebase.status, 0, 'the fixture needs a rebase that stops on a conflict');

  const { out, requests } = await withApi(commentRoutes(fx.project), (port) => runApi(fx.project, fx.home, port, 'merge-check', MC_ID));

  const verdict = JSON.parse(out.stdout.trim());
  assert.ok(verdict.detail.includes(holder) && verdict.detail.includes('fatal:'), verdict.detail);
  assert.equal(readRunJson(fx).attention[0].detail, verdict.detail);
  assertPublishable(publishedDetail(requests), fx, { base: 'feature/x' });
});

test('merge-check published text 3: a leftover directory in the base worktree-s place, and a `git worktree add` that fails outright', async (t) => {
  const taken = asTracker(mergeCheckFixture(t, { base: 'feature/x' }));
  const target = path.join(taken.project, '.worktrees', '_base-feature-x');
  fs.mkdirSync(target, { recursive: true });
  const first = await withApi(commentRoutes(taken.project), (port) => runApi(taken.project, taken.home, port, 'merge-check', MC_ID));
  assert.ok(readRunJson(taken).attention[0].detail.includes(target));
  assertPublishable(publishedDetail(first.requests), taken, { base: 'feature/x' });

  // The base branch is gone, so `git worktree add <target> feature/x` is refused for a reason no tree holds.
  const gone = asTracker(mergeCheckFixture(t, { base: 'feature/x' }));
  gitOk(gone.project, 'branch', '-D', 'feature/x');
  const second = await withApi(commentRoutes(gone.project), (port) => runApi(gone.project, gone.home, port, 'merge-check', MC_ID));
  assert.match(readRunJson(gone).attention[0].detail, /could not create a base worktree .*\(git: fatal: /);
  assertPublishable(publishedDetail(second.requests), gone, { base: 'feature/x' });
});

test('merge-check published text 4 (precondition-1 function): a detached base tree — the published text names the base and the branch, not the tree', (t) => {
  const fx = mergeCheckFixture(t);
  const tree = path.join(fx.project, '.worktrees', 'detached-tree');
  gitOk(fx.project, 'worktree', 'add', '--detach', tree, 'main');

  const result = orch.baseTreePrecondition(tree, 'main', MC_ID);

  assert.ok(result.detail.includes(tree));
  assertPublishable(result.published, fx);
});

test('merge-check published text 5: a park needs both texts, and one missing or blank throws before anything is recorded', () => {
  for (const args of [['local'], ['local', ''], ['local', '  '], ['', 'published'], [undefined, 'published']]) {
    assert.throws(() => orch.parkWithTexts(MC_ID, ...args), /needs a local and a published text/);
  }
});

test('merge-check published text 6: parkWithTexts is the only code in the tool that hands cmdAttention a detail', () => {
  // Comments go first: several name the function. What is left must be its declaration, the one call inside the helper, and `main` passing argv through.
  const code = fs.readFileSync(SCRIPT, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const uses = [...code.matchAll(/cmdAttention\b[^\n]*/g)].map((m) => m[0]);
  assert.deepEqual(uses, [
    'cmdAttention(argv, out = console.log, published = undefined) {',
    "cmdAttention([itemId, '--kind', 'parked', '--detail', local], () => {}, published);",
    'cmdAttention(rest);'
  ]);
  // And the comment itself is posted from one place, for one caller.
  assert.equal([...code.matchAll(/trackerAttention\(/g)].length, 2, 'the declaration and cmdAttention');
  assert.equal([...code.matchAll(/\/api\/items\/comment/g)].length, 1);
});

// --- the commit an item was cut from ------------------------------------------
//
// `cutCommit` is what a later session needs to tell an item's own change from what its base already held, once the run branch is gone or its name is
// taken again. It is only ever the base's commit at the moment the tree was made: a reattached branch carries work, so its tip would be a wrong answer.

const cutOf = (fx, id = LW_ID) => readRunJson(fx).queue.find((q) => q.id === id).cutCommit;

test('worktree cutCommit 1: a new worktree records the base sha at the call, not the one at init, on the run it belongs to only', (t) => {
  const fx = leftoverFixture(t, { ids: ['task-1', 'task-2'] });
  const atInit = gitOk(fx.project, 'rev-parse', 'main').trim();
  assert.deepEqual([cutOf(fx, 'task-1'), cutOf(fx, 'task-2')], [null, null], 'init writes null on every item');
  fs.writeFileSync(path.join(fx.project, 'moved.txt'), 'the base moved\n');
  commitEverything(fx.project, 'base moves after init');
  const atCall = gitOk(fx.project, 'rev-parse', 'main').trim();
  assert.notEqual(atCall, atInit);

  const out = verdictOf(worktreeCmd(fx, 'task-2'));

  assert.deepEqual(out, { worktree: path.join(fx.project, '.worktrees', 'task-2'), branch: 'backlog/task-2', created: 'new' }, 'the printed line is unchanged');
  assert.equal(cutOf(fx, 'task-2'), atCall);
  assert.match(cutOf(fx, 'task-2'), /^[0-9a-f]{40}$/);
  assert.equal(cutOf(fx, 'task-1'), null);
});

test('worktree cutCommit 2: a reattached branch leaves the field as it was — a null stays null, an earlier value stays', (t) => {
  const fx = leftoverFixture(t, { ids: ['task-1', 'task-2'] });
  seedItemBranch(fx, 'task-1');
  assert.equal(verdictOf(worktreeCmd(fx, 'task-1')).created, 'reattached');
  assert.equal(cutOf(fx, 'task-1'), null, 'a reattached branch tip is never recorded');

  assert.equal(verdictOf(worktreeCmd(fx, 'task-2')).created, 'new');
  const cut = cutOf(fx, 'task-2');
  const tree = path.join(fx.project, '.worktrees', 'task-2');
  fs.writeFileSync(path.join(tree, 'work.txt'), 'work\n');
  commitEverything(tree, 'item work');
  gitOk(fx.project, 'worktree', 'remove', tree);
  assert.equal(verdictOf(worktreeCmd(fx, 'task-2')).created, 'reattached');
  assert.equal(cutOf(fx, 'task-2'), cut);
});

test('worktree cutCommit 3: a rev-parse that fails or hangs after the add keeps the worktree, leaves null, says so once on stderr and exits 0', (t) => {
  for (const [act, said] of [
    ['echo "fatal: shim" >&2; exit 128', /could not record the commit task-1 was cut from \(fatal: shim\)/],
    ['exec sleep 30', /could not record the commit task-1 was cut from \(git .*rev-parse HEAD did not finish within 5 s\)/]
  ]) {
    const fx = leftoverFixture(t);
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-shim-'));
    t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
    const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"rev-parse HEAD"*) ${act};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });

    const out = spawnSync('node', [path.join(path.dirname(new URL(import.meta.url).pathname), 'orchestrate.mjs'), 'worktree', LW_ID], {
      cwd: fx.project,
      encoding: 'utf8',
      env: {
        ...process.env,
        BM_ORCH_HOME: fx.home,
        BM_ORCH_CONTROL_HOME: `${fx.home}-control`,
        CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID,
        PATH: `${bin}:${process.env.PATH}`,
        BM_SPAWN_TIMEOUT_MS: '5000'
      }
    });

    assert.equal(out.status, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout.trim()).created, 'new');
    assert.ok(fs.existsSync(path.join(fx.project, '.worktrees', LW_ID)));
    assert.equal(cutOf(fx), null);
    assert.equal(out.stderr.trim().split('\n').length, 1, out.stderr);
    assert.match(out.stderr, said);
  }
});

test('leftover/worktree 10: no run exits 3, a foreign lease 7, a usage error or an unknown id 1 — and none of them touches the run file or git', (t) => {
  for (const cmd of ['leftover', 'worktree']) {
    const bare = basedFixture(t);
    assert.equal(run(bare.project, bare.home, cmd, LW_ID).status, 3, `${cmd}: no run`);
    assert.equal(fs.existsSync(runFile(bare.home, bare.project)), false);

    const fx = leftoverFixture(t);
    const file = runFile(fx.home, fx.project);
    const before = fs.readFileSync(file);
    const trees = treeListing(fx.project);
    const branches = branchList(fx.project);
    assertRefused(run(fx.project, fx.home, cmd), 1, new RegExp(`^usage: orchestrate\\.mjs ${cmd} <itemId>`, 'm'), `${cmd}: no id is a usage error`);
    assertRefused(run(fx.project, fx.home, cmd, LW_ID, '--bogus'), 1, new RegExp(`^usage: orchestrate\\.mjs ${cmd} <itemId>`, 'm'), `${cmd}: an unknown flag is a usage error`);
    assertRefused(run(fx.project, fx.home, cmd, 'task-99'), 1, /unknown item id: task-99/, `${cmd}: an unknown id`);
    assert.ok(before.equals(fs.readFileSync(file)));
    assert.deepEqual(treeListing(fx.project), trees);
    assert.deepEqual(branchList(fx.project), branches);

    const led = basedFixture(t);
    seedReadyTask(led.project, LW_ID, 'Item');
    commitEverything(led.project, 'seed');
    assert.equal(runAs('sess-a', led.project, led.home, 'init', '--project', led.project).status, 0);
    const ledBefore = fs.readFileSync(runFile(led.home, led.project));
    const ledTrees = treeListing(led.project);
    assert.equal(runAs('sess-b', led.project, led.home, cmd, LW_ID).status, 7, `${cmd}: foreign lease`);
    assert.ok(ledBefore.equals(fs.readFileSync(runFile(led.home, led.project))));
    assert.deepEqual(treeListing(led.project), ledTrees);
  }
});
