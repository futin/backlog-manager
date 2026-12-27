import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

import { normaliseRepoPath } from './config.util';

/** The git dir `<path>/.git` names: itself when it is a directory, what its `gitdir:` line points at when it is a file, `null` when it is missing or unreadable. */
function gitDirOf(path: string): string | null {
  const dotGit = resolve(path, '.git');
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (!stat.isFile()) return null;
    const line = readFileSync(dotGit, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('gitdir:'));
    return line === undefined ? null : resolve(path, line.slice('gitdir:'.length).trim());
  } catch {
    return null;
  }
}

/**
 * The main checkout a session's `projectPath` belongs to, for branch detection (Jira sessions §5): a session launched in a ticket's linked worktree
 * (`<repo>/.worktrees/PAY-151-x`) has a launch cwd that is never the path Setup maps, so detection resolves it back to the repo it was cut from.
 *
 * A plain read of `<path>/.git`, never a git spawn — the server spawns git only through `runGit` (async, bounded) and only to read, and this question does not
 * need git at all: in a main checkout `.git` is a directory, in a linked worktree it is a one-line FILE, `gitdir: <main>/.git/worktrees/<name>`. A relative
 * `gitdir:` (git writes them when `worktree.useRelativePaths` is on) resolves against `path`.
 *
 * `path` itself when `.git` is a directory; the main checkout `<x>` when it is a worktree file; `null` for anything else — a missing or unreadable `.git`, a
 * file that is not a `gitdir:` line, a `gitdir:` that is not under `<x>/.git/worktrees/` (a submodule's `.git/modules/…`, a bare repo's worktree). `null` is
 * "cannot say", never "is not a repo": the caller then compares the path as given and nothing more.
 */
export function mainCheckoutOf(path: string): string | null {
  const dir = gitDirOf(path);
  if (dir === null) return null;
  if (dir === resolve(path, '.git')) return resolve(path);
  const worktrees = dirname(dir);
  const gitDir = dirname(worktrees);
  if (basename(worktrees) !== 'worktrees' || basename(gitDir) !== '.git') return null;
  return dirname(gitDir);
}

/** `path` with its symlinks resolved, or `null` where it is not on this disk. */
function realOf(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Which repository the working tree at `path` belongs to, as its shared git dir's real path, or `null` where `path` holds no `.git` that says: none at
 * all, an unreadable one, or one that points at nothing on this disk (the main checkout was moved, or the worktree was made on another machine). Every
 * working tree of one repository gives the same answer, whatever that git dir is called: `<repo>/.git`, a submodule's `.git/modules/<name>`, a
 * `--separate-git-dir`.
 * A linked worktree's own git dir is `<shared>/worktrees/<name>`; the `config` test is what tells it from a repository that merely sits in a folder called
 * `worktrees` (a submodule at `worktrees/lib`), because `config` lives only in the shared dir.
 */
function repositoryOf(path: string): string | null {
  const dir = gitDirOf(path);
  if (dir === null) return null;
  const linked = dir !== resolve(path, '.git') && basename(dirname(dir)) === 'worktrees' && !existsSync(resolve(dir, 'config'));
  return realOf(linked ? dirname(dirname(dir)) : dir);
}

/**
 * Every folder a session started in `path` counts for, in the spelling the Jira settings store (`normaliseRepoPath`), nearest first. The review gate holds a
 * review when any of them is a mapped candidate, because Setup takes any typed path: a repo, a linked worktree of one, or a folder inside either. They are:
 *
 * - `path` and each folder above it, up to the top of its working tree;
 * - each folder further up that is still the same repository (`repositoryOf`): the checkout a `.worktrees/` tree sits inside, as `path` spells it. That is
 *   the only way to it when its git dir is not `<repo>/.git` (a submodule, a `--separate-git-dir` clone) or when Setup maps it through a symlink. A repo of
 *   its own inside another (`vendor/lib`) is left where it is: its branches are not the outer repo's;
 * - the main checkout (`mainCheckoutOf`), wherever on disk the worktree sits.
 *
 * Where no folder holds a `.git` that says, nothing tells where the checkout ends, so every folder above counts: unknown location blocks. `[]` only for a path
 * that is missing, relative or `~user`.
 *
 * One function for the two sides of the gate, so they cannot disagree on where a session is: dispatch's `branchBusy`, and `GET /api/jira/sessions`, which
 * sends the answer as each live link's `folders` because the browser cannot read a `.git` file. Plain synchronous file reads, no git spawn, as `branchBusy`
 * needs.
 */
export function sessionFolders(path: string | null | undefined, home: string): string[] {
  const raw = path?.trim() ?? '';
  // `resolve` first for an absolute path: `normaliseRepoPath` refuses a doubled slash or a `.` segment, which is right for a typed setting, not for a report.
  const given = normaliseRepoPath(raw.startsWith('/') ? resolve(raw) : raw, home);
  if (given === null) return [];
  const folders: string[] = [];
  let top: string | null = null;
  let repository: string | null = null;
  let pending: string[] = [];
  for (let at = given; ; at = dirname(at)) {
    pending.push(at);
    // The second half is a bare repo: it holds no `.git`, it is one, and its worktrees may sit inside it.
    const here: string | null = repositoryOf(at) ?? (repository !== null && realOf(at) === repository ? repository : null);
    if (here !== null) {
      top ??= at;
      repository ??= here;
      if (here === repository) folders.push(...pending);
      pending = [];
    }
    if (dirname(at) === at) break;
  }
  if (top === null) return pending;
  const main = mainCheckoutOf(top);
  return main === null || folders.includes(main) ? folders : [...folders, main];
}
