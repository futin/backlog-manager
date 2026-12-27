import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

import { normaliseRepoPath } from './config.util';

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
  const dotGit = resolve(path, '.git');
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) return resolve(path);
    if (!stat.isFile()) return null;
    const line = readFileSync(dotGit, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('gitdir:'));
    if (line === undefined) return null;
    const gitdir = resolve(path, line.slice('gitdir:'.length).trim());
    const worktrees = dirname(gitdir);
    const gitDir = dirname(worktrees);
    if (basename(worktrees) !== 'worktrees' || basename(gitDir) !== '.git') return null;
    return dirname(gitDir);
  } catch {
    return null;
  }
}

/**
 * The checkout a session's folder counts for: `path` in the one spelling the Jira settings store (`normaliseRepoPath`), folded from a linked worktree to the
 * main checkout it was cut from, wherever on disk that worktree sits. The normalised path itself where `mainCheckoutOf` cannot say — a folder this machine
 * does not hold is still comparable as given — and `null` for a path with no stored spelling, or none at all.
 *
 * One function for the two sides of the review gate, so they cannot disagree on where a session is: dispatch's `branchBusy`, and `GET /api/jira/sessions`,
 * which sends the answer as each live link's `checkout` because the browser cannot read a `.git` file.
 */
export function foldCheckout(path: string | null | undefined, home: string): string | null {
  const normalised = path === null || path === undefined ? null : normaliseRepoPath(path, home);
  return normalised === null ? null : (mainCheckoutOf(normalised) ?? normalised);
}
