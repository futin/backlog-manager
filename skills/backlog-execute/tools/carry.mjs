// backlog-execute's carrier: finds the change a parked item made on its own, judges it against the target as it is on origin now, and brings it into a fresh
// worktree. `--continue-from` (references/continue-from.md) and the `backlog-resolve` skill both read its answers. The lasting description is
// docs/subsystems/skills.md.
//
// `source` says which branch holds the item's work and whether the parked one has more, `inspect` says what that work is and whether it still fits, `apply`
// stages it in the tree it is given. Each prints ONE JSON line.
//
// The parked worktree is somebody's unfinished work and may hold the only copy of it, so it is read and never written: not its files, not its index (every
// git call runs with optional locks off, and uncommitted edits are read through a temporary index), not its branch. The local base is not moved either; the
// target is always the freshly fetched `origin/<base>`. What this tool does write is remote-tracking refs, loose objects, and `apply`'s `--into` tree.
//
// Exit codes: 0 ok; 2 usage; 4 applied with conflicts, the markers are in the tree; 5 refused, nothing changed, `why` says why; 1 git failed, in git's words.
//
// Self-contained by the same rule every skill's tools are: it imports nothing from another skill's `tools/`, from `server/` or from `shared/`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = [
  'usage: carry.mjs source <id> --base <base>',
  '       carry.mjs inspect <id> --from <branch> --base <base>',
  '       carry.mjs apply <id> --from backlog/<id> --base <base> --into <tree>'
].join('\n');

const GIT_MAX_BYTES = 256 * 1024 * 1024;

const ID = /^#?(\d+|[a-z]+-\d+)$/;
// The shell-inert branch shape the orchestrator holds a base to (`BASE_BRANCH_SHAPE`, `shared/types.ts`): nothing that reads as a flag, nothing with a space.
const BRANCH_SHAPE = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/;
const PULL_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)$/;
// `Item: #290, fix loop 2` names 290 and `Item: 290abc` names nothing: an id ends where no character could continue it.
const ITEM_LINE = /^Item:[ \t]*#?(\d+|[a-z]+-\d+)(?![\w-])/gm;

class CarryError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}
const usage = (message) => new CarryError(`${message}\n${USAGE}`, 2);
const refusal = (why) => new CarryError(why, 5);

// --- git ----------------------------------------------------------------------------------------------------------------------------------------------------

// Every program this tool starts goes through `runBounded`, which refuses to start one without a limit (#913): a git waiting on a lock, a dead disk or a dead
// remote held the caller for as long as it liked. `BM_SPAWN_TIMEOUT_MS` exists for the tests alone, read per call and ignored unless it is a positive integer.
const SPAWN_TIMEOUT_MS = 60_000;

function spawnTimeoutMs() {
  const raw = Number(process.env.BM_SPAWN_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : SPAWN_TIMEOUT_MS;
}

/** The one place this tool starts a program: `spawnSync`'s own result, or a throw when the limit passed. */
export function runBounded(command, args, { timeout, ...options } = {}) {
  if (!Number.isInteger(timeout) || timeout <= 0) throw new TypeError(`${command} was started without a time limit`);
  const result = spawnSync(command, args, { ...options, timeout });
  if (result.error?.code === 'ETIMEDOUT') {
    const limit = timeout % 1000 === 0 ? `${timeout / 1000} s` : `${timeout} ms`;
    throw new CarryError(`${[command, ...args].join(' ').slice(0, 200)} did not finish within ${limit}`, 1);
  }
  return result;
}

/** Run git and answer its result whatever the exit code. A git that could not run, ran out of time or was killed gave no answer, and that throws: its null
 *  status would read as "no such branch" or "not on the target" to the callers that look at the code. */
function tryGit(cwd, args, { env = {}, input } = {}) {
  const r = runBounded('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: spawnTimeoutMs(),
    maxBuffer: GIT_MAX_BYTES,
    input,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env }
  });
  if (r.error || r.status === null) throw new CarryError(`git ${args[0]}: ${r.error?.message ?? `ended by ${r.signal}`}`, 1);
  return r;
}

/** Run git and answer its stdout; any non-zero exit is this tool's exit 1, in git's words. */
function git(cwd, args, options) {
  const r = tryGit(cwd, args, options);
  if (r.status !== 0) throw new CarryError(`git ${args[0]}: ${(r.stderr || r.stdout || `exit ${r.status}`).trim()}`, 1);
  return r.stdout;
}

const records = (text) => text.split('\0').filter(Boolean);

/** The commit a ref or sha names, or null when there is none here. */
function commitOf(root, name) {
  const r = tryGit(root, ['rev-parse', '--quiet', '--verify', `${name}^{commit}`]);
  return r.status === 0 ? r.stdout.trim() : null;
}

const treeOf = (root, name) => git(root, ['rev-parse', '--verify', `${name}^{tree}`]).trim();

/** Whether `ancestor` is inside `descendant`'s history (a commit is inside its own). */
function contains(root, descendant, ancestor) {
  const r = tryGit(root, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (r.status > 1 || r.status === null) throw new CarryError(`git merge-base: ${r.stderr.trim()}`, 1);
  return r.status === 0;
}

/** Every best common ancestor of two commits; none when their histories never met. */
function mergeBases(root, a, b) {
  const r = tryGit(root, ['merge-base', '--all', a, b]);
  if (r.status > 1 || r.status === null) throw new CarryError(`git merge-base: ${r.stderr.trim()}`, 1);
  return r.stdout.split('\n').filter(Boolean);
}

/** The project's worktrees, main checkout first, as git lists them: `{ path, branch }`, `branch` null for a detached one. */
function worktrees(cwd) {
  return git(cwd, ['worktree', 'list', '--porcelain', '-z'])
    .split('\0\0')
    .filter(Boolean)
    .map((block) => {
      const fields = records(block);
      const value = (key) => fields.find((field) => field.startsWith(`${key} `))?.slice(key.length + 1) ?? null;
      return { path: value('worktree'), branch: value('branch')?.replace('refs/heads/', '') ?? null };
    });
}

/**
 * What origin holds of the given refs, fetched: a Map from ref to sha, without the refs origin does not have. A branch lands on its remote-tracking ref; a
 * pull request head has none, so its sha is the one `ls-remote` printed. Asking first keeps "origin has no such branch" apart from "origin did not answer".
 */
function fetchRefs(root, refs) {
  const found = new Map();
  for (const line of git(root, ['ls-remote', 'origin', ...refs]).split('\n')) {
    const [sha, ref] = line.split('\t');
    if (refs.includes(ref)) found.set(ref, sha);
  }
  if (!found.size) return found;
  const specs = [...found.keys()].map((ref) => (ref.startsWith('refs/heads/') ? `+${ref}:${tracking(ref)}` : ref));
  git(root, ['fetch', '--quiet', '--no-tags', '--no-auto-maintenance', '--no-write-fetch-head', 'origin', ...specs]);
  for (const ref of found.keys()) {
    const sha = commitOf(root, ref.startsWith('refs/heads/') ? tracking(ref) : found.get(ref));
    if (!sha) throw new CarryError(`git fetch: ${ref} moved on origin while it was fetched; run this again`, 1);
    found.set(ref, sha);
  }
  return found;
}

const tracking = (ref) => ref.replace('refs/heads/', 'refs/remotes/origin/');

// --- run files ----------------------------------------------------------------------------------------------------------------------------------------------

// Twins of `orchHome` and `projectDir` in `skills/backlog-orchestrate/tools/orchestrate.mjs`, pinned by `test/guards/run-home-twin.test.ts`.
export function orchHome() {
  return process.env.BM_ORCH_HOME || path.join(os.homedir(), '.backlog-manager', 'orchestrator');
}
export function projectDir(root, project) {
  return path.join(root, encodeURIComponent(project));
}

/**
 * This project's runs, newest first. A run is a FILE: two archived files can carry one run id, and then the higher `-<n>` suffix is the newer. `run.json` is
 * newer than any archived file with its start time. A file that does not parse is skipped with one stderr line.
 */
function readRuns(root) {
  const dir = projectDir(orchHome(), root);
  let archived = [];
  try {
    archived = fs.readdirSync(path.join(dir, 'runs')).filter((name) => name.endsWith('.json'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new CarryError(e.message, 1);
  }
  const runs = [];
  for (const file of [path.join(dir, 'run.json'), ...archived.map((name) => path.join(dir, 'runs', name))]) {
    try {
      const run = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(run?.queue)) throw new Error('no queue in it');
      runs.push({ run, started: Date.parse(run.startedAt) || 0, suffix: suffixOf(file, run) });
    } catch (e) {
      if (e.code !== 'ENOENT') process.stderr.write(`skipped ${file}: ${e.message}\n`);
    }
  }
  return runs.sort((a, b) => b.started - a.started || b.suffix - a.suffix).map(({ run }) => run);
}

function suffixOf(file, run) {
  const stem = path.basename(file, '.json');
  if (stem === 'run') return Infinity;
  return stem.startsWith(`${run.runId}-`) ? Number(stem.slice(run.runId.length + 1)) || 1 : 1;
}

const rowOf = (run, id) => run.queue.find((item) => String(item?.id).replace(/^#/, '') === id);

/** The newest run that recorded a branch for the item, with its queue row and the runs after it; null when none did. A later run may hold the item without one. */
function recordedIn(runs, id) {
  const at = runs.findIndex((run) => rowOf(run, id)?.branch);
  if (at === -1) return null;
  const { branch, worktree = null } = rowOf(runs[at], id);
  // A run that found the branch already there checked it out again and recorded no cut commit; the run that cut it did.
  const holders = runs.slice(at).filter((run) => rowOf(run, id)?.branch === branch);
  const cutCommit = holders.map((run) => rowOf(run, id).cutCommit).find(Boolean) ?? null;
  return { run: runs[at], later: runs.slice(0, at), branch, worktree, cutCommit, since: Date.parse(holders.at(-1).startedAt) };
}

const pullNumber = (run) => Number(PULL_URL.exec(run?.prUrl ?? '')?.[1]) || null;

// --- source -------------------------------------------------------------------------------------------------------------------------------------------------

/** `execute/<id>` as it stands here and on origin: the tip that contains the other, or `diverged` when neither does. `tips` is every copy there is. */
function executeBranch(root, id, fetched) {
  const ref = `refs/heads/execute/${id}`;
  const local = commitOf(root, ref);
  const remote = fetched.get(ref) ?? null;
  const tips = [local, remote].filter(Boolean);
  if (tips.length < 2) return { head: tips[0] ?? null, diverged: false, tips };
  if (contains(root, local, remote)) return { head: local, diverged: false, tips };
  if (contains(root, remote, local)) return { head: remote, diverged: false, tips };
  return { head: null, diverged: true, tips };
}

/**
 * Whether the parked branch or its worktree holds work no copy of `execute/<id>` took in. An earlier press took over what was parked THEN; a later run may have
 * gone on in the parked worktree since, and that work would be left behind without a word. The proof is the content: the commit a first press makes names the
 * tree it took over (references/continue-from.md), edits that were never committed included, so it holds whatever a resolved conflict made of it. What cannot
 * be proven counts as left out, because that answer costs one question and the other one can cost the work.
 */
function leavesOut(root, id, branch, tips, base) {
  let parked;
  try {
    parked = examine(root, id, branch, base);
  } catch (e) {
    if (e.code === 5) return true;
    throw e;
  }
  const { answer, carried } = parked;
  if (['nothing', 'on-base'].includes(answer.verdict)) return false;
  if (!answer.dirty.length && tips.some((tip) => contains(root, tip, answer.head))) return false;
  const line = `${id}: continued from ${branch} at `;
  const taken = records(git(root, ['log', '-z', '--format=%B', '--fixed-strings', `--grep=${line}`, ...tips])).flatMap((message) => message.split('\n'));
  return !taken.some((text) => text.startsWith(line) && text.endsWith(`, tree ${treeOf(root, carried)}`));
}

function source(root, id, base) {
  const recorded = recordedIn(readRuns(root), id);
  const { diverged, tips } = executeBranch(root, id, fetchRefs(root, [`refs/heads/execute/${id}`]));
  const parked = recorded && commitOf(root, `refs/heads/${recorded.branch}`) ? recorded.branch : null;
  return {
    id,
    runId: recorded?.run.runId ?? null,
    branch: recorded?.branch ?? null,
    worktree: recorded?.worktree ?? null,
    from: tips.length ? `execute/${id}` : parked,
    diverged,
    leftOut: tips.length > 0 && parked !== null && leavesOut(root, id, parked, tips, base)
  };
}

// --- the parked tree ----------------------------------------------------------------------------------------------------------------------------------------

const IN_PROGRESS = { MERGE_HEAD: 'merge', CHERRY_PICK_HEAD: 'cherry-pick', REVERT_HEAD: 'revert', 'rebase-merge': 'rebase', 'rebase-apply': 'rebase' };

/** The git operation a tree stopped in, or null. Its files are then half one side's and half the other's, and no answer read from them is true. */
function operationIn(tree) {
  const names = Object.keys(IN_PROGRESS);
  const files = git(tree, ['rev-parse', '--path-format=absolute', ...names.flatMap((name) => ['--git-path', name])]).split('\n');
  const at = names.findIndex((_, i) => fs.existsSync(files[i]));
  return at === -1 ? null : IN_PROGRESS[names[at]];
}

/** The worktree that holds `branch`, or null. A tree at the recorded path that is on something else may still hold the item's edits, so it is refused. */
function parkedTree(trees, branch, recordedPath) {
  const holder = trees.find((tree) => tree.branch === branch && fs.existsSync(tree.path));
  if (!holder) {
    const other = recordedPath && fs.existsSync(recordedPath) && trees.find((tree) => tree.path === fs.realpathSync(recordedPath));
    if (other) throw refusal(`${other.path} is not on ${branch}, so what it holds cannot be told apart from the branch`);
    return null;
  }
  const operation = operationIn(holder.path);
  if (operation) throw refusal(`${holder.path} is in the middle of a ${operation}`);
  return holder.path;
}

/** What a tree holds beyond its HEAD: `present` paths to read from disk, `removed` paths that are gone. Ignored files are in neither. */
function uncommitted(tree) {
  const present = new Set();
  const removed = new Set();
  for (const entry of records(git(tree, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']))) {
    const [index, worktree, file] = [entry[0], entry[1], entry.slice(3)];
    if (index === 'U' || worktree === 'U' || (index === worktree && 'AD'.includes(index))) throw refusal(`${tree} has unmerged paths (${file})`);
    // git lists an untracked directory by its files, save one that is a repository of its own: all it could carry over is a link to a commit nobody has.
    if (index === '?' && file.endsWith('/')) throw refusal(`${tree} holds another git repository at ${file}`);
    if (index === 'A' && worktree === 'D') continue;
    if (index === '?' || (index !== 'D' && worktree !== 'D')) present.add(file);
    else removed.add(file);
  }
  for (const file of present) removed.delete(file);
  return { present: [...present], removed: [...removed], paths: [...present, ...removed].sort() };
}

/**
 * A commit holding `head` plus the tree's uncommitted edits, made through a temporary index so the tree's own is never opened for writing. That index starts
 * from `head` rather than from a copy of the real one: a copy has a new timestamp, and git would then trust the stat data of a file edited in the same instant.
 */
function commitWithEdits(tree, head, { present, removed }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-index-'));
  const nul = (paths) => paths.map((file) => `${file}\0`).join('');
  const env = {
    GIT_INDEX_FILE: path.join(dir, 'index'),
    GIT_LITERAL_PATHSPECS: '1',
    GIT_AUTHOR_NAME: 'carry',
    GIT_AUTHOR_EMAIL: 'carry@localhost',
    GIT_COMMITTER_NAME: 'carry',
    GIT_COMMITTER_EMAIL: 'carry@localhost'
  };
  try {
    git(tree, ['read-tree', head], { env });
    if (removed.length) git(tree, ['update-index', '-z', '--force-remove', '--stdin'], { env, input: nul(removed) });
    // `--force` because a path git already tracks may match an ignore rule; the list itself never holds an ignored file.
    if (present.length) git(tree, ['add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: nul(present) });
    const written = git(tree, ['write-tree'], { env }).trim();
    return git(tree, ['commit-tree', written, '-p', head, '-m', 'uncommitted edits of a parked item'], { env }).trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- the cut ------------------------------------------------------------------------------------------------------------------------------------------------

/** The item ids a commit message names, each once: a line that starts `Item:`, an optional `#`, the id. */
export function idsNamedIn(message) {
  return [...new Set([...message.matchAll(ITEM_LINE)].map((match) => match[1]))];
}

/** Commits in git's order for `args`, as `{ sha, subject, items, committed }`. */
function commitsIn(root, args) {
  return records(git(root, ['log', '-z', '--format=%H%x1f%ct%x1f%s%x1f%B', ...args])).map((record) => {
    const [sha, committed, subject, body] = record.split('\x1f');
    return { sha, subject, items: idsNamedIn(body), committed: Number(committed) * 1000 };
  });
}

/** The candidate that contains every other one, or null when there is none. */
const latest = (root, candidates) => candidates.find((c) => candidates.every((other) => contains(root, c.sha, other.sha))) ?? null;

/** Where the run started the item from: `{ sha, cutSource }`, `{}` for a run that worked on the target itself, or `{ why }` when it cannot be known. */
function startOf(root, recorded, pullHead) {
  if (!recorded) return { why: 'no run on this machine recorded this branch' };
  const { run, later, cutCommit } = recorded;
  const cut = cutCommit && commitOf(root, cutCommit);
  if (cut) return { sha: cut, cutSource: 'recorded' };
  if (pullHead) return { sha: pullHead, cutSource: 'pull' };
  if (!run.prTarget) return {};
  const reused = later.find((other) => other.base === run.base);
  const missing = `${run.runId} recorded no commit to start from and has no pull request to read it from`;
  if (reused) return { why: `${missing}, and ${reused.runId} used the branch name ${run.base} again` };
  const sha = commitOf(root, `refs/heads/${run.base}`);
  return sha ? { sha, cutSource: 'run-branch' } : { why: `${missing}, and its branch ${run.base} is gone` };
}

/**
 * The commit the item's own work begins after: `{ sha, cutSource }`, or `{ why }`. It is the later of two merge-bases with `head` — the run's starting commit
 * and the target — because a branch can be moved onto a newer target after it was cut.
 */
function cutOf(root, { id, head, target, recorded, pullHead }) {
  const start = startOf(root, recorded, pullHead);
  if (start.why) return start;
  const candidates = [
    ...(start.sha ? mergeBases(root, start.sha, head).map((sha) => ({ sha, cutSource: start.cutSource })) : []),
    ...mergeBases(root, target, head).map((sha) => ({ sha, cutSource: 'target' }))
  ];
  const cut = latest(root, candidates);
  if (!cut) return { why: 'the branch took in newer code after it was cut, so no single commit is where its own work starts' };
  if (cut.sha !== head) return cut;
  // Everything on the branch is inside the run or the target already: the item was merged before it was parked, or it never committed. Only its commits' own
  // `Item:` lines can tell, and one the target holds counts only from this run on — an earlier attempt at the same item is not this run's work.
  const named = commitsIn(root, ['--first-parent', '--grep=^Item:', head]).filter(
    (commit) => commit.items.includes(id) && (commit.committed >= Math.floor(recorded.since / 1000) * 1000 || !contains(root, target, commit.sha))
  );
  const before = named.length ? commitOf(root, `${named.at(-1).sha}^1`) : null;
  return before ? { sha: before, cutSource: 'named' } : cut;
}

// --- inspect ------------------------------------------------------------------------------------------------------------------------------------------------

const changedPaths = (root, a, b) => records(git(root, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', a, b]));

/** The paths the item changed whose code at the cut is the run's own: changed between the target and the cut, and still not the same on the target. */
function pathsOnlyInRun(root, { target, cut, carried }) {
  const [met] = mergeBases(root, target, cut);
  if (!met || met === cut) return [];
  const run = new Set(changedPaths(root, met, cut));
  const differs = new Set(changedPaths(root, cut, target));
  return changedPaths(root, cut, carried).filter((file) => run.has(file) && differs.has(file)).sort();
}

/** Merge the item's change onto `onto` without a working tree: `{ tree, conflicts, stages }`, `stages` the unmerged index entries as `update-index` takes them. */
function mergeOnto(root, { onto, cut, carried }) {
  const r = tryGit(root, ['merge-tree', '--write-tree', '-z', '--no-messages', `--merge-base=${cut}`, onto, carried]);
  if (r.status !== 0 && r.status !== 1) throw new CarryError(`git merge-tree: ${r.stderr.trim()}`, 1);
  const [tree, ...stages] = records(r.stdout);
  return { tree, stages, conflicts: [...new Set(stages.map((entry) => entry.slice(entry.indexOf('\t') + 1)))].sort() };
}

/** Everything `inspect` answers, plus what `apply` needs of the way there. */
function examine(root, id, from, base) {
  const isExecute = from === `execute/${id}`;
  const trees = worktrees(root);
  const recorded = isExecute ? null : recordedIn(readRuns(root).filter((run) => (rowOf(run, id)?.branch ?? from) === from), id);
  const number = pullNumber(recorded?.run);
  const [baseRef, executeRef, pullRef] = [`refs/heads/${base}`, `refs/heads/execute/${id}`, `refs/pull/${number}/head`];
  const fetched = fetchRefs(root, [baseRef, ...(isExecute ? [executeRef] : []), ...(number ? [pullRef] : [])]);
  const target = fetched.get(baseRef);
  if (!target) throw refusal(`origin has no branch ${base}`);

  const execute = isExecute ? executeBranch(root, id, fetched) : null;
  if (execute?.diverged) throw refusal(`${from} here and on origin have both moved: neither contains the other`);
  const head = isExecute ? execute.head : commitOf(root, `refs/heads/${from}`);
  if (!head) throw refusal(`there is no branch ${from}`);

  const parked = parkedTree(trees, from, recorded?.worktree ?? null);
  const edits = parked ? uncommitted(parked) : { present: [], removed: [], paths: [] };
  // An execute branch is taken over in its own tree, edits and all, so only what it committed is judged; a parked branch's edits come along.
  const carried = !isExecute && edits.paths.length ? commitWithEdits(parked, head, edits) : head;
  const pullHead = number ? (fetched.get(pullRef) ?? null) : null;

  const answer = {
    id, from, head, base, baseHead: target, verdict: 'unknown-cut', why: null, cut: null, cutSource: null, commits: [], foreign: [], dirty: edits.paths,
    conflicts: [], inRunPull: null, sharedPaths: []
  };
  const cut = isExecute ? { sha: mergeBases(root, target, head)[0], cutSource: 'target' } : cutOf(root, { id, head, target, recorded, pullHead });
  if (!cut.sha) return { answer: { ...answer, why: cut.why ?? `${from} and ${base} share no history` }, trees, parked, carried };

  const commits = commitsIn(root, ['--reverse', '--topo-order', `${cut.sha}..${head}`]).map(({ sha, subject, items }) => ({ sha, subject, items }));
  Object.assign(answer, {
    cut: cut.sha,
    cutSource: cut.cutSource,
    commits,
    foreign: [...new Set(commits.flatMap((commit) => commit.items))].filter((named) => named !== id),
    // Without a commit of its own the branch tip is just the run's, and would read as finished work inside the pull request.
    inRunPull: commits.length && pullHead && contains(root, pullHead, head) ? number : null,
    sharedPaths: pathsOnlyInRun(root, { target, cut: cut.sha, carried })
  });
  return { answer: { ...answer, ...verdictOf(root, { ...answer, target, carried, isExecute }) }, trees, parked, carried };
}

/** The first verdict that holds, in the order references/continue-from.md lists them. */
function verdictOf(root, { id, base, head, cut, foreign, dirty, target, carried, isExecute }) {
  if (foreign.length) return { verdict: 'wrong-cut', why: `the commits after ${cut} name other items (${foreign.join(', ')}), so they are not only ${id}'s work` };
  const leftOut = isExecute && dirty.length > 0;
  if (!leftOut && treeOf(root, carried) === treeOf(root, cut)) return { verdict: 'nothing', why: `${id} holds no change of its own` };
  const { tree, conflicts } = mergeOnto(root, { onto: target, cut, carried });
  if (!leftOut && !conflicts.length && tree === treeOf(root, target)) return { verdict: 'on-base', why: `everything ${id} changed is on origin/${base} already` };
  const local = commitOf(root, `refs/heads/${base}`);
  if (!dirty.length && local && contains(root, local, head) && !contains(root, target, head)) {
    return { verdict: 'on-local-base', why: `${id} is merged into the local ${base}, which was never pushed` };
  }
  if (conflicts.length) return { verdict: 'conflict', why: `origin/${base} changed the same lines`, conflicts };
  return { verdict: 'ready', why: null };
}

// --- apply --------------------------------------------------------------------------------------------------------------------------------------------------

/** Refuse any `--into` that is not a clean worktree of this project, made for this item and still without work of its own. */
function assertFreshTree(root, into, { trees, parked, target }) {
  const real = fs.existsSync(into) ? fs.realpathSync(into) : null;
  const at = trees.findIndex((tree) => tree.path === real);
  if (at === -1) throw refusal(`${into} is not a worktree of ${root}`);
  if (at === 0) throw refusal(`${into} is the main checkout; the change goes into a worktree made for it`);
  if (real === parked) throw refusal(`${into} is the parked worktree itself`);
  const operation = operationIn(real);
  if (operation) throw refusal(`${into} is in the middle of a ${operation}`);
  if (git(real, ['status', '--porcelain', '--untracked-files=all'])) throw refusal(`${into} is not clean`);
  if (!contains(root, target, commitOf(real, 'HEAD'))) throw refusal(`${into} holds commits of its own`);
  return real;
}

function apply(root, id, from, base, into) {
  const { answer, trees, parked, carried } = examine(root, id, from, base);
  const tree = assertFreshTree(root, into, { trees, parked, target: answer.baseHead });
  if (!['ready', 'conflict'].includes(answer.verdict)) return { code: 5, out: { applied: false, verdict: answer.verdict, why: answer.why } };
  // Onto the tree's own HEAD, which the target may have moved past since the tree was made: what lands is what the tree can show.
  const merged = mergeOnto(root, { onto: commitOf(tree, 'HEAD'), cut: answer.cut, carried });
  git(tree, ['read-tree', '-m', '-u', 'HEAD', merged.tree]);
  if (merged.conflicts.length) {
    // The merged tree holds the marker files as ordinary content. Replacing their entries by the three sides makes git itself refuse a commit until each is
    // resolved, which a file full of markers alone would not.
    const gone = merged.conflicts.map((file) => `0 ${'0'.repeat(answer.head.length)}\t${file}\0`);
    git(tree, ['update-index', '-z', '--index-info'], { input: [...gone, ...merged.stages.map((entry) => `${entry}\0`)].join('') });
  }
  return { code: merged.conflicts.length ? 4 : 0, out: { applied: true, head: answer.head, tree: treeOf(root, carried), conflicts: merged.conflicts } };
}

// --- arguments ----------------------------------------------------------------------------------------------------------------------------------------------

const FLAGS = { source: ['base'], inspect: ['from', 'base'], apply: ['from', 'base', 'into'] };

function parse([command, rawId, ...rest]) {
  if (!Object.hasOwn(FLAGS, command ?? '')) throw usage(command ? `unknown command ${command}` : 'no command');
  const id = ID.exec(rawId ?? '')?.[1];
  if (!id) throw usage(`${rawId ?? 'nothing'} is not an item id`);
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i].replace(/^--/, '');
    if (!rest[i].startsWith('--') || !FLAGS[command].includes(name) || Object.hasOwn(flags, name)) throw usage(`unexpected ${rest[i]}`);
    if (!rest[i + 1]) throw usage(`--${name} needs a value`);
    flags[name] = rest[i + 1];
  }
  for (const name of FLAGS[command]) if (!Object.hasOwn(flags, name)) throw usage(`--${name} is missing`);
  const branches = command === 'apply' ? [`backlog/${id}`] : [`backlog/${id}`, `execute/${id}`];
  if (flags.from && !branches.includes(flags.from)) throw usage(`--from is ${branches.join(' or ')}`);
  if (flags.base && !BRANCH_SHAPE.test(flags.base)) throw usage(`${flags.base} is not a branch name`);
  return { command, id, ...flags };
}

function run(argv) {
  const { command, id, from, base, into } = parse(argv);
  // git lists the main checkout first from inside any of its worktrees, and that path is the project's key in the run-state home.
  const root = worktrees(process.cwd())[0].path;
  if (command === 'source') return { code: 0, out: source(root, id, base) };
  if (command === 'inspect') return { code: 0, out: examine(root, id, from, base).answer };
  return apply(root, id, from, base, path.resolve(into));
}

export function main(argv) {
  try {
    const { code, out } = run(argv);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return code;
  } catch (e) {
    if (!(e instanceof CarryError)) throw e;
    if (e.code === 5) process.stdout.write(`${JSON.stringify({ applied: false, verdict: null, why: e.message })}\n`);
    else process.stderr.write(`${e.message}\n`);
    return e.code;
  }
}

// Twin of `isMain` in `skills/backlog/tools/backlog.mjs`, which carries the reasoning; `scripts/run-as-main.test.mjs` pins every copy.
function isMain(url) {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

// `process.exitCode`, NOT `process.exit()`: writing to a pipe is asynchronous and `process.exit()` never drains it. Nothing here holds a live handle (every
// child is a `spawnSync`), so the process ends by itself.
if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
