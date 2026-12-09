import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { runGit } from '../git-run.util';

/**
 * When each item file was last committed — the middle rung of "last touched".
 *
 * `updated:` has one writer (`backlog.mjs start`/`stop`) but the file has
 * several editors: a groom session that writes Cause/Fix without running
 * `start --as groom` leaves the frontmatter silent, and staleness then falls
 * back to a months-old `created`. git already records every real edit, so
 * deriving beats asking sessions to remember.
 *
 * Committer date, not author date: the question is when the edit landed in the
 * tree the registry points at.
 */

interface Memo {
  fingerprint: string;
  dates: Map<string, string>;
}
const memo = new Map<string, Memo>();
/**
 * The one git spawn currently running for a project, keyed like `memo` and
 * stamped with the fingerprint it was started under (#277). A burst of N
 * `/api/items` requests landing while a slow git is still running must spawn
 * ONE git, not N — otherwise the memo that exists to make this read cheap
 * would be bypassed in exactly the situation (a slow repository) where it
 * matters most, and the pile-up would be the server's own doing. A caller
 * whose fingerprint differs from the pending one is NOT served it: that spawn
 * started before whatever moved the fingerprint, so its answer may already be
 * stale. The entry is removed when its spawn settles, success or failure, so a
 * failed read is retried by the next call instead of being handed out again.
 *
 * This sharing is `lastCommitDates`' alone. `uncommittedItemPaths` and
 * `originRepo` deliberately have none (CLAUDE.md: per request, memoised
 * nowhere) — the answer they give is about the working tree or a remote, and
 * a request that arrives after an edit must not be handed a read that began
 * before it.
 */
interface Pending {
  fingerprint: string;
  promise: Promise<Map<string, string>>;
}
const inflight = new Map<string, Pending>();
let spawns = 0;

/** Test-only: cases reuse temp paths, so the memo has to be droppable. */
export function __resetGitDateMemo(): void {
  memo.clear();
  inflight.clear();
  spawns = 0;
}

/** Test-only: proves a memo hit doesn't shell out. */
export function __gitSpawnCount(): number {
  return spawns;
}

/**
 * null for every failure alike — not a repo, no git installed, timeout,
 * oversized output. All degrade to the `created` fallback that was the only
 * rung before this module; throwing would 500 every project's board over one
 * project's setup. Async and time-bounded (`runGit`) because this runs inside
 * a request and a slow repository must not freeze the process (#277).
 */
function run(cwd: string, args: string[]): Promise<string | null> {
  spawns++;
  return runGit(args, { cwd, maxBuffer: 32 * 1024 * 1024 });
}

/**
 * Nearest `.git` walking up — same walk the skills do, since a registered
 * project need not be a repo root. Read off the filesystem rather than via
 * `git rev-parse` because a memo hit that still spawns git has already paid
 * the dominant cost of a miss.
 *
 * A `.git` file is followed to its `gitdir:` and deliberately not on to
 * `commondir`: a linked worktree's own `HEAD` (and, for the fallback key, its
 * own index and reflog) are what move when work happens in that tree.
 * `headSha` follows `commondir` itself, for the branch refs only.
 */
function resolveGitDir(from: string): string | null {
  let dir = resolve(from);
  for (;;) {
    const candidate = join(dir, '.git');
    try {
      if (statSync(candidate).isDirectory()) return candidate;
      const pointer = readFileSync(candidate, 'utf8').match(/^gitdir:\s*(.+)$/m);
      if (pointer !== null) return resolve(dir, pointer[1].trim());
    } catch {
      // No `.git` here; keep climbing.
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** A full object name — SHA-1 (40) or SHA-256 (64) hex. Anything else read out of a ref file is not trusted as a key. */
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The commit `HEAD` points at, read off the filesystem (#747) — never a git spawn, for the reason `resolveGitDir` gives. `null` whenever the answer is not
 * certain: an unborn branch, an unreadable file, a ref format this reader does not know (a reftable repository keeps no loose refs and no `packed-refs`).
 *
 * A detached `HEAD` holds the sha itself. A symbolic one (`ref: refs/heads/x`) is resolved through the loose ref file first, then `packed-refs` — git writes
 * the loose file whenever a ref moves, and `pack-refs` folds it into `packed-refs`, so loose-then-packed is git's own lookup order. A LINKED worktree keeps
 * its own `HEAD` in its gitdir but its branch refs in the common dir, which its `commondir` file names (relative to the gitdir), so refs are looked up there.
 * One level of symbolic ref only: a `HEAD` pointing at a ref that is itself symbolic is rare enough to fall back on.
 */
function headSha(gitDir: string): string | null {
  let head: string;
  try {
    head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
  } catch {
    return null;
  }
  if (SHA.test(head)) return head;
  const sym = /^ref:\s*(\S+)$/.exec(head);
  if (sym === null) return null;
  const ref = sym[1];

  let common = gitDir;
  try {
    common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
  } catch {
    // No `commondir`: the main checkout's own gitdir is the common dir.
  }
  try {
    const loose = readFileSync(join(common, ref), 'utf8').trim();
    if (SHA.test(loose)) return loose;
  } catch {
    // No loose file — packed, or unborn. `packed-refs` decides which.
  }
  try {
    for (const line of readFileSync(join(common, 'packed-refs'), 'utf8').split('\n')) {
      // `<sha> <refname>`; `#` header lines and `^<sha>` peeled-tag lines never match a ref name we look up.
      const space = line.indexOf(' ');
      if (space > 0 && line.slice(space + 1).trim() === ref) {
        const sha = line.slice(0, space);
        return SHA.test(sha) ? sha : null;
      }
    }
  } catch {
    // No `packed-refs` either.
  }
  return null;
}

/**
 * Cheap stand-in for "could any commit date here have changed". `git log -- backlog` is a function of the commit `HEAD` points at and nothing else, so the
 * key is that commit's sha (#747): a commit, merge, amend, rebase, reset or checkout moves it, and nothing that leaves history alone does.
 *
 * Until #747 the key was the mtimes of `index` and `logs/HEAD`. `git add`, and git's own index refresh under `git status`, rewrite `index` without moving a
 * single commit date, so every one of those re-ran the 84–396 ms `git log` for an answer it already had. That pair survives only as the FALLBACK, for a
 * `HEAD` this reader cannot resolve (`headSha`): the conservative direction, since it can only recompute more, never serve a stale answer. Either fallback
 * file can be absent (reflogs disabled, a repo with no index yet). When BOTH are, there is no key that can move, and a memo keyed on something constant is
 * the stale cache this module exists to avoid — so the caller recomputes instead.
 */
function fingerprint(cwd: string): string | null {
  const dir = resolveGitDir(cwd);
  if (dir === null) return null;

  const sha = headSha(dir);
  if (sha !== null) return `${dir} head:${sha}`;

  const parts = ['index', 'logs/HEAD'].map((rel) => {
    try {
      return `${rel}:${statSync(join(dir, rel)).mtimeMs}`;
    } catch {
      return `${rel}:none`;
    }
  });
  if (parts.every((p) => p.endsWith(':none'))) return null;
  return `${dir} ${parts.join(' ')}`;
}

/** NUL can't occur in a path, so it separates dates from filenames unambiguously. */
const NUL = '\u0000';

/**
 * Commit dates under `<projectPath>/backlog`, keyed by POSIX path relative to
 * `projectPath` — `--relative`, because a monorepo package registers its own
 * directory and repo-root-relative keys would match nothing the scan builds.
 * `core.quotePath=false` for the same reason: the default octal-escapes
 * non-ASCII filenames.
 *
 * Memoised because this costs 84–396ms per project (~1.0s for five) and
 * `scanProject` runs on both `/api/items` and `/api/projects`. A FAILED read
 * (timeout, not a repo) is not memoised: it answers the empty map, which every
 * caller reads as "fall back to `created`", and the next call asks again — so
 * a repository that was merely slow once is not pinned to the fallback until a
 * commit moves the fingerprint.
 */
export async function lastCommitDates(projectPath: string): Promise<Map<string, string>> {
  const key = fingerprint(projectPath);
  if (key === null) return compute(projectPath, null);

  const hit = memo.get(projectPath);
  if (hit !== undefined && hit.fingerprint === key) return hit.dates;
  const pending = inflight.get(projectPath);
  if (pending !== undefined && pending.fingerprint === key) return pending.promise;

  const entry: Pending = { fingerprint: key, promise: compute(projectPath, key) };
  inflight.set(projectPath, entry);
  // Dropped when the spawn settles, success OR failure. `compute` does not
  // reject today (`run` turns every failure into null), but the entry's
  // lifetime is the invariant — a rejection that left it in place would pin a
  // failing promise to this fingerprint for good — so the rejection arm is
  // handled here rather than leaning on that. Handling it also marks THIS
  // derived chain handled; the callers awaiting `entry.promise` still see the
  // rejection themselves. Dropped only if still ours: a later call under a
  // newer fingerprint may already have replaced it.
  const drop = (): void => {
    if (inflight.get(projectPath) === entry) inflight.delete(projectPath);
  };
  void entry.promise.then(drop, drop);
  return entry.promise;
}

async function compute(projectPath: string, key: string | null): Promise<Map<string, string>> {
  const dates = new Map<string, string>();
  const out = await run(projectPath, ['-c', 'core.quotePath=false', 'log', '--format=%x00%cI', '--name-only', '--relative', '--', 'backlog']);
  if (out === null) return dates;

  let date = '';
  for (const line of out.split('\n')) {
    if (line === '') continue;
    if (line.startsWith(NUL)) {
      date = line.slice(NUL.length);
      continue;
    }
    // `log` walks newest-first, so first sighting is the last commit that
    // touched the path; overwriting would report each file's oldest date.
    if (date !== '' && !dates.has(line)) dates.set(line, date);
  }

  if (key !== null) memo.set(projectPath, { fingerprint: key, dates });
  return dates;
}
