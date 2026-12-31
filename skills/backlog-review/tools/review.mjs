// backlog-review's CLI. `config` resolves the reviewer config the other subcommands and the skill read; `scope` turns a branch's diff into the manifest of
// file groups the reviewers are dispatched on. Later subcommands (`merge`) slot into COMMANDS. Exit codes match orchestrate.mjs, which has no exit 2:
// 0 success, 1 bad arguments, a git failure or an unknown subcommand.
//
// Self-contained by the same rule every skill's tools are: it imports nothing from another skill's `tools/`, from `server/` or from `shared/`. The reviewer
// config's validator and defaults are therefore a TWIN of `DEFAULT_REVIEW_CONFIG` / `parseReviewConfig` in `shared/agent.ts`; a change to one is a change to
// the other.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = [
  'usage: review.mjs config [--review-mode same|split] [--review-config <json>] [--review-model|--review-effort ...]',
  '                         [--review-max-groups <n>] | config --defaults',
  '       review.mjs scope --tree <dir> --base <ref> --out <manifest.json> [--item <path>] [--mode full|incremental] [--state <file>]',
  '                        [--previous <manifest.json>] [--review-config <json> | review flags]',
  '       review.mjs merge --manifest <manifest.json> --out <report.md> [--reports <g.md>…] [--carried <g.md>…]',
  '                        [--retry <r.md> [--retry-item-checks]] [--fallback <n>:<model|effort>]… [--checks <c.md>…]',
  '                        [--state <file>]',
].join('\n');

// Closed lists. `null` (unset) means "the agent's own default" and is accepted everywhere a pair member is.
const MODELS = ['opus', 'sonnet', 'haiku', 'fable'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const SMALL_MAX_LINES_MIN = 1;
const SMALL_MAX_LINES_MAX = 10000;
const MAX_GROUPS_MIN = 1;
const MAX_GROUPS_MAX = 50;

// Twin of `DEFAULT_REVIEW_CONFIG` in `shared/agent.ts`. A function, not a constant, so no caller can mutate the shared defaults.
function defaultConfig() {
  return {
    mode: 'split',
    same: { model: null, effort: null },
    big: { model: null, effort: null },
    small: { model: 'sonnet', effort: null },
    smallMaxLines: 300,
  };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function exactKeys(object, keys, where, optional = []) {
  const extra = Object.keys(object).filter((k) => !keys.includes(k) && !optional.includes(k));
  const missing = keys.filter((k) => !Object.hasOwn(object, k));
  if (extra.length) throw new Error(`${where} has unknown key ${extra.join(', ')}`);
  if (missing.length) throw new Error(`${where} is missing ${missing.join(', ')}`);
}

// Twin of `parseReviewConfig` in `shared/agent.ts`. Returns the normalised config (all five keys, in a fixed order) or throws an Error
// whose message says what is wrong; the caller decides whether that is a warning (a file) or an exit 1 (an argument).
//
// `maxGroups` is the one OPTIONAL key: a review.json or a run file written before the cap existed has no such key, and refusing it would silently drop the
// person's models for the defaults. Absent and `null` both mean no cap, and the normalised config then has no key at all, so a config without a cap stays
// readable by an older installed review.mjs, which refuses a key it does not know.
function validateConfig(value) {
  if (!isObject(value)) throw new Error('not an object');
  // Exactly the five keys and at most `maxGroups` beside them, pairs exactly model/effort: the TS twin rejects anything else, so the CLI must not honour what the server would refuse.
  exactKeys(value, ['mode', 'same', 'big', 'small', 'smallMaxLines'], 'config', ['maxGroups']);
  if (value.mode !== 'same' && value.mode !== 'split') throw new Error('mode must be "same" or "split"');
  const pair = (name) => {
    const p = value[name];
    if (!isObject(p)) throw new Error(`${name} must be an object with model and effort`);
    exactKeys(p, ['model', 'effort'], name);
    if (p.model !== null && !MODELS.includes(p.model)) throw new Error(`${name}.model must be null or one of ${MODELS.join(', ')}`);
    if (p.effort !== null && !EFFORTS.includes(p.effort)) throw new Error(`${name}.effort must be null or one of ${EFFORTS.join(', ')}`);
    return { model: p.model, effort: p.effort };
  };
  const n = value.smallMaxLines;
  if (!Number.isInteger(n) || n < SMALL_MAX_LINES_MIN || n > SMALL_MAX_LINES_MAX) {
    throw new Error(`smallMaxLines must be an integer ${SMALL_MAX_LINES_MIN}-${SMALL_MAX_LINES_MAX}`);
  }
  const cap = value.maxGroups ?? null;
  if (cap !== null && (!Number.isInteger(cap) || cap < MAX_GROUPS_MIN || cap > MAX_GROUPS_MAX)) {
    throw new Error(`maxGroups must be an integer ${MAX_GROUPS_MIN}-${MAX_GROUPS_MAX}`);
  }
  const config = { mode: value.mode, same: pair('same'), big: pair('big'), small: pair('small'), smallMaxLines: n };
  return cap === null ? config : { ...config, maxGroups: cap };
}

// One flag per config member. `mode` says which reviewer mode the flag belongs to, `null` for both; `kind: 'integer'` takes a whole number `min`-`max`;
// `set` writes the already-validated value into the config.
const FLAGS = {
  '--review-model': { mode: 'same', kind: 'model', set: (c, v) => (c.same.model = v) },
  '--review-effort': { mode: 'same', kind: 'effort', set: (c, v) => (c.same.effort = v) },
  '--review-big-model': { mode: 'split', kind: 'model', set: (c, v) => (c.big.model = v) },
  '--review-big-effort': { mode: 'split', kind: 'effort', set: (c, v) => (c.big.effort = v) },
  '--review-small-model': { mode: 'split', kind: 'model', set: (c, v) => (c.small.model = v) },
  '--review-small-effort': { mode: 'split', kind: 'effort', set: (c, v) => (c.small.effort = v) },
  '--review-small-max-lines': { mode: 'split', kind: 'integer', min: SMALL_MAX_LINES_MIN, max: SMALL_MAX_LINES_MAX, set: (c, v) => (c.smallMaxLines = v) },
  '--review-max-groups': { mode: null, kind: 'integer', min: MAX_GROUPS_MIN, max: MAX_GROUPS_MAX, set: (c, v) => (c.maxGroups = v) },
};

// `default` is how a model or effort flag says "unset": the agent's own. A number has no such word; no cap is no `--review-max-groups`.
function flagValue(flag, { kind, min, max }, raw) {
  if (kind === 'integer') {
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${flag} must be an integer ${min}-${max}, got "${raw}"`);
    return n;
  }
  if (raw === 'default') return null;
  const list = kind === 'model' ? MODELS : EFFORTS;
  if (!list.includes(raw)) throw new Error(`${flag} must be default or one of ${list.join(', ')}, got "${raw}"`);
  return raw;
}

// Parses `--flag value` and `--flag=value`; anything else is an error naming it. `optionNames` are the subcommand's own flags (`scope`'s `--tree`, …),
// kept apart from the review flags so `resolveConfig` only ever sees the latter. Returns { flags: Map, reviewConfigJson, options: Map }.
function parseArgs(args, optionNames = []) {
  const flags = new Map();
  const options = new Map();
  let reviewConfigJson;
  for (let i = 0; i < args.length; i++) {
    let name = args[i];
    let value;
    const eq = name.indexOf('=');
    if (name.startsWith('--') && eq > 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const isOption = optionNames.includes(name);
    if (!isOption && name !== '--review-mode' && name !== '--review-config' && !FLAGS[name]) throw new Error(`unknown argument: ${name}`);
    if (value === undefined) {
      value = args[++i];
      if (value === undefined) throw new Error(`${name} needs a value`);
    }
    if (isOption) options.set(name, value);
    else if (name === '--review-config') reviewConfigJson = value;
    else flags.set(name, value);
  }
  return { flags, reviewConfigJson, options };
}

function reviewFilePath(env = process.env) {
  return env.BM_REVIEW_FILE || path.join(os.homedir(), '.backlog-manager', 'settings', 'review.json');
}

// Reads `file`; a missing file is silent defaults, an unparseable or invalid one is ONE warning and defaults — a hand-edited file must never stop a review.
function readFileConfig(file, warn) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return defaultConfig();
    warn(`review.json unreadable (${file}): ${error.message} — using the defaults`);
    return defaultConfig();
  }
  try {
    return validateConfig(JSON.parse(text));
  } catch (error) {
    warn(`review.json invalid (${file}): ${error.message} — using the defaults`);
    return defaultConfig();
  }
}

// `--review-config` JSON and flags are mutually exclusive; either one beats the file, which beats the defaults. Argument errors throw (exit 1); a bad
// FILE only warns. `file` is the review.json path.
export function resolveConfig({ flags = new Map(), reviewConfigJson, file, warn = () => {} }) {
  if (reviewConfigJson !== undefined && flags.size > 0) {
    throw new Error(`--review-config and ${[...flags.keys()].join(', ')} are mutually exclusive`);
  }
  if (reviewConfigJson !== undefined) {
    try {
      return validateConfig(JSON.parse(reviewConfigJson));
    } catch (error) {
      throw new Error(`--review-config is invalid: ${error.message}`);
    }
  }
  if (flags.size === 0) return readFileConfig(file, warn);
  const mode = flags.get('--review-mode');
  if (mode === undefined) throw new Error(`${[...flags.keys()][0]} requires --review-mode`);
  if (mode !== 'same' && mode !== 'split') throw new Error(`--review-mode must be same or split, got "${mode}"`);
  const config = defaultConfig();
  config.mode = mode;
  for (const [flag, raw] of flags) {
    if (flag === '--review-mode') continue;
    const spec = FLAGS[flag];
    if (spec.mode !== null && spec.mode !== mode) throw new Error(`${flag} belongs to --review-mode ${spec.mode}, not ${mode}`);
    spec.set(config, flagValue(flag, spec, raw));
  }
  return config;
}

function configCommand(args) {
  // `--defaults` prints the default config and opens no file. backlog-orchestrate passes it on for a run file written before the reviewer config was
  // recorded: that run began on the defaults' era, and the review.json of today may have been edited since, so reading it would change a resumed run's
  // models under it. Valueless, so it is taken out before parseArgs, which reads every flag as `--flag value`. Any other config source beside it is a
  // contradiction and exits 1 naming both, as `--review-config` beside flags does.
  if (args.includes('--defaults')) {
    const rest = args.filter((arg) => arg !== '--defaults');
    if (rest.length > 0) {
      const { flags, reviewConfigJson } = parseArgs(rest);
      const others = [...(reviewConfigJson !== undefined ? ['--review-config'] : []), ...flags.keys()];
      throw new Error(`--defaults and ${others.join(', ')} are mutually exclusive`);
    }
    process.stdout.write(`${JSON.stringify(defaultConfig())}\n`);
    return 0;
  }
  const { flags, reviewConfigJson } = parseArgs(args);
  const config = resolveConfig({ flags, reviewConfigJson, file: reviewFilePath(), warn: (line) => process.stderr.write(`${line}\n`) });
  process.stdout.write(`${JSON.stringify(config)}\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// scope
//
// What is reviewed is a pair of git objects, `from` and `to`, and every diff anyone takes afterwards — this tool, each reviewer — is `git diff <from> <to>`.
// `to` is a snapshot of the work tree as it is now (HEAD plus every uncommitted and untracked change, gitignored files excluded), so a review of a dirty
// checkout reviews what is on disk, not what was last committed. `from` in full mode is the merge base of the base and HEAD, which is exactly what
// `<base>...HEAD` diffs from; incremental mode takes it from the branch's state file instead (the `to` of the last complete review).

// Soft constants, one place each. Above either SPLIT_* the reviewable files are partitioned; each group is then capped at the GROUP_* pair — except one
// file, or one test/source pair, over it, which becomes a group of its own: the cap is exceeded rather than a file split or a pair broken. The config's
// `maxGroups` outranks the GROUP_* pair too: a count the person set is kept, and the groups grow instead of a file going unread.
const SPLIT_MAX_FILES = 12;
const SPLIT_MAX_LINES = 1200;
const GROUP_MAX_FILES = 10;
const GROUP_MAX_LINES = 800;

// The skip lists may grow; the REASONS may not (`item`, `deleted`, `binary`, `lockfile`, `generated` — a closed set the merged report and coverage read).
const LOCKFILES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'Cargo.lock',
  'poetry.lock',
  'go.sum',
  'Gemfile.lock',
  'composer.lock',
]);
// Folders whose name says nobody wrote what is in them. `node_modules` says so at any depth. The output names do not: `server/src/coverage/` is a source
// module, and taking it for a test runner's report left 11 changed files unread under an `approve` (#1106). A build writes beside the manifest it was
// started from, so an output folder counts only directly under the repo root or a package root — a directory holding one of PACKAGE_MANIFESTS.
const DEPENDENCY_DIR = 'node_modules';
const OUTPUT_DIRS = new Set(['dist', 'build', 'coverage']);
const PACKAGE_MANIFESTS = new Set(['package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod', 'Gemfile', 'composer.json']);

// `scope`'s own flags.
const SCOPE_OPTIONS = ['--tree', '--base', '--item', '--mode', '--out', '--state', '--previous'];
const GITLINK_MODE = '160000';
// A large branch's `--numstat`/`--raw` output can pass spawnSync's 1 MB default, which would kill git mid-output and fail the scope.
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

// Every program this tool starts goes through `runBounded`, which refuses to start one without a limit (#913): a git waiting on a lock, a dead disk or a hook
// held the caller for as long as it liked. `BM_SPAWN_TIMEOUT_MS` exists for the tests alone, read per call and ignored unless it is a positive integer.
const SPAWN_TIMEOUT_MS = 60_000;

function spawnTimeoutMs() {
  const raw = Number(process.env.BM_SPAWN_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : SPAWN_TIMEOUT_MS;
}

/** A program that never answered: it did not start, or something ended it before it could exit. It says nothing about what it was asked, so it is never read
 *  as "no". */
class NoAnswerError extends Error {}

/** The no-answer this tool causes itself: the program did not finish within its limit. */
export class SpawnTimeoutError extends NoAnswerError {}

/** The one place this tool starts a program: `spawnSync`'s own result, or a throw when the limit passed. */
export function runBounded(command, args, { timeout, ...options } = {}) {
  if (!Number.isInteger(timeout) || timeout <= 0) throw new TypeError(`${command} was started without a time limit`);
  const result = spawnSync(command, args, { ...options, timeout });
  if (result.error?.code === 'ETIMEDOUT') {
    const limit = timeout % 1000 === 0 ? `${timeout / 1000} s` : `${timeout} ms`;
    throw new SpawnTimeoutError(`${[command, ...args].join(' ').slice(0, 200)} did not finish within ${limit}`);
  }
  return result;
}

// Every git call: argv, never a shell. `LC_ALL=C` because the snapshot reads one of git's error messages; `GIT_OPTIONAL_LOCKS=0` so no read here refreshes
// the real index's stat cache behind the user's back. The thrown message carries git's stderr, which is what a person needs to see on an exit 1.
// Only a git that exited has answered. One that could not start, or that a signal ended (the OOM killer's SIGKILL leaves a null status and an empty stderr,
// exactly what a quiet "no" looks like), throws a `NoAnswerError` as a timeout does, and a caller whose `catch` reads the failure as an answer ("detached",
// "no such path", "not an ancestor", "no merge base") passes that on.
function git(dir, args, env = {}) {
  const result = runBounded('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER,
    env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', ...env },
    timeout: spawnTimeoutMs(),
  });
  if (!result.error && result.status === 0) return result.stdout;
  const stderr = String(result.stderr ?? '').trim();
  if (result.error || result.status === null) {
    const why = result.error ? result.error.message : `it was ended by ${result.signal}`;
    throw new NoAnswerError(`git ${args[0]} gave no answer: ${why}${stderr ? ` (${stderr})` : ''}`);
  }
  const failure = new Error(`git ${args[0]} failed${stderr ? `: ${stderr}` : ''}`);
  failure.stderr = stderr;
  throw failure;
}

// The work tree as a git tree object, written through a temporary index outside the repo: loose objects only — no ref, no change to the real index (staged
// content stays staged exactly as it was) and none to the work tree. `read-tree HEAD` then `add -A` rather than copying the real index, so what is staged
// cannot leak into the snapshot over what is on disk. `add -A` honours `.gitignore`. A nested checkout with a commit is picked up as a gitlink, which
// `listFiles` drops; one with NO commit makes `add` fail outright, so it is excluded by name and the add retried — any other failure still fails the scope.
function snapshot(top) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-index-'));
  const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
  try {
    git(top, ['read-tree', 'HEAD'], env);
    const excluded = [];
    for (;;) {
      try {
        git(top, ['add', '-A', '--', '.', ...excluded.map((p) => `:(exclude,literal)${p}`)], env);
        break;
      } catch (error) {
        const match = /^error: '(.+)' does not have a commit checked out$/m.exec(error.stderr ?? '');
        if (!match || excluded.includes(match[1])) throw error;
        excluded.push(match[1]);
      }
    }
    return git(top, ['write-tree'], env).trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// `-z` output split into fields; the trailing NUL leaves one empty string, dropped here.
const zFields = (text) => text.split('\0').slice(0, -1);

// `--raw` rather than `--name-status`: the same status and old/new paths, plus the modes, which is how a gitlink is recognised. Both listings come from
// the same diff queue with the same options, so they line up entry for entry; a mismatch means git changed under us and is an error, not a guess.
// `isPackageRoot` is `packageRootReader`'s for this `to`.
function listFiles(top, from, to, item, isPackageRoot) {
  // `--no-relative` and `--no-color` so neither a `diff.relative` nor a `color.ui=always` in the user's config can change what is parsed.
  const common = ['--no-relative', '--no-color', '-M', '-z', from, to];
  const raw = zFields(git(top, ['diff', '--raw', ...common]));
  const entries = [];
  for (let i = 0; i < raw.length; ) {
    const [oldMode, newMode, , , score] = raw[i++].slice(1).split(' ');
    const status = score[0];
    const first = raw[i++];
    const renamed = status === 'R' || status === 'C';
    entries.push({ oldMode, newMode, status, oldPath: renamed ? first : null, path: renamed ? raw[i++] : first });
  }
  const numstat = zFields(git(top, ['diff', '--numstat', ...common]));
  const files = [];
  let n = 0;
  for (let i = 0; i < numstat.length; n++) {
    const line = numstat[i++];
    const tab1 = line.indexOf('\t');
    const tab2 = line.indexOf('\t', tab1 + 1);
    const added = line.slice(0, tab1);
    const deleted = line.slice(tab1 + 1, tab2);
    // A rename leaves the name empty and spells the old and new path as the next two fields.
    let name = line.slice(tab2 + 1);
    if (name === '') {
      i++;
      name = numstat[i++];
    }
    const entry = entries[n];
    if (!entry || entry.path !== name) throw new Error(`git diff --raw and --numstat disagree at ${name}`);
    // A gitlink is a nested checkout `add -A` picked up: no reviewer can cover it and no skip reason fits, so it is not a file of this review at all.
    if (entry.oldMode === GITLINK_MODE || entry.newMode === GITLINK_MODE) continue;
    const binary = added === '-';
    const file = {
      path: entry.path,
      oldPath: entry.oldPath,
      status: entry.status,
      added: binary ? 0 : Number(added),
      deleted: binary ? 0 : Number(deleted),
    };
    const { reason, generatedBy } = skipReason(file, binary, item, isPackageRoot);
    files.push({ ...file, decision: reason ? 'skip' : 'review', reason, ...(generatedBy ? { generatedBy } : {}) });
  }
  if (n !== entries.length) throw new Error('git diff --raw and --numstat disagree on the number of files');
  return files;
}

// Whether a directory (`packages/a/`) is a package root in `to`. Git's tree and not the disk, because `to` is what is reviewed: a manifest still untracked is
// in it, one the change deletes is not. Lists the whole tree, so it does that on the first question only and once per scope; a failure throws like any other git
// failure, since "no package roots" would be an answer nobody gave.
function packageRootReader(top, to) {
  let roots = null;
  return (dir) => {
    if (roots === null) {
      const paths = zFields(git(top, ['ls-tree', '-r', '-z', '--name-only', to]));
      roots = new Set(paths.filter((p) => PACKAGE_MANIFESTS.has(path.posix.basename(p))).map((p) => p.slice(0, p.lastIndexOf('/') + 1)));
    }
    return roots.has(dir);
  };
}

// What makes a file generated: the outermost folder that decides it, with a trailing slash, or the file's own path for a minified script or a source map
// outside such a folder; null when nothing does. Depth matters for the output names (see OUTPUT_DIRS), and every doubt ends in null: a generated file read by
// mistake costs tokens, a source file skipped by mistake is approved unread (#1106).
function generatedSource(file, isPackageRoot) {
  const dirs = file.split('/').slice(0, -1);
  let parent = '';
  for (const dir of dirs) {
    if (dir === DEPENDENCY_DIR || (OUTPUT_DIRS.has(dir) && (parent === '' || isPackageRoot(parent)))) return `${parent}${dir}/`;
    parent += `${dir}/`;
  }
  return file.endsWith('.min.js') || file.endsWith('.map') ? file : null;
}

// First matching rule wins, in this order: the item is read as the contract, and a deleted file stays visible as context, whatever else it was. The item
// matches by its old path too: a groom or execute that moves `open/x.md` → `done/x.md` is still handed the path it started from. A `generated` file also names
// what decided it (`generatedBy`), because that rule goes by names and can be wrong: `merge` prints it, so a person sees what no reviewer read (#1106).
function skipReason(file, binary, item, isPackageRoot) {
  if (item !== null && (file.path === item || file.oldPath === item)) return { reason: 'item' };
  if (file.status === 'D') return { reason: 'deleted' };
  if (binary) return { reason: 'binary' };
  if (LOCKFILES.has(path.posix.basename(file.path))) return { reason: 'lockfile' };
  const generatedBy = generatedSource(file.path, isPackageRoot);
  return generatedBy === null ? { reason: null } : { reason: 'generated', generatedBy };
}

const TEST_FILE = /^(.+)\.(?:test|spec)\.([^.]+)$/;

// The bucket a path belongs to: one server module, one client area, one skill, else its first two directories (`./` for a file at the top).
function bucketKey(file) {
  const dirs = file.split('/').slice(0, -1);
  if ((dirs[0] === 'server' || dirs[0] === 'client') && dirs[1] === 'src' && dirs.length >= 3) return `${dirs.slice(0, 3).join('/')}/`;
  return dirs.length ? `${dirs.slice(0, 2).join('/')}/` : './';
}

// Pairs a test with its source so a reviewer sees both: `x.test.<ext>`/`x.spec.<ext>` with `x.<ext>` beside it, and a flat `test/<name>.test.ts(x)` with
// the ONE reviewable `<name>.ts(x)` anywhere in scope (none or several is ambiguous, so unpaired). Union-find, so a source with two tests is one unit of
// three. Returns the units in path order, each { files (sorted), lines, key } — `key` from a source member, so a `test/` pair lands in its source's bucket.
function pairUnits(reviewable) {
  const paths = reviewable.map((f) => f.path);
  const inScope = new Set(paths);
  const byName = new Map();
  for (const p of paths) {
    const name = path.posix.basename(p);
    byName.set(name, [...(byName.get(name) ?? []), p]);
  }
  const parent = new Map(paths.map((p) => [p, p]));
  const find = (p) => (parent.get(p) === p ? p : find(parent.get(p)));
  const union = (a, b) => {
    const [ra, rb] = [find(a), find(b)];
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  };
  for (const p of paths) {
    const dir = path.posix.dirname(p);
    const match = TEST_FILE.exec(path.posix.basename(p));
    if (!match) continue;
    const sibling = `${dir === '.' ? '' : `${dir}/`}${match[1]}.${match[2]}`;
    if (inScope.has(sibling)) union(p, sibling);
    else if (dir === 'test' && (match[2] === 'ts' || match[2] === 'tsx')) {
      const candidates = [`${match[1]}.ts`, `${match[1]}.tsx`].flatMap((name) => byName.get(name) ?? []);
      if (candidates.length === 1) union(p, candidates[0]);
    }
  }
  const lines = new Map(reviewable.map((f) => [f.path, f.added + f.deleted]));
  const members = new Map();
  for (const p of paths) members.set(find(p), [...(members.get(find(p)) ?? []), p]);
  return [...members.values()]
    .map((files) => {
      files.sort(byPath);
      const source = files.find((f) => !TEST_FILE.test(path.posix.basename(f))) ?? files[0];
      return { files, lines: files.reduce((sum, f) => sum + lines.get(f), 0), key: bucketKey(source) };
    })
    .sort((a, b) => byPath(a.files[0], b.files[0]));
}

// Code-point order, never locale order: the same diff must give the same groups on every machine.
const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const fits = (group, files, lines) => group.files.length + files <= GROUP_MAX_FILES && group.lines + lines <= GROUP_MAX_LINES;

// Consecutive chunks in path order, never breaking a unit. A unit that cannot fit even an empty chunk takes one alone, and nothing joins it after.
function chunkUnits(units) {
  const chunks = [];
  let current = null;
  for (const unit of units) {
    if (current && fits(current, unit.files.length, unit.lines)) {
      current.files.push(...unit.files);
      current.lines += unit.lines;
    } else {
      current = { files: [...unit.files], lines: unit.lines };
      chunks.push(current);
    }
  }
  return chunks;
}

const joinGroups = (a, b) => ({ files: [...a.files, ...b.files], lines: a.lines + b.lines });

// Folds neighbours together, filling each group from the left while the result stays inside the GROUP_* pair. A reviewer costs about the same whatever it
// reads, so the number of groups is the cost, and for groups that may only join a neighbour no other rule ends with fewer. Joining the smallest pair first
// does not: on one 83-file change it left 11 groups where this leaves 10.
function foldGroups(groups) {
  const out = [];
  for (const group of groups) {
    const last = out.at(-1);
    if (last && fits(last, group.files.length, group.lines)) out[out.length - 1] = joinGroups(last, group);
    else out.push(group);
  }
  return out;
}

// Joins the smallest neighbouring pair until at most `maxGroups` are left, past the GROUP_* pair when it must. A pair's size is the larger of its share of
// GROUP_MAX_FILES and its share of GROUP_MAX_LINES, both scaled to whole numbers so no rounding can decide; a tie goes to the earlier pair.
function capGroups(groups, maxGroups) {
  const out = [...groups];
  const size = (g) => Math.max(g.files.length * GROUP_MAX_LINES, g.lines * GROUP_MAX_FILES);
  while (out.length > maxGroups) {
    const joined = out.slice(1).map((group, i) => joinGroups(out[i], group));
    const sizes = joined.map(size);
    const at = sizes.indexOf(Math.min(...sizes));
    out.splice(at, 2, joined[at]);
  }
  return out;
}

// The grouping algorithm, deterministic: one group under both thresholds; else pair, bucket, split each bucket over the GROUP_* pair, fold neighbours
// together in bucket order, join further down to `maxGroups` when one is set, order by first path. Whole groups are joined, so no file and no test/source
// pair is ever split. Returns [{ label, files, lines }] without n/model.
function partition(reviewable, maxGroups = Infinity) {
  const sorted = [...reviewable].sort((a, b) => byPath(a.path, b.path));
  const total = sorted.reduce((sum, f) => sum + f.added + f.deleted, 0);
  if (sorted.length <= SPLIT_MAX_FILES && total <= SPLIT_MAX_LINES) return [{ label: 'all files', files: sorted.map((f) => f.path), lines: total }];
  const units = pairUnits(sorted);
  const keyOf = new Map();
  const byKey = new Map();
  for (const unit of units) {
    for (const f of unit.files) keyOf.set(f, unit.key);
    byKey.set(unit.key, [...(byKey.get(unit.key) ?? []), unit]);
  }
  const chunks = [...byKey.keys()].sort(byPath).flatMap((key) => chunkUnits(byKey.get(key)));
  return capGroups(foldGroups(chunks), maxGroups)
    .map((group) => {
      const files = [...group.files].sort(byPath);
      return { label: keyOf.get(files[0]), files, lines: group.lines };
    })
    .sort((a, b) => byPath(a.files[0], b.files[0]));
}

// Groups with their reviewer pair. Group 1 carries the item checks (and, in a later task, earlier findings nobody else owns), so in split mode it is
// always `big`; the rest are `small` up to `smallMaxLines`. An empty diff is no groups (the caller says what that means); a diff where every file is
// skipped still dispatches an empty group 1 when there is an item to check against it.
function groupFiles(files, hasItem, config) {
  const reviewable = files.filter((f) => f.decision === 'review');
  let groups;
  if (files.length === 0) groups = [];
  else if (reviewable.length === 0) groups = hasItem ? [EMPTY_GROUP_1] : [];
  else groups = partition(reviewable, config.maxGroups);
  return groups.map((g, i) => dispatchGroup(g, i, config));
}

// Group 1 with no files of its own: dispatched for the item checks and for earlier findings no other group owns.
const EMPTY_GROUP_1 = { label: 'all files', files: [], lines: 0 };

function dispatchGroup(g, i, config) {
  const pair = config.mode === 'same' ? config.same : i === 0 || g.lines > config.smallMaxLines ? config.big : config.small;
  // `rerun` is true for every group of a fresh partition (only `--previous` sets one false); `earlier` is filled by `assignEarlier`.
  return { n: i + 1, label: g.label, files: [...g.files], lines: g.lines, model: pair.model, effort: pair.effort, rerun: true, earlier: [] };
}

// Hands each earlier finding to exactly one group, which marks it resolved or open in its report: the group holding the finding's file when that group
// may take it (`owns` — in a `--previous` re-review only a re-running group can), else group 1, which is always dispatched. Group files are `review`
// files only, so an unanchored finding, the item file and a deleted file all land in group 1 without a rule of their own. A finding with no group to go
// to creates an empty group 1 rather than being dropped — dropping it would let the next verdict approve a branch whose finding nobody looked at.
function assignEarlier(groups, findings, config, owns = () => true) {
  if (findings.length === 0) return groups;
  const out = groups.length ? groups : [dispatchGroup(EMPTY_GROUP_1, 0, config)];
  for (const f of findings) {
    const owner = (f.path !== null && out.find((grp) => owns(grp) && grp.files.includes(f.path))) || out[0];
    owner.earlier.push(f);
  }
  return out;
}

// The earlier rounds' open Minors (#531), split by what this increment did to their file. A Minor on a `review` file goes to the group holding that file,
// to be marked resolved or open like any earlier finding; everything else is carried open without a reviewer (`carriedMinor`) — and, unlike
// `assignEarlier`, never to group 1 and never into a group 1 created for it: a Minor cannot change the verdict, so dispatching a reviewer only to re-read one
// would buy nothing. A rename moves the Minor with its file (same line — the best guess there is); a deletion drops it, because the code it named is gone,
// and `merge` counts those (`droppedMinor`) as resolved. `files` is the increment since the review that left the Minors open — the scoped diff itself in
// incremental mode, the fix commit's own diff under `--previous` — and `owns` is `assignEarlier`'s: under `--previous` only a re-running group may take a
// Minor, so one in a group that does not re-run is carried rather than handed to a reviewer nobody dispatches. Mutates `groups`' `earlier`; returns
// { carriedMinor, droppedMinor }.
function splitCarriedMinor(groups, files, minor, owns = () => true) {
  const renamed = new Map(files.filter((f) => f.status === 'R' && f.oldPath !== null).map((f) => [f.oldPath, f.path]));
  const byFile = new Map(files.map((f) => [f.path, f]));
  const carriedMinor = [];
  const droppedMinor = [];
  for (const original of minor) {
    const m = original.path !== null && renamed.has(original.path) ? { ...original, path: renamed.get(original.path) } : original;
    const file = m.path === null ? undefined : byFile.get(m.path);
    const owner = file?.decision === 'review' ? groups.find((grp) => owns(grp) && grp.files.includes(m.path)) : undefined;
    if (file?.decision === 'skip' && file.reason === 'deleted') droppedMinor.push(m);
    else if (owner) owner.earlier.push(m);
    else carriedMinor.push(m);
  }
  return { carriedMinor, droppedMinor };
}

// The earlier Minors a scope manifest was handed: its `carriedMinor` plus the Minor entries `splitCarriedMinor` pushed into its groups' `earlier`, once
// each by id, malformed entries dropped. The `--previous` fallback when the branch's state is not that round's own (#720); an older manifest without
// `carriedMinor`, or with no Minor in any group, gives `[]` — what that case carried before.
function manifestMinor(manifest) {
  const carried = Array.isArray(manifest.carriedMinor) ? manifest.carriedMinor : [];
  const earlier = manifest.groups.flatMap((grp) => (Array.isArray(grp.earlier) ? grp.earlier : []));
  const seen = new Set();
  const out = [];
  for (const f of [...carried, ...earlier]) {
    if (!isFinding(f) || f.severity !== 'Minor' || seen.has(f.id)) continue;
    seen.add(f.id);
    out.push(f);
  }
  return out;
}

// realpath for a path that may not exist (an item moved or deleted in the work tree): the nearest existing ancestor is resolved and the rest re-joined, so
// a symlinked prefix — macOS's /var → /private/var above all — never makes an in-tree path look like an outside one.
function realpathLoose(p) {
  try {
    return fs.realpathSync(p);
  } catch (error) {
    const parent = path.dirname(p);
    if (error?.code !== 'ENOENT' || parent === p) throw error;
    return path.join(realpathLoose(parent), path.basename(p));
  }
}

// `--item` is relative to `--tree`, or absolute. Inside the repo it is stored relative to the repo top, the form every diff path has, so the `item` skip
// rule can match it. Outside — a tracker item's snapshot under the run-state dir or a temp file, which is where every tracker item lives — it is stored as
// an absolute path: it matches no diff file, but it is still the item group 1 checks the branch against.
function itemPath(top, tree, item) {
  const abs = realpathLoose(path.resolve(fs.realpathSync(tree), item));
  const rel = path.relative(fs.realpathSync(top), abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return abs;
  return rel.split(path.sep).join('/');
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The branch's review state. `merge` writes it after every review whose coverage is complete; `scope` reads it here to pick the mode and to hand out the
// findings that review left open. It lives outside the repo, one file per repo and branch, so that no review ever writes the tree it reviews.

const HEX_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FALLBACK = {
  missing: 'no earlier review',
  base: 'base changed',
  mergeBase: 'base moved — merged or rebased onto a newer base',
  head: 'history rewritten',
  snapshot: 'earlier snapshot gone',
  item: 'the last review did not check this item'
};

// `--state` when given; else `<BM_REVIEW_HOME or ~/.backlog-manager/reviews>/<repo key>/<branch>.json`, or null on a detached HEAD, which has no branch to
// remember a review by. The repo key is the main checkout's directory name plus 8 hex of the sha1 of the absolute git common dir: readable in a listing, and
// two clones with the same name never share a state. The common dir, not `top`, so a linked worktree and the main tree see one state per branch — a
// branch is checked out in at most one of them at a time — and it is hashed itself (not its parent) so a bare repo and a checkout named alike stay apart. `/` in a branch becomes `__`, so `feature/x` is a file name, not a directory.
export function statePath(top, explicit, env = process.env) {
  if (explicit !== undefined) return path.resolve(explicit);
  let branch;
  try {
    branch = git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim();
  } catch (error) {
    if (error instanceof NoAnswerError) throw error;
    return null;
  }
  const common = git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const key = `${path.basename(path.dirname(common))}-${createHash('sha1').update(common).digest('hex').slice(0, 8)}`;
  const home = env.BM_REVIEW_HOME || path.join(os.homedir(), '.backlog-manager', 'reviews');
  return path.join(home, key, `${branch.replaceAll('/', '__')}.json`);
}

const isFinding = (f) => isObject(f) && (f.path === null || typeof f.path === 'string');

// The state as `merge` wrote it, or null when there is none to trust. Missing, half-written (a concurrent writer, a crash) or the wrong shape all read as
// "no earlier review": a damaged state can only ever cost a full review, never stop one. The object ids are checked as hex because they go to git as argv.
function readState(file) {
  if (file === null) return null;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isObject(state) || typeof state.base !== 'string' || typeof state.report !== 'string' || typeof state.verdict !== 'string') return null;
  if (![state.head, state.mergeBase, state.to].every((oid) => typeof oid === 'string' && HEX_OID.test(oid))) return null;
  if (!Array.isArray(state.open) || !state.open.every(isFinding)) return null;
  // `minor` (#531) is younger than the rest: a state written before it has none and still reviews incrementally, carrying nothing. One that is present but
  // not a list of findings is damaged like any other field, and costs a full review.
  if (!Object.hasOwn(state, 'minor')) return { ...state, minor: [] };
  if (!Array.isArray(state.minor) || !state.minor.every(isFinding)) return null;
  return state;
}

const gitOk = (top, args) => {
  try {
    git(top, args);
    return true;
  } catch (error) {
    if (error instanceof NoAnswerError) throw error;
    return false;
  }
};

// Spec §3's checks, in its order; the first that fails names the fallback. The merge-base and ancestry checks are what keep a merge of the base, a rebase
// or a re-created branch of the same name from pouring other people's commits into the increment.
function selectMode(top, state, base, head, mergeBase) {
  if (state === null) return FALLBACK.missing;
  if (state.base !== base) return FALLBACK.base;
  if (state.mergeBase !== mergeBase) return FALLBACK.mergeBase;
  if (!gitOk(top, ['merge-base', '--is-ancestor', state.head, head])) return FALLBACK.head;
  if (!gitOk(top, ['cat-file', '-e', `${state.to}^{tree}`])) return FALLBACK.snapshot;
  return null;
}

// Where `merge` leaves a review's merged open findings, beside its manifest; `--previous` reads them from there.
export const findingsPath = (manifestPath) => `${manifestPath}.findings.json`;
// Where `merge` leaves the `[risk]` clean claims of the round (#799), beside the findings; the procedure's §4b reads the ones to check from there.
export const claimsPath = (manifestPath) => `${manifestPath}.claims.json`;

// The previous round's manifest and its merged findings. Either one unreadable is exit 1: a re-review that silently lost the previous round's findings
// would approve an item whose findings nobody re-checked, and `merge` always writes the findings file, even as `[]`.
function readPrevious(file) {
  const read = (p, what) => {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (error) {
      throw new Error(`--previous: cannot read the ${what} ${p}: ${error.message}`);
    }
  };
  const manifest = read(file, 'manifest');
  const groupOk = (grp) => isObject(grp) && typeof grp.label === 'string' && Array.isArray(grp.files) && 'model' in grp && 'effort' in grp;
  const shaped = isObject(manifest) && typeof manifest.to === 'string' && HEX_OID.test(manifest.to);
  if (!shaped || !Array.isArray(manifest.groups) || !manifest.groups.every(groupOk)) {
    throw new Error(`--previous: ${file} is not a scope manifest`);
  }
  const findings = read(findingsPath(file), 'findings file');
  if (!Array.isArray(findings) || !findings.every(isFinding)) throw new Error(`--previous: ${findingsPath(file)} is not an array of findings`);
  return { manifest, findings };
}

// The fix-loop re-review. The partition, labels, model and effort are the previous round's, so a group's reports stay comparable round to round and a
// `--carried` report still maps to its group by number. Each group keeps only the files still reviewable in this diff (a file reverted to the base or
// deleted by the fix is nobody's to read); a file new to the diff joins group 1. A group re-runs when it is group 1, or when a file it held changed
// between the previous snapshot and this one — and still has a file to read. A previous round with no groups (nothing was reviewable) has no partition
// to keep, so this one is partitioned afresh. `maxGroups` is read only there: joining kept groups would renumber them and credit a `--carried` report to files
// it never covered, and the count cannot grow here, so a loop that began under a cap stays under it.
function previousGroups(top, previous, to, files, hasItem, config) {
  if (previous.groups.length === 0) return groupFiles(files, hasItem, config);
  const reviewable = new Set(files.filter((f) => f.decision === 'review').map((f) => f.path));
  const linesOf = new Map(files.map((f) => [f.path, f.added + f.deleted]));
  // `--no-renames`: a renamed file is its old path gone and its new path added, so both count as changed.
  const changed = new Set(zFields(git(top, ['diff', '--name-only', '--no-relative', '--no-renames', '-z', previous.to, to])));
  const known = new Set(previous.groups.flatMap((grp) => grp.files));
  const groups = previous.groups.map((grp, i) => {
    const kept = grp.files.filter((p) => reviewable.has(p));
    const rerun = i === 0 || (kept.length > 0 && grp.files.some((p) => changed.has(p)));
    return { n: i + 1, label: grp.label, files: kept, lines: 0, model: grp.model, effort: grp.effort, rerun, earlier: [] };
  });
  groups[0].files.push(...[...reviewable].filter((p) => !known.has(p)).sort(byPath));
  for (const grp of groups) grp.lines = grp.files.reduce((sum, p) => sum + linesOf.get(p), 0);
  return groups;
}

// Which item text this review judges, so a later `scope` can tell whether a recorded verdict was given on it (#868). The content, never the path: a tracker
// item is a fresh temp snapshot each time, and an item whose text changed is a different contract. Null for no item, and for one that cannot be read.
function itemDigest(top, item) {
  if (item === null) return null;
  try {
    return createHash('sha1').update(fs.readFileSync(path.resolve(top, item))).digest('hex');
  } catch {
    return null;
  }
}

// Temp file + rename in the same directory, so a reader never sees half a manifest.
function writeManifest(out, manifest) {
  const target = path.resolve(out);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.renameSync(temp, target);
}

// The revision to hand git for `--base`: the branch's full ref when a local branch has that name, else the value as given (a tag, a commit, `origin/<branch>`).
// For a short name git reads `refs/tags/` before `refs/heads/`, so beside an older tag of the same name the review would cover everything the branch gained since
// the tag as if this change wrote it (#1027). The manifest and the state keep the name as given, which is what the mode check and every message compare or print.
function baseRevision(top, base) {
  const ref = `refs/heads/${base}`;
  return gitOk(top, ['show-ref', '--verify', '--quiet', ref]) ? ref : base;
}

// `--mode full` is full with no reason. An omitted `--mode` and `--mode incremental` are the same request — incremental when the branch's state allows it,
// else full with the reason (spec §3). `--previous` is always full: a fix-loop gate re-reads each touched group's whole files, not the fix commit's lines.
function scopeCommand(args) {
  const { flags, reviewConfigJson, options } = parseArgs(args, SCOPE_OPTIONS);
  for (const name of ['--tree', '--base', '--out']) if (!options.has(name)) throw new Error(`scope needs ${name}`);
  const asked = options.get('--mode');
  if (asked !== undefined && asked !== 'full' && asked !== 'incremental') throw new Error(`--mode must be full or incremental, got "${asked}"`);
  if (options.has('--previous') && asked === 'incremental') throw new Error('--previous is a full-mode re-review; it cannot take --mode incremental');
  // Every argument error is raised here, before any git call, so a bad flag never leaves a manifest or a loose object behind.
  const config = resolveConfig({ flags, reviewConfigJson, file: reviewFilePath(), warn: (line) => process.stderr.write(`${line}\n`) });
  const previous = options.has('--previous') ? readPrevious(options.get('--previous')) : null;
  const tree = options.get('--tree');
  const base = options.get('--base');
  const top = git(tree, ['rev-parse', '--show-toplevel']).trim();
  const item = options.has('--item') ? itemPath(top, tree, options.get('--item')) : null;
  const head = git(top, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  let mergeBase;
  try {
    mergeBase = git(top, ['merge-base', baseRevision(top, base), head]).trim();
  } catch (error) {
    // `merge-base` exits 1 with no output when the histories share nothing; a bad ref says so on stderr itself.
    throw error.stderr || error instanceof NoAnswerError ? error : new Error(`${base} and HEAD have no merge base`);
  }
  // Resolved once and recorded in the manifest, so `merge` writes the state exactly where this scope looked for it (null on a detached HEAD).
  const stateFile = statePath(top, options.get('--state'));
  let state = null;
  let modeReason = null;
  if (previous === null && asked !== 'full') {
    state = readState(stateFile);
    modeReason = selectMode(top, state, base, head, mergeBase);
  }
  const to = snapshot(top);
  const itemHash = itemDigest(top, item);
  // An unmoved branch would end in "its verdict stands", and a verdict stands only for the item it was given on. A branch that moved needs no such check:
  // its increment has files, so group 1 is dispatched and judges the item against the whole change.
  if (state !== null && modeReason === null && state.to === to && item !== null && (itemHash === null || state.itemHash !== itemHash)) modeReason = FALLBACK.item;
  const mode = state !== null && modeReason === null ? 'incremental' : 'full';
  const from = mode === 'incremental' ? state.to : mergeBase;
  const out = options.get('--out');
  const summary = (files, groups) => {
    const review = files.filter((f) => f.decision === 'review').length;
    return { mode, files: files.length, review, skip: files.length - review, groups: groups.length };
  };
  if (modeReason !== null) process.stderr.write(`full review: ${modeReason}\n`);
  if (mode === 'incremental' && from === to) {
    // Printed here, not by the three callers, so the sentence cannot be worded three ways.
    writeManifest(out, {
      tree: top, base, mode, modeReason, from, to, mergeBase, head, item, itemHash, config, statePath: stateFile, files: [], groups: [], carriedMinor: [], droppedMinor: [],
    });
    process.stderr.write(`no changes since the last review (${state.report}) — its verdict stands: ${state.verdict}\n`);
    process.stdout.write(`${JSON.stringify({ ...summary([], []), noChange: true })}\n`);
    return 0;
  }
  const isPackageRoot = packageRootReader(top, to);
  const files = listFiles(top, from, to, item, isPackageRoot);
  let groups;
  // A fresh full review carries no Minors: it re-reads every file, so an earlier Minor is re-found fresh or not at all. An incremental review and a
  // `--previous` fix-loop round both carry them — the latter because its `merge` rewrites the branch's state, and a round that carried nothing would leave
  // only its own fresh Minors there, losing every earlier one for good (#589). Both lists are always present, `[]` when nothing is carried.
  let carry = { carriedMinor: [], droppedMinor: [] };
  if (previous !== null) {
    groups = previousGroups(top, previous.manifest, to, files, item !== null, config);
    groups = assignEarlier(groups, previous.findings, config, (grp) => grp.rerun);
    // The previous round's open Minors are in the branch's state, not its findings file (that holds Critical/Important only) — but only while the state
    // is that round's own: its `to` is the previous manifest's. Then the state wins, because it is the fullest record: it holds that round's fresh Minors
    // too. Any other state (none, a detached HEAD, a later or unrelated review recorded there) says nothing about this loop, and the usual cause is that
    // the previous round's `merge` was incomplete and so wrote no state (#720). Then the earlier Minors that round was HANDED are taken from its own
    // manifest — `carriedMinor` and the Minor entries of its groups' `earlier` — or the next complete `merge` would rewrite the state without them, the
    // #589 loss again. That incomplete round's own fresh Minors are not recovered: they live only in its markdown report, and its re-running groups'
    // reviewers re-read whole files, so they meet them again. Either way the Minors are split over the fix commit's own increment, exactly as an
    // incremental review splits them: touched in a re-running group → re-checked, untouched → carried as they were, deleted → dropped.
    const prior = readState(stateFile);
    const priorMinor = prior !== null && prior.to === previous.manifest.to ? prior.minor : manifestMinor(previous.manifest);
    carry = splitCarriedMinor(groups, listFiles(top, previous.manifest.to, to, item, isPackageRoot), priorMinor, (grp) => grp.rerun);
  } else {
    groups = groupFiles(files, item !== null, config);
    if (mode === 'incremental') {
      groups = assignEarlier(groups, state.open, config);
      carry = splitCarriedMinor(groups, files, state.minor);
    }
  }
  writeManifest(out, { tree: top, base, mode, modeReason, from, to, mergeBase, head, item, itemHash, config, statePath: stateFile, files, groups, ...carry });
  process.stdout.write(`${JSON.stringify(summary(files, groups))}\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// merge
//
// Reads the group reports the reviewers wrote and answers three questions the caller must not guess at: was every reviewable file covered, what is the
// verdict, and what is still open. It writes the merged report, the findings file `scope --previous` reads, and — only when coverage is complete — the
// branch's state. Exit 0 for every verdict; 1 only for bad arguments or an unreadable manifest.
//
// The check pass (#558): stdout's `check` lists this run's fresh code-located Critical/Important findings, the procedure dispatches one
// `backlog-finding-checker` per id, and a second `merge` with the same arguments plus `--checks` demotes every finding a checker refuted to Minor — so one
// wrong finding can no longer cost a fix loop, while the record of it survives in the report.
//
// The same pass covers the opposite mistake (#799): a reviewer's "this is fine" about a risk path, which nobody read twice. A `[risk]` entry under
// `## Checked and clean` is a claim; stdout's `claims` lists the ones to check, on an `approve` as on a `fix`, and one a checker refutes becomes an Important
// finding. Doubt leaves both a finding and a claim as the reviewer wrote them, so the check only ever changes what it can prove.

const MERGE_OPTIONS = ['--manifest', '--out', '--state', '--retry'];
const MERGE_LISTS = ['--reports', '--carried', '--fallback', '--checks'];
// Says the one retry was dispatched with `item checks: yes`, which its report does not show. A caller that forgets it gets `incomplete`, never an approve.
const RETRY_ITEM_CHECKS = '--retry-item-checks';

// `--reports a b c` takes every value up to the next `--flag` (a caller expands a glob there); `--fallback` repeats. Everything else is one value.
function parseMergeArgs(args) {
  const options = new Map();
  const lists = new Map(MERGE_LISTS.map((name) => [name, []]));
  for (let i = 0; i < args.length; ) {
    let name = args[i++];
    let inline;
    const eq = name.indexOf('=');
    if (name.startsWith('--') && eq > 0) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (lists.has(name)) {
      const values = inline !== undefined ? [inline] : [];
      while (inline === undefined && i < args.length && !args[i].startsWith('--')) values.push(args[i++]);
      if (values.length === 0) throw new Error(`${name} needs a value`);
      lists.get(name).push(...values);
    } else if (name === RETRY_ITEM_CHECKS) {
      if (inline !== undefined) throw new Error(`${name} takes no value`);
      options.set(name, true);
    } else if (MERGE_OPTIONS.includes(name)) {
      const value = inline ?? args[i++];
      if (value === undefined) throw new Error(`${name} needs a value`);
      options.set(name, value);
    } else {
      throw new Error(`unknown argument: ${name}`);
    }
  }
  for (const name of ['--manifest', '--out']) if (!options.has(name)) throw new Error(`merge needs ${name}`);
  if (options.has(RETRY_ITEM_CHECKS) && !options.has('--retry')) throw new Error(`${RETRY_ITEM_CHECKS} needs --retry`);
  return { options, lists };
}

function readManifest(file) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`--manifest: cannot read ${file}: ${error.message}`);
  }
  const shaped = isObject(manifest) && Array.isArray(manifest.files) && Array.isArray(manifest.groups) && typeof manifest.to === 'string';
  if (!shaped || !manifest.groups.every((grp) => isObject(grp) && Number.isInteger(grp.n) && Array.isArray(grp.files))) {
    throw new Error(`--manifest: ${file} is not a scope manifest`);
  }
  return manifest;
}

// `<id>-<k>.g<n>.md` is group n's report. The suffix, not the position on the command line, names the group: a caller passing a glob cannot misalign it.
function groupNumber(file) {
  const match = /\.g(\d+)\.md$/.exec(file);
  if (!match) throw new Error(`${file} is not a group report: expected a name ending in .g<n>.md`);
  return Number(match[1]);
}

// `<report>.check-F<n>.md` is the checker's verdict on finding F<n>, `.check-C<n>.md` on clean claim C<n>. The suffix names what was checked the way
// `.g<n>.md` names a group.
function checkId(file) {
  const match = /\.check-([FC]\d+)\.md$/.exec(file);
  if (!match) throw new Error(`${file} is not a check file: expected a name ending in .check-F<n>.md or .check-C<n>.md`);
  return match[1];
}

// What one checker decided: `{ result: 'confirmed' | 'refuted', evidence }`, or null when the file is missing or its first `check:` line says neither.
// Null is read by the caller as confirmed-and-unchecked — a checker that died must never weaken a review, nor invent a finding out of a clean claim.
function parseCheck(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const result = /^check:\s*(\S+)/im.exec(text)?.[1].toLowerCase();
  if (result !== 'confirmed' && result !== 'refuted') return null;
  return { result, evidence: /^evidence:\s*(.+?)\s*$/im.exec(text)?.[1] ?? 'no evidence given' };
}

// Any heading level, keyed by its first word: reviewers write `### Critical` and `## Critical (Must Fix)` too, and a finding dropped for its heading would
// let a later round approve without anyone re-checking it (retro's parser is as lenient). `Earlier findings` is keyed `earlier`.
const SECTION = /^#{1,6}\s+(\S+)/;
const NONE_ENTRY = /^(?:none|n\/a|nothing|—|-)\.?$/i;

// A report split at its `## ` headings, keyed by lower-cased heading. Text before the first heading is under ''.
function sections(text) {
  const out = new Map([['', []]]);
  let current = '';
  for (const line of text.split('\n')) {
    const heading = SECTION.exec(line);
    if (heading) {
      current = heading[1].toLowerCase().replace(/[^a-z]/g, '');
      if (!out.has(current)) out.set(current, []);
    } else out.get(current).push(line);
  }
  return out;
}

// Entries of a list section: a line starting `- ` opens one, indented lines after it belong to it.
function entries(lines) {
  const out = [];
  for (const line of lines) {
    if (line.startsWith('- ')) out.push([line.slice(2).trim()]);
    else if (out.length && /^\s+\S/.test(line)) out[out.length - 1].push(line.trim());
  }
  return out;
}

const unquote = (s) => s.replace(/^`+|`+$/g, '');
const SEPARATOR = String.raw`\s[—–]\s|\s-\s`;
const CLAIM = new RegExp(`^(\`?[^\\s\`]+?\`?):(\\d+)(?:${SEPARATOR})(.*)$`, 's');

// A Minor's kind (#531), written by the reviewer as a leading `[kind]` tag. Untagged or an unknown tag counts as `bug` — the safe side, since `bug` is in
// every tier a person can choose to fix — and an unknown tag stays in the text, so nothing the reviewer wrote is lost.
const MINOR_KINDS = ['bug', 'test', 'docs', 'trivial'];
const KIND_TAG = new RegExp(`^\\[(${MINOR_KINDS.join('|')})\\]\\s*`, 'i');

// One Critical/Important/Minor entry. `path:line — text` leads when the reviewer claimed a location; an `anchor: <path> | <code>` line follows. The anchor
// is kept as written — resolving it against the tree is a later step; here a finding keeps its claimed location, and falls back to the anchor's path with no
// line when it claimed none. No claim and no anchor is an item-level finding (path null).
function parseFinding(lines, severity) {
  const body = [];
  let anchor = null;
  for (const line of lines) {
    const match = /^anchor:\s*(.+)$/i.exec(line);
    if (match) anchor ??= match[1].trim();
    else body.push(line);
  }
  const first = body.join(' ');
  if (NONE_ENTRY.test(first)) return null;
  const claim = CLAIM.exec(first);
  let [p, line, text] = claim ? [unquote(claim[1]), Number(claim[2]), claim[3].trim()] : [null, null, first];
  if (p === null && anchor !== null && anchor.includes('|')) p = unquote(anchor.slice(0, anchor.indexOf('|')).trim()) || null;
  if (severity !== 'Minor') return { severity, path: p, line, text, anchor };
  const tag = KIND_TAG.exec(text);
  return { severity, path: p, line, kind: tag ? tag[1].toLowerCase() : 'bug', text: tag ? text.slice(tag[0].length) : text, anchor };
}

// A clean claim about a risk path (#799): an entry of `## Checked and clean` whose text, after its optional location, starts with the reviewer's `[risk]` tag.
// Every other entry of that section is prose for the person and yields null. The finding grammar is reused, so a claim is located and anchored the same way.
//
// A finding whose location the parser cannot read (a path with a space, a line range) survives with the location left in its text. A claim has to be
// recognised first, and the tag then no longer leads the text — so the tag is also looked for right after a separator, and whatever precedes it is read as a
// location more loosely. What is not one stays in the text. A claim dropped here would read as one that was checked.
const RISK_TAG = /^\[risk\]\s+/i;
const LED_RISK_TAG = new RegExp(`^(.+?)(?:${SEPARATOR})\\[risk\\]\\s+(.*)$`, 'is');
const LOOSE_LOCATION = /^(.+):(\d+)(?:[-–]\d+)?$/;
// How many tagged claims of ONE report are checked. The reviewer is told the same number; this is what holds when it tags more.
const RISK_CLAIMS_PER_REPORT = 3;
function parseClaim(lines) {
  const entry = parseFinding(lines, 'Claim');
  if (entry === null) return null;
  const { path: p, line, text, anchor } = entry;
  if (RISK_TAG.test(text)) return { path: p, line, text: text.replace(RISK_TAG, ''), anchor };
  const led = LED_RISK_TAG.exec(text);
  if (!led) return null;
  const location = line === null ? LOOSE_LOCATION.exec(unquote(led[1].trim())) : null;
  if (location) return { path: unquote(location[1]), line: Number(location[2]), text: led[2], anchor };
  return { path: p, line, text: `${led[1]} — ${led[2]}`, anchor };
}

// What one report says. `covered` is every path its `## Coverage` lists as clean or findings (an honest `not reviewed` is NOT coverage).
function parseReport(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const secs = sections(text);
  const covered = new Set();
  const line = new RegExp(`^- (.+?)(?:${SEPARATOR})(clean|findings)\\b`, 'i');
  for (const l of secs.get('coverage') ?? []) {
    const match = line.exec(l);
    if (match) covered.add(unquote(match[1].trim()));
  }
  const verdict = /^verdict:\s*(\S+)\s*$/im.exec(text)?.[1].toLowerCase() ?? null;
  const found = (heading, severity) => entries(secs.get(heading) ?? []).map((e) => parseFinding(e, severity)).filter(Boolean);
  const marks = new Map();
  for (const e of entries(secs.get('earlier') ?? [])) {
    const match = new RegExp(`^(\\S+)(?:${SEPARATOR})(resolved|open)\\b`, 'i').exec(e[0]);
    if (match) marks.set(unquote(match[1]), match[2].toLowerCase());
  }
  const claims = entries(secs.get('checked') ?? []).map(parseClaim).filter(Boolean);
  return { covered, verdict, critical: found('critical', 'Critical'), important: found('important', 'Important'), minor: found('minor', 'Minor'), marks, claims };
}

const where = (f) => (f.path === null ? '' : f.line === null ? f.path : `${f.path}:${f.line}`);
const oneLine = (f) => `${where(f) || '(no location)'} — ${f.severity}${f.severity === 'Minor' ? ` [${f.kind ?? 'bug'}]` : ''}: ${f.text}`;
// A Minor as the merged report's `## Minor` lists it — the grammar the reviewer writes, so the fix step matches the same `[kind]` tag either way.
const minorLine = (f) => `- ${where(f) ? `${where(f)} — ` : ''}[${f.kind}] ${f.text}${f.earlier ? ' (earlier)' : ''}`;
const byKind = (a, b) => MINOR_KINDS.indexOf(a.kind) - MINOR_KINDS.indexOf(b.kind);
const idNumber = (id) => Number(/(\d+)$/.exec(id ?? '')?.[1] ?? 0);

// Temp file + rename in the target's own directory, so a reader never sees half a file.
function writeAtomic(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, target);
}

// The content of `<rev>:<path>` split into lines, or null when git cannot show it (path absent in that revision, or the revision is gone).
function linesAt(tree, rev, file) {
  try {
    return git(tree, ['show', `${rev}:${file}`]).split('\n');
  } catch (error) {
    if (error instanceof NoAnswerError) throw error;
    return null;
  }
}

// Pin each finding to the line its quoted anchor names, so the `path:line` a fixer reads cannot drift from the code the reviewer meant. Lines compare
// `.trim()`med on both sides (which also drops a CRLF file's `\r`). One match is the line; several, the one nearest the claimed line (a tie goes to the lower
// one, because `});` recurs); none keeps the claimed line and marks the entry `(unanchored)`. A path absent from `to` is code the branch removed, so it resolves
// against `from` and says so. A finding is NEVER dropped or downgraded here — an unresolvable quote costs it only its precision. Minor findings need no
// anchor and are left alone.
function resolveAnchors(manifest, findings) {
  const cache = new Map();
  const read = (rev, file) => {
    const key = `${rev}\0${file}`;
    if (!cache.has(key)) cache.set(key, rev ? linesAt(manifest.tree, rev, file) : null);
    return cache.get(key);
  };
  return findings.map((f) => {
    const bar = f.anchor === null ? -1 : f.anchor.indexOf('|');
    const file = bar < 0 ? '' : unquote(f.anchor.slice(0, bar).trim());
    const quote = bar < 0 ? '' : f.anchor.slice(bar + 1).trim();
    let removed = false;
    let lines = file && quote ? read(manifest.to, file) : null;
    if (lines === null && file && quote) {
      lines = read(manifest.from, file);
      removed = lines !== null;
    }
    const hits = [];
    if (lines !== null) lines.forEach((l, i) => l.trim() === quote && hits.push(i + 1));
    if (hits.length === 0) {
      return { ...f, text: `${f.text} (unanchored)`, unanchored: true };
    }
    const claimed = f.line ?? 0;
    const line = hits.reduce((best, n) => (Math.abs(n - claimed) < Math.abs(best - claimed) ? n : best));
    return { ...f, path: file, line, text: removed ? `${f.text} (removed code)` : f.text, removed };
  });
}

// One entry per resolved `path:line` (removed-code lines are `from` lines, so they key apart from `to` lines of the same number): the highest severity, and
// every distinct text joined ` / `. Keyed on the resolved line, never the quoted text, because identical lines recur. Unanchored entries pass through
// untouched — their claimed line is a guess, and two guesses agreeing is not evidence of one defect.
function dedupe(findings) {
  const out = [];
  const byLine = new Map();
  for (const f of findings) {
    if (f.unanchored) {
      out.push(f);
      continue;
    }
    const key = `${f.removed ? 'from' : 'to'}\0${f.path}:${f.line}`;
    const seen = byLine.get(key);
    if (!seen) {
      const entry = { ...f, texts: [f.text] };
      byLine.set(key, entry);
      out.push(entry);
      continue;
    }
    if (f.severity === 'Critical') seen.severity = 'Critical';
    if (!seen.texts.includes(f.text)) seen.texts.push(f.text);
  }
  return out.map(({ texts, removed, ...f }) => (texts ? { ...f, text: texts.join(' / ') } : f));
}

// Every `[risk]` claim of the round, in report order, each with the status it has before any check: `unchecked` with an id `C<n>` when a checker can be sent
// to it, else `over cap` or `no location` with a null id — listed all the same, because a claim dropped in silence would read as one that was checked.
function collectClaims(manifest, reports) {
  const claims = [];
  let next = 1;
  for (const r of reports) {
    r.claims.forEach((claim, i) => {
      // Without a path there is no file to read the quote from, and resolving would only mark the text `(unanchored)`.
      const { path: p, line, text, anchor, unanchored } = claim.path === null ? claim : resolveAnchors(manifest, [claim])[0];
      const status = i >= RISK_CLAIMS_PER_REPORT ? 'over cap' : p === null ? 'no location' : 'unchecked';
      claims.push({ id: status === 'unchecked' ? `C${next++}` : null, path: p, line, text, anchor, status, unanchored: unanchored === true });
    });
  }
  return claims;
}

function mergeCommand(args) {
  const { options, lists } = parseMergeArgs(args);
  const manifestFile = path.resolve(options.get('--manifest'));
  const manifest = readManifest(manifestFile);
  const fallbacks = lists.get('--fallback').map((spec) => {
    const match = /^(\d+):(model|effort)$/.exec(spec);
    if (!match) throw new Error(`--fallback must be <n>:model or <n>:effort, got "${spec}"`);
    return { n: Number(match[1]), field: match[2] };
  });
  const byGroup = (files) => {
    const map = new Map();
    for (const file of files) {
      const n = groupNumber(file);
      if (!manifest.groups.some((grp) => grp.n === n)) throw new Error(`${file}: the manifest has no group ${n}`);
      map.set(n, parseReport(file));
    }
    return map;
  };
  const reports = byGroup(lists.get('--reports'));
  const carried = byGroup(lists.get('--carried'));
  const retry = options.has('--retry') ? parseReport(options.get('--retry')) : null;

  // Coverage: a file is covered by its own group's report, by that group's carried report, or by the one retry report. A report that does not exist
  // covers nothing, so a group whose reviewer died shows up as all its files uncovered rather than as an error.
  const reviewFiles = manifest.files.filter((f) => f.decision === 'review').map((f) => f.path);
  const uncovered = [];
  for (const grp of manifest.groups) {
    const own = [reports.get(grp.n), carried.get(grp.n)];
    for (const p of grp.files) if (![...own, retry].some((r) => r?.covered.has(p))) uncovered.push(p);
  }
  uncovered.sort(byPath);
  // A skipped file is never `uncovered`, so a source folder taken for generated would leave no trace beside an `approve` (#1106). Information only: it changes
  // neither the verdict nor the exit code. Per folder, so a rebuilt `dist/` is one entry; a manifest from before `generatedBy` names each file instead.
  const generatedCounts = new Map();
  for (const f of manifest.files.filter((x) => x.reason === 'generated')) {
    const by = f.generatedBy ?? f.path;
    generatedCounts.set(by, (generatedCounts.get(by) ?? 0) + 1);
  }
  const generated = [...generatedCounts.keys()].sort(byPath).map((p) => ({ path: p, files: generatedCounts.get(p) }));

  // The item checks are a part of the review like a file is, and only one reviewer does them: group 1, or the retry when it was sent them (#868). Judged per
  // file alone, a dead group 1 with no files — or whose files the retry covered — approved a change nobody had checked against its item. A `--carried`
  // report never counts: the item is judged against the whole change, and that report judged an earlier one.
  const hasVerdict = (r) => r?.verdict === 'approve' || r?.verdict === 'fix';
  const itemChecked = hasVerdict(reports.get(1)) || (options.has(RETRY_ITEM_CHECKS) && hasVerdict(retry));
  const itemChecks = (manifest.item ?? null) === null ? 'none' : itemChecked ? 'done' : 'missing';

  // What the review did not do, as the merged report's `## Coverage` says it. The verdict, the state and the report all read `complete`, so a later
  // requirement is one more entry here and never a condition one of the three forgets.
  const gaps = [];
  if (uncovered.length) gaps.push(`${uncovered.length} of ${reviewFiles.length} files not covered:`, ...uncovered.map((p) => `- ${p}`));
  if (itemChecks === 'missing') gaps.push(...(gaps.length ? [''] : []), 'item checks missing: nobody checked this change against the item');
  const complete = gaps.length === 0;

  // New findings: only from reports of groups that RE-RAN (a `--carried` report's findings reach this round as earlier findings, never twice), plus the retry.
  const rerunGroups = new Set(manifest.groups.filter((grp) => grp.rerun !== false).map((grp) => grp.n));
  const liveNamed = [...reports].filter(([n]) => rerunGroups.has(n)).map(([n, r]) => [`group ${n}`, r]).concat(retry ? [['the retry', retry]] : []).filter(([, r]) => r);
  const live = liveNamed.map(([, r]) => r);
  // A `fix` verdict with no Critical/Important entry is a report the parser could not read findings from; the verdict stands, and the report says so.
  const emptyFix = liveNamed.filter(([, r]) => r.verdict === 'fix' && r.critical.length + r.important.length === 0).map(([name]) => name);
  const earlier = new Map();
  for (const grp of manifest.groups) for (const f of grp.earlier ?? []) earlier.set(f.id, f);
  const isMinor = (f) => f.severity === 'Minor';
  // Two id sequences: `F<n>` for Critical/Important, `M<n>` for Minors (#531), each continuing past the highest id of its own kind this round knows of.
  let next = Math.max(0, ...[...earlier.values()].filter((f) => !isMinor(f)).map((f) => idNumber(f.id))) + 1;
  const fresh = [];
  const found = [];
  for (const r of live) for (const f of [...r.critical, ...r.important]) found.push(f);
  for (const f of dedupe(resolveAnchors(manifest, found))) fresh.push({ id: `F${next++}`, ...f });
  // Only fresh findings with a location are checked: an earlier one was checked the round it was raised, and an item-level one (path null) is judged
  // against the item, not the code, which is the reviewer's group-1 lens and nothing a checker reading the tree can refute.
  const check = fresh.filter((f) => f.path !== null).map((f) => f.id);
  // Clean claims come from the same reports new findings do: a `--carried` report's were checked the round it ran. Sorted by group, not by command line, so
  // an id means the same claim in the merge that lists it and in the merge that reads its check.
  const claimReports = [...reports].filter(([n, r]) => rerunGroups.has(n) && r).sort(([a], [b]) => a - b).map(([, r]) => r).concat(retry ?? []);
  const claims = collectClaims(manifest, claimReports);
  const claimIds = claims.filter((c) => c.id !== null).map((c) => c.id);
  const checks = new Map();
  const claimChecks = new Map();
  for (const file of lists.get('--checks')) {
    const id = checkId(file);
    const [known, into, kind] = id.startsWith('C') ? [claimIds, claimChecks, 'claim'] : [check, checks, 'finding'];
    if (!known.includes(id)) throw new Error(`${file}: ${id} is not a ${kind} this merge checks`);
    if (into.has(id)) throw new Error(`${file}: ${id} is checked twice`);
    into.set(id, parseCheck(file));
  }
  const checked = [...checks.values()].filter(Boolean).length;
  const refutedIds = new Set([...checks].filter(([, c]) => c?.result === 'refuted').map(([id]) => id));
  for (const c of claims) {
    const result = claimChecks.get(c.id)?.result;
    if (result) c.status = result === 'refuted' ? 'refuted' : 'holds';
  }
  // A refuted claim is a finding nobody raised: the reviewer called the path right and the checker showed the input that makes it wrong. Its id follows the
  // fresh ones, so no `F` id the check pass was dispatched under ever moves, and it joins `survivors` — which is what keeps `allRefuted` below from turning
  // the review into an approve.
  const claimFindings = claims
    .filter((c) => c.status === 'refuted')
    .map((c) => ({
      id: `F${next++}`,
      severity: 'Important',
      path: c.path,
      line: c.line,
      text: `refuted clean claim: ${c.text} — ${claimChecks.get(c.id).evidence}`,
      anchor: c.anchor,
      ...(c.unanchored ? { unanchored: true } : {}),
    }));
  const survivors = [...fresh.filter((f) => !refutedIds.has(f.id)), ...claimFindings];
  const demoted = fresh
    .filter((f) => refutedIds.has(f.id))
    .map((f) => ({ ...f, severity: 'Minor', text: `refuted by check: ${f.text} — ${checks.get(f.id).evidence}`, evidence: checks.get(f.id).evidence }));

  // An earlier Critical/Important stays open unless a report marks it resolved; one report saying `open` beats another saying `resolved`, because a
  // finding closed by a reviewer who did not look at the right code is the costlier mistake. An earlier Minor is the other way round — any `resolved`
  // drops it — because it never touches the verdict, so the costlier mistake there is a list that only ever grows.
  const verdictOf = (f) => {
    const says = live.map((r) => r.marks.get(f.id)).filter(Boolean);
    if (isMinor(f)) return says.includes('resolved') ? 'resolved' : 'open';
    return says.includes('open') || says.length === 0 ? 'open' : 'resolved';
  };
  const marked = [...earlier.values()].map((f) => ({ finding: f, status: verdictOf(f) }));
  const stillOpen = marked.filter((m) => m.status === 'open' && !isMinor(m.finding)).map((m) => m.finding);

  // Every open Minor: the earlier ones a reviewer re-checked and left open, the ones carried without a reviewer, and this round's fresh ones. Ordered by
  // kind, stable within a kind, so the state, the report and the counts all read one list.
  const carriedMinor = Array.isArray(manifest.carriedMinor) ? manifest.carriedMinor : [];
  const droppedMinor = Array.isArray(manifest.droppedMinor) ? manifest.droppedMinor : [];
  const earlierMinor = marked.filter((m) => isMinor(m.finding));
  const openEarlierMinor = earlierMinor.filter((m) => m.status === 'open').map((m) => m.finding);
  let nextMinor = Math.max(0, ...[...earlierMinor.map((m) => m.finding), ...carriedMinor, ...droppedMinor].map((f) => idNumber(f.id))) + 1;
  // A Critical/Important the check refuted joins this round's fresh Minors as a `bug` — the safe side, as for an untagged Minor — and takes an `M` id like
  // every other Minor, so it carries and resolves the same way; the `## Checks` section still names it by the `F` id it was checked under.
  const refutedMinor = demoted.map(({ evidence, ...f }) => ({ ...f, kind: 'bug' }));
  // A fresh Minor at the `path:line` of one still open from an earlier round is that Minor re-found — a `--previous` round's reviewer re-reads its groups'
  // whole files, so it meets every earlier Minor in them again (#589) — and the earlier entry, id and all, is the one kept. A location-less Minor has no
  // line to match on, so it is never merged away.
  const at = (f) => (f.path !== null && f.line !== null ? `${f.path}:${f.line}` : null);
  const openAt = new Set([...openEarlierMinor, ...carriedMinor].map(at).filter(Boolean));
  const freshMinor = [...live.flatMap((r) => r.minor), ...refutedMinor]
    .filter((f) => !openAt.has(at(f)))
    .sort(byKind)
    .map(({ anchor, id: _, ...f }) => ({ id: `M${nextMinor++}`, ...f }));
  const minorOpen = [...openEarlierMinor, ...carriedMinor].map((f) => ({ ...f, kind: MINOR_KINDS.includes(f.kind) ? f.kind : 'bug', earlier: true }));
  minorOpen.push(...freshMinor);
  minorOpen.sort(byKind);
  const minorByKind = Object.fromEntries(MINOR_KINDS.map((kind) => [kind, minorOpen.filter((f) => f.kind === kind).length]));
  const minorResolved = earlierMinor.length - openEarlierMinor.length + droppedMinor.length;

  // A group's own `verdict: fix` stops forcing `fix` once every fresh finding was refuted, or the check pass would save nothing. `emptyFix` (a fix with no
  // finding the parser could read) keeps forcing it: nothing was checked there. Without `--checks` nothing is refuted, so this is the old rule exactly.
  const rerunSaysFix = live.some((r) => r.verdict === 'fix');
  const allRefuted = refutedIds.size > 0 && survivors.length === 0;
  const saysFix = survivors.length || stillOpen.length || emptyFix.length || (rerunSaysFix && !allRefuted);
  const verdict = !complete ? 'incomplete' : saysFix ? 'fix' : 'approve';

  const hasChecks = lists.get('--checks').length > 0;
  const claimsChecked = [...claimChecks.values()].filter(Boolean).length;
  const claimCounts = { claimsChecked, claimsRefuted: claimFindings.length, claimsUnchecked: hasChecks ? claimIds.length - claimsChecked : 0 };
  const refutedClaims = claims.filter((c) => c.status === 'refuted').map((c) => ({ id: c.id, evidence: claimChecks.get(c.id).evidence }));
  const checkSummary = hasChecks
    ? {
        checked,
        refuted: refutedIds.size,
        unchecked: check.length - checked,
        refutations: [...demoted, ...refutedClaims],
        claimCounts: claimIds.length ? claimCounts : null,
      }
    : null;
  const open = [...stillOpen, ...survivors];
  const report = renderReport({ manifest, verdict, complete, gaps, reviewFiles, fresh: survivors, marked, minorOpen, fallbacks, emptyFix, checkSummary, claims });
  const out = path.resolve(options.get('--out'));
  writeAtomic(out, report);
  writeAtomic(findingsPath(manifestFile), `${JSON.stringify(open, null, 2)}\n`);
  writeAtomic(claimsPath(manifestFile), `${JSON.stringify(claims.map(({ unanchored: _, ...c }) => c), null, 2)}\n`);

  // The state only ever records a COMPLETE review: after an incomplete one the files nobody read must still be in the next increment,
  // and a change nobody checked against its item must not read as a branch already reviewed.
  const stateFile = options.has('--state') ? path.resolve(options.get('--state')) : manifest.statePath ?? null;
  if (complete && stateFile !== null) {
    const minor = minorOpen.map(({ earlier: _, ...f }) => f);
    const { base, head, mergeBase, to } = manifest;
    // `itemHash` names the item this complete review checked; null when it had none.
    const state = { base, head, mergeBase, to, itemHash: manifest.itemHash ?? null, report: out, at: new Date().toISOString(), verdict, open, minor };
    writeAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  const unanchored = survivors.filter((f) => f.unanchored).length;
  // Minors are counted here, never printed — not even a carried one as an `(earlier)` line: they live in the merged report's `## Minor`.
  const minorCounts = {
    minor: minorOpen.length,
    minorByKind,
    minorCarried: minorOpen.length - freshMinor.length,
    minorUntouched: carriedMinor.length,
    minorResolved,
  };
  const counts = { checked, refuted: refutedIds.size, unchecked: checkSummary?.unchecked ?? 0 };
  const claimKeys = { claims: claimIds, ...claimCounts, claimsOverCap: claims.filter((c) => c.status === 'over cap').length };
  const summary = { verdict, mode: manifest.mode, uncovered, generated, itemChecks, unanchored, stillOpen: stillOpen.length, ...minorCounts, check, ...counts, ...claimKeys };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  for (const f of survivors) process.stdout.write(`${oneLine(f)}\n`);
  for (const f of stillOpen) process.stdout.write(`${oneLine(f)} (earlier)\n`);
  return 0;
}

// The merged report, in the shape retro and the agent file already agree on: a `verdict:` line, then `## Critical` / `## Important`. The `## Coverage`
// section of this report is for the person reading it; it is never parsed back.
function renderReport({ manifest, verdict, complete, gaps, reviewFiles, fresh, marked, minorOpen, fallbacks, emptyFix, checkSummary, claims }) {
  const out = [`verdict: ${verdict}`, ''];
  out.push(`mode: ${manifest.mode} (from ${manifest.from ?? 'n/a'} to ${manifest.to})`);
  if (manifest.modeReason) out.push(`modeReason: ${manifest.modeReason}`);
  out.push('', '## Groups', '');
  if (manifest.groups.length === 0) out.push('no groups');
  else {
    out.push('| n | label | files | model | effort | rerun |', '| --- | --- | --- | --- | --- | --- |');
    for (const grp of manifest.groups) {
      out.push(`| ${grp.n} | ${grp.label} | ${grp.files.length} | ${grp.model ?? 'default'} | ${grp.effort ?? 'default'} | ${grp.rerun === false ? 'no' : 'yes'} |`);
    }
  }
  for (const fb of fallbacks) out.push('', `group ${fb.n} ran without its ${fb.field}`);
  for (const name of emptyFix) out.push('', `${name} said verdict: fix but its report has no Critical or Important finding — read that report`);
  out.push('', '## Coverage', '');
  out.push(...(complete ? [`all ${reviewFiles.length} files covered`] : gaps));
  const skipped = manifest.files.filter((f) => f.decision === 'skip');
  if (skipped.length) out.push('', 'skipped:', ...skipped.map((f) => `- ${f.path} — ${f.reason}`));
  if (checkSummary) {
    const c = checkSummary.claimCounts;
    const claimCounts = c ? `; claims: ${c.claimsChecked} checked, ${c.claimsRefuted} refuted, ${c.claimsUnchecked} unchecked` : '';
    out.push('', '## Checks', '', `${checkSummary.checked} checked, ${checkSummary.refuted} refuted, ${checkSummary.unchecked} unchecked${claimCounts}`);
    for (const f of checkSummary.refutations) out.push(`- ${f.id} — refuted — ${f.evidence}`);
  }
  // For the person only, like `## Coverage`: which risk paths the reviewers called right, and what became of each claim. Nothing parses it back.
  out.push('', '## Claims', '', ...(claims.length ? claims.map((c) => `- ${c.id ?? '—'} — ${c.status} — ${where(c) || '(no location)'} — ${c.text}`) : ['none']));
  const list = (severity) => {
    const mine = fresh.filter((f) => f.severity === severity);
    if (mine.length === 0) return ['none'];
    return mine.flatMap((f) => [`- ${where(f) ? `${where(f)} — ` : ''}${f.text}`, ...(f.anchor ? [`  anchor: ${f.anchor}`] : [])]);
  };
  out.push('', '## Critical', '', ...list('Critical'), '', '## Important', '', ...list('Important'));
  // One flat entry per Minor and NO heading inside the section: `sections()` here and retro's parser both end a section at any `#` line.
  out.push('', '## Minor', '', ...(minorOpen.length ? minorOpen.map(minorLine) : ['none']));
  out.push('', '## Earlier findings', '');
  if (marked.length === 0) out.push('none');
  for (const { finding: f, status } of marked) out.push(`- ${f.id} — ${status} — ${oneLine(f)}`);
  return `${out.join('\n')}\n`;
}

// Subcommand table: a later task adds a row, never a branch in `main`.
const COMMANDS = { config: configCommand, scope: scopeCommand, merge: mergeCommand };

export function main(argv) {
  const [command, ...rest] = argv;
  if (!command) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }
  const handler = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
  if (!handler) {
    process.stderr.write(`unknown command: ${command}\n${USAGE}\n`);
    return 1;
  }
  try {
    return handler(rest);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

// Twin of `isMain` in `skills/backlog/tools/backlog.mjs`, which carries the reasoning; `scripts/run-as-main.test.mjs` pins every copy.
function isMain(url) {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

// `process.exitCode`, NOT `process.exit()`: writing to a pipe is asynchronous and `process.exit()` never drains it, so a large payload would be cut.
// retro.mjs's entry guard carries the full record. Nothing here holds a live handle, so returning from `main` lets the process end on its own.
if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
