import cp = require('node:child_process');
import fs = require('node:fs');
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import * as gitRun from '../../server/src/git-run.util';
import { UNCOMMITTED_BASE_REF, uncommittedItemPaths } from '../../server/src/items/uncommitted.util';
import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { makeRegistry } from '../helpers/store';

/**
 * Real temp repos, not a stubbed `execFileSync` — the same choice
 * test/server/git-dates.test.ts makes and for the same reason: what is under test is
 * mostly git's own output contract (which files `diff <commit>` lists against
 * a working tree, that `ls-files --others` is the ONLY read that sees an
 * untracked file, `core.quotePath=false`, pathspec scoping).
 */

function git(cwd: string, ...args: string[]): void {
  cp.execFileSync('git', args, { cwd, stdio: 'pipe' });
}

/**
 * `main` is created explicitly rather than trusted: `git init`'s default
 * branch name is machine configuration (`init.defaultBranch`), so a fixture
 * that assumed it would pass or fail depending on whose laptop ran it — and
 * one case below depends on `main` being genuinely ABSENT, which only means
 * something if every other case put it there on purpose.
 */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bm-uncommitted-'));
  git(dir, 'init', '-q', '.');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'checkout', '-q', '-b', 'main');
  return dir;
}

/** Takes a repo-relative POSIX path. */
function write(root: string, rel: string, text: string): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, text, 'utf8');
}

function commit(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
}

/** Repo-relative POSIX path → the absolute string the util reports. */
function abs(root: string, rel: string): string {
  return join(root, ...rel.split('/'));
}

describe('uncommittedItemPaths', () => {
  const roots: string[] = [];

  function freshRepo(): string {
    const root = repo();
    roots.push(root);
    return root;
  }

  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
  });

  // --- case 1 -----------------------------------------------------------
  it('case 1: reports nothing for an item committed on main with a clean tree', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n');
    commit(root, 'one');
    expect(await uncommittedItemPaths(root)).toEqual({ paths: [], absent: [], known: true });
  });

  // --- case 2 -----------------------------------------------------------
  it('case 2: reports a committed item that has since been edited in the working tree', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n');
    write(root, 'backlog/tasks/open/task-1.md', 'also committed\n');
    commit(root, 'one');
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n\n## Fix\n\nreal words\n');

    expect(await uncommittedItemPaths(root)).toEqual({
      paths: [abs(root, 'backlog/bugs/open/bug-1.md')],
      absent: [],
      known: true
    });
  });

  // --- case 3 -----------------------------------------------------------
  //
  // The asymmetry the whole two-read design rests on, and the case a
  // `git diff`-only implementation silently loses: `diff <commit>` never
  // lists a file git has never tracked, and a brand-new never-committed item
  // file is exactly that. The second half of this case proves the test can
  // FAIL — it re-runs the util's own two git reads by hand with the
  // `ls-files --others` half removed and asserts the answer goes empty, so a
  // future "simplification" down to one spawn cannot leave this green.
  it('case 3: reports an item that exists on disk and was never committed at all', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n');
    commit(root, 'one');
    write(root, 'backlog/tasks/open/task-9.md', 'brand new\n');

    expect(await uncommittedItemPaths(root)).toEqual({
      paths: [abs(root, 'backlog/tasks/open/task-9.md')],
      absent: [abs(root, 'backlog/tasks/open/task-9.md')],
      known: true
    });

    const diffOnly = cp.execFileSync('git', ['-C', root, 'diff', '--name-only', '--no-renames', 'main', '--', 'backlog'], { cwd: root, encoding: 'utf8' });
    expect(diffOnly.trim()).toBe('');
  });

  // --- case 4 -----------------------------------------------------------
  it('case 4: reports an item committed on a branch main does not contain', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n');
    commit(root, 'one');
    git(root, 'checkout', '-q', '-b', 'side');
    write(root, 'backlog/tasks/open/task-9.md', 'on a branch\n');
    commit(root, 'two');

    // Pins Decision 2. `git status --porcelain` — the shape this deliberately
    // is NOT — reports this tree as entirely clean, because it compares
    // against HEAD and HEAD is the branch tip that has the file.
    const porcelain = cp.execFileSync('git', ['-C', root, 'status', '--porcelain'], { cwd: root, encoding: 'utf8' });
    expect(porcelain.trim()).toBe('');

    expect(await uncommittedItemPaths(root)).toEqual({
      paths: [abs(root, 'backlog/tasks/open/task-9.md')],
      absent: [abs(root, 'backlog/tasks/open/task-9.md')],
      known: true
    });
  });

  // --- case 5 -----------------------------------------------------------
  it('case 5: does not report a staged file whose content is identical to main', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n');
    commit(root, 'one');
    // Staged, unchanged: `diff main` compares the WORKING TREE against main,
    // and this worktree holds exactly what a run's worktree from main would.
    git(root, 'add', 'backlog/bugs/open/bug-1.md');

    expect(await uncommittedItemPaths(root)).toEqual({ paths: [], absent: [], known: true });
  });

  // --- case 6 -----------------------------------------------------------
  //
  // The fixture is deliberately one a NAIVE implementation would answer, not
  // one that fails for a second reason: `main` exists and carries a commit,
  // and the subdirectory really does hold an item file git has never seen —
  // so with the toplevel check removed, both reads succeed and `ls-files
  // --others` prints that file relative to the subdirectory, and the util
  // reports a path. The check is what turns that into `known: false`, which
  // mirrors blobReaderAt's own precondition: with no blob view the tool gates
  // the working copy, so there is no divergence to warn about and a chip
  // would be a false positive.
  it('case 6: known: false when the project is a subdirectory rather than the repo toplevel', async () => {
    const root = freshRepo();
    write(root, 'anchor.md', 'so main has a commit\n');
    commit(root, 'one');
    write(root, 'sub/backlog/bugs/open/bug-1.md', 'never committed\n');

    expect(await uncommittedItemPaths(join(root, 'sub'))).toEqual({ paths: [], absent: [], known: false });
  });

  // --- case 7 -----------------------------------------------------------
  //
  // An OUTCOME pin, and honestly not a pin on the `rev-parse --verify main`
  // precondition itself: with that check deleted, `diff main` and `ls-files`
  // both fail against a repo with no `main`, the "either read failed" clause
  // catches it, and this case stays green. That precondition earns its place
  // for the other two reasons — it mirrors `blobReaderAt`'s own so the two
  // stop asking at the same seam, and it costs one cheap spawn instead of two
  // doomed ones — neither of which is observable from out here. What IS
  // observable is that a project whose trunk is not called `main` gets a
  // silent no-answer rather than a wrong one, and that is what this asserts.
  it('case 7: known: false when the repo has no main ref at all', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bm-uncommitted-master-'));
    roots.push(root);
    git(root, 'init', '-q', '.');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'test');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'checkout', '-q', '-b', 'master');
    write(root, 'backlog/bugs/open/bug-1.md', 'on master\n');
    commit(root, 'one');
    write(root, 'backlog/tasks/open/task-9.md', 'uncommitted\n');

    expect(await uncommittedItemPaths(root)).toEqual({ paths: [], absent: [], known: false });
  });

  // --- case 8 -----------------------------------------------------------
  it('case 8: known: false and no throw when the path is not inside any git repo', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'bm-uncommitted-nogit-'));
    roots.push(plain);
    write(plain, 'backlog/bugs/open/bug-1.md', 'no repo here\n');
    await expect(uncommittedItemPaths(plain)).resolves.toEqual({ paths: [], absent: [], known: false });
  });

  // --- case 9 -----------------------------------------------------------
  it('case 9: reports a non-ASCII filename as raw UTF-8, not octal-escaped', async () => {
    const root = freshRepo();
    const rel = 'backlog/bugs/open/bug-1-café-ø.md';
    write(root, 'backlog/bugs/open/bug-2.md', 'anchor\n');
    commit(root, 'one');
    write(root, rel, 'never committed\n');

    const { paths, absent, known } = await uncommittedItemPaths(root);
    expect(known).toBe(true);
    // The escaped form git prints without `core.quotePath=false` would be
    // quoted and backslashed; asserting the exact absolute path is what
    // catches that, since a `\303\251` spelling matches no BacklogItem.path.
    expect(paths).toEqual([abs(root, rel)]);
    expect(paths[0]).toContain('café');
    expect(absent).toEqual([abs(root, rel)]);
  });

  // --- case 10 ----------------------------------------------------------
  //
  // Guards Decision 1 against a future memo. `lastCommitDates`' memo is keyed
  // on the commit HEAD points at (its fallback, on the mtimes of `index` and
  // `logs/HEAD`), and the edit below moves NONE of them — so a memo copied over from that module would answer "clean"
  // here forever after the first call, which is precisely the false negative
  // this feature exists to remove.
  it('case 10: caches nothing — a working-tree edit after a first call is reported by the second', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n');
    commit(root, 'one');

    expect(await uncommittedItemPaths(root)).toEqual({ paths: [], absent: [], known: true });

    const indexBefore = fs.statSync(join(root, '.git', 'index')).mtimeMs;
    write(root, 'backlog/bugs/open/bug-1.md', 'edited in the working tree\n');
    expect(fs.statSync(join(root, '.git', 'index')).mtimeMs).toBe(indexBefore);

    expect(await uncommittedItemPaths(root)).toEqual({
      paths: [abs(root, 'backlog/bugs/open/bug-1.md')],
      absent: [],
      known: true
    });
  });

  // --- case 11 ----------------------------------------------------------
  it('case 11: ignores uncommitted files outside backlog/', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n');
    write(root, 'README.md', 'committed\n');
    commit(root, 'one');
    write(root, 'README.md', 'dirty now\n');
    write(root, 'src/thing.ts', 'brand new, untracked\n');

    expect(await uncommittedItemPaths(root)).toEqual({ paths: [], absent: [], known: true });
  });

  // --- case 27 ----------------------------------------------------------
  //
  // The case that proves the fate is "does `main` hold this path", never
  // "which of the two reads found it": `git rm --cached` makes the file
  // untracked, so only `ls-files --others` reports it — yet `main` still
  // holds it, so a run would gate and execute `main`'s copy, not skip it.
  it('case 27: an untracked item that main still holds is flagged but not absent', async () => {
    const root = freshRepo();
    write(root, 'backlog/tasks/open/task-1.md', 'committed\n');
    commit(root, 'one');
    git(root, 'rm', '-q', '--cached', 'backlog/tasks/open/task-1.md');

    const untracked = cp.execFileSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '--', 'backlog'], { cwd: root, encoding: 'utf8' });
    expect(untracked.trim()).toBe('backlog/tasks/open/task-1.md');

    expect(await uncommittedItemPaths(root)).toEqual({
      paths: [abs(root, 'backlog/tasks/open/task-1.md')],
      absent: [],
      known: true
    });
  });

  // --- case 28 ----------------------------------------------------------
  //
  // Pins `core.quotePath=false` on the THIRD read: an octal-escaped listing
  // would not contain the raw path, so an edited non-ASCII item would be
  // misreported as absent.
  it('case 28: a non-ASCII item present at main and edited since is not absent', async () => {
    const root = freshRepo();
    const rel = 'backlog/tasks/open/task-1-café-ø.md';
    write(root, rel, 'committed\n');
    commit(root, 'one');
    write(root, rel, 'edited since\n');

    const { paths, absent, known } = await uncommittedItemPaths(root);
    expect(known).toBe(true);
    expect(paths).toEqual([abs(root, rel)]);
    expect(absent).toEqual([]);
  });

  // --- case 29 ----------------------------------------------------------
  it('case 29: a mixed tree splits into absent and stale, and absent is a subset of paths', async () => {
    const root = freshRepo();
    write(root, 'backlog/tasks/open/task-1.md', 'committed\n');
    commit(root, 'one');
    write(root, 'backlog/tasks/open/task-1.md', 'edited since\n');
    write(root, 'backlog/bugs/open/bug-2.md', 'never committed\n');

    const { paths, absent, known } = await uncommittedItemPaths(root);
    expect(known).toBe(true);
    expect([...paths].sort()).toEqual([abs(root, 'backlog/bugs/open/bug-2.md'), abs(root, 'backlog/tasks/open/task-1.md')].sort());
    expect(absent).toEqual([abs(root, 'backlog/bugs/open/bug-2.md')]);
    for (const p of absent) expect(paths).toContain(p);
  });

  // --- case 30 ----------------------------------------------------------
  //
  // Decision 1 again, over the new field: committing the item changes its
  // fate, and a memo would keep reporting it absent.
  it('case 30: caches nothing across a fate change — absent, then committed and edited, then stale', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'anchor\n');
    commit(root, 'one');
    write(root, 'backlog/tasks/open/task-9.md', 'never committed\n');

    expect((await uncommittedItemPaths(root)).absent).toEqual([abs(root, 'backlog/tasks/open/task-9.md')]);

    commit(root, 'two');
    write(root, 'backlog/tasks/open/task-9.md', 'edited since\n');

    expect(await uncommittedItemPaths(root)).toEqual({
      paths: [abs(root, 'backlog/tasks/open/task-9.md')],
      absent: [],
      known: true
    });
  });

  // --- case 31 ----------------------------------------------------------
  //
  // #254: the base picker (task-44) lets a run gate at a branch other than
  // `main`, so the question is "differs from the CHOSEN base". An item
  // committed only on `side` is absent from `main` and present at `side`;
  // one committed only on `main` is the mirror image. Both fates flip with
  // the base, which is what proves every read takes the parameter rather
  // than one of the three still asking about `main`.
  it('case 31: answers against the base it is given, not main', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed on both\n');
    commit(root, 'one');
    git(root, 'checkout', '-q', '-b', 'side');
    write(root, 'backlog/tasks/open/task-9.md', 'only on side\n');
    commit(root, 'two');
    git(root, 'checkout', '-q', 'main');
    write(root, 'backlog/tasks/open/task-5.md', 'only on main\n');
    commit(root, 'three');
    git(root, 'checkout', '-q', 'side');
    write(root, 'backlog/tasks/open/task-9.md', 'edited since\n');

    // At `side`: task-9 is present and stale, task-5 is not in this working
    // tree at all, so nothing else differs.
    expect(await uncommittedItemPaths(root, 'side')).toEqual({
      paths: [abs(root, 'backlog/tasks/open/task-9.md')],
      absent: [],
      known: true
    });
    // The default is still `main`, against which the same tree reads task-9
    // as absent (the run would skip it) — and task-5 as deleted, which
    // `diff` lists but no working-tree item file exists for.
    const atMain = await uncommittedItemPaths(root);
    expect(atMain.known).toBe(true);
    expect(atMain.absent).toEqual([abs(root, 'backlog/tasks/open/task-9.md')]);
  });

  // --- case 31b ---------------------------------------------------------
  it('case 31b: known: false for a base that does not resolve', async () => {
    const root = freshRepo();
    write(root, 'backlog/bugs/open/bug-1.md', 'committed\n');
    commit(root, 'one');
    expect(await uncommittedItemPaths(root, 'no-such-branch')).toEqual({ paths: [], absent: [], known: false });
  });
});

// =====================================================================
// The route. Same split test/orchestrator/merge-check.test.ts uses between a util's own
// suite and the HTTP one, and the same registry-gating cases.
// =====================================================================
describe('GET /api/items/uncommitted', () => {
  let app: INestApplication;
  let projectPath: string;
  /** A second registered project so case 12's answer proves the service
   *  resolved the RIGHT entry rather than the only one. */
  let otherPath: string;

  beforeEach(async () => {
    projectPath = repo();
    otherPath = repo();
    write(projectPath, 'backlog/bugs/open/bug-1.md', 'committed\n');
    commit(projectPath, 'one');
    write(projectPath, 'backlog/tasks/open/task-9.md', 'never committed\n');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(
        makeRegistry([
          { name: 'alpha', path: projectPath },
          { name: 'beta', path: otherPath }
        ])
      )
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
  });

  afterEach(async () => {
    await app.close();
    rmSync(projectPath, { recursive: true, force: true });
    rmSync(otherPath, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  // --- case 12 ----------------------------------------------------------
  it('case 12: 200s with { paths, absent, known } for a registered project', async () => {
    const res = await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: projectPath }).expect(200);
    // The uncommitted file of THIS project, not the other registered one —
    // which is clean, so a service that resolved the wrong entry would answer
    // an empty list here.
    expect(Object.keys(res.body).sort()).toEqual(['absent', 'known', 'paths']);
    expect(res.body).toEqual({
      paths: [join(projectPath, 'backlog', 'tasks', 'open', 'task-9.md')],
      absent: [join(projectPath, 'backlog', 'tasks', 'open', 'task-9.md')],
      known: true
    });
  });

  // --- case 34 ----------------------------------------------------------
  //
  // #1118: the project still has an uncommitted item file, so an answer that fell back to files would be `known: true` and list it.
  it.each([
    ['a kind no adapter serves', '{"kind":"gitlab"}'],
    ['a marker that is not JSON', '{ not json'],
    ['a github marker with no valid repo', '{"kind":"github","repo":"not a repo"}']
  ])('case 34: known: false and no paths for an unsupported marker — %s', async (_name, marker) => {
    write(projectPath, 'backlog/source.json', marker);
    const res = await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: projectPath }).expect(200);
    expect(res.body).toEqual({ paths: [], absent: [], known: false });
  });

  // --- case 13 ----------------------------------------------------------
  it('case 13: 404s an unregistered project, and never asks git about it', async () => {
    // Never created on disk on purpose, exactly as merge-check's own
    // unregistered case is: what this pins is the ORDER — the registry gate
    // is a pure in-memory compare that runs BEFORE anything spawns git — not
    // merely the eventual status code, which a gate running afterwards would
    // also produce.
    //
    // The spy is on `runGit`, the one helper every git read in `server/src`
    // goes through since #277 (`server/src/git-run.util.ts`) — the first thing
    // that leaves this process is the first thing worth watching. It replaced
    // a spy on `execFileSync`, which nothing under `server/src` calls any
    // more: that version stayed green with the registry gate deleted, because
    // it was watching a function the implementation can no longer reach. A
    // `realpathSync` spy is no better for the reason it never was —
    // `uncommittedItemPaths` spawns FIRST and only realpaths on that spawn's
    // success, so against a path that does not exist it would sit green while
    // the server shelled out to git about an arbitrary caller-supplied path.
    const unregistered = join(tmpdir(), 'bm-uncommitted-unregistered-never-created');
    const spawnSpy = jest.spyOn(gitRun, 'runGit');
    await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: unregistered }).expect(404, { error: 'not found' });
    expect(spawnSpy).not.toHaveBeenCalled();

    // Guards the guard: a REGISTERED project's request, through the same app
    // and the same spy, must reach git. Without this the assertion above would
    // pass just as happily if the spy sat on something the implementation does
    // not call — which is exactly how the `execFileSync` version went vacuous.
    await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: projectPath }).expect(200);
    expect(spawnSpy).toHaveBeenCalled();
  });

  // --- case 14 ----------------------------------------------------------
  it('case 14: 400s when project is absent, and when it is blank', async () => {
    await request(app.getHttpServer()).get('/api/items/uncommitted').expect(400, { error: 'project is required' });
    await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: '   ' }).expect(400, { error: 'project is required' });
  });

  // --- case 32 ----------------------------------------------------------
  //
  // #254: `base` reaches the util. task-9 is never committed on `main`, so
  // the default answer calls it absent; committed on `feature/x`, the same
  // tree asked about `feature/x` is clean. `main`, `''` and an absent `base`
  // are one value, the way `resolveBase` treats them.
  it('case 32: answers against ?base= when one is given, and treats main and blank as the default', async () => {
    git(projectPath, 'checkout', '-q', '-b', 'feature/x');
    commit(projectPath, 'two');
    git(projectPath, 'checkout', '-q', 'main');
    write(projectPath, 'backlog/tasks/open/task-9.md', 'never committed\n');

    const flagged = { paths: [join(projectPath, 'backlog', 'tasks', 'open', 'task-9.md')], absent: [join(projectPath, 'backlog', 'tasks', 'open', 'task-9.md')], known: true };
    await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: projectPath, base: 'feature/x' }).expect(200, { paths: [join(projectPath, 'backlog', 'tasks', 'open', 'task-9.md')], absent: [], known: true });
    await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: projectPath }).expect(200, flagged);
    await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: projectPath, base: 'main' }).expect(200, flagged);
    await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: projectPath, base: '' }).expect(200, flagged);
  });

  // --- case 33 ----------------------------------------------------------
  //
  // Validated the way `resolveBase` validates the orchestrate base: a legal
  // branch name first, then membership in `refs/heads/`. A tag and a SHA are
  // legal ref names that only the second check refuses, so both are here.
  it('case 33: 400s a base that is not an existing local branch', async () => {
    git(projectPath, 'tag', 'v1');
    const sha = cp.execFileSync('git', ['-C', projectPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    for (const base of ['-x', 'bad..name', 'no-such-branch', 'v1', sha]) {
      const res = await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: projectPath, base }).expect(400);
      expect(res.body.error).toMatch(/^base must be an existing local branch/);
    }
  });
});

// =====================================================================
// Case 26 — the one thing two copies of the string `'main'` in two languages
// can be pinned by. `orchestrate.mjs` is not importable into the Nest build
// (it is a plugin-published `.mjs` tool, and one skill's tools may not be
// imported by anything else here), so its SOURCE is read and matched — the
// same technique test/guards/server-bind.test.ts uses on main.ts.
// =====================================================================
describe('UNCOMMITTED_BASE_REF', () => {
  it("case 26: equals orchestrate.mjs's own BASE_REF_DEFAULT", () => {
    const source = readFileSync('skills/backlog-orchestrate/tools/orchestrate.mjs', 'utf8');
    const match = source.match(/^const BASE_REF_DEFAULT = '([^']+)'/m);
    // Asserted rather than optional-chained: a rename of the constant itself
    // must fail this test loudly instead of quietly skipping the comparison.
    expect(match).not.toBeNull();
    expect((match as RegExpMatchArray)[1]).toBe(UNCOMMITTED_BASE_REF);
  });
});
